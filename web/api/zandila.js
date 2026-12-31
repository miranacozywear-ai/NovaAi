'use strict';

// Nova AI + Zandila Dual-Mode Backend (Auto-detects Google Sheets DB when configured)
const crypto = require('crypto');
const { getServiceAccountConfig, readCatalog, appendFeedbackRow, readFeedbackRows } = require('../lib/sheets');
const { checkDistributedRateLimit, consumeAccountQuota, checkOptionalApiAccess } = require('../lib/guard');
const {
  TTS_VOICES,
  DEFAULT_MODELS,
  cleanModelId,
  getApiKey,
  mintLiveToken,
  synthesizeTts,
  generateText,
  generateMultimodal
} = require('../lib/gemini');
const { buildDashboard, queryInventoryDirect } = require('../lib/query');
const {
  buatDraftOperatorNative,
  draftAdminNative,
  tinjauOperatorNative,
  simpanOperatorNative,
  inspectSchemaNative,
  diagnoseZandilaNative
} = require('../lib/operator');

const MAX_BODY_BYTES = 9 * 1024 * 1024;
const ALLOWED_FNS = new Set([
  'pingWebZandila',
  'statusZandilaV36',
  'statusOperatorV8',
  'dashboardZandila',
  'tanyaZandila',
  'suaraZandilaV36',
  'tokenSuaraLiveV36',
  'laporFeedbackV36',
  'bacaFeedbackV36',
  'draftAdminV14',
  'buatDraftOperatorV8',
  'tinjauOperatorV8',
  'simpanOperatorV8',
  'inspectSchemaV19',
  'diagnoseZandilaV15'
]);
const DB_QUERY_RE = /\b(?:stok|stop|persediaan|gudang|legging|leging|lejing|shortpan|shortpen|tanktop|manset|singlet|celana|kaos|spandek|benang|karet|jarum|minyak|obras|jahit|jait|kodi|pcs|nota|faktur|invoice|sojun|daerah|mutasi|riwayat|barang\s+(?:[\w-]+\s+){0,3}(?:masuk|keluar)|restock|restok|habis|menipis|kosong|negatif|terlaris|terbanyak|omzet|snapshot|briefing\s+pagi|database|sheets|sheet|spreadsheet)\b/i;

