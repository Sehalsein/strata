import { HTTPException } from "hono/http-exception";
import type { Household } from "../household";
import type { MediaInfo } from "../media/probe";
import type { Rating } from "../db/schema";
import type { PlayRequest } from "../playback/service";
import type { PlayReportDevice, PlayReportInput } from "../playback/reports";
import type { DiscoveryTarget } from "../sources/discovery";
import { targetRef, type TitleRef, type TitleTarget } from "./ref";
import { parseBecauseRowId, type BrowseList, type CatalogService, type Shelf, type TitleCard, type TitleType } from "./service";
import type { PageId } from "./pageLayouts";
import { maxAgeOf } from "./contentRating";

/**
 * One person's view of their household's catalog: pages, titles, sources, playback and
 * files, with their content limit already applied. Nothing above the limit leaves here,
 * whichever page, card list or file it's asked for, so a route can't forget to check.
 */
export class Viewer {
  constructor(
    private readonly household: Household,
    readonly userId: string,
    /** Through the v2 API: its catalog and calendar (the same answers, read faster). */
    private readonly v2 = false,
    /** The profile's content limit, when the request already read it. */
    contentLimit?: string | null,
  ) {
    if (contentLimit !== undefined) this.maxAge = Promise.resolve(maxAgeOf(contentLimit));
  }

  private get catalog(): CatalogService {
    return this.v2 ? this.household.catalogV2 : this.household.catalog;
  }

  home(): Promise<Shelf[]> {
    return this.catalog.home(this.userId).then((s) => this.shelves(s));
  }

  /** Home's rails that are the same for everyone: the hero, new and trending. */
  homeCatalog(): Promise<Shelf[]> {
    return this.catalog.homeCatalog().then((s) => this.shelves(s));
  }

  /** Continue Watching, Up Next and My List. */
  homeProfile(): Promise<Shelf[]> {
    return this.catalog.homeProfile(this.userId).then((s) => this.shelves(s));
  }

  // MARK: - The v2 API

  /** `GET /api/v2/rails`: Home's rails (no type), or a tab's, with this person's content limit. */
  rails(type?: "movie" | "show" | "anime"): Promise<Shelf[]> {
    return this.household.catalogV2.rails(this.userId, type).then((s) => this.shelves(s));
  }

  /** `GET /api/v2/rails/{key}`: one rail in full, or null. */
  async rail(key: string): Promise<Shelf | null> {
    // A "Because you watched" rail is named for its title: one above the limit isn't shown, not even by name.
    if (key.startsWith("me:because:")) {
      const ref = await this.household.ids.ref(key.slice("me:because:".length));
      if (!ref) return null;
      await this.assertAllowed(ref);
    }
    const shelf = await this.household.catalogV2.rail(this.userId, key);
    if (!shelf) return null;
    return (await this.shelves([shelf]))[0] ?? { ...shelf, items: [] };
  }

  /** `GET /api/v2/genres?type=`: the genres a type's pages offer. */
  genreList(type: "movie" | "show" | "anime") {
    return this.household.catalogV2.genreList(type);
  }

  /** `GET /api/v2/genres/{id}?type=`: a genre's rails; null for a genre the catalogue hasn't got. */
  async genreRails(type: "movie" | "show" | "anime", id: string): Promise<Shelf[] | null> {
    const shelves = await this.household.catalogV2.genreRails(type, id);
    return shelves && this.shelves(shelves);
  }

  genres(type: TitleType) {
    return this.catalog.genres(type);
  }

  genreShelves(type: TitleType, genreId: number): Promise<Shelf[]> {
    return this.catalog.genreShelves(type, genreId).then((s) => this.shelves(s));
  }

  showsPage(): Promise<Shelf[]> {
    return this.catalog.showsPage(this.userId).then((s) => this.shelves(s));
  }

  /** One row of a page in full ("See all"), with this person's content limit; null for a row it doesn't have. */
  async rowList(page: PageId, rowId: string): Promise<Shelf | null> {
    // A "Because you watched" row is named for its title: one above the limit isn't shown, not even by name.
    if (rowId.startsWith("because:")) {
      const seed = parseBecauseRowId(rowId);
      if (!seed) return null;
      await this.assertAllowed(seed);
    }
    const shelf = await this.catalog.rowList(page, rowId, this.userId);
    if (!shelf) return null;
    return (await this.shelves([shelf]))[0] ?? { ...shelf, items: [] };
  }

  moviesPage(): Promise<Shelf[]> {
    return this.catalog.moviesPage(this.userId).then((s) => this.shelves(s));
  }

  animeCategories() {
    return this.catalog.animeCategories();
  }

