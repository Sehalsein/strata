import { describe, expect, test } from "bun:test";
import { AnimeIds, fileAnimeIdStore } from "../src/catalog/anime/ids";
import { relevant, type Release } from "../src/sources/discovery";
import { AnimeMatcher, pickAnime, resolveEpisode } from "../src/catalog/anime/match";
import type { Anilist } from "../src/catalog/anime/anilist";
import type { Tmdb } from "../src/catalog/tmdb";
import type { Kitsu } from "../src/catalog/anime/kitsu";
import { CatalogService } from "../src/catalog/service";
import type { EntryPlace } from "../src/catalog/store/ids";
import type { TitleType } from "../src/catalog/ref";
import { parseFileName } from "../src/media/parse";

// Real entries from Fribb/anime-lists (trimmed).
const RAW = [
  { type: "TV", anilist_id: 154587, kitsu_id: 46474, themoviedb_id: { tv: 209867 }, season: { tvdb: 1, tmdb: 1 } }, // Frieren
  { type: "TV", anilist_id: 182255, kitsu_id: 49240, themoviedb_id: { tv: 209867 }, season: { tvdb: 2, tmdb: 1 }, episode_offset: { tmdb: 28 } }, // Frieren S2
  { type: "TV", anilist_id: 21, kitsu_id: 12, themoviedb_id: { tv: 37854 } }, // One Piece: absolute
  { type: "MOVIE", anilist_id: 21519, kitsu_id: 11614, themoviedb_id: { movie: [372058] } }, // Your Name.
];

const ids = () => {
  const map = new AnimeIds(fileAnimeIdStore("/nonexistent"));
  map.index(RAW);
  return map;
};

/** Where the catalogue has each AniList entry: its title, the season it's part of, how far in it starts. */
const PLACES: Record<number, EntryPlace> = {
  154587: { titleId: "frieren", season: 1, offset: 0 },
  182255: { titleId: "frieren", season: 1, offset: 28 }, // Frieren S2: TMDB's S1 from E29
  21: { titleId: "one-piece", season: null, offset: 0 }, // numbered straight through
  21519: { titleId: "your-name", season: null, offset: 0 },
  999: { titleId: "brand-new", season: 1, offset: 0 }, // on AniList only
  20958: { titleId: "aot", season: 2, offset: 0 },
};
const KINDS: Record<string, TitleType> = { "your-name": "movie" };

/** The catalogue's ids, as the matcher and the Anime tab use them; `known` are linked already. */
const catalogue = (known: number[] = []) => {
  const placed: number[] = [];
  return {
    placed,
    async anilist(_tmdb: unknown, id: number): Promise<EntryPlace> {
      placed.push(id);
      const at = PLACES[id];
      if (!at) throw new Error(`AniList ${id} wasn't placed in the catalogue`);
      return at;
    },
    async linkedAll(_provider: string, list: string[]) {
      return new Map(list.flatMap((id) => (known.includes(Number(id)) && PLACES[Number(id)] ? [[id, PLACES[Number(id)]!] as const] : [])));
    },
    async types(list: string[]) {
      return new Map(list.map((id) => [id, KINDS[id] ?? "show"]));
    },
    // An entry's episode, counted from where the entry starts in its season.
    async placeEpisode(at: EntryPlace, episode: number) {
      return { season: at.season ?? 1, episode: at.offset + episode };
    },
    async tmdb(_tmdb: unknown, type: string, id: number) {
      return `tmdb-${type}-${id}`;
    },
  };
};

