import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { rowsOf, type Db } from "../../db";
import { continueHidden, episodes, progress, ratings, reminders, seasons, sourcePicks, titleLinks, watchlist } from "../../db/schema";
import { logger } from "../../log";
import { tmdbEpisodeOf, type AnimeIds } from "../anime/ids";
import type { TitleSource } from "../ref";

const log = logger("tracking");

/** A tracked title or episode, as the apps name it: its source's id, and for an episode its season and number there. */
export interface Tracked {
  source: TitleSource;
  type: "movie" | "show";
  titleId: number;
  season?: number | null;
  episode?: number | null;
}

/** The catalogue's rows for it; null where the catalogue doesn't have them yet. */
export interface CatalogueRows {
  titleId: string | null;
  episodeId: string | null;
}

const NONE: CatalogueRows = { titleId: null, episodeId: null };

/**
 * Where watch progress, My List, ratings and the rest point in the catalogue. The apps
 * still name titles by TMDB or AniList id; each row also keeps the catalogue's title (and
 * episode), so what it means survives TMDB renumbering an episode, and an anime AniList
 * lists season by season is one show here: an AniList season's episode 3 is the TMDB
 * show's episode it is (Frieren's second season is TMDB's season 1 from episode 29).
 *
 * That mapping is written into the catalogue the first time it's needed, as a link from
 * the AniList id to the TMDB show's season (`title_links`), so it's data, not worked out
 * again on every read, and the backoffice can correct it.
 */
export class TrackingLinks {
  /** Found rows, by what was tracked: a progress report every few seconds needn't look again. */
  private known = new Map<string, CatalogueRows>();

  constructor(
    private readonly db: Db,
    private readonly ids: AnimeIds | null,
  ) {}

  async resolve(t: Tracked): Promise<CatalogueRows> {
    const key = `${t.source}:${t.type}:${t.titleId}:${t.season ?? 0}:${t.episode ?? 0}`;
    const cached = this.known.get(key);
    if (cached) return cached;
    let found: CatalogueRows;
    try {
      found = await this.find(t);
    } catch (err) {
      log.warn(`Couldn't find ${key} in the catalogue`, err);
      return NONE;
    }
    // Only what's complete is kept: a title not there yet, or an episode whose season
    // hasn't been opened, is looked for again next time.
    const episode = t.type === "show" && !!t.episode;
    if (found.titleId && (!episode || found.episodeId)) {
      if (this.known.size > 5_000) this.known.clear();
      this.known.set(key, found);
    }
    return found;
  }

