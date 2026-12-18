import { afterAll, beforeAll, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { catalogueAnimeQueue as queue, titles } from "../src/db/schema";
import { uuidv7 } from "../src/db/uuid7";
import { AnimeSeasons } from "../src/catalog/store/animeSeasons";

let db: Db;
beforeAll(async () => {
  db = await openDatabase("memory");
});
afterAll(() => closeDatabase(db));

/** Shows by letter, queued in that order. */
async function queued(letters: string[]) {
  const ids = new Map<string, string>();
  for (const [i, letter] of letters.entries()) {
    const id = uuidv7();
    ids.set(letter, id);
    await db.insert(titles).values({ id, kind: "show", dataSource: "tmdb", title: letter, originalTitle: letter });
    await db.insert(queue).values({ titleId: id, queuedAt: 1_000 + i });
  }
  return ids;
}
const rows = async () => db.select({ titleId: queue.titleId, attempts: queue.attempts, nextTryAt: queue.nextTryAt }).from(queue).orderBy(asc(queue.queuedAt));

test("a run takes the oldest queued titles together, and leaves the rest for the next", async () => {
  const ids = await queued(["A", "B", "C"]);
  const asked: string[][] = [];
  const seasons = new AnimeSeasons(db, {
    placeAnime: async (titleIds) => {
      asked.push(titleIds);
      return { grouped: 1, fetched: 4, failed: [] };
    },
  });
  expect(await seasons.due()).toBe(true);
  expect(await seasons.run(undefined, { limit: 2 })).toEqual({ titles: 2, grouped: 1, fetched: 4, failed: 0, left: 1 });
  expect(asked).toEqual([[ids.get("A")!, ids.get("B")!]]);
  expect(await seasons.run(undefined)).toMatchObject({ titles: 1, left: 0 });
  expect(asked[1]).toEqual([ids.get("C")!]);
  expect(await seasons.due()).toBe(false);
  expect(await seasons.run(undefined)).toEqual({ titles: 0, grouped: 0, fetched: 0, failed: 0, left: 0 });
});

test("a title asked for again while a run has it is done again by the next; one that fails waits, and is let go after three tries", async () => {
  const ids = await queued(["D", "E"]);
  let runs = 0;
  const seasons = new AnimeSeasons(db, {
    placeAnime: async (titleIds) => {
      runs++;
      // D is refreshed meanwhile: queued again.
      if (runs === 1) await db.update(queue).set({ queuedAt: Date.now() }).where(eq(queue.titleId, ids.get("D")!));
      return { grouped: 0, fetched: 0, failed: titleIds.filter((id) => id === ids.get("E")) };
    },
  });
  expect(await seasons.run(undefined)).toMatchObject({ titles: 2, failed: 1, left: 2 });
  const d = (await rows()).find((r) => r.titleId === ids.get("D"));
  const e = (await rows()).find((r) => r.titleId === ids.get("E"));
  // D: free for the next run.
  expect(d).toMatchObject({ titleId: ids.get("D"), attempts: 0, nextTryAt: 0 });
  // E: tried again in an hour.
  expect(e).toMatchObject({ titleId: ids.get("E"), attempts: 1 });
  expect(e!.nextTryAt).toBeGreaterThan(Date.now() + 59 * 60_000);
  expect(await seasons.run(undefined)).toMatchObject({ titles: 1, failed: 0, left: 1 });
  // E's third failure lets it go.
  await db.update(queue).set({ attempts: 2, nextTryAt: 0 });
  expect(await seasons.run(undefined)).toMatchObject({ titles: 1, failed: 1, left: 0 });
});

test("when the work fails as a whole (no anime id list), every title taken waits", async () => {
  await db.delete(queue);
  await queued(["F", "G"]);
  const seasons = new AnimeSeasons(db, {
    placeAnime: async () => {
      throw new Error("The anime id list isn't available");
    },
  });
  expect(await seasons.run(undefined)).toMatchObject({ titles: 2, failed: 2, left: 2 });
  expect((await rows()).map((r) => r.attempts)).toEqual([1, 1]);
  expect(await seasons.due()).toBe(false);
});
