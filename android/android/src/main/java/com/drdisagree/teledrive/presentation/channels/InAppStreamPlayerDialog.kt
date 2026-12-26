package com.drdisagree.teledrive.presentation.channels

import android.net.Uri
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import com.drdisagree.teledrive.core.media.BufferedMediaByteSource
import com.drdisagree.teledrive.core.media.MediaByteSource
import com.drdisagree.teledrive.core.media.TelegramDataSource
import com.drdisagree.teledrive.core.telegram.TelegramClient
import com.drdisagree.teledrive.core.telegram.TelegramFileInfo
import java.io.IOException
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Progressive TDLib byte source keyed by numeric `tdFileId` so incognito chat videos/audio
 * start playing inside TeleStore within ~1-2 seconds without waiting for a full download.
 */
private class TdFileIdMediaByteSource(
    private val telegramClient: TelegramClient,
    private val tdFileId: Int,
    private val knownSizeBytes: Long
) : MediaByteSource {
    private var totalSize: Long = if (knownSizeBytes > 0L) knownSizeBytes else -1L
    private var claimed = false

    override suspend fun size(): Long {
        resolve()
        return totalSize
    }

    override suspend fun read(position: Long, count: Int): ByteArray {
        resolve()
        val toRead = minOf(count.toLong(), totalSize - position)
        if (toRead <= 0L) return ByteArray(0)
        readDownloaded(position, toRead)?.let { return it }
        awaitAvailable(position, toRead)
        return telegramClient.readFilePart(tdFileId, position, toRead)
    }

    private suspend fun readDownloaded(position: Long, count: Long): ByteArray? = runCatching {
        telegramClient.readFilePart(tdFileId, position, count).takeIf { it.isNotEmpty() }
    }.getOrNull()

    private fun TelegramFileInfo.hasLocalFile(): Boolean =
        isDownloadingCompleted && localPath?.let { java.io.File(it).isFile } == true

    private suspend fun resolve() {
        if (!claimed) {
            claimed = true
            telegramClient.claimFile(tdFileId)
        }
        if (totalSize < 0L) {
            val info = telegramClient.getFileInfo(tdFileId)
            totalSize = info.sizeBytes
            if (!info.hasLocalFile()) {
                telegramClient.requestFileRange(tdFileId, 0, 0)
            }
        }
    }

    private suspend fun awaitAvailable(readPosition: Long, count: Long) {
        val info = telegramClient.getFileInfo(tdFileId)
        if (covers(info, readPosition, count)) return
        val downloading = info.hasLocalFile() || info.isDownloadingActive
        if (!downloading ||
            readPosition < info.downloadOffset ||
            readPosition > info.downloadOffset + info.downloadedPrefixSize
        ) {
            telegramClient.requestFileRange(tdFileId, readPosition, 0)
        }
        withTimeout(30_000.milliseconds) {
            while (!covers(telegramClient.getFileInfo(tdFileId), readPosition, count)) {
                withTimeoutOrNull(500.milliseconds) {
                    telegramClient.fileUpdates(tdFileId).first { covers(it, readPosition, count) }
                }
            }
        }
    }

    private fun covers(info: TelegramFileInfo, readPosition: Long, count: Long): Boolean {
        if (info.isDownloadingCompleted) return info.hasLocalFile()
        val start = info.downloadOffset
        val end = start + info.downloadedPrefixSize
        return readPosition >= start && readPosition + count <= end
    }

    override fun close() {
        if (claimed) {
            claimed = false
            telegramClient.releaseFile(tdFileId)
            runCatching { runBlocking { telegramClient.cancelFileDownload(tdFileId) } }
        }
    }
}