describe("a show's seasons", () => {
  // Attack on Titan, trimmed: TV seasons on TMDB S1-S3, an OVA on TMDB's specials, a film.
  const aot = () => {
    const map = new AnimeIds(fileAnimeIdStore("/nonexistent"));
    map.index([
      { type: "TV", anilist_id: 20958, themoviedb_id: { tv: 1429 }, season: { tmdb: 2 } },
      { type: "TV", anilist_id: 16498, themoviedb_id: { tv: 1429 }, season: { tmdb: 1 } },
      { type: "OVA", anilist_id: 18397, themoviedb_id: { tv: 1429 }, season: { tmdb: 0 } },
      { type: "TV", anilist_id: 99147, themoviedb_id: { tv: 1429 }, season: { tmdb: 3 } },
      { type: "TV", anilist_id: 104578, themoviedb_id: { tv: 1429 }, season: { tmdb: 3 }, episode_offset: { tmdb: 12 } },
      { type: "MOVIE", anilist_id: 20811, themoviedb_id: { tv: 1429 } },
      { type: "TV", anilist_id: 777 },
    ]);
    return map;
  };

  test("TV entries of one TMDB show are its seasons, in TMDB order; OVAs, films and lone entries stand alone", () => {
    const map = aot();
    expect(map.seasons(99147)).toEqual([16498, 20958, 99147, 104578]);
    expect(map.showOf(104578)).toEqual({ id: 16498, season: 4 });
    expect(map.showOf(16498)).toEqual({ id: 16498, season: 1 });
    expect(map.seasons(18397)).toEqual([18397]);
    expect(map.seasons(20811)).toEqual([20811]);
    expect(map.showOf(777)).toEqual({ id: 777, season: 1 });
    expect(map.seasonEntry(16498, 3)).toBe(99147);
    expect(map.seasonEntry(16498, 5)).toBeUndefined();
    // A later season's id isn't the show's.
    expect(map.seasonEntry(20958, 1)).toBeUndefined();
    expect(map.seasonEntry(777, 1)).toBe(777);
  });
});

describe("anime episode numbering", () => {
  const frieren = [{ season: 1, episodes: 38 }];
  const onePiece = [
    { season: 1, episodes: 61 },
    { season: 2, episodes: 16 },
    { season: 22, episodes: 1100 }, // stand-in for the long tail of arcs
  ];

  test("an episode within the matched entry keeps its TMDB season", () => {
    const map = ids();
    expect(resolveEpisode(map.show(209867), map.anilist(154587)!, undefined, 12, frieren)).toEqual({ season: 1, episode: 12 });
  });

  test('"S2 - 03" uses the S2 entry TMDB season and offset', () => {
    const map = ids();
    expect(resolveEpisode(map.show(209867), map.anilist(154587)!, 2, 3, frieren)).toEqual({ season: 1, episode: 31 });
  });

  test("absolute numbers walk TMDB's seasons", () => {
    const map = ids();
    expect(resolveEpisode(map.show(37854), map.anilist(21)!, undefined, 70, onePiece)).toEqual({ season: 2, episode: 9 });
    expect(resolveEpisode(map.show(37854), map.anilist(21)!, undefined, 1122, onePiece)).toEqual({ season: 22, episode: 1045 });
  });
});

describe("picking the AniList result", () => {
  const results = [
    { id: 182255, format: "TV", title: { romaji: "Sousou no Frieren 2nd Season", english: "Frieren: Beyond Journey's End Season 2" } },
    { id: 154587, format: "TV", title: { romaji: "Sousou no Frieren", english: "Frieren: Beyond Journey's End" }, synonyms: ["Frieren at the Funeral"] },
  ];

  test("matches the romaji title exactly, ignoring the sequel", () => {
    expect(pickAnime(results, parseFileName("[SubsPlease] Sousou no Frieren - 12 (1080p).mkv"))?.id).toBe(154587);
  });

  test("matches the English title too", () => {
    expect(pickAnime(results, { kind: "episode", title: "Frieren Beyond Journey's End", episode: 3, anime: true })?.id).toBe(154587);
  });

  test("nothing close enough gives no match", () => {
    expect(pickAnime(results, { kind: "episode", title: "Chainsaw Man", episode: 1, anime: true })).toBeNull();
  });
});

