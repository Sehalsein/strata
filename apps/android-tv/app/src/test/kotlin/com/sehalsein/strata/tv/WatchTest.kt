package com.sehalsein.strata.tv

import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.sehalsein.strata.core.playback.PlaybackStatus
import com.sehalsein.strata.core.playback.VideoPlayer
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The player by remote. The video itself is pretend; ExoPlayerTest plays real streams. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w960dp-h540dp-land-television-xhdpi")
class WatchTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val server = FakeStrata()
    @After fun close() = server.close()

    private val next = ""","nextEpisode":{"id":"e4","season":1,"episode":4,"name":"Part 4","available":true}"""

    /** An episode, playing. */
    private fun watching(extras: String = ""): Rig = Rig(compose, server).apply {
        server.playExtras = extras
        signIn()
        start()
        waitForText("Continue Watching")
        down()
        waitForFocus("Play Test Show")
        ok()
        waitFor("it to play") { services.engine.state.value.isPlaying }
        waitForFocus("Playing")
    }

    /** Moves the film to a second of it, and lets the engine see. */
    private fun Rig.at(seconds: Int) {
        player.positionMs = seconds * 1000L
        waitFor("the position") { services.engine.positionMs.value == seconds * 1000L }
    }

    @Test fun `pause, controls and back`() = watching().run {
        ok()
        waitForFocus("Play")
        assertEquals(PlaybackStatus.Paused, services.engine.state.value.status)
        assertFalse(player.isPlaying)
        waitForText("S1 · E3 · Part 3")
        shot("controls")
        ok()
        waitFor("it to play on") { player.isPlaying }
        back()
        waitForFocus("Playing")
        assertNotNull("back only closed the controls", services.watching.value)
        back()
        waitFor("the library") { services.watching.value == null }
        waitForFocus("Play Test Show")
        waitFor("the server to hear it's over") { server.seen.any { it.startsWith("DELETE /api/v2/playback-sessions/") } }
    }

    @Test fun `back closes the controls first, paused too`() = watching().run {
        ok()
        waitForFocus("Play")
        back()
        waitForFocus("Playing")
        assertNotNull(services.watching.value)
        assertFalse("still paused", player.isPlaying)
        back()
        waitFor("the library") { services.watching.value == null }
    }

    @Test fun `skips add up to one seek`() = watching().run {
        at(600)
        right(3)
        waitForFocus("Position")
        waitFor("the seek") { player.seeks.isNotEmpty() }
        assertEquals(listOf(630_000L), player.seeks)
        left()
        waitFor("the seek back") { player.seeks.size == 2 }
        assertEquals(620_000L, player.seeks.last())
        right()
        back()
        compose.mainClock.advanceTimeBy(2_000)
        assertEquals("Back takes back a skip that hasn't happened", 2, player.seeks.size)
    }

    @Test fun `holding right goes faster`() = watching().run {
        press(KeyEvent.KEYCODE_DPAD_RIGHT, repeats = 9)
        waitFor("the seek") { player.seeks.isNotEmpty() }
        assertEquals(150_000L, player.seeks.single())
    }

    @Test fun `media keys`() = watching().run {
        press(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)
        waitFor("a pause") { !player.isPlaying }
        press(KeyEvent.KEYCODE_MEDIA_PLAY)
        waitFor("it to play") { player.isPlaying }
        press(KeyEvent.KEYCODE_MEDIA_STOP)
        waitFor("the library") { services.watching.value == null }
    }

    @Test fun `the controls leave by themselves`() = watching().run {
        up()
        waitForFocus("Pause")
        waitForFocus("Playing")
    }

    @Test fun `audio and subtitles`() = watching(""","subtitleTracks":[{"id":"x0","codec":"srt","language":"en","external":true,"url":"/api/stream/x/subtitles/x0.vtt","label":"English"}]""").run {
        up()
        waitForFocus("Pause")
        right(2)
        waitForFocus("Audio")
        ok()
        waitForFocus("English")
        down()
        waitForFocus("French")
        shot("audio")
        ok()
        waitFor("French") { player.audio == 1 }
        waitForFocus("Audio")
        right()
        waitForFocus("Subtitles")
        ok()
        waitForFocus("Off")
        down()
        waitForFocus("English")
        ok()
        waitFor("the subtitles to be asked for") { server.seen.any { it.endsWith("x0.vtt") } }
    }

    @Test fun `skip intro`() = watching(""","segments":[{"kind":"intro","startMs":60000,"endMs":150000}]""").run {
        at(61)
        waitForFocus("Skip Intro")
        shot("skip")
        ok()
        waitFor("the skip") { player.seeks == mutableListOf(150_000L) }
        waitForFocus("Playing")
        assertTrue(player.isPlaying)
    }

    @Test fun `up next plays the next episode`() = watching(next + ""","segments":[{"kind":"credits","startMs":3500000,"endMs":3600000}]""").run {
        at(3501)
        waitForFocus("Play Now")
        waitForText("S1 · E4 · Part 4")
        shot("up-next")
        right()
        waitForFocus("Credits")
        ok()
        waitForFocus("Playing")
        at(3520)
        assertEquals("turned down over the credits", "Playing. Press up for the controls", focused)
        at(3598)
        player.phase = VideoPlayer.Phase.Ended
        compose.runOnIdle { player.listener!!.onPhase(VideoPlayer.Phase.Ended) }
        waitFor("the next episode") { server.plays.size == 2 }
        assertEquals("\"e4\"", server.plays[1]["itemId"].toString())
        assertEquals("0", server.plays[1]["startMs"].toString())
    }

    @Test fun `up next counts down by itself`() = watching(next + ""","segments":[{"kind":"credits","startMs":3500000,"endMs":3600000}]""").run {
        at(3500)
        waitForText("UP NEXT IN 10")
        player.positionMs = 3_511_000
        waitFor("the next episode") { server.plays.size == 2 }
    }

    @Test fun `what won't play says so`() = watching().run {
        compose.runOnIdle { player.listener!!.onError(com.sehalsein.strata.core.playback.PlayerError(com.sehalsein.strata.core.playback.PlayerError.Kind.Other, "broken")) }
        waitForText("Can't play this")
        waitForFocus("Try Again")
        shot("failed")
        ok()
        waitFor("another try") { server.plays.size == 2 && player.isPlaying }
        waitForFocus("Playing")
    }

    @Test fun `away and back`() = watching().run {
        at(300)
        compose.runOnIdle { services.engine.park() }
        assertEquals(VideoPlayer.Phase.Idle, player.phase)
        compose.runOnIdle { services.engine.unpark() }
        waitFor("it to be open again") { services.engine.state.value.status == PlaybackStatus.Paused }
        assertEquals("300000", server.plays.last()["startMs"].toString())
        ok()
        waitForFocus("Play")
        ok()
        waitFor("it to play") { player.isPlaying }
    }
}
