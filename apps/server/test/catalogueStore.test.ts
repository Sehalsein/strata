import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { animeEntries, animeRelations, apiCache, catalogueAnimeQueue, episodes, episodeSources, imageFiles, images, seasons, skipLookups, titleLinks, titles, titleSources } from "../src/db/schema";
import { ApiCache } from "../src/catalog/apiCache";
import { Tmdb } from "../src/catalog/tmdb";
import type { Anilist, AnilistTitle } from "../src/catalog/anime/anilist";
import { AnimeIds, type RawEntry } from "../src/catalog/anime/ids";
import type { Kitsu, KitsuDetails, KitsuEpisode } from "../src/catalog/anime/kitsu";
import { CatalogueImporter } from "../src/catalog/store/importer";
import { CatalogueEditor } from "../src/catalog/store/editor";
import { linkedIds } from "../src/catalog/store/links";
import { bestFit, fitScore, type ArtworkCandidate } from "../src/catalog/store/artwork";
import { ImageCopies, storageKey } from "../src/images/copies";
import { MemoryImages } from "../src/images/store";
import { sniffImage } from "../src/images/sniff";
import { FetchOnce } from "../src/fetchOnce";
import { MemoryLeases } from "../src/leases";
import { jpeg, png } from "./pictures";

/** Our episode TMDB names `tmdbId`, by its link. */
const onTmdb = (tmdbId: number) => sql`${episodes.id} IN (SELECT episode_id FROM title_links WHERE source = 'tmdb_episode' AND source_id = ${String(tmdbId)})`;

// MARK: - A TMDB stand-in

