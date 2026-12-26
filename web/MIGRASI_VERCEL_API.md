# Panduan Aktivasi Vercel API (`/api/zandila`) — Zandila AI

Database tokomu **tetap 100% di Google Sheets** (`Database Stok Legging`, `Database Stok Benang & Karet`, dan tab arsip nota). Yang dipindah ke **Vercel Serverless API** (`/api/zandila`) hanyalah jembatan bacanya dan koneksi langsung ke Gemini API, sehingga:

- **Bebas jeda cold start Apps Script** saat mulai obrolan suara live, cek stok, atau buka ringkasan dashboard.
- **Mode Suara Live** mengambil token langsung dari Vercel ke Gemini, dan membaca stok langsung dari Google Sheets API v4 (umumnya < 1 detik).
- **Fitur tulis / input transaksi & OCR nota** tetap otomatis diteruskan dengan aman ke Apps Script (`GAS_WEBAPP_URL`) melalui alur draf → pratinjau → konfirmasi pemilik.
- **Tanpa downtime**: sebelum kamu mengisi Environment Variables di Vercel, aplikasi web tetap lancar memakai sambungan Apps Script yang sekarang.

---

## Langkah 1 — Buat Kunci Google Service Account (Gratis, 1 Kali Saja)

Agar Vercel API bisa membaca Google Sheets milikmu secara langsung tanpa login manual:

1. Buka [Google Cloud Console](https://console.cloud.google.com/) dan pilih proyek (atau buat proyek baru, misal `zandila-sheets-api`).
2. Buka menu **APIs & Services → Library**, cari **Google Sheets API**, lalu klik **Enable**.
3. Buka menu **IAM & Admin → Service Accounts**, klik **Create Service Account**:
   - Nama: `zandila-reader` → klik **Create and Continue** → **Done**.
4. Klik email Service Account yang baru dibuat (contoh: `zandila-reader@...iam.gserviceaccount.com`), masuk ke tab **Keys → Add Key → Create new key → JSON → Create**. File `.json` akan terunduh.
5. **Penting!** Buka Google Sheets database Zandila kamu, klik tombol **Share / Bagikan** di kanan atas, tempel alamat `client_email` dari file JSON tadi, pilih izin **Viewer (Pelihat)**, lalu klik **Send / Bagikan**.

---

## Langkah 2 — Isi Environment Variables di Vercel

Buka **Vercel Dashboard → Proyek `zandilaai` → Settings → Environment Variables**, lalu tambahkan variabel berikut untuk environment **Production** (dan Preview jika perlu):

| Nama Variabel | Wajib? | Isi Nilai |
| --- | --- | --- |
| `GEMINI_API_KEY` | **Wajib** | API Key Gemini milikmu (sama dengan yang dipakai di Script Properties Apps Script). |
| `ZANDILA_SPREADSHEET_ID` | **Wajib** | ID atau URL lengkap Google Sheets database Zandila kamu. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | **Wajib** | Tempel seluruh isi file `.json` Service Account dari Langkah 1 (atau pisah menjadi `GOOGLE_SERVICE_ACCOUNT_EMAIL` + `GOOGLE_PRIVATE_KEY`). |
| `ZANDILA_WEB_TOKEN` | **Wajib (Pemilik)** | Token rahasia pemilik (minimal 12 karakter, bisa pakai token `znd_...` yang sudah ada agar sinkron dengan Apps Script). |
| `GAS_WEBAPP_URL` | **Disarankan** | URL Web App Apps Script `/exec` kamu saat ini — agar fitur **input transaksi / draf operator** dan **analisis foto/PDF nota** tetap aktif otomatis. |

> **Opsional:** Kamu juga bisa mengatur `GEMINI_CHAT_MODEL` (default `gemini-3.5-flash-lite`), `GEMINI_DEEP_MODEL` (default `gemini-3.8-flash`), atau `GEMINI_LIVE_MODEL`.

Setelah semua variabel tersimpan, klik **Deployments → Redeploy** pada deployment terbaru (atau jalankan `vercel --prod --yes` dari folder `web/`).

---

## Langkah 3 — Aktifkan di Aplikasi Web (1 Klik)

1. Cek status server dulu dengan membuka `https://zandilaai.vercel.app/api/zandila` di browser. Jika sudah siap, tampilannya akan menunjukkan:
   ```json
   {
     "ok": true,
     "engine": "vercel-api",
     "version": 36,
     "geminiDirect": true,
     "sheetsDirect": true,
     "gasFallback": true,
     "hasTokenConfigured": true
   }
   ```
2. Buka `https://zandilaai.vercel.app`, tekan **Ctrl + Shift + R** (atau muat ulang di HP).
3. Klik status server di kanan atas (**Sambungan server**), klik tombol **Pakai Vercel API** (otomatis mengisi `/api/zandila`), pastikan Token Pemilik terisi, lalu klik **Simpan & Sambungkan**.
4. *(Rekomendasi keamanan akhir)* Setelah semua berjalan lancar di `/api/zandila`, kamu boleh mengosongkan `token: ""` dan mengubah `apiUrl: "/api/zandila"` di [config.js](file:///c:/Users/LENOVO/Downloads/zandila-ai-business-pro/web/config.js) supaya perangkat baru otomatis langsung tersambung ke Vercel API tanpa mengekspos token pemilik di sisi publik.
