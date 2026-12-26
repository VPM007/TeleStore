package com.drdisagree.teledrive.core.telegram

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Reader for the Windows TeleStore cloud index file (`teledisco-indice.json`).
 * Supports TeleStore v2 `nodes` arrays and legacy `entries`/`files` maps.
 * Tracks `isExternalChat` per part so files imported from external Telegram chats
 * NEVER collide with main-channel message IDs!
 */
data class WindowsIndexPart(
    val msgId: Long,
    val size: Long,
    val plainSize: Long,
    val isExternalChat: Boolean = false
)

data class WindowsIndexEntry(
    val path: String,
    val name: String,
    val parent: String,
    val size: Long,
    val plainSize: Long,
    val mime: String,
    val mtime: Long,
    val parts: List<WindowsIndexPart>,
    val isExternal: Boolean = false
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
            val folders = LinkedHashSet<String>()
            val files = mutableListOf<WindowsIndexEntry>()

            fun processNode(pathKey: String, obj: JsonObject) {
                if (pathKey.isBlank() || pathKey == "/") return
                val trashed = obj["trashed"]?.jsonPrimitive?.booleanOrNull == true
                if (trashed) return
                val normPath = if (pathKey.startsWith('/')) pathKey else "/$pathKey"
                val type = obj["type"]?.jsonPrimitive?.contentOrNull?.lowercase()
                if (type == "dir" || type == "folder") {
                    // Only keep non-external cloud folders here
                    if (!normPath.startsWith("/Telegram/", ignoreCase = true) && !normPath.equals("/Telegram", ignoreCase = true)) {
                        folders.add(normPath)
                    }
                    return
                }
                val partsArr = obj["parts"] as? JsonArray ?: JsonArray(emptyList())
                val parts = partsArr.mapNotNull { el ->
                    val p = el as? JsonObject ?: return@mapNotNull null
                    val msgId = p["msgId"]?.jsonPrimitive?.longOrNull ?: return@mapNotNull null
                    val pSize = p["size"]?.jsonPrimitive?.longOrNull ?: 0L
                    val pPlain = p["plainSize"]?.jsonPrimitive?.longOrNull ?: pSize
                    val chatEl = p["chat"]
                    val isExt = chatEl != null && chatEl !is JsonNull
                    WindowsIndexPart(msgId = msgId, size = pSize, plainSize = pPlain, isExternalChat = isExt)
                }
                val isExternalEntry = parts.isNotEmpty() && parts.all { it.isExternalChat }
                if (isExternalEntry) return // Never map external-chat msgIds onto main channel personal photos!

                val cleanName = normPath.substringAfterLast('/').ifEmpty { normPath }
                val parentPath = normPath.substringBeforeLast('/', "").ifEmpty { "/" }
                if (parentPath != "/") folders.add(parentPath)
                val size = obj["size"]?.jsonPrimitive?.longOrNull ?: 0L
                val plainSize = obj["plainSize"]?.jsonPrimitive?.longOrNull ?: size
                val mime = obj["mime"]?.jsonPrimitive?.contentOrNull ?: "application/octet-stream"
                val mtime = obj["mtime"]?.jsonPrimitive?.longOrNull ?: 0L
                files.add(
                    WindowsIndexEntry(
                        path = normPath,
                        name = cleanName,
                        parent = parentPath,
                        size = size,
                        plainSize = plainSize,
                        mime = mime,
                        mtime = mtime,
                        parts = parts.filterNot { it.isExternalChat },
                        isExternal = false
                    )
                )
            }

            val nodesArr = root["nodes"] as? JsonArray
            if (nodesArr != null) {
                for (el in nodesArr) {
                    val obj = el as? JsonObject ?: continue
                    val p = obj["path"]?.jsonPrimitive?.contentOrNull ?: continue
                    processNode(p, obj)
                }
            }

            val entriesObj = (root["entries"] as? JsonObject) ?: (root["files"] as? JsonObject)
            if (entriesObj != null) {
                for ((pathKey, value) in entriesObj) {
                    val obj = value as? JsonObject ?: continue
                    processNode(pathKey, obj)
                }
            }

            WindowsIndexSnapshot(rev = rev, folders = folders.sorted(), files = files.sortedBy { it.path })
        }.getOrNull()
    }
}
