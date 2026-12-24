'use strict';
/**
 * TeleStore High-Speed MTProto Engine
 *
 * Key upgrades over Tele2Drive:
 *  - Persistent session: NEVER wipes session on network timeouts/glitches.
 *  - Adaptive 8x parallel streaming uploads (512 KiB MTProto parts, zero temp disk).
 *  - Automatic >2 GB file splitting (default 1900 MiB/part for free users,
 *    optional 3900 MiB/part for Premium users) and seamless Range reassembly.
 *  - Adaptive 6x parallel downloads with DC sender reuse & LRU header caching.
 *  - Authenticated chunked AES-256-GCM encryption/decryption (random-access + tamper-proof).
 */

const bigInt = require('big-integer');
const crypto = require('crypto');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const { DiskCache } = require('./cache');
const tsCrypto = require('./crypto');

const CHANNEL_TITLE = 'Tele2Drive';
const CHANNEL_MARK = '#teledisco-v1'; // kept compatible with Tele2Drive private channels!
const INDEX_FILE_NAME = 'teledisco-indice.json';

const DL_CHUNK = 1024 * 1024;          // 1 MiB (max MTProto upload.GetFile limit)
const DL_PARALLEL = 8;                 // 8x parallel chunk download (faster retrieval!)
const UP_PART = 512 * 1024;            // 512 KiB (max MTProto upload.SaveBigFilePart)
const UP_LARGE_THRESHOLD = 10 * 1024 * 1024; // >10 MiB uses SaveBigFilePart
const UP_PARALLEL = 10;                // 10x parallel part upload (faster uploads!)

const FREE_MAX_PART_BYTES = 1900 * 1024 * 1024;    // safely under Telegram's 2 GB free limit
const PREMIUM_MAX_PART_BYTES = 3900 * 1024 * 1024; // safely under Telegram's 4 GB Premium limit

/** Compute exact plain part splits for a given total size and max part limit. */
function computePartLimits(totalSize, maxPartBytes = FREE_MAX_PART_BYTES) {
  if (totalSize <= 0) return [];
  const parts = [];
  let remaining = totalSize;
  let offset = 0;
  while (remaining > 0) {
    const size = Math.min(remaining, maxPartBytes);
    parts.push({ index: parts.length, offset, size });
    offset += size;
    remaining -= size;
  }
  return parts;
}

