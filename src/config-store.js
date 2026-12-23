'use strict';
/**
 * TeleStore Persistent Config & Secret Store
 *
 * Fixes Tele2Drive's "asks for QR code every time" bug:
 *  - Uses ONE stable OS path (%APPDATA%\TeleStore\data) regardless of where
 *    the user launches the app from.
 *  - Encrypts secrets (apiHash, session, masterKey, uiToken) using Windows DPAPI
 *    (CurrentUser scope — only your Windows user account on this PC can decrypt).
 *  - Falls back to local AES-256-GCM key file if DPAPI is unavailable.
 *  - Atomic temp-file write + rename + automatic .bak backup recovery.
 *  - Preserves undecryptable secret blobs instead of silently wiping them.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SECRET_KEYS = ['apiHash', 'session', 'masterKey', 'uiToken'];

function resolveDataDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.TELESTORE_DATA_DIR) return path.resolve(process.env.TELESTORE_DATA_DIR);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'TeleStore', 'data');
  }
  return path.join(os.homedir(), '.telestore', 'data');
}

/** Check and execute Windows DPAPI encryption/decryption safely via EncodedCommand. */
function runPowerShellDpapi(mode, base64Input) {
  if (process.platform !== 'win32') throw new Error('DPAPI only available on Windows');
  const script =
    mode === 'encrypt'
      ? `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${base64Input}'); $e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($e))`
      : `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${base64Input}'); $d=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($d))`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return out.trim();
}

function atomicWriteSync(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

class ConfigStore {
  constructor(dataDir, { useDpapi = process.platform === 'win32', log } = {}) {
    this.dataDir = resolveDataDir(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.configFile = path.join(this.dataDir, 'config.json');
    this.backupFile = path.join(this.dataDir, 'config.json.bak');
    this.localKeyFile = path.join(this.dataDir, '.local.key');
    this.useDpapi = !!useDpapi;
    this.log = log || (() => {});
    this._dpapiWorks = null;
    this._preserved = {}; // secrets that failed to decrypt once — never wiped!
    this.data = {};
  }

  _getLocalKey() {
    try {
      const k = fs.readFileSync(this.localKeyFile);
      if (k.length === 32) return k;
    } catch {}
    const k = crypto.randomBytes(32);
    const tmp = this.localKeyFile + '.tmp';
    fs.writeFileSync(tmp, k, { mode: 0o600 });
    fs.renameSync(tmp, this.localKeyFile);
    return k;
  }

  _encryptSecret(plain) {
    const rawB64 = Buffer.from(String(plain), 'utf8').toString('base64');
    if (this.useDpapi && this._dpapiWorks !== false) {
      try {
        const enc = runPowerShellDpapi('encrypt', rawB64);
        this._dpapiWorks = true;
        return 'dpapi:' + enc;
      } catch (e) {
        this._dpapiWorks = false;
        this.log('DPAPI unavailable, falling back to local AES-256-GCM:', e.message);
      }
    }
    const key = this._getLocalKey();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return 'gcm1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }

  _decryptSecret(enc) {
    const s = String(enc || '');
    if (s.startsWith('dpapi:')) {
      const outB64 = runPowerShellDpapi('decrypt', s.slice(6));
      return Buffer.from(outB64, 'base64').toString('utf8');
    }
    if (s.startsWith('gcm1:')) {
      const buf = Buffer.from(s.slice(5), 'base64');
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const ct = buf.subarray(28);
      const d = crypto.createDecipheriv('aes-256-gcm', this._getLocalKey(), iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    }
    throw new Error('Unknown secret encoding format');
  }

  _readRawConfig() {
    for (const file of [this.configFile, this.backupFile]) {
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const parsed = JSON.parse(raw);
        if (file === this.backupFile) {
          this.log('Primary config.json was unreadable; recovered from config.json.bak');
        }
        return parsed;
      } catch (e) {
        if (e.code !== 'ENOENT') {
          this.log(`Could not read ${path.basename(file)}:`, e.message);
        }
      }
    }
    return {};
  }

  load() {
    const raw = this._readRawConfig();
    const cfg = { ...raw };
    this._preserved = {};

    for (const key of SECRET_KEYS) {
      const encKey = key + 'Enc';
      if (raw[encKey]) {
        try {
          cfg[key] = this._decryptSecret(raw[encKey]);
        } catch (e) {
          cfg[key] = '';
          this._preserved[encKey] = raw[encKey];
          this.log(`Warning: could not decrypt "${key}" (preserved intact):`, e.message);
        }
        delete cfg[encKey];
      }
    }

    // Always ensure defaults
    if (typeof cfg.autoStart !== 'boolean') cfg.autoStart = true;
    if (typeof cfg.encryptUploads !== 'boolean') cfg.encryptUploads = false;
    if (typeof cfg.cacheLimitMB !== 'number') cfg.cacheLimitMB = 1024;
    if (typeof cfg.partSizeMB !== 'number') cfg.partSizeMB = 1900; // safely under 2 GB free limit
    if (typeof cfg.premiumAccount !== 'boolean') cfg.premiumAccount = false;
    if (!cfg.uiToken) {
      cfg.uiToken = crypto.randomBytes(32).toString('hex');
      this.data = cfg;
      this.save();
      return this.data;
    }

    this.data = cfg;
    return this.data;
  }

  save(patch) {
    if (patch && typeof patch === 'object') {
      this.data = { ...this.data, ...patch };
    }
    const out = { ...this.data };
    for (const key of SECRET_KEYS) {
      const encKey = key + 'Enc';
      if (out[key]) {
        out[encKey] = this._encryptSecret(out[key]);
        delete this._preserved[encKey];
      } else if (this._preserved[encKey]) {
        // Keep unreadable blob intact so transient issues never wipe login!
        out[encKey] = this._preserved[encKey];
      }
      delete out[key];
    }
    const txt = JSON.stringify(out, null, 2);
    atomicWriteSync(this.configFile, txt);
    try {
      atomicWriteSync(this.backupFile, txt);
    } catch {}
    return this.data;
  }

  /** Explicit user logout only — clears session while preserving UI token & app settings. */
  clearSession() {
    this.data.session = '';
    this.data.channel = null;
    this.data.lastBackupMsgId = null;
    delete this._preserved.sessionEnc;
    this.save();
  }
}

module.exports = { ConfigStore, resolveDataDir, atomicWriteSync, SECRET_KEYS };
