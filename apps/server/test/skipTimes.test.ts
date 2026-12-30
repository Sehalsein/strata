import { afterAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { episodes, seasons, skipLookups, skipSegments, titles } from "../src/db/schema";
import { uuidv7 } from "../src/db/uuid7";
import { SkipNotFound, SkipTimes, fitToFile, mergeSources, type SkipSegment, type SkipSource } from "../src/playback/skipTimes";
import { AniSkip } from "../src/playback/skipSources/aniSkip";
import { TheIntroDb } from "../src/playback/skipSources/theIntroDb";

const opened: Db[] = [];
const keep = (db: Db) => (opened.push(db), db);
afterAll(async () => {
  await Promise.all(opened.map((db) => closeDatabase(db)));
});

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

let calls: string[] = [];
/** TheIntroDB answers 503 while this is set. */
let introDbDown = false;
/** TheIntroDB answers this many requests with a 429 that's over in a second. */
let introDbBusy = 0;
/** TheIntroDB and AniSkip stand-ins. */
const fakeFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  calls.push(url.hostname + url.pathname + url.search);
  if (url.hostname === "api.theintrodb.org") {
    expect(url.pathname).toBe("/v4/media");
    expect(url.searchParams.get("details")).toBe("true");
    // Asked for the file's release, or (when the title is filled) for any.
    if (url.searchParams.has("duration_ms")) expect(Number(url.searchParams.get("duration_ms"))).toBeGreaterThan(0);
    if (introDbDown) return new Response("down", { status: 503 });
    if (introDbBusy > 0) {
      introDbBusy--;
      return new Response("slow down", { status: 429, headers: { "X-RateLimit-Reset": "1" } });
    }
    const id = url.searchParams.get("tmdb_id");
    // Breaking Bad S1E1: credits run to the end of the file.
    if (id === "1396") return json({ tvdb_id: 81189, type: "tv", season: 1, episode: 1, group_duration_ms: 3_481_000, intro: [{ start_ms: 228665, end_ms: 246498, confidence: 0.9, submission_count: 4 }], credits: [{ start_ms: 3432884, end_ms: null }] });
    // Iron Man: credits, the post-credits scene, then the last card.
    if (id === "1726") return json({ tvdb_id: 1, type: "movie", credits: [{ start_ms: 7039000, end_ms: 7512000 }, { start_ms: 7546000, end_ms: 7561000 }] });
    // An anime on TMDB: TheIntroDB's intro is for another cut; its preview isn't on AniSkip.
    if (id === "1429") return json({ tvdb_id: 2, type: "tv", intro: [{ start_ms: null, end_ms: 215000 }], recap: [{ start_ms: 0, end_ms: 0 }], preview: [{ start_ms: 1432000, end_ms: null }] });
    // Frieren: nobody has timed it yet (no segment lists at all).
    if (id === "209867") return json({ tvdb_id: 424536, type: "tv", season: 1, episode: 31 });
    // Asked too often.
    if (id === "429") return new Response("slow down", { status: 429, headers: { "X-RateLimit-Reset": "120" } });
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
 * The catalogue's links, as SkipTimes reads them: each title's TMDB id (and MAL's for a
 * film), and the MyAnimeList entries a show's seasons are, by where each starts. The titles
 * and the episodes `episodes` lists are rows in the database too, where the sources'
 * answers are kept.
 */
type Title = {
  type: "movie" | "show";
  tmdb?: number;
  mal?: number;
  malEntries?: { season: number; offset: number; id: number }[];
  onTmdb?: Record<number, { season: number; shift: number }>;
  /** Episodes in the catalogue, as "season:episode". */
  episodes?: string[];
};
const TITLES: Record<string, Title> = {
  // Breaking Bad, Iron Man, and an anime TMDB has (MAL lists its first season on its own).
  bb: { type: "show", tmdb: 1396, episodes: ["1:1"] },
  im: { type: "movie", tmdb: 1726 },
  anime: { type: "show", tmdb: 1429, malEntries: [{ season: 1, offset: 0, id: 16498 }], episodes: ["1:1"] },
  // An anime only the anime sites list: no TMDB link.
  animeOnly: { type: "show", malEntries: [{ season: 1, offset: 0, id: 16498 }], episodes: ["1:1"] },
  // The same anime as a title with no anime site linked: TheIntroDB alone.
  plain: { type: "show", tmdb: 1429, episodes: ["1:1"] },
  // Breaking Bad again, with specials, two episodes of its first season and one of its second.
  long: { type: "show", tmdb: 1396, episodes: ["0:1", "1:1", "1:2", "2:1"] },
  // Frieren's second season, which TMDB keeps in its first from episode 29.
  frieren: { type: "show", tmdb: 209867, onTmdb: { 2: { season: 1, shift: 28 } }, episodes: ["2:3"] },
  unknown: { type: "show", tmdb: 42, episodes: ["1:1"] },
  busy: { type: "movie", tmdb: 429 },
};

/** A database with the titles above, and SkipTimes over it (AniSkip, then TheIntroDB, then `more`); `ids` names them by their key. */
async function setup(more: SkipSource[] = []) {
  const db = keep(await openDatabase("memory"));
  const ids: Record<string, string> = {};
  const episodeIds = new Map<string, string>();
  for (const [key, t] of Object.entries(TITLES)) {
    const id = uuidv7();
    ids[key] = id;
    await db.insert(titles).values({ id, kind: t.type, dataSource: "manual", title: key, originalTitle: key });
    const seasonIds = new Map<number, string>();
    for (const at of t.episodes ?? []) {
      const [season, episode] = at.split(":").map(Number) as [number, number];
      const seasonId = seasonIds.get(season) ?? uuidv7();
      if (!seasonIds.has(season)) await db.insert(seasons).values({ id: seasonId, titleId: id, seasonNumber: season });
      seasonIds.set(season, seasonId);
      const episodeId = uuidv7();
      await db.insert(episodes).values({ id: episodeId, titleId: id, seasonId, episodeNumber: episode });
      episodeIds.set(`${id}:${season}:${episode}`, episodeId);
    }
  }
  const byId = (titleId: string) => TITLES[Object.keys(ids).find((k) => ids[k] === titleId) ?? ""];
  const catalogue = {
    links: async (asked: string[]) => new Map(asked.flatMap((id) => { const t = byId(id); return t ? [[id, { type: t.type, tmdb: t.tmdb, mal: t.mal }] as const] : []; })),
    episodeOn: async (titleId: string, provider: string, season: number, episode: number) => {
      if (provider !== "mal") return null;
      const own = (byId(titleId)?.malEntries ?? []).filter((e) => e.season === season && e.offset < episode).sort((a, b) => b.offset - a.offset)[0];
      return own ? { id: own.id, episode: episode - own.offset } : null;
    },
    // A release season that's a stretch of one of TMDB's.
    onTmdb: async (titleId: string, season: number, episode: number) => {
      const at = byId(titleId)?.onTmdb?.[season];
      return at ? { season: at.season, episode: episode + at.shift } : { season, episode };
    },
    episodeAt: async (titleId: string, season: number, episode: number) => episodeIds.get(`${titleId}:${season}:${episode}`) ?? null,
  };
  const skip = new SkipTimes(db, catalogue, [new AniSkip(fakeFetch), new TheIntroDb(fakeFetch), ...more]);
  return { db, ids, skip, catalogue };
}
const introDbCalls = () => calls.filter((c) => c.startsWith("api.theintrodb.org"));
const aniSkipCalls = () => calls.filter((c) => c.startsWith("api.aniskip.com"));
const DOWN = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;

test("TheIntroDB: an open end runs to the file's end, and its answer is kept in the database", async () => {
  const { db, ids, skip } = await setup();
  calls = [];
  const target = { mediaType: "episode" as const, titleId: ids.bb!, season: 1, episode: 1 };
  const expected: SkipSegment[] = [
    { kind: "intro", startMs: 228665, endMs: 246498 },
    { kind: "credits", startMs: 3432884, endMs: 3480000 },
  ];
  expect(await skip.find(target, 3_480_000)).toEqual(expected);
  expect(introDbCalls()).toHaveLength(1);
  // Kept against the catalogue's episode, for files of this length (to the minute), with the release it's for.
  // Breaking Bad has no MyAnimeList entry: AniSkip has no way to name it, and nothing of it is kept.
  expect(aniSkipCalls()).toEqual([]);
  const [lookup, ...others] = await db.select().from(skipLookups);
  expect(others).toEqual([]);
  expect(lookup).toMatchObject({ source: "introdb", titleId: ids.bb, lengthMin: 58, cutMs: 3_481_000, fetchedAt: expect.any(Number) });
  expect(lookup!.episodeId).toBe(lookup!.targetId);
  expect(lookup!.refreshAfter - Date.now()).toBeGreaterThan(29 * 24 * 3_600_000);
  expect(await db.select({ kind: skipSegments.kind, position: skipSegments.position, startMs: skipSegments.startMs, endMs: skipSegments.endMs, confidence: skipSegments.confidence, submissions: skipSegments.submissions }).from(skipSegments)).toEqual([
    { kind: "intro", position: 0, startMs: 228665, endMs: 246498, confidence: 0.9, submissions: 4 },
    { kind: "credits", position: 0, startMs: 3432884, endMs: null, confidence: null, submissions: null },
  ]);
  // Played again, by anyone, a few seconds' difference in length or not: read from the database.
  expect(await skip.find(target, 3_481_500)).toEqual([expected[0]!, { ...expected[1]!, endMs: 3_481_500 }]);
  expect(await new SkipTimes(db, (skip as any).ids, [new TheIntroDb(fakeFetch)]).find(target, 3_480_000)).toEqual(expected);
  expect(introDbCalls()).toHaveLength(1);
  // Another release (an extended cut): asked for on its own.
  await skip.find(target, 3_900_000);
  expect(introDbCalls()).toHaveLength(2);
  expect(introDbCalls()[1]).toContain("duration_ms=3900000");
});

test("TheIntroDB: its answers are asked for again once the title is refreshed; while it's down, what's kept is used", async () => {
  const { db, ids, skip } = await setup();
  calls = [];
  const target = { mediaType: "movie" as const, titleId: ids.im! };
  const expected = await skip.find(target, 7_563_000);
  expect(expected).toHaveLength(2);
  // What CatalogueImporter.refresh does when it has fetched the title again.
  await db.update(skipLookups).set({ refreshAfter: 0 }).where(eq(skipLookups.titleId, ids.im!));
  introDbDown = true;
  try {
    expect(await skip.find(target, 7_563_000)).toEqual(expected);
    expect(introDbCalls()).toHaveLength(2);
    // Not asked again straight away: ten minutes on.
    const [waiting] = await db.select().from(skipLookups);
    expect(waiting!.refreshAfter - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(waiting!.refreshAfter - Date.now()).toBeLessThan(11 * 60_000);
    expect(await skip.find(target, 7_563_000)).toEqual(expected);
    expect(introDbCalls()).toHaveLength(2);
  } finally {
    introDbDown = false;
  }
  await db.update(skipLookups).set({ refreshAfter: 0 });
  expect(await skip.find(target, 7_563_000)).toEqual(expected);
  expect(introDbCalls()).toHaveLength(3);
});

test("TheIntroDB: a movie's credits keep the post-credits gap between them", async () => {
  const { ids, skip } = await setup();
  expect(await skip.find({ mediaType: "movie", titleId: ids.im! }, 7_563_000)).toEqual([
    { kind: "credits", startMs: 7039000, endMs: 7512000 },
    { kind: "credits", startMs: 7546000, endMs: 7561000 },
  ]);
});

test("Times for a longer cut than the file are dropped", async () => {
  const { ids, skip } = await setup();
  // A 50-minute copy of Iron Man (say, a sample): its credits don't line up with anything here.
  expect(await skip.find({ mediaType: "movie", titleId: ids.im! }, 3_000_000)).toEqual([]);
});

test("Anime: AniSkip, for a release of the file's length, wins over TheIntroDB for what it has", async () => {
  const { db, ids, skip } = await setup();
  calls = [];
  const segments = await skip.find({ mediaType: "episode", titleId: ids.anime!, season: 1, episode: 1 }, 1_447_000);
  expect(segments).toEqual([
    { kind: "intro", startMs: 47365, endMs: 137365 },
    { kind: "credits", startMs: 1342795, endMs: 1430616 },
    { kind: "preview", startMs: 1432000, endMs: 1447000 },
  ]);
  expect(calls.some((c) => c.includes("episodeLength=1447"))).toBe(true);
  // AniSkip's answer is kept too, each segment with the length of the release it was timed on,
  // the longer release's recap among them (left out on this file).
  const kept = await db
    .select({ kind: skipSegments.kind, startMs: skipSegments.startMs, cutMs: skipSegments.cutMs })
    .from(skipSegments)
    .innerJoin(skipLookups, eq(skipLookups.id, skipSegments.lookupId))
    .where(eq(skipLookups.source, "aniskip"));
  expect(kept.sort((a, b) => a.startMs! - b.startMs!)).toEqual([
    { kind: "intro", startMs: 47365, cutMs: 1446500 },
    { kind: "recap", startMs: 200000, cutMs: 1540000 },
    { kind: "credits", startMs: 1342795, cutMs: 1446997 },
  ]);
  // Played again: nobody is asked.
  calls = [];
  expect(await skip.find({ mediaType: "episode", titleId: ids.anime!, season: 1, episode: 1 }, 1_447_000)).toEqual(segments);
  expect(calls).toEqual([]);
  // A 1540-second release of it, a minute and a half longer: its recap is the one that fits.
  expect((await skip.find({ mediaType: "episode", titleId: ids.anime!, season: 1, episode: 1 }, 1_540_000)).find((s) => s.kind === "recap")).toEqual({ kind: "recap", startMs: 200000, endMs: 290000 });
  // An anime TMDB doesn't have: AniSkip alone, by its MAL entry.
  expect(await skip.find({ mediaType: "episode", titleId: ids.animeOnly!, season: 1, episode: 1 }, 1_447_000)).toEqual(segments.filter((s) => s.kind !== "preview"));
});

test("Nothing known, or the services down: no segments, no error; \"none yet\" is asked again in a day", async () => {
  const { db, ids, skip, catalogue } = await setup();
  calls = [];
  expect(await skip.find({ mediaType: "episode", titleId: ids.unknown!, season: 1, episode: 1 }, 1_400_000)).toEqual([]);
  expect(await skip.find({ mediaType: "episode", titleId: ids.unknown!, season: 1, episode: 1 }, 1_400_000)).toEqual([]);
  expect(introDbCalls()).toHaveLength(1);
  const [none] = await db.select().from(skipLookups);
  expect(none).toMatchObject({ fetchedAt: expect.any(Number), cutMs: null });
  expect(none!.refreshAfter - Date.now()).toBeGreaterThan(23 * 3_600_000);
  expect(none!.refreshAfter - Date.now()).toBeLessThan(25 * 3_600_000);
  expect(await skip.find({ mediaType: "episode", titleId: "not-in-the-catalogue", season: 1, episode: 1 }, 1_400_000)).toEqual([]);
  const down = new SkipTimes(db, catalogue, [new AniSkip(DOWN), new TheIntroDb(DOWN)]);
  expect(await down.find({ mediaType: "episode", titleId: ids.bb!, season: 1, episode: 1 }, 3_480_000)).toEqual([]);
  expect(await skip.find({ mediaType: "movie", titleId: ids.im! }, 0)).toEqual([]);
  // No catalogue links to go by: nothing is asked.
  calls = [];
  expect(await new SkipTimes(db, catalogue, []).find({ mediaType: "movie", titleId: ids.im! }, 7_563_000)).toEqual([]);
  expect(calls).toEqual([]);
}, 20_000);

test("TheIntroDB: asked to slow down, it isn't asked again until it says", async () => {
  const { ids, skip } = await setup();
  calls = [];
  expect(await skip.find({ mediaType: "movie", titleId: ids.busy! }, 6_000_000)).toEqual([]);
  // Another film, straight after: not asked (the 429 said two minutes).
  expect(await skip.find({ mediaType: "movie", titleId: ids.im! }, 7_563_000)).toEqual([]);
  expect(introDbCalls()).toHaveLength(1);
});

test("TheIntroDB: a wait of a few seconds is waited out, and it's asked again", async () => {
  const { ids, skip } = await setup();
  calls = [];
  introDbBusy = 1;
  expect(await skip.find({ mediaType: "movie", titleId: ids.im! }, 7_563_000)).toHaveLength(2);
  expect(introDbCalls()).toHaveLength(2);
});

test("TheIntroDB: an open start runs from the start of the file", async () => {
  const { ids, skip } = await setup();
  // No anime site linked: TheIntroDB's own intro, from 0.
  expect((await skip.find({ mediaType: "episode", titleId: ids.plain!, season: 1, episode: 1 }, 1_447_000))[0]).toEqual({ kind: "intro", startMs: 0, endMs: 215000 });
});

test("TheIntroDB is asked for the episode as TMDB numbers it, and its answer kept against ours", async () => {
  const { db, ids, skip } = await setup();
  calls = [];
  await skip.find({ mediaType: "episode", titleId: ids.frieren!, season: 2, episode: 3 }, 1_447_000);
  expect(introDbCalls()[0]).toContain("tmdb_id=209867&season=1&episode=31");
  const [lookup] = await db.select({ episodeId: skipLookups.episodeId }).from(skipLookups);
  const [ours] = await db.select({ number: episodes.episodeNumber }).from(episodes).where(eq(episodes.id, lookup!.episodeId!));
  expect(ours).toEqual({ number: 3 });
  // An episode whose season isn't in the catalogue yet: asked, nothing kept.
  await skip.find({ mediaType: "episode", titleId: ids.frieren!, season: 2, episode: 4 }, 1_447_000);
  expect(introDbCalls()).toHaveLength(2);
  expect(await db.select().from(skipLookups)).toHaveLength(1);
});

test("Another source is one more SkipSource: asked, kept and merged after the ones before it", async () => {
  let asked = 0;
  // Say, chapter marks someone keeps for films: a recap nobody else has, and credits.
  const chapters: SkipSource = {
    name: "chapters",
    lookup: async (subject) => {
      asked++;
      if (subject.kind !== "movie") return null;
      if (!subject.links.tmdb) throw new SkipNotFound();
      return { segments: [{ kind: "recap", startMs: null, endMs: 60_000 }, { kind: "credits", startMs: 7_000_000, endMs: null }] };
    },
  };
  const { db, ids, skip } = await setup([chapters]);
  const film = { mediaType: "movie" as const, titleId: ids.im! };
  // TheIntroDB's credits win (it comes first); the recap is the new source's alone.
  expect(await skip.find(film, 7_563_000)).toEqual([
    { kind: "recap", startMs: 0, endMs: 60_000 },
    { kind: "credits", startMs: 7039000, endMs: 7512000 },
    { kind: "credits", startMs: 7546000, endMs: 7561000 },
  ]);
  expect((await db.select({ source: skipLookups.source }).from(skipLookups)).map((r) => r.source).sort()).toEqual(["chapters", "introdb"]);
  await skip.find(film, 7_563_000);
  expect(asked).toBe(1);
  // An episode it has no way to name: nothing kept for it.
  await skip.find({ mediaType: "episode", titleId: ids.bb!, season: 1, episode: 1 }, 3_480_000);
  expect(await db.select().from(skipLookups).where(eq(skipLookups.source, "chapters"))).toHaveLength(1);
});

test("Fetched as the title is filled: a play of a file that release fits reads them from the database", async () => {
  const { db, ids, skip } = await setup();
  calls = [];
  // Iron Man: TheIntroDB, asked with no file length; nobody else has a way to name it.
  await skip.warm(ids.im!);
  expect(introDbCalls()).toHaveLength(1);
  expect(introDbCalls()[0]).not.toContain("duration_ms");
  expect(await db.select({ source: skipLookups.source, lengthMin: skipLookups.lengthMin }).from(skipLookups)).toEqual([{ source: "introdb", lengthMin: 0 }]);
  expect(await skip.find({ mediaType: "movie", titleId: ids.im! }, 7_563_000)).toEqual([
    { kind: "credits", startMs: 7039000, endMs: 7512000 },
    { kind: "credits", startMs: 7546000, endMs: 7561000 },
  ]);
  expect(introDbCalls()).toHaveLength(1);
  // Not asked again while what's kept is fresh.
  await skip.warm(ids.im!);
  expect(introDbCalls()).toHaveLength(1);

  // Breaking Bad: TheIntroDB says which release its times are for. A file of it plays from the database…
  calls = [];
  await skip.warm(ids.bb!);
  expect(await skip.find({ mediaType: "episode", titleId: ids.bb!, season: 1, episode: 1 }, 3_480_000)).toEqual([
    { kind: "intro", startMs: 228665, endMs: 246498 },
    { kind: "credits", startMs: 3432884, endMs: 3480000 },
  ]);
  expect(introDbCalls()).toHaveLength(1);
  // …a file of another (an extended cut) asks for its own.
  await skip.find({ mediaType: "episode", titleId: ids.bb!, season: 1, episode: 1 }, 3_900_000);
  expect(introDbCalls()).toHaveLength(2);
  expect(introDbCalls()[1]).toContain("duration_ms=3900000");
});

test("Fetched as the title is filled: AniSkip's times, each for the release it was timed on", async () => {
  const { ids, skip } = await setup();
  calls = [];
  await skip.warm(ids.anime!);
  expect(aniSkipCalls()).toEqual(["api.aniskip.com/v2/skip-times/16498/1?types[]=op&types[]=ed&types[]=recap&episodeLength=0"]);
  calls = [];
  const episode = { mediaType: "episode" as const, titleId: ids.anime!, season: 1, episode: 1 };
  expect(await skip.find(episode, 1_447_000)).toEqual([
    { kind: "intro", startMs: 47365, endMs: 137365 },
    { kind: "credits", startMs: 1342795, endMs: 1430616 },
    { kind: "preview", startMs: 1432000, endMs: 1447000 },
  ]);
  expect(calls).toEqual([]);
  // The longer release: AniSkip's recap is the one timed on it.
  expect((await skip.find(episode, 1_540_000)).find((s) => s.kind === "recap")).toEqual({ kind: "recap", startMs: 200000, endMs: 290000 });
  expect(aniSkipCalls()).toEqual([]);
  // A release nobody timed for AniSkip: asked for its length.
  await skip.find(episode, 1_300_000);
  expect(aniSkipCalls()).toEqual(["api.aniskip.com/v2/skip-times/16498/1?types[]=op&types[]=ed&types[]=recap&episodeLength=1300"]);
});

test("Fetched as a show is filled: its aired episodes, not specials, each source until it fails", async () => {
  const { db, ids, skip } = await setup();
  const [second] = await db.select({ id: seasons.id }).from(seasons).where(and(eq(seasons.titleId, ids.long!), eq(seasons.seasonNumber, 2)));
  // Its second season airs next year.
  await db.update(seasons).set({ airDate: `${new Date().getFullYear() + 1}-01-01` }).where(eq(seasons.id, second!.id));
  calls = [];
  await skip.warm(ids.long!);
  expect(introDbCalls().map((c) => new URL(`https://${c}`).searchParams.get("episode"))).toEqual(["1", "2"]);
  const kept = await db.select({ episodeId: skipLookups.episodeId }).from(skipLookups).where(eq(skipLookups.titleId, ids.long!));
  expect(kept).toHaveLength(2);
  // Once aired, a warm of that season asks for it alone.
  await db.update(seasons).set({ airDate: "2008-01-20" }).where(eq(seasons.id, second!.id));
  calls = [];
  await skip.warm(ids.long!, [second!.id]);
  expect(introDbCalls()).toHaveLength(1);
  expect(introDbCalls()[0]).toContain("season=2&episode=1");
  // Refreshed: all due again, but a source that fails twice in a row is left until the next.
  await db.update(skipLookups).set({ refreshAfter: 0 });
  introDbDown = true;
  try {
    calls = [];
    await skip.warm(ids.long!);
    expect(introDbCalls()).toHaveLength(2);
  } finally {
    introDbDown = false;
  }
});

test("fitToFile and mergeSources", () => {
  expect(fitToFile([{ kind: "recap", startMs: 0, endMs: 0 }, { kind: "intro", startMs: 10_000, endMs: 70_000 }], 1_000_000)).toEqual([{ kind: "intro", startMs: 10_000, endMs: 70_000 }]);
  expect(fitToFile([{ kind: "credits", startMs: 1_200_000, endMs: null }], 1_000_000)).toEqual([]);
  expect(fitToFile([{ kind: "intro", startMs: null, endMs: 90_000 }], 1_000_000)).toEqual([{ kind: "intro", startMs: 0, endMs: 90_000 }]);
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
