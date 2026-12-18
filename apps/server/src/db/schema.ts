import { sql } from "drizzle-orm";
import { bigint, boolean, date, index, integer, jsonb, pgTable, primaryKey, real, smallint, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { TitleSource } from "../catalog/ref";
import { uuidv7 } from "./uuid7";

// Postgres: bundled (PGlite) on a home server, Neon or any Postgres in the cloud. Keep in
// lockstep with migrations.ts — the SQL there is the source of truth for the shape on
// disk; this file gives queries their types.
//
// Two kinds of tables:
// - Better Auth's (accounts, sign-in, households): `user` … `rateLimit`, as its
//   username, admin, organization, bearer and device-authorization plugins need them.
// - Strata's. A household (`organization`) owns its library, TorBox records, plays
//   and settings; progress and lists belong to each person's account; `api_cache` and
//   the server `settings` are shared by every household.
// - The catalogue's: titles, seasons, episodes and what hangs off them, filled from TMDB
//   as people ask for them, shared by every household (see the end of this file).

/** Milliseconds since 1970. Kept as bigint (int4 runs out in 1970 + 25 days). */
const ms = (name: string) => bigint(name, { mode: "number" });
const now = () => Date.now();
const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
/** A catalogue id: a UUID v7, made by the app. */
const id = () => uuid("id").primaryKey().$defaultFn(uuidv7);
/** A calendar date as TMDB gives it ("2024-03-01"). */
const day = (name: string) => date(name, { mode: "string" });

// MARK: - Better Auth

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Invitations go to it; nothing here sends mail (yet). */
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: at("created_at").notNull(),
  updatedAt: at("updated_at").notNull(),
  username: text("username").unique(),
  displayUsername: text("display_username"),
  /** "admin" runs the server (its keys and households); everyone else is "user". */
  role: text("role"),
  banned: boolean("banned"),
  banReason: text("ban_reason"),
  banExpires: at("ban_expires"),
  /** Signed in with a temporary password from an admin: a new one is needed first. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /**
   * The profile's PIN, hashed (Better Auth's password hasher): the apps ask for it before
   * switching to this profile on a shared device. Null: no PIN. Never sent to anyone.
   */
  profilePin: text("profile_pin"),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: at("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    impersonatedBy: text("impersonated_by"),
    /** The household this device is in. */
    activeOrganizationId: text("active_organization_id"),
    /** Joined without a password (home network) or a TV: can watch, never administer. */
    viewerOnly: boolean("viewer_only").default(false),
    /** Where the device was last seen ("Home network", or a city from Cloudflare). */
    location: text("location"),
    /** The device's own name and model, as the Strata apps send them. */
    deviceName: text("device_name"),
    deviceModel: text("device_model"),
  },
  (t) => [index("session_user_id").on(t.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: at("access_token_expires_at"),
    refreshTokenExpiresAt: at("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [index("account_user").on(t.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: at("expires_at").notNull(),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [index("verification_identifier").on(t.identifier)],
);

/** A household. */
export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  createdAt: at("created_at").notNull(),
  metadata: text("metadata"),
});

/**
 * A person in a household: "owner", "admin" (runs it) or "member" (watches). Each person
 * signs in with their own account — that's their profile: their progress and lists
 * follow the account, and a device keeps several sign-ins to switch between.
 */
export const member = pgTable(
  "member",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    createdAt: at("created_at").notNull(),
    /** "none" | "teen" | "kids" | "little" (see catalog/contentRating.ts), set by the household's admins. */
    contentLimit: text("content_limit").notNull().default("none"),
    /** Shown as a kids' account in the apps. */
    isKids: boolean("is_kids").notNull().default(false),
  },
  (t) => [index("member_organization").on(t.organizationId), index("member_user").on(t.userId)],
);

/**
 * Invitations to a household (Better Auth's). Nothing here sends mail: the dashboard
 * shows the link to pass on. Signing up needs a pending invitation for that email.
 */
export const invitation = pgTable(
  "invitation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    status: text("status").notNull(),
    expiresAt: at("expires_at").notNull(),
    createdAt: at("created_at").notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("invitation_organization").on(t.organizationId), index("invitation_email").on(t.email)],
);

/** TV sign-in (RFC 8628 device authorization). */
export const deviceCode = pgTable("device_code", {
  id: text("id").primaryKey(),
  deviceCode: text("device_code").notNull().unique(),
  userCode: text("user_code").notNull().unique(),
  userId: text("user_id"),
  expiresAt: at("expires_at").notNull(),
  status: text("status").notNull(),
  lastPolledAt: at("last_polled_at"),
  pollingInterval: integer("polling_interval"),
  clientId: text("client_id"),
  scope: text("scope"),
});

/** Passkeys (WebAuthn), when the server has a public HTTPS address. */
export const passkey = pgTable(
  "passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: at("created_at"),
    aaguid: text("aaguid"),
  },
  (t) => [index("passkey_user_id").on(t.userId), index("passkey_credential_id").on(t.credentialID)],
);

export const rateLimit = pgTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: ms("last_request").notNull(),
});

// MARK: - Strata: the server

/** Server-wide settings (and the TMDB/OMDb keys, sealed). Households have their own. */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** Answers from outside services (TMDB, OMDb, AniList, Kitsu…), shared by every household. */
export const apiCache = pgTable("api_cache", {
  key: text("key").primaryKey(),
  json: text("json").notNull(),
  fetchedAt: ms("fetched_at").notNull(),
});

/** Failed setup codes and password-less starts per key (Better Auth limits sign-in itself). */
export const authAttempts = pgTable("auth_attempts", {
  key: text("key").primaryKey(),
  failures: integer("failures").notNull(),
  windowStart: ms("window_start").notNull(),
  lockedUntil: ms("locked_until"),
});

// MARK: - Strata: a household's

/** Household settings (and its TorBox key, sealed). */
export const householdSettings = pgTable(
  "household_settings",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.key] })],
);

