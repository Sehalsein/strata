package com.sehalsein.strata.tv.ui.watch

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.nativeKeyCode
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import com.sehalsein.strata.core.playback.PlaybackState
import com.sehalsein.strata.core.playback.PlaybackStatus
import com.sehalsein.strata.core.playback.WatchRequest
import com.sehalsein.strata.tv.player.ExoVideoPlayer
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.components.Artwork
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.ProgressBar
import com.sehalsein.strata.tv.ui.components.Spinner
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.components.TitleLogo
import com.sehalsein.strata.tv.ui.screens.SourcePicker
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.delay

/** What has the remote. */
private enum class Holder { Card, Controls, Prompt, Picture }

/**
 * The player. With the controls hidden, OK pauses, left and right skip, up and down bring the
 * controls up. Back closes what's open, then the controls, then the player.
 */
@Composable
fun WatchScreen(request: WatchRequest, onClose: () -> Unit) {
    val services = LocalServices.current
    val engine = services.engine
    val state by engine.state.collectAsState()
    var showsControls by remember { mutableStateOf(false) }
    /** Up on the scrubber, rather than on Play. */
    var startsOnScrubber by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf<TrackMenu?>(null) }
    var showsSources by remember { mutableStateOf(false) }
    /** Goes up with every press, to keep the controls a while longer. */
    var presses by remember { mutableIntStateOf(0) }
    val scrub = remember { ScrubState() }
    val prompts = rememberPrompts(engine, state)

    val hasCard = state.status is PlaybackStatus.Failed || state.status is PlaybackStatus.Preparing
    val holder = when {
        hasCard -> Holder.Card
        showsControls && !state.isStarting -> Holder.Controls
        prompts.current != null -> Holder.Prompt
        else -> Holder.Picture
    }

    fun show(onScrubber: Boolean = false) {
        startsOnScrubber = onScrubber
        showsControls = true
        presses++
    }

    // The controls go by themselves while it plays.
    LaunchedEffect(showsControls, presses, state.isPlaying, menu, showsSources, scrub.targetMs == null) {
        if (!showsControls || !state.isPlaying || menu != null || showsSources || scrub.targetMs != null) return@LaunchedEffect
        delay(HIDE_AFTER_MS)
        showsControls = false
    }
    // Skips add up until the presses stop, then it goes there once.
    LaunchedEffect(scrub.targetMs, scrub.presses) {
        val target = scrub.targetMs ?: return@LaunchedEffect
        delay(SCRUB_SETTLE_MS)
        engine.seekTo(target)
        scrub.targetMs = null
    }
    LaunchedEffect(state.status) {
        if (state.status !is PlaybackStatus.Ended) return@LaunchedEffect
        if (state.nextEpisode?.available == true && !prompts.isDismissed && services.preferences.state.value.autoplayNext) engine.playNext() else onClose()
    }
    // Another episode: nothing of the last one's stays up.
    LaunchedEffect(state.target) {
        scrub.targetMs = null
        showsControls = false
    }

    BackHandler {
        when {
            scrub.targetMs != null -> scrub.targetMs = null
            holder == Holder.Controls && state.isPlaying -> showsControls = false
            holder == Holder.Prompt && prompts.current is Prompt.UpNext -> prompts.dismiss()
            else -> onClose()
        }
    }

    fun skip(repeat: Int, forward: Boolean) = scrub.move(engine.positionMs.value, state.durationMs, repeat, forward)

    fun onKey(code: Int, repeat: Int): Boolean {
        presses++
        val canSeek = state.durationMs > 0 && !state.isStarting && !hasCard
        when (code) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> { if (repeat == 0) engine.togglePlay(); show() }
            KeyEvent.KEYCODE_MEDIA_PLAY -> engine.play()
            KeyEvent.KEYCODE_MEDIA_PAUSE -> { engine.pause(); show() }
            KeyEvent.KEYCODE_MEDIA_STOP -> onClose()
            KeyEvent.KEYCODE_MEDIA_NEXT -> if (state.nextEpisode?.available == true && repeat == 0) engine.playNext()
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND ->
                if (canSeek) { skip(repeat, code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD); show(onScrubber = true) }
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                // Over the picture: among the controls, or Up Next's buttons, they move.
                val skips = holder == Holder.Picture || (holder == Holder.Prompt && prompts.current is Prompt.Skip)
                if (!skips || !canSeek) return false
                skip(repeat, code == KeyEvent.KEYCODE_DPAD_RIGHT)
                show(onScrubber = true)
            }
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> {
                if (holder != Holder.Picture && holder != Holder.Prompt || hasCard) return false
                show()
            }
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_SPACE -> {
                if (holder != Holder.Picture) return false
                if (repeat == 0) engine.pause()
                show()
            }
            else -> return false
        }
        return true
    }

    // A key acted on as it went down is this screen's as it comes up too: by then the controls
    // are there, and a button would take it for a press.
    val held = remember { mutableSetOf<Int>() }
    Box(
        Modifier.fillMaxSize().background(Color.Black).onPreviewKeyEvent { event ->
            val code = event.key.nativeKeyCode
            when (event.type) {
                KeyEventType.KeyDown -> onKey(code, event.nativeKeyEvent.repeatCount).also { if (it) held += code }
                KeyEventType.KeyUp -> held.remove(code)
                else -> false
            }
        },
    ) {
        (services.player as? ExoVideoPlayer)?.let { VideoSurface(it, keepsScreenOn = state.isPlaying || state.isStarting, raised = holder == Holder.Controls, Modifier.fillMaxSize()) }
        val cue by engine.cue.collectAsState()
        if (cue != null) SubtitleLines(cue, raised = holder == Holder.Controls, Modifier.fillMaxSize())

        if (holder == Holder.Picture) Picture()
        AnimatedVisibility(state.isStarting, enter = fadeIn(), exit = fadeOut()) { Starting(request, state) }
        AnimatedVisibility(holder == Holder.Controls, enter = fadeIn(), exit = fadeOut()) {
            Controls(
                state, engine.positionMs, scrub, startsOnScrubber, hasFocus = holder == Holder.Controls,
                onSkip = ::skip,
                onToggle = engine::togglePlay,
                onRestart = { engine.seekTo(0, thenPlay = true) },
                onNext = engine::playNext,
                onMenu = { menu = it },
                onSources = { showsSources = true },
            )
        }
        PromptView(prompts, takesFocus = holder == Holder.Prompt, raised = holder == Holder.Controls, Modifier.align(Alignment.BottomEnd))
        if (state.isBuffering && !state.isStarting && !hasCard) Spinner(Modifier.align(Alignment.Center), size = 48.dp)
        (state.notice ?: prompts.toast)?.let {
            Text(it, Modifier.align(Alignment.TopEnd).padding(Metrics.gutter).background(Colors.panel, Metrics.pill).padding(horizontal = 18.dp, vertical = 10.dp), style = Type.label)
        }
        StateCard(state, onRetry = engine::retry, onSources = { showsSources = true }, onClose, Modifier.align(Alignment.Center))
    }

    menu?.let { TrackMenuView(it, state, engine, onClose = { menu = null }) }
    if (showsSources) {
        val target = state.target ?: request.target
        SourcePicker(target, state.meta?.title ?: request.meta.title, emptyList(), onClose = { showsSources = false }, current = state.session?.candidate?.id) { engine.playSource(it.id) }
    }
}

