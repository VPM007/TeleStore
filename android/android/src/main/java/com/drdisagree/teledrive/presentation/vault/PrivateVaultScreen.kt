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
import com.drdisagree.teledrive.data.local.dao.FileDao
import com.drdisagree.teledrive.data.local.entity.FileEntity
import com.drdisagree.teledrive.presentation.channels.InAppStreamPlayerDialog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.koin.compose.koinInject

/**
 * Password-locked Protected Folder viewer on Android.
 * Uses the EXACT same PBKDF2-HMAC-SHA256 (100,000 iter) password synced from Windows
 * `teledisco-indice.json` (`meta.privateVault`). Always locked on entry and exit;
 * displays 0 files / 0 B until unlocked.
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

    var activePlayerFile by remember { mutableStateOf<FileEntity?>(null) }
    var previewBitmap by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
    var previewTitle by remember { mutableStateOf("") }
    var loadingId by remember { mutableStateOf<String?>(null) }

    val vaultFiles by fileDao.observePrivateVaultFiles(activeStorageChatId.takeIf { it != 0L })
        .collectAsState(initial = emptyList())

    // Always lock on entry AND immediately lock on exit!
    DisposableEffect(Unit) {
        PrivateVaultVerifier.lock()
        onDispose {
            PrivateVaultVerifier.lock()
            unlocked = false
            previewBitmap = null
            activePlayerFile = null
        }
    }

    suspend fun refreshPasswordHashFromCloud() {
        checkingSync = true
        if (activeStorageChatId != 0L) {
            runCatching {
                val snap = telegramClient.readWindowsIndexSnapshot(activeStorageChatId)
                if (snap?.privateVault != null) {
                    PrivateVaultVerifier.activeMeta = snap.privateVault
                }
            }
        }
        hasSyncedPassword = PrivateVaultVerifier.hasPassword()
        checkingSync = false
    }

    LaunchedEffect(activeStorageChatId) {
        refreshPasswordHashFromCloud()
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
                    Column {
                        Text("Protected Folder", maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            text = if (unlocked) "${vaultFiles.size} file(s)" else "Locked · 0 files · 0 B",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = {
                        PrivateVaultVerifier.lock()
                        unlocked = false
                        onBack()
                    }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
                actions = {
                    if (unlocked) {
                        IconButton(onClick = {
                            PrivateVaultVerifier.lock()
                            unlocked = false
                            password = ""
                        }) {
                            Icon(Icons.Filled.Lock, contentDescription = "Lock")
                        }
                    } else {
                        IconButton(onClick = { scope.launch { refreshPasswordHashFromCloud() } }) {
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
                    OutlinedButton(onClick = { scope.launch { refreshPasswordHashFromCloud() } }) {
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
                if (vaultFiles.isEmpty()) {
                    Text(
                        text = "Protected Folder is empty.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 24.dp)
                    )
                } else {
                    LazyColumn(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxSize()
                    ) {
                        items(vaultFiles, key = { it.id }) { file ->
                            val isVideoOrAudio = file.mimeType.startsWith("video/") ||
                                file.mimeType.startsWith("audio/") ||
                                Regex("\\.(mp4|webm|mov|mkv|avi|m4v|ts|mp3|m4a|flac|wav|ogg|opus)$", RegexOption.IGNORE_CASE).containsMatchIn(file.name)
                            val isImage = file.mimeType.startsWith("image/") ||
                                Regex("\\.(jpe?g|png|gif|webp|bmp|avif)$", RegexOption.IGNORE_CASE).containsMatchIn(file.name)
                            val isBusy = loadingId == file.id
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
                                            text = file.name,
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Text(
                                            text = formatBytes(file.sizeBytes),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant
                                        )
                                    }
                                    val rfId = file.remoteFileId
                                    if (!rfId.isNullOrBlank() && (isVideoOrAudio || isImage)) {
                                        Button(
                                            enabled = loadingId == null,
                                            onClick = {
                                                if (isVideoOrAudio) {
                                                    activePlayerFile = file
                                                } else {
                                                    loadingId = file.id
                                                    scope.launch {
                                                        try {
                                                            val event = runCatching {
                                                                telegramClient.downloadDocument(rfId)
                                                                    .firstOrNull { it is TelegramDownloadEvent.Completed }
                                                            }.getOrNull()
                                                            val localPath = (event as? TelegramDownloadEvent.Completed)?.localPath
                                                            if (localPath != null) {
                                                                val bmp = withContext(Dispatchers.IO) { BitmapFactory.decodeFile(localPath) }
                                                                // Wipe temp copy immediately after loading into RAM (0 KB left on disk!)
                                                                if (!file.isAvailableOffline) {
                                                                    withContext(Dispatchers.IO) {
                                                                        runCatching { telegramClient.deleteLocalCopy(rfId) }
                                                                    }
                                                                }
                                                                if (bmp != null) {
                                                                    previewTitle = file.name
                                                                    previewBitmap = bmp
                                                                }
                                                            }
                                                        } finally {
                                                            loadingId = null
                                                        }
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
