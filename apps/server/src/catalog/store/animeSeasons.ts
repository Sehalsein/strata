import { and, count, eq, inArray, sql } from "drizzle-orm";
import { rowsOf, type Db } from "../../db";
import { catalogueAnimeQueue as queue } from "../../db/schema";
import { logger } from "../../log";
import type { Tmdb } from "../tmdb";
import type { CatalogueImporter } from "./importer";

const log = logger("anime-seasons");

const HOUR = 60 * 60_000;
/** Shows one grouping run takes: no AniList, a few statements each (and TMDB's names for one that moves). */
const GROUP_LIMIT = 50;
/** Titles one fetching run takes: their AniList entries are asked together, 50 a request. */
const FETCH_LIMIT = 25;
/** How long a run holds the rows it took: another run (another server's) leaves them alone meanwhile. */
const CLAIM_MS = 10 * 60_000;
/** A step that failed this many times is let go: grouping, for fetching anyway; fetching, for good. */
const MAX_ATTEMPTS = 3;

/** The two steps: grouping a show's seasons (animeSeasons), then fetching its entries (animeEntries). */
export type AnimeStep = "group" | "fetch";

export interface AnimeRun {
  /** Titles taken from the queue. */
  titles: number;
  /** Shows whose seasons were grouped anew (grouping). */
  grouped?: number;
  /** AniList and Kitsu entries fetched (fetching). */
  fetched?: number;
  /** Titles that failed, to be tried again later (or let go after MAX_ATTEMPTS). */
  failed: number;
  /** Still queued for this step. */
  left: number;
}

type Claimed = { title_id: string; queued_at: string | number; attempts: number };

/**
 * The anime jobs' queue. A TMDB title is written with TMDB's seasons as they are, and its
 * anime entries (from the anime id list) linked to them; it's queued here when it's brought
 * in or TMDB adds a season (to be grouped, `regroup`), and when a refresh finds its AniList
 * or Kitsu entries due (to be fetched).
 *
 * Two jobs work it, so grouping never waits for AniList:
 * - `animeSeasons` (woken two seconds after a title's queued) groups up to GROUP_LIMIT shows
 *   in their release seasons (`groupAnime`): the anime id list, the database and TMDB, no
 *   AniList. Until then a show's seasons are TMDB's.
 * - `animeEntries` (woken five seconds after, and when grouping's done, so titles brought in
 *   together are one run) fetches up to FETCH_LIMIT grouped titles' entries, AniList's for
 *   all of them in one request (`fetchAnime`). A title waiting to be grouped isn't taken.
 *
 * A run takes its rows (`FOR UPDATE SKIP LOCKED`), so runs on other servers take others; a
 * title asked for again while a run has it is done again by the next.
 */
export class AnimeSeasons {
  constructor(
    private readonly db: Db,
    private readonly importer: Pick<CatalogueImporter, "groupAnime" | "fetchAnime">,
  ) {}

  /** Whether a title is waiting for `step` (not to be tried again later, nor taken by a run). */
  async due(step: AnimeStep): Promise<boolean> {
    const [row] = rowsOf<{ due: boolean }>(
      await this.db.execute(sql`SELECT EXISTS (SELECT 1 FROM catalogue_anime_queue WHERE regroup = ${step === "group"} AND next_try_at <= ${Date.now()}) AS due`),
    );
    return !!row?.due;
  }

  /** How many titles are queued for `step`. */
  async left(step: AnimeStep): Promise<number> {
    const [held] = await this.db
      .select({ n: count() })
      .from(queue)
      .where(eq(queue.regroup, step === "group"));
    return held?.n ?? 0;
  }

  /** Groups up to `limit` queued shows, oldest first, with `tmdb` (for their seasons' names). */
  async group(tmdb: Tmdb | undefined, opts: { limit?: number; progress?: (done: number, total: number, label?: string) => void } = {}): Promise<AnimeRun> {
    return this.step("group", opts.limit ?? GROUP_LIMIT, opts.progress, async (ids) => {
      const done = await this.importer.groupAnime(ids, tmdb);
      return { failed: done.failed, run: { grouped: done.grouped } };
    });
  }

