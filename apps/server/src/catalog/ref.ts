import type { TitleType } from "./service";
export type { TitleType };

/**
 * A movie or show: its id in the catalogue (a UUID), the only id Strata gives a title.
 * Other sites' ids (TMDB, AniList, IMDb…) are the title's links (`title_links`), used to
 * fetch its details and find releases, never to name it.
 */
export interface TitleRef {
  id: string;
  type: TitleType;
}

/** What plays or keeps progress: a movie, or an episode of a show, numbered as the catalogue numbers it. */
export interface TitleTarget {
  mediaType: "movie" | "episode";
  /** The movie's catalogue id, or the show's for an episode. */
  titleId: string;
  season?: number;
  episode?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `text` is a catalogue id (lowercase, as the server writes them). */
export const isCatalogueId = (text: string): boolean => UUID.test(text);

export const sameRef = (a: TitleRef, b: TitleRef) => a.id === b.id;

/** The title a target belongs to (an episode's show). */
export const targetRef = (t: Pick<TitleTarget, "mediaType" | "titleId">): TitleRef => ({ id: t.titleId, type: t.mediaType === "movie" ? "movie" : "show" });

/** The media type files and progress are kept under for a title type. */
export const mediaTypeOf = (type: TitleType): "movie" | "episode" => (type === "movie" ? "movie" : "episode");

// MARK: - Before catalogue ids

/**
 * Where a title's id came from before the catalogue named titles: TMDB, or AniList for
 * anime TMDB didn't have. Apps from then still send these (and older ones, TMDB ids
 * alone); `legacyRefs.ts` turns them into catalogue ids at the edge, and back for them.
 */
export type TitleSource = "tmdb" | "anilist";

/** A title as apps from before catalogue ids name it. On the wire: "tmdb:show:1399", "anilist:show:154587". */
export interface LegacyRef {
  source: TitleSource;
  type: TitleType;
  id: number;
}

const LEGACY = /^(tmdb|anilist):(movie|show):([1-9]\d{0,9})$/;

export function formatLegacyRef(ref: LegacyRef): string {
  return `${ref.source}:${ref.type}:${ref.id}`;
}

/** The legacy ref in `text`, or null when it isn't one (unknown source, type or id). */
export function parseLegacyRef(text: string): LegacyRef | null {
  const m = LEGACY.exec(text);
  if (!m) return null;
  const id = Number(m[3]);
  if (!Number.isSafeInteger(id) || id > 2_147_483_647) return null;
  return { source: m[1] as TitleSource, type: m[2] as TitleType, id };
}
