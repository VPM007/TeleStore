package com.drdisagree.teledrive.core.telegram

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Cross-platform Private Vault password metadata synced inside `teledisco-indice.json`
 * (`meta.privateVault`). Uses PBKDF2-HMAC-SHA256 (100,000 iterations) — verified on JVM/Android
 * via [PrivateVaultVerifier].
 */
data class PrivateVaultMeta(
    val algo: String,
    val iter: Int,
    val salt: String,
    val hash: String
)

/**
 * Reader for the Windows TeleStore cloud index file (`teledisco-indice.json`).
 */
data class WindowsIndexPart(
    val msgId: Long,
    val size: Long,
    val plainSize: Long,
    val isExternalChat: Boolean = false,
    val chatType: String? = null,
    val chatId: String? = null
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
    val files: List<WindowsIndexEntry>,
    val privateVault: PrivateVaultMeta? = null,
    val vaultFiles: List<WindowsIndexEntry> = emptyList()
)

object WindowsIndexBridge {
    const val INDEX_FILE_NAME = "teledisco-indice.json"
    const val PRIVATE_VAULT_ROOT = "Private Vault"

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    fun isPrivateVaultPath(path: String): Boolean {
        val clean = path.replace('\\', '/').trim('/').trim()
        return clean.equals(PRIVATE_VAULT_ROOT, ignoreCase = true) ||
            clean.startsWith("$PRIVATE_VAULT_ROOT/", ignoreCase = true)
    }

    fun parse(rawJson: String): WindowsIndexSnapshot? {
        return runCatching {
            val root = json.parseToJsonElement(rawJson).jsonObject
            val rev = root["rev"]?.jsonPrimitive?.longOrNull ?: 0L
            val folders = LinkedHashSet<String>()
            val files = mutableListOf<WindowsIndexEntry>()
            val vaultFiles = mutableListOf<WindowsIndexEntry>()

            // Parse synced Private Vault salted PBKDF2-SHA256 hash if configured on Windows
            val metaObj = root["meta"] as? JsonObject
            val pvObj = metaObj?.get("privateVault") as? JsonObject
            val privateVault = pvObj?.let {
                val salt = it["salt"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val hash = it["hash"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val iter = it["iter"]?.jsonPrimitive?.intOrNull ?: 100_000
                val algo = it["algo"]?.jsonPrimitive?.contentOrNull ?: "pbkdf2-sha256"
                if (salt.isNotBlank() && hash.isNotBlank()) PrivateVaultMeta(algo, iter, salt, hash) else null
            }

            fun processNode(pathKey: String, obj: JsonObject) {
                if (pathKey.isBlank() || pathKey == "/") return
                val trashed = obj["trashed"]?.jsonPrimitive?.booleanOrNull == true
                val trashedAt = obj["trashedAt"]?.jsonPrimitive?.longOrNull ?: 0L
                if (trashed || trashedAt > 0L) return
                val normPath = if (pathKey.startsWith('/')) pathKey else "/$pathKey"
                val inVault = isPrivateVaultPath(normPath)
                val type = obj["type"]?.jsonPrimitive?.contentOrNull?.lowercase()
                if (type == "dir" || type == "folder") {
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
                    val chatObj = p["chat"] as? JsonObject
                    val isExt = chatObj != null
                    val chatType = chatObj?.get("type")?.jsonPrimitive?.contentOrNull
                    val chatId = chatObj?.get("id")?.jsonPrimitive?.contentOrNull
                    WindowsIndexPart(
                        msgId = msgId,
                        size = pSize,
                        plainSize = pPlain,
                        isExternalChat = isExt,
                        chatType = chatType,
                        chatId = chatId
                    )
                }

                val cleanName = normPath.substringAfterLast('/').ifEmpty { normPath }
                val parentPath = normPath.substringBeforeLast('/', "").ifEmpty { "/" }
                val size = obj["size"]?.jsonPrimitive?.longOrNull ?: 0L
                val plainSize = obj["plainSize"]?.jsonPrimitive?.longOrNull ?: size
                val mime = obj["mime"]?.jsonPrimitive?.contentOrNull ?: "application/octet-stream"
                val mtime = obj["mtime"]?.jsonPrimitive?.longOrNull ?: 0L

                // Always keep ALL Private Vault files (main channel AND synced external chats!)
                if (inVault) {
                    vaultFiles.add(
                        WindowsIndexEntry(
                            path = normPath,
                            name = cleanName,
                            parent = parentPath,
                            size = size,
                            plainSize = plainSize,
                            mime = mime,
                            mtime = mtime,
                            parts = parts,
                            isExternal = parts.isNotEmpty() && parts.all { it.isExternalChat }
                        )
                    )
                }

                if (parts.isNotEmpty() && parts.all { it.isExternalChat }) return
                if (parentPath != "/") folders.add(parentPath)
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

            WindowsIndexSnapshot(
                rev = rev,
                folders = folders.sorted(),
                files = files.sortedBy { it.path },
                privateVault = privateVault,
                vaultFiles = vaultFiles.sortedByDescending { it.mtime }
            )
        }.getOrNull()
    }
}
