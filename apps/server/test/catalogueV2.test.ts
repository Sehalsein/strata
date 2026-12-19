import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { closeDatabase, openDatabase, rowsOf, type Db } from "../src/db";
import { continueHiddenTitles, episodes, images, seasons, titleLinks, titles, user, watchProgress } from "../src/db/schema";
import { ApiCache, NoApiCache } from "../src/catalog/apiCache";
import { Omdb } from "../src/catalog/omdb";
import { bestFit, SLOTS, type Slot } from "../src/catalog/store/artwork";
import { CatalogueImporter } from "../src/catalog/store/importer";
import { CatalogueReader, CatalogueTmdb } from "../src/catalog/store/reader";
import { CatalogueTmdbV2 } from "../src/catalog/store/catalogueTmdbV2";
import { FastReader, pickedImage } from "../src/catalog/store/fastReader";
import { ImageCopies } from "../src/images/copies";
import { FetchOnce } from "../src/fetchOnce";
import { MemoryLeases } from "../src/leases";
import { ProgressStore, type ProgressRow } from "../src/progress";
import { CatalogService } from "../src/catalog/service";

// The v2 API reads the catalogue in a statement or two where v1 reads it table by table;
// what it answers must be what v1 answers. Each test asks both, of the same tables.

const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const picture = (file_path: string, iso_639_1: string | null, width: number, height: number, vote_average = 5, vote_count = 3) => ({ file_path, width, height, iso_639_1, vote_average, vote_count });

const tmdbFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/3", "");
  const french = url.searchParams.get("language") === "fr-FR";
  if (path === "/tv/700") {
    return json({
      id: 700,
      name: "Tide Line",
      original_name: "Tide Line",
      original_language: "en",
      overview: "Two sisters and a ferry.",
      first_air_date: "2024-02-01",
      status: "Returning Series",
      episode_run_time: [45],
      // Not in id order: TMDB's order is the one kept.
      genres: [
        { id: 18, name: "Drama" },
        { id: 80, name: "Crime" },
      ],
      seasons: [
        { season_number: 0, name: "Specials", episode_count: 1, air_date: "2024-01-01" },
        { season_number: 1, name: french ? "Saison 1" : "Season 1", episode_count: 2, air_date: "2024-02-01" },
        { season_number: 2, name: french ? "Saison 2" : "Season 2", episode_count: 2, air_date: "2025-02-01" },
        { season_number: 3, name: "Season 3", episode_count: 1, air_date: "2099-01-01" },
      ],
      last_episode_to_air: { id: 8200, season_number: 2, episode_number: 1, name: "Undertow", air_date: "2025-02-01" },
      next_episode_to_air: { id: 8201, season_number: 2, episode_number: 2, name: "Slack Water", air_date: "2099-01-01" },
      credits: { cast: [{ id: 91, name: "Lena Moss", character: "Ivy", order: 0 }], crew: [] },
      content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-14" }, { iso_3166_1: "DE", rating: "12" }] },
      external_ids: { imdb_id: "tt7000700" },
      images: {
        // Ties on purpose: the first of equals wins in both.
        posters: [picture("/tl-a.jpg", "en", 1000, 1500), picture("/tl-b.jpg", "en", 1000, 1500), picture("/tl-fr.jpg", "fr", 1000, 1500), picture("/tl-none.jpg", null, 600, 900, 8)],
        backdrops: [picture("/tl-b1.jpg", null, 3840, 2160, 3.334, 1), picture("/tl-b2.jpg", null, 3840, 2160, 3.334, 1), picture("/tl-b3.jpg", "en", 1920, 1080, 9, 9)],
        logos: [picture("/tl-logo.svg", "en", 800, 300, 9), picture("/tl-logo.png", "en", 800, 300), picture("/tl-logo-fr.png", "fr", 800, 300), picture("/tl-logo-de.png", "de", 800, 300, 10)],
      },
      recommendations: { results: [{ id: 701, media_type: "tv", name: "Low Tide", poster_path: "/lt.jpg", genre_ids: [18] }] },
      translations: { translations: [{ iso_639_1: "fr", iso_3166_1: "FR", data: { name: "Ligne de Marée", overview: "Deux sœurs et un ferry." } }] },
    });
  }
  const season = path.match(/^\/tv\/700\/season\/(\d+)$/);
  if (season) {
    const n = Number(season[1]);
    const names: Record<number, string[]> = { 0: ["Pilot"], 1: ["Ebb", "Flow"], 2: ["Undertow", "Slack Water"] };
    return json({
      season_number: n,
      name: n === 0 ? "Specials" : `Season ${n}`,
      episodes: (names[n] ?? []).map((name, i) => ({ id: 8000 + n * 100 + i, season_number: n, episode_number: i + 1, name: french ? `${name} (fr)` : name, air_date: n === 2 && i === 1 ? "2099-01-01" : `202${3 + n}-02-0${i + 1}`, runtime: 45 })),
    });
  }
  if (path === "/movie/800") {
    return json({
      id: 800,
      title: "Salt Road",
      original_title: "Salt Road",
      original_language: "en",
      release_date: "2023-06-01",
      runtime: 104,
      status: "Released",
      genres: [
        { id: 28, name: "Action" },
        { id: 878, name: "Science Fiction" },
        { id: 80, name: "Crime" },
      ],
      release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ type: 3, release_date: "2023-06-01T00:00:00.000Z", certification: "R" }] }, { iso_3166_1: "GB", release_dates: [{ type: 3, release_date: "2023-06-09T00:00:00.000Z", certification: "15" }] }] },
      videos: { results: [{ key: "one", site: "YouTube", type: "Trailer", name: "Trailer" }] },
      images: { posters: [picture("/sr.jpg", "en", 2000, 3000)], backdrops: [picture("/sr-b.jpg", null, 1920, 1080)] },
    });
  }
  if (path === "/genre/tv/list") return json({ genres: [{ id: 80, name: french ? "Crime" : "Crime" }, { id: 18, name: french ? "Drame" : "Drama" }] });
  if (path === "/genre/movie/list") return json({ genres: [{ id: 28, name: "Action" }, { id: 80, name: "Crime" }, { id: 878, name: french ? "Science-Fiction" : "Science Fiction" }] });
  if (path === "/trending/tv/week") {
    return json({
      page: 1,
      total_pages: 1,
      total_results: 2,
      results: [
        { id: 700, media_type: "tv", name: "Tide Line", genre_ids: [18, 80] },
        { id: 702, media_type: "tv", name: french ? "Brume" : "Haze", genre_ids: [18], poster_path: "/hz.jpg" },
      ],
    });
  }
  if (path === "/search/multi") return json({ page: 1, total_pages: 1, total_results: 2, results: [{ id: 800, media_type: "movie", title: "Salt Road" }, { id: 700, media_type: "tv", name: "Tide Line" }] });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const ORG = "org-v2";
let db: Db;
let reader: CatalogueReader;
const v1: Record<string, CatalogueTmdb> = {};
const v2: Record<string, CatalogueTmdbV2> = {};
beforeAll(async () => {
  db = await openDatabase("memory");
  const once = new FetchOnce(new MemoryLeases(), { shareInFlight: true });
  reader = new CatalogueReader(db, new CatalogueImporter(db, new ImageCopies(db, null, once, tmdbFetch)), once);
  for (const language of ["en-US", "fr-FR"]) {
    v1[language] = new CatalogueTmdb(reader, new ApiCache(db), () => "key", () => language, tmdbFetch);
    v2[language] = new CatalogueTmdbV2(reader, new FastReader(db), ORG, () => "key", () => language, tmdbFetch);
  }
  // Everything fetched once, through v1: both then read the same tables.
  await v1["en-US"]!.show(700);
  await v1["en-US"]!.movie(800);
  for (const n of [0, 1, 2]) await v1["en-US"]!.season(700, n);
});
afterAll(() => closeDatabase(db));

