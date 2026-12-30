package com.sehalsein.strata.tv

import androidx.compose.ui.test.hasContentDescription
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The library by remote alone: what each press lands on, and where Back goes. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w960dp-h540dp-land-television-xhdpi")
class RemoteTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val server = FakeStrata()
    @After fun close() = server.close()

    private fun library(): Rig = Rig(compose, server).apply { signIn(); start(); waitForFocus("Play") }

    @Test fun `rails keep their place`() = library().run {
        waitForText("Continue Watching")
        shot("home")
        down()
        waitForFocus("Play Test Show, S1 · E3 · 14m left")
        shot("home-card")
        right()
        waitForFocus("Play Ninth Film")
        down()
        waitFor("a poster") { focused?.contains("Film ") == true && focused?.startsWith("Play") == false }
        up()
        waitForFocus("Play Ninth Film")
        up()
        waitForFocus("Play")
        assertOnScreen("Movie · 2008")
    }

    /** All of it, once the page has stopped scrolling. */
    private fun Rig.assertOnScreen(text: String) = waitFor("“$text” to be on screen") {
        compose.onAllNodes(hasText(text)).fetchSemanticsNodes().firstOrNull()?.let { it.positionInRoot.y > 0 } == true
    }

    @Test fun `a title's page, and back to the card it was opened from`() = library().run {
        down(2); right()
        waitFor("a poster") { focused?.contains("Film ") == true && focused?.startsWith("Play") == false }
        val card = focused!!
        ok()
        waitForFocus("Resume")
        waitForText("A film about tests.")
        assertOnScreen("First Film")
        shot("movie")
        right(2)
        waitForFocus("Add to My List")
        ok()
        waitForFocus("In My List")
        waitFor("the list to be saved") { server.listed }
        back()
        waitForFocus(card)
    }

    @Test fun `a show's episodes`() = library().run {
        down(3)
        waitForFocus("Test Show, 2020")
        ok()
        waitForFocus("Play S1 · E2")
        shot("show")
        down()
        waitForFocus("Season 1")
        waitForText("Part 2")
        down()
        waitFor("an episode") { focused?.startsWith("Episode") == true }
        shot("episodes")
        assertTrue("opens at the next one: $focused", "Episode 2" in focused!!)
        ok()
        waitFor("the player") { services.watching.value != null && player.isPlaying }
        assertEquals("\"e2\"", server.plays.single()["itemId"].toString())
        back()
        waitFor("the page again") { services.watching.value == null }
        waitForFocus("Episode 2")
    }

    @Test fun `the sidebar and the way out`() = library().run {
        down()
        waitForFocus("Play Test Show")
        left()
        waitForFocus("Home")
        shot("sidebar")
        right()
        waitForFocus("Play Test Show")
        back()
        waitForFocus("Home")
        down()
        waitForFocus("Movies")
        ok()
        waitForFocus("Film 3")
        waitForText("Comedy")
        shot("movies")
        up()
        waitForFocus("Comedy")
        back()
        waitForFocus("Movies")
        assertFalse(compose.activity.isFinishing)
        back()
        waitForFocus("Play")
        back()
        waitForFocus("Home")
        back()
        waitFor("the app to close") { compose.activity.isFinishing }
    }

    @Test fun `continue watching's options`() = library().run {
        down()
        waitForFocus("Play Test Show")
        press(android.view.KeyEvent.KEYCODE_DPAD_CENTER, repeats = 1)
        waitForFocus("Go to Show")
        shot("menu")
        down(3)
        waitForFocus("Remove from Continue Watching")
        server.continueWatching = false
        ok()
        waitFor("the rail to go") { texts().none { it == "Continue Watching" } }
        assertTrue("DELETE /api/v2/me/continue-watching/s1" in server.seen)
        // What had focus is gone: something still has it.
        waitFor("focus somewhere") { focused != null }
    }

    @Test fun `choosing a source`() = library().run {
        down(2)
        waitFor("a poster") { focused?.contains("Film ") == true && focused?.startsWith("Play") == false }
        ok()
        waitForFocus("Resume")
        waitForText("Sources (2)")
        right(4)
        waitForFocus("Sources (2)")
        ok()
        waitForFocus("First copy")
        shot("sources")
        down()
        waitForFocus("Second copy")
        ok()
        waitFor("the player") { player.isPlaying }
        assertEquals("\"file:2\"", server.plays.single()["candidateId"].toString())
        waitFor("the pick to be kept") { server.seen.any { it.startsWith("PUT /api/v2/me/picks/") } }
    }

    @Test fun `a filter that's no longer offered lets go`() = library().run {
        down(2)
        waitFor("a poster") { focused?.contains("Film ") == true && focused?.startsWith("Play") == false }
        ok()
        waitForText("Sources (2)")
        right(4)
        ok()
        waitForFocus("First copy")
        left()
        waitFor("the filters") { focused?.contains("Quality") == true || focused?.contains("Search Again") == true }
        if (focused?.contains("Quality") != true) up()
        waitForFocus("Quality")
        ok()
        waitForFocus("All")
        down()
        waitForFocus("4K")
        ok()
        waitFor("only one copy") { texts().any { it == "1 copy" } }
        server.quality = ""
        waitForFocus("Quality")
        down()
        waitForFocus("Search Again")
        ok()
        waitFor("both again") { texts().any { it == "2 copies" } }
    }

    @Test fun `home without what's theirs`() {
        server.mineFails = true
        library().run {
            waitForText("Continue Watching")
            assertFalse("not an error page", texts().any { "Couldn't load" in it })
            waitFor("the hero's buttons") { compose.onAllNodes(hasContentDescription("Add to My List")).fetchSemanticsNodes().isNotEmpty() }
            right(2)
            waitForFocus("Add to My List")
            ok()
            waitFor("the server to turn it down") { server.seen.any { it.startsWith("PUT /api/v2/me/watchlist/") } }
            waitForFocus("Add to My List")
        }
    }

    @Test fun `search, my list and settings`() = library().run {
        back()
        waitForFocus("Home")
        up()
        waitForFocus("Search")
        ok()
        waitFor("the search field") { focused?.contains("Search") == true }
        compose.onNode(hasSetTextAction()).performTextInput("test")
        waitForText("Test Show")
        shot("search")
        down()
        waitForFocus("Test Show")
        back()
        waitForFocus("Search")
        down(5)
        waitForFocus("My List")
        ok()
        waitForText("Your list is empty")
        // Nothing on it to press: the sidebar keeps the remote.
        down()
        waitForFocus("Settings")
        ok()
        waitForFocus("Play Next Episode Automatically")
        shot("settings")
        ok()
        waitFor("the setting") { !services.preferences.state.value.autoplayNext }
    }
}
