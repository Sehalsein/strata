import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "./db";
import {
  continueHiddenTitles,
  files,
  legacyContinueHidden,
  legacyProgress,
  legacyRatings,
  legacyReminders,
  legacySourcePicks,
  legacyWatchlist,
  sourceChoices,
  titleRatings,
  titleReminders,
  watchlistTitles,
  watchProgress,
} from "./db/schema";
import { rowsOf } from "./db";
import type { TitleSource } from "./catalog/ref";
import type { TitleType } from "./catalog/service";
import type { CatalogueIds } from "./catalog/store/ids";
import type { CatalogueTmdb } from "./catalog/store/reader";
import { TmdbError } from "./catalog/tmdb";
import { CatalogueError } from "./catalog/store/errors";
import { logger } from "./log";

const log = logger("adopt-tracking");

/** A title as rows from before catalogue ids name it. */
interface LegacyTitle {
  source: TitleSource;
  type: TitleType;
  id: number;
}

/** Where the catalogue has a legacy title: its id, and its episodes as the catalogue numbers them. */
interface Placed {
  titleId: string;
  /** The catalogue's episode for the legacy row's season and episode, or null if it hasn't one. */
  episode(season: number, episode: number): Promise<{ id: string; season: number; episode: number } | null>;
}

/** What's still waiting to be moved: the titles rows name, and the rows of each kind. */
export interface AdoptionLeft {
  titles: number;
  /** TMDB's titles among them, which need a household's TMDB key to bring in. */
  tmdbTitles: number;
  rows: { progress: number; myList: number; ratings: number; reminders: number; hidden: number; picks: number; files: number };
}

/** One run: titles placed and their rows moved, rows that named titles no longer listed, and why it stopped early. */
export interface AdoptionRun {
  titles: number;
  rows: number;
  gone: number;
  /** TMDB or AniList couldn't be reached, or the key was refused: the rest wait for the next run. */
  stopped?: string;
}

/**
 * Tracking from before titles were named by catalogue id (migration 15): progress, My List,
 * ratings, reminders, titles hidden from Continue Watching, the copy each person picked, and
 * library files, still naming a TMDB or AniList id. Run from the back office (Status): each
 * run places a few of those titles in the catalogue (brought in with a household's key
 * where it hasn't them), then moves every row naming one to the catalogue's tables; the
 * page runs it again until none is left. A title TMDB or AniList no longer has goes, with
 * its rows: there's nothing left to show them against.
 */
export class TrackingAdoption {
  constructor(
    private readonly db: Db,
    private readonly ids: CatalogueIds,
  ) {}

  /** Titles rows still name, a few at a time; TMDB's only with a key to bring them in. */
  async waiting(limit: number, withTmdb: boolean): Promise<LegacyTitle[]> {
    const rows = rowsOf<{ source: TitleSource; type: TitleType; id: number }>(
      await this.db.execute(sql`
        SELECT DISTINCT source, type, id FROM (${WAITING}) waiting
        WHERE ${withTmdb ? sql`TRUE` : sql`source = 'anilist'`}
        ORDER BY source, type, id
        LIMIT ${limit}
      `),
    );
    return rows.map((r) => ({ source: r.source, type: r.type, id: Number(r.id) }));
  }

  /** How much is still waiting. */
  async left(): Promise<AdoptionLeft> {
    const count = async (query: ReturnType<typeof sql>) => Number(rowsOf<{ n: number | string }>(await this.db.execute(query))[0]?.n ?? 0);
    const [titles, tmdbTitles, progress, myList, ratings, reminders, hidden, picks, legacyFiles] = await Promise.all([
      count(sql`SELECT COUNT(*) AS n FROM (${WAITING}) waiting`),
      count(sql`SELECT COUNT(*) AS n FROM (${WAITING}) waiting WHERE source = 'tmdb'`),
      count(sql`SELECT COUNT(*) AS n FROM progress`),
      count(sql`SELECT COUNT(*) AS n FROM watchlist`),
      count(sql`SELECT COUNT(*) AS n FROM ratings`),
      count(sql`SELECT COUNT(*) AS n FROM reminders`),
      count(sql`SELECT COUNT(*) AS n FROM continue_hidden`),
      count(sql`SELECT COUNT(*) AS n FROM source_picks`),
      count(sql`SELECT COUNT(*) AS n FROM files WHERE legacy_title_id IS NOT NULL AND legacy_source IS NOT NULL`),
    ]);
    return { titles, tmdbTitles, rows: { progress, myList, ratings, reminders, hidden, picks, files: legacyFiles } };
  }