const titleOf = async (provider: string, id: number) =>
  (await db.select({ id: titleLinks.titleId }).from(titleLinks).where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, String(id)))))[0]!.id!;
/**
 * As compared with v1: v2's items carry what the library has (v1's don't), and v1 reads a
 * title's genres, ratings and releases unsorted, in whatever order the query plan gives,
 * so those are compared as sets. (v2 keeps TMDB's order: tested on its own.)
 */
const SETS = new Set(["genres", "genre_ids", "results"]);
const key = (v: unknown) => JSON.stringify(v);
const asV1 = <T>(value: T): T =>
  JSON.parse(
    JSON.stringify(value, (k, v) => {
      if (k === "available") return undefined;
      if (SETS.has(k) && Array.isArray(v) && !v.some((x) => x && typeof x === "object" && ("media_type" in x || "poster_path" in x))) return [...v].sort((a, b) => key(a).localeCompare(key(b)));
      return v;
    }),
  );

describe("v2 answers as v1 does", () => {
  for (const language of ["en-US", "fr-FR"]) {
    test(`a show's and a film's pages (${language})`, async () => {
      for (const id of [await titleOf("tmdb_show", 700), await titleOf("tmdb_movie", 800)]) {
        const [a, b] = [await v1[language]!.title(id), await v2[language]!.title(id)];
        expect(asV1(b)).toEqual(asV1(a));
      }
      // TMDB's order, whatever the plan.
      const show = await v2[language]!.title(await titleOf("tmdb_show", 700));
      expect(show.genres.map((g) => g.id)).toEqual([18, 80]);
      expect(show.media_type === "tv" && show.content_ratings?.results.map((r) => r.iso_3166_1)).toEqual(["US", "DE"]);
      expect(show.media_type === "tv" && show.name).toBe(language === "fr-FR" ? "Ligne de Marée" : "Tide Line");
      const movie = await v2[language]!.title(await titleOf("tmdb_movie", 800));
      expect(movie.genres.map((g) => g.id)).toEqual([28, 878, 80]);
      expect(movie.media_type === "movie" && movie.release_dates?.results.map((r) => r.iso_3166_1)).toEqual(["US", "GB"]);
    });

    test(`a list and a search (${language})`, async () => {
      const [a, b] = [await v1[language]!.trending("tv"), await v2[language]!.trending("tv")];
      expect(asV1(b)).toEqual(asV1(a));
      expect(b.results.every((i) => Array.isArray((i as { available?: unknown }).available))).toBe(true);
      const [c, d] = [await v1[language]!.searchMulti("salt"), await v2[language]!.searchMulti("salt")];
      expect(asV1(d)).toEqual(asV1(c));
      expect(d.results.find((r) => r.id === 800)?.genre_ids).toEqual([28, 878, 80]);
    });

    test(`logos, backdrops and last episodes (${language})`, async () => {
      const ids = [await titleOf("tmdb_show", 700), await titleOf("tmdb_movie", 800)];
      const [a, b] = [await v1[language]!.glimpses(ids), await v2[language]!.glimpses(ids)];
      expect([...b].sort()).toEqual([...a].sort());
    });
  }

  test("a season, as v1 reads it", async () => {
    const id = await titleOf("tmdb_show", 700);
    for (const n of [0, 1, 2]) expect(await v2["en-US"]!.seasonOf(id, n)).toEqual(await v1["en-US"]!.seasonOf(id, n));
  });

  test("a title never fetched is fetched first, as v1 does", async () => {
    const haze = await titleOf("tmdb_show", 702);
    const [row] = await db.select({ level: titles.detailLevel }).from(titles).where(eq(titles.id, haze));
    expect(row!.level).toBe("stub");
    // TMDB has nothing more of it: v1 says so once (503), then shows what the list said; so does v2.
    const answer = (p: Promise<unknown>) => p.then((v) => asV1(v), (err: { status?: number }) => ({ status: err.status }));
    expect(await answer(v2["en-US"]!.title(haze))).toEqual({ status: 503 });
    const [a, b] = [await answer(v1["en-US"]!.title(haze)), await answer(v2["en-US"]!.title(haze))];
    expect(b).toEqual(a);
    expect(a).toMatchObject({ id: 702, name: "Haze" });
  });

  test("an anime with only AniList's details so far waits for TMDB's: whole the first time it's opened", async () => {
    // As the anime rails leave one: AniList asked, TMDB known but not yet asked.
    const brought = async (tmdbId: number, anilistId: number, title: string) => {
      const [row] = await db.insert(titles).values({ kind: "show", dataSource: "anilist", title, originalTitle: title, isAnime: true, refreshAfter: Date.now() + 86_400_000 }).returning({ id: titles.id });
      await db.insert(titleLinks).values([
        { source: "tmdb_show", sourceId: String(tmdbId), titleId: row!.id },
        { source: "anilist", sourceId: String(anilistId), titleId: row!.id, fetchedAt: Date.now(), refreshAfter: Date.now() + 86_400_000 },
      ]);
      return row!.id;
    };
    const opened = await brought(710, 9710, "Harbour Lights");
    const paged = await brought(711, 9711, "Harbour Lights Two");
    const down = await brought(712, 9712, "Harbour Lights Three");
    const asked: string[] = [];
    const client = (key?: string) =>
      new CatalogueTmdbV2(reader, new FastReader(db), ORG, () => key, () => "en-US", (async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname.replace("/3", "");
        asked.push(path);
        const id = Number(path.match(/^\/tv\/(71[01])$/)?.[1]);
        if (!id) return new Response("{}", { status: 503 });
        return json({ id, name: "Harbour Lights", first_air_date: "2024-01-01", seasons: [1, 2].map((n) => ({ season_number: n, name: `Season ${n}`, episode_count: 12, air_date: `202${3 + n}-01-01` })), credits: { cast: [{ id: 1, name: "Ada Quay", character: "Mina", order: 0 }], crew: [] } });
      }) as typeof fetch);
    const whole = (t: unknown) => {
      const show = t as { seasons?: { season_number: number }[]; credits?: { cast: { name: string }[] } };
      return { seasons: show.seasons?.map((s) => s.season_number), cast: show.credits?.cast.map((c) => c.name) };
    };
    // Without a TMDB key there's nothing to wait for.
    expect(whole(await client().title(opened)).cast).toEqual([]);
    expect(asked).toEqual([]);
    expect(whole(await client("key").title(opened))).toEqual({ seasons: [1, 2], cast: ["Ada Quay"] });
    expect(whole((await client("key").titleWithPage(paged, crypto.randomUUID())).title)).toEqual({ seasons: [1, 2], cast: ["Ada Quay"] });
    // TMDB can't answer: what's here is shown, and it isn't waited for again at the next visit.
    expect(await client("key").title(down)).toMatchObject({ name: "Harbour Lights Three" });
    const before = asked.length;
    expect(await client("key").title(down)).toMatchObject({ name: "Harbour Lights Three" });
    expect(asked.length).toBe(before);
  });
});

