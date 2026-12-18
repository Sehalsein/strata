import type { ParsedName } from "../../media/parse";
import { diceCoefficient, normalize, type MatchResult } from "../matcher";
import type { Tmdb } from "../tmdb";
import type { CatalogueIds } from "../store/ids";
import type { Anilist, AnilistMedia } from "./anilist";
import type { AnimeEntry, AnimeIds } from "./ids";
import type { Kitsu } from "./kitsu";

/**
 * Matches anime-style file names ("[Group] Sousou no Frieren - 12") to catalogue titles:
 * AniList finds the anime from its (usually romaji) title, and its entry (a season or cour)
 * is where the catalogue has it: its episode is numbered from where the entry starts in
 * the show. A season in the name ("S2 - 03") is the entry the anime id list says is that
 * season; Kitsu's search stands in when AniList can't answer.
 */
export class AnimeMatcher {
  constructor(
    private readonly anilist: Anilist,
    private readonly ids: AnimeIds,
    private readonly tmdb: Tmdb,
    private readonly catalogue: CatalogueIds,
    private readonly kitsu?: Kitsu,
  ) {}

  async match(parsed: ParsedName): Promise<MatchResult | null> {
    await this.ids.ready();
    let anilistDown: unknown = null;
    const found = await this.anilist.search(parsed.title).catch((err) => ((anilistDown = err), [] as AnilistMedia[]));
    const media = pickAnime(found, parsed);
    let anilistId = media?.id;
    let entry = media ? this.ids.anilist(media.id) : undefined;
    // AniList down or without a result: Kitsu's search, through its ids.
    if (!media && this.kitsu) {
      const kitsuMedia = pickAnime(await this.kitsu.search(parsed.title).catch(() => []), parsed);
      entry = kitsuMedia ? this.ids.kitsu(kitsuMedia.id) : undefined;
      anilistId = entry?.anilistId;
    }
    if (!anilistId) {
      if (anilistDown) throw anilistDown;
      // Only Kitsu knows it, and the id list has no AniList id for it: TMDB's title, as the list places it.
      return entry ? this.matchTmdb(parsed, entry) : null;
    }
    // A season in the name: that season's entry.
    if (parsed.season !== undefined && entry?.tmdbTv) {
      const forSeason = this.ids.show(entry.tmdbTv).find((e) => e.tvdbSeason === parsed.season && e.anilistId);
      if (forSeason) anilistId = forSeason.anilistId!;
    }
    const place = await this.catalogue.anilist(this.tmdb, anilistId);
    const type = (await this.catalogue.types([place.titleId])).get(place.titleId) ?? "show";
    if (parsed.episode === undefined || type === "movie") return { titleId: place.titleId, type };
    return { titleId: place.titleId, type, ...(await this.catalogue.placeEpisode(place, parsed.episode)) };
  }

  /** The TMDB title an id-list entry maps to, numbered as the catalogue numbers it. */
  private async matchTmdb(parsed: ParsedName, entry: AnimeEntry): Promise<MatchResult | null> {
    if (parsed.episode === undefined) return entry.tmdbMovie ? { titleId: await this.catalogue.tmdb(this.tmdb, "movie", entry.tmdbMovie), type: "movie" } : null;
    if (!entry.tmdbTv) return null;
    const titleId = await this.catalogue.tmdb(this.tmdb, "show", entry.tmdbTv);
    const show = await this.tmdb.show(entry.tmdbTv);
    const seasons = show.seasons.filter((s) => s.season_number > 0).map((s) => ({ season: s.season_number, episodes: s.episode_count }));
    // The list places entries in TMDB's seasons; the catalogue's may be the release seasons.
    const layout = await this.catalogue.layout(titleId);
    const ours = (e: AnimeEntry): AnimeEntry => {
      const first = layout && e.tmdbSeason !== undefined ? layout.place(e.tmdbSeason, e.tmdbOffset + 1) : null;
      return first ? { ...e, tmdbSeason: first.season, tmdbOffset: first.episode - 1 } : e;
    };
    const at = resolveEpisode(this.ids.show(entry.tmdbTv).map(ours), ours(entry), parsed.season, parsed.episode, seasons);
    return { titleId, type: "show", season: at.season, episode: at.episode };
  }
}

/** The AniList result whose romaji, English or alternative title best matches. */
export function pickAnime(results: AnilistMedia[], parsed: ParsedName): AnilistMedia | null {
  const wanted = normalize(parsed.title);
  const wantMovie = parsed.episode === undefined;
  let best: { media: AnilistMedia; score: number } | null = null;
  results.forEach((media, rank) => {
    const names = [media.title.romaji, media.title.english, ...(media.synonyms ?? [])].filter((n): n is string => !!n).map(normalize);
    const similarity = Math.max(0, ...names.map((n) => (n === wanted ? 1 : diceCoefficient(n, wanted))));
    if (similarity < 0.6) return;
    let score = similarity * 10 - rank * 0.3;
    if (wantMovie !== (media.format === "MOVIE")) score -= 2;
    if (parsed.year && media.seasonYear) score += media.seasonYear === parsed.year ? 2 : -1;
    if (!best || score > best.score) best = { media, score };
  });
  return (best as { media: AnilistMedia } | null)?.media ?? null;
}

/**
 * Translates a release's episode to the show's season/episode (the entries placed as the
 * catalogue numbers its seasons, and `tmdbSeasons` its seasons' lengths):
 * 1. "S2 - 03": the entry for that (TVDB) season gives the TMDB season and offset.
 * 2. "- 12": the matched entry's TMDB season and offset, if the episode fits in it.
 * 3. Otherwise the number is absolute ("One Piece - 1122"): walk TMDB's seasons.
 */
export function resolveEpisode(
  entries: AnimeEntry[],
  matched: AnimeEntry,
  season: number | undefined,
  episode: number,
  tmdbSeasons: { season: number; episodes: number }[],
): { season: number; episode: number } {
  const fits = (s: number, e: number) => {
    const known = tmdbSeasons.find((x) => x.season === s);
    return !known || known.episodes === 0 || e <= known.episodes;
  };

  if (season !== undefined) {
    const forSeason = entries.find((e) => e.tvdbSeason === season && e.tmdbSeason !== undefined);
    if (forSeason) return { season: forSeason.tmdbSeason!, episode: forSeason.tmdbOffset + episode };
    return { season, episode };
  }

  if (matched.tmdbSeason !== undefined && fits(matched.tmdbSeason, matched.tmdbOffset + episode)) {
    return { season: matched.tmdbSeason, episode: matched.tmdbOffset + episode };
  }

  let remaining = episode;
  for (const s of [...tmdbSeasons].sort((a, b) => a.season - b.season)) {
    if (s.episodes > 0 && remaining <= s.episodes) return { season: s.season, episode: remaining };
    remaining -= s.episodes;
  }
  return { season: matched.tmdbSeason ?? 1, episode };
}