  /**
   * Places up to `limit` waiting titles and moves their rows, starting no new title once
   * `budgetMs` has gone by (a Worker's request has only so long, and so many fetches).
   */
  async run(tmdb: CatalogueTmdb, opts: { limit?: number; budgetMs?: number } = {}): Promise<AdoptionRun> {
    const started = Date.now();
    let titles = 0;
    let rows = 0;
    let gone = 0;
    let stopped: string | undefined;
    for (const title of await this.waiting(opts.limit ?? 20, tmdb.configured)) {
      if (opts.budgetMs !== undefined && (titles || gone) && Date.now() - started > opts.budgetMs) break;
      let placed: Placed | null;
      try {
        placed = await this.place(tmdb, title);
      } catch (err) {
        if (!isGone(err)) {
          // TMDB or AniList unreachable, or the key refused: the rest wait for the next run.
          log.warn(`Couldn't place ${title.source} ${title.type} ${title.id}; trying again next run`, err);
          stopped = `Couldn't bring in ${title.source === "tmdb" ? "TMDB" : "AniList"}'s ${title.type} ${title.id}: ${err instanceof Error ? err.message : String(err)}`;
          break;
        }
        placed = null;
      }
      if (!placed) {
        gone += await this.drop(title);
        continue;
      }
      rows += await this.move(title, placed);
      titles++;
    }
    if (titles || gone) log.info(`Moved ${rows} row(s) for ${titles} title(s) to catalogue ids${gone ? `; ${gone} row(s) named titles no longer listed` : ""}`);
    return stopped ? { titles, rows, gone, stopped } : { titles, rows, gone };
  }

  private async place(tmdb: CatalogueTmdb, title: LegacyTitle): Promise<Placed | null> {
    if (title.source === "tmdb") {
      const titleId = await this.ids.tmdb(tmdb, title.type, title.id);
      // Numbered as TMDB numbered it then: an anime's release seasons may number it otherwise now.
      return {
        titleId,
        episode: async (season, episode) => {
          const at = await this.ids.fromTmdb(titleId, season, episode);
          return at ? this.episodeOf(tmdb, titleId, at.season, at.episode) : null;
        },
      };
    }
    const at = await this.ids.anilist(tmdb, title.id);
    // An AniList entry is a season of the catalogue's show (or the film itself), counted from where it starts.
    return {
      titleId: at.titleId,
      episode: async (_season, episode) => {
        const placed = await this.ids.placeEpisode(at, episode);
        return this.episodeOf(tmdb, at.titleId, placed.season, placed.episode);
      },
    };
  }

  /** The catalogue's episode, its season brought in first if the catalogue hasn't opened it. */
  private async episodeOf(tmdb: CatalogueTmdb, titleId: string, season: number, episode: number) {
    let id = await this.ids.episodeAt(titleId, season, episode);
    if (!id) {
      await tmdb.seasonOf(titleId, season).catch(() => null);
      id = await this.ids.episodeAt(titleId, season, episode);
    }
    return id ? { id, season, episode } : null;
  }

