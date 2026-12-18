import { runtime } from "#runtime";
import { timed } from "../api/timing";
import type { Library } from "../library";
import type { ProgressStore, TrackedTitle } from "../progress";
import type { Anilist } from "./anime/anilist";
import type { TitleRef, TitleTarget } from "./ref";
import { imageUrl, type TmdbSeason } from "./tmdb";
import type { CatalogueTitle, CatalogueTmdb } from "./store/reader";
import type { CatalogueIds } from "./store/ids";
import { filmReleases, movieUpcoming, RELEASE_TYPES, REMINDER_DAYS, showUpcoming, type Upcoming } from "./upcoming";

export const DAY_S = 86_400;
/** How far back and ahead the calendar reaches. */
export const CALENDAR_PAST_DAYS = 7;
export const CALENDAR_FUTURE_DAYS = 30;

/** An episode of a show on a profile's list, aired recently or coming up. */
export interface CalendarEpisode {
  /** The show (its catalogue id). */
  ref: string;
  title: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  /** The show's numbering, as the catalogue numbers it. */
  season: number | null;
  episode: number;
  name: string | null;
  /** The broadcast time, when known (anime, from AniList), as an ISO instant. */
  airsAt: string | null;
  /** The air date (YYYY-MM-DD): TMDB's, or the UTC date of `airsAt`. */
  airDate: string;
  /** In the server's library. */
  available: boolean;
}

export const isoDate = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

/** Shows someone is watching (any episode played this recently) are followed without being on My List. */
export const FOLLOW_WATCHING_DAYS = 90;
/** Recently out titles that are checked for being ready to play (each check may search for releases). */
const READY_CHECKS = 8;
const READY_RECENT_DAYS = 14;
/** How long the calendar waits on those checks before answering without the slow ones. */
const READY_WAIT_MS = 800;

/**
 * Something on a person's calendar, ready for the apps to show and notify as it is: an
 * episode of a show they follow (on My List, or one they're watching) or a release of a
 * film on My List (in cinemas, to stream or rent, on disc). The server words it all.
 */
export interface CalendarEntry {
  /** Stable, for notifications: the same entry keeps its id. */
  id: string;
  kind: "episode" | "movie";
  /** The show or film (its catalogue id). */
  ref: string;
  title: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  /** What it is, in words: "S2 E5 · The One Where…", "Out to stream or rent", "In cinemas". */
  label: string;
  /** The day (YYYY-MM-DD) and, when known, the exact time (ISO). */
  date: string;
  airsAt: string | null;
  /** It's out, and Strata can play it now (in the library, or ready on TorBox). */
  ready: boolean;
  /** What Play starts: the episode (show entries), or the film. */
  play: { season: number; episode: number } | null;
  /**
   * The notification for it: at `airsAt` when there's a time, else on the morning of `date`
   * (the device's own morning). A ready-to-play note has `now`: show it once, straight away.
   */
  alert: { title: string; body: string; now?: boolean } | null;
}

/**
 * The calendar: episodes of the shows on a profile's list from the last week and the
 * next month, by the catalogue's numbering. Anime linked to AniList come from AniList's
 * schedule (exact times), everything else from the catalogue's air dates.
 */
export class CalendarService {
  constructor(
    protected readonly tmdb: CatalogueTmdb,
    protected readonly ids: CatalogueIds,
    protected readonly library: Library,
    protected readonly progress: ProgressStore,
    protected readonly anilist?: Anilist,
    /** The profile's content limit: shows above it stay off its calendar. */
    protected readonly allowed: (userId: string, show: TitleRef) => Promise<boolean> = async () => true,
    /** The household's region, for film release dates. */
    private readonly region: () => string = () => "US",
    /** Whether a released title can play now beyond the library (a ready release on TorBox). */
    private readonly readyElsewhere: (target: TitleTarget) => Promise<boolean> = async () => false,
  ) {}

