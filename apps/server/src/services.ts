import { lt, sql } from "drizzle-orm";
import { SourcePicks } from "./sourcePicks";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createAuth, type Auth } from "./auth/betterAuth";
import { dataPaths, type DataPaths, type RuntimeConfig } from "./config";
import { backupDatabase, closeDatabase, openDatabase, rowsOf, type Db } from "./db";
import { organization, session as authSession, user, verification } from "./db/schema";
import { ApiCache } from "./catalog/apiCache";
import { Throttle } from "./throttle";
import { announceSetupCode } from "./setupCode";
import { defaultProfile, type DeploymentProfile } from "./profile";
import { Jobs } from "./jobs";
import { logger, setLogDir } from "./log";
import { SessionManager } from "./playback/sessions";
import { detectFfmpeg, type FfmpegInfo } from "./platform/ffmpeg";
import { installFfmpeg, unpackEmbeddedFfmpeg, type FfmpegSetup } from "./platform/ffmpegInstall";
import { KeepAwake } from "./platform/keepAwake";
import { ProgressStore } from "./progress";
import { Anilist, anilistRelayFromEnv } from "./catalog/anime/anilist";
import { Kitsu } from "./catalog/anime/kitsu";
import { AnimeIds, cachedAnimeIdStore, fileAnimeIdStore } from "./catalog/anime/ids";
import { SecretBox } from "./secrets";
import { serverSettingsSchema, SERVER_SECRET_KEYS, SettingsStore, type ServerSettingsStore } from "./settings";
import { SubtitleService } from "./playback/subtitles";
import { Bonjour } from "./platform/bonjour";
import { createUpdater, deployedUpdates, type SelfUpdate } from "./update";
import { API_VERSION, VERSION } from "./version";
import { Households, type Household } from "./household";
import { runtime } from "#runtime";
import { globalFetch } from "./net";
import { JOB_SCHEDULE, nextScheduledRun } from "./cloudSchedule";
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
import { AniSkip } from "./playback/skipSources/aniSkip";
import { TheIntroDb } from "./playback/skipSources/theIntroDb";
import { TrackingAdoption, type AdoptionLeft, type AdoptionRun } from "./adoptTracking";

const log = logger("server");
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
  /** The catalogue tables: the backoffice's view of them, imports from TMDB and AniList, and what the apps read. */
  catalogue: { editor: CatalogueEditor; importer: CatalogueImporter; reader: CatalogueReader; ids: CatalogueIds };
  /** Tracking from before catalogue ids, still to be moved: what's left, and a run of it (the back office's Status page). */
  adoption: { left: () => Promise<AdoptionLeft>; run: (opts: { limit?: number; budgetMs?: number }, asking?: Household) => Promise<AdoptionRun> };
  progress: ProgressStore;
  sessions: SessionManager;
  subtitles: SubtitleService;
  jobs: Jobs;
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
}

export async function createServices(config: RuntimeConfig, overrides: ServiceOverrides = {}): Promise<Services> {
  const profile = overrides.profile ?? defaultProfile();
  const paths = dataPaths(config.dataDir);
  if (profile.runtime === "bun") setLogDir(paths.logs);
  const db = await openDatabase(config.databaseUrl ?? paths.db);
  const box = SecretBox.load(profile.localState ? paths.secretKey : null);
  const settings = new SettingsStore(db, box, serverSettingsSchema, SERVER_SECRET_KEYS);
  await settings.load();
  const fetchImpl = overrides.fetch ?? globalFetch;
  const cache = new ApiCache(db);
  const leases = new PostgresLeases(db);
  const once = new FetchOnce(leases);
  const imageStore = overrides.imageStore !== undefined ? overrides.imageStore : profile.localState ? new FolderImages(join(paths.root, "images")) : null;
  const imageCopies = new ImageCopies(db, imageStore, once, fetchImpl);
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
    ids: new AnimeIds(profile.localState ? fileAnimeIdStore(join(paths.root, "cache")) : cachedAnimeIdStore(cache), fetchImpl, profile.runtime === "bun"),
    anilist: new Anilist(cache, fetchImpl, anilistRelayFromEnv()),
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
  // The catalogue grows from what people open: a title's similar titles, and theirs, are queued for the catalogueSimilar job.
  const similar = new SimilarTitles(db, importer, leases);
  importer.whenFilled(({ titleId, seasonIds }) => {
    // Its skip times, fetched as it's brought in or refreshed, so its first play reads them from the database.
    runtime.background(skipTimes.warm(titleId, seasonIds));
    if (!seasonIds) runtime.background(similar.queueFrom(titleId).catch((err) => log.warn("Couldn't queue similar titles", err)));
  });
  const households = new Households({ db, box, serverSettings: settings, cache, catalogue: catalogue.reader, ids: catalogue.ids, throttle, anime, progress, picks, sessions, ffmpeg, fetch: fetchImpl, skipTimes });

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
        }
      : {},
  );
  // Local folders, the bundled database, ffmpeg and self-updates are a home server's only:
  // a scheduled job registers only where JOB_SCHEDULE says it can run.
  const register = (name: string, fn: Parameters<Jobs["register"]>[1]) => {
    const needs = JOB_SCHEDULE[name]?.needs;
    if (!needs || profile[needs]) jobs.register(name, fn);
  };
  register("scanLocal", () => eachHousehold("Scanning folders", (h) => h.scanFolders()));
  // Each household with a key, at most every `torboxSyncMinutes` (the job itself runs every 15).
  register("syncTorbox", () => eachHousehold("TorBox sync", (h) => h.syncTorboxIfDue()));
  register("matchPending", () => eachHousehold("Matching", (h) => h.library.matchPending()));
  register("refreshAnimeIds", async () => {
    await anime.ids.refresh();
    return { entries: anime.ids.size };
  });
  register("cleanTorbox", () => eachHousehold("TorBox cleanup", (h) => h.cleanTorbox()));
  // Catalog answers (TMDB, Kitsu, AniList) a month unused are only taking space.
  register("pruneCatalogCache", async () => ({ removed: await cache.prune(), ...(await catalogue.reader.prune()) }));
  // Copies of the pictures titles show, and of any asked for before there was a copy.
  register("copyImages", () => imageCopies.copyWaiting());
  // Similar titles queued as titles are opened (two steps out), a batch a run, with the first household's TMDB key.
  register("catalogueSimilar", async (progress) => {
    for (const id of await householdIds()) {
      const h = await households.get(id);
      if (h.tmdb.configured) return similar.run(h.tmdb, { progress });
    }
    return { filled: 0, left: await similar.left(), waiting: "No household has a TMDB key" };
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
  // Plays long over, old failed-attempt counts, and sign-ins and one-time links past their
  // expiry: a device's details (address, location) go with its sign-in, as /privacy says.
  register("pruneAuth", async () => {
    await sessions.prune();
    await throttle.prune();
    const now = new Date();
    const expired = await db.delete(authSession).where(lt(authSession.expiresAt, now)).returning({ id: authSession.id });
    await db.delete(verification).where(lt(verification.expiresAt, now));
    return { expiredSignIns: expired.length };
  });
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
    return s.bonjourEnabled && profile.bonjour ? { name: s.serverName, port: config.port, txt: { version: VERSION, api: String(API_VERSION), id: serverId } } : null;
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
    config, profile, paths, db, settings, auth, households, throttle, cache, once, images: imageCopies, catalogue, adoption, progress, sessions, subtitles, jobs, serverId, bonjour, updater, ffmpeg,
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