  /** Moves every row naming `title`; one whose episode the catalogue hasn't goes. Returns the rows moved. */
  private async move(title: LegacyTitle, placed: Placed): Promise<number> {
    const { titleId } = placed;
    const isMovie = title.type === "movie";
    const mediaType = isMovie ? "movie" : "episode";
    let moved = 0;
    // Each season and episode a title's rows name, placed once.
    const episodes = new Map<string, Promise<{ id: string; season: number; episode: number } | null>>();
    const episodeOf = (season: number, episode: number) => {
      const key = `${season}:${episode}`;
      if (!episodes.has(key)) episodes.set(key, placed.episode(season, episode));
      return episodes.get(key)!;
    };
    const item = async (season: number, episode: number) => {
      if (isMovie) return { itemId: titleId, episodeId: null };
      const at = await episodeOf(season, episode);
      return at ? { itemId: at.id, episodeId: at.id } : null;
    };

    const progressWhere = and(eq(legacyProgress.source, title.source), eq(legacyProgress.mediaType, mediaType), eq(legacyProgress.titleId, title.id));
    for (const row of await this.db.select().from(legacyProgress).where(progressWhere)) {
      const at = await item(row.season, row.episode);
      if (!at) continue;
      await this.db
        .insert(watchProgress)
        .values({ userId: row.userId, itemId: at.itemId, titleId, episodeId: at.episodeId, positionMs: row.positionMs, durationMs: row.durationMs, completed: row.completed, updatedAt: row.updatedAt })
        .onConflictDoUpdate({
          target: [watchProgress.userId, watchProgress.itemId],
          set: { positionMs: sql`excluded.position_ms`, durationMs: sql`excluded.duration_ms`, completed: sql`excluded.completed`, updatedAt: sql`excluded.updated_at` },
          setWhere: sql`${watchProgress.updatedAt} < excluded.updated_at`,
        });
      moved++;
    }
    await this.db.delete(legacyProgress).where(progressWhere);

    const picksWhere = and(eq(legacySourcePicks.source, title.source), eq(legacySourcePicks.mediaType, mediaType), eq(legacySourcePicks.titleId, title.id));
    for (const row of await this.db.select().from(legacySourcePicks).where(picksWhere)) {
      const at = await item(row.season, row.episode);
      if (!at) continue;
      await this.db
        .insert(sourceChoices)
        .values({
          userId: row.userId,
          organizationId: row.organizationId,
          itemId: at.itemId,
          titleId,
          episodeId: at.episodeId,
          candidateId: row.candidateId,
          resolution: row.resolution,
          releaseSource: row.releaseSource,
          hdr: row.hdr,
          videoCodec: row.videoCodec,
          updatedAt: row.updatedAt,
        })
        .onConflictDoNothing();
      moved++;
    }
    await this.db.delete(legacySourcePicks).where(picksWhere);

    // Titles alone: a row already in the new table (kept since) stays as it is.
    const watchlistWhere = and(eq(legacyWatchlist.source, title.source), eq(legacyWatchlist.type, title.type), eq(legacyWatchlist.titleId, title.id));
    for (const row of await this.db.select().from(legacyWatchlist).where(watchlistWhere)) {
      await this.db.insert(watchlistTitles).values({ userId: row.userId, titleId, addedAt: row.addedAt }).onConflictDoNothing();
      moved++;
    }
    await this.db.delete(legacyWatchlist).where(watchlistWhere);

    const remindersWhere = and(eq(legacyReminders.source, title.source), eq(legacyReminders.type, title.type), eq(legacyReminders.titleId, title.id));
    for (const row of await this.db.select().from(legacyReminders).where(remindersWhere)) {
      await this.db.insert(titleReminders).values({ userId: row.userId, titleId, createdAt: row.createdAt }).onConflictDoNothing();
      moved++;
    }
    await this.db.delete(legacyReminders).where(remindersWhere);

    const ratingsWhere = and(eq(legacyRatings.source, title.source), eq(legacyRatings.type, title.type), eq(legacyRatings.titleId, title.id));
    for (const row of await this.db.select().from(legacyRatings).where(ratingsWhere)) {
      await this.db.insert(titleRatings).values({ userId: row.userId, titleId, rating: row.rating, ratedAt: row.ratedAt }).onConflictDoNothing();
      moved++;
    }
    await this.db.delete(legacyRatings).where(ratingsWhere);

    const hiddenWhere = and(eq(legacyContinueHidden.source, title.source), eq(legacyContinueHidden.type, title.type), eq(legacyContinueHidden.titleId, title.id));
    for (const row of await this.db.select().from(legacyContinueHidden).where(hiddenWhere)) {
      await this.db.insert(continueHiddenTitles).values({ userId: row.userId, titleId, hiddenAt: row.hiddenAt }).onConflictDoNothing();
      moved++;
    }
    await this.db.delete(legacyContinueHidden).where(hiddenWhere);

    // Library files: matched to the catalogue's title, numbered as it numbers them. One
    // whose episode it hasn't is left unmatched, for the matcher to look at again.
    const filesWhere = and(eq(files.legacySource, title.source), eq(files.mediaType, mediaType), eq(files.legacyTitleId, title.id), isNull(files.titleId));
    const cleared = { legacySource: null, legacyTitleId: null, legacySeason: null, legacyEpisode: null };
    for (const row of await this.db.select({ id: files.id, season: files.legacySeason, episode: files.legacyEpisode }).from(files).where(filesWhere)) {
      if (isMovie) {
        await this.db.update(files).set({ titleId, season: null, episode: null, ...cleared }).where(eq(files.id, row.id));
      } else {
        const at = row.season !== null && row.episode !== null ? await episodeOf(row.season, row.episode) : null;
        await this.db
          .update(files)
          .set(at ? { titleId, season: at.season, episode: at.episode, ...cleared } : { matchStatus: "pending", ...cleared })
          .where(eq(files.id, row.id));
      }
      moved++;
    }
    return moved;
  }