function tokensMatch(a, b) {
  const ha = crypto.createHash('sha256').update('zweb:' + String(a || ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update('zweb:' + String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

const PSIKOTES_RE = /\b(?:psikotes|psikotest|deret\s+angka|deret\s+huruf|deret|silogisme|analogi|sinonim|antonim|figural|spasial|tiu|tpa|cpns|bumn|snbt|utbk|latihan\s+soal|kerjakan\s+soal|pecahkan\s+soal|jawab\s+soal|soal\s+logika|soal\s+matematika|soal\s+hitung|hitung(?:lah|kan)?|berapakah\s+angka|angka\s+selanjutnya|pola\s+bilangan|peluang|persamaan|akar\s+kuadrat|logaritma|premis|kesimpulan|pilihan\s+ganda)\b/i;
const COMPLEX_RE = /\b(?:banding(?:kan)?|perbandingan|lebih\s+baik|prioritas|strategi|analisis|analisa|hitung(?:kan)?|selisih|kenapa|mengapa|bagaimana|solusi|rekomendasi|saran|mana\s+yang|duluan|prediksi|rencana|evaluasi|kesimpulan|kode|coding|program|arsitektur|debug|refactor|jelaskan|bedah)\b/i;
const VISUAL_QUIZ_RE = /\b(?:format\s+gambar|soal\s+gambar|psikotes\w*\s+gambar|tes\s+gambar|figural|pola\s+gambar|bentuk\s+gambar|versi\s+gambar|pakai\s+gambar|pake\s+gambar|bergambar)\b/i;
const GIVE_QUIZ_RE = /\b(?:(?:kasih|beri(?:kan)?|buat(?:kan)?|bikinin|bikin|minta|mau|coba|latihan|tes|kuis|contoh)\s+(?:\d+\s+)?(?:soal\s+)?(?:psikotes|psikotest|tiu|tpa|logika|deret|figural)|^(?:soal\s+psikotes\w*|kuis\s+psikotes\w*|latihan\s+psikotes\w*)$)\b/i;
const WEB_SEARCH_RE = /\b(?:cari(?:kan)?\s+(?:di\s+)?(?:google|web|internet)|berita|terbaru|hari\s+ini|sekarang|tahun\s+202[56]|cuaca|kurs|harga\s+(?:emas|saham|btc|bitcoin|iphone|hp|laptop|mobil|motor)|jadwal|skor|klasemen|pemenang|siapa\s+(?:presiden|menteri|gubernur|ceo|juara)|info\s+web|website|situs|link\s+resmi|referensi\s+web)\b/i;
const BINARY_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'application/pdf']);
const TEXT_MIMES = new Set(['text/plain', 'text/csv', 'text/markdown', 'application/json', 'text/html', 'application/xml', 'text/xml']);

function sanitizeSvg(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/<svg[\s\S]*?<\/svg>/i);
  if (!m) return '';
  return m[0]
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

function parseJsonBlock(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1].trim() : s;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch (e) { return null; }
}

function fallbackVisualQuiz() {
  const wrap = inner => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  const dot = (cx, cy) => '<circle cx="' + cx + '" cy="' + cy + '" r="4.5" fill="currentColor" stroke="none"/>';
  return {
    type: 'visual',
    intro: 'Ini 4 soal psikotes figural (pola gambar). Klik pilihan A, B, C, atau D yang menurutmu benar:',
    items: [
      {
        title: 'Soal 1 · Rotasi Arah',
        sequence: [
          wrap('<path d="M32 48V16M20 28l12-12 12 12"/>'),
          wrap('<path d="M16 32h32M36 20l12 12-12 12"/>'),
          wrap('<path d="M32 16v32M20 36l12 12 12-12"/>'),
          '?'
        ],
        options: [
          { label: 'A', svg: wrap('<path d="M32 48V16M20 28l12-12 12 12"/>') },
          { label: 'B', svg: wrap('<path d="M16 32h32M36 20l12 12-12 12"/>') },
          { label: 'C', svg: wrap('<path d="M48 32H16M28 20L16 32l12 12"/>') },
          { label: 'D', svg: wrap('<path d="M20 44L44 20M28 20h16v16"/>') }
        ],
        answer: 'C',
        explanation: 'Panah berputar 90° searah jarum jam di setiap langkah: Atas → Kanan → Bawah → Kiri (C).'
      },
      {
        title: 'Soal 2 · Penambahan Sisi',
        sequence: [
          wrap('<polygon points="32,12 52,48 12,48"/>'),
          wrap('<polygon points="32,10 54,32 32,54 10,32"/>'),
          wrap('<polygon points="32,11 52,26 44,50 20,50 12,26"/>'),
          '?'
        ],
        options: [
          { label: 'A', svg: wrap('<polygon points="32,10 48,16 54,32 48,48 32,54 16,48 10,32 16,16"/>') },
          { label: 'B', svg: wrap('<polygon points="32,10 51,21 51,43 32,54 13,43 13,21"/>') },
          { label: 'C', svg: wrap('<rect x="16" y="16" width="32" height="32"/>') },
          { label: 'D', svg: wrap('<circle cx="32" cy="32" r="20"/>') }
        ],
        answer: 'B',
        explanation: 'Jumlah sisi bangun bertambah +1 tiap langkah: 3 sisi (segitiga) → 4 sisi (belah ketupat) → 5 sisi (segilima) → 6 sisi / segienam (B).'
      },
      {
        title: 'Soal 3 · Deret Titik',
        sequence: [
          wrap(dot(18, 18)),
          wrap(dot(18, 18) + dot(32, 18) + dot(46, 18)),
          wrap(dot(18, 18) + dot(32, 18) + dot(46, 18) + dot(18, 34) + dot(32, 34)),
          '?'
        ],
        options: [
          { label: 'A', svg: wrap(dot(18, 18) + dot(32, 18) + dot(46, 18) + dot(18, 34) + dot(32, 34) + dot(46, 34)) },
          { label: 'B', svg: wrap(dot(18, 16) + dot(32, 16) + dot(46, 16) + dot(18, 32) + dot(32, 32) + dot(46, 32) + dot(18, 48) + dot(32, 48)) },
          { label: 'C', svg: wrap(dot(18, 16) + dot(32, 16) + dot(46, 16) + dot(18, 32) + dot(32, 32) + dot(46, 32) + dot(18, 48) + dot(32, 48) + dot(46, 48)) },
          { label: 'D', svg: wrap(dot(18, 16) + dot(32, 16) + dot(46, 16) + dot(18, 32) + dot(32, 32) + dot(46, 32) + dot(18, 48)) }
        ],
        answer: 'D',
        explanation: 'Jumlah titik selalu bertambah +2 (bilangan ganjil): 1 → 3 → 5 → 7 titik (D).'
      },
      {
        title: 'Soal 4 · Pergeseran Titik Sudut',
        sequence: [
          wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(22, 22)),
          wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(42, 22)),
          wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(42, 42)),
          '?'
        ],
        options: [
          { label: 'A', svg: wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(22, 42)) },
          { label: 'B', svg: wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(22, 22)) },
          { label: 'C', svg: wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(32, 32)) },
          { label: 'D', svg: wrap('<rect x="12" y="12" width="40" height="40" rx="4"/>' + dot(42, 22)) }
        ],
        answer: 'A',
        explanation: 'Titik di dalam kotak berpindah searah jarum jam ke tiap sudut: Kiri-Atas → Kanan-Atas → Kanan-Bawah → Kiri-Bawah (A).'
      }
    ]
  };
}