  private async find(t: Tracked): Promise<CatalogueRows> {
    const episodeWanted = t.type === "show" && !!t.episode;
    if (t.source === "tmdb") {
      const titleId = await this.linked(t.type === "movie" ? "tmdb_movie" : "tmdb_show", t.titleId);
      if (!titleId || !episodeWanted) return { titleId, episodeId: null };
      return { titleId, episodeId: await this.episodeAt(titleId, t.season ?? 1, t.episode!) };
    }

    // AniList: the catalogue's link first (made below, or in the backoffice).
    const [link] = await this.db.select().from(titleLinks).where(and(eq(titleLinks.provider, "anilist"), eq(titleLinks.externalId, String(t.titleId))));
    if (link) {
      if (!episodeWanted) return { titleId: link.titleId, episodeId: null };
      const n = t.episode! + link.episodeOffset;
      const episodeId = link.seasonId ? await this.episodeIn(link.seasonId, n) : await this.episodeAt(link.titleId, t.season || 1, n);
      return { titleId: link.titleId, episodeId };
    }
    const entry = this.ids?.anilist(t.titleId);
    if (!entry) return NONE;
    if (entry.tmdbMovie) {
      const titleId = await this.linked("tmdb_movie", entry.tmdbMovie);
      if (titleId) await this.link(t.titleId, titleId, null, 0);
      return { titleId, episodeId: null };
    }
    if (!entry.tmdbTv) return NONE;
    const showId = await this.linked("tmdb_show", entry.tmdbTv);
    if (!showId) return NONE;
    if (entry.tmdbSeason !== undefined) {
      // A season (or a cour) of the TMDB show: linked to it, its episodes counted on from the offset.
      const [season] = await this.db.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, showId), eq(seasons.seasonNumber, entry.tmdbSeason)));
      if (!season) return { titleId: showId, episodeId: null };
      await this.link(t.titleId, showId, season.id, entry.tmdbOffset);
      return { titleId: showId, episodeId: episodeWanted ? await this.episodeIn(season.id, entry.tmdbOffset + t.episode!) : null };
    }
    // Numbered straight through TMDB's seasons (One Piece): counted across them each time.
    if (!episodeWanted) return { titleId: showId, episodeId: null };
    const counts = await this.db.select({ season: seasons.seasonNumber, episodes: seasons.episodeCount }).from(seasons).where(eq(seasons.titleId, showId)).orderBy(asc(seasons.seasonNumber));
    const at = tmdbEpisodeOf(entry, t.episode!, counts.map((c) => ({ season: c.season, episodes: c.episodes ?? 0 })));
    return { titleId: showId, episodeId: at ? await this.episodeAt(showId, at.season, at.episode) : null };
  }

  /**
   * Where the catalogue's episodes sit in `show`'s own numbering: a TMDB show's are its
   * seasons and numbers; an AniList entry's (season 1 of its own), those of the season it's
   * linked to from its offset on, up to where the season's next entry starts. Null when
   * that isn't known (no link yet, or one numbered straight through several seasons).
   */
  async numbering(show: { source: TitleSource; titleId: number }): Promise<((ep: { seasonId: string; season: number; episode: number }) => { season: number; episode: number } | null) | null> {
    if (show.source === "tmdb") return (ep) => ({ season: ep.season, episode: ep.episode });
    const [link] = await this.db.select().from(titleLinks).where(and(eq(titleLinks.provider, "anilist"), eq(titleLinks.externalId, String(show.titleId))));
    if (!link?.seasonId) return null;
    const after = await this.db
      .select({ offset: titleLinks.episodeOffset })
      .from(titleLinks)
      .where(and(eq(titleLinks.provider, "anilist"), eq(titleLinks.seasonId, link.seasonId), sql`${titleLinks.episodeOffset} > ${link.episodeOffset}`));
    const end = after.length ? Math.min(...after.map((a) => a.offset)) : Infinity;
    return (ep) => (ep.seasonId === link.seasonId && ep.episode > link.episodeOffset && ep.episode <= end ? { season: 1, episode: ep.episode - link.episodeOffset } : null);
  }

  private async linked(provider: string, externalId: number): Promise<string | null> {
    const [row] = await this.db.select({ id: titleLinks.titleId }).from(titleLinks).where(and(eq(titleLinks.provider, provider), eq(titleLinks.externalId, String(externalId))));
    return row?.id ?? null;
  }

  private async link(anilistId: number, titleId: string, seasonId: string | null, episodeOffset: number) {
    await this.db.insert(titleLinks).values({ provider: "anilist", externalId: String(anilistId), titleId, seasonId, episodeOffset }).onConflictDoNothing();
  }

  private async episodeAt(titleId: string, season: number, episode: number): Promise<string | null> {
    const [row] = await this.db
      .select({ id: episodes.id })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, season), eq(episodes.episodeNumber, episode)));
    return row?.id ?? null;
  }

  private async episodeIn(seasonId: string, episode: number): Promise<string | null> {
    const [row] = await this.db.select({ id: episodes.id }).from(episodes).where(and(eq(episodes.seasonId, seasonId), eq(episodes.episodeNumber, episode)));
    return row?.id ?? null;
  }

  /**
   * Links the tracking rows that don't point at the catalogue yet (made before it, or
   * before their title or season was in it): TMDB's in a few statements, AniList's one
   * title at a time (`limit` of them). Returns how many rows it linked.
   */
  async linkWaiting(limit = 200): Promise<number> {
    let linked = 0;
    // TMDB: by join, in one statement a table.
    for (const [table, kind] of [
      ["watchlist", "type"],
      ["continue_hidden", "type"],
      ["ratings", "type"],
      ["reminders", "type"],
    ] as const) {
      const done = await this.db.execute(sql`UPDATE ${sql.identifier(table)} AS t SET catalogue_title_id = l.title_id FROM title_links l
        WHERE t.catalogue_title_id IS NULL AND t.source = 'tmdb' AND l.provider = CASE t.${sql.identifier(kind)} WHEN 'movie' THEN 'tmdb_movie' ELSE 'tmdb_show' END AND l.external_id = t.title_id::text RETURNING 1`);
      linked += affected(done);
    }
    for (const table of ["progress", "source_picks"] as const) {
      const titles = await this.db.execute(sql`UPDATE ${sql.identifier(table)} AS t SET catalogue_title_id = l.title_id FROM title_links l
        WHERE t.catalogue_title_id IS NULL AND t.source = 'tmdb' AND l.provider = CASE t.media_type WHEN 'movie' THEN 'tmdb_movie' ELSE 'tmdb_show' END AND l.external_id = t.title_id::text RETURNING 1`);
      const eps = await this.db.execute(sql`UPDATE ${sql.identifier(table)} AS t SET catalogue_episode_id = e.id FROM seasons s, episodes e
        WHERE t.catalogue_episode_id IS NULL AND t.catalogue_title_id IS NOT NULL AND t.source = 'tmdb' AND t.media_type = 'episode'
          AND s.title_id = t.catalogue_title_id AND s.season_number = t.season AND e.season_id = s.id AND e.episode_number = t.episode RETURNING 1`);
      linked += affected(titles) + affected(eps);
    }

    // AniList: each through `resolve`, which knows how its seasons sit on TMDB's show.
    const waiting = await this.db
      .selectDistinct({ titleId: progress.titleId, mediaType: progress.mediaType, season: progress.season, episode: progress.episode })
      .from(progress)
      .where(and(eq(progress.source, "anilist"), isNull(progress.catalogueEpisodeId)))
      .limit(limit);
    for (const w of waiting) {
      const rows = await this.resolve({ source: "anilist", type: w.mediaType === "movie" ? "movie" : "show", titleId: w.titleId, season: w.season, episode: w.episode });
      if (!rows.titleId) continue;
      const done = await this.db
        .update(progress)
        .set({ catalogueTitleId: rows.titleId, catalogueEpisodeId: rows.episodeId })
        .where(and(eq(progress.source, "anilist"), eq(progress.mediaType, w.mediaType), eq(progress.titleId, w.titleId), eq(progress.season, w.season), eq(progress.episode, w.episode)))
        .returning({ userId: progress.userId });
      linked += done.length;
    }
    for (const table of [watchlist, continueHidden, ratings, reminders] as const) {
      const rows = await this.db.selectDistinct({ titleId: table.titleId, type: table.type }).from(table).where(and(eq(table.source, "anilist"), isNull(table.catalogueTitleId))).limit(limit);
      for (const r of rows) {
        const found = await this.resolve({ source: "anilist", type: r.type, titleId: r.titleId });
        if (!found.titleId) continue;
        const done = await this.db
          .update(table)
          .set({ catalogueTitleId: found.titleId })
          .where(and(eq(table.source, "anilist"), eq(table.type, r.type), eq(table.titleId, r.titleId), isNull(table.catalogueTitleId)))
          .returning({ userId: table.userId });
        linked += done.length;
      }
    }
    return linked;
  }

  /**
   * TMDB titles tracked that the catalogue hasn't got at all yet (tracked before it), at
   * most `limit`: for the job to bring in with a household's key, then link.
   */
  async missingTmdb(limit = 20): Promise<{ type: "movie" | "show"; tmdbId: number }[]> {
    // In no order: one TMDB hasn't got stays waiting, and mustn't stand in front of the rest.
    const rows = await this.db.execute(sql`SELECT kind, title_id FROM (
        SELECT CASE media_type WHEN 'movie' THEN 'movie' ELSE 'show' END AS kind, title_id FROM progress WHERE source = 'tmdb' AND catalogue_title_id IS NULL
        UNION SELECT type, title_id FROM watchlist WHERE source = 'tmdb' AND catalogue_title_id IS NULL
        UNION SELECT type, title_id FROM reminders WHERE source = 'tmdb' AND catalogue_title_id IS NULL
      ) waiting
      WHERE NOT EXISTS (SELECT 1 FROM title_links l WHERE l.provider = CASE kind WHEN 'movie' THEN 'tmdb_movie' ELSE 'tmdb_show' END AND l.external_id = waiting.title_id::text)
      ORDER BY random() LIMIT ${limit}`);
    return rowsOf<{ kind: "movie" | "show"; title_id: number }>(rows).map((r) => ({ type: r.kind, tmdbId: Number(r.title_id) }));
  }

  /**
   * TMDB seasons someone has progress in whose episodes aren't in the catalogue yet (an
   * AniList season's, the TMDB season it's part of): for the job to open.
   */
  async unopenedSeasons(limit = 20): Promise<{ tmdbId: number; season: number }[]> {
    const rows = rowsOf<{ source: string; titleId: number; season: number }>(
      await this.db.execute(sql`SELECT source, title_id AS "titleId", season FROM (
          SELECT DISTINCT source, title_id, season FROM progress WHERE media_type = 'episode' AND catalogue_episode_id IS NULL
        ) waiting ORDER BY random() LIMIT ${limit * 5}`),
    );
    const out = new Map<string, { tmdbId: number; season: number }>();
    for (const r of rows) {
      const entry = r.source === "anilist" ? this.ids?.anilist(Number(r.titleId)) : null;
      const at = r.source === "tmdb" ? { tmdbId: Number(r.titleId), season: Number(r.season) } : entry?.tmdbTv && entry.tmdbSeason !== undefined ? { tmdbId: entry.tmdbTv, season: entry.tmdbSeason } : null;
      if (at) out.set(`${at.tmdbId}:${at.season}`, at);
    }
    return [...out.values()].slice(0, limit);
  }
}

/** How many rows an `UPDATE … RETURNING 1` changed. */
const affected = (result: unknown) => rowsOf(result).length;
