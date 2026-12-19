import { getTableColumns, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { rowsOf, type Db } from "../../db";
import { episodes, files, people, seasons, titleReleases, titles, videos, type FileProvider, type Rating } from "../../db/schema";
import type { FileRow } from "../../library";
import type { EntryLink } from "./ids";
import type { TmdbEpisode } from "../tmdb";
import { SLOT_RULES, type Slot } from "./artwork";
import { assembleItem, type ItemRows, type ListItem, type SeasonRows, type TitleRows, type Translation } from "./reader";
import { awaitsTmdb, FETCHED_LINKS } from "./sources";
import { ANIME_RELATIONS } from "./importer";
import { RESUME_FLOOR_MS, RESUME_MIN_MS, RESUME_MIN_RATIO, type ProgressRow, type TrackedTitle } from "../../progress";
import { keepRails, keepUserRails, type BuiltRail } from "../rails";

/**
 * The catalogue's reads for the v2 API, each in one statement: what CatalogueReader reads
 * with a statement per table (and a picture's choice made in JS from every candidate),
 * here joined and chosen in the database, so a page costs one round trip to it, not dozens.
 * Each returns the rows CatalogueReader's own assembly (`assembleTitle`, `assembleItem`,
 * `assembleSeason`) makes TMDB's shapes of: the answers are the same as v1's.
 *
 * Where v1 reads rows unsorted (genres, releases, ratings), these keep the table's own
 * order (`ctid`), which is the order v1 gets them in.
 *
 * Fetching from TMDB, and what's in another language than the catalogue's own, stay
 * CatalogueReader's: the callers (CatalogueTmdbV2) go to it when these say so.
 */

const english = (language: string) => language === "en-US";
const baseLanguage = (language: string) => language.split("-")[0]!.toLowerCase();
const num = (n: number) => sql.raw(`${n}::float8`);
const list = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** Is a title fetched (from a site it's linked to) and fresh? From its links' `fetchedAt` and its `refresh_after`. */
export type Freshness = "fresh" | "stale" | "stub";

export function freshness(links: { source: string; fetchedAt: number | null }[], refreshAfter: number | null): Freshness {
  const fetched = links.filter((l) => FETCHED_LINKS[l.source]);
  // Made by hand: nothing to fetch it from.
  if (!fetched.length) return "fresh";
  if (fetched.every((l) => l.fetchedAt === null)) return "stub";
  return (refreshAfter ?? 0) > Date.now() ? "fresh" : "stale";
}

/**
 * SQL for a title's picture for `slot` (an image id): the one picked in the backoffice,
 * else the best fit, scored as artwork.ts's `fitScore` scores it: in float8, term by term,
 * so the same picture wins. A tie goes to the first in the table's own order (`ctid`): the first JS meets, as v1 reads them unsorted.
 */
export function pickedImage(titleId: SQL, slot: Slot, language: string): SQL {
  const rule = SLOT_RULES[slot];
  const lang = baseLanguage(language);
  const words = sql`CASE WHEN lower(i.language) = ${lang} THEN 'own' WHEN lower(i.language) = 'en' THEN 'english' WHEN i.language IS NULL THEN 'none' ELSE 'other' END`;
  const scores = rule.text === "language" ? [3, 2, 1, 0] : rule.text === "prefer" ? [3, 2, 1.5, 0] : [1, 0.8, 3, 0];
  const text = sql`CASE ${words} WHEN 'own' THEN ${num(scores[0]!)} WHEN 'english' THEN ${num(scores[1]!)} WHEN 'none' THEN ${num(scores[2]!)} ELSE ${num(scores[3]!)} END`;
  const known = sql`coalesce(i.width, 0) <> 0 AND coalesce(i.height, 0) <> 0`;
  const shape =
    rule.aspect === null
      ? num(0.5)
      : sql`CASE WHEN ${known} THEN 1::float8 - least(1::float8, (abs(i.width::float8 / i.height::float8 - ${num(rule.aspect)}) / ${num(rule.aspect)}) * 4::float8) ELSE ${num(0.5)} END`;
  const size = sql`CASE WHEN coalesce(i.width, 0) <> 0 THEN least(1::float8, i.width::float8 / ${num(rule.minWidth)}) ELSE ${num(0.5)} END`;
  // The vote as JS has it: float4's shortest text, read as a double.
  const votes = sql`(coalesce(i.vote_average::text::float8, 0::float8) / 10::float8) * least(1::float8, coalesce(i.vote_count, 0)::float8 / 3::float8)`;
  const score = sql`${text} * 10::float8 + ${shape} * 4::float8 + ${size} * 3::float8 + ${votes} * 2::float8 + CASE WHEN i.source = 'upload' THEN 1::float8 ELSE 0::float8 END`;
  const usable = [
    sql`i.title_id = ${titleId}`,
    sql`i.season_id IS NULL`,
    sql`i.episode_id IS NULL`,
    sql`i.kind IN (${list(rule.kinds)})`,
    sql`NOT i.hidden`,
    ...(rule.kinds.includes("logo") ? [sql`NOT (i.kind = 'logo' AND i.source_ref ~* '\\.svg$')`] : []),
    ...(rule.text === "language" ? [sql`${words} <> 'other'`] : []),
  ];
  return sql`coalesce(
    (SELECT p.image_id FROM artwork_picks p WHERE p.title_id = ${titleId} AND p.slot = ${slot}),
    (SELECT i.id FROM images i WHERE ${sql.join(usable, sql` AND `)} ORDER BY ${score} DESC, i.ctid LIMIT 1))`;
}

/** SQL: a title's name, overview and tagline in `language` (null in the catalogue's own en-US), as CatalogueReader's `translations` picks them. */
function translationOf(titleId: SQL, language: string): SQL {
  if (english(language)) return sql`NULL::json`;
  const lang = baseLanguage(language);
  const matches = lang === "en" ? sql`x.language = ${language}` : sql`(x.language = ${language} OR x.language = ${lang} OR x.language LIKE ${`${lang}-%`})`;
  const field = (column: string) =>
    sql`(SELECT ${sql.raw(`x.${column}`)} FROM title_translations x WHERE x.title_id = ${titleId} AND ${matches} AND coalesce(${sql.raw(`x.${column}`)}, '') <> '' ORDER BY (x.language = ${language}) DESC, x.language LIMIT 1)`;
  return sql`json_build_object('title', ${field("title")}, 'overview', ${field("overview")}, 'tagline', ${field("tagline")})`;
}

/** SQL: the provider a title's genres are taken from (sources.ts `ownGenres`). */
const genreProvider = (titleId: SQL) =>
  sql`(SELECT g.provider FROM title_genres g WHERE g.title_id = ${titleId} ORDER BY CASE g.provider WHEN 'manual' THEN 0 WHEN 'tmdb' THEN 1 WHEN 'anilist' THEN 2 ELSE 3 END LIMIT 1)`;

/**
 * SQL: a title (`alias`) as a card's rows (`ItemRows`, and what this household's library has
 * of it when `organizationId` is given), one JSON object.
 */
function itemJson(alias: string, language: string, organizationId?: string): SQL {
  const t = sql.raw(alias);
  const id = sql.raw(`${alias}.id`);
  const available = organizationId
    ? sql`(SELECT coalesce(json_agg(DISTINCT f.provider), '[]'::json) FROM files f WHERE f.organization_id = ${organizationId} AND f.title_id = ${id} AND NOT f.missing AND f.match_status IN ('matched', 'manual'))`
    : sql`NULL::json`;
  return sql`json_build_object(
    't', json_build_object('id', ${t}.id, 'kind', ${t}.kind, 'title', ${t}.title, 'originalTitle', ${t}.original_title, 'releaseDate', ${t}.release_date,
      'originalLanguage', ${t}.original_language, 'overview', ${t}.overview, 'posterPath', ${t}.poster_path, 'backdropPath', ${t}.backdrop_path,
      'voteAverage', ${t}.vote_average, 'voteCount', ${t}.vote_count, 'popularity', ${t}.popularity, 'adult', ${t}.adult),
    'tmdbId', (SELECT l.source_id FROM title_links l WHERE l.title_id = ${id} AND l.source = CASE WHEN ${t}.kind = 'movie' THEN 'tmdb_movie' ELSE 'tmdb_show' END LIMIT 1),
    'genreIds', (SELECT coalesce(json_agg(gl.source_id ORDER BY tg.ctid), '[]'::json) FROM title_genres tg JOIN title_links gl ON gl.genre_id = tg.genre_id AND gl.source = 'tmdb_genre'
      WHERE tg.title_id = ${id} AND tg.provider = ${genreProvider(id)}),
    'tr', ${translationOf(id, language)},
    'poster', ${pickedImage(id, "poster", language)},
    'cover', ${pickedImage(id, "cover_landscape", language)},
    'logo', ${pickedImage(id, "logo", language)},
    'last', CASE WHEN ${t}.kind = 'show' THEN (SELECT ${episodeJson("e", language)} FROM episodes e WHERE e.id = ${t}.last_episode_id) END,
    'refreshAfter', ${t}.refresh_after,
    'fetched', (SELECT json_build_object('links', count(*), 'any', coalesce(bool_or(l.fetched_at IS NOT NULL), false)) FROM title_links l
      WHERE l.title_id = ${id} AND l.source IN (${list(Object.keys(FETCHED_LINKS))})),
    'available', ${available})`;
}

interface ItemJson {
  t: ItemRows["t"];
  tmdbId: string | null;
  genreIds: string[];
  tr: Translation | null;
  poster: string | null;
  cover: string | null;
  logo: string | null;
  last: EpisodeJson | null;
  refreshAfter: number | null;
  fetched: { links: number; any: boolean };
  available: string[] | null;
}

/** Continue Watching's rows (FastReader's `continueWatching`), their titles as items, and their episodes. */
export interface FastContinue {
  rows: ProgressRow[];
  items: Map<string, FastItem>;
  episodes: Map<string, FastEpisode>;
}

/** Up Next's rows (FastReader's `upNext`), the episode after each, and the shows as items. */
export interface FastUpNext {
  rows: ProgressRow[];
  next: FastNext[];
  items: Map<string, FastItem>;
}

/** A rail the buildRails job kept: its titles as items, in order, each with its badge. */
export interface FastRail {
  key: string;
  owner: string | null;
  title: string;
  more: string | null;
  builtAt: number;
  /** "Because you watched …": the title, named in the reader's language. */
  seed: { id: string; type: "movie" | "show"; name: string } | null;
  items: { item: FastItem; badge: string | null }[];
}

/** A kept list's items, and whether it's fresh. */
export interface FastList {
  fresh: boolean;
  items: FastItem[];
}

/**
 * A title's logo, backdrop and last episode, and whether it's fetched and fresh, as a card's
 * item carries them (under a symbol: never in an answer, and kept by `{ ...card }`).
 */
export const GLIMPSE = Symbol("glimpse");

/** A card's item, with what the household's library has of it (when asked for), and its glimpse. */
export type FastItem = ListItem & { available?: string[]; [GLIMPSE]?: FastGlimpse };

function itemOf(j: ItemJson): FastItem {
  const pics: Partial<Record<Slot, string>> = {};
  if (j.poster) pics.poster = j.poster;
  if (j.cover) pics.cover_landscape = j.cover;
  const item: FastItem = assembleItem({ t: j.t, tmdbId: Number(j.tmdbId ?? 0), genreIds: j.genreIds.map(Number), tr: j.tr ?? undefined, pics });
  if (j.available) item.available = j.available;
  item[GLIMPSE] = {
    kind: j.t.kind,
    backdropPath: j.cover ? `/api/images/${j.cover}` : j.t.backdropPath,
    logoPath: j.logo ? `/api/images/${j.logo}` : null,
    lastEpisode: j.last ? episodeOf(j.last) : null,
    freshness: !j.fetched.links ? "fresh" : !j.fetched.any ? "stub" : (j.refreshAfter ?? 0) > Date.now() ? "fresh" : "stale",
  };
  return item;
}

/** A table's row from `to_json` (SQL names) as Drizzle gives it (its own names). */
function rowOf<T>(table: PgTable, json: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(getTableColumns(table))) out[key] = json[column.name] ?? null;
  return out as T;
}

/** The first column of each row, parsed: these reads return one JSON document a row. */
const docs = <T>(result: unknown): T[] => rowsOf<{ doc: string | null }>(result).map((r) => (r.doc === null ? null : JSON.parse(r.doc))) as T[];

export type FastEpisode = TmdbEpisode & { strata_id: string; air_date?: string };

/** SQL: episodes (`alias`) as CatalogueReader's `episodesById` gives them, one JSON object. */
function episodeJson(alias: string, language: string): SQL {
  const e = sql.raw(alias);
  const local = english(language)
    ? sql`NULL::json`
    : sql`(SELECT json_build_object('name', et.name, 'overview', et.overview) FROM episode_translations et WHERE et.episode_id = ${e}.id AND et.language = ${language})`;
  return sql`json_build_object('id', ${e}.id, 'seasonNumber', (SELECT s.season_number FROM seasons s WHERE s.id = ${e}.season_id), 'episodeNumber', ${e}.episode_number,
    'name', ${e}.name, 'airDate', ${e}.air_date, 'stillPath', ${e}.still_path, 'runtimeMin', ${e}.runtime_min,
    'tmdbId', (SELECT l.source_id FROM title_links l WHERE l.episode_id = ${e}.id AND l.source = 'tmdb_episode' LIMIT 1), 'local', ${local})`;
}

interface EpisodeJson {
  id: string;
  seasonNumber: number;
  episodeNumber: number;
  name: string | null;
  airDate: string | null;
  stillPath: string | null;
  runtimeMin: number | null;
  tmdbId: string | null;
  local: { name: string | null; overview: string | null } | null;
}

function episodeOf(e: EpisodeJson): FastEpisode {
  return {
    id: Number(e.tmdbId ?? 0),
    strata_id: e.id,
    season_number: e.seasonNumber,
    episode_number: e.episodeNumber,
    name: e.local?.name || e.name || `Episode ${e.episodeNumber}`,
    air_date: e.airDate ?? undefined,
    still_path: e.stillPath,
    runtime: e.runtimeMin,
  } as FastEpisode;
}

/** What `glimpses` gives for a title. */
export interface FastGlimpse {
  kind: "movie" | "show";
  backdropPath: string | null;
  logoPath: string | null;
  lastEpisode: FastEpisode | null;
  freshness: Freshness;
}

/** A title's rows for its page, with what says whether it's fetched and fresh. */
export interface FastTitle {
  rows: Omit<TitleRows, "seasonNames">;
  tmdbId: number;
  freshness: Freshness;
  /** Only an anime site's details are here: TMDB is still to be asked (`awaitsTmdb`). */
  partial: boolean;
}

/** A season's rows, with its show's TMDB id and whether TMDB's episodes of it are here and fresh. */
export interface FastSeason {
  showTmdbId: number | null;
  rows: Omit<SeasonRows, "names" | "local"> & Partial<Pick<SeasonRows, "names" | "local">>;
  fetched: boolean;
  fresh: boolean;
}

/** The episode after one a person finished, for Up Next. */
export interface FastNext {
  titleId: string;
  /** null: the catalogue can't say without fetching (a season it hasn't the episodes of); ask the slow way. */
  next: FastEpisode | null;
  known: boolean;
  /** This person has already finished it. */
  done: boolean;
  /** TMDB's id of the show (0: none) and its next episode to air, for whether `next` is out. */
  showTmdbId: number;
  nextToAir: { season_number: number; episode_number: number } | null;
}

const SEP = "\u0001";

export class FastReader {
  constructor(private readonly db: Db) {}

  /** Titles as list items, by catalogue id, in one statement; with `organizationId`, each with what that library has of it. */
  async items(ids: string[], language: string, organizationId?: string): Promise<Map<string, FastItem>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const result = await this.db.execute(sql`SELECT ${itemJson("t", language, organizationId)}::text AS doc FROM titles t WHERE t.id IN (${list(unique)})`);
    return new Map(docs<ItemJson>(result).map((j) => [j.t.id, itemOf(j)]));
  }

  /** A kept list's titles as items, in its order, and whether it's fresh; undefined if it was never fetched. */
  async list(key: string, language: string, organizationId?: string): Promise<FastList | undefined> {
    return (await this.lists([key], language, organizationId)).get(key);
  }

  /** Kept lists, by key, in one statement: as `list`, each left out if it was never fetched. */
  async lists(keys: string[], language: string, organizationId?: string): Promise<Map<string, FastList>> {
    const unique = [...new Set(keys)];
    if (!unique.length) return new Map();
    const result = await this.db.execute(sql`
      SELECT json_build_object('key', l.key, 'fetchedAt', l.fetched_at, 'expiresAt', l.expires_at,
        'items', (SELECT coalesce(json_agg(${itemJson("t", language, organizationId)} ORDER BY li.position), '[]'::json)
                  FROM list_items li JOIN titles t ON t.id = li.title_id WHERE li.list_key = l.key))::text AS doc
      FROM lists l WHERE l.key IN (${list(unique)})`);
    const out = new Map<string, FastList>();
    for (const row of docs<{ key: string; fetchedAt: number | null; expiresAt: number | null; items: ItemJson[] }>(result)) {
      if (row.fetchedAt) out.set(row.key, { fresh: (row.expiresAt ?? 0) > Date.now(), items: row.items.map(itemOf) });
    }
    return out;
  }

  /** Keeps everyone's rails put together for a page (one the job hadn't built yet), as the job keeps them. */
  keepRails(built: BuiltRail[]) {
    return keepRails(this.db, built);
  }

  /** Keeps a person's rails put together for a page (theirs weren't built yet), as the job keeps them. */
  keepUserRails(userId: string, built: BuiltRail[]) {
    return keepUserRails(this.db, userId, built);
  }

  /**
   * Rails the buildRails job kept, in one statement: these (everyone's) and, with `owner`,
   * all of that person's; each with its titles as items, in order, with their badges. A
   * person's rails leave out what they've started, finished, listed or rated since they
   * were built, and a "Because you watched" names its title in `language`.
   */
  async rails(keys: string[], language: string, organizationId?: string, owner?: string): Promise<Map<string, FastRail>> {
    const unique = [...new Set(keys)];
    if (!unique.length && !owner) return new Map();
    const seed = sql.raw("r.seed_id");
    const unseen = sql`(r.owner IS NULL OR (
        NOT EXISTS (SELECT 1 FROM watch_progress wp WHERE wp.user_id = r.owner AND wp.title_id = ri.title_id)
        AND NOT EXISTS (SELECT 1 FROM watchlist_titles wl WHERE wl.user_id = r.owner AND wl.title_id = ri.title_id)
        AND NOT EXISTS (SELECT 1 FROM title_ratings tr WHERE tr.user_id = r.owner AND tr.title_id = ri.title_id)))`;
    const which = [...(unique.length ? [sql`r.key IN (${list(unique)})`] : []), ...(owner ? [sql`r.owner = ${owner}`] : [])];
    const result = await this.db.execute(sql`
      SELECT coalesce(json_agg(json_build_object('key', r.key, 'owner', r.owner, 'title', r.title, 'more', r.more, 'builtAt', r.built_at,
        'seed', CASE WHEN r.seed_id IS NULL THEN NULL ELSE (SELECT json_build_object('id', st.id, 'kind', st.kind, 'title', st.title, 'tr', ${translationOf(seed, language)}) FROM titles st WHERE st.id = r.seed_id) END,
        'items', (SELECT coalesce(json_agg(json_build_object('item', ${itemJson("t", language, organizationId)}, 'badge', ri.badge) ORDER BY ri.position), '[]'::json)
                  FROM rail_items ri JOIN titles t ON t.id = ri.title_id WHERE ri.rail_key = r.key AND ${unseen}))), '[]'::json)::text AS doc
      FROM rails r WHERE ${sql.join(which, sql` OR `)}`);
    const [rows] = docs<(Omit<FastRail, "items" | "seed"> & { seed: { id: string; kind: string; title: string; tr: Translation | null } | null; items: { item: ItemJson; badge: string | null }[] })[]>(result);
    return new Map(
      (rows ?? []).map((r) => [
        r.key,
        {
          ...r,
          seed: r.seed ? { id: r.seed.id, type: r.seed.kind === "movie" ? "movie" : "show", name: r.seed.tr?.title || r.seed.title } : null,
          items: r.items.map((i) => ({ item: itemOf(i.item), badge: i.badge })),
        },
      ]),
    );
  }

  /** A kept search's titles as items, in its order, and when it was fetched; undefined if it never was. */
  async search(search: { kind: string; query: string; year: number }, language: string, organizationId?: string): Promise<{ fetchedAt: number; items: FastItem[] } | undefined> {
    const result = await this.db.execute(sql`
      SELECT json_build_object('fetchedAt', s.fetched_at,
        'items', (SELECT coalesce(json_agg(${itemJson("t", language, organizationId)} ORDER BY r.position), '[]'::json)
                  FROM search_results r JOIN titles t ON t.id = r.title_id WHERE r.search_id = s.id))::text AS doc
      FROM searches s WHERE s.kind = ${search.kind} AND s.query = ${search.query} AND s.year = ${search.year} AND s.language = ${language}`);
    const [row] = docs<{ fetchedAt: number; items: ItemJson[] }>(result);
    return row ? { fetchedAt: row.fetchedAt, items: row.items.map(itemOf) } : undefined;
  }

  /** Logos, backdrops and last episodes of titles, and whether each is fetched and fresh, in one statement. */
  async glimpses(ids: string[], language: string): Promise<Map<string, FastGlimpse>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const result = await this.db.execute(sql`
      SELECT json_build_object('id', t.id, 'kind', t.kind, 'backdropPath', t.backdrop_path, 'refreshAfter', t.refresh_after,
        'cover', ${pickedImage(sql`t.id`, "cover_landscape", language)},
        'logo', ${pickedImage(sql`t.id`, "logo", language)},
        'links', (SELECT coalesce(json_agg(json_build_object('source', l.source, 'fetchedAt', l.fetched_at)), '[]'::json) FROM title_links l WHERE l.title_id = t.id AND l.source IN (${list(Object.keys(FETCHED_LINKS))})),
        'last', (SELECT ${episodeJson("e", language)} FROM episodes e WHERE e.id = t.last_episode_id AND t.kind = 'show'))::text AS doc
      FROM titles t WHERE t.id IN (${list(unique)})`);
    type Row = { id: string; kind: "movie" | "show"; backdropPath: string | null; refreshAfter: number | null; cover: string | null; logo: string | null; links: { source: string; fetchedAt: number | null }[]; last: EpisodeJson | null };
    return new Map(
      docs<Row>(result).map((r) => [
        r.id,
        {
          kind: r.kind,
          backdropPath: r.cover ? `/api/images/${r.cover}` : r.backdropPath,
          logoPath: r.logo ? `/api/images/${r.logo}` : null,
          lastEpisode: r.last ? episodeOf(r.last) : null,
          freshness: freshness(r.links, r.refreshAfter),
        },
      ]),
    );
  }

  /** A title's page's rows, in one statement; undefined if the catalogue hasn't got it. */
  /** Titles by catalogue id as `title` reads each, in one statement; ones the catalogue hasn't got are left out. */
  async titles(ids: string[], language: string): Promise<Map<string, FastTitle>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const result = await this.db.execute(sql`SELECT ${titleDoc(language)}::text AS doc FROM titles t WHERE t.id IN (${list(unique)})`);
    return new Map(docs<unknown>(result).map((d) => {
      const title = titleOf(d);
      return [title.rows.t.id, title];
    }));
  }

  async title(titleId: string, language: string): Promise<FastTitle | undefined> {
    const result = await this.db.execute(sql`SELECT ${titleDoc(language)}::text AS doc FROM titles t WHERE t.id = ${titleId}`);
    const [d] = docs<unknown>(result);
    return d ? titleOf(d) : undefined;
  }

  /**
   * A title's page in one statement: the title (as `title`) and the rest of its page (as
   * `titlePage`), for this person; undefined if the catalogue hasn't got the title.
   */
  async titleWithPage(titleId: string, language: string, userId: string, organizationId: string): Promise<{ title: FastTitle; page: FastTitlePage } | undefined> {
    const others = sql`ARRAY(SELECT rc.recommended_id FROM recommendations rc WHERE rc.title_id = ${titleId})`;
    const result = await this.db.execute(sql`
      SELECT json_build_object('title', ${titleDoc(language)}, 'page', ${pageDoc(titleId, userId, organizationId, others, language)})::text AS doc
      FROM titles t WHERE t.id = ${titleId}`);
    const [d] = docs<{ title: unknown; page: FastTitlePageJson }>(result);
    return d ? { title: titleOf(d.title), page: pageOf(d.page) } : undefined;
  }

  /**
   * What a content limit judges titles by, besides their certifications: Kitsu's age
   * rating (its first entry's, as the importer keeps it) and their genres' slugs, in one statement.
   */
  async contentFacts(ids: string[]): Promise<Map<string, { kitsuAge: string | null; genres: string[] }>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const result = await this.db.execute(sql`
      SELECT json_build_object('id', t.id,
        'kitsuAge', (SELECT ae.age_rating FROM title_links l JOIN anime_entries ae ON ae.link_id = l.id LEFT JOIN seasons s ON s.id = l.season_id
          WHERE l.title_id = t.id AND l.source = 'kitsu' ORDER BY s.season_number NULLS FIRST, l.episode_offset LIMIT 1),
        'genres', (SELECT coalesce(json_agg(g.slug), '[]'::json) FROM title_genres tg JOIN genres g ON g.id = tg.genre_id
          WHERE tg.title_id = t.id AND tg.provider = ${genreProvider(sql`t.id`)})
      )::text AS doc FROM titles t WHERE t.id IN (${list(unique)})`);
    return new Map(docs<{ id: string; kitsuAge: string | null; genres: string[] }>(result).map((d) => [d.id, { kitsuAge: d.kitsuAge, genres: d.genres }]));
  }

  /** A season's IMDb rating per episode number (`season_scores`, the importer's); empty when it has none. */
  async seasonScores(titleId: string, seasonNumber: number): Promise<Map<number, number>> {
    const result = await this.db.execute(sql`
      SELECT coalesce((SELECT sc.imdb FROM season_scores sc JOIN seasons s ON s.id = sc.season_id WHERE s.title_id = ${titleId} AND s.season_number = ${seasonNumber}), '{}'::jsonb)::text AS doc`);
    const [scores] = docs<Record<string, number>>(result);
    return new Map(Object.entries(scores ?? {}).map(([n, r]) => [Number(n), r]));
  }

  /** A season's rows, in one statement; undefined if the catalogue hasn't the season. In the catalogue's own language only. */
  async season(titleId: string, seasonNumber: number): Promise<FastSeason | undefined> {
    const result = await this.db.execute(sql`
      SELECT json_build_object(
        'showTmdbId', (SELECT l.source_id FROM title_links l JOIN titles t ON t.id = l.title_id WHERE l.title_id = ${titleId} AND t.kind = 'show' AND l.source = 'tmdb_show' LIMIT 1),
        'season', to_json(s),
        'episodes', (SELECT coalesce(json_agg(json_build_object('row', to_json(e), 'tmdbId', l.source_id) ORDER BY e.episode_number), '[]'::json)
          FROM episodes e LEFT JOIN title_links l ON l.episode_id = e.id AND l.source = 'tmdb_episode' WHERE e.season_id = s.id),
        'pictures', (SELECT coalesce(json_agg(json_build_object('id', i.id, 'kind', i.kind, 'episodeId', i.episode_id) ORDER BY i.added_at), '[]'::json)
          FROM images i WHERE i.season_id = s.id AND i.source = 'upload' AND NOT i.hidden)
      )::text AS doc
      FROM seasons s WHERE s.title_id = ${titleId} AND s.season_number = ${seasonNumber}`);
    const [d] = docs<{ showTmdbId: string | null; season: Record<string, unknown>; episodes: { row: Record<string, unknown>; tmdbId: string | null }[]; pictures: SeasonRows["pictures"] }>(result);
    if (!d) return undefined;
    const season = rowOf<SeasonRows["season"]>(seasons, d.season);
    return {
      showTmdbId: d.showTmdbId ? Number(d.showTmdbId) : null,
      fetched: season.detailsAt !== null,
      fresh: (season.refreshAfter ?? 0) > Date.now(),
      rows: { season, rows: d.episodes.map((e) => ({ ...rowOf<SeasonRows["rows"][number]>(episodes, e.row), tmdbId: e.tmdbId })), pictures: d.pictures },
    };
  }

  /**
   * For each (show, season, episode) finished, the episode after it, as Up Next finds it:
   * the next one of the same season, else the first of the next season (not specials) —
   * with whether this person already finished it. One statement for all of them. Where the
   * season it's looked for in hasn't its episodes here yet, `known` is false. In the order asked.
   */
  async nextEpisodes(userId: string, wants: { titleId: string; season: number; episode: number }[]): Promise<FastNext[]> {
    if (!wants.length) return [];
    const keys = wants.map((w) => `${w.titleId}${SEP}${w.season}${SEP}${w.episode}`);
    const result = await this.db.execute(sql`
      WITH w AS (
        SELECT n, split_part(k, ${SEP}, 1)::uuid AS title_id, split_part(k, ${SEP}, 2)::int AS season, split_part(k, ${SEP}, 3)::int AS episode
        FROM unnest(ARRAY[${list(keys)}]::text[]) WITH ORDINALITY AS u(k, n)
      ),
      ${nextCtes()}
      SELECT ${nextJson("p", userId)}::text AS doc FROM picked p ORDER BY p.n`);
    return docs<NextJson>(result).map(nextOf);
  }

  /**
   * Continue Watching, in one statement, as CatalogService's `livePartials` and
   * `continueWatching` read it table by table (the same limits, the same order): what's
   * part-watched (the 100 latest), less episodes passed since (the show's furthest finished
   * episode is later, and was finished after it) and titles hidden since, one row a title,
   * newest first, 20 at most; with the titles as items and the episodes.
   */
  async continueWatching(userId: string, language: string, organizationId?: string): Promise<FastContinue> {
    const result = await this.db.execute(sql`
      WITH ${progressCtes(userId)},
      cont AS (
        SELECT * FROM (
          SELECT DISTINCT ON (l.title_id) l.* FROM live l
          WHERE NOT EXISTS (SELECT 1 FROM h WHERE h.title_id = l.title_id AND l.updated_at <= h.hidden_at)
          ORDER BY l.title_id, l.updated_at DESC
        ) x ORDER BY x.updated_at DESC LIMIT 20
      )
      SELECT json_build_object(
        'rows', (SELECT coalesce(json_agg(${progressJson("cont")} ORDER BY cont.updated_at DESC), '[]'::json) FROM cont),
        'items', (SELECT coalesce(json_agg(${itemJson("t", language, organizationId)}), '[]'::json) FROM titles t WHERE t.id IN (SELECT title_id FROM cont)),
        'episodes', (SELECT coalesce(json_agg(${episodeJson("e", language)}), '[]'::json) FROM episodes e
          WHERE e.id IN (SELECT episode_id FROM cont WHERE episode_id IS NOT NULL))
      )::text AS doc`);
    const [d] = docs<{ rows: ProgressRow[]; items: ItemJson[]; episodes: EpisodeJson[] }>(result);
    return { rows: d!.rows, items: new Map(d!.items.map((j) => [j.t.id, itemOf(j)])), episodes: new Map(d!.episodes.map((e) => [e.id, episodeOf(e)])) };
  }

  /**
   * Up Next, in one statement, as CatalogService's `nextUpRows` reads it table by table (the
   * same limits, the same order): each show's furthest finished episode (of the 500 latest,
   * the 100 shows watched last), less shows with an episode under way and ones hidden since,
   * 30 at most; each with the episode after it (as `nextEpisodes`), and the shows as items.
   */
  async upNext(userId: string, language: string, organizationId?: string): Promise<FastUpNext> {
    const result = await this.db.execute(sql`
      WITH ${progressCtes(userId)},
      shows AS (SELECT * FROM furthest ORDER BY last_at DESC LIMIT 100),
      up AS (
        SELECT * FROM (
          SELECT f.*, row_number() OVER (ORDER BY f.updated_at DESC, f.last_at DESC) AS n FROM shows f
          WHERE NOT EXISTS (SELECT 1 FROM live l WHERE l.episode_id IS NOT NULL AND l.title_id = f.title_id)
            AND NOT EXISTS (SELECT 1 FROM h WHERE h.title_id = f.title_id AND f.updated_at <= h.hidden_at)
        ) x WHERE x.n <= 30
      ),
      w AS (SELECT n, title_id, season, episode FROM up),
      ${nextCtes()}
      SELECT json_build_object(
        'rows', (SELECT coalesce(json_agg(${progressJson("up")} ORDER BY up.n), '[]'::json) FROM up),
        'next', (SELECT coalesce(json_agg(${nextJson("p", userId)} ORDER BY p.n), '[]'::json) FROM picked p),
        'items', (SELECT coalesce(json_agg(${itemJson("t", language, organizationId)}), '[]'::json) FROM titles t WHERE t.id IN (SELECT title_id FROM up))
      )::text AS doc`);
    const [d] = docs<{ rows: ProgressRow[]; next: NextJson[]; items: ItemJson[] }>(result);
    return { rows: d!.rows, next: d!.next.map(nextOf), items: new Map(d!.items.map((j) => [j.t.id, itemOf(j)])) };
  }

  /** My List's titles as items, newest first, in one statement. */
  /**
   * Everything a title's page needs besides the title, in one statement: its AniList
   * entries, the library's files of it, this person's progress in it (a film's, or every
   * episode's), My List, reminder and rating, and which of `others` (its recommendations)
   * the library has.
   */
  async titlePage(titleId: string, userId: string, organizationId: string, others: string[], language = "en-US"): Promise<FastTitlePage> {
    const otherIds = others.length ? sql`ARRAY[${sql.join(others.map((id) => sql`${id}`), sql`, `)}]::uuid[]` : sql`ARRAY[]::uuid[]`;
    const result = await this.db.execute(sql`SELECT ${pageDoc(titleId, userId, organizationId, otherIds, language)}::text AS doc`);
    const [page] = docs<FastTitlePageJson>(result);
    return pageOf(page!);
  }

  /**
   * A person by their catalogue id, with what they're credited in as list items (what the
   * library has of each with them), in one statement; undefined when the catalogue hasn't
   * got them. `tmdbId` is for the catalogue to fetch them by, and nothing else.
   */
  async person(personId: string, language: string, organizationId?: string): Promise<FastPerson | undefined> {
    const result = await this.db.execute(sql`
      WITH p AS (SELECT p.* FROM people p WHERE p.id = ${personId})
      SELECT json_build_object(
        'p', (SELECT to_json(p) FROM p),
        'tmdbId', (SELECT l.source_id FROM title_links l WHERE l.person_id = ${personId} AND l.source = 'tmdb_person' LIMIT 1),
        'credits', (SELECT coalesce(json_agg(json_build_object('role', c.role, 'character', c.character, 'job', c.job, 'item', ${itemJson("t", language, organizationId)})
            ORDER BY c.role, c.ord), '[]'::json)
          FROM p JOIN person_credits c ON c.person_id = p.id JOIN titles t ON t.id = c.title_id)
      )::text AS doc`);
    const [doc] = docs<{ p: Record<string, unknown> | null; tmdbId: string | null; credits: { role: string; character: string | null; job: string | null; item: ItemJson }[] }>(result);
    if (!doc?.p) return undefined;
    return {
      person: rowOf<typeof people.$inferSelect>(people, doc.p),
      tmdbId: doc.tmdbId ? Number(doc.tmdbId) : null,
      credits: doc.credits.map((c) => ({ role: c.role as "cast" | "crew", character: c.character, job: c.job, item: itemOf(c.item) })),
    };
  }

  /**
   * The shows a person follows for the calendar (on My List, or an episode played since
   * `since`), in one statement: each as a list item, with its AniList entries, its latest
   * season's state, its episodes airing in [from, to), and the episodes the library has.
   */
  async calendarShows(userId: string, organizationId: string, language: string, since: number, from: string, to: string): Promise<FastCalendar> {
    const result = await this.db.execute(sql`
      WITH followed AS (
        SELECT w.title_id FROM watchlist_titles w WHERE w.user_id = ${userId}
        UNION
        SELECT wp.title_id FROM watch_progress wp WHERE wp.user_id = ${userId} AND wp.episode_id IS NOT NULL AND wp.updated_at >= ${since}
      )
      SELECT json_build_object(
      'watchlist', (SELECT coalesce(json_agg(json_build_object('titleId', w.title_id, 'type', t.kind) ORDER BY w.added_at DESC), '[]'::json)
        FROM watchlist_titles w JOIN titles t ON t.id = w.title_id WHERE w.user_id = ${userId}),
      'reminders', (SELECT coalesce(json_agg(json_build_object('titleId', r.title_id, 'type', t.kind, 'createdAt', r.created_at) ORDER BY r.created_at DESC), '[]'::json)
        FROM title_reminders r JOIN titles t ON t.id = r.title_id WHERE r.user_id = ${userId}),
      'shows', (SELECT coalesce(json_agg(json_build_object(
        'item', ${itemJson("t", language, organizationId)},
        'anilist', (SELECT coalesce(json_agg(json_build_object('id', l.source_id, 'season', s.season_number, 'offset', l.episode_offset)
            ORDER BY s.season_number NULLS FIRST, l.episode_offset), '[]'::json)
          FROM title_links l LEFT JOIN seasons s ON s.id = l.season_id WHERE l.title_id = t.id AND l.source = 'anilist'),
        'latest', (SELECT json_build_object('season', s.season_number, 'fetched', s.details_at IS NOT NULL, 'fresh', coalesce(s.refresh_after, 0) > ${Date.now()})
          FROM seasons s WHERE s.title_id = t.id AND s.season_number > 0 ORDER BY s.season_number DESC LIMIT 1),
        'episodes', (SELECT coalesce(json_agg(json_build_object('season', s.season_number, 'episode', e.episode_number, 'name', e.name, 'airDate', e.air_date, 'airsAt', es.airs_at)
            ORDER BY s.season_number, e.episode_number), '[]'::json)
          FROM episodes e JOIN seasons s ON s.id = e.season_id
          LEFT JOIN episode_sources es ON es.episode_id = e.id AND es.provider = 'anilist'
          WHERE s.title_id = t.id AND e.air_date >= ${from}::date AND e.air_date < ${to}::date),
        'owned', (SELECT coalesce(json_agg(DISTINCT f.season || ':' || f.episode), '[]'::json)
          FROM files f WHERE f.organization_id = ${organizationId} AND f.title_id = t.id AND f.media_type = 'episode' AND NOT f.missing
            AND f.match_status NOT IN ('ignored', 'pending', 'unmatched') AND f.season IS NOT NULL AND f.episode IS NOT NULL)
      )), '[]'::json)
      FROM followed fw JOIN titles t ON t.id = fw.title_id AND t.kind = 'show'))::text AS doc`);
    type ShowJson = Omit<FastCalendarShow, "item" | "anilist"> & { item: ItemJson; anilist: { id: string; season: number | null; offset: number }[] };
    const [doc] = docs<Omit<FastCalendar, "shows"> & { shows: ShowJson[] }>(result);
    return {
      watchlist: doc!.watchlist,
      reminders: doc!.reminders,
      shows: doc!.shows.map((c) => ({
        ...c,
        item: itemOf(c.item),
        anilist: c.anilist.map((e) => ({ provider: "anilist" as const, id: Number(e.id), season: e.season, offset: e.offset })),
      })),
    };
  }

  /**
   * The genres a type's pages offer, by catalogue id, named in `language` where they have
   * one, in name order: TMDB's film or show lists; for anime, the genres anime titles have.
   */
  async genreList(type: GenreType, language: string): Promise<{ id: string; name: string }[]> {
    const which =
      type === "movie" ? sql`g.movie_list` : type === "show" ? sql`g.show_list`
      : sql`EXISTS (SELECT 1 FROM title_genres tg JOIN titles t ON t.id = tg.title_id WHERE tg.genre_id = g.id AND t.is_anime)`;
    const result = await this.db.execute(sql`
      SELECT coalesce(json_agg(json_build_object('id', x.id, 'name', x.name) ORDER BY x.name), '[]'::json)::text AS doc FROM (
        SELECT g.id, coalesce(gt.name, g.name) AS name FROM genres g
        LEFT JOIN genre_translations gt ON gt.genre_id = g.id AND gt.language = ${language}
        WHERE ${which}) x`);
    const [list] = docs<{ id: string; name: string }[]>(result);
    return list ?? [];
  }

  /**
   * A genre's titles of a type from the catalogue, as list items: the most popular, the
   * best rated (enough votes to count) and the newest out, `limit` of each (only `only` when given).
   * One statement; undefined for a genre the catalogue hasn't got.
   */
  async genreTitles(type: GenreType, genreId: string, language: string, organizationId: string, limit: number, only?: GenreList): Promise<FastGenre | undefined> {
    const kind = type === "anime" ? sql`t0.is_anime` : sql`t0.kind = ${type} AND NOT t0.is_anime`;
    const list = (name: GenreList, where: SQL, order: SQL) =>
      only && only !== name
        ? sql`'[]'::json`
        : sql`(SELECT coalesce(json_agg(${itemJson("t", language, organizationId)} ORDER BY ${order}), '[]'::json) FROM (
            SELECT t0.* FROM titles t0 WHERE t0.id IN (SELECT tg.title_id FROM title_genres tg WHERE tg.genre_id = ${genreId})
              AND ${kind} AND NOT t0.adult AND ${where} ORDER BY ${order} LIMIT ${limit}) t)`;
    const result = await this.db.execute(sql`
      SELECT json_build_object(
        'name', coalesce((SELECT gt.name FROM genre_translations gt WHERE gt.genre_id = g.id AND gt.language = ${language}), g.name),
        'popular', ${list("popular", sql`true`, sql`popularity DESC NULLS LAST`)},
        'topRated', ${list("topRated", sql`t0.vote_count >= 100`, sql`vote_average DESC NULLS LAST`)},
        'new', ${list("new", sql`t0.release_date <= current_date`, sql`release_date DESC NULLS LAST`)}
      )::text AS doc FROM genres g WHERE g.id = ${genreId}`);
    const [doc] = docs<{ name: string } & Record<GenreList, ItemJson[]>>(result);
    if (!doc) return undefined;
    return { name: doc.name, popular: doc.popular.map(itemOf), topRated: doc.topRated.map(itemOf), new: doc.new.map(itemOf) };
  }

  /** Titles as list items with their genres' names (in `language` where they have one), in one statement. */
  async itemsWithGenres(ids: string[], language: string, organizationId?: string): Promise<Map<string, { item: FastItem; genres: string[] }>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const result = await this.db.execute(sql`
      SELECT json_build_object('item', ${itemJson("t", language, organizationId)},
        'genres', (SELECT coalesce(json_agg(coalesce(gt.name, g.name) ORDER BY tg.ctid), '[]'::json)
          FROM title_genres tg JOIN genres g ON g.id = tg.genre_id LEFT JOIN genre_translations gt ON gt.genre_id = g.id AND gt.language = ${language}
          WHERE tg.title_id = t.id AND tg.provider = ${genreProvider(sql`t.id`)})
      )::text AS doc FROM titles t WHERE t.id IN (${list(unique)})`);
    return new Map(docs<{ item: ItemJson; genres: string[] }>(result).map((j) => [j.item.t.id, { item: itemOf(j.item), genres: j.genres }]));
  }

  async watchlist(userId: string, language: string, organizationId?: string): Promise<FastItem[]> {
    const result = await this.db.execute(sql`
      SELECT coalesce(json_agg(${itemJson("t", language, organizationId)} ORDER BY w.added_at DESC), '[]'::json)::text AS doc
      FROM watchlist_titles w JOIN titles t ON t.id = w.title_id WHERE w.user_id = ${userId}`);
    const [items] = docs<ItemJson[]>(result);
    return (items ?? []).map(itemOf);
  }
}

