import { logger } from "../log";
import { globalFetch } from "../net";
import type { ApiCache } from "../catalog/apiCache";
import type { CatalogueIds } from "../catalog/store/ids";
import type { TitleTarget } from "../catalog/ref";

const log = logger("skip-segments");

const INTRODB = "https://api.theintrodb.org/v2/media";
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
export type SkipKind = "intro" | "recap" | "credits" | "preview";
export interface SkipSegment {
  kind: SkipKind;
  startMs: number;
  endMs: number;
}

/** A segment as a source gives it: an open end runs to the end of the file. */
type RawSegment = { kind: SkipKind; startMs: number; endMs: number | null };

/** An open start runs from the start of the file, an open end to its end. */
type IntroDbSegment = { start_ms: number | null; end_ms: number | null };
interface IntroDbAnswer {
  intro?: IntroDbSegment[];
  recap?: IntroDbSegment[];
  credits?: IntroDbSegment[];
  preview?: IntroDbSegment[];
}
interface AniSkipAnswer {
  found: boolean;
  results?: { interval: { startTime: number; endTime: number }; skipType: string; episodeLength: number }[];
}

class NotFound extends Error {}

/**
 * Where a title's intro, recap, credits and preview are, from two community databases:
 * TheIntroDB (movies and TV, by TMDB id) and, for anime, AniSkip (by MyAnimeList id, for
 * a release of the file's length). Neither needs a key. Answers are cached for every
 * household (`skip:` keys); a lookup that fails or finds nothing is an empty list, never
 * an error: skipping is a nicety, and playback never waits on it for long.
 */
export class SkipSegments {
  constructor(
    private readonly cache: ApiCache,
    /** A title's TMDB and MyAnimeList ids (none: TheIntroDB and AniSkip aren't asked). */
    private readonly ids?: Pick<CatalogueIds, "links" | "episodeOn" | "onTmdb">,
    private readonly fetchImpl: typeof fetch = globalFetch,
  ) {}

  async find(target: TitleTarget, durationMs: number): Promise<SkipSegment[]> {
    if (!(durationMs > 0) || !this.ids) return [];
    const [tmdb, mal] = await Promise.all([this.tmdbTarget(target).catch(() => null), this.malTarget(target).catch(() => null)]);
    const [fromAniSkip, fromIntroDb] = await Promise.all([
      mal ? this.aniSkip(mal.malId, mal.episode, durationMs) : Promise.resolve([]),
      tmdb ? this.introDb(tmdb) : Promise.resolve([]),
    ]);
    // AniSkip's are timed on a release of this length, so they win for what they have.
    return mergeSources([fitToFile(fromAniSkip, durationMs), fitToFile(fromIntroDb, durationMs)]);
  }

  /** The target on TMDB, for TheIntroDB, numbered as TMDB numbers it (an anime's release seasons may not be TMDB's). */
  private async tmdbTarget(target: TitleTarget): Promise<{ id: number; season?: number; episode?: number } | null> {
    const id = (await this.ids!.links([target.titleId])).get(target.titleId)?.tmdb;
    if (!id) return null;
    if (target.mediaType === "movie" || target.season === undefined || target.episode === undefined) return { id, season: target.season, episode: target.episode };
    return { id, ...(await this.ids!.onTmdb(target.titleId, target.season, target.episode)) };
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

  private async introDb(t: { id: number; season?: number; episode?: number }): Promise<RawSegment[]> {
    const params = new URLSearchParams({ tmdb_id: String(t.id) });
    if (t.season !== undefined && t.episode !== undefined) {
      params.set("season", String(t.season));
      params.set("episode", String(t.episode));
    }
    const answer = await this.cached<IntroDbAnswer>(`skip:introdb:${params}`, async () => {
      const res = await this.fetchImpl(`${INTRODB}?${params}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: "application/json" } });
      if (res.status === 404) throw new NotFound();
      if (!res.ok) throw new Error(`TheIntroDB ${res.status}`);
      return (await res.json()) as IntroDbAnswer;
    });
    if (!answer) return [];
    const kinds: SkipKind[] = ["intro", "recap", "credits", "preview"];
    return kinds.flatMap((kind) =>
      (answer[kind] ?? []).map((s) => ({ kind, startMs: Number.isFinite(s.start_ms) ? s.start_ms! : 0, endMs: Number.isFinite(s.end_ms) ? s.end_ms : null })),
    );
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
