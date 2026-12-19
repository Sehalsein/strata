import { runtime } from "#runtime";
import { logger } from "../../log";
import { NoApiCache } from "../apiCache";
import { TmdbError, type PageInfo, type SearchInfo, type TmdbPage, type TmdbPerson, type TmdbPersonCredit, type TmdbSeason } from "../tmdb";
import { FastReader, type FastItem, type FastList, type FastTitle, type FastTitlePage, type GenreList, type GenreType } from "./fastReader";
import { assembleSeason, assembleTitle, CatalogueTmdb, type CatalogueReader, type CatalogueTitle, type TitleGlimpse } from "./reader";
import type { TmdbFound } from "./importer";
import type { BuiltRail } from "../rails";

const log = logger("catalogue");
const english = (language: string) => language === "en-US";

/**
 * The v2 API's catalogue client: the same answers as CatalogueTmdb, read with FastReader's
 * one-statement reads. What has to come from TMDB first (a title never opened, a list never
 * fetched) still goes through CatalogueReader, as it does for v1; what's old is sent as it is
 * while CatalogueReader refreshes it in the background. Lists, searches and cards carry what
 * the household's library has of each title, so a rail needs no read of its own for that.
 */
export class CatalogueTmdbV2 extends CatalogueTmdb {
  readonly fast: FastReader;

  constructor(
    reader: CatalogueReader,
    fast: FastReader,
    private readonly organizationId: string,
    getKey: () => string | undefined,
    getLanguage: () => string,
    fetchImpl?: typeof fetch,
  ) {
    // No api_cache: what v2 shows is the catalogue's, fetched into it when due, never cached beside it.
    super(reader, new NoApiCache(), getKey, getLanguage, fetchImpl);
    this.fast = fast;
  }

  /** When the catalogue can't answer, that's the answer: v1 asks TMDB through api_cache instead, v2 doesn't. */
  protected override instead<T>(err: unknown): Promise<T> {
    return Promise.reject(err);
  }

  /** A look-up by an IMDb or TVDB id: the catalogue's, else TMDB's own answer now (kept by the catalogue, not api_cache). */
  override async find(externalId: string, source: "imdb_id" | "tvdb_id"): Promise<TmdbFound> {
    if (!/^(tt\d{1,10}|\d{1,10})$/.test(externalId)) throw new TmdbError("That title isn't in the catalog.", 404);
    return this.reader.find(source === "imdb_id" ? "imdb" : "tvdb", externalId, this.language, () => this.fresh<TmdbFound>(`/find/${externalId}`, { external_source: source }));
  }

  /** A title that's old: refreshed in the background (its answer is sent as it is). */
  refreshTitle(id: string) {
    this.refresh(`title ${id}`, () => this.reader.ensureFetched(this, id));
  }

  /** Old: sent as it is, refreshed in the background by whoever takes its lease. */
  private refresh(what: string, work: () => Promise<unknown>) {
    runtime.background(work().then(() => undefined, (err) => log.debug(`Refreshing ${what} failed`, err)));
  }

  // MARK: - Titles

  override async title(id: string): Promise<CatalogueTitle> {
    const language = this.language;
    let found = await this.fast.title(id, language);
    if (!found) throw new TmdbError("That title isn't in the catalog.", 404);
    if (this.unfinished(found)) {
      await this.reader.ensureFetched(this, id, { whole: true });
      found = await this.fast.title(id, language);
      if (!found) throw new TmdbError("That title isn't in the catalog.", 404);
    } else if (found.freshness === "stale") {
      this.refresh(`title ${id}`, () => this.reader.ensureFetched(this, id));
    }
    return this.built(id, found);
  }

  /**
   * A title and the rest of its page for a person (FastReader.titleWithPage), in one
   * statement; a title not fetched yet (`unfinished`) is fetched first, and one that's old is refreshed behind.
   */
  async titleWithPage(id: string, userId: string): Promise<{ title: CatalogueTitle; page: FastTitlePage }> {
    const language = this.language;
    let found = await this.fast.titleWithPage(id, language, userId, this.organizationId);
    if (!found) throw new TmdbError("That title isn't in the catalog.", 404);
    if (this.unfinished(found.title)) {
      await this.reader.ensureFetched(this, id, { whole: true });
      found = await this.fast.titleWithPage(id, language, userId, this.organizationId);
      if (!found) throw new TmdbError("That title isn't in the catalog.", 404);
    } else if (found.title.freshness === "stale") {
      this.refresh(`title ${id}`, () => this.reader.ensureFetched(this, id));
    }
    return { title: await this.built(id, found.title), page: found.page };
  }

