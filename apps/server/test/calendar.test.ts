import { describe, expect, test } from "bun:test";
import { CalendarService } from "../src/catalog/calendar";
import type { TitleRef, TitleTarget } from "../src/catalog/ref";
import type { Anilist, AiringEpisode } from "../src/catalog/anime/anilist";
import type { TmdbSeason } from "../src/catalog/tmdb";
import type { EntryLink, EntryPlace } from "../src/catalog/store/ids";

const NOW = Date.parse("2026-10-29T12:00:00Z");
const DAY = 86_400;
const at = (iso: string) => Date.parse(iso) / 1000;

/** Titles by catalogue id ("drama" stands for a UUID), as the catalogue reads them back. */
const show = (strataId: string, name: string, seasons: [number, number][], next?: { season_number: number; episode_number: number; air_date?: string }) => ({
  strata_id: strataId,
  media_type: "tv" as const,
  id: 0,
  name,
  genres: [],
  poster_path: "/p.jpg",
  backdrop_path: null,
  seasons: seasons.map(([n, count]) => ({ season_number: n, name: `S${n}`, episode_count: count })),
  next_episode_to_air: next ?? null,
});
const season = (n: number, episodes: [number, string][]): TmdbSeason => ({ id: n, season_number: n, name: `S${n}`, episodes: episodes.map(([e, date]) => ({ id: e, season_number: n, episode_number: e, name: `Episode ${e}`, air_date: date })) });

const film = {
  strata_id: "film",
  media_type: "movie" as const,
  id: 50,
  title: "The Film",
  poster_path: "/f.jpg",
  backdrop_path: null,
  genres: [],
  release_dates: {
    results: [
      { iso_3166_1: "GB", release_dates: [{ type: 3, certification: "", release_date: "2026-10-23T00:00:00.000Z" }, { type: 4, certification: "", release_date: "2026-11-20T00:00:00.000Z" }, { type: 5, certification: "", release_date: "2027-02-10T00:00:00.000Z" }] },
      { iso_3166_1: "US", release_dates: [{ type: 3, certification: "", release_date: "2026-10-01T00:00:00.000Z" }] },
    ],
  },
};

const TITLES: Record<string, unknown> = {
  drama: show("drama", "The Drama", [[1, 8], [2, 8]]),
  // TMDB has one long season; AniList lists its second cour on its own, from episode 29.
  frieren: show("frieren", "Frieren", [[1, 38]]),
  old: show("old", "Old Show", [[1, 10]]),
  // Season 2 is announced for next spring.
  returning: show("returning", "Returning Show", [[1, 8]], { season_number: 2, episode_number: 1, air_date: "2027-03-04" }),
  // An anime only AniList has: each of its AniList entries is a season.
  animeOnly: show("animeOnly", "Sousou no Frieren", [[1, 28], [2, 10]]),
  blocked: show("blocked", "Above the Limit", [[1, 10]]),
  film,
};
const SEASONS: Record<string, TmdbSeason> = {
  "drama:2": season(2, [[1, "2026-10-20"], [2, "2026-10-27"], [3, "2026-11-03"], [4, "2026-12-30"]]),
  "frieren:1": season(1, [[30, "2026-10-24"], [31, "2026-10-31"]]),
  "old:1": season(1, [[1, "2019-01-01"]]),
};
/** The AniList entries each title's seasons are, by where each starts. */
const ENTRIES: Record<string, EntryLink[]> = {
  frieren: [
    { provider: "anilist", id: 154587, season: 1, offset: 0 },
    { provider: "anilist", id: 182255, season: 1, offset: 28 },
  ],
  animeOnly: [
    { provider: "anilist", id: 182255, season: 1, offset: 0 },
    { provider: "anilist", id: 888, season: 2, offset: 0 },
  ],
};

function catalogue() {
  const looked: string[] = [];
  const tmdb = {
    title: async (id: string) => (looked.push(id), TITLES[id] ?? Promise.reject(new Error("404"))),
    seasonOf: async (id: string, n: number) => SEASONS[`${id}:${n}`] ?? Promise.reject(new Error("404")),
  } as never;
  const ids = {
    entries: async (titleId: string) => ENTRIES[titleId] ?? [],
    placeEpisode: async (place: EntryPlace, episode: number) => ({ season: place.season ?? 1, episode: place.offset + episode }),
  } as never;
  return { tmdb, ids, looked };
}

const tracked = (titleIds: string[], type: "movie" | "show" = "show") => titleIds.map((titleId) => ({ titleId, type }));

