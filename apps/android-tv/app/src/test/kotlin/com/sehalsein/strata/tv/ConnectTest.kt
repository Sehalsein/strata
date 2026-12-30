package com.sehalsein.strata.tv

import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.sehalsein.strata.tv.data.DiscoveredServer
import com.sehalsein.strata.tv.data.server
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import java.net.InetAddress

/** Every way in, by remote. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w960dp-h540dp-land-television-xhdpi")
class ConnectTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private var open: FakeStrata? = null
    @After fun close() { open?.close() }

    private fun rig(server: FakeStrata, found: Boolean = true) = Rig(
        compose, server.also { open = it },
        if (found) listOf(DiscoveredServer("srv", "Den", "http://${server.address}/".toHttpUrl(), listOf(1, 2))) else emptyList(),
    ).apply { start() }

    @Test fun `a phone approves the code`() = rig(FakeStrata()).run {
        waitForFocus("Den")
        shot("connect")
        ok()
        waitForText("Sign in to Den")
        waitFor("the code") { texts().containsAll(listOf("K", "9", "Y", "3", "U", "B")) }
        shot("code")
        server.approved = true
        waitForFocus("Play")
        assertEquals("Alex", services.store.state.value.active?.name)
    }

    @Test fun `an address and a password`() = rig(FakeStrata(), found = false).run {
        waitForFocus("Enter Address")
        ok()
        waitForFocus("Address")
        compose.onNode(hasContentDescription("Address")).performTextInput("127.0.0.1:1")
        down()
        waitForFocus("Connect")
        ok()
        waitFor("why it didn't") { texts().any { "Can't connect to the server at 127.0.0.1:1" in it } }
        back()
        waitForFocus("Enter Address")
        ok()
        waitForFocus("Address")
        compose.onNode(hasContentDescription("Address")).performTextInput(server.address)
        down(); ok()
        waitForFocus("Use Password Instead")
        ok()
        waitForFocus("Username or email")
        compose.onNode(hasContentDescription("Username or email")).performTextInput("alex")
        down()
        waitForFocus("Password")
        compose.onNode(hasContentDescription("Password")).performTextInput("wrong")
        down()
        waitForFocus("Sign In")
        ok()
        waitForText("Wrong username or password.")
        shot("password")
        up()
        compose.onNode(hasContentDescription("Password")).performTextInput("right")
        down(); ok()
        waitForFocus("Play")
    }

    @Test fun `who's watching, on the home network, with a PIN`() = rig(FakeStrata(localJoin = true, pin = "4321")).run {
        waitForFocus("Den")
        ok()
        waitForFocus("Alex")
        shot("join")
        ok()
        waitForFocus("5")
        shot("pin")
        assertNull("not in before the PIN", services.store.state.value.activeId)
        press(KeyEvent.KEYCODE_1, 4)
        waitForText("Wrong PIN")
        for (key in listOf(KeyEvent.KEYCODE_4, KeyEvent.KEYCODE_3, KeyEvent.KEYCODE_2, KeyEvent.KEYCODE_1)) press(key)
        waitForFocus("Play")
        // Back to who's watching: the PIN is asked for again.
        left()
        waitForFocus("Home")
        up(2)
        waitForFocus("Alex. Switch profile")
        ok()
        waitForText("Who's watching?")
        waitForFocus("Alex")
        shot("whos-watching")
        ok()
        waitForFocus("5")
        back()
        waitForFocus("Alex")
        assertNull(services.store.state.value.activeId)
    }

    @Test fun `what a server says of itself on the network`() {
        fun bytes(s: String) = s.toByteArray()
        val found = server("Den", InetAddress.getByName("192.168.1.20"), 8420, mapOf("id" to bytes("x"), "apis" to bytes("1,2"), "version" to bytes("0.2.0")))!!
        assertEquals("http://192.168.1.20:8420/", found.url.toString())
        assertEquals("x", found.id)
        assertTrue(found.isCompatible)
        assertFalse(server("Old", InetAddress.getByName("10.0.0.2"), 8420, emptyMap())!!.isCompatible)
        assertNull("no use without its interface", server("Den", InetAddress.getByName("fe80::1"), 8420, emptyMap()))
    }
}
