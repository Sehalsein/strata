import { MAX_QUESTION, MAX_SECTIONS, type AskIndex, type AskRequest, type Chunk } from "./src/ask/types";

/**
 * The docs site's Worker. Everything is static files except Ask's two routes:
 *
 *   GET  /api/ask/status  {"available": boolean}: whether the dialog offers Ask at all.
 *   POST /api/ask         {question, ids}: the answer, streamed as plain text.
 *
 * The search dialog finds the sections in the browser (src/ask/search.ts) and sends their ids;
 * this writes the answer from those sections only, with a free model on OpenRouter.
 *
 * Free only, always: every model id must be free (":free", or the router that only picks free
 * models), each request also caps the price at zero, and the OpenRouter account holds no credit.
 * When the free models are rate-limited, over the daily cap or down, Ask turns itself off until
 * the time OpenRouter gives (status says unavailable, so the dialog hides Ask); search keeps
 * working. Nothing probes OpenRouter: the first question after that time is the check.
 */

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };
type Env = {
  ASSETS: { fetch(request: Request | string): Promise<Response> };
  ASK_LIMIT?: RateLimit;
  OPENROUTER_API_KEY?: string;
  /** Comma-separated, tried in order; see FREE. */
  ASK_MODELS?: string;
};

const DEFAULT_MODELS = "google/gemma-4-26b-a4b-it:free,nvidia/nemotron-3.5-lightning:free,openrouter/free";
const FREE = (id: string) => id.endsWith(":free") || id === "openrouter/free";
const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";

// --- Whether Ask is on: this isolate's copy, and the data centre's cache, which isolates share.

const STATUS_KEY = "https://docs-ask.internal/down-until";
let downUntil = 0;

const edgeCache = () => (caches as unknown as { default: Cache }).default;

async function isDown(now = Date.now()) {
  if (downUntil > now) return true;
  const hit = await edgeCache().match(STATUS_KEY);
  if (hit) downUntil = Number(await hit.text()) || 0;
  return downUntil > now;
}

async function markDown(untilMs: number, reason: string) {
  downUntil = Math.max(downUntil, untilMs);
  const ttl = Math.max(1, Math.ceil((downUntil - Date.now()) / 1000));
  console.warn(`ask: off until ${new Date(downUntil).toISOString()} (${reason})`);
  await edgeCache().put(STATUS_KEY, new Response(String(downUntil), { headers: { "Cache-Control": `max-age=${ttl}` } }));
}

/** When OpenRouter says to come back, from its headers; otherwise `fallbackMs` from now. */
function retryAt(res: Response, fallbackMs: number) {
  const now = Date.now();
  const reset = Number(res.headers.get("x-ratelimit-reset")); // ms since the epoch
  const after = Number(res.headers.get("retry-after")); // seconds
  const at = reset > now ? reset : after > 0 ? now + after * 1000 : now + fallbackMs;
  return Math.min(at, now + 24 * 3600_000);
}

// --- The guides' sections, read once per isolate from the built index.

// Only the finished array is shared. Workers cancel a request's I/O when its visitor goes
// away, so a fetch one request started could never finish for the others waiting on it
// (as `apps/server/src/inFlight.ts` explains); each request reads it until one has.
let chunks: Chunk[] | undefined;
async function loadChunks(env: Env, url: URL): Promise<Chunk[]> {
  if (chunks) return chunks;
  const r = await env.ASSETS.fetch(new URL("/ask/index.json", url).toString());
  if (!r.ok) throw new Error(`index: HTTP ${r.status}`);
  chunks = ((await r.json()) as AskIndex).chunks;
  return chunks;
}

const SYSTEM = `You are the help assistant on Strata's docs site. Strata is a media server with apps for iPhone, iPad, Mac and Apple TV; people run it at home or use Strata Cloud.

Answer the question using only the guide sections below. If they don't answer it, say you couldn't find that in the docs, and point to the closest guide if there is one. Never make up settings, steps, buttons or features.

Keep it short: two to four sentences, or a short numbered list for steps. Write menu paths in bold like **Settings › Connections**. Link the guides you used with Markdown links to the paths given, like [Connect TMDB, TorBox and OMDb](/library/connections#tmdb). No headings, and don't mention "sections" or "excerpts".`;

