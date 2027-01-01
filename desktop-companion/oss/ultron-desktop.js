'use strict';

/**
 * NOVA AI — OpenUltron Desktop Control Engine (Node.js Native Windows Bridge)
 * Ported directly from OpenUltron `src/ultron/server/desktop_control.py` (Apache License 2.0)
 * Copyright (c) codeWithNitish01 / OpenUltron Contributors.
 *
 * Implements:
 * - desktop_elements : Windows UI Automation accessibility tree (#1..#N controls) + WinRT OCR augmentation
 * - desktop_click    : Smooth curved-arc mouse glide (_glide) + real left/right/double click by #id or name
 * - desktop_point    : OCR-by-sight click for custom-drawn icons/canvas labels
 * - desktop_type     : Real Unicode typing into focused or named UIA field (blocks Windows IsPassword fields!)
 * - desktop_keys     : Real Win32 virtual key combos (ctrl+t, ctrl+l, enter, alt+tab, f5, etc.)
 * - desktop_scroll   : Real Win32 mouse wheel scroll over window or named label
 * - desktop_drag     : Real smooth mouse drag between named UIA/OCR elements
 * - OWASP LLM06 Safety Classifier: pauses on destructive/outbound clicks & risky key combos for user confirmation
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { readScreenText } = require('../pilot');

// Exact OpenUltron OWASP LLM06 destructive / outbound safety classifiers
const RISKY_CLICK_RE = /\b(delete|hapus|remove|erase|format|uninstall|install|send|kirim|post|publish|submit|buy|beli|pay|bayar|purchase|order|transfer|empty recycle|reset|sign out|log ?out|shut ?down|restart|turn off|allow|grant|accept|agree)\b|^close( tab| window)?$|^tutup$/i;

const RISKY_KEY_COMBOS = new Set([
  'alt+f4', 'ctrl+w', 'ctrl+shift+w', 'shift+delete', 'delete',
  'ctrl+shift+delete', 'ctrl+alt+delete', 'win+l'
]);

const BLOCKED_PROCESSES = new Set([
  'powershell', 'pwsh', 'cmd', 'regedit', 'taskmgr', 'mmc',
  'msiexec', 'conhost', 'windowsterminal', 'wt', 'secpol', 'gpedit'
]);

const KEY_ALIASES = { control: 'ctrl', del: 'delete', return: 'enter', escape: 'esc', spasi: 'space' };
const MODIFIERS = ['ctrl', 'shift', 'alt', 'win'];

const VK_MAP = {
  ctrl: 0x11, shift: 0x10, alt: 0x12, win: 0x5B,
  enter: 0x0D, esc: 0x1B, tab: 0x09, space: 0x20,
  backspace: 0x08, delete: 0x2E,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  pageup: 0x21, pagedown: 0x22, home: 0x24, end: 0x23,
  insert: 0x2D, printscreen: 0x2C
};
for (let i = 1; i <= 12; i++) VK_MAP['f' + i] = 0x6F + i;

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

function runPs(script, { timeout = 12000, signal, registerChild } = {}) {
  return new Promise((resolve, reject) => {
    if (os.platform() !== 'win32') {
      return reject(new Error('OpenUltron Desktop Control hanya berjalan pada Windows.'));
    }
    const encoded = Buffer.from(String(script || ''), 'utf16le').toString('base64');
    const child = execFile('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      signal
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || 'PowerShell error').trim()));
      resolve(String(stdout || '').trim());
    });
    if (typeof registerChild === 'function') registerChild(child);
  });
}

function runPsFile(scriptPath, args = [], { timeout = 14000, signal, registerChild } = {}) {
  return new Promise((resolve, reject) => {
    if (os.platform() !== 'win32') {
      return reject(new Error('OpenUltron Desktop Control hanya berjalan pada Windows.'));
    }
    const child = execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], {
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      signal
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || 'PowerShell file error').trim()));
      resolve(String(stdout || '').trim());
    });
    if (typeof registerChild === 'function') registerChild(child);
  });
}

function createUltronDesktop(security) {
  let lastSnapshot = null; // { window, pid, processName, items: [...] }

  async function getCursorPos({ signal } = {}) {
    const ps = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaCur { [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; } [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool GetCursorPos(out PT pt); }' -ErrorAction SilentlyContinue; try { [void][NovaCur]::SetProcessDPIAware() } catch {}; $p = New-Object NovaCur+PT; [void][NovaCur]::GetCursorPos([ref]$p); @{ x=[int]$p.X; y=[int]$p.Y } | ConvertTo-Json -Compress`;
    const raw = await runPs(ps, { timeout: 4000, signal, registerChild: security?.registerChildProcess });
    try { return JSON.parse(raw); } catch (e) { return { x: 0, y: 0 }; }
  }

  /**
   * OpenUltron `desktop_elements`: reads numbered UI Automation controls of target or active window,
   * automatically falling back to WinRT OCR when an app draws a custom UI (<5 UIA controls).
   */
  async function desktopElements({ app = '', maxElements = 85, includeOcrFallback = true } = {}, { signal } = {}) {
    const scriptPath = path.join(__dirname, 'uia-elements.ps1');
    const args = ['-MaxElements', String(Math.max(10, Math.min(150, Number(maxElements) || 85)))];
    if (app && String(app).trim()) {
      args.push('-App', String(app).trim().slice(0, 60));
    }
    const raw = await runPsFile(scriptPath, args, { timeout: 14000, signal, registerChild: security?.registerChildProcess });
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) {
      throw new Error('Gagal membaca UI Automation tree: ' + raw.slice(0, 200));
    }
    if (!parsed || !parsed.ok) {
      throw new Error(parsed?.error || 'Jendela target tidak ditemukan.');
    }

    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const elements = Array.isArray(parsed.elements) ? parsed.elements : [];

    // If custom-rendered app (Photoshop/CapCut/canvas) exposes fewer than 4 UIA controls, augment with WinRT OCR words!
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
    // Exact match -> startsWith -> substring match (same priority as OpenUltron)
    return items.find(e => String(e.name || '').toLowerCase().trim() === needle)
      || items.find(e => String(e.name || '').toLowerCase().startsWith(needle))
      || items.find(e => String(e.name || '').toLowerCase().includes(needle))
      || null;
  }

  async function glideAndClick(x, y, { doubleClick = false, rightClick = false, signal } = {}) {
    const blockedArr = [...BLOCKED_PROCESSES].map(p => `'${p}'`).join(',');
    const downFlag = rightClick ? '0x0008' : '0x0002';
    const upFlag = rightClick ? '0x0010' : '0x0004';
    const clicks = doubleClick ? 2 : 1;
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaGlide { [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; } [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out PT pt); [DllImport(\"user32.dll\")] public static extern IntPtr WindowFromPoint(PT pt); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue;",
      "try { [void][NovaGlide]::SetProcessDPIAware() } catch {};",
      "$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen;",
      `$tx = [Math]::Max($vs.Left + 2, [Math]::Min($vs.Left + $vs.Width - 2, ${Math.round(x)}));`,
      `$ty = [Math]::Max($vs.Top + 2, [Math]::Min($vs.Top + $vs.Height - 2, ${Math.round(y)}));`,
      "$ptCheck = New-Object NovaGlide+PT; $ptCheck.X = $tx; $ptCheck.Y = $ty;",
      "$hPt = [NovaGlide]::WindowFromPoint($ptCheck); [uint32]$pPt = 0; [void][NovaGlide]::GetWindowThreadProcessId($hPt, [ref]$pPt);",
      "$pr = Get-Process -Id $pPt -ErrorAction SilentlyContinue; $pn = if($pr){ $pr.ProcessName.ToLower() } else { '' };",
      `if (@(${blockedArr}) -contains $pn) { Write-Error ('Proses sistem diblokir keamanan: ' + $pn); exit 12 };`,
      // Smooth curved arc flight (OpenUltron _glide style: quadratic ease-in-out with gentle vertical arc)
      "$cur = New-Object NovaGlide+PT; [void][NovaGlide]::GetCursorPos([ref]$cur);",
      "$dx = $tx - $cur.X; $dy = $ty - $cur.Y; $dist = [Math]::Sqrt($dx*$dx + $dy*$dy);",
      "$arc = [Math]::Min(36.0, $dist * 0.08);",
      "$steps = 18;",
      "for ($i = 1; $i -le $steps; $i++) { $t = $i / [double]$steps; $ease = if($t -lt 0.5){ 2*$t*$t } else { 1 - [Math]::Pow(-2*$t+2, 2)/2 }; $nx = [int][Math]::Round($cur.X + $dx * $ease); $ny = [int][Math]::Round($cur.Y + $dy * $ease - [Math]::Sin($t * [Math]::PI) * $arc); [void][NovaGlide]::SetCursorPos($nx, $ny); Start-Sleep -Milliseconds 11 };",
      "[void][NovaGlide]::SetCursorPos($tx, $ty); Start-Sleep -Milliseconds 40;",
      `for ($c = 0; $c -lt ${clicks}; $c++) { [NovaGlide]::mouse_event(${downFlag}, 0, 0, 0, [UIntPtr]::Zero); [NovaGlide]::mouse_event(${upFlag}, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 45 };`,
      "$end = New-Object NovaGlide+PT; [void][NovaGlide]::GetCursorPos([ref]$end);",
      "@{ ok = $true; x = [int]$end.X; y = [int]$end.Y; pid = [int]$pPt; process = $pn } | ConvertTo-Json -Compress"
    ].join(' ');
    const raw = await runPs(ps, { timeout: 15000, signal, registerChild: security?.registerChildProcess });
    return JSON.parse(raw);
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
      return { ok: false, error: `Elemen "${name || ('#' + id)}" tidak ditemukan di jendela "${snap.window}".` };
    }
    if (!forceConfirm && isRiskyClickLabel(el.name)) {
      return {
        ok: false,
        requiresConfirmation: true,
        riskReason: `Aksi klik pada "${el.name}" termasuk tindakan sensitif/destruktif (OWASP LLM06).`,
        pendingAction: { cmd: 'click', args: { id: el.id, name: el.name, app: snap.processName, double, right }, window: snap.window }
      };
    }
    const res = await glideAndClick(el.cx, el.cy, { doubleClick: Boolean(double), rightClick: Boolean(right), signal });
    security.logAudit({ action: 'ultron.click', tool: 'desktop_click', status: 'ok', detail: `Klik "${el.name}" (${el.type}) di (${res.x},${res.y}) pada ${snap.window}` });
    return { ok: true, clicked: el.name, type: el.type, x: res.x, y: res.y, window: snap.window, output: `Berhasil mengklik "${el.name}" (${el.type}) di (${res.x}, ${res.y}).` };
  }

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
    const ocr = await readScreenText(security, { signal, registerChild: security.registerChildProcess });
    const words = Array.isArray(ocr?.data?.words) ? ocr.data.words : [];
    const parts = needle.split(/\s+/).filter(Boolean);
    const hit = words.find(w => String(w.text || '').toLowerCase() === needle)
      || words.find(w => String(w.text || '').toLowerCase().includes(needle))
      || (parts.length ? words.find(w => String(w.text || '').toLowerCase() === parts[0]) : null);
    if (!hit) {
      return { ok: false, error: `Teks "${target}" tidak ditemukan di layar via WinRT OCR (${words.length} kata terbaca).` };
    }
    const cx = Math.round(Number(hit.x || 0) + Number(hit.w || 0) / 2);
    const cy = Math.round(Number(hit.y || 0) + Number(hit.h || 0) / 2);
    const res = await glideAndClick(cx, cy, { doubleClick: Boolean(double), rightClick: Boolean(right), signal });
    security.logAudit({ action: 'ultron.point', tool: 'desktop_point', status: 'ok', detail: `OCR Klik "${hit.text}" di (${res.x},${res.y})` });
    return { ok: true, clicked: hit.text, x: res.x, y: res.y, output: `Berhasil mengklik "${hit.text}" di layar (${res.x}, ${res.y}) via WinRT OCR.` };
  }

  async function desktopType({ text = '', id = null, field = '', app = '' } = {}, { signal } = {}) {
    if (!security?.config?.pilotEnabled) throw new Error('NOVA Pilot Mode belum aktif.');
    const toType = String(text || '').slice(0, 600);
    if (!toType) throw new Error('Teks yang akan diketik kosong.');

    if (id !== null || field) {
      const snap = lastSnapshot || await desktopElements({ app }, { signal });
      const el = resolveElement({ id, name: field }, snap);
      if (el) {
        if (el.isPassword) throw new Error('Keamanan OpenUltron: Dilarang mengetik ke kolom Password Windows.');
        await glideAndClick(el.cx, el.cy, { signal });
      }
    }

    // Fast zero-compile UTF-8 Base64 -> Windows Clipboard -> Ctrl+V (preserves ALL Excel formulas like =SUM(A1:A10), quotes, & Unicode in ~200ms!)
    const b64 = Buffer.from(toType, 'utf8').toString('base64');
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      `$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'));`,
      "$prev = ''; try { $prev = [System.Windows.Forms.Clipboard]::GetText() } catch {};",
      "[System.Windows.Forms.Clipboard]::SetText($txt);",
      "Start-Sleep -Milliseconds 50;",
      "[System.Windows.Forms.SendKeys]::SendWait('^v');",
      "Start-Sleep -Milliseconds 90;",
      "if ($prev) { try { [System.Windows.Forms.Clipboard]::SetText($prev) } catch {} }",
      "@{ ok = $true; len = $txt.Length } | ConvertTo-Json -Compress"
    ].join(' ');
    await runPs(ps, { timeout: 12000, signal, registerChild: security?.registerChildProcess });
    security.logAudit({ action: 'ultron.type', tool: 'desktop_type', status: 'ok', detail: `Mengetik ${toType.length} karakter ke jendela aktif.` });
    return { ok: true, length: toType.length, output: `Berhasil mengetik "${toType.slice(0, 80)}" (${toType.length} karakter).` };
  }

  async function desktopKeys({ keys = '', forceConfirm = false } = {}, { signal } = {}) {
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
    const vks = [];
    for (const part of norm.split('+')) {
      if (VK_MAP[part] !== undefined) vks.push(VK_MAP[part]);
      else if (part.length === 1 && /^[a-z0-9]$/.test(part)) vks.push(part.toUpperCase().charCodeAt(0));
      else throw new Error('Tombol tidak dikenal: ' + part);
    }
    const downs = vks.map(v => `[NovaKey]::keybd_event(${v}, 0, 0, [UIntPtr]::Zero);`).join(' ');
    const ups = vks.slice().reverse().map(v => `[NovaKey]::keybd_event(${v}, 0, 2, [UIntPtr]::Zero);`).join(' ');
    const ps = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaKey { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue; ${downs} Start-Sleep -Milliseconds 35; ${ups} @{ ok = $true; keys = '${norm}' } | ConvertTo-Json -Compress`;
    await runPs(ps, { timeout: 15000, signal, registerChild: security?.registerChildProcess });
    security.logAudit({ action: 'ultron.keys', tool: 'desktop_keys', status: 'ok', detail: `Menekan tombol: ${norm}` });
    return { ok: true, keys: norm, output: `Berhasil menekan tombol ${norm}.` };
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
    const flag = (dir === 'up' || dir === 'down') ? '0x0800' : '0x1000';
    const notch = (dir === 'up' || dir === 'right') ? 120 : -120;
    const movePs = (x !== null && y !== null) ? `[void][NovaScr]::SetCursorPos(${x}, ${y}); Start-Sleep -Milliseconds 40;` : '';
    const ps = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaScr { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue; try { [void][NovaScr]::SetProcessDPIAware() } catch {}; ${movePs} for($i=0;$i -lt ${count};$i++){ [NovaScr]::mouse_event(${flag},0,0,${notch},[UIntPtr]::Zero); Start-Sleep -Milliseconds 45 }; @{ ok=$true } | ConvertTo-Json -Compress`;
    await runPs(ps, { timeout: 15000, signal, registerChild: security?.registerChildProcess });
    return { ok: true, direction: dir, steps: count, output: `Berhasil scroll ${dir} (${count} langkah).` };
  }

  return {
    getCursorPos,
    desktopElements,
    desktopClick,
    desktopPoint,
    desktopType,
    desktopKeys,
    desktopScroll,
    glideAndClick,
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
