# NOVA Desktop Companion (v1.2.0)

Modul pendamping lokal **NOVA AI** yang menghubungkan NOVA AI Web (`https://novaai-web-omega.vercel.app`) secara aman ke komputer Anda tanpa mengekspos perangkat ke internet.

## Prinsip Keamanan
- **Localhost-Only (`127.0.0.1:47821`)**: Tidak pernah bind ke `0.0.0.0` / internet publik.
- **Autentikasi Pairing Token**: Wajib header `X-Nova-Token` (disimpan lokal di `~/.nova-companion/token.secret`, di web hanya berada di RAM closure privat — tidak di `localStorage`/`sessionStorage`, dapat dicabut & dirotasi kapan saja).
- **Sandboxing Direktori**: Operasi file hanya diizinkan di dalam folder allowlist (default: `~/Documents/NovaWorkspace`). Path traversal (`..`), symlink, dan Windows NTFS junction diblokir via `fs.realpathSync()`.
- **Analyze → Plan → Preview → Approval → Execute → Verify → Rollback**: Semua aksi sensitif (`files.write`, `files.delete`, `apps.open`, `scheduler.add`, `scheduler.remove`, `pilot.screenshot`, `pilot.action`, `network.optimize`) wajib tiket persetujuan satu-kali yang terikat pada user, sesi, dan hash argumen + snapshot rollback otomatis untuk file.
- **NOVA Pilot Hardened**: Wajib `expectedPid` + `targetWindowTitle` secara bersamaan untuk input keyboard, re-verifikasi atomik tepat saat eksekusi (anti-TOCTOU), serta preview 100% sesuai aksi aktual.
- **Emergency Stop**: Menghentikan seluruh permintaan in-flight, jadwal, dan seluruh pohon proses anak (Windows `taskkill /T /F` & Unix recursive tree kill) seketika.
- **Audit Log**: Seluruh aktivitas tercatat di `~/.nova-companion/audit.jsonl` dengan redaksi token otomatis.

## Cara Menggunakan Setiap Hari (Praktis)

### Windows (Klik Ganda)
1. Klik ganda **`Start-NOVA-Companion.bat`** di folder `desktop-companion/`.
2. Companion otomatis berjalan di latar belakang (`127.0.0.1:47821`) dan **Pairing Token otomatis disalin ke clipboard**.
3. Pilih **`[1]`** untuk langsung membuka NOVA AI Web → buka **Agent Hub → Perangkat & PC** → tekan `Ctrl+V` → klik **Hubungkan & Uji**.
4. *(Opsional sekali saja)* Pilih **`[4]`** untuk membuat shortcut **"NOVA AI Companion"** di Desktop, atau jalankan `powershell -ExecutionPolicy Bypass -File Install-Windows-Shortcut.ps1 -AddStartup` agar otomatis aktif setiap menyalakan laptop.

### Terminal (Windows / macOS / Linux)
```bash
cd desktop-companion
npm run launch          # jalankan di latar belakang + salin token
npm run launch:open     # jalankan + salin token + buka NOVA AI Web
npm run status          # cek status Companion, Ollama & hardware
npm run doctor          # diagnostik kesehatan lingkungan lokal
npm run setup-ollama    # deteksi RAM/CPU, pilih & unduh model Ollama terbaik + uji offline
npm run stop            # hentikan Companion yang berjalan di latar belakang
```
Atau di Linux/macOS:
```bash
./start-nova-companion.sh start --open
./start-nova-companion.sh status
./start-nova-companion.sh stop
```
