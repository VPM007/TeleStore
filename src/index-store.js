'use strict';
/**
 * TeleStore Virtual Filesystem Index
 *
 * Fast in-memory Map-backed filesystem tree persisted atomically to disk
 * (indice.json) and synced to the private Telegram storage channel.
 *
 * Features:
 *  - O(1) lookup, fast directory listing, instant substring/category search
 *  - Full multi-part file metadata (supports files > 2 GB split into parts)
 *  - Safe move/rename/copy/delete returning orphaned Telegram message refs
 *  - 3-way merge for multi-device sync without losing changes
 *  - Compatible with Tele2Drive's index JSON structure
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteSync } = require('./config-store');

function norm(p) {
  let s = String(p || '/').replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  // Prevent path traversal segments
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

function parentOf(p) {
  const n = norm(p);
  if (n === '/') return '/';
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
}

function baseOf(p) {
  const n = norm(p);
  if (n === '/') return '';
  return n.slice(n.lastIndexOf('/') + 1);
}

function partTag(part) {
  if (part && typeof part === 'object') {
    const prefix = part.chat ? `${part.chat.type}:${part.chat.id || 'self'}` : 'main';
    return `${prefix}:${part.msgId}`;
  }
  return `main:${part}`;
}

function detectCategory(fileName) {
  const ext = path.extname(fileName || '').toLowerCase();
  if (/^\.(jpe?g|png|gif|webp|bmp|heic|heif|svg|avif|tiff?|ico)$/.test(ext)) return 'photos';
  if (/^\.(mp4|mkv|mov|avi|wmv|webm|m4v|3gp|flv|ts)$/.test(ext)) return 'videos';
  if (/^\.(mp3|m4a|flac|wav|ogg|opus|aac|wma)$/.test(ext)) return 'music';
  if (/^\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|epub|odt|ods|odp)$/.test(ext)) return 'documents';
  if (/^\.(zip|rar|7z|tar|gz|bz2|xz|iso)$/.test(ext)) return 'archives';
  if (/^\.(exe|msi|apk|dmg|deb|rpm|bat|ps1|sh)$/.test(ext)) return 'programs';
  return 'other';
}

const DEFAULT_FOLDERS = ['/Photos', '/Videos', '/Music', '/Documents', '/Archives', '/Other'];

class IndexStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.nodes = new Map();
    this.meta = {};
    this.rev = 0;
    this.onChange = () => {};
    this._saveTimer = null;
    this._saving = false;
    this._saveDirty = false;
    this._statsCache = null;
    this._statsRev = -1;
    this._folderSizesCache = null;
    this._folderSizesRev = -1;
    this._reset();
  }

  _reset() {
    this.nodes.clear();
    this.rev = 0;
    this.meta = { app: 'telestore', createdAt: Date.now() };
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    for (const d of DEFAULT_FOLDERS) {
      this.nodes.set(d, { path: d, type: 'dir', mtime: now, ctime: now });
    }
  }

  load() {
    for (const f of [this.filePath, this.filePath + '.bak']) {
      try {
        const raw = fs.readFileSync(f, 'utf8');
        const json = JSON.parse(raw);
        this.fromJSON(json);
        return true;
      } catch (e) {
        if (e.code !== 'ENOENT') continue;
      }
    }
    return false;
  }

  toJSON() {
    return {
      v: 2,
      app: this.meta.app || 'telestore',
      rev: this.rev,
      meta: this.meta,
      nodes: [...this.nodes.values()],
    };
  }

  fromJSON(json) {
    if (!json || typeof json !== 'object') return;
    this.nodes.clear();
    this.rev = Number(json.rev) || 0;
    this.meta = json.meta && typeof json.meta === 'object' ? { ...json.meta } : { app: json.app || 'telestore' };
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });

    // Accept both TeleStore array format and Tele2Drive nodes format
    const list = Array.isArray(json.nodes)
      ? json.nodes
      : json.nodes && typeof json.nodes === 'object'
        ? Object.values(json.nodes)
        : [];
    for (const n of list) {
      if (!n || !n.path) continue;
      const np = norm(n.path);
      if (np === '/') {
        this.nodes.set('/', { ...n, path: '/', type: 'dir' });
      } else {
        this.nodes.set(np, { ...n, path: np });
      }
    }
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    this._saveDirty = false;
    const txt = JSON.stringify(this.toJSON());
    atomicWriteSync(this.filePath, txt);
    try {
      atomicWriteSync(this.filePath + '.bak', txt);
    } catch {}
  }

  /** Non-blocking async disk save so large indexes (10k+ files) NEVER freeze the UI/event loop! */
  async _saveAsync() {
    if (this._saving) {
      this._saveDirty = true;
      return;
    }
    this._saving = true;
    this._saveDirty = false;
    try {
      const txt = JSON.stringify(this.toJSON());
      const tmp = `${this.filePath}.tmp.${process.pid}`;
      await fs.promises.writeFile(tmp, txt, 'utf8');
      await fs.promises.rename(tmp, this.filePath);
      try {
        const tmpBak = `${this.filePath}.bak.tmp.${process.pid}`;
        await fs.promises.writeFile(tmpBak, txt, 'utf8');
        await fs.promises.rename(tmpBak, this.filePath + '.bak');
      } catch {}
    } catch {} finally {
      this._saving = false;
      if (this._saveDirty) {
        this._saveDirty = false;
        this._saveAsync().catch(() => {});
      }
    }
  }

  changed() {
    this.rev++;
    this._statsRev = -1;
    this._folderSizesRev = -1;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._saveAsync().catch(() => {});
    }, 1500);
    if (this._saveTimer.unref) this._saveTimer.unref();
    try {
      this.onChange();
    } catch {}
  }

  get(p) {
    return this.nodes.get(norm(p)) || null;
  }

  list(dirPath, { includePrivate = false } = {}) {
    const dir = norm(dirPath);
    const prefix = dir === '/' ? '/' : dir + '/';
    const allowPrivate = includePrivate || isPrivateVaultPath(dir);
    const out = [];
    for (const node of this.nodes.values()) {
      if (node.path === dir || node.trashedAt) continue;
      if (!allowPrivate && isPrivateVaultPath(node.path)) continue; // Zero Private Vault leaks!
      if (!node.path.startsWith(prefix)) continue;
      const rest = node.path.slice(prefix.length);
      if (!rest.includes('/')) out.push(node);
    }
    out.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return baseOf(a.path).localeCompare(baseOf(b.path), undefined, { numeric: true, sensitivity: 'base' });
    });
    return out;
  }

  search(query, { category, starredOnly, limit = 200, includePrivate = false } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const out = [];
    for (const node of this.nodes.values()) {
      if (node.path === '/' || node.trashedAt) continue;
      if (!includePrivate && isPrivateVaultPath(node.path)) continue; // Zero Private Vault leaks!
      if (starredOnly && !node.starred) continue;
      if (category && category !== 'all') {
        if (node.type === 'dir') continue;
        if (detectCategory(baseOf(node.path)) !== category) continue;
      }
      if (q && !baseOf(node.path).toLowerCase().includes(q) && !node.path.toLowerCase().includes(q)) continue;
      out.push(node);
      if (out.length >= limit) break;
    }
    out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    return out;
  }

  recent(limit = 50) {
    const clearedAt = Number(this.meta.recentClearedAt) || 0;
    const files = [];
    for (const node of this.nodes.values()) {
      if (node.type !== 'file' || node.trashedAt) continue;
      if (isPrivateVaultPath(node.path)) continue; // Zero Private Vault leaks!
      const ts = Number(node.lastAccessed) || 0;
      if (clearedAt > 0 && ts <= clearedAt) continue;
      if (ts > 0 || clearedAt === 0) files.push(node);
    }
    files.sort((a, b) => (b.lastAccessed || b.mtime || 0) - (a.lastAccessed || a.mtime || 0));
    return files.slice(0, limit);
  }

  clearRecent() {
    for (const node of this.nodes.values()) {
      if (node.lastAccessed) delete node.lastAccessed;
    }
    this.meta.recentClearedAt = Date.now();
    this.changed();
  }

  /**
   * Instant zero-bandwidth metadata copy (file OR entire folder tree).
   * Shares existing Telegram message refs — deletion-safe via usedTags().
   */
  copy(fromPath, toPath) {
    const src = norm(fromPath);
    const dst = norm(toPath);
    if (src === '/' || dst === '/' || src === dst) {
      throw new Error('Invalid copy destination.');
    }
    const srcNode = this.get(src);
    if (!srcNode) throw new Error('Source not found.');
    if (srcNode.type === 'dir' && dst.startsWith(src + '/')) {
      throw new Error('Cannot copy a folder into itself.');
    }
    const now = Date.now();
    if (srcNode.type === 'file') {
      this.mkdirp(parentOf(dst));
      this.nodes.set(dst, {
        ...srcNode,
        path: dst,
        parts: Array.isArray(srcNode.parts) ? srcNode.parts.map((pt) => ({ ...pt })) : [],
        ctime: now,
        mtime: now,
      });
      this.changed();
      return 1;
    }
    const prefix = src + '/';
    const toClone = [];
    for (const [k, v] of this.nodes.entries()) {
      if (k === src || k.startsWith(prefix)) toClone.push([k, v]);
    }
    this.mkdirp(dst);
    let count = 0;
    for (const [k, v] of toClone) {
      const target = k === src ? dst : norm(dst + k.slice(src.length));
      if (v.type === 'dir') {
        this.mkdirp(target);
      } else {
        this.mkdirp(parentOf(target));
        this.nodes.set(target, {
          ...v,
          path: target,
          parts: Array.isArray(v.parts) ? v.parts.map((pt) => ({ ...pt })) : [],
          ctime: now,
          mtime: now,
        });
        count++;
      }
    }
    this.changed();
    return count;
  }

  touchAccessed(nodePath) {
    if (isPrivateVaultPath(nodePath)) return; // Never record Private Vault items in Recent!
    const node = this.get(nodePath);
    if (!node || node.type !== 'file') return;
    const now = Date.now();
    if (node.lastAccessed && now - node.lastAccessed < 15000) return; // Avoid rewrite churn
    node.lastAccessed = now;
    this.changed();
  }

  collectFilesUnder(dirPath) {
    const dir = norm(dirPath);
    const prefix = dir === '/' ? '/' : dir + '/';
    const out = [];
    for (const node of this.nodes.values()) {
      if (node.type !== 'file' || node.trashedAt) continue;
      if (node.path === dir || node.path.startsWith(prefix)) {
        out.push(node);
      }
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  /** Single-pass cached folder byte-size map (excludes Private Vault on public views!). */
  folderSizes({ includePrivate = false } = {}) {
    if (!includePrivate && this._folderSizesRev === this.rev && this._folderSizesCache) {
      return this._folderSizesCache;
    }
    const map = new Map();
    for (const node of this.nodes.values()) {
      if (node.type !== 'file' || node.trashedAt) continue;
      if (!includePrivate && isPrivateVaultPath(node.path)) continue;
      const sz = Number(node.size) || 0;
      let cur = parentOf(node.path);
      while (cur && cur !== '/') {
        map.set(cur, (map.get(cur) || 0) + sz);
        cur = parentOf(cur);
      }
      map.set('/', (map.get('/') || 0) + sz);
    }
    if (!includePrivate) {
      this._folderSizesCache = map;
      this._folderSizesRev = this.rev;
    }
    return map;
  }

  /** Total recursive byte size of all non-trashed files inside a folder. */
  folderSize(dirPath, { includePrivate = false } = {}) {
    const dir = norm(dirPath);
    if (!includePrivate && isPrivateVaultPath(dir)) return 0; // Always report 0 B externally!
    return this.folderSizes({ includePrivate: includePrivate || isPrivateVaultPath(dir) }).get(dir) || 0;
  }

  /** Soft delete: move file or folder to Recycle Bin (keeps files safe on Telegram!). */
  trash(targetPath) {
    const np = norm(targetPath);
    if (np === '/') {
      const err = new Error('Cannot delete root directory');
      err.code = 'EPERM';
      throw err;
    }
    const node = this.nodes.get(np);
    if (!node) return false;
    const now = Date.now();
    if (node.type === 'file') {
      node.trashedAt = now;
    } else {
      const prefix = np + '/';
      for (const [k, n] of this.nodes.entries()) {
        if (k === np || k.startsWith(prefix)) n.trashedAt = now;
      }
    }
    this.changed();
    return true;
  }

  /** List top-level items currently in Recycle Bin (never leaks Private Vault!). */
  trashList() {
    const trashed = [];
    for (const n of this.nodes.values()) {
      if (n.path === '/' || !n.trashedAt) continue;
      if (isPrivateVaultPath(n.path)) continue;
      const par = this.nodes.get(parentOf(n.path));
      if (!par || !par.trashedAt) trashed.push(n);
    }
    trashed.sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0));
    return trashed;
  }

  /** Restore a file or folder (and its children) from Recycle Bin. */
  restore(targetPath) {
    const np = norm(targetPath);
    const node = this.nodes.get(np);
    if (!node) return false;
    if (node.type === 'file') {
      delete node.trashedAt;
    } else {
      const prefix = np + '/';
      for (const [k, n] of this.nodes.entries()) {
        if (k === np || k.startsWith(prefix)) delete n.trashedAt;
      }
    }
    // Ensure parent chain is not marked trashed
    let cur = parentOf(np);
    while (cur !== '/') {
      const par = this.nodes.get(cur);
      if (par && par.trashedAt) delete par.trashedAt;
      cur = parentOf(cur);
    }
    this.changed();
    return true;
  }

  /** Permanently delete everything in Recycle Bin and return orphaned Telegram parts. */
  emptyTrash() {
    const removedParts = [];
    for (const [k, n] of [...this.nodes.entries()]) {
      if (k === '/' || !n.trashedAt) continue;
      if (n.type === 'file') removedParts.push(...(n.parts || []));
      this.nodes.delete(k);
    }
    if (removedParts.length || true) this.changed();
    return removedParts;
  }

  mkdir(dirPath) {
    const np = norm(dirPath);
    if (this.nodes.has(np)) {
      const err = new Error(`Already exists: ${np}`);
      err.code = 'EEXIST';
      throw err;
    }
    const par = this.nodes.get(parentOf(np));
    if (!par || par.type !== 'dir') {
      const err = new Error(`Parent folder does not exist: ${parentOf(np)}`);
      err.code = 'ENOTDIR';
      throw err;
    }
    const now = Date.now();
    const node = { path: np, type: 'dir', mtime: now, ctime: now };
    this.nodes.set(np, node);
    this.changed();
    return node;
  }

  mkdirp(dirPath) {
    const np = norm(dirPath);
    if (np === '/') return this.nodes.get('/');
    const segs = np.split('/').filter(Boolean);
    let cur = '';
    let added = false;
    const now = Date.now();
    for (const s of segs) {
      cur += '/' + s;
      if (!this.nodes.has(cur)) {
        this.nodes.set(cur, { path: cur, type: 'dir', mtime: now, ctime: now });
        added = true;
      } else if (this.nodes.get(cur).type !== 'dir') {
        const err = new Error(`Not a directory: ${cur}`);
        err.code = 'ENOTDIR';
        throw err;
      }
    }
    if (added) this.changed();
    return this.nodes.get(np);
  }

  putFile(filePath, { size, parts, mime, encrypted, starred, mtime, plainSize, fp }) {
    const np = norm(filePath);
    if (np === '/') {
      const err = new Error('Cannot overwrite root directory');
      err.code = 'EISDIR';
      throw err;
    }
    this.mkdirp(parentOf(np));
    const existing = this.nodes.get(np);
    if (existing && existing.type === 'dir') {
      const err = new Error(`Cannot overwrite directory: ${np}`);
      err.code = 'EISDIR';
      throw err;
    }
    const oldParts = existing && Array.isArray(existing.parts) ? existing.parts : [];
    const now = Date.now();
    const node = {
      path: np,
      type: 'file',
      size: Number(plainSize ?? size) || 0,
      parts: Array.isArray(parts) ? parts : [],
      mime: mime || '',
      encrypted: !!encrypted,
      starred: starred !== undefined ? !!starred : !!(existing && existing.starred),
      ctime: existing ? existing.ctime || now : now,
      mtime: mtime || now,
      ...(fp ? { fp: String(fp) } : (existing && existing.fp ? { fp: existing.fp } : {})),
    };
    this.nodes.set(np, node);
    this.changed();
    return oldParts;
  }

  /** Fast duplicate lookup by exact byte size + SHA-256 head/tail fingerprint. */
  findByFingerprint(size, fp) {
    if (!fp || !Number.isFinite(size)) return null;
    for (const n of this.nodes.values()) {
      if (n.type === 'file' && !n.encrypted && n.size === size && n.fp === fp && Array.isArray(n.parts) && n.parts.length > 0) {
        return n;
      }
    }
    return null;
  }

  toggleStar(nodePath) {
    const node = this.get(nodePath);
    if (!node || node.path === '/') {
      const err = new Error('Item not found');
      err.code = 'ENOENT';
      throw err;
    }
    node.starred = !node.starred;
    this.changed();
    return node;
  }

  remove(targetPath) {
    const np = norm(targetPath);
    if (np === '/') {
      const err = new Error('Cannot delete root directory');
      err.code = 'EPERM';
      throw err;
    }
    const node = this.nodes.get(np);
    if (!node) return [];
    const removedParts = [];
    if (node.type === 'file') {
      removedParts.push(...(node.parts || []));
      this.nodes.delete(np);
    } else {
      const prefix = np + '/';
      for (const [k, n] of [...this.nodes.entries()]) {
        if (k === np || k.startsWith(prefix)) {
          if (n.type === 'file') removedParts.push(...(n.parts || []));
          this.nodes.delete(k);
        }
      }
    }
    this.changed();
    return removedParts;
  }

  move(srcPath, destPath, overwrite = true) {
    const src = norm(srcPath);
    const dst = norm(destPath);
    if (src === '/' || dst === '/') {
      const err = new Error('Cannot move root directory');
      err.code = 'EPERM';
      throw err;
    }
    if (src === dst) return [];
    const node = this.nodes.get(src);
    if (!node) {
      const err = new Error(`Not found: ${src}`);
      err.code = 'ENOENT';
      throw err;
    }
    if (node.type === 'dir' && dst.startsWith(src + '/')) {
      const err = new Error('Cannot move a folder into itself');
      err.code = 'EINVAL';
      throw err;
    }
    let removedParts = [];
    const existingDst = this.nodes.get(dst);
    if (existingDst) {
      if (!overwrite) {
        const err = new Error(`Destination already exists: ${dst}`);
        err.code = 'EEXIST';
        throw err;
      }
      removedParts = this.remove(dst);
    }
    this.mkdirp(parentOf(dst));
    const now = Date.now();
    if (node.type === 'file') {
      this.nodes.delete(src);
      this.nodes.set(dst, { ...node, path: dst, mtime: now });
    } else {
      const prefix = src + '/';
      for (const [k, n] of [...this.nodes.entries()]) {
        if (k === src) {
          this.nodes.delete(k);
          this.nodes.set(dst, { ...n, path: dst, mtime: now });
        } else if (k.startsWith(prefix)) {
          const newPath = dst + k.slice(src.length);
          this.nodes.delete(k);
          this.nodes.set(newPath, { ...n, path: newPath });
        }
      }
    }
    this.changed();
    return removedParts;
  }

  copy(srcPath, destPath, overwrite = true) {
    const src = norm(srcPath);
    const dst = norm(destPath);
    const node = this.nodes.get(src);
    if (!node) {
      const err = new Error(`Not found: ${src}`);
      err.code = 'ENOENT';
      throw err;
    }
    if (src === dst) return [];
    let removedParts = [];
    if (this.nodes.has(dst)) {
      if (!overwrite) {
        const err = new Error(`Destination already exists: ${dst}`);
        err.code = 'EEXIST';
        throw err;
      }
      removedParts = this.remove(dst);
    }
    this.mkdirp(parentOf(dst));
    const now = Date.now();
    if (node.type === 'file') {
      this.nodes.set(dst, { ...node, path: dst, parts: node.parts.map((p) => ({ ...p })), ctime: now, mtime: now });
    } else {
      const prefix = src + '/';
      for (const [k, n] of [...this.nodes.entries()]) {
        if (k === src) {
          this.nodes.set(dst, { ...n, path: dst, ctime: now, mtime: now });
        } else if (k.startsWith(prefix)) {
          const newPath = dst + k.slice(src.length);
          this.nodes.set(newPath, {
            ...n,
            path: newPath,
            parts: n.parts ? n.parts.map((p) => ({ ...p })) : undefined,
            ctime: now,
          });
        }
      }
    }
    this.changed();
    return removedParts;
  }

  usedTags() {
    const set = new Set();
    for (const n of this.nodes.values()) {
      if (n.type === 'file') {
        for (const pt of n.parts || []) set.add(partTag(pt));
      }
    }
    return set;
  }

  stats() {
    if (this._statsRev === this.rev && this._statsCache) return this._statsCache;
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    let encryptedFiles = 0;
    const byCategory = { photos: 0, videos: 0, music: 0, documents: 0, archives: 0, programs: 0, other: 0 };
    let trashCount = 0;
    for (const n of this.nodes.values()) {
      if (n.path === '/') continue;
      if (isPrivateVaultPath(n.path)) continue; // Zero Private Vault bytes, folders, or files leaked publicly!
      if (n.trashedAt) {
        trashCount++;
        continue;
      }
      if (n.type === 'dir') {
        dirs++;
      } else {
        files++;
        bytes += Number(n.size) || 0;
        if (n.encrypted || (n.parts || []).some((p) => p && p.enc)) encryptedFiles++;
        const cat = detectCategory(baseOf(n.path));
        byCategory[cat] = (byCategory[cat] || 0) + 1;
      }
    }
    const res = { files, dirs, bytes, encryptedFiles, trashCount, byCategory };
    this._statsCache = res;
    this._statsRev = this.rev;
    return res;
  }
}

