import { describe, expect, test } from "bun:test";
import { Viewer } from "../src/catalog/viewer";
import { AnimeIds, fileAnimeIdStore } from "../src/catalog/anime/ids";

// A show (1) whose second season (2) is rated above the profile's limit, and a third (3) that fits.
const ids = new AnimeIds(fileAnimeIdStore("/nonexistent"));
ids.index([
  { type: "TV", anilist_id: 1, themoviedb_id: { tv: 100 }, season: { tmdb: 1 } },
  { type: "TV", anilist_id: 2, themoviedb_id: { tv: 100 }, season: { tmdb: 2 } },
  { type: "TV", anilist_id: 3, themoviedb_id: { tv: 100 }, season: { tmdb: 3 } },
]);
const season = (n: number) => ({ season: n, name: `Season ${n}`, episodeCount: 12, airDate: null, posterUrl: null, availableEpisodes: 0 });

const viewer = (maxAge: number | null, tooOld: number[]) => {
  const asked: number[] = [];
  const allowed = async (_: string, ref: { id: number }) => (asked.push(ref.id), maxAge === null || !tooOld.includes(ref.id));
  const v = new Viewer(
    {
      animeIds: async () => ids,
      catalog: {
        anilistTitle: async () => ({ type: "show", ref: "anilist:show:1", seasons: [season(1), season(2), season(3)], upNext: { season: 2, episode: 1, positionMs: 0, available: false }, recommendations: [], related: [] }),
        anilistSeason: async (_: string, __: unknown, n: number) => ({ season: n, episodes: [] }),
      },
      content: {
        maxAge: async () => maxAge,
        allowed,
        assertAllowed: async (u: string, ref: { id: number }) => {
          if (!(await allowed(u, ref))) throw new Error(`403 ${ref.id}`);
        },
        filter: async (_: string, cards: unknown[]) => cards,
      },
    } as never,
    "user-1",
  );
  return { v, asked };
};

describe("content limits on an AniList show's seasons", () => {
  test("a season above the limit is left off the show's page, and Play doesn't point at it", async () => {
    const page = (await viewer(13, [2]).v.title({ source: "anilist", type: "show", id: 1 })) as any;
    expect(page.seasons.map((s: any) => s.season)).toEqual([1, 3]);
    expect(page.upNext).toBeNull();
  });

  test("without a limit every season shows", async () => {
    const page = (await viewer(null, [2]).v.title({ source: "anilist", type: "show", id: 1 })) as any;
    expect(page.seasons.map((s: any) => s.season)).toEqual([1, 2, 3]);
  });

  test("a later season's link checks the show it opens too", async () => {
    await expect(viewer(13, [1]).v.title({ source: "anilist", type: "show", id: 3 })).rejects.toThrow("403 1");
  });

  test("a season page checks that season's own entry, not just the show", async () => {
    const { v } = viewer(13, [2]);
    await expect(v.titleSeason({ source: "anilist", type: "show", id: 1 }, 2)).rejects.toThrow("403 2");
    expect(await v.titleSeason({ source: "anilist", type: "show", id: 1 }, 3)).toMatchObject({ season: 3 });
  });
});
