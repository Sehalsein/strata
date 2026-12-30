package com.sehalsein.strata.core.playback

import com.sehalsein.strata.core.model.LanguageName
import com.sehalsein.strata.core.model.MediaInfo

/** An audio or subtitle track as the player found it in the file it's playing. */
data class PlayerTrack(
    /** The file's own number for the track, as the player gives it ("2", "0:2"). */
    val id: String?,
    val mime: String?,
    val language: String?,
    val channels: Int? = null,
)

/** A stream in the server's list for the file: ffprobe's index and language. */
data class FileStream(val index: Int, val language: String?)

/**
 * Finds the player's track for one of the server's streams. The server names streams by
 * ffprobe's index and the player by the file's own track numbers, and the player leaves out
 * tracks of kinds it can't read, so the two lists don't always line up.
 */
object FileTracks {
    fun find(index: Int, streams: List<FileStream>, tracks: List<PlayerTrack>): Int? {
        val at = streams.indexOfFirst { it.index == index }
        if (at < 0) return null
        // The same streams in the same order.
        if (streams.size == tracks.size) return at
        val wanted = LanguageName.normalized(streams[at].language) ?: "und"
        fun language(track: PlayerTrack) = LanguageName.normalized(track.language) ?: "und"
        // Matroska and MP4 number tracks from 1, in ffprobe's order.
        tracks.indexOfFirst { number(it.id) == index + 1 && language(it) == wanted }.takeIf { it >= 0 }?.let { return it }
        val sameServer = streams.filter { (LanguageName.normalized(it.language) ?: "und") == wanted }
        val samePlayer = tracks.withIndex().filter { language(it.value) == wanted }
        // Counting the same language only: right when that language has all its tracks.
        return if (sameServer.size == samePlayer.size) samePlayer[sameServer.indexOfFirst { it.index == index }].index else null
    }

    private fun number(id: String?): Int? = id?.substringAfterLast(':')?.toIntOrNull()
}

/** One stream as the app read it from a file's header, for a server that can't read files. */
data class ReadStream(
    val id: String?,
    val kind: Kind,
    val mime: String?,
    /** The RFC 6381 string ("dvhe.05.06"). */
    val codecs: String? = null,
    val language: String? = null,
    val title: String? = null,
    val width: Int = 0,
    val height: Int = 0,
    val fps: Double? = null,
    val bitDepth: Int? = null,
    /** "hdr10" or "hlg", from the colour transfer. */
    val hdr: String? = null,
    val channels: Int = 0,
    val isDefault: Boolean = false,
    val isForced: Boolean = false,
) {
    enum class Kind { Video, Audio, Text }
}

/** Puts what the app read from a file in the words the server's ffprobe would use. */
object MediaInfoReader {
    fun build(url: String, containerMime: String?, durationMs: Long, streams: List<ReadStream>): MediaInfo {
        // ffprobe's indexes are the file's track numbers less one, in Matroska and MP4 as muxers
        // write them. When the numbers don't look like that, the order has to do.
        val numbers = streams.map { it.id?.substringAfterLast(':')?.toIntOrNull() }
        val numbered = numbers.all { it != null && it in 1..512 } && numbers.toSet().size == numbers.size
        val indexed = streams.mapIndexed { i, s -> (if (numbered) numbers[i]!! - 1 else i) to s }
        return MediaInfo(
            container = container(containerMime, url),
            durationMs = durationMs.coerceAtLeast(0),
            video = indexed.firstOrNull { it.second.kind == ReadStream.Kind.Video }?.let { (index, s) ->
                val dolby = dolbyVisionProfile(s)
                MediaInfo.Video(
                    index = index,
                    codec = if (dolby != null) dolbyVisionCodec(s.codecs) else codec(s.mime),
                    width = s.width, height = s.height, fps = s.fps, bitDepth = s.bitDepth ?: if (dolby != null || s.hdr != null) 10 else 8,
                    hdr = if (dolby != null) "dv" else s.hdr, dvProfile = dolby,
                )
            },
            audio = indexed.filter { it.second.kind == ReadStream.Kind.Audio }.map { (index, s) ->
                MediaInfo.Audio(index, codec(s.mime), s.channels.takeIf { it > 0 } ?: 2, language(s), s.title?.take(256), s.isDefault)
            },
            subtitles = indexed.filter { it.second.kind == ReadStream.Kind.Text }.map { (index, s) ->
                val codec = codec(s.mime)
                MediaInfo.Subtitle(index, codec, language(s), s.title?.take(256), s.isDefault, s.isForced, isText = codec !in PICTURES)
            },
        )
    }

    private fun language(s: ReadStream) = s.language?.takeIf { it.isNotEmpty() && it != "und" }?.take(16)

    private fun container(mime: String?, url: String): String {
        val extension = url.substringBefore('?').substringBefore('#').substringAfterLast('/').substringAfterLast('.', "").lowercase()
        return when {
            mime?.contains("webm") == true -> if (extension == "mkv") "mkv" else "webm"
            mime?.contains("matroska") == true -> "mkv"
            mime == "video/mp2t" -> "ts"
            mime?.contains("mp4") == true || mime?.contains("quicktime") == true -> if (extension == "mov") "mov" else "mp4"
            else -> extension.ifEmpty { "unknown" }.take(32)
        }
    }

    /** "dvhe.08.06" is profile 8. */
    private fun dolbyVisionProfile(s: ReadStream): Int? =
        if (s.mime != "video/dolby-vision") null else s.codecs?.split('.')?.getOrNull(1)?.toIntOrNull() ?: 0

    private fun dolbyVisionCodec(codecs: String?) = when {
        codecs == null -> "hevc"
        codecs.startsWith("dav1") -> "av1"
        codecs.startsWith("dva") -> "h264"
        else -> "hevc"
    }

    private val PICTURES = setOf("hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle")
    private val NAMES: Map<String, String> = buildMap {
        (DeviceProfile.VIDEO + DeviceProfile.AUDIO).forEach { (name, mime) -> put(mime, name) }
        putAll(
            mapOf(
                "audio/mpeg-L2" to "mp2", "audio/eac3-joc" to "eac3", "audio/ac4" to "ac4", "audio/raw" to "pcm_s16le",
                "audio/vnd.dts.hd" to "dts", "audio/vnd.dts.hd;profile=lbr" to "dts", "audio/vnd.dts.uhd;profile=p2" to "dts",
                "application/x-subrip" to "subrip", "text/x-ssa" to "ass", "text/vtt" to "webvtt", "application/x-quicktime-tx3g" to "mov_text",
                "application/x-mp4-vtt" to "webvtt", "application/pgs" to "hdmv_pgs_subtitle", "application/vobsub" to "dvd_subtitle",
                "application/dvbsubs" to "dvb_subtitle", "video/wvc1" to "vc1",
            ),
        )
    }

    private fun codec(mime: String?): String = NAMES[mime] ?: mime?.substringAfter('/')?.take(32) ?: "unknown"
}
