import { and, asc, eq, getTableColumns, inArray, isNotNull, isNull, like, lt, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { rowsOf, type Db } from "../../db";
import { SharedWork } from "../../inFlight";
import {
  artworkPicks,
  certifications,
  collections,
  credits,
  episodes,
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
  searches,
  searchResults,
  seasons,
  seasonTranslations,
  titleGenres,
  titleLinks,
  titleReleases,
  titles,
  titleTranslations,
  videos,
  type TitleKind,
} from "../../db/schema";
import type { FetchOnce } from "../../fetchOnce";
import { logger } from "../../log";
import type { ApiCache } from "../apiCache";
import { Tmdb, TmdbError, type PageInfo, type SearchInfo, type TmdbListItem, type TmdbMovie, type TmdbPage, type TmdbPerson, type TmdbPersonCredit, type TmdbEpisode, type TmdbSeason, type TmdbShow } from "../tmdb";
import { bestFit, SLOT_RULES, type Slot } from "./artwork";
import type { CatalogueImporter, TmdbFound } from "./importer";
import { seasonName } from "./numbering";
import { awaitsTmdb, FETCHED_LINKS, ownGenres } from "./sources";

const log = logger("catalogue");
const DAY = 86_400_000;
/** How long what the catalogue keeps of another language (seasons' names, a person's page), and the genre lists, go before they're fetched again. */
const LANGUAGE_TTL = 30 * DAY;
/** How long before pages try again to fetch a genre list that couldn't be had. */
const GENRES_RETRY_MS = 10 * 60_000;
const english = (language: string) => language === "en-US";
/** The catalogue's own pictures, as the TMDB-shaped answers carry them (catalog/tmdb.ts `imageUrl` sizes them). */
const served = (imageId: string) => `/api/images/${imageId}`;
const providerOf = (kind: TitleKind) => (kind === "movie" ? "tmdb_movie" : "tmdb_show");

export type Translation = { title: string | null; overview: string | null; tagline: string | null };
export type ListItem = TmdbListItem & { media_type: "movie" | "tv"; strata_id: string; adult?: boolean };
/** Joins what `column` links to `id`'s link on TMDB (`source`): its TMDB id, for TMDB's shapes. */
const tmdbLink = (column: AnyPgColumn, id: AnyPgColumn, source: string) => and(eq(column, id), eq(titleLinks.source, source));

/** A title by its catalogue id, in TMDB's shape. */
export type CatalogueTitle = ((TmdbMovie & { media_type: "movie" }) | (TmdbShow & { media_type: "tv" })) & { strata_id: string; adult?: boolean };

/**
 * The catalogue's tables, read back in TMDB's shapes, and filled from TMDB the first time
 * something is asked for: a title (with its seasons listed), a season's episodes, a page
 * of a list, a search. Every request after that is the database's: one household's
 * fetch, with its own key, is there for all of them. Old enough, it's still what's sent
 * while one request fetches it again in the background (`FetchOnce`, which also makes
 * many asking at once one fetch).
 *
 * What the backoffice changed is what's read: its fields, its seasons and episodes, and
 * the picture picked (or the best fit, see artwork.ts) for each place.
 */
/** See `CatalogueReader.glimpses`. Paths are as in TMDB's shapes: the catalogue's own pictures, or TMDB's. */
export interface TitleGlimpse {
  kind: TitleKind;
  backdropPath: string | null;
  logoPath: string | null;
  lastEpisode: (TmdbEpisode & { strata_id: string; air_date?: string }) | null;
}

export class CatalogueReader {
  /** TMDB ids TMDB doesn't have (a stale anime mapping, say), not asked about again for a day. */
  private misses = new Map<string, number>();

  constructor(
    private readonly db: Db,
    readonly importer: CatalogueImporter,
    private readonly once: FetchOnce,
  ) {}

  // MARK: - Titles

  async movie(tmdb: Tmdb, tmdbId: number, language: string): Promise<TmdbMovie & Partial<ListItem>> {
    const id = await this.idFor(tmdb, "movie", tmdbId);
    return (await this.build(id, tmdbId, language, tmdb)) as TmdbMovie & Partial<ListItem>;
  }

  async show(tmdb: Tmdb, tmdbId: number, language: string): Promise<TmdbShow & Partial<ListItem>> {
    const id = await this.idFor(tmdb, "show", tmdbId);
    return (await this.build(id, tmdbId, language, tmdb)) as TmdbShow & Partial<ListItem>;
  }

  /**
   * A title by its catalogue id, in TMDB's shape (`id` is TMDB's, 0 for a title TMDB hasn't
   * got), with the catalogue's id as `strata_id`. Its details are fetched from the sites
   * it's linked to the first time it's opened (a stub from a list, say), and again once
   * one of them is due: what's here is sent meanwhile.
   */
  async byId(tmdb: Tmdb | undefined, titleId: string, language: string): Promise<CatalogueTitle> {
    await this.ensureFetched(tmdb, titleId);
    const tmdbId = await this.tmdbIdOf(titleId);
    return { ...(await this.build(titleId, tmdbId ?? 0, language, tmdbId ? tmdb : undefined)), strata_id: titleId } as CatalogueTitle;
  }

  /**
   * @internal Also CatalogueTmdbV2's: with `whole`, a title TMDB hasn't been asked about yet
   * (`awaitsTmdb`) is fetched first too, not only one no site has been.
   */
  ensureFetched(tmdb: Tmdb | undefined, titleId: string, { whole = false } = {}): Promise<boolean> {
    return this.once.get(`title:${titleId}`, {
      read: async () => {
        const [row] = await this.db.select({ refreshAfter: titles.refreshAfter }).from(titles).where(eq(titles.id, titleId));
        if (!row) throw new TmdbError("That title isn't in the catalog.", 404);
        const links = (await this.db.select({ source: titleLinks.source, fetchedAt: titleLinks.fetchedAt, refreshAfter: titleLinks.refreshAfter }).from(titleLinks).where(eq(titleLinks.titleId, titleId))).filter(
          (l) => FETCHED_LINKS[l.source],
        );
        // Made by hand, nothing to fetch it from.
        if (!links.length) return { value: true, fresh: true };
        // A stub: its details are fetched before it's shown.
        if (links.every((l) => l.fetchedAt === null)) return undefined;
        if (whole && tmdb?.configured && links.some(awaitsTmdb)) return undefined;
        return { value: true, fresh: (row.refreshAfter ?? 0) > Date.now() };
      },
      fetch: async () => {
        const { fetched, failed } = await this.importer.refresh(titleId, tmdb);
        if (!fetched.length && failed.length) {
          const [any] = await this.db.select({ at: titleLinks.fetchedAt }).from(titleLinks).where(and(eq(titleLinks.titleId, titleId), isNotNull(titleLinks.fetchedAt)));
          // Never fetched, and none of its sites answered: nothing to show but a stub's name.
          if (!any) throw new TmdbError(failed[0]!.message, 503);
        }
        return true;
      },
    });
  }

  /**
   * The little of their details that cards in a rail show (a hero's logo and backdrop, the
   * episode a show aired last), for many titles in a few statements, where `byId` for each
   * would read every title's whole page. Titles never fetched (stubs from a list) are
   * fetched first, and ones that are due are refreshed in the background, as `byId` does.
   * A title the catalogue hasn't got is left out.
   */
  async glimpses(tmdb: Tmdb | undefined, ids: string[], language: string): Promise<Map<string, TitleGlimpse>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    await this.ensureFetchedAll(tmdb, unique);
    const [rows, art] = await Promise.all([
      this.db.select({ id: titles.id, kind: titles.kind, backdropPath: titles.backdropPath, lastEpisodeId: titles.lastEpisodeId }).from(titles).where(inArray(titles.id, unique)),
      this.artwork(unique, ["cover_landscape", "logo"], language),
    ]);
    const aired = await this.episodesById(rows.flatMap((r) => (r.kind === "show" && r.lastEpisodeId ? [r.lastEpisodeId] : [])), language);
    return new Map(
      rows.map((r) => {
        const pics = art.get(r.id) ?? {};
        return [
          r.id,
          {
            kind: r.kind,
            backdropPath: pics.cover_landscape ? served(pics.cover_landscape) : r.backdropPath,
            logoPath: pics.logo ? served(pics.logo) : null,
            lastEpisode: r.lastEpisodeId ? (aired.get(r.lastEpisodeId) ?? null) : null,
          },
        ];
      }),
    );
  }

  /** `ensureFetched` for many titles: one look at all of them, then only those that need it go through it. */
  private async ensureFetchedAll(tmdb: Tmdb | undefined, ids: string[]) {
    const [rows, links] = await Promise.all([
      this.db.select({ id: titles.id, refreshAfter: titles.refreshAfter }).from(titles).where(inArray(titles.id, ids)),
      this.db
        .select({ titleId: titleLinks.titleId, fetchedAt: titleLinks.fetchedAt })
        .from(titleLinks)
        .where(and(inArray(titleLinks.titleId, ids), inArray(titleLinks.source, Object.keys(FETCHED_LINKS)))),
    ]);
    const now = Date.now();
    const due = rows.filter((row) => {
      const own = links.filter((l) => l.titleId === row.id);
      // Made by hand: nothing to fetch. Otherwise a stub, or due again.
      return own.length > 0 && (own.every((l) => l.fetchedAt === null) || (row.refreshAfter ?? 0) <= now);
    });
    await Promise.all(due.map((row) => this.ensureFetched(tmdb, row.id).catch(() => false)));
  }

  /** A catalogue title's TMDB id, if it's linked to TMDB. */
  private async tmdbIdOf(titleId: string): Promise<number | null> {
    const [row] = await this.db
      .select({ sourceId: titleLinks.sourceId })
      .from(titleLinks)
      .innerJoin(titles, eq(titles.id, titleLinks.titleId))
      .where(and(eq(titleLinks.titleId, titleId), or(and(eq(titles.kind, "movie"), eq(titleLinks.source, "tmdb_movie")), and(eq(titles.kind, "show"), eq(titleLinks.source, "tmdb_show")))));
    return row ? Number(row.sourceId) : null;
  }

  /**
   * The catalogue's id for a TMDB title, imported first if it isn't here, or TMDB's
   * details of it haven't been fetched (a stub, or one linked to TMDB in the backoffice).
   * Once they have, it's fresh until one of the sites it's linked to is due: then what's
   * here is sent while they're all fetched again in the background.
   */
  idFor(tmdb: Tmdb, kind: TitleKind, tmdbId: number): Promise<string> {
    const key = `${providerOf(kind)}:${tmdbId}`;
    const look = async () => {
      const [row] = await this.db
        .select({ id: titles.id, fetchedAt: titleLinks.fetchedAt, refreshAfter: titles.refreshAfter })
        .from(titleLinks)
        .innerJoin(titles, eq(titles.id, titleLinks.titleId))
        .where(and(eq(titleLinks.source, providerOf(kind)), eq(titleLinks.sourceId, String(tmdbId))));
      return row;
    };
    return this.once.get(`title:${key}`, {
      read: async () => {
        const row = await look();
        if (!row || row.fetchedAt === null) return undefined;
        return { value: row.id, fresh: (row.refreshAfter ?? 0) > Date.now() };
      },
      fetch: async () => {
        const row = await look();
        if (!row || row.fetchedAt === null) return this.remembering(key, () => this.importer.fromTmdb(tmdb, kind, tmdbId, { seasons: "none" }));
        await this.importer.refresh(row.id, tmdb);
        return row.id;
      },
    });
  }

  /** Runs a fetch from TMDB, unless TMDB said lately it hasn't got `key`; a "not found" is remembered. */
  private async remembering<T>(key: string, run: () => Promise<T>): Promise<T> {
    const until = this.misses.get(key);
    if (until && until > Date.now()) throw new TmdbError("That title isn't in the catalog.", 404);
    try {
      return await run();
    } catch (err) {
      if (err instanceof TmdbError && err.status === 404) {
        if (this.misses.size > 5_000) this.misses.clear();
        this.misses.set(key, Date.now() + DAY);
      }
      throw err;
    }
  }

  /**
   * A film or show in TMDB's shape, as the catalogue has it now. With `tmdb`, a show's
   * season names in another language are fetched first if they aren't kept yet.
   */
  private async build(titleId: string, tmdbId: number, language: string, tmdb?: Tmdb): Promise<TmdbMovie | TmdbShow> {
    const [t] = await this.db.select().from(titles).where(eq(titles.id, titleId));
    if (!t) throw new TmdbError("That title isn't in the catalog.", 404);
    const [links, genreRows, creditRows, clips, releases, ratings, recommended, collection, local, art] = await Promise.all([
      this.db.select({ source: titleLinks.source, sourceId: titleLinks.sourceId }).from(titleLinks).where(eq(titleLinks.titleId, titleId)),
      this.db
        .select({ id: titleLinks.sourceId, name: genres.name })
        .from(titleGenres)
        .innerJoin(genres, eq(genres.id, titleGenres.genreId))
        .leftJoin(titleLinks, tmdbLink(titleLinks.genreId, genres.id, "tmdb_genre"))
        .where(and(eq(titleGenres.titleId, titleId), ownGenres)),
      this.db
        .select({ role: credits.role, ord: credits.ord, character: credits.character, job: credits.job, department: credits.department, personId: people.id, tmdbId: titleLinks.sourceId, name: people.name, profilePath: people.profilePath })
        .from(credits)
        .innerJoin(people, eq(people.id, credits.personId))
        .leftJoin(titleLinks, tmdbLink(titleLinks.personId, people.id, "tmdb_person"))
        .where(eq(credits.titleId, titleId))
        .orderBy(asc(credits.role), asc(credits.ord)),
      this.db.select().from(videos).where(eq(videos.titleId, titleId)).orderBy(asc(videos.ord)),
      t.kind === "movie" ? this.db.select().from(titleReleases).where(eq(titleReleases.titleId, titleId)) : Promise.resolve([]),
      this.db.select({ country: certifications.country, rating: certifications.rating }).from(certifications).where(and(eq(certifications.titleId, titleId), isNull(certifications.seasonId))),
      this.db.select({ id: recommendations.recommendedId }).from(recommendations).where(eq(recommendations.titleId, titleId)).orderBy(asc(recommendations.position)),
      t.collectionId
        ? this.db
            .select({ id: collections.id, tmdbId: titleLinks.sourceId, name: collections.name, posterPath: collections.posterPath })
            .from(collections)
            .leftJoin(titleLinks, tmdbLink(titleLinks.collectionId, collections.id, "tmdb_collection"))
            .where(eq(collections.id, t.collectionId))
        : Promise.resolve([]),
      this.translations([titleId], language),
      this.artwork([titleId], ["poster", "cover_landscape", "logo"], language),
    ]);
    const recs = await this.items(recommended.map((r) => r.id), language);
    const [seasonRows, airing, seasonNames] =
      t.kind === "movie"
        ? [[], new Map(), new Map()]
        : await Promise.all([
            this.db.select().from(seasons).where(eq(seasons.titleId, titleId)).orderBy(asc(seasons.seasonNumber)),
            this.episodesById([t.lastEpisodeId, t.nextEpisodeId].filter((id): id is string => !!id), language),
            this.seasonNames(tmdb, titleId, tmdbId, language),
          ]);
    return assembleTitle({ t, links, genreRows, creditRows, clips, releases, ratings, recommended, collection, tr: local.get(titleId), pics: art.get(titleId) ?? {}, recs, seasonRows, airing, seasonNames }, tmdbId, language);
  }

  /** Episodes by catalogue id, with their place in the show, in `language` where it's kept. */
  async episodesById(ids: string[], language: string) {
    if (!ids.length) return new Map<string, TmdbEpisode & { strata_id: string; air_date?: string }>();
    const [rows, local] = await Promise.all([
      this.db
        .select({ id: episodes.id, tmdbId: titleLinks.sourceId, seasonNumber: seasons.seasonNumber, episodeNumber: episodes.episodeNumber, name: episodes.name, airDate: episodes.airDate, stillPath: episodes.stillPath, runtimeMin: episodes.runtimeMin })
        .from(episodes)
        .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
        .leftJoin(titleLinks, tmdbLink(titleLinks.episodeId, episodes.id, "tmdb_episode"))
        .where(inArray(episodes.id, ids)),
      this.episodeNames(ids, language),
    ]);
    return new Map<string, TmdbEpisode & { strata_id: string; air_date?: string }>(
      rows.map((e) => [
        e.id,
        {
          id: Number(e.tmdbId ?? 0),
          strata_id: e.id,
          season_number: e.seasonNumber,
          episode_number: e.episodeNumber,
          name: local.get(e.id)?.name || e.name || `Episode ${e.episodeNumber}`,
          air_date: e.airDate ?? undefined,
          still_path: e.stillPath,
          runtime: e.runtimeMin,
        },
      ]),
    );
  }

  // MARK: - Other languages

  /**
   * A show's seasons' names in `language` (not the catalogue's en-US). With `tmdb`, the
   * show's own answer in that language is fetched the first time, and again once it has a
   * season with none or a month has gone by.
   */
  /** @internal Also FastReader's. */
  async seasonNames(tmdb: Tmdb | undefined, titleId: string, showTmdbId: number, language: string): Promise<Map<string, { name: string | null; overview: string | null }>> {
    if (english(language)) return new Map();
    const read = () =>
      this.db
        .select({ seasonId: seasons.id, name: seasonTranslations.name, overview: seasonTranslations.overview, fetchedAt: seasonTranslations.fetchedAt })
        .from(seasons)
        .leftJoin(seasonTranslations, and(eq(seasonTranslations.seasonId, seasons.id), eq(seasonTranslations.language, language)))
        .where(eq(seasons.titleId, titleId));
    if (tmdb && showTmdbId > 0) {
      await this.once
        .get(`show-language:${titleId}:${language}`, {
          read: async () => {
            const rows = await read();
            if (!rows.length) return { value: true, fresh: true };
            if (!rows.some((r) => r.fetchedAt !== null)) return undefined;
            return { value: true, fresh: rows.every((r) => r.fetchedAt !== null && r.fetchedAt > Date.now() - LANGUAGE_TTL) };
          },
          fetch: async () => {
            await this.importer.showInLanguage(tmdb, titleId, showTmdbId, language);
            return true;
          },
        })
        .catch((err) => log.debug(`No ${language} season names for show ${showTmdbId}: ${err instanceof Error ? err.message : err}`));
    }
    return new Map((await read()).filter((r) => r.fetchedAt !== null).map((r) => [r.seasonId, { name: r.name, overview: r.overview }]));
  }

  /** Episodes' names and overviews in `language`, where they're kept. */
  private async episodeNames(ids: string[], language: string): Promise<Map<string, { name: string | null; overview: string | null }>> {
    if (!ids.length || english(language)) return new Map();
    const rows = await this.db.select().from(episodeTranslations).where(and(inArray(episodeTranslations.episodeId, ids), eq(episodeTranslations.language, language)));
    return new Map(rows.map((r) => [r.episodeId, { name: r.name, overview: r.overview }]));
  }

  /** A season's episodes in `language`, fetched the first time it's opened in it (and again with the season). */
  private async seasonInLanguage(tmdb: Tmdb, season: typeof seasons.$inferSelect, showTmdbId: number, language: string) {
    await this.once
      .get(`season-language:${season.id}:${language}`, {
        read: async () => {
          const [row] = await this.db
            .select({ episodesAt: seasonTranslations.episodesAt })
            .from(seasonTranslations)
            .where(and(eq(seasonTranslations.seasonId, season.id), eq(seasonTranslations.language, language)));
          if (!row?.episodesAt) return undefined;
          return { value: true, fresh: row.episodesAt >= (season.detailsAt ?? 0) && (season.refreshAfter ?? 0) > Date.now() };
        },
        fetch: async () => {
          await this.importer.seasonInLanguage(tmdb, season.id, showTmdbId, season.seasonNumber, language);
          return true;
        },
      })
      .catch((err) => log.debug(`No ${language} episode names for show ${showTmdbId} season ${season.seasonNumber}: ${err instanceof Error ? err.message : err}`));
  }

  // MARK: - Genres, people, look-ups

  /**
   * Makes sure the catalogue has TMDB's genre list for films or shows, named in `language`:
   * fetched (two small calls) the first time a page asks in that language, then only read
   * (TMDB's lists hardly change). Checked once a process; one that couldn't be had (no key,
   * TMDB down) is tried again by pages after a while.
   */
  async fillGenres(tmdb: Tmdb, type: "movie" | "tv", language: string): Promise<void> {
    const key = `${type}:${language}`;
    if (this.genresKept.has(key) || Date.now() - (this.genresFailedAt.get(key) ?? 0) < GENRES_RETRY_MS) return;
    await this.genreFills.get(key, async () => {
      if (!(await this.hasGenres(type, language))) {
        try {
          await this.importer.genresIn(tmdb, type, language);
        } catch (err) {
          this.genresFailedAt.set(key, Date.now());
          log.warn(`Genres (${type}, ${language}) couldn't be had`, err instanceof Error ? err.message : err);
          return;
        }
      }
      this.genresKept.add(key);
    });
  }
  private readonly genresKept = new Set<string>();
  private readonly genresFailedAt = new Map<string, number>();
  private readonly genreFills = new SharedWork<string, void>();

  /**
   * Whether the catalogue has a type's genre list, each named in `language` (English is the
   * list's own). A genre on both lists may have its name from the other one's fetch.
   */
  private async hasGenres(type: "movie" | "tv", language: string): Promise<boolean> {
    const listed = type === "movie" ? sql`g.movie_list` : sql`g.show_list`;
    const unnamed = english(language) ? sql`false` : sql`NOT EXISTS (SELECT 1 FROM genre_translations gt WHERE gt.genre_id = g.id AND gt.language = ${language})`;
    const result = await this.db.execute(sql`
      SELECT EXISTS (SELECT 1 FROM genres g WHERE ${listed}) AND NOT EXISTS (SELECT 1 FROM genres g WHERE ${listed} AND ${unnamed}) AS kept`);
    return rowsOf<{ kept: boolean }>(result)[0]?.kept === true;
  }

  /** TMDB's genres for films or shows, named in `language`, as the catalogue has them (fillGenres fetches the lists). */
  async genres(type: "movie" | "tv", language: string): Promise<{ genres: { id: number; name: string }[] }> {
    const rows = await this.db
      .select({ id: titleLinks.sourceId, name: genres.name, local: genreTranslations.name })
      .from(genres)
      .innerJoin(titleLinks, tmdbLink(titleLinks.genreId, genres.id, "tmdb_genre"))
      .leftJoin(genreTranslations, and(eq(genreTranslations.genreId, genres.id), eq(genreTranslations.language, language)))
      .where(type === "movie" ? eq(genres.movieList, true) : eq(genres.showList, true));
    const order = collator(language);
    return { genres: rows.map((r) => ({ id: Number(r.id), name: r.local || r.name })).sort((a, b) => order.compare(a.name, b.name)) };
  }

  /**
   * A person and what they're credited in, as TMDB's person answer has it: brought in the
   * first time their page is opened (their credits' titles as stubs), again after a month.
   * In another language, their biography and credits' names in it are fetched once too.
   */
  async person(tmdb: Tmdb, personTmdbId: number, language: string): Promise<TmdbPerson> {
    const key = `person:${personTmdbId}`;
    const personId = await this.once.get(key, {
      read: async () => {
        const [row] = await this.db
          .select({ id: people.id, detailsAt: people.detailsAt, refreshAfter: people.refreshAfter })
          .from(people)
          .innerJoin(titleLinks, tmdbLink(titleLinks.personId, people.id, "tmdb_person"))
          .where(eq(titleLinks.sourceId, String(personTmdbId)));
        return row?.detailsAt ? { value: row.id, fresh: (row.refreshAfter ?? 0) > Date.now() } : undefined;
      },
      fetch: () => this.remembering(key, () => this.importer.fromTmdbPerson(tmdb, personTmdbId)),
    });
    if (!english(language)) {
      await this.once
        .get(`person-language:${personId}:${language}`, {
          read: async () => {
            const [row] = await this.db
              .select({ fetchedAt: personTranslations.fetchedAt })
              .from(personTranslations)
              .where(and(eq(personTranslations.personId, personId), eq(personTranslations.language, language)));
            return row?.fetchedAt ? { value: true, fresh: row.fetchedAt > Date.now() - LANGUAGE_TTL } : undefined;
          },
          fetch: async () => {
            await this.importer.personInLanguage(tmdb, personId, personTmdbId, language);
            return true;
          },
        })
        .catch((err) => log.debug(`No ${language} page for person ${personTmdbId}: ${err instanceof Error ? err.message : err}`));
    }
    const lang = language.split("-")[0]!.toLowerCase();
    const [[p], bios, creditRows] = await Promise.all([
      this.db.select().from(people).where(eq(people.id, personId)),
      english(language)
        ? Promise.resolve([])
        : this.db
            .select({ language: personTranslations.language, biography: personTranslations.biography })
            .from(personTranslations)
            .where(and(eq(personTranslations.personId, personId), or(eq(personTranslations.language, language), like(personTranslations.language, `${lang}-%`)))),
      this.db.select().from(personCredits).where(eq(personCredits.personId, personId)).orderBy(asc(personCredits.role), asc(personCredits.ord)),
    ]);
    if (!p) throw new TmdbError("That person isn't in the catalog.", 404);
    const bio = bios.find((b) => b.language === language && b.biography)?.biography ?? bios.find((b) => b.biography)?.biography;
    const items = await this.items(creditRows.map((c) => c.titleId), language);
    const credit = (c: (typeof creditRows)[number]): TmdbPersonCredit[] => {
      const item = items.get(c.titleId);
      return item ? [{ ...item, media_type: item.media_type, character: c.character ?? undefined, job: c.job ?? undefined }] : [];
    };
    return {
      id: personTmdbId,
      name: p.name,
      biography: bio || p.biography || "",
      birthday: p.birthday,
      deathday: p.deathday,
      place_of_birth: p.placeOfBirth,
      profile_path: p.profilePath,
      known_for_department: p.knownForDepartment ?? undefined,
      combined_credits: { cast: creditRows.filter((c) => c.role === "cast").flatMap(credit), crew: creditRows.filter((c) => c.role === "crew").flatMap(credit) },
    };
  }

  /**
   * The title TMDB knows by an IMDb or TVDB id: the catalogue's, if it has it linked; else
   * TMDB's look-up (`lookUp`, cached), whose title is kept and linked for next time.
   */
  async find(provider: "imdb" | "tvdb", externalId: string, language: string, lookUp: () => Promise<TmdbFound>): Promise<TmdbFound> {
    const kept = async (): Promise<TmdbFound | null> => {
      const [row] = await this.db
        .select({ titleId: titleLinks.titleId, kind: titles.kind })
        .from(titleLinks)
        .innerJoin(titles, eq(titles.id, titleLinks.titleId))
        .where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, externalId)));
      const item = row?.titleId ? (await this.items([row.titleId], language)).get(row.titleId) : undefined;
      return item ? { movie_results: row!.kind === "movie" ? [item] : [], tv_results: row!.kind === "show" ? [item] : [] } : null;
    };
    const known = await kept();
    if (known) return known;
    const found = await lookUp();
    try {
      await this.importer.keepFound(provider, externalId, found, language);
    } catch (err) {
      log.debug(`Couldn't keep what ${provider} ${externalId} found: ${err instanceof Error ? err.message : err}`);
      return found;
    }
    return (await kept()) ?? found;
  }

  // MARK: - Seasons

  /**
   * A season's episodes, fetched from TMDB the first time someone opens it (and the show
   * with it, if it isn't here); in another language, its names in that one too.
   */
  async season(tmdb: Tmdb, showTmdbId: number, seasonNumber: number, language = "en-US"): Promise<TmdbSeason> {
    const key = `tmdb_show:${showTmdbId}:${seasonNumber}`;
    const seasonId = await this.once.get(`season:${key}`, {
      read: async () => {
        const [row] = await this.db
          .select({ id: seasons.id, detailsAt: seasons.detailsAt, refreshAfter: seasons.refreshAfter })
          .from(titleLinks)
          .innerJoin(titles, eq(titles.id, titleLinks.titleId))
          .innerJoin(seasons, and(eq(seasons.titleId, titles.id), eq(seasons.seasonNumber, seasonNumber)))
          .where(and(eq(titleLinks.source, "tmdb_show"), eq(titleLinks.sourceId, String(showTmdbId))));
        if (!row || row.detailsAt === null) return undefined;
        return { value: row.id, fresh: (row.refreshAfter ?? 0) > Date.now() };
      },
      fetch: () => this.remembering(key, () => this.importer.fromTmdbSeason(tmdb, showTmdbId, seasonNumber)),
    });
    return this.seasonShape(seasonId, language, tmdb, showTmdbId);
  }

  /**
   * A season by its show's catalogue id: TMDB's, fetched first, for a show linked to TMDB
   * (see `season`), else as the catalogue has it (AniList's and Kitsu's episodes come with
   * their entries). If TMDB can't answer, what's kept of it is sent.
   */
  async seasonById(tmdb: Tmdb | undefined, titleId: string, seasonNumber: number, language = "en-US"): Promise<TmdbSeason> {
    const tmdbId = await this.tmdbIdOf(titleId);
    const kept = async () => {
      const [row] = await this.db.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, seasonNumber)));
      return row?.id ?? null;
    };
    if (tmdbId && tmdb) {
      try {
        return await this.season(tmdb, tmdbId, seasonNumber, language);
      } catch (err) {
        const id = await kept();
        if (!id) throw err;
        log.debug(`TMDB couldn't give season ${seasonNumber} of ${titleId}: sending what's kept`, err);
        return this.seasonShape(id, language);
      }
    }
    const id = await kept();
    if (!id) throw new TmdbError("That season isn't in the catalog.", 404);
    return this.seasonShape(id, language);
  }

  private async seasonShape(seasonId: string, language: string, tmdb?: Tmdb, showTmdbId?: number): Promise<TmdbSeason> {
    const [season] = await this.db.select().from(seasons).where(eq(seasons.id, seasonId));
    if (!season) throw new TmdbError("That season isn't in the catalog.", 404);
    this.importer.detailsRead(season.titleId, season.detailsAt);
    if (!english(language) && tmdb && showTmdbId) await this.seasonInLanguage(tmdb, season, showTmdbId, language);
    const [rows, pictures, [local]] = await Promise.all([
      this.db
        .select({ ...getTableColumns(episodes), tmdbId: titleLinks.sourceId })
        .from(episodes)
        .leftJoin(titleLinks, tmdbLink(titleLinks.episodeId, episodes.id, "tmdb_episode"))
        .where(eq(episodes.seasonId, seasonId))
        .orderBy(asc(episodes.episodeNumber)),
      // Pictures uploaded in the backoffice for the season or its episodes.
      this.db
        .select({ id: images.id, kind: images.kind, episodeId: images.episodeId })
        .from(images)
        .where(and(eq(images.seasonId, seasonId), eq(images.source, "upload"), eq(images.hidden, false)))
        .orderBy(asc(images.addedAt)),
      english(language)
        ? Promise.resolve([])
        : this.db
            .select()
            .from(seasonTranslations)
            .where(and(eq(seasonTranslations.seasonId, seasonId), eq(seasonTranslations.language, language))),
    ]);
    const names = await this.episodeNames(rows.map((e) => e.id), language);
    return assembleSeason({ season, rows, pictures, local, names });
  }

  // MARK: - Lists and searches

  /**
   * A page of a list, kept under `key` (its request, with the language) for `ttl`.
   * Its titles are the catalogue's: stubs until someone opens one.
   */
  async list(key: string, info: PageInfo, ttl: number, language: string, fetchPage: () => Promise<TmdbPage>, page: number): Promise<TmdbPage> {
    await this.keptList(key, info, ttl, language, fetchPage);
    const rows = await this.db.select({ id: listItems.titleId }).from(listItems).where(eq(listItems.listKey, key)).orderBy(asc(listItems.position));
    return this.pageOf(rows.map((r) => r.id), language, page);
  }

  /** A list kept under `key`: fetched first if it never was, refreshed in the background once it's old. */
  keptList(key: string, info: PageInfo, ttl: number, language: string, fetchPage: () => Promise<TmdbPage>): Promise<boolean> {
    return this.once.get(`list:${key}`, {
      read: async () => {
        const [row] = await this.db.select({ fetchedAt: lists.fetchedAt, expiresAt: lists.expiresAt }).from(lists).where(eq(lists.key, key));
        return row?.fetchedAt ? { value: true, fresh: (row.expiresAt ?? 0) > Date.now() } : undefined;
      },
      fetch: async () => {
        try {
          const fetched = await fetchPage();
          await this.importer.keepList(key, info.type, Date.now() + ttl, entriesOf(fetched, info.type === "movie" ? "movie" : "show"), language);
          return true;
        } catch (err) {
          await this.importer.listFailed(key, err).catch(() => {});
          throw err;
        }
      },
    });
  }

  /** What a search found, kept for `ttl`; its titles are the catalogue's, as for a list. */
  async search(info: SearchInfo, ttl: number, language: string, fetchPage: () => Promise<TmdbPage>): Promise<TmdbPage> {
    const searchId = await this.keptSearch(info, ttl, language, fetchPage);
    const rows = await this.db.select({ id: searchResults.titleId }).from(searchResults).where(eq(searchResults.searchId, searchId)).orderBy(asc(searchResults.position));
    return this.pageOf(rows.map((r) => r.id).filter((id): id is string => !!id), language, 1);
  }

  /** A search kept for `ttl` (its id): fetched first if it never was, refreshed in the background once it's old. */
  async keptSearch(info: SearchInfo, ttl: number, language: string, fetchPage: () => Promise<TmdbPage>): Promise<string> {
    const search = { kind: info.kind, query: info.query, year: info.year ?? 0, language };
    const find = () =>
      this.db
        .select({ id: searches.id, fetchedAt: searches.fetchedAt })
        .from(searches)
        .where(and(eq(searches.kind, search.kind), eq(searches.query, search.query), eq(searches.year, search.year), eq(searches.language, language)));
    return this.once.get(`search:${search.kind}:${search.year}:${language}:${search.query}`, {
      read: async () => {
        const [row] = await find();
        return row ? { value: row.id, fresh: row.fetchedAt + ttl > Date.now() } : undefined;
      },
      fetch: async () => {
        const fetched = await fetchPage();
        await this.importer.keepSearch(search, entriesOf(fetched, info.kind === "movie" ? "movie" : "show"));
        const [row] = await find();
        return row!.id;
      },
    });
  }

  private async pageOf(ids: string[], language: string, page: number): Promise<TmdbPage> {
    const items = await this.items(ids, language);
    const results = ids.map((id) => items.get(id)).filter((i): i is ListItem => !!i);
    // TMDB's pages are 20 long: a full one may have another after it.
    return { page, results, total_pages: results.length >= 20 ? page + 1 : page, total_results: results.length };
  }

  /** Titles as a list's items, by catalogue id: a few statements for any number of them. `id` is TMDB's, 0 for a title TMDB hasn't got. */
  async items(ids: string[], language: string): Promise<Map<string, ListItem>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const [rows, links, genreRows, local, art] = await Promise.all([
      this.db.select().from(titles).where(inArray(titles.id, unique)),
      this.db
        .select({ titleId: titleLinks.titleId, source: titleLinks.source, sourceId: titleLinks.sourceId })
        .from(titleLinks)
        .where(and(inArray(titleLinks.titleId, unique), or(eq(titleLinks.source, "tmdb_movie"), eq(titleLinks.source, "tmdb_show")))),
      this.db
        .select({ titleId: titleGenres.titleId, id: titleLinks.sourceId })
        .from(titleGenres)
        .innerJoin(genres, eq(genres.id, titleGenres.genreId))
        .innerJoin(titleLinks, tmdbLink(titleLinks.genreId, genres.id, "tmdb_genre"))
        .where(and(inArray(titleGenres.titleId, unique), ownGenres)),
      this.translations(unique, language),
      this.artwork(unique, ["poster", "cover_landscape"], language),
    ]);
    const tmdbIdOf = new Map(links.filter((l) => l.source === providerOf(rows.find((r) => r.id === l.titleId)?.kind ?? "movie")).map((l) => [l.titleId, Number(l.sourceId)]));
    const out = new Map<string, ListItem>();
    for (const t of rows) {
      out.set(t.id, assembleItem({ t, tmdbId: tmdbIdOf.get(t.id) ?? 0, genreIds: genreRows.filter((g) => g.titleId === t.id).map((g) => Number(g.id)), tr: local.get(t.id), pics: art.get(t.id) ?? {} }));
    }
    return out;
  }

  /**
   * Lists and searches nobody has asked for in a while (a discover page's dates move on
   * every day). The titles stay: they're the catalogue.
   */
  async prune(maxAge = 14 * DAY): Promise<{ lists: number; searches: number }> {
    const before = Date.now() - maxAge;
    const [goneLists, goneSearches] = await Promise.all([
      this.db.delete(lists).where(lt(lists.expiresAt, before)).returning({ key: lists.key }),
      this.db.delete(searches).where(lt(searches.fetchedAt, before)).returning({ id: searches.id }),
    ]);
    return { lists: goneLists.length, searches: goneSearches.length };
  }

  // MARK: - Shared

  /** Titles' name, overview and tagline in `language` ("fr-FR", else any French), where it isn't the catalogue's own en-US. */
  private async translations(ids: string[], language: string): Promise<Map<string, Translation>> {
    if (!ids.length || language === "en-US") return new Map();
    const lang = language.split("-")[0]!.toLowerCase();
    const rows = await this.db.select().from(titleTranslations).where(and(inArray(titleTranslations.titleId, ids), lang === "en" ? eq(titleTranslations.language, language) : or(eq(titleTranslations.language, language), eq(titleTranslations.language, lang), like(titleTranslations.language, `${lang}-%`))));
    const out = new Map<string, Translation>();
    // The household's own region's first, then any other of its language's.
    for (const r of [...rows].sort((a, b) => Number(b.language === language) - Number(a.language === language))) {
      const had = out.get(r.titleId);
      if (!had) out.set(r.titleId, { title: r.title, overview: r.overview, tagline: r.tagline });
      else out.set(r.titleId, { title: had.title || r.title, overview: had.overview || r.overview, tagline: had.tagline || r.tagline });
    }
    return out;
  }

  /** Each title's picture for each of `slots`: the one picked in the backoffice, else the best fit for `language`. */
  private async artwork(ids: string[], slots: Slot[], language: string): Promise<Map<string, Partial<Record<Slot, string>>>> {
    const kinds = [...new Set(slots.flatMap((s) => SLOT_RULES[s].kinds))];
    const [pictures, picks] = await Promise.all([
      this.db
        .select({
          id: images.id,
          titleId: images.titleId,
          kind: images.kind,
          source: images.source,
          sourceRef: images.sourceRef,
          width: images.width,
          height: images.height,
          language: images.language,
          voteAverage: images.voteAverage,
          voteCount: images.voteCount,
          hidden: images.hidden,
        })
        .from(images)
        .where(and(inArray(images.titleId, ids), isNull(images.seasonId), isNull(images.episodeId), inArray(images.kind, kinds), eq(images.hidden, false))),
      this.db.select().from(artworkPicks).where(and(inArray(artworkPicks.titleId, ids), inArray(artworkPicks.slot, slots))),
    ]);
    const byTitle = new Map<string, typeof pictures>();
    for (const p of pictures) byTitle.set(p.titleId!, [...(byTitle.get(p.titleId!) ?? []), p]);
    const out = new Map<string, Partial<Record<Slot, string>>>();
    for (const id of ids) {
      const own = byTitle.get(id) ?? [];
      const chosen: Partial<Record<Slot, string>> = {};
      for (const slot of slots) {
        const picked = picks.find((p) => p.titleId === id && p.slot === slot)?.imageId;
        const pick = picked ?? bestFit(own, slot, language)?.id;
        if (pick) chosen[slot] = pick;
      }
      out.set(id, chosen);
    }
    return out;
  }
}