function isCreatorQuestion(q) {
  const s = String(q || '').trim().toLowerCase().replace(/[!?.,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  if (/\b(?:adam putra aryadi|adam aryadi)\b/.test(s) && /\b(?:siapa|profil|foto|gambar|kenal|developer|pembuat|creator|tentang)\b/.test(s)) return true;
  if (/\b(?:penciptamu|pembuatmu|membuatmu|menciptakanmu|mengembangkanmu|developermu|kreatormu)\b/.test(s)) return true;
  const target = /\b(?:nova|copilot|chatbot|ai|sistem|aplikasi|asisten|kamu|anda|lu|lo|ente|you|your|this)\b|\b(?:sistemmu|aimu|aplikasimu|chatbotmu)\b/.test(s);
  const creator = /\b(?:siapa|who|profil|foto|gambar|tunjuk\w*|lihat\w*|kenal\w*|tentang|about|nama)\b/.test(s) && /\b(?:buat\w*|membuat\w*|dibuat\w*|bikin\w*|cipta\w*|menciptakan\w*|mengembangkan\w*|dikembangkan\w*|pencipta\w*|pembuat\w*|kembang\w*|pengembang\w*|merancang|rancang\w*|creator|developer\w*|programmer|founder|created|made|built|developed)\b/.test(s);
  if (target && creator) return true;
  if (/^(?:siapa(?: sih)? (?:yang )?(?:buat|bikin|ciptain|membuat)|siapa (?:pembuat|pencipta|developer|creator)(?:nya)?|(?:foto|profil|gambar) (?:pembuat|pencipta|developer|creator)(?:nya)?)(?: ya)?$/.test(s)) return true;
  return false;
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Permintaan web tidak valid atau terlalu besar.'), { statusCode: 400 });
    }
    return JSON.parse(raw);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Ukuran permintaan melebihi batas 9 MB.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw Object.assign(new Error('Isi permintaan kosong.'), { statusCode: 400 });
  return JSON.parse(raw);
}

function buildAttachmentParts(attachment) {
  const files = Array.isArray(attachment?.files)
    ? attachment.files
    : (attachment && typeof attachment === 'object' ? [attachment] : []);
  if (!files.length || files.length > 5) throw new Error('Maksimal 5 file lampiran.');
  const parts = [];
  let totalSize = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || typeof f !== 'object') continue;
    totalSize += (typeof f.data === 'string' ? f.data.length : 0) + 3 * (typeof f.text === 'string' ? f.text.length : 0);
    if (totalSize > 8000000) throw new Error('Gabungan ukuran lampiran melebihi 8 MB.');
    const name = String(f.name || ('file_' + (i + 1))).slice(0, 120);
    const mime = String(f.mime || f.mimeType || f.type || '').trim().toLowerCase();
    parts.push({ text: 'FILE ' + (i + 1) + ': ' + name });
    if (TEXT_MIMES.has(mime) && typeof f.text === 'string') {
      parts.push({ text: f.text.slice(0, 120000) });
    } else if (BINARY_MIMES.has(mime) && typeof f.data === 'string' && f.data.trim()) {
      const cleanB64 = f.data.replace(/^data:[^;]+;base64,/i, '').trim();
      parts.push({ inlineData: { mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime, data: cleanB64 } });
    } else if (typeof f.text === 'string' && f.text.trim()) {
      parts.push({ text: f.text.slice(0, 120000) });
    } else {
      throw new Error('Jenis file "' + name + '" (' + (mime || 'tidak dikenal') + ') belum didukung.');
    }
  }
  return parts;
}

