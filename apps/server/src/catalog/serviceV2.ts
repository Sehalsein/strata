import type { FileRow } from "../library";
import type { ProgressRow } from "../progress";
import { topGenres, watchStats } from "./watchStats";
import { logger } from "../log";
import { runtime } from "#runtime";
import { SharedWork } from "../inFlight";
import { applyLayout, PAGE_IDS } from "./pageLayouts";
import { GENERAL_RAILS, railKey, userRailPrefix, type BuiltRail, type GeneralRail } from "./rails";
import {
  RELATION_LABELS,
  ANIME_LISTS,
  animeListTitle,
  CatalogService,
  continueCardsFrom,
  dedupe,
  FULL_PAGES,
  HOME_ANIME_WAIT_MS,
  isOut,
  nextUpCardsFrom,
  parseBecauseRowId,
  type ContinueCard,
  type EpisodeRef,
  type PageOpts,
  type Shelf,
  type ShowTitle,
  type TitleCard,
  type TitleType,
} from "./service";
import type { TitleRef } from "./ref";
import { rankCandidates, toCandidate } from "../sources/resolver";
import type { CatalogueTmdbV2 } from "./store/catalogueTmdbV2";
import { GLIMPSE, type FastGlimpse, type FastItem, type FastRail, type FastTitlePage, type GenreList, type GenreType } from "./store/fastReader";
import type { CatalogueTitle, TitleGlimpse } from "./store/reader";
import { fullSize, imageUrl, TmdbError, yearOf, type TmdbListItem } from "./tmdb";

const log = logger("catalog");
/** A title page's own reads, carried on the title they were read with. */
const PAGE = Symbol("page");
/** An Anime list in full (See all): its rail on the page is the first of them. */
const ANIME_LIST_FULL = 50;
const today = () => new Date().toISOString().slice(0, 10);

/** Home's rails for everyone (the hero takes from them too). */
const HOME_RAILS: GeneralRail[] = ["movie:new", "movie:trending", "show:trending", "anime:trending", "show:latestEpisodes", "anime:new"];
/** The Shows and Movies tabs' rows after their hero: [row id, rail, title]. */
const SHOWS_ROWS: [string, GeneralRail, string][] = [
  ["shows-trending", "show:trending", "Trending"],
  ["shows-latest-episodes", "show:latestEpisodes", "Latest Episodes"],
  ["shows-new", "show:new", "New Shows"],
  ["shows-popular", "show:popular", "Popular"],
  ["shows-top-rated", "show:topRated", "Top Rated"],
  ["shows-coming-soon", "show:comingSoon", "Coming Soon"],
];
const MOVIES_ROWS: [string, GeneralRail, string][] = [
  ["movies-trending", "movie:trending", "Trending"],
  ["movies-latest", "movie:latest", "Latest Releases"],
  ["movies-in-theaters", "movie:inTheaters", "New in Theaters"],
  ["movies-popular", "movie:popular", "Popular"],
  ["movies-top-rated", "movie:topRated", "Top Rated"],
];

/**
 * The catalog for the v2 API: v1's pages, rails and title pages (CatalogService), on the
 * one-statement reads of CatalogueTmdbV2, and without v1's read of a title's whole page
 * per card where a rail wants one thing of each (a hero's logo, the episode a show last
 * aired, the next episode for Up Next). A person's rails (Continue Watching, Up Next, My
 * List) come with their cards. The answers are v1's.
 */
/** Rails a page put together because they weren't built yet: shared while being built (inFlight.ts). */
const missingRails = new SharedWork<string, boolean>();
/** When a rail a page asked for last failed to be put together (its source down, or a person's with nothing in it yet), by key. */
const railFailedAt = new Map<string, number>();
/** How long before a page tries again to put together a rail that failed. */
const RAIL_RETRY_MS = 10 * 60_000;

export class CatalogServiceV2 extends CatalogService {
  protected override readonly catalogueIds: boolean = true;
  private get fastTmdb(): CatalogueTmdbV2 {
    return this.tmdb as CatalogueTmdbV2;
  }

  /** Lists' items carry what the library has of them (CatalogueTmdbV2): no read of its own. */
  protected override async cards(items: TmdbListItem[], type: TitleType): Promise<TitleCard[]> {
    const seen = new Set<string>();
    const kept = (items as FastItem[]).filter((i) => !!i.strata_id && !seen.has(i.strata_id) && !!seen.add(i.strata_id));
    const missing = kept.filter((i) => !i.available).map((i) => i.strata_id);
    const avail = missing.length ? await this.library.availability(missing) : new Map();
    return kept.map((i) => ({
      type: i.media_type === "movie" ? "movie" : i.media_type === "tv" ? "show" : type,
      ref: i.strata_id,
      title: i.title ?? i.name ?? "",
      year: yearOf(i.release_date ?? i.first_air_date),
      overview: i.overview,
      posterUrl: imageUrl(i.poster_path, "w342"),
      backdropUrl: imageUrl(i.backdrop_path, "w780"),
      rating: i.vote_average,
      available: (i.available ?? avail.get(i.strata_id) ?? []) as TitleCard["available"],
      // Its logo, backdrop and last episode, read with it: never in the answer.
      ...(i[GLIMPSE] ? { [GLIMPSE]: i[GLIMPSE] } : {}),
    }));
  }