let tmdbShowName = "Frieren: Beyond Journey's End";
let season1 = [
  { id: 501, episode_number: 1, name: "The Journey's End", air_date: "2023-09-29", still_path: "/s1.jpg" },
  { id: 502, episode_number: 2, name: "It Didn't Have to Be Magic...", air_date: "2023-09-29", still_path: "/s2.jpg" },
];
let tmdbCalls = 0;
const tmdbFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/3", "");
  const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
  if (url.host === "image.tmdb.org") return new Response(path.includes("/logo") ? png(800, 300) : jpeg(2000, 3000), { headers: { "Content-Type": "image/jpeg" } });
  if (url.host === "img.anili.st") return new Response(jpeg(460, 650));
  tmdbCalls++;
  expect(url.searchParams.has("language")).toBe(false); // every language's pictures
  if (path === "/tv/209867") {
    return json({
      id: 209867,
      name: tmdbShowName,
      original_name: "葬送のフリーレン",
      original_language: "ja",
      overview: "An elf mage outlives her party.",
      first_air_date: "2023-09-29",
      status: "Returning Series",
      episode_run_time: [24],
      genres: [{ id: 16, name: "Animation" }, { id: 10759, name: "Action & Adventure" }],
      poster_path: "/p-en.jpg",
      backdrop_path: "/b-none.jpg",
      popularity: 120,
      seasons: [{ season_number: 1, name: "Season 1", episode_count: season1.length }],
      last_episode_to_air: { season_number: 1, episode_number: 2 },
      created_by: [{ id: 77, name: "Kanehito Yamada" }],
      credits: { cast: [{ id: 90, name: "Atsumi Tanezaki", character: "Frieren", order: 0 }], crew: [{ id: 91, name: "Keiichiro Saito", job: "Director", department: "Directing" }, { id: 92, name: "Caterer", job: "Catering" }] },
      recommendations: { results: [{ id: 30984, name: "Bleach", media_type: "tv", poster_path: "/bleach.jpg" }] },
      content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-14" }] },
      external_ids: { imdb_id: "tt22248376", tvdb_id: 424536 },
      videos: { results: [{ key: "abc", site: "YouTube", type: "Trailer", name: "Trailer", official: true }] },
      images: {
        posters: [
          { file_path: "/p-en.jpg", width: 2000, height: 3000, iso_639_1: "en", vote_average: 5.5, vote_count: 4 },
          { file_path: "/p-none.jpg", width: 2000, height: 3000, iso_639_1: null, vote_average: 5.2, vote_count: 2 },
          { file_path: "/p-ja.jpg", width: 1400, height: 2100, iso_639_1: "ja", vote_average: 6, vote_count: 9 },
        ],
        backdrops: [
          { file_path: "/b-none.jpg", width: 3840, height: 2160, iso_639_1: null, vote_average: 5.3, vote_count: 3 },
          { file_path: "/b-en.jpg", width: 1920, height: 1080, iso_639_1: "en", vote_average: 5.1, vote_count: 1 },
        ],
        logos: [
          { file_path: "/logo-en.png", width: 800, height: 300, iso_639_1: "en", vote_average: 5, vote_count: 2 },
          { file_path: "/logo-ja.png", width: 800, height: 300, iso_639_1: "ja", vote_average: 9, vote_count: 9 },
          { file_path: "/logo-en.svg", width: 800, height: 300, iso_639_1: "en", vote_average: 10, vote_count: 9 },
        ],
      },
      translations: { translations: [{ iso_639_1: "fr", iso_3166_1: "FR", data: { name: "Frieren", overview: "Une elfe…" } }, { iso_639_1: "en", iso_3166_1: "US", data: { name: "Frieren" } }] },
    });
  }
  if (path === "/tv/209867/season/1") return json({ season_number: 1, name: "Season 1", episodes: season1, images: { posters: [{ file_path: "/season1.jpg", width: 1000, height: 1500, iso_639_1: null }] } });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const anilistTitle: AnilistTitle = {
  id: 999001,
  format: "TV",
  episodes: 12,
  title: { english: "An Anime TMDB Lacks", romaji: "Tmdb ni Nai Anime", native: "TMDBにないアニメ" },
  description: "A <i>small</i> show.<br>Nobody else lists it.",
  status: "FINISHED",
  duration: 23,
  genres: ["Action", "Slice of Life"],
  startDate: { year: 2024, month: 4, day: 6 },
  coverImage: { extraLarge: "https://img.anili.st/cover.jpg" },
  bannerImage: "https://img.anili.st/banner.jpg",
  averageScore: 71,
  idMal: 55001,
  trailer: { id: "yt1", site: "youtube" },
};
// Frieren's first season on AniList: when its third episode airs (a day after TMDB says).
const frierenOnAnilist: AnilistTitle = {
  id: 154587,
  format: "TV",
  episodes: 28,
  title: { english: "Frieren: Beyond Journey's End", romaji: "Sousou no Frieren", native: "葬送のフリーレン" },
  status: "FINISHED",
  genres: ["Adventure", "Drama", "Fantasy"],
  startDate: { year: 2023, month: 9, day: 29 },
  coverImage: { extraLarge: "https://img.anili.st/frieren.jpg" },
  airingSchedule: { nodes: [{ episode: 3, airingAt: Date.parse("2023-10-07T15:00:00Z") / 1000 }] },
};
// A sequel AniList lists on its own, that no other site has: the season after its prequel.
const sequelOnAnilist: AnilistTitle = {
  id: 999002,
  format: "TV",
  episodes: 6,
  title: { english: "An Anime TMDB Lacks 2", romaji: "Tmdb ni Nai Anime 2", native: "TMDBにないアニメ2" },
  status: "RELEASING",
  startDate: { year: 2025, month: 1, day: 10 },
  averageScore: 74,
  studios: { nodes: [{ name: "Studio Small", isAnimationStudio: true }, { name: "A Publisher", isAnimationStudio: false }] },
  nextAiringEpisode: { episode: 5, airingAt: Date.parse("2099-01-10T15:00:00Z") / 1000 },
  airingSchedule: { nodes: [{ episode: 5, airingAt: Date.parse("2099-01-10T15:00:00Z") / 1000 }] },
  relations: {
    edges: [
      { relationType: "PREQUEL", node: { id: 999001, type: "ANIME", format: "TV", title: { english: "An Anime TMDB Lacks" } } },
      { relationType: "SIDE_STORY", node: { id: 999003, type: "ANIME", format: "MOVIE", title: { english: "An Anime TMDB Lacks: The Film" } } },
      { relationType: "ADAPTATION", node: { id: 30001, type: "MANGA", format: "MANGA", title: { english: "The Manga" } } },
    ],
  },
};
const anilistEntries = [anilistTitle, frierenOnAnilist, sequelOnAnilist];
/** What each request to AniList asked for: one entry, or several together. */
const anilistRequests: number[][] = [];
const anilist = {
  title: async (id: number) => (anilistRequests.push([id]), anilistEntries.find((a) => a.id === id) ?? null),
  titles: async (ids: number[]) => (anilistRequests.push([...ids].sort()), new Map(anilistEntries.filter((a) => ids.includes(a.id)).map((a) => [a.id, a]))),
  uncached() {
    return this;
  },
} as unknown as Anilist;

// Kitsu's Frieren: English episode names, and a synopsis TMDB hasn't.
const kitsuEpisodes: KitsuEpisode[] = [{ number: 3, title: "Killing Magic (Kitsu)", synopsis: "Kitsu's words for it.", airdate: "2023-10-06", length: 24, thumbnail: null }];
const kitsu = {
  anime: async (id: number): Promise<KitsuDetails | null> =>
    id === 46474
      ? { id, titles: { en: "Frieren: Beyond Journey's End", ja_jp: "葬送のフリーレン" }, canonicalTitle: "Sousou no Frieren", synopsis: "Kitsu's synopsis.", startDate: "2023-09-29", endDate: "2024-03-22", status: "finished", subtype: "TV", episodeCount: 28, episodeLength: 24, poster: null, cover: null, averageRating: 90, nsfw: false, ageRating: "PG" }
      : null,
  episodes: async () => kitsuEpisodes,
  uncached() {
    return this;
  },
} as unknown as Kitsu;

