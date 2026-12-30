package com.sehalsein.strata.tv.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import com.sehalsein.strata.core.net.CachePolicy
import com.sehalsein.strata.core.net.StrataClient
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.tv.AppServices

val LocalServices = staticCompositionLocalOf<AppServices> { error("No services") }

/** What the page on screen has loaded, so coming back to it doesn't start over. */
val LocalKept = compositionLocalOf<MutableMap<String, Any>> { mutableMapOf() }

/** Something a page shows from the server. */
@Stable
class Loaded<T : Any> {
    var value by mutableStateOf<T?>(null)
    var error by mutableStateOf<String?>(null)
    internal var attempt by mutableIntStateOf(0)
    /** Try Again was pressed: only the server's answer now will do. */
    internal var asksAgain = false

    /** There's something to show, or to say. */
    val isUp: Boolean get() = value != null || error != null

    fun retry() {
        error = null
        asksAgain = true
        attempt++
    }
}

/**
 * Loads for the page on screen: what's kept on this device at once, then the server's answer,
 * and again when it's come back to or something has been watched or listed since (an answer
 * still fresh isn't asked for twice). An answer that fails doesn't take
 * down what's already up.
 */
@Composable
fun <T : Any> rememberLoaded(key: String, load: suspend (StrataClient, CachePolicy) -> T?): Loaded<T> {
    val services = LocalServices.current
    val kept = LocalKept.current
    val revision by services.revision.collectAsState()

    @Suppress("UNCHECKED_CAST")
    val loaded = remember(kept, key) { kept.getOrPut(key) { Loaded<T>() } as Loaded<T> }
    LaunchedEffect(loaded, revision, loaded.attempt) {
        try {
            if (loaded.value == null) loaded.value = services.store.request { load(it, CachePolicy.CachedOnly) }
            loaded.value = services.store.request { load(it, if (loaded.asksAgain) CachePolicy.Ask else CachePolicy.Fresh) }
            loaded.asksAgain = false
            loaded.error = null
        } catch (e: StrataException) {
            // Off limits or gone: what was kept mustn't stay up.
            if (e.status == 403 || e.status == 404) loaded.value = null
            if (loaded.value == null) loaded.error = e.message
        }
    }
    return loaded
}
