import { afterAll, expect, test } from "bun:test";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { ApiCache } from "../src/catalog/apiCache";
import { SkipSegments, fitToFile, mergeSources, type SkipSegment } from "../src/playback/skipSegments";

const opened: Db[] = [];
const keep = (db: Db) => (opened.push(db), db);
afterAll(async () => {
  await Promise.all(opened.map((db) => closeDatabase(db)));
});

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

let calls: string[] = [];
/** TheIntroDB and AniSkip stand-ins. */
const fakeFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  calls.push(url.hostname + url.pathname + url.search);
  if (url.hostname === "api.theintrodb.org") {
    const id = url.searchParams.get("tmdb_id");
    // Breaking Bad S1E1: credits run to the end of the file.
    if (id === "1396") return json({ tmdb_id: 1396, type: "tv", intro: [{ start_ms: 228665, end_ms: 246498 }], credits: [{ start_ms: 3432884, end_ms: null }] });
    // Iron Man: credits, the post-credits scene, then the last card.
    if (id === "1726") return json({ tmdb_id: 1726, type: "movie", credits: [{ start_ms: 7039000, end_ms: 7512000 }, { start_ms: 7546000, end_ms: 7561000 }] });
    // An anime on TMDB: TheIntroDB's intro is for another cut; its preview isn't on AniSkip.
    if (id === "1429") return json({ tmdb_id: 1429, type: "tv", intro: [{ start_ms: null, end_ms: 215000 }], recap: [{ start_ms: 0, end_ms: 0 }], preview: [{ start_ms: 1432000, end_ms: null }] });
    return json({ error: "not found" }, 404);
  }
  if (url.hostname === "api.aniskip.com") {
    expect(url.searchParams.getAll("types[]")).toEqual(["op", "ed", "recap"]);
    if (url.pathname === "/v2/skip-times/16498/1") {
      return json({
        found: true,
        results: [
          { interval: { startTime: 47.365, endTime: 137.365 }, skipType: "op", episodeLength: 1446.5 },
          { interval: { startTime: 1342.795, endTime: 1430.616 }, skipType: "ed", episodeLength: 1446.9973 },
          // Timed on a much longer release: not this file's.
          { interval: { startTime: 200, endTime: 290 }, skipType: "recap", episodeLength: 1540 },
        ],
      });
    }
    return json({ found: false, results: [] }, 404);
  }
  throw new Error(`unexpected ${url}`);
}) as unknown as typeof fetch;

/**
 * The catalogue's links, as SkipSegments reads them: each title's TMDB id (and MAL's for a
 * film), and the MyAnimeList entries a show's seasons are, by where each starts.
 */
type Title = { type: "movie" | "show"; tmdb?: number; mal?: number; malEntries?: { season: number; offset: number; id: number }[]; onTmdb?: Record<number, { season: number; shift: number }> };
const catalogue = (titles: Record<string, Title>) => ({
  links: async (ids: string[]) => new Map(ids.flatMap((id) => (titles[id] ? [[id, { type: titles[id]!.type, tmdb: titles[id]!.tmdb, mal: titles[id]!.mal }] as const] : []))),
  episodeOn: async (titleId: string, provider: string, season: number, episode: number) => {
    if (provider !== "mal") return null;
    const own = (titles[titleId]?.malEntries ?? []).filter((e) => e.season === season && e.offset < episode).sort((a, b) => b.offset - a.offset)[0];
    return own ? { id: own.id, episode: episode - own.offset } : null;
  },
  // A release season that's a stretch of one of TMDB's.
  onTmdb: async (titleId: string, season: number, episode: number) => {
    const at = titles[titleId]?.onTmdb?.[season];
    return at ? { season: at.season, episode: episode + at.shift } : { season, episode };
  },
});
const ids = catalogue({
  // Breaking Bad, Iron Man, and an anime TMDB has (MAL lists its first season on its own).
  bb: { type: "show", tmdb: 1396 },
  im: { type: "movie", tmdb: 1726 },
  anime: { type: "show", tmdb: 1429, malEntries: [{ season: 1, offset: 0, id: 16498 }] },
  // An anime only the anime sites list: no TMDB link.
  animeOnly: { type: "show", malEntries: [{ season: 1, offset: 0, id: 16498 }] },
  // The same anime as a title with no anime site linked: TheIntroDB alone.
  plain: { type: "show", tmdb: 1429 },
  // Frieren's second season, which TMDB keeps in its first from episode 29.
  frieren: { type: "show", tmdb: 209867, onTmdb: { 2: { season: 1, shift: 28 } } },
  unknown: { type: "show", tmdb: 42 },
});
const cache = async () => new ApiCache(keep(await openDatabase("memory")));