  /**
   * Is it to be fetched before it's shown? Never fetched, or an anime with only AniList's or
   * Kitsu's details so far, which would open without its cast and with seasons missing.
   */
  private unfinished(found: FastTitle): boolean {
    return found.freshness === "stub" || (found.partial && this.configured);
  }

  /** A title read (`fast.title`) in TMDB's shape, with its catalogue id. */
  private async built(id: string, found: FastTitle): Promise<CatalogueTitle> {
    const language = this.language;
    const { rows, tmdbId } = found;
    this.reader.importer.detailsRead(id, rows.t.detailsAt);
    const seasonNames = rows.t.kind === "show" && !english(language) ? await this.reader.seasonNames(tmdbId ? this : undefined, id, tmdbId, language) : new Map();
    const built = { ...assembleTitle({ ...rows, seasonNames }, tmdbId, language), strata_id: id } as CatalogueTitle;
    return this.localGenres(built.media_type === "movie" ? "movie" : "tv", built);
  }

  /** As CatalogueReader's, in one statement for all of them (two when some were never fetched). */
  override async glimpses(ids: string[]): Promise<Map<string, TitleGlimpse>> {
    return (await this.glimpsesFetching(ids)).glimpses;
  }

  /** `glimpses`, and which of the titles were never fetched before and were just now. */
  async glimpsesFetching(ids: string[]): Promise<{ glimpses: Map<string, TitleGlimpse>; fetched: Set<string> }> {
    const language = this.language;
    const found = await this.fast.glimpses(ids, language);
    const stubs = [...found].filter(([, g]) => g.freshness === "stub").map(([id]) => id);
    for (const [id, g] of found) if (g.freshness === "stale") this.refresh(`title ${id}`, () => this.reader.ensureFetched(this, id));
    if (stubs.length) {
      await Promise.all(stubs.map((id) => this.reader.ensureFetched(this, id).catch(() => false)));
      for (const [id, g] of await this.fast.glimpses(stubs, language)) found.set(id, g);
    }
    return {
      glimpses: new Map([...found].map(([id, { kind, backdropPath, logoPath, lastEpisode }]) => [id, { kind, backdropPath, logoPath, lastEpisode }])),
      fetched: new Set(stubs),
    };
  }

  // MARK: - A person's rails

  /** Continue Watching's rows, with their titles as items and their episodes (FastReader's). */
  continueWatching(userId: string) {
    return this.fast.continueWatching(userId, this.language, this.organizationId);
  }

  /** Up Next's rows, the episode after each, and the shows as items (FastReader's). */
  upNext(userId: string) {
    return this.fast.upNext(userId, this.language, this.organizationId);
  }

  /** Rails the buildRails job kept: these, and a person's own (FastReader's `rails`). */
  rails(keys: string[], owner?: string) {
    return this.fast.rails(keys, this.language, this.organizationId, owner);
  }

  /** Keeps rails a page had put together (FastReader's): a person's with `userId`, else everyone's. */
  keepRails(built: BuiltRail[], userId?: string) {
    return userId ? this.fast.keepUserRails(userId, built) : this.fast.keepRails(built);
  }

