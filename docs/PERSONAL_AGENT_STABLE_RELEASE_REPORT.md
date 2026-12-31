# NOVA AI — Personal Agent Stable Release Report

- **Base Commit:** `78a6299` (`feat/nova-autonomous-agent`)
- **Branch Kerja:** `feat/nova-autonomous-agent` *(BELUM di-merge ke `main` dan BELUM di-deploy ke production — menunggu persetujuan Anda)*
- **Tanggal Verifikasi:** 31 Desember 2026

---

## 1. Ringkasan Perubahan Stabilitas & Keamanan

| Area | Perubahan Utama | File Terkait |
|---|---|---|
| **1. Upstash Redis, Server Auth & Fail-Closed Production** | `VERCEL_ENV=production` dan `NOVA_FAIL_CLOSED=true` kini benar-benar fail-closed (HTTP `503`) pada rate limit, kuota harian, status kuota, `/api/auth`, `/api/agent`, `/api/zandila`, dan `/api/nova` bila Upstash Redis, `NOVA_SESSION_SECRET` (≥ 16 karakter), atau `NOVA_OWNER_PASSCODE` belum dikonfigurasi. Ditambahkan panel **Autentikasi Server (HttpOnly Cookie) & Kuota Redis** di Agent Hub (`Keamanan & Audit`), template [`web/.env.example`](../web/.env.example), dan script cek kesiapan [`scripts/check-production-env.js`](../scripts/check-production-env.js). | `web/lib/auth.js`, `web/lib/guard.js`, `web/api/auth.js`, `web/api/agent.js`, `web/api/nova.js`, `web/api/zandila.js`, `web/agent-ui.js`, `web/.env.example`, `scripts/check-production-env.js` |
| **2. NOVA Pilot Hardening** | Aksi keyboard (`type_text`, `press_key`) kini **wajib** menyertakan `expectedPid` (integer > 0) **DAN** `targetWindowTitle` secara bersamaan. Ditambahkan **re-verifikasi atomik tepat saat eksekusi** di dalam script PowerShell sebelum `SendKeys::SendWait` (menutup celah TOCTOU focus-steal). Satu fungsi normalisasi (`normalizePilotAction`) dipakai bersama oleh `buildPreview()` dan `executePilotAction()` sehingga preview menampilkan seluruh teks aktual (hingga 200 karakter, sudah dibersihkan dari modifier shortcut) 100% sesuai aksi aktual. `pilot.inspectScreen` kini mengembalikan `pid` + info `foreground`. | `desktop-companion/pilot.js`, `desktop-companion/tools.js`, `desktop-companion/security.js`, `web/lib/agent.js` |
| **3. Ollama Lokal & Uji Offline Sejati** | Dibuat auto-setup berbasis deteksi hardware (`desktop-companion/ollama-setup.js`) untuk memilih model sesuai RAM/CPU/GPU. Di lingkungan pengujian ini (`4 core`, `15.6 GB RAM`, CPU-only), Ollama `0.40.26` terpasang dengan model `qwen2.5:1.5b` (~986 MB) dan diuji di dalam **network namespace Linux terisolasi (`unshare -rn`) tanpa koneksi internet sama sekali (`ENETUNREACH`)**. | `desktop-companion/ollama-setup.js`, `desktop-companion/tools.js`, `desktop-companion/server.js`, `desktop-companion/security.js` |
| **4. Network Optimizer Berulang & Jujur** | Pengukuran kini berulang menggunakan **median & p95** tahan outlier (`3x` download/upload, `2x4` ping + jitter, `2x3` DNS lookup latency). Rekomendasi `flush_dns` hanya muncul bila resolusi DNS benar-benar bermasalah (gagal atau > 120 ms) dan secara eksplisit menyatakan bahwa **flush DNS tidak otomatis meningkatkan kecepatan bandwidth ISP**, dengan ambang noise statistik (`±10%` speed, `±5 ms` ping) pada penilaian sebelum–sesudah. | `desktop-companion/network.js`, `desktop-companion/tools.js`, `web/agent-ui.js` |
| **5. Content Security Policy (CSP) Ketat** | Seluruh `<script>` inline di `web/index.html` diekstrak ke file eksternal (`web/app.js`, `web/startup.js`, `web/sw-register.js`) dan AudioWorklet Blob diekstrak ke `web/audio-worklet.js`. `'unsafe-inline'` dihapus sepenuhnya dari `script-src` di `web/vercel.json` dan `web/_headers`, sementara `worker-src 'self' blob:`, `'wasm-unsafe-eval'` + `cdn.jsdelivr.net` (OCR Tesseract), `Permissions-Policy` (`microphone`, `camera`, `display-capture`), dan WebSocket Gemini Live tetap utuh. | `web/index.html`, `web/app.js`, `web/startup.js`, `web/sw-register.js`, `web/audio-worklet.js`, `web/vercel.json`, `web/_headers` |
| **6. Launcher Desktop Companion Harian** | Dibuat launcher praktis lintas OS (`desktop-companion/nova-launcher.js`: `start`, `stop`, `status`, `token`, `doctor`, `setup-ollama`), klik ganda Windows (`Start-NOVA-Companion.bat`), pembuat shortcut Desktop & auto-start Windows (`Install-Windows-Shortcut.ps1`), dan wrapper Linux/macOS (`start-nova-companion.sh`). | `desktop-companion/nova-launcher.js`, `desktop-companion/Start-NOVA-Companion.bat`, `desktop-companion/Install-Windows-Shortcut.ps1`, `desktop-companion/start-nova-companion.sh`, `desktop-companion/package.json`, `desktop-companion/README.md` |
| **7. Tampilan Laptop & HP + Emergency Stop** | Responsivitas drawer Agent Hub disempurnakan (`100dvh`, `safe-area-inset`, input `16px` anti auto-zoom iOS, target sentuh ≥ 38px, pill header ringkas). Emergency Stop kini menghentikan seluruh pohon proses anak baik di Windows (`taskkill /T /F`) maupun Unix/Linux (recursive descendant SIGKILL). Scheduler kini mengeksekusi dan mencatat audit untuk semua aksi read-only (`system.diagnostics`, `network.diagnostics`, `ollama.status`). | `web/agent-ui.css`, `web/agent-ui.js`, `desktop-companion/security.js`, `desktop-companion/server.js` |

