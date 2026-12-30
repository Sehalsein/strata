// A pass-through for the cloud server's requests to services that refuse Cloudflare Workers'
// shared addresses: AniList blocks them, and Torrentio, ElfHosted's public add-ons and
// TheIntroDB rate-limit them away. The server sends those requests here instead (see
// apps/server/src/net.ts); this sends them on from its own address. Runs on Cloud Run; see
// README.md.
//
// Only requests carrying RELAY_SECRET are passed on, and only to RELAY_HOSTS, over HTTPS,
// so it isn't an open proxy. Redirects are handed back, never followed. The server keeps the
// rate limits and the caches; this adds nothing but the hop.
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";

const secret = process.env.RELAY_SECRET;
/** Hosts it passes requests on to; one starting with "." covers that domain's subdomains. */
const hosts = (process.env.RELAY_HOSTS ?? "graphql.anilist.co,torrentio.strem.fun,search-api.torbox.app,api.theintrodb.org,.elfhosted.com")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
/** The request headers passed on: the rest (Cloud Run's own, the relay's) stay here. */
const PASSED_ON = ["accept", "accept-language", "authorization", "content-type", "range", "user-agent"];
/** The answer's headers passed back, for the server's parsing and its backoff. */
const PASSED_BACK = ["content-type", "content-range", "location", "retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"];
const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 1024 * 1024;

const digest = (s) => createHash("sha256").update(s).digest();
/** Compares in constant time, so the secret can't be guessed a byte at a time. */
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

function allowed(url) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return hosts.some((h) => (h.startsWith(".") ? host.endsWith(h) : host === h));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

const answer = (res, status, message) => res.writeHead(status, { "content-type": "text/plain" }).end(message);

createServer(async (req, res) => {
  if (!secret) return answer(res, 500, "RELAY_SECRET isn't set");
  if (!same(String(req.headers["x-relay-secret"] ?? ""), secret)) return answer(res, 401, "Unauthorized");
  let target;
  try {
    target = new URL(String(req.headers["x-relay-url"] ?? ""));
  } catch {
    return answer(res, 400, "x-relay-url isn't a URL");
  }
  if (!allowed(target)) return answer(res, 403, "Not a host this relay passes requests to");

  const started = Date.now();
  try {
    const headers = Object.fromEntries(PASSED_ON.filter((h) => req.headers[h]).map((h) => [h, String(req.headers[h])]));
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const upstream = await fetch(target, { method: req.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const out = {};
    for (const h of PASSED_BACK) {
      const v = upstream.headers.get(h);
      if (v) out[h] = v;
    }
    // Answers are mostly JSON: compressed, they cost a fraction of the transfer.
    // Not a piece of a file (a playback link being checked).
    const gzip = upstream.body && !req.headers.range && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    if (gzip) out["content-encoding"] = "gzip";
    res.writeHead(upstream.status, out);
    // The host and status only: the address itself can hold an add-on's key.
    console.log(JSON.stringify({ host: target.hostname, status: upstream.status, ms: Date.now() - started }));
    if (!upstream.body) return res.end();
    const stream = Readable.fromWeb(upstream.body);
    (gzip ? stream.pipe(createGzip()) : stream).pipe(res);
  } catch (err) {
    console.log(JSON.stringify({ host: target.hostname, error: String(err), ms: Date.now() - started }));
    if (!res.headersSent) answer(res, 502, `Relay couldn't reach ${target.hostname}: ${err.name === "TimeoutError" ? "it didn't answer in time" : "the request failed"}`);
    else res.destroy();
  }
}).listen(Number(process.env.PORT ?? 8080));
