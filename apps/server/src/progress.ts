import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import type { Db } from "./db";
import { continueHidden, progress, ratings, reminders, watchlist, type Rating } from "./db/schema";
import { formatRef, targetRef, type TitleRef, type TitleTarget } from "./catalog/ref";
import type { CatalogueRows, TrackingLinks } from "./catalog/store/tracking";

export type ProgressRow = typeof progress.$inferSelect;

/**
 * A title counts as watched once this fraction is played, or, for anything long
 * enough to have end credits, once under 3 minutes remain.
 */
const COMPLETE_RATIO = 0.92;
const COMPLETE_REMAINING_MS = 180_000;
const CREDITS_MIN_DURATION_MS = 20 * 60_000;

/** Worth resuming once a minute in, or 5% in for short titles (never under 5s). */
const RESUME_MIN_MS = 60_000;
const RESUME_MIN_RATIO = 0.05;
const RESUME_FLOOR_MS = 5_000;

export function isComplete(positionMs: number, durationMs: number): boolean {
  if (durationMs <= 0) return false;
  if (positionMs / durationMs >= COMPLETE_RATIO) return true;
  return durationMs >= CREDITS_MIN_DURATION_MS && durationMs - positionMs <= COMPLETE_REMAINING_MS;
}

export function isResumable(row: Pick<ProgressRow, "positionMs" | "durationMs" | "completed">): boolean {
  if (row.completed || row.positionMs <= RESUME_FLOOR_MS) return false;
  return row.positionMs >= RESUME_MIN_MS || (row.durationMs > 0 && row.positionMs >= row.durationMs * RESUME_MIN_RATIO);
}

/** A movie, or an episode of a show, at its source. */
export type ProgressKey = TitleTarget;

/**
 * Watch progress, My List, reminders, ratings and what's hidden from Continue Watching.
 * Rows are named as the apps name titles (TMDB or AniList id), and each also points at the
 * catalogue's title and episode (`links`), set as it's written; rows written before the
 * catalogue had the title are linked later by the `linkTracking` job.
 */
export class ProgressStore {
  constructor(
    private readonly db: Db,
    private readonly links?: TrackingLinks,
  ) {}

  /** The catalogue's rows for a title or episode, as columns; none if they aren't known. */
  private async catalogue(t: { source: TitleRef["source"]; type: "movie" | "show"; titleId: number; season?: number; episode?: number }): Promise<Partial<{ catalogueTitleId: string; catalogueEpisodeId: string }>> {
    const rows: CatalogueRows = this.links ? await this.links.resolve(t) : { titleId: null, episodeId: null };
    return { ...(rows.titleId ? { catalogueTitleId: rows.titleId } : {}), ...(rows.episodeId ? { catalogueEpisodeId: rows.episodeId } : {}) };
  }

  async record(userId: string, key: ProgressKey, positionMs: number, durationMs: number): Promise<ProgressRow> {
    const completed = isComplete(positionMs, durationMs);
    const linked = await this.catalogue({ source: key.source, type: key.mediaType === "movie" ? "movie" : "show", titleId: key.titleId, season: key.season ?? undefined, episode: key.episode ?? undefined });
    const values = {
      userId,
      mediaType: key.mediaType,
      source: key.source,
      titleId: key.titleId,
      season: key.season ?? 0,
      episode: key.episode ?? 0,
      positionMs: Math.max(0, Math.round(positionMs)),
      durationMs: Math.round(durationMs),
      completed,
      updatedAt: Date.now(),
      ...linked,
    };
    const [row] = await this.db
      .insert(progress)
      .values(values)
      .onConflictDoUpdate({
        target: [progress.userId, progress.source, progress.mediaType, progress.titleId, progress.season, progress.episode],
        set: { positionMs: values.positionMs, durationMs: values.durationMs, completed, updatedAt: values.updatedAt, ...linked },
      })
      .returning();
    return row!;
  }

  async setWatched(userId: string, key: ProgressKey, watched: boolean) {
    const where = this.where(userId, key);
    if (!watched) {
      await this.db.delete(progress).where(where);
      return;
    }
    const [existing] = await this.db.select().from(progress).where(where);
    await this.record(userId, key, existing?.durationMs ?? 1, existing?.durationMs ?? 1);
  }