  animePage(category?: string): Promise<Shelf[]> {
    return this.catalog.animePage(category).then((s) => this.shelves(s));
  }

  /** One of the Anime tab's lists in full, or null for one it doesn't have. */
  async animeList(id: string) {
    const list = await this.catalog.animeList(id);
    return list && { title: list.title, items: await this.cards(list.items) };
  }

  /** My List: the titles on this person's list, newest first. */
  async watchlist() {
    return this.cards(await this.catalog.watchlist(this.userId));
  }

  /** Episodes of the shows on this person's list: the last week and the next month. */
  calendar() {
    return (this.v2 ? this.household.calendarV2 : this.household.calendar).entries(this.userId);
  }

  /** v2: a person by their catalogue id; null for one the catalogue hasn't got. */
  async personPage(personId: string) {
    const person = await this.household.catalogV2.personPage(personId);
    return person && { ...person, movies: await this.cards(person.movies), shows: await this.cards(person.shows) };
  }

  async person(id: number) {
    const person = await this.catalog.person(id);
    return { ...person, movies: await this.cards(person.movies), shows: await this.cards(person.shows) };
  }

  async browse(type: TitleType, list: BrowseList) {
    return this.cards(await this.catalog.browse(type, list));
  }

  async search(query: string) {
    return this.cards(await this.catalog.search(query));
  }

  async movie(ref: TitleRef) {
    await this.assertAllowed(ref);
    const movie = await this.catalog.movie(this.userId, ref);
    return { ...movie, recommendations: await this.cards(movie.recommendations), related: await this.cards(movie.related) };
  }

  async show(ref: TitleRef) {
    await this.assertAllowed(ref);
    const show = await this.catalog.show(this.userId, ref);
    return { ...show, recommendations: await this.cards(show.recommendations), related: await this.cards(show.related) };
  }

  /** A title's page, a film's or a show's. */
  title(ref: TitleRef) {
    return ref.type === "movie" ? this.movie(ref) : this.show(ref);
  }

  /** A season of a show. */
  async titleSeason(ref: TitleRef, season: number) {
    if (ref.type !== "show") throw new HTTPException(404, { message: "Movies have no seasons" });
    await this.assertAllowed(ref);
    return this.catalog.season(this.userId, ref, season);
  }

  /** The library's copies of a title (instant). */
  async sources(target: TitleTarget) {
    await this.assertAllowed(targetRef(target));
    const [items, picked] = await Promise.all([this.catalog.sources(target), this.household.pickedSource(this.userId, target)]);
    return picked ? items.map((c) => (c.id === picked ? { ...c, picked: true } : c)) : items;
  }

  /** Releases from the scrapers (a few seconds), within the household's hourly allowance. */
  async discover(target: DiscoveryTarget, opts: { refresh?: boolean } = {}) {
    await this.assertAllowed(targetRef(target));
    await this.household.spendSearch();
    // Refresh asks the sources again rather than answering from the last search.
    if (opts.refresh) this.household.discovery.forgetTitle(target);
    return this.household.discovery.candidates(target);
  }

  async play(req: PlayRequest) {
    await this.assertAllowed(targetRef(req));
    return this.household.playback.play({ userId: this.userId }, { ...req, remembered: await this.remembered(req) });
  }

  async prepareDownload(req: Omit<PlayRequest, "startMs">) {
    await this.assertAllowed(targetRef(req));
    return this.household.playback.prepareDownload({ ...req, remembered: await this.remembered(req) });
  }

  /** The copy this person played before, for a play that names none. */
  private remembered(req: Pick<PlayRequest, "candidateId"> & TitleTarget) {
    return req.candidateId ? Promise.resolve(undefined) : this.household.rememberedPick(this.userId, req);
  }

  /**
   * Remembers the copy this person played of `target` (one in the library), so Play goes
   * back to it on every device; null forgets it (it stopped playing). A copy that isn't in
   * the library (a release, an add-on link) isn't remembered: once played, it is.
   */
  async setPick(target: TitleTarget, candidateId: string | null) {
    await this.assertAllowed(targetRef(target));
    if (candidateId === null) return this.household.setPick(this.userId, target, null);
    const candidate = (await this.catalog.sources(target)).find((c) => c.id === candidateId);
    if (candidate) await this.household.setPick(this.userId, target, candidate);
  }

  /** A fresh link for this person's TorBox play whose link expired; null when there's no such play. */
  async refreshPlayLink(sessionId: string): Promise<string | null> {
    const session = await this.household.plays.mine(this.userId, sessionId);
    if (!session) return null;
    await this.household.playback.refreshLink(session);
    return this.household.playback.handOff(session);
  }

