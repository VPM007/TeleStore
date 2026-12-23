'use strict';
/**
 * Zero-dependency streaming ZIP64 writer (STORE method, data descriptors).
 * Supports folders of ANY size — including > 4 GB (4,294,967,295+ bytes)
 * and > 65,535 files — with zero temporary disk usage.
 */

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeAsync(res, buf) {
  return new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error('Client disconnected'));
    if (res.write(buf)) return resolve();
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('Client disconnected')); };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
    };
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}

async function streamFolderAsZip({ res, files, readFile }) {
  const centralEntries = [];
  let offset = 0n;

  for (const file of files) {
    const entryName = Buffer.from(file.relPath.replace(/^\/+/, ''), 'utf8');
    const localHeaderOffset = offset;

    // Local file header (version 4.5 for ZIP64 + UTF-8 + data descriptor)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4);     // version needed: 4.5 (ZIP64)
    lfh.writeUInt16LE(0x0808, 6); // UTF-8 + data descriptor
    lfh.writeUInt16LE(0, 8);      // STORE (zero CPU waste / instant streaming)
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(0xffffffff, 18); // ZIP64 marker
    lfh.writeUInt32LE(0xffffffff, 22); // ZIP64 marker
    lfh.writeUInt16LE(entryName.length, 26);
    lfh.writeUInt16LE(20, 28);    // extra field length (ZIP64 extra)

    // ZIP64 local extra field (placeholder sizes; actual sizes go in data descriptor)
    const z64Extra = Buffer.alloc(20);
    z64Extra.writeUInt16LE(0x0001, 0); // ZIP64 tag
    z64Extra.writeUInt16LE(16, 2);     // payload length (2x uint64)
    z64Extra.writeBigUInt64LE(0n, 4);
    z64Extra.writeBigUInt64LE(0n, 12);

    await writeAsync(res, lfh);
    await writeAsync(res, entryName);
    await writeAsync(res, z64Extra);
    offset += BigInt(lfh.length + entryName.length + z64Extra.length);

    let crc = 0;
    let size = 0n;
    for await (const chunk of readFile(file.node)) {
      crc = crc32Update(crc, chunk);
      size += BigInt(chunk.length);
      await writeAsync(res, chunk);
      offset += BigInt(chunk.length);
    }

    // ZIP64 data descriptor (64-bit sizes!)
    const dd = Buffer.alloc(24);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    dd.writeBigUInt64LE(size, 8);
    dd.writeBigUInt64LE(size, 16);
    await writeAsync(res, dd);
    offset += BigInt(dd.length);

    centralEntries.push({ entryName, crc: crc >>> 0, size, localHeaderOffset });
  }

  // Central directory with ZIP64 extended info on every entry
  const cdStart = offset;
  for (const e of centralEntries) {
    const z64Cd = Buffer.alloc(28);
    z64Cd.writeUInt16LE(0x0001, 0);
    z64Cd.writeUInt16LE(24, 2);
    z64Cd.writeBigUInt64LE(e.size, 4);
    z64Cd.writeBigUInt64LE(e.size, 12);
    z64Cd.writeBigUInt64LE(e.localHeaderOffset, 20);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(45, 4);
    cdh.writeUInt16LE(45, 6);
    cdh.writeUInt16LE(0x0808, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(e.crc, 16);
    cdh.writeUInt32LE(0xffffffff, 20);
    cdh.writeUInt32LE(0xffffffff, 24);
    cdh.writeUInt16LE(e.entryName.length, 28);
    cdh.writeUInt16LE(z64Cd.length, 30);
    cdh.writeUInt32LE(0xffffffff, 42);

    await writeAsync(res, cdh);
    await writeAsync(res, e.entryName);
    await writeAsync(res, z64Cd);
    offset += BigInt(cdh.length + e.entryName.length + z64Cd.length);
  }

  const cdSize = offset - cdStart;
  const totalEntries = BigInt(centralEntries.length);

  // ZIP64 End of Central Directory Record
  const z64EocdOffset = offset;
  const z64Eocd = Buffer.alloc(56);
  z64Eocd.writeUInt32LE(0x06064b50, 0);
  z64Eocd.writeBigUInt64LE(44n, 4);
  z64Eocd.writeUInt16LE(45, 12);
  z64Eocd.writeUInt16LE(45, 14);
  z64Eocd.writeUInt32LE(0, 16);
  z64Eocd.writeUInt32LE(0, 20);
  z64Eocd.writeBigUInt64LE(totalEntries, 24);
  z64Eocd.writeBigUInt64LE(totalEntries, 32);
  z64Eocd.writeBigUInt64LE(cdSize, 40);
  z64Eocd.writeBigUInt64LE(cdStart, 48);
  await writeAsync(res, z64Eocd);

  // ZIP64 End of Central Directory Locator
  const z64Loc = Buffer.alloc(20);
  z64Loc.writeUInt32LE(0x07064b50, 0);
  z64Loc.writeUInt32LE(0, 4);
  z64Loc.writeBigUInt64LE(z64EocdOffset, 8);
  z64Loc.writeUInt32LE(1, 16);
  await writeAsync(res, z64Loc);

  // Standard End of Central Directory Record (with 0xFFFFFFFF ZIP64 markers)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  eocd.writeUInt16LE(0, 20);
  await writeAsync(res, eocd);
  res.end();
}

module.exports = { streamFolderAsZip };
