import { expect, test } from "bun:test";
import { isRelayed, relayedFetch, relayFromEnv } from "../src/net";

/** A fetch that records what it was asked, and answers 200. */
function recorder() {
  const asked: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: input instanceof Request ? input.url : String(input), init });
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { asked, fetchImpl };
}

const relay = { url: "https://relay.example.run.app/", secret: "s3cret" };

test("the services that turn Cloudflare away are relayed, and nothing else", () => {
  expect(isRelayed("https://graphql.anilist.co")).toBe(true);
  expect(isRelayed("https://torrentio.strem.fun/stream/series/tt1954347:1:1.json")).toBe(true);
  expect(isRelayed("https://comet.elfhosted.com/abc/stream/series/tt1:1:1.json")).toBe(true);
  expect(isRelayed("https://search-api.torbox.app/torrents/imdb:tt1")).toBe(true);
  expect(isRelayed("https://api.theintrodb.org/v4/media?tmdb_id=1435")).toBe(true);
  // TMDB, TorBox's own API (playback) and look-alike hosts go straight out.
  expect(isRelayed("https://api.themoviedb.org/3/tv/1")).toBe(false);
  expect(isRelayed("https://api.torbox.app/v1/api/user/me")).toBe(false);
  expect(isRelayed("https://notelfhosted.com/x")).toBe(false);
  expect(isRelayed("http://torrentio.strem.fun/x")).toBe(false);
  expect(isRelayed("not a url")).toBe(false);
});

test("a relayed request goes to the relay as it is, its address and the secret in headers", async () => {
  const { asked, fetchImpl } = recorder();
  const relayed = relayedFetch(fetchImpl, relay);
  const body = JSON.stringify({ query: "{ Media(id: 1) { id } }" });
  await relayed("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "manual" });
  expect(asked).toHaveLength(1);
  expect(asked[0]!.url).toBe(relay.url);
  const init = asked[0]!.init!;
  const headers = new Headers(init.headers);
  expect(init.method).toBe("POST");
  expect(init.body).toBe(body);
  expect(init.redirect).toBe("manual");
  expect(headers.get("x-relay-url")).toBe("https://graphql.anilist.co");
  expect(headers.get("x-relay-secret")).toBe("s3cret");
  expect(headers.get("content-type")).toBe("application/json");
});

test("other requests go straight out, untouched", async () => {
  const { asked, fetchImpl } = recorder();
  const init = { headers: { Authorization: "Bearer tmdb" } };
  await relayedFetch(fetchImpl, relay)("https://api.themoviedb.org/3/tv/1", init);
  expect(asked).toEqual([{ url: "https://api.themoviedb.org/3/tv/1", init }]);
});

test("without a relay, the fetch is the one given", () => {
  const { fetchImpl } = recorder();
  expect(relayedFetch(fetchImpl, undefined)).toBe(fetchImpl);
  expect(relayFromEnv({ STRATA_RELAY_URL: "https://r" })).toBeUndefined();
  expect(relayFromEnv({ STRATA_RELAY_URL: "https://r", STRATA_RELAY_SECRET: "s" })).toEqual({ url: "https://r", secret: "s" });
});
