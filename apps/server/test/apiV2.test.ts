import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { setUp, startTestServer, type TestServer } from "./helpers";
import { ApiCache, NoApiCache } from "../src/catalog/apiCache";
import { Omdb } from "../src/catalog/omdb";
import { rowsOf } from "../src/db";
import { seasonScores, titles, titleScores } from "../src/db/schema";

// The v2 API (/api/v2, routes/v2.ts): resources by catalogue id, the method says what's done.
let server: TestServer;
let token: string;
let bunny: string; // Big Buck Bunny, a film
let show: string; // Test Show
let pilot: string; // its S1E1
const json = async (res: Response) => (await res.json()) as any;
const get = async (path: string) => json(await server.request(`/api/v2${path}`, { token }));
const send = (method: string, path: string, body?: unknown) => server.request(`/api/v2${path}`, { method, token, ...(body === undefined ? {} : { json: body }) });

beforeAll(async () => {
  server = await startTestServer();
  ({ token } = await setUp(server));
  // Into the catalogue (v1 still takes TMDB's ids).
  await server.request("/api/titles/movie/10378", { token });
  await server.request("/api/titles/show/9001", { token });
  bunny = (await server.services.catalogue.ids.linked("tmdb_movie", "10378"))!.titleId;
  show = (await server.services.catalogue.ids.linked("tmdb_show", "9001"))!.titleId;
  await server.services.jobs.run("buildRails");
}, 60_000);

afterAll(() => server.services.shutdown());

describe("rails", () => {
  test("Home and each tab are rails with keys, and a key opens its rail in full", async () => {
    const rail = expect.objectContaining({ key: expect.any(String), title: expect.any(String), kind: expect.any(String), items: expect.any(Array) });
    // The job built them: Home has everyone's (the fake TMDB's lists are a title long).
    const home = await get("/rails");
    expect(home.items.map((r: any) => r.key)).toEqual(expect.arrayContaining(["movie:trending", "show:trending"]));
    for (const r of home.items) expect(r).toEqual(rail);
    for (const type of ["movie", "show", "anime"]) for (const r of (await get(`/rails?type=${type}`)).items) expect(r).toEqual(rail);
    // A key opens its rail in full.
    const trending = await get("/rails/movie:trending");
    expect(trending).toEqual(expect.objectContaining({ key: "movie:trending", kind: "titles" }));
    expect(trending.items.map((c: any) => c.title)).toEqual(home.items.find((r: any) => r.key === "movie:trending").items.map((c: any) => c.title));
    expect((await send("GET", "/rails?type=book")).status).toBe(400);
    expect((await send("GET", "/rails/nope")).status).toBe(404);
  });

  test("Home may be kept but is always asked for again; this person's own rails come alone too", async () => {
    const home = await send("GET", "/rails");
    expect(home.headers.get("Cache-Control")).toBe("private, no-cache");
    const tag = home.headers.get("ETag")!;
    expect((await server.request("/api/v2/rails", { token, headers: { "If-None-Match": tag } })).status).toBe(304);
    await send("PUT", `/me/watchlist/${bunny}`);
    const mine = await send("GET", "/me/rails");
    expect(mine.headers.get("Cache-Control")).toBe("no-store");
    const rails = (await json(mine)).items;
    expect(rails.map((r: any) => r.key)).toContain("me:watchlist");
    for (const r of rails) expect(r.key).toStartWith("me:");
    await send("DELETE", `/me/watchlist/${bunny}`);
  });

  test("My List is a rail too", async () => {
    expect((await send("PUT", `/me/watchlist/${bunny}`)).status).toBe(204);
    expect((await get("/rails/me:watchlist")).items.map((c: any) => c.ref)).toEqual([bunny]);
    expect((await send("DELETE", `/me/watchlist/${bunny}`)).status).toBe(204);
    expect((await get("/me/watchlist")).items).toEqual([]);
  });
});

describe("genres", () => {
  test("the catalogue's, by its ids; a genre is its rails, from the catalogue", async () => {
    const genre = ((await get("/genres?type=movie")).items as { id: string; name: string }[]).find((g) => g.name === "Animation")!;
    expect(genre.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Array.isArray((await get("/genres?type=anime")).items)).toBe(true);
    const rails = (await get(`/genres/${genre.id}?type=movie`)).items;
    // Top Rated wants titles with enough votes: the fake TMDB's have none, and an empty rail is left out.
    expect(rails.map((r: any) => r.key)).toEqual(["popular", "new"].map((l) => `movie:genre:${genre.id}:${l}`));
    expect(rails[0].items.map((c: any) => c.ref)).toContain(bunny);
    expect((await get(`/rails/${rails[0].key}`)).items.map((c: any) => c.ref)).toContain(bunny);
    expect((await send("GET", "/genres/16?type=movie")).status).toBe(400);
    expect((await send("GET", `/genres/${bunny}?type=movie`)).status).toBe(404);
  });
});

