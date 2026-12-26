'use strict';

const crypto = require('crypto');

const SHEET_NAMES = Object.freeze({
  stock: 'Database Stok Legging',
  supplies: 'Database Stok Benang & Karet',
  snapshot: 'Snapshot Laporan Stok',
  notaZandila: 'Database',
  notaDaerah: 'Database Nota Daerah',
  notaSojun: 'Database Nota Sojun'
});

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

let tokenCache = { token: '', exp: 0 };
let catalogCache = { key: '', at: 0, data: null };
let metaCache = { key: '', at: 0, data: null };
const CATALOG_TTL_MS = 15000;
const META_TTL_MS = 60000;

function parseSpreadsheetId(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)(?:[/?#]|$)/);
  const id = m ? m[1] : s;
  return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : '';
}

function getServiceAccountConfig(env = process.env) {
  let email = String(env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  let key = String(env.GOOGLE_PRIVATE_KEY || '').trim();
  if ((!email || !key) && env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(String(env.GOOGLE_SERVICE_ACCOUNT_JSON).trim());
      if (!email && parsed.client_email) email = String(parsed.client_email).trim();
      if (!key && parsed.private_key) key = String(parsed.private_key).trim();
    } catch (e) {}
  }
  if (key) key = key.replace(/\\n/g, '\n');
  const spreadsheetId = parseSpreadsheetId(env.ZANDILA_SPREADSHEET_ID || '');
  return { email, key, spreadsheetId, configured: Boolean(email && key && spreadsheetId) };
}

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signServiceAccountJwt(email, privateKey, nowSec = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: email,
    scope: SHEETS_SCOPE,
    aud: TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const unsigned = header + '.' + payload;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const sig = b64url(signer.sign(privateKey));
  return unsigned + '.' + sig;
}

async function getAccessToken(env = process.env, fetchImpl = fetch) {
  const cfg = getServiceAccountConfig(env);
  if (!cfg.configured) throw new Error('Google Service Account atau ZANDILA_SPREADSHEET_ID belum diatur di Vercel Environment Variables.');
  const now = Date.now();
  if (tokenCache.token && tokenCache.exp - now > 120000) return tokenCache.token;
  const assertion = signServiceAccountJwt(cfg.email, cfg.key);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion
  }).toString();
  const resp = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    throw new Error('Gagal autentikasi Google Sheets API (' + (json.error_description || json.error || ('HTTP ' + resp.status)) + ').');
  }
  tokenCache = {
    token: json.access_token,
    exp: now + Math.max(300, Number(json.expires_in) || 3600) * 1000
  };
  return tokenCache.token;
}

function norm(v) {
  return String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ');
}

function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const cleaned = s.replace(/\s+/g, '');
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
  return null;
}

function singleUnit(u) {
  const s = norm(u);
  return Boolean(s);
}

function isSummaryLabel(p, v, u) {
  const sp = String(p || '').trim();
  const sv = String(v || '').trim();
  const su = String(u || '').trim();
  if (/^(?:total|subtotal|grand total|total keseluruhan)$/i.test(sp) && !sv && !su) return true;
  if (!sp && /^(?:total|subtotal|grand total|total keseluruhan)$/i.test(sv) && !su) return true;
  return false;
}

function parseSheetDate(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 25000 && v < 80000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000).toISOString().slice(0, 10);
  }
  const s = String(v == null ? '' : v).trim();
  if (/^\d{5}(?:[.,]\d+)?$/.test(s)) {
    const serial = Number(s.replace(',', '.'));
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    return dmy[3] + '-' + dmy[2].padStart(2, '0') + '-' + dmy[1].padStart(2, '0');
  }
  return '';
}

function jakartaToday(deltaDays = 0) {
  const d = new Date(Date.now() + 7 * 3600000 + deltaDays * 86400000);
  return d.toISOString().slice(0, 10);
}

function jakartaTimestamp() {
  const d = new Date(Date.now() + 7 * 3600000);
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' WIB';
}

