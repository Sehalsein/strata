package com.sehalsein.strata.core

import com.sehalsein.strata.core.model.*
import com.sehalsein.strata.core.net.*
import com.sehalsein.strata.core.playback.DeviceProfile
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.*
import org.junit.Assert.*
import org.junit.rules.TemporaryFolder

class ClientTest {
    @get:Rule val folder = TemporaryFolder()
    private val server = MockWebServer()
    private var reply: (RecordedRequest) -> MockResponse = { json("{}") }
    private val requests = mutableListOf<RecordedRequest>()

    private fun json(body: String, status: Int = 200, vararg headers: Pair<String, String>) =
        MockResponse.Builder().code(status).body(body).apply { headers.forEach { addHeader(it.first, it.second) } }.build()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = synchronized(requests) { requests += request; reply(request) }
        }
        server.start()
    }
    @After fun stop() = server.close()

    private fun client(cache: ResponseCache? = null) =
        StrataClient(server.url("/"), "tok", device = DeviceInfo("0.1.0", "14", "Chromecast", "Séjour ☃"), cache = cache)

    private fun bodyOf(r: RecordedRequest) = StrataJson.parseToJsonElement(r.body!!.utf8()).jsonObject
    private val movie = PlaybackTarget.movie(TitleRef("m1", TitleType.Movie))
    private val caps = DeviceProfile(setOf("video/avc"), setOf("audio/mp4a-latm"), 1080).caps()

    @Test fun `requests carry the token and what the device is`() = runBlocking {
        reply = { json(Fixtures.text("me")) }
        assertEquals("owner", client().me().user.name)
        val r = requests.single()
        assertEquals("Bearer tok", r.headers["Authorization"])
        assertEquals("Strata/0.1.0 (Android TV; Android 14)", r.headers["User-Agent"])
        assertEquals("Chromecast", r.headers["X-Strata-Device-Model"])
        assertEquals("only what a header can hold", "Sjour", r.headers["X-Strata-Device-Name"])
        assertNull(r.headers["Cookie"])
    }

    @Test fun `sign in by username or email`() = runBlocking {
        reply = { json(Fixtures.text("sign_in"), 200, "set-auth-token" to "signed") }
        assertEquals("signed", client().signIn(" sam ", "pw"))
        assertEquals("/api/auth/sign-in/username", requests[0].url.encodedPath)
        reply = { json("""{"token":"plain"}""") }
        assertEquals("plain", client().signIn("sam@x.test", "pw"))
        assertEquals("/api/auth/sign-in/email", requests[1].url.encodedPath)
        reply = { json(Fixtures.text("error_sign_in"), 401) }
        val e = failure { client().signIn("sam", "no") }
        assertEquals("INVALID_USERNAME_OR_PASSWORD", e.code)
        assertTrue(e.isUnauthorized)
    }

    @Test fun `a sign-in code's polls are states`() = runBlocking {
        fun oauth(error: String) = json("""{"error":"$error","error_description":"x"}""", 400)
        val answers = ArrayDeque(listOf(oauth("authorization_pending"), oauth("slow_down"), oauth("expired_token"), oauth("access_denied"), json("""{"access_token":"t"}"""), json(Fixtures.text("error_device"), 400)))
        reply = { answers.removeFirst() }
        val client = client()
        assertEquals(
            listOf(DeviceTokenPoll.Pending, DeviceTokenPoll.SlowDown, DeviceTokenPoll.Expired, DeviceTokenPoll.Denied, DeviceTokenPoll.Approved("t")),
            List(5) { client.pollDeviceCode("d") },
        )
        assertEquals("strata-apple-tv", bodyOf(requests[0])["client_id"]!!.jsonPrimitive.content)
        assertEquals("Invalid device code", failure { client.pollDeviceCode("d") }.message)
    }

    @Test fun `a play's three answers`() = runBlocking {
        reply = { json(Fixtures.text("play_remux"), 201) }
        val started = client().play(movie, caps, "file:1", 12_000, 2, "fr") as PlayOutcome.Started
        assertTrue(started.response.url.startsWith(server.url("/").toString()))
        assertTrue(started.response.subtitleTracks.all { it.url!!.startsWith("http") })
        val sent = bodyOf(requests.single())
        assertEquals(setOf("itemId", "candidateId", "startMs", "audioStreamIndex", "subtitleLanguage", "caps"), sent.keys)
        assertEquals("m1", sent["itemId"]!!.jsonPrimitive.content)
        assertEquals(setOf("containers", "videoCodecs", "audioCodecs", "maxHeight", "hdr", "dvProfiles", "deviceRemux"), sent["caps"]!!.jsonObject.keys)
        reply = { json(Fixtures.text("preparing"), 202) }
        assertEquals("Getting it ready", (client().play(movie, caps) as PlayOutcome.Preparing).status.title)
        assertEquals("nothing named: the server decides", setOf("itemId", "caps"), bodyOf(requests.last()).keys)
        reply = { json(Fixtures.text("needs_probe"), 428) }
        assertEquals(42L, (client().play(movie, caps) as PlayOutcome.Probe).file.fileId)
        reply = { json("""{"error":"No copy of this yet"}""", 404) }
        assertEquals("No copy of this yet", failure { client().play(movie, caps) }.message)
    }

    @Test fun `media info always says its HDR and leaves out the rest`() = runBlocking {
        client().sendMediaInfo(7, MediaInfo("mkv", 10, MediaInfo.Video(0, "h264", 1920, 1080), listOf(MediaInfo.Audio(1, "aac", 2, isDefault = true))))
        assertEquals("/api/v2/files/7/media-info", requests.single().url.encodedPath)
        val body = bodyOf(requests.single())
        assertEquals(JsonNull, body["video"]!!.jsonObject["hdr"])
        assertFalse("dvProfile" in body["video"]!!.jsonObject)
        assertFalse("language" in body["audio"]!!.jsonArray[0].jsonObject)
    }

    @Test fun `progress names the episode, looked up when its id isn't known`() = runBlocking {
        reply = { if (it.method == "GET") json(Fixtures.text("season")) else json(Fixtures.text("progress")) }
        val show = TitleRef("s1", TitleType.Show)
        client().reportProgress(PlaybackTarget.episode(show, 1, 1), 5, 10, "sid")
        val id = Fixtures.decode(SeasonDetail.serializer(), "season").episodes[0].episodeId
        assertEquals(listOf("/api/v2/titles/s1/seasons/1", "/api/v2/me/progress/$id"), requests.map { it.url.encodedPath })
        client().reportProgress(PlaybackTarget.episode(show, 1, 1, "e9"), 5, 10, null)
        assertEquals("/api/v2/me/progress/e9", requests.last().url.encodedPath)
    }

    @Test fun `answers are kept as long as the server says, then checked`() = runBlocking {
        var now = 0L
        val dir = folder.newFolder()
        val cache = ResponseCache(dir) { now }
        val ref = TitleRef("m1", TitleType.Movie)
        reply = { json(Fixtures.text("movie"), 200, "Cache-Control" to "private, max-age=60", "ETag" to "\"a\"") }
        assertNull("nothing kept yet", client(cache).movie(ref, CachePolicy.CachedOnly))
        client(cache).movie(ref)
        client(cache).movie(ref)
        assertEquals(1, requests.size)
        now = 61_000
        assertNotNull("old, but something to show", client(cache).movie(ref, CachePolicy.CachedOnly))
        reply = { json("", 304, "Cache-Control" to "max-age=60") }
        assertEquals("Big Buck Bunny", client(cache).movie(ref)!!.title)
        assertEquals("\"a\"", requests.last().headers["If-None-Match"])
        // Another launch has it from disk.
        assertEquals("Big Buck Bunny", client(ResponseCache(dir) { now }).movie(ref, CachePolicy.CachedOnly)!!.title)
        // A change drops it, on disk too.
        reply = { json("", 204) }
        client(cache).setWatchlist(ref, true)
        assertNull(client(cache).movie(ref, CachePolicy.CachedOnly))
        assertNull(client(ResponseCache(dir) { now }).movie(ref, CachePolicy.CachedOnly))
    }

    @Test fun `what was kept goes when the server says no`() = runBlocking {
        val cache = ResponseCache(null) { 0 }
        val ref = TitleRef("m1", TitleType.Movie)
        reply = { json(Fixtures.text("movie"), 200, "Cache-Control" to "no-cache") }
        client(cache).movie(ref)
        reply = { json(Fixtures.text("error_401"), 401) }
        assertTrue(failure { client(cache).movie(ref) }.isUnauthorized)
        assertNull(client(cache).movie(ref, CachePolicy.CachedOnly))
    }

    @Test fun `an answer with a query goes from disk too`() = runBlocking {
        val dir = folder.newFolder()
        reply = { json("""{"items":[]}""", 200, "Cache-Control" to "max-age=60") }
        client(ResponseCache(dir) { 0 }).rails(BrowseType.Movie)
        assertNotNull(client(ResponseCache(dir) { 0 }).rails(BrowseType.Movie, CachePolicy.CachedOnly))
        reply = { json("""{"error":"No"}""", 403) }
        failure { client(ResponseCache(dir) { 0 }).rails(BrowseType.Movie, CachePolicy.Ask) }
        assertNull(client(ResponseCache(dir) { 0 }).rails(BrowseType.Movie, CachePolicy.CachedOnly))
    }

    @Test fun `only so much is kept on disk`() = runBlocking {
        val dir = folder.newFolder()
        val cache = ResponseCache(dir, maxFiles = 5) { 0 }
        repeat(12) {
            cache.put("/api/v2/search?q=$it", "{}", 60, null)
            dir.listFiles()!!.first { f -> f.readText().contains("q=$it\"") }.setLastModified(1_000_000L + it * 1_000)
        }
        assertEquals(5, dir.listFiles()!!.size)
        assertNotNull("the newest", ResponseCache(dir) { 0 }.get("/api/v2/search?q=11"))
        assertNull("the oldest", ResponseCache(dir) { 0 }.get("/api/v2/search?q=0"))
    }

    @Test fun `waiting has a limit, however long each answer takes`() = runBlocking {
        reply = { Thread.sleep(300); json("{}", 202, "Retry-After" to "0") }
        val begun = System.nanoTime()
        assertTrue("prepared" in failure { client().subtitles("/x.vtt", 500) }.message)
        reply = { Thread.sleep(300); json("", 504) }
        StrataClient(server.url("/"), "tok", playlistWaitMs = 500).waitForPlaylist(server.url("/x.m3u8").toString())
        assertTrue((System.nanoTime() - begun) / 1_000_000 < 4_000)
    }

    @Test fun `a server without v2 says to update`() = runBlocking {
        reply = {
            if (it.url.encodedPath == "/api/info") json("""{"name":"strata","serverName":"Den","id":"x","version":"0.1.9","apiVersion":1}""") else json("""{"error":"Not found"}""", 404)
        }
        assertEquals(StrataException.Kind.Incompatible, failure { client().home() }.kind)
    }

    @Test fun `rail keys and searches are encoded`() = runBlocking {
        reply = { json("""{"key":"a","title":"A","kind":"titles","items":[]}""") }
        client().rail("me:because:x/y z")
        assertEquals("/api/v2/rails/me%3Abecause%3Ax%2Fy%20z", requests.last().url.encodedPath)
        reply = { json("""{"items":[]}""") }
        client().search("fast + furious & co")
        assertEquals("fast + furious & co", requests.last().url.queryParameter("q"))
        assertFalse("a server reads + as a space", "+" in requests.last().url.encodedQuery!!)
    }

    @Test fun `the token never leaves for another host`() = runBlocking {
        MockWebServer().use { other ->
            other.enqueue(json("WEBVTT\n\n00:01.000 --> 00:02.000\nHi"))
            other.start()
            assertTrue("Hi" in client().subtitles(other.url("/x.vtt").toString(), 1_000))
            assertNull(other.takeRequest().headers["Authorization"])
        }
        val answers = ArrayDeque(listOf(json("""{"status":"extracting"}""", 202, "Retry-After" to "0"), json("WEBVTT")))
        reply = { answers.removeFirst() }
        assertEquals("WEBVTT", client().subtitles("/api/v2/subtitles/x.vtt", 5_000))
        assertEquals("Bearer tok", requests.last().headers["Authorization"])
    }

    @Test fun `failures in words`() = runBlocking {
        val gone = MockWebServer().apply { start() }.let { val url = it.url("/"); it.close(); url }
        val e = failure { StrataClient(gone).info() }
        assertEquals(StrataException.Kind.Network, e.kind)
        assertTrue(e.nothingListening)
        reply = { json("<html>", 200) }
        assertEquals(StrataException.Kind.Decoding, failure { client().info() }.kind)
        reply = { json("", 503) }
        assertEquals("The server ran into a problem (503).", failure { client().info() }.message)
    }

    @Test fun addresses() {
        fun norm(s: String) = ServerAddress.normalize(s)?.toString()
        assertEquals("http://192.168.1.20:8420/", norm(" 192.168.1.20 "))
        assertEquals("http://nas.local:9000/", norm("NAS.local:9000/web?x=1"))
        assertEquals("http://nas:80/".toHttpUrl().toString(), norm("http://nas:80"))
        assertEquals("https://strata.example.com/", norm("https://user:pw@strata.example.com/"))
        assertEquals("http://[fd7a:115c::1]:8420/", norm("[fd7a:115c::1]"))
        assertNull(norm(""))
        assertNull(norm("my server"))
        assertNull(norm("ftp://x"))
        fun tries(s: String) = ServerAddress.candidates(s).map { it.toString() }
        assertEquals(listOf("https://strata.example.com/", "http://strata.example.com:8420/"), tries("strata.example.com"))
        for (one in listOf("192.168.1.20", "nas", "nas.local", "strata.example.com:8420", "http://strata.example.com")) assertEquals(one, 1, tries(one).size)
        for (local in listOf("http://192.168.1.20:8420", "http://10.0.0.5", "http://localhost:8420", "http://127.0.0.1", "http://[fd7a:115c::1]", "http://[fe80::1]", "http://[::1]"))
            assertTrue(local, ServerAddress.isLocal(local.toHttpUrl()))
        for (remote in listOf("http://nas.local", "http://nas:8420", "http://8.8.8.8", "http://172.32.0.1", "http://100.64.0.7", "http://10.1.2.3.example.com"))
            assertFalse(remote, ServerAddress.isLocal(remote.toHttpUrl()))
    }

    private suspend fun failure(work: suspend () -> Unit): StrataException = try {
        work()
        throw AssertionError("expected a failure")
    } catch (e: StrataException) {
        e
    }
}
