package com.telestore.android.sync

import java.io.File

data class UploadResult(
    val channelId: String,
    val msgIds: List<Long>,
    val partsCount: Int
)

/**
 * Clean abstraction for Telegram MTProto / TDLib operations on Android:
 *  - Ensures a dedicated private broadcast channel "Mobile - <Folder>" (1 subscriber: you)
 *  - Splits any file > 1900 MB (free) or > 3900 MB (Premium) automatically
 *  - Preserves exact original filenames and folder paths inside teledisco-indice.json
 *  - Supports Range streaming for instant online previews
 */
interface TelegramGateway {
    suspend fun ensureMobileFolderChannel(folderName: String): Pair<String, String>
    suspend fun uploadFileAsDocument(
        file: File,
        channelId: String,
        virtualPath: String,
        maxPartBytes: Long,
        onProgress: (uploadedBytes: Long, totalBytes: Long) -> Unit
    ): UploadResult
    suspend fun syncSharedIndexToCloud(): Boolean
}

object PartLimits {
    const val FREE_MAX_PART_BYTES: Long = 1900L * 1024L * 1024L    // safely under 2 GB
    const val PREMIUM_MAX_PART_BYTES: Long = 3900L * 1024L * 1024L // safely under 4 GB
}
