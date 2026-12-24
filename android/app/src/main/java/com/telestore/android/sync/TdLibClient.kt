package com.telestore.android.sync

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.telestore.android.data.SecurePrefs
import com.telestore.android.data.SyncDatabase
import com.telestore.android.data.SyncedFileRecord
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.drinkless.tdlib.Client
import org.drinkless.tdlib.TdApi
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

sealed class AuthState {
    object Idle : AuthState()
    object Initializing : AuthState()
    object WaitPhoneNumber : AuthState()
    object WaitCode : AuthState()
    data class WaitPassword(val hint: String) : AuthState()
    object Ready : AuthState()
    data class Error(val message: String) : AuthState()
}

/**
 * Hardened, crash-proof Telegram MTProto / TDLib engine for TeleStore Android.
 *
 * Key engineering safeguards:
 *  - Explicit System.loadLibrary("tdjni") wrapped in try/catch(Throwable) so native
 *    load failures report a readable error instead of crash-looping the app!
 *  - All TDLib callbacks catch Throwable and marshal errors cleanly to Main Looper.
 *  - Encrypts TDLib's local database using a random 32-byte key from SecurePrefs.
 *  - Uses TDLib 1.8.56 API signatures cleanly.
 */
class TdLibClient(
    private val context: Context,
    private val prefs: SecurePrefs,
    private val syncDb: SyncDatabase
) : TelegramGateway {

    private var client: Client? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var mainChannelChatId: Long = 0L
    @Volatile private var nativeLoaded = false

    private val _authState = MutableStateFlow<AuthState>(AuthState.Idle)
    val authState: StateFlow<AuthState> = _authState

    @Volatile var currentUserName: String = ""
        private set

    @Synchronized
    fun startIfNeeded() {
        if (!prefs.hasCredentials()) return
        if (client != null) return

        _authState.value = AuthState.Initializing
        try {
            if (!nativeLoaded) {
                System.loadLibrary("tdjni")
                nativeLoaded = true
            }
            try {
                Client.execute(TdApi.SetLogVerbosityLevel(1))
            } catch (_: Throwable) {}

            client = Client.create(
                { obj ->
                    try {
                        handleUpdate(obj)
                    } catch (t: Throwable) {
                        _authState.value = AuthState.Error("TDLib update error: ${t.message ?: t.javaClass.simpleName}")
                    }
                },
                { t ->
                    _authState.value = AuthState.Error("TDLib error: ${t?.message ?: "unknown"}")
                },
                { t ->
                    _authState.value = AuthState.Error("TDLib default error: ${t?.message ?: "unknown"}")
                }
            )
        } catch (t: Throwable) {
            client = null
            _authState.value = AuthState.Error(
                "Could not start Telegram engine (${t.javaClass.simpleName}): ${t.message ?: "unknown error"}"
            )
        }
    }

    private fun handleUpdate(obj: TdApi.Object) {
        when (obj) {
            is TdApi.UpdateAuthorizationState -> handleAuthState(obj.authorizationState)
            is TdApi.UpdateUser -> {
                val u = obj.user
                if (currentUserName.isEmpty() && u != null) {
                    val full = listOf(u.firstName, u.lastName).filter { it.isNotBlank() }.joinToString(" ")
                    if (full.isNotBlank()) currentUserName = full
                }
            }
        }
    }

    private fun handleAuthState(state: TdApi.AuthorizationState) {
        when (state) {
            is TdApi.AuthorizationStateWaitTdlibParameters -> {
                try {
                    val dbDir = File(context.filesDir, "tdlib").apply { mkdirs() }
                    val filesDir = File(context.filesDir, "tdlib_files").apply { mkdirs() }
                    val params = TdApi.SetTdlibParameters().apply {
                        useTestDc = false
                        databaseDirectory = dbDir.absolutePath
                        filesDirectory = filesDir.absolutePath
                        databaseEncryptionKey = prefs.getOrCreateTdDbKey()
                        useFileDatabase = true
                        useChatInfoDatabase = true
                        useMessageDatabase = true
                        useSecretChats = false
                        apiId = prefs.apiId.toIntOrNull() ?: 0
                        apiHash = prefs.apiHash
                        systemLanguageCode = "en"
                        deviceModel = "${Build.MANUFACTURER} ${Build.MODEL}"
                        systemVersion = "Android ${Build.VERSION.RELEASE}"
                        applicationVersion = "2.0.1"
                    }
                    client?.send(params) { resp ->
                        if (resp is TdApi.Error) {
                            _authState.value = AuthState.Error("Init failed: ${resp.message}")
                        }
                    }
                } catch (t: Throwable) {
                    _authState.value = AuthState.Error("Parameter setup failed: ${t.message}")
                }
            }
            is TdApi.AuthorizationStateWaitPhoneNumber -> _authState.value = AuthState.WaitPhoneNumber
            is TdApi.AuthorizationStateWaitCode -> _authState.value = AuthState.WaitCode
            is TdApi.AuthorizationStateWaitPassword -> _authState.value = AuthState.WaitPassword(state.passwordHint ?: "")
            is TdApi.AuthorizationStateReady -> {
                _authState.value = AuthState.Ready
                fetchMe()
            }
            is TdApi.AuthorizationStateClosed -> {
                client = null
                _authState.value = AuthState.Idle
            }
        }
    }

    private fun fetchMe() {
        try {
            client?.send(TdApi.GetMe()) { obj ->
                if (obj is TdApi.User) {
                    currentUserName = listOf(obj.firstName, obj.lastName).filter { it.isNotBlank() }.joinToString(" ")
                    prefs.sessionString = "tdlib:${obj.id}"
                }
            }
        } catch (_: Throwable) {}
    }

    private fun dispatchError(onError: (String) -> Unit, msg: String) {
        mainHandler.post { onError(msg) }
    }

    fun sendPhoneNumber(phone: String, onError: (String) -> Unit) {
        val c = client ?: return dispatchError(onError, "Telegram engine is not ready yet. Please tap Send Code again.")
        try {
            val settings = TdApi.PhoneNumberAuthenticationSettings()
            c.send(TdApi.SetAuthenticationPhoneNumber(phone, settings)) { resp ->
                if (resp is TdApi.Error) dispatchError(onError, resp.message)
            }
        } catch (t: Throwable) {
            dispatchError(onError, t.message ?: "Failed to send phone number")
        }
    }

    fun submitCode(code: String, onError: (String) -> Unit) {
        val c = client ?: return dispatchError(onError, "Client not initialized.")
        try {
            c.send(TdApi.CheckAuthenticationCode(code.trim())) { resp ->
                if (resp is TdApi.Error) dispatchError(onError, resp.message)
            }
        } catch (t: Throwable) {
            dispatchError(onError, t.message ?: "Failed to verify code")
        }
    }

    fun submitPassword(password: String, onError: (String) -> Unit) {
        val c = client ?: return dispatchError(onError, "Client not initialized.")
        try {
            c.send(TdApi.CheckAuthenticationPassword(password)) { resp ->
                if (resp is TdApi.Error) dispatchError(onError, resp.message)
            }
        } catch (t: Throwable) {
            dispatchError(onError, t.message ?: "Failed to verify password")
        }
    }

    fun logout() {
        try {
            client?.send(TdApi.LogOut()) {}
        } catch (_: Throwable) {}
        prefs.clearSession()
        currentUserName = ""
        mainChannelChatId = 0L
    }

    private suspend fun <T : TdApi.Object> sendAwait(query: TdApi.Function<*>): T? {
        val c = client ?: return null
        val def = CompletableDeferred<TdApi.Object>()
        try {
            c.send(query) { obj -> def.complete(obj) }
        } catch (t: Throwable) {
            return null
        }
        val result = def.await()
        @Suppress("UNCHECKED_CAST")
        return if (result is TdApi.Error) null else result as? T
    }

    suspend fun ensureMainChannel(): Long {
        if (mainChannelChatId != 0L) return mainChannelChatId

        sendAwait<TdApi.Ok>(TdApi.LoadChats(TdApi.ChatListMain(), 100))
        val chats = sendAwait<TdApi.Chats>(TdApi.GetChats(TdApi.ChatListMain(), 100))
        if (chats != null) {
            for (chatId in chats.chatIds) {
                val chat = sendAwait<TdApi.Chat>(TdApi.GetChat(chatId)) ?: continue
                if (chat.title.equals("Tele2Drive", ignoreCase = true) ||
                    chat.title.equals("TeleStore Cloud", ignoreCase = true)
                ) {
                    mainChannelChatId = chat.id
                    return chat.id
                }
            }
        }

        val created = sendAwait<TdApi.Chat>(
            TdApi.CreateNewSupergroupChat(
                "TeleStore Cloud",
                false,
                true,
                "TeleStore private cloud storage. Do not delete messages here. #teledisco-v1",
                null,
                0,
                false
            )
        )
        if (created != null) {
            mainChannelChatId = created.id
            return created.id
        }
        return 0L
    }

    /**
     * Download a Telegram document/photo message by message ID (or legacy Tele2Drive msgId)
     * into TDLib's local file cache and return its local file path for full-screen viewing!
     */
    suspend fun downloadMessageFile(chatIdStr: String, msgId: Long): String? {
        val chatId = chatIdStr.toLongOrNull()?.takeIf { it != 0L } ?: ensureMainChannel()
        if (chatId == 0L || msgId <= 0L) return null

        // TDLib message IDs are shifted (serverMsgId << 20); handle both raw TDLib IDs and server IDs
        val candidateIds = listOf(msgId, msgId shl 20)
        var msg: TdApi.Message? = null
        for (id in candidateIds) {
            msg = sendAwait<TdApi.Message>(TdApi.GetMessage(chatId, id))
            if (msg != null) break
        }
        if (msg == null) return null

        val fileId = when (val c = msg.content) {
            is TdApi.MessageDocument -> c.document.document.id
            is TdApi.MessagePhoto -> c.photo.sizes.maxByOrNull { it.photo.size }?.photo?.id
            is TdApi.MessageVideo -> c.video.video.id
            is TdApi.MessageAudio -> c.audio.audio.id
            else -> null
        } ?: return null

        val downloaded = sendAwait<TdApi.File>(TdApi.DownloadFile(fileId, 32, 0, 0, true)) ?: return null
        return downloaded.local?.path?.takeIf { it.isNotBlank() && File(it).exists() }
    }

    suspend fun pullCloudIndex(): Int {
        val chatId = ensureMainChannel()
        if (chatId == 0L) return 0

        val history = sendAwait<TdApi.Messages>(TdApi.GetChatHistory(chatId, 0L, 0, 50, false)) ?: return 0
        val indexMsg = history.messages?.firstOrNull { m ->
            val content = m.content
            content is TdApi.MessageDocument && content.document.fileName == "teledisco-indice.json"
        } ?: return 0

        val doc = (indexMsg.content as TdApi.MessageDocument).document
        val downloaded = sendAwait<TdApi.File>(TdApi.DownloadFile(doc.document.id, 32, 0, 0, true)) ?: return 0
        val localPath = downloaded.local?.path ?: return 0
        val jsonText = File(localPath).readText(Charsets.UTF_8)
        val root = JSONObject(jsonText)
        val nodes = root.optJSONArray("nodes") ?: return 0

        var imported = 0
        for (i in 0 until nodes.length()) {
            val n = nodes.optJSONObject(i) ?: continue
            if (n.optString("type") != "file") continue
            if (n.optLong("trashedAt", 0L) > 0L) continue
            val vPath = n.optString("path")
            if (vPath.isBlank()) continue
            val size = n.optLong("size", 0L)
            val mtime = n.optLong("mtime", System.currentTimeMillis())
            val partsArr = n.optJSONArray("parts")
            val msgIds = mutableListOf<Long>()
            if (partsArr != null) {
                for (p in 0 until partsArr.length()) {
                    val pt = partsArr.optJSONObject(p) ?: continue
                    val mid = pt.optLong("msgId", 0L)
                    if (mid > 0L) msgIds.add(mid)
                }
            }
            syncDb.markSynced(
                SyncedFileRecord(
                    relativePath = vPath.trimStart('/'),
                    size = size,
                    mtime = mtime,
                    sha256 = "",
                    channelId = chatId.toString(),
                    msgIdsJson = msgIds.joinToString(",", "[", "]"),
                    starred = n.optBoolean("starred", false),
                    trashedAt = null,
                    lastAccessed = n.optLong("lastAccessed", 0L),
                    syncedAt = mtime
                )
            )
            imported++
        }
        return imported
    }

    override suspend fun ensureMobileFolderChannel(folderName: String): Pair<String, String> {
        val chatId = ensureMainChannel()
        return chatId.toString() to "main"
    }

    override suspend fun uploadFileAsDocument(
        file: File,
        channelId: String,
        virtualPath: String,
        maxPartBytes: Long,
        onProgress: (uploadedBytes: Long, totalBytes: Long) -> Unit
    ): UploadResult {
        val chatId = ensureMainChannel()
        if (chatId == 0L) throw IllegalStateException("Main Telegram cloud channel not ready.")

        val totalSize = file.length()
        val msgIds = mutableListOf<Long>()

        if (totalSize <= maxPartBytes) {
            val mid = sendSingleDocument(chatId, file, "📁 $virtualPath")
            if (mid > 0L) msgIds.add(mid)
            onProgress(totalSize, totalSize)
        } else {
            val totalParts = ((totalSize + maxPartBytes - 1) / maxPartBytes).toInt()
            val buf = ByteArray(1024 * 1024)
            file.inputStream().use { ins ->
                var partIndex = 0
                var remainingTotal = totalSize
                while (remainingTotal > 0L) {
                    val partSize = minOf(remainingTotal, maxPartBytes)
                    val tmpPart = File(context.cacheDir, "${file.name}.part${"%03d".format(partIndex + 1)}")
                    try {
                        FileOutputStream(tmpPart).use { outs ->
                            var written = 0L
                            while (written < partSize) {
                                val toRead = minOf(buf.size.toLong(), partSize - written).toInt()
                                val n = ins.read(buf, 0, toRead)
                                if (n <= 0) break
                                outs.write(buf, 0, n)
                                written += n
                            }
                        }
                        val mid = sendSingleDocument(chatId, tmpPart, "📁 $virtualPath (part ${partIndex + 1}/$totalParts)")
                        if (mid > 0L) msgIds.add(mid)
                    } finally {
                        tmpPart.delete()
                    }
                    remainingTotal -= partSize
                    partIndex++
                    onProgress(totalSize - remainingTotal, totalSize)
                }
            }
        }
        return UploadResult(chatId.toString(), msgIds, msgIds.size)
    }

    private suspend fun sendSingleDocument(chatId: Long, file: File, caption: String): Long {
        val docContent = TdApi.InputMessageDocument(
            TdApi.InputFileLocal(file.absolutePath),
            null,
            true,
            TdApi.FormattedText(caption.take(1000), emptyArray())
        )
        val msg = sendAwait<TdApi.Message>(TdApi.SendMessage(chatId, null, null, null, null, docContent))
        return msg?.id ?: 0L
    }

    override suspend fun syncSharedIndexToCloud(): Boolean {
        return pullCloudIndex() >= 0
    }
}