@OptIn(UnstableApi::class)
private class TdFileIdDataSource(
    telegramClient: TelegramClient,
    tdFileId: Int,
    knownSizeBytes: Long
) : BaseDataSource(true) {
    private val source = BufferedMediaByteSource(TdFileIdMediaByteSource(telegramClient, tdFileId, knownSizeBytes))
    private var uri: Uri? = null
    private var position: Long = 0
    private var bytesRemaining: Long = C.LENGTH_UNSET.toLong()
    private var opened = false

    override fun open(dataSpec: DataSpec): Long {
        transferInitializing(dataSpec)
        uri = dataSpec.uri
        position = dataSpec.position
        val total = try { runBlocking { source.size() } } catch (e: Exception) {
            throw IOException("Stream resolve failed", e)
        }
        bytesRemaining = if (dataSpec.length != C.LENGTH_UNSET.toLong()) dataSpec.length else total - position
        if (bytesRemaining < 0) throw IOException("Position beyond end of stream")
        opened = true
        transferStarted(dataSpec)
        return bytesRemaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (bytesRemaining == 0L) return C.RESULT_END_OF_INPUT
        val toRead = minOf(length.toLong(), bytesRemaining).toInt()
        val data = try { runBlocking { source.read(position, toRead) } } catch (e: Exception) {
            throw IOException("Stream read failed", e)
        }
        if (data.isEmpty()) return C.RESULT_END_OF_INPUT
        System.arraycopy(data, 0, buffer, offset, data.size)
        position += data.size
        bytesRemaining -= data.size
        bytesTransferred(data.size)
        return data.size
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        if (opened) {
            opened = false
            runCatching { source.close() }
            transferEnded()
        }
        uri = null
    }
}

/**
 * Fullscreen in-app progressive video/audio player dialog.
 * Never opens external apps (VLC / Files / choosers).
 */
@OptIn(UnstableApi::class)
@Composable
fun InAppStreamPlayerDialog(
    title: String,
    subtitle: String,
    mimeType: String,
    telegramClient: TelegramClient,
    tdFileId: Int? = null,
    remoteFileId: String? = null,
    sizeBytes: Long = 0L,
    wipeOnClose: Boolean = false,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    var buffering by remember { mutableStateOf(true) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    val exoPlayer = remember(tdFileId, remoteFileId) {
        val factory = DataSource.Factory {
            when {
                tdFileId != null -> TdFileIdDataSource(telegramClient, tdFileId, sizeBytes)
                !remoteFileId.isNullOrBlank() -> TelegramDataSource(telegramClient, remoteFileId)
                else -> throw IOException("No stream source available")
            }
        }
        val mediaItem = MediaItem.Builder()
            .setUri(Uri.parse("telestore://stream/${tdFileId ?: remoteFileId}"))
            .setMimeType(mimeType.ifBlank { "video/mp4" })
            .build()
        val mediaSource = ProgressiveMediaSource.Factory(factory).createMediaSource(mediaItem)
        ExoPlayer.Builder(context).build().apply {
            setMediaSource(mediaSource)
            prepare()
            playWhenReady = true
        }
    }

    DisposableEffect(exoPlayer) {
        val listener = object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                buffering = playbackState == Player.STATE_BUFFERING
            }
            override fun onPlayerError(error: PlaybackException) {
                buffering = false
                errorMsg = "Playback error: ${error.localizedMessage ?: error.errorCodeName}"
            }
        }
        exoPlayer.addListener(listener)
        onDispose {
            exoPlayer.removeListener(listener)
            exoPlayer.release()
            if (wipeOnClose) {
                CoroutineScope(Dispatchers.IO).launch {
                    if (tdFileId != null) {
                        runCatching { telegramClient.deleteStreamTempFile(tdFileId) }
                    } else if (!remoteFileId.isNullOrBlank()) {
                        kotlinx.coroutines.delay(150.milliseconds)
                        runCatching { telegramClient.deleteLocalCopy(remoteFileId) }
                        kotlinx.coroutines.delay(150.milliseconds)
                        runCatching { telegramClient.deleteLocalCopy(remoteFileId) }
                    }
                }
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false)
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black)
        ) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        layoutParams = FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )
                        useController = true
                        player = exoPlayer
                    }
                },
                update = { it.player = exoPlayer }
            )

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color.Black.copy(alpha = 0.55f))
                    .padding(horizontal = 12.dp, vertical = 10.dp)
                    .align(Alignment.TopCenter),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                    Text(
                        text = title,
                        color = Color.White,
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = subtitle,
                        color = Color.LightGray,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1
                    )
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Filled.Close, contentDescription = "Close", tint = Color.White)
                }
            }

            if (buffering && errorMsg == null) {
                CircularProgressIndicator(
                    modifier = Modifier.align(Alignment.Center),
                    color = Color.White
                )
            }

            errorMsg?.let { msg ->
                Box(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .background(Color.Black.copy(alpha = 0.8f))
                        .padding(20.dp)
                ) {
                    Text(text = msg, color = Color(0xFFFFB74D), style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}
