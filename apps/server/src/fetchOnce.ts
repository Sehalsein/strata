import { runtime } from "#runtime";
import { SharedWork } from "./inFlight";
import type { LeaseStore } from "./leases";
import { logger } from "./log";

const log = logger("fetch");

/** What the database holds for a key, and whether it's recent enough to use as it is. */
export interface Stored<T> {
  value: T;
  fresh: boolean;
}

export interface FetchSteps<T> {
  /** What the database holds now, if anything. */
  read: () => Promise<Stored<T> | undefined>;
  /** Fetches from outside (TMDB) and writes the database: once it resolves, `read` finds it. */
  fetch: () => Promise<T>;
}

export interface FetchOnceOptions {
  /** How long a fetch holds its key before another request may take it over. Longer than a fetch takes. */
  leaseMs?: number;
  /** How often a request waiting on another's fetch looks again. */
  pollMs?: number;
  /** How long a request waits on another's fetch before fetching itself. */
  waitMs?: number;
  /** Whether callers in this process may join work another started (default: the runtime's rule, see inFlight.ts). */
  shareInFlight?: boolean;
}

/**
 * Values kept in the database and fetched from outside when missing or old, fetched once
 * however many ask at the same moment: callers in one server share one go, and across the
 * servers sharing the database the one holding the key's lease fetches. A caller gets:
 * - what's stored, if it's fresh;
 * - what's stored, at once, if it's old: whoever takes the lease refreshes it in the
 *   background, and if that fails the lease is kept until it lapses, so a failing source
 *   isn't asked again on every request;
 * - with nothing stored, what it fetched if it took the lease. Otherwise another request
 *   is fetching: it looks again every `pollMs`, takes the lease if it comes free (that
 *   fetch failed), and after `waitMs` fetches itself: twice is better than never.
 */
export class FetchOnce {
  private readonly running: SharedWork<string, unknown>;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly waitMs: number;

  constructor(
    private readonly leases: LeaseStore,
    options: FetchOnceOptions = {},
  ) {
    this.running = new SharedWork({ shareInFlight: options.shareInFlight });
    this.leaseMs = options.leaseMs ?? 30_000;
    this.pollMs = options.pollMs ?? 200;
    this.waitMs = options.waitMs ?? 2_000;
  }

  get<T>(key: string, steps: FetchSteps<T>): Promise<T> {
    return this.running.get(key, () => this.run(key, steps)) as Promise<T>;
  }

  private async run<T>(key: string, steps: FetchSteps<T>): Promise<T> {
    const stored = await steps.read();
    if (stored?.fresh) return stored.value;
    if (stored) {
      const holder = await this.take(key);
      if (holder) runtime.background(this.refresh(key, holder, steps));
      return stored.value;
    }
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      const holder = await this.take(key);
      if (holder) return this.fetchHolding(key, holder, steps);
      if (Date.now() >= deadline) {
        log.debug(`Still waiting on another fetch of ${key}: fetching it too`);
        return steps.fetch();
      }
      await runtime.sleep(this.pollMs);
      const written = await steps.read();
      if (written) return written.value;
    }
  }

  /** A holder name for the lease on `key` if it was free, else null. */
  private async take(key: string): Promise<string | null> {
    const holder = crypto.randomUUID();
    return (await this.leases.acquire(key, holder, this.leaseMs)) ? holder : null;
  }

  /**
   * Nothing stored: fetch, then let the key go, whether it worked or not, so a waiter may
   * try. It looks once more first: another server may have written it and let the key go
   * between this one's look and its taking the key.
   */
  private async fetchHolding<T>(key: string, holder: string, { read, fetch }: FetchSteps<T>): Promise<T> {
    try {
      const written = await read();
      return written?.fresh ? written.value : await fetch();
    } finally {
      await this.leases.release(key, holder).catch((err) => log.warn(`Couldn't release ${key}`, err));
    }
  }

  /**
   * Something old stored: refresh it, unless another server just has. If that fails, keep
   * the lease, so nobody asks again until it lapses.
   */
  private async refresh<T>(key: string, holder: string, { read, fetch }: FetchSteps<T>): Promise<void> {
    try {
      if (!(await read())?.fresh) await fetch();
    } catch (err) {
      log.warn(`Refreshing ${key} failed: keeping what's stored`, err);
      return;
    }
    await this.leases.release(key, holder).catch((err) => log.warn(`Couldn't release ${key}`, err));
  }
}
