import { CalendarServiceV2 } from "./catalog/calendarV2";
import { ContentFilterV2 } from "./catalog/contentRatingV2";
import { CatalogService } from "./catalog/service";
import { CatalogServiceV2 } from "./catalog/serviceV2";
import { CatalogueTmdbV2 } from "./catalog/store/catalogueTmdbV2";
import { FastReader } from "./catalog/store/fastReader";
import { SourcePicks, type RememberedPick } from "./sourcePicks";
import type { Candidate } from "./sources/resolver";
import { CalendarService } from "./catalog/calendar";
import { ContentFilter } from "./catalog/contentRating";
import { Viewer } from "./catalog/viewer";
import { Matcher } from "./catalog/matcher";
import { AnimeMatcher } from "./catalog/anime/match";
import type { Anilist } from "./catalog/anime/anilist";
import type { AnimeIds } from "./catalog/anime/ids";
import type { Kitsu } from "./catalog/anime/kitsu";
import { Omdb } from "./catalog/omdb";
import { CatalogueTmdb, type CatalogueReader } from "./catalog/store/reader";
import type { ApiCache } from "./catalog/apiCache";
import { ADDS_PER_HOUSEHOLD, PLAY_REPORTS_PER_USER, SEARCHES_PER_HOUSEHOLD, type Throttle } from "./throttle";
import type { Db } from "./db";
import { Library, type FileRow } from "./library";
import type { FfmpegInfo } from "./platform/ffmpeg";
import { AddonLinkError, PlaybackError, PlaybackService, type UnlabeledTrack } from "./playback/service";
import type { SkipTimes } from "./playback/skipTimes";
import { AddonSubtitleFinder, type OnlineSubtitle } from "./playback/addonSubtitles";
import { subtitleLanguagesOf } from "./playback/subtitleChoice";
import { toWebVtt } from "./playback/webvtt";
import { HouseholdPlays } from "./playback/plays";
import { PlayReports } from "./playback/reports";
import type { SessionManager } from "./playback/sessions";
import type { ProgressStore, WatchItem } from "./progress";
import type { SecretBox } from "./secrets";
import { householdSettingsSchema, HOUSEHOLD_SECRET_KEYS, SettingsStore, type HouseholdSettingsStore, type ServerSettingsStore, type Settings } from "./settings";
import { Discovery } from "./sources/discovery";
import { AddonError, assertAddonReady, catalogKey, followLink, isBuiltIn, MAX_HOME_ROWS, MessageVideoError, withBuiltIns, defaultAddons, fetchSubtitleFile, findsSubtitles, inspectAddon, keepCatalogChoices, streamAddonListSchema, type StreamAddon } from "./sources/addons";
import { Buffer } from "node:buffer";
import { AddonHealth } from "./sources/addonHealth";
import { AddonRows } from "./catalog/addonRows";
import { BUILT_IN_ROWS, MAX_ADDON_ROWS_PER_PAGE, PAGE_IDS, PAGE_TITLES, type PageId, type PageLayout, type RowOption } from "./catalog/pageLayouts";
import { SharedWork } from "./inFlight";
import type { TitleTarget } from "./catalog/ref";
import type { CatalogueIds } from "./catalog/store/ids";
import { TorboxHousekeeping } from "./sources/torbox/cleanup";
import { TorboxClient } from "./sources/torbox/client";
import { scanLocal } from "./sources/local/scanner";
import type { SecretKey } from "./settings";
import { runtime } from "#runtime";
import { logger } from "./log";

const log = logger("household");

/** How recently an add-on must have given a link for it to be played without asking again. */
const LINK_FRESH_MS = 5 * 60_000;

const PROVIDER_NAMES: Record<SecretKey, string> = { tmdbApiKey: "TMDB", omdbApiKey: "OMDb", torboxApiKey: "TorBox" };

/** A key its provider didn't accept. */
export class KeyRejectedError extends Error {
  constructor(readonly key: SecretKey) {
    super(`${PROVIDER_NAMES[key]} rejected that key`);
  }
}

