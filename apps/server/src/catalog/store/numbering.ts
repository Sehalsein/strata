import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../../db";
import { files, seasonNumbering, seasons } from "../../db/schema";
import type { AnimeEntry } from "../anime/ids";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * One stretch of a TMDB season that is one of the catalogue's seasons: TMDB's episodes
 * after `shift`, up to where the next stretch of that season starts, are our season
 * `season` from its episode 1.
 */
export interface SeasonPart {
  tmdbSeason: number;
  shift: number;
  season: number;
}

/**
 * Where a TMDB show's episodes go when the catalogue numbers an anime by its release
 * seasons rather than by TMDB's. TMDB often keeps a show's later seasons in its season 1:
 * Frieren's three seasons are TMDB's season 1, episodes 1–28, 29–38 and 39 on. The anime
 * id list says where each release season starts. A TMDB season it doesn't split is ours
 * of the same number; specials stay specials.
 */
export class ReleaseLayout {
  readonly parts: SeasonPart[];

  constructor(parts: SeasonPart[]) {
    this.parts = [...parts].sort((a, b) => a.tmdbSeason - b.tmdbSeason || a.shift - b.shift);
  }

  /** The stretches of TMDB season `n`, in order: just the season itself when the layout doesn't split it (none when its number is another's). */
  partsOf(n: number): SeasonPart[] {
    const own = this.parts.filter((p) => p.tmdbSeason === n);
    if (own.length) return own;
    return this.parts.some((p) => p.season === n) ? [] : [{ tmdbSeason: n, shift: 0, season: n }];
  }

  /** Our season and episode for TMDB's; null when the layout has no place for it. */
  place(season: number, episode: number): { season: number; episode: number } | null {
    let at: SeasonPart | undefined;
    for (const p of this.partsOf(season)) if (p.shift < episode) at = p;
    return at ? { season: at.season, episode: episode - at.shift } : null;
  }

  /** TMDB's season and episode for ours. */
  tmdb(season: number, episode: number): { season: number; episode: number } {
    const part = this.parts.find((p) => p.season === season);
    return part ? { season: part.tmdbSeason, episode: episode + part.shift } : { season, episode };
  }

  /** The TMDB season our season `n` is (part of). */
  tmdbSeasonOf(n: number): number {
    return this.parts.find((p) => p.season === n)?.tmdbSeason ?? n;
  }

  same(other: ReleaseLayout | null): boolean {
    return !!other && other.parts.length === this.parts.length && this.parts.every((p, i) => p.tmdbSeason === other.parts[i]!.tmdbSeason && p.shift === other.parts[i]!.shift && p.season === other.parts[i]!.season);
  }
}

/** A season's name when no source has one. */
export const seasonName = (n: number) => (n === 0 ? "Specials" : `Season ${n}`);

/** TMDB's own seasons, as the parts of a layout that changes nothing. */
export const ownSeason = (n: number): SeasonPart[] => [{ tmdbSeason: n, shift: 0, season: n }];

/**
 * The release layout the anime id list gives a TMDB show (its entries) with these TMDB
 * seasons; null when the show's seasons are TMDB's, or when the list's seasons can't be
 * laid over TMDB's without two landing in one place (then TMDB's stand).
 */
export function releaseLayout(entries: AnimeEntry[], tmdbSeasons: number[]): ReleaseLayout | null {
  const parts: SeasonPart[] = [];
  for (const e of entries) {
    // Specials and entries numbered straight through the show keep TMDB's numbers.
    if (!e.tmdbSeason || !e.tvdbSeason) continue;
    const shift = e.tmdbOffset - (e.tvdbOffset ?? 0);
    // A release season TMDB starts partway through: two of TMDB's would be one of ours.
    if (shift < 0) return null;
    if (!parts.some((p) => p.tmdbSeason === e.tmdbSeason && p.shift === shift && p.season === e.tvdbSeason)) parts.push({ tmdbSeason: e.tmdbSeason, shift, season: e.tvdbSeason });
  }
  if (parts.every((p) => p.season === p.tmdbSeason && p.shift === 0)) return null;
  // A season split from its second stretch on starts as itself; one the list doesn't mention stays as it is.
  const split = new Set(parts.map((p) => p.tmdbSeason));
  for (const n of split) if (!parts.some((p) => p.tmdbSeason === n && p.shift === 0)) parts.push({ tmdbSeason: n, shift: 0, season: n });
  for (const n of new Set(tmdbSeasons)) if (n > 0 && !split.has(n)) parts.push({ tmdbSeason: n, shift: 0, season: n });
  // Each of our seasons is one stretch of TMDB's, and no stretch is two of ours.
  const seasonsSeen = new Set<number>();
  const starts = new Set<string>();
  for (const p of parts) {
    if (seasonsSeen.has(p.season) || starts.has(`${p.tmdbSeason}:${p.shift}`)) return null;
    seasonsSeen.add(p.season);
    starts.add(`${p.tmdbSeason}:${p.shift}`);
  }
  return new ReleaseLayout(parts);
}

