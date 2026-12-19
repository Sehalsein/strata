import { beforeEach, describe, expect, test } from "bun:test";
import data from "../data/catalogue.json" with { type: "json" };
import { createDemo, DEMO_ACCOUNT, MAX_BODY_BYTES } from "../src/app";
import { SPARE_SECONDS, videoLink } from "../src/links";
import { MemoryStore } from "../src/store";
import type { Catalogue } from "../src/types";

const { titles, videos } = data as unknown as Catalogue;
const titled = (title: string) => titles.find((t) => t.page.title === title)!;
const bonanza = videos.filter((v) => v.titleId === titled("Bonanza").id);

let demo: ReturnType<typeof createDemo>;
let token: string;

type Sent = { method?: string; json?: unknown; token?: string | null };
async function call(path: string, { method, json, token: as = token }: Sent = {}) {
  const res = await demo.request(path, {
    method: method ?? (json === undefined ? "GET" : "POST"),
    headers: { ...(as ? { Authorization: `Bearer ${as}` } : {}), "Content-Type": "application/json" },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as any };
}
const signIn = async () => (await call("/api/auth/sign-in/username", { json: DEMO_ACCOUNT, token: null })).body.token as string;
const rail = async (key: string) => (await call("/api/v2/rails")).body.items.find((r: { key: string }) => r.key === key);

beforeEach(async () => {
  demo = createDemo({ store: new MemoryStore(), bucket: null });
  token = await signIn();
});

describe("signing in", () => {
  test("the server says it speaks v2 only, before anyone signs in", async () => {
    const { status, body } = await call("/api/info", { token: null });
    expect(status).toBe(200);
    expect(body).toMatchObject({ name: "strata", apis: [2], setupRequired: false, localJoin: false });
  });

  test("demo / strata-demo, and nobody else", async () => {
    const good = await call("/api/auth/sign-in/username", { json: { username: "Demo", password: "strata-demo" }, token: null });
    expect(good.headers.get("set-auth-token")).toBe(good.body.token);
    expect((await call("/api/auth/sign-in/username", { json: { username: "demo", password: "nope" }, token: null })).status).toBe(401);
    expect((await call("/api/me")).body).toMatchObject({ user: { username: "demo", isServerAdmin: false }, viewerOnly: true, household: { role: "member" } });
  });

  test("a body bigger than any app sends is refused, whether or not it says its size", async () => {
    const big = JSON.stringify({ ...DEMO_ACCOUNT, more: "x".repeat(MAX_BODY_BYTES) });
    const send = (body: BodyInit, headers = {}) => demo.request("/api/auth/sign-in/username", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    expect((await send(big, { "Content-Length": String(big.length) })).status).toBe(413);
    expect((await send(new Blob([big]).stream())).status).toBe(413);
    expect((await send(new Blob([JSON.stringify(DEMO_ACCOUNT)]).stream())).status).toBe(200);
  });

  test("everything else needs it, until signing out", async () => {
    for (const path of ["/api/me", "/api/v2/rails", "/api/v2/search?q=a"]) expect((await call(path, { token: null })).status).toBe(401);
    expect((await call("/api/me", { token: "0".repeat(64) })).status).toBe(401);
    await call("/api/auth/sign-out", { json: {} });
    expect((await call("/api/me")).status).toBe(401);
  });

  test("a TV signs in with a code approved on a phone", async () => {
    const code = (await call("/api/auth/device/code", { json: { client_id: "strata-apple-tv" }, token: null })).body;
    const poll = () => call("/api/auth/device/token", { json: { device_code: code.device_code }, token: null });
    expect(code.user_code).toMatch(/^[A-Z2-9]{8}$/);
    expect(await poll()).toMatchObject({ status: 400, body: { error: "authorization_pending" } });
    expect((await call(`/api/auth/device?user_code=${code.user_code}`)).body).toEqual({ user_code: code.user_code, status: "pending" });
    // Not without being signed in, and the code alone isn't enough to collect it.
    expect((await call("/api/auth/device/approve", { json: { userCode: code.user_code }, token: null })).status).toBe(401);
    expect((await call("/api/auth/device/approve", { json: { userCode: code.user_code } })).status).toBe(200);
    expect((await call("/api/auth/device/token", { json: { device_code: `${code.user_code}.guess` }, token: null })).body.error).toBe("expired_token");
    const tv = (await poll()).body.access_token;
    expect((await call("/api/me", { token: tv })).status).toBe(200);
    expect((await poll()).body.error).toBe("expired_token");
  });

  test("two polls at the same moment: one gets the token", async () => {
    const code = (await call("/api/auth/device/code", { json: {}, token: null })).body;
    await call("/api/auth/device/approve", { json: { userCode: code.user_code } });
    const poll = () => call("/api/auth/device/token", { json: { device_code: code.device_code }, token: null });
    const answers = await Promise.all([poll(), poll()]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    expect(answers.find((a) => a.status === 400)!.body.error).toBe("expired_token");
  });

  test("a declined code says so", async () => {
    const code = (await call("/api/auth/device/code", { json: {}, token: null })).body;
    await call("/api/auth/device/deny", { json: { userCode: code.user_code } });
    expect((await call("/api/auth/device/token", { json: { device_code: code.device_code }, token: null })).body.error).toBe("access_denied");
  });

  test("on a home network: pick a profile, no password", async () => {
    expect((await call("/api/join", { json: {} , token: null })).status).toBe(403);
    demo = createDemo({ store: new MemoryStore(), bucket: null, home: true });
    const { body } = await call("/api/join", { json: {}, token: null });
    expect(body.members.map((m: { name: string }) => m.name)).toEqual(["Alex", "Sam", "Kids"]);
    token = (await call("/api/join", { json: { userId: "kids" }, token: null })).body.token;
    expect((await call("/api/me")).body.household).toMatchObject({ isKids: true, contentLimit: "kids" });
    const found = JSON.stringify((await call("/api/v2/rails")).body);
    expect(found).toContain("Taro's Toy Train");
    expect(found).not.toContain("Night of the Living Dead");
    expect((await call(`/api/v2/titles/${titled("Night of the Living Dead").id}`)).status).toBe(404);
  });
});

describe("the catalogue", () => {
  test("every card on every page opens, and everything playable plays", async () => {
    const refs = new Set<string>();
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === "object") {
        if ("ref" in value && "posterUrl" in value) refs.add(String(value.ref));
        Object.values(value).forEach(collect);
      }
    };
    for (const path of ["/rails", "/rails?type=movie", "/rails?type=show", "/rails?type=anime", "/me/rails", "/me/watchlist", "/me/history", "/search?q=the"]) {
      const { status, body } = await call(`/api/v2${path}`);
      expect(status).toBe(200);
      expect(body.items.length).toBeGreaterThan(0);
      collect(body);
    }
    for (const { id, page, seasons } of titles) {
      const shown = await call(`/api/v2/titles/${id}`);
      expect(shown.status).toBe(200);
      collect(shown.body.recommendations);
      for (const person of [...page.cast, ...page.crew]) if (person.id) expect((await call(`/api/v2/people/${person.id}`)).status).toBe(200);
      for (const { season } of seasons ?? []) {
        const { episodes } = (await call(`/api/v2/titles/${id}/seasons/${season}`)).body;
        expect(episodes.length).toBeGreaterThan(0);
        for (const episode of episodes) expect(episode.available).not.toBeEmpty();
      }
    }
    for (const ref of refs) expect((await call(`/api/v2/titles/${ref}`)).status).toBe(200);
    for (const { itemId, source } of videos) {
      const { status, body } = await call("/api/v2/playback-sessions", { json: { itemId } });
      expect(status).toBe(201);
      expect(decodeURIComponent(body.url)).toBe(source);
      // Nothing Apple's URL would encode again.
      expect(body.url).toMatch(/^https:\/\/(%[0-9A-F]{2}|[A-Za-z0-9\-._~!$&'()*+,;=:@/])+$/);
    }
  });

  test("rails and genres open in full by their key", async () => {
    for (const type of ["movie", "show", "anime"]) {
      for (const { key } of (await call(`/api/v2/rails?type=${type}`)).body.items) expect((await call(`/api/v2/rails/${encodeURIComponent(key)}`)).body.key).toBe(key);
      for (const { id } of (await call(`/api/v2/genres?type=${type}`)).body.items) expect((await call(`/api/v2/genres/${id}?type=${type}`)).body.items[0].items.length).toBeGreaterThan(0);
    }
    expect((await call("/api/v2/rails/nope")).status).toBe(404);
    expect((await call("/api/v2/rails?type=nope")).status).toBe(400);
  });

  test("links that name a title or episode find it", async () => {
    const film = titled("Sherlock Jr.").id;
    expect((await call("/api/v2/lookup?ref=tmdb:movie:992")).body).toEqual({ ref: film, type: "movie", itemId: film });
    expect((await call("/api/v2/lookup?ref=tmdb:show:1018&season=1&episode=20")).body.itemId).toBe(bonanza.find((v) => v.episode === 20)!.itemId);
    expect((await call("/api/v2/lookup?ref=tmdb:movie:603")).status).toBe(404);
  });

  test("a person is found by name, with their titles here", async () => {
    expect((await call("/api/v2/search?q=buster%20keaton")).body.items.map((i: { title: string }) => i.title).sort()).toEqual(["Sherlock Jr.", "The General"]);
  });
});

describe("what a visitor does", () => {
  test("a new one has something to continue, something next, and a list", async () => {
    expect((await rail("me:continueWatching")).items.map((i: { title: string }) => i.title)).toEqual(["Sherlock Jr.", "Bonanza", "His Girl Friday"]);
    expect((await rail("me:upNext")).items[0]).toMatchObject({ title: "The Beverly Hillbillies", episode: { season: 1, episode: 7 } });
    expect((await rail("me:watchlist")).items).toHaveLength(4);
    expect((await call("/api/v2/me/stats")).body.allTime).toMatchObject({ episodes: 2, shows: 2 });
  });

  test("My List, ratings, and leaving Continue Watching are theirs alone", async () => {
    const { id } = titled("Carnival of Souls");
    const other = await signIn();
    expect((await call(`/api/v2/me/watchlist/${id}`, { method: "PUT" })).status).toBe(204);
    expect((await call(`/api/v2/me/ratings/${id}`, { method: "PUT", json: { rating: "love" } })).status).toBe(204);
    expect((await call(`/api/v2/titles/${id}`)).body).toMatchObject({ inWatchlist: true, myRating: "love" });
    expect((await call(`/api/v2/titles/${id}`, { token: other })).body).toMatchObject({ inWatchlist: false, myRating: null });
    await call(`/api/v2/me/watchlist/${id}`, { method: "DELETE" });
    expect((await call(`/api/v2/titles/${id}`)).body.inWatchlist).toBe(false);
    await call(`/api/v2/me/continue-watching/${titled("Sherlock Jr.").id}`, { method: "DELETE" });
    expect((await rail("me:continueWatching")).items[0].title).toBe("Bonanza");
    expect((await call("/api/v2/me/watchlist/nope", { method: "PUT" })).status).toBe(404);
  });

  test("finishing an episode brings up the next", async () => {
    const [, , , at22, at23] = bonanza;
    const saved = await call(`/api/v2/me/progress/${at22!.itemId}`, { method: "PUT", json: { positionMs: at22!.durationMs - 1000, durationMs: at22!.durationMs } });
    expect(saved.body.completed).toBe(true);
    expect((await rail("me:upNext")).items[0].episode.id).toBe(at23!.itemId);
    expect((await call(`/api/v2/titles/${titled("Bonanza").id}`)).body.upNext).toMatchObject({ id: at23!.itemId, available: true });
    await call(`/api/v2/me/watched/${at22!.itemId}`, { method: "DELETE" });
    expect((await rail("me:continueWatching")).items.map((i: { title: string }) => i.title)).toContain("Bonanza");
    expect((await call(`/api/v2/me/progress/${at22!.itemId}`, { method: "PUT", json: { positionMs: "x" } })).status).toBe(400);
  });

  test("nothing about the account or the server can change", async () => {
    for (const path of ["/api/auth/update-user", "/api/auth/change-password", "/api/admin/settings", "/api/setup/admin"]) expect((await call(path, { json: {} })).status).toBe(403);
  });
});

describe("playing", () => {
  const film = () => videos.find((v) => v.titleId === titled("Detour").id)!;

  test("as a TorBox file is: a link the app plays itself, and a fresh one when asked", async () => {
    const { body } = await call("/api/v2/playback-sessions", { json: { itemId: film().itemId, startMs: 5000 } });
    expect(body).toMatchObject({ mode: "device", seekToMs: 5000, durationMs: film().durationMs, remux: { audio: "copy" }, nextEpisode: null });
    expect((await call(`/api/v2/playback-sessions/${body.sessionId}/links`, { json: {} })).body.url).toBe(body.url);
    expect((await call(`/api/v2/files/${body.candidate.fileId}/links`, { json: {} })).body.url).toBe(body.url);
    expect((await call("/api/v2/downloads", { json: { itemId: film().itemId } })).body).toMatchObject({ fileId: film().fileId, url: body.url });
    expect((await call("/api/v2/playback-sessions", { json: { itemId: titled("Bonanza").id } })).status).toBe(404);
  });

  test("starts where they left off, unless it's finished or they picked a place", async () => {
    const { itemId, durationMs } = film();
    const start = async (startMs?: number) => (await call("/api/v2/playback-sessions", { json: { itemId, startMs } })).body.seekToMs;
    const leave = (positionMs: number) => call(`/api/v2/me/progress/${itemId}`, { method: "PUT", json: { positionMs, durationMs } });
    await leave(600_000);
    expect(await start()).toBe(600_000);
    expect(await start(0)).toBe(0);
    expect(await start(durationMs)).toBe(durationMs - 10_000);
    await leave(durationMs);
    expect(await start()).toBe(0);
  });

  test("an episode says what's next", async () => {
    const { body } = await call("/api/v2/playback-sessions", { json: { itemId: bonanza[0]!.itemId } });
    expect(body.nextEpisode).toMatchObject({ id: bonanza[1]!.itemId, season: 1, episode: 20, available: true });
  });

  test("a hosted video's link is signed, and runs out", async () => {
    const hosted = { source: "films/A film (1950).mp4", durationMs: 60_000 };
    const link = new URL(await videoLink(hosted, { url: "https://account.r2.cloudflarestorage.com/demo", keyId: "key", secret: "secret" }));
    expect(decodeURIComponent(link.pathname)).toBe("/demo/films/A film (1950).mp4");
    expect(link.searchParams.get("X-Amz-Expires")).toBe(String(60 + SPARE_SECONDS));
    expect(link.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(link.href).not.toContain("secret");
    // Its name in the bucket as it is, a "%" and all.
    for (const [source, path] of [["films/100% fun.mp4", "/demo/films/100%25%20fun.mp4"], ["films/literal%20name.mp4", "/demo/films/literal%2520name.mp4"]] as const)
      expect(new URL(await videoLink({ ...hosted, source }, { url: "https://account.r2.cloudflarestorage.com/demo", keyId: "key", secret: "secret" })).pathname).toBe(path);
    // A public address is one already.
    expect(await videoLink({ ...hosted, source: "https://example.com/a%20b/c[1]%2Fd.mp4?x=1" }, null)).toBe("https://example.com/a%20b/c%5B1%5D%2Fd.mp4?x=1");
    expect(videoLink(hosted, null)).rejects.toThrow("isn't set up to play videos from its bucket");
  });
});
