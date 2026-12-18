import { sql } from "drizzle-orm";
import { rowsOf, type Db } from "./db";

/**
 * Short leases on keys, so that of the requests needing the same work done at once (a
 * title fetched from TMDB, a list refreshed), one does it while the rest wait for it or
 * make do with what's stored. A lease lapses by itself, so a holder that dies holds
 * nobody up for long.
 *
 * Any store will do that can, in one step, set a key nobody holds and say whether it did:
 * - Postgres, the server's own database (PGlite, Neon, DATABASE_URL): `PostgresLeases`;
 * - Redis: `SET key holder NX PX ttl`, and to release, a script deleting the key only if
 *   it still holds `holder`;
 * - a server on its own, nothing shared: `MemoryLeases`.
 * Not Workers KV: it can't set only if absent, and a write takes up to a minute to be seen
 * everywhere, so two requests could both think they hold a key.
 */
export interface LeaseStore {
  /**
   * Takes `key` for `holder` for `ttlMs`, if nobody holds it or their lease has lapsed.
   * Of any number of callers at once, from any server, at most one is told true.
   */
  acquire(key: string, holder: string, ttlMs: number): Promise<boolean>;
  /** Lets `key` go if `holder` still holds it, so the next caller needn't wait for it to lapse. */
  release(key: string, holder: string): Promise<void>;
}

/**
 * Leases in the `fetch_leases` table. A row whose `until` has passed is free: taking it
 * overwrites it. Times are the database's, so servers whose clocks differ still agree.
 */
export class PostgresLeases implements LeaseStore {
  constructor(private readonly db: Db) {}

  async acquire(key: string, holder: string, ttlMs: number): Promise<boolean> {
    // On a conflict, Postgres locks the row and checks `WHERE` against the committed row,
    // so of two servers racing for a lapsed lease only one gets a row back.
    const rows = rowsOf(
      await this.db.execute(sql`
        INSERT INTO fetch_leases (key, holder, until)
        VALUES (${key}, ${holder}, now() + ${ttlMs}::double precision * interval '1 millisecond')
        ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
          WHERE fetch_leases.until <= now()
        RETURNING key`),
    );
    return rows.length > 0;
  }

  async release(key: string, holder: string): Promise<void> {
    await this.db.execute(sql`DELETE FROM fetch_leases WHERE key = ${key} AND holder = ${holder}`);
  }
}

/** Leases in this process only: for a server that shares its database with no other, and tests. */
export class MemoryLeases implements LeaseStore {
  private readonly held = new Map<string, { holder: string; until: number }>();

  async acquire(key: string, holder: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const lease = this.held.get(key);
    if (lease && lease.until > now) return false;
    this.held.set(key, { holder, until: now + ttlMs });
    return true;
  }

  async release(key: string, holder: string): Promise<void> {
    if (this.held.get(key)?.holder === holder) this.held.delete(key);
  }
}
