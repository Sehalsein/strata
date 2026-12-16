import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db";
import {
  certifications,
  collections,
  credits,
  episodes,
  genres,
  images,
  people,
  recommendations,
  seasons,
  titleGenres,
  titleLinks,
  titleLocks,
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
import type { Tmdb, TmdbCredits, TmdbListItem } from "../tmdb";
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
  last_episode_to_air?: { season_number: number; episode_number: number } | null;
  next_episode_to_air?: { season_number: number; episode_number: number } | null;
  credits?: TmdbCredits;
  recommendations?: { results: TmdbListItem[] };
  release_dates?: { results: { iso_3166_1: string; release_dates: { certification: string; type: number }[] }[] };
  content_ratings?: { results: { iso_3166_1: string; rating: string }[] };
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
  videos?: { results: { key: string; site: string; type: string; official?: boolean; name?: string; published_at?: string }[] };
  images?: { posters?: TmdbImage[]; backdrops?: TmdbImage[]; logos?: TmdbImage[] };
  translations?: { translations: { iso_639_1: string; iso_3166_1: string; data: { title?: string; name?: string; overview?: string; tagline?: string } }[] };
}
interface TmdbCatalogueSeason {
  season_number: number;
  name?: string;
  overview?: string;
  air_date?: string | null;
  poster_path?: string | null;
  episodes: { id: number; episode_number: number; name?: string; overview?: string; air_date?: string | null; runtime?: number | null; still_path?: string | null; vote_average?: number }[];
  images?: { posters?: TmdbImage[] };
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

  /** Imports or refreshes a TMDB film or show; the catalogue's id for it. */
  async fromTmdb(tmdb: Tmdb, kind: TitleKind, tmdbId: number): Promise<string> {
    const detail = await tmdb.catalogueTitle<TmdbCatalogueTitle>(kind, tmdbId);
    // All or nothing: a season missing would look like its episodes had gone.
    const seasonList = kind === "show" ? await Promise.all((detail.seasons ?? []).map((s) => tmdb.catalogueSeason<TmdbCatalogueSeason>(tmdbId, s.season_number))) : [];
    const id = await this.retryOnce(() => this.db.transaction((tx) => this.writeTmdb(tx, kind, detail, seasonList)));
    await this.copyArtwork(id);
    return id;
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

  /** Has the copies made of what a title shows in each place (in English; other languages are copied when asked for). */
  async copyArtwork(titleId: string) {
    if (!this.copies.store) return;
    const pictures = await this.db.select().from(images).where(and(eq(images.titleId, titleId), isNull(images.seasonId), isNull(images.episodeId)));
    for (const slot of SLOTS) {
      const best = bestFit(pictures, slot, "en-US");
      if (best) await this.copies.want(best.id, SLOT_RULES[slot].sizes.map((size) => storedSize(best, size)));
    }
  }

  private async writeTmdb(tx: Tx, kind: TitleKind, d: TmdbCatalogueTitle, seasonList: TmdbCatalogueSeason[]): Promise<string> {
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

    await this.setCredits(tx, titleId, d);

    await tx.delete(videos).where(eq(videos.titleId, titleId));
    const clips = (d.videos?.results ?? []).map((v) => ({ titleId, site: v.site, key: v.key, type: v.type, name: v.name ?? null, official: v.official ?? null, publishedAt: v.published_at ? Date.parse(v.published_at) || null : null }));
    if (clips.length) await tx.insert(videos).values(uniqueBy(clips, (v) => `${v.site}:${v.key}`));

    const pictures: ImageInput[] = [
      ...(d.images?.posters ?? []).map((i) => tmdbPicture("poster", i)),
      ...(d.images?.backdrops ?? []).map((i) => tmdbPicture("backdrop", i)),
      ...(d.images?.logos ?? []).map((i) => tmdbPicture("logo", i)),
    ];
    await this.upsertImages(tx, titleId, pictures);

    await this.setRecommendations(tx, titleId, kind, d.recommendations?.results ?? []);

    if (kind === "show") await this.writeSeasons(tx, titleId, d, seasonList);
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
    const ids: string[] = [];
    for (const item of list) ids.push(await this.stubFor(tx, item.media_type === "tv" ? "show" : item.media_type === "movie" ? "movie" : kind, item));
    await tx.insert(recommendations).values(ids.filter((id) => id !== titleId).map((recommendedId, position) => ({ titleId, position, recommendedId })));
  }

  /** The title for a TMDB list item: the one there is, or one made with the list's few fields (a stub). */
  private async stubFor(tx: Tx, kind: TitleKind, item: TmdbListItem): Promise<string> {
    const provider = kind === "movie" ? "tmdb_movie" : "tmdb_show";
    const found = await this.linked(provider, String(item.id), tx);
    if (found) return found.id;
    const id = uuidv7();
    await tx.insert(titles).values({
      id,
      kind,
      dataSource: "tmdb",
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
      updatedAt: Date.now(),
    });
    const made = await tx.insert(titleLinks).values({ provider, externalId: String(item.id), titleId: id }).onConflictDoNothing().returning({ id: titleLinks.titleId });
    if (made.length) return id;
    // Made by another server meanwhile: use that one.
    await tx.delete(titles).where(eq(titles.id, id));
    return (await this.linked(provider, String(item.id), tx))!.id;
  }

  private async writeSeasons(tx: Tx, titleId: string, d: TmdbCatalogueTitle, seasonList: TmdbCatalogueSeason[]) {
    // TMDB sometimes moves episodes, swapping numbers on the way: its episodes here step out
    // of the way first, then each goes where TMDB says. Any TMDB no longer has are removed.
    await tx.execute(sql`UPDATE episodes SET episode_number = -episode_number - 1 WHERE title_id = ${titleId} AND tmdb_id IS NOT NULL`);
    const listed = new Map((d.seasons ?? []).map((s) => [s.season_number, s]));
    for (const s of seasonList) {
      const summary = listed.get(s.season_number);
      const values = {
        titleId,
        seasonNumber: s.season_number,
        name: s.name || summary?.name || null,
        overview: s.overview || summary?.overview || null,
        airDate: s.air_date || summary?.air_date || null,
        episodeCount: s.episodes.length || summary?.episode_count || null,
        posterPath: s.poster_path ?? summary?.poster_path ?? null,
        detailsAt: Date.now(),
      };
      const [season] = await tx
        .insert(seasons)
        .values(values)
        .onConflictDoUpdate({ target: [seasons.titleId, seasons.seasonNumber], set: { name: values.name, overview: values.overview, airDate: values.airDate, episodeCount: values.episodeCount, posterPath: values.posterPath, detailsAt: values.detailsAt } })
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
    }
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