describe("AnimeMatcher", () => {
  test("a fansub file becomes its AniList entry's place in the catalogue, the episode numbered as the show numbers it", async () => {
    const anilist = {
      search: async () => [{ id: 182255, format: "TV", title: { romaji: "Sousou no Frieren 2nd Season" } }, { id: 154587, format: "TV", title: { romaji: "Sousou no Frieren" } }],
    } as unknown as Anilist;
    const map = ids();
    map.ready = async () => {};
    const ids_ = catalogue();
    const matcher = new AnimeMatcher(anilist, map, {} as Tmdb, ids_ as never);
    // "S2 - 02" picks Frieren, and the id list's S2 entry, which starts at the show's S1 E29.
    expect(await matcher.match(parseFileName("[SubsPlease] Sousou no Frieren S2 - 02 (1080p) [ABCD1234].mkv"))).toEqual({ titleId: "frieren", type: "show", season: 1, episode: 30 });
    expect(ids_.placed.at(-1)).toBe(182255);
    expect(await matcher.match(parseFileName("[SubsPlease] Sousou no Frieren - 12 (1080p).mkv"))).toEqual({ titleId: "frieren", type: "show", season: 1, episode: 12 });
    // Numbered on from S1 ("- 30"): the same episode.
    expect(await matcher.match(parseFileName("[SubsPlease] Sousou no Frieren - 30 (1080p).mkv"))).toEqual({ titleId: "frieren", type: "show", season: 1, episode: 30 });
  });

  test("titles the id list doesn't know yet keep the file's episode; films are films", async () => {
    const anilist = {
      search: async (q: string) => (q.includes("Kimi") ? [{ id: 21519, format: "MOVIE", title: { romaji: "Kimi no Na wa." } }] : [{ id: 999, format: "TV", title: { romaji: "Brand New Anime" } }]),
    } as unknown as Anilist;
    const map = ids();
    map.ready = async () => {};
    const matcher = new AnimeMatcher(anilist, map, {} as Tmdb, catalogue() as never);
    expect(await matcher.match(parseFileName("[SubsPlease] Brand New Anime - 07 (1080p).mkv"))).toEqual({ titleId: "brand-new", type: "show", season: 1, episode: 7 });
    expect(await matcher.match(parseFileName("[Group] Kimi no Na wa. (2016) (1080p).mkv"))).toEqual({ titleId: "your-name", type: "movie" });
  });

  test("AniList being down leaves the file for later rather than matching it to TMDB", async () => {
    const { AnilistUnavailableError } = await import("../src/catalog/anime/anilist");
    const anilist = { search: async () => Promise.reject(new AnilistUnavailableError()) } as unknown as Anilist;
    const map = ids();
    map.ready = async () => {};
    const { Matcher } = await import("../src/catalog/matcher");
    const tmdb = { searchShow: async () => ({ results: [{ id: 209867, name: "Sousou no Frieren" }] }) } as unknown as Tmdb;
    const ids_ = catalogue();
    const matcher = new Matcher(tmdb, ids_ as never, new AnimeMatcher(anilist, map, tmdb, ids_ as never));
    await expect(matcher.match(parseFileName("[SubsPlease] Sousou no Frieren - 12 (1080p).mkv"))).rejects.toThrow("AniList");
  });
});

test("films map to TMDB (the list gives movie ids as an array)", () => {
  expect(ids().kitsu(11614)?.tmdbMovie).toBe(372058);
  expect(ids().anilist(21519)?.tmdbMovie).toBe(372058);
});

describe("add-on anime ids", () => {
  test("add-ons' anime picks count as the episode whatever their own numbering", () => {
    const release = (title: string, targeted: boolean): Release => ({ hash: "a".repeat(40), title, origin: "addon", cached: false, isPack: false, targeted, parsed: parseFileName(title) });
    const target = { mediaType: "episode" as const, titleId: "frieren", season: 1, episode: 30 };
    expect(relevant(release("[SubsPlease] Sousou no Frieren - 02 (1080p)", true), target)).toBe(true);
    expect(relevant(release("[SubsPlease] Sousou no Frieren - 02 (1080p)", false), target)).toBe(false);
  });
});

test("malformed entries in the downloaded list are ignored, not trusted", () => {
  const map = new AnimeIds(fileAnimeIdStore("/nonexistent"));
  map.index([
    { anilist_id: 1, themoviedb_id: { tv: "../movie/1" as unknown as number }, season: { tmdb: -3 }, episode_offset: { tmdb: 1.5 } },
    { anilist_id: 2, themoviedb_id: { tv: 42 }, season: { tvdb: 1, tmdb: 1 } },
    null as unknown as object,
  ]);
  // An invalid season/offset drops the whole entry instead of turning it "absolute".
  expect(map.anilist(1)).toBeUndefined();
  expect(map.show(42)[0]?.anilistId).toBe(2);
});

test("AniList: identical lookups share one request, failures back off", async () => {
  const { Anilist } = await import("../src/catalog/anime/anilist");
  const { startTestServer } = await import("./helpers");
  const server = await startTestServer();
  let calls = 0;
  const anilist = new Anilist(server.services.cache, (async () => {
    calls++;
    return new Response("busy", { status: 500 });
  }) as unknown as typeof fetch);
  const [a, b] = await Promise.all([anilist.media(7), anilist.media(7)]);
  expect([a, b]).toEqual([null, null]);
  expect(calls).toBe(1); // shared
  await anilist.media(7);
  expect(calls).toBe(1); // failed recently: not retried
  server.services.shutdown();
});

