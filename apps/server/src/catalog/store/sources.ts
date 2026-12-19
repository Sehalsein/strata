import { and, count, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "../../db";
import {
  episodes,
  episodeSources,
  seasons,
  seasonSources,
  titleGenres,
  titleLinks,
  titles,
  titleSources,
  type SourceProvider,
  type TitleDataSource,
} from "../../db/schema";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type TitleSource = typeof titleSources.$inferSelect;
type SeasonSource = typeof seasonSources.$inferSelect;
type EpisodeSource = typeof episodeSources.$inferSelect;

// A title takes its details from every site it's linked to: each source is kept as it came
// (title_sources, season_sources, episode_sources), and `titles`, `seasons` and `episodes`
// hold them merged. Each field is the first source's that has it, in this order: what the
// backoffice set, then TMDB, AniList and Kitsu. A source missing a field (TMDB has no air
// date for an episode yet) leaves it to the next.

/** Whose a field is when several sources have it. */
export const SOURCE_ORDER: SourceProvider[] = ["manual", "tmdb", "anilist", "kitsu"];
/** An anime's episodes air when AniList says: its schedule is kept to the hour, TMDB's isn't. */
const ANIME_AIR_DATES: SourceProvider[] = ["manual", "anilist", "tmdb", "kitsu"];
/** The links details are fetched from, and whose source each one fills. */
export const FETCHED_LINKS: Record<string, Exclude<SourceProvider, "manual">> = { tmdb_movie: "tmdb", tmdb_show: "tmdb", anilist: "anilist", kitsu: "kitsu" };
/**
 * Is TMDB still to be asked about a title for the first time? One brought in from AniList or
 * Kitsu has only their details until then: no cast, and some of its seasons. False for an
 * hour after TMDB couldn't answer (the link's `refreshAfter`): what's here is shown.
 */
export const awaitsTmdb = (l: { source: string; fetchedAt: number | null; refreshAfter: number | null }) =>
  FETCHED_LINKS[l.source] === "tmdb" && l.fetchedAt === null && (l.refreshAfter ?? 0) <= Date.now();
/** Links that make a title anime. */
const ANIME_LINKS = new Set(["anilist", "kitsu", "mal", "anidb"]);

/** A title's fields the backoffice may set (its `manual` source). */
export const EDITABLE_FIELDS = ["title", "originalTitle", "originalLanguage", "overview", "tagline", "releaseDate", "lastAirDate", "status", "runtimeMin", "isAnime", "adult"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
/** A season's and an episode's. */
export const SEASON_FIELDS = ["name", "overview", "airDate", "episodeCount", "posterPath"] as const;
export const EPISODE_FIELDS = ["name", "overview", "airDate", "runtimeMin", "stillPath", "voteAverage"] as const;

const rankOf = (order: SourceProvider[]) => (p: SourceProvider) => {
  const i = order.indexOf(p);
  return i < 0 ? order.length : i;
};

/** Sources in the order their fields win. */
function ranked<T extends { provider: SourceProvider }>(list: T[], order = SOURCE_ORDER, then: (s: T) => number = () => 0): T[] {
  const rank = rankOf(order);
  return [...list].sort((a, b) => rank(a.provider) - rank(b.provider) || then(a) - then(b));
}

function firstOf<T, K extends keyof T>(list: T[], key: K): T[K] | null {
  for (const s of list) if (s[key] !== null && s[key] !== undefined) return s[key];
  return null;
}

/** A title's fields from its sources. `animeLinks`: it's linked to an anime site. */
export function mergeTitle(sources: TitleSource[], animeLinks: boolean) {
  const list = ranked(sources);
  const manual = sources.find((s) => s.provider === "manual");
  return {
    title: firstOf(list, "title"),
    originalTitle: firstOf(list, "originalTitle"),
    originalLanguage: firstOf(list, "originalLanguage"),
    spokenLanguages: firstOf(list, "spokenLanguages"),
    countries: firstOf(list, "countries"),
    overview: firstOf(list, "overview"),
    tagline: firstOf(list, "tagline"),
    releaseDate: firstOf(list, "releaseDate"),
    lastAirDate: firstOf(list, "lastAirDate"),
    status: firstOf(list, "status"),
    runtimeMin: firstOf(list, "runtimeMin"),
    posterPath: firstOf(list, "posterPath"),
    backdropPath: firstOf(list, "backdropPath"),
    popularity: firstOf(list, "popularity"),
    voteAverage: firstOf(list, "voteAverage"),
    voteCount: firstOf(list, "voteCount"),
    // Anime if any source or link says so, adult if any source does: unless the backoffice said otherwise.
    isAnime: manual?.isAnime ?? (animeLinks || sources.some((s) => s.isAnime)),
    adult: manual?.adult ?? sources.some((s) => s.adult),
    dataSource: (SOURCE_ORDER.find((p) => p !== "manual" && sources.some((s) => s.provider === p)) ?? "manual") as TitleDataSource,
  };
}

/**
 * A season's fields from its sources. AniList and Kitsu can list a season in parts, each
 * from its link's offset: the first part's date is the season's. It has as many episodes
 * as TMDB lists (or the backoffice says); without TMDB, to the end of the last part. Never
 * fewer than it has here.
 */
export function mergeSeason(sources: SeasonSource[], offsetOf: (s: SeasonSource) => number, episodeRows: number) {
  const list = ranked(sources, SOURCE_ORDER, offsetOf);
  const manualCount = sources.find((s) => s.provider === "manual")?.episodeCount;
  const tmdb = sources.filter((s) => s.provider === "tmdb" && s.episodeCount !== null);
  const ends = (tmdb.length ? tmdb : sources.filter((s) => s.provider !== "manual" && s.episodeCount !== null)).map((s) => offsetOf(s) + s.episodeCount!);
  return {
    name: firstOf(list, "name"),
    overview: firstOf(list, "overview"),
    airDate: firstOf(list, "airDate"),
    posterPath: firstOf(list, "posterPath"),
    episodeCount: manualCount ?? (ends.length || episodeRows ? Math.max(episodeRows, ...ends) : null),
  };
}

/** An episode's fields from its sources. */
export function mergeEpisode(sources: EpisodeSource[], anime: boolean) {
  const list = ranked(sources);
  return {
    name: firstOf(list, "name"),
    overview: firstOf(list, "overview"),
    airDate: firstOf(ranked(sources, anime ? ANIME_AIR_DATES : SOURCE_ORDER), "airDate"),
    runtimeMin: firstOf(list, "runtimeMin"),
    stillPath: firstOf(list, "stillPath"),
    voteAverage: firstOf(list, "voteAverage"),
  };
}

/** A title's genres: the first source's that has any (see SOURCE_ORDER). For a `where` on `titleGenres`. */
export const ownGenres: SQL = sql`${titleGenres.provider} = (SELECT g.provider FROM title_genres g WHERE g.title_id = ${titleGenres.titleId}
  ORDER BY CASE g.provider WHEN 'manual' THEN 0 WHEN 'tmdb' THEN 1 WHEN 'anilist' THEN 2 ELSE 3 END LIMIT 1)`;

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
const changed = <T extends object>(current: T, merged: Partial<T>) => Object.entries(merged).some(([k, v]) => !same((current as Record<string, unknown>)[k], v));
const CHUNK = 500;

/**
 * Merges a title's sources into its rows: the title's fields, its seasons' and its
 * episodes' (only those of `seasonId`, with it; none with `titleOnly`), and when it's
 * next due (its links' soonest; a TMDB title's TMDB link's). Rows with no source are left as they are, and only rows that change are
 * written. Run in the transaction that changed the sources.
 */
export async function consolidate(tx: Tx, titleId: string, scope: { seasonId?: string; titleOnly?: boolean } = {}) {
  const links = await tx
    .select({ source: titleLinks.source, sourceId: titleLinks.sourceId, episodeOffset: titleLinks.episodeOffset, refreshAfter: titleLinks.refreshAfter })
    .from(titleLinks)
    .where(eq(titleLinks.titleId, titleId));
  const sources = await tx.select().from(titleSources).where(eq(titleSources.titleId, titleId));
  const [title] = await tx.select({ isAnime: titles.isAnime }).from(titles).where(eq(titles.id, titleId));
  if (!title) return;
  let anime = title.isAnime;

  if (!scope.seasonId && sources.length) {
    const merged = mergeTitle(sources, links.some((l) => ANIME_LINKS.has(l.source)));
    // A TMDB title is due when TMDB is: its anime sites' entries are fetched by the anime
    // job, which a refresh queues it for (importer.ts, `refresh`).
    const fromTmdb = links.filter((l) => l.source === "tmdb_show" || l.source === "tmdb_movie");
    const fetched = fromTmdb.length ? fromTmdb : links.filter((l) => FETCHED_LINKS[l.source]);
    const { title: name, originalTitle, ...rest } = merged;
    await tx
      .update(titles)
      .set({
        ...rest,
        // Never empty: the name it has stays if no source has one.
        ...(name ? { title: name } : {}),
        ...(originalTitle ? { originalTitle } : name ? { originalTitle: name } : {}),
        refreshAfter: fetched.length ? Math.min(...fetched.map((l) => l.refreshAfter ?? 0)) : null,
      })
      .where(eq(titles.id, titleId));
    anime = merged.isAnime;
  }
  if (scope.titleOnly) return;

  // Seasons.
  const seasonRows = await tx
    .select({ id: seasons.id, name: seasons.name, overview: seasons.overview, airDate: seasons.airDate, episodeCount: seasons.episodeCount, posterPath: seasons.posterPath })
    .from(seasons)
    .where(scope.seasonId ? eq(seasons.id, scope.seasonId) : eq(seasons.titleId, titleId));
  if (seasonRows.length) {
    const ids = seasonRows.map((s) => s.id);
    const [seasonSrc, rows] = [
      await tx.select().from(seasonSources).where(inArray(seasonSources.seasonId, ids)),
      await tx.select({ seasonId: episodes.seasonId, n: count() }).from(episodes).where(inArray(episodes.seasonId, ids)).groupBy(episodes.seasonId),
    ];
    const offsets = new Map(links.map((l) => [`${l.source}:${l.sourceId}`, l.episodeOffset]));
    const offsetOf = (s: SeasonSource) => (s.provider === "anilist" || s.provider === "kitsu" ? (offsets.get(`${s.provider}:${s.externalId}`) ?? 0) : 0);
    const bySeason = group(seasonSrc, (s) => s.seasonId);
    const countOf = new Map(rows.map((r) => [r.seasonId, r.n]));
    const updates = seasonRows.flatMap((row) => {
      const src = bySeason.get(row.id);
      if (!src?.length) return [];
      const merged = mergeSeason(src, offsetOf, countOf.get(row.id) ?? 0);
      return changed(row, merged) ? [{ id: row.id, ...merged }] : [];
    });
    for (let i = 0; i < updates.length; i += CHUNK) {
      const values = updates.slice(i, i + CHUNK).map((u) => sql`(${u.id}::uuid, ${u.name}::text, ${u.overview}::text, ${u.airDate}::date, ${u.episodeCount}::int, ${u.posterPath}::text)`);
      await tx.execute(sql`UPDATE seasons SET name = v.name, overview = v.overview, air_date = v.air_date, episode_count = v.episode_count, poster_path = v.poster_path
        FROM (VALUES ${sql.join(values, sql`, `)}) AS v(id, name, overview, air_date, episode_count, poster_path) WHERE seasons.id = v.id`);
    }
  }

  // Episodes.
  const where = scope.seasonId ? and(eq(episodes.titleId, titleId), eq(episodes.seasonId, scope.seasonId)) : eq(episodes.titleId, titleId);
  const episodeSrc = await tx
    .select({ source: episodeSources })
    .from(episodeSources)
    .innerJoin(episodes, eq(episodes.id, episodeSources.episodeId))
    .where(where);
  if (!episodeSrc.length) return;
  const current = await tx
    .select({ id: episodes.id, name: episodes.name, overview: episodes.overview, airDate: episodes.airDate, runtimeMin: episodes.runtimeMin, stillPath: episodes.stillPath, voteAverage: episodes.voteAverage })
    .from(episodes)
    .where(where);
  const byEpisode = group(
    episodeSrc.map((r) => r.source),
    (s) => s.episodeId,
  );
  const updates = current.flatMap((row) => {
    const src = byEpisode.get(row.id);
    if (!src?.length) return [];
    const merged = mergeEpisode(src, anime);
    return changed(row, merged) ? [{ id: row.id, ...merged }] : [];
  });
  for (let i = 0; i < updates.length; i += CHUNK) {
    const values = updates
      .slice(i, i + CHUNK)
      .map((u) => sql`(${u.id}::uuid, ${u.name}::text, ${u.overview}::text, ${u.airDate}::date, ${u.runtimeMin}::int, ${u.stillPath}::text, ${u.voteAverage}::real)`);
    await tx.execute(sql`UPDATE episodes SET name = v.name, overview = v.overview, air_date = v.air_date, runtime_min = v.runtime_min, still_path = v.still_path, vote_average = v.vote_average
      FROM (VALUES ${sql.join(values, sql`, `)}) AS v(id, name, overview, air_date, runtime_min, still_path, vote_average) WHERE episodes.id = v.id`);
  }
}

function group<T, K>(list: T[], key: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of list) {
    const k = key(item);
    const bucket = map.get(k);
    if (bucket) bucket.push(item);
    else map.set(k, [item]);
  }
  return map;
}
