package com.telestore.android.data

import android.os.Environment
import java.io.File

data class LocalFileItem(
    val file: File,
    val topFolder: String,
    val relativePath: String,
    val size: Long,
    val mtime: Long
)

/**
 * Scans the Android device's full storage hierarchy while preserving exact
 * folder names and exact original filenames for every file type:
 * Images (JPG/PNG/WEBP/HEIC), Videos (MP4/MKV/MOV), Audio (MP3/M4A/FLAC),
 * Documents (PDF/DOCX/XLSX/PPTX/TXT), Archives (ZIP/RAR/7Z), APKs, etc.
 */
object FolderScanner {

    val DEFAULT_FOLDERS = listOf(
        "DCIM",
        "Pictures",
        "Download",
        "Documents",
        "Music",
        "Movies",
        "Recordings"
    )

    private val SKIP_DIRS = setOf("Android", ".thumbnails", ".trash", ".cache", "cache")

    fun listTopLevelFolders(): List<String> {
        val root = Environment.getExternalStorageDirectory()
        if (!root.exists()) return DEFAULT_FOLDERS
        return root.listFiles()
            ?.filter { it.isDirectory && !it.name.startsWith(".") && it.name !in SKIP_DIRS }
            ?.map { it.name }
            ?.sortedBy { it.lowercase() }
            ?: DEFAULT_FOLDERS
    }

    fun scanPendingFiles(
        syncAllFolders: Boolean,
        selectedFolders: Set<String>,
        syncDb: SyncDatabase
    ): List<LocalFileItem> {
        val root = Environment.getExternalStorageDirectory()
        val foldersToScan = if (syncAllFolders) {
            listTopLevelFolders()
        } else {
            selectedFolders.toList()
        }
        val pending = mutableListOf<LocalFileItem>()

        for (folderName in foldersToScan) {
            val dir = File(root, folderName)
            if (!dir.exists() || !dir.isDirectory) continue
            dir.walkTopDown()
                .onEnter { sub -> !sub.name.startsWith(".") && sub.name !in SKIP_DIRS }
                .filter { it.isFile && !it.name.startsWith(".") && it.length() > 0L }
                .forEach { file ->
                    val rel = file.relativeTo(root).path.replace("\\", "/")
                    if (!syncDb.isAlreadySynced(rel, file.length(), file.lastModified())) {
                        pending.add(
                            LocalFileItem(
                                file = file,
                                topFolder = folderName,
                                relativePath = rel,
                                size = file.length(),
                                mtime = file.lastModified()
                            )
                        )
                    }
                }
        }
        return pending
    }
}
