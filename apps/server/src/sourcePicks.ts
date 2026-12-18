import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { Db } from "./db";
import { sourceChoices } from "./db/schema";
import type { WatchItem } from "./progress";
import type { Candidate } from "./sources/resolver";

/** What a pick says about the copies a person wants of the rest of a show. */
export interface PickTraits {
  resolution?: number;
  source?: string;
  hdr?: string;
  videoCodec?: string;
}

/**
 * The pick Play should go back to, for `chooseFile`: the exact copy played of this title,
 * else (an episode) the traits of the copy played of the show most recently. `chosen` is
 * set to the candidate it led to, so the answer can say the copy was remembered.
 */
export interface RememberedPick {
  candidateId?: string;
  traits?: PickTraits;
  chosen?: string;
}

const traitsOf = (c: Pick<Candidate, "resolution" | "source" | "hdr" | "videoCodec">): PickTraits => ({
  resolution: c.resolution,
  source: c.source?.toLowerCase(),
  hdr: c.hdr?.toLowerCase() || undefined,
  videoCodec: c.videoCodec?.toLowerCase(),
});

/** How alike a copy is to `traits`: 0 when the resolution differs (not a match at all). */
export function matchScore(traits: PickTraits, c: Candidate): number {
  const other = traitsOf(c);
  if (traits.resolution === undefined || traits.resolution !== other.resolution) return 0;
  return 1 + (traits.source === other.source ? 4 : 0) + (traits.hdr === other.hdr ? 2 : 0) + (traits.videoCodec === other.videoCodec ? 1 : 0);
}

/**
 * The remembered copy among `candidates` (the server's order, best first): the exact pick,
 * else the one most like the show's pick (ties keep the server's order). `limit` (a
 * device's height cap) rules out taller copies.
 */
export function rememberedCandidate(pick: RememberedPick, candidates: Candidate[], limit?: number): Candidate | undefined {
  const fits = (c: Candidate) => !limit || (c.resolution !== undefined && c.resolution <= limit);
  if (pick.candidateId) {
    const exact = candidates.find((c) => c.id === pick.candidateId);
    if (exact && fits(exact)) return exact;
  }
  if (!pick.traits) return undefined;
  let best: { c: Candidate; score: number } | undefined;
  for (const c of candidates) {
    if (!fits(c)) continue;
    const score = matchScore(pick.traits, c);
    if (score > (best?.score ?? 0)) best = { c, score };
  }
  return best?.c;
}

/** The copies each person picked, per household (file ids belong to its library), by catalogue movie or episode. */
export class SourcePicks {
  constructor(private readonly db: Db) {}

  private where(userId: string, organizationId: string, item: WatchItem) {
    return and(eq(sourceChoices.userId, userId), eq(sourceChoices.organizationId, organizationId), eq(sourceChoices.itemId, item.episodeId ?? item.titleId));
  }

  /** Remembers the library copy played of `item`. */
  async remember(userId: string, organizationId: string, item: WatchItem, candidate: Candidate) {
    const traits = traitsOf(candidate);
    const set = {
      candidateId: candidate.id,
      resolution: traits.resolution ?? null,
      releaseSource: traits.source ?? null,
      hdr: traits.hdr ?? null,
      videoCodec: traits.videoCodec ?? null,
      updatedAt: Date.now(),
    };
    await this.db
      .insert(sourceChoices)
      .values({ userId, organizationId, itemId: item.episodeId ?? item.titleId, titleId: item.titleId, episodeId: item.episodeId, ...set })
      .onConflictDoUpdate({ target: [sourceChoices.userId, sourceChoices.organizationId, sourceChoices.itemId], set });
  }

  /** Forgets the pick for `item` (it stopped playing, or its file is gone). */
  async forget(userId: string, organizationId: string, item: WatchItem) {
    await this.db.delete(sourceChoices).where(this.where(userId, organizationId, item));
  }

  /** The exact copy picked for `item`, if any. */
  async exact(userId: string, organizationId: string, item: WatchItem): Promise<string | undefined> {
    const [row] = await this.db.select({ id: sourceChoices.candidateId }).from(sourceChoices).where(this.where(userId, organizationId, item));
    return row?.id;
  }

  /** What Play should go back to for `item`; undefined when nothing was picked. */
  async remembered(userId: string, organizationId: string, item: WatchItem): Promise<RememberedPick | undefined> {
    const candidateId = await this.exact(userId, organizationId, item);
    if (!item.episodeId) return candidateId ? { candidateId } : undefined;
    // The show's latest pick, for an episode with none of its own.
    const [latest] = await this.db
      .select()
      .from(sourceChoices)
      .where(and(eq(sourceChoices.userId, userId), eq(sourceChoices.organizationId, organizationId), eq(sourceChoices.titleId, item.titleId), isNotNull(sourceChoices.episodeId)))
      .orderBy(desc(sourceChoices.updatedAt))
      .limit(1);
    const traits: PickTraits | undefined = latest
      ? { resolution: latest.resolution ?? undefined, source: latest.releaseSource ?? undefined, hdr: latest.hdr ?? undefined, videoCodec: latest.videoCodec ?? undefined }
      : undefined;
    if (!candidateId && !traits) return undefined;
    return { candidateId, traits };
  }
}
