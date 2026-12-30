package com.sehalsein.strata.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** The episode on a Continue Watching or Up Next card. */
@Serializable
data class EpisodeRef(val id: String? = null, val season: Int, val episode: Int, val name: String = "", val stillUrl: String? = null) {
    val code: String get() = Formatting.episodeCode(season, episode)
}

/** A title on Home, Movies, Shows, Search or My List. */
@Serializable
data class TitleCard(
    val type: TitleType,
    @SerialName("ref") val titleId: String,
    val title: String,
    val year: Int? = null,
    val overview: String? = null,
    val posterUrl: String? = null,
    val backdropUrl: String? = null,
    val rating: Double? = null,
    val available: List<Provider> = emptyList(),
    val episode: EpisodeRef? = null,
    val positionMs: Long? = null,
    val durationMs: Long? = null,
    /** On a person's page: the character they played, or their job. */
    val role: String? = null,
    /** In the hero: why it's featured. */
    val eyebrow: String? = null,
    /** A short label from the server, shown as is. */
    val badge: String? = null,
    val logoUrl: String? = null,
) {
    val ref: TitleRef get() = TitleRef(titleId, type)

    /** Unique in a rail: cards for two episodes of one show stay apart. */
    val key: String get() = episode?.let { "$titleId-s${it.season}e${it.episode}" } ?: "$type:$titleId"
    val isAvailable: Boolean get() = available.isNotEmpty()

    /** 0..1 on a card that has been started; null otherwise. */
    val progressFraction: Float?
        get() {
            val position = positionMs ?: return null
            val duration = durationMs ?: return null
            return if (position > 0 && duration > 0) Formatting.fraction(position, duration) else null
        }
    val remainingText: String? get() = durationMs?.takeIf { it > 0 }?.let { Formatting.remaining(it - (positionMs ?: 0)) }

    /** What playing this card starts: its episode, or the movie. Null for a show without an episode. */
    val playbackTarget: PlaybackTarget?
        get() = when (type) {
            TitleType.Movie -> PlaybackTarget.movie(ref)
            TitleType.Show -> episode?.let { PlaybackTarget.episode(ref, it.season, it.episode, it.id) }
        }
}

internal object TitleCards : LossyListSerializer<TitleCard>(TitleCard.serializer())

@Serializable
data class Shelf(
    /** The server's key for the rail ("movie:trending"): what opens it in full. */
    val key: String,
    val title: String,
    val kind: Kind = Kind.Titles,
    val style: String? = null,
    @Serializable(with = TitleCards::class) val items: List<TitleCard> = emptyList(),
) {
    @Serializable
    enum class Kind {
        /** Cards carry progress and episodes. */
        @SerialName("continue") Continue,
        @SerialName("titles") Titles,
    }

    val isHero: Boolean get() = style == "hero" || key == FEATURED

    /** This person's own rail: it changes as they watch. */
    val isPersonal: Boolean get() = key.startsWith("me:")

    companion object {
        const val FEATURED = "home:featured"
        const val CONTINUE_WATCHING = "me:continueWatching"
        const val UP_NEXT = "me:upNext"
        const val WATCHLIST = "me:watchlist"
    }
}

internal object Shelves : LossyListSerializer<Shelf>(Shelf.serializer())

/** What a tab of the catalogue is about. */
enum class BrowseType(val wire: String, val label: String) { Movie("movie", "Movies"), Show("show", "Shows"), Anime("anime", "Anime") }

@Serializable
data class Genre(val id: String, val name: String)

@Serializable
data class CastMember(
    @SerialName("id") val personId: String? = null,
    val name: String,
    val character: String? = null,
    val profileUrl: String? = null,
)

@Serializable
data class PersonDetail(
    val id: String,
    val name: String,
    val biography: String? = null,
    val birthday: String? = null,
    val deathday: String? = null,
    val placeOfBirth: String? = null,
    val knownFor: String? = null,
    val profileUrl: String? = null,
    @Serializable(with = TitleCards::class) val movies: List<TitleCard> = emptyList(),
    @Serializable(with = TitleCards::class) val shows: List<TitleCard> = emptyList(),
)

/** IMDb (0 to 10) and Rotten Tomatoes (0 to 100), where the server has them. */
@Serializable
data class ExternalRatings(val imdb: Double? = null, val rottenTomatoes: Int? = null)

