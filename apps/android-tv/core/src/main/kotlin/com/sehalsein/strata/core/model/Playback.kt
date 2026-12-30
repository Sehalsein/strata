package com.sehalsein.strata.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlin.math.roundToInt

/** What to play, and report progress for: a movie, or an episode of a show. */
@Serializable
data class PlaybackTarget(
    /** The movie, or the episode's show. */
    val title: TitleRef,
    val season: Int? = null,
    val episode: Int? = null,
    /** The server's id for the episode. The client looks it up when it's missing. */
    val episodeId: String? = null,
) {
    val isEpisode: Boolean get() = season != null && episode != null

    /** The same movie or episode, whether or not either knows the episode's id. */
    fun isSame(other: PlaybackTarget?) = other != null && title == other.title && season == other.season && episode == other.episode

    fun with(next: NextEpisode) = episode(title, next.season, next.episode, next.id)

    companion object {
        fun movie(title: TitleRef) = PlaybackTarget(title)
        fun episode(show: TitleRef, season: Int, episode: Int, id: String? = null) = PlaybackTarget(show, season, episode, id)
    }
}

/** Something the server can play a title from. The app shows the server's labels as they are. */
@Serializable
data class Candidate(
    val id: String,
    val fileId: Long = 0,
    val provider: Provider = Provider.Linked,
    val name: String = "",
    val size: Long = 0,
    val resolution: Int? = null,
    val source: String? = null,
    val videoCodec: String? = null,
    val hdr: String? = null,
    val audio: List<AudioInfo>? = null,
    val durationMs: Long? = null,
    val probed: Boolean = false,
    val availability: String? = null,
    val label: String? = null,
    val originLabel: String? = null,
    val detail: String? = null,
    val filterTags: List<String>? = null,
    /** The copy this person played last. */
    val picked: Boolean? = null,
) {
    /** Now, shortly after the server fetches it, or once the server has downloaded it. */
    enum class Readiness { Ready, Instant, Download }

    @Serializable
    data class AudioInfo(val codec: String, val channels: Int = 2, val language: String? = null)

    val readiness: Readiness
        get() = when (availability) {
            "cached" -> Readiness.Instant
            "uncached" -> Readiness.Download
            else -> Readiness.Ready
        }
    val displayName: String get() = label ?: name
    val hdrLabel: String?
        get() = when (val h = hdr?.lowercase()) {
            null, "" -> null
            "dv" -> "Dolby Vision"
            "hdr10+" -> "HDR10+"
            "hdr10" -> "HDR10"
            else -> h.uppercase()
        }
    val codecLabel: String?
        get() = when (val c = videoCodec?.lowercase()) {
            null, "" -> null
            "hevc", "h265" -> "HEVC"
            "h264", "avc" -> "H.264"
            else -> c.uppercase()
        }
    val sourceLabel: String?
        get() = when (val s = source?.lowercase()) {
            null, "" -> null
            "remux" -> "Remux"
            "bluray" -> "Blu-ray"
            "web" -> "WEB"
            else -> s.uppercase()
        }
    val specLabels: List<String>
        get() = listOfNotNull(
            Formatting.resolution(resolution), hdrLabel, codecLabel,
            audio?.firstOrNull()?.let { "${codecName(it.codec)} ${channelLayout(it.channels)}" }, sourceLabel,
        )

    /** How a report to the household's admins names this copy. */
    val reportLabel: String get() = listOfNotNull(Formatting.resolution(resolution), source?.uppercase(), hdrLabel).joinToString(" · ").ifEmpty { name }

    companion object {
        fun channelLayout(channels: Int) = when (channels) {
            1 -> "Mono"
            2 -> "Stereo"
            6 -> "5.1"
            7 -> "6.1"
            8 -> "7.1"
            else -> "${channels}ch"
        }

        fun codecName(codec: String) = when (codec.lowercase()) {
            "eac3" -> "Dolby Digital Plus"
            "ac3" -> "Dolby Digital"
            "truehd" -> "Dolby TrueHD"
            "dts" -> "DTS"
            else -> codec.uppercase()
        }
    }
}

internal object Candidates : LossyListSerializer<Candidate>(Candidate.serializer())

@Serializable
data class SourceFilterGroup(val id: String, val title: String, val options: List<Option> = emptyList()) {
    @Serializable
    data class Option(val id: String, val label: String, val count: Int = 0)
}

