import { and, eq, inArray, like, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db";
import { railItems, rails } from "../db/schema";
import { logger } from "../log";
import type { TitleCard } from "./service";

const log = logger("rails");
const HOUR = 60 * 60_000;

/** How long a rail stands before the job puts it together again (the job runs this often). */
export const RAIL_EVERY_MS = 6 * HOUR;

/**
 * Rails built by this time are due at a run at `now`. A run comes every RAIL_EVERY_MS, so
 * one built a little into the last run is due at this one, not a run later.
 */
export const railsDueIfBuiltBy = (now: number) => now - RAIL_EVERY_MS + HOUR;

/** Whether a rail built at `builtAt` is due at a run at `now`. */
export const railDue = (builtAt: number | undefined, now: number) => builtAt === undefined || builtAt <= railsDueIfBuiltBy(now);

/**
 * Everyone's rails, by type: each built once (with the region where TMDB's answer depends
 * on it) and picked by every page that shows it (serviceV2.ts's pages). `title` is the
 * rail's own name; a page may call it something else ("Trending Movies" on Home).
 */
export const GENERAL_RAILS = {
  "movie:trending": { title: "Trending" },
  "movie:new": { title: "New Movies", regional: true },
  "movie:latest": { title: "Latest Releases", regional: true },
  "movie:inTheaters": { title: "New in Theaters", regional: true },
  "movie:popular": { title: "Popular" },
  "movie:topRated": { title: "Top Rated" },
  "show:trending": { title: "Trending" },
  "show:latestEpisodes": { title: "Latest Episodes" },
  "show:new": { title: "New Shows" },
  "show:popular": { title: "Popular" },
  "show:topRated": { title: "Top Rated" },
  "show:comingSoon": { title: "Coming Soon" },
  "anime:trending": { title: "Trending", more: "trending" },
  "anime:new": { title: "New Anime" },
  // The Anime tab's AniList lists ("anime:season", "anime:latest", …) are added by the builder: their names change with the season.
} as const satisfies Record<string, { title: string; regional?: boolean; more?: string }>;
export type GeneralRail = keyof typeof GENERAL_RAILS;

/** A general rail's key, with the region where it has one. */
export function railKey(rail: string, region: string): string {
  return (GENERAL_RAILS as Record<string, { regional?: boolean }>)[rail]?.regional ? `${rail}:${region}` : rail;
}

/** A person's rails' keys start with this. */
export const userRailPrefix = (userId: string) => `user:${userId}:`;

/** A rail as the job puts it together: its cards in order (each with its badge); null when its source failed. */
export interface BuiltRail {
  key: string;
  title: string;
  more?: string;
  seedId?: string;
  items: TitleCard[] | null;
}

/** When each of these rails was last built (missing: never). */
export async function builtAt(db: Db, keys: string[]): Promise<Map<string, number>> {
  if (!keys.length) return new Map();
  const rows = await db.select({ key: rails.key, builtAt: rails.builtAt }).from(rails).where(inArray(rails.key, keys));
  return new Map(rows.map((r) => [r.key, r.builtAt]));
}

/** Keeps rails, replacing what they had; one whose source failed (null) keeps what it had. */
export async function keepRails(db: Db, built: BuiltRail[], owner: string | null = null, now = Date.now()): Promise<{ kept: number; failed: string[] }> {
  const failed = built.filter((r) => r.items === null).map((r) => r.key);
  await db.transaction(async (tx) => {
    for (const rail of built) {
      if (!rail.items) continue;
      const row = { owner, title: rail.title, more: rail.more ?? null, seedId: rail.seedId ?? null, builtAt: now };
      await tx.insert(rails).values({ key: rail.key, ...row }).onConflictDoUpdate({ target: rails.key, set: row });
      await tx.delete(railItems).where(eq(railItems.railKey, rail.key));
      const items = onceEach(rail.items).map((c, position) => ({ railKey: rail.key, position, titleId: c.ref, badge: c.badge ?? null }));
      if (items.length) await tx.insert(railItems).values(items);
    }
  });
  if (failed.length) log.warn(`Rails ${failed.join(", ")} failed; kept as they were`);
  return { kept: built.length - failed.length, failed };
}

/** A person's rails, all put together again: the ones they no longer have go. */
export async function keepUserRails(db: Db, userId: string, built: BuiltRail[], now = Date.now()) {
  const keys = built.map((r) => r.key);
  await db.delete(rails).where(and(eq(rails.owner, userId), keys.length ? notInArray(rails.key, keys) : sql`true`));
  return keepRails(db, built, userId, now);
}

/** Regional rails of regions no household is in any more. */
export async function dropRegions(db: Db, keep: string[]) {
  const regional = Object.entries(GENERAL_RAILS).filter(([, r]) => (r as { regional?: boolean }).regional).map(([k]) => k);
  for (const rail of regional) {
    const live = keep.map((region) => `${rail}:${region}`);
    await db.delete(rails).where(and(like(rails.key, `${rail}:%`), live.length ? notInArray(rails.key, live) : sql`true`));
  }
}

function onceEach(cards: TitleCard[]): TitleCard[] {
  const seen = new Set<string>();
  return cards.filter((c) => !seen.has(c.ref) && !!seen.add(c.ref));
}
