import type { FileRow, Library } from "../library";
import type { ParsedName } from "../media/parse";
import type { MediaInfo } from "../media/probe";
import type { Settings } from "../settings";
import type { FileProvider } from "../db/schema";
import { targetRef, type TitleTarget } from "../catalog/ref";

export interface Candidate {
  id: string;
  fileId: number;
  provider: FileProvider;
  name: string;
  size: number;
  resolution?: number;
  source?: ParsedName["source"];
  videoCodec?: string;
  hdr?: string | null;
  audio?: { codec: string; channels: number; language?: string }[];
  durationMs?: number;
  probed: boolean;
  /** ready: in the library. cached: TorBox can serve it instantly once added. uncached: must download first. */
  availability: "ready" | "cached" | "uncached";
  seeders?: number;
  /** Torrent name, for discovered releases. */
  releaseTitle?: string;
  /** The copy the asking person played last (Choose Source marks it; Play goes back to it). */
  picked?: boolean;
  /** Audio languages a found release says it has (ISO 639-1, "multi" for several). */
  languages?: string[];
  isPack?: boolean;
  // For the apps to show as they are (they know nothing about providers).
  /** The source's name. */
  label: string;
  /** Where it comes from: "Library", "TorBox", or the add-on's name. */
  originLabel: string;
  /** Size and other facts, e.g. "48.3 GB · 42 seeders". */
  detail?: string;
}

const PROVIDER_LABEL: Record<FileProvider, string> = { local: "Library", torbox: "TorBox", link: "Add-on" };

/** "48.3 GB", "700 MB"; undefined when unknown. */
export function sizeLabel(bytes: number): string | undefined {
  if (!bytes || bytes <= 0) return undefined;
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** The detail line under a source: size, then seeders for found releases. */
export function detailLabel(size: number, seeders?: number): string | undefined {
  return [sizeLabel(size), seeders !== undefined ? `${seeders} seeder${seeders === 1 ? "" : "s"}` : undefined].filter(Boolean).join(" · ") || undefined;
}

const SOURCE_RANK: Record<NonNullable<ParsedName["source"]>, number> = { remux: 5, bluray: 4, web: 3, hdtv: 2, dvd: 1, cam: 0 };

/** `linkOrigin` names the add-on a kept link came from (`Library.linkOrigin`). */
export function toCandidate(file: FileRow, linkOrigin?: (ref: string) => string | undefined): Candidate {
  const parsed = JSON.parse(file.parsedJson ?? "{}") as ParsedName;
  const probe = file.probeJson ? (JSON.parse(file.probeJson) as MediaInfo) : undefined;
  return {
    id: `file:${file.id}`,
    fileId: file.id,
    provider: file.provider,
    name: file.name,
    size: file.size,
    resolution: probe?.video ? heightToResolution(probe.video.height, probe.video.width) : parsed.resolution,
    source: parsed.source,
    videoCodec: probe?.video?.codec ?? parsed.videoCodec,
    hdr: probe ? (probe.video?.hdr ?? null) : (parsed.hdr ?? null),
    audio: probe?.audio.map((a) => ({ codec: a.codec, channels: a.channels, language: a.language })),
    durationMs: probe?.durationMs,
    probed: !!probe,
    availability: "ready",
    label: file.name,
    originLabel: (file.provider === "link" ? linkOrigin?.(file.ref) : undefined) ?? PROVIDER_LABEL[file.provider],
    detail: detailLabel(file.size),
  };
}

/** Nominal resolution from frame size; widescreen crops (1920x800) still count as 1080p. */
export function heightToResolution(height: number, width: number): number {
  const h = Math.max(height, Math.round((width * 9) / 16));
  if (h >= 1800) return 2160;
  if (h >= 900) return 1080;
  if (h >= 650) return 720;
  if (h >= 500) return 576;
  return 480;
}

/** Where a copy plays from, when copies are otherwise alike: this server's disk, then TorBox, then an add-on's link. */
const PROVIDER_RANK: Record<FileProvider, number> = { local: 0, torbox: 1, link: 2 };

/**
 * A title's library copies, best first: within the quality limit, then best quality, then
 * where it plays from. An add-on link's quality is only what its add-on named it until the
 * file itself has been read, so an unread link never outranks the household's own copies.
 */
export function rankCandidates(candidates: Candidate[], settings: Pick<Settings, "maxResolution">): Candidate[] {
  const withinCap = (c: Candidate) => (c.resolution ?? 1080) <= settings.maxResolution;
  const unverified = (c: Candidate) => c.provider === "link" && !c.probed;
  return [...candidates].sort(
    (a, b) =>
      Number(unverified(a)) - Number(unverified(b)) ||
      Number(withinCap(b)) - Number(withinCap(a)) ||
      (b.resolution ?? 0) - (a.resolution ?? 0) ||
      (SOURCE_RANK[b.source ?? "dvd"] ?? 0) - (SOURCE_RANK[a.source ?? "dvd"] ?? 0) ||
      PROVIDER_RANK[a.provider] - PROVIDER_RANK[b.provider] ||
      b.size - a.size,
  );
}

/** The library's copies of a movie or an episode, best first. */
export async function findCandidates(library: Library, settings: Settings, target: TitleTarget): Promise<Candidate[]> {
  return rankCandidates((await library.filesFor(targetRef(target), target.season, target.episode)).map((f) => toCandidate(f, library.linkOrigin)), settings);
}
