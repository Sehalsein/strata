import { etagJson } from "./etag";
import { absoluteImages } from "./imageOrigin";
import { requestTiming } from "./timing";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import { TmdbError } from "../catalog/tmdb";
import { CatalogueError } from "../catalog/store/errors";
import { PlaybackError } from "../playback/service";
import { TorboxError } from "../sources/torbox/client";
import { NotReadyError } from "../sources/discovery";
import type { Services } from "../services";
import { logger } from "../log";
import { requireAdmin, requireAuth, type Env } from "./context";
import { adminRoutes, serverAdminRoutes } from "./routes/admin";
import { authRoutes } from "./routes/auth";
import { avatarRoutes } from "./routes/avatars";
import { catalogRoutes } from "./routes/catalog";
import { v2Routes } from "./routes/v2";
import { catalogueRoutes, imageRoutes, MAX_UPLOAD_BYTES } from "./routes/catalogue";
import { streamRoutes } from "./routes/stream";
import { systemRoutes } from "./routes/system";
import { webHandler } from "../web/static";
import { gzipJson } from "./gzip";
import { RateLimitError } from "../throttle";
import { clientAddress } from "./localNetwork";
import { CLIENT_ADDRESS_HEADER } from "../auth/betterAuth";

const log = logger("http");

export function createApp(services: Services) {
  const app = new Hono<Env>();

  // No CORS: the dashboard is same-origin and native clients don't need it. Stream
  // responses must also stay unwrapped by header-rewriting middleware (see serveRange).
  app.use(async (c, next) => {
    c.set("services", services);
    await next();
  });

  app.use("/api/*", requestTiming());
  app.use("/api/*", gzipJson());
  // After gzip (so it sees the plain JSON): unchanged answers go back as 304s.
  app.use("/api/*", etagJson());
  // Inside the two above, so they see the JSON as it goes out.
  app.use("/api/*", absoluteImages());
  // Nothing the apps or dashboard send is near this, but for a picture uploaded in the
  // backoffice; a bigger body is refused before it's read.
  const onError = (c: Context) => c.json({ error: "Request too large" }, 413);
  const usual = bodyLimit({ maxSize: 1024 * 1024, onError });
  const upload = bodyLimit({ maxSize: MAX_UPLOAD_BYTES, onError });
  app.use("/api/*", (c, next) => (c.req.method === "POST" && /^\/api\/admin\/catalogue\/titles\/[^/]+\/images$/.test(c.req.path) ? upload : usual)(c, next));

  // Accounts, sign-in, households, members, invitations, TV codes (Better Auth).
  // Its rate limits count per client: it reads the address from a header only this
  // server sets (a client's own copy is dropped), worked out like everywhere else here.
  app.on(["GET", "POST"], "/api/auth/*", (c) => {
    const headers = new Headers(c.req.raw.headers);
    headers.set(CLIENT_ADDRESS_HEADER, clientAddress(c));
    return services.auth.handler(new Request(c.req.raw, { headers }));
  });

  // Order matters: catalogRoutes applies requireAuth to everything it sees under /api,
  // so the public and stream routes must be registered first.
  app.route("/api", authRoutes);
  app.route("/api", avatarRoutes);
  app.route("/api", imageRoutes);
  app.route("/api", streamRoutes);
  // The back office: signed in, and an admin (the server's, or a household's), before any
  // of its routes runs; each then asks for what it needs on top.
  app.use("/api/admin/*", requireAuth, requireAdmin);
  app.use("/api/admin", requireAuth, requireAdmin);
  app.route("/api/admin/catalogue", catalogueRoutes);
  app.route("/api/admin", systemRoutes);
  app.route("/api/admin", serverAdminRoutes);
  app.route("/api/admin", adminRoutes);
  // v2: the same routes and answers, read in a statement or two each (catalog/serviceV2.ts).
  app.route("/api/v2", v2Routes);
  app.route("/api", catalogRoutes);

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  // Lets the Strata apps save and fill passwords for this server's address in the iOS
  // Passwords app: Apple fetches this file to check the app may use the domain. Only where
  // STRATA_APPLE_APP_IDS names the apps ("<team id>.com.sehalsein.strata", comma-separated):
  // the cloud server, whose address is built into the apps.
  app.get("/.well-known/apple-app-site-association", (c) => {
    const apps = (process.env.STRATA_APPLE_APP_IDS ?? "").split(",").map((a) => a.trim()).filter(Boolean);
    if (!apps.length) return c.json({ error: "Not found" }, 404);
    return c.json({ webcredentials: { apps } }, 200, { "cache-control": "public, max-age=3600" });
  });
  app.get("*", webHandler(services.config.webDir));

  app.onError((err, c) => {
    // A prepared answer (e.g. with a `code` the apps act on) goes out as it is.
    if (err instanceof HTTPException) return err.res ? err.getResponse() : c.json({ error: err.message }, err.status);
    // Not an error for the client: the release is downloading; poll by repeating the request.
    // `title` and `message` are what the apps show while they wait.
    if (err instanceof NotReadyError) return c.json({ ...err.info, title: "Getting it ready", message: err.message, error: err.message }, 202);
    if (err instanceof ZodError) return c.json({ error: "Invalid request", issues: err.issues }, 400);
    if (err instanceof RateLimitError) return c.json({ error: err.message }, 429, { "Retry-After": String(Math.ceil(err.retryAfterMs / 1000)) });
    if (err instanceof TmdbError || err instanceof PlaybackError || err instanceof TorboxError || err instanceof CatalogueError) {
      return c.json({ error: err.message }, err.status as 400);
    }
    log.error(`${c.req.method} ${c.req.path}`, err);
    return c.json({ error: "Internal error" }, 500);
  });

  return app;
}