/** A title's sources, best first, and the filters the server offers for them. */
@Serializable
data class SourceList(
    @Serializable(with = Candidates::class) val items: List<Candidate> = emptyList(),
    val filters: List<SourceFilterGroup> = emptyList(),
) {
    /** The sources with every picked option (group id to option id). */
    fun matching(picked: Map<String, String>): List<Candidate> =
        if (picked.isEmpty()) items else items.filter { it.filterTags.orEmpty().containsAll(picked.values) }
}

/** What this device plays, sent with every play (the server's `capsSchema`). */
@Serializable
data class ClientCaps(
    val containers: List<String>,
    val videoCodecs: List<String>,
    val audioCodecs: List<String>,
    val maxHeight: Int,
    val hdr: List<String>,
    val dvProfiles: List<Int>,
    /** The app reads files itself, so the server hands over the link instead of repackaging. */
    val deviceRemux: Boolean,
)

@Serializable
data class Chapter(val startMs: Long, val title: String? = null)

@Serializable
data class AudioTrack(
    /** The stream's index in the file: sent back as `audioStreamIndex`. */
    val index: Int,
    val codec: String,
    val channels: Int = 2,
    val language: String? = null,
    val title: String? = null,
    val selected: Boolean = false,
) {
    val displayTitle: String
        get() {
            val lang = LanguageName.display(language)
            val head = title?.takeIf { it.isNotEmpty() } ?: lang ?: "Track $index"
            return listOfNotNull(
                head, lang?.takeIf { !head.contains(it, ignoreCase = true) },
                Candidate.channelLayout(channels), Candidate.codecName(codec),
            ).joinToString(" · ")
        }
}

@Serializable
data class SubtitleTrack(
    /** "s<stream index>" inside the file, "x<n>" beside it, "a<n>" from an add-on. */
    val id: String,
    val codec: String = "",
    val language: String? = null,
    val title: String? = null,
    val forced: Boolean = false,
    val isDefault: Boolean = false,
    val external: Boolean = false,
    /** A WebVTT file on the server; null for picture subtitles, and tracks read from the file. */
    val url: String? = null,
    val embedded: Boolean? = null,
    val streamIndex: Int? = null,
    val label: String? = null,
) {
    /** The track's stream in the file, when it's in the file. */
    val fileStreamIndex: Int?
        get() = if (external) null else streamIndex ?: id.takeIf { it.startsWith("s") }?.drop(1)?.toIntOrNull()
    val displayTitle: String
        get() = label?.takeIf { it.isNotEmpty() } ?: buildString {
            append(title?.takeIf { it.isNotEmpty() } ?: LanguageName.display(language) ?: "Track $id")
            if (forced && !contains("forced", ignoreCase = true)) append(" (Forced)")
            if (external) append(" · External")
        }
}

@Serializable
data class NextEpisode(
    val id: String? = null,
    val season: Int,
    val episode: Int,
    val name: String = "",
    val stillUrl: String? = null,
    /** It can play right away. */
    val available: Boolean = false,
) {
    val code: String get() = Formatting.episodeCode(season, episode)
}

/** A part of the title to skip, in media time. */
@Serializable
data class SkipSegment(val kind: Kind, val startMs: Long, val endMs: Long) {
    @Serializable(with = KindSerializer::class)
    enum class Kind { Intro, Recap, Credits, Preview, Other }
}

internal object KindSerializer : KSerializer<SkipSegment.Kind> {
    override val descriptor = PrimitiveSerialDescriptor("SkipSegment.Kind", PrimitiveKind.STRING)
    override fun deserialize(decoder: Decoder): SkipSegment.Kind {
        val name = decoder.decodeString()
        return SkipSegment.Kind.entries.firstOrNull { it.name.equals(name, ignoreCase = true) } ?: SkipSegment.Kind.Other
    }
    override fun serialize(encoder: Encoder, value: SkipSegment.Kind) = encoder.encodeString(value.name.lowercase())
}

