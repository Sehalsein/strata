import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import {
  continueHiddenTitles,
  episodes,
  files,
  legacyContinueHidden,
  legacyProgress,
  legacyRatings,
  legacyReminders,
  legacySourcePicks,
  legacyWatchlist,
  organization,
  seasons,
  sourceChoices,
  titleLinks,
  titleRatings,
  titleReminders,
  titles,
  user,
  watchlistTitles,
  watchProgress,
} from "../src/db/schema";
import { TrackingAdoption } from "../src/adoptTracking";
import { ApiCache } from "../src/catalog/apiCache";
import { CatalogueIds } from "../src/catalog/store/ids";
import { CatalogueImporter } from "../src/catalog/store/importer";
import { CatalogueReader, CatalogueTmdb } from "../src/catalog/store/reader";
import { FetchOnce } from "../src/fetchOnce";
import { ImageCopies } from "../src/images/copies";
import { MemoryLeases } from "../src/leases";

// TMDB: film 50 is down until `down` is cleared (then TMDB hasn't it); nothing else is there.
let down = true;
const asked: string[] = [];
const tmdbFetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname.replace("/3", "");
  asked.push(path);
  if (path === "/movie/50" && down) return new Response("busy", { status: 500 });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

let db: Db;
let adoption: TrackingAdoption;
let tmdb: CatalogueTmdb;
let keyless: CatalogueTmdb;
const ORG = "o1";
let SHOW: string;
let FILM: string;
let ANIME: string;
const episode: Record<string, string> = {};

beforeAll(async () => {
  db = await openDatabase("memory");
  const once = new FetchOnce(new MemoryLeases(), { shareInFlight: true });
  const importer = new CatalogueImporter(db, new ImageCopies(db, null, once, tmdbFetch));
  const reader = new CatalogueReader(db, importer, once);
  tmdb = new CatalogueTmdb(reader, new ApiCache(db), () => "key", () => "en-US", tmdbFetch);
  keyless = new CatalogueTmdb(reader, new ApiCache(db), () => undefined, () => "en-US", tmdbFetch);
  adoption = new TrackingAdoption(db, new CatalogueIds(db, reader, importer));

  const now = new Date();
  await db.insert(user).values([
    { id: "u1", name: "One", email: "one@users.strata", createdAt: now, updatedAt: now },
    { id: "u2", name: "Two", email: "two@users.strata", createdAt: now, updatedAt: now },
  ]);
  await db.insert(organization).values({ id: ORG, name: "Home", slug: "home", createdAt: now });
  // What the catalogue has already: TMDB's show 100 and film 200, and an anime whose
  // season 2 AniList lists as entry 301, from the season's episode 13.
  const made = await db
    .insert(titles)
    .values([
      { kind: "show", dataSource: "tmdb", title: "Show", originalTitle: "Show" },
      { kind: "movie", dataSource: "tmdb", title: "Film", originalTitle: "Film" },
      { kind: "show", dataSource: "tmdb", title: "Anime", originalTitle: "Anime" },
    ])
    .returning({ id: titles.id });
  [SHOW, FILM, ANIME] = made.map((t) => t.id) as [string, string, string];
  const [s1, a2] = await db.insert(seasons).values([{ titleId: SHOW, seasonNumber: 1 }, { titleId: ANIME, seasonNumber: 2 }]).returning({ id: seasons.id });
  const eps = await db
    .insert(episodes)
    .values([
      { titleId: SHOW, seasonId: s1!.id, episodeNumber: 1 },
      { titleId: SHOW, seasonId: s1!.id, episodeNumber: 2 },
      { titleId: ANIME, seasonId: a2!.id, episodeNumber: 15 },
    ])
    .returning({ id: episodes.id });
  [episode.s1e1, episode.s1e2, episode.a2e15] = eps.map((e) => e.id) as [string, string, string];
  await db.insert(titleLinks).values([
    { provider: "tmdb_show", externalId: "100", titleId: SHOW },
    { provider: "tmdb_movie", externalId: "200", titleId: FILM },
    { provider: "anilist", externalId: "301", titleId: ANIME, seasonId: a2!.id, episodeOffset: 12 },
  ]);
});
afterAll(() => closeDatabase(db));

