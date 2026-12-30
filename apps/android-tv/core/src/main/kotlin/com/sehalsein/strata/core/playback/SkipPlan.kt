package com.sehalsein.strata.core.playback

import com.sehalsein.strata.core.model.Chapter
import com.sehalsein.strata.core.model.SkipSegment
import com.sehalsein.strata.core.model.SkipSegment.Kind

/**
 * What the player does with a title's intro, recap, credits and preview: which skip button to
 * show when, and where Up Next can start. Anything after the credits that isn't a preview is a
 * post-credits scene: "Skip Credits" lands on it, and Up Next waits until it has played.
 * The same rules as the Apple apps' `SkipPlan`.
 */
class SkipPlan(segments: List<SkipSegment>, chapters: List<Chapter>, private val durationMs: Long) {
    data class Skip(val kind: Kind, val fromMs: Long, val toMs: Long)

    /** Chapters named "Opening" or "Credits" are the file's own marks: they win for the kinds they name. */
    val segments: List<SkipSegment>

    /** Where the closing run starts with nothing after it worth staying for; null when unknown. */
    val outroStartMs: Long?

    init {
        val fromChapters = fromChapters(chapters, durationMs)
        val named = fromChapters.map { it.kind }.toSet()
        this.segments = (fromChapters + segments.filter { it.kind !in named && it.kind != Kind.Other })
            .filter { it.endMs > it.startMs && it.startMs < durationMs }
            .sortedBy { it.startMs }
        outroStartMs = outroStart(this.segments, durationMs)
    }

    /** The skip to offer at [ms]. The closing run is Up Next's, not a skip. */
    fun skipAt(ms: Long): Skip? {
        for (s in segments) {
            if (ms < s.startMs || ms >= s.endMs - END_MARGIN_MS) continue
            when (s.kind) {
                Kind.Intro, Kind.Recap -> return Skip(s.kind, s.startMs, s.endMs)
                Kind.Credits, Kind.Preview ->
                    if (outroStartMs == null || s.endMs < outroStartMs - GAP_MS) return Skip(s.kind, s.startMs, s.endMs)
                Kind.Other -> Unit
            }
        }
        return null
    }

    companion object {
        val Empty = SkipPlan(emptyList(), emptyList(), 0)

        /** A gap this short between closing segments is black frames, not a scene. */
        private const val GAP_MS = 5_000L
        /** Skipping this close to a segment's end would gain nothing. */
        private const val END_MARGIN_MS = 2_000L

        private fun outroStart(segments: List<SkipSegment>, durationMs: Long): Long? {
            if (durationMs <= 0) return null
            var cursor = durationMs
            for (s in segments.filter { it.kind == Kind.Credits || it.kind == Kind.Preview }.sortedByDescending { it.endMs }) {
                if (s.endMs < cursor - GAP_MS) break
                cursor = minOf(cursor, s.startMs)
            }
            // A closing run in the first half is a misread, not credits.
            return cursor.takeIf { it < durationMs && it >= durationMs / 2 }
        }

        private fun fromChapters(chapters: List<Chapter>, durationMs: Long): List<SkipSegment> {
            val sorted = chapters.sortedBy { it.startMs }
            return sorted.mapIndexedNotNull { i, chapter ->
                val kind = chapter.title?.let(::kindOf) ?: return@mapIndexedNotNull null
                val end = sorted.getOrNull(i + 1)?.startMs ?: durationMs
                val long = (kind == Kind.Intro || kind == Kind.Recap) && end - chapter.startMs > 6 * 60_000
                if (end <= chapter.startMs || long) null else SkipSegment(kind, chapter.startMs, end)
            }
        }

        private val STORY = Regex("\\b(scene|stinger|post|mid|after|bonus|epilogue)\\b")
        private const val SHORT = "(\\s?\\d+)?(\\s*[-:–].*)?$"
        private val NAMES = listOf(
            Kind.Recap to Regex("^(recap|previously)\\b"),
            Kind.Preview to Regex("^(preview|next episode|next time|next ep)\\b"),
            Kind.Intro to Regex("^(intro|opening|title sequence|main titles?)\\b|^op$SHORT"),
            Kind.Credits to Regex("^((end|ending|closing) (credits|titles)|credits|ending|outro)\\b|^ed$SHORT"),
        )

        fun kindOf(chapter: String): Kind? {
            val title = chapter.trim().lowercase()
            // A scene during or after the credits is the story, whatever else its name says.
            if (STORY.containsMatchIn(title)) return null
            return NAMES.firstOrNull { it.second.containsMatchIn(title) }?.first
        }
    }
}
