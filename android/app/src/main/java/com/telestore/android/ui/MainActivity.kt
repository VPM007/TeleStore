package com.telestore.android.ui

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ThumbnailUtils
import android.net.Uri
import android.os.Build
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
import android.widget.LinearLayout
import android.widget.ScrollView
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
import com.telestore.android.sync.UpdateChecker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

private data class GalleryItem(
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
 * TeleStore Android v4.0.0 — Teldra-inspired sleek UI:
 *  - Home: color storage breakdown bar + Favorites / Offline / Transfers / Trash / Self-Update
 *  - Files: clean searchable cloud file list + Trash/Favorites modes
 *  - Gallery: segmented Photos | Videos | Music | Docs + 3-col rounded square thumbnail grid
 */
class MainActivity : AppCompatActivity() {

    private lateinit var app: TeleStoreApp
    private var mainTab = "home"          // home | files | gallery
    private var filesMode = "all"         // all | favorites | offline | trash
    private var galleryCategory = "photos" // photos | videos | music | docs
    private var searchQuery = ""
    private var searchJob: Job? = null
    private var loadJob: Job? = null
    private val syncingIndex = AtomicBoolean(false)

    private lateinit var paneHome: ScrollView
    private lateinit var paneList: LinearLayout
    private lateinit var galleryPills: LinearLayout
    private lateinit var recycler: RecyclerView
    private lateinit var txtEmpty: TextView
    private lateinit var txtHeaderTitle: TextView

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

        paneHome = findViewById(R.id.paneHome)
        paneList = findViewById(R.id.paneList)
        galleryPills = findViewById(R.id.galleryPills)
        recycler = findViewById(R.id.recyclerFiles)
        txtEmpty = findViewById(R.id.txtEmptyState)
        txtHeaderTitle = findViewById(R.id.txtHeaderTitle)

        // Theme toggle (safe Day/Night)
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

        // Home shortcut cards
        findViewById<TextView>(R.id.cardFavorites).setOnClickListener { filesMode = "favorites"; selectTab("files") }
        findViewById<TextView>(R.id.cardOffline).setOnClickListener { filesMode = "offline"; selectTab("files") }
        findViewById<TextView>(R.id.cardTransfers).setOnClickListener { startActivity(Intent(this, TransfersActivity::class.java)) }
        findViewById<TextView>(R.id.cardTrash).setOnClickListener { filesMode = "trash"; selectTab("files") }
        findViewById<TextView>(R.id.cardSyncNow).setOnClickListener { triggerCloudSync(manual = true) }
        findViewById<TextView>(R.id.cardCheckUpdate).setOnClickListener { checkAppUpdate() }
        findViewById<TextView>(R.id.cardSignOut).setOnClickListener {
            app.tdLib.logout()
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
        }

        // Bottom nav
        findViewById<TextView>(R.id.tabHome).setOnClickListener { selectTab("home") }
        findViewById<TextView>(R.id.tabFiles).setOnClickListener { filesMode = "all"; selectTab("files") }
        findViewById<TextView>(R.id.tabGallery).setOnClickListener { selectTab("gallery") }

        // Gallery segmented pills
        val pills = mapOf(
            "photos" to findViewById<TextView>(R.id.pillPhotos),
            "videos" to findViewById<TextView>(R.id.pillVideos),
            "music" to findViewById<TextView>(R.id.pillMusic),
            "docs" to findViewById<TextView>(R.id.pillDocs)
        )
        pills.forEach { (cat, view) ->
            view.setOnClickListener {
                galleryCategory = cat
                pills.forEach { (oc, ov) ->
                    val active = oc == cat
                    ov.background = if (active) ContextCompat.getDrawable(this, R.drawable.bg_btn_primary) else null
                    ov.setTextColor(ContextCompat.getColor(this, if (active) R.color.ts_white else R.color.ts_muted))
                    ov.paint.isFakeBoldText = active
                }
                refreshList()
            }
        }

        findViewById<EditText>(R.id.inputSearch).addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                searchQuery = s?.toString() ?: ""
                searchJob?.cancel()
                searchJob = lifecycleScope.launch {
                    delay(180)
                    refreshList()
                }
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        // Lazy safe TDLib start
        if (app.prefs.hasCredentials()) app.tdLib.startIfNeeded()

        lifecycleScope.launch {
            app.tdLib.authState.collectLatest { st ->
                if (isFinishing || isDestroyed) return@collectLatest
                if (st is AuthState.Ready && app.syncDb.countSynced() == 0) {
                    triggerCloudSync(manual = false)
                }
                refreshHomeStats()
            }
        }

        lifecycleScope.launch {
            SyncStatusBus.status.collectLatest { sp ->
                if (isFinishing || isDestroyed) return@collectLatest
                val txt = findViewById<TextView>(R.id.txtHomeLiveStatus)
                txt.text = when {
                    sp.active -> "Backing up ${sp.done + 1}/${sp.total}: ${sp.currentFile}"
                    app.tdLib.authState.value is AuthState.Ready -> "Connected · ${app.tdLib.currentUserName.ifBlank { "Telegram Cloud" }}"
                    else -> "Space on active drive"
                }
            }
        }

        selectTab("home")
    }

    override fun onResume() {
        super.onResume()
        if (mainTab == "home") refreshHomeStats() else refreshList()
    }

    private fun selectTab(tab: String) {
        mainTab = tab
        val tHome = findViewById<TextView>(R.id.tabHome)
        val tFiles = findViewById<TextView>(R.id.tabFiles)
        val tGallery = findViewById<TextView>(R.id.tabGallery)
        mapOf("home" to tHome, "files" to tFiles, "gallery" to tGallery).forEach { (id, tv) ->
            val active = id == tab
            tv.setTextColor(ContextCompat.getColor(this, if (active) R.color.ts_blue else R.color.ts_muted))
            tv.paint.isFakeBoldText = active
        }
        paneHome.visibility = if (tab == "home") View.VISIBLE else View.GONE
        paneList.visibility = if (tab != "home") View.VISIBLE else View.GONE
        galleryPills.visibility = if (tab == "gallery") View.VISIBLE else View.GONE

        txtHeaderTitle.text = when (tab) {
            "files" -> when (filesMode) {
                "favorites" -> "Favorites"
                "offline" -> "Offline Files"
                "trash" -> "Trash"
                else -> "Files"
            }
            "gallery" -> "Gallery"
            else -> "TeleStore"
        }
        if (tab == "home") refreshHomeStats() else refreshList()
    }

    private fun refreshHomeStats() {
        lifecycleScope.launch {
            val data = withContext(Dispatchers.IO) {
                val all = app.syncDb.listActive()
                var vid = 0L; var aud = 0L; var pho = 0L; var doc = 0L; var oth = 0L
                for (f in all) {
                    val ext = f.relativePath.substringAfterLast('.', "").lowercase()
                    when {
                        ext in VIDEO_EXTS -> vid += f.size
                        ext in AUDIO_EXTS -> aud += f.size
                        ext in IMAGE_EXTS -> pho += f.size
                        ext in DOC_EXTS -> doc += f.size
                        else -> oth += f.size
                    }
                }
                val total = app.syncDb.totalSyncedBytes()
                val count = app.syncDb.countSynced()
                Triple(count, total, longArrayOf(vid, aud, pho, doc, oth))
            }
            if (isFinishing || isDestroyed) return@launch
            val (count, total, arr) = data
            findViewById<TextView>(R.id.txtTotalSize).text = fmt(total)
            findViewById<TextView>(R.id.txtTotalFiles).text = "$count files"
            val denom = total.coerceAtLeast(1L).toFloat()
            fun w(v: Long) = (v / denom * 100f).coerceAtLeast(if (v > 0) 2f else 0f)
            (findViewById<View>(R.id.barVideos).layoutParams as LinearLayout.LayoutParams).weight = w(arr[0])
            (findViewById<View>(R.id.barAudio).layoutParams as LinearLayout.LayoutParams).weight = w(arr[1])
            (findViewById<View>(R.id.barPhotos).layoutParams as LinearLayout.LayoutParams).weight = w(arr[2])
            (findViewById<View>(R.id.barDocs).layoutParams as LinearLayout.LayoutParams).weight = w(arr[3])
            (findViewById<View>(R.id.barOther).layoutParams as LinearLayout.LayoutParams).weight = w(arr[4])
            findViewById<LinearLayout>(R.id.storageColorBar).requestLayout()

            fun pct(v: Long) = if (total > 0) "${((v * 100) / total)}%" else "0%"
            findViewById<TextView>(R.id.txtBreakdown).text =
                "● Videos       ${pct(arr[0])}   ${fmt(arr[0])}\n" +
                "● Audio         ${pct(arr[1])}   ${fmt(arr[1])}\n" +
                "● Photos       ${pct(arr[2])}   ${fmt(arr[2])}\n" +
                "● Documents  ${pct(arr[3])}   ${fmt(arr[3])}\n" +
                "● Other         ${pct(arr[4])}   ${fmt(arr[4])}"
        }
    }

    private fun refreshList() {
        loadJob?.cancel()
        val tab = mainTab
        val mode = filesMode
        val cat = galleryCategory
        val q = searchQuery.trim().lowercase()

        loadJob = lifecycleScope.launch {
            if (tab == "gallery" && (cat == "photos" || cat == "videos")) {
                val media = withContext(Dispatchers.IO) { loadLocalGallery(cat == "videos", q) }
                if (isFinishing || isDestroyed) return@launch
                if (media.isEmpty()) {
                    recycler.visibility = View.GONE
                    txtEmpty.visibility = View.VISIBLE
                    txtEmpty.text = "No ${if (cat == "videos") "videos" else "photos"} found.\nAllow All Files Access in Settings."
                } else {
                    txtEmpty.visibility = View.GONE
                    recycler.visibility = View.VISIBLE
                    recycler.layoutManager = GridLayoutManager(this@MainActivity, 3)
                    recycler.adapter = TeldraGridAdapter(media, thumbCache, lifecycleScope) { openViewer(it) }
                }
            } else {
                val rows = withContext(Dispatchers.IO) {
                    val base = when {
                        tab == "files" && mode == "trash" -> app.syncDb.listTrash()
                        tab == "files" && mode == "favorites" -> app.syncDb.listActive(search = q, starredOnly = true)
                        else -> app.syncDb.listActive(search = q)
                    }
                    if (tab == "gallery" && cat == "music") {
                        base.filter { it.relativePath.substringAfterLast('.', "").lowercase() in AUDIO_EXTS }
                    } else if (tab == "gallery" && cat == "docs") {
                        base.filter { it.relativePath.substringAfterLast('.', "").lowercase() in DOC_EXTS }
                    } else {
                        base
                    }
                }
                if (isFinishing || isDestroyed) return@launch
                if (rows.isEmpty()) {
                    recycler.visibility = View.GONE
                    txtEmpty.visibility = View.VISIBLE
                    txtEmpty.text = "No items here yet."
                } else {
                    txtEmpty.visibility = View.GONE
                    recycler.visibility = View.VISIBLE
                    recycler.layoutManager = LinearLayoutManager(this@MainActivity)
                    recycler.adapter = TeldraListAdapter(
                        items = rows,
                        isTrash = tab == "files" && mode == "trash",
                        onOpen = { rec ->
                            val fn = rec.relativePath.substringAfterLast('/')
                            val ext = fn.substringAfterLast('.', "").lowercase()
                            openViewer(GalleryItem(fn, rec.relativePath, rec.size, null, true, ext in VIDEO_EXTS, ext in IMAGE_EXTS, rec.channelId, rec.msgIdsJson))
                        },
                        onAction = { rec ->
                            lifecycleScope.launch(Dispatchers.IO) {
                                if (tab == "files" && mode == "trash") app.syncDb.restoreFromTrash(rec.relativePath)
                                else app.syncDb.moveToTrash(rec.relativePath)
                                withContext(Dispatchers.Main) { refreshList() }
                            }
                        }
                    )
                }
            }
        }
    }

    private fun loadLocalGallery(videosOnly: Boolean, query: String): List<GalleryItem> {
        val out = mutableListOf<GalleryItem>()
        val root = Environment.getExternalStorageDirectory()
        val folders = if (app.prefs.selectedFolders.isNotEmpty() && !app.prefs.syncAllFolders) {
            app.prefs.selectedFolders.toList()
        } else {
            FolderScanner.DEFAULT_FOLDERS
        }
        val exts = if (videosOnly) VIDEO_EXTS else IMAGE_EXTS
        for (folder in folders) {
            val dir = File(root, folder)
            if (!dir.exists() || !dir.isDirectory) continue
            dir.walkTopDown().maxDepth(4)
                .onEnter { !it.name.startsWith(".") && it.name != "Android" }
                .filter { it.isFile && !it.name.startsWith(".") && it.extension.lowercase() in exts }
                .forEach { file ->
                    if (query.isNotEmpty() && !file.name.lowercase().contains(query)) return@forEach
                    val rel = file.relativeTo(root).path.replace("\\", "/")
                    val synced = app.syncDb.isAlreadySynced(rel, file.length(), file.lastModified())
                    out.add(GalleryItem(file.name, rel, file.length(), file.absolutePath, synced, videosOnly, !videosOnly))
                }
        }
        return out.sortedByDescending { it.localPath?.let { p -> File(p).lastModified() } ?: 0L }.take(300)
    }

    private fun openViewer(item: GalleryItem) {
        startActivity(Intent(this, ViewerActivity::class.java).apply {
            putExtra("name", item.name)
            putExtra("localPath", item.localPath)
            putExtra("chatId", item.channelId)
            putExtra("msgIdsJson", item.msgIdsJson)
        })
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
                    runCatching { AutoSyncWorker.runOnceNow(this@MainActivity) }
                    Toast.makeText(this@MainActivity, "Syncing cloud & checking new photos…", Toast.LENGTH_SHORT).show()
                }
                val imported = withContext(Dispatchers.IO) { runCatching { app.tdLib.pullCloudIndex() }.getOrDefault(0) }
                if (!isFinishing && !isDestroyed) {
                    if (manual || imported > 0) Toast.makeText(this@MainActivity, "Synced $imported cloud files!", Toast.LENGTH_SHORT).show()
                    refreshHomeStats()
                }
            } finally {
                syncingIndex.set(false)
            }
        }
    }

    private fun checkAppUpdate() {
        lifecycleScope.launch {
            Toast.makeText(this@MainActivity, "Checking for updates…", Toast.LENGTH_SHORT).show()
            val info = withContext(Dispatchers.IO) { UpdateChecker.check("4.0.0") }
            if (info == null) {
                Toast.makeText(this@MainActivity, "No release found yet (you are up to date).", Toast.LENGTH_SHORT).show()
            } else if (info.hasUpdate) {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(info.downloadUrl)))
            } else {
                Toast.makeText(this@MainActivity, "You are on the latest version (v4.0.0)!", Toast.LENGTH_SHORT).show()
            }
        }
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

    companion object {
        val IMAGE_EXTS = setOf("jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif")
        val VIDEO_EXTS = setOf("mp4", "mkv", "mov", "webm", "3gp", "m4v", "avi")
        val AUDIO_EXTS = setOf("mp3", "m4a", "flac", "wav", "ogg", "opus", "aac")
        val DOC_EXTS = setOf("pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "zip", "rar", "7z")
    }
}

