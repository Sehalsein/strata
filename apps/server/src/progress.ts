import { and, asc, desc, eq, getTableColumns, lt, not, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "./db";
import { continueHidden, episodes, progress, ratings, reminders, seasons, titles, watchlist, type Rating, type TitleDataSource } from "./db/schema";
import { formatRef, targetRef, type TitleRef, type TitleTarget } from "./catalog/ref";
import type { CatalogueRows, TrackingLinks } from "./catalog/store/tracking";

/**
 * A progress row. Read back, it also says where it sits in the catalogue: its title's
 * source of details, and its episode's season and number in the catalogue (a TMDB show's
 * own), where it's linked.
 */
export type ProgressRow = typeof progress.$inferSelect & {
  catalogueSource?: TitleDataSource | null;
  catalogueSeasonId?: string | null;
  catalogueSeason?: number | null;
  catalogueEpisode?: number | null;
};

/**
 * The show (or film) a row counts toward: the catalogue's title when the catalogue keeps it
 * as TMDB's or by hand, so the same show tracked under TMDB and AniList ids is one;
 * otherwise as the apps named it (`fallback`, its ref by default). AniList's own titles
 * keep theirs: an AniList show's seasons are titles of their own in the catalogue.
 */
export function showKeyOf(row: Pick<ProgressRow, "source" | "mediaType" | "titleId" | "catalogueTitleId" | "catalogueSource">, fallback?: () => string): string {
  if (row.catalogueTitleId && row.catalogueSource && row.catalogueSource !== "anilist") return `catalogue:${row.catalogueTitleId}`;
  return fallback ? fallback() : formatRef(targetRef(row));
}

/** Where a row is in its show for `showKeyOf`: the catalogue's numbering when it counts by the catalogue's title, else its own. */
export function showPositionOf(row: ProgressRow, fallback?: () => { season: number; episode: number }): { season: number; episode: number } {
  if (showKeyOf(row).startsWith("catalogue:") && row.catalogueSeason != null && row.catalogueEpisode != null) return { season: row.catalogueSeason, episode: row.catalogueEpisode };
  return fallback ? fallback() : { season: row.season ?? 0, episode: row.episode ?? 0 };
}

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
 *
 * Reads go by the catalogue: what's asked about a title (is it on My List, how far into this
 * episode, which episodes of this show) counts the rows of every id the catalogue knows it
 * by, each episode in the asking ref's own numbering. Lists (Continue Watching, Up Next, My
 * List) count a title once, however many ids it was tracked under.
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
      // Under every id it was tracked by.
      const same = await this.sameItem(key);
      await this.db.delete(progress).where(same ? and(eq(progress.userId, userId), or(where, same)) : where);
      return;
    }
    const existing = await this.get(userId, key);
    await this.record(userId, key, existing?.durationMs ?? 1, existing?.durationMs ?? 1);
  }

  /**
   * How far this person is into a film or episode: its own row, or a newer one for the same
   * catalogue film or episode tracked under another id (read as `key`'s).
   */
  async get(userId: string, key: ProgressKey): Promise<ProgressRow | undefined> {
    const [own] = await this.db.select().from(progress).where(this.where(userId, key));
    const same = await this.sameItem(key);
    if (!same) return own;
    const [other] = await this.db
      .select()
      .from(progress)
      .where(and(eq(progress.userId, userId), same))
      .orderBy(desc(progress.updatedAt))
      .limit(1);
    if (!other || (own && own.updatedAt >= other.updatedAt)) return own;
    return { ...other, source: key.source, titleId: key.titleId, season: key.season ?? 0, episode: key.episode ?? 0 };
  }

  /** Rows for the same catalogue film or episode as `key`, whatever id they were tracked under. */
  private async sameItem(key: ProgressKey): Promise<SQL | null> {
    const linked = await this.catalogue({ source: key.source, type: key.mediaType === "movie" ? "movie" : "show", titleId: key.titleId, season: key.season ?? undefined, episode: key.episode ?? undefined });
    if (key.mediaType === "movie") return linked.catalogueTitleId ? and(eq(progress.mediaType, "movie"), eq(progress.catalogueTitleId, linked.catalogueTitleId))! : null;
    return linked.catalogueEpisodeId ? eq(progress.catalogueEpisodeId, linked.catalogueEpisodeId) : null;
  }

  /** Rows read with where they sit in the catalogue (see `ProgressRow`). */
  private placed() {
    return this.db
      .select({ ...getTableColumns(progress), catalogueSource: titles.dataSource, catalogueSeasonId: episodes.seasonId, catalogueSeason: seasons.seasonNumber, catalogueEpisode: episodes.episodeNumber })
      .from(progress)
      .leftJoin(titles, eq(titles.id, progress.catalogueTitleId))
      .leftJoin(episodes, eq(episodes.id, progress.catalogueEpisodeId))
      .leftJoin(seasons, eq(seasons.id, episodes.seasonId));
  }

  /**
   * Every episode of `show` this person has progress on: its own rows, and those of the same
   * catalogue show tracked under another id (an AniList season's, the TMDB show's), each in
   * `show`'s numbering. An episode tracked twice is its newer row.
   */
  async forShow(userId: string, show: TitleRef): Promise<ProgressRow[]> {
    const own = await this.db
      .select()
      .from(progress)
      .where(and(eq(progress.userId, userId), eq(progress.source, show.source), eq(progress.mediaType, "episode"), eq(progress.titleId, show.id)));
    const linked = this.links && (await this.catalogue({ source: show.source, type: "show", titleId: show.id }));
    if (!this.links || !linked?.catalogueTitleId) return own;
    const others = await this.placed().where(
      and(eq(progress.userId, userId), eq(progress.mediaType, "episode"), eq(progress.catalogueTitleId, linked.catalogueTitleId), not(and(eq(progress.source, show.source), eq(progress.titleId, show.id))!)),
    );
    if (!others.length) return own;
    const place = await this.links.numbering({ source: show.source, titleId: show.id });
    if (!place) return own;
    const byEpisode = new Map<string, ProgressRow>(own.map((r) => [`${r.season}:${r.episode}`, r]));
    for (const r of others) {
      if (!r.catalogueSeasonId || r.catalogueSeason == null || r.catalogueEpisode == null) continue;
      const at = place({ seasonId: r.catalogueSeasonId, season: r.catalogueSeason, episode: r.catalogueEpisode });
      if (!at) continue;
      const had = byEpisode.get(`${at.season}:${at.episode}`);
      if (had && had.updatedAt >= r.updatedAt) continue;
      byEpisode.set(`${at.season}:${at.episode}`, { ...r, source: show.source, titleId: show.id, season: at.season, episode: at.episode });
    }
    return [...byEpisode.values()];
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

  /** Whether a progress row was hidden (and not watched since): under its own id, or another the catalogue knows its title by. */
  async hiddenFilter(userId: string): Promise<(row: Pick<ProgressRow, "source" | "mediaType" | "titleId" | "updatedAt" | "catalogueTitleId">) => boolean> {
    const rows = await this.db.select().from(continueHidden).where(eq(continueHidden.userId, userId));
    const byRef = new Map(rows.map((h) => [formatRef({ source: h.source, type: h.type, id: h.titleId }), h.hiddenAt]));
    const byTitle = new Map<string, number>();
    for (const h of rows) if (h.catalogueTitleId) byTitle.set(h.catalogueTitleId, Math.max(byTitle.get(h.catalogueTitleId) ?? 0, h.hiddenAt));
    return (row) => {
      const at = Math.max(byRef.get(formatRef(targetRef(row))) ?? -1, row.catalogueTitleId ? (byTitle.get(row.catalogueTitleId) ?? -1) : -1);
      return at >= 0 && row.updatedAt <= at;
    };
  }

  inProgress(userId: string, limit = 20): Promise<ProgressRow[]> {
    return this.placed()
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
    return this.placed().where(eq(progress.userId, userId)).orderBy(desc(progress.updatedAt)).limit(limit);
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
    const rows = await this.placed()
      .where(and(listed, opts.before !== undefined ? lt(progress.updatedAt, opts.before) : undefined))
      .orderBy(...order)
      .limit(limit);
    const last = rows[rows.length - 1];
    if (rows.length < limit || !last) return { rows, full: false };
    const tied = await this.placed()
      .where(and(listed, eq(progress.updatedAt, last.updatedAt)))
      .orderBy(...order);
    return { rows: [...rows.filter((r) => r.updatedAt !== last.updatedAt), ...tied], full: true };
  }

  /** Everything a person has progress on, for their stats. */
  allProgress(userId: string): Promise<ProgressRow[]> {
    return this.placed().where(eq(progress.userId, userId));
  }

  /**
   * The furthest completed episode per show, most recently watched shows first, for Next
   * Up. A show tracked under more than one id is one show (`showKeyOf`), its episodes
   * compared in the catalogue's numbering.
   */
  async recentlyCompletedEpisodes(userId: string, limit = 30): Promise<ProgressRow[]> {
    const rows = await this.placed()
      .where(and(eq(progress.userId, userId), eq(progress.mediaType, "episode"), eq(progress.completed, true)))
      .orderBy(desc(progress.updatedAt))
      .limit(500);
    const latest = new Map<string, { row: ProgressRow; lastAt: number }>();
    for (const row of rows) {
      const show = showKeyOf(row);
      const current = latest.get(show);
      if (!current) {
        latest.set(show, { row, lastAt: row.updatedAt });
        continue;
      }
      // The furthest episode wins, not the last one touched (rewatches of old episodes).
      const [a, b] = [showPositionOf(row), showPositionOf(current.row)];
      if (a.season > b.season || (a.season === b.season && a.episode > b.episode)) current.row = row;
    }
    return [...latest.values()]
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, limit)
      .map((l) => l.row);
  }

  /** My List, newest first: a title listed under two ids (its TMDB and an AniList season's) once, as it was listed last. */
  async watchlist(userId: string) {
    const rows = await this.db
      .select({ ...getTableColumns(watchlist), catalogueSource: titles.dataSource })
      .from(watchlist)
      .leftJoin(titles, eq(titles.id, watchlist.catalogueTitleId))
      .where(eq(watchlist.userId, userId))
      .orderBy(desc(watchlist.addedAt));
    const seen = new Set<string>();
    return rows.filter((r) => {
      const key = r.catalogueTitleId && r.catalogueSource && r.catalogueSource !== "anilist" ? r.catalogueTitleId : `${r.source}:${r.type}:${r.titleId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async inWatchlist(userId: string, ref: TitleRef): Promise<boolean> {
    return (await this.db.select().from(watchlist).where(await this.sameTitle(watchlist, userId, ref))).length > 0;
  }

  async setWatchlist(userId: string, ref: TitleRef, on: boolean) {
    if (on) await this.db.insert(watchlist).values({ userId, source: ref.source, type: ref.type, titleId: ref.id, ...(await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id })) }).onConflictDoNothing();
    else await this.db.delete(watchlist).where(await this.sameTitle(watchlist, userId, ref));
  }

  /** Titles the person asked to be reminded of when they come out. */
  reminders(userId: string) {
    return this.db.select().from(reminders).where(eq(reminders.userId, userId)).orderBy(desc(reminders.createdAt));
  }

  async isReminded(userId: string, ref: TitleRef): Promise<boolean> {
    return (await this.db.select().from(reminders).where(await this.sameTitle(reminders, userId, ref))).length > 0;
  }

  async setReminder(userId: string, ref: TitleRef, on: boolean) {
    if (on) await this.db.insert(reminders).values({ userId, source: ref.source, type: ref.type, titleId: ref.id, ...(await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id })) }).onConflictDoNothing();
    else await this.db.delete(reminders).where(await this.sameTitle(reminders, userId, ref));
  }

  /** What the person thought of each title they rated, newest first. */
  ratings(userId: string) {
    return this.db.select().from(ratings).where(eq(ratings.userId, userId)).orderBy(desc(ratings.ratedAt));
  }

  /** Their rating of a title, under its own id or the newest under another the catalogue knows it by. */
  async rating(userId: string, ref: TitleRef): Promise<Rating | null> {
    const [row] = await this.db
      .select({ rating: ratings.rating })
      .from(ratings)
      .where(await this.sameTitle(ratings, userId, ref))
      .orderBy(desc(ratings.ratedAt))
      .limit(1);
    return row?.rating ?? null;
  }

  /** Thumbs down, up or love; null takes the rating away. */
  async setRating(userId: string, ref: TitleRef, rating: Rating | null) {
    if (!rating) {
      await this.db.delete(ratings).where(await this.sameTitle(ratings, userId, ref));
      return;
    }
    const ratedAt = Date.now();
    const linked = await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id });
    await this.db
      .insert(ratings)
      .values({ userId, source: ref.source, type: ref.type, titleId: ref.id, rating, ratedAt, ...linked })
      .onConflictDoUpdate({ target: [ratings.userId, ratings.source, ratings.type, ratings.titleId], set: { rating, ratedAt, ...linked } });
  }

  /** A person's rows in one of the title tables for `ref`: under its own id, or another the catalogue knows the title by. */
  private async sameTitle(table: typeof watchlist | typeof reminders | typeof ratings, userId: string, ref: TitleRef): Promise<SQL> {
    const own = and(eq(table.source, ref.source), eq(table.type, ref.type), eq(table.titleId, ref.id))!;
    const linked = await this.catalogue({ source: ref.source, type: ref.type, titleId: ref.id });
    return and(eq(table.userId, userId), linked.catalogueTitleId ? or(own, eq(table.catalogueTitleId, linked.catalogueTitleId)) : own)!;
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
