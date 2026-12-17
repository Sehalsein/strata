import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db";
import { skipLookups, skipSegments } from "../db/schema";
import type { TitleTarget } from "../catalog/ref";
import type { AnimeSite, CatalogueIds, TitleLinks } from "../catalog/store/ids";
import { SharedWork } from "../inFlight";
import { logger } from "../log";

const log = logger("skip-times");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Found times are asked for again once their title is refreshed (CatalogueImporter.refresh clears `refresh_after`), a month at most. */
const FOUND_FOR_MS = 30 * DAY;
/** Times are crowd-sourced: "none yet" is asked again in a day, as someone may have added them. */
const MISSING_FOR_MS = DAY;
/** A source down, or slow: what's kept is used, and it's asked again in ten minutes. */
const FAILED_FOR_MS = 10 * MINUTE;
/** A segment timed on a release this much longer or shorter than the file is another cut's. */
const CUT_TOLERANCE_MS = 10_000;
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

/** A segment as a source gives it, and as it's kept. */
export interface SourceSegment {
  kind: SkipKind;
  /** Null: from the start of the file. */
  startMs: number | null;
  /** Null: to the end of the file. */
  endMs: number | null;
  /** The length of the release it was timed on, where the source says so per segment (AniSkip): one that isn't the file's is left out. */
  cutMs?: number | null;
  confidence?: number | null;
  submissions?: number | null;
}

/** What a source said of a film or episode, for a file of the length it was asked about. */
export interface SourceAnswer {
  segments: SourceSegment[];
  /** The release the whole answer is for, where the source says (TheIntroDB's group of submissions). */
  cutMs?: number | null;
}

/** The film or episode a source is asked about, with the ids a source may need. */
export interface SkipSubject {
  kind: "movie" | "episode";
  titleId: string;
  /** The catalogue's episode; null for a film, or an episode whose season isn't filled yet. */
  episodeId: string | null;
  /** Our numbering. */
  season?: number;
  episode?: number;
  /** The title's ids on other sites. */
  links: TitleLinks;
  /** The episode as TMDB numbers it (an anime's release seasons may not be TMDB's). */
  onTmdb(): Promise<{ season: number; episode: number }>;
  /** The episode on an anime site: the entry, and its number there (a film: the film's entry, episode 1). Null when the site hasn't it. */
  onAnimeSite(site: AnimeSite): Promise<{ id: number; episode: number } | null>;
}

/**
 * A site that times intros, recaps, credits and previews. Add one by implementing this and
 * listing it in services.ts: SkipTimes asks it, keeps its answers and merges them.
 */
export interface SkipSource {
  /** Its name, as kept in `skip_lookups.source`. Never change it once used: kept answers go by it. */
  readonly name: string;
  /**
   * Its times for `subject`, in a file `durationMs` long. Null when it has no way to name
   * this one (no id it knows): nothing is kept. Throws SkipNotFound when it has nothing for
   * it (kept as "none yet"), any other error when it couldn't be asked (kept answers stand).
   */
  lookup(subject: SkipSubject, durationMs: number): Promise<SourceAnswer | null>;
}

/** A source has nothing for this film or episode. */
export class SkipNotFound extends Error {}

type Kept = { refreshAfter: number; segments: SourceSegment[] };

/**
 * Where a film's or an episode's intro, recap, credits and preview are, from every source
 * (`sources`, best first: for each kind, the first source that has it wins). Each source's
 * answer is kept in the catalogue's tables (`skip_lookups`, `skip_segments`) against our
 * film or episode, per file length to the minute (sources time each release on its own),
 * so it's asked once: at the first play, then again after the title is refreshed, a month
 * at most; "none yet" after a day; a failure keeps what was there for ten minutes. An
 * episode whose season isn't filled yet is asked about but not kept. Nothing here throws:
 * skipping is a nicety, and a lookup that fails is an empty list.
 */
export class SkipTimes {
  /** Asks under way, joined by a second play of the same file meanwhile. */
  private asking = new SharedWork<string, SourceSegment[]>();

  constructor(
    private readonly db: Db,
    private readonly ids: Pick<CatalogueIds, "links" | "episodeOn" | "onTmdb" | "episodeAt">,
    private readonly sources: SkipSource[],
  ) {}

  async find(target: TitleTarget, durationMs: number): Promise<SkipSegment[]> {
    if (!(durationMs > 0) || !this.sources.length) return [];
    const subject = await this.subject(target).catch((err) => (log.debug("Couldn't place a skip lookup", err), null));
    if (!subject) return [];
    const lengthMin = Math.max(1, Math.round(durationMs / MINUTE));
    const targetId = subject.episodeId ?? (subject.kind === "movie" ? subject.titleId : null);
    const kept = targetId ? await this.kept(targetId, lengthMin).catch((err) => (log.warn("Couldn't read kept skip times", err), new Map<string, Kept>())) : new Map<string, Kept>();
    const answers = await Promise.all(
      this.sources.map(async (source) => {
        const mine = kept.get(source.name);
        if (mine && mine.refreshAfter > Date.now()) return mine.segments;
        const ask = () => this.refresh(source, subject, targetId, lengthMin, durationMs, mine?.segments ?? []);
        return targetId ? this.asking.get(`${source.name}:${targetId}:${lengthMin}`, ask) : ask();
      }),
    );
    return mergeSources(answers.map((segments) => fitToFile(segments.filter((s) => fitsCut(s, durationMs)), durationMs)));
  }