/**
 * SQL: a person's progress as both rails read it: `p` part-watched (the 100 latest), `c`
 * finished episodes (the 500 latest), `h` hidden titles, `furthest` each show's furthest
 * finished episode (a tie: the latest) with when the show was last finished, and `live`
 * what's part-watched less episodes passed (the show's furthest is later, and finished after it).
 */
function progressCtes(userId: string): SQL {
  const rows = (where: SQL, limit: number) => sql`
      SELECT wp.user_id, CASE WHEN wp.episode_id IS NULL THEN 'movie' ELSE 'episode' END AS media_type, wp.title_id, wp.episode_id,
        COALESCE(s.season_number, 0) AS season, COALESCE(e.episode_number, 0) AS episode, wp.position_ms, wp.duration_ms, wp.completed, wp.updated_at
      FROM watch_progress wp LEFT JOIN episodes e ON e.id = wp.episode_id LEFT JOIN seasons s ON s.id = e.season_id
      WHERE wp.user_id = ${userId} AND ${where} ORDER BY wp.updated_at DESC LIMIT ${sql.raw(String(limit))}`;
  return sql`
      p AS (${rows(sql`NOT wp.completed AND wp.position_ms > ${RESUME_FLOOR_MS} AND (wp.position_ms >= ${RESUME_MIN_MS} OR wp.position_ms >= wp.duration_ms * ${RESUME_MIN_RATIO}::double precision)`, 100)}),
      c AS (${rows(sql`wp.episode_id IS NOT NULL AND wp.completed`, 500)}),
      h AS (SELECT title_id, hidden_at FROM continue_hidden_titles WHERE user_id = ${userId}),
      furthest AS (
        SELECT DISTINCT ON (x.title_id) x.* FROM (SELECT c.*, max(c.updated_at) OVER (PARTITION BY c.title_id) AS last_at FROM c) x
        ORDER BY x.title_id, x.season DESC, x.episode DESC, x.updated_at DESC
      ),
      live AS (
        SELECT * FROM p WHERE p.episode_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM furthest f WHERE f.title_id = p.title_id AND f.updated_at > p.updated_at AND (f.season > p.season OR (f.season = p.season AND f.episode > p.episode)))
      )`;
}

