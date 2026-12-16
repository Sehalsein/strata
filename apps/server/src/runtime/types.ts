import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

/**
 * What differs between where the server runs: Bun (the home server, the cloud
 * container) and Cloudflare Workers (the cloud server). `#runtime` resolves to one
 * implementation per build (package.json "imports": the `workerd` condition picks
 * workers.ts; everything else bun.ts).
 */
export interface Runtime {
  name: "bun" | "workers";
  sleep(ms: number): Promise<void>;
  /**
   * Work that goes on after the response (a sync after a key is saved, a job someone
   * started). Bun just lets it run; Workers end a request's work once it has answered, so
   * there the request is kept open until the work is done (src/worker.ts).
   */
  background(task: Promise<unknown>): void;
  /** Argon2id, PHC string ("$argon2id$v=19$m=…"): either runtime verifies the other's. */
  hashPassword(password: string): Promise<string>;
  verifyPassword(password: string, hash: string): Promise<boolean>;
  /** The filename parser's WebAssembly module (synchronous: parsing is). */
  anitomyWasm(): WebAssembly.Module;
  /** A Postgres client for `target` (see db/index.ts). */
  openClient(target: string): Promise<DbClient>;
  /**
   * A copy of cached service answers kept in the data center running the request, read
   * before the database (Workers' Cache API). None on Bun: one long-lived process keeps
   * what it reads in memory. See catalog/apiCache.ts.
   */
  edgeCache?: EdgeCache;
}

/** Cached service answers by key, as `api_cache` stores them (catalog/apiCache.ts). */
export interface EdgeCache {
  get(key: string): Promise<{ fetchedAt: number; json: string } | null>;
  put(key: string, entry: { fetchedAt: number; json: string }): Promise<void>;
}

export interface DbClient {
  db: PgDatabase<PgQueryResultHKT, Record<string, unknown>>;
  kind: "bundled" | "server";
  close(): Promise<void>;
  dump?(path: string): Promise<void>;
}
