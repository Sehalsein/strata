import { formatRef, targetRef, type TitleSource } from "./ref";

/**
 * A person's watching in numbers, from their progress rows: time watched, films and
 * episodes finished, by month, and the shows they watched most. Pure: the catalog adds
 * the cards and genres.
 *
 * Progress keeps one row per movie or episode (as of its last play), so a rewatch counts
 * once, and a title's time falls in the month it was last played.
 */

/** One progress row, as far as stats care. */
export interface StatsRow {
  mediaType: "movie" | "episode";
  source: TitleSource;
  titleId: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  updatedAt: number;
}

/** A play shorter than this (a trailer's worth, a mis-tap) isn't counted. */
const MIN_COUNTED_MS = 60_000;
const MINUTE = 60_000;

export interface StatsTotals {
  minutes: number;
  movies: number;
  episodes: number;
  shows: number;
}

export interface WatchStats {
  allTime: StatsTotals;
  /** This calendar year (UTC). */
  thisYear: StatsTotals & { year: number };
  /** The last 12 months, oldest first: "2026-11". */
  byMonth: { month: string; minutes: number }[];
  /** Shows by time watched, most first (refs; the catalog makes the cards). */
  topShows: { ref: string; minutes: number; episodes: number }[];
  /** Titles by time watched, most first: what the genres are drawn from. */
  topTitles: { ref: string; minutes: number }[];
}

/** How much of a row was watched: all of it once finished. */
export const watchedMs = (r: StatsRow) => (r.completed ? r.durationMs : Math.min(r.positionMs, r.durationMs || r.positionMs));

const counted = (r: StatsRow) => r.completed || r.positionMs >= MIN_COUNTED_MS;

function totals(rows: StatsRow[]): StatsTotals {
  let ms = 0;
  let movies = 0;
  let episodes = 0;
  const shows = new Set<string>();
  for (const r of rows) {
    ms += watchedMs(r);
    if (r.mediaType === "movie") {
      if (r.completed) movies++;
    } else {
      if (r.completed) episodes++;
      shows.add(formatRef(targetRef(r)));
    }
  }
  return { minutes: Math.round(ms / MINUTE), movies, episodes, shows: shows.size };
}

const monthOf = (at: number) => new Date(at).toISOString().slice(0, 7);

export function watchStats(all: StatsRow[], now = Date.now(), top = 5): WatchStats {
  const rows = all.filter(counted);
  const year = new Date(now).getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);

  const months: string[] = [];
  const d = new Date(now);
  for (let i = 11; i >= 0; i--) months.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  const perMonth = new Map(months.map((m) => [m, 0]));
  for (const r of rows) {
    const m = monthOf(r.updatedAt);
    if (perMonth.has(m)) perMonth.set(m, perMonth.get(m)! + watchedMs(r));
  }

  const byTitle = new Map<string, { ms: number; episodes: number; show: boolean }>();
  for (const r of rows) {
    const ref = formatRef(targetRef(r));
    const t = byTitle.get(ref) ?? { ms: 0, episodes: 0, show: r.mediaType === "episode" };
    t.ms += watchedMs(r);
    if (r.mediaType === "episode" && r.completed) t.episodes++;
    byTitle.set(ref, t);
  }
  const ranked = [...byTitle.entries()].sort((a, b) => b[1].ms - a[1].ms);

  return {
    allTime: totals(rows),
    thisYear: { year, ...totals(rows.filter((r) => r.updatedAt >= yearStart)) },
    byMonth: months.map((month) => ({ month, minutes: Math.round(perMonth.get(month)! / MINUTE) })),
    topShows: ranked
      .filter(([, t]) => t.show)
      .slice(0, top)
      .map(([ref, t]) => ({ ref, minutes: Math.round(t.ms / MINUTE), episodes: t.episodes })),
    topTitles: ranked.slice(0, 30).map(([ref, t]) => ({ ref, minutes: Math.round(t.ms / MINUTE) })),
  };
}

/** Genres weighted by the minutes of the titles that have them, most first. */
export function topGenres(titles: { minutes: number; genres: string[] }[], limit = 5): { name: string; minutes: number }[] {
  const by = new Map<string, number>();
  for (const t of titles) for (const g of t.genres) by.set(g, (by.get(g) ?? 0) + t.minutes);
  return [...by.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, minutes]) => ({ name, minutes }));
}
