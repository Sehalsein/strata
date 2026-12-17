import { eq, lt } from "drizzle-orm";
import type { Db } from "../db";
import { apiCache } from "../db/schema";
import { logger } from "../log";
import { SharedWork } from "../inFlight";
import { runtime } from "#runtime";
import type { EdgeCache } from "../runtime/types";

const log = logger("cache");

export interface CacheOptions {
  /** Answers younger than this are used as they are. */
  ttl: number;
  /**
   * Older answers, up to this age, are used at once while a fresh one is fetched behind
   * them, so a page never waits on a service for data it already has. Default 30 days.
   */
  maxStale?: number;
  /** How long a "doesn't exist" answer (see `missing`) is remembered. Default: not at all. */
  missingTtl?: number;
  /** Whether an error means "doesn't exist" (TMDB's 404), worth remembering. */
  missing?: (err: unknown) => boolean;
  /** After a failed fetch, the same key isn't tried again for this long. Default 60 s. */
  backoff?: number;
}

interface Entry {
  fetchedAt: number;
  value: unknown;
}

/** What's stored for a lookup that found nothing. */
interface Missing {
  __missing: true;
  message: string;
}

const MEMO_ENTRIES = 600;
const DAY = 24 * 60 * 60_000;

/**
 * Every outside service's answers (TMDB, OMDb, AniList, Kitsu…), kept in the database
 * (`api_cache`), so they survive restarts and are shared by every server on the same
 * database, with the most used held in memory. On Workers, whose instances rarely live
 * long enough for memory to help, a copy in the data center (`runtime.edgeCache`) is read
 * before the database. Identical lookups in flight share one request; stale answers are
 * served at once and refreshed behind; failures back off; "not found" can be remembered too.
 */