/** SQL: a progress row (`alias`) as `ProgressRow`'s JSON. */
function progressJson(alias: string): SQL {
  const r = sql.raw(alias);
  return sql`json_build_object('userId', ${r}.user_id, 'mediaType', ${r}.media_type, 'titleId', ${r}.title_id, 'episodeId', ${r}.episode_id, 'season', ${r}.season,
    'episode', ${r}.episode, 'positionMs', ${r}.position_ms, 'durationMs', ${r}.duration_ms, 'completed', ${r}.completed, 'updatedAt', ${r}.updated_at)`;
}

/** SQL: after a CTE `w` (n, title_id, season, episode), `cur` and `picked`: where the episode after each is. */
function nextCtes(): SQL {
  return sql`
      cur AS (
        SELECT w.*, cs.id AS cur_season, cs.details_at AS cur_fetched, fs.id AS following, fs.details_at AS following_fetched
        FROM w
        LEFT JOIN seasons cs ON cs.title_id = w.title_id AND cs.season_number = w.season
        LEFT JOIN LATERAL (SELECT ns.id, ns.details_at FROM seasons ns WHERE ns.title_id = w.title_id AND ns.season_number > w.season AND ns.season_number > 0
          ORDER BY ns.season_number LIMIT 1) fs ON true
      ),
      picked AS (
        SELECT cur.*,
          (SELECT e.id FROM episodes e WHERE e.season_id = cur.cur_season AND e.episode_number = cur.episode + 1) AS same_next,
          (SELECT e.id FROM episodes e WHERE e.season_id = cur.following ORDER BY e.episode_number LIMIT 1) AS following_first
        FROM cur
      )`;
}

