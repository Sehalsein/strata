import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { Db } from "../db";
import { member } from "../db/schema";
import { logger } from "../log";
import type { Settings } from "../settings";
import type { TitleRef } from "./ref";
import type { TmdbMovie, TmdbShow } from "./tmdb";
import { SharedWork } from "../inFlight";
import type { Kitsu } from "./anime/kitsu";
import type { CatalogueTmdb } from "./store/reader";
import type { CatalogueIds } from "./store/ids";

const log = logger("ratings");

/**
 * What a profile may watch. Ages are the youngest a rating allows:
 * little = G, TV-Y, TV-Y7, TV-G · kids = + PG, TV-PG · teen = + PG-13, TV-14.
 */
export const CONTENT_LIMITS = ["none", "teen", "kids", "little"] as const;
export type ContentLimit = (typeof CONTENT_LIMITS)[number];
const MAX_AGE: Record<ContentLimit, number | null> = { none: null, teen: 14, kids: 10, little: 7 };

/** A content limit's max age, or null for none. A value we don't know (shouldn't happen: writes are validated) means the strictest. */
export function maxAgeOf(limit: string | null | undefined): number | null {
  const l = limit ?? "none";
  return l in MAX_AGE ? MAX_AGE[l as ContentLimit] : MAX_AGE.little;
}

/** Genres that make an unrated title safe enough to show under a limit. */
const FAMILY_GENRES = new Set([10751, 10762, 16]); // Family, Kids (TV), Animation
const HORROR = 27;

const LETTERS_BY_REGION: Record<string, Record<string, number>> = {
  AU: { G: 0, PG: 10, M: 15, "MA15+": 15, "R18+": 18, "X18+": 18, RC: 99 },
  NZ: { G: 0, PG: 10, M: 16, R13: 13, R15: 15, R16: 16, R18: 18, R: 18 },
  SG: { G: 0, PG: 10, PG13: 13, NC16: 16, M18: 18, R21: 21 },
  MX: { AA: 0, A: 0, B: 12, B15: 15, C: 18, D: 18 },
  JP: { G: 0, PG12: 12, "R15+": 15, "R18+": 18 },
  KR: { ALL: 0, "12": 12, "15": 15, "18": 18, "청소년관람불가": 18 },
  FR: { U: 0, TP: 0 },
  ES: { A: 0, APTA: 0 },
  IN: { U: 0, UA: 12, A: 18, S: 18 },
  BR: { L: 0, AL: 0 },
};

/** Rating given but not one we recognise: treated as adult, so a limit hides it. */
export const UNRECOGNISED = 99;

/**
 * Minimum age for a certification string; null when the title is unrated, and
 * UNRECOGNISED for a rating we can't read (fail closed).
 */
export function certificationAge(raw: string, region: string): number | null {
  const cert = raw.trim().toUpperCase();
  if (!cert || cert === "NR" || cert === "NOT RATED" || cert === "UNRATED") return null;
  const us: Record<string, number> = {
    G: 0, PG: 10, "PG-13": 13, R: 17, "NC-17": 18,
    "TV-Y": 0, "TV-Y7": 7, "TV-Y7-FV": 7, "TV-G": 0, "TV-PG": 10, "TV-14": 14, "TV-MA": 17,
  };
  const gb: Record<string, number> = { U: 0, UC: 0, PG: 10, "12A": 12, "12": 12, "15": 15, "18": 18, R18: 18 };
  const table = region === "GB" ? gb : us;
  if (cert in table) return table[cert]!;
  if (cert in us) return us[cert]!;
  // Letter ratings mean different things per country ("C" is all ages in some places,
  // adults-only in Mexico), so they're only read for the region they belong to.
  const letters = LETTERS_BY_REGION[region];
  if (letters && cert in letters) return letters[cert]!;
  // Most other countries rate by age: "12", "FSK 16", "16+", "-12", "K-7", "PG-12".
  const number = cert.match(/^[A-Z\-\s]{0,5}(\d{1,2})\s*\+?$/);
  if (number) return Number(number[1]);
  return UNRECOGNISED;
}

export function movieCertification(m: TmdbMovie, region: string): string | null {
  const pick = (r: string) => {
    const dates = m.release_dates?.results.find((x) => x.iso_3166_1 === r)?.release_dates ?? [];
    // Prefer the theatrical rating (type 3), then any rating given.
    return dates.find((d) => d.type === 3 && d.certification)?.certification || dates.find((d) => d.certification)?.certification || null;
  };
  return pick(region) ?? (region !== "US" ? pick("US") : null);
}

export function showCertification(s: TmdbShow, region: string): string | null {
  const pick = (r: string) => s.content_ratings?.results.find((x) => x.iso_3166_1 === r)?.rating || null;
  return pick(region) ?? (region !== "US" ? pick("US") : null);
}