// The anime id list: Frieren's first season is TMDB's season 1, on AniList, Kitsu and MAL.
const animeList: RawEntry[] = [{ type: "TV", anilist_id: 154587, kitsu_id: 46474, mal_id: 52991, themoviedb_id: { tv: 209867 }, season: { tmdb: 1 }, episode_offset: { tmdb: 0 } }];
const ids = new AnimeIds({ read: async () => ({ savedAt: Date.now(), raw: animeList }), write: async () => {} }, tmdbFetch, false);

let db: Db;
let store: MemoryImages;
let copies: ImageCopies;
let importer: CatalogueImporter;
let editor: CatalogueEditor;
let tmdb: Tmdb;
beforeAll(async () => {
  db = await openDatabase("memory");
  store = new MemoryImages();
  copies = new ImageCopies(db, store, new FetchOnce(new MemoryLeases(), { shareInFlight: true }), tmdbFetch);
  importer = new CatalogueImporter(db, copies, { ids, anilist, kitsu });
  editor = new CatalogueEditor(db, copies);
  tmdb = new Tmdb(new ApiCache(db), () => "key", () => "en-US", tmdbFetch);
});
afterAll(() => closeDatabase(db));

/** A title's picture copies, once those started in the background are done. */
async function copiesMade(titleId: string) {
  const rows = () =>
    db
      .select({ imageId: imageFiles.imageId, size: imageFiles.size, storageKey: imageFiles.storageKey, error: imageFiles.error })
      .from(imageFiles)
      .innerJoin(images, eq(images.id, imageFiles.imageId))
      .where(eq(images.titleId, titleId));
  let found = await rows();
  for (let i = 0; i < 200 && found.some((f) => !f.storageKey && !f.error); i++) {
    await Bun.sleep(5);
    found = await rows();
  }
  return found;
}

describe("pictures", () => {
  test("copies are kept under what they belong to, as the tables are", () => {
    expect(storageKey({ titleId: "t" }, "i", "w780.jpg")).toBe("titles/t/images/i/w780.jpg");
    expect(storageKey({ titleId: "t", seasonId: "s" }, "i", "original.png")).toBe("titles/t/seasons/s/images/i/original.png");
    expect(storageKey({ titleId: "t", seasonId: "s", episodeId: "e" }, "i", "w342.jpg")).toBe("titles/t/seasons/s/episodes/e/images/i/w342.jpg");
    expect(storageKey({ personId: "p" }, "i", "w342.jpg")).toBe("people/p/images/i/w342.jpg");
    expect(storageKey({}, "i", "w342.jpg")).toBe("images/i/w342.jpg");
  });

  test("their type and size come from their own bytes", () => {
    expect(sniffImage(png(500, 750))).toEqual({ contentType: "image/png", width: 500, height: 750 });
    expect(sniffImage(jpeg(1920, 1080))).toEqual({ contentType: "image/jpeg", width: 1920, height: 1080 });
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
  });

  test("each place gets the one that fits: words in the viewer's language on cards, none under a logo", () => {
    const pic = (id: string, kind: ArtworkCandidate["kind"], language: string | null, width = 2000, height = 3000, vote = 5): ArtworkCandidate => ({ id, kind, source: "tmdb", sourceRef: `/${id}.jpg`, width, height, language, voteAverage: vote, voteCount: 5, hidden: false });
    const all = [pic("en", "poster", "en"), pic("none", "poster", null), pic("fr", "poster", "fr", 2000, 3000, 9), pic("wide", "backdrop", null, 3840, 2160), pic("wide-en", "backdrop", "en", 1280, 720)];
    expect(bestFit(all, "poster", "en-US")?.id).toBe("en");
    expect(bestFit(all, "poster", "fr-FR")?.id).toBe("fr");
    expect(bestFit(all, "cover_portrait", "en-US")?.id).toBe("none");
    expect(bestFit(all, "cover_landscape", "en-US")?.id).toBe("wide");
    expect(bestFit(all, "card_landscape", "en-US")?.id).toBe("wide-en");
    expect(fitScore({ ...pic("hidden", "poster", "en"), hidden: true }, "poster", "en-US")).toBeNull();
    // A logo in a language the viewer doesn't read is no logo: the apps write the name.
    expect(bestFit([pic("ja-logo", "logo", "ja", 800, 300)], "logo", "en-US")).toBeNull();
  });
});

