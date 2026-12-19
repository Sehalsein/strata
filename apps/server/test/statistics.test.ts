import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { closeDatabase, openDatabase, rowsOf, type Db } from "../src/db";
import { titles } from "../src/db/schema";
import { analyzeChanged } from "../src/db/statistics";

let db: Db;
beforeAll(async () => {
  db = await openDatabase("memory");
});
afterAll(() => closeDatabase(db));

const planned = async () => Number(rowsOf<{ n: number }>(await db.execute(sql`SELECT reltuples AS n FROM pg_class WHERE relname = 'titles'`))[0]!.n);
const add = (n: number) => db.insert(titles).values(Array.from({ length: n }, (_, i) => ({ kind: "movie" as const, dataSource: "tmdb" as const, title: `Film ${i}`, originalTitle: `Film ${i}` })));
/** Postgres counts changed rows a moment after the change. */
const counted = () => db.execute(sql`SELECT pg_stat_force_next_flush()`).then(() => db.execute(sql`SELECT pg_stat_clear_snapshot()`));

test("tables are analyzed again once enough of them has changed, and not before", async () => {
  await db.execute(sql`ANALYZE`);
  await counted();
  expect(await analyzeChanged(db)).toEqual([]);
  // A new server's catalogue, filling: the planner hears of it.
  await add(1_000);
  await counted();
  expect(await analyzeChanged(db)).toContain("titles");
  expect(await planned()).toBe(1_000);
  await counted();
  expect(await analyzeChanged(db)).toEqual([]);
  // A few more change nothing much.
  await add(40);
  await counted();
  expect(await analyzeChanged(db)).not.toContain("titles");
});
