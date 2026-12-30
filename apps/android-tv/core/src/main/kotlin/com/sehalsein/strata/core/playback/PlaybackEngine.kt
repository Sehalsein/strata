package com.sehalsein.strata.core.playback

import com.sehalsein.strata.core.model.AudioTrack
import com.sehalsein.strata.core.model.Candidate
import com.sehalsein.strata.core.model.ClientCaps
import com.sehalsein.strata.core.model.Formatting
import com.sehalsein.strata.core.model.LanguageName
import com.sehalsein.strata.core.model.NextEpisode
import com.sehalsein.strata.core.model.PlayOutcome
import com.sehalsein.strata.core.model.PlayReport
import com.sehalsein.strata.core.model.PlayResponse
import com.sehalsein.strata.core.model.PlaybackTarget
import com.sehalsein.strata.core.model.PreparingStatus
import com.sehalsein.strata.core.model.Provider
import com.sehalsein.strata.core.model.SubtitleTrack
import com.sehalsein.strata.core.net.StrataException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import java.net.URI

/** What the player shows for the title. */
data class PlaybackMeta(
    val title: String,
    /** The episode, or the movie's year. */
    val subtitle: String? = null,
    val artworkUrl: String? = null,
    val logoUrl: String? = null,
)

/** A play someone asked for. */
data class WatchRequest(
    val target: PlaybackTarget,
    val meta: PlaybackMeta,
    /** A source they picked, or the one the server found; null leaves it to the server. */
    val candidateId: String? = null,
    /** They picked it themselves: it isn't swapped for another when it won't play. */
    val picked: Boolean = false,
    /** Null resumes from the server's saved progress. */
    val startMs: Long? = null,
)

sealed interface PlaybackStatus {
    data object Idle : PlaybackStatus
    data object Loading : PlaybackStatus
    /** The server is getting the source ready; it's asked again until it is. */
    data class Preparing(val status: PreparingStatus) : PlaybackStatus
    data object Playing : PlaybackStatus
    data object Paused : PlaybackStatus
    data object Ended : PlaybackStatus
    data class Failed(val message: String) : PlaybackStatus
}

/** What a start is doing, for the loading screen. */
enum class LoadingStep(val label: String, val slowLabel: String) {
    Finding("Asking the server for the best copy…", "The server is still looking for a copy. This can take a moment."),
    Reading("Checking the file's video and audio…", "Still checking the file. Large files take longer."),
    PreparingStream("The server is getting the stream ready…", "The server is still getting the stream ready. This can take a moment."),
    Connecting("Connecting to the file…", "Still connecting to the file. The server holding it is slow to answer."),
}

data class PlaybackState(
    val status: PlaybackStatus = PlaybackStatus.Idle,
    val step: LoadingStep? = null,
    /** Said while a copy that wouldn't open is passed over for another. */
    val fallbackNote: String? = null,
    val isBuffering: Boolean = false,
    val target: PlaybackTarget? = null,
    val meta: PlaybackMeta? = null,
    val session: PlayResponse? = null,
    val durationMs: Long = 0,
    val audioTracks: List<AudioTrack> = emptyList(),
    /** The playing audio track's stream index. */
    val activeAudio: Int? = null,
    /** Those that can be shown here. */
    val subtitleTracks: List<SubtitleTrack> = emptyList(),
    val activeSubtitleId: String? = null,
    val isLoadingSubtitles: Boolean = false,
    /** Something to say for a moment: a track that can't be shown or played. */
    val notice: String? = null,
    val skipPlan: SkipPlan = SkipPlan.Empty,
    val nextEpisode: NextEpisode? = null,
) {
    val isStarting: Boolean get() = status is PlaybackStatus.Idle || status is PlaybackStatus.Loading || status is PlaybackStatus.Preparing
    val isPlaying: Boolean get() = status is PlaybackStatus.Playing
    val nextTarget: PlaybackTarget? get() = nextEpisode?.let { target?.with(it) }
}

/**
 * Plays what the server says to play, on the device's [VideoPlayer]. This class has what's
 * Strata's own, and the same rules as the Apple apps' `PlayerEngine`: asking the server, trying
 * another copy when one won't play, fresh links for expired ones, new streams for seeks the
 * server's HLS can't reach, subtitles, progress and the admins' reports.
 *
 * Every time here is media time, in milliseconds into the title, wherever the server's stream
 * starts. Everything runs on [scope]'s one thread (the main one); [scope] outlives the player
 * screen, so the last progress still reaches the server.
 */
