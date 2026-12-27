'use strict';
/**
 * TeleStore Local WebDAV Server (127.0.0.1 only)
 *
 * Exposes TeleStore's virtual filesystem index + Telegram streaming engine
 * as a fast WebDAV endpoint mounted by rclone + WinFsp as a real Windows drive (e.g. T:\).
 *
 * Features:
 *  - Direct streaming uploads (copy a 5 GB file from C:\ to T:\ with zero temp disk bloat)
 *  - Automatic >2 GB splitting (1900 MB free / 3900 MB Premium)
 *  - Transparent multi-part reassembly + HTTP Range seeking on reads
 *  - Optional AES-256-GCM encryption/decryption when vault is unlocked & enabled
 *  - Constant-time Bearer token protection
 */

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { norm, parentOf, baseOf, isPrivateVaultPath } = require('./index-store');
const { FREE_MAX_PART_BYTES, PREMIUM_MAX_PART_BYTES } = require('./telegram');
const { safeEqual } = require('./api');

const FAKE_TOTAL = 1024 ** 5; // 1 PB so Windows Explorer shows "unlimited" free space

const MIME = {
  '.txt': 'text/plain', '.html': 'text/html', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
};

const escXml = (s) =>
  String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const partTag = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : String(x.msgId));

class WebDavServer {
  constructor({ appState, token, log }) {
    this.state = appState;
    this.token = token;
    this.log = log || (() => {});
    this.server = null;
    this.port = 0;
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch((err) => this._fail(res, err));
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
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const code = map[e && e.code] || 500;
    if (code === 500) this.log('[WebDAV] Error:', e.message);
    if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String(e.message || e));
  }

  _pathOf(req) {
    const u = new URL(req.url, 'http://127.0.0.1');
    let p;
    try {
      p = decodeURIComponent(u.pathname);
    } catch {
      p = u.pathname;
    }
    return norm(p);
  }

  _readBody(req) {
    return new Promise((resolve) => {
      const ch = [];
      req.on('data', (c) => ch.push(c));
      req.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
    });
  }

  async _handle(req, res) {
    if (this.token) {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7).trim(), this.token)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
        return res.end();
      }
    }

    const p = this._pathOf(req);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');

    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET':
      case 'HEAD': return this._get(req, res, p);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE':
      case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK':
        res.writeHead(204);
        return res.end();
      default:
        res.writeHead(405);
        return res.end();
    }
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'TeleStore' : baseOf(node.path);
    let props =
      `<D:displayname>${escXml(name)}</D:displayname>` +
      `<D:getlastmodified>${mtime}</D:getlastmodified>` +
      `<D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.state.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, FAKE_TOTAL - used)}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props +=
        `<D:resourcetype/>` +
        `<D:getcontentlength>${node.size || 0}</D:getcontentlength>` +
        `<D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype>` +
        `<D:getetag>"${(node.parts || []).map(partTag).join('-')}-${node.size || 0}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${escXml(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    if (isPrivateVaultPath(p)) {
      res.writeHead(403);
      return res.end('Private Vault is accessible only inside TeleStore with your password.');
    }
    const node = this.state.index.get(p);
    if (!node) {
      res.writeHead(404);
      return res.end();
    }
    const depth = req.headers.depth === '0' ? 0 : 1;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      const children = this.state.index.list(p).filter((c) => !isPrivateVaultPath(c.path));
      for (const child of children) {
        xml += this._propXml(child);
      }
      // Never trigger background MTProto prefetches while uploads are active (keeps Explorer instant!)
      if (this.state.tg && this.state.tg.peer && this.state.transfers.size === 0) {
        this.state.tg.prefetchMessages(children.filter((n) => n.type === 'file').slice(0, 40)).catch(() => {});
      }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    await this._readBody(req);
    const node = this.state.index.get(p);
    if (!node) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(
      `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escXml(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`
    );
  }

  async _get(req, res, p) {
    if (isPrivateVaultPath(p)) {
      res.writeHead(403);
      return res.end('Private Vault is password-protected. Open it inside TeleStore.');
    }
    const node = this.state.index.get(p);
    if (!node) {
      res.writeHead(404);
      return res.end();
    }
    if (node.type === 'dir') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : node.path);
    }
    if (!this.state.tg || !this.state.tg.peer) {
      res.writeHead(503);
      return res.end('Telegram not connected');
    }
    const isEncrypted = node.encrypted || (node.parts || []).some((pt) => pt && pt.enc);
    if (isEncrypted && !this.state.tg.masterKey) {
      res.writeHead(403);
      return res.end('Encrypted file: unlock vault in TeleStore');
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

    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': node.mime || MIME[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime || Date.now()).toUTCString(),
      ETag: `"${(node.parts || []).map(partTag).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const transfer = this.state.trackTransfer('download', baseOf(node.path), end - start + 1);
    let aborted = false;
    const isAborted = () => aborted || res.destroyed;
    const onAbort = () => {
      if (!res.writableEnded) aborted = true;
    };
    res.on('close', onAbort);
    res.on('error', onAbort);
    try {
      for await (const buf of this.state.tg.readFileRange(node.parts || [], start, end, isAborted)) {
        if (isAborted()) break;
        transfer.done += buf.length;
        this.state.emitThrottled();
        if (!res.write(buf)) {
          await new Promise((r) => {
            const ok = () => { res.off('drain', ok); res.off('close', ok); r(); };
            res.on('drain', ok);
            res.on('close', ok);
          });
        }
      }
      if (!res.writableEnded) res.end();
    } catch (e) {
      if (!isAborted()) {
        this.log('[WebDAV] Read failed:', node.path, e.message);
        if (!res.destroyed) res.destroy(e);
      }
    } finally {
      res.off('close', onAbort);
      res.off('error', onAbort);
      this.state.finishTransfer(transfer);
    }
  }

  async _put(req, res, p) {
    if (p === '/') {
      res.writeHead(405);
      return res.end();
    }
    if (!this.state.tg || !this.state.tg.peer) {
      await this._readBody(req);
      res.writeHead(503);
      return res.end('Telegram not connected');
    }

    let parent = this.state.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') {
      try {
        this.state.index.mkdirp(parentOf(p));
        parent = this.state.index.get(parentOf(p));
      } catch {
        parent = null;
      }
    }
    if (!parent || parent.type !== 'dir') {
      await this._readBody(req);
      res.writeHead(409);
      return res.end('Parent folder does not exist');
    }

    const existing = this.state.index.get(p);
    if (existing && existing.type === 'dir') {
      await this._readBody(req);
      res.writeHead(405);
      return res.end();
    }

    const name = baseOf(p);
    const cl = req.headers['content-length'];
    const total = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;

    // Ignore 0-byte placeholder files Windows Explorer creates briefly before writing real bytes
    if (total === 0) {
      await this._readBody(req);
      if (!existing) this.state.index.putFile(p, { size: 0, parts: [], mime: MIME[path.extname(name).toLowerCase()] || 'application/octet-stream' });
      res.writeHead(existing ? 204 : 201);
      return res.end();
    }

    // SMART DUPLICATE SKIP: if exact same path + byte size is already stored on Telegram,
    // skip re-uploading instantly (even if Windows Explorer clicked Replace)!
    if (existing && existing.type === 'file' && total !== null && Number(existing.size) === total && Array.isArray(existing.parts) && existing.parts.length > 0) {
      await this._readBody(req);
      if (this.state.sessionStats) this.state.sessionStats.skipped++;
      this.state.emitThrottled();
      res.writeHead(204);
      return res.end();
    }

    const isPremium = !!(this.state.config.data.premiumAccount || (this.state.user && this.state.user.premium));
    const configuredPartMB = Number(this.state.config.data.partSizeMB) || 1900;
    const maxPartBytes = Math.min(
      Math.max(10, configuredPartMB) * 1024 * 1024,
      isPremium ? PREMIUM_MAX_PART_BYTES : FREE_MAX_PART_BYTES
    );

    const encryptKey =
      this.state.config.data.encryptUploads && this.state.tg.masterKey ? this.state.tg.masterKey : null;
    if (this.state.config.data.encryptUploads && !encryptKey) {
      await this._readBody(req);
      res.writeHead(403);
      return res.end('Unlock encryption vault in TeleStore first');
    }

    const totalParts = total !== null ? Math.max(1, Math.ceil(total / maxPartBytes)) : null;
    const transfer = this.state.trackTransfer('upload', name, total || 0, {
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
      if (currentStream) {
        try { currentStream.cancel(); } catch {}
      }
      try { req.destroy(); } catch {}
      try { res.destroy(); } catch {}
    };
    this.state.registerAbort(transfer.id, triggerCancel);

    req.on('aborted', () => { aborted = true; });

    const openPart = () => {
      const idx = parts.length;
      transfer.partCurrent = idx + 1;
      transfer.partTotal = totalParts || Math.max(idx + 1, 1);
      this.state.emitThrottled();
      const partPlainSize = total !== null ? Math.min(maxPartBytes, total - idx * maxPartBytes) : null;
      const multi = totalParts === null ? idx > 0 : totalParts > 1;
      const tgName = encryptKey
        ? `${crypto.randomBytes(10).toString('hex')}.tstore`
        : multi
          ? `${name}.part${String(idx + 1).padStart(3, '0')}`
          : name;
      currentStream = this.state.tg.createUploadStream({
        name: tgName,
        size: partPlainSize,
        ref: folderRef,
        encryptKey,
        onProgress: (wireSent) => {
          transfer.done = Math.min(bytesBefore + wireSent, total || bytesBefore + wireSent);
          this.state.emitThrottled();
        },
      });
      bytesInPart = 0;
    };

    const closePart = async () => {
      const idx = parts.length;
      const caption = encryptKey
        ? '🔒 TeleStore (encrypted AES-256-GCM)'
        : `📁 ${p}${totalParts > 1 || idx > 0 ? ` (part ${idx + 1}${totalParts ? '/' + totalParts : ''})` : ''}`;
      const r = await currentStream.finish(caption);
      bytesBefore += r.size;
      parts.push(r);
      currentStream = null;
    };

    try {
      for await (let chunk of req) {
        if (aborted) throw new Error('Upload aborted');
        while (chunk.length > 0) {
          if (!currentStream) openPart();
          const take = Math.min(chunk.length, maxPartBytes - bytesInPart);
          await currentStream.write(chunk.subarray(0, take));
          bytesInPart += take;
          chunk = chunk.subarray(take);
          if (bytesInPart >= maxPartBytes) await closePart();
        }
      }
      if (aborted) throw new Error('Upload aborted');
      if (currentStream && bytesInPart > 0) await closePart();

      const totalPlain = parts.reduce((a, x) => a + x.size, 0);
      if (total !== null && totalPlain !== total) {
        throw new Error(`Incomplete upload (${totalPlain} of ${total} bytes)`);
      }

      const oldParts = this.state.index.putFile(p, {
        size: totalPlain,
        plainSize: totalPlain,
        parts,
        mime: MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
        encrypted: !!encryptKey,
      });
      if (oldParts.length) {
        setTimeout(() => this.state.deleteOrphans(oldParts).catch(() => {}), 2 * 60 * 1000).unref?.();
      }
      if (this.state.sessionStats) {
        this.state.sessionStats.uploaded++;
        this.state.sessionStats.bytes += totalPlain;
      }
      this.state.scheduleBackup();
      this.log(`[Drive] Uploaded ${p} (${(totalPlain / 1048576).toFixed(2)} MB, ${parts.length} part(s))`);
      res.writeHead(existing ? 204 : 201);
      res.end();
    } catch (e) {
      if (currentStream) currentStream.cancel();
      if (parts.length) this.state.tg.deleteMessages(parts.map((x) => x.msgId), folderRef).catch(() => {});
      if (aborted) {
        this.log(`[Drive] Upload cancelled: ${p}`);
        if (!res.headersSent) {
          res.writeHead(499);
          res.end('Upload cancelled');
        }
        return;
      }
      throw e;
    } finally {
      this.state.finishTransfer(transfer);
    }
  }

  async _delete(req, res, p) {
    // Soft delete to Recycle Bin so accidental deletes from T:\ are recoverable!
    this.state.index.trash(p);
    this.state.scheduleBackup();
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.state.index.get(p)) {
      res.writeHead(405);
      return res.end();
    }
    const parent = this.state.index.get(parentOf(p));
    if (!parent) {
      res.writeHead(409);
      return res.end();
    }
    this.state.index.mkdir(p);
    if (this.state.folders) {
      const segs = norm(p).split('/').filter(Boolean);
      if (segs.length === 1) this.state.folders.ensureFolderChannel(segs[0]).catch(() => {});
    }
    this.state.scheduleBackup();
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    const destHeader = req.headers.destination;
    if (!destHeader) {
      res.writeHead(400);
      return res.end('Missing Destination');
    }
    let dest;
    try {
      dest = norm(decodeURIComponent(new URL(destHeader, 'http://127.0.0.1').pathname));
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.state.index.get(dest);
    const removed = req.method === 'MOVE' ? this.state.index.move(p, dest, overwrite) : this.state.index.copy(p, dest, overwrite);
    if (removed.length) this.state.deleteOrphans(removed).catch(() => {});
    if (req.method === 'MOVE' && this.state.folders) this.state.folders.onFolderMoved(p, dest).catch(() => {});
    this.state.scheduleBackup();
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.state.index.get(p)) {
      const parent = this.state.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.state.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(
      `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`
    );
  }
}

module.exports = { WebDavServer };
