package com.telestore.android.ui

import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import com.telestore.android.TeleStoreApp
import com.telestore.android.sync.AutoSyncWorker

/**
 * Fluid, ultra-lightweight Native Android UI matching TeleStore Windows v2.1.0:
 *  - Tabs: Drive | Recent | Starred | Trash
 *  - Global Search Bar across all synced files
 *  - Google Photos / Amazon Photos-style instant Auto-Sync card (OFF by default)
 *  - Dark / Light mode toggle
 *  - Smart Auto-Reset LRU Cache card + 1-click Clear Cache (cloud untouched)
 *  - Soft-delete Recycle Bin with Restore (no 30-day auto-empty)
 */
class MainActivity : AppCompatActivity() {

    private lateinit var app: TeleStoreApp
    private var currentTab: String = "drive" // drive | recent | starred | trash
    private var searchQuery: String = ""
    private lateinit var listContainer: LinearLayout
    private lateinit var statsText: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as TeleStoreApp
        buildUi()
    }

    override fun onResume() {
        super.onResume()
        refreshList()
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

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(36, 40, 36, 20)
        }

        // Header bar (Title + Dark/Light + Settings)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val title = TextView(this).apply {
            text = "TeleStore"
            textSize = 24f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val btnTheme = Button(this).apply {
            text = if (app.prefs.darkMode) "Light" else "Dark"
            setOnClickListener {
                app.prefs.darkMode = !app.prefs.darkMode
                AppCompatDelegate.setDefaultNightMode(
                    if (app.prefs.darkMode) AppCompatDelegate.MODE_NIGHT_YES
                    else AppCompatDelegate.MODE_NIGHT_NO
                )
            }
        }
        val btnSettings = Button(this).apply {
            text = "Folders"
            setOnClickListener {
                startActivity(Intent(this@MainActivity, SyncSettingsActivity::class.java))
            }
        }
        header.addView(title)
        header.addView(btnTheme)
        header.addView(btnSettings)
        root.addView(header)

        // Google Photos-style instant Auto-Sync quick toggle
        val autoRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 12, 0, 8)
        }
        val autoSwitch = Switch(this).apply {
            text = "Auto-Sync new photos & videos (no duplicates)"
            isChecked = app.prefs.autoSyncEnabled
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnCheckedChangeListener { _, checked ->
                app.prefs.autoSyncEnabled = checked
                AutoSyncWorker.schedule(this@MainActivity, app.prefs)
                Toast.makeText(
                    this@MainActivity,
                    if (checked) "Auto-Sync ON — new photos sync automatically!" else "Auto-Sync OFF (manual mode).",
                    Toast.LENGTH_SHORT
                ).show()
                refreshList()
            }
        }
        autoRow.addView(autoSwitch)
        root.addView(autoRow)

        // Stats + Clear Cache row
        statsText = TextView(this).apply {
            textSize = 12.5f
            setPadding(0, 4, 0, 12)
        }
        root.addView(statsText)

        // Global Search Bar
        val searchInput = EditText(this).apply {
            hint = "Search all synced files across folders…"
            setSingleLine(true)
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                    searchQuery = s?.toString() ?: ""
                    refreshList()
                }
                override fun afterTextChanged(s: Editable?) {}
            })
        }
        root.addView(searchInput)

        // Sub-navigation tabs: Drive | Recent | Starred | Trash
        val tabs = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 10, 0, 10)
        }
        listOf("drive" to "Drive", "recent" to "Recent", "starred" to "Starred", "trash" to "Trash").forEach { (id, label) ->
            val b = Button(this).apply {
                text = label
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                setOnClickListener {
                    currentTab = id
                    refreshList()
                }
            }
            tabs.addView(b)
        }
        root.addView(tabs)

        // Scrollable file list
        val scroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        listContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }
        scroll.addView(listContainer)
        root.addView(scroll)

        // Footer quick actions
        val footer = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 10, 0, 0)
        }
        val btnClear = Button(this).apply {
            text = "Clear Cache"
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener {
                app.lruCache.clearAll()
                Toast.makeText(this@MainActivity, "Local cache cleared (cloud untouched).", Toast.LENGTH_SHORT).show()
                refreshList()
            }
        }
        val btnSyncNow = Button(this).apply {
            text = "Sync Now"
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener {
                AutoSyncWorker.runOnceNow(this@MainActivity)
                Toast.makeText(this@MainActivity, "Checking for new photos & files...", Toast.LENGTH_SHORT).show()
            }
        }
        footer.addView(btnClear)
        footer.addView(btnSyncNow)
        root.addView(footer)

        setContentView(root)
        refreshList()
    }

    private fun refreshList() {
        val count = app.syncDb.countSynced()
        val bytes = app.syncDb.totalSyncedBytes()
        val trash = app.syncDb.countTrash()
        val cache = app.lruCache.usedBytes()
        statsText.text = "Files: $count (${fmtBytes(bytes)}) · Trash: $trash · Cache: ${fmtBytes(cache)} / ${app.prefs.cacheLimitMB} MB"

        val items = when (currentTab) {
            "trash" -> app.syncDb.listTrash()
            "starred" -> app.syncDb.listActive(search = searchQuery, starredOnly = true)
            "recent" -> app.syncDb.listActive(search = searchQuery, recentOnly = true)
            else -> app.syncDb.listActive(search = searchQuery)
        }

        listContainer.removeAllViews()
        if (items.isEmpty()) {
            listContainer.addView(
                TextView(this).apply {
                    text = when (currentTab) {
                        "trash" -> "Recycle Bin is empty."
                        "starred" -> "No starred items yet."
                        "recent" -> "No recently synced files yet."
                        else -> "No synced files yet. Tap \"Folders\" to choose folders and enable Auto-Sync."
                    }
                    setPadding(8, 36, 8, 36)
                }
            )
            return
        }

        for (item in items) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(8, 12, 8, 12)
            }
            val label = TextView(this).apply {
                val starPrefix = if (item.starred) "★ " else ""
                text = "$starPrefix${item.relativePath}\n${fmtBytes(item.size)}"
                textSize = 13.5f
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            row.addView(label)

            if (currentTab == "trash") {
                row.addView(Button(this).apply {
                    text = "Restore"
                    setOnClickListener {
                        app.syncDb.restoreFromTrash(item.relativePath)
                        refreshList()
                    }
                })
            } else {
                row.addView(Button(this).apply {
                    text = if (item.starred) "★" else "☆"
                    setOnClickListener {
                        app.syncDb.toggleStar(item.relativePath)
                        refreshList()
                    }
                })
                row.addView(Button(this).apply {
                    text = "Del"
                    setOnClickListener {
                        app.syncDb.moveToTrash(item.relativePath)
                        Toast.makeText(this@MainActivity, "Moved to Recycle Bin.", Toast.LENGTH_SHORT).show()
                        refreshList()
                    }
                })
            }
            listContainer.addView(row)
        }
    }
}
