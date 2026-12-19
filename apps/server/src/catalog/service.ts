import type { FileProvider, Rating } from "../db/schema";
import type { ShelfSource } from "./addonRows";
import { addonRowsOn, applyLayout, type PageId, type PageLayout } from "./pageLayouts";
import { bestFirst, tasteSeeds, topPicks, type Rec } from "./forYou";
import { topGenres, watchStats } from "./watchStats";
import { movieUpcoming, remindOf, showUpcoming } from "./upcoming";
import { SharedWork } from "../inFlight";
import { runtime } from "#runtime";
import type { FileRow, Library } from "../library";
import { isResumable, type ProgressRow, type ProgressStore, type WatchItem } from "../progress";
import type { Settings } from "../settings";
import { findCandidates, type Candidate } from "../sources/resolver";
import { fullSize, imageUrl, logoUrl, TmdbError, yearOf, type TmdbCredits, type TmdbEpisode, type TmdbListItem, type TmdbMovie, type TmdbPerson } from "./tmdb";
import type { CatalogueTitle, CatalogueTmdb } from "./store/reader";
import type { CatalogueIds, EntryLink, EntryPlace } from "./store/ids";
import { logger } from "../log";
import { seasonOf, type Anilist, type AnilistHomeItem, type AnilistRankedList, type AnilistSeason } from "./anime/anilist";
import type { AnimeIds } from "./anime/ids";
import { ANIME_CATEGORIES, type Kitsu, type KitsuRail } from "./anime/kitsu";
import type { Omdb, Ratings } from "./omdb";
import type { TitleRef, TitleTarget } from "./ref";

const log = logger("catalog");

/**
 * TMDB has no anime genre; "Anime" is animation originally in Japanese. Negative so it
 * can never collide with a TMDB genre id.
 */
export const ANIME_GENRE_ID = -1;
export const ANIME_DISCOVER = { with_genres: "16", with_original_language: "ja" };
/** Donghua and Korean animation: on the anime id list, but not what "Anime" means here. */
const NOT_ANIME_LANGUAGES = new Set(["zh", "cn", "ko"]);

export type TitleType = "movie" | "show";

export interface TitleCard {
  type: TitleType;
  /**
   * The title's catalogue id: the only id the apps get for it. Apps from before catalogue
   * ids are sent what they know instead (see `api/legacyRefs.ts`).
   */
  ref: string;
  title: string;
  year: number | null;
  overview?: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating?: number;
  available: FileProvider[];
  /** Why a title is in the Home hero ("Recently Added", "Trending Anime"). */
  eyebrow?: string;
  /** A short label the apps show with the card as is ("Episode 12", "TV · 24 episodes"). */
  badge?: string;
  /** The title's logo, on hero cards only: the apps show it in place of the name. */
  logoUrl?: string;
  /**
   * An add-on's own poster for it (rated posters, say). Never sent as is: the Viewer uses it
   * in place of `posterUrl` for profiles without a content limit, and drops it.
   */
  addonPosterUrl?: string;
}

export interface EpisodeRef {
  /** v2: the episode's catalogue id (what's played and kept progress of). */
  id?: string;
  season: number;
  episode: number;
  name: string;
  stillUrl: string | null;
}

export interface ContinueCard extends TitleCard {
  episode?: EpisodeRef;
  positionMs: number;
  durationMs: number;
}

/** A movie or episode in someone's watch history. */
export interface HistoryCard extends ContinueCard {
  completed: boolean;
  /** When they last played it (ISO 8601). */
  watchedAt: string;
}

export interface Shelf {
  id: string;
  title: string;
  kind: "continue" | "titles";
  /** "hero": the apps show it as a carousel at the top of the page. Absent: a rail. */
  style?: "hero";
  items: (TitleCard | ContinueCard)[];
  /** The full list behind the rail ("See all"): an Anime tab list, `GET /api/anime/list/:more`. */
  more?: string;
  /** The full list behind the rail ("See all"): a path on this server answering `{ title, items }`. */
  seeAll?: string;
  /** v2: the rail's key, `GET /api/v2/rails/{key}` for it in full ("movie:popular", "me:watchlist"). */
  key?: string;
}

export interface ProgressDto {
  positionMs: number;
  durationMs: number;
  completed: boolean;
}

const progressDto = (row?: ProgressRow): ProgressDto | null => (row ? { positionMs: row.positionMs, durationMs: row.durationMs, completed: row.completed } : null);

/** Building a page in full, for a row's "See all" (more of TMDB's pages, every add-on title). */
export interface PageOpts {
  /** Every row in full (See all), not cut to what a rail shows. */
  full?: boolean;
  /** Only this add-on row ("" for none): See all builds just the row it shows. */
  only?: string;
}
export const FULL_PAGES = 3;
const FULL_ADDON_ROW = 100;

/** "For you" only recommends titles rated at least this well, by this many people. */
const FOR_YOU_MIN_RATING = 6.3;
const FOR_YOU_MIN_VOTES = 150;
/**
 * How long Home waits for new anime to be brought into the catalogue (AniList answers one
 * title every couple of seconds); the rest carry on and are there next time.
 */
export const HOME_ANIME_WAIT_MS = 1_500;
/** "Because you watched" rows at most: one each for the strongest taste signals. */
const BECAUSE_ROWS = 3;

/**
 * The title a "Because you watched" row follows, from its id ("because:movie:<catalogue id>"),
 * or null for any other spelling. The one parser: the content limit is checked on what this returns.
 */
export function parseBecauseRowId(rowId: string): { type: TitleType; id: string } | null {
  const m = /^because:(movie|show):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(rowId);
  return m ? { type: m[1] as TitleType, id: m[2]! } : null;
}

/** What a person has played, listed or rated, by catalogue id: left out of what's recommended to them. */
function seenIds(history: { titleId: string }[], titles: { titleId: string }[]): Set<string> {
  return new Set([...history.map((h) => h.titleId), ...titles.map((t) => t.titleId)]);
}

async function homeSafe<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    log.warn(`Home shelf ${label} failed`, err);
    return null;
  }
}

/** The Anime tab's rails after Trending, in order: the AniList list, how many on the rail. */
export const ANIME_LISTS: { id: Exclude<AnilistRankedList, "trending"> | "latest"; slug: string; title: string; rail: number; badge?: (i: AnilistHomeItem, at: EntryPlace) => string | undefined }[] = [
  // Titled with the season itself ("Fall 2026 Anime"): see `animeListTitle`.
  { id: "season", slug: "this-season", title: "This Season", rail: 20 },
  { id: "latest", slug: "latest-episodes", title: "Latest Episodes", rail: 20, badge: (i, at) => (i.aired ? episodeLabel(at, i.aired.episode) : undefined) },
  { id: "airing", slug: "top-airing", title: "Airing Now", rail: 15 },
  { id: "popular", slug: "most-popular", title: "Popular", rail: 15 },
  { id: "favourites", slug: "most-favorite", title: "Fan Favorites", rail: 15 },
  { id: "completed", slug: "latest-completed", title: "Recently Finished", rail: 15 },
  { id: "upcoming", slug: "upcoming", title: "Coming Soon", rail: 15, badge: (_, at) => (laterSeason(at) ? "New season" : undefined) },
];

/** An anime site's entry that's a show's later season, or a later part of one. */
const laterSeason = (at: EntryPlace) => (at.season ?? 1) > 1 || at.offset > 0;

/** An anime site's episode as the show numbers it ("S2 · E5", or "Episode 5" in a show's first season). */
function episodeLabel(at: EntryPlace, episode: number): string {
  const n = at.offset + episode;
  return at.season && at.season > 1 ? `S${at.season} · E${n}` : `Episode ${n}`;
}

/** Each title once, where it first comes. */
function onceEach<T extends { ref: string }>(cards: T[]): T[] {
  const seen = new Set<string>();
  return cards.filter((c) => !seen.has(c.ref) && !!seen.add(c.ref));
}

/** A list's name on the Anime tab; this season's is the season itself ("Fall 2026 Anime"). */
export function animeListTitle(list: { id: string; title: string }, season: AnilistSeason): string {
  if (list.id !== "season") return list.title;
  return `${season.season[0]}${season.season.slice(1).toLowerCase()} ${season.year} Anime`;
}

/** The Movies and Shows tabs' lists. Latest Releases and New in Theaters are films only. */
export type BrowseList = "trending" | "popular" | "topRated" | "library" | "latestReleases" | "inTheaters";

/** TMDB popularity below which a new release is too obscure for Latest Releases and New in Theaters. */
const MIN_RELEASE_POPULARITY = 10;

/** A list's item as the catalogue answers it: with its catalogue id (`strata_id`), and whether it's a film or a show. */
type CatalogueItem = TmdbListItem;

/** One of each title, first kept (TMDB's pages can overlap as they shift). */
export function dedupe<T extends TmdbListItem>(items: T[]): T[] {
  const seen = new Set<number>();
  return items.filter((i) => !seen.has(i.id) && !!seen.add(i.id));
}

export type ShowTitle = CatalogueTitle & { media_type: "tv" };

/**
 * Whether an episode is out: by its air date; one without a date, only on a title TMDB
 * doesn't list (an anime site's, which dates only what's to come), and not from the next
 * episode to air on.
 */
export function isOut(show: ShowTitle, e: TmdbEpisode, day: string): boolean {
  if (e.air_date) return e.air_date <= day;
  if (show.id) return false;
  const next = show.next_episode_to_air;
  return !next || next.season_number > e.season_number || (next.season_number === e.season_number && next.episode_number > e.episode_number);
}

/**
 * The catalog the apps browse: pages of rails, title and season pages, and this person's
 * own (Continue Watching, Up Next, My List, For you). Every title is the catalogue's, by
 * its catalogue id; TMDB's lists and AniList's and Kitsu's rankings say which.
 */
export class CatalogService {
  /**
   * Whether answers name episodes, people and collections by their catalogue ids (v2's) or
   * not at all / by TMDB's (v1's).
   */
  protected readonly catalogueIds: boolean = false;
  /** Anime sites' entries being brought into the catalogue now, by "site:id" (see `placeInOrder`). */
  private readonly placing = new SharedWork<string, EntryPlace | null>();

  constructor(
    protected readonly tmdb: CatalogueTmdb,
    protected readonly ids: CatalogueIds,
    protected readonly library: Library,
    protected readonly progress: ProgressStore,
    protected readonly settings: () => Settings,
    protected readonly anime?: { ids: AnimeIds; anilist: Anilist; kitsu?: Kitsu },
    protected readonly omdb?: Omdb,
    /** More Home rows, after TMDB's own: the household's add-on catalogs. */
    private readonly rowSources: ShelfSource[] = [],
  ) {}