/** What a season's page is made of (see `assembleSeason`). */
export interface SeasonRows {
  season: typeof seasons.$inferSelect;
  rows: (typeof episodes.$inferSelect & { tmdbId: string | null })[];
  pictures: { id: string; kind: string; episodeId: string | null }[];
  local: { name: string | null; overview: string | null } | undefined;
  names: Map<string, { name: string | null; overview: string | null }>;
}

/** A season in TMDB's shape, from its rows. */
export function assembleSeason({ season, rows, pictures, local, names }: SeasonRows): TmdbSeason {
    const uploaded = (kind: "poster" | "still", episodeId: string | null) => [...pictures].reverse().find((p) => p.kind === kind && p.episodeId === episodeId)?.id;
    const poster = uploaded("poster", null);
    return {
      id: 0,
      season_number: season.seasonNumber,
      name: local?.name || season.name || seasonName(season.seasonNumber),
      overview: local?.overview || season.overview || undefined,
      air_date: season.airDate,
      poster_path: poster ? served(poster) : season.posterPath,
      episodes: rows.map((e) => {
        const still = uploaded("still", e.id);
        const tr = names.get(e.id);
        return {
          id: Number(e.tmdbId ?? 0),
          strata_id: e.id,
          season_number: season.seasonNumber,
          episode_number: e.episodeNumber,
          name: tr?.name || e.name || `Episode ${e.episodeNumber}`,
          overview: tr?.overview || e.overview || undefined,
          air_date: e.airDate,
          runtime: e.runtimeMin,
          still_path: still ? served(still) : e.stillPath,
          vote_average: e.voteAverage ?? undefined,
        };
      }),
    };
}