describe("Kitsu", () => {
  const kitsuWith = async (body: unknown, seen: string[]) => {
    const { Kitsu } = await import("../src/catalog/anime/kitsu");
    const { startTestServer } = await import("./helpers");
    const server = await startTestServer();
    const kitsu = new Kitsu(server.services.cache, (async (url: string) => {
      seen.push(decodeURIComponent(String(url)));
      return Response.json(body);
    }) as unknown as typeof fetch);
    return { kitsu, server };
  };

  test("season rails ask for this and last season, wrapping the year", async () => {
    const seen: string[] = [];
    const { kitsu, server } = await kitsuWith({ data: [{ id: "46474", attributes: {} }] }, seen);
    expect(await kitsu.rail("series", "season", { now: new Date("2026-01-15") })).toEqual([46474]);
    await kitsu.rail("series", "lastSeason", { now: new Date("2026-01-15"), category: "isekai" });
    await kitsu.rail("series", "top", { category: "../evil" });
    expect(seen[0]).toContain("filter[season]=winter&filter[seasonYear]=2026");
    expect(seen[1]).toContain("filter[season]=fall&filter[seasonYear]=2025");
    expect(seen[1]).toContain("filter[categories]=isekai");
    expect(seen[2]).not.toContain("categories"); // unknown categories are dropped
    server.services.shutdown();
  });

  test("a file AniList can't place is matched through Kitsu's search, to the AniList entry", async () => {
    const seen: string[] = [];
    const { kitsu, server } = await kitsuWith({ data: [{ id: "46474", attributes: { canonicalTitle: "Sousou no Frieren", titles: { en_jp: "Sousou no Frieren" }, subtype: "TV", startDate: "2023-09-29" } }] }, seen);
    const anilist = { search: async () => [] } as unknown as Anilist;
    const map = ids();
    map.ready = async () => {};
    const ids_ = catalogue();
    const matcher = new AnimeMatcher(anilist, map, {} as Tmdb, ids_ as never, kitsu);
    expect(await matcher.match(parseFileName("[SubsPlease] Sousou no Frieren - 12 (1080p).mkv"))).toEqual({ titleId: "frieren", type: "show", season: 1, episode: 12 });
    expect(ids_.placed).toEqual([154587]);
    server.services.shutdown();
  });
});

test("an unreadable anime id list is thrown away and retried later, not reread on every lookup", async () => {
  const { mkdtempSync, writeFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "strata-anime-"));
  writeFileSync(join(dir, "anime-ids.json"), "{not json");
  let downloads = 0;
  const map = new AnimeIds(fileAnimeIdStore(dir), (async () => {
    downloads++;
    return new Response("busy", { status: 503 });
  }) as unknown as typeof fetch);
  await map.ready();
  expect(existsSync(join(dir, "anime-ids.json"))).toBe(false);
  await map.ready();
  await map.ready();
  expect(downloads).toBe(1); // one try for a fresh copy, then a pause before the next
});

test("on Workers lookups never download the list; only the refreshAnimeIds job does", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "strata-anime-"));
  let downloads = 0;
  const map = new AnimeIds(
    fileAnimeIdStore(dir),
    (async () => {
      downloads++;
      return Response.json(Array.from({ length: 1000 }, (_, i) => ({ anilist_id: i + 1, themoviedb_id: { tv: i + 1 } })));
    }) as unknown as typeof fetch,
    false,
  );
  await map.ready();
  expect(downloads).toBe(0);
  expect(map.size).toBe(0);
  await map.refresh();
  expect(downloads).toBe(1);
  expect(map.anilist(5)?.tmdbTv).toBe(5);
});