function service(watchlist: string[], airing: AiringEpisode[], inLibrary: string[] = [], allowed: (id: string) => boolean = () => true) {
  const { tmdb, ids, looked } = catalogue();
  const asked: { ids: number[]; from: number; to: number }[] = [];
  const anilist = { airing: async (mediaIds: number[], from: number, to: number) => (asked.push({ ids: mediaIds, from, to }), airing) } as unknown as Anilist;
  const library = { filesFor: (title: TitleRef, s: number, e: number) => (inLibrary.includes(`${title.id}:${s}:${e}`) ? [{}] : []) } as never;
  const progress = { history: async () => [], reminders: async () => [], watchlist: async () => tracked(watchlist) } as never;
  const checked: string[] = [];
  const calendar = new CalendarService(tmdb, ids, library, progress, anilist, async (_, title) => (checked.push(title.id), allowed(title.id)));
  return { calendar, asked, looked, checked };
}

describe("calendar", () => {
  test("TV from the catalogue's air dates and anime from AniList times, in order, within the last week and next month", async () => {
    const { calendar, asked } = service(["drama", "frieren", "old"], [
      { mediaId: 182255, episode: 2, airingAt: at("2026-10-24T15:00:00Z") },
      { mediaId: 182255, episode: 3, airingAt: at("2026-10-31T15:00:00Z") },
      { mediaId: 182255, episode: 4, airingAt: at("2026-11-07T15:00:00Z") },
    ], ["drama:2:2"]);
    const items = await calendar.episodes("u1", NOW);
    // Episode 1 (Oct 20) is more than a week ago, episode 4 (Dec 30) more than a month ahead.
    // AniList's second-cour entry is placed in the show's season 1, from episode 29.
    expect(items.map((i) => [i.ref, i.title, i.season, i.episode, i.airDate, i.airsAt])).toEqual([
      ["frieren", "Frieren", 1, 30, "2026-10-24", "2026-10-24T15:00:00.000Z"],
      ["drama", "The Drama", 2, 2, "2026-10-27", null],
      ["frieren", "Frieren", 1, 31, "2026-10-31", "2026-10-31T15:00:00.000Z"],
      ["drama", "The Drama", 2, 3, "2026-11-03", null],
      // Not in the catalogue's season yet: placed all the same, without a name.
      ["frieren", "Frieren", 1, 32, "2026-11-07", "2026-11-07T15:00:00.000Z"],
    ]);
    expect(items.find((i) => i.episode === 2)!.available).toBe(true);
    expect(items.find((i) => i.episode === 30)!.name).toBe("Episode 30");
    expect(items.find((i) => i.episode === 32)!.name).toBeNull();
    // Only the anime asks AniList, for every entry of it and the whole window, in one request.
    expect(asked).toEqual([{ ids: [154587, 182255], from: at("2026-10-22T00:00:00Z"), to: at("2026-10-29T00:00:00Z") + 31 * DAY }]);
  });

  test("an anime only AniList has: each entry airing is placed in its season of the show", async () => {
    const { calendar } = service(["animeOnly"], [
      { mediaId: 888, episode: 3, airingAt: at("2026-10-31T15:00:00Z") },
      // An entry nobody's list has a title for.
      { mediaId: 999, episode: 9, airingAt: at("2026-11-01T15:00:00Z") },
    ], ["animeOnly:2:3"]);
    expect(await calendar.episodes("u1", NOW)).toEqual([
      { ref: "animeOnly", title: "Sousou no Frieren", posterUrl: expect.stringContaining("/p.jpg"), backdropUrl: null, season: 2, episode: 3, name: null, airsAt: "2026-10-31T15:00:00.000Z", airDate: "2026-10-31", available: true },
    ]);
  });

  test("shows above the profile's content limit stay off its calendar, without being looked up", async () => {
    const { calendar, asked, looked, checked } = service(["drama", "frieren", "blocked"], [{ mediaId: 182255, episode: 3, airingAt: at("2026-10-31T15:00:00Z") }], [], (id) => id === "drama");
    const items = await calendar.episodes("u1", NOW);
    expect(new Set(items.map((i) => i.title))).toEqual(new Set(["The Drama"]));
    // The profile's limit is asked by catalogue id; titles above it aren't read.
    expect(checked).toEqual(["drama", "frieren", "blocked"]);
    expect(looked).toEqual(["drama"]);
    expect(asked).toEqual([]);
  });

  test("an empty list, or titles the catalogue can't find, make an empty calendar", async () => {
    expect(await service([], []).calendar.episodes("u1", NOW)).toEqual([]);
    expect(await service(["missing"], []).calendar.episodes("u1", NOW)).toEqual([]);
  });
});

