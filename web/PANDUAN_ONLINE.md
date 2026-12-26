# Panduan Menjalankan Zandila AI Web Online (Obrolan Suara Dua Arah)

Folder `web/` ini adalah **Zandila AI versi Web Mandiri** yang terhubung langsung ke **Google Sheets** melalui backend **Google Apps Script** milikmu. Karena berjalan di domain HTTPS sendiri (di luar sandbox iframe Google Apps Script), Chrome mengizinkan **mikrofon + obrolan suara dua arah penuh** baik di laptop maupun HP.

## Langkah 1 — Perbarui Backend Google Apps Script (Sekali Saja)
1. Buka editor Google Apps Script proyek Zandila AI milikmu.
2. Salin isi terbaru dari `Kode_V36.gs` ke `Kode.gs` (dan `Copilot_V36.html` ke `Copilot.html` bila ingin versi Apps Script tetap ikut terbaru).
3. Klik **Simpan** (`Ctrl+S`).
4. Pilih fungsi **`buatTokenWebZandila`** di dropdown atas editor, lalu klik **Jalankan**.
   - Lihat **Log eksekusi** di bagian bawah, lalu salin kode `TOKEN PEMILIK WEB: znd_...` (kode ini tersimpan di *Script Properties* sebagai `ZANDILA_WEB_TOKEN`).
   - Kalau suatu saat ingin mengganti token, cukup jalankan `resetTokenWebZandila()`.
5. Klik **Deploy → Kelola deployment → ikon pensil (Edit) → Versi: Versi baru → Deploy**.
   - Pastikan **Jalankan sebagai: Saya** dan **Yang memiliki akses: Siapa saja** (akses pemilik tetap terkunci aman oleh token `ZANDILA_WEB_TOKEN`; tanpa token hanya mendapat **Akses publik** baca-saja tanpa harga, nota, atau edit).
   - Salin **URL Aplikasi Web** yang berakhiran `/exec`.

## Langkah 2 — Online-kan Folder `web/` Gratis (Pilih Salah Satu)

### Opsi A: Cloudflare Pages (Paling Cepat — 1 Menit Drag & Drop, Tanpa GitHub)
1. Buka [dash.cloudflare.com](https://dash.cloudflare.com) → login gratis.
2. Masuk ke **Workers & Pages → Create → Pages → Direct Upload**.
3. Beri nama proyek (misalnya `zandila-ai`), lalu tarik & lepas (drag & drop) folder `web/` ini.
4. Klik **Deploy site** → langsung dapat link HTTPS seperti `https://zandila-ai.pages.dev`.

### Opsi B: Vercel (Gratis Selamanya)
1. Buka [vercel.com](https://vercel.com) → login gratis.
2. Bisa deploy via CLI (`npx vercel --prod` di dalam folder `web/`) atau upload folder `web/` ke repo GitHub pribadi lalu impor di Vercel.
3. Langsung dapat link HTTPS seperti `https://zandila-ai.vercel.app`.

### Opsi C: Coba Langsung di Laptop Toko (Tanpa Upload ke Mana-Mana)
Jalankan dari PowerShell di folder proyek:
```powershell
npx --yes serve web -l 4380
```
Lalu buka `http://localhost:4380` di Chrome (Chrome mengizinkan mikrofon penuh di `localhost` maupun HTTPS!).

## Langkah 3 — Sambungkan & Mulai Ngobrol Suara Dua Arah
1. Buka link Zandila AI Web di Chrome (laptop atau HP).
2. Klik tombol **Sambungkan server** di pojok kanan atas (atau di sidebar bawah).
3. Tempel **URL Web App** (`/exec`) dan **Token Pemilik Web** (`znd_...`), lalu klik **Simpan & Sambungkan**.
4. Status berubah menjadi **● Pemilik** dan ringkasan stok langsung muncul dari Google Sheets.
5. Klik ikon gelombang suara (**Obrolan Suara**) di sebelah kanan kolom ketik → izinkan mikrofon Chrome sekali saja → langsung bicara, misalnya:
   - *"Cek stok legging hitam berapa kodi?"*
   - *"Cek nota hari ini"*
   - *"Estimasi restock tujuh hari ke depan"*
   - Ketuk bola suara kapan saja untuk memotong jawaban Zandila dan langsung bicara lagi.

## Cara Kembali ke Versi Sebelumnya (Rollback)
- Di Google Apps Script: **Deploy → Kelola deployment → ikon pensil → pilih versi sebelumnya → Deploy**.
- Tidak ada rumus atau struktur Google Sheets yang diubah oleh upgrade ini.