describe("anime tab sections", () => {
  /** The catalogue's titles, as its lists give them (TMDB's shape, with the catalogue's id). */
  const ITEMS: Record<string, object> = {
    frieren: { name: "Frieren", media_type: "tv", overview: "An elf's journey.", poster_path: "/frieren.jpg", backdrop_path: "/frieren-b.jpg", vote_average: 8.9, first_air_date: "2023-09-29" },
    "one-piece": { name: "One Piece", media_type: "tv", overview: "Pirates.", poster_path: "/op.jpg", backdrop_path: "/op-b.jpg", first_air_date: "1999-10-20" },
    "your-name": { title: "Your Name.", media_type: "movie", overview: "Two strangers.", poster_path: "/yn.jpg", backdrop_path: "/yn-b.jpg", release_date: "2016-08-26" },
    // No synopsis: not in the spotlight.
    "brand-new": { name: "Brand New Anime", media_type: "tv", overview: "", poster_path: "/bn.jpg" },
    aot: { name: "Attack on Titan", media_type: "tv", overview: "Walls.", poster_path: "/aot.jpg" },
  };
  const tmdb = {
    language: "en-US",
    items: async (list: string[]) => new Map(list.flatMap((id, n) => (ITEMS[id] ? [[id, { id: n + 1, strata_id: id, ...ITEMS[id] }] as const] : []))),
    // The title's details: its full-size backdrop and logo, for the spotlight (none for the film here).
    title: async (id: string) =>
      id === "your-name"
        ? Promise.reject(new Error("offline"))
        : { strata_id: id, backdrop_path: `/${id}-full.jpg`, images: { logos: [{ file_path: `/${id}-logo.png`, iso_639_1: "en" }] } },
  };
  const library = { availability: async () => new Map() } as never;
  const service = (anilist: unknown, ids_ = catalogue()) => {
    const map = ids();
    map.ready = async () => {};
    return new CatalogService(tmdb as never, ids_ as never, library, {} as never, () => ({}) as never, { ids: map, anilist: anilist as Anilist });
  };
  const catalog = (home: unknown, ids_ = catalogue()) => service({ home: async () => home }, ids_);
  const card = (id: number, format: string, english: string | null, extra: object = {}) => ({ id, format, title: { english, romaji: `${english ?? "Romaji"} (romaji)` }, seasonYear: 2023, ...extra });
  // Frieren's two seasons are one show; 999 is on AniList only.
  const all = [card(154587, "TV", "Frieren", { episodes: 28 }), card(182255, "TV", "Frieren Season 2", { episodes: 10 }), card(21, "TV", "One Piece"), card(21519, "MOVIE", "Your Name.", { episodes: 1 }), card(999, "TV", null)];
  const fall = { season: "FALL", year: 2026 };
  const empty = { currentSeason: fall, trending: [], season: [], airing: [], popular: [], favourites: [], completed: [], upcoming: [], latest: [] };

  test("AniList's lists become the hero and rails of the catalogue's titles, a show's seasons one card", async () => {
    // One Piece is linked already; one entry nobody can place is left out.
    const ids_ = catalogue([21]);
    const shelves = await catalog(
      {
        currentSeason: fall,
        trending: [...all, card(404404, "TV", "Nobody Has This")],
        season: all,
        airing: all,
        popular: all,
        favourites: all,
        completed: all,
        upcoming: [],
        latest: [{ ...all[1]!, aired: { episode: 4, airingAt: 0 } }, { ...all[2]!, aired: { episode: 1150, airingAt: 0 } }, card(20958, "TV", "Attack on Titan Season 2", { aired: { episode: 5, airingAt: 0 } }), all[3]!],
      },
      ids_,
    ).animePage();
    expect(shelves.map((s) => [s.id, s.title, s.style ?? null])).toEqual([
      ["anime-spotlight", "Spotlight", "hero"],
      ["anime-trending", "Trending", null],
      ["anime-this-season", "Fall 2026 Anime", null],
      ["anime-latest-episodes", "Latest Episodes", null],
      ["anime-top-airing", "Airing Now", null],
      ["anime-most-popular", "Popular", null],
      ["anime-most-favorite", "Fan Favorites", null],
      ["anime-latest-completed", "Recently Finished", null],
    ]); // Coming Soon has nothing, so it's left out
    expect(ids_.placed).not.toContain(21);
    const trending = shelves[1]!.items;
    // Frieren's two seasons are one show, where it first comes; the title only AniList has is kept.
    expect(trending.map((c) => [c.ref, c.type, c.title])).toEqual([
      ["frieren", "show", "Frieren"],
      ["one-piece", "show", "One Piece"],
      ["your-name", "movie", "Your Name."],
      ["brand-new", "show", "Brand New Anime"],
    ]);
    expect(trending[0]).toMatchObject({ overview: "An elf's journey.", posterUrl: "https://image.tmdb.org/t/p/w342/frieren.jpg", rating: 8.9, year: 2023 });
    // The hero: titles with a synopsis, on the title's full-size backdrop and logo where its details have them.
    const hero = shelves[0]!.items;
    expect(hero.map((c) => c.ref)).toEqual(["frieren", "one-piece", "your-name"]);
    expect(hero.map((c) => c.backdropUrl)).toEqual([
      "https://image.tmdb.org/t/p/original/frieren-full.jpg",
      "https://image.tmdb.org/t/p/original/one-piece-full.jpg",
      "https://image.tmdb.org/t/p/w780/yn-b.jpg",
    ]);
    expect(hero[0]!.logoUrl).toBe("https://image.tmdb.org/t/p/w500/frieren-logo.png");
    expect(hero.map((c) => c.eyebrow)).toEqual(["#1 in Anime", "#2 in Anime", "#3 in Anime"]);
    // Latest Episodes: each episode as the show numbers it (Frieren S2's 4th is the show's 32nd).
    expect(shelves[3]!.items.map((c) => [c.ref, c.badge])).toEqual([
      ["frieren", "Episode 32"],
      ["one-piece", "Episode 1150"],
      ["aot", "S2 · E5"],
      ["your-name", undefined],
    ]);
  });

  test("a later season is the show's card even when the first season isn't in the list", async () => {
    const shelves = await catalog({ ...empty, trending: [all[1]!, all[2]!, all[3]!] }).animePage();
    expect(shelves.find((s) => s.id === "anime-trending")!.items.map((c) => [c.ref, c.title])).toEqual([
      ["frieren", "Frieren"],
      ["one-piece", "One Piece"],
      ["your-name", "Your Name."],
    ]);
  });

  test('an upcoming later season is labelled "New season"', async () => {
    // Frieren S2 (the show's S1 from E29) and Attack on Titan S2: new seasons of shows already out.
    const later = [all[1]!, all[2]!, all[3]!, card(20958, "TV", "Attack on Titan Season 2")];
    const shelves = await catalog({ ...empty, upcoming: later }).animePage();
    const upcoming = shelves.find((s) => s.id === "anime-upcoming")!.items;
    expect(upcoming.map((c) => [c.ref, c.badge])).toEqual([
      ["frieren", "New season"],
      ["one-piece", undefined],
      ["your-name", undefined],
      ["aot", "New season"],
    ]);
  });

  test("each rail links to its full list, which has every title AniList ranks", async () => {
    const home = { ...empty, trending: all, season: all, airing: all };
    const shelves = await catalog(home).animePage();
    expect(shelves.find((s) => s.id === "anime-trending")!.more).toBe("trending");
    expect(shelves.find((s) => s.id === "anime-this-season")!.more).toBe("season");
    expect(shelves.find((s) => s.id === "anime-top-airing")!.more).toBe("airing");
    const asked: string[] = [];
    const full = service({ home: async () => home, list: async (name: string) => (asked.push(name), all) });
    const trending = await full.animeList("trending");
    expect(trending!.title).toBe("Trending");
    expect(trending!.items.map((c) => c.ref)).toEqual(["frieren", "one-piece", "your-name", "brand-new"]); // Frieren's two seasons are one
    expect((await full.animeList("season"))!.title).toMatch(/^(Winter|Spring|Summer|Fall) \d{4} Anime$/);
    expect(asked).toEqual(["trending", "season"]);
    expect(await full.animeList("../evil")).toBeNull();
  });

  test("when AniList can't answer, the tab falls back to Kitsu's rails (none here)", async () => {
    expect(await catalog(null).animePage()).toEqual([]);
  });
});

