package com.drdisagree.teledrive.core.telegram

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Reader for the Windows TeleStore cloud index file (`teledisco-indice.json`).
 * Parses folders, multi-part file mappings, sizes, MIME types, and timestamps
 * so Android can stay aligned with files uploaded from Windows TeleStore.exe.
 */
data class WindowsIndexPart(
    val msgId: Long,
    val size: Long,
    val plainSize: Long
)

data class WindowsIndexEntry(
    val path: String,
    val name: String,
    val parent: String,
    val size: Long,
    val plainSize: Long,
    val mime: String,
    val mtime: Long,
    val parts: List<WindowsIndexPart>
)

data class WindowsIndexSnapshot(
    val rev: Long,
    val folders: List<String>,
    val files: List<WindowsIndexEntry>
)

object WindowsIndexBridge {
    const val INDEX_FILE_NAME = "teledisco-indice.json"

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    fun parse(rawJson: String): WindowsIndexSnapshot? {
        return runCatching {
            val root = json.parseToJsonElement(rawJson).jsonObject
            val rev = root["rev"]?.jsonPrimitive?.longOrNull ?: 0L
            val folders = mutableListOf<String>()
            val files = mutableListOf<WindowsIndexEntry>()

            val entriesObj = (root["entries"] as? JsonObject) ?: (root["files"] as? JsonObject) ?: JsonObject(emptyMap())
            for ((pathKey, value) in entriesObj) {
                val obj = value as? JsonObject ?: continue
                val type = obj["type"]?.jsonPrimitive?.contentOrNull
                if (type == "dir" || type == "folder") {
                    folders.add(pathKey)
                    continue
                }
                val cleanName = pathKey.substringAfterLast('/').ifEmpty { pathKey }
                val parentPath = pathKey.substringBeforeLast('/', "").ifEmpty { "/" }
                val size = obj["size"]?.jsonPrimitive?.longOrNull ?: 0L
                val plainSize = obj["plainSize"]?.jsonPrimitive?.longOrNull ?: size
                val mime = obj["mime"]?.jsonPrimitive?.contentOrNull ?: "application/octet-stream"
                val mtime = obj["mtime"]?.jsonPrimitive?.longOrNull ?: 0L
                val partsArr = obj["parts"] as? JsonArray ?: JsonArray(emptyList())
                val parts = partsArr.mapNotNull { el ->
                    val p = el as? JsonObject ?: return@mapNotNull null
                    val msgId = p["msgId"]?.jsonPrimitive?.longOrNull ?: return@mapNotNull null
                    val pSize = p["size"]?.jsonPrimitive?.longOrNull ?: 0L
                    val pPlain = p["plainSize"]?.jsonPrimitive?.longOrNull ?: pSize
                    WindowsIndexPart(msgId = msgId, size = pSize, plainSize = pPlain)
                }
                files.add(
                    WindowsIndexEntry(
                        path = pathKey,
                        name = cleanName,
                        parent = parentPath,
                        size = size,
                        plainSize = plainSize,
                        mime = mime,
                        mtime = mtime,
                        parts = parts
                    )
                )
            }
            WindowsIndexSnapshot(rev = rev, folders = folders.sorted(), files = files.sortedBy { it.path })
        }.getOrNull()
    }
}
