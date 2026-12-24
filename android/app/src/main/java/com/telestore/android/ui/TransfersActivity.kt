package com.telestore.android.ui

import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.telestore.android.R
import com.telestore.android.sync.TransferItem
import com.telestore.android.sync.TransferManager
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * Teldra-style Transfer History & Queue screen showing active, queued,
 * completed, and failed transfers with optimal parallel/retry defaults.
 */
class TransfersActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_transfers)

        findViewById<TextView>(R.id.btnTransfersBack).setOnClickListener { finish() }
        findViewById<TextView>(R.id.btnClearTransfers).setOnClickListener { TransferManager.clearCompleted() }

        val recycler = findViewById<RecyclerView>(R.id.recyclerTransfers)
        val empty = findViewById<TextView>(R.id.txtTransfersEmpty)
        val adapter = TransferAdapter()
        recycler.layoutManager = LinearLayoutManager(this)
        recycler.adapter = adapter

        lifecycleScope.launch {
            TransferManager.state.collectLatest { list ->
                if (list.isEmpty()) {
                    recycler.visibility = View.GONE
                    empty.visibility = View.VISIBLE
                } else {
                    empty.visibility = View.GONE
                    recycler.visibility = View.VISIBLE
                    adapter.submit(list)
                }
            }
        }
    }
}

private class TransferAdapter : RecyclerView.Adapter<TransferAdapter.VH>() {
    private var list: List<TransferItem> = emptyList()
    fun submit(items: List<TransferItem>) {
        list = items
        notifyDataSetChanged()
    }

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val ext: TextView = v.findViewById(R.id.txtFileExt)
        val name: TextView = v.findViewById(R.id.txtFileName)
        val meta: TextView = v.findViewById(R.id.txtFileMeta)
        val btn1: TextView = v.findViewById(R.id.btnRowPrimary)
        val btn2: TextView = v.findViewById(R.id.btnRowDelete)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_file_row, parent, false))

    override fun getItemCount(): Int = list.size

    override fun onBindViewHolder(holder: VH, position: Int) {
        val t = list[position]
        val pct = if (t.totalBytes > 0) ((t.doneBytes * 100) / t.totalBytes).coerceIn(0, 100) else 0
        holder.ext.text = if (t.type == "upload") "UP" else "DL"
        holder.name.text = t.name
        holder.meta.text = "${t.status} · $pct%${if (t.attempts > 0) " · retry ${t.attempts}/${TransferManager.MAX_RETRIES}" else ""}${if (t.error.isNotBlank()) " · ${t.error}" else ""}"
        holder.btn1.visibility = View.GONE
        holder.btn2.visibility = View.GONE
    }
}
