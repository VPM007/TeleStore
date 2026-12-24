package com.telestore.android

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import androidx.appcompat.app.AppCompatDelegate
import com.telestore.android.data.SecurePrefs
import com.telestore.android.data.SmartLruCache
import com.telestore.android.data.SyncDatabase
import com.telestore.android.sync.AutoSyncWorker
import com.telestore.android.sync.TdLibClient
import com.telestore.android.sync.TelegramGateway
import java.io.File

/**
 * Crash-safe Application class:
 *  - Never starts native TDLib blindly inside onCreate() (prevents boot crash loops!).
 *  - Records uncaught exceptions to filesDir/last_crash.txt for instant diagnosis.
 *  - Recovers cleanly if Keystore/SharedPreferences or WorkManager throws on OEM ROMs.
 */
class TeleStoreApp : Application() {

    lateinit var prefs: SecurePrefs
        private set
    lateinit var syncDb: SyncDatabase
        private set
    lateinit var lruCache: SmartLruCache
        private set
    lateinit var tdLib: TdLibClient
        private set

    var telegramGateway: TelegramGateway? = null

    override fun onCreate() {
        super.onCreate()
        installCrashRecorder()

        prefs = SecurePrefs(this)
        syncDb = SyncDatabase(this)
        lruCache = SmartLruCache(
            cacheDir = File(cacheDir, "previews"),
            limitBytes = prefs.cacheLimitMB.toLong() * 1024L * 1024L
        )
        tdLib = TdLibClient(this, prefs, syncDb)
        telegramGateway = tdLib

        // Apply theme safely
        try {
            AppCompatDelegate.setDefaultNightMode(
                if (prefs.darkMode) AppCompatDelegate.MODE_NIGHT_YES else AppCompatDelegate.MODE_NIGHT_NO
            )
        } catch (_: Throwable) {}

        createNotificationChannel()

        // Only schedule WorkManager safely if Auto-Sync was explicitly turned ON
        try {
            AutoSyncWorker.schedule(this, prefs)
        } catch (_: Throwable) {}
    }

    private fun installCrashRecorder() {
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            try {
                File(filesDir, "last_crash.txt").writeText(throwable.stackTraceToString())
            } catch (_: Throwable) {}
            prev?.uncaughtException(thread, throwable)
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val ch = NotificationChannel(
                    SYNC_CHANNEL_ID,
                    getString(R.string.sync_channel_name),
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = getString(R.string.sync_channel_desc)
                }
                getSystemService(NotificationManager::class.java)?.createNotificationChannel(ch)
            } catch (_: Throwable) {}
        }
    }

    companion object {
        const val SYNC_CHANNEL_ID = "telestore_sync_channel"
    }
}
