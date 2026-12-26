package com.drdisagree.teledrive.presentation.vault

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.drdisagree.teledrive.core.telegram.PrivateVaultVerifier
import com.drdisagree.teledrive.core.telegram.TelegramClient
import com.drdisagree.teledrive.core.telegram.TelegramDownloadEvent
import com.drdisagree.teledrive.core.telegram.TelegramStreamItem
import com.drdisagree.teledrive.core.telegram.WindowsIndexEntry
import com.drdisagree.teledrive.data.local.dao.FileDao
import com.drdisagree.teledrive.data.local.entity.FileEntity
import com.drdisagree.teledrive.presentation.channels.InAppStreamPlayerDialog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.koin.compose.koinInject

private data class VaultDisplayItem(
    val key: String,
    val name: String,
    val relPath: String,
    val sizeBytes: Long,
    val mimeType: String,
    val localEntity: FileEntity? = null,
    val winEntry: WindowsIndexEntry? = null
)

/**
 * Password-locked Protected Folder viewer on Android.
 * - Uses the EXACT same PBKDF2-HMAC-SHA256 (100,000 iter) password synced from Windows.
 * - Reads Windows' `teledisco-indice.json` `vaultFiles` directly so EVERY file inside Windows
 *   `/Private Vault` (including subfolders & synced external chats!) appears immediately after unlock.
 * - Always locked on entry and exit; displays `0 files · 0 B` until unlocked.
 * - Opens photos/videos/audio directly inside TeleStore (VLC-style player, 0 KB kept on close).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PrivateVaultScreen(
    activeStorageChatId: Long,
    onBack: () -> Unit
) {
    val telegramClient = koinInject<TelegramClient>()
    val fileDao = koinInject<FileDao>()
    val scope = rememberCoroutineScope()

    var unlocked by remember { mutableStateOf(false) }
    var checkingSync by remember { mutableStateOf(true) }
    var hasSyncedPassword by remember { mutableStateOf(PrivateVaultVerifier.hasPassword()) }
    var password by remember { mutableStateOf("") }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var statusMsg by remember { mutableStateOf<String?>(null) }
    var searchQuery by remember { mutableStateOf("") }

    var winVaultEntries by remember { mutableStateOf<List<WindowsIndexEntry>>(emptyList()) }
    var activeStreamItem by remember { mutableStateOf<TelegramStreamItem?>(null) }
    var activePlayerFile by remember { mutableStateOf<FileEntity?>(null) }
    var previewBitmap by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
    var previewTitle by remember { mutableStateOf("") }
    var loadingKey by remember { mutableStateOf<String?>(null) }

    val roomVaultFiles by fileDao.observePrivateVaultFiles(activeStorageChatId.takeIf { it != 0L })
        .collectAsState(initial = emptyList())

    // Always lock on entry AND immediately lock + wipe list on exit!
    DisposableEffect(Unit) {
        PrivateVaultVerifier.lock()
        onDispose {
            PrivateVaultVerifier.lock()
            unlocked = false
            winVaultEntries = emptyList()
            previewBitmap = null
            activePlayerFile = null
            activeStreamItem = null
        }
    }

    suspend fun refreshFromCloud() {
        checkingSync = true
        statusMsg = null
        if (activeStorageChatId != 0L) {
            val snap = runCatching {
                telegramClient.readWindowsIndexSnapshot(activeStorageChatId)
            }.getOrNull()
            if (snap != null) {
                if (snap.privateVault != null) {
                    PrivateVaultVerifier.activeMeta = snap.privateVault
                }
                winVaultEntries = snap.vaultFiles
            } else {
                statusMsg = "Could not download Windows index — check internet and tap Refresh."
            }
        }
        hasSyncedPassword = PrivateVaultVerifier.hasPassword()
        checkingSync = false
    }

    LaunchedEffect(activeStorageChatId) {
        refreshFromCloud()
    }

    // Merge Windows index vault entries + any Room-DB vault entries not yet listed
    val mergedItems = remember(winVaultEntries, roomVaultFiles, searchQuery) {
        val out = mutableListOf<VaultDisplayItem>()
        val seenKeys = HashSet<String>()
        val roomByMsgId = HashMap<Long, FileEntity>()
        val roomByNameSize = HashMap<String, FileEntity>()
        for (f in roomVaultFiles) {
            f.messageId?.let {
                roomByMsgId[it] = f
                roomByMsgId[it shr 20] = f
            }
            roomByNameSize["${f.name.lowercase()}:${f.sizeBytes}"] = f
        }
        for (entry in winVaultEntries) {
            val matched = entry.parts.firstNotNullOfOrNull { p ->
                if (p.isExternalChat) null else roomByMsgId[p.msgId]
            } ?: roomByNameSize["${entry.name.lowercase()}:${entry.size}"]
            val rel = entry.path.removePrefix("/").removePrefix("Private Vault").removePrefix("/")
                .ifBlank { entry.name }
            out.add(
                VaultDisplayItem(
                    key = "win:${entry.path}",
                    name = entry.name,
                    relPath = rel,
                    sizeBytes = entry.size,
                    mimeType = entry.mime,
                    localEntity = matched,
                    winEntry = entry
                )
            )
            matched?.let { seenKeys.add(it.id) }
        }
        for (f in roomVaultFiles) {
            if (f.id in seenKeys) continue
            out.add(
                VaultDisplayItem(
                    key = "room:${f.id}",
                    name = f.name,
                    relPath = f.name,
                    sizeBytes = f.sizeBytes,
                    mimeType = f.mimeType,
                    localEntity = f,
                    winEntry = null
                )
            )
        }
        val q = searchQuery.trim().lowercase()
        if (q.isEmpty()) out else out.filter {
            it.name.lowercase().contains(q) || it.relPath.lowercase().contains(q)
        }
    }

    val totalBytes = remember(mergedItems) { mergedItems.sumOf { it.sizeBytes } }

    fun formatBytes(bytes: Long): String {
        if (bytes < 1024L) return "$bytes B"
        val kb = bytes / 1024.0
        if (kb < 1024.0) return "%.1f KB".format(kb)
        val mb = kb / 1024.0
        if (mb < 1024.0) return "%.1f MB".format(mb)
        return "%.2f GB".format(mb / 1024.0)
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("Protected Folder", maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            text = if (unlocked) "${mergedItems.size} file(s) · ${formatBytes(totalBytes)}" else "Locked · 0 files · 0 B",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = {
                        PrivateVaultVerifier.lock()
                        unlocked = false
                        winVaultEntries = emptyList()
                        onBack()
                    }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
                actions = {
                    if (unlocked) {
                        IconButton(onClick = { scope.launch { refreshFromCloud() } }) {
                            Icon(Icons.Filled.Refresh, contentDescription = "Refresh vault")
                        }
                        IconButton(onClick = {
                            PrivateVaultVerifier.lock()
                            unlocked = false
                            password = ""
                            winVaultEntries = emptyList()
                        }) {
                            Icon(Icons.Filled.Lock, contentDescription = "Lock")
                        }
                    } else {
                        IconButton(onClick = { scope.launch { refreshFromCloud() } }) {
                            Icon(Icons.Filled.Refresh, contentDescription = "Sync password")
                        }
                    }
                }
            )
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(horizontal = 16.dp),
            verticalArrangement = if (!unlocked) Arrangement.Center else Arrangement.Top,
            horizontalAlignment = if (!unlocked) Alignment.CenterHorizontally else Alignment.Start
        ) {
            if (!unlocked) {
                if (checkingSync) {
                    CircularProgressIndicator()
                    Spacer(Modifier.height(12.dp))
                    Text("Checking synced lock from Telegram Cloud…", style = MaterialTheme.typography.bodySmall)
                } else if (!hasSyncedPassword) {
                    Icon(Icons.Filled.Lock, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "No Protected Folder password synced yet",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = "Set your password on Windows TeleStore (Options → Protected Folder) and wait a moment for it to sync. Android uses the exact same password automatically.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(Modifier.height(14.dp))
                    OutlinedButton(onClick = { scope.launch { refreshFromCloud() } }) {
                        Icon(Icons.Filled.Refresh, contentDescription = null)
                        Text("  Sync from Cloud")
                    }
                } else {
                    Icon(Icons.Filled.Lock, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Enter Protected Folder password",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        text = "Uses your exact Windows TeleStore password.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(Modifier.height(14.dp))
                    OutlinedTextField(
                        value = password,
                        onValueChange = {
                            password = it
                            errorMsg = null
                        },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        label = { Text("Password") },
                        modifier = Modifier.fillMaxWidth()
                    )
                    errorMsg?.let {
                        Spacer(Modifier.height(6.dp))
                        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                    Spacer(Modifier.height(14.dp))
                    Button(
                        onClick = {
                            if (password.isBlank()) {
                                errorMsg = "Enter password."
                                return@Button
                            }
                            scope.launch {
                                val ok = withContext(Dispatchers.Default) {
                                    PrivateVaultVerifier.verify(password)
                                }
                                if (ok) {
                                    unlocked = true
                                    password = ""
                                    errorMsg = null
                                    if (winVaultEntries.isEmpty()) refreshFromCloud()
                                } else {
                                    errorMsg = "Incorrect password."
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("Unlock")
                    }
                }
            } else {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                    singleLine = true,
                    leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                    placeholder = { Text("Search inside Protected Folder…") }
                )
                statusMsg?.let {
                    Text(
                        text = it,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(bottom = 6.dp)
                    )
                }
                if (checkingSync && mergedItems.isEmpty()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(24.dp),
                        horizontalArrangement = Arrangement.Center
                    ) { CircularProgressIndicator() }
                } else if (mergedItems.isEmpty()) {
                    Text(
                        text = "Protected Folder is empty. Tap refresh above if you just added files on Windows.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 24.dp)
                    )
                } else {
                    LazyColumn(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxSize()
                    ) {
                        items(mergedItems, key = { it.key }) { item ->
                            val isVideoOrAudio = item.mimeType.startsWith("video/") ||
                                item.mimeType.startsWith("audio/") ||
                                Regex("\\.(mp4|webm|mov|mkv|avi|m4v|ts|mp3|m4a|flac|wav|ogg|opus)$", RegexOption.IGNORE_CASE).containsMatchIn(item.name)
                            val isImage = item.mimeType.startsWith("image/") ||
                                Regex("\\.(jpe?g|png|gif|webp|bmp|avif)$", RegexOption.IGNORE_CASE).containsMatchIn(item.name)
                            val isBusy = loadingKey == item.key
                            Card(modifier = Modifier.fillMaxWidth()) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
                                        Text(
                                            text = item.name,
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        val partsNote = (item.winEntry?.parts?.size ?: 0).let { if (it > 1) " · $it parts" else "" }
                                        Text(
                                            text = "${formatBytes(item.sizeBytes)}$partsNote · ${item.relPath}",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                    if (isVideoOrAudio || isImage) {
                                        Button(
                                            enabled = loadingKey == null,
                                            onClick = {
                                                statusMsg = null
                                                val local = item.localEntity
                                                val rfId = local?.remoteFileId
                                                if (!rfId.isNullOrBlank() && isVideoOrAudio) {
                                                    activePlayerFile = local
                                                    return@Button
                                                }
                                                loadingKey = item.key
                                                scope.launch {
                                                    try {
                                                        if (!rfId.isNullOrBlank() && isImage) {
                                                            val event = runCatching {
                                                                telegramClient.downloadDocument(rfId)
                                                                    .firstOrNull { it is TelegramDownloadEvent.Completed }
                                                            }.getOrNull()
                                                            val localPath = (event as? TelegramDownloadEvent.Completed)?.localPath
                                                            if (localPath != null) {
                                                                val bmp = withContext(Dispatchers.IO) { BitmapFactory.decodeFile(localPath) }
                                                                if (!local.isAvailableOffline) {
                                                                    withContext(Dispatchers.IO) {
                                                                        runCatching { telegramClient.deleteLocalCopy(rfId) }
                                                                    }
                                                                }
                                                                if (bmp != null) {
                                                                    previewTitle = item.name
                                                                    previewBitmap = bmp
                                                                } else {
                                                                    statusMsg = "Could not decode \"${item.name}\"."
                                                                }
                                                            } else {
                                                                statusMsg = "Could not load \"${item.name}\"."
                                                            }
                                                            return@launch
                                                        }
                                                        // Direct Windows index resolution (works for ALL synced/external/main vault items!)
                                                        val part = item.winEntry?.parts?.firstOrNull()
                                                        if (part == null) {
                                                            statusMsg = "No Telegram part found for \"${item.name}\"."
                                                            return@launch
                                                        }
                                                        statusMsg = "Opening \"${item.name}\"…"
                                                        val resolved = telegramClient.resolveStreamItemByServerMessage(
                                                            storageChatId = activeStorageChatId,
                                                            part = part,
                                                            fallbackName = item.name,
                                                            fallbackMime = item.mimeType,
                                                            fallbackSize = item.sizeBytes
                                                        )
                                                        if (resolved == null) {
                                                            statusMsg = "Could not locate \"${item.name}\" on Telegram."
                                                        } else if (isVideoOrAudio) {
                                                            statusMsg = null
                                                            activeStreamItem = resolved
                                                        } else {
                                                            val path = telegramClient.downloadStreamTempFile(resolved.tdFileId)
                                                            if (path != null) {
                                                                val bmp = withContext(Dispatchers.IO) { BitmapFactory.decodeFile(path) }
                                                                withContext(Dispatchers.IO) {
                                                                    runCatching { telegramClient.deleteStreamTempFile(resolved.tdFileId) }
                                                                }
                                                                if (bmp != null) {
                                                                    previewTitle = item.name
                                                                    previewBitmap = bmp
                                                                    statusMsg = null
                                                                } else {
                                                                    statusMsg = "Could not decode image."
                                                                }
                                                            } else {
                                                                statusMsg = "Could not load \"${item.name}\"."
                                                            }
                                                        }
                                                    } catch (e: Throwable) {
                                                        statusMsg = "Failed: ${e.message}"
                                                    } finally {
                                                        loadingKey = null
                                                    }
                                                }
                                            }
                                        ) {
                                            if (isBusy) {
                                                Text("…")
                                            } else {
                                                Icon(
                                                    if (isVideoOrAudio) Icons.Filled.PlayArrow else Icons.Filled.Visibility,
                                                    contentDescription = null
                                                )
                                                Text(" View")
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    activeStreamItem?.let { item ->
        InAppStreamPlayerDialog(
            title = item.name,
            subtitle = "Protected Folder · In-App Stream (0 KB kept)",
            mimeType = item.mimeType,
            telegramClient = telegramClient,
            tdFileId = item.tdFileId,
            sizeBytes = item.sizeBytes,
            wipeOnClose = true,
            onDismiss = { activeStreamItem = null }
        )
    }

    activePlayerFile?.let { f ->
        val rfId = f.remoteFileId
        if (!rfId.isNullOrBlank()) {
            InAppStreamPlayerDialog(
                title = f.name,
                subtitle = "Protected Folder · In-App Stream (0 KB kept)",
                mimeType = f.mimeType,
                telegramClient = telegramClient,
                remoteFileId = rfId,
                sizeBytes = f.sizeBytes,
                wipeOnClose = !f.isAvailableOffline,
                onDismiss = { activePlayerFile = null }
            )
        }
    }

    if (previewBitmap != null) {
        AlertDialog(
            onDismissRequest = { previewBitmap = null },
            title = { Text(previewTitle, maxLines = 1, overflow = TextOverflow.Ellipsis) },
            text = {
                Image(
                    bitmap = previewBitmap!!.asImageBitmap(),
                    contentDescription = previewTitle,
                    modifier = Modifier.fillMaxWidth().height(360.dp),
                    contentScale = ContentScale.Fit
                )
            },
            confirmButton = { TextButton(onClick = { previewBitmap = null }) { Text("Close") } }
        )
    }
}
