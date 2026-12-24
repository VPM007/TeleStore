package com.telestore.android.ui

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import com.telestore.android.R
import com.telestore.android.TeleStoreApp
import com.telestore.android.data.FolderScanner
import com.telestore.android.sync.AutoSyncWorker

/**
 * Clean, modern Google Photos-style Backup Folders picker.
 */
class SyncSettingsActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_sync_settings)
        val app = application as TeleStoreApp

        val swAuto = findViewById<SwitchCompat>(R.id.swAuto)
        val swWifi = findViewById<SwitchCompat>(R.id.swWifi)
        val swCharging = findViewById<SwitchCompat>(R.id.swCharging)
        val swAll = findViewById<SwitchCompat>(R.id.swAllFolders)
        val container = findViewById<LinearLayout>(R.id.folderCardsContainer)

        swAuto.isChecked = app.prefs.autoSyncEnabled
        swWifi.isChecked = app.prefs.wifiOnly
        swCharging.isChecked = app.prefs.chargingOnly
        swAll.isChecked = app.prefs.syncAllFolders

        findViewById<TextView>(R.id.btnBack).setOnClickListener { finish() }
        findViewById<TextView>(R.id.btnGrantAllFiles).setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                    data = Uri.parse("package:$packageName")
                }
                startActivity(intent)
            } else {
                Toast.makeText(this, "All files access already enabled!", Toast.LENGTH_SHORT).show()
            }
        }

        val saved = app.prefs.selectedFolders
        val switches = mutableListOf<Pair<String, SwitchCompat>>()
        for (folder in FolderScanner.listTopLevelFolders()) {
            val card = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = ContextCompat.getDrawable(this@SyncSettingsActivity, R.drawable.bg_card)
                setPadding(28, 22, 24, 22)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = 16 }
            }

            val badge = TextView(this).apply {
                text = folder.take(2).uppercase()
                textSize = 12f
                gravity = Gravity.CENTER
                setTextColor(ContextCompat.getColor(this@SyncSettingsActivity, R.color.ts_blue))
                background = ContextCompat.getDrawable(this@SyncSettingsActivity, R.drawable.bg_pill_blue)
                layoutParams = LinearLayout.LayoutParams(86, 78)
            }

            val meta = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginStart = 24
                }
            }
            meta.addView(TextView(this).apply {
                text = folder
                textSize = 15f
                paint.isFakeBoldText = true
                setTextColor(ContextCompat.getColor(this@SyncSettingsActivity, R.color.ts_text))
            })
            meta.addView(TextView(this).apply {
                text = "/Mobile/$folder"
                textSize = 12f
                setTextColor(ContextCompat.getColor(this@SyncSettingsActivity, R.color.ts_muted))
            })

            val sw = SwitchCompat(this).apply { isChecked = saved.contains(folder) }
            switches.add(folder to sw)

            card.addView(badge)
            card.addView(meta)
            card.addView(sw)
            card.setOnClickListener { sw.isChecked = !sw.isChecked }
            container.addView(card)
        }

        findViewById<TextView>(R.id.btnSaveFolders).setOnClickListener {
            app.prefs.autoSyncEnabled = swAuto.isChecked
            app.prefs.wifiOnly = swWifi.isChecked
            app.prefs.chargingOnly = swCharging.isChecked
            app.prefs.syncAllFolders = swAll.isChecked
            app.prefs.selectedFolders = switches.filter { it.second.isChecked }.map { it.first }.toSet()
            runCatching { AutoSyncWorker.schedule(this, app.prefs) }
            Toast.makeText(this, "Backup folders saved!", Toast.LENGTH_SHORT).show()
            finish()
        }
    }
}