  /** IMDb / Rotten Tomatoes ratings, or null; like AniList, the page waits at most 1.5s. */
  protected ratings(imdbId: string | null | undefined): Promise<Ratings | null> {
    if (!this.omdb?.configured || !imdbId) return Promise.resolve(null);
    return Promise.race([this.omdb.ratings(imdbId).catch(() => null), runtime.sleep(1_500).then(() => null)]);
  }

  /** IMDb rating per episode of one season (empty without an OMDb key). */
  protected async episodeRatings(titleId: string, seasonNumber: number): Promise<Map<number, number>> {
    if (!this.omdb?.configured) return new Map();
    const lookup = async () => {
      const imdbId = (await this.ids.links([titleId])).get(titleId)?.imdb;
      return imdbId ? this.omdb!.episodeRatings(imdbId, seasonNumber) : new Map<number, number>();
    };
    return Promise.race([lookup().catch(() => new Map<number, number>()), runtime.sleep(1_500).then(() => new Map<number, number>())]);
  }

  /**
   * AniList details for an anime title (romaji/Japanese titles, studio, score, next
   * airing), from the AniList entries it's linked to, or null. Waits at most 1.5s: AniList
   * is slow to call uncached, and the page shouldn't wait on it; the answer is cached for
   * next time.
   */
  protected animeInfo(titleId: string, known?: EntryLink[]) {
    return Promise.race([this.animeInfoUncapped(titleId, known), runtime.sleep(1_500).then(() => null)]);
  }

  private async animeInfoUncapped(titleId: string, known?: EntryLink[]) {
    if (!this.anime) return null;
    const entries = known ?? (await this.ids.entries(titleId, "anilist"));
    const first = entries[0];
    if (!first) return null;
    const latest = entries[entries.length - 1]!;
    const { anilist } = this.anime;
    const [media, newest] = await Promise.all([anilist.media(first.id), latest === first ? null : anilist.media(latest.id)]);
    if (!media) return null;
    const airing = (newest ?? media).nextAiringEpisode;
    return {
      anilistId: media.id,
      romaji: media.title.romaji ?? null,
      native: media.title.native ?? null,
      studios: media.studios?.nodes.filter((s) => s.isAnimationStudio).map((s) => s.name) ?? [],
      score: media.averageScore ?? null,
      nextEpisode: airing ? { episode: airing.episode, airsAt: airing.airingAt * 1000 } : null,
    };
  }

  /**
   * An anime title's films, side stories and spin-offs, as AniList relates them to its
   * entries (its own seasons are its seasons, not these), sequels first, each labelled.
   * Waits at most 1.5s, like `animeInfo`: what isn't in the catalogue yet is there next time.
   */
  protected related(titleId: string, known?: EntryLink[]): Promise<TitleCard[]> {
    return Promise.race([
      this.relatedUncapped(titleId, known).catch((err) => (log.debug("Related anime failed", err), [] as TitleCard[])),
      runtime.sleep(1_500).then(() => [] as TitleCard[]),
    ]);
  }

  private async relatedUncapped(titleId: string, known?: EntryLink[]): Promise<TitleCard[]> {
    if (!this.anime) return [];
    const entries = known ?? (await this.ids.entries(titleId, "anilist"));
    if (!entries.length) return [];
    const own = new Set(entries.map((e) => e.id));
    const pages = await Promise.all(entries.slice(0, 4).map((e) => this.anime!.anilist.title(e.id).catch(() => null)));
    const edges = pages
      .flatMap((p) => p?.relations?.edges ?? [])
      .filter((e) => e.node && !own.has(e.node.id) && e.node.type === "ANIME" && !e.node.isAdult && e.node.format !== "MUSIC" && RELATION_LABELS[e.relationType ?? ""])
      .sort((a, b) => RELATION_ORDER.indexOf(a.relationType!) - RELATION_ORDER.indexOf(b.relationType!));
    const places = await this.placeInOrder("anilist", edges.map((e) => e.node!.id), 30, (id) => this.ids.anilist(this.tmdb, id));
    const label = new Map<string, string>();
    edges.forEach((e, i) => {
      const at = places[i];
      if (at && at.titleId !== titleId && !label.has(at.titleId)) label.set(at.titleId, RELATION_LABELS[e.relationType!]!);
    });
    const cards = await this.cardsFor([...label.keys()]);
    return cards.map((c) => ({ ...c, badge: label.get(c.ref) }));
  }

  /** Home in one answer, for apps that don't ask for its two parts: the hero, the person's rails, then the catalog's. */
  async home(userId: string): Promise<Shelf[]> {
    const [catalog, mine] = await Promise.all([this.homeCatalog(), this.homeProfile(userId)]);
    const featured = catalog.filter((s) => s.id === "featured");
    return [...featured, ...mine, ...catalog.filter((s) => s.id !== "featured")];
  }

  /** Continue Watching, Up Next and My List: this person's own rails, asked for on every visit. */
  async homeProfile(userId: string, opts: PageOpts = {}): Promise<Shelf[]> {
    const [cont, nextUp, watchlist] = await Promise.all([
      // With each title's logo: the Apple TV's Top Shelf lays it on the artwork.
      homeSafe("continue", async () => this.withLogos(await this.continueWatching(userId))),
      homeSafe("nextUp", async () => this.withLogos(await this.nextUp(userId))),
      homeSafe("watchlist", () => this.watchlist(userId)),
    ]);
    const shelves: Shelf[] = [];
    if (cont?.length) shelves.push({ id: "continue", title: "Continue Watching", kind: "continue", items: cont });
    if (nextUp?.length) shelves.push({ id: "nextUp", title: "Up Next", kind: "continue", items: nextUp });
    if (watchlist?.length) shelves.push({ id: "watchlist", title: "My List", kind: "titles", items: watchlist });
    shelves.push(...((await homeSafe("forYou", () => this.forYou(userId))) ?? []));
    return applyLayout(shelves, this.layout("home"), { cut: !opts.full });
  }

  /** Home's rails that are the same for everyone: the hero, recently added and trending. */
  async homeCatalog(opts: PageOpts = {}): Promise<Shelf[]> {
    const shelves: Shelf[] = [];
    const safe = homeSafe;

    // Anime gets rails of its own on Home: it's left out of the movie and show rails.
    // Usually instant (the list is cached); never hold Home up for long on a slow load.
    // A load that outlasts the wait carries on in the background, tied to this request (on
    // Workers its database connection stays open until it's done).
    let timer: Timer | undefined;
    const loading = this.anime?.ids.ready().catch(() => {});
    if (loading) runtime.background(loading);
    await Promise.race([loading, new Promise<void>((resolve) => (timer = setTimeout(resolve, 1_500)))]);
    clearTimeout(timer);
    const isAnimeShow = (i: TmdbListItem) => this.isAnimeItem("show", i);
    const isAnimeFilm = (i: TmdbListItem) => this.isAnimeItem("movie", i);
    const trending = Promise.all([
      safe("trendingMovies", async () => (await this.tmdb.trending("movie")).results),
      safe("trendingShows", async () => await this.cards((await this.tmdb.trending("tv")).results.filter((i) => !isAnimeShow(i)), "show")),
      safe("trendingAnime", () => this.trendingThisWeek("show", isAnimeShow, ANIME_DISCOVER)),
    ]);
    // "New" is the catalog's, not the library's: what's newly out to watch. Shows get the
    // episodes that just aired, like the Anime tab's Latest Episodes; new anime only
    // reaches the hero (the Anime tab has its own). Read alongside trending: neither needs the other.
    const recent = Promise.all([
      safe("recentMovies", () => this.newlyReleased("movie", (i) => !isAnimeFilm(i))).then((c) => c ?? []),
      safe("latestEpisodes", () => this.latestEpisodes((i) => !isAnimeShow(i))).then((c) => c ?? []),
      safe("recentAnime", () => this.newAnime(HOME_ANIME_WAIT_MS)).then((c) => c ?? []),
    ]);
    const [trendingMovieList, trendingShows, trendingAnimeShows] = await trending;
    const trendingMovies = trendingMovieList ? await this.cards(trendingMovieList.filter((i) => !isAnimeFilm(i)), "movie") : null;
    // Anime films trending this week join the anime shows, every third card.
    const animeFilms = trendingMovieList ? await this.cards(trendingMovieList.filter(isAnimeFilm), "movie") : [];
    const trendingAnime = interleave(trendingAnimeShows ?? [], animeFilms, 3).slice(0, 20);

    const [recentMovies, latestEpisodes, recentAnime] = await recent;

    const featured = await safe("featured", () =>
      this.featured([
        { label: "New Movie", cards: recentMovies, take: 2 },
        { label: "Trending Movie", cards: trendingMovies ?? [], take: 3 },
        { label: "Trending Show", cards: trendingShows ?? [], take: 2 },
        { label: "Trending Anime", cards: trendingAnime, take: 2 },
        { label: "New Episode", cards: latestEpisodes, take: 1 },
        { label: "New Anime", cards: recentAnime, take: 1 },
      ]),
    );
    if (featured?.length) shelves.push({ id: "featured", title: "Featured", kind: "titles", items: featured });
    if (latestEpisodes.length) shelves.push({ id: "latestEpisodes", title: "Latest Episodes", kind: "titles", items: latestEpisodes });
    if (recentMovies.length) shelves.push({ id: "recentMovies", title: "New Movies", kind: "titles", items: recentMovies });
    if (trendingMovies?.length) shelves.push({ id: "trendingMovies", title: "Trending Movies", kind: "titles", items: trendingMovies });
    if (trendingShows?.length) shelves.push({ id: "trendingShows", title: "Trending Shows", kind: "titles", items: trendingShows });
    if (trendingAnime.length) shelves.push({ id: "trendingAnime", title: "Trending Anime", kind: "titles", items: trendingAnime });
    shelves.push(...(await this.pageAddonRows("home", opts)));
    return applyLayout(shelves, this.layout("home"), { cut: !opts.full });
  }

