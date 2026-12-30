import { sql } from "drizzle-orm";
import { SourcePicks } from "./sourcePicks";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createAuth, type Auth } from "./auth/betterAuth";
import { dataPaths, type DataPaths, type RuntimeConfig } from "./config";
import { backupDatabase, closeDatabase, openDatabase, rowsOf, type Db } from "./db";
import { organization, user } from "./db/schema";
import { ApiCache } from "./catalog/apiCache";
import { Throttle } from "./throttle";
import { announceSetupCode } from "./setupCode";
import { defaultProfile, type DeploymentProfile } from "./profile";
import { Jobs, type Wake } from "./jobs";
import { builtAt, dropRegions, keepRails, keepUserRails, railDue, railsDueIfBuiltBy } from "./catalog/rails";
import { CatalogServiceV2 } from "./catalog/serviceV2";
import type { Library } from "./library";
import { CatalogueTmdbV2 } from "./catalog/store/catalogueTmdbV2";
import { FastReader } from "./catalog/store/fastReader";
import { logger, setLogDir } from "./log";
import { SessionManager } from "./playback/sessions";
import { detectFfmpeg, type FfmpegInfo } from "./platform/ffmpeg";
import { installFfmpeg, unpackEmbeddedFfmpeg, type FfmpegSetup } from "./platform/ffmpegInstall";
import { KeepAwake } from "./platform/keepAwake";
import { ProgressStore } from "./progress";
import { Anilist } from "./catalog/anime/anilist";
import { Kitsu } from "./catalog/anime/kitsu";
import { AnimeIds, bucketAnimeIdStore, cachedAnimeIdStore, fileAnimeIdStore } from "./catalog/anime/ids";
import { SecretBox } from "./secrets";
import { serverSettingsSchema, SERVER_SECRET_KEYS, SettingsStore, type ServerSettingsStore } from "./settings";
import { SubtitleService } from "./playback/subtitles";
import { Bonjour } from "./platform/bonjour";
import { createUpdater, deployedUpdates, type SelfUpdate } from "./update";
import { API_VERSION, API_VERSIONS, VERSION } from "./version";
import { Households, type Household } from "./household";
import { runtime } from "#runtime";
import { AvatarFiles } from "./avatars";
import { globalFetch, RELAYED_HOSTS, relayedFetch, relayFromEnv } from "./net";
import { JOB_SCHEDULE, WOKEN_JOBS, nextScheduledRun } from "./cloudSchedule";
import { analyzeChanged } from "./db/statistics";
import { PostgresLeases } from "./leases";
import { FetchOnce } from "./fetchOnce";
import { ImageCopies } from "./images/copies";
import { FolderImages, type ImageStore } from "./images/store";
import { CatalogueEditor } from "./catalog/store/editor";
import { CatalogueImporter } from "./catalog/store/importer";
import { CatalogueReader } from "./catalog/store/reader";
import { CatalogueIds } from "./catalog/store/ids";
import { SkipTimes } from "./playback/skipTimes";
import { SimilarTitles } from "./catalog/store/similar";
import { AnimeSeasons } from "./catalog/store/animeSeasons";
import type { Tmdb } from "./catalog/tmdb";
import { AniSkip } from "./playback/skipSources/aniSkip";
import { TheIntroDb } from "./playback/skipSources/theIntroDb";
import { TrackingAdoption, type AdoptionLeft, type AdoptionRun } from "./adoptTracking";

const log = logger("server");
/** How long after a catalogueSimilar run that got somewhere the next starts, while more is due. */
const SIMILAR_AGAIN_MS = 60_000;
/** The anime jobs run this long after a title's queued for them: titles brought in together are one run. */
const ANIME_GATHER_MS = { animeSeasons: 2_000, animeEntries: 5_000 };
/** While more anime is queued after a run, the next starts this soon. */
const ANIME_AGAIN_MS = 2_000;
/**
 * People whose recommendation rails the buildRails job puts together in one run, at most (it
 * runs every 6 hours, within a Worker's 30 seconds of CPU); the rest go first at the next.
 */
