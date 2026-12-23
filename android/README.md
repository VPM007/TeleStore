# TeleStore Android (Native Kotlin)

Ultra-lightweight, low-battery Android mirror of **TeleStore Windows v2.1.0**.

## Key Features
- **Google Photos / Amazon Photos-style Instant Auto-Sync** (`AutoSyncWorker.kt`):
  - Uses Android `WorkManager` **`ContentUriTrigger`** on `MediaStore.Images` & `MediaStore.Video` so the **moment a new photo or video arrives** (even when the app is closed), it uploads automatically!
  - **Double duplicate protection:**
    1. Fast O(1) SQLite check on `(relativePath, size, mtime)`
    2. Content **SHA-256 fingerprint** check (skips renamed/copied duplicates — existing photos are **never** re-uploaded!)
  - **OFF by default** — toggle ON anytime from the main screen or **Folders**.
- **Single Private Channel Storage** (matches Windows v2.1.0) — preserves exact original filenames & folder hierarchy under `/Mobile/...` in the shared `teledisco-indice.json` index.
- **Full Feature Parity:**
  - **Drive · Recent · Starred · Manual Recycle Bin** (Restore supported; no 30-day auto-empty).
  - **Global Search Bar** across all synced folders.
  - **Dark / Light Mode** toggle.
  - **Smart Auto-Reset LRU Cache** (`1 GB` default + 1-click **Clear Cache** — cloud files untouched).
  - **>2 GB Auto-Split** (`1,900 MB` free / `3,900 MB` Premium).
  - **Android Keystore (`EncryptedSharedPreferences`)** hardware-backed security.
  - **All Files Access** so PDF, DOCX, XLSX, ZIP, Audio, Images & Videos in every folder sync cleanly.

## How to Build the Installable APK
### Option 1: Android Studio (Local)
1. Open the `android/` folder in **Android Studio**.
2. Let Gradle sync.
3. Click **Build → Build Bundle(s) / APK(s) → Build APK(s)**.

### Option 2: GitHub Actions (Cloud — no local SDK required)
Push this repository to GitHub — [.github/workflows/build-apk.yml](../.github/workflows/build-apk.yml) automatically builds and uploads **`TeleStore-Android-APK`** (`app-debug.apk`).
