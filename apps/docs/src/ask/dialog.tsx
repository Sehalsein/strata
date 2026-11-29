import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, LoaderCircle, Search, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ARTICLES, type Article } from "../articles";
import { navigate } from "../router";
import { loadSearch, type Hit, type Searcher } from "./search";
import { MAX_QUESTION } from "./types";

/**
 * ⌘K: search the guides by meaning as you type (in the browser, src/ask/search.ts), and Ask
 * for a written answer from the sections found (worker.ts). Ask only shows while the Worker
 * says the free models are up.
 */

type Result = { key: string; href: string; label: string; title: string; snippet: string };
type Answer = { question: string; text: string; state: "streaming" | "done" | "failed"; sources: Hit[] };

/** Starts loading search before the dialog opens (on hover, ⌘K, or when the page is idle). */
export function preloadSearch() {
  loadSearch().catch(() => {});
}

let status: { at: number; available: Promise<boolean> } | undefined;
function askAvailable(fresh = false): Promise<boolean> {
  if (!fresh && status && Date.now() - status.at < 60_000) return status.available;
  const available = fetch("/api/ask/status")
    .then((r) => (r.ok ? (r.json() as Promise<{ available?: boolean }>) : { available: false }))
    .then((s) => s.available === true)
    .catch(() => false);
  status = { at: Date.now(), available };
  return available;
}

function plain(markdown: string) {
  return markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`#>|]/g, "")
    .replace(/(^|\s)-{3,}(?=\s|$)/g, " ")
    .replace(/^\s*(\d+\.|-)\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hitResult(h: Hit): Result {
  const c = h.chunk;
  return {
    key: `${c.id}`,
    href: c.anchor ? `${c.path}#${c.anchor}` : c.path,
    label: c.title,
    title: c.heading || c.title,
    snippet: plain(c.text).slice(0, 160),
  };
}

function articleResult(a: Article): Result {
  return { key: a.path, href: a.path, label: a.section, title: a.title, snippet: a.summary };
}

/** Before search has loaded (or if it can't): guide titles, summaries and keywords. */
function titleSearch(q: string): Article[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return ARTICLES;
  return ARTICLES.map((a) => {
    const hay = `${a.title} ${a.summary} ${a.keywords ?? ""} ${a.section}`.toLowerCase();
    const title = a.title.toLowerCase();
    if (!words.every((w) => hay.includes(w))) return null;
    return { a, score: words.reduce((s, w) => s + (title.includes(w) ? 2 : 1), 0) };
  })
    .filter((r): r is { a: Article; score: number } => r !== null)
    .sort((x, y) => y.score - x.score)
    .map((r) => r.a);
}

