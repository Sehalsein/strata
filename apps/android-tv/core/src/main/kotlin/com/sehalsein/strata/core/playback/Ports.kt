package com.sehalsein.strata.core.playback

import com.sehalsein.strata.core.model.ClientCaps
import com.sehalsein.strata.core.model.MediaInfo
import com.sehalsein.strata.core.model.PlayOutcome
import com.sehalsein.strata.core.model.PlayReport
import com.sehalsein.strata.core.model.PlaybackTarget
import com.sehalsein.strata.core.model.SourceList

/** What playing needs of the server. `StrataClient` is the real one. */
interface PlaybackServer {
    suspend fun play(
        target: PlaybackTarget, caps: ClientCaps, candidateId: String? = null, startMs: Long? = null,
        audioStreamIndex: Int? = null, subtitleLanguage: String? = null,
    ): PlayOutcome
    suspend fun sources(target: PlaybackTarget, discover: Boolean = false, refresh: Boolean = false): SourceList
    suspend fun sendMediaInfo(fileId: Long, info: MediaInfo)
    suspend fun refreshLink(sessionId: String): String
    suspend fun stopPlayback(sessionId: String)
    suspend fun waitForPlaylist(url: String)
    suspend fun subtitles(link: String, maxWaitMs: Long = 120_000): String
    suspend fun setPick(target: PlaybackTarget, candidateId: String?)
    suspend fun reportProgress(target: PlaybackTarget, positionMs: Long, durationMs: Long, sessionId: String?)
    suspend fun reportPlay(target: PlaybackTarget, report: PlayReport)

    /** Whether a link is this server's own, as opposed to a file's elsewhere. */
    fun isOwn(link: String): Boolean
}

/** What a player opens. */
data class MediaSource(
    val url: String,
    val isHls: Boolean,
    /** Where to start, in stream time. */
    val startMs: Long,
    /** Play a Dolby Vision file's HDR10 base layer (profile 7). */
    val baseLayerOnly: Boolean = false,
)

/** The device's video player, as [PlaybackEngine] drives it. Times are stream time. `ExoVideoPlayer` is the real one. */
interface VideoPlayer {
    enum class Phase { Idle, Buffering, Ready, Ended }

    interface Listener {
        fun onPhase(phase: Phase)
        /** Asked to run or not, by the engine or the system (another app took the sound, headphones came out). */
        fun onWantsToPlay(wants: Boolean)
        fun onError(error: PlayerError)
    }

    var listener: Listener?
    val phase: Phase
    val positionMs: Long
    /** The stream's own length; 0 when unknown. */
    val lengthMs: Long
    /** How far the stream can be seeked now. */
    val reachMs: Long

    /** The tracks found in what's open: known once it's ready. */
    val audioTracks: List<PlayerTrack>
    val textTracks: List<PlayerTrack>

    fun open(source: MediaSource, play: Boolean)
    fun play()
    fun pause()
    fun seekTo(ms: Long)
    fun stop()
    /** By place in [audioTracks]. */
    fun selectAudio(track: Int)
    /** By place in [textTracks]; null for none. */
    fun selectText(track: Int?)

    /** Reads a file's details from its link, without playing it. */
    suspend fun read(url: String): MediaInfo
}

/** Why the player stopped. */
class PlayerError(val kind: Kind, override val message: String, /** The HTTP status that refused it. */ val status: Int? = null) : Exception(message) {
    enum class Kind {
        /** The file's server answered with an error. */
        Refused,
        /** Nothing answered, or the connection dropped. */
        Unreachable,
        /** The file isn't in a form the player reads. */
        Format,
        /** A decoder here couldn't take it. */
        Decoder,
        Other,
    }
}
