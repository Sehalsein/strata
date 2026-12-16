import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../../db";
import {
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
  searchResults,
  searches,
  seasons,
  seasonTranslations,
  syncState,
  titleGenres,
  titleLinks,
  titleLocks,
  titleReleases,
  titles,
  titleTranslations,
  videos,
  type ImageKind,
  type TitleDataSource,
  type TitleKind,
} from "../../db/schema";
import { uuidv7 } from "../../db/uuid7";
import { storedSize, type ImageCopies } from "../../images/copies";
import type { Anilist, AnilistDate } from "../anime/anilist";
import type { Tmdb, TmdbCredits, TmdbListItem, TmdbPersonCredit } from "../tmdb";
import { bestFit, SLOT_RULES, SLOTS } from "./artwork";
import { CatalogueError } from "./errors";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type TitleRow = typeof titles.$inferInsert;

const DAY = 86_400_000;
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

/**
 * Brings titles into the catalogue tables from TMDB or AniList, or refreshes them: every
 * field, season, episode, credit, video and picture, in one transaction. Fields someone
 * set in the backoffice (`titleLocks`) are left as they are, and so are titles kept by
 * hand. Rows are updated in place, never deleted and made again, so their ids, and
 * whatever points at them, stay.
 */
export class CatalogueImporter {
  constructor(
    private readonly db: Db,
    private readonly copies: ImageCopies,
  ) {}

  /**
   * Imports or refreshes a TMDB film or show; the catalogue's id for it. With `seasons:
   * "none"` a show's seasons are listed but their episodes are left to `fromTmdbSeason`
   * (the apps fill a season when someone opens it); the backoffice brings them all.
   */
  async fromTmdb(tmdb: Tmdb, kind: TitleKind, tmdbId: number, opts: { seasons?: "all" | "none" } = {}): Promise<string> {
    const detail = await tmdb.catalogueTitle<TmdbCatalogueTitle>(kind, tmdbId);
    const all = (opts.seasons ?? "all") === "all";
    // All or nothing: a season missing would look like its episodes had gone.
    const seasonList = kind === "show" && all ? await Promise.all((detail.seasons ?? []).map((s) => tmdb.catalogueSeason<TmdbCatalogueSeason>(tmdbId, s.season_number))) : [];
    const id = await this.retryOnce(() => this.db.transaction((tx) => this.writeTmdb(tx, kind, detail, seasonList, all)));
    await this.copyArtwork(id);
    return id;
  }

  /** Fills or refreshes one season of a TMDB show (bringing the show in first if it isn't here); the season's id. */
  async fromTmdbSeason(tmdb: Tmdb, showId: number, seasonNumber: number): Promise<string> {
    const show = await this.linked("tmdb_show", String(showId));
    if (show && show.dataSource !== "tmdb") throw new CatalogueError("That show's seasons are kept in the backoffice.", 409);
    const titleId = show?.id ?? (await this.fromTmdb(tmdb, "show", showId, { seasons: "none" }));
    const season = await tmdb.catalogueSeason<TmdbCatalogueSeason>(showId, seasonNumber);
    return this.db.transaction(async (tx) => {
      // As for a whole show: this season's episodes step out of the way, then each goes where TMDB says.
      await tx.execute(sql`UPDATE episodes SET episode_number = -episode_number - 1 WHERE tmdb_id IS NOT NULL AND season_id IN (SELECT id FROM seasons WHERE title_id = ${titleId} AND season_number = ${seasonNumber})`);
      const seasonId = await this.writeSeason(tx, titleId, season, undefined);
      await tx.execute(sql`DELETE FROM episodes WHERE season_id = ${seasonId} AND tmdb_id IS NOT NULL AND episode_number < 0`);
      return seasonId;
    });
  }

