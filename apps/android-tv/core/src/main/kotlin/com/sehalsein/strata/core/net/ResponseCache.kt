package com.sehalsein.strata.core.net

import com.sehalsein.strata.core.model.StrataJson
import kotlinx.serialization.Serializable
import java.io.File
import java.security.MessageDigest

/** How a catalogue read uses the answers kept on this device. */
enum class CachePolicy {
    /** The server's answer now, whatever is kept: for "Try Again". */
    Ask,
    /** The kept answer while the server's `max-age` says it's fresh; otherwise ask. */
    Fresh,
    /** Whatever is kept, however old, without asking; null when there's none. */
    CachedOnly,
}

/**
 * GET answers the server lets apps keep, in memory and (with a directory) on disk, each with
 * the `max-age` it came with. Stale ones stay until replaced: they're what a screen shows
 * while it asks again. One cache per sign-in, so answers never cross accounts.
 */
class ResponseCache(private val directory: File?, private val maxFiles: Int = 400, private val now: () -> Long = System::currentTimeMillis) {
    @Serializable
    data class Entry(val key: String, val storedAt: Long, val maxAgeSeconds: Long, val etag: String? = null, val body: String)

    private val entries = LinkedHashMap<String, Entry>(LIMIT, 0.75f, true)

    @Synchronized
    fun get(key: String): Entry? = entries[key] ?: readFile(key)?.also { remember(it) }

    fun isFresh(entry: Entry) = now() - entry.storedAt < entry.maxAgeSeconds * 1000

    @Synchronized
    fun put(key: String, body: String, maxAgeSeconds: Long, etag: String?) {
        if (maxAgeSeconds < 0) return remove(key)
        val entry = Entry(key, now(), maxAgeSeconds, etag, body)
        remember(entry)
        val file = file(key) ?: return
        runCatching {
            file.parentFile?.mkdirs()
            val temp = File(file.path + ".tmp")
            temp.writeText(StrataJson.encodeToString(Entry.serializer(), entry))
            temp.renameTo(file)
            trim(keep = file)
        }
    }

    /** Every search and title opened leaves a file: the oldest go once there are too many or they're too big. */
    private fun trim(keep: File) {
        val files = directory?.listFiles().orEmpty().map { Triple(it, it.lastModified(), it.length()) }.sortedBy { it.second }
        var count = files.size
        var bytes = files.sumOf { it.third }
        for ((file, _, size) in files) {
            if (count <= maxFiles && bytes <= MAX_BYTES) return
            if (file == keep || !file.delete()) continue
            count--
            bytes -= size
        }
    }

    /** Drops a path and everything under it (a title's page takes its seasons), or one answer, when it has a query. */
    @Synchronized
    fun remove(path: String) {
        if ('?' in path) {
            entries.remove(path)
            file(path)?.delete()
            return
        }
        fun matches(key: String) = key == path || key.startsWith("$path/") || key.startsWith("$path?")
        entries.keys.filter(::matches).forEach(entries::remove)
        val stem = stem(path)
        directory?.listFiles()?.forEach { if (it.name.startsWith("$stem.") || it.name.startsWith("$stem~")) it.delete() }
    }

    @Synchronized
    fun clear() {
        entries.clear()
        directory?.deleteRecursively()
    }

    private fun remember(entry: Entry) {
        entries[entry.key] = entry
        while (entries.size > LIMIT) entries.remove(entries.keys.first())
    }

    private fun readFile(key: String): Entry? {
        val file = file(key)?.takeIf { it.exists() } ?: return null
        return runCatching { StrataJson.decodeFromString(Entry.serializer(), file.readText()) }.getOrNull()?.takeIf { it.key == key }
    }

    /** The path first ("/" as "~"), so [remove] finds a whole title by prefix, then a digest of the key. */
    private fun file(key: String) = directory?.let { File(it, "${stem(key.substringBefore('?'))}.${digest(key).take(16)}") }

    private fun stem(path: String) = path.trim('/').map { if (it == '/') '~' else if (it.isLetterOrDigit() || it == '-') it else '_' }.joinToString("").take(180)

    companion object {
        private const val LIMIT = 64
        private const val MAX_BYTES = 30L * 1024 * 1024

        fun digest(text: String): String =
            MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

        /** `max-age` in seconds; 0 to keep it but ask again; -1 for `no-store`; null when it doesn't say. */
        fun maxAge(cacheControl: String?): Long? {
            val header = cacheControl?.lowercase() ?: return null
            if ("no-store" in header) return -1
            if ("no-cache" in header) return 0
            return Regex("max-age=(\\d+)").find(header)?.groupValues?.get(1)?.toLongOrNull()
        }
    }
}