/** Where a file plays from: this server's disk, TorBox, or an add-on's link. */
export type FileProvider = "local" | "torbox" | "link";
export type MatchStatus = "pending" | "matched" | "unmatched" | "manual" | "ignored";

export const files = pgTable(
  "files",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    provider: text("provider").$type<FileProvider>().notNull(),
    /** Local: absolute path. TorBox: "<kind>:<itemId>:<fileId>". */
    ref: text("ref").notNull(),
    name: text("name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    mtime: ms("mtime"),
    parsedJson: text("parsed_json"),
    probeJson: text("probe_json"),
    mediaType: text("media_type").$type<"movie" | "episode">(),
    /** The catalogue's title it's matched to. */
    titleId: uuid("title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
    /** The episode, numbered as the catalogue numbers the show. */
    season: integer("season"),
    episode: integer("episode"),
    /** A match from before catalogue ids, waiting to be moved from the back office (TrackingAdoption): the title's TMDB or AniList id and that site's numbering. */
    legacySource: text("legacy_source").$type<TitleSource>(),
    legacyTitleId: integer("legacy_title_id"),
    legacySeason: integer("legacy_season"),
    legacyEpisode: integer("legacy_episode"),
    matchStatus: text("match_status").$type<MatchStatus>().notNull().default("pending"),
    /** Torrent info-hash (lowercase) for TorBox torrent files. */
    sourceHash: text("source_hash"),
    missing: boolean("missing").notNull().default(false),
    addedAt: ms("added_at").notNull().$defaultFn(now),
    updatedAt: ms("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("files_provider_ref").on(t.organizationId, t.provider, t.ref),
    index("files_title").on(t.organizationId, t.mediaType, t.titleId, t.season, t.episode),
    index("files_waiting").on(t.legacyTitleId).where(sql`legacy_title_id IS NOT NULL`),
    index("files_source_hash").on(t.organizationId, t.sourceHash),
  ],
);

/** TorBox torrents Strata added itself (discovery); only these are ever cleaned up. */
export const torboxAdded = pgTable(
  "torbox_added",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    torrentId: bigint("torrent_id", { mode: "number" }).notNull(),
    hash: text("hash").notNull(),
    name: text("name"),
    addedAt: ms("added_at").notNull().$defaultFn(now),
    lastPlayedAt: ms("last_played_at"),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.torrentId] })],
);

/** From before catalogue ids: rows waiting to be moved from the back office (migration 15, TrackingAdoption). */
export const legacyProgress = pgTable(
  "progress",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    mediaType: text("media_type").$type<"movie" | "episode">().notNull(),
    source: text("source").$type<TitleSource>().notNull().default("tmdb"),
    /** Movie id, or the show id for episodes, at `source`. */
    titleId: integer("title_id").notNull(),
    season: integer("season").notNull().default(0),
    episode: integer("episode").notNull().default(0),
    positionMs: integer("position_ms").notNull(),
    durationMs: integer("duration_ms").notNull(),
    completed: boolean("completed").notNull().default(false),
    updatedAt: ms("updated_at").notNull().$defaultFn(now),
    /** The catalogue's title (an AniList season's: the TMDB show it's a season of). Null until it's in the catalogue. */
    catalogueTitleId: uuid("catalogue_title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
    /** The catalogue's episode, for an episode: the show's own numbering, whatever `source` numbers it as. */
    catalogueEpisodeId: uuid("catalogue_episode_id").references((): AnyPgColumn => episodes.id, { onDelete: "set null" }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.source, t.mediaType, t.titleId, t.season, t.episode] }),
    index("progress_catalogue_title").on(t.catalogueTitleId),
    index("progress_catalogue_episode").on(t.catalogueEpisodeId),
  ],
);

/**
 * The copy a person last played of a movie or episode, in a household (file ids belong to a
 * household's library), so Play goes back to it on every device. Its traits let the rest of
 * a show pick the episode's copy most like it.
 */
/** From before catalogue ids: rows waiting to be moved from the back office (migration 15, TrackingAdoption). */
export const legacySourcePicks = pgTable(
  "source_picks",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mediaType: text("media_type").$type<"movie" | "episode">().notNull(),
    source: text("source").$type<TitleSource>().notNull().default("tmdb"),
    /** Movie id, or the show id for episodes, at `source`. */
    titleId: integer("title_id").notNull(),
    season: integer("season").notNull().default(0),
    episode: integer("episode").notNull().default(0),
    /** A library candidate id ("file:12"). */
    candidateId: text("candidate_id").notNull(),
    resolution: integer("resolution"),
    /** Release type: remux, bluray, web… */
    releaseSource: text("release_source"),
    hdr: text("hdr"),
    videoCodec: text("video_codec"),
    updatedAt: ms("updated_at").notNull().$defaultFn(now),
    catalogueTitleId: uuid("catalogue_title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
    catalogueEpisodeId: uuid("catalogue_episode_id").references((): AnyPgColumn => episodes.id, { onDelete: "set null" }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.organizationId, t.source, t.mediaType, t.titleId, t.season, t.episode] }),
    index("source_picks_catalogue_title").on(t.catalogueTitleId),
    index("source_picks_catalogue_episode").on(t.catalogueEpisodeId),
    index("source_picks_show").on(t.userId, t.organizationId, t.source, t.mediaType, t.titleId, t.updatedAt),
  ],
);

