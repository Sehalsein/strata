import { timed } from "../api/timing";
import { logger } from "../log";
import { CachedMissing, type ApiCache } from "./apiCache";
import { globalFetch } from "../net";

const FETCH_TIMEOUT_MS = 8_000;
const REFRESH_BACKOFF_MS = 60_000;
const log = logger("tmdb");
const BASE = "https://api.themoviedb.org/3";
const HOUR = 3_600_000;

/** Ids go into request paths: whole numbers only (season 0 = specials is allowed). */
function assertTmdbId(id: number, zeroOk = false) {
  if (!Number.isInteger(id) || id < (zeroOk ? 0 : 1)) throw new TmdbError("That title isn't in the catalog.", 404);
}
const DAY = 24 * HOUR;

export class TmdbError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// Subsets of TMDB's response shapes — only fields Strata reads.
export interface TmdbListItem {
  id: number;
  /** The catalogue's id for it, on what the catalogue answers (never on TMDB's own). */
  strata_id?: string;
  media_type?: "movie" | "tv" | "person";
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  release_date?: string;
  first_air_date?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  vote_count?: number;
  popularity?: number;
  genre_ids?: number[];
}
export interface TmdbPage<T = TmdbListItem> {
  page: number;
  results: T[];
  total_pages: number;
  total_results: number;
}
export interface TmdbCredits {
  /** `strata_id`: the person's catalogue id, on what the catalogue answers. */
  cast: { id: number; strata_id?: string; name: string; character?: string; profile_path?: string | null; order?: number }[];
  crew: { id: number; strata_id?: string; name: string; job: string; department?: string; profile_path?: string | null }[];
}
/** A title's logo (its name as artwork), from `images`. */
export interface TmdbLogo {
  file_path: string;
  iso_639_1?: string | null;
  vote_average?: number;
}
export interface TmdbMovie {
  id: number;
  imdb_id?: string | null;
  title: string;
  original_title?: string;
  tagline?: string;
  overview?: string;
  release_date?: string;
  runtime?: number | null;
  genres: { id: number; name: string }[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  belongs_to_collection?: { id: number; strata_id?: string; name: string; poster_path?: string | null } | null;
  /** ISO 639-1, e.g. "en". */
  original_language?: string;
  spoken_languages?: { iso_639_1: string; english_name?: string; name?: string }[];
  production_countries?: { iso_3166_1: string; name?: string }[];
  credits?: TmdbCredits;
  recommendations?: TmdbPage;
  release_dates?: { results: { iso_3166_1: string; release_dates: { certification: string; type: number; release_date?: string; note?: string }[] }[] };
  external_ids?: { imdb_id?: string | null };
  videos?: { results: { key: string; site: string; type: string; official?: boolean; name: string }[] };
  /** With `images` appended: logos in the server's language, English and no language. */
  images?: { logos?: TmdbLogo[] };
}
export interface TmdbShow {
  id: number;
  name: string;
  original_name?: string;
  tagline?: string;
  overview?: string;
  first_air_date?: string;
  last_air_date?: string;
  status?: string;
  episode_run_time?: number[];
  genres: { id: number; name: string }[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  number_of_seasons?: number;
  seasons: { season_number: number; name: string; episode_count: number; air_date?: string | null; poster_path?: string | null; overview?: string }[];
  /** ISO 639-1, e.g. "en". */
  original_language?: string;
  spoken_languages?: TmdbMovie["spoken_languages"];
  origin_country?: string[];
  production_countries?: TmdbMovie["production_countries"];
  created_by?: { id: number; name: string; profile_path?: string | null }[];
  last_episode_to_air?: { season_number: number; episode_number: number; air_date?: string } | null;
  next_episode_to_air?: { season_number: number; episode_number: number; air_date?: string } | null;
  credits?: TmdbCredits;
  recommendations?: TmdbPage;
  content_ratings?: { results: { iso_3166_1: string; rating: string }[] };
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
  videos?: TmdbMovie["videos"];
  /** With `images` appended: logos in the server's language, English and no language. */
  images?: { logos?: TmdbLogo[] };
}
export interface TmdbPersonCredit extends TmdbListItem {
  media_type: "movie" | "tv";
  character?: string;
  job?: string;
  popularity?: number;
  vote_count?: number;
}
export interface TmdbPerson {
  id: number;
  name: string;
  biography?: string;
  birthday?: string | null;
  deathday?: string | null;
  place_of_birth?: string | null;
  profile_path?: string | null;
  known_for_department?: string;
  combined_credits?: { cast: TmdbPersonCredit[]; crew: TmdbPersonCredit[] };
}

export interface TmdbEpisode {
  id: number;
  /** The catalogue's id for it, on what the catalogue answers. */
  strata_id?: string;
  season_number: number;
  episode_number: number;
  name: string;
  overview?: string;
  air_date?: string | null;
  runtime?: number | null;
  still_path?: string | null;
  vote_average?: number;
}
export interface TmdbSeason {
  id: number;
  season_number: number;
  name: string;
  overview?: string;
  air_date?: string | null;
  poster_path?: string | null;
  episodes: TmdbEpisode[];
}

/** What a page of titles is: what the catalogue keeps it under, and which kind its titles are when TMDB doesn't say. */
export interface PageInfo {
  type: "movie" | "tv";
}
/** A search, as the catalogue keeps it. */
export interface SearchInfo {
  kind: "movie" | "show" | "multi";
  query: string;
  year?: number;
}

/**
 * TMDB, with answers kept in `api_cache`. `CatalogueTmdb` (catalog/store/reader.ts) is the
 * one households use: titles, seasons, lists and searches from the catalogue's tables.
 */
export class Tmdb {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(
    protected readonly cache: ApiCache,
    protected readonly getKey: () => string | undefined,
    protected readonly getLanguage: () => string,
    protected readonly fetchImpl: typeof fetch = globalFetch,
  ) {}

