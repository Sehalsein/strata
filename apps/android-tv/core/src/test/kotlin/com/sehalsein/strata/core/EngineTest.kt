@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package com.sehalsein.strata.core

import com.sehalsein.strata.core.model.*
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.playback.*
import com.sehalsein.strata.core.playback.VideoPlayer.Phase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.Job
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

class EngineTest {
    /** A player whose clock the test moves. */
    private class FakePlayer : VideoPlayer {
        override var listener: VideoPlayer.Listener? = null
        override var phase = Phase.Idle
        override var positionMs = 0L
        override var lengthMs = 0L
        override var reachMs = 0L
        override var audioTracks = emptyList<PlayerTrack>()
        override var textTracks = emptyList<PlayerTrack>()
        val opened = mutableListOf<MediaSource>()
        /** What opening does: null plays; or the error it answers with. */
        var errors = ArrayDeque<PlayerError?>()
        var running = false
        var audio: Int? = null
        var text: Int? = null
        var reads = 0

        override fun open(source: MediaSource, play: Boolean) {
            opened += source
            positionMs = source.startMs
            running = play
            val error = errors.removeFirstOrNull()
            if (error != null) { phase = Phase.Idle; listener?.onError(error) } else say(Phase.Ready)
        }
        fun say(phase: Phase) { this.phase = phase; listener?.onPhase(phase) }
        override fun play() { running = true }
        override fun pause() { running = false }
        override fun seekTo(ms: Long) { positionMs = ms }
        override fun stop() { phase = Phase.Idle; positionMs = 0; running = false }
        override fun selectAudio(track: Int) { audio = track }
        override fun selectText(track: Int?) { text = track }
        override suspend fun read(url: String): MediaInfo { reads++; return MediaInfo("mkv", 1000) }
    }

    private class Ask(val candidateId: String?, val startMs: Long?, val audio: Int?, val caps: ClientCaps)

    private class FakeServer : PlaybackServer {
        val asks = mutableListOf<Ask>()
        val log = mutableListOf<String>()
        val reports = mutableListOf<PlayReport>()
        val progress = mutableListOf<Long>()
        var answer: (Ask) -> PlayOutcome = { PlayOutcome.Started(file()) }
        var sources = emptyList<Candidate>()
        /** Beyond its library. */
        var discovered = emptyList<Candidate>()
        var vtt = "WEBVTT\n\n00:10.000 --> 00:12.000\nHello"
        var linkFails = false
        override suspend fun play(target: PlaybackTarget, caps: ClientCaps, candidateId: String?, startMs: Long?, audioStreamIndex: Int?, subtitleLanguage: String?): PlayOutcome =
            Ask(candidateId, startMs, audioStreamIndex, caps).let { asks += it; answer(it) }
        override suspend fun sources(target: PlaybackTarget, discover: Boolean, refresh: Boolean) = SourceList(if (discover) discovered else sources)
        override suspend fun sendMediaInfo(fileId: Long, info: MediaInfo) { log += "info $fileId" }
        override suspend fun refreshLink(sessionId: String): String {
            if (linkFails) throw StrataException.http(404, "gone")
            return "https://cdn2.example/fresh"
        }
        override suspend fun stopPlayback(sessionId: String) { log += "stop $sessionId" }
        override suspend fun waitForPlaylist(url: String) { log += "wait" }
        override suspend fun subtitles(link: String, maxWaitMs: Long) = vtt
        override suspend fun setPick(target: PlaybackTarget, candidateId: String?) { log += "pick $candidateId" }
        override suspend fun reportProgress(target: PlaybackTarget, positionMs: Long, durationMs: Long, sessionId: String?) { progress += positionMs; log += "progress $positionMs" }
        override suspend fun reportPlay(target: PlaybackTarget, report: PlayReport) { reports += report }
        override fun isOwn(link: String) = link.startsWith("http://den")
    }

