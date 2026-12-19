import { and, asc, count as count_, eq, gt, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { rowsOf, type Db } from "../../db";
import {
  animeEntries,
  animeRelations,
  certifications,
  collections,
  credits,
  episodes,
  episodeSources,
  episodeTranslations,
  genres,
  genreTranslations,
  images,
  listItems,
  lists,
  people,
  personCredits,
  personTranslations,
  recommendations,
  searchResults,
  searches,
  seasons,
  seasonSources,
  seasonTranslations,
  titleGenres,
  titleLinks,
  titleReleases,
  titles,
  titleSources,
  titleTranslations,
  videos,
  type ImageKind,
  type SourceProvider,
  type TitleDataSource,
  type TitleKind,
  skipLookups,
  catalogueAnimeQueue,
  seasonScores,
  titleScores,
} from "../../db/schema";
import { uuidv7 } from "../../db/uuid7";
import { storedSize, type ImageCopies } from "../../images/copies";
import { logger } from "../../log";
import { runtime } from "#runtime";
import type { Anilist, AnilistDate, AnilistTitle } from "../anime/anilist";
import type { AnimeChanges, AnimeEntry, AnimeIds } from "../anime/ids";
import type { Kitsu, KitsuDetails, KitsuEpisode } from "../anime/kitsu";
import { OmdbLimitError, type Omdb, type Ratings } from "../omdb";
import type { Tmdb, TmdbCredits, TmdbListItem, TmdbPersonCredit } from "../tmdb";
import { bestFit, SLOT_RULES, SLOTS } from "./artwork";
import { CatalogueError } from "./errors";
import { keepLayout, layoutProblem, parseSeasonLink, releaseLayout, seasonName, storedLayout, tmdbLayout, TMDB_SEASON, withEvery, SeasonLayout, type LayoutMode, type SeasonPart } from "./numbering";
import { addLinks, linkedIds } from "./links";
import { consolidate, FETCHED_LINKS, SOURCE_ORDER } from "./sources";

/** A TMDB show's season grouping, for the back office (see `seasonGrouping`). */
export interface SeasonGrouping {
  mode: LayoutMode;
  tmdbShowId: number;
  /** TMDB's seasons, not its specials, and how many episodes each has as far as the catalogue knows. */
  tmdbSeasons: { season: number; episodes: number }[];
  /** Where their stretches are now. */
  parts: SeasonPart[];
  /** Where the anime id list says they were released; null when it has nothing to say. */
  released: SeasonPart[] | null;
}

const log = logger("catalogue");

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type TitleRow = typeof titles.$inferInsert;
/** A title's fields as one site has them (`titleSources`). */
type SourceFields = Partial<Pick<typeof titleSources.$inferInsert, (typeof SOURCE_COLUMNS)[number]>>;
const SOURCE_COLUMNS = ["title", "originalTitle", "originalLanguage", "spokenLanguages", "countries", "overview", "tagline", "releaseDate", "lastAirDate", "status", "runtimeMin", "posterPath", "backdropPath", "popularity", "voteAverage", "voteCount", "adult", "isAnime"] as const;
const EMPTY_SOURCE = Object.fromEntries(SOURCE_COLUMNS.map((c) => [c, null])) as Record<(typeof SOURCE_COLUMNS)[number], null>;
const pickSource = (fields: SourceFields): SourceFields => Object.fromEntries(SOURCE_COLUMNS.filter((c) => fields[c] !== undefined).map((c) => [c, fields[c]]));

const DAY = 86_400_000;

/** A title's episodes TMDB has: those linked to theirs (tmdb_episode). */
const tmdbEpisodes = (titleId: string) => sql`SELECT episode_id FROM title_links WHERE title_id = ${titleId} AND source = 'tmdb_episode'`;
/** Cast kept per title, in billing order. */
const MAX_CAST = 50;
/** The crew worth naming: who made it, wrote it, scored and shot it. */
const CREW_JOBS = new Set(["Director", "Creator", "Writer", "Screenplay", "Story", "Novel", "Characters", "Producer", "Executive Producer", "Original Music Composer", "Director of Photography"]);

/** TMDB's pictures, as `images` in an answer brings them. */
interface TmdbImage {
  file_path: string;
  width?: number;
  height?: number;
  iso_639_1?: string | null;
  vote_average?: number;
  vote_count?: number;
}
interface TmdbCatalogueTitle {
  id: number;
  /** A film's; shows have theirs in `external_ids` only. */
  imdb_id?: string | null;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  spoken_languages?: { iso_639_1: string }[];
  /** A show's; a film has only where it was made. */
  origin_country?: string[];
  production_countries?: { iso_3166_1: string }[];
  overview?: string;
  tagline?: string;
  release_date?: string;
  first_air_date?: string;
  last_air_date?: string;
  status?: string;
  runtime?: number | null;
  episode_run_time?: number[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  popularity?: number;
  vote_average?: number;
  vote_count?: number;
  adult?: boolean;
  genres?: { id: number; name: string }[];
  belongs_to_collection?: { id: number; name: string; poster_path?: string | null; backdrop_path?: string | null } | null;
  created_by?: { id: number; name: string; profile_path?: string | null }[];
  seasons?: { season_number: number; name?: string; overview?: string; air_date?: string | null; episode_count?: number; poster_path?: string | null }[];
  last_episode_to_air?: TmdbCatalogueEpisode | null;
  next_episode_to_air?: TmdbCatalogueEpisode | null;
  credits?: TmdbCredits;
  recommendations?: { results: TmdbListItem[] };
  release_dates?: { results: { iso_3166_1: string; release_dates: { certification: string; type: number; release_date?: string; note?: string }[] }[] };
  content_ratings?: { results: { iso_3166_1: string; rating: string }[] };
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
  videos?: { results: { key: string; site: string; type: string; official?: boolean; name?: string; published_at?: string }[] };
  images?: { posters?: TmdbImage[]; backdrops?: TmdbImage[]; logos?: TmdbImage[] };
  translations?: { translations: { iso_639_1: string; iso_3166_1: string; data: { title?: string; name?: string; overview?: string; tagline?: string } }[] };
}
interface TmdbCatalogueEpisode {
  /** Missing on some older answers (and the tests' stand-ins). */
  id?: number;
  season_number: number;
  episode_number: number;
  name?: string;
  overview?: string;
  air_date?: string | null;
  runtime?: number | null;
  still_path?: string | null;
  vote_average?: number;
}
interface TmdbCatalogueSeason {
  season_number: number;
  name?: string;
  overview?: string;
  air_date?: string | null;
  poster_path?: string | null;
  episodes: (TmdbCatalogueEpisode & { id: number })[];
  images?: { posters?: TmdbImage[] };
}

interface TmdbCataloguePerson {
  id: number;
  name: string;
  biography?: string;
  birthday?: string | null;
  deathday?: string | null;
  place_of_birth?: string | null;
  profile_path?: string | null;
  known_for_department?: string;
  popularity?: number;
  combined_credits?: { cast: TmdbPersonCredit[]; crew: TmdbPersonCredit[] };
  translations?: { translations: { iso_639_1: string; iso_3166_1: string; data: { biography?: string } }[] };
}

/** What a look-up by another site's id finds. */
export interface TmdbFound {
  movie_results: TmdbListItem[];
  tv_results: TmdbListItem[];
}

/** Another server made the title between this one's look and its write: the import runs again. */
class MadeElsewhere extends Error {}

/** The anime sites a title's details also come from, and the id list that ties them to TMDB. */
export interface AnimeClients {
  ids: AnimeIds;
  anilist: Anilist;
  kitsu: Kitsu;
}

/** Where an AniList or Kitsu entry sits in the catalogue: a title, and the season its episode 1 is `offset + 1` of (none for a film, or a show numbered straight through). */
interface EntryTarget {
  titleId: string;
  seasonId: string | null;
  seasonNumber: number | null;
  offset: number;
}

/** AniList formats that are a show's season, whose prequel is the season before. */
const SEASON_FORMATS = new Set(["TV", "TV_SHORT", "ONA"]);
/** How far back a season's prequels are followed to find its show. */
const MAX_PREQUELS = 8;
/** A Kitsu entry's episodes are fetched (20 to a request) when it has no more than this many. */
const KITSU_MAX_EPISODES = 100;
/** A link whose fetch failed is tried again after this long. */
const FAILED_RETRY = 60 * 60_000;
/** How long a fetch waits for OMDb's scores, from when they're asked: someone may be waiting for the page. */
const SCORES_WAIT_MS = 1_500;
/** How long a title's fetch waits for the anime id list, from when it began to load (a home server's first download takes longer). */
const ANIME_LIST_WAIT_MS = 1_500;
/** How long after the last of a title's details came in it still counts as `unsettled`: a page read just before mustn't pass for whole. */
const SETTLED_AFTER_MS = 5_000;
/** How long after a title's or season's details were fetched its scores may still be coming, whichever of the server's instances fetched them: OMDb has 5 seconds a key. */
const SETTLING_MS = 60_000;
/** The anime sites a title's fetched from; a TMDB title's, by the animeEntries job. */
const ANIME_SITES = ["anilist", "kitsu"];

/** A title just brought in or refreshed, and the seasons filled with it (none named: the title as a whole). */
export interface Filled {
  titleId: string;
  seasonIds?: string[];
}

/**
 * Brings titles into the catalogue tables, or refreshes them, from every site they're
 * linked to: TMDB, AniList, Kitsu. Each site's details are kept as its source
 * (`titleSources`, `seasonSources`, `episodeSources`) and merged into the titles (see
 * sources.ts), with what someone set in the backoffice winning. An anime's AniList and
 * Kitsu entries are its seasons, each linked to the season it is. Rows are updated in
 * place, never deleted and made again, so their ids, and whatever points at them, stay.
 */
export class CatalogueImporter {
  private readonly listeners: ((filled: Filled) => void)[] = [];
  /** Titles being refreshed (how many times over): what's filled along the way is told once, at the end. */
  private readonly refreshing = new Map<string, number>();
  /** Told when a title is queued for the anime jobs, and whether to be grouped first (services.ts wakes the job). */
  onAnimeQueued?: (regroup: boolean) => void;

  constructor(
    private readonly db: Db,
    private readonly copies: ImageCopies,
    private readonly anime?: AnimeClients,
  ) {}

  /**
   * Calls `listener` each time a title is brought in or refreshed, but for a `quiet` import
   * (the similar-titles job's): its skip times are fetched then, and its similar titles
   * queued (services.ts). A listener starts its work and returns. Returns what stops it.
   */
  whenFilled(listener: (filled: Filled) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /**
   * Where IMDb and Rotten Tomatoes scores come from: the households' OMDb keys, taken in
   * turn. Without any, titles are imported without scores.
   */
  scoresFrom(keys: () => Promise<Omdb[]>) {
    this.omdbKeys = keys;
  }
  private omdbKeys?: () => Promise<Omdb[]>;
  /** Keys OMDb said are at their daily limit, until the next UTC day. */
  private readonly omdbSpent = new WeakMap<Omdb, number>();
  private omdbTurn = 0;

  private filled(titleId: string, seasonIds?: string[]) {
    if (this.refreshing.has(titleId)) return;
    for (const listener of this.listeners) {
      try {
        listener({ titleId, seasonIds });
      } catch (err) {
        log.warn("A listener to the catalogue's imports failed", err);
      }
    }
  }

  /**
   * Imports or refreshes a TMDB film or show; the catalogue's id for it. With `seasons:
   * "none"` a show's seasons are listed but their episodes are left to `fromTmdbSeason`
   * (the apps fill a season when someone opens it); the backoffice brings them all. A
   * `quiet` import isn't told to `whenFilled`'s listeners.
   */
  async fromTmdb(tmdb: Tmdb, kind: TitleKind, tmdbId: number, opts: { seasons?: "all" | "none"; quiet?: boolean } = {}): Promise<string> {
    const detail = await tmdb.catalogueTitle<TmdbCatalogueTitle>(kind, tmdbId);
    // Its scores asked meanwhile, kept once it's written.
    const imdbId = detail.external_ids?.imdb_id || detail.imdb_id || null;
    const asked = Date.now();
    const scores = imdbId ? this.askOmdb((omdb) => omdb.fetchRatings(imdbId)) : Promise.resolve(undefined);
    const all = (opts.seasons ?? "all") === "all";
    // All or nothing: a season missing would look like its episodes had gone.
    const seasonList = kind === "show" && all ? await Promise.all((detail.seasons ?? []).map((s) => tmdb.catalogueSeason<TmdbCatalogueSeason>(tmdbId, s.season_number))) : [];
    // Which anime entries are its seasons, to link them (an animated title's, when that's still to work out).
    const found = await this.animeEntriesFor(kind, detail);
    const entries = found === "late" ? [] : found;
    const id = await this.retryOnce(() => this.db.transaction((tx) => this.writeTmdb(tx, kind, detail, seasonList, all, entries)));
    // Its seasons are TMDB's for now: the anime jobs group them, then fetch its entries with other titles'.
    if (entries?.length) await this.queueAnime(id, kind === "show");
    if (found === "late") this.comingLate(id, this.linkOnceListed(id, kind, tmdbId).catch((err) => log.warn(`Couldn't link ${id}'s anime entries`, err)));
    await this.keptSoon(id, asked, scores.then((found) => this.keepTitleScores(id, found)));
    if (kind === "show" && all && imdbId) await this.keepSeasonScores(id, imdbId, detail.seasons?.map((s) => s.season_number) ?? []);
    await this.copyArtwork(id);
    if (!opts.quiet) this.filled(id);
    return id;
  }

  /**
   * Fills or refreshes one of a TMDB show's seasons, numbered as the catalogue numbers them
   * (bringing the show in first if it isn't here); the season's id. A release season is
   * part of a TMDB season: that one is fetched, and each of ours it holds filled from it.
   */
  async fromTmdbSeason(tmdb: Tmdb, showId: number, seasonNumber: number): Promise<string> {
    const show = await this.linked("tmdb_show", String(showId));
    const titleId = show?.id ?? (await this.fromTmdb(tmdb, "show", showId, { seasons: "none" }));
    // The title's tmdb_season links say which of TMDB's seasons ours is made of, and which others of ours those fill too.
    const layout = (await storedLayout(this.db, titleId)) ?? tmdbLayout([]);
    const around = layout.around(seasonNumber);
    // Their episodes' scores asked meanwhile, kept once they're written.
    const imdbId = await this.imdbIdOf(titleId);
    const asked = Date.now();
    const scores = imdbId ? this.seasonScoresOf(imdbId, around.seasons) : Promise.resolve(new Map<number, Map<number, number>>());
    const fetched = await Promise.all(around.tmdbSeasons.map((n) => tmdb.catalogueSeason<TmdbCatalogueSeason>(showId, n)));
    const filled = await this.db.transaction(async (tx) => {
      const ours = sql`SELECT id FROM seasons WHERE title_id = ${titleId} AND season_number IN (${sql.join(around.seasons.map((n) => sql`${n}`), sql`, `)})`;
      // As for a whole show: these seasons' episodes step out of the way, then each goes where TMDB says.
      await tx.execute(sql`UPDATE episodes SET episode_number = -episode_number - 1 WHERE id IN (${tmdbEpisodes(titleId)}) AND season_id IN (${ours})`);
      const written = new Map<number, string>();
      for (const season of fetched) for (const [n, id] of await this.writeSeason(tx, titleId, season, undefined, layout.partsOf(season.season_number))) written.set(n, id);
      await tx.execute(sql`DELETE FROM episodes WHERE id IN (${tmdbEpisodes(titleId)}) AND episode_number < 0 AND season_id IN (${ours})`);
      for (const seasonId of new Set(written.values())) await consolidate(tx, titleId, { seasonId });
      const seasonId = written.get(seasonNumber) ?? (await tx.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, seasonNumber))))[0]?.id;
      if (!seasonId) throw new CatalogueError("That season isn't in the catalog.", 404);
      return { seasonId, seasonIds: [...new Set(written.values())] };
    });
    await this.keptSoon(titleId, asked, scores.then((found) => this.writeSeasonScores(titleId, found)));
    this.filled(titleId, filled.seasonIds);
    return filled.seasonId;
  }

  // MARK: - Details that come late

  /** Titles whose page may be without details: how many this instance is still waiting for, and until when the page isn't whole for certain. */
  private readonly unsettled = new Map<string, { pending: number; until: number }>();

  /**
   * Is the title's page without details that are on their way (scores, anime entries)? The
   * apps mustn't keep that page: the next visit has them.
   */
  isUnsettled(titleId: string): boolean {
    const late = this.unsettled.get(titleId);
    return !!late && (late.pending > 0 || late.until > Date.now());
  }

  /**
   * A title or one of its seasons was read for a page, fetched at `detailsAt`. Its scores are
   * written after it, maybe by another instance of the server, which only the time tells.
   */
  detailsRead(titleId: string, detailsAt: number | null) {
    const until = (detailsAt ?? 0) + SETTLING_MS;
    if (until <= Date.now()) return;
    const late = this.lateOf(titleId);
    late.until = Math.max(late.until, until);
  }

  private lateOf(titleId: string) {
    for (const [id, l] of this.unsettled) if (!l.pending && l.until <= Date.now()) this.unsettled.delete(id);
    const late = this.unsettled.get(titleId) ?? { pending: 0, until: 0 };
    this.unsettled.set(titleId, late);
    return late;
  }

  /** Work on a title's details carrying on after its page is answered; it doesn't throw. */
  private comingLate(titleId: string, work: Promise<unknown>) {
    const late = this.lateOf(titleId);
    late.pending++;
    runtime.background(
      work.then(() => {
        late.pending--;
        late.until = Math.max(late.until, Date.now() + SETTLED_AFTER_MS);
      }),
    );
  }

  // MARK: - Scores

  /** Waits for a title's scores to be kept, but not past `SCORES_WAIT_MS` after they were asked: late ones are kept in the background, there for the next visit (`isUnsettled`). */
  private async keptSoon(titleId: string, asked: number, kept: Promise<void>) {
    const done = kept.catch((err) => log.warn("Couldn't keep OMDb's scores", err)).then(() => true);
    runtime.background(done);
    if (!(await Promise.race([done, runtime.sleep(Math.max(0, asked + SCORES_WAIT_MS - Date.now())).then(() => false)]))) this.comingLate(titleId, done);
  }

  /** A title's IMDb id, as its link says. */
  private async imdbIdOf(titleId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: titleLinks.sourceId })
      .from(titleLinks)
      .where(and(eq(titleLinks.titleId, titleId), eq(titleLinks.source, "imdb"), isNull(titleLinks.seasonId), isNull(titleLinks.episodeId)));
    return row?.id ?? null;
  }

  /**
   * Asks OMDb with the next key whose day isn't spent; undefined when there's none, or OMDb
   * couldn't answer (what's kept stays as it was).
   */
  private async askOmdb<T>(work: (omdb: Omdb) => Promise<T>): Promise<T | undefined> {
    const keys = (await this.omdbKeys?.().catch(() => [])) ?? [];
    const start = this.omdbTurn++;
    for (let i = 0; i < keys.length; i++) {
      const omdb = keys[(start + i) % keys.length]!;
      if ((this.omdbSpent.get(omdb) ?? 0) > Date.now()) continue;
      try {
        return await work(omdb);
      } catch (err) {
        if (err instanceof OmdbLimitError) {
          this.omdbSpent.set(omdb, (Math.floor(Date.now() / DAY_MS) + 1) * DAY_MS);
          continue;
        }
        log.debug("OMDb couldn't answer", err);
        return undefined;
      }
    }
    return undefined;
  }

  /** A title's scores as OMDb answered (null: it has none); undefined, not asked. */
  private async keepTitleScores(titleId: string, found: Ratings | null | undefined) {
    if (found === undefined) return;
    const row = { imdb: found?.imdb ?? null, rottenTomatoes: found?.rottenTomatoes ?? null, fetchedAt: Date.now() };
    await this.db.insert(titleScores).values({ titleId, ...row }).onConflictDoUpdate({ target: titleScores.titleId, set: row });
  }

  /** Each season's IMDb rating per episode, by our season numbers (OMDb has no specials). */
  private async seasonScoresOf(imdbId: string, numbers: number[]): Promise<Map<number, Map<number, number>>> {
    const out = new Map<number, Map<number, number>>();
    await Promise.all(
      [...new Set(numbers)]
        .filter((n) => n > 0)
        .map(async (n) => {
          const found = await this.askOmdb((omdb) => omdb.fetchEpisodeRatings(imdbId, n));
          if (found) out.set(n, found);
        }),
    );
    return out;
  }

  private async keepSeasonScores(titleId: string, imdbId: string, numbers: number[]) {
    await this.writeSeasonScores(titleId, await this.seasonScoresOf(imdbId, numbers));
  }

  private async writeSeasonScores(titleId: string, found: Map<number, Map<number, number>>) {
    if (!found.size) return;
    const rows = await this.db
      .select({ id: seasons.id, n: seasons.seasonNumber })
      .from(seasons)
      .where(and(eq(seasons.titleId, titleId), inArray(seasons.seasonNumber, [...found.keys()])));
    const at = Date.now();
    for (const r of rows) {
      const imdb = Object.fromEntries(found.get(r.n)!);
      await this.db.insert(seasonScores).values({ seasonId: r.id, imdb, fetchedAt: at }).onConflictDoUpdate({ target: seasonScores.seasonId, set: { imdb, fetchedAt: at } });
    }
  }

  // MARK: - Season grouping

  /**
   * Where a show's TMDB seasons go as TMDB's details are written: as they're kept (a season
   * TMDB adds is its own, after them), or TMDB's for a show that's new here or grouped as
   * TMDB has it. An anime's release seasons are the animeSeasons job's to work out (`groupAnime`).
   */
  private async layoutFor(tx: Tx, titleId: string, tmdbSeasons: number[]): Promise<SeasonLayout> {
    const [row] = await tx.select({ mode: titles.seasonLayout }).from(titles).where(eq(titles.id, titleId));
    if (row?.mode === "tmdb") return tmdbLayout(tmdbSeasons);
    return withEvery((await storedLayout(tx, titleId)) ?? tmdbLayout([]), tmdbSeasons);
  }

  /**
   * An animated TMDB title's anime entries (AniList's, Kitsu's…), from the anime id list,
   * when where they go has to be worked out: the title is new here, or TMDB has a season its
   * kept layout hasn't. They're linked where its seasons are (TMDB's, for now), so the
   * Anime tab finds the title by them, and the title is queued for the anime jobs, which
   * group it, then fetch its entries. Undefined otherwise: what's kept stands, and the list isn't loaded (a newer
   * list's changes are applied by refreshAnimeIds, `placeAnimeAgain`). A title that isn't
   * animated has none, and never loads it. "late" when the list takes longer than
   * ANIME_LIST_WAIT_MS to load: the title doesn't wait for it (`linkOnceListed`).
   */
  private async animeEntriesFor(kind: TitleKind, d: TmdbCatalogueTitle): Promise<AnimeEntry[] | undefined | "late"> {
    const ids = this.anime?.ids;
    if (!ids || !(d.genres ?? []).some((g) => g.id === 16)) return [];
    const tmdbSeasons = (d.seasons ?? []).map((s) => s.season_number);
    const titleId = (await linkedIds(this.db, kind === "movie" ? "tmdb_movie" : "tmdb_show", [d.id], "title")).get(String(d.id));
    if (titleId) {
      if (kind === "movie") return undefined;
      const kept = await storedLayout(this.db, titleId);
      if (kept && tmdbSeasons.every((n) => kept.parts.some((p) => p.tmdbSeason === n))) return undefined;
    }
    if (!(await ids.readyWithin(ANIME_LIST_WAIT_MS))) return "late";
    const entries = kind === "show" ? ids.show(d.id) : [ids.movie(d.id)].filter((e) => !!e);
    // A Japanese one the list hasn't, or a season of one it doesn't place: a newer list may have it.
    const placesAll = entries.some((e) => e.tmdbSeason === undefined);
    const unplaced = kind === "show" && entries.length && !placesAll && tmdbSeasons.some((n) => n > 0 && !entries.some((e) => e.tmdbSeason === n));
    if ((!entries.length && d.original_language === "ja") || unplaced) ids.wantNewer();
    return entries;
  }

  /** Links a title written before the anime id list was in to its entries, once it is, and queues it for the anime jobs. */
  private async linkOnceListed(titleId: string, kind: TitleKind, tmdbId: number) {
    const { ids } = this.animeClients();
    await ids.ready();
    const entries = kind === "show" ? ids.show(tmdbId) : [ids.movie(tmdbId)].filter((e) => !!e);
    if (!entries.length) return;
    await this.retryOnce(() =>
      this.db.transaction(async (tx) => {
        await this.linkEntries(tx, titleId, kind, entries);
        // Its entries are what make it anime, where TMDB doesn't have it as Japanese.
        await consolidate(tx, titleId);
      }),
    );
    await this.queueAnime(titleId, kind === "show");
  }

  /**
   * Titles placed with an older anime id list, placed again with the one just fetched
   * (refreshAnimeIds): TMDB's shows and films whose entries changed (or every anime one,
   * for "all"). A show grouped by hand, or as TMDB has it, keeps its grouping. How many.
   */
  async placeAnimeAgain(changes: AnimeChanges): Promise<number> {
    const ids = this.anime?.ids;
    if (!ids) return 0;
    const of = (source: string, wanted: number[]) =>
      changes === "all"
        ? this.db.execute(sql`SELECT l.title_id, l.source_id FROM title_links l JOIN titles t ON t.id = l.title_id WHERE l.source = ${source} AND t.is_anime`)
        : wanted.length
          ? this.db.execute(sql`SELECT title_id, source_id FROM title_links WHERE source = ${source} AND title_id IS NOT NULL AND source_id IN (${sql.join(wanted.map((n) => sql`${String(n)}`), sql`, `)})`)
          : Promise.resolve([]);
    const [shows, films] = await Promise.all([of("tmdb_show", changes === "all" ? [] : changes.shows), of("tmdb_movie", changes === "all" ? [] : changes.movies)]);
    let placed = 0;
    for (const row of rowsOf<{ title_id: string; source_id: string }>(shows)) {
      try {
        const [title] = await this.db.select({ mode: titles.seasonLayout }).from(titles).where(eq(titles.id, row.title_id));
        if (title?.mode) continue;
        await this.setSeasonGrouping(row.title_id, "auto");
        placed++;
      } catch (err) {
        log.warn(`Couldn't place ${row.title_id} again with the new anime id list`, err);
      }
    }
    for (const row of rowsOf<{ title_id: string; source_id: string }>(films)) {
      const entry = ids.movie(Number(row.source_id));
      if (!entry) continue;
      await this.db.transaction((tx) => this.linkEntries(tx, row.title_id, "movie", [entry])).then(() => placed++, (err) => log.warn(`Couldn't link ${row.title_id}'s anime entry`, err));
    }
    return placed;
  }

  /**
   * How a TMDB show's seasons are grouped here, for the back office to change: TMDB's seasons
   * and their episodes (as far as the catalogue knows), where each stretch of them is, and
   * where the anime id list would put them. Null for a title not from TMDB (its seasons are
   * as they're made).
   */
  async seasonGrouping(titleId: string): Promise<SeasonGrouping | null> {
    const [title] = await this.db.select({ kind: titles.kind, mode: titles.seasonLayout }).from(titles).where(eq(titles.id, titleId));
    if (!title) throw new CatalogueError("There's no such title.", 404);
    const showId = title.kind === "show" ? await this.tmdbShowOf(this.db, titleId) : null;
    if (!showId) return null;
    const stored = await storedLayout(this.db, titleId);
    const counts = await this.tmdbSeasonCounts(this.db, titleId, stored);
    const known = [...counts.keys()];
    await this.anime?.ids.ready().catch(() => {});
    const released = releaseLayout(this.anime?.ids.show(showId) ?? [], known);
    const regrouped = (parts: SeasonPart[]) => parts.filter((p) => p.tmdbSeason > 0);
    return {
      mode: title.mode ?? "auto",
      tmdbShowId: showId,
      tmdbSeasons: [...counts].filter(([n]) => n > 0).sort((a, b) => a[0] - b[0]).map(([season, episodes]) => ({ season, episodes })),
      parts: regrouped(withEvery(stored ?? tmdbLayout([]), known).parts),
      released: released ? regrouped(released.parts) : null,
    };
  }

  /**
   * Groups a TMDB show's seasons anew: as the anime id list says they were released
   * (`auto`), as TMDB has them, or as given. Episodes move to their new places at once,
   * keeping their ids (so what's been watched stays watched), and so do library files; its
   * tmdb_season links (and the anime sites' links) point at the seasons as they now are, so
   * every refresh after fetches the right TMDB seasons into them. Seasons left with nothing
   * in them go. TMDB's names and counts for the new seasons come with the show's next refresh.
   */
  async setSeasonGrouping(titleId: string, mode: LayoutMode, parts: SeasonPart[] = []): Promise<void> {
    await this.anime?.ids.ready().catch((err) => log.warn("The anime id list isn't available", err));
    await this.db.transaction(async (tx) => {
      const [title] = await tx.select({ kind: titles.kind }).from(titles).where(eq(titles.id, titleId));
      if (!title) throw new CatalogueError("There's no such title.", 404);
      const showId = title.kind === "show" ? await this.tmdbShowOf(tx, titleId) : null;
      if (!showId) throw new CatalogueError("Only a show from TMDB has TMDB's seasons to group: this one's seasons are as they're made.", 409);
      const before = await storedLayout(tx, titleId);
      const counts = await this.tmdbSeasonCounts(tx, titleId, before);
      const known = [...counts.keys()];
      const entries = this.anime?.ids.show(showId) ?? [];
      let layout: SeasonLayout;
      if (mode === "manual") {
        const problem = layoutProblem(parts, new Map([...counts].filter(([n]) => n > 0)));
        if (problem) throw new CatalogueError(problem, 400);
        layout = withEvery(new SeasonLayout(parts), known);
      } else layout = mode === "tmdb" ? tmdbLayout(known) : withEvery(releaseLayout(entries, known) ?? tmdbLayout([]), known);
      await tx.update(titles).set({ seasonLayout: mode === "auto" ? null : mode }).where(eq(titles.id, titleId));
      await this.moveEpisodes(tx, titleId, before, layout);
      const moved = await keepLayout(tx, titleId, showId, layout);
      await this.linkEntries(tx, titleId, "show", entries, { makeSeasons: true });
      const kept = [...new Set(layout.parts.map((p) => p.season))];
      // What TMDB said of a season that's no longer one of its stretches isn't so any more.
      await tx.execute(sql`DELETE FROM season_sources WHERE provider = 'tmdb'
        AND season_id IN (SELECT id FROM seasons WHERE title_id = ${titleId} AND season_number NOT IN (${sql.join(kept.map((n) => sql`${n}`), sql`, `)}))`);
      // A season left with nothing: no episodes, no stretch of TMDB's, no link, nothing written or uploaded for it.
      await tx.execute(sql`DELETE FROM seasons s WHERE s.title_id = ${titleId}
        AND s.season_number NOT IN (${sql.join(kept.map((n) => sql`${n}`), sql`, `)})
        AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.season_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM title_links l WHERE l.season_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM season_sources ss WHERE ss.season_id = s.id AND ss.provider = 'manual')
        AND NOT EXISTS (SELECT 1 FROM images i WHERE i.season_id = s.id AND i.source = 'upload')`);
      if (moved) {
        // Filled again from TMDB as they now are: the seasons when next opened, the show (names, counts) at its next refresh.
        await tx.update(seasons).set({ refreshAfter: 0 }).where(eq(seasons.titleId, titleId));
        await tx.update(titleLinks).set({ refreshAfter: 0 }).where(and(eq(titleLinks.titleId, titleId), eq(titleLinks.source, "tmdb_show")));
        await tx.update(titles).set({ refreshAfter: 0 }).where(eq(titles.id, titleId));
      }
      await consolidate(tx, titleId);
    });
  }

  /** The TMDB show a title is. */
  private async tmdbShowOf(tx: Tx | Db, titleId: string): Promise<number | null> {
    const [link] = await tx.select({ id: titleLinks.sourceId }).from(titleLinks).where(and(eq(titleLinks.titleId, titleId), eq(titleLinks.source, "tmdb_show")));
    return link ? Number(link.id) : null;
  }

  /**
   * A TMDB show's seasons and how many episodes each has, as far as the catalogue knows: from
   * TMDB's own counts for our seasons (through the stretches they are), and its episodes here.
   */
  private async tmdbSeasonCounts(tx: Tx | Db, titleId: string, stored: SeasonLayout | null): Promise<Map<number, number>> {
    const ours = await tx.select({ id: seasons.id, n: seasons.seasonNumber, count: seasons.episodeCount }).from(seasons).where(eq(seasons.titleId, titleId));
    const fromTmdb = new Map(
      (
        await tx
          .select({ seasonId: seasonSources.seasonId, count: seasonSources.episodeCount })
          .from(seasonSources)
          .innerJoin(seasons, eq(seasons.id, seasonSources.seasonId))
          .where(and(eq(seasons.titleId, titleId), eq(seasonSources.provider, "tmdb")))
      ).map((r) => [r.seasonId, r.count]),
    );
    const layout = stored ?? tmdbLayout(ours.map((s) => s.n));
    const counts = new Map<number, number>();
    const note = (season: number, episodes: number) => counts.set(season, Math.max(counts.get(season) ?? 0, episodes));
    for (const p of layout.parts) note(p.tmdbSeason, p.from - 1);
    for (const s of ours) {
      const feeding = layout.parts.filter((p) => p.season === s.n).sort((a, b) => a.offset - b.offset);
      const last = feeding[feeding.length - 1];
      const total = fromTmdb.get(s.id) ?? s.count ?? 0;
      if (last && total > last.offset) note(last.tmdbSeason, last.from - 1 + total - last.offset);
    }
    const placed = await tx
      .select({ season: seasons.seasonNumber, episode: episodes.episodeNumber })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(and(eq(episodes.titleId, titleId), sql`${episodes.id} IN (${tmdbEpisodes(titleId)})`));
    for (const e of placed) {
      const at = layout.tmdb(e.season, e.episode);
      if (layout.parts.some((p) => p.tmdbSeason === at.season)) note(at.season, at.episode);
    }
    return counts;
  }

  /**
   * A show's episodes, from where `before` put them to where `after` does (through TMDB's
   * numbers), keeping their ids. One that would land where another stays, or another lands
   * too, stays where it is.
   */
  private async moveEpisodes(tx: Tx, titleId: string, before: SeasonLayout | null, after: SeasonLayout) {
    const rows = await tx
      .select({ id: episodes.id, season: seasons.seasonNumber, episode: episodes.episodeNumber })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(eq(episodes.titleId, titleId));
    const from = before ?? tmdbLayout([]);
    const to = new Map<string, { season: number; episode: number }>();
    for (const r of rows) {
      const onTmdb = from.tmdb(r.season, r.episode);
      const now = after.place(onTmdb.season, onTmdb.episode);
      if (now && (now.season !== r.season || now.episode !== r.episode)) to.set(r.id, now);
    }
    for (let clash = true; clash; ) {
      clash = false;
      const taken = new Map<string, string>();
      for (const r of rows) {
        const at = to.get(r.id) ?? r;
        const other = taken.get(`${at.season}:${at.episode}`);
        if (other === undefined) taken.set(`${at.season}:${at.episode}`, r.id);
        else if (to.delete(r.id) || to.delete(other)) {
          clash = true;
          break;
        }
      }
    }
    if (!to.size) return;
    const numbers = [...new Set([...to.values()].map((p) => p.season))];
    await tx
      .insert(seasons)
      .values(numbers.map((seasonNumber) => ({ titleId, seasonNumber })))
      .onConflictDoNothing();
    const seasonIds = new Map((await tx.select({ id: seasons.id, n: seasons.seasonNumber }).from(seasons).where(eq(seasons.titleId, titleId))).map((s) => [s.n, s.id]));
    const moves = [...to].map(([id, p]) => ({ id, seasonId: seasonIds.get(p.season)!, episode: p.episode }));
    // Out of the way first, so two can swap places.
    for (let i = 0; i < moves.length; i += 500)
      await tx.update(episodes).set({ episodeNumber: sql`-${episodes.episodeNumber} - 1` }).where(inArray(episodes.id, moves.slice(i, i + 500).map((m) => m.id)));
    for (let i = 0; i < moves.length; i += 500) {
      const values = moves.slice(i, i + 500).map((m) => sql`(${m.id}::uuid, ${m.seasonId}::uuid, ${m.episode}::int)`);
      await tx.execute(sql`UPDATE episodes SET season_id = v.season_id, episode_number = v.number FROM (VALUES ${sql.join(values, sql`, `)}) AS v(id, season_id, number) WHERE episodes.id = v.id`);
    }
    // Their stills go with them.
    await tx.execute(sql`UPDATE images SET season_id = e.season_id FROM episodes e WHERE images.episode_id = e.id AND e.title_id = ${titleId} AND images.season_id IS DISTINCT FROM e.season_id`);
  }

  // MARK: - Refreshing

  /**
   * Fetches a title again from each site it's linked to that's due (every one with
   * `force`), then merges what they have. A site that fails is noted and tried again in an
   * hour; the rest still count. `tmdb` is the household's client: without one, TMDB's
   * details wait for the next refresh that has one. The links fetched, and those that failed.
   * A `quiet` refresh isn't told to `whenFilled`'s listeners.
   *
   * A TMDB title's AniList and Kitsu entries aren't fetched here: when any is due, the
   * title is queued for the animeEntries job, which asks AniList about many titles' entries
   * at once (`fetchAnime`). A title that's only an anime site's is fetched from it here.
   */
  async refresh(titleId: string, tmdb: Tmdb | undefined, opts: { force?: boolean; seasons?: "all" | "none"; quiet?: boolean } = {}): Promise<{ fetched: string[]; failed: { link: string; message: string }[] }> {
    const now = Date.now();
    const [title] = await this.db.select({ kind: titles.kind }).from(titles).where(eq(titles.id, titleId));
    if (!title) throw new CatalogueError("There's no such title.", 404);
    const all = await this.db.select().from(titleLinks).where(eq(titleLinks.titleId, titleId));
    const due = (l: (typeof all)[number]) => FETCHED_LINKS[l.source] && (opts.force || (l.refreshAfter ?? 0) <= now);
    const toJob = all.some((l) => l.source === "tmdb_show" || l.source === "tmdb_movie") ? all.filter((l) => ANIME_SITES.includes(l.source) && due(l)) : [];
    const links = all
      .filter((l) => due(l) && !toJob.includes(l))
      .sort((a, b) => SOURCE_ORDER.indexOf(FETCHED_LINKS[a.source]!) - SOURCE_ORDER.indexOf(FETCHED_LINKS[b.source]!));
    const fetched: string[] = [];
    const failed: { link: string; message: string }[] = [];
    this.refreshing.set(titleId, (this.refreshing.get(titleId) ?? 0) + 1);
    try {
      await this.refreshLinks(links, tmdb, opts, fetched, failed);
    } finally {
      const left = (this.refreshing.get(titleId) ?? 1) - 1;
      if (left) this.refreshing.set(titleId, left);
      else this.refreshing.delete(titleId);
    }
    if (toJob.length) {
      // Forced: fetched by the job whenever they were last.
      if (opts.force) await this.db.update(titleLinks).set({ refreshAfter: 0 }).where(and(eq(titleLinks.titleId, titleId), inArray(titleLinks.source, ANIME_SITES)));
      await this.queueAnime(titleId, false);
    }
    // The title is due when its soonest link is (none fetched: it may have been marked due by hand).
    if (failed.length || !fetched.length) await this.db.transaction((tx) => consolidate(tx, titleId, { titleOnly: true }));
    if (fetched.length) {
      // Its films' and episodes' skip times are due again: asked for now (for any release), and at their next play (for its file).
      await this.db.update(skipLookups).set({ refreshAfter: 0 }).where(eq(skipLookups.titleId, titleId));
      if (!opts.quiet) this.filled(titleId);
    }
    return { fetched, failed };
  }

  private async refreshLinks(links: (typeof titleLinks.$inferSelect)[], tmdb: Tmdb | undefined, opts: { seasons?: "all" | "none" }, fetched: string[], failed: { link: string; message: string }[]) {
    // Its AniList entries (a show's seasons) asked in one request, not one each.
    const anilistTitles = await this.anilistTitles(links.filter((l) => l.source === "anilist").map((l) => Number(l.sourceId)));
    for (const link of links) {
      const name = `${link.source}:${link.sourceId}`;
      try {
        const id = Number(link.sourceId);
        if (link.source === "tmdb_movie" || link.source === "tmdb_show") {
          if (!tmdb) continue;
          await this.fromTmdb(tmdb, link.source === "tmdb_movie" ? "movie" : "show", id, { seasons: opts.seasons ?? "none" });
        } else if (link.source === "anilist") await this.fromAnilist(id, tmdb, 0, anilistTitles.get(id));
        else if (link.source === "kitsu") await this.fromKitsu(id, tmdb);
        fetched.push(name);
      } catch (err) {
        log.warn(`Couldn't refresh ${name}`, err);
        failed.push({ link: name, message: err instanceof Error ? err.message : String(err) });
        await this.db
          .update(titleLinks)
          .set({ refreshAfter: Date.now() + FAILED_RETRY })
          .where(and(eq(titleLinks.source, link.source), eq(titleLinks.sourceId, link.sourceId)));
      }
    }
  }

  // MARK: - The anime jobs

  /**
   * Queues a title for the anime jobs (AnimeSeasons): `regroup`, its seasons to be grouped
   * first (a pending grouping isn't undone by a later ask without). Says so (services.ts
   * wakes the job that's next for it).
   */
  private async queueAnime(titleId: string, regroup: boolean) {
    await this.db
      .insert(catalogueAnimeQueue)
      .values({ titleId, queuedAt: Date.now(), regroup })
      .onConflictDoUpdate({ target: catalogueAnimeQueue.titleId, set: { queuedAt: sql`excluded.queued_at`, regroup: sql`${catalogueAnimeQueue.regroup} OR excluded.regroup` } });
    this.onAnimeQueued?.(regroup);
  }

  /**
   * The animeSeasons job's work: each of these TMDB shows grouped in its release seasons, as
   * the anime id list has them, if they aren't already (one grouped by hand, or as TMDB has
   * it, stays), then TMDB's names and counts for its seasons as they now are. Asks AniList
   * nothing, so it never waits behind AniList. The titles that couldn't be grouped, to be
   * tried again.
   */
  async groupAnime(titleIds: string[], tmdb: Tmdb | undefined): Promise<{ grouped: number; failed: string[] }> {
    const out = { grouped: 0, failed: [] as string[] };
    if (!titleIds.length || !this.anime) return out;
    // Without the list a show would be grouped as TMDB has it: they wait for it instead.
    await this.anime.ids.ready();
    for (const titleId of titleIds) {
      try {
        if (!(await this.groupShow(titleId, tmdb))) continue;
        out.grouped++;
        // Its episodes are numbered anew: their skip times are asked again.
        await this.db.update(skipLookups).set({ refreshAfter: 0 }).where(eq(skipLookups.titleId, titleId));
        this.filled(titleId);
      } catch (err) {
        log.warn(`Couldn't group ${titleId}'s anime seasons`, err);
        out.failed.push(titleId);
      }
    }
    return out;
  }

  /** Groups one show (`groupAnime`); whether its episodes moved. */
  private async groupShow(titleId: string, tmdb: Tmdb | undefined): Promise<boolean> {
    const [title] = await this.db.select({ kind: titles.kind, mode: titles.seasonLayout }).from(titles).where(eq(titles.id, titleId));
    if (title?.kind !== "show" || title.mode) return false;
    const showId = await this.tmdbShowOf(this.db, titleId);
    if (!showId) return false;
    const before = await storedLayout(this.db, titleId);
    const known = [...(await this.tmdbSeasonCounts(this.db, titleId, before)).keys()];
    const after = withEvery(releaseLayout(this.anime!.ids.show(showId), known) ?? tmdbLayout([]), known);
    if (after.same(before)) return false;
    await this.setSeasonGrouping(titleId, "auto");
    if (tmdb) await this.fromTmdb(tmdb, "show", showId, { seasons: "none", quiet: true });
    return true;
  }

  /**
   * The animeEntries job's work: these titles' AniList and Kitsu entries that are due,
   * fetched into their seasons as they're grouped. AniList's are asked for all of them
   * together, 50 a request, where asking for each title's would be one request each, and
   * AniList takes one every two seconds. An entry that fails is tried again in an hour, at
   * the title's next refresh. How many were fetched.
   */
  async fetchAnime(titleIds: string[], tmdb: Tmdb | undefined): Promise<{ fetched: number }> {
    const out = { fetched: 0 };
    if (!titleIds.length || !this.anime) return out;
    const links = await this.db
      .select({ titleId: titleLinks.titleId, source: titleLinks.source, sourceId: titleLinks.sourceId })
      .from(titleLinks)
      .where(and(inArray(titleLinks.titleId, titleIds), inArray(titleLinks.source, ANIME_SITES), or(isNull(titleLinks.refreshAfter), lte(titleLinks.refreshAfter, Date.now()))));
    // AniList down, say: each is asked on its own below, and noted if that fails too.
    const asked = await this.anilistTitles(links.filter((l) => l.source === "anilist").map((l) => Number(l.sourceId))).catch((err) => {
      log.warn("Couldn't ask AniList about the animeEntries job's entries together", err);
      return new Map<number, AnilistTitle>();
    });
    for (const titleId of titleIds) {
      let fetched = 0;
      this.refreshing.set(titleId, (this.refreshing.get(titleId) ?? 0) + 1);
      try {
        for (const link of links.filter((l) => l.titleId === titleId)) {
          const id = Number(link.sourceId);
          try {
            if (link.source === "anilist") await this.fromAnilist(id, tmdb, 0, asked.get(id));
            else await this.fromKitsu(id, tmdb);
            fetched++;
          } catch (err) {
            log.debug(`Couldn't fetch ${link.source}:${link.sourceId}`, err);
            await this.db
              .update(titleLinks)
              .set({ refreshAfter: Date.now() + FAILED_RETRY })
              .where(and(eq(titleLinks.source, link.source), eq(titleLinks.sourceId, link.sourceId)));
          }
        }
      } finally {
        const left = (this.refreshing.get(titleId) ?? 1) - 1;
        if (left) this.refreshing.set(titleId, left);
        else this.refreshing.delete(titleId);
      }
      out.fetched += fetched;
      if (fetched) this.filled(titleId);
    }
    return out;
  }

  // MARK: - AniList

  /**
   * AniList's answers for several entries, asked together (AniList takes a request every
   * 2 seconds: one for them all, not one each), for `fromAnilist`'s `fetched`. One it
   * didn't answer is asked again on its own when it's brought in.
   */
  async anilistTitles(anilistIds: number[]): Promise<Map<number, AnilistTitle>> {
    if (new Set(anilistIds).size < 2 || !this.anime) return new Map();
    return this.animeClients().anilist.titles(anilistIds);
  }

  /**
   * Imports or refreshes an AniList entry; the id of the title it's part of. An entry is a
   * season (or part of one) of a show, or a film: TMDB's, when the anime id list says
   * which (brought in from TMDB first, with `tmdb`); else the show its prequels are seasons
   * of; else a title of its own. `fetched`: AniList's answer for it, when it was asked
   * already (a refresh asks for a show's entries together).
   */
  async fromAnilist(anilistId: number, tmdb?: Tmdb, depth = 0, fetched?: AnilistTitle): Promise<string> {
    const { anilist } = this.animeClients();
    const media = fetched ?? (await anilist.title(anilistId));
    if (!media) throw new CatalogueError("AniList has no anime with that id.", 404);
    const target = await this.anilistTarget(anilistId, media, tmdb, depth);
    await this.retryOnce(() => this.db.transaction((tx) => this.writeAnilist(tx, anilistId, media, target)));
    await this.copyArtwork(target.titleId);
    this.filled(target.titleId);
    return target.titleId;
  }

  private async anilistTarget(anilistId: number, media: AnilistTitle, tmdb: Tmdb | undefined, depth: number): Promise<EntryTarget> {
    const known = await this.target("anilist", String(anilistId));
    if (known) return known;
    const { ids } = this.animeClients();
    await ids.ready().catch((err) => log.warn("The anime id list isn't available", err));
    const onTmdb = await this.entryOnTmdb(ids.anilist(anilistId), tmdb);
    if (onTmdb) {
      const target = await this.target("anilist", String(anilistId));
      if (target) return target;
    }
    // A later season AniList lists on its own: the season after its prequel's.
    const prequel = SEASON_FORMATS.has(media.format ?? "")
      ? media.relations?.edges.find((e) => e.relationType === "PREQUEL" && e.node?.type === "ANIME" && SEASON_FORMATS.has(e.node.format ?? ""))?.node
      : undefined;
    if (prequel && depth < MAX_PREQUELS) {
      // A prequel already here is where it is: placed by its own fetch, not fetched again for this one.
      if (!(await this.target("anilist", String(prequel.id)))) await this.fromAnilist(prequel.id, tmdb, depth + 1);
      const before = await this.target("anilist", String(prequel.id));
      if (before?.seasonNumber != null) {
        await this.db.transaction(async (tx) => {
          const seasonId = await this.seasonRow(tx, before.titleId, before.seasonNumber! + 1);
          await tx.insert(titleLinks).values({ source: "anilist", sourceId: String(anilistId), titleId: before.titleId, seasonId }).onConflictDoNothing();
        });
        return (await this.target("anilist", String(anilistId)))!;
      }
    }
    // A title of its own.
    try {
      return await this.db.transaction(async (tx) => {
        const fields = anilistFields(anilistId, media);
        const kind: TitleKind = media.format === "MOVIE" ? "movie" : "show";
        const titleId = uuidv7();
        await tx.insert(titles).values({ id: titleId, kind, dataSource: "anilist", isAnime: true, title: fields.title!, originalTitle: fields.originalTitle!, updatedAt: Date.now() });
        const seasonId = kind === "show" ? await this.seasonRow(tx, titleId, 1) : null;
        const made = await tx.insert(titleLinks).values({ source: "anilist", sourceId: String(anilistId), titleId, seasonId }).onConflictDoNothing().returning({ id: titleLinks.id });
        if (!made.length) throw new MadeElsewhere();
        return { titleId, seasonId, seasonNumber: seasonId ? 1 : null, offset: 0 };
      });
    } catch (err) {
      if (err instanceof MadeElsewhere) return (await this.target("anilist", String(anilistId)))!;
      throw err;
    }
  }

  /**
   * Links an anime entry (and its Kitsu, MAL and AniDB ids) to the TMDB title the anime id
   * list puts it in, bringing that in first if it isn't here. Whether it could.
   */
  private async entryOnTmdb(entry: AnimeEntry | undefined, tmdb: Tmdb | undefined): Promise<boolean> {
    const kind: TitleKind | null = entry?.tmdbTv ? "show" : entry?.tmdbMovie ? "movie" : null;
    if (!entry || !kind) return false;
    const tmdbId = kind === "show" ? entry.tmdbTv! : entry.tmdbMovie!;
    const here = await this.linked(kind === "show" ? "tmdb_show" : "tmdb_movie", String(tmdbId));
    if (!here && !tmdb) return false;
    const titleId = here?.id ?? (await this.fromTmdb(tmdb!, kind, tmdbId, { seasons: "none" }));
    // Linked by the import if TMDB lists its season; if not (yet), to a season of its own number.
    await this.db.transaction((tx) => this.linkEntries(tx, titleId, kind, [entry], { makeSeasons: true }));
    return true;
  }

  private async writeAnilist(tx: Tx, anilistId: number, media: AnilistTitle, target: EntryTarget) {
    const now = Date.now();
    const { titleId, seasonId, offset } = target;
    const [title] = await tx.select({ kind: titles.kind }).from(titles).where(eq(titles.id, titleId));
    if (!title) throw new CatalogueError("There's no such title.", 404);
    const fields = anilistFields(anilistId, media);
    const place = await this.entryPlace(tx, "anilist", target);

    if (place.first) {
      // The show's own details are its first season's (or the film's).
      await this.keepSource(tx, titleId, "anilist", String(anilistId), fields);
      await this.setGenres(tx, titleId, title.kind, "anilist", (media.genres ?? []).map((name) => ({ name })));
      const pictures: ImageInput[] = [];
      if (fields.posterPath) pictures.push({ kind: "poster", source: "anilist", sourceRef: fields.posterPath, language: "ja" });
      if (fields.backdropPath) pictures.push({ kind: "banner", source: "anilist", sourceRef: fields.backdropPath, language: null });
      await this.upsertImages(tx, titleId, pictures);
      await tx.delete(videos).where(and(eq(videos.titleId, titleId), eq(videos.provider, "anilist")));
      if (media.trailer?.id && media.trailer.site === "youtube") {
        await tx.insert(videos).values({ titleId, site: "YouTube", key: media.trailer.id, type: "Trailer", name: "Trailer", official: true, ord: 1_000, provider: "anilist" }).onConflictDoNothing();
      }
      await tx.update(titles).set({ detailLevel: "full", detailsAt: now, updatedAt: now }).where(eq(titles.id, titleId));
    } else if (place.last) {
      // A later season says how the show stands now.
      await tx.update(titleSources).set({ status: fields.status, lastAirDate: fields.lastAirDate }).where(and(eq(titleSources.titleId, titleId), eq(titleSources.provider, "anilist")));
    }

    const airsAt = new Map((media.airingSchedule?.nodes ?? []).map((n) => [n.episode, n.airingAt * 1000]));
    const airing = new Map([...airsAt].map(([n, at]) => [n, new Date(at).toISOString().slice(0, 10)]));
    const count = Math.max(media.episodes ?? 0, media.nextAiringEpisode ? media.nextAiringEpisode.episode - 1 : 0, ...airing.keys());
    if (seasonId) {
      await this.keepSeasonSource(tx, seasonId, "anilist", String(anilistId), {
        name: fields.title,
        overview: fields.overview,
        airDate: fields.releaseDate,
        episodeCount: count || null,
        posterPath: fields.posterPath,
      });
      if (fields.posterPath) await this.upsertImages(tx, titleId, [{ kind: "poster", source: "anilist", sourceRef: fields.posterPath, language: "ja", seasonId }]);
      // Its episodes are the season's from the offset on; AniList has no names, only when the next ones air.
      const rows = await this.entryEpisodes(tx, titleId, seasonId, offset, count);
      await this.keepEpisodeSources(
        tx,
        "anilist",
        String(anilistId),
        rows.flatMap((r) => (airing.has(r.n) ? [{ episodeId: r.id, airDate: airing.get(r.n)!, airsAt: airsAt.get(r.n)! }] : [])),
      );
    } else if (title.kind === "show" && airing.size) {
      // Numbered straight through the show: each episode where that count puts it.
      const at = await this.absoluteEpisodes(tx, titleId, offset, [...airing.keys()]);
      await this.keepEpisodeSources(
        tx,
        "anilist",
        String(anilistId),
        [...at].map(([n, episodeId]) => ({ episodeId, airDate: airing.get(n)!, airsAt: airsAt.get(n)! })),
      );
    }

    // Its other ids, linked where it is.
    const entry = this.anime?.ids.anilist(anilistId);
    const others = [media.idMal ? { source: "mal", sourceId: String(media.idMal) } : null, entry?.kitsuId ? { source: "kitsu", sourceId: String(entry.kitsuId) } : null].filter((l) => !!l);
    if (others.length) await tx.insert(titleLinks).values(others.map((l) => ({ ...l, titleId, seasonId, episodeOffset: offset }))).onConflictDoNothing();
    await this.keepAnimeEntry(tx, anilistId, media);
    // Due again once its next episode has aired (so the next one after is known), else as its status says.
    const next = media.nextAiringEpisode ? media.nextAiringEpisode.airingAt * 1000 + HOUR_MS : Infinity;
    await this.fetched(tx, "anilist", String(anilistId), Math.min(refreshAfter(ANILIST_STATUS[media.status ?? ""]), next));
    await consolidate(tx, titleId);
  }

  /**
   * What an AniList entry says beyond the title's details: its romaji and Japanese titles,
   * studios, score and next episode (`anime_entries`), and the anime it's related to
   * (`anime_relations`), each pointing at the catalogue's title where that's here already;
   * the crawl brings in the others.
   */
  private async keepAnimeEntry(tx: Tx, anilistId: number, media: AnilistTitle) {
    const [link] = await tx.select({ id: titleLinks.id }).from(titleLinks).where(and(eq(titleLinks.source, "anilist"), eq(titleLinks.sourceId, String(anilistId))));
    if (!link) return;
    const entry = {
      romaji: media.title.romaji ?? null,
      native: media.title.native ?? null,
      studios: media.studios?.nodes.filter((s) => s.isAnimationStudio).map((s) => s.name) ?? [],
      score: media.averageScore ?? null,
      nextEpisode: media.nextAiringEpisode?.episode ?? null,
      nextAirsAt: media.nextAiringEpisode ? media.nextAiringEpisode.airingAt * 1000 : null,
    };
    await tx.insert(animeEntries).values({ linkId: link.id, ...entry }).onConflictDoUpdate({ target: animeEntries.linkId, set: entry });
    const related = uniqueBy(
      (media.relations?.edges ?? []).filter((e) => e.node && e.node.id !== anilistId && e.node.type === "ANIME" && !e.node.isAdult && e.node.format !== "MUSIC" && ANIME_RELATIONS.includes(e.relationType ?? "")),
      (e) => e.node!.id,
    );
    const ids = related.map((e) => e.node!.id);
    await tx.delete(animeRelations).where(and(eq(animeRelations.linkId, link.id), ids.length ? notInArray(animeRelations.anilistId, ids) : sql`true`));
    if (!related.length) return;
    await tx
      .insert(animeRelations)
      .values(
        related.map((e, position) => ({
          linkId: link.id,
          anilistId: e.node!.id,
          relation: e.relationType!,
          position,
          relatedTitleId: sql`(SELECT l.title_id FROM title_links l WHERE l.source = 'anilist' AND l.source_id = ${String(e.node!.id)})`,
        })),
      )
      .onConflictDoUpdate({
        target: [animeRelations.linkId, animeRelations.anilistId],
        set: { relation: sql`excluded.relation`, position: sql`excluded.position`, relatedTitleId: sql`coalesce(${animeRelations.relatedTitleId}, excluded.related_title_id)` },
      });
  }

  // MARK: - Kitsu

  /**
   * Imports or refreshes a Kitsu entry: like an AniList one, a season (or part of one) or a
   * film, and the one site with English episode names for much anime. Only an entry the
   * anime id list or a link places: Kitsu makes no titles of its own.
   */
  async fromKitsu(kitsuId: number, tmdb?: Tmdb): Promise<string> {
    const { kitsu, ids } = this.animeClients();
    let target = await this.target("kitsu", String(kitsuId));
    if (!target) {
      await ids.ready().catch((err) => log.warn("The anime id list isn't available", err));
      const entry = ids.kitsu(kitsuId);
      if (entry?.anilistId) await this.fromAnilist(entry.anilistId, tmdb);
      else await this.entryOnTmdb(entry, tmdb);
      target = await this.target("kitsu", String(kitsuId));
    }
    if (!target) throw new CatalogueError("That Kitsu entry isn't any title's here.", 404);
    const anime = await kitsu.anime(kitsuId);
    if (!anime) throw new CatalogueError("Kitsu has no anime with that id.", 404);
    const list = target.seasonId && (anime.episodeCount ?? 0) <= KITSU_MAX_EPISODES ? await kitsu.episodes(kitsuId, KITSU_MAX_EPISODES) : [];
    await this.db.transaction((tx) => this.writeKitsu(tx, anime, list, target));
    this.filled(target.titleId);
    return target.titleId;
  }

  private async writeKitsu(tx: Tx, anime: KitsuDetails, list: KitsuEpisode[], target: EntryTarget) {
    const { titleId, seasonId, offset } = target;
    const t = anime.titles;
    const name = t.en || t.en_us || anime.canonicalTitle || t.en_jp || null;
    const fields: SourceFields = {
      title: name,
      originalTitle: t.ja_jp || t.en_jp || null,
      originalLanguage: "ja",
      overview: anime.synopsis,
      releaseDate: anime.startDate,
      lastAirDate: anime.endDate,
      status: KITSU_STATUS[anime.status ?? ""] ?? null,
      runtimeMin: anime.episodeLength,
      posterPath: anime.poster,
      backdropPath: anime.cover,
      voteAverage: anime.averageRating !== null ? anime.averageRating / 10 : null,
      adult: anime.nsfw,
      isAnime: true,
    };
    const place = await this.entryPlace(tx, "kitsu", target);
    if (place.first) await this.keepSource(tx, titleId, "kitsu", String(anime.id), fields);
    else if (place.last) await tx.update(titleSources).set({ status: fields.status, lastAirDate: fields.lastAirDate }).where(and(eq(titleSources.titleId, titleId), eq(titleSources.provider, "kitsu")));
    if (seasonId) {
      await this.keepSeasonSource(tx, seasonId, "kitsu", String(anime.id), { name, overview: anime.synopsis, airDate: anime.startDate, episodeCount: anime.episodeCount, posterPath: anime.poster });
      const count = Math.max(anime.episodeCount ?? 0, ...list.map((e) => e.number));
      const rows = new Map((await this.entryEpisodes(tx, titleId, seasonId, offset, count)).map((r) => [r.n, r.id]));
      await this.keepEpisodeSources(
        tx,
        "kitsu",
        String(anime.id),
        list.flatMap((e) =>
          rows.has(e.number) ? [{ episodeId: rows.get(e.number)!, name: e.title, overview: e.synopsis, airDate: e.airdate, runtimeMin: e.length, stillPath: e.thumbnail }] : [],
        ),
      );
    }
    // Its age rating, for profiles with a limit (contentRating.ts): the catalogue's, not asked of Kitsu then.
    const [link] = await tx.select({ id: titleLinks.id }).from(titleLinks).where(and(eq(titleLinks.source, "kitsu"), eq(titleLinks.sourceId, String(anime.id))));
    if (link) await tx.insert(animeEntries).values({ linkId: link.id, ageRating: anime.ageRating }).onConflictDoUpdate({ target: animeEntries.linkId, set: { ageRating: anime.ageRating } });
    await this.fetched(tx, "kitsu", String(anime.id), refreshAfter(fields.status));
    await consolidate(tx, titleId);
  }

  // MARK: - Anime entries

  /**
   * AniList and Kitsu without api_cache: what the catalogue needs of an entry is kept here,
   * and fetched again when its link is due (`refresh_after`), not before.
   */
  private animeClients(): AnimeClients {
    if (!this.anime) throw new CatalogueError("This server can't fetch anime details.", 503);
    this.uncachedAnime ??= { ids: this.anime.ids, anilist: this.anime.anilist.uncached(), kitsu: this.anime.kitsu.uncached() };
    return this.uncachedAnime;
  }
  private uncachedAnime?: AnimeClients;

  /** Where a link puts its entry, if it's linked. */
  private async target(provider: string, externalId: string, tx: Tx | Db = this.db): Promise<EntryTarget | undefined> {
    const [row] = await tx
      .select({ titleId: titleLinks.titleId, seasonId: titleLinks.seasonId, offset: titleLinks.episodeOffset, seasonNumber: seasons.seasonNumber })
      .from(titleLinks)
      .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
      .where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, externalId)));
    return row?.titleId ? { titleId: row.titleId, seasonId: row.seasonId, seasonNumber: row.seasonNumber, offset: row.offset } : undefined;
  }

  /**
   * Whether an entry is its title's first of that site (the show's details are its first
   * season's), or its last (how the show stands now): by season, then offset. An entry
   * for the whole title (a film, a show numbered straight through) is both.
   */
  private async entryPlace(tx: Tx, provider: string, target: EntryTarget): Promise<{ first: boolean; last: boolean }> {
    if (target.seasonNumber === null) return { first: true, last: true };
    const all = await tx
      .select({ n: seasons.seasonNumber, offset: titleLinks.episodeOffset })
      .from(titleLinks)
      .innerJoin(seasons, eq(seasons.id, titleLinks.seasonId))
      .where(and(eq(titleLinks.titleId, target.titleId), eq(titleLinks.source, provider)));
    const order = (x: { n: number; offset: number }) => (x.n > 0 ? x.n : 10_000) * 100_000 + x.offset;
    const mine = order({ n: target.seasonNumber, offset: target.offset });
    const orders = all.map(order);
    return { first: orders.every((o) => o >= mine), last: orders.every((o) => o <= mine) };
  }

  /** A title's season by number, made if it hasn't one; its id. */
  private async seasonRow(tx: Tx, titleId: string, seasonNumber: number): Promise<string> {
    await tx.insert(seasons).values({ titleId, seasonNumber }).onConflictDoNothing();
    const [row] = await tx.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, seasonNumber)));
    return row!.id;
  }

  /**
   * An entry's episodes 1…`count` in its season (from `offset` on); each one's id and
   * number in the entry. Ones the season hasn't yet are made, unless TMDB lists it: then
   * its episodes are TMDB's (an entry the id list misplaces would add ones it hasn't).
   */
  private async entryEpisodes(tx: Tx, titleId: string, seasonId: string, offset: number, count: number): Promise<{ id: string; n: number }[]> {
    if (count <= 0) return [];
    const [tmdbListed] = await tx.select({ n: count_() }).from(seasonSources).where(and(eq(seasonSources.seasonId, seasonId), eq(seasonSources.provider, "tmdb")));
    if (!tmdbListed?.n) {
      await tx
        .insert(episodes)
        .values(Array.from({ length: count }, (_, i) => ({ titleId, seasonId, episodeNumber: offset + i + 1 })))
        .onConflictDoNothing({ target: [episodes.seasonId, episodes.episodeNumber] });
    }
    const rows = await tx
      .select({ id: episodes.id, number: episodes.episodeNumber })
      .from(episodes)
      .where(and(eq(episodes.seasonId, seasonId), gt(episodes.episodeNumber, offset), lte(episodes.episodeNumber, offset + count)));
    return rows.map((r) => ({ id: r.id, n: r.number - offset }));
  }

  /** Episodes of an entry numbered straight through a show (its `n`s, counted from after `offset`), where its seasons' counts put them; by `n`. */
  private async absoluteEpisodes(tx: Tx, titleId: string, offset: number, ns: number[]): Promise<Map<number, string>> {
    const list = await tx
      .select({ id: seasons.id, n: seasons.seasonNumber, count: seasons.episodeCount })
      .from(seasons)
      .where(and(eq(seasons.titleId, titleId), gt(seasons.seasonNumber, 0)))
      .orderBy(asc(seasons.seasonNumber));
    const places = ns.flatMap((n) => {
      let remaining = offset + n;
      for (const s of list) {
        if (!s.count) return [];
        if (remaining <= s.count) return [{ n, seasonId: s.id, episode: remaining }];
        remaining -= s.count;
      }
      return [];
    });
    if (!places.length) return new Map();
    const rows = await tx
      .select({ id: episodes.id, seasonId: episodes.seasonId, number: episodes.episodeNumber })
      .from(episodes)
      .where(inArray(episodes.seasonId, [...new Set(places.map((p) => p.seasonId))]));
    const byPlace = new Map(rows.map((r) => [`${r.seasonId}:${r.number}`, r.id]));
    return new Map(places.flatMap((p) => (byPlace.has(`${p.seasonId}:${p.episode}`) ? [[p.n, byPlace.get(`${p.seasonId}:${p.episode}`)!] as const] : [])));
  }

  /**
   * Links anime entries (AniList, Kitsu, MAL and AniDB ids) to the seasons of a TMDB title
   * the anime id list puts them in (as the catalogue numbers them: an anime's release
   * seasons), from their offsets, or to the title when they're numbered straight through.
   * A link someone made to another title stays. A season TMDB doesn't list is left out,
   * or made with `makeSeasons`.
   */
  private async linkEntries(tx: Tx, titleId: string, kind: TitleKind, entries: AnimeEntry[], opts: { makeSeasons?: boolean } = {}) {
    if (!entries.length) return;
    const seasonIds = new Map((await tx.select({ id: seasons.id, n: seasons.seasonNumber }).from(seasons).where(eq(seasons.titleId, titleId))).map((s) => [s.n, s.id]));
    const layout = kind === "show" ? await storedLayout(tx, titleId) : null;
    const rows: (typeof titleLinks.$inferInsert)[] = [];
    for (const e of entries) {
      let seasonId: string | null = null;
      let episodeOffset = kind === "show" ? e.tmdbOffset : 0;
      if (kind === "show" && e.tmdbSeason !== undefined) {
        // Where its first episode is here.
        const first = layout ? layout.place(e.tmdbSeason, e.tmdbOffset + 1) : { season: e.tmdbSeason, episode: e.tmdbOffset + 1 };
        if (!first) continue;
        seasonId = seasonIds.get(first.season) ?? (opts.makeSeasons ? await this.seasonRow(tx, titleId, first.season) : null);
        if (!seasonId) continue;
        episodeOffset = first.episode - 1;
      }
      for (const [provider, id] of [["anilist", e.anilistId], ["kitsu", e.kitsuId], ["mal", e.malId], ["anidb", e.anidbId]] as const) {
        if (id) rows.push({ source: provider, sourceId: String(id), titleId, seasonId, episodeOffset });
      }
    }
    if (!rows.length) return;
    await tx
      .insert(titleLinks)
      .values(uniqueBy(rows, (r) => `${r.source}:${r.sourceId}`))
      .onConflictDoUpdate({
        target: [titleLinks.source, titleLinks.sourceId],
        set: { seasonId: sql`excluded.season_id`, episodeOffset: sql`excluded.episode_offset` },
        setWhere: sql`${titleLinks.titleId} = excluded.title_id`,
      });
    // An entry that moved to another season takes what it said of a season with it (its next fetch says it again).
    await tx.execute(sql`DELETE FROM season_sources ss USING title_links l, seasons s
      WHERE s.id = ss.season_id AND s.title_id = ${titleId} AND l.title_id = ${titleId} AND l.source = ss.provider AND l.source_id = ss.external_id
        AND l.season_id IS DISTINCT FROM ss.season_id`);
  }

  // MARK: - Sources

  /** Keeps a site's details of a title, all of them: a field it no longer has is cleared. */
  private async keepSource(tx: Tx, titleId: string, provider: Exclude<SourceProvider, "manual">, externalId: string, fields: SourceFields) {
    const values = { ...EMPTY_SOURCE, ...pickSource(fields), externalId, fetchedAt: Date.now() };
    await tx
      .insert(titleSources)
      .values({ titleId, provider, ...values })
      .onConflictDoUpdate({ target: [titleSources.titleId, titleSources.provider], set: values });
  }

  private async keepSeasonSource(tx: Tx, seasonId: string, provider: Exclude<SourceProvider, "manual">, externalId: string, fields: Omit<typeof seasonSources.$inferInsert, "seasonId" | "provider" | "externalId" | "fetchedAt">) {
    const values = { name: null, overview: null, airDate: null, episodeCount: null, posterPath: null, ...fields, fetchedAt: Date.now() };
    await tx
      .insert(seasonSources)
      .values({ seasonId, provider, externalId, ...values })
      .onConflictDoUpdate({ target: [seasonSources.seasonId, seasonSources.provider, seasonSources.externalId], set: values });
  }

  /** Keeps a site's details of episodes. */
  private async keepEpisodeSources(tx: Tx, provider: Exclude<SourceProvider, "manual">, externalId: string | null, list: (Omit<typeof episodeSources.$inferInsert, "provider" | "fetchedAt" | "externalId"> & { externalId?: string })[]) {
    const now = Date.now();
    const rows = uniqueBy(list, (r) => r.episodeId).map((r) => ({
      name: null,
      overview: null,
      airDate: null,
      runtimeMin: null,
      stillPath: null,
      voteAverage: null,
      ...r,
      provider,
      externalId: r.externalId ?? externalId ?? "",
      fetchedAt: now,
    }));
    for (let i = 0; i < rows.length; i += 500) {
      await tx
        .insert(episodeSources)
        .values(rows.slice(i, i + 500))
        .onConflictDoUpdate({
          target: [episodeSources.episodeId, episodeSources.provider],
          set: {
            externalId: sql`excluded.external_id`,
            name: sql`excluded.name`,
            overview: sql`excluded.overview`,
            airDate: sql`excluded.air_date`,
            runtimeMin: sql`excluded.runtime_min`,
            stillPath: sql`excluded.still_path`,
            voteAverage: sql`excluded.vote_average`,
            fetchedAt: now,
          },
        });
    }
  }

  /** Notes that a link was just fetched, and when it's due again. */
  private async fetched(tx: Tx, provider: string, externalId: string, refreshAt: number) {
    await tx
      .update(titleLinks)
      .set({ fetchedAt: Date.now(), refreshAfter: refreshAt })
      .where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, externalId)));
  }

  // MARK: - People

  /** Imports or refreshes a person: their details, biography in every language TMDB has, and credits (titles as stubs if new). Their id. */
  async fromTmdbPerson(tmdb: Tmdb, personTmdbId: number): Promise<string> {
    const p = await tmdb.cataloguePerson<TmdbCataloguePerson>(personTmdbId);
    return this.db.transaction(async (tx) => {
      const now = Date.now();
      const details = {
        name: p.name,
        biography: p.biography || null,
        birthday: p.birthday || null,
        deathday: p.deathday || null,
        placeOfBirth: p.place_of_birth || null,
        profilePath: p.profile_path ?? null,
        knownForDepartment: p.known_for_department || null,
        popularity: p.popularity ?? null,
        detailsAt: now,
        refreshAfter: now + 30 * DAY,
      };
      const personId = (await this.peopleFor(tx, [{ id: p.id, name: p.name, profile_path: p.profile_path }])).get(p.id)!;
      await tx.update(people).set(details).where(eq(people.id, personId));
      const bios = uniqueBy(
        (p.translations?.translations ?? []).map((t) => ({ personId, language: `${t.iso_639_1}-${t.iso_3166_1}`, biography: t.data.biography || null })).filter((t) => t.language !== "en-US" && t.biography),
        (t) => t.language,
      );
      // When a language's credits were last fetched stays.
      if (bios.length) await tx.insert(personTranslations).values(bios).onConflictDoUpdate({ target: [personTranslations.personId, personTranslations.language], set: { biography: sql`excluded.biography` } });
      await this.setPersonCredits(tx, personId, p.combined_credits, "en-US");
      return personId;
    });
  }

  /** A person's page in another language: their biography in it, and their credits' names in it (kept as stubs' translations). */
  async personInLanguage(tmdb: Tmdb, personId: string, personTmdbId: number, language: string) {
    const p = await tmdb.inLanguage<{ biography?: string; combined_credits?: { cast: TmdbPersonCredit[]; crew: TmdbPersonCredit[] } }>(`/person/${personTmdbId}`, { append_to_response: "combined_credits" });
    await this.db.transaction(async (tx) => {
      const entries = this.personEntries(p.combined_credits);
      if (entries.all.length) await this.stubs(tx, entries.all, language);
      await tx
        .insert(personTranslations)
        .values({ personId, language, biography: p.biography || null, fetchedAt: Date.now() })
        .onConflictDoUpdate({ target: [personTranslations.personId, personTranslations.language], set: { biography: sql`coalesce(excluded.biography, ${personTranslations.biography})`, fetchedAt: Date.now() } });
    });
  }

  private personEntries(found: { cast: TmdbPersonCredit[]; crew: TmdbPersonCredit[] } | undefined) {
    const titled = (c: TmdbPersonCredit) => (c.media_type === "movie" || c.media_type === "tv") && Number.isInteger(c.id) && c.id > 0;
    const cast = (found?.cast ?? []).filter(titled);
    const crew = (found?.crew ?? []).filter((c) => titled(c) && CREW_JOBS.has(c.job ?? ""));
    const entry = (c: TmdbPersonCredit) => ({ kind: (c.media_type === "tv" ? "show" : "movie") as TitleKind, item: c });
    return { cast, crew, all: [...cast, ...crew].map(entry) };
  }

  private async setPersonCredits(tx: Tx, personId: string, found: { cast: TmdbPersonCredit[]; crew: TmdbPersonCredit[] } | undefined, language: string) {
    await tx.delete(personCredits).where(eq(personCredits.personId, personId));
    const { cast, crew, all } = this.personEntries(found);
    if (!all.length) return;
    const ids = await this.stubs(tx, all, language);
    const values = [
      ...cast.map((c, ord) => ({ personId, role: "cast" as const, ord, titleId: ids[ord]!, character: c.character || null, job: null })),
      ...crew.map((c, ord) => ({ personId, role: "crew" as const, ord, titleId: ids[cast.length + ord]!, character: null, job: c.job || null })),
    ];
    for (let i = 0; i < values.length; i += 1_000) await tx.insert(personCredits).values(values.slice(i, i + 1_000));
  }

  // MARK: - Other languages

  /** A show's season names in another language, from its own answer in it (the episodes' come when a season is opened). */
  async showInLanguage(tmdb: Tmdb, titleId: string, showTmdbId: number, language: string) {
    const d = await tmdb.inLanguage<{ seasons?: { season_number: number; name?: string; overview?: string }[] }>(`/tv/${showTmdbId}`);
    const listed = new Map((d.seasons ?? []).map((s) => [s.season_number, s]));
    const own = await this.db.select({ id: seasons.id, seasonNumber: seasons.seasonNumber }).from(seasons).where(eq(seasons.titleId, titleId));
    const now = Date.now();
    const rows = own.map((s) => ({ seasonId: s.id, language, name: listed.get(s.seasonNumber)?.name || null, overview: listed.get(s.seasonNumber)?.overview || null, fetchedAt: now }));
    if (rows.length)
      await this.db
        .insert(seasonTranslations)
        .values(rows)
        .onConflictDoUpdate({ target: [seasonTranslations.seasonId, seasonTranslations.language], set: { name: sql`excluded.name`, overview: sql`excluded.overview`, fetchedAt: now } });
  }

  /** A season, and its episodes' names and overviews, in another language. */
  async seasonInLanguage(tmdb: Tmdb, seasonId: string, showTmdbId: number, seasonNumber: number, language: string) {
    // The TMDB seasons it's made of (its tmdb_season links), each from where its stretch starts; just TMDB's of its number without any.
    const links = await this.db
      .select({ sourceId: titleLinks.sourceId, offset: titleLinks.episodeOffset, titleId: titleLinks.titleId })
      .from(titleLinks)
      .where(and(eq(titleLinks.seasonId, seasonId), eq(titleLinks.source, TMDB_SEASON)));
    const stretches: SeasonPart[] = links.flatMap((l) => {
      const at = parseSeasonLink(l.sourceId);
      return at ? [{ tmdbSeason: at.tmdbSeason, from: at.from, season: seasonNumber, offset: l.offset }] : [];
    });
    if (!stretches.length) stretches.push({ tmdbSeason: seasonNumber, from: 1, season: seasonNumber, offset: 0 });
    const layout = links[0]?.titleId ? ((await storedLayout(this.db, links[0].titleId)) ?? tmdbLayout([])) : tmdbLayout([]);
    type Answer = { name?: string; overview?: string; episodes?: { id: number; episode_number: number; name?: string; overview?: string }[] };
    const answers = await Promise.all(stretches.map(async (p) => ({ p, d: await tmdb.inLanguage<Answer>(`/tv/${showTmdbId}/season/${p.tmdbSeason}`) })));
    // The season's own name and overview are TMDB's for the stretch it starts with, and the name only for ours of its number.
    const lead = answers.find((a) => a.p.from === 1 && a.p.offset === 0);
    await this.db.transaction(async (tx) => {
      const now = Date.now();
      const name = (lead && lead.p.tmdbSeason === seasonNumber && lead.d.name) || null;
      await tx
        .insert(seasonTranslations)
        .values({ seasonId, language, name, overview: lead?.d.overview || null, fetchedAt: now, episodesAt: now })
        .onConflictDoUpdate({ target: [seasonTranslations.seasonId, seasonTranslations.language], set: { name: sql`excluded.name`, overview: sql`excluded.overview`, fetchedAt: now, episodesAt: now } });
      const own = await tx
        .select({ id: episodes.id, tmdbId: titleLinks.sourceId, episodeNumber: episodes.episodeNumber })
        .from(episodes)
        .leftJoin(titleLinks, and(eq(titleLinks.episodeId, episodes.id), eq(titleLinks.source, "tmdb_episode")))
        .where(eq(episodes.seasonId, seasonId));
      const byTmdb = new Map(own.filter((e) => e.tmdbId !== null).map((e) => [Number(e.tmdbId), e.id]));
      const byNumber = new Map(own.map((e) => [e.episodeNumber, e.id]));
      const rows = uniqueBy(
        answers.flatMap(({ p, d }) =>
          (d.episodes ?? []).flatMap((e) => {
            const here = layout.place(p.tmdbSeason, e.episode_number);
            const episodeId = byTmdb.get(e.id) ?? (here && here.season === seasonNumber ? byNumber.get(here.episode) : undefined);
            return episodeId ? [{ episodeId, language, name: e.name || null, overview: e.overview || null }] : [];
          }),
        ),
        (r) => r.episodeId,
      );
      if (rows.length)
        await tx
          .insert(episodeTranslations)
          .values(rows)
          .onConflictDoUpdate({ target: [episodeTranslations.episodeId, episodeTranslations.language], set: { name: sql`excluded.name`, overview: sql`excluded.overview` } });
    });
  }

  /** TMDB's genres for films or shows: which they are, in English, and their names in `language`. */
  async genresIn(tmdb: Tmdb, type: "movie" | "tv", language: string) {
    const [english, local] = await Promise.all([tmdb.catalogueGenres(type), language === "en-US" ? null : tmdb.inLanguage<{ genres: { id: number; name: string }[] }>(`/genre/${type}/list`)]);
    await this.db.transaction(async (tx) => {
      const byTmdb = await this.genresFor(tx, english.genres, type === "movie" ? "movie" : "show", { listed: true });
      const names = (local?.genres ?? []).flatMap((g) => (byTmdb.has(g.id) && g.name ? [{ genreId: byTmdb.get(g.id)!, language, name: g.name }] : []));
      if (names.length) await tx.insert(genreTranslations).values(uniqueBy(names, (n) => n.genreId)).onConflictDoUpdate({ target: [genreTranslations.genreId, genreTranslations.language], set: { name: sql`excluded.name` } });
    });
  }

  // MARK: - Look-ups

  /**
   * Keeps what a look-up by an IMDb or TVDB id found: its title (a stub if it's new), linked
   * to that id, so the next look-up is the catalogue's.
   */
  async keepFound(provider: "imdb" | "tvdb", externalId: string, found: TmdbFound, language: string) {
    const entries = [...found.movie_results.map((item) => ({ kind: "movie" as TitleKind, item })), ...found.tv_results.map((item) => ({ kind: "show" as TitleKind, item }))].filter(
      (e) => Number.isInteger(e.item.id) && e.item.id > 0,
    );
    if (!entries.length) return;
    await this.retryOnce(() =>
      this.db.transaction(async (tx) => {
        const [titleId] = await this.stubs(tx, entries.slice(0, 1), language);
        if (titleId) await tx.insert(titleLinks).values({ source: provider, sourceId: externalId, titleId }).onConflictDoNothing();
      }),
    );
  }

  /**
   * Copies what a title shows in each place (in English; other languages are copied when
   * asked for), as it's fetched or refreshed: started now, finished in the background.
   */
  async copyArtwork(titleId: string) {
    if (!this.copies.store) return;
    const pictures = await this.db.select().from(images).where(and(eq(images.titleId, titleId), isNull(images.seasonId), isNull(images.episodeId)));
    for (const slot of SLOTS) {
      const best = bestFit(pictures, slot, "en-US");
      if (best) await this.copies.copyNow(best.id, SLOT_RULES[slot].sizes.map((size) => storedSize(best, size)));
    }
  }

  /** `entries`: the title's anime entries (animeEntriesFor); undefined keeps where its seasons go, and its links, as they are. */
  private async writeTmdb(tx: Tx, kind: TitleKind, d: TmdbCatalogueTitle, seasonList: TmdbCatalogueSeason[], allSeasons: boolean, entries: AnimeEntry[] | undefined): Promise<string> {
    const provider = kind === "movie" ? "tmdb_movie" : "tmdb_show";
    const collectionId = d.belongs_to_collection ? await this.upsertCollection(tx, d.belongs_to_collection) : null;
    const fields: TitleRow = {
      kind,
      dataSource: "tmdb",
      isAnime: d.original_language === "ja" && (d.genres ?? []).some((g) => g.id === 16),
      title: d.title || d.name || d.original_title || d.original_name || `TMDB ${d.id}`,
      originalTitle: d.original_title || d.original_name || d.title || d.name || `TMDB ${d.id}`,
      originalLanguage: d.original_language || null,
      spokenLanguages: codes((d.spoken_languages ?? []).map((l) => l.iso_639_1)),
      countries: codes(d.origin_country?.length ? d.origin_country : (d.production_countries ?? []).map((c) => c.iso_3166_1)),
      overview: d.overview || null,
      tagline: d.tagline || null,
      releaseDate: d.release_date || d.first_air_date || null,
      lastAirDate: d.last_air_date || null,
      status: d.status || null,
      runtimeMin: d.runtime || d.episode_run_time?.[0] || null,
      posterPath: d.poster_path ?? null,
      backdropPath: d.backdrop_path ?? null,
      popularity: d.popularity ?? null,
      voteAverage: d.vote_average ?? null,
      voteCount: d.vote_count ?? null,
      adult: !!d.adult,
      collectionId,
    };
    const titleId = await this.upsertTitle(tx, provider, String(d.id), fields);
    await this.keepSource(tx, titleId, "tmdb", String(d.id), fields);
    await this.fetched(tx, provider, String(d.id), refreshAfter(d.status, d.last_air_date || d.release_date));

    // Other sites' ids. One already given to another title stays with it.
    const ext = d.external_ids ?? {};
    const imdb = ext.imdb_id || d.imdb_id;
    const links = [imdb ? { source: "imdb", sourceId: imdb } : null, ext.tvdb_id ? { source: "tvdb", sourceId: String(ext.tvdb_id) } : null].filter((l) => !!l);
    if (links.length) await tx.insert(titleLinks).values(links.map((l) => ({ ...l, titleId }))).onConflictDoNothing();

    await this.setGenres(tx, titleId, kind, "tmdb", d.genres ?? []);

    await tx.delete(titleTranslations).where(eq(titleTranslations.titleId, titleId));
    const translations = (d.translations?.translations ?? [])
      .map((t) => ({ titleId, language: `${t.iso_639_1}-${t.iso_3166_1}`, title: t.data.title || t.data.name || null, overview: t.data.overview || null, tagline: t.data.tagline || null }))
      .filter((t) => t.language !== "en-US" && (t.title || t.overview || t.tagline));
    if (translations.length) await tx.insert(titleTranslations).values(uniqueBy(translations, (t) => t.language));

    await tx.delete(certifications).where(and(eq(certifications.titleId, titleId), isNull(certifications.seasonId)));
    const ratings = kind === "movie" ? movieRatings(d.release_dates?.results ?? []) : (d.content_ratings?.results ?? []).filter((r) => r.rating).map((r) => ({ country: r.iso_3166_1, rating: r.rating }));
    if (ratings.length) await tx.insert(certifications).values(uniqueBy(ratings, (r) => r.country).map((r) => ({ titleId, ...r })));
    await tx.delete(titleReleases).where(eq(titleReleases.titleId, titleId));
    const releases = (d.release_dates?.results ?? []).flatMap((r) =>
      r.release_dates.map((x) => ({ titleId, country: r.iso_3166_1, type: x.type, releaseDate: x.release_date?.slice(0, 10) || null, certification: x.certification || null, note: x.note || null })),
    );
    if (releases.length) await tx.insert(titleReleases).values(releases);

    await this.setCredits(tx, titleId, d);

    await tx.delete(videos).where(and(eq(videos.titleId, titleId), eq(videos.provider, "tmdb")));
    const clips = (d.videos?.results ?? []).map((v, ord) => ({ titleId, site: v.site, key: v.key, type: v.type, name: v.name ?? null, official: v.official ?? null, publishedAt: v.published_at ? Date.parse(v.published_at) || null : null, ord, provider: "tmdb" as const }));
    // One AniList has too becomes TMDB's, in TMDB's place.
    if (clips.length)
      await tx
        .insert(videos)
        .values(uniqueBy(clips, (v) => `${v.site}:${v.key}`))
        .onConflictDoUpdate({ target: [videos.titleId, videos.site, videos.key], set: { ord: sql`excluded.ord`, provider: "tmdb" } });

    const pictures: ImageInput[] = [
      ...(d.images?.posters ?? []).map((i) => tmdbPicture("poster", i)),
      ...(d.images?.backdrops ?? []).map((i) => tmdbPicture("backdrop", i)),
      ...(d.images?.logos ?? []).map((i) => tmdbPicture("logo", i)),
    ];
    await this.upsertImages(tx, titleId, pictures);

    await this.setRecommendations(tx, titleId, kind, d.recommendations?.results ?? []);

    if (kind === "show") {
      // Where TMDB's episodes go: as they're kept (the back office's grouping, or the anime
      // job's), else as TMDB has them. Kept as its tmdb_season links.
      const layout = await this.layoutFor(tx, titleId, (d.seasons ?? []).map((s) => s.season_number));
      if (allSeasons) await this.writeSeasons(tx, titleId, d, seasonList, layout);
      else await this.writeSeasonList(tx, titleId, d, layout);
      // Seasons filled in another layout are filled again when next opened.
      if ((await keepLayout(tx, titleId, d.id, layout)) && !allSeasons) await tx.update(seasons).set({ refreshAfter: 0 }).where(eq(seasons.titleId, titleId));
    }
    // Its anime entries (AniList's, Kitsu's…), each linked to the season it is.
    if (entries) await this.linkEntries(tx, titleId, kind, entries);
    await consolidate(tx, titleId);
    return titleId;
  }

  /**
   * The title for `provider`'s id, made with these fields if there's none. One that's here
   * takes them as a source (merged after, see sources.ts), and its film series.
   */
  private async upsertTitle(tx: Tx, provider: string, externalId: string, fields: TitleRow): Promise<string> {
    const now = Date.now();
    const found = await this.linked(provider, externalId, tx);
    if (found) {
      await tx
        .update(titles)
        .set({ detailLevel: "full", detailsAt: now, updatedAt: now, ...(fields.collectionId !== undefined ? { collectionId: fields.collectionId } : {}) })
        .where(eq(titles.id, found.id));
      return found.id;
    }
    const id = uuidv7();
    await tx.insert(titles).values({ ...fields, id, detailLevel: "full", detailsAt: now, updatedAt: now });
    const made = await tx.insert(titleLinks).values({ source: provider, sourceId: externalId, titleId: id }).onConflictDoNothing().returning({ id: titleLinks.id });
    if (!made.length) throw new MadeElsewhere();
    return id;
  }

  private async linked(provider: string, externalId: string, tx: Tx | Db = this.db): Promise<{ id: string; dataSource: TitleDataSource } | undefined> {
    const [row] = await tx
      .select({ id: titles.id, dataSource: titles.dataSource })
      .from(titleLinks)
      .innerJoin(titles, eq(titles.id, titleLinks.titleId))
      .where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, externalId)));
    return row;
  }

  private async retryOnce<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof MadeElsewhere) return run();
      throw err;
    }
  }

  private async upsertCollection(tx: Tx, c: NonNullable<TmdbCatalogueTitle["belongs_to_collection"]>) {
    const fields = { name: c.name, posterPath: c.poster_path ?? null, backdropPath: c.backdrop_path ?? null };
    const known = (await linkedIds(tx, "tmdb_collection", [c.id], "collection")).get(String(c.id));
    if (known) {
      await tx.update(collections).set(fields).where(eq(collections.id, known));
      return known;
    }
    const [row] = await tx.insert(collections).values(fields).returning({ id: collections.id });
    const linked = await addLinks(tx, "tmdb_collection", "collection", [{ sourceId: c.id, id: row!.id }]);
    if (linked.size) return row!.id;
    // Linked by another server meanwhile: that one is used.
    await tx.delete(collections).where(eq(collections.id, row!.id));
    return (await linkedIds(tx, "tmdb_collection", [c.id], "collection")).get(String(c.id))!;
  }

  /** A source's genres for a title, by name (one row per slug, whoever named it first), with TMDB's id when it has one. */
  private async setGenres(tx: Tx, titleId: string, kind: TitleKind, provider: Exclude<SourceProvider, "manual">, list: { id?: number; name: string }[]) {
    await tx.delete(titleGenres).where(and(eq(titleGenres.titleId, titleId), eq(titleGenres.provider, provider)));
    const ids = [...new Set((await this.genresFor(tx, list, kind)).values())];
    if (ids.length) await tx.insert(titleGenres).values(ids.map((genreId) => ({ titleId, genreId, provider }))).onConflictDoNothing();
  }

  /**
   * Genres by name, one row a slug (whoever named it first), each linked to its TMDB id when
   * it has one: the genres' ids here by TMDB's id, or by slug for one without. `listed`: on
   * the source's list of film or show genres (what the genre pages offer).
   */
  private async genresFor(tx: Tx, list: { id?: number; name: string }[], kind: TitleKind, opts: { listed?: boolean } = {}): Promise<Map<number | string, string>> {
    const out = new Map<number | string, string>();
    const named = uniqueBy(list.map((g) => ({ ...g, slug: slugOf(g.name) })).filter((g) => g.slug), (g) => g.slug);
    if (!named.length) return out;
    // One TMDB renamed keeps its row (and its titles).
    const known = await linkedIds(tx, "tmdb_genre", named.flatMap((g) => (g.id ? [g.id] : [])), "genre");
    const flags = { movie: kind === "movie", show: kind === "show", ...(opts.listed ? (kind === "movie" ? { movieList: true } : { showList: true }) : {}) };
    const fresh = named.filter((g) => !(g.id && known.has(String(g.id))));
    const made = fresh.length
      ? await tx
          .insert(genres)
          .values(fresh.map((g) => ({ slug: g.slug, name: g.name, ...flags })))
          .onConflictDoUpdate({
            target: genres.slug,
            set: {
              movie: sql`${genres.movie} OR excluded.movie`,
              show: sql`${genres.show} OR excluded.show`,
              movieList: sql`${genres.movieList} OR excluded.movie_list`,
              showList: sql`${genres.showList} OR excluded.show_list`,
            },
          })
          .returning({ id: genres.id, slug: genres.slug })
      : [];
    const bySlug = new Map(made.map((g) => [g.slug, g.id]));
    const toLink = fresh.flatMap((g) => (g.id && bySlug.has(g.slug) ? [{ sourceId: g.id, id: bySlug.get(g.slug)! }] : []));
    if (toLink.length) await addLinks(tx, "tmdb_genre", "genre", toLink);
    const linked = known.size ? [...known.values()] : [];
    if (linked.length) {
      const set = { ...(kind === "movie" ? { movie: true } : { show: true }), ...(opts.listed ? (kind === "movie" ? { movieList: true } : { showList: true }) : {}) };
      await tx.update(genres).set(set).where(inArray(genres.id, linked));
    }
    for (const g of named) {
      const id = (g.id && known.get(String(g.id))) || bySlug.get(g.slug);
      if (id) out.set(g.id ?? g.slug, id);
    }
    return out;
  }

  /**
   * People by their TMDB ids, linked: the ones known keep their rows (their names and
   * pictures brought up to date), the rest are made. Ours by TMDB's id.
   */
  private async peopleFor(tx: Tx, list: { id: number; name: string; profile_path?: string | null }[]): Promise<Map<number, string>> {
    const unique = uniqueBy(list, (p) => p.id);
    const out = new Map<number, string>();
    if (!unique.length) return out;
    const known = await linkedIds(tx, "tmdb_person", unique.map((p) => p.id), "person");
    const update = unique.filter((p) => known.has(String(p.id)));
    for (let i = 0; i < update.length; i += 500) {
      const rows = update.slice(i, i + 500).map((p) => sql`(${known.get(String(p.id))!}::uuid, ${p.name}::text, ${p.profile_path ?? null}::text)`);
      await tx.execute(sql`UPDATE people SET name = v.name, profile_path = v.profile FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, name, profile) WHERE people.id = v.id`);
    }
    const fresh = unique.filter((p) => !known.has(String(p.id))).map((p) => ({ ...p, personId: uuidv7() }));
    for (let i = 0; i < fresh.length; i += 500) await tx.insert(people).values(fresh.slice(i, i + 500).map((p) => ({ id: p.personId, name: p.name, profilePath: p.profile_path ?? null })));
    const linked = await addLinks(tx, "tmdb_person", "person", fresh.map((p) => ({ sourceId: p.id, id: p.personId })));
    // Linked by another server meanwhile: that one is used.
    const lost = fresh.filter((p) => !linked.has(String(p.id)));
    if (lost.length) {
      await tx.delete(people).where(inArray(people.id, lost.map((p) => p.personId)));
      for (const [sourceId, id] of await linkedIds(tx, "tmdb_person", lost.map((p) => p.id), "person")) known.set(sourceId, id);
    }
    for (const p of unique) {
      const id = known.get(String(p.id)) ?? linked.get(String(p.id));
      if (id) out.set(p.id, id);
    }
    return out;
  }

  private async setCredits(tx: Tx, titleId: string, d: TmdbCatalogueTitle) {
    await tx.delete(credits).where(eq(credits.titleId, titleId));
    const cast = [...(d.credits?.cast ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).slice(0, MAX_CAST);
    const crew = [...(d.created_by ?? []).map((p) => ({ ...p, job: "Creator", department: "Writing" })), ...(d.credits?.crew ?? []).filter((c) => CREW_JOBS.has(c.job))];
    const everyone = uniqueBy([...cast, ...crew], (p) => p.id);
    if (!everyone.length) return;
    const personOf = await this.peopleFor(tx, everyone);
    const values = [
      ...cast.map((p, ord) => ({ titleId, role: "cast" as const, ord, personId: personOf.get(p.id)!, character: p.character || null, job: null, department: null })),
      ...crew.map((p, ord) => ({ titleId, role: "crew" as const, ord, personId: personOf.get(p.id)!, character: null, job: p.job, department: p.department ?? null })),
    ];
    await tx.insert(credits).values(values);
  }

  /** TMDB's "more like this": each one a title of the catalogue, made with what the list says if it's new. */
  private async setRecommendations(tx: Tx, titleId: string, kind: TitleKind, items: TmdbListItem[]) {
    await tx.delete(recommendations).where(eq(recommendations.titleId, titleId));
    const list = uniqueBy(items.filter((i) => i.media_type !== "person"), (i) => `${i.media_type ?? kind}:${i.id}`).slice(0, 20);
    if (!list.length) return;
    const ids = await this.stubs(tx, list.map((item) => ({ kind: item.media_type === "tv" ? "show" : item.media_type === "movie" ? "movie" : kind, item })), "en-US");
    await tx.insert(recommendations).values(ids.filter((id) => id !== titleId).map((recommendedId, position) => ({ titleId, position, recommendedId })));
  }

  /**
   * The titles for a page of TMDB results (a list's or a search's), in its order: the ones
   * there are, and stubs made with the page's few fields for the rest. The page is in
   * `language`: in English it brings stubs' fields up to date, in another it's their
   * translation. A handful of statements, however long the page.
   */
  private async stubs(tx: Tx, entries: { kind: TitleKind; item: TmdbListItem }[], language: string): Promise<string[]> {
    const providerOf = (kind: TitleKind) => (kind === "movie" ? "tmdb_movie" : "tmdb_show");
    const keyOf = (e: { kind: TitleKind; item: TmdbListItem }) => `${providerOf(e.kind)}:${e.item.id}`;
    const unique = uniqueBy(entries, keyOf);
    if (!unique.length) return [];
    const look = async () => {
      const byProvider = (["movie", "show"] as const)
        .map((kind) => [providerOf(kind), unique.filter((e) => e.kind === kind).map((e) => String(e.item.id))] as const)
        .filter(([, ids]) => ids.length)
        .map(([provider, ids]) => and(eq(titleLinks.source, provider), inArray(titleLinks.sourceId, ids)));
      const rows = await tx
        .select({ source: titleLinks.source, sourceId: titleLinks.sourceId, id: titleLinks.titleId, level: titles.detailLevel, dataSource: titles.dataSource })
        .from(titleLinks)
        .innerJoin(titles, eq(titles.id, titleLinks.titleId))
        .where(or(...byProvider));
      return new Map(rows.map((r) => [`${r.source}:${r.sourceId}`, r]));
    };
    const first = await look();
    let known = first;
    const english = language.toLowerCase().startsWith("en");

    const missing = unique.filter((e) => !known.has(keyOf(e)));
    if (missing.length) {
      const made = missing.map((e) => ({ ...e, id: uuidv7() }));
      await tx.insert(titles).values(made.map((m) => ({ id: m.id, kind: m.kind, dataSource: "tmdb" as const, ...stubFields(m.item), updatedAt: Date.now() })));
      await tx
        .insert(titleSources)
        .values(made.map((m) => ({ titleId: m.id, provider: "tmdb" as const, externalId: String(m.item.id), ...EMPTY_SOURCE, ...stubFields(m.item), fetchedAt: Date.now() })))
        .onConflictDoNothing();
      const linked = await tx
        .insert(titleLinks)
        .values(made.map((m) => ({ source: providerOf(m.kind), sourceId: String(m.item.id), titleId: m.id })))
        .onConflictDoNothing()
        .returning({ titleId: titleLinks.titleId });
      const kept = new Set(linked.map((l) => l.titleId));
      // Made by another server meanwhile: that one is used.
      const lost = made.filter((m) => !kept.has(m.id)).map((m) => m.id);
      if (lost.length) await tx.delete(titles).where(inArray(titles.id, lost));
      await this.stubGenres(tx, made.filter((m) => kept.has(m.id)));
      known = await look();
    }
    if (english) {
      // Stubs brought up to date: one seen first in another language's list gets its English
      // name. Not one someone edited in the backoffice.
      const stale = unique.filter((e) => first.get(keyOf(e))?.level === "stub" && first.get(keyOf(e))?.dataSource === "tmdb");
      if (stale.length) {
        const rows = stale.map((e) => {
          const f = stubFields(e.item);
          return sql`(${known.get(keyOf(e))!.id}::uuid, ${f.title}::text, ${f.overview}::text, ${f.posterPath}::text, ${f.backdropPath}::text, ${f.popularity}::real, ${f.voteAverage}::real, ${f.voteCount}::int)`;
        });
        await tx.execute(sql`UPDATE title_sources SET title = v.title, overview = coalesce(v.overview, title_sources.overview), poster_path = coalesce(v.poster, title_sources.poster_path),
            backdrop_path = coalesce(v.backdrop, title_sources.backdrop_path), popularity = v.popularity, vote_average = v.vote_average, vote_count = v.vote_count, fetched_at = ${Date.now()}
          FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, title, overview, poster, backdrop, popularity, vote_average, vote_count)
          WHERE title_sources.title_id = v.id AND title_sources.provider = 'tmdb'`);
        // The titles too, unless the backoffice set something of theirs (merged at the next full import).
        await tx.execute(sql`UPDATE titles SET title = v.title, overview = coalesce(v.overview, titles.overview), poster_path = coalesce(v.poster, titles.poster_path),
            backdrop_path = coalesce(v.backdrop, titles.backdrop_path), popularity = v.popularity, vote_average = v.vote_average, vote_count = v.vote_count
          FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, title, overview, poster, backdrop, popularity, vote_average, vote_count)
          WHERE titles.id = v.id AND titles.detail_level = 'stub' AND NOT EXISTS (SELECT 1 FROM title_sources m WHERE m.title_id = titles.id AND m.provider = 'manual')`);
      }
    }
    if (!english) {
      // The page's names are this language's: kept as the stubs' translation (a full title has TMDB's own).
      const rows = unique
        .map((e) => ({ e, row: known.get(keyOf(e)) }))
        .filter(({ row }) => row?.level === "stub" && row.dataSource === "tmdb")
        .map(({ e, row }) => ({ titleId: row!.id!, language, title: e.item.title || e.item.name || null, overview: e.item.overview || null }));
      if (rows.length)
        await tx
          .insert(titleTranslations)
          .values(rows)
          .onConflictDoUpdate({ target: [titleTranslations.titleId, titleTranslations.language], set: { title: sql`excluded.title`, overview: sql`excluded.overview` } });
    }
    return entries.map((e) => known.get(keyOf(e))!.id!);
  }

  /**
   * Keeps a page of a list (trending, popular, discover…) under `key` until `expiresAt`:
   * its titles, stubs for those not here yet.
   */
  async keepList(key: string, kind: string, expiresAt: number, entries: { kind: TitleKind; item: TmdbListItem }[], language: string) {
    await this.retryOnce(() =>
      this.db.transaction(async (tx) => {
        const now = Date.now();
        await tx
          .insert(lists)
          .values({ key, kind, fetchedAt: now, expiresAt })
          .onConflictDoUpdate({ target: lists.key, set: { fetchedAt: now, expiresAt, lastError: null, lastErrorAt: null } });
        await tx.delete(listItems).where(eq(listItems.listKey, key));
        const ids = await this.stubs(tx, entries, language);
        if (ids.length) await tx.insert(listItems).values(ids.map((titleId, position) => ({ listKey: key, position, titleId })));
      }),
    );
  }

  /** Notes that refreshing a list failed (what's kept stays). */
  async listFailed(key: string, err: unknown) {
    await this.db
      .update(lists)
      .set({ lastError: err instanceof Error ? err.message : String(err), lastErrorAt: Date.now() })
      .where(eq(lists.key, key));
  }

  /** Keeps what a search found: its titles (stubs for those not here yet), in TMDB's order. People aren't kept. */
  async keepSearch(search: { kind: string; query: string; year: number; language: string }, entries: { kind: TitleKind; item: TmdbListItem }[]) {
    await this.retryOnce(() =>
      this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(searches)
          .values({ ...search, fetchedAt: Date.now() })
          .onConflictDoUpdate({ target: [searches.kind, searches.query, searches.year, searches.language], set: { fetchedAt: Date.now() } })
          .returning({ id: searches.id });
        await tx.delete(searchResults).where(eq(searchResults.searchId, row!.id));
        const ids = await this.stubs(tx, entries, search.language);
        if (ids.length) await tx.insert(searchResults).values(ids.map((titleId, position) => ({ searchId: row!.id, position, titleId })));
      }),
    );
  }

  /** A new stub's genres, from the page's genre ids. */
  private async stubGenres(tx: Tx, made: { id: string; kind: TitleKind; item: TmdbListItem }[]) {
    const wanted = [...new Set(made.flatMap((m) => m.item.genre_ids ?? []))];
    if (!wanted.length) return;
    const byTmdb = new Map<number, string>();
    for (const kind of ["movie", "show"] as const) {
      const named = wanted.filter((id) => TMDB_GENRES[id] && made.some((m) => m.kind === kind && m.item.genre_ids?.includes(id))).map((id) => ({ id, name: TMDB_GENRES[id]! }));
      for (const [id, genreId] of await this.genresFor(tx, named, kind)) if (typeof id === "number") byTmdb.set(id, genreId);
    }
    const links = made.flatMap((m) => [...new Set(m.item.genre_ids ?? [])].flatMap((g) => (byTmdb.has(g) ? [{ titleId: m.id, genreId: byTmdb.get(g)!, provider: "tmdb" as const }] : [])));
    if (links.length) await tx.insert(titleGenres).values(links).onConflictDoNothing();
  }

  private async writeSeasons(tx: Tx, titleId: string, d: TmdbCatalogueTitle, seasonList: TmdbCatalogueSeason[], layout: SeasonLayout) {
    // TMDB sometimes moves episodes, swapping numbers on the way: its episodes here step out
    // of the way first, then each goes where TMDB says. Any TMDB no longer has are removed.
    await tx.execute(sql`UPDATE episodes SET episode_number = -episode_number - 1 WHERE title_id = ${titleId} AND id IN (${tmdbEpisodes(titleId)})`);
    const listed = new Map((d.seasons ?? []).map((s) => [s.season_number, s]));
    for (const s of seasonList) await this.writeSeason(tx, titleId, s, listed.get(s.season_number), layout.partsOf(s.season_number));
    await tx.execute(sql`DELETE FROM episodes WHERE title_id = ${titleId} AND id IN (${tmdbEpisodes(titleId)}) AND episode_number < 0`);
    const at = async (e: { season_number: number; episode_number: number } | null | undefined) => {
      const place = e && layout.place(e.season_number, e.episode_number);
      if (!place) return null;
      const [row] = await tx
        .select({ id: episodes.id })
        .from(episodes)
        .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
        .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, place.season), eq(episodes.episodeNumber, place.episode)));
      return row?.id ?? null;
    };
    await tx.update(titles).set({ lastEpisodeId: await at(d.last_episode_to_air), nextEpisodeId: await at(d.next_episode_to_air) }).where(eq(titles.id, titleId));
  }

  /**
   * A show's seasons as its own answer lists them (as our seasons: a release season is
   * the stretch of TMDB's it is), without their episodes (those come when a season is
   * opened), and its last and next episodes, so what's airing needs no season.
   */
  private async writeSeasonList(tx: Tx, titleId: string, d: TmdbCatalogueTitle, layout: SeasonLayout) {
    // Each of our seasons once: from the stretch it starts with (a TMDB season's first, for
    // its name, overview and poster), as long as its stretches reach.
    const ours = new Map<number, { lead?: { s: NonNullable<TmdbCatalogueTitle["seasons"]>[number]; part: SeasonPart }; count: number }>();
    for (const s of d.seasons ?? []) {
      const parts = layout.partsOf(s.season_number);
      for (const [i, part] of parts.entries()) {
        const length = Math.max(0, Math.min(s.episode_count ?? 0, (parts[i + 1]?.from ?? Infinity) - 1) - part.from + 1);
        const season = ours.get(part.season) ?? { count: 0 };
        if (part.offset === 0 && (part.from === 1 || !season.lead)) season.lead = { s, part };
        season.count = Math.max(season.count, part.offset + length);
        ours.set(part.season, season);
      }
    }
    for (const [number, { lead, count }] of ours) {
      const own = !!lead && lead.part.from === 1;
      // A release season TMDB has no episodes of yet: the layout keeps its row.
      if (!own && !count) continue;
      const s = lead?.s;
      const name = own && s!.season_number === number ? s!.name || null : seasonName(number);
      const values = { titleId, seasonNumber: number, name, overview: own ? s!.overview || null : null, airDate: own ? s!.air_date || null : null, episodeCount: count || null, posterPath: own ? (s!.poster_path ?? null) : null };
      const [row] = await tx
        .insert(seasons)
        .values(values)
        .onConflictDoUpdate({ target: [seasons.titleId, seasons.seasonNumber], set: { name: values.name, overview: values.overview, airDate: values.airDate, episodeCount: values.episodeCount, posterPath: values.posterPath } })
        .returning({ id: seasons.id });
      await this.keepSeasonSource(tx, row!.id, "tmdb", "", { name: values.name, overview: values.overview, airDate: values.airDate, episodeCount: values.episodeCount, posterPath: values.posterPath });
    }
    const keep = async (e: TmdbCatalogueEpisode | null | undefined): Promise<string | null> => {
      const place = e && layout.place(e.season_number, e.episode_number);
      if (!e || !place) return null;
      const [season] = await tx.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, place.season)));
      if (!season) return null;
      const [here] = await tx
        .select({ id: episodes.id, tmdbId: titleLinks.sourceId })
        .from(episodes)
        .leftJoin(titleLinks, and(eq(titleLinks.episodeId, episodes.id), eq(titleLinks.source, "tmdb_episode")))
        .where(and(eq(episodes.seasonId, season.id), eq(episodes.episodeNumber, place.episode)));
      const fields = { name: e.name || null, overview: e.overview || null, airDate: e.air_date || null, runtimeMin: e.runtime ?? null, stillPath: e.still_path ?? null, voteAverage: e.vote_average ?? null };
      const source = (episodeId: string) => this.keepEpisodeSources(tx, "tmdb", null, [{ episodeId, externalId: e.id ? String(e.id) : "", ...fields }]);
      if (here) {
        // The season's own fill keeps it up to date; until then, what the show says of it.
        if (here.tmdbId === null || here.tmdbId === String(e.id)) {
          await tx.update(episodes).set(fields).where(eq(episodes.id, here.id));
          if (here.tmdbId === null && e.id) await addLinks(tx, "tmdb_episode", "episode", [{ sourceId: e.id, id: here.id, titleId }]);
          await source(here.id);
        }
        return here.id;
      }
      if (e.id && (await linkedIds(tx, "tmdb_episode", [e.id], "episode")).size) return null; // renumbered: the season's fill sorts it out
      const [made] = await tx.insert(episodes).values({ titleId, seasonId: season.id, episodeNumber: place.episode, ...fields }).returning({ id: episodes.id });
      if (e.id) await addLinks(tx, "tmdb_episode", "episode", [{ sourceId: e.id, id: made!.id, titleId }]);
      await source(made!.id);
      return made!.id;
    };
    await tx.update(titles).set({ lastEpisodeId: await keep(d.last_episode_to_air), nextEpisodeId: await keep(d.next_episode_to_air) }).where(eq(titles.id, titleId));
  }

  /**
   * A TMDB season and its episodes, from the season's own answer, as our seasons: `parts`
   * says which stretch of it each of ours is (just itself, for TMDB's own layout), and from
   * which of its episodes. Our seasons' ids by number.
   */
  private async writeSeason(tx: Tx, titleId: string, s: TmdbCatalogueSeason, summary: NonNullable<TmdbCatalogueTitle["seasons"]>[number] | undefined, parts: SeasonPart[]): Promise<Map<number, string>> {
    const now = Date.now();
    const all = uniqueBy(s.episodes, (e) => e.episode_number);
    // Our seasons of one TMDB season are filled together: they're due when it is.
    const refreshAfter = seasonRefreshAfter(s.episodes.map((e) => e.air_date));
    const written = new Map<number, string>();
    for (const [i, part] of parts.entries()) {
      const list = all.filter((e) => e.episode_number >= part.from && e.episode_number < (parts[i + 1]?.from ?? Infinity));
      const number = (e: { episode_number: number }) => e.episode_number - part.from + 1 + part.offset;
      if (part.offset > 0) {
        // Joined onto one of ours partway: its episodes go in; the season's details are its first stretch's.
        await tx.insert(seasons).values({ titleId, seasonNumber: part.season }).onConflictDoNothing();
        const [row] = await tx
          .update(seasons)
          .set({ detailsAt: now, refreshAfter: sql`LEAST(COALESCE(${seasons.refreshAfter}, ${refreshAfter}), ${refreshAfter})` })
          .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, part.season)))
          .returning({ id: seasons.id });
        written.set(part.season, row!.id);
        if (list.length) await this.writeEpisodes(tx, titleId, row!.id, list, number);
        continue;
      }
      // The stretch TMDB's season starts with has its name, overview and posters.
      const own = part.from === 1;
      if (!own && !list.length) {
        // A release season TMDB has no episodes of yet: filled, with what its other sources have.
        const [row] = await tx.update(seasons).set({ detailsAt: now, refreshAfter }).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, part.season))).returning({ id: seasons.id });
        if (row) written.set(part.season, row.id);
        continue;
      }
      const values = {
        titleId,
        seasonNumber: part.season,
        name: own && part.season === s.season_number ? s.name || summary?.name || null : seasonName(part.season),
        overview: own ? s.overview || summary?.overview || null : null,
        airDate: own ? s.air_date || summary?.air_date || null : list[0]?.air_date || null,
        episodeCount: (parts.length > 1 ? list.length : s.episodes.length || summary?.episode_count) || null,
        posterPath: own ? (s.poster_path ?? summary?.poster_path ?? null) : null,
        detailsAt: now,
        refreshAfter,
      };
      const [season] = await tx
        .insert(seasons)
        .values(values)
        .onConflictDoUpdate({
          target: [seasons.titleId, seasons.seasonNumber],
          set: { name: values.name, overview: values.overview, airDate: values.airDate, episodeCount: values.episodeCount, posterPath: values.posterPath, detailsAt: values.detailsAt, refreshAfter: values.refreshAfter },
        })
        .returning({ id: seasons.id });
      const seasonId = season!.id;
      written.set(part.season, seasonId);
      await this.keepSeasonSource(tx, seasonId, "tmdb", "", { name: values.name, overview: values.overview, airDate: values.airDate, episodeCount: values.episodeCount, posterPath: values.posterPath });
      if (list.length) await this.writeEpisodes(tx, titleId, seasonId, list, number);
      if (own) await this.upsertImages(tx, titleId, (s.images?.posters ?? []).map((i) => ({ ...tmdbPicture("poster", i), seasonId })));
    }
    return written;
  }

  /** TMDB's episodes of one of our seasons, numbered there by `number`, with their TMDB sources and stills. */
  private async writeEpisodes(tx: Tx, titleId: string, seasonId: string, list: TmdbCatalogueSeason["episodes"], number: (e: TmdbCatalogueSeason["episodes"][number]) => number) {
    if (!list.length) return;
    // Which are here already, by their links.
    const known = await linkedIds(tx, "tmdb_episode", list.map((e) => e.id), "episode");
    // Episodes made before the show came from TMDB (by hand, or AniList's) become TMDB's: linked where TMDB puts its own.
    const unknown = list.filter((e) => !known.has(String(e.id)));
    if (unknown.length) {
      const here = await tx
        .select({ id: episodes.id, n: episodes.episodeNumber })
        .from(episodes)
        .where(
          and(
            eq(episodes.seasonId, seasonId),
            inArray(episodes.episodeNumber, unknown.map(number)),
            sql`NOT EXISTS (SELECT 1 FROM title_links l WHERE l.episode_id = ${episodes.id} AND l.source = 'tmdb_episode')`,
          ),
        );
      const byNumber = new Map(here.map((r) => [r.n, r.id]));
      const adopted = await addLinks(tx, "tmdb_episode", "episode", unknown.flatMap((e) => (byNumber.has(number(e)) ? [{ sourceId: e.id, id: byNumber.get(number(e))!, titleId }] : [])));
      for (const [sourceId, id] of adopted) known.set(sourceId, id);
    }
    const fields = (e: TmdbCatalogueSeason["episodes"][number]) => ({
      name: e.name || null,
      overview: e.overview || null,
      airDate: e.air_date || null,
      runtimeMin: e.runtime ?? null,
      stillPath: e.still_path ?? null,
      voteAverage: e.vote_average ?? null,
    });
    // The ones here go where TMDB says, with what it says of them.
    const update = list.filter((e) => known.has(String(e.id)));
    for (let i = 0; i < update.length; i += 500) {
      const rows = update.slice(i, i + 500).map((e) => {
        const f = fields(e);
        return sql`(${known.get(String(e.id))!}::uuid, ${number(e)}::int, ${f.name}::text, ${f.overview}::text, ${f.airDate}::date, ${f.runtimeMin}::int, ${f.stillPath}::text, ${f.voteAverage}::real)`;
      });
      await tx.execute(sql`UPDATE episodes SET title_id = ${titleId}, season_id = ${seasonId}, episode_number = v.number, name = v.name, overview = v.overview, air_date = v.air_date,
          runtime_min = v.runtime_min, still_path = v.still_path, vote_average = v.vote_average
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, number, name, overview, air_date, runtime_min, still_path, vote_average) WHERE episodes.id = v.id`);
    }
    // The rest are made, and linked.
    const fresh = list.filter((e) => !known.has(String(e.id))).map((e) => ({ e, id: uuidv7() }));
    for (let i = 0; i < fresh.length; i += 500)
      await tx.insert(episodes).values(fresh.slice(i, i + 500).map(({ e, id }) => ({ id, titleId, seasonId, episodeNumber: number(e), ...fields(e) })));
    for (const [sourceId, id] of await addLinks(tx, "tmdb_episode", "episode", fresh.map(({ e, id }) => ({ sourceId: e.id, id, titleId })))) known.set(sourceId, id);
    const episodeOf = new Map([...known].map(([sourceId, id]) => [Number(sourceId), id]));
    await this.keepEpisodeSources(
      tx,
      "tmdb",
      null,
      list.flatMap((e) =>
        episodeOf.has(e.id)
          ? [{ episodeId: episodeOf.get(e.id)!, externalId: String(e.id), name: e.name || null, overview: e.overview || null, airDate: e.air_date || null, runtimeMin: e.runtime ?? null, stillPath: e.still_path ?? null, voteAverage: e.vote_average ?? null }]
          : [],
      ),
    );
    await this.upsertImages(
      tx,
      titleId,
      list.filter((e) => e.still_path).map((e) => ({ kind: "still" as const, source: "tmdb" as const, sourceRef: e.still_path!, language: null, seasonId, episodeId: episodeOf.get(e.id) ?? null })),
    );
  }

  /** Adds pictures it hasn't yet, and updates what's known of those it has. Ones the source dropped stay (a pick may use them). */
  private async upsertImages(tx: Tx, titleId: string, list: ImageInput[]) {
    const unique = uniqueBy(list, (i) => `${i.source}:${i.sourceRef}`);
    for (let i = 0; i < unique.length; i += 500) {
      await tx
        .insert(images)
        .values(unique.slice(i, i + 500).map((p) => ({ titleId, seasonId: p.seasonId ?? null, episodeId: p.episodeId ?? null, kind: p.kind, source: p.source, sourceRef: p.sourceRef, width: p.width ?? null, height: p.height ?? null, language: p.language, voteAverage: p.voteAverage ?? null, voteCount: p.voteCount ?? null })))
        .onConflictDoUpdate({
          target: [images.titleId, images.source, images.sourceRef],
          targetWhere: sql`title_id IS NOT NULL`,
          set: {
            width: sql`coalesce(excluded.width, ${images.width})`,
            height: sql`coalesce(excluded.height, ${images.height})`,
            language: sql`excluded.language`,
            voteAverage: sql`excluded.vote_average`,
            voteCount: sql`excluded.vote_count`,
            // A still follows its episode when it moves to another season.
            seasonId: sql`CASE WHEN excluded.kind = 'still' THEN excluded.season_id ELSE ${images.seasonId} END`,
          },
        });
    }
  }
}