/** Titles taken off Continue Watching / Next Up; they come back when watched again. */
/** From before catalogue ids: rows waiting to be moved from the back office (migration 15, TrackingAdoption). */
export const legacyContinueHidden = pgTable(
  "continue_hidden",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: text("type").$type<"movie" | "show">().notNull(),
    source: text("source").$type<TitleSource>().notNull().default("tmdb"),
    titleId: integer("title_id").notNull(),
    hiddenAt: ms("hidden_at").notNull().$defaultFn(now),
    catalogueTitleId: uuid("catalogue_title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.source, t.type, t.titleId] }), index("continue_hidden_catalogue_title").on(t.catalogueTitleId)],
);

/** From before catalogue ids: rows waiting to be moved from the back office (migration 15, TrackingAdoption). */
export const legacyWatchlist = pgTable(
  "watchlist",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: text("type").$type<"movie" | "show">().notNull(),
    source: text("source").$type<TitleSource>().notNull().default("tmdb"),
    titleId: integer("title_id").notNull(),
    addedAt: ms("added_at").notNull().$defaultFn(now),
    catalogueTitleId: uuid("catalogue_title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.source, t.type, t.titleId] }), index("watchlist_catalogue_title").on(t.catalogueTitleId)],
);

export type Rating = "down" | "up" | "love";

/** What someone thought of a title: thumbs down, up, or love. "For you" leans on it. */
/** From before catalogue ids: rows waiting to be moved from the back office (migration 15, TrackingAdoption). */
export const legacyRatings = pgTable(
  "ratings",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    source: text("source").$type<TitleSource>().notNull().default("tmdb"),
    type: text("type").$type<"movie" | "show">().notNull(),
    titleId: integer("title_id").notNull(),
    rating: text("rating").$type<Rating>().notNull(),
    ratedAt: ms("rated_at").notNull().$defaultFn(now),
    catalogueTitleId: uuid("catalogue_title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.source, t.type, t.titleId] }), index("ratings_catalogue_title").on(t.catalogueTitleId)],
);

/** Titles someone asked to be reminded of when they come out (the calendar notifies them). */
/** From before catalogue ids: rows waiting to be moved from the back office (migration 15, TrackingAdoption). */
export const legacyReminders = pgTable(
  "reminders",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    source: text("source").$type<TitleSource>().notNull().default("tmdb"),
    type: text("type").$type<"movie" | "show">().notNull(),
    titleId: integer("title_id").notNull(),
    createdAt: ms("created_at").notNull().$defaultFn(now),
    catalogueTitleId: uuid("catalogue_title_id").references((): AnyPgColumn => titles.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.source, t.type, t.titleId] }), index("reminders_catalogue_title").on(t.catalogueTitleId)],
);

/**
 * Plays of TorBox files: the server only handed the app a link, so any server sharing
 * the database can refresh it, record progress against it or end it. (Local files,
 * streamed by this server's ffmpeg, keep their sessions in memory.)
 */
export const playSessions = pgTable(
  "play_sessions",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fileId: integer("file_id").notNull(),
    /** { source, mediaType, titleId, season?, episode? }; older rows: { mediaType, tmdbId, … } (TMDB). */
    targetJson: text("target_json").notNull(),
    /** The playback plan (mode, audio, reasons…). */
    planJson: text("plan_json").notNull(),
    /** The TorBox link handed out. */
    input: text("input").notNull(),
    createdAt: ms("created_at").notNull(),
    lastAccessAt: ms("last_access_at").notNull(),
  },
  (t) => [index("play_sessions_organization").on(t.organizationId)],
);

/**
 * Plays that failed, or only started after the app switched copies or file servers, as
 * the apps report them: for the household's admins to see what went wrong. Pruned to
 * the last few hundred per household.
 */
export const playReports = pgTable(
  "play_reports",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    mediaType: text("media_type").$type<"movie" | "episode">().notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references((): AnyPgColumn => titles.id, { onDelete: "cascade" }),
    season: integer("season"),
    episode: integer("episode"),
    /** "failed" (nothing played) or "recovered" (it played after problems). */
    outcome: text("outcome").$type<"failed" | "recovered">().notNull(),
    /** What the app showed, or would have. */
    message: text("message").notNull(),
    /** PlayAttempt[]: each copy tried and what went wrong with it. */
    attemptsJson: text("attempts_json").notNull(),
    deviceName: text("device_name"),
    deviceModel: text("device_model"),
    appVersion: text("app_version"),
    location: text("location"),
    createdAt: ms("created_at").notNull(),
  },
  (t) => [index("play_reports_recent").on(t.organizationId, t.createdAt)],
);

// MARK: - Catalogue

// What Strata knows of films and shows, kept in the server's own database and filled from
// TMDB (or AniList) as people ask for them: a title fetched once is there for every
// household after. The backoffice adds titles neither has and corrects the rest. Nothing
// is kept as JSON: every list in an answer is a table of its own. Other sites' ids for a
// title are links to it (`titleLinks`), so a show AniList lists season by season is still
// one show here.

export type TitleKind = "movie" | "show";
/**
 * Where a title's details mainly come from: the first of TMDB, AniList and Kitsu it has
 * any from, or nowhere (`manual`: made and kept up in the backoffice). It takes them from
 * every site it's linked to (`titleSources`).
 */
export type TitleDataSource = "tmdb" | "anilist" | "kitsu" | "manual";
/** Where one source of a title's details is from. `manual` is the backoffice's, and wins. */
export type SourceProvider = "manual" | "tmdb" | "anilist" | "kitsu";

/** A film series: "The Lord of the Rings Collection". Its ids elsewhere are links (`titleLinks`). */
export const collections = pgTable("collections", {
  id: id(),
  name: text("name").notNull(),
  posterPath: text("poster_path"),
  backdropPath: text("backdrop_path"),
});

/**
 * A film or a show. Text is in en-US, other languages in `titleTranslations`. A title
 * first comes in a list or a search with a few fields (`stub`), and gets the rest when
 * someone opens it (`full`).
 */
