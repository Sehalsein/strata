import { and, asc, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../../db";
import { episodes, seasons, titleLinks, titles } from "../../db/schema";
import { SharedWork } from "../../inFlight";
import { logger } from "../../log";
import type { AnimeIds } from "../anime/ids";
import type { TitleRef, TitleType } from "../ref";
import type { Tmdb } from "../tmdb";
import type { CatalogueImporter } from "./importer";
import { storedLayout } from "./numbering";
import type { CatalogueReader } from "./reader";

const log = logger("catalogue-ids");

/** A title's ids on other sites that name the whole title. */
export interface TitleLinks {
  type: TitleType;
  tmdb?: number;
  imdb?: string;
  tvdb?: number;
  /** An anime site's id for the whole title: a film, or a show its entry numbers straight through. */
  anilist?: number;
  kitsu?: number;
  mal?: number;
}

/** Anime sites list a show season by season: an entry, the season it's part of and how far in it starts. */
export interface EntryLink {
  provider: AnimeSite;
  id: number;
  /** Null for an entry numbering the whole show straight through. */
  season: number | null;
  offset: number;
}

export type AnimeSite = "anilist" | "kitsu" | "mal";

/** Where an anime site's entry is in the catalogue. */
export interface EntryPlace {
  titleId: string;
  season: number | null;
  offset: number;
}

/**
 * Turns other sites' ids into the catalogue's and back. The catalogue's id is the only one
 * a title has in Strata; TMDB's, AniList's, IMDb's and the rest are its links, and this is
 * the one place that follows them:
 *
 * - in: a TMDB, AniList, Kitsu, MAL, IMDb or TVDB id, or an add-on's id for a title, to the
 *   catalogue's title (brought in first if it isn't there, with the asking household's key);
 * - out: a title's ids on those sites, and an episode's on the anime site that lists its
 *   season on its own (for finding releases and skip times).
 */
export class CatalogueIds {
  /** A title's type never changes once it's made (a film is a film): kept for good, up to a point. */
  private kindOf = new Map<string, TitleType>();
  /** Other sites' ids already placed, so an add-on row of 50 asks the database once a while. */
  private placed = new SharedWork<string, TitleRef | null>({ remember: true, ttlMs: 6 * 3_600_000, max: 20_000 });

  constructor(
    private readonly db: Db,
    private readonly reader: CatalogueReader,
    private readonly importer: CatalogueImporter,
    private readonly anime?: AnimeIds,
  ) {}

  // MARK: - The catalogue's own

  /** The type of each of `ids` the catalogue has; ones it hasn't are left out. */
  async types(ids: string[]): Promise<Map<string, TitleType>> {
    const out = new Map<string, TitleType>();
    const unknown = [...new Set(ids)].filter((id) => {
      const kind = this.kindOf.get(id);
      if (kind) out.set(id, kind);
      return !kind;
    });
    if (unknown.length) {
      const rows = await this.db.select({ id: titles.id, kind: titles.kind }).from(titles).where(inArray(titles.id, unknown));
      if (this.kindOf.size > 50_000) this.kindOf.clear();
      for (const r of rows) {
        out.set(r.id, r.kind);
        this.kindOf.set(r.id, r.kind);
      }
    }
    return out;
  }

  /** A title by its catalogue id, or null when the catalogue hasn't one. */
  async ref(id: string): Promise<TitleRef | null> {
    const type = (await this.types([id])).get(id);
    return type ? { id, type } : null;
  }

  // MARK: - In

  /** The catalogue's title for a site's id, without fetching anything: null when nothing is linked to it. */
  async linked(provider: string, externalId: string): Promise<EntryPlace | null> {
    const [row] = await this.db
      .select({ titleId: titleLinks.titleId, season: seasons.seasonNumber, offset: titleLinks.episodeOffset })
      .from(titleLinks)
      .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
      .where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, externalId)));
    return row?.titleId ? { titleId: row.titleId, season: row.season ?? null, offset: row.offset } : null;
  }

  /** `linked` for many of one site's ids at once (a rail's), by id; ones nothing is linked to are left out. */
  async linkedAll(provider: string, externalIds: string[]): Promise<Map<string, EntryPlace>> {
    const unique = [...new Set(externalIds)];
    if (!unique.length) return new Map();
    const rows = await this.db
      .select({ sourceId: titleLinks.sourceId, titleId: titleLinks.titleId, season: seasons.seasonNumber, offset: titleLinks.episodeOffset })
      .from(titleLinks)
      .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
      .where(and(eq(titleLinks.source, provider), inArray(titleLinks.sourceId, unique)));
    return new Map(rows.flatMap((r) => (r.titleId ? [[r.sourceId, { titleId: r.titleId, season: r.season ?? null, offset: r.offset }] as const] : [])));
  }

  /** A TMDB film or show's title, brought in from TMDB if the catalogue hasn't it. */
  async tmdb(tmdb: Tmdb, type: TitleType, tmdbId: number): Promise<string> {
    const known = await this.linked(type === "movie" ? "tmdb_movie" : "tmdb_show", String(tmdbId));
    if (known) return known.titleId;
    return this.reader.idFor(tmdb, type, tmdbId);
  }

  /** Where an AniList entry is (a season of a show, or a film), brought in if it isn't there. */
  async anilist(tmdb: Tmdb | undefined, anilistId: number): Promise<EntryPlace> {
    const known = await this.linked("anilist", String(anilistId));
    if (known) return known;
    // On TMDB, as the anime id list says: TMDB's title brings its entries with it, without
    // asking AniList (slower, and rate limited) about each.
    const entry = await this.animeEntry((ids) => ids.anilist(anilistId));
    const onTmdb = entry?.tmdbTv ? (["show", entry.tmdbTv] as const) : entry?.tmdbMovie ? (["movie", entry.tmdbMovie] as const) : null;
    if (onTmdb && tmdb?.configured) {
      const viaTmdb = await this.tmdb(tmdb, onTmdb[0], onTmdb[1]).then(
        () => this.linked("anilist", String(anilistId)),
        (err) => (log.debug(`TMDB couldn't bring in AniList ${anilistId}'s title`, err), null),
      );
      if (viaTmdb) return viaTmdb;
    }
    // TMDB's title isn't here and can't be fetched without a key, so there's nowhere to put
    // the entry: don't spend one of AniList's slow turns finding that out, on every visit.
    if (onTmdb && tmdb && !tmdb.configured && !(await this.linked(onTmdb[0] === "movie" ? "tmdb_movie" : "tmdb_show", String(onTmdb[1])))) {
      throw new Error(`AniList ${anilistId} is TMDB's ${onTmdb[0]} ${onTmdb[1]}, which needs a TMDB key`);
    }
    await this.importer.fromAnilist(anilistId, tmdb);
    const placed = await this.linked("anilist", String(anilistId));
    if (!placed) throw new Error(`AniList ${anilistId} wasn't placed in the catalogue`);
    return placed;
  }

  /** Where a Kitsu entry is: through AniList when the anime id list knows its AniList entry, else Kitsu's own. */
  async kitsu(tmdb: Tmdb | undefined, kitsuId: number): Promise<EntryPlace> {
    const known = await this.linked("kitsu", String(kitsuId));
    if (known) return known;
    const anilistId = await this.animeEntry((ids) => ids.kitsu(kitsuId)?.anilistId);
    if (anilistId) {
      const viaAnilist = await this.anilist(tmdb, anilistId);
      return (await this.linked("kitsu", String(kitsuId))) ?? viaAnilist;
    }
    await this.importer.fromKitsu(kitsuId, tmdb);
    const placed = await this.linked("kitsu", String(kitsuId));
    if (!placed) throw new Error(`Kitsu ${kitsuId} wasn't placed in the catalogue`);
    return placed;
  }

  /** Where a MyAnimeList entry is: through its AniList or Kitsu entry (MAL has no API Strata reads). */
  async mal(tmdb: Tmdb | undefined, malId: number): Promise<EntryPlace | null> {
    const known = await this.linked("mal", String(malId));
    if (known) return known;
    const entry = await this.animeEntry((ids) => ids.mal(malId));
    if (entry?.anilistId) return this.anilist(tmdb, entry.anilistId);
    if (entry?.kitsuId) return this.kitsu(tmdb, entry.kitsuId);
    return null;
  }

  /** A title by its IMDb or TVDB id, looked up on TMDB if the catalogue hasn't linked it; null if nobody has it. */
  async byExternal(tmdb: Tmdb, site: "imdb" | "tvdb", externalId: string, type: TitleType): Promise<string | null> {
    const known = await this.linked(site, externalId);
    if (known) return known.titleId;
    const found = await tmdb.find(externalId, site === "imdb" ? "imdb_id" : "tvdb_id");
    const movie = found.movie_results[0];
    const show = found.tv_results[0];
    // The asked type comes first; a film listed as a series (or the other way) still lands.
    const pick = type === "movie" ? (movie ? ["movie", movie.id] : show ? ["show", show.id] : null) : show ? ["show", show.id] : movie ? ["movie", movie.id] : null;
    return pick ? this.tmdb(tmdb, pick[0] as TitleType, pick[1] as number) : null;
  }

  /**
   * A title by an id other catalogs use (Stremio add-ons, mostly), or null for one nobody
   * can place:
   *
   * - "tt0111161"                               IMDb
   * - "tmdb:278", "tmdb:movie:278"             TMDB
   * - "tvdb:81189"                              TVDB
   * - "kitsu:1376", "mal:5114", "anilist:21"    anime sites
   * - a catalogue id
   */
  external(tmdb: Tmdb, text: string, type: TitleType): Promise<TitleRef | null> {
    const id = text.trim();
    return this.placed
      .get(`${type}:${id}`, () => this.place(tmdb, id, type))
      .catch((err) => {
        log.debug(`Couldn't place ${type} ${id}`, err);
        return null;
      });
  }

  private async place(tmdb: Tmdb, id: string, type: TitleType): Promise<TitleRef | null> {
    let m: RegExpExecArray | null;
    let titleId: string | null = null;
    // A season or episode suffix ("tt0944947:1:2") names the show.
    if ((m = /^(tt\d{1,10})(?::\d+:\d+)?$/.exec(id))) titleId = await this.byExternal(tmdb, "imdb", m[1]!, type);
    else if ((m = /^tmdb:(?:(movie|tv|series|show):)?(\d{1,10})$/.exec(id))) titleId = await this.tmdb(tmdb, m[1] ? (m[1] === "movie" ? "movie" : "show") : type, Number(m[2]));
    else if ((m = /^tvdb:(\d{1,10})$/.exec(id))) titleId = await this.byExternal(tmdb, "tvdb", m[1]!, type);
    else if ((m = /^(kitsu|mal|anilist):(\d{1,10})(?::\d+)?$/.exec(id))) {
      const n = Number(m[2]);
      const at = m[1] === "anilist" ? await this.anilist(tmdb, n) : m[1] === "kitsu" ? await this.kitsu(tmdb, n) : await this.mal(tmdb, n);
      titleId = at?.titleId ?? null;
    } else if (/^[0-9a-f-]{36}$/.test(id)) titleId = id;
    return titleId ? this.ref(titleId) : null;
  }

  // MARK: - Out

  /** Each title's ids on other sites, for those of `ids` the catalogue has. */
  async links(ids: string[]): Promise<Map<string, TitleLinks>> {
    const unique = [...new Set(ids)];
    const out = new Map<string, TitleLinks>();
    if (!unique.length) return out;
    const [kinds, rows] = await Promise.all([
      this.types(unique),
      this.db
        .select({ titleId: titleLinks.titleId, source: titleLinks.source, sourceId: titleLinks.sourceId, seasonId: titleLinks.seasonId })
        .from(titleLinks)
        .where(inArray(titleLinks.titleId, unique)),
    ]);
    for (const [id, type] of kinds) out.set(id, { type });
    for (const r of rows) {
      const links = r.titleId ? out.get(r.titleId) : undefined;
      if (!links) continue;
      if (r.source === (links.type === "movie" ? "tmdb_movie" : "tmdb_show")) links.tmdb = Number(r.sourceId);
      else if (r.source === "imdb") links.imdb = r.sourceId;
      else if (r.source === "tvdb") links.tvdb = Number(r.sourceId);
      // An anime site's entry for one season isn't the title's.
      else if ((r.source === "anilist" || r.source === "kitsu" || r.source === "mal") && r.seasonId === null) links[r.source] ??= Number(r.sourceId);
    }
    return out;
  }

  /** A title's entries on the anime sites, by season and where in it each starts (the whole show's first). */
  async entries(titleId: string, provider?: AnimeSite): Promise<EntryLink[]> {
    const rows = await this.db
      .select({ source: titleLinks.source, sourceId: titleLinks.sourceId, season: seasons.seasonNumber, offset: titleLinks.episodeOffset })
      .from(titleLinks)
      .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
      .where(and(eq(titleLinks.titleId, titleId), inArray(titleLinks.source, provider ? [provider] : ["anilist", "kitsu", "mal"])))
      .orderBy(asc(seasons.seasonNumber), asc(titleLinks.episodeOffset));
    const order = (e: EntryLink) => (e.season === null ? -1 : e.season > 0 ? e.season : 10_000) * 100_000 + e.offset;
    return rows
      .map((r) => ({ provider: r.source as AnimeSite, id: Number(r.sourceId), season: r.season ?? null, offset: r.offset }))
      .sort((a, b) => order(a) - order(b));
  }

  /** Each title's first entry on an anime site (the whole show's, else its earliest season's), for those that have one. */
  async firstEntries(titleIds: string[], provider: AnimeSite): Promise<Map<string, number>> {
    const unique = [...new Set(titleIds)];
    if (!unique.length) return new Map();
    const rows = await this.db
      .select({ titleId: titleLinks.titleId, sourceId: titleLinks.sourceId, season: seasons.seasonNumber, offset: titleLinks.episodeOffset })
      .from(titleLinks)
      .leftJoin(seasons, eq(seasons.id, titleLinks.seasonId))
      .where(and(eq(titleLinks.source, provider), inArray(titleLinks.titleId, unique)));
    const order = (r: { season: number | null; offset: number }) => (r.season === null ? -1 : r.season > 0 ? r.season : 10_000) * 100_000 + r.offset;
    const out = new Map<string, number>();
    for (const r of rows.sort((a, b) => order(a) - order(b))) if (r.titleId && !out.has(r.titleId)) out.set(r.titleId, Number(r.sourceId));
    return out;
  }

  /**
   * An episode as an anime site numbers it: the entry its season (and place in it) is, and
   * its number there. An entry numbering the whole show counts on from the seasons before.
   * Null when the site has no entry for it.
   */
  async episodeOn(titleId: string, provider: AnimeSite, season: number, episode: number): Promise<{ id: number; episode: number } | null> {
    const entries = await this.entries(titleId, provider);
    const own = entries.filter((e) => e.season === season && e.offset < episode).sort((a, b) => b.offset - a.offset)[0];
    if (own) return { id: own.id, episode: episode - own.offset };
    const whole = entries.find((e) => e.season === null);
    if (!whole || season < 1) return null;
    const earlier = (
      await this.db
        .select({ n: seasons.seasonNumber, count: seasons.episodeCount })
        .from(seasons)
        .where(and(eq(seasons.titleId, titleId), lt(seasons.seasonNumber, season)))
    ).filter((s) => s.n > 0);
    const absolute = earlier.reduce((sum, s) => sum + (s.count ?? 0), 0) + episode;
    return absolute > whole.offset ? { id: whole.id, episode: absolute - whole.offset } : null;
  }

  /**
   * Where an anime site's episode is in its title, numbered as the catalogue numbers it:
   * its entry's season from where the entry starts, running on into the seasons after when
   * the season is shorter than that (an entry the id list placed early); an entry for the
   * whole show counts across its seasons. An entry among the specials (season 0) stays there.
   */
  async placeEpisode(place: EntryPlace, episode: number): Promise<{ season: number; episode: number }> {
    const counts = (
      await this.db
        .select({ n: seasons.seasonNumber, count: seasons.episodeCount })
        .from(seasons)
        .where(eq(seasons.titleId, place.titleId))
        .orderBy(asc(seasons.seasonNumber))
    ).filter((s) => s.n > 0);
    let season = place.season ?? counts[0]?.n ?? 1;
    let n = place.offset + episode;
    // Specials stay specials: only the numbered seasons run on into each other.
    if (season === 0) return { season: 0, episode: n };
    for (const s of counts) {
      if (s.n < season) continue;
      // The last season, or one whose length isn't known: the episode is there.
      if (!s.count || n <= s.count || s === counts[counts.length - 1]) return { season: s.n, episode: n };
      n -= s.count;
      season = s.n + 1;
    }
    return { season, episode: n };
  }

  /**
   * An episode as TMDB numbers it. The same as the catalogue's, but for an anime numbered by
   * its seasons are grouped otherwise (see SeasonLayout).
   */
  async onTmdb(titleId: string, season: number, episode: number): Promise<{ season: number; episode: number }> {
    const layout = await storedLayout(this.db, titleId);
    return layout ? layout.tmdb(season, episode) : { season, episode };
  }

  /** TMDB's episode as the catalogue numbers it (see `onTmdb`); null when it has no place here. */
  async fromTmdb(titleId: string, season: number, episode: number): Promise<{ season: number; episode: number } | null> {
    const layout = await storedLayout(this.db, titleId);
    return layout ? layout.place(season, episode) : { season, episode };
  }

  /** Where a show's TMDB episodes are here, from its tmdb_season links (see SeasonLayout); null without any. */
  layout(titleId: string) {
    return storedLayout(this.db, titleId);
  }

  /** The catalogue's episode at a place in a show, if it's there (its season fetched). */
  async episodeAt(titleId: string, season: number, episode: number): Promise<string | null> {
    const [row] = await this.db
      .select({ id: episodes.id })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, season), eq(episodes.episodeNumber, episode)));
    return row?.id ?? null;
  }

  /** When a movie came out, or a show's episode aired ("YYYY-MM-DD"); null if the catalogue doesn't say. */
  async airDate(titleId: string, season?: number, episode?: number): Promise<string | null> {
    if (season === undefined || episode === undefined) {
      const [row] = await this.db.select({ date: titles.releaseDate }).from(titles).where(eq(titles.id, titleId));
      return row?.date ?? null;
    }
    const [row] = await this.db
      .select({ date: episodes.airDate })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(and(eq(seasons.titleId, titleId), eq(seasons.seasonNumber, season), eq(episodes.episodeNumber, episode)));
    return row?.date ?? null;
  }

  private async animeEntry<T>(pick: (ids: AnimeIds) => T | undefined): Promise<T | undefined> {
    if (!this.anime) return undefined;
    await this.anime.ready().catch((err) => log.warn("The anime id list isn't available", err));
    const found = pick(this.anime);
    // Not in the copy kept: a newer one may have it (a new anime), fetched if this one's a day old.
    if (found === undefined) this.anime.wantNewer();
    return found;
  }
}