interface ImageInput {
  kind: ImageKind;
  source: "tmdb" | "anilist";
  sourceRef: string;
  width?: number | null;
  height?: number | null;
  language: string | null;
  voteAverage?: number | null;
  voteCount?: number | null;
  seasonId?: string | null;
  episodeId?: string | null;
}

const tmdbPicture = (kind: ImageKind, i: TmdbImage): ImageInput => ({
  kind,
  source: "tmdb",
  sourceRef: i.file_path,
  width: i.width ?? null,
  height: i.height ?? null,
  language: i.iso_639_1 ?? null,
  voteAverage: i.vote_average ?? null,
  voteCount: i.vote_count ?? null,
});

/** A list item's fields, for a stub. */
const stubFields = (item: TmdbListItem) => ({
  title: item.title || item.name || `TMDB ${item.id}`,
  originalTitle: item.original_title || item.original_name || item.title || item.name || `TMDB ${item.id}`,
  originalLanguage: item.original_language || null,
  overview: item.overview || null,
  releaseDate: item.release_date || item.first_air_date || null,
  posterPath: item.poster_path ?? null,
  backdropPath: item.backdrop_path ?? null,
  popularity: item.popularity ?? null,
  voteAverage: item.vote_average ?? null,
  voteCount: item.vote_count ?? null,
});