private class TeldraGridAdapter(
    private val items: List<GalleryItem>,
    private val cache: LruCache<String, Bitmap>,
    private val scope: kotlinx.coroutines.CoroutineScope,
    private val onClick: (GalleryItem) -> Unit
) : RecyclerView.Adapter<TeldraGridAdapter.VH>() {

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

        val path = item.localPath ?: return
        val hit = cache.get(path)
        if (hit != null) {
            holder.img.setImageBitmap(hit)
        } else {
            holder.job = scope.launch {
                val bmp = withContext(Dispatchers.IO) {
                    runCatching {
                        if (item.isVideo) {
                            @Suppress("DEPRECATION")
                            ThumbnailUtils.createVideoThumbnail(path, MediaStore.Images.Thumbnails.MINI_KIND)
                        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            ThumbnailUtils.createImageThumbnail(File(path), Size(240, 240), null)
                        } else {
                            BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = 4 })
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
    }
}

private class TeldraListAdapter(
    private val items: List<SyncedFileRecord>,
    private val isTrash: Boolean,
    private val onOpen: (SyncedFileRecord) -> Unit,
    private val onAction: (SyncedFileRecord) -> Unit
) : RecyclerView.Adapter<TeldraListAdapter.VH>() {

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
        holder.meta.text = item.relativePath
        holder.itemView.setOnClickListener { onOpen(item) }
        holder.btn1.text = if (isTrash) "Restore" else "Open"
        holder.btn1.setOnClickListener { if (isTrash) onAction(item) else onOpen(item) }
        holder.btn2.visibility = if (isTrash) View.GONE else View.VISIBLE
        holder.btn2.setOnClickListener { onAction(item) }
    }
}