---

## 2. Bukti Pengujian Nyata

### A. Syntax & Automated Test Suite (43/43 PASS)
Perintah: `node --check ...` pada 22 file JS + `node tests/nova-agent.test.js`
- **Dynamic Model Router:** 4/4 PASS (offline-local, fallback, private local routing, deep reasoning).
- **Autonomous Agent & Policy:** 4/4 PASS (`safeEvaluateMath` anti-injection, `hardenStep` anti-bypass, deterministic planner + verifier).
- **Desktop Companion Security & E2E:** 22/22 PASS (health tanpa bocor token, 401 unauthorized, 403 CORS/lookalike block, path traversal block, symlink/junction escape block, Preview → Approval → Execute → Read → Rollback, approval replay block, post-approval arg-tampering block, user/session ticket binding, **Emergency Stop kills parent + grandchild process tree**, **NOVA Pilot dual PID+window + TOCTOU abort + exact full 200-char preview**, **Network Optimizer repeated median + honest DNS verdict**, scheduler read-only guard, brute-force 429 lockout).
- **Regression (Core NOVA AI Lama):** 2/2 PASS (`pingWebZandila`, profil pembuat Adam Putra Aryadi).
- **Strict Schema & Public Guard:** 3/3 PASS.
- **HttpOnly Auth, Upstash Redis & Fail-Closed Production:** 6/6 PASS (signed cookie, daily quotas, Redis pipeline + command-error fail-closed + MGET quota, server-derived `userId`, `/api/nova` auth guard, **`VERCEL_ENV=production` fail-closed 503 saat Redis/Session Secret/Passcode kosong**).
- **Strict CSP, Launcher & Daily Workflows:** 2/2 PASS (0 inline `<script>`, 0 HTML `on*=` handler, tanpa `'unsafe-inline'` di `script-src`, deteksi hardware Ollama & planner laporan/jadwal).

