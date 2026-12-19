import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { ApiCache } from "../apiCache";
import { join } from "node:path";
import { logger } from "../../log";
import { SharedWork } from "../../inFlight";
import { globalFetch } from "../../net";
import { runtime } from "#runtime";

const log = logger("anime");

/**
 * Fribb/anime-lists: AniList/Kitsu/MAL/AniDB ids mapped to TMDB (which season, from which
 * episode): the only place the two sides are joined. A newer copy is fetched only when a
 * lookup misses and the one kept is a day old (`wantNewer`, the refreshAnimeIds job).
 */
export const ANIME_LIST_URL = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
const MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;

/** One anime entry (a season or cour on AniList/Kitsu) and where it sits on TMDB. */
export interface AnimeEntry {
  anilistId?: number;
  kitsuId?: number;
  malId?: number;
  anidbId?: number;
  type?: string;
  tmdbTv?: number;
  tmdbMovie?: number;
  /** TMDB season this entry's episodes live in; absent = numbered absolutely across seasons. */
  tmdbSeason?: number;
  /** TVDB season, which is what release names' "S2" usually means. */
  tvdbSeason?: number;
  /** Episodes of the TMDB season before this entry's first (e.g. Frieren S2 = TMDB S1 E29+). */
  tmdbOffset: number;
  /** Episodes of the TVDB season before this entry's first (a season in two cours: the second's). */
  tvdbOffset?: number;
}

export interface RawEntry {
  type?: string;
  anilist_id?: number;
  kitsu_id?: number;
  mal_id?: number;
  anidb_id?: number;
  /** Movies come as a list (a film split in parts maps to several); the first is the film. */
  themoviedb_id?: { tv?: number; movie?: number | number[] } | number;
  season?: { tvdb?: number; tmdb?: number };
  episode_offset?: { tmdb?: number; tvdb?: number };
}

export class AnimeIds {
  private byAnilist = new Map<number, AnimeEntry>();
  private byKitsu = new Map<number, AnimeEntry>();
  private byMal = new Map<number, AnimeEntry>();
  private byTv = new Map<number, AnimeEntry[]>();
  private byMovie = new Map<number, AnimeEntry>();
  /** A show's seasons (AniList ids, first first), by any of them. See `seasons`. */
  private seasonsByAnilist = new Map<number, number[]>();
  private loadedAt = 0;
  /** When the copy in use was downloaded (0: none yet). */
  private savedAt = 0;
  private askedNewerAt = 0;
  private loading = new SharedWork<"list", void>();
  /** When the load under way began. */
  private loadingSince?: number;
  /** Told when something needs a newer copy than the one kept (services: wakes refreshAnimeIds). */
  onStale: () => void = () => {};

  /**
   * `store` keeps the downloaded list: a file in the data folder (home server), or one in
   * the R2 bucket (cloud server, which has no disk to keep it on).
   */
  constructor(
    private readonly store: AnimeIdStore,
    private readonly fetchImpl: typeof fetch = globalFetch,
    /**
     * Whether a lookup may download the list itself when there's no copy at all (a home
     * server's first start). Not on Workers: the 10+ MB download is too much for a request,
     * so only the refreshAnimeIds job (`refresh`) fetches it there.
     */
    private readonly downloadOnLookup = true,
  ) {}

  get size() {
    return this.byAnilist.size + this.byKitsu.size;
  }

  /**
   * Loads the copy kept (read again once a day, for one another instance fetched), however
   * old: a newer one is fetched only when a lookup needs it (`wantNewer`).
   */
  ready(): Promise<void> {
    if (this.loadedAt && Date.now() - this.loadedAt < MAX_AGE_MS) return Promise.resolve();
    this.loadingSince ??= Date.now();
    return this.loading.get("list", () => this.load(this.downloadOnLookup)).finally(() => (this.loadingSince = undefined));
  }