/** TMDB's genres (films' and shows'), by id: a list's items name theirs by id only. */
const TMDB_GENRES: Record<number, string> = {
  28: "Action",
  12: "Adventure",
  16: "Animation",
  35: "Comedy",
  80: "Crime",
  99: "Documentary",
  18: "Drama",
  10751: "Family",
  14: "Fantasy",
  36: "History",
  27: "Horror",
  10402: "Music",
  9648: "Mystery",
  10749: "Romance",
  878: "Science Fiction",
  10770: "TV Movie",
  53: "Thriller",
  10752: "War",
  37: "Western",
  10759: "Action & Adventure",
  10762: "Kids",
  10763: "News",
  10764: "Reality",
  10765: "Sci-Fi & Fantasy",
  10766: "Soap",
  10767: "Talk",
  10768: "War & Politics",
};

/** Where the catalogue notes when it last fetched TMDB's genre list for films or shows in a language. */

/** "Action & Adventure" → "action-adventure". */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** A film's rating per country: the theatrical release's (type 3) if it has one, else any. */
function movieRatings(results: { iso_3166_1: string; release_dates: { certification: string; type: number }[] }[]) {
  return results.flatMap((r) => {
    const rated = r.release_dates.filter((d) => d.certification);
    const pick = rated.find((d) => d.type === 3) ?? rated[0];
    return pick ? [{ country: r.iso_3166_1, rating: pick.certification }] : [];
  });
}