describe("home", () => {
  test("doesn't wait for new anime still being brought in, and visits meanwhile share that work", async () => {
    const asked: number[] = [];
    let bringIn!: (at: EntryPlace) => void;
    const slow = new Promise<EntryPlace>((resolve) => (bringIn = resolve));
    const ids_ = {
      ...catalogue(),
      // Frieren is placed at once; the other waits its turn at AniList.
      kitsu: (_tmdb: unknown, id: number) => (asked.push(id), id === 1 ? Promise.resolve(PLACES[154587]!) : slow),
    };
    const item = { id: 1, strata_id: "frieren", name: "Frieren", media_type: "tv", overview: "An elf's journey.", poster_path: "/f.jpg", backdrop_path: "/f-b.jpg" };
    const none = async () => ({ results: [] });
    const tmdb = { language: "en-US", trending: none, discover: none, items: async (list: string[]) => new Map(list.includes("frieren") ? [["frieren", item]] : []), title: async () => item };
    const map = ids();
    map.ready = async () => {};
    const kitsu = { rail: async () => [2, 1] } as unknown as Kitsu;
    const catalog = new CatalogService(tmdb as never, ids_ as never, { availability: async () => new Map() } as never, {} as never, () => ({}) as never, { ids: map, anilist: {} as Anilist, kitsu });

    const visits = await Promise.all([catalog.homeCatalog(), catalog.homeCatalog()]);
    for (const shelves of visits) expect(shelves.find((s) => s.id === "featured")?.items.map((i) => i.ref)).toEqual(["frieren"]);
    expect(asked.filter((id) => id === 2)).toHaveLength(1);
    bringIn(PLACES[21]!);
  });

  test("doesn't wait for a slow list of new anime either, and brings in what's on it once it's here", async () => {
    let answer!: (ids: number[]) => void;
    const list = new Promise<number[]>((resolve) => (answer = resolve));
    let placed!: (id: number) => void;
    const bringingIn = new Promise<number>((resolve) => (placed = resolve));
    const ids_ = { ...catalogue(), kitsu: async (_tmdb: unknown, id: number) => (placed(id), PLACES[154587]!) };
    const none = async () => ({ results: [] });
    const tmdb = { language: "en-US", trending: none, discover: none, items: async () => new Map(), title: async () => null };
    const map = ids();
    map.ready = async () => {};
    const kitsu = { rail: () => list } as unknown as Kitsu;
    const catalog = new CatalogService(tmdb as never, ids_ as never, { availability: async () => new Map() } as never, {} as never, () => ({}) as never, { ids: map, anilist: {} as Anilist, kitsu });

    expect(await catalog.homeCatalog()).toEqual([]);
    answer([7]);
    expect(await bringingIn).toBe(7);
  });
});