  /**
   * A person's calendar as entries the apps show as they are: episodes of the shows they
   * follow, releases of the films on their list, with words, ready-to-play state and the
   * notification for each.
   */
  async entries(userId: string, now = Date.now()): Promise<{ entries: CalendarEntry[]; episodes: CalendarEpisode[] }> {
    const tracked = this.tracked(userId, now);
    tracked.catch(() => undefined);
    const [episodes, movies, reminded] = await Promise.all([
      this.episodes(userId, now, tracked),
      this.movieReleases(userId, now, tracked).catch(() => [] as CalendarEntry[]),
      this.reminded(userId, now, tracked).catch(() => [] as CalendarEntry[]),
    ]);
    const today = new Date(now).toISOString().slice(0, 10);
    const fromEpisodes = episodes.map((e): CalendarEntry => {
      const code = e.season !== null ? `S${e.season} E${e.episode}` : `Episode ${e.episode}`;
      const out = e.airsAt ? "is out now" : "airs today";
      return {
        id: `${e.ref}:e:${e.season ?? "x"}:${e.episode}:${e.airDate}`,
        kind: "episode",
        ref: e.ref,
        title: e.title,
        posterUrl: e.posterUrl,
        backdropUrl: e.backdropUrl,
        label: [code, e.name].filter(Boolean).join(" · "),
        date: e.airDate,
        airsAt: e.airsAt,
        ready: e.available,
        play: e.season !== null ? { season: e.season, episode: e.episode } : null,
        alert: { title: e.title, body: `${[code, e.name].filter(Boolean).join(" · ")} ${out}.` },
      };
    });
    // A reminded premiere that's already there as a followed show's episode isn't listed twice.
    const listedDays = new Set(fromEpisodes.map((e) => `${e.ref}|${e.date}`));
    const all = [...fromEpisodes, ...movies, ...reminded.filter((e) => !listedDays.has(`${e.ref}|${e.date}`))];
    await this.markReady(all, today, now);
    const key = (e: CalendarEntry) => e.airsAt ?? `${e.date}T23:59:59Z`;
    return { entries: all.sort((a, b) => key(a).localeCompare(key(b)) || a.title.localeCompare(b.title)), episodes };
  }

  /**
   * Ready to play: what's out and playable now. The library answers for everything; for the
   * few most recently out that aren't in it, a ready release on TorBox counts too. Those
   * get a "ready to play" note instead of the release one.
   */
  private async markReady(entries: CalendarEntry[], today: string, now: number) {
    const out = entries.filter((e) => e.date <= today);
    const recent = new Date(now - READY_RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const candidates = out
      .filter((e) => !e.ready && e.date >= recent && (e.kind === "movie" || e.play))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, READY_CHECKS);
    await Promise.all(
      candidates.map(async (e) => {
        const target: TitleTarget = e.kind === "movie" ? { mediaType: "movie", titleId: e.ref } : { mediaType: "episode", titleId: e.ref, season: e.play!.season, episode: e.play!.episode };
        const check = timed("ready-check", () => this.readyElsewhere(target)).catch(() => false);
        // A release search can take seconds: the calendar doesn't wait for a slow one. It
        // carries on in the background, so the next look has its answer from the cache.
        runtime.background(check);
        e.ready = await Promise.race([check, new Promise<boolean>((done) => setTimeout(() => done(false), READY_WAIT_MS))]);
      }),
    );
    for (const e of out) {
      if (!e.ready || e.date < recent) continue;
      const what = e.kind === "episode" ? `${e.label} of ${e.title}` : e.title;
      e.alert = { title: e.title, body: `${what} is ready to play in Strata.`, now: true };
    }
  }

  /** A title the profile may see, from the catalogue; null for one it may not, or that can't be had. */
  private async allowedTitle(userId: string, ref: TitleRef): Promise<CatalogueTitle | null> {
    if (!(await this.allowed(userId, ref).catch(() => false))) return null;
    return this.tmdb.title(ref.id).catch(() => null);
  }

  /** What a person tracks, read once for the whole calendar: My List and their reminders. */
  protected async tracked(userId: string, _now: number): Promise<Tracked> {
    const [watchlist, reminders] = await Promise.all([this.progress.watchlist(userId), this.progress.reminders(userId)]);
    return { watchlist, reminders };
  }

  /** Titles the profile may see, by id (null: it may not, or it can't be had). */
  protected async allowedTitles(userId: string, refs: TitleRef[]): Promise<Map<string, CatalogueTitle | null>> {
    return new Map(await Promise.all(refs.map(async (ref) => [ref.id, await this.allowedTitle(userId, ref)] as const)));
  }

