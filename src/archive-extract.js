'use strict';
/**
 * TeleStore In-App Archive Extractor (ZIP & 7z)
 *
 * Downloads the archive ONCE sequentially (10x faster than Explorer's random seeks),
 * extracts using Windows' built-in tar.exe (with Expand-Archive fallback for .zip),
 * and either saves directly to a chosen PC folder OR uploads the extracted files
 * back into TeleStore Cloud using the resumable, deduplicated PC Upload queue.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { norm, baseOf, parentOf } = require('./index-store');
const { runPowerShellPicker } = require('./pc-upload');

function extractWithSystemTool(archivePath, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  return new Promise((resolve, reject) => {
    // Windows 10/11 built-in libarchive tar.exe extracts .zip, .7z, .tar, .gz natively!
    execFile('tar.exe', ['-xf', archivePath, '-C', outDir], { timeout: 60 * 60 * 1000, windowsHide: true }, (err) => {
      if (!err) return resolve();
      if (/\.zip$/i.test(archivePath)) {
        const ps = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`;
        return execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 60 * 60 * 1000, windowsHide: true }, (e2) => {
          if (e2) return reject(new Error(`Extraction failed: ${e2.message}`));
          resolve();
        });
      }
      reject(new Error(`Extraction failed (install 7-Zip or check archive): ${err.message}`));
    });
  });
}

function walkFiles(dir, baseDir = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, baseDir, out);
    else if (entry.isFile()) {
      const st = fs.statSync(abs);
      out.push({
        localPath: abs,
        rel: path.relative(baseDir, abs).replace(/\\/g, '/'),
        size: st.size,
        mtime: Math.floor(st.mtimeMs),
      });
    }
  }
  return out;
}

async function extractArchive(state, { filePath, mode = 'pc' }) {
  if (!state.tg || !state.tg.peer) throw new Error('Please connect to Telegram first.');
  const np = norm(filePath);
  const node = state.index.get(np);
  if (!node || node.type !== 'file') throw new Error('Archive file not found.');
  const fileName = baseOf(np);
  if (!/\.(zip|7z|tar|gz|tgz)$/i.test(fileName)) {
    throw new Error('Only .zip, .7z, .tar, and .tar.gz archives are supported.');
  }

  let destLocalDir = null;
  if (mode === 'pc') {
    const picked = await runPowerShellPicker('folder', `Choose folder to extract "${fileName}" into`);
    if (!picked.length) return { cancelled: true };
    destLocalDir = path.join(picked[0], fileName.replace(/\.(zip|7z|tar\.gz|tgz|tar)$/i, ''));
  }

  const workDir = path.join(os.tmpdir(), 'telestore-extract-' + crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  const tempArchive = path.join(workDir, fileName);
  const outDir = destLocalDir || path.join(workDir, 'extracted');

  const tr = state.trackTransfer('download', `Extracting ${fileName}`, node.size || 0);
  state.log(`[Extract] Downloading "${fileName}" sequentially (mode: ${mode})...`);

  // Run extraction asynchronously so UI stays 100% responsive
  (async () => {
    try {
      const ws = fs.createWriteStream(tempArchive);
      for await (const chunk of state.tg.readFileRange(node.parts || [], 0, (node.size || 1) - 1)) {
        tr.done += chunk.length;
        state.emitThrottled();
        if (!ws.write(chunk)) {
          await new Promise((r) => ws.once('drain', r));
        }
      }
      await new Promise((r, j) => ws.end((e) => (e ? j(e) : r())));
      state.log(`[Extract] Unpacking "${fileName}" into ${outDir}...`);
      await extractWithSystemTool(tempArchive, outDir);
      fs.promises.rm(tempArchive, { force: true }).catch(() => {});

      if (mode === 'cloud') {
        const files = walkFiles(outDir);
        const cloudFolder = norm(`${parentOf(np)}/${fileName.replace(/\.(zip|7z|tar\.gz|tgz|tar)$/i, '')}`);
        state.pcUpload.enqueueLocalItems(files, cloudFolder, { cleanupDir: workDir });
        state.log(`[Extract] Queued ${files.length} extracted file(s) back to TeleStore Cloud at ${cloudFolder}.`);
      } else {
        fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
        state.log(`[Extract] Finished extracting "${fileName}" to ${outDir}!`);
      }
    } catch (err) {
      state.log(`[Extract] Failed "${fileName}": ${err.message}`);
      fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    } finally {
      state.finishTransfer(tr);
    }
  })();

  return { ok: true, mode, target: mode === 'pc' ? destLocalDir : parentOf(np) };
}

module.exports = { extractArchive };
