package com.sehalsein.strata.core.playback

/** A line of subtitles, in media time. */
data class SubtitleCue(val startMs: Long, val endMs: Long, val text: String)

/** The server's WebVTT: timings and text, without its styling. */
object WebVtt {
    fun parse(source: String): List<SubtitleCue> {
        val lines = source.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        val cues = mutableListOf<SubtitleCue>()
        var i = 0
        while (i < lines.size) {
            val times = timing(lines[i++]) ?: continue
            val text = mutableListOf<String>()
            while (i < lines.size && lines[i].isNotBlank()) text += lines[i++]
            val clean = clean(text.joinToString("\n"))
            if (clean.isNotEmpty() && times.second > times.first) cues += SubtitleCue(times.first, times.second, clean)
        }
        return cues.sortedBy { it.startMs }
    }

    private fun timing(line: String): Pair<Long, Long>? {
        val arrow = line.indexOf("-->")
        if (arrow < 0) return null
        val start = millis(line.take(arrow).trim()) ?: return null
        val end = millis(line.drop(arrow + 3).trim().substringBefore(' ').substringBefore('\t')) ?: return null
        return start to end
    }

    private fun millis(text: String): Long? {
        val parts = text.replace(',', '.').split(':')
        if (parts.size !in 2..3) return null
        val seconds = parts.last().toDoubleOrNull() ?: return null
        val minutes = parts[parts.size - 2].toLongOrNull() ?: return null
        val hours = if (parts.size == 3) parts[0].toLongOrNull() ?: return null else 0
        return (hours * 3600 + minutes * 60) * 1000 + Math.round(seconds * 1000)
    }

    private val TAG = Regex("<[^>]*>")
    private fun clean(text: String) = text.replace(TAG, "")
        .replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", "\u00a0").replace("&lrm;", "").replace("&rlm;", "").replace("&amp;", "&").trim()
}

/** Finds the lines showing at a time, in a film's worth of cues sorted by start. */
class CueTrack(private val cues: List<SubtitleCue>) {
    private val longest = cues.maxOfOrNull { it.endMs - it.startMs } ?: 0

    fun textAt(ms: Long): String? {
        var low = 0
        var high = cues.size
        while (low < high) {
            val mid = (low + high) / 2
            if (cues[mid].startMs <= ms) low = mid + 1 else high = mid
        }
        val showing = ArrayDeque<String>()
        var i = low - 1
        while (i >= 0 && cues[i].startMs >= ms - longest) {
            if (cues[i].endMs > ms) showing.addFirst(cues[i].text)
            i--
        }
        return showing.joinToString("\n").ifEmpty { null }
    }
}