describe("shows tab", () => {
  const today = new Date().toISOString().slice(0, 10);
  const item = (id: number, extra: Record<string, unknown> = {}) => ({ id, strata_id: `show-${id}`, media_type: "tv", name: `Show ${id}`, overview: "…", poster_path: "/p.jpg", backdrop_path: "/b.jpg", original_language: "en", genre_ids: [18], ...extra });
  const page = (ids: number[]) => ({ results: ids.map((id) => item(id)) });
  const tmdb = {
    language: "en-US",
    trending: async () => page([1, 2, 3, 4]),
    popular: async () => page([1, 2, 3]),
    topRated: async () => page([2, 3, 4]),
    discover: async () => page([1, 2, 3, 4]),
    // 1–3 had an episode this week; 4's last one aired long ago.
    title: async (strataId: string) => {
      const id = Number(strataId.replace("show-", ""));
      return item(id, { last_episode_to_air: { season_number: 2, episode_number: id, air_date: id === 4 ? "2020-01-01" : today } });
    },
  };
  const library = { availability: async () => new Map() } as never;

  test("rails like the Anime tab's, with the episode that just aired on each latest card", async () => {
    const shelves = await new CatalogService(tmdb as never, {} as never, library, {} as never, () => ({}) as never).showsPage();
    expect(shelves.map((s) => [s.id, s.style ?? null])).toEqual([
      ["shows-spotlight", "hero"],
      ["shows-trending", null],
      ["shows-latest-episodes", null],
      ["shows-new", null],
      ["shows-popular", null],
      ["shows-top-rated", null],
      ["shows-coming-soon", null],
    ]);
    expect(shelves[0]!.items[0]!.eyebrow).toBe("#1 in Shows");
    expect(shelves[1]!.items.map((c) => c.ref)).toEqual(["show-1", "show-2", "show-3", "show-4"]);
    expect(shelves[2]!.items.map((c) => [c.ref, c.badge])).toEqual([
      ["show-1", "S2 · E1"],
      ["show-2", "S2 · E2"],
      ["show-3", "S2 · E3"],
    ]);
  });
});
