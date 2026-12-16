import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { runtime } from "#runtime";
import { rowsOf } from "../src/db";
import { migrations } from "../src/db/migrations";
import { playSessions, titleLinks, titles, user } from "../src/db/schema";
import { formatLegacyRef, isCatalogueId, parseLegacyRef, targetRef } from "../src/catalog/ref";
import { setUp, startTestServer, type TestServer } from "./helpers";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("title refs", () => {
  test("a title is named by its catalogue id", () => {
    expect(isCatalogueId("0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")).toBe(true);
    for (const text of ["", "tmdb:movie:1", "0193A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B", "0193a1b2c3d47e5f8a9b0c1d2e3f4a5b", " 0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"]) {
      expect(isCatalogueId(text)).toBe(false);
    }
    expect(targetRef({ mediaType: "episode", titleId: "x" })).toEqual({ id: "x", type: "show" });
    expect(targetRef({ mediaType: "movie", titleId: "y" })).toEqual({ id: "y", type: "movie" });
  });

  test("refs from before catalogue ids: round trip", () => {
    expect(formatLegacyRef({ source: "tmdb", type: "show", id: 1399 })).toBe("tmdb:show:1399");
    expect(parseLegacyRef("tmdb:show:1399")).toEqual({ source: "tmdb", type: "show", id: 1399 });
    expect(parseLegacyRef("anilist:movie:5114")).toEqual({ source: "anilist", type: "movie", id: 5114 });
    expect(parseLegacyRef(formatLegacyRef({ source: "anilist", type: "show", id: 52991 }))).toEqual({ source: "anilist", type: "show", id: 52991 });
  });

  test("anything else isn't one", () => {
    for (const text of [
      "",
      "imdb:movie:1", // unknown source
      "TMDB:movie:1",
      "tmdb:tv:1", // unknown type
      "tmdb:episode:1",
      "tmdb:movie:0", // ids start at 1
      "tmdb:movie:-1",
      "tmdb:movie:01",
      "tmdb:movie:1.5",
      "tmdb:movie:99999999999",
      "tmdb:movie:1:extra",
      "tmdb:movie",
      " tmdb:movie:1",
      "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    ]) {
      expect(parseLegacyRef(text)).toBeNull();
    }
  });
});

test("migration 6 keeps everything there was, as TMDB's", async () => {
  // Brought up to v5 by hand, with rows in the old shape, then on to v6.
  const client = await runtime.openClient("memory");
  const db = client.db;
  const run = async (script: string) => {
    for (const statement of script.split(";").map((s) => s.trim()).filter(Boolean)) await db.execute(sql.raw(statement));
  };
  try {
    for (const script of migrations.slice(0, 5)) await run(script);
    await run(`
      INSERT INTO "user" (id, name, email, created_at, updated_at) VALUES ('u1', 'Ann', 'ann@example.com', now(), now());
      INSERT INTO organization (id, name, slug, created_at) VALUES ('o1', 'Home', 'home', now());
      INSERT INTO files (organization_id, provider, ref, name, size, media_type, tmdb_id, season, episode, match_status, added_at, updated_at)
        VALUES ('o1', 'local', '/tv/a.mkv', 'a.mkv', 1, 'episode', 1399, 1, 2, 'matched', 1, 1);
      INSERT INTO media_items (organization_id, type, tmdb_id, title, added_at) VALUES ('o1', 'show', 1399, 'Show', 1);
      INSERT INTO progress (user_id, media_type, tmdb_id, season, episode, position_ms, duration_ms, updated_at) VALUES ('u1', 'episode', 1399, 1, 2, 5000, 60000, 1);
      INSERT INTO continue_hidden (user_id, type, tmdb_id, hidden_at) VALUES ('u1', 'show', 1399, 1);
      INSERT INTO watchlist (user_id, type, tmdb_id, added_at) VALUES ('u1', 'movie', 603, 1);
    `);
    await run(migrations[5]!);
    const one = async (table: string) => rowsOf(await db.execute(sql.raw(`SELECT source, title_id FROM ${table}`)));
    for (const [table, id] of [["files", 1399], ["media_items", 1399], ["progress", 1399], ["continue_hidden", 1399], ["watchlist", 603]] as const) {
      expect(await one(table)).toEqual([{ source: "tmdb", title_id: id }]);
    }
    // The same id from another source is another title.
    await run(`INSERT INTO watchlist (user_id, source, type, title_id, added_at) VALUES ('u1', 'anilist', 'movie', 603, 2)`);
    expect(await one("watchlist")).toHaveLength(2);
  } finally {
    await client.close();
  }
});

describe("the API by catalogue id, and as apps from before them ask", () => {
  let server: TestServer;
  let token: string;
  /** Big Buck Bunny and Test Show's catalogue ids. */
  let bunny: string;
  let show: string;
  const json = async (res: Response) => {
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  const V2 = { "X-Strata-Refs": "2" };
  const V1 = { "X-Strata-Refs": "1" };
  const get = (path: string, headers: Record<string, string> = {}) => server.request(path, { token, headers });

  beforeAll(async () => {
    server = await startTestServer();
    ({ token } = await setUp(server));
    const h = await server.household();
    bunny = await h.ids.tmdb(h.tmdb, "movie", 10378);
    show = await h.ids.tmdb(h.tmdb, "show", 9001);
  });
  afterAll(() => server.services.shutdown());

  test("title pages: by catalogue id, legacy ref or TMDB id alike; each app gets the ref it reads", async () => {
    expect(bunny).toMatch(UUID);
    const byId = await json(await get(`/api/titles/${bunny}`, V2));
    expect(byId).toMatchObject({ ref: bunny, title: "Big Buck Bunny" });
    expect(byId).not.toHaveProperty("tmdbId");
    expect(await json(await get("/api/titles/tmdb:movie:10378", V2))).toEqual(byId);
    expect(await json(await get("/api/titles/movie/10378", V2))).toEqual(byId);
    // Apps that read refs, and the oldest, by TMDB id.
    expect(await json(await get(`/api/titles/${bunny}`, V1))).toMatchObject({ ref: "tmdb:movie:10378", tmdbId: 10378 });
    expect(await json(await get(`/api/titles/${bunny}`))).toMatchObject({ ref: "tmdb:movie:10378", tmdbId: 10378 });
    expect((await get(`/api/titles/${bunny}`, V2)).headers.get("vary")).toContain("X-Strata-Refs");

    expect(await json(await get(`/api/titles/${show}`, V2))).toMatchObject({ ref: show });
    expect(await json(await get(`/api/titles/${show}/seasons/1`, V2))).toEqual(await json(await get("/api/titles/show/9001/seasons/1", V2)));
    expect(await json(await get("/api/titles/tmdb:show:9001/seasons/1", V2))).toEqual(await json(await get("/api/titles/show/9001/seasons/1", V2)));
    expect((await get(`/api/titles/${bunny}`)).headers.get("cache-control")).toBe((await get("/api/titles/movie/10378")).headers.get("cache-control"));

    // A catalogue id the catalogue hasn't, or a TMDB title TMDB hasn't: not found.
    expect((await get("/api/titles/0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")).status).toBe(404);
    expect((await get("/api/titles/tmdb:movie:424242")).status).toBe(404);
    expect((await get(`/api/titles/${bunny}/seasons/1`)).status).toBe(404); // films have no seasons
    for (const bad of ["tmdb:movie:0", "imdb:movie:1", "tmdb:tv:1", "nonsense"]) {
      expect((await get(`/api/titles/${bad}`)).status).toBe(400);
    }
  });

  test("progress by catalogue id, legacy ref or TMDB id", async () => {
    const post = (body: object) => server.request("/api/progress", { method: "POST", token, json: { positionMs: 1, durationMs: 2, ...body } });
    expect(await json(await post({ ref: bunny, positionMs: 120_000, durationMs: 600_000 }))).toEqual({ positionMs: 120_000, durationMs: 600_000, completed: false });
    expect((await json(await get(`/api/titles/${bunny}`, V2))).progress).toMatchObject({ positionMs: 120_000 });
    await json(await post({ ref: "tmdb:movie:10378", positionMs: 130_000, durationMs: 600_000 }));
    await json(await post({ mediaType: "movie", tmdbId: 10378, positionMs: 140_000, durationMs: 600_000 }));
    expect((await json(await get(`/api/titles/${bunny}`, V2))).progress).toMatchObject({ positionMs: 140_000 });
    // Episodes by their show and their place in it.
    await json(await post({ ref: show, season: 1, episode: 1, positionMs: 90_000, durationMs: 1_800_000 }));
    const season = await json(await get(`/api/titles/${show}/seasons/1`, V2));
    expect(season.episodes.find((e: any) => e.episode === 1).progress).toMatchObject({ positionMs: 90_000 });

    expect((await post({ ref: show })).status).toBe(400); // an episode needs its numbers
    expect((await post({ ref: show, season: 1, episode: 9 })).status).toBe(404); // one the show hasn't
    expect((await post({ ref: "tmdb:movie:-4" })).status).toBe(400);
    expect((await post({ ref: "tmdb:movie" })).status).toBe(400);
    expect((await post({})).status).toBe(400);

    // Continue Watching: catalogue ids for apps that read them, refs and TMDB ids for the rest.
    const shelf = async (headers: Record<string, string> = {}) => (await json(await get("/api/home/profile", headers))).shelves.find((s: any) => s.id === "continue");
    expect((await shelf(V2)).items.map((i: any) => [i.ref, i.tmdbId])).toEqual([[show, undefined], [bunny, undefined]]);
    expect((await shelf(V1)).items.map((i: any) => [i.ref, i.tmdbId])).toEqual([["tmdb:show:9001", 9001], ["tmdb:movie:10378", 10378]]);
    expect((await shelf()).items.map((i: any) => i.tmdbId)).toEqual([9001, 10378]);
    // Off it by catalogue id, legacy ref or TMDB id.
    await json(await server.request(`/api/continue/${show}`, { method: "DELETE", token }));
    expect((await shelf(V2)).items.map((i: any) => i.ref)).toEqual([bunny]);
    await json(await server.request("/api/continue/movie/10378", { method: "DELETE", token }));
    expect(await shelf()).toBeUndefined();
    await json(await server.request("/api/continue/tmdb:movie:10378", { method: "DELETE", token }));
    expect((await server.request("/api/continue/tmdb:movie:x", { method: "DELETE", token })).status).toBe(400);
  });

  test("My List by catalogue id, legacy ref, and old apps' bodies alike", async () => {
    const put = (body: object) => server.request("/api/watchlist", { method: "PUT", token, json: body });
    await json(await put({ ref: bunny, on: true }));
    await json(await put({ type: "show", tmdbId: 9001, on: true }));
    const items = (await json(await get("/api/watchlist", V2))).items;
    expect(items.map((i: any) => [i.ref, i.type]).sort()).toEqual([[bunny, "movie"], [show, "show"]].sort());
    expect((await json(await get("/api/watchlist"))).items.map((i: any) => [i.ref, i.type, i.tmdbId]).sort()).toEqual([["tmdb:movie:10378", "movie", 10378], ["tmdb:show:9001", "show", 9001]]);
    expect((await json(await get(`/api/titles/${bunny}`, V2))).inWatchlist).toBe(true);

    await json(await put({ ref: "tmdb:show:9001", on: false }));
    expect((await json(await get("/api/watchlist", V2))).items.map((i: any) => i.ref)).toEqual([bunny]);
    await json(await put({ ref: bunny, on: false }));
    expect((await put({ ref: "anilist:sh0w:1", on: true })).status).toBe(400);
    expect((await put({ on: true })).status).toBe(400);
  });

  test("sources by catalogue id, legacy ref or TMDB id", async () => {
    const byId = await json(await get(`/api/sources?ref=${bunny}`));
    expect(byId).toEqual(await json(await get("/api/sources?ref=tmdb:movie:10378")));
    expect(byId).toEqual(await json(await get("/api/sources?mediaType=movie&tmdbId=10378")));
    expect((await get(`/api/sources?ref=${show}`)).status).toBe(400); // no episode
    expect((await get("/api/sources?ref=bad")).status).toBe(400);
  });

  test("plays keep the title by catalogue id; the dashboard sees it with TMDB's id", async () => {
    const h = await server.household();
    const [owner] = await server.services.db.select({ id: user.id }).from(user);
    const now = Date.now();
    const row = { organizationId: h.organizationId, userId: owner!.id, fileId: 1, planJson: JSON.stringify({ mode: "direct", reasons: [] }), input: "https://x.test/f", createdAt: now, lastAccessAt: now };
    await server.services.db.insert(playSessions).values([{ ...row, id: "ep", targetJson: JSON.stringify({ mediaType: "episode", titleId: show, season: 1, episode: 2 }) }]);
    const plays = await server.services.sessions.list();
    expect(plays.find((s) => s.id === "ep")!.target).toEqual({ mediaType: "episode", titleId: show, season: 1, episode: 2 });
    const admin = (await json(await get("/api/admin/sessions"))).items;
    expect(admin.find((s: any) => s.id === "ep")).toMatchObject({ title: "Test Show", target: { ref: show, mediaType: "episode", tmdbId: 9001, season: 1, episode: 2 } });
    await server.services.db.delete(playSessions);
  });

  test("cards: catalogue ids for apps that read them, refs and TMDB ids for the rest", async () => {
    const { items } = await json(await get("/api/browse/movie/trending", V2));
    expect(items.length).toBeGreaterThan(0);
    for (const card of items) {
      expect(card.ref).toMatch(UUID);
      expect(card).not.toHaveProperty("tmdbId");
    }
    for (const card of (await json(await get("/api/browse/movie/trending", V1))).items) expect(card.ref).toBe(`tmdb:${card.type}:${card.tmdbId}`);
    const { shelves } = await json(await get("/api/home/catalog"));
    for (const card of shelves.flatMap((s: any) => s.items)) expect(card.ref).toBe(`tmdb:${card.type}:${card.tmdbId}`);
  });

  test("a title TMDB hasn't: by AniList ref for apps that read refs, left out for the oldest, and its rows with it", async () => {
    // An anime only AniList lists, in two seasons (two AniList entries), kept by hand here.
    const { editor } = server.services.catalogue;
    const anime = await editor.create({ kind: "show", title: "Hand-Kept Anime", isAnime: true });
    await editor.addSeason(anime, { seasonNumber: 1, episodes: 3 });
    await editor.addSeason(anime, { seasonNumber: 2, episodes: 3 });
    await editor.addLink(anime, { provider: "anilist", externalId: "501", seasonNumber: 1 });
    await editor.addLink(anime, { provider: "anilist", externalId: "502", seasonNumber: 2 });
    // Its links only name it: as fetched already, so opening it never waits on AniList (not here in tests).
    const later = Date.now() + 86_400_000;
    await server.services.db.update(titleLinks).set({ fetchedAt: Date.now(), refreshAfter: later }).where(eq(titleLinks.titleId, anime));
    await server.services.db.update(titles).set({ refreshAfter: later }).where(eq(titles.id, anime));
    // And one with no link at all: nothing an older app could name it by.
    const unnamed = await editor.create({ kind: "movie", title: "Unlinked Film" });
    const put = (ref: string, on: boolean) => server.request("/api/watchlist", { method: "PUT", token, json: { ref, on } });
    await json(await put(anime, true));
    await json(await put(unnamed, true));

    const list = async (headers: Record<string, string> = {}) => (await json(await get("/api/watchlist", headers))).items.map((i: any) => [i.ref, i.tmdbId]);
    expect((await list(V2)).sort()).toEqual([[anime, undefined], [unnamed, undefined]].sort());
    expect(await list(V1)).toEqual([["anilist:show:501", undefined]]);
    expect(await list()).toEqual([]);
    // My List's rail on Home: gone for the oldest apps, as nothing in it is a title to them.
    const myList = async (headers: Record<string, string> = {}) => (await json(await get("/api/home/profile", headers))).shelves.find((s: any) => s.id === "watchlist");
    expect((await myList(V2)).items).toHaveLength(2);
    expect((await myList(V1)).items.map((i: any) => i.ref)).toEqual(["anilist:show:501"]);
    expect(await myList()).toBeUndefined();
    // Its page, by either season's AniList ref.
    expect(await json(await get("/api/titles/anilist:show:502", V2))).toMatchObject({ ref: anime, title: "Hand-Kept Anime" });
    expect(await json(await get("/api/titles/anilist:show:502", V1))).toMatchObject({ ref: "anilist:show:501" });
    await json(await put(anime, false));
    await json(await put(unnamed, false));
    // The page waits up to 1.5s on AniList's details of an anime, which aren't here in tests.
  }, 20_000);

  test("an older app's AniList show: its seasons are the AniList entries, each numbered from 1", async () => {
    const h = await server.household();
    // The anime id list groups the two entries as one TMDB show's seasons.
    const ids = await h.animeIds();
    ids.index([
      { type: "TV", anilist_id: 601, themoviedb_id: { tv: 77001 }, season: { tmdb: 1 } },
      { type: "TV", anilist_id: 602, themoviedb_id: { tv: 77001 }, season: { tmdb: 2 } },
    ]);
    const { editor } = server.services.catalogue;
    const anime = await editor.create({ kind: "show", title: "Two-Season Anime", isAnime: true });
    await editor.addSeason(anime, { seasonNumber: 1, episodes: 2 });
    await editor.addSeason(anime, { seasonNumber: 2, episodes: 2 });
    await editor.addLink(anime, { provider: "anilist", externalId: "601", seasonNumber: 1 });
    await editor.addLink(anime, { provider: "anilist", externalId: "602", seasonNumber: 2 });

    // "anilist:show:601" season 2 episode 1: the second entry's first, the catalogue's S2E1.
    await json(await server.request("/api/progress", { method: "POST", token, json: { ref: "anilist:show:601", season: 2, episode: 1, positionMs: 60_000, durationMs: 1_400_000 } }));
    const second = await json(await get(`/api/titles/${anime}/seasons/2`, V2));
    expect(second.episodes.find((e: any) => e.episode === 1).progress).toMatchObject({ positionMs: 60_000 });
    // The same season, as the older app asks for it.
    expect((await json(await get("/api/titles/anilist:show:601/seasons/2", V2))).episodes.map((e: any) => e.episode)).toEqual(second.episodes.map((e: any) => e.episode));
    // A season the show hasn't.
    expect((await get("/api/titles/anilist:show:601/seasons/5", V2)).status).toBe(404);
  });
});
