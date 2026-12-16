import { afterAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { apiCache } from "../src/db/schema";
import { ApiCache } from "../src/catalog/apiCache";
import type { EdgeCache } from "../src/runtime/types";

const opened: Db[] = [];
const keep = (db: Db) => (opened.push(db), db);
afterAll(async () => {
  await Promise.all(opened.map((db) => closeDatabase(db)));
});

/** A data center's copy, in memory (Workers' Cache API in production). */
function fakeEdge() {
  const entries = new Map<string, { fetchedAt: number; json: string }>();
  const edge: EdgeCache = {
    get: async (key) => entries.get(key) ?? null,
    put: async (key, entry) => void entries.set(key, entry),
  };
  return { edge, entries };
}

/** Lets background work (the copies put behind a read or write) finish. */
const settle = () => Bun.sleep(5);

test("API cache: a data center's copy is read before the database, and filled from it", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  await new ApiCache(db, edge).write("big", { list: [1, 2, 3] });
  await settle();
  expect(entries.has("big")).toBe(true);

  // A new instance (empty memory) gets it from the data center, not the database.
  await db.delete(apiCache).where(eq(apiCache.key, "big"));
  expect((await new ApiCache(db, edge).read("big"))?.value).toEqual({ list: [1, 2, 3] });

  // A miss there falls back to the database and leaves a copy for the next instance.
  entries.clear();
  await db.insert(apiCache).values({ key: "other", json: JSON.stringify("from the database"), fetchedAt: Date.now() });
  expect((await new ApiCache(db, edge).read("other"))?.value).toBe("from the database");
  await settle();
  expect(entries.get("other")?.json).toBe(JSON.stringify("from the database"));
});

test("API cache: a copy too old for the caller gives way to a newer one in the database", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  const now = Date.now();
  entries.set("tmdb", { fetchedAt: now - 10 * 60_000, json: JSON.stringify("old") });

  // Fresh enough for this caller: the copy is used as it is.
  await db.insert(apiCache).values({ key: "tmdb", json: JSON.stringify("new"), fetchedAt: now - 60_000 });
  expect((await new ApiCache(db, edge).read("tmdb", { freshFor: 60 * 60_000 }))?.value).toBe("old");

  // Too old: another data center refreshed it, so the database's copy wins and replaces it.
  expect((await new ApiCache(db, edge).read("tmdb", { freshFor: 5 * 60_000 }))?.value).toBe("new");
  await settle();
  expect(entries.get("tmdb")?.json).toBe(JSON.stringify("new"));

  // Too old, but the database has nothing newer: the copy is used rather than read again.
  entries.set("tmdb", { fetchedAt: now - 60_000, json: JSON.stringify("same age") });
  expect((await new ApiCache(db, edge).read("tmdb", { freshFor: 1_000 }))?.value).toBe("same age");
});

test("API cache: get() refreshes a stale copy and puts the new answer in the data center", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  entries.set("trending", { fetchedAt: 1, json: JSON.stringify("stale") });
  const cache = new ApiCache(db, edge);
  // Stale answers come back at once and are refreshed behind.
  expect(await cache.get("trending", { ttl: 60_000, maxStale: Infinity }, async () => "fresh")).toBe("stale");
  await settle();
  expect(entries.get("trending")?.json).toBe(JSON.stringify("fresh"));
  expect(await new ApiCache(db, edge).get("trending", { ttl: 60_000 }, async () => "unused")).toBe("fresh");
});

test("API cache: values changed in place skip the data center's copy", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  await new ApiCache(db, edge).write("counter", { used: 1 }, { edge: false });
  await settle();
  expect(entries.has("counter")).toBe(false);

  // Even a copy that's there is ignored: the database has the count.
  entries.set("counter", { fetchedAt: Date.now(), json: JSON.stringify({ used: 0 }) });
  expect((await new ApiCache(db, edge).read("counter", { edge: false }))?.value).toEqual({ used: 1 });
});

test("API cache: without a freshness limit, a data center's copy still defers to a newer database row", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  const now = Date.now();
  // The anime id list: refreshed in another data center, this one still has the old copy.
  entries.set("anime-ids:list", { fetchedAt: now - 3 * 24 * 60 * 60_000, json: JSON.stringify(["old"]) });
  await db.insert(apiCache).values({ key: "anime-ids:list", json: JSON.stringify(["new"]), fetchedAt: now - 60_000 });
  expect((await new ApiCache(db, edge).read("anime-ids:list"))?.value).toEqual(["new"]);
  await settle();
  expect(entries.get("anime-ids:list")?.json).toBe(JSON.stringify(["new"]));
});

test("API cache: an old copy already in memory is checked against the database when the caller needs a fresh one", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  const now = Date.now();
  entries.set("anilist:show", { fetchedAt: now - 2 * 60 * 60_000, json: JSON.stringify("old") });
  await db.insert(apiCache).values({ key: "anilist:show", json: JSON.stringify("old"), fetchedAt: now - 2 * 60 * 60_000 });
  const cache = new ApiCache(db, edge);
  expect((await cache.read("anilist:show"))?.value).toBe("old"); // now in memory

  // Another data center refreshes it; a fresh answer is wanted, so the database's wins.
  await db.update(apiCache).set({ json: JSON.stringify("new"), fetchedAt: now }).where(eq(apiCache.key, "anilist:show"));
  let asked = 0;
  expect(await cache.get("anilist:show", { ttl: 60 * 60_000 }, async () => (asked++, "from AniList"))).toBe("new");
  expect(asked).toBe(0);
});

test("API cache: an expired \"doesn't exist\" copy gives way to a found answer in the database", async () => {
  const db = keep(await openDatabase("memory"));
  const { edge, entries } = fakeEdge();
  const now = Date.now();
  const day = 24 * 60 * 60_000;
  // Skip segments: found answers last 7 days, "none found" 1 day. This copy is 2 days old.
  entries.set("segments", { fetchedAt: now - 2 * day, json: JSON.stringify({ __missing: true, message: "none" }) });
  await db.insert(apiCache).values({ key: "segments", json: JSON.stringify({ intro: [0, 90] }), fetchedAt: now - day / 2 });
  let asked = 0;
  const value = await new ApiCache(db, edge).get<unknown>("segments", { ttl: 7 * day, missingTtl: day, missing: () => true }, async () => (asked++, null));
  expect(value).toEqual({ intro: [0, 90] });
  expect(asked).toBe(0);
});
