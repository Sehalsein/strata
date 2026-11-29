import { afterAll, expect, test } from "bun:test";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { ApiCache } from "../src/catalog/apiCache";
import { AnimeIds, fileAnimeIdStore } from "../src/catalog/anime/ids";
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

const anime = () => {
  const ids = new AnimeIds(fileAnimeIdStore("/nonexistent"));
  ids.index([{ type: "TV", anilist_id: 16498, mal_id: 16498, kitsu_id: 7442, themoviedb_id: { tv: 1429 }, season: { tvdb: 1, tmdb: 1 } }]);
  return ids;
};

test("TheIntroDB: an open end runs to the file's end, and answers are cached", async () => {
  const skip = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), anime(), async () => [], fakeFetch);
  calls = [];
  const target = { source: "tmdb" as const, mediaType: "episode" as const, titleId: 1396, season: 1, episode: 1 };
  const expected: SkipSegment[] = [
    { kind: "intro", startMs: 228665, endMs: 246498 },
    { kind: "credits", startMs: 3432884, endMs: 3480000 },
  ];
  expect(await skip.find(target, 3_480_000)).toEqual(expected);
  expect(await skip.find(target, 3_480_000)).toEqual(expected);
  expect(calls).toHaveLength(1);
});

test("TheIntroDB: a movie's credits keep the post-credits gap between them", async () => {
  const skip = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), undefined, async () => [], fakeFetch);
  expect(await skip.find({ source: "tmdb", mediaType: "movie", titleId: 1726 }, 7_563_000)).toEqual([
    { kind: "credits", startMs: 7039000, endMs: 7512000 },
    { kind: "credits", startMs: 7546000, endMs: 7561000 },
  ]);
});

test("Times for a longer cut than the file are dropped", async () => {
  const skip = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), undefined, async () => [], fakeFetch);
  // A 50-minute copy of Iron Man (say, a sample): its credits don't line up with anything here.
  expect(await skip.find({ source: "tmdb", mediaType: "movie", titleId: 1726 }, 3_000_000)).toEqual([]);
});

test("Anime: AniSkip, for a release of the file's length, wins over TheIntroDB for what it has", async () => {
  const skip = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), anime(), async () => [], fakeFetch);
  calls = [];
  const segments = await skip.find({ source: "tmdb", mediaType: "episode", titleId: 1429, season: 1, episode: 1 }, 1_447_000);
  expect(segments).toEqual([
    { kind: "intro", startMs: 47365, endMs: 137365 },
    { kind: "credits", startMs: 1342795, endMs: 1430616 },
    { kind: "preview", startMs: 1432000, endMs: 1447000 },
  ]);
  expect(calls.some((c) => c.includes("episodeLength=1447"))).toBe(true);
  // The same on AniList, numbered the same.
  expect(await skip.find({ source: "anilist", mediaType: "episode", titleId: 16498, episode: 1 }, 1_447_000)).toEqual(segments);
});

test("Nothing known, or the services down: no segments, no error", async () => {
  const skip = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), anime(), async () => [], fakeFetch);
  expect(await skip.find({ source: "tmdb", mediaType: "episode", titleId: 42, season: 1, episode: 1 }, 1_400_000)).toEqual([]);
  const down = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), anime(), async () => [], (async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
  expect(await down.find({ source: "tmdb", mediaType: "episode", titleId: 1396, season: 1, episode: 1 }, 3_480_000)).toEqual([]);
  expect(await skip.find({ source: "tmdb", mediaType: "movie", titleId: 1726 }, 0)).toEqual([]);
});

test("TheIntroDB: an open start runs from the start of the file", async () => {
  const skip = new SkipSegments(new ApiCache(keep(await openDatabase("memory"))), undefined, async () => [], fakeFetch);
  // Not anime here (no id list): TheIntroDB's own intro, from 0.
  expect((await skip.find({ source: "tmdb", mediaType: "episode", titleId: 1429, season: 1, episode: 1 }, 1_447_000))[0]).toEqual({ kind: "intro", startMs: 0, endMs: 215000 });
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
