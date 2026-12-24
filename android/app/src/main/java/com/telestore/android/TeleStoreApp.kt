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
        prefs = SecurePrefs(this)
        syncDb = SyncDatabase(this)
        lruCache = SmartLruCache(
            cacheDir = File(cacheDir, "previews"),
            limitBytes = prefs.cacheLimitMB.toLong() * 1024L * 1024L
        )
        tdLib = TdLibClient(this, prefs, syncDb)
        telegramGateway = tdLib

        if (prefs.hasCredentials()) {
            tdLib.startIfNeeded()
        }

        AppCompatDelegate.setDefaultNightMode(
            if (prefs.darkMode) AppCompatDelegate.MODE_NIGHT_YES else AppCompatDelegate.MODE_NIGHT_NO
        )
        createNotificationChannel()
        AutoSyncWorker.schedule(this, prefs)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                SYNC_CHANNEL_ID,
                getString(R.string.sync_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = getString(R.string.sync_channel_desc)
            }
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
    }

    companion object {
        const val SYNC_CHANNEL_ID = "telestore_sync_channel"
    }
}
