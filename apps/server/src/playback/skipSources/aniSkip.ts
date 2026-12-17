import { globalFetch } from "../../net";
import { SkipNotFound, type SkipKind, type SkipSource, type SkipSubject, type SourceAnswer } from "../skipTimes";
import { pauseFor } from "./pause";

const SKIP_TIMES = "https://api.aniskip.com/v2/skip-times";
const FETCH_TIMEOUT_MS = 4_000;
/** "mixed-op" and "mixed-ed" play over the story: never skipped, so never asked for. */
const KIND_OF: Record<string, SkipKind> = { op: "intro", ed: "credits", recap: "recap" };

interface Answer {
  found?: boolean;
  results?: { interval?: { startTime?: number; endTime?: number }; skipType?: string; episodeLength?: number }[];
}

/**
 * AniSkip: anime openings, endings and recaps, crowd-sourced, by MyAnimeList entry and its
 * own episode number. Each time is for a release of a given length (`cutMs`): SkipTimes
 * uses only those timed on a release as long as the file. Asked for any release, it's
 * asked with no length to match (`episodeLength=0`).
 */
export class AniSkip implements SkipSource {
  readonly name = "aniskip";
  private pausedUntil = 0;

  constructor(private readonly fetchImpl: typeof fetch = globalFetch) {}

  async lookup(subject: SkipSubject, durationMs: number | null): Promise<SourceAnswer | null> {
    const at = await subject.onAnimeSite("mal");
    if (!at) return null;
    if (Date.now() < this.pausedUntil) throw new Error("AniSkip asked to wait");
    const query = `types[]=op&types[]=ed&types[]=recap&episodeLength=${durationMs === null ? 0 : Math.round(durationMs / 1000)}`;
    const res = await this.fetchImpl(`${SKIP_TIMES}/${at.id}/${at.episode}?${query}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (res.status === 404) throw new SkipNotFound();
    if (res.status === 429) {
      this.pausedUntil = Date.now() + pauseFor(res.headers.get("Retry-After"));
      throw new Error("AniSkip 429");
    }
    if (!res.ok) throw new Error(`AniSkip ${res.status}`);
    const answer = (await res.json()) as Answer;
    return {
      segments: (answer.results ?? []).flatMap((r) => {
        const kind = KIND_OF[r.skipType ?? ""];
        const start = r.interval?.startTime;
        const end = r.interval?.endTime;
        if (!kind || typeof start !== "number" || typeof end !== "number") return [];
        return [{ kind, startMs: start * 1000, endMs: end * 1000, cutMs: r.episodeLength && r.episodeLength > 0 ? r.episodeLength * 1000 : null }];
      }),
    };
  }
}