  /**
   * `ready`, for a page: whether the list is in within `ms` of when it began to load (so a
   * page that asks at every step waits once, not at each). A load that takes longer (a home
   * server's first download) carries on in the background.
   */
  readyWithin(ms: number): Promise<boolean> {
    const list = this.ready().then(() => true, () => true);
    runtime.background(list);
    const left = (this.loadingSince ?? Date.now()) + ms - Date.now();
    return Promise.race([list, runtime.sleep(Math.max(0, left)).then(() => false)]);
  }

  /**
   * A lookup found nothing for what it asked (a new anime, a season the copy doesn't have):
   * when the copy is a day old, or there's none, the refreshAnimeIds job is asked for a
   * newer one (`onStale`). Once in 15 minutes at most.
   */
  wantNewer() {
    if (this.savedAt && Date.now() - this.savedAt < MAX_AGE_MS) return;
    if (Date.now() - this.askedNewerAt < RETRY_MS) return;
    this.askedNewerAt = Date.now();
    this.onStale();
  }

  /**
   * The refreshAnimeIds job: downloads the list when the copy kept is a day old (or there's
   * none), keeps it and loads it. What changed since the copy before: the TMDB shows and
   * films whose entries differ, so titles placed with that copy can be placed again; "all"
   * when there was none to compare with; null when nothing was downloaded.
   */
  async refresh(): Promise<AnimeChanges | null> {
    await this.ready().catch(() => {});
    if (this.savedAt && Date.now() - this.savedAt < MAX_AGE_MS) return null;
    const before = this.savedAt ? this.signatures() : null;
    const raw = await this.download();
    await this.store.write(raw);
    this.index(raw);
    this.savedAt = Date.now();
    log.info(`Anime id list refreshed: ${this.byAnilist.size} AniList / ${this.byTv.size} TMDB shows`);
    if (!before) return "all";
    const after = this.signatures();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k));
    const of = (kind: string) => changed.filter((k) => k.startsWith(`${kind}:`)).map((k) => Number(k.slice(kind.length + 1)));
    return { shows: of("tv"), movies: of("movie") };
  }

  /** Each TMDB show's and film's entries, as text to compare copies by. */
  private signatures(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [id, entries] of this.byTv) out.set(`tv:${id}`, JSON.stringify(entries));
    for (const [id, entry] of this.byMovie) out.set(`movie:${id}`, JSON.stringify(entry));
    return out;
  }

  anilist(id: number) {
    return this.byAnilist.get(id);
  }

  kitsu(id: number) {
    return this.byKitsu.get(id);
  }

  mal(id: number) {
    return this.byMal.get(id);
  }

  /** Every entry for a TMDB show, in TMDB order (season, then offset). */
  show(tmdbId: number): AnimeEntry[] {
    return this.byTv.get(tmdbId) ?? [];
  }

  movie(tmdbId: number) {
    return this.byMovie.get(tmdbId);
  }

  /**
   * The seasons of the show an AniList entry is a season of: the TV entries (TV and ONA,
   * not films, OVAs or specials) the id list maps to the same TMDB show, in TMDB order,
   * as AniList ids. The first is the show's id. Just `[anilistId]` for an entry the list
   * doesn't group (no TMDB show, or not a TV season).
   */
  seasons(anilistId: number): number[] {
    return this.seasonsByAnilist.get(anilistId) ?? [anilistId];
  }

  /** The show (its first season's AniList id) an AniList entry belongs to, and which season it is. */
  showOf(anilistId: number): { id: number; season: number } {
    const seasons = this.seasons(anilistId);
    return { id: seasons[0]!, season: seasons.indexOf(anilistId) + 1 };
  }

  /**
   * The AniList entry for a show's season `n`; the show itself for its season 1. Undefined
   * when it has no such season, or `showId` is a later season rather than the show.
   */
  seasonEntry(showId: number, n: number): number | undefined {
    const seasons = this.seasons(showId);
    return seasons[0] === showId ? seasons[n - 1] : undefined;
  }

  /** Replaces the index (also used by tests). */
  index(raw: RawEntry[]) {
    this.byAnilist.clear();
    this.byKitsu.clear();
    this.byMal.clear();
    this.byTv.clear();
    this.byMovie.clear();
    this.seasonsByAnilist.clear();
    // Downloaded data: only whole numbers in range go into TMDB paths and episode math.
    const id = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 && (v as number) < 1e9 ? (v as number) : undefined);
    const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 10_000 ? (v as number) : undefined);
    for (const r of raw) {
      if (!r || typeof r !== "object") continue;
      const tmdb = typeof r.themoviedb_id === "number" ? { tv: r.themoviedb_id } : r.themoviedb_id && typeof r.themoviedb_id === "object" ? r.themoviedb_id : {};
      // A season/offset that's present but invalid would read as "absolute numbering":
      // skip the entry rather than misplace its episodes.
      if (r.season?.tmdb !== undefined && count(r.season.tmdb) === undefined) continue;
      if (r.season?.tvdb !== undefined && count(r.season.tvdb) === undefined) continue;
      if (r.episode_offset?.tmdb !== undefined && count(r.episode_offset.tmdb) === undefined) continue;
      // An offset that's present but invalid: the entry keeps TMDB's numbers alone.
      const tvdbOffset = count(r.episode_offset?.tvdb);
      const tvdbValid = r.episode_offset?.tvdb === undefined || tvdbOffset !== undefined;
      const entry: AnimeEntry = {
        anilistId: id(r.anilist_id),
        kitsuId: id(r.kitsu_id),
        malId: id(r.mal_id),
        anidbId: id(r.anidb_id),
        type: typeof r.type === "string" ? r.type : undefined,
        tmdbTv: id(tmdb.tv),
        tmdbMovie: id(Array.isArray(tmdb.movie) ? tmdb.movie[0] : tmdb.movie),
        tmdbSeason: count(r.season?.tmdb),
        tvdbSeason: tvdbValid ? count(r.season?.tvdb) : undefined,
        tmdbOffset: count(r.episode_offset?.tmdb) ?? 0,
        tvdbOffset: tvdbOffset ?? 0,
      };
      if (entry.anilistId) this.byAnilist.set(entry.anilistId, entry);
      if (entry.kitsuId) this.byKitsu.set(entry.kitsuId, entry);
      if (entry.malId && !this.byMal.has(entry.malId)) this.byMal.set(entry.malId, entry);
      if (entry.tmdbMovie) this.byMovie.set(entry.tmdbMovie, entry);
      if (entry.tmdbTv) {
        const list = this.byTv.get(entry.tmdbTv) ?? [];
        list.push(entry);
        this.byTv.set(entry.tmdbTv, list);
      }
    }
    for (const list of this.byTv.values()) {
      list.sort((a, b) => (a.tmdbSeason ?? 0) - (b.tmdbSeason ?? 0) || a.tmdbOffset - b.tmdbOffset);
      const seasons = [...new Set(list.filter(isTvSeason).map((e) => e.anilistId!))];
      if (seasons.length > 1) for (const id of seasons) this.seasonsByAnilist.set(id, seasons);
    }
    this.loadedAt = Date.now();
  }

  private async load(downloadIfMissing: boolean) {
    let stored = await this.store.read().catch(() => null);
    if (!stored && downloadIfMissing) {
      try {
        const raw = await this.download();
        await this.store.write(raw);
        stored = { savedAt: Date.now(), raw };
      } catch (err) {
        log.warn("Couldn't download the anime id list", err);
      }
    }
    // Nothing kept yet (and not ours to download, or GitHub unreachable): the
    // refreshAnimeIds job is asked for it; lookups try the store again in 15 minutes.
    if (!stored) {
      this.loadedAt = Date.now() - MAX_AGE_MS + RETRY_MS;
      this.wantNewer();
      return;
    }
    this.savedAt = stored.savedAt;
    this.index(stored.raw);
    log.info(`Anime id list: ${this.byAnilist.size} AniList / ${this.byTv.size} TMDB shows`);
  }

  /** The list, cut down to the fields `index` reads (about a fifth of its 10+ MB). */
  private async download(): Promise<RawEntry[]> {
    const res = await this.fetchImpl(ANIME_LIST_URL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`anime-lists: HTTP ${res.status}`);
    const parsed = (await res.json()) as unknown;
    if (!Array.isArray(parsed) || parsed.length < 1000) throw new Error("anime-lists: unexpected content");
    return (parsed as RawEntry[]).map((r) => ({
      anilist_id: r.anilist_id,
      kitsu_id: r.kitsu_id,
      mal_id: r.mal_id,
      anidb_id: r.anidb_id,
      type: r.type,
      themoviedb_id: r.themoviedb_id,
      season: r.season,
      episode_offset: r.episode_offset,
    }));
  }
}