  /**
   * Cards' logos, backdrops and last episodes: the ones they were read with (`GLIMPSE`);
   * a title never fetched (a list's stub) is fetched first, as v1 does, and one that's old
   * is refreshed behind the answer.
   */
  private async glimpsesOf(cards: { ref: string; [GLIMPSE]?: FastGlimpse }[]): Promise<{ glimpses: Map<string, TitleGlimpse>; fetched: Set<string> }> {
    const glimpses = new Map<string, TitleGlimpse>();
    const ask: string[] = [];
    for (const card of cards) {
      const g = card[GLIMPSE];
      if (!g || g.freshness === "stub") ask.push(card.ref);
      else {
        glimpses.set(card.ref, g);
        if (g.freshness === "stale") this.fastTmdb.refreshTitle(card.ref);
      }
    }
    if (!ask.length) return { glimpses, fetched: new Set() };
    const read = await this.fastTmdb.glimpsesFetching(ask).catch(() => ({ glimpses: new Map<string, TitleGlimpse>(), fetched: new Set<string>() }));
    for (const [id, g] of read.glimpses) glimpses.set(id, g);
    return { glimpses, fetched: read.fetched };
  }

  // MARK: - Rails the buildRails job keeps (rails.ts)

  /**
   * Everyone's rails (GENERAL_RAILS and the Anime tab's AniList lists) for the job, in the
   * service's region: the ones `want` asks for, each put together as v1's pages put it
   * together, in full (See all's longer lists too). One whose source failed is null. Waits
   * for the anime id list, unless told it's `late`: anime is then told by TMDB's language
   * and genre alone.
   */
  async buildGeneralRails(want: (key: string) => boolean, late = false): Promise<BuiltRail[]> {
    const region = this.settings().region;
    if (!late) await this.anime?.ids.ready().catch(() => {});
    const film = (i: TmdbListItem) => !this.isAnimeItem("movie", i);
    const show = (i: TmdbListItem) => !this.isAnimeItem("show", i);
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const pages = (work: (page: number) => Promise<{ results: TmdbListItem[] }>, type: TitleType, keep: (i: TmdbListItem) => boolean) =>
      this.pagesOf(work, FULL_PAGES).then((items) => this.cards(items.filter(keep), type));
    // Not daily talk, news or soaps: they "air" every day and would fill the rails.
    const discoverShows = (params: Record<string, string>) =>
      this.tmdb.discover("tv", { without_genres: "10763,10766,10767", sort_by: "popularity.desc", ...params }).then((p) => this.cards(p.results.filter(show), "show"));
    const builds: Record<GeneralRail, () => Promise<TitleCard[]>> = {
      "movie:trending": () => pages((n) => this.tmdb.trending("movie", n), "movie", film),
      "movie:new": () => this.newlyReleased("movie", film),
      "movie:latest": async () => this.cards((await this.latestReleases()).filter(film), "movie"),
      "movie:inTheaters": async () => this.cards((await this.inTheaters()).filter(film), "movie"),
      "movie:popular": () => pages((n) => this.tmdb.popular("movie", n), "movie", film),
      "movie:topRated": () => pages((n) => this.tmdb.topRated("movie", n), "movie", film),
      "show:trending": () => this.trendingThisWeek("show", show, {}),
      "show:latestEpisodes": () => this.latestEpisodes(show),
      "show:new": () => discoverShows({ "first_air_date.gte": day(90), "first_air_date.lte": day(0), "vote_count.gte": "10" }),
      "show:popular": () => pages((n) => this.tmdb.popular("tv", n), "show", show),
      "show:topRated": () => pages((n) => this.tmdb.topRated("tv", n), "show", show),
      "show:comingSoon": () => discoverShows({ "first_air_date.gte": day(-1), "first_air_date.lte": day(-90) }),
      "anime:trending": async () => this.anilistCards((await this.anime?.anilist.list("trending")) ?? (await this.anilistHome()).trending, ANIME_LIST_FULL),
      "anime:new": () => this.newAnime(),
    };
    const failed = (key: string) => (err: unknown) => (log.warn(`Rail ${key} failed`, err), null);
    const general = Object.entries(builds)
      .map(([rail, build]) => ({ rail: rail as GeneralRail, key: railKey(rail, region), build }))
      .filter((r) => want(r.key))
      .map(async ({ rail, key, build }): Promise<BuiltRail> => {
        const { title, more } = GENERAL_RAILS[rail] as { title: string; more?: string };
        return { key, title, ...(more ? { more } : {}), items: await build().catch(failed(key)) };
      });
    const lists = ANIME_LISTS.filter((list) => want(`anime:${list.id}`)).map(async (list): Promise<BuiltRail> => {
      const key = `anime:${list.id}`;
      try {
        const home = await this.anilistHome();
        // In full (See all's 50); the page shows the first of them.
        const items = list.id === "latest" ? home.latest : ((await this.anime?.anilist.list(list.id)) ?? home[list.id]);
        return { key, title: animeListTitle(list, home.currentSeason), more: list.id, items: await this.anilistCards(items, ANIME_LIST_FULL, list.badge) };
      } catch (err) {
        return { key, title: list.title, more: list.id, items: failed(key)(err) };
      }
    });
    return Promise.all([...general, ...lists]);
  }

