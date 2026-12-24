package com.telestore.android.ui

import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.LayoutInflater
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.telestore.android.R
import com.telestore.android.TeleStoreApp
import com.telestore.android.sync.AuthState
import com.telestore.android.sync.AutoSyncWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Modern, sleek, lightweight TeleStore Android UI (Material 3 Day/Night).
 * Mirrors TeleStore Windows v2.4.0 with Login card, Google Photos-style Auto-Sync,
 * Global Search, Drive / Recent / Starred / Trash tabs, and Smart LRU Cache.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var app: TeleStoreApp
    private var currentTab = "drive"
    private var searchQuery = ""

    private lateinit var listContainer: LinearLayout
    private lateinit var txtStatFiles: TextView
    private lateinit var txtStatSize: TextView
    private lateinit var txtStatCache: TextView
    private lateinit var txtAccountStatus: TextView
    private lateinit var txtAutoSyncSub: TextView
    private lateinit var txtSectionTitle: TextView
    private lateinit var btnAccount: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as TeleStoreApp

        // Send straight to Login screen if Telegram isn't connected yet
        if (!app.prefs.hasCredentials() && app.tdLib.authState.value !is AuthState.Ready) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }

        setContentView(R.layout.activity_main)

        // Start TDLib lazily & safely after UI is already visible (never crashes Application.onCreate)
        if (app.prefs.hasCredentials()) {
            app.tdLib.startIfNeeded()
        }

        // Automatically pull existing Windows PC cloud files as soon as TDLib connects!
        lifecycleScope.launch {
            app.tdLib.authState.collectLatest { st ->
                if (st is AuthState.Ready) {
                    updateHeader()
                    val imported = withContext(Dispatchers.IO) {
                        runCatching { app.tdLib.pullCloudIndex() }.getOrDefault(0)
                    }
                    if (imported > 0) {
                        Toast.makeText(this@MainActivity, "Synced $imported file(s) from Telegram Cloud!", Toast.LENGTH_SHORT).show()
                    }
                    refreshList()
                } else if (st is AuthState.Error) {
                    txtAccountStatus.text = "Engine error: ${st.message}"
                }
            }
        }

        listContainer = findViewById(R.id.fileListContainer)
        txtStatFiles = findViewById(R.id.txtStatFiles)
        txtStatSize = findViewById(R.id.txtStatSize)
        txtStatCache = findViewById(R.id.txtStatCache)
        txtAccountStatus = findViewById(R.id.txtAccountStatus)
        txtAutoSyncSub = findViewById(R.id.txtAutoSyncSub)
        txtSectionTitle = findViewById(R.id.txtSectionTitle)
        btnAccount = findViewById(R.id.btnAccount)

        val btnTheme = findViewById<TextView>(R.id.btnTheme)
        btnTheme.text = if (app.prefs.darkMode) "Light" else "Dark"
        btnTheme.setOnClickListener {
            app.prefs.darkMode = !app.prefs.darkMode
            AppCompatDelegate.setDefaultNightMode(
                if (app.prefs.darkMode) AppCompatDelegate.MODE_NIGHT_YES
                else AppCompatDelegate.MODE_NIGHT_NO
            )
        }

        btnAccount.setOnClickListener {
            startActivity(Intent(this, LoginActivity::class.java))
        }

        val switchAuto = findViewById<SwitchCompat>(R.id.switchAutoSync)
        switchAuto.isChecked = app.prefs.autoSyncEnabled
        switchAuto.setOnCheckedChangeListener { _, checked ->
            app.prefs.autoSyncEnabled = checked
            AutoSyncWorker.schedule(this, app.prefs)
            updateHeader()
            Toast.makeText(
                this,
                if (checked) "Auto-Sync ON — new photos sync automatically" else "Auto-Sync OFF (manual mode)",
                Toast.LENGTH_SHORT
            ).show()
        }

        findViewById<Button>(R.id.btnFolders).setOnClickListener {
            startActivity(Intent(this, SyncSettingsActivity::class.java))
        }

        findViewById<Button>(R.id.btnSyncNow).setOnClickListener {
            if (app.tdLib.authState.value !is AuthState.Ready) {
                startActivity(Intent(this, LoginActivity::class.java))
                return@setOnClickListener
            }
            lifecycleScope.launch {
                Toast.makeText(this@MainActivity, "Syncing cloud index & checking new photos…", Toast.LENGTH_SHORT).show()
                val imported = withContext(Dispatchers.IO) {
                    runCatching { app.tdLib.pullCloudIndex() }.getOrDefault(0)
                }
                if (app.prefs.autoSyncEnabled) AutoSyncWorker.runOnceNow(this@MainActivity)
                Toast.makeText(this@MainActivity, "Cloud synced ($imported files).", Toast.LENGTH_SHORT).show()
                refreshList()
            }
        }

        findViewById<TextView>(R.id.btnClearCache).setOnClickListener {
            app.lruCache.clearAll()
            Toast.makeText(this, "Local cache cleared (cloud files untouched).", Toast.LENGTH_SHORT).show()
            refreshList()
        }

        findViewById<EditText>(R.id.inputSearch).addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                searchQuery = s?.toString() ?: ""
                refreshList()
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        val tabs = mapOf(
            "drive" to findViewById<TextView>(R.id.tabDrive),
            "recent" to findViewById<TextView>(R.id.tabRecent),
            "starred" to findViewById<TextView>(R.id.tabStarred),
            "trash" to findViewById<TextView>(R.id.tabTrash)
        )
        tabs.forEach { (id, view) ->
            view.setOnClickListener {
                currentTab = id
                tabs.forEach { (otherId, otherView) ->
                    val active = otherId == id
                    otherView.setTextColor(
                        ContextCompat.getColor(this, if (active) R.color.ts_blue else R.color.ts_muted)
                    )
                    otherView.paint.isFakeBoldText = active
                    otherView.invalidate()
                }
                refreshList()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (::listContainer.isInitialized) {
            updateHeader()
            refreshList()
        }
    }

    private fun updateHeader() {
        val ready = app.tdLib.authState.value is AuthState.Ready
        txtAccountStatus.text = when {
            ready -> "Connected · ${app.tdLib.currentUserName.ifBlank { app.prefs.phoneNumber }}"
            app.prefs.hasCredentials() -> "Connecting to Telegram..."
            else -> "Not signed in"
        }
        btnAccount.text = if (ready) "Sign Out" else "Login"
        btnAccount.setOnClickListener {
            if (ready) {
                app.tdLib.logout()
                startActivity(Intent(this, LoginActivity::class.java))
                finish()
            } else {
                startActivity(Intent(this, LoginActivity::class.java))
            }
        }
        txtAutoSyncSub.text = if (app.prefs.autoSyncEnabled) {
            "ON · Duplicate-proof background backup"
        } else {
            "OFF · Duplicate-proof background backup"
        }
    }

    private fun fmtBytes(bytes: Long): String {
        val b = bytes.toDouble()
        return when {
            bytes < 1024 -> "$bytes B"
            bytes < 1024 * 1024 -> "%.1f KB".format(b / 1024)
            bytes < 1024 * 1024 * 1024 -> "%.1f MB".format(b / (1024 * 1024))
            else -> "%.2f GB".format(b / (1024 * 1024 * 1024))
        }
    }

    private fun refreshList() {
        txtStatFiles.text = app.syncDb.countSynced().toString()
        txtStatSize.text = fmtBytes(app.syncDb.totalSyncedBytes())
        txtStatCache.text = fmtBytes(app.lruCache.usedBytes())

        txtSectionTitle.text = when {
            searchQuery.isNotBlank() -> "Search Results"
            currentTab == "recent" -> "Recent"
            currentTab == "starred" -> "Starred"
            currentTab == "trash" -> "Recycle Bin (${app.syncDb.countTrash()})"
            else -> "My Drive"
        }

        val items = when (currentTab) {
            "trash" -> app.syncDb.listTrash()
            "starred" -> app.syncDb.listActive(search = searchQuery, starredOnly = true)
            "recent" -> app.syncDb.listActive(search = searchQuery, recentOnly = true)
            else -> app.syncDb.listActive(search = searchQuery)
        }

        listContainer.removeAllViews()
        if (items.isEmpty()) {
            val empty = TextView(this).apply {
                text = when (currentTab) {
                    "trash" -> "Recycle Bin is empty."
                    "starred" -> "No starred files yet."
                    "recent" -> "No recently synced files yet."
                    else -> "No synced files yet.\nTap \"Choose Folders\" and enable Auto-Sync."
                }
                setTextColor(ContextCompat.getColor(this@MainActivity, R.color.ts_muted))
                textSize = 13.5f
                setPadding(16, 48, 16, 48)
                gravity = android.view.Gravity.CENTER
            }
            listContainer.addView(empty)
            return
        }

        val inflater = LayoutInflater.from(this)
        for (item in items) {
            val row = inflater.inflate(R.layout.item_file_row, listContainer, false)
            val fileName = item.relativePath.substringAfterLast('/')
            val ext = fileName.substringAfterLast('.', "FILE").uppercase().take(4)

            row.findViewById<TextView>(R.id.txtFileExt).text = ext
            row.findViewById<TextView>(R.id.txtFileName).text = fileName
            row.findViewById<TextView>(R.id.txtFileMeta).text = "${item.relativePath} · ${fmtBytes(item.size)}"

            val btnPrimary = row.findViewById<TextView>(R.id.btnRowPrimary)
            val btnDelete = row.findViewById<TextView>(R.id.btnRowDelete)

            if (currentTab == "trash") {
                btnPrimary.text = "Restore"
                btnPrimary.setOnClickListener {
                    app.syncDb.restoreFromTrash(item.relativePath)
                    refreshList()
                }
                btnDelete.visibility = View.GONE
            } else {
                btnPrimary.text = if (item.starred) "★" else "☆"
                btnPrimary.setOnClickListener {
                    app.syncDb.toggleStar(item.relativePath)
                    refreshList()
                }
                btnDelete.setOnClickListener {
                    app.syncDb.moveToTrash(item.relativePath)
                    Toast.makeText(this, "Moved to Recycle Bin.", Toast.LENGTH_SHORT).show()
                    refreshList()
                }
            }
            listContainer.addView(row)
        }
    }
}