const file = (ref: string, mediaType: "movie" | "episode", legacySource: "tmdb" | "anilist", legacyTitleId: number, legacySeason: number | null = null, legacyEpisode: number | null = null) => ({
  organizationId: ORG,
  provider: "local" as const,
  ref,
  name: ref,
  size: 1,
  mediaType,
  legacySource,
  legacyTitleId,
  legacySeason,
  legacyEpisode,
  matchStatus: "matched" as const,
  addedAt: 1,
});
const fileRow = async (ref: string) => (await db.select({ titleId: files.titleId, season: files.season, episode: files.episode, status: files.matchStatus, legacy: files.legacyTitleId }).from(files).where(eq(files.ref, ref)))[0];

test("rows naming titles the catalogue links move to its tables, and files are matched as it numbers them", async () => {
  await db.insert(legacyProgress).values([
    { userId: "u1", source: "tmdb", mediaType: "movie", titleId: 200, positionMs: 100, durationMs: 1000, updatedAt: 10 },
    { userId: "u1", source: "tmdb", mediaType: "episode", titleId: 100, season: 1, episode: 2, positionMs: 200, durationMs: 1000, updatedAt: 20 },
    // AniList's entry 301, episode 3: the anime's S2 E15.
    { userId: "u1", source: "anilist", mediaType: "episode", titleId: 301, season: 1, episode: 3, positionMs: 300, durationMs: 1000, updatedAt: 30 },
    // An episode TMDB doesn't list either: it goes.
    { userId: "u1", source: "tmdb", mediaType: "episode", titleId: 100, season: 1, episode: 9, positionMs: 400, durationMs: 1000, updatedAt: 40 },
  ]);
  await db.insert(legacyWatchlist).values({ userId: "u1", source: "tmdb", type: "show", titleId: 100, addedAt: 5 });
  await db.insert(legacyReminders).values({ userId: "u1", source: "tmdb", type: "movie", titleId: 200, createdAt: 6 });
  await db.insert(legacyRatings).values({ userId: "u1", source: "tmdb", type: "movie", titleId: 200, rating: "love", ratedAt: 7 });
  await db.insert(legacyContinueHidden).values({ userId: "u1", source: "anilist", type: "show", titleId: 301, hiddenAt: 8 });
  await db.insert(legacySourcePicks).values({ userId: "u1", organizationId: ORG, source: "tmdb", mediaType: "episode", titleId: 100, season: 1, episode: 2, candidateId: "c1", updatedAt: 9 });
  await db.insert(files).values([
    file("film.mkv", "movie", "tmdb", 200),
    file("show.s01e01.mkv", "episode", "tmdb", 100, 1, 1),
    file("anime - 03.mkv", "episode", "anilist", 301, 1, 3),
    file("show.s01e09.mkv", "episode", "tmdb", 100, 1, 9),
  ]);
  expect(await adoption.waiting(10, true)).toEqual([
    { source: "anilist", type: "show", id: 301 },
    { source: "tmdb", type: "movie", id: 200 },
    { source: "tmdb", type: "show", id: 100 },
  ]);

  expect(await adoption.left()).toEqual({ titles: 3, tmdbTitles: 2, rows: { progress: 4, myList: 1, ratings: 1, reminders: 1, hidden: 1, picks: 1, files: 4 } });

  expect(await adoption.run(tmdb)).toEqual({ titles: 3, rows: 12, gone: 0 });
  expect(await adoption.left()).toEqual({ titles: 0, tmdbTitles: 0, rows: { progress: 0, myList: 0, ratings: 0, reminders: 0, hidden: 0, picks: 0, files: 0 } });

  const progress = await db.select({ itemId: watchProgress.itemId, titleId: watchProgress.titleId, episodeId: watchProgress.episodeId, positionMs: watchProgress.positionMs }).from(watchProgress).where(eq(watchProgress.userId, "u1"));
  expect(progress.sort((a, b) => a.positionMs - b.positionMs)).toEqual([
    { itemId: FILM, titleId: FILM, episodeId: null, positionMs: 100 },
    { itemId: episode.s1e2!, titleId: SHOW, episodeId: episode.s1e2!, positionMs: 200 },
    { itemId: episode.a2e15!, titleId: ANIME, episodeId: episode.a2e15!, positionMs: 300 },
  ]);
  expect(await db.select({ titleId: watchlistTitles.titleId, addedAt: watchlistTitles.addedAt }).from(watchlistTitles)).toEqual([{ titleId: SHOW, addedAt: 5 }]);
  expect(await db.select({ titleId: titleReminders.titleId }).from(titleReminders)).toEqual([{ titleId: FILM }]);
  expect(await db.select({ titleId: titleRatings.titleId, rating: titleRatings.rating }).from(titleRatings)).toEqual([{ titleId: FILM, rating: "love" }]);
  expect(await db.select({ titleId: continueHiddenTitles.titleId }).from(continueHiddenTitles)).toEqual([{ titleId: ANIME }]);
  expect(await db.select({ itemId: sourceChoices.itemId, candidateId: sourceChoices.candidateId }).from(sourceChoices)).toEqual([{ itemId: episode.s1e2!, candidateId: "c1" }]);

  expect(await fileRow("film.mkv")).toEqual({ titleId: FILM, season: null, episode: null, status: "matched", legacy: null });
  expect(await fileRow("show.s01e01.mkv")).toEqual({ titleId: SHOW, season: 1, episode: 1, status: "matched", legacy: null });
  expect(await fileRow("anime - 03.mkv")).toEqual({ titleId: ANIME, season: 2, episode: 15, status: "matched", legacy: null });
  // The episode the catalogue hasn't: back to the matcher.
  expect(await fileRow("show.s01e09.mkv")).toEqual({ titleId: null, season: null, episode: null, status: "pending", legacy: null });

  for (const table of [legacyProgress, legacyWatchlist, legacyReminders, legacyRatings, legacyContinueHidden, legacySourcePicks]) expect(await db.select().from(table)).toEqual([]);
  expect(await adoption.waiting(10, true)).toEqual([]);
  expect(await adoption.run(tmdb)).toEqual({ titles: 0, rows: 0, gone: 0 });
});