/** The release layout a title follows, as kept; null when its seasons are TMDB's. */
export async function storedLayout(tx: Tx | Db, titleId: string): Promise<ReleaseLayout | null> {
  const rows = await tx
    .select({ season: seasons.seasonNumber, ext: seasonNumbering.extSeason, shift: seasonNumbering.episodeOffset })
    .from(seasonNumbering)
    .innerJoin(seasons, eq(seasons.id, seasonNumbering.seasonId))
    .where(and(eq(seasons.titleId, titleId), eq(seasonNumbering.provider, "tmdb")));
  const parts = rows.flatMap((r) => (r.ext !== null ? [{ tmdbSeason: r.ext, shift: r.shift, season: r.season }] : []));
  return parts.length ? new ReleaseLayout(parts) : null;
}

/**
 * Keeps the layout a title follows: a row for each of its seasons (made if it hasn't one,
 * as for a release season TMDB has no episodes of yet), none when it follows TMDB's.
 * Library files matched to its episodes are numbered anew. Whether that changed.
 */
export async function keepLayout(tx: Tx, titleId: string, layout: ReleaseLayout | null): Promise<boolean> {
  const before = await storedLayout(tx, titleId);
  if (layout ? layout.same(before) : !before) return false;
  await renumberFiles(tx, titleId, before, layout);
  const own = await tx.select({ id: seasons.id }).from(seasons).where(eq(seasons.titleId, titleId));
  if (own.length) await tx.delete(seasonNumbering).where(and(eq(seasonNumbering.provider, "tmdb"), inArray(seasonNumbering.seasonId, own.map((s) => s.id))));
  if (!layout) return true;
  const numbers = [...new Set(layout.parts.map((p) => p.season))];
  await tx
    .insert(seasons)
    .values(numbers.map((seasonNumber) => ({ titleId, seasonNumber })))
    .onConflictDoNothing();
  const ids = new Map((await tx.select({ id: seasons.id, n: seasons.seasonNumber }).from(seasons).where(and(eq(seasons.titleId, titleId), inArray(seasons.seasonNumber, numbers)))).map((s) => [s.n, s.id]));
  await tx.insert(seasonNumbering).values(layout.parts.map((p) => ({ seasonId: ids.get(p.season)!, provider: "tmdb", extSeason: p.tmdbSeason, episodeOffset: p.shift })));
  return true;
}

/** Files matched to a title's episodes, numbered as `before` numbered them, numbered as `after` does (through TMDB's numbers). */
async function renumberFiles(tx: Tx, titleId: string, before: ReleaseLayout | null, after: ReleaseLayout | null) {
  const matched = await tx
    .select({ id: files.id, season: files.season, episode: files.episode })
    .from(files)
    .where(and(eq(files.titleId, titleId), isNotNull(files.season), isNotNull(files.episode)));
  const moves = matched.flatMap((f) => {
    const onTmdb = before ? before.tmdb(f.season!, f.episode!) : { season: f.season!, episode: f.episode! };
    const now = after ? after.place(onTmdb.season, onTmdb.episode) : onTmdb;
    return now && (now.season !== f.season || now.episode !== f.episode) ? [{ id: f.id, ...now }] : [];
  });
  for (let i = 0; i < moves.length; i += 500) {
    const rows = moves.slice(i, i + 500).map((m) => sql`(${m.id}::int, ${m.season}::int, ${m.episode}::int)`);
    await tx.execute(sql`UPDATE files SET season = v.season, episode = v.episode FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, season, episode) WHERE files.id = v.id`);
  }
}
