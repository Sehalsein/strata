import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { watchStats } from "../../server/src/catalog/watchStats";
import server from "../../server/package.json" with { type: "json" };
import { firstFields, progressOf, Viewer, type BrowseType, type Rail } from "./catalogue";
import { NoBucketError, videoLink, type Bucket } from "./links";
import type { Fields, Store } from "./store";
import type { Title, Video } from "./types";

/**
 * A Strata server that isn't one: it answers the apps as a real one does (/api/v2, sign-in,
 * a TV's code), from a fixed library of public-domain films and episodes. Nothing streams
 * through it: a play answers with a link to the video, as a real server's does for TorBox.
 */

interface Person {
  id: string;
  name: string;
  isKids: boolean;
}

/** Who anyone can sign in as (App Review does). */
export const DEMO_ACCOUNT = { username: "demo", password: "strata-demo" };
const DEMO: Person = { id: "demo", name: "Demo", isKids: false };
/** The profiles of a demo run with `home`: no password, as on a home network. */
const HOME: Person[] = [
  { id: "alex", name: "Alex", isKids: false },
  { id: "sam", name: "Sam", isKids: false },
  { id: "kids", name: "Kids", isKids: true },
];
const HOUSEHOLD = { id: "demo-house", name: "The Demo House" };

const DAY = 24 * 3600;
const SIGNED_IN_SECONDS = 30 * DAY;
const CODE_SECONDS = 10 * 60;
const CATALOG_SECONDS = DAY;
/** Far more than the apps ever send here; a bigger body is refused before it's read. */
export const MAX_BODY_BYTES = 16 * 1024;

export interface DemoOptions {
  store: Store;
  /** Where hosted videos are; null when every video has a public address. */
  bucket: Bucket | null;
  /** Run as a server on the home network: pick a profile, no sign-in. */
  home?: boolean;
}

type Env = { Variables: { token: string; person: Person; viewer: Viewer } };
type C = Context<Env>;

const PATHS_THAT_SIGN_IN = /^\/api\/(auth\/(sign-in\/|device\/code$)|join$)/;
/** Whether a request makes a record in the store, which the Worker limits more closely. */
export const isSignIn = (request: Request) => request.method === "POST" && PATHS_THAT_SIGN_IN.test(new URL(request.url).pathname);

const randomId = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
/** Letters and digits that can't be mistaken for one another on a TV. */
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const userCode = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => CODE_LETTERS[b % CODE_LETTERS.length]).join("");

const fail = (status: 400 | 401 | 403 | 404, message: string) => new HTTPException(status, { message });
const notFound = (what: string) => fail(404, `No such ${what}`);
const some = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw notFound(what);
  return value;
};
const done = (c: C) => c.body(null, 204);

/** The request's JSON, as an object whatever was sent. */
async function body(c: C): Promise<Record<string, unknown>> {
  const sent: unknown = await c.req.json().catch(() => null);
  return sent && typeof sent === "object" ? (sent as Record<string, unknown>) : {};
}
const text = (value: unknown) => (typeof value === "string" ? value : "");
const milliseconds = (value: unknown) => {
  if (typeof value !== "number" || !(value >= 0)) throw fail(400, "Not a time");
  return value;
};
const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));

function browseType(value: string | undefined): BrowseType {
  if (value === "movie" || value === "show" || value === "anime") return value;
  throw fail(400, "type is movie, show or anime");
}

