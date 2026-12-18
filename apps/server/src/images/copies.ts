import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { runtime } from "#runtime";
import type { Db } from "../db";
import { episodes, imageFiles, images, type ImageKind, type ImageSource } from "../db/schema";
import { uuidv7 } from "../db/uuid7";
import type { FetchOnce } from "../fetchOnce";
import { logger } from "../log";
import { globalFetch } from "../net";
import { extensionFor, sniffImage } from "./sniff";
import type { ImageStore } from "./store";

const log = logger("images");

/** The sizes the apps and the backoffice ask for: about this wide, or the full picture. */
export const SIZE_CLASSES = ["w342", "w780", "w1280", "original"] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number];

/** TMDB's own size for each class, per kind of picture (it has different ones for each). */
const TMDB_SIZES: Record<ImageKind, Record<SizeClass, string>> = {
  poster: { w342: "w342", w780: "w780", w1280: "original", original: "original" },
  backdrop: { w342: "w300", w780: "w780", w1280: "w1280", original: "original" },
  logo: { w342: "w300", w780: "w500", w1280: "original", original: "original" },
  still: { w342: "w300", w780: "original", w1280: "original", original: "original" },
  banner: { w342: "original", w780: "original", w1280: "original", original: "original" },
  profile: { w342: "w185", w780: "h632", w1280: "original", original: "original" },
};

const FETCH_TIMEOUT_MS = 20_000;
/** Larger than any poster or backdrop TMDB has; refuses anything else. */
const MAX_BYTES = 25 * 1024 * 1024;

type Picture = { id: string; kind: ImageKind; source: ImageSource; sourceRef: string };

/** What a picture belongs to: a title (and one of its seasons or episodes), or a person. */
export interface ImageOwner {
  titleId?: string | null;
  seasonId?: string | null;
  episodeId?: string | null;
  personId?: string | null;
}

/**
 * Where a copy is kept in the store, laid out as the tables are: under the title, then its
 * season and episode, or under the person.
 * "titles/<title>/seasons/<season>/episodes/<episode>/images/<image>/w780.jpg",
 * "titles/<title>/images/<image>/original.png", "people/<person>/images/<image>/w342.jpg".
 */
export function storageKey(owner: ImageOwner, imageId: string, file: string): string {
  const path: string[] = [];
  if (owner.titleId) {
    path.push("titles", owner.titleId);
    if (owner.seasonId) path.push("seasons", owner.seasonId);
    if (owner.episodeId) path.push("episodes", owner.episodeId);
  } else if (owner.personId) {
    path.push("people", owner.personId);
  }
  return [...path, "images", imageId, file].join("/");
}

/** Where the apps get a picture: from this server, which sends the copy or, until there is one, the source's. */
export const imagePath = (imageId: string, size: SizeClass) => `/api/images/${imageId}/${size}`;

/** The size a copy is kept under for `size`: TMDB's own size names; "original" for the rest. */
export const storedSize = (image: Pick<Picture, "kind" | "source">, size: SizeClass) => (image.source === "tmdb" ? TMDB_SIZES[image.kind][size] : "original");

/** Where the picture can be fetched from, at that stored size; null for an upload (there's only the copy). */
export function sourceUrl(image: Pick<Picture, "source" | "sourceRef">, size: string): string | null {
  if (image.source === "tmdb") return `https://image.tmdb.org/t/p/${size}${image.sourceRef}`;
  if (image.source === "anilist" || image.source === "url") return /^https:\/\//.test(image.sourceRef) ? image.sourceRef : null;
  return null;
}

export class ImageError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 413 | 502 | 503,
  ) {
    super(message);
  }
}

/**
 * The server's own copies of the catalogue's pictures, kept in an `ImageStore`. The
 * pictures a title shows are copied as it's fetched from TMDB or AniList, and again on each
 * refresh that changes them (`copyNow`); any other picture the first time it's asked for at
 * a size (the asker is sent to the source meanwhile). What failed is tried again, with
 * backoff, when it's next asked for or its title refreshed; nothing runs on a schedule. Without a store (a cloud server with no bucket) pictures come straight from
 * their source.
 */
export class ImageCopies {
  constructor(
    private readonly db: Db,
    readonly store: ImageStore | null,
    private readonly once: FetchOnce,
    private readonly fetchImpl: typeof fetch = globalFetch,
  ) {}

