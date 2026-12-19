import { AwsClient } from "aws4fetch";

/** A private bucket with an S3 API (Cloudflare R2), and a key that may read it. */
export interface Bucket {
  /** "https://<account id>.r2.cloudflarestorage.com/<bucket>" */
  url: string;
  keyId: string;
  secret: string;
}

/**
 * How long a link to a bucket's video lasts beyond the video itself. The player asks for
 * the file again when someone skips ahead or comes back from a pause, and gives up after a
 * few links have run out on it (PlayerEngine.maxLinkRefreshes), so a link outlives one
 * sitting: the video's length and this.
 */
export const SPARE_SECONDS = 5 * 60;

export class NoBucketError extends Error {
  constructor() {
    super("This demo server isn't set up to play videos from its bucket.");
  }
}

/**
 * A path of these names, with everything encoded that an address may not hold as it is.
 * `new URL()` leaves square brackets, and Apple's URL then encodes the whole address a
 * second time.
 */
const pathOf = (names: string[]) => names.map((name) => encodeURIComponent(name)).join("/");

/** Where to play a video from: its own public address, or a signed link into the bucket that runs out. */
export async function videoLink(video: { source: string; durationMs: number }, bucket: Bucket | null): Promise<string> {
  if (video.source.startsWith("https://")) {
    const { origin, pathname, search } = new URL(video.source);
    return origin + pathOf(pathname.split("/").map(decodeURIComponent)) + search;
  }
  if (!bucket) throw new NoBucketError();
  // A file's name in the bucket, not an address: a "%" in it is a "%".
  const url = new URL(`${bucket.url.replace(/\/+$/, "")}/${pathOf(video.source.split("/"))}`);
  url.searchParams.set("X-Amz-Expires", String(Math.ceil(video.durationMs / 1000) + SPARE_SECONDS));
  const client = new AwsClient({ accessKeyId: bucket.keyId, secretAccessKey: bucket.secret, service: "s3", region: "auto" });
  return (await client.sign(url, { aws: { signQuery: true } })).url;
}

/** The bucket these settings name (BUCKET_URL, BUCKET_KEY_ID, BUCKET_SECRET), or null without them. */
export function bucketFrom(env: object): Bucket | null {
  const { BUCKET_URL: url, BUCKET_KEY_ID: keyId, BUCKET_SECRET: secret } = env as { BUCKET_URL?: string; BUCKET_KEY_ID?: string; BUCKET_SECRET?: string };
  return url && keyId && secret ? { url, keyId, secret } : null;
}
