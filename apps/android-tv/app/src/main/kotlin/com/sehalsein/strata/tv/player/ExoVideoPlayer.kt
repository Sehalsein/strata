package com.sehalsein.strata.tv.player

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistTracker
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.inspector.MetadataRetriever
import com.sehalsein.strata.core.model.MediaInfo
import com.sehalsein.strata.core.playback.MediaInfoReader
import com.sehalsein.strata.core.playback.MediaSource
import com.sehalsein.strata.core.playback.PlaybackMeta
import com.sehalsein.strata.core.playback.PlayerError
import com.sehalsein.strata.core.playback.PlayerTrack
import com.sehalsein.strata.core.playback.ReadStream
import com.sehalsein.strata.core.playback.VideoPlayer
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.guava.await
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

/** A server that says no (an expired link, a stream that's gone) means it: asking again only delays the engine's fresh link. */
@OptIn(UnstableApi::class)
private object NoHopeNoRetry : DefaultLoadErrorHandlingPolicy() {
    override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
        val status = (loadErrorInfo.exception as? HttpDataSource.InvalidResponseCodeException)?.responseCode
        return if (status != null && status in 400..499 && status != 408 && status != 429) C.TIME_UNSET else super.getRetryDelayMsFor(loadErrorInfo)
    }
}

