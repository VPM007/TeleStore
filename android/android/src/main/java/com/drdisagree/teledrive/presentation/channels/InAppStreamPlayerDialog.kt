package com.drdisagree.teledrive.presentation.channels

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.net.Uri
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.annotation.OptIn
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.AspectRatio
import androidx.compose.material.icons.filled.Forward10
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Replay10
import androidx.compose.material.icons.filled.ScreenRotation
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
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
import androidx.media3.ui.AspectRatioFrameLayout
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

/**
 * Progressive TDLib byte source keyed by numeric `tdFileId` so incognito chat & vault videos/audio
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

private fun formatDuration(ms: Long): String {
    val totalSec = (ms.coerceAtLeast(0L)) / 1000L
    val h = totalSec / 3600L
    val m = (totalSec % 3600L) / 60L
    val s = totalSec % 60L
    return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%02d:%02d".format(m, s)
}

/**
 * Fullscreen VLC-style built-in Android video/audio stream player:
 * - Top-left Back arrow + system Back button support
 * - Rotate button (Portrait <-> Landscape, auto-restores on exit)
 * - Aspect Ratio / Screen Fit toggle (Fit / Fill / Stretch)
 * - Edge-to-edge immersive system bars
 * - Auto-hiding overlay controls with -10s / Play-Pause / +10s & Seek slider
 * - Progressive TDLib streaming + automatic 0 KB wipe on Back/exit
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
    val view = LocalView.current
    val activity = remember(context) { context.findActivity() }
    val config = LocalConfiguration.current
    val isLandscape = config.orientation == Configuration.ORIENTATION_LANDSCAPE

    var buffering by remember { mutableStateOf(true) }
    var isPlaying by remember { mutableStateOf(true) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var showControls by remember { mutableStateOf(true) }
    var interactionTick by remember { mutableIntStateOf(0) }
    var currentPosMs by remember { mutableLongStateOf(0L) }
    var durationMs by remember { mutableLongStateOf(0L) }
    var isDraggingSlider by remember { mutableStateOf(false) }

    // 0 = FIT, 1 = ZOOM (Fill / Crop), 2 = FILL (Stretch)
    var resizeModeIdx by remember { mutableIntStateOf(0) }
    val resizeMode = when (resizeModeIdx) {
        1 -> AspectRatioFrameLayout.RESIZE_MODE_ZOOM
        2 -> AspectRatioFrameLayout.RESIZE_MODE_FILL
        else -> AspectRatioFrameLayout.RESIZE_MODE_FIT
    }
    val resizeLabel = when (resizeModeIdx) {
        1 -> "Fill"
        2 -> "Stretch"
        else -> "Fit"
    }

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

    // Save & restore screen orientation + immersive system bars cleanly
    DisposableEffect(activity) {
        val prevOrientation = activity?.requestedOrientation ?: ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        val window = activity?.window
        val insets = if (window != null) WindowCompat.getInsetsController(window, view) else null
        runCatching {
            insets?.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            insets?.hide(WindowInsetsCompat.Type.systemBars())
        }
        onDispose {
            runCatching {
                insets?.show(WindowInsetsCompat.Type.systemBars())
                val currentlyLandscape = activity?.resources?.configuration?.orientation == Configuration.ORIENTATION_LANDSCAPE
                activity?.requestedOrientation = if (prevOrientation == ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED && currentlyLandscape) {
                    ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                } else {
                    prevOrientation
                }
            }
        }
    }

    DisposableEffect(exoPlayer) {
        val listener = object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                buffering = playbackState == Player.STATE_BUFFERING
                if (exoPlayer.duration > 0L) durationMs = exoPlayer.duration
            }
            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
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
                        delay(150.milliseconds)
                        runCatching { telegramClient.deleteLocalCopy(remoteFileId) }
                        delay(150.milliseconds)
                        runCatching { telegramClient.deleteLocalCopy(remoteFileId) }
                    }
                }
            }
        }
    }

    // Poll playback position smoothly
    LaunchedEffect(exoPlayer) {
        while (true) {
            if (!isDraggingSlider) {
                currentPosMs = exoPlayer.currentPosition.coerceAtLeast(0L)
            }
            if (exoPlayer.duration > 0L) {
                durationMs = exoPlayer.duration
            }
            delay(500.milliseconds)
        }
    }

    // Auto-hide controls after 3.5s while playing
    LaunchedEffect(showControls, isPlaying, interactionTick, isDraggingSlider) {
        if (showControls && isPlaying && !isDraggingSlider && errorMsg == null) {
            delay(3500.milliseconds)
            showControls = false
        }
    }

    fun toggleRotate() {
        interactionTick++
        activity?.let { act ->
            act.requestedOrientation = if (isLandscape) {
                ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            } else {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            dismissOnClickOutside = false,
            decorFitsSystemWindows = false
        )
    ) {
        BackHandler(onBack = onDismiss)

        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black)
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = {
                            showControls = !showControls
                            interactionTick++
                        },
                        onDoubleTap = { offset ->
                            val delta = if (offset.x < size.width / 2f) -10_000L else 10_000L
                            val target = (exoPlayer.currentPosition + delta).coerceIn(0L, durationMs.coerceAtLeast(0L))
                            exoPlayer.seekTo(target)
                            currentPosMs = target
                            showControls = true
                            interactionTick++
                        }
                    )
                }
        ) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        layoutParams = FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )
                        useController = false
                        setKeepScreenOn(true)
                        this.resizeMode = resizeMode
                        player = exoPlayer
                    }
                },
                update = {
                    it.player = exoPlayer
                    it.resizeMode = resizeMode
                }
            )

            // VLC-style overlay controls
            AnimatedVisibility(
                visible = showControls || errorMsg != null,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier.fillMaxSize()
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = 0.35f))
                ) {
                    // Top bar: Back arrow (left), title, Fit mode, Rotate
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(Color.Black.copy(alpha = 0.55f))
                            .padding(horizontal = 8.dp, vertical = 10.dp)
                            .align(Alignment.TopCenter),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        IconButton(onClick = onDismiss) {
                            Icon(
                                Icons.AutoMirrored.Filled.ArrowBack,
                                contentDescription = "Back",
                                tint = Color.White
                            )
                        }
                        Spacer(Modifier.width(4.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = title,
                                color = Color.White,
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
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
                        IconButton(onClick = {
                            resizeModeIdx = (resizeModeIdx + 1) % 3
                            interactionTick++
                        }) {
                            Icon(
                                Icons.Filled.AspectRatio,
                                contentDescription = "Aspect ratio ($resizeLabel)",
                                tint = Color.White
                            )
                        }
                        IconButton(onClick = { toggleRotate() }) {
                            Icon(
                                Icons.Filled.ScreenRotation,
                                contentDescription = "Rotate screen",
                                tint = Color.White
                            )
                        }
                    }

                    // Center playback controls: -10s / Play-Pause / +10s
                    if (errorMsg == null) {
                        Row(
                            modifier = Modifier.align(Alignment.Center),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(28.dp)
                        ) {
                            IconButton(
                                onClick = {
                                    val t = (exoPlayer.currentPosition - 10_000L).coerceAtLeast(0L)
                                    exoPlayer.seekTo(t)
                                    currentPosMs = t
                                    interactionTick++
                                },
                                modifier = Modifier
                                    .size(52.dp)
                                    .background(Color.Black.copy(alpha = 0.45f), CircleShape)
                            ) {
                                Icon(Icons.Filled.Replay10, contentDescription = "Back 10s", tint = Color.White, modifier = Modifier.size(30.dp))
                            }
                            IconButton(
                                onClick = {
                                    if (exoPlayer.isPlaying) exoPlayer.pause() else exoPlayer.play()
                                    interactionTick++
                                },
                                modifier = Modifier
                                    .size(68.dp)
                                    .background(Color.Black.copy(alpha = 0.6f), CircleShape)
                            ) {
                                Icon(
                                    if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                    contentDescription = if (isPlaying) "Pause" else "Play",
                                    tint = Color.White,
                                    modifier = Modifier.size(40.dp)
                                )
                            }
                            IconButton(
                                onClick = {
                                    val maxPos = if (durationMs > 0L) durationMs else Long.MAX_VALUE
                                    val t = (exoPlayer.currentPosition + 10_000L).coerceAtMost(maxPos)
                                    exoPlayer.seekTo(t)
                                    currentPosMs = t
                                    interactionTick++
                                },
                                modifier = Modifier
                                    .size(52.dp)
                                    .background(Color.Black.copy(alpha = 0.45f), CircleShape)
                            ) {
                                Icon(Icons.Filled.Forward10, contentDescription = "Forward 10s", tint = Color.White, modifier = Modifier.size(30.dp))
                            }
                        }
                    }

                    // Bottom seek bar + timestamps + fit badge
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(Color.Black.copy(alpha = 0.55f))
                            .padding(horizontal = 16.dp, vertical = 10.dp)
                            .align(Alignment.BottomCenter)
                    ) {
                        val safeDur = durationMs.coerceAtLeast(1L)
                        Slider(
                            value = (currentPosMs.toFloat() / safeDur.toFloat()).coerceIn(0f, 1f),
                            onValueChange = { frac ->
                                isDraggingSlider = true
                                currentPosMs = (frac * safeDur).toLong()
                                interactionTick++
                            },
                            onValueChangeFinished = {
                                exoPlayer.seekTo(currentPosMs)
                                isDraggingSlider = false
                                interactionTick++
                            },
                            colors = SliderDefaults.colors(
                                thumbColor = Color(0xFF2AABEE),
                                activeTrackColor = Color(0xFF2AABEE),
                                inactiveTrackColor = Color.White.copy(alpha = 0.35f)
                            )
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = "${formatDuration(currentPosMs)} / ${formatDuration(durationMs)}",
                                color = Color.White,
                                style = MaterialTheme.typography.labelMedium
                            )
                            Text(
                                text = "$resizeLabel · ${if (isLandscape) "Landscape" else "Portrait"}",
                                color = Color.LightGray,
                                style = MaterialTheme.typography.labelSmall
                            )
                        }
                    }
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
                        .background(Color.Black.copy(alpha = 0.85f))
                        .padding(20.dp)
                ) {
                    Text(text = msg, color = Color(0xFFFFB74D), style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}