  /**
   * The Home hero carousel: a few titles from each source, taken in turns so the
   * carousel alternates between them. Each needs a backdrop.
   */
  protected async featured(sources: { label: string; cards: TitleCard[]; take: number }[]): Promise<TitleCard[]> {
    const picks = await Promise.all(
      sources.map(async (src) => {
        const full = await this.withLogos(src.cards.filter((c) => c.backdropUrl).slice(0, src.take));
        // The hero fills the screen: list cards carry a w780 backdrop, too soft at that size.
        return full.filter((c) => !!c.backdropUrl).map((c) => ({ ...c, backdropUrl: fullSize(c.backdropUrl!), eyebrow: src.label }));
      }),
    );
    const seen = new Set<string>();
    const out: TitleCard[] = [];
    for (let round = 0; picks.some((p) => p.length > round); round++) {
      for (const list of picks) {
        const card = list[round];
        if (!card || seen.has(card.ref)) continue;
        seen.add(card.ref);
        out.push(card);
      }
    }
    return out.slice(0, 10);
  }

  async browse(type: TitleType, list: BrowseList, pages = 1): Promise<TitleCard[]> {
    if (list === "library") return await this.libraryCards(type, 500);
    return await this.cards(await this.browseItems(type, list, pages), type);
  }

  private async browseItems(type: TitleType, list: Exclude<BrowseList, "library">, pages: number): Promise<TmdbListItem[]> {
    if (list === "latestReleases" || list === "inTheaters") {
      if (type !== "movie") return [];
      return list === "latestReleases" ? await this.latestReleases() : await this.inTheaters();
    }
    const tmdbType = type === "movie" ? "movie" : "tv";
    const fetchPage = (n: number) => (list === "trending" ? this.tmdb.trending(tmdbType, n) : list === "popular" ? this.tmdb.popular(tmdbType, n) : this.tmdb.topRated(tmdbType, n));
    return await this.pagesOf(fetchPage, pages);
  }

  /**
   * Films out to rent or buy in the last 60 days, newest digital release first, by the
   * household's region's dates. Older films back as a new digital release, and ones
   * hardly anyone is watching, are left out.
   */
  protected async latestReleases(): Promise<TmdbListItem[]> {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const pages = await Promise.all(
      [1, 2, 3].map((page) =>
        this.tmdb
          .discover("movie", {
            region: this.settings().region,
            with_release_type: "4",
            "release_date.gte": day(60),
            "release_date.lte": day(0),
            "primary_release_date.gte": day(365),
            "with_runtime.gte": "60",
            sort_by: "release_date.desc",
            page: String(page),
          })
          .then((r) => r.results)
          .catch(() => [] as TmdbListItem[]),
      ),
    );
    return dedupe(pages.flat()).filter((m) => (m.popularity ?? 0) >= MIN_RELEASE_POPULARITY).slice(0, 40);
  }

  /** Films in the household's region's cinemas now, newest release first. */
  protected async inTheaters(): Promise<TmdbListItem[]> {
    const region = this.settings().region;
    const pages = await Promise.all([1, 2, 3].map((page) => this.tmdb.nowPlaying(region, page).then((r) => r.results).catch(() => [] as TmdbListItem[])));
    return dedupe(pages.flat())
      .filter((m) => (m.popularity ?? 0) >= MIN_RELEASE_POPULARITY)
      .sort((a, b) => (b.release_date ?? "").localeCompare(a.release_date ?? "") || (b.popularity ?? 0) - (a.popularity ?? 0))
      .slice(0, 40);
  }

  /** TMDB's genres. Anime has its own tab (see `animePage`). */
  async genres(type: TitleType): Promise<{ id: number; name: string }[]> {
    return (await this.tmdb.genres(type === "movie" ? "movie" : "tv")).genres;
  }

  /** Rails for one genre: new, popular and top rated on TMDB. */
  async genreShelves(type: TitleType, genreId: number): Promise<Shelf[]> {
    // Older apps still list "Anime" under Movies/Shows: its half of the Anime page.
    if (genreId === ANIME_GENRE_ID) {
      const page = await this.animePage();
      const half = page.filter((s) => (type === "movie" ? s.id.startsWith("anime-films") : !s.id.startsWith("anime-films")));
      if (half.length) return half;
    }
    const tmdbType = type === "movie" ? "movie" : "tv";
    const today = new Date().toISOString().slice(0, 10);
    const dateKey = type === "movie" ? "primary_release_date" : "first_air_date";
    const filter = genreId === ANIME_GENRE_ID ? ANIME_DISCOVER : { with_genres: String(genreId) };
    const discover = (params: Record<string, string>) => this.tmdb.discover(tmdbType, { ...filter, ...params }).then((p) => this.cards(p.results, type));
    const safe = <T,>(work: Promise<T[]>) => work.catch((err) => (log.warn("Genre shelf failed", err), [] as T[]));
    const [trending, popular, topRated, fresh] = await Promise.all([
      safe(this.trendingThisWeek(type, (i) => i.genre_ids?.includes(genreId) ?? false, filter)),
      safe(discover({ sort_by: "popularity.desc" })),
      safe(discover({ sort_by: "vote_average.desc", "vote_count.gte": "300" })),
      safe(discover({ sort_by: `${dateKey}.desc`, [`${dateKey}.lte`]: today, "vote_count.gte": "20" })),
    ]);
    const shelves: Shelf[] = [];
    if (trending.length) shelves.push({ id: "trending", title: "Trending", kind: "titles", items: trending });
    if (fresh.length) shelves.push({ id: "new", title: "New", kind: "titles", items: fresh });
    if (popular.length) shelves.push({ id: "popular", title: "Popular", kind: "titles", items: popular });
    if (topRated.length) shelves.push({ id: "topRated", title: "Top Rated", kind: "titles", items: topRated });
    return shelves;
  }

  /**
   * TMDB's trending this week, narrowed to what `keep` accepts. Narrow genres rarely
   * fill a rail from the overall chart, so it's topped up with the genre's most popular
   * titles out this week (shows with an episode in the last 7 days, films in the last 60).
   */
  protected async trendingThisWeek(type: TitleType, keep: (item: TmdbListItem) => boolean, discoverFilter: Record<string, string>): Promise<TitleCard[]> {
    const tmdbType = type === "movie" ? "movie" : "tv";
    const pages = await Promise.all([1, 2, 3].map((p) => this.tmdb.trending(tmdbType, p).then((r) => r.results).catch(() => [] as TmdbListItem[])));
    // The chart can repeat a title across pages.
    const items = dedupe(pages.flat().filter(keep));
    if (items.length < 12) {
      const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
      const window: Record<string, string> =
        type === "movie" ? { "primary_release_date.gte": day(60), "primary_release_date.lte": day(0) } : { "air_date.gte": day(7), "air_date.lte": day(0) };
      const recent = await this.tmdb.discover(tmdbType, { ...discoverFilter, ...window, sort_by: "popularity.desc" }).then((r) => r.results).catch(() => [] as TmdbListItem[]);
      const seen = new Set(items.map((i) => i.id));
      items.push(...recent.filter((i) => !seen.has(i.id)));
    }
    return await this.cards(items.slice(0, 20), type);
  }

  /**
   * The Shows tab, laid out like the Anime tab: a spotlight of what's trending, the
   * trending top 10, episodes that just aired, then new, popular, top rated and coming
   * soon. Anime has its own tab, so it's left out.
   */
  async showsPage(userId?: string, opts: PageOpts = {}): Promise<Shelf[]> {
    await this.anime?.ids.ready().catch(() => {});
    const keep = (i: TmdbListItem) => !this.isAnimeItem("show", i);
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    // Not daily talk, news or soaps: they "air" every day and would fill the rails.
    const discover = (params: Record<string, string>) =>
      this.tmdb
        .discover("tv", { without_genres: "10763,10766,10767", sort_by: "popularity.desc", ...params })
        .then((p) => this.cards(p.results.filter(keep), "show"))
        .catch(() => [] as TitleCard[]);
    const list = (work: (page: number) => Promise<{ results: TmdbListItem[] }>) =>
      this.pagesOf(work, opts.full ? FULL_PAGES : 1).then((items) => this.cards(items.filter(keep), "show")).catch(() => [] as TitleCard[]);
    const [trending, latest, fresh, popular, topRated, soon] = await Promise.all([
      this.trendingThisWeek("show", keep, {}).catch(() => [] as TitleCard[]),
      this.latestEpisodes(keep).catch(() => [] as TitleCard[]),
      discover({ "first_air_date.gte": day(90), "first_air_date.lte": day(0), "vote_count.gte": "10" }),
      list((page) => this.tmdb.popular("tv", page)),
      list((page) => this.tmdb.topRated("tv", page)),
      discover({ "first_air_date.gte": day(-1), "first_air_date.lte": day(-90) }),
    ]);
    const spotlight = (await this.withLogos(trending.filter((c) => c.backdropUrl && c.overview).slice(0, 8))).map((c, i) => ({ ...c, eyebrow: `#${i + 1} in Shows` }));
    const shelves: Shelf[] = [
      { id: "shows-spotlight", title: "Spotlight", kind: "titles", style: "hero", items: spotlight },
      { id: "shows-trending", title: "Trending", kind: "titles", items: trending },
      { id: "shows-latest-episodes", title: "Latest Episodes", kind: "titles", items: latest },
      { id: "shows-new", title: "New Shows", kind: "titles", items: fresh },
      { id: "shows-popular", title: "Popular", kind: "titles", items: popular },
      { id: "shows-top-rated", title: "Top Rated", kind: "titles", items: topRated },
      { id: "shows-coming-soon", title: "Coming Soon", kind: "titles", items: soon },
    ];
    // This person's picks among shows, after Trending; the household's show catalogs from add-ons at the end.
    const [picks, addons] = await Promise.all([
      userId ? homeSafe("forYou-show", () => this.forYouPicks(userId, "show")).then((s) => s ?? []) : Promise.resolve([] as Shelf[]),
      this.pageAddonRows("shows", opts),
    ]);
    shelves.splice(2, 0, ...picks);
    shelves.push(...addons);
    return applyLayout(shelves.filter((s) => s.items.length >= 3), this.layout("shows"), { cut: !opts.full });
  }

