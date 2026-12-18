import { timed } from "../../api/timing";
import { logger } from "../../log";
import { runtime } from "#runtime";
import type { ApiCache } from "../apiCache";
import { shareInFlight } from "../../inFlight";
import { isBackground } from "../../background";
import { globalFetch } from "../../net";

const log = logger("anilist");
const ENDPOINT = "https://graphql.anilist.co";

/**
 * AniList blocks Cloudflare Workers' addresses ("manually blocked"), so the cloud server
 * reaches it through a relay elsewhere (deploy/anilist-relay) when one is set.
 */
export interface AnilistRelay {
  url: string;
  secret: string;
}

export function anilistRelayFromEnv(): AnilistRelay | undefined {
  const url = process.env.ANILIST_RELAY_URL;
  const secret = process.env.ANILIST_RELAY_SECRET;
  return url && secret ? { url, secret } : undefined;
}
/** AniList allows 30 requests a minute right now: one every 2s, lazily, never bulk. */
const MIN_INTERVAL_MS = 2_100;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Requests waiting for their turn; beyond this, new ones are refused rather than queued. */
const MAX_PENDING = 20;
/** A lookup that failed isn't retried for this long. */
const FAILURE_TTL_MS = 10 * 60_000;
/** How long the catalogue's requests leave AniList alone after one fails. */
const DOWN_MS = 60_000;
const MAX_STALE_MS = 30 * DAY;

export interface AnilistMedia {
  id: number;
  format?: string | null;
  episodes?: number | null;
  seasonYear?: number | null;
  title: { romaji?: string | null; english?: string | null; native?: string | null };
  synonyms?: string[];
  averageScore?: number | null;
  studios?: { nodes: { name: string; isAnimationStudio?: boolean }[] };
  nextAiringEpisode?: { episode: number; airingAt: number } | null;
  status?: string | null;
  coverImage?: { extraLarge?: string | null; large?: string | null };
  bannerImage?: string | null;
  isAdult?: boolean | null;
}

const SEARCH = `query ($q: String) {
  Page(perPage: 8) {
    media(search: $q, type: ANIME, sort: SEARCH_MATCH) {
      id format episodes seasonYear title { romaji english native } synonyms coverImage { extraLarge large } bannerImage isAdult
    }
  }
}`;

const DETAILS = `query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id format episodes seasonYear status averageScore title { romaji english native } synonyms
    studios { nodes { name isAnimationStudio } }
    nextAiringEpisode { episode airingAt }
  }
}`;

/**
 * An anime in one of the Anime tab's lists: enough of AniList's media for a card, and
 * for Latest Episodes, the episode that aired.
 */
export interface AnilistHomeItem {
  id: number;
  format?: string | null;
  episodes?: number | null;
  seasonYear?: number | null;
  title?: { english?: string | null; romaji?: string | null };
  coverImage?: { extraLarge?: string | null; large?: string | null };
  /** Wide artwork; many titles have none. */
  bannerImage?: string | null;
  /** Plain text, with the odd <br> or <i> AniList keeps. */
  description?: string | null;
  /** Out of 100. */
  averageScore?: number | null;
  /** Latest Episodes: the episode that aired. */
  aired?: { episode: number; airingAt: number };
}

export type AnilistSeasonName = "WINTER" | "SPRING" | "SUMMER" | "FALL";
export interface AnilistSeason {
  season: AnilistSeasonName;
  year: number;
}

/** The anime season `date` is in: Winter is January to March, and so on. */
export function seasonOf(date: Date): AnilistSeason {
  const names: AnilistSeasonName[] = ["WINTER", "SPRING", "SUMMER", "FALL"];
  return { season: names[Math.floor(date.getUTCMonth() / 3)]!, year: date.getUTCFullYear() };
}

export type AnilistHome = Record<AnilistRankedList | "latest", AnilistHomeItem[]> & { currentSeason: AnilistSeason };

