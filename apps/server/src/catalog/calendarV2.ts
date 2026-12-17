import { runtime } from "#runtime";
import { CALENDAR_FUTURE_DAYS, CALENDAR_PAST_DAYS, CalendarService, DAY_S, FOLLOW_WATCHING_DAYS, isoDate, type CalendarEpisode, type ShowTitle, type Tracked } from "./calendar";
import type { TitleRef } from "./ref";
import type { CatalogueTmdbV2 } from "./store/catalogueTmdbV2";
import type { FastCalendar } from "./store/fastReader";
import type { CatalogueTitle } from "./store/reader";

const window = (now: number) => {
  const today = Math.floor(now / 1000 / DAY_S) * DAY_S;
  return { from: today - CALENDAR_PAST_DAYS * DAY_S, to: today + (CALENDAR_FUTURE_DAYS + 1) * DAY_S };
};

/**
 * The calendar for the v2 API: the shows a person follows, their episodes in the window
 * and what the library has of them in one statement (FastReader.calendarShows), instead
 * of a title, a season and the library read for each show. A show whose latest season
 * isn't here yet is read v1's way (which fetches it); one that's old is refreshed behind
 * the answer. Anime on AniList still come from AniList's schedule. What a person tracks
 * (My List, reminders) comes in the same statement; the films and reminded titles in one more.
 */
export class CalendarServiceV2 extends CalendarService {
  private get fast(): CatalogueTmdbV2 {
    return this.tmdb as CatalogueTmdbV2;
  }

  /** My List, reminders and the shows followed, in one statement (English; else v1's way). */
  protected override async tracked(userId: string, now: number): Promise<Tracked & { calendar?: FastCalendar }> {
    const { from, to } = window(now);
    const read = this.fast.calendarShows(userId, now - FOLLOW_WATCHING_DAYS * 86_400_000, isoDate(from), isoDate(to));
    if (!read) return super.tracked(userId, now);
    const calendar = await read;
    return { watchlist: calendar.watchlist, reminders: calendar.reminders, calendar };
  }

  /** The titles in one statement, those the profile may see. */
  protected override async allowedTitles(userId: string, refs: TitleRef[]): Promise<Map<string, CatalogueTitle | null>> {
    const allowed = await Promise.all(refs.map(async (r) => ((await this.allowed(userId, r).catch(() => false)) ? [r.id] : [])));
    const titles = await this.fast.titles(allowed.flat()).catch(() => new Map<string, CatalogueTitle>());
    return new Map(refs.map((r) => [r.id, titles.get(r.id) ?? null]));
  }

  override async episodes(userId: string, now = Date.now(), tracked?: Promise<Tracked & { calendar?: FastCalendar }>): Promise<CalendarEpisode[]> {
    const { from, to } = window(now);
    const calendar = (await (tracked ?? this.tracked(userId, now))).calendar;
    if (!calendar) return super.episodes(userId, now, tracked);
    const allowed = await Promise.all(calendar.shows.map(async (s) => ((await this.allowed(userId, { id: s.item.strata_id, type: "show" }).catch(() => false)) ? [s] : [])));
    const shows = allowed.flat();
    const asShow = (s: (typeof shows)[number]) =>
      ({ strata_id: s.item.strata_id, name: s.item.name ?? "", poster_path: s.item.poster_path, backdrop_path: s.item.backdrop_path }) as ShowTitle;
    const owned = new Map(shows.map((s) => [s.item.strata_id, new Set(s.owned)]));

    const anime = this.anilist ? shows.filter((s) => s.anilist.length > 0) : [];
    const other = shows.filter((s) => !anime.includes(s));
    const fromAnilist = this.animeEpisodes(anime.map(asShow), new Map(anime.map((s) => [s.item.strata_id, s.anilist])), from, to).catch(() => [] as CalendarEpisode[]);
    const fromCatalogue = Promise.all(
      other.map(async (s): Promise<CalendarEpisode[]> => {
        // Its latest season isn't here yet: v1's way, which fetches it.
        if (s.latest && !s.latest.fetched) {
          const full = await this.tmdb.title(s.item.strata_id).catch(() => null);
          return full?.media_type === "tv" ? this.catalogueEpisodes(full as ShowTitle, isoDate(from), isoDate(to)).catch(() => []) : [];
        }
        if (s.latest && !s.latest.fresh) runtime.background(this.tmdb.seasonOf(s.item.strata_id, s.latest.season).catch(() => null));
        const show = asShow(s);
        return s.episodes.map((e) => this.entry(show, e.season, e.episode, e.name || null, null, e.airDate));
      }),
    ).then((l) => l.flat());
    const all = [...(await fromAnilist), ...(await fromCatalogue)];
    for (const e of all) e.available = e.season !== null && !!owned.get(e.ref)?.has(`${e.season}:${e.episode}`);
    const key = (e: CalendarEpisode) => e.airsAt ?? `${e.airDate}T23:59:59Z`;
    return all.sort((a, b) => key(a).localeCompare(key(b)) || a.title.localeCompare(b.title));
  }
}
