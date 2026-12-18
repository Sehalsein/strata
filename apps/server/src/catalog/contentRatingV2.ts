import type { Db } from "../db";
import type { Settings } from "../settings";
import { certificationAge, ContentFilter, KITSU_AGES, movieCertification, showCertification, UNRECOGNISED, type TitleRating } from "./contentRating";
import type { TitleRef } from "./ref";
import type { CatalogueIds } from "./store/ids";
import type { CatalogueTmdbV2 } from "./store/catalogueTmdbV2";

/** Unrated titles in these genres (and not horror) fit a limit, as v1's TMDB genre ids say. */
const FAMILY = new Set(["family", "kids", "animation"]);
const HORROR = "horror";

/**
 * Content limits for the v2 API: the same rules as ContentFilter, judged from the
 * catalogue alone, many titles at once: their certifications (one statement for the
 * titles) and Kitsu's age ratings and the genres (one more), never Kitsu or api_cache.
 */
export class ContentFilterV2 extends ContentFilter {
  constructor(
    db: Db,
    organizationId: string,
    private readonly catalogue: CatalogueTmdbV2,
    ids: CatalogueIds,
    private readonly settingsOf: () => Settings,
  ) {
    super(db, organizationId, catalogue, ids, settingsOf);
  }

  override async allowed(userId: string, ref: TitleRef): Promise<boolean> {
    const maxAge = await this.maxAge(userId);
    if (maxAge === null) return true;
    return fitsAge(maxAge, (await this.ratings([ref.id])).get(ref.id));
  }

  override async filter<T extends { ref: string; type: TitleRef["type"] }>(userId: string, cards: T[]): Promise<T[]> {
    const maxAge = await this.maxAge(userId);
    if (maxAge === null || cards.length === 0) return cards;
    const ratings = await this.ratings(cards.map((c) => c.ref));
    return cards.filter((c) => fitsAge(maxAge, ratings.get(c.ref)));
  }

  protected override async fits(maxAge: number, ref: TitleRef): Promise<boolean> {
    return fitsAge(maxAge, (await this.ratings([ref.id])).get(ref.id));
  }

  /** Each title's rating, as ContentFilter rates one; a title the catalogue can't give is left out (and so hidden). */
  private async ratings(ids: string[]): Promise<Map<string, TitleRating>> {
    const region = this.settingsOf().region;
    const [titles, facts] = await Promise.all([this.catalogue.titles(ids).catch(() => new Map()), this.catalogue.contentFacts(ids).catch(() => new Map())]);
    const out = new Map<string, TitleRating>();
    for (const [id, t] of titles) {
      const fact = facts.get(id);
      const certification = t.media_type === "movie" ? movieCertification(t, region) : showCertification(t, region);
      const certified = certification ? certificationAge(certification, region) : null;
      const kitsu = fact?.kitsuAge ? (KITSU_AGES[fact.kitsuAge.toUpperCase()] ?? UNRECOGNISED) : null;
      // On TMDB: its certification, else Kitsu's; only on the anime sites: Kitsu's first.
      const onTmdb = t.id > 0;
      out.set(id, { age: onTmdb ? (certified ?? kitsu) : (kitsu ?? certified), genres: [], strict: !onTmdb, slugs: fact?.genres ?? [] } as TitleRating & { slugs: string[] });
    }
    return out;
  }
}

function fitsAge(maxAge: number, rating: (TitleRating & { slugs?: string[] }) | undefined): boolean {
  // When in doubt under a limit, hide it.
  if (!rating) return false;
  if (rating.age !== null) return rating.age <= maxAge;
  const slugs = rating.slugs ?? [];
  return !rating.strict && slugs.some((g) => FAMILY.has(g)) && !slugs.includes(HORROR);
}
