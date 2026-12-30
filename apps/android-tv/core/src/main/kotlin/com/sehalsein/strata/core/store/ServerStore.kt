package com.sehalsein.strata.core.store

import com.sehalsein.strata.core.model.HomeJoinChoices
import com.sehalsein.strata.core.model.Household
import com.sehalsein.strata.core.model.HouseholdSummary
import com.sehalsein.strata.core.model.Me
import com.sehalsein.strata.core.model.ServerInfo
import com.sehalsein.strata.core.model.StrataJson
import com.sehalsein.strata.core.net.DeviceInfo
import com.sehalsein.strata.core.net.ResponseCache
import com.sehalsein.strata.core.net.ServerAddress
import com.sehalsein.strata.core.net.StrataClient
import com.sehalsein.strata.core.net.StrataException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import java.io.File

/** A server this device has signed in to. */
@Serializable
data class SavedServer(
    /** The server's own id, from `/api/info`. */
    val id: String,
    val name: String,
    /** The first is the one in use; the others are tried when it can't be reached. */
    val addresses: List<String>,
    val version: String? = null,
) {
    /**
     * Those a token may go to. A server known over HTTPS is never reached over plain HTTP on the
     * internet, where the token could be read on the way; at home, plain HTTP is how it's done.
     */
    val usable: List<HttpUrl>
        get() = addresses.map { it.toHttpUrl() }.let { all -> if (all.any { it.isHttps }) all.filter { it.isHttps || ServerAddress.isHome(it) } else all }
    val url: HttpUrl get() = usable.first()
}

/** One account signed in on this device. "Who's watching?" lists these. */
@Serializable
data class SavedSignIn(
    val serverId: String,
    val userId: String,
    val username: String? = null,
    val name: String,
    /** The picture's path on the server. */
    val image: String? = null,
    /** Null until one is chosen. */
    val household: Household? = null,
    val viewerOnly: Boolean = false,
    val mustChangePassword: Boolean = false,
    /** As of the last time the server said. */
    val hasPin: Boolean = false,
) {
    val id: String get() = "$serverId|$userId"
    val isKids: Boolean get() = household?.isKids == true

    internal fun with(me: Me) = copy(
        username = me.user.username, name = me.user.name, image = me.user.image, household = me.household,
        viewerOnly = me.viewerOnly, mustChangePassword = me.mustChangePassword == true, hasPin = me.hasPin == true,
    )
}

/** Where the list of servers and sign-ins is kept. */
interface KeyValueStore {
    fun read(key: String): String?
    fun write(key: String, value: String?)
}

/** Where tokens are kept, by sign-in id. */
interface TokenStore {
    fun read(id: String): String?
    fun write(id: String, token: String?)
}

data class StoreState(
    val servers: List<SavedServer> = emptyList(),
    val signIns: List<SavedSignIn> = emptyList(),
    /** Null with saved sign-ins means "Who's watching?". */
    val activeId: String? = null,
) {
    val active: SavedSignIn? get() = signIns.firstOrNull { it.id == activeId }
    fun server(id: String) = servers.firstOrNull { it.id == id }
    fun server(signIn: SavedSignIn) = server(signIn.serverId)
}

/** A server that answered at an address. */
data class FoundServer(val url: HttpUrl, val info: ServerInfo)

/**
 * The servers and accounts signed in on this device, the active one, and its client.
 * Call it from one thread (the app's main one).
 */
