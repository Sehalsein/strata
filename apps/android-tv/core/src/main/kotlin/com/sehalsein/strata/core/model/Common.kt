package com.sehalsein.strata.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonNull
import java.util.Locale
import kotlin.math.roundToInt

/** The one JSON configuration: fields this app doesn't know are ignored, absent ones are null. */
val StrataJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
    encodeDefaults = true
}

@Serializable
enum class TitleType {
    @SerialName("movie") Movie,
    @SerialName("show") Show;

    val label: String get() = if (this == Movie) "Movie" else "Show"
}

/** Which title: its catalogue id as the server names it, and whether it's a movie or a show. */
@Serializable
data class TitleRef(val id: String, val type: TitleType)

/**
 * Where a file in the library is kept: on the server's own disks, or somewhere it links to.
 * Shown the same ("Library"), but only a local file can be repackaged by the server.
 */
@Serializable(with = ProviderSerializer::class)
enum class Provider { Local, Linked }

internal object ProviderSerializer : KSerializer<Provider> {
    override val descriptor = PrimitiveSerialDescriptor("Provider", PrimitiveKind.STRING)
    override fun deserialize(decoder: Decoder) = if (decoder.decodeString() == "local") Provider.Local else Provider.Linked
    override fun serialize(encoder: Encoder, value: Provider) = encoder.encodeString(if (value == Provider.Local) "local" else "linked")
}

/** Saved watch progress for a movie or episode. */
@Serializable
data class WatchProgress(val positionMs: Long, val durationMs: Long, val completed: Boolean) {
    val fraction: Float get() = Formatting.fraction(positionMs, durationMs)

    /** Worth offering "Resume": not finished, and past the first few seconds. */
    val isResumable: Boolean get() = !completed && positionMs > 5_000
}

/** A list that leaves out items this app can't read, rather than failing the whole answer. */
open class LossyListSerializer<T>(private val element: KSerializer<T>) : KSerializer<List<T>> {
    private val list = ListSerializer(element)
    override val descriptor = list.descriptor
    override fun serialize(encoder: Encoder, value: List<T>) = list.serialize(encoder, value)
    override fun deserialize(decoder: Decoder): List<T> {
        val json = decoder as? JsonDecoder ?: return list.deserialize(decoder)
        val items = when (val value = json.decodeJsonElement()) {
            is JsonArray -> value
            JsonNull -> return emptyList()
            else -> return emptyList()
        }
        return items.mapNotNull { runCatching { json.json.decodeFromJsonElement(element, it) }.getOrNull() }
    }
}

/** Small formatting helpers shared by the screens. */
object Formatting {
    fun fraction(positionMs: Long, durationMs: Long): Float =
        if (durationMs <= 0) 0f else (positionMs.toFloat() / durationMs).coerceIn(0f, 1f)

    /** "1h 42m", "48m", or null for missing or zero. */
    fun runtime(minutes: Int?): String? {
        if (minutes == null || minutes <= 0) return null
        val h = minutes / 60
        val m = minutes % 60
        return when {
            h == 0 -> "${m}m"
            m == 0 -> "${h}h"
            else -> "${h}h ${m}m"
        }
    }

    /** "12m left". */
    fun remaining(ms: Long): String? = if (ms <= 0) null else runtime((ms / 60_000.0).roundToInt())?.let { "$it left" }

    /** "S1 · E4" */
    fun episodeCode(season: Int, episode: Int) = "S$season · E$episode"

    /** "7.4", or null when absent or zero. */
    fun rating(value: Double?): String? = value?.takeIf { it > 0 }?.let { String.format(Locale.US, "%.1f", it) }

    /** "4.2 GB" / "700 MB". */
    fun size(bytes: Long): String? = when {
        bytes <= 0 -> null
        bytes >= 1_000_000_000 -> String.format(Locale.US, "%.1f GB", bytes / 1e9)
        bytes >= 1_000_000 -> "${(bytes / 1e6).roundToInt()} MB"
        else -> "${(bytes / 1e3).roundToInt()} KB"
    }

    fun resolution(height: Int?): String? = when {
        height == null || height <= 0 -> null
        height >= 2160 -> "4K"
        else -> "${height}p"
    }

    /** "1:02:03" or "4:05". */
    fun timecode(ms: Long): String {
        val s = (ms / 1000).coerceAtLeast(0)
        val h = s / 3600
        val m = s % 3600 / 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s % 60) else String.format(Locale.US, "%d:%02d", m, s % 60)
    }
}

object LanguageName {
    /** "eng", "en" or "en-US" as "English"; an unknown code as it is; nothing for "und". */
    fun display(code: String?): String? {
        val two = normalized(code) ?: return null
        if (two == "und") return null
        val name = Locale.forLanguageTag(two).getDisplayLanguage(Locale.ENGLISH)
        return if (name.isEmpty() || name == two) code!!.trim() else name
    }

    /** The two-letter code, for comparing ("eng" and "en-US" are both "en"). */
    fun normalized(code: String?): String? {
        val base = code?.trim()?.substringBefore('-')?.substringBefore('_')?.lowercase()?.ifEmpty { null } ?: return null
        return ISO3_TO_2[base] ?: base
    }

    private val ISO3_TO_2: Map<String, String> = buildMap {
        for (language in Locale.getISOLanguages()) {
            runCatching { put(Locale.forLanguageTag(language).isO3Language, language) }
        }
        // The bibliographic codes files also use.
        putAll(
            mapOf(
                "fre" to "fr", "ger" to "de", "chi" to "zh", "dut" to "nl", "gre" to "el", "cze" to "cs", "rum" to "ro",
                "per" to "fa", "ice" to "is", "slo" to "sk", "may" to "ms", "alb" to "sq", "arm" to "hy", "baq" to "eu",
                "geo" to "ka", "mac" to "mk", "wel" to "cy", "heb" to "he", "ind" to "id",
            ),
        )
    }
}
