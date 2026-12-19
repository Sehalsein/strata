import pkg from "../package.json" with { type: "json" };

// Defined at compile time by scripts/build.ts (`--version`, `--update-url`, `--channel`); absent in dev.
declare const STRATA_BUILD_VERSION: string | undefined;
declare const STRATA_UPDATE_URL: string | undefined;
declare const STRATA_BUILD_CHANNEL: string | undefined;

export const VERSION: string = typeof STRATA_BUILD_VERSION === "string" ? STRATA_BUILD_VERSION : pkg.version;

/** Bumped when the HTTP API changes incompatibly. Clients check it via /api/info. */
export const API_VERSION = 1;

/**
 * Every API this server speaks: 1 is `/api` (routes/catalog.ts, deprecated: it stays for
 * apps before 0.8), 2 is `/api/v2`. Apps from 0.8 look for the 2 here; `API_VERSION` stays 1
 * while v1 is served, as older apps refuse a server whose number isn't exactly theirs.
 */
export const API_VERSIONS = [1, 2];

/**
 * The update feed this binary was built for. Either a template naming the channel, e.g.
 * `https://github.com/<owner>/<repo>/releases/download/server-{channel}`, or a base like
 * `https://updates.example.com/server` (stable) / `…/server/nightly` (nightly). Empty in dev
 * builds, which therefore never self-update.
 */
const BAKED_UPDATE_URL = (typeof STRATA_UPDATE_URL === "string" ? STRATA_UPDATE_URL : "").replace(/\/+$/, "");
const NIGHTLY_SUFFIX = /\/nightly$/;
const STRATA_CHANNEL_DEFINED = typeof STRATA_BUILD_CHANNEL === "string" ? STRATA_BUILD_CHANNEL : "";

/** The channel the binary was published to; the default for the `updateChannel` setting. */
export const BUILD_CHANNEL: "stable" | "nightly" =
  STRATA_CHANNEL_DEFINED === "nightly" || STRATA_CHANNEL_DEFINED === "stable" ? STRATA_CHANNEL_DEFINED : NIGHTLY_SUFFIX.test(BAKED_UPDATE_URL) ? "nightly" : "stable";

/**
 * Feed root shared by both channels: a `{channel}` template as is, otherwise the base
 * (`<base>/manifest.json` is stable, `<base>/nightly/manifest.json` nightly).
 */
export const UPDATE_BASE_URL: string = BAKED_UPDATE_URL.includes("{channel}") ? BAKED_UPDATE_URL : BAKED_UPDATE_URL.replace(NIGHTLY_SUFFIX, "");
