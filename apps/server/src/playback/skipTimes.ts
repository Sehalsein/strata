import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "../db";
import { episodes, seasons, skipLookups, skipSegments } from "../db/schema";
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
 * The "file length" a lookup made without a file is kept under: what a source has for any
 * release, asked for when the title is filled or refreshed (SkipTimes.warm).
 */
const ANY_LENGTH = 0;
/** Episodes one warm asks each source about, at most: the rest wait for the next refresh, or a play. */
const WARM_LIMIT = 40;
/** Failures in a row that end a warm for that source: one alone is passed over. */
const WARM_FAILURES = 2;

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
   * Its times for `subject`, in a file `durationMs` long; with no length (`null`), what it
   * has for any release, each segment (or the answer) saying which release it was timed on
   * where it can. Null when it has no way to name this one (no id it knows): nothing is
   * kept. Throws SkipNotFound when it has nothing for it (kept as "none yet"), any other
   * error when it couldn't be asked (kept answers stand).
   */
  lookup(subject: SkipSubject, durationMs: number | null): Promise<SourceAnswer | null>;
}

/** A source has nothing for this film or episode. */
export class SkipNotFound extends Error {}

type Kept = { refreshAfter: number; segments: SourceSegment[] };
/** A source's kept answers for a film or episode: for files of this length, and for any release. */
type KeptPair = { exact?: Kept; any?: Kept };

/**
 * Where a film's or an episode's intro, recap, credits and preview are, from every source
 * (`sources`, best first: for each kind, the first source that has it wins). Each source's
 * answer is kept in the catalogue's tables (`skip_lookups`, `skip_segments`) against our
 * film or episode, so it's asked once. Sources time each release on its own, so answers
 * are kept per file length (to the minute), and, asked when the title is filled or
 * refreshed (`warm`), for any release: a play uses those when they were timed on a release
 * as long as its file, and asks for its length when they weren't. Found times are asked
 * again after the title is refreshed, a month at most; "none yet" after a day; a failure
 * keeps what was there for ten minutes. An episode whose season isn't filled yet is asked
 * about but not kept. Nothing here throws: skipping is a nicety, and a lookup that fails is
 * an empty list.
 */
