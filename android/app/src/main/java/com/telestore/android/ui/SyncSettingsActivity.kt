package com.telestore.android.ui

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import com.telestore.android.TeleStoreApp
import com.telestore.android.data.FolderScanner
import com.telestore.android.sync.AutoSyncWorker
import com.telestore.android.sync.DevicePrefix

/**
 * Auto-Sync & Folder Selection screen:
 *  - Auto-Sync is OFF by default.
 *  - Toggle "Sync All Folders" or pick exact folders (each gets "Mobile - <Folder>").
 *  - Configure Wi-Fi only, Charging only, and Smart LRU cache limit (MB).
 *  - Requests All Files Access so PDFs, Excel, ZIPs, Audio, Photos & Videos all sync cleanly.
 */
class SyncSettingsActivity : AppCompatActivity() {

    private lateinit var app: TeleStoreApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as TeleStoreApp

        val scroll = ScrollView(this)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 48, 48, 64)
        }

        val heading = TextView(this).apply {
            text = "Sync & Storage Settings"
            textSize = 22f
            setPadding(0, 0, 0, 24)
        }
        root.addView(heading)

        val btnAllFiles = Button(this).apply {
            text = "Grant All Files Access (for PDF / ZIP / Docs)"
            setOnClickListener {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
                    val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                        data = Uri.parse("package:$packageName")
                    }
                    startActivity(intent)
                } else {
                    Toast.makeText(this@SyncSettingsActivity, "All files access already granted!", Toast.LENGTH_SHORT).show()
                }
            }
        }
        root.addView(btnAllFiles)

        val switchAuto = Switch(this).apply {
            text = "Enable Background Auto-Sync (low battery)"
            isChecked = app.prefs.autoSyncEnabled
            setPadding(0, 24, 0, 12)
        }
        root.addView(switchAuto)

        val switchWifi = Switch(this).apply {
            text = "Wi-Fi only"
            isChecked = app.prefs.wifiOnly
            setPadding(0, 8, 0, 8)
        }
        root.addView(switchWifi)

        val switchCharging = Switch(this).apply {
            text = "Only while charging"
            isChecked = app.prefs.chargingOnly
            setPadding(0, 8, 0, 16)
        }
        root.addView(switchCharging)

        val switchAll = Switch(this).apply {
            text = "Sync ALL folders automatically"
            isChecked = app.prefs.syncAllFolders
            setPadding(0, 12, 0, 12)
        }
        root.addView(switchAll)

        val folderLabel = TextView(this).apply {
            text = "Or select folders (each creates its own private channel):"
            textSize = 14f
            setPadding(0, 12, 0, 8)
        }
        root.addView(folderLabel)

        val folderChecks = mutableListOf<CheckBox>()
        val saved = app.prefs.selectedFolders
        for (folder in FolderScanner.listTopLevelFolders()) {
            val cb = CheckBox(this).apply {
                text = "$folder  →  \"${DevicePrefix.channelTitleForMobileFolder(folder)}\""
                tag = folder
                isChecked = saved.contains(folder)
            }
            folderChecks.add(cb)
            root.addView(cb)
        }

        val cacheLabel = TextView(this).apply {
            text = "Smart LRU Cache Limit (MB) — default 1024 (1 GB):"
            setPadding(0, 24, 0, 4)
        }
        root.addView(cacheLabel)

        val cacheInput = EditText(this).apply {
            setText(app.prefs.cacheLimitMB.toString())
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
        }
        root.addView(cacheInput)

        val btnSave = Button(this).apply {
            text = "Save Settings"
            setOnClickListener {
                app.prefs.autoSyncEnabled = switchAuto.isChecked
                app.prefs.wifiOnly = switchWifi.isChecked
                app.prefs.chargingOnly = switchCharging.isChecked
                app.prefs.syncAllFolders = switchAll.isChecked
                app.prefs.selectedFolders = folderChecks.filter { it.isChecked }.map { it.tag as String }.toSet()
                app.prefs.cacheLimitMB = cacheInput.text.toString().toIntOrNull() ?: 1024
                app.lruCache.limitBytes = app.prefs.cacheLimitMB.toLong() * 1024L * 1024L
                AutoSyncWorker.schedule(this@SyncSettingsActivity, app.prefs)
                Toast.makeText(this@SyncSettingsActivity, "Saved!", Toast.LENGTH_SHORT).show()
                finish()
            }
        }
        root.addView(btnSave)

        val btnSyncNow = Button(this).apply {
            text = "Run Sync Once Now"
            setOnClickListener {
                if (!app.prefs.autoSyncEnabled) {
                    Toast.makeText(this@SyncSettingsActivity, "Turn on Auto-Sync and save first.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                AutoSyncWorker.runOnceNow(this@SyncSettingsActivity)
                Toast.makeText(this@SyncSettingsActivity, "Background sync started!", Toast.LENGTH_SHORT).show()
            }
        }
        root.addView(btnSyncNow)

        scroll.addView(root)
        setContentView(scroll)
    }
}
