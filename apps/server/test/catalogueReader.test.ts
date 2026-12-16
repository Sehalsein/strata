import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { episodes, episodeTranslations, images, people, personCredits, progress, seasonTranslations, titleLinks, titles, titleTranslations, user, watchlist } from "../src/db/schema";
import { ApiCache } from "../src/catalog/apiCache";
import { imageUrl, fullSize, logoUrl } from "../src/catalog/tmdb";
import { CatalogueImporter } from "../src/catalog/store/importer";
import { CatalogueEditor } from "../src/catalog/store/editor";
import { CatalogueReader, CatalogueTmdb } from "../src/catalog/store/reader";
import { ImageCopies } from "../src/images/copies";
import { FetchOnce } from "../src/fetchOnce";
import { MemoryLeases } from "../src/leases";
import { absoluteImages } from "../src/api/imageOrigin";
import { AnimeIds, fileAnimeIdStore } from "../src/catalog/anime/ids";
import { TrackingLinks } from "../src/catalog/store/tracking";
import { ProgressStore } from "../src/progress";

// MARK: - A TMDB stand-in, counting what's asked of it

const calls = new Map<string, number>();
const asked = (path: string) => calls.get(path) ?? 0;
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const poster = (file_path: string, iso_639_1: string | null, vote_average = 5) => ({ file_path, width: 2000, height: 3000, iso_639_1, vote_average, vote_count: 3 });

const tmdbFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/3", "");
  const french = url.searchParams.get("language") === "fr-FR";
  calls.set(path, asked(path) + 1);
  if (path === "/tv/500") {
    return json({
      id: 500,
      name: "Night Harbor",
      original_name: "Night Harbor",
      original_language: "en",
      overview: "A town's last lighthouse keeper.",
      first_air_date: "2025-03-01",
      status: "Returning Series",
      episode_run_time: [48],
      genres: [{ id: 18, name: "Drama" }],
      seasons: [
        { season_number: 1, name: french ? "Saison 1" : "Season 1", episode_count: 2, air_date: "2025-03-01" },
        { season_number: 2, name: french ? "Saison 2" : "Season 2", overview: french ? "Le retour." : undefined, episode_count: 1, air_date: "2099-01-01" },
      ],
      last_episode_to_air: { id: 7001, season_number: 1, episode_number: 2, name: "The Lighthouse", air_date: "2025-03-08" },
      next_episode_to_air: { id: 7101, season_number: 2, episode_number: 1, name: "Return", air_date: "2099-01-01" },
      content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-MA" }] },
      external_ids: { imdb_id: "tt5000500", tvdb_id: 500500 },
      images: {
        posters: [poster("/nh-en.jpg", "en", 6), poster("/nh-none.jpg", null, 4)],
        backdrops: [{ file_path: "/nh-b.jpg", width: 3840, height: 2160, iso_639_1: null, vote_average: 5, vote_count: 2 }],
        logos: [{ file_path: "/nh-logo.png", width: 800, height: 300, iso_639_1: "en", vote_average: 5, vote_count: 2 }],
      },
      translations: { translations: [{ iso_639_1: "fr", iso_3166_1: "FR", data: { name: "Port de Nuit", overview: "Le dernier gardien de phare." } }] },
    });
  }
  if (path === "/tv/500/season/1") {
    return json({
      season_number: 1,
      name: french ? "Saison 1" : "Season 1",
      episodes: [
        { id: 7000, season_number: 1, episode_number: 1, name: french ? "Brouillard" : "Fog", air_date: "2025-03-01" },
        { id: 7001, season_number: 1, episode_number: 2, name: french ? "Le Phare" : "The Lighthouse", air_date: "2025-03-08" },
      ],
    });
  }
  if (path === "/genre/tv/list") return json({ genres: [{ id: 18, name: french ? "Drame" : "Drama" }] });
  if (path === "/genre/movie/list") return json({ genres: [{ id: 28, name: french ? "Action" : "Action" }, { id: 18, name: french ? "Drame" : "Drama" }, { id: 35, name: french ? "Comédie" : "Comedy" }] });
  if (path === "/person/77") {
    const credits = {
      cast: [
        { id: 600, media_type: "movie", title: french ? "La Longue Bobine" : "The Long Reel", character: "Mara", vote_count: 900, genre_ids: [18] },
        { id: 602, media_type: "movie", title: french ? "Verger Tranquille" : "Quiet Orchard", character: "Ines", vote_count: 300, poster_path: "/qo.jpg", genre_ids: [18] },
        { id: 900, media_type: "tv", name: "Late Talk", character: "Self", vote_count: 50 },
      ],
      crew: [
        { id: 604, media_type: "movie", title: "First Light", job: "Director", vote_count: 20 },
        { id: 605, media_type: "movie", title: "Catering", job: "Caterer", vote_count: 20 },
      ],
    };
    if (french) return json({ id: 77, name: "Ada Vale", biography: "", combined_credits: credits });
    return json({
      id: 77,
      name: "Ada Vale",
      biography: "An actor from the coast.",
      birthday: "1980-04-02",
      place_of_birth: "Brest, France",
      profile_path: "/ada.jpg",
      known_for_department: "Acting",
      combined_credits: credits,
      translations: { translations: [{ iso_639_1: "fr", iso_3166_1: "FR", data: { biography: "Une actrice de la côte." } }] },
    });
  }
  if (path === "/find/tt7000700") {
    return json({ movie_results: [{ id: 603, media_type: "movie", title: "Glass Ferry", release_date: "2024-09-01", poster_path: "/gf.jpg", genre_ids: [18] }], tv_results: [] });
  }
  if (path.startsWith("/find/")) return json({ movie_results: [], tv_results: [] });
  if (path === "/movie/600") {
    return json({
      id: 600,
      title: "The Long Reel",
      original_title: "The Long Reel",
      original_language: "en",
      release_date: "2025-05-02",
      runtime: 121,
      status: "Released",
      genres: [{ id: 18, name: "Drama" }],
      release_dates: {
        results: [
          { iso_3166_1: "US", release_dates: [{ type: 3, release_date: "2025-05-02T00:00:00.000Z", certification: "PG-13" }, { type: 4, release_date: "2025-06-10T00:00:00.000Z", certification: "" }] },
          { iso_3166_1: "GB", release_dates: [{ type: 3, release_date: "2025-05-09T00:00:00.000Z", certification: "12A", note: "Premiere" }] },
        ],
      },
      videos: { results: [{ key: "first", site: "YouTube", type: "Trailer", name: "Trailer 1" }, { key: "second", site: "YouTube", type: "Teaser", name: "Teaser" }] },
      images: { posters: [poster("/lr.jpg", "en")] },
    });
  }
  if (path === "/trending/movie/week") {
    return json({
      page: 1,
      total_pages: 1,
      total_results: 2,
      results: [
        { id: 600, media_type: "movie", title: french ? "La Longue Bobine" : "The Long Reel", genre_ids: [18], poster_path: "/lr.jpg" },
        { id: 601, media_type: "movie", title: french ? "Lunes de Papier" : "Paper Moons", original_title: "紙の月", original_language: "ja", genre_ids: [16], poster_path: "/pm.jpg", popularity: 40 },
      ],
    });
  }
  if (path === "/search/multi") {
    return json({ page: 1, total_pages: 1, total_results: 2, results: [{ id: 500, media_type: "tv", name: "Night Harbor" }, { id: 9, media_type: "person", name: "Somebody" }] });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

let db: Db;
let reader: CatalogueReader;
let editor: CatalogueEditor;
let tmdb: CatalogueTmdb;
let french: CatalogueTmdb;
beforeAll(async () => {
  db = await openDatabase("memory");
  const once = new FetchOnce(new MemoryLeases(), { shareInFlight: true });
  const copies = new ImageCopies(db, null, once, tmdbFetch);
  reader = new CatalogueReader(db, new CatalogueImporter(db, copies), once);
  editor = new CatalogueEditor(db, copies);
  tmdb = new CatalogueTmdb(reader, new ApiCache(db), () => "key", () => "en-US", tmdbFetch);
  french = new CatalogueTmdb(reader, new ApiCache(db), () => "key", () => "fr-FR", tmdbFetch);
});
afterAll(() => closeDatabase(db));

const titleOf = async (provider: string, id: number) =>
  (await db.select({ id: titleLinks.titleId }).from(titleLinks).where(and(eq(titleLinks.provider, provider), eq(titleLinks.externalId, String(id)))))[0]!.id;

describe("the apps read the catalogue", () => {
  test("a show comes from TMDB once, with its seasons listed, then from the tables", async () => {
    const show = await tmdb.show(500);
    expect(show.name).toBe("Night Harbor");
    expect(show.seasons.map((s) => [s.season_number, s.episode_count])).toEqual([
      [1, 2],
      [2, 1],
    ]);
    // What's airing is known without opening a season.
    expect(show.last_episode_to_air).toMatchObject({ season_number: 1, episode_number: 2, name: "The Lighthouse" });
    expect(show.next_episode_to_air).toMatchObject({ season_number: 2, episode_number: 1, air_date: "2099-01-01" });
    expect(show.content_ratings?.results).toEqual([{ iso_3166_1: "US", rating: "TV-MA" }]);
    expect(show.external_ids).toEqual({ imdb_id: "tt5000500", tvdb_id: 500500 });
    // Its pictures are the server's: the best fit for each place.
    expect(show.poster_path).toMatch(/^\/api\/images\/[0-9a-f-]{36}$/);
    expect(imageUrl(show.poster_path, "w500")).toBe(`${show.poster_path}/w780`);
    expect(logoUrl(show.images, "en-US")).toMatch(/^\/api\/images\/[0-9a-f-]{36}\/w780$/);
    expect(asked("/tv/500")).toBe(1);
    expect(asked("/tv/500/season/1")).toBe(0);

    await tmdb.show(500);
    expect(asked("/tv/500")).toBe(1);
  });

  test("a season's episodes come when it's opened, and the episode already known keeps its id", async () => {
    const [before] = await db.select({ last: titles.lastEpisodeId }).from(titles).where(eq(titles.id, await titleOf("tmdb_show", 500)));
    const season = await tmdb.season(500, 1);
    expect(season.episodes.map((e) => [e.id, e.episode_number, e.name])).toEqual([
      [7000, 1, "Fog"],
      [7001, 2, "The Lighthouse"],
    ]);
    const [lighthouse] = await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.tmdbId, 7001));
    expect(lighthouse!.id).toBe(before!.last!);
    await tmdb.season(500, 1);
    expect(asked("/tv/500/season/1")).toBe(1);
  });

  test("what the backoffice changes is what the apps see, and a refresh leaves it", async () => {
    const id = await titleOf("tmdb_show", 500);
    await editor.update(id, { title: "Night Harbour" });
    const [plain] = await db.select({ id: images.id }).from(images).where(and(eq(images.titleId, id), eq(images.sourceRef, "/nh-none.jpg")));
    await editor.pick(id, "poster", plain!.id, null);
    expect((await tmdb.show(500)).name).toBe("Night Harbour");
    expect((await tmdb.show(500)).poster_path).toBe(`/api/images/${plain!.id}`);

    await reader.importer.fromTmdb(tmdb, "show", 500, { seasons: "none" });
    expect((await tmdb.show(500)).name).toBe("Night Harbour");
  });

  test("in another language: TMDB's translation, and its genre names", async () => {
    const show = await french.show(500);
    expect(show.name).toBe("Port de Nuit");
    expect(show.overview).toBe("Le dernier gardien de phare.");
    expect(show.genres).toEqual([{ id: 18, name: "Drame" }]);
    // The seasons' names in French: the show's own answer in French, asked once.
    expect(show.seasons.map((s) => [s.name, s.overview])).toEqual([
      ["Saison 1", undefined],
      ["Saison 2", "Le retour."],
    ]);
    expect(asked("/tv/500")).toBe(3); // the refresh above, and the French names
    await french.show(500);
    expect(asked("/tv/500")).toBe(3);
    expect(await db.select().from(seasonTranslations)).toHaveLength(2);
    // English is as it was.
    expect((await tmdb.show(500)).seasons[0]!.name).toBe("Season 1");
  });

  test("a season in another language: its episodes' names kept in it, asked once", async () => {
    const before = asked("/tv/500/season/1");
    const season = await french.season(500, 1);
    expect(season.name).toBe("Saison 1");
    expect(season.episodes.map((e) => e.name)).toEqual(["Brouillard", "Le Phare"]);
    expect(asked("/tv/500/season/1")).toBe(before + 1);
    await french.season(500, 1);
    expect(asked("/tv/500/season/1")).toBe(before + 1);
    expect(await db.select({ name: episodeTranslations.name }).from(episodeTranslations)).toHaveLength(2);
    // The episode last aired, on the show, is named in French now too.
    expect((await french.show(500)).last_episode_to_air).toMatchObject({ name: "Le Phare" });
    expect((await tmdb.season(500, 1)).episodes.map((e) => e.name)).toEqual(["Fog", "The Lighthouse"]);
  });

  test("genre lists come from the catalogue, named in the household's language", async () => {
    expect((await tmdb.genres("movie")).genres).toEqual([
      { id: 28, name: "Action" },
      { id: 35, name: "Comedy" },
      { id: 18, name: "Drama" },
    ]);
    expect((await french.genres("movie")).genres.map((g) => g.name)).toEqual(["Action", "Comédie", "Drame"]);
    const asks = asked("/genre/movie/list");
    await tmdb.genres("movie");
    await french.genres("movie");
    expect(asked("/genre/movie/list")).toBe(asks);
    // Shows have their own list: a film genre isn't on it.
    expect((await tmdb.genres("tv")).genres).toEqual([{ id: 18, name: "Drama" }]);
  });

  test("a person's page: their details and credits kept, the titles stubs", async () => {
    const person = await tmdb.person(77);
    expect(person).toMatchObject({ id: 77, name: "Ada Vale", biography: "An actor from the coast.", birthday: "1980-04-02", place_of_birth: "Brest, France", known_for_department: "Acting" });
    expect(person.combined_credits!.cast.map((c) => [c.media_type, c.id, c.character])).toEqual([
      ["movie", 600, "Mara"],
      ["movie", 602, "Ines"],
      ["tv", 900, "Self"],
    ]);
    // Crew worth naming only.
    expect(person.combined_credits!.crew.map((c) => [c.id, c.job])).toEqual([[604, "Director"]]);
    expect(person.combined_credits!.cast[1]).toMatchObject({ title: "Quiet Orchard", poster_path: "/qo.jpg", vote_count: 300 });
    await tmdb.person(77);
    expect(asked("/person/77")).toBe(1);
    const [stub] = await db.select({ level: titles.detailLevel }).from(titles).where(eq(titles.id, await titleOf("tmdb_movie", 602)));
    expect(stub!.level).toBe("stub");
    expect(await db.select().from(personCredits)).toHaveLength(4);

    // In French: the biography TMDB has in French, and the credits' French names.
    const local = await french.person(77);
    expect(local.biography).toBe("Une actrice de la côte.");
    // Stubs all (the film isn't opened till later): each named in French where TMDB has it.
    expect(local.combined_credits!.cast.map((c) => c.title ?? c.name)).toEqual(["La Longue Bobine", "Verger Tranquille", "Late Talk"]);
    expect(asked("/person/77")).toBe(2);
    await french.person(77);
    expect(asked("/person/77")).toBe(2);
    const [row] = await db.select({ refreshAfter: people.refreshAfter }).from(people).where(eq(people.tmdbId, 77));
    expect(row!.refreshAfter).toBeGreaterThan(Date.now() + 20 * 86_400_000);
  });

  test("a look-up by IMDb id: the catalogue's link, else TMDB's answer kept and linked", async () => {
    // Night Harbor came in with its IMDb id: no need to ask.
    const known = await tmdb.find("tt5000500", "imdb_id");
    expect(known.tv_results.map((t) => t.id)).toEqual([500]);
    expect(asked("/find/tt5000500")).toBe(0);

    const found = await tmdb.find("tt7000700", "imdb_id");
    expect(found.movie_results.map((t) => [t.id, t.title])).toEqual([[603, "Glass Ferry"]]);
    const [link] = await db.select({ titleId: titleLinks.titleId }).from(titleLinks).where(and(eq(titleLinks.provider, "imdb"), eq(titleLinks.externalId, "tt7000700")));
    expect(link!.titleId).toBe(await titleOf("tmdb_movie", 603));
    await tmdb.find("tt7000700", "imdb_id");
    expect(asked("/find/tt7000700")).toBe(1);
    // Nothing found: TMDB's (cached) answer, nothing kept.
    expect(await tmdb.find("tt0000001", "imdb_id")).toEqual({ movie_results: [], tv_results: [] });
  });

  test("a film's releases and clips keep TMDB's dates and order", async () => {
    const movie = await tmdb.movie(600);
    const us = movie.release_dates!.results.find((r) => r.iso_3166_1 === "US")!;
    expect(us.release_dates.map((d) => [d.type, d.release_date, d.certification])).toEqual([
      [3, "2025-05-02T00:00:00.000Z", "PG-13"],
      [4, "2025-06-10T00:00:00.000Z", ""],
    ]);
    expect(movie.release_dates!.results.find((r) => r.iso_3166_1 === "GB")!.release_dates[0]).toMatchObject({ certification: "12A", note: "Premiere" });
    expect(movie.videos!.results.map((v) => v.key)).toEqual(["first", "second"]);
    expect(movie.runtime).toBe(121);
  });

  test("a list is kept: its titles are the catalogue's, stubs until opened", async () => {
    const page = await tmdb.trending("movie");
    expect(page.results.map((i) => [i.id, i.title])).toEqual([
      [600, "The Long Reel"],
      [601, "Paper Moons"],
    ]);
    // A film already here has its own pictures; a stub, TMDB's from the list.
    expect(page.results[0]!.poster_path).toMatch(/^\/api\/images\//);
    expect(page.results[1]).toMatchObject({ poster_path: "/pm.jpg", genre_ids: [16], original_language: "ja", media_type: "movie" });
    const [stub] = await db.select({ level: titles.detailLevel }).from(titles).where(eq(titles.id, await titleOf("tmdb_movie", 601)));
    expect(stub!.level).toBe("stub");
    await tmdb.trending("movie");
    expect(asked("/trending/movie/week")).toBe(1);

    // Each language's list is its own, its names the stubs' translations.
    const local = await french.trending("movie");
    expect(local.results.map((i) => i.title)).toEqual(["The Long Reel", "Lunes de Papier"]);
    expect(asked("/trending/movie/week")).toBe(2);
    expect((await tmdb.trending("movie")).results[1]!.title).toBe("Paper Moons");
    expect(await db.select({ title: titleTranslations.title }).from(titleTranslations).where(eq(titleTranslations.language, "fr-FR"))).toContainEqual({ title: "Lunes de Papier" });
  });

  test("a search is kept, people left out", async () => {
    const found = await tmdb.searchMulti("  Harbor ");
    expect(found.results.map((r) => [r.media_type, r.id, r.name])).toEqual([["tv", 500, "Night Harbour"]]);
    await tmdb.searchMulti("harbor");
    expect(asked("/search/multi")).toBe(1);
  });

  test("an old title is sent at once and fetched again behind it", async () => {
    // Its TMDB details are due, and so is it.
    await db.update(titleLinks).set({ refreshAfter: 0 }).where(and(eq(titleLinks.provider, "tmdb_movie"), eq(titleLinks.externalId, "600")));
    await db.update(titles).set({ refreshAfter: 0 }).where(eq(titles.id, await titleOf("tmdb_movie", 600)));
    const before = asked("/movie/600");
    expect((await tmdb.movie(600)).title).toBe("The Long Reel");
    for (let i = 0; i < 50 && asked("/movie/600") === before; i++) await Bun.sleep(10);
    expect(asked("/movie/600")).toBe(before + 1);
  });

  test("one TMDB hasn't got is a 404, not asked about again", async () => {
    await expect(tmdb.movie(404)).rejects.toMatchObject({ status: 404 });
    const after = asked("/movie/404");
    await expect(tmdb.movie(404)).rejects.toMatchObject({ status: 404 });
    expect(asked("/movie/404")).toBe(after);
  });
});