/** What a title's card is made of (see `assembleItem`). */
export interface ItemRows {
  t: Pick<typeof titles.$inferSelect, "id" | "kind" | "title" | "originalTitle" | "releaseDate" | "originalLanguage" | "overview" | "posterPath" | "backdropPath" | "voteAverage" | "voteCount" | "popularity" | "adult">;
  tmdbId: number;
  genreIds: number[];
  tr: Translation | undefined;
  pics: Partial<Record<Slot, string>>;
}

/** A title as a list's item, in TMDB's shape, from its rows. */
export function assembleItem({ t, tmdbId, genreIds, tr, pics }: ItemRows): ListItem {
  const name = tr?.title || t.title;
  const date = t.releaseDate ?? undefined;
  return {
    id: tmdbId,
    strata_id: t.id,
    media_type: t.kind === "movie" ? "movie" : "tv",
    ...(t.kind === "movie" ? { title: name, original_title: t.originalTitle, release_date: date } : { name, original_name: t.originalTitle, first_air_date: date }),
    original_language: t.originalLanguage ?? undefined,
    overview: tr?.overview || t.overview || "",
    poster_path: pics.poster ? served(pics.poster) : t.posterPath,
    backdrop_path: pics.cover_landscape ? served(pics.cover_landscape) : t.backdropPath,
    vote_average: t.voteAverage ?? undefined,
    vote_count: t.voteCount ?? undefined,
    popularity: t.popularity ?? undefined,
    genre_ids: genreIds,
    adult: t.adult,
  };
}

