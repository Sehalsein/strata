import type * as React from "react";
import type { CatalogueImage, CatalogueKind, CatalogueSource, ImageKind } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

export const SOURCE_LABEL: Record<CatalogueSource, string> = { tmdb: "TMDB", anilist: "AniList", kitsu: "Kitsu", manual: "By hand" };
/** Links details are fetched from, and whose source each one fills. */
export const FETCHED_LINKS: Record<string, Exclude<CatalogueSource, "manual">> = { tmdb_movie: "tmdb", tmdb_show: "tmdb", anilist: "anilist", kitsu: "kitsu" };
/** "TMDB, AniList and Kitsu". */
export const listOf = (names: string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
export const KIND_LABEL: Record<CatalogueKind, string> = { movie: "Movie", show: "Show" };

export function SourceBadge({ source }: { source: CatalogueSource }) {
  return (
    <Badge variant={source === "manual" ? "accent" : "outline"} className="font-mono text-[0.7rem] uppercase">
      {SOURCE_LABEL[source]}
    </Badge>
  );
}

export const yearOf = (date: string | null | undefined) => (date ? date.slice(0, 4) : null);

/** Where a link goes on its site. */
export const PROVIDERS: Record<string, { label: string; url?: (id: string) => string }> = {
  tmdb_movie: { label: "TMDB (movie)", url: (id) => `https://www.themoviedb.org/movie/${id}` },
  tmdb_show: { label: "TMDB (show)", url: (id) => `https://www.themoviedb.org/tv/${id}` },
  // "show:season" or "show:season:first episode": a stretch of TMDB's season, set with the season grouping.
  tmdb_season: {
    label: "TMDB (season)",
    url: (id) => {
      const [show, season, from] = id.split(":");
      return `https://www.themoviedb.org/tv/${show}/season/${season}${from ? `/episode/${from}` : ""}`;
    },
  },
  imdb: { label: "IMDb", url: (id) => `https://www.imdb.com/title/${id}/` },
  tvdb: { label: "TheTVDB", url: (id) => `https://thetvdb.com/dereferrer/series/${id}` },
  anilist: { label: "AniList", url: (id) => `https://anilist.co/anime/${id}` },
  kitsu: { label: "Kitsu", url: (id) => `https://kitsu.app/anime/${id}` },
  mal: { label: "MyAnimeList", url: (id) => `https://myanimelist.net/anime/${id}` },
  anidb: { label: "AniDB", url: (id) => `https://anidb.net/anime/${id}` },
};

export const IMAGE_KIND_LABEL: Record<ImageKind, string> = {
  poster: "Poster",
  backdrop: "Backdrop",
  logo: "Logo",
  banner: "Banner",
  still: "Still",
  profile: "Profile",
};

/** A picture's shape, from its size or, unknown, from what kind it is. */
export function aspectOf(image: Pick<CatalogueImage, "width" | "height" | "kind">): number {
  if (image.width && image.height) return image.width / image.height;
  if (image.kind === "poster") return 2 / 3;
  if (image.kind === "banner") return 5.4;
  if (image.kind === "logo") return 3;
  return 16 / 9;
}

/** CSS object-position for a picture's focus point (the middle when it has none). */
export const focusPosition = (image: Pick<CatalogueImage, "focusX" | "focusY">) => `${Math.round((image.focusX ?? 0.5) * 100)}% ${Math.round((image.focusY ?? 0.5) * 100)}%`;

/** A checkerboard behind logos, so transparent ones read on any theme. */
export const CHECKER = "bg-[repeating-conic-gradient(#0000_0_25%,#8882_0_50%)] bg-[length:16px_16px]";

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "placeholder:text-muted-foreground dark:bg-input/30 border-input min-h-24 w-full min-w-0 rounded-md border bg-transparent px-3 py-2 text-base shadow-xs transition-[color,box-shadow] outline-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]",
        "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
        className,
      )}
      {...props}
    />
  );
}

/** The catalogue's page for a title. */
export const titleHref = (id: string) => `/backoffice/catalogue/${id}`;
