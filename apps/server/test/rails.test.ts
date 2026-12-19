import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { rowsOf } from "../src/db";
import { RAIL_EVERY_MS, railDue } from "../src/catalog/rails";
import { CatalogServiceV2 } from "../src/catalog/serviceV2";
import { setUp, startTestServer, type TestServer } from "./helpers";

test("a rail built a little into the last run is due at the next, not a run later", () => {
  const run = Date.parse("2026-10-31T06:41:00Z");
  const next = run + RAIL_EVERY_MS;
  expect(railDue(undefined, next)).toBe(true);
  // Built two minutes into the last run: just under 6 hours old at this one, and due.
  expect(railDue(run + 2 * 60_000, next)).toBe(true);
  // Built by someone's request an hour before this run: not yet.
  expect(railDue(next - 30 * 60_000, next)).toBe(false);
});

let server: TestServer;
let token: string;
beforeAll(async () => {
  server = await startTestServer();
  ({ token } = await setUp(server));
}, 60_000);
afterAll(() => server.services.shutdown());

const builtAt = async (key: string) =>
  rowsOf<{ built_at: number }>(await server.services.db.execute(sql`SELECT built_at FROM rails WHERE key = ${key}`))[0]?.built_at;

test("Home doesn't wait for anime being brought in: its rails are built in full behind it, for next time", async () => {
  const build = CatalogServiceV2.prototype.buildGeneralRails;
  let bringIn!: () => void;
  const anime = new Promise<void>((resolve) => (bringIn = resolve));
  // Anime takes as long as we like; its titles here are the trending shows.
  CatalogServiceV2.prototype.buildGeneralRails = async function (want) {
    if (!want("anime:trending")) return build.call(this, want);
    await anime;
    const [shows] = await build.call(this, (key) => key === "show:trending");
    return [{ key: "anime:trending", title: "Trending", items: shows!.items }];
  };
  const keys = async () => ((await (await server.request("/api/v2/rails", { token })).json()) as { items: { key: string }[] }).items.map((r) => r.key);
  try {
    const first = await keys();
    expect(first).toEqual(expect.arrayContaining(["movie:trending", "show:trending"]));
    expect(first).not.toContain("anime:trending");
    // Not kept half done.
    expect(await builtAt("anime:trending")).toBeUndefined();

    bringIn();
    while (!(await builtAt("anime:trending"))) await Bun.sleep(10);
    expect(await keys()).toContain("anime:trending");
  } finally {
    CatalogServiceV2.prototype.buildGeneralRails = build;
    await server.services.db.execute(sql`DELETE FROM rails`);
  }
});

test("a page never waits for the job: rails not built yet are built for it; built ones are shown as they are", async () => {
  // The job hasn't run: nothing's kept.
  expect(await builtAt("movie:trending")).toBeUndefined();
  const home = (await (await server.request("/api/v2/rails", { token })).json()) as { items: { key: string }[] };
  expect(home.items.map((r) => r.key)).toEqual(expect.arrayContaining(["movie:trending", "show:trending"]));
  // Kept as the job keeps them, for the next page.
  const first = await builtAt("movie:trending");
  expect(first).toBeNumber();

  // Long past due: shown as it is, and left for the job.
  const old = Date.now() - 2 * RAIL_EVERY_MS;
  await server.services.db.execute(sql`UPDATE rails SET built_at = ${old} WHERE key = 'movie:trending'`);
  const again = (await (await server.request("/api/v2/rails/movie:trending", { token })).json()) as { items: unknown[] };
  expect(again.items.length).toBeGreaterThan(0);
  expect(await builtAt("movie:trending")).toBe(old);
  // The job brings it up to date.
  await server.services.jobs.run("buildRails");
  expect(await builtAt("movie:trending")).toBeGreaterThan(old);
});
