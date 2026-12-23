package com.telestore.android.data

import java.io.File
import java.security.MessageDigest

/**
 * Smart Auto-Reset Disk LRU Cache (matches TeleStore Windows Option 2).
 * - Default limit: 1 GB (configurable to 0 MB, 512 MB, 1 GB, 3 GB, 5 GB, etc.)
 * - Automatically evicts oldest unused local files when limit is exceeded.
 * - Never touches or deletes anything on Telegram Cloud!
 */
class SmartLruCache(
    private val cacheDir: File,
    @Volatile var limitBytes: Long = 1024L * 1024L * 1024L
) {
    init {
        if (!cacheDir.exists()) cacheDir.mkdirs()
    }

    private fun fileForKey(key: String): File {
        val digest = MessageDigest.getInstance("SHA-256").digest(key.toByteArray())
        val hex = digest.joinToString("") { "%02x".format(it) }.take(32)
        return File(cacheDir, "$hex.bin")
    }

    fun get(key: String): ByteArray? {
        if (limitBytes <= 0L) return null
        val f = fileForKey(key)
        if (!f.exists()) return null
        f.setLastModified(System.currentTimeMillis())
        return f.readBytes()
    }

    fun put(key: String, bytes: ByteArray) {
        if (limitBytes <= 0L || bytes.isEmpty()) return
        val f = fileForKey(key)
        val tmp = File(cacheDir, "${f.name}.tmp")
        tmp.writeBytes(bytes)
        tmp.renameTo(f)
        evictIfNeeded()
    }

    private fun evictIfNeeded() {
        val files = cacheDir.listFiles { file -> file.extension == "bin" }?.toMutableList() ?: return
        var total = files.sumOf { it.length() }
        if (total <= limitBytes) return
        val target = (limitBytes * 0.85).toLong()
        files.sortBy { it.lastModified() }
        for (f in files) {
            if (total <= target) break
            val sz = f.length()
            if (f.delete()) total -= sz
        }
    }

    fun usedBytes(): Long =
        cacheDir.listFiles { file -> file.extension == "bin" }?.sumOf { it.length() } ?: 0L

    fun clearAll() {
        cacheDir.listFiles()?.forEach { it.delete() }
    }
}