describe("pictures are chosen in SQL as artwork.ts chooses them", () => {
  test("over many random sets of pictures, for every slot and language", async () => {
    const id = await titleOf("tmdb_movie", 800);
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const one = <T>(values: T[]) => values[Math.floor(random() * values.length)]!;
    for (let round = 0; round < 25; round++) {
      await db.delete(images).where(eq(images.titleId, id));
      await db.insert(images).values(
        Array.from({ length: 12 }, (_, i) => ({
          titleId: id,
          kind: one(["poster", "backdrop", "banner", "logo"] as const),
          source: one(["tmdb", "tmdb", "upload"] as const),
          sourceRef: `/r${round}-${i}.${one(["jpg", "png", "svg"])}`,
          width: one([null, 0, 300, 780, 1000, 1920, 3840]),
          height: one([null, 0, 300, 1080, 1500, 2160]),
          language: one([null, "en", "EN", "fr", "de"]),
          voteAverage: one([null, 0, 3.334, 5.5, 10]),
          voteCount: one([null, 0, 1, 2, 9]),
          hidden: random() < 0.15,
        })),
      );
      const rows = await db.select().from(images).where(and(eq(images.titleId, id), isNull(images.seasonId), isNull(images.episodeId))).orderBy(sql`ctid`);
      for (const language of ["en-US", "fr-FR", "de-DE"]) {
        for (const slot of SLOTS) {
          const [picked] = rowsOf<{ id: string | null }>(await db.execute(sql`SELECT ${pickedImage(sql`${id}::uuid`, slot as Slot, language)} AS id`));
          expect(`${round} ${slot} ${language}: ${picked!.id ?? null}`).toBe(`${round} ${slot} ${language}: ${bestFit(rows, slot, language)?.id ?? null}`);
        }
      }
    }
  });
});