/** Entry types that are a show's seasons; films, OVAs and specials stay titles of their own. */
const SEASON_TYPES = new Set(["TV", "ONA"]);

/** A TV season (or cour) of its TMDB show, on AniList: what `seasons` groups. */
function isTvSeason(e: AnimeEntry): boolean {
  return !!e.anilistId && !!e.tmdbTv && e.tmdbSeason !== 0 && (e.type === undefined || SEASON_TYPES.has(e.type));
}

/** What a newer copy changed: TMDB's shows and films whose entries differ, or "all" (no copy before). */
export type AnimeChanges = { shows: number[]; movies: number[] } | "all";

/** Where the downloaded anime id list is kept between starts. */
export interface AnimeIdStore {
  read(): Promise<{ savedAt: number; raw: RawEntry[] } | null>;
  write(raw: RawEntry[]): Promise<void>;
}

/** A file in the data folder (home server). */
export function fileAnimeIdStore(cacheDir: string): AnimeIdStore {
  const file = join(cacheDir, "anime-ids.json");
  return {
    async read() {
      if (!existsSync(file)) return null;
      try {
        return { savedAt: statSync(file).mtimeMs, raw: JSON.parse(readFileSync(file, "utf8")) as RawEntry[] };
      } catch {
        rmSync(file, { force: true }); // unreadable: the next load downloads it again
        return null;
      }
    },
    async write(raw) {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(raw));
      renameSync(`${file}.tmp`, file);
    },
  };
}