export function createDemo({ store, bucket, home = false }: DemoOptions) {
  const people = home ? HOME : [DEMO];

  /** A new sign-in: its token names its record. */
  async function signIn(person: Person): Promise<string> {
    const token = randomId(32);
    await store.create(`visitor:${token}`, { person: person.id, ...(person.isKids ? {} : firstFields()) }, SIGNED_IN_SECONDS);
    return token;
  }

  const save = (c: C, field: string, value: unknown) => store.set(`visitor:${c.var.token}`, field, value);
  const titleAt = (c: C, name = "titleId"): Title => some(c.var.viewer.title(c.req.param(name) ?? ""), "title");
  const videoAt = (c: C, itemId = c.req.param("itemId") ?? ""): Video => some(c.var.viewer.video(itemId), "film or episode");
  const keep = (c: C, seconds: number) => c.header("Cache-Control", seconds ? `private, max-age=${seconds}` : "no-store");

  const link = (video: Video) =>
    videoLink(video, bucket).catch((err: unknown) => {
      throw err instanceof NoBucketError ? new HTTPException(503, { message: err.message }) : err;
    });

  /** PUT sets a field of this person's record, DELETE takes it away. */
  const field = (path: string, name: (c: C) => string, value: (c: C) => unknown) =>
    v2.on(["PUT", "DELETE"], path, async (c) => {
      await save(c, name(c), c.req.method === "PUT" ? await value(c) : null);
      return done(c);
    });

  const v2 = new Hono<Env>()
    // MARK: - The catalogue
    .get("/rails", (c) => {
      const type = c.req.query("type");
      keep(c, 0);
      return c.json({ items: c.var.viewer.rails(type ? browseType(type) : undefined) });
    })
    .get("/rails/:key", (c) => {
      keep(c, 0);
      return c.json(some(c.var.viewer.rail(c.req.param("key")), "rail"));
    })
    .get("/genres", (c) => {
      keep(c, CATALOG_SECONDS);
      return c.json({ items: c.var.viewer.genres(browseType(c.req.query("type"))) });
    })
    .get("/genres/:id", (c) => {
      keep(c, CATALOG_SECONDS);
      const rail: Rail = some(c.var.viewer.genreRail(browseType(c.req.query("type")), c.req.param("id")), "genre");
      return c.json({ items: [rail] });
    })
    // Kept by the apps as a real server's is: they drop their copy when they change something.
    .get("/titles/:titleId", (c) => {
      keep(c, CATALOG_SECONDS);
      return c.json(c.var.viewer.page(titleAt(c)));
    })
    .get("/titles/:titleId/seasons/:n", (c) => {
      keep(c, CATALOG_SECONDS);
      return c.json(some(c.var.viewer.season(titleAt(c), Number(c.req.param("n"))), "season"));
    })
    .get("/titles/:titleId/sources", (c) => {
      const title = titleAt(c);
      const video = c.var.viewer.video(title.page.type === "movie" ? title.id : (c.req.query("episode") ?? ""));
      return c.json({ items: video ? c.var.viewer.sources(video) : [], filters: [] });
    })
    .get("/people/:id", (c) => {
      keep(c, CATALOG_SECONDS);
      return c.json(some(c.var.viewer.person(c.req.param("id")), "person"));
    })
    .get("/search", (c) => {
      const q = c.req.query("q")?.trim();
      return c.json({ items: q ? c.var.viewer.search(q) : [] });
    })
    .get("/calendar", (c) => c.json({ items: [] }))
    .get("/lookup", (c) => c.json(some(c.var.viewer.lookup(c.req.query("ref") ?? "", number(c.req.query("season")), number(c.req.query("episode"))), "title")))

    // MARK: - This person's own
    .get("/me/rails", (c) => {
      keep(c, 0);
      return c.json({ items: c.var.viewer.personalRails() });
    })
    .get("/me/watchlist", (c) => c.json({ items: c.var.viewer.watchlist() }))
    .get("/me/history", (c) => c.json({ items: c.var.viewer.history(), next: null }))
    .get("/me/stats", (c) => {
      const { topTitles, topShows, ...stats } = watchStats(c.var.viewer.statsRows());
      const genres = new Map<string, number>();
      for (const { titleId, minutes } of topTitles) for (const name of some(c.var.viewer.title(titleId), "title").page.genres) genres.set(name, (genres.get(name) ?? 0) + minutes);
      return c.json({
        ...stats,
        topShows: topShows.map(({ titleId, ...watched }) => ({ ...c.var.viewer.card(titleId), ...watched })),
        topGenres: [...genres].map(([name, minutes]) => ({ name, minutes })).sort((a, b) => b.minutes - a.minutes).slice(0, 5),
      });
    })
    .put("/me/progress/:itemId", async (c) => {
      const video = videoAt(c);
      const { positionMs, durationMs } = await body(c);
      const { at, ...progress } = progressOf(milliseconds(positionMs), milliseconds(durationMs));
      await save(c, `progress:${video.itemId}`, { ...progress, at });
      return c.json(progress);
    })
    .delete("/me/continue-watching/:titleId", async (c) => {
      await save(c, `hidden:${titleAt(c).id}`, Date.now());
      return done(c);
    })

    // MARK: - Playback
    .post("/playback-sessions", async (c) => {
      const { itemId, startMs } = await body(c);
      const video = videoAt(c, text(itemId));
      return c.json(
        {
          sessionId: `${video.fileId}-${randomId(8)}`,
          ...c.var.viewer.playback(video, await link(video)),
          startOffsetMs: 0,
          seekToMs: c.var.viewer.startAt(video, startMs === undefined ? undefined : milliseconds(startMs)),
          remembered: false,
          reasons: [],
          nextEpisode: c.var.viewer.nextEpisode(video),
        },
        201,
      );
    })
    // A session's id starts with its file's: there's nothing else to remember about one.
    .post("/playback-sessions/:id/links", async (c) => c.json({ url: await link(some(c.var.viewer.file(Number.parseInt(c.req.param("id"), 10)), "playback session")) }, 201))
    .delete("/playback-sessions/:id", (c) => done(c))
    .post("/playback-reports", (c) => c.body(null, 201))
    .post("/downloads", async (c) => {
      const video = videoAt(c, text((await body(c)).itemId));
      return c.json({ fileId: video.fileId, ...c.var.viewer.playback(video, await link(video)) }, 201);
    })
    .post("/files/:id/links", async (c) => c.json({ url: await link(some(c.var.viewer.file(Number(c.req.param("id"))), "file")) }, 201));

  field("/me/watchlist/:titleId", (c) => `list:${titleAt(c).id}`, () => Date.now());
  field("/me/reminders/:titleId", (c) => `remind:${titleAt(c).id}`, () => Date.now());
  field("/me/watched/:itemId", (c) => `progress:${videoAt(c).itemId}`, (c) => {
    const { durationMs } = videoAt(c);
    return progressOf(durationMs, durationMs);
  });
  // There's one copy of everything, so the one they picked needs no remembering.
  v2.on(["PUT", "DELETE"], "/me/picks/:itemId", (c) => done(c));
  field("/me/ratings/:titleId", (c) => `rating:${titleAt(c).id}`, async (c) => {
    const { rating } = await body(c);
    if (rating !== "down" && rating !== "up" && rating !== "love") throw fail(400, "rating is down, up or love");
    return rating;
  });

  const account = new Hono<Env>()
    .get("/me", (c) => {
      const { person } = c.var;
      return c.json({
        user: { id: person.id, username: person.id, name: person.name, email: `${person.id}@users.strata`, image: null, isServerAdmin: false },
        viewerOnly: true,
        mustChangePassword: false,
        hasPin: false,
        household: { ...HOUSEHOLD, role: "member", contentLimit: person.isKids ? "kids" : "none", isKids: person.isKids },
        permissions: { administerHousehold: false, administerServer: false, change: false },
      });
    })
    .get("/auth/organization/list", (c) => c.json([HOUSEHOLD]))
    .post("/auth/organization/set-active", (c) => c.json(HOUSEHOLD))
    // The phone's side of a TV's code.
    .get("/auth/device", async (c) => {
      const code = c.req.query("user_code") ?? "";
      const asked = await store.read(`code:${code}`);
      if (!asked) return c.json({ error: "invalid_request", error_description: "That code isn't right, or has expired." }, 400);
      return c.json({ user_code: code, status: asked.status });
    })
    .post("/auth/device/:answer{approve|deny}", async (c) => {
      const id = `code:${text((await body(c)).userCode)}`;
      const asked = await store.read(id);
      if (asked?.status !== "pending") return c.json({ error: "invalid_request", error_description: "That code isn't right, or has expired." }, 400);
      if (c.req.param("answer") === "approve") await store.set(id, "token", await signIn(c.var.person));
      await store.set(id, "status", c.req.param("answer") === "approve" ? "approved" : "denied");
      return c.json({ success: true });
    })
    .route("/v2", v2);

  const app = new Hono<Env>();
  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "Request too large" }, 413) }));

  // MARK: - Before signing in

  app.get("/api/info", (c) =>
    c.json({
      name: "strata",
      serverName: "Strata Demo",
      id: "5f0c1d7e-0000-4000-8000-57a7ade30000",
      version: server.version,
      // Apps from before /api/v2 look for a 1 here: they say to update instead of failing.
      apiVersion: 2,
      apis: [2],
      mode: home ? "home" : "cloud",
      capabilities: { localMedia: false, bonjour: false, homeNetworkJoin: home, selfUpdate: false, openSignUp: false, firstRunSetup: false, readOnly: true },
      siteUrl: null,
      setupRequired: false,
      setupCodeRequired: true,
      localJoin: home,
      signIn: { google: false, passkey: false, passkeyDomain: null, passkeyAddress: null, passwordReset: false, signUp: false, confirmEmail: false },
    }),
  );
  app.get("/api/avatars", (c) => c.json({ groups: [] }));

  app.post("/api/auth/sign-in/username", async (c) => {
    const { username, password } = await body(c);
    if (home || text(username).trim().toLowerCase() !== DEMO_ACCOUNT.username || password !== DEMO_ACCOUNT.password) {
      return c.json({ code: "INVALID_USERNAME_OR_PASSWORD", message: "Invalid username or password" }, 401);
    }
    const token = await signIn(DEMO);
    c.header("set-auth-token", token);
    return c.json({ token, user: { id: DEMO.id, name: DEMO.name, username: DEMO_ACCOUNT.username } });
  });
  app.post("/api/auth/sign-in/email", (c) => c.json({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Sign in to the demo with its username, not an email." }, 401));

  app.post("/api/join", async (c) => {
    if (!home) throw fail(403, "Sign in with the demo's username and password.");
    const { userId } = await body(c);
    if (userId === undefined) return c.json({ household: HOUSEHOLD, members: people.map((p) => ({ ...p, image: null })) });
    return c.json({ token: await signIn(some(people.find((p) => p.id === userId), "member")) });
  });

  // A TV's code (RFC 8628). `device_code` is the code it shows and a secret only it has.
  app.post("/api/auth/device/code", async (c) => {
    const code = userCode();
    const secret = randomId(24);
    await store.create(`code:${code}`, { status: "pending", secret }, CODE_SECONDS);
    const uri = `${new URL(c.req.url).origin}/link`;
    return c.json({ device_code: `${code}.${secret}`, user_code: code, verification_uri: uri, verification_uri_complete: `${uri}?user_code=${code}`, expires_in: CODE_SECONDS, interval: 5 });
  });
  app.post("/api/auth/device/token", async (c) => {
    const [code, secret] = text((await body(c)).device_code).split(".");
    const asked = await store.read(`code:${code}`);
    const answer = (error: string, error_description: string) => c.json({ error, error_description }, 400);
    if (!asked || asked.secret !== secret) return answer("expired_token", "That code has expired.");
    if (asked.status === "pending") return answer("authorization_pending", "Not approved yet.");
    // Once only: of two polls at the same moment, the one that takes the code gets the answer.
    if (!(await store.remove(`code:${code}`))) return answer("expired_token", "That code has expired.");
    if (asked.status !== "approved") return answer("access_denied", "It was declined.");
    return c.json({ access_token: asked.token, token_type: "Bearer", expires_in: SIGNED_IN_SECONDS });
  });

  // MARK: - Signed in

  app.post("/api/auth/sign-out", async (c) => {
    const token = tokenOf(c);
    if (token) await store.remove(`visitor:${token}`);
    return c.json({ success: true });
  });
  app.use("/api/*", async (c, next) => {
    const token = tokenOf(c);
    const fields: Fields | null = token ? await store.read(`visitor:${token}`) : null;
    const person = [DEMO, ...HOME].find((p) => p.id === fields?.person);
    if (!token || !fields || !person) throw fail(401, "Sign in to use this server.");
    c.set("token", token);
    c.set("person", person);
    c.set("viewer", new Viewer(fields, person.isKids));
    await next();
  });
  app.route("/api", account);
  // Settings, accounts, the admin's pages: a real server has them, and this account mayn't change them.
  app.on(["POST", "PUT", "PATCH", "DELETE"], "/api/*", () => {
    throw fail(403, "The demo can't be changed.");
  });

  app.notFound((c) =>
    new URL(c.req.url).pathname.startsWith("/api/")
      ? c.json({ error: "Not found" }, 404)
      : c.text(`Strata demo server. Open the Strata app and connect to this address, then sign in as ${DEMO_ACCOUNT.username} / ${DEMO_ACCOUNT.password}. To sign in a TV, enter its code in the app on a phone that's signed in here.\n`),
  );
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "Something went wrong." }, 500);
  });
  return app;
}

/** The bearer token, if it's one this server could have made. */
function tokenOf(c: C): string | null {
  return /^Bearer ([0-9a-f]{64})$/.exec(c.req.header("Authorization") ?? "")?.[1] ?? null;
}