    private companion object {
        const val HOUR = 3_600_000L
        val english = AudioTrack(1, "aac", 2, "eng", selected = true)
        fun copy(id: String, provider: Provider = Provider.Linked) = Candidate(id, id.hashCode().toLong(), provider, id)
        fun file(id: String = "a", start: Long = 0, provider: Provider = Provider.Linked, audio: List<AudioTrack> = listOf(english), subtitles: List<SubtitleTrack> = emptyList(), selected: String? = null, next: NextEpisode? = null, remembered: Boolean = false) =
            PlayResponse("s-$id", PlayResponse.Mode.Direct, "https://cdn.example/$id", seekToMs = start, durationMs = HOUR, candidate = copy(id, provider), audioTracks = audio, subtitleTracks = subtitles, selectedSubtitleId = selected, nextEpisode = next, remembered = remembered)
        fun hls(offset: Long, session: String = "h$offset") =
            PlayResponse(session, PlayResponse.Mode.Transcode, "http://den/$session.m3u8", startOffsetMs = offset, durationMs = HOUR, candidate = copy("a", Provider.Local), audioTracks = listOf(english, AudioTrack(2, "aac", 2, "fra")))
        val refused = PlayerError(PlayerError.Kind.Refused, "403 for https://cdn.example/a?token=secret", 403)
        val caps = DeviceProfile(setOf("video/avc", "video/hevc"), setOf("audio/mp4a-latm", "audio/ac3"), 2160).caps()
        val movie = WatchRequest(PlaybackTarget.movie(TitleRef("m", TitleType.Movie)), PlaybackMeta("Film"))
        val episode = WatchRequest(PlaybackTarget.episode(TitleRef("s", TitleType.Show), 1, 1), PlaybackMeta("Show", "S1 · E1"))
    }

    private class Rig(val test: TestScope) {
        val player = FakePlayer()
        val server = FakeServer()
        val scope = CoroutineScope(StandardTestDispatcher(test.testScheduler) + Job())
        val engine = PlaybackEngine(player, scope, { caps }, clock = { test.testScheduler.currentTime })
        val state get() = engine.state.value
        fun load(request: WatchRequest = movie) { engine.load(server, request); settle() }
        fun settle() = test.testScheduler.runCurrent()
        fun pass(ms: Long) { test.testScheduler.advanceTimeBy(ms); settle() }
        /** Lets the film run. */
        fun watch(ms: Long) { player.positionMs += ms; pass(300) }
        val failure get() = (state.status as PlaybackStatus.Failed).message
    }

    private fun rig(block: suspend Rig.() -> Unit) = runTest {
        val rig = Rig(this)
        try { rig.block() } finally { rig.scope.cancel() }
    }

    @Test fun `plays from the resume point and reports progress`() = rig {
        server.answer = { PlayOutcome.Started(file(start = 60_000)) }
        load()
        assertEquals(PlaybackStatus.Playing, state.status)
        assertNull("the server knows where", server.asks.single().startMs)
        assertEquals(60_000L, player.opened.single().startMs)
        assertEquals(60_000L, engine.positionMs.value)
        watch(5_000)
        assertEquals(65_000L, engine.positionMs.value)
        assertEquals("not every tick", listOf(60_000L), server.progress)
        pass(10_000)
        assertEquals(listOf(60_000L, 65_000L), server.progress)
        engine.pause(); settle()
        assertEquals(PlaybackStatus.Paused, state.status)
        assertFalse(player.running)
        player.positionMs = 70_000
        var saved: PlaybackTarget? = null
        engine.onProgressSaved = { saved = it }
        engine.stop(); settle()
        assertEquals(70_000L, server.progress.last())
        assertEquals("the last position, then the end of the session", listOf("progress 70000", "stop s-a"), server.log.takeLast(2))
        assertEquals(movie.target, saved)
        assertEquals(PlaybackStatus.Idle, state.status)
    }

    @Test fun `nothing is reported for what never played`() = rig {
        server.answer = { throw StrataException.http(404, "No copy of this yet.") }
        load()
        assertEquals("No copy of this yet.", failure)
        assertEquals("asking the server", server.reports.single().attempts.single().stage)
        engine.stop(); settle()
        assertTrue(server.progress.isEmpty())
    }

    @Test fun `asks again while the server gets it ready`() = rig {
        var ready = false
        server.answer = { if (ready) PlayOutcome.Started(file()) else PlayOutcome.Preparing(PreparingStatus("Getting it ready", progress = 0.4)) }
        load()
        assertTrue(state.status is PlaybackStatus.Preparing)
        ready = true
        pass(5_000)
        assertEquals(PlaybackStatus.Playing, state.status)
    }

