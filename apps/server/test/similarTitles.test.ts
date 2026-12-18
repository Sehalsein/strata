import { afterAll, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { catalogueSimilarQueue, credits, people, recommendations, titleLinks, titles } from "../src/db/schema";
import { uuidv7 } from "../src/db/uuid7";
import { SimilarTitles } from "../src/catalog/store/similar";
import { TmdbError, type Tmdb } from "../src/catalog/tmdb";
import { PostgresLeases } from "../src/leases";

const opened: Db[] = [];
afterAll(async () => {
  await Promise.all(opened.map((db) => closeDatabase(db)));
});

/**
 * Films by letter. A is the one someone opened; each lists the films TMDB calls similar.
 * Filled ones have their details (and their similar films, as stubs); the rest are stubs
 * TMDB fills when asked (C it hasn't any more; X fails twice before it answers).
 */
const SIMILAR: Record<string, string[]> = { A: ["B", "C", "D"], B: ["E", "F", "A"], D: ["G", "A"], E: ["H"], F: [], G: [], X: [] };
const FILLED = new Set(["A", "D"]);
/** G is a show; the rest are films. */
const SHOWS = new Set(["G"]);
/**
 * B's people, by TMDB id: its top-billed cast and makers have their own pages filled with
 * it (but one who has already); the rest of the cast and crew wait for someone to open them.
 */
const B_PEOPLE = [
  { tmdbId: 501, role: "cast" as const, ord: 0 },
  { tmdbId: 502, role: "cast" as const, ord: 1, filled: true },
  { tmdbId: 503, role: "cast" as const, ord: 25 },
  { tmdbId: 504, role: "crew" as const, ord: 0, job: "Director" },
  { tmdbId: 505, role: "crew" as const, ord: 1, job: "Sound Mixer" },
];

async function setup() {
  const db = await openDatabase("memory");
  opened.push(db);
  const ids = new Map<string, string>();
  const tmdbIds = new Map<number, string>();
  const stub = async (letter: string) => {
    if (ids.has(letter)) return ids.get(letter)!;
    const id = uuidv7();
    ids.set(letter, id);
    const tmdbId = letter.charCodeAt(0);
    tmdbIds.set(tmdbId, letter);
    await db.insert(titles).values({ id, kind: SHOWS.has(letter) ? "show" : "movie", dataSource: "tmdb", title: letter, originalTitle: letter, detailsAt: FILLED.has(letter) ? 1 : null });
    await db.insert(titleLinks).values({ source: SHOWS.has(letter) ? "tmdb_show" : "tmdb_movie", sourceId: String(letter.charCodeAt(0)), titleId: id });
    return id;
  };
  const listSimilar = async (letter: string) => {
    const list = await Promise.all((SIMILAR[letter] ?? []).map(stub));
    if (list.length) await db.insert(recommendations).values(list.map((recommendedId, position) => ({ titleId: ids.get(letter)!, position, recommendedId })));
  };
  for (const letter of ["A", "D", "X"]) await stub(letter);
  for (const letter of FILLED) await listSimilar(letter);
  const fills: { letter: string; quiet?: boolean; seasons?: string }[] = [];
  const refreshes: string[] = [];
  const persons: number[] = [];
  let xFailures = 0;
  const letterOf = (id: string) => [...ids].find(([, v]) => v === id)![0];
  // What CatalogueImporter does, as far as the job can tell: the details, the title's people, and its similar films as stubs.
  const importer = {
    fromTmdb: async (_tmdb: Tmdb, _kind: string, tmdbId: number, opts: { quiet?: boolean; seasons?: string } = {}) => {
      const letter = tmdbIds.get(tmdbId)!;
      if (letter === "C") throw new TmdbError("That title isn't in the catalog.", 404);
      if (letter === "X" && xFailures++ < 2) throw new TmdbError("The movie catalog isn't responding. Try again in a moment.", 502);
      fills.push({ letter, quiet: opts.quiet, seasons: opts.seasons });
      await db.update(titles).set({ detailsAt: Date.now() }).where(eq(titles.id, ids.get(letter)!));
      await listSimilar(letter);
      if (letter === "B") {
        for (const p of B_PEOPLE) {
          const personId = uuidv7();
          await db.insert(people).values({ id: personId, name: String(p.tmdbId), detailsAt: p.filled ? 1 : null });
          await db.insert(titleLinks).values({ source: "tmdb_person", sourceId: String(p.tmdbId), personId });
          await db.insert(credits).values({ titleId: ids.get("B")!, role: p.role, ord: p.ord, personId, job: p.job ?? null });
        }
      }
      return ids.get(letter)!;
    },
    // Its other sites (none here), quietly.
    refresh: async (titleId: string, _tmdb: Tmdb, opts: { quiet?: boolean } = {}) => {
      refreshes.push(`${letterOf(titleId)}${opts.quiet ? " quietly" : ""}`);
      return { fetched: [], failed: [] };
    },
    fromTmdbPerson: async (_tmdb: Tmdb, tmdbId: number) => {
      persons.push(tmdbId);
      return "";
    },
  };
  const leases = new PostgresLeases(db);
  const similar = new SimilarTitles(db, importer as never, leases);
  const queued = async () =>
    (await db.select({ id: catalogueSimilarQueue.titleId, level: catalogueSimilarQueue.level }).from(catalogueSimilarQueue).orderBy(asc(catalogueSimilarQueue.level), asc(catalogueSimilarQueue.titleId))).map((r) => `${[...ids].find(([, id]) => id === r.id)![0]}${r.level}`).sort();
  return { db, ids, similar, fills, queued, refreshes, persons, leases };
}
const tmdb = {} as Tmdb;

test("a title someone opened: its similar titles are filled, then theirs, and no further", async () => {
  const { ids, similar, fills, queued, refreshes, persons } = await setup();
  // A's stubs one step out; D is filled already, so its stub G is two.
  expect(await similar.queueFrom(ids.get("A")!)).toBe(3);
  expect(await queued()).toEqual(["B1", "C1", "G2"]);
  // Again: nothing new.
  expect(await similar.queueFrom(ids.get("A")!)).toBe(0);

  const first = await similar.run(tmdb);
  // B filled and its stubs queued a step further; C gone from TMDB; G filled (a show: every season), and nothing past it.
  expect(fills).toEqual([
    { letter: "B", quiet: true, seasons: "none" },
    { letter: "G", quiet: true, seasons: "all" },
  ]);
  // Each one's other sites, and B's top-billed cast and director not filled yet.
  expect(refreshes).toEqual(["B quietly", "G quietly"]);
  expect(persons.sort()).toEqual([501, 504]);
  expect(first).toEqual({ filled: 2, failed: 0, dropped: 1, left: 2 });
  expect(await queued()).toEqual(["E2", "F2"]);

  const second = await similar.run(tmdb);
  expect(fills.map((f) => f.letter)).toEqual(["B", "G", "E", "F"]);
  // E's own similar film (H) is three steps from A: left as a stub.
  expect(second).toEqual({ filled: 2, failed: 0, dropped: 0, left: 0 });
  expect(await queued()).toEqual([]);
});

test("a title queued two steps out that turns up one step out is moved nearer", async () => {
  const { db, ids, similar, fills, queued } = await setup();
  await similar.queueFrom(ids.get("D")!, 1);
  expect(await queued()).toEqual(["G2"]);
  // D opened: G is a step from it, and A (filled already) a step, so A's stubs are two.
  await similar.queueFrom(ids.get("D")!);
  expect(await queued()).toEqual(["B2", "C2", "G1"]);
  // G opened by someone meanwhile (filled): not fetched again, its similar titles queued (it has none).
  await db.update(titles).set({ detailsAt: 1 }).where(eq(titles.id, ids.get("G")!));
  expect(await similar.run(tmdb)).toEqual({ filled: 1, failed: 0, dropped: 1, left: 0 });
  expect(fills.map((f) => f.letter)).toEqual(["B"]);
});

test("nothing is fetched twice: a title being fetched for someone is left to them, and a run takes its rows", async () => {
  const { db, ids, similar, fills, queued, leases } = await setup();
  await similar.queueFrom(ids.get("A")!);
  // Someone opens B as the job runs: their request holds B's fetch lease (as reader.ts's does).
  expect(await leases.acquire(`title:${ids.get("B")}`, "someone", 60_000)).toBe(true);
  // Two runs at once (two servers): each row is taken by one of them.
  const [one, two] = await Promise.all([similar.run(tmdb, { limit: 2 }), similar.run(tmdb, { limit: 2 })]);
  expect(fills.map((f) => f.letter)).toEqual(["G"]);
  expect(one.filled + two.filled).toBe(1);
  expect(one.dropped + two.dropped).toBe(1);
  // B stays queued, out of the way until the claim lapses; their fetch fills it meanwhile.
  expect(await queued()).toEqual(["B1"]);
  await leases.release(`title:${ids.get("B")}`, "someone");
  await db.update(titles).set({ detailsAt: Date.now() }).where(eq(titles.id, ids.get("B")!));
  // Until the claim lapses, no run takes it again.
  expect(await similar.run(tmdb)).toEqual({ filled: 0, failed: 0, dropped: 0, left: 1 });
  await db.update(catalogueSimilarQueue).set({ nextTryAt: 0 });
  // Then: filled by their fetch, so not fetched again.
  expect(await similar.run(tmdb)).toEqual({ filled: 0, failed: 0, dropped: 0, left: 0 });
  expect(fills.map((f) => f.letter)).toEqual(["G"]);
});

test("a fill that fails is tried again later, an hour, then two", async () => {
  const { db, ids, similar, fills } = await setup();
  await db.insert(catalogueSimilarQueue).values({ titleId: ids.get("X")!, level: 1, queuedAt: 1 });
  expect(await similar.run(tmdb)).toEqual({ filled: 0, failed: 1, dropped: 0, left: 1 });
  const [waiting] = await db.select().from(catalogueSimilarQueue);
  expect(waiting!.attempts).toBe(1);
  expect(waiting!.nextTryAt - Date.now()).toBeGreaterThan(59 * 60_000);
  // Not tried again before then, nor due (nothing wakes the job for it).
  expect(await similar.due()).toBe(false);
  expect(await similar.run(tmdb)).toEqual({ filled: 0, failed: 0, dropped: 0, left: 1 });
  await db.update(catalogueSimilarQueue).set({ nextTryAt: 0 });
  expect(await similar.due()).toBe(true);
  await similar.run(tmdb);
  const [again] = await db.select().from(catalogueSimilarQueue);
  expect(again!.nextTryAt - Date.now()).toBeGreaterThan(119 * 60_000);
  await db.update(catalogueSimilarQueue).set({ nextTryAt: 0 });
  expect(await similar.run(tmdb)).toEqual({ filled: 1, failed: 0, dropped: 0, left: 0 });
  expect(fills.map((f) => f.letter)).toEqual(["X"]);
  expect(await similar.due()).toBe(false);
});