export class ApiCache {
  private memo = new Map<string, Entry>();
  /** Fetches under way, joined by anyone asking for the same key meanwhile. */
  private inflight = new SharedWork<string, unknown>();
  private failedAt = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly edge: EdgeCache | null = runtime.edgeCache ?? null,
  ) {}

  /** The answer for `key`: cached when fresh enough, else from `fetch` (stored as returned). */
  async get<T>(key: string, options: CacheOptions, fetch: () => Promise<T>): Promise<T> {
    // A "doesn't exist" answer expires sooner than a found one: the stricter bound decides
    // when a data center's copy is checked against the database.
    const entry = await this.read(key, { freshFor: Math.min(options.ttl, options.missingTtl ?? Infinity) });
    const age = entry ? Date.now() - entry.fetchedAt : Infinity;
    if (entry && isMissing(entry.value)) {
      if (age < (options.missingTtl ?? 0)) throw new CachedMissing(entry.value.message);
    } else if (entry && age < options.ttl) {
      return entry.value as T;
    } else if (entry && age < (options.maxStale ?? 30 * DAY)) {
      if (!this.inflight.running(key) && !this.backingOff(key, options)) {
        runtime.background(this.inflight.get(key, () => this.fetch(key, options, fetch))); // a failed refresh keeps the old copy
      }
      return entry.value as T;
    }
    if (!this.inflight.running(key) && this.backingOff(key, options)) throw new Error("The service didn't answer a moment ago; try again shortly.");
    return this.inflight.get(key, () => this.fetch(key, options, fetch)) as Promise<T>;
  }

  /**
   * Reads a cached answer, if any: from memory, then the data center's copy (Workers),
   * then the database. A data-center copy is checked against the database (its
   * `fetched_at` only, a few bytes) unless it's younger than `freshFor`, since another data
   * center may have refreshed it. `edge: false` skips the data-center copy, for values
   * changed in place (a counter) that it would hold back.
   */
  async read(key: string, opts: { freshFor?: number; edge?: boolean } = {}): Promise<Entry | null> {
    const edge = opts.edge === false ? null : this.edge;
    const fresh = (entry: Entry) => opts.freshFor !== undefined && Date.now() - entry.fetchedAt < opts.freshFor;
    let near = this.memo.get(key) ?? null;
    // This instance's memory is used as it is, unless it may hold a data center's old copy
    // and the caller needs a fresh answer.
    if (near && (!edge || opts.freshFor === undefined || fresh(near))) return this.remember(key, near);
    if (!near && edge) {
      const copy = await edge.get(key).catch(() => null);
      if (copy) near = { fetchedAt: copy.fetchedAt, value: JSON.parse(copy.json) };
    }
    if (near) {
      if (fresh(near)) return this.remember(key, near);
      const [newer] = await this.db.select({ fetchedAt: apiCache.fetchedAt }).from(apiCache).where(eq(apiCache.key, key));
      if (!newer || newer.fetchedAt <= near.fetchedAt) return this.remember(key, near);
    }
    const [row] = await this.db.select().from(apiCache).where(eq(apiCache.key, key));
    if (!row) return null;
    if (edge) runtime.background(edge.put(key, { fetchedAt: row.fetchedAt, json: row.json }));
    return this.remember(key, { fetchedAt: row.fetchedAt, value: JSON.parse(row.json) });
  }

  /** Stores an answer (`edge: false`: not in the data center's copy; see `read`). */
  async write(key: string, value: unknown, opts: { edge?: boolean } = {}): Promise<void> {
    const fetchedAt = Date.now();
    const json = JSON.stringify(value);
    this.remember(key, { fetchedAt, value });
    try {
      await this.db.insert(apiCache).values({ key, json, fetchedAt }).onConflictDoUpdate({ target: apiCache.key, set: { json, fetchedAt } });
    } catch (err) {
      log.warn(`Couldn't store ${key}`, err);
    }
    if (opts.edge !== false && this.edge) runtime.background(this.edge.put(key, { fetchedAt, json }));
  }

  /** Drops answers older than `maxAge`. Returns how many. */
  async prune(maxAge = 30 * DAY): Promise<number> {
    this.memo.clear();
    const gone = await this.db.delete(apiCache).where(lt(apiCache.fetchedAt, Date.now() - maxAge)).returning({ key: apiCache.key });
    return gone.length;
  }

  private async fetch<T>(key: string, options: CacheOptions, fetch: () => Promise<T>): Promise<T> {
    {
      try {
        const value = await fetch();
        this.failedAt.delete(key);
        await this.write(key, value);
        return value;
      } catch (err) {
        if (options.missing?.(err) && options.missingTtl) {
          await this.write(key, { __missing: true, message: (err as Error).message } satisfies Missing);
        } else {
          this.failedAt.delete(key);
          this.failedAt.set(key, Date.now());
          if (this.failedAt.size > 2_000) this.failedAt.delete(this.failedAt.keys().next().value!);
        }
        throw err;
      }
    }
  }

  private backingOff(key: string, options: CacheOptions): boolean {
    const at = this.failedAt.get(key);
    return at !== undefined && Date.now() - at < (options.backoff ?? 60_000);
  }

  private remember(key: string, entry: Entry): Entry {
    this.memo.delete(key);
    this.memo.set(key, entry);
    if (this.memo.size > MEMO_ENTRIES) this.memo.delete(this.memo.keys().next().value!);
    return entry;
  }
}

/** A remembered "doesn't exist" answer. */
export class CachedMissing extends Error {}

function isMissing(value: unknown): value is Missing {
  return typeof value === "object" && value !== null && (value as Missing).__missing === true;
}

/**
 * The cache v2 is given (its TMDB client): none. The catalogue, refreshed by its links'
 * `refresh_after`, is what replaces api_cache, so anything of v2's that still asks the
 * cache is a mistake, and fails loudly rather than quietly reading or filling it.
 */
export class NoApiCache extends ApiCache {
  constructor() {
    super(null as unknown as Db, null);
  }
  override get<T>(key: string): Promise<T> {
    return Promise.reject(new Error(`v2 doesn't use api_cache (asked for ${key})`));
  }
  override read(key: string): Promise<Entry | null> {
    return Promise.reject(new Error(`v2 doesn't use api_cache (asked for ${key})`));
  }
  override write(key: string): Promise<void> {
    return Promise.reject(new Error(`v2 doesn't use api_cache (asked to keep ${key})`));
  }
  override async prune(): Promise<number> {
    return 0;
  }
}