/**
 * 3-way merge between base (last synced), local, and remote index snapshots.
 * Preserves additions, updates (newer mtime wins), and explicit deletions.
 */
function mergeIndices(baseJson, localJson, remoteJson) {
  const toMap = (j) => {
    const m = new Map();
    if (!j || !Array.isArray(j.nodes)) return m;
    for (const n of j.nodes) if (n && n.path) m.set(norm(n.path), n);
    return m;
  };
  const base = toMap(baseJson);
  const local = toMap(localJson);
  const remote = toMap(remoteJson);
  const allPaths = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
  const merged = new Map();
  let sameAsRemote = true;

  for (const p of allPaths) {
    if (p === '/') {
      merged.set('/', { path: '/', type: 'dir', mtime: Date.now(), ctime: Date.now() });
      continue;
    }
    const b = base.get(p);
    const l = local.get(p);
    const r = remote.get(p);

    if (l && r) {
      const winner = (r.mtime || 0) >= (l.mtime || 0) ? r : l;
      merged.set(p, winner);
      if (winner !== r) sameAsRemote = false;
    } else if (l && !r) {
      if (!b) {
        merged.set(p, l); // added locally
        sameAsRemote = false;
      } else if ((l.mtime || 0) > (b.mtime || 0)) {
        merged.set(p, l); // modified locally after deletion
        sameAsRemote = false;
      }
      // else deleted remotely
    } else if (!l && r) {
      if (!b) {
        merged.set(p, r); // added remotely
      } else if ((r.mtime || 0) > (b.mtime || 0)) {
        merged.set(p, r); // modified remotely after local delete
      } else {
        sameAsRemote = false; // deleted locally
      }
    }
  }

  const rev = Math.max(Number(localJson?.rev) || 0, Number(remoteJson?.rev) || 0) + (sameAsRemote ? 0 : 1);
  const meta = { ...(remoteJson?.meta || {}), ...(localJson?.meta || {}) };
  if (remoteJson?.meta?.vault && !localJson?.meta?.vault) meta.vault = remoteJson.meta.vault;

  return {
    sameAsRemote,
    json: { v: 2, app: 'telestore', rev, meta, nodes: [...merged.values()] },
  };
}

const PRIVATE_VAULT_ROOT = '/Private Vault';

function isPrivateVaultPath(p) {
  const n = norm(p || '/');
  return n === PRIVATE_VAULT_ROOT || n.startsWith(PRIVATE_VAULT_ROOT + '/');
}

function hashVaultPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(password), salt, 100000, 32, 'sha256').toString('hex');
  return { algo: 'pbkdf2-sha256', iter: 100000, salt, hash };
}

function verifyVaultPassword(password, vaultObj) {
  if (!vaultObj || !vaultObj.salt || !vaultObj.hash) return false;
  const iter = Number(vaultObj.iter) || 100000;
  const candidate = crypto.pbkdf2Sync(String(password), String(vaultObj.salt), iter, 32, 'sha256');
  const expected = Buffer.from(String(vaultObj.hash), 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

module.exports = {
  IndexStore, norm, parentOf, baseOf, partTag, detectCategory, mergeIndices, DEFAULT_FOLDERS,
  PRIVATE_VAULT_ROOT, isPrivateVaultPath, hashVaultPassword, verifyVaultPassword,
};
