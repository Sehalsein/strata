/**
 * The global fetch, callable from anywhere. Workers throw "Illegal invocation" when fetch
 * is called as another object's method (`this.fetchImpl(…)`), so classes that keep a
 * fetch default to this instead of the global itself.
 */
export const globalFetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, init), fetch) as typeof fetch;

/**
 * Services that turn Cloudflare Workers' shared addresses away: AniList blocks them, and
 * Torrentio, TorBox's search, ElfHosted's public add-ons and TheIntroDB rate-limit them
 * (each counts requests per address, and every Worker on Cloudflare shares a few). A
 * leading "." covers a domain's subdomains. deploy/relay passes requests on to these same
 * hosts: it refuses any other, so deploy it before the server when adding one.
 */
export const RELAYED_HOSTS = ["graphql.anilist.co", "torrentio.strem.fun", "search-api.torbox.app", "api.theintrodb.org", ".elfhosted.com"];

/** A relay with an address of its own (deploy/relay), and the secret it asks for. */
export interface Relay {
  url: string;
  secret: string;
}

/** The cloud server's relay: both of STRATA_RELAY_URL and STRATA_RELAY_SECRET, or none. */
export function relayFromEnv(env: Record<string, string | undefined> = process.env): Relay | undefined {
  const url = env.STRATA_RELAY_URL;
  const secret = env.STRATA_RELAY_SECRET;
  return url && secret ? { url, secret } : undefined;
}

/** Whether a request to `url` goes through the relay. */
export function isRelayed(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return parsed.protocol === "https:" && RELAYED_HOSTS.some((h) => (h.startsWith(".") ? host.endsWith(h) : host === h));
}

/**
 * `base`, sending requests to RELAYED_HOSTS through `relay` as they are: its address goes in
 * x-relay-url, a header (an add-on's address can hold its key, and headers stay out of
 * request logs). The relay hands redirects back, so `redirect` still means what it says.
 * Everything else goes straight out. Without a relay, `base` itself.
 */
export function relayedFetch(base: typeof fetch, relay: Relay | undefined): typeof fetch {
  if (!relay) return base;
  const send = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = input instanceof Request ? input : undefined;
    const url = request ? request.url : String(input);
    if (!isRelayed(url)) return base(input, init);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set("x-relay-url", url);
    headers.set("x-relay-secret", relay.secret);
    const body = init?.body ?? (request && method !== "GET" && method !== "HEAD" ? await request.arrayBuffer() : undefined);
    return base(relay.url, { method, headers, body, redirect: init?.redirect ?? request?.redirect, signal: init?.signal ?? request?.signal });
  };
  return Object.assign(send, base) as typeof fetch;
}
