package com.drdisagree.teledrive.presentation.channels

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
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.drdisagree.teledrive.core.telegram.TelegramChatSummary
import com.drdisagree.teledrive.core.telegram.TelegramClient
import kotlinx.coroutines.launch
import org.koin.compose.koinInject

/**
 * Searchable "Other Chats Media Sync" screen for TeleStore Android.
 * Lists all Telegram chats/channels/groups, floats search matches to the top,
 * and copies media server-side (zero upload bandwidth) into the active TeleStore channel.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OtherChatsScreen(
    activeStorageChatId: Long,
    onBack: () -> Unit
) {
    val telegramClient = koinInject<TelegramClient>()
    val scope = rememberCoroutineScope()

    var query by remember { mutableStateOf("") }
    var chats by remember { mutableStateOf<List<TelegramChatSummary>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var syncingChatId by remember { mutableStateOf<Long?>(null) }
    var statusMessage by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(query) {
        loading = true
        chats = runCatching { telegramClient.listAllUserChats(query) }.getOrDefault(emptyList())
        loading = false
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Sync Other Telegram Chats") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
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
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                placeholder = { Text("Search channel or chat name…") }
            )

            Spacer(Modifier.height(8.dp))

            if (statusMessage != null) {
                Text(
                    text = statusMessage!!,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(bottom = 8.dp)
                )
            }

            if (loading) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(24.dp),
                    horizontalArrangement = Arrangement.Center
                ) {
                    CircularProgressIndicator()
                }
            } else {
                LazyColumn(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxSize()
                ) {
                    items(chats, key = { it.chatId }) { chat ->
                        Card(modifier = Modifier.fillMaxWidth()) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
                                    Text(
                                        text = chat.title,
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        text = chat.kind,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                                Button(
                                    enabled = syncingChatId == null && activeStorageChatId != 0L,
                                    onClick = {
                                        syncingChatId = chat.chatId
                                        statusMessage = "Syncing media from \"${chat.title}\"…"
                                        scope.launch {
                                            val result = runCatching {
                                                telegramClient.syncChatMediaToStorage(
                                                    sourceChatId = chat.chatId,
                                                    targetChatId = activeStorageChatId,
                                                    maxItems = 200
                                                )
                                            }
                                            statusMessage = result.fold(
                                                onSuccess = { count -> "Synced $count media item(s) from \"${chat.title}\" (server-side, zero upload data)." },
                                                onFailure = { err -> "Failed to sync \"${chat.title}\": ${err.message}" }
                                            )
                                            syncingChatId = null
                                        }
                                    }
                                ) {
                                    if (syncingChatId == chat.chatId) {
                                        Icon(Icons.Filled.Sync, contentDescription = null)
                                    } else {
                                        Icon(Icons.Filled.CloudDownload, contentDescription = null)
                                    }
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
