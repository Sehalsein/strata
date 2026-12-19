import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { rowsOf } from "../src/db";
import { RAIL_EVERY_MS, railDue } from "../src/catalog/rails";
import { CatalogServiceV2 } from "../src/catalog/serviceV2";
import { ANIME_LIST_URL, AnimeIds } from "../src/catalog/anime/ids";
import { fakeTmdb, setUp, startTestServer, type TestServer } from "./helpers";

test("a rail built a little into the last run is due at the next, not a run later", () => {
  const run = Date.parse("2026-10-31T06:41:00Z");
  const next = run + RAIL_EVERY_MS;
  expect(railDue(undefined, next)).toBe(true);
  // Built two minutes into the last run: just under 6 hours old at this one, and due.
  expect(railDue(run + 2 * 60_000, next)).toBe(true);
  // Built by someone's request an hour before this run: not yet.
  expect(railDue(next - 30 * 60_000, next)).toBe(false);
});

let server: TestServer;
let token: string;
beforeAll(async () => {
  server = await startTestServer();
  ({ token } = await setUp(server));
}, 60_000);
afterAll(() => server.services.shutdown());

const builtAt = async (key: string) =>
  rowsOf<{ built_at: number }>(await server.services.db.execute(sql`SELECT built_at FROM rails WHERE key = ${key}`))[0]?.built_at;

test("Home doesn't wait for anime being brought in: its rails are built in full behind it, for next time", async () => {
  const build = CatalogServiceV2.prototype.buildGeneralRails;
  let bringIn!: () => void;
  const anime = new Promise<void>((resolve) => (bringIn = resolve));
  // Anime takes as long as we like; its titles here are the trending shows.
  CatalogServiceV2.prototype.buildGeneralRails = async function (want) {
    if (!want("anime:trending")) return build.call(this, want);
    await anime;
    const [shows] = await build.call(this, (key) => key === "show:trending");
    return [{ key: "anime:trending", title: "Trending", items: shows!.items }];
  };
  const keys = async () => ((await (await server.request("/api/v2/rails", { token })).json()) as { items: { key: string }[] }).items.map((r) => r.key);
  try {
    const first = await keys();
    expect(first).toEqual(expect.arrayContaining(["movie:trending", "show:trending"]));
    expect(first).not.toContain("anime:trending");
    // Not kept half done.
    expect(await builtAt("anime:trending")).toBeUndefined();

    bringIn();
    while (!(await builtAt("anime:trending"))) await Bun.sleep(10);
    expect(await keys()).toContain("anime:trending");
  } finally {
    CatalogServiceV2.prototype.buildGeneralRails = build;
    await server.services.db.execute(sql`DELETE FROM rails`);
  }
});

test("a page never waits for the job: rails not built yet are built for it; built ones are shown as they are", async () => {
  // The job hasn't run: nothing's kept.
  expect(await builtAt("movie:trending")).toBeUndefined();
  const home = (await (await server.request("/api/v2/rails", { token })).json()) as { items: { key: string }[] };
  expect(home.items.map((r) => r.key)).toEqual(expect.arrayContaining(["movie:trending", "show:trending"]));
  // Kept as the job keeps them, for the next page.
  const first = await builtAt("movie:trending");
  expect(first).toBeNumber();

  // Long past due: shown as it is, and left for the job.
  const old = Date.now() - 2 * RAIL_EVERY_MS;
  await server.services.db.execute(sql`UPDATE rails SET built_at = ${old} WHERE key = 'movie:trending'`);
  const again = (await (await server.request("/api/v2/rails/movie:trending", { token })).json()) as { items: unknown[] };
  expect(again.items.length).toBeGreaterThan(0);
  expect(await builtAt("movie:trending")).toBe(old);
  // The job brings it up to date.
  await server.services.jobs.run("buildRails");
  expect(await builtAt("movie:trending")).toBeGreaterThan(old);
});

test("Home doesn't wait for the anime id list's first download, and is put right once it's in", async () => {
  let download!: () => void;
  const downloaded = new Promise<void>((resolve) => (download = resolve));
  const today = new Date().toISOString().slice(0, 10);
  // Animation TMDB doesn't call Japanese, aired today: only the list says it's anime.
  const show = { id: 4001, name: "Listed Anime", original_language: "en", genre_ids: [16], first_air_date: "2022-09-13", overview: "A city.", backdrop_path: "/b.jpg", poster_path: "/p.jpg" };
  const pad = (from: number) => Array.from({ length: 1000 }, (_, i) => ({ anilist_id: from + i, type: "TV" }));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/3", "");
    if (url.href === ANIME_LIST_URL) {
      await downloaded;
      return Response.json([...pad(900_000), { anilist_id: 120377, type: "ONA", themoviedb_id: { tv: 4001 }, season: { tmdb: 1 } }]);
    }
    if (path.startsWith("/trending/tv") || (path === "/discover/tv" && url.searchParams.has("without_genres"))) return Response.json({ page: 1, results: [show], total_pages: 1, total_results: 1 });
    if (path === "/tv/4001") {
      const last_episode_to_air = { air_date: today, season_number: 1, episode_number: 3 };
      return Response.json({ ...show, genres: [{ id: 16, name: "Animation" }], seasons: [{ season_number: 1, name: "Season 1", episode_count: 10 }], last_episode_to_air });
    }
    return fakeTmdb(input, init);
  }) as typeof fetch;
  const fresh = await startTestServer(fetchImpl);
  const links = async () =>
    rowsOf<{ source: string }>(await fresh.services.db.execute(sql`SELECT source FROM title_links WHERE source = 'anilist' AND source_id = '120377' AND title_id IS NOT NULL`)).length;
  const inRail = async (key: string) => rowsOf(await fresh.services.db.execute(sql`SELECT 1 FROM rail_items WHERE rail_key = ${key}`)).length;
  try {
    const { token } = await setUp(fresh);
    // The download never ends until we say: waiting for it anywhere (the rails, the show's details, the hero's) would hang here.
    const home = (await (await fresh.request("/api/v2/rails", { token })).json()) as { items: { key: string }[] };
    expect(home.items.map((r) => r.key)).toEqual(expect.arrayContaining(["movie:trending", "show:trending", "show:latestEpisodes"]));
    expect(await links()).toBe(0);

    download();
    // In the background: the show leaves the rails that aren't anime's, and is linked to its AniList entry.
    while ((await inRail("show:trending")) || (await inRail("show:latestEpisodes")) || !(await links())) await Bun.sleep(20);
    expect(await inRail("movie:trending")).toBe(1);
    // It's anime from the moment it's linked.
    expect(rowsOf(await fresh.services.db.execute(sql`SELECT t.is_anime FROM titles t JOIN title_links l ON l.title_id = t.id WHERE l.source = 'anilist' AND l.source_id = '120377'`))).toEqual([{ is_anime: true }]);
  } finally {
    download();
    await fresh.services.shutdown();
  }
}, 20_000);

test("a page that asks for the anime id list at every step waits for a slow one once", async () => {
  let read!: (list: null) => void;
  const ids = new AnimeIds({ read: () => new Promise((resolve) => (read = resolve)), write: async () => {} }, fetch, false);
  expect(await ids.readyWithin(50)).toBe(false);
  // The time is up already.
  const next = ids.readyWithin(50);
  const order = await Promise.race([next.then(() => "didn't wait"), Bun.sleep(40).then(() => "waited")]);
  expect(order).toBe("didn't wait");
  expect(await next).toBe(false);
  read(null);
  await ids.ready();
  expect(await ids.readyWithin(50)).toBe(true);
});