/** SQL: a `picked` row (`alias`) as a JSON object (`NextJson`). */
function nextJson(alias: string, userId: string): SQL {
  const p = sql.raw(alias);
  return sql`json_build_object(
        'titleId', ${p}.title_id,
        'known', ${p}.cur_fetched IS NOT NULL AND (${p}.same_next IS NOT NULL OR ${p}.following IS NULL OR ${p}.following_fetched IS NOT NULL),
        'next', (SELECT ${episodeJson("e", "en-US")} FROM episodes e WHERE e.id = coalesce(${p}.same_next, ${p}.following_first)),
        'done', coalesce((SELECT wp.completed FROM watch_progress wp WHERE wp.user_id = ${userId} AND wp.item_id = coalesce(${p}.same_next, ${p}.following_first)), false),
        'showTmdbId', (SELECT l.source_id FROM title_links l WHERE l.title_id = ${p}.title_id AND l.source = 'tmdb_show' LIMIT 1),
        'nextToAir', (SELECT json_build_object('season_number', s.season_number, 'episode_number', e.episode_number)
          FROM titles t JOIN episodes e ON e.id = t.next_episode_id JOIN seasons s ON s.id = e.season_id WHERE t.id = ${p}.title_id),
        'isShow', (SELECT t.kind = 'show' FROM titles t WHERE t.id = ${p}.title_id))`;
}