    @Test fun `reads a file for a server that can't, once`() = rig {
        server.answer = { if (server.log.any { it.startsWith("info") }) PlayOutcome.Started(file()) else PlayOutcome.Probe(NeedsProbe(9, "https://cdn.example/f")) }
        load()
        assertEquals(PlaybackStatus.Playing, state.status)
        assertEquals("the same file again", listOf(null, "file:9"), server.asks.map { it.candidateId })
        server.answer = { PlayOutcome.Probe(NeedsProbe(9, "https://cdn.example/f")) }
        load()
        assertTrue(state.status is PlaybackStatus.Failed)
        assertEquals(2, player.reads)
    }

    @Test fun `another copy when one won't open`() = rig {
        server.sources = listOf(copy("a"), copy("big").copy(availability = "uncached"), copy("b"))
        server.answer = { PlayOutcome.Started(file(it.candidateId ?: "a", remembered = it.candidateId == null)) }
        player.errors.add(refused)
        load()
        assertEquals(PlaybackStatus.Playing, state.status)
        assertEquals("not one the server has to download", listOf(null, "b"), server.asks.map { it.candidateId })
        assertTrue("forgets the one that failed, keeps the one that played", server.log.containsAll(listOf("pick null", "pick b", "stop s-a")))
        val report = server.reports.single()
        assertEquals(PlayReport.Outcome.Recovered, report.outcome)
        assertFalse("no keys in reports", report.toString().contains("secret"))
        assertEquals("cdn.example", report.attempts[0].servers.single().host)
    }

    @Test fun `a found copy the server turns down, or that won't open, is passed over`() = rig {
        server.discovered = listOf(copy("x"), copy("y"), copy("z"))
        server.answer = { if (it.candidateId == "x") throw StrataException.http(422, "That copy doesn't have this in it.") else PlayOutcome.Started(file(it.candidateId!!)) }
        player.errors.add(refused)
        load(movie.copy(candidateId = "x"))
        assertEquals(listOf("x", "y", "z"), server.asks.map { it.candidateId })
        assertEquals(PlaybackStatus.Playing, state.status)
    }

    @Test fun `a picked copy the server turns down says why`() = rig {
        server.discovered = listOf(copy("y"))
        server.answer = { throw StrataException.http(422, "That copy doesn't have this in it.") }
        load(movie.copy(candidateId = "x", picked = true))
        assertEquals("That copy doesn't have this in it.", failure)
        assertEquals(1, server.asks.size)
    }

    @Test fun `a length only the player knows`() = rig {
        server.answer = { PlayOutcome.Started(file().copy(durationMs = 0)) }
        player.lengthMs = HOUR
        load()
        assertEquals(HOUR, state.durationMs)
        engine.seekTo(HOUR * 2); settle()
        assertEquals(HOUR, engine.positionMs.value)
    }

    @Test fun `gives up after a few copies`() = rig {
        server.sources = List(9) { copy("c$it") }
        server.answer = { PlayOutcome.Started(file(it.candidateId ?: "c0")) }
        repeat(9) { player.errors.add(refused) }
        load()
        assertEquals("Tried 4 copies and none would play here. Choose another source.", failure)
        assertEquals(4, server.asks.size)
    }

    @Test fun `a copy they picked isn't swapped`() = rig {
        server.sources = listOf(copy("b"))
        player.errors.add(refused)
        load(movie.copy(candidateId = "a", picked = true))
        assertEquals("This copy's server refused it (403). Choose another source.", failure)
        assertEquals(1, server.asks.size)
        engine.playSource("b"); settle()
        assertEquals(PlaybackStatus.Playing, state.status)
        assertTrue("pick a" in server.log) // the fake always answers with "a"
    }

    @Test fun `the server converts its own file when a decoder can't take it`() = rig {
        server.answer = { if (it.caps.videoCodecs.isEmpty()) PlayOutcome.Started(hls(0)) else PlayOutcome.Started(file(provider = Provider.Local)) }
        player.errors.add(PlayerError(PlayerError.Kind.Decoder, "hevc 4:2:2"))
        load()
        assertEquals(PlaybackStatus.Playing, state.status)
        assertEquals("a", server.asks[1].candidateId)
        assertTrue(player.opened.last().isHls)
        assertTrue("wait" in server.log)
    }

