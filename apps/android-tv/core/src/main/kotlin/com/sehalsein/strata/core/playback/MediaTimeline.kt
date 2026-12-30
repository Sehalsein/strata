package com.sehalsein.strata.core.playback

import com.sehalsein.strata.core.model.PlayResponse

/**
 * Converts between media time (where in the title) and stream time (the player's clock).
 * They're the same for a file. The server's HLS starts at the resume point, so its stream's
 * start sits at [startOffsetMs], and its playlist grows as ffmpeg works.
 */
data class MediaTimeline(val startOffsetMs: Long, val durationMs: Long, val isHls: Boolean) {
    constructor(play: PlayResponse) : this(play.startOffsetMs, play.durationMs, play.mode.isHls)

    fun clamp(mediaMs: Long): Long = mediaMs.coerceAtLeast(0).let { if (durationMs > 0) it.coerceAtMost(durationMs) else it }

    fun toMedia(streamMs: Long): Long = clamp(startOffsetMs + streamMs)

    sealed interface Seek {
        data class InPlace(val streamMs: Long) : Seek
        /** Outside what the stream can reach: the server starts a new one there. */
        data class Restart(val mediaMs: Long) : Seek
    }

    /** How to reach [mediaMs], when the stream so far reaches [reachMs] (stream time; 0 for not at all). */
    fun seek(mediaMs: Long, reachMs: Long, toleranceMs: Long = 2_000): Seek {
        val target = clamp(mediaMs)
        if (!isHls) return Seek.InPlace(target)
        val stream = target - startOffsetMs
        if (stream < -500 || reachMs <= 0 || stream > reachMs + toleranceMs) return Seek.Restart(target)
        return Seek.InPlace(stream.coerceIn(0, reachMs))
    }
}