interface NextJson {
  titleId: string;
  known: boolean;
  next: EpisodeJson | null;
  done: boolean;
  showTmdbId: string | null;
  nextToAir: FastNext["nextToAir"];
  isShow: boolean | null;
}

function nextOf(d: NextJson): FastNext {
  return {
    titleId: d.titleId,
    known: d.known && d.isShow !== null,
    next: d.isShow ? (d.next ? episodeOf(d.next) : null) : null,
    done: d.done,
    showTmdbId: Number(d.showTmdbId ?? 0),
    nextToAir: d.nextToAir,
  };
}

interface FastTitlePageJson {
  anilist: { id: string; season: number | null; offset: number }[];
  anime: FastAnimeInfo | null;
  related: { relation: string; item: ItemJson }[];
  scores: { imdb: number | null; rottenTomatoes: number | null } | null;
  files: FileRow[];
  progress: ProgressRow[];
  listed: boolean;
  reminded: boolean;
  rating: Rating | null;
  available: Record<string, FileProvider[]>;
}

/** A title page's own reads (`FastReader.titlePage`). */
export interface FastTitlePage {
  anilist: EntryLink[];
  /** What its first AniList entry says (and its latest, of the next episode), as the catalogue keeps it; null when it has none. */
  anime: FastAnimeInfo | null;
  /** The anime it's related to, in the catalogue, in the order a page shows them. */
  related: { relation: string; item: FastItem }[];
  /** OMDb's scores as the importer keeps them; null before it has. */
  scores: { imdb?: number; rottenTomatoes?: number } | null;
  files: FileRow[];
  progress: ProgressRow[];
  listed: boolean;
  reminded: boolean;
  rating: Rating | null;
  available: Map<string, FileProvider[]>;
}

