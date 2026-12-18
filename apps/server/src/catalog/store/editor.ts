import { and, asc, count, desc, eq, getTableColumns, ilike, inArray, isNull, max, or, sql, type SQL } from "drizzle-orm";
import { rowsOf, type Db } from "../../db";
import {
  artworkPicks,
  certifications,
  credits,
  episodes,
  episodeSources,
  genres,
  imageFiles,
  images,
  people,
  seasons,
  seasonSources,
  titleGenres,
  titleLinks,
  titles,
  titleSources,
  titleTranslations,
  videos,
  type SourceProvider,
  type TitleDataSource,
  type TitleKind,
} from "../../db/schema";
import { uuidv7 } from "../../db/uuid7";
import { imagePath, storedSize, type ImageCopies } from "../../images/copies";
import { imageUrl } from "../tmdb";
import { bestFit, SLOT_RULES, SLOTS, type Slot } from "./artwork";
import { CatalogueError } from "./errors";
import { TMDB_SEASON } from "./numbering";
import { consolidate, EDITABLE_FIELDS, FETCHED_LINKS, ownGenres, SOURCE_ORDER } from "./sources";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A title's fields the backoffice may change. What it sets wins over every site's (see sources.ts); null gives the field back to them. */
export type TitlePatch = Partial<{
  title: string;
  originalTitle: string;
  originalLanguage: string | null;
  overview: string | null;
  tagline: string | null;
  releaseDate: string | null;
  lastAirDate: string | null;
  status: string | null;
  runtimeMin: number | null;
  isAnime: boolean;
  adult: boolean;
}>;

/** Other sites a title can be linked to, and what their ids look like. */
export const LINK_PROVIDERS: Record<string, RegExp> = {
  tmdb_movie: /^\d{1,10}$/,
  tmdb_show: /^\d{1,10}$/,
  imdb: /^tt\d{1,10}$/,
  tvdb: /^\d{1,10}$/,
  anilist: /^\d{1,10}$/,
  kitsu: /^\d{1,10}$/,
  mal: /^\d{1,10}$/,
  anidb: /^\d{1,10}$/,
};

export interface SearchOptions {
  q?: string;
  source?: TitleDataSource;
  kind?: TitleKind;
  page?: number;
  perPage?: number;
}

/**
 * The catalogue as the backoffice sees and changes it: finding titles, reading all of one,
 * and changing it. What it sets of a title, season or episode is a source of its own
 * (`manual`) that wins over every site's, so a refresh leaves it; cleared, the sites'
 * values show again. A title made by hand has only that source. Seasons and episodes a
 * site lists can be changed but not taken away (the next refresh would bring them back).
 */
export class CatalogueEditor {
  constructor(
    private readonly db: Db,
    private readonly copies: ImageCopies,
  ) {}

  /** Titles matching `q` (a name in any language, or an id: "tt0944947", "tmdb:1399", "anilist:154587", ours), most popular first. */
  async search({ q, source, kind, page = 0, perPage = 40 }: SearchOptions) {
    const where: SQL[] = [];
    const query = q?.trim();
    if (query) {
      const byId = idQuery(query);
      if (byId) where.push(byId);
      else {
        const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        where.push(
          or(
            ilike(titles.title, like),
            ilike(titles.originalTitle, like),
            sql`EXISTS (SELECT 1 FROM ${titleTranslations} WHERE ${titleTranslations.titleId} = ${titles.id} AND ${titleTranslations.title} ILIKE ${like})`,
          )!,
        );
      }
    }
    if (source) where.push(eq(titles.dataSource, source));
    if (kind) where.push(eq(titles.kind, kind));
    const filter = where.length ? and(...where) : undefined;
    const [rows, [total]] = await Promise.all([
      this.db
        .select({
          id: titles.id,
          kind: titles.kind,
          dataSource: titles.dataSource,
          title: titles.title,
          originalTitle: titles.originalTitle,
          releaseDate: titles.releaseDate,
          posterPath: titles.posterPath,
          isAnime: titles.isAnime,
          detailLevel: titles.detailLevel,
          editedAt: titles.editedAt,
          updatedAt: titles.updatedAt,
          pick: artworkPicks.imageId,
        })
        .from(titles)
        .leftJoin(artworkPicks, and(eq(artworkPicks.titleId, titles.id), eq(artworkPicks.slot, "poster")))
        .where(filter)
        .orderBy(sql`${titles.popularity} DESC NULLS LAST`, desc(titles.updatedAt))
        .limit(Math.min(perPage, 100))
        .offset(page * perPage),
      this.db.select({ n: count() }).from(titles).where(filter),
    ]);
    // Each title's poster where none is chosen: the best fit of its own, as the apps would show it.
    const unpicked = rows.filter((r) => !r.pick).map((r) => r.id);
    const posters = unpicked.length
      ? await this.db
          .select()
          .from(images)
          .where(and(inArray(images.titleId, unpicked), eq(images.kind, "poster"), isNull(images.seasonId), isNull(images.episodeId), eq(images.hidden, false)))
      : [];
    const postersOf = new Map<string, (typeof posters)[number][]>();
    for (const p of posters) postersOf.set(p.titleId!, [...(postersOf.get(p.titleId!) ?? []), p]);
    return {
      total: total?.n ?? 0,
      items: rows.map(({ pick, posterPath, ...row }) => {
        const best = pick ? null : bestFit(postersOf.get(row.id) ?? [], "poster", "en-US");
        return { ...row, posterUrl: pick ? imagePath(pick, "w342") : best ? imagePath(best.id, "w342") : imageUrl(posterPath, "w342") };
      }),
    };
  }

