import { describe, expect, test } from "bun:test";
import { tasteSeeds, topPicks } from "../src/catalog/forYou";

const DAY = 86_400_000;
const now = 1_000 * DAY;
/** A catalogue id for the tests: "t10" stands for a title's UUID. */
const play = (over: Partial<Parameters<typeof tasteSeeds>[0][number]>) => ({ mediaType: "movie" as const, titleId: "t1", positionMs: 0, durationMs: 6_000_000, completed: false, updatedAt: now, ...over });

describe("taste", () => {
  test("finished films and well-watched shows count most; old plays fade; barely-started ones don't count", () => {
    const seeds = tasteSeeds(
      [
        play({ titleId: "t10", completed: true }),
        play({ titleId: "t11", completed: true, updatedAt: now - 90 * DAY }),
        play({ titleId: "t12", positionMs: 2_500_000 }),
        play({ titleId: "t13", positionMs: 60_000 }),
        ...[1, 2, 3, 4, 5, 6].map((e) => play({ mediaType: "episode", titleId: "t20", completed: true, updatedAt: now - e })),
      ],
      [{ type: "show", titleId: "t40", addedAt: now }],
      now,
    );
    expect(seeds.map((s) => `${s.type}:${s.id}`)).toEqual(["show:t20", "movie:t10", "movie:t12", "show:t40", "movie:t11"]);
    expect(seeds[0]!.weight).toBeCloseTo(4, 3);
    expect(seeds.at(-1)!.weight).toBeCloseTo(3 / 4, 2);
    // Only what was played can have a "Because you watched" row: My List alone doesn't count.
    expect(seeds.filter((s) => !s.watched).map((s) => `${s.type}:${s.id}`)).toEqual(["show:t40"]);
  });

  test("every episode of a show counts towards the one title, however its seasons came in", () => {
    const seeds = tasteSeeds(
      [1, 2, 3].map((e) => play({ mediaType: "episode", titleId: "t70", completed: true, updatedAt: now - e })),
      [],
      now,
    );
    expect(seeds).toHaveLength(1);
    expect(seeds[0]).toMatchObject({ type: "show", id: "t70", watched: true });
    expect(seeds[0]!.weight).toBeCloseTo(2.5, 2);
  });
});

describe("top picks", () => {
  test("titles several seeds recommend rise; seen ones are left out", () => {
    const picks = topPicks(
      [
        { seed: { type: "movie", id: "t1", weight: 3, watched: true }, recs: [{ type: "movie", id: "t100" }, { type: "movie", id: "t101" }, { type: "movie", id: "t102" }] },
        { seed: { type: "movie", id: "t2", weight: 1, watched: true }, recs: [{ type: "movie", id: "t102" }, { type: "movie", id: "t103" }, { type: "movie", id: "t100" }] },
      ],
      new Set(["t101"]),
    );
    expect(picks.map((p) => p.id)).toEqual(["t100", "t102", "t103"]);
  });
});

describe("ratings", () => {
  test("love and thumbs up add to a title's weight; thumbs down takes it out, however much was watched", () => {
    const rate = (titleId: string, rating: "down" | "up" | "love", type: "movie" | "show" = "movie") => ({ type, titleId, rating, ratedAt: now });
    const seeds = tasteSeeds(
      [play({ titleId: "t10", completed: true }), play({ titleId: "t11", completed: true }), play({ titleId: "t12", completed: true })],
      [],
      now,
      [rate("t10", "down"), rate("t11", "love"), rate("t50", "up", "show")],
    );
    expect(seeds.map((s) => `${s.type}:${s.id}`)).toEqual(["movie:t11", "movie:t12", "show:t50"]);
    expect(seeds[0]!.weight).toBeCloseTo(7, 3);
    // Rated but never played: helps the picks, gets no "Because you watched" row.
    expect(seeds.find((s) => s.id === "t50")!.watched).toBe(false);
  });
});