    @Test fun `sound this TV can't play`() = rig {
        val dts = AudioTrack(1, "dts", 6, "eng", selected = true)
        val ac3 = AudioTrack(2, "ac3", 6, "en")
        val commentary = AudioTrack(3, "aac", 8, "en", "Commentary")
        // The file has a track it can: played from the file.
        player.audioTracks = listOf(PlayerTrack("2", null, "en"), PlayerTrack("3", null, "en"), PlayerTrack("4", null, "en"))
        server.answer = { PlayOutcome.Started(file(audio = listOf(dts, ac3, commentary))) }
        load()
        assertEquals(2, state.activeAudio)
        assertEquals(1, player.audio)
        // It hasn't, and it's the server's own file: converted there.
        server.answer = { if (it.caps.deviceRemux) PlayOutcome.Started(file(provider = Provider.Local, audio = listOf(dts))) else PlayOutcome.Started(hls(0)) }
        load()
        assertEquals(PlaybackStatus.Playing, state.status)
        assertTrue(state.session!!.mode.isHls)
        // Someone else's file: said, not played silent.
        server.answer = { PlayOutcome.Started(file(audio = listOf(dts))) }
        load(movie.copy(candidateId = "a", picked = true))
        assertEquals("This copy's sound is DTS, which this TV can't play. Choose another source.", failure)
    }

    @Test fun `seeking the server's stream`() = rig {
        server.answer = { PlayOutcome.Started(hls(it.startMs ?: 600_000)) }
        load()
        assertEquals(600_000L, engine.positionMs.value)
        player.reachMs = 120_000
        engine.seekTo(660_000); settle()
        assertEquals("in place", 60_000L, player.positionMs)
        assertEquals(1, server.asks.size)
        // Three quick skips past the end of it: one new stream, where the last one lands.
        repeat(3) { engine.skip(100_000); pass(100) }
        assertEquals(1, server.asks.size)
        pass(500)
        assertEquals(2, server.asks.size)
        assertEquals(960_000L, server.asks.last().startMs)
        assertEquals("the same copy", "a", server.asks.last().candidateId)
        assertEquals(PlaybackStatus.Playing, state.status)
        assertEquals(960_000L, engine.positionMs.value)
        assertTrue("stop h600000" in server.log)
        engine.selectAudio(state.audioTracks[1]); pass(10)
        assertEquals(2, server.asks.last().audio)
        assertEquals(960_000L, server.asks.last().startMs)
    }

    @Test fun `a link that expires part way`() = rig {
        load()
        watch(50_000)
        player.listener!!.onError(refused); settle()
        assertEquals("https://cdn2.example/fresh", player.opened.last().url)
        assertEquals(50_000L, player.opened.last().startMs)
        assertEquals(PlaybackStatus.Playing, state.status)
        assertEquals(50_000L, engine.positionMs.value)
        server.linkFails = true
        player.listener!!.onError(refused); settle()
        assertTrue(state.status is PlaybackStatus.Failed)
        assertEquals("what was watched is kept", 50_000L, server.progress.last())
        server.linkFails = false
        engine.retry(); settle()
        assertEquals(50_000L, server.asks.last().startMs)
        assertEquals(PlaybackStatus.Playing, state.status)
    }

    @Test fun `a stall gets a fresh link, and pausing doesn't`() = rig {
        load()
        watch(5_000)
        player.say(Phase.Buffering)
        assertTrue(state.isBuffering)
        pass(11_000)
        assertEquals(1, player.opened.size)
        pass(1_500)
        assertEquals(2, player.opened.size)
        engine.pause()
        player.say(Phase.Buffering)
        pass(60_000)
        assertEquals(2, player.opened.size)
    }

    @Test fun `the server's stream comes back after it was dropped`() = rig {
        server.answer = { PlayOutcome.Started(hls(it.startMs ?: 0, "h${server.asks.size}")) }
        load()
        watch(30_000)
        player.listener!!.onError(PlayerError(PlayerError.Kind.Refused, "404", 404)); pass(1_100)
        assertEquals(30_000L, server.asks.last().startMs)
        assertEquals(PlaybackStatus.Playing, state.status)
    }