  /** Every general rail's key in a region (what the job keeps for it). */
  static generalRailKeys(region: string): string[] {
    return [...Object.keys(GENERAL_RAILS).map((r) => railKey(r, region)), ...ANIME_LISTS.map((l) => `anime:${l.id}`)];
  }

  private async anilistHome() {
    const home = await this.anime?.anilist.home();
    if (!home) throw new Error("AniList is unavailable");
    return home;
  }

  /**
   * A person's recommendation rails for the job: "Top picks for you" (Home's, and the
   * Movies and Shows tabs'), and "Because you watched …", from v1's For you. Every one is
   * kept, empty ones too: when they were built says when to build them again.
   */
  async buildUserRails(userId: string): Promise<BuiltRail[]> {
    const { home, byType } = await this.buildForYou(userId);
    const key = (name: string) => `${userRailPrefix(userId)}${name}`;
    const forYou = home.find((s) => s.id === "forYou");
    const because = home.filter((s) => s.id.startsWith("because:"));
    return [
      { key: key("forYou"), title: "Top picks for you", items: (forYou?.items as TitleCard[] | undefined) ?? [] },
      { key: key("forYou:movie"), title: "Top picks for you", items: byType.movie },
      { key: key("forYou:show"), title: "Top picks for you", items: byType.show },
      ...because.map((s, n) => ({ key: key(`because:${n}`), title: "Because you watched", seedId: parseBecauseRowId(s.id)!.id, items: s.items as TitleCard[] })),
    ];
  }

  /**
   * Kept rails (CatalogueTmdbV2's `rails`), with any never built put together now, kept, and
   * read with the rest: a page never goes without a rail because the job hasn't come round
   * to it yet (a new region's, a new person's). One built before is shown as it is, however
   * old: the job brings it up to date. Pages asking at once share the work, and a rail
   * whose source failed isn't tried again on every page for a while.
   *
   * With `animeWaitMs` (Home), anime rails not built by then are left out this time: each
   * title new to the catalogue waits its turn at AniList. They're still put together in
   * full, in the background, and kept for next time. The other rails don't wait longer than
   * that for the anime id list either (`buildBeforeAnimeList`).
   */
  private async kept(keys: string[], owner?: string, animeWaitMs?: number): Promise<Map<string, FastRail>> {
    const read = await this.fastTmdb.rails(keys, owner);
    const now = Date.now();
    const due = (key: string) => !read.has(key) && !(now - (railFailedAt.get(key) ?? 0) < RAIL_RETRY_MS);
    const known = new Set(CatalogServiceV2.generalRailKeys(this.settings().region));
    const general = keys.filter((k) => known.has(k) && due(k)).sort();
    const people = new Set(keys.filter((k) => k.startsWith("user:") && due(k)).map((k) => k.split(":")[1]!));
    if (owner && due(`${userRailPrefix(owner)}forYou`)) people.add(owner);
    if (!general.length && !people.size) return read;
    const inFull = (rails: string[]) => this.buildMissing(rails, () => this.buildGeneralRails((k) => rails.includes(k)));
    const build = (rails: string[], how = inFull) => (rails.length ? [missingRails.get(`general:${rails.join(",")}`, () => how(rails))] : []);
    const isAnime = (key: string) => key.startsWith("anime:");
    const builds = [
      ...(animeWaitMs === undefined
        ? build(general)
        : [
            ...build(general.filter((k) => !isAnime(k)), (rails) => this.buildBeforeAnimeList(rails, animeWaitMs)),
            ...build(general.filter(isAnime)).map((work) => {
              runtime.background(work);
              return Promise.race([work, runtime.sleep(animeWaitMs).then(() => false)]);
            }),
          ]),
      ...[...people].map((userId) => missingRails.get(`user:${userId}`, () => this.buildMissing([`${userRailPrefix(userId)}forYou`], () => this.buildUserRails(userId), userId))),
    ];
    const kept = await Promise.all(builds);
    return kept.some(Boolean) ? this.fastTmdb.rails(keys, owner) : read;
  }

  /**
   * Home's rails that aren't anime: the anime id list only says what to leave out of them,
   * so they wait `waitMs` for it at most. Put together without it, they're put together
   * again in the background once it's in, rather than standing as they are until the job.
   */
  private async buildBeforeAnimeList(rails: string[], waitMs: number): Promise<boolean> {
    const ids = this.anime?.ids;
    const late = !!ids && !(await ids.readyWithin(waitMs));
    const want = (key: string) => rails.includes(key);
    const kept = await this.buildMissing(rails, () => this.buildGeneralRails(want, late));
    if (ids && late) {
      const again = async () => {
        await ids.ready().catch(() => {});
        if (ids.size) await this.buildMissing(rails, () => this.buildGeneralRails(want));
      };
      runtime.background(again());
    }
    return kept;
  }

