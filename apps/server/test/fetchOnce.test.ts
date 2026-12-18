import { afterAll, expect, test } from "bun:test";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { FetchOnce, type FetchSteps } from "../src/fetchOnce";
import { MemoryLeases, PostgresLeases } from "../src/leases";

const opened: Db[] = [];
afterAll(() => Promise.all(opened.map((db) => closeDatabase(db))));

/** A stand-in for the catalogue tables and TMDB: what's stored, and a fetch that counts its calls. */
function source(options: { stored?: string; fresh?: boolean; fetchMs?: number; fail?: () => boolean } = {}) {
  const state = {
    stored: options.stored,
    fresh: options.fresh ?? true,
    fetches: 0,
    reads: 0,
  };
  const steps: FetchSteps<string> = {
    read: async () => {
      state.reads++;
      return state.stored === undefined ? undefined : { value: state.stored, fresh: state.fresh };
    },
    fetch: async () => {
      const n = ++state.fetches;
      await Bun.sleep(options.fetchMs ?? 30);
      if (options.fail?.()) throw new Error("TMDB is down");
      state.stored = `fetched ${n}`;
      state.fresh = true;
      return state.stored;
    },
  };
  return { state, steps };
}

const fast = { pollMs: 5, waitMs: 2_000 };

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("ten callers at once in one server: one read, one fetch, the same answer for all", async () => {
  const once = new FetchOnce(new MemoryLeases(), { ...fast, shareInFlight: true });
  const { state, steps } = source();
  const answers = await Promise.all(Array.from({ length: 10 }, () => once.get("list:trending:movie", steps)));
  expect(new Set(answers)).toEqual(new Set(["fetched 1"]));
  expect(state.fetches).toBe(1);
  // One look, and one more once it held the key, in case another server had just written it.
  expect(state.reads).toBe(2);
});

test("ten callers across two servers sharing a database: one fetch, the rest read what it wrote", async () => {
  const db = await openDatabase("memory");
  opened.push(db);
  // Not sharing in-process work, as on Workers: every request goes to the lease.
  const servers = [0, 1].map(() => new FetchOnce(new PostgresLeases(db), { ...fast, shareInFlight: false }));
  const { state, steps } = source({ fetchMs: 50 });
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => servers[i % 2]!.get("title:tmdb_show:1399", steps)));
  expect(new Set(answers)).toEqual(new Set(["fetched 1"]));
  expect(state.fetches).toBe(1);
});

test("fresh in the database: no fetch", async () => {
  const once = new FetchOnce(new MemoryLeases(), fast);
  const { state, steps } = source({ stored: "stored" });
  expect(await once.get("k", steps)).toBe("stored");
  expect(state.fetches).toBe(0);
});

test("old in the database: everyone gets it at once, and one of them refreshes it in the background", async () => {
  const leases = new MemoryLeases();
  const servers = [0, 1].map(() => new FetchOnce(leases, { ...fast, shareInFlight: false }));
  const { state, steps } = source({ stored: "old", fresh: false });
  const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => servers[i % 2]!.get("k", steps)));
  expect(new Set(answers)).toEqual(new Set(["old"]));
  await until(() => state.stored === "fetched 1");
  expect(state.fetches).toBe(1);
  expect(await servers[0]!.get("k", steps)).toBe("fetched 1");
  // Refreshed and let go: once it's old again, the next caller refreshes it.
  state.fresh = false;
  await servers[1]!.get("k", steps);
  await until(() => state.fetches === 2);
});

test("a failed refresh keeps the lease until it lapses, so a failing source isn't asked on every request", async () => {
  const once = new FetchOnce(new MemoryLeases(), { ...fast, leaseMs: 100 });
  let down = true;
  const { state, steps } = source({ stored: "old", fresh: false, fetchMs: 1, fail: () => down });
  expect(await once.get("k", steps)).toBe("old");
  await until(() => state.fetches === 1);
  await Bun.sleep(10);
  for (let i = 0; i < 5; i++) expect(await once.get("k", steps)).toBe("old");
  expect(state.fetches).toBe(1);
  down = false;
  await Bun.sleep(120);
  expect(await once.get("k", steps)).toBe("old");
  await until(() => state.stored === "fetched 2");
});

test("nothing stored and the fetch fails: its caller gets the error, and the key is let go for the next one at once", async () => {
  const once = new FetchOnce(new MemoryLeases(), { pollMs: 5, waitMs: 10_000 });
  let down = true;
  const { state, steps } = source({ fetchMs: 1, fail: () => down });
  await expect(once.get("k", steps)).rejects.toThrow("TMDB is down");
  down = false;
  const started = Date.now();
  expect(await once.get("k", steps)).toBe("fetched 2");
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(state.fetches).toBe(2);
});

test("a request waiting on a fetch in another server that fails takes over the key", async () => {
  const leases = new MemoryLeases();
  const [a, b] = [0, 1].map(() => new FetchOnce(leases, { pollMs: 5, waitMs: 10_000, shareInFlight: false }));
  let fails = 1;
  const { state, steps } = source({ fetchMs: 30, fail: () => fails-- > 0 });
  const first = a!.get("k", steps);
  await Bun.sleep(5);
  const second = b!.get("k", steps);
  await expect(first).rejects.toThrow("TMDB is down");
  expect(await second).toBe("fetched 2");
  expect(state.fetches).toBe(2);
});

test("a request waiting on a fetch that hangs fetches itself after waitMs", async () => {
  const leases = new MemoryLeases();
  await leases.acquire("k", "a server that went away", 60_000);
  const once = new FetchOnce(leases, { pollMs: 5, waitMs: 50 });
  const { state, steps } = source({ fetchMs: 1 });
  const started = Date.now();
  expect(await once.get("k", steps)).toBe("fetched 1");
  expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  expect(state.fetches).toBe(1);
});
