import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { episodes, files, organization, seasonNumbering, seasons, titleLinks } from "../src/db/schema";
import { ApiCache } from "../src/catalog/apiCache";
import type { TmdbShow } from "../src/catalog/tmdb";
import { AnimeIds, fileAnimeIdStore, type RawEntry } from "../src/catalog/anime/ids";
import { CatalogueImporter } from "../src/catalog/store/importer";
import { CatalogueIds } from "../src/catalog/store/ids";
import { releaseLayout } from "../src/catalog/store/numbering";
import { CatalogueReader, CatalogueTmdb } from "../src/catalog/store/reader";
import { ImageCopies } from "../src/images/copies";
import { FetchOnce } from "../src/fetchOnce";
import { MemoryLeases } from "../src/leases";

// MARK: - The layout itself

const entry = (tmdbSeason: number | undefined, tmdbOffset: number, tvdbSeason: number | undefined, tvdbOffset = 0) => ({ tmdbSeason, tmdbOffset, tvdbSeason, tvdbOffset });

describe("release layout", () => {
  test("Frieren: three release seasons in TMDB's first", () => {
    const layout = releaseLayout([entry(1, 0, 1), entry(1, 28, 2), entry(1, 38, 3), entry(0, 0, 0)], [0, 1])!;
    expect(layout.parts).toEqual([
      { tmdbSeason: 1, shift: 0, season: 1 },
      { tmdbSeason: 1, shift: 28, season: 2 },
      { tmdbSeason: 1, shift: 38, season: 3 },
    ]);
    expect(layout.place(1, 28)).toEqual({ season: 1, episode: 28 });
    expect(layout.place(1, 29)).toEqual({ season: 2, episode: 1 });
    expect(layout.place(1, 40)).toEqual({ season: 3, episode: 2 });
    expect(layout.place(0, 1)).toEqual({ season: 0, episode: 1 });
    expect(layout.tmdb(2, 3)).toEqual({ season: 1, episode: 31 });
    expect(layout.tmdbSeasonOf(3)).toBe(1);
  });

  test("a release season in two cours is one season", () => {
    // Jujutsu Kaisen's third: TMDB's first from episode 48, its second cour from 60.
    const layout = releaseLayout([entry(1, 0, 1), entry(2, 0, 2), entry(1, 47, 3), entry(1, 59, 3, 12)], [1, 2])!;
    expect(layout.partsOf(1)).toEqual([
      { tmdbSeason: 1, shift: 0, season: 1 },
      { tmdbSeason: 1, shift: 47, season: 3 },
    ]);
    expect(layout.place(1, 60)).toEqual({ season: 3, episode: 13 });
    expect(layout.place(2, 5)).toEqual({ season: 2, episode: 5 });
  });

  test("TMDB's seasons stand when the list's are the same, or can't be laid over them", () => {
    // Attack on Titan: release seasons are TMDB's, parts and all.
    expect(releaseLayout([entry(1, 0, 1), entry(3, 0, 3), entry(3, 12, 3, 12), entry(0, 0, 0)], [0, 1, 2, 3])).toBeNull();
    // One Piece: numbered straight through.
    expect(releaseLayout([entry(undefined, 0, undefined)], [1, 2])).toBeNull();
    // TMDB has a season 2 of its own while the list puts its season 2 in TMDB's first.
    expect(releaseLayout([entry(1, 0, 1), entry(1, 12, 2)], [1, 2])).toBeNull();
    // A release season TMDB starts partway through.
    expect(releaseLayout([entry(1, 0, 1), entry(2, 0, 1, 12)], [1, 2])).toBeNull();
  });
});

// MARK: - Importing by it

const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const calls = new Map<string, number>();
const asked = (path: string) => calls.get(path) ?? 0;

