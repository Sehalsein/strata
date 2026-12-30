package com.sehalsein.strata.tv

import com.sehalsein.strata.core.model.StrataJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import java.util.Collections

/** A small Strata server: a few titles, one household, and a play for each. */
class FakeStrata(private val localJoin: Boolean = false, private var pin: String? = null) : AutoCloseable {
    val seen: MutableList<String> = Collections.synchronizedList(mutableListOf())
    val plays: MutableList<JsonObject> = Collections.synchronizedList(mutableListOf())
    var approved = false
    var listed = false
    /** What a play answers, after its session and mode. */
    var playExtras = ""
    var continueWatching = true
    /** This person's own rails and list answer 500. */
    var mineFails = false
    var quality = """{"id":"quality","title":"Quality","options":[{"id":"4k","label":"4K","count":1},{"id":"hd","label":"1080p","count":1}]}"""

    private val web = MockWebServer().apply {
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = answer(request)
        }
        start()
    }
    val address: String get() = "127.0.0.1:${web.port}"
    fun url(path: String) = web.url(path).toString()
    override fun close() = web.close()

    private fun json(body: String, status: Int = 200) = MockResponse.Builder().code(status).body(body).build()
    private fun movie(id: String, title: String, extra: String = "") = """{"type":"movie","ref":"$id","title":"$title","year":2008,"available":["local"]$extra}"""
    private fun show(extra: String = "") = """{"type":"show","ref":"s1","title":"Test Show","year":2020,"available":["local"]$extra}"""
    private fun episode(n: Int, extra: String = "") = """{"id":"e$n","season":1,"episode":$n,"name":"Part $n","overview":"What happens in part $n.","runtimeMinutes":24,"available":["local"]$extra}"""

    private fun answer(request: RecordedRequest): MockResponse {
        val path = request.url.encodedPath
        val call = "${request.method} $path"
        seen += call
        val body = request.body?.utf8().orEmpty()
        if (path == "/api/info") return json("""{"name":"strata","serverName":"Den","id":"srv","version":"0.2.0","apiVersion":1,"apis":[1,2],"localJoin":$localJoin}""")
        if (path == "/api/join") {
            return if ("userId" in body) json("""{"token":"t"}""")
            else json("""{"household":{"id":"h","name":"Home"},"members":[{"id":"alex","name":"Alex","isKids":false},{"id":"sam","name":"Sam","isKids":true}]}""")
        }
        if (path == "/api/auth/device/code") return json("""{"device_code":"d","user_code":"K9Y933UB","verification_uri":"/link","expires_in":600,"interval":1}""")
        if (path == "/api/auth/device/token") return if (approved) json("""{"access_token":"t"}""") else json("""{"error":"authorization_pending","error_description":"Waiting"}""", 400)
        if (path == "/api/auth/sign-in/username") return if ("right" in body) json("""{"token":"t"}""") else json("""{"message":"Invalid","code":"INVALID_USERNAME_OR_PASSWORD"}""", 401)
        if (request.headers["Authorization"] != "Bearer t") return json("""{"error":"Not signed in"}""", 401)
        return when {
            path == "/api/me" -> json("""{"user":{"id":"alex","username":"alex","name":"Alex"},"viewerOnly":true,"hasPin":${pin != null},"household":{"id":"h","name":"Home","role":"member","isKids":false}}""")
            path == "/api/me/pin/verify" -> if (pin!! in body) json("""{"ok":true}""") else json("""{"error":"Wrong PIN"}""", 403)
            path == "/api/v2/rails" && request.url.queryParameter("type") == null -> json(
                """{"items":[{"key":"home:featured","title":"Featured","kind":"titles","style":"hero","items":[${movie("m1", "First Film")},${movie("m2", "Second Film")}]},
                   ${mine().let { if (it.isEmpty()) "" else "$it," }}
                   {"key":"movie:trending","title":"Popular Movies","kind":"titles","items":[${(1..12).joinToString(",") { movie("m$it", "Film $it") }}]},
                   {"key":"show:trending","title":"Popular Shows","kind":"titles","items":[${show()}]}]}""",
            )
            mineFails && (path == "/api/v2/me/rails" || path.startsWith("/api/v2/me/watchlist/")) -> json("""{"error":"Broken"}""", 500)
            path == "/api/v2/me/rails" -> json("""{"items":[${mine()}]}""")
            path == "/api/v2/rails" -> json("""{"items":[{"key":"movie:new","title":"New","kind":"titles","items":[${movie("m3", "Film 3")},${movie("m4", "Film 4")}]}]}""")
            path.startsWith("/api/v2/rails/") -> json("""{"key":"movie:trending","title":"Popular Movies","kind":"titles","items":[${(1..30).joinToString(",") { movie("m$it", "Film $it") }}]}""")
            path == "/api/v2/genres" -> json("""{"items":[{"id":"g1","name":"Comedy"},{"id":"g2","name":"Drama"}]}""")
            path == "/api/v2/search" -> json("""{"items":[${show()},${movie("m1", "First Film")}]}""")
            path == "/api/v2/me/watchlist" -> json("""{"items":[${if (listed) movie("m1", "First Film") else ""}]}""")
            path.startsWith("/api/v2/me/") || path == "/api/v2/playback-reports" -> {
                if (path.startsWith("/api/v2/me/watchlist/")) listed = request.method == "PUT"
                json("{}")
            }
            path == "/api/v2/titles/s1" -> json(
                """{"ref":"s1","type":"show","title":"Test Show","overview":"A show about tests.","year":2020,"genres":["Drama"],"available":["local"],"inWatchlist":false,
                   "seasons":[{"season":1,"name":"Season 1","episodeCount":3,"availableEpisodes":3},{"season":2,"name":"Season 2","episodeCount":3,"availableEpisodes":0}],
                   "cast":[{"id":"p1","name":"Ann Actor","character":"Ann"}],"recommendations":[${movie("m5", "Film 5")}],"upNext":{"id":"e2","season":1,"episode":2,"positionMs":0,"available":true}}""",
            )
            path.startsWith("/api/v2/titles/s1/seasons/") -> json("""{"season":1,"name":"Season 1","episodes":[${episode(1, ""","progress":{"positionMs":1,"durationMs":1,"completed":true}""")},${episode(2)},${episode(3)}]}""")
            path.endsWith("/sources") -> json(
                """{"items":[{"id":"file:1","fileId":1,"provider":"local","name":"a.mkv","size":4200000000,"resolution":1080,"videoCodec":"h264","availability":"ready","label":"First copy","filterTags":["hd"]},
                   {"id":"file:2","fileId":2,"provider":"linked","name":"b.mkv","size":42000000000,"resolution":2160,"hdr":"dv","videoCodec":"hevc","availability":"cached","label":"Second copy","originLabel":"Cloud","filterTags":["4k"]}],
                   "filters":[$quality]}""",
            )
            path.startsWith("/api/v2/titles/m") -> json(
                """{"ref":"${path.substringAfterLast('/')}","type":"movie","title":"First Film","overview":"A film about tests.","year":2008,"runtimeMinutes":102,"genres":["Comedy"],"certification":"PG",
                   "available":["local"],"inWatchlist":$listed,"cast":[{"id":"p1","name":"Ann Actor","character":"Ann"}],"directors":["Dee Rector"],"progress":{"positionMs":600000,"durationMs":6120000,"completed":false}}""",
            )
            call == "POST /api/v2/playback-sessions" -> {
                plays += StrataJson.parseToJsonElement(body).jsonObject
                json(
                    """{"sessionId":"p${plays.size}","mode":"direct","url":"${url("/film.mp4")}","seekToMs":0,"durationMs":3600000,"candidate":{"id":"file:1","fileId":1,"provider":"local","name":"a.mkv","resolution":1080},
                       "audioTracks":[{"index":1,"codec":"aac","channels":2,"language":"eng","selected":true},{"index":2,"codec":"aac","channels":2,"language":"fra"}]$playExtras}""", 201,
                )
            }
            else -> json("""{"error":"Not found: $call"}""", if (request.method == "DELETE") 204 else 404)
        }
    }

    private fun mine() = if (!continueWatching) "" else
        """{"key":"me:continueWatching","title":"Continue Watching","kind":"continue","items":[
           ${show(""","episode":{"id":"e3","season":1,"episode":3,"name":"Part 3"},"positionMs":600000,"durationMs":1440000""")},
           ${movie("m9", "Ninth Film", ""","positionMs":60000,"durationMs":6000000""")}]}"""
}
