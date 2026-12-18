import { expect, test } from "bun:test";
import { AnimeIds, bucketAnimeIdStore, type AnimeIdStore, type RawEntry } from "../src/catalog/anime/ids";
import { MemoryImages } from "../src/images/store";

const DAY = 24 * 60 * 60_000;
const entry = (anilist: number, tv: number, season = 1): RawEntry => ({ type: "TV", anilist_id: anilist, themoviedb_id: { tv }, season: { tmdb: season, tvdb: season }, episode_offset: { tmdb: 0 } });
/** A thousand shows (the download's least), and these. */
const listWith = (...extra: RawEntry[]) => [...Array.from({ length: 1000 }, (_, i) => entry(10_000 + i, 50_000 + i)), ...extra];

function memoryStore(savedAt: number, raw: RawEntry[]): AnimeIdStore & { writes: number } {
  const store = {
    writes: 0,
    read: async () => ({ savedAt, raw }),
    write: async () => void store.writes++,
  };
  return store;
}

test("a newer list is asked for only when a lookup misses and the copy is a day old, and not again for a while", async () => {
  let asked = 0;
  const fresh = new AnimeIds(memoryStore(Date.now(), listWith()), undefined, false);
  fresh.onStale = () => asked++;
  await fresh.ready();
  fresh.wantNewer();
  expect(asked).toBe(0);

  const old = new AnimeIds(memoryStore(Date.now() - 2 * DAY, listWith()), undefined, false);
  old.onStale = () => asked++;
  await old.ready();
  expect(asked).toBe(0); // loading the copy kept asks for nothing
  old.wantNewer();
  old.wantNewer();
  expect(asked).toBe(1);
});

test("a refresh reports the TMDB shows whose entries changed, to place their titles again", async () => {
  // Frieren (TMDB 209867) had one season; the newer list has its second, and a new show.
  const store = memoryStore(Date.now() - 2 * DAY, listWith(entry(154587, 209867)));
  const newer = listWith(entry(154587, 209867), entry(182255, 209867, 2), entry(999, 777));
  const map = new AnimeIds(store, (async () => Response.json(newer)) as unknown as typeof fetch, false);
  expect(await map.refresh()).toEqual({ shows: expect.arrayContaining([209867, 777]), movies: [] });
  expect(store.writes).toBe(1);
  expect(map.show(209867)).toHaveLength(2);
  // Less than a day old now: nothing fetched.
  expect(await map.refresh()).toBeNull();
});

test("the cloud keeps the list in the R2 bucket; until it's there, the copy kept before is read", async () => {
  const files = new MemoryImages();
  const before: AnimeIdStore = { read: async () => ({ savedAt: 1, raw: [entry(1, 2)] }), write: async () => {} };
  const store = bucketAnimeIdStore(files, before);
  expect((await store.read())?.raw).toEqual([entry(1, 2)]);
  await store.write([entry(3, 4)]);
  const kept = await store.read();
  expect(kept?.raw).toEqual([entry(3, 4)]);
  expect(kept!.savedAt).toBeGreaterThan(1);
});