  /**
   * A person by their catalogue id, with their credits, in one statement; undefined for one
   * the catalogue hasn't got. One known only from a credit (or in another language) is
   * fetched by the catalogue first, through their TMDB link; one that's old is refreshed
   * behind the answer.
   */
  async personById(personId: string): Promise<TmdbPerson | undefined> {
    let found = await this.fast.person(personId, this.language, this.organizationId);
    if (!found) return undefined;
    const tmdbId = found.tmdbId;
    if (tmdbId && !english(this.language)) return this.reader.person(this, tmdbId, this.language);
    if (tmdbId && !found.person.detailsAt) {
      await this.reader.person(this, tmdbId, this.language);
      found = (await this.fast.person(personId, this.language, this.organizationId)) ?? found;
    } else if (tmdbId && (found.person.refreshAfter ?? 0) <= Date.now()) this.refresh(`person ${personId}`, () => this.reader.person(this, tmdbId, this.language));
    const id = tmdbId ?? 0;
    const p = found!.person;
    const credit = (role: "cast" | "crew"): TmdbPersonCredit[] =>
      found!.credits.filter((c) => c.role === role).map((c) => ({ ...c.item, media_type: c.item.media_type, character: c.character ?? undefined, job: c.job ?? undefined }) as TmdbPersonCredit);
    return {
      id,
      name: p.name,
      biography: p.biography || "",
      birthday: p.birthday,
      deathday: p.deathday,
      place_of_birth: p.placeOfBirth,
      profile_path: p.profilePath,
      known_for_department: p.knownForDepartment ?? undefined,
      combined_credits: { cast: credit("cast"), crew: credit("crew") },
    };
  }

  /**
   * Titles by catalogue id, in one statement (FastReader.titles); one never fetched is
   * fetched first, one that's old refreshed behind. Ones the catalogue hasn't got are left out.
   */
  async titles(ids: string[]): Promise<Map<string, CatalogueTitle>> {
    const found = await this.fast.titles(ids, this.language);
    const out = new Map<string, CatalogueTitle>();
    await Promise.all(
      [...found].map(async ([id, f]) => {
        if (f.freshness === "stub") return this.title(id).then((t) => void out.set(id, t), () => undefined);
        if (f.freshness === "stale") this.refresh(`title ${id}`, () => this.reader.ensureFetched(this, id));
        out.set(id, await this.built(id, f));
      }),
    );
    return out;
  }

  /** The shows a person follows, for the calendar, in one statement (FastReader.calendarShows); English only. */
  calendarShows(userId: string, since: number, from: string, to: string) {
    return english(this.language) ? this.fast.calendarShows(userId, this.organizationId, this.language, since, from, to) : null;
  }

  /** Kitsu's age ratings and genre slugs of titles (FastReader.contentFacts). */
  contentFacts(ids: string[]) {
    return this.fast.contentFacts(ids);
  }

  /** A season's IMDb rating per episode (FastReader.seasonScores). */
  seasonScores(titleId: string, seasonNumber: number) {
    return this.fast.seasonScores(titleId, seasonNumber);
  }

  /** The genres a type's pages offer, by catalogue id (FastReader.genreList); TMDB's list fetched into the catalogue the first time it's asked for. */
  async genreList(type: GenreType) {
    if (type !== "anime") await this.reader.fillGenres(this, type === "show" ? "tv" : "movie", this.language);
    return this.fast.genreList(type, this.language);
  }

  /** A genre's titles from the catalogue (FastReader.genreTitles). */
  genreTitles(type: GenreType, genreId: string, limit: number, only?: GenreList) {
    return this.fast.genreTitles(type, genreId, this.language, this.organizationId, limit, only);
  }

  /** Titles as list items with their genres' names (FastReader.itemsWithGenres). */
  itemsWithGenres(ids: string[]) {
    return this.fast.itemsWithGenres(ids, this.language, this.organizationId);
  }

  /** A title page's own reads, in one statement (FastReader.titlePage). */
  titlePage(titleId: string, userId: string, others: string[]) {
    return this.fast.titlePage(titleId, userId, this.organizationId, others, this.language);
  }

  /** My List's titles as items, newest first. */
  watchlistItems(userId: string) {
    return this.fast.watchlist(userId, this.language, this.organizationId);
  }

  override async seasonOf(id: string, season: number): Promise<TmdbSeason> {
    const language = this.language;
    // Another language's names, a season TMDB's episodes of aren't here yet: CatalogueReader fetches them.
    if (!english(language)) return super.seasonOf(id, season);
    const found = await this.fast.season(id, season);
    if (!found || (found.showTmdbId && !found.fetched)) return super.seasonOf(id, season);
    if (found.showTmdbId && !found.fresh) {
      const showTmdbId = found.showTmdbId;
      this.refresh(`show ${showTmdbId} season ${season}`, () => this.reader.season(this, showTmdbId, season, language));
    }
    this.reader.importer.detailsRead(id, found.rows.season.detailsAt);
    return assembleSeason({ ...found.rows, local: undefined, names: new Map() });
  }

