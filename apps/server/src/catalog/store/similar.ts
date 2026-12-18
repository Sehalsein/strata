import { and, asc, count, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { rowsOf, type Db } from "../../db";
import { animeRelations, catalogueSimilarQueue as queue, credits, people, titleLinks, titles } from "../../db/schema";
import type { LeaseStore } from "../../leases";
import { logger } from "../../log";
import { TmdbError, type Tmdb } from "../tmdb";
import type { AnilistTitle } from "../anime/anilist";
import type { CatalogueImporter } from "./importer";

const log = logger("similar-titles");

const HOUR = 60 * 60_000;
/** Two steps of "similar to" from a title someone opened, and no further. */
export const MAX_LEVEL = 2;
/** Titles one run fills, at most (each is a request a season and a person too). */
const RUN_LIMIT = 15;
/** Related anime one run brings in from AniList, at most. */
const RELATED_LIMIT = 10;
/** A run starts no fill after this long. */
const RUN_BUDGET_MS = 90_000;
/** The cast a title page shows, top-billed first: their own pages are filled with the title. */
const CAST_SHOWN = 20;
/** The crew a title page shows (as service.ts's CREW_JOBS): their own pages too. */
const CREW_SHOWN = ["Creator", "Director", "Screenplay", "Writer", "Story", "Novel", "Characters"];
/** A fill that failed this many times is let go. */
const MAX_ATTEMPTS = 3;
/** Failures in a row that end a run (TMDB down, or the key refused): the rest wait for the next. */
const FAILURES_IN_A_ROW = 3;
/** The queue grows to this many at most: past it, nothing more is queued until it's worked down. */
const QUEUE_MAX = 20_000;
/** How long a run holds the rows it took: another run (another server's) leaves them alone meanwhile. */
const CLAIM_MS = 10 * 60_000;
/** How long one fill holds a title's (or a person's) fetch lease: longer than a fill takes. */
const LEASE_MS = 2 * 60_000;

export interface SimilarRun {
  /** Titles brought in. */
  filled: number;
  /** Fills that failed, to be tried again later (or let go after MAX_ATTEMPTS). */
  failed: number;
  /** Queued titles let go: TMDB hasn't them, or they aren't TMDB's. */
  dropped: number;
  /** Still queued. */
  left: number;
  /** Related anime brought in from AniList (`relate`), when any were. */
  related?: number;
}

/**
 * Grows the catalogue from what people open. A title brought in or refreshed has its
 * similar titles (TMDB's recommendations, kept as stubs by the importer) queued, and the
 * `catalogueSimilar` job woken (no schedule: nothing queued, nothing runs). It fills them, a
 * batch a run and another batch a minute on while more is due, and queues theirs: two
 * steps from the title someone opened (`level` 1, then 2), and no further. A similar title that's filled
 * already isn't fetched again, but its own similar titles are queued as if it had been.
 *
 * A fill is everything a title page shows: its details, credits, pictures, videos,
 * ratings, translations and outside ids; a show's every season and episode; an anime's
 * AniList and Kitsu entries; and the own pages (biography, other credits) of the people
 * it shows, the top-billed cast and the makers, those not filled yet. Fills are quiet:
 * skip times wait until someone opens or plays the title (they come from free,
 * crowd-sourced sites, not asked about titles nobody watches), and nothing is queued by
 * the importer's listeners.
 *
 * Nothing is fetched twice: only stubs are queued, and a row is a title once; a run takes
 * its rows (`FOR UPDATE SKIP LOCKED`), so runs on other servers take others; a title
 * filled since it was queued isn't fetched again, nor a person whose page is filled; and
 * each fill holds the same fetch leases (`fetch_leases`) as a request for that title or
 * person (reader.ts), so one being fetched for someone right now is left to that fetch.
 */
export class SimilarTitles {
  constructor(
    private readonly db: Db,
    private readonly importer: Pick<CatalogueImporter, "fromTmdb" | "refresh" | "fromTmdbPerson" | "fromAnilist" | "anilistTitles">,
    private readonly leases: LeaseStore,
  ) {}

  /**
   * Queues the similar titles of one that's `level` steps from a title someone opened (0:
   * that title), those not filled yet: one step further. Those filled already are a step
   * along, so theirs are queued a step further again, while that's within MAX_LEVEL. How
   * many were queued (or moved nearer).
   */
  async queueFrom(titleId: string, level = 0): Promise<number> {
    if (level >= MAX_LEVEL) return 0;
    const [held] = await this.db.select({ n: count() }).from(queue);
    if ((held?.n ?? 0) >= QUEUE_MAX) return 0;
    let queued = await this.queue(sql`
      SELECT r.recommended_id, ${level + 1}::smallint FROM recommendations r
      JOIN titles t ON t.id = r.recommended_id AND t.details_at IS NULL AND NOT t.adult
      WHERE r.title_id = ${titleId}`);
    if (level + 2 <= MAX_LEVEL) {
      queued += await this.queue(sql`
        SELECT r2.recommended_id, ${level + 2}::smallint FROM recommendations r1
        JOIN titles t1 ON t1.id = r1.recommended_id AND t1.details_at IS NOT NULL
        JOIN recommendations r2 ON r2.title_id = r1.recommended_id
        JOIN titles t2 ON t2.id = r2.recommended_id AND t2.details_at IS NULL AND NOT t2.adult
        WHERE r1.title_id = ${titleId}`);
    }
    return queued;
  }

  /**
   * Titles on the rails (the buildRails job's): the crawl starts from them as from a title
   * someone opened. One not filled yet is queued itself (level 0: filled first, then its
   * similar titles and theirs); one filled already has its similar titles queued, two steps
   * out, as `queueFrom`. How many were queued (or moved nearer).
   */
  async queueFromRails(titleIds: string[]): Promise<number> {
    const ids = [...new Set(titleIds)];
    if (!ids.length) return 0;
    const [held] = await this.db.select({ n: count() }).from(queue);
    if ((held?.n ?? 0) >= QUEUE_MAX) return 0;
    const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
    let queued = await this.queue(sql`
      SELECT t.id, 0::smallint FROM titles t WHERE t.id IN (${list}) AND t.details_at IS NULL AND NOT t.adult`);
    queued += await this.queue(sql`
      SELECT r.recommended_id, 1::smallint FROM recommendations r
      JOIN titles t ON t.id = r.recommended_id AND t.details_at IS NULL AND NOT t.adult
      WHERE r.title_id IN (${list})`);
    queued += await this.queue(sql`
      SELECT r2.recommended_id, 2::smallint FROM recommendations r1
      JOIN titles t1 ON t1.id = r1.recommended_id AND t1.details_at IS NOT NULL
      JOIN recommendations r2 ON r2.title_id = r1.recommended_id
      JOIN titles t2 ON t2.id = r2.recommended_id AND t2.details_at IS NULL AND NOT t2.adult
      WHERE r1.title_id IN (${list})`);
    return queued;
  }

  /** Queues `found` (title, level) rows; one already queued keeps the nearer level. */
  private async queue(found: SQL): Promise<number> {
    const done = await this.db.execute(sql`
      INSERT INTO catalogue_similar_queue (title_id, level, queued_at)
      SELECT DISTINCT ON (id) id, level, ${Date.now()} FROM (${found}) AS found(id, level) ORDER BY id, level
      ON CONFLICT (title_id) DO UPDATE SET level = LEAST(catalogue_similar_queue.level, EXCLUDED.level)
      WHERE EXCLUDED.level < catalogue_similar_queue.level
      RETURNING title_id`);
    return rowsOf(done).length;
  }

  /** Brings a title in whole: TMDB's details with every season, its other sites, and the people it shows. */
  private async fill(tmdb: Tmdb, titleId: string, kind: "movie" | "show", tmdbId: number) {
    await this.importer.fromTmdb(tmdb, kind, tmdbId, { seasons: kind === "show" ? "all" : "none", quiet: true });
    // TMDB's details linked its other sites (an anime's AniList and Kitsu entries): they're due, so fetched now.
    const { failed } = await this.importer.refresh(titleId, tmdb, { quiet: true });
    for (const f of failed) log.debug(`Couldn't fill ${f.link} of a similar title: ${f.message}`);
    // One being fetched for someone right now is left to that fetch.
    for (const personTmdbId of await this.peopleToFill(titleId)) {
      await this.holding([`person:${personTmdbId}`], () => this.importer.fromTmdbPerson(tmdb, personTmdbId)).catch((err) => log.debug(`Couldn't fill person ${personTmdbId}`, err));
    }
  }

  /** TMDB's ids of the people a title page shows whose own pages aren't filled yet. */
  private async peopleToFill(titleId: string): Promise<number[]> {
    const rows = await this.db
      .selectDistinct({ tmdbId: titleLinks.sourceId })
      .from(credits)
      .innerJoin(people, eq(people.id, credits.personId))
      .innerJoin(titleLinks, and(eq(titleLinks.personId, people.id), eq(titleLinks.source, "tmdb_person")))
      .where(and(eq(credits.titleId, titleId), isNull(people.detailsAt), or(and(eq(credits.role, "cast"), lt(credits.ord, CAST_SHOWN)), and(eq(credits.role, "crew"), inArray(credits.job, CREW_SHOWN)))));
    return rows.map((r) => Number(r.tmdbId));
  }

  /**
   * Whether anything is due now: a queued title not waiting to be tried again (nor taken by
   * a run), or a related anime to bring in.
   */
  async due(): Promise<boolean> {
    const now = Date.now();
    const [row] = rowsOf<{ due: boolean }>(
      await this.db.execute(sql`
        SELECT EXISTS (SELECT 1 FROM catalogue_similar_queue WHERE next_try_at <= ${now})
          OR EXISTS (SELECT 1 FROM anime_relations WHERE related_title_id IS NULL AND tries < ${MAX_ATTEMPTS} AND next_try_at <= ${now}) AS due`),
    );
    return !!row?.due;
  }

  /** How many titles are queued. */
  async left(): Promise<number> {
    const [held] = await this.db.select({ n: count() }).from(queue);
    return held?.n ?? 0;
  }

  /**
   * Fills queued titles with `tmdb`, nearest level first, then oldest: at most `limit`, and
   * none started after `budgetMs`. Each filled at level 1 has its own queued at level 2.
   */
  async run(tmdb: Tmdb, opts: { limit?: number; budgetMs?: number; progress?: (done: number, total: number, label?: string) => void } = {}): Promise<SimilarRun> {
    const started = Date.now();
    const claimedUntil = started + CLAIM_MS;
    // Taken for this run: no other run (on another server) takes them meanwhile.
    const claimed = rowsOf<{ title_id: string }>(
      await this.db.execute(sql`
        UPDATE catalogue_similar_queue SET next_try_at = ${claimedUntil}
        WHERE title_id IN (
          SELECT title_id FROM catalogue_similar_queue WHERE next_try_at <= ${started}
          ORDER BY level, queued_at LIMIT ${opts.limit ?? RUN_LIMIT} FOR UPDATE SKIP LOCKED
        )
        RETURNING title_id`),
    ).map((r) => r.title_id);
    const rows = claimed.length
      ? await this.db
          .select({ titleId: queue.titleId, level: queue.level, attempts: queue.attempts, kind: titles.kind, detailsAt: titles.detailsAt, source: titleLinks.source, tmdbId: titleLinks.sourceId })
          .from(queue)
          .innerJoin(titles, eq(titles.id, queue.titleId))
          .leftJoin(titleLinks, and(eq(titleLinks.titleId, queue.titleId), sql`${titleLinks.source} = CASE WHEN ${titles.kind} = 'movie' THEN 'tmdb_movie' ELSE 'tmdb_show' END`))
          .where(inArray(queue.titleId, claimed))
          .orderBy(asc(queue.level), asc(queue.queuedAt))
      : [];
    const run: SimilarRun = { filled: 0, failed: 0, dropped: 0, left: 0 };
    const handled = new Set<string>();
    let inARow = 0;
    for (const [i, row] of rows.entries()) {
      if (Date.now() - started > (opts.budgetMs ?? RUN_BUDGET_MS) || inARow >= FAILURES_IN_A_ROW) break;
      opts.progress?.(i, rows.length, "Filling similar titles");
      handled.add(row.titleId);
      const done = () => this.db.delete(queue).where(eq(queue.titleId, row.titleId));
      try {
        // Filled since it was queued (someone opened it): only its similar titles are left to queue.
        if (row.detailsAt === null) {
          if (!row.tmdbId) {
            await done();
            run.dropped++;
            continue;
          }
          // Being fetched for someone right now: theirs is the fetch. The row waits for the next run, which finds it filled.
          const filled = await this.holding([`title:${row.titleId}`, `title:${row.source}:${row.tmdbId}`], () => this.fill(tmdb, row.titleId, row.kind, Number(row.tmdbId)));
          if (!filled) continue;
          run.filled++;
        }
        await this.queueFrom(row.titleId, row.level);
        await done();
        inARow = 0;
      } catch (err) {
        if (err instanceof TmdbError && (err.status === 404 || err.status === 400)) {
          await done();
          run.dropped++;
          continue;
        }
        inARow++;
        run.failed++;
        log.debug(`Couldn't fill similar title ${row.titleId}`, err);
        const attempts = row.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) await done();
        else await this.db.update(queue).set({ attempts, nextTryAt: Date.now() + HOUR * 2 ** (attempts - 1) }).where(eq(queue.titleId, row.titleId));
      }
    }
    // Taken but not reached (out of time, or stopped): free for the next run.
    const unreached = claimed.filter((id) => !handled.has(id));
    if (unreached.length) await this.db.update(queue).set({ nextTryAt: 0 }).where(and(inArray(queue.titleId, unreached), eq(queue.nextTryAt, claimedUntil)));
    if (Date.now() - started < (opts.budgetMs ?? RUN_BUDGET_MS) && inARow < FAILURES_IN_A_ROW) {
      const related = await this.relate(tmdb, started + (opts.budgetMs ?? RUN_BUDGET_MS));
      if (related) run.related = related;
    }
    run.left = await this.left();
    if (run.filled || run.failed || run.related) log.info(`Similar titles: ${run.filled} filled, ${run.failed} failed, ${run.left} queued${run.related ? `; ${run.related} related anime brought in` : ""}`);
    return run;
  }

  /**
   * Related anime (`anime_relations`, kept by the importer from AniList) the catalogue hasn't
   * got: brought in from AniList, a batch a run, so a title page's Related row is the
   * catalogue's. Ones brought in since by anything else are pointed at first. How many were
   * brought in.
   */
  private async relate(tmdb: Tmdb, until: number): Promise<number> {
    await this.db.execute(sql`
      UPDATE anime_relations r SET related_title_id = l.title_id FROM title_links l
      WHERE r.related_title_id IS NULL AND l.source = 'anilist' AND l.source_id = r.anilist_id::text AND l.title_id IS NOT NULL`);
    const now = Date.now();
    const ids = rowsOf<{ anilist_id: number }>(
      await this.db.execute(sql`
        UPDATE anime_relations SET next_try_at = ${now + CLAIM_MS}
        WHERE related_title_id IS NULL AND anilist_id IN (
          SELECT anilist_id FROM anime_relations WHERE related_title_id IS NULL AND tries < ${MAX_ATTEMPTS} AND next_try_at <= ${now}
          GROUP BY anilist_id ORDER BY min(position) LIMIT ${RELATED_LIMIT})
        RETURNING anilist_id`),
    ).map((r) => r.anilist_id);
    let brought = 0;
    const wanted = [...new Set(ids)];
    // AniList's answers for the batch, in one request rather than one each.
    const asked = wanted.length > 1 ? await this.importer.anilistTitles(wanted) : new Map<number, AnilistTitle>();
    for (const anilistId of wanted) {
      if (Date.now() > until) break;
      const open = and(eq(animeRelations.anilistId, anilistId), isNull(animeRelations.relatedTitleId));
      try {
        const titleId = await this.importer.fromAnilist(anilistId, tmdb, 0, asked.get(anilistId));
        await this.db.update(animeRelations).set({ relatedTitleId: titleId }).where(open);
        brought++;
      } catch (err) {
        log.debug(`Couldn't bring in related anime ${anilistId}`, err);
        await this.db
          .update(animeRelations)
          .set({ tries: sql`${animeRelations.tries} + 1`, nextTryAt: sql`${Date.now()} + ${HOUR} * power(2, ${animeRelations.tries})::bigint` })
          .where(open);
      }
    }
    return brought;
  }

  /**
   * Runs `work` holding every one of `keys`' fetch leases; false, and nothing run, when
   * another holds any of them (something's fetching it).
   */
  private async holding(keys: string[], work: () => Promise<unknown>): Promise<boolean> {
    const holder = crypto.randomUUID();
    const taken: string[] = [];
    try {
      for (const key of keys) {
        if (!(await this.leases.acquire(key, holder, LEASE_MS))) return false;
        taken.push(key);
      }
      await work();
      return true;
    } finally {
      for (const key of taken) await this.leases.release(key, holder).catch((err) => log.warn(`Couldn't release ${key}`, err));
    }
  }
}
