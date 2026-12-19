import { newSetupCode } from "../src/setupCode";
import type { SecretKey } from "../src/settings";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api/app";
import { createServices, type Services } from "../src/services";

process.env.STRATA_NO_JOBS = "1";

/** A TMDB stand-in covering the endpoints Strata calls. */
export const fakeTmdb: typeof fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/3", "");
  const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
  const q = url.searchParams.get("query")?.toLowerCase() ?? "";

  // A subtitle add-on (OpenSubtitles-like), for the play tests.
  if (url.host === "subs.test") {
    if (path === "/manifest.json") return json({ id: "subs.test", name: "Subs Test", resources: ["subtitles"], types: ["movie", "series"], idPrefixes: ["tt"] });
    if (path.startsWith("/subtitles/movie/tt1254207")) return json({ subtitles: [{ id: "1", url: "https://subs.test/files/fr.srt", lang: "fre" }, { id: "2", url: "https://subs.test/files/de.srt", lang: "ger" }] });
    if (path === "/files/fr.srt") return new Response("1\n00:00:01,000 --> 00:00:02,500\nBonjour de Strata\n");
  }
  // A catalog add-on (AIO Metadata-like): a trending row of films by IMDb, TMDB and unknown ids.
  if (url.host === "catalog.test") {
    if (path === "/manifest.json")
      return json({
        id: "catalog.test", name: "Catalog Test", resources: ["catalog", "meta"], types: ["movie", "series"],
        catalogs: [
          { type: "movie", id: "trending", name: "Trending Films" },
          { type: "series", id: "popular", name: "Popular Shows" },
          { type: "movie", id: "search", name: "Search", extra: [{ name: "search", isRequired: true }] },
        ],
      });
    if (path === "/catalog/movie/trending.json")
      return json({ metas: [
        { id: "tt1254207", type: "movie", name: "Big Buck Bunny (add-on)", poster: "https://img.test/bbb.jpg", releaseInfo: "2008" },
        { id: "tmdb:10378", type: "movie", name: "Same film again" },
        { id: "xyz:1", type: "movie", name: "Nobody knows this id" },
      ] });
    if (path === "/catalog/series/popular.json") return json({ metas: [{ id: "tt9000001", type: "series", name: "Test Show" }] });
  }
  if (url.host === "many.test" && path === "/manifest.json")
    return json({ id: "many.test", name: "Many", resources: ["catalog"], types: ["movie"], catalogs: Array.from({ length: 14 }, (_, i) => ({ type: "movie", id: `c${i}`, name: `List ${i}` })) });
  if (path === "/find/tt1254207") return json({ movie_results: [{ id: 10378, title: "Big Buck Bunny" }], tv_results: [] });
  if (path === "/find/tt9000001") return json({ movie_results: [], tv_results: [{ id: 9001, name: "Test Show" }] });
  if (path === "/configuration") return json({ images: {} });
  if (path === "/search/movie") {
    const results = q.includes("big buck") ? [{ id: 10378, title: "Big Buck Bunny", release_date: "2008-05-30", poster_path: "/bbb.jpg" }] : [];
    return json({ page: 1, results, total_pages: 1, total_results: results.length });
  }
  if (path === "/search/tv") {
    const results = q.includes("test show") ? [{ id: 9001, name: "Test Show", first_air_date: "2020-01-01", poster_path: "/ts.jpg" }] : [];
    return json({ page: 1, results, total_pages: 1, total_results: results.length });
  }
  if (path === "/movie/990001") {
    // A film still to come out: in cinemas, then to stream, years from now.
    return json({ id: 990001, title: "Future Film", release_date: "2099-03-01", genres: [], poster_path: "/ff.jpg", credits: { cast: [], crew: [] }, recommendations: { page: 1, results: [], total_pages: 1, total_results: 0 }, videos: { results: [] }, release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ type: 3, certification: "", release_date: "2099-03-01T00:00:00.000Z" }, { type: 4, certification: "", release_date: "2099-05-01T00:00:00.000Z" }] }] } });
  }
  if (path === "/movie/10378") {
    return json({ id: 10378, imdb_id: "tt1254207", title: "Big Buck Bunny", release_date: "2008-05-30", vote_average: 6.4, runtime: 10, genres: [{ id: 16, name: "Animation" }], poster_path: "/bbb.jpg", credits: { cast: [], crew: [] }, recommendations: { page: 1, results: [], total_pages: 1, total_results: 0 }, videos: { results: [
      { key: "clip1", site: "YouTube", type: "Clip", name: "Opening", official: true },
      { key: "fan", site: "YouTube", type: "Trailer", name: "Fan trailer", official: false },
      { key: "vimeo1", site: "Vimeo", type: "Trailer", name: "Elsewhere", official: true },
      { key: "official", site: "YouTube", type: "Trailer", name: "Official Trailer", official: true },
    ] } });
  }
  if (path === "/tv/9001") {
    return json({ id: 9001, name: "Test Show", first_air_date: "2020-01-01", external_ids: { imdb_id: "tt9000001" }, genres: [], seasons: [{ season_number: 1, name: "Season 1", episode_count: 2 }] });
  }
  if (path === "/tv/9001/season/1") {
    return json({
      id: 1,
      season_number: 1,
      name: "Season 1",
      episodes: [
        { id: 1, season_number: 1, episode_number: 1, name: "Pilot", air_date: "2020-01-01" },
        { id: 2, season_number: 1, episode_number: 2, name: "Second", air_date: "2020-01-08" },
      ],
    });
  }
  if (path === "/search/multi") {
    const results = [
      ...(q.includes("big buck") ? [{ id: 10378, media_type: "movie", title: "Big Buck Bunny", release_date: "2008-05-30" }] : []),
      ...(q.includes("test show") ? [{ id: 9001, media_type: "tv", name: "Test Show", first_air_date: "2020-01-01" }] : []),
      ...(q.includes("night") ? [{ id: 666, media_type: "movie", title: "Night Terror", release_date: "2020-10-31" }, { id: 10378, media_type: "movie", title: "Big Buck Bunny", release_date: "2008-05-30" }] : []),
    ];
    return json({ page: 1, results, total_pages: 1, total_results: results.length });
  }
  if (path === "/movie/666") {
    return json({ id: 666, title: "Night Terror", release_date: "2020-10-31", genres: [{ id: 27, name: "Horror" }], credits: { cast: [], crew: [] }, recommendations: { page: 1, results: [], total_pages: 1, total_results: 0 },
      release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ certification: "R", type: 3 }] }] } });
  }
  if (path === "/genre/movie/list") return json({ genres: [{ id: 16, name: "Animation" }, { id: 35, name: "Comedy" }] });
  if (path === "/discover/movie") {
    const anime = url.searchParams.get("with_original_language") === "ja";
    const results = anime
      ? [{ id: 129, title: "Spirited Away", release_date: "2001-07-20", genre_ids: [16] }]
      : url.searchParams.get("with_genres") === "16" ? [{ id: 10378, title: "Big Buck Bunny", release_date: "2008-05-30", genre_ids: [16] }] : [];
    return json({ page: 1, results, total_pages: 1, total_results: results.length });
  }
  if (path === "/person/77") {
    return json({
      id: 77, name: "Sacha Goedegebure", known_for_department: "Directing", biography: "Dutch animator.", birthday: "1980-01-01", profile_path: "/sacha.jpg",
      combined_credits: {
        cast: [{ id: 10378, media_type: "movie", title: "Big Buck Bunny", character: "Voice", vote_count: 10 }],
        crew: [
          { id: 10378, media_type: "movie", title: "Big Buck Bunny", job: "Director", vote_count: 900 },
          { id: 10378, media_type: "movie", title: "Big Buck Bunny", job: "Writer", vote_count: 900 },
          { id: 9001, media_type: "tv", name: "Test Show", job: "Creator", vote_count: 50 },
          { id: 5, media_type: "movie", title: "Lighting Only", job: "Lighting", vote_count: 5000 },
        ],
      },
    });
  }
  if (path.startsWith("/trending/") || path.endsWith("/popular") || path.endsWith("/top_rated")) {
    return json({ page: 1, results: [{ id: 10378, title: "Big Buck Bunny", release_date: "2008-05-30" }], total_pages: 1, total_results: 1 });
  }
  return new Response(JSON.stringify({ status_message: "not found" }), { status: 404 });
}) as typeof fetch;