/** When a season is worth fetching again: tomorrow while it's airing (or about to), else in a fortnight. */
function seasonRefreshAfter(airDates: (string | null | undefined)[]): number {
  const now = Date.now();
  const days = airDates.map((d) => (d ? Date.parse(d) : NaN));
  const airing = days.some((d) => Number.isNaN(d) || d > now - 30 * DAY);
  return now + (airing ? DAY : 14 * DAY);
}

/** When a title is worth fetching again: soon for one still airing, rarely for one long finished. */
function refreshAfter(status: string | null | undefined, lastDate?: string | null): number {
  const now = Date.now();
  if (status === "Returning Series" || status === "In Production" || status === "Post Production" || status === "Planned") return now + DAY;
  const age = lastDate ? now - Date.parse(lastDate) : Infinity;
  return now + (age > 365 * DAY ? 30 * DAY : 7 * DAY);
}

/** The AniList relations a title page shows (as "Related"), in this order. */
export const ANIME_RELATIONS = ["SEQUEL", "PREQUEL", "SIDE_STORY", "SPIN_OFF", "ALTERNATIVE"];
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const ANILIST_STATUS: Record<string, string> = { FINISHED: "Ended", RELEASING: "Returning Series", NOT_YET_RELEASED: "Planned", CANCELLED: "Canceled", HIATUS: "On Hiatus" };
const KITSU_STATUS: Record<string, string> = { finished: "Ended", current: "Returning Series", upcoming: "Planned", unreleased: "Planned", tba: "Planned" };

