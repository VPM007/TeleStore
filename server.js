'use strict';
/**
 * TeleStore Background Daemon Entry Point
 *
 * Runs ultra-lightweight (~30-45 MB RAM, near-0% idle CPU) in the background.
 * - Restores your encrypted Telegram session automatically on boot.
 * - Never wipes your session on network timeouts or glitches.
 * - Serves the Google Drive-style UI on 127.0.0.1:48123 (token-protected).
 * - Syncs the virtual filesystem index with your private Telegram channel.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { ConfigStore } = require('./src/config-store');
const { IndexStore, mergeIndices } = require('./src/index-store');
const { TelegramEngine } = require('./src/telegram');
const { ApiServer } = require('./src/api');
const { WebDavServer } = require('./src/webdav');
const { DriveMounter } = require('./src/mount');
const { LanShareServer } = require('./src/lan-share');
const { ResumableUploadStore } = require('./src/resumable-upload');
const { PcUploadManager, findVlcPath, openInVlc } = require('./src/pc-upload');
const tsCrypto = require('./src/crypto');

const DEFAULT_PORT = Number(process.env.TELESTORE_PORT) || 48123;
const PUBLIC_DIR = path.join(__dirname, 'public');

function registerWindowsAutoStart(enabled) {
  if (process.platform !== 'win32') return;
  const regPath = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const exePath = process.env.TELESTORE_EXE_PATH;
  const vbsPath = path.join(__dirname, 'Start-TeleStore.vbs');
  if (enabled) {
    const cmd = exePath && fs.existsSync(exePath)
      ? `"${exePath}" --hidden`
      : fs.existsSync(vbsPath)
        ? `wscript.exe "${vbsPath}"`
        : null;
    if (cmd) {
      execFile('reg.exe', ['add', regPath, '/v', 'TeleStore', '/t', 'REG_SZ', '/d', cmd, '/f'], { windowsHide: true }, () => {});
    }
  } else {
    execFile('reg.exe', ['delete', regPath, '/v', 'TeleStore', '/f'], { windowsHide: true }, () => {});
  }
}

class TeleStoreApp {
  constructor() {
    this.logs = [];
    this.log = (...args) => {
      const line = `[${new Date().toLocaleTimeString()}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      this.logs.push(line);
      if (this.logs.length > 250) this.logs.shift();
      console.log(line);
    };

    this.config = new ConfigStore(process.env.TELESTORE_DATA_DIR, { log: this.log });
    this.config.load();

    this.index = new IndexStore(path.join(this.config.dataDir, 'index.json'));
    this.index.load();
    this.index.onChange = () => this.emitThrottled();

    this.tg = null;
    this.user = null;
    this.status = 'disconnected'; // disconnected | reconnecting | waiting_qr | waiting_code | waiting_2fa | connected
    this.lastError = '';
    this.transfers = new Map();
    this.abortHandlers = new Map();
    this.sessionStats = { uploaded: 0, skipped: 0, bytes: 0 };
    this._qrCancel = null;
    this._backupTimer = null;
    this._syncTimer = null;
    this._backingUp = false;
    this._emitTimer = null;
    this.api = null;
    this.webdav = null;
    this.lanShare = new LanShareServer({ appState: this, log: this.log });
    this.davToken = crypto.randomBytes(24).toString('hex');
    this.mounter = new DriveMounter({
      rclonePath: path.join(__dirname, 'vendor', 'rclone.exe'),
      cacheDir: path.join(this.config.dataDir, 'rclone'),
      log: this.log,
    });
    this.mounter.onChange = () => this.emitThrottled();
    this.resumable = new ResumableUploadStore(this.config.dataDir);
    this.pcUpload = new PcUploadManager(this);
    this.vlcAvailable = !!findVlcPath();
    // Single private channel mode: all folders store cleanly in the one main channel
    // while keeping full multi-folder virtual structure in index.json!
    this.folders = null;
  }

  get apiId() {
    return this.config.data.apiId || process.env.TELESTORE_API_ID || '';
  }

  get apiHash() {
    return this.config.data.apiHash || process.env.TELESTORE_API_HASH || '';
  }

  hasApiKey() {
    return /^\d{4,12}$/.test(String(this.apiId)) && /^[0-9a-f]{32}$/i.test(String(this.apiHash));
  }

  snapshot() {
    const vault = this.index.meta.vault || null;
    const unlocked = !!(this.tg && this.tg.masterKey);
    return {
      status: this.status,
      lastError: this.lastError,
      hasApiKey: this.hasApiKey(),
      apiId: this.apiId ? String(this.apiId) : '',
      user: this.user,
      channel: this.config.data.channel ? { title: this.config.data.channel.title } : null,
      stats: this.index.stats(),
      cache: this.tg && this.tg.cache ? this.tg.cache.info() : { files: 0, bytes: 0, limitBytes: 0 },
      transfers: [...this.transfers.values()],
      sessionStats: this.sessionStats,
      settings: {
        autoStart: !!this.config.data.autoStart,
        partSizeMB: Number(this.config.data.partSizeMB) || 512,
        premiumAccount: !!this.config.data.premiumAccount,
        cacheLimitMB: Number(this.config.data.cacheLimitMB) || 1024,
        encryptUploads: !!this.config.data.encryptUploads,
      },
      flood: this.tg && typeof this.tg.floodSummary === 'function' ? this.tg.floodSummary() : null,
      partialUploads: this.resumable ? this.resumable.list() : [],
      pcQueue: this.pcUpload ? this.pcUpload.queueInfo() : { working: false, pending: 0, pendingBytes: 0 },
      vlcAvailable: !!this.vlcAvailable,
      vault: {
        exists: !!vault,
        unlocked,
        enabled: !!(this.config.data.encryptUploads && unlocked),
        needsUnlock: !!vault && !unlocked,
      },
      drive: this.mounter.status(),
      memoryMB: Math.round(process.memoryUsage().rss / 1048576),
      logs: this.logs.slice(-60),
    };
  }

  emitThrottled() {
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      if (this.api) this.api.broadcast('state', this.snapshot());
    }, 600);
    if (this._emitTimer.unref) this._emitTimer.unref();
  }

  trackTransfer(type, name, total, meta = {}) {
    const id = crypto.randomBytes(4).toString('hex');
    const t = {
      id,
      type,
      name,
      done: 0,
      total,
      partCurrent: meta.partCurrent || 0,
      partTotal: meta.partTotal || 0,
      cancellable: !!meta.cancellable,
      status: 'active',
      startedAt: Date.now(),
    };
    this.transfers.set(id, t);
    this.emitThrottled();
    return t;
  }

  registerAbort(id, fn) {
    this.abortHandlers.set(id, fn);
  }

  cancelTransfer(id) {
    const fn = this.abortHandlers.get(id);
    if (!fn) return false;
    fn();
    return true;
  }

  finishTransfer(t) {
    this.abortHandlers.delete(t.id);
    this.transfers.delete(t.id);
    this.emitThrottled();
  }

  _newClient(sessionStr) {
    if (this.tg) this.tg.disconnect().catch(() => {});
    if (!this.hasApiKey()) throw new Error('Telegram API key (api_id and api_hash) is not configured yet.');
    this.tg = new TelegramEngine({
      apiId: this.apiId,
      apiHash: this.apiHash,
      session: sessionStr !== undefined ? sessionStr : this.config.data.session || '',
      log: this.log,
      cacheDir: path.join(this.config.dataDir, 'cache'),
      cacheLimitMB: this.config.data.cacheLimitMB || 1024,
    });
    this._loadMasterKey();
  }

  _loadMasterKey() {
    if (!this.tg) return;
    this.tg.masterKey = null;
    if (!this.config.data.masterKey) return;
    try {
      const k = Buffer.from(this.config.data.masterKey, 'base64');
      const vault = this.index.meta.vault;
      if (k.length === 32 && (!vault || !vault.id || vault.id === tsCrypto.keyId(k))) {
        this.tg.masterKey = k;
      }
    } catch {}
  }

  // ---------- Auto-Resume (never wipes session on transient errors!) ----------
  async resume() {
    if (!this.hasApiKey() || !this.config.data.session) {
      this.status = 'disconnected';
      this.emitThrottled();
      return false;
    }
    this.status = 'reconnecting';
    this.lastError = '';
    this.emitThrottled();

    for (let attempt = 0; this.status === 'reconnecting'; attempt++) {
      try {
        this._newClient();
        await this.tg.connect();
        const valid = await this.tg.verifySession();
        if (valid === false) {
          this.log('Telegram reported this session was explicitly revoked. Please sign in again.');
          this.config.clearSession();
          this.status = 'disconnected';
          this.emitThrottled();
          return false;
        }
        await this._afterLogin();
        return true;
      } catch (e) {
        this.lastError = e.errorMessage || e.message || String(e);
        const delaySec = Math.min(5 * (attempt + 1), 30);
        this.log(`Reconnect failed (${this.lastError}). Keeping saved session and retrying in ${delaySec}s...`);
        this.emitThrottled();
        await new Promise((r) => setTimeout(r, delaySec * 1000));
      }
    }
    return false;
  }

  async _afterLogin() {
    this.config.save({ session: this.tg.sessionString() });
    this.user = await this.tg.getMe();
    this.log(`Connected as ${this.user.name || this.user.phone}${this.user.premium ? ' (Premium)' : ''}`);
    const ch = await this.tg.ensureChannel(this.config.data.channel);
    this.config.save({
      channel: { id: ch.id, hash: ch.hash, title: ch.title || 'TeleStore Cloud' },
    });
    this.log(ch.created ? `Created private cloud channel: ${ch.title}` : `Using private cloud channel: ${ch.title}`);
    await this.syncWithCloud().catch((e) => this.log('Initial cloud sync warning:', e.message));
    this._loadMasterKey();
    this.status = 'connected';
    this.lastError = '';
    this._startBackgroundSync();
    if (this.pcUpload) this.pcUpload.resumePendingOnStartup();
    this.emitThrottled();
    // Auto-mount Windows drive (T:\) automatically on startup/reconnect!
    if (this.config.data.autoMount !== false && this.mounter.hasRclone()) {
      this.mountDrive(this.config.data.driveLetter || 'T')
        .catch((e) => this.log('Auto-mount skipped:', e.message));
    }
  }

  // ---------- Auth Actions ----------
  async setApiKey(apiId, apiHash) {
    const id = String(apiId || '').trim();
    const hash = String(apiHash || '').trim().toLowerCase();
    if (!/^\d{4,12}$/.test(id)) throw new Error('api_id must be 4 to 12 digits.');
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hex characters (0-9, a-f).');
    this.config.save({ apiId: id, apiHash: hash });
    this.emitThrottled();
    return { apiId: id };
  }

  async startQrLogin(onQr) {
    this.cancelQrLogin();
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    this.status = 'waiting_qr';
    this.lastError = '';
    this.emitThrottled();

    (async () => {
      try {
        this._newClient('');
        await this.tg.connect();
        const r = await this.tg.qrLogin(onQr, cancel);
        if (r.needPassword) {
          this.status = 'waiting_2fa';
          this.emitThrottled();
          return;
        }
        await this._afterLogin();
      } catch (e) {
        if (e.cancelled) return;
        this.lastError = e.errorMessage || e.message;
        this.status = 'disconnected';
        this.emitThrottled();
      } finally {
        if (this._qrCancel === cancel) this._qrCancel = null;
      }
    })();
  }

  cancelQrLogin() {
    if (!this._qrCancel) return;
    this._qrCancel.cancelled = true;
    if (this._qrCancel.wake) this._qrCancel.wake();
    this._qrCancel = null;
    if (this.status === 'waiting_qr') {
      this.status = 'disconnected';
      this.emitThrottled();
    }
  }

  async sendCode(phone) {
    this.cancelQrLogin();
    const normalized = '+' + String(phone || '').replace(/[^0-9]/g, '');
    if (normalized.length < 9) throw new Error('Enter a valid phone number with country code (e.g. +91 9876543210).');
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(normalized);
    this.status = 'waiting_code';
    this.emitThrottled();
    return r;
  }

  async signInCode(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) {
      this.status = 'waiting_2fa';
      this.emitThrottled();
      return r;
    }
    await this._afterLogin();
    return r;
  }

  async verify2FA(password) {
    await this.tg.checkPassword(password);
    await this._afterLogin();
    return { ok: true };
  }

  async logout() {
    clearInterval(this._syncTimer);
    clearTimeout(this._backupTimer);
    if (this.tg) {
      await this.tg.logout().catch(() => {});
      await this.tg.disconnect().catch(() => {});
      this.tg = null;
    }
    this.config.clearSession();
    this.config.save({ masterKey: '', encryptUploads: false });
    this.user = null;
    this.status = 'disconnected';
    this.index._reset();
    this.index.saveNow();
    this.emitThrottled();
  }

  // ---------- Encryption Vault ----------
  async enableEncryption(passphrase) {
    let key;
    if (this.index.meta.vault) {
      key = tsCrypto.openVault(this.index.meta.vault, passphrase);
    } else {
      const created = tsCrypto.createVault(passphrase);
      key = created.masterKey;
      this.index.meta.vault = created.vault;
      this.index.changed();
      this.scheduleBackup();
    }
    this.config.save({ masterKey: key.toString('base64'), encryptUploads: true });
    if (this.tg) this.tg.masterKey = key;
    this.emitThrottled();
    return this.snapshot().vault;
  }

  async unlockVault(passphrase) {
    if (!this.index.meta.vault) throw new Error('No encryption vault exists yet.');
    const key = tsCrypto.openVault(this.index.meta.vault, passphrase);
    this.config.save({ masterKey: key.toString('base64') });
    if (this.tg) this.tg.masterKey = key;
    this.emitThrottled();
    return this.snapshot().vault;
  }

  lockVault() {
    this.config.save({ masterKey: '' });
    if (this.tg) this.tg.masterKey = null;
    this.emitThrottled();
    return this.snapshot().vault;
  }

  setEncryptUploads(enabled) {
    if (enabled && !(this.tg && this.tg.masterKey)) {
      throw new Error('Set up or unlock your encryption vault first.');
    }
    this.config.save({ encryptUploads: !!enabled });
    this.emitThrottled();
    return this.snapshot().vault;
  }

  // ---------- Settings ----------
  async updateSettings(patch) {
    const allowed = {};
    if (typeof patch.autoStart === 'boolean') {
      allowed.autoStart = patch.autoStart;
      registerWindowsAutoStart(patch.autoStart);
    }
    if (typeof patch.premiumAccount === 'boolean') allowed.premiumAccount = patch.premiumAccount;
    if (typeof patch.partSizeMB === 'number') allowed.partSizeMB = Math.max(10, Math.min(3900, Math.round(patch.partSizeMB)));
    if (typeof patch.cacheLimitMB === 'number') {
      allowed.cacheLimitMB = Math.max(0, Math.min(20480, Math.round(patch.cacheLimitMB)));
      if (this.tg && this.tg.cache) this.tg.cache.limitBytes = allowed.cacheLimitMB * 1024 * 1024;
    }
    this.config.save(allowed);
    this.emitThrottled();
    return this.snapshot().settings;
  }

  // ---------- Cloud Sync ----------
  _baseFile() {
    return path.join(this.config.dataDir, 'index-base.json');
  }

  _readBase() {
    try {
      return JSON.parse(fs.readFileSync(this._baseFile(), 'utf8'));
    } catch {
      return null;
    }
  }

  _writeBase(json) {
    try {
      fs.writeFileSync(this._baseFile(), JSON.stringify(json));
    } catch {}
  }

  async syncWithCloud() {
    if (!this.tg || !this.tg.peer) return false;
    let changed = false;
    const remote = await this.tg.findLatestIndex(this.config.data.lastBackupMsgId);
    if (remote && !remote.same) {
      const { json, sameAsRemote } = mergeIndices(this._readBase(), this.index.toJSON(), remote.data);
      this.index.fromJSON(json);
      this.index.saveNow();
      this._writeBase(remote.data);
      this.config.save({ lastBackupMsgId: remote.msgId });
      if (!sameAsRemote) this.scheduleBackup();
      this.log(`Synced index with Telegram (${this.index.stats().files} files).`);
      changed = true;
    }
    // Bidirectional sync: discover new files uploaded directly by Android app in the same private channel!
    try {
      const addedMobile = await this.tg.importNewChannelMessages(this.index, 200);
      if (addedMobile > 0) {
        this.index.saveNow();
        this.scheduleBackup();
        this.log(`[Mobile Sync] Imported ${addedMobile} new file(s) uploaded from Android/Telegram!`);
        changed = true;
      }
    } catch (e) {
      this.log('[Mobile Sync] Warning:', e.message);
    }
    if (changed) this.emitThrottled();
    return changed;
  }

  scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Index backup error:', e.message)), 15000);
    if (this._backupTimer.unref) this._backupTimer.unref();
  }

  async backupNow() {
    if (!this.tg || !this.tg.peer || this._backingUp) return;
    this._backingUp = true;
    try {
      const oldId = this.config.data.lastBackupMsgId;
      const json = this.index.toJSON();
      const newId = await this.tg.backupIndex(json);
      this.config.save({ lastBackupMsgId: newId });
      this._writeBase(json);
      if (oldId && oldId !== newId) {
        this.tg.deleteMessages([oldId]).catch(() => {});
      }
      this.log(`Backed up index to Telegram (rev ${json.rev}).`);
    } finally {
      this._backingUp = false;
    }
  }

  async deleteOrphans(parts) {
    if (!this.tg || !parts || !parts.length) return;
    const used = this.index.usedTags();
    const groups = new Map();
    for (const pt of parts) {
      if (!pt || !pt.msgId) continue;
      if (pt.chat && !pt.owned) continue; // never delete imported chats we don't own
      const tag = pt.chat ? `${pt.chat.type}:${pt.chat.id || 'self'}:${pt.msgId}` : `main:${pt.msgId}`;
      if (used.has(tag)) continue;
      const key = pt.chat ? JSON.stringify(pt.chat) : '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(pt.msgId);
    }
    for (const [key, ids] of groups.entries()) {
      const ref = key ? JSON.parse(key) : null;
      await this.tg.deleteMessages(ids, ref).catch((e) => this.log('Orphan cleanup warning:', e.message));
    }
  }

  async clearCache() {
    if (this.tg && this.tg.cache) await this.tg.cache.clear();
    this.emitThrottled();
  }

  // ---------- Windows Virtual Drive (rclone + WinFsp) ----------
  driveStatus() {
    return this.mounter.status();
  }

  async _ensureWebDav() {
    if (this.webdav) return this.webdav.port;
    this.webdav = new WebDavServer({ appState: this, token: this.davToken, log: this.log });
    const port = await this.webdav.listen(0);
    this.log(`WebDAV backend listening on 127.0.0.1:${port}`);
    return port;
  }

  async mountDrive(letter) {
    const port = await this._ensureWebDav();
    const pref = letter || this.config.data.driveLetter || 'T';
    const st = await this.mounter.mount({ letter: pref, port, token: this.davToken, label: 'TeleStore' });
    this.config.save({ driveLetter: st.letter });
    this.emitThrottled();
    return st;
  }

  async unmountDrive() {
    const st = await this.mounter.unmount();
    this.emitThrottled();
    return st;
  }

  openDriveFolder() {
    const letter = this.mounter.letter;
    if (!letter) throw new Error('Drive is not mounted yet.');
    execFile('explorer.exe', [`${letter}:\\`], { windowsHide: false }, () => {});
    return { letter };
  }

  _startBackgroundSync() {
    clearInterval(this._syncTimer);
    this._syncTimer = setInterval(() => {
      this.syncWithCloud().catch(() => {});
    }, 3 * 60 * 1000);
    if (this._syncTimer.unref) this._syncTimer.unref();
  }

  async start() {
    this.api = new ApiServer({
      appState: this,
      publicDir: PUBLIC_DIR,
      token: this.config.data.uiToken,
      log: this.log,
    });
    const port = await this.api.listen(DEFAULT_PORT);
    const launchUrl = `http://127.0.0.1:${port}/?token=${this.config.data.uiToken}`;
    fs.writeFileSync(path.join(this.config.dataDir, 'runtime.json'), JSON.stringify({ port, pid: process.pid, launchUrl }, null, 2));
    this.log(`TeleStore daemon running on http://127.0.0.1:${port} (RAM: ${Math.round(process.memoryUsage().rss / 1048576)} MB)`);

    // Auto-start registration if enabled
    if (this.config.data.autoStart) registerWindowsAutoStart(true);

    // Non-blocking auto-resume in background so UI loads instantly!
    this.resume().catch((e) => this.log('Resume error:', e.message));
    return { port, launchUrl };
  }

  async shutdown() {
    clearInterval(this._syncTimer);
    clearTimeout(this._backupTimer);
    try { this.lanShare.revokeAll(); } catch {}
    try {
      await this.mounter.unmount();
    } catch {}
    if (this.webdav) await this.webdav.close().catch(() => {});
    try {
      if (this.resumable) this.resumable.flush();
      this.index.saveNow();
    } catch {}
    if (this.tg) await this.tg.disconnect().catch(() => {});
    if (this.api) await this.api.close().catch(() => {});
  }
}

if (require.main === module) {
  const app = new TeleStoreApp();
  app.start().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
  const stop = async () => {
    await app.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Global crash immunity: log unexpected socket/MTProto errors instead of killing active uploads
  process.on('uncaughtException', (err) => {
    try { app.log('[Safety] Uncaught exception prevented crash:', err && err.message || err); } catch {}
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason && reason.message ? reason.message : String(reason || '');
    try { app.log('[Safety] Unhandled rejection prevented crash:', msg); } catch {}
  });
}

module.exports = { TeleStoreApp };
