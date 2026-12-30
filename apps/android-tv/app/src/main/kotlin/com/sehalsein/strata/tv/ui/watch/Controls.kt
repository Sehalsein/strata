package com.sehalsein.strata.tv.ui.watch

import android.view.KeyEvent
import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.nativeKeyCode
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.Formatting
import com.sehalsein.strata.core.model.PlayResponse
import com.sehalsein.strata.core.playback.PlaybackEngine
import com.sehalsein.strata.core.playback.PlaybackState
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.ProgressBar
import com.sehalsein.strata.tv.ui.components.RoundButton
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.screens.Menu
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.flow.StateFlow

enum class TrackMenu { Audio, Subtitles }

/** Where the presses so far lead, before it goes there. */
@Stable
class ScrubState {
    var targetMs by mutableStateOf<Long?>(null)
    var presses by mutableIntStateOf(0)
        private set

    /** One step on or back: 10 seconds a press, longer ones the longer it's held. */
    fun move(positionMs: Long, durationMs: Long, repeat: Int, forward: Boolean) {
        val step = when {
            repeat < 5 -> 10_000L
            repeat < 15 -> 20_000L
            repeat < 30 -> 30_000L
            else -> 60_000L
        }
        // To just short of the end: skipping mustn't end it by accident.
        val last = (durationMs - 5_000).coerceAtLeast(0)
        targetMs = ((targetMs ?: positionMs) + if (forward) step else -step).coerceIn(0, last)
        presses++
    }
}

@Composable
fun Controls(
    state: PlaybackState,
    position: StateFlow<Long>,
    scrub: ScrubState,
    startsOnScrubber: Boolean,
    hasFocus: Boolean,
    onSkip: (repeat: Int, forward: Boolean) -> Unit,
    onToggle: () -> Unit,
    onRestart: () -> Unit,
    onNext: () -> Unit,
    onMenu: (TrackMenu) -> Unit,
    onSources: () -> Unit,
) {
    val play = remember { FocusRequester() }
    val scrubber = remember { FocusRequester() }
    LaunchedEffect(hasFocus, startsOnScrubber) { if (hasFocus) (if (startsOnScrubber) scrubber else play).requestWhenPlaced() }
    Box(Modifier.fillMaxSize().background(Brush.verticalGradient(0f to Color.Black.copy(alpha = 0.45f), 0.25f to Color.Transparent, 0.5f to Color.Transparent, 1f to Color.Black.copy(alpha = 0.85f)))) {
        Column(Modifier.align(Alignment.BottomStart).fillMaxWidth().padding(horizontal = Metrics.gutter, vertical = 27.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Column {
                Text(state.meta?.title.orEmpty(), style = Type.title1, maxLines = 1, overflow = TextOverflow.Ellipsis)
                state.meta?.subtitle?.let { Text(it, style = Type.callout, color = Colors.ink2, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            }
            Scrubber(position, state.durationMs, scrub, onSkip, onToggle, Modifier.focusRequester(scrubber))
            Row(Modifier.fillMaxWidth().focusRestorer().focusGroup(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                val isPlaying = state.isPlaying
                RoundButton(if (isPlaying) Icons.Pause else Icons.Play, if (isPlaying) "Pause" else "Play", onToggle, Modifier.focusRequester(play), size = 48.dp)
                RoundButton(Icons.Restart, "From Beginning", onRestart)
                if (state.nextEpisode?.available == true) RoundButton(Icons.Next, "Next Episode", onNext)
                Spacer(Modifier.weight(1f))
                if (state.audioTracks.size > 1) StrataButton("Audio", { onMenu(TrackMenu.Audio) }, icon = Icons.Audio)
                if (state.subtitleTracks.isNotEmpty()) StrataButton(if (state.isLoadingSubtitles) "Loading…" else "Subtitles", { onMenu(TrackMenu.Subtitles) }, icon = Icons.Subtitles)
                StrataButton("Source", onSources, icon = Icons.Sources)
            }
            state.session?.let { Text(describe(it), style = Type.footnote, color = Colors.ink3, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
    }
}

/** "4K · Dolby Vision · HEVC · Direct Play", for the curious. */
private fun describe(play: PlayResponse) = (play.candidate.specLabels + play.mode.label).joinToString(" · ")

/** Its own reader of the position, which moves four times a second: nothing else is drawn again for it. */
@Composable
private fun Scrubber(position: StateFlow<Long>, durationMs: Long, scrub: ScrubState, onSkip: (Int, Boolean) -> Unit, onToggle: () -> Unit, modifier: Modifier) {
    val at by position.collectAsState()
    var focused by remember { mutableStateOf(false) }
    val shown = scrub.targetMs ?: at
    val fraction = Formatting.fraction(shown, durationMs)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BoxWithConstraints(
            modifier.fillMaxWidth().height(20.dp)
                .semantics { contentDescription = "Position"; stateDescription = "${Formatting.timecode(shown)} of ${Formatting.timecode(durationMs)}" }
                .onFocusChanged { focused = it.isFocused }
                .onKeyEvent { event ->
                    val code = event.key.nativeKeyCode
                    val isSkip = code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT
                    val isPress = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                    if (!isSkip && !isPress) return@onKeyEvent false
                    if (event.type == KeyEventType.KeyDown) {
                        if (isSkip) onSkip(event.nativeKeyEvent.repeatCount, code == KeyEvent.KEYCODE_DPAD_RIGHT)
                        else if (event.nativeKeyEvent.repeatCount == 0) onToggle()
                    }
                    true
                }
                .focusable(),
            contentAlignment = Alignment.CenterStart,
        ) {
            ProgressBar(fraction, Modifier.fillMaxWidth(), height = if (focused) 8.dp else 4.dp)
            if (focused) Box(Modifier.offset(x = (maxWidth - 18.dp) * fraction).size(18.dp).background(Colors.accent, CircleShape))
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(Formatting.timecode(shown), style = Type.timecode, color = if (scrub.targetMs != null) Colors.ink else Colors.ink2)
            Text("-${Formatting.timecode((durationMs - shown).coerceAtLeast(0))}", style = Type.timecode, color = Colors.ink2)
        }
    }
}

@Composable
fun TrackMenuView(menu: TrackMenu, state: PlaybackState, engine: PlaybackEngine, onClose: () -> Unit) = when (menu) {
    TrackMenu.Audio -> Menu("Audio", null, onClose) {
        for (track in state.audioTracks) option(track.displayTitle, isOn = track.index == state.activeAudio) { engine.selectAudio(track) }
    }
    TrackMenu.Subtitles -> Menu("Subtitles", null, onClose) {
        option("Off", isOn = state.activeSubtitleId == null) { engine.selectSubtitles(null) }
        for (track in state.subtitleTracks) option(track.displayTitle, isOn = track.id == state.activeSubtitleId) { engine.selectSubtitles(track) }
    }
}