describe("importing from TMDB", () => {
  test("brings in the show, its seasons, episodes, people, ids and every picture", async () => {
    const id = await importer.fromTmdb(tmdb, "show", 209867);
    const [title] = await db.select().from(titles).where(eq(titles.id, id));
    expect(title).toMatchObject({ kind: "show", dataSource: "tmdb", isAnime: true, title: "Frieren: Beyond Journey's End", detailLevel: "full", runtimeMin: 24 });
    const detail = await editor.get(id);
    // Its anime entries too, each at the season it is, and where TMDB's season sits here.
    expect(detail.links.map((l) => `${l.source}:${l.sourceId}:${l.seasonNumber}`).sort()).toEqual([
      "anilist:154587:1",
      "imdb:tt22248376:null",
      "kitsu:46474:1",
      "mal:52991:1",
      "tmdb_season:209867:1:1",
      "tmdb_show:209867:null",
      "tvdb:424536:null",
    ]);
    expect(detail.sources.map((s) => s.provider)).toEqual(["tmdb"]);
    expect(detail.genres.map((g) => g.slug).sort()).toEqual(["action-adventure", "animation"]);
    expect(detail.seasons).toMatchObject([{ seasonNumber: 1, episodes: 2 }]);
    expect(detail.credits.map((c) => c.name)).toEqual(["Atsumi Tanezaki", "Kanehito Yamada", "Keiichiro Saito"]); // no caterer
    expect(detail.certifications).toEqual([{ country: "US", rating: "TV-14", seasonId: null }]);
    expect(detail.translations).toEqual(["fr-FR"]);
    expect(detail.images.filter((i) => !i.seasonNumber)).toHaveLength(8);
    expect(detail.images.find((i) => i.seasonNumber === 1)?.sourceRef).toBe("/season1.jpg");
    expect(detail.stills).toBe(2);
    expect(title!.lastEpisodeId).not.toBeNull();
    // The best fit for each place, copied as the show came in, at the sizes the apps use.
    const auto = Object.fromEntries(detail.artwork.map((a) => [a.slot, detail.images.find((i) => i.id === a.auto)?.sourceRef]));
    expect(auto).toEqual({ poster: "/p-en.jpg", cover_portrait: "/p-none.jpg", cover_landscape: "/b-none.jpg", card_landscape: "/b-en.jpg", logo: "/logo-en.png" });
    const files = await copiesMade(id);
    expect(files.map((f) => `${detail.images.find((i) => i.id === f.imageId)?.sourceRef} ${f.size}`).sort()).toEqual([
      "/b-en.jpg w780",
      "/b-none.jpg original",
      "/b-none.jpg w1280",
      "/logo-en.png w500",
      "/p-en.jpg w342",
      "/p-en.jpg w780",
      "/p-none.jpg original",
    ]);
    for (const f of files) expect(store.files.has(f.storageKey!)).toBe(true);
    // Bleach came as a recommendation: a stub, to be filled when someone opens it.
    const [bleach] = await db.select({ detailLevel: titles.detailLevel }).from(titleLinks).innerJoin(titles, eq(titles.id, titleLinks.titleId)).where(eq(titleLinks.sourceId, "30984"));
    expect(bleach?.detailLevel).toBe("stub");
  });

  test("a refresh keeps ids, follows TMDB's renumbering, and leaves fields someone set by hand", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    const before = await db
      .select({ id: episodes.id, tmdbId: titleLinks.sourceId, number: episodes.episodeNumber })
      .from(episodes)
      .leftJoin(titleLinks, and(eq(titleLinks.episodeId, episodes.id), eq(titleLinks.source, "tmdb_episode")))
      .where(eq(episodes.titleId, id));
    await editor.update(id, { overview: "Our own words." });
    expect((await editor.get(id)).locks).toEqual(["overview"]);
    // TMDB swaps the two episodes' numbers, adds one, and renames the show.
    season1 = [
      { ...season1[0]!, episode_number: 2 },
      { ...season1[1]!, episode_number: 1 },
      { id: 503, episode_number: 3, name: "Killing Magic", air_date: "2023-10-06", still_path: null as unknown as string },
    ];
    tmdbShowName = "Frieren";
    await importer.fromTmdb(tmdb, "show", 209867);
    const after = await db
      .select({ id: episodes.id, tmdbId: titleLinks.sourceId, number: episodes.episodeNumber })
      .from(episodes)
      .leftJoin(titleLinks, and(eq(titleLinks.episodeId, episodes.id), eq(titleLinks.source, "tmdb_episode")))
      .where(eq(episodes.titleId, id));
    const byTmdb = new Map(after.map((e) => [e.tmdbId, e]));
    for (const e of before) expect(byTmdb.get(e.tmdbId)!.id).toBe(e.id);
    expect(byTmdb.get("501")!.number).toBe(2);
    expect(byTmdb.get("502")!.number).toBe(1);
    expect(after).toHaveLength(3);
    const [title] = await db.select().from(titles).where(eq(titles.id, id));
    expect(title).toMatchObject({ title: "Frieren", overview: "Our own words." });
    // Unlocked, the next refresh puts TMDB's back.
    await editor.unlock(id, "overview");
    await importer.fromTmdb(tmdb, "show", 209867);
    expect((await db.select().from(titles).where(eq(titles.id, id)))[0]!.overview).toBe("An elf mage outlives her party.");
  });

  test("TMDB's seasons and episodes can be renamed, not taken away", async () => {
    const id = (await editor.search({ q: "tt22248376" })).items[0]!.id;
    const [season] = await db.select().from(seasons).where(and(eq(seasons.titleId, id), eq(seasons.seasonNumber, 1)));
    await expect(editor.removeSeason(season!.id)).rejects.toThrow("comes from TMDB");
    const [first] = await editor.episodes(season!.id);
    await expect(editor.updateEpisode(first!.id, { episodeNumber: 9 })).rejects.toThrow("can't be renumbered");
    await editor.updateEpisode(first!.id, { name: "Our Name For It" });
    await importer.fromTmdbSeason(tmdb, 209867, 1);
    expect((await editor.episodes(season!.id))[0]!.name).toBe("Our Name For It");
    // Cleared, TMDB's shows again.
    await editor.updateEpisode(first!.id, { name: null });
    expect((await editor.episodes(season!.id))[0]!.name).toBe("It Didn't Have to Be Magic...");
  });
});