class TelegramEngine {
  constructor({ apiId, apiHash, session, log, cacheDir, cacheLimitMB = 1024 }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 12,
      retryDelay: 1500,
      autoReconnect: true,
      deviceModel: 'TeleStore Desktop',
      appVersion: '1.0.0',
      systemVersion: 'Windows',
    });
    this.client.setLogLevel('error');
    this.peer = null;
    this._msgCache = new Map(); // cacheKey -> { msg, at }
    this._login = null;
    this.masterKey = null; // 32-byte Buffer when encryption vault is unlocked
    this.cache = cacheDir ? new DiskCache(cacheDir, cacheLimitMB * 1024 * 1024) : null;
  }

  sessionString() {
    return this.client.session.save();
  }

  async connect() {
    await this.client.connect();
  }

  async disconnect() {
    try {
      await this.client.disconnect();
    } catch {}
  }

  /**
   * Checks session validity WITHOUT falsely revoking on transient network issues.
   * Returns: true (valid), false (explicitly revoked by Telegram), or throws on network error.
   */
  async verifySession() {
    try {
      await this.client.invoke(new Api.updates.GetState());
      return true;
    } catch (e) {
      const m = String(e.errorMessage || '');
      if (/(AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED)/.test(m)) {
        return false;
      }
      throw e;
    }
  }

  async getMe() {
    const u = await this.client.getMe();
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
      premium: !!u.premium,
    };
  }

  // ---------- Auth Flows ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: !!r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Request the login code first.');
    try {
      const r = await this.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: this._login.phone,
          phoneCodeHash: this._login.hash,
          phoneCode: String(code).trim(),
        })
      );
      if (r instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('No Telegram account found for this phone number.');
      }
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => {
      if (u instanceof Api.UpdateLoginToken) {
        scanned = true;
        if (wake) wake();
      }
    };
    this.client.addEventHandler(handler);

    const exportTok = () =>
      this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const handleResp = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };

    try {
      while (!cancel.cancelled) {
        let r;
        try {
          r = await exportTok();
        } catch (e) {
          if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
          throw e;
        }
        const t = await handleResp(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
        onQr(url, tok.expires * 1000);
        const waitMs = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => {
          wake = res;
          cancel.wake = res;
          setTimeout(res, waitMs);
        });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await handleResp(await exportTok());
            if (t2.done) return { needPassword: false };
          } catch (e) {
            if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
            throw e;
          }
        }
      }
      const err = new Error('QR login cancelled');
      err.cancelled = true;
      throw err;
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async logout() {
    try {
      await this.client.invoke(new Api.auth.LogOut());
    } catch {}
  }

  // ---------- Storage Channel ----------
  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({
        channelId: bigInt(saved.id),
        accessHash: bigInt(saved.hash),
      });
      try {
        await this.client.invoke(
          new Api.channels.GetChannels({
            id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })],
          })
        );
        return { ...saved, created: false };
      } catch (e) {
        this.log('Saved channel unreachable, searching dialogs...', e.message);
        this.peer = null;
      }
    }

    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && (ent.title === CHANNEL_TITLE || ent.title === 'TeleStore')) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(CHANNEL_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
          }
        } catch {}
      }
    }

    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: 'TeleStore Cloud',
        about: `TeleStore private cloud storage. Do not delete messages here. ${CHANNEL_MARK}`,
        broadcast: true,
      })
    );
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  _peerFor(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') {
      return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    }
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') {
      return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    }
    throw new Error('Unknown chat reference');
  }

  // ---------- High-Speed Streaming Upload (8x Parallel) ----------
  createUploadStream({ name, size, ref, encryptKey, onProgress }) {
    const self = this;
    const fileId = bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
    const encryptor = encryptKey ? tsCrypto.createPartEncryptor(encryptKey) : null;
    const knownSize = Number.isFinite(size) && size >= 0;
    const expectedWireSize = knownSize ? (encryptor ? tsCrypto.encryptedSize(size) : size) : null;
    let isLarge = knownSize ? expectedWireSize > UP_LARGE_THRESHOLD : null;
    const totalPartsKnown = knownSize ? Math.max(1, Math.ceil(expectedWireSize / UP_PART)) : -1;

    let pending = [];
    let pendingLen = 0;
    let partIdx = 0;
    let plainReceived = 0;
    let wireReceived = 0;
    let wireSent = 0;
    let firstErr = null;
    let cancelled = false;
    const inFlight = new Set();

function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sendPart = (idx, bytes, total) => {
      const p = (async () => {
        for (let attempt = 0; ; attempt++) {
          if (cancelled) throw new Error('Upload cancelled');
          try {
            const sender = await withTimeout(
              self.client.getSender(self.client.session.dcId),
              30000,
              'getSender'
            );
            await withTimeout(
              sender.send(
                isLarge
                  ? new Api.upload.SaveBigFilePart({ fileId, filePart: idx, fileTotalParts: total, bytes })
                  : new Api.upload.SaveFilePart({ fileId, filePart: idx, bytes })
              ),
              45000,
              `upload part ${idx}`
            );
            wireSent += bytes.length;
            if (onProgress) onProgress(wireSent);
            return;
          } catch (e) {
            if (cancelled) throw new Error('Upload cancelled');
            if (e.seconds) {
              await new Promise((r) => setTimeout(r, Math.min(e.seconds, 60) * 1000));
              continue;
            }
            if (attempt < 12) {
              await new Promise((r) => setTimeout(r, Math.min(1000 * (attempt + 1), 8000)));
              continue;
            }
            throw e;
          }
        }
      })();
      inFlight.add(p);
      p.catch((e) => {
        firstErr = firstErr || e;
      }).finally(() => inFlight.delete(p));
      return p;
    };

    const takeBytes = (n) => {
      const out = Buffer.allocUnsafe(n);
      let off = 0;
      while (off < n) {
        const head = pending[0];
        const take = Math.min(head.length, n - off);
        head.copy(out, off, 0, take);
        off += take;
        if (take === head.length) pending.shift();
        else pending[0] = head.subarray(take);
      }
      pendingLen -= n;
      return out;
    };

    const flush = async (final) => {
      const ready = () => {
        if (isLarge === null || pendingLen === 0) return false;
        if (knownSize) return pendingLen >= UP_PART || final;
        return pendingLen > UP_PART;
      };
      while (ready()) {
        while (inFlight.size >= UP_PARALLEL) {
          await Promise.race(inFlight).catch(() => {});
        }
        if (firstErr) throw firstErr;
        sendPart(partIdx++, takeBytes(Math.min(UP_PART, pendingLen)), totalPartsKnown);
      }
    };

    const pushWire = async (buf) => {
      if (!buf || !buf.length) return;
      pending.push(buf);
      pendingLen += buf.length;
      wireReceived += buf.length;
      if (isLarge === null && wireReceived > UP_LARGE_THRESHOLD) isLarge = true;
      await flush(false);
    };

    return {
      async write(buf) {
        if (firstErr) throw firstErr;
        if (!buf || !buf.length) return;
        plainReceived += buf.length;
        if (encryptor) {
          const blocks = encryptor.push(buf);
          for (const b of blocks) await pushWire(b);
        } else {
          await pushWire(Buffer.from(buf));
        }
      },
      async finish(caption) {
        if (encryptor) {
          const tail = encryptor.finish();
          for (const b of tail) await pushWire(b);
        }
        if (isLarge === null) isLarge = false;
        await flush(true);
        if (!knownSize && pendingLen > 0) {
          await Promise.all([...inFlight]).catch(() => {});
          if (firstErr) throw firstErr;
          const total = partIdx + 1;
          await sendPart(partIdx++, takeBytes(pendingLen), isLarge ? total : -1);
        }
        await Promise.all([...inFlight]).catch(() => {});
        if (firstErr) throw firstErr;
        if (wireReceived <= 0) throw new Error('Empty files cannot be uploaded to Telegram.');
        const partsCount = Math.max(partIdx, 1);
        const inputFile = isLarge
          ? new Api.InputFileBig({ id: fileId, parts: partsCount, name })
          : new Api.InputFile({ id: fileId, parts: partsCount, name, md5Checksum: '' });
        const msg = await self.client.sendFile(ref ? self._peerFor(ref) : self.peer, {
          file: inputFile,
          caption: String(caption || '').slice(0, 1000),
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
        });
        const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + msg.id;
        self._msgCache.set(ck, { msg, at: Date.now() });
        const result = { msgId: msg.id, size: plainReceived, wireSize: wireReceived };
        if (ref) {
          result.chat = ref;
          result.owned = true;
        }
        if (encryptor) {
          result.enc = encryptor.meta;
        }
        return result;
      },
      cancel() {
        cancelled = true;
      },
      get plainReceived() {
        return plainReceived;
      },
    };
  }

  // ---------- High-Speed Download & Random-Access Range Reading ----------
  async _getMessage(part, fresh = false) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + msgId;
    const cached = this._msgCache.get(ck);
    if (!fresh && cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.msg;
    const [msg] = await this.client.getMessages(this._peerFor(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      const err = new Error(`Message ${msgId} not found on Telegram.`);
      err.code = 'ENOENT';
      throw err;
    }
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _fileLocation(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return {
        dcId: doc.dcId,
        loc: new Api.InputDocumentFileLocation({
          id: doc.id,
          accessHash: doc.accessHash,
          fileReference: doc.fileReference,
          thumbSize: '',
        }),
      };
    }
    const ph = msg.media.photo;
    const sizes = (ph.sizes || []).filter(
      (s) => !(s instanceof Api.PhotoStrippedSize || s instanceof Api.PhotoPathSize || s instanceof Api.PhotoCachedSize)
    );
    const largest = sizes.sort((a, b) => (b.size || 0) - (a.size || 0))[0];
    const thumb = (part && part.thumb) || (largest && largest.type) || 'x';
    return {
      dcId: ph.dcId,
      loc: new Api.InputPhotoFileLocation({
        id: ph.id,
        accessHash: ph.accessHash,
        fileReference: ph.fileReference,
        thumbSize: thumb,
      }),
    };
  }

  async _downloadWireChunk(part, offset, state) {
    const cacheKey = `${part.chat ? part.chat.id || 's' : 'm'}:${part.msgId}@${offset}`;
    const wireSize = part.wireSize || part.size || 0;
    const isEdge = offset === 0 || (wireSize > DL_CHUNK && offset === Math.floor((wireSize - 1) / DL_CHUNK) * DL_CHUNK);
    if (isEdge && this.cache) {
      const hit = await this.cache.get(cacheKey);
      if (hit) return hit;
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._getMessage(part, attempt > 0 && state.refRefresh);
        const { dcId: docDc, loc } = this._fileLocation(msg, part);
        const sender = await this.client.getSender(state.dcId || docDc);
        const res = await this.client.invokeWithSender(
          new Api.upload.GetFile({
            location: loc,
            offset: bigInt(offset),
            limit: DL_CHUNK,
            precise: false,
            cdnSupported: false,
          }),
          sender
        );
        const buf = Buffer.from(res.bytes);
        if (isEdge && this.cache && buf.length) {
          this.cache.set(cacheKey, buf).catch(() => {});
        }
        return buf;
      } catch (e) {
        const m = String(e.errorMessage || '');
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) {
          state.refRefresh = true;
          continue;
        }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) {
          state.dcId = e.newDc;
          continue;
        }
        if (e.seconds) {
          await new Promise((r) => setTimeout(r, Math.min(e.seconds, 30) * 1000));
          continue;
        }
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
    throw new Error('Failed to download chunk from Telegram.');
  }

  /**
   * Read raw ciphertext/plaintext byte range [start, end] (inclusive) from a part
   * using adaptive 6x parallel MTProto downloads.
   */
  async *readWireRange(part, start, end) {
    if (end < start) return;
    const firstOffset = Math.floor(start / DL_CHUNK) * DL_CHUNK;
    const offsets = [];
    for (let o = firstOffset; o <= end; o += DL_CHUNK) offsets.push(o);

    const state = {};
    const pending = [];
    let next = 0;
    let concurrency = offsets.length > 1 ? Math.min(DL_PARALLEL, offsets.length) : 1;

    const fill = () => {
      while (pending.length < concurrency && next < offsets.length) {
        const o = offsets[next++];
        pending.push({ o, promise: this._downloadWireChunk(part, o, state) });
      }
    };

    fill();
    while (pending.length) {
      const { o, promise } = pending.shift();
      const buf = await promise;
      fill();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < DL_CHUNK) break;
    }
  }

  /**
   * Read plaintext byte range [plainStart, plainEnd] (inclusive) from a part.
   * Transparently authenticates and decrypts chunked AES-256-GCM parts with
   * full random-access seek support!
   */
  async *readPlainRange(part, plainStart, plainEnd) {
    if (plainEnd < plainStart) return;
    if (!part.enc) {
      // Unencrypted part
      yield* this.readWireRange(part, plainStart, plainEnd);
      return;
    }
    if (!this.masterKey) {
      const err = new Error('This file is encrypted. Unlock your encryption vault to open it.');
      err.code = 'EACCES';
      throw err;
    }
    const bs = part.enc.bs || tsCrypto.BLOCK_SIZE;
    const baseNonce = Buffer.from(part.enc.nonce, 'base64');
    const wireSize = part.wireSize || tsCrypto.encryptedSize(part.size, bs);
    const map = tsCrypto.mapPlainRangeToCipher(plainStart, plainEnd, bs);
    const clampedEnd = Math.min(map.cipherEnd, wireSize - 1);

    let carry = Buffer.alloc(0);
    let blockIndex = map.firstBlock;
    let plainOffset = blockIndex * bs;

    for await (const chunk of this.readWireRange(part, map.cipherStart, clampedEnd)) {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      while (carry.length >= map.stride && blockIndex <= map.lastBlock) {
        const encBlock = carry.subarray(0, map.stride);
        carry = carry.subarray(map.stride);
        const plain = tsCrypto.decryptBlock(this.masterKey, baseNonce, blockIndex++, encBlock);
        const s = Math.max(plainStart - plainOffset, 0);
        const e = Math.min(plainEnd - plainOffset + 1, plain.length);
        if (s < e) yield plain.subarray(s, e);
        plainOffset += plain.length;
      }
    }
    if (carry.length > 0 && blockIndex <= map.lastBlock) {
      const plain = tsCrypto.decryptBlock(this.masterKey, baseNonce, blockIndex++, carry);
      const s = Math.max(plainStart - plainOffset, 0);
      const e = Math.min(plainEnd - plainOffset + 1, plain.length);
      if (s < e) yield plain.subarray(s, e);
    }
  }

  /**
   * Read plaintext byte range [start, end] across a multi-part file,
   * seamlessly recombining >2 GB split parts on the fly.
   */
  async *readFileRange(parts, start, end) {
    let partStart = 0;
    for (const part of parts) {
      const partEnd = partStart + part.size - 1;
      if (partEnd >= start && partStart <= end) {
        const s = Math.max(start, partStart) - partStart;
        const e = Math.min(end, partEnd) - partStart;
        yield* this.readPlainRange(part, s, e);
      }
      partStart += part.size;
      if (partStart > end) break;
    }
  }

  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (!list.length) return;
    if (ref && ref.type !== 'channel') return;
    const channel = ref
      ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })
      : this.peer;
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel, id: slice }));
      const prefix = (ref ? `channel${ref.id}` : 'main') + ':';
      for (const id of slice) this._msgCache.delete(prefix + id);
    }
  }

  // ---------- Per-Folder Private Channels ----------
  async createFolderChannel(title) {
    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: String(title).slice(0, 128),
        about: 'TeleStore folder channel. Only you have access. #teledisco-pasta',
        broadcast: true,
      })
    );
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  async renameFolderChannel(ref, newTitle) {
    await this.client.invoke(
      new Api.channels.EditTitle({
        channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }),
        title: String(newTitle).slice(0, 128),
      })
    );
  }

  /** Batch-prefetch Telegram message metadata for a folder's files so opening them is instant! */
  async prefetchMessages(files) {
    const groups = new Map();
    const now = Date.now();
    for (const f of (files || []).slice(0, 150)) {
      for (const pt of f.parts || []) {
        if (!pt || !pt.msgId) continue;
        const ref = pt.chat || null;
        const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + pt.msgId;
        const cached = this._msgCache.get(ck);
        if (cached && now - cached.at < 30 * 60 * 1000) continue;
        const gk = ref ? `${ref.type}:${ref.id}` : 'main';
        if (!groups.has(gk)) groups.set(gk, { ref, ids: [] });
        groups.get(gk).ids.push(pt.msgId);
      }
    }
    for (const { ref, ids } of groups.values()) {
      for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);
        try {
          const msgs = await this.client.getMessages(this._peerFor(ref), { ids: batch });
          const prefix = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':';
          for (const m of msgs || []) {
            if (m && m.media && (m.media.document || m.media.photo)) {
              this._msgCache.set(prefix + m.id, { msg: m, at: Date.now() });
            }
          }
        } catch {}
      }
    }
  }

  // ---------- Sync Existing Telegram Chats (Saved Messages, Channels, Groups) ----------
  async listChats() {
    const mainId = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const chats = [{ key: 'self', title: 'Saved Messages', kind: 'saved', ref: { type: 'self' } }];
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === mainId) continue;
        chats.push({
          key: 'c' + e.id,
          title: e.title || 'Untitled',
          kind: e.megagroup ? 'group' : 'channel',
          ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() },
        });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        chats.push({
          key: 'g' + e.id,
          title: e.title || 'Untitled',
          kind: 'group',
          ref: { type: 'chat', id: e.id.toString() },
        });
      }
    }
    return chats;
  }

  /**
   * Scan media (photos, videos, music, documents) from an existing Telegram chat
   * WITHOUT re-uploading anything — stores message refs directly in /Telegram/<ChatName>/.
   */
  async syncChatMedia(chat, index, { limitPerFilter = 250 } = {}) {
    const peer = chat.ref.type === 'self' ? 'me' : this._peerFor(chat.ref);
    const safeTitle = String(chat.title || 'Chat').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Chat';
    const seen = new Set();
    let added = 0;

    const filters = [
      { filter: new Api.InputMessagesFilterPhotoVideo(), fallbackExt: '.jpg' },
      { filter: new Api.InputMessagesFilterDocument(), fallbackExt: '' },
      { filter: new Api.InputMessagesFilterMusic(), fallbackExt: '.mp3' },
    ];

    for (const { filter, fallbackExt } of filters) {
      let count = 0;
      for await (const msg of this.client.iterMessages(peer, { filter, limit: limitPerFilter })) {
        if (!msg || !msg.media || seen.has(msg.id)) continue;
        seen.add(msg.id);
        count++;

        let name = null;
        let size = 0;
        let mime = '';
        let thumb = undefined;

        if (msg.media.photo && msg.media.photo.sizes) {
          const sizes = msg.media.photo.sizes.filter(
            (s) => !(s instanceof Api.PhotoStrippedSize || s instanceof Api.PhotoPathSize || s instanceof Api.PhotoCachedSize)
          );
          const best = sizes.sort((a, b) => (b.size || 0) - (a.size || 0))[0];
          if (!best || !best.size) continue;
          size = best.size;
          mime = 'image/jpeg';
          thumb = best.type;
          name = `photo_${msg.id}.jpg`;
        } else if (msg.media.document && msg.media.document.attributes) {
          const doc = msg.media.document;
          const fnAttr = doc.attributes.find((a) => a instanceof Api.DocumentAttributeFilename);
          const sticker = doc.attributes.find((a) => a instanceof Api.DocumentAttributeSticker);
          if (sticker) continue;
          name = (fnAttr && fnAttr.fileName) || `file_${msg.id}${fallbackExt}`;
          size = Number(doc.size) || 0;
          mime = doc.mimeType || 'application/octet-stream';
        } else {
          continue;
        }

        const safeName = String(name).replace(/[\\/:*?"<>|]/g, '_');
        const vPath = `/Telegram/${safeTitle}/${safeName}`;
        if (!index.get(vPath)) {
          const part = { msgId: msg.id, size, chat: chat.ref, owned: false };
          if (thumb) part.thumb = thumb;
          index.putFile(vPath, {
            size,
            plainSize: size,
            parts: [part],
            mime,
            encrypted: false,
            mtime: (msg.date || Math.floor(Date.now() / 1000)) * 1000,
          });
          added++;
        }
        if (count >= limitPerFilter) break;
      }
    }
    return added;
  }

  // ---------- Cloud Index Backup ----------
  async backupIndex(json) {
    const buf = Buffer.from(JSON.stringify(json), 'utf8');
    const up = this.createUploadStream({ name: INDEX_FILE_NAME, size: buf.length });
    for (let o = 0; o < buf.length; o += UP_PART) {
      await up.write(buf.subarray(o, o + UP_PART));
    }
    const { msgId } = await up.finish(`${CHANNEL_MARK} index rev ${json.rev}`);
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true }));
    } catch {}
    return msgId;
  }

  async findLatestIndex(knownMsgId) {
    const pick = (msgs) => {
      let best = null;
      for (const m of msgs || []) {
        const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
        if (name !== INDEX_FILE_NAME) continue;
        if (!best || m.id > best.id) best = m;
      }
      return best;
    };
    let best = pick(await this.client.getMessages(this.peer, { limit: 30 }));
    if (!best) best = pick(await this.client.getMessages(this.peer, { limit: 30, search: INDEX_FILE_NAME }));
    if (!best) return null;
    if (knownMsgId && best.id <= knownMsgId) return { msgId: best.id, same: true };
    const buf = await this.client.downloadMedia(best, {});
    const data = JSON.parse(Buffer.from(buf).toString('utf8'));
    return { msgId: best.id, data };
  }
}

module.exports = {
  TelegramEngine,
  computePartLimits,
  FREE_MAX_PART_BYTES,
  PREMIUM_MAX_PART_BYTES,
  DL_CHUNK,
  UP_PART,
  CHANNEL_MARK,
  INDEX_FILE_NAME,
};