export function SearchDialog({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [searcher, setSearcher] = useState<Searcher>();
  const [canAsk, setCanAsk] = useState(false);
  const [answer, setAnswer] = useState<Answer>();
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController>(undefined);

  useEffect(() => {
    input.current?.focus();
    loadSearch().then(setSearcher, () => {});
    askAvailable().then(setCanAsk);
    return () => abort.current?.abort();
  }, []);

  const hits = useMemo(() => (searcher && q.trim() ? searcher.search(q, 8) : null), [searcher, q]);
  const results: Result[] = useMemo(() => (hits ? hits.map(hitResult) : titleSearch(q).map(articleResult)), [hits, q]);
  const question = q.trim().slice(0, MAX_QUESTION);
  const offerAsk = canAsk && !!searcher && question.split(/\s+/).length >= 2 && answer?.question !== question;
  const rows = (offerAsk ? 1 : 0) + results.length;

  const go = (href: string) => {
    onClose();
    navigate(href);
  };

  async function ask() {
    if (!searcher) return;
    const sources = searcher.search(question, 5);
    abort.current?.abort();
    const controller = (abort.current = new AbortController());
    setAnswer({ question, text: "", state: "streaming", sources });
    setActive(0);
    const update = (patch: Partial<Answer>) => setAnswer((a) => (a && a.question === question ? { ...a, ...patch } : a));
    try {
      const res = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, ids: sources.map((s) => s.chunk.id) }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        if (res.status === 503) (setCanAsk(false), askAvailable(true));
        const error = (await res.json().catch(() => null)) as { error?: string } | null;
        return update({ state: "failed", text: res.status === 429 ? (error?.error ?? "") : "" });
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += value;
        update({ text });
      }
      update({ state: "done" });
    } catch (e) {
      if (!controller.signal.aborted) update({ state: "failed" });
    }
  }

  const choose = (i: number) => {
    if (offerAsk && i === 0) return void ask();
    const r = results[i - (offerAsk ? 1 : 0)];
    if (r) go(r.href);
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/60 px-4 pt-[12vh] backdrop-blur-sm" onClick={onClose}>
      <div className="glass w-full max-w-xl overflow-hidden rounded-[1.5rem]" style={{ backgroundColor: "rgba(18,20,26,0.85)" }} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 border-b border-white/10 px-5">
          <Search className="size-4 shrink-0 text-white/50" />
          <input
            ref={input}
            value={q}
            maxLength={MAX_QUESTION}
            onChange={(e) => (setQ(e.target.value), setActive(0))}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") (e.preventDefault(), setActive((i) => Math.min(i + 1, rows - 1)));
              if (e.key === "ArrowUp") (e.preventDefault(), setActive((i) => Math.max(i - 1, 0)));
              if (e.key === "Enter") (e.preventDefault(), choose(active));
            }}
            placeholder={canAsk ? "Search or ask: “how do I add TorBox?”" : "Search the guides: TorBox, add-ons, invite…"}
            className="h-14 flex-1 bg-transparent text-white outline-none placeholder:text-white/35"
          />
          <button type="button" onClick={onClose} aria-label="Close" className="text-white/50 hover:text-white">
            <X className="size-4" />
          </button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto p-2">
          {answer && <AnswerCard answer={answer} go={go} />}
          <ul>
            {offerAsk && (
              <li>
                <button
                  type="button"
                  onMouseEnter={() => setActive(0)}
                  onClick={() => void ask()}
                  className={cn("flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left", active === 0 && "bg-white/[0.08]")}
                >
                  <Sparkles className="size-4 shrink-0 text-[#a9b4ff]" />
                  <span className="min-w-0 flex-1 truncate text-white">
                    Ask <span className="text-white/60">“{question}”</span>
                  </span>
                  <kbd className="rounded border border-white/15 px-1.5 font-sans text-[10px] text-white/40">↵</kbd>
                </button>
              </li>
            )}
            {results.length === 0 && <li className="px-4 py-8 text-center text-sm text-white/45">Nothing matches “{q}”.</li>}
            {results.map((r, i) => {
              const row = i + (offerAsk ? 1 : 0);
              return (
                <li key={r.key}>
                  <button
                    type="button"
                    onMouseEnter={() => setActive(row)}
                    onClick={() => go(r.href)}
                    className={cn("flex w-full flex-col items-start gap-0.5 rounded-xl px-4 py-2.5 text-left", row === active && "bg-white/[0.08]")}
                  >
                    <span className="text-[11px] font-medium tracking-wide text-white/40 uppercase">{r.label}</span>
                    <span className="font-medium text-white">{r.title}</span>
                    <span className="line-clamp-1 text-sm text-white/50">{r.snippet}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

function AnswerCard({ answer, go }: { answer: Answer; go: (href: string) => void }) {
  const failed = answer.state === "failed";
  return (
    <div className="glass-thin mx-1 mt-1 mb-3 rounded-2xl px-4 py-3.5">
      <p className="mb-2 flex items-center gap-2 text-[11px] font-medium tracking-wide text-white/45 uppercase">
        {answer.state === "streaming" ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5 text-[#a9b4ff]" />}
        {answer.question}
      </p>
      {failed && !answer.text ? (
        <p className="text-sm leading-6 text-white/60">Ask isn't available right now. The results below are straight from the guides.</p>
      ) : (
        <div className="text-[15px] leading-6 text-white/85">{answer.text ? renderAnswer(answer.text, go) : <span className="text-white/40">Reading the guides…</span>}</div>
      )}
      {answer.state === "done" && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-3">
          {dedupe(answer.sources)
            .slice(0, 3)
            .map((h) => {
              const r = hitResult(h);
              return (
                <button key={r.key} type="button" onClick={() => go(r.href)} className="flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-1 text-xs text-white/70 hover:bg-white/[0.12] hover:text-white">
                  {r.title === r.label ? r.label : `${r.label} › ${r.title}`}
                  <ArrowRight className="size-3" />
                </button>
              );
            })}
          <span className="ml-auto text-[11px] text-white/35">Written from the guides by a free AI model; it can be wrong.</span>
        </div>
      )}
    </div>
  );
}

function dedupe(hits: Hit[]) {
  const seen = new Set<string>();
  return hits.filter((h) => !seen.has(h.chunk.path) && seen.add(h.chunk.path));
}

// The answer's Markdown, the little the prompt allows: paragraphs, lists, **bold**, `code`
// and links (site paths, or http(s)). Built as elements, never as HTML.

function renderAnswer(text: string, go: (href: string) => void): ReactNode {
  const blocks = text.trim().split(/\n{2,}/);
  return blocks.map((block, b) => {
    const lines = block.split("\n").filter((l) => l.trim());
    const list = lines.length > 0 && lines.every((l) => /^\s*(\d+[.)]|[-*•])\s+/.test(l));
    if (list) {
      const ordered = /^\s*\d/.test(lines[0]!);
      const items = lines.map((l, i) => <li key={i}>{inlineMd(l.replace(/^\s*(\d+[.)]|[-*•])\s+/, ""), go)}</li>);
      return ordered ? (
        <ol key={b} className="my-2 list-decimal space-y-1 pl-5">
          {items}
        </ol>
      ) : (
        <ul key={b} className="my-2 list-disc space-y-1 pl-5">
          {items}
        </ul>
      );
    }
    return (
      <p key={b} className="my-2 first:mt-0 last:mb-0">
        {inlineMd(lines.join(" "), go)}
      </p>
    );
  });
}

function inlineMd(text: string, go: (href: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = out.length;
    if (m[1]) out.push(<strong key={key} className="font-semibold text-white">{m[1]}</strong>);
    else if (m[2]) out.push(<code key={key} className="rounded bg-white/10 px-1 py-0.5 text-[13px]">{m[2]}</code>);
    else {
      const [label, href] = [m[3]!, m[4]!];
      if (href.startsWith("/") && !href.startsWith("//"))
        out.push(
          <a key={key} href={href} onClick={(e) => (e.preventDefault(), go(href))} className="text-[#a9b4ff] underline decoration-white/20 underline-offset-2 hover:decoration-[#a9b4ff]">
            {label}
          </a>,
        );
      else if (/^https?:\/\//.test(href))
        out.push(
          <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="text-[#a9b4ff] underline decoration-white/20 underline-offset-2">
            {label}
          </a>,
        );
      else out.push(label);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
