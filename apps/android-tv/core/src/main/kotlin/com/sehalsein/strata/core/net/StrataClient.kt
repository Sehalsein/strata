package com.sehalsein.strata.core.net

import com.sehalsein.strata.core.model.*
import com.sehalsein.strata.core.playback.PlaybackServer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** What this device is, sent with every request for the server's Devices page. */
data class DeviceInfo(val appVersion: String, val osVersion: String, val model: String, val name: String? = null) {
    val headers: Map<String, String>
        get() = buildMap {
            // Header values are plain ASCII: OkHttp refuses anything else.
            put("User-Agent", ascii("Strata/$appVersion (Android TV; Android $osVersion)"))
            put("X-Strata-Device-Model", ascii(model))
            name?.let(::ascii)?.ifBlank { null }?.let { put("X-Strata-Device-Name", it) }
        }

    private fun ascii(text: String) = text.filter { it in ' '..'~' }.trim()
}

/**
 * One Strata server, as one sign-in. Failures are always [StrataException]. Links in a play's
 * answer come back absolute.
 */
class StrataClient(
    val baseUrl: HttpUrl,
    val token: String? = null,
    private val http: OkHttpClient = defaultHttp,
    private val device: DeviceInfo? = null,
    private val cache: ResponseCache? = null,
    /** The longest to wait for the server's stream to begin, before the player tries it as it is. */
    private val playlistWaitMs: Long = 150_000,
) : PlaybackServer {
    /** The same sign-in at another of the server's addresses. */
    fun at(url: HttpUrl) = StrataClient(url, token, http, device, cache)

    /** Forgets every kept answer (sign-out, another household). */
    fun clearCache() = cache?.clear() ?: Unit

    fun isSameOrigin(url: HttpUrl) = ServerAddress.sameOrigin(url, baseUrl)

    override fun isOwn(link: String) = baseUrl.resolve(link)?.let(::isSameOrigin) == true

    /** A link from the server, absolute. Null when it isn't a web link. */
    fun resolve(link: String): String? = baseUrl.resolve(link)?.toString()

    // Server and sign-in

    suspend fun info(): ServerInfo = get("/api/info", ServerInfo.serializer())

    /** Signs in with a username, or an email when [login] has an "@". Returns the session's token. */
    suspend fun signIn(login: String, password: String): String {
        val name = login.trim()
        val email = '@' in name
        val response = send("POST", if (email) "/api/auth/sign-in/email" else "/api/auth/sign-in/username", buildJsonObject {
            put(if (email) "email" else "username", name)
            put("password", password)
        })
        // Signed, in this header; the body has it too.
        return response.headers["set-auth-token"]?.ifEmpty { null }
            ?: decode(TokenResponse.serializer(), response.body).token?.ifEmpty { null }
            ?: throw StrataException(StrataException.Kind.Decoding, "The server signed you in but sent no session. Is the app up to date?")
    }

    suspend fun signOut() {
        send("POST", "/api/auth/sign-out", JsonObject(emptyMap()))
        clearCache()
    }

    suspend fun me(): Me = get("/api/me", Me.serializer())

    suspend fun verifyPin(pin: String) {
        send("POST", "/api/me/pin/verify", buildJsonObject { put("pin", pin) })
    }

    suspend fun households(): List<HouseholdSummary> = get("/api/auth/organization/list", ListSerializer(HouseholdSummary.serializer()))

    suspend fun setActiveHousehold(id: String) {
        send("POST", "/api/auth/organization/set-active", buildJsonObject { put("organizationId", id) })
        clearCache()
    }

    /** Who can be picked to join a home server without a password (only with `ServerInfo.localJoin`). */
    suspend fun homeJoinChoices(): HomeJoinChoices =
        decode(HomeJoinChoices.serializer(), send("POST", "/api/join", JsonObject(emptyMap())).body)

    suspend fun join(userId: String): String =
        decode(TokenResponse.serializer(), send("POST", "/api/join", buildJsonObject { put("userId", userId) }).body).token
            ?: throw StrataException(StrataException.Kind.Decoding, "The server sent no session. Is the app up to date?")

    /** Starts a sign-in code for this TV. */
    suspend fun startDeviceCode(): DeviceCode =
        decode(DeviceCode.serializer(), send("POST", "/api/auth/device/code", buildJsonObject { put("client_id", TV_CLIENT_ID) }).body)

    /** One poll. The server answers 400 with an OAuth error while it waits: states, not failures. */
    suspend fun pollDeviceCode(deviceCode: String): DeviceTokenPoll {
        val response = raw(request("POST", "/api/auth/device/token", buildJsonObject {
            put("grant_type", "urn:ietf:params:oauth:grant-type:device_code")
            put("device_code", deviceCode)
            put("client_id", TV_CLIENT_ID)
        }))
        if (response.isSuccessful) return DeviceTokenPoll.Approved(decode(AccessToken.serializer(), response.body).access_token)
        val error = httpError(response)
        return when (error.code) {
            "authorization_pending" -> DeviceTokenPoll.Pending
            "slow_down" -> DeviceTokenPoll.SlowDown
            "expired_token" -> DeviceTokenPoll.Expired
            "access_denied" -> DeviceTokenPoll.Denied
            else -> throw error
        }
    }

    // Catalogue

    /** Home's rails. Null only for [CachePolicy.CachedOnly] with nothing kept; so for every read below. */
    suspend fun home(policy: CachePolicy = CachePolicy.Fresh): List<Shelf>? = kept("/api/v2/rails", ShelfItems.serializer(), policy = policy)?.items

    /** Home's rails that are this person's own, as they are now. Never kept: they change as they watch. */
    suspend fun myRails(): List<Shelf> = get("/api/v2/me/rails", ShelfItems.serializer()).items

    suspend fun rails(type: BrowseType, policy: CachePolicy = CachePolicy.Fresh): List<Shelf>? =
        kept("/api/v2/rails", ShelfItems.serializer(), mapOf("type" to type.wire), policy)?.items

    /** One rail in full. */
    suspend fun rail(key: String, policy: CachePolicy = CachePolicy.Fresh): Shelf? = kept("/api/v2/rails/${encoded(key)}", Shelf.serializer(), policy = policy)

    suspend fun genres(type: BrowseType): List<Genre> = kept("/api/v2/genres", GenreItems.serializer(), mapOf("type" to type.wire))!!.items

    suspend fun genreRails(type: BrowseType, genreId: String, policy: CachePolicy = CachePolicy.Fresh): List<Shelf>? =
        kept("/api/v2/genres/${encoded(genreId)}", ShelfItems.serializer(), mapOf("type" to type.wire), policy)?.items

    suspend fun watchlist(): List<TitleCard> = get("/api/v2/me/watchlist", CardItems.serializer()).items

    suspend fun search(query: String): List<TitleCard> {
        val q = query.trim()
        return if (q.isEmpty()) emptyList() else kept("/api/v2/search", CardItems.serializer(), mapOf("q" to q))!!.items
    }

    suspend fun person(id: String): PersonDetail = kept("/api/v2/people/${encoded(id)}", PersonDetail.serializer())!!

    suspend fun movie(ref: TitleRef, policy: CachePolicy = CachePolicy.Fresh): MovieDetail? = kept(titlePath(ref), MovieDetail.serializer(), policy = policy)

    suspend fun show(ref: TitleRef, policy: CachePolicy = CachePolicy.Fresh): ShowDetail? = kept(titlePath(ref), ShowDetail.serializer(), policy = policy)

    suspend fun season(show: TitleRef, season: Int, policy: CachePolicy = CachePolicy.Fresh): SeasonDetail? =
        kept("${titlePath(show)}/seasons/$season", SeasonDetail.serializer(), policy = policy)

    /** What the server can play a title from. [discover] lets it look beyond its library, which takes a few seconds. */
    override suspend fun sources(target: PlaybackTarget, discover: Boolean, refresh: Boolean): SourceList {
        val query = buildMap {
            if (target.isEpisode) put("episode", itemId(target))
            if (discover) put("discover", "true")
            if (discover && refresh) put("refresh", "true")
        }
        return get("${titlePath(target.title)}/sources", SourceList.serializer(), query)
    }

    /** What's watched, by its own id: the movie's, or the episode's. */
    private suspend fun itemId(target: PlaybackTarget): String {
        if (!target.isEpisode) return target.title.id
        target.episodeId?.let { return it }
        return season(target.title, target.season!!)?.episodes?.firstOrNull { it.episode == target.episode }?.episodeId
            ?: throw StrataException.http(404, "That episode isn't in the catalog.")
    }

    // This person's own

    suspend fun setWatchlist(ref: TitleRef, on: Boolean) {
        send(if (on) "PUT" else "DELETE", "/api/v2/me/watchlist/${encoded(ref.id)}")
        forget(ref)
    }

    suspend fun setWatched(target: PlaybackTarget, watched: Boolean) {
        send(if (watched) "PUT" else "DELETE", "/api/v2/me/watched/${encoded(itemId(target))}")
        forget(target.title)
    }

    /** Takes a title off Continue Watching until it's watched again; its progress is kept. */
    suspend fun hideFromContinue(ref: TitleRef) {
        send("DELETE", "/api/v2/me/continue-watching/${encoded(ref.id)}")
    }

    override suspend fun reportProgress(target: PlaybackTarget, positionMs: Long, durationMs: Long, sessionId: String?) {
        send("PUT", "/api/v2/me/progress/${encoded(itemId(target))}", buildJsonObject {
            put("positionMs", positionMs.coerceAtLeast(0))
            put("durationMs", durationMs.coerceAtLeast(0))
            sessionId?.let { put("sessionId", it) }
        })
        forget(target.title)
    }

    /** The copy they play of a title, which Play goes back to on every device; null forgets it. */
    override suspend fun setPick(target: PlaybackTarget, candidateId: String?) {
        val path = "/api/v2/me/picks/${encoded(itemId(target))}"
        if (candidateId != null) send("PUT", path, buildJsonObject { put("candidateId", candidateId) }) else send("DELETE", path)
    }

    /** Drops the kept page of a title and its seasons. */
    fun forget(ref: TitleRef) = cache?.remove(titlePath(ref)) ?: Unit

    // Playback

    /** Starts a play. [startMs] null resumes from the saved progress. */
    override suspend fun play(
        target: PlaybackTarget,
        caps: ClientCaps,
        candidateId: String?,
        startMs: Long?,
        audioStreamIndex: Int?,
        subtitleLanguage: String?,
    ): PlayOutcome {
        val request = request("POST", "/api/v2/playback-sessions", buildJsonObject {
            put("itemId", itemId(target))
            candidateId?.let { put("candidateId", it) }
            startMs?.let { put("startMs", it) }
            audioStreamIndex?.let { put("audioStreamIndex", it) }
            subtitleLanguage?.let { put("subtitleLanguage", it) }
            put("caps", StrataJson.encodeToJsonElement(ClientCaps.serializer(), caps))
        })
        val response = raw(request, playHttp)
        return when {
            response.status == 428 -> PlayOutcome.Probe(decode(NeedsProbeResponse.serializer(), response.body).needsProbe)
            response.status == 202 -> PlayOutcome.Preparing(decode(PreparingStatus.serializer(), response.body))
            response.isSuccessful -> {
                val play = decode(PlayResponse.serializer(), response.body)
                PlayOutcome.Started(
                    play.copy(
                        url = resolve(play.url) ?: play.url,
                        subtitleTracks = play.subtitleTracks.map { t -> t.copy(url = t.url?.let(::resolve)) },
                    ),
                )
            }
            else -> throw failure(request, response)
        }
    }

    /** Sends a file's details, read by the app, for a server that can't read files itself. */
    override suspend fun sendMediaInfo(fileId: Long, info: MediaInfo) {
        val json = StrataJson.encodeToJsonElement(MediaInfo.serializer(), info).jsonObject
        // The server wants `hdr` even when there's none; every other absent field is left out.
        val video = json["video"]?.let { it as? JsonObject }?.let { v -> if ("hdr" in v) v else JsonObject(v + ("hdr" to JsonNull)) }
        send("PUT", "/api/v2/files/$fileId/media-info", if (video != null) JsonObject(json + ("video" to video)) else json)
    }

    /** A fresh link for a play whose link stopped working. */
    override suspend fun refreshLink(sessionId: String): String {
        val url = decode(LinkResponse.serializer(), send("POST", "/api/v2/playback-sessions/${encoded(sessionId)}/links", JsonObject(emptyMap())).body).url
        return resolve(url) ?: url
    }

    override suspend fun stopPlayback(sessionId: String) {
        send("DELETE", "/api/v2/playback-sessions/${encoded(sessionId)}")
    }

    /** Tells the household's admins what went wrong with a play. */
    override suspend fun reportPlay(target: PlaybackTarget, report: PlayReport) {
        val json = StrataJson.encodeToJsonElement(PlayReport.serializer(), report).jsonObject
        send("POST", "/api/v2/playback-reports", JsonObject(json + ("itemId" to JsonPrimitive(itemId(target)))))
    }

    /** A WebVTT file. The server may still be making it (202): asked again until it's ready or [maxWaitMs] passes. */
    override suspend fun subtitles(link: String, maxWaitMs: Long): String {
        val url = baseUrl.resolve(link) ?: throw StrataException(StrataException.Kind.InvalidInput, "That subtitle's link isn't one the app can open.")
        // The server can hold each request a while too, so the limit is on all of it.
        return withTimeoutOrNull(maxWaitMs) { readySubtitles(url) }
            ?: throw StrataException.http(202, "Subtitles are still being prepared. Try again in a moment.")
    }

    private suspend fun readySubtitles(url: HttpUrl): String {
        var backoff = 1_000L
        while (true) {
            val request = Request.Builder().url(url).header("Accept", "text/vtt, */*")
            // The token only ever goes to this server.
            if (token != null && isSameOrigin(url)) request.header("Authorization", "Bearer $token")
            val response = raw(request.build(), playHttp)
            if (response.status == 202) {
                delay((response.headers["Retry-After"]?.toLongOrNull()?.times(1000) ?: backoff).coerceIn(500, 10_000))
                backoff = (backoff * 2).coerceAtMost(8_000)
                continue
            }
            if (!response.isSuccessful) throw httpError(response)
            return response.body
        }
    }

    /** Waits until the server's HLS stream has its first part: a transcode can outlast a player's own patience. */
    override suspend fun waitForPlaylist(url: String) {
        withTimeoutOrNull(playlistWaitMs) {
            while (true) {
                val request = Request.Builder().url(url).build()
                val status = try {
                    raw(request, playHttp).status
                } catch (e: StrataException) {
                    if (e.cause is java.net.SocketTimeoutException) 504 else break // the player says what's wrong
                }
                // 504: not ready yet. Anything else is the player's to report.
                if (status != 504) break
                delay(500)
            }
        }
    }

    // Plumbing

    private class Answer(val status: Int, val headers: Headers, val body: String) {
        val isSuccessful get() = status in 200..299
    }

    private val playHttp: OkHttpClient by lazy { http.newBuilder().readTimeout(60, TimeUnit.SECONDS).build() }

    private suspend fun <T> get(path: String, type: DeserializationStrategy<T>, query: Map<String, String> = emptyMap()): T {
        val request = request("GET", path, query = query)
        val response = raw(request)
        if (!response.isSuccessful) throw failure(request, response)
        return decode(type, response.body)
    }

    private suspend fun <T> kept(path: String, type: KSerializer<T>, query: Map<String, String> = emptyMap(), policy: CachePolicy = CachePolicy.Fresh): T? {
        val request = request("GET", path, query = query)
        val cache = cache ?: return if (policy == CachePolicy.CachedOnly) null else get(path, type, query)
        val key = request.url.encodedPath + (request.url.encodedQuery?.let { "?$it" } ?: "")
        val kept = withContext(Dispatchers.IO) { cache.get(key) }
        if (kept != null && (policy == CachePolicy.CachedOnly || (policy == CachePolicy.Fresh && cache.isFresh(kept)))) {
            try {
                return decode(type, kept.body)
            } catch (_: StrataException) {
                cache.remove(key) // kept by an older version of the app
            }
        }
        if (policy == CachePolicy.CachedOnly) return null
        // The kept copy's tag lets the server answer "unchanged" without the body.
        val conditional = kept?.etag?.let { request.newBuilder().header("If-None-Match", it).build() } ?: request
        val response = raw(conditional)
        val maxAge = ResponseCache.maxAge(response.headers["Cache-Control"]) ?: DEFAULT_MAX_AGE
        if (response.status == 304 && kept != null) {
            withContext(Dispatchers.IO) { cache.put(key, kept.body, maxAge, kept.etag) }
            return decode(type, kept.body)
        }
        if (!response.isSuccessful) {
            // Signed out, off limits or gone: what was kept mustn't show in its place.
            if (response.status in listOf(401, 403, 404)) cache.remove(key)
            throw failure(request, response)
        }
        val value = decode(type, response.body)
        withContext(Dispatchers.IO) { cache.put(key, response.body, maxAge, response.headers["ETag"]) }
        return value
    }

    private suspend fun send(method: String, path: String, body: JsonElement? = null): Answer {
        val request = request(method, path, body)
        val response = raw(request)
        if (!response.isSuccessful) throw failure(request, response)
        return response
    }

    private fun request(method: String, path: String, body: JsonElement? = null, query: Map<String, String> = emptyMap()): Request {
        val url = baseUrl.newBuilder().encodedPath(path).apply { query.forEach { (k, v) -> addQueryParameter(k, v) } }.build()
        return Request.Builder().url(url).apply {
            header("Accept", "application/json")
            device?.headers?.forEach { (name, value) -> header(name, value) }
            // The only credential: no cookies are kept, so saved sign-ins never mix.
            token?.let { header("Authorization", "Bearer $it") }
            method(method, body?.toString()?.toRequestBody(JSON) ?: if (method == "PUT" || method == "POST") ByteArray(0).toRequestBody() else null)
        }.build()
    }

    private suspend fun raw(request: Request, http: OkHttpClient = this.http): Answer = try {
        http.newCall(request).await()
    } catch (e: IOException) {
        throw StrataException.wrap(e, ServerAddress.display(request.url))
    }

    private suspend fun Call.await(): Answer = suspendCancellableCoroutine { continuation ->
        continuation.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
            override fun onResponse(call: Call, response: Response) {
                try {
                    val answer = response.use { Answer(it.code, it.headers, it.body.string()) }
                    continuation.resume(answer)
                } catch (e: IOException) {
                    continuation.resumeWithException(e)
                }
            }
        })
    }

    /** A 404 at a v2 path from a server that has no v2: it needs updating, nothing is missing. */
    private suspend fun failure(request: Request, response: Answer): StrataException {
        if (response.status == 404 && request.url.encodedPath.startsWith("/api/v2/")) {
            try {
                info().requireCompatible()
            } catch (e: StrataException) {
                if (e.kind == StrataException.Kind.Incompatible) return e
            }
        }
        return httpError(response)
    }

    /** Strata's routes answer `{error}`, Better Auth `{message, code}`, its device codes OAuth's `{error, error_description}`. */
    private fun httpError(response: Answer): StrataException {
        val body = runCatching { StrataJson.parseToJsonElement(response.body).jsonObject }.getOrNull() ?: return StrataException.http(response.status, null)
        fun text(name: String) = (body[name] as? JsonPrimitive)?.contentOrNull
        val description = text("error_description")
        return if (description != null) StrataException.http(response.status, description, text("error"))
        else StrataException.http(response.status, text("message") ?: text("error"), text("code"))
    }

    private fun <T> decode(type: DeserializationStrategy<T>, body: String): T = try {
        StrataJson.decodeFromString(type, body)
    } catch (e: IllegalArgumentException) {
        throw StrataException.wrap(e)
    }

    companion object {
        /** The one client id the server gives a TV's sign-in code to (`TV_CLIENT_ID` in betterAuth.ts). */
        const val TV_CLIENT_ID = "strata-apple-tv"
        private const val DEFAULT_MAX_AGE = 30L
        private val JSON = "application/json".toMediaType()

        val defaultHttp: OkHttpClient by lazy {
            OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build()
        }

        private fun titlePath(ref: TitleRef) = "/api/v2/titles/${encoded(ref.id)}"

        /** One part of a path, whatever it holds. */
        private fun encoded(part: String): String =
            HttpUrl.Builder().scheme("http").host("x").addPathSegment(part).build().encodedPath.drop(1).replace(":", "%3A")
    }
}

@Serializable private data class TokenResponse(val token: String? = null)
@Serializable private data class AccessToken(val access_token: String)
@Serializable private data class LinkResponse(val url: String)
@Serializable private data class ShelfItems(@Serializable(with = Shelves::class) val items: List<Shelf>)
@Serializable private data class CardItems(@Serializable(with = TitleCards::class) val items: List<TitleCard>)
@Serializable private data class GenreItems(val items: List<Genre>)
