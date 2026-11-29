import { logger } from "../log";
import { globalFetch } from "../net";
import type { ApiCache } from "../catalog/apiCache";
import { entryEpisode, tmdbEpisodeOf, type AnimeIds } from "../catalog/anime/ids";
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
    private readonly anime?: AnimeIds,
    /** A TMDB show's seasons and their episode counts (to place absolutely numbered anime). */
    private readonly tmdbSeasons: (showId: number) => Promise<{ season: number; episodes: number }[]> = async () => [],
    private readonly fetchImpl: typeof fetch = globalFetch,
  ) {}

  async find(target: TitleTarget, durationMs: number): Promise<SkipSegment[]> {
    if (!(durationMs > 0)) return [];
    const [tmdb, mal] = await Promise.all([this.tmdbTarget(target).catch(() => null), this.malTarget(target).catch(() => null)]);
    const [fromAniSkip, fromIntroDb] = await Promise.all([
      mal ? this.aniSkip(mal.malId, mal.episode, durationMs) : Promise.resolve([]),
      tmdb ? this.introDb(tmdb) : Promise.resolve([]),
    ]);
    // AniSkip's are timed on a release of this length, so they win for what they have.
    return mergeSources([fitToFile(fromAniSkip, durationMs), fitToFile(fromIntroDb, durationMs)]);
  }

  /** The target on TMDB (an AniList title through the anime id list), for TheIntroDB. */
  private async tmdbTarget(target: TitleTarget): Promise<{ id: number; season?: number; episode?: number } | null> {
    if (target.source === "tmdb") return target.mediaType === "movie" ? { id: target.titleId } : { id: target.titleId, season: target.season, episode: target.episode };
    if (!this.anime) return null;
    await this.anime.ready();
    const entry = this.anime.anilist(target.titleId);
    if (target.mediaType === "movie") return entry?.tmdbMovie ? { id: entry.tmdbMovie } : null;
    if (!entry?.tmdbTv || target.episode === undefined) return null;
    const seasons = entry.tmdbSeason === undefined ? await this.tmdbSeasons(entry.tmdbTv) : [];
    const at = tmdbEpisodeOf(entry, target.episode, seasons);
    return at ? { id: entry.tmdbTv, ...at } : null;
  }

  /** The MyAnimeList entry and its own episode number, for anime (AniSkip). */
  private async malTarget(target: TitleTarget): Promise<{ malId: number; episode: number } | null> {
    if (!this.anime) return null;
    await this.anime.ready();
    if (target.source === "anilist") {
      const malId = this.anime.anilist(target.titleId)?.malId;
      // AniList, like MAL, has an entry per season or cour: the episode number carries over.
      return malId ? { malId, episode: target.mediaType === "movie" ? 1 : target.episode! } : null;
    }
    if (target.mediaType === "movie") {
      const malId = this.anime.movie(target.titleId)?.malId;
      return malId ? { malId, episode: 1 } : null;
    }
    const entries = this.anime.show(target.titleId);
    if (!entries.length || target.season === undefined || target.episode === undefined) return null;
    const seasons = entries.some((e) => e.tmdbSeason === undefined) ? await this.tmdbSeasons(target.titleId) : [];
    const at = entryEpisode(entries, "malId", target.season, target.episode, seasons);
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
