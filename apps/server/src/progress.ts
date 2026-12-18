import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "./db";
import { continueHiddenTitles, episodes, seasons, titleRatings, titleReminders, titles, watchlistTitles, watchProgress, type Rating, type TitleKind } from "./db/schema";
import type { TitleRef, TitleTarget } from "./catalog/ref";

/** A movie, or an episode of a show, in the catalogue: what progress is kept for. */
export interface WatchItem {
  /** The movie's title, or the episode's show. */
  titleId: string;
  /** The episode; null for a movie. */
  episodeId: string | null;
}

/** How far someone is into a movie or episode, with the episode's place in its show (0 and 0 for a movie). */
export interface ProgressRow {
  userId: string;
  mediaType: "movie" | "episode";
  titleId: string;
  episodeId: string | null;
  season: number;
  episode: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  updatedAt: number;
}

/** A title on someone's list, reminded, rated or hidden, with its type. */
export interface TrackedTitle {
  titleId: string;
  type: TitleKind;
}

/**
 * A title counts as watched once this fraction is played, or, for anything long
 * enough to have end credits, once under 3 minutes remain.
 */
const COMPLETE_RATIO = 0.92;
const COMPLETE_REMAINING_MS = 180_000;
const CREDITS_MIN_DURATION_MS = 20 * 60_000;

/** Worth resuming once a minute in, or 5% in for short titles (never under 5s). */
export const RESUME_MIN_MS = 60_000;
export const RESUME_MIN_RATIO = 0.05;
export const RESUME_FLOOR_MS = 5_000;

export function isComplete(positionMs: number, durationMs: number): boolean {
  if (durationMs <= 0) return false;
  if (positionMs / durationMs >= COMPLETE_RATIO) return true;
  return durationMs >= CREDITS_MIN_DURATION_MS && durationMs - positionMs <= COMPLETE_REMAINING_MS;
}

export function isResumable(row: Pick<ProgressRow, "positionMs" | "durationMs" | "completed">): boolean {
  if (row.completed || row.positionMs <= RESUME_FLOOR_MS) return false;
  return row.positionMs >= RESUME_MIN_MS || (row.durationMs > 0 && row.positionMs >= row.durationMs * RESUME_MIN_RATIO);
}

const itemIdOf = (item: WatchItem) => item.episodeId ?? item.titleId;

/**
 * Watch progress, My List, reminders, ratings and what's hidden from Continue Watching,
 * by the catalogue's titles and episodes. An episode is kept by its own id, so what it
 * means survives its show being renumbered; it's read back numbered as the show is now.
 */
export class ProgressStore {
  constructor(private readonly db: Db) {}

  async record(userId: string, item: WatchItem, positionMs: number, durationMs: number): Promise<ProgressRow> {
    const completed = isComplete(positionMs, durationMs);
    const values = {
      userId,
      itemId: itemIdOf(item),
      titleId: item.titleId,
      episodeId: item.episodeId,
      positionMs: Math.max(0, Math.round(positionMs)),
      durationMs: Math.round(durationMs),
      completed,
      updatedAt: Date.now(),
    };
    await this.db
      .insert(watchProgress)
      .values(values)
      .onConflictDoUpdate({
        target: [watchProgress.userId, watchProgress.itemId],
        set: { positionMs: values.positionMs, durationMs: values.durationMs, completed, updatedAt: values.updatedAt },
      });
    return (await this.get(userId, item))!;
  }

  async setWatched(userId: string, item: WatchItem, watched: boolean) {
    if (!watched) {
      await this.db.delete(watchProgress).where(and(eq(watchProgress.userId, userId), eq(watchProgress.itemId, itemIdOf(item))));
      return;
    }
    const existing = await this.get(userId, item);
    await this.record(userId, item, existing?.durationMs ?? 1, existing?.durationMs ?? 1);
  }

  /** How far this person is into a film or episode. */
  async get(userId: string, item: WatchItem): Promise<ProgressRow | undefined> {
    const [row] = await this.rows().where(and(eq(watchProgress.userId, userId), eq(watchProgress.itemId, itemIdOf(item))));
    return row;
  }

  /** The row for a title, or an episode by its place in its show (as a play names it). */
  async at(userId: string, target: TitleTarget): Promise<ProgressRow | undefined> {
    if (target.mediaType === "movie") return this.get(userId, { titleId: target.titleId, episodeId: null });
    if (target.season === undefined || target.episode === undefined) return undefined;
    const [row] = await this.rows().where(
      and(eq(watchProgress.userId, userId), eq(watchProgress.titleId, target.titleId), eq(seasons.seasonNumber, target.season), eq(episodes.episodeNumber, target.episode)),
    );
    return row;
  }