  /** Imports or refreshes an AniList anime; the catalogue's id for it (a TMDB show's, if this is one of its seasons). */
  async fromAnilist(anilist: Anilist, anilistId: number): Promise<string> {
    const linked = await this.linked("anilist", String(anilistId));
    if (linked && linked.dataSource !== "anilist") return linked.id;
    const media = await anilist.title(anilistId);
    if (!media) throw new CatalogueError("AniList has no anime with that id.", 404);
    const id = await this.retryOnce(() =>
      this.db.transaction(async (tx) => {
        const kind: TitleKind = media.format === "MOVIE" ? "movie" : "show";
        const fields: TitleRow = {
          kind,
          dataSource: "anilist",
          isAnime: true,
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
        };
        const titleId = await this.upsertTitle(tx, "anilist", String(anilistId), fields, refreshAfter(media.status === "FINISHED" ? "Ended" : "Returning Series"));
        if (media.idMal) await tx.insert(titleLinks).values({ provider: "mal", externalId: String(media.idMal), titleId }).onConflictDoNothing();
        await this.setGenres(tx, titleId, kind, (media.genres ?? []).map((name) => ({ name })));
        if (kind === "show") {
          const [season] = await tx
            .insert(seasons)
            .values({ titleId, seasonNumber: 1, episodeCount: media.episodes ?? null, airDate: dateOf(media.startDate) })
            .onConflictDoUpdate({ target: [seasons.titleId, seasons.seasonNumber], set: { episodeCount: media.episodes ?? null } })
            .returning({ id: seasons.id });
          await tx.update(titleLinks).set({ seasonId: season!.id }).where(and(eq(titleLinks.provider, "anilist"), eq(titleLinks.externalId, String(anilistId))));
          const airing = new Map((media.airingSchedule?.nodes ?? []).map((n) => [n.episode, new Date(n.airingAt * 1000).toISOString().slice(0, 10)]));
          const count = Math.max(media.episodes ?? 0, media.nextAiringEpisode ? media.nextAiringEpisode.episode - 1 : 0, ...airing.keys());
          if (count > 0) {
            // Numbers only, and when the next ones air: AniList has no episode names. Names
            // someone wrote in the backoffice stay.
            await tx
              .insert(episodes)
              .values(Array.from({ length: count }, (_, i) => ({ titleId, seasonId: season!.id, episodeNumber: i + 1, airDate: airing.get(i + 1) ?? null })))
              .onConflictDoUpdate({ target: [episodes.seasonId, episodes.episodeNumber], set: { airDate: sql`coalesce(excluded.air_date, ${episodes.airDate})` } });
          }
        }
        const pictures: ImageInput[] = [];
        const cover = media.coverImage?.extraLarge ?? media.coverImage?.large;
        if (cover) pictures.push({ kind: "poster", source: "anilist", sourceRef: cover, language: "ja" });
        if (media.bannerImage) pictures.push({ kind: "banner", source: "anilist", sourceRef: media.bannerImage, language: null });
        await this.upsertImages(tx, titleId, pictures);
        if (media.trailer?.id && media.trailer.site === "youtube") {
          await tx.delete(videos).where(eq(videos.titleId, titleId));
          await tx.insert(videos).values({ titleId, site: "YouTube", key: media.trailer.id, type: "Trailer", name: "Trailer", official: true });
        }
        return titleId;
      }),
    );
    await this.copyArtwork(id);
    return id;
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
      const [row] = await tx
        .insert(people)
        .values({ tmdbId: p.id, ...details })
        .onConflictDoUpdate({ target: people.tmdbId, set: details })
        .returning({ id: people.id });
      const personId = row!.id;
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
    const d = await tmdb.inLanguage<{ name?: string; overview?: string; episodes?: { id: number; episode_number: number; name?: string; overview?: string }[] }>(`/tv/${showTmdbId}/season/${seasonNumber}`);
    await this.db.transaction(async (tx) => {
      const now = Date.now();
      await tx
        .insert(seasonTranslations)
        .values({ seasonId, language, name: d.name || null, overview: d.overview || null, fetchedAt: now, episodesAt: now })
        .onConflictDoUpdate({ target: [seasonTranslations.seasonId, seasonTranslations.language], set: { name: sql`excluded.name`, overview: sql`excluded.overview`, fetchedAt: now, episodesAt: now } });
      const own = await tx.select({ id: episodes.id, tmdbId: episodes.tmdbId, episodeNumber: episodes.episodeNumber }).from(episodes).where(eq(episodes.seasonId, seasonId));
      const byTmdb = new Map(own.filter((e) => e.tmdbId !== null).map((e) => [e.tmdbId!, e.id]));
      const byNumber = new Map(own.map((e) => [e.episodeNumber, e.id]));
      const rows = uniqueBy(
        (d.episodes ?? []).flatMap((e) => {
          const episodeId = byTmdb.get(e.id) ?? byNumber.get(e.episode_number);
          return episodeId ? [{ episodeId, language, name: e.name || null, overview: e.overview || null }] : [];
        }),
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
    const onList = type === "movie" ? { tmdbMovieList: true } : { tmdbShowList: true };
    await this.db.transaction(async (tx) => {
      const listed = uniqueBy(english.genres.map((g) => ({ ...g, slug: slugOf(g.name) })).filter((g) => g.slug), (g) => g.slug);
      const ids = listed.map((g) => g.id);
      const byTmdb = new Map(ids.length ? (await tx.select({ id: genres.id, tmdbId: genres.tmdbId }).from(genres).where(inArray(genres.tmdbId, ids))).map((g) => [g.tmdbId!, g.id]) : []);
      // One TMDB renamed keeps its row (and its titles).
      if (byTmdb.size) await tx.update(genres).set(onList).where(inArray(genres.id, [...byTmdb.values()]));
      const fresh = listed.filter((g) => !byTmdb.has(g.id));
      if (fresh.length) {
        const made = await tx
          .insert(genres)
          .values(fresh.map((g) => ({ slug: g.slug, tmdbId: g.id, name: g.name, movie: type === "movie", show: type === "tv", ...onList })))
          .onConflictDoUpdate({ target: genres.slug, set: { tmdbId: sql`coalesce(${genres.tmdbId}, excluded.tmdb_id)`, ...(type === "movie" ? { tmdbMovieList: true } : { tmdbShowList: true }) } })
          .returning({ id: genres.id, tmdbId: genres.tmdbId });
        for (const g of made) if (g.tmdbId !== null) byTmdb.set(g.tmdbId, g.id);
      }
      const names = (local?.genres ?? []).flatMap((g) => (byTmdb.has(g.id) && g.name ? [{ genreId: byTmdb.get(g.id)!, language, name: g.name }] : []));
      if (names.length) await tx.insert(genreTranslations).values(uniqueBy(names, (n) => n.genreId)).onConflictDoUpdate({ target: [genreTranslations.genreId, genreTranslations.language], set: { name: sql`excluded.name` } });
      const now = Date.now();
      await tx
        .insert(syncState)
        .values({ name: genreListName(type, language), lastRun: now })
        .onConflictDoUpdate({ target: syncState.name, set: { lastRun: now } });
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
        if (titleId) await tx.insert(titleLinks).values({ provider, externalId, titleId }).onConflictDoNothing();
      }),
    );
  }

  /** Has the copies made of what a title shows in each place (in English; other languages are copied when asked for). */
  async copyArtwork(titleId: string) {
    if (!this.copies.store) return;
    const pictures = await this.db.select().from(images).where(and(eq(images.titleId, titleId), isNull(images.seasonId), isNull(images.episodeId)));
    for (const slot of SLOTS) {
      const best = bestFit(pictures, slot, "en-US");
      if (best) await this.copies.want(best.id, SLOT_RULES[slot].sizes.map((size) => storedSize(best, size)));
    }
  }

  private async writeTmdb(tx: Tx, kind: TitleKind, d: TmdbCatalogueTitle, seasonList: TmdbCatalogueSeason[], allSeasons: boolean): Promise<string> {
    const provider = kind === "movie" ? "tmdb_movie" : "tmdb_show";
    const collectionId = d.belongs_to_collection ? await this.upsertCollection(tx, d.belongs_to_collection) : null;
    const fields: TitleRow = {
      kind,
      dataSource: "tmdb",
      isAnime: d.original_language === "ja" && (d.genres ?? []).some((g) => g.id === 16),
      title: d.title || d.name || d.original_title || d.original_name || `TMDB ${d.id}`,
      originalTitle: d.original_title || d.original_name || d.title || d.name || `TMDB ${d.id}`,
      originalLanguage: d.original_language || null,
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
    const titleId = await this.upsertTitle(tx, provider, String(d.id), fields, refreshAfter(d.status, d.last_air_date || d.release_date));

    // Other sites' ids. One already given to another title stays with it.
    const ext = d.external_ids ?? {};
    const imdb = ext.imdb_id || d.imdb_id;
    const links = [imdb ? { provider: "imdb", externalId: imdb } : null, ext.tvdb_id ? { provider: "tvdb", externalId: String(ext.tvdb_id) } : null].filter((l) => !!l);
    if (links.length) await tx.insert(titleLinks).values(links.map((l) => ({ ...l, titleId }))).onConflictDoNothing();

    await this.setGenres(tx, titleId, kind, d.genres ?? []);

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

    await tx.delete(videos).where(eq(videos.titleId, titleId));
    const clips = (d.videos?.results ?? []).map((v, ord) => ({ titleId, site: v.site, key: v.key, type: v.type, name: v.name ?? null, official: v.official ?? null, publishedAt: v.published_at ? Date.parse(v.published_at) || null : null, ord }));
    if (clips.length) await tx.insert(videos).values(uniqueBy(clips, (v) => `${v.site}:${v.key}`));

    const pictures: ImageInput[] = [
      ...(d.images?.posters ?? []).map((i) => tmdbPicture("poster", i)),
      ...(d.images?.backdrops ?? []).map((i) => tmdbPicture("backdrop", i)),
      ...(d.images?.logos ?? []).map((i) => tmdbPicture("logo", i)),
    ];
    await this.upsertImages(tx, titleId, pictures);

    await this.setRecommendations(tx, titleId, kind, d.recommendations?.results ?? []);

    if (kind === "show") {
      if (allSeasons) await this.writeSeasons(tx, titleId, d, seasonList);
      else await this.writeSeasonList(tx, titleId, d);
    }
    return titleId;
  }

  /** The title for `provider`'s id, made if there's none, with these fields (less any someone locked). */
  private async upsertTitle(tx: Tx, provider: string, externalId: string, fields: TitleRow, refresh: number): Promise<string> {
    const now = Date.now();
    const found = await this.linked(provider, externalId, tx);
    if (found) {
      if (found.dataSource !== fields.dataSource) {
        throw new CatalogueError(found.dataSource === "manual" ? "That title is kept by hand in the backoffice: it isn't refreshed." : `That title's details come from ${found.dataSource === "tmdb" ? "TMDB" : "AniList"}.`, 409);
      }
      const locked = new Set((await tx.select({ field: titleLocks.field }).from(titleLocks).where(eq(titleLocks.titleId, found.id))).map((l) => l.field));
      const set = Object.fromEntries(Object.entries(fields).filter(([key]) => !locked.has(key))) as Partial<TitleRow>;
      await tx.update(titles).set({ ...set, detailLevel: "full", detailsAt: now, refreshAfter: refresh, updatedAt: now }).where(eq(titles.id, found.id));
      return found.id;
    }
    const id = uuidv7();
    await tx.insert(titles).values({ ...fields, id, detailLevel: "full", detailsAt: now, refreshAfter: refresh, updatedAt: now });
    const made = await tx.insert(titleLinks).values({ provider, externalId, titleId: id }).onConflictDoNothing().returning({ id: titleLinks.titleId });
    if (!made.length) throw new MadeElsewhere();
    return id;
  }

  private async linked(provider: string, externalId: string, tx: Tx | Db = this.db): Promise<{ id: string; dataSource: TitleDataSource } | undefined> {
    const [row] = await tx
      .select({ id: titles.id, dataSource: titles.dataSource })
      .from(titleLinks)
      .innerJoin(titles, eq(titles.id, titleLinks.titleId))
      .where(and(eq(titleLinks.provider, provider), eq(titleLinks.externalId, externalId)));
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
    const [row] = await tx
      .insert(collections)
      .values({ tmdbId: c.id, name: c.name, posterPath: c.poster_path ?? null, backdropPath: c.backdrop_path ?? null })
      .onConflictDoUpdate({ target: collections.tmdbId, set: { name: c.name, posterPath: c.poster_path ?? null, backdropPath: c.backdrop_path ?? null } })
      .returning({ id: collections.id });
    return row!.id;
  }

  /** Genres by name (one row per slug, whoever named it first), with TMDB's id when it has one. */
  private async setGenres(tx: Tx, titleId: string, kind: TitleKind, list: { id?: number; name: string }[]) {
    await tx.delete(titleGenres).where(eq(titleGenres.titleId, titleId));
    const named = uniqueBy(list.map((g) => ({ ...g, slug: slugOf(g.name) })).filter((g) => g.slug), (g) => g.slug);
    if (!named.length) return;
    const rows = await tx
      .insert(genres)
      .values(named.map((g) => ({ slug: g.slug, tmdbId: g.id ?? null, name: g.name, movie: kind === "movie", show: kind === "show" })))
      .onConflictDoUpdate({
        target: genres.slug,
        set: {
          tmdbId: sql`coalesce(${genres.tmdbId}, excluded.tmdb_id)`,
          movie: sql`${genres.movie} OR excluded.movie`,
          show: sql`${genres.show} OR excluded.show`,
        },
      })
      .returning({ id: genres.id });
    await tx.insert(titleGenres).values(rows.map((g) => ({ titleId, genreId: g.id }))).onConflictDoNothing();
  }

  private async setCredits(tx: Tx, titleId: string, d: TmdbCatalogueTitle) {
    await tx.delete(credits).where(eq(credits.titleId, titleId));
    const cast = [...(d.credits?.cast ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).slice(0, MAX_CAST);
    const crew = [...(d.created_by ?? []).map((p) => ({ ...p, job: "Creator", department: "Writing" })), ...(d.credits?.crew ?? []).filter((c) => CREW_JOBS.has(c.job))];
    const everyone = uniqueBy([...cast, ...crew], (p) => p.id);
    if (!everyone.length) return;
    const rows = await tx
      .insert(people)
      .values(everyone.map((p) => ({ tmdbId: p.id, name: p.name, profilePath: p.profile_path ?? null })))
      .onConflictDoUpdate({ target: people.tmdbId, set: { name: sql`excluded.name`, profilePath: sql`excluded.profile_path` } })
      .returning({ id: people.id, tmdbId: people.tmdbId });
    const personOf = new Map(rows.map((r) => [r.tmdbId, r.id]));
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
        .map(([provider, ids]) => and(eq(titleLinks.provider, provider), inArray(titleLinks.externalId, ids)));
      const rows = await tx
        .select({ provider: titleLinks.provider, externalId: titleLinks.externalId, id: titleLinks.titleId, level: titles.detailLevel, dataSource: titles.dataSource })
        .from(titleLinks)
        .innerJoin(titles, eq(titles.id, titleLinks.titleId))
        .where(or(...byProvider));
      return new Map(rows.map((r) => [`${r.provider}:${r.externalId}`, r]));
    };
    const first = await look();
    let known = first;
    const english = language.toLowerCase().startsWith("en");

    const missing = unique.filter((e) => !known.has(keyOf(e)));
    if (missing.length) {
      const made = missing.map((e) => ({ ...e, id: uuidv7() }));
      await tx.insert(titles).values(made.map((m) => ({ id: m.id, kind: m.kind, dataSource: "tmdb" as const, ...stubFields(m.item), updatedAt: Date.now() })));
      const linked = await tx
        .insert(titleLinks)
        .values(made.map((m) => ({ provider: providerOf(m.kind), externalId: String(m.item.id), titleId: m.id })))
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
        await tx.execute(sql`UPDATE titles SET title = v.title, overview = coalesce(v.overview, titles.overview), poster_path = coalesce(v.poster, titles.poster_path),
            backdrop_path = coalesce(v.backdrop, titles.backdrop_path), popularity = v.popularity, vote_average = v.vote_average, vote_count = v.vote_count
          FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, title, overview, poster, backdrop, popularity, vote_average, vote_count)
          WHERE titles.id = v.id AND titles.detail_level = 'stub' AND NOT EXISTS (SELECT 1 FROM title_locks l WHERE l.title_id = titles.id)`);
      }
    }
    if (!english) {
      // The page's names are this language's: kept as the stubs' translation (a full title has TMDB's own).
      const rows = unique
        .map((e) => ({ e, row: known.get(keyOf(e)) }))
        .filter(({ row }) => row?.level === "stub" && row.dataSource === "tmdb")
        .map(({ e, row }) => ({ titleId: row!.id, language, title: e.item.title || e.item.name || null, overview: e.item.overview || null }));
      if (rows.length)
        await tx
          .insert(titleTranslations)
          .values(rows)
          .onConflictDoUpdate({ target: [titleTranslations.titleId, titleTranslations.language], set: { title: sql`excluded.title`, overview: sql`excluded.overview` } });
    }
    return entries.map((e) => known.get(keyOf(e))!.id);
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
    const byTmdb = new Map((await tx.select({ id: genres.id, tmdbId: genres.tmdbId }).from(genres).where(inArray(genres.tmdbId, wanted))).map((g) => [g.tmdbId!, g.id]));
    const unknown = wanted.filter((id) => !byTmdb.has(id) && TMDB_GENRES[id]);
    if (unknown.length) {
      const kinds = (id: number) => ({ movie: made.some((m) => m.kind === "movie" && m.item.genre_ids?.includes(id)), show: made.some((m) => m.kind === "show" && m.item.genre_ids?.includes(id)) });
      const rows = await tx
        .insert(genres)
        .values(unknown.map((id) => ({ slug: slugOf(TMDB_GENRES[id]!), tmdbId: id, name: TMDB_GENRES[id]!, ...kinds(id) })))
        .onConflictDoUpdate({ target: genres.slug, set: { tmdbId: sql`coalesce(${genres.tmdbId}, excluded.tmdb_id)`, movie: sql`${genres.movie} OR excluded.movie`, show: sql`${genres.show} OR excluded.show` } })
        .returning({ id: genres.id, slug: genres.slug });
      const bySlug = new Map(rows.map((r) => [r.slug, r.id]));
      for (const id of unknown) {
        const genreId = bySlug.get(slugOf(TMDB_GENRES[id]!));
        if (genreId) byTmdb.set(id, genreId);
      }
    }
    const links = made.flatMap((m) => [...new Set(m.item.genre_ids ?? [])].flatMap((g) => (byTmdb.has(g) ? [{ titleId: m.id, genreId: byTmdb.get(g)! }] : [])));
    if (links.length) await tx.insert(titleGenres).values(links).onConflictDoNothing();
  }

  private async writeSeasons(tx: Tx, titleId: string, d: TmdbCatalogueTitle, seasonList: TmdbCatalogueSeason[]) {
    // TMDB sometimes moves episodes, swapping numbers on the way: its episodes here step out
    // of the way first, then each goes where TMDB says. Any TMDB no longer has are removed.
    await tx.execute(sql`UPDATE episodes SET episode_number = -episode_number - 1 WHERE title_id = ${titleId} AND tmdb_id IS NOT NULL`);
    const listed = new Map((d.seasons ?? []).map((s) => [s.season_number, s]));
    for (const s of seasonList) await this.writeSeason(tx, titleId, s, listed.get(s.season_number));
    await tx.execute(sql`DELETE FROM episodes WHERE title_id = ${titleId} AND tmdb_id IS NOT NULL AND episode_number < 0`);
    const at = async (e: { season_number: number; episode_number: number } | null | undefined) => {
      if (!e) return null;
      const [row] = await tx
        .select({ id: episodes.id })
        .from(episodes)
        .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
        .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, e.season_number), eq(episodes.episodeNumber, e.episode_number)));
      return row?.id ?? null;
    };
    await tx.update(titles).set({ lastEpisodeId: await at(d.last_episode_to_air), nextEpisodeId: await at(d.next_episode_to_air) }).where(eq(titles.id, titleId));
  }

  /**
   * A show's seasons as its own answer lists them, without their episodes (those come when
   * a season is opened), and its last and next episodes, so what's airing needs no season.
   */
  private async writeSeasonList(tx: Tx, titleId: string, d: TmdbCatalogueTitle) {
    for (const s of d.seasons ?? []) {
      const values = { titleId, seasonNumber: s.season_number, name: s.name || null, overview: s.overview || null, airDate: s.air_date || null, episodeCount: s.episode_count ?? null, posterPath: s.poster_path ?? null };
      await tx
        .insert(seasons)
        .values(values)
        .onConflictDoUpdate({ target: [seasons.titleId, seasons.seasonNumber], set: { name: values.name, overview: values.overview, airDate: values.airDate, episodeCount: values.episodeCount, posterPath: values.posterPath } });
    }
    const keep = async (e: TmdbCatalogueEpisode | null | undefined): Promise<string | null> => {
      if (!e) return null;
      const [season] = await tx.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, e.season_number)));
      if (!season) return null;
      const [here] = await tx.select({ id: episodes.id, tmdbId: episodes.tmdbId }).from(episodes).where(and(eq(episodes.seasonId, season.id), eq(episodes.episodeNumber, e.episode_number)));
      const fields = { name: e.name || null, overview: e.overview || null, airDate: e.air_date || null, runtimeMin: e.runtime ?? null, stillPath: e.still_path ?? null, voteAverage: e.vote_average ?? null };
      if (here) {
        // The season's own fill keeps it up to date; until then, what the show says of it.
        if (here.tmdbId === null || here.tmdbId === e.id) await tx.update(episodes).set({ ...fields, tmdbId: e.id ?? here.tmdbId }).where(eq(episodes.id, here.id));
        return here.id;
      }
      if (e.id && (await tx.select({ id: episodes.id }).from(episodes).where(eq(episodes.tmdbId, e.id))).length) return null; // renumbered: the season's fill sorts it out
      const [made] = await tx.insert(episodes).values({ titleId, seasonId: season.id, episodeNumber: e.episode_number, tmdbId: e.id ?? null, ...fields }).returning({ id: episodes.id });
      return made!.id;
    };
    await tx.update(titles).set({ lastEpisodeId: await keep(d.last_episode_to_air), nextEpisodeId: await keep(d.next_episode_to_air) }).where(eq(titles.id, titleId));
  }

  /** One season and its episodes, from the season's own answer; its id. */
  private async writeSeason(tx: Tx, titleId: string, s: TmdbCatalogueSeason, summary: NonNullable<TmdbCatalogueTitle["seasons"]>[number] | undefined): Promise<string> {
    const now = Date.now();
    const values = {
      titleId,
      seasonNumber: s.season_number,
      name: s.name || summary?.name || null,
      overview: s.overview || summary?.overview || null,
      airDate: s.air_date || summary?.air_date || null,
      episodeCount: s.episodes.length || summary?.episode_count || null,
      posterPath: s.poster_path ?? summary?.poster_path ?? null,
      detailsAt: now,
      refreshAfter: seasonRefreshAfter(s.episodes.map((e) => e.air_date)),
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
    const list = uniqueBy(s.episodes, (e) => e.episode_number);
    if (list.length) {
      // Episodes made before the show came from TMDB (by hand, or AniList's) become TMDB's.
      await tx.execute(sql`UPDATE episodes SET tmdb_id = v.tmdb_id FROM (VALUES ${sql.join(list.map((e) => sql`(${e.episode_number}::int, ${e.id}::int)`), sql`, `)}) AS v(number, tmdb_id)
        WHERE episodes.season_id = ${seasonId} AND episodes.episode_number = v.number AND episodes.tmdb_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM episodes taken WHERE taken.tmdb_id = v.tmdb_id)`);
      const rows = await tx
        .insert(episodes)
        .values(
          list.map((e) => ({
            titleId,
            seasonId,
            episodeNumber: e.episode_number,
            tmdbId: e.id,
            name: e.name || null,
            overview: e.overview || null,
            airDate: e.air_date || null,
            runtimeMin: e.runtime ?? null,
            stillPath: e.still_path ?? null,
            voteAverage: e.vote_average ?? null,
          })),
        )
        .onConflictDoUpdate({
          target: episodes.tmdbId,
          set: {
            titleId,
            seasonId,
            episodeNumber: sql`excluded.episode_number`,
            name: sql`excluded.name`,
            overview: sql`excluded.overview`,
            airDate: sql`excluded.air_date`,
            runtimeMin: sql`excluded.runtime_min`,
            stillPath: sql`excluded.still_path`,
            voteAverage: sql`excluded.vote_average`,
          },
        })
        .returning({ id: episodes.id, tmdbId: episodes.tmdbId });
      const episodeOf = new Map(rows.map((r) => [r.tmdbId, r.id]));
      await this.upsertImages(
        tx,
        titleId,
        list.filter((e) => e.still_path).map((e) => ({ kind: "still" as const, source: "tmdb" as const, sourceRef: e.still_path!, language: null, seasonId, episodeId: episodeOf.get(e.id) ?? null })),
      );
    }
    await this.upsertImages(tx, titleId, (s.images?.posters ?? []).map((i) => ({ ...tmdbPicture("poster", i), seasonId })));
    return seasonId;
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
export const genreListName = (type: "movie" | "tv", language: string) => `genres:${type}:${language}`;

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

const ANILIST_STATUS: Record<string, string> = { FINISHED: "Ended", RELEASING: "Returning Series", NOT_YET_RELEASED: "Planned", CANCELLED: "Canceled", HIATUS: "On Hiatus" };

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

function uniqueBy<T>(list: T[], key: (item: T) => unknown): T[] {
  const seen = new Set<unknown>();
  return list.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

