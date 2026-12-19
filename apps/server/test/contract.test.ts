import { newSetupCode } from "../src/setupCode";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "./helpers";

/**
 * The server and the Apple apps agree on the shape of each response: the apps decode the
 * JSON in StrataKit's test fixtures, so every field a fixture has must still be in the
 * live response here. A field renamed or dropped on the server fails this test instead of
 * breaking the apps quietly. (New fields are fine: the apps ignore what they don't know.)
 */
const FIXTURES = join(import.meta.dir, "../../apple/Packages/StrataKit/Tests/StrataKitTests/Fixtures");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));

/** What names an element in a list: a rail's key. (Ids are made anew by each server: a fixture's never match.) */
const idOf = (v: unknown) => (v && typeof v === "object" && "key" in v ? (v as { key: unknown }).key : undefined);

/**
 * Paths in `expected` (the fixture) that `actual` lacks. In lists, each element is checked
 * against the live one with the same key (a rail), or the first when they have none; one
 * the live list doesn't have (no Continue Watching on a new server) isn't checked.
 */
function missing(expected: unknown, actual: unknown, path = "$"): string[] {
  if (actual === null || actual === undefined) return [];
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path} (not a list)`];
    return expected.flatMap((e, i) => {
      const id = idOf(e);
      const match = id !== undefined && actual.some((a) => idOf(a) !== undefined) ? actual.find((a) => idOf(a) === id) : actual[0];
      return missing(e, match, `${path}[${id ?? i}]`);
    });
  }
  if (expected && typeof expected === "object") {
    if (typeof actual !== "object") return [`${path} (not an object)`];
    return Object.entries(expected).flatMap(([key, value]) =>
      key in (actual as object) ? missing(value, (actual as Record<string, unknown>)[key], `${path}.${key}`) : [`${path}.${key}`],
    );
  }
  return [];
}

let server: TestServer;
let token: string;
let bunny: string; // Big Buck Bunny, by its catalogue id
const live = async (path: string, init: Parameters<TestServer["request"]>[1] = {}) => (await server.request(path, init)).json();

beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(() => server.services.shutdown());

test("first-run info and setup", async () => {
  expect(missing(fixture("info"), await live("/api/info"))).toEqual([]);
  const setup = await live("/api/setup/admin", { method: "POST", ip: "127.0.0.1", json: { setupCode: await newSetupCode(server.services.db), username: "owner", password: "owner-password" } });
  expect(missing(fixture("setup"), setup)).toEqual([]);
  token = (setup as { token: string }).token;
  expect(missing(fixture("info_home"), await live("/api/info", { ip: "192.168.1.20" }))).toEqual([]);
});

test("accounts: me, households, the home-network join", async () => {
  expect(missing(fixture("me"), await live("/api/me", { token }))).toEqual([]);
  expect(missing(fixture("households"), await live("/api/auth/organization/list", { token }))).toEqual([]);
  expect(missing(fixture("join_choices"), await live("/api/join", { method: "POST", ip: "192.168.1.20", json: {} }))).toEqual([]);
});

test("catalog: home, search, titles and seasons", async () => {
  // Into the catalogue, and Home's rails built, as the jobs do.
  const { ids } = server.services.catalogue;
  await live("/api/v2/lookup?ref=tmdb:movie:10378", { token });
  await live("/api/v2/lookup?ref=tmdb:show:9001", { token });
  bunny = (await ids.linked("tmdb_movie", "10378"))!.titleId;
  const show = (await ids.linked("tmdb_show", "9001"))!.titleId;
  await server.services.jobs.run("buildRails");

  const season = (await live(`/api/v2/titles/${show}/seasons/1`, { token })) as { episodes: { id: string }[] };
  expect(missing(fixture("season"), season)).toEqual([]);
  // Something under Continue Watching and on My List, so those rails are there to check.
  expect((await server.request(`/api/v2/me/progress/${season.episodes[0]!.id}`, { method: "PUT", token, json: { positionMs: 120_000, durationMs: 1_500_000 } })).status).toBe(200);
  expect((await server.request(`/api/v2/me/watchlist/${bunny}`, { method: "PUT", token })).status).toBe(204);

  const home = (await live("/api/v2/rails", { token })) as { items: { key: string }[] };
  expect(home.items.map((r) => r.key)).toEqual(expect.arrayContaining(["me:continueWatching", "me:watchlist", "movie:trending", "show:trending"]));
  expect(missing(fixture("home"), home)).toEqual([]);
  expect(missing(fixture("search"), await live("/api/v2/search?q=big%20buck", { token }))).toEqual([]);
  expect(missing(fixture("movie"), await live(`/api/v2/titles/${bunny}`, { token }))).toEqual([]);
  const showPage = (await live(`/api/v2/titles/${show}`, { token })) as { upNext: unknown };
  expect(showPage.upNext).toBeTruthy();
  expect(missing(fixture("show"), showPage)).toEqual([]);
});

test("ratings, watch history and stats", async () => {
  expect((await server.request(`/api/v2/me/ratings/${bunny}`, { method: "PUT", token, json: { rating: "love" } })).status).toBe(204);
  await server.request(`/api/v2/me/progress/${bunny}`, { method: "PUT", token, json: { positionMs: 5_400_000, durationMs: 5_500_000 } });
  expect(missing(fixture("history"), await live("/api/v2/me/history", { token }))).toEqual([]);
  expect(missing(fixture("stats"), await live("/api/v2/me/stats", { token }))).toEqual([]);
});
