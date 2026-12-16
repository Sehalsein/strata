import { expect, test } from "bun:test";
import { CatalogService } from "../src/catalog/service";
import type { TmdbListItem } from "../src/catalog/tmdb";

/** A film as the catalogue lists it: TMDB's details, with its catalogue id ("f1" stands for a UUID). */
const film = (id: number, release_date: string, popularity: number): TmdbListItem => ({ id, strata_id: `f${id}`, media_type: "movie", title: `Film ${id}`, release_date, popularity, poster_path: "/p.jpg" });
const ids = {} as never;
const library = { availability: async () => new Map() } as never;
const settings = () => ({ region: "GB" }) as never;

test("Latest Releases: digital releases of the last 60 days in the region, newest first, without obscure ones", async () => {
  const asked: Record<string, string>[] = [];
  const tmdb = {
    discover: async (_type: string, params: Record<string, string>) => {
      asked.push(params);
      // Page 2 repeats a film from page 1, as TMDB's pages can while they shift.
      return { results: params.page === "1" ? [film(1, "2026-10-30", 120), film(2, "2026-10-29", 3)] : params.page === "2" ? [film(1, "2026-10-30", 120), film(3, "2026-10-20", 45)] : [] };
    },
  } as never;
  const cards = await new CatalogService(tmdb, ids, library, {} as never, settings).browse("movie", "latestReleases");
  expect(cards.map((c) => c.ref)).toEqual(["f1", "f3"]);
  expect(asked[0]).toMatchObject({ region: "GB", with_release_type: "4", sort_by: "release_date.desc", "with_runtime.gte": "60" });
  // A film first out over a year ago is a re-release, not a new one.
  expect(asked[0]!["primary_release_date.gte"]! < asked[0]!["release_date.gte"]!).toBe(true);
  expect(asked.map((p) => p.page)).toEqual(["1", "2", "3"]);
});

test("New in Theaters: what's playing in the region's cinemas, newest release first", async () => {
  const regions: string[] = [];
  const tmdb = {
    nowPlaying: async (region: string, page: number) => {
      regions.push(region);
      return { results: page === 1 ? [film(10, "2026-10-16", 90), film(11, "2026-10-30", 150), film(12, "2026-10-23", 2)] : page === 2 ? [film(13, "2026-10-23", 1453)] : [] };
    },
  } as never;
  const cards = await new CatalogService(tmdb, ids, library, {} as never, settings).browse("movie", "inTheaters");
  expect(cards.map((c) => c.ref)).toEqual(["f11", "f13", "f10"]);
  expect(regions).toEqual(["GB", "GB", "GB"]);
});

test("the release lists are films only", async () => {
  const service = new CatalogService({} as never, ids, library, {} as never, settings);
  expect(await service.browse("show", "latestReleases")).toEqual([]);
  expect(await service.browse("show", "inTheaters")).toEqual([]);
});
