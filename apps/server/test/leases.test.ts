import { afterAll, describe, expect, test } from "bun:test";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { MemoryLeases, PostgresLeases, type LeaseStore } from "../src/leases";

const opened: Db[] = [];
afterAll(() => Promise.all(opened.map((db) => closeDatabase(db))));

const stores: [string, () => Promise<LeaseStore>][] = [
  ["Postgres", async () => {
    const db = await openDatabase("memory");
    opened.push(db);
    return new PostgresLeases(db);
  }],
  ["memory", async () => new MemoryLeases()],
];

for (const [name, open] of stores) {
  describe(`${name} leases`, () => {
    test("one holder at a time, however many ask at once", async () => {
      const leases = await open();
      const got = await Promise.all(Array.from({ length: 10 }, (_, i) => leases.acquire("title:tmdb_show:1399", `h${i}`, 30_000)));
      expect(got.filter(Boolean)).toHaveLength(1);
      expect(await leases.acquire("title:tmdb_show:1399", "late", 30_000)).toBe(false);
      expect(await leases.acquire("title:tmdb_movie:603", "other key", 30_000)).toBe(true);
    });

    test("only the holder can release; once released, the next caller takes it", async () => {
      const leases = await open();
      expect(await leases.acquire("k", "a", 30_000)).toBe(true);
      await leases.release("k", "b");
      expect(await leases.acquire("k", "b", 30_000)).toBe(false);
      await leases.release("k", "a");
      expect(await leases.acquire("k", "b", 30_000)).toBe(true);
    });

    test("a lease lapses by itself, and its old holder can't release the new one's", async () => {
      const leases = await open();
      expect(await leases.acquire("k", "a", 20)).toBe(true);
      expect(await leases.acquire("k", "b", 30_000)).toBe(false);
      await Bun.sleep(40);
      expect(await leases.acquire("k", "b", 30_000)).toBe(true);
      await leases.release("k", "a");
      expect(await leases.acquire("k", "c", 30_000)).toBe(false);
    });
  });
}
