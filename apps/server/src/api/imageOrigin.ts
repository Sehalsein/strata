import type { Context, MiddlewareHandler } from "hono";

/** A whole JSON string that's one of the server's pictures: "/api/images/<id>/<size>". */
const SERVED = /"\/api\/images\/([0-9A-Za-z-]{1,64})\/(w342|w780|w1280|original)"/g;

/**
 * The catalogue's pictures are this server's ("/api/images/<id>/<size>", see
 * images/copies.ts), and the apps read every picture's address as a full URL. JSON answers
 * get them at the address the request came to, the one the app knows this server by.
 * The backoffice is the same site as the server, and keeps them as they are.
 */
export function absoluteImages(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    // `body` last: read on a file's byte range (stream.ts), it streams the whole file.
    if (c.req.path.startsWith("/api/admin/") || !res.headers.get("Content-Type")?.includes("application/json") || !res.body) return;
    const origin = originOf(c);
    if (!origin) return;
    const text = await res.text();
    const headers = new Headers(res.headers);
    if (!text.includes('"/api/images/')) {
      c.res = new Response(text, { status: res.status, statusText: res.statusText, headers });
      return;
    }
    headers.delete("Content-Length");
    c.res = new Response(
      text.replace(SERVED, (_, id: string, size: string) => `"${origin}/api/images/${id}/${size}"`),
      { status: res.status, statusText: res.statusText, headers },
    );
  };
}

/**
 * "https://strata.example.com": the request's own scheme and Host. Behind a proxy that
 * ends TLS the request arrives as http, and the proxy's `X-Forwarded-Proto` may only make
 * it https. Null for a Host that isn't one (nothing is written then).
 */
function originOf(c: Context): string | null {
  const url = new URL(c.req.url);
  const host = c.req.header("host") ?? url.host;
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(host)) return null;
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const scheme = url.protocol === "https:" || forwarded === "https" ? "https" : "http";
  return `${scheme}://${host}`;
}
