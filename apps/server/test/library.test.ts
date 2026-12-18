import { expect, test } from "bun:test";
import { setUp, startTestServer } from "./helpers";
import { ingestItem } from "../src/sources/torbox/sync";
import { titles } from "../src/db/schema";

test("Recently Added follows when files were added to TorBox, not when Strata matched them", async () => {
  const server = await startTestServer();
  const { library } = (await setUp(server)).household;
  const [bunny, evil] = await server.services.db
    .insert(titles)
    .values([
      { kind: "movie", dataSource: "tmdb", title: "Big Buck Bunny", originalTitle: "Big Buck Bunny" },
      { kind: "movie", dataSource: "tmdb", title: "Evil Movie", originalTitle: "Evil Movie" },
    ])
    .returning({ id: titles.id });
  const item = (id: number, name: string, created_at?: string) => ({ id, hash: String(id).padStart(40, "0"), name, size: 1, files: [{ id: 0, name: `${name}.mkv`, size: 1 }], created_at });

  // Brought in before TorBox dates were kept: no time yet.
  const [older] = await ingestItem(library, "torrents", item(1, "Big.Buck.Bunny.2008.1080p"));
  const [newer] = await ingestItem(library, "torrents", item(2, "Evil.Movie.2020.1080p", "2026-10-20T10:00:00Z"));
  await library.setManualMatch(older!.id, { id: bunny!.id, type: "movie" }, undefined, undefined, "matched");
  await library.setManualMatch(newer!.id, { id: evil!.id, type: "movie" }, undefined, undefined, "matched");

  // Brought in again, it has the add date: recorded without unmatching or dropping the probe.
  await library.saveProbe(older!.id, { container: "mkv" } as never);
  const [again] = await ingestItem(library, "torrents", item(1, "Big.Buck.Bunny.2008.1080p", "2026-10-21T09:00:00Z"));
  expect(again).toMatchObject({ matchStatus: "matched", mtime: Date.parse("2026-10-21T09:00:00Z") });
  expect(again!.probeJson).not.toBeNull();

  // Matched first but added to TorBox last: it leads.
  expect(await library.recentlyAdded("movie")).toEqual([bunny!.id, evil!.id]);
  server.services.shutdown();
});

test("a copy removed from TorBox leaves its hash, to add it back", async () => {
  const server = await startTestServer();
  const { library } = (await setUp(server)).household;
  const [film] = await server.services.db.insert(titles).values({ kind: "movie", dataSource: "tmdb", title: "Big Buck Bunny", originalTitle: "Big Buck Bunny" }).returning({ id: titles.id });
  const ref = { id: film!.id, type: "movie" as const };
  const hash = "b".repeat(40);
  const [row] = await ingestItem(library, "torrents", { id: 7, hash, name: "Big.Buck.Bunny.2008.1080p", size: 1, files: [{ id: 0, name: "Big.Buck.Bunny.2008.1080p.mkv", size: 1 }] });
  await library.setManualMatch(row!.id, ref, undefined, undefined, "matched");
  expect(await library.goneHash(ref)).toBeNull();

  await library.markMissing("torbox", [], "torrents:7:");
  expect(await library.filesFor(ref)).toEqual([]);
  expect(await library.goneHash(ref)).toBe(hash);
  server.services.shutdown();
});

