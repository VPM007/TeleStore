package com.drdisagree.teledrive.presentation.channels

import android.content.Intent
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.drdisagree.teledrive.core.telegram.TelegramChatSummary
import com.drdisagree.teledrive.core.telegram.TelegramClient
import com.drdisagree.teledrive.core.telegram.TelegramStreamItem
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.koin.compose.koinInject

/**
 * Searchable "Telegram Chats (Incognito Stream or Sync)" screen for TeleStore Android.
 * - "Stream (0 GB)" views photos/videos/audio directly with ZERO footprint in Cloud, Files, or Recent.
 * - "Sync" copies media server-side (zero upload bandwidth) into the active TeleStore cloud channel.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OtherChatsScreen(
    activeStorageChatId: Long,
    onBack: () -> Unit
) {
    val telegramClient = koinInject<TelegramClient>()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val incognitoDir = remember { File(context.cacheDir, "incognito_stream") }

    var query by remember { mutableStateOf("") }
    var chats by remember { mutableStateOf<List<TelegramChatSummary>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var syncingChatId by remember { mutableStateOf<Long?>(null) }
    var syncJob by remember { mutableStateOf<Job?>(null) }
    var statusMessage by remember { mutableStateOf<String?>(null) }

    // Incognito Direct Stream state (never stored in Room DB, Recent, or Cloud!)
    var streamingChat by remember { mutableStateOf<TelegramChatSummary?>(null) }
    var streamItems by remember { mutableStateOf<List<TelegramStreamItem>>(emptyList()) }
    var streamLoading by remember { mutableStateOf(false) }
    var openingItemId by remember { mutableStateOf<Long?>(null) }
    var activeStreamPlayer by remember { mutableStateOf<TelegramStreamItem?>(null) }
    var previewBitmap by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
    var previewTitle by remember { mutableStateOf("") }

    // Track every opened incognito fileId so exiting wipes 100% of temp bytes (0 KB left!)
    val openedTdFileIds = remember { mutableSetOf<Int>() }

    fun wipeIncognitoCache(ids: List<Int>) {
        runCatching { incognitoDir.deleteRecursively() }
        if (ids.isEmpty()) return
        kotlinx.coroutines.CoroutineScope(Dispatchers.IO).launch {
            ids.forEach { id -> runCatching { telegramClient.deleteStreamTempFile(id) } }
        }
    }

    // Clean up temporary incognito stream files when exiting
    DisposableEffect(Unit) {
        onDispose {
            val ids = openedTdFileIds.toList()
            openedTdFileIds.clear()
            wipeIncognitoCache(ids)
        }
    }

    LaunchedEffect(query) {
        if (streamingChat != null) return@LaunchedEffect
        loading = true
        chats = runCatching { telegramClient.listAllUserChats(query) }.getOrDefault(emptyList())
        loading = false
    }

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
                    val sc = streamingChat
                    Text(
                        if (sc != null) "Incognito: ${sc.title}" else "Sync / Stream Telegram Chats",
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                },
                navigationIcon = {
                    IconButton(onClick = {
                        if (streamingChat != null) {
                            streamingChat = null
                            streamItems = emptyList()
                            statusMessage = null
                            activeStreamPlayer = null
                            previewBitmap = null
                            val ids = openedTdFileIds.toList()
                            openedTdFileIds.clear()
                            wipeIncognitoCache(ids)
                        } else {
                            onBack()
                        }
                    }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                }
            )
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(horizontal = 16.dp)
        ) {
            if (statusMessage != null) {
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 8.dp)
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = statusMessage!!,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.weight(1f)
                        )
                        if (syncingChatId != null && syncJob?.isActive == true) {
                            Spacer(Modifier.width(8.dp))
                            OutlinedButton(
                                onClick = {
                                    syncJob?.cancel()
                                    syncJob = null
                                    syncingChatId = null
                                    statusMessage = "Sync cancelled."
                                },
                                colors = ButtonDefaults.outlinedButtonColors(
                                    contentColor = MaterialTheme.colorScheme.error
                                )
                            ) {
                                Icon(Icons.Filled.Close, contentDescription = "Cancel")
                                Text(" Cancel")
                            }
                        }
                    }
                }
            }

            // -------- MODE A: Incognito Direct Stream Viewer (0 GB, zero footprint) --------
            if (streamingChat != null) {
                Text(
                    text = "Incognito preview — nothing is saved to your Cloud Drive, Files, or Recent. Temporary files clear when you go back.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 8.dp)
                )
                if (streamLoading) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(24.dp),
                        horizontalArrangement = Arrangement.Center
                    ) { CircularProgressIndicator() }
                } else if (streamItems.isEmpty()) {
                    Text(
                        text = "No videos, photos, audio, or documents found in this chat.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 24.dp)
                    )
                } else {
                    LazyColumn(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxSize()
                    ) {
                        items(streamItems, key = { it.messageId }) { item ->
                            val isBusy = openingItemId == item.messageId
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
                                            color = MaterialTheme.colorScheme.onSurface,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Text(
                                            text = "${item.kind.replaceFirstChar { it.uppercase() }} · ${formatBytes(item.sizeBytes)}",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant
                                        )
                                    }
                                    Button(
                                        enabled = openingItemId == null,
                                        onClick = {
                                            openedTdFileIds.add(item.tdFileId)
                                            val isMediaStream = item.kind == "video" || item.kind == "audio" ||
                                                item.mimeType.startsWith("video/") || item.mimeType.startsWith("audio/") ||
                                                Regex("\\.(mp4|webm|mov|mkv|avi|m4v|ts|mp3|m4a|flac|wav|ogg|opus)$", RegexOption.IGNORE_CASE).containsMatchIn(item.name)
                                            if (isMediaStream) {
                                                // Stream IMMEDIATELY inside TeleStore via Media3 ExoPlayer (auto-wiped to 0 KB on close!)
                                                activeStreamPlayer = item
                                                statusMessage = null
                                                return@Button
                                            }
                                            openingItemId = item.messageId
                                            statusMessage = "Opening \"${item.name}\" (0 KB kept)…"
                                            scope.launch {
                                                try {
                                                    val path = telegramClient.downloadStreamTempFile(item.tdFileId)
                                                    if (path == null) {
                                                        statusMessage = "Could not load \"${item.name}\"."
                                                    } else if (item.kind == "photo" || item.mimeType.startsWith("image/")) {
                                                        val bmp = withContext(Dispatchers.IO) {
                                                            BitmapFactory.decodeFile(path)
                                                        }
                                                        // Wipe TDLib's temp photo file IMMEDIATELY after decoding into RAM (0 KB on disk!)
                                                        withContext(Dispatchers.IO) {
                                                            runCatching { telegramClient.deleteStreamTempFile(item.tdFileId) }
                                                        }
                                                        if (bmp != null) {
                                                            previewTitle = item.name
                                                            previewBitmap = bmp
                                                            statusMessage = null
                                                        } else {
                                                            statusMessage = "Could not decode image."
                                                        }
                                                    } else {
                                                        val safeFile = withContext(Dispatchers.IO) {
                                                            incognitoDir.mkdirs()
                                                            val dst = File(incognitoDir, item.name.replace(Regex("[\\\\/:*?\"<>|]"), "_"))
                                                            File(path).copyTo(dst, overwrite = true)
                                                            runCatching { telegramClient.deleteStreamTempFile(item.tdFileId) }
                                                            dst
                                                        }
                                                        val uri = FileProvider.getUriForFile(
                                                            context,
                                                            "${context.packageName}.fileprovider",
                                                            safeFile
                                                        )
                                                        val intent = Intent(Intent.ACTION_VIEW).apply {
                                                            setDataAndType(uri, item.mimeType)
                                                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                                        }
                                                        runCatching {
                                                            context.startActivity(Intent.createChooser(intent, "Open document"))
                                                            statusMessage = null
                                                        }.onFailure {
                                                            statusMessage = "No compatible viewer installed for ${item.mimeType}."
                                                        }
                                                    }
                                                } catch (e: Throwable) {
                                                    statusMessage = "Preview failed: ${e.message}"
                                                } finally {
                                                    openingItemId = null
                                                }
                                            }
                                        }
                                    ) {
                                        if (isBusy) {
                                            Text("…")
                                        } else {
                                            Icon(
                                                if (item.kind == "video" || item.kind == "audio") Icons.Filled.PlayArrow else Icons.Filled.Visibility,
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
            } else {
                // -------- MODE B: Searchable Chats List (Stream 0 GB OR Sync to Cloud) --------
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true,
                    leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                    placeholder = { Text("Search channel, group, or Saved Messages…") }
                )

                Spacer(Modifier.height(8.dp))

                if (loading) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(24.dp),
                        horizontalArrangement = Arrangement.Center
                    ) { CircularProgressIndicator() }
                } else if (chats.isEmpty()) {
                    Text(
                        text = if (query.isBlank()) "No Telegram chats found yet. Wait a moment and try again." else "No chats match \"$query\".",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 24.dp)
                    )
                } else {
                    LazyColumn(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxSize()
                    ) {
                        items(chats, key = { it.chatId }) { chat ->
                            val isSyncingThis = syncingChatId == chat.chatId
                            Card(modifier = Modifier.fillMaxWidth()) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(14.dp)
                                ) {
                                    Text(
                                        text = chat.title.ifBlank { "Unnamed ${chat.kind}" },
                                        style = MaterialTheme.typography.titleSmall,
                                        color = MaterialTheme.colorScheme.onSurface,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        text = chat.kind,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Spacer(Modifier.height(10.dp))
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        OutlinedButton(
                                            enabled = syncingChatId == null,
                                            onClick = {
                                                streamingChat = chat
                                                streamLoading = true
                                                streamItems = emptyList()
                                                statusMessage = null
                                                scope.launch {
                                                    streamItems = runCatching {
                                                        telegramClient.listChatMediaForStream(chat.chatId, limit = 80)
                                                    }.getOrDefault(emptyList())
                                                    streamLoading = false
                                                }
                                            }
                                        ) {
                                            Icon(Icons.Filled.Visibility, contentDescription = null)
                                            Text(" Stream (0 GB)")
                                        }
                                        if (isSyncingThis) {
                                            OutlinedButton(
                                                onClick = {
                                                    syncJob?.cancel()
                                                    syncJob = null
                                                    syncingChatId = null
                                                    statusMessage = "Sync cancelled for \"${chat.title}\"."
                                                },
                                                colors = ButtonDefaults.outlinedButtonColors(
                                                    contentColor = MaterialTheme.colorScheme.error
                                                )
                                            ) {
                                                Icon(Icons.Filled.Close, contentDescription = "Cancel")
                                                Text(" Cancel")
                                            }
                                        } else {
                                            Button(
                                                enabled = syncingChatId == null && activeStorageChatId != 0L,
                                                onClick = {
                                                    syncingChatId = chat.chatId
                                                    statusMessage = "Syncing media from \"${chat.title}\"…"
                                                    syncJob = scope.launch {
                                                        try {
                                                            val count = telegramClient.syncChatMediaToStorage(
                                                                sourceChatId = chat.chatId,
                                                                targetChatId = activeStorageChatId,
                                                                maxItems = 200
                                                            )
                                                            statusMessage = "Synced $count media item(s) from \"${chat.title}\" (server-side, zero upload data)."
                                                        } catch (_: CancellationException) {
                                                            statusMessage = "Sync cancelled for \"${chat.title}\"."
                                                        } catch (err: Throwable) {
                                                            statusMessage = "Failed to sync \"${chat.title}\": ${err.message}"
                                                        } finally {
                                                            syncingChatId = null
                                                            syncJob = null
                                                        }
                                                    }
                                                }
                                            ) {
                                                Icon(Icons.Filled.CloudDownload, contentDescription = null)
                                                Text(" Sync")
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

    // Inline in-app progressive video/audio stream player (NO external VLC/Files chooser!)
    activeStreamPlayer?.let { item ->
        InAppStreamPlayerDialog(
            title = item.name,
            subtitle = "In-App Direct Stream · 0 GB stored",
            mimeType = item.mimeType,
            telegramClient = telegramClient,
            tdFileId = item.tdFileId,
            sizeBytes = item.sizeBytes,
            wipeOnClose = true,
            onDismiss = { activeStreamPlayer = null }
        )
    }

    // Inline full-size incognito photo viewer dialog
    previewBitmap?.let { bmp ->
        AlertDialog(
            onDismissRequest = { previewBitmap = null },
            confirmButton = {
                TextButton(onClick = { previewBitmap = null }) { Text("Close") }
            },
            title = { Text(previewTitle, maxLines = 1, overflow = TextOverflow.Ellipsis) },
            text = {
                Image(
                    bitmap = bmp.asImageBitmap(),
                    contentDescription = previewTitle,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxWidth()
                )
            }
        )
    }
}