  /** Takes out every row naming a title nobody lists any more; files go back to the matcher. */
  private async drop(title: LegacyTitle): Promise<number> {
    const mediaType = title.type === "movie" ? "movie" : "episode";
    const counts = await Promise.all([
      this.db.delete(legacyProgress).where(and(eq(legacyProgress.source, title.source), eq(legacyProgress.mediaType, mediaType), eq(legacyProgress.titleId, title.id))).returning({ u: legacyProgress.userId }),
      this.db.delete(legacySourcePicks).where(and(eq(legacySourcePicks.source, title.source), eq(legacySourcePicks.mediaType, mediaType), eq(legacySourcePicks.titleId, title.id))).returning({ u: legacySourcePicks.userId }),
      this.db.delete(legacyWatchlist).where(and(eq(legacyWatchlist.source, title.source), eq(legacyWatchlist.type, title.type), eq(legacyWatchlist.titleId, title.id))).returning({ u: legacyWatchlist.userId }),
      this.db.delete(legacyReminders).where(and(eq(legacyReminders.source, title.source), eq(legacyReminders.type, title.type), eq(legacyReminders.titleId, title.id))).returning({ u: legacyReminders.userId }),
      this.db.delete(legacyRatings).where(and(eq(legacyRatings.source, title.source), eq(legacyRatings.type, title.type), eq(legacyRatings.titleId, title.id))).returning({ u: legacyRatings.userId }),
      this.db.delete(legacyContinueHidden).where(and(eq(legacyContinueHidden.source, title.source), eq(legacyContinueHidden.type, title.type), eq(legacyContinueHidden.titleId, title.id))).returning({ u: legacyContinueHidden.userId }),
    ]);
    await this.db
      .update(files)
      .set({ matchStatus: "pending", legacySource: null, legacyTitleId: null, legacySeason: null, legacyEpisode: null })
      .where(and(eq(files.legacySource, title.source), eq(files.mediaType, mediaType), eq(files.legacyTitleId, title.id)));
    return counts.reduce((n, rows) => n + rows.length, 0);
  }
}

/** Every title a row from before catalogue ids names (each once). */
const WAITING = sql`
  SELECT source, CASE WHEN media_type = 'movie' THEN 'movie' ELSE 'show' END AS type, title_id AS id FROM progress
  UNION SELECT source, CASE WHEN media_type = 'movie' THEN 'movie' ELSE 'show' END, title_id FROM source_picks
  UNION SELECT source, type, title_id FROM watchlist
  UNION SELECT source, type, title_id FROM reminders
  UNION SELECT source, type, title_id FROM ratings
  UNION SELECT source, type, title_id FROM continue_hidden
  UNION SELECT legacy_source, CASE WHEN media_type = 'movie' THEN 'movie' ELSE 'show' END, legacy_title_id FROM files
    WHERE legacy_title_id IS NOT NULL AND legacy_source IS NOT NULL
`;

/** TMDB or AniList answered that it hasn't the title. */
function isGone(err: unknown): boolean {
  if (err instanceof TmdbError || err instanceof CatalogueError) return err.status === 404;
  return err instanceof Error && /wasn't placed/.test(err.message);
}