/** Holds the remote while there's only the picture. */
@Composable
private fun Picture() {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestWhenPlaced() }
    Box(Modifier.fillMaxSize().focusRequester(focus).focusable().semantics { contentDescription = "Playing. Press up for the controls" })
}

/** Asks for focus once what it's on has been placed. */
internal suspend fun FocusRequester.requestWhenPlaced() {
    repeat(10) {
        withFrameNanos { }
        if (runCatching { requestFocus() }.getOrDefault(false)) return
    }
}

/** The title's art while it starts, rather than a black screen, and what's happening when that takes a while. */
@Composable
private fun Starting(request: WatchRequest, state: PlaybackState) {
    val meta = state.meta ?: request.meta
    var seconds by remember { mutableLongStateOf(0L) }
    LaunchedEffect(state.step, state.fallbackNote) {
        seconds = 0
        while (true) {
            delay(1_000)
            seconds++
        }
    }
    Box(Modifier.fillMaxSize().background(Color.Black), contentAlignment = Alignment.Center) {
        if (meta.artworkUrl != null) Artwork(meta.artworkUrl, null, Modifier.fillMaxSize())
        Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.72f)))
        if (state.status is PlaybackStatus.Preparing) return@Box
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(20.dp)) {
            TitleLogo(meta.logoUrl, meta.title, Type.title1, 320.dp, 100.dp)
            meta.subtitle?.let { Text(it, style = Type.callout, color = Colors.ink2) }
            Spinner()
            val step = state.step
            val caption = when {
                state.fallbackNote != null -> state.fallbackNote
                step == null || seconds < 1 -> null
                seconds >= 10 -> step.slowLabel
                else -> step.label
            }
            Text(caption ?: " ", Modifier.widthIn(max = 440.dp), style = Type.callout, color = Colors.ink2, textAlign = TextAlign.Center)
        }
    }
}

/** Getting a source ready, or why it won't play. */
@Composable
private fun StateCard(state: PlaybackState, onRetry: () -> Unit, onSources: () -> Unit, onClose: () -> Unit, modifier: Modifier) {
    val status = state.status
    if (status !is PlaybackStatus.Failed && status !is PlaybackStatus.Preparing) return
    val first = remember { FocusRequester() }
    LaunchedEffect(status::class) { first.requestWhenPlaced() }
    Column(
        modifier.background(Colors.panel, Metrics.radius).padding(32.dp).widthIn(max = 460.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (status is PlaybackStatus.Preparing) {
            val getting = status.status
            Text(getting.title ?: "Getting it ready", style = Type.title2)
            ProgressBar(getting.progress.toFloat(), Modifier.width(260.dp))
            Text(listOfNotNull(getting.percentText, getting.etaText).joinToString(" · "), style = Type.footnote, color = Colors.ink2)
            Text(getting.message ?: "It will start playing as soon as it's ready.", style = Type.callout, color = Colors.ink2, textAlign = TextAlign.Center)
            state.fallbackNote?.let { Text(it, style = Type.footnote, color = Colors.warning, textAlign = TextAlign.Center) }
            StrataButton("Close", onClose, Modifier.focusRequester(first))
        } else if (status is PlaybackStatus.Failed) {
            Icon(Icons.Warning, contentDescription = null, Modifier.size(30.dp), tint = Colors.danger)
            Text("Can't play this", style = Type.title2)
            Text(status.message, style = Type.callout, color = Colors.ink2, textAlign = TextAlign.Center)
            Row(Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                StrataButton("Try Again", onRetry, Modifier.focusRequester(first))
                StrataButton("Choose Source", onSources)
                StrataButton("Close", onClose)
            }
        }
    }
}

private const val HIDE_AFTER_MS = 4_500L
private const val SCRUB_SETTLE_MS = 550L
