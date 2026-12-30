package com.sehalsein.strata.core.titles

import com.sehalsein.strata.core.model.Candidate
import com.sehalsein.strata.core.model.EpisodeItem
import com.sehalsein.strata.core.model.MovieDetail
import com.sehalsein.strata.core.model.PlaybackTarget
import com.sehalsein.strata.core.model.ShowDetail
import com.sehalsein.strata.core.model.TitleCard
import com.sehalsein.strata.core.model.TitleRef
import com.sehalsein.strata.core.model.TitleType
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.store.ServerStore

/** What Play does for a title: the button's label and what it starts. */
data class PlayChoice(
    /** "Play", "Resume", "Play S1 · E2". */
    val label: String,
    val target: PlaybackTarget,
    /** A source the server found beyond its library; null plays from the library, as the server chooses. */
    val candidateId: String? = null,
    /** For the player: the episode, or the movie's year. */
    val subtitle: String? = null,
)

data class PlayOptions(
    /** Null: nothing to play (or, before [asked], nothing the library alone can). */
    val choice: PlayChoice? = null,
    val sources: List<Candidate> = emptyList(),
    /** Whether the server has been asked what it can play it from. */
    val asked: Boolean = false,
)

/**
 * Works out what Play does, as the Apple apps do: from the library when the title is in it
 * (without asking anything), else from the first source the server finds beyond it.
 */
class Plays(private val store: ServerStore) {
    companion object {
        fun fromLibrary(movie: MovieDetail) = PlayOptions(if (movie.isAvailable) choice(movie, null) else null)

        fun fromLibrary(show: ShowDetail): PlayOptions = PlayOptions(if (show.upNext?.isAvailable == true) choice(show, null) else null)

        private fun choice(movie: MovieDetail, candidateId: String?) =
            PlayChoice(if (movie.resumeMs != null) "Resume" else "Play", movie.target, candidateId, movie.year?.toString())

        private fun choice(show: ShowDetail, candidateId: String?): PlayChoice? {
            val next = show.upNext ?: return null
            return PlayChoice("${if (next.isResume) "Resume" else "Play"} ${next.code}", show.upNextTarget!!, candidateId, next.code)
        }
    }

    suspend fun of(movie: MovieDetail): PlayOptions {
        val found = sources(movie.target, discover = !movie.isAvailable)
        return PlayOptions(fromLibrary(movie).choice ?: found.firstOrNull()?.let { choice(movie, it.id) }, found, asked = true)
    }

    suspend fun of(show: ShowDetail): PlayOptions {
        val next = show.upNext ?: return PlayOptions(asked = true)
        val found = sources(show.upNextTarget!!, discover = !next.isAvailable)
        return PlayOptions(fromLibrary(show).choice ?: found.firstOrNull()?.let { choice(show, it.id) }, found, asked = true)
    }

    /** Null when the server has nothing to play it from. */
    suspend fun of(episode: EpisodeItem, show: TitleRef): PlayChoice? {
        val target = episode.target(show)
        val subtitle = listOf(episode.code, episode.name).filter { it.isNotEmpty() }.joinToString(" · ")
        if (episode.isAvailable) return PlayChoice("Play", target, subtitle = subtitle)
        val first = sources(target, discover = true).firstOrNull() ?: return null
        return PlayChoice("Play", target, first.id, subtitle)
    }

    /** For a card in the hero, as its page would answer. */
    suspend fun of(card: TitleCard): PlayChoice? = when (card.type) {
        TitleType.Movie ->
            if (card.isAvailable) PlayChoice("Play", PlaybackTarget.movie(card.ref), subtitle = card.year?.toString())
            else sources(PlaybackTarget.movie(card.ref), discover = true).firstOrNull()
                ?.let { PlayChoice("Play", PlaybackTarget.movie(card.ref), it.id, card.year?.toString()) }
        TitleType.Show -> quietly { store.request { it.show(card.ref) } }?.let { fromLibrary(it).choice ?: of(it).choice }
    }

    private suspend fun sources(target: PlaybackTarget, discover: Boolean): List<Candidate> = quietly {
        store.request { it.sources(target, discover).items }
    }.orEmpty()

    private suspend fun <T> quietly(work: suspend () -> T): T? = try {
        work()
    } catch (_: StrataException) {
        null
    }
}
