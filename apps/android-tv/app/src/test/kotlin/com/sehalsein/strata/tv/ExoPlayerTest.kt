package com.sehalsein.strata.tv

import android.graphics.SurfaceTexture
import android.os.Looper
import android.view.Surface
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.common.text.CueGroup
import androidx.media3.test.utils.FakeClock
import androidx.media3.test.utils.robolectric.ShadowMediaCodecConfig
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.sehalsein.strata.core.model.MediaInfo
import com.sehalsein.strata.core.net.StrataClient
import com.sehalsein.strata.core.playback.FileStream
import com.sehalsein.strata.core.playback.FileTracks
import com.sehalsein.strata.core.playback.MediaSource
import com.sehalsein.strata.core.playback.PlayerError
import com.sehalsein.strata.core.playback.VideoPlayer
import com.sehalsein.strata.core.playback.VideoPlayer.Phase
import com.sehalsein.strata.tv.player.BaseLayerExtractors
import com.sehalsein.strata.tv.player.ExoVideoPlayer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.ExperimentalCoroutinesApi
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import java.util.Collections

/**
 * ExoPlayer itself on real files over HTTP, among them HLS as the server makes it. Reading,
 * parsing, track choice, seeking and errors are real; the decoders are stand-ins that pass
 * samples through, so what the picture looks like isn't tested.
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(AndroidJUnit4::class)
class ExoPlayerTest {
    @get:Rule val codecs: ShadowMediaCodecConfig = ShadowMediaCodecConfig.withAllDefaultSupportedCodecs()
    private val seen: MutableList<RecordedRequest> = Collections.synchronizedList(mutableListOf())
    private val clock = FakeClock(/* isAutoAdvancing = */ true)
    /** How many segments of the HLS stream the server has made. */
    @Volatile private var made = 5
    @Volatile private var playlistReads = 0
    private lateinit var player: ExoVideoPlayer
    private var error: PlayerError? = null
    private val phases = mutableListOf<Phase>()

    private val web = MockWebServer().apply {
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen += request
                val path = request.url.encodedPath
                return when {
                    path == "/refused" -> MockResponse.Builder().code(403).build()
                    path == "/garbage" -> MockResponse.Builder().body("not a film at all, ".repeat(2000)).build()
                    path == "/hls/stream.m3u8" -> MockResponse.Builder().body(playlist(made.also { playlistReads++ })).build()
                    else -> file(path, request.headers["Range"])
                }
            }
        }
        start()
    }

    private fun bytes(path: String) = javaClass.getResourceAsStream("/media$path")?.readBytes()

    private fun file(path: String, range: String?): MockResponse {
        val all = bytes(path) ?: return MockResponse.Builder().code(404).build()
        val from = range?.removePrefix("bytes=")?.substringBefore('-')?.toInt() ?: 0
        return MockResponse.Builder().code(if (range != null) 206 else 200).body(Buffer().write(all, from, all.size - from))
            .addHeader("Accept-Ranges", "bytes").apply { if (range != null) addHeader("Content-Range", "bytes $from-${all.size - 1}/${all.size}") }.build()
    }

    /** ffmpeg's playlist part way through: the first segments, and no end yet. */
    private fun playlist(segments: Int): String {
        val lines = String(bytes("/hls/stream.m3u8")!!).trim().lines()
        val head = lines.takeWhile { !it.startsWith("#EXTINF") }
        val parts = lines.drop(head.size).filter { it != "#EXT-X-ENDLIST" }.chunked(2)
        return (head + parts.take(segments).flatten() + if (segments >= parts.size) listOf("#EXT-X-ENDLIST") else emptyList()).joinToString("\n", postfix = "\n")
    }

    @Before fun start() {
        player = ExoVideoPlayer(ApplicationProvider.getApplicationContext(), StrataClient.defaultHttp) { setClock(clock) }
        player.exo.setVideoSurface(Surface(SurfaceTexture(1)))
        player.listener = object : VideoPlayer.Listener {
            override fun onPhase(phase: Phase) { phases += phase }
            override fun onWantsToPlay(wants: Boolean) = Unit
            override fun onError(error: PlayerError) { this@ExoPlayerTest.error = error }
        }
    }
    @After fun stop() {
        player.release()
        web.close()
    }

    private fun waitFor(what: String, done: () -> Boolean) {
        val until = System.nanoTime() + 20_000_000_000
        while (!done()) {
            shadowOf(Looper.getMainLooper()).idleFor(10, java.util.concurrent.TimeUnit.MILLISECONDS)
            if (System.nanoTime() > until) throw AssertionError("Waited for $what; phase ${player.phase} at ${player.positionMs} of ${player.reachMs}, error $error, buffered ${player.exo.bufferedPosition}, asked for ${seen.map { it.url.encodedPath }.groupingBy { it }.eachCount()}")
            Thread.sleep(2)
        }
    }

    private fun open(path: String, hls: Boolean = false, startMs: Long = 0, play: Boolean = true) = player.open(MediaSource(web.url(path).toString(), hls, startMs), play)

    @Test fun `a file from the resume point, its tracks and its own subtitles`() {
        var cues = ""
        player.exo.addListener(object : Player.Listener {
            override fun onCues(group: CueGroup) { group.cues.forEach { cues += it.text } }
        })
        open("/film.mkv", startMs = 12_000, play = false)
        waitFor("it to be ready") { player.phase == Phase.Ready }
        assertEquals(12_000L, player.positionMs)
        assertEquals(30_000.0, player.lengthMs.toDouble(), 200.0)
        assertEquals(listOf("en", "fr"), player.audioTracks.map { it.language })
        // By the server's stream indexes for this file (ffprobe says 1 and 2, and 3 for the subtitles).
        assertEquals(1, FileTracks.find(2, listOf(FileStream(1, "eng"), FileStream(2, "fra")), player.audioTracks))
        assertEquals("the index is the file's own number less one", listOf(2, 3), player.audioTracks.map { it.id!!.substringAfterLast(':').toInt() })
        fun playing(type: Int) = player.exo.currentTracks.groups.firstOrNull { it.type == type && it.isSelected }?.getTrackFormat(0)?.language
        assertEquals("en", playing(C.TRACK_TYPE_AUDIO))
        assertNull("off until asked for", playing(C.TRACK_TYPE_TEXT))
        player.selectAudio(1)
        player.selectText(0)
        waitFor("the French track") { playing(C.TRACK_TYPE_AUDIO) == "fr" && playing(C.TRACK_TYPE_TEXT) == "en" }
        player.seekTo(0)
        player.play()
        waitFor("the line") { "Hello from the file" in cues }
        waitFor("the end") { player.phase == Phase.Ended }
        assertNull(error)
        assertTrue("no sign-in in a file's requests", seen.none { it.headers["Authorization"] != null })
    }

    @Test fun `the server's stream, from its start, while it's still being made`() {
        // Two segments, then nothing new for far longer than ExoPlayer's patience (the server
        // pauses ffmpeg when it's far enough ahead), then the rest.
        made = 2
        open("/hls/stream.m3u8", hls = true, play = false)
        // The stand-in decoder passes AAC on as if it were raw sound: a fraction of a second of
        // it for every ten, so the player would wait for more for ever. A real one doesn't.
        player.exo.trackSelectionParameters = player.exo.trackSelectionParameters.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, true).build()
        waitFor("it to be ready") { player.phase == Phase.Ready }
        assertEquals("not at the live edge", 0L, player.positionMs)
        assertEquals("what's made can be reached", 13_917.0, player.reachMs.toDouble(), 100.0)
        assertEquals("its length isn't known to the stream", 0L, player.lengthMs)
        player.seekTo(9_000)
        waitFor("the seek") { player.phase == Phase.Ready && player.positionMs == 9_000L }
        player.play()
        // Read again every eight seconds or so of the player's clock.
        waitFor("a long wait") { playlistReads > 12 }
        assertNull("$error", error)
        made = 5
        waitFor("the end") { player.phase == Phase.Ended }
        assertNull("$error", error)
        assertEquals(1f, player.exo.playbackParameters.speed)
    }

    @Test fun `why it didn't play`() {
        fun failure(path: String): PlayerError {
            error = null
            open(path)
            waitFor("an error from $path") { error != null }
            return error!!
        }
        failure("/refused").let { assertEquals(PlayerError.Kind.Refused, it.kind); assertEquals(403, it.status) }
        assertEquals(PlayerError.Kind.Format, failure("/garbage").kind)
        val gone = MockWebServer().run { start(); url("/x").toString().also { close() } }
        error = null
        player.open(MediaSource(gone, false, 0), true)
        waitFor("an error") { error != null }
        assertEquals(PlayerError.Kind.Unreachable, error!!.kind)
        open("/film.mkv")
        waitFor("it to work after") { player.phase == Phase.Ready }
    }

    @Test fun `reads a file's details as ffprobe has them`() {
        val read = CoroutineScope(Dispatchers.Main.immediate).async { runCatching { player.read(web.url("/film.mkv?token=x").toString()) } }
        waitFor("the details") { read.isCompleted }
        val info = read.getCompleted().getOrThrow()
        assertEquals("mkv", info.container)
        assertEquals(30_064.0, info.durationMs.toDouble(), 100.0)
        assertEquals(0, info.video!!.index)
        assertEquals(listOf("h264", 128, 72, null), info.video!!.run { listOf(codec, width, height, hdr) })
        assertEquals(listOf(MediaInfo.Audio(1, "aac", 1, "en", null, true), MediaInfo.Audio(2, "aac", 1, "fr", null, false)), info.audio.map { it.copy(title = null) })
        assertEquals(listOf(MediaInfo.Subtitle(3, "subrip", "en", null, false, false, true)), info.subtitles.map { it.copy(title = null) })
        val refused = CoroutineScope(Dispatchers.Main.immediate).async { runCatching { player.read(web.url("/refused").toString()) } }
        waitFor("the refusal") { refused.isCompleted }
        assertEquals(403, (refused.getCompleted().exceptionOrNull() as PlayerError).status)
    }

    @Test fun `disc Dolby Vision plays as its base layer`() {
        fun format(codecs: String) = Format.Builder().setSampleMimeType(MimeTypes.VIDEO_DOLBY_VISION).setCodecs(codecs).build()
        assertEquals(MimeTypes.VIDEO_H265, BaseLayerExtractors.baseLayer(format("dvhe.07.06")).sampleMimeType)
        for (other in listOf("dvhe.05.06", "dvhe.08.06")) assertEquals(MimeTypes.VIDEO_DOLBY_VISION, BaseLayerExtractors.baseLayer(format(other)).sampleMimeType)
    }
}
