'use strict';

// Nova AI — 100% Pure Standalone Gemini AI Backend (Zero Database / Zero Google Sheets)
const crypto = require('crypto');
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

const MAX_BODY_BYTES = 9 * 1024 * 1024;
const ALLOWED_FNS = new Set([
  'pingWebZandila',
  'statusZandilaV36',
  'tanyaZandila',
  'suaraZandilaV36',
  'tokenSuaraLiveV36',
  'laporFeedbackV36'
]);

const PSIKOTES_RE = /\b(?:psikotes|psikotest|deret\s+angka|deret\s+huruf|deret|silogisme|analogi|sinonim|antonim|figural|spasial|tiu|tpa|cpns|bumn|snbt|utbk|latihan\s+soal|kerjakan\s+soal|pecahkan\s+soal|jawab\s+soal|soal\s+logika|soal\s+matematika|soal\s+hitung|hitung(?:lah|kan)?|berapakah\s+angka|angka\s+selanjutnya|pola\s+bilangan|peluang|persamaan|akar\s+kuadrat|logaritma|premis|kesimpulan|pilihan\s+ganda)\b/i;
const COMPLEX_RE = /\b(?:banding(?:kan)?|perbandingan|lebih\s+baik|prioritas|strategi|analisis|analisa|hitung(?:kan)?|selisih|kenapa|mengapa|bagaimana|solusi|rekomendasi|saran|mana\s+yang|duluan|prediksi|rencana|evaluasi|kesimpulan|kode|coding|program|arsitektur|debug|refactor|jelaskan|bedah)\b/i;
const BINARY_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'application/pdf']);
const TEXT_MIMES = new Set(['text/plain', 'text/csv', 'text/markdown', 'application/json', 'text/html', 'application/xml', 'text/xml']);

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
  const histRaw = Array.isArray(reqObj.recentHistory) ? reqObj.recentHistory.slice(-6) : [];
  const histLines = histRaw
    .filter(h => h && typeof h.text === 'string' && h.text.trim())
    .map(h => (h.role === 'user' ? 'Pengguna: ' : 'Nova AI: ') + h.text.replace(/\s+/g, ' ').trim().slice(0, 280));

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

  // Pure AI Text Chat / Psikotes Tutor / Deep Reasoning
  const isPsikotes = PSIKOTES_RE.test(q);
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
        : 'Pahami maksud pertanyaan dan konteks percakapan sebelumnya dengan tajam. Bantu pengguna untuk diskusi, analisis, penulisan, coding, ide, belajar, maupun pemecahan masalah secara jelas, terstruktur, dan langsung ke inti.');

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
    maxOutputTokens: isPsikotes ? 8192 : (complex ? 6144 : 4096)
  }, env, fetchImpl);

  return {
    ...baseMeta,
    general: true,
    title: isPsikotes ? 'Pembahasan Soal · Nova AI' : 'Nova AI',
    summary: g.text,
    narrative: g.text,
    headers: [],
    rows: [],
    totalRows: 0,
    routeMode: 'Nova AI · ' + g.model + ' (' + (Date.now() - t0) + ' ms)',
    source: isPsikotes ? 'Tutor Psikotes & Penalaran · Nova AI' : 'Nova AI · Gemini',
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
  try {
    let data;
    switch (fn) {
      case 'pingWebZandila':
        data = {
          ok: true,
          version: 36,
          engine: 'nova-ai',
          standaloneAI: true,
          nativeMode: geminiDirect,
          owner: false,
          geminiDirect,
          sheetsDirect: false,
          gasFallback: false
        };
        break;

      case 'statusZandilaV36': {
        const chatModel = cleanModelId(env.GEMINI_CHAT_MODEL || env.GEMINI_MODEL || DEFAULT_MODELS[0].id);
        const deepModel = cleanModelId(env.GEMINI_DEEP_MODEL || DEFAULT_MODELS[1].id);
        data = {
          version: 36,
          engine: 'nova-ai',
          standaloneAI: true,
          nativeMode: geminiDirect,
          session: crypto.randomUUID(),
          owner: false,
          operatorEnabled: false,
          allowed: false,
          ready: geminiDirect,
          geminiDirect,
          sheetsDirect: false,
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

      case 'tokenSuaraLiveV36':
        data = await mintLiveToken({ voice: args[0]?.voice, owner: false }, env, fetchImpl);
        break;

      case 'suaraZandilaV36':
        data = await synthesizeTts(args[0] || {}, env, fetchImpl);
        break;

      case 'laporFeedbackV36': {
        const fb = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) ? args[0] : {};
        const message = String(fb.message || '').trim().slice(0, 1200);
        if (!message) throw new Error('Isi laporan atau saran masih kosong.');
        data = { ok: true, id: 'FB-' + Date.now().toString(36).toUpperCase(), savedToSheet: false, localOnly: true };
        break;
      }

      case 'tanyaZandila': {
        const reqObj = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) ? args[0] : {};
        data = await handlePureChat(reqObj, env, fetchImpl);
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

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    res.statusCode = e.statusCode || 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: e.message || 'Permintaan tidak valid.' }));
    return;
  }

  const result = await handleRpc(body, process.env, fetch);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(result));
}

handler.handleRpc = handleRpc;
module.exports = handler;