/**
 * Kitsu's age ratings, as the youngest age each allows. Kitsu has no PG-13: its PG covers
 * what MAL rates PG-13 too, so it counts as 13. R18 is adult content: it never fits a limit.
 */
export const KITSU_AGES: Record<string, number> = { G: 0, PG: 13, R: 17, R18: UNRECOGNISED };

/** What a title's rating says: the youngest age it allows (null: unrated), its genres, and whether unrated means hidden. */
export interface TitleRating {
  age: number | null;
  genres: number[];
  /** An anime site's title: unrated isn't safe by its genres (they're its own, not TMDB's). */
  strict: boolean;
}

/** Applies a profile's content limit to catalog lists, detail pages and playback. */
export class ContentFilter {
  /** Ratings looked up, by title and region (failures aren't kept). */
  private ages = new SharedWork<string, TitleRating>({ remember: true, max: 5_000 });

  constructor(
    private readonly db: Db,
    /** The household whose members' limits apply. */
    private readonly organizationId: string,
    private readonly tmdb: CatalogueTmdb,
    private readonly ids: CatalogueIds,
    private readonly settings: () => Settings,
    /** Anime's age ratings; without it, an anime site's title is hidden under a limit unless the catalogue has a rating for it. */
    private readonly kitsu?: Kitsu,
  ) {}

  /** Max age for a profile, or null when it has no limit. */
  async maxAge(userId: string): Promise<number | null> {
    const [row] = await this.db
      .select({ limit: member.contentLimit })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, this.organizationId)));
    return maxAgeOf(row?.limit);
  }

  async allowed(userId: string, ref: TitleRef): Promise<boolean> {
    const maxAge = await this.maxAge(userId);
    if (maxAge === null) return true;
    return this.fits(maxAge, ref);
  }

  /** Throws 403 for a title the profile can't see (opened by link or id). */
  async assertAllowed(userId: string, ref: TitleRef) {
    if (!(await this.allowed(userId, ref))) throw new HTTPException(403, { message: "This title isn't available to this account." });
  }

  /** Keeps only cards the profile may see (by their `ref`, a catalogue id). Lookups are cached, a few at a time. */
  async filter<T extends { ref: string; type: TitleRef["type"] }>(userId: string, cards: T[]): Promise<T[]> {
    const maxAge = await this.maxAge(userId);
    if (maxAge === null || cards.length === 0) return cards;
    const keep = new Array<boolean>(cards.length).fill(false);
    let next = 0;
    const worker = async () => {
      while (next < cards.length) {
        const i = next++;
        keep[i] = await this.fits(maxAge, { id: cards[i]!.ref, type: cards[i]!.type });
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, cards.length) }, worker));
    return cards.filter((_, i) => keep[i]);
  }

  protected async fits(maxAge: number, ref: TitleRef): Promise<boolean> {
    try {
      const { age, genres, strict } = await this.rating(ref);
      if (age !== null) return age <= maxAge;
      // Unrated: only family/kids/animation, and never horror; an anime site's title, never.
      return !strict && genres.some((g) => FAMILY_GENRES.has(g)) && !genres.includes(HORROR);
    } catch (err) {
      // When in doubt under a limit, hide it.
      log.warn(`Couldn't rate ${ref.type} ${ref.id}`, err);
      return false;
    }
  }

  /**
   * A title's rating, from the catalogue: its certification in the household's region
   * (else the US one). A title TMDB lists but hasn't rated may have Kitsu's age rating, if
   * it's anime; a title only the anime sites list goes by Kitsu's first (TMDB's ratings,
   * where it has them, are often missing or milder for anime).
   */
  private rating(ref: TitleRef): Promise<TitleRating> {
    const region = this.settings().region;
    return this.ages.get(`${ref.id}:${region}`, async () => {
      const t = await this.tmdb.title(ref.id);
      const certification = t.media_type === "movie" ? movieCertification(t, region) : showCertification(t, region);
      const genres = t.genres.map((g) => g.id);
      const certified = certification ? certificationAge(certification, region) : null;
      if (t.id > 0) return { age: certified ?? (await this.kitsuAge(ref.id).catch(() => null)), genres, strict: false };
      // Kitsu unreachable: thrown, so the title stays hidden under a limit and isn't remembered as rated.
      return { age: (await this.kitsuAge(ref.id)) ?? certified, genres, strict: true };
    });
  }

  /** Kitsu's age rating for a title, by the first Kitsu entry linked to it; null when there's none. */
  private async kitsuAge(titleId: string): Promise<number | null> {
    if (!this.kitsu) return null;
    const [entry] = await this.ids.entries(titleId, "kitsu");
    if (!entry) return null;
    const rating = await this.kitsu.ageRating(entry.id);
    return rating ? (KITSU_AGES[rating.toUpperCase()] ?? UNRECOGNISED) : null;
  }
}