/** What every household shares: the server's settings, catalog clients and caches. */
export interface Shared {
  db: Db;
  box: SecretBox;
  serverSettings: ServerSettingsStore;
  /** TMDB and OMDb answers, cached for every household (they don't depend on whose key asked). */
  cache: ApiCache;
  /** The catalogue's tables, which a household's TMDB reads and fills (catalog/store/reader.ts). */
  catalogue: CatalogueReader;
  /** Other sites' ids to the catalogue's and back (catalog/store/ids.ts). */
  ids: CatalogueIds;
  /** Usage limits per household (release searches, TorBox additions). */
  throttle: Throttle;
  anime: { ids: AnimeIds; anilist: Anilist; kitsu: Kitsu };
  progress: ProgressStore;
  /** The copy each person last played of a title, per household. */
  picks: SourcePicks;
  sessions: SessionManager;
  ffmpeg: () => FfmpegInfo | null;
  fetch: typeof fetch;
  /** Intro, recap, credits and preview times from every source, kept with the catalogue (none: nothing is asked). */
  skipTimes?: SkipTimes;
}

/**
 * One household's Strata: its library, catalog (with its library's availability),
 * playback, discovery and TorBox, over its own settings and TorBox key. Everything
 * reaches the database through the household-scoped stores (Library, its settings,
 * TorboxHousekeeping, ContentFilter, PlaybackService), so one household never sees
 * another's data.
 */
export class Household {
  readonly settingsStore: HouseholdSettingsStore;
  readonly library: Library;
  readonly catalog: CatalogService;
  /** The v2 API's catalog: v1's answers, on one-statement reads (serviceV2.ts). */
  readonly catalogV2: CatalogServiceV2;
  /** The catalogue as v2 reads it. */
  readonly tmdbV2: CatalogueTmdbV2;
  readonly calendar: CalendarService;
  /** The v2 API's calendar: v1's, on the v2 catalogue client. */
  readonly calendarV2: CalendarService;
  readonly content: ContentFilter;
  /** The v2 API's: the same rules, from the catalogue alone. */
  readonly contentV2: ContentFilterV2;
  readonly discovery: Discovery;
  readonly housekeeping: TorboxHousekeeping;
  readonly playback: PlaybackService;
  /** The household's own plays (the server keeps everyone's). */
  readonly plays: HouseholdPlays;
  /** What went wrong with its plays, as its apps report it (for its admins). */
  readonly playReports: PlayReports;
  /** TMDB in the household's language, with its key (or the server's), through the catalogue. */
  readonly tmdb: CatalogueTmdb;
  /** OMDb ratings, with its key (or the server's). */
  readonly omdb: Omdb;
  /** Its add-ons' catalogs as rows for its pages. */
  readonly addonRows!: AddonRows;
  /** How each of its add-ons is doing, for the dashboard (and which are paused). */
  readonly addonHealth = new AddonHealth();
  /** Subtitles from its subtitle add-ons. */
  readonly onlineSubtitles: AddonSubtitleFinder;
  /** Converted subtitle files, by the add-on's link. */
  private subtitleFiles = new SharedWork<string, string>({ remember: true, ttlMs: 6 * 3_600_000, max: 100 });
  private torboxClient?: { key: string; client: TorboxClient };

