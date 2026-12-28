import { and, asc, count, countDistinct, desc, eq, inArray, isNotNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "./db";
import { files, member, titles, watchProgress, episodes, seasons, type FileProvider, type MatchStatus } from "./db/schema";
import type { Matcher, MatchResult } from "./catalog/matcher";
import type { Tmdb } from "./catalog/tmdb";
import type { ParsedName } from "./media/parse";
import type { MediaInfo } from "./media/probe";
import { mediaTypeOf, type TitleRef, type TitleType } from "./catalog/ref";
import { logger } from "./log";

const log = logger("library");
const UNMATCHED_RETRY_MS = 24 * 60 * 60_000;

export type FileRow = typeof files.$inferSelect;

export interface FileInput {
  provider: FileProvider;
  ref: string;
  name: string;
  size: number;
  mtime?: number;
  parsed: ParsedName;
  sourceHash?: string;
}

/** The `files` table: every playable file Strata knows about, from any provider, matched to the catalogue's titles. */
export class Library {
  /** The name of the add-on a kept link (its sealed ref) came from; undefined once it's removed. The household sets it. */
  linkOrigin: (ref: string) => string | undefined = () => undefined;

  constructor(
    private readonly db: Db,
    /** The household whose library this is: every query is limited to it. */
    readonly organizationId: string,
    private readonly tmdb: Tmdb,
    private readonly matcher: Matcher,
  ) {}

  private mine() {
    return eq(files.organizationId, this.organizationId);
  }

  /** Inserts or refreshes a file. Changed files lose their probe and are re-matched. */
  async upsert(input: FileInput): Promise<FileRow> {
    const [existing] = await this.db.select().from(files).where(and(this.mine(), eq(files.provider, input.provider), eq(files.ref, input.ref)));
    const parsedJson = JSON.stringify(input.parsed);
    if (existing) {
      // A time where there was none (TorBox files before they carried their add date)
      // is new information, not a changed file.
      const mtimeChanged = existing.mtime !== null && existing.mtime !== (input.mtime ?? null);
      const changed = existing.size !== input.size || mtimeChanged || existing.parsedJson !== parsedJson;
      const sameMtime = existing.mtime === (input.mtime ?? null);
      if (!changed && sameMtime && !existing.missing && existing.sourceHash === (input.sourceHash ?? null)) return existing;
      const keepMatch = existing.matchStatus === "manual" || existing.matchStatus === "ignored";
      const [updated] = await this.db
        .update(files)
        .set({
          name: input.name,
          size: input.size,
          mtime: input.mtime ?? null,
          parsedJson,
          missing: false,
          sourceHash: input.sourceHash ?? null,
          updatedAt: Date.now(),
          ...(changed ? { probeJson: null } : {}),
          ...(changed && !keepMatch ? { matchStatus: "pending" as MatchStatus } : {}),
        })
        .where(and(this.mine(), eq(files.id, existing.id)))
        .returning();
      return updated!;
    }
    const [inserted] = await this.db
      .insert(files)
      .values({ organizationId: this.organizationId, provider: input.provider, ref: input.ref, name: input.name, size: input.size, mtime: input.mtime ?? null, parsedJson, sourceHash: input.sourceHash ?? null })
      .returning();
    return inserted!;
  }

  /** Flags files from `provider` (optionally under `refPrefix`) that a sync no longer saw. */
  async markMissing(provider: FileProvider, seenRefs: string[], refPrefix?: string) {
    const conditions = [this.mine(), eq(files.provider, provider), eq(files.missing, false)];
    if (refPrefix) conditions.push(sql`${files.ref} LIKE ${refPrefix + "%"}`);
    // Compared here rather than in SQL: a big library would exceed the bound-parameter limit.
    const rows = await this.db.select({ id: files.id, ref: files.ref }).from(files).where(and(...conditions));
    const seen = new Set(seenRefs);
    const gone = rows.filter((r) => !seen.has(r.ref)).map((r) => r.id);
    for (let i = 0; i < gone.length; i += 500) {
      await this.db.update(files).set({ missing: true, updatedAt: Date.now() }).where(and(this.mine(), inArray(files.id, gone.slice(i, i + 500))));
    }
    if (gone.length) log.info(`${gone.length} ${provider} file(s) went missing`);
    return gone.length;
  }

  /** Matches every pending file (anime to AniList, the rest to TMDB). Returns counts for status reporting. */
  async matchPending(onProgress?: (done: number, total: number) => void): Promise<{ matched: number; unmatched: number }> {
    if (!this.tmdb.configured) return { matched: 0, unmatched: 0 };
    // Unmatched files get another try daily: lookups that failed (an anime site down,
    // TMDB adding the title later) may succeed now.
    const retryBefore = Date.now() - UNMATCHED_RETRY_MS;
    const pending = await this.db
      .select()
      .from(files)
      .where(and(this.mine(), eq(files.missing, false), or(eq(files.matchStatus, "pending"), and(eq(files.matchStatus, "unmatched"), lt(files.updatedAt, retryBefore)))));
    let matched = 0;
    let unmatched = 0;
    for (const [i, file] of pending.entries()) {
      const parsed = JSON.parse(file.parsedJson ?? "{}") as ParsedName;
      try {
        const result = await this.matcher.match(parsed);
        if (result) {
          await this.applyMatch(file.id, result, result.season ?? parsed.season, result.episode ?? parsed.episode, "matched");
          matched++;
        } else {
          await this.db.update(files).set({ matchStatus: "unmatched", updatedAt: Date.now() }).where(and(this.mine(), eq(files.id, file.id)));
          unmatched++;
        }
      } catch (err) {
        log.warn(`Matching ${file.name} failed`, err);
      }
      onProgress?.(i + 1, pending.length);
    }
    if (pending.length) log.info(`Matched ${matched}, unmatched ${unmatched}`);
    return { matched, unmatched };
  }

  /**
   * Matches a file to a title by hand (or to the title discovery fetched it for). Shows
   * need the episode, numbered as the catalogue numbers the show.
   */
  async setManualMatch(fileId: number, ref: TitleRef, season?: number, episode?: number, status: MatchStatus = "manual") {
    if (ref.type === "show" && (season === undefined || episode === undefined)) throw new Error("season and episode are required for shows");
    await this.applyMatch(fileId, { titleId: ref.id, type: ref.type }, season, episode, status);
  }

  async ignore(fileId: number) {
    await this.db.update(files).set({ matchStatus: "ignored", mediaType: null, titleId: null, season: null, episode: null, updatedAt: Date.now() }).where(and(this.mine(), eq(files.id, fileId)));
  }

  private async applyMatch(fileId: number, m: MatchResult, season: number | undefined, episode: number | undefined, status: MatchStatus) {
    await this.db
      .update(files)
      .set({
        mediaType: m.type === "movie" ? "movie" : "episode",
        titleId: m.titleId,
        season: m.type === "show" ? (season ?? null) : null,
        episode: m.type === "show" ? (episode ?? null) : null,
        legacySource: null,
        legacyTitleId: null,
        legacySeason: null,
        legacyEpisode: null,
        matchStatus: status,
        updatedAt: Date.now(),
      })
      .where(and(this.mine(), eq(files.id, fileId)));
  }

  async saveProbe(fileId: number, info: MediaInfo) {
    await this.db.update(files).set({ probeJson: JSON.stringify(info) }).where(and(this.mine(), eq(files.id, fileId)));
  }

  /** How long the film or episode a file is matched to runs, by the catalogue; null when it doesn't say. */
  async runtimeMs(file: Pick<FileRow, "mediaType" | "titleId" | "season" | "episode">): Promise<number | null> {
    if (!file.titleId) return null;
    if (file.mediaType === "movie") {
      const [row] = await this.db.select({ min: titles.runtimeMin }).from(titles).where(eq(titles.id, file.titleId));
      return row?.min ? row.min * 60_000 : null;
    }
    if (file.season === null || file.episode === null) return null;
    const [row] = await this.db
      .select({ min: episodes.runtimeMin })
      .from(episodes)
      .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
      .where(and(eq(episodes.titleId, file.titleId), eq(seasons.seasonNumber, file.season), eq(episodes.episodeNumber, file.episode)));
    return row?.min ? row.min * 60_000 : null;
  }

  byHash(hash: string): Promise<FileRow[]> {
    return this.db.select().from(files).where(and(this.mine(), eq(files.sourceHash, hash.toLowerCase()), eq(files.missing, false)));
  }

  /** Hashes of every TorBox torrent (and keys of every add-on link) already in the library. */
  async knownHashes(): Promise<Set<string>> {
    const rows = await this.db.selectDistinct({ h: files.sourceHash }).from(files).where(and(this.mine(), inArray(files.provider, ["torbox", "link"]), eq(files.missing, false)));
    return new Set(rows.map((r) => r.h).filter((h): h is string => !!h));
  }

  async get(fileId: number): Promise<FileRow | undefined> {
    return (await this.db.select().from(files).where(and(this.mine(), eq(files.id, fileId))))[0];
  }

  /** Playable files of a title: a movie's, or a show's (optionally one season or episode). */
  filesFor(ref: TitleRef, season?: number, episode?: number): Promise<FileRow[]> {
    const conditions = [
      this.mine(),
      eq(files.mediaType, mediaTypeOf(ref.type)),
      eq(files.titleId, ref.id),
      eq(files.missing, false),
      notInArray(files.matchStatus, ["ignored", "pending", "unmatched"]),
    ];
    if (season !== undefined) conditions.push(eq(files.season, season));
    if (episode !== undefined) conditions.push(eq(files.episode, episode));
    return this.db.select().from(files).where(and(...conditions));
  }

  /**
   * The hash of this household's newest TorBox copy of a title that was removed from TorBox
   * since (by hand, or by housekeeping), to add it back; null when there's none.
   */
  async goneHash(ref: TitleRef, season?: number, episode?: number): Promise<string | null> {
    const conditions = [
      this.mine(),
      eq(files.provider, "torbox"),
      eq(files.mediaType, mediaTypeOf(ref.type)),
      eq(files.titleId, ref.id),
      eq(files.missing, true),
      isNotNull(files.sourceHash),
      notInArray(files.matchStatus, ["ignored", "pending", "unmatched"]),
    ];
    if (season !== undefined) conditions.push(eq(files.season, season));
    if (episode !== undefined) conditions.push(eq(files.episode, episode));
    const [row] = await this.db.select({ hash: files.sourceHash }).from(files).where(and(...conditions)).orderBy(desc(files.updatedAt)).limit(1);
    return row?.hash ?? null;
  }

  /** Providers available per title, for badges on catalog cards, by catalogue id. */
  async availability(ids: string[]): Promise<Map<string, FileProvider[]>> {
    const out = new Map<string, FileProvider[]>();
    const unique = [...new Set(ids)];
    if (!unique.length) return out;
    const rows = await this.db
      .selectDistinct({ titleId: files.titleId, provider: files.provider })
      .from(files)
      .where(and(this.mine(), inArray(files.titleId, unique), eq(files.missing, false), inArray(files.matchStatus, ["matched", "manual"])));
    for (const row of rows) out.set(row.titleId!, [...(out.get(row.titleId!) ?? []), row.provider]);
    return out;
  }

  /**
   * Titles by their newest file: when it was added to TorBox, or a local file's
   * modified time (when Strata first saw it, failing both). A show moves up when
   * a new episode arrives.
   */
  async recentlyAdded(type: TitleType, limit = 20): Promise<string[]> {
    const at = sql<number>`max(coalesce(${files.mtime}, ${files.addedAt}))`.mapWith(Number);
    const rows = await this.db
      .select({ titleId: files.titleId, at })
      .from(files)
      .where(and(this.mine(), eq(files.mediaType, mediaTypeOf(type)), eq(files.missing, false), notInArray(files.matchStatus, ["ignored", "pending", "unmatched"]), sql`${files.titleId} IS NOT NULL`))
      .groupBy(files.titleId)
      .orderBy(desc(at))
      .limit(limit);
    return rows.map((r) => r.titleId!);
  }

  async list(opts: { status?: MatchStatus; provider?: FileProvider; q?: string; searchIn?: "all" | "title" | "filename"; mediaType?: "movie" | "episode"; accessed?: "yes" | "no"; sort?: "lastAccessed" | "added" | "title" | "name" | "size" | "year"; direction?: "asc" | "desc"; limit: number; offset: number }) {
    // Playback history is per title/episode and profile, not per physical file.
    const lastAccessedAt = sql<number | null>`(SELECT MAX(${watchProgress.updatedAt}) FROM ${watchProgress}
      LEFT JOIN ${episodes} ON ${episodes.id} = ${watchProgress.episodeId} LEFT JOIN ${seasons} ON ${seasons.id} = ${episodes.seasonId}
      WHERE ${watchProgress.titleId} = ${files.titleId}
      AND COALESCE(${seasons.seasonNumber}, 0) = COALESCE(${files.season}, 0) AND COALESCE(${episodes.episodeNumber}, 0) = COALESCE(${files.episode}, 0)
      AND ${watchProgress.userId} IN (SELECT ${member.userId} FROM ${member} WHERE ${member.organizationId} = ${this.organizationId}))`.mapWith((v) => (v === null ? null : Number(v)));
    const addedAt = sql<number>`CASE WHEN ${files.provider} = 'torbox' THEN COALESCE(${files.mtime}, ${files.addedAt}) ELSE ${files.addedAt} END`.mapWith(Number);
    const title = sql<string>`COALESCE(${titles.title}, ${files.parsedJson}::jsonb ->> 'title', ${files.name})`;
    const year = sql<number | null>`CAST(LEFT(${titles.releaseDate}::text, 4) AS INTEGER)`.mapWith((v) => (v === null ? null : Number(v)));
    const conditions = [this.mine(), eq(files.missing, false)];
    if (opts.status) conditions.push(eq(files.matchStatus, opts.status));
    if (opts.provider) conditions.push(eq(files.provider, opts.provider));
    if (opts.mediaType) conditions.push(sql`COALESCE(${files.mediaType}, ${files.parsedJson}::jsonb ->> 'kind') = ${opts.mediaType}`);
    if (opts.accessed) conditions.push(opts.accessed === "yes" ? sql`${lastAccessedAt} IS NOT NULL` : sql`${lastAccessedAt} IS NULL`);
    // Literal substring matches: % and _ in filenames are not SQL wildcards.
    for (const term of (opts.q ?? "").trim().split(/\s+/).filter(Boolean)) {
      const haystack = opts.searchIn === "title" ? title : opts.searchIn === "filename" ? files.name
        : sql`${title} || ' ' || ${files.name} || ' ' || ${files.ref}`;
      conditions.push(sql`strpos(lower(${haystack}), lower(${term})) > 0`);
    }
    const where = and(...conditions);
    const join = eq(titles.id, files.titleId);
    const sort = opts.sort ?? "lastAccessed";
    const key = { lastAccessed: lastAccessedAt, added: addedAt, title: sql`lower(${title})`, name: sql`lower(${files.name})`, size: files.size, year }[sort];
    const order = opts.direction === "asc" ? asc(key) : desc(key);
    const rows = await this.db
      .select({ file: files, title: titles.title, year, lastAccessedAt, addedAt })
      .from(files)
      .leftJoin(titles, join)
      .where(where)
      .orderBy(sql`${key} IS NULL`, order, files.id)
      .limit(opts.limit)
      .offset(opts.offset);
    const total = (await this.db.select({ n: count() }).from(files).leftJoin(titles, join).where(where))[0]?.n ?? 0;
    return { rows, total };
  }

  /** Puts an ignored file back into matching. */
  async unignore(fileId: number) {
    await this.db.update(files).set({ matchStatus: "pending", updatedAt: Date.now() }).where(and(this.mine(), eq(files.id, fileId), eq(files.matchStatus, "ignored")));
  }

  async titleOf(ref: TitleRef): Promise<string | null> {
    return (await this.db.select({ title: titles.title }).from(titles).where(eq(titles.id, ref.id)))[0]?.title ?? null;
  }

  async stats() {
    const rows = await this.db
      .select({ provider: files.provider, status: files.matchStatus, count: count() })
      .from(files)
      .where(and(this.mine(), eq(files.missing, false)))
      .groupBy(files.provider, files.matchStatus);
    const items = await this.db
      .select({ mediaType: files.mediaType, count: countDistinct(files.titleId) })
      .from(files)
      .where(and(this.mine(), eq(files.missing, false), inArray(files.matchStatus, ["matched", "manual"])))
      .groupBy(files.mediaType);
    return { files: rows, titles: Object.fromEntries(items.filter((r) => r.mediaType).map((r) => [r.mediaType === "movie" ? "movie" : "show", r.count])) };
  }
}