/** What the R2 bucket's key-value side needs (images/store.ts's ImageStore). */
interface FileStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: ReadableStream | Uint8Array } | null>;
}

/**
 * One file in the R2 bucket (cloud server), with when it was downloaded. Until one is
 * there, the copy the database's cache kept before is read (`before`).
 * TODO(next release): drop `before`, with api_cache.
 */
export function bucketAnimeIdStore(files: FileStore, before?: AnimeIdStore): AnimeIdStore {
  const key = "data/anime-ids.json";
  return {
    async read() {
      const file = await files.get(key);
      if (!file) return (await before?.read()) ?? null;
      const kept = JSON.parse(await new Response(file.body).text()) as { savedAt?: number; raw?: RawEntry[] };
      return Array.isArray(kept.raw) && typeof kept.savedAt === "number" ? { savedAt: kept.savedAt, raw: kept.raw } : null;
    },
    write: (raw) => files.put(key, new TextEncoder().encode(JSON.stringify({ savedAt: Date.now(), raw })), "application/json"),
  };
}

/** The shared cache in the database (cloud server, before the R2 bucket). */
export function cachedAnimeIdStore(cache: ApiCache): AnimeIdStore {
  const key = "anime-ids:list";
  return {
    async read() {
      const entry = await cache.read(key);
      return entry ? { savedAt: entry.fetchedAt, raw: entry.value as RawEntry[] } : null;
    },
    write: (raw) => cache.write(key, raw),
  };
}