function prompt(question: string, sections: Chunk[]) {
  const context = sections
    .map((c) => `<section title="${c.title}${c.heading ? ` › ${c.heading}` : ""}" path="${c.path}${c.anchor ? `#${c.anchor}` : ""}">\n${c.text}\n</section>`)
    .join("\n\n");
  return [
    { role: "system", content: `${SYSTEM}\n\n${context}` },
    { role: "user", content: question },
  ];
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function ask(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const models = (env.ASK_MODELS || DEFAULT_MODELS).split(",").map((m) => m.trim()).filter(Boolean);
  if (!env.OPENROUTER_API_KEY || !models.length || !models.every(FREE)) return json({ error: "Ask isn't set up" }, 503);
  if (await isDown()) return json({ error: "Ask is resting" }, 503);

  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  if (env.ASK_LIMIT && !(await env.ASK_LIMIT.limit({ key: ip })).success) return json({ error: "Too many questions; try again in a minute" }, 429);

  const body = (await req.json().catch(() => null)) as AskRequest | null;
  const question = typeof body?.question === "string" ? body.question.trim().slice(0, MAX_QUESTION) : "";
  const ids = Array.isArray(body?.ids) ? body.ids.filter((i): i is number => Number.isInteger(i)).slice(0, MAX_SECTIONS) : [];
  if (!question || !ids.length) return json({ error: "Ask needs a question and the sections to answer from" }, 400);
  const all = await loadChunks(env, new URL(req.url));
  const sections = ids.map((i) => all[i]).filter((c): c is Chunk => !!c);
  if (!sections.length) return json({ error: "Unknown sections" }, 400);

  let upstream: Response;
  try {
    upstream = await fetch(OPENROUTER, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": new URL(req.url).origin,
        "X-Title": "Strata Docs",
      },
      body: JSON.stringify({
        model: models[0],
        models,
        messages: prompt(question, sections),
        stream: true,
        max_tokens: 450,
        temperature: 0.2,
        reasoning: { effort: "low", exclude: true },
        // Never a paid route, whatever a model id says.
        provider: { max_price: { prompt: 0, completion: 0 }, sort: "latency" },
      }),
    });
  } catch (e) {
    ctx.waitUntil(markDown(Date.now() + 2 * 60_000, `network: ${e}`));
    return json({ error: "Ask is resting" }, 503);
  }

  if (!upstream.ok || !upstream.body) {
    const s = upstream.status;
    // 429: rate limit or the daily cap (its reset says when). 402: the account would need
    // credit. 5xx or no free model up: try again shortly.
    const until = s === 429 ? retryAt(upstream, 10 * 60_000) : s === 402 ? Date.now() + 3600_000 : retryAt(upstream, 2 * 60_000);
    const detail = await upstream.text().catch(() => "");
    if (s === 429 || s === 402 || s >= 500 || s === 404) ctx.waitUntil(markDown(until, `HTTP ${s} ${detail.slice(0, 200)}`));
    else console.error(`ask: OpenRouter HTTP ${s} ${detail.slice(0, 300)}`);
    return json({ error: "Ask is resting" }, 503);
  }

  // OpenRouter's server-sent events → the answer's text, as it arrives.
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let wrote = false;
  const out = upstream.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
          type Event = { error?: { code?: number; message?: string }; choices?: { delta?: { content?: string } }[] };
          let event: Event;
          try {
            event = JSON.parse(line.slice(6)) as Event;
          } catch {
            continue;
          }
          if (event.error) {
            ctx.waitUntil(markDown(Date.now() + (event.error.code === 429 ? 10 : 2) * 60_000, `stream: ${event.error.message}`));
            if (!wrote) controller.enqueue(encoder.encode("Ask is resting right now. The search results below still work."));
            continue;
          }
          const text = event.choices?.[0]?.delta?.content;
          if (text) {
            wrote = true;
            controller.enqueue(encoder.encode(text));
          }
        }
      },
    }),
  );
  return new Response(out, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/api/ask/status" && req.method === "GET") {
      const ready = !!env.OPENROUTER_API_KEY && (env.ASK_MODELS || DEFAULT_MODELS).split(",").every((m) => FREE(m.trim()));
      return Response.json({ available: ready && !(await isDown()) }, { headers: { "Cache-Control": "public, max-age=30" } });
    }
    if (url.pathname === "/api/ask" && req.method === "POST") {
      // Only the docs site itself asks (no other site can spend the free requests).
      const origin = req.headers.get("origin");
      if (origin && origin !== url.origin) return json({ error: "Not allowed" }, 403);
      return ask(req, env, ctx);
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(req);
  },
};

type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };
