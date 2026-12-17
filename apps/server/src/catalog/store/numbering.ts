import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../../db";
import { files, seasons, titleLinks } from "../../db/schema";
import type { AnimeEntry } from "../anime/ids";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * How a show's seasons are grouped: `auto` by the anime id list's release seasons where it
 * has them (else TMDB's), `tmdb` as TMDB groups them, `manual` as the back office set them
 * (TMDB seasons that come later are added after).
 */
export type LayoutMode = "auto" | "tmdb" | "manual";
export const LAYOUT_MODES = ["auto", "tmdb", "manual"] as const;

/**
 * A stretch of a TMDB season in one of our seasons: TMDB's episodes from `from` on, up to
 * where the next stretch of that TMDB season starts, are our season `season`'s from its
 * episode `offset + 1`. Frieren's season 2 is TMDB's season 1 from episode 29 (offset 0);
 * a TMDB season 2 joined onto our 12-episode season 1 is from episode 1, offset 12.
 */
export interface SeasonPart {
  tmdbSeason: number;
  from: number;
  season: number;
  offset: number;
}

/**
 * Where a TMDB show's episodes go in the catalogue. Kept as the title's `tmdb_season`
 * links (see `seasonLinkId`): one per stretch, pointing at the season it's in, so a refresh
 * always fetches the right TMDB season whatever the grouping, and a TMDB episode's place
 * here is worked out, never guessed. A TMDB season with no stretch is ours of its number.
 */
export class SeasonLayout {
  readonly parts: SeasonPart[];

  constructor(parts: SeasonPart[]) {
    this.parts = [...parts].sort((a, b) => a.tmdbSeason - b.tmdbSeason || a.from - b.from);
  }

  /** The stretches of TMDB season `n`, in order: just the season itself when the layout has none (none when its number is another's). */
  partsOf(n: number): SeasonPart[] {
    const own = this.parts.filter((p) => p.tmdbSeason === n);
    if (own.length) return own;
    return this.parts.some((p) => p.season === n) ? [] : [{ tmdbSeason: n, from: 1, season: n, offset: 0 }];
  }

  /** Our season and episode for TMDB's; null when the layout has no place for it. */
  place(season: number, episode: number): { season: number; episode: number } | null {
    let at: SeasonPart | undefined;
    for (const p of this.partsOf(season)) if (p.from <= episode) at = p;
    return at ? { season: at.season, episode: episode - at.from + 1 + at.offset } : null;
  }

  /** TMDB's season and episode for ours. */
  tmdb(season: number, episode: number): { season: number; episode: number } {
    let at: SeasonPart | undefined;
    for (const p of this.parts) if (p.season === season && p.offset < episode && (!at || p.offset > at.offset)) at = p;
    return at ? { season: at.tmdbSeason, episode: episode - at.offset + at.from - 1 } : { season, episode };
  }

  /**
   * The TMDB seasons to fetch to fill our season `n`, and every one of ours they fill: one
   * TMDB season can be several of ours, and one of ours several of TMDB's.
   */
  around(n: number): { tmdbSeasons: number[]; seasons: number[] } {
    const tmdb = new Set<number>();
    const ours = new Set<number>([n]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of ours) {
        const feeding = this.parts.filter((p) => p.season === s).map((p) => p.tmdbSeason);
        const fetch = feeding.length ? feeding : this.parts.some((p) => p.tmdbSeason === s) ? [] : [s];
        for (const t of fetch) if (!tmdb.has(t)) tmdb.add(t), (grew = true);
      }
      for (const t of tmdb) for (const p of this.partsOf(t)) if (!ours.has(p.season)) ours.add(p.season), (grew = true);
    }
    return { tmdbSeasons: [...tmdb].sort((a, b) => a - b), seasons: [...ours].sort((a, b) => a - b) };
  }

  /** The stretches that say something: one that is a TMDB season as itself, and would be without saying, isn't. */
  private telling(): string[] {
    return this.parts
      .filter((p) => !(p.from === 1 && p.offset === 0 && p.season === p.tmdbSeason && this.parts.filter((q) => q.tmdbSeason === p.tmdbSeason || q.season === p.season).length === 1))
      .map((p) => `${p.tmdbSeason}:${p.from}:${p.season}:${p.offset}`);
  }

  /** Whether the two put every episode in the same place. */
  same(other: SeasonLayout | null): boolean {
    const a = this.telling();
    const b = other ? other.telling() : [];
    return a.length === b.length && a.every((k, i) => k === b[i]);
  }
}

/** A season's name when no source has one. */
export const seasonName = (n: number) => (n === 0 ? "Specials" : `Season ${n}`);

/** TMDB's own grouping of these seasons. */
export const tmdbLayout = (tmdbSeasons: number[]) => new SeasonLayout([...new Set(tmdbSeasons)].map((n) => ({ tmdbSeason: n, from: 1, season: n, offset: 0 })));

/**
 * The layout with a stretch for every one of these TMDB seasons: one it has none for is
 * ours of its number, or, when that's taken, a new season after the last.
 */
export function withEvery(layout: SeasonLayout, tmdbSeasons: number[]): SeasonLayout {
  const parts = [...layout.parts];
  for (const n of [...new Set(tmdbSeasons)].sort((a, b) => a - b)) {
    if (parts.some((p) => p.tmdbSeason === n)) continue;
    const season = parts.some((p) => p.season === n) ? Math.max(0, ...parts.map((p) => p.season)) + 1 : n;
    parts.push({ tmdbSeason: n, from: 1, season, offset: 0 });
  }
  return new SeasonLayout(parts);
}

/**
 * The release layout the anime id list gives a TMDB show (its entries) with these TMDB
 * seasons; null when the show's seasons are TMDB's, or when the list's seasons can't be
 * laid over TMDB's without two landing in one place (then TMDB's stand). TMDB often keeps
 * an anime's later seasons in its season 1: Frieren's three are TMDB's season 1, episodes
 * 1–28, 29–38 and 39 on. Specials stay specials.
 */
export function releaseLayout(entries: AnimeEntry[], tmdbSeasons: number[]): SeasonLayout | null {
  const parts: SeasonPart[] = [];
  for (const e of entries) {
    // Specials and entries numbered straight through the show keep TMDB's numbers.
    if (!e.tmdbSeason || !e.tvdbSeason) continue;
    const shift = e.tmdbOffset - (e.tvdbOffset ?? 0);
    // A release season TMDB starts partway through: two of TMDB's would be one of ours.
    if (shift < 0) return null;
    if (!parts.some((p) => p.tmdbSeason === e.tmdbSeason && p.from === shift + 1 && p.season === e.tvdbSeason)) parts.push({ tmdbSeason: e.tmdbSeason, from: shift + 1, season: e.tvdbSeason, offset: 0 });
  }
  if (parts.every((p) => p.season === p.tmdbSeason && p.from === 1)) return null;
  // A season split from its second stretch on starts as itself; one the list doesn't mention stays as it is.
  const split = new Set(parts.map((p) => p.tmdbSeason));
  for (const n of split) if (!parts.some((p) => p.tmdbSeason === n && p.from === 1)) parts.push({ tmdbSeason: n, from: 1, season: n, offset: 0 });
  for (const n of new Set(tmdbSeasons)) if (n > 0 && !split.has(n)) parts.push({ tmdbSeason: n, from: 1, season: n, offset: 0 });
  // Each of our seasons is one stretch of TMDB's, and no stretch is two of ours.
  const seasonsSeen = new Set<number>();
  const starts = new Set<string>();
  for (const p of parts) {
    if (seasonsSeen.has(p.season) || starts.has(`${p.tmdbSeason}:${p.from}`)) return null;
    seasonsSeen.add(p.season);
    starts.add(`${p.tmdbSeason}:${p.from}`);
  }
  return new SeasonLayout(parts);
}