  /** Use `Households.get`: the settings must be loaded before the rest is built. */
  constructor(
    readonly organizationId: string,
    private readonly shared: Shared,
    settingsStore: HouseholdSettingsStore,
  ) {
    const { db } = shared;
    this.settingsStore = settingsStore;
    const settings = () => this.settings();
    this.tmdb = new CatalogueTmdb(shared.catalogue, shared.cache, () => settingsStore.getSecret("tmdbApiKey"), () => settingsStore.get().language, shared.fetch);
    this.omdb = new Omdb(shared.cache, () => settingsStore.getSecret("omdbApiKey"), shared.fetch);
    const tmdb = this.tmdb;
    const { ids, anime } = shared;
    this.library = new Library(db, organizationId, tmdb, new Matcher(tmdb, ids, new AnimeMatcher(anime.anilist, anime.ids, tmdb, ids, anime.kitsu)));
    const addonRows = (this.addonRows = new AddonRows(() => this.addons(), (id, type) => ids.external(tmdb, id, type), (titleIds) => this.catalog.titleCards(titleIds), shared.fetch, this.addonHealth));
    this.catalog = new CatalogService(tmdb, ids, this.library, shared.progress, settings, anime, this.omdb, [addonRows]);
    const tmdbV2 = (this.tmdbV2 = new CatalogueTmdbV2(shared.catalogue, new FastReader(db), organizationId, () => settingsStore.getSecret("tmdbApiKey"), () => settingsStore.get().language, shared.fetch));
    // v2 asks AniList and Kitsu only for what the catalogue keeps (its jobs), never through api_cache;
    // OMDb's scores are the importer's, asked whenever it fetches a title.
    const animeV2 = { ids: anime.ids, anilist: anime.anilist.uncached(), kitsu: anime.kitsu.uncached() };
    this.catalogV2 = new CatalogServiceV2(tmdbV2, ids, this.library, shared.progress, settings, animeV2, undefined, [addonRows]);
    this.content = new ContentFilter(db, organizationId, tmdb, ids, settings, anime.kitsu);
    this.contentV2 = new ContentFilterV2(db, organizationId, tmdbV2, ids, settings);
    // Out, not in the library, but ready on TorBox (or an add-on's ready link): it plays now too.
    // Each check is a release search, so it spends the household's search allowance like
    // the Sources screen does; once that's used up, the calendar just doesn't say.
    const calendarOn = (client: CatalogueTmdb, Calendar: typeof CalendarService = CalendarService, anilist = anime.anilist, content = () => this.content) => new Calendar(client, ids, this.library, shared.progress, anilist, (userId, show) => content().allowed(userId, show), () => this.settings().region,
      async (target) => {
        if (!this.discovery.available) return false;
        try {
          await this.spendSearch();
        } catch {
          return false;
        }
        return !!(await this.discovery.bestCached(target));
      });
    this.calendar = calendarOn(tmdb);
    this.calendarV2 = calendarOn(tmdbV2, CalendarServiceV2, animeV2.anilist, () => this.contentV2);
    this.housekeeping = new TorboxHousekeeping(db, organizationId, this.library);
    this.plays = new HouseholdPlays(shared.sessions, organizationId, this.library);
    this.playReports = new PlayReports(db, organizationId);
    const torbox = () => this.torbox();
    // Add-ons are asked by a title's IMDb and Kitsu ids: its details are brought in first, as IMDb's come with them.
    const discoveryIds = {
      links: async (titleId: string) => {
        await tmdb.title(titleId).catch(() => null);
        return (await ids.links([titleId])).get(titleId);
      },
      episodeOn: ids.episodeOn.bind(ids),
      airDate: (t: TitleTarget) => ids.airDate(t.titleId, t.mediaType === "movie" ? undefined : t.season, t.episode),
    };
    this.library.linkOrigin = (ref) => this.linkAddonName(ref);
    this.discovery = new Discovery(discoveryIds, this.library, settings, torbox, shared.fetch, (id, hash, name) => this.recordAdded(id, hash, name),
      () => shared.throttle.spend(`adds:${organizationId}`, ADDS_PER_HOUSEHOLD, "This household has added a lot of releases to TorBox today."),
      () => this.addons(), this.addonHealth, (data) => shared.box.seal(data, `link:${organizationId}`));
    this.onlineSubtitles = new AddonSubtitleFinder(() => this.addons(), (t) => this.discovery.stremioIds(t), () => this.subtitleLanguages(), shared.fetch, this.addonHealth);
    const skipTimes = shared.skipTimes;
    this.playback = new PlaybackService(this.library, shared.sessions, shared.progress, settings, shared.ffmpeg, torbox, this.discovery, (_userId, show, s, e) => this.catalog.nextEpisode(show, s, e),
      (id) => this.housekeeping.recordPlayed(id),
      (target, file, language) => this.subtitlesFor(target, file, language), (file) => this.followAddonLink(file), (target, durationMs) => skipTimes?.find(target, durationMs) ?? Promise.resolve([]));
  }

  /** Other sites' ids to the catalogue's and back. */
  get ids(): CatalogueIds {
    return this.shared.ids;
  }

