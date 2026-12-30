package com.sehalsein.strata.tv

import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.rules.ActivityScenarioRule
import com.sehalsein.strata.core.model.MediaInfo
import com.sehalsein.strata.core.playback.DeviceProfile
import com.sehalsein.strata.core.playback.MediaSource
import com.sehalsein.strata.core.playback.PlayerTrack
import com.sehalsein.strata.core.playback.VideoPlayer
import com.sehalsein.strata.core.store.KeyValueStore
import com.sehalsein.strata.core.store.TokenStore
import com.sehalsein.strata.tv.data.DiscoveredServer
import com.sehalsein.strata.tv.ui.StrataApp
import kotlinx.coroutines.flow.flowOf
import org.robolectric.Shadows.shadowOf
import java.io.File

/** A player that does what it's told, at once. */
class PretendPlayer : VideoPlayer {
    override var listener: VideoPlayer.Listener? = null
    override var phase = VideoPlayer.Phase.Idle
    override var positionMs = 0L
    override val lengthMs = 0L
    override val reachMs = 0L
    override val audioTracks = listOf(PlayerTrack("2", null, "en"), PlayerTrack("3", null, "fr"))
    override val textTracks = emptyList<PlayerTrack>()
    var isPlaying = false
    var audio: Int? = null
    val seeks = mutableListOf<Long>()
    override fun open(source: MediaSource, play: Boolean) {
        positionMs = source.startMs
        isPlaying = play
        phase = VideoPlayer.Phase.Ready
        listener?.onPhase(phase)
    }
    override fun play() { isPlaying = true }
    override fun pause() { isPlaying = false }
    override fun seekTo(ms: Long) { seeks += ms; positionMs = ms }
    override fun stop() { phase = VideoPlayer.Phase.Idle; isPlaying = false }
    override fun selectAudio(track: Int) { audio = track }
    override fun selectText(track: Int?) = Unit
    override suspend fun read(url: String): MediaInfo = error("not here")
}

class Memory : KeyValueStore, TokenStore {
    private val values = mutableMapOf<String, String>()
    override fun read(key: String) = values[key]
    override fun write(key: String, value: String?) { if (value == null) values -= key else values[key] = value }
}

typealias Rule = AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>

/** The whole app on a pretend TV, with a remote: tests press keys and look at what has focus. */
class Rig(private val rule: Rule, val server: FakeStrata, discovered: List<DiscoveredServer> = emptyList()) {
    val player = PretendPlayer()
    val services: AppServices

    init {
        val context = ApplicationProvider.getApplicationContext<android.app.Application>()
        shadowOf(context.packageManager).setSystemFeature(PackageManager.FEATURE_LEANBACK, true)
        services = AppServices(context, Memory(), Memory(), makePlayer = { player }, readProfile = { DeviceProfile(setOf("video/avc"), setOf("audio/mp4a-latm"), 1080) }, discover = { flowOf(discovered) })
    }

    fun start() = rule.setContent { StrataApp(services) }

    /** Signed in before the app opens. */
    fun signIn() = kotlinx.coroutines.runBlocking {
        services.store.signIn(services.store.probe(server.address), "t")
    }

    /** What the element with focus is called. */
    val focused: String?
        get() = rule.onAllNodes(isFocused()).fetchSemanticsNodes().lastOrNull()?.let { node ->
            node.config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString()
                ?: node.config.getOrNull(SemanticsProperties.Text)?.joinToString(" ") { it.text }
        }

    fun waitFor(what: String, timeoutMs: Long = 8_000, done: () -> Boolean) {
        try {
            rule.waitUntil(timeoutMs) {
                // The engine runs on Android's clock, which only goes when it's told to.
                shadowOf(android.os.Looper.getMainLooper()).idleFor(50, java.util.concurrent.TimeUnit.MILLISECONDS)
                done()
            }
        } catch (e: Throwable) {
            throw AssertionError("Waited for $what; focus is on “$focused”; on screen: ${texts()}", e)
        }
    }

    fun waitForFocus(name: String) = waitFor("focus on “$name”") { focused?.contains(name) == true }
    fun waitForText(text: String) = waitFor("“$text”") { texts().any { text in it } }

    fun texts(): List<String> = rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)).fetchSemanticsNodes()
        .flatMap { it.config[SemanticsProperties.Text] }.map { it.text }

    /** Presses a key as a remote does, through the window that has focus (a menu's, when one is up). */
    fun press(key: Int, times: Int = 1, repeats: Int = 0) {
        repeat(times) {
            rule.runOnIdle {
                val view = windows().last()
                val now = android.os.SystemClock.uptimeMillis()
                for (r in 0..repeats) view.dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, key, r))
                view.dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, key, 0))
            }
            rule.waitForIdle()
        }
    }

    fun ok() = press(KeyEvent.KEYCODE_DPAD_CENTER)
    fun up(times: Int = 1) = press(KeyEvent.KEYCODE_DPAD_UP, times)
    fun down(times: Int = 1) = press(KeyEvent.KEYCODE_DPAD_DOWN, times)
    fun left(times: Int = 1) = press(KeyEvent.KEYCODE_DPAD_LEFT, times)
    fun right(times: Int = 1) = press(KeyEvent.KEYCODE_DPAD_RIGHT, times)
    fun back() = press(KeyEvent.KEYCODE_BACK)

    /** Every window, the top one last: Compose's dialogs have their own. */
    private fun windows(): List<android.view.View> {
        val global = Class.forName("android.view.WindowManagerGlobal")
        val instance = global.getMethod("getInstance").invoke(null)
        @Suppress("UNCHECKED_CAST")
        return (global.getDeclaredField("mViews").apply { isAccessible = true }.get(instance) as List<android.view.View>).toList()
    }

    /** Saves the screen as a picture when STRATA_SCREENSHOTS names a folder. */
    fun shot(name: String) {
        val folder = System.getenv("STRATA_SCREENSHOTS") ?: return
        rule.waitForIdle()
        // Every window as it lies over the one below: a menu is smaller than the page.
        val image = Bitmap.createBitmap(1920, 1080, Bitmap.Config.ARGB_8888)
        val whole = android.graphics.Canvas(image)
        rule.runOnIdle {
            windows().forEachIndexed { i, view ->
                val saved = whole.save()
                if (i > 0) whole.drawColor(0x99000000.toInt())
                whole.translate((1920f - view.width) / 2, (1080f - view.height) / 2)
                view.draw(whole)
                whole.restoreToCount(saved)
            }
        }
        File(folder).mkdirs()
        File(folder, "$name.png").outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