  /** The language titles are fetched in ("en-US"). */
  get language(): string {
    return this.getLanguage();
  }

  get configured(): boolean {
    return !!this.getKey();
  }

  /** Validates a key without caching anything. */
  async testKey(key: string): Promise<boolean> {
    const res = await this.fetchImpl(this.url("/configuration", {}, key), { headers: this.headers(key) });
    return res.ok;
  }

  movie(id: number) {
    assertTmdbId(id);
    return this.get<TmdbMovie>(`/movie/${id}`, { append_to_response: "credits,recommendations,release_dates,external_ids,videos,images", include_image_language: this.imageLanguages() }, 3 * DAY);
  }
  show(id: number) {
    assertTmdbId(id);
    return this.get<TmdbShow>(`/tv/${id}`, { append_to_response: "credits,recommendations,content_ratings,external_ids,videos,images", include_image_language: this.imageLanguages() }, DAY);
  }
  /** Which logos `images` brings: the server's language, then English, then textless. */
  private imageLanguages() {
    const lang = this.getLanguage().split("-")[0]?.toLowerCase() || "en";
    return [...new Set([lang, "en", "null"])].join(",");
  }
  season(showId: number, season: number) {
    assertTmdbId(showId);
    assertTmdbId(season, true);
    return this.get<TmdbSeason>(`/tv/${showId}/season/${season}`, {}, DAY);
  }
  searchMovie(query: string, year?: number) {
    return this.searchPage({ kind: "movie", query: normalizeQuery(query), year }, "/search/movie", { query: normalizeQuery(query), ...(year ? { year: String(year) } : {}) }, DAY);
  }
  searchShow(query: string, year?: number) {
    return this.searchPage({ kind: "show", query: normalizeQuery(query), year }, "/search/tv", { query: normalizeQuery(query), ...(year ? { first_air_date_year: String(year) } : {}) }, DAY);
  }
  searchMulti(query: string) {
    return this.searchPage({ kind: "multi", query: normalizeQuery(query) }, "/search/multi", { query: normalizeQuery(query) }, 6 * HOUR);
  }
  genres(type: "movie" | "tv") {
    return this.get<{ genres: { id: number; name: string }[] }>(`/genre/${type}/list`, {}, 7 * DAY);
  }
  /** TMDB discover: `params` are passed through (with_genres, sort_by, date bounds…). */
  discover(type: "movie" | "tv", params: Record<string, string>) {
    return this.page({ type }, `/discover/${type}`, { include_adult: "false", ...params }, 6 * HOUR);
  }
  person(id: number) {
    return this.get<TmdbPerson>(`/person/${id}`, { append_to_response: "combined_credits" }, 3 * DAY);
  }
  trending(type: "movie" | "tv", page = 1) {
    return this.page({ type }, `/trending/${type}/week`, page > 1 ? { page: String(page) } : {}, 6 * HOUR);
  }
  popular(type: "movie" | "tv", page = 1) {
    return this.page({ type }, `/${type}/popular`, page > 1 ? { page: String(page) } : {}, 12 * HOUR);
  }
  topRated(type: "movie" | "tv", page = 1) {
    return this.page({ type }, `/${type}/top_rated`, page > 1 ? { page: String(page) } : {}, DAY);
  }
  /** The movie or show TMDB knows by another site's id: IMDb ("tt…") or TVDB. */
  find(externalId: string, source: "imdb_id" | "tvdb_id") {
    if (!/^(tt\d{1,10}|\d{1,10})$/.test(externalId)) throw new TmdbError("That isn't an id TMDB can look up.", 400);
    return this.get<{ movie_results: TmdbListItem[]; tv_results: TmdbListItem[] }>(`/find/${externalId}`, { external_source: source }, 7 * DAY);
  }
  /** Films in cinemas in `region` now. */
  nowPlaying(region: string, page = 1) {
    return this.page({ type: "movie" }, "/movie/now_playing", { region, ...(page > 1 ? { page: String(page) } : {}) }, 6 * HOUR);
  }

