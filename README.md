# TeleStore — Fast, Lightweight & Secure Telegram Cloud Drive

TeleStore is an enhanced, ultra-lightweight rebuild of the Tele2Drive concept built for **speed, persistent background operation, zero-knowledge security, and Google Drive-like smoothness**.

## What Was Fixed & Upgraded vs Tele2Drive
1. **No more QR re-login every time**
   - Session is stored in a single stable OS location (`%APPDATA%\TeleStore\data`) regardless of where you run the app from.
   - Secrets (`apiHash`, `session`, `masterKey`, `uiToken`) are encrypted with **Windows DPAPI** (CurrentUser scope) with automatic **AES-256-GCM fallback**, atomic writes, and `.bak` recovery.
   - Transient network errors or timeouts **never** wipe your saved session — TeleStore automatically retries in the background.
2. **Ultra-lightweight & low power**
   - Pure Node.js background daemon (~30–45 MB RAM, near-0% CPU when idle) — no heavy Electron Chromium process idling in memory.
   - Opens instantaneously as a sleek standalone app window via Edge/Chrome `--app` mode (`Open-TeleStore.ps1`).
   - Runs silently in the background with a native **Windows System Tray icon** (`Tray-TeleStore.ps1`) and optional **auto-start on Windows boot** (`Install-AutoStart.ps1`).
3. **Google Drive-style speed**
   - **8x parallel streaming uploads** (`512 KiB` MTProto parts, zero temporary disk bloat).
   - **6x parallel adaptive downloads** with DC sender reuse & full **HTTP Range seeking** (scrub 4 GB videos smoothly).
   - Local **in-memory virtual filesystem index** + **Disk LRU preview/header cache** for instant folder browsing and search.
4. **Automatic >2 GB File Split & Recombine**
   - Free Telegram accounts: auto-splits files larger than `1,900 MB` into safe parts (< 2 GB each).
   - Telegram Premium accounts: optional toggle for up to `3,900 MB` per part (< 4 GB).
   - Downloads & video streaming **seamlessly recombine all parts on the fly**.
5. **No-compromise Security**
   - Upgraded from unauthenticated AES-256-CTR to **authenticated chunked AES-256-GCM (AEAD)** — every 64 KB block has a unique nonce and 128-bit authentication tag to detect tampering immediately while preserving random-access video seeking.
   - Master key wrapped with **scrypt (N=32768, r=8, p=1) + AES-256-GCM**.
   - Local API strictly bound to `127.0.0.1` with **DNS rebinding protection**, **constant-time 256-bit token authentication**, **strict CSP headers**, and **path traversal protection**.

## Quick Start
1. Run `Start-TeleStore.vbs` (starts silently in the background with a System Tray icon).
2. Run `Open-TeleStore.ps1` (or double-click the tray icon) to open the Google Drive-style UI.
3. On first launch, enter your personal Telegram `api_id` and `api_hash` from [my.telegram.org](https://my.telegram.org), then sign in via QR code or phone number.
4. Optional: Enable auto-start on boot in **Settings** or run:
   ```powershell
   .\Install-AutoStart.ps1
   ```

## Run Tests
```powershell
npm test
```