async function handlePureChat(reqObj, env, fetchImpl) {
  const t0 = Date.now();
  const q = String(reqObj.question || '').trim();
  const voiceMode = reqObj.voiceMode === true;
  const baseMeta = {
    requestId: reqObj.requestId || '',
    conversationId: reqObj.conversationId || '',
    revision: Number.isSafeInteger(reqObj.revision) ? reqObj.revision : 0
  };

  if (isCreatorQuestion(q)) {
    const msg = 'Nova AI dikembangkan oleh Adam Putra Aryadi.';
    return {
      ...baseMeta,
      general: true,
      title: 'Dibuat oleh Adam Putra Aryadi',
      summary: msg,
      narrative: msg,
      headers: [],
      rows: [],
      totalRows: 0,
      creator: { name: 'Adam Putra Aryadi', role: 'Creator of Nova AI' },
      routeMode: 'Nova AI · profil resmi',
      source: 'Profil Pembuat Nova AI'
    };
  }

  if (!getApiKey(env)) {
    throw new Error('GEMINI_API_KEY belum diatur di Vercel Environment Variables.');
  }

  const memNote = typeof reqObj.storeMemory === 'string' ? reqObj.storeMemory.trim().slice(0, 800) : '';
  const histRaw = Array.isArray(reqObj.recentHistory) ? reqObj.recentHistory.slice(-10) : [];
  const histLines = histRaw
    .filter(h => h && typeof h.text === 'string' && h.text.trim())
    .map(h => (h.role === 'user' ? 'Pengguna: ' : 'Nova AI: ') + h.text.replace(/\s+/g, ' ').trim().slice(0, 800));

  // Image / PDF / File Vision Analysis
  if (reqObj.attachment) {
    const attParts = buildAttachmentParts(reqObj.attachment);
    const promptText = [
      memNote ? ('Catatan preferensi pengguna:\n' + memNote) : '',
      histLines.length ? ('Konteks singkat percakapan terakhir:\n' + histLines.join('\n')) : '',
      'Permintaan pengguna: ' + (q || 'Analisis dan jelaskan isi lampiran ini secara jelas dan terstruktur.')
    ].filter(Boolean).join('\n\n');
    const g = await generateMultimodal({
      system: 'Kamu adalah Nova AI, asisten AI multimodal cerdas dalam bahasa Indonesia. Analisis gambar, dokumen, soal, kode, atau file yang dilampirkan secara akurat, terstruktur, dan langsung ke inti. Jika gambar menampilkan soal psikotes/matematika/logika, bedah langkah demi langkah lalu berikan jawaban akhir yang tepat.',
      parts: [...attParts, { text: promptText }],
      modelId: reqObj.modelId,
      thinking: reqObj.thinking || 'medium',
      maxOutputTokens: 2500
    }, env, fetchImpl);
    return {
      ...baseMeta,
      general: true,
      attachmentAnswer: true,
      title: 'Analisis Lampiran · Nova AI',
      summary: g.text,
      narrative: g.text,
      headers: [],
      rows: [],
      totalRows: 0,
      routeMode: 'Nova AI · ' + g.model + ' (' + (Date.now() - t0) + ' ms)',
      source: 'Vision & Dokumen · Nova AI',
      explain: { models: g.attempts, ms: Date.now() - t0, engine: 'nova-ai' }
    };
  }

  // Pure AI Text Chat / Interactive Psikotes (Text & Visual SVG) / Google Search Grounding
  const histCombined = histLines.join(' ');
  const histHasQuiz = /\b(?:psikotes|psikotest|soal|kuis|deret|figural)\b/i.test(histCombined);
  const wantsVisualQuiz = !voiceMode && (VISUAL_QUIZ_RE.test(q) || (/^(?:format\s+)?gambar(?:\s+dong|\s+aja|\s+ya)?$/i.test(q) && histHasQuiz));
  const wantsTextQuiz = !voiceMode && !wantsVisualQuiz && GIVE_QUIZ_RE.test(q) && q.length < 120;

  if (wantsVisualQuiz) {
    let quiz = null;
    try {
      const vg = await generateText({
        system: 'Kamu generator soal psikotes FIGURAL (pola gambar) berbahasa Indonesia. Balas HANYA dengan JSON valid tanpa teks lain di luar JSON.\n' +
          'Format JSON wajib:\n' +
          '{"intro":"Ini 4 soal gambar figural, klik pilihan yang menurutmu benar.","items":[{"title":"Soal 1 · Nama Pola","sequence":["<svg viewBox=\\"0 0 64 64\\" fill=\\"none\\" stroke=\\"currentColor\\" stroke-width=\\"3.2\\" stroke-linecap=\\"round\\" stroke-linejoin=\\"round\\">...</svg>","<svg ...>...</svg>","<svg ...>...</svg>","?"],"options":[{"label":"A","svg":"<svg ...>...</svg>"},{"label":"B","svg":"..."},{"label":"C","svg":"..."},{"label":"D","svg":"..."}],"answer":"C","explanation":"Penjelasan pola singkat dan jelas."}]}\n' +
          'ATURAN KETAT: Buat tepat 4 soal beragam (rotasi panah/bentuk, penambahan sisi poligon, deret titik, pergeseran posisi di dalam kotak). Semua SVG wajib memakai viewBox="0 0 64 64", stroke="currentColor" (atau fill="currentColor" untuk titik), tanpa warna hardcoded, tanpa tag <text>, dan pastikan pola 100% konsisten dengan kunci jawaban.',
        prompt: 'Buatkan 4 soal psikotes figural (pola gambar) baru yang rapi dan bervariasi. Permintaan pengguna: ' + q,
        modelId: reqObj.modelId,
        thinking: 'medium',
        maxOutputTokens: 6144
      }, env, fetchImpl);
      const parsed = parseJsonBlock(vg.text);
      if (parsed && Array.isArray(parsed.items) && parsed.items.length >= 2) {
        const cleanItems = parsed.items.slice(0, 5).map((it, idx) => {
          const seq = Array.isArray(it.sequence) ? it.sequence.map(s => String(s).trim() === '?' ? '?' : sanitizeSvg(s)).filter(Boolean) : [];
          const opts = Array.isArray(it.options) ? it.options.slice(0, 4).map((o, oi) => ({
            label: String(o.label || ['A', 'B', 'C', 'D'][oi]),
            svg: sanitizeSvg(o.svg)
          })).filter(o => o.svg) : [];
          if (seq.length < 3 || opts.length < 4) return null;
          return {
            title: String(it.title || ('Soal ' + (idx + 1))),
            sequence: seq,
            options: opts,
            answer: String(it.answer || 'A').trim().toUpperCase().slice(0, 1),
            explanation: String(it.explanation || '').trim()
          };
        }).filter(Boolean);
        if (cleanItems.length >= 2) {
          quiz = { type: 'visual', intro: String(parsed.intro || 'Ini 4 soal gambar figural, klik pilihan yang menurutmu benar.'), items: cleanItems };
        }
      }
    } catch (e) {}
    if (!quiz) quiz = fallbackVisualQuiz();
    return {
      ...baseMeta,
      general: true,
      title: 'Latihan Psikotes Gambar · Nova AI',
      summary: quiz.intro,
      narrative: quiz.intro,
      interactiveQuiz: quiz,
      headers: [],
      rows: [],
      totalRows: 0,
      routeMode: 'Nova AI · Psikotes Gambar (' + (Date.now() - t0) + ' ms)',
      source: 'Latihan Psikotes Figural · Nova AI'
    };
  }

  if (wantsTextQuiz) {
    try {
      const tg = await generateText({
        system: 'Kamu generator kuis psikotes interaktif berbahasa Indonesia. Balas HANYA dengan JSON valid tanpa teks lain di luar JSON.\n' +
          'Format JSON wajib:\n' +
          '{"intro":"Ini latihan psikotes umum. Pilih jawabanmu di tiap soal.","items":[{"category":"Deret Angka","question":"Lanjutkan deret: 2, 4, 8, 14, 22, ...","options":["34","32","30","36"],"answerIndex":1,"explanation":"Selisih bertambah +2 tiap langkah: +2, +4, +6, +8, lalu +10 -> 22 + 10 = 32."}]}\n' +
          'ATURAN KETAT: Buat tepat 7 soal bervariasi (Deret Angka, Sinonim, Antonim, Analogi, Hitungan Cepat, Silogisme, Logika Analitis). Verifikasi ulang semua hitungan sebelum menentukan answerIndex (0..3).',
        prompt: 'Buatkan 7 soal psikotes latihan baru sesuai permintaan: ' + q,
        modelId: reqObj.modelId,
        thinking: 'high',
        maxOutputTokens: 6144
      }, env, fetchImpl);
      const parsed = parseJsonBlock(tg.text);
      if (parsed && Array.isArray(parsed.items) && parsed.items.length >= 3) {
        const cleanItems = parsed.items.slice(0, 10).map(it => {
          const opts = Array.isArray(it.options) ? it.options.map(x => String(x || '').trim()).filter(Boolean).slice(0, 4) : [];
          const ans = Number(it.answerIndex);
          if (!it.question || opts.length < 2 || !Number.isInteger(ans) || ans < 0 || ans >= opts.length) return null;
          return {
            category: String(it.category || 'Psikotes').trim(),
            question: String(it.question).trim(),
            options: opts,
            answerIndex: ans,
            explanation: String(it.explanation || '').trim()
          };
        }).filter(Boolean);
        if (cleanItems.length >= 3) {
          const intro = String(parsed.intro || 'Ini latihan psikotes umum. Pilih jawabanmu di tiap soal.');
          return {
            ...baseMeta,
            general: true,
            title: 'Kuis Psikotes Interaktif · Nova AI',
            summary: intro,
            narrative: intro,
            interactiveQuiz: { type: 'text', intro, items: cleanItems },
            headers: [],
            rows: [],
            totalRows: 0,
            routeMode: 'Nova AI · ' + tg.model + ' (' + (Date.now() - t0) + ' ms)',
            source: 'Kuis & Kartu Flash · Nova AI',
            explain: { models: tg.attempts, ms: Date.now() - t0, engine: 'nova-ai' }
          };
        }
      }
    } catch (e) {}
  }

  const isPsikotes = PSIKOTES_RE.test(q);
  const wantsWebSearch = !isPsikotes && WEB_SEARCH_RE.test(q);
  const complex = isPsikotes || COMPLEX_RE.test(q);
  // Keep systemInstruction 100% static so Gemini implicit KV prefix cache hits consistently.
  const sysPrompt = isPsikotes
    ? 'Kamu adalah Nova AI, tutor ahli psikotes, TPA/TIU, logika analitis, deret angka/huruf, silogisme, verbal, dan matematika dalam bahasa Indonesia. ' +
      'ATURAN WAJIB: (1) Bedah pola/rumus/premis soal secara langkah demi langkah dan verifikasi ulang semua hitunganmu sebelum menyimpulkan. ' +
      '(2) Tulis jawaban akhir yang paling tepat secara tegas. ' +
      '(3) Jelaskan singkat mengapa jawaban itu benar (dan kenapa opsi pengecoh salah bila ada pilihan ganda). ' +
      '(4) Tutup dengan 1 tips cepat agar pengguna bisa mengerjakan soal serupa sendiri saat latihan.'
    : 'Kamu adalah Nova AI, asisten AI pribadi yang cerdas, modern, dan memiliki penalaran logis tajam dalam bahasa Indonesia. ' +
      (voiceMode
        ? (complex ? 'Pecah masalah langkah demi langkah secara ringkas, beri alasan logis yang konkret dan saran paling tepat dalam 3-4 kalimat padat.' : 'Jawab langsung dalam 1-2 kalimat singkat yang natural tanpa menawarkan daftar menu.')
        : 'Pahami maksud pertanyaan dan konteks percakapan sebelumnya dengan tajam. Bantu pengguna untuk diskusi, analisis, penulisan, coding, ide, belajar, maupun pemecahan masalah secara jelas, terstruktur, dan langsung ke inti. Jika informasi berasal dari pencarian web Google, sajikan ringkasan fakta terbaru dengan rapi dan akurat.');

  const userPrompt = [
    memNote ? ('Catatan preferensi pengguna:\n' + memNote) : '',
    histLines.length ? ('Konteks singkat percakapan terakhir:\n' + histLines.join('\n')) : '',
    (histLines.length || memNote) ? ('Pertanyaan terbaru:\n' + (q || 'Halo')) : (q || 'Halo')
  ].filter(Boolean).join('\n\n');

  const g = await generateText({
    system: sysPrompt,
    prompt: userPrompt,
    modelId: reqObj.modelId,
    thinking: isPsikotes ? 'high' : (complex ? (reqObj.thinking || 'medium') : (reqObj.thinking || 'low')),
    maxOutputTokens: isPsikotes ? 8192 : (complex ? 6144 : 4096),
    useSearch: wantsWebSearch
  }, env, fetchImpl);

  return {
    ...baseMeta,
    general: true,
    title: isPsikotes ? 'Pembahasan Soal · Nova AI' : 'Nova AI',
    summary: g.text,
    narrative: g.text,
    webLinks: Array.isArray(g.webLinks) && g.webLinks.length ? g.webLinks : undefined,
    headers: [],
    rows: [],
    totalRows: 0,
    routeMode: 'Nova AI · ' + g.model + (wantsWebSearch ? ' · Google Search' : '') + ' (' + (Date.now() - t0) + ' ms)',
    source: isPsikotes ? 'Tutor Psikotes & Penalaran · Nova AI' : (wantsWebSearch ? 'Pencarian Web Google · Nova AI' : 'Nova AI · Gemini'),
    explain: { models: g.attempts, ms: Date.now() - t0, engine: 'nova-ai' }
  };
}