export const titles = pgTable(
  "titles",
  {
    id: id(),
    kind: text("kind").$type<TitleKind>().notNull(),
    dataSource: text("data_source").$type<TitleDataSource>().notNull(),
    isAnime: boolean("is_anime").notNull().default(false),
    /** How its seasons are grouped (a show from TMDB): null by the anime id list's release seasons, else "tmdb" or "manual" (see numbering.ts). */
    seasonLayout: text("season_layout").$type<"tmdb" | "manual">(),
    title: text("title").notNull(),
    originalTitle: text("original_title").notNull(),
    originalLanguage: text("original_language"),
    /** ISO 639-1 codes ("en", "ja") spoken in it, and ISO 3166-1 codes ("US") of where it's from. */
    spokenLanguages: text("spoken_languages").array(),
    countries: text("countries").array(),
    overview: text("overview"),
    tagline: text("tagline"),
    /** A film's release, a show's first air date. */
    releaseDate: day("release_date"),
    lastAirDate: day("last_air_date"),
    /** TMDB's: Released, Returning Series, Ended… */
    status: text("status"),
    runtimeMin: integer("runtime_min"),
    posterPath: text("poster_path"),
    backdropPath: text("backdrop_path"),
    popularity: real("popularity"),
    voteAverage: real("vote_average"),
    voteCount: integer("vote_count"),
    adult: boolean("adult").notNull().default(false),
    collectionId: uuid("collection_id").references(() => collections.id, { onDelete: "set null" }),
    lastEpisodeId: uuid("last_episode_id").references((): AnyPgColumn => episodes.id, { onDelete: "set null" }),
    nextEpisodeId: uuid("next_episode_id").references((): AnyPgColumn => episodes.id, { onDelete: "set null" }),
    detailLevel: text("detail_level").$type<"stub" | "full">().notNull().default("stub"),
    /** When the full details were last fetched; null for a stub. */
    detailsAt: ms("details_at"),
    /** When they're old enough to fetch again (sooner for a show still airing). */
    refreshAfter: ms("refresh_after"),
    /** When someone last changed it in the backoffice. */
    editedAt: ms("edited_at"),
    updatedAt: ms("updated_at").notNull().$defaultFn(now),
  },
  (t) => [index("titles_due").on(t.refreshAfter)],
);

/**
 * A title's details as one source has them: TMDB's, AniList's, Kitsu's, or what someone
 * set in the backoffice (`manual`, only the fields they set). `titles` holds them merged:
 * each field from the first source that has it (see store/sources.ts).
 */