  /** Titles as list items, with what the household's library has of each. */
  override items(ids: string[]): Promise<Map<string, FastItem & { strata_id: string; media_type: "movie" | "tv" }>> {
    return this.fast.items(ids, this.language, this.organizationId);
  }

  // MARK: - Lists and searches

  /** Lists being read now: two rails built on one chart (Trending Shows and Trending Anime) share the read. Nothing kept after. */
  private readonly readingLists = new Map<string, Promise<TmdbPage>>();

  protected override page(info: PageInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    const key = `${path}?${new URLSearchParams(Object.entries(params).sort())}#${this.language}`;
    let read = this.readingLists.get(key);
    if (!read) {
      read = this.readList(key, info, path, params, ttl);
      this.readingLists.set(key, read);
      const done = () => this.readingLists.delete(key);
      read.then(done, done);
    }
    return read;
  }

  /**
   * A kept list, read together with every other list asked for in the same moment: Home's
   * rails ask for theirs at once, and get them in one statement. Nothing is kept after.
   */
  private waitingLists: { key: string; language: string; resolve: (list: FastList | undefined) => void; reject: (err: unknown) => void }[] = [];
  private listOf(key: string, language: string): Promise<FastList | undefined> {
    return new Promise((resolve, reject) => {
      if (!this.waitingLists.length) setTimeout(() => void this.readWaitingLists(), 0);
      this.waitingLists.push({ key, language, resolve, reject });
    });
  }

  private async readWaitingLists() {
    const waiting = this.waitingLists;
    this.waitingLists = [];
    for (const language of new Set(waiting.map((w) => w.language))) {
      const asked = waiting.filter((w) => w.language === language);
      try {
        const lists = await this.fast.lists(
          asked.map((w) => w.key),
          language,
          this.organizationId,
        );
        for (const w of asked) w.resolve(lists.get(w.key));
      } catch (err) {
        for (const w of asked) w.reject(err);
      }
    }
  }

  private async readList(key: string, info: PageInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    const language = this.language;
    const page = Number(params.page ?? 1);
    try {
      const keep = () => this.reader.keptList(key, info, ttl, language, () => this.fresh<TmdbPage>(path, params));
      let kept = await this.listOf(key, language);
      if (!kept) {
        await keep();
        kept = await this.listOf(key, language);
        if (!kept) throw new TmdbError("That list couldn't be kept.", 502);
      } else if (!kept.fresh) {
        this.refresh(`list ${key}`, keep);
      }
      return pageOf(kept.items, page);
    } catch (err) {
      log.debug(`The fast read of list ${path} failed: the catalogue's own`, err);
      return super.page(info, path, params, ttl);
    }
  }

  protected override async searchPage(info: SearchInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    const language = this.language;
    const search = { kind: info.kind, query: info.query, year: info.year ?? 0 };
    try {
      const keep = () => this.reader.keptSearch(info, ttl, language, () => this.fresh<TmdbPage>(path, params));
      let kept = await this.fast.search(search, language, this.organizationId);
      if (!kept) {
        await keep();
        kept = await this.fast.search(search, language, this.organizationId);
        if (!kept) throw new TmdbError("That search couldn't be kept.", 502);
      } else if (kept.fetchedAt + ttl <= Date.now()) {
        this.refresh(`search ${info.query}`, keep);
      }
      return pageOf(kept.items, 1);
    } catch (err) {
      log.debug(`The fast read of search ${path} failed: the catalogue's own`, err);
      return super.searchPage(info, path, params, ttl);
    }
  }
}

/** As CatalogueReader's `pageOf`: TMDB's pages are 20 long, so a full one may have another after it. */
function pageOf(results: FastItem[], page: number): TmdbPage {
  return { page, results, total_pages: results.length >= 20 ? page + 1 : page, total_results: results.length };
}
