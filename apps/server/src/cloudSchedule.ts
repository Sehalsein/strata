import type { DeploymentProfile } from "./profile";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type Capability = { [K in keyof DeploymentProfile]: DeploymentProfile[K] extends boolean ? K : never }[keyof DeploymentProfile];

export interface JobSchedule {
  /** Only on a server that has this (local folders, its own state, self-update). */
  needs?: Capability;
  /** In-process timers (Bun): how often, and the first run after starting. */
  everyMs: number | ((settings: { scanIntervalMinutes: number }) => number);
  firstAfterMs: number;
  /** Cloudflare Cron Triggers (Workers), in UTC. Every expression must be in deploy/cloudflare/wrangler.jsonc. */
  cron?: string;
}

/**
 * Every scheduled job, once: what it needs, how often it runs on timers, and which Cron
 * Trigger runs it on Workers. (The jobs' bodies are in services.ts; a job missing here
 * runs when something needs it, or when asked.) test/cloudSchedule.test.ts checks the
 * crons against wrangler.jsonc.
 */
export const JOB_SCHEDULE: Record<string, JobSchedule> = {
  scanLocal: { needs: "localMedia", everyMs: (s) => Math.max(1, s.scanIntervalMinutes) * MINUTE, firstAfterMs: 5_000 },
  checkUpdates: { needs: "selfUpdate", everyMs: 6 * 60 * MINUTE, firstAfterMs: 60_000 },
  backupDatabase: { needs: "localState", everyMs: DAY, firstAfterMs: 20 * MINUTE },
  // The bundled database has no autovacuum: without fresh statistics its planner guesses
  // row counts, and the catalogue's reads take the wrong index (Neon analyzes on its own).
  // Looked at often, since a new server's catalogue goes from empty to thousands of titles
  // in its first minutes; only tables that changed enough are analyzed (db/statistics.ts).
  analyzeDatabase: { needs: "localState", everyMs: MINUTE, firstAfterMs: 5_000 },
  // The daily one runs with a rails run (00:41), while the database is awake for it anyway.
  // TODO(next release): remove pruneCatalogCache with api_cache (v1's TMDB answers). It also
  // drops v2's lists and searches two weeks unused (CatalogueReader.prune): give that a
  // home first (when a list or search is kept, say).
  pruneCatalogCache: { everyMs: DAY, firstAfterMs: 15 * MINUTE, cron: "41 0 * * *" },
  // Every 6 hours: everyone's rails for each region, and each person's recommendations.
  buildRails: { everyMs: 6 * 60 * MINUTE, firstAfterMs: 20_000, cron: "41 */6 * * *" },
};

/**
 * Jobs woken by what needs them, not run on a schedule: catalogueSimilar, when fetching or
 * refreshing a title (or building the rails) queues titles for it; animeSeasons and
 * animeEntries, when an anime title is brought in or refreshed (its seasons grouped, then
 * its AniList and Kitsu entries fetched, many titles a run); refreshAnimeIds, when an anime
 * lookup misses and the anime id list kept is a day old. On Bun they run in process;
 * on Workers in the WokenJobs object (src/worker.ts), with an alarm's own time (the list is
 * a 10+ MB download).
 */
export const WOKEN_JOBS = ["catalogueSimilar", "animeSeasons", "animeEntries", "refreshAnimeIds"];

/**
 * The WokenJobs object a woken job runs in, by name. An object runs its jobs one at a time:
 * animeSeasons (no AniList) has one of its own, so a show's grouping never waits behind a
 * run that's waiting its turn at AniList; the jobs that ask AniList share one, so they never
 * ask it at once.
 */
export const wokenObjectOf = (job: string) => (job === "animeSeasons" ? "animeSeasons" : "jobs");

/** Which jobs each Cron Trigger runs (src/worker.ts). */
export const CRON_JOBS: Record<string, string[]> = {};
for (const [name, { cron }] of Object.entries(JOB_SCHEDULE)) if (cron) (CRON_JOBS[cron] ??= []).push(name);

/** The next time `cron` fires after `now`: the forms above, "*\/N * * * *", "M *\/N * * *" and "M H * * *". */
export function nextCronRun(cron: string, now = Date.now()): number | undefined {
  const [min, hour] = cron.split(" ");
  const every = /^\*\/(\d+)$/.exec(min ?? "");
  if (every && hour === "*") {
    const step = Number(every[1]) * 60_000;
    return Math.floor(now / step) * step + step;
  }
  const everyHours = /^\*\/(\d+)$/.exec(hour ?? "");
  if (/^\d+$/.test(min ?? "") && everyHours) {
    // Hours 0, N, 2N… of each day (UTC), today's or tomorrow's.
    const d = new Date(now);
    for (let day = 0; day < 2; day++) {
      for (let h = 0; h < 24; h += Number(everyHours[1])) {
        const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + day, h, Number(min));
        if (t > now) return t;
      }
    }
    return undefined;
  }
  if (/^\d+$/.test(min ?? "") && /^\d+$/.test(hour ?? "")) {
    const d = new Date(now);
    const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(hour), Number(min));
    return at > now ? at : at + 24 * 60 * 60_000;
  }
  return undefined;
}

/** A cloud job's next scheduled run, if a cron runs it. */
export function nextScheduledRun(job: string, now = Date.now()): number | undefined {
  const runs = Object.entries(CRON_JOBS)
    .filter(([, jobs]) => jobs.includes(job))
    .map(([cron]) => nextCronRun(cron, now))
    .filter((t): t is number => t !== undefined);
  return runs.length ? Math.min(...runs) : undefined;
}