/** Shows shaped like Frieren on TMDB (800, 802): one season of 40, three release seasons in it. 801 numbers as TMDB does. */
const air = (n: number) => (n <= 28 ? "2023-10-01" : n <= 38 ? "2026-01-16" : "2099-01-01");
const tmdbFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/3", "");
  calls.set(path, asked(path) + 1);
  const show = path.match(/^\/tv\/(\d+)$/);
  if (show && (show[1] === "800" || show[1] === "802")) {
    const id = Number(show[1]);
    return json({
      id,
      name: `Journey ${id}`,
      original_name: "旅",
      original_language: "ja",
      genres: [{ id: 16, name: "Animation" }],
      status: "Returning Series",
      first_air_date: "2023-09-29",
      seasons: [
        { season_number: 0, name: "Specials", episode_count: 1 },
        { season_number: 1, name: "Season 1", episode_count: 40, air_date: "2023-09-29", overview: "After the journey.", poster_path: "/s1.jpg" },
      ],
      last_episode_to_air: { id: id * 1000 + 38, season_number: 1, episode_number: 38, name: "Episode 38", air_date: air(38) },
      next_episode_to_air: { id: id * 1000 + 39, season_number: 1, episode_number: 39, name: "Episode 39", air_date: air(39) },
    });
  }
  const season = path.match(/^\/tv\/(80[02])\/season\/(\d+)$/);
  if (season) {
    const id = Number(season[1]);
    if (season[2] === "0") return json({ season_number: 0, name: "Specials", episodes: [{ id: id * 1000 + 900, season_number: 0, episode_number: 1, name: "Special" }] });
    if (season[2] !== "1") return new Response("{}", { status: 404 });
    return json({
      season_number: 1,
      name: "Season 1",
      overview: "After the journey.",
      episodes: Array.from({ length: 40 }, (_, i) => ({ id: id * 1000 + i + 1, season_number: 1, episode_number: i + 1, name: `Episode ${i + 1}`, air_date: air(i + 1), still_path: `/e${i + 1}.jpg` })),
    });
  }
  if (path === "/tv/801") {
    return json({
      id: 801,
      name: "Walls",
      original_language: "ja",
      genres: [{ id: 16, name: "Animation" }],
      status: "Ended",
      seasons: [
        { season_number: 1, name: "Season 1", episode_count: 2 },
        { season_number: 2, name: "Season 2", episode_count: 2 },
      ],
    });
  }
  const walls = path.match(/^\/tv\/801\/season\/(\d)$/);
  if (walls) {
    const n = Number(walls[1]);
    return json({ season_number: n, episodes: [1, 2].map((e) => ({ id: 801000 + n * 10 + e, season_number: n, episode_number: e, name: `S${n}E${e}`, air_date: "2020-01-01" })) });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const frieren = (tmdb: number, anilist: number): RawEntry[] => [
  { anilist_id: anilist + 1, type: "TV", themoviedb_id: { tv: tmdb }, season: { tvdb: 1, tmdb: 1 }, episode_offset: { tvdb: 0, tmdb: 0 } },
  { anilist_id: anilist + 2, kitsu_id: anilist + 2, type: "TV", themoviedb_id: { tv: tmdb }, season: { tvdb: 2, tmdb: 1 }, episode_offset: { tvdb: 0, tmdb: 28 } },
  { anilist_id: anilist + 3, type: "TV", themoviedb_id: { tv: tmdb }, season: { tvdb: 3, tmdb: 1 }, episode_offset: { tvdb: 0, tmdb: 38 } },
  { anilist_id: anilist + 4, type: "OVA", themoviedb_id: { tv: tmdb }, season: { tvdb: 0, tmdb: 0 }, episode_offset: { tvdb: 0, tmdb: 0 } },
];
const walls: RawEntry[] = [
  { anilist_id: 3001, type: "TV", themoviedb_id: { tv: 801 }, season: { tvdb: 1, tmdb: 1 } },
  { anilist_id: 3002, type: "TV", themoviedb_id: { tv: 801 }, season: { tvdb: 2, tmdb: 2 } },
  { anilist_id: 3003, type: "TV", themoviedb_id: { tv: 801 }, season: { tvdb: 2, tmdb: 2 }, episode_offset: { tvdb: 1, tmdb: 1 } },
];

let db: Db;
let importer: CatalogueImporter;
let tmdb: CatalogueTmdb;
let ids: CatalogueIds;
const anime = new AnimeIds(fileAnimeIdStore("/nonexistent"));
beforeAll(async () => {
  db = await openDatabase("memory");
  anime.index([...frieren(800, 1000), ...walls]);
  const once = new FetchOnce(new MemoryLeases(), { shareInFlight: true });
  importer = new CatalogueImporter(db, new ImageCopies(db, null, once, tmdbFetch), { ids: anime, anilist: {} as never, kitsu: {} as never });
  const reader = new CatalogueReader(db, importer, once);
  tmdb = new CatalogueTmdb(reader, new ApiCache(db), () => "key", () => "en-US", tmdbFetch);
  ids = new CatalogueIds(db, reader, importer, anime);
});
afterAll(() => closeDatabase(db));

const seasonsOf = async (titleId: string) =>
  (await db.select({ n: seasons.seasonNumber, name: seasons.name, count: seasons.episodeCount }).from(seasons).where(eq(seasons.titleId, titleId)).orderBy(asc(seasons.seasonNumber))).map((s) => [s.n, s.name, s.count]);
const episodeIdOf = async (tmdbId: number) => (await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.tmdbId, tmdbId)))[0]?.id;
const linkOf = async (provider: string, externalId: number) =>
  (await db.select({ season: seasons.seasonNumber, offset: titleLinks.episodeOffset }).from(titleLinks).leftJoin(seasons, eq(seasons.id, titleLinks.seasonId)).where(and(eq(titleLinks.provider, provider), eq(titleLinks.externalId, String(externalId)))))[0];