  /** Asks one source, keeps its answer (when there's somewhere to keep it), and returns it; what was kept if it couldn't be asked. */
  private async refresh(source: SkipSource, subject: SkipSubject, targetId: string | null, lengthMin: number, durationMs: number, kept: SourceSegment[]): Promise<SourceSegment[]> {
    let answer: SourceAnswer | null;
    try {
      answer = await source.lookup(subject, durationMs);
      // No id it knows: nothing to ask, nothing to keep.
      if (!answer) return [];
    } catch (err) {
      if (err instanceof SkipNotFound) answer = { segments: [] };
      else {
        log.debug(`${source.name} didn't answer for ${subject.kind} ${targetId ?? subject.titleId}`, err);
        answer = null;
      }
    }
    if (targetId) await this.keep(source.name, subject, lengthMin, answer);
    return answer ? answer.segments : kept;
  }

  /** Keeps a source's answer (null: it failed, and what's kept stands a while longer). */
  private async keep(source: string, subject: SkipSubject, lengthMin: number, answer: SourceAnswer | null): Promise<void> {
    const now = Date.now();
    const refreshAfter = now + (!answer ? FAILED_FOR_MS : answer.segments.length ? FOUND_FOR_MS : MISSING_FOR_MS);
    const cutMs = whole(answer?.cutMs);
    try {
      await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(skipLookups)
          .values({ source, titleId: subject.titleId, episodeId: subject.episodeId, lengthMin, cutMs, fetchedAt: answer ? now : null, refreshAfter })
          .onConflictDoUpdate({ target: [skipLookups.source, skipLookups.targetId, skipLookups.lengthMin], set: answer ? { cutMs, fetchedAt: now, refreshAfter } : { refreshAfter } })
          .returning({ id: skipLookups.id });
        if (!answer || !row) return;
        await tx.delete(skipSegments).where(eq(skipSegments.lookupId, row.id));
        const counts = new Map<SkipKind, number>();
        const rows = answer.segments.map((s) => {
          const position = counts.get(s.kind) ?? 0;
          counts.set(s.kind, position + 1);
          return { lookupId: row.id, kind: s.kind, position, startMs: whole(s.startMs), endMs: whole(s.endMs), cutMs: whole(s.cutMs), confidence: s.confidence ?? null, submissions: whole(s.submissions) };
        });
        if (rows.length) await tx.insert(skipSegments).values(rows);
      });
    } catch (err) {
      log.warn(`Couldn't keep ${source}'s skip times`, err);
    }
  }

  /** Every source's kept answer for a film or episode and file length, by source. */
  private async kept(targetId: string, lengthMin: number): Promise<Map<string, Kept>> {
    const rows = await this.db
      .select({
        source: skipLookups.source,
        refreshAfter: skipLookups.refreshAfter,
        kind: skipSegments.kind,
        startMs: skipSegments.startMs,
        endMs: skipSegments.endMs,
        cutMs: skipSegments.cutMs,
      })
      .from(skipLookups)
      .leftJoin(skipSegments, eq(skipSegments.lookupId, skipLookups.id))
      .where(and(eq(skipLookups.targetId, targetId), eq(skipLookups.lengthMin, lengthMin)))
      .orderBy(asc(skipSegments.kind), asc(skipSegments.position));
    const out = new Map<string, Kept>();
    for (const r of rows) {
      const kept = out.get(r.source) ?? { refreshAfter: r.refreshAfter, segments: [] };
      out.set(r.source, kept);
      if (r.kind) kept.segments.push({ kind: r.kind, startMs: r.startMs, endMs: r.endMs, cutMs: r.cutMs });
    }
    return out;
  }

  /** The film or episode a target names, with what sources need to name it; null when the catalogue hasn't the title. */
  private async subject(target: TitleTarget): Promise<SkipSubject | null> {
    const links = (await this.ids.links([target.titleId])).get(target.titleId);
    if (!links) return null;
    const { titleId, season, episode } = target;
    if (target.mediaType === "movie") {
      return {
        kind: "movie",
        titleId,
        episodeId: null,
        links,
        onTmdb: async () => ({ season: 0, episode: 0 }),
        onAnimeSite: async (site) => (links[site] ? { id: links[site]!, episode: 1 } : null),
      };
    }
    if (season === undefined || episode === undefined) return null;
    let onTmdb: Promise<{ season: number; episode: number }> | undefined;
    return {
      kind: "episode",
      titleId,
      episodeId: await this.ids.episodeAt(titleId, season, episode),
      season,
      episode,
      links,
      onTmdb: () => (onTmdb ??= this.ids.onTmdb(titleId, season, episode)),
      onAnimeSite: (site) => this.ids.episodeOn(titleId, site, season, episode),
    };
  }
}

/** A segment timed on another release than the file's (by more than a few seconds) isn't used. */
function fitsCut(s: SourceSegment, durationMs: number): boolean {
  return !(s.cutMs && s.cutMs > 0) || Math.abs(s.cutMs - durationMs) <= CUT_TOLERANCE_MS;
}

/**
 * One source's segments on this file: open starts from 0, open ends closed at its end,
 * empty or impossible ones dropped. A source with a segment well past the file's end was
 * timed on another cut (an extended one, say), so none of its times can be trusted here.
 */
export function fitToFile(segments: SourceSegment[], durationMs: number): SkipSegment[] {
  if (segments.some((s) => (s.startMs ?? 0) >= durationMs || (s.endMs !== null && s.endMs > durationMs + OVERRUN_TOLERANCE_MS))) return [];
  return segments
    .map((s) => ({ kind: s.kind, startMs: Math.max(0, Math.round(s.startMs ?? 0)), endMs: Math.min(durationMs, Math.round(s.endMs ?? durationMs)) }))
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

function whole(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}