  /**
   * The catalogue's movie, or episode by its place in its show, that a play or progress names.
   * A season the catalogue hasn't opened yet is brought in first; null when there's no such episode.
   */
  async itemOf(target: TitleTarget, tmdb: CatalogueTmdb = this.tmdb): Promise<WatchItem | null> {
    if (target.mediaType === "movie") return { titleId: target.titleId, episodeId: null };
    if (target.season === undefined || target.episode === undefined) return null;
    const ids = this.shared.ids;
    let episodeId = await ids.episodeAt(target.titleId, target.season, target.episode);
    if (!episodeId) {
      await tmdb.seasonOf(target.titleId, target.season).catch(() => null);
      episodeId = await ids.episodeAt(target.titleId, target.season, target.episode);
    }
    return episodeId ? { titleId: target.titleId, episodeId } : null;
  }

  /** What Play should go back to for this person's `target` in this household. */
  async rememberedPick(userId: string, target: TitleTarget): Promise<RememberedPick | undefined> {
    const item = await this.itemOf(target);
    return item ? this.shared.picks.remembered(userId, this.organizationId, item) : undefined;
  }

  /** The exact copy this person last played of `target` here, if any. */
  async pickedSource(userId: string, target: TitleTarget): Promise<string | undefined> {
    const item = await this.itemOf(target);
    return item ? this.shared.picks.exact(userId, this.organizationId, item) : undefined;
  }

  /** Remembers `candidate` (a copy in this household's library) for this person's `target`, or forgets the pick. */
  async setPick(userId: string, target: TitleTarget, candidate: Candidate | null) {
    const item = await this.itemOf(target);
    if (!item) return;
    if (candidate) await this.shared.picks.remember(userId, this.organizationId, item, candidate);
    else await this.shared.picks.forget(userId, this.organizationId, item);
  }

  /** The name of the add-on a kept link came from, for Choose Source. */
  private linkAddonName(sealedRef: string): string | undefined {
    try {
      const claim = JSON.parse(this.shared.box.open(sealedRef, `link:${this.organizationId}`)) as { a?: unknown };
      return this.addons().find((a) => a.id === claim.a)?.name;
    } catch {
      return undefined;
    }
  }

  /**
   * Where a kept add-on link plays from now: the add-on's current link for that copy (the
   * one kept, if it no longer lists it), followed to the file. When that leads nowhere, or to
   * a message instead of the file, the add-on is asked once more. It must still be in the
   * list and on.
   */
  private async followAddonLink(file: FileRow): Promise<string> {
    let claim: { a?: unknown; u?: unknown };
    try {
      claim = JSON.parse(this.shared.box.open(file.ref, `link:${this.organizationId}`));
    } catch {
      throw new PlaybackError("This copy can't be played any more. Pick another source.", 410);
    }
    const addon = this.addons().find((a) => a.id === claim.a);
    if (!addon || typeof claim.u !== "string") throw new PlaybackError("The add-on this copy came from has been removed. Pick another source.", 410);
    if (!addon.enabled) throw new PlaybackError(`${addon.name} is switched off, so this copy can't play. Pick another source.`, 409);
    const fresh = async (maxAgeMs: number) => {
      if (!file.mediaType || !file.titleId) return undefined;
      const target = { mediaType: file.mediaType, titleId: file.titleId, season: file.season ?? undefined, episode: file.episode ?? undefined };
      return this.discovery.freshLink(target, addon.id, { key: file.sourceHash, name: file.name, size: file.size }, maxAgeMs).catch(() => undefined);
    };
    // A message is an answer: it doesn't count against the add-on's health.
    const follow = async (url: string) => {
      const at = await this.addonHealth.track(addon.id, addon.name, () =>
        followLink(url, addon, this.shared.fetch, file.size).catch((err) => {
          if (err instanceof MessageVideoError) return err;
          throw err;
        }));
      if (at instanceof MessageVideoError) throw at;
      return at;
    };
    try {
      return await follow((await fresh(LINK_FRESH_MS)) ?? claim.u);
    } catch (err) {
      log.warn(`${addon.name}'s link didn't lead to a file; asking it for another`, err);
      const again = await fresh(0);
      if (again) {
        try {
          return await follow(again);
        } catch (err) {
          log.warn(`${addon.name}'s new link didn't lead to a file either`, err);
        }
      }
      throw new AddonLinkError(`${addon.name} couldn't play this copy just now. Try again, or pick another source.`);
    }
  }

