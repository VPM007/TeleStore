package com.telestore.android.ui

import android.content.Intent
import android.graphics.Bitmap
import android.media.ThumbnailUtils
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.text.Editable
import android.text.TextWatcher
import android.util.LruCache
import android.util.Size
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.telestore.android.R
import com.telestore.android.TeleStoreApp
import com.telestore.android.data.FolderScanner
import com.telestore.android.data.SyncedFileRecord
import com.telestore.android.sync.AuthState
import com.telestore.android.sync.AutoSyncWorker
import com.telestore.android.sync.SyncStatusBus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

private data class GridMediaItem(
    val name: String,
    val relativePath: String,
    val size: Long,
    val localPath: String?,
    val isSynced: Boolean,
    val isVideo: Boolean,
    val isImage: Boolean,
    val channelId: String = "",
    val msgIdsJson: String = "[]"
)

/**
 * Genuine Google Photos-style TeleStore Android UI backed by Telegram Cloud!
 *  - Photos tab: 3-column thumbnail grid with real photo/video previews + green cloud-check (✓) badges
 *  - Cloud tab: All 2,764+ Telegram files (Windows PC + Mobile), searchable, tap to open/download!
 *  - Trash tab: Manual Recycle Bin with Restore
 *  - Live Backup Progress Strip: shows EXACTLY which photo/video is backing up right now!
 */
class MainActivity : AppCompatActivity() {

    private lateinit var app: TeleStoreApp
    private var currentTab = "photos" // photos | cloud | trash
    private var searchQuery = ""
    private var searchJob: Job? = null
    private var refreshJob: Job? = null
    private val syncingIndex = AtomicBoolean(false)

    private lateinit var recycler: RecyclerView
    private lateinit var txtEmpty: TextView
    private lateinit var txtAccountStatus: TextView
    private lateinit var txtLiveSyncBanner: TextView
    private lateinit var btnSyncNow: TextView

    // Fast in-memory LRU thumbnail cache for silky 120fps scrolling!
    private val thumbCache = object : LruCache<String, Bitmap>(24 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as TeleStoreApp

        if (!app.prefs.hasCredentials() && app.tdLib.authState.value !is AuthState.Ready) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }

        setContentView(R.layout.activity_main)

        recycler = findViewById(R.id.recyclerFiles)
        txtEmpty = findViewById(R.id.txtEmptyState)
        txtAccountStatus = findViewById(R.id.txtAccountStatus)
        txtLiveSyncBanner = findViewById(R.id.txtLiveSyncBanner)
        btnSyncNow = findViewById(R.id.btnSyncNow)

        val btnTheme = findViewById<TextView>(R.id.btnTheme)
        btnTheme.text = if (app.prefs.darkMode) "Light" else "Dark"
        btnTheme.setOnClickListener {
            val nextDark = !app.prefs.darkMode
            app.prefs.darkMode = nextDark
            val mode = if (nextDark) AppCompatDelegate.MODE_NIGHT_YES else AppCompatDelegate.MODE_NIGHT_NO
            btnTheme.post { runCatching { AppCompatDelegate.setDefaultNightMode(mode) } }
        }

        findViewById<TextView>(R.id.btnFolders).setOnClickListener {
            startActivity(Intent(this, SyncSettingsActivity::class.java))
        }

        btnSyncNow.setOnClickListener {
            if (!app.prefs.autoSyncEnabled) {
                startActivity(Intent(this, SyncSettingsActivity::class.java))
                return@setOnClickListener
            }
            triggerCloudSync(manual = true)
        }

        findViewById<EditText>(R.id.inputSearch).addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                searchQuery = s?.toString() ?: ""
                searchJob?.cancel()
                searchJob = lifecycleScope.launch {
                    delay(200)
                    refreshContent()
                }
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        val tabPhotos = findViewById<TextView>(R.id.tabPhotos)
        val tabCloud = findViewById<TextView>(R.id.tabCloud)
        val tabTrash = findViewById<TextView>(R.id.tabTrash)
        val tabAccount = findViewById<TextView>(R.id.tabAccount)

