package com.sehalsein.strata.tv

import android.content.Context
import android.os.Build
import android.provider.Settings
import com.sehalsein.strata.core.model.PlaybackTarget
import com.sehalsein.strata.core.model.TitleRef
import com.sehalsein.strata.core.net.DeviceInfo
import com.sehalsein.strata.core.net.StrataClient
import com.sehalsein.strata.core.playback.DeviceProfile
import com.sehalsein.strata.core.playback.PlaybackEngine
import com.sehalsein.strata.core.playback.VideoPlayer
import com.sehalsein.strata.core.playback.WatchRequest
import com.sehalsein.strata.core.store.KeyValueStore
import com.sehalsein.strata.core.store.ServerStore
import com.sehalsein.strata.core.store.TokenStore
import com.sehalsein.strata.core.titles.Plays
import com.sehalsein.strata.tv.data.DiscoveredServer
import com.sehalsein.strata.tv.data.PreferenceStore
import com.sehalsein.strata.tv.data.PreferencesStore
import com.sehalsein.strata.tv.data.SealedTokenStore
import com.sehalsein.strata.tv.data.discoverServers
import com.sehalsein.strata.tv.player.DeviceCapabilities
import com.sehalsein.strata.tv.player.ExoVideoPlayer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** What the app is made of: one of each, for as long as it runs. */
class AppServices(
    private val context: Context,
    storage: KeyValueStore = PreferencesStore(context),
    tokens: TokenStore = SealedTokenStore(context),
    /** For tests: a player without a screen. */
    makePlayer: (AppServices) -> VideoPlayer = { ExoVideoPlayer(context, StrataClient.defaultHttp) },
    /** What this device plays, asked at each play. */
    readProfile: () -> DeviceProfile = { DeviceCapabilities.read(context) },
    val discover: () -> Flow<List<DiscoveredServer>> = { discoverServers(context) },
) {
    /** Outlives every screen, so the last progress still goes out as one closes. */
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val preferences = PreferenceStore(context)

    private val device = DeviceInfo(
        appVersion = BuildConfig.VERSION_NAME,
        osVersion = Build.VERSION.RELEASE.orEmpty(),
        model = Build.MODEL.orEmpty(),
        // "Living Room TV", as named in the TV's own settings.
        name = runCatching { Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull(),
    )
    val store = ServerStore(storage, tokens, scope, device = device, cacheDir = File(context.cacheDir, "strata-api"))
    val plays = Plays(store)

    /** Made at the first play: until then it would only hold memory. */
    val player: VideoPlayer by lazy { makePlayer(this) }
    val engine: PlaybackEngine by lazy {
        PlaybackEngine(
            player, scope,
            caps = { withContext(Dispatchers.IO) { readProfile() }.caps() },
            subtitleLanguage = { preferences.state.value.subtitleLanguage },
            appVersion = "Android TV ${BuildConfig.VERSION_NAME}",
        ).also { engine ->
            engine.onProgressSaved = { changed(it) }
            (player as? ExoVideoPlayer)?.let { exo -> scope.launch { engine.state.collect { state -> exo.meta = state.meta } } }
        }
    }

    private val mutableWatching = MutableStateFlow<WatchRequest?>(null)
    /** The player is up. */
    val watching: StateFlow<WatchRequest?> = mutableWatching.asStateFlow()

    private val mutableRevision = MutableStateFlow(0)
    /** Goes up when something was watched or listed: pages showing that load again. */
    val revision: StateFlow<Int> = mutableRevision.asStateFlow()

    fun watch(request: WatchRequest) {
        val client = store.client ?: return
        mutableWatching.value = request
        engine.load(client, request)
    }

    fun closePlayer() {
        engine.stop()
        mutableWatching.value = null
    }

    private fun changed(target: PlaybackTarget) {
        // The engine's client can be another than the pages' (after a move to another address).
        store.client?.forget(target.title)
        mutableRevision.value++
    }

    suspend fun setOnList(ref: TitleRef, on: Boolean) {
        store.request { it.setWatchlist(ref, on) }
        mutableRevision.value++
    }

    suspend fun setWatched(target: PlaybackTarget, watched: Boolean) {
        store.request { it.setWatched(target, watched) }
        mutableRevision.value++
    }

    suspend fun hideFromContinue(ref: TitleRef) {
        store.request { it.hideFromContinue(ref) }
        mutableRevision.value++
    }
}
