(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = {
    tela: 'unidade',
    fileView: 'drive', // drive | recent | starred | trash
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

  function switchTab(tela) {
    state.tela = tela;
    document.querySelectorAll('#topNav .nav').forEach((b) => b.classList.toggle('ativo', b.dataset.tela === tela));
    $('telaUnidade').classList.toggle('oculto', tela !== 'unidade');
    $('telaArquivos').classList.toggle('oculto', tela !== 'arquivos');
    $('telaSync').classList.toggle('oculto', tela !== 'sync');
    $('telaOpcoes').classList.toggle('oculto', tela !== 'opcoes');
    $('telaRegistro').classList.toggle('oculto', tela !== 'registro');
    if (tela === 'arquivos') loadFiles();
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

    // Transfers (diff-checked, with RED 1/3 -> GREEN 3/3 part badges + Cancel button!)
    const list = app.transfers || [];
    const transferHash = JSON.stringify(list.map((t) => [t.id, t.partCurrent, t.partTotal, Math.round((t.done / Math.max(1, t.total)) * 100), t.done]));
    if (transferHash !== state.lastTransferHash) {
      state.lastTransferHash = transferHash;
      if (!list.length) {
        $('atividade').innerHTML = '<p class="vazio">No transfers right now.</p>';
      } else {
        $('atividade').innerHTML = list.map((t) => {
          const pct = t.total > 0 ? Math.min(100, Math.round((t.done / t.total) * 100)) : 0;
          const sec = Math.max(0.2, (Date.now() - t.startedAt) / 1000);
          const speed = fmtBytes(t.done / sec) + '/s';
          const partBadge = t.partTotal > 1
            ? `<span class="${pct >= 100 ? 'badge-part-done' : 'badge-part-uploading'}">${t.partCurrent}/${t.partTotal}${pct >= 100 ? ' ✓' : ''}</span>`
            : '';
          const cancelBtn = t.cancellable
            ? `<button class="perigo sm" data-cancel-id="${esc(t.id)}">Cancel</button>`
            : '';
          return `
            <div class="item item-4">
              <span class="tipo">${t.type === 'upload' ? 'Uploading' : 'Reading'}</span>
              <span class="nome">${esc(t.name)}${partBadge}</span>
              <span class="file-dim">${fmtBytes(t.done)} / ${t.total ? fmtBytes(t.total) : '?'} (${speed})</span>
              ${cancelBtn}
              <div class="barra"><i style="width:${pct}%"></i></div>
            </div>`;
        }).join('');
        $('atividade').querySelectorAll('[data-cancel-id]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await api('/api/transfer/cancel', { method: 'POST', body: { id: btn.dataset.cancelId } });
              toast('Upload cancelled — uploaded parts rolled back.');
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

  async function loadFiles() {
    try {
      const q = state.search.trim();
      let data;
      if (state.fileView === 'trash') {
        data = await api('/api/trash');
      } else if (q) {
        data = await api(`/api/search?q=${encodeURIComponent(q)}`);
      } else if (state.fileView === 'recent') {
        data = await api('/api/recent');
      } else if (state.fileView === 'starred') {
        data = await api('/api/search?starred=1');
      } else {
        data = await api(`/api/list?path=${encodeURIComponent(state.currentPath)}`);
      }
      $('btEmptyTrash').classList.toggle('oculto', state.fileView !== 'trash');
      renderBreadcrumbs();
      const items = data.items || [];
      state.currentItems = items;
      const fCount = items.filter((i) => i.type === 'file').length;
      const dCount = items.filter((i) => i.type === 'dir').length;
      if ($('folderCountBadge')) {
        $('folderCountBadge').textContent = `${fCount} file${fCount === 1 ? '' : 's'}${dCount ? ` · ${dCount} folder${dCount === 1 ? '' : 's'}` : ''}`;
      }
      state.photoList = items.filter((i) => i.type === 'file' && IMG_RE.test(i.name || '')).map((i) => i.path);
      if (!items.length) {
        const emptyMsg = state.fileView === 'trash'
          ? 'Recycle Bin is empty.'
          : state.fileView === 'starred'
            ? 'No starred items yet.'
            : state.fileView === 'recent'
              ? 'No recently accessed files yet.'
              : 'Empty folder. Use "Upload files" or copy files directly into your mounted drive.';
        $('fileList').innerHTML = `<p class="vazio">${emptyMsg}</p>`;
        return;
      }
      $('fileList').innerHTML = items.map((item) => {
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
          <div class="file-row" data-path="${esc(item.path)}" data-type="${item.type}">
            <div class="file-name">${isDir ? '📁' : '📄'} ${esc(item.name)} ${extBadge} ${enc}</div>
            <div class="file-dim">${fmtBytes(item.size || 0)}</div>
            <div class="file-dim file-parts-col">${parts}</div>
            <div class="file-acts">${acts}</div>
          </div>`;
      }).join('');

      $('fileList').querySelectorAll('.file-row').forEach((row) => {
        const p = row.dataset.path;
        const type = row.dataset.type;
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
                await api('/api/star', { method: 'POST', body: { path: p } });
                loadFiles();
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
            document.querySelectorAll('#fileSubtabs .subtab').forEach((t) => t.classList.toggle('ativo', t.dataset.view === 'drive'));
            state.currentPath = p;
            state.search = '';
            $('searchInput').value = '';
            loadFiles();
          } else {
            openPreview(p);
          }
        });
      });
    } catch (e) {
      toast(e.message, true);
    }
  }

  function renderBreadcrumbs() {
    if (state.search.trim()) {
      $('breadcrumbs').innerHTML = `<span class="crumb ativo">Search: "${esc(state.search.trim())}"</span>`;
      return;
    }
    if (state.fileView !== 'drive') {
      const labels = { recent: 'Recent', starred: 'Starred', trash: 'Recycle Bin' };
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
    } else if (/^\.(mp4|webm|mov|mkv)$/.test(ext)) {
      state.photoIndex = -1;
      state.activePreviewPath = filePath;
      body.innerHTML = `<div class="preview-stage"><video id="previewVideo" src="${url}" controls autoplay preload="auto"></video><div id="castBanner" class="cast-banner oculto"><b>Casting / Sharing to external screen</b><br><span class="dica">Local playback is paused so it plays only on your TV / cast device.</span></div></div>`;
      const vid = $('previewVideo');
      state.activeVideoEl = vid;
      castBtn.classList.remove('oculto');
    } else if (/^\.(mp3|m4a|flac|wav|ogg|opus)$/.test(ext)) {
      state.photoIndex = -1;
      body.innerHTML = `<audio src="${url}" controls autoplay></audio>`;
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
      body.innerHTML = `<div style="text-align:center"><p class="vazio">No inline preview for this file type.</p><br><a class="prim sm" href="${url}&download=1">Download</a></div>`;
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

  // Sync Existing Telegram Chats
  $('btLoadChats').addEventListener('click', async () => {
    try {
      $('chatList').innerHTML = '<p class="vazio">Loading chats from Telegram...</p>';
      const r = await api('/api/chats');
      state.loadedChats = r.chats || [];
      if (!state.loadedChats.length) {
        $('chatList').innerHTML = '<p class="vazio">No chats found.</p>';
        return;
      }
      $('chatList').innerHTML = state.loadedChats.map((c, i) => `
        <label class="file-row" style="grid-template-columns:28px 1fr 90px;cursor:pointer">
          <input type="checkbox" class="chat-chk" data-idx="${i}" style="width:16px;height:16px" />
          <span class="file-name">${esc(c.title)}</span>
          <span class="file-dim">${esc(c.kind)}</span>
        </label>
      `).join('');
    } catch (e) {
      $('chatList').innerHTML = `<p class="vazio">${esc(e.message)}</p>`;
    }
  });

  $('btSyncChats').addEventListener('click', async () => {
    const selected = [...document.querySelectorAll('.chat-chk:checked')].map((cb) => state.loadedChats[Number(cb.dataset.idx)]).filter(Boolean);
    if (!selected.length) return toast('Select at least one chat to sync.', true);
    try {
      toast(`Syncing ${selected.length} chat(s)...`);
      const r = await api('/api/chats/sync', { method: 'POST', body: { chats: selected } });
      toast(`Synced! ${r.added || 0} new file(s) added under /Telegram/`);
    } catch (e) {
      toast(e.message, true);
    }
  });

  $('btClosePreview').addEventListener('click', closePreview);
  $('previewModal').addEventListener('click', (e) => { if (e.target === $('previewModal')) closePreview(); });
  document.addEventListener('keydown', (e) => {
    if ($('previewModal').classList.contains('oculto')) return;
    if (e.key === 'Escape') closePreview();
    if (e.key === 'ArrowRight') showPhotoDelta(1);
    if (e.key === 'ArrowLeft') showPhotoDelta(-1);
  });

  document.querySelectorAll('#fileSubtabs .subtab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#fileSubtabs .subtab').forEach((t) => t.classList.remove('ativo'));
      tab.classList.add('ativo');
      state.fileView = tab.dataset.view;
      state.search = '';
      $('searchInput').value = '';
      loadFiles();
    });
  });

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
