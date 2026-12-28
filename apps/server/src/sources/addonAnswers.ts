// Stream add-ons' answers, kept in the data center's cache (runtime.edgeCache: Workers' Cache
// API) so the cloud server doesn't ask every add-on again for each lookup. Workers run many
// short-lived instances, so discovery's own memory is nearly always empty; without this,
// opening an episode asked every add-on afresh through the relay (net.ts), and services that
// count requests per address (Torrentio, ElfHosted's public add-ons) turn busy addresses away.
// None on Bun: one long-lived process keeps its answers in memory (Discovery's sourceCache).
import { createHash } from "node:crypto";
import { runtime } from "#runtime";
import { logger } from "../log";
import type { EdgeCache } from "../runtime/types";
import type { AddonStream, StreamAddon } from "./addons";

const log = logger("discovery");

/**
 * How long an add-on's answer stays good. An episode's releases keep coming for its first
 * days (the first web release, then better encodes, repacks, other languages) and seldom after
 * its first month. A link's TorBox hint (the ⚡) ages too, but a torrent's cache state is asked
 * of TorBox on every lookup.
 */
export const FRESH_MS = {
  /** Aired in the last few days, not yet, or not known. */
  recent: 20 * 60_000,
  /** Aired in the last month. */
  month: 6 * 3_600_000,
  older: 3 * 24 * 3_600_000,
};

const DAY_MS = 24 * 3_600_000;

/** How long an answer for an episode or movie released on `airDate` ("YYYY-MM-DD") stays good. */
export function freshFor(airDate: string | null, now: number): number {
  const aired = airDate ? Date.parse(airDate) : NaN;
  if (!Number.isFinite(aired)) return FRESH_MS.recent;
  const days = (now - aired) / DAY_MS;
  if (days < 3) return FRESH_MS.recent;
  if (days < 30) return FRESH_MS.month;
  return FRESH_MS.older;
}

/** What one lookup knows about its title, for the answers it asks for. */
export interface AnswerContext {
  /** When the episode aired or the movie came out, looked up only if a kept answer's age needs it. */
  airDate(): Promise<string | null>;
  /** Ask the add-ons again, whatever's kept (Choose Source's Refresh). */
  fresh: boolean;
  /** Only an answer kept this recently will do (a link about to be played, tied to the address that asked for it). */
  maxAgeMs?: number;
}

export class AddonAnswers {
  constructor(
    private readonly edge: EdgeCache | null = runtime.edgeCache ?? null,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * `addon`'s streams for `type`/`id`: its kept answer while that's fresh, else `ask()`'s,
   * kept for the next lookup. A failure isn't kept; an empty answer only briefly.
   */
  async streams(addon: StreamAddon, type: "movie" | "series", id: string, context: AnswerContext, ask: () => Promise<AddonStream[]>): Promise<AddonStream[]> {
    const edge = this.edge;
    if (!edge) return ask();
    const key = answerKey(addon, type, id);
    if (!context.fresh) {
      const kept = await edge.get(key).catch((err) => (log.warn("Reading a kept add-on answer failed", err), null));
      if (kept && (await this.stillFresh(kept.fetchedAt, kept.json, context))) return JSON.parse(kept.json) as AddonStream[];
    }
    const fetchedAt = this.now();
    const streams = await ask();
    runtime.background(edge.put(key, { fetchedAt, json: JSON.stringify(streams) }).catch((err) => log.warn("Keeping an add-on answer failed", err)));
    return streams;
  }

  private async stillFresh(fetchedAt: number, json: string, context: AnswerContext): Promise<boolean> {
    const age = this.now() - fetchedAt;
    if (age < 0) return false;
    if (context.maxAgeMs !== undefined) return age < context.maxAgeMs;
    if (age < FRESH_MS.recent) return true;
    // Older than the shortest lifetime: worth keeping only for a release a while out, with something in it.
    if (json === "[]") return false;
    return age < freshFor(await context.airDate().catch(() => null), this.now());
  }
}

/**
 * The key an answer is kept by: a digest of what was asked. The add-on's address holds its
 * settings (and, for many, a debrid key), so a household's own set-up gets its own answers,
 * one that changes its settings asks afresh, and the same address (Torrentio's public one)
 * shares them. The digest keeps the address itself out of the cache's keys.
 */
function answerKey(addon: StreamAddon, type: string, id: string): string {
  const digest = createHash("sha256").update(`${addon.kind}\n${addon.url}\n${type}/${id}`).digest("hex");
  return `addon-streams:v1:${digest}`;
}