test("TheIntroDB: an open end runs to the file's end, and answers are cached", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  calls = [];
  const target = { mediaType: "episode" as const, titleId: "bb", season: 1, episode: 1 };
  const expected: SkipSegment[] = [
    { kind: "intro", startMs: 228665, endMs: 246498 },
    { kind: "credits", startMs: 3432884, endMs: 3480000 },
  ];
  expect(await skip.find(target, 3_480_000)).toEqual(expected);
  expect(await skip.find(target, 3_480_000)).toEqual(expected);
  expect(calls).toHaveLength(1);
});

test("TheIntroDB: a movie's credits keep the post-credits gap between them", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  expect(await skip.find({ mediaType: "movie", titleId: "im" }, 7_563_000)).toEqual([
    { kind: "credits", startMs: 7039000, endMs: 7512000 },
    { kind: "credits", startMs: 7546000, endMs: 7561000 },
  ]);
});

test("Times for a longer cut than the file are dropped", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  // A 50-minute copy of Iron Man (say, a sample): its credits don't line up with anything here.
  expect(await skip.find({ mediaType: "movie", titleId: "im" }, 3_000_000)).toEqual([]);
});

test("Anime: AniSkip, for a release of the file's length, wins over TheIntroDB for what it has", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  calls = [];
  const segments = await skip.find({ mediaType: "episode", titleId: "anime", season: 1, episode: 1 }, 1_447_000);
  expect(segments).toEqual([
    { kind: "intro", startMs: 47365, endMs: 137365 },
    { kind: "credits", startMs: 1342795, endMs: 1430616 },
    { kind: "preview", startMs: 1432000, endMs: 1447000 },
  ]);
  expect(calls.some((c) => c.includes("episodeLength=1447"))).toBe(true);
  // An anime TMDB doesn't have: AniSkip alone, by its MAL entry.
  expect(await skip.find({ mediaType: "episode", titleId: "animeOnly", season: 1, episode: 1 }, 1_447_000)).toEqual(segments.filter((s) => s.kind !== "preview"));
});

test("Nothing known, or the services down: no segments, no error", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  expect(await skip.find({ mediaType: "episode", titleId: "unknown", season: 1, episode: 1 }, 1_400_000)).toEqual([]);
  expect(await skip.find({ mediaType: "episode", titleId: "not-in-the-catalogue", season: 1, episode: 1 }, 1_400_000)).toEqual([]);
  const down = new SkipSegments(await cache(), ids, (async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
  expect(await down.find({ mediaType: "episode", titleId: "bb", season: 1, episode: 1 }, 3_480_000)).toEqual([]);
  expect(await skip.find({ mediaType: "movie", titleId: "im" }, 0)).toEqual([]);
  // No catalogue links to go by: nothing is asked.
  calls = [];
  expect(await new SkipSegments(new ApiCache(opened.at(-1)!), undefined, fakeFetch).find({ mediaType: "movie", titleId: "im" }, 7_563_000)).toEqual([]);
  expect(calls).toEqual([]);
}, 20_000);

test("TheIntroDB: an open start runs from the start of the file", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  // No anime site linked: TheIntroDB's own intro, from 0.
  expect((await skip.find({ mediaType: "episode", titleId: "plain", season: 1, episode: 1 }, 1_447_000))[0]).toEqual({ kind: "intro", startMs: 0, endMs: 215000 });
});

test("TheIntroDB is asked for the episode as TMDB numbers it", async () => {
  const skip = new SkipSegments(await cache(), ids, fakeFetch);
  calls = [];
  await skip.find({ mediaType: "episode", titleId: "frieren", season: 2, episode: 3 }, 1_447_000);
  expect(calls.find((c) => c.startsWith("api.theintrodb.org"))).toContain("tmdb_id=209867&season=1&episode=31");
});

test("fitToFile and mergeSources", () => {
  expect(fitToFile([{ kind: "recap", startMs: 0, endMs: 0 }, { kind: "intro", startMs: 10_000, endMs: 70_000 }], 1_000_000)).toEqual([{ kind: "intro", startMs: 10_000, endMs: 70_000 }]);
  expect(fitToFile([{ kind: "credits", startMs: 1_200_000, endMs: null }], 1_000_000)).toEqual([]);
  expect(
    mergeSources([
      [{ kind: "intro", startMs: 5, endMs: 10 }],
      [
        { kind: "intro", startMs: 6, endMs: 11 },
        { kind: "credits", startMs: 20, endMs: 30 },
      ],
    ]),
  ).toEqual([
    { kind: "intro", startMs: 5, endMs: 10 },
    { kind: "credits", startMs: 20, endMs: 30 },
  ]);
});
