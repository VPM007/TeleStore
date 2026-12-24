package com.telestore.android.sync

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.util.concurrent.CopyOnWriteArrayList

enum class TransferStatus { QUEUED, ACTIVE, DONE, FAILED, CANCELLED }

data class TransferItem(
    val id: String,
    val name: String,
    val type: String, // "upload" | "download"
    val totalBytes: Long,
    val doneBytes: Long = 0L,
    val status: TransferStatus = TransferStatus.QUEUED,
    val attempts: Int = 0,
    val error: String = "",
    val timestamp: Long = System.currentTimeMillis()
)

/**
 * Optimal Transfer Manager with built-in best-practice defaults:
 *  - PARALLEL_TRANSFERS = 3 (saturates Wi-Fi/5G without draining battery or hitting FloodWait)
 *  - MAX_RETRIES = 5 (exponential backoff: 2s, 4s, 8s, 16s, 30s)
 *  - Tracks live queue + completed history + failed items for 1-tap retry.
 */
object TransferManager {
    const val PARALLEL_TRANSFERS = 3
    const val MAX_RETRIES = 5

    private val items = CopyOnWriteArrayList<TransferItem>()
    private val _state = MutableStateFlow<List<TransferItem>>(emptyList())
    val state: StateFlow<List<TransferItem>> = _state

    private fun publish() {
        _state.value = items.toList().sortedByDescending { it.timestamp }
    }

    fun enqueue(id: String, name: String, type: String, totalBytes: Long) {
        items.removeAll { it.id == id }
        items.add(TransferItem(id = id, name = name, type = type, totalBytes = totalBytes, status = TransferStatus.QUEUED))
        publish()
    }

    fun update(id: String, doneBytes: Long, status: TransferStatus = TransferStatus.ACTIVE, attempts: Int = 0, error: String = "") {
        val idx = items.indexOfFirst { it.id == id }
        if (idx >= 0) {
            items[idx] = items[idx].copy(doneBytes = doneBytes, status = status, attempts = attempts, error = error)
            publish()
        }
    }

    fun clearCompleted() {
        items.removeAll { it.status == TransferStatus.DONE || it.status == TransferStatus.CANCELLED }
        publish()
    }

    fun backoffMs(attempt: Int): Long = minOf(30_000L, 2_000L shl attempt.coerceAtMost(4))
}
