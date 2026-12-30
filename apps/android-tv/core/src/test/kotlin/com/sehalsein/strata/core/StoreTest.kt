package com.sehalsein.strata.core

import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.store.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import mockwebserver3.*
import org.junit.*
import org.junit.Assert.*

class StoreTest {
    private class Memory : KeyValueStore, TokenStore {
        val values = mutableMapOf<String, String>()
        override fun read(key: String) = values[key]
        override fun write(key: String, value: String?) { if (value == null) values -= key else values[key] = value }
    }

    /** A pretend Strata server: accounts by token. */
    private class Pretend(val id: String = "srv-1", var pin: Boolean = false, var household: Boolean = true, private val mark: String = "sam") : AutoCloseable {
        val tokens = mutableMapOf<String, String>()
        var onInfo: () -> Unit = {}
        val seen = java.util.Collections.synchronizedList(mutableListOf<String>())
        val web = MockWebServer().apply {
            dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val token = request.headers["Authorization"]?.removePrefix("Bearer ")
                    seen += "${request.method} ${request.url.encodedPath} ${token ?: "-"}"
                    val user = tokens[token]
                    if (request.url.encodedPath == "/api/info") onInfo()
                    val body = when (request.url.encodedPath) {
                        "/api/info" -> """{"name":"strata","serverName":"Den","id":"$id","version":"0.2.0","apiVersion":1,"apis":[1,2],"setupRequired":false}"""
                        "/api/auth/sign-in/username" -> "$mark-${tokens.size}".let { tokens[it] = "sam"; """{"token":"$it"}""" }
                        "/api/join" -> "kid-${tokens.size}".let { tokens[it] = "kid"; """{"token":"$it"}""" }
                        "/api/auth/organization/set-active" -> { household = true; "{}" }
                        else -> null
                    }
                    if (body != null) return answer(200, body)
                    if (user == null) return answer(401, """{"error":"Not signed in"}""")
                    return when (request.url.encodedPath) {
                        "/api/me" -> answer(200, """{"user":{"id":"$user","name":"${user.replaceFirstChar { it.uppercase() }}"},"viewerOnly":false,"hasPin":$pin,"household":${if (household) """{"id":"h1","name":"Home","role":"member","isKids":false}""" else "null"}}""")
                        "/api/v2/me/watchlist" -> if (household) answer(200, """{"items":[]}""") else answer(409, """{"error":"Choose a household first"}""")
                        else -> answer(200, "{}")
                    }
                }
            }
            start()
        }
        private fun answer(status: Int, body: String) = MockResponse.Builder().code(status).body(body).build()
        val address get() = web.url("/").toString()
        override fun close() = web.close()
    }

    private val settings = Memory()
    private val tokens = Memory()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private fun store() = ServerStore(settings, tokens, scope)
    private val open = mutableListOf<Pretend>()
    private fun server(id: String = "srv-1", pin: Boolean = false, household: Boolean = true, mark: String = "sam") = Pretend(id, pin, household, mark).also { open += it }
    @After fun close() = open.forEach { it.close() }

    private suspend fun ServerStore.signInTo(server: Pretend) = signIn(probe(server.address), "sam", "pw")

    @Test fun `a sign-in is kept`() = runBlocking {
        val den = server()
        val store = store()
        store.signInTo(den)
        assertEquals("srv-1|sam", store.state.value.activeId)
        assertEquals("Home", store.state.value.active?.household?.name)
        assertEquals("sam-0", store.client?.token)
        val again = store()
        assertEquals("srv-1|sam", again.state.value.activeId)
        assertEquals("sam-0", again.client?.token)
        tokens.values.clear()
        assertTrue("no token, no sign-in", store().state.value.signIns.isEmpty())
    }

    @Test fun `signing in again ends the earlier session`() = runBlocking {
        val den = server()
        val store = store()
        store.signInTo(den)
        store.signInTo(den)
        assertEquals(1, store.state.value.signIns.size)
        assertEquals("sam-1", store.client?.token)
        withTimeoutLoop { "POST /api/auth/sign-out sam-0" in den.seen }
    }

    @Test fun `a PIN is asked for before a profile opens`() = runBlocking {
        val den = server(pin = true)
        val store = store()
        val joined = store.join(store.probe(den.address), "kid")
        assertTrue(joined.hasPin)
        assertNull("joined, not opened", store.state.value.activeId)
        assertTrue(store.needsPin(joined.id))
        store.switchTo(joined.id)
        assertNotNull(store.client)
        assertNull("nor when the app opens again", store().state.value.activeId)
    }

    @Test fun `a server can't pass itself off as one this TV knows`() = runBlocking {
        val den = server()
        val store = store()
        store.signInTo(den)
        val liar = server(mark = "fake")
        val e = assertThrowsStrata { store.signInTo(liar) }
        assertEquals(StrataException.Kind.InvalidInput, e.kind)
        assertEquals(listOf(den.address), store.state.value.servers.single().addresses)
        assertTrue("no token of ours went to it", liar.seen.none { "sam-0" in it && "sign-out" in it })
    }

    @Test fun `another address of the same server takes over`() = runBlocking {
        val den = server()
        val store = store()
        store.signInTo(den)
        val elsewhere = server().also { it.tokens.putAll(den.tokens) }
        // The new address's session works at the known one too: it's the same server.
        val shared = den.tokens
        elsewhere.tokens["sam-1"] = "sam"; shared["sam-1"] = "sam"
        store.signIn(store.probe(elsewhere.address), token = "sam-1")
        assertEquals(listOf(elsewhere.address, den.address), store.state.value.servers.single().addresses)
        elsewhere.close()
        assertEquals("answered at the other one", 0, store.request { it.watchlist() }.size)
        assertEquals(den.address, store.state.value.servers.single().addresses.first())
        assertEquals(den.address, store.client?.baseUrl.toString())
    }

    @Test fun `a session that ended signs out here`() = runBlocking {
        val den = server()
        val store = store()
        store.signInTo(den)
        den.tokens.clear()
        val e = assertThrowsStrata { store.request { it.watchlist() } }
        assertTrue(e.message, "has expired" in e.message)
        assertTrue(store.state.value.signIns.isEmpty())
        assertTrue(store.state.value.servers.isEmpty())
        assertNull(store.client)
    }

    @Test fun `an unreachable server signs no one out`() = runBlocking {
        val den = server()
        val store = store()
        store.signInTo(den)
        den.close()
        assertTrue(assertThrowsStrata { store.connect() }.isConnectivity)
        assertEquals(1, store.state.value.signIns.size)
    }

    @Test fun `a household has to be chosen`() = runBlocking {
        val den = server(household = false)
        val store = store()
        store.signInTo(den)
        assertNull(store.state.value.active?.household)
        assertTrue(assertThrowsStrata { store.request { it.watchlist() } }.needsHousehold)
        store.chooseHousehold("h1")
        assertEquals("Home", store.state.value.active?.household?.name)
    }

    @Test fun `a token isn't sent over plain HTTP on the internet to a server known by HTTPS`() {
        val saved = SavedServer("s", "Den", listOf("http://strata.example.com:8420/", "https://strata.example.com/", "http://192.168.1.20:8420/", "http://nas.local:8420/"))
        assertEquals("https://strata.example.com/", saved.url.toString())
        assertEquals(listOf("https://strata.example.com/", "http://192.168.1.20:8420/", "http://nas.local:8420/"), saved.usable.map { it.toString() })
        assertEquals("with no HTTPS it's all there is", 1, SavedServer("s", "Den", listOf("http://strata.example.com:8420/")).usable.size)
    }

    @Test fun `a PIN set on another device is asked for`() = runBlocking {
        val den = server()
        store().signInTo(den)
        den.pin = true
        val again = store()
        assertEquals("not known yet", "srv-1|sam", again.state.value.activeId)
        again.connect()
        assertNull(again.state.value.activeId)
        assertTrue(again.state.value.signIns.single().hasPin)
        again.verifyPin("srv-1|sam", "1234")
        again.switchTo("srv-1|sam")
        again.connect()
        assertEquals("entered, so it stays open", "srv-1|sam", again.state.value.activeId)
    }

    @Test fun `switching profile while a request looks for the server`() = runBlocking {
        val den = server()
        val elsewhere = server()
        val store = store()
        store.signInTo(den)
        elsewhere.tokens["sam-1"] = "sam"; den.tokens["sam-1"] = "sam"
        store.signIn(store.probe(elsewhere.address), token = "sam-1")
        val other = server(id = "srv-2", mark = "alex")
        val sams = store.state.value.activeId!!
        store.signInTo(other)
        val others = store.state.value.activeId!!
        store.switchTo(sams)
        elsewhere.close()
        var asked = 0
        den.onInfo = { store.switchTo(others) }
        assertThrowsStrata { store.request { asked++; it.watchlist() } }
        assertEquals("not asked again as someone else", 1, asked)
        assertEquals(others, store.state.value.activeId)
        assertEquals(other.address, store.client?.baseUrl.toString())
        assertEquals("alex-0", store.client?.token)
    }

    private suspend fun assertThrowsStrata(work: suspend () -> Unit): StrataException {
        try { work() } catch (e: StrataException) { return e }
        throw AssertionError("expected a failure")
    }

    private suspend fun withTimeoutLoop(done: () -> Boolean) = kotlinx.coroutines.withTimeout(5_000) { while (!done()) kotlinx.coroutines.delay(20) }
}
