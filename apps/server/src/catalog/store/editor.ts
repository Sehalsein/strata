import { and, asc, count, desc, eq, ilike, inArray, isNull, max, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../../db";
import {
  artworkPicks,
  certifications,
  credits,
  episodes,
  genres,
  imageFiles,
  images,
  people,
  seasons,
  titleGenres,
  titleLinks,
  titleLocks,
  titles,
  titleTranslations,
  videos,
  type TitleDataSource,
  type TitleKind,
} from "../../db/schema";
import { uuidv7 } from "../../db/uuid7";
import { imagePath, storedSize, type ImageCopies } from "../../images/copies";
import { imageUrl } from "../tmdb";
import { bestFit, SLOT_RULES, SLOTS, type Slot } from "./artwork";
import { CatalogueError } from "./errors";

/** A title's fields the backoffice may change. On a title from TMDB or AniList, changing one locks it. */
export const EDITABLE_FIELDS = ["title", "originalTitle", "originalLanguage", "overview", "tagline", "releaseDate", "lastAirDate", "status", "runtimeMin", "isAnime", "adult"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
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

/** The link a title's details come from: it can't be removed. */
const SOURCE_LINK: Record<TitleDataSource, string[]> = { tmdb: ["tmdb_movie", "tmdb_show"], anilist: ["anilist"], manual: [] };

export interface SearchOptions {
  q?: string;
  source?: TitleDataSource;
  kind?: TitleKind;
  page?: number;
  perPage?: number;
}

/**
 * The catalogue as the backoffice sees and changes it: finding titles, reading all of one,
 * and changing it. A change to a title from TMDB or AniList locks the field, so the next
 * refresh leaves it; a title made by hand (`manual`) is never refreshed at all. Its
 * seasons and episodes are the backoffice's to change unless they come from TMDB.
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
    const [locks, links, genreRows, seasonRows, pictures, files, picks, ratings, cast, clips, languages] = await Promise.all([
      this.db.select({ field: titleLocks.field, lockedAt: titleLocks.lockedAt }).from(titleLocks).where(eq(titleLocks.titleId, id)),
      this.db
        .select({ provider: titleLinks.provider, externalId: titleLinks.externalId, seasonNumber: seasons.seasonNumber, episodeOffset: titleLinks.episodeOffset })
        .from(titleLinks)
        .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
        .where(eq(titleLinks.titleId, id))
        .orderBy(asc(titleLinks.provider)),
      this.db.select({ id: genres.id, slug: genres.slug, name: genres.name }).from(titleGenres).innerJoin(genres, eq(genres.id, titleGenres.genreId)).where(eq(titleGenres.titleId, id)),
      this.db
        .select({ id: seasons.id, seasonNumber: seasons.seasonNumber, name: seasons.name, airDate: seasons.airDate, episodeCount: seasons.episodeCount, episodes: count(episodes.id) })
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
      this.db.select({ site: videos.site, key: videos.key, type: videos.type, name: videos.name, official: videos.official }).from(videos).where(eq(videos.titleId, id)),
      this.db.select({ language: titleTranslations.language }).from(titleTranslations).where(eq(titleTranslations.titleId, id)),
    ]);
    const [stills] = await this.db.select({ n: count() }).from(images).where(and(eq(images.titleId, id), sql`${images.episodeId} IS NOT NULL`));
    const copiesOf = new Map<string, { size: string; stored: boolean; bytes: number | null; error: string | null }[]>();
    for (const f of files) copiesOf.set(f.imageId, [...(copiesOf.get(f.imageId) ?? []), { size: f.size, stored: !!f.stored, bytes: f.bytes, error: f.error }]);
    const titleImages = pictures.filter((p) => !p.image.seasonId).map((p) => p.image);
    const pickOf = new Map(picks.map((p) => [p.slot, p.imageId]));
    return {
      title,
      locks: locks.map((l) => l.field),
      links,
      genres: genreRows,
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

  /** A title neither TMDB nor AniList has, made by hand. */
  async create(input: { kind: TitleKind; title: string; originalTitle?: string; overview?: string | null; releaseDate?: string | null; isAnime?: boolean; originalLanguage?: string | null; links?: { provider: string; externalId: string }[] }) {
    const id = uuidv7();
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      await tx.insert(titles).values({
        id,
        kind: input.kind,
        dataSource: "manual",
        title: input.title,
        originalTitle: input.originalTitle || input.title,
        overview: input.overview ?? null,
        releaseDate: input.releaseDate ?? null,
        isAnime: !!input.isAnime,
        originalLanguage: input.originalLanguage ?? null,
        detailLevel: "full",
        editedAt: now,
        updatedAt: now,
      });
      for (const link of input.links ?? []) await this.insertLink(tx, id, link);
    });
    return id;
  }

  /** Changes a title's fields. On a title from TMDB or AniList each one changed is locked against refreshes. */
  async update(id: string, patch: TitlePatch & { kind?: TitleKind }) {
    const title = await this.title(id);
    if (patch.kind && patch.kind !== title.kind && title.dataSource !== "manual") throw new CatalogueError("Only a title made by hand can change between film and show.", 409);
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      await tx.update(titles).set({ ...patch, editedAt: now, updatedAt: now }).where(eq(titles.id, id));
      const fields = Object.keys(patch).filter((k): k is EditableField => (EDITABLE_FIELDS as readonly string[]).includes(k));
      if (title.dataSource !== "manual" && fields.length) {
        await tx
          .insert(titleLocks)
          .values(fields.map((field) => ({ titleId: id, field, lockedAt: now })))
          .onConflictDoUpdate({ target: [titleLocks.titleId, titleLocks.field], set: { lockedAt: now } });
      }
    });
  }

  /** Lets refreshes set a field again (the next one puts the source's value back). */
  async unlock(id: string, field: string) {
    await this.db.delete(titleLocks).where(and(eq(titleLocks.titleId, id), eq(titleLocks.field, field)));
  }

  /** Removes a title with everything of it, its kept pictures included. */
  async remove(id: string) {
    await this.title(id);
    const files = await this.db.select({ key: imageFiles.storageKey }).from(imageFiles).innerJoin(images, eq(images.id, imageFiles.imageId)).where(eq(images.titleId, id));
    await this.db.delete(titles).where(eq(titles.id, id));
    if (this.copies.store) for (const f of files) if (f.key) await this.copies.store.delete(f.key).catch(() => {});
  }

  // MARK: Links

  async addLink(id: string, link: { provider: string; externalId: string; seasonNumber?: number | null; episodeOffset?: number }) {
    await this.title(id);
    await this.db.transaction((tx) => this.insertLink(tx, id, link));
  }

  async removeLink(id: string, provider: string, externalId: string) {
    const title = await this.title(id);
    if (SOURCE_LINK[title.dataSource].includes(provider)) throw new CatalogueError("That's where the title's details come from: it can't be unlinked.", 409);
    await this.db.delete(titleLinks).where(and(eq(titleLinks.titleId, id), eq(titleLinks.provider, provider), eq(titleLinks.externalId, externalId)));
  }

  private async insertLink(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], titleId: string, link: { provider: string; externalId: string; seasonNumber?: number | null; episodeOffset?: number }) {
    const pattern = LINK_PROVIDERS[link.provider];
    if (!pattern) throw new CatalogueError(`Strata doesn't know ${link.provider} ids.`, 400);
    if (!pattern.test(link.externalId)) throw new CatalogueError(`That isn't a ${link.provider} id.`, 400);
    let seasonId: string | null = null;
    if (link.seasonNumber != null) {
      const [season] = await tx.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, link.seasonNumber)));
      if (!season) throw new CatalogueError(`The title has no season ${link.seasonNumber}.`, 400);
      seasonId = season.id;
    }
    const made = await tx
      .insert(titleLinks)
      .values({ provider: link.provider, externalId: link.externalId, titleId, seasonId, episodeOffset: link.episodeOffset ?? 0 })
      .onConflictDoNothing()
      .returning({ id: titleLinks.titleId });
    if (!made.length) {
      const [other] = await tx.select({ name: titles.title }).from(titleLinks).innerJoin(titles, eq(titles.id, titleLinks.titleId)).where(and(eq(titleLinks.provider, link.provider), eq(titleLinks.externalId, link.externalId)));
      throw new CatalogueError(`That id is already linked to “${other?.name ?? "another title"}”.`, 409);
    }
  }

  // MARK: Seasons and episodes

  async episodes(seasonId: string) {
    return this.db.select().from(episodes).where(eq(episodes.seasonId, seasonId)).orderBy(asc(episodes.episodeNumber));
  }

  async addSeason(id: string, input: { seasonNumber?: number; name?: string | null; airDate?: string | null; episodes?: number }) {
    const title = await this.handEdited(id);
    if (title.kind !== "show") throw new CatalogueError("Only shows have seasons.", 400);
    const [last] = await this.db.select({ n: max(seasons.seasonNumber) }).from(seasons).where(eq(seasons.titleId, id));
    const seasonNumber = input.seasonNumber ?? (last?.n ?? 0) + 1;
    const made = await this.db.insert(seasons).values({ titleId: id, seasonNumber, name: input.name ?? `Season ${seasonNumber}`, airDate: input.airDate ?? null }).onConflictDoNothing().returning({ id: seasons.id });
    if (!made.length) throw new CatalogueError(`There's a season ${seasonNumber} already.`, 409);
    if (input.episodes) await this.addEpisodes(made[0]!.id, input.episodes);
    return made[0]!.id;
  }

  async updateSeason(seasonId: string, patch: { name?: string | null; overview?: string | null; airDate?: string | null }) {
    await this.handEdited((await this.season(seasonId)).titleId);
    await this.db.update(seasons).set(patch).where(eq(seasons.id, seasonId));
  }

  async removeSeason(seasonId: string) {
    await this.handEdited((await this.season(seasonId)).titleId);
    await this.db.delete(seasons).where(eq(seasons.id, seasonId));
  }

  /** Adds `n` episodes after the season's last, numbered on. */
  async addEpisodes(seasonId: string, n: number) {
    const season = await this.season(seasonId);
    await this.handEdited(season.titleId);
    const [last] = await this.db.select({ n: max(episodes.episodeNumber) }).from(episodes).where(eq(episodes.seasonId, seasonId));
    const from = (last?.n ?? 0) + 1;
    await this.db.insert(episodes).values(Array.from({ length: n }, (_, i) => ({ titleId: season.titleId, seasonId, episodeNumber: from + i })));
    await this.countEpisodes(seasonId);
  }

  async updateEpisode(episodeId: string, patch: { episodeNumber?: number; name?: string | null; overview?: string | null; airDate?: string | null; runtimeMin?: number | null }) {
    const [episode] = await this.db.select({ titleId: episodes.titleId, seasonId: episodes.seasonId }).from(episodes).where(eq(episodes.id, episodeId));
    if (!episode) throw new CatalogueError("There's no such episode.", 404);
    await this.handEdited(episode.titleId);
    try {
      await this.db.update(episodes).set(patch).where(eq(episodes.id, episodeId));
    } catch (err) {
      if (patch.episodeNumber !== undefined) throw new CatalogueError(`The season has an episode ${patch.episodeNumber} already.`, 409);
      throw err;
    }
  }

  async removeEpisode(episodeId: string) {
    const [episode] = await this.db.select({ titleId: episodes.titleId, seasonId: episodes.seasonId }).from(episodes).where(eq(episodes.id, episodeId));
    if (!episode) throw new CatalogueError("There's no such episode.", 404);
    await this.handEdited(episode.titleId);
    await this.db.delete(episodes).where(eq(episodes.id, episodeId));
    await this.countEpisodes(episode.seasonId);
  }

  private async countEpisodes(seasonId: string) {
    await this.db.execute(sql`UPDATE seasons SET episode_count = (SELECT count(*) FROM episodes WHERE season_id = ${seasonId}) WHERE id = ${seasonId}`);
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
    await this.copies.want(imageId, rule.sizes.map((size) => storedSize(image, size)));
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

  /** A title whose seasons and episodes the backoffice keeps: not TMDB's. */
  private async handEdited(id: string) {
    const title = await this.title(id);
    if (title.dataSource === "tmdb") throw new CatalogueError("This show's seasons and episodes come from TMDB.", 409);
    return title;
  }
}

/** A search that's an id: ours, IMDb's, or "provider:id". */
function idQuery(q: string): SQL | null {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q)) return eq(titles.id, q.toLowerCase());
  const imdb = /^tt\d{1,10}$/i.test(q) ? { provider: "imdb", id: q.toLowerCase() } : null;
  const prefixed = /^(tmdb|tmdb_movie|tmdb_show|tvdb|anilist|kitsu|mal|anidb):(\d{1,10})$/i.exec(q);
  const link = imdb ?? (prefixed ? { provider: prefixed[1]!.toLowerCase(), id: prefixed[2]! } : null);
  if (!link) return null;
  const providers = link.provider === "tmdb" ? ["tmdb_movie", "tmdb_show"] : [link.provider];
  return sql`EXISTS (SELECT 1 FROM ${titleLinks} WHERE ${titleLinks.titleId} = ${titles.id} AND ${inArray(titleLinks.provider, providers)} AND ${titleLinks.externalId} = ${link.id})`;
}
