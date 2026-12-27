'use strict';
/**
 * TeleStore Secure Local HTTP API & Streaming Server
 *
 * Security hardening:
 *  - Strictly binds to 127.0.0.1 (loopback only)
 *  - DNS rebinding protection (Host header allowlist)
 *  - Constant-time token verification (timingSafeEqual)
 *  - Strict CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy
 *  - Zero path traversal (all paths normalized through index-store.norm)
 *  - Direct streaming upload with automatic >2 GB splitting (zero temp disk)
 *  - Seamless HTTP Range download/streaming with multi-part reassembly + GCM decryption
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const {
  norm, baseOf, parentOf, detectCategory,
  PRIVATE_VAULT_ROOT, isPrivateVaultPath, hashVaultPassword, verifyVaultPassword,
} = require('./index-store');
const { FREE_MAX_PART_BYTES, PREMIUM_MAX_PART_BYTES } = require('./telegram');
const { streamFolderAsZip } = require('./zip-stream');
const { openInVlc } = require('./pc-upload');
const { startUrlUpload } = require('./url-upload');
const { extractArchive } = require('./archive-extract');
const tsCrypto = require('./crypto');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
};

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return out;
}

class ApiServer {
  constructor({ appState, publicDir, token, log }) {
    this.state = appState;
    this.publicDir = publicDir;
    this.token = token;
    this.log = log || (() => {});
    this.server = null;
    this.port = 0;
    this.sseClients = new Set();
    this.privateVaultUnlocked = false;
    this.privateVaultUnlockAt = 0;
    this.privateVaultIdleMs = 15 * 60 * 1000; // 15-min idle auto-lock backup
  }

  isVaultUnlocked() {
    if (!this.privateVaultUnlocked) return false;
    if (Date.now() - this.privateVaultUnlockAt > this.privateVaultIdleMs) {
      this.privateVaultUnlocked = false;
      return false;
    }
    return true;
  }

  touchVault() {
    if (this.privateVaultUnlocked) this.privateVaultUnlockAt = Date.now();
  }

  listen(port = 48123) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch((err) => this._sendError(res, err));
      });
      server.requestTimeout = 0;
      server.headersTimeout = 60000;
      server.keepAliveTimeout = 30000;
      server.on('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        resolve(this.port);
      });
    });
  }

  close() {
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {}
    }
    this.sseClients.clear();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        if (res.destroyed || res.writableEnded || res.writableLength > 512 * 1024) {
          this.sseClients.delete(res);
          try { res.destroy(); } catch {}
          continue;
        }
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  _setSecurityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self';"
    );
  }

  _isAllowedHost(req) {
    const host = String(req.headers.host || '').toLowerCase();
    return (
      host === `127.0.0.1:${this.port}` ||
      host === `localhost:${this.port}` ||
      host === '127.0.0.1' ||
      host === 'localhost'
    );
  }

  _isAuthorized(req, urlObj) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ') && safeEqual(auth.slice(7).trim(), this.token)) return true;
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.ts_token && safeEqual(cookies.ts_token, this.token)) return true;
    const qp = urlObj.searchParams.get('token');
    if (qp && safeEqual(qp, this.token)) return true;
    return false;
  }

  _sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  _sendError(res, err) {
    const codeMap = { ENOENT: 404, EEXIST: 409, EISDIR: 400, ENOTDIR: 400, EACCES: 403, EAUTH: 403, EINVAL: 400, EPERM: 403 };
    const status = codeMap[err && err.code] || 500;
    if (status === 500) this.log('API Error:', err.message);
    if (!res.headersSent) {
      this._sendJson(res, status, { ok: false, error: err.message || 'Internal server error', code: err.code || 'ERR' });
    } else {
      res.end();
    }
  }

  _readJson(req, maxBytes = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) {
          req.destroy();
          const e = new Error('Payload too large');
          e.code = 'EINVAL';
          return reject(e);
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          const e = new Error('Invalid JSON body');
          e.code = 'EINVAL';
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }

  async _serveStatic(req, res, pathname, urlObj) {
    // Allow initial bootstrap URL /?token=<token> to set HttpOnly SameSite=Strict cookie and redirect cleanly
    const qpToken = urlObj.searchParams.get('token');
    if (pathname === '/' && qpToken && safeEqual(qpToken, this.token)) {
      res.writeHead(302, {
        'Set-Cookie': `ts_token=${encodeURIComponent(this.token)}; Path=/; HttpOnly; SameSite=Strict`,
        Location: '/',
      });
      return res.end();
    }

    const rel = pathname === '/' ? '/index.html' : pathname;
    const safeRel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(this.publicDir, safeRel);
    if (!fullPath.startsWith(path.resolve(this.publicDir))) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    try {
      const st = await fs.promises.stat(fullPath);
      if (!st.isFile()) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      });
      fs.createReadStream(fullPath).pipe(res);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  }

  async _handle(req, res) {
    this._setSecurityHeaders(res);

    // DNS rebinding guard
    if (!this._isAllowedHost(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden host');
    }

    const urlObj = new URL(req.url, `http://127.0.0.1:${this.port}`);
    const p = urlObj.pathname;

    // Health endpoint (non-sensitive) for tray/launcher check
    if (p === '/api/health' && req.method === 'GET') {
      return this._sendJson(res, 200, { ok: true, app: 'TeleStore', status: this.state.status });
    }

    // Static UI assets
    if (!p.startsWith('/api/')) {
      return this._serveStatic(req, res, p, urlObj);
    }

    // All other /api/* routes require strict token authentication
    if (!this._isAuthorized(req, urlObj)) {
      return this._sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid local session token.' });
    }

    // Server-Sent Events (real-time progress & status)
    if (p === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: state\ndata: ${JSON.stringify(this.state.snapshot())}\n\n`);
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
      return;
    }

    // State & Overview
    if (p === '/api/state' && req.method === 'GET') {
      return this._sendJson(res, 200, { ok: true, data: this.state.snapshot() });
    }

    // rclone RC Queue Visibility & Instant Flush
    if (p === '/api/drive/queue' && req.method === 'GET') {
      const queue = await this.state.mounter.rcQueue();
      return this._sendJson(res, 200, { ok: true, data: queue });
    }
    if (p === '/api/drive/queue/boost' && req.method === 'POST') {
      const result = await this.state.mounter.boostQueue();
      return this._sendJson(res, 200, { ok: true, data: result });
    }

    // Native Windows Direct PC Upload (Zero Temp Copy, Resumable 512 MB Parts)
    if (p === '/api/upload/pc' && req.method === 'POST') {
      const body = await this._readJson(req);
      const mode = body.mode === 'folder' ? 'folder' : 'files';
      const destDir = norm(body.destDir || '/');
      const result = await this.state.pcUpload.pickAndQueue({ mode, destDir });
      return this._sendJson(res, 200, { ok: true, data: result });
    }

    // All Photos Gallery API (paginated across ALL photos — zero cap! NEVER leaks Private Vault!)
    if (p === '/api/photos' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit')) || 36));
      const offset = Math.max(0, Number(urlObj.searchParams.get('offset')) || 0);
      const items = [];
      const IMG = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;
      for (const n of this.state.index.nodes.values()) {
        if (n.type === 'file' && !n.trashed && !n.trashedAt && !isPrivateVaultPath(n.path) && (IMG.test(n.path) || String(n.mime || '').startsWith('image/'))) {
          items.push({ path: n.path, name: baseOf(n.path), size: n.size || 0, mtime: n.mtime || 0, starred: !!n.starred });
        }
      }
      items.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      const page = items.slice(offset, offset + limit);
      return this._sendJson(res, 200, {
        ok: true,
        items: page,
        total: items.length,
        offset,
        limit,
        hasMore: offset + page.length < items.length,
      });
    }

    // Clear Recent history (1-click)
    if (p === '/api/recent/clear' && req.method === 'POST') {
      this.state.index.clearRecent();
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true });
    }

    // Cross-Platform Private Vault Folder Lock (/Private Vault)
    if (p === '/api/vault-folder/status' && req.method === 'GET') {
      const hasPass = !!(this.state.index.meta.privateVault && this.state.index.meta.privateVault.hash);
      return this._sendJson(res, 200, { ok: true, exists: hasPass, unlocked: this.isVaultUnlocked(), root: PRIVATE_VAULT_ROOT });
    }
    if (p === '/api/vault-folder/setup' && req.method === 'POST') {
      const body = await this._readJson(req);
      const pw = String(body.password || '');
      if (pw.length < 4) return this._sendJson(res, 400, { ok: false, error: 'Vault password must be at least 4 characters.' });
      this.state.index.meta.privateVault = hashVaultPassword(pw);
      this.state.index.mkdirp(PRIVATE_VAULT_ROOT);
      this.state.index.changed();
      this.state.scheduleBackup();
      this.privateVaultUnlocked = true;
      this.privateVaultUnlockAt = Date.now();
      return this._sendJson(res, 200, { ok: true, exists: true, unlocked: true });
    }
    if (p === '/api/vault-folder/unlock' && req.method === 'POST') {
      const body = await this._readJson(req);
      const meta = this.state.index.meta.privateVault;
      if (!meta || !meta.hash) return this._sendJson(res, 404, { ok: false, error: 'No Private Vault password set yet.' });
      if (!verifyVaultPassword(String(body.password || ''), meta)) {
        return this._sendJson(res, 403, { ok: false, error: 'Incorrect Private Vault password.' });
      }
      this.privateVaultUnlocked = true;
      this.privateVaultUnlockAt = Date.now();
      this.state.index.mkdirp(PRIVATE_VAULT_ROOT);
      return this._sendJson(res, 200, { ok: true, unlocked: true });
    }
    if (p === '/api/vault-folder/lock' && req.method === 'POST') {
      this.privateVaultUnlocked = false;
      return this._sendJson(res, 200, { ok: true, unlocked: false });
    }
    if (p === '/api/vault-folder/reset' && req.method === 'POST') {
      const body = await this._readJson(req);
      const meta = this.state.index.meta.privateVault;
      const newPw = String(body.newPassword || '');
      if (newPw.length < 4) return this._sendJson(res, 400, { ok: false, error: 'New password must be at least 4 characters.' });
      if (meta && meta.hash && !body.forceReset) {
        if (!verifyVaultPassword(String(body.oldPassword || ''), meta)) {
          return this._sendJson(res, 403, { ok: false, error: 'Current password is incorrect.' });
        }
      }
      this.state.index.meta.privateVault = hashVaultPassword(newPw);
      this.state.index.mkdirp(PRIVATE_VAULT_ROOT);
      this.state.index.changed();
      this.state.scheduleBackup();
      this.privateVaultUnlocked = true;
      this.privateVaultUnlockAt = Date.now();
      return this._sendJson(res, 200, { ok: true, exists: true, unlocked: true });
    }

    // Zero-Storage Direct Telegram Chat Media Preview (0 GB added to Cloud!)
    if (p === '/api/chats/preview' && req.method === 'POST') {
      if (!this.state.tg) return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
      const body = await this._readJson(req);
      const items = await this.state.tg.previewChatMedia(body.ref, Math.min(120, Number(body.limit) || 80));
      return this._sendJson(res, 200, { ok: true, items });
    }

    // Zero-Storage Direct Telegram Chat Stream (supports HTTP Range + VLC!)
    if (p === '/api/chats/stream' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!this.state.tg) return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
      let chatRef;
      try { chatRef = JSON.parse(urlObj.searchParams.get('chat') || ''); } catch { return this._sendJson(res, 400, { ok: false, error: 'Invalid chat ref.' }); }
      const msgId = Number(urlObj.searchParams.get('msgId')) || 0;
      const size = Number(urlObj.searchParams.get('size')) || 0;
      const mime = urlObj.searchParams.get('mime') || 'application/octet-stream';
      const thumb = urlObj.searchParams.get('thumb') || undefined;
      if (!msgId) return this._sendJson(res, 400, { ok: false, error: 'Missing msgId.' });
      let start = 0;
      let end = size > 0 ? size - 1 : 0;
      let status = 200;
      const range = req.headers.range;
      if (range && size > 0) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
          if (m[1] === '') start = Math.max(size - Number(m[2]), 0);
          else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
          if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
          status = 206;
        }
      }
      const headers = {
        'Content-Type': mime,
        'Content-Length': size > 0 ? (end - start + 1) : 0,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || size === 0) return res.end();
      let aborted = false;
      const isAborted = () => aborted || res.destroyed;
      // Do NOT listen to req.on('close') — in Node 18+/26 it fires immediately on GET before streaming starts!
      res.on('close', () => {
        if (!res.writableEnded) aborted = true;
      });
      const part = { msgId, size, chat: chatRef, ...(thumb ? { thumb } : {}) };
      try {
        for await (const buf of this.state.tg.readPlainRange(part, start, end, isAborted, true)) {
          if (isAborted()) break;
          if (!res.write(buf)) {
            await new Promise((r) => { const ok = () => { res.off('drain', ok); res.off('close', ok); r(); }; res.on('drain', ok); res.on('close', ok); });
          }
        }
        if (!res.writableEnded) res.end();
      } catch (e) {
        if (!isAborted() && !res.destroyed) res.destroy(e);
      }
      return;
    }

    // Open video/audio directly in VLC (Drive file OR zero-storage direct chat stream!)
    if (p === '/api/files/vlc' && req.method === 'POST') {
      const body = await this._readJson(req);
      if (body.streamUrl && String(body.streamUrl).startsWith('/api/chats/stream?')) {
        const directUrl = `http://127.0.0.1:${this.port}${body.streamUrl}&token=${encodeURIComponent(this.token)}`;
        const resVlc = openInVlc(directUrl, String(body.title || 'Telegram Stream'));
        return this._sendJson(res, 200, { ok: true, data: resVlc });
      }
      const filePath = norm(body.path || '');
      const node = this.state.index.get(filePath);
      if (!node || node.type !== 'file') {
        return this._sendJson(res, 404, { ok: false, error: 'File not found.' });
      }
      const streamUrl = `http://127.0.0.1:${this.port}/api/file?path=${encodeURIComponent(filePath)}&token=${encodeURIComponent(this.token)}`;
      const resVlc = openInVlc(streamUrl, baseOf(filePath));
      return this._sendJson(res, 200, { ok: true, data: resVlc });
    }

    // Transfer Pause / Resume & Strict Order Queue Settings
    if (p === '/api/transfer/pause' && req.method === 'POST') {
      const body = await this._readJson(req);
      const ok = this.state.pcUpload.pauseTransfer(String(body.id || ''));
      return this._sendJson(res, ok ? 200 : 404, { ok });
    }
    if (p === '/api/transfer/resume' && req.method === 'POST') {
      const body = await this._readJson(req);
      const ok = this.state.pcUpload.resumeTransfer(String(body.id || ''));
      return this._sendJson(res, ok ? 200 : 404, { ok });
    }
    if (p === '/api/queue/settings' && req.method === 'POST') {
      const body = await this._readJson(req);
      const strictOrder = this.state.pcUpload.setStrictOrder(!!body.strictOrder);
      return this._sendJson(res, 200, { ok: true, data: { strictOrder } });
    }

    // Remote URL Upload (streams straight to Telegram, SSRF-protected)
    if (p === '/api/upload/url' && req.method === 'POST') {
      const body = await this._readJson(req);
      const result = await startUrlUpload(this.state, {
        url: String(body.url || '').trim(),
        destDir: norm(body.destDir || '/'),
        fileName: String(body.fileName || ''),
      });
      return this._sendJson(res, 200, { ok: true, data: result });
    }

    // In-App ZIP / 7z Extract (to PC folder OR back into TeleStore Cloud)
    if (p === '/api/files/extract' && req.method === 'POST') {
      const body = await this._readJson(req);
      const result = await extractArchive(this.state, {
        filePath: String(body.path || ''),
        mode: body.mode === 'cloud' ? 'cloud' : 'pc',
      });
      return this._sendJson(res, 200, { ok: true, data: result });
    }

    // Settings
    if (p === '/api/settings' && req.method === 'POST') {
      const body = await this._readJson(req);
      const data = await this.state.updateSettings(body);
      return this._sendJson(res, 200, { ok: true, data });
    }

    // Telegram API Key setup
    if (p === '/api/apikey' && req.method === 'POST') {
      const body = await this._readJson(req);
      const data = await this.state.setApiKey(body.apiId, body.apiHash);
      return this._sendJson(res, 200, { ok: true, data });
    }

    // Auth: QR Code Login
    if (p === '/api/auth/qr/start' && req.method === 'POST') {
      await this.state.startQrLogin(async (url, expires) => {
        const dataUrl = await QRCode.toDataURL(url, {
          margin: 1,
          width: 280,
          color: { dark: '#0b1929', light: '#ffffff' },
        });
        this.broadcast('qr', { dataUrl, expires });
      });
      return this._sendJson(res, 200, { ok: true });
    }
    if (p === '/api/auth/qr/cancel' && req.method === 'POST') {
      this.state.cancelQrLogin();
      return this._sendJson(res, 200, { ok: true });
    }
    if (p === '/api/auth/phone/send' && req.method === 'POST') {
      const body = await this._readJson(req);
      const r = await this.state.sendCode(body.phone);
      return this._sendJson(res, 200, { ok: true, data: r });
    }
    if (p === '/api/auth/phone/verify' && req.method === 'POST') {
      const body = await this._readJson(req);
      const r = await this.state.signInCode(body.code);
      return this._sendJson(res, 200, { ok: true, data: r });
    }
    if (p === '/api/auth/2fa' && req.method === 'POST') {
      const body = await this._readJson(req);
      const r = await this.state.verify2FA(body.password);
      return this._sendJson(res, 200, { ok: true, data: r });
    }
    if (p === '/api/auth/logout' && req.method === 'POST') {
      await this.state.logout();
      return this._sendJson(res, 200, { ok: true });
    }

    // Encryption Vault
    if (p === '/api/vault/setup' && req.method === 'POST') {
      const body = await this._readJson(req);
      const data = await this.state.enableEncryption(body.passphrase);
      return this._sendJson(res, 200, { ok: true, data });
    }
    if (p === '/api/vault/unlock' && req.method === 'POST') {
      const body = await this._readJson(req);
      const data = await this.state.unlockVault(body.passphrase);
      return this._sendJson(res, 200, { ok: true, data });
    }
    if (p === '/api/vault/lock' && req.method === 'POST') {
      const data = this.state.lockVault();
      return this._sendJson(res, 200, { ok: true, data });
    }
    if (p === '/api/vault/toggle' && req.method === 'POST') {
      const body = await this._readJson(req);
      const data = this.state.setEncryptUploads(!!body.enabled);
      return this._sendJson(res, 200, { ok: true, data });
    }

    // Filesystem Listing / Search / Recent / Starred
    if (p === '/api/list' && req.method === 'GET') {
      const dir = norm(urlObj.searchParams.get('path') || '/');
      const isVault = isPrivateVaultPath(dir);
      if (isVault) {
        const hasPass = !!(this.state.index.meta.privateVault && this.state.index.meta.privateVault.hash);
        if (!this.isVaultUnlocked()) {
          return this._sendJson(res, 423, { ok: false, locked: true, exists: hasPass, error: hasPass ? 'Private Vault is locked.' : 'Set a password for Private Vault.' });
        }
        this.touchVault();
      }
      // Strictly NEVER expose Private Vault inside My Drive (even if unlocked in this session)!
      const rawItems = this.state.index.list(dir, { includePrivate: isVault });
      if (this.state.tg && this.state.tg.peer && this.state.transfers.size === 0) {
        this.state.tg.prefetchMessages(rawItems.filter((n) => n.type === 'file').slice(0, 40)).catch(() => {});
      }
      const sizesMap = this.state.index.folderSizes({ includePrivate: isVault });
      const items = rawItems.map((n) => ({
        ...n,
        name: baseOf(n.path),
        size: n.type === 'dir' ? (sizesMap.get(n.path) || 0) : n.size,
        category: n.type === 'file' ? detectCategory(baseOf(n.path)) : 'folder',
      }));
      return this._sendJson(res, 200, { ok: true, path: dir, items, stats: this.state.index.stats() });
    }
    if (p === '/api/search' && req.method === 'GET') {
      const q = urlObj.searchParams.get('q') || '';
      const category = urlObj.searchParams.get('category') || 'all';
      const starredOnly = urlObj.searchParams.get('starred') === '1';
      // NEVER leak Private Vault items into public Search or Starred!
      const sizesMap = this.state.index.folderSizes({ includePrivate: false });
      const items = this.state.index.search(q, { category, starredOnly, includePrivate: false })
        .filter((n) => !isPrivateVaultPath(n.path))
        .map((n) => ({
          ...n,
          name: baseOf(n.path),
          size: n.type === 'dir' ? (sizesMap.get(n.path) || 0) : n.size,
          category: n.type === 'file' ? detectCategory(baseOf(n.path)) : 'folder',
        }));
      return this._sendJson(res, 200, { ok: true, items });
    }
    if (p === '/api/recent' && req.method === 'GET') {
      const items = this.state.index.recent(50).map((n) => ({
        ...n,
        name: baseOf(n.path),
        category: detectCategory(baseOf(n.path)),
      }));
      return this._sendJson(res, 200, { ok: true, items });
    }

    // Folder / File Operations
    if (p === '/api/mkdir' && req.method === 'POST') {
      const body = await this._readJson(req);
      const np = norm(body.path);
      const node = this.state.index.mkdir(np);
      if (this.state.folders) {
        const segs = np.split('/').filter(Boolean);
        if (segs.length === 1) this.state.folders.ensureFolderChannel(segs[0]).catch(() => {});
      }
      this.state.scheduleBackup();
      return this._sendJson(res, 201, { ok: true, node });
    }
    if (p === '/api/move' && req.method === 'POST') {
      const body = await this._readJson(req);
      if ((isPrivateVaultPath(body.from) || isPrivateVaultPath(body.to)) && !this.isVaultUnlocked()) {
        return this._sendJson(res, 423, { ok: false, locked: true, error: 'Unlock Private Vault first.' });
      }
      const orphans = this.state.index.move(body.from, body.to, body.overwrite !== false);
      if (orphans.length) this.state.deleteOrphans(orphans).catch(() => {});
      if (this.state.folders) this.state.folders.onFolderMoved(body.from, body.to).catch(() => {});
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true });
    }
    if (p === '/api/copy' && req.method === 'POST') {
      const body = await this._readJson(req);
      if ((isPrivateVaultPath(body.from) || isPrivateVaultPath(body.to)) && !this.isVaultUnlocked()) {
        return this._sendJson(res, 423, { ok: false, locked: true, error: 'Unlock Private Vault first.' });
      }
      const copied = this.state.index.copy(body.from, body.to);
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true, copied });
    }
    if (p === '/api/star' && req.method === 'POST') {
      const body = await this._readJson(req);
      const node = this.state.index.toggleStar(body.path);
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true, node });
    }
    if (p === '/api/delete' && req.method === 'POST') {
      const body = await this._readJson(req);
      if (body.permanent) {
        const orphans = this.state.index.remove(body.path);
        if (orphans.length) await this.state.deleteOrphans(orphans);
      } else {
        this.state.index.trash(body.path);
      }
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true, trashed: !body.permanent });
    }

    // Recycle Bin endpoints
    if (p === '/api/trash' && req.method === 'GET') {
      const items = this.state.index.trashList().map((n) => ({
        ...n,
        name: baseOf(n.path),
        category: n.type === 'file' ? detectCategory(baseOf(n.path)) : 'folder',
      }));
      return this._sendJson(res, 200, { ok: true, items });
    }
    if (p === '/api/trash/restore' && req.method === 'POST') {
      const body = await this._readJson(req);
      this.state.index.restore(body.path);
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true });
    }
    if (p === '/api/trash/empty' && req.method === 'POST') {
      const orphans = this.state.index.emptyTrash();
      if (orphans.length) await this.state.deleteOrphans(orphans);
      this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true, deletedParts: orphans.length });
    }

    // Cancel active upload with full rollback
    if (p === '/api/transfer/cancel' && req.method === 'POST') {
      const body = await this._readJson(req);
      const ok = this.state.cancelTransfer(body.id);
      if (!ok) {
        return this._sendJson(res, 404, { ok: false, error: 'Transfer already finished or cannot be cancelled.' });
      }
      return this._sendJson(res, 200, { ok: true });
    }

    // Temporary LAN Share / TV Cast link (solves Chromecast / Smart TV playback!)
    if (p === '/api/share/create' && req.method === 'POST') {
      const body = await this._readJson(req);
      const info = await this.state.lanShare.createShare(norm(body.path), Number(body.ttlMinutes) || 120);
      const qrDataUrl = await QRCode.toDataURL(info.watchUrl, { margin: 1, width: 220 });
      return this._sendJson(res, 200, { ok: true, data: { ...info, qrDataUrl } });
    }
    if (p === '/api/share/stop' && req.method === 'POST') {
      const body = await this._readJson(req);
      if (body.token) this.state.lanShare.revokeShare(body.token);
      else this.state.lanShare.revokeAll();
      return this._sendJson(res, 200, { ok: true });
    }

    // Sync Existing Telegram Chats (Saved Messages, Channels, Groups)
    if (p === '/api/chats' && req.method === 'GET') {
      if (!this.state.tg || !this.state.tg.peer) {
        return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
      }
      const chats = await this.state.tg.listChats();
      return this._sendJson(res, 200, { ok: true, chats });
    }
    if (p === '/api/chats/sync' && req.method === 'POST') {
      if (!this.state.tg || !this.state.tg.peer) {
        return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
      }
      const body = await this._readJson(req);
      const destFolder = norm(body.destFolder || '/Telegram');
      if (isPrivateVaultPath(destFolder)) {
        const meta = this.state.index.meta.privateVault;
        if (!meta || !meta.hash) {
          return this._sendJson(res, 423, { ok: false, locked: true, error: 'Set a Private Vault password first before syncing into Private Vault.' });
        }
        const provided = String(body.vaultPassword || '');
        if (!this.isVaultUnlocked() && !verifyVaultPassword(provided, meta)) {
          return this._sendJson(res, 403, { ok: false, locked: true, error: 'Incorrect Private Vault password.' });
        }
        this.privateVaultUnlocked = true;
        this.privateVaultUnlockAt = Date.now();
      }
      const selected = Array.isArray(body.chats) ? body.chats : [];
      let totalAdded = 0;
      for (const chat of selected) {
        try {
          totalAdded += await this.state.tg.syncChatMedia(chat, this.state.index, { targetBase: destFolder });
        } catch (e) {
          this.log(`Chat sync error (${chat.title}):`, e.message);
        }
      }
      if (totalAdded > 0) this.state.scheduleBackup();
      return this._sendJson(res, 200, { ok: true, added: totalAdded, destFolder });
    }

    // Stream entire folder as a single .zip download (zero temp disk!)
    if (p === '/api/download-folder' && req.method === 'GET') {
      if (!this.state.tg || !this.state.tg.peer) {
        return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
      }
      const dir = norm(urlObj.searchParams.get('path') || '/');
      const node = this.state.index.get(dir);
      if (!node || node.type !== 'dir') {
        const e = new Error('Folder not found');
        e.code = 'ENOENT';
        throw e;
      }
      const files = this.state.index.collectFilesUnder(dir).map((f) => ({
        node: f,
        relPath: dir === '/' ? f.path.slice(1) : f.path.slice(dir.length + 1),
      }));
      const zipName = (baseOf(dir) || 'TeleStore') + '.zip';
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
        'Cache-Control': 'no-store',
      });
      await streamFolderAsZip({
        res,
        folderName: zipName,
        files,
        readFile: (fNode) => this.state.tg.readFileRange(fNode.parts || [], 0, (Number(fNode.size) || 0) - 1),
      });
      return;
    }

    // Cache & Sync Actions
    if (p === '/api/sync' && req.method === 'POST') {
      const changed = await this.state.syncWithCloud();
      return this._sendJson(res, 200, { ok: true, changed, stats: this.state.index.stats() });
    }
    if (p === '/api/cache/clear' && req.method === 'POST') {
      await this.state.clearCache();
      return this._sendJson(res, 200, { ok: true });
    }

    // Windows Virtual Drive (rclone + WinFsp)
    if (p === '/api/drive/status' && req.method === 'GET') {
      return this._sendJson(res, 200, { ok: true, data: this.state.driveStatus() });
    }
    if (p === '/api/drive/mount' && req.method === 'POST') {
      const body = await this._readJson(req);
      const data = await this.state.mountDrive(body.letter);
      return this._sendJson(res, 200, { ok: true, data });
    }
    if (p === '/api/drive/unmount' && req.method === 'POST') {
      const data = await this.state.unmountDrive();
      return this._sendJson(res, 200, { ok: true, data });
    }
    if (p === '/api/drive/open' && req.method === 'POST') {
      const data = this.state.openDriveFolder();
      return this._sendJson(res, 200, { ok: true, data });
    }

    // Direct Streaming Upload with Auto-Split (>2 GB)
    if (p === '/api/upload' && req.method === 'POST') {
      return this._handleUpload(req, res, urlObj);
    }

    // Seamless Download & Range Streaming (Auto-Recombine + GCM Decrypt)
    if (p === '/api/file' && (req.method === 'GET' || req.method === 'HEAD')) {
      return this._handleDownload(req, res, urlObj);
    }

    return this._sendJson(res, 404, { ok: false, error: 'Endpoint not found' });
  }

  async _handleUpload(req, res, urlObj) {
    if (!this.state.tg || !this.state.tg.peer) {
      return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
    }
    const targetPath = norm(urlObj.searchParams.get('path') || '');
    if (!targetPath || targetPath === '/') {
      const e = new Error('Invalid destination file path');
      e.code = 'EINVAL';
      throw e;
    }
    const fileName = baseOf(targetPath);
    const cl = req.headers['content-length'];
    const declaredTotal = cl && /^\d+$/.test(cl) ? Number(cl) : Number(urlObj.searchParams.get('size') || 0) || null;
    const isPremium = !!(this.state.config.data.premiumAccount || (this.state.user && this.state.user.premium));
    const configuredPartMB = Number(this.state.config.data.partSizeMB) || 1900;
    const maxPartBytes = Math.min(
      Math.max(10, configuredPartMB) * 1024 * 1024,
      isPremium ? PREMIUM_MAX_PART_BYTES : FREE_MAX_PART_BYTES
    );

    const encryptKey =
      this.state.config.data.encryptUploads && this.state.tg.masterKey ? this.state.tg.masterKey : null;
    if (this.state.config.data.encryptUploads && !encryptKey) {
      return this._sendJson(res, 403, { ok: false, error: 'Unlock your encryption vault before uploading encrypted files.' });
    }

    const totalParts = declaredTotal ? Math.max(1, Math.ceil(declaredTotal / maxPartBytes)) : null;
    const transfer = this.state.trackTransfer('upload', fileName, declaredTotal || 0, {
      partCurrent: 1,
      partTotal: totalParts || 1,
      cancellable: true,
    });
    const parts = [];
    // Single private channel mode: all folders store cleanly in the one main channel
    const folderRef = null;
    let currentStream = null;
    let bytesInPart = 0;
    let bytesBefore = 0;
    let aborted = false;

    const triggerCancel = () => {
      aborted = true;
      if (currentStream) currentStream.cancel();
      try { req.destroy(); } catch {}
    };
    this.state.registerAbort(transfer.id, triggerCancel);

    req.on('aborted', () => {
      aborted = true;
    });

    const openPart = () => {
      const idx = parts.length;
      transfer.partCurrent = idx + 1;
      transfer.partTotal = totalParts || Math.max(idx + 1, 1);
      this.state.emitThrottled();
      const partPlainSize = declaredTotal !== null ? Math.min(maxPartBytes, declaredTotal - idx * maxPartBytes) : null;
      const multi = totalParts === null ? idx > 0 : totalParts > 1;
      // Encrypted uploads hide the real filename from Telegram!
      const tgName = encryptKey
        ? `${crypto.randomBytes(10).toString('hex')}.tstore`
        : multi
          ? `${fileName}.part${String(idx + 1).padStart(3, '0')}`
          : fileName;
      currentStream = this.state.tg.createUploadStream({
        name: tgName,
        size: partPlainSize,
        ref: folderRef,
        encryptKey,
        onProgress: (wireSent) => {
          transfer.done = Math.min(bytesBefore + wireSent, declaredTotal || bytesBefore + wireSent);
          this.state.emitThrottled();
        },
      });
      bytesInPart = 0;
    };

    const closePart = async () => {
      const idx = parts.length;
      const caption = encryptKey
        ? '🔒 TeleStore (encrypted AES-256-GCM)'
        : `📁 ${targetPath}${totalParts > 1 || idx > 0 ? ` (part ${idx + 1}${totalParts ? '/' + totalParts : ''})` : ''}`;
      const resPart = await currentStream.finish(caption);
      bytesBefore += resPart.size;
      parts.push(resPart);
      currentStream = null;
    };

    try {
      for await (let chunk of req) {
        if (aborted) throw new Error('Upload aborted by client');
        while (chunk.length > 0) {
          if (!currentStream) openPart();
          const take = Math.min(chunk.length, maxPartBytes - bytesInPart);
          await currentStream.write(chunk.subarray(0, take));
          bytesInPart += take;
          chunk = chunk.subarray(take);
          if (bytesInPart >= maxPartBytes) {
            await closePart();
          }
        }
      }
      if (aborted) throw new Error('Upload aborted by client');
      if (currentStream && bytesInPart > 0) {
        await closePart();
      }
      const totalPlain = parts.reduce((sum, pt) => sum + pt.size, 0);
      if (declaredTotal !== null && totalPlain !== declaredTotal) {
        throw new Error(`Incomplete upload: received ${totalPlain} of ${declaredTotal} bytes`);
      }
      const ext = path.extname(fileName).toLowerCase();
      const oldParts = this.state.index.putFile(targetPath, {
        size: totalPlain,
        plainSize: totalPlain,
        parts,
        mime: MIME_TYPES[ext] || 'application/octet-stream',
        encrypted: !!encryptKey,
      });
      if (oldParts.length) this.state.deleteOrphans(oldParts).catch(() => {});
      this.state.scheduleBackup();
      this.state.finishTransfer(transfer);
      this.log(`Uploaded ${targetPath} (${(totalPlain / 1048576).toFixed(2)} MB, ${parts.length} part(s)${encryptKey ? ', encrypted' : ''})`);
      return this._sendJson(res, 201, {
        ok: true,
        path: targetPath,
        size: totalPlain,
        parts: parts.length,
        encrypted: !!encryptKey,
      });
    } catch (err) {
      if (currentStream) currentStream.cancel();
      // FULL ROLLBACK: delete EVERY already-uploaded part of this file from Telegram!
      if (parts.length) {
        this.log(`Rolling back ${parts.length} uploaded part(s) for cancelled/failed upload: ${targetPath}`);
        await this.state.tg.deleteMessages(parts.map((pt) => pt.msgId), folderRef).catch(() => {});
      }
      this.state.finishTransfer(transfer);
      if (aborted) {
        return this._sendJson(res, 499, { ok: false, cancelled: true, error: 'Upload cancelled and rolled back cleanly.' });
      }
      throw err;
    }
  }

  async _handleDownload(req, res, urlObj) {
    if (!this.state.tg || !this.state.tg.peer) {
      return this._sendJson(res, 503, { ok: false, error: 'Not connected to Telegram yet.' });
    }
    const targetPath = norm(urlObj.searchParams.get('path') || '');
    const forceDownload = urlObj.searchParams.get('download') === '1';
    const node = this.state.index.get(targetPath);
    if (!node || node.type !== 'file') {
      const e = new Error('File not found');
      e.code = 'ENOENT';
      throw e;
    }
    if (isPrivateVaultPath(targetPath)) {
      if (!this.isVaultUnlocked()) {
        return this._sendJson(res, 423, { ok: false, locked: true, error: 'Private Vault is locked.' });
      }
      this.touchVault();
    }
    // Track recent access for the Recent view (never pollute Recent with thumbnail previews!)
    const isThumb = urlObj.searchParams.get('thumb') === '1';
    if (!isThumb && (!req.headers.range || String(req.headers.range).startsWith('bytes=0-'))) {
      this.state.index.touchAccessed(targetPath);
    }

    const isEncrypted = node.encrypted || (node.parts || []).some((pt) => pt && pt.enc);
    if (isEncrypted && !this.state.tg.masterKey) {
      const e = new Error('This file is encrypted. Unlock your encryption vault first.');
      e.code = 'EACCES';
      throw e;
    }

    // Fast tiny-thumbnail path: serves Telegram's embedded thumb (~15-40 KB) in memory (0 B DiskCache, 0 Transfers noise!)
    if (isThumb && !isEncrypted && (node.parts || []).length === 1 && typeof this.state.tg.readThumbnailBuffer === 'function') {
      let thumbAborted = false;
      res.on('close', () => { thumbAborted = true; });
      const thumbBuf = await this.state.tg.readThumbnailBuffer(node.parts[0], () => thumbAborted);
      if (thumbAborted || res.destroyed) return;
      if (thumbBuf && thumbBuf.length) {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': thumbBuf.length,
          'Cache-Control': 'private, max-age=600',
        });
        return res.end(req.method === 'HEAD' ? undefined : thumbBuf);
      }
      if (urlObj.searchParams.get('onlyEmbedded') === '1') {
        res.writeHead(204, { 'Cache-Control': 'private, max-age=300' });
        return res.end();
      }
    } else if (isThumb && urlObj.searchParams.get('onlyEmbedded') === '1') {
      res.writeHead(204, { 'Cache-Control': 'private, max-age=300' });
      return res.end();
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

    const fileName = baseOf(node.path);
    const ext = path.extname(fileName).toLowerCase();
    const contentType = node.mime || MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': isEncrypted ? 'no-store' : 'private, max-age=300',
      'Content-Disposition': `${forceDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const transfer = isThumb ? null : this.state.trackTransfer('download', fileName, end - start + 1);
    let aborted = false;
    res.on('close', () => {
      aborted = true;
    });

    try {
      for await (const buf of this.state.tg.readFileRange(node.parts || [], start, end, () => aborted, isThumb)) {
        if (aborted) break;
        if (transfer) {
          transfer.done += buf.length;
          this.state.emitThrottled();
        }
        if (!res.write(buf)) {
          await new Promise((r) => {
            const done = () => {
              res.off('drain', done);
              res.off('close', done);
              r();
            };
            res.on('drain', done);
            res.on('close', done);
          });
        }
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      this.log(`Download failed for ${targetPath}:`, err.message);
      if (!res.headersSent) {
        this._sendError(res, err);
      } else {
        res.destroy(err);
      }
    } finally {
      if (transfer) this.state.finishTransfer(transfer);
    }
  }
}

module.exports = { ApiServer, safeEqual };