  /** Everything about a title the backoffice shows. */
  async get(id: string) {
    const title = await this.title(id);
    const [sourceRows, links, genreRows, seasonRows, pictures, files, picks, ratings, cast, clips, languages] = await Promise.all([
      this.db.select().from(titleSources).where(eq(titleSources.titleId, id)),
      this.db
        .select({
          source: titleLinks.source,
          sourceId: titleLinks.sourceId,
          seasonNumber: seasons.seasonNumber,
          episodeOffset: titleLinks.episodeOffset,
          fetchedAt: titleLinks.fetchedAt,
          refreshAfter: titleLinks.refreshAfter,
        })
        .from(titleLinks)
        .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
        // The title's own and its seasons': its episodes' are each episode's.
        .where(and(eq(titleLinks.titleId, id), isNull(titleLinks.episodeId)))
        .orderBy(asc(titleLinks.source)),
      this.db
        .select({ id: genres.id, slug: genres.slug, name: genres.name, provider: titleGenres.provider, shown: sql<boolean>`${ownGenres}` })
        .from(titleGenres)
        .innerJoin(genres, eq(genres.id, titleGenres.genreId))
        .where(eq(titleGenres.titleId, id)),
      this.db
        .select({
          id: seasons.id,
          seasonNumber: seasons.seasonNumber,
          name: seasons.name,
          airDate: seasons.airDate,
          episodeCount: seasons.episodeCount,
          episodes: count(episodes.id),
          sources: sql<SourceProvider[]>`coalesce((SELECT array_agg(DISTINCT ss.provider) FROM season_sources ss WHERE ss.season_id = ${seasons.id}), '{}')`,
        })
        .from(seasons)
        .leftJoin(episodes, eq(episodes.seasonId, seasons.id))
        .where(eq(seasons.titleId, id))
        .groupBy(seasons.id)
        .orderBy(asc(seasons.seasonNumber)),
      this.db
        .select({ image: images, seasonNumber: seasons.seasonNumber })
        .from(images)
        .leftJoin(seasons, eq(seasons.id, images.seasonId))
        .where(and(eq(images.titleId, id), isNull(images.episodeId))),
      this.db
        .select({ imageId: imageFiles.imageId, size: imageFiles.size, stored: sql<boolean>`${imageFiles.storageKey} IS NOT NULL`, bytes: imageFiles.bytes, error: imageFiles.error })
        .from(imageFiles)
        .innerJoin(images, eq(images.id, imageFiles.imageId))
        .where(eq(images.titleId, id)),
      this.db.select().from(artworkPicks).where(eq(artworkPicks.titleId, id)),
      this.db.select({ country: certifications.country, rating: certifications.rating, seasonId: certifications.seasonId }).from(certifications).where(eq(certifications.titleId, id)),
      this.db
        .select({ role: credits.role, ord: credits.ord, name: people.name, character: credits.character, job: credits.job })
        .from(credits)
        .innerJoin(people, eq(people.id, credits.personId))
        .where(eq(credits.titleId, id))
        .orderBy(asc(credits.role), asc(credits.ord))
        .limit(40),
      this.db.select({ site: videos.site, key: videos.key, type: videos.type, name: videos.name, official: videos.official, provider: videos.provider }).from(videos).where(eq(videos.titleId, id)).orderBy(asc(videos.ord)),
      this.db.select({ language: titleTranslations.language }).from(titleTranslations).where(eq(titleTranslations.titleId, id)),
    ]);
    const [stills] = await this.db.select({ n: count() }).from(images).where(and(eq(images.titleId, id), sql`${images.episodeId} IS NOT NULL`));
    const copiesOf = new Map<string, { size: string; stored: boolean; bytes: number | null; error: string | null }[]>();
    for (const f of files) copiesOf.set(f.imageId, [...(copiesOf.get(f.imageId) ?? []), { size: f.size, stored: !!f.stored, bytes: f.bytes, error: f.error }]);
    const titleImages = pictures.filter((p) => !p.image.seasonId).map((p) => p.image);
    const pickOf = new Map(picks.map((p) => [p.slot, p.imageId]));
    const manual = sourceRows.find((s) => s.provider === "manual");
    const fetched = sourceRows.filter((s) => s.provider !== "manual");
    const rank = (p: SourceProvider) => SOURCE_ORDER.indexOf(p);
    return {
      title,
      // What the backoffice set over what the sites have (none on a title only it keeps).
      locks: manual && fetched.length ? EDITABLE_FIELDS.filter((f) => manual[f] !== null) : [],
      /** Each site's details of the title as they came, and what the backoffice set: the title is these merged. */
      sources: sourceRows.sort((a, b) => rank(a.provider) - rank(b.provider)),
      links,
      genres: genreRows.filter((g) => g.shown).map(({ shown, ...g }) => g),
      genreSources: genreRows.map(({ shown, ...g }) => g),
      seasons: seasonRows,
      images: pictures
        .map(({ image, seasonNumber }) => ({
          ...image,
          seasonNumber,
          url: imagePath(image.id, "w342"),
          largeUrl: imagePath(image.id, "original"),
          copies: copiesOf.get(image.id) ?? [],
        }))
        .sort((a, b) => (a.seasonNumber ?? -1) - (b.seasonNumber ?? -1) || a.kind.localeCompare(b.kind) || (b.voteAverage ?? 0) - (a.voteAverage ?? 0)),
      stills: stills?.n ?? 0,
      artwork: SLOTS.map((slot) => ({
        slot,
        ...SLOT_RULES[slot],
        picked: pickOf.get(slot) ?? null,
        auto: bestFit(titleImages, slot, "en-US")?.id ?? null,
      })),
      certifications: ratings,
      credits: cast,
      videos: clips,
      translations: languages.map((l) => l.language).sort(),
      storage: this.copies.store?.kind ?? null,
    };
  }