/** An anime's details from AniList (`FastTitlePage.anime`), the shape title pages answer. */
export interface FastAnimeInfo {
  anilistId: number;
  romaji: string | null;
  native: string | null;
  studios: string[];
  score: number | null;
  nextEpisode: { episode: number; airsAt: number } | null;
}

/** A person and their credits (`FastReader.person`). */
export interface FastPerson {
  person: typeof people.$inferSelect;
  tmdbId: number | null;
  credits: { role: "cast" | "crew"; character: string | null; job: string | null; item: FastItem }[];
}

/** What's on someone's calendar to read (`FastReader.calendarShows`): what they track, and the shows they follow. */
export interface FastCalendar {
  watchlist: TrackedTitle[];
  reminders: (TrackedTitle & { createdAt: number })[];
  shows: FastCalendarShow[];
}

/** A show on someone's calendar (`FastReader.calendarShows`). */
export interface FastCalendarShow {
  item: FastItem;
  anilist: EntryLink[];
  /** Its latest season (not specials): whether its episodes are here, and fresh. */
  latest: { season: number; fetched: boolean; fresh: boolean } | null;
  /** `airsAt`: when it airs to the minute, where AniList's schedule says (anime). */
  episodes: { season: number; episode: number; name: string | null; airDate: string; airsAt: number | null }[];
  /** The episodes the library has, "season:episode". */
  owned: string[];
}