class ServerStore(
    private val storage: KeyValueStore,
    private val tokens: TokenStore,
    private val scope: CoroutineScope,
    private val http: OkHttpClient = StrataClient.defaultHttp,
    private val device: DeviceInfo? = null,
    /** Kept catalogue answers go here, a folder per session. */
    private val cacheDir: File? = null,
) {
    private val mutableState: MutableStateFlow<StoreState>
    /** The profile opened by someone since the app started, by signing in or with its PIN; one reopened at launch isn't. */
    private var proven: String? = null
    val state: StateFlow<StoreState>

    /** The active sign-in's client; null when there isn't one. */
    var client: StrataClient? = null
        private set

    init {
        val saved = decode(storage.read(SERVERS), SavedServer.serializer()).filter { it.addresses.isNotEmpty() }
        // A sign-in without its token or its server can't be used.
        val signIns = decode(storage.read(SIGN_INS), SavedSignIn.serializer())
            .filter { s -> tokens.read(s.id) != null && saved.any { it.id == s.serverId } }
        val servers = saved.filter { server -> signIns.any { it.serverId == server.id } }
        val active = signIns.firstOrNull { it.id == storage.read(ACTIVE) } ?: signIns.singleOrNull()
        // A profile with a PIN isn't reopened as it was: "Who's watching?" asks for it first.
        mutableState = MutableStateFlow(StoreState(servers, signIns, active?.takeUnless { it.hasPin }?.id))
        state = mutableState.asStateFlow()
        rebuildClient()
    }

    private val now get() = mutableState.value

    // Finding a server

    /**
     * The server at a typed address. A bare domain name is tried over HTTPS first, then as a
     * home server, but only when nothing at all listens for HTTPS there: a bad certificate or
     * a timeout means something does, and falling back to plain HTTP could hand a password to
     * whoever is in the way.
     */
    suspend fun probe(address: String): FoundServer {
        val candidates = ServerAddress.candidates(address)
        candidates.forEachIndexed { i, url ->
            try {
                return probeAt(url)
            } catch (e: StrataException) {
                if (i == candidates.lastIndex || !e.nothingListening) throw e
            }
        }
        throw StrataException(StrataException.Kind.InvalidInput, "That doesn't look like a valid server address.")
    }

    private suspend fun probeAt(url: HttpUrl): FoundServer {
        val notStrata = StrataException(StrataException.Kind.NotStrata, "${ServerAddress.display(url)} isn't a Strata server.")
        val info = try {
            anonymous(url).info()
        } catch (e: StrataException) {
            throw if (e.kind == StrataException.Kind.Decoding || e.status == 404) notStrata else e
        }
        if (!info.isStrata) throw notStrata
        info.requireCompatible()
        if (info.setupRequired) {
            throw StrataException(StrataException.Kind.InvalidInput, "${info.serverName} hasn't been set up yet. Open its dashboard in a browser to create the admin account.")
        }
        return FoundServer(url, info)
    }

    fun anonymous(url: HttpUrl) = StrataClient(url, null, http, device)

    // Signing in

    suspend fun signIn(server: FoundServer, login: String, password: String) {
        val token = try {
            anonymous(server.url).signIn(login, password)
        } catch (e: StrataException) {
            throw if (e.status == 401) StrataException.http(401, "Wrong username or password.", e.code) else e
        }
        adopt(token, server)
    }

    suspend fun homeJoinChoices(url: HttpUrl): HomeJoinChoices = anonymous(url).homeJoinChoices()

    /**
     * Joins a home server without a password. It becomes active unless the profile has a PIN:
     * then it's saved, and the sign-in returned is for the caller to ask the PIN of.
     */
    suspend fun join(server: FoundServer, userId: String): SavedSignIn = adopt(anonymous(server.url).join(userId), server, unlessPin = true)

    /** Finishes a sign-in approved on a phone. */
    suspend fun signIn(server: FoundServer, token: String) {
        adopt(token, server)
    }

    private suspend fun adopt(token: String, found: FoundServer, unlessPin: Boolean = false): SavedSignIn {
        val url = found.url
        val me = client(url, token).me()
        val known = now.server(found.info.id)
        // A server says who it is itself, so any server can claim to be one this device knows.
        // Before a new address joins a known server (where its other sign-ins would send their
        // tokens), the new sign-in must work at an address already known for it.
        if (known != null && known.addresses.none { it.toHttpUrl() == url }) {
            val confirmed = known.addresses.any { address ->
                try {
                    client(address.toHttpUrl(), token).me().user.id == me.user.id
                } catch (_: StrataException) {
                    false
                }
            }
            if (!confirmed) {
                throw StrataException(
                    StrataException.Kind.InvalidInput,
                    "${ServerAddress.display(url)} says it's ${known.name}, which this TV knows at ${ServerAddress.display(known.url)}, but ${known.name} there " +
                        "didn't confirm it, so nothing was signed in. If ${known.name} has moved, sign its profiles out on this TV first, then sign in again.",
                )
            }
        }
        val others = known?.addresses.orEmpty().filter { it.toHttpUrl() != url }
        // One reached over HTTPS doesn't switch to a plain-HTTP address on the internet: that goes last.
        val unsafe = !url.isHttps && !ServerAddress.isLocal(url) && others.any { it.startsWith("https://") }
        val addresses = if (unsafe) others + url.toString() else listOf(url.toString()) + others
        put(SavedServer(found.info.id, found.info.serverName, addresses, found.info.version))

        val signIn = SavedSignIn(found.info.id, me.user.id, name = me.user.name).with(me)
        val old = tokens.read(signIn.id)
        if (old != null && old != token) {
            // The same account again: end its earlier session.
            cacheFor(old)?.clear()
            scope.launch { bestEffort { client(url, old).signOut() } }
        }
        tokens.write(signIn.id, token)
        put(signIn)
        if (!(unlessPin && signIn.hasPin)) { proven = signIn.id; activate(signIn.id) } else if (now.activeId == signIn.id) deactivate()
        return signIn
    }

    // Who's watching

    fun switchTo(id: String) {
        if (now.signIns.any { it.id == id } && id != now.activeId) activate(id)
    }

    /** Back to "Who's watching?", signing no one out. */
    fun deactivate() {
        proven = null
        storage.write(ACTIVE, null)
        mutableState.value = now.copy(activeId = null)
        rebuildClient()
    }

    /** Whether switching to this profile needs its PIN: as its server says, or as last known when it can't be asked. */
    suspend fun needsPin(id: String): Boolean {
        val signIn = now.signIns.firstOrNull { it.id == id } ?: return false
        val me = try {
            clientFor(id)?.me()
        } catch (_: StrataException) {
            null
        } ?: return signIn.hasPin
        update(id) { it.with(me) }
        return me.hasPin == true
    }

    /** Checks a profile's PIN with its server; throws the server's words for a wrong one. */
    suspend fun verifyPin(id: String, pin: String) {
        (clientFor(id) ?: throw signedOut()).verifyPin(pin)
        proven = id
    }

    /** Signs a profile out on its server (when it can be reached) and forgets it here. */
    fun remove(id: String) {
        val client = clientFor(id)
        forget(id)
        if (client != null) scope.launch { bestEffort { client.signOut() } }
    }

    fun clientFor(id: String): StrataClient? {
        if (id == now.activeId) client?.let { return it }
        val signIn = now.signIns.firstOrNull { it.id == id } ?: return null
        val server = now.server(signIn) ?: return null
        return client(server.url, tokens.read(id) ?: return null)
    }

    // Households

    suspend fun households(): List<HouseholdSummary> = request { it.households() }

    suspend fun chooseHousehold(id: String) {
        val signIn = now.activeId ?: throw signedOut()
        val me = request { it.setActiveHousehold(id); it.me() }
        update(signIn) { it.with(me) }
    }

    // The connection

    /**
     * Checks the active sign-in: finds an address that answers, and brings the account up to
     * date. Throws when it can't be used; a session that has ended is signed out here. A profile
     * that has been given a PIN on another device goes back to "Who's watching?", which asks it.
     */
    suspend fun connect() {
        val signIn = now.active ?: return
        val server = now.server(signIn) ?: return
        val token = tokens.read(signIn.id) ?: return
        val found = reachable(server)
        if (!isActive(signIn, token)) return
        moveTo(server.id, found)
        try {
            val me = client(found.url, token).me()
            if (!isActive(signIn, token)) return
            update(signIn.id) { it.with(me) }
            if (me.hasPin == true && proven != signIn.id) deactivate()
        } catch (e: StrataException) {
            if (!isActive(signIn, token)) return
            throw signedOutBy(e, signIn, server) ?: e
        }
    }

    /**
     * Makes a request with the active client. When the server can't be reached, its other
     * addresses are tried, and the request made again at one that answers.
     */
    suspend fun <T> request(work: suspend (StrataClient) -> T): T {
        val current = client ?: throw signedOut()
        val signIn = now.active
        try {
            return work(current)
        } catch (e: StrataException) {
            // They've switched profile meanwhile: this answer isn't about the one that's open now.
            if (signIn == null || !isActive(signIn, current.token)) throw e
            val server = now.server(signIn) ?: throw e
            signedOutBy(e, signIn, server)?.let { throw it }
            if (e.needsHousehold) update(signIn.id) { it.copy(household = null) }
            if (!e.isConnectivity || server.usable.size < 2) throw e
            val found = try {
                reachable(server, except = current.baseUrl)
            } catch (_: StrataException) {
                throw e
            }
            if (!isActive(signIn, current.token)) throw e
            moveTo(server.id, found)
            return work(current.at(found.url))
        }
    }

    /** Whether this is still the profile that's open, in the same session. */
    private fun isActive(signIn: SavedSignIn, token: String?) = now.activeId == signIn.id && tokens.read(signIn.id) == token

    private fun signedOutBy(e: StrataException, signIn: SavedSignIn, server: SavedServer): StrataException? {
        if (!e.isUnauthorized) return null
        forget(signIn.id)
        return StrataException.http(401, "${signIn.name}'s session on ${server.name} has expired. Sign in again.")
    }

    private suspend fun reachable(server: SavedServer, except: HttpUrl? = null): FoundServer {
        var first: StrataException? = null
        for (address in server.usable.filter { it != except }) {
            try {
                val info = anonymous(address).info()
                if (info.id == server.id) return FoundServer(address, info)
            } catch (e: StrataException) {
                if (first == null) first = e
            }
        }
        throw first ?: StrataException(StrataException.Kind.Network, "Can't reach ${server.name} at any of its addresses.")
    }

    private fun moveTo(serverId: String, found: FoundServer) {
        val server = now.server(serverId) ?: return
        val url = found.url.toString()
        put(server.copy(name = found.info.serverName, version = found.info.version, addresses = listOf(url) + server.addresses.filter { it.toHttpUrl() != found.url }))
        if (client != null && client?.baseUrl != found.url) client = client?.at(found.url)
    }

    // Internals

    private fun signedOut() = StrataException.http(401, "Not signed in.")

    private suspend fun bestEffort(work: suspend () -> Unit) = try {
        work()
    } catch (_: StrataException) {
        // The server ends it by itself in time.
    }

    private fun client(url: HttpUrl, token: String) = StrataClient(url, token, http, device)

    private fun cacheFor(token: String) = cacheDir?.let { ResponseCache(File(it, ResponseCache.digest(token))) }

    private fun activate(id: String) {
        if (proven != id) proven = null
        storage.write(ACTIVE, id)
        mutableState.value = now.copy(activeId = id)
        rebuildClient()
    }

    private fun forget(id: String) {
        tokens.read(id)?.let { cacheFor(it)?.clear() }
        tokens.write(id, null)
        val signIns = now.signIns.filter { it.id != id }
        // A server no one is signed in to is forgotten too.
        val servers = now.servers.filter { server -> signIns.any { it.serverId == server.id } }
        val wasActive = now.activeId == id
        save(now.copy(servers = servers, signIns = signIns, activeId = if (wasActive) null else now.activeId))
        if (!wasActive) return
        val only = signIns.singleOrNull()?.takeUnless { it.hasPin }
        if (only != null) activate(only.id) else deactivate()
    }

    private fun rebuildClient() {
        val signIn = now.active
        val server = signIn?.let(now::server)
        val token = signIn?.let { tokens.read(it.id) }
        client = if (server == null || token == null) null else StrataClient(server.url, token, http, device, cacheFor(token) ?: ResponseCache(null))
    }

    private fun put(server: SavedServer) =
        save(now.copy(servers = if (now.server(server.id) == null) now.servers + server else now.servers.map { if (it.id == server.id) server else it }))

    private fun put(signIn: SavedSignIn) =
        save(now.copy(signIns = if (now.signIns.none { it.id == signIn.id }) now.signIns + signIn else now.signIns.map { if (it.id == signIn.id) signIn else it }))

    private fun update(id: String, change: (SavedSignIn) -> SavedSignIn) {
        now.signIns.firstOrNull { it.id == id }?.let { put(change(it)) }
    }

    private fun save(state: StoreState) {
        mutableState.value = state
        storage.write(SERVERS, StrataJson.encodeToString(ListSerializer(SavedServer.serializer()), state.servers))
        storage.write(SIGN_INS, StrataJson.encodeToString(ListSerializer(SavedSignIn.serializer()), state.signIns))
    }

    private fun <T> decode(text: String?, type: kotlinx.serialization.KSerializer<T>): List<T> =
        text?.let { runCatching { StrataJson.decodeFromString(ListSerializer(type), it) }.getOrNull() }.orEmpty()

    private companion object {
        const val SERVERS = "servers.v1"
        const val SIGN_INS = "signIns.v1"
        const val ACTIVE = "activeSignIn.v1"
    }
}
