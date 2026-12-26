'use strict';
/**
 * TeleStore Crash-Resilient Resumable Upload Tracker
 *
 * Saves completed part metadata atomically to <dataDir>/partial-uploads.json
 * after EVERY uploaded part. If the PC crashes, internet drops, or TeleStore
 * closes on Part 3 of a 3-part file:
 *  - Re-uploading the EXACT same file (same path/size/fingerprint) SKIPS Parts 1 & 2
 *    and immediately resumes at Part 3.
 *  - Uploading a DIFFERENT file with the same name & size detects the fingerprint
 *    mismatch, deletes the stale incomplete parts from Telegram, and starts fresh.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SAMPLE_BYTES = 64 * 1024; // 64 KiB head + 64 KiB tail fingerprint (instant even on 20 GB files)
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // Telegram retains unfinished MTProto upload parts for ~12h

function computeFileFingerprint(localPath, size) {
  const hash = crypto.createHash('sha256');
  hash.update(`size:${size}:`);
  const fd = fs.openSync(localPath, 'r');
  try {
    const headLen = Math.min(SAMPLE_BYTES, size);
    if (headLen > 0) {
      const head = Buffer.allocUnsafe(headLen);
      fs.readSync(fd, head, 0, headLen, 0);
      hash.update(head);
    }
    if (size > SAMPLE_BYTES) {
      const tailLen = Math.min(SAMPLE_BYTES, size - SAMPLE_BYTES);
      const tail = Buffer.allocUnsafe(tailLen);
      fs.readSync(fd, tail, 0, tailLen, size - tailLen);
      hash.update(tail);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').slice(0, 32);
}

class ResumableUploadStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'partial-uploads.json');
    this.entries = {}; // drivePath -> { fingerprint, size, partSize, totalParts, parts, mtproto: { [partIdx]: { fileId, done: [], at } }, updatedAt }
    this._saveTimer = null;
    this._load();
  }

  _saveThrottled() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._save();
    }, 2000);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._save();
  }

  getChunkSession(drivePath, fingerprint, size, partSize, partIdx) {
    const e = this.entries[drivePath];
    if (!e || e.fingerprint !== fingerprint || e.size !== size || e.partSize !== partSize) return null;
    const s = e.mtproto && e.mtproto[String(partIdx)];
    if (!s || !s.fileId || (Date.now() - (s.at || 0)) > SESSION_MAX_AGE_MS) return null;
    return { fileId: s.fileId, doneParts: new Set(Array.isArray(s.done) ? s.done : []) };
  }

  initChunkSession(drivePath, meta, partIdx, fileId) {
    if (!this.entries[drivePath]) {
      this.entries[drivePath] = {
        fingerprint: meta.fingerprint,
        size: meta.size,
        partSize: meta.partSize,
        totalParts: meta.totalParts,
        encrypted: !!meta.encrypted,
        mime: meta.mime || 'application/octet-stream',
        parts: {},
        mtproto: {},
        updatedAt: Date.now(),
      };
    }
    if (!this.entries[drivePath].mtproto) this.entries[drivePath].mtproto = {};
    const key = String(partIdx);
    if (!this.entries[drivePath].mtproto[key] || this.entries[drivePath].mtproto[key].fileId !== fileId) {
      this.entries[drivePath].mtproto[key] = { fileId, done: [], at: Date.now() };
    }
    this.entries[drivePath].updatedAt = Date.now();
    this._save();
  }

  recordChunkDone(drivePath, partIdx, chunkIdx) {
    const e = this.entries[drivePath];
    if (!e || !e.mtproto || !e.mtproto[String(partIdx)]) return;
    const s = e.mtproto[String(partIdx)];
    if (!s.done.includes(chunkIdx)) s.done.push(chunkIdx);
    s.at = Date.now();
    e.updatedAt = Date.now();
    this._saveThrottled();
  }

  clearChunkSession(drivePath, partIdx) {
    const e = this.entries[drivePath];
    if (e && e.mtproto && e.mtproto[String(partIdx)]) {
      delete e.mtproto[String(partIdx)];
      this._save();
    }
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') this.entries = raw;
    } catch {
      this.entries = {};
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.entries, null, 2));
      fs.renameSync(tmp, this.file);
    } catch {}
  }

  get(drivePath) {
    return this.entries[drivePath] || null;
  }

  /**
   * Checks whether an existing partial upload matches this exact file.
   * Returns { resume: true, entry } OR { resume: false, staleParts: [...] }.
   */
  match(drivePath, fingerprint, size, partSize) {
    const e = this.entries[drivePath];
    if (!e) return { resume: false, staleParts: [] };
    if (e.fingerprint === fingerprint && e.size === size && e.partSize === partSize) {
      return { resume: true, entry: e };
    }
    const staleParts = Object.values(e.parts || {}).filter((p) => p && p.msgId);
    delete this.entries[drivePath];
    this._save();
    return { resume: false, staleParts };
  }

  recordPart(drivePath, { fingerprint, size, partSize, totalParts, encrypted, mime }, partIdx, partMeta) {
    if (!this.entries[drivePath]) {
      this.entries[drivePath] = {
        fingerprint,
        size,
        partSize,
        totalParts,
        encrypted: !!encrypted,
        mime: mime || 'application/octet-stream',
        parts: {},
        updatedAt: Date.now(),
      };
    }
    this.entries[drivePath].parts[String(partIdx)] = partMeta;
    if (this.entries[drivePath].mtproto) delete this.entries[drivePath].mtproto[String(partIdx)];
    this.entries[drivePath].updatedAt = Date.now();
    this._save();
  }

  complete(drivePath) {
    if (this.entries[drivePath]) {
      delete this.entries[drivePath];
      this._save();
    }
  }

  list() {
    return Object.entries(this.entries).map(([drivePath, e]) => ({
      drivePath,
      size: e.size,
      totalParts: e.totalParts,
      doneParts: Object.keys(e.parts || {}).length,
      partSize: e.partSize,
      updatedAt: e.updatedAt,
    }));
  }
}

module.exports = { ResumableUploadStore, computeFileFingerprint };
