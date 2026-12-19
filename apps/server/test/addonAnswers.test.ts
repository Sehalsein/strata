import { describe, expect, test } from "bun:test";
import { AddonAnswers, FRESH_MS, freshFor, type AnswerContext } from "../src/sources/addonAnswers";
import type { AddonStream, StreamAddon } from "../src/sources/addons";
import type { EdgeCache } from "../src/runtime/types";

/** A data center's copy, in memory (Workers' Cache API in production). */
function fakeEdge() {
  const entries = new Map<string, { fetchedAt: number; json: string }>();
  const edge: EdgeCache = {
    get: async (key) => entries.get(key) ?? null,
    put: async (key, entry) => void entries.set(key, entry),
  };
  return { edge, entries };
}

/** Lets background work (the copy kept behind an answer) finish. */
const settle = () => Bun.sleep(5);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-19T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10);

const addon = (url = "https://comet.example/KEY/manifest.json"): StreamAddon => ({ id: "x", url, name: "Comet", enabled: true, resources: ["stream"], idPrefixes: null, subtitleIdPrefixes: null, catalogs: [], kind: "stremio", configurable: false, allowPrivate: false });
const streams: AddonStream[] = [{ hash: "a".repeat(40), title: "Show.S01E01.1080p.WEB" }];

/** An AddonAnswers on a fake clock, and an add-on that counts how often it's asked. */
function setup(answer: AddonStream[] = streams) {
  const { edge, entries } = fakeEdge();
  const clock = { now: NOW };
  const answers = new AddonAnswers(edge, () => clock.now);
  let asked = 0;
  const ask = async () => (asked++, answer);
  let dateLookups = 0;
  const context = (airDate: string | null, fresh = false): AnswerContext => ({ airDate: async () => (dateLookups++, airDate), fresh });
  return { answers, entries, clock, ask, context, asked: () => asked, dateLookups: () => dateLookups };
}

describe("add-ons' kept answers", () => {
  test("how long an answer stays good goes by when the episode aired", () => {
    expect(freshFor(daysAgo(1), NOW)).toBe(FRESH_MS.recent);
    expect(freshFor(daysAgo(10), NOW)).toBe(FRESH_MS.month);
    expect(freshFor(daysAgo(400), NOW)).toBe(FRESH_MS.older);
    // Not aired yet, or not known: the shortest.
    expect(freshFor(daysAgo(-30), NOW)).toBe(FRESH_MS.recent);
    expect(freshFor(null, NOW)).toBe(FRESH_MS.recent);
  });

  test("a second lookup is answered from the kept copy, without asking the add-on or the catalogue", async () => {
    const s = setup();
    expect(await s.answers.streams(addon(), "series", "tt1:1:1", s.context(daysAgo(1)), s.ask)).toEqual(streams);
    await settle();
    s.clock.now += 5 * 60_000;
    expect(await s.answers.streams(addon(), "series", "tt1:1:1", s.context(daysAgo(1)), s.ask)).toEqual(streams);
    expect(s.asked()).toBe(1);
    // Within the shortest lifetime, when it aired doesn't matter.
    expect(s.dateLookups()).toBe(0);
    // The add-on's address (it holds a key) isn't in the cache's keys.
    expect([...s.entries.keys()].join()).not.toContain("KEY");
  });

  test("an old episode's answer is kept for days, a new one's for minutes", async () => {
    const old = setup();
    await old.answers.streams(addon(), "series", "tt1:1:1", old.context(daysAgo(400)), old.ask);
    await settle();
    old.clock.now += 2 * DAY;
    await old.answers.streams(addon(), "series", "tt1:1:1", old.context(daysAgo(400)), old.ask);
    expect(old.asked()).toBe(1);
    old.clock.now += 2 * DAY;
    await old.answers.streams(addon(), "series", "tt1:1:1", old.context(daysAgo(400)), old.ask);
    expect(old.asked()).toBe(2);

    const recent = setup();
    await recent.answers.streams(addon(), "series", "tt1:1:1", recent.context(daysAgo(1)), recent.ask);
    await settle();
    recent.clock.now += 30 * 60_000;
    await recent.answers.streams(addon(), "series", "tt1:1:1", recent.context(daysAgo(1)), recent.ask);
    expect(recent.asked()).toBe(2);
  });

  test("an empty answer is only kept briefly, and a failure not at all", async () => {
    const empty = setup([]);
    await empty.answers.streams(addon(), "series", "tt1:1:1", empty.context(daysAgo(400)), empty.ask);
    await settle();
    empty.clock.now += HOUR;
    await empty.answers.streams(addon(), "series", "tt1:1:1", empty.context(daysAgo(400)), empty.ask);
    expect(empty.asked()).toBe(2);

    const failing = setup();
    const boom = async (): Promise<AddonStream[]> => {
      throw new Error("Comet 429");
    };
    await expect(failing.answers.streams(addon(), "series", "tt1:1:1", failing.context(daysAgo(400)), boom)).rejects.toThrow("Comet 429");
    await settle();
    expect(failing.entries.size).toBe(0);
  });

  test("Refresh asks again, and keeps the new answer", async () => {
    const s = setup();
    await s.answers.streams(addon(), "series", "tt1:1:1", s.context(daysAgo(400)), s.ask);
    await settle();
    await s.answers.streams(addon(), "series", "tt1:1:1", s.context(daysAgo(400), true), async () => []);
    await settle();
    expect(await s.answers.streams(addon(), "series", "tt1:1:1", s.context(daysAgo(400)), s.ask)).toEqual([]);
    expect(s.asked()).toBe(1);
  });

  test("each add-on set-up and episode has its own answer", async () => {
    const s = setup();
    await s.answers.streams(addon(), "series", "tt1:1:1", s.context(daysAgo(400)), s.ask);
    await settle();
    await s.answers.streams(addon("https://comet.example/OTHER-SETUP/manifest.json"), "series", "tt1:1:1", s.context(daysAgo(400)), s.ask);
    await s.answers.streams(addon(), "series", "tt1:1:2", s.context(daysAgo(400)), s.ask);
    expect(s.asked()).toBe(3);
  });

  test("without a data center's cache (Bun), the add-on is asked every time", async () => {
    let asked = 0;
    const answers = new AddonAnswers(null);
    const context: AnswerContext = { airDate: async () => daysAgo(400), fresh: false };
    await answers.streams(addon(), "series", "tt1:1:1", context, async () => (asked++, streams));
    await answers.streams(addon(), "series", "tt1:1:1", context, async () => (asked++, streams));
    expect(asked).toBe(2);
  });
});