describe("titles", () => {
  test("a page that went out before its scores came isn't kept by the apps; a whole one is, for a day", async () => {
    const { importer } = server.services.catalogue;
    const kept = async (path: string) => (await send("GET", path)).headers.get("Cache-Control");
    const aDay = expect.stringContaining("max-age=86400");
    // What another of the server's instances knows: only what's in the database.
    const elsewhere = () => (importer as unknown as { unsettled: Map<string, unknown> }).unsettled.clear();
    // Everything here was fetched a moment ago.
    const start = Date.now() + 120_000;
    setSystemTime(start);
    expect(await kept(`/titles/${show}`)).toEqual(aDay);

    let answer!: () => void;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    const omdb = new Omdb(new NoApiCache(), () => "key", (async () => {
      await slow;
      return Response.json({ Response: "True", imdbRating: "7.3", Ratings: [], Episodes: [] });
    }) as unknown as typeof fetch);
    importer.scoresFrom(async () => [omdb]);
    try {
      const { tmdb } = await server.household();
      const fetchedAt = async () => (await server.services.db.select({ at: titles.detailsAt }).from(titles).where(eq(titles.id, show)))[0]!.at!;
      const importing = importer.fromTmdb(tmdb, "show", 9001, { seasons: "none" });
      // As soon as its details are there to read, before the import stops waiting for the scores.
      while ((await fetchedAt()) < start) await Bun.sleep(1);
      expect(await kept(`/titles/${show}`)).toBe("private, no-cache");
      await importing;
      elsewhere();
      expect(await kept(`/titles/${show}`)).toBe("private, no-cache");
      await importer.fromTmdbSeason(tmdb, 9001, 1);
      elsewhere();
      expect(await kept(`/titles/${show}/seasons/1`)).toBe("private, no-cache");
      expect(await kept(`/titles/${bunny}`)).toEqual(aDay);

      // They come: the next visit has them. A page read just before they did isn't kept either.
      answer();
      for (let i = 0; i < 200 && !(await get(`/titles/${show}`)).ratings?.imdb; i++) await Bun.sleep(10);
      expect((await get(`/titles/${show}`)).ratings).toEqual({ imdb: 7.3 });
      expect(await kept(`/titles/${show}`)).toBe("private, no-cache");
      setSystemTime(Date.now() + 120_000);
      expect(await kept(`/titles/${show}`)).toEqual(aDay);
    } finally {
      setSystemTime();
      answer();
      importer.scoresFrom(async () => []);
      await server.services.db.delete(titleScores);
      await server.services.db.delete(seasonScores);
    }
  });

  test("by catalogue id only; a season's episodes carry theirs", async () => {
    expect((await get(`/titles/${bunny}`)).title).toBe("Big Buck Bunny");
    expect((await send("GET", "/api/v2/titles/tmdb:movie:10378")).status).toBe(404);
    expect((await send("GET", "/titles/tmdb:movie:10378")).status).toBe(400);
    expect((await send("GET", "/titles/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const season = await get(`/titles/${show}/seasons/1`);
    expect(season.episodes.map((e: any) => e.episode)).toEqual([1, 2]);
    // Not started: Up Next is the first episode, with its id all the same.
    expect((await get(`/titles/${show}`)).upNext).toMatchObject({ id: season.episodes[0].id, season: 1, episode: 1, positionMs: 0 });
    pilot = season.episodes[0].id;
    expect(pilot).toEqual(expect.any(String));
  });

  test("what an older app called a title or episode is looked up by its catalogue ids", async () => {
    expect(await get("/lookup?ref=tmdb:movie:10378")).toEqual({ ref: bunny, type: "movie", itemId: bunny });
    expect(await get("/lookup?ref=tmdb:show:9001")).toEqual({ ref: show, type: "show", itemId: null });
    for (const ref of ["tmdb:show:9001", show]) expect(await get(`/lookup?ref=${ref}&season=1&episode=1`)).toEqual({ ref: show, type: "show", itemId: pilot });
    expect((await send("GET", `/lookup?ref=${show}&season=1&episode=99`)).status).toBe(404);
    expect((await send("GET", "/lookup?ref=tmdb:movie:999999999")).status).toBe(404);
    expect((await send("GET", "/lookup?ref=nonsense")).status).toBe(400);
    expect((await send("GET", "/lookup")).status).toBe(400);
  });

  test("a show's sources are an episode's", async () => {
    expect((await send("GET", `/titles/${bunny}/sources`)).status).toBe(200);
    expect((await send("GET", `/titles/${show}/sources?episode=${pilot}`)).status).toBe(200);
    expect((await send("GET", `/titles/${show}/sources`)).status).toBe(400);
  });
});

describe("yours", () => {
  test("ratings are set and taken away", async () => {
    expect((await send("PUT", `/me/ratings/${bunny}`, { rating: "love" })).status).toBe(204);
    expect((await get(`/titles/${bunny}`)).myRating).toBe("love");
    expect((await send("PUT", `/me/ratings/${bunny}`, { rating: "meh" })).status).toBe(400);
    expect((await send("DELETE", `/me/ratings/${bunny}`)).status).toBe(204);
    expect((await get(`/titles/${bunny}`)).myRating).toBeNull();
  });

  test("progress is kept on a film or an episode, never a show", async () => {
    const res = await send("PUT", `/me/progress/${pilot}`, { positionMs: 60_000, durationMs: 1_200_000 });
    expect(await json(res)).toEqual({ positionMs: 60_000, durationMs: 1_200_000, completed: false });
    expect((await send("PUT", `/me/progress/${show}`, { positionMs: 1, durationMs: 2 })).status).toBe(400);
    const cont = await get("/rails/me:continueWatching");
    expect(cont.items).toEqual([expect.objectContaining({ ref: show, episode: expect.objectContaining({ id: pilot, season: 1, episode: 1 }) })]);
    // Its page's Play goes to that episode, by its id.
    expect((await get(`/titles/${show}`)).upNext).toMatchObject({ id: pilot, season: 1, episode: 1, positionMs: 60_000 });
    expect((await send("DELETE", `/me/continue-watching/${show}`)).status).toBe(204);
    expect((await get("/rails/me:continueWatching")).items).toEqual([]);
  });

  test("watched is set and taken away; history and stats follow", async () => {
    expect((await send("PUT", `/me/watched/${bunny}`)).status).toBe(204);
    const history = await get("/me/history");
    expect(history.items).toContainEqual(expect.objectContaining({ ref: bunny, completed: true }));
    expect((await get("/me/stats")).allTime).toMatchObject({ movies: 1 });
    expect((await send("DELETE", `/me/watched/${bunny}`)).status).toBe(204);
  });

  test("reminders and picks", async () => {
    expect((await send("PUT", `/me/reminders/${show}`)).status).toBe(204);
    expect((await send("DELETE", `/me/reminders/${show}`)).status).toBe(204);
    expect((await send("PUT", `/me/picks/${bunny}`, { candidateId: "nope" })).status).toBe(204);
    expect((await send("DELETE", `/me/picks/${bunny}`)).status).toBe(204);
  });
});

describe("playback", () => {
  test("sessions, reports and files are their own resources", async () => {
    expect((await send("POST", "/playback-reports", { itemId: bunny, outcome: "failed", message: "test" })).status).toBe(201);
    expect((await send("POST", "/playback-sessions/nope/links")).status).toBe(404);
    expect((await send("DELETE", "/playback-sessions/nope")).status).toBe(204);
    expect((await send("GET", "/files/999999/content")).status).toBe(404);
  });
});

// v2 reads these in a statement or two where v1 reads table by table: the answers are v1's.
describe("the same answers as v1", () => {
  const v1 = async (path: string) => json(await server.request(`/api${path}`, { token, headers: { "X-Strata-Refs": "2" } }));
  /**
   * Without ids (v2 names episodes, people and collections by the catalogue's, v1 by TMDB's
   * or not at all), and with genres in the same order (v1 reads them unordered).
   */
  const comparable = (x: any): any => {
    if (Array.isArray(x)) return x.map(comparable);
    if (!x || typeof x !== "object") return x;
    const out: any = {};
    for (const [k, v] of Object.entries(x)) {
      if (k === "id") continue;
      out[k] = k === "genres" && Array.isArray(v) && v.every((g) => typeof g === "string") ? [...v].sort() : comparable(v);
    }
    return out;
  };

  test("title pages: a film's and a show's", async () => {
    await send("PUT", `/me/watchlist/${show}`);
    await send("PUT", `/me/progress/${pilot}`, { positionMs: 300_000, durationMs: 1_200_000 });
    await send("PUT", `/me/ratings/${bunny}`, { rating: "up" });
    expect(comparable(await get(`/titles/${bunny}`))).toEqual(comparable(await v1(`/titles/${bunny}`)));
    expect(comparable(await get(`/titles/${show}`))).toEqual(comparable(await v1(`/titles/${show}`)));
    await send("DELETE", `/me/watchlist/${show}`);
    await send("DELETE", `/me/ratings/${bunny}`);
  });

  test("a person, by their catalogue id", async () => {
    const first = await v1("/person/77"); // brings them into the catalogue
    const rows = await server.services.db.execute(sql`SELECT person_id FROM title_links WHERE source = 'tmdb_person' AND source_id = '77'`);
    const id = ((rows as any).rows ?? rows)[0].person_id as string;
    const person = await get(`/people/${id}`);
    expect(person.id).toBe(id);
    expect(person.name).toBe("Sacha Goedegebure");
    expect({ ...person, id: 77 }).toEqual(first);
    expect((await send("GET", "/people/77")).status).toBe(400);
    expect((await send("GET", `/people/${bunny}`)).status).toBe(404);
  });

  test("the calendar", async () => {
    // The show's pilot airs today, and the show is on My List.
    const today = new Date().toISOString().slice(0, 10);
    const { db } = server.services;
    await db.execute(sql`UPDATE episodes SET air_date = ${today}::date WHERE id = ${pilot}`);
    await send("PUT", `/me/watchlist/${show}`);
    const items = (await get("/calendar")).items;
    expect(items).toContainEqual(expect.objectContaining({ kind: "episode", ref: show, date: today, play: { season: 1, episode: 1 } }));
    expect(items).toEqual((await v1("/calendar")).entries);
    await send("DELETE", `/me/watchlist/${show}`);
  });

  test("stats", async () => {
    await send("PUT", `/me/watched/${pilot}`);
    expect(await get("/me/stats")).toEqual(await v1("/stats"));
  });
});

describe("v1 is deprecated", () => {
  test("its answers say so, v2's don't, and the server says it speaks both", async () => {
    const old = await server.request("/api/watchlist", { token });
    expect(old.status).toBe(200);
    expect(old.headers.get("Deprecation")).toMatch(/^@\d+$/);
    expect(old.headers.get("Link")).toContain("/api/v2");
    expect((await send("GET", "/me/watchlist")).headers.get("Deprecation")).toBeNull();
    expect(await json(await server.request("/api/info"))).toMatchObject({ apiVersion: 1, apis: [1, 2] });
  });
});

describe("the catalogue alone", () => {
  test("no v2 route, nor the jobs that fill what it reads, uses api_cache", async () => {
    const used: string[] = [];
    const proto = ApiCache.prototype as unknown as Record<"get" | "read" | "write", (...args: unknown[]) => unknown>;
    const originals = { get: proto.get, read: proto.read, write: proto.write };
    for (const op of ["get", "read", "write"] as const) {
      proto[op] = function (this: ApiCache, ...args: unknown[]) {
        used.push(`${op} ${String(args[0])}`);
        return originals[op].apply(this, args);
      };
    }
    try {
      const genre = (await get("/genres?type=movie")).items[0];
      const [person] = rowsOf<{ person_id: string }>(await server.services.db.execute(sql`SELECT person_id FROM title_links WHERE source = 'tmdb_person' AND source_id = '77'`));
      for (const path of [
        "/rails",
        "/rails?type=movie",
        "/rails?type=show",
        "/rails?type=anime",
        "/rails/movie:trending",
        "/rails/me:continueWatching",
        "/genres?type=anime",
        ...(genre ? [`/genres/${genre.id}?type=movie`] : []),
        `/titles/${bunny}`,
        `/titles/${show}`,
        `/titles/${show}/seasons/1`,
        `/titles/${bunny}/sources`,
        "/lookup?ref=tmdb:movie:10378",
        `/lookup?ref=${show}&season=1&episode=1`,
        "/me/rails",
        ...(person ? [`/people/${person.person_id}`] : []),
        "/search?q=bunny",
        "/calendar",
        "/me/watchlist",
        "/me/history",
        "/me/stats",
      ]) {
        expect((await send("GET", path)).status).toBeLessThan(500);
      }
      for (const job of ["buildRails", "catalogueSimilar"]) await server.services.jobs.run(job);
      // What's started in the background (a due title's refresh) has its turn.
      await Bun.sleep(50);
    } finally {
      Object.assign(proto, originals);
    }
    expect(used).toEqual([]);
  });
});