/** The answer to a play (`POST /api/v2/playback-sessions`). */
@Serializable
data class PlayResponse(
    val sessionId: String,
    val mode: Mode,
    /** Relative as the server sends it; absolute once `StrataClient.play` returns it. */
    val url: String,
    val remux: RemuxPlan? = null,
    /** Media time at which the stream's start sits: HLS begins at the resume point. */
    val startOffsetMs: Long = 0,
    /** Where to seek once loaded, in stream time. */
    val seekToMs: Long = 0,
    val durationMs: Long = 0,
    val candidate: Candidate,
    /** The server went back to the copy this person played before. */
    val remembered: Boolean? = null,
    val audioTracks: List<AudioTrack> = emptyList(),
    val subtitleTracks: List<SubtitleTrack> = emptyList(),
    /** The subtitle to turn on, as the server decided; null for none. */
    val selectedSubtitleId: String? = null,
    val chapters: List<Chapter> = emptyList(),
    val reasons: List<String> = emptyList(),
    val nextEpisode: NextEpisode? = null,
    val segments: List<SkipSegment>? = null,
) {
    @Serializable
    enum class Mode(val label: String) {
        /** The file as it is. */
        @SerialName("direct") Direct("Direct Play"),
        /** The file's link: the app reads it itself. */
        @SerialName("device") Device("Direct Stream"),
        /** The server repackages a file on its disk as HLS. */
        @SerialName("remux") Remux("Remux (HLS)"),
        @SerialName("transcode") Transcode("Transcode (HLS)");

        val isHls: Boolean get() = this == Remux || this == Transcode
    }

    @Serializable
    data class RemuxPlan(
        /** "copy", or anything else when this device said it can't play the audio's codec. */
        val audio: String = "copy",
        val audioStreamIndex: Int? = null,
        val videoStreamIndex: Int? = null,
        /** Play the HDR10 base layer (Dolby Vision profile 7). */
        val stripDolbyVision: Boolean = false,
    )

    val selectedAudio: AudioTrack? get() = audioTracks.firstOrNull { it.selected } ?: audioTracks.firstOrNull()
}

/** The server is getting a source ready (202): shown as sent, and asked about again until it is. */
@Serializable
data class PreparingStatus(val title: String? = null, val message: String? = null, val progress: Double = 0.0, val etaSeconds: Int? = null) {
    val percentText: String get() = "${(progress.coerceIn(0.0, 1.0) * 100).roundToInt()}%"
    val etaText: String?
        get() = etaSeconds?.takeIf { it > 0 }?.let { if (it < 60) "${it}s left" else Formatting.remaining(it * 1000L) }
}

@Serializable
data class NeedsProbe(val fileId: Long, val url: String)

@Serializable
internal data class NeedsProbeResponse(val needsProbe: NeedsProbe)

sealed interface PlayOutcome {
    data class Started(val response: PlayResponse) : PlayOutcome
    data class Preparing(val status: PreparingStatus) : PlayOutcome
    /** The server can't read files itself: the app reads this one's details, sends them and asks again. */
    data class Probe(val file: NeedsProbe) : PlayOutcome
}

/** A file's details as the app read them, in the server's `mediaInfoSchema`. */
@Serializable
data class MediaInfo(
    val container: String,
    val durationMs: Long,
    val video: Video? = null,
    val audio: List<Audio> = emptyList(),
    val subtitles: List<Subtitle> = emptyList(),
    val chapters: List<Chapter> = emptyList(),
) {
    @Serializable
    data class Video(
        val index: Int, val codec: String, val width: Int, val height: Int, val fps: Double? = null, val bitDepth: Int? = null,
        /** "dv", "hdr10", "hlg", or null. The server wants the field even when it's null. */
        @kotlinx.serialization.EncodeDefault val hdr: String? = null,
        val dvProfile: Int? = null,
    )

    @Serializable
    data class Audio(val index: Int, val codec: String, val channels: Int, val language: String? = null, val title: String? = null, val isDefault: Boolean)

    @Serializable
    data class Subtitle(
        val index: Int, val codec: String, val language: String? = null, val title: String? = null,
        val isDefault: Boolean, val isForced: Boolean, val isText: Boolean,
    )
}

/** What went wrong with a play, for the household's admins. */
@Serializable
data class PlayReport(
    val outcome: Outcome,
    val message: String,
    val attempts: List<Attempt> = emptyList(),
    val appVersion: String? = null,
) {
    @Serializable
    enum class Outcome {
        @SerialName("failed") Failed,
        /** It played, after switching copies or links. */
        @SerialName("recovered") Recovered,
    }

    /** A host name only: links carry keys. */
    @Serializable
    data class Server(val host: String, val error: String)

    @Serializable
    data class Attempt(
        val fileId: Long? = null, val copy: String? = null, val stage: String? = null, val error: String? = null,
        val servers: List<Server> = emptyList(),
    )
}