  /**
   * Shows with an episode out in the last few days, most popular first, each labelled
   * with that episode ("S2 · E5", as the apps write it).
   */
  protected async latestEpisodes(keep: (item: TmdbListItem) => boolean): Promise<TitleCard[]> {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const params = { sort_by: "popularity.desc", "air_date.gte": day(3), "air_date.lte": day(0), "vote_count.gte": "10", without_genres: "10763,10766,10767" };
    const pages = await Promise.all(
      [1, 2].map((page) =>
        this.tmdb
          .discover("tv", { ...params, page: String(page) })
          .then((p) => p.results as CatalogueItem[])
          .catch(() => [] as CatalogueItem[]),
      ),
    );
    const ids = dedupe(pages.flat().filter(keep))
      .flatMap((i) => (i.strata_id ? [i.strata_id] : []))
      .slice(0, 24);
    // Details say which episode aired; the discover list doesn't.
    const shows = await Promise.all(ids.map((id) => this.tmdb.title(id).catch(() => null)));
    const label = new Map<string, string>();
    for (const show of shows) {
      const last = show?.media_type === "tv" ? show.last_episode_to_air : null;
      if (show && last?.air_date && last.air_date >= day(7)) label.set(show.strata_id, `S${last.season_number} · E${last.episode_number}`);
    }
    const aired = shows.filter((s): s is CatalogueTitle => !!s && label.has(s.strata_id));
    return (await this.cards(aired, "show")).map((c) => ({ ...c, badge: label.get(c.ref) })).slice(0, 20);
  }

  /** The Anime tab's categories (Kitsu's). */
  animeCategories() {
    return ANIME_CATEGORIES;
  }

  /**
   * The Anime tab: what's trending and airing, then series and films ranked by Kitsu.
   * With a category, its own popular and top rated series and films.
   */
  async animePage(category?: string, opts: PageOpts = {}): Promise<Shelf[]> {
    const { ids, kitsu } = this.anime ?? {};
    if (!ids) return [];
    await ids.ready().catch((err) => log.warn("The anime id list isn't available", err));
    if (!category) {
      const sections = await this.animeSections().catch((err) => (log.warn("Anime sections failed", err), null));
      if (sections?.length) return applyLayout([...sections, ...(await this.pageAddonRows("anime", opts))], this.layout("anime"), { cut: !opts.full });
    }
    if (!kitsu) return [];
    type Plan = { id: string; title: string; kind: "series" | "films"; rail: KitsuRail };
    const plans: Plan[] = category
      ? [
          { id: "anime-series-season", title: "This Season", kind: "series", rail: "season" },
          { id: "anime-series-popular", title: "Popular Shows", kind: "series", rail: "popular" },
          { id: "anime-series-top", title: "Top Rated Shows", kind: "series", rail: "top" },
          { id: "anime-films-popular", title: "Popular Movies", kind: "films", rail: "popular" },
          { id: "anime-films-top", title: "Top Rated Movies", kind: "films", rail: "top" },
        ]
      : [
          { id: "anime-series-season", title: "This Season", kind: "series", rail: "season" },
          { id: "anime-series-top", title: "Top Rated Shows", kind: "series", rail: "top" },
          { id: "anime-films-recent", title: "New Movies", kind: "films", rail: "recent" },
          { id: "anime-series-lastSeason", title: "Last Season", kind: "series", rail: "lastSeason" },
          { id: "anime-series-popular", title: "All-Time Popular", kind: "series", rail: "popular" },
          { id: "anime-films-popular", title: "Popular Movies", kind: "films", rail: "popular" },
          { id: "anime-films-top", title: "Top Rated Movies", kind: "films", rail: "top" },
        ];
    const isAnime = (i: TmdbListItem) => this.isAnimeItem("show", i);
    const [trending, ...ranked] = await Promise.all([
      category ? Promise.resolve([] as TitleCard[]) : this.trendingThisWeek("show", isAnime, ANIME_DISCOVER).catch(() => [] as TitleCard[]),
      ...plans.map(async (plan): Promise<Shelf> => {
        const type: TitleType = plan.kind === "films" ? "movie" : "show";
        const items = await this.kitsuCards(await kitsu.rail(plan.kind, plan.rail, { category }), 20).catch((err) => (log.warn(`Kitsu rail ${plan.id} failed`, err), [] as TitleCard[]));
        return { id: plan.id, title: plan.title, kind: "titles", items: items.filter((c) => c.type === type) };
      }),
    ]);
    const shelves = ranked.filter((s) => s.items.length >= 3);
    if (trending.length >= 3) shelves.unshift({ id: "anime-series-trending", title: "Trending", kind: "titles", items: trending });
    return shelves;
  }

  /**
   * The Anime tab from AniList's lists: a spotlight of what's trending, then rails of the
   * trending top 10, episodes aired in the last two days, top airing, most popular, most
   * favourited, recently completed and the most anticipated upcoming titles. Each rail
   * links to its full list.
   */
  private async animeSections(): Promise<Shelf[] | null> {
    const home = await this.anime?.anilist.home();
    if (!home) return null;
    const [trending, ...rails] = await Promise.all([
      this.anilistCards(home.trending, 20),
      ...ANIME_LISTS.map(async (list): Promise<Shelf> => {
        const items = await this.anilistCards(home[list.id], list.rail, list.badge);
        return { id: `anime-${list.slug}`, title: animeListTitle(list, home.currentSeason), kind: "titles", items, more: list.id };
      }),
    ]);
    const spotlight = (await this.withBackdrops(trending.filter((c) => c.overview).slice(0, 12)))
      .filter((c) => c.backdropUrl)
      .slice(0, 8)
      .map((c, i) => ({ ...c, eyebrow: `#${i + 1} in Anime` }));
    const shelves: Shelf[] = [
      { id: "anime-spotlight", title: "Spotlight", kind: "titles", style: "hero", items: spotlight },
      { id: "anime-trending", title: "Trending", kind: "titles", items: trending.slice(0, 10), more: "trending" },
      ...rails,
    ];
    return shelves.filter((s) => s.items.length >= 3);
  }

  /** One of the Anime tab's lists in full ("See all"), or null for one it doesn't have. */
  async animeList(id: string): Promise<{ title: string; items: TitleCard[] } | null> {
    const list = id === "trending" ? { id, title: "Trending", badge: undefined } : ANIME_LISTS.find((l) => l.id === id);
    const anilist = this.anime?.anilist;
    if (!list || !anilist) return null;
    await this.anime!.ids.ready().catch(() => {});
    // Latest Episodes is already every episode of the last two days.
    const items = list.id === "latest" ? (await anilist.home())?.latest : await anilist.list(list.id as AnilistRankedList);
    if (!items) throw new Error("AniList is unavailable");
    return { title: animeListTitle(list, seasonOf(new Date())), items: await this.anilistCards(items, 50, list.badge) };
  }

  /**
   * Cards for AniList's entries, in its order: each the catalogue's title it's part of
   * (brought in the first time), once, where it first comes (a show's seasons are one
   * show), up to `limit`.
   */
  protected async anilistCards(items: AnilistHomeItem[], limit: number, badge?: (i: AnilistHomeItem, at: EntryPlace) => string | undefined): Promise<TitleCard[]> {
    const places = await this.placeInOrder("anilist", items.map((i) => i.id), limit, (id) => this.ids.anilist(this.tmdb, id));
    const firsts = new Map<string, string | undefined>();
    items.forEach((item, i) => {
      const at = places[i];
      if (at && !firsts.has(at.titleId)) firsts.set(at.titleId, badge?.(item, at));
    });
    const cards = await this.cardsFor([...firsts.keys()].slice(0, limit));
    return cards.map((c) => (firsts.get(c.ref) ? { ...c, badge: firsts.get(c.ref) } : c));
  }

  /** Cards for Kitsu's entries, in its order, as `anilistCards`; `waitMs` as in `placeInOrder`. */
  protected async kitsuCards(kitsuIds: number[], limit: number, waitMs?: number): Promise<TitleCard[]> {
    const places = await this.placeInOrder("kitsu", kitsuIds, limit, (id) => this.ids.kitsu(this.tmdb, id), waitMs);
    return this.cardsFor([...new Set(places.flatMap((p) => (p ? [p.titleId] : [])))].slice(0, limit));
  }

  /**
   * Where each of an anime site's entries is in the catalogue, in order. What's linked
   * already is one look-up for them all; the rest are brought in a few at a time, until
   * `limit` titles are placed. Ones that can't be (nobody has them) are null. With `waitMs`,
   * so are those not placed by then: they carry on in the background, for next time.
   */
  private async placeInOrder(provider: "anilist" | "kitsu", entries: number[], limit: number, place: (id: number) => Promise<EntryPlace | null>, waitMs?: number): Promise<(EntryPlace | null)[]> {
    const known = await this.ids.linkedAll(provider, entries.map(String));
    const out: (EntryPlace | null)[] = entries.map((id) => known.get(String(id)) ?? null);
    const placeRest = async () => {
      const titles = new Set<string>();
      for (let i = 0; i < entries.length; i += 8) {
        await Promise.all(
          entries.slice(i, i + 8).map(async (id, n) => {
            // Visits at the same time share the work, rather than each asking again.
            out[i + n] ??= await this.placing.get(`${provider}:${id}`, () => place(id)).catch((err) => (log.debug(`Couldn't place ${provider} ${id}`, err), null));
            if (out[i + n]) titles.add(out[i + n]!.titleId);
          }),
        );
        if (titles.size >= limit) break;
      }
    };
    const placing = placeRest();
    if (waitMs === undefined) {
      await placing;
      return out;
    }
    runtime.background(placing);
    await Promise.race([placing, runtime.sleep(waitMs)]);
    return [...out];
  }

  /**
   * Cards with a full-size backdrop and logo from the title's details, for the Anime tab's
   * spotlight (AniList's banners are a thin strip).
   */
  protected async withBackdrops(cards: TitleCard[]): Promise<TitleCard[]> {
    return Promise.all(
      cards.map(async (card) => {
        const detail = await this.tmdb.title(card.ref).catch(() => null);
        const logo = logoUrl(detail?.images, this.tmdb.language);
        return {
          ...card,
          ...(detail?.backdrop_path ? { backdropUrl: imageUrl(detail.backdrop_path, "original") } : {}),
          ...(logo ? { logoUrl: logo } : {}),
        };
      }),
    );
  }

  /**
   * Cards with the title's logo from its details, for the apps to show in place of the name
   * (the hero) or on the artwork (the Top Shelf). Cards without a logo are left as they are.
   */
  protected async withLogos<T extends TitleCard>(cards: T[]): Promise<T[]> {
    return Promise.all(
      cards.map(async (card) => {
        const detail = await this.tmdb.title(card.ref).catch(() => null);
        const logo = logoUrl(detail?.images, this.tmdb.language);
        return logo ? { ...card, logoUrl: logo } : card;
      }),
    );
  }

