package com.sehalsein.strata.tv.data

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl
import java.net.Inet4Address
import java.net.InetAddress

/** A Strata server on the local network. */
data class DiscoveredServer(
    /** The server's own id, or its service name when it doesn't say. */
    val id: String,
    val name: String,
    val url: HttpUrl,
    /** The APIs it speaks; null from a server too old for this app. */
    val apis: List<Int>?,
) {
    val isCompatible: Boolean get() = apis?.contains(2) == true
}

/** Finds servers advertised as `_strata._tcp`, for as long as the flow is collected. */
fun discoverServers(context: Context): Flow<List<DiscoveredServer>> = callbackFlow {
    val nsd = context.getSystemService(Context.NSD_SERVICE) as? NsdManager ?: run { close(); return@callbackFlow }
    val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
    // Some TVs drop multicast without it.
    val lock = wifi?.createMulticastLock("strata")?.apply { setReferenceCounted(false); acquire() }
    val found = linkedMapOf<String, DiscoveredServer>()
    val toResolve = Channel<NsdServiceInfo>(Channel.UNLIMITED)

    // One at a time: Android refuses a second resolve while one is running.
    launch {
        for (service in toResolve) {
            val server = resolve(nsd, service) ?: continue
            found[service.serviceName] = server
            trySend(found.values.distinctBy { it.id }.sortedBy { it.name.lowercase() })
        }
    }

    val listener = object : NsdManager.DiscoveryListener {
        override fun onServiceFound(service: NsdServiceInfo) {
            toResolve.trySend(service)
        }
        override fun onServiceLost(service: NsdServiceInfo) {
            launch {
                if (found.remove(service.serviceName) != null) trySend(found.values.distinctBy { it.id }.sortedBy { it.name.lowercase() })
            }
        }
        override fun onStartDiscoveryFailed(type: String, error: Int) {
            Log.w("Strata", "Looking for servers failed to start ($error)")
        }
        override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
        override fun onDiscoveryStarted(type: String) = Unit
        override fun onDiscoveryStopped(type: String) = Unit
    }
    nsd.discoverServices("_strata._tcp", NsdManager.PROTOCOL_DNS_SD, listener)
    awaitClose {
        runCatching { nsd.stopServiceDiscovery(listener) }
        toResolve.close()
        lock?.release()
    }
}

@Suppress("DEPRECATION") // The replacement needs Android 14.
private suspend fun resolve(nsd: NsdManager, service: NsdServiceInfo): DiscoveredServer? {
    val answer = CompletableDeferred<NsdServiceInfo?>()
    nsd.resolveService(service, object : NsdManager.ResolveListener {
        override fun onServiceResolved(info: NsdServiceInfo) { answer.complete(info) }
        override fun onResolveFailed(info: NsdServiceInfo, error: Int) { answer.complete(null) }
    })
    val info = withTimeoutOrNull(5_000) { answer.await() } ?: return null
    return server(info.serviceName, info.host ?: return null, info.port, info.attributes)
}

internal fun server(name: String, host: InetAddress, port: Int, attributes: Map<String, ByteArray?>): DiscoveredServer? {
    fun text(key: String) = attributes[key]?.toString(Charsets.UTF_8)?.ifEmpty { null }
    // A link-local IPv6 address only works with its interface, which a URL can't carry.
    if (host !is Inet4Address && host.isLinkLocalAddress) return null
    val url = runCatching { HttpUrl.Builder().scheme("http").host(host.hostAddress!!.substringBefore('%')).port(port).build() }.getOrNull() ?: return null
    return DiscoveredServer(text("id") ?: name, name, url, text("apis")?.split(',')?.mapNotNull { it.trim().toIntOrNull() })
}