/** What a title's page is made of, as the catalogue's tables hold it: read by `CatalogueReader.build`, or in one statement by FastReader. */
export interface TitleRows {
  t: typeof titles.$inferSelect;
  links: { source: string; sourceId: string }[];
  genreRows: { id: string | null; name: string }[];
  creditRows: { role: string; ord: number; character: string | null; job: string | null; department: string | null; personId: string; tmdbId: string | null; name: string; profilePath: string | null }[];
  clips: (typeof videos.$inferSelect)[];
  releases: (typeof titleReleases.$inferSelect)[];
  ratings: { country: string; rating: string }[];
  recommended: { id: string }[];
  collection: { id: string; tmdbId: string | null; name: string; posterPath: string | null }[];
  tr: Translation | undefined;
  pics: Partial<Record<Slot, string>>;
  recs: Map<string, ListItem>;
  seasonRows: (typeof seasons.$inferSelect)[];
  airing: Map<string, TmdbEpisode & { strata_id: string; air_date?: string }>;
  seasonNames: Map<string, { name: string | null; overview: string | null }>;
}

/** A film or show in TMDB's shape, from its rows. */
export function assembleTitle(rows: TitleRows, tmdbId: number, language: string): TmdbMovie | TmdbShow {
  const { t, links, genreRows, creditRows, clips, releases, ratings, recommended, collection, tr, pics, recs, seasonRows, airing, seasonNames } = rows;
    const link = (source: string) => links.find((l) => l.source === source)?.sourceId ?? null;
    const common = {
      id: tmdbId,
      original_language: t.originalLanguage ?? undefined,
      spoken_languages: (t.spokenLanguages ?? []).map((code) => ({ iso_639_1: code })),
      production_countries: (t.countries ?? []).map((code) => ({ iso_3166_1: code })),
      tagline: tr?.tagline || t.tagline || undefined,
      overview: tr?.overview || t.overview || "",
      genres: genreRows.map((g) => ({ id: Number(g.id ?? 0), name: g.name })),
      poster_path: pics.poster ? served(pics.poster) : t.posterPath,
      backdrop_path: pics.cover_landscape ? served(pics.cover_landscape) : t.backdropPath,
      vote_average: t.voteAverage ?? undefined,
      vote_count: t.voteCount ?? undefined,
      popularity: t.popularity ?? undefined,
      adult: t.adult,
      credits: {
        cast: creditRows.filter((c) => c.role === "cast").map((c) => ({ id: Number(c.tmdbId ?? 0), strata_id: c.personId, name: c.name, character: c.character ?? undefined, profile_path: c.profilePath, order: c.ord })),
        crew: creditRows.filter((c) => c.role === "crew").map((c) => ({ id: Number(c.tmdbId ?? 0), strata_id: c.personId, name: c.name, job: c.job ?? "", department: c.department ?? undefined, profile_path: c.profilePath })),
      },
      recommendations: { page: 1, results: recommended.map((r) => recs.get(r.id)).filter((i): i is ListItem => !!i), total_pages: 1, total_results: recommended.length },
      videos: { results: clips.map((v) => ({ key: v.key, site: v.site, type: v.type, official: v.official ?? undefined, name: v.name ?? "", published_at: v.publishedAt ? new Date(v.publishedAt).toISOString() : undefined })) },
      images: { logos: pics.logo ? [{ file_path: served(pics.logo), iso_639_1: language.split("-")[0]!.toLowerCase(), vote_average: 10 }] : [] },
    };
    if (t.kind === "movie") {
      const movie: TmdbMovie & Partial<ListItem> = {
        ...common,
        media_type: "movie",
        imdb_id: link("imdb"),
        title: tr?.title || t.title,
        original_title: t.originalTitle,
        release_date: t.releaseDate ?? undefined,
        runtime: t.runtimeMin,
        belongs_to_collection: collection[0] ? { id: Number(collection[0].tmdbId ?? 0), strata_id: collection[0].id, name: collection[0].name, poster_path: collection[0].posterPath } : null,
        release_dates: { results: releaseDates(releases, ratings) },
        external_ids: { imdb_id: link("imdb") },
      };
      return movie;
    }
    const episodeAt = (id: string | null) => (id ? (airing.get(id) ?? null) : null);
    const show: TmdbShow & Partial<ListItem> & { number_of_episodes?: number } = {
      ...common,
      media_type: "tv",
      name: tr?.title || t.title,
      original_name: t.originalTitle,
      first_air_date: t.releaseDate ?? undefined,
      last_air_date: t.lastAirDate ?? undefined,
      status: t.status ?? undefined,
      episode_run_time: t.runtimeMin ? [t.runtimeMin] : [],
      number_of_seasons: seasonRows.filter((s) => s.seasonNumber > 0).length,
      seasons: seasonRows.map((s) => ({
        season_number: s.seasonNumber,
        name: seasonNames.get(s.id)?.name || s.name || seasonName(s.seasonNumber),
        episode_count: s.episodeCount ?? 0,
        air_date: s.airDate,
        poster_path: s.posterPath,
        overview: seasonNames.get(s.id)?.overview || s.overview || undefined,
      })),
      last_episode_to_air: episodeAt(t.lastEpisodeId),
      next_episode_to_air: episodeAt(t.nextEpisodeId),
      content_ratings: { results: ratings.map((r) => ({ iso_3166_1: r.country, rating: r.rating })) },
      external_ids: { imdb_id: link("imdb"), tvdb_id: link("tvdb") ? Number(link("tvdb")) : null },
    };
    return show;
}