  /** The picture at `size`: the copy, or a redirect to the source while one is made. */
  async serve(imageId: string, size: SizeClass): Promise<Response> {
    const [image] = await this.db.select().from(images).where(eq(images.id, imageId));
    if (!image) return new Response("Not found", { status: 404 });
    const stored = storedSize(image, size);
    const [file] = this.store ? await this.db.select().from(imageFiles).where(and(eq(imageFiles.imageId, imageId), eq(imageFiles.size, stored))) : [];
    if (this.store && file?.storageKey) {
      const copy = await this.store.get(file.storageKey);
      if (copy) {
        return new Response(copy.body as ConstructorParameters<typeof Response>[0], {
          headers: { "Content-Type": copy.contentType, "Content-Length": String(copy.size), "Cache-Control": "public, max-age=31536000, immutable" },
        });
      }
    }
    const url = sourceUrl(image, stored);
    if (!url) return new Response("Not found", { status: 404 });
    // Copy it now, unless a copy failed lately and isn't due to be tried again.
    if (this.store && (!file || file.storageKey || file.nextTryAt <= Date.now())) {
      await this.want(imageId, [stored]);
      runtime.background(this.copy(imageId, stored).catch(() => {}));
    }
    // Not kept long: once the copy is made, the apps should come for it.
    return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "public, max-age=600" } });
  }

  /** Marks sizes of a picture to be copied, unless they are already. */
  async want(imageId: string, sizes: string[]) {
    if (!this.store || !sizes.length) return;
    await this.db
      .insert(imageFiles)
      .values([...new Set(sizes)].map((size) => ({ imageId, size })))
      .onConflictDoNothing();
  }

  /**
   * Copies sizes of a picture now: started as the title is fetched or refreshed (or a pick is
   * made), and finished in the background so the answer isn't held up. Sizes already copied
   * aren't fetched again. What fails stays waiting, tried again when it's next asked for.
   */
  async copyNow(imageId: string, sizes: string[]) {
    if (!this.store || !sizes.length) return;
    await this.want(imageId, sizes);
    for (const size of new Set(sizes)) runtime.background(this.copy(imageId, size).catch(() => {}));
  }

  /** Copies one size of a picture, once however many ask at the same time. */
  copy(imageId: string, size: string): Promise<boolean> {
    return this.once.get(`image:${imageId}:${size}`, {
      read: async () => {
        const [file] = await this.db.select({ key: imageFiles.storageKey }).from(imageFiles).where(and(eq(imageFiles.imageId, imageId), eq(imageFiles.size, size)));
        return file?.key ? { value: true, fresh: true } : undefined;
      },
      fetch: () => this.download(imageId, size),
    });
  }

  /** Copies the pictures waiting, oldest first, a few at a time. For the `copyImages` job (run from the backoffice). */
  async copyWaiting(limit = 60): Promise<{ copied: number; failed: number; waiting: number }> {
    if (!this.store) return { copied: 0, failed: 0, waiting: 0 };
    const due = await this.db
      .select({ imageId: imageFiles.imageId, size: imageFiles.size })
      .from(imageFiles)
      .where(and(isNull(imageFiles.storageKey), lte(imageFiles.nextTryAt, Date.now())))
      .orderBy(asc(imageFiles.nextTryAt))
      .limit(limit);
    let copied = 0;
    let failed = 0;
    for (let i = 0; i < due.length; i += 4) {
      const results = await Promise.allSettled(due.slice(i, i + 4).map((f) => this.copy(f.imageId, f.size)));
      for (const r of results) r.status === "fulfilled" ? copied++ : failed++;
    }
    const [left] = await this.db.select({ n: sql<number>`count(*)::int` }).from(imageFiles).where(isNull(imageFiles.storageKey));
    return { copied, failed, waiting: left?.n ?? 0 };
  }

  /**
   * A picture uploaded in the backoffice, for a title (and one of its seasons or episodes).
   * JPEG, PNG or WebP only, whatever it's called: its own bytes say what it is.
   */
  async upload(owner: { titleId: string; seasonId?: string | null; episodeId?: string | null }, kind: ImageKind, bytes: Uint8Array) {
    if (!this.store) throw new ImageError("This server has nowhere to keep pictures. Set up an image bucket first.", 503);
    if (bytes.byteLength > MAX_BYTES) throw new ImageError("That picture is too large (25 MB at most).", 413);
    const sniffed = sniffImage(bytes);
    if (!sniffed) throw new ImageError("That isn't a JPEG, PNG or WebP picture.", 400);
    const id = uuidv7();
    const key = storageKey(await this.withSeason(owner), id, `original.${extensionFor(sniffed.contentType)}`);
    await this.store.put(key, bytes, sniffed.contentType);
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      await tx.insert(images).values({ id, titleId: owner.titleId, seasonId: owner.seasonId ?? null, episodeId: owner.episodeId ?? null, kind, source: "upload", sourceRef: id, width: sniffed.width, height: sniffed.height, addedAt: now });
      await tx.insert(imageFiles).values({ imageId: id, size: "original", storageKey: key, contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height, bytes: bytes.byteLength, storedAt: now });
    });
    return { id, width: sniffed.width, height: sniffed.height };
  }

  /** Removes a picture and its copies. */
  async remove(imageId: string) {
    const files = await this.db.select({ key: imageFiles.storageKey }).from(imageFiles).where(eq(imageFiles.imageId, imageId));
    await this.db.delete(images).where(eq(images.id, imageId));
    if (this.store) for (const f of files) if (f.key) await this.store.delete(f.key).catch((err) => log.warn(`Couldn't delete ${f.key}`, err));
  }

  /** The owner with an episode's season filled in, so the episode's pictures are kept under it. */
  private async withSeason(owner: ImageOwner): Promise<ImageOwner> {
    if (!owner.episodeId || owner.seasonId) return owner;
    const [episode] = await this.db.select({ seasonId: episodes.seasonId }).from(episodes).where(eq(episodes.id, owner.episodeId));
    return { ...owner, seasonId: episode?.seasonId ?? null };
  }

  /** Fetches the picture from its source and keeps it; on failure, tries again later (less and less often). */
  private async download(imageId: string, size: string): Promise<boolean> {
    if (!this.store) return false;
    const [image] = await this.db.select().from(images).where(eq(images.id, imageId));
    const url = image && sourceUrl(image, size);
    if (!image || !url) {
      await this.db.delete(imageFiles).where(and(eq(imageFiles.imageId, imageId), eq(imageFiles.size, size)));
      return false;
    }
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new ImageError(`The source answered ${res.status}`, 502);
      if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new ImageError("Too large", 413);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_BYTES) throw new ImageError("Too large", 413);
      const sniffed = sniffImage(bytes);
      if (!sniffed) throw new ImageError("Not a JPEG, PNG or WebP picture", 502);
      const key = storageKey(await this.withSeason(image), imageId, `${size}.${extensionFor(sniffed.contentType)}`);
      await this.store.put(key, bytes, sniffed.contentType);
      const now = Date.now();
      await this.db
        .insert(imageFiles)
        .values({ imageId, size, storageKey: key, contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height, bytes: bytes.byteLength, storedAt: now })
        .onConflictDoUpdate({
          target: [imageFiles.imageId, imageFiles.size],
          set: { storageKey: key, contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height, bytes: bytes.byteLength, storedAt: now, error: null },
        });
      // The full picture says how large it is, where the source didn't (TMDB's stills, AniList's).
      if (size === "original" && (image.width !== sniffed.width || image.height !== sniffed.height)) {
        await this.db.update(images).set({ width: sniffed.width, height: sniffed.height }).where(eq(images.id, imageId));
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.debug(`Couldn't copy picture ${imageId} (${size}): ${message}`);
      await this.db
        .insert(imageFiles)
        .values({ imageId, size, attempts: 1, error: message, nextTryAt: Date.now() + retryDelay(1) })
        .onConflictDoUpdate({
          target: [imageFiles.imageId, imageFiles.size],
          set: {
            attempts: sql`${imageFiles.attempts} + 1`,
            error: message,
            nextTryAt: sql`${Date.now()} + least(60000 * power(4, ${imageFiles.attempts}), ${DAY})::bigint`,
          },
        });
      throw err;
    }
  }
}

const DAY = 86_400_000;
/** A minute, then four times longer each time, up to a day. */
const retryDelay = (attempts: number) => Math.min(60_000 * 4 ** (attempts - 1), DAY);