  /** Fetches the entries of up to `limit` grouped titles, oldest first. */
  async fetch(tmdb: Tmdb | undefined, opts: { limit?: number; progress?: (done: number, total: number, label?: string) => void } = {}): Promise<AnimeRun> {
    return this.step("fetch", opts.limit ?? FETCH_LIMIT, opts.progress, async (ids) => {
      const done = await this.importer.fetchAnime(ids, tmdb);
      return { failed: [], run: { fetched: done.fetched } };
    });
  }

  private async step(
    step: AnimeStep,
    limit: number,
    progress: ((done: number, total: number, label?: string) => void) | undefined,
    work: (titleIds: string[]) => Promise<{ failed: string[]; run: Partial<AnimeRun> }>,
  ): Promise<AnimeRun> {
    const started = Date.now();
    const claimedUntil = started + CLAIM_MS;
    const regroup = step === "group";
    const claimed = rowsOf<Claimed>(
      await this.db.execute(sql`
        UPDATE catalogue_anime_queue SET next_try_at = ${claimedUntil}
        WHERE title_id IN (
          SELECT title_id FROM catalogue_anime_queue WHERE regroup = ${regroup} AND next_try_at <= ${started}
          ORDER BY queued_at LIMIT ${limit} FOR UPDATE SKIP LOCKED
        )
        RETURNING title_id, queued_at, attempts`),
    );
    if (!claimed.length) return { titles: 0, failed: 0, left: await this.left(step) };
    progress?.(0, claimed.length, regroup ? "Grouping anime seasons" : "Fetching anime entries");
    let failed: string[];
    let run: Partial<AnimeRun> = {};
    try {
      ({ failed, run } = await work(claimed.map((r) => r.title_id)));
    } catch (err) {
      // The anime id list isn't available, say: they all wait.
      log.warn(regroup ? "Couldn't group anime seasons" : "Couldn't fetch anime entries", err);
      failed = claimed.map((r) => r.title_id);
    }
    const done = claimed.filter((r) => !failed.includes(r.title_id));
    if (done.length) {
      const asked = sql.join(
        done.map((r) => sql`(${r.title_id}::uuid, ${Number(r.queued_at)}::bigint)`),
        sql`, `,
      );
      // Done, unless asked for again meanwhile: then free for the next run. Grouped: on to fetching.
      if (regroup) {
        await this.db.execute(sql`
          UPDATE catalogue_anime_queue q SET regroup = false, attempts = 0, next_try_at = 0 FROM (VALUES ${asked}) AS d(title_id, queued_at)
          WHERE q.title_id = d.title_id AND q.queued_at = d.queued_at`);
      } else {
        await this.db.execute(sql`
          DELETE FROM catalogue_anime_queue q USING (VALUES ${asked}) AS d(title_id, queued_at)
          WHERE q.title_id = d.title_id AND q.queued_at = d.queued_at`);
      }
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
      const where = eq(queue.titleId, row.title_id);
      if (attempts < MAX_ATTEMPTS) await this.db.update(queue).set({ attempts, nextTryAt: Date.now() + HOUR * 2 ** (attempts - 1) }).where(where);
      // Never grouped: its entries are fetched into TMDB's seasons anyway.
      else if (regroup) await this.db.update(queue).set({ regroup: false, attempts: 0, nextTryAt: 0 }).where(where);
      else await this.db.delete(queue).where(where);
    }
    const out: AnimeRun = { titles: claimed.length, ...run, failed: failed.length, left: await this.left(step) };
    log.info(
      regroup
        ? `Anime seasons: ${out.titles} shows, ${out.grouped ?? 0} grouped${out.failed ? `, ${out.failed} failed` : ""}; ${out.left} to group`
        : `Anime entries: ${out.titles} titles, ${out.fetched ?? 0} entries fetched${out.failed ? `, ${out.failed} failed` : ""}; ${out.left} to fetch`,
    );
    return out;
  }
}