describe("calendar entries (ItsOut-style)", () => {
  const make = (opts: { inLibrary?: string[]; readyElsewhere?: string[]; reminders?: { titleId: string; type: "movie" | "show" }[]; slowMs?: number; airing?: AiringEpisode[]; watchlist?: { titleId: string; type: "movie" | "show" }[]; history?: unknown[] } = {}) => {
    const { tmdb, ids } = catalogue();
    const anilist = { airing: async () => opts.airing ?? [] } as unknown as Anilist;
    const library = {
      filesFor: (title: TitleRef, s: number, e: number) => ((opts.inLibrary ?? []).includes(`${title.id}:${s}:${e}`) ? [{}] : []),
      availability: async () => new Map(),
    } as never;
    // The Drama isn't on the list: it's followed because it's being watched.
    const progress = {
      reminders: async () => opts.reminders ?? [],
      history: async () => opts.history ?? [{ mediaType: "episode", titleId: "drama", season: 2, episode: 1, updatedAt: NOW - 3 * DAY * 1000 }],
      watchlist: async () => opts.watchlist ?? tracked(["film"], "movie"),
    } as never;
    const asked: string[] = [];
    const calendar = new CalendarService(tmdb, ids, library, progress, anilist, async () => true, () => "GB", async (target: TitleTarget) => {
      const key = `${target.titleId}:${target.season ?? ""}:${target.episode ?? ""}`;
      asked.push(key);
      if (opts.slowMs) await Bun.sleep(opts.slowMs);
      return (opts.readyElsewhere ?? []).includes(key);
    });
    return { calendar, asked };
  };

  test("shows being watched are followed; films on the list come in with their releases in the household's region", async () => {
    const { entries } = await make().calendar.entries("u1", NOW);
    expect(entries.map((e) => [e.kind, e.ref, e.title, e.label, e.date])).toEqual([
      ["movie", "film", "The Film", "In cinemas", "2026-10-23"],
      ["episode", "drama", "The Drama", "S2 E2 · Episode 2", "2026-10-27"],
      ["episode", "drama", "The Drama", "S2 E3 · Episode 3", "2026-11-03"],
      ["movie", "film", "The Film", "Out to stream or rent", "2026-11-20"],
    ]);
    expect(entries[3]!.alert).toEqual({ title: "The Film", body: "The Film is out to stream or rent today." });
    expect(entries[1]!.alert!.body).toBe("S2 E2 · Episode 2 airs today.");
    expect(entries[1]!.play).toEqual({ season: 2, episode: 2 });
  });

  test("out and playable is ready: from the library, or ready elsewhere for recent ones, with a ready-to-play note", async () => {
    const { entries } = await make({ readyElsewhere: ["drama:2:2"] }).calendar.entries("u1", NOW);
    const ep = entries.find((e) => e.label.startsWith("S2 E2"))!;
    expect(ep.ready).toBe(true);
    expect(ep.alert).toEqual({ title: "The Drama", body: "S2 E2 · Episode 2 of The Drama is ready to play in Strata.", now: true });
    // Not out yet: never ready.
    expect(entries.find((e) => e.label.startsWith("S2 E3"))!.ready).toBe(false);
  });

  test("reminded titles come in up to a year ahead, one entry for a show's next premiere, with its notification", async () => {
    const { entries } = await make({ reminders: [{ type: "movie", titleId: "film" }, { type: "show", titleId: "returning" }] }).calendar.entries("u1", NOW);
    const later = entries.filter((e) => e.date > "2026-12-01").map((e) => [e.kind, e.title, e.label, e.date]);
    expect(later).toEqual([
      ["movie", "The Film", "Out on disc", "2027-02-10"],
      ["episode", "Returning Show", "Season 2 premieres", "2027-03-04"],
    ]);
    expect(entries.find((e) => e.title === "Returning Show")!.alert).toEqual({ title: "Returning Show", body: "Returning Show season 2 premieres today." });
    // Not reminded: the calendar keeps to its month.
    expect((await make().calendar.entries("u1", NOW)).entries.some((e) => e.date > "2026-12-01")).toBe(false);
  });

  test("an anime episode's readiness is asked by the show's own numbering, whichever AniList entry aired it", async () => {
    const { calendar, asked } = make({
      watchlist: tracked(["frieren"]),
      history: [],
      airing: [{ mediaId: 182255, episode: 3, airingAt: at("2026-10-28T15:00:00Z") }],
      readyElsewhere: ["frieren:1:31"],
    });
    const { entries } = await calendar.entries("u1", NOW);
    expect(entries.find((e) => e.ref === "frieren")).toMatchObject({ play: { season: 1, episode: 31 }, ready: true });
    expect(asked).toEqual(["frieren:1:31"]);
  });

  test("a slow ready check doesn't hold the calendar up: it answers without it", async () => {
    const started = performance.now();
    const { entries } = await make({ readyElsewhere: ["drama:2:2"], slowMs: 3000 }).calendar.entries("u1", NOW);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(entries.find((e) => e.label.startsWith("S2 E2"))!.ready).toBe(false);
  });
});