  /** Cards for these titles (title, overview, artwork, availability), by catalogue id; ones the catalogue hasn't got are left out. */
  async titleCards(ids: string[]): Promise<Map<string, TitleCard>> {
    const items = await this.tmdb.items(ids);
    const cards = await this.cards([...items.values()], "movie");
    return new Map(cards.map((c) => [c.ref, c]));
  }

  /** `titleCards` in the order asked, each once. */
  private async cardsFor(ids: string[]): Promise<TitleCard[]> {
    const byId = await this.titleCards(ids);
    return onceEach(ids.flatMap((id) => byId.get(id) ?? []));
  }

  /**
   * "Top picks for you" and "Because you watched …": from this person's own plays and
   * My List (see forYou.ts), with TMDB's recommendations for their strongest titles.
   * Kept a while per person: it changes as they watch, not by the minute.
   */
  private async forYou(userId: string): Promise<Shelf[]> {
    return (await this.forYouMemo.get(userId, () => this.buildForYou(userId))).home;
  }

  /** "Top picks for you" of one kind, for the Movies or Shows page (empty with too little history). */
  async forYouPicks(userId: string, type: TitleType): Promise<Shelf[]> {
    const { byType } = await this.forYouMemo.get(userId, () => this.buildForYou(userId));
    const items = byType[type];
    return items.length >= 6 ? [{ id: `forYou-${type}`, title: "Top picks for you", kind: "titles", items }] : [];
  }

  /** Thumbs down, up or love on a title (null takes it away); For you is built again with it. */
  async rate(userId: string, ref: TitleRef, rating: Rating | null) {
    await this.progress.setRating(userId, ref, rating);
    this.forYouMemo.delete(userId);
  }

  private forYouMemo = new SharedWork<string, { home: Shelf[]; byType: Record<TitleType, TitleCard[]> }>({ remember: true, ttlMs: 30 * 60_000, max: 500 });

  protected async buildForYou(userId: string): Promise<{ home: Shelf[]; byType: Record<TitleType, TitleCard[]> }> {
    const none = { home: [], byType: { movie: [], show: [] } };
    const [history, listed, rated] = await Promise.all([this.progress.history(userId), this.progress.watchlist(userId), this.progress.ratings(userId)]);
    const seeds = tasteSeeds(history, listed, Date.now(), rated);
    if (!seeds.length) return none;
    // Everything they've started, finished, listed or rated is left out, as are the seeds themselves.
    const seen = seenIds(history, [...listed, ...rated]);
    const details = await Promise.all(seeds.map(async (seed) => ({ seed, ...(await this.seedRecs(seed.id)) })));
    const usable = details.filter((d) => d.name && d.items.length);
    if (!usable.length) return none;
    const byId = new Map<string, CatalogueItem>();
    for (const d of usable) for (const r of d.items) byId.set(r.strata_id, r);
    const toCards = async (recs: Rec[]) => this.cards(recs.flatMap((r) => byId.get(r.id) ?? []), "movie");
    const recsOf = (d: (typeof details)[number]): Rec[] => d.items.map((r) => ({ type: r.media_type === "movie" ? "movie" : "show", id: r.strata_id, rating: r.vote_average }));
    const shelves: Shelf[] = [];
    const allPicks = topPicks(usable.map((d) => ({ seed: d.seed, recs: recsOf(d) })), new Set([...seen, ...seeds.map((s) => s.id)]), 60);
    const pickCards = await toCards(allPicks);
    const picks = pickCards.slice(0, 20);
    // Pooling needs more than one title to say something the "Because" rows don't.
    if (usable.length >= 2 && picks.length >= 6) shelves.push({ id: "forYou", title: "Top picks for you", kind: "titles", items: picks });
    // "Because you watched" means watched: a title only on My List helps the picks, but gets no row.
    for (const d of usable.filter((d) => d.seed.watched).slice(0, BECAUSE_ROWS)) {
      const recs = bestFirst(recsOf(d).filter((r) => !seen.has(r.id))).slice(0, 20);
      if (recs.length >= 4) shelves.push({ id: `because:${d.seed.type}:${d.seed.id}`, title: `Because you watched ${d.name}`, kind: "titles", items: await toCards(recs) });
    }
    const byType = { movie: pickCards.filter((c) => c.type === "movie").slice(0, 20), show: pickCards.filter((c) => c.type === "show").slice(0, 20) };
    return { home: shelves, byType };
  }

  /**
   * A title's well-liked TMDB recommendations, as the catalogue has them (TMDB lists a
   * movie's as movies and a show's as shows; its raw list includes plenty that aren't well
   * liked), and the title's name.
   */
  private async seedRecs(id: string): Promise<{ name: string | null; items: (CatalogueItem & { strata_id: string })[] }> {
    const d = await this.tmdb.title(id).catch(() => null);
    const items = ((d?.recommendations?.results ?? []) as CatalogueItem[]).filter(
      (r): r is CatalogueItem & { strata_id: string } => !!r.strata_id && (r.vote_average ?? 0) >= FOR_YOU_MIN_RATING && (r.vote_count ?? 0) >= FOR_YOU_MIN_VOTES,
    );
    return { name: d ? (d.media_type === "movie" ? d.title : d.name) : null, items };
  }

  /**
   * One "Because you watched …" row in full, for its See all. Built from the title it
   * follows rather than looked up among the rows For you has now: those change as the
   * person watches (and when For you is rebuilt), and the row on screen should still open.
   */
  private async becauseRow(userId: string, rowId: string): Promise<Shelf | null> {
    const seed = parseBecauseRowId(rowId);
    if (!seed) return null;
    const [history, listed, rated, { name, items }] = await Promise.all([this.progress.history(userId), this.progress.watchlist(userId), this.progress.ratings(userId), this.seedRecs(seed.id)]);
    if (!name) return null;
    const seen = seenIds(history, [...listed, ...rated]);
    const byId = new Map(items.map((r) => [r.strata_id, r]));
    const recs = bestFirst(items.filter((r) => !seen.has(r.strata_id)).map((r) => ({ type: seed.type, id: r.strata_id, rating: r.vote_average }))).slice(0, 20);
    const cards = await this.cards(recs.flatMap((r) => byId.get(r.id) ?? []), seed.type);
    const shelf: Shelf = { id: rowId, title: `Because you watched ${name}`, kind: "titles", items: cards };
    return applyLayout([shelf], this.layout("home"), { cut: false })[0] ?? null;
  }

  /**
   * The Movies page: a spotlight of what's trending, then the film lists (new to rent or
   * buy, in cinemas, popular, top rated), this person's picks among films, and the
   * household's film catalogs from add-ons.
   */
  async moviesPage(userId: string, opts: PageOpts = {}): Promise<Shelf[]> {
    await this.anime?.ids.ready().catch(() => {});
    const keep = (i: TmdbListItem) => !this.isAnimeItem("movie", i);
    const list = (name: Exclude<BrowseList, "library">) =>
      this.browseItems("movie", name, opts.full ? FULL_PAGES : 1)
        .then((items) => this.cards(items.filter(keep), "movie"))
        .catch(() => [] as TitleCard[]);
    const [trending, latest, theaters, popular, topRated, picks, addons] = await Promise.all([
      list("trending"),
      list("latestReleases"),
      list("inTheaters"),
      list("popular"),
      list("topRated"),
      homeSafe("forYou-movie", () => this.forYouPicks(userId, "movie")).then((s) => s ?? []),
      this.pageAddonRows("movies", opts),
    ]);
    const spotlight = (await this.withLogos(trending.filter((c) => c.backdropUrl && c.overview).slice(0, 8))).map((c, i) => ({
      ...c,
      backdropUrl: fullSize(c.backdropUrl!),
      eyebrow: `#${i + 1} in Movies`,
    }));
    const shelves: Shelf[] = [
      { id: "movies-spotlight", title: "Spotlight", kind: "titles", style: "hero", items: spotlight },
      { id: "movies-trending", title: "Trending", kind: "titles", items: trending },
      ...picks,
      { id: "movies-latest", title: "Latest Releases", kind: "titles", items: latest },
      { id: "movies-in-theaters", title: "New in Theaters", kind: "titles", items: theaters },
      { id: "movies-popular", title: "Popular", kind: "titles", items: popular },
      { id: "movies-top-rated", title: "Top Rated", kind: "titles", items: topRated },
      ...addons,
    ];
    return applyLayout(shelves.filter((s) => s.items.length >= 3), this.layout("movies"), { cut: !opts.full });
  }

  /** TMDB list pages fetched in turn and joined, without repeats. */
  protected async pagesOf(fetchPage: (page: number) => Promise<{ results: TmdbListItem[] }>, pages: number): Promise<TmdbListItem[]> {
    const all = await Promise.all(Array.from({ length: pages }, (_, i) => fetchPage(i + 1).then((p) => p.results).catch(() => [] as TmdbListItem[])));
    return dedupe(all.flat());
  }

  /**
   * One row of a page in full, for its "See all": the page built in full (more pages of
   * TMDB's lists, every title an add-on gives) and not cut to the rail's length.
   */
  async rowList(page: PageId, rowId: string, userId: string): Promise<Shelf | null> {
    // Only the row asked for: an add-on's row on its own; a page's own row without fetching
    // the page's add-on rows.
    if (rowId.startsWith("addon:")) {
      const rows = await this.pageAddonRows(page, { full: true, only: rowId });
      return applyLayout(rows, this.layout(page), { cut: false }).find((s) => s.id === rowId) ?? null;
    }
    if (page === "home" && rowId.startsWith("because:")) return this.becauseRow(userId, rowId);
    const full = { full: true, only: "" };
    const shelves =
      page === "home"
        ? [...(await this.homeProfile(userId, full)), ...(await this.homeCatalog(full))]
        : page === "movies"
          ? await this.moviesPage(userId, full)
          : page === "shows"
            ? await this.showsPage(userId, full)
            : await this.animePage(undefined, full);
    return shelves.find((s) => s.id === rowId) ?? null;
  }

  /** How the household laid out a page (none yet: as built). */
  protected layout(page: PageId): PageLayout | undefined {
    return this.settings().pageLayouts?.[page];
  }

  /** The add-on rows a page shows: those its layout turns on (none until it's laid out). */
  protected async pageAddonRows(page: PageId, opts: PageOpts = {}): Promise<Shelf[]> {
    const on = addonRowsOn(this.layout(page), []);
    const ids = opts.only === undefined ? on : on.filter((id) => id === opts.only);
    if (!ids.length) return [];
    const rows = await Promise.all(this.rowSources.map((s) => homeSafe("rowSource", () => s.rows(ids, opts.full ? FULL_ADDON_ROW : undefined))));
    return rows.flat().filter((s): s is Shelf => !!s);
  }

