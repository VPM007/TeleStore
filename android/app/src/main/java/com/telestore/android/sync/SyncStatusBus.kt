package com.telestore.android.sync

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

data class SyncProgress(
    val active: Boolean = false,
    val done: Int = 0,
    val total: Int = 0,
    val currentFile: String = "",
    val lastCompletedAt: Long = 0L
)

/**
 * Live observable backup progress bus so the Google Photos-style top banner
 * ALWAYS shows exactly which photo/video is backing up right now!
 */
object SyncStatusBus {
    private val _status = MutableStateFlow(SyncProgress())
    val status: StateFlow<SyncProgress> = _status

    fun update(done: Int, total: Int, currentFile: String) {
        _status.value = SyncProgress(active = true, done = done, total = total, currentFile = currentFile)
    }

    fun finish() {
        _status.value = SyncProgress(active = false, lastCompletedAt = System.currentTimeMillis())
    }
}
