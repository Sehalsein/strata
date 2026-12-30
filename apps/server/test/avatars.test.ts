import { afterAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AvatarFiles, avatarSections, isAvatarImage } from "../src/avatars";
import { closeDatabase, openDatabase, type Db } from "../src/db";
import { migrations } from "../src/db/migrations";
import { MemoryImages } from "../src/images/store";

let db: Db | undefined;
afterAll(async () => {
  if (db) await closeDatabase(db);
});

const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46]);

test("A home server fetches a picture from the cloud once, then keeps it", async () => {
  const asked: string[] = [];
  const cloud = (async (url: string) => (asked.push(url), new Response(WEBP, { headers: { "Content-Type": "image/webp" } }))) as unknown as typeof fetch;
  const files = new AvatarFiles(new MemoryImages(), cloud);
  expect((await files.get("totoro"))?.body).toEqual(WEBP);
  expect((await files.get("totoro"))?.body).toEqual(WEBP);
  expect(asked).toEqual(["https://app.strata.sehalsein.com/api/avatars/totoro.webp"]);
  expect(await files.get("nope")).toBeNull();
  expect(asked).toHaveLength(1);
});

test("The cloud serves its bucket's, and asks nobody for one it hasn't got", async () => {
  const bucket = new MemoryImages();
  const files = new AvatarFiles(bucket, null);
  expect(await files.get("totoro")).toBeNull();
  await bucket.put("avatars/512/totoro.webp", WEBP, "image/webp");
  expect((await files.get("totoro"))?.contentType).toBe("image/webp");
});

test("Migration 26: an old picture becomes one of the new; no picture stays none", async () => {
  db = await openDatabase("memory");
  for (let i = 0; i < 40; i++) {
    const image = i < 30 ? "/api/avatars/fox.png" : i < 39 ? null : "/api/avatars/totoro.webp";
    await db.execute(sql`INSERT INTO "user" (id, name, email, image, created_at, updated_at) VALUES (${`u${i}`}, 'A', ${`u${i}@example.com`}, ${image}, now(), now())`);
  }
  await db.execute(sql.raw(migrations[25]!));
  const { rows } = (await db.execute(sql`SELECT id, image FROM "user"`)) as unknown as { rows: { id: string; image: string | null }[] };
  const image = new Map(rows.map((r) => [r.id, r.image]));
  const changed = Array.from({ length: 30 }, (_, i) => image.get(`u${i}`));
  expect(changed.every(isAvatarImage)).toBe(true);
  expect(new Set(changed).size).toBeGreaterThan(5);
  expect(image.get("u35")).toBeNull();
  expect(image.get("u39")).toBe("/api/avatars/totoro.webp");
  // Every id the migration can give is in the catalogue.
  const given = [...migrations[25]!.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]!);
  expect(given.sort()).toEqual(avatarSections.flatMap((g) => g.avatars.map((a) => a.id)).sort());
});
