import { afterAll, beforeEach, beforeAll, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { catalogueAnimeQueue as queue, titles } from "../src/db/schema";
import { uuidv7 } from "../src/db/uuid7";
import { AnimeSeasons } from "../src/catalog/store/animeSeasons";
import type { CatalogueImporter } from "../src/catalog/store/importer";

let db: Db;
beforeAll(async () => {
  db = await openDatabase("memory");
});
afterAll(() => closeDatabase(db));
beforeEach(async () => {
  await db.delete(queue);
});

/** Shows by letter, queued in that order: to be grouped first, or (`regroup` false) only fetched. */
async function queued(letters: string[], regroup = true) {
  const ids = new Map<string, string>();
  for (const [i, letter] of letters.entries()) {
    const id = uuidv7();
    ids.set(letter, id);
    await db.insert(titles).values({ id, kind: "show", dataSource: "tmdb", title: letter, originalTitle: letter });
    await db.insert(queue).values({ titleId: id, queuedAt: 1_000 + i, regroup });
  }
  return ids;
}
const rows = async () => db.select({ titleId: queue.titleId, attempts: queue.attempts, nextTryAt: queue.nextTryAt, regroup: queue.regroup }).from(queue).orderBy(asc(queue.queuedAt));
type Work = Pick<CatalogueImporter, "groupAnime" | "fetchAnime">;
const doing = (work: Partial<Work>): Work => ({ groupAnime: async () => ({ grouped: 0, failed: [] }), fetchAnime: async () => ({ fetched: 0 }), ...work });

test("shows are grouped, the oldest first, then their entries fetched together: a show waiting to be grouped isn't fetched", async () => {
  const ids = await queued(["A", "B", "C"]);
  const grouped: string[][] = [];
  const fetched: string[][] = [];
  const seasons = new AnimeSeasons(
    db,
    doing({
      groupAnime: async (titleIds) => (grouped.push(titleIds), { grouped: 1, failed: [] }),
      fetchAnime: async (titleIds) => (fetched.push(titleIds), { fetched: 4 }),
    }),
  );
  expect(await seasons.due("group")).toBe(true);
  expect(await seasons.due("fetch")).toBe(false);
  // Nothing grouped yet: nothing to fetch.
  expect(await seasons.fetch(undefined)).toEqual({ titles: 0, failed: 0, left: 0 });
  expect(await seasons.group(undefined, { limit: 2 })).toEqual({ titles: 2, grouped: 1, failed: 0, left: 1 });
  expect(grouped).toEqual([[ids.get("A")!, ids.get("B")!]]);
  expect(await seasons.fetch(undefined)).toEqual({ titles: 2, fetched: 4, failed: 0, left: 0 });
  expect(fetched).toEqual([[ids.get("A")!, ids.get("B")!]]);
  expect(await seasons.group(undefined)).toMatchObject({ titles: 1, left: 0 });
  expect(await seasons.fetch(undefined)).toMatchObject({ titles: 1, left: 0 });
  expect(fetched[1]).toEqual([ids.get("C")!]);
  expect(await rows()).toEqual([]);
  expect(await seasons.due("group")).toBe(false);
  expect(await seasons.due("fetch")).toBe(false);
});

test("grouping never waits for fetching: a fetch run that's taking its time leaves the grouping alone", async () => {
  const ids = await queued(["D"], false);
  await queued(["E"]);
  let release!: () => void;
  const seasons = new AnimeSeasons(
    db,
    doing({
      // D's AniList turn is a long way off.
      fetchAnime: () => new Promise((resolve) => (release = () => resolve({ fetched: 1 }))),
      groupAnime: async (titleIds) => ({ grouped: titleIds.length, failed: [] }),
    }),
  );
  const fetching = seasons.fetch(undefined);
  await Bun.sleep(10);
  expect(await seasons.group(undefined)).toMatchObject({ titles: 1, grouped: 1 });
  release();
  expect(await fetching).toMatchObject({ titles: 1, fetched: 1 });
  expect((await rows()).map((r) => [r.titleId === ids.get("D"), r.regroup])).toEqual([[false, false]]);
});

test("a title asked for again while a run has it is done again by the next; one whose fetch fails as a whole waits, and is let go after three tries", async () => {
  const ids = await queued(["F", "G"], false);
  let runs = 0;
  const seasons = new AnimeSeasons(
    db,
    doing({
      fetchAnime: async () => {
        runs++;
        // F is refreshed meanwhile: queued again.
        if (runs === 1) await db.update(queue).set({ queuedAt: Date.now() }).where(eq(queue.titleId, ids.get("F")!));
        if (runs >= 3) throw new Error("The database went away");
        return { fetched: 2 };
      },
    }),
  );
  expect(await seasons.fetch(undefined)).toMatchObject({ titles: 2, failed: 0, left: 1 });
  // F: free for the next run; G: done.
  expect(await rows()).toEqual([{ titleId: ids.get("F")!, attempts: 0, nextTryAt: 0, regroup: false }]);
  expect(await seasons.fetch(undefined)).toMatchObject({ titles: 1, left: 0 });
  await queued(["H"], false);
  expect(await seasons.fetch(undefined)).toMatchObject({ titles: 1, failed: 1, left: 1 });
  const [h] = await rows();
  expect(h).toMatchObject({ attempts: 1 });
  expect(h!.nextTryAt).toBeGreaterThan(Date.now() + 59 * 60_000);
  // Its third failure lets it go.
  await db.update(queue).set({ attempts: 2, nextTryAt: 0 });
  expect(await seasons.fetch(undefined)).toMatchObject({ titles: 1, failed: 1, left: 0 });
});

test("a show that can't be grouped waits; after three tries its entries are fetched into TMDB's seasons anyway", async () => {
  const ids = await queued(["I", "J"]);
  const seasons = new AnimeSeasons(
    db,
    doing({
      groupAnime: async (titleIds) => ({ grouped: 0, failed: titleIds.filter((id) => id === ids.get("J")) }),
    }),
  );
  expect(await seasons.group(undefined)).toMatchObject({ titles: 2, failed: 1, left: 1 });
  expect((await rows()).map((r) => [r.titleId === ids.get("I") ? "I" : "J", r.regroup, r.attempts])).toEqual([
    ["I", false, 0],
    ["J", true, 1],
  ]);
  await db.update(queue).set({ attempts: 2, nextTryAt: 0 }).where(eq(queue.titleId, ids.get("J")!));
  expect(await seasons.group(undefined)).toMatchObject({ titles: 1, failed: 1, left: 0 });
  expect(await seasons.left("fetch")).toBe(2);
});

test("when grouping fails as a whole (no anime id list), every show taken waits", async () => {
  await queued(["K", "L"]);
  const seasons = new AnimeSeasons(
    db,
    doing({
      groupAnime: async () => {
        throw new Error("The anime id list isn't available");
      },
    }),
  );
  expect(await seasons.group(undefined)).toMatchObject({ titles: 2, failed: 2, left: 2 });
  expect((await rows()).map((r) => r.attempts)).toEqual([1, 1]);
  expect(await seasons.due("group")).toBe(false);
});
