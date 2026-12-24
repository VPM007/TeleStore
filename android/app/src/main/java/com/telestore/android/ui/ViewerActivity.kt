package com.telestore.android.ui

import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.MediaController
import android.widget.TextView
import android.widget.VideoView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.telestore.android.R
import com.telestore.android.TeleStoreApp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import java.io.File

/**
 * Full-screen Google Photos-style viewer.
 * Opens local files immediately OR downloads cloud-only photos/videos
 * from Telegram via TDLib on demand!
 */
class ViewerActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_viewer)

        val app = application as TeleStoreApp
        val fileName = intent.getStringExtra("name") ?: "Media"
        val localPath = intent.getStringExtra("localPath")
        val chatId = intent.getStringExtra("chatId") ?: ""
        val msgIdsJson = intent.getStringExtra("msgIdsJson") ?: "[]"

        val imgView = findViewById<ImageView>(R.id.viewerImage)
        val vidView = findViewById<VideoView>(R.id.viewerVideo)
        val loading = findViewById<LinearLayout>(R.id.viewerLoading)
        val txtStatus = findViewById<TextView>(R.id.txtViewerStatus)
        val txtTitle = findViewById<TextView>(R.id.txtViewerTitle)

        txtTitle.text = fileName
        findViewById<TextView>(R.id.btnViewerBack).setOnClickListener { finish() }

        val ext = fileName.substringAfterLast('.', "").lowercase()
        val isVideo = ext in setOf("mp4", "mkv", "mov", "webm", "3gp", "m4v")
        val isImage = ext in setOf("jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif")

        fun showLocal(path: String) {
            loading.visibility = View.GONE
            if (isVideo) {
                vidView.visibility = View.VISIBLE
                vidView.setVideoURI(Uri.fromFile(File(path)))
                vidView.setMediaController(MediaController(this))
                vidView.start()
            } else if (isImage) {
                val bmp = BitmapFactory.decodeFile(path)
                if (bmp != null) {
                    imgView.visibility = View.VISIBLE
                    imgView.setImageBitmap(bmp)
                } else {
                    loading.visibility = View.VISIBLE
                    txtStatus.text = "Could not decode image."
                }
            } else {
                loading.visibility = View.VISIBLE
                txtStatus.text = "Downloaded to:\n$path"
            }
        }

        if (!localPath.isNullOrBlank() && File(localPath).exists()) {
            showLocal(localPath)
            return
        }

        // Cloud-only file: download via TDLib
        val firstMsgId = runCatching {
            val arr = JSONArray(msgIdsJson)
            if (arr.length() > 0) arr.getLong(0) else 0L
        }.getOrDefault(0L)

        if (firstMsgId <= 0L) {
            txtStatus.text = "No Telegram message reference found for this file."
            return
        }

        lifecycleScope.launch {
            txtStatus.text = "Fetching from Telegram Cloud…"
            val downloaded = withContext(Dispatchers.IO) {
                runCatching { app.tdLib.downloadMessageFile(chatId, firstMsgId) }.getOrNull()
            }
            if (isFinishing || isDestroyed) return@launch
            if (!downloaded.isNullOrBlank()) {
                showLocal(downloaded)
            } else {
                txtStatus.text = "Could not fetch file from Telegram yet.\nMake sure you are signed in and online."
            }
        }
    }
}
