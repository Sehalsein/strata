import data from "../data/catalogue.json" with { type: "json" };
import type { Fields } from "./store";
import type { Catalogue, Season, Title, Video } from "./types";

/**
 * The demo's library: what a Strata server would read from its database, from
 * data/catalogue.json instead, with each person's own progress and lists (their record in
 * the store) laid over it. Answers are shaped as the server's /api/v2 ones
 * (apps/server/src/api/routes/v2.ts).
 */
const { titles, videos, people } = data as unknown as Catalogue;

const titleById = new Map(titles.map((t) => [t.id, t]));
const personById = new Map(people.map((p) => [p.id, p]));
const videoByItem = new Map(videos.map((v) => [v.itemId, v]));
const videoByFile = new Map(videos.map((v) => [v.fileId, v]));
/** A show's videos, first episode first. */
const episodesOf = (titleId: string) => videos.filter((v) => v.titleId === titleId).sort((a, b) => a.season! - b.season! || a.episode! - b.episode!);

export type BrowseType = "movie" | "show" | "anime";
const isAnime = (t: Title) => t.page.originalLanguage === "ja";
const browseType = (t: Title): BrowseType => (isAnime(t) ? "anime" : t.page.type);

/** What a kids profile sees. */
const forKids = (t: Title) => /^(G|PG|TV-Y7?|TV-G|TV-PG)$/.test(t.page.certification ?? "") || isAnime(t);

