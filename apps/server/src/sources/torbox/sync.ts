import { isVideoFile, parseMediaPath } from "../../media/parse";
import type { FileRow, Library } from "../../library";
import type { TorboxItem, TorboxKind } from "./client";

const KINDS: TorboxKind[] = ["torrents", "usenet", "webdl"];

export function torboxRef(kind: TorboxKind, itemId: number, fileId: number) {
  return `${kind}:${itemId}:${fileId}`;
}

export function parseTorboxRef(ref: string): { kind: TorboxKind; itemId: number; fileId: number } {
  const [kind, itemId, fileId] = ref.split(":");
  if (!KINDS.includes(kind as TorboxKind) || !itemId || !fileId) throw new Error(`Bad TorBox ref ${ref}`);
  return { kind: kind as TorboxKind, itemId: Number(itemId), fileId: Number(fileId) };
}

/** Upserts the video files of one finished TorBox item. */
export async function ingestItem(library: Library, kind: TorboxKind, item: TorboxItem): Promise<FileRow[]> {
  const rows: FileRow[] = [];
  // When it was added to TorBox: what "Recently Added" sorts by.
  const added = item.created_at ? Date.parse(item.created_at) : NaN;
  for (const file of item.files ?? []) {
    const path = file.name.includes("/") ? file.name : `${item.name}/${file.short_name ?? file.name}`;
    const segments = path.split("/").filter(Boolean);
    if (!isVideoFile(segments[segments.length - 1] ?? "")) continue;
    rows.push(
      await library.upsert({
        provider: "torbox",
        ref: torboxRef(kind, item.id, file.id),
        name: segments[segments.length - 1]!,
        size: file.size,
        mtime: Number.isFinite(added) ? added : undefined,
        parsed: parseMediaPath(segments),
        sourceHash: kind === "torrents" ? item.hash?.toLowerCase() : undefined,
      }),
    );
  }
  return rows;
}