  /**
   * A playback problem this person's app reports, for the household's admins: only about a
   * title they may watch, within an hourly allowance, and naming only files this household has.
   */
  async reportPlay(input: PlayReportInput, device: PlayReportDevice) {
    await this.assertAllowed(targetRef(input.target));
    await this.household.spendPlayReport(this.userId);
    const attempts = await Promise.all(input.attempts.map(async (a) =>
      a.fileId !== undefined && !(await this.household.library.get(a.fileId)) ? { ...a, fileId: undefined } : a));
    await this.household.playReports.record(this.userId, { ...input, attempts }, device);
  }

  /** Stops this person's play (someone else's, or one that's over, is left alone). */
  async stopPlay(sessionId: string) {
    if (await this.household.plays.mine(this.userId, sessionId)) await this.household.plays.stop(sessionId);
  }

  /** Keeps this person's play alive while they report progress. */
  async touchPlay(sessionId: string) {
    await this.household.plays.mine(this.userId, sessionId);
  }

  /** May this person have `ref` on their list? Taking it off always is. */
  async assertMayList(ref: TitleRef, on: boolean) {
    if (on) await this.assertAllowed(ref);
  }

  /** Thumbs down, up or love (null: no rating). Only for titles this person may see. */
  async rate(ref: TitleRef, rating: Rating | null) {
    if (rating) await this.assertAllowed(ref);
    await this.catalog.rate(this.userId, ref, rating);
  }

  /** What this person watched, newest first, a page at a time. */
  async history(opts: { before?: number; limit?: number } = {}) {
    const page = await this.catalog.history(this.userId, opts);
    return { ...page, items: await this.cards(page.items) };
  }

  /** This person's watching in numbers. */
  async stats() {
    const stats = await this.catalog.stats(this.userId);
    return { ...stats, topShows: await this.cards(stats.topShows) };
  }

  /** A fresh link for a library file (null: it's on this server's disk). */
  async fileLink(fileId: number) {
    await this.assertFile(fileId);
    return this.household.playback.fileLink(fileId);
  }

  /** The path of a library file on this server's disk, or null. */
  async localPath(fileId: number) {
    if (!(await this.fileAllowed(fileId))) return null;
    return this.household.playback.localPath(fileId);
  }

  /** Media info the app read from a file; false when there's no such file for this person. */
  async acceptProbe(fileId: number, info: MediaInfo) {
    if (!(await this.fileAllowed(fileId))) return false;
    return this.household.playback.acceptProbe(fileId, info);
  }

  private maxAge?: Promise<number | null>;

  /** Content limits: v2's are judged from the catalogue alone. */
  private get content() {
    return this.v2 ? this.household.contentV2 : this.household.content;
  }

  private limited(): Promise<boolean> {
    this.maxAge ??= this.content.maxAge(this.userId);
    return this.maxAge.then((age) => age !== null);
  }

  private async assertAllowed(ref: TitleRef) {
    if (await this.limited()) await this.content.assertAllowed(this.userId, ref);
  }

  private async cards<T extends { ref: string; type: TitleType }>(cards: T[]): Promise<T[]> {
    return (await this.limited()) ? this.content.filter(this.userId, cards) : cards;
  }

  /**
   * Drops titles above the limit, and shelves left empty. An add-on's own poster is shown
   * only without a limit: under one, every card shows the catalogue's, so what the profile
   * sees is the title the limit judged.
   */
  private async shelves(shelves: Shelf[]): Promise<Shelf[]> {
    const limited = await this.limited();
    const artwork = <T extends TitleCard>(c: T): T => {
      if (c.addonPosterUrl === undefined) return c;
      const { addonPosterUrl, ...card } = c;
      return { ...card, posterUrl: limited ? card.posterUrl : addonPosterUrl } as T;
    };
    if (!limited) return shelves.map((shelf) => ({ ...shelf, items: shelf.items.map(artwork) }));
    const filtered = await Promise.all(shelves.map(async (shelf) => ({ ...shelf, items: (await this.cards(shelf.items)).map(artwork) })));
    return filtered.filter((shelf) => shelf.items.length > 0);
  }

  /**
   * A file is as visible as its title. Under a limit, a file that isn't matched to a
   * title yet isn't visible at all.
   */
  private async fileAllowed(fileId: number): Promise<boolean> {
    if (!(await this.limited())) return true;
    const file = await this.household.library.get(fileId);
    if (!file?.mediaType || !file.titleId) return false;
    return this.content.allowed(this.userId, targetRef({ mediaType: file.mediaType, titleId: file.titleId }));
  }

  private async assertFile(fileId: number) {
    if (!(await this.fileAllowed(fileId))) throw new HTTPException(403, { message: "This title isn't available to this account." });
  }
}