describe("an anime numbered by its release seasons", () => {
  let show: string;
  beforeAll(async () => {
    show = await importer.fromTmdb(tmdb, "show", 800, { seasons: "none" });
  });

  test("its seasons are the release seasons, under one title", async () => {
    expect(await seasonsOf(show)).toEqual([
      [0, "Specials", 1],
      [1, "Season 1", 28],
      [2, "Season 2", 10],
      [3, "Season 3", 2],
    ]);
    const numbering = await db.select({ ext: seasonNumbering.extSeason, shift: seasonNumbering.episodeOffset }).from(seasonNumbering).innerJoin(seasons, eq(seasons.id, seasonNumbering.seasonId)).where(eq(seasons.titleId, show)).orderBy(asc(seasons.seasonNumber));
    expect(numbering).toEqual([
      { ext: 1, shift: 0 },
      { ext: 1, shift: 28 },
      { ext: 1, shift: 38 },
    ]);
  });

  test("the anime sites' entries are linked to the season each is", async () => {
    expect(await linkOf("anilist", 1001)).toEqual({ season: 1, offset: 0 });
    expect(await linkOf("anilist", 1002)).toEqual({ season: 2, offset: 0 });
    expect(await linkOf("kitsu", 1002)).toEqual({ season: 2, offset: 0 });
    expect(await linkOf("anilist", 1003)).toEqual({ season: 3, offset: 0 });
    expect(await linkOf("anilist", 1004)).toEqual({ season: 0, offset: 0 });
    expect(await ids.episodeOn(show, "anilist", 2, 4)).toEqual({ id: 1002, episode: 4 });
  });

  test("opening a release season fills it from TMDB's season it's part of, and its siblings with it", async () => {
    const second = await tmdb.seasonOf(show, 2);
    expect(second.season_number).toBe(2);
    expect(second.episodes.map((e) => [e.episode_number, e.name])).toEqual(Array.from({ length: 10 }, (_, i) => [i + 1, `Episode ${i + 29}`]));
    expect(asked("/tv/800/season/1")).toBe(1);
    const first = await tmdb.seasonOf(show, 1);
    expect(first.episodes).toHaveLength(28);
    expect((await tmdb.seasonOf(show, 3)).episodes.map((e) => e.name)).toEqual(["Episode 39", "Episode 40"]);
    expect(asked("/tv/800/season/1")).toBe(1);
    // Specials are TMDB's season 0.
    expect((await tmdb.seasonOf(show, 0)).episodes.map((e) => e.name)).toEqual(["Special"]);
  });

  test("the last and next episodes are where they are here", async () => {
    const detail = (await tmdb.title(show)) as unknown as TmdbShow;
    expect(detail.last_episode_to_air).toMatchObject({ season_number: 2, episode_number: 10 });
    expect(detail.next_episode_to_air).toMatchObject({ season_number: 3, episode_number: 1 });
  });

  test("TMDB's numbers and the catalogue's translate both ways", async () => {
    expect(await ids.fromTmdb(show, 1, 30)).toEqual({ season: 2, episode: 2 });
    expect(await ids.onTmdb(show, 2, 2)).toEqual({ season: 1, episode: 30 });
    expect(await ids.onTmdb(show, 0, 1)).toEqual({ season: 0, episode: 1 });
  });
});

