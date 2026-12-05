import { eq, lt, or, and, isNull, sql } from "drizzle-orm";
import type { Db } from "./db";
import { authAttempts } from "./db/schema";

export interface ThrottleRule {
  /** Failures allowed within `windowMs` before the key is locked. */
  limit: number;
  windowMs: number;
  /** How long a key stays locked once over the limit. */
  lockMs: number;
}

const MINUTE = 60_000;

/** Wrong passwords for one account from one address: the usual brute-force lock. */
export const LOGIN_PER_USER_ADDRESS: ThrottleRule = { limit: 10, windowMs: 15 * MINUTE, lockMs: 15 * MINUTE };
/**
 * Wrong passwords for one account from anywhere (guessing spread over many addresses).
 * Higher, so a stranger guessing from one place locks out themselves, not the owner.
 */
export const LOGIN_PER_USER: ThrottleRule = { limit: 50, windowMs: 15 * MINUTE, lockMs: 15 * MINUTE };
/** Wrong passwords from one address, whatever the account (spraying many accounts). */
export const LOGIN_PER_ADDRESS: ThrottleRule = { limit: 30, windowMs: 15 * MINUTE, lockMs: 15 * MINUTE };
/** Wrong profile PINs from one signed-in device. */
export const PIN_PER_SESSION: ThrottleRule = { limit: 5, windowMs: 15 * MINUTE, lockMs: 15 * MINUTE };
/** Password-less joins and TV codes started from one address (counted on every try). */
export const STARTS_PER_ADDRESS: ThrottleRule = { limit: 10, windowMs: 10 * MINUTE, lockMs: 10 * MINUTE };
/** Wrong setup codes from one address. */
export const SETUP_PER_ADDRESS: ThrottleRule = { limit: 10, windowMs: 15 * MINUTE, lockMs: 60 * MINUTE };
/**
 * Release searches by one household (the server's stream addon is shared by all): plenty
 * for browsing, not for scraping.
 */
export const SEARCHES_PER_HOUSEHOLD: ThrottleRule = { limit: 300, windowMs: 60 * MINUTE, lockMs: 30 * MINUTE };
/** Playback problem reports one person's apps send in an hour: enough for a bad evening, not to flood the admins' list. */
export const PLAY_REPORTS_PER_USER: ThrottleRule = { limit: 30, windowMs: 60 * MINUTE, lockMs: 60 * MINUTE };
/** Releases one household's discovery adds to its TorBox in a day. */
export const ADDS_PER_HOUSEHOLD: ThrottleRule = { limit: 60, windowMs: 24 * 60 * MINUTE, lockMs: 60 * MINUTE };

/** Over a usage limit: answered as 429 with when to try again. */
export class RateLimitError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

/**
 * Counts failed attempts per key in the database, so every server sharing it sees the
 * same counts and a restart doesn't reset them.
 */
export class Throttle {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds until `key` may try again; 0 when it may now. */
  async retryAfter(key: string): Promise<number> {
    const [row] = await this.db.select().from(authAttempts).where(eq(authAttempts.key, key));
    const wait = (row?.lockedUntil ?? 0) - this.now();
    return wait > 0 ? wait : 0;
  }

  /** Records a failure. Returns the lock's remaining time if this one locked the key. */
  async fail(key: string, rule: ThrottleRule): Promise<number> {
    const now = this.now();
    const [row] = await this.db.select().from(authAttempts).where(eq(authAttempts.key, key));
    const fresh = !row || now - row.windowStart > rule.windowMs;
    const failures = fresh ? 1 : row.failures + 1;
    const lockedUntil = failures >= rule.limit ? now + rule.lockMs : (row?.lockedUntil ?? null);
    const values = { key, failures: failures >= rule.limit ? 0 : failures, windowStart: fresh || failures >= rule.limit ? now : row!.windowStart, lockedUntil };
    await this.db.insert(authAttempts).values(values).onConflictDoUpdate({ target: authAttempts.key, set: values });
    return lockedUntil && lockedUntil > now ? lockedUntil - now : 0;
  }

  /**
   * Takes one attempt at `key` before it is checked, in a single statement, so attempts made
   * at the same moment (on one server or several) can't all slip in under the limit before
   * any of them is counted. `wait` is 0 when this attempt may go ahead, otherwise how long
   * until the key may try again; `left` is how many more may go ahead after this one. The
   * `limit`-th attempt in a window still goes ahead (with none left) and locks the key for
   * any after it; `reset` clears the count once an attempt succeeds.
   */
  async take(key: string, rule: ThrottleRule): Promise<{ wait: number; left: number }> {
    const now = this.now();
    const lockAt = now + rule.lockMs;
    const t = authAttempts;
    const locked = sql`coalesce(${t.lockedUntil}, 0) > ${now}`;
    // A new window: the last one ran out, or its lock did.
    const fresh = sql`(${now} - ${t.windowStart} > ${rule.windowMs} or ${t.lockedUntil} is not null)`;
    const [row] = await this.db
      .insert(t)
      .values({ key, failures: 1, windowStart: now, lockedUntil: rule.limit <= 1 ? lockAt : null })
      .onConflictDoUpdate({
        target: t.key,
        set: {
          // While locked every attempt still counts, so one over the limit is told apart
          // from the one that reached it.
          failures: sql`case when ${locked} then ${t.failures} + 1 when ${fresh} then 1 else ${t.failures} + 1 end`,
          windowStart: sql`case when ${locked} then ${t.windowStart} when ${fresh} then ${now} else ${t.windowStart} end`,
          lockedUntil: sql`case when ${locked} then ${t.lockedUntil} when ${fresh} then ${rule.limit <= 1 ? lockAt : null} when ${t.failures} + 1 >= ${rule.limit} then ${lockAt} else null end`,
        },
      })
      .returning({ failures: t.failures, lockedUntil: t.lockedUntil });
    const failures = row?.failures ?? 1;
    if (failures <= rule.limit) return { wait: 0, left: rule.limit - failures };
    return { wait: Math.max(1, (row?.lockedUntil ?? lockAt) - now), left: 0 };
  }

  /**
   * Counts one use of something limited (not a failure): throws RateLimitError when `key`
   * is over its limit, saying what was limited.
   */
  async spend(key: string, rule: ThrottleRule, what: string): Promise<void> {
    const wait = await this.retryAfter(key);
    if (wait) throw new RateLimitError(`${what} Try again in ${minutesText(wait)}.`, wait);
    await this.fail(key, rule);
  }

  /** Forgets `key`'s failures (a successful attempt). */
  async reset(key: string) {
    await this.db.delete(authAttempts).where(eq(authAttempts.key, key));
  }

  /** Drops rows whose window and lock have both passed. */
  async prune(maxAge = 24 * 60 * MINUTE) {
    const cutoff = this.now() - maxAge;
    await this.db.delete(authAttempts).where(and(lt(authAttempts.windowStart, cutoff), or(isNull(authAttempts.lockedUntil), lt(authAttempts.lockedUntil, this.now()))));
  }
}

/** "12 minutes", "1 minute". */
function minutesText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** "Try again in 12 minutes." */
export function retryMessage(ms: number): string {
  return `Too many attempts. Try again in ${minutesText(ms)}.`;
}
