import { describe, expect, test } from "bun:test";
import { topGenres, watchStats, type StatsRow } from "../src/catalog/watchStats";

const now = Date.UTC(2026, 10, 15);
const MIN = 60_000;
const row = (over: Partial<StatsRow>): StatsRow => ({ mediaType: "movie", source: "tmdb", titleId: 1, positionMs: 0, durationMs: 100 * MIN, completed: false, updatedAt: now, ...over });

describe("watch stats", () => {
  test("counts finished films and episodes, time watched, and leaves out plays under a minute", () => {
    const s = watchStats(
      [
        row({ titleId: 1, completed: true, positionMs: 95 * MIN }),
        row({ titleId: 2, positionMs: 30 * MIN }),
        row({ titleId: 3, positionMs: 20_000 }),
        row({ mediaType: "episode", titleId: 9, durationMs: 40 * MIN, completed: true }),
        row({ mediaType: "episode", titleId: 9, durationMs: 40 * MIN, positionMs: 10 * MIN, updatedAt: Date.UTC(2025, 11, 30) }),
      ],
      now,
    );
    expect(s.allTime).toEqual({ minutes: 100 + 30 + 40 + 10, movies: 1, episodes: 1, shows: 1 });
    expect(s.thisYear).toEqual({ year: 2026, minutes: 170, movies: 1, episodes: 1, shows: 1 });
    expect(s.byMonth).toHaveLength(12);
    expect(s.byMonth.at(-1)).toEqual({ month: "2026-11", minutes: 170 });
    expect(s.byMonth.find((m) => m.month === "2025-12")).toEqual({ month: "2025-12", minutes: 10 });
    expect(s.topShows).toEqual([{ ref: "tmdb:show:9", minutes: 50, episodes: 1 }]);
    expect(s.topTitles[0]).toEqual({ ref: "tmdb:movie:1", minutes: 100 });
  });

  test("genres weigh by the minutes of their titles", () => {
    expect(topGenres([{ minutes: 100, genres: ["Drama", "Crime"] }, { minutes: 50, genres: ["Comedy", "Drama"] }], 2)).toEqual([
      { name: "Drama", minutes: 150 },
      { name: "Crime", minutes: 100 },
    ]);
  });
});