const LIST = "id format episodes seasonYear title { english romaji } coverImage { extraLarge large } bannerImage description(asHtml: false) averageScore";
const JP = "type: ANIME, isAdult: false, countryOfOrigin: JP";
/** The Anime tab's ranked lists, as AniList media filters. */
const RANKED = {
  trending: "sort: TRENDING_DESC",
  /** This season's anime, most popular first (needs $season and $seasonYear). */
  season: "season: $season, seasonYear: $seasonYear, sort: POPULARITY_DESC",
  airing: "status: RELEASING, sort: POPULARITY_DESC",
  popular: "sort: POPULARITY_DESC",
  favourites: "sort: FAVOURITES_DESC",
  completed: "status: FINISHED, popularity_greater: 15000, sort: END_DATE_DESC",
  upcoming: "status: NOT_YET_RELEASED, sort: POPULARITY_DESC",
} as const;
export type AnilistRankedList = keyof typeof RANKED;
export const ANILIST_RANKED_LISTS = Object.keys(RANKED) as AnilistRankedList[];

const ranked = (name: AnilistRankedList, perPage: number) => `${name}: Page(perPage: ${perPage}) { media(${JP}, ${RANKED[name]}) { ${LIST} } }`;
const SEASON_VARS = "$season: MediaSeason, $seasonYear: Int";
/** The Anime tab's ranked lists, in one request. */
const HOME = `query (${SEASON_VARS}) {
  ${ANILIST_RANKED_LISTS.map((name) => ranked(name, name === "upcoming" ? 15 : 20)).join("\n  ")}
}`;

/** Episodes aired between $since and $now: Latest Episodes, asked for apart from the rankings. */
const LATEST = `query ($since: Int, $now: Int) {
  latest: Page(perPage: 50) {
    airingSchedules(airingAt_greater: $since, airingAt_lesser: $now, sort: TIME_DESC) {
      episode airingAt media { ${LIST} isAdult countryOfOrigin popularity }
    }
  }
}`;

type HomeResponse = Record<AnilistRankedList, { media: AnilistHomeItem[] }>;
type LatestResponse = {
  latest: {
    airingSchedules: { episode: number; airingAt: number; media: AnilistHomeItem & { isAdult?: boolean; countryOfOrigin?: string; popularity?: number } }[];
  };
};

/**
 * How long answers are used before they're refreshed (behind a stale copy, see ApiCache):
 * AniList's data rarely changes within a day, and its rate limit is tight.
 */
const TTL = {
  /** The ranked lists. */
  rankings: 12 * HOUR,
  /** Latest Episodes: what aired in the last two days. */
  latest: HOUR,
  /** A finished (or cancelled) title's page: it won't change. */
  finishedTitle: 7 * DAY,
  /** An airing or upcoming title's page: its next episode should be roughly right. */
  title: 12 * HOUR,
  search: 30 * DAY,
  airing: 12 * HOUR,
};
const FINISHED = new Set(["FINISHED", "CANCELLED"]);

const AIRING = `query ($ids: [Int], $from: Int, $to: Int) {
  Page(perPage: 50) {
    airingSchedules(mediaId_in: $ids, airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) { mediaId episode airingAt }
  }
}`;

export interface AiringEpisode {
  mediaId: number;
  episode: number;
  /** Unix seconds. */
  airingAt: number;
}

/** Below this many AniList users, a just-aired episode is too obscure for Latest Episodes. */
const LATEST_MIN_POPULARITY = 2_000;

/** A date as AniList gives it: any part may be missing. */
export interface AnilistDate {
  year?: number | null;
  month?: number | null;
  day?: number | null;
}

/** A related or recommended title: a card's fields, and whether it's anime and for adults. */
export type AnilistLinkedItem = AnilistHomeItem & { type?: string | null; isAdult?: boolean | null };

/** Everything a title page shows, from one request. */
export interface AnilistTitle extends AnilistLinkedItem {
  idMal?: number | null;
  status?: string | null;
  /** Minutes per episode. */
  duration?: number | null;
  genres?: string[] | null;
  title: { romaji?: string | null; english?: string | null; native?: string | null };
  startDate?: AnilistDate | null;
  endDate?: AnilistDate | null;
  studios?: { nodes: { name: string; isAnimationStudio?: boolean }[] } | null;
  nextAiringEpisode?: { episode: number; airingAt: number } | null;
  /** Episodes still to air (at most 50), with when. */
  airingSchedule?: { nodes: { episode: number; airingAt: number }[] } | null;
  trailer?: { id?: string | null; site?: string | null } | null;
  relations?: { edges: { relationType?: string | null; node?: AnilistLinkedItem | null }[] } | null;
  recommendations?: { nodes: { mediaRecommendation?: AnilistLinkedItem | null }[] } | null;
}