export type GenreType = "movie" | "show" | "anime";
export type GenreList = "popular" | "topRated" | "new";
/** A genre's titles (`FastReader.genreTitles`). */
export interface FastGenre {
  name: string;
  popular: FastItem[];
  topRated: FastItem[];
  new: FastItem[];
}

/** SQL: a title (alias `t`) with everything its page shows of it, one JSON object (FastReader.title). */
function titleDoc(language: string): SQL {
  const own = sql`t.id`;
  return sql`json_build_object(
        't', to_json(t),
        'links', (SELECT coalesce(json_agg(json_build_object('source', l.source, 'sourceId', l.source_id, 'fetchedAt', l.fetched_at, 'refreshAfter', l.refresh_after) ORDER BY l.ctid), '[]'::json) FROM title_links l WHERE l.title_id = t.id),
        'genres', (SELECT coalesce(json_agg(json_build_object('id', gl.source_id, 'name', g.name) ORDER BY tg.ctid), '[]'::json)
          FROM title_genres tg JOIN genres g ON g.id = tg.genre_id LEFT JOIN title_links gl ON gl.genre_id = g.id AND gl.source = 'tmdb_genre'
          WHERE tg.title_id = t.id AND tg.provider = ${genreProvider(own)}),
        'credits', (SELECT coalesce(json_agg(json_build_object('role', c.role, 'ord', c.ord, 'character', c.character, 'job', c.job, 'department', c.department,
            'personId', p.id, 'tmdbId', pl.source_id, 'name', p.name, 'profilePath', p.profile_path) ORDER BY c.role, c.ord), '[]'::json)
          FROM credits c JOIN people p ON p.id = c.person_id LEFT JOIN title_links pl ON pl.person_id = p.id AND pl.source = 'tmdb_person' WHERE c.title_id = t.id),
        'videos', (SELECT coalesce(json_agg(to_json(v) ORDER BY v.ord), '[]'::json) FROM videos v WHERE v.title_id = t.id),
        'releases', (SELECT coalesce(json_agg(to_json(r) ORDER BY r.ctid), '[]'::json) FROM title_releases r WHERE r.title_id = t.id AND t.kind = 'movie'),
        'ratings', (SELECT coalesce(json_agg(json_build_object('country', cf.country, 'rating', cf.rating) ORDER BY cf.ctid), '[]'::json) FROM certifications cf WHERE cf.title_id = t.id AND cf.season_id IS NULL),
        'recommended', (SELECT coalesce(json_agg(json_build_object('id', rc.recommended_id) ORDER BY rc.position), '[]'::json) FROM recommendations rc WHERE rc.title_id = t.id),
        'recs', (SELECT coalesce(json_agg(${itemJson("rt", language)}), '[]'::json) FROM titles rt WHERE rt.id IN (SELECT rc.recommended_id FROM recommendations rc WHERE rc.title_id = t.id)),
        'collection', (SELECT coalesce(json_agg(json_build_object('id', co.id, 'tmdbId', cl.source_id, 'name', co.name, 'posterPath', co.poster_path)), '[]'::json)
          FROM collections co LEFT JOIN title_links cl ON cl.collection_id = co.id AND cl.source = 'tmdb_collection' WHERE co.id = t.collection_id),
        'tr', ${translationOf(own, language)},
        'poster', ${pickedImage(own, "poster", language)},
        'cover', ${pickedImage(own, "cover_landscape", language)},
        'logo', ${pickedImage(own, "logo", language)},
        'seasons', (SELECT coalesce(json_agg(to_json(s) ORDER BY s.season_number), '[]'::json) FROM seasons s WHERE s.title_id = t.id AND t.kind = 'show'),
        'airing', (SELECT coalesce(json_agg(${episodeJson("e", language)}), '[]'::json) FROM episodes e WHERE t.kind = 'show' AND e.id IN (t.last_episode_id, t.next_episode_id))
      )`;
}

