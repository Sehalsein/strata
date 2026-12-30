package com.sehalsein.strata.core.playback

import com.sehalsein.strata.core.model.ClientCaps

/**
 * What this device said it can play, by MIME type, as Android's decoders, its HDMI output and
 * its display report it. [caps] puts that in the server's words (ffprobe's codec names).
 */
data class DeviceProfile(
    /** Video MIME types with a decoder. */
    val videoMimes: Set<String>,
    /** Audio MIME types with a decoder, or that the HDMI output takes as they are. */
    val audioMimes: Set<String>,
    /** The tallest picture a decoder takes, for the codecs 4K comes in. */
    val maxHeight: Int,
    /** "hdr10", "hlg", "dv": what the display shows. */
    val hdr: Set<String> = emptySet(),
    /** Dolby Vision profiles a decoder takes, when the display shows Dolby Vision. */
    val dolbyVisionProfiles: Set<Int> = emptySet(),
) {
    fun caps(): ClientCaps = ClientCaps(
        // What ExoPlayer reads. Others go to the server to repackage (see [repackaged]).
        containers = listOf("mp4", "mov", "m4v", "mkv", "webm", "ts"),
        videoCodecs = VIDEO.filterValues { it in videoMimes }.keys.toList(),
        audioCodecs = AUDIO.filterValues { it in audioMimes }.keys.toList() + PCM,
        maxHeight = maxHeight,
        hdr = listOf("hdr10", "hlg", "dv").filter { it in hdr },
        dvProfiles = dolbyVisionProfiles.sorted(),
        deviceRemux = true,
    )

    companion object {
        /** ffprobe's name to Android's MIME type. */
        val VIDEO = linkedMapOf(
            "h264" to "video/avc",
            "hevc" to "video/hevc",
            "av1" to "video/av01",
            "vp9" to "video/x-vnd.on2.vp9",
            "vp8" to "video/x-vnd.on2.vp8",
            "mpeg2video" to "video/mpeg2",
            "mpeg4" to "video/mp4v-es",
        )
        val AUDIO = linkedMapOf(
            "aac" to "audio/mp4a-latm",
            "ac3" to "audio/ac3",
            "eac3" to "audio/eac3",
            "truehd" to "audio/true-hd",
            "dts" to "audio/vnd.dts",
            "mp3" to "audio/mpeg",
            "flac" to "audio/flac",
            "alac" to "audio/alac",
            "opus" to "audio/opus",
            "vorbis" to "audio/vorbis",
        )
        /** ExoPlayer plays these without a decoder. */
        private val PCM = listOf("pcm_s16le", "pcm_s24le")

        /** The server repackages the file as HLS, converting audio this device can't play. Its own disk's files only. */
        fun repackaged(caps: ClientCaps) = caps.copy(containers = emptyList(), deviceRemux = false)

        /** The server re-encodes the video as H.264, at 1080p at most: for a file a decoder here choked on. */
        fun transcoded(caps: ClientCaps) =
            caps.copy(containers = emptyList(), videoCodecs = emptyList(), maxHeight = minOf(caps.maxHeight, 1080), deviceRemux = false)
    }
}
