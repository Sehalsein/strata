import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { closeDatabase, openDatabase, rowsOf, type Db } from "../src/db";
import { certifications, episodes, searchResults, searches, seasons, titleLinks, titles } from "../src/db/schema";
import { uuidv7 } from "../src/db/uuid7";

let db: Db;
beforeAll(async () => {
  db = await openDatabase("memory");
});
afterAll(() => closeDatabase(db));

const show = (name: string) => ({ kind: "show" as const, dataSource: "tmdb" as const, title: name, originalTitle: name });

/**
 * The title for another site's id, made if there's none. Two servers may race to make it:
 * the link's key lets only one link in, and the other rolls its title back and uses the
 * winner's. (How the catalogue service will make titles.)
 */
async function titleFor(provider: string, externalId: string, name: string): Promise<string> {
  try {
    return await db.transaction(async (tx) => {
      const [made] = await tx.insert(titles).values(show(name)).returning({ id: titles.id });
      const linked = await tx.insert(titleLinks).values({ source: provider, sourceId: externalId, titleId: made!.id }).onConflictDoNothing().returning();
      if (!linked.length) throw new Taken();
      return made!.id;
    });
  } catch (err) {
    if (!(err instanceof Taken)) throw err;
    const [link] = await db.select().from(titleLinks).where(and(eq(titleLinks.source, provider), eq(titleLinks.sourceId, externalId)));
    return link!.titleId!;
  }
}
class Taken extends Error {}

/** Drizzle's queries are thenables: `rejects` wants a promise. */
const refused = (query: PromiseLike<unknown>) => expect(Promise.resolve(query)).rejects.toThrow();

test("ids are UUID v7: version 7, variant 10, in the order they were made", () => {
  const first = uuidv7(Date.UTC(2026, 0, 1));
  const later = uuidv7(Date.UTC(2026, 0, 1) + 1);
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(first.slice(0, 13)).toBe("019b76da-a800");
  expect(first < later).toBe(true);
});

test("two servers making the title for one TMDB id at once end up with one title", async () => {
  const ids = await Promise.all([titleFor("tmdb_show", "1399", "Game of Thrones"), titleFor("tmdb_show", "1399", "Game of Thrones")]);
  expect(ids[0]).toBe(ids[1]!);
  const rows = rowsOf<{ n: number }>(await db.execute(sql`SELECT count(*)::int AS n FROM titles WHERE title = 'Game of Thrones'`));
  expect(rows[0]!.n).toBe(1);
});

test("an AniList entry for one season points into the one show, and TMDB's numbering is kept per season", async () => {
  const frieren = await titleFor("tmdb_show", "209867", "Frieren: Beyond Journey's End");
  const [s1, s2] = await db
    .insert(seasons)
    .values([
      { titleId: frieren, seasonNumber: 1 },
      { titleId: frieren, seasonNumber: 2 },
    ])
    .returning();
  const [e1, e31] = await db
    .insert(episodes)
    .values([
      { titleId: frieren, seasonId: s1!.id, episodeNumber: 1 },
      { titleId: frieren, seasonId: s2!.id, episodeNumber: 3 },
    ])
    .returning();
  await db.insert(titleLinks).values([
    { source: "tmdb_episode", sourceId: "1", titleId: frieren, episodeId: e1!.id },
    { source: "tmdb_episode", sourceId: "31", titleId: frieren, episodeId: e31!.id },
  ]);
  // AniList lists each season as its own title: both link to the one show, each to its season.
  await db.insert(titleLinks).values([
    { source: "anilist", sourceId: "154587", titleId: frieren, seasonId: s1!.id },
    { source: "anilist", sourceId: "182255", titleId: frieren, seasonId: s2!.id },
  ]);
  // TMDB has the second season as season 1 from episode 29: a link of its own, to the season it is here.
  await db.insert(titleLinks).values({ source: "tmdb_season", sourceId: "209867:1:29", titleId: frieren, seasonId: s2!.id });

  const rows = rowsOf<{ title_id: string; season_number: number; episode_number: number; tmdb_season: number; tmdb_episode: number }>(
    await db.execute(sql`
      SELECT l.title_id, s.season_number, e.episode_number,
             split_part(n.source_id, ':', 2)::int AS tmdb_season,
             e.episode_number - n.episode_offset + coalesce(nullif(split_part(n.source_id, ':', 3), '')::int, 1) - 1 AS tmdb_episode
      FROM title_links l
      JOIN seasons s ON s.id = l.season_id
      JOIN episodes e ON e.season_id = s.id AND e.episode_number = l.episode_offset + 3
      JOIN title_links n ON n.season_id = s.id AND n.source = 'tmdb_season'
      WHERE l.source = 'anilist' AND l.source_id = '182255'`),
  );
  expect(rows).toEqual([{ title_id: frieren, season_number: 2, episode_number: 3, tmdb_season: 1, tmdb_episode: 31 }]);
  await refused(db.insert(episodes).values({ titleId: frieren, seasonId: s2!.id, episodeNumber: 3 }));
});

test("one age rating per title and country, and one per season and country", async () => {
  const id = await titleFor("tmdb_show", "100", "Rated");
  const [season] = await db.insert(seasons).values({ titleId: id, seasonNumber: 1 }).returning();
  await db.insert(certifications).values([
    { titleId: id, country: "US", rating: "TV-14" },
    { titleId: id, seasonId: season!.id, country: "US", rating: "TV-MA" },
  ]);
  await refused(db.insert(certifications).values({ titleId: id, country: "US", rating: "TV-PG" }));
  await refused(db.insert(certifications).values({ titleId: id, seasonId: season!.id, country: "US", rating: "TV-PG" }));
  // A refresh updates the title's own rating in place.
  await db
    .insert(certifications)
    .values({ titleId: id, country: "US", rating: "TV-PG" })
    .onConflictDoUpdate({ target: [certifications.titleId, certifications.country], targetWhere: sql`season_id IS NULL`, set: { rating: "TV-PG" } });
  const ratings = await db.select().from(certifications).where(eq(certifications.titleId, id));
  expect(ratings.map((r) => r.rating).sort()).toEqual(["TV-MA", "TV-PG"]);
});

test("a search result is a title or a person, never both or neither", async () => {
  const id = await titleFor("tmdb_movie", "603", "The Matrix");
  const [search] = await db.insert(searches).values({ kind: "multi", query: "matrix" }).returning();
  await db.insert(searchResults).values({ searchId: search!.id, position: 0, titleId: id });
  await refused(db.insert(searchResults).values({ searchId: search!.id, position: 1 }));
});

test("removing a title takes its seasons, episodes and links with it", async () => {
  const id = await titleFor("tmdb_show", "200", "Gone");
  const [season] = await db.insert(seasons).values({ titleId: id, seasonNumber: 1 }).returning();
  const [episode] = await db.insert(episodes).values({ titleId: id, seasonId: season!.id, episodeNumber: 1 }).returning();
  await db.update(titles).set({ lastEpisodeId: episode!.id }).where(eq(titles.id, id));
  await db.delete(titles).where(eq(titles.id, id));
  expect(await db.select().from(seasons).where(eq(seasons.titleId, id))).toEqual([]);
  expect(await db.select().from(episodes).where(eq(episodes.titleId, id))).toEqual([]);
  expect(await db.select().from(titleLinks).where(eq(titleLinks.titleId, id))).toEqual([]);
});