export const titleSources = pgTable(
  "title_sources",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    provider: text("provider").$type<SourceProvider>().notNull(),
    /** The id there ("1399"); empty for `manual`. */
    externalId: text("external_id").notNull().default(""),
    title: text("title"),
    originalTitle: text("original_title"),
    originalLanguage: text("original_language"),
    spokenLanguages: text("spoken_languages").array(),
    countries: text("countries").array(),
    overview: text("overview"),
    tagline: text("tagline"),
    releaseDate: day("release_date"),
    lastAirDate: day("last_air_date"),
    status: text("status"),
    runtimeMin: integer("runtime_min"),
    posterPath: text("poster_path"),
    backdropPath: text("backdrop_path"),
    popularity: real("popularity"),
    voteAverage: real("vote_average"),
    voteCount: integer("vote_count"),
    adult: boolean("adult"),
    isAnime: boolean("is_anime"),
    fetchedAt: ms("fetched_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.provider] })],
);

/** A show's seasons; 0 holds the specials. */
export const seasons = pgTable(
  "seasons",
  {
    id: id(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    seasonNumber: integer("season_number").notNull(),
    name: text("name"),
    overview: text("overview"),
    airDate: day("air_date"),
    episodeCount: integer("episode_count"),
    posterPath: text("poster_path"),
    /** When its episodes were last fetched; null if they haven't been yet. */
    detailsAt: ms("details_at"),
    refreshAfter: ms("refresh_after"),
  },
  (t) => [unique().on(t.titleId, t.seasonNumber)],
);

/**
 * A show's episodes. A refresh updates them by `tmdbId`, so an episode TMDB moves to
 * another season or number keeps its id, and whatever points at it.
 */
export const episodes = pgTable(
  "episodes",
  {
    id: id(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    seasonId: uuid("season_id")
      .notNull()
      .references(() => seasons.id, { onDelete: "cascade" }),
    episodeNumber: integer("episode_number").notNull(),
    /** For shows released numbered straight through (much anime). */
    absoluteNumber: integer("absolute_number"),
    name: text("name"),
    overview: text("overview"),
    airDate: day("air_date"),
    runtimeMin: integer("runtime_min"),
    stillPath: text("still_path"),
    voteAverage: real("vote_average"),
  },
  (t) => [unique().on(t.seasonId, t.episodeNumber), index("episodes_title").on(t.titleId), index("episodes_air_date").on(t.airDate)],
);

/**
 * A season as one source has it. A season can have several from one site: AniList lists
 * each cour of a long season as an entry of its own (`externalId`, empty for TMDB's and
 * the backoffice's).
 */
export const seasonSources = pgTable(
  "season_sources",
  {
    seasonId: uuid("season_id")
      .notNull()
      .references(() => seasons.id, { onDelete: "cascade" }),
    provider: text("provider").$type<SourceProvider>().notNull(),
    externalId: text("external_id").notNull().default(""),
    name: text("name"),
    overview: text("overview"),
    airDate: day("air_date"),
    /** Episodes in that source's entry (from the link's offset on, for AniList's and Kitsu's). */
    episodeCount: integer("episode_count"),
    posterPath: text("poster_path"),
    fetchedAt: ms("fetched_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.seasonId, t.provider, t.externalId] })],
);

/** An episode as one source has it (`externalId`: TMDB's episode id, or the AniList or Kitsu entry it's from). */
export const episodeSources = pgTable(
  "episode_sources",
  {
    episodeId: uuid("episode_id")
      .notNull()
      .references(() => episodes.id, { onDelete: "cascade" }),
    provider: text("provider").$type<SourceProvider>().notNull(),
    externalId: text("external_id").notNull().default(""),
    name: text("name"),
    overview: text("overview"),
    airDate: day("air_date"),
    runtimeMin: integer("runtime_min"),
    stillPath: text("still_path"),
    voteAverage: real("vote_average"),
    /** When it airs, to the minute (AniList's schedule); `airDate` is its day. */
    airsAt: ms("airs_at"),
    fetchedAt: ms("fetched_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.episodeId, t.provider] })],
);

/**
 * Where everything in the catalogue is on other sites: one row an id there (`source`, as
 * tmdb_show, imdb, anilist, tmdb_person; `sourceId`, as "1399"), and what it is here.
 * No other table holds another site's id.
 *
 * What it links is one of a title, a person, a genre or a collection. A title's link can
 * name a place in it: a site that lists one season as a title of its own (AniList, Kitsu,
 * MAL, add-on catalogs) points at that season, its episode 1 being our episode
 * `episodeOffset + 1`; so does each stretch of a TMDB show's seasons (tmdb_season,
 * "show:season" or "show:season:first episode"): where TMDB's episodes are here, whatever
 * the grouping. An episode's (tmdb_episode) names the episode. The ones details are
 * fetched from note when they were last fetched, and when they're due again.
 */
export const titleLinks = pgTable(
  "title_links",
  {
    id: id(),
    source: text("source").notNull(),
    sourceId: text("source_id").notNull(),
    titleId: uuid("title_id").references(() => titles.id, { onDelete: "cascade" }),
    seasonId: uuid("season_id").references(() => seasons.id, { onDelete: "cascade" }),
    episodeId: uuid("episode_id").references(() => episodes.id, { onDelete: "cascade" }),
    personId: uuid("person_id").references(() => people.id, { onDelete: "cascade" }),
    genreId: uuid("genre_id").references(() => genres.id, { onDelete: "cascade" }),
    collectionId: uuid("collection_id").references(() => collections.id, { onDelete: "cascade" }),
    episodeOffset: integer("episode_offset").notNull().default(0),
    fetchedAt: ms("fetched_at"),
    refreshAfter: ms("refresh_after"),
  },
  (t) => [
    unique("title_links_source").on(t.source, t.sourceId),
    index("title_links_title").on(t.titleId),
    index("title_links_due").on(t.refreshAfter),
    index("title_links_episode").on(t.episodeId),
    index("title_links_person").on(t.personId),
    index("title_links_genre").on(t.genreId),
    index("title_links_collection").on(t.collectionId),
  ],
);

/**
 * What a site that times intros, recaps, credits and previews (`source`: a SkipSource's
 * name, as aniskip or introdb) said of a film or an episode (`targetId`: the episode, else
 * the film), for files of one length to the minute: sites time each release, and an
 * extended cut's credits aren't the theatrical one's. `cutMs` is the release it answered
 * for, when it says. Asked when one is first played (SkipTimes); found times are kept until
 * the title is refreshed (`refreshAfter` is then cleared), a month at most, "none yet" a
 * day, a failure ten minutes. `fetchedAt` null: never answered.
 */
export const skipLookups = pgTable(
  "skip_lookups",
  {
    id: id(),
    source: text("source").notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    episodeId: uuid("episode_id").references(() => episodes.id, { onDelete: "cascade" }),
    targetId: uuid("target_id")
      .notNull()
      .generatedAlwaysAs(sql`COALESCE(episode_id, title_id)`),
    lengthMin: integer("length_min").notNull(),
    cutMs: integer("cut_ms"),
    fetchedAt: ms("fetched_at"),
    refreshAfter: ms("refresh_after").notNull(),
  },
  (t) => [unique("skip_lookups_target").on(t.source, t.targetId, t.lengthMin), index("skip_lookups_title").on(t.titleId)],
);

/**
 * The similar-titles job's queue (catalog/store/similar.ts): stubs to fill. `level` is how
 * many steps of "similar to" a title someone opened it is: 1 for that title's similar
 * titles, 2 for theirs, and no further. A failed fill waits `next_try_at`.
 */
export const catalogueSimilarQueue = pgTable(
  "catalogue_similar_queue",
  {
    titleId: uuid("title_id")
      .primaryKey()
      .references(() => titles.id, { onDelete: "cascade" }),
    level: smallint("level").notNull(),
    queuedAt: ms("queued_at").notNull(),
    attempts: smallint("attempts").notNull().default(0),
    nextTryAt: ms("next_try_at").notNull().default(0),
  },
  (t) => [index("catalogue_similar_queue_next").on(t.nextTryAt, t.level, t.queuedAt)],
);

/**
 * The anime jobs' queue (catalog/store/animeSeasons.ts): TMDB titles whose anime entries
 * have something to do, queued as they're brought in or refreshed. `regroup`: its seasons
 * are to be grouped first (animeSeasons, which asks AniList nothing); then its AniList and
 * Kitsu entries are fetched (animeEntries), many titles' at once (AniList's in one request
 * for them all). `queued_at` is the latest ask: a title asked for again while a run has it
 * is done again. A failed one waits `next_try_at`.
 */
export const catalogueAnimeQueue = pgTable(
  "catalogue_anime_queue",
  {
    titleId: uuid("title_id")
      .primaryKey()
      .references(() => titles.id, { onDelete: "cascade" }),
    queuedAt: ms("queued_at").notNull(),
    attempts: smallint("attempts").notNull().default(0),
    nextTryAt: ms("next_try_at").notNull().default(0),
    regroup: boolean("regroup").notNull().default(false),
  },
  (t) => [index("catalogue_anime_queue_next").on(t.nextTryAt, t.queuedAt)],
);

/** A lookup's segments, as the site gave them: no start is the file's start, no end its end. */
export const skipSegments = pgTable(
  "skip_segments",
  {
    lookupId: uuid("lookup_id")
      .notNull()
      .references(() => skipLookups.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"intro" | "recap" | "credits" | "preview">().notNull(),
    /** Its place among the lookup's segments of this kind (an episode may have two recaps). */
    position: smallint("position").notNull(),
    startMs: integer("start_ms"),
    endMs: integer("end_ms"),
    /** The length of the release it was timed on, where the source says so per segment (AniSkip). */
    cutMs: integer("cut_ms"),
    confidence: real("confidence"),
    submissions: integer("submissions"),
  },
  (t) => [primaryKey({ columns: [t.lookupId, t.kind, t.position] })],
);

/**
 * A season's name and overview in a language other than en-US, fetched when a household in
 * that language opens its show (`fetchedAt`), and its episodes' when it opens the season
 * (`episodesAt`; their names are in `episodeTranslations`).
 */
export const seasonTranslations = pgTable(
  "season_translations",
  {
    seasonId: uuid("season_id")
      .notNull()
      .references(() => seasons.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    name: text("name"),
    overview: text("overview"),
    fetchedAt: ms("fetched_at").notNull(),
    episodesAt: ms("episodes_at"),
  },
  (t) => [primaryKey({ columns: [t.seasonId, t.language] })],
);

export const episodeTranslations = pgTable(
  "episode_translations",
  {
    episodeId: uuid("episode_id")
      .notNull()
      .references(() => episodes.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    name: text("name"),
    overview: text("overview"),
  },
  (t) => [primaryKey({ columns: [t.episodeId, t.language] })],
);

/** A title's name, overview and tagline in languages other than en-US ("fr-FR"). */
export const titleTranslations = pgTable(
  "title_translations",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    title: text("title"),
    overview: text("overview"),
    tagline: text("tagline"),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.language] })],
);

/**
 * Genres, one row each, saying whether it's listed for films, shows or both. `slug` is the
 * name in lower case with dashes ("science-fiction"), so AniList's "Action" and TMDB's
 * are one genre.
 */
export const genres = pgTable("genres", {
  id: id(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  movie: boolean("movie").notNull().default(false),
  show: boolean("show").notNull().default(false),
  /** On a source's list of film genres, and of show genres: what the genre pages offer. */
  movieList: boolean("movie_list").notNull().default(false),
  showList: boolean("show_list").notNull().default(false),
});

export const genreTranslations = pgTable(
  "genre_translations",
  {
    genreId: uuid("genre_id")
      .notNull()
      .references(() => genres.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    name: text("name").notNull(),
  },
  (t) => [primaryKey({ columns: [t.genreId, t.language] })],
);

export const titleGenres = pgTable(
  "title_genres",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    genreId: uuid("genre_id")
      .notNull()
      .references(() => genres.id, { onDelete: "cascade" }),
    /** Whose genre it is: a title shows the first source's that has any (see store/sources.ts). */
    provider: text("provider").$type<SourceProvider>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.genreId, t.provider] }), index("title_genres_genre").on(t.genreId)],
);

/**
 * Age ratings by country ("US", "PG-13"): for films the theatrical one. A season can have
 * its own (each anime season AniList lists is rated): one rating per title and country,
 * and one per season and country.
 */
export const certifications = pgTable(
  "certifications",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    seasonId: uuid("season_id").references(() => seasons.id, { onDelete: "cascade" }),
    country: text("country").notNull(),
    rating: text("rating").notNull(),
  },
  (t) => [
    uniqueIndex("certifications_title").on(t.titleId, t.country).where(sql`season_id IS NULL`),
    uniqueIndex("certifications_season").on(t.seasonId, t.country).where(sql`season_id IS NOT NULL`),
  ],
);

/** Cast and crew. Known from a credit at first; the rest when someone opens them. */
export const people = pgTable("people", {
  id: id(),
  name: text("name").notNull(),
  biography: text("biography"),
  birthday: day("birthday"),
  deathday: day("deathday"),
  placeOfBirth: text("place_of_birth"),
  profilePath: text("profile_path"),
  knownForDepartment: text("known_for_department"),
  popularity: real("popularity"),
  /** Null: known only from a credit. */
  detailsAt: ms("details_at"),
  refreshAfter: ms("refresh_after"),
});

/**
 * A person's biography in languages other than en-US (TMDB's translations of it). Once a
 * household in that language has opened their page, `fetchedAt` says when: their credits'
 * names in it are kept then, as stubs' translations.
 */
export const personTranslations = pgTable(
  "person_translations",
  {
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    biography: text("biography"),
    fetchedAt: ms("fetched_at"),
  },
  (t) => [primaryKey({ columns: [t.personId, t.language] })],
);

/**
 * Everything a person is credited in, as their page lists it (TMDB's order): the titles are
 * the catalogue's, stubs until someone opens one. `credits` is the other way round: a
 * title's cast and crew, as its page lists them.
 */
export const personCredits = pgTable(
  "person_credits",
  {
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    role: text("role").$type<"cast" | "crew">().notNull(),
    ord: integer("ord").notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    character: text("character"),
    job: text("job"),
  },
  (t) => [primaryKey({ columns: [t.personId, t.role, t.ord] }), index("person_credits_title").on(t.titleId)],
);

/** Who's in a title and who made it, in billing order. */
export const credits = pgTable(
  "credits",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    role: text("role").$type<"cast" | "crew">().notNull(),
    ord: integer("ord").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    character: text("character"),
    /** Director, Creator, Writer… */
    job: text("job"),
    department: text("department"),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.role, t.ord] }), index("credits_person").on(t.personId)],
);