  /** Rows read with each episode's place in its show. */
  private rows() {
    return this.db
      .select({
        userId: watchProgress.userId,
        mediaType: sql<"movie" | "episode">`CASE WHEN ${watchProgress.episodeId} IS NULL THEN 'movie' ELSE 'episode' END`,
        titleId: watchProgress.titleId,
        episodeId: watchProgress.episodeId,
        season: sql<number>`COALESCE(${seasons.seasonNumber}, 0)`.mapWith(Number),
        episode: sql<number>`COALESCE(${episodes.episodeNumber}, 0)`.mapWith(Number),
        positionMs: watchProgress.positionMs,
        durationMs: watchProgress.durationMs,
        completed: watchProgress.completed,
        updatedAt: watchProgress.updatedAt,
      })
      .from(watchProgress)
      .leftJoin(episodes, eq(episodes.id, watchProgress.episodeId))
      .leftJoin(seasons, eq(seasons.id, episodes.seasonId))
      .$dynamic();
  }

  /** Every episode of a show this person has progress on. */
  forShow(userId: string, titleId: string): Promise<ProgressRow[]> {
    return this.rows().where(and(eq(watchProgress.userId, userId), eq(watchProgress.titleId, titleId), sql`${watchProgress.episodeId} IS NOT NULL`));
  }

  /** Takes a title off Continue Watching and Next Up, keeping its progress. */
  async hideFromContinue(userId: string, ref: TitleRef) {
    const hiddenAt = Date.now();
    await this.db
      .insert(continueHiddenTitles)
      .values({ userId, titleId: ref.id, hiddenAt })
      .onConflictDoUpdate({ target: [continueHiddenTitles.userId, continueHiddenTitles.titleId], set: { hiddenAt } });
  }

  /** Whether a progress row was hidden (and not watched since). */
  async hiddenFilter(userId: string): Promise<(row: Pick<ProgressRow, "titleId" | "updatedAt">) => boolean> {
    const rows = await this.db.select().from(continueHiddenTitles).where(eq(continueHiddenTitles.userId, userId));
    const at = new Map(rows.map((h) => [h.titleId, h.hiddenAt]));
    return (row) => {
      const hidden = at.get(row.titleId);
      return hidden !== undefined && row.updatedAt <= hidden;
    };
  }

  /** Partially watched items, most recent first. */
  inProgress(userId: string, limit = 20): Promise<ProgressRow[]> {
    return this.rows()
      .where(
        and(
          eq(watchProgress.userId, userId),
          eq(watchProgress.completed, false),
          // Same rule as isResumable().
          sql`${watchProgress.positionMs} > ${RESUME_FLOOR_MS} AND (${watchProgress.positionMs} >= ${RESUME_MIN_MS} OR ${watchProgress.positionMs} >= ${watchProgress.durationMs} * ${RESUME_MIN_RATIO}::double precision)`,
        ),
      )
      .orderBy(desc(watchProgress.updatedAt))
      .limit(limit);
  }

  /** A person's plays, newest first (for their taste: "For you" on Home). */
  history(userId: string, limit = 500): Promise<ProgressRow[]> {
    return this.rows().where(eq(watchProgress.userId, userId)).orderBy(desc(watchProgress.updatedAt)).limit(limit);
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
    const listed = and(eq(watchProgress.userId, userId), sql`(${watchProgress.completed} OR ${watchProgress.positionMs} >= ${RESUME_MIN_MS})`);
    // Ties in a fixed order, so the same rows come back in the same order every time.
    const order = [desc(watchProgress.updatedAt), asc(watchProgress.itemId)];
    const rows = await this.rows()
      .where(and(listed, opts.before !== undefined ? lt(watchProgress.updatedAt, opts.before) : undefined))
      .orderBy(...order)
      .limit(limit);
    const last = rows[rows.length - 1];
    if (rows.length < limit || !last) return { rows, full: false };
    const tied = await this.rows()
      .where(and(listed, eq(watchProgress.updatedAt, last.updatedAt)))
      .orderBy(...order);
    return { rows: [...rows.filter((r) => r.updatedAt !== last.updatedAt), ...tied], full: true };
  }

  /** Everything a person has progress on, for their stats. */
  allProgress(userId: string): Promise<ProgressRow[]> {
    return this.rows().where(eq(watchProgress.userId, userId));
  }