### B. Uji Offline Sejati (Internet Terputus di Level Kernel Linux — `unshare -rn`)
Dijalankan di network namespace yang hanya memiliki interface loopback (`lo` / `127.0.0.1`), tanpa koneksi internet:
- `[PASS]` Koneksi ke `https://1.1.1.1` gagal fisik (`ENETUNREACH`).
- `[PASS]` Diagnosis komputer + Ollama lokal aktif (`CPU 4c`, `RAM 14090/16011 MB`, model `qwen2.5:1.5b`).
- `[PASS]` Generasi laporan pekerjaan harian nyata oleh `qwen2.5:1.5b` (dengan konteks memori pengguna, 100% lokal, `16.9 s` CPU-only).
- `[PASS]` Kelola file laporan: `Preview → Approval → files.write (laporan/laporan-kerja-offline-2026-12-31.md) → files.read → files.list → rollback` terverifikasi (file bersih kembali setelah rollback).
- `[PASS]` Penjadwalan tugas: `scheduler.add → scheduler.list → scheduler.remove` terverifikasi.
- `[PASS]` Membuka aplikasi: aplikasi non-allowlist (`powershell`) diblokir, aplikasi allowlist (`explorer`) menghasilkan preview valid.
- `[PASS]` Emergency Stop memblokir `/api/ollama/chat` (HTTP `423`) dan Resume mengaktifkan kembali.
- `[PASS]` Audit log mencatat 15 entri tanpa kebocoran pairing token.

### C. Uji Browser Nyata (Headless Chromium — Desktop & HP) dengan Header CSP Ketat `web/vercel.json`
Dijalankan terhadap server lokal yang menerapkan header `Content-Security-Policy` & `Permissions-Policy` identik dengan `web/vercel.json`, endpoint `/api/auth`, `/api/agent`, `/api/zandila`, simulasi Upstash Redis `/pipeline`, dan Desktop Companion aktif di `127.0.0.1:47821`:
- **Desktop Laptop (`1440×900`):** `0` pelanggaran CSP, `0` error JS/console, `overflow=0px`, tombol tema & kontrol Voice UI (`#voiceCallBtn`, `#voiceOverlay`, `#voiceSettingsBtn`, `#voiceEndBtn`) aktif, perintah memori chat (`ingat: ...`) & tab Memori sinkron ke `window.NOVA_LONG_TERM_MEMORY`, login HttpOnly `/api/auth` sukses (`nova_session` tidak terbaca di `document.cookie`) & kuota `upstash-redis` tampil, Companion terhubung dengan token RAM-only (0 kebocoran di `localStorage`/`sessionStorage`), Agen Otonom mengeksekusi diagnosis PC + daftar file hingga terverifikasi, Emergency Stop & Resume berfungsi.
- **Mobile HP (`390×844`, touch + mobile UA):** `0` pelanggaran CSP, `0` error JS/console, `overflow=0px`, sidebar mobile buka/tutup + toggle tema berjalan mulus, seluruh alur Auth HttpOnly + Redis, Memori, Companion, Agen Otonom, dan Emergency Stop lulus 100%.

### D. Uji Launcher Desktop Companion
- `node desktop-companion/nova-launcher.js start` → aktif di background (`PID`, `127.0.0.1:47821`, deteksi `Ollama: qwen2.5:1.5b`).
- `status` & `doctor` → semua komponen (`Node 22.23.5`, workspace, HTTP Companion, Ollama binary & daemon, rekomendasi model) berstatus `[PASS]`.
- `stop` → proses background berhenti bersih dan PID file terhapus.

---

## 3. Keterbatasan Jujur (Honest Limitations)