  async get(userId: string, key: ProgressKey): Promise<ProgressRow | undefined> {
    return (await this.db.select().from(progress).where(this.where(userId, key)))[0];
  }

  /** Every episode of `show` this person has progress on. */
  forShow(userId: string, show: TitleRef): Promise<ProgressRow[]> {
    return this.db
      .select()
      .from(progress)
      .where(and(eq(progress.userId, userId), eq(progress.source, show.source), eq(progress.mediaType, "episode"), eq(progress.titleId, show.id)));
  }

  /** Partially watched items, most recent first. */
  /** Takes a title off Continue Watching and Next Up, keeping its progress. */
  async hideFromContinue(userId: string, ref: TitleRef) {
    const hiddenAt = Date.now();
    const linked = await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id });
    await this.db
      .insert(continueHidden)
      .values({ userId, source: ref.source, type: ref.type, titleId: ref.id, hiddenAt, ...linked })
      .onConflictDoUpdate({ target: [continueHidden.userId, continueHidden.source, continueHidden.type, continueHidden.titleId], set: { hiddenAt, ...linked } });
  }

  /** Whether a progress row was hidden (and not watched since). */
  async hiddenFilter(userId: string): Promise<(row: Pick<ProgressRow, "source" | "mediaType" | "titleId" | "updatedAt">) => boolean> {
    const hidden = new Map(
      (await this.db.select().from(continueHidden).where(eq(continueHidden.userId, userId))).map((h) => [formatRef({ source: h.source, type: h.type, id: h.titleId }), h.hiddenAt]),
    );
    return (row) => {
      const at = hidden.get(formatRef(targetRef(row)));
      return at !== undefined && row.updatedAt <= at;
    };
  }

  inProgress(userId: string, limit = 20): Promise<ProgressRow[]> {
    return this.db
      .select()
      .from(progress)
      .where(
        and(
          eq(progress.userId, userId),
          eq(progress.completed, false),
          // Same rule as isResumable().
          sql`${progress.positionMs} > ${RESUME_FLOOR_MS} AND (${progress.positionMs} >= ${RESUME_MIN_MS} OR ${progress.positionMs} >= ${progress.durationMs} * ${RESUME_MIN_RATIO}::double precision)`,
        ),
      )
      .orderBy(desc(progress.updatedAt))
      .limit(limit);
  }

  /** A person's plays, newest first (for their taste: "For you" on Home). */
  history(userId: string, limit = 500): Promise<ProgressRow[]> {
    return this.db.select().from(progress).where(eq(progress.userId, userId)).orderBy(desc(progress.updatedAt)).limit(limit);
  }

  /**
   * One page of what a person watched, newest first: each movie or episode once, as of the
   * last time they played it (`before`: the `updatedAt` the last page ended on). Plays too
   * short to resume aren't listed.
   *
   * `updatedAt` isn't unique, so a page never ends partway through a run of equal ones: it
   * takes every row tied with its last (a little over `limit` then), and `before` that
   * time on the next page leaves nothing out. `full` says the page reached `limit`, so
   * older rows may follow.
   */
  async historyPage(userId: string, opts: { before?: number; limit?: number } = {}): Promise<{ rows: ProgressRow[]; full: boolean }> {
    const limit = opts.limit ?? 30;
    const listed = and(eq(progress.userId, userId), sql`(${progress.completed} OR ${progress.positionMs} >= ${RESUME_MIN_MS})`);
    // Ties in a fixed order, so the same rows come back in the same order every time.
    const order = [desc(progress.updatedAt), asc(progress.source), asc(progress.mediaType), asc(progress.titleId), asc(progress.season), asc(progress.episode)];
    const rows = await this.db
      .select()
      .from(progress)
      .where(and(listed, opts.before !== undefined ? lt(progress.updatedAt, opts.before) : undefined))
      .orderBy(...order)
      .limit(limit);
    const last = rows[rows.length - 1];
    if (rows.length < limit || !last) return { rows, full: false };
    const tied = await this.db
      .select()
      .from(progress)
      .where(and(listed, eq(progress.updatedAt, last.updatedAt)))
      .orderBy(...order);
    return { rows: [...rows.filter((r) => r.updatedAt !== last.updatedAt), ...tied], full: true };
  }

  /** Everything a person has progress on, for their stats. */
  allProgress(userId: string): Promise<ProgressRow[]> {
    return this.db.select().from(progress).where(eq(progress.userId, userId));
  }

  /** The most recently completed episode per show, for Next Up. */
  async recentlyCompletedEpisodes(userId: string, limit = 30): Promise<ProgressRow[]> {
    const rows = await this.db
      .select()
      .from(progress)
      .where(and(eq(progress.userId, userId), eq(progress.mediaType, "episode"), eq(progress.completed, true)))
      .orderBy(desc(progress.updatedAt))
      .limit(500);
    const latest = new Map<string, ProgressRow>();
    for (const row of rows) {
      const show = formatRef(targetRef(row));
      const current = latest.get(show);
      // The furthest episode wins, not the last one touched (rewatches of old episodes).
      if (!current || row.season > current.season || (row.season === current.season && row.episode > current.episode)) {
        latest.set(show, row);
      }
    }
    return [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  watchlist(userId: string) {
    return this.db.select().from(watchlist).where(eq(watchlist.userId, userId)).orderBy(desc(watchlist.addedAt));
  }

  async inWatchlist(userId: string, ref: TitleRef): Promise<boolean> {
    return (await this.db.select().from(watchlist).where(this.listed(userId, ref))).length > 0;
  }

  async setWatchlist(userId: string, ref: TitleRef, on: boolean) {
    if (on) await this.db.insert(watchlist).values({ userId, source: ref.source, type: ref.type, titleId: ref.id, ...(await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id })) }).onConflictDoNothing();
    else await this.db.delete(watchlist).where(this.listed(userId, ref));
  }

  /** Titles the person asked to be reminded of when they come out. */
  reminders(userId: string) {
    return this.db.select().from(reminders).where(eq(reminders.userId, userId)).orderBy(desc(reminders.createdAt));
  }

  async isReminded(userId: string, ref: TitleRef): Promise<boolean> {
    return (await this.db.select().from(reminders).where(this.reminder(userId, ref))).length > 0;
  }

  async setReminder(userId: string, ref: TitleRef, on: boolean) {
    if (on) await this.db.insert(reminders).values({ userId, source: ref.source, type: ref.type, titleId: ref.id, ...(await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id })) }).onConflictDoNothing();
    else await this.db.delete(reminders).where(this.reminder(userId, ref));
  }

  /** What the person thought of each title they rated, newest first. */
  ratings(userId: string) {
    return this.db.select().from(ratings).where(eq(ratings.userId, userId)).orderBy(desc(ratings.ratedAt));
  }

  async rating(userId: string, ref: TitleRef): Promise<Rating | null> {
    return (await this.db.select({ rating: ratings.rating }).from(ratings).where(this.rated(userId, ref)))[0]?.rating ?? null;
  }

  /** Thumbs down, up or love; null takes the rating away. */
  async setRating(userId: string, ref: TitleRef, rating: Rating | null) {
    if (!rating) {
      await this.db.delete(ratings).where(this.rated(userId, ref));
      return;
    }
    const ratedAt = Date.now();
    const linked = await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id });
    await this.db
      .insert(ratings)
      .values({ userId, source: ref.source, type: ref.type, titleId: ref.id, rating, ratedAt, ...linked })
      .onConflictDoUpdate({ target: [ratings.userId, ratings.source, ratings.type, ratings.titleId], set: { rating, ratedAt, ...linked } });
  }

  private rated(userId: string, ref: TitleRef) {
    return and(eq(ratings.userId, userId), eq(ratings.source, ref.source), eq(ratings.type, ref.type), eq(ratings.titleId, ref.id));
  }

  private reminder(userId: string, ref: TitleRef) {
    return and(eq(reminders.userId, userId), eq(reminders.source, ref.source), eq(reminders.type, ref.type), eq(reminders.titleId, ref.id));
  }

  private listed(userId: string, ref: TitleRef) {
    return and(eq(watchlist.userId, userId), eq(watchlist.source, ref.source), eq(watchlist.type, ref.type), eq(watchlist.titleId, ref.id));
  }

  private where(userId: string, key: ProgressKey) {
    return and(
      eq(progress.userId, userId),
      eq(progress.source, key.source),
      eq(progress.mediaType, key.mediaType),
      eq(progress.titleId, key.titleId),
      eq(progress.season, key.season ?? 0),
      eq(progress.episode, key.episode ?? 0),
    );
  }
}
