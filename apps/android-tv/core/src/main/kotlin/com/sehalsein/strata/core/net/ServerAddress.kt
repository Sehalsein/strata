package com.sehalsein.strata.core.net

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.InetAddress

/** Turns what someone types ("192.168.1.20", "nas.local:8420") into a base address. */
object ServerAddress {
    const val DEFAULT_PORT = 8420

    /**
     * `http://` is added when there's no scheme, and port 8420 to plain HTTP without a port.
     * HTTPS keeps 443: that's almost always a reverse proxy. Path, query and credentials go.
     */
    fun normalize(input: String): HttpUrl? {
        val typed = input.trim()
        if (typed.isEmpty() || typed.any { it.isWhitespace() }) return null
        val text = if ("://" in typed) typed else "http://$typed"
        val url = text.toHttpUrlOrNull() ?: return null
        val authority = text.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#').substringAfterLast('@')
        val port = if (!url.isHttps && !hasPort(authority)) DEFAULT_PORT else url.port
        return HttpUrl.Builder().scheme(url.scheme).host(url.host).port(port).build()
    }

    /**
     * What to try, in order. A bare domain name ("strata.example.com") is usually a hosted
     * server behind HTTPS, so that comes first, then a home server on the default port.
     * Anything else means just what it says.
     */
    fun candidates(input: String): List<HttpUrl> {
        val url = normalize(input) ?: return emptyList()
        val typed = input.trim()
        val bare = "://" !in typed && !hasPort(typed.substringBefore('/')) && '.' in url.host &&
            !url.host.endsWith(".local") && !isIpAddress(url.host)
        return if (bare) listOfNotNull(normalize("https://$typed"), url) else listOf(url)
    }

    private fun hasPort(authority: String) = Regex(":\\d+$").containsMatchIn(authority.substringAfterLast(']'))

    private fun isIpAddress(host: String) = ':' in host || host.split('.').all { part -> part.isNotEmpty() && part.all { it.isDigit() } }

    /** Certainly on this device or the local network: a private, link-local or loopback address. */
    fun isLocal(url: HttpUrl): Boolean {
        if (url.host == "localhost") return true
        // Only literal addresses, so nothing is looked up: a name could be answered by anyone.
        if (!isIpAddress(url.host)) return false
        val address = runCatching { InetAddress.getByName(url.host) }.getOrNull() ?: return false
        val uniqueLocal = address.address.size == 16 && address.address[0].toInt() and 0xfe == 0xfc
        return address.isSiteLocalAddress || address.isLinkLocalAddress || address.isLoopbackAddress || uniqueLocal
    }

    /** On the home network by its address or its kind of name ("nas.local", "nas"), so plain HTTP is what to expect. */
    fun isHome(url: HttpUrl) = isLocal(url) || url.host.endsWith(".local") || ('.' !in url.host && ':' !in url.host)

    /** "host:port", for messages. */
    fun display(url: HttpUrl): String {
        val host = if (':' in url.host) "[${url.host}]" else url.host
        return if (url.port == HttpUrl.defaultPort(url.scheme)) host else "$host:${url.port}"
    }

    fun sameOrigin(a: HttpUrl, b: HttpUrl) = a.scheme == b.scheme && a.host == b.host && a.port == b.port
}