  /**
   * Puts rails together and keeps them; false when none could be (each failure noted, so
   * pages don't keep trying). A person's that came out empty (nothing watched or listed
   * yet) aren't kept: kept, they'd stand empty until the job, after the first thing they watch.
   */
  private async buildMissing(keys: string[], build: () => Promise<BuiltRail[]>, userId?: string): Promise<boolean> {
    try {
      const built = await build();
      if (userId && !built.some((r) => r.items?.length)) {
        for (const key of keys) railFailedAt.set(key, Date.now());
        return false;
      }
      const { kept, failed } = await this.fastTmdb.keepRails(built, userId);
      // Failed, or not a rail there is (nothing came back for it).
      for (const key of [...failed, ...keys.filter((k) => !built.some((b) => b.key === k))]) railFailedAt.set(key, Date.now());
      return kept > 0;
    } catch (err) {
      log.warn(`Couldn't put together ${keys.join(", ")} for a page`, err);
      for (const key of keys) railFailedAt.set(key, Date.now());
      return false;
    }
  }

  /** Kept rails as cards (in the reader's language, with their badges), by key. */
  private async railCards(kept: Map<string, FastRail>): Promise<Map<string, { rail: FastRail; items: TitleCard[] }>> {
    const out = await Promise.all(
      [...kept.values()].map(async (rail) => {
        const badges = new Map(rail.items.map((i) => [i.item.strata_id, i.badge]));
        const items = (await this.cards(rail.items.map((i) => i.item), "movie")).map((c) => (badges.get(c.ref) ? { ...c, badge: badges.get(c.ref)! } : c));
        return [rail.key, { rail, items }] as const;
      }),
    );
    return new Map(out);
  }

  /** A hero from a rail: the first `n` with a backdrop and an overview, numbered ("#1 in Shows"). */
  private async spotlight(cards: TitleCard[], label: string, art: "logo" | "logoFull" | "backdrop"): Promise<Shelf> {
    let items: TitleCard[];
    if (art === "backdrop") items = (await this.withBackdrops(cards.filter((c) => c.overview).slice(0, 12))).filter((c) => c.backdropUrl).slice(0, 8);
    else items = await this.withLogos(cards.filter((c) => c.backdropUrl && c.overview).slice(0, 8));
    if (art === "logoFull") items = items.map((c) => ({ ...c, backdropUrl: fullSize(c.backdropUrl!) }));
    const type = label === "Movies" ? "movie" : label === "Shows" ? "show" : "anime";
    return { id: `${label.toLowerCase()}-spotlight`, key: `${type}:spotlight`, title: "Spotlight", kind: "titles", style: "hero", items: items.map((c, i) => ({ ...c, eyebrow: `#${i + 1} in ${label}` })) };
  }

  /** Home's rails for everyone, from kept rails. */
  private async catalogFrom(rails: Map<string, { rail: FastRail; items: TitleCard[] }>, opts: PageOpts): Promise<Shelf[]> {
    const region = this.settings().region;
    const of = (rail: GeneralRail) => rails.get(railKey(rail, region))?.items ?? [];
    const featured = await this.featured([
      { label: "New Movie", cards: of("movie:new"), take: 2 },
      { label: "Trending Movie", cards: of("movie:trending"), take: 3 },
      { label: "Trending Show", cards: of("show:trending"), take: 2 },
      { label: "Trending Anime", cards: of("anime:trending"), take: 2 },
      { label: "New Episode", cards: of("show:latestEpisodes"), take: 1 },
      { label: "New Anime", cards: of("anime:new"), take: 1 },
    ]).catch(() => [] as TitleCard[]);
    const shelves: Shelf[] = [
      { id: "featured", key: "home:featured", title: "Featured", kind: "titles", items: featured },
      { id: "latestEpisodes", key: "show:latestEpisodes", title: "Latest Episodes", kind: "titles", items: of("show:latestEpisodes") },
      { id: "recentMovies", key: "movie:new", title: "New Movies", kind: "titles", items: of("movie:new") },
      { id: "trendingMovies", key: "movie:trending", title: "Trending Movies", kind: "titles", items: of("movie:trending") },
      { id: "trendingShows", key: "show:trending", title: "Trending Shows", kind: "titles", items: of("show:trending") },
      { id: "trendingAnime", key: "anime:trending", title: "Trending Anime", kind: "titles", items: of("anime:trending") },
    ];
    return applyLayout([...shelves.filter((s) => s.items.length), ...(await this.pageAddonRows("home", opts))], this.layout("home"), { cut: !opts.full });
  }

