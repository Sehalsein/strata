import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { formatLegacyRef, isCatalogueId, parseLegacyRef, type LegacyRef, type TitleRef, type TitleTarget } from "../catalog/ref";
import type { TitleType } from "../catalog/service";
import { CatalogueError } from "../catalog/store/errors";
import type { CatalogueTmdb } from "../catalog/store/reader";
import { TmdbError } from "../catalog/tmdb";
import type { Household } from "../household";
import type { Env } from "./context";

/**
 * Titles on the wire. Strata names a title by its catalogue id alone; apps say which way
 * they read titles with this header:
 *
 * - `2`: by catalogue id (`ref` is the id).
 * - `1`: by ref, "tmdb:show:1399" or "anilist:show:154587" (apps from before catalogue ids).
 *   They see only titles TMDB or AniList has, an anime show by its first season's AniList id.
 * - none: by TMDB id (`tmdbId`), the oldest apps: only titles TMDB has.
 *
 * Requests may name a title any of those ways; answers are rewritten here for apps that
 * don't send `2`, so nothing else in the server knows about the old ways.
 */
export const REFS_HEADER = "X-Strata-Refs";

export type RefsVersion = 0 | 1 | 2;

export function refsVersion(c: Context): RefsVersion {
  const v = c.req.header(REFS_HEADER);
  return v === "2" ? 2 : v === "1" ? 1 : 0;
}

const notListed = () => new HTTPException(404, { message: "That title isn't in the catalogue." });

/** TMDB or AniList said it hasn't the title: a 404, as for an unknown catalogue id. */
async function placed<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if ((err instanceof TmdbError || err instanceof CatalogueError) && err.status === 404) throw notListed();
    throw err;
  }
}

/** A title as an app names it: its catalogue id, or a legacy ref (with the ref, to read its seasons by). */
export async function titleOf(h: Household, text: string, tmdb: CatalogueTmdb = h.tmdb): Promise<{ ref: TitleRef; legacy?: LegacyRef }> {
  if (isCatalogueId(text)) {
    const ref = await h.ids.ref(text);
    if (!ref) throw notListed();
    return { ref };
  }
  const legacy = parseLegacyRef(text);
  if (!legacy) throw new HTTPException(400, { message: "Invalid title ref" });
  return { ref: await legacyTitle(h, legacy, tmdb), legacy };
}

/** A TMDB title, as the oldest apps name it. */
export function tmdbTitle(h: Household, type: TitleType, tmdbId: number): Promise<TitleRef> {
  return legacyTitle(h, { source: "tmdb", type, id: tmdbId });
}

async function legacyTitle(h: Household, legacy: LegacyRef, tmdb: CatalogueTmdb = h.tmdb): Promise<TitleRef> {
  const titleId = await placed(legacy.source === "tmdb" ? h.ids.tmdb(tmdb, legacy.type, legacy.id) : h.ids.anilist(tmdb, legacy.id).then((p) => p.titleId));
  return (await h.ids.ref(titleId)) ?? { id: titleId, type: legacy.type };
}

/**
 * A movie or episode as an app names it. Apps from before catalogue ids saw an anime that
 * only AniList has as a show whose seasons are its AniList entries, each numbered from 1:
 * the entry for that season is placed, and its episode numbered as the catalogue numbers it.
 */
export async function targetOf(h: Household, title: { ref: TitleRef; legacy?: LegacyRef }, season?: number, episode?: number, tmdb: CatalogueTmdb = h.tmdb): Promise<TitleTarget> {
  const mediaType = title.ref.type === "movie" ? "movie" : "episode";
  if (mediaType === "movie") return { mediaType, titleId: title.ref.id };
  if (season === undefined || episode === undefined) throw new HTTPException(400, { message: "season and episode are required for episodes" });
  if (title.legacy?.source !== "anilist") return { mediaType, titleId: title.ref.id, season, episode };
  const at = await anilistSeason(h, title.legacy.id, season, tmdb);
  const numbered = await h.ids.placeEpisode(at, episode);
  return { mediaType, titleId: at.titleId, ...numbered };
}

