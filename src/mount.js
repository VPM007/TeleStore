'use strict';
/**
 * TeleStore Windows Virtual Drive Mounter (rclone + WinFsp)
 *
 * Mounts TeleStore's local WebDAV endpoint as a real Windows drive letter (default T:\).
 *  - Direct streaming upload (--vfs-cache-mode=off): copy a 5 GB file directly to Telegram
 *    without wasting 5 GB on your C:\ drive.
 *  - Clean mount / unmount lifecycle.
 *  - Auto-picks a free drive letter if T: is occupied.
 */

const { spawn, execFile } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function rcPost(port, method, body = {}) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error('RC not active'));
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/' + method,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 2500,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { resolve({}); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('RC timeout')); });
    req.write(data);
    req.end();
  });
}

function winfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

const driveExists = (L) =>
  new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        clearTimeout(t);
        resolve(v);
      }
    };
    const t = setTimeout(() => finish(true), 2500);
    fs.promises.access(`${L}:\\`).then(
      () => finish(true),
      (e) => finish(e.code !== 'ENOENT')
    );
  });

async function freeLetters(skip) {
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c)); // D..Z
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DriveMounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.letter = null;
    this.rcPort = 0;
    this.onChange = () => {};
  }

  async rcQueue() {
    if (!this.letter || !this.rcPort) return null;
    try {
      const q = await rcPost(this.rcPort, 'vfs/queue');
      const items = Array.isArray(q.queue) ? q.queue : [];
      let totalBytes = 0;
      let uploading = 0;
      for (const it of items) {
        totalBytes += Number(it.size) || 0;
        if (it.uploading) uploading++;
      }
      return {
        total: items.length,
        uploading,
        pending: Math.max(0, items.length - uploading),
        totalBytes,
        items: items.slice(0, 50).map((it) => ({
          name: path.basename(String(it.name || '')),
          size: Number(it.size) || 0,
          uploading: !!it.uploading,
          tries: Number(it.tries) || 0,
          expiry: Number(it.expiry) || 0,
        })),
      };
    } catch {
      return null;
    }
  }

  async boostQueue() {
    if (!this.letter || !this.rcPort) return { ok: false, kicked: 0 };
    const q = await rcPost(this.rcPort, 'vfs/queue');
    const items = Array.isArray(q.queue) ? q.queue : [];
    let kicked = 0;
    for (const it of items) {
      if (!it.uploading && it.id !== undefined) {
        try {
          await rcPost(this.rcPort, 'vfs/queue-set-expiry', { id: it.id, expiry: 0, relative: true });
          kicked++;
        } catch {}
      }
    }
    if (kicked > 0) this.log(`[rclone RC] Flushed ${kicked} queued upload(s) immediately.`);
    return { ok: true, kicked };
  }

  hasRclone() {
    return fs.existsSync(this.rclonePath);
  }

  status() {
    return {
      mounted: !!this.letter,
      letter: this.letter,
      winfsp: winfspInstalled(),
      rclone: this.hasRclone(),
    };
  }

  _emptyConf() {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const p = path.join(this.cacheDir, 'rclone-empty.conf');
    if (!fs.existsSync(p)) fs.writeFileSync(p, '');
    return p;
  }

  async mount({ letter = 'T', port, token, label = 'TeleStore' }) {
    if (this.letter) return this.status();
    if (!this.hasRclone()) {
      throw new Error('rclone.exe not found in vendor/rclone.exe.');
    }
    if (!winfspInstalled()) {
      throw new Error('WinFsp is not installed. Install WinFsp from https://winfsp.dev to mount the drive.');
    }

    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) {
      const avail = await freeLetters();
      if (!avail.length) throw new Error(`Drive ${letter}: is already in use and no free letters remain.`);
      letter = avail.includes('T') ? 'T' : avail[avail.length - 1];
    }

    const tmpDir = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    this.rcPort = await getFreePort().catch(() => 0);

    const args = [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpDir}`,
      ...(this.rcPort ? ['--rc', `--rc-addr=127.0.0.1:${this.rcPort}`, '--rc-no-auth'] : []),
      '--vfs-cache-mode=writes', // Required for Windows Explorer large/seeking writes (4 GB, 10 GB, 50 GB+!)
      '--vfs-write-back=2s',
      '--vfs-cache-max-size=20G',
      '--vfs-cache-max-age=10m',
      '--vfs-read-chunk-size=4M',
      '--vfs-read-chunk-size-limit=64M',
      '--vfs-fast-fingerprint',
      '--buffer-size=1M',
      '--dir-cache-time=5m',
      '--attr-timeout=30s',
      '--poll-interval=0',
      '--timeout=25s',
      '--contimeout=10s',
      '--low-level-retries=3',
      '--retries=2',
      '--transfers=2', // 2 parallel files prevents starving Explorer & UI on large 4 GB zips
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label}`,
      '-o', 'FileSystemName=NTFS', // Required so Windows Explorer allows files >= 4 GB (no FAT32-style block!)
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];

    this.log(`Mounting TeleStore as ${letter}: (direct streaming mode)...`);
    const proc = spawn(this.rclonePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir },
    });
    this.proc = proc;

    let lastErr = '';
    let exited = false;
    const NOISE = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => {
      for (const line of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        if (NOISE.test(line)) continue;
        lastErr = line;
        this.log('[rclone]', line);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      exited = true;
      this.log(`Drive process exited (code ${code})`);
      if (this.proc === proc) {
        this.proc = null;
        this.letter = null;
        this.rcPort = 0;
        this.onChange();
      }
    });

    for (let i = 0; i < 40; i++) {
      if (exited) throw new Error('Could not mount drive: ' + lastErr);
      if (await driveExists(letter)) {
        this.letter = letter;
        this.onChange();
        this.log(`TeleStore drive mounted at ${letter}:\\`);
        return this.status();
      }
      await sleep(400);
    }

    await this.unmount();
    throw new Error('Timed out waiting for drive to appear. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) =>
      execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: String(stdout) + String(stderr) })
      )
    );
  }

  async unmount() {
    const proc = this.proc;
    this.proc = null;
    this.letter = null;
    if (proc) {
      try {
        proc.kill();
      } catch {}
      await this._run('taskkill', ['/PID', String(proc.pid), '/T', '/F']);
    }
    this.onChange();
    this.log('TeleStore drive unmounted.');
    return this.status();
  }
}

module.exports = { DriveMounter, winfspInstalled, freeLetters, driveExists };