  /**
   * Releases of the films on a person's list, in the household's region (else the US), in
   * the calendar's window; and of films they asked to be reminded of, up to a year ahead.
   */
  private async movieReleases(userId: string, now: number, tracked: Promise<Tracked>): Promise<CalendarEntry[]> {
    const today = Math.floor(now / 1000 / DAY_S) * DAY_S;
    const from = isoDate(today - CALENDAR_PAST_DAYS * DAY_S);
    const to = isoDate(today + (CALENDAR_FUTURE_DAYS + 1) * DAY_S);
    const remindTo = isoDate(today + REMINDER_DAYS * DAY_S);
    const { watchlist: onList, reminders } = await tracked;
    const reminded = new Set(reminders.filter((r) => r.type === "movie").map((r) => r.titleId));
    const listed = [...new Set([...onList.filter((r) => r.type === "movie").map((r) => r.titleId), ...reminded])];
    const region = this.region().toUpperCase();
    const titles = await this.allowedTitles(userId, listed.map((id) => ({ id, type: "movie" })));
    const out = await Promise.all(
      listed.map(async (titleId) => {
        const m = titles.get(titleId) ?? null;
        if (m?.media_type !== "movie") return [];
        const until = reminded.has(titleId) ? remindTo : to;
        return filmReleases(m, region)
          .filter(({ day }) => day >= from && day < until)
          .map(({ type, day }): CalendarEntry => ({
            id: `${titleId}:r:${type}:${day}`,
            kind: "movie",
            ref: titleId,
            title: m.title,
            posterUrl: imageUrl(m.poster_path, "w342"),
            backdropUrl: imageUrl(m.backdrop_path, "w780"),
            label: RELEASE_TYPES[type]!.label,
            date: day,
            airsAt: null,
            ready: false,
            play: null,
            alert: { title: m.title, body: `${m.title} ${RELEASE_TYPES[type]!.out}.` },
          }));
      }),
    );
    const flat = out.flat();
    const avail = await this.library.availability(flat.map((e) => e.ref));
    for (const e of flat) e.ready = (avail.get(e.ref)?.length ?? 0) > 0;
    return flat;
  }

  /**
   * Premieres of the shows someone asked to be reminded of (a new season, or the show's
   * first episode), and releases of films with no dated releases in the region (an anime
   * site's), up to a year ahead. One entry each: a reminder isn't following the show,
   * which is what My List is for.
   */
  private async reminded(userId: string, now: number, tracked: Promise<Tracked>): Promise<CalendarEntry[]> {
    const today = Math.floor(now / 1000 / DAY_S) * DAY_S;
    const from = isoDate(today - CALENDAR_PAST_DAYS * DAY_S);
    const until = isoDate(today + REMINDER_DAYS * DAY_S);
    const region = this.region().toUpperCase();
    const { reminders } = await tracked;
    const titles = await this.allowedTitles(userId, reminders.map((r) => ({ id: r.titleId, type: r.type })));
    const out = await Promise.all(
      reminders.map(async (r): Promise<CalendarEntry | null> => {
        const t = titles.get(r.titleId) ?? null;
        if (!t) return null;
        let next: Upcoming | null;
        if (t.media_type === "movie") {
          // Dated releases are `movieReleases`'.
          if (filmReleases(t, region).length) return null;
          next = movieUpcoming(t, region, isoDate(today - DAY_S));
        } else next = showUpcoming(t, isoDate(today - DAY_S));
        const title = t.media_type === "movie" ? t.title : t.name;
        if (!title || !next || next.date >= until || next.date < from) return null;
        return {
          id: `${r.titleId}:soon:${next.date}`,
          kind: r.type === "movie" ? "movie" : "episode",
          ref: r.titleId,
          title,
          posterUrl: imageUrl(t.poster_path, "w342"),
          backdropUrl: imageUrl(t.backdrop_path, "w780"),
          label: next.label,
          date: next.date,
          airsAt: next.airsAt,
          ready: false,
          play: null,
          alert: { title, body: `${title} ${next.out}.` },
        };
      }),
    );
    return out.filter((e): e is CalendarEntry => e !== null);
  }