1. **Kredensial Akun Upstash & Vercel Production Belum Dapat Diisi Otomatis dari Lingkungan Ini:** Lingkungan ini tidak memiliki akses akun Upstash maupun Vercel Anda. Seluruh kode server, fail-closed production, UI login, dan validator sudah siap — Anda hanya perlu mengisi 6 variabel lingkungan di Vercel Dashboard (panduan di Bagian 4).
2. **Lingkungan Eksekusi VM Linux vs Laptop Fisik Windows Anda:**
   - Ollama (`qwen2.5:1.5b`) dan uji offline sejati telah terpasang serta diverifikasi langsung di lingkungan Linux ini. Untuk mengaktifkannya di **laptop Windows pribadi Anda**, jalankan satu kali `Start-NOVA-Companion.bat` → pilih menu **`[3] Setup Ollama Otomatis`** (script akan otomatis mendeteksi RAM/CPU/GPU asli laptop Anda dan mengunduh model paling pas).
   - Eksekusi Win32 aktual `NOVA Pilot` (`GetForegroundWindow`, `SendKeys::SendWait`, `CopyFromScreen`) dan `ipconfig /flushdns` / `netsh wlan` hanya berjalan di OS Windows; di lingkungan Linux pengujian dilakukan melalui verifikasi logika atomik PowerShell + mock foreground/TOCTOU + pengujian network namespace Linux nyata.
3. **Perintah Suara Live (Mikrofon/Audio Nyata):** DOM kontrol suara, AudioWorklet statis (`web/audio-worklet.js`), dan kompatibilitas CSP/Permissions-Policy telah terverifikasi tanpa error di Chromium, tetapi streaming audio real-time ke Gemini Live membutuhkan `GEMINI_API_KEY` aktif dan perangkat mikrofon fisik saat dipakai langsung di laptop/HP.
4. **CSP `style-src`:** `'unsafe-inline'` sudah **100% dihapus dari `script-src`**, namun sengaja dipertahankan pada `style-src` karena banyak komponen visual dinamis lama (`web/app.js`, progress bar, kuis SVG, voice orb) memakai inline `style="..."`.

---

## 4. Langkah Konfigurasi Akun yang Perlu Anda Lakukan (Sebelum Deploy Production)