function parseMasterGrid(grid, isSupply) {
  const rows = [];
  const moves = [];
  let skipped = 0;
  let blank = 0;
  let read = 0;
  const issues = [];
  if (!Array.isArray(grid) || grid.length <= 1) {
    return { rows, moves, skipped, blank, read, issues };
  }
  const unitMap = new Map();
  for (let i = 1; i < grid.length; i++) {
    const r = Array.isArray(grid[i]) ? grid[i] : [];
    const p = String(r[1] == null ? '' : r[1]).trim();
    const v = String(r[2] == null ? '' : r[2]).trim();
    const u = String(r[isSupply ? 3 : 4] == null ? '' : r[isSupply ? 3 : 4]).trim();
    const n = num(r[isSupply ? 7 : 8]);
    read++;
    const hasCore = p || v || u || r.slice(isSupply ? 4 : 5, isSupply ? 8 : 9).some(x => x !== '' && x != null && x !== 0);
    if (!hasCore) {
      blank++;
    } else if (!isSummaryLabel(p, v, u)) {
      if (!p || !v || !u || !singleUnit(u) || n === null) {
        skipped++;
        if (issues.length < 10) issues.push('Baris ' + (i + 1) + ' tidak lengkap/valid');
      } else {
        const entry = {
          ds: isSupply ? 'supplies' : 'legging',
          p,
          v,
          g: isSupply ? '' : String(r[3] == null ? '' : r[3]).trim(),
          u,
          initial: num(r[isSupply ? 4 : 5]),
          inc: num(r[isSupply ? 5 : 6]),
          out: num(r[isSupply ? 6 : 7]),
          n,
          price: isSupply ? null : num(r[9]),
          value: isSupply ? null : num(r[10]),
          status: String(r[isSupply ? 8 : 11] == null ? '' : r[isSupply ? 8 : 11]).trim(),
          sku: isSupply ? '' : String(r[12] == null ? '' : r[12]).trim(),
          row: i + 1
        };
        rows.push(entry);
        unitMap.set(norm(p) + '|' + norm(v), u);
      }
    }
  }

  // Pass 2: parse side-by-side log columns after unitMap is fully populated
  // N..S (idx 13..18) for legging, K..P (idx 10..15) for supplies
  const off = isSupply ? 10 : 13;
  for (let i = 1; i < grid.length; i++) {
    const r = Array.isArray(grid[i]) ? grid[i] : [];
    const t = r.slice(off, off + 6);
    if (t.some(x => x !== '' && x != null)) {
      const d = parseSheetDate(t[0]);
      const mp = String(t[1] == null ? '' : t[1]).trim();
      const mv = String(t[2] == null ? '' : t[2]).trim();
      const kind = norm(t[3]);
      const qty = num(t[4]);
      const note = String(t[5] == null ? '' : t[5]).trim();
      if (d && mp && mv && qty !== null && (kind.includes('masuk') || kind.includes('keluar'))) {
        moves.push({
          ds: isSupply ? 'supplies' : 'legging',
          d,
          p: mp,
          v: mv,
          kind: kind.includes('masuk') ? 'masuk' : 'keluar',
          n: qty,
          u: unitMap.get(norm(mp) + '|' + norm(mv)) || (isSupply ? 'Pcs' : 'Kodi'),
          adjust: /penyesuaian|koreksi|opname|retur/i.test(note + ' ' + kind),
          note,
          row: i + 1
        });
      }
    }
  }
  return { rows, moves, skipped, blank, read, issues };
}

function parseNotaGrid(grid, kindLabel) {
  const rows = [];
  if (!Array.isArray(grid) || grid.length <= 1) return rows;
  for (let i = 1; i < grid.length; i++) {
    const r = Array.isArray(grid[i]) ? grid[i] : [];
    const date = parseSheetDate(r[0]);
    const no = String(r[1] == null ? '' : r[1]).trim();
    const item = String(r[2] == null ? '' : r[2]).trim();
    const qty = num(r[8]);
    const price = num(r[9]);
    const total = num(r[10]);
    const dest = String(r[11] == null ? '' : r[11]).trim();
    if (!date && !no && !item) continue;
    if (!item && qty === null && total === null) continue;
    rows.push({
      date,
      no: no || '—',
      item,
      kind: kindLabel,
      kodi: qty,
      price,
      total,
      dest,
      row: i + 1
    });
  }
  return rows;
}