/** A title from `titleDoc`. */
function titleOf(raw: unknown): FastTitle {
    const d = raw as {
      t: Record<string, unknown>;
      links: { source: string; sourceId: string; fetchedAt: number | null; refreshAfter: number | null }[];
      genres: TitleRows["genreRows"];
      credits: TitleRows["creditRows"];
      videos: Record<string, unknown>[];
      releases: Record<string, unknown>[];
      ratings: TitleRows["ratings"];
      recommended: { id: string }[];
      recs: ItemJson[];
      collection: TitleRows["collection"];
      tr: Translation | null;
      poster: string | null;
      cover: string | null;
      logo: string | null;
      seasons: Record<string, unknown>[];
      airing: EpisodeJson[];
    };
    const t = rowOf<TitleRows["t"]>(titles, d.t);
    const pics: Partial<Record<Slot, string>> = {};
    if (d.poster) pics.poster = d.poster;
    if (d.cover) pics.cover_landscape = d.cover;
    if (d.logo) pics.logo = d.logo;
    const provider = t.kind === "movie" ? "tmdb_movie" : "tmdb_show";
    const tmdbId = Number(d.links.find((l) => l.source === provider)?.sourceId ?? 0);
    return {
      tmdbId: Number.isFinite(tmdbId) ? tmdbId : 0,
      freshness: freshness(d.links, t.refreshAfter),
      partial: d.links.some(awaitsTmdb),
      rows: {
        t,
        links: d.links,
        genreRows: d.genres,
        creditRows: d.credits,
        clips: d.videos.map((v) => rowOf(videos, v)),
        releases: d.releases.map((r) => rowOf(titleReleases, r)),
        ratings: d.ratings,
        recommended: d.recommended,
        collection: d.collection,
        tr: d.tr ?? undefined,
        pics,
        recs: new Map(d.recs.map((j) => [j.t.id, itemOf(j)])),
        seasonRows: d.seasons.map((s) => rowOf(seasons, s)),
        airing: new Map(d.airing.map((e) => [e.id, episodeOf(e)])),
      },
    };
}

/** SQL: the rest of a title's page for a person, one JSON object (FastReader.titlePage); `others`, a uuid[] of its recommendations. */
function pageDoc(titleId: string, userId: string, organizationId: string, others: SQL, language: string): SQL {
  const relationOrder = sql`ARRAY[${sql.join(ANIME_RELATIONS.map((r) => sql`${r}`), sql`, `)}]::text[]`;
  const fileKeys = Object.entries(getTableColumns(files)).map(([key, column]) => sql`${key}::text, f.${sql.identifier(column.name)}`);
  return sql`json_build_object(
    'anilist', (SELECT coalesce(json_agg(json_build_object('id', l.source_id, 'season', s.season_number, 'offset', l.episode_offset)
        ORDER BY s.season_number NULLS FIRST, l.episode_offset), '[]'::json)
      FROM title_links l LEFT JOIN seasons s ON s.id = l.season_id WHERE l.title_id = ${titleId} AND l.source = 'anilist'),
    'files', (SELECT coalesce(json_agg(json_build_object(${sql.join(fileKeys, sql`, `)})), '[]'::json)
      FROM files f WHERE f.organization_id = ${organizationId} AND f.title_id = ${titleId} AND NOT f.missing
        AND f.match_status NOT IN ('ignored', 'pending', 'unmatched')),
    'progress', (SELECT coalesce(json_agg(${progressJson("pr")}), '[]'::json) FROM (
      SELECT wp.user_id, CASE WHEN wp.episode_id IS NULL THEN 'movie' ELSE 'episode' END AS media_type, wp.title_id, wp.episode_id,
        COALESCE(s.season_number, 0) AS season, COALESCE(e.episode_number, 0) AS episode, wp.position_ms, wp.duration_ms, wp.completed, wp.updated_at
      FROM watch_progress wp LEFT JOIN episodes e ON e.id = wp.episode_id LEFT JOIN seasons s ON s.id = e.season_id
      WHERE wp.user_id = ${userId} AND wp.title_id = ${titleId}) pr),
    'anime', (SELECT json_build_object('anilistId', fl.source_id::int, 'romaji', fe.romaji, 'native', fe.native, 'studios', fe.studios, 'score', fe.score,
        'nextEpisode', (SELECT CASE WHEN le.next_airs_at > ${Date.now()} THEN json_build_object('episode', le.next_episode, 'airsAt', le.next_airs_at) END
          FROM title_links ll JOIN anime_entries le ON le.link_id = ll.id LEFT JOIN seasons ls ON ls.id = ll.season_id
          WHERE ll.title_id = ${titleId} AND ll.source = 'anilist' ORDER BY ls.season_number DESC NULLS LAST, ll.episode_offset DESC LIMIT 1))
      FROM title_links fl JOIN anime_entries fe ON fe.link_id = fl.id LEFT JOIN seasons fs ON fs.id = fl.season_id
      WHERE fl.title_id = ${titleId} AND fl.source = 'anilist' ORDER BY fs.season_number NULLS FIRST, fl.episode_offset LIMIT 1),
    'related', (SELECT coalesce(json_agg(json_build_object('relation', x.relation, 'item', ${itemJson("t", language, organizationId)}) ORDER BY x.ord, x.season, x.episode_offset, x.position), '[]'::json)
      FROM (
        SELECT DISTINCT ON (r.related_title_id) r.related_title_id, r.relation, r.position, array_position(${relationOrder}, r.relation) AS ord,
          coalesce(s.season_number, -1) AS season, l.episode_offset
        FROM title_links l JOIN anime_relations r ON r.link_id = l.id LEFT JOIN seasons s ON s.id = l.season_id
        WHERE l.title_id = ${titleId} AND l.source = 'anilist' AND r.related_title_id IS NOT NULL AND r.related_title_id <> ${titleId}
        ORDER BY r.related_title_id, array_position(${relationOrder}, r.relation), coalesce(s.season_number, -1), l.episode_offset, r.position
      ) x JOIN titles t ON t.id = x.related_title_id AND NOT t.adult),
    'scores', (SELECT json_build_object('imdb', sc.imdb, 'rottenTomatoes', sc.rotten_tomatoes) FROM title_scores sc WHERE sc.title_id = ${titleId}),
    'listed', EXISTS (SELECT 1 FROM watchlist_titles WHERE user_id = ${userId} AND title_id = ${titleId}),
    'reminded', EXISTS (SELECT 1 FROM title_reminders WHERE user_id = ${userId} AND title_id = ${titleId}),
    'rating', (SELECT rating FROM title_ratings WHERE user_id = ${userId} AND title_id = ${titleId}),
    'available', (SELECT coalesce(json_object_agg(a.title_id, a.providers), '{}'::json) FROM (
      SELECT f.title_id, json_agg(DISTINCT f.provider) AS providers FROM files f
      WHERE f.organization_id = ${organizationId} AND f.title_id = ANY(${others}) AND NOT f.missing AND f.match_status IN ('matched', 'manual')
      GROUP BY f.title_id) a)
  )`;
}

/** A title page's own reads from `pageDoc`. */
function pageOf(page: FastTitlePageJson): FastTitlePage {
  return {
    anilist: page.anilist.map((e) => ({ provider: "anilist" as const, id: Number(e.id), season: e.season, offset: e.offset })),
    anime: page.anime,
    related: page.related.map((r) => ({ relation: r.relation, item: itemOf(r.item) })),
    scores: page.scores && (page.scores.imdb !== null || page.scores.rottenTomatoes !== null)
      ? { ...(page.scores.imdb !== null ? { imdb: page.scores.imdb } : {}), ...(page.scores.rottenTomatoes !== null ? { rottenTomatoes: page.scores.rottenTomatoes } : {}) }
      : null,
    files: page.files,
    progress: page.progress,
    listed: page.listed,
    reminded: page.reminded,
    rating: page.rating,
    available: new Map(Object.entries(page.available)),
  };
}