async function handleRpc(body, env = process.env, fetchImpl = fetch) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Struktur permintaan tidak valid.' };
  }
  const fn = String(body.fn || '').trim();
  const args = Array.isArray(body.args) ? body.args : [];
  if (!ALLOWED_FNS.has(fn)) {
    return { ok: false, error: 'Endpoint tidak dikenali.' };
  }

  const geminiDirect = Boolean(getApiKey(env));
  const sheetsDirect = getServiceAccountConfig(env).configured;
  const expectedToken = String(env.ZANDILA_WEB_TOKEN || '').trim();
  const reqToken = String(body.token || '').trim();
  const isOwner = Boolean(expectedToken && reqToken && tokensMatch(reqToken, expectedToken));
  try {
    let data;
    switch (fn) {
      case 'pingWebZandila':
        data = {
          ok: true,
          version: 36,
          engine: sheetsDirect ? 'vercel-api' : 'nova-ai',
          standaloneAI: !sheetsDirect,
          nativeMode: geminiDirect || sheetsDirect,
          owner: isOwner,
          geminiDirect,
          sheetsDirect,
          gasFallback: false
        };
        break;

      case 'statusZandilaV36':
      case 'statusOperatorV8': {
        const chatModel = cleanModelId(env.GEMINI_CHAT_MODEL || env.GEMINI_MODEL || DEFAULT_MODELS[0].id);
        const deepModel = cleanModelId(env.GEMINI_DEEP_MODEL || DEFAULT_MODELS[1].id);
        const operatorEnabled = isOwner && sheetsDirect;
        data = {
          version: 36,
          engine: sheetsDirect ? 'vercel-api' : 'nova-ai',
          standaloneAI: !sheetsDirect,
          nativeMode: geminiDirect || sheetsDirect,
          session: crypto.randomUUID(),
          owner: isOwner,
          operatorEnabled,
          allowed: operatorEnabled,
          ready: geminiDirect || sheetsDirect,
          geminiDirect,
          sheetsDirect,
          gasFallback: false,
          models: DEFAULT_MODELS,
          defaultModel: chatModel,
          chatModel,
          deepModel,
          thinkingLevels: ['low', 'medium', 'high', 'max'],
          ttsVoices: TTS_VOICES
        };
        break;
      }

      case 'dashboardZandila': {
        if (!sheetsDirect) throw new Error('Database Google Sheets tidak aktif pada proyek ini.');
        const catalog = await readCatalog(env, fetchImpl);
        data = buildDashboard(catalog);
        break;
      }

      case 'tokenSuaraLiveV36':
        data = await mintLiveToken({ voice: args[0]?.voice, owner: isOwner }, env, fetchImpl);
        break;

      case 'suaraZandilaV36':
        data = await synthesizeTts(args[0] || {}, env, fetchImpl);
        break;

      case 'laporFeedbackV36': {
        const fb = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) ? args[0] : {};
        const message = String(fb.message || '').trim().slice(0, 1200);
        if (!message) throw new Error('Isi laporan atau saran masih kosong.');
        const entry = {
          id: 'FB-' + Date.now().toString(36).toUpperCase(),
          category: String(fb.category || 'Bug / Error').trim().slice(0, 40),
          message,
          context: String(fb.context || '').trim().slice(0, 500),
          device: String(fb.device || '').trim().slice(0, 120)
        };
        if (sheetsDirect) {
          const saved = await appendFeedbackRow(entry, env, fetchImpl);
          data = { ok: true, id: entry.id, ...saved };
        } else {
          data = { ok: true, id: entry.id, savedToSheet: false, localOnly: true };
        }
        break;
      }

      case 'bacaFeedbackV36': {
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        const fbReq = (args[0] && typeof args[0] === 'object') ? args[0] : {};
        data = await readFeedbackRows(fbReq.limit || 50, env, fetchImpl);
        break;
      }

      case 'draftAdminV14':
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        data = await draftAdminNative(args[0] || {}, env, fetchImpl);
        break;

      case 'buatDraftOperatorV8':
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        data = await buatDraftOperatorNative(args[0] || {}, env, fetchImpl);
        break;

      case 'tinjauOperatorV8':
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        data = await tinjauOperatorNative(args[0] || {}, env, fetchImpl);
        break;

      case 'simpanOperatorV8':
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        data = await simpanOperatorNative(args[0] || {}, env, fetchImpl);
        break;

      case 'inspectSchemaV19':
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        data = await inspectSchemaNative(env, fetchImpl);
        break;

      case 'diagnoseZandilaV15':
        if (!isOwner || !sheetsDirect) return { ok: false, authError: true, error: 'Akses ditolak.' };
        data = await diagnoseZandilaNative(env, fetchImpl);
        break;

      case 'tanyaZandila': {
        const reqObj = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) ? args[0] : {};
        const qStr = String(reqObj.question || '').trim();
        const isVisualOrTextQuiz = VISUAL_QUIZ_RE.test(qStr) || (GIVE_QUIZ_RE.test(qStr) && qStr.length < 120);
        if (sheetsDirect && !reqObj.attachment && !isVisualOrTextQuiz && DB_QUERY_RE.test(qStr)) {
          data = await queryInventoryDirect(reqObj, isOwner, env, fetchImpl);
        } else {
          data = await handlePureChat(reqObj, env, fetchImpl);
        }
        break;
      }

      default:
        return { ok: false, error: 'Endpoint tidak dikenali.' };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err || 'Terjadi kesalahan pada server Nova AI.') };
  }
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (method === 'GET') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      ok: true,
      name: 'Nova AI',
      engine: 'nova-ai',
      standaloneAI: true,
      databaseAccess: false,
      geminiDirect: Boolean(getApiKey(process.env))
    }));
    return;
  }
  if (method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Metode HTTP tidak didukung.' }));
    return;
  }

  const access = checkOptionalApiAccess(req, process.env);
  if (!access.ok) {
    res.statusCode = access.statusCode || 401;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, failClosed: Boolean(access.failClosed), error: access.error }));
    return;
  }

  const rl = await checkDistributedRateLimit(req, { scope: 'zandila', limit: 45, windowSec: 60, userId: access.userId }, process.env);
  if (!rl.allowed) {
    res.statusCode = rl.failClosed ? 503 : 429;
    if (rl.retryAfterSec) res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: rl.error || 'Terlalu banyak permintaan dalam 1 menit. Tunggu beberapa detik.' }));
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    res.statusCode = e.statusCode || 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: e.message || 'Permintaan tidak valid.' }));
    return;
  }

  if (body && (body.fn === 'tanyaZandila' || body.fn === 'suaraZandilaV36' || body.fn === 'tokenSuaraLiveV36')) {
    const quota = await consumeAccountQuota(req, { userId: access.userId, estimatedTokens: 2000 }, process.env);
    if (!quota.allowed) {
      res.statusCode = quota.failClosed ? 503 : 429;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: quota.error, quota }));
      return;
    }
  }

  const result = await handleRpc(body, process.env, fetch);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(result));
}

handler.handleRpc = handleRpc;
module.exports = handler;