/**
 * What's wrong with a grouping set by hand, for TMDB's seasons and how many episodes each
 * has (as far as the catalogue knows); null when nothing is. Specials aren't regrouped.
 */
export function layoutProblem(parts: SeasonPart[], tmdbSeasons: Map<number, number>): string | null {
  const whole = (n: number, min: number) => Number.isInteger(n) && n >= min;
  if (!parts.length) return "Give TMDB's seasons somewhere to go.";
  for (const p of parts) {
    if (!whole(p.tmdbSeason, 1) || !whole(p.from, 1) || !whole(p.season, 1) || !whole(p.offset, 0)) return "Seasons and episodes count from 1, and specials stay as they are.";
    if (!tmdbSeasons.has(p.tmdbSeason)) return `TMDB has no season ${p.tmdbSeason} here.`;
  }
  for (const n of tmdbSeasons.keys()) if (n > 0 && !parts.some((p) => p.tmdbSeason === n && p.from === 1)) return `TMDB's season ${n} has to start somewhere: give its episode 1 a season.`;
  const starts = new Set<string>();
  for (const p of parts) {
    if (starts.has(`${p.tmdbSeason}:${p.from}`)) return `TMDB's season ${p.tmdbSeason} is split twice at episode ${p.from}.`;
    starts.add(`${p.tmdbSeason}:${p.from}`);
  }
  const layout = new SeasonLayout(parts);
  // How many of TMDB's episodes each stretch has, so two can't land on the same episodes of ours.
  const length = (p: SeasonPart) => {
    const next = layout.parts.find((q) => q.tmdbSeason === p.tmdbSeason && q.from > p.from);
    return Math.max(0, (next ? next.from : (tmdbSeasons.get(p.tmdbSeason) ?? 0) + 1) - p.from);
  };
  for (const season of new Set(parts.map((p) => p.season))) {
    const mine = parts.filter((p) => p.season === season).sort((a, b) => a.offset - b.offset);
    if (mine[0]!.offset !== 0) return `Season ${season} has to start at its episode 1.`;
    for (const [i, p] of mine.entries()) {
      const next = mine[i + 1];
      if (next && next.offset < p.offset + length(p)) return `Season ${season} would have two episode ${next.offset + 1}s: TMDB's season ${next.tmdbSeason} from episode ${next.from} starts before season ${p.tmdbSeason}'s stretch ends.`;
    }
  }
  return null;
}

/** The provider of a stretch's link; its external id is TMDB's show, season and first episode ("209867:1", "209867:1:29"). */
export const TMDB_SEASON = "tmdb_season";

export const seasonLinkId = (showId: number, p: Pick<SeasonPart, "tmdbSeason" | "from">) => (p.from > 1 ? `${showId}:${p.tmdbSeason}:${p.from}` : `${showId}:${p.tmdbSeason}`);

export function parseSeasonLink(externalId: string): { showId: number; tmdbSeason: number; from: number } | null {
  const [show, season, from = "1"] = externalId.split(":");
  const [showId, tmdbSeason, first] = [Number(show), Number(season), Number(from)];
  return Number.isInteger(showId) && showId > 0 && Number.isInteger(tmdbSeason) && tmdbSeason >= 0 && Number.isInteger(first) && first > 0 ? { showId, tmdbSeason, from: first } : null;
}

/** The layout a title follows, from its `tmdb_season` links; null when it has none (TMDB's, as it was before they were kept). */
export async function storedLayout(tx: Tx | Db, titleId: string): Promise<SeasonLayout | null> {
  const rows = await tx
    .select({ externalId: titleLinks.externalId, season: seasons.seasonNumber, offset: titleLinks.episodeOffset })
    .from(titleLinks)
    .innerJoin(seasons, eq(seasons.id, titleLinks.seasonId))
    .where(and(eq(titleLinks.titleId, titleId), eq(titleLinks.provider, TMDB_SEASON)));
  const parts = rows.flatMap((r) => {
    const link = parseSeasonLink(r.externalId);
    return link ? [{ tmdbSeason: link.tmdbSeason, from: link.from, season: r.season, offset: r.offset }] : [];
  });
  return parts.length ? new SeasonLayout(parts) : null;
}