  /** A cast or crew member (by TMDB's id: people aren't titles) and the movies and shows they're known for, most popular first. */
  async person(id: number) {
    return this.personAnswer(await this.tmdb.person(id));
  }

  /** A person's page from what the catalogue has of them (TMDB's shape). */
  protected async personAnswer(p: TmdbPerson) {
    const acting = (p.known_for_department ?? "Acting") === "Acting";
    type Credit = CatalogueItem & { character?: string; job?: string };
    const credits = (acting ? (p.combined_credits?.cast ?? []) : (p.combined_credits?.crew.filter((c) => c.job === "Director" || c.job === "Creator" || c.job === "Writer") ?? [])) as Credit[];
    const seen = new Set<string>();
    const ranked = credits
      .filter((c) => !!c.strata_id && (c.media_type === "movie" || c.media_type === "tv") && !(c.media_type === "tv" && c.character?.includes("Self")))
      .sort((a, b) => (b.vote_count ?? 0) - (a.vote_count ?? 0) || (b.popularity ?? 0) - (a.popularity ?? 0))
      .filter((c) => !seen.has(c.strata_id!) && !!seen.add(c.strata_id!));
    const role = new Map(ranked.map((c) => [c.strata_id!, c.character || c.job || null]));
    const withRole = (cards: TitleCard[]) => cards.map((card) => ({ ...card, role: role.get(card.ref) ?? null }));
    return {
      id: p.id,
      name: p.name,
      biography: p.biography || null,
      birthday: p.birthday ?? null,
      deathday: p.deathday ?? null,
      placeOfBirth: p.place_of_birth ?? null,
      knownFor: p.known_for_department ?? null,
      profileUrl: imageUrl(p.profile_path, "w500"),
      movies: withRole(await this.cards(ranked.filter((c) => c.media_type === "movie").slice(0, 40), "movie")),
      shows: withRole(await this.cards(ranked.filter((c) => c.media_type === "tv").slice(0, 40), "show")),
    };
  }

  async search(query: string): Promise<TitleCard[]> {
    const page = await this.tmdb.searchMulti(query);
    // In TMDB's relevance order, films and shows together.
    return this.cards((page.results as CatalogueItem[]).filter((r) => r.media_type === "movie" || r.media_type === "tv"), "movie");
  }

  /** This person's own state for a title page, looked up together: on My List, reminded, and (for a film) how far in. */
  protected async mine(userId: string, ref: TitleRef, item?: WatchItem) {
    const [listed, reminded, rating, progress] = await Promise.all([
      this.progress.inWatchlist(userId, ref),
      this.progress.isReminded(userId, ref),
      this.progress.rating(userId, ref),
      item ? this.progress.get(userId, item) : Promise.resolve(undefined),
    ]);
    return { listed, reminded, rating, progress };
  }

  /** A title from the catalogue as the type asked for; a 404 when it's the other. */
  protected async titleOf<T extends "movie" | "tv">(ref: TitleRef, mediaType: T, _userId?: string): Promise<CatalogueTitle & { media_type: T }> {
    const t = await this.tmdb.title(ref.id);
    if (t.media_type !== mediaType) throw new TmdbError(`That title isn't a ${mediaType === "movie" ? "movie" : "show"}.`, 404);
    return t as CatalogueTitle & { media_type: T };
  }

  /** What a film's page has besides the film: each read on its own (CatalogServiceV2 reads them together). */
  protected async movieParts(userId: string, ref: TitleRef, m: CatalogueTitle, imdbId: string | null) {
    const [anime, related, ratings, sources, mine, recommendations] = await Promise.all([
      this.animeInfo(ref.id).catch(() => null),
      this.related(ref.id),
      this.ratings(imdbId),
      findCandidates(this.library, this.settings(), { mediaType: "movie", titleId: ref.id }),
      this.mine(userId, ref, { titleId: ref.id, episodeId: null }),
      this.cards(m.recommendations?.results ?? [], "movie"),
    ]);
    return { anime, related, ratings, sources, mine, recommendations };
  }

  async movie(userId: string, ref: TitleRef) {
    const m = await this.titleOf(ref, "movie", userId);
    const imdbId = m.imdb_id ?? m.external_ids?.imdb_id ?? null;
    const { anime, related, ratings, sources, mine, recommendations } = await this.movieParts(userId, ref, m, imdbId);
    const region = this.settings().region;
    const certification = m.release_dates?.results.find((r) => r.iso_3166_1 === region)?.release_dates.find((d) => d.certification)?.certification ?? null;
    return {
      type: "movie" as const,
      ref: ref.id,
      imdbId,
      title: m.title,
      tagline: m.tagline || null,
      overview: m.overview ?? "",
      year: yearOf(m.release_date),
      releaseDate: m.release_date || null,
      runtimeMinutes: m.runtime ?? null,
      genres: m.genres.map((g) => g.name),
      rating: m.vote_average ?? null,
      /** IMDb and Rotten Tomatoes, when the server has an OMDb key. */
      ratings,
      certification,
      posterUrl: imageUrl(m.poster_path, "w500"),
      backdropUrl: imageUrl(m.backdrop_path, "w1280"),
      /** The title as artwork, for the page's hero; null when there's none. */
      logoUrl: logoUrl(m.images, this.tmdb.language),
      cast: castOf(m.credits, this.catalogueIds),
      directors: m.credits?.crew.filter((c) => c.job === "Director").map((c) => c.name) ?? [],
      /** Who made it, with photos: directors, then writers. Absent from older servers. */
      crew: crewOf(m.credits, [], this.catalogueIds),
      /** ISO 639-1 codes ("en"), and ISO 3166-1 codes ("US") for where it was made. */
      originalLanguage: m.original_language || null,
      spokenLanguages: languageCodes(m.spoken_languages),
      regions: (m.production_countries ?? []).map((c) => c.iso_3166_1),
      trailer: trailerOf(m.videos),
      videos: videosOf(m.videos),
      collection: m.belongs_to_collection ? { id: this.catalogueIds ? (m.belongs_to_collection.strata_id ?? null) : m.belongs_to_collection.id, name: m.belongs_to_collection.name } : null,
      recommendations,
      /** An anime's other films and spin-offs (its own seasons are its seasons). */
      related,
      available: [...new Set(sources.map((s) => s.provider))],
      sources,
      progress: progressDto(mine.progress),
      inWatchlist: mine.listed,
      /** This person's thumbs: "down", "up", "love", or null. */
      myRating: mine.rating,
      /** "Remind me" when it comes out: only for a film with a release still to come. */
      remind: remindOf(movieUpcoming(m, region, today()), mine.reminded),
      anime,
    };
  }

  /** What a show's page has besides the show: each read on its own (CatalogServiceV2 reads them together). */
  protected async showParts(userId: string, ref: TitleRef, s: ShowTitle, imdbId: string | null) {
    const [watched, available] = await Promise.all([this.progress.forShow(userId, ref.id), this.library.filesFor(ref)]);
    const [anime, related, ratings, upNext, mine, recommendations] = await Promise.all([
      this.animeInfo(ref.id).catch(() => null),
      this.related(ref.id),
      this.ratings(imdbId),
      this.showUpNext(ref, s, watched),
      this.mine(userId, ref),
      this.cards(s.recommendations?.results ?? [], "show"),
    ]);
    return { available, anime, related, ratings, upNext, mine, recommendations };
  }

  async show(userId: string, ref: TitleRef) {
    const s = await this.titleOf(ref, "tv", userId);
    const region = this.settings().region;
    const imdbId = s.external_ids?.imdb_id ?? null;
    const { available, anime, related, ratings, upNext, mine, recommendations } = await this.showParts(userId, ref, s, imdbId);
    return {
      type: "show" as const,
      ref: ref.id,
      imdbId,
      title: s.name,
      tagline: s.tagline || null,
      overview: s.overview ?? "",
      year: yearOf(s.first_air_date),
      firstAirDate: s.first_air_date || null,
      lastAirDate: s.last_air_date || null,
      status: s.status ?? null,
      genres: s.genres.map((g) => g.name),
      rating: s.vote_average ?? null,
      /** IMDb and Rotten Tomatoes, when the server has an OMDb key. */
      ratings,
      certification: s.content_ratings?.results.find((r) => r.iso_3166_1 === region)?.rating || null,
      posterUrl: imageUrl(s.poster_path, "w500"),
      backdropUrl: imageUrl(s.backdrop_path, "w1280"),
      /** The title as artwork, for the page's hero; null when there's none. */
      logoUrl: logoUrl(s.images, this.tmdb.language),
      cast: castOf(s.credits, this.catalogueIds),
      /** Who made it, with photos: its creators, then directors and writers. Absent from older servers. */
      crew: crewOf(s.credits, s.created_by, this.catalogueIds),
      /** ISO 639-1 codes ("en"), and ISO 3166-1 codes ("US") for where it was made. */
      originalLanguage: s.original_language || null,
      spokenLanguages: languageCodes(s.spoken_languages),
      regions: s.origin_country?.length ? s.origin_country : (s.production_countries ?? []).map((c) => c.iso_3166_1),
      trailer: trailerOf(s.videos),
      videos: videosOf(s.videos),
      seasons: s.seasons.map((season) => ({
        season: season.season_number,
        name: season.name,
        episodeCount: season.episode_count,
        airDate: season.air_date ?? null,
        posterUrl: imageUrl(season.poster_path, "w342"),
        availableEpisodes: new Set(available.filter((f) => f.season === season.season_number).map((f) => f.episode)).size,
      })),
      recommendations,
      /** An anime's films and spin-offs (its own seasons are its seasons). */
      related,
      available: [...new Set(available.map((f) => f.provider))],
      /** Where the Play button should go: an in-progress episode, else the next unwatched one. */
      upNext,
      inWatchlist: mine.listed,
      /** This person's thumbs: "down", "up", "love", or null. */
      myRating: mine.rating,
      /** "Remind me" of its next premiere, when one is dated. */
      remind: remindOf(showUpcoming(s, today()), mine.reminded),
      anime,
    };
  }