  /**
   * Each page's rows as the dashboard lays them out: the page's order (its own rows, the
   * per-person ones, every add-on catalog), each on or off. A page not laid out yet shows as
   * it is: its own rows on, and the add-on rows that were ticked for Home (of its kind).
   */
  pages(): { id: PageId; title: string; rows: (RowOption & { on: boolean; name?: string; count?: number })[] }[] {
    const addonOptions = this.addonRows.options();
    return PAGE_IDS.map((page) => {
      const options: RowOption[] = [
        ...BUILT_IN_ROWS[page].map((r) => ({ ...r, defaultOn: true })),
        // Add-on rows start off: a page shows Strata's own and the per-person rows until laid out.
        // Movie catalogs for Movies, series catalogs for Shows; Home and Anime take either.
        ...addonOptions
          .filter((o) => (page === "movies" ? o.type === "movie" : page === "shows" ? o.type === "series" : true))
          .map((o) => ({ id: o.id, title: o.title, source: "addon" as const, addon: o.addon, defaultOn: false })),
      ];
      const layout = this.settings().pageLayouts?.[page];
      if (!layout?.length) return { id: page, title: PAGE_TITLES[page], rows: options.map((o) => ({ ...o, on: o.defaultOn })) };
      const byId = new Map(options.map((o) => [o.id, o]));
      const listed = layout.filter((r) => byId.has(r.id)).map((r) => ({ ...byId.get(r.id)!, on: r.on, ...(r.name ? { name: r.name } : {}), ...(r.count ? { count: r.count } : {}) }));
      const rest = options.filter((o) => !layout.some((r) => r.id === o.id)).map((o) => ({ ...o, on: o.source !== "addon" }));
      return { id: page, title: PAGE_TITLES[page], rows: [...listed, ...rest] };
    });
  }

  /** Saves a page's layout (rows by id, in order, on or off); throws AddonError for rows it doesn't have or too many add-on rows. */
  async setPageLayout(page: PageId, rows: PageLayout) {
    const known = new Set(this.pages().find((p) => p.id === page)!.rows.map((r) => r.id));
    const seen = new Set<string>();
    const twice = rows.find((r) => seen.size === seen.add(r.id).size);
    if (twice) throw new AddonError(`"${twice.id}" is listed twice.`);
    const unknown = rows.find((r) => !known.has(r.id));
    if (unknown) throw new AddonError(`${PAGE_TITLES[page]} has no row "${unknown.id}".`);
    if (rows.filter((r) => r.on && r.id.startsWith("addon:")).length > MAX_ADDON_ROWS_PER_PAGE) throw new AddonError(`A page can show up to ${MAX_ADDON_ROWS_PER_PAGE} add-on rows. Turn one off first.`);
    await this.settingsStore.update({ pageLayouts: { ...(this.settings().pageLayouts ?? {}), [page]: rows } });
  }

  /** The languages its subtitle add-ons are asked for: as set, else the household's language. */
  subtitleLanguages(): string[] {
    return subtitleLanguagesOf(this.settings());
  }

  /** Subtitles the household's add-ons have for the file playing, as tracks the apps fetch from this server. */
  private async subtitlesFor(target: TitleTarget, file: { name: string; size: number }, language?: string): Promise<UnlabeledTrack[]> {
    if (!this.onlineSubtitles.active) return [];
    const found = await this.onlineSubtitles.find(target, file, language);
    return found.map((s, i) => ({
      id: `a${i}`,
      codec: "webvtt",
      language: s.language,
      forced: false,
      isDefault: false,
      external: true,
      detail: s.rank > 1 ? `${s.source} · ${s.rank}` : s.source,
      url: `/api/subtitles/${this.subtitleToken(s)}.vtt`,
    }));
  }