### Langkah A — Buat Database Upstash Redis (Gratis)
1. Buka [https://console.upstash.com](https://console.upstash.com) → login → klik **Create Database** (pilih region terdekat, mis. Singapore).
2. Di tab **REST API**, salin:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

### Langkah B — Generate `NOVA_SESSION_SECRET` (di terminal laptop Anda)
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Langkah C — Pasang Environment Variables di Vercel Project (`novaai-web-omega`, Root Directory: `web`)
Buka **Vercel Dashboard → Project Settings → Environment Variables** (target: **Production**), lalu masukkan:
- `GEMINI_API_KEY` = *(API key Gemini Anda)*
- `UPSTASH_REDIS_REST_URL` = *(dari Upstash)*
- `UPSTASH_REDIS_REST_TOKEN` = *(dari Upstash)*
- `NOVA_SESSION_SECRET` = *(hasil random 64-hex dari Langkah B)*
- `NOVA_OWNER_PASSCODE` = *(kata sandi kuat pilihan Anda untuk login pemilik)*
- `NOVA_OWNER_ID` = `owner` *(opsional)*
- `NOVA_AUTH_REQUIRED` = `true`
- `NOVA_FAIL_CLOSED` = `true`

Verifikasi lokal sebelum deploy (opsional):
```bash
node scripts/check-production-env.js --ping-redis
```

### Langkah D — Setup Harian di Laptop Windows Anda
1. Tarik branch ini di laptop Anda (`git fetch origin && git checkout feat/nova-autonomous-agent`).
2. Masuk ke folder `desktop-companion/` dan klik ganda **`Start-NOVA-Companion.bat`**.
3. Pilih **`[3]`** sekali saja untuk instal/unduh model Ollama yang paling pas dengan RAM & CPU laptop Anda.
4. *(Opsional)* Pilih **`[4]`** untuk membuat shortcut di Desktop (atau jalankan `Install-Windows-Shortcut.ps1 -AddStartup` agar otomatis menyala saat login Windows).

---

## 5. Cara Penggunaan Setiap Fitur

1. **Login Pemilik (HttpOnly Cookie) & Kuota Redis:** Buka NOVA AI Web → klik **Agent Hub** → tab **Keamanan & Audit** → masukkan `NOVA_OWNER_PASSCODE` → klik **Masuk**. Cookie sesi tersimpan secara `HttpOnly; SameSite=Strict; Secure` (tak terbaca JS) dan kuota harian Upstash Redis tampil langsung.
2. **Menghubungkan Laptop (Desktop Companion):** Jalankan `Start-NOVA-Companion.bat` (token otomatis tersalin ke clipboard) → di NOVA AI Web buka **Agent Hub → Perangkat & PC** → tempel token → klik **Hubungkan & Uji**. Token hanya hidup di RAM closure browser.
3. **Mode Offline Lokal (Ollama):** Di tab **Model Router**, pilih **Offline Lokal Saja (Ollama Tanpa Internet)**. Saat internet terputus, seluruh penalaran, diagnosis, pengelolaan file, laporan, dan jadwal tetap jalan 100% lokal (0 byte ke cloud).
4. **Agen Otonom (Laporan, File, Aplikasi, Diagnosis):** Buka tab **Agen Otonom** → ketik tujuan (mis. *"Cek performa CPU RAM lalu buat laporan pekerjaan harian"* atau *"Buka notepad"*) → klik **1. Analisis & Buat Rencana** → tinjau Preview → klik **Setujui & Eksekusi** untuk langkah sensitif.
5. **NOVA Network Optimizer:** Buka tab **Perangkat & PC** → klik **1. Diagnosis Berulang (Read-Only)** untuk melihat median speed, DNS lookup, ping/p95/jitter/loss, dan risiko interferensi. Gunakan **2. Flush DNS (Approval)** hanya jika diagnosis DNS menunjukkan kendala.
6. **NOVA Pilot (Opt-In):** Default nonaktif demi keamanan. Untuk mengaktifkan, ubah `"pilotEnabled": true` di `~/.nova-companion/config.json`. Jalankan `pilot.inspectScreen` terlebih dulu untuk mendapatkan `expectedPid` & `targetWindowTitle`, lalu jalankan `pilot.action` dengan keduanya bersamaan melalui alur Preview → Approval.
7. **Perintah Suara & Memori:** Klik ikon mikrofon/panggilan suara di composer untuk Gemini Live Voice + kamera/layar. Ketik `"ingat: ..."` di chat atau kelola memori di tab **Memori** (ekspor/impor JSON tersedia untuk backup manual antar perangkat).
8. **Emergency Stop:** Klik **Stop Darurat** (merah) di bagian atas Agent Hub kapan saja untuk membatalkan semua permintaan aktif, mematikan jadwal, dan menghentikan pohon proses anak seketika.

---

## 6. Prosedur Rollback

1. **Rollback Perubahan File Lokal (1 Klik):**
   - Buka **Agent Hub → Keamanan & Audit → Audit Log & Rollback** → klik **`↺ Rollback`** pada entri terkait (atau kirim `POST http://127.0.0.1:47821/api/rollback` dengan `{ "rollbackId": "RB-..." }`). Snapshot disimpan di `~/.nova-companion/rollbacks/`.
2. **Cabut & Rotasi Pairing Token Desktop Companion:**
   - Klik **Cabut & Rotasi Token** di tab **Perangkat & PC** (atau hapus `~/.nova-companion/token.secret` lalu restart Companion).
3. **Hentikan Desktop Companion & Auto-Start:**
   - Jalankan `npm run stop` di folder `desktop-companion/` (atau pilih menu `[5]` pada `Start-NOVA-Companion.bat`).
   - Jika memasang auto-start Windows, hapus shortcut `NOVA AI Companion (Background).lnk` di `shell:startup`.
4. **Rollback Kode Git:**
   - Kembali ke commit sebelum rilis ini (`78a6299`) di branch `feat/nova-autonomous-agent`:
     ```bash
     git checkout feat/nova-autonomous-agent
     git reset --hard 78a6299
     ```
   - Atau kembali ke `main` stabil lama (`b90fe71`):
     ```bash
     git checkout main
     ```
5. **Rollback Deployment Vercel (Jika Nanti Sudah Di-deploy):**
   - Buka **Vercel Dashboard → Deployments** → pilih deployment stabil sebelumnya → klik **⋯ → Instant Rollback**.