export interface TestServer {
  services: Services;
  /** The first household (made at setup). */
  household: () => Promise<import("../src/household").Household>;
  request: (path: string, init?: RequestInit & { json?: unknown; token?: string; ip?: string }) => Promise<Response>;
  dataDir: string;
}

export async function startTestServer(
  fetchImpl: typeof fetch = fakeTmdb,
  overrides: {
    ffmpeg?: null;
    /** Keys every household gets (each household has its own). */
    keys?: Partial<Record<SecretKey, string>>;
    /** Another kind of server than this process's (deploymentProfile("cloud", "workers")…). */
    profile?: import("../src/profile").DeploymentProfile;
  } = {},
): Promise<TestServer> {
  const dataDir = mkdtempSync(join(tmpdir(), "strata-test-"));
  process.env.STRATA_NO_FFMPEG_DOWNLOAD = "1"; // tests use the machine's ffmpeg, never a download
  const { keys = { tmdbApiKey: "test-key" }, ...serviceOverrides } = overrides;
  const services = await createServices({ dataDir, port: 0, host: "127.0.0.1", databaseUrl: "memory" }, { fetch: fetchImpl, ...serviceOverrides });
  // Each household gets the test keys the first time it's loaded.
  const loadHousehold = services.households.get.bind(services.households);
  services.households.get = async (id) => {
    const h = await loadHousehold(id);
    for (const [key, value] of Object.entries(keys) as [SecretKey, string][]) if (!h.settingsStore.hasSecret(key)) await h.settingsStore.setSecret(key, value);
    return h;
  };
  const app = createApp(services);
  /** `ip` simulates the client address (otherwise the request has none, i.e. not local). */
  const request = async (path: string, init: RequestInit & { json?: unknown; token?: string; ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
    let bodyInit = init.body;
    if (init.json !== undefined) {
      headers.set("Content-Type", "application/json");
      bodyInit = JSON.stringify(init.json);
    }
    const env = init.ip ? { requestIP: () => ({ address: init.ip! }) } : {};
    // A client on the server's own machine addresses it as localhost (unless a test says otherwise).
    if (init.ip && ["127.0.0.1", "::1"].includes(init.ip) && !headers.has("host")) headers.set("host", "localhost:8420");
    return app.fetch(new Request(`http://test${path}`, { ...init, headers, body: bodyInit }), env);
  };
  const household = async () => services.households.get((await services.householdIds())[0]!);
  return { services, household, request, dataDir };
}

/**
 * ffmpeg and ffprobe on PATH. Tests that make, probe or stream real media need both, and are
 * skipped (with a warning) where they aren't installed; CI installs them, so it runs them all.
 */
export const hasFfmpeg = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");
/** For `test.skipIf(noFfmpeg)`. */
export const noFfmpeg = !hasFfmpeg;
if (noFfmpeg) console.warn("ffmpeg/ffprobe not on PATH: skipping the tests that need real media. Install ffmpeg to run them.");

/**
 * Generates small real media files with ffmpeg (cached between runs). Without ffmpeg, the
 * same names hold placeholder bytes (in their own folder, so they never stand in for real
 * fixtures): enough for scanning and naming, not for anything that probes or plays them.
 */
export async function makeFixtures(): Promise<string> {
  const root = join(tmpdir(), hasFfmpeg ? "strata-fixtures-v2" : "strata-fixtures-v2-placeholders");
  mkdirSync(root, { recursive: true });
  const srt = join(root, "subs.srt");
  if (!existsSync(srt)) await Bun.write(srt, "1\n00:00:01,000 --> 00:00:04,000\nHello from Strata\n\n2\n00:00:20,000 --> 00:00:22,500\nSecond line\n");
  const files: [string, string[]][] = [
    // MKV, H.264 + AC3 + an SRT track: plays after a remux to HLS.
    ["Movies/Big Buck Bunny (2008)/Big.Buck.Bunny.2008.1080p.BluRay.x264.mkv", ["-i", srt, "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a", "ac3", "-c:s", "srt", "-metadata:s:s:0", "language=eng"]],
    // MP4, H.264 + AAC: direct play.
    ["Shows/Test Show/Season 1/Test.Show.S01E01.720p.WEB.mp4", ["-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a", "aac", "-movflags", "+faststart"]],
    // MKV with DTS: needs audio transcode.
    ["Shows/Test Show/Season 1/Test.Show.S01E02.720p.WEB.mkv", ["-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a", "dca", "-strict", "-2", "-ac", "6"]],
  ];
  for (const [rel, codec] of files) {
    const out = join(root, rel);
    if (existsSync(out)) continue;
    mkdirSync(join(out, ".."), { recursive: true });
    if (noFfmpeg) {
      await Bun.write(out, "placeholder: no ffmpeg to make real media\n");
      continue;
    }
    const proc = Bun.spawn(
      ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=30", ...codec, out],
      { stderr: "pipe" },
    );
    if ((await proc.exited) !== 0) throw new Error(`fixture ${rel}: ${await new Response(proc.stderr).text()}`);
  }
  const sidecar = join(root, "Movies/Big Buck Bunny (2008)/Big.Buck.Bunny.2008.1080p.BluRay.x264.en.forced.srt");
  if (!existsSync(sidecar)) await Bun.write(sidecar, "1\n00:00:02,000 --> 00:00:03,000\nForced sidecar\n");
  return root;
}

/** Runs first-run setup (as the server's own machine): the admin's token and their household. */
export async function setUp(server: TestServer, username = "admin", password = "test-password") {
  const res = await server.request("/api/setup/admin", { method: "POST", ip: "127.0.0.1", json: { setupCode: await newSetupCode(server.services.db), username, password } });
  const { token } = (await res.json()) as { token: string };
  return { token, household: await server.household() };
}
