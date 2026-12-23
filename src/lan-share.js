'use strict';
/**
 * TeleStore Temporary LAN Share / TV Cast Server
 *
 * Solves Chromecast / Smart TV browser playback without exposing the main API:
 *  - Main API remains strictly locked to 127.0.0.1.
 *  - When user clicks "Share / Cast to TV", generates a temporary expiring
 *    link (default 2 hours) with a 192-bit random token accessible on local Wi-Fi.
 *  - Serves a sleek full-screen HTML5 player (/watch/<token>) with full Range
 *    seeking and ZERO download prompt so TV plays smoothly while laptop stays idle.
 *  - User can revoke/stop sharing anytime in 1 click.
 */

const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { baseOf } = require('./index-store');

const MIME = {
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

class LanShareServer {
  constructor({ appState, log }) {
    this.state = appState;
    this.log = log || (() => {});
    this.shares = new Map(); // token -> { filePath, expiresAt, createdAt }
    this.server = null;
    this.port = 0;
  }

  async _ensureServer() {
    if (this.server) return this.port;
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch((e) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(String(e.message || e));
        });
      });
      server.requestTimeout = 0;
      server.on('error', reject);
      server.listen(0, '0.0.0.0', () => {
        this.server = server;
        this.port = server.address().port;
        this.log(`Temporary LAN Cast/Share server ready on port ${this.port}`);
        resolve(this.port);
      });
    });
  }

  async createShare(filePath, ttlMinutes = 120) {
    const node = this.state.index.get(filePath);
    if (!node || node.type !== 'file') {
      const e = new Error('File not found');
      e.code = 'ENOENT';
      throw e;
    }
    const port = await this._ensureServer();
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + Math.max(5, ttlMinutes) * 60 * 1000;
    this.shares.set(token, { filePath: node.path, expiresAt, createdAt: Date.now() });

    const ip = getLanIp();
    const watchUrl = `http://${ip}:${port}/watch/${token}`;
    const streamUrl = `http://${ip}:${port}/stream/${token}`;
    return { token, watchUrl, streamUrl, expiresAt, ip, port, name: baseOf(node.path) };
  }

  revokeShare(token) {
    this.shares.delete(token);
    if (this.shares.size === 0 && this.server) {
      const s = this.server;
      this.server = null;
      this.port = 0;
      try { s.close(); } catch {}
    }
  }

  revokeAll() {
    this.shares.clear();
    if (this.server) {
      const s = this.server;
      this.server = null;
      this.port = 0;
      try { s.close(); } catch {}
    }
  }

  _getValidShare(token) {
    const entry = this.shares.get(token);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.shares.delete(token);
      return null;
    }
    return entry;
  }

  async _handle(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean);
    const kind = parts[0];
    const token = parts[1];
    const share = token ? this._getValidShare(token) : null;
    if (!share) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('This share link has expired or been stopped.');
    }

    const node = this.state.index.get(share.filePath);
    if (!node || node.type !== 'file') {
      res.writeHead(404);
      return res.end('File no longer exists.');
    }

    const name = baseOf(node.path);
    const ext = path.extname(name).toLowerCase();
    const isVideo = /^\.(mp4|mkv|mov|webm)$/.test(ext);
    const isAudio = /^\.(mp3|m4a|flac|wav|ogg)$/.test(ext);
    const isImage = /^\.(jpe?g|png|gif|webp|bmp)$/.test(ext);

    if (kind === 'watch') {
      const mediaTag = isVideo
        ? `<video src="/stream/${token}" controls autoplay playsinline style="max-width:100%;max-height:92vh;background:#000"></video>`
        : isAudio
          ? `<audio src="/stream/${token}" controls autoplay style="width:90%;max-width:640px"></audio>`
          : isImage
            ? `<img src="/stream/${token}" alt="${escHtml(name)}" style="max-width:100%;max-height:92vh" />`
            : `<iframe src="/stream/${token}" style="width:95vw;height:90vh;border:0;background:#fff"></iframe>`;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>${escHtml(name)} — TeleStore TV</title>` +
        `<style>html,body{margin:0;height:100%;background:#000;color:#e9f2fa;font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px}.t{font-size:14px;opacity:.75;padding:0 16px;text-align:center}</style>` +
        `</head><body>${mediaTag}<div class="t">${escHtml(name)} · Streaming live from TeleStore (no download)</div></body></html>`
      );
    }

    if (kind === 'stream') {
      if (!this.state.tg || !this.state.tg.peer) {
        res.writeHead(503);
        return res.end('Telegram not connected on host PC.');
      }
      const size = Number(node.size) || 0;
      let start = 0;
      let end = size - 1;
      let status = 200;
      const range = req.headers.range;
      if (range && size > 0) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
          if (m[1] === '') start = Math.max(size - Number(m[2]), 0);
          else {
            start = Number(m[1]);
            if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
          }
          if (start >= size || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            return res.end();
          }
          status = 206;
        }
      }
      const headers = {
        'Content-Type': node.mime || MIME[ext] || 'application/octet-stream',
        'Content-Length': size === 0 ? 0 : end - start + 1,
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || size === 0) return res.end();

      let aborted = false;
      res.on('close', () => { aborted = true; });
      for await (const buf of this.state.tg.readFileRange(node.parts || [], start, end)) {
        if (aborted) break;
        if (!res.write(buf)) {
          await new Promise((r) => {
            const done = () => { res.off('drain', done); res.off('close', done); r(); };
            res.on('drain', done);
            res.on('close', done);
          });
        }
      }
      res.end();
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  }
}

module.exports = { LanShareServer, getLanIp };
