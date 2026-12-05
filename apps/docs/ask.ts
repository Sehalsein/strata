import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import type { Article } from "./src/articles";
import { articleMarkdown } from "./src/markdown";
import { decodeModel, embed, encodeModel, type Model } from "./src/ask/embed";
import type { AskIndex, Chunk } from "./src/ask/types";

/**
 * Ask's files, made at build: /ask/model.bin (the embedding model, see src/ask/embed.ts) and
 * /ask/index.json (every guide split at its sections, each with its vector). The search dialog
 * loads both and ranks sections in the browser; the Worker (worker.ts) reads the index to give
 * the AI model the sections the dialog picked.
 */

type Sections = { name: string; blurb: string; articles: Omit<Article, "section">[] }[];

// potion-base-8M (MIT, https://huggingface.co/minishlab/potion-base-8M), pinned to a revision
// and checked against these hashes, so every build ships the same vectors.
const REPO = "minishlab/potion-base-8M";
const REVISION = "bf8b056651a2c21b8d2565580b8569da283cab23";
const FILES = {
  "tokenizer.json": "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50",
  "model.safetensors": "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2",
} as const;
const CACHE = join(import.meta.dirname, "../../node_modules/.cache/strata-docs", `potion-base-8M-${REVISION.slice(0, 12)}`);

/** A section longer than this is split again at its sub-headings. */
const MAX_CHARS = 2400;

async function download(name: keyof typeof FILES): Promise<Buffer> {
  const path = join(CACHE, name);
  const cached = await readFile(path).catch(() => null);
  const ok = (b: Buffer) => createHash("sha256").update(b).digest("hex") === FILES[name];
  if (cached && ok(cached)) return cached;
  const res = await fetch(`https://huggingface.co/${REPO}/resolve/${REVISION}/${name}`);
  if (!res.ok) throw new Error(`Downloading ${REPO}/${name}: HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  if (!ok(body)) throw new Error(`${REPO}/${name} doesn't match its pinned hash`);
  await mkdir(CACHE, { recursive: true });
  await writeFile(path, body);
  return body;
}

/** The model as Ask ships it: the vocabulary and an int8 vector per token. */
export async function modelFile(): Promise<Uint8Array> {
  const cached = await readFile(join(CACHE, "model.bin")).catch(() => null);
  if (cached) return cached;
  const tokenizer = JSON.parse((await download("tokenizer.json")).toString("utf8"));
  if (tokenizer.model?.type !== "WordPiece") throw new Error("potion's tokenizer isn't WordPiece any more");
  const vocab = tokenizer.model.vocab as Record<string, number>;
  const tokens: string[] = [];
  for (const [token, id] of Object.entries(vocab)) tokens[id] = token;

  // safetensors: an 8-byte header length, a JSON header, then the raw tensors.
  const st = await download("model.safetensors");
  const headerLength = Number(st.readBigUInt64LE(0));
  const header = JSON.parse(st.subarray(8, 8 + headerLength).toString("utf8"));
  const tensor = header.embeddings as { dtype: string; shape: [number, number]; data_offsets: [number, number] };
  if (tensor?.dtype !== "F32" || tensor.shape[0] !== tokens.length) throw new Error("Unexpected potion tensor layout");
  const start = 8 + headerLength + tensor.data_offsets[0];
  const data = new Float32Array(st.buffer.slice(st.byteOffset + start, st.byteOffset + start + tensor.shape[0] * tensor.shape[1] * 4));
  const file = encodeModel(tokens, tensor.shape[1], data);
  await writeFile(join(CACHE, "model.bin"), file);
  return file;
}

/** One guide's sections: the intro, then one per h2 (a long one split again at its h3s). */
function articleChunks(article: Omit<Article, "section">): Omit<Chunk, "id">[] {
  const html = renderToStaticMarkup(createElement("article", null, createElement(article.body)));
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const root = document.querySelector("article")!;

  // The article's top-level blocks, each under the h2 before it. A kit component that wraps
  // headings is looked inside.
  const flatten = (el: Element): Element[] => (el.tagName !== "H2" && el.querySelector("h2") ? [...el.children].flatMap(flatten) : [el]);
  const groups: { heading: string; anchor: string; wrapper: Element }[] = [{ heading: "", anchor: "", wrapper: document.createElement("article") }];
  for (const el of [...root.children].flatMap(flatten)) {
    if (el.tagName === "H2") groups.push({ heading: headingText(el), anchor: el.id, wrapper: document.createElement("article") });
    else groups.at(-1)!.wrapper.appendChild(el);
  }

  const chunks: Omit<Chunk, "id">[] = [];
  for (const g of groups) {
    let text = articleMarkdown(g.wrapper, { site: "", path: article.path })
      .replace(/\n*Source: .*\n$/, "")
      .trim();
    if (!g.heading) text = [article.summary, text].filter(Boolean).join("\n\n");
    if (!text) continue;
    const parts = text.length > MAX_CHARS ? text.split(/\n(?=### )/) : [text];
    for (const part of parts) {
      const sub = part.match(/^### (.+)\n/)?.[1];
      chunks.push({
        path: article.path,
        anchor: g.anchor,
        title: article.title,
        heading: [g.heading, sub].filter(Boolean).join(" › "),
        text: sub ? part.replace(/^### .+\n+/, "") : part,
      });
    }
  }
  return chunks;
}

function headingText(el: Element) {
  return (el.textContent ?? "").replace(/#$/, "").trim();
}

/** What a section's vector is made from: where it sits, plus what it says. */
function embedText(c: Omit<Chunk, "id">, article: Omit<Article, "section">) {
  const body = c.text.replace(/\]\([^)]*\)/g, "]").replace(/[*`|#>]/g, " ");
  return `${c.title}. ${c.heading}. ${article.keywords ?? ""}. ${body}`;
}

function toBase64(v: Int8Array) {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
}

export async function askIndex(sections: Sections, model?: Model): Promise<AskIndex> {
  model ??= decodeModel((await modelFile()).slice().buffer);
  const chunks: Chunk[] = [];
  const parts: Int8Array[] = [];
  for (const s of sections) {
    for (const article of s.articles) {
      for (const c of articleChunks(article)) {
        const v = embed(model, embedText(c, article));
        if (!v) continue;
        chunks.push({ id: chunks.length, ...c });
        parts.push(Int8Array.from(v, (x) => Math.round(x * 127)));
      }
    }
  }
  const all = new Int8Array(chunks.length * model.dims);
  parts.forEach((p, i) => all.set(p, i * model.dims));
  return { dims: model.dims, chunks, vectors: toBase64(all) };
}

/** Both files, keyed by path under the site root. */
export async function askFiles(sections: Sections): Promise<Record<string, string | Uint8Array>> {
  const bin = await modelFile();
  const index = await askIndex(sections, decodeModel(bin.slice().buffer));
  return { "ask/model.bin": bin, "ask/index.json": JSON.stringify(index) };
}