describe("an anime whose release seasons are TMDB's", () => {
  test("keeps TMDB's seasons", async () => {
    const show = await importer.fromTmdb(tmdb, "show", 801, { seasons: "all" });
    expect(await seasonsOf(show)).toEqual([
      [1, "Season 1", 2],
      [2, "Season 2", 2],
    ]);
    expect(await ids.layout(show)).toBeNull();
    expect(await linkOf("anilist", 3003)).toEqual({ season: 2, offset: 1 });
    expect(await ids.fromTmdb(show, 2, 2)).toEqual({ season: 2, episode: 2 });
  });
});

describe("a show already here in TMDB's seasons", () => {
  test("moves to its release seasons on its next refresh, each episode keeping its id", async () => {
    // Brought in before the id list knew its release seasons: one season of 40.
    const show = await importer.fromTmdb(tmdb, "show", 802, { seasons: "all" });
    expect((await seasonsOf(show)).find((s) => s[0] === 1)).toEqual([1, "Season 1", 40]);
    const thirtieth = await episodeIdOf(802030);
    // A file the library matched to its episode 30 then.
    await db.insert(organization).values({ id: "home", name: "Home", slug: "home", createdAt: new Date() });
    const [file] = await db.insert(files).values({ organizationId: "home", provider: "local", ref: "/f/30.mkv", name: "30.mkv", size: 1, mediaType: "episode", titleId: show, season: 1, episode: 30, matchStatus: "matched" }).returning({ id: files.id });

    anime.index([...frieren(800, 1000), ...walls, ...frieren(802, 5000)]);
    await importer.fromTmdb(tmdb, "show", 802, { seasons: "none" });
    expect((await db.select({ season: files.season, episode: files.episode }).from(files).where(eq(files.id, file!.id)))[0]).toEqual({ season: 2, episode: 2 });
    // Season 1 holds all 40 until it's filled again.
    expect(await seasonsOf(show)).toEqual([
      [0, "Specials", 1],
      [1, "Season 1", 40],
      [2, "Season 2", 10],
      [3, "Season 3", 2],
    ]);
    // Seasons filled in the old layout are due again; the next fill moves their episodes.
    const second = await tmdb.seasonOf(show, 2);
    for (let i = 0; i < 100 && (await db.select().from(episodes).where(eq(episodes.id, thirtieth!)))[0]?.episodeNumber !== 2; i++) await Bun.sleep(20);
    const [moved] = await db.select({ n: episodes.episodeNumber, season: seasons.seasonNumber }).from(episodes).innerJoin(seasons, eq(seasons.id, episodes.seasonId)).where(eq(episodes.id, thirtieth!));
    expect(moved).toEqual({ n: 2, season: 2 });
    expect(second.season_number).toBe(2);
    expect((await tmdb.seasonOf(show, 1)).episodes).toHaveLength(28);
    expect((await seasonsOf(show)).find((s) => s[0] === 1)).toEqual([1, "Season 1", 28]);
    expect(await linkOf("anilist", 5002)).toEqual({ season: 2, offset: 0 });
  });
});