    @Test fun `the end, and a stream cut short`() = rig {
        load()
        player.positionMs = HOUR - 3_000
        player.say(Phase.Ended); settle()
        assertEquals(PlaybackStatus.Ended, state.status)
        assertEquals(HOUR, server.progress.last())
        load()
        player.positionMs = HOUR / 2
        player.say(Phase.Ended); settle()
        assertEquals("not saved as watched", HOUR / 2, server.progress.last())
        assertTrue("nor on to the next episode", "before the end" in failure)
        engine.retry(); settle()
        assertEquals("on from there", HOUR / 2, server.asks.last().startMs)
        // The file itself is shorter than the server thought: that's its end.
        player.lengthMs = HOUR - 120_000
        load()
        player.positionMs = HOUR - 120_000
        player.say(Phase.Ended); settle()
        assertEquals(PlaybackStatus.Ended, state.status)
    }

    @Test fun `an add-on's message isn't the film`() = rig {
        player.lengthMs = 20_000
        load(movie.copy(candidateId = "a", picked = true))
        assertTrue(failure, "short message" in failure)
        assertTrue(server.progress.isEmpty())
    }

    @Test fun subtitles() = rig {
        val inside = SubtitleTrack("s3", "subrip", "eng", embedded = true, streamIndex = 3)
        val picture = SubtitleTrack("s4", "hdmv_pgs_subtitle", "fre", embedded = false, streamIndex = 4)
        val added = SubtitleTrack("a0", "srt", "eng", external = true, url = "http://den/x.vtt", label = "English · Add-on")
        player.textTracks = listOf(PlayerTrack("4", null, "en"), PlayerTrack("5", null, "fr"))
        server.answer = { PlayOutcome.Started(file(subtitles = listOf(inside, picture, added), selected = "s4", next = NextEpisode("e2", 1, 2, "Two", available = true))) }
        load(episode)
        assertEquals("s4", state.activeSubtitleId)
        assertEquals("pictures too", 1, player.text)
        engine.selectSubtitles(added); settle()
        assertNull(player.text)
        assertNull(engine.cue.value)
        watch(11_000)
        assertEquals("Hello", engine.cue.value)
        watch(5_000)
        assertNull(engine.cue.value)
        // Their pick goes on to the next episode, in place of the server's.
        engine.playNext(); settle()
        assertEquals("a0", state.activeSubtitleId)
        assertEquals("S1 · E2 · Two", state.meta?.subtitle)
        assertEquals("from the start", 0L, server.asks.last().startMs)
        engine.selectSubtitles(null); settle()
        engine.playNext(); settle()
        assertNull("off stays off", state.activeSubtitleId)
    }

    @Test fun `a picture track in the server's own stream can't be offered`() = rig {
        val picture = SubtitleTrack("s4", "hdmv_pgs_subtitle", "fre")
        val text = SubtitleTrack("s3", "subrip", "eng", url = "http://den/s3.vtt")
        server.answer = { PlayOutcome.Started(hls(0).copy(subtitleTracks = listOf(picture, text), selectedSubtitleId = "s3")) }
        load()
        assertEquals(listOf("s3"), state.subtitleTracks.map { it.id })
        assertEquals("s3", state.activeSubtitleId)
    }

    @Test fun `another app takes the sound`() = rig {
        load()
        player.listener!!.onWantsToPlay(false); settle()
        assertEquals(PlaybackStatus.Paused, state.status)
        player.listener!!.onWantsToPlay(true); settle()
        assertEquals(PlaybackStatus.Playing, state.status)
    }

    @Test fun `off screen and back`() = rig {
        load()
        watch(42_000)
        engine.park(); settle()
        assertEquals(Phase.Idle, player.phase)
        assertEquals(42_000L, server.progress.last())
        assertTrue("stop s-a" in server.log)
        engine.unpark(); settle()
        assertEquals(42_000L, server.asks.last().startMs)
        assertEquals("a", server.asks.last().candidateId)
        assertEquals("waits for them", PlaybackStatus.Paused, state.status)
        assertFalse(player.running)
        engine.play()
        assertTrue(player.running)
    }

    @Test fun `leaving while it starts`() = rig {
        server.answer = { PlayOutcome.Preparing(PreparingStatus(progress = 0.1)) }
        load()
        engine.stop()
        pass(60_000)
        assertEquals(1, server.asks.size)
        assertEquals(PlaybackStatus.Idle, state.status)
    }

    @Test fun `links are cut to their host`() {
        assertEquals("404 for https://cdn.example/… now", PlaybackEngine.redact("404 for https://cdn.example/dl/1?token=abc now"))
        assertEquals("token=… failed", PlaybackEngine.redact("token=abc failed"))
    }
}