  /** The furthest completed episode per show, most recently watched shows first, for Next Up. */
  async recentlyCompletedEpisodes(userId: string, limit = 30): Promise<ProgressRow[]> {
    const rows = await this.rows()
      .where(and(eq(watchProgress.userId, userId), sql`${watchProgress.episodeId} IS NOT NULL`, eq(watchProgress.completed, true)))
      .orderBy(desc(watchProgress.updatedAt))
      .limit(500);
    const latest = new Map<string, { row: ProgressRow; lastAt: number }>();
    for (const row of rows) {
      const current = latest.get(row.titleId);
      if (!current) {
        latest.set(row.titleId, { row, lastAt: row.updatedAt });
        continue;
      }
      // The furthest episode wins, not the last one touched (rewatches of old episodes).
      if (row.season > current.row.season || (row.season === current.row.season && row.episode > current.row.episode)) current.row = row;
    }
    return [...latest.values()]
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, limit)
      .map((l) => l.row);
  }

  /** My List, newest first. */
  watchlist(userId: string): Promise<(TrackedTitle & { addedAt: number })[]> {
    return this.db
      .select({ titleId: watchlistTitles.titleId, type: titles.kind, addedAt: watchlistTitles.addedAt })
      .from(watchlistTitles)
      .innerJoin(titles, eq(titles.id, watchlistTitles.titleId))
      .where(eq(watchlistTitles.userId, userId))
      .orderBy(desc(watchlistTitles.addedAt));
  }

  async inWatchlist(userId: string, ref: TitleRef): Promise<boolean> {
    return (await this.db.select().from(watchlistTitles).where(and(eq(watchlistTitles.userId, userId), eq(watchlistTitles.titleId, ref.id)))).length > 0;
  }

  async setWatchlist(userId: string, ref: TitleRef, on: boolean) {
    if (on) await this.db.insert(watchlistTitles).values({ userId, titleId: ref.id }).onConflictDoNothing();
    else await this.db.delete(watchlistTitles).where(and(eq(watchlistTitles.userId, userId), eq(watchlistTitles.titleId, ref.id)));
  }

  /** Titles the person asked to be reminded of when they come out. */
  reminders(userId: string): Promise<(TrackedTitle & { createdAt: number })[]> {
    return this.db
      .select({ titleId: titleReminders.titleId, type: titles.kind, createdAt: titleReminders.createdAt })
      .from(titleReminders)
      .innerJoin(titles, eq(titles.id, titleReminders.titleId))
      .where(eq(titleReminders.userId, userId))
      .orderBy(desc(titleReminders.createdAt));
  }

  async isReminded(userId: string, ref: TitleRef): Promise<boolean> {
    return (await this.db.select().from(titleReminders).where(and(eq(titleReminders.userId, userId), eq(titleReminders.titleId, ref.id)))).length > 0;
  }

  async setReminder(userId: string, ref: TitleRef, on: boolean) {
    if (on) await this.db.insert(titleReminders).values({ userId, titleId: ref.id }).onConflictDoNothing();
    else await this.db.delete(titleReminders).where(and(eq(titleReminders.userId, userId), eq(titleReminders.titleId, ref.id)));
  }

  /** What the person thought of each title they rated, newest first. */
  ratings(userId: string): Promise<(TrackedTitle & { rating: Rating; ratedAt: number })[]> {
    return this.db
      .select({ titleId: titleRatings.titleId, type: titles.kind, rating: titleRatings.rating, ratedAt: titleRatings.ratedAt })
      .from(titleRatings)
      .innerJoin(titles, eq(titles.id, titleRatings.titleId))
      .where(eq(titleRatings.userId, userId))
      .orderBy(desc(titleRatings.ratedAt));
  }

  async rating(userId: string, ref: TitleRef): Promise<Rating | null> {
    const [row] = await this.db.select({ rating: titleRatings.rating }).from(titleRatings).where(and(eq(titleRatings.userId, userId), eq(titleRatings.titleId, ref.id)));
    return row?.rating ?? null;
  }

  /** Thumbs down, up or love; null takes the rating away. */
  async setRating(userId: string, ref: TitleRef, rating: Rating | null) {
    if (!rating) {
      await this.db.delete(titleRatings).where(and(eq(titleRatings.userId, userId), eq(titleRatings.titleId, ref.id)));
      return;
    }
    const ratedAt = Date.now();
    await this.db
      .insert(titleRatings)
      .values({ userId, titleId: ref.id, rating, ratedAt })
      .onConflictDoUpdate({ target: [titleRatings.userId, titleRatings.titleId], set: { rating, ratedAt } });
  }

  /** The episodes of a show by number, for those that are in the catalogue. */
  async episodeIds(titleId: string, season: number, numbers?: number[]): Promise<Map<number, string>> {
    const rows = await this.db
      .select({ id: episodes.id, n: episodes.episodeNumber })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, season), numbers ? inArray(episodes.episodeNumber, numbers) : undefined));
    return new Map(rows.map((r) => [r.n, r.id]));
  }
}
