(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = {
    tela: 'unidade',
    fileView: 'drive', // drive | recent | starred | photos | trash
    sortBy: localStorage.getItem('ts_sort') || 'name-asc',
    viewMode: localStorage.getItem('ts_vmode') || 'list',
    currentPath: '/',
    search: '',
    currentItems: [],
    photoList: [],
    photoIndex: -1,
    activeVideoEl: null,
    activePreviewPath: '',
    activeShareToken: '',
    loadedChats: [],
    app: null,
    wasLoggedIn: null,
    lastLogHash: '',
    lastTransferHash: '',
  };

  function fmtBytes(b) {
    const n = Number(b) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function toast(msg, isErr = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (isErr ? ' erro' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('oculto'), 3200);
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof Blob)) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, { credentials: 'same-origin', ...opts, headers });
    const data = await res.json().catch(() => ({ ok: false, error: 'Request failed' }));
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // 2-slot cancellable thumbnail loader so HTTP/1.1 connection pool (6 slots) NEVER stalls!
  let thumbQueue = [];
  const activeThumbJobs = new Set();
  const THUMB_MAX_CONCURRENT = 2;

  function pumpThumbs() {
    while (activeThumbJobs.size < THUMB_MAX_CONCURRENT && thumbQueue.length > 0) {
      const img = thumbQueue.shift();
      if (!img || !img.isConnected) continue;
      const src = img.getAttribute('data-thumb-src');
      if (!src) continue;
      img.removeAttribute('data-thumb-src');
      img.setAttribute('data-thumb-loading', '1');
      const job = { img, cancelled: false };
      activeThumbJobs.add(job);
      const done = () => {
        if (job.cancelled) return;
        job.cancelled = true;
        activeThumbJobs.delete(job);
        img.removeAttribute('data-thumb-loading');
        pumpThumbs();
      };
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
      img.src = src;
    }
  }

  function cancelThumbQueue(container) {
    const scope = container || document;
    thumbQueue = thumbQueue.filter((img) => {
      if (!img || !img.isConnected) return false;
      return scope !== document && !scope.contains(img);
    });
    for (const job of [...activeThumbJobs]) {
      if (scope === document || scope.contains(job.img)) {
        job.cancelled = true;
        activeThumbJobs.delete(job);
        try {
          job.img.removeAttribute('src');
          job.img.removeAttribute('data-thumb-loading');
        } catch {}
      }
    }
    pumpThumbs();
  }

  function enqueueThumbs(container) {
    const imgs = [...container.querySelectorAll('img[data-thumb-src]')];
    for (const img of imgs) thumbQueue.push(img);
    pumpThumbs();
  }

  function switchTab(tela) {
    // Cancel pending thumbnails on tab switch so the new tab loads instantly!
    cancelThumbQueue(document);
    state.tela = tela;
    document.querySelectorAll('#topNav .nav').forEach((b) => b.classList.toggle('ativo', b.dataset.tela === tela));
    $('telaUnidade').classList.toggle('oculto', tela !== 'unidade');
    $('telaArquivos').classList.toggle('oculto', tela !== 'arquivos');
    $('telaSync').classList.toggle('oculto', tela !== 'sync');
    $('telaOpcoes').classList.toggle('oculto', tela !== 'opcoes');
    $('telaRegistro').classList.toggle('oculto', tela !== 'registro');
    if (tela === 'arquivos') loadFiles();
    if (tela !== 'arquivos') {
      if (state.fileView === 'vault') {
        api('/api/vault-folder/lock', { method: 'POST' }).catch(() => {});
        state.fileView = 'drive';
        state.currentPath = '/';
      }
    }
    if (tela === 'unidade') loadHomePhotos();
  }

  function renderState(app) {
    state.app = app;
    const loggedIn = app.status === 'connected';
    const loggingIn = !loggedIn && ['disconnected', 'reconnecting', 'waiting_qr', 'waiting_code', 'waiting_2fa'].includes(app.status);

    // Top user indicator
    $('usuario').innerHTML = loggedIn
      ? `<b>● Connected</b><br>${esc(app.user?.name || app.user?.phone || '')}`
      : app.status === 'reconnecting'
        ? 'Reconnecting...'
        : 'Not signed in';

    // Show login screen vs active tab
    $('telaLogin').classList.toggle('oculto', !loggingIn);
    $('topNav').classList.toggle('oculto', loggingIn);
    if (loggingIn) {
      $('telaUnidade').classList.add('oculto');
      $('telaArquivos').classList.add('oculto');
      $('telaOpcoes').classList.add('oculto');
      $('telaRegistro').classList.add('oculto');
      $('passoChave').classList.toggle('oculto', !!app.hasApiKey);
      $('passoReconectando').classList.toggle('oculto', app.status !== 'reconnecting');
      const showMethods = !!app.hasApiKey && app.status !== 'reconnecting';
      $('abasLogin').classList.toggle('oculto', !showMethods);
      $('passoSenha').classList.toggle('oculto', app.status !== 'waiting_2fa');
      if (!showMethods) {
        $('passoQr').classList.add('oculto');
        $('passoTel').classList.add('oculto');
        $('passoCod').classList.add('oculto');
      }
      state.wasLoggedIn = false;
      return;
    } else if (state.wasLoggedIn !== true) {
      // ONLY switch/reload tab when transitioning from logged-out -> logged-in!
      // Previously calling switchTab() on every SSE tick caused an infinite fetch loop & UI freeze.
      state.wasLoggedIn = true;
      switchTab(state.tela);
    }

    // Drive Hero Card
    const d = app.drive || {};
    $('disco').classList.toggle('montado', !!d.mounted);
    $('discoTitulo').textContent = d.mounted ? `TeleStore (${d.letter}:)` : 'TeleStore';
    $('discoSub').textContent = d.mounted ? `Mounted at ${d.letter}:\\ — ready in File Explorer` : 'Unmounted';
    if (d.letter) $('letra').value = d.letter;
    $('btMontar').classList.toggle('oculto', !!d.mounted);
    $('btAbrir').classList.toggle('oculto', !d.mounted);
    $('btDesmontar').classList.toggle('oculto', !d.mounted);
    $('avisoWinfsp').classList.toggle('oculto', d.winfsp !== false);

    // Stats
    $('nArq').textContent = String(app.stats?.files || 0);
    $('nPastas').textContent = String(app.stats?.dirs || 0);
    $('nUso').textContent = fmtBytes(app.stats?.bytes || 0);
    $('nRam').textContent = `${app.memoryMB || '--'} MB`;
    const tc = app.stats?.trashCount || 0;
    $('trashBadge').textContent = tc > 0 ? `(${tc})` : '';

    // Overall folder/session upload summary counter
    const ss = app.sessionStats || { uploaded: 0, skipped: 0, bytes: 0 };
    const sumEl = $('sessionSummary');
    if (sumEl) {
      if (ss.uploaded > 0 || ss.skipped > 0) {
        sumEl.classList.remove('oculto');
        sumEl.textContent = `Session progress: ${ss.uploaded} file(s) uploaded (${fmtBytes(ss.bytes)})${ss.skipped > 0 ? ` · ${ss.skipped} duplicate(s) skipped` : ''}`;
      } else {
        sumEl.classList.add('oculto');
      }
    }

    // Anti-FloodWait quiet status line
    const fb = $('floodBanner');
    if (fb) {
      const f = app.flood;
      if (f && f.pauseSec > 0) {
        fb.textContent = `⏳ Telegram rate-limit pause (FloodWait): resuming in ${f.pauseSec}s (parts preserved).`;
        fb.classList.remove('oculto');
      } else if (f && f.premiumSec > 0) {
        fb.textContent = `⏳ Telegram non-Premium rate cap: waiting ${f.premiumSec}s.`;
        fb.classList.remove('oculto');
      } else if (f && f.recovering) {
        fb.textContent = `ⓘ FloodWait recovery active: ${f.recovering.workers} of ${f.recovering.max} upload workers (ramping up smoothly).`;
        fb.classList.remove('oculto');
      } else {
        fb.classList.add('oculto');
      }
    }

    // Resumable partial uploads banner
    const pr = $('partialResumeText');
    if (pr) {
      const partials = app.partialUploads || [];
      if (partials.length) {
        const desc = partials.slice(0, 2).map((x) => `${x.drivePath.split('/').pop()} (${x.doneParts}/${x.totalParts} parts saved)`).join(', ');
        pr.textContent = `♻ Resumable upload(s) ready: ${desc} — re-pick the same file to continue from where it stopped.`;
        pr.classList.remove('oculto');
      } else {
        pr.classList.add('oculto');
      }
    }

    // Overall Folder Upload Progress Bar (animated!)
    const batchCard = $('folderBatchCard');
    if (batchCard) {
      const b = app.pcQueue && app.pcQueue.batch;
      if (b && b.totalBytes > 0) {
        batchCard.classList.remove('oculto');
        const eta = b.etaSec ? ` · ETA ${b.etaSec}s` : '';
        $('batchTitle').textContent = `📦 ${b.name} (${b.doneFiles}/${b.totalFiles} files)`;
        $('batchStats').textContent = `${fmtBytes(b.doneBytes)} / ${fmtBytes(b.totalBytes)} (${b.pct}% · ${fmtBytes(b.speed)}/s${eta})`;
        $('batchBar').style.width = `${b.pct}%`;
      } else {
        batchCard.classList.add('oculto');
      }
    }

    // Strict Order checkbox sync
    if ($('chkStrictOrder') && app.pcQueue) {
      $('chkStrictOrder').checked = !!app.pcQueue.strictOrder;
    }

    // Transfers (diff-checked, with RED 1/3 -> GREEN 3/3 part badges + Pause/Resume + Cancel!)
    const list = app.transfers || [];
    const transferHash = JSON.stringify(list.map((t) => [t.id, t.partCurrent, t.partTotal, Math.round((t.done / Math.max(1, t.total)) * 100), t.done, !!t.paused]));
    if (transferHash !== state.lastTransferHash) {
      state.lastTransferHash = transferHash;
      if (!list.length) {
        $('atividade').innerHTML = '<p class="vazio">No transfers right now.</p>';
      } else {
        $('atividade').innerHTML = list.map((t) => {
          const pct = t.total > 0 ? Math.min(100, Math.round((t.done / t.total) * 100)) : 0;
          const sec = Math.max(0.2, (Date.now() - t.startedAt) / 1000);
          const bps = t.paused ? 0 : (t.speed > 0 ? t.speed : (t.done / sec));
          const speed = t.paused ? 'Paused' : `${fmtBytes(bps)}/s`;
          const eta = !t.paused && bps > 0 && t.total > t.done ? ` · ETA ${Math.ceil((t.total - t.done) / bps)}s` : '';
          const resumeBadge = t.resumedFrom > 0 ? `<span class="badge-part-done">resumed ${t.resumedFrom + 1}/${t.partsTotal}</span>` : '';
          const partBadge = t.partTotal > 1
            ? `<span class="${pct >= 100 ? 'badge-part-done' : 'badge-part-uploading'}">${t.partCurrent}/${t.partTotal}${pct >= 100 ? ' ✓' : ''}</span>`
            : '';
          const pauseBtn = t.pausable
            ? `<button class="sec sm" data-pause-id="${esc(t.id)}" data-paused="${t.paused ? '1' : '0'}">${t.paused ? 'Resume' : 'Pause'}</button>`
            : '';
          const cancelBtn = (t.cancellable || t.cancelable)
            ? `<button class="perigo sm" data-cancel-id="${esc(t.id)}">Cancel</button>`
            : '';
          return `
            <div class="item item-4">
              <span class="tipo">${t.paused ? 'Paused' : (t.type === 'upload' ? 'Uploading' : 'Reading')}</span>
              <span class="nome">${esc(t.name)}${partBadge}${resumeBadge}</span>
              <span class="file-dim">${fmtBytes(t.done)} / ${t.total ? fmtBytes(t.total) : '?'} (${speed}${eta})</span>
              <div class="acoes" style="gap:4px">${pauseBtn}${cancelBtn}</div>
              <div class="barra"><i style="width:${pct}%"></i></div>
            </div>`;
        }).join('');
        $('atividade').querySelectorAll('[data-pause-id]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const isPaused = btn.dataset.paused === '1';
            try {
              await api(isPaused ? '/api/transfer/resume' : '/api/transfer/pause', {
                method: 'POST',
                body: { id: btn.dataset.pauseId },
              });
              toast(isPaused ? 'Upload resumed.' : 'Upload paused (parts kept safe).');
            } catch (e) { toast(e.message, true); }
          });
        });
        $('atividade').querySelectorAll('[data-cancel-id]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await api('/api/transfer/cancel', { method: 'POST', body: { id: btn.dataset.cancelId } });
              toast('Transfer cancelled.');
            } catch (e) { toast(e.message, true); }
          });
        });
      }
    }

    // Options
    if (document.activeElement !== $('optPartSize')) $('optPartSize').value = app.settings?.partSizeMB || 1900;
    const limMB = app.settings?.cacheLimitMB ?? 1024;
    if (document.activeElement !== $('optCacheLimit')) $('optCacheLimit').value = limMB;
    if (document.activeElement !== $('optCachePreset')) {
      const presets = ['0', '512', '1024', '3072', '5120'];
      $('optCachePreset').value = presets.includes(String(limMB)) ? String(limMB) : 'custom';
    }
    $('optAutoStart').checked = !!app.settings?.autoStart;
    $('optPremium').checked = !!app.settings?.premiumAccount;
    $('optCifrar').checked = !!app.settings?.encryptUploads;
    const cacheText = limMB > 0
      ? `Cache used: ${fmtBytes(app.cache?.bytes || 0)} / ${limMB} MB (${app.cache?.files || 0} items)`
      : 'Pure online streaming mode (0 MB disk cache)';
    $('infoCache').textContent = cacheText;
    $('driveCacheText').textContent = cacheText;
    $('nomeCanal').textContent = app.channel?.title || 'TeleStore Cloud';

    const v = app.vault || {};
    $('cifraStatus').textContent = v.needsUnlock
      ? 'Status: Vault locked — enter passphrase to unlock.'
      : v.enabled
        ? 'Status: Active — new uploads are encrypted with AES-256-GCM.'
        : v.unlocked
          ? 'Status: Vault unlocked (encryption off for new uploads).'
          : 'Status: Off (default — files remain directly viewable on Telegram).';
    $('btCifraLock').classList.toggle('oculto', !v.unlocked);
    $('btCifraAction').textContent = v.needsUnlock ? 'Unlock vault' : v.exists ? 'Verify / Unlock' : 'Enable encryption';

    // Log (only update DOM when log content changes)
    if (Array.isArray(app.logs)) {
      const logTxt = app.logs.join('\n');
      if (logTxt !== state.lastLogHash) {
        state.lastLogHash = logTxt;
        $('logBox').textContent = logTxt;
      }
    }
  }

  // ---------- Lightweight File Browser (My Drive / Recent / Starred / Recycle Bin) ----------
  const IMG_RE = /\.(jpe?g|png|gif|webp|bmp|svg|avif)$/i;

  const fmtDateShort = (ms) => {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }); }
    catch { return '—'; }
  };

  function sortFileItems(items) {
    const mode = state.sortBy || 'name-asc';
    const extOf = (n) => (n && n.includes('.') ? n.slice(n.lastIndexOf('.') + 1).toLowerCase() : '');
    return [...items].sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      if (mode === 'name-desc') return (b.name || '').localeCompare(a.name || '');
      if (mode === 'date-desc') return (b.mtime || 0) - (a.mtime || 0);
      if (mode === 'date-asc') return (a.mtime || 0) - (b.mtime || 0);
      if (mode === 'size-desc') return (b.size || 0) - (a.size || 0);
      if (mode === 'size-asc') return (a.size || 0) - (b.size || 0);
      if (mode === 'type-asc') return extOf(a.name).localeCompare(extOf(b.name)) || (a.name || '').localeCompare(b.name || '');
      return (a.name || '').localeCompare(b.name || '');
    });
  }

  const PHOTO_STUB_SVG = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="opacity:.75"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';

  async function loadHomePhotos({ loadThumbs = false } = {}) {
    const strip = $('homePhotosStrip');
    if (!strip || !state.app || state.app.status !== 'connected') return;
    if (state.tela !== 'unidade') return;
    try {
      const data = await api('/api/photos?offset=0&limit=8');
      if (state.tela !== 'unidade') return;
      const items = data.items || [];
      if (!items.length) {
        strip.innerHTML = '<p class="vazio">No photos yet.</p>';
        return;
      }
      state.photoList = items.map((i) => i.path);
      // Zero auto-downloads on app startup! Only fetch tiny embedded thumbs when user clicks "Load previews".
      strip.innerHTML = items.map((it) => `
        <div class="photo-tile${loadThumbs ? '' : ' photo-tile-stub'}" data-photo="${esc(it.path)}" title="${esc(it.name)} (${fmtBytes(it.size || 0)})">
          ${loadThumbs
            ? `<img decoding="async" data-thumb-src="/api/file?path=${encodeURIComponent(it.path)}&thumb=1&onlyEmbedded=1" alt="${esc(it.name)}" />`
            : `<span class="photo-stub-icon">${PHOTO_STUB_SVG}</span><span class="photo-stub-name">${esc(it.name)}</span><span class="photo-stub-size">${fmtBytes(it.size || 0)}</span>`}
        </div>`).join('');
      strip.querySelectorAll('.photo-tile').forEach((tile) => {
        tile.addEventListener('click', () => openPreview(tile.dataset.photo));
        if (loadThumbs) {
          const img = tile.querySelector('img');
          const match = items.find((x) => x.path === tile.dataset.photo);
          if (img && match) {
            img.addEventListener('error', () => {
              tile.classList.add('photo-tile-stub');
              tile.innerHTML = `<span class="photo-stub-icon">${PHOTO_STUB_SVG}</span><span class="photo-stub-name">${esc(match.name)}</span><span class="photo-stub-size">${fmtBytes(match.size || 0)}</span>`;
            }, { once: true });
          }
        }
      });
      if (loadThumbs) enqueueThumbs(strip);
    } catch {
      strip.innerHTML = '<p class="vazio">Photos will appear once connected.</p>';
    }
  }

  const PHOTOS_PAGE_SIZE = 36;
  const LIST_PAGE_SIZE = 150;
  state.filesReqId = 0;
  state.photosOffset = 0;
  state.photosTotal = 0;
  state.photosHasMore = false;
  state.listRenderLimit = LIST_PAGE_SIZE;

  function renderFileList() {
    // Abort any still-downloading thumbnails before re-rendering
    cancelThumbQueue($('fileList'));
    $('btEmptyTrash').classList.toggle('oculto', state.fileView !== 'trash');
    if ($('btClearRecent')) $('btClearRecent').classList.toggle('oculto', state.fileView !== 'recent');
    if ($('btLockVault')) $('btLockVault').classList.toggle('oculto', state.fileView !== 'vault');
    if ($('sortSelect')) $('sortSelect').value = state.sortBy;
    document.querySelectorAll('#viewSwitcher [data-vmode]').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.vmode === state.viewMode);
    });
    renderBreadcrumbs();

    const isPhotosView = state.fileView === 'photos' && !state.search.trim();
    const allSortedItems = sortFileItems(state.currentItems || []);
    const items = isPhotosView ? allSortedItems : allSortedItems.slice(0, state.listRenderLimit || LIST_PAGE_SIZE);
    const hasMoreLocal = !isPhotosView && allSortedItems.length > items.length;
    const fCount = allSortedItems.filter((i) => i.type === 'file').length;
    const dCount = allSortedItems.filter((i) => i.type === 'dir').length;
    if ($('folderCountBadge')) {
      $('folderCountBadge').textContent = isPhotosView
        ? `Showing ${allSortedItems.length} of ${state.photosTotal || allSortedItems.length} photo${(state.photosTotal || allSortedItems.length) === 1 ? '' : 's'}`
        : `${fCount} file${fCount === 1 ? '' : 's'}${dCount ? ` · ${dCount} folder${dCount === 1 ? '' : 's'}` : ''}`;
    }
    state.photoList = allSortedItems.filter((i) => i.type === 'file' && IMG_RE.test(i.name || '')).map((i) => i.path);
    if (!items.length) {
      const emptyMsg = state.fileView === 'trash'
        ? 'Recycle Bin is empty.'
        : state.fileView === 'starred'
          ? 'No starred items yet.'
          : state.fileView === 'recent'
            ? 'No recently accessed files yet.'
            : isPhotosView
              ? 'No photos found in your Drive yet.'
              : 'Empty folder. Use "Upload from PC" or copy files directly into your mounted drive.';
      $('fileList').innerHTML = `<p class="vazio">${emptyMsg}</p>`;
      return;
    }

    const iconFor = (item) => {
      if (item.type === 'dir') return '📁';
      const n = String(item.name || '').toLowerCase();
      if (IMG_RE.test(n)) return '🖼';
      if (/\.(mp4|mkv|mov|avi|webm|wmv|flv|ts)$/.test(n)) return '🎬';
      if (/\.(mp3|m4a|flac|wav|ogg|opus)$/.test(n)) return '🎵';
      if (/\.(zip|7z|rar|tar|gz)$/.test(n)) return '🗜';
      if (/\.pdf$/.test(n)) return '📕';
      return '📄';
    };

    const extOfName = (item) => {
      if (item.type === 'dir') return 'Folder';
      const dotIdx = item.name ? item.name.lastIndexOf('.') : -1;
      return dotIdx > 0 ? item.name.slice(dotIdx + 1).toUpperCase().slice(0, 8) : 'FILE';
    };

    let html = '';
    if (state.viewMode === 'grid') {
      html = `<div class="file-grid">${items.map((item) => {
        const isDir = item.type === 'dir';
        const isImg = !isDir && IMG_RE.test(item.name || '');
        const thumb = isImg
          ? `<img decoding="async" data-thumb-src="/api/file?path=${encodeURIComponent(item.path)}&thumb=1" alt="${esc(item.name)}" />`
          : `<span>${iconFor(item)}</span>`;
        return `
          <div class="grid-card file-row-hit" data-path="${esc(item.path)}" data-type="${item.type}">
            <div class="grid-thumb">${thumb}</div>
            <div class="grid-title" title="${esc(item.name)}">${esc(item.name)}</div>
            <div class="grid-meta"><span>${fmtBytes(item.size || 0)}</span><span>${esc(extOfName(item))}</span></div>
          </div>`;
      }).join('')}</div>`;
    } else if (state.viewMode === 'details') {
      const header = `<div class="details-header"><span>Name</span><span>Date Modified</span><span>Type</span><span>Size</span><span>Actions</span></div>`;
      html = header + items.map((item) => {
        const isDir = item.type === 'dir';
        const acts = state.fileView === 'trash'
          ? '<button class="sec sm" data-act="restore">Restore</button><button class="perigo sm" data-act="delperm">Delete</button>'
          : `<button class="sec sm" data-act="star" title="Star">${item.starred ? '★' : '☆'}</button>` +
            (isDir
              ? '<button class="sec sm" data-act="dlfolder">Zip</button>'
              : '<button class="sec sm" data-act="view">View</button><button class="sec sm" data-act="dl">DL</button>') +
            '<button class="perigo sm" data-act="trash">Del</button>';
        return `
          <div class="file-row details-row file-row-hit" data-path="${esc(item.path)}" data-type="${item.type}">
            <div class="file-name">${iconFor(item)} ${esc(item.name)}</div>
            <div class="file-dim">${fmtDateShort(item.mtime)}</div>
            <div class="file-dim">${esc(extOfName(item))}</div>
            <div class="file-dim">${fmtBytes(item.size || 0)}</div>
            <div class="file-acts">${acts}</div>
          </div>`;
      }).join('');
    } else {
      html = items.map((item) => {
        const isDir = item.type === 'dir';
        const parts = !isDir && item.parts && item.parts.length > 1
          ? `<span class="badge-part-done">${item.parts.length}/${item.parts.length} ✓</span>`
          : '';
        const enc = item.encrypted ? '<span class="badge-enc">ENC</span>' : '';
        const dotIdx = !isDir && item.name ? item.name.lastIndexOf('.') : -1;
        const extBadge = dotIdx > 0 ? `<span class="badge-parts">${esc(item.name.slice(dotIdx + 1).toUpperCase().slice(0, 8))}</span>` : '';
        const acts = state.fileView === 'trash'
          ? '<button class="sec sm" data-act="restore">Restore</button><button class="perigo sm" data-act="delperm">Delete forever</button>'
          : `<button class="sec sm" data-act="star" title="Star">${item.starred ? '★' : '☆'}</button>` +
            (isDir
              ? '<button class="sec sm" data-act="dlfolder">Download</button>'
              : '<button class="sec sm" data-act="view">View</button><button class="sec sm" data-act="dl">Download</button>') +
            '<button class="perigo sm" data-act="trash">Delete</button>';
        return `
          <div class="file-row file-row-hit" data-path="${esc(item.path)}" data-type="${item.type}">
            <div class="file-name">${iconFor(item)} ${esc(item.name)} ${extBadge} ${enc}</div>
            <div class="file-dim">${fmtBytes(item.size || 0)}</div>
            <div class="file-dim file-parts-col">${parts}</div>
            <div class="file-acts">${acts}</div>
          </div>`;
      }).join('');
    }

    if (isPhotosView && state.photosHasMore) {
      const rem = Math.max(0, state.photosTotal - items.length);
      html += `<div style="text-align:center;padding:14px"><button class="prim sm" id="btLoadMorePhotos">Load ${Math.min(PHOTOS_PAGE_SIZE, rem)} more photos (${rem} remaining)</button></div>`;
    } else if (hasMoreLocal) {
      const rem = allSortedItems.length - items.length;
      html += `<div style="text-align:center;padding:14px"><button class="sec sm" id="btShowMoreItems">Show ${Math.min(LIST_PAGE_SIZE, rem)} more items (${rem} remaining)</button></div>`;
    }

    $('fileList').innerHTML = html;
    if ($('btLoadMorePhotos')) {
      $('btLoadMorePhotos').addEventListener('click', (ev) => {
        ev.currentTarget.disabled = true;
        ev.currentTarget.textContent = 'Loading more photos…';
        loadFiles({ appendPhotos: true });
      });
    }
    if ($('btShowMoreItems')) {
      $('btShowMoreItems').addEventListener('click', () => {
        state.listRenderLimit = (state.listRenderLimit || LIST_PAGE_SIZE) + LIST_PAGE_SIZE;
        renderFileList();
      });
    }
    bindFileRowEvents();
    if (state.viewMode === 'grid') enqueueThumbs($('fileList'));
  }

  async function loadFiles({ appendPhotos = false } = {}) {
    const myReq = ++state.filesReqId;
    if (!appendPhotos) {
      cancelThumbQueue($('fileList'));
      state.listRenderLimit = LIST_PAGE_SIZE;
    }
    try {
      const q = state.search.trim();
      const isPhotosView = state.fileView === 'photos' && !q;
      let data;
      if (state.fileView === 'trash') {
        data = await api('/api/trash');
      } else if (q) {
        data = await api(`/api/search?q=${encodeURIComponent(q)}`);
      } else if (state.fileView === 'recent') {
        data = await api('/api/recent');
      } else if (state.fileView === 'starred') {
        data = await api('/api/search?starred=1');
      } else if (isPhotosView) {
        const nextOff = appendPhotos ? state.photosOffset : 0;
        data = await api(`/api/photos?offset=${nextOff}&limit=${PHOTOS_PAGE_SIZE}`);
      } else if (state.fileView === 'vault') {
        const vPath = state.currentPath.startsWith('/Private Vault') ? state.currentPath : '/Private Vault';
        state.currentPath = vPath;
        state.currentItems = [];
        state.photosHasMore = false;
        $('fileList').innerHTML = '<p class="vazio">Locked — enter password to continue…</p>';
        if ($('folderCountBadge')) $('folderCountBadge').textContent = '0 files · 0 B';
        try {
          data = await api(`/api/list?path=${encodeURIComponent(vPath)}`);
        } catch (err) {
          if (/locked|password/i.test(String(err.message || ''))) {
            const st = await api('/api/vault-folder/status');
            const pw = prompt(st.exists ? 'Enter Protected Folder password:' : 'Create a Protected Folder password (min 4 chars):');
            if (!pw) {
              state.fileView = 'drive';
              state.currentPath = '/';
              document.querySelectorAll('#fileSubtabs .side-item').forEach((t) => t.classList.toggle('ativo', t.dataset.view === 'drive'));
              return loadFiles();
            }
            await api(st.exists ? '/api/vault-folder/unlock' : '/api/vault-folder/setup', { method: 'POST', body: { password: pw } });
            data = await api(`/api/list?path=${encodeURIComponent(vPath)}`);
          } else {
            throw err;
          }
        }
      } else {
        data = await api(`/api/list?path=${encodeURIComponent(state.currentPath)}`);
      }
      if (myReq !== state.filesReqId) return; // Discard stale response!
      const rawItems = (data.items || []).map((i) => (isPhotosView ? { ...i, type: 'file' } : i));
      if (isPhotosView) {
        state.currentItems = appendPhotos ? state.currentItems.concat(rawItems) : rawItems;
        state.photosTotal = Number(data.total) || state.currentItems.length;
        state.photosOffset = state.currentItems.length;
        state.photosHasMore = !!data.hasMore;
      } else {
        state.currentItems = rawItems;
        state.photosHasMore = false;
      }
      renderFileList();
    } catch (e) {
      if (myReq !== state.filesReqId) return;
      $('fileList').innerHTML = `<p class="vazio">${esc(e.message)}</p>`;
    }
  }

  function bindFileRowEvents() {
      $('fileList').querySelectorAll('.file-row-hit').forEach((row) => {
        const p = row.dataset.path;
        const type = row.dataset.type;
        row.addEventListener('contextmenu', (ev) => {
          ev.preventDefault();
          if (state.fileView === 'trash') return;
          openCtxMenu(ev.clientX, ev.clientY, p, type);
        });
        row.addEventListener('click', async (e) => {
          const btn = e.target.closest('[data-act]');
          if (btn) {
            e.stopPropagation();
            const act = btn.dataset.act;
            try {
              if (act === 'view') {
                openPreview(p);
              } else if (act === 'dl') {
                const a = document.createElement('a');
                a.href = `/api/file?path=${encodeURIComponent(p)}&download=1`;
                a.download = '';
                document.body.appendChild(a);
                a.click();
                a.remove();
              } else if (act === 'dlfolder') {
                toast('Preparing folder .zip download...');
                const a = document.createElement('a');
                a.href = `/api/download-folder?path=${encodeURIComponent(p)}`;
                a.download = '';
                document.body.appendChild(a);
                a.click();
                a.remove();
              } else if (act === 'star') {
                const res = await api('/api/star', { method: 'POST', body: { path: p } });
                if (state.fileView === 'photos' && !state.search.trim()) {
                  const target = state.currentItems.find((it) => it.path === p);
                  if (target) target.starred = !!(res.node && res.node.starred);
                  renderFileList();
                } else {
                  loadFiles();
                }
              } else if (act === 'trash') {
                await api('/api/delete', { method: 'POST', body: { path: p, permanent: false } });
                toast('Moved to Recycle Bin.');
                loadFiles();
              } else if (act === 'restore') {
                await api('/api/trash/restore', { method: 'POST', body: { path: p } });
                toast('Restored to My Drive.');
                loadFiles();
              } else if (act === 'delperm') {
                if (!confirm(`Permanently delete "${p}" from Telegram Cloud? This cannot be undone.`)) return;
                await api('/api/delete', { method: 'POST', body: { path: p, permanent: true } });
                toast('Permanently deleted.');
                loadFiles();
              }
            } catch (err) { toast(err.message, true); }
            return;
          }
          if (state.fileView === 'trash') return;
          if (type === 'dir') {
            state.fileView = 'drive';
            document.querySelectorAll('#fileSubtabs .side-item').forEach((t) => t.classList.toggle('ativo', t.dataset.view === 'drive'));
            state.currentPath = p;
            state.search = '';
            $('searchInput').value = '';
            loadFiles();
          } else {
            openPreview(p);
          }
        });
      });
  }

  function renderBreadcrumbs() {
    if (state.search.trim()) {
      $('breadcrumbs').innerHTML = `<span class="crumb ativo">Search: "${esc(state.search.trim())}"</span>`;
      return;
    }
    if (state.fileView !== 'drive') {
      const labels = { recent: 'Recent', starred: 'Starred', photos: 'Photos', trash: 'Recycle Bin', vault: 'Protected Folder' };
      $('breadcrumbs').innerHTML = `<span class="crumb ativo">${labels[state.fileView] || state.fileView}</span>`;
      return;
    }
    const segs = state.currentPath.split('/').filter(Boolean);
    let html = `<button class="crumb ${!segs.length ? 'ativo' : ''}" data-p="/">My Drive</button>`;
    let acc = '';
    segs.forEach((s, i) => {
      acc += '/' + s;
      html += `<span class="file-dim">/</span><button class="crumb ${i === segs.length - 1 ? 'ativo' : ''}" data-p="${esc(acc)}">${esc(s)}</button>`;
    });
    $('breadcrumbs').innerHTML = html;
    $('breadcrumbs').querySelectorAll('button.crumb').forEach((b) => {
      b.addEventListener('click', () => { state.currentPath = b.dataset.p; loadFiles(); });
    });
  }

  // ---------- Google Photos-style Viewer + Remote Cast (plays ONLY on cast device!) ----------
  function preloadPhoto(idx) {
    if (idx < 0 || idx >= state.photoList.length) return;
    const img = new Image();
    img.src = `/api/file?path=${encodeURIComponent(state.photoList[idx])}`;
  }

  function showPhotoDelta(delta) {
    if (state.photoIndex < 0 || state.photoList.length < 2) return;
    const next = (state.photoIndex + delta + state.photoList.length) % state.photoList.length;
    openPreview(state.photoList[next]);
  }

  async function openPreview(filePath) {
    const url = `/api/file?path=${encodeURIComponent(filePath)}`;
    const name = filePath.split('/').pop() || filePath;
    const ext = (name.includes('.') ? name.slice(name.lastIndexOf('.')) : '').toLowerCase();
    $('previewTitle').textContent = name;
    $('previewDownload').href = `${url}&download=1`;
    const body = $('previewBody');
    const castBtn = $('btCastVideo');
    castBtn.classList.add('oculto');
    if ($('btOpenVlc')) $('btOpenVlc').classList.add('oculto');
    if ($('btExtractPc')) $('btExtractPc').classList.add('oculto');
    if ($('btExtractCloud')) $('btExtractCloud').classList.add('oculto');
    state.activeVideoEl = null;

    if (IMG_RE.test(ext)) {
      state.photoIndex = state.photoList.indexOf(filePath);
      const showNav = state.photoList.length > 1 && state.photoIndex >= 0;
      body.innerHTML =
        `<div class="preview-stage">` +
        (showNav ? `<button class="nav-arrow prev" id="btPhotoPrev" title="Previous (←)">‹</button>` : '') +
        `<img src="${url}" alt="${esc(name)}" />` +
        (showNav ? `<button class="nav-arrow next" id="btPhotoNext" title="Next (→)">›</button>` : '') +
        `</div>`;
      if (showNav) {
        $('btPhotoPrev').addEventListener('click', () => showPhotoDelta(-1));
        $('btPhotoNext').addEventListener('click', () => showPhotoDelta(1));
        preloadPhoto((state.photoIndex + 1) % state.photoList.length);
        preloadPhoto((state.photoIndex - 1 + state.photoList.length) % state.photoList.length);
      }
    } else if (/^\.(mp4|webm|mov|mkv|avi|wmv|flv|ts)$/.test(ext)) {
      state.photoIndex = -1;
      state.activePreviewPath = filePath;
      body.innerHTML = `<div class="preview-stage"><video id="previewVideo" src="${url}" controls autoplay preload="auto"></video><div id="castBanner" class="cast-banner oculto"><b>Casting / Sharing to external screen</b><br><span class="dica">Local playback is paused so it plays only on your TV / cast device.</span></div></div>`;
      const vid = $('previewVideo');
      state.activeVideoEl = vid;
      castBtn.classList.remove('oculto');
      if ($('btOpenVlc')) $('btOpenVlc').classList.toggle('oculto', !(state.app && state.app.vlcAvailable));
    } else if (/^\.(mp3|m4a|flac|wav|ogg|opus)$/.test(ext)) {
      state.photoIndex = -1;
      state.activePreviewPath = filePath;
      body.innerHTML = `<audio src="${url}" controls autoplay></audio>`;
      if ($('btOpenVlc')) $('btOpenVlc').classList.toggle('oculto', !(state.app && state.app.vlcAvailable));
    } else if (ext === '.pdf') {
      state.photoIndex = -1;
      body.innerHTML = `<iframe src="${url}"></iframe>`;
    } else if (/^\.(txt|md|csv|json|js|ts|py|log|xml|html|css)$/.test(ext)) {
      state.photoIndex = -1;
      body.innerHTML = '<pre>Streaming...</pre>';
      try {
        const res = await fetch(url, { credentials: 'same-origin' });
        body.innerHTML = `<pre>${esc(await res.text())}</pre>`;
      } catch (e) { body.innerHTML = `<p class="vazio">${esc(e.message)}</p>`; }
    } else {
      state.photoIndex = -1;
      state.activePreviewPath = filePath;
      const isArchive = /\.(zip|7z|tar|gz|tgz)$/i.test(ext);
      if ($('btExtractPc')) $('btExtractPc').classList.toggle('oculto', !isArchive);
      if ($('btExtractCloud')) $('btExtractCloud').classList.toggle('oculto', !isArchive);
      body.innerHTML = `<div style="text-align:center"><p class="vazio">${isArchive ? 'Archive ready — use <b>Extract to PC</b> or <b>Extract to Cloud</b> above for fast sequential unpacking.' : 'No inline preview for this file type.'}</p><br><a class="prim sm" href="${url}&download=1">Download</a></div>`;
    }
    $('previewModal').classList.remove('oculto');
  }

  function closePreview() {
    $('previewModal').classList.add('oculto');
    $('previewBody').innerHTML = '';
    state.activeVideoEl = null;
    state.photoIndex = -1;
  }

  // ---------- Event Wiring ----------
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    $('btTheme').textContent = t === 'light' ? 'Dark' : 'Light';
    localStorage.setItem('ts_theme', t);
  }
  applyTheme(localStorage.getItem('ts_theme') || 'dark');
  $('btTheme').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  });

  $('btCastVideo').addEventListener('click', async () => {
    const filePath = state.activePreviewPath;
    if (!filePath) return;
    try {
      const r = await api('/api/share/create', { method: 'POST', body: { path: filePath, ttlMinutes: 120 } });
      state.activeShareToken = r.data.token;
      $('shareUrlInput').value = r.data.watchUrl;
      $('shareQr').src = r.data.qrDataUrl;
      $('shareModal').classList.remove('oculto');
      // Pause & hide local video so playback happens ONLY on the TV / cast device!
      const vid = state.activeVideoEl;
      if (vid) {
        vid.pause();
        vid.muted = true;
        vid.classList.add('oculto');
        $('castBanner')?.classList.remove('oculto');
      }
      toast('Share / TV cast link ready (same Wi-Fi, expires in 2 hours).');
    } catch (e) {
      toast(e.message, true);
    }
  });

  $('btCloseShare').addEventListener('click', () => $('shareModal').classList.add('oculto'));
  $('btCopyShare').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('shareUrlInput').value);
      toast('Link copied!');
    } catch {
      $('shareUrlInput').select();
      document.execCommand('copy');
      toast('Link copied!');
    }
  });
  $('btStopShare').addEventListener('click', async () => {
    try {
      await api('/api/share/stop', { method: 'POST', body: { token: state.activeShareToken } });
      state.activeShareToken = '';
      $('shareModal').classList.add('oculto');
      toast('Share link stopped.');
    } catch (e) { toast(e.message, true); }
  });

  // Global top search bar (searches across ALL folders from anywhere!)
  let globalSearchT;
  $('globalSearch').addEventListener('input', (e) => {
    state.search = e.target.value;
    $('searchInput').value = e.target.value;
    if (state.tela !== 'arquivos' && state.search.trim()) switchTab('arquivos');
    clearTimeout(globalSearchT);
    globalSearchT = setTimeout(loadFiles, 140);
  });

  // Top-bar Sign Out button
  $('btTopLogout').addEventListener('click', async () => {
    if (!confirm('Sign out of Telegram? Your files remain safely stored in Telegram Cloud.')) return;
    await api('/api/auth/logout', { method: 'POST' });
    state.wasLoggedIn = false;
  });

  // Sync or Zero-Storage Direct Stream Existing Telegram Chats
  function renderChatList() {
    const q = ($('chatSearchInput') ? $('chatSearchInput').value : '').trim().toLowerCase();
    const filtered = state.loadedChats
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => !q || String(c.title || '').toLowerCase().includes(q) || String(c.kind || '').toLowerCase().includes(q));
    if (!filtered.length) {
      $('chatList').innerHTML = '<p class="vazio">No matching chats.</p>';
      return;
    }
    $('chatList').innerHTML = filtered.map(({ c, idx }) => `
      <div class="file-row" style="grid-template-columns:28px 1fr 90px 128px;cursor:default">
        <input type="checkbox" class="chat-chk" data-idx="${idx}" style="width:16px;height:16px;cursor:pointer" />
        <span class="file-name">${esc(c.title)}</span>
        <span class="file-dim">${esc(c.kind)}</span>
        <button class="sec sm" data-stream-idx="${idx}" title="Watch videos & photos directly without adding 0 GB to your cloud drive">Stream (0 GB)</button>
      </div>
    `).join('');
    $('chatList').querySelectorAll('[data-stream-idx]').forEach((btn) => {
      btn.addEventListener('click', () => openChatStreamViewer(state.loadedChats[Number(btn.dataset.streamIdx)]));
    });
  }

  async function openChatStreamViewer(chat) {
    if (!chat) return;
    $('chatStreamCard').classList.remove('oculto');
    $('chatStreamTitle').textContent = `Direct Stream: ${chat.title} (0 GB added to Cloud)`;
    $('chatStreamList').innerHTML = '<p class="vazio">Loading media directly from Telegram…</p>';
    try {
      const r = await api('/api/chats/preview', { method: 'POST', body: { ref: chat.ref, limit: 80 } });
      const items = r.items || [];
      if (!items.length) {
        $('chatStreamList').innerHTML = '<p class="vazio">No videos, photos, audio, or documents found in this chat.</p>';
        return;
      }
      const chatParam = encodeURIComponent(JSON.stringify(chat.ref));
      $('chatStreamList').innerHTML = items.map((m) => {
        const icon = m.kind === 'video' ? '🎬' : m.kind === 'photo' ? '🖼' : m.kind === 'audio' ? '🎵' : '📄';
        const url = `/api/chats/stream?chat=${chatParam}&msgId=${m.msgId}&size=${m.size}&mime=${encodeURIComponent(m.mime)}&name=${encodeURIComponent(m.name)}${m.thumb ? `&thumb=${encodeURIComponent(m.thumb)}` : ''}`;
        return `
          <div class="file-row" style="grid-template-columns:1fr 85px 150px">
            <span class="file-name">${icon} ${esc(m.name)}</span>
            <span class="file-dim">${fmtBytes(m.size || 0)}</span>
            <div class="file-acts">
              <button class="prim sm" data-play-url="${esc(url)}" data-play-name="${esc(m.name)}" data-play-mime="${esc(m.mime)}">Stream</button>
              ${(m.kind === 'video' || m.kind === 'audio') ? `<button class="sec sm" data-vlc-url="${esc(url)}" data-vlc-name="${esc(m.name)}">VLC</button>` : ''}
            </div>
          </div>`;
      }).join('');
      $('chatStreamList').querySelectorAll('[data-play-url]').forEach((b) => {
        b.addEventListener('click', () => {
          const url = b.dataset.playUrl;
          const name = b.dataset.playName;
          const mime = b.dataset.playMime || '';
          const isVideo = mime.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi|m4v|ts)$/i.test(name);
          const isImage = mime.startsWith('image/') || /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(name);
          const isAudio = mime.startsWith('audio/') || /\.(mp3|m4a|flac|wav|ogg|opus)$/i.test(name);
          $('previewTitle').textContent = `${name} (Direct Stream · 0 GB stored)`;
          $('previewDownload').href = url;
          $('btCastVideo').classList.add('oculto');
          if ($('btOpenVlc')) $('btOpenVlc').classList.add('oculto');
          if ($('btExtractPc')) $('btExtractPc').classList.add('oculto');
          if ($('btExtractCloud')) $('btExtractCloud').classList.add('oculto');
          if (isImage) {
            $('previewBody').innerHTML = `<img src="${url}" alt="${esc(name)}" />`;
          } else if (isVideo) {
            $('previewBody').innerHTML = `<div class="preview-stage"><video id="chatStreamVideo" src="${url}" controls autoplay playsinline preload="metadata"></video></div><p class="dica oculto" id="chatStreamErr" style="color:#f59e0b;margin-top:8px">This video format/codec could not play natively in WebView2. Click VLC to play it seamlessly (0 GB stored).</p>`;
            const vEl = $('chatStreamVideo');
            if (vEl) vEl.addEventListener('error', () => $('chatStreamErr')?.classList.remove('oculto'));
          } else if (isAudio) {
            $('previewBody').innerHTML = `<audio src="${url}" controls autoplay></audio>`;
          } else {
            $('previewBody').innerHTML = `<div style="text-align:center"><p class="vazio">Stream ready — click Download to save locally.</p></div>`;
          }
          $('previewModal').classList.remove('oculto');
        });
      });
      $('chatStreamList').querySelectorAll('[data-vlc-url]').forEach((b) => {
        b.addEventListener('click', async () => {
          try {
            await api('/api/files/vlc', { method: 'POST', body: { streamUrl: b.dataset.vlcUrl, title: b.dataset.vlcName } });
            toast('Opened direct Telegram stream in VLC (0 GB stored)!');
          } catch (e) { toast(e.message, true); }
        });
      });
    } catch (e) {
      $('chatStreamList').innerHTML = `<p class="vazio">${esc(e.message)}</p>`;
    }
  }

  if ($('chatSearchInput')) $('chatSearchInput').addEventListener('input', renderChatList);
  if ($('btCloseChatStream')) $('btCloseChatStream').addEventListener('click', () => $('chatStreamCard').classList.add('oculto'));

  $('btLoadChats').addEventListener('click', async () => {
    try {
      $('chatList').innerHTML = '<p class="vazio">Loading chats from Telegram...</p>';
      const r = await api('/api/chats');
      state.loadedChats = r.chats || [];
      if (!state.loadedChats.length) {
        $('chatList').innerHTML = '<p class="vazio">No chats found.</p>';
        return;
      }
      renderChatList();
    } catch (e) {
      $('chatList').innerHTML = `<p class="vazio">${esc(e.message)}</p>`;
    }
  });

  $('btSyncChats').addEventListener('click', async () => {
    const selected = [...document.querySelectorAll('.chat-chk:checked')].map((cb) => state.loadedChats[Number(cb.dataset.idx)]).filter(Boolean);
    if (!selected.length) return toast('Select at least one chat to sync.', true);
    const destFolder = $('chatDestSelect') ? $('chatDestSelect').value : '/Telegram';
    let vaultPassword = '';
    if (destFolder === '/Private Vault') {
      const st = await api('/api/vault-folder/status');
      if (!st.exists) {
        const newPw = prompt('Private Vault has no password yet. Create one (min 4 chars):');
        if (!newPw) return;
        await api('/api/vault-folder/setup', { method: 'POST', body: { password: newPw } });
        vaultPassword = newPw;
      } else if (!st.unlocked) {
        vaultPassword = prompt('Enter Private Vault password to sync into /Private Vault:') || '';
        if (!vaultPassword) return;
      }
    }
    try {
      toast(`Syncing ${selected.length} chat(s) into ${destFolder}...`);
      const r = await api('/api/chats/sync', { method: 'POST', body: { chats: selected, destFolder, vaultPassword } });
      toast(`Synced! ${r.added || 0} new file(s) added under ${r.destFolder || destFolder}`);
    } catch (e) {
      toast(e.message, true);
    }
  });

  $('btClosePreview').addEventListener('click', closePreview);
  $('previewModal').addEventListener('click', (e) => { if (e.target === $('previewModal')) closePreview(); });

  // v2.5.0: Resumable PC Upload (Zero Temp Copy), rclone RC Queue & VLC Streaming
  if ($('btPcFiles')) {
    $('btPcFiles').addEventListener('click', async () => {
      try {
        const r = await api('/api/upload/pc', { method: 'POST', body: { mode: 'files', destDir: state.cwd || '/' } });
        if (!r.cancelled && r.queued > 0) toast(`Queued ${r.queued} file(s) from PC (resumable 512 MB parts).`);
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btPcFolder')) {
    $('btPcFolder').addEventListener('click', async () => {
      try {
        const r = await api('/api/upload/pc', { method: 'POST', body: { mode: 'folder', destDir: state.cwd || '/' } });
        if (!r.cancelled && r.queued > 0) toast(`Queued ${r.queued} file(s) from folder (resumable).`);
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btBoostQueue')) {
    $('btBoostQueue').addEventListener('click', async () => {
      try {
        const r = await api('/api/drive/queue/boost', { method: 'POST' });
        toast(r.kicked > 0 ? `Flushed ${r.kicked} queued drive upload(s) immediately.` : 'No waiting drive uploads to flush.');
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btOpenVlc')) {
    $('btOpenVlc').addEventListener('click', async () => {
      if (!state.activePreviewPath) return;
      try {
        await api('/api/files/vlc', { method: 'POST', body: { path: state.activePreviewPath } });
        toast('Opened stream in VLC media player.');
      } catch (e) { toast(e.message, true); }
    });
  }
  // v2.6.0: Strict Order, Remote URL Upload, and In-App ZIP/7z Extraction
  if ($('chkStrictOrder')) {
    $('chkStrictOrder').addEventListener('change', async () => {
      try {
        await api('/api/queue/settings', { method: 'POST', body: { strictOrder: $('chkStrictOrder').checked } });
        toast($('chkStrictOrder').checked ? 'Strict upload order enabled (1-by-1 FIFO).' : 'Strict upload order disabled.');
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btUrlUpload')) {
    $('btUrlUpload').addEventListener('click', async () => {
      const url = prompt('Paste a direct http:// or https:// file URL to stream straight to Telegram:');
      if (!url || !url.trim()) return;
      try {
        const r = await api('/api/upload/url', { method: 'POST', body: { url: url.trim(), destDir: state.cwd || '/' } });
        toast(`Streaming "${r.name}" from URL straight to Telegram!`);
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btExtractPc')) {
    $('btExtractPc').addEventListener('click', async () => {
      if (!state.activePreviewPath) return;
      try {
        const r = await api('/api/files/extract', { method: 'POST', body: { path: state.activePreviewPath, mode: 'pc' } });
        if (!r.cancelled) toast('Downloading & extracting sequentially to your PC folder (see Transfers & Log).');
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btExtractCloud')) {
    $('btExtractCloud').addEventListener('click', async () => {
      if (!state.activePreviewPath) return;
      try {
        await api('/api/files/extract', { method: 'POST', body: { path: state.activePreviewPath, mode: 'cloud' } });
        toast('Extracting archive & queuing contents back to TeleStore Cloud (dedup + resumable).');
      } catch (e) { toast(e.message, true); }
    });
  }
  // Smooth 3s rclone RC queue polling only when mounted
  setInterval(async () => {
    const qEl = $('rcQueueText');
    const bEl = $('btBoostQueue');
    if (!qEl || !state.app || !state.app.drive || !state.app.drive.mounted) {
      if (qEl) qEl.classList.add('oculto');
      if (bEl) bEl.classList.add('oculto');
      return;
    }
    try {
      const q = await api('/api/drive/queue');
      if (q && q.total > 0) {
        qEl.textContent = `Drive Queue: ${q.uploading} uploading · ${q.pending} waiting (${fmtBytes(q.totalBytes)} total)`;
        qEl.classList.remove('oculto');
        if (bEl) bEl.classList.toggle('oculto', q.pending === 0);
      } else {
        qEl.classList.add('oculto');
        if (bEl) bEl.classList.add('oculto');
      }
    } catch {}
  }, 3000);
  document.addEventListener('keydown', (e) => {
    if ($('previewModal').classList.contains('oculto')) return;
    if (e.key === 'Escape') closePreview();
    if (e.key === 'ArrowRight') showPhotoDelta(1);
    if (e.key === 'ArrowLeft') showPhotoDelta(-1);
  });

  document.querySelectorAll('#fileSubtabs .side-item').forEach((tab) => {
    tab.addEventListener('click', () => {
      const prevView = state.fileView;
      const nextView = tab.dataset.view;
      if (prevView === 'vault' && nextView !== 'vault') {
        api('/api/vault-folder/lock', { method: 'POST' }).catch(() => {});
      }
      document.querySelectorAll('#fileSubtabs .side-item').forEach((t) => t.classList.remove('ativo'));
      tab.classList.add('ativo');
      state.fileView = nextView;
      state.photosOffset = 0;
      state.photosHasMore = false;
      if (nextView === 'vault') state.currentPath = '/Private Vault';
      else if (nextView === 'drive' && state.currentPath.startsWith('/Private Vault')) state.currentPath = '/';
      state.search = '';
      $('searchInput').value = '';
      if ($('globalSearch')) $('globalSearch').value = '';
      loadFiles();
    });
  });
  if ($('btClearRecent')) {
    $('btClearRecent').addEventListener('click', async () => {
      try {
        await api('/api/recent/clear', { method: 'POST' });
        toast('Recent history cleared.');
        loadFiles();
      } catch (e) { toast(e.message, true); }
    });
  }
  if ($('btLockVault')) {
    $('btLockVault').addEventListener('click', async () => {
      await api('/api/vault-folder/lock', { method: 'POST' }).catch(() => {});
      state.fileView = 'drive';
      state.currentPath = '/';
      document.querySelectorAll('#fileSubtabs .side-item').forEach((t) => t.classList.toggle('ativo', t.dataset.view === 'drive'));
      toast('Protected folder locked.');
      loadFiles();
    });
  }

  // v2.9.3: Hidden Protected Folder access — ALWAYS locks first so password is always required!
  const openHiddenVault = async () => {
    await api('/api/vault-folder/lock', { method: 'POST' }).catch(() => {});
    state.currentItems = [];
    state.fileView = 'vault';
    state.currentPath = '/Private Vault';
    document.querySelectorAll('#fileSubtabs .side-item').forEach((t) => t.classList.remove('ativo'));
    switchTab('arquivos');
  };
  if ($('btHiddenVaultOpen')) $('btHiddenVaultOpen').addEventListener('click', openHiddenVault);
  if ($('btHiddenVaultReset')) {
    $('btHiddenVaultReset').addEventListener('click', async () => {
      try {
        const st = await api('/api/vault-folder/status');
        if (!st.exists) {
          const pw = prompt('No password set yet. Create a Protected Folder password (min 4 chars):');
          if (!pw) return;
          await api('/api/vault-folder/setup', { method: 'POST', body: { password: pw } });
          return toast('Protected folder password created.');
        }
        const oldPw = prompt('Enter CURRENT password (or leave blank to force-reset the lock without deleting files):');
        const newPw = prompt('Enter NEW Protected Folder password (min 4 chars):');
        if (!newPw) return;
        const forceReset = !oldPw;
        if (forceReset && !confirm('Reset forgotten password lock? Your files remain safely intact.')) return;
        await api('/api/vault-folder/reset', { method: 'POST', body: { oldPassword: oldPw || '', newPassword: newPw, forceReset } });
        toast('Protected folder password updated!');
      } catch (e) { toast(e.message, true); }
    });
  }
  let vClickCount = 0;
  let vClickTimer = null;
  if ($('versaoApp')) {
    $('versaoApp').addEventListener('click', () => {
      vClickCount++;
      clearTimeout(vClickTimer);
      vClickTimer = setTimeout(() => { vClickCount = 0; }, 1800);
      if (vClickCount >= 5) {
        vClickCount = 0;
        openHiddenVault();
      }
    });
  }

  // v2.9.0: Zero-Bandwidth File Manager (Cut / Copy / Paste / Move / Rename — 0 B re-uploaded!)
  const ctxMenu = $('ctxMenu');
  let ctxTarget = null;
  const hideCtx = () => { if (ctxMenu) ctxMenu.classList.add('oculto'); };
  const updatePasteBtn = () => {
    const btn = $('btPasteHere');
    if (!btn) return;
    if (state.clipboard && state.clipboard.path) {
      const lbl = state.clipboard.mode === 'cut' ? 'Paste (Move)' : 'Paste (Copy)';
      btn.textContent = `${lbl}: ${state.clipboard.path.split('/').pop()}`;
      btn.classList.remove('oculto');
    } else {
      btn.classList.add('oculto');
    }
  };
  function openCtxMenu(x, y, itemPath, itemType) {
    if (!ctxMenu) return;
    ctxTarget = { path: itemPath, type: itemType };
    ctxMenu.style.left = Math.min(x, window.innerWidth - 190) + 'px';
    ctxMenu.style.top = Math.min(y, window.innerHeight - 210) + 'px';
    ctxMenu.classList.remove('oculto');
  }
  document.addEventListener('click', hideCtx);
  if (ctxMenu) {
    ctxMenu.addEventListener('click', async (e) => {
      e.stopPropagation();
      const btn = e.target.closest('[data-ctx]');
      if (!btn || !ctxTarget) return;
      const act = btn.dataset.ctx;
      const { path: srcPath } = ctxTarget;
      const srcName = srcPath.split('/').pop();
      hideCtx();
      try {
        if (act === 'cut') {
          state.clipboard = { mode: 'cut', path: srcPath };
          updatePasteBtn();
          toast(`Cut "${srcName}" — open destination folder and click Paste.`);
        } else if (act === 'copy') {
          state.clipboard = { mode: 'copy', path: srcPath };
          updatePasteBtn();
          toast(`Copied "${srcName}" — open destination folder and click Paste (0 B uploaded).`);
        } else if (act === 'moveto') {
          const dstDir = prompt(`Move "${srcName}" to which folder path?\n(Example: /Documents or /Private Vault)`, state.currentPath || '/');
          if (!dstDir) return;
          const cleanDir = dstDir.trim().replace(/\/+$/, '') || '';
          const dstPath = `${cleanDir}/${srcName}`.replace(/\/+/g, '/');
          await api('/api/move', { method: 'POST', body: { from: srcPath, to: dstPath } });
          toast(`Moved "${srcName}" → ${dstPath} (instant, 0 B uploaded!).`);
          loadFiles();
        } else if (act === 'rename') {
          const newName = prompt('New name:', srcName);
          if (!newName || !newName.trim() || newName.trim() === srcName) return;
          const parent = srcPath.slice(0, srcPath.lastIndexOf('/')) || '';
          const dstPath = `${parent}/${newName.trim()}`.replace(/\/+/g, '/');
          await api('/api/move', { method: 'POST', body: { from: srcPath, to: dstPath } });
          toast(`Renamed to "${newName.trim()}" (instant!).`);
          loadFiles();
        } else if (act === 'delete') {
          await api('/api/delete', { method: 'POST', body: { path: srcPath, permanent: false } });
          toast('Moved to Recycle Bin.');
          loadFiles();
        }
      } catch (err) { toast(err.message, true); }
    });
  }
  if ($('btPasteHere')) {
    $('btPasteHere').addEventListener('click', async () => {
      const clip = state.clipboard;
      if (!clip || !clip.path) return;
      const srcName = clip.path.split('/').pop();
      const baseDir = state.fileView === 'vault' ? state.currentPath : (state.fileView === 'drive' ? state.currentPath : '/');
      const dstPath = `${baseDir === '/' ? '' : baseDir}/${srcName}`.replace(/\/+/g, '/');
      try {
        if (clip.mode === 'cut') {
          await api('/api/move', { method: 'POST', body: { from: clip.path, to: dstPath } });
          state.clipboard = null;
          toast(`Moved "${srcName}" here (instant, 0 B uploaded!).`);
        } else {
          await api('/api/copy', { method: 'POST', body: { from: clip.path, to: dstPath } });
          toast(`Copied "${srcName}" here (instant, 0 B uploaded!).`);
        }
        updatePasteBtn();
        loadFiles();
      } catch (err) { toast(err.message, true); }
    });
  }
  if ($('sortSelect')) {
    $('sortSelect').addEventListener('change', () => {
      state.sortBy = $('sortSelect').value;
      localStorage.setItem('ts_sort', state.sortBy);
      renderFileList(); // Instant in-memory re-sort!
    });
  }
  document.querySelectorAll('#viewSwitcher [data-vmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.viewMode = btn.dataset.vmode;
      localStorage.setItem('ts_vmode', state.viewMode);
      renderFileList(); // Instant in-memory view switch (List / Details / Grid)!
    });
  });
  if ($('btLoadHomeThumbs')) {
    $('btLoadHomeThumbs').addEventListener('click', () => loadHomePhotos({ loadThumbs: true }));
  }
  if ($('btOpenPhotos')) {
    $('btOpenPhotos').addEventListener('click', () => {
      state.fileView = 'photos';
      state.search = '';
      state.photosOffset = 0;
      state.photosHasMore = false;
      if ($('searchInput')) $('searchInput').value = '';
      if ($('globalSearch')) $('globalSearch').value = '';
      document.querySelectorAll('#fileSubtabs .side-item').forEach((t) => t.classList.toggle('ativo', t.dataset.view === 'photos'));
      switchTab('arquivos');
    });
  }

  $('btEmptyTrash').addEventListener('click', async () => {
    if (!confirm('Permanently delete ALL items in the Recycle Bin from Telegram Cloud? This cannot be undone.')) return;
    try {
      await api('/api/trash/empty', { method: 'POST' });
      toast('Recycle Bin emptied.');
      loadFiles();
    } catch (e) { toast(e.message, true); }
  });

  $('optCachePreset').addEventListener('change', () => {
    if ($('optCachePreset').value !== 'custom') {
      $('optCacheLimit').value = $('optCachePreset').value;
    }
  });
  $('btDriveClearCache').addEventListener('click', async () => {
    await api('/api/cache/clear', { method: 'POST' });
    toast('Local cache cleared (cloud files untouched).');
  });

  document.querySelectorAll('#topNav .nav').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tela));
  });

  $('btMontar').addEventListener('click', async () => {
    try {
      toast('Mounting drive...');
      const r = await api('/api/drive/mount', { method: 'POST', body: { letter: $('letra').value } });
      toast(`Mounted at ${r.data.letter}:\\`);
    } catch (e) { toast(e.message, true); }
  });
  $('btDesmontar').addEventListener('click', async () => {
    try {
      await api('/api/drive/unmount', { method: 'POST' });
      toast('Drive unmounted.');
    } catch (e) { toast(e.message, true); }
  });
  $('btAbrir').addEventListener('click', async () => {
    try { await api('/api/drive/open', { method: 'POST' }); } catch (e) { toast(e.message, true); }
  });

  // Files actions
  $('btUpload').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', async (e) => {
    for (const file of e.target.files) {
      const dest = (state.currentPath === '/' ? '' : state.currentPath) + '/' + file.name;
      try {
        toast(`Uploading ${file.name}...`);
        await api(`/api/upload?path=${encodeURIComponent(dest)}&size=${file.size}`, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
        });
        toast(`Uploaded ${file.name}!`);
      } catch (err) { toast(err.message, true); }
    }
    e.target.value = '';
    loadFiles();
  });
  $('btNovaPasta').addEventListener('click', async () => {
    const name = prompt('Folder name:');
    if (!name) return;
    const p = (state.currentPath === '/' ? '' : state.currentPath) + '/' + name.replace(/[\\/]/g, '_');
    try { await api('/api/mkdir', { method: 'POST', body: { path: p } }); loadFiles(); } catch (e) { toast(e.message, true); }
  });
  $('btSyncNow').addEventListener('click', async () => {
    try { await api('/api/sync', { method: 'POST' }); toast('Synced!'); loadFiles(); } catch (e) { toast(e.message, true); }
  });
  let searchT;
  $('searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    clearTimeout(searchT);
    searchT = setTimeout(loadFiles, 120);
  });

  // Options
  $('btSalvarOpc').addEventListener('click', async () => {
    try {
      await api('/api/settings', {
        method: 'POST',
        body: {
          autoStart: $('optAutoStart').checked,
          premiumAccount: $('optPremium').checked,
          partSizeMB: Number($('optPartSize').value) || 1900,
          cacheLimitMB: Number($('optCacheLimit').value) || 0,
        },
      });
      toast('Options saved!');
    } catch (e) { toast(e.message, true); }
  });
  $('btLimparCache').addEventListener('click', async () => {
    await api('/api/cache/clear', { method: 'POST' });
    toast('Read cache cleared.');
  });
  $('btSyncOpc').addEventListener('click', async () => {
    try { await api('/api/sync', { method: 'POST' }); toast('Index synced from Telegram!'); } catch (e) { toast(e.message, true); }
  });
  $('btSair').addEventListener('click', async () => {
    if (!confirm('Sign out of Telegram? Your files remain safely stored in Telegram Cloud.')) return;
    await api('/api/auth/logout', { method: 'POST' });
  });

  // Encryption
  $('btCifraAction').addEventListener('click', async () => {
    try {
      $('erroCifra').classList.add('oculto');
      const endpoint = state.app?.vault?.exists ? '/api/vault/unlock' : '/api/vault/setup';
      await api(endpoint, { method: 'POST', body: { passphrase: $('cifraSenha').value } });
      $('cifraSenha').value = '';
      toast('Encryption vault unlocked.');
    } catch (e) {
      $('erroCifra').textContent = e.message;
      $('erroCifra').classList.remove('oculto');
    }
  });
  $('btCifraLock').addEventListener('click', async () => {
    await api('/api/vault/lock', { method: 'POST' });
    toast('Vault locked.');
  });
  $('optCifrar').addEventListener('change', async (e) => {
    try {
      await api('/api/vault/toggle', { method: 'POST', body: { enabled: e.target.checked } });
      toast(e.target.checked ? 'Encryption enabled for new uploads.' : 'Encryption turned off.');
    } catch (err) {
      e.target.checked = !e.target.checked;
      toast(err.message, true);
    }
  });

  // Login tabs & actions
  document.querySelectorAll('#abasLogin .aba').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#abasLogin .aba').forEach((t) => t.classList.remove('ativo'));
      tab.classList.add('ativo');
      $('passoQr').classList.toggle('oculto', tab.dataset.aba !== 'qr');
      $('passoTel').classList.toggle('oculto', tab.dataset.aba !== 'tel');
      $('passoCod').classList.add('oculto');
    });
  });
  $('btSalvarChaveLogin').addEventListener('click', async () => {
    try {
      $('erroLogin').classList.add('oculto');
      await api('/api/apikey', { method: 'POST', body: { apiId: $('apiIdLogin').value, apiHash: $('apiHashLogin').value } });
      toast('API key saved securely.');
    } catch (e) { $('erroLogin').textContent = e.message; $('erroLogin').classList.remove('oculto'); }
  });
  $('btGerarQr').addEventListener('click', async () => {
    try {
      $('erroLogin').classList.add('oculto');
      $('qrCarregando').textContent = 'Generating QR Code...';
      $('qrCarregando').classList.remove('oculto');
      await api('/api/auth/qr/start', { method: 'POST' });
    } catch (e) { $('erroLogin').textContent = e.message; $('erroLogin').classList.remove('oculto'); }
  });
  $('btCodigo').addEventListener('click', async () => {
    try {
      $('erroLogin').classList.add('oculto');
      await api('/api/auth/phone/send', { method: 'POST', body: { phone: $('tel').value } });
      $('passoTel').classList.add('oculto');
      $('passoCod').classList.remove('oculto');
    } catch (e) { $('erroLogin').textContent = e.message; $('erroLogin').classList.remove('oculto'); }
  });
  $('btVoltarTel').addEventListener('click', () => {
    $('passoCod').classList.add('oculto');
    $('passoTel').classList.remove('oculto');
  });
  $('btEntrar').addEventListener('click', async () => {
    try {
      $('erroLogin').classList.add('oculto');
      await api('/api/auth/phone/verify', { method: 'POST', body: { code: $('cod').value } });
    } catch (e) { $('erroLogin').textContent = e.message; $('erroLogin').classList.remove('oculto'); }
  });
  $('btSenha').addEventListener('click', async () => {
    try {
      $('erroLogin').classList.add('oculto');
      await api('/api/auth/2fa', { method: 'POST', body: { password: $('senha').value } });
    } catch (e) { $('erroLogin').textContent = e.message; $('erroLogin').classList.remove('oculto'); }
  });

  // Live SSE updates
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    try { renderState(JSON.parse(e.data)); } catch {}
  });
  es.addEventListener('qr', (e) => {
    try {
      const qr = JSON.parse(e.data);
      $('qrImg').src = qr.dataUrl;
      $('qrCarregando').classList.add('oculto');
    } catch {}
  });
})();