  /** A title no site has, made by hand: kept up in the backoffice, unless it's linked to one later. */
  async create(input: { kind: TitleKind; title: string; originalTitle?: string; overview?: string | null; releaseDate?: string | null; isAnime?: boolean; originalLanguage?: string | null; links?: { source: string; sourceId: string }[] }) {
    const id = uuidv7();
    const now = Date.now();
    const fields = {
      title: input.title,
      originalTitle: input.originalTitle || input.title,
      overview: input.overview ?? null,
      releaseDate: input.releaseDate ?? null,
      isAnime: !!input.isAnime,
      originalLanguage: input.originalLanguage ?? null,
    };
    await this.db.transaction(async (tx) => {
      await tx.insert(titles).values({ id, kind: input.kind, dataSource: "manual", ...fields, detailLevel: "full", editedAt: now, updatedAt: now });
      await tx.insert(titleSources).values({ titleId: id, provider: "manual", ...fields, fetchedAt: now });
      for (const link of input.links ?? []) await this.insertLink(tx, id, link);
      await consolidate(tx, id, { titleOnly: true });
    });
    return id;
  }

  /** Sets a title's fields over what its sites have: a refresh leaves them. Null gives one back to the sites. */
  async update(id: string, patch: TitlePatch & { kind?: TitleKind }) {
    const title = await this.title(id);
    if (patch.kind && patch.kind !== title.kind && title.dataSource !== "manual") throw new CatalogueError("Only a title made by hand can change between film and show.", 409);
    const now = Date.now();
    const fields = Object.fromEntries(EDITABLE_FIELDS.filter((f) => f in patch).map((f) => [f, patch[f] ?? null]));
    await this.db.transaction(async (tx) => {
      await tx
        .update(titles)
        .set({ ...(patch.kind ? { kind: patch.kind } : {}), editedAt: now, updatedAt: now })
        .where(eq(titles.id, id));
      if (Object.keys(fields).length) {
        await tx
          .insert(titleSources)
          .values({ titleId: id, provider: "manual", ...fields, fetchedAt: now })
          .onConflictDoUpdate({ target: [titleSources.titleId, titleSources.provider], set: { ...fields, fetchedAt: now } });
        await this.dropEmptyManual(tx, id);
      }
      await consolidate(tx, id, { titleOnly: true });
    });
  }

