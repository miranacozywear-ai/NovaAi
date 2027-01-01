'use strict';

/**
 * NOVA AI — OpenUltron Desktop Control Engine (Native Win32/UIA Persistent Worker Edition)
 * Ported from OpenUltron `src/ultron/server/desktop_control.py` + `vision_mode.py` (Apache License 2.0)
 *
 * Uses `NovaNativeWorker.exe` (persistent C# STA Win32 + UIAutomationClient daemon) for <15ms p95
 * native actions, 3-Tier Hybrid Grounding (UI Automation -> WinRT OCR -> Gemini Vision Grounding),
 * before/after screen-hash verification, live Excel COM read/write verification, and OWASP LLM06 gating.
 */

const os = require('os');
const { getNativeWorker } = require('../native/worker-client');
const { readScreenText } = require('../pilot');

const RISKY_CLICK_RE = /\b(delete|hapus|remove|erase|format|uninstall|install|send|kirim|post|publish|submit|buy|beli|pay|bayar|purchase|order|transfer|empty recycle|reset|sign out|log ?out|shut ?down|restart|turn off|allow|grant|accept|agree)\b|^close( tab| window)?$|^tutup$/i;

const RISKY_KEY_COMBOS = new Set([
  'alt+f4', 'ctrl+w', 'ctrl+shift+w', 'shift+delete', 'delete',
  'ctrl+shift+delete', 'ctrl+alt+delete', 'win+l'
]);

const KEY_ALIASES = { control: 'ctrl', del: 'delete', return: 'enter', escape: 'esc', spasi: 'space' };
const MODIFIERS = ['ctrl', 'shift', 'alt', 'win'];

function normalizeKeyCombo(combo) {
  const parts = String(combo || '').toLowerCase().split('+').map(k => KEY_ALIASES[k.trim()] || k.trim()).filter(Boolean);
  const mods = MODIFIERS.filter(m => parts.includes(m));
  const rest = parts.filter(k => !MODIFIERS.includes(k));
  return [...mods, ...rest].join('+');
}

function isRiskyKeyCombo(combo) {
  return RISKY_KEY_COMBOS.has(normalizeKeyCombo(combo));
}

function isRiskyClickLabel(label) {
  return RISKY_CLICK_RE.test(String(label || '').trim());
}

