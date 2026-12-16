import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { migrations } from "../src/db/migrations";

// Statements as the server runs them (see db/index.ts).
const split = (m: string) => m.split(";").map((s) => s.trim()).filter(Boolean);

test("migration 14 keeps what was there: sources from each title, locks as the backoffice's", async () => {
  const pg = new PGlite();
  for (const m of migrations.slice(0, 13)) for (const s of split(m)) await pg.exec(s);
  const now = Date.now();
  await pg.exec(`
    INSERT INTO titles (id, kind, data_source, is_anime, title, original_title, overview, status, detail_level, details_at, refresh_after, updated_at)
      VALUES ('00000000-0000-7000-8000-000000000001', 'show', 'tmdb', true, 'Our Name', 'Orig', 'TMDB words', 'Ended', 'full', ${now}, ${now + 1000}, ${now}),
             ('00000000-0000-7000-8000-000000000002', 'show', 'anilist', true, 'Ani', 'Ani JP', NULL, 'Ended', 'full', ${now}, ${now + 2000}, ${now}),
             ('00000000-0000-7000-8000-000000000003', 'movie', 'manual', false, 'Hand', 'Hand', 'mine', NULL, 'full', NULL, NULL, ${now}),
             ('00000000-0000-7000-8000-000000000004', 'movie', 'tmdb', false, 'Stub', 'Stub', NULL, NULL, 'stub', NULL, NULL, ${now})`);
  await pg.exec(`
    INSERT INTO title_links (provider, external_id, title_id) VALUES ('tmdb_show', '1', '00000000-0000-7000-8000-000000000001'), ('imdb', 'tt1', '00000000-0000-7000-8000-000000000001'),
      ('anilist', '77', '00000000-0000-7000-8000-000000000002'), ('tmdb_movie', '4', '00000000-0000-7000-8000-000000000004');
    INSERT INTO title_locks (title_id, field, locked_at) VALUES ('00000000-0000-7000-8000-000000000001', 'title', ${now}), ('00000000-0000-7000-8000-000000000001', 'isAnime', ${now});
    INSERT INTO seasons (id, title_id, season_number, name, episode_count) VALUES ('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000001', 1, 'Season 1', 2),
      ('00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-000000000002', 1, NULL, 12);
    INSERT INTO episodes (id, title_id, season_id, episode_number, tmdb_id, name) VALUES ('00000000-0000-7000-8000-0000000000b1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000a1', 1, 501, 'One'),
      ('00000000-0000-7000-8000-0000000000b2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000a1', 2, NULL, 'Hand-made'),
      ('00000000-0000-7000-8000-0000000000b3', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000000a2', 1, NULL, NULL);
    INSERT INTO genres (id, slug, name) VALUES ('00000000-0000-7000-8000-0000000000c1', 'action', 'Action');
    INSERT INTO title_genres (title_id, genre_id) VALUES ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000c1'), ('00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000000c1');
    INSERT INTO videos (title_id, site, key, type) VALUES ('00000000-0000-7000-8000-000000000002', 'YouTube', 'k', 'Trailer');`);
  for (const s of split(migrations[13]!)) await pg.exec(s);

  const sources = (await pg.query<Record<string, unknown>>("SELECT title_id, provider, external_id, title, is_anime, overview FROM title_sources ORDER BY title_id, provider")).rows;
  expect(sources).toEqual([
    { title_id: "00000000-0000-7000-8000-000000000001", provider: "manual", external_id: "", title: "Our Name", is_anime: true, overview: null },
    { title_id: "00000000-0000-7000-8000-000000000001", provider: "tmdb", external_id: "1", title: "Our Name", is_anime: true, overview: "TMDB words" },
    { title_id: "00000000-0000-7000-8000-000000000002", provider: "anilist", external_id: "77", title: "Ani", is_anime: true, overview: null },
    { title_id: "00000000-0000-7000-8000-000000000003", provider: "manual", external_id: "", title: "Hand", is_anime: false, overview: "mine" },
    { title_id: "00000000-0000-7000-8000-000000000004", provider: "tmdb", external_id: "4", title: "Stub", is_anime: false, overview: null },
  ]);
  expect((await pg.query("SELECT season_id, provider, external_id FROM season_sources ORDER BY season_id")).rows).toEqual([
    { season_id: "00000000-0000-7000-8000-0000000000a1", provider: "tmdb", external_id: "" },
    { season_id: "00000000-0000-7000-8000-0000000000a2", provider: "anilist", external_id: "77" },
  ]);
  expect((await pg.query("SELECT episode_id, provider, external_id, name FROM episode_sources ORDER BY episode_id")).rows).toEqual([
    { episode_id: "00000000-0000-7000-8000-0000000000b1", provider: "tmdb", external_id: "501", name: "One" },
    { episode_id: "00000000-0000-7000-8000-0000000000b2", provider: "manual", external_id: "", name: "Hand-made" },
    { episode_id: "00000000-0000-7000-8000-0000000000b3", provider: "anilist", external_id: "77", name: null },
  ]);
  const links = (await pg.query<{ provider: string; fetched_at: string | null; refresh_after: string | null }>("SELECT provider, fetched_at, refresh_after FROM title_links ORDER BY provider")).rows;
  expect(links.map((l) => [l.provider, l.fetched_at !== null, l.refresh_after !== null])).toEqual([
    ["anilist", true, true],
    ["imdb", false, false],
    ["tmdb_movie", false, false],
    ["tmdb_show", true, true],
  ]);
  expect((await pg.query("SELECT title_id, provider FROM title_genres ORDER BY title_id")).rows).toEqual([
    { title_id: "00000000-0000-7000-8000-000000000001", provider: "tmdb" },
    { title_id: "00000000-0000-7000-8000-000000000002", provider: "anilist" },
  ]);
  expect((await pg.query("SELECT provider FROM videos")).rows).toEqual([{ provider: "anilist" }]);
  await expect(pg.query("SELECT 1 FROM title_locks")).rejects.toThrow();
  await pg.close();
});
