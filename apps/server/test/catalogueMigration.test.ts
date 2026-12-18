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

test("migration 15 moves what points at the catalogue to its tables, places library files and play reports, and leaves the rest to be adopted", async () => {
  const pg = new PGlite();
  for (const m of migrations.slice(0, 14)) for (const s of split(m)) await pg.exec(s);
  const id = (n: string) => `00000000-0000-7000-8000-0000000000${n}`;
  const [SHOW, FILM, ANIME] = [id("11"), id("12"), id("13")];
  const [S1, A2] = [id("a1"), id("a3")];
  const [E1, E2] = [id("b1"), id("b2")];
  await pg.exec(`
    INSERT INTO "user" (id, name, email, created_at, updated_at) VALUES ('u1', 'One', 'one@users.strata', now(), now()), ('u2', 'Two', 'two@users.strata', now(), now());
    INSERT INTO organization (id, name, slug, created_at) VALUES ('o1', 'Home', 'home', now());
    INSERT INTO titles (id, kind, data_source, title, original_title, updated_at) VALUES
      ('${SHOW}', 'show', 'tmdb', 'Show', 'Show', 1), ('${FILM}', 'movie', 'tmdb', 'Film', 'Film', 1), ('${ANIME}', 'show', 'tmdb', 'Anime', 'Anime', 1);
    INSERT INTO seasons (id, title_id, season_number) VALUES ('${S1}', '${SHOW}', 1), ('${A2}', '${ANIME}', 2);
    INSERT INTO episodes (id, title_id, season_id, episode_number) VALUES ('${E1}', '${SHOW}', '${S1}', 1), ('${E2}', '${SHOW}', '${S1}', 2);
    INSERT INTO title_links (provider, external_id, title_id, season_id, episode_offset) VALUES
      ('tmdb_show', '100', '${SHOW}', NULL, 0), ('tmdb_movie', '200', '${FILM}', NULL, 0),
      -- AniList 300 is the anime's season 2 from its episode 13; 301 the film; 302 numbers the whole show.
      ('anilist', '300', '${ANIME}', '${A2}', 12), ('anilist', '301', '${FILM}', NULL, 0), ('anilist', '302', '${ANIME}', NULL, 0)`);
  await pg.exec(`
    INSERT INTO progress (user_id, media_type, source, title_id, season, episode, position_ms, duration_ms, completed, updated_at, catalogue_title_id, catalogue_episode_id) VALUES
      ('u1', 'movie', 'tmdb', 200, 0, 0, 100, 1000, false, 10, '${FILM}', NULL),
      ('u1', 'episode', 'tmdb', 100, 1, 1, 200, 1000, false, 20, '${SHOW}', '${E1}'),
      -- The same episode under another id, written earlier: the later one is kept.
      ('u1', 'episode', 'anilist', 999, 1, 1, 50, 1000, false, 5, '${SHOW}', '${E1}'),
      -- An episode the catalogue hasn't yet, and a title it hasn't: left for the adoption job.
      ('u1', 'episode', 'tmdb', 100, 1, 5, 300, 1000, false, 30, '${SHOW}', NULL),
      ('u2', 'movie', 'tmdb', 777, 0, 0, 400, 1000, false, 40, NULL, NULL);
    INSERT INTO watchlist (user_id, source, type, title_id, added_at, catalogue_title_id) VALUES
      ('u1', 'tmdb', 'show', 100, 10, '${SHOW}'), ('u1', 'anilist', 'show', 300, 5, '${SHOW}'), ('u2', 'tmdb', 'movie', 777, 1, NULL);
    INSERT INTO reminders (user_id, source, type, title_id, created_at, catalogue_title_id) VALUES ('u1', 'tmdb', 'movie', 200, 7, '${FILM}');
    INSERT INTO continue_hidden (user_id, source, type, title_id, hidden_at, catalogue_title_id) VALUES ('u1', 'tmdb', 'show', 100, 10, '${SHOW}'), ('u1', 'anilist', 'show', 300, 20, '${SHOW}');
    INSERT INTO ratings (user_id, source, type, title_id, rating, rated_at, catalogue_title_id) VALUES ('u1', 'tmdb', 'movie', 200, 'up', 1, '${FILM}'), ('u1', 'anilist', 'movie', 301, 'love', 2, '${FILM}');
    INSERT INTO source_picks (user_id, organization_id, media_type, source, title_id, season, episode, candidate_id, updated_at, catalogue_title_id, catalogue_episode_id) VALUES
      ('u1', 'o1', 'movie', 'tmdb', 200, 0, 0, 'c1', 1, '${FILM}', NULL), ('u1', 'o1', 'episode', 'tmdb', 100, 1, 5, 'c2', 2, '${SHOW}', NULL)`);
  await pg.exec(`
    INSERT INTO files (organization_id, provider, ref, name, size, media_type, source, title_id, season, episode, match_status, added_at, updated_at) VALUES
      ('o1', 'local', 'f1', 'Film.mkv', 1, 'movie', 'tmdb', 200, NULL, NULL, 'matched', 1, 1),
      ('o1', 'local', 'f2', 'Show.S01E02.mkv', 1, 'episode', 'tmdb', 100, 1, 2, 'matched', 1, 1),
      ('o1', 'local', 'f3', '[G] Anime S2 - 03.mkv', 1, 'episode', 'anilist', 300, 1, 3, 'matched', 1, 1),
      ('o1', 'local', 'f4', '[G] Film.mkv', 1, 'movie', 'anilist', 301, NULL, NULL, 'matched', 1, 1),
      ('o1', 'local', 'f5', '[G] Anime - 40.mkv', 1, 'episode', 'anilist', 302, 1, 40, 'matched', 1, 1),
      ('o1', 'local', 'f6', 'Other.S01E01.mkv', 1, 'episode', 'tmdb', 555, 1, 1, 'matched', 1, 1);
    INSERT INTO media_items (organization_id, type, title_id, title, added_at) VALUES ('o1', 'movie', 200, 'Film', 1);
    INSERT INTO play_reports (organization_id, source, media_type, title_id, outcome, message, attempts_json, created_at) VALUES
      ('o1', 'tmdb', 'movie', 200, 'failed', 'a', '[]', 1), ('o1', 'anilist', 'episode', 300, 'failed', 'b', '[]', 2), ('o1', 'tmdb', 'episode', 555, 'failed', 'c', '[]', 3);
    INSERT INTO play_sessions (id, organization_id, user_id, file_id, target_json, plan_json, input, created_at, last_access_at) VALUES ('p1', 'o1', 'u1', 1, '{}', '{}', 'x', 1, 1)`);
  for (const s of split(migrations[14]!)) await pg.exec(s);
  const rows = async (sql: string) => (await pg.query(sql)).rows;

  expect(await rows("SELECT user_id, item_id, title_id, episode_id, position_ms FROM watch_progress ORDER BY updated_at")).toEqual([
    { user_id: "u1", item_id: FILM, title_id: FILM, episode_id: null, position_ms: 100 },
    { user_id: "u1", item_id: E1, title_id: SHOW, episode_id: E1, position_ms: 200 },
  ]);
  expect(await rows("SELECT user_id, title_id, season, episode FROM progress ORDER BY updated_at")).toEqual([
    { user_id: "u1", title_id: 100, season: 1, episode: 5 },
    { user_id: "u2", title_id: 777, season: 0, episode: 0 },
  ]);
  // Listed under two ids: once, from when it was first listed.
  expect(await rows("SELECT user_id, title_id, added_at FROM watchlist_titles")).toEqual([{ user_id: "u1", title_id: SHOW, added_at: 5 }]);
  expect(await rows("SELECT user_id, title_id FROM watchlist")).toEqual([{ user_id: "u2", title_id: 777 }]);
  expect(await rows("SELECT user_id, title_id FROM title_reminders")).toEqual([{ user_id: "u1", title_id: FILM }]);
  expect(await rows("SELECT title_id, hidden_at FROM continue_hidden_titles")).toEqual([{ title_id: SHOW, hidden_at: 20 }]);
  expect(await rows("SELECT title_id, rating FROM title_ratings")).toEqual([{ title_id: FILM, rating: "love" }]);
  expect(await rows("SELECT item_id, title_id, episode_id, candidate_id FROM source_choices")).toEqual([{ item_id: FILM, title_id: FILM, episode_id: null, candidate_id: "c1" }]);
  expect(await rows("SELECT candidate_id FROM source_picks")).toEqual([{ candidate_id: "c2" }]);
  for (const t of ["reminders", "continue_hidden", "ratings"]) expect(await rows(`SELECT 1 FROM ${t}`)).toEqual([]);

  // Files: by TMDB's id, or by the AniList entry's place (its season, its episode from where it starts).
  expect(await rows("SELECT ref, title_id, season, episode, legacy_source, legacy_title_id, legacy_season, legacy_episode FROM files ORDER BY ref")).toEqual([
    { ref: "f1", title_id: FILM, season: null, episode: null, legacy_source: null, legacy_title_id: null, legacy_season: null, legacy_episode: null },
    { ref: "f2", title_id: SHOW, season: 1, episode: 2, legacy_source: null, legacy_title_id: null, legacy_season: null, legacy_episode: null },
    { ref: "f3", title_id: ANIME, season: 2, episode: 15, legacy_source: null, legacy_title_id: null, legacy_season: null, legacy_episode: null },
    { ref: "f4", title_id: FILM, season: null, episode: null, legacy_source: null, legacy_title_id: null, legacy_season: null, legacy_episode: null },
    // An entry numbering the whole show, and a title the catalogue hasn't: left for the adoption job.
    { ref: "f5", title_id: null, season: null, episode: null, legacy_source: "anilist", legacy_title_id: 302, legacy_season: 1, legacy_episode: 40 },
    { ref: "f6", title_id: null, season: null, episode: null, legacy_source: "tmdb", legacy_title_id: 555, legacy_season: 1, legacy_episode: 1 },
  ]);
  await expect(pg.query("SELECT 1 FROM media_items")).rejects.toThrow();

  // Play reports keep only the ones the catalogue places, by its id.
  expect(await rows("SELECT message, title_id FROM play_reports ORDER BY id")).toEqual([
    { message: "a", title_id: FILM },
    { message: "b", title_id: ANIME },
  ]);
  await expect(pg.query("SELECT source FROM play_reports")).rejects.toThrow();
  expect(await rows("SELECT 1 FROM play_sessions")).toEqual([]);
  await pg.close();
});