/** A page's titles, people left out; one TMDB doesn't say the kind of is `kind`. */
function entriesOf(page: TmdbPage, kind: TitleKind): { kind: TitleKind; item: TmdbListItem }[] {
  return page.results
    .filter((i) => i.media_type !== "person" && Number.isInteger(i.id) && i.id > 0)
    .map((item) => ({ kind: item.media_type === "tv" ? "show" : item.media_type === "movie" ? "movie" : kind, item }));
}


/** Sorts names as `language` does (or as the server's default, for a tag it doesn't know). */
function collator(language: string): Intl.Collator {
  try {
    return new Intl.Collator(language);
  } catch {
    return new Intl.Collator();
  }
}

/** A film's releases as TMDB lists them, by country; where only its ratings are known (one kept by hand), those. */
function releaseDates(rows: (typeof titleReleases.$inferSelect)[], ratings: { country: string; rating: string }[]): NonNullable<TmdbMovie["release_dates"]>["results"] {
  if (!rows.length) return ratings.map((r) => ({ iso_3166_1: r.country, release_dates: [{ certification: r.rating, type: 3 }] }));
  const byCountry = new Map<string, NonNullable<TmdbMovie["release_dates"]>["results"][number]>();
  for (const r of rows) {
    const entry = byCountry.get(r.country) ?? { iso_3166_1: r.country, release_dates: [] };
    entry.release_dates.push({ certification: r.certification ?? "", type: r.type, ...(r.releaseDate ? { release_date: `${r.releaseDate}T00:00:00.000Z` } : {}), ...(r.note ? { note: r.note } : {}) });
    byCountry.set(r.country, entry);
  }
  return [...byCountry.values()];
}