  /** A page of a list (trending, popular, discover…), kept for `ttl`. */
  protected page(_info: PageInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    return this.get<TmdbPage>(path, params, ttl);
  }
  /** A page of search results, kept for `ttl`. */
  protected searchPage(_info: SearchInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    return this.get<TmdbPage>(path, params, ttl);
  }
  /** TMDB's answer now, in the household's language, kept nowhere: for what the catalogue keeps itself. */
  protected fresh<T>(path: string, params: Record<string, string>): Promise<T> {
    return this.uncached<T>(path, { ...params, language: this.getLanguage() });
  }
  /** TMDB's answer now in the household's language, kept nowhere: what the catalogue keeps of another language. */
  inLanguage<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    return this.fresh<T>(path, params);
  }
  /** A person, their credits and their biography in every language TMDB has, for the catalogue tables. */
  cataloguePerson<T>(id: number): Promise<T> {
    assertTmdbId(id);
    return this.uncached<T>(`/person/${id}`, { append_to_response: "combined_credits,translations" });
  }
  /** TMDB's genres in English, kept nowhere (the catalogue names its genres in English). */
  catalogueGenres(type: "movie" | "tv") {
    return this.uncached<{ genres: { id: number; name: string }[] }>(`/genre/${type}/list`, {});
  }

  /**
   * Everything about a title for the catalogue tables, in one request: its text in English
   * (other languages come as translations) and every picture TMDB has, in every language.
   * Not kept in `api_cache`: the tables are the copy.
   */
  catalogueTitle<T>(kind: "movie" | "show", id: number): Promise<T> {
    assertTmdbId(id);
    const ratings = kind === "movie" ? "release_dates" : "content_ratings";
    return this.uncached<T>(`/${kind === "movie" ? "movie" : "tv"}/${id}`, { append_to_response: `credits,recommendations,${ratings},external_ids,videos,images,translations` });
  }
  /** A season's episodes and every poster of it, for the catalogue tables. */
  catalogueSeason<T>(showId: number, season: number): Promise<T> {
    assertTmdbId(showId);
    assertTmdbId(season, true);
    return this.uncached<T>(`/tv/${showId}/season/${season}`, { append_to_response: "images" });
  }

  protected async uncached<T>(path: string, params: Record<string, string>): Promise<T> {
    const key = this.getKey();
    if (!key) throw new TmdbError("The movie catalog isn't set up yet. Add a TMDB key in the server dashboard.", 503);
    try {
      return await timed("tmdb", () => this.fetch<T>(path, params, key));
    } catch (err) {
      if (err instanceof TmdbError) throw err;
      throw new TmdbError("The movie catalog isn't responding. Try again in a moment.", 502);
    }
  }