const LINKED = `${LIST} type isAdult`;
const TITLE_FIELDS = `
    ${LIST} idMal status duration genres isAdult
    title { romaji english native }
    startDate { year month day } endDate { year month day }
    studios { nodes { name isAnimationStudio } }
    nextAiringEpisode { episode airingAt }
    airingSchedule(notYetAired: true, perPage: 50) { nodes { episode airingAt } }
    trailer { id site }
    relations { edges { relationType node { ${LINKED} } } }
    recommendations(perPage: 20, sort: RATING_DESC) { nodes { mediaRecommendation { ${LINKED} } } }`;
const TITLE = `query ($id: Int) { Media(id: $id, type: ANIME) { ${TITLE_FIELDS} } }`;
/** Up to `TITLES_PER_REQUEST` title pages in one request: one turn of the rate limit, not one each. */
const TITLES = `query ($ids: [Int], $per: Int) { Page(perPage: $per) { media(id_in: $ids, type: ANIME) { ${TITLE_FIELDS} } } }`;
const TITLES_PER_REQUEST = 50;

/** A title page's lifetime: a week once the title is finished, else 12 hours. */
const titleTtl = (data: { Media?: { status?: string | null } | null } | null) => (FINISHED.has(data?.Media?.status ?? "") ? TTL.finishedTitle : TTL.title);

/**
 * AniList's rate limit, one lane per server: requests go one at a time, `intervalMs` apart.
 * Those someone is waiting for go first; background work (a job, `inBackground`) takes
 * the turns left.
 */
export interface AnilistLane {
  intervalMs: number;
  last: number;
  pending: number;
  downUntil: number;
  waiting: { background: boolean; go: () => void }[];
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export function anilistLane(intervalMs = MIN_INTERVAL_MS): AnilistLane {
  return { intervalMs, last: 0, pending: 0, downUntil: 0, waiting: [], busy: false };
}

/** A request of the catalogue's not made: one before it just failed (`DOWN_MS`). */
class AnilistDown extends Error {}

/** AniList answered, with an error about this query: not a sign it's down. */
class AnilistQueryError extends Error {
  constructor(message: string) {
    super(`AniList: ${message}`);
  }
}

/** AniList said to slow down (429): the lane waits `waitMs` before its next request. */
class AnilistRateLimited extends Error {
  constructor(readonly waitMs: number) {
    super("AniList rate limit");
  }
}

/** AniList couldn't answer (down, rate limited): not the same as finding nothing. */
export class AnilistUnavailableError extends Error {
  constructor() {
    super("AniList is unavailable");
  }
}

/**
 * Minimal AniList client: title search (for matching fansub names), the Anime tab's lists
 * and title pages. Responses are cached (see TTL) and requests spaced to the rate limit.
 */
export class Anilist {
  constructor(
    /** null: every answer is AniList's own (the catalogue keeps what it needs, not api_cache). */
    private readonly cache: ApiCache | null,
    private readonly fetchImpl: typeof fetch = globalFetch,
    private readonly relay?: AnilistRelay,
    /** The rate limit's lane, shared with `uncached()` views of this client. */
    private readonly lane: AnilistLane = anilistLane(),
  ) {}

  /** This client without api_cache, in the same lane (AniList's rate limit is the server's): the catalogue's. */
  uncached(): Anilist {
    return new Anilist(null, this.fetchImpl, this.relay, this.lane);
  }

  /** Anime whose titles match `query`, best first. Throws when AniList can't answer (rather than finding nothing). */
  async search(query: string): Promise<AnilistMedia[]> {
    const data = await this.request<{ Page: { media: AnilistMedia[] } }>(SEARCH, { q: query }, `anilist:search:v2:${query.toLowerCase()}`, TTL.search);
    if (!data) throw new AnilistUnavailableError();
    return data.Page.media;
  }

  async media(id: number): Promise<AnilistMedia | null> {
    const data = await this.request<{ Media: AnilistMedia }>(DETAILS, { id }, `anilist:media:${id}`, titleTtl);
    return data?.Media ?? null;
  }

  /** What a title page shows (relations, recommendations, airing schedule…), or null. */
  async title(id: number): Promise<AnilistTitle | null> {
    const data = await this.request<{ Media: AnilistTitle }>(TITLE, { id }, `anilist:title:${id}`, titleTtl);
    return data?.Media ?? null;
  }

