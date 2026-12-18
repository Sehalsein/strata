import { count, eq, inArray, and, sql } from "drizzle-orm";
import { rowsOf, type Db } from "../../db";
import { catalogueAnimeQueue as queue } from "../../db/schema";
import { logger } from "../../log";
import type { Tmdb } from "../tmdb";
import type { CatalogueImporter } from "./importer";

const log = logger("anime-seasons");

const HOUR = 60 * 60_000;
/** Titles one run takes: their AniList entries are asked together, 50 a request. */
const RUN_LIMIT = 25;
/** How long a run holds the rows it took: another run (another server's) leaves them alone meanwhile. */
const CLAIM_MS = 10 * 60_000;
/** A title that failed this many times is let go (its seasons stay TMDB's until it's queued again). */
const MAX_ATTEMPTS = 3;

export interface AnimeSeasonsRun {
  /** Titles taken from the queue. */
  titles: number;
  /** Shows whose seasons were grouped anew. */
  grouped: number;
  /** AniList and Kitsu entries fetched. */
  fetched: number;
  /** Titles that failed, to be tried again later (or let go after MAX_ATTEMPTS). */
  failed: number;
  /** Still queued. */
  left: number;
}

/**
 * The anime job's queue. A TMDB title is written with TMDB's seasons as they are, and its
 * anime entries (from the anime id list) linked to them; it's queued here when it's brought
 * in, when TMDB adds a season, or when a refresh finds its AniList or Kitsu entries due.
 * The `animeSeasons` job (woken a few seconds after, so titles brought in together are one
 * run) takes up to RUN_LIMIT of them: it groups each show in its release seasons and
 * fetches their entries, AniList's for all of them in one request (`placeAnime`). Until
 * then a show's seasons are TMDB's.
 *
 * A run takes its rows (`FOR UPDATE SKIP LOCKED`), so runs on other servers take others;
 * a title queued again while a run has it is done again by the next.
 */
export class AnimeSeasons {
  constructor(
    private readonly db: Db,
    private readonly importer: Pick<CatalogueImporter, "placeAnime">,
  ) {}

  /** Whether a queued title is waiting (not to be tried again later, nor taken by a run). */
  async due(): Promise<boolean> {
    const [row] = rowsOf<{ due: boolean }>(await this.db.execute(sql`SELECT EXISTS (SELECT 1 FROM catalogue_anime_queue WHERE next_try_at <= ${Date.now()}) AS due`));
    return !!row?.due;
  }

  /** How many titles are queued. */
  async left(): Promise<number> {
    const [held] = await this.db.select({ n: count() }).from(queue);
    return held?.n ?? 0;
  }

  /** Places up to `limit` queued titles, oldest first, with `tmdb` (for their seasons' names once grouped). */
  async run(tmdb: Tmdb | undefined, opts: { limit?: number; progress?: (done: number, total: number, label?: string) => void } = {}): Promise<AnimeSeasonsRun> {
    const started = Date.now();
    const claimedUntil = started + CLAIM_MS;
    const claimed = rowsOf<{ title_id: string; queued_at: string | number; attempts: number }>(
      await this.db.execute(sql`
        UPDATE catalogue_anime_queue SET next_try_at = ${claimedUntil}
        WHERE title_id IN (
          SELECT title_id FROM catalogue_anime_queue WHERE next_try_at <= ${started}
          ORDER BY queued_at LIMIT ${opts.limit ?? RUN_LIMIT} FOR UPDATE SKIP LOCKED
        )
        RETURNING title_id, queued_at, attempts`),
    );
    const run: AnimeSeasonsRun = { titles: claimed.length, grouped: 0, fetched: 0, failed: 0, left: 0 };
    if (!claimed.length) return { ...run, left: await this.left() };
    opts.progress?.(0, claimed.length, "Placing anime seasons");
    let failed: string[];
    try {
      const placed = await this.importer.placeAnime(
        claimed.map((r) => r.title_id),
        tmdb,
      );
      run.grouped = placed.grouped;
      run.fetched = placed.fetched;
      failed = placed.failed;
    } catch (err) {
      // The anime id list isn't available, say: they all wait.
      log.warn("Couldn't place anime seasons", err);
      failed = claimed.map((r) => r.title_id);
    }
    const done = claimed.filter((r) => !failed.includes(r.title_id));
    if (done.length) {
      // Done, unless asked for again meanwhile: then free for the next run.
      await this.db.execute(sql`
        DELETE FROM catalogue_anime_queue q USING (VALUES ${sql.join(
          done.map((r) => sql`(${r.title_id}::uuid, ${Number(r.queued_at)}::bigint)`),
          sql`, `,
        )}) AS d(title_id, queued_at)
        WHERE q.title_id = d.title_id AND q.queued_at = d.queued_at`);
      await this.db
        .update(queue)
        .set({ nextTryAt: 0 })
        .where(
          and(
            inArray(
              queue.titleId,
              done.map((r) => r.title_id),
            ),
            eq(queue.nextTryAt, claimedUntil),
          ),
        );
    }
    for (const row of claimed.filter((r) => failed.includes(r.title_id))) {
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) await this.db.delete(queue).where(eq(queue.titleId, row.title_id));
      else await this.db.update(queue).set({ attempts, nextTryAt: Date.now() + HOUR * 2 ** (attempts - 1) }).where(eq(queue.titleId, row.title_id));
    }
    run.failed = failed.length;
    run.left = await this.left();
    log.info(`Anime seasons: ${run.titles} titles, ${run.grouped} grouped, ${run.fetched} entries fetched${run.failed ? `, ${run.failed} failed` : ""}; ${run.left} queued`);
    return run;
  }
}