class PlaybackEngine(
    private val player: VideoPlayer,
    private val scope: CoroutineScope,
    /** What the device plays now: asked for each play, as a receiver can be plugged in meanwhile. */
    private val caps: suspend () -> ClientCaps,
    /** The device's own Subtitle Language (ISO 639-1); null leaves it to the server. */
    private val subtitleLanguage: () -> String? = { null },
    private val appVersion: String? = null,
    /** A clock that only goes forward, in milliseconds. */
    private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
) : VideoPlayer.Listener {
    private val mutableState = MutableStateFlow(PlaybackState())
    val state: StateFlow<PlaybackState> = mutableState.asStateFlow()

    private val mutablePosition = MutableStateFlow(0L)
    /** Media time. Its own flow, as it changes several times a second. */
    val positionMs: StateFlow<Long> = mutablePosition.asStateFlow()

    private val mutableCue = MutableStateFlow<String?>(null)
    /** The line to draw from the server's subtitles; the player draws those inside the file itself. */
    val cue: StateFlow<String?> = mutableCue.asStateFlow()

    /** Told when a title's position has reached the server for good: Continue Watching moves on. */
    var onProgressSaved: (PlaybackTarget) -> Unit = {}

    /** Subtitles as the person left them. */
    private sealed interface Subtitles {
        data object Off : Subtitles
        data class Track(val track: SubtitleTrack) : Subtitles
    }

    /** How much of the work the server does for a file on its own disk. */
    private enum class Help { None, Repackage, Transcode }

    private var server: PlaybackServer? = null
    private var request: WatchRequest? = null
    private var timeline = MediaTimeline(0, 0, false)
    private var help = Help.None
    /** What the person picked in this player; null until they do. Up Next carries it on. */
    private var chosenSubtitles: Subtitles? = null
    private var cues: CueTrack? = null

    /** The one start, restart or relink under way: a new one takes its place. */
    private var work: Job? = null
    private var subtitleWork: Job? = null
    private var stallWatch: Job? = null
    private var ticker: Job? = null
    private var starting: CompletableDeferred<Unit>? = null

    /** Something played, so there's a real position to report (0 would wipe the saved one). */
    private var hasPlayed = false
    private var wantsToPlay = false
    /** Media time a restart is on its way to: the player's clock isn't trusted until it's there. */
    private var restartingAt: Long? = null
    private var relinks = 0
    private var restarts = 0
    private var attempts = mutableListOf<PlayReport.Attempt>()
    private var parked: Parked? = null

    private class Parked(val server: PlaybackServer, val request: WatchRequest, val play: Boolean, val subtitles: Subtitles?)

    init {
        player.listener = this
    }

    // Loading

    /** Starts a play, in place of whatever was playing. */
    fun load(server: PlaybackServer, request: WatchRequest) = load(server, request, subtitles = null)

    private fun load(server: PlaybackServer, request: WatchRequest, subtitles: Subtitles?, play: Boolean = true) {
        teardown()
        this.server = server
        this.request = request
        chosenSubtitles = subtitles
        wantsToPlay = play
        attempts = mutableListOf()
        mutablePosition.value = request.startMs ?: 0
        mutableState.value = PlaybackState(PlaybackStatus.Loading, target = request.target, meta = request.meta)
        work = launchWork { start(server, request) }
    }

    /** Runs as the current work; a failure ends the play. */
    private fun launchWork(block: suspend () -> Unit) = scope.launch(start = CoroutineStart.UNDISPATCHED) {
        try {
            block()
        } catch (failure: PlayFailure) {
            fail(failure.message)
        } catch (e: StrataException) {
            // The server's own refusal ("no copy of this yet"). One that couldn't be reached can't hear about it either.
            if (e.kind != StrataException.Kind.Network) attempts += PlayReport.Attempt(stage = "asking the server", error = e.message)
            fail(e.message, report = e.kind != StrataException.Kind.Network)
        }
    }

    /**
     * Plays the asked source, or the server's choice. When a copy won't play here, the server
     * is asked to repackage or convert it (a file on its own disk only), then the next copy it
     * lists that's ready is tried. A copy the person picked isn't swapped: they're told, with
     * Choose Source.
     */
    private suspend fun start(server: PlaybackServer, request: WatchRequest) {
        var candidateId = request.candidateId
        var others: List<Candidate>? = null
        // Play named a copy found beyond the library, so that's where the others are too.
        var canDiscover = request.candidateId != null
        val failedCandidates = mutableSetOf<String>()
        val failedFiles = mutableSetOf<Long>()
        var copies = 1
        val probed = mutableSetOf<Long>()
        while (true) {
            var play: PlayResponse? = null
            try {
                play = try {
                    ask(server, request.target, candidateId, request.startMs, null, probed)
                } catch (e: StrataException) {
                    // The server turned down the copy it was given, which it doesn't look past itself.
                    if (e.status != 422 || candidateId == null || request.picked) throw e
                    throw PlayFailure(e.message, "asking the server")
                }
                open(server, play, isNew = true)
                mutableState.update { it.copy(fallbackNote = null, step = null) }
                if (attempts.isNotEmpty()) {
                    attempts += PlayReport.Attempt(play.candidate.fileId, play.candidate.reportLabel)
                    report(PlayReport.Outcome.Recovered, "Played after ${attempts.size - 1} failed ${if (attempts.size == 2) "attempt" else "attempts"}.")
                }
                // The person's pick, or the copy that played after others didn't: where Play starts next time.
                if (request.picked || copies > 1) remember(server, request.target, play.candidate.id)
                return
            } catch (failure: PlayFailure) {
                attempts += PlayReport.Attempt(play?.candidate?.fileId, play?.candidate?.reportLabel, failure.stage, failure.detail ?: failure.message, failure.servers)
                val more = play?.let { moreHelp(it, failure) }
                if (more != null) {
                    help = more
                    candidateId = play.candidate.id
                    mutableState.update { it.copy(status = PlaybackStatus.Loading, fallbackNote = "This TV can't play that file as it is. The server is converting it…") }
                    continue
                }
                if (request.picked) throw failure
                val none = "Tried $copies copies and none would play here. Choose another source."
                if (copies > MAX_FALLBACKS) throw PlayFailure(none)
                play?.let { failedCandidates += it.candidate.id; failedFiles += it.candidate.fileId }
                failure.fileId?.let { failedFiles += it }
                candidateId?.let { failedCandidates += it }
                // The copy the server went back to for them doesn't play here: it stops going back.
                if (play?.remembered == true) remember(server, request.target, null)
                if (others == null) others = quietly { server.sources(request.target).items }.orEmpty()
                fun next() = others.orEmpty().firstOrNull { it.id !in failedCandidates && it.fileId !in failedFiles && it.readiness != Candidate.Readiness.Download }
                if (next() == null && canDiscover) {
                    canDiscover = false
                    others = quietly { server.sources(request.target, discover = true).items }.orEmpty()
                }
                val next = next()
                    ?: throw if (copies > 1) PlayFailure(none) else failure
                copies++
                help = Help.None
                candidateId = next.id
                val label = listOfNotNull(Formatting.resolution(next.resolution), next.source?.uppercase()).joinToString(" · ").ifEmpty { "another source" }
                mutableState.update {
                    it.copy(status = PlaybackStatus.Loading, fallbackNote = "${failure.why} Switching to $label (try $copies of ${MAX_FALLBACKS + 1})…")
                }
            }
        }
    }

    /** What else the server could do for a file that wouldn't play here. It only streams files on its own disk. */
    private fun moreHelp(play: PlayResponse, failure: PlayFailure): Help? {
        if (play.candidate.provider != Provider.Local || play.mode == PlayResponse.Mode.Transcode) return null
        return when {
            failure.reason == PlayFailure.Reason.Sound && help == Help.None -> Help.Repackage
            failure.reason == PlayFailure.Reason.Format && help == Help.None && !play.mode.isHls -> Help.Repackage
            (failure.reason == PlayFailure.Reason.Decoder || failure.reason == PlayFailure.Reason.Format) && help != Help.Transcode -> Help.Transcode
            else -> null
        }
    }

    /** Asks the server for a play, again while it gets the source ready, and reads the file for it when it can't. */
    private suspend fun ask(
        server: PlaybackServer, target: PlaybackTarget, candidateId: String?, startMs: Long?, audio: Int?, probed: MutableSet<Long>,
    ): PlayResponse {
        var candidate = candidateId
        val device = caps()
        val caps = when (help) {
            Help.None -> device
            Help.Repackage -> DeviceProfile.repackaged(device)
            Help.Transcode -> DeviceProfile.transcoded(device)
        }
        while (true) {
            mutableState.update { it.copy(step = LoadingStep.Finding) }
            when (val outcome = server.play(target, caps, candidate, startMs, audio, subtitleLanguage())) {
                is PlayOutcome.Started -> return outcome.response
                is PlayOutcome.Preparing -> {
                    mutableState.update { it.copy(status = PlaybackStatus.Preparing(outcome.status)) }
                    delay(PREPARE_POLL_MS)
                }
                is PlayOutcome.Probe -> {
                    val (fileId, url) = outcome.file
                    // Once a file, so a server that keeps asking can't loop forever.
                    if (!probed.add(fileId)) throw PlayFailure("The server couldn't use what this file holds. Pick another source.", stage = "reading", fileId = fileId)
                    if (!isWebLink(url)) throw PlayFailure("This file's link isn't one the app can open. Pick another source.", stage = "reading", fileId = fileId)
                    mutableState.update { it.copy(status = PlaybackStatus.Loading, step = LoadingStep.Reading) }
                    val info = try {
                        player.read(url)
                    } catch (e: PlayerError) {
                        val why = redact(e.message)
                        throw PlayFailure("This file couldn't be read ($why). Pick another source.", "reading", why, PlayFailure.Reason.Unreachable, serversOf(url, why), fileId)
                    }
                    server.sendMediaInfo(fileId, info)
                    // The same file: the one the server chose, if none was named.
                    candidate = candidate ?: "file:$fileId"
                }
            }
        }
    }

    /** Opens a play's stream and returns once it's running. [isNew]: a new title, not the same one again elsewhere. */
    private suspend fun open(server: PlaybackServer, play: PlayResponse, isNew: Boolean) {
        val previous = mutableState.value.session
        var installed = false
        try {
            if (!isWebLink(play.url)) throw PlayFailure("This copy's link isn't one the app can open. Choose another source.", stage = "connecting")
            val sound = soundFor(play)
            if (play.mode.isHls) {
                mutableState.update { it.copy(step = LoadingStep.PreparingStream) }
                server.waitForPlaylist(play.url)
            }
            currentCoroutineContext().ensureActive()
            installed = true
            install(server, play, sound, isNew)
            if (previous != null && previous.sessionId != play.sessionId) endSession(server, previous.sessionId)
        } finally {
            // Opened on the server for nothing: a newer start took over, or it can't be played.
            if (!installed && play.sessionId != previous?.sessionId) endSession(server, play.sessionId)
        }
        val ready = CompletableDeferred<Unit>()
        starting = ready
        try {
            player.open(MediaSource(play.url, play.mode.isHls, play.seekToMs, play.remux?.stripDolbyVision == true), wantsToPlay)
            withTimeout(START_TIMEOUT_MS) { ready.await() }
        } catch (_: TimeoutCancellationException) {
            player.stop()
            throw PlayFailure("The stream didn't start in time. Try again.", "starting", "no picture after ${START_TIMEOUT_MS / 1000}s", PlayFailure.Reason.Unreachable, serversOf(play.url, "too slow"))
        } catch (e: PlayerError) {
            player.stop()
            throw failure(e, play)
        } finally {
            starting = null
        }
        if (!play.mode.isHls && isStandIn(player.lengthMs, play.durationMs)) {
            player.stop()
            throw PlayFailure(STAND_IN, "starting", "a ${player.lengthMs / 1000}s video for one of ${play.durationMs / 1000}s", PlayFailure.Reason.Unreachable)
        }
        running(play, isNew)
    }

    private fun install(server: PlaybackServer, play: PlayResponse, sound: AudioTrack?, isNew: Boolean) {
        timeline = MediaTimeline(play)
        val showable = play.subtitleTracks.filter { it.url != null || (!play.mode.isHls && it.fileStreamIndex != null) }
        if (isNew) {
            subtitleWork?.cancel()
            cues = null
            mutableCue.value = null
        }
        mutableState.update {
            it.copy(
                session = play,
                step = if (play.mode.isHls) LoadingStep.PreparingStream else LoadingStep.Connecting,
                durationMs = play.durationMs,
                isBuffering = true,
                audioTracks = play.audioTracks,
                activeAudio = sound?.index,
                subtitleTracks = showable,
                activeSubtitleId = if (isNew) null else it.activeSubtitleId,
                skipPlan = SkipPlan(play.segments.orEmpty(), play.chapters, play.durationMs),
                nextEpisode = play.nextEpisode,
            )
        }
    }

    private fun running(play: PlayResponse, isNew: Boolean) {
        hasPlayed = true
        restartingAt = null
        measure()
        mutablePosition.value = timeline.toMedia(player.positionMs)
        mutableState.update { it.copy(status = if (wantsToPlay) PlaybackStatus.Playing else PlaybackStatus.Paused, isBuffering = false, step = null) }
        if (!play.mode.isHls) {
            mutableState.value.activeAudio?.let { index -> fileAudio(play, index)?.let(player::selectAudio) }
        }
        if (isNew) {
            val fromServer = play.subtitleTracks.firstOrNull { it.id == play.selectedSubtitleId }
            when (val chosen = chosenSubtitles) {
                // Off in the episode before: stays off.
                Subtitles.Off -> show(null)
                is Subtitles.Track -> show(matching(chosen.track, mutableState.value.subtitleTracks) ?: fromServer)
                null -> show(fromServer)
            }
        } else {
            // The same file: the server's lines are in media time and still right; one the
            // player reads itself is turned on again in the new stream.
            val active = mutableState.value.run { subtitleTracks.firstOrNull { it.id == activeSubtitleId } }
            if (cues == null) show(active)
        }
        startTicking()
        reportProgress(force = true)
    }

    /** A file whose length the server doesn't know: the player finds out. Its own HLS only shows the player a part. */
    private fun measure() {
        val state = mutableState.value
        val play = state.session ?: return
        val length = player.lengthMs
        if (state.durationMs > 0 || play.mode.isHls || length <= 0) return
        timeline = timeline.copy(durationMs = length)
        mutableState.update { it.copy(durationMs = length, skipPlan = SkipPlan(play.segments.orEmpty(), play.chapters, length)) }
    }

    // Sound

    /**
     * The audio to play. In a file handed over as it is, the server's pick can be in a format
     * this device can't play (DTS, TrueHD): then a track in the same language that it can,
     * which discs' files usually carry. With none, the server has to convert it.
     */
    private suspend fun soundFor(play: PlayResponse): AudioTrack? {
        val selected = play.selectedAudio ?: return null
        if (play.mode.isHls) return selected
        val playable = caps().audioCodecs
        if (selected.codec in playable) return selected
        val language = LanguageName.normalized(selected.language)
        play.audioTracks
            .filter { it.codec in playable && LanguageName.normalized(it.language) == language && !isCommentary(it) }
            .maxByOrNull { it.channels }
            ?.let { return it }
        val codec = Candidate.codecName(selected.codec)
        throw PlayFailure("This copy's sound is $codec, which this TV can't play. Choose another source.", "starting", "no decoder for ${selected.codec}", PlayFailure.Reason.Sound)
    }

    private fun isCommentary(track: AudioTrack) = track.title?.contains("comment", ignoreCase = true) == true

    private fun fileAudio(play: PlayResponse, index: Int): Int? =
        FileTracks.find(index, play.audioTracks.map { FileStream(it.index, it.language) }, player.audioTracks)

    /** Plays another audio track: switched in the file, or in a new stream when the server makes it. */
    fun selectAudio(track: AudioTrack) {
        val current = mutableState.value
        val play = current.session ?: return
        if (track.index == current.activeAudio || !hasPlayed) return
        scope.launch {
            val here = if (play.mode.isHls || track.codec !in caps().audioCodecs) null else fileAudio(play, track.index)
            if (mutableState.value.session?.sessionId != play.sessionId) return@launch
            when {
                here != null -> {
                    mutableState.update { it.copy(activeAudio = track.index) }
                    player.selectAudio(here)
                }
                play.mode.isHls -> restart(restartingAt ?: positionMs.value, audio = track.index, wait = 0)
                play.candidate.provider == Provider.Local -> {
                    help = Help.Repackage
                    restart(restartingAt ?: positionMs.value, audio = track.index, wait = 0)
                }
                else -> notice("This TV can't play ${Candidate.codecName(track.codec)} sound.")
            }
        }
    }

    // Transport

    fun play() {
        val status = mutableState.value.status
        if (mutableState.value.session == null || !hasPlayed || status is PlaybackStatus.Failed) return
        if (status is PlaybackStatus.Ended) return seekTo(0, thenPlay = true)
        wantsToPlay = true
        player.play()
        if (restartingAt == null) mutableState.update { it.copy(status = PlaybackStatus.Playing) }
    }

    fun pause() {
        wantsToPlay = false
        player.pause()
        if (!hasPlayed || mutableState.value.status is PlaybackStatus.Failed) return
        if (mutableState.value.status is PlaybackStatus.Playing) mutableState.update { it.copy(status = PlaybackStatus.Paused) }
        reportProgress(force = true)
    }

    fun togglePlay() = if (mutableState.value.isPlaying) pause() else play()

    fun skip(deltaMs: Long) = seekTo((restartingAt ?: positionMs.value) + deltaMs)

    /** Goes to a media time: in place where the stream reaches, else the server starts a new one there. */
    fun seekTo(ms: Long, thenPlay: Boolean = false) {
        if (!hasPlayed || mutableState.value.status is PlaybackStatus.Failed) return
        if (thenPlay) wantsToPlay = true
        val seek = if (restartingAt != null) MediaTimeline.Seek.Restart(timeline.clamp(ms)) else timeline.seek(ms, player.reachMs)
        mutablePosition.value = timeline.clamp(ms)
        when (seek) {
            is MediaTimeline.Seek.InPlace -> {
                player.seekTo(seek.streamMs)
                if (wantsToPlay) player.play()
                mutableState.update { it.copy(status = if (wantsToPlay) PlaybackStatus.Playing else PlaybackStatus.Paused) }
                updateCue()
                reportProgress(force = true)
            }
            is MediaTimeline.Seek.Restart -> restart(seek.mediaMs, mutableState.value.activeAudio, wait = RESTART_DEBOUNCE_MS)
        }
    }

    /** Asks the server for the stream again from [at], the same copy. [wait] lets quick seeks in a row become one. */
    private fun restart(at: Long, audio: Int?, wait: Long) {
        val server = server ?: return
        val session = mutableState.value.session ?: return
        val target = mutableState.value.target ?: return
        restartingAt = at
        mutablePosition.value = at
        updateCue()
        stallWatch?.cancel()
        work?.cancel()
        mutableState.update { it.copy(isBuffering = true) }
        work = launchWork {
            player.pause()
            delay(wait)
            val play = ask(server, target, session.candidate.id, at, audio, mutableSetOf())
            open(server, play, isNew = false)
        }
    }

    // Subtitles

    /** Shows a track, or none, and keeps to it for the episodes after. */
    fun selectSubtitles(track: SubtitleTrack?) {
        chosenSubtitles = track?.let { Subtitles.Track(it) } ?: Subtitles.Off
        show(track)
    }

    private fun show(track: SubtitleTrack?) {
        subtitleWork?.cancel()
        cues = null
        mutableCue.value = null
        val play = mutableState.value.session ?: return
        mutableState.update { it.copy(activeSubtitleId = track?.id, isLoadingSubtitles = false) }
        // Those in the file are read as it plays, pictures too: nothing for the server to convert.
        val inFile = track?.fileStreamIndex?.takeIf { !play.mode.isHls }?.let { index ->
            val streams = play.subtitleTracks.mapNotNull { t -> t.fileStreamIndex?.let { FileStream(it, t.language) } }
            FileTracks.find(index, streams, player.textTracks)
        }
        player.selectText(inFile)
        if (track == null || inFile != null) return
        val url = track.url
        val server = server
        if (url == null || server == null) {
            mutableState.update { it.copy(activeSubtitleId = null) }
            return notice("${track.displayTitle} can't be shown on this TV.")
        }
        mutableState.update { it.copy(isLoadingSubtitles = true) }
        subtitleWork = scope.launch {
            try {
                cues = CueTrack(WebVtt.parse(server.subtitles(url)))
                mutableState.update { it.copy(isLoadingSubtitles = false) }
                updateCue()
            } catch (e: StrataException) {
                mutableState.update { it.copy(isLoadingSubtitles = false, activeSubtitleId = null) }
                notice(e.message)
            }
        }
    }

    private fun updateCue() {
        mutableCue.value = cues?.textAt(positionMs.value)
    }

    private fun notice(text: String) {
        mutableState.update { it.copy(notice = text) }
        scope.launch {
            delay(NOTICE_MS)
            mutableState.update { if (it.notice == text) it.copy(notice = null) else it }
        }
    }

    // Next, again, and away

    /** Plays the next episode from its start. */
    fun playNext() {
        val now = mutableState.value
        val next = now.nextEpisode ?: return
        playEpisode(now.nextTarget ?: return, listOf(next.code, next.name).filter { it.isNotEmpty() }.joinToString(" · "), next.stillUrl)
    }

    /** Plays another episode of the show from its start, with the subtitles as they are. */
    fun playEpisode(target: PlaybackTarget, subtitle: String, stillUrl: String?) {
        val server = server ?: return
        val meta = mutableState.value.meta ?: return
        val subtitles = chosenSubtitles
        load(server, WatchRequest(target, meta.copy(subtitle = subtitle, artworkUrl = stillUrl ?: meta.artworkUrl), startMs = 0), subtitles)
    }

    /** Plays a source they picked, from where this one got to. */
    fun playSource(candidateId: String) {
        val request = request ?: return
        val server = server ?: return
        load(server, request.copy(candidateId = candidateId, picked = true, startMs = resumeMs()), chosenSubtitles)
    }

    /** What failed, again, from where it got to. */
    fun retry() {
        val request = request ?: return
        val server = server ?: return
        load(server, request.copy(startMs = resumeMs()), chosenSubtitles)
    }

    private fun resumeMs(): Long? = if (hasPlayed) restartingAt ?: positionMs.value else request?.startMs

    /** The app went off screen: lets go of the decoder and the stream, and remembers the place. */
    fun park() {
        val request = request ?: return
        val server = server ?: return
        if (parked != null) return
        val candidate = mutableState.value.session?.candidate?.id
        val parked = Parked(server, request.copy(candidateId = candidate ?: request.candidateId, startMs = resumeMs()), false, chosenSubtitles)
        val state = mutableState.value
        val failed = state.status is PlaybackStatus.Failed
        teardown()
        this.request = request
        this.server = server
        if (failed) return
        this.parked = parked
        mutablePosition.value = parked.request.startMs ?: 0
        mutableState.value = PlaybackState(PlaybackStatus.Loading, target = state.target, meta = state.meta, durationMs = state.durationMs)
    }

    /** Back on screen: opens it again where it was, paused. */
    fun unpark() {
        val parked = parked ?: return
        this.parked = null
        load(parked.server, parked.request, parked.subtitles, play = parked.play)
    }

    /** Stops playing: the last position is reported and the server's session ended. */
    fun stop() {
        teardown()
        request = null
        server = null
        mutableState.value = PlaybackState()
    }

    private fun teardown() {
        work?.cancel()
        subtitleWork?.cancel()
        stallWatch?.cancel()
        ticker?.cancel()
        starting = null
        parked = null
        if (hasPlayed) {
            followPlayer()
            if (mutableState.value.status !is PlaybackStatus.Failed) reportProgress(force = true, last = true)
        }
        val server = server
        val session = mutableState.value.session
        if (server != null && session != null) endSession(server, session.sessionId)
        player.stop()
        hasPlayed = false
        restartingAt = null
        help = Help.None
        relinks = 0
        restarts = 0
        lastReportAt = null
        lastReportedMs = null
        cues = null
        mutableCue.value = null
        mutablePosition.value = 0
    }

    private fun endSession(server: PlaybackServer, id: String) {
        // After any report still on its way, which names the session.
        scope.launch {
            sending?.join()
            quietly { server.stopPlayback(id) }
        }
    }

    // What the player says

    override fun onPhase(phase: VideoPlayer.Phase) {
        starting?.let {
            if (phase == VideoPlayer.Phase.Ready || phase == VideoPlayer.Phase.Ended) it.complete(Unit)
            return
        }
        if (!hasPlayed || restartingAt != null || mutableState.value.status is PlaybackStatus.Failed) return
        when (phase) {
            VideoPlayer.Phase.Ready -> {
                stallWatch?.cancel()
                mutableState.update { it.copy(isBuffering = false) }
            }
            VideoPlayer.Phase.Buffering -> {
                mutableState.update { it.copy(isBuffering = true) }
                watchForStall()
            }
            VideoPlayer.Phase.Ended -> ended()
            VideoPlayer.Phase.Idle -> Unit
        }
    }

    private fun ended() {
        stallWatch?.cancel()
        followPlayer()
        // A stream cut short also "ends". Only the real end counts as the whole title, or it's
        // saved as watched and the next episode starts.
        val play = mutableState.value.session ?: return
        val duration = mutableState.value.durationMs
        if (duration > 0 && duration - positionMs.value <= END_TOLERANCE_MS) {
            mutablePosition.value = duration
        } else if (duration > 0 && (play.mode.isHls || player.lengthMs <= 0 || player.lengthMs - player.positionMs > END_TOLERANCE_MS)) {
            attempts += PlayReport.Attempt(play.candidate.fileId, play.candidate.reportLabel, "playing", "ended at ${positionMs.value / 1000}s of ${duration / 1000}s")
            return fail("The stream stopped before the end. Try again to go on from here, or choose another source.")
        }
        wantsToPlay = false
        mutableState.update { it.copy(status = PlaybackStatus.Ended, isBuffering = false) }
        reportProgress(force = true)
    }

    override fun onWantsToPlay(wants: Boolean) {
        if (!hasPlayed || restartingAt != null || starting != null || wants == wantsToPlay) return
        val status = mutableState.value.status
        if (status !is PlaybackStatus.Playing && status !is PlaybackStatus.Paused) return
        wantsToPlay = wants
        mutableState.update { it.copy(status = if (wants) PlaybackStatus.Playing else PlaybackStatus.Paused) }
        if (!wants) reportProgress(force = true)
    }

    override fun onError(error: PlayerError) {
        starting?.let {
            it.completeExceptionally(error)
            return
        }
        val play = mutableState.value.session ?: return
        if (!hasPlayed || restartingAt != null) return
        stallWatch?.cancel()
        val failure = failure(error, play)
        val lost = error.kind == PlayerError.Kind.Refused || error.kind == PlayerError.Kind.Unreachable
        if (lost && relink(play, redact(error.message), failure.message)) return
        // The server's own stream is gone (it stops one left idle), or its connection dropped: a new one from here.
        if (lost && play.mode.isHls && restarts < MAX_RESTARTS) {
            restarts++
            restart(positionMs.value, mutableState.value.activeAudio, wait = 1_000)
            return
        }
        attempts += PlayReport.Attempt(play.candidate.fileId, play.candidate.reportLabel, "playing", failure.detail, failure.servers)
        // A decoder that gives up part way: the server can still convert a file of its own.
        moreHelp(play, failure)?.let {
            help = it
            restart(positionMs.value, mutableState.value.activeAudio, wait = 0)
            return
        }
        fail(failure.message)
    }

    /** Buffering this long means the file's server isn't keeping up: a fresh link often leads to another. */
    private fun watchForStall() {
        val play = mutableState.value.session ?: return
        if (stallWatch?.isActive == true || play.mode.isHls || server?.isOwn(play.url) != false) return
        stallWatch = scope.launch {
            delay(STALL_LIMIT_MS)
            if (player.phase != VideoPlayer.Phase.Buffering || !wantsToPlay || restartingAt != null) return@launch
            val giveUp = "This copy's server is too slow right now. Choose another source."
            if (!relink(play, "stalled for ${STALL_LIMIT_MS / 1000}s", giveUp)) fail(giveUp)
        }
    }

    /** Plays on from a fresh link to the same file. False when it isn't a link that can be renewed, or enough have been. */
    private fun relink(play: PlayResponse, why: String, giveUp: String): Boolean {
        val server = server ?: return false
        if (play.mode.isHls || server.isOwn(play.url) || relinks >= MAX_RELINKS) return false
        relinks++
        followPlayer()
        val at = positionMs.value
        restartingAt = at
        attempts += PlayReport.Attempt(play.candidate.fileId, play.candidate.reportLabel, "playing", why, serversOf(play.url, why))
        mutableState.update { it.copy(isBuffering = true) }
        work?.cancel()
        // Not from inside the stall watch, which is about to be cancelled.
        work = launchWork {
            val url = try {
                server.refreshLink(play.sessionId)
            } catch (_: StrataException) {
                throw PlayFailure(giveUp)
            }
            open(server, play.copy(url = url, seekToMs = at), isNew = false)
            report(PlayReport.Outcome.Recovered, "Played on from a fresh link after the file's server $why.")
        }
        return true
    }

    private fun fail(message: String, report: Boolean = true) {
        followPlayer()
        if (hasPlayed) reportProgress(force = true)
        restartingAt = null
        ticker?.cancel()
        stallWatch?.cancel()
        player.stop()
        mutableCue.value = null
        mutableState.update { it.copy(status = PlaybackStatus.Failed(message), isBuffering = false, step = null, fallbackNote = null) }
        if (report) report(PlayReport.Outcome.Failed, message)
    }

    // The clock

    private fun startTicking() {
        ticker?.cancel()
        ticker = scope.launch {
            while (true) {
                delay(TICK_MS)
                measure()
                followPlayer()
                updateCue()
                if (mutableState.value.isPlaying) reportProgress(force = false)
            }
        }
    }

    /** Takes the player's place as the position, unless it isn't there yet or has stopped. */
    private fun followPlayer() {
        if (!hasPlayed || restartingAt != null || starting != null) return
        val status = mutableState.value.status
        if (status is PlaybackStatus.Failed || status is PlaybackStatus.Ended || player.phase == VideoPlayer.Phase.Idle) return
        mutablePosition.value = timeline.toMedia(player.positionMs)
    }

    // Progress

    private class Progress(val server: PlaybackServer, val target: PlaybackTarget, val ms: Long, val durationMs: Long, val sessionId: String, val last: Boolean)

    private var lastReportAt: Long? = null
    private var lastReportedMs: Long? = null
    /** Sent one at a time and in order, so a slow earlier one never lands after a later one. Behind it, only the newest for a title waits. */
    private val waiting = ArrayDeque<Progress>()
    private var sending: Job? = null

    private fun reportProgress(force: Boolean, last: Boolean = false) {
        val server = server ?: return
        val state = mutableState.value
        val play = state.session ?: return
        val target = state.target ?: return
        val at = restartingAt ?: positionMs.value
        val now = clock()
        if (!force && lastReportAt?.let { now - it < PROGRESS_INTERVAL_MS } == true) return
        // Nothing new; the last one is sent all the same, for what waits on it.
        if (at == lastReportedMs && !last) return
        lastReportAt = now
        lastReportedMs = at
        if (waiting.lastOrNull()?.target?.isSame(target) == true) waiting.removeLast()
        waiting += Progress(server, target, at, state.durationMs, play.sessionId, last)
        if (sending?.isActive != true) sending = scope.launch { sendProgress() }
    }

    private suspend fun sendProgress() {
        while (true) {
            val next = waiting.removeFirstOrNull() ?: return
            quietly { next.server.reportProgress(next.target, next.ms, next.durationMs, next.sessionId) }
            if (next.last) onProgressSaved(next.target)
        }
    }

    // Failures and reports

    /** Why a copy wouldn't play: for the person, for what to try next, and for the admins. */
    private class PlayFailure(
        override val message: String,
        val stage: String? = null,
        val detail: String? = null,
        val reason: Reason = Reason.Other,
        val servers: List<PlayReport.Server> = emptyList(),
        val fileId: Long? = null,
    ) : Exception(message) {
        enum class Reason { Unreachable, Format, Decoder, Sound, Other }

        val why: String
            get() = when (reason) {
                Reason.Unreachable -> "That copy couldn't be reached."
                Reason.Format, Reason.Decoder, Reason.Sound -> "That copy won't play on this TV."
                Reason.Other -> "That copy wouldn't open."
            }
    }

    private fun failure(error: PlayerError, play: PlayResponse): PlayFailure {
        val said = redact(error.message)
        fun failure(message: String, reason: PlayFailure.Reason, stage: String = "connecting", servers: List<PlayReport.Server> = emptyList()) =
            PlayFailure(message, stage, "${error.kind}: $said", reason, servers)
        return when (error.kind) {
            PlayerError.Kind.Refused -> {
                val status = error.status?.let { " ($it)" }.orEmpty()
                failure("This copy's server refused it$status. Choose another source.", PlayFailure.Reason.Unreachable, servers = serversOf(play.url, "refused$status"))
            }
            PlayerError.Kind.Unreachable -> failure("This copy's server didn't answer. Choose another source.", PlayFailure.Reason.Unreachable, servers = serversOf(play.url, said))
            PlayerError.Kind.Format -> failure("This TV can't read this file. Choose another source.", PlayFailure.Reason.Format, "starting")
            PlayerError.Kind.Decoder -> failure("This TV can't play this file's video or sound. Choose another source.", PlayFailure.Reason.Decoder, "starting")
            PlayerError.Kind.Other -> failure("This copy couldn't be played ($said). Choose another source.", PlayFailure.Reason.Other, "starting")
        }
    }

    private fun serversOf(url: String, why: String) =
        listOfNotNull(runCatching { URI(url).host }.getOrNull()?.takeIf { it.matches(Regex("[A-Za-z0-9.-]+")) }?.let { PlayReport.Server(it, why.take(500)) })

    private fun report(outcome: PlayReport.Outcome, message: String) {
        val tried = attempts.takeLast(10)
        attempts = mutableListOf()
        val server = server ?: return
        val target = mutableState.value.target ?: return
        scope.launch { quietly { server.reportPlay(target, PlayReport(outcome, message, tried, appVersion)) } }
    }

    private fun remember(server: PlaybackServer, target: PlaybackTarget, candidateId: String?) {
        scope.launch { quietly { server.setPick(target, candidateId) } }
    }

    /** For what playing mustn't wait on or fail over. */
    private suspend fun <T> quietly(work: suspend () -> T): T? = try {
        work()
    } catch (_: StrataException) {
        null
    }

    companion object {
        private const val MAX_FALLBACKS = 3
        private const val MAX_RELINKS = 3
        private const val MAX_RESTARTS = 3
        private const val PREPARE_POLL_MS = 5_000L
        private const val START_TIMEOUT_MS = 45_000L
        private const val STALL_LIMIT_MS = 12_000L
        private const val RESTART_DEBOUNCE_MS = 400L
        private const val PROGRESS_INTERVAL_MS = 10_000L
        private const val TICK_MS = 250L
        private const val END_TOLERANCE_MS = 60_000L
        private const val NOTICE_MS = 5_000L
        private const val STAND_IN = "This copy's add-on sent a short message instead of the video. Try again, or choose another source."

        /** A video this short can't be the title: add-ons answer a link they won't play with a clip saying why. */
        internal fun isStandIn(lengthMs: Long, expectedMs: Long) = lengthMs in 1 until 600_000 && lengthMs < expectedMs / 4

        private fun isWebLink(url: String) = url.startsWith("https://") || url.startsWith("http://")

        /** The track of another episode most like [wanted]: its language, forced only if it was, then its name and kind. */
        internal fun matching(wanted: SubtitleTrack, tracks: List<SubtitleTrack>): SubtitleTrack? {
            val language = LanguageName.normalized(wanted.language) ?: return tracks.firstOrNull { it.displayTitle == wanted.displayTitle }
            return tracks.filter { it.forced == wanted.forced && LanguageName.normalized(it.language) == language }.maxByOrNull {
                (if (it.displayTitle == wanted.displayTitle) 8 else 0) + (if (it.title == wanted.title) 4 else 0) +
                    (if (it.external == wanted.external) 2 else 0) + (if (it.codec == wanted.codec) 1 else 0)
            }
        }

        private val LINK = Regex("[A-Za-z][A-Za-z0-9+.\\-]*://[^\\s\"'<>()]+")
        private val SECRET = Regex("(?i)(token|key|apikey|api_key|password)=[^&\\s]+")

        /** Links cut to their host: a file's link carries its account's key, which mustn't reach a report or the screen. */
        internal fun redact(text: String): String = text
            .replace(LINK) { match -> runCatching { URI(match.value) }.getOrNull()?.host?.let { "${match.value.substringBefore("://")}://$it/…" } ?: "<link>" }
            .replace(SECRET) { "${it.groupValues[1]}=…" }
    }
}