  /** Home's rails for this person: Continue Watching, Up Next and My List as they are now, and their kept recommendations. */
  private async profileFrom(userId: string, mine: Promise<Map<string, { rail: FastRail; items: TitleCard[] }>>, opts: PageOpts): Promise<Shelf[]> {
    const quiet = <T>(what: string, work: Promise<T>) => work.catch((err) => (log.warn(`Home shelf ${what} failed`, err), null));
    const [cont, nextUp, watchlist, kept] = await Promise.all([
      quiet("continue", this.continueWatching(userId).then((c) => this.withLogos(c))),
      quiet("nextUp", this.nextUp(userId).then((c) => this.withLogos(c))),
      quiet("watchlist", this.watchlist(userId)),
      quiet("forYou", mine),
    ]);
    const shelves: Shelf[] = [];
    if (cont?.length) shelves.push({ id: "continue", key: "me:continueWatching", title: "Continue Watching", kind: "continue", items: cont });
    if (nextUp?.length) shelves.push({ id: "nextUp", key: "me:upNext", title: "Up Next", kind: "continue", items: nextUp });
    if (watchlist?.length) shelves.push({ id: "watchlist", key: "me:watchlist", title: "My List", kind: "titles", items: watchlist });
    const prefix = userRailPrefix(userId);
    const forYou = kept?.get(`${prefix}forYou`);
    if (forYou && forYou.items.length >= 6) shelves.push({ id: "forYou", key: "me:forYou", title: forYou.rail.title, kind: "titles", items: forYou.items });
    const because = [...(kept?.values() ?? [])].filter((r) => r.rail.key.startsWith(`${prefix}because:`) && r.rail.seed);
    because.sort((a, b) => Number(a.rail.key.slice(a.rail.key.lastIndexOf(":") + 1)) - Number(b.rail.key.slice(b.rail.key.lastIndexOf(":") + 1)));
    for (const { rail, items } of because) {
      if (items.length >= 4) shelves.push({ id: `because:${rail.seed!.type}:${rail.seed!.id}`, key: `me:because:${rail.seed!.id}`, title: `${rail.title} ${rail.seed!.name}`, kind: "titles", items });
    }
    return applyLayout(shelves, this.layout("home"), { cut: !opts.full });
  }

  /** Home in one read of its rails: everyone's and this person's, as the job built them (one not built yet, built now). */
  override async home(userId: string): Promise<Shelf[]> {
    const keys = HOME_RAILS.map((r) => railKey(r, this.settings().region));
    const read = this.kept(keys, userId, HOME_ANIME_WAIT_MS).then((kept) => this.railCards(kept));
    const general = await read;
    const [catalog, mine] = await Promise.all([this.catalogFrom(general, {}), this.profileFrom(userId, read, {})]);
    return [...catalog.filter((s) => s.id === "featured"), ...mine, ...catalog.filter((s) => s.id !== "featured")];
  }

  override async homeCatalog(opts: PageOpts = {}): Promise<Shelf[]> {
    const keys = HOME_RAILS.map((r) => railKey(r, this.settings().region));
    return this.catalogFrom(await this.railCards(await this.kept(keys, undefined, HOME_ANIME_WAIT_MS)), opts);
  }

  override async homeProfile(userId: string, opts: PageOpts = {}): Promise<Shelf[]> {
    return this.profileFrom(userId, this.kept([], userId).then((kept) => this.railCards(kept)), opts);
  }

  /** A tab: its hero, its rails, this person's picks after Trending, then the household's add-on rows, laid out. */
  private async tab(page: "shows" | "movies", userId: string | undefined, opts: PageOpts): Promise<Shelf[]> {
    const region = this.settings().region;
    const type = page === "shows" ? "show" : "movie";
    const rows = page === "shows" ? SHOWS_ROWS : MOVIES_ROWS;
    const picksKey = userId ? `${userRailPrefix(userId)}forYou:${type}` : null;
    const keys = rows.map(([, rail]) => railKey(rail, region));
    const [kept, addons] = await Promise.all([this.kept([...keys, ...(picksKey ? [picksKey] : [])]).then((k) => this.railCards(k)), this.pageAddonRows(page, opts)]);
    const of = (rail: GeneralRail) => kept.get(railKey(rail, region))?.items ?? [];
    const label = page === "shows" ? "Shows" : "Movies";
    const picks = picksKey ? kept.get(picksKey)?.items ?? [] : [];
    const shelves: Shelf[] = [
      await this.spotlight(of(`${type}:trending`), label, page === "shows" ? "logo" : "logoFull"),
      ...rows.flatMap(([id, rail, title]) => [
        { id, key: rail, title, kind: "titles" as const, items: of(rail) },
        ...(id.endsWith("-trending") && picks.length >= 6 ? [{ id: `forYou-${type}`, key: `me:forYou:${type}`, title: "Top picks for you", kind: "titles" as const, items: picks.slice(0, 20) }] : []),
      ]),
      ...addons,
    ];
    return applyLayout(shelves.filter((s) => s.items.length >= 3), this.layout(page), { cut: !opts.full });
  }

  override async showsPage(userId?: string, opts: PageOpts = {}): Promise<Shelf[]> {
    return this.tab("shows", userId, opts);
  }

  override async moviesPage(userId: string, opts: PageOpts = {}): Promise<Shelf[]> {
    return this.tab("movies", userId, opts);
  }