/** An AniList entry's details, as a title's source. */
function anilistFields(anilistId: number, media: AnilistTitle): SourceFields {
  return {
    title: media.title.english || media.title.romaji || media.title.native || `AniList ${anilistId}`,
    originalTitle: media.title.native || media.title.romaji || media.title.english || `AniList ${anilistId}`,
    originalLanguage: "ja",
    overview: plainText(media.description),
    releaseDate: dateOf(media.startDate),
    lastAirDate: dateOf(media.endDate),
    status: ANILIST_STATUS[media.status ?? ""] ?? null,
    runtimeMin: media.duration ?? null,
    posterPath: media.coverImage?.extraLarge ?? media.coverImage?.large ?? null,
    backdropPath: media.bannerImage ?? null,
    voteAverage: media.averageScore != null ? media.averageScore / 10 : null,
    adult: !!media.isAdult,
    isAnime: true,
  };
}

const dateOf = (d: AnilistDate | null | undefined) => (d?.year ? `${d.year}-${String(d.month ?? 1).padStart(2, "0")}-${String(d.day ?? 1).padStart(2, "0")}` : null);

/** AniList's descriptions keep the odd <br> and <i>. */
const plainText = (html: string | null | undefined) =>
  html
    ? html
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/\n{3,}/g, "\n\n")
        .trim() || null
    : null;

/** Codes in their order without blanks, repeats or "xx" (TMDB's "no language"); null if none. */
function codes(list: string[]): string[] | null {
  const kept = [...new Set(list.filter((c) => c && c !== "xx"))];
  return kept.length ? kept : null;
}

function uniqueBy<T>(list: T[], key: (item: T) => unknown): T[] {
  const seen = new Set<unknown>();
  return list.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

