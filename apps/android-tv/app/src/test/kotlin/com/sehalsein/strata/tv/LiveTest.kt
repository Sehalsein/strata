package com.sehalsein.strata.tv

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The screens on a running server's own titles and artwork (`STRATA_TEST_SERVER=localhost:8460`, apps/demo). Skipped without one. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w960dp-h540dp-land-television-xhdpi")
class LiveTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val address = System.getenv("STRATA_TEST_SERVER").orEmpty()

    @Test fun `browse and play the demo library`() {
        assumeTrue("STRATA_TEST_SERVER isn't set", address.isNotEmpty())
        // Robolectric's graphics have to be set up on this thread: the first use from an image's own aborts.
        android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888).copyPixelsToBuffer(java.nio.ByteBuffer.allocateDirect(4))
        FakeStrata().use { unused ->
            Rig(compose, unused).run {
                runBlocking { services.store.signIn(services.store.probe(address), System.getenv("STRATA_TEST_LOGIN") ?: "demo", System.getenv("STRATA_TEST_PASSWORD") ?: "strata-demo") }
                start()
                waitForText("Continue Watching")
                waitFor("Play") { focused?.startsWith("Play") == true }
                settle()
                shot("live-home")
                down(2)
                settle()
                shot("live-rails")
                ok()
                waitFor("the page") { texts().any { it.startsWith("Sources") } }
                settle()
                shot("live-title")
                waitForFocus("Play")
                ok()
                waitFor("the demo's own link to play") { player.isPlaying }
            }
        }
    }

    /** Time for artwork, which nothing on the page waits for. */
    private fun Rig.settle() {
        val until = System.nanoTime() + 4_000_000_000
        waitFor("artwork") { Thread.sleep(20); System.nanoTime() > until }
    }
}