  /** The Anime tab: AniList's trending and lists, kept. A category's page is v1's way. */
  override async animePage(category?: string, opts: PageOpts = {}): Promise<Shelf[]> {
    if (category) return super.animePage(category, opts);
    const keys = ["anime:trending", ...ANIME_LISTS.map((l) => `anime:${l.id}`)];
    const [kept, addons] = await Promise.all([this.kept(keys).then((k) => this.railCards(k)), this.pageAddonRows("anime", opts)]);
    const trending = kept.get("anime:trending")?.items ?? [];
    const shelves: Shelf[] = [
      { ...(await this.spotlight(trending, "Anime", "backdrop")), id: "anime-spotlight" },
      { id: "anime-trending", key: "anime:trending", title: "Trending", kind: "titles", items: trending.slice(0, 10), more: "trending" },
      ...ANIME_LISTS.flatMap((list): Shelf[] => {
        const found = kept.get(`anime:${list.id}`);
        return found ? [{ id: `anime-${list.slug}`, key: `anime:${list.id}`, title: found.rail.title, kind: "titles", items: found.items.slice(0, list.rail), more: list.id }] : [];
      }),
    ];
    return applyLayout([...shelves.filter((s) => s.items.length >= 3), ...addons], this.layout("anime"), { cut: !opts.full });
  }

  // MARK: - Title pages: the title, then the rest of the page in one statement

  /** A title read with the rest of its page, in one statement: the page rides on the title (`PAGE`) to `movieParts`/`showParts`. */
  protected override async titleOf<T extends "movie" | "tv">(ref: TitleRef, mediaType: T, userId?: string): Promise<CatalogueTitle & { media_type: T }> {
    if (!userId) return super.titleOf(ref, mediaType);
    const { title, page } = await this.fastTmdb.titleWithPage(ref.id, userId);
    if (title.media_type !== mediaType) throw new TmdbError(`That title isn't a ${mediaType === "movie" ? "movie" : "show"}.`, 404);
    return Object.assign(title, { [PAGE]: page }) as unknown as CatalogueTitle & { media_type: T };
  }

  /** The page's own reads (read with the title, else FastReader.titlePage), with its recommendations' cards knowing what the library has. */
  private async titlePage(userId: string, ref: TitleRef, t: CatalogueTitle, type: TitleType) {
    const others = (t.recommendations?.results ?? []) as FastItem[];
    const page = (t as { [PAGE]?: FastTitlePage })[PAGE] ?? (await this.fastTmdb.titlePage(ref.id, userId, others.flatMap((i) => (i.strata_id ? [i.strata_id] : []))));
    const items = others.map((i) => (i.available || !i.strata_id ? i : { ...i, available: page.available.get(i.strata_id) ?? [] }));
    return { page, recommendations: this.cards(items, type) };
  }

  protected override async movieParts(userId: string, ref: TitleRef, m: CatalogueTitle, _imdbId: string | null) {
    const { page, recommendations } = await this.titlePage(userId, ref, m, "movie");
    const [related, cards] = await Promise.all([this.relatedCards(page), recommendations]);
    const { anime, scores: ratings } = page;
    const progress = page.progress.find((p) => p.episodeId === null);
    return {
      anime,
      related,
      ratings,
      sources: rankCandidates(page.files.filter((f) => f.mediaType === "movie").map((f) => toCandidate(f, this.library.linkOrigin)), this.settings()),
      mine: { listed: page.listed, reminded: page.reminded, rating: page.rating, progress },
      recommendations: cards,
    };
  }

  protected override async showParts(userId: string, ref: TitleRef, s: ShowTitle, _imdbId: string | null) {
    const { page, recommendations } = await this.titlePage(userId, ref, s, "show");
    const available = page.files.filter((f) => f.mediaType === "episode");
    const watched = page.progress.filter((p) => p.episodeId !== null);
    const [related, upNext, cards] = await Promise.all([this.relatedCards(page), this.showUpNext(ref, s, watched, available), recommendations]);
    const { anime, scores: ratings } = page;
    return { available, anime, related, ratings, upNext, mine: { listed: page.listed, reminded: page.reminded, rating: page.rating, progress: undefined }, recommendations: cards };
  }

  /** With the episode's catalogue id, so the apps needn't look it up; without one only for an episode the catalogue hasn't got yet. */
  protected override async showUpNext(ref: TitleRef, show: ShowTitle, watched: ProgressRow[], known?: FileRow[]) {
    const next = await super.showUpNext(ref, show, watched, known);
    if (!next || "id" in next) return next;
    const id = (await this.progress.episodeIds(ref.id, next.season, [next.episode]).catch(() => null))?.get(next.episode);
    return id ? { id, ...next } : next;
  }

  /** The page's related anime as cards, each labelled with how it's related ("Sequel"…). */
  private async relatedCards(page: FastTitlePage): Promise<TitleCard[]> {
    const label = new Map(page.related.map((r) => [r.item.strata_id, RELATION_LABELS[r.relation] ?? r.relation]));
    return (await this.cards(page.related.map((r) => r.item), "show")).map((c) => ({ ...c, badge: label.get(c.ref) }));
  }