  private async get<T>(path: string, params: Record<string, string>, ttl: number): Promise<T> {
    const key = this.getKey();
    if (!key) throw new TmdbError("The movie catalog isn't set up yet. Add a TMDB key in the server dashboard.", 503);
    const query = { ...params, language: this.getLanguage() };
    const cacheKey = path + "?" + new URLSearchParams(Object.entries(query).sort()).toString();
    try {
      return await this.cache.get<T>(
        cacheKey,
        // A title TMDB doesn't have (a stale anime mapping, say) is remembered for a day
        // rather than asked about on every page view.
        { ttl, maxStale: Infinity, missingTtl: DAY, missing: (err) => err instanceof TmdbError && err.status === 404, backoff: REFRESH_BACKOFF_MS },
        () => timed("tmdb", () => this.fetch<T>(path, query, key)),
      );
    } catch (err) {
      if (err instanceof CachedMissing) throw new TmdbError("That title isn't in the catalog.", 404);
      if (err instanceof TmdbError) throw err;
      throw new TmdbError("The movie catalog isn't responding. Try again in a moment.", 502);
    }
  }

  private fetch<T>(path: string, query: Record<string, string>, key: string): Promise<T> {
    return this.limited(async () => {
      // A hung request would hold one of the few slots and stall every page behind it.
      const res = await this.fetchImpl(this.url(path, query, key), { headers: this.headers(key), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        log.warn(`TMDB ${path} failed: ${res.status}`);
        throw new TmdbError(res.status === 404 ? "That title isn't in the catalog." : "The movie catalog isn't responding. Try again in a moment.", res.status === 404 ? 404 : 502);
      }
      return (await res.json()) as T;
    });
  }

  private url(path: string, params: Record<string, string>, key: string) {
    const search = new URLSearchParams(params);
    if (!isBearer(key)) search.set("api_key", key);
    return `${BASE}${path}?${search}`;
  }

  private headers(key: string): Record<string, string> {
    return isBearer(key) ? { Authorization: `Bearer ${key}`, Accept: "application/json" } : { Accept: "application/json" };
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= 8) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

/** One cache entry per search, whatever the case or spacing typed. */
const normalizeQuery = (query: string) => query.trim().replace(/\s+/g, " ").toLowerCase();

/** v4 read-access tokens are JWTs; v3 keys are 32-char hex. */
const isBearer = (key: string) => key.startsWith("eyJ");

/**
 * The title's logo to show in place of its name: one in the server's language first,
 * then English, then one with no language, the best rated of each. PNGs only (the apps
 * can't draw TMDB's SVGs). Null when TMDB has none, and the apps show the name.
 */
export function logoUrl(images: { logos?: TmdbLogo[] } | undefined, language: string): string | null {
  // The catalogue's own picture (its pick or best fit, see catalog/store/artwork.ts) is one the apps can draw.
  const logos = (images?.logos ?? []).filter((l) => l.file_path?.toLowerCase().endsWith(".png") || l.file_path?.startsWith(SERVED));
  if (!logos.length) return null;
  const lang = language.split("-")[0]?.toLowerCase() || "en";
  const rank = (l: TmdbLogo) => (l.iso_639_1 === lang ? 0 : l.iso_639_1 === "en" ? 1 : l.iso_639_1 == null ? 2 : 3);
  const best = [...logos].sort((a, b) => rank(a) - rank(b) || (b.vote_average ?? 0) - (a.vote_average ?? 0))[0]!;
  if (rank(best) === 3) return null;
  return imageUrl(best.file_path, "w500");
}

type ImageSize = "w185" | "w342" | "w500" | "w780" | "w1280" | "original";
/** The catalogue's pictures, which this server sends (see images/copies.ts): "/api/images/<id>". */
const SERVED = "/api/images/";
/** The size this server keeps nearest above each TMDB size asked for. */
const SERVED_SIZE: Record<ImageSize, string> = { w185: "w342", w342: "w342", w500: "w780", w780: "w780", w1280: "w1280", original: "original" };

/**
 * A picture's address at `size`: the catalogue's own pictures ("/api/images/<id>", made
 * absolute for the apps by api/imageOrigin.ts), TMDB's ("/abc.jpg"), or a full URL as it
 * is (an AniList title's artwork).
 */
export function imageUrl(path: string | null | undefined, size: ImageSize = "w500") {
  if (!path) return null;
  if (path.startsWith(SERVED)) return `${path.replace(/\/+$/, "")}/${SERVED_SIZE[size]}`;
  return /^https?:\/\//.test(path) ? path : `https://image.tmdb.org/t/p/${size}${path}`;
}

/** The same picture at full size, for a screen-filling hero. */
export const fullSize = (url: string) => url.replace(/\/t\/p\/w\d+\//, "/t/p/original/").replace(/(\/api\/images\/[^/]+)\/w\d+$/, "$1/original");

export const yearOf = (date?: string | null) => (date && /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null);