  /**
   * `title` for many entries (a show's seasons), asked in requests of up to 50: one turn of
   * the rate limit, not one each. Those AniList has no anime for are missing; so is every
   * one when it can't answer. Uncached clients only (the catalogue's); a cached one asks
   * each through its cache.
   */
  async titles(ids: readonly number[]): Promise<Map<number, AnilistTitle>> {
    const unique = [...new Set(ids)];
    if (this.cache) return new Map((await Promise.all(unique.map(async (id) => [id, await this.title(id)] as const))).flatMap(([id, t]) => (t ? [[id, t] as const] : [])));
    const found = new Map<number, AnilistTitle>();
    for (let i = 0; i < unique.length; i += TITLES_PER_REQUEST) {
      const page = unique.slice(i, i + TITLES_PER_REQUEST);
      const data = await this.request<{ Page: { media: AnilistTitle[] } }>(TITLES, { ids: page, per: page.length }, `anilist:titles`, TTL.title);
      for (const media of data?.Page.media ?? []) found.set(media.id, media);
    }
    return found;
  }

  /**
   * Every list the Anime tab shows: trending, top airing, most popular and favourited,
   * recently completed, upcoming (one request, cached 12 hours), and episodes aired in the
   * last two days (its own request, cached an hour).
   */
  async home(): Promise<AnilistHome | null> {
    // Rounded to the hour, so the variables are stable within it.
    const now = Math.floor(Date.now() / 3_600_000) * 3_600;
    const currentSeason = seasonOf(new Date(now * 1000));
    const [data, latestData] = await Promise.all([
      this.request<HomeResponse>(HOME, { season: currentSeason.season, seasonYear: currentSeason.year }, `anilist:home:${currentSeason.season}:${currentSeason.year}`, TTL.rankings),
      this.request<LatestResponse>(LATEST, { since: now - 2 * 86_400, now }, "anilist:latest", TTL.latest),
    ]);
    if (!data) return null;
    const seen = new Set<number>();
    const latest = (latestData?.latest.airingSchedules ?? [])
      .filter((s) => !s.media.isAdult && s.media.countryOfOrigin === "JP" && (s.media.popularity ?? 0) >= LATEST_MIN_POPULARITY)
      // Newest first: a show that aired twice keeps its latest episode.
      .filter((s) => !seen.has(s.media.id) && !!seen.add(s.media.id))
      .map(({ media: { isAdult: _, countryOfOrigin: __, popularity: ___, ...media }, episode, airingAt }) => ({ ...media, aired: { episode, airingAt } }));
    return {
      currentSeason,
      trending: data.trending.media,
      season: data.season.media,
      airing: data.airing.media,
      popular: data.popular.media,
      favourites: data.favourites.media,
      completed: data.completed.media,
      upcoming: data.upcoming.media,
      latest,
    };
  }

  /** One of the Anime tab's ranked lists in full ("See all"): its top 50, cached 12 hours. */
  async list(name: AnilistRankedList): Promise<AnilistHomeItem[] | null> {
    // Only the season list takes variables (GraphQL refuses ones a query doesn't use).
    const current = seasonOf(new Date());
    const [query, vars, key] =
      name === "season"
        ? [`query (${SEASON_VARS}) { ${ranked(name, 50)} }`, { season: current.season, seasonYear: current.year }, `anilist:list:season:${current.season}:${current.year}`]
        : [`query { ${ranked(name, 50)} }`, {}, `anilist:list:${name}`];
    const data = await this.request<Record<string, { media: AnilistHomeItem[] }>>(query, vars, key, TTL.rankings);
    return data?.[name]?.media ?? null;
  }

  /**
   * When these titles' episodes air between `from` and `to` (Unix seconds), soonest first:
   * one request for all of them, cached 12 hours. At most 50 episodes.
   */
  async airing(mediaIds: number[], from: number, to: number): Promise<AiringEpisode[]> {
    if (!mediaIds.length) return [];
    const ids = [...new Set(mediaIds)].sort((a, b) => a - b);
    const data = await this.request<{ Page: { airingSchedules: AiringEpisode[] } }>(AIRING, { ids, from, to }, `anilist:airing:${ids.join(",")}:${from}:${to}`, TTL.airing);
    return data?.Page.airingSchedules ?? [];
  }