describe("Up Next's next episodes, all at once", () => {
  test("the next of the season, else the next season's first; unknown where it isn't here", async () => {
    const id = await titleOf("tmdb_show", 700);
    await db.insert(user).values({ id: "upnext", name: "Up Next", email: "upnext@users.strata", createdAt: new Date(), updatedAt: new Date() });
    const fast = new FastReader(db);
    const ep = async (season: number, episode: number) => {
      const [row] = await db
        .select({ id: episodes.id })
        .from(episodes)
        .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
        .where(and(eq(seasons.titleId, id), eq(seasons.seasonNumber, season), eq(episodes.episodeNumber, episode)))
        .orderBy(asc(episodes.episodeNumber));
      return row!.id;
    };
    await new ProgressStore(db).setWatched("upnext", { titleId: id, episodeId: await ep(2, 1) }, true);
    const found = await fast.nextEpisodes("upnext", [
      { titleId: id, season: 1, episode: 1 },
      { titleId: id, season: 1, episode: 2 },
      { titleId: id, season: 0, episode: 1 },
      { titleId: id, season: 2, episode: 2 },
    ]);
    const brief = found.map((f) => ({ known: f.known, next: f.next ? [f.next.season_number, f.next.episode_number] : null, done: f.done }));
    expect(brief).toEqual([
      { known: true, next: [1, 2], done: false },
      // The next season's first, already watched.
      { known: true, next: [2, 1], done: true },
      // After a special: season 1's first.
      { known: true, next: [1, 1], done: false },
      // Season 3 isn't here yet: v1's way fetches it.
      { known: false, next: null, done: false },
    ]);
    expect(found[0]!.nextToAir).toEqual({ season_number: 2, episode_number: 2 });
    expect(found[0]!.showTmdbId).toBe(700);
  });
});