describe("picture addresses", () => {
  test("sizes map onto the server's, and the hero gets the full picture", () => {
    expect(imageUrl("/api/images/abc", "w185")).toBe("/api/images/abc/w342");
    expect(imageUrl("/api/images/abc", "w1280")).toBe("/api/images/abc/w1280");
    expect(imageUrl("/x.jpg", "w342")).toBe("https://image.tmdb.org/t/p/w342/x.jpg");
    expect(fullSize("/api/images/abc/w780")).toBe("/api/images/abc/original");
    expect(fullSize("https://image.tmdb.org/t/p/w780/x.jpg")).toBe("https://image.tmdb.org/t/p/original/x.jpg");
  });

  test("the apps get them at the address they asked; the backoffice as they are", async () => {
    const app = new Hono();
    app.use("/api/*", absoluteImages());
    app.get("/api/title", (c) => c.json({ posterUrl: "/api/images/abc/w342", note: "/api/images/abc/w342 in prose stays" }));
    app.get("/api/admin/title", (c) => c.json({ posterUrl: "/api/images/abc/w342" }));
    const get = async (path: string, headers: Record<string, string>) => (await (await app.request(`http://internal${path}`, { headers })).json()) as { posterUrl: string; note?: string };

    expect(await get("/api/title", { host: "strata.local:8420" })).toEqual({ posterUrl: "http://strata.local:8420/api/images/abc/w342", note: "/api/images/abc/w342 in prose stays" });
    expect((await get("/api/title", { host: "tv.example.com", "x-forwarded-proto": "https" })).posterUrl).toBe("https://tv.example.com/api/images/abc/w342");
    expect((await get("/api/admin/title", { host: "tv.example.com" })).posterUrl).toBe("/api/images/abc/w342");
    expect((await get("/api/title", { host: 'evil"host' })).posterUrl).toBe("/api/images/abc/w342");
  });
});

