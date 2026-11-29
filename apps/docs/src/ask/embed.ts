/**
 * Text to vectors with a static embedding model (Model2Vec's potion-base-8M): each token has
 * a fixed vector, and a text's vector is the normalized mean of its tokens'. No neural network
 * runs, so a question embeds in well under a millisecond, in the browser or at build, with the
 * same code: the build embeds the guides, the search dialog embeds what you type.
 *
 * The model ships as one file (see build.ts): the vocabulary, then each token's vector as
 * int8 with a scale per row.
 */

export type Model = { dims: number; vocab: Map<string, number>; scales: Float32Array; rows: Int8Array; unk: number };

const MAGIC = 0x314e5450; // "PTN1"

export function encodeModel(tokens: string[], dims: number, embeddings: Float32Array): Uint8Array {
  const vocab = new TextEncoder().encode(tokens.join("\n"));
  const pad = (4 - (vocab.length % 4)) % 4;
  const head = 16;
  const out = new Uint8Array(head + vocab.length + pad + tokens.length * 4 + tokens.length * dims);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, dims, true);
  view.setUint32(8, tokens.length, true);
  view.setUint32(12, vocab.length, true);
  out.set(vocab, head);
  const scales = new Float32Array(out.buffer, head + vocab.length + pad, tokens.length);
  const rows = new Int8Array(out.buffer, head + vocab.length + pad + tokens.length * 4);
  for (let t = 0; t < tokens.length; t++) {
    let max = 0;
    for (let d = 0; d < dims; d++) max = Math.max(max, Math.abs(embeddings[t * dims + d]!));
    const scale = max / 127 || 1;
    scales[t] = scale;
    for (let d = 0; d < dims; d++) rows[t * dims + d] = Math.round(embeddings[t * dims + d]! / scale);
  }
  return out;
}

export function decodeModel(buffer: ArrayBuffer): Model {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== MAGIC) throw new Error("Not a search model file");
  const dims = view.getUint32(4, true);
  const count = view.getUint32(8, true);
  const vocabBytes = view.getUint32(12, true);
  const tokens = new TextDecoder().decode(new Uint8Array(buffer, 16, vocabBytes)).split("\n");
  const offset = 16 + vocabBytes + ((4 - (vocabBytes % 4)) % 4);
  const vocab = new Map(tokens.map((t, i) => [t, i]));
  return {
    dims,
    vocab,
    scales: new Float32Array(buffer, offset, count),
    rows: new Int8Array(buffer, offset + count * 4, count * dims),
    unk: vocab.get("[UNK]") ?? -1,
  };
}

// BERT's tokenizer, as potion's tokenizer.json describes it: BertNormalizer (clean text, space
// around CJK characters, lowercase, strip accents), BertPreTokenizer (split on whitespace and
// punctuation), then greedy longest-match WordPiece with "##" continuations.

const CJK = /[一-鿿㐀-䶿\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B820}-\u{2CEAF}豈-﫿\u{2F800}-\u{2FA1F}]/gu;
const PUNCT = /[!-/:-@[-`{-~]|\p{P}/u;

function normalize(text: string): string {
  return text
    .replace(/[\u0000�]|[\p{Cc}\p{Cf}]/gu, (c) => (/\s/.test(c) ? " " : ""))
    .replace(/\s/g, " ")
    .replace(CJK, (c) => ` ${c} `)
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "");
}

function preTokenize(text: string): string[] {
  const words: string[] = [];
  for (const chunk of text.split(" ")) {
    let word = "";
    for (const ch of chunk) {
      if (PUNCT.test(ch)) {
        if (word) words.push(word);
        words.push(ch);
        word = "";
      } else word += ch;
    }
    if (word) words.push(word);
  }
  return words;
}

export function tokenize(model: Model, text: string): number[] {
  const ids: number[] = [];
  for (const word of preTokenize(normalize(text))) {
    const chars = [...word];
    if (chars.length > 100) continue; // [UNK], which the model drops
    const pieces: number[] = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let found = -1;
      while (end > start) {
        const piece = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
        const id = model.vocab.get(piece);
        if (id !== undefined) {
          found = id;
          break;
        }
        end--;
      }
      if (found < 0) {
        pieces.length = 0; // the whole word is [UNK]
        break;
      }
      pieces.push(found);
      start = end;
    }
    for (const id of pieces) if (id !== model.unk) ids.push(id);
  }
  return ids;
}

/** The unit vector for `text`, or null when none of its tokens are known. */
export function embed(model: Model, text: string): Float32Array | null {
  const ids = tokenize(model, text).slice(0, 512);
  if (!ids.length) return null;
  const v = new Float32Array(model.dims);
  for (const id of ids) {
    const scale = model.scales[id]!;
    const base = id * model.dims;
    for (let d = 0; d < model.dims; d++) v[d]! += model.rows[base + d]! * scale;
  }
  let norm = 0;
  for (let d = 0; d < model.dims; d++) norm += v[d]! * v[d]!;
  norm = Math.sqrt(norm) || 1;
  for (let d = 0; d < model.dims; d++) v[d]! /= norm;
  return v;
}