describe("Continue Watching and Up Next, a statement each", () => {
  test("pick the rows v1 picks, in v1's order", async () => {
    const show = await titleOf("tmdb_show", 700);
    const movie = await titleOf("tmdb_movie", 800);
    const ep = async (season: number, episode: number) =>
      (await db.select({ id: episodes.id }).from(episodes).innerJoin(seasons, eq(seasons.id, episodes.seasonId)).where(and(eq(seasons.titleId, show), eq(seasons.seasonNumber, season), eq(episodes.episodeNumber, episode))))[0]!.id;
    const progress = new ProgressStore(db);
    // v1's own row picking (CatalogService's), without the rest of it: cards are the rows.
    const v1 = Object.assign(Object.create(CatalogService.prototype), { progress, continueCards: async (rows: ProgressRow[]) => rows }) as {
      continueWatching(u: string): Promise<ProgressRow[]>;
      nextUpRows(u: string): Promise<ProgressRow[]>;
    };
    const play = async (userId: string, episodeId: string | null, at: number, done: boolean, positionMs = 600_000) =>
      db.insert(watchProgress).values({ userId, itemId: episodeId ?? movie, titleId: episodeId ? show : movie, episodeId, positionMs, durationMs: 2_700_000, completed: done, updatedAt: at });
    const hide = (userId: string, titleId: string, at: number) => db.insert(continueHiddenTitles).values({ userId, titleId, hiddenAt: at });
    const people: Record<string, () => Promise<unknown>> = {
      // S1E1 passed (S1E2 finished after it); a film under way.
      passed: async () => {
        await play("passed", await ep(1, 1), 1_000, false);
        await play("passed", await ep(1, 2), 2_000, true);
        await play("passed", null, 3_000, false);
      },
      // An episode under way keeps the show off Up Next.
      underway: async () => {
        await play("underway", await ep(1, 2), 1_000, true);
        await play("underway", await ep(2, 1), 5_000, false);
      },
      // Hidden after the furthest was watched; a special watched since doesn't count as further.
      hidden: async () => {
        await play("hidden", await ep(1, 1), 10_000, true);
        await play("hidden", await ep(0, 1), 20_000, true);
        await hide("hidden", show, 15_000);
        await play("hidden", null, 12_000, false);
        await hide("hidden", movie, 13_000);
      },
      // A rewatch of an earlier episode: the furthest still leads; too little watched to resume.
      rewatch: async () => {
        await play("rewatch", await ep(1, 2), 5_000, true);
        await play("rewatch", await ep(1, 1), 9_000, true);
        await play("rewatch", null, 9_500, false, 3_000);
      },
      // A later episode finished after it, but the show's furthest was finished before: v1 keeps it (it looks at the furthest only).
      furthestFirst: async () => {
        await play("furthestFirst", await ep(2, 1), 1_000, true);
        await play("furthestFirst", await ep(1, 1), 2_000, false);
        await play("furthestFirst", await ep(1, 2), 3_000, true);
      },
      nothing: async () => {},
    };
    for (const [id, setUp] of Object.entries(people)) {
      await db.insert(user).values({ id, name: id, email: `${id}@users.strata`, createdAt: new Date(), updatedAt: new Date() });
      await setUp();
      const [fastCont, fastUp] = [await new FastReader(db).continueWatching(id, "en-US"), await new FastReader(db).upNext(id, "en-US")];
      const [cont, up] = [await v1.continueWatching(id), await v1.nextUpRows(id)];
      expect({ id, cont: fastCont.rows }).toEqual({ id, cont });
      expect({ id, up: fastUp.rows }).toEqual({ id, up });
      const wants = up.map((r) => ({ titleId: r.titleId, season: r.season, episode: r.episode }));
      expect(fastUp.next).toEqual(await new FastReader(db).nextEpisodes(id, wants));
    }
    // What each shows, so the cases test something.
    const brief = async (id: string) => {
      const [c, u] = [await new FastReader(db).continueWatching(id, "en-US"), await new FastReader(db).upNext(id, "en-US")];
      return { cont: c.rows.map((r) => (r.episodeId ? `S${r.season}E${r.episode}` : "film")), up: u.rows.map((r) => `S${r.season}E${r.episode}`) };
    };
    expect(await brief("passed")).toEqual({ cont: ["film"], up: ["S1E2"] });
    expect(await brief("underway")).toEqual({ cont: ["S2E1"], up: [] });
    expect(await brief("hidden")).toEqual({ cont: [], up: [] });
    expect(await brief("rewatch")).toEqual({ cont: [], up: ["S1E2"] });
    expect(await brief("furthestFirst")).toEqual({ cont: ["S1E1"], up: [] });
  });
});