/**
 * The TMDB client households use: films, shows, seasons, lists, searches, people, genre
 * lists and look-ups by IMDb or TVDB id come from the catalogue's tables
 * (`CatalogueReader`), filled with the household's own key, in its language. If the
 * catalogue can't answer (TMDB doesn't have the title, or the import failed), the cached
 * TMDB answer is tried instead.
 */
export class CatalogueTmdb extends Tmdb {
  constructor(
    protected readonly reader: CatalogueReader,
    cache: ApiCache,
    getKey: () => string | undefined,
    getLanguage: () => string,
    fetchImpl?: typeof fetch,
  ) {
    super(cache, getKey, getLanguage, fetchImpl);
  }

  override async movie(id: number): Promise<TmdbMovie> {
    if (!Number.isInteger(id) || id < 1) return super.movie(id);
    try {
      return await this.localGenres("movie", await this.reader.movie(this, id, this.language));
    } catch (err) {
      return this.instead(err, `film ${id}`, () => super.movie(id));
    }
  }

  override async show(id: number): Promise<TmdbShow> {
    if (!Number.isInteger(id) || id < 1) return super.show(id);
    try {
      return await this.localGenres("tv", await this.reader.show(this, id, this.language));
    } catch (err) {
      return this.instead(err, `show ${id}`, () => super.show(id));
    }
  }

