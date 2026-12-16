import type { ImageKind, ImageSource } from "../../db/schema";
import type { SizeClass } from "../../images/copies";

/** The places the apps show a title's artwork. */
export const SLOTS = ["poster", "cover_portrait", "cover_landscape", "card_landscape", "logo"] as const;
export type Slot = (typeof SLOTS)[number];

export interface SlotRule {
  label: string;
  /** Where the apps show it. */
  description: string;
  kinds: ImageKind[];
  /** Width over height where it's shown; null: any (logos). */
  aspect: number | null;
  /**
   * Words in the picture: wanted, in the viewer's language (`prefer`); unwanted, the app
   * puts the name or logo over it (`avoid`); or only in a language the viewer reads
   * (`language`: a logo is the name).
   */
  text: "prefer" | "avoid" | "language";
  /** Narrower than this looks soft where it's shown. */
  minWidth: number;
  /** The sizes the apps ask for there, copied ahead of time. */
  sizes: SizeClass[];
}

export const SLOT_RULES: Record<Slot, SlotRule> = {
  poster: { label: "Poster", description: "Cards in rows and grids, and search results.", kinds: ["poster"], aspect: 2 / 3, text: "prefer", minWidth: 500, sizes: ["w342", "w780"] },
  cover_portrait: { label: "Cover, portrait", description: "The title page on phones, under the logo.", kinds: ["poster"], aspect: 2 / 3, text: "avoid", minWidth: 1000, sizes: ["original"] },
  cover_landscape: {
    label: "Cover, landscape",
    description: "The title page and the Home hero on tablets, Macs and TVs, under the logo.",
    kinds: ["backdrop", "banner"],
    aspect: 16 / 9,
    text: "avoid",
    minWidth: 1920,
    sizes: ["w1280", "original"],
  },
  card_landscape: { label: "Landscape card", description: "Continue Watching and other wide cards: the name is best in the picture.", kinds: ["backdrop"], aspect: 16 / 9, text: "prefer", minWidth: 780, sizes: ["w780"] },
  logo: { label: "Logo", description: "The name as artwork, over a cover. None: the apps write the name.", kinds: ["logo"], aspect: null, text: "language", minWidth: 300, sizes: ["w780"] },
};

/** What the ranking needs to know of a picture. */
export interface ArtworkCandidate {
  id: string;
  kind: ImageKind;
  source: ImageSource;
  sourceRef: string;
  width: number | null;
  height: number | null;
  language: string | null;
  voteAverage: number | null;
  voteCount: number | null;
  hidden: boolean;
}

/**
 * How well a picture fits a slot for someone reading `language` ("en-US"), higher is
 * better; null if it can't be used there at all. The words in it count most, then its
 * shape, then whether it's large enough, then TMDB's votes. One uploaded in the backoffice
 * wins a tie: someone chose to add it.
 */
export function fitScore(image: ArtworkCandidate, slot: Slot, language: string): number | null {
  const rule = SLOT_RULES[slot];
  if (image.hidden || !rule.kinds.includes(image.kind)) return null;
  // The apps can't draw TMDB's SVG logos.
  if (image.kind === "logo" && /\.svg$/i.test(image.sourceRef)) return null;
  const lang = language.split("-")[0]!.toLowerCase();
  const own = image.language?.toLowerCase() ?? null;
  const words = own === lang ? "own" : own === "en" ? "english" : own === null ? "none" : "other";
  let text: number;
  if (rule.text === "language") {
    if (words === "other") return null;
    text = { own: 3, english: 2, none: 1, other: 0 }[words];
  } else if (rule.text === "prefer") {
    text = { own: 3, english: 2, none: 1.5, other: 0 }[words];
  } else {
    text = { none: 3, own: 1, english: 0.8, other: 0 }[words];
  }
  const known = !!image.width && !!image.height;
  const shape = rule.aspect === null || !known ? 0.5 : 1 - Math.min(1, (Math.abs(image.width! / image.height! - rule.aspect) / rule.aspect) * 4);
  const size = image.width ? Math.min(1, image.width / rule.minWidth) : 0.5;
  const votes = ((image.voteAverage ?? 0) / 10) * Math.min(1, (image.voteCount ?? 0) / 3);
  return text * 10 + shape * 4 + size * 3 + votes * 2 + (image.source === "upload" ? 1 : 0);
}

/** The best fit for a slot, or null if nothing can be used there. */
export function bestFit<T extends ArtworkCandidate>(images: T[], slot: Slot, language: string): T | null {
  let best: { image: T; score: number } | null = null;
  for (const image of images) {
    const score = fitScore(image, slot, language);
    if (score !== null && (!best || score > best.score)) best = { image, score };
  }
  return best?.image ?? null;
}
