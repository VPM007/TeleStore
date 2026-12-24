package com.telestore.android.sync

import android.app.Notification
import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import android.provider.MediaStore
import androidx.core.app.NotificationCompat
import androidx.work.*
import com.telestore.android.TeleStoreApp
import com.telestore.android.data.FolderScanner
import com.telestore.android.data.SecurePrefs
import com.telestore.android.data.SyncDatabase
import com.telestore.android.data.SyncedFileRecord
import java.util.concurrent.TimeUnit

/**
 * Google Photos / Amazon Photos-style instant Auto-Sync Worker!
 *
 *  - Uses Android WorkManager ContentUriTrigger on MediaStore.Images & MediaStore.Video
 *    so the MOMENT a new photo or video arrives on your phone (even if the app is closed),
 *    Android wakes this low-battery worker and uploads ONLY the new item!
 *  - Double duplicate protection:
 *      1) Fast O(1) SQLite check on (relativePath, size, mtime)
 *      2) Content SHA-256 fingerprint check (skips renamed/copied duplicates!)
 *  - Uploads cleanly to the single main private Telegram channel (matching Windows v2.1.0),
 *    preserving exact original folder hierarchy & filenames inside teledisco-indice.json.
 *  - Auto-Sync is OFF by default until the user toggles it ON.
 */
class AutoSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val prefs = SecurePrefs(applicationContext)
        if (!prefs.autoSyncEnabled) return Result.success()
        if (!prefs.hasCredentials() || prefs.sessionString.isEmpty()) return Result.success()

        val db = SyncDatabase(applicationContext)
        val pending = FolderScanner.scanPendingFiles(
            syncAllFolders = prefs.syncAllFolders,
            selectedFolders = prefs.selectedFolders,
            syncDb = db
        )
        if (pending.isEmpty()) {
            // Re-arm instant ContentUriTrigger listener for the next new photo/video!
            scheduleMediaTrigger(applicationContext, prefs)
            return Result.success()
        }

        SyncStatusBus.update(0, pending.size, "Starting backup…")
        setForeground(createForegroundInfo(0, pending.size, "Starting backup…"))

        val gateway = (applicationContext as TeleStoreApp).telegramGateway
        if (gateway == null) {
            scheduleMediaTrigger(applicationContext, prefs)
            return Result.retry()
        }

        val maxPartBytes = if (prefs.premiumAccount) {
            PartLimits.PREMIUM_MAX_PART_BYTES
        } else {
            PartLimits.FREE_MAX_PART_BYTES
        }

        var uploaded = 0
        for ((idx, item) in pending.withIndex()) {
            if (isStopped) break
            try {
                // Content-based duplicate check (prevents re-uploading renamed/copied photos!)
                val hash = SyncDatabase.fastFingerprint(item.file)
                if (hash.isNotEmpty() && db.hasContentHash(hash)) {
                    // Record path so future scans skip in O(1) without hashing again
                    db.markSynced(
                        SyncedFileRecord(
                            relativePath = item.relativePath,
                            size = item.size,
                            mtime = item.mtime,
                            sha256 = hash,
                            channelId = "duplicate-skipped",
                            msgIdsJson = "[]",
                            syncedAt = System.currentTimeMillis()
                        )
                    )
                    continue
                }

                SyncStatusBus.update(idx, pending.size, item.file.name)
                setForeground(createForegroundInfo(idx, pending.size, item.file.name))
                val vPath = DevicePrefix.virtualPathForMobile(item.relativePath)

                // Single main private channel storage (matching TeleStore Windows v2.1.0!)
                val res = gateway.uploadFileAsDocument(
                    file = item.file,
                    channelId = "main",
                    virtualPath = vPath,
                    maxPartBytes = maxPartBytes
                ) { _, _ -> }

                db.markSynced(
                    SyncedFileRecord(
                        relativePath = item.relativePath,
                        size = item.size,
                        mtime = item.mtime,
                        sha256 = hash,
                        channelId = res.channelId,
                        msgIdsJson = res.msgIds.joinToString(",", "[", "]"),
                        syncedAt = System.currentTimeMillis()
                    )
                )
                uploaded++
            } catch (_: Exception) {
                // Continue remaining files; WorkManager retries automatically
            }
        }

        if (uploaded > 0) {
            runCatching { gateway.syncSharedIndexToCloud() }
        }
        SyncStatusBus.finish()
        // Re-arm instant ContentUriTrigger so the very next photo triggers automatically!
        scheduleMediaTrigger(applicationContext, prefs)
        return Result.success()
    }

    private fun createForegroundInfo(done: Int, total: Int, label: String): ForegroundInfo {
        val notification: Notification = NotificationCompat.Builder(
            applicationContext,
            TeleStoreApp.SYNC_CHANNEL_ID
        )
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("TeleStore Auto-Sync ($done/$total)")
            .setContentText(label)
            .setProgress(total, done, total == 0)
            .setOngoing(true)
            .setSilent(true)
            .build()

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(NOTIF_ID, notification)
        }
    }

    companion object {
        private const val PERIODIC_WORK = "telestore_auto_sync_periodic"
        private const val TRIGGER_WORK = "telestore_media_trigger"
        private const val NOTIF_ID = 4812

        private fun buildConstraints(prefs: SecurePrefs): Constraints =
            Constraints.Builder()
                .setRequiredNetworkType(if (prefs.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .setRequiresCharging(prefs.chargingOnly)
                .setRequiresBatteryNotLow(true)
                .build()

        /** Schedules BOTH instant new-photo trigger AND periodic safety scan (30 min). */
        fun schedule(context: Context, prefs: SecurePrefs) {
            val wm = WorkManager.getInstance(context)
            if (!prefs.autoSyncEnabled) {
                wm.cancelUniqueWork(PERIODIC_WORK)
                wm.cancelUniqueWork(TRIGGER_WORK)
                return
            }

            val periodic = PeriodicWorkRequestBuilder<AutoSyncWorker>(30, TimeUnit.MINUTES)
                .setConstraints(buildConstraints(prefs))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 5, TimeUnit.MINUTES)
                .build()

            wm.enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, periodic)
            scheduleMediaTrigger(context, prefs)
        }

        /** Google Photos-style trigger: fires automatically whenever a new photo/video is added! */
        fun scheduleMediaTrigger(context: Context, prefs: SecurePrefs) {
            if (!prefs.autoSyncEnabled) return
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (prefs.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .setRequiresCharging(prefs.chargingOnly)
                .setRequiresBatteryNotLow(true)
                .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
                .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
                .setTriggerContentUpdateDelay(5, TimeUnit.SECONDS)
                .setTriggerContentMaxDelay(30, TimeUnit.SECONDS)
                .build()

            val triggerReq = OneTimeWorkRequestBuilder<AutoSyncWorker>()
                .setConstraints(constraints)
                .build()

            WorkManager.getInstance(context)
                .enqueueUniqueWork(TRIGGER_WORK, ExistingWorkPolicy.REPLACE, triggerReq)
        }

        fun runOnceNow(context: Context) {
            val req = OneTimeWorkRequestBuilder<AutoSyncWorker>()
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .build()
            WorkManager.getInstance(context).enqueue(req)
        }
    }
}
