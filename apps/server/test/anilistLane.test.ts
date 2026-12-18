import { expect, test } from "bun:test";
import { Anilist, anilistLane, type AnilistTitle } from "../src/catalog/anime/anilist";
import { inBackground, isBackground } from "../src/background";
import { Jobs } from "../src/jobs";

/** An AniList stand-in: what each request asked for, in the order they reached it. */
function anilistAt() {
  const asked: (number | number[])[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { variables } = JSON.parse(String(init.body)) as { variables: { id?: number; ids?: number[] } };
    if (variables.ids) {
      asked.push(variables.ids);
      // AniList has no anime 404.
      return Response.json({ data: { Page: { media: variables.ids.filter((id) => id !== 404).map((id) => ({ id, title: { romaji: `Entry ${id}` } })) } } });
    }
    asked.push(variables.id!);
    return Response.json({ data: { Media: { id: variables.id, title: { romaji: `Entry ${variables.id}` } } } });
  }) as unknown as typeof fetch;
  return { asked, client: new Anilist(null, fetchImpl, undefined, anilistLane(30)) };
}

test("AniList's lane serves a request someone is waiting for before the background work queued", async () => {
  const { asked, client } = anilistAt();
  // A job's requests: the first goes at once, the rest wait their turn.
  const job = inBackground(() => Promise.all([client.title(1), client.title(2), client.title(3)]));
  await Bun.sleep(5);
  // Someone opens a page meanwhile: it goes next, not after the job's.
  const page = client.title(100);
  await Promise.all([job, page]);
  expect(asked).toEqual([1, 100, 2, 3]);
});

test("AniList's lane still spaces every request to the rate limit", async () => {
  const { client } = anilistAt();
  const started = Date.now();
  await Promise.all([client.title(1), client.title(2), client.title(3)]);
  expect(Date.now() - started).toBeGreaterThanOrEqual(60); // two waits of 30ms
});

test("many entries are asked for in requests of 50, not one each; ones AniList hasn't are missing", async () => {
  const { asked, client } = anilistAt();
  const ids = [...Array.from({ length: 119 }, (_, i) => i + 1), 404];
  const found = await client.titles(ids);
  expect(asked.map((a) => (Array.isArray(a) ? a.length : 1))).toEqual([50, 50, 20]);
  expect(found.size).toBe(119);
  expect((found.get(7) as AnilistTitle).title?.romaji).toBe("Entry 7");
  expect(found.has(404)).toBe(false);
});

test("a job's work is background work; a request's isn't", async () => {
  const jobs = new Jobs();
  let inJob: boolean | undefined;
  jobs.register("crawl", async () => void (inJob = isBackground()));
  await jobs.run("crawl");
  expect(inJob).toBe(true);
  expect(isBackground()).toBe(false);
  jobs.stop();
});
