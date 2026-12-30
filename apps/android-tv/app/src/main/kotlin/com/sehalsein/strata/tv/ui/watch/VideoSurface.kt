package com.sehalsein.strata.tv.ui.watch

import android.graphics.Color
import android.view.ViewGroup
import androidx.annotation.OptIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.Player
import androidx.media3.common.text.Cue
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSession
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import com.sehalsein.strata.tv.player.ExoVideoPlayer

/** The picture, with the file's own subtitles over it as ExoPlayer draws them (pictures and text). */
@OptIn(UnstableApi::class)
@Composable
fun VideoSurface(player: ExoVideoPlayer, keepsScreenOn: Boolean, raised: Boolean, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    // The system's Now Playing, and play and pause from a voice remote or a phone's.
    DisposableEffect(player) {
        val session = MediaSession.Builder(context, player.exo).setId("strata-player").setCallback(PlayPauseOnly).build()
        onDispose { session.release() }
    }
    AndroidView(
        factory = {
            PlayerView(it).apply {
                useController = false
                setShutterBackgroundColor(Color.BLACK)
                // The controls are Compose's: the remote never goes to this view.
                isFocusable = false
                descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
            }
        },
        update = {
            it.player = player.exo
            it.keepScreenOn = keepsScreenOn
            it.subtitleView?.setBottomPaddingFraction(if (raised) RAISED else SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION)
        },
        onRelease = { it.player = null },
        modifier = modifier,
    )
}

/** The server's subtitles, in the style set in the TV's own caption settings, like the file's. */
@OptIn(UnstableApi::class)
@Composable
fun SubtitleLines(text: String?, raised: Boolean, modifier: Modifier = Modifier) {
    AndroidView(
        factory = {
            SubtitleView(it).apply {
                setUserDefaultStyle()
                setUserDefaultTextSize()
            }
        },
        update = {
            it.setBottomPaddingFraction(if (raised) RAISED else SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION)
            it.setCues(if (text == null) emptyList() else listOf(Cue.Builder().setText(text).build()))
        },
        modifier = modifier,
    )
}

/** Above the controls. */
private const val RAISED = 0.32f

/** Seeking goes through the engine, which knows when the server has to start a new stream: not through here. */
@OptIn(UnstableApi::class)
private object PlayPauseOnly : MediaSession.Callback {
    override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult =
        MediaSession.ConnectionResult.AcceptedResultBuilder(session).setAvailablePlayerCommands(
            Player.Commands.Builder().addAll(
                Player.COMMAND_PLAY_PAUSE, Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_METADATA, Player.COMMAND_GET_TIMELINE,
            ).build(),
        ).build()
}