  /** A season's IMDb ratings per episode, as the importer keeps them. */
  protected override episodeRatings(titleId: string, seasonNumber: number): Promise<Map<number, number>> {
    return this.fastTmdb.seasonScores(titleId, seasonNumber).catch(() => new Map<number, number>());
  }

  /** A person's page by their catalogue id (the answer's `id` is it); null for one the catalogue hasn't got. */
  async personPage(personId: string) {
    const p = await this.fastTmdb.personById(personId);
    return p ? { ...(await this.personAnswer(p)), id: personId } : null;
  }

  /** Their watching in numbers: their progress, then the titles with their genres. */
  override async stats(userId: string) {
    const s = watchStats(await this.progress.allProgress(userId));
    const titles = await this.fastTmdb.itemsWithGenres([...s.topShows, ...s.topTitles].map((t) => t.titleId));
    const cards = new Map((await this.cards(s.topShows.flatMap((t) => titles.get(t.titleId)?.item ?? []), "show")).map((c) => [c.ref, c]));
    const topShows = s.topShows.flatMap((t) => {
      const card = cards.get(t.titleId);
      return card ? [{ ...card, minutes: t.minutes, episodes: t.episodes }] : [];
    });
    const genres = s.topTitles.map((t) => ({ minutes: t.minutes, genres: titles.get(t.titleId)?.genres ?? [] }));
    return { allTime: s.allTime, thisYear: s.thisYear, byMonth: s.byMonth, topShows, topGenres: topGenres(genres) };
  }

  // MARK: - The v2 API's rails

  /** `GET /rails`: Home's rails (no type: every type, with this person's own), or a tab's. Each with its key. */
  async rails(userId: string, type?: "movie" | "show" | "anime"): Promise<Shelf[]> {
    const shelves = !type ? await this.home(userId) : type === "movie" ? await this.moviesPage(userId) : type === "show" ? await this.showsPage(userId) : await this.animePage();
    return shelves.map((s) => ({ ...s, key: s.key ?? s.id }));
  }

  /** `GET /rails/{key}`: one rail in full ("See all"); null for a key that isn't one (or a hero). */
  async rail(userId: string, key: string): Promise<Shelf | null> {
    const titles = (title: string, items: TitleCard[]): Shelf => ({ id: key, key, title, kind: "titles", items });
    switch (key) {
      case "me:continueWatching":
        return { id: key, key, title: "Continue Watching", kind: "continue", items: await this.withLogos(await this.continueWatching(userId)) };
      case "me:upNext":
        return { id: key, key, title: "Up Next", kind: "continue", items: await this.withLogos(await this.nextUp(userId)) };
      case "me:watchlist":
        return titles("My List", await this.watchlist(userId));
    }
    if (key.startsWith("me:")) {
      const mine = await this.railCards(await this.kept([], userId));
      const name = key.slice("me:".length);
      if (name.startsWith("because:")) {
        const seedId = name.slice("because:".length);
        const found = [...mine.values()].find((r) => r.rail.seed?.id === seedId);
        return found ? titles(`${found.rail.title} ${found.rail.seed!.name}`, found.items) : null;
      }
      const found = mine.get(`${userRailPrefix(userId)}${name}`);
      return found ? titles(found.rail.title, found.items) : null;
    }
    const genre = /^(movie|show|anime):genre:([0-9a-f-]{36}):(popular|topRated|new)$/.exec(key);
    if (genre) {
      const [, type, id, list] = genre as unknown as [string, GenreType, string, GenreList];
      return (await this.genreRails(type, id, list))?.[0] ?? null;
    }
    if (key.startsWith("addon:")) {
      for (const page of PAGE_IDS) {
        const row = await this.rowList(page, key, userId);
        if (row) return { ...row, key };
      }
      return null;
    }
    const general = (GENERAL_RAILS as Record<string, unknown>)[key] !== undefined || ANIME_LISTS.some((l) => `anime:${l.id}` === key);
    if (!general) return null;
    const kept = (await this.railCards(await this.kept([railKey(key, this.settings().region)]))).values().next().value;
    return kept ? titles(kept.rail.title, kept.items) : null;
  }

  /** `GET /genres?type=`: the genres a type's pages offer, by catalogue id. */
  genreList(type: GenreType) {
    return this.fastTmdb.genreList(type);
  }

  /**
   * `GET /genres/{id}?type=`: a genre's rails from the catalogue (Popular, Top Rated, New),
   * in one read; null for a genre it hasn't got. Keys: `<type>:genre:<id>:<list>`.
   */
  async genreRails(type: GenreType, genreId: string, only?: GenreList): Promise<Shelf[] | null> {
    const found = await this.fastTmdb.genreTitles(type, genreId, only ? 50 : 20, only);
    if (!found) return null;
    const rails: [GenreList, string][] = [["popular", "Popular"], ["topRated", "Top Rated"], ["new", "New"]];
    return Promise.all(
      rails
        .filter(([list]) => !only || list === only)
        .map(async ([list, title]): Promise<Shelf> => ({ id: `${type}:genre:${genreId}:${list}`, key: `${type}:genre:${genreId}:${list}`, title, kind: "titles", items: await this.cards(found[list], type === "movie" ? "movie" : "show") })),
    );
  }

