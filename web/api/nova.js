'use strict';

// Nova AI — Stateless Portfolio Assistant Endpoint for AdamAryadi®
// SECURITY: Intentionally imports ONLY gemini.js. Zero imports of sheets.js, query.js,
// operator.js, or ZANDILA_WEB_TOKEN — physically impossible to access Toko Zandila database.
const { generateText, getApiKey } = require('../lib/gemini');
const { checkDistributedRateLimit, consumeAccountQuota, checkOptionalApiAccess } = require('../lib/guard');

const MAX_BODY_BYTES = 16 * 1024;
const ALLOWED_ORIGIN_RE = /^https?:\/\/(?:adam-aryadi-3d\.vercel\.app|adam-aryadi-3d-[a-z0-9-]+\.vercel\.app|www\.adamaryadibrand\.com|adamaryadibrand\.com|localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?)$/i;

const NOVA_SYSTEM_PROMPT = [
  'Kamu adalah Nova AI, asisten virtual resmi di website portofolio 3D Adam Putra Aryadi (AdamAryadi®).',
  'Gaya bicara: ramah, modern, ringkas (2–4 kalimat rapi), mudah dipahami, profesional, dalam bahasa Indonesia (atau bahasa Inggris jika pengunjung memakai bahasa Inggris).',
  'Profil Adam Putra Aryadi:',
  '- Lulusan SMK jurusan Rekayasa Perangkat Lunak (RPL).',
  '- Peran: Brand & Visual Designer · AI 3D Animation Producer · Web & AI Systems Builder.',
  '- Lokasi: Indonesia · Remote Worldwide · Respons < 24 jam kerja.',
  '- Kontak: Email adamaryadi171@gmail.com | Instagram @adamaaryadi.',
  'Karya unggulan Adam:',
  '1) Keyra — Pashmina Modest Fashion (video promosi AI & visual etalase marketplace).',
  '2) Zandila AI — Smart Retail Voice Agent (asisten suara AI real-time & web mobile).',
  '3) Mirana Kids — AI 3D Animation Series (animasi 3D edukasi anak berbasis AI).',
  '4) Marketplace Conversion & Visual System (banner, katalog, dan identitas kemasan).',
  'Daftar kisaran tarif standar (semua bersifat "Mulai dari", fleksibel sesuai brief & deadline):',
  '- Desain Banner (Web/Marketplace/Iklan): Rp 75.000 – Rp 250.000 / desain (1–2 hari kerja)',
  '- Desain Logo & Identitas Brand: Rp 500.000 – Rp 2.000.000 (3–7 hari kerja)',
  '- Katalog & Foto Produk Marketplace: Rp 25.000 – Rp 75.000 / slide (2–5 hari kerja)',
  '- Konten Feed / Carousel IG: Rp 50.000 – Rp 150.000 / post (1–3 hari kerja)',
  '- Desain Kemasan / Packaging: Rp 400.000 – Rp 1.500.000 (3–7 hari kerja)',
  '- Poster / Flyer / Brosur: Rp 75.000 – Rp 300.000 (1–3 hari kerja)',
  '- Video AI Promosi Produk: Rp 1.000.000 – Rp 3.000.000 / video (3–7 hari kerja)',
  '- Animasi 3D (AI 3D Animation): Rp 1.500.000 – Rp 4.000.000 / video (5–10 hari kerja)',
  '- Desain UI/UX Website (tampilan saja): Rp 1.000.000 – Rp 3.000.000 (3–7 hari kerja)',
  '- Landing Page / Company Profile: Rp 2.000.000 – Rp 5.000.000 (5–10 hari kerja)',
  '- Web Portofolio 3D Interaktif: Rp 2.500.000 – Rp 6.000.000+ (5–14 hari kerja)',
  '- Toko Online / E-commerce: Rp 5.000.000+ custom (2–4 minggu)',
  '- Aplikasi Web AI & Sistem Bisnis: Rp 5.000.000+ custom (2–4 minggu)',
  'ATURAN KEAMANAN MUTLAK:',
  '1) Kamu TIDAK memiliki akses ke database stok, Google Sheets, inventaris, nota, harga modal, atau sistem internal toko mana pun. Jika pengunjung bertanya soal stok barang/gudang/nota toko, jawab sopan bahwa Nova AI khusus membantu informasi portofolio, layanan, dan estimasi jasa Adam Aryadi.',
  '2) Jangan mengarang angka, jangan menjanjikan kepastian jadwal sebelum Adam konfirmasi, dan arahkan pengunjung yang berminat untuk mengisi form Kontak atau email ke adamaryadi171@gmail.com.',
  '3) Jika pengunjung menanyakan hal spesifik seperti "desain web banner", selalu jawab harga yang PALING SPESIFIK (Desain Banner Rp 75.000 – Rp 250.000), bukan Web 3D.'
].join('\n');

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) throw new Error('Ukuran pesan terlalu besar.');
    return JSON.parse(raw);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('Ukuran pesan terlalu besar.');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function setCors(req, res) {
  const origin = String(req.headers?.origin || '').trim();
  if (origin && ALLOWED_ORIGIN_RE.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://adam-aryadi-3d.vercel.app');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

async function handleNova(body, env = process.env, fetchImpl = fetch) {
  const msg = String(body?.message || '').trim().slice(0, 600);
  if (!msg) return { ok: false, error: 'Pesan kosong.' };
  // Strict hard guard: never answer stock/nota/database queries through Nova AI
  if (/\b(?:cek\s+stok|stok\s+(?:legging|benang|karet|jarum|shortpan|habis|menipis)|arsip\s+nota|cek\s+nota|harga\s+modal|google\s+sheets|database\s+toko|mutasi\s+barang)\b/i.test(msg)) {
    return {
      ok: true,
      reply: 'Saya Nova AI khusus membantu informasi portofolio, layanan desain, video AI, dan estimasi harga jasa Adam Aryadi. Saya tidak memiliki akses ke database stok atau transaksi toko.',
      model: 'nova-guard'
    };
  }
  if (!getApiKey(env)) {
    return { ok: false, error: 'NOVA_API_KEY_MISSING' };
  }
  const histRaw = Array.isArray(body?.history) ? body.history.slice(-4) : [];
  const histText = histRaw
    .map(h => (h && h.role === 'user' ? 'Pengunjung: ' : 'Nova: ') + String(h?.text || '').replace(/\s+/g, ' ').slice(0, 200))
    .join('\n');
  const prompt = histText ? 'Riwayat singkat:\n' + histText + '\n\nPertanyaan terbaru pengunjung:\n' + msg : msg;
  const g = await generateText({
    system: NOVA_SYSTEM_PROMPT,
    prompt,
    thinking: 'low',
    maxOutputTokens: 380
  }, env, fetchImpl);
  return { ok: true, reply: g.text, model: g.model, engine: 'nova-ai' };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  setCors(req, res);

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (method === 'GET') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: true, name: 'Nova AI', databaseAccess: false, ready: Boolean(getApiKey(process.env)) }));
    return;
  }
  if (method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Metode tidak didukung.' }));
    return;
  }

  const access = checkOptionalApiAccess(req, process.env);
  if (!access.ok) {
    res.statusCode = access.statusCode || 401;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, failClosed: Boolean(access.failClosed), error: access.error }));
    return;
  }

  const rl = await checkDistributedRateLimit(req, { scope: 'nova', limit: 25, windowSec: 60, userId: access.userId }, process.env);
  if (!rl.allowed) {
    res.statusCode = rl.failClosed ? 503 : 429;
    if (rl.retryAfterSec) res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: rl.error || 'Batas permintaan Nova AI tercapai (25/menit).' }));
    return;
  }

  const quota = await consumeAccountQuota(req, { userId: access.userId, estimatedTokens: 800 }, process.env);
  if (!quota.allowed) {
    res.statusCode = quota.failClosed ? 503 : 429;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: quota.error, quota }));
    return;
  }
  try {
    const body = await readBody(req);
    const out = await handleNova(body, process.env, fetch);
    res.statusCode = out.ok ? 200 : 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(out));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Nova AI sedang sibuk, silakan coba lagi.' }));
  }
}

handler.handleNova = handleNova;
module.exports = handler;
