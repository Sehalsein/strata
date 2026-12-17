import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db";
import { titleLinks } from "../../db/schema";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * What a link points at here. Every outside id is a row of `title_links`: no other table
 * keeps one. A title's own (tmdb_show, imdb, anilist…) and its episodes' (tmdb_episode)
 * carry the title; a person's, a genre's and a collection's carry theirs.
 */
export type LinkOwner = "title" | "episode" | "person" | "genre" | "collection";

const ownerColumn = (owner: LinkOwner) =>
  ({ title: titleLinks.titleId, episode: titleLinks.episodeId, person: titleLinks.personId, genre: titleLinks.genreId, collection: titleLinks.collectionId })[owner];

/** What `source`'s ids are here: its id → ours. Those not linked yet are missing. */
export async function linkedIds(tx: Tx | Db, source: string, sourceIds: readonly (string | number)[], owner: LinkOwner): Promise<Map<string, string>> {
  const wanted = [...new Set(sourceIds.map(String))];
  const found = new Map<string, string>();
  const column = ownerColumn(owner);
  for (let i = 0; i < wanted.length; i += 1_000) {
    const rows = await tx
      .select({ sourceId: titleLinks.sourceId, id: column })
      .from(titleLinks)
      .where(and(eq(titleLinks.source, source), inArray(titleLinks.sourceId, wanted.slice(i, i + 1_000))));
    for (const r of rows) if (r.id) found.set(r.sourceId, r.id);
  }
  return found;
}

/** The id `source` gives one of ours, if it's linked. */
export async function sourceIdOf(tx: Tx | Db, source: string, id: string, owner: LinkOwner): Promise<string | null> {
  const [row] = await tx
    .select({ sourceId: titleLinks.sourceId })
    .from(titleLinks)
    .where(and(eq(titleLinks.source, source), eq(ownerColumn(owner), id)))
    .limit(1);
  return row?.sourceId ?? null;
}

/**
 * Links rows here to `source`'s ids. An id already linked to something else stays with it:
 * the ones that were linked now are returned (id there → ours).
 */
export async function addLinks(
  tx: Tx | Db,
  source: string,
  owner: LinkOwner,
  list: readonly { sourceId: string | number; id: string; titleId?: string }[],
): Promise<Map<string, string>> {
  const made = new Map<string, string>();
  const rows = list.map((l) => ({
    source,
    sourceId: String(l.sourceId),
    titleId: owner === "title" ? l.id : owner === "episode" ? l.titleId! : null,
    episodeId: owner === "episode" ? l.id : null,
    personId: owner === "person" ? l.id : null,
    genreId: owner === "genre" ? l.id : null,
    collectionId: owner === "collection" ? l.id : null,
  }));
  const column = ownerColumn(owner);
  for (let i = 0; i < rows.length; i += 1_000) {
    const done = await tx.insert(titleLinks).values(rows.slice(i, i + 1_000)).onConflictDoNothing().returning({ sourceId: titleLinks.sourceId, id: column });
    for (const r of done) if (r.id) made.set(r.sourceId, r.id);
  }
  return made;
}
