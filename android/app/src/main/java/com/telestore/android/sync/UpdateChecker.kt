package com.telestore.android.sync

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class UpdateInfo(
    val latestVersion: String,
    val downloadUrl: String,
    val hasUpdate: Boolean
)

/**
 * Lightweight self-updater: checks GitHub Releases for a newer TeleStore Android build.
 */
object UpdateChecker {
    private const val API_URL = "https://api.github.com/repos/VPM007/TeleStore/releases/latest"

    fun check(currentVersion: String): UpdateInfo? {
        return runCatching {
            val conn = (URL(API_URL).openConnection() as HttpURLConnection).apply {
                connectTimeout = 6000
                readTimeout = 6000
                setRequestProperty("Accept", "application/vnd.github+json")
            }
            if (conn.responseCode != 200) return null
            val body = conn.inputStream.bufferedReader().readText()
            conn.disconnect()
            val json = JSONObject(body)
            val tag = json.optString("tag_name").trimStart('v', 'V')
            val htmlUrl = json.optString("html_url")
            val newer = tag.isNotBlank() && compareVersions(tag, currentVersion) > 0
            UpdateInfo(latestVersion = tag, downloadUrl = htmlUrl, hasUpdate = newer)
        }.getOrNull()
    }

    private fun compareVersions(a: String, b: String): Int {
        val pa = a.split(".").map { it.toIntOrNull() ?: 0 }
        val pb = b.split(".").map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val va = pa.getOrElse(i) { 0 }
            val vb = pb.getOrElse(i) { 0 }
            if (va != vb) return va.compareTo(vb)
        }
        return 0
    }
}