async function batchGetRanges(ranges, env = process.env, fetchImpl = fetch) {
  const cfg = getServiceAccountConfig(env);
  const accessToken = await getAccessToken(env, fetchImpl);
  const params = new URLSearchParams();
  for (const rg of ranges) params.append('ranges', rg);
  params.set('valueRenderOption', 'UNFORMATTED_VALUE');
  params.set('dateTimeRenderOption', 'SERIAL_NUMBER');
  const url = SHEETS_BASE + '/' + encodeURIComponent(cfg.spreadsheetId) + '/values:batchGet?' + params.toString();
  const resp = await fetchImpl(url, {
    headers: { Authorization: 'Bearer ' + accessToken }
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error('Gagal membaca Google Sheets (' + (json.error?.message || ('HTTP ' + resp.status)) + '). Pastikan spreadsheet sudah di-Share ke email Service Account.');
  }
  return Array.isArray(json.valueRanges) ? json.valueRanges.map(v => v.values || []) : [];
}

async function readCatalog(env = process.env, fetchImpl = fetch, force = false) {
  const cfg = getServiceAccountConfig(env);
  const now = Date.now();
  if (!force && catalogCache.data && catalogCache.key === cfg.spreadsheetId && now - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.data;
  }
  const ranges = [
    "'" + SHEET_NAMES.stock + "'!A:S",
    "'" + SHEET_NAMES.supplies + "'!A:P"
  ];
  const [stockGrid, supplyGrid] = await batchGetRanges(ranges, env, fetchImpl);
  const legging = parseMasterGrid(stockGrid, false);
  const supplies = parseMasterGrid(supplyGrid, true);
  const data = {
    readAt: jakartaTimestamp(),
    legging,
    supplies
  };
  catalogCache = { key: cfg.spreadsheetId, at: now, data };
  return data;
}

async function readOwnerNotas(env = process.env, fetchImpl = fetch) {
  const specs = [
    { name: SHEET_NAMES.notaZandila, label: 'Zandila' },
    { name: SHEET_NAMES.notaDaerah, label: 'Daerah' },
    { name: SHEET_NAMES.notaSojun, label: 'Sojun' }
  ];
  const all = [];
  const missing = [];
  for (const sp of specs) {
    try {
      const [grid] = await batchGetRanges(["'" + sp.name + "'!A:L"], env, fetchImpl);
      all.push(...parseNotaGrid(grid, sp.label));
    } catch (e) {
      missing.push(sp.name);
    }
  }
  return { rows: all, missing };
}

async function getSpreadsheetMeta(env = process.env, fetchImpl = fetch, force = false) {
  const cfg = getServiceAccountConfig(env);
  const now = Date.now();
  if (!force && metaCache.data && metaCache.key === cfg.spreadsheetId && now - metaCache.at < META_TTL_MS) {
    return metaCache.data;
  }
  const accessToken = await getAccessToken(env, fetchImpl);
  const url = SHEETS_BASE + '/' + encodeURIComponent(cfg.spreadsheetId) + '?fields=properties(title,locale,timeZone),sheets(properties(sheetId,title,gridProperties))';
  const resp = await fetchImpl(url, {
    headers: { Authorization: 'Bearer ' + accessToken }
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error('Gagal membaca metadata Google Sheets (' + (json.error?.message || ('HTTP ' + resp.status)) + ').');
  }
  const sheetIds = {};
  const sheets = (json.sheets || []).map(s => {
    const p = s.properties || {};
    if (p.title) sheetIds[p.title] = p.sheetId;
    return {
      title: p.title || '',
      sheetId: p.sheetId,
      rowCount: p.gridProperties?.rowCount || 0,
      colCount: p.gridProperties?.columnCount || 0
    };
  });
  const data = {
    spreadsheetId: cfg.spreadsheetId,
    title: json.properties?.title || 'Database Zandila',
    locale: json.properties?.locale || 'id_ID',
    timeZone: json.properties?.timeZone || 'Asia/Jakarta',
    sheetIds,
    sheets
  };
  metaCache = { key: cfg.spreadsheetId, at: now, data };
  return data;
}

function findNextEmptyRow(grid, startColIdx, colCount) {
  let lastUsed = 1; // 1-based header row
  if (Array.isArray(grid)) {
    for (let i = 1; i < grid.length; i++) {
      const r = Array.isArray(grid[i]) ? grid[i] : [];
      let hasData = false;
      for (let c = startColIdx; c < startColIdx + colCount; c++) {
        if (r[c] !== '' && r[c] != null) { hasData = true; break; }
      }
      if (hasData) lastUsed = i + 1;
    }
  }
  return lastUsed + 1;
}

async function batchUpdateValues(dataUpdates, env = process.env, fetchImpl = fetch) {
  const cfg = getServiceAccountConfig(env);
  const accessToken = await getAccessToken(env, fetchImpl);
  const url = SHEETS_BASE + '/' + encodeURIComponent(cfg.spreadsheetId) + '/values:batchUpdate';
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      includeValuesInResponse: false,
      data: dataUpdates
    })
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = json.error?.message || ('HTTP ' + resp.status);
    if (resp.status === 403 || /permission/i.test(msg)) {
      throw new Error('Izin tulis Google Sheets ditolak. Ubah akses Share email Service Account (' + cfg.email + ') di Google Sheets dari Viewer menjadi Editor, lalu coba simpan lagi.');
    }
    throw new Error('Gagal menyimpan ke Google Sheets (' + msg + ').');
  }
  catalogCache = { key: '', at: 0, data: null };
  return json;
}

