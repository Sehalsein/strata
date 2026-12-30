import type { ImageStore, StoredFile } from "../images/store";
import { logger } from "../log";
import { avatarGroups } from "./catalog";

const log = logger("avatars");

/**
 * Strata's profile pictures: 80 characters (catalog.ts), served at /api/avatars. A person's
 * choice is kept in their Better Auth `image` as the picture's path, so every client shows
 * it the same way. The files are in the cloud's R2 bucket, put there by hand:
 * - `avatars/original/<id>.png`: as drawn, 1254 px. Kept for making other sizes; never served.
 * - `avatars/512/<id>.webp`: what's served, enough for the largest the apps show (240 pt on
 *   a 4K Apple TV).
 */
export const AVATAR_PATH = "/api/avatars/";
/** Where a home server gets them, a picture at a time as each is first shown. */
const CLOUD = "https://app.strata.sehalsein.com";
const FETCH_TIMEOUT_MS = 10_000;

/** The pictures in the groups the pickers show them in. */
export const avatarSections = avatarGroups.map((g) => ({ title: g.title, avatars: g.avatars.map((a) => ({ ...a, url: `${AVATAR_PATH}${a.id}.webp` })) }));

const ids = new Set(avatarGroups.flatMap((g) => g.avatars.map((a) => a.id)));

/** Whether `image` is one of the pictures here (the only kind a profile may have). */
export function isAvatarImage(image: unknown): boolean {
  if (typeof image !== "string" || !image.startsWith(AVATAR_PATH) || !image.endsWith(".webp")) return false;
  return ids.has(image.slice(AVATAR_PATH.length, -".webp".length));
}

/** The pictures' files: from where the server keeps its pictures, and on a home server from the cloud the first time. */
export class AvatarFiles {
  constructor(
    private readonly store: ImageStore | null,
    /** Asks the cloud for one it hasn't got; null on the cloud itself. */
    private readonly fetchImpl: typeof fetch | null,
  ) {}

  /** Null: no such picture, or it can't be had right now. */
  async get(id: string): Promise<StoredFile | null> {
    if (!ids.has(id)) return null;
    const key = `avatars/512/${id}.webp`;
    const kept = await this.store?.get(key);
    if (kept) return kept;
    const fetchImpl = this.fetchImpl;
    if (!fetchImpl) return null;
    try {
      const res = await fetchImpl(`${CLOUD}${AVATAR_PATH}${id}.webp`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok || res.headers.get("content-type") !== "image/webp") throw new Error(`HTTP ${res.status}`);
      const body = new Uint8Array(await res.arrayBuffer());
      await this.store?.put(key, body, "image/webp").catch((err) => log.warn(`Couldn't keep the profile picture ${id}`, err));
      return { body, contentType: "image/webp", size: body.byteLength };
    } catch (err) {
      log.warn(`Couldn't fetch the profile picture ${id}`, err);
      return null;
    }
  }
}