describe("scores, asked when a title is fetched", () => {
  test("a title's and each season's, past a key at its limit; pages read them", async () => {
    const id = await titleOf("tmdb_show", 700);
    const asked: string[] = [];
    const omdbFetch = (key: string) =>
      (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        asked.push(`${key}:${url.searchParams.get("i")}:${url.searchParams.get("Season") ?? "-"}`);
        if (key === "spent") return json({ Response: "False", Error: "Request limit reached!" });
        const season = url.searchParams.get("Season");
        if (!season) return json({ Response: "True", imdbRating: "8.1", Ratings: [{ Source: "Rotten Tomatoes", Value: "91%" }] });
        if (season === "1") return json({ Response: "True", Episodes: [{ Episode: "1", imdbRating: "7.9" }, { Episode: "2", imdbRating: "N/A" }] });
        if (season === "2") return json({ Response: "True", Episodes: [{ Episode: "1", imdbRating: "8.4" }] });
        return json({ Response: "False", Error: "Series or season not found!" });
      }) as typeof fetch;
    const keys = ["spent", "good"].map((key) => new Omdb(new NoApiCache(), () => key, omdbFetch(key)));
    const importer = new CatalogueImporter(db, new ImageCopies(db, null, new FetchOnce(new MemoryLeases(), { shareInFlight: true }), tmdbFetch));
    importer.scoresFrom(async () => keys);

    // A refresh of the whole show, as the crawl or the backoffice does it.
    await importer.fromTmdb(v1["en-US"]!, "show", 700);
    // The spent key was asked once, then left for the day; OMDb has no specials.
    expect(asked.filter((a) => a.startsWith("spent"))).toHaveLength(1);
    expect(asked.filter((a) => a.startsWith("good")).sort()).toEqual(["good:tt7000700:-", "good:tt7000700:1", "good:tt7000700:2", "good:tt7000700:3"]);

    // Read from the tables, nothing asked of OMDb.
    const before = asked.length;
    const page = await new FastReader(db).titlePage(id, "nobody", ORG, []);
    expect(page.scores).toEqual({ imdb: 8.1, rottenTomatoes: 91 });
    expect([...(await v2["en-US"]!.seasonScores(id, 1))]).toEqual([[1, 7.9]]);
    expect([...(await v2["en-US"]!.seasonScores(id, 2))]).toEqual([[1, 8.4]]);
    expect(asked.length).toBe(before);

    // One season fetched again (opened when it's due): its scores again, with the key that isn't spent.
    await importer.fromTmdbSeason(v1["en-US"]!, 700, 1);
    expect(asked.slice(before)).toEqual(["good:tt7000700:1"]);
  });

  test("a title or season opened while OMDb is slow doesn't wait for it; its scores are kept when they come", async () => {
    const id = await titleOf("tmdb_show", 700);
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    const omdbFetch = (async (input: string | URL | Request) => {
      await slow;
      return new URL(String(input)).searchParams.get("Season")
        ? json({ Response: "True", Episodes: [{ Episode: "1", imdbRating: "6.6" }] })
        : json({ Response: "True", imdbRating: "5.5", Ratings: [] });
    }) as typeof fetch;
    const importer = new CatalogueImporter(db, new ImageCopies(db, null, new FetchOnce(new MemoryLeases(), { shareInFlight: true }), tmdbFetch));
    importer.scoresFrom(async () => [new Omdb(new NoApiCache(), () => "key", omdbFetch)]);
    const imdb = async () => (await new FastReader(db).titlePage(id, "nobody", ORG, [])).scores?.imdb;
    const firstEpisode = async () => (await v2["en-US"]!.seasonScores(id, 1)).get(1);
    const before = [await imdb(), await firstEpisode()];

    // Both come back with OMDb still to answer.
    await Promise.all([importer.fromTmdb(v1["en-US"]!, "show", 700, { seasons: "none" }), importer.fromTmdbSeason(v1["en-US"]!, 700, 1)]);
    expect([await imdb(), await firstEpisode()]).toEqual(before);

    answer();
    for (let i = 0; i < 200 && ((await imdb()) !== 5.5 || (await firstEpisode()) !== 6.6); i++) await Bun.sleep(10);
    expect([await imdb(), await firstEpisode()]).toEqual([5.5, 6.6]);
  });
});