        val tabViews = mapOf("photos" to tabPhotos, "cloud" to tabCloud, "trash" to tabTrash)
        tabViews.forEach { (id, v) ->
            v.setOnClickListener {
                currentTab = id
                tabViews.forEach { (oid, ov) ->
                    val active = oid == id
                    ov.setTextColor(ContextCompat.getColor(this, if (active) R.color.ts_blue else R.color.ts_muted))
                    ov.paint.isFakeBoldText = active
                    ov.invalidate()
                }
                refreshContent()
            }
        }

        tabAccount.setOnClickListener {
            app.tdLib.logout()
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
        }

        // Start TDLib safely in background after UI is rendered
        if (app.prefs.hasCredentials()) app.tdLib.startIfNeeded()

        // Observe TDLib auth state
        lifecycleScope.launch {
            app.tdLib.authState.collectLatest { st ->
                if (isFinishing || isDestroyed) return@collectLatest
                updateHeader()
                if (st is AuthState.Ready && app.syncDb.countSynced() == 0) {
                    triggerCloudSync(manual = false)
                }
            }
        }

        // Observe live Google Photos-style backup progress banner!
        lifecycleScope.launch {
            SyncStatusBus.status.collectLatest { sp ->
                if (isFinishing || isDestroyed) return@collectLatest
                when {
                    sp.active -> {
                        txtLiveSyncBanner.text = "Backing up ${sp.done + 1}/${sp.total}: ${sp.currentFile}"
                        btnSyncNow.text = "Syncing…"
                    }
                    !app.prefs.autoSyncEnabled -> {
                        txtLiveSyncBanner.text = "Auto-Backup is OFF · Tap Folders to turn on"
                        btnSyncNow.text = "Setup"
                    }
                    else -> {
                        val total = withContext(Dispatchers.IO) { app.syncDb.countSynced() }
                        txtLiveSyncBanner.text = "Backup ON · $total item(s) safely on Telegram ✓"
                        btnSyncNow.text = "Back up"
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (::recycler.isInitialized) {
            updateHeader()
            refreshContent()
        }
    }

    private fun updateHeader() {
        val ready = app.tdLib.authState.value is AuthState.Ready
        txtAccountStatus.text = when {
            ready -> "Connected · ${app.tdLib.currentUserName.ifBlank { app.prefs.phoneNumber }}"
            app.prefs.hasCredentials() -> "Connecting to Telegram…"
            else -> "Not signed in"
        }
    }

    private fun triggerCloudSync(manual: Boolean) {
        if (app.tdLib.authState.value !is AuthState.Ready) {
            if (manual) startActivity(Intent(this, LoginActivity::class.java))
            return
        }
        if (!syncingIndex.compareAndSet(false, true)) return
        lifecycleScope.launch {
            try {
                if (manual) {
                    AutoSyncWorker.runOnceNow(this@MainActivity)
                    Toast.makeText(this@MainActivity, "Checking new photos & syncing cloud…", Toast.LENGTH_SHORT).show()
                }
                val imported = withContext(Dispatchers.IO) {
                    runCatching { app.tdLib.pullCloudIndex() }.getOrDefault(0)
                }
                if (!isFinishing && !isDestroyed) {
                    if (imported > 0) Toast.makeText(this@MainActivity, "Synced $imported cloud files!", Toast.LENGTH_SHORT).show()
                    refreshContent()
                }
            } finally {
                syncingIndex.set(false)
            }
        }
    }

    private fun openViewer(item: GridMediaItem) {
        val i = Intent(this, ViewerActivity::class.java).apply {
            putExtra("name", item.name)
            putExtra("localPath", item.localPath)
            putExtra("chatId", item.channelId)
            putExtra("msgIdsJson", item.msgIdsJson)
        }
        startActivity(i)
    }

    private fun refreshContent() {
        refreshJob?.cancel()
        val tab = currentTab
        val q = searchQuery.trim().lowercase()
        refreshJob = lifecycleScope.launch {
            if (tab == "photos") {
                val media = withContext(Dispatchers.IO) { loadLocalPhotosAndCloud(q) }
                if (isFinishing || isDestroyed) return@launch
                if (media.isEmpty()) {
                    recycler.visibility = View.GONE
                    txtEmpty.visibility = View.VISIBLE
                    txtEmpty.text = "No photos/videos found yet.\nTap \"Folders\" → allow All Files Access to view your gallery."
                } else {
                    txtEmpty.visibility = View.GONE
                    recycler.visibility = View.VISIBLE
                    recycler.layoutManager = GridLayoutManager(this@MainActivity, 3)
                    recycler.adapter = PhotoGridAdapter(media, thumbCache, lifecycleScope) { openViewer(it) }
                }
            } else {
                val list = withContext(Dispatchers.IO) {
                    if (tab == "trash") app.syncDb.listTrash()
                    else app.syncDb.listActive(search = q)
                }
                if (isFinishing || isDestroyed) return@launch
                if (list.isEmpty()) {
                    recycler.visibility = View.GONE
                    txtEmpty.visibility = View.VISIBLE
                    txtEmpty.text = if (tab == "trash") "Recycle Bin is empty." else "No cloud files yet. Tap \"Back up\" to sync."
                } else {
                    txtEmpty.visibility = View.GONE
                    recycler.visibility = View.VISIBLE
                    recycler.layoutManager = LinearLayoutManager(this@MainActivity)
                    recycler.adapter = CloudListAdapter(
                        items = list,
                        isTrash = tab == "trash",
                        onOpen = { rec ->
                            val name = rec.relativePath.substringAfterLast('/')
                            val ext = name.substringAfterLast('.', "").lowercase()
                            openViewer(
                                GridMediaItem(
                                    name = name,
                                    relativePath = rec.relativePath,
                                    size = rec.size,
                                    localPath = null,
                                    isSynced = true,
                                    isVideo = ext in VIDEO_EXTS,
                                    isImage = ext in IMAGE_EXTS,
                                    channelId = rec.channelId,
                                    msgIdsJson = rec.msgIdsJson
                                )
                            )
                        },
                        onAction = { rec ->
                            lifecycleScope.launch(Dispatchers.IO) {
                                if (tab == "trash") app.syncDb.restoreFromTrash(rec.relativePath)
                                else app.syncDb.moveToTrash(rec.relativePath)
                                withContext(Dispatchers.Main) { refreshContent() }
                            }
                        }
                    )
                }
            }
        }
    }

    private fun loadLocalPhotosAndCloud(query: String): List<GridMediaItem> {
        val result = mutableListOf<GridMediaItem>()
        val root = Environment.getExternalStorageDirectory()
        val folders = if (app.prefs.selectedFolders.isNotEmpty() && !app.prefs.syncAllFolders) {
            app.prefs.selectedFolders.toList()
        } else {
            FolderScanner.DEFAULT_FOLDERS
        }
        val seen = HashSet<String>()

        for (folder in folders) {
            val dir = File(root, folder)
            if (!dir.exists() || !dir.isDirectory) continue
            dir.walkTopDown()
                .maxDepth(4)
                .onEnter { !it.name.startsWith(".") && it.name != "Android" }
                .filter { it.isFile && !it.name.startsWith(".") }
                .forEach { file ->
                    val ext = file.extension.lowercase()
                    if (ext !in IMAGE_EXTS && ext !in VIDEO_EXTS) return@forEach
                    if (query.isNotEmpty() && !file.name.lowercase().contains(query)) return@forEach
                    val rel = file.relativeTo(root).path.replace("\\", "/")
                    seen.add(rel)
                    val synced = app.syncDb.isAlreadySynced(rel, file.length(), file.lastModified())
                    result.add(
                        GridMediaItem(
                            name = file.name,
                            relativePath = rel,
                            size = file.length(),
                            localPath = file.absolutePath,
                            isSynced = synced,
                            isVideo = ext in VIDEO_EXTS,
                            isImage = ext in IMAGE_EXTS
                        )
                    )
                }
        }
        result.sortByDescending { it.localPath?.let { p -> File(p).lastModified() } ?: 0L }
        return result.take(300)
    }

    companion object {
        val IMAGE_EXTS = setOf("jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif")
        val VIDEO_EXTS = setOf("mp4", "mkv", "mov", "webm", "3gp", "m4v")
    }
}

private class PhotoGridAdapter(
    private val items: List<GridMediaItem>,
    private val cache: LruCache<String, Bitmap>,
    private val scope: kotlinx.coroutines.CoroutineScope,
    private val onClick: (GridMediaItem) -> Unit
) : RecyclerView.Adapter<PhotoGridAdapter.VH>() {

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val img: ImageView = v.findViewById(R.id.imgThumb)
        val fallback: TextView = v.findViewById(R.id.txtTileFallback)
        val videoBadge: TextView = v.findViewById(R.id.txtVideoBadge)
        val cloudBadge: TextView = v.findViewById(R.id.txtCloudBadge)
        var job: Job? = null
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_photo_tile, parent, false))

    override fun getItemCount(): Int = items.size

    override fun onBindViewHolder(holder: VH, position: Int) {
        val item = items[position]
        holder.job?.cancel()
        holder.videoBadge.visibility = if (item.isVideo) View.VISIBLE else View.GONE
        holder.cloudBadge.visibility = if (item.isSynced) View.VISIBLE else View.GONE
        holder.fallback.visibility = View.GONE
        holder.img.setImageBitmap(null)
        holder.itemView.setOnClickListener { onClick(item) }

        val path = item.localPath
        if (path != null) {
            val cached = cache.get(path)
            if (cached != null) {
                holder.img.setImageBitmap(cached)
            } else {
                holder.job = scope.launch {
                    val bmp = withContext(Dispatchers.IO) {
                        runCatching {
                            val f = File(path)
                            if (item.isVideo) {
                                @Suppress("DEPRECATION")
                                ThumbnailUtils.createVideoThumbnail(path, MediaStore.Images.Thumbnails.MINI_KIND)
                            } else if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                                ThumbnailUtils.createImageThumbnail(f, Size(240, 240), null)
                            } else {
                                val opts = android.graphics.BitmapFactory.Options().apply { inSampleSize = 4 }
                                android.graphics.BitmapFactory.decodeFile(path, opts)
                            }
                        }.getOrNull()
                    }
                    if (bmp != null) {
                        cache.put(path, bmp)
                        holder.img.setImageBitmap(bmp)
                    } else {
                        holder.fallback.text = item.name.substringAfterLast('.', "FILE").uppercase().take(4)
                        holder.fallback.visibility = View.VISIBLE
                    }
                }
            }
        } else {
            holder.fallback.text = item.name.substringAfterLast('.', "FILE").uppercase().take(4)
            holder.fallback.visibility = View.VISIBLE
        }
    }
}