  override async season(showId: number, season: number): Promise<TmdbSeason> {
    if (!Number.isInteger(showId) || showId < 1 || !Number.isInteger(season) || season < 0) return super.season(showId, season);
    try {
      return await this.reader.season(this, showId, season, this.language);
    } catch (err) {
      return this.instead(err, `show ${showId} season ${season}`, () => super.season(showId, season));
    }
  }

  // MARK: - By catalogue id

  /** A title by its catalogue id (see `CatalogueReader.byId`). */
  async title(id: string): Promise<CatalogueTitle> {
    const title = await this.reader.byId(this, id, this.language);
    return this.localGenres(title.media_type === "movie" ? "movie" : "tv", title);
  }

  /** Logos, backdrops and last episodes of many titles at once, by catalogue id (see `CatalogueReader.glimpses`). */
  glimpses(ids: string[]) {
    return this.reader.glimpses(this, ids, this.language);
  }

  /** A season of a title, by the title's catalogue id. */
  seasonOf(id: string, season: number): Promise<TmdbSeason> {
    return this.reader.seasonById(this, id, season, this.language);
  }

  /** Episodes by catalogue id (each with its show's season and its number). */
  episodes(ids: string[]) {
    return this.reader.episodesById(ids, this.language);
  }

  /** Titles as list items, by catalogue id (each with its `strata_id`); ones the catalogue hasn't got are left out. */
  items(ids: string[]): Promise<Map<string, TmdbListItem & { strata_id: string; media_type: "movie" | "tv" }>> {
    return this.reader.items(ids, this.language);
  }

