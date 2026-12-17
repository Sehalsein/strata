import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db";
import { skipLookups, skipSegments } from "../db/schema";
import { SharedWork } from "../inFlight";
import { logger } from "../log";
import { globalFetch } from "../net";

const log = logger("introdb");

/** TheIntroDB's API (https://theintrodb.org): reading needs no key. */
const MEDIA = "https://api.theintrodb.org/v4/media";
const SOURCE = "introdb";
const FETCH_TIMEOUT_MS = 4_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Found times are asked again once their title is refreshed (see CatalogueImporter.refresh), a month at most. */
const FOUND_FOR_MS = 30 * DAY;
/** Times are crowd-sourced: "none yet" is asked again in a day, as someone may have added them. */
const MISSING_FOR_MS = DAY;
/** TheIntroDB down, or slow: what's kept is used, and it's asked again in ten minutes. */
const FAILED_FOR_MS = 10 * MINUTE;

export type SkipKind = "intro" | "recap" | "credits" | "preview";
const KINDS: SkipKind[] = ["intro", "recap", "credits", "preview"];

/** A segment as TheIntroDB gives it: no start is the start of the file, no end its end. */
export interface IntroDbSegment {
  kind: SkipKind;
  startMs: number | null;
  endMs: number | null;
}

/**
 * What TheIntroDB is asked about: a film by any of its ids, or an episode of a show on
 * TMDB numbered as TMDB numbers it (TheIntroDB places TMDB's episodes itself).
 */
export interface IntroDbQuery {
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  season?: number;
  episode?: number;
}

/** Where the answer is kept: the catalogue's film, or its episode (null: that season isn't filled yet, so it's asked but not kept). */
export interface IntroDbTarget {
  titleId: string;
  episodeId: string | null;
  kind: "movie" | "episode";
}

/** TheIntroDB's answer to GET /media: segment lists are left out when nobody has timed them. */
type RawSegment = { start_ms?: number | null; end_ms?: number | null; confidence?: number | null; submission_count?: number | null };
type MediaAnswer = Partial<Record<SkipKind, RawSegment[]>> & { tvdb_id?: number; group_duration_ms?: number | null; versions?: unknown; episodes?: unknown };

interface Answer {
  /** The release its times are for (the length of its submissions' group), when it says. */
  cutMs: number | null;
  segments: (IntroDbSegment & { confidence: number | null; submissions: number | null })[];
}

class Missing extends Error {}

/**
 * TheIntroDB's intro, recap, credits and preview times, kept in the catalogue's tables
 * (`skipLookups`, `skipSegments`) so a film or episode is asked about once, not at every
 * play: when it's first played, then again after its title is refreshed. Answers are per
 * file length (to the minute), as TheIntroDB times each release on its own. A lookup that
 * fails or finds nothing is an empty list, never an error: skipping is a nicety.
 */
export class IntroDb {
  /** Asks under way, joined by a second play of the same file meanwhile. */
  private asking = new SharedWork<string, IntroDbSegment[]>();
  /** TheIntroDB said to slow down: nothing is asked until then. */
  private pausedUntil = 0;

  constructor(
    private readonly db: Db,
    private readonly fetchImpl: typeof fetch = globalFetch,
  ) {}

  /** The times for a file `durationMs` long: kept ones while fresh, else asked for (kept ones if that fails). */
  async segments(target: IntroDbTarget, query: IntroDbQuery, durationMs: number): Promise<IntroDbSegment[]> {
    if (!(durationMs > 0)) return [];
    const lengthMin = Math.max(1, Math.round(durationMs / MINUTE));
    // An episode whose season isn't in the catalogue yet: asked, but there's nowhere to keep it.
    if (target.kind === "episode" && !target.episodeId) {
      return this.ask(query, durationMs).then(
        (a) => a.segments.map(plain),
        () => [],
      );
    }
    const targetId = target.episodeId ?? target.titleId;
    const kept = await this.kept(targetId, lengthMin).catch((err) => (log.warn("Couldn't read kept skip times", err), null));
    if (kept && kept.refreshAfter > Date.now()) return kept.segments;
    return this.asking.get(`${targetId}:${lengthMin}`, () => this.refresh(target, query, durationMs, lengthMin, kept?.segments ?? []));
  }