async function ensureSheetTab(title, headerRow, env = process.env, fetchImpl = fetch) {
  const meta = await getSpreadsheetMeta(env, fetchImpl);
  if (meta.sheetIds && Object.prototype.hasOwnProperty.call(meta.sheetIds, title)) return true;
  const accessToken = await getAccessToken(env, fetchImpl);
  const url = SHEETS_BASE + '/' + encodeURIComponent(meta.spreadsheetId) + ':batchUpdate';
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [{ addSheet: { properties: { title, gridProperties: { rowCount: 500, columnCount: Math.max(8, headerRow.length) } } } }]
    })
  });
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    throw new Error('Gagal membuat tab ' + title + ' (' + (json.error?.message || ('HTTP ' + resp.status)) + ').');
  }
  metaCache = { key: '', at: 0, data: null };
  await batchUpdateValues([{ range: "'" + title + "'!A1:" + String.fromCharCode(64 + headerRow.length) + '1', values: [headerRow] }], env, fetchImpl);
  return true;
}

async function appendFeedbackRow(entry, env = process.env, fetchImpl = fetch) {
  const cfg = getServiceAccountConfig(env);
  if (!cfg.configured) return { savedToSheet: false, localOnly: true };
  const tab = 'Feedback Zandila';
  const headers = ['Waktu (WIB)', 'ID Laporan', 'Kategori', 'Pesan / Kendala', 'Konteks / Mode', 'Perangkat', 'Status'];
  await ensureSheetTab(tab, headers, env, fetchImpl);
  const accessToken = await getAccessToken(env, fetchImpl);
  const range = "'" + tab + "'!A:G";
  const url = SHEETS_BASE + '/' + encodeURIComponent(cfg.spreadsheetId) + '/values/' + encodeURIComponent(range) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS';
  const row = [
    jakartaTimestamp(),
    String(entry.id || '').slice(0, 40),
    String(entry.category || 'Umum').slice(0, 40),
    String(entry.message || '').slice(0, 1200),
    String(entry.context || '').slice(0, 500),
    String(entry.device || '').slice(0, 120),
    'Baru'
  ];
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: [row] })
  });
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    const msg = json.error?.message || ('HTTP ' + resp.status);
    if (resp.status === 403 || /permission/i.test(msg)) {
      return { savedToSheet: false, localOnly: true, note: 'Izin Editor Google Sheets belum aktif — tersimpan lokal di perangkat.' };
    }
    throw new Error('Gagal menyimpan feedback ke Google Sheets (' + msg + ').');
  }
  return { savedToSheet: true, tab };
}

async function readFeedbackRows(limit = 50, env = process.env, fetchImpl = fetch) {
  const cfg = getServiceAccountConfig(env);
  if (!cfg.configured) throw new Error('Google Service Account atau ZANDILA_SPREADSHEET_ID belum diatur.');
  const tab = 'Feedback Zandila';
  const grids = await batchGetRanges(["'" + tab + "'!A1:G500"], env, fetchImpl);
  const grid = Array.isArray(grids[0]) ? grids[0] : [];
  if (grid.length <= 1) return { tab, headers: grid[0] || [], rows: [], totalRows: 0 };
  const headers = grid[0];
  const rows = grid.slice(1).filter(r => Array.isArray(r) && r.some(c => c !== '' && c != null));
  const max = Math.min(200, Math.max(1, Number(limit) || 50));
  return { tab, headers, rows: rows.slice(-max).reverse(), totalRows: rows.length };
}

function clearCaches() {
  tokenCache = { token: '', exp: 0 };
  catalogCache = { key: '', at: 0, data: null };
  metaCache = { key: '', at: 0, data: null };
}

module.exports = {
  SHEET_NAMES,
  parseSpreadsheetId,
  getServiceAccountConfig,
  signServiceAccountJwt,
  getAccessToken,
  parseMasterGrid,
  parseNotaGrid,
  batchGetRanges,
  batchUpdateValues,
  ensureSheetTab,
  appendFeedbackRow,
  readFeedbackRows,
  getSpreadsheetMeta,
  findNextEmptyRow,
  readCatalog,
  readOwnerNotas,
  jakartaToday,
  jakartaTimestamp,
  clearCaches,
  norm,
  num
};