  /**
   * A link to one add-on subtitle that only this server could have made, for this household.
   * The add-on and its file's address are sealed (encrypted and authenticated), so the apps
   * never see the address (it may hold the add-on's key) and can't point it anywhere else.
   */
  private subtitleToken(s: OnlineSubtitle): string {
    const sealed = this.shared.box.seal(JSON.stringify({ a: s.addonId, u: s.url }), `subtitle:${this.organizationId}`);
    return Buffer.from(sealed, "utf8").toString("base64url");
  }

  /**
   * The subtitle a token from `subtitlesFor` names, as WebVTT; null when the token isn't
   * this household's or its add-on is gone or off. Throws when the file can't be had.
   */
  async addonSubtitleVtt(token: string): Promise<string | null> {
    let claim: { a?: unknown; u?: unknown };
    try {
      claim = JSON.parse(this.shared.box.open(Buffer.from(token, "base64url").toString("utf8"), `subtitle:${this.organizationId}`));
    } catch {
      return null;
    }
    const addon = this.addons().find((a) => a.id === claim.a && a.enabled && findsSubtitles(a));
    if (!addon || typeof claim.u !== "string") return null;
    const url = claim.u;
    return this.subtitleFiles.get(url, async () => toWebVtt(await fetchSubtitleFile(url, addon, this.shared.fetch)));
  }

  /** One person's view of the catalog, with their content limit applied (see Viewer). */
  /** One person's view of the catalog; `v2`: through the v2 API's (the same answers, read faster). */
  /** `contentLimit`: the profile's, when the request already read it (requireHousehold); else read when needed. */
  viewer(userId: string, v2 = false, contentLimit?: string | null): Viewer {
    return new Viewer(this, userId, v2, contentLimit);
  }

  /** Counts a playback problem report against the person's hourly allowance; throws past it. */
  spendPlayReport(userId: string): Promise<void> {
    return this.shared.throttle.spend(`play-reports:${this.organizationId}:${userId}`, PLAY_REPORTS_PER_USER, "These apps have reported a lot of playback problems in the last hour.");
  }

  /** Counts a release search (scrapers) against the household's hourly allowance; throws past it. */
  spendSearch(): Promise<void> {
    return this.shared.throttle.spend(`searches:${this.organizationId}`, SEARCHES_PER_HOUSEHOLD, "This household has searched for releases a lot in the last hour.");
  }

  /**
   * Notes a release Strata added to TorBox, then clears what's gone unplayed (cleanTorbox):
   * adding is when TorBox's room matters, so there's no clock for it. Once a day at most.
   */
  private async recordAdded(torrentId: number, hash: string, name?: string) {
    await this.housekeeping.recordAdded(torrentId, hash, name);
    if (Date.now() - this.cleanedAt < 24 * 60 * 60_000) return;
    this.cleanedAt = Date.now();
    runtime.background(this.cleanTorbox().catch((err) => log.warn("TorBox cleanup failed", err)));
  }
  private cleanedAt = 0;

  /** Removes what housekeeping says is unused from TorBox, never a torrent that's streaming. */
  async cleanTorbox(): Promise<void> {
    const client = this.torbox();
    if (!client) return;
    await this.housekeeping.clean(client, this.settings().torboxCleanupDays, (id) => this.plays.streaming(id));
  }

  /** The anime id list: AniList entries, their TMDB places and the seasons they make up. */
  async animeIds(): Promise<AnimeIds> {
    await this.shared.anime.ids.ready().catch(() => {});
    return this.shared.anime.ids;
  }

  /** AniList, for the dashboard's Fix Match search. */
  get anilist(): Anilist {
    return this.shared.anime.anilist;
  }

  /** Scans the household's media folders on this server's disk. */
  scanFolders() {
    return scanLocal(this.library, this.settings().mediaFolders, () => {});
  }

  /**
   * Sets one of the household's keys (null removes it). A new key is checked with its
   * provider first (throws KeyRejectedError); a new TMDB key matches what's waiting, in
   * the background.
   */
  async setSecret(key: SecretKey, value: string | null): Promise<void> {
    if (value) {
      const ok =
        key === "tmdbApiKey" ? await this.tmdb.testKey(value)
        : key === "omdbApiKey" ? await this.omdb.testKey(value)
        : await new TorboxClient(value, this.shared.fetch).me().then(() => true, () => false);
      if (!ok) throw new KeyRejectedError(key);
    }
    await this.settingsStore.setSecret(key, value);
    if (key === "tmdbApiKey") runtime.background(this.library.matchPending());
  }