  /** Gives a field back to the title's sites: their value shows again. A title only the backoffice keeps has none to give it to. */
  async unlock(id: string, field: string) {
    if (!(EDITABLE_FIELDS as readonly string[]).includes(field)) throw new CatalogueError("That isn't a field of a title.", 400);
    await this.db.transaction(async (tx) => {
      const others = await tx.select({ provider: titleSources.provider }).from(titleSources).where(and(eq(titleSources.titleId, id), sql`${titleSources.provider} <> 'manual'`));
      if (!others.length) return;
      await tx
        .update(titleSources)
        .set({ [field]: null })
        .where(and(eq(titleSources.titleId, id), eq(titleSources.provider, "manual")));
      await this.dropEmptyManual(tx, id);
      await consolidate(tx, id, { titleOnly: true });
    });
  }

  /** What the backoffice set of a title the sites also have, once none of it is left. */
  private async dropEmptyManual(tx: Tx, id: string) {
    await tx
      .delete(titleSources)
      .where(
        and(
          eq(titleSources.titleId, id),
          eq(titleSources.provider, "manual"),
          sql`EXISTS (SELECT 1 FROM title_sources o WHERE o.title_id = ${id} AND o.provider <> 'manual')`,
          ...EDITABLE_FIELDS.map((f) => isNull(titleSources[f])),
        ),
      );
  }

  /** Removes a title with everything of it, its kept pictures included. */
  async remove(id: string) {
    await this.title(id);
    const files = await this.db.select({ key: imageFiles.storageKey }).from(imageFiles).innerJoin(images, eq(images.id, imageFiles.imageId)).where(eq(images.titleId, id));
    await this.db.delete(titles).where(eq(titles.id, id));
    if (this.copies.store) for (const f of files) if (f.key) await this.copies.store.delete(f.key).catch(() => {});
  }

  // MARK: Links

  async addLink(id: string, link: { source: string; sourceId: string; seasonNumber?: number | null; episodeOffset?: number }) {
    await this.title(id);
    await this.db.transaction((tx) => this.insertLink(tx, id, link));
  }