/** Trailers, teasers and clips. */
export const videos = pgTable(
  "videos",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    /** YouTube, Vimeo… */
    site: text("site").notNull(),
    key: text("key").notNull(),
    /** Trailer, Teaser, Clip… */
    type: text("type").notNull(),
    name: text("name"),
    official: boolean("official"),
    publishedAt: ms("published_at"),
    /** TMDB's order. */
    ord: integer("ord").notNull().default(0),
    /** Whose list it's on: each source's refresh replaces its own. */
    provider: text("provider").$type<SourceProvider>().notNull().default("tmdb"),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.site, t.key] })],
);

/**
 * A film's releases per country, as TMDB lists them: type 1 premiere, 2 limited, 3 in
 * cinemas, 4 digital, 5 physical, 6 TV. What's coming out when, and its rating there.
 */
export const titleReleases = pgTable(
  "title_releases",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    country: text("country").notNull(),
    type: smallint("type").notNull(),
    releaseDate: day("release_date"),
    certification: text("certification"),
    note: text("note"),
  },
  (t) => [index("title_releases_title").on(t.titleId)],
);

export type ImageKind = "poster" | "backdrop" | "logo" | "still" | "banner" | "profile";
/** Where a picture comes from: TMDB (`sourceRef` its file path), a URL (AniList's), or a backoffice upload. */
export type ImageSource = "tmdb" | "anilist" | "url" | "upload";