const sized = (url: string | null, size: string) => url?.replace(/\/t\/p\/\w+\//, `/t/p/${size}/`) ?? null;
/** Every title is playable: from somewhere that isn't this server, as a TorBox file is. */
const AVAILABLE = ["link"];

function card({ id, page }: Title) {
  return {
    type: page.type,
    ref: id,
    title: page.title,
    year: page.year,
    overview: page.overview,
    posterUrl: sized(page.posterUrl, "w342"),
    backdropUrl: sized(page.backdropUrl, "w780"),
    rating: page.rating,
    available: AVAILABLE,
  };
}
type Card = ReturnType<typeof card>;

export interface Progress {
  positionMs: number;
  durationMs: number;
  completed: boolean;
  /** When (ms). */
  at: number;
}

// When a play counts as finished, and is worth resuming: as apps/server/src/progress.ts.
const isComplete = (positionMs: number, durationMs: number) => durationMs > 0 && (positionMs / durationMs >= 0.92 || (durationMs >= 20 * 60_000 && durationMs - positionMs <= 180_000));
const isResumable = (p: Progress) => !p.completed && p.positionMs > 5_000 && (p.positionMs >= 60_000 || p.positionMs >= p.durationMs * 0.05);

export const progressOf = (positionMs: number, durationMs: number, at = Date.now()): Progress => ({ positionMs, durationMs, completed: isComplete(positionMs, durationMs), at });

export interface Rail {
  key: string;
  title: string;
  kind: "titles" | "continue";
  style?: "hero";
  items: Card[];
}

const genreId = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** The library as one person sees it. `fields` is their record in the store. */
export class Viewer {
  private readonly library: Title[];

  constructor(
    private readonly fields: Fields,
    isKids: boolean,
  ) {
    this.library = isKids ? titles.filter(forKids) : titles;
  }

  title(id: string): Title | null {
    const title = titleById.get(id);
    return title && this.library.includes(title) ? title : null;
  }

  /** The film or episode's video. */
  video(itemId: string): Video | null {
    const video = videoByItem.get(itemId);
    return video && this.title(video.titleId) ? video : null;
  }

  file(fileId: number): Video | null {
    const video = videoByFile.get(fileId);
    return video ? this.video(video.itemId) : null;
  }

  // MARK: - Rails

  private in(type: BrowseType) {
    return this.library.filter((t) => browseType(t) === type);
  }

  /** Home's (no type), or a tab's. */
  rails(type?: BrowseType): Rail[] {
    const rail = (key: string, title: string, of: Title[]): Rail => ({ key, title, kind: "titles", items: of.map(card) });
    const lists: Record<BrowseType, Rail> = {
      movie: rail("movie:trending", "Popular Movies", this.in("movie")),
      show: rail("show:trending", "Classic TV", this.in("show")),
      anime: rail("anime:trending", "Classic Anime", this.in("anime")),
    };
    const rails = type
      ? [lists[type], ...this.genres(type).flatMap((g) => this.genreRail(type, g.id) ?? []).filter((r) => type === "movie" && r.items.length > 1)]
      : [this.hero(), ...this.personalRails(), lists.movie, lists.show, lists.anime];
    return rails.filter((r) => r.items.length > 0);
  }

  rail(key: string): Rail | null {
    const [type, kind, genre] = key.split(":");
    if (kind === "genre" && genre) return this.genreRail(type as BrowseType, genre);
    return [...this.rails(), ...this.personalRails()].find((r) => r.key === key) ?? null;
  }

  private hero(): Rail {
    const items = this.library
      .filter((t) => !isAnime(t) && t.page.backdropUrl && t.page.logoUrl)
      .slice(0, 6)
      .map((t) => ({ ...card(t), backdropUrl: sized(t.page.backdropUrl, "original"), logoUrl: t.page.logoUrl, eyebrow: t.page.type === "movie" ? "Classic Film" : "Classic TV" }));
    return { key: "home:featured", title: "Featured", kind: "titles", style: "hero", items };
  }

  genres(type: BrowseType) {
    return [...new Set(this.in(type).flatMap((t) => t.page.genres))].sort().map((name) => ({ id: genreId(name), name }));
  }

  genreRail(type: BrowseType, id: string): Rail | null {
    const name = this.genres(type).find((g) => g.id === id)?.name;
    return name ? { key: `${type}:genre:${id}`, title: name, kind: "titles", items: this.in(type).filter((t) => t.page.genres.includes(name)).map(card) } : null;
  }

  // MARK: - Their own

  private progress(itemId: string): Progress | null {
    return (this.fields[`progress:${itemId}`] as Progress | undefined) ?? null;
  }

  private shownProgress(itemId: string) {
    const p = this.progress(itemId);
    return p && { positionMs: p.positionMs, durationMs: p.durationMs, completed: p.completed };
  }

  /** What they've played of these titles, last first. */
  private played() {
    return videos
      .flatMap((video) => {
        const progress = this.progress(video.itemId);
        return progress && this.title(video.titleId) ? [{ video, progress }] : [];
      })
      .sort((a, b) => b.progress.at - a.progress.at);
  }

  private episode(video: Video) {
    const found = titleById.get(video.titleId)!.seasons!.find((s) => s.season === video.season)!.episodes.find((e) => e.id === video.itemId)!;
    return { id: found.id, season: found.season, episode: found.episode, name: found.name, stillUrl: found.stillUrl };
  }

  private playCard(video: Video, positionMs = 0) {
    return { ...card(titleById.get(video.titleId)!), ...(video.season ? { episode: this.episode(video) } : {}), positionMs, durationMs: video.durationMs };
  }

  /** The show's next episode there's a video of. */
  private after(video: Video): Video | null {
    const all = episodesOf(video.titleId);
    return all[all.indexOf(video) + 1] ?? null;
  }

  /** Continue Watching, Up Next and My List: a title is in one of the first two, by what they last played of it. */
  personalRails(): Rail[] {
    const going: Card[] = [];
    const next: Card[] = [];
    const seen = new Set<string>();
    for (const { video, progress } of this.played()) {
      if (seen.has(video.titleId)) continue;
      seen.add(video.titleId);
      if (progress.at <= Number(this.fields[`hidden:${video.titleId}`] ?? 0)) continue;
      const following = progress.completed && video.season ? this.after(video) : null;
      if (isResumable(progress)) going.push(this.playCard(video, progress.positionMs));
      else if (following) next.push(this.playCard(following));
    }
    const rails: Rail[] = [
      { key: "me:continueWatching", title: "Continue Watching", kind: "continue", items: going },
      { key: "me:upNext", title: "Up Next", kind: "continue", items: next },
      { key: "me:watchlist", title: "My List", kind: "titles", items: this.watchlist() },
    ];
    return rails.filter((r) => r.items.length > 0);
  }

  watchlist(): Card[] {
    const at = (t: Title) => Number(this.fields[`list:${t.id}`] ?? 0);
    return this.library.filter((t) => at(t)).sort((a, b) => at(b) - at(a)).map(card);
  }

  history() {
    return this.played()
      .filter(({ progress }) => progress.completed || progress.positionMs >= 60_000)
      .map(({ video, progress }) => ({ ...this.playCard(video, progress.positionMs), completed: progress.completed, watchedAt: new Date(progress.at).toISOString() }));
  }

  /** What stats are made of (apps/server/src/catalog/watchStats.ts). */
  statsRows() {
    return this.played().map(({ video, progress }) => ({ mediaType: video.season ? ("episode" as const) : ("movie" as const), titleId: video.titleId, ...progress, updatedAt: progress.at }));
  }

  // MARK: - Pages

  card(id: string): Card {
    return card(titleById.get(id)!);
  }

  page(title: Title) {
    const { id, page } = title;
    const mine = {
      available: AVAILABLE,
      inWatchlist: this.fields[`list:${id}`] !== undefined,
      myRating: this.fields[`rating:${id}`] ?? null,
      remind: null,
      related: [],
      recommendations: this.library.filter((t) => t !== title && browseType(t) === browseType(title) && t.page.genres.some((g) => page.genres.includes(g))).map(card),
    };
    if (page.type === "movie") return { ...page, ref: id, ...mine, sources: this.sources(this.video(id)!), progress: this.shownProgress(id) };
    const owned = episodesOf(id);
    return {
      ...page,
      ref: id,
      ...mine,
      seasons: page.seasons!.map((s) => {
        const count = owned.filter((v) => v.season === s.season).length;
        return { ...s, episodeCount: count, availableEpisodes: count };
      }),
      upNext: this.upNext(owned),
    };
  }

  /** Where Play starts a show: the episode they're in, else the one after the last they finished, else the first. */
  private upNext(owned: Video[]) {
    const last = this.played().find(({ video }) => owned.includes(video));
    const resuming = last && isResumable(last.progress);
    const video = resuming ? last.video : ((last && (last.progress.completed ? this.after(last.video) : last.video)) ?? owned[0]!);
    return { id: video.itemId, season: video.season, episode: video.episode, positionMs: resuming ? last.progress.positionMs : 0, available: true };
  }

  season(title: Title, number: number) {
    const season: Season | undefined = title.seasons?.find((s) => s.season === number);
    return season ? { ...season, episodes: season.episodes.map((e) => ({ ...e, available: videoByItem.has(e.id) ? AVAILABLE : [], progress: this.shownProgress(e.id) })) } : null;
  }

  person(id: string) {
    const person = personById.get(id);
    if (!person) return null;
    const { credits, ...about } = person;
    const roles = credits.flatMap(({ ref, role }) => {
      const title = this.title(ref);
      return title ? [{ ...card(title), ...(role ? { role } : {}) }] : [];
    });
    return { ...about, movies: roles.filter((c) => c.type === "movie"), shows: roles.filter((c) => c.type === "show") };
  }

  /** By title, then by who's in it, then by what it's about. */
  search(query: string): Card[] {
    const q = query.toLowerCase();
    const has = (text: string) => text.toLowerCase().includes(q);
    const found = (by: (t: Title) => boolean) => this.library.filter(by);
    return [...new Set([...found((t) => has(t.page.title)), ...found((t) => [...t.page.cast, ...t.page.crew].some((p) => has(p.name))), ...found((t) => has(t.page.overview))])].map(card);
  }

  /** "tmdb:movie:992" or a catalogue id, as its ids here. */
  lookup(ref: string, season?: number, episode?: number) {
    const [, type, number] = /^tmdb:(movie|show):(\d+)$/.exec(ref) ?? [];
    const title = number ? this.library.find((t) => t.page.type === type && t.tmdb === Number(number)) : this.title(ref);
    if (!title) return null;
    if (title.page.type === "movie") return { ref: title.id, type: "movie", itemId: title.id };
    if (season === undefined && episode === undefined) return { ref: title.id, type: "show", itemId: null };
    const itemId = title.seasons!.find((s) => s.season === season)?.episodes.find((e) => e.episode === episode)?.id;
    return itemId ? { ref: title.id, type: "show", itemId } : null;
  }

  // MARK: - Playback

  private candidate(video: Video) {
    const { width, height, codec } = video.video;
    const lines = Math.max(height, Math.round((width * 9) / 16));
    const title = titleById.get(video.titleId)!.page;
    const name = video.season ? `${title.title} S${video.season}E${video.episode}` : `${title.title} (${title.year})`;
    return {
      id: `file:${video.fileId}`,
      fileId: video.fileId,
      provider: "link",
      name,
      size: video.size,
      resolution: lines >= 900 ? 1080 : lines >= 650 ? 720 : 480,
      videoCodec: codec,
      hdr: null,
      audio: video.audio.map(({ codec, channels, language }) => ({ codec, channels, language })),
      durationMs: video.durationMs,
      probed: true,
      availability: "ready",
      label: name,
      originLabel: "Library",
      detail: `${Math.round(video.size / 1e6)} MB`,
    };
  }

  /** The copies there are of it: always the one. */
  sources(video: Video) {
    return [this.candidate(video)];
  }

  /**
   * How the app plays it, as the server answers for a TorBox file: the app fetches `url`
   * itself, and comes back for a fresh one when it has run out. That's "device" mode: in
   * "direct" mode the app takes the link as lasting.
   */
  playback(video: Video, url: string) {
    const audio = video.audio[0];
    return {
      url,
      mode: "device",
      remux: { audio: "copy", audioStreamIndex: audio?.index, videoStreamIndex: video.video.index, stripDolbyVision: false },
      durationMs: video.durationMs,
      candidate: this.candidate(video),
      audioTracks: video.audio.map((a) => ({ ...a, selected: a === audio })),
      subtitleTracks: [],
      selectedSubtitleId: null,
      chapters: [],
      segments: [],
    };
  }

  /** Where a play starts, as a real server picks it: where they asked, or where they left off. */
  startAt(video: Video, askedMs?: number) {
    const saved = this.progress(video.itemId);
    const from = askedMs ?? (saved && !saved.completed ? saved.positionMs : 0);
    return Math.max(0, Math.min(from, video.durationMs - 10_000));
  }

  nextEpisode(video: Video) {
    const next = video.season ? this.after(video) : null;
    return next && { ...this.episode(next), available: true };
  }
}

/** What a new visitor has already watched and saved, so every part of the app has something in it. */
export function firstFields(now = Date.now()): Fields {
  const item = (title: string, episode?: number) => {
    const found = titles.find((t) => t.page.title === title);
    return videos.find((v) => v.titleId === found?.id && v.episode === episode)!;
  };
  const HOUR = 3_600_000;
  const at = (video: Video, minutes: number, hoursAgo: number) => [`progress:${video.itemId}`, progressOf(minutes * 60_000, video.durationMs, now - hoursAgo * HOUR)];
  const finished = (video: Video, hoursAgo: number) => at(video, video.durationMs / 60_000, hoursAgo);
  return Object.fromEntries([
    at(item("Sherlock Jr."), 14, 2),
    at(item("Bonanza", 20), 12, 26),
    finished(item("Bonanza", 19), 28),
    at(item("His Girl Friday"), 41, 50),
    finished(item("The Beverly Hillbillies", 1), 74),
    ...["The Beverly Hillbillies", "Detour", "Nosferatu", "The General"].map((title, i) => [`list:${titles.find((t) => t.page.title === title)!.id}`, now - i * HOUR]),
  ]);
}
