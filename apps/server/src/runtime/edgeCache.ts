// Cached service answers (TMDB, AniList, the anime id list…) kept in the Cloudflare data
// center running the request, through the Workers Cache API. Workers run many short-lived
// instances, so an instance's memory is nearly always empty; without this, each one read
// the same large answers from Neon again, and Neon counts every byte it sends (the free
// plan allows 5 GB a month). Each data center keeps its own copy, for up to a week or until
// Cloudflare drops it; a miss falls back to the database. See catalog/apiCache.ts.
import type { EdgeCache } from "./types";

/** The Workers Cache API, as used here (not in Bun's types, which this package is checked with). */
declare const caches: {
  open(name: string): Promise<{ match(url: string): Promise<Response | undefined>; put(url: string, response: Response): Promise<void> }>;
};

const KEEP_SECONDS = 7 * 24 * 60 * 60;

/**
 * A cache of its own (not the one visitors' requests go through), so nothing outside
 * the Worker can read it.
 */
const CACHE_NAME = "api-cache";

/** The Cache API is keyed by URL: the answer's key goes in the path, escaped. */
function urlFor(key: string) {
  return new URL(`/__api-cache/${encodeURIComponent(key)}`, process.env.STRATA_PUBLIC_URL || "https://strata.invalid").toString();
}

export const workersEdgeCache: EdgeCache = {
  async get(key) {
    const res = await (await caches.open(CACHE_NAME)).match(urlFor(key));
    if (!res) return null;
    const fetchedAt = Number(res.headers.get("X-Fetched-At"));
    const json = await res.text();
    return Number.isFinite(fetchedAt) && fetchedAt > 0 ? { fetchedAt, json } : null;
  },
  async put(key, { fetchedAt, json }) {
    await (await caches.open(CACHE_NAME)).put(
      urlFor(key),
      new Response(json, {
        headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${KEEP_SECONDS}`, "X-Fetched-At": String(fetchedAt) },
      }),
    );
  },
};