  /**
   * Unlinks a site's id, and what the title had from it: its details of the title, its
   * seasons and its episodes. A title left with no site's details is kept by hand from
   * then on, as it is.
   */
  async removeLink(id: string, linkSource: string, sourceId: string) {
    const title = await this.title(id);
    const source = FETCHED_LINKS[linkSource];
    if (linkSource === TMDB_SEASON) throw new CatalogueError("Where TMDB's seasons are here is set with the season grouping.", 409);
    await this.db.transaction(async (tx) => {
      const gone = await tx
        .delete(titleLinks)
        .where(and(eq(titleLinks.titleId, id), eq(titleLinks.source, linkSource), eq(titleLinks.sourceId, sourceId)))
        .returning({ source: titleLinks.source });
      // Not TMDB's show any more: nor are its seasons TMDB's.
      if (gone.length && linkSource === "tmdb_show") await tx.delete(titleLinks).where(and(eq(titleLinks.titleId, id), eq(titleLinks.source, TMDB_SEASON)));
      if (!gone.length || !source) return;
      // TMDB's details are the title's TMDB link's; AniList's and Kitsu's are each entry's.
      const own = source === "tmdb" ? sql`TRUE` : sql`external_id = ${sourceId}`;
      const [titleSource] = await tx
        .delete(titleSources)
        .where(and(eq(titleSources.titleId, id), eq(titleSources.provider, source), own))
        .returning({ provider: titleSources.provider });
      if (titleSource) {
        await tx.delete(titleGenres).where(and(eq(titleGenres.titleId, id), eq(titleGenres.provider, source)));
        await tx.delete(videos).where(and(eq(videos.titleId, id), eq(videos.provider, source)));
      }
      await tx.execute(sql`DELETE FROM season_sources WHERE provider = ${source} AND ${own} AND season_id IN (SELECT id FROM seasons WHERE title_id = ${id})`);
      await tx.execute(sql`DELETE FROM episode_sources WHERE provider = ${source} AND ${source === "tmdb" ? sql`TRUE` : own} AND episode_id IN (SELECT id FROM episodes WHERE title_id = ${id})`);
      const left = await tx.select({ provider: titleSources.provider }).from(titleSources).where(eq(titleSources.titleId, id));
      if (!left.some((s) => s.provider !== "manual")) {
        // Kept by hand from now on: what it shows is the backoffice's.
        const fields = Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, title[f]]));
        await tx
          .insert(titleSources)
          .values({ titleId: id, provider: "manual", ...fields, fetchedAt: Date.now() })
          .onConflictDoUpdate({ target: [titleSources.titleId, titleSources.provider], set: Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, sql`coalesce(${titleSources[f]}, excluded.${sql.raw(snake(f))})`])) });
      }
      await consolidate(tx, id);
    });
  }

  private async insertLink(tx: Tx, titleId: string, link: { source: string; sourceId: string; seasonNumber?: number | null; episodeOffset?: number }) {
    const pattern = LINK_PROVIDERS[link.source];
    if (!pattern) throw new CatalogueError(`Strata doesn't know ${link.source} ids.`, 400);
    if (!pattern.test(link.sourceId)) throw new CatalogueError(`That isn't a ${link.source} id.`, 400);
    let seasonId: string | null = null;
    if (link.seasonNumber != null) {
      const [season] = await tx.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, link.seasonNumber)));
      if (!season) throw new CatalogueError(`The title has no season ${link.seasonNumber}.`, 400);
      seasonId = season.id;
    }
    const made = await tx
      .insert(titleLinks)
      .values({ source: link.source, sourceId: link.sourceId, titleId, seasonId, episodeOffset: link.episodeOffset ?? 0 })
      .onConflictDoNothing()
      .returning({ id: titleLinks.id });
    // One outside id, one title (the `title_links_source` key): never two titles with the same id from the same site.
    if (!made.length) {
      const [other] = await tx.select({ id: titles.id, name: titles.title }).from(titleLinks).innerJoin(titles, eq(titles.id, titleLinks.titleId)).where(and(eq(titleLinks.source, link.source), eq(titleLinks.sourceId, link.sourceId)));
      if (other?.id === titleId) throw new CatalogueError("The title has that link already.", 409);
      throw new CatalogueError(`That id is already linked to “${other?.name ?? "another title"}”.`, 409);
    }
  }

  // MARK: Seasons and episodes

  /** A season's episodes, and who lists each (sites, and the backoffice: `manual`). */
  async episodes(seasonId: string) {
    return this.db
      .select({
        ...getTableColumns(episodes),
        sources: sql<SourceProvider[]>`coalesce((SELECT array_agg(DISTINCT es.provider) FROM episode_sources es WHERE es.episode_id = ${episodes.id}), '{}')`,
      })
      .from(episodes)
      .where(eq(episodes.seasonId, seasonId))
      .orderBy(asc(episodes.episodeNumber));
  }

  async addSeason(id: string, input: { seasonNumber?: number; name?: string | null; airDate?: string | null; episodes?: number }) {
    const title = await this.title(id);
    if (title.kind !== "show") throw new CatalogueError("Only shows have seasons.", 400);
    const [last] = await this.db.select({ n: max(seasons.seasonNumber) }).from(seasons).where(eq(seasons.titleId, id));
    const seasonNumber = input.seasonNumber ?? (last?.n ?? 0) + 1;
    const name = input.name ?? `Season ${seasonNumber}`;
    const seasonId = await this.db.transaction(async (tx) => {
      const made = await tx.insert(seasons).values({ titleId: id, seasonNumber, name, airDate: input.airDate ?? null }).onConflictDoNothing().returning({ id: seasons.id });
      if (!made.length) throw new CatalogueError(`There's a season ${seasonNumber} already.`, 409);
      await tx.insert(seasonSources).values({ seasonId: made[0]!.id, provider: "manual", name, airDate: input.airDate ?? null, fetchedAt: Date.now() });
      return made[0]!.id;
    });
    if (input.episodes) await this.addEpisodes(seasonId, input.episodes);
    return seasonId;
  }

  /** Sets a season's fields over its sites'; null gives one back to them. */
  async updateSeason(seasonId: string, patch: { name?: string | null; overview?: string | null; airDate?: string | null; episodeCount?: number | null; posterPath?: string | null }) {
    const season = await this.season(seasonId);
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      await tx
        .insert(seasonSources)
        .values({ seasonId, provider: "manual", ...patch, fetchedAt: now })
        .onConflictDoUpdate({ target: [seasonSources.seasonId, seasonSources.provider, seasonSources.externalId], set: { ...patch, fetchedAt: now } });
      await consolidate(tx, season.titleId, { seasonId });
    });
  }

  async removeSeason(seasonId: string) {
    await this.season(seasonId);
    await this.notListed(sql`SELECT provider FROM season_sources WHERE season_id = ${seasonId} AND provider <> 'manual'`, "season");
    await this.db.delete(seasons).where(eq(seasons.id, seasonId));
  }

  /** Adds `n` episodes after the season's last, numbered on. */
  async addEpisodes(seasonId: string, n: number) {
    const season = await this.season(seasonId);
    await this.db.transaction(async (tx) => {
      const [last] = await tx.select({ n: max(episodes.episodeNumber) }).from(episodes).where(eq(episodes.seasonId, seasonId));
      const from = (last?.n ?? 0) + 1;
      await tx.insert(episodes).values(Array.from({ length: n }, (_, i) => ({ titleId: season.titleId, seasonId, episodeNumber: from + i })));
      // The season counts its episodes from here on.
      await tx.insert(seasonSources).values({ seasonId, provider: "manual", fetchedAt: Date.now() }).onConflictDoNothing();
      await consolidate(tx, season.titleId, { seasonId });
    });
  }

  /** Sets an episode's fields over its sites'; null gives one back to them. Only one no site lists can be renumbered. */
  async updateEpisode(episodeId: string, patch: { episodeNumber?: number; name?: string | null; overview?: string | null; airDate?: string | null; runtimeMin?: number | null }) {
    const [episode] = await this.db.select({ titleId: episodes.titleId, seasonId: episodes.seasonId, number: episodes.episodeNumber }).from(episodes).where(eq(episodes.id, episodeId));
    if (!episode) throw new CatalogueError("There's no such episode.", 404);
    const { episodeNumber: asked, ...fields } = patch;
    const episodeNumber = asked === episode.number ? undefined : asked;
    if (episodeNumber !== undefined) await this.notListed(sql`SELECT provider FROM episode_sources WHERE episode_id = ${episodeId} AND provider <> 'manual'`, "episode", "renumber");
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      if (episodeNumber !== undefined) {
        try {
          await tx.update(episodes).set({ episodeNumber }).where(eq(episodes.id, episodeId));
        } catch {
          throw new CatalogueError(`The season has an episode ${episodeNumber} already.`, 409);
        }
      }
      if (Object.keys(fields).length) {
        await tx
          .insert(episodeSources)
          .values({ episodeId, provider: "manual", ...fields, fetchedAt: now })
          .onConflictDoUpdate({ target: [episodeSources.episodeId, episodeSources.provider], set: { ...fields, fetchedAt: now } });
      }
      await consolidate(tx, episode.titleId, { seasonId: episode.seasonId });
    });
  }

  async removeEpisode(episodeId: string) {
    const [episode] = await this.db.select({ titleId: episodes.titleId, seasonId: episodes.seasonId }).from(episodes).where(eq(episodes.id, episodeId));
    if (!episode) throw new CatalogueError("There's no such episode.", 404);
    await this.notListed(sql`SELECT provider FROM episode_sources WHERE episode_id = ${episodeId} AND provider <> 'manual'`, "episode");
    await this.db.transaction(async (tx) => {
      await tx.delete(episodes).where(eq(episodes.id, episodeId));
      await consolidate(tx, episode.titleId, { seasonId: episode.seasonId });
    });
  }

  /** Refuses to take away (or renumber) a season or episode a site lists: its next refresh would bring it back. */
  private async notListed(query: SQL, what: "season" | "episode", action = "remove") {
    const rows = rowsOf<{ provider: string }>(await this.db.execute(query));
    if (!rows.length) return;
    const names: Record<string, string> = { tmdb: "TMDB", anilist: "AniList", kitsu: "Kitsu" };
    const by = [...new Set(rows.map((r) => names[r.provider] ?? r.provider))].join(" and ");
    throw new CatalogueError(`This ${what} comes from ${by}: its next refresh would bring it back, so it can't be ${action === "remove" ? "removed" : "renumbered"}.`, 409);
  }

  // MARK: Artwork

  /** Chooses the picture for one of the places a title's artwork shows; null goes back to the best fit. */
  async pick(id: string, slot: Slot, imageId: string | null, userId: string | null) {
    await this.title(id);
    if (!imageId) {
      await this.db.delete(artworkPicks).where(and(eq(artworkPicks.titleId, id), eq(artworkPicks.slot, slot)));
      return;
    }
    const [image] = await this.db.select().from(images).where(and(eq(images.id, imageId), eq(images.titleId, id), isNull(images.seasonId), isNull(images.episodeId)));
    if (!image) throw new CatalogueError("That picture isn't one of this title's own (a season's or an episode's can't stand for the title).", 404);
    const rule = SLOT_RULES[slot];
    if (!rule.kinds.includes(image.kind)) throw new CatalogueError(`A ${image.kind} can't be the ${rule.label.toLowerCase()}.`, 400);
    const now = Date.now();
    await this.db
      .insert(artworkPicks)
      .values({ titleId: id, slot, imageId, pickedBy: userId, pickedAt: now })
      .onConflictDoUpdate({ target: [artworkPicks.titleId, artworkPicks.slot], set: { imageId, pickedBy: userId, pickedAt: now } });
    await this.copies.copyNow(imageId, rule.sizes.map((size) => storedSize(image, size)));
  }

  /** A picture uploaded for a title. */
  async upload(id: string, kind: "poster" | "backdrop" | "logo" | "banner", bytes: Uint8Array) {
    await this.title(id);
    return this.copies.upload({ titleId: id }, kind, bytes);
  }

  /** What's known of a picture that the backoffice may set: where to crop it around, whether it's shown at all, what's in it. */
  async updateImage(imageId: string, patch: { focusX?: number | null; focusY?: number | null; hidden?: boolean; language?: string | null }) {
    const [image] = await this.db.select({ id: images.id }).from(images).where(eq(images.id, imageId));
    if (!image) throw new CatalogueError("There's no such picture.", 404);
    await this.db.update(images).set(patch).where(eq(images.id, imageId));
  }

  /** Removes an uploaded picture. TMDB's and AniList's are hidden instead: a refresh would bring them back. */
  async removeImage(imageId: string) {
    const [image] = await this.db.select({ source: images.source }).from(images).where(eq(images.id, imageId));
    if (!image) throw new CatalogueError("There's no such picture.", 404);
    if (image.source !== "upload") throw new CatalogueError("Only uploaded pictures can be removed. Hide this one instead.", 409);
    await this.copies.remove(imageId);
  }

  // MARK: -

  private async title(id: string) {
    const [title] = await this.db.select().from(titles).where(eq(titles.id, id));
    if (!title) throw new CatalogueError("There's no such title.", 404);
    return title;
  }

  private async season(seasonId: string) {
    const [season] = await this.db.select().from(seasons).where(eq(seasons.id, seasonId));
    if (!season) throw new CatalogueError("There's no such season.", 404);
    return season;
  }
}

const snake = (field: string) => field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** A search that's an id: ours, IMDb's, or "provider:id". */
function idQuery(q: string): SQL | null {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q)) return eq(titles.id, q.toLowerCase());
  const imdb = /^tt\d{1,10}$/i.test(q) ? { provider: "imdb", id: q.toLowerCase() } : null;
  const prefixed = /^(tmdb|tmdb_movie|tmdb_show|tvdb|anilist|kitsu|mal|anidb):(\d{1,10})$/i.exec(q);
  const link = imdb ?? (prefixed ? { provider: prefixed[1]!.toLowerCase(), id: prefixed[2]! } : null);
  if (!link) return null;
  const providers = link.provider === "tmdb" ? ["tmdb_movie", "tmdb_show"] : [link.provider];
  return sql`EXISTS (SELECT 1 FROM ${titleLinks} WHERE ${titleLinks.titleId} = ${titles.id} AND ${inArray(titleLinks.source, providers)} AND ${titleLinks.sourceId} = ${link.id})`;
}
