import { decodeModel, embed, type Model } from "./embed";
import type { AskIndex, Chunk } from "./types";

/**
 * Search by meaning, in the browser: the question's vector against every section's. Loading
 * is the only wait (the model and the index, once, then the browser's cache); a search itself
 * takes about a millisecond.
 */

export type Hit = { chunk: Chunk; score: number };
export type Searcher = { search: (query: string, limit?: number) => Hit[] };

const STOP = new Set("a an and are can do does for from how i in is it my of on or the to what when where which why with you your".split(" "));

/**
 * How people ask, in the words the guides use. A static model sees "log in" as mostly "log",
 * which is nearer the guides' "logs" than their "sign in".
 */
const PHRASES: [RegExp, string][] = [
  [/\blog\s*-?\s*in(s)?\b|\blogin(s)?\b/gi, "sign in"],
  [/\blog\s*-?\s*(out|off)\b|\blogout\b/gi, "sign out"],
  [/\bsign\s*-?\s*up\b|\bregister\b/gi, "sign up create account"],
  [/\bpwd\b|\bpass\s?word\b/gi, "password"],
];

export function rephrase(query: string) {
  return PHRASES.reduce((q, [re, to]) => q.replace(re, to), query);
}

let loading: Promise<Searcher> | undefined;

/** Starts loading (once) and resolves when search is ready. */
export function loadSearch(): Promise<Searcher> {
  loading ??= Promise.all([
    fetch("/ask/model.bin").then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`model: HTTP ${r.status}`)))),
    fetch("/ask/index.json").then((r) => (r.ok ? (r.json() as Promise<AskIndex>) : Promise.reject(new Error(`index: HTTP ${r.status}`)))),
  ]).then(([bin, index]) => searcher(decodeModel(bin), index));
  loading.catch(() => (loading = undefined)); // try again next time
  return loading;
}

function words(text: string) {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1 && !STOP.has(w));
}

export function searcher(model: Model, index: AskIndex): Searcher {
  const raw = Uint8Array.from(atob(index.vectors), (c) => c.charCodeAt(0));
  const vectors = new Int8Array(raw.buffer);
  const { dims, chunks } = index;
  const titles = chunks.map((c) => new Set(words(`${c.title} ${c.heading}`)));
  const bodies = chunks.map((c) => new Set(words(c.text)));

  return {
    search(asked, limit = 8) {
      const query = rephrase(asked);
      const q = embed(model, query);
      const terms = words(query);
      if (!q && !terms.length) return [];
      const hits: Hit[] = chunks.map((chunk, i) => {
        let score = 0;
        if (q) {
          let dot = 0;
          for (let d = 0; d < dims; d++) dot += q[d]! * vectors[i * dims + d]!;
          score = dot / 127;
        }
        // Exact words still count: names (TorBox, AIOStreams) and settings people type as seen.
        for (const t of terms) {
          if (titles[i]!.has(t)) score += 0.12;
          else if (bodies[i]!.has(t)) score += 0.04;
        }
        return { chunk, score };
      });
      return hits.sort((a, b) => b.score - a.score).slice(0, limit);
    },
  };
}
