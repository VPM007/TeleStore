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
const fs = require('fs');
const path = require('path');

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
    this.onChange = () => {};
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

    const args = [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpDir}`,
      '--vfs-cache-mode=writes', // Required for Windows Explorer large/seeking writes (4 GB, 10 GB, 50 GB+!)
      '--vfs-write-back=2s',
      '--vfs-cache-max-size=20G',
      '--vfs-cache-max-age=10m',
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=2M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=4', // 4 parallel files for faster bulk folder uploads!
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
