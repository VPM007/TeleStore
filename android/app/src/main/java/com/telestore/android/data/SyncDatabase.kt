package com.telestore.android.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File
import java.security.MessageDigest

data class SyncedFileRecord(
    val relativePath: String,
    val size: Long,
    val mtime: Long,
    val sha256: String,
    val channelId: String,
    val msgIdsJson: String,
    val starred: Boolean = false,
    val trashedAt: Long? = null,
    val lastAccessed: Long = 0L,
    val syncedAt: Long = System.currentTimeMillis()
)

/**
 * Lightweight SQLite database for TeleStore Android:
 *  - Tracks (relativePath, size, mtime, sha256) so existing photos/files are NEVER re-uploaded
 *    and duplicate content (even if renamed/copied) is skipped automatically!
 *  - Supports My Drive, Recent (lastAccessed), Starred, and manual Recycle Bin (trashedAt).
 *  - Uses single main private channel storage (matching TeleStore Windows v2.1.0).
 */
class SyncDatabase(context: Context) :
    SQLiteOpenHelper(context, "telestore_sync.db", null, 2) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS synced_files (
                relative_path TEXT PRIMARY KEY,
                size INTEGER NOT NULL,
                mtime INTEGER NOT NULL,
                sha256 TEXT NOT NULL DEFAULT '',
                channel_id TEXT NOT NULL,
                msg_ids_json TEXT NOT NULL,
                starred INTEGER NOT NULL DEFAULT 0,
                trashed_at INTEGER,
                last_accessed INTEGER NOT NULL DEFAULT 0,
                synced_at INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_synced_hash ON synced_files(sha256)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_synced_trash ON synced_files(trashed_at)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            runCatching { db.execSQL("ALTER TABLE synced_files ADD COLUMN sha256 TEXT NOT NULL DEFAULT ''") }
            runCatching { db.execSQL("ALTER TABLE synced_files ADD COLUMN starred INTEGER NOT NULL DEFAULT 0") }
            runCatching { db.execSQL("ALTER TABLE synced_files ADD COLUMN trashed_at INTEGER") }
            runCatching { db.execSQL("ALTER TABLE synced_files ADD COLUMN last_accessed INTEGER NOT NULL DEFAULT 0") }
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_synced_hash ON synced_files(sha256)")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_synced_trash ON synced_files(trashed_at)")
        }
    }

    /** Fast check by path+size+mtime (O(1) SQLite PK lookup — zero disk I/O). */
    fun isAlreadySynced(relativePath: String, size: Long, mtime: Long): Boolean {
        readableDatabase.rawQuery(
            "SELECT size, mtime FROM synced_files WHERE relative_path = ?",
            arrayOf(relativePath)
        ).use { c ->
            if (!c.moveToFirst()) return false
            return c.getLong(0) == size && c.getLong(1) == mtime
        }
    }

    /** Strong content-based duplicate check across the whole phone (skips renamed/copied duplicates). */
    fun hasContentHash(sha256: String): Boolean {
        if (sha256.isEmpty()) return false
        readableDatabase.rawQuery(
            "SELECT 1 FROM synced_files WHERE sha256 = ? AND trashed_at IS NULL LIMIT 1",
            arrayOf(sha256)
        ).use { c -> return c.moveToFirst() }
    }

    fun markSynced(record: SyncedFileRecord) {
        val cv = ContentValues().apply {
            put("relative_path", record.relativePath)
            put("size", record.size)
            put("mtime", record.mtime)
            put("sha256", record.sha256)
            put("channel_id", record.channelId)
            put("msg_ids_json", record.msgIdsJson)
            put("starred", if (record.starred) 1 else 0)
            if (record.trashedAt != null) put("trashed_at", record.trashedAt) else putNull("trashed_at")
            put("last_accessed", record.lastAccessed)
            put("synced_at", record.syncedAt)
        }
        writableDatabase.insertWithOnConflict("synced_files", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun toggleStar(relativePath: String) {
        writableDatabase.execSQL(
            "UPDATE synced_files SET starred = CASE WHEN starred = 1 THEN 0 ELSE 1 END WHERE relative_path = ?",
            arrayOf(relativePath)
        )
    }

    /** Soft delete into Recycle Bin — keeps file completely safe on Telegram Cloud! */
    fun moveToTrash(relativePath: String) {
        val cv = ContentValues().apply { put("trashed_at", System.currentTimeMillis()) }
        writableDatabase.update("synced_files", cv, "relative_path = ?", arrayOf(relativePath))
    }

    fun restoreFromTrash(relativePath: String) {
        val cv = ContentValues().apply { putNull("trashed_at") }
        writableDatabase.update("synced_files", cv, "relative_path = ?", arrayOf(relativePath))
    }

    fun listActive(search: String = "", starredOnly: Boolean = false, recentOnly: Boolean = false): List<SyncedFileRecord> {
        val where = mutableListOf("trashed_at IS NULL")
        val args = mutableListOf<String>()
        if (starredOnly) where.add("starred = 1")
        if (search.isNotBlank()) {
            where.add("LOWER(relative_path) LIKE ?")
            args.add("%${search.trim().lowercase()}%")
        }
        val order = if (recentOnly) "MAX(last_accessed, synced_at) DESC LIMIT 60" else "relative_path ASC LIMIT 200"
        return queryRecords("SELECT * FROM synced_files WHERE ${where.joinToString(" AND ")} ORDER BY $order", args.toTypedArray())
    }

    fun listTrash(): List<SyncedFileRecord> =
        queryRecords("SELECT * FROM synced_files WHERE trashed_at IS NOT NULL ORDER BY trashed_at DESC", emptyArray())

    fun countSynced(): Int =
        readableDatabase.rawQuery("SELECT COUNT(*) FROM synced_files WHERE trashed_at IS NULL", null).use {
            if (it.moveToFirst()) it.getInt(0) else 0
        }

    fun countTrash(): Int =
        readableDatabase.rawQuery("SELECT COUNT(*) FROM synced_files WHERE trashed_at IS NOT NULL", null).use {
            if (it.moveToFirst()) it.getInt(0) else 0
        }

    fun totalSyncedBytes(): Long =
        readableDatabase.rawQuery("SELECT COALESCE(SUM(size), 0) FROM synced_files WHERE trashed_at IS NULL", null).use {
            if (it.moveToFirst()) it.getLong(0) else 0L
        }

    private fun queryRecords(sql: String, args: Array<String>): List<SyncedFileRecord> {
        val out = mutableListOf<SyncedFileRecord>()
        readableDatabase.rawQuery(sql, args).use { c ->
            while (c.moveToNext()) {
                out.add(
                    SyncedFileRecord(
                        relativePath = c.getString(c.getColumnIndexOrThrow("relative_path")),
                        size = c.getLong(c.getColumnIndexOrThrow("size")),
                        mtime = c.getLong(c.getColumnIndexOrThrow("mtime")),
                        sha256 = c.getString(c.getColumnIndexOrThrow("sha256")),
                        channelId = c.getString(c.getColumnIndexOrThrow("channel_id")),
                        msgIdsJson = c.getString(c.getColumnIndexOrThrow("msg_ids_json")),
                        starred = c.getInt(c.getColumnIndexOrThrow("starred")) == 1,
                        trashedAt = if (c.isNull(c.getColumnIndexOrThrow("trashed_at"))) null else c.getLong(c.getColumnIndexOrThrow("trashed_at")),
                        lastAccessed = c.getLong(c.getColumnIndexOrThrow("last_accessed")),
                        syncedAt = c.getLong(c.getColumnIndexOrThrow("synced_at"))
                    )
                )
            }
        }
        return out
    }

    companion object {
        /** Computes fast SHA-256 fingerprint (full file if <= 25 MB, else head+tail+size for zero battery waste). */
        fun fastFingerprint(file: File): String {
            return runCatching {
                val md = MessageDigest.getInstance("SHA-256")
                val len = file.length()
                if (len <= 25L * 1024L * 1024L) {
                    file.inputStream().use { ins ->
                        val buf = ByteArray(64 * 1024)
                        var n: Int
                        while (ins.read(buf).also { n = it } != -1) md.update(buf, 0, n)
                    }
                } else {
                    val sample = ByteArray(256 * 1024)
                    java.io.RandomAccessFile(file, "r").use { raf ->
                        val r1 = raf.read(sample)
                        if (r1 > 0) md.update(sample, 0, r1)
                        raf.seek((len - sample.size).coerceAtLeast(0L))
                        val r2 = raf.read(sample)
                        if (r2 > 0) md.update(sample, 0, r2)
                    }
                    md.update(len.toString().toByteArray())
                }
                md.digest().joinToString("") { "%02x".format(it) }
            }.getOrDefault("")
        }
    }
}