/**
 * Keeps the layout a show follows as its `tmdb_season` links, one per stretch, each to its
 * season (made if it hasn't one yet, as for a release season TMDB has no episodes of yet).
 * When episodes go somewhere else than before, library files matched to them are numbered
 * anew. Whether they do.
 */
export async function keepLayout(tx: Tx, titleId: string, showId: number, layout: SeasonLayout): Promise<boolean> {
  const before = await storedLayout(tx, titleId);
  const moved = !layout.same(before);
  if (moved) await renumberFiles(tx, titleId, before, layout);
  if (!layout.parts.length) return moved;
  const numbers = [...new Set(layout.parts.map((p) => p.season))];
  await tx
    .insert(seasons)
    .values(numbers.map((seasonNumber) => ({ titleId, seasonNumber })))
    .onConflictDoNothing();
  const ids = new Map((await tx.select({ id: seasons.id, n: seasons.seasonNumber }).from(seasons).where(and(eq(seasons.titleId, titleId), inArray(seasons.seasonNumber, numbers)))).map((s) => [s.n, s.id]));
  const want = layout.parts.map((p) => ({ provider: TMDB_SEASON, externalId: seasonLinkId(showId, p), titleId, seasonId: ids.get(p.season)!, episodeOffset: p.offset }));
  const have = await tx
    .select({ externalId: titleLinks.externalId, seasonId: titleLinks.seasonId, episodeOffset: titleLinks.episodeOffset })
    .from(titleLinks)
    .where(and(eq(titleLinks.titleId, titleId), eq(titleLinks.provider, TMDB_SEASON)));
  const key = (l: { externalId: string; seasonId: string | null; episodeOffset: number }) => `${l.externalId}|${l.seasonId}|${l.episodeOffset}`;
  const kept = new Set(have.map(key));
  if (have.length === want.length && want.every((w) => kept.has(key(w)))) return moved;
  await tx.delete(titleLinks).where(and(eq(titleLinks.titleId, titleId), eq(titleLinks.provider, TMDB_SEASON)));
  await tx
    .insert(titleLinks)
    .values(want)
    .onConflictDoUpdate({ target: [titleLinks.provider, titleLinks.externalId], set: { titleId, seasonId: sql`excluded.season_id`, episodeOffset: sql`excluded.episode_offset` } });
  return moved;
}

/** Files matched to a title's episodes, numbered as `before` numbered them, numbered as `after` does (through TMDB's numbers). */
async function renumberFiles(tx: Tx, titleId: string, before: SeasonLayout | null, after: SeasonLayout) {
  const matched = await tx
    .select({ id: files.id, season: files.season, episode: files.episode })
    .from(files)
    .where(and(eq(files.titleId, titleId), isNotNull(files.season), isNotNull(files.episode)));
  const moves = matched.flatMap((f) => {
    const onTmdb = before ? before.tmdb(f.season!, f.episode!) : { season: f.season!, episode: f.episode! };
    const now = after.place(onTmdb.season, onTmdb.episode);
    return now && (now.season !== f.season || now.episode !== f.episode) ? [{ id: f.id, ...now }] : [];
  });
  for (let i = 0; i < moves.length; i += 500) {
    const rows = moves.slice(i, i + 500).map((m) => sql`(${m.id}::int, ${m.season}::int, ${m.episode}::int)`);
    await tx.execute(sql`UPDATE files SET season = v.season, episode = v.episode FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, season, episode) WHERE files.id = v.id`);
  }
}