const USER_RAILS_PER_RUN = 100;
/** A buildRails run starts no person's rails after this long: the rest wait for the next. */
const USER_RAILS_BUDGET_MS = 5 * 60_000;
const MINUTE = 60_000;

export interface Services {
  config: RuntimeConfig;
  /** What this server does (home or cloud, Bun or Workers, the demo): see profile.ts. */
  profile: DeploymentProfile;
  paths: DataPaths;
  db: Db;
  /** The server's own settings (its provider keys come from its environment). */
  settings: ServerSettingsStore;
  /** Accounts, sign-in and households (Better Auth). */
  auth: Auth;
  households: Households;
  throttle: Throttle;
  cache: ApiCache;
  /** Work done once across every server sharing the database (a title fetched, a picture copied). */
  once: FetchOnce;
  /** The server's copies of the catalogue's pictures. */
  images: ImageCopies;
  /** The profile pictures' files. */
  avatars: AvatarFiles;
  /** The catalogue tables: the backoffice's view of them, imports from TMDB and AniList, and what the apps read. */
  catalogue: { editor: CatalogueEditor; importer: CatalogueImporter; reader: CatalogueReader; ids: CatalogueIds };
  /** Tracking from before catalogue ids, still to be moved: what's left, and a run of it (the back office's Status page). */
  adoption: { left: () => Promise<AdoptionLeft>; run: (opts: { limit?: number; budgetMs?: number }, asking?: Household) => Promise<AdoptionRun> };
  progress: ProgressStore;
  sessions: SessionManager;
  subtitles: SubtitleService;
  jobs: Jobs;
  /** Starts a woken job (WOKEN_JOBS) where it runs: in process, or the Worker's WokenJobs object. */
  wake: Wake;
  /** Stable per-install id (advertised over Bonjour, returned by /api/info). */
  serverId: string;
  bonjour: Bonjour;
  updater: SelfUpdate;
  ffmpeg: () => FfmpegInfo | null;
  /** The one-time ffmpeg download, when the server had to set ffmpeg up itself. */
  ffmpegSetup: () => FfmpegSetup;
  /** Whether any account exists (setup has run). */
  hasAccounts: () => Promise<boolean>;
  /** Every household's id. */
  householdIds: () => Promise<string[]>;
  startedAt: number;
  shutdown: () => void;
}

export interface ServiceOverrides {
  fetch?: typeof fetch;
  /** Run as another kind of server (tests: cloud, or cloud on Bun, in the same process). */
  profile?: DeploymentProfile;
  ffmpeg?: FfmpegInfo | null;
  /** Where pictures are kept: the Worker's R2 bucket; on Bun, `<data dir>/images` on a home server. */
  imageStore?: ImageStore | null;
  /** How woken jobs (WOKEN_JOBS) are started: on Workers, through the WokenJobs object. In process otherwise. */
  wake?: Wake;
}