describe("tracking points at the catalogue", () => {
  const ids = new AnimeIds(fileAnimeIdStore("/nonexistent"));
  // An AniList "season" that's TMDB's season 1 from its episode 2, and one TMDB's film.
  ids.index([
    { anilist_id: 9001, type: "TV", themoviedb_id: { tv: 500 }, season: { tmdb: 1 }, episode_offset: { tmdb: 1 } },
    { anilist_id: 9002, type: "MOVIE", themoviedb_id: { movie: 600 } },
  ]);
  let links: TrackingLinks;
  let store: ProgressStore;
  beforeAll(async () => {
    links = new TrackingLinks(db, ids);
    store = new ProgressStore(db, links);
    await db.insert(user).values({ id: "viewer", name: "Viewer", email: "viewer@users.strata", createdAt: new Date(), updatedAt: new Date() });
  });

  test("an AniList season's episode is the TMDB show's, and the AniList id is linked to that season", async () => {
    const row = await store.record("viewer", { source: "anilist", mediaType: "episode", titleId: 9001, season: 1, episode: 1 }, 60_000, 1_400_000);
    const [lighthouse] = await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.tmdbId, 7001));
    expect(row.catalogueTitleId).toBe(await titleOf("tmdb_show", 500));
    expect(row.catalogueEpisodeId).toBe(lighthouse!.id);
    const [link] = await db.select().from(titleLinks).where(and(eq(titleLinks.provider, "anilist"), eq(titleLinks.externalId, "9001")));
    expect(link).toMatchObject({ titleId: await titleOf("tmdb_show", 500), episodeOffset: 1 });
    expect(link!.seasonId).not.toBeNull();
  });

  test("My List and the rest point at the title", async () => {
    await store.setWatchlist("viewer", { source: "anilist", type: "movie", id: 9002 }, true);
    await store.setWatchlist("viewer", { source: "tmdb", type: "show", id: 500 }, true);
    const rows = await db.select({ id: watchlist.titleId, catalogue: watchlist.catalogueTitleId }).from(watchlist).where(eq(watchlist.userId, "viewer"));
    expect(rows).toContainEqual({ id: 9002, catalogue: await titleOf("tmdb_movie", 600) });
    expect(rows).toContainEqual({ id: 500, catalogue: await titleOf("tmdb_show", 500) });
  });

  test("rows written before the catalogue had them are linked later", async () => {
    // A season not opened yet: the title is known, the episode isn't.
    const early = await store.record("viewer", { source: "tmdb", mediaType: "episode", titleId: 500, season: 2, episode: 1 }, 30_000, 2_000_000);
    expect(early.catalogueTitleId).not.toBeNull();
    const [next] = await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.tmdbId, 7101));
    // The show's next episode is kept from the show's own answer, so it's found already.
    expect(early.catalogueEpisodeId).toBe(next!.id);

    // Progress from before the catalogue: no links at all.
    await db.insert(progress).values({ userId: "viewer", mediaType: "episode", source: "tmdb", titleId: 500, season: 1, episode: 1, positionMs: 1, durationMs: 10 });
    expect(await links.missingTmdb()).toEqual([]);
    expect(await links.linkWaiting()).toBeGreaterThan(0);
    const [fog] = await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.tmdbId, 7000));
    const [row] = await db.select().from(progress).where(and(eq(progress.userId, "viewer"), eq(progress.source, "tmdb"), eq(progress.season, 1), eq(progress.episode, 1)));
    expect(row).toMatchObject({ catalogueTitleId: await titleOf("tmdb_show", 500), catalogueEpisodeId: fog!.id });
  });

  test("a title's page counts what was tracked under its other ids, in its own numbering", async () => {
    // Watched as AniList's 9001 episode 1: on the TMDB show, that's season 1 episode 2.
    const tmdbShow = await store.forShow("viewer", { source: "tmdb", type: "show", id: 500 });
    expect(tmdbShow.map((r) => [r.source, r.season, r.episode, r.positionMs]).sort()).toEqual([
      ["tmdb", 1, 1, 1],
      ["tmdb", 1, 2, 60_000],
      ["tmdb", 2, 1, 30_000],
    ]);
    expect(await store.get("viewer", { source: "tmdb", mediaType: "episode", titleId: 500, season: 1, episode: 2 })).toMatchObject({ source: "tmdb", titleId: 500, positionMs: 60_000 });

    // Finished later on the TMDB show: the AniList season reads it as its episode 1. TMDB's
    // episode 1 is before that season starts, and season 2 isn't it: neither is counted.
    await store.record("viewer", { source: "tmdb", mediaType: "episode", titleId: 500, season: 1, episode: 2 }, 1_400_000, 1_400_000);
    const anilist = await store.forShow("viewer", { source: "anilist", type: "show", id: 9001 });
    expect(anilist.map((r) => [r.source, r.titleId, r.season, r.episode, r.completed])).toEqual([["anilist", 9001, 1, 1, true]]);
    expect((await store.get("viewer", { source: "anilist", mediaType: "episode", titleId: 9001, season: 1, episode: 1 }))?.completed).toBe(true);
  });

  test("Up Next and hiding count a show once, whichever id", async () => {
    await store.record("viewer", { source: "anilist", mediaType: "episode", titleId: 9001, season: 1, episode: 1 }, 1_400_000, 1_400_000);
    const done = await store.recentlyCompletedEpisodes("viewer");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ catalogueSeason: 1, catalogueEpisode: 2 });

    // Hidden under the AniList id: the TMDB show's rows are hidden too.
    await store.hideFromContinue("viewer", { source: "anilist", type: "show", id: 9001 });
    const hidden = await store.hiddenFilter("viewer");
    const [tmdbRow] = await db.select().from(progress).where(and(eq(progress.userId, "viewer"), eq(progress.source, "tmdb"), eq(progress.season, 2)));
    expect(hidden(tmdbRow!)).toBe(true);
  });

  test("My List: a title listed under two ids is listed once, and comes off under either", async () => {
    // The film was listed as AniList's 9002: it's on the list on TMDB's page too.
    expect(await store.inWatchlist("viewer", { source: "tmdb", type: "movie", id: 600 })).toBe(true);
    await store.setWatchlist("viewer", { source: "tmdb", type: "movie", id: 600 }, true);
    const listed = await store.watchlist("viewer");
    expect(listed.filter((r) => r.catalogueTitleId === listed.find((l) => l.titleId === 600)?.catalogueTitleId)).toHaveLength(1);
    await store.setWatchlist("viewer", { source: "tmdb", type: "movie", id: 600 }, false);
    expect(await store.inWatchlist("viewer", { source: "anilist", type: "movie", id: 9002 })).toBe(false);

    // A rating under one id is the title's.
    await store.setRating("viewer", { source: "anilist", type: "movie", id: 9002 }, "love");
    expect(await store.rating("viewer", { source: "tmdb", type: "movie", id: 600 })).toBe("love");
  });
});