  async season(userId: string, ref: TitleRef, seasonNumber: number) {
    const [season, imdbRatings, files, progress] = await Promise.all([
      this.tmdb.seasonOf(ref.id, seasonNumber),
      this.episodeRatings(ref.id, seasonNumber),
      this.library.filesFor(ref, seasonNumber),
      this.progress.forShow(userId, ref.id),
    ]);
    const watched = new Map(progress.filter((p) => p.season === seasonNumber).map((p) => [p.episode, p]));
    return {
      season: season.season_number,
      name: season.name,
      overview: season.overview ?? "",
      airDate: season.air_date ?? null,
      posterUrl: imageUrl(season.poster_path, "w342"),
      episodes: season.episodes.map((e) => ({
        ...(this.catalogueIds && e.strata_id ? { id: e.strata_id } : {}),
        season: e.season_number,
        episode: e.episode_number,
        name: e.name,
        overview: e.overview ?? "",
        airDate: e.air_date ?? null,
        runtimeMinutes: e.runtime ?? null,
        stillUrl: imageUrl(e.still_path, "w780"),
        rating: e.vote_average ?? null,
        imdbRating: imdbRatings.get(e.episode_number) ?? null,
        available: [...new Set(files.filter((f) => f.episode === e.episode_number).map((f) => f.provider))],
        progress: progressDto(watched.get(e.episode_number)),
      })),
    };
  }

  sources(target: TitleTarget): Promise<Candidate[]> {
    return findCandidates(this.library, this.settings(), target);
  }

  /**
   * What's part-watched, newest first, minus episodes already passed: a partial S1E4 is
   * stale once a later episode of the show was finished after it (Next Up has the show then).
   */
  protected async livePartials(userId: string): Promise<ProgressRow[]> {
    const [partial, completed] = await Promise.all([this.progress.inProgress(userId, 100), this.progress.recentlyCompletedEpisodes(userId, 500)]);
    const finished = new Map<string, ProgressRow[]>();
    for (const r of completed) finished.set(r.titleId, [...(finished.get(r.titleId) ?? []), r]);
    return partial.filter((r) => {
      if (r.mediaType !== "episode") return true;
      return !(finished.get(r.titleId) ?? []).some((done) => {
        const later = done.season > r.season || (done.season === r.season && done.episode > r.episode);
        return later && done.updatedAt > r.updatedAt;
      });
    });
  }

  protected async continueWatching(userId: string): Promise<ContinueCard[]> {
    const hidden = await this.progress.hiddenFilter(userId);
    // One card a title: a show with several episodes part-watched shows the latest one.
    const seen = new Set<string>();
    const rows = (await this.livePartials(userId)).filter((r) => !hidden(r) && !seen.has(r.titleId) && !!seen.add(r.titleId)).slice(0, 20);
    return (await this.continueCards(rows)).filter((c): c is ContinueCard => c !== null);
  }

  /** Cards for progress rows, in their order, each with its episode; null for a title the catalogue hasn't got. */
  protected async continueCards(rows: ProgressRow[]): Promise<(ContinueCard | null)[]> {
    const [cards, episodes] = await Promise.all([this.titleCards(rows.map((r) => r.titleId)), this.tmdb.episodes(rows.flatMap((r) => (r.episodeId ? [r.episodeId] : [])))]);
    return continueCardsFrom(rows, cards, episodes, this.catalogueIds);
  }

  /**
   * One page of what this person watched, newest first: each movie or episode as of its
   * last play, with when that was. `next` is what to pass as `before` for the page after.
   */
  async history(userId: string, opts: { before?: number; limit?: number } = {}): Promise<{ items: HistoryCard[]; next: number | null }> {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 60);
    const { rows, full } = await this.progress.historyPage(userId, { before: opts.before, limit });
    const cards = await this.continueCards(rows);
    const items = rows.flatMap((row, i) => {
      const card = cards[i];
      return card ? [{ ...card, completed: row.completed, watchedAt: new Date(row.updatedAt).toISOString() }] : [];
    });
    return { items, next: full ? rows[rows.length - 1]!.updatedAt : null };
  }

  /** This person's watching in numbers (see watchStats.ts), with cards for their top shows and their top genres. */
  async stats(userId: string) {
    const s = watchStats(await this.progress.allProgress(userId));
    const [cards, items, movieGenres, showGenres] = await Promise.all([
      this.titleCards(s.topShows.map((t) => t.titleId)),
      this.tmdb.items(s.topTitles.map((t) => t.titleId)),
      this.tmdb.genres("movie").catch(() => ({ genres: [] as { id: number; name: string }[] })),
      this.tmdb.genres("tv").catch(() => ({ genres: [] as { id: number; name: string }[] })),
    ]);
    const topShows = s.topShows.flatMap((t) => {
      const card = cards.get(t.titleId);
      return card ? [{ ...card, minutes: t.minutes, episodes: t.episodes }] : [];
    });
    // Genres of the most-watched titles, named in the household's language.
    const names = new Map([...movieGenres.genres, ...showGenres.genres].map((g) => [g.id, g.name]));
    const genres = s.topTitles.map((t) => ({ minutes: t.minutes, genres: (items.get(t.titleId)?.genre_ids ?? []).flatMap((id) => names.get(id) ?? []) }));
    return { allTime: s.allTime, thisYear: s.thisYear, byMonth: s.byMonth, topShows, topGenres: topGenres(genres) };
  }

  protected async nextUp(userId: string): Promise<ContinueCard[]> {
    const latest = await this.nextUpRows(userId);
    const found = await Promise.all(latest.map((row) => this.nextUpFor(userId, row)));
    return this.nextUpCards(found.filter((f) => f !== null));
  }

  /** The episode after `row` for Up Next, unless it isn't out or this person has finished it. */
  protected async nextUpFor(userId: string, row: ProgressRow): Promise<{ titleId: string; next: Omit<EpisodeRef, "id"> & { id: string | null } } | null> {
    try {
      const next = await this.episodeAfter(row.titleId, row.season, row.episode);
      if (!next) return null;
      const done = next.id ? await this.progress.get(userId, { titleId: row.titleId, episodeId: next.id }) : undefined;
      return done?.completed ? null : { titleId: row.titleId, next };
    } catch {
      return null;
    }
  }

  /** Up Next's cards, in order. */
  protected async nextUpCards(ready: { titleId: string; next: Omit<EpisodeRef, "id"> & { id: string | null } }[]): Promise<ContinueCard[]> {
    return nextUpCardsFrom(ready, await this.titleCards(ready.map((f) => f.titleId)), this.catalogueIds);
  }

  /** Each show's furthest finished episode, for Up Next: shows with an episode under way and ones hidden left out, last watched first. */
  protected async nextUpRows(userId: string): Promise<ProgressRow[]> {
    const inProgressShows = new Set((await this.livePartials(userId)).filter((r) => r.mediaType === "episode").map((r) => r.titleId));
    const hidden = await this.progress.hiddenFilter(userId);
    // From each show's furthest episode (not the one rewatched last); when it was last
    // watched orders the shows.
    const byShow = new Map<string, { row: ProgressRow; lastAt: number }>();
    for (const r of await this.progress.recentlyCompletedEpisodes(userId, 100)) {
      const had = byShow.get(r.titleId);
      if (!had) {
        byShow.set(r.titleId, { row: r, lastAt: r.updatedAt });
        continue;
      }
      if (r.season > had.row.season || (r.season === had.row.season && r.episode > had.row.episode)) had.row = r;
      had.lastAt = Math.max(had.lastAt, r.updatedAt);
    }
    return [...byShow.entries()]
      .filter(([titleId, { row }]) => !inProgressShows.has(titleId) && !hidden(row))
      .sort((a, b) => b[1].lastAt - a[1].lastAt)
      .slice(0, 30)
      .map(([, { row }]) => row);
  }

  /** The aired episode after S{season}E{episode} of a show, crossing into its next season; with its catalogue id. */
  async nextEpisode(show: TitleRef, season: number, episode: number): Promise<(Omit<EpisodeRef, "id"> & { id: string | null }) | null> {
    return this.episodeAfter(show.id, season, episode);
  }

  protected async episodeAfter(titleId: string, season: number, episode: number): Promise<(Omit<EpisodeRef, "id"> & { id: string | null }) | null> {
    const show = await this.tmdb.title(titleId);
    if (show.media_type !== "tv") return null;
    const current = await this.tmdb.seasonOf(titleId, season).catch(() => null);
    let next = current?.episodes.find((e) => e.episode_number === episode + 1);
    if (!next) {
      const following = show.seasons.filter((s) => s.season_number > season && s.season_number > 0).sort((a, b) => a.season_number - b.season_number)[0];
      if (!following) return null;
      next = (await this.tmdb.seasonOf(titleId, following.season_number)).episodes[0];
    }
    if (!next || !isOut(show, next, today())) return null;
    return { season: next.season_number, episode: next.episode_number, name: next.name, stillUrl: imageUrl(next.still_path, "w780"), id: next.strata_id ?? null };
  }

  /** `available`: the episode is in the library, so Play plays it (apps offer nothing else). */
  protected async showUpNext(ref: TitleRef, show: ShowTitle, watched: ProgressRow[], known?: FileRow[]) {
    const files = (known ?? (await this.library.filesFor(ref))).filter((f) => f.season !== null && f.episode !== null);
    const has = (season: number, episode: number) => files.some((f) => f.season === season && f.episode === episode);
    // v2 names the episode by its catalogue id too (CatalogServiceV2 finds the ones not known here).
    const at = (season: number, episode: number, id: string | null | undefined, positionMs = 0) => ({
      ...(this.catalogueIds && id ? { id } : {}),
      season,
      episode,
      positionMs,
      available: has(season, episode),
    });
    const inProgress = watched.filter(isResumable).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (inProgress) return at(inProgress.season, inProgress.episode, inProgress.episodeId, inProgress.positionMs);
    const furthest = watched.filter((w) => w.completed).sort((a, b) => b.season - a.season || b.episode - a.episode)[0];
    if (furthest) {
      const next = await this.episodeAfter(ref.id, furthest.season, furthest.episode).catch(() => null);
      if (next) return at(next.season, next.episode, next.id);
    }
    // Nothing watched yet: the first episode the library has, else the show's first.
    const firstOwned = files.filter((f) => f.season! > 0).sort((a, b) => a.season! - b.season! || a.episode! - b.episode!)[0];
    if (firstOwned) return at(firstOwned.season!, firstOwned.episode!, null);
    const first = show.seasons.filter((s) => s.season_number > 0 && s.episode_count > 0).sort((a, b) => a.season_number - b.season_number)[0];
    return first ? at(first.season_number, 1, null) : null;
  }

  /** The titles on this person's list (My List), newest first. */
  async watchlist(userId: string): Promise<TitleCard[]> {
    return this.cardsFor((await this.progress.watchlist(userId)).map((r) => r.titleId));
  }

  /** Library titles, newest first (by when their files were added). */
  private async libraryCards(type: TitleType, limit = 20): Promise<TitleCard[]> {
    return this.cardsFor(await this.library.recentlyAdded(type, limit));
  }

  /**
   * Newly out to watch, most popular first: films released digitally or on disc in the
   * last 60 days, and shows with an episode out this week.
   */
  protected async newlyReleased(type: TitleType, keep: (item: TmdbListItem) => boolean): Promise<TitleCard[]> {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const params: Record<string, string> =
      type === "movie"
        ? { sort_by: "popularity.desc", "release_date.gte": day(60), "release_date.lte": day(0), with_release_type: "4|5", "vote_count.gte": "10" }
        : // Not daily talk, news or soaps: they "air" every day and would fill the rail.
          { sort_by: "popularity.desc", "air_date.gte": day(7), "air_date.lte": day(0), "vote_count.gte": "10", without_genres: "10763,10766,10767" };
    const tmdbType = type === "movie" ? "movie" : "tv";
    const pages = await Promise.all([1, 2].map((page) => this.tmdb.discover(tmdbType, { ...params, page: String(page) }).then((p) => p.results).catch(() => [] as TmdbListItem[])));
    return await this.cards(dedupe(pages.flat().filter(keep)).slice(0, 20), type);
  }

  /** New anime: this season's series as Kitsu ranks them, with recent anime films mixed in. With `waitMs`, the series that aren't here by then (Kitsu's list included) are left out, and carry on in the background. */
  protected async newAnime(waitMs?: number): Promise<TitleCard[]> {
    const kitsu = this.anime?.kitsu;
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const ofSeason = async (): Promise<TitleCard[]> => {
      if (!kitsu) return [];
      const list = kitsu.rail("series", "season");
      if (waitMs === undefined) return this.kitsuCards(await list, 20);
      const started = Date.now();
      const ranked = await Promise.race([list, runtime.sleep(waitMs).then(() => null)]);
      if (ranked) return this.kitsuCards(ranked, 20, Math.max(0, waitMs - (Date.now() - started)));
      runtime.background(list.then((late) => this.kitsuCards(late, 20)).catch((err) => log.debug("Couldn't bring in new anime", err)));
      return [];
    };
    const [series, films] = await Promise.all([
      ofSeason(),
      this.tmdb
        .discover("movie", { ...ANIME_DISCOVER, sort_by: "popularity.desc", "release_date.gte": day(120), "release_date.lte": day(0), with_release_type: "4|5" })
        .then((p) => this.cards(p.results, "movie"))
        .catch(() => [] as TitleCard[]),
    ]);
    return interleave(series, films, 4).slice(0, 20);
  }

  /**
   * Anime in a TMDB list: Japanese animation, or a title on the anime id list
   * (Cyberpunk: Edgerunners is listed as English) unless TMDB says it's Chinese or
   * Korean animation, which the list includes but which isn't anime.
   */
  protected isAnimeItem(type: TitleType, i: TmdbListItem): boolean {
    if (i.original_language === "ja" && (i.genre_ids?.includes(16) ?? false)) return true;
    return this.isAnimeTitle(type, i.id) && !NOT_ANIME_LANGUAGES.has(i.original_language ?? "");
  }

  private isAnimeTitle(type: TitleType, tmdbId: number): boolean {
    const ids = this.anime?.ids;
    if (!ids || !tmdbId) return false;
    return type === "movie" ? !!ids.movie(tmdbId) : ids.show(tmdbId).length > 0;
  }

  /**
   * Cards for list items the catalogue answered (each with its catalogue id; one it
   * couldn't, from TMDB's own answer, is left out), each once, with what the library has
   * of each. `type` is for items that don't say.
   */
  protected async cards(items: CatalogueItem[], type: TitleType): Promise<TitleCard[]> {
    const seen = new Set<string>();
    const kept = items.filter((i): i is CatalogueItem & { strata_id: string } => !!i.strata_id && !seen.has(i.strata_id) && !!seen.add(i.strata_id));
    const avail = await this.library.availability(kept.map((i) => i.strata_id));
    return kept.map((i) => ({
      type: i.media_type === "movie" ? "movie" : i.media_type === "tv" ? "show" : type,
      ref: i.strata_id,
      title: i.title ?? i.name ?? "",
      year: yearOf(i.release_date ?? i.first_air_date),
      overview: i.overview,
      posterUrl: imageUrl(i.poster_path, "w342"),
      backdropUrl: imageUrl(i.backdrop_path, "w780"),
      rating: i.vote_average,
      available: avail.get(i.strata_id) ?? [],
    }));
  }
}

