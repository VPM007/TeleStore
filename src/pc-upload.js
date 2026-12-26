'use strict';
/**
 * TeleStore Direct PC Uploader (Zero Temp Copy) & VLC Launcher
 *
 * Features:
 *  - Native Windows file/folder dialogs (zero temp disk bloat)
 *  - Content-hash duplicate detection + instant zero-bandwidth server-side copy
 *  - 512 MiB split-part resume AND 512 KiB MTProto mid-file resume (survives crashes/restarts)
 *  - True Pause / Resume per transfer + persistent FIFO Strict Order queue
 *  - Direct streaming playback in VLC media player
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { norm, baseOf, detectCategory } = require('./index-store');
const { computeFileFingerprint } = require('./resumable-upload');
const { computePartLimits, UP_PART } = require('./telegram');

const SYSTEM_NAMES = /^(\$RECYCLE\.BIN|System Volume Information|RECYCLER|found\.\d+|\.Trash-\d+|lost\+found)$/i;

function runPowerShellPicker(mode, title) {
  const titleB64 = Buffer.from(String(title || 'TeleStore'), 'utf8').toString('base64');
  const common = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -Namespace TSW -Name U -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);\'',
    `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${titleB64}'))`,
    '$f = New-Object System.Windows.Forms.Form',
    '$f.TopMost = $true; $f.ShowInTaskbar = $false; $f.FormBorderStyle = "None"; $f.Opacity = 0',
    '$f.StartPosition = "CenterScreen"; $f.Size = New-Object System.Drawing.Size(1,1)',
    '$f.Show(); [void][TSW.U]::SetForegroundWindow($f.Handle); $f.Activate()',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  ];
  const dialog = mode === 'folder'
    ? [
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$d.Description = $t; $d.ShowNewFolderButton = true',
        '$r = $d.ShowDialog($f); $f.Close()',
        'if ($r -eq "OK") { Write-Output $d.SelectedPath }',
      ]
    : [
        '$d = New-Object System.Windows.Forms.OpenFileDialog',
        '$d.Title = $t; $d.Multiselect = $true; $d.Filter = "All files (*.*)|*.*"; $d.DereferenceLinks = $true',
        '$r = $d.ShowDialog($f); $f.Close()',
        'if ($r -eq "OK") { $d.FileNames | ForEach-Object { Write-Output $_ } }',
      ];
  const encoded = Buffer.from(common.concat(dialog).join('\n'), 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve([]);
        const lines = String(stdout || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && path.isAbsolute(l));
        resolve(lines);
      }
    );
  });
}

function collectChosenItems(paths, mode) {
  const items = [];
  const walk = (abs, rel) => {
    let st;
    try { st = fs.lstatSync(abs); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      items.push({ localPath: abs, rel, size: st.size, mtime: Math.floor(st.mtimeMs) });
      return;
    }
    if (!st.isDirectory()) return;
    let children = [];
    try { children = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    children = children.filter((d) => !SYSTEM_NAMES.test(d.name));
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of children) walk(path.join(abs, d.name), `${rel}/${d.name}`);
  };
  for (const p of paths) {
    const name = path.basename(p) || 'Folder';
    if (mode === 'folder') walk(p, name);
    else {
      try {
        const st = fs.statSync(p);
        if (st.isFile()) items.push({ localPath: p, rel: name, size: st.size, mtime: Math.floor(st.mtimeMs) });
      } catch {}
    }
  }
  return items;
}

function findVlcPath() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'VideoLAN', 'VLC', 'vlc.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'VideoLAN', 'VLC', 'vlc.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function openInVlc(url, title) {
  const vlc = findVlcPath();
  if (!vlc) {
    throw new Error('VLC media player not found. Install VLC from videolan.org to stream directly in VLC.');
  }
  const args = [url];
  if (title) args.push(`--meta-title=${title}`);
  const child = spawn(vlc, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { ok: true, vlc };
}

class PcUploadManager {
  constructor(appState) {
    this.state = appState;
    this.queueFile = path.join(appState.config.dataDir, 'pc-queue.json');
    this.queue = [];
    this.working = false;
    this.strictOrder = !!appState.config.data.strictOrder;
    this.dedupCount = 0;
    this.activeBatch = null; // Live folder batch progress bar state!
    this.pauseHandlers = new Map(); // id -> { pause(), resume() }
    this._loadQueue();
  }

  _loadQueue() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.queueFile, 'utf8'));
      if (Array.isArray(saved)) {
        this.queue = saved.filter((j) => j && j.localPath && j.drivePath && fs.existsSync(j.localPath));
      }
    } catch {
      this.queue = [];
    }
  }

  _saveQueue() {
    try {
      fs.mkdirSync(path.dirname(this.queueFile), { recursive: true });
      const tmp = this.queueFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.queue, null, 2));
      fs.renameSync(tmp, this.queueFile);
    } catch {}
  }

  setStrictOrder(enabled) {
    this.strictOrder = !!enabled;
    this.state.config.save({ strictOrder: this.strictOrder });
    this.state.emitThrottled();
    return this.strictOrder;
  }

  pauseTransfer(id) {
    const h = this.pauseHandlers.get(id);
    if (!h) return false;
    h.pause();
    this.state.emitThrottled();
    return true;
  }

  resumeTransfer(id) {
    const h = this.pauseHandlers.get(id);
    if (!h) return false;
    h.resume();
    this.state.emitThrottled();
    return true;
  }

  resumePendingOnStartup() {
    if (this.queue.length > 0 && this.state.tg && this.state.status === 'connected') {
      this.state.log(`[Queue] Restored ${this.queue.length} pending upload(s) from previous session.`);
      this._drain();
    }
  }

  enqueueLocalItems(items, destDir = '/', { cleanupDir = null, batchName = null } = {}) {
    const base = norm(destDir || '/');
    const prefix = base === '/' ? '' : base;
    const totalAddBytes = items.reduce((s, i) => s + (i.size || 0), 0);
    for (const item of items) {
      this.queue.push({
        localPath: item.localPath,
        drivePath: norm(`${prefix}/${item.rel}`),
        size: item.size,
        mtime: item.mtime || Date.now(),
        ...(cleanupDir ? { cleanupDir } : {}),
      });
    }
    if (!this.activeBatch) {
      const label = batchName || (items.length > 1 ? `Folder batch (${items.length} files)` : baseOf(items[0]?.rel || 'Upload'));
      this.activeBatch = {
        name: label,
        totalFiles: items.length,
        doneFiles: 0,
        totalBytes: totalAddBytes,
        doneBytes: 0,
        activeFileBytes: 0,
        startedAt: Date.now(),
      };
    } else {
      this.activeBatch.totalFiles += items.length;
      this.activeBatch.totalBytes += totalAddBytes;
    }
    this._saveQueue();
    this.state.emitThrottled();
    this._drain();
    return { queued: items.length, totalBytes: totalAddBytes };
  }

  async pickAndQueue({ mode = 'files', destDir = '/' }) {
    if (!this.state.tg || this.state.status !== 'connected') {
      throw new Error('Please connect to Telegram first.');
    }
    const label = mode === 'folder' ? 'Select folder to upload to TeleStore' : 'Select files to upload to TeleStore';
    const picked = await runPowerShellPicker(mode, label);
    if (!picked.length) return { cancelled: true, queued: 0 };

    const items = collectChosenItems(picked, mode);
    if (!items.length) return { cancelled: false, queued: 0 };

    const res = this.enqueueLocalItems(items, destDir, {
      batchName: mode === 'folder' ? path.basename(picked[0]) : (items.length > 1 ? `${items.length} files` : items[0].rel),
    });
    this.state.log(`[PC Upload] Queued ${items.length} file(s) from disk (dedup + 512 KiB resumable + zero temp copy).`);
    return { cancelled: false, ...res };
  }

  queueInfo() {
    let batch = null;
    if (this.activeBatch) {
      const b = this.activeBatch;
      const done = Math.min(b.totalBytes, b.doneBytes + b.activeFileBytes);
      const sec = Math.max(0.5, (Date.now() - b.startedAt) / 1000);
      const speed = Math.round(done / sec);
      const pct = b.totalBytes > 0 ? Math.min(100, Math.round((done / b.totalBytes) * 100)) : 0;
      batch = {
        name: b.name,
        doneFiles: b.doneFiles,
        totalFiles: b.totalFiles,
        doneBytes: done,
        totalBytes: b.totalBytes,
        pct,
        speed,
        etaSec: speed > 0 && b.totalBytes > done ? Math.ceil((b.totalBytes - done) / speed) : null,
      };
    }
    return {
      working: this.working,
      strictOrder: this.strictOrder,
      pending: this.queue.length,
      pendingBytes: this.queue.reduce((s, i) => s + (i.size || 0), 0),
      dedupCount: this.dedupCount,
      batch,
    };
  }

  async _drain() {
    if (this.working) return;
    if (!this.state.tg || this.state.status !== 'connected') return;
    this.working = true;
    try {
      while (this.queue.length) {
        if (!this.state.tg || this.state.status !== 'connected') break;
        const job = this.queue[0];
        let failedInStrict = false;
        try {
          await this._uploadResumable(job);
        } catch (err) {
          this.state.log(`[PC Upload] Error on ${baseOf(job.drivePath)}: ${err.message}`);
          if (this.strictOrder && !err.cancelled) {
            failedInStrict = true;
            this.state.log(`[Strict Order] Stopped queue at "${baseOf(job.drivePath)}" to preserve upload order.`);
          }
        }
        if (failedInStrict) break;
        this.queue.shift();
        if (this.activeBatch) {
          this.activeBatch.doneFiles++;
          this.activeBatch.doneBytes += Number(job.size) || 0;
          this.activeBatch.activeFileBytes = 0;
        }
        this._saveQueue();
        if (job.cleanupDir && !this.queue.some((q) => q.cleanupDir === job.cleanupDir)) {
          fs.promises.rm(job.cleanupDir, { recursive: true, force: true }).catch(() => {});
        }
        this.state.emitThrottled();
      }
    } finally {
      this.working = false;
      if (!this.queue.length) this.activeBatch = null;
      this.state.emitThrottled();
    }
  }

  async _uploadResumable({ localPath, drivePath, size }) {
    const state = this.state;
    const tg = state.tg;
    const store = state.resumable;
    const fileName = baseOf(drivePath);

    if (!fs.existsSync(localPath)) {
      throw new Error(`Source file no longer exists: ${localPath}`);
    }
    const realSize = fs.statSync(localPath).size;
    size = realSize;

    const encryptKey = state.config.data.encryptUploads && tg.masterKey ? tg.masterKey : null;
    const fingerprint = computeFileFingerprint(localPath, size);

    // 1. Content-hash duplicate detection + instant zero-bandwidth server-side copy!
    if (!encryptKey) {
      const existingAtPath = state.index.get(drivePath);
      if (existingAtPath && existingAtPath.type === 'file' && existingAtPath.size === size && existingAtPath.fp === fingerprint) {
        this.dedupCount++;
        state.sessionStats.skipped++;
        state.log(`[Dedup] Skipped identical file already at ${drivePath} (0 B uploaded).`);
        return;
      }
      const dup = state.index.findByFingerprint(size, fingerprint);
      if (dup && dup.path !== drivePath) {
        state.index.putFile(drivePath, {
          size: dup.size,
          plainSize: dup.size,
          parts: dup.parts.map((p) => ({ ...p })),
          mime: dup.mime || detectCategory(fileName),
          encrypted: false,
          mtime: Date.now(),
          fp: fingerprint,
        });
        state.scheduleBackup();
        this.dedupCount++;
        state.sessionStats.skipped++;
        state.log(`[Dedup] Instant copy "${fileName}" from ${dup.path} (0 B uploaded, shared Telegram ref).`);
        return;
      }
    }

    const partSizeMB = Math.max(10, Math.min(3900, Number(state.config.data.partSizeMB) || 512));
    const maxPartBytes = partSizeMB * 1024 * 1024;
    const limits = computePartLimits(size, maxPartBytes);

    // 2. Check existing split-part manifest for resume
    const match = store.match(drivePath, fingerprint, size, maxPartBytes);
    if (!match.resume && match.staleParts.length) {
      state.log(`[Resume] Fingerprint changed for ${fileName}; cleaning ${match.staleParts.length} stale part(s).`);
      await state.deleteOrphans(match.staleParts).catch(() => {});
    }

    const donePartsMap = match.resume ? (match.entry.parts || {}) : {};
    const alreadyDoneCount = Object.keys(donePartsMap).length;
    if (alreadyDoneCount > 0) {
      state.log(`[Resume] Resuming "${fileName}" — skipping ${alreadyDoneCount}/${limits.length} completed split part(s)!`);
    }

    const id = 'pc_' + crypto.randomBytes(6).toString('hex');
    let cancelled = false;
    let paused = false;
    let currentStream = null;
    const startedAt = Date.now();
    let bytesDoneBase = 0;
    for (const lim of limits) {
      if (donePartsMap[String(lim.index)]) bytesDoneBase += lim.size;
    }

    const tr = {
      id,
      type: 'upload',
      name: fileName,
      done: bytesDoneBase,
      total: size,
      speed: 0,
      resumedFrom: alreadyDoneCount > 0 ? alreadyDoneCount : 0,
      partsTotal: limits.length,
      partCurrent: alreadyDoneCount + 1,
      partTotal: limits.length,
      startedAt,
      status: 'active',
      paused: false,
      cancellable: true,
      pausable: true,
    };
    state.transfers.set(id, tr);

    const pauseCtrl = {
      pause: () => {
        paused = true;
        tr.paused = true;
        tr.status = 'paused';
        if (currentStream) currentStream.pause();
      },
      resume: () => {
        paused = false;
        tr.paused = false;
        tr.status = 'active';
        if (currentStream) currentStream.resume();
      },
    };
    this.pauseHandlers.set(id, pauseCtrl);
    state.abortHandlers.set(id, () => {
      cancelled = true;
      if (currentStream) currentStream.abort();
    });
    state.emitThrottled();

    const finalParts = [];
    const manifestMeta = { fingerprint, size, partSize: maxPartBytes, totalParts: limits.length, encrypted: !!encryptKey, mime: detectCategory(fileName) };

    try {
      for (const lim of limits) {
        if (cancelled) {
          const e = new Error('Upload cancelled');
          e.cancelled = true;
          throw e;
        }
        const cached = donePartsMap[String(lim.index)];
        if (cached && cached.msgId) {
          finalParts.push(cached);
          continue;
        }
        tr.partCurrent = lim.index + 1;

        while (paused && !cancelled) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (cancelled) {
          const e = new Error('Upload cancelled');
          e.cancelled = true;
          throw e;
        }

        if (typeof tg.waitForFloodCooldown === 'function') {
          await tg.waitForFloodCooldown();
        }

        const partName = limits.length > 1
          ? `${fileName}.part${String(lim.index + 1).padStart(3, '0')}`
          : fileName;

        // 3. Upload this split part with 512 KiB mid-file resume (automatic clean retry if fileId expired on Telegram)
        let partResult = null;
        for (let tryMode = 0; tryMode < 2; tryMode++) {
          const savedSession = (tryMode === 0 && lim.size > 10 * 1024 * 1024 && !encryptKey)
            ? store.getChunkSession(drivePath, fingerprint, size, maxPartBytes, lim.index)
            : null;
          if (savedSession && savedSession.doneParts.size > 0) {
            state.log(`[Resume] Mid-file resume on "${partName}": skipping ${savedSession.doneParts.size} already-confirmed 512 KiB chunk(s)!`);
          }

          const resumeState = (!encryptKey && lim.size > 10 * 1024 * 1024)
            ? {
                fileId: savedSession ? savedSession.fileId : null,
                doneParts: savedSession ? savedSession.doneParts : new Set(),
                onChunkDone: (chunkIdx) => store.recordChunkDone(drivePath, lim.index, chunkIdx),
              }
            : null;

          const up = tg.createUploadStream({
            name: partName,
            size: lim.size,
            encryptKey,
            resumeState,
            onProgress: (sent) => {
              const doneNow = Math.min(size, bytesDoneBase + sent);
              const elapsed = Math.max(0.5, (Date.now() - startedAt) / 1000);
              tr.done = doneNow;
              if (this.activeBatch) this.activeBatch.activeFileBytes = doneNow;
              tr.speed = paused ? 0 : Math.round(Math.max(0, doneNow - bytesDoneBase) / elapsed);
              state.emitThrottled();
            },
          });
          currentStream = up;
          if (paused) up.pause();
          if (resumeState) {
            store.initChunkSession(drivePath, manifestMeta, lim.index, up.getFileId());
          }

          try {
            const rs = fs.createReadStream(localPath, {
              start: lim.offset,
              end: lim.offset + lim.size - 1,
              highWaterMark: UP_PART,
            });
            for await (const chunk of rs) {
              while (paused && !cancelled) {
                await new Promise((r) => setTimeout(r, 250));
              }
              if (cancelled) {
                up.abort();
                const e = new Error('Upload cancelled');
                e.cancelled = true;
                throw e;
              }
              await up.write(chunk);
            }
            const caption = limits.length > 1 ? `${fileName} (${lim.index + 1}/${limits.length})` : fileName;
            partResult = await up.finish(caption);
            break;
          } catch (err) {
            store.flush();
            if (cancelled || err.cancelled) throw err;
            if (tryMode === 0 && savedSession) {
              state.log(`[Resume] Saved Telegram session expired for "${partName}", retrying part fresh...`);
              store.clearChunkSession(drivePath, lim.index);
              continue;
            }
            throw err;
          }
        }

        const partMeta = {
          msgId: partResult.msgId,
          size: partResult.size,
          plainSize: lim.size,
          ...(partResult.thumb ? { thumb: partResult.thumb } : {}),
        };
        store.recordPart(drivePath, manifestMeta, lim.index, partMeta);
        finalParts.push(partMeta);
        bytesDoneBase += lim.size;
        tr.done = bytesDoneBase;
        state.emitThrottled();
      }

      const totalWire = finalParts.reduce((s, p) => s + (p.size || 0), 0);
      state.index.putFile(drivePath, {
        size: totalWire,
        plainSize: size,
        parts: finalParts,
        encrypted: !!encryptKey,
        mtime: Date.now(),
        fp: fingerprint,
      });
      store.complete(drivePath);
      state.scheduleBackup();
      state.sessionStats.uploaded++;
      state.sessionStats.bytes += size;

      if (typeof tg.logUploadSpeed === 'function') {
        tg.logUploadSpeed(fileName, size, Date.now() - startedAt);
      }
    } catch (err) {
      store.flush();
      if (cancelled) {
        state.log(`[PC Upload] Cancelled "${fileName}" — confirmed parts kept for resume.`);
      } else {
        state.log(`[PC Upload] Failed "${fileName}" (${err.message}) — confirmed parts kept for resume!`);
      }
      throw err;
    } finally {
      this.pauseHandlers.delete(id);
      state.transfers.delete(id);
      state.abortHandlers.delete(id);
      state.emitThrottled();
    }
  }
}

module.exports = { PcUploadManager, findVlcPath, openInVlc, runPowerShellPicker };
