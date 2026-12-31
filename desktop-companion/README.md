# NOVA Desktop Companion

Modul pendamping lokal **NOVA AI** yang menghubungkan NOVA AI Web (`https://novaai-web-omega.vercel.app`) secara aman ke komputer Anda tanpa mengekspos perangkat ke internet.

## Prinsip Keamanan
- **Localhost-Only (`127.0.0.1:47821`)**: Tidak pernah bind ke `0.0.0.0` / internet publik.
- **Autentikasi Pairing Token**: Wajib header `X-Nova-Token` (disimpan lokal di `~/.nova-companion/token.secret`, dapat dicabut & dirotasi kapan saja).
- **Sandboxing Direktori**: Operasi file hanya diizinkan di dalam folder allowlist (default: `~/Documents/NovaWorkspace`). Path traversal (`..`) dan folder sistem/rahasia (`.ssh`, `.env`, `C:\Windows`, dll.) diblokir keras.
- **Analyze → Plan → Preview → Approval → Execute → Verify → Rollback**: Semua aksi sensitif (`files.write`, `files.delete`, `apps.open`, `scheduler.add`) wajib tiket persetujuan eksplisit dan membuat snapshot rollback otomatis.
- **Emergency Stop**: Tombol darurat menghentikan seluruh eksekusi & jadwal seketika.
- **Audit Log**: Seluruh aktivitas tercatat di `~/.nova-companion/audit.jsonl`.

## Cara Menjalankan
```bash
cd desktop-companion
npm start
```
1. Salin **Pairing Token** yang tampil di terminal.
2. Buka **NOVA AI Web** → klik tombol **Agent Hub** di sidebar → tab **Perangkat** → tempel Pairing Token → klik **Hubungkan**.
3. (Opsional) Jalankan **Ollama** (`ollama serve` & `ollama pull gemma3:4b`) agar NOVA AI dapat menjalankan mode **Hybrid Local/Cloud** dan **Offline Lokal**.