  /**
   * The Stremio add-ons the household finds releases and subtitles with, in the order it
   * lists them. Until it changes the list, that's the built-in ones.
   */
  addons(): StreamAddon[] {
    const raw = this.settingsStore.getSecret("streamAddons");
    if (raw === undefined) return defaultAddons();
    const parsed = streamAddonListSchema.safeParse(JSON.parse(raw));
    return withBuiltIns(parsed.success ? parsed.data : []);
  }

  /**
   * Adds an add-on by its manifest URL, after checking it finds streams; throws AddonError.
   * `allowPrivate` (the server's admin only) lets it be on this machine or the home network.
   */
  async addAddon(url: string, allowPrivate = false): Promise<StreamAddon> {
    const found = await inspectAddon(url, this.shared.fetch, allowPrivate);
    await assertAddonReady(found, this.shared.fetch);
    const list = this.addons();
    if (list.some((a) => a.url === found.url)) throw new AddonError("That add-on is already in the list.");
    if (list.filter((a) => !isBuiltIn(a)).length >= MAX_ADDONS) throw new AddonError(`A household can have up to ${MAX_ADDONS} add-ons.`);
    // Its first catalogs start on Home, while there's room.
    let room = MAX_HOME_ROWS - list.reduce((n, a) => n + a.catalogs.filter((c) => c.home).length, 0);
    const catalogs = found.catalogs.map((c) => (c.home && room > 0 ? (room--, c) : { ...c, home: false }));
    const addon: StreamAddon = { ...found, catalogs, id: crypto.randomUUID(), enabled: true };
    await this.saveAddons([...list, addon]);
    return addon;
  }

  /**
   * Turns an add-on on or off, moves it (`index`), or says which of its catalogs are rows on
   * Home (`homeCatalogs`, by catalogKey); false when there's no such add-on.
   */
  async updateAddon(id: string, patch: { enabled?: boolean; index?: number; homeCatalogs?: string[] }): Promise<boolean> {
    const list = this.addons();
    const at = list.findIndex((a) => a.id === id);
    if (at < 0) return false;
    const [addon] = list.splice(at, 1);
    if (patch.enabled !== undefined) addon!.enabled = patch.enabled;
    if (patch.homeCatalogs) {
      const on = new Set(patch.homeCatalogs);
      const others = list.reduce((n, a) => n + a.catalogs.filter((c) => c.home).length, 0);
      const mine = addon!.catalogs.filter((c) => on.has(catalogKey(c))).length;
      if (others + mine > MAX_HOME_ROWS) throw new AddonError(`Home can show up to ${MAX_HOME_ROWS} add-on rows. Untick one first.`);
      addon!.catalogs = addon!.catalogs.map((c) => ({ ...c, home: on.has(catalogKey(c)) }));
    }
    list.splice(Math.max(0, Math.min(patch.index ?? at, list.length)), 0, addon!);
    await this.saveAddons(list);
    return true;
  }

  /** Points an add-on at another manifest URL (re-checked), keeping its place and switch. */
  async replaceAddon(id: string, url: string, allowPrivate = false): Promise<StreamAddon | null> {
    const list = this.addons();
    const at = list.findIndex((a) => a.id === id);
    if (at < 0) return null;
    if (isBuiltIn(list[at]!)) throw new AddonError(`${list[at]!.name} is built in: its address can't be changed.`);
    const found = await inspectAddon(url, this.shared.fetch, allowPrivate);
    await assertAddonReady(found, this.shared.fetch);
    if (list.some((a, i) => i !== at && a.url === found.url)) throw new AddonError("That add-on is already in the list.");
    // A new id: it's no longer the server's default once it points somewhere else.
    const addon: StreamAddon = {
      ...found,
      catalogs: keepCatalogChoices(found.catalogs, list[at]!.catalogs),
      id: found.url === list[at]!.url ? id : crypto.randomUUID(),
      enabled: list[at]!.enabled,
    };
    list[at] = addon;
    await this.saveAddons(list);
    return addon;
  }

