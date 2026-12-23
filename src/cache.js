'use strict';
/**
 * TeleStore Disk LRU Cache
 *
 * Caches small file chunks (e.g., first 1 MiB of photos/videos/PDFs and
 * last 1 MiB of MP4/MKV for moov atoms) plus generated thumbnails on disk.
 * Makes browsing folders and opening previews feel instant like Google Drive.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LIMIT_BYTES = 1024 * 1024 * 1024; // 1 GiB

class DiskCache {
  constructor(dir, limitBytes = DEFAULT_LIMIT_BYTES) {
    this.dir = dir;
    this.limitBytes = Math.max(0, limitBytes);
    this.totalBytes = 0;
    this.items = new Map(); // filename -> { size, lastUsed }
    this.ready = this._scan();
  }

  async _scan() {
    if (!this.dir) return;
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      const entries = await fsp.readdir(this.dir);
      for (const name of entries) {
        if (!name.endsWith('.bin')) {
          fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
          continue;
        }
        try {
          const st = await fsp.stat(path.join(this.dir, name));
          this.items.set(name, { size: st.size, lastUsed: st.mtimeMs });
          this.totalBytes += st.size;
        } catch {}
      }
    } catch {}
  }

  _keyToName(key) {
    return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 40) + '.bin';
  }

  async get(key) {
    if (!this.dir || this.limitBytes <= 0) return null;
    await this.ready;
    const name = this._keyToName(key);
    const entry = this.items.get(name);
    if (!entry) return null;
    try {
      const buf = await fsp.readFile(path.join(this.dir, name));
      entry.lastUsed = Date.now();
      return buf;
    } catch {
      this.items.delete(name);
      this.totalBytes -= entry.size;
      return null;
    }
  }

  async set(key, buf) {
    if (!this.dir || this.limitBytes <= 0 || !buf || !buf.length) return;
    await this.ready;
    const name = this._keyToName(key);
    if (this.items.has(name)) return;
    const tmp = path.join(this.dir, `${name}.${process.pid}.tmp`);
    try {
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, path.join(this.dir, name));
      this.items.set(name, { size: buf.length, lastUsed: Date.now() });
      this.totalBytes += buf.length;
      if (this.totalBytes > this.limitBytes) {
        await this._evict();
      }
    } catch {
      fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async _evict() {
    const target = this.limitBytes * 0.85;
    const sorted = [...this.items.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [name, entry] of sorted) {
      if (this.totalBytes <= target) break;
      this.items.delete(name);
      this.totalBytes = Math.max(0, this.totalBytes - entry.size);
      await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    }
  }

  async clear() {
    await this.ready;
    const keys = [...this.items.keys()];
    this.items.clear();
    this.totalBytes = 0;
    for (const name of keys) {
      await fsp.rm(path.join(this.dir, name), { force: true }).catch(() => {});
    }
  }

  info() {
    return {
      files: this.items.size,
      bytes: this.totalBytes,
      limitBytes: this.limitBytes,
    };
  }
}

module.exports = { DiskCache, DEFAULT_LIMIT_BYTES };