/** ExoPlayer, as Strata's engine drives it. Main thread only. */
@OptIn(UnstableApi::class)
class ExoVideoPlayer(
    private val context: Context,
    http: OkHttpClient,
    /** For tests: how the ExoPlayer is built. */
    configure: ExoPlayer.Builder.() -> Unit = {},
) : VideoPlayer, Player.Listener {
    /** Never sends the server's token: streams carry their own key, and files are elsewhere. */
    private val data: DataSource.Factory = OkHttpDataSource.Factory(
        // The server can hold a segment back while ffmpeg makes it.
        http.newBuilder().readTimeout(60, TimeUnit.SECONDS).build(),
    ).setUserAgent("Strata")
    private val extractors = BaseLayerExtractors(DefaultExtractorsFactory())

    val exo: ExoPlayer = ExoPlayer.Builder(context)
        .setRenderersFactory(DefaultRenderersFactory(context).setEnableDecoderFallback(true))
        .setLoadControl(
            // A UHD disc's film is 10 MB a second: as much ahead as this device's memory allows.
            DefaultLoadControl.Builder()
                .setTargetBufferBytes((Runtime.getRuntime().maxMemory() / 4).coerceIn(32L shl 20, 128L shl 20).toInt())
                .setPrioritizeTimeOverSizeThresholds(false)
                .build(),
        )
        .setAudioAttributes(DeviceCapabilities.AUDIO_ATTRIBUTES, /* handleAudioFocus = */ true)
        .setHandleAudioBecomingNoisy(true)
        .setWakeMode(C.WAKE_MODE_NETWORK)
        .apply(configure)
        .build()

    /** For the system's Now Playing: set before opening. */
    var meta: PlaybackMeta? = null

    override var listener: VideoPlayer.Listener? = null
    private var isHls = false

    init {
        exo.addListener(this)
        selectText(null)
    }

    override val phase: VideoPlayer.Phase
        get() = when (exo.playbackState) {
            Player.STATE_BUFFERING -> VideoPlayer.Phase.Buffering
            Player.STATE_READY -> VideoPlayer.Phase.Ready
            Player.STATE_ENDED -> VideoPlayer.Phase.Ended
            else -> VideoPlayer.Phase.Idle
        }
    override val positionMs: Long get() = exo.currentPosition.coerceAtLeast(0)
    override val lengthMs: Long get() = exo.duration.takeIf { it != C.TIME_UNSET && !isHls } ?: 0
    override val reachMs: Long get() = exo.duration.takeIf { it != C.TIME_UNSET } ?: 0

    private fun groups(type: Int) = exo.currentTracks.groups.filter { it.type == type && it.length > 0 && it.getTrackFormat(0).sampleMimeType !in CAPTIONS }
    override val audioTracks: List<PlayerTrack> get() = groups(C.TRACK_TYPE_AUDIO).map { track(it.getTrackFormat(0)) }
    override val textTracks: List<PlayerTrack> get() = groups(C.TRACK_TYPE_TEXT).map { track(it.getTrackFormat(0)) }

    private fun track(format: Format) = PlayerTrack(format.id, format.sampleMimeType, format.language, format.channelCount.takeIf { it > 0 })

    override fun open(source: MediaSource, play: Boolean) {
        isHls = source.isHls
        // The last file's choices mean nothing in this one.
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .clearOverrides().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
        val item = MediaItem.Builder().setUri(source.url).setMediaMetadata(
            MediaMetadata.Builder().setTitle(meta?.title).setSubtitle(meta?.subtitle).setArtworkUri(meta?.artworkUrl?.let(android.net.Uri::parse)).build(),
        )
        val media = if (source.isHls) {
            // The server's playlist grows as it works, which reads as a live stream: never hurry or slow to catch its edge.
            item.setMimeType(MimeTypes.APPLICATION_M3U8)
                .setLiveConfiguration(MediaItem.LiveConfiguration.Builder().setMinPlaybackSpeed(1f).setMaxPlaybackSpeed(1f).build())
            HlsMediaSource.Factory(data).setPlaylistTrackerFactory { dataSources, errors, parsers, cmcd, executor ->
                // The server pauses its work once it's far enough ahead, and the playlist with it: that isn't a stuck stream.
                DefaultHlsPlaylistTracker(dataSources, errors, parsers, cmcd, NEVER_STUCK, executor)
            }.setLoadErrorHandlingPolicy(NoHopeNoRetry).createMediaSource(item.build())
        } else {
            ProgressiveMediaSource.Factory(data, extractors).setLoadErrorHandlingPolicy(NoHopeNoRetry).createMediaSource(item.build())
        }
        // Always an explicit start: left alone, a growing playlist starts near its end.
        exo.setMediaSource(media, source.startMs)
        exo.playWhenReady = play
        exo.prepare()
    }

    override fun play() = exo.play()
    override fun pause() = exo.pause()
    override fun seekTo(ms: Long) = exo.seekTo(ms)

    override fun stop() {
        exo.stop()
        exo.clearMediaItems()
    }

    /** Once nothing will be played again. */
    fun release() {
        listener = null
        exo.release()
    }

    override fun selectAudio(track: Int) {
        val group = groups(C.TRACK_TYPE_AUDIO).getOrNull(track) ?: return
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, 0)).build()
    }

    override fun selectText(track: Int?) {
        val group = track?.let { groups(C.TRACK_TYPE_TEXT).getOrNull(it) }
        val parameters = exo.trackSelectionParameters.buildUpon().clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, group == null)
        if (group != null) parameters.setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, 0))
        exo.trackSelectionParameters = parameters.build()
    }

    override suspend fun read(url: String): MediaInfo {
        val item = MediaItem.fromUri(url)
        val retriever = MetadataRetriever.Builder(context, item).setMediaSourceFactory(ProgressiveMediaSource.Factory(data, DefaultExtractorsFactory()).setLoadErrorHandlingPolicy(NoHopeNoRetry)).build()
        try {
            return withTimeout(READ_TIMEOUT_MS) {
                val groups = retriever.retrieveTrackGroups().await()
                val duration = retriever.retrieveDurationUs().await()
                val formats = (0 until groups.length).map { groups[it].getFormat(0) }
                val streams = formats.mapNotNull(::stream)
                if (streams.isEmpty()) throw PlayerError(PlayerError.Kind.Format, "no video or sound in it")
                MediaInfoReader.build(url, formats.firstNotNullOfOrNull { it.containerMimeType }, if (duration == C.TIME_UNSET) 0 else duration / 1000, streams)
            }
        } catch (e: TimeoutCancellationException) {
            throw PlayerError(PlayerError.Kind.Unreachable, "it took too long to answer")
        } catch (e: ExecutionException) {
            throw playerError(e.cause ?: e)
        } catch (e: java.io.IOException) {
            throw playerError(e)
        } catch (e: PlaybackException) {
            throw playerError(e)
        } finally {
            retriever.close()
        }
    }

    // Player.Listener

    override fun onPlaybackStateChanged(state: Int) {
        listener?.onPhase(phase)
    }

    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        // The engine's own play and pause come back here too: it knows them.
        listener?.onWantsToPlay(playWhenReady)
    }

    override fun onPlayerError(error: PlaybackException) {
        listener?.onError(playerError(error))
    }

    override fun onTracksChanged(tracks: Tracks) {
        // ExoPlayer plays on without a picture or sound it can't decode. Saying so lets the
        // engine try another way.
        for (type in intArrayOf(C.TRACK_TYPE_VIDEO, C.TRACK_TYPE_AUDIO)) {
            if (!tracks.containsType(type) || tracks.isTypeSupported(type, /* allowExceedsCapabilities = */ true)) continue
            val format = tracks.groups.first { it.type == type }.getTrackFormat(0)
            exo.stop()
            listener?.onError(PlayerError(PlayerError.Kind.Decoder, "no decoder for ${format.codecs ?: format.sampleMimeType}"))
            return
        }
    }

    companion object {
        private const val READ_TIMEOUT_MS = 45_000L
        /** Times the playlist's segment length. */
        private const val NEVER_STUCK = 1e6
        private val CAPTIONS = setOf(MimeTypes.APPLICATION_CEA608, MimeTypes.APPLICATION_CEA708)

        internal fun stream(format: Format): ReadStream? {
            val kind = when (MimeTypes.getTrackType(format.sampleMimeType)) {
                C.TRACK_TYPE_VIDEO -> ReadStream.Kind.Video
                C.TRACK_TYPE_AUDIO -> ReadStream.Kind.Audio
                C.TRACK_TYPE_TEXT -> ReadStream.Kind.Text
                else -> return null
            }
            // Text the player already turned into cues says what it was in `codecs`.
            val mime = if (format.sampleMimeType == MimeTypes.APPLICATION_MEDIA3_CUES) format.codecs else format.sampleMimeType
            return ReadStream(
                id = format.id, kind = kind, mime = mime, codecs = format.codecs, language = format.language, title = format.label,
                width = format.width.coerceAtLeast(0), height = format.height.coerceAtLeast(0),
                fps = format.frameRate.takeIf { it > 0 }?.let { Math.round(it * 1000) / 1000.0 },
                bitDepth = format.colorInfo?.lumaBitdepth?.takeIf { it > 0 },
                hdr = when (format.colorInfo?.colorTransfer) {
                    C.COLOR_TRANSFER_ST2084 -> "hdr10"
                    C.COLOR_TRANSFER_HLG -> "hlg"
                    else -> null
                },
                channels = format.channelCount.coerceAtLeast(0),
                isDefault = format.selectionFlags and C.SELECTION_FLAG_DEFAULT != 0,
                isForced = format.selectionFlags and C.SELECTION_FLAG_FORCED != 0,
            )
        }

        internal fun playerError(error: Throwable): PlayerError {
            val causes = generateSequence(error) { it.cause }.take(8).toList()
            causes.filterIsInstance<PlayerError>().firstOrNull()?.let { return it }
            causes.filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()?.let {
                return PlayerError(PlayerError.Kind.Refused, "HTTP ${it.responseCode}", it.responseCode)
            }
            val deepest = causes.last().let { it.message ?: it.javaClass.simpleName }
            val code = (error as? PlaybackException)?.errorCode
            val kind = when {
                code != null && code in 3000..3999 -> PlayerError.Kind.Format
                code != null && code in 4000..5999 -> PlayerError.Kind.Decoder
                causes.any { it is androidx.media3.common.ParserException || it is androidx.media3.exoplayer.source.UnrecognizedInputFormatException } -> PlayerError.Kind.Format
                (code != null && code in 2000..2999) || causes.any { it is java.io.IOException } -> PlayerError.Kind.Unreachable
                else -> PlayerError.Kind.Other
            }
            val name = (error as? PlaybackException)?.errorCodeName?.removePrefix("ERROR_CODE_")?.lowercase()?.replace('_', ' ')
            return PlayerError(kind, listOfNotNull(name, deepest).joinToString(": "))
        }
    }
}