  /** Reads every add-on's manifest again (names, what it answers for); returns the ones that didn't answer. */
  async refreshAddons(): Promise<string[]> {
    const list = this.addons();
    const failed: string[] = [];
    const next = await Promise.all(
      list.map(async (a) => {
        if (isBuiltIn(a)) return a;
        try {
          const found = await this.addonHealth.track(a.id, a.name, () => inspectAddon(a.url, this.shared.fetch, a.allowPrivate));
          return { ...a, ...found, catalogs: keepCatalogChoices(found.catalogs, a.catalogs), id: a.id, enabled: a.enabled };
        } catch {
          failed.push(a.name);
          return a;
        }
      }),
    );
    await this.saveAddons(next);
    return failed;
  }

  /** Removes every add-on but the built-in ones (which can only be switched off). */
  async removeAllAddons(): Promise<void> {
    await this.saveAddons(this.addons().filter(isBuiltIn));
  }

  async removeAddon(id: string): Promise<boolean> {
    const list = this.addons();
    const addon = list.find((a) => a.id === id);
    if (!addon) return false;
    if (isBuiltIn(addon)) throw new AddonError(`${addon.name} is built in: switch it off instead.`);
    await this.saveAddons(list.filter((a) => a.id !== id));
    this.addonHealth.forget(id);
    return true;
  }

  private async saveAddons(list: StreamAddon[]) {
    // An empty list is kept too: no add-ons is a choice, not "use the default".
    await this.settingsStore.setSecret("streamAddons", JSON.stringify(list));
    this.discovery.forget();
  }

  /** The server's settings with the household's on top. */
  settings(): Settings {
    return { ...this.shared.serverSettings.get(), ...this.settingsStore.get() };
  }

  /** The household's TorBox client, or null without a key. */
  torbox(): TorboxClient | null {
    const key = this.settingsStore.getSecret("torboxApiKey");
    if (!key) return null;
    if (this.torboxClient?.key !== key) this.torboxClient = { key, client: new TorboxClient(key, this.shared.fetch) };
    return this.torboxClient.client;
  }
}

/** Add-ons a household can list (each is asked on every search). */
const MAX_ADDONS = 10;

/** Households kept built at once; past this, the least recently used is let go. */
const KEPT_HOUSEHOLDS = 200;

/**
 * Households by id, built on first use and kept (the most recently used few hundred);
 * their settings are reloaded when older than a minute, in case another server changed them.
 */
export class Households {
  private loaded = new Map<string, Household>();

  constructor(private readonly shared: Shared) {}

  async get(organizationId: string): Promise<Household> {
    // Only a loaded household is shared: on Workers a load still running in another request
    // could be cancelled with it, and never finish.
    let household = this.loaded.get(organizationId);
    if (!household) {
      const store = new SettingsStore(this.shared.db, this.shared.box, householdSettingsSchema, HOUSEHOLD_SECRET_KEYS, { kind: "household", organizationId });
      await store.load();
      household = this.loaded.get(organizationId) ?? new Household(organizationId, this.shared, store);
      this.keep(organizationId, household);
      return household;
    }
    this.keep(organizationId, household);
    await household.settingsStore.reloadIfOlderThan(60_000);
    return household;
  }

  /** Marks a household as just used (Maps keep insertion order); lets the oldest go past the cap. */
  private keep(organizationId: string, household: Household) {
    this.loaded.delete(organizationId);
    this.loaded.set(organizationId, household);
    if (this.loaded.size > KEPT_HOUSEHOLDS) this.loaded.delete(this.loaded.keys().next().value!);
  }

  /** Changes a household's settings; a new language rebuilds its catalog in that language. */
  async updateSettings(household: Household, patch: Parameters<HouseholdSettingsStore["update"]>[0]) {
    await household.settingsStore.update(patch);
    if ("language" in patch) this.drop(household.organizationId);
  }

  /** Forgets a household (deleted). */
  drop(organizationId: string) {
    this.loaded.delete(organizationId);
  }
}
