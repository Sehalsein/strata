import { globalFetch } from "../../net";
import { SkipNotFound, type SkipKind, type SkipSource, type SkipSubject, type SourceAnswer } from "../skipTimes";
import { pauseFor } from "./pause";

/** TheIntroDB's API (https://theintrodb.org): reading needs no key. */
const MEDIA = "https://api.theintrodb.org/v4/media";
const FETCH_TIMEOUT_MS = 4_000;
/** Its limit starts afresh every 10 seconds: a wait this short is waited out, and it's asked again. */
const SHORT_WAIT_MS = 15_000;
const KINDS: SkipKind[] = ["intro", "recap", "credits", "preview"];

/** GET /media's answer: segment lists are left out when nobody has timed them. A list of release versions or episodes instead has no times for this file. */
type RawSegment = { start_ms?: number | null; end_ms?: number | null; confidence?: number | null; submission_count?: number | null };
type MediaAnswer = Partial<Record<SkipKind, RawSegment[]>> & { tvdb_id?: number; group_duration_ms?: number | null };

/**
 * TheIntroDB: intro, recap, credits and preview times for films and TV, crowd-sourced.
 * A film is asked about by its TMDB id (else TVDB's, else IMDb's); an episode by its
 * show's TMDB id, numbered as TMDB numbers it (TheIntroDB places TMDB's episodes itself).
 * It picks the release nearest the file's length, and says which (`cutMs`); asked with no
 * length, the one it picks (SkipTimes uses those times for files of that length alone).
 */
export class TheIntroDb implements SkipSource {
  readonly name = "introdb";
  /** It said to slow down: nothing is asked until then (a short wait is waited out). */
  private pausedUntil = 0;

  constructor(private readonly fetchImpl: typeof fetch = globalFetch) {}

  async lookup(subject: SkipSubject, durationMs: number | null): Promise<SourceAnswer | null> {
    const { links } = subject;
    const params = new URLSearchParams();
    if (subject.kind === "movie") {
      if (links.tmdb) params.set("tmdb_id", String(links.tmdb));
      else if (links.tvdb) params.set("tvdb_id", String(links.tvdb));
      else if (links.imdb) params.set("imdb_id", links.imdb);
      else return null;
    } else {
      if (!links.tmdb) return null;
      const at = await subject.onTmdb();
      params.set("tmdb_id", String(links.tmdb));
      params.set("season", String(at.season));
      params.set("episode", String(at.episode));
    }
    if (durationMs !== null) params.set("duration_ms", String(Math.round(durationMs)));
    params.set("details", "true");
    let res = await this.ask(params);
    if (res.status === 429 && this.pausedUntil - Date.now() <= SHORT_WAIT_MS) res = await this.ask(params);
    // Not there, or not something it can place (an episode order it hasn't, say).
    if (res.status === 404 || res.status === 400 || res.status === 422) throw new SkipNotFound();
    if (!res.ok) throw new Error(`TheIntroDB ${res.status}`);
    return parseIntroDb((await res.json()) as MediaAnswer);
  }

  /** One request, once any short wait it asked for is over; a 429 sets the next. Throws while a longer one lasts. */
  private async ask(params: URLSearchParams): Promise<Response> {
    const wait = this.pausedUntil - Date.now();
    if (wait > SHORT_WAIT_MS) throw new Error("TheIntroDB asked to wait");
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const res = await this.fetchImpl(`${MEDIA}?${params}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (res.status === 429) this.pausedUntil = Date.now() + pauseFor(res.headers.get("X-RateLimit-Reset"));
    return res;
  }
}

export function parseIntroDb(body: MediaAnswer): SourceAnswer {
  if (!body || typeof body !== "object") return { segments: [] };
  const segments = KINDS.flatMap((kind) =>
    (Array.isArray(body[kind]) ? body[kind]! : [])
      .filter((s): s is RawSegment => !!s && typeof s === "object")
      .map((s) => ({ kind, startMs: number(s.start_ms), endMs: number(s.end_ms), confidence: number(s.confidence), submissions: number(s.submission_count) })),
  );
  return { segments, cutMs: number(body.group_duration_ms) };
}

const number = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
