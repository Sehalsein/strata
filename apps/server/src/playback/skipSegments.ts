import { logger } from "../log";
import { globalFetch } from "../net";
import type { ApiCache } from "../catalog/apiCache";
import type { CatalogueIds } from "../catalog/store/ids";
import type { TitleTarget } from "../catalog/ref";
import type { IntroDb, IntroDbQuery, SkipKind } from "./introDb";

const log = logger("skip-segments");

const ANISKIP = "https://api.aniskip.com/v2/skip-times";
const FETCH_TIMEOUT_MS = 4_000;
const DAY = 24 * 3_600_000;
/** Timestamps are crowd-sourced: found ones are kept a week, "none yet" a day (someone may add them). */
const FOUND_TTL_MS = 7 * DAY;
const MISSING_TTL_MS = DAY;
const FAILURE_BACKOFF_MS = 10 * 60_000;
/** AniSkip's times are for a release of this length: one further from the file's is another cut. */
const ANISKIP_LENGTH_TOLERANCE_S = 10;
/** A segment that ends this far past the file's end was timed on another cut of it. */
const OVERRUN_TOLERANCE_MS = 30_000;

/**
 * A part of an episode or film the apps offer to skip, or start Up Next at, in media time.
 * - intro: the opening titles (an anime's OP)
 * - recap: "previously on"
 * - credits: closing credits (an anime's ED). Anything after them that isn't a preview,
 *   a post-credits scene, is the apps' to keep: they skip to it, never past it.
 * - preview: the next episode's preview, after the credits
 */
export type { SkipKind };
export interface SkipSegment {
  kind: SkipKind;
  startMs: number;
  endMs: number;
}

/** A segment as a source gives it: an open end runs to the end of the file. */
type RawSegment = { kind: SkipKind; startMs: number; endMs: number | null };

interface AniSkipAnswer {
  found: boolean;
  results?: { interval: { startTime: number; endTime: number }; skipType: string; episodeLength: number }[];
}

class NotFound extends Error {}

/**
 * Where a title's intro, recap, credits and preview are, from two community databases:
 * TheIntroDB (films and TV, kept in the catalogue's tables: see IntroDb) and, for anime,
 * AniSkip (by MyAnimeList id, for a release of the file's length, cached for every
 * household under `skip:` keys). Neither needs a key. A lookup that fails or finds nothing
 * is an empty list, never an error: skipping is a nicety, and playback never waits on it
 * for long.
 */
export class SkipSegments {
  constructor(
    private readonly cache: ApiCache,
    /** A title's ids on other sites (none: TheIntroDB and AniSkip aren't asked). */
    private readonly ids?: Pick<CatalogueIds, "links" | "episodeOn" | "onTmdb" | "episodeAt">,
    private readonly fetchImpl: typeof fetch = globalFetch,
    /** TheIntroDB, with its answers kept (none: it isn't asked). */
    private readonly introDb?: IntroDb,
  ) {}

  async find(target: TitleTarget, durationMs: number): Promise<SkipSegment[]> {
    if (!(durationMs > 0) || !this.ids) return [];
    const [mal, fromIntroDb] = await Promise.all([this.malTarget(target).catch(() => null), this.fromIntroDb(target, durationMs).catch(() => [])]);
    const fromAniSkip = mal ? await this.aniSkip(mal.malId, mal.episode, durationMs) : [];
    // AniSkip's are timed on a release of this length, so they win for what they have.
    return mergeSources([fitToFile(fromAniSkip, durationMs), fitToFile(fromIntroDb, durationMs)]);
  }

  /**
   * TheIntroDB's times: a film by its TMDB id (else TVDB's, else IMDb's); an episode by its
   * show's TMDB id, numbered as TMDB numbers it (an anime's release seasons may not be TMDB's).
   */
  private async fromIntroDb(target: TitleTarget, durationMs: number): Promise<RawSegment[]> {
    if (!this.introDb) return [];
    const links = (await this.ids!.links([target.titleId])).get(target.titleId);
    if (!links) return [];
    let query: IntroDbQuery;
    let episodeId: string | null = null;
    if (target.mediaType === "movie") {
      if (links.tmdb) query = { tmdbId: links.tmdb };
      else if (links.tvdb) query = { tvdbId: links.tvdb };
      else if (links.imdb) query = { imdbId: links.imdb };
      else return [];
    } else {
      if (!links.tmdb || target.season === undefined || target.episode === undefined) return [];
      const [onTmdb, id] = await Promise.all([this.ids!.onTmdb(target.titleId, target.season, target.episode), this.ids!.episodeAt(target.titleId, target.season, target.episode)]);
      query = { tmdbId: links.tmdb, ...onTmdb };
      episodeId = id;
    }
    const segments = await this.introDb.segments({ titleId: target.titleId, episodeId, kind: target.mediaType }, query, durationMs);
    return segments.map((s) => ({ kind: s.kind, startMs: s.startMs ?? 0, endMs: s.endMs }));
  }