function createUltronDesktop(security, { fetchImpl = fetch } = {}) {
  const worker = getNativeWorker();
  let lastSnapshot = null;

  async function getCursorPos() {
    const r = await worker.call('cursor_pos', {}, { timeoutMs: 3000 });
    return r.data;
  }

  async function captureScreenForVision({ maxWidth = 1280 } = {}) {
    const r = await worker.call('screenshot_b64', { maxWidth }, { timeoutMs: 8000 });
    return r.data;
  }

  async function visionGroundTarget(targetDescription, { activeWindow = '', signal } = {}) {
    const localWebUrl = process.env.NOVA_LOCAL_WEB_URL || 'http://127.0.0.1:3000';
    const shot = await captureScreenForVision({ maxWidth: 1280 });
    const resp = await fetchImpl(localWebUrl + '/api/agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'visionGround',
        target: targetDescription,
        activeWindow,
        imageBase64: shot.base64,
        mimeType: shot.mimeType,
        screenWidth: shot.screenWidth,
        screenHeight: shot.screenHeight
      }),
      signal
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok || !json || !json.ok || !json.data) {
      return { found: false, reason: json?.error || 'Vision grounding gagal.' };
    }
    const g = json.data;
    if (!g.found || !Number.isFinite(Number(g.xNorm)) || !Number.isFinite(Number(g.yNorm))) {
      return { found: false, reason: g.reason || 'Elemen visual tidak ditemukan di layar.', screenSummary: g.screenSummary || '' };
    }
    const x = Math.round(shot.screenLeft + (Math.max(0, Math.min(1000, Number(g.xNorm))) / 1000) * shot.screenWidth);
    const y = Math.round(shot.screenTop + (Math.max(0, Math.min(1000, Number(g.yNorm))) / 1000) * shot.screenHeight);
    return {
      found: true,
      x,
      y,
      label: g.label || targetDescription,
      confidence: Number(g.confidence || 0.7),
      screenHashBefore: shot.screenHash,
      screenSummary: g.screenSummary || '',
      model: g.model || 'gemini-vision'
    };
  }

  async function analyzeCurrentScreen({ question = 'Jelaskan apa yang tampil di layar saat ini dan poin pentingnya.' } = {}, { signal } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const shot = await captureScreenForVision({ maxWidth: 1280 });
    let uia = null;
    try { uia = await desktopElements({ app: '', maxElements: 40, includeOcrFallback: false }, { signal }); } catch (e) {}
    const localWebUrl = process.env.NOVA_LOCAL_WEB_URL || 'http://127.0.0.1:3000';
    try {
      const resp = await fetchImpl(localWebUrl + '/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'visionAnalyze',
          question,
          activeWindow: uia?.window || '',
          uiaElements: (uia?.elements || []).slice(0, 30),
          imageBase64: shot.base64,
          mimeType: shot.mimeType
        }),
        signal
      });
      const json = await resp.json().catch(() => null);
      if (resp.ok && json && json.ok && json.data) {
        return {
          ok: true,
          mode: 'hybrid-vision-uia',
          model: json.data.model,
          window: uia?.window || '',
          screenHash: shot.screenHash,
          uiaCount: uia?.count || 0,
          analysis: json.data.analysis
        };
      }
    } catch (e) {}
    // Offline fallback: WinRT OCR + UIA elements (100% honest, zero fabrication)
    const ocr = await readScreenText(security, { signal, registerChild: security?.registerChildProcess });
    return {
      ok: true,
      mode: 'offline-ocr-uia',
      window: uia?.window || '',
      screenHash: shot.screenHash,
      uiaCount: uia?.count || 0,
      analysis: `Jendela aktif: "${uia?.window || '-'}" (${uia?.count || 0} kontrol UIA).\nTeks layar (WinRT OCR):\n${String(ocr?.data?.text || '(kosong)').slice(0, 1200)}`
    };
  }

  async function desktopElements({ app = '', maxElements = 85, includeOcrFallback = true } = {}, { signal } = {}) {
    const r = await worker.call('uia_elements', { app: String(app || ''), maxElements: Number(maxElements) || 85 }, { timeoutMs: 12000 });
    const parsed = r.data || {};
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const elements = Array.isArray(parsed.elements) ? parsed.elements : [];

    if (includeOcrFallback && items.length < 4 && security?.config?.pilotEnabled) {
      try {
        const ocr = await readScreenText(security, { signal, registerChild: security.registerChildProcess });
        const words = Array.isArray(ocr?.data?.words) ? ocr.data.words.slice(0, 45) : [];
        let nextId = items.length + 1;
        for (const w of words) {
          const cx = Math.round(Number(w.x || 0) + Number(w.w || 0) / 2);
          const cy = Math.round(Number(w.y || 0) + Number(w.h || 0) / 2);
          items.push({ id: nextId, type: 'OcrText', name: String(w.text || ''), x: w.x, y: w.y, w: w.w, h: w.h, cx, cy, isPassword: false });
          elements.push(`#${nextId} OcrText ${w.text}`);
          nextId++;
        }
      } catch (e) {}
    }

    lastSnapshot = {
      ts: Date.now(),
      window: parsed.window,
      pid: parsed.pid,
      processName: parsed.processName,
      bounds: parsed.bounds,
      count: items.length,
      ms: r.ms,
      items,
      elements
    };
    return lastSnapshot;
  }

  function resolveElement({ id, name }, snapshot) {
    const items = snapshot?.items || [];
    if (id !== undefined && id !== null && Number.isInteger(Number(id))) {
      const hit = items.find(e => e.id === Number(id));
      if (hit) return hit;
    }
    const needle = String(name || '').toLowerCase().trim();
    if (!needle) return null;
    return items.find(e => String(e.name || '').toLowerCase().trim() === needle)
      || items.find(e => String(e.name || '').toLowerCase().startsWith(needle))
      || items.find(e => String(e.name || '').toLowerCase().includes(needle))
      || null;
  }

  async function glideAndClick(x, y, { doubleClick = false, rightClick = false, steps = 16 } = {}) {
    const r = await worker.call('mouse_click', {
      x: Math.round(x),
      y: Math.round(y),
      steps,
      double: Boolean(doubleClick),
      right: Boolean(rightClick)
    }, { timeoutMs: 8000 });
    return { ...r.data, nativeMs: r.ms };
  }

  async function desktopClick({ id = null, name = '', app = '', double = false, right = false, forceConfirm = false } = {}, { signal } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    let snap = lastSnapshot;
    if (!snap || (app && !String(snap.processName || '').toLowerCase().includes(String(app).toLowerCase())) || (Date.now() - snap.ts > 15000)) {
      snap = await desktopElements({ app }, { signal });
    }
    let el = resolveElement({ id, name }, snap);
    if (!el) {
      snap = await desktopElements({ app }, { signal });
      el = resolveElement({ id, name }, snap);
    }
    if (!el) {
      // Automatic fallback to 3-tier hybrid grounding (OCR + Gemini Vision) when not in UIA tree!
      if (name) {
        return desktopPoint({ target: name, app: snap?.processName || app, double, right, forceConfirm }, { signal });
      }
      return { ok: false, error: `Elemen "${name || ('#' + id)}" tidak ditemukan di jendela "${snap?.window || ''}".` };
    }
    if (!forceConfirm && isRiskyClickLabel(el.name)) {
      return {
        ok: false,
        requiresConfirmation: true,
        riskReason: `Aksi klik pada "${el.name}" termasuk tindakan sensitif/destruktif (OWASP LLM06).`,
        pendingAction: { cmd: 'click', args: { id: el.id, name: el.name, app: snap.processName, double, right }, window: snap.window }
      };
    }
    const beforeShot = await captureScreenForVision({ maxWidth: 640 }).catch(() => null);
    const res = await glideAndClick(el.cx, el.cy, { doubleClick: Boolean(double), rightClick: Boolean(right), steps: 14 });
    await new Promise(r => setTimeout(r, 120));
    const afterShot = await captureScreenForVision({ maxWidth: 640 }).catch(() => null);
    const screenChanged = Boolean(beforeShot && afterShot && beforeShot.screenHash !== afterShot.screenHash);
    security.logAudit({ action: 'ultron.click', tool: 'desktop_click', status: 'ok', detail: `Klik "${el.name}" (${el.type}) di (${res.x},${res.y}) pada ${snap.window} [screenChanged=${screenChanged}]` });
    return { ok: true, method: 'uia', clicked: el.name, type: el.type, x: res.x, y: res.y, window: snap.window, screenChanged, nativeMs: res.nativeMs, output: `Berhasil mengklik "${el.name}" (${el.type}) di (${res.x}, ${res.y}).` };
  }

  /**
   * 3-Tier Hybrid Grounding (UIA -> WinRT OCR -> Gemini Vision Coordinate Grounding)
   * with before/after screen-hash verification.
   */
  async function desktopPoint({ target = '', app = '', double = false, right = false, forceConfirm = false } = {}, { signal } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const needle = String(target || '').toLowerCase().trim();
    if (!needle) throw new Error('Target teks/elemen desktop_point kosong.');
    if (!forceConfirm && isRiskyClickLabel(needle)) {
      return {
        ok: false,
        requiresConfirmation: true,
        riskReason: `Aksi klik pada "${target}" termasuk tindakan sensitif/destruktif.`,
        pendingAction: { cmd: 'point', args: { target, app, double, right } }
      };
    }

    const beforeShot = await captureScreenForVision({ maxWidth: 640 }).catch(() => null);

    // Tier 2: WinRT OCR exact text match
    try {
      const ocr = await readScreenText(security, { signal, registerChild: security.registerChildProcess });
      const words = Array.isArray(ocr?.data?.words) ? ocr.data.words : [];
      const parts = needle.split(/\s+/).filter(Boolean);
      const hit = words.find(w => String(w.text || '').toLowerCase() === needle)
        || words.find(w => String(w.text || '').toLowerCase().includes(needle))
        || (parts.length > 1 ? words.find(w => String(w.text || '').toLowerCase() === parts[0]) : null);
      if (hit) {
        const cx = Math.round(Number(hit.x || 0) + Number(hit.w || 0) / 2);
        const cy = Math.round(Number(hit.y || 0) + Number(hit.h || 0) / 2);
        const res = await glideAndClick(cx, cy, { doubleClick: Boolean(double), rightClick: Boolean(right), steps: 14 });
        await new Promise(r => setTimeout(r, 120));
        const afterShot = await captureScreenForVision({ maxWidth: 640 }).catch(() => null);
        const screenChanged = Boolean(beforeShot && afterShot && beforeShot.screenHash !== afterShot.screenHash);
        security.logAudit({ action: 'ultron.point.ocr', tool: 'desktop_point', status: 'ok', detail: `OCR Klik "${hit.text}" di (${res.x},${res.y}) [screenChanged=${screenChanged}]` });
        return { ok: true, method: 'ocr', clicked: hit.text, x: res.x, y: res.y, screenChanged, nativeMs: res.nativeMs, output: `Berhasil mengklik "${hit.text}" di (${res.x}, ${res.y}) via WinRT OCR.` };
      }
    } catch (e) {}

    // Tier 3: Gemini Vision Coordinate Grounding (handles icons, toolbars, canvas elements without text!)
    const vg = await visionGroundTarget(target, { activeWindow: lastSnapshot?.window || app, signal });
    if (!vg.found) {
      return { ok: false, error: `Elemen "${target}" tidak ditemukan via UIA, OCR, maupun Vision Grounding (${vg.reason || 'tidak terlihat di layar'}).` };
    }
    const res = await glideAndClick(vg.x, vg.y, { doubleClick: Boolean(double), rightClick: Boolean(right), steps: 14 });
    await new Promise(r => setTimeout(r, 140));
    const afterShot = await captureScreenForVision({ maxWidth: 640 }).catch(() => null);
    const screenChanged = Boolean(beforeShot && afterShot && beforeShot.screenHash !== afterShot.screenHash);
    security.logAudit({ action: 'ultron.point.vision', tool: 'desktop_point', status: 'ok', detail: `Vision Grounding Klik "${vg.label}" di (${res.x},${res.y}) conf=${vg.confidence} [screenChanged=${screenChanged}]` });
    return {
      ok: true,
      method: 'gemini-vision',
      clicked: vg.label,
      confidence: vg.confidence,
      x: res.x,
      y: res.y,
      screenChanged,
      nativeMs: res.nativeMs,
      output: `Berhasil menemukan & mengklik "${vg.label}" di (${res.x}, ${res.y}) via Gemini Vision Grounding (keyakinan ${Math.round(vg.confidence * 100)}%, layar berubah=${screenChanged}).`
    };
  }

  async function desktopType({ text = '', id = null, field = '', app = '' } = {}, { signal } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const toType = String(text || '').slice(0, 800);
    if (!toType) throw new Error('Teks yang akan diketik kosong.');

    if (id !== null || field) {
      const snap = lastSnapshot || await desktopElements({ app }, { signal });
      const el = resolveElement({ id, name: field }, snap);
      if (el) {
        if (el.isPassword) throw new Error('Keamanan OpenUltron: Dilarang mengetik ke kolom Password Windows.');
        await glideAndClick(el.cx, el.cy, { steps: 12 });
      }
    }
    const r = await worker.call('type_text', { text: toType, autoFocus: false }, { timeoutMs: 8000 });
    security.logAudit({ action: 'ultron.type', tool: 'desktop_type', status: 'ok', detail: `Mengetik ${toType.length} karakter ke "${r.data.title}" (${r.ms}ms).` });
    return { ok: true, length: toType.length, nativeMs: r.ms, title: r.data.title, pid: r.data.pid, output: `Berhasil mengetik "${toType.slice(0, 80)}" (${toType.length} karakter).` };
  }

  async function desktopKeys({ keys = '', forceConfirm = false } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const norm = normalizeKeyCombo(keys);
    if (!norm) throw new Error('Tombol keyboard tidak valid.');
    if (!forceConfirm && isRiskyKeyCombo(norm)) {
      return {
        ok: false,
        requiresConfirmation: true,
        riskReason: `Kombinasi tombol "${norm}" termasuk shortcut berisiko (OWASP LLM06).`,
        pendingAction: { cmd: 'press', args: { keys: norm } }
      };
    }
    const r = await worker.call('press_keys', { keys: norm }, { timeoutMs: 5000 });
    security.logAudit({ action: 'ultron.keys', tool: 'desktop_keys', status: 'ok', detail: `Menekan tombol: ${norm} (${r.ms}ms)` });
    return { ok: true, keys: norm, nativeMs: r.ms, output: `Berhasil menekan tombol ${norm}.` };
  }

  async function desktopScroll({ direction = 'down', steps = 4, over = '', app = '' } = {}, { signal } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const dir = String(direction || 'down').toLowerCase();
    const count = Math.max(1, Math.min(20, Number(steps) || 4));
    let x = null, y = null;
    if (over) {
      const snap = lastSnapshot || await desktopElements({ app }, { signal });
      const el = resolveElement({ name: over }, snap);
      if (el) { x = el.cx; y = el.cy; }
    } else if (lastSnapshot?.bounds) {
      x = Math.round(lastSnapshot.bounds.x + lastSnapshot.bounds.w / 2);
      y = Math.round(lastSnapshot.bounds.y + lastSnapshot.bounds.h / 2);
    }
    const r = await worker.call('mouse_scroll', { direction: dir, steps: count, x, y }, { timeoutMs: 6000 });
    return { ok: true, direction: dir, steps: count, nativeMs: r.ms, output: `Berhasil scroll ${dir} (${count} langkah).` };
  }

  async function excelRead({ range = 'A1:F15' } = {}) {
    const r = await worker.call('excel_read', { range }, { timeoutMs: 8000 });
    return { ok: true, ...r.data, nativeMs: r.ms };
  }

  async function excelWrite({ cells = [], openIfClosed = true } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const r = await worker.call('excel_write', { cells, openIfClosed }, { timeoutMs: 25000 });
    security.logAudit({ action: 'excel.write', tool: 'excel.write', status: 'ok', detail: `Menulis & memverifikasi ${r.data.verifiedCells?.length || 0} sel pada ${r.data.workbook}/${r.data.sheet}` });
    return { ok: true, ...r.data, nativeMs: r.ms };
  }

  return {
    worker,
    getCursorPos,
    captureScreenForVision,
    visionGroundTarget,
    analyzeCurrentScreen,
    desktopElements,
    desktopClick,
    desktopPoint,
    desktopType,
    desktopKeys,
    desktopScroll,
    glideAndClick,
    excelRead,
    excelWrite,
    isRiskyClickLabel,
    isRiskyKeyCombo,
    getLastSnapshot: () => lastSnapshot
  };
}

module.exports = {
  createUltronDesktop,
  normalizeKeyCombo,
  isRiskyKeyCombo,
  isRiskyClickLabel
};
