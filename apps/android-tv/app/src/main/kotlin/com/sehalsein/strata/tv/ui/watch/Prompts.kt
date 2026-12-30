package com.sehalsein.strata.tv.ui.watch

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.NextEpisode
import com.sehalsein.strata.core.model.SkipSegment
import com.sehalsein.strata.core.playback.PlaybackEngine
import com.sehalsein.strata.core.playback.PlaybackState
import com.sehalsein.strata.core.playback.SkipPlan
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.components.Artwork
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.delay

/** What the player offers over the picture. */
sealed interface Prompt {
    data class Skip(val skip: SkipPlan.Skip) : Prompt
    data class UpNext(val episode: NextEpisode, /** Until it starts by itself; null when it won't. */ val seconds: Int?, val duringCredits: Boolean) : Prompt
}

/**
 * "Skip Intro" while one plays, and Up Next as the credits start (or in the last 30 seconds,
 * when there are no times for them), counting down to the next episode. Turned down over the
 * credits, Up Next waits for the end. The same rules as the Apple apps' `PlaybackPrompts`.
 */
@Stable
class Prompts(private val engine: PlaybackEngine) {
    var current by mutableStateOf<Prompt?>(null)
        private set
    var toast by mutableStateOf<String?>(null)
    /** Up Next turned down for good: the player closes at the end. */
    var isDismissed by mutableStateOf(false)
        private set
    private var watchingCredits = false
    /** Where in the credits Up Next came up: the countdown runs from there, in media time, so pausing holds it. */
    private var shownAtMs: Long? = null

    fun reset() {
        current = null
        isDismissed = false
        watchingCredits = false
        shownAtMs = null
    }

    /** Works out what to show at [ms]; true when the countdown has run out. */
    fun update(state: PlaybackState, ms: Long, autoplay: Boolean): Boolean {
        val plan = state.skipPlan
        val creditsAt = plan.outroStartMs
        if (creditsAt == null || ms < creditsAt) {
            // Back before the credits: Up Next comes up afresh there.
            if (creditsAt != null) watchingCredits = false
            if ((state.durationMs - ms) > END_CARD_MS) shownAtMs = null
        }
        val outro = creditsAt.takeUnless { watchingCredits }
        val next = state.nextEpisode
        val showsNext = next?.available == true && !isDismissed && state.durationMs > 60_000 && state.isPlaying &&
            (if (outro != null) ms >= outro else state.durationMs - ms <= END_CARD_MS)
        if (showsNext && next != null) {
            val shownAt = shownAtMs ?: ms.also { shownAtMs = it }
            val startsAt = if (outro != null) minOf(state.durationMs, shownAt + COUNTDOWN_MS) else state.durationMs
            current = Prompt.UpNext(next, if (autoplay) ((startsAt - ms).coerceAtLeast(0) + 999).toInt() / 1000 else null, outro != null)
            // The end of the file starts it anyway.
            return autoplay && outro != null && startsAt < state.durationMs - 500 && ms >= startsAt
        }
        current = if (state.isStarting) null else plan.skipAt(ms)?.let { Prompt.Skip(it) }
        return false
    }

    fun act() {
        when (val prompt = current) {
            is Prompt.Skip -> engine.seekTo(prompt.skip.toMs)
            is Prompt.UpNext -> engine.playNext()
            null -> Unit
        }
        current = null
    }

    fun dismiss() {
        val prompt = current as? Prompt.UpNext ?: return
        if (prompt.duringCredits) watchingCredits = true else isDismissed = true
        current = null
    }

    private companion object {
        const val COUNTDOWN_MS = 10_000L
        const val END_CARD_MS = 30_000L
    }
}

@Composable
fun rememberPrompts(engine: PlaybackEngine, state: PlaybackState): Prompts {
    val preferences = LocalServices.current.preferences
    val prompts = remember(engine) { Prompts(engine) }
    LaunchedEffect(state.target) { prompts.reset() }
    LaunchedEffect(state) {
        engine.positionMs.collect { ms -> if (prompts.update(state, ms, preferences.state.value.autoplayNext)) engine.playNext() }
    }
    // "Skip Intros Automatically": a second in, so it's seen to happen. Never the credits.
    val skip = (prompts.current as? Prompt.Skip)?.skip
    LaunchedEffect(skip) {
        if (skip == null || !preferences.state.value.autoSkipIntro || (skip.kind != SkipSegment.Kind.Intro && skip.kind != SkipSegment.Kind.Recap)) return@LaunchedEffect
        delay(1_000)
        if (engine.state.value.isPlaying) {
            prompts.toast = "Skipped ${skip.kind}"
            engine.seekTo(skip.toMs)
        }
    }
    LaunchedEffect(prompts.toast) {
        if (prompts.toast == null) return@LaunchedEffect
        delay(2_500)
        prompts.toast = null
    }
    return prompts
}

@Composable
fun PromptView(prompts: Prompts, takesFocus: Boolean, raised: Boolean, modifier: Modifier) {
    val prompt = prompts.current ?: return
    val focus = remember { FocusRequester() }
    LaunchedEffect(takesFocus, prompt::class) { if (takesFocus) focus.requestWhenPlaced() }
    val place = modifier.padding(end = Metrics.gutter, bottom = if (raised) 190.dp else 40.dp)
    when (prompt) {
        is Prompt.Skip -> StrataButton("Skip ${prompt.skip.kind}", prompts::act, place.focusRequester(focus), icon = Icons.Next)
        is Prompt.UpNext -> Row(place.background(Colors.panel, Metrics.radius).padding(14.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
            Artwork(prompt.episode.stillUrl, null, Modifier.width(170.dp).aspectRatio(16f / 9f).clip(Metrics.radiusSmall))
            Column(Modifier.width(250.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(prompt.seconds?.let { "UP NEXT IN $it" } ?: "UP NEXT", style = Type.eyebrow, color = Colors.ink2)
                Text("${prompt.episode.code} · ${prompt.episode.name}", style = Type.label, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Row(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StrataButton("Play Now", prompts::act, Modifier.focusRequester(focus))
                    StrataButton(if (prompt.duringCredits) "Credits" else "Dismiss", prompts::dismiss)
                }
            }
        }
    }
}