/**
 * Every picture of a title (or of one of its seasons or episodes), or of a person: all
 * TMDB has, in every language, AniList's, and those uploaded in the backoffice. What it is
 * and how it's shaped is kept, so each place the apps show one gets one that fits (see
 * catalog/store/artwork.ts). The files themselves are in `imageFiles`.
 */
export const images = pgTable(
  "images",
  {
    id: id(),
    titleId: uuid("title_id").references(() => titles.id, { onDelete: "cascade" }),
    seasonId: uuid("season_id").references(() => seasons.id, { onDelete: "cascade" }),
    episodeId: uuid("episode_id").references(() => episodes.id, { onDelete: "cascade" }),
    personId: uuid("person_id").references(() => people.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ImageKind>().notNull(),
    source: text("source").$type<ImageSource>().notNull(),
    sourceRef: text("source_ref").notNull(),
    /** Of the full-size picture; null until known (TMDB doesn't give stills' sizes). */
    width: integer("width"),
    height: integer("height"),
    /** The language of the words in it ("en"); null: there are none. */
    language: text("language"),
    voteAverage: real("vote_average"),
    voteCount: integer("vote_count"),
    /** The point to keep in view when it's cropped to another shape (0–1 across, down); null: the middle. */
    focusX: real("focus_x"),
    focusY: real("focus_y"),
    /** Never shown (set in the backoffice). */
    hidden: boolean("hidden").notNull().default(false),
    addedAt: ms("added_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("images_title_source").on(t.titleId, t.source, t.sourceRef).where(sql`title_id IS NOT NULL`),
    uniqueIndex("images_person_source").on(t.personId, t.source, t.sourceRef).where(sql`person_id IS NOT NULL`),
    index("images_season").on(t.seasonId),
    index("images_episode").on(t.episodeId),
  ],
);

/**
 * Copies of a picture kept by this server (images/), one per size: TMDB's size names
 * ("w342", "original"); "original" alone for one that has no others. A row with no
 * `storageKey` is waiting to be copied (the first request for it, or the `copyImages` job).
 */
export const imageFiles = pgTable(
  "image_files",
  {
    imageId: uuid("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    size: text("size").notNull(),
    storageKey: text("storage_key"),
    contentType: text("content_type"),
    width: integer("width"),
    height: integer("height"),
    bytes: integer("bytes"),
    storedAt: ms("stored_at"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    nextTryAt: ms("next_try_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.imageId, t.size] }), index("image_files_waiting").on(t.nextTryAt).where(sql`storage_key IS NULL`)],
);

/**
 * The picture someone chose in the backoffice for one of the places a title's artwork
 * shows (`slot`: poster, cover_portrait…, see catalog/store/artwork.ts). No row: the best
 * fit is picked from what the images are.
 */
export const artworkPicks = pgTable(
  "artwork_picks",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    slot: text("slot").notNull(),
    imageId: uuid("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    pickedBy: text("picked_by").references(() => user.id, { onDelete: "set null" }),
    pickedAt: ms("picked_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.slot] })],
);

/** TMDB's "more like this", in its order. */
export const recommendations = pgTable(
  "recommendations",
  {
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    recommendedId: uuid("recommended_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.titleId, t.position] }), index("recommendations_recommended").on(t.recommendedId)],
);

/**
 * Rails fetched from TMDB ("trending:movie", "now_playing:movie:GB"), each kept until it
 * expires. A failed refresh keeps the old items and notes the error.
 */
export const lists = pgTable("lists", {
  key: text("key").primaryKey(),
  kind: text("kind").notNull(),
  fetchedAt: ms("fetched_at"),
  expiresAt: ms("expires_at"),
  lastError: text("last_error"),
  lastErrorAt: ms("last_error_at"),
});

export const listItems = pgTable(
  "list_items",
  {
    listKey: text("list_key")
      .notNull()
      .references(() => lists.key, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    /** Latest Episodes: the episode that aired. */
    episodeId: uuid("episode_id").references(() => episodes.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.listKey, t.position] }), index("list_items_title").on(t.titleId)],
);

/**
 * A rail the buildRails job put together (see src/catalog/rails.ts): everyone's, by type
 * ("movie:trending", "movie:latest:US"), or one person's ("user:<id>:forYou", "user:<id>:because:<…>").
 */
export const rails = pgTable(
  "rails",
  {
    key: text("key").primaryKey(),
    /** Whose it is; null: everyone's. */
    owner: text("owner").references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    /** The full list behind it ("See all"), where it has one of its own. */
    more: text("more"),
    /** "Because you watched …": the title it follows (named in the reader's language). */
    seedId: uuid("seed_id").references(() => titles.id, { onDelete: "cascade" }),
    builtAt: ms("built_at").notNull(),
  },
  (t) => [index("rails_owner").on(t.owner)],
);

export const railItems = pgTable(
  "rail_items",
  {
    railKey: text("rail_key")
      .notNull()
      .references(() => rails.key, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    /** What the card says on it: the episode that aired ("S2 · E5"), "New season". */
    badge: text("badge"),
  },
  (t) => [primaryKey({ columns: [t.railKey, t.position] }), index("rail_items_title").on(t.titleId)],
);

/**
 * What an anime site's entry says beyond a title's details, by its link: AniList's romaji,
 * studios, score and next episode; Kitsu's age rating.
 */
export const animeEntries = pgTable("anime_entries", {
  linkId: uuid("link_id")
    .primaryKey()
    .references(() => titleLinks.id, { onDelete: "cascade" }),
  romaji: text("romaji"),
  native: text("native"),
  studios: text("studios").array().notNull().default(sql`'{}'`),
  /** AniList's average score, 0–100. */
  score: integer("score"),
  /** The entry's next episode, by its own numbering, and when it airs. */
  nextEpisode: integer("next_episode"),
  nextAirsAt: ms("next_airs_at"),
  /** Kitsu's age rating ("G", "PG", "R", "R18"). */
  ageRating: text("age_rating"),
});

/**
 * An AniList entry's related anime (sequels, side stories, films…), in AniList's order. A
 * relation points at the catalogue's title once the crawl has brought it in
 * (`related_title_id`); until then `anilist_id` is what to fetch.
 */
export const animeRelations = pgTable(
  "anime_relations",
  {
    linkId: uuid("link_id")
      .notNull()
      .references(() => titleLinks.id, { onDelete: "cascade" }),
    anilistId: integer("anilist_id").notNull(),
    /** AniList's relation type ("SEQUEL", "SIDE_STORY"…). */
    relation: text("relation").notNull(),
    position: integer("position").notNull(),
    relatedTitleId: uuid("related_title_id").references(() => titles.id, { onDelete: "set null" }),
    tries: integer("tries").notNull().default(0),
    nextTryAt: ms("next_try_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.linkId, t.anilistId] }), index("anime_relations_open").on(t.nextTryAt).where(sql`related_title_id IS NULL`), index("anime_relations_related").on(t.relatedTitleId)],
);

/** A title's IMDb and Rotten Tomatoes scores (OMDb's), asked each time the importer fetches the title. */
export const titleScores = pgTable("title_scores", {
  titleId: uuid("title_id")
    .primaryKey()
    .references(() => titles.id, { onDelete: "cascade" }),
  imdb: real("imdb"),
  rottenTomatoes: integer("rotten_tomatoes"),
  fetchedAt: ms("fetched_at").notNull(),
});

/** A season's IMDb rating per episode number (OMDb's), asked each time the importer fetches the season. */
export const seasonScores = pgTable("season_scores", {
  seasonId: uuid("season_id")
    .primaryKey()
    .references(() => seasons.id, { onDelete: "cascade" }),
  imdb: jsonb("imdb").$type<Record<string, number>>().notNull().default({}),
  fetchedAt: ms("fetched_at").notNull(),
});

/** Searches asked of TMDB, the query trimmed, spaces single, lower case. */
export const searches = pgTable(
  "searches",
  {
    id: id(),
    /** multi, movie, show, imdb, tvdb */
    kind: text("kind").notNull(),
    query: text("query").notNull(),
    /** 0: any year. */
    year: integer("year").notNull().default(0),
    language: text("language").notNull().default("en-US"),
    fetchedAt: ms("fetched_at").notNull().$defaultFn(now),
  },
  (t) => [unique().on(t.kind, t.query, t.year, t.language)],
);

/** What a search found, in TMDB's order: a title or a person in each. */
export const searchResults = pgTable(
  "search_results",
  {
    searchId: uuid("search_id")
      .notNull()
      .references(() => searches.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    titleId: uuid("title_id").references(() => titles.id, { onDelete: "cascade" }),
    personId: uuid("person_id").references(() => people.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.searchId, t.position] })],
);

/**
 * Who's fetching what, so a title or list asked for by many at once is fetched once,
 * across every server sharing the database (leases.ts). `until` is the database's clock.
 */
export const fetchLeases = pgTable("fetch_leases", {
  key: text("key").primaryKey(),
  holder: text("holder").notNull(),
  until: at("until").notNull(),
});

// MARK: - Tracking

// What each person watched, listed, rated and asked to be reminded of, by the catalogue's
// titles and episodes (migration 15). A movie or episode is an "item": the episode's id,
// or the movie's.

/** How far someone is into a movie or episode. */
export const watchProgress = pgTable(
  "watch_progress",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The episode's id, or the movie's. */
    itemId: uuid("item_id").notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    episodeId: uuid("episode_id").references(() => episodes.id, { onDelete: "cascade" }),
    positionMs: integer("position_ms").notNull(),
    durationMs: integer("duration_ms").notNull(),
    completed: boolean("completed").notNull().default(false),
    updatedAt: ms("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.itemId] }),
    index("watch_progress_recent").on(t.userId, t.updatedAt),
    index("watch_progress_title").on(t.titleId),
    index("watch_progress_episode").on(t.episodeId),
  ],
);

/** My List. */
export const watchlistTitles = pgTable(
  "watchlist_titles",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    addedAt: ms("added_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.userId, t.titleId] }), index("watchlist_titles_title").on(t.titleId)],
);

/** Titles someone asked to be reminded of when they come out (the calendar notifies them). */
export const titleReminders = pgTable(
  "title_reminders",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    createdAt: ms("created_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.userId, t.titleId] }), index("title_reminders_title").on(t.titleId)],
);

/** Titles taken off Continue Watching, until they're played again. */
export const continueHiddenTitles = pgTable(
  "continue_hidden_titles",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    hiddenAt: ms("hidden_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.userId, t.titleId] })],
);

/** What someone thought of a title: thumbs down, up, or love. "For you" leans on it. */
export const titleRatings = pgTable(
  "title_ratings",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    rating: text("rating").$type<Rating>().notNull(),
    ratedAt: ms("rated_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.userId, t.titleId] }), index("title_ratings_title").on(t.titleId)],
);

/** The copy each person last played of a movie or episode, per household, and what it was like. */
export const sourceChoices = pgTable(
  "source_choices",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").notNull(),
    titleId: uuid("title_id")
      .notNull()
      .references(() => titles.id, { onDelete: "cascade" }),
    episodeId: uuid("episode_id").references(() => episodes.id, { onDelete: "cascade" }),
    /** A library candidate id ("file:12"). */
    candidateId: text("candidate_id").notNull(),
    resolution: integer("resolution"),
    /** Release type: remux, bluray, web… */
    releaseSource: text("release_source"),
    hdr: text("hdr"),
    videoCodec: text("video_codec"),
    updatedAt: ms("updated_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.userId, t.organizationId, t.itemId] }), index("source_choices_title").on(t.titleId)],
);