  /** The genres as the catalogue has them: TMDB's list fetched into it the first time it's asked for in a language. */
  override async genres(type: "movie" | "tv") {
    await this.reader.fillGenres(this, type, this.language);
    return this.reader.genres(type, this.language);
  }

  override async person(id: number): Promise<TmdbPerson> {
    if (!Number.isInteger(id) || id < 1) return super.person(id);
    try {
      return await this.reader.person(this, id, this.language);
    } catch (err) {
      return this.instead(err, `person ${id}`, () => super.person(id));
    }
  }

  override async find(externalId: string, source: "imdb_id" | "tvdb_id"): Promise<TmdbFound> {
    // Not an id TMDB can look up: TMDB's own answer to that (an error).
    if (!/^(tt\d{1,10}|\d{1,10})$/.test(externalId)) return super.find(externalId, source);
    let failed: unknown;
    const lookUp = () =>
      super.find(externalId, source).catch((err) => {
        failed = err;
        throw err;
      });
    try {
      return await this.reader.find(source === "imdb_id" ? "imdb" : "tvdb", externalId, this.language, lookUp);
    } catch (err) {
      // TMDB's own look-up failed: that's the answer, not asked twice.
      if (err === failed) throw err;
      return this.instead(err, `look-up of ${externalId}`, () => super.find(externalId, source));
    }
  }

  protected override async page(info: PageInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    const key = `${path}?${new URLSearchParams(Object.entries(params).sort())}#${this.language}`;
    try {
      return await this.reader.list(key, info, ttl, this.language, () => this.fresh<TmdbPage>(path, params), Number(params.page ?? 1));
    } catch (err) {
      return this.instead(err, `list ${path}`, () => super.page(info, path, params, ttl));
    }
  }

  protected override async searchPage(info: SearchInfo, path: string, params: Record<string, string>, ttl: number): Promise<TmdbPage> {
    try {
      return await this.reader.search(info, ttl, this.language, () => this.fresh<TmdbPage>(path, params));
    } catch (err) {
      return this.instead(err, `search ${path}`, () => super.searchPage(info, path, params, ttl));
    }
  }

  /** Genre names in the household's language (the catalogue's genre lists); a title's own are English. */
  protected async localGenres<T extends { genres: { id: number; name: string }[] }>(type: "movie" | "tv", title: T): Promise<T> {
    if (this.language === "en-US" || !title.genres.length) return title;
    const names = new Map((await this.genres(type).catch(() => ({ genres: [] }))).genres.map((g) => [g.id, g.name]));
    return { ...title, genres: title.genres.map((g) => ({ ...g, name: names.get(g.id) ?? g.name })) };
  }

  /** What to send when the catalogue can't answer: TMDB's cached answer (which remembers what TMDB hasn't got). */
  protected instead<T>(err: unknown, what: string, fallback: () => Promise<T>): Promise<T> {
    if (!(err instanceof TmdbError)) log.warn(`The catalogue couldn't give the ${what}: asking TMDB`, err);
    else if (err.status !== 404 && err.status !== 503) log.debug(`The catalogue couldn't fetch the ${what}: ${err.message}`);
    return fallback();
  }
}
