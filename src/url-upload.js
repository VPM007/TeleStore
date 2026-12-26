'use strict';
/**
 * TeleStore Remote URL Uploader (Zero Dependencies, SSRF-Protected)
 *
 * Streams any public http:// or https:// direct file URL straight into Telegram
 * with zero local temp disk bloat, automatic >512 MiB splitting, redirects, and
 * Pause / Resume / Cancel controls.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { norm, detectCategory } = require('./index-store');

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  if (net.isIPv6(h) && (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80'))) return true;
  return false;
}

function openHttpStream(rawUrl, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch { return reject(new Error('Invalid URL.')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return reject(new Error('Only http:// and https:// URLs are supported.'));
    }
    if (isPrivateHost(u.hostname)) {
      return reject(new Error('Blocked private/local URL for security (SSRF guard).'));
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { timeout: 30000, headers: { 'User-Agent': 'TeleStore/2.6' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, u).toString();
        return resolve(openHttpStream(nextUrl, redirectsLeft - 1));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`Remote server returned HTTP ${res.statusCode}`));
      }
      resolve({ res, finalUrl: u.toString() });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Remote URL connection timed out.')); });
  });
}

function inferNameFromResponse(finalUrl, headers, customName) {
  if (customName && customName.trim()) {
    return customName.trim().replace(/[\\/:*?"<>|]/g, '_');
  }
  const cd = String(headers['content-disposition'] || '');
  const m = /filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)["']?/i.exec(cd);
  if (m && m[1]) {
    try { return decodeURIComponent(m[1]).replace(/[\\/:*?"<>|]/g, '_'); } catch {}
  }
  try {
    const base = path.basename(new URL(finalUrl).pathname);
    if (base && base !== '/') return decodeURIComponent(base).replace(/[\\/:*?"<>|]/g, '_');
  } catch {}
  return `download_${Date.now()}.bin`;
}

async function startUrlUpload(state, { url, destDir = '/', fileName = '' }) {
  if (!state.tg || state.status !== 'connected') {
    throw new Error('Please connect to Telegram first.');
  }
  const { res, finalUrl } = await openHttpStream(url);
  const name = inferNameFromResponse(finalUrl, res.headers, fileName);
  const totalBytes = Number(res.headers['content-length']) || 0;
  const targetPath = norm(`${destDir === '/' ? '' : destDir}/${name}`);
  const partSizeMB = Math.max(10, Math.min(3900, Number(state.config.data.partSizeMB) || 512));
  const maxPartBytes = partSizeMB * 1024 * 1024;
  const encryptKey = state.config.data.encryptUploads && state.tg.masterKey ? state.tg.masterKey : null;

  const id = 'url_' + crypto.randomBytes(5).toString('hex');
  const tr = {
    id,
    type: 'upload',
    name,
    done: 0,
    total: totalBytes,
    speed: 0,
    startedAt: Date.now(),
    status: 'active',
    paused: false,
    cancellable: true,
    pausable: true,
  };
  state.transfers.set(id, tr);

  let cancelled = false;
  let paused = false;
  let currentStream = null;
  const parts = [];

  state.pcUpload.pauseHandlers.set(id, {
    pause: () => { paused = true; tr.paused = true; tr.status = 'paused'; res.pause(); if (currentStream) currentStream.pause(); },
    resume: () => { paused = false; tr.paused = false; tr.status = 'active'; res.resume(); if (currentStream) currentStream.resume(); },
  });
  state.abortHandlers.set(id, () => {
    cancelled = true;
    res.destroy();
    if (currentStream) currentStream.abort();
  });
  state.emitThrottled();

  // Stream in the background so the HTTP API returns immediately!
  (async () => {
    let totalReceived = 0;
    let partIdx = 0;
    let partWritten = 0;
    const startPart = () => {
      const pName = `${name}${partIdx > 0 ? `.part${String(partIdx + 1).padStart(3, '0')}` : ''}`;
      const remaining = totalBytes > 0 ? Math.max(0, totalBytes - totalReceived) : undefined;
      const expectedPartSize = remaining !== undefined ? Math.min(maxPartBytes, remaining) : undefined;
      currentStream = state.tg.createUploadStream({
        name: pName,
        size: expectedPartSize,
        encryptKey,
        onProgress: (sent) => {
          const doneNow = Math.max(tr.done, totalReceived - partWritten + sent);
          const sec = Math.max(0.5, (Date.now() - tr.startedAt) / 1000);
          tr.done = doneNow;
          tr.speed = paused ? 0 : Math.round(doneNow / sec);
          state.emitThrottled();
        },
      });
      if (paused) currentStream.pause();
      partWritten = 0;
    };

    try {
      startPart();
      for await (const chunk of res) {
        if (cancelled) throw new Error('URL upload cancelled');
        let off = 0;
        while (off < chunk.length) {
          while (paused && !cancelled) await new Promise((r) => setTimeout(r, 250));
          if (cancelled) throw new Error('URL upload cancelled');
          const room = maxPartBytes - partWritten;
          const slice = chunk.subarray(off, off + room);
          await currentStream.write(slice);
          off += slice.length;
          partWritten += slice.length;
          totalReceived += slice.length;
          if (partWritten >= maxPartBytes) {
            const donePart = await currentStream.finish(`${name} (${partIdx + 1})`);
            parts.push({ msgId: donePart.msgId, size: donePart.size, plainSize: partWritten });
            partIdx++;
            startPart();
          }
        }
      }
      if (partWritten > 0) {
        const donePart = await currentStream.finish(partIdx > 0 ? `${name} (${partIdx + 1})` : name);
        parts.push({ msgId: donePart.msgId, size: donePart.size, plainSize: partWritten });
      }
      state.index.putFile(targetPath, {
        size: totalReceived,
        plainSize: totalReceived,
        parts,
        mime: detectCategory(name),
        encrypted: !!encryptKey,
        mtime: Date.now(),
      });
      state.scheduleBackup();
      state.sessionStats.uploaded++;
      state.sessionStats.bytes += totalReceived;
      state.tg.logUploadSpeed(`[URL] ${name}`, totalReceived, Date.now() - tr.startedAt);
    } catch (err) {
      if (currentStream) currentStream.abort();
      if (parts.length) {
        await state.tg.deleteMessages(parts.map((p) => p.msgId)).catch(() => {});
      }
      state.log(`[URL Upload] Failed "${name}": ${err.message}`);
    } finally {
      state.pcUpload.pauseHandlers.delete(id);
      state.transfers.delete(id);
      state.abortHandlers.delete(id);
      state.emitThrottled();
    }
  })();

  return { ok: true, id, name, totalBytes, targetPath };
}

module.exports = { startUrlUpload };