describe("a title from every site it's linked to", () => {
  test("AniList's air dates win for anime, Kitsu fills what TMDB hasn't, TMDB's names stay", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    expect(await importer.fromAnilist(154587, tmdb)).toBe(id);
    expect(await importer.fromKitsu(46474, tmdb)).toBe(id);
    const [season] = await db.select().from(seasons).where(and(eq(seasons.titleId, id), eq(seasons.seasonNumber, 1)));
    const third = (await editor.episodes(season!.id)).find((e) => e.episodeNumber === 3)!;
    expect(third).toMatchObject({ name: "Killing Magic", overview: "Kitsu's words for it.", airDate: "2023-10-07", runtimeMin: 24 });
    // TMDB lists the season, so its episodes are TMDB's: AniList's 28 add none.
    expect(season).toMatchObject({ episodeCount: 3 });
    expect(await editor.episodes(season!.id)).toHaveLength(3);
    const detail = await editor.get(id);
    expect(detail.sources.map((s) => s.provider)).toEqual(["tmdb", "anilist", "kitsu"]);
    // The title's own fields are TMDB's, with the genres it lists.
    expect(detail.title).toMatchObject({ title: "Frieren", dataSource: "tmdb" });
    expect(detail.genres.map((g) => g.slug).sort()).toEqual(["action-adventure", "animation"]);
    expect(detail.genreSources.filter((g) => g.provider === "anilist").map((g) => g.slug).sort()).toEqual(["adventure", "drama", "fantasy"]);
    expect(detail.links.filter((l) => l.fetchedAt).map((l) => l.source).sort()).toEqual(["anilist", "kitsu", "tmdb_show"]);
  });

  test("a refresh fetches TMDB when it's due and queues its AniList and Kitsu entries for the animeEntries job, which fetches them; the title is due when TMDB is", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    await db.update(titleLinks).set({ refreshAfter: 0 }).where(eq(titleLinks.titleId, id));
    // Grouped since it was brought in (the anime jobs aren't run here).
    await db.delete(catalogueAnimeQueue);
    // TheIntroDB's skip times for one of its episodes, kept a while.
    const [someEpisode] = await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.titleId, id)).limit(1);
    await db.insert(skipLookups).values({ source: "introdb", titleId: id, episodeId: someEpisode!.id, lengthMin: 24, fetchedAt: 1, refreshAfter: Date.now() + 86_400_000 });
    const calls = tmdbCalls;
    const asked = anilistRequests.length;
    kitsuEpisodes[0]!.synopsis = "Kitsu's newer words.";
    // Told once, when it's done: not for each site's part of it (AniList's and Kitsu's fill the same title).
    const told: { titleId: string; skipDue: number[] }[] = [];
    const stop = importer.whenFilled(({ titleId }) => void db.select({ refreshAfter: skipLookups.refreshAfter }).from(skipLookups).where(eq(skipLookups.titleId, titleId)).then((rows) => told.push({ titleId, skipDue: rows.map((r) => r.refreshAfter) })));
    const woken: boolean[] = [];
    importer.onAnimeQueued = (regroup) => woken.push(regroup);
    await importer.refresh(id, tmdb);
    await Bun.sleep(20);
    // Refreshing the title asks for them again (from when it's told, and at the next play).
    expect(told).toEqual([{ titleId: id, skipDue: [0] }]);
    expect((await db.select({ refreshAfter: skipLookups.refreshAfter }).from(skipLookups).where(eq(skipLookups.titleId, id)))).toEqual([{ refreshAfter: 0 }]);
    expect(tmdbCalls).toBeGreaterThan(calls);
    const linkDue = async (source: string) => (await db.select({ at: titleLinks.refreshAfter }).from(titleLinks).where(and(eq(titleLinks.titleId, id), eq(titleLinks.source, source))))[0]!.at!;
    const thirdOverview = async () => (await db.select().from(episodes).where(and(eq(episodes.titleId, id), onTmdb(503))))[0]!.overview;
    // AniList's and Kitsu's entries are left to the animeEntries job: queued (and the job woken), not asked.
    expect(anilistRequests.length).toBe(asked);
    expect(await linkDue("anilist")).toBe(0);
    expect(await thirdOverview()).not.toBe("Kitsu's newer words.");
    // To be fetched, not grouped: its seasons were placed when it came in.
    expect(await db.select({ regroup: catalogueAnimeQueue.regroup }).from(catalogueAnimeQueue).where(eq(catalogueAnimeQueue.titleId, id))).toEqual([{ regroup: false }]);
    expect(woken).toEqual([false]);
    // The title is due when TMDB is.
    const [title] = await db.select().from(titles).where(eq(titles.id, id));
    expect(await linkDue("tmdb_show")).toBeGreaterThan(Date.now());
    expect(title!.refreshAfter).toBe(await linkDue("tmdb_show"));

    // The animeEntries job fetches them, and says the title's filled.
    expect(await importer.fetchAnime([id], tmdb)).toEqual({ fetched: 2 });
    await Bun.sleep(20);
    stop();
    importer.onAnimeQueued = undefined;
    expect(told.length).toBe(2);
    expect(anilistRequests.length).toBe(asked + 1);
    for (const source of ["anilist", "kitsu"]) expect(await linkDue(source)).toBeGreaterThan(Date.now());
    expect(await thirdOverview()).toBe("Kitsu's newer words.");
  });

  test("unlinking a site takes its details away with it", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    await editor.removeLink(id, "kitsu", "46474");
    const [third] = await db.select().from(episodes).where(and(eq(episodes.titleId, id), onTmdb(503)));
    expect(third!.overview).toBeNull();
    expect((await db.select().from(episodeSources).where(eq(episodeSources.provider, "kitsu"))).length).toBe(0);
    expect((await editor.get(id)).sources.map((s) => s.provider)).toEqual(["tmdb", "anilist"]);
  });
});