export async function createServices(config: RuntimeConfig, overrides: ServiceOverrides = {}): Promise<Services> {
  const profile = overrides.profile ?? defaultProfile();
  const paths = dataPaths(config.dataDir);
  if (profile.runtime === "bun") setLogDir(paths.logs);
  const db = await openDatabase(config.databaseUrl ?? paths.db);
  const box = SecretBox.load(profile.localState ? paths.secretKey : null);
  const settings = new SettingsStore(db, box, serverSettingsSchema, SERVER_SECRET_KEYS);
  await settings.load();
  // AniList, Torrentio and the add-ons that turn Cloudflare's addresses away are asked through the relay, when there is one.
  const relay = relayFromEnv();
  if (relay) log.info(`Asking ${RELAYED_HOSTS.join(", ")} through the relay at ${new URL(relay.url).host}`);
  const fetchImpl = relayedFetch(overrides.fetch ?? globalFetch, relay);
  const cache = new ApiCache(db);
  const leases = new PostgresLeases(db);
  const once = new FetchOnce(leases);
  const imageStore = overrides.imageStore !== undefined ? overrides.imageStore : profile.localState ? new FolderImages(join(paths.root, "images")) : null;
  const imageCopies = new ImageCopies(db, imageStore, once, fetchImpl);
  const avatars = new AvatarFiles(imageStore, profile.localState ? fetchImpl : null);
  const throttle = new Throttle(db);
  const auth = createAuth({ db, profile, secretKey: box.signingKey(), baseURL: process.env.STRATA_PUBLIC_URL || undefined, port: config.port });
  const hasAccounts = async () => (await db.select({ id: user.id }).from(user).limit(1)).length > 0;
  const householdIds = async () => (await db.select({ id: organization.id }).from(organization)).map((o) => o.id);
  if (profile.firstRunSetup && !(await hasAccounts())) await announceSetupCode(db);

  // A release binary carries its own ffmpeg: unpacked into the data folder on first start.
  if (profile.localMedia && overrides.ffmpeg === undefined) await unpackEmbeddedFfmpeg(paths.root).catch((err) => log.warn("Couldn't set up the built-in ffmpeg", err));
  let ffmpegInfo = overrides.ffmpeg !== undefined ? overrides.ffmpeg : profile.localMedia ? await detectFfmpeg(paths.root) : null;
  const ffmpeg = () => ffmpegInfo;

  const anime = {
    ids: new AnimeIds(
      profile.localState ? fileAnimeIdStore(join(paths.root, "cache")) : imageStore ? bucketAnimeIdStore(imageStore, cachedAnimeIdStore(cache)) : cachedAnimeIdStore(cache),
      fetchImpl,
      profile.runtime === "bun",
    ),
    anilist: new Anilist(cache, fetchImpl),
    kitsu: new Kitsu(cache, fetchImpl),
  };
  // Titles come from TMDB, AniList and Kitsu alike, each a source of what the catalogue shows.
  const importer = new CatalogueImporter(db, imageCopies, anime);
  const reader = new CatalogueReader(db, importer, once);
  const catalogue = { editor: new CatalogueEditor(db, imageCopies), importer, reader, ids: new CatalogueIds(db, reader, importer, anime.ids) };
  const progress = new ProgressStore(db);
  const picks = new SourcePicks(db);
  const sessions = new SessionManager(
    db,
    !profile.localMedia ? null : { transcodeDir: paths.transcode, getFfmpeg: ffmpeg, keepAwake: new KeepAwake(), maxTranscodes: () => settings.get().maxTranscodes, hwAllowed: () => settings.get().hardwareAcceleration },
  );
  const subtitles = new SubtitleService(join(paths.root, "cache", "subtitles"), ffmpeg);
  // Skip times, best source first: AniSkip's are timed on a release of the file's length,
  // so they win for the kinds they have. Another source is one more SkipSource here.
  const skipTimes = new SkipTimes(db, catalogue.ids, [new AniSkip(fetchImpl), new TheIntroDb(fetchImpl)]);
  // The catalogue grows from what people open: a title's similar titles, and theirs, are
  // queued, and the catalogueSimilar job woken to fill them when there's something to do.
  const similar = new SimilarTitles(db, importer, leases);
  // Anime seasons: grouped by the animeSeasons job, then their entries fetched from AniList
  // and Kitsu by the animeEntries job, many titles at once (animeSeasons.ts). Until they're
  // grouped they're TMDB's; grouping never waits for AniList.
  const animeSeasons = new AnimeSeasons(db, importer);
  importer.whenFilled(({ titleId, seasonIds }) => {
    // Its skip times, fetched as it's brought in or refreshed, so its first play reads them from the database.
    runtime.background(skipTimes.warm(titleId, seasonIds));
    if (!seasonIds) {
      runtime.background(
        similar
          .queueFrom(titleId)
          .then(async (queued) => {
            if (queued || (await similar.due())) wake("catalogueSimilar");
          })
          .catch((err) => log.warn("Couldn't queue similar titles", err)),
      );
    }
  });
  const households = new Households({ db, box, serverSettings: settings, cache, catalogue: catalogue.reader, ids: catalogue.ids, throttle, anime, progress, picks, sessions, ffmpeg, fetch: fetchImpl, skipTimes });
  // Scores are asked whenever a title or season is fetched, with the households' OMDb keys in turn.
  importer.scoresFrom(async () => (await Promise.all((await householdIds()).map((id) => households.get(id)))).filter((h) => h.omdb.configured).map((h) => h.omdb));

  /** Runs `fn` for every household, one after another; a failing one doesn't stop the rest. */
  const eachHousehold = async (what: string, fn: (h: Household) => Promise<unknown>) => {
    let done = 0;
    for (const id of await householdIds()) {
      try {
        await fn(await households.get(id));
        done++;
      } catch (err) {
        log.warn(`${what} failed for household ${id.slice(0, 8)}`, err);
      }
    }
    return { households: done };
  };

  // The cloud's jobs run on whichever instance a cron or a request lands on: their last
  // runs are kept in the database. Only Cron Triggers say when they run next; timers know.
  const jobs = new Jobs(
    profile.sharedJobHistory
      ? {
          history: {
            load: async () =>
              Object.fromEntries(rowsOf<{ key: string; value: string }>(await db.execute(sql`SELECT key, value FROM strata_meta WHERE key LIKE 'job:%'`)).map((r) => [r.key.slice(4), JSON.parse(r.value)])),
            save: async (name, run) => {
              await db.execute(sql`INSERT INTO strata_meta (key, value) VALUES (${`job:${name}`}, ${JSON.stringify(run)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
            },
          },
          ...(profile.scheduler === "cron" ? { nextRun: (name: string) => nextScheduledRun(name) } : {}),
          wakeAgain: profile.scheduler === "timers",
        }
      : { wakeAgain: profile.scheduler === "timers" },
  );
  // Woken jobs run in this process on Bun (none in tests: they run them themselves); on
  // Workers in the WokenJobs object, else (no such object) in what's left of the request.
  const jobsRun = profile.scheduler === "timers" && process.env.STRATA_NO_JOBS !== "1";
  const wake: Wake =
    overrides.wake ??
    (profile.scheduler === "timers" ? (job, afterMs) => (jobsRun ? jobs.wake(job, afterMs) : undefined) : (job) => runtime.background(jobs.run(job)));
  // An anime lookup the copy kept can't answer, when it's a day old: the job fetches a newer one.
  anime.ids.onStale = () => wake("refreshAnimeIds");
  // One wake a gathering: the run it starts takes everything queued before it (on Workers
  // each wake is a request to the WokenJobs object, and a page can bring in dozens).
  const animeWokenAt = { animeSeasons: 0, animeEntries: 0 };
  const wakeAnime = (job: keyof typeof animeWokenAt) => {
    const now = Date.now();
    if (now - animeWokenAt[job] < ANIME_GATHER_MS[job]) return;
    animeWokenAt[job] = now;
    wake(job, ANIME_GATHER_MS[job]);
  };
  importer.onAnimeQueued = (regroup) => wakeAnime(regroup ? "animeSeasons" : "animeEntries");
  // Local folders, the bundled database, ffmpeg and self-updates are a home server's only:
  // a scheduled job registers only where JOB_SCHEDULE says it can run.
  const register = (name: string, fn: Parameters<Jobs["register"]>[1]) => {
    const needs = JOB_SCHEDULE[name]?.needs;
    if (!needs || profile[needs]) jobs.register(name, fn);
  };
  register("scanLocal", () => eachHousehold("Scanning folders", (h) => h.scanFolders()));
  register("matchPending", () => eachHousehold("Matching", (h) => h.library.matchPending()));
  // The anime id list, fetched anew only when a lookup misses and the copy kept is a day old
  // (AnimeIds.wantNewer wakes this); titles placed with the copy before are placed again.
  register("refreshAnimeIds", async () => {
    const changes = await anime.ids.refresh();
    if (!changes) return { entries: anime.ids.size, skipped: "the copy kept is less than a day old" };
    return { entries: anime.ids.size, placedAgain: await importer.placeAnimeAgain(changes) };
  });
  // Run after a household adds something to TorBox (Household.cleanTorbox); here for the back office.
  register("cleanTorbox", () => eachHousehold("TorBox cleanup", (h) => h.cleanTorbox()));
  // Catalog answers (TMDB, Kitsu, AniList) a month unused are only taking space.
  // TODO(next release): remove, with api_cache (see JOB_SCHEDULE).
  register("pruneCatalogCache", async () => ({ removed: await cache.prune(), ...(await catalogue.reader.prune()) }));
  // Copies of the pictures titles show, and of any asked for before there was a copy.
  register("copyImages", () => imageCopies.copyWaiting());
  // Table statistics for the bundled database's planner (see JOB_SCHEDULE).
  register("analyzeDatabase", async () => {
    const started = Date.now();
    const tables = await analyzeChanged(db);
    return { tables, ms: Date.now() - started };
  });
  // Rails, put together ahead of time and kept (rails.ts), for v2's pages to read as they
  // are: the job runs every 6 hours, and puts together everyone's for each region a household
  // is in, and each person's recommendations (those who've watched, listed or rated
  // something since first). TMDB is asked with the households' keys in turn, a call each.
  let keyTurn = 0;
  register("buildRails", async () => {
    const all = await Promise.all((await householdIds()).map((id) => households.get(id)));
    const keyed = all.filter((h) => h.tmdb.configured);
    if (!keyed.length) return { waiting: "No household has a TMDB key" };
    const nextKey = () => keyed[keyTurn++ % keyed.length]!.settingsStore.getSecret("tmdbApiKey");
    const noLibrary = { availability: async () => new Map() } as unknown as Library;
    // AniList's and Kitsu's lists straight from them: the rails are where they're kept, not api_cache.
    const animeUncached = { ids: anime.ids, anilist: anime.anilist.uncached(), kitsu: anime.kitsu.uncached() };
    // A service of the job's own: no household's layout, add-ons or library, in a region.
    const serviceIn = (region: string) => {
      const settings = { ...keyed[0]!.settings(), region, pageLayouts: {} };
      const tmdb = new CatalogueTmdbV2(catalogue.reader, new FastReader(db), "", nextKey, () => "en-US", fetchImpl);
      return new CatalogServiceV2(tmdb, catalogue.ids, noLibrary, progress, () => settings, animeUncached, undefined, []);
    };
    const now = Date.now();

    const regions = [...new Set(all.map((h) => h.settings().region))];
    await dropRegions(db, regions);
    const general: Record<string, unknown> = {};
    for (const region of regions) {
      const keys = CatalogServiceV2.generalRailKeys(region);
      const at = await builtAt(db, keys);
      const want = new Set(keys.filter((k) => railDue(at.get(k), now)));
      if (!want.size) continue;
      const built = await serviceIn(region).buildGeneralRails((k) => want.has(k));
      general[region] = await keepRails(db, built);
      // The catalogue grows from the rails too: their titles start the similar-titles crawl (two steps out).
      const queued = await similar.queueFromRails(built.flatMap((r) => (r.items ?? []).map((c) => c.ref))).catch((err) => (log.warn("Couldn't queue the rails' similar titles", err), 0));
      general[`${region}:similarQueued`] = queued;
      if (queued) wake("catalogueSimilar");
    }

    // People: those who've watched, listed or rated anything; each built again once 6 hours
    // old, or once they've done something since. Longest waiting first, until the run's time is up.
    const people = await db.execute(sql`
      SELECT a.user_id, a.last_at, r.built_at FROM (
        SELECT user_id, max(at) AS last_at FROM (
          SELECT user_id, max(updated_at) AS at FROM watch_progress GROUP BY user_id
          UNION ALL SELECT user_id, max(added_at) FROM watchlist_titles GROUP BY user_id
          UNION ALL SELECT user_id, max(rated_at) FROM title_ratings GROUP BY user_id
        ) x GROUP BY user_id
      ) a
      JOIN "user" u ON u.id = a.user_id
      LEFT JOIN rails r ON r.key = 'user:' || a.user_id || ':forYou'
      WHERE r.built_at IS NULL OR r.built_at <= ${railsDueIfBuiltBy(now)} OR a.last_at > r.built_at
      ORDER BY r.built_at NULLS FIRST LIMIT ${USER_RAILS_PER_RUN}`);
    const builder = serviceIn(regions[0] ?? "US");
    const personal: Record<string, unknown> = {};
    for (const row of rowsOf<{ user_id: string }>(people)) {
      if (Date.now() - now > USER_RAILS_BUDGET_MS) break;
      try {
        personal[row.user_id] = await keepUserRails(db, row.user_id, await builder.buildUserRails(row.user_id));
      } catch (err) {
        log.warn(`Couldn't build ${row.user_id}'s rails`, err);
      }
    }
    return { general, people: Object.keys(personal).length };
  });
  // Similar titles queued as titles are opened (two steps out), a batch a run, with the
  // first household's TMDB key. Woken, not scheduled: while a run gets somewhere and more
  // is due, it asks for another a minute on; otherwise it waits to be woken again.
  register("catalogueSimilar", async (progress) => {
    for (const id of await householdIds()) {
      const h = await households.get(id);
      if (!h.tmdb.configured) continue;
      const run = await similar.run(h.tmdb, { progress });
      const progressed = run.filled + run.dropped + (run.related ?? 0) > 0;
      return progressed && (await similar.due()) ? { ...run, again: SIMILAR_AGAIN_MS } : run;
    }
    return { filled: 0, left: await similar.left(), waiting: "No household has a TMDB key" };
  });
  // Anime titles queued as they're brought in or refreshed: grouped (animeSeasons), then their
  // entries fetched (animeEntries), a batch a run, and another shortly after while more is
  // queued. The first household's TMDB key names the seasons grouped (without one, their
  // next refresh does), and brings in what an AniList entry is part of.
  const firstTmdb = async (): Promise<Tmdb | undefined> => {
    for (const id of await householdIds()) {
      const h = await households.get(id);
      if (h.tmdb.configured) return h.tmdb;
    }
    return undefined;
  };
  register("animeSeasons", async (progress) => {
    const run = await animeSeasons.group(await firstTmdb(), { progress });
    if (run.titles > run.failed) wakeAnime("animeEntries");
    return run.titles > run.failed && (await animeSeasons.due("group")) ? { ...run, again: ANIME_AGAIN_MS } : run;
  });
  register("animeEntries", async (progress) => {
    const run = await animeSeasons.fetch(await firstTmdb(), { progress });
    return run.titles > run.failed && (await animeSeasons.due("fetch")) ? { ...run, again: ANIME_AGAIN_MS } : run;
  });
  // Progress, My List, ratings, picked copies and library files from before titles were
  // named by catalogue id: moved from the back office (Status), a few titles a request,
  // each brought into the catalogue with the asking household's TMDB key, else the first
  // household's that has one (see TrackingAdoption).
  const tracking = new TrackingAdoption(db, catalogue.ids);
  const adoption: Services["adoption"] = {
    left: () => tracking.left(),
    run: async (opts, asking) => {
      if (asking?.tmdb.configured) return tracking.run(asking.tmdb, opts);
      let first = asking;
      for (const id of await householdIds()) {
        const h = await households.get(id);
        first ??= h;
        if (h.tmdb.configured) return tracking.run(h.tmdb, opts);
      }
      // No key anywhere: AniList's titles can still be placed.
      return first ? tracking.run(first.tmdb, opts) : { titles: 0, rows: 0, gone: 0 };
    },
  };
  // A home server's bundled database, copied once a day into <data-dir>/backups (the last
  // week kept). Elsewhere the database's own host backs it up (Neon keeps a history).
  register("backupDatabase", async () => {
    const file = await backupDatabase(db, paths.backups, "daily");
    return file ? { file } : { skipped: "the database isn't the bundled one" };
  });
  if (profile.localMedia) jobs.register("detectFfmpeg", async () => {
    ffmpegInfo = await detectFfmpeg(paths.root);
    return { found: !!ffmpegInfo };
  });
  // No ffmpeg on the machine: the server fetches its own (pinned, checksummed) into <data-dir>/bin.
  let ffmpegSetup: FfmpegSetup = { state: "idle" };
  if (profile.localMedia) jobs.register("installFfmpeg", async () => {
    if (ffmpegInfo) return { skipped: "ffmpeg is already available" };
    ffmpegSetup = { state: "downloading" };
    try {
      if (!(await installFfmpeg(paths.root, fetchImpl))) {
        ffmpegSetup = { state: "unsupported" };
        return { skipped: `no ffmpeg build for ${process.platform}-${process.arch}` };
      }
      ffmpegInfo = await detectFfmpeg(paths.root);
      ffmpegSetup = { state: "idle" };
      return { installed: !!ffmpegInfo };
    } catch (err) {
      ffmpegSetup = { state: "failed", error: err instanceof Error ? err.message : String(err) };
      throw err;
    }
  });
  // The cloud server plays nothing through ffmpeg (no local folders); only a home server fetches it.
  if (profile.localMedia && !ffmpegInfo && overrides.ffmpeg === undefined && process.env.STRATA_NO_FFMPEG_DOWNLOAD !== "1") void jobs.run("installFfmpeg");

  const serverId = await loadServerId(db, profile.localState ? paths.root : null);
  // Only local streams run through this server; TorBox plays don't mind an update.
  const updater: SelfUpdate = !profile.selfUpdate
    ? deployedUpdates(profile.runtime === "workers" ? "Deployed on Cloudflare: update by deploying a new version" : "A cloud server: update by deploying a new version", () => settings.get())
    : createUpdater({ dataDir: paths.root, dbPath: paths.db, backupsDir: paths.backups, db, settings, activeSessions: () => sessions.activeTranscodes(), fetch: fetchImpl });
  register("checkUpdates", () => updater.checkAndMaybeApply());
  // Started by main.ts once the HTTP server is listening; refreshed when the name/toggle changes.
  const bonjour = new Bonjour(() => {
    const s = settings.get();
    return s.bonjourEnabled && profile.bonjour ? { name: s.serverName, port: config.port, txt: { version: VERSION, api: String(API_VERSION), apis: API_VERSIONS.join(","), id: serverId } } : null;
  });
  settings.onChange(() => bonjour.refresh());

  // In-process timers on Bun; Cron Triggers run the same jobs on Workers (src/worker.ts).
  if (profile.scheduler === "timers" && process.env.STRATA_NO_JOBS !== "1") {
    for (const [name, spec] of Object.entries(JOB_SCHEDULE)) {
      if (spec.needs && !profile[spec.needs]) continue;
      const every = typeof spec.everyMs === "function" ? spec.everyMs(settings.get()) : spec.everyMs;
      jobs.schedule(name, every, spec.firstAfterMs);
    }
  }

  const shutdown = () => {
    bonjour.stop();
    jobs.stop();
    sessions.stopAll();
    void closeDatabase(db);
    log.info("Stopped");
  };
  log.info(`Running as a ${profile.mode} server`);

  return {
    config, profile, paths, db, settings, auth, households, throttle, cache, once, images: imageCopies, avatars, catalogue, adoption, progress, sessions, subtitles, jobs, wake, serverId, bonjour, updater, ffmpeg,
    ffmpegSetup: () => ffmpegSetup, hasAccounts, householdIds, startedAt: Date.now(), shutdown,
  };
}

/**
 * Stable id for this server (advertised over Bonjour, returned by /api/info), kept in the
 * database so every cloud instance shares it. A home server that had one in its data
 * folder keeps it.
 */
async function loadServerId(db: Db, dataDir: string | null): Promise<string> {
  const rows = rowsOf<{ value: string }>(await db.execute(sql`SELECT value FROM strata_meta WHERE key = 'server_id'`));
  if (rows[0]) return rows[0].value;
  const file = dataDir && join(dataDir, "server-id");
  const id = file && existsSync(file) ? readFileSync(file, "utf8").trim() : randomUUID();
  await db.execute(sql`INSERT INTO strata_meta (key, value) VALUES ('server_id', ${id}) ON CONFLICT (key) DO NOTHING`);
  return id;
}
