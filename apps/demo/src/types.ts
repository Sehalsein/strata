/** The shape of data/catalogue.json (scripts/snapshot.ts writes it). */
export interface Catalogue {
  titles: Title[];
  videos: Video[];
  people: PersonPage[];
}

export interface Title {
  /** Its catalogue id: what the apps call it. */
  id: string;
  /** TMDB's, for links that name it. */
  tmdb?: number;
  /** Its page as a Strata server answers it, without what depends on the person or the library. */
  page: TitlePage;
  /** A show's seasons that have something to play. */
  seasons?: Season[];
}

/** The parts of a title's page the demo reads; the rest is passed on as it is. */
export interface TitlePage {
  type: "movie" | "show";
  title: string;
  year: number | null;
  overview: string;
  genres: string[];
  rating?: number;
  certification?: string | null;
  originalLanguage: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  logoUrl: string | null;
  cast: { id: string | null; name: string }[];
  crew: { id: string | null; name: string }[];
  seasons?: { season: number; availableEpisodes: number }[];
}

export interface Season {
  season: number;
  episodes: { id: string; season: number; episode: number; name: string; stillUrl: string | null }[];
}

export interface Video {
  fileId: number;
  titleId: string;
  /** What's watched: the film's id, or the episode's. */
  itemId: string;
  season?: number;
  episode?: number;
  /** A public https address, or the file's key in the bucket. */
  source: string;
  size: number;
  durationMs: number;
  video: { index: number; codec: string; width: number; height: number };
  audio: { index: number; codec: string; channels: number; language?: string }[];
}

export interface PersonPage {
  id: string;
  name: string;
  /** Their titles in the demo. */
  credits: { ref: string; role?: string }[];
}
