import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

/** A stored file, ready to send. */
export interface StoredFile {
  body: ReadableStream | Uint8Array;
  contentType: string;
  size: number;
}

/**
 * Where the server keeps its copies of pictures, by key: a folder on a home server's disk,
 * an R2 bucket for the cloud server. Keys are laid out as the tables are
 * ("titles/<title id>/images/<image id>/w342.jpg", see `storageKey` in images/copies.ts),
 * made by the server, never taken from a request.
 */
export interface ImageStore {
  /** Shown in the backoffice: "folder", "r2". */
  readonly kind: string;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<StoredFile | null>;
  delete(key: string): Promise<void>;
}

const CONTENT_TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

/** A folder on the server's disk: `<data dir>/images` on a home server. */
export class FolderImages implements ImageStore {
  readonly kind = "folder";
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async put(key: string, bytes: Uint8Array, _contentType: string) {
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  async get(key: string): Promise<StoredFile | null> {
    try {
      const bytes = new Uint8Array(await readFile(this.pathOf(key)));
      return { body: bytes, contentType: CONTENT_TYPES[key.split(".").pop() ?? ""] ?? "application/octet-stream", size: bytes.byteLength };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async delete(key: string) {
    await rm(this.pathOf(key), { force: true });
  }

  /** Inside the folder, whatever the key says. */
  private pathOf(key: string) {
    const path = resolve(join(this.root, key));
    if (!path.startsWith(this.root + sep)) throw new Error(`Bad image key: ${key}`);
    return path;
  }
}

/** The parts of a Workers R2 binding used here (the full types clash with Bun's in this package). */
export interface R2BucketLike {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; size: number; httpMetadata?: { contentType?: string } } | null>;
  delete(key: string): Promise<void>;
}

/** The R2 bucket `strata`, bound to the Worker as `IMAGES` (deploy/cloudflare/wrangler.jsonc). */
export class R2Images implements ImageStore {
  readonly kind = "r2";

  constructor(private readonly bucket: R2BucketLike) {}

  async put(key: string, bytes: Uint8Array, contentType: string) {
    await this.bucket.put(key, bytes, { httpMetadata: { contentType, cacheControl: "public, max-age=31536000, immutable" } });
  }

  async get(key: string): Promise<StoredFile | null> {
    const object = await this.bucket.get(key);
    if (!object) return null;
    return { body: object.body, contentType: object.httpMetadata?.contentType ?? "application/octet-stream", size: object.size };
  }

  async delete(key: string) {
    await this.bucket.delete(key);
  }
}

/** In memory: tests. */
export class MemoryImages implements ImageStore {
  readonly kind = "memory";
  readonly files = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(key: string, bytes: Uint8Array, contentType: string) {
    this.files.set(key, { bytes, contentType });
  }

  async get(key: string): Promise<StoredFile | null> {
    const file = this.files.get(key);
    return file ? { body: file.bytes, contentType: file.contentType, size: file.bytes.byteLength } : null;
  }

  async delete(key: string) {
    this.files.delete(key);
  }
}