  private async refresh(target: IntroDbTarget, query: IntroDbQuery, durationMs: number, lengthMin: number, kept: IntroDbSegment[]): Promise<IntroDbSegment[]> {
    let answer: Answer | null;
    try {
      answer = await this.ask(query, durationMs);
    } catch (err) {
      if (err instanceof Missing) answer = { cutMs: null, segments: [] };
      else {
        log.debug(`TheIntroDB didn't answer for ${JSON.stringify(query)}`, err);
        answer = null;
      }
    }
    const now = Date.now();
    const refreshAfter = now + (!answer ? FAILED_FOR_MS : answer.segments.length ? FOUND_FOR_MS : MISSING_FOR_MS);
    try {
      await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(skipLookups)
          .values({ source: SOURCE, titleId: target.titleId, episodeId: target.episodeId, lengthMin, cutMs: answer?.cutMs ?? null, fetchedAt: answer ? now : null, refreshAfter })
          .onConflictDoUpdate({
            target: [skipLookups.source, skipLookups.targetId, skipLookups.lengthMin],
            // A failure keeps what was said before, and only waits a while.
            set: answer ? { cutMs: answer.cutMs, fetchedAt: now, refreshAfter } : { refreshAfter },
          })
          .returning({ id: skipLookups.id });
        if (!answer || !row) return;
        await tx.delete(skipSegments).where(eq(skipSegments.lookupId, row.id));
        const counts = new Map<SkipKind, number>();
        const rows = answer.segments.map((s) => {
          const position = counts.get(s.kind) ?? 0;
          counts.set(s.kind, position + 1);
          return { lookupId: row.id, kind: s.kind, position, startMs: s.startMs, endMs: s.endMs, confidence: s.confidence, submissions: s.submissions };
        });
        if (rows.length) await tx.insert(skipSegments).values(rows);
      });
    } catch (err) {
      log.warn("Couldn't keep TheIntroDB's skip times", err);
    }
    return answer ? answer.segments.map(plain) : kept;
  }

  /** The kept lookup for a film or episode and file length, with its segments. */
  private async kept(targetId: string, lengthMin: number): Promise<{ refreshAfter: number; segments: IntroDbSegment[] } | null> {
    const rows = await this.db
      .select({ refreshAfter: skipLookups.refreshAfter, kind: skipSegments.kind, startMs: skipSegments.startMs, endMs: skipSegments.endMs })
      .from(skipLookups)
      .leftJoin(skipSegments, eq(skipSegments.lookupId, skipLookups.id))
      .where(and(eq(skipLookups.source, SOURCE), eq(skipLookups.targetId, targetId), eq(skipLookups.lengthMin, lengthMin)))
      .orderBy(asc(skipSegments.kind), asc(skipSegments.position));
    if (!rows.length) return null;
    return {
      refreshAfter: rows[0]!.refreshAfter,
      segments: rows.flatMap((r) => (r.kind ? [{ kind: r.kind, startMs: r.startMs, endMs: r.endMs }] : [])),
    };
  }

  /** GET /media for one film or episode, for a file this long (TheIntroDB picks the release nearest it). */
  private async ask(query: IntroDbQuery, durationMs: number): Promise<Answer> {
    if (Date.now() < this.pausedUntil) throw new Error("TheIntroDB asked to wait");
    if (!query.tvdbId && !query.tmdbId && !query.imdbId) throw new Missing();
    const params = new URLSearchParams();
    if (query.tvdbId) params.set("tvdb_id", String(query.tvdbId));
    if (query.tmdbId) params.set("tmdb_id", String(query.tmdbId));
    if (query.imdbId) params.set("imdb_id", query.imdbId);
    if (query.season !== undefined && query.episode !== undefined) {
      params.set("season", String(query.season));
      params.set("episode", String(query.episode));
    }
    params.set("duration_ms", String(Math.round(durationMs)));
    params.set("details", "true");
    const res = await this.fetchImpl(`${MEDIA}?${params}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: "application/json" } });
    // Not there, or not something it can place (an episode order it hasn't, say).
    if (res.status === 404 || res.status === 400 || res.status === 422) throw new Missing();
    if (res.status === 429) {
      this.pausedUntil = Date.now() + resetIn(res.headers.get("X-RateLimit-Reset"));
      throw new Error("TheIntroDB 429");
    }
    if (!res.ok) throw new Error(`TheIntroDB ${res.status}`);
    return parse((await res.json()) as MediaAnswer);
  }
}

/** The times in an answer; one listing release versions or episodes instead has none for this file. */
export function parse(body: MediaAnswer): Answer {
  if (!body || typeof body !== "object") return { cutMs: null, segments: [] };
  const segments = KINDS.flatMap((kind) =>
    (Array.isArray(body[kind]) ? body[kind]! : [])
      .filter((s): s is RawSegment => !!s && typeof s === "object")
      .map((s) => ({ kind, startMs: whole(s.start_ms), endMs: whole(s.end_ms), confidence: number(s.confidence), submissions: whole(s.submission_count) })),
  );
  return { cutMs: whole(body.group_duration_ms), segments };
}

const plain = (s: IntroDbSegment): IntroDbSegment => ({ kind: s.kind, startMs: s.startMs, endMs: s.endMs });
const number = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const whole = (v: unknown): number | null => {
  const n = number(v);
  return n === null ? null : Math.round(n);
};

/** How long to wait after a 429: X-RateLimit-Reset is seconds from now, or a time in seconds; ten minutes when it's neither. */
function resetIn(header: string | null): number {
  const n = Number(header);
  if (!(n > 0)) return FAILED_FOR_MS;
  const ms = n > 1e9 ? n * 1000 - Date.now() : n * 1000;
  return Math.min(Math.max(ms, MINUTE), DAY);
}