describe("titles TMDB doesn't have", () => {
  test("an anime from AniList: one season of numbered episodes, its genres shared with TMDB's by name", async () => {
    const id = await importer.fromAnilist(999001);
    const detail = await editor.get(id);
    expect(detail.title).toMatchObject({ dataSource: "anilist", kind: "show", isAnime: true, title: "An Anime TMDB Lacks", originalTitle: "TMDBにないアニメ", overview: "A small show.\nNobody else lists it.", releaseDate: "2024-04-06", voteAverage: 7.1 });
    expect(detail.links.map((l) => `${l.source}:${l.sourceId}:${l.seasonNumber}`).sort()).toEqual(["anilist:999001:1", "mal:55001:1"]);
    expect(detail.seasons).toMatchObject([{ seasonNumber: 1, episodes: 12 }]);
    expect(detail.images.map((i) => i.kind).sort()).toEqual(["banner", "poster"]);
    expect(detail.genres.map((g) => g.slug).sort()).toEqual(["action", "slice-of-life"]);
    // Episode names someone writes survive the next import.
    const [season] = await db.select().from(seasons).where(eq(seasons.titleId, id));
    const [first] = await editor.episodes(season!.id);
    await editor.updateEpisode(first!.id, { name: "The First One" });
    await importer.fromAnilist(999001);
    expect((await editor.episodes(season!.id))[0]!.name).toBe("The First One");
  });

  test("refreshing a show asks AniList for its entries in one request, not one each", async () => {
    const show = await importer.fromAnilist(999001);
    await importer.fromAnilist(999002);
    anilistRequests.length = 0;
    const { fetched, failed } = await importer.refresh(show, undefined, { force: true });
    expect(failed).toEqual([]);
    expect(fetched).toEqual(expect.arrayContaining(["anilist:999001", "anilist:999002"]));
    expect(anilistRequests).toEqual([[999001, 999002]]);
  });

  test("a sequel AniList lists on its own is the next season of its prequel's show", async () => {
    const first = await importer.fromAnilist(999001);
    expect(await importer.fromAnilist(999002)).toBe(first);
    const detail = await editor.get(first);
    expect(detail.seasons).toMatchObject([
      { seasonNumber: 1, episodes: 12, episodeCount: 12 },
      { seasonNumber: 2, episodes: 6, episodeCount: 6, name: "An Anime TMDB Lacks 2" },
    ]);
    // The show is named for its first season, and stands as its last does.
    expect(detail.title).toMatchObject({ title: "An Anime TMDB Lacks", status: "Returning Series" });
    const [source] = await db.select().from(titleSources).where(and(eq(titleSources.titleId, first), eq(titleSources.provider, "anilist")));
    expect(source!.externalId).toBe("999001");
    // What a title page shows of it besides, kept for the page to read (not asked of AniList then).
    const [link] = await db.select().from(titleLinks).where(and(eq(titleLinks.source, "anilist"), eq(titleLinks.sourceId, "999002")));
    const [entry] = await db.select().from(animeEntries).where(eq(animeEntries.linkId, link!.id));
    expect(entry).toMatchObject({ romaji: "Tmdb ni Nai Anime 2", native: "TMDBにないアニメ2", studios: ["Studio Small"], score: 74, nextEpisode: 5, nextAirsAt: Date.parse("2099-01-10T15:00:00Z") });
    // Its relations: the prequel is this show (its first season), the film isn't here yet (the crawl brings it in), a manga isn't one.
    const related = await db.select().from(animeRelations).where(eq(animeRelations.linkId, link!.id));
    expect(related.map((r) => [r.anilistId, r.relation, r.relatedTitleId]).sort()).toEqual([
      [999001, "PREQUEL", first],
      [999003, "SIDE_STORY", null],
    ]);
    // Its next episode, to the minute; and it's due again once that has aired.
    const [timed] = await db.select({ airsAt: episodeSources.airsAt }).from(episodeSources).where(and(eq(episodeSources.provider, "anilist"), eq(episodeSources.externalId, "999002")));
    expect(timed!.airsAt).toBe(Date.parse("2099-01-10T15:00:00Z"));
    expect(link!.refreshAfter).toBeLessThanOrEqual(Date.parse("2099-01-10T16:00:00Z"));
  });

  test("one made by hand: its seasons and episodes, links, and no refreshing it", async () => {
    const id = await editor.create({ kind: "show", title: "Fan Translation Only", isAnime: true, links: [{ source: "anidb", sourceId: "18000" }] });
    const seasonId = await editor.addSeason(id, { episodes: 3 });
    await editor.addEpisodes(seasonId, 2);
    expect((await editor.episodes(seasonId)).map((e) => e.episodeNumber)).toEqual([1, 2, 3, 4, 5]);
    await editor.update(id, { overview: "Only on a fansub site." });
    expect((await editor.get(id)).locks).toEqual([]); // nothing to lock against
    // One outside id, one title: the back office says which has it, and the database refuses a second all the same.
    await expect(editor.addLink(id, { source: "imdb", sourceId: "tt22248376" })).rejects.toThrow("already linked to “Frieren”");
    await expect(db.insert(titleLinks).values({ source: "imdb", sourceId: "tt22248376", titleId: id }).then(() => "inserted")).rejects.toThrow();
    await expect(editor.addLink(id, { source: "anidb", sourceId: "18000" })).rejects.toThrow("The title has that link already.");
    await expect(editor.addLink(id, { source: "imdb", sourceId: "nope" })).rejects.toThrow("isn't a imdb id");
    expect((await editor.search({ q: "fansub", source: "manual" })).total).toBe(0);
    expect((await editor.search({ q: "translation", source: "manual" })).items.map((t) => t.id)).toEqual([id]);
    expect((await editor.search({ q: "anidb:18000" })).items.map((t) => t.id)).toEqual([id]);
  });
});