  protected override async withLogos<T extends TitleCard>(cards: T[]): Promise<T[]> {
    const { glimpses } = await this.glimpsesOf(cards);
    return cards.map((card) => {
      const logo = glimpses.get(card.ref)?.logoPath;
      return logo ? { ...card, logoUrl: imageUrl(logo, "w500")! } : card;
    });
  }

  protected override async withBackdrops(cards: TitleCard[]): Promise<TitleCard[]> {
    const { glimpses } = await this.glimpsesOf(cards);
    return cards.map((card) => {
      const g = glimpses.get(card.ref);
      return {
        ...card,
        ...(g?.backdropPath ? { backdropUrl: imageUrl(g.backdropPath, "original")! } : {}),
        ...(g?.logoPath ? { logoUrl: imageUrl(g.logoPath, "w500")! } : {}),
      };
    });
  }

  protected override async latestEpisodes(keep: (item: TmdbListItem) => boolean): Promise<TitleCard[]> {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const params = { sort_by: "popularity.desc", "air_date.gte": day(3), "air_date.lte": day(0), "vote_count.gte": "10", without_genres: "10763,10766,10767" };
    const pages = await Promise.all(
      [1, 2].map((page) =>
        this.tmdb
          .discover("tv", { ...params, page: String(page) })
          .then((p) => p.results as FastItem[])
          .catch(() => [] as FastItem[]),
      ),
    );
    const items = dedupe(pages.flat().filter(keep)).filter((i) => !!i.strata_id).slice(0, 24);
    // Details say which episode aired; the discover list doesn't.
    const { glimpses, fetched } = await this.glimpsesOf(items.map((i) => ({ ref: i.strata_id, [GLIMPSE]: i[GLIMPSE] })));
    const label = new Map<string, string>();
    for (const [id, g] of glimpses) {
      const last = g.kind === "show" ? g.lastEpisode : null;
      if (last?.air_date && last.air_date >= day(7)) label.set(id, `S${last.season_number} · E${last.episode_number}`);
    }
    // A show never opened before was fetched just now: its card is read again, as its page is now.
    const aired = items.filter((i) => label.has(i.strata_id));
    const again = aired.filter((i) => fetched.has(i.strata_id)).map((i) => i.strata_id);
    if (again.length) {
      const now = await this.tmdb.items(again);
      aired.forEach((item, n) => (aired[n] = (now.get(item.strata_id) as FastItem | undefined) ?? item));
    }
    return (await this.cards(aired, "show")).map((c) => ({ ...c, badge: label.get(c.ref) })).slice(0, 20);
  }

  /** Cards of items read with a rail, by catalogue id. */
  private async cardsOf(items: Map<string, FastItem>): Promise<Map<string, TitleCard>> {
    return new Map((await this.cards([...items.values()], "movie")).map((c) => [c.ref, c]));
  }

  protected override async continueWatching(userId: string): Promise<ContinueCard[]> {
    const { rows, items, episodes } = await this.fastTmdb.continueWatching(userId);
    return continueCardsFrom(rows, await this.cardsOf(items), episodes, true).filter((c): c is ContinueCard => c !== null);
  }

  /** My List and its cards in one statement. */
  override async watchlist(userId: string): Promise<TitleCard[]> {
    return this.cards(await this.fastTmdb.watchlistItems(userId), "movie");
  }

  /** Up Next in one statement: the rows, every show's next episode and the cards; a show whose season isn't fully here yet goes v1's way (it fetches). */
  protected override async nextUp(userId: string) {
    const { rows: upNextRows, next, items } = await this.fastTmdb.upNext(userId);
    const cards = await this.cardsOf(items);
    // Another language's episode names: v1's way, which reads them in it.
    if (this.fastTmdb.language !== "en-US") {
      const found = await Promise.all(upNextRows.map((row) => this.nextUpFor(userId, row)));
      return this.nextUpCards(found.filter((f) => f !== null));
    }
    const nexts = new Map(next.map((n) => [n.titleId, n]));
    const found = await Promise.all(
      upNextRows.map(async (row: ProgressRow): Promise<{ titleId: string; next: Omit<EpisodeRef, "id"> & { id: string | null } } | null> => {
        const n = nexts.get(row.titleId);
        if (!n || !n.known) return this.nextUpFor(userId, row);
        const e = n.next;
        if (!e) return null;
        const show = { id: n.showTmdbId, next_episode_to_air: n.nextToAir } as unknown as CatalogueTitle & { media_type: "tv" };
        if (!isOut(show, e, today()) || n.done) return null;
        return { titleId: row.titleId, next: { season: e.season_number, episode: e.episode_number, name: e.name, stillUrl: imageUrl(e.still_path, "w780"), id: e.strata_id ?? null } };
      }),
    );
    return nextUpCardsFrom(
      found.filter((f) => f !== null),
      cards,
      true,
    );
  }
}