  /** The MyAnimeList entry and its own episode number, for anime (AniSkip). */
  private async malTarget(target: TitleTarget): Promise<{ malId: number; episode: number } | null> {
    if (target.mediaType === "movie") {
      const malId = (await this.ids!.links([target.titleId])).get(target.titleId)?.mal;
      return malId ? { malId, episode: 1 } : null;
    }
    if (target.season === undefined || target.episode === undefined) return null;
    const at = await this.ids!.episodeOn(target.titleId, "mal", target.season, target.episode);
    return at && { malId: at.id, episode: at.episode };
  }

  private async aniSkip(malId: number, episode: number, durationMs: number): Promise<RawSegment[]> {
    const seconds = Math.round(durationMs / 1000);
    // "mixed-op" and "mixed-ed" play over the story: never skipped, so never asked for.
    const query = `types[]=op&types[]=ed&types[]=recap&episodeLength=${seconds}`;
    const answer = await this.cached<AniSkipAnswer>(`skip:aniskip:${malId}:${episode}:${seconds}`, async () => {
      const res = await this.fetchImpl(`${ANISKIP}/${malId}/${episode}?${query}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: "application/json" } });
      if (res.status === 404) throw new NotFound();
      if (!res.ok) throw new Error(`AniSkip ${res.status}`);
      return (await res.json()) as AniSkipAnswer;
    });
    const kindOf: Record<string, SkipKind> = { op: "intro", ed: "credits", recap: "recap" };
    return (answer?.results ?? [])
      .filter((r) => kindOf[r.skipType] && (!(r.episodeLength > 0) || Math.abs(r.episodeLength - durationMs / 1000) <= ANISKIP_LENGTH_TOLERANCE_S))
      .map((r) => ({ kind: kindOf[r.skipType]!, startMs: Math.round(r.interval.startTime * 1000), endMs: Math.round(r.interval.endTime * 1000) }));
  }

  /** The cached answer, or null when there's none (not found, or the service is down). */
  private async cached<T>(key: string, fetch: () => Promise<T>): Promise<T | null> {
    try {
      return await this.cache.get<T>(key, { ttl: FOUND_TTL_MS, missingTtl: MISSING_TTL_MS, missing: (err) => err instanceof NotFound, backoff: FAILURE_BACKOFF_MS }, fetch);
    } catch (err) {
      if (!(err instanceof NotFound) && !/not found/i.test(String(err))) log.debug(`${key} failed`, err);
      return null;
    }
  }
}

/**
 * One source's segments on this file: open ends closed at its end, empty or impossible ones
 * dropped. A source with a segment well past the file's end was timed on another cut (an
 * extended one, say), so none of its times can be trusted here.
 */
export function fitToFile(segments: RawSegment[], durationMs: number): SkipSegment[] {
  if (segments.some((s) => s.startMs >= durationMs || (s.endMs !== null && s.endMs > durationMs + OVERRUN_TOLERANCE_MS))) return [];
  return segments
    .map((s) => ({ kind: s.kind, startMs: Math.max(0, Math.round(s.startMs)), endMs: Math.min(durationMs, Math.round(s.endMs ?? durationMs)) }))
    .filter((s) => s.endMs - s.startMs >= 1_000)
    .sort((a, b) => a.startMs - b.startMs);
}

/** Each kind from the first source that has it. */
export function mergeSources(sources: SkipSegment[][]): SkipSegment[] {
  const out: SkipSegment[] = [];
  const taken = new Set<SkipKind>();
  for (const segments of sources) {
    const kinds = new Set(segments.map((s) => s.kind));
    for (const s of segments) if (!taken.has(s.kind)) out.push(s);
    for (const k of kinds) taken.add(k);
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}