/** A season of a legacy AniList show, as the catalogue numbers it. */
export async function legacySeason(h: Household, title: { ref: TitleRef; legacy?: LegacyRef }, season: number): Promise<{ ref: TitleRef; season: number }> {
  if (title.legacy?.source !== "anilist") return { ref: title.ref, season };
  const at = await anilistSeason(h, title.legacy.id, season);
  return { ref: { ...title.ref, id: at.titleId }, season: at.season ?? season };
}

/** The AniList entry for an old app's season `season` of the show `anilistId` is (any of its seasons' ids), placed. */
async function anilistSeason(h: Household, anilistId: number, season: number, tmdb: CatalogueTmdb = h.tmdb) {
  const anime = await h.animeIds();
  const entry = anime.seasonEntry(anime.showOf(anilistId).id, season) ?? (season === 1 ? anilistId : undefined);
  if (entry === undefined) throw new HTTPException(404, { message: "That season isn't in the catalogue." });
  return placed(h.ids.anilist(tmdb, entry));
}

/**
 * Answers as apps that don't read catalogue ids read them (see REFS_HEADER): every object
 * whose `ref` is a catalogue id gets the title's legacy ref and, where TMDB has it, its
 * `tmdbId`. In a list, a title the app couldn't name is left out, and a row left empty
 * by that goes too.
 */
export function legacyAnswers(): MiddlewareHandler<Env> {
  return async (c, next) => {
    await next();
    c.header("Vary", REFS_HEADER, { append: true });
    const version = refsVersion(c);
    if (version === 2 || !c.res.headers.get("Content-Type")?.includes("application/json")) return;
    const body = (await c.res.clone().json()) as unknown;
    const ids = new Set<string>();
    collectRefs(body, ids);
    if (!ids.size) return;
    const names = await legacyNames(c.var.household, [...ids], version);
    const rewritten = rewrite(body, names, version);
    const headers = new Headers(c.res.headers);
    headers.delete("Content-Length");
    c.res = new Response(JSON.stringify(rewritten === DROP ? body : rewritten), { status: c.res.status, headers });
  };
}

interface LegacyName {
  ref: string;
  tmdbId?: number;
}

/** What each title is to an app from before catalogue ids; ones it has no name for are left out. */
async function legacyNames(h: Household, ids: string[], version: RefsVersion): Promise<Map<string, LegacyName>> {
  const links = await h.ids.links(ids);
  const withoutTmdb = [...links].filter(([, l]) => !l.tmdb).map(([id]) => id);
  const anilist = version === 1 ? await h.ids.firstEntries(withoutTmdb, "anilist") : new Map<string, number>();
  const out = new Map<string, LegacyName>();
  for (const [id, l] of links) {
    if (l.tmdb) out.set(id, { ref: formatLegacyRef({ source: "tmdb", type: l.type, id: l.tmdb }), tmdbId: l.tmdb });
    else if (anilist.has(id)) out.set(id, { ref: formatLegacyRef({ source: "anilist", type: l.type, id: anilist.get(id)! }) });
  }
  return out;
}

function collectRefs(node: unknown, into: Set<string>) {
  if (Array.isArray(node)) {
    for (const x of node) collectRefs(x, into);
  } else if (node && typeof node === "object") {
    const ref = (node as { ref?: unknown }).ref;
    if (typeof ref === "string" && isCatalogueId(ref)) into.add(ref);
    for (const v of Object.values(node)) if (v && typeof v === "object") collectRefs(v, into);
  }
}

const DROP = Symbol("drop");

/** `inList`: the node is an item of a list, which can leave it out (a title, or a row of them). */
function rewrite(node: unknown, names: Map<string, LegacyName>, version: RefsVersion, inList = false): unknown {
  if (Array.isArray(node)) return node.map((x) => rewrite(x, names, version, true)).filter((x) => x !== DROP);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    const r = v && typeof v === "object" ? rewrite(v, names, version) : v;
    out[k] = r === DROP ? null : r;
  }
  // A row whose every title was left out (an answer that is itself a list, `{ items }`, stays, empty).
  const items = (node as { items?: unknown }).items;
  if (inList && Array.isArray(items) && items.length && Array.isArray(out.items) && !out.items.length) return DROP;
  if (typeof out.ref === "string" && isCatalogueId(out.ref)) {
    const name = names.get(out.ref);
    if (!name) return DROP;
    out.ref = name.ref;
    if (name.tmdbId !== undefined) out.tmdbId = name.tmdbId;
  }
  return out;
}
