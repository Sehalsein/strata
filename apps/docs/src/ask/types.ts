/** A section of a guide, as Ask searches it and the AI model reads it. */
export type Chunk = {
  id: number;
  /** The guide's path, and the section's anchor on it ("" for the intro). */
  path: string;
  anchor: string;
  title: string;
  /** The section's heading ("" for the intro); "Section › Sub-heading" when split further. */
  heading: string;
  /** The section as Markdown; links to other guides are site paths (/library/connections#tmdb). */
  text: string;
};

/** /ask/index.json: every section, and its unit vector (int8, ×127) in `vectors`, base64. */
export type AskIndex = { dims: number; chunks: Chunk[]; vectors: string };

/** POST /api/ask's body: the question, and the sections the search picked for it. */
export type AskRequest = { question: string; ids: number[] };

export const MAX_QUESTION = 300;
export const MAX_SECTIONS = 6;