function castOf(credits?: TmdbCredits, catalogueIds = false) {
  return (credits?.cast ?? []).slice(0, 20).map((c) => ({ id: catalogueIds ? (c.strata_id ?? null) : c.id, name: c.name, character: c.character ?? null, profileUrl: imageUrl(c.profile_path, "w185") }));
}

/** The jobs a title page lists under Crew, in this order, as the TV app's Cast & Crew does. */
const CREW_JOBS = ["Creator", "Director", "Screenplay", "Writer", "Story", "Novel", "Characters"];

/**
 * A title's makers in the cast's shape (`character` is the job): a show's creators, then
 * directors and writers. One entry a person, with their jobs joined ("Director, Writer").
 */
export function crewOf(credits?: TmdbCredits, creators: { id: number; name: string; profile_path?: string | null }[] = [], catalogueIds = false) {
  const people = new Map<number, { id: number; strata_id?: string; name: string; jobs: string[]; profile_path?: string | null }>();
  const add = (p: { id: number; strata_id?: string; name: string; profile_path?: string | null }, job: string) => {
    const known = people.get(p.id);
    if (known) {
      if (!known.jobs.includes(job)) known.jobs.push(job);
    } else {
      people.set(p.id, { id: p.id, strata_id: p.strata_id, name: p.name, jobs: [job], profile_path: p.profile_path });
    }
  };
  for (const c of creators) add(c, "Creator");
  const crew = (credits?.crew ?? []).filter((c) => CREW_JOBS.includes(c.job));
  crew.sort((a, b) => CREW_JOBS.indexOf(a.job) - CREW_JOBS.indexOf(b.job));
  for (const c of crew) add(c, c.job);
  return [...people.values()].slice(0, 8).map((p) => ({ id: catalogueIds ? (p.strata_id ?? null) : p.id, name: p.name, character: p.jobs.join(", "), profileUrl: imageUrl(p.profile_path, "w185") }));
}

/** ISO 639-1 codes, in TMDB's order, without repeats or blanks. */
function languageCodes(languages?: { iso_639_1: string }[]) {
  return [...new Set((languages ?? []).map((l) => l.iso_639_1).filter((code) => code && code !== "xx"))];
}

/** AniList relations shown with an anime's page, in order, with their labels. */
export const RELATION_LABELS: Record<string, string> = { SEQUEL: "Sequel", PREQUEL: "Prequel", SIDE_STORY: "Side Story", SPIN_OFF: "Spin-off", ALTERNATIVE: "Alternative" };
const RELATION_ORDER = Object.keys(RELATION_LABELS);

const today = () => new Date().toISOString().slice(0, 10);

const VIDEO_ORDER = ["Trailer", "Teaser", "Clip", "Featurette", "Behind the Scenes"];

/** YouTube trailers and extras for a "Trailers & Extras" rail: trailers first, official first. */
function videosOf(videos?: TmdbMovie["videos"]) {
  return (videos?.results ?? [])
    .filter((v) => v.site === "YouTube" && VIDEO_ORDER.includes(v.type))
    .sort((a, b) => VIDEO_ORDER.indexOf(a.type) - VIDEO_ORDER.indexOf(b.type) || Number(!!b.official) - Number(!!a.official))
    .slice(0, 12)
    .map((v) => youtubeVideo(v.key, v.name, v.type));
}

function youtubeVideo(key: string, name: string, type: string) {
  return {
    key,
    name,
    type,
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(key)}`,
    thumbnailUrl: `https://i.ytimg.com/vi/${encodeURIComponent(key)}/hqdefault.jpg`,
  };
}

function trailerOf(videos?: TmdbMovie["videos"]) {
  const t = videos?.results.find((v) => v.site === "YouTube" && v.type === "Trailer" && v.official) ?? videos?.results.find((v) => v.site === "YouTube" && v.type === "Trailer");
  return t ? { site: "youtube", key: t.key, name: t.name } : null;
}

/** `extra` mixed into `main`, one after every `every` cards of `main`. */
function interleave<T>(main: T[], extra: T[], every: number): T[] {
  const out: T[] = [];
  let e = 0;
  main.forEach((item, i) => {
    out.push(item);
    if ((i + 1) % every === 0 && e < extra.length) out.push(extra[e++]!);
  });
  return out.concat(extra.slice(e));
}

/** Continue Watching's cards (and History's) from progress rows, their titles' cards and their episodes, in the rows' order; null for a title without a card. */
export function continueCardsFrom(rows: ProgressRow[], cards: Map<string, TitleCard>, episodes: Map<string, TmdbEpisode>, withIds = false): (ContinueCard | null)[] {
  return rows.map((row) => {
    const card = cards.get(row.titleId);
    if (!card) return null;
    const ep = row.episodeId ? episodes.get(row.episodeId) : undefined;
    const episode =
      row.mediaType === "episode" ? { episode: { ...(withIds && row.episodeId ? { id: row.episodeId } : {}), season: row.season, episode: row.episode, name: ep?.name ?? `Episode ${row.episode}`, stillUrl: imageUrl(ep?.still_path, "w780") } } : {};
    return { ...card, ...episode, positionMs: row.positionMs, durationMs: row.durationMs };
  });
}

/** Up Next's cards, in order, from the shows' cards: one a show with its next episode. */
export function nextUpCardsFrom(ready: { titleId: string; next: Omit<EpisodeRef, "id"> & { id: string | null } }[], cards: Map<string, TitleCard>, withIds = false): ContinueCard[] {
  return ready.flatMap(({ titleId, next }) => {
    const card = cards.get(titleId);
    const { id, ...rest } = next;
    const episode: EpisodeRef = withIds && id ? { id, ...rest } : rest;
    return card ? [{ ...card, episode, positionMs: 0, durationMs: 0 }] : [];
  });
}
