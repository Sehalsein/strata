package com.sehalsein.strata.core

import com.sehalsein.strata.core.model.*
import com.sehalsein.strata.core.playback.DeviceProfile
import com.sehalsein.strata.core.store.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Against a running server: `STRATA_TEST_SERVER=localhost:8460` for apps/demo. Skipped without one. */
class LiveTest {
    private val address = System.getenv("STRATA_TEST_SERVER").orEmpty()

    private class Memory : KeyValueStore, TokenStore {
        val values = mutableMapOf<String, String>()
        override fun read(key: String) = values[key]
        override fun write(key: String, value: String?) { if (value == null) values -= key else values[key] = value }
    }

    @Test fun `sign in, browse and play`() = runBlocking {
        assumeTrue("STRATA_TEST_SERVER isn't set", address.isNotEmpty())
        val store = ServerStore(Memory(), Memory(), CoroutineScope(Dispatchers.IO))
        val found = store.probe(address)
        store.signIn(found, System.getenv("STRATA_TEST_LOGIN") ?: "demo", System.getenv("STRATA_TEST_PASSWORD") ?: "strata-demo")
        store.connect()
        assertNotNull(store.state.value.active?.household)
        val home = store.request { it.home() }!!
        assertTrue(home.any { it.items.isNotEmpty() })
        assertTrue(store.request { it.rails(BrowseType.Movie) }!!.isNotEmpty())
        val cards = home.flatMap { it.items }
        val movie = store.request { it.movie(cards.first { c -> c.type == TitleType.Movie && c.isAvailable }.ref) }!!
        val show = store.request { it.show(cards.first { c -> c.type == TitleType.Show && c.isAvailable }.ref) }!!
        val season = store.request { it.season(show.ref, show.openingSeason!!) }!!
        assertTrue(season.episodes.isNotEmpty())
        assertTrue(store.request { it.search(movie.title) }.any { it.ref == movie.ref })
        assertTrue(store.request { it.sources(movie.target) }.items.isNotEmpty())
        val caps = DeviceProfile(setOf("video/avc", "video/hevc"), setOf("audio/mp4a-latm", "audio/mpeg"), 2160).caps()
        val play = (store.request { it.play(movie.target, caps, startMs = 0) } as PlayOutcome.Started).response
        assertTrue(play.url, play.url.startsWith("http"))
        store.request { it.reportProgress(movie.target, 60_000, play.durationMs, play.sessionId) }
        assertEquals(60_000L, store.request { it.movie(movie.ref) }!!.progress?.positionMs)
        store.request { it.stopPlayback(play.sessionId) }
        val code = store.anonymous(found.url).startDeviceCode()
        assertEquals(DeviceTokenPoll.Pending, store.anonymous(found.url).pollDeviceCode(code.deviceCode))
    }
}