test("a title TMDB answers 404 for goes, with its rows; its files go back to the matcher", async () => {
  await db.insert(legacyProgress).values({ userId: "u1", source: "tmdb", mediaType: "movie", titleId: 404, positionMs: 1, durationMs: 10, updatedAt: 1 });
  await db.insert(legacyWatchlist).values({ userId: "u1", source: "tmdb", type: "movie", titleId: 404, addedAt: 1 });
  await db.insert(files).values(file("gone.mkv", "movie", "tmdb", 404));

  expect(await adoption.run(tmdb)).toEqual({ titles: 0, rows: 0, gone: 2 });
  expect(asked).toContain("/movie/404");
  expect(await db.select().from(legacyProgress)).toEqual([]);
  expect(await db.select().from(legacyWatchlist)).toEqual([]);
  expect(await fileRow("gone.mkv")).toEqual({ titleId: null, season: null, episode: null, status: "pending", legacy: null });
  expect(await adoption.waiting(10, true)).toEqual([]);
});

test("any other failure stops the run and leaves the rows for the next; without a TMDB key, TMDB's titles wait", async () => {
  await db.insert(legacyProgress).values([
    { userId: "u2", source: "tmdb", mediaType: "movie", titleId: 50, positionMs: 1, durationMs: 10, updatedAt: 1 },
    { userId: "u2", source: "tmdb", mediaType: "movie", titleId: 200, positionMs: 2, durationMs: 10, updatedAt: 2 },
  ]);

  // No key: only AniList's titles are looked at, and there are none.
  expect(await adoption.waiting(10, false)).toEqual([]);
  expect(await adoption.run(keyless)).toEqual({ titles: 0, rows: 0, gone: 0 });

  // TMDB fails on film 50: film 200, after it, waits too, and the run says why it stopped.
  expect(await adoption.run(tmdb)).toEqual({ titles: 0, rows: 0, gone: 0, stopped: expect.stringContaining("Couldn't bring in TMDB's movie 50") });
  expect((await db.select({ id: legacyProgress.titleId }).from(legacyProgress)).map((r) => r.id).sort()).toEqual([200, 50]);
  expect(await db.select().from(watchProgress).where(eq(watchProgress.userId, "u2"))).toEqual([]);

  // TMDB answers again (it hasn't film 50): that one goes, film 200 moves.
  down = false;
  expect(await adoption.run(tmdb)).toEqual({ titles: 1, rows: 1, gone: 1 });
  expect(await db.select().from(legacyProgress)).toEqual([]);
  expect(await db.select({ itemId: watchProgress.itemId, positionMs: watchProgress.positionMs }).from(watchProgress).where(eq(watchProgress.userId, "u2"))).toEqual([{ itemId: FILM, positionMs: 2 }]);
});