@Serializable
data class MovieDetail(
    @SerialName("ref") val titleId: String,
    val title: String,
    val tagline: String? = null,
    val overview: String = "",
    val year: Int? = null,
    val releaseDate: String? = null,
    val runtimeMinutes: Int? = null,
    val genres: List<String> = emptyList(),
    val rating: Double? = null,
    val ratings: ExternalRatings? = null,
    val certification: String? = null,
    val posterUrl: String? = null,
    val backdropUrl: String? = null,
    val logoUrl: String? = null,
    val cast: List<CastMember> = emptyList(),
    val directors: List<String> = emptyList(),
    @Serializable(with = TitleCards::class) val related: List<TitleCard> = emptyList(),
    @Serializable(with = TitleCards::class) val recommendations: List<TitleCard> = emptyList(),
    val available: List<Provider> = emptyList(),
    val sources: List<Candidate> = emptyList(),
    val progress: WatchProgress? = null,
    val inWatchlist: Boolean = false,
) {
    val ref: TitleRef get() = TitleRef(titleId, TitleType.Movie)
    val target: PlaybackTarget get() = PlaybackTarget.movie(ref)
    val isAvailable: Boolean get() = available.isNotEmpty()
    val resumeMs: Long? get() = progress?.takeIf { it.isResumable }?.positionMs
}

@Serializable
data class SeasonSummary(
    val season: Int,
    val name: String,
    val episodeCount: Int = 0,
    val airDate: String? = null,
    val posterUrl: String? = null,
    val availableEpisodes: Int = 0,
) {
    val isSpecials: Boolean get() = season == 0
}

/** Where a show's Play goes: the episode in progress, else the next unwatched one. */
@Serializable
data class UpNext(val id: String? = null, val season: Int, val episode: Int, val positionMs: Long = 0, val available: Boolean? = null) {
    val code: String get() = Formatting.episodeCode(season, episode)
    val isAvailable: Boolean get() = available == true
    val isResume: Boolean get() = positionMs > 0
}

@Serializable
data class ShowDetail(
    @SerialName("ref") val titleId: String,
    val title: String,
    val tagline: String? = null,
    val overview: String = "",
    val year: Int? = null,
    val firstAirDate: String? = null,
    val lastAirDate: String? = null,
    val status: String? = null,
    val genres: List<String> = emptyList(),
    val rating: Double? = null,
    val ratings: ExternalRatings? = null,
    val certification: String? = null,
    val posterUrl: String? = null,
    val backdropUrl: String? = null,
    val logoUrl: String? = null,
    val cast: List<CastMember> = emptyList(),
    val seasons: List<SeasonSummary> = emptyList(),
    @Serializable(with = TitleCards::class) val related: List<TitleCard> = emptyList(),
    @Serializable(with = TitleCards::class) val recommendations: List<TitleCard> = emptyList(),
    val available: List<Provider> = emptyList(),
    val upNext: UpNext? = null,
    val inWatchlist: Boolean = false,
) {
    val ref: TitleRef get() = TitleRef(titleId, TitleType.Show)

    /** "2019–2023", "2020–" while it's running, or just the first year. */
    val yearRangeText: String?
        get() {
            val start = year ?: return null
            if (status == "Returning Series" || status == "In Production") return "$start–"
            val end = lastAirDate?.take(4)?.toIntOrNull()
            return if (end != null && end != start) "$start–$end" else "$start"
        }

    /** Regular seasons first, specials last. */
    val orderedSeasons: List<SeasonSummary> get() = seasons.filterNot { it.isSpecials } + seasons.filter { it.isSpecials }

    /** The season the page opens on: Up Next's, else the first. */
    val openingSeason: Int? get() = upNext?.season ?: orderedSeasons.firstOrNull()?.season
    val upNextTarget: PlaybackTarget? get() = upNext?.let { PlaybackTarget.episode(ref, it.season, it.episode, it.id) }
}

@Serializable
data class EpisodeItem(
    @SerialName("id") val episodeId: String? = null,
    val season: Int,
    val episode: Int,
    val name: String = "",
    val overview: String = "",
    val airDate: String? = null,
    val runtimeMinutes: Int? = null,
    val stillUrl: String? = null,
    val rating: Double? = null,
    val imdbRating: Double? = null,
    val available: List<Provider> = emptyList(),
    val progress: WatchProgress? = null,
) {
    val code: String get() = Formatting.episodeCode(season, episode)
    val isAvailable: Boolean get() = available.isNotEmpty()
    val isWatched: Boolean get() = progress?.completed == true
    val progressFraction: Float? get() = progress?.takeIf { !it.completed && it.positionMs > 0 }?.fraction
    fun target(show: TitleRef) = PlaybackTarget.episode(show, season, episode, episodeId)
}

@Serializable
data class SeasonDetail(
    val season: Int,
    val name: String = "",
    val overview: String = "",
    val airDate: String? = null,
    val posterUrl: String? = null,
    val episodes: List<EpisodeItem> = emptyList(),
)