private class CloudListAdapter(
    private val items: List<SyncedFileRecord>,
    private val isTrash: Boolean,
    private val onOpen: (SyncedFileRecord) -> Unit,
    private val onAction: (SyncedFileRecord) -> Unit
) : RecyclerView.Adapter<CloudListAdapter.VH>() {

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val ext: TextView = v.findViewById(R.id.txtFileExt)
        val name: TextView = v.findViewById(R.id.txtFileName)
        val meta: TextView = v.findViewById(R.id.txtFileMeta)
        val btn1: TextView = v.findViewById(R.id.btnRowPrimary)
        val btn2: TextView = v.findViewById(R.id.btnRowDelete)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_file_row, parent, false))

    override fun getItemCount(): Int = items.size

    override fun onBindViewHolder(holder: VH, position: Int) {
        val item = items[position]
        val fn = item.relativePath.substringAfterLast('/')
        holder.ext.text = fn.substringAfterLast('.', "FILE").uppercase().take(4)
        holder.name.text = fn
        holder.meta.text = "${item.relativePath} · ${fmt(item.size)}"
        holder.itemView.setOnClickListener { onOpen(item) }
        holder.btn1.text = if (isTrash) "Restore" else "Open"
        holder.btn1.setOnClickListener { if (isTrash) onAction(item) else onOpen(item) }
        holder.btn2.visibility = if (isTrash) View.GONE else View.VISIBLE
        holder.btn2.setOnClickListener { onAction(item) }
    }

    private fun fmt(bytes: Long): String {
        val b = bytes.toDouble()
        return when {
            bytes < 1024 -> "$bytes B"
            bytes < 1024 * 1024 -> "%.1f KB".format(b / 1024)
            bytes < 1024 * 1024 * 1024 -> "%.1f MB".format(b / (1024 * 1024))
            else -> "%.2f GB".format(b / (1024 * 1024 * 1024))
        }
    }
}