  /** A cached answer, or AniList's. A `ttl` that depends on the answer is decided by the copy already cached. */
  private async request<T>(query: string, variables: Record<string, unknown>, cacheKey: string, ttl: number | ((cached: T | null) => number)): Promise<T | null> {
    const cache = this.cache;
    if (!cache) {
      // The catalogue's (its importer and jobs): it waits its turn in the lane, however long,
      // and past a rate limit (twice at most). Once AniList fails, nothing's asked of it for
      // a minute: with nothing cached, each would otherwise wait its turn only to fail too.
      for (let attempt = 0; ; attempt++) {
        if (Date.now() < this.lane.downUntil) return null;
        try {
          return await timed("anilist", () => this.fetchQueued<T>(query, variables, true));
        } catch (err) {
          if (err instanceof AnilistDown) return null;
          if (err instanceof AnilistRateLimited && attempt < 2) continue;
          if (!(err instanceof AnilistQueryError)) this.lane.downUntil = Date.now() + DOWN_MS;
          log.warn(`AniList request failed`, err);
          return null;
        }
      }
    }
    if (this.lane.pending >= MAX_PENDING) {
      // Too many waiting for AniList's slow lane: whatever is cached will do.
      return ((await cache.read(cacheKey))?.value as T | undefined) ?? null;
    }
    try {
      const lifetime = typeof ttl === "number" ? ttl : ttl(((await cache.read(cacheKey))?.value as T | undefined) ?? null);
      return await cache.get<T | null>(cacheKey, { ttl: lifetime, maxStale: MAX_STALE_MS, backoff: FAILURE_TTL_MS }, () => timed("anilist", () => this.fetchQueued<T>(query, variables)));
    } catch (err) {
      log.warn(`AniList request failed`, err);
      return null;
    }
  }

  /**
   * One request at a time, at least the lane's interval apart (AniList's rate limit), those
   * someone is waiting for first (see AnilistLane). On Workers the lane isn't shared between
   * requests (see inFlight.ts): each request's are only spaced.
   */
  private async fetchQueued<T>(query: string, variables: Record<string, unknown>, unlessDown = false): Promise<T | null> {
    this.lane.pending++;
    try {
      if (!shareInFlight) return await this.fetchSpaced<T>(query, variables, unlessDown);
      await this.turn(isBackground());
      try {
        return await this.send<T>(query, variables, unlessDown);
      } finally {
        this.lane.busy = false;
        this.nextTurn();
      }
    } finally {
      this.lane.pending--;
    }
  }

  /** Resolves when it's this request's turn in the lane. */
  private turn(background: boolean): Promise<void> {
    return new Promise((go) => {
      this.lane.waiting.push({ background, go });
      this.nextTurn();
    });
  }

  /** Hands the lane to the next request, once the last is done and the interval has passed: one someone is waiting for, if any. */
  private nextTurn() {
    const lane = this.lane;
    if (lane.busy || lane.timer || !lane.waiting.length) return;
    const wait = lane.last + lane.intervalMs - Date.now();
    if (wait > 0) {
      lane.timer = setTimeout(() => {
        lane.timer = undefined;
        this.nextTurn();
      }, wait);
      return;
    }
    const waited = lane.waiting.findIndex((t) => !t.background);
    const [next] = lane.waiting.splice(waited === -1 ? 0 : waited, 1);
    lane.busy = true;
    next!.go();
  }

  /** Workers: spaced from the last request this isolate made, not queued (see fetchQueued). */
  private async fetchSpaced<T>(query: string, variables: Record<string, unknown>, unlessDown: boolean): Promise<T | null> {
    const wait = this.lane.last + this.lane.intervalMs - Date.now();
    if (unlessDown && Date.now() < this.lane.downUntil) throw new AnilistDown();
    if (wait > 0) await runtime.sleep(wait);
    return this.send<T>(query, variables, unlessDown);
  }

  private async send<T>(query: string, variables: Record<string, unknown>, unlessDown: boolean): Promise<T | null> {
    if (unlessDown && Date.now() < this.lane.downUntil) throw new AnilistDown();
    this.lane.last = Date.now();
    const res = await this.fetchImpl(this.relay?.url ?? ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(this.relay && { Authorization: `Bearer ${this.relay.secret}` }) },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 429) {
      // The whole lane waits as AniList says (a minute if it doesn't).
      const wait = Math.min(120, Number(res.headers.get("Retry-After")) || 60) * 1000;
      this.lane.last = Date.now() + wait - this.lane.intervalMs;
      throw new AnilistRateLimited(wait);
    }
    if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) throw new AnilistQueryError(body.errors[0]!.message);
    return body.data ?? null;
  }
}