describe("artwork", () => {
  test("a pick overrides the best fit, must suit the place, and has its sizes copied", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    const detail = await editor.get(id);
    const ja = detail.images.find((i) => i.sourceRef === "/p-ja.jpg")!;
    const backdrop = detail.images.find((i) => i.sourceRef === "/b-none.jpg")!;
    await expect(editor.pick(id, "poster", backdrop.id, null)).rejects.toThrow("can't be the poster");
    await editor.pick(id, "poster", ja.id, null);
    const after = await editor.get(id);
    expect(after.artwork.find((a) => a.slot === "poster")).toMatchObject({ picked: ja.id });
    // Copied as it's picked.
    expect((await copiesMade(id)).filter((f) => f.imageId === ja.id && f.storageKey).map((f) => f.size).sort()).toEqual(["w342", "w780"]);
    expect((await editor.search({ q: "frieren" })).items[0]!.posterUrl).toBe(`/api/images/${ja.id}/w342`);
  });

  test("a season's poster can't stand for the title, and search shows each title's best fit", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    const season = (await editor.get(id)).images.find((i) => i.sourceRef === "/season1.jpg")!;
    expect(season.seasonNumber).toBe(1);
    await expect(editor.pick(id, "poster", season.id, null)).rejects.toThrow("isn't one of this title's own");
    // None chosen: the best fit, through the server rather than at TMDB's or AniList's address.
    const anime = (await editor.search({ q: "anilist:999001" })).items[0]!;
    const poster = (await editor.get(anime.id)).artwork.find((a) => a.slot === "poster")!;
    expect(poster.picked).toBeNull();
    expect(anime.posterUrl).toBe(`/api/images/${poster.auto}/w342`);
  });

  test("a picture with no copy sends the asker to TMDB, and is copied meanwhile", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    const poster = (await editor.get(id)).images.find((i) => i.sourceRef === "/p-none.jpg")!;
    const first = await copies.serve(poster.id, "w780");
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("https://image.tmdb.org/t/p/w780/p-none.jpg");
    const key = `titles/${id}/images/${poster.id}/w780.jpg`;
    for (let i = 0; i < 200 && !store.files.has(key); i++) await Bun.sleep(5);
    const second = await copies.serve(poster.id, "w780");
    expect(second.status).toBe(200);
    expect(second.headers.get("content-type")).toBe("image/jpeg");
    expect(second.headers.get("cache-control")).toContain("immutable");
    expect(store.files.has(`titles/${id}/images/${poster.id}/w780.jpg`)).toBe(true);
  });

  test("the job copies what's waiting; a still's full size tells what TMDB didn't", async () => {
    const [still] = await db.select().from(images).where(and(eq(images.kind, "still"), eq(images.sourceRef, "/s1.jpg")));
    expect(still!.width).toBeNull();
    await copies.want(still!.id, ["original"]);
    const result = await copies.copyWaiting();
    expect(result.failed).toBe(0);
    expect(result.waiting).toBe(0);
    const [after] = await db.select().from(images).where(eq(images.id, still!.id));
    expect(after).toMatchObject({ width: 2000, height: 3000 });
    // Kept under its episode, under the episode's season, under the show.
    const [episode] = await db.select({ seasonId: episodes.seasonId }).from(episodes).where(eq(episodes.id, still!.episodeId!));
    const key = `titles/${still!.titleId}/seasons/${episode!.seasonId}/episodes/${still!.episodeId}/images/${still!.id}/original.jpg`;
    expect((await db.select({ key: imageFiles.storageKey }).from(imageFiles).where(eq(imageFiles.imageId, still!.id)))[0]?.key).toBe(key);
    expect(store.files.has(key)).toBe(true);
  });

  test("uploads must be pictures; they're kept, and only they can be removed", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    await expect(editor.upload(id, "poster", new TextEncoder().encode("#!/bin/sh"))).rejects.toThrow("isn't a JPEG, PNG or WebP");
    const made = await editor.upload(id, "logo", png(1200, 400));
    expect(made).toMatchObject({ width: 1200, height: 400 });
    expect((await copies.serve(made.id, "w342")).status).toBe(200);
    // Said to be in English, it ties with TMDB's English logo, and ties go to the upload:
    // someone chose to add it.
    await editor.updateImage(made.id, { language: "en" });
    await db.update(images).set({ voteAverage: 0, voteCount: 0 }).where(eq(images.titleId, id));
    expect((await editor.get(id)).artwork.find((a) => a.slot === "logo")?.auto).toBe(made.id);
    const tmdbPoster = (await editor.get(id)).images.find((i) => i.source === "tmdb")!;
    await expect(editor.removeImage(tmdbPoster.id)).rejects.toThrow("Hide this one instead");
    const keys = [...store.files.keys()].filter((k) => k.includes(made.id));
    expect(keys).toEqual([`titles/${id}/images/${made.id}/original.png`]);
    await editor.removeImage(made.id);
    for (const k of keys) expect(store.files.has(k)).toBe(false);
  });

  test("removing a title takes its kept pictures with it", async () => {
    const id = (await editor.search({ q: "tmdb:209867" })).items[0]!.id;
    const kept = (await db.select({ key: imageFiles.storageKey }).from(imageFiles).innerJoin(images, eq(images.id, imageFiles.imageId)).where(eq(images.titleId, id))).flatMap((f) => (f.key ? [f.key] : []));
    expect(kept.length).toBeGreaterThan(0);
    const others = store.files.size - kept.length;
    await editor.remove(id);
    for (const key of kept) expect(store.files.has(key)).toBe(false);
    expect(store.files.size).toBe(others); // the anime's are still there
    expect(await db.select().from(titles).where(eq(titles.id, id))).toEqual([]);
  });
});

test("a refresh keeps an anime's seasons as they were placed: the anime id list is read only for something new to place", async () => {
  const asked: number[] = [];
  const show = ids.show.bind(ids);
  ids.show = (tmdbId: number) => (asked.push(tmdbId), show(tmdbId));
  try {
    // Brought in (again: a test above let it go), placed by the list.
    await importer.fromTmdb(tmdb, "show", 209867);
    expect(asked).toEqual([209867]);
    // Refreshed with the season TMDB had: kept as placed, the list not read.
    await importer.fromTmdb(tmdb, "show", 209867);
    expect(asked).toEqual([209867]);
    const id = (await linkedIds(db, "tmdb_show", [209867], "title")).get("209867")!;
    expect((await db.select({ source: titleLinks.source }).from(titleLinks).where(eq(titleLinks.titleId, id))).map((l) => l.source)).toEqual(expect.arrayContaining(["anilist", "kitsu", "mal"]));
  } finally {
    ids.show = show;
  }
});

test("TMDB's catalogue answers aren't kept in api_cache: the tables are the copy", async () => {
  expect(tmdbCalls).toBeGreaterThan(0);
  expect(await db.select().from(apiCache)).toEqual([]);
});
