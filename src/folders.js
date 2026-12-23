'use strict';
/**
 * TeleStore Per-Folder Private Channel Manager
 *
 * Every top-level folder (e.g. /Photos Backup, /Videos, /Work) automatically gets
 * its own dedicated private Telegram broadcast channel (creator = you, 1 subscriber only!).
 *
 *  - Files inside /Photos Backup/... go strictly into the "Photos Backup" channel.
 *  - Files at root /... go into the main TeleStore Cloud channel.
 *  - Channel creation is serialized per folder name so uploading 100 files at once
 *    only ever creates ONE channel.
 *  - Mappings are persisted inside index.meta.pastas (compatible with Tele2Drive).
 */

const { norm } = require('./index-store');

function topLevelFolderOf(virtualPath) {
  const np = norm(virtualPath);
  if (np === '/') return null;
  const segs = np.split('/').filter(Boolean);
  if (segs.length < 2) return null; // file directly in root '/'
  return segs[0];
}

function topLevelDirName(dirPath) {
  const np = norm(dirPath);
  if (np === '/') return null;
  const segs = np.split('/').filter(Boolean);
  return segs.length === 1 ? segs[0] : null;
}

const DEVICE_PREFIX = 'PC'; // Distinguishes Windows PC channels from Mobile channels

function channelTitleForFolder(folderName) {
  const clean = String(folderName || '').trim();
  if (!clean) return DEVICE_PREFIX;
  if (/^(PC|Mobile)\s*-\s*/i.test(clean)) return clean;
  return `${DEVICE_PREFIX} - ${clean}`;
}

class FolderChannelManager {
  constructor(appState) {
    this.state = appState;
    this._inFlight = new Map(); // folderName.toLowerCase() -> Promise<ref>
  }

  _map() {
    this.state.index.meta.pastas = this.state.index.meta.pastas || {};
    return this.state.index.meta.pastas;
  }

  _keyOf(folderName) {
    return String(folderName || '').trim().toLowerCase();
  }

  /** Find existing saved channel ref for a top-level folder name, or null. */
  getSavedRef(folderName) {
    const k = this._keyOf(folderName);
    const map = this._map();
    for (const entry of Object.values(map)) {
      if (!entry || !entry.ref) continue;
      const entryTitle = this._keyOf(entry.title || '');
      const prefixed = this._keyOf(channelTitleForFolder(name));
      const entryPath = this._keyOf(String(entry.path || '').replace(/^\/+/, ''));
      if (entryTitle === k || entryTitle === prefixed || entryPath === k) {
        return entry.ref;
      }
    }
    return null;
  }

  /**
   * Ensure a dedicated private channel exists for the top-level folder containing `filePath`.
   * Returns `null` if the file is at root `/` (so it goes to the main channel).
   */
  async channelForFile(filePath) {
    const folder = topLevelFolderOf(filePath);
    if (!folder) return null;
    return this.ensureFolderChannel(folder);
  }

  /** Ensure a dedicated private channel exists for a top-level folder name. */
  async ensureFolderChannel(folderName) {
    const name = String(folderName || '').trim();
    if (!name || !this.state.tg || !this.state.tg.peer) return null;

    const existing = this.getSavedRef(name);
    if (existing) return existing;

    const key = this._keyOf(name);
    if (this._inFlight.has(key)) return this._inFlight.get(key);

    const promise = (async () => {
      try {
        const channelTitle = channelTitleForFolder(name);
        const ref = await this.state.tg.createFolderChannel(channelTitle);
        const map = this._map();
        map[`channel:${ref.id}`] = {
          path: '/' + name,
          title: channelTitle,
          device: 'PC',
          ref,
          createdAt: Date.now(),
        };
        this.state.index.changed();
        this.state.scheduleBackup();
        this.state.log(`Created dedicated private channel "${channelTitle}" for folder "/${name}"`);
        return ref;
      } catch (e) {
        this.state.log(`Could not create channel for folder "${name}" (${e.errorMessage || e.message}); falling back to main channel.`);
        return null;
      } finally {
        this._inFlight.delete(key);
      }
    })();

    this._inFlight.set(key, promise);
    return promise;
  }

  /** Rename the private channel when a top-level folder is renamed. */
  async onFolderMoved(srcPath, destPath) {
    const oldName = topLevelDirName(srcPath);
    const newName = topLevelDirName(destPath);
    if (!oldName || !newName || oldName === newName) return;
    const map = this._map();
    for (const entry of Object.values(map)) {
      if (!entry || !entry.ref) continue;
      if (this._keyOf(String(entry.path || '').replace(/^\/+/, '')) === this._keyOf(oldName)) {
        const newTitle = channelTitleForFolder(newName);
        entry.path = '/' + newName;
        entry.title = newTitle;
        this.state.index.changed();
        if (this.state.tg && this.state.tg.peer) {
          this.state.tg.renameFolderChannel(entry.ref, newTitle).catch(() => {});
        }
        break;
      }
    }
  }
}

module.exports = { FolderChannelManager, topLevelFolderOf, topLevelDirName };