  async episodes(userId: string, now = Date.now(), tracked?: Promise<Tracked>): Promise<CalendarEpisode[]> {
    // Whole days, so the window (and AniList's cache key) holds for a day.
    const today = Math.floor(now / 1000 / DAY_S) * DAY_S;
    const from = today - CALENDAR_PAST_DAYS * DAY_S;
    const to = today + (CALENDAR_FUTURE_DAYS + 1) * DAY_S;
    // Followed: shows on My List, and shows they've been watching lately.
    const watching = (await this.progress.history(userId)).filter((r) => r.mediaType === "episode" && r.updatedAt >= now - FOLLOW_WATCHING_DAYS * 86_400_000).map((r) => r.titleId);
    const onList = (tracked ? (await tracked).watchlist : await this.progress.watchlist(userId)).filter((r) => r.type === "show").map((r) => r.titleId);
    const listed = [...new Set([...onList, ...watching])];
    const shows = (await Promise.all(listed.map((id) => this.allowedTitle(userId, { id, type: "show" })))).filter((s): s is ShowTitle => s?.media_type === "tv");
    // Anime on AniList: its schedule, to the minute. The rest: the catalogue's air dates.
    const entries = new Map(await Promise.all(shows.map(async (s) => [s.strata_id, this.anilist ? await this.ids.entries(s.strata_id, "anilist") : []] as const)));
    const anime = shows.filter((s) => entries.get(s.strata_id)!.length > 0);
    const other = shows.filter((s) => entries.get(s.strata_id)!.length === 0);
    const [fromAnilist, fromCatalogue] = await Promise.all([
      this.animeEpisodes(anime, entries, from, to).catch(() => [] as CalendarEpisode[]),
      Promise.all(other.map((s) => this.catalogueEpisodes(s, isoDate(from), isoDate(to)).catch(() => [] as CalendarEpisode[]))).then((l) => l.flat()),
    ]);
    const all = [...fromAnilist, ...fromCatalogue];
    await Promise.all(
      all.map(async (e) => {
        e.available = e.season !== null && (await this.library.filesFor({ id: e.ref, type: "show" }, e.season, e.episode)).length > 0;
      }),
    );
    const key = (e: CalendarEpisode) => e.airsAt ?? `${e.airDate}T23:59:59Z`;
    return all.sort((a, b) => key(a).localeCompare(key(b)) || a.title.localeCompare(b.title));
  }

  /** Episodes airing on AniList, placed in their shows: each entry is a season (or part of one) of its show. */
  protected async animeEpisodes(shows: ShowTitle[], entries: Map<string, Awaited<ReturnType<CatalogueIds["entries"]>>>, from: number, to: number): Promise<CalendarEpisode[]> {
    const byEntry = new Map<number, { show: ShowTitle; season: number | null; offset: number }>();
    for (const show of shows) for (const e of entries.get(show.strata_id)!) byEntry.set(e.id, { show, season: e.season, offset: e.offset });
    if (!byEntry.size) return [];
    const airing = await this.anilist!.airing([...byEntry.keys()], from, to);
    const seasons = new Map<string, Promise<TmdbSeason | null>>();
    return Promise.all(
      airing.flatMap((a) => {
        const at = byEntry.get(a.mediaId);
        if (!at) return [];
        return [
          this.ids.placeEpisode({ titleId: at.show.strata_id, season: at.season, offset: at.offset }, a.episode).then(async (place) => {
            const key = `${at.show.strata_id}:${place.season}`;
            if (!seasons.has(key)) seasons.set(key, this.tmdb.seasonOf(at.show.strata_id, place.season).catch(() => null));
            const known = (await seasons.get(key)!)?.episodes.find((e) => e.episode_number === place.episode);
            return this.entry(at.show, place.season, place.episode, known?.name ?? null, new Date(a.airingAt * 1000).toISOString(), isoDate(a.airingAt));
          }),
        ];
      }),
    );
  }

  protected async catalogueEpisodes(show: ShowTitle, from: string, to: string): Promise<CalendarEpisode[]> {
    // The latest season, and the next episode's when it's a new one.
    const latest = Math.max(0, ...show.seasons.map((s) => s.season_number));
    const numbers = new Set([latest, show.next_episode_to_air?.season_number].filter((n): n is number => !!n));
    const seasons = await Promise.all([...numbers].map((n) => this.tmdb.seasonOf(show.strata_id, n).catch(() => null)));
    return seasons
      .flatMap((s) => s?.episodes ?? [])
      .filter((e) => e.air_date && e.air_date >= from && e.air_date < to)
      .map((e) => this.entry(show, e.season_number, e.episode_number, e.name || null, null, e.air_date!));
  }

  protected entry(show: ShowTitle, season: number | null, episode: number, name: string | null, airsAt: string | null, airDate: string): CalendarEpisode {
    return {
      ref: show.strata_id,
      title: show.name,
      posterUrl: imageUrl(show.poster_path, "w342"),
      backdropUrl: imageUrl(show.backdrop_path, "w780"),
      season,
      episode,
      name,
      airsAt,
      airDate,
      available: false, // filled in by episodes()
    };
  }
}

export type ShowTitle = CatalogueTitle & { media_type: "tv" };

/** What a person tracks, for the calendar (`CalendarService.tracked`). */
export interface Tracked {
  watchlist: TrackedTitle[];
  reminders: (TrackedTitle & { createdAt: number })[];
}