export class SkipTimes {
  /** Asks under way, joined by a second play of the same file meanwhile. */
  private asking = new SharedWork<string, { segments: SourceSegment[]; failed?: boolean }>();
  /** Asks for a title's films or episodes, for any release, under way: by title and seasons. */
  private warming = new SharedWork<string, void>();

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
    const kept = targetId ? await this.kept([targetId], [lengthMin, ANY_LENGTH]).catch((err) => (log.warn("Couldn't read kept skip times", err), new Map<string, KeptPair>())) : new Map<string, KeptPair>();
    const now = Date.now();
    const answers = await Promise.all(
      this.sources.map(async (source) => {
        const mine = kept.get(`${source.name}:${targetId}`) ?? {};
        if (mine.exact && mine.exact.refreshAfter > now) return mine.exact.segments.filter((s) => fitsCut(s, durationMs));
        // Asked for any release: used when some of it was timed on one as long as this file.
        const fitting = mine.any && mine.any.refreshAfter > now ? mine.any.segments.filter((s) => fitsCut(s, durationMs)) : [];
        if (fitting.length) return fitting;
        const ask = () => this.refresh(source, subject, targetId, lengthMin, durationMs, mine.exact?.segments ?? []);
        const { segments } = await (targetId ? this.asking.get(`${source.name}:${targetId}:${lengthMin}`, ask) : ask());
        return segments.filter((s) => fitsCut(s, durationMs));
      }),
    );
    return mergeSources(answers.map((segments) => fitToFile(segments, durationMs)));
  }

  /**
   * Asks every source what it has for a title's film, or for its episodes that have aired
   * (those of `seasonIds`, when given), for any release, and keeps the answers: called as
   * the title is filled or refreshed, so its first play reads them from the database. Only
   * those not asked yet, or due again, and at most WARM_LIMIT episodes a source; a source
   * that fails WARM_FAILURES times in a row isn't asked again until the next. Never throws.
   */
  warm(titleId: string, seasonIds?: string[]): Promise<void> {
    if (!this.sources.length) return Promise.resolve();
    const key = `${titleId}:${seasonIds?.join(",") ?? "*"}`;
    return this.warming.get(key, () => this.warmNow(titleId, seasonIds).catch((err) => log.warn("Couldn't fetch skip times ahead", err)));
  }

  private async warmNow(titleId: string, seasonIds?: string[]): Promise<void> {
    const links = (await this.ids.links([titleId])).get(titleId);
    if (!links) return;
    type Target = { id: string; subject: () => Promise<SkipSubject> };
    let targets: Target[];
    if (links.type === "movie") targets = [{ id: titleId, subject: async () => (await this.subject({ mediaType: "movie", titleId }))! }];
    else {
      if (seasonIds && !seasonIds.length) return;
      const today = new Date().toISOString().slice(0, 10);
      const aired = await this.db
        .select({ id: episodes.id, season: seasons.seasonNumber, episode: episodes.episodeNumber })
        .from(episodes)
        .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
        .where(
          and(
            eq(episodes.titleId, titleId),
            sql`${seasons.seasonNumber} > 0 AND ${episodes.episodeNumber} > 0`,
            seasonIds ? inArray(episodes.seasonId, seasonIds) : undefined,
            or(lte(episodes.airDate, today), and(isNull(episodes.airDate), or(isNull(seasons.airDate), lte(seasons.airDate, today)))),
          ),
        )
        .orderBy(asc(seasons.seasonNumber), asc(episodes.episodeNumber));
      targets = aired.map((e) => ({ id: e.id, subject: async () => (await this.subject({ mediaType: "episode", titleId, season: e.season, episode: e.episode }, e.id))! }));
    }
    if (!targets.length) return;
    const kept = await this.lookedUp(titleId, ANY_LENGTH);
    const now = Date.now();
    await Promise.all(
      this.sources.map(async (source) => {
        // Never asked first, then the longest due.
        const due = targets
          .map((t, i) => ({ t, i, after: kept.get(`${source.name}:${t.id}`) }))
          .filter((d) => d.after === undefined || d.after <= now)
          .sort((a, b) => (a.after ?? -1) - (b.after ?? -1) || a.i - b.i)
          .slice(0, WARM_LIMIT);
        let failures = 0;
        for (const { t } of due) {
          const subject = await t.subject();
          const { failed } = await this.asking.get(`${source.name}:${t.id}:${ANY_LENGTH}`, () => this.refresh(source, subject, t.id, ANY_LENGTH, null, []));
          failures = failed ? failures + 1 : 0;
          if (failures >= WARM_FAILURES) break;
        }
      }),
    );
  }

  /**
   * Asks one source (for a file `durationMs` long, or any release), keeps its answer (when
   * there's somewhere to keep it), and returns it; what was kept if it couldn't be asked.
   */
  private async refresh(source: SkipSource, subject: SkipSubject, targetId: string | null, lengthMin: number, durationMs: number | null, kept: SourceSegment[]): Promise<{ segments: SourceSegment[]; failed?: boolean }> {
    let answer: SourceAnswer | null;
    try {
      answer = await source.lookup(subject, durationMs);
      // No id it knows: nothing to ask, nothing to keep.
      if (!answer) return { segments: [] };
    } catch (err) {
      if (err instanceof SkipNotFound) answer = { segments: [] };
      else {
        log.warn(`${source.name} didn't answer for ${subject.kind} ${targetId ?? subject.titleId}`, err);
        answer = null;
      }
    }
    if (targetId) await this.keep(source.name, subject, lengthMin, answer);
    if (!answer) return { segments: kept, failed: true };
    // The release the whole answer was timed on is each segment's that doesn't say.
    const cutMs = whole(answer.cutMs);
    return { segments: durationMs === null && cutMs ? answer.segments.map((s) => ({ ...s, cutMs: s.cutMs ?? cutMs })) : answer.segments };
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

  /**
   * Every source's kept answers for these films or episodes, for files of `lengths` (the
   * first a file's, ANY_LENGTH for any release), by "source:target". An answer for any
   * release gives its segments that don't say which release they were timed on the
   * answer's.
   */
  private async kept(targetIds: string[], lengths: number[]): Promise<Map<string, KeptPair>> {
    const rows = await this.db
      .select({
        source: skipLookups.source,
        targetId: skipLookups.targetId,
        lengthMin: skipLookups.lengthMin,
        lookupCut: skipLookups.cutMs,
        refreshAfter: skipLookups.refreshAfter,
        kind: skipSegments.kind,
        startMs: skipSegments.startMs,
        endMs: skipSegments.endMs,
        cutMs: skipSegments.cutMs,
      })
      .from(skipLookups)
      .leftJoin(skipSegments, eq(skipSegments.lookupId, skipLookups.id))
      .where(and(inArray(skipLookups.targetId, targetIds), inArray(skipLookups.lengthMin, lengths)))
      .orderBy(asc(skipSegments.kind), asc(skipSegments.position));
    const out = new Map<string, KeptPair>();
    for (const r of rows) {
      const key = `${r.source}:${r.targetId}`;
      const pair = out.get(key) ?? {};
      out.set(key, pair);
      const which = r.lengthMin === ANY_LENGTH ? "any" : "exact";
      const kept = (pair[which] ??= { refreshAfter: r.refreshAfter, segments: [] });
      if (r.kind) kept.segments.push({ kind: r.kind, startMs: r.startMs, endMs: r.endMs, cutMs: r.cutMs ?? (which === "any" ? r.lookupCut : null) });
    }
    return out;
  }

  /** When each source's kept answer for a title's films or episodes, for files of `lengthMin`, is due again, by "source:target". */
  private async lookedUp(titleId: string, lengthMin: number): Promise<Map<string, number>> {
    const rows = await this.db
      .select({ source: skipLookups.source, targetId: skipLookups.targetId, refreshAfter: skipLookups.refreshAfter })
      .from(skipLookups)
      .where(and(eq(skipLookups.titleId, titleId), eq(skipLookups.lengthMin, lengthMin)));
    return new Map(rows.map((r) => [`${r.source}:${r.targetId}`, r.refreshAfter]));
  }

  /** The film or episode a target names, with what sources need to name it; null when the catalogue hasn't the title. */
  private async subject(target: TitleTarget, episodeId?: string): Promise<SkipSubject | null> {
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
      episodeId: episodeId ?? (await this.ids.episodeAt(titleId, season, episode)),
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
