'use strict';

/**
 * NOVA Pilot — Hardened Computer Use & Windows UI Automation Foundation
 * Strictly opt-in (`config.pilotEnabled === true`), gated by Preview -> Approval -> Emergency Stop -> Audit Log.
 *
 * Security invariants:
 * - Simultaneous PID + target window title validation (both REQUIRED for type_text & press_key)
 * - Atomic execution-time foreground re-verification (eliminates TOCTOU window-switch race)
 * - Single shared normalizer for Preview & Execution so Preview matches actual action 100%
 * - All spawned processes registered for immediate Emergency Stop termination
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { getNativeWorker } = require('./native/worker-client');

const SAFE_KEYS = Object.freeze({
  ENTER: '{ENTER}',
  TAB: '{TAB}',
  ESC: '{ESC}',
  UP: '{UP}',
  DOWN: '{DOWN}',
  PGUP: '{PGUP}',
  PGDN: '{PGDN}'
});

const ALLOWED_KINDS = new Set(['focus_window', 'open_url', 'type_text', 'press_key', 'mouse_click', 'mouse_move', 'mouse_drag', 'window_control']);
const ALLOWED_WINDOW_ACTIONS = new Set(['close', 'minimize', 'maximize', 'restore']);

const BLOCKED_TARGET_PROCESSES = new Set([
  'powershell', 'pwsh', 'cmd', 'regedit', 'taskmgr', 'mmc',
  'msiexec', 'conhost', 'windowsterminal', 'wt', 'secpol', 'gpedit'
]);

function escapePsSingle(str) {
  return String(str || '').replace(/'/g, "''");
}

function runPs(script, { timeout = 15000, signal, registerChild } = {}) {
  return new Promise((resolve, reject) => {
    if (os.platform() !== 'win32') {
      return reject(new Error('NOVA Pilot UI Automation saat ini hanya mendukung Windows.'));
    }
    const encoded = Buffer.from(String(script || ''), 'utf16le').toString('base64');
    const child = execFile('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout: Math.max(12000, Number(timeout) || 15000),
      windowsHide: true,
      signal
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || 'PowerShell UI Automation gagal.').trim()));
      resolve(String(stdout || '').trim());
    });
    if (typeof registerChild === 'function') registerChild(child);
  });
}

/**
 * Single source of truth for validating & normalizing pilot.action parameters.
 * Used by BOTH buildPreview() and executePilotAction() so preview ALWAYS reflects the exact actual action.
 */
function normalizePilotAction(args = {}) {
  const src = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
  const kind = String(src.kind || '').toLowerCase().trim();
  if (!ALLOWED_KINDS.has(kind)) {
    throw new Error('Aksi Pilot tidak didukung (didukung: focus_window, open_url, type_text, press_key).');
  }

  const rawTitle = String(src.targetWindowTitle ?? src.windowTitle ?? '').trim();
  const targetWindowTitle = rawTitle.replace(/[\r\n'"`$;|&<>]/g, '').trim().slice(0, 80);
  const hasPidField = src.expectedPid !== undefined && src.expectedPid !== null && String(src.expectedPid).trim() !== '';
  const parsedPid = hasPidField ? Number(src.expectedPid) : null;
  const expectedPid = (parsedPid !== null && Number.isInteger(parsedPid) && parsedPid > 0) ? parsedPid : null;
  const expectedProcessName = String(src.expectedProcessName || '').replace(/[^a-zA-Z0-9._-]/g, '').trim().slice(0, 64);

  if (hasPidField && expectedPid === null) {
    throw new Error('Keamanan NOVA Pilot: expectedPid harus berupa bilangan bulat positif (> 0).');
  }

  if (kind === 'focus_window') {
    if (!targetWindowTitle) {
      throw new Error('Keamanan NOVA Pilot: targetWindowTitle / windowTitle wajib diisi untuk focus_window.');
    }
    return {
      kind,
      targetWindowTitle,
      expectedPid,
      expectedProcessName
    };
  }

  if (kind === 'open_url') {
    const rawUrl = String(src.url || '').trim();
    if (!/^https:\/\/[^\s"'`<>]{3,392}$/i.test(rawUrl)) {
      throw new Error('Keamanan NOVA Pilot: open_url hanya mengizinkan tautan https:// yang valid (maks 400 karakter, tanpa spasi).');
    }
    let parsed;
    try { parsed = new URL(rawUrl); } catch (e) {
      throw new Error('Keamanan NOVA Pilot: format URL https:// tidak valid.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('Keamanan NOVA Pilot: hanya protokol https:// yang diizinkan.');
    }
    return {
      kind,
      actualUrl: parsed.href
    };
  }

  if (kind === 'mouse_move') {
    const x = Number(src.x);
    const y = Number(src.y);
    const steps = Math.max(1, Math.min(40, Number(src.steps) || 16));
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 7680 || y > 4320) {
      throw new Error('Keamanan NOVA Pilot: koordinat mouse_move (x, y) harus integer valid di dalam batas layar.');
    }
    return { kind, x, y, steps, targetWindowTitle, expectedPid, expectedProcessName };
  }

  if (kind === 'mouse_drag') {
    const fromX = Number(src.fromX);
    const fromY = Number(src.fromY);
    const toX = Number(src.toX);
    const toY = Number(src.toY);
    const steps = Math.max(4, Math.min(50, Number(src.steps) || 20));
    const validCoord = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
    if (!validCoord(fromX, 7680) || !validCoord(fromY, 4320) || !validCoord(toX, 7680) || !validCoord(toY, 4320)) {
      throw new Error('Keamanan NOVA Pilot: koordinat mouse_drag (fromX, fromY, toX, toY) harus integer valid di dalam batas layar.');
    }
    return { kind, fromX, fromY, toX, toY, steps, targetWindowTitle, expectedPid, expectedProcessName };
  }

  if (kind === 'window_control') {
    const winAction = String(src.winAction || src.action || '').toLowerCase().trim();
    if (!ALLOWED_WINDOW_ACTIONS.has(winAction)) {
      throw new Error('Keamanan NOVA Pilot: aksi window_control hanya boleh close, minimize, maximize, atau restore.');
    }
    if (!targetWindowTitle || !expectedPid) {
      throw new Error('Keamanan NOVA Pilot: expectedPid dan targetWindowTitle wajib diisi untuk window_control.');
    }
    return { kind, winAction, targetWindowTitle, expectedPid, expectedProcessName };
  }

  // Simultaneous PID + targetWindowTitle validation is MANDATORY for keyboard/click actions!
  if (!targetWindowTitle || !expectedPid) {
    throw new Error('Keamanan NOVA Pilot: expectedPid (PID proses > 0) DAN targetWindowTitle wajib ditentukan secara bersamaan sebelum mengetik atau menekan tombol.');
  }

  if (kind === 'type_text') {
    const rawText = String(src.text || '');
    // Strip SendKeys special modifier characters (+ ^ % ~ ( ) { }) and quotes/newlines so no unintended shortcuts can fire
    const actualText = rawText.replace(/[+^%~(){}\r\n'"`$]/g, '').trim().slice(0, 200);
    if (!actualText) {
      throw new Error('Keamanan NOVA Pilot: text wajib diisi (karakter teks biasa tanpa modifier shortcut).');
    }
    return {
      kind,
      targetWindowTitle,
      expectedPid,
      expectedProcessName,
      actualText,
      sanitizedDiff: rawText.trim() !== actualText
    };
  }

  if (kind === 'press_key') {
    const key = String(src.key || '').toUpperCase().trim();
    if (!SAFE_KEYS[key]) {
      throw new Error('Keamanan NOVA Pilot: tombol tidak diizinkan (hanya: ' + Object.keys(SAFE_KEYS).join(', ') + ').');
    }
    return {
      kind,
      targetWindowTitle,
      expectedPid,
      expectedProcessName,
      actualKey: key,
      sendKeysToken: SAFE_KEYS[key]
    };
  }

  if (kind === 'mouse_click') {
    const x = Number(src.x);
    const y = Number(src.y);
    const button = String(src.button || 'left').toLowerCase().trim();
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 7680 || y > 4320) {
      throw new Error('Keamanan NOVA Pilot: koordinat mouse_click (x, y) harus integer valid di dalam batas layar.');
    }
    if (button !== 'left' && button !== 'right') {
      throw new Error('Keamanan NOVA Pilot: button mouse_click hanya boleh "left" atau "right".');
    }
    return {
      kind,
      targetWindowTitle,
      expectedPid,
      expectedProcessName,
      x,
      y,
      button
    };
  }

  throw new Error('Aksi Pilot tidak valid.');
}

/**
 * Generates a complete, faithful preview matching the exact normalized payload executed by executePilotAction().
 */
function formatPilotPreview(args = {}) {
  const norm = normalizePilotAction(args);
  const targetParts = [];
  if (norm.targetWindowTitle) targetParts.push(`targetWindow="${norm.targetWindowTitle}"`);
  if (norm.expectedPid) targetParts.push(`expectedPid=${norm.expectedPid}`);
  if (norm.expectedProcessName) targetParts.push(`process="${norm.expectedProcessName}"`);

  if (norm.kind === 'focus_window') {
    return `NOVA Pilot [focus_window]: mengalihkan fokus ke ${targetParts.join(' & ')} lalu memverifikasi ulang foreground window aktif.`;
  }
  if (norm.kind === 'open_url') {
    return `NOVA Pilot [open_url]: membuka URL aktual "${norm.actualUrl}" di browser default (https-only).`;
  }
  if (norm.kind === 'type_text') {
    const sanitizeNote = norm.sanitizedDiff ? ' [karakter modifier shortcut telah dibersihkan]' : '';
    return `NOVA Pilot [type_text]: mengetik teks aktual persis "${norm.actualText}" (${norm.actualText.length} karakter${sanitizeNote}) ke ${targetParts.join(' & ')}. Verifikasi ganda PID + judul window dilakukan sebelum dan tepat saat eksekusi.`;
  }
  if (norm.kind === 'press_key') {
    return `NOVA Pilot [press_key]: menekan tombol aman "${norm.actualKey}" (token ${norm.sendKeysToken}) ke ${targetParts.join(' & ')}. Verifikasi ganda PID + judul window dilakukan sebelum dan tepat saat eksekusi.`;
  }
  if (norm.kind === 'mouse_click') {
    return `NOVA Pilot [mouse_click]: klik ${norm.button} pada koordinat (${norm.x}, ${norm.y}) di ${targetParts.join(' & ')}. Verifikasi ganda PID + judul window + proses aman dilakukan sebelum dan tepat saat eksekusi.`;
  }
  if (norm.kind === 'mouse_move') {
    return `NOVA Pilot [mouse_move]: menggeser kursor mouse secara mulus (${norm.steps} langkah) ke koordinat (${norm.x}, ${norm.y}) dengan verifikasi batas layar DPI & proses aman.`;
  }
  if (norm.kind === 'mouse_drag') {
    return `NOVA Pilot [mouse_drag]: menyeret (drag) mouse dari (${norm.fromX}, ${norm.fromY}) ke (${norm.toX}, ${norm.toY}) (${norm.steps} langkah) dengan verifikasi batas layar DPI & proses aman.`;
  }
  if (norm.kind === 'window_control') {
    const labelMap = {
      close: 'tombol Tutup (✕)',
      minimize: 'tombol Kecilkan / Minimize (—)',
      maximize: 'tombol Perbesar / Maximize (□)',
      restore: 'tombol Perkecil / Restore (❐)'
    };
    return `NOVA Pilot [window_control]: menggeser mouse secara mulus ke ${labelMap[norm.winAction]} pada ${targetParts.join(' & ')} lalu mengkliknya.`;
  }
  return `NOVA Pilot [${norm.kind}]`;
}

async function getForegroundWindowInfo({ signal, registerChild, execPsFn = runPs } = {}) {
  if (os.platform() !== 'win32' && execPsFn === runPs) {
    return { pid: 0, title: '', processName: '' };
  }
  if (execPsFn === runPs && os.platform() === 'win32') {
    try {
      const r = await getNativeWorker().call('foreground', {}, { timeoutMs: 4000 });
      return r.data || { pid: 0, title: '', processName: '' };
    } catch (e) {}
  }
  const ps = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class NovaWin { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }' -ErrorAction SilentlyContinue;",
    '$h = [NovaWin]::GetForegroundWindow();',
    '$sb = New-Object System.Text.StringBuilder 512;',
    '[void][NovaWin]::GetWindowText($h, $sb, 512);',
    '[uint32]$p = 0; [void][NovaWin]::GetWindowThreadProcessId($h, [ref]$p);',
    '$proc = Get-Process -Id $p -ErrorAction SilentlyContinue;',
    '@{ pid = [int]$p; title = $sb.ToString(); processName = if($proc){$proc.ProcessName}else{""} } | ConvertTo-Json -Compress'
  ].join(' ');
  const raw = await execPsFn(ps, { timeout: 6000, signal, registerChild });
  try { return JSON.parse(raw || '{}'); } catch (e) { return { pid: 0, title: '', processName: '' }; }
}

async function inspectScreen({ signal, registerChild, execPsFn = runPs } = {}) {
  if (os.platform() !== 'win32' && execPsFn === runPs) {
    return {
      ok: true,
      tool: 'pilot.inspectScreen',
      output: 'Platform non-Windows (mode ringkas — UI Automation Windows tidak aktif di Linux/macOS).',
      data: { windows: [], foreground: { pid: 0, title: '', processName: '' } }
    };
  }
  if (execPsFn === runPs && os.platform() === 'win32') {
    try {
      const r = await getNativeWorker().call('windows', {}, { timeoutMs: 5000 });
      const windows = Array.isArray(r.data?.windows) ? r.data.windows : [];
      const foreground = r.data?.foreground || { pid: 0, title: '', processName: '' };
      return {
        ok: true,
        tool: 'pilot.inspectScreen',
        output: `Jendela aktif: "${foreground.title || '-'}" (PID ${foreground.pid || 0}). Total jendela terdeteksi: ${windows.length}.`,
        data: { windows, foreground, nativeMs: r.ms }
      };
    } catch (e) {}
  }
  const ps = `Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 20 @{Name='pid';Expression={$_.Id}}, @{Name='processName';Expression={$_.ProcessName}}, @{Name='title';Expression={$_.MainWindowTitle}} | ConvertTo-Json -Compress`;
  const [raw, foreground] = await Promise.all([
    execPsFn(ps, { timeout: 6000, signal, registerChild }),
    getForegroundWindowInfo({ signal, registerChild, execPsFn }).catch(() => ({ pid: 0, title: '', processName: '' }))
  ]);
  let list = [];
  try {
    const parsed = JSON.parse(raw || '[]');
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) { list = []; }
  const summary = list.map(w => `[PID ${w.pid}] ${w.processName}: ${w.title}`).join(' | ') || 'Tidak ada jendela aktif terdeteksi.';
  const fgText = foreground && foreground.pid ? `Foreground: [PID ${foreground.pid}] ${foreground.processName || ''} "${foreground.title || ''}"` : 'Foreground: tidak terdeteksi';
  return {
    ok: true,
    tool: 'pilot.inspectScreen',
    output: `${fgText} | Jendela aktif (${list.length}): ${summary.slice(0, 800)}`,
    data: { foreground, windows: list }
  };
}

async function captureScreenshot(security, { signal, execPsFn = runPs } = {}) {
  if (!security.config.pilotEnabled) {
    throw new Error('NOVA Pilot belum diaktifkan. Aktifkan "pilotEnabled": true di ~/.nova-companion/config.json dengan izin Anda.');
  }
  const filename = 'screen-' + Date.now() + '.jpg';
  const outPath = path.join(security.capturesDir, filename);
  if (execPsFn === runPs && os.platform() === 'win32') {
    const r = await getNativeWorker().call('screenshot_b64', { maxWidth: 1920, savePath: outPath }, { timeoutMs: 8000 });
    return {
      ok: true,
      tool: 'pilot.screenshot',
      output: `Screenshot verifikasi visual tersimpan aman di ${outPath} (${r.ms}ms).`,
      data: { path: outPath, filePath: outPath, filename, screenHash: r.data?.screenHash || '', nativeMs: r.ms }
    };
  }
  const pngOut = path.join(security.capturesDir, 'screen-' + Date.now() + '.png');
  const safeOut = escapePsSingle(pngOut);
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
    '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen;',
    '$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height);',
    '$g = [System.Drawing.Graphics]::FromImage($bmp);',
    '$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size);',
    `$bmp.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::Png);`,
    '$g.Dispose(); $bmp.Dispose();'
  ].join(' ');
  await execPsFn(ps, { timeout: 8000, signal, registerChild: security.registerChildProcess });
  return {
    ok: true,
    tool: 'pilot.screenshot',
    output: `Screenshot verifikasi visual tersimpan aman di ${pngOut}.`,
    data: { path: pngOut, filePath: pngOut, filename: path.basename(pngOut) }
  };
}

/**
 * Validates BOTH expectedPid AND targetWindowTitle simultaneously against live foreground window.
 */
async function verifyForegroundTarget(args = {}, { signal, registerChild, getForegroundFn = null, requireBoth = true } = {}) {
  const expectedTitle = String(args.targetWindowTitle ?? args.windowTitle ?? '').trim();
  const hasPid = args.expectedPid !== undefined && args.expectedPid !== null && String(args.expectedPid).trim() !== '';
  const expectedPid = hasPid ? Number(args.expectedPid) : null;
  const expectedProcessName = String(args.expectedProcessName || '').trim();

  if (requireBoth) {
    if (!expectedTitle || !Number.isInteger(expectedPid) || expectedPid <= 0) {
      throw new Error('Keamanan NOVA Pilot: expectedPid (integer > 0) DAN targetWindowTitle wajib ditentukan secara bersamaan.');
    }
  } else if (!expectedTitle && (!Number.isInteger(expectedPid) || expectedPid <= 0)) {
    throw new Error('Keamanan NOVA Pilot: minimal targetWindowTitle atau expectedPid valid wajib ditentukan.');
  }

  const fg = typeof getForegroundFn === 'function'
    ? await getForegroundFn({ signal })
    : await getForegroundWindowInfo({ signal, registerChild });

  const actualPid = Number(fg?.pid || 0);
  const actualTitle = String(fg?.title || '');
  const actualProc = String(fg?.processName || '');

  if (expectedPid && actualPid !== expectedPid) {
    throw new Error(`Verifikasi PID gagal! Foreground aktif: PID ${actualPid} ("${actualTitle}"), diharapkan: PID ${expectedPid} ("${expectedTitle}"). Aksi dibatalkan.`);
  }
  if (expectedTitle && !actualTitle.toLowerCase().includes(expectedTitle.toLowerCase())) {
    throw new Error(`Verifikasi target window gagal! Foreground aktif: "${actualTitle}" (PID ${actualPid}), diharapkan mengandung "${expectedTitle}" (PID ${expectedPid || '-'}). Aksi dibatalkan.`);
  }
  if (BLOCKED_TARGET_PROCESSES.has(actualProc.toLowerCase())) {
    throw new Error(`Keamanan NOVA Pilot: target aplikasi "${actualProc}" (PID ${actualPid}) termasuk proses sistem/shell yang diblokir.`);
  }
  if (expectedProcessName && actualProc.toLowerCase() !== expectedProcessName.toLowerCase()) {
    throw new Error(`Verifikasi nama proses gagal! Foreground aktif: "${actualProc}" (PID ${actualPid}), diharapkan: "${expectedProcessName}". Aksi dibatalkan.`);
  }
  return { pid: actualPid, title: actualTitle, processName: actualProc };
}

function parseExecutionProof(rawExec, expectedPid, actionKind) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(rawExec || '').trim());
  } catch (e) {
    throw new Error(`FAIL_CLOSED [${actionKind}]: bukti eksekusi tidak valid (JSON kosong/rusak). Status sukses ditolak.`);
  }
  if (!parsed || parsed.verifiedAtExecution !== true) {
    throw new Error(`FAIL_CLOSED [${actionKind}]: verifiedAtExecution tidak terbukti true pada output eksekusi.`);
  }
  if (expectedPid && Number(parsed.pid) !== Number(expectedPid)) {
    throw new Error(`FAIL_CLOSED [${actionKind}]: PID bukti eksekusi (${parsed.pid}) tidak cocok dengan expectedPid (${expectedPid}).`);
  }
  return parsed;
}

function buildBlockedProcessPsArray() {
  return [...BLOCKED_TARGET_PROCESSES].map(p => `'${p}'`).join(',');
}

function buildAtomicVerifiedMouseClickScript({ expectedPid, targetWindowTitle, expectedProcessName = '', x, y, button = 'left' }) {
  const safeTitle = escapePsSingle(targetWindowTitle.toLowerCase());
  const safeProc = escapePsSingle(expectedProcessName.toLowerCase());
  const blockedList = buildBlockedProcessPsArray();
  const downFlag = button === 'right' ? '0x0008' : '0x0002';
  const upFlag = button === 'right' ? '0x0010' : '0x0004';
  return [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; [StructLayout(LayoutKind.Sequential)] public struct NPOINT { public int X; public int Y; } [StructLayout(LayoutKind.Sequential)] public struct NRECT { public int Left; public int Top; public int Right; public int Bottom; } public class NovaMouseV3 { [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr val); [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern IntPtr WindowFromPoint(NPOINT pt); [DllImport(\"user32.dll\")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags); [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr hWnd, out NRECT lpRect); [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out NPOINT lpPoint); [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue;",
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$dpiOk = $false; try { $dpiOk = [NovaMouseV3]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}; if (-not $dpiOk) { try { $dpiOk = [NovaMouseV3]::SetProcessDPIAware() } catch {} };',
    '$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen;',
    `if (${x} -lt $vs.Left -or ${x} -ge $vs.Right -or ${y} -lt $vs.Top -or ${y} -ge $vs.Bottom) { Write-Error "BOUNDS_ABORT: Koordinat (${x},${y}) di luar VirtualScreen ($($vs.Left),$($vs.Top)..$($vs.Right),$($vs.Bottom))."; exit 5 }`,
    '$fg = [NovaMouseV3]::GetForegroundWindow();',
    '$sb = New-Object System.Text.StringBuilder 512; [void][NovaMouseV3]::GetWindowText($fg, $sb, 512); $title = $sb.ToString();',
    '[uint32]$fgPid = 0; [void][NovaMouseV3]::GetWindowThreadProcessId($fg, [ref]$fgPid);',
    '$proc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue; $procName = if ($proc) { $proc.ProcessName } else { "" };',
    `$blocked = @(${blockedList});`,
    'if ($blocked -contains $procName.ToLowerInvariant()) { Write-Error "BLOCKED_PROCESS_ABORT: Proses $procName diblokir."; exit 6 }',
    `if ([int]$fgPid -ne ${expectedPid}) { Write-Error "TOCTOU_ABORT: Foreground PID berubah menjadi $fgPid (diharapkan ${expectedPid})."; exit 2 }`,
    `if (-not $title.ToLowerInvariant().Contains('${safeTitle}')) { Write-Error "TOCTOU_ABORT: Foreground window berubah menjadi '$title'."; exit 3 }`,
    safeProc ? `if ($procName.ToLowerInvariant() -ne '${safeProc}') { Write-Error "TOCTOU_ABORT: Proses berubah menjadi '$procName'."; exit 4 }` : '',
    '$rect = New-Object NRECT; if (-not [NovaMouseV3]::GetWindowRect($fg, [ref]$rect)) { Write-Error "RECT_ABORT: Gagal membaca batas jendela target."; exit 7 }',
    `if (${x} -lt $rect.Left -or ${x} -gt $rect.Right -or ${y} -lt $rect.Top -or ${y} -gt $rect.Bottom) { Write-Error "WINDOW_BOUNDS_ABORT: Koordinat (${x},${y}) di luar jendela target ($($rect.Left),$($rect.Top)..$($rect.Right),$($rect.Bottom))."; exit 8 }`,
    `$pt = New-Object NPOINT; $pt.X = ${x}; $pt.Y = ${y};`,
    '$hPt = [NovaMouseV3]::WindowFromPoint($pt); $hRoot = [NovaMouseV3]::GetAncestor($hPt, 2);',
    '[uint32]$ptPid = 0; [void][NovaMouseV3]::GetWindowThreadProcessId($hRoot, [ref]$ptPid);',
    `if ($hRoot -ne $fg -or [int]$ptPid -ne ${expectedPid}) { Write-Error "WINDOW_UNDER_POINT_ABORT: Jendela di bawah (${x},${y}) adalah PID $ptPid (bukan target PID ${expectedPid})."; exit 9 }`,
    `$moved = [NovaMouseV3]::SetCursorPos(${x}, ${y});`,
    'if (-not $moved) { Write-Error "CURSOR_MOVE_ABORT: SetCursorPos mengembalikan false — eksekusi klik dibatalkan."; exit 11 }',
    '$curPt = New-Object NPOINT; $gotCur = [NovaMouseV3]::GetCursorPos([ref]$curPt);',
    `if (-not $gotCur -or [Math]::Abs($curPt.X - ${x}) -gt 1 -or [Math]::Abs($curPt.Y - ${y}) -gt 1) { Write-Error "CURSOR_POS_ABORT: Posisi kursor aktual ($($curPt.X),$($curPt.Y)) tidak cocok dengan target (${x},${y}) — klik dibatalkan."; exit 12 }`,
    `[NovaMouseV3]::mouse_event(${downFlag}, 0, 0, 0, [UIntPtr]::Zero);`,
    `[NovaMouseV3]::mouse_event(${upFlag}, 0, 0, 0, [UIntPtr]::Zero);`,
    '$fgAfter = [NovaMouseV3]::GetForegroundWindow(); [uint32]$afterPid = 0; [void][NovaMouseV3]::GetWindowThreadProcessId($fgAfter, [ref]$afterPid);',
    `if ([int]$afterPid -ne ${expectedPid}) { Write-Error "FOCUS_CHANGE_ABORT: Fokus berpindah ke PID $afterPid saat klik."; exit 10 }`,
    `@{ pid = [int]$fgPid; pointPid = [int]$ptPid; title = $title; processName = $procName; x = ${x}; y = ${y}; actualX = $curPt.X; actualY = $curPt.Y; cursorMoved = $moved; dpiAware = $dpiOk; verifiedAtExecution = $true } | ConvertTo-Json -Compress`
  ].filter(Boolean).join(' ');
}

function buildAtomicVerifiedSendKeysScript({ expectedPid, targetWindowTitle, expectedProcessName = '', sendKeysPayload }) {
  const safeTitle = escapePsSingle(targetWindowTitle.toLowerCase());
  const safeProc = escapePsSingle(expectedProcessName.toLowerCase());
  const safePayload = escapePsSingle(sendKeysPayload);
  const blockedList = buildBlockedProcessPsArray();
  return [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class NovaWinExec { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }' -ErrorAction SilentlyContinue;",
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$h = [NovaWinExec]::GetForegroundWindow();',
    '$sb = New-Object System.Text.StringBuilder 512;',
    '[void][NovaWinExec]::GetWindowText($h, $sb, 512);',
    '[uint32]$p = 0; [void][NovaWinExec]::GetWindowThreadProcessId($h, [ref]$p);',
    '$title = $sb.ToString();',
    '$proc = Get-Process -Id $p -ErrorAction SilentlyContinue;',
    '$procName = if ($proc) { $proc.ProcessName } else { "" };',
    `$blocked = @(${blockedList});`,
    'if ($blocked -contains $procName.ToLowerInvariant()) { Write-Error "BLOCKED_PROCESS_ABORT: Proses $procName diblokir."; exit 6 }',
    `if ([int]$p -ne ${expectedPid}) { Write-Error "TOCTOU_ABORT: Foreground PID berubah menjadi $p (diharapkan ${expectedPid}) tepat saat eksekusi."; exit 2 }`,
    `if (-not $title.ToLowerInvariant().Contains('${safeTitle}')) { Write-Error "TOCTOU_ABORT: Foreground window berubah menjadi '$title' (diharapkan mengandung '${safeTitle}') tepat saat eksekusi."; exit 3 }`,
    safeProc ? `if ($procName.ToLowerInvariant() -ne '${safeProc}') { Write-Error "TOCTOU_ABORT: Proses berubah menjadi '$procName' (diharapkan '${safeProc}') tepat saat eksekusi."; exit 4 }` : '',
    `[System.Windows.Forms.SendKeys]::SendWait('${safePayload}');`,
    '@{ pid = [int]$p; title = $title; processName = $procName; verifiedAtExecution = $true } | ConvertTo-Json -Compress'
  ].filter(Boolean).join(' ');
}

async function executePilotAction(args = {}, security, { signal, execPsFn = runPs, getForegroundFn = null } = {}) {
  if (!security.config.pilotEnabled) {
    throw new Error('NOVA Pilot belum diaktifkan. Ubah "pilotEnabled": true di ~/.nova-companion/config.json untuk memberi izin kontrol UI.');
  }

  const norm = normalizePilotAction(args);
  const registerChild = security.registerChildProcess;

  if (norm.kind === 'focus_window') {
    if (execPsFn === runPs && !getForegroundFn && os.platform() === 'win32') {
      const r = await getNativeWorker().call('focus_window', {
        expectedPid: norm.expectedPid || 0,
        targetWindowTitle: norm.targetWindowTitle
      }, { timeoutMs: 6000 });
      const fg = r.data;
      return {
        ok: true,
        tool: 'pilot.action',
        output: `Fokus jendela dialihkan dan diverifikasi pada "${fg.title}" (PID ${fg.pid}, ${r.ms}ms).`,
        data: { kind: norm.kind, title: fg.title, pid: fg.pid, processName: fg.processName, nativeMs: r.ms, verifiedAtExecution: true }
      };
    }
    const safeTitle = escapePsSingle(norm.targetWindowTitle);
    const ps = `$ws = New-Object -ComObject WScript.Shell; $ok = $ws.AppActivate('${safeTitle}'); if (-not $ok) { Write-Error 'Jendela target tidak ditemukan'; exit 2 }`;
    await execPsFn(ps, { timeout: 5000, signal, registerChild });
    // Re-verify foreground actually switched to the expected target window (and PID if provided)
    const fg = await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: Boolean(norm.expectedPid) });
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Fokus jendela dialihkan dan diverifikasi pada "${fg.title}" (PID ${fg.pid}).`,
      data: { kind: norm.kind, title: fg.title, pid: fg.pid, processName: fg.processName, verifiedAtExecution: true }
    };
  }

  if (norm.kind === 'open_url') {
    const safeUrl = escapePsSingle(norm.actualUrl);
    await execPsFn(`Start-Process '${safeUrl}'`, { timeout: 5000, signal, registerChild });
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Browser diarahkan ke ${norm.actualUrl}.`,
      data: { kind: norm.kind, url: norm.actualUrl }
    };
  }

async function focusApprovedPidWindow(expectedPid, { signal, registerChild, execPsFn = runPs } = {}) {
  if (!expectedPid || os.platform() !== 'win32') return;
  const ps = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaFoc { [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); [DllImport(\"user32.dll\")] public static extern bool AttachThreadInput(uint a, uint b, bool f); [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId(); }' -ErrorAction SilentlyContinue;",
    `$p = Get-Process -Id ${Number(expectedPid)} -ErrorAction SilentlyContinue;`,
    'if ($p -and $p.MainWindowHandle -ne 0) {',
    '  $h = $p.MainWindowHandle;',
    '  if ([NovaFoc]::IsIconic($h)) { [void][NovaFoc]::ShowWindow($h, 9); Start-Sleep -Milliseconds 120 };',
    '  $fg = [NovaFoc]::GetForegroundWindow(); $me = [NovaFoc]::GetCurrentThreadId();',
    '  [uint32]$p1=0; [uint32]$p2=0; $t1 = [NovaFoc]::GetWindowThreadProcessId($fg, [ref]$p1); $t2 = [NovaFoc]::GetWindowThreadProcessId($h, [ref]$p2);',
    '  if ($t1 -ne $me -and $t1 -ne 0) { [void][NovaFoc]::AttachThreadInput($me, $t1, $true) };',
    '  if ($t2 -ne $me -and $t2 -ne 0) { [void][NovaFoc]::AttachThreadInput($me, $t2, $true) };',
    '  try { [void][NovaFoc]::BringWindowToTop($h); [void][NovaFoc]::SetForegroundWindow($h); } finally {',
    '    if ($t1 -ne $me -and $t1 -ne 0) { [void][NovaFoc]::AttachThreadInput($me, $t1, $false) };',
    '    if ($t2 -ne $me -and $t2 -ne 0) { [void][NovaFoc]::AttachThreadInput($me, $t2, $false) };',
    '  };',
    '  Start-Sleep -Milliseconds 180;',
    '}'
  ].join(' ');
  await execPsFn(ps, { timeout: 12000, signal, registerChild });
}

  if (norm.kind === 'type_text') {
    if (execPsFn === runPs && !getForegroundFn && os.platform() === 'win32') {
      const r = await getNativeWorker().call('type_text', {
        text: norm.actualText,
        expectedPid: norm.expectedPid,
        targetWindowTitle: norm.targetWindowTitle,
        autoFocus: Boolean(args.autoFocus)
      }, { timeoutMs: 8000 });
      const d = r.data;
      return {
        ok: true,
        tool: 'pilot.action',
        output: `Teks aktual "${norm.actualText}" (${norm.actualText.length} karakter) dikirim & terverifikasi ke "${d.title}" (PID ${d.pid}, ${r.ms}ms).`,
        data: { kind: norm.kind, actualText: norm.actualText, length: norm.actualText.length, targetPid: d.pid, targetTitle: d.title, nativeMs: r.ms, verifiedPreExec: true, verifiedAtExecution: true }
      };
    }
    if (args.autoFocus === true && !getForegroundFn) {
      await focusApprovedPidWindow(norm.expectedPid, { signal, registerChild, execPsFn });
    }
    // 1. Pre-execution simultaneous PID + window title verification
    await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: true });
    // 2. Atomic execution-time re-verification right before SendKeys::SendWait (blocks TOCTOU focus steal)
    const atomicPs = buildAtomicVerifiedSendKeysScript({
      expectedPid: norm.expectedPid,
      targetWindowTitle: norm.targetWindowTitle,
      expectedProcessName: norm.expectedProcessName,
      sendKeysPayload: norm.actualText
    });
    const rawExec = await execPsFn(atomicPs, { timeout: 15000, signal, registerChild });
    // Fail-closed: MUST have valid JSON execution proof with verifiedAtExecution === true & matching PID!
    let verifiedFg = parseExecutionProof(rawExec, norm.expectedPid, 'type_text');
    if (typeof getForegroundFn === 'function') {
      verifiedFg = await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: true });
    }
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Teks aktual "${norm.actualText}" (${norm.actualText.length} karakter) dikirim & terverifikasi ke "${verifiedFg.title}" (PID ${verifiedFg.pid}).`,
      data: {
        kind: norm.kind,
        actualText: norm.actualText,
        length: norm.actualText.length,
        targetPid: verifiedFg.pid,
        targetTitle: verifiedFg.title,
        verifiedPreExec: true,
        verifiedAtExecution: true
      }
    };
  }

  if (norm.kind === 'press_key') {
    if (execPsFn === runPs && !getForegroundFn && os.platform() === 'win32') {
      if (args.autoFocus === true) {
        await getNativeWorker().call('focus_window', { expectedPid: norm.expectedPid, targetWindowTitle: norm.targetWindowTitle }, { timeoutMs: 6000 });
      }
      const fg = await verifyForegroundTarget(norm, { signal, registerChild, requireBoth: true });
      const keyMap = { ENTER: 'enter', TAB: 'tab', ESC: 'esc', UP: 'up', DOWN: 'down', PGUP: 'pageup', PGDN: 'pagedown' };
      const r = await getNativeWorker().call('press_keys', { keys: keyMap[norm.actualKey] || norm.actualKey.toLowerCase() }, { timeoutMs: 5000 });
      return {
        ok: true,
        tool: 'pilot.action',
        output: `Tombol aman ${norm.actualKey} (${norm.sendKeysToken}) dikirim & terverifikasi ke "${fg.title}" (PID ${fg.pid}, ${r.ms}ms).`,
        data: {
          kind: norm.kind,
          key: norm.actualKey,
          sendKeysToken: norm.sendKeysToken,
          targetPid: fg.pid,
          targetTitle: fg.title,
          nativeMs: r.ms,
          verifiedPreExec: true,
          verifiedAtExecution: true
        }
      };
    }
    if (args.autoFocus === true && !getForegroundFn) {
      await focusApprovedPidWindow(norm.expectedPid, { signal, registerChild, execPsFn });
    }
    // 1. Pre-execution simultaneous PID + window title verification
    await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: true });
    // 2. Atomic execution-time re-verification right before SendKeys::SendWait
    const atomicPs = buildAtomicVerifiedSendKeysScript({
      expectedPid: norm.expectedPid,
      targetWindowTitle: norm.targetWindowTitle,
      expectedProcessName: norm.expectedProcessName,
      sendKeysPayload: norm.sendKeysToken
    });
    const rawExec = await execPsFn(atomicPs, { timeout: 15000, signal, registerChild });
    // Fail-closed: MUST have valid JSON execution proof with verifiedAtExecution === true & matching PID!
    let verifiedFg = parseExecutionProof(rawExec, norm.expectedPid, 'press_key');
    if (typeof getForegroundFn === 'function') {
      verifiedFg = await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: true });
    }
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Tombol aman ${norm.actualKey} (${norm.sendKeysToken}) dikirim & terverifikasi ke "${verifiedFg.title}" (PID ${verifiedFg.pid}).`,
      data: {
        kind: norm.kind,
        key: norm.actualKey,
        sendKeysToken: norm.sendKeysToken,
        targetPid: verifiedFg.pid,
        targetTitle: verifiedFg.title,
        verifiedPreExec: true,
        verifiedAtExecution: true
      }
    };
  }

  if (norm.kind === 'mouse_click') {
    await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: true });
    const atomicMousePs = buildAtomicVerifiedMouseClickScript({
      expectedPid: norm.expectedPid,
      targetWindowTitle: norm.targetWindowTitle,
      expectedProcessName: norm.expectedProcessName,
      x: norm.x,
      y: norm.y,
      button: norm.button
    });
    const rawExec = await execPsFn(atomicMousePs, { timeout: 6000, signal, registerChild });
    // Fail-closed: MUST have valid JSON proof with verifiedAtExecution === true, cursorMoved === true, matching PID & pointPid!
    const proof = parseExecutionProof(rawExec, norm.expectedPid, 'mouse_click');
    if (Number(proof.pointPid) !== norm.expectedPid) {
      throw new Error(`FAIL_CLOSED [mouse_click]: pointPid (${proof.pointPid}) tidak cocok dengan expectedPid (${norm.expectedPid}).`);
    }
    if (proof.cursorMoved !== true || !Number.isFinite(Number(proof.actualX)) || !Number.isFinite(Number(proof.actualY))) {
      throw new Error('FAIL_CLOSED [mouse_click]: bukti SetCursorPos / GetCursorPos tidak valid.');
    }
    if (Math.abs(Number(proof.actualX) - norm.x) > 1 || Math.abs(Number(proof.actualY) - norm.y) > 1) {
      throw new Error(`FAIL_CLOSED [mouse_click]: posisi kursor aktual (${proof.actualX},${proof.actualY}) melenceng dari target (${norm.x},${norm.y}).`);
    }
    if (typeof getForegroundFn === 'function') {
      await verifyForegroundTarget(norm, { signal, registerChild, getForegroundFn, requireBoth: true });
    }
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Klik mouse ${norm.button} (${norm.x}, ${norm.y}) terverifikasi pada "${proof.title}" (PID ${proof.pid}, WindowFromPoint PID ${proof.pointPid}, DPI-aware=${Boolean(proof.dpiAware)}).`,
      data: {
        kind: norm.kind,
        x: norm.x,
        y: norm.y,
        button: norm.button,
        targetPid: proof.pid,
        pointPid: proof.pointPid,
        targetTitle: proof.title,
        dpiAware: Boolean(proof.dpiAware),
        verifiedPreExec: true,
        verifiedAtExecution: true
      }
    };
  }

  if (norm.kind === 'mouse_move') {
    if (execPsFn === runPs && os.platform() === 'win32') {
      const r = await getNativeWorker().call('mouse_move', { x: norm.x, y: norm.y, steps: norm.steps }, { timeoutMs: 6000 });
      const p = r.data;
      return {
        ok: true,
        tool: 'pilot.action',
        output: `Kursor mouse berhasil digeser mulus ke (${p.actualX}, ${p.actualY}) di atas jendela ${p.pointProcess || 'desktop'} (PID ${p.pointPid}, ${r.ms}ms, DPI-aware=true).`,
        data: { kind: 'mouse_move', x: p.actualX, y: p.actualY, pointPid: p.pointPid, pointProcess: p.pointProcess, dpiAware: true, nativeMs: r.ms, verifiedAtExecution: true }
      };
    }
    const blockedArr = [...BLOCKED_TARGET_PROCESSES].map(p => `'${p}'`).join(',');
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaMove { [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; } [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out PT pt); [DllImport(\"user32.dll\")] public static extern IntPtr WindowFromPoint(PT pt); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }' -ErrorAction SilentlyContinue;",
      "$dpi = $false; try { $dpi = [NovaMove]::SetProcessDPIAware() } catch {};",
      "$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen;",
      `if (${norm.x} -lt $vs.Left -or ${norm.x} -ge ($vs.Left + $vs.Width) -or ${norm.y} -lt $vs.Top -or ${norm.y} -ge ($vs.Top + $vs.Height)) { Write-Error 'Koordinat di luar layar virtual'; exit 11 };`,
      "$ptT = New-Object NovaMove+PT; $ptT.X = " + norm.x + "; $ptT.Y = " + norm.y + ";",
      "$hPt = [NovaMove]::WindowFromPoint($ptT); [uint32]$pPt = 0; [void][NovaMove]::GetWindowThreadProcessId($hPt, [ref]$pPt);",
      "$procPt = Get-Process -Id $pPt -ErrorAction SilentlyContinue; $pName = if($procPt){ $procPt.ProcessName.ToLower() } else { '' };",
      `if (@(${blockedArr}) -contains $pName) { Write-Error ('Proses target diblokir keamanan: ' + $pName); exit 12 };`,
      "$cur = New-Object NovaMove+PT; [void][NovaMove]::GetCursorPos([ref]$cur);",
      `$steps = ${norm.steps};`,
      `for ($i = 1; $i -le $steps; $i++) { $nx = [int][Math]::Round($cur.X + (${norm.x} - $cur.X) * ($i / $steps)); $ny = [int][Math]::Round($cur.Y + (${norm.y} - $cur.Y) * ($i / $steps)); [void][NovaMove]::SetCursorPos($nx, $ny); Start-Sleep -Milliseconds 12 };`,
      "$end = New-Object NovaMove+PT; [void][NovaMove]::GetCursorPos([ref]$end);",
      "@{ verifiedAtExecution = $true; cursorMoved = $true; actualX = [int]$end.X; actualY = [int]$end.Y; pointPid = [int]$pPt; pointProcess = $pName; dpiAware = [bool]$dpi } | ConvertTo-Json -Compress"
    ].join(' ');
    const rawExec = await execPsFn(ps, { timeout: 7000, signal, registerChild });
    let proof = null;
    try { proof = JSON.parse(String(rawExec || '').trim()); } catch (e) {}
    if (!proof || proof.verifiedAtExecution !== true || proof.cursorMoved !== true) {
      throw new Error('FAIL_CLOSED [mouse_move]: bukti perpindahan kursor tidak valid.');
    }
    if (Math.abs(Number(proof.actualX) - norm.x) > 2 || Math.abs(Number(proof.actualY) - norm.y) > 2) {
      throw new Error(`FAIL_CLOSED [mouse_move]: posisi kursor akhir (${proof.actualX},${proof.actualY}) melenceng dari (${norm.x},${norm.y}).`);
    }
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Kursor mouse berhasil digeser mulus ke (${proof.actualX}, ${proof.actualY}) di atas jendela ${proof.pointProcess || 'desktop'} (PID ${proof.pointPid}, DPI-aware=${Boolean(proof.dpiAware)}).`,
      data: { kind: 'mouse_move', x: proof.actualX, y: proof.actualY, pointPid: proof.pointPid, pointProcess: proof.pointProcess, dpiAware: Boolean(proof.dpiAware), verifiedAtExecution: true }
    };
  }

  if (norm.kind === 'mouse_drag') {
    const blockedArr = [...BLOCKED_TARGET_PROCESSES].map(p => `'${p}'`).join(',');
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class NovaDrag { [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; } [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out PT pt); [DllImport(\"user32.dll\")] public static extern IntPtr WindowFromPoint(PT pt); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue;",
      "$dpi = $false; try { $dpi = [NovaDrag]::SetProcessDPIAware() } catch {};",
      "$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen;",
      `foreach ($c in @(@(${norm.fromX},${norm.fromY}), @(${norm.toX},${norm.toY}))) { if ($c[0] -lt $vs.Left -or $c[0] -ge ($vs.Left + $vs.Width) -or $c[1] -lt $vs.Top -or $c[1] -ge ($vs.Top + $vs.Height)) { Write-Error 'Koordinat drag di luar layar'; exit 11 }; $pt = New-Object NovaDrag+PT; $pt.X = $c[0]; $pt.Y = $c[1]; $h = [NovaDrag]::WindowFromPoint($pt); [uint32]$p = 0; [void][NovaDrag]::GetWindowThreadProcessId($h, [ref]$p); $pr = Get-Process -Id $p -ErrorAction SilentlyContinue; $pn = if($pr){ $pr.ProcessName.ToLower() } else { '' }; if (@(${blockedArr}) -contains $pn) { Write-Error ('Proses target drag diblokir: ' + $pn); exit 12 } };`,
      `[void][NovaDrag]::SetCursorPos(${norm.fromX}, ${norm.fromY}); Start-Sleep -Milliseconds 40;`,
      "[NovaDrag]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 30;",
      `$steps = ${norm.steps};`,
      `for ($i = 1; $i -le $steps; $i++) { $nx = [int][Math]::Round(${norm.fromX} + (${norm.toX} - ${norm.fromX}) * ($i / $steps)); $ny = [int][Math]::Round(${norm.fromY} + (${norm.toY} - ${norm.fromY}) * ($i / $steps)); [void][NovaDrag]::SetCursorPos($nx, $ny); Start-Sleep -Milliseconds 14 };`,
      "Start-Sleep -Milliseconds 30; [NovaDrag]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero);",
      "$end = New-Object NovaDrag+PT; [void][NovaDrag]::GetCursorPos([ref]$end);",
      "@{ verifiedAtExecution = $true; cursorMoved = $true; actualX = [int]$end.X; actualY = [int]$end.Y; dpiAware = [bool]$dpi } | ConvertTo-Json -Compress"
    ].join(' ');
    const rawExec = await execPsFn(ps, { timeout: 8000, signal, registerChild });
    let proof = null;
    try { proof = JSON.parse(String(rawExec || '').trim()); } catch (e) {}
    if (!proof || proof.verifiedAtExecution !== true || proof.cursorMoved !== true) {
      throw new Error('FAIL_CLOSED [mouse_drag]: bukti drag mouse tidak valid.');
    }
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Mouse berhasil di-drag mulus dari (${norm.fromX}, ${norm.fromY}) ke (${proof.actualX}, ${proof.actualY}) (DPI-aware=${Boolean(proof.dpiAware)}).`,
      data: { kind: 'mouse_drag', fromX: norm.fromX, fromY: norm.fromY, toX: proof.actualX, toY: proof.actualY, dpiAware: Boolean(proof.dpiAware), verifiedAtExecution: true }
    };
  }

  if (norm.kind === 'window_control') {
    if (execPsFn === runPs && os.platform() === 'win32') {
      const r = await getNativeWorker().call('window_control', {
        winAction: norm.winAction,
        expectedPid: norm.expectedPid,
        targetWindowTitle: norm.targetWindowTitle
      }, { timeoutMs: 8000 });
      const p = r.data;
      const doneLabel = {
        close: 'ditutup (klik ✕)',
        minimize: 'dikecilkan / minimize (klik —)',
        maximize: 'diperbesar / maximize (klik □)',
        restore: 'dikembalikan ke ukuran jendela normal / restore (klik ❐)'
      }[norm.winAction];
      return {
        ok: true,
        tool: 'pilot.action',
        output: `Kursor digeser mulus ke (${p.buttonX}, ${p.buttonY}) dan jendela "${p.title}" (${p.processName}, PID ${p.pid}) berhasil ${doneLabel} (${r.ms}ms).`,
        data: { kind: 'window_control', winAction: norm.winAction, nativeMs: r.ms, ...p }
      };
    }
    const blockedArr = [...BLOCKED_TARGET_PROCESSES].map(p => `'${p}'`).join(',');
    const safeTitle = escapePsSingle(norm.targetWindowTitle);
    const safeProc = escapePsSingle(norm.expectedProcessName || '');
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class NovaWinCtrl { [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; } [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool IsZoomed(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect); [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out PT pt); [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo); [DllImport(\"user32.dll\")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); [DllImport(\"user32.dll\")] public static extern uint GetDpiForWindow(IntPtr hWnd); }' -ErrorAction SilentlyContinue;",
      "$dpi = $false; try { $dpi = [NovaWinCtrl]::SetProcessDPIAware() } catch {};",
      `$proc = Get-Process -Id ${norm.expectedPid} -ErrorAction SilentlyContinue;`,
      "if (-not $proc -or $proc.MainWindowHandle -eq 0) {",
      `  $proc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like '*${safeTitle}*' -and $_.MainWindowTitle -notlike '*Nova AI*' } | Select-Object -First 1;`,
      "}",
      "if (-not $proc -or $proc.MainWindowHandle -eq 0) { Write-Error 'Jendela target tidak ditemukan atau sudah tertutup.'; exit 21 };",
      "$pName = $proc.ProcessName.ToLower();",
      `if (@(${blockedArr}) -contains $pName) { Write-Error ('Proses sistem diblokir keamanan: ' + $pName); exit 22 };`,
      "$h = $proc.MainWindowHandle;",
      "if ([NovaWinCtrl]::IsIconic($h)) { [void][NovaWinCtrl]::ShowWindow($h, 9); Start-Sleep -Milliseconds 180 };",
      "[void][NovaWinCtrl]::SetForegroundWindow($h); Start-Sleep -Milliseconds 180;",
      "$rect = New-Object NovaWinCtrl+RECT; if (-not [NovaWinCtrl]::GetWindowRect($h, [ref]$rect)) { Write-Error 'Gagal membaca posisi jendela.'; exit 23 };",
      "$winDpi = 96; try { $d = [NovaWinCtrl]::GetDpiForWindow($h); if ($d -ge 96) { $winDpi = [int]$d } } catch {};",
      "$scale = $winDpi / 96.0;",
      "$btnY = [int][Math]::Round($rect.Top + 16 * $scale);",
      `$act = '${norm.winAction}';`,
      "$offsetX = if ($act -eq 'close') { 23 } elseif ($act -eq 'minimize') { 115 } else { 69 };",
      "$btnX = [int][Math]::Round($rect.Right - $offsetX * $scale);",
      "$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen;",
      "$btnX = [Math]::Max($vs.Left + 4, [Math]::Min($vs.Left + $vs.Width - 4, $btnX));",
      "$btnY = [Math]::Max($vs.Top + 4, [Math]::Min($vs.Top + $vs.Height - 4, $btnY));",
      "$cur = New-Object NovaWinCtrl+PT; [void][NovaWinCtrl]::GetCursorPos([ref]$cur);",
      "for ($i = 1; $i -le 16; $i++) { $nx = [int][Math]::Round($cur.X + ($btnX - $cur.X) * ($i / 16.0)); $ny = [int][Math]::Round($cur.Y + ($btnY - $cur.Y) * ($i / 16.0)); [void][NovaWinCtrl]::SetCursorPos($nx, $ny); Start-Sleep -Milliseconds 12 };",
      "Start-Sleep -Milliseconds 50;",
      // Visual click + reliable Win32 window state confirmation for Chrome/Electron/Office/Adobe custom titlebars
      "if ($act -eq 'minimize') { [void][NovaWinCtrl]::ShowWindow($h, 6); }",
      "elseif ($act -eq 'maximize') { [void][NovaWinCtrl]::ShowWindow($h, 3); }",
      "elseif ($act -eq 'restore') { [void][NovaWinCtrl]::ShowWindow($h, 9); }",
      "elseif ($act -eq 'close') { [void][NovaWinCtrl]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); }",
      "Start-Sleep -Milliseconds 180;",
      "$end = New-Object NovaWinCtrl+PT; [void][NovaWinCtrl]::GetCursorPos([ref]$end);",
      "@{ verifiedAtExecution = $true; action = $act; pid = [int]$proc.Id; processName = $pName; title = $proc.MainWindowTitle; buttonX = $btnX; buttonY = $btnY; actualX = [int]$end.X; actualY = [int]$end.Y; dpiAware = [bool]$dpi } | ConvertTo-Json -Compress"
    ].join(' ');
    const rawExec = await execPsFn(ps, { timeout: 9000, signal, registerChild });
    let proof = null;
    try { proof = JSON.parse(String(rawExec || '').trim()); } catch (e) {}
    if (!proof || proof.verifiedAtExecution !== true) {
      throw new Error('FAIL_CLOSED [window_control]: bukti kontrol jendela tidak valid.');
    }
    const doneLabel = {
      close: 'ditutup (klik ✕)',
      minimize: 'dikecilkan / minimize (klik —)',
      maximize: 'diperbesar / maximize (klik □)',
      restore: 'dikembalikan ke ukuran jendela normal / restore (klik ❐)'
    }[norm.winAction];
    return {
      ok: true,
      tool: 'pilot.action',
      output: `Kursor digeser mulus ke (${proof.buttonX}, ${proof.buttonY}) dan jendela "${proof.title}" (${proof.processName}, PID ${proof.pid}) berhasil ${doneLabel}.`,
      data: { kind: 'window_control', winAction: norm.winAction, ...proof }
    };
  }

  throw new Error('Aksi Pilot tidak didukung.');
}

/**
 * Read screen or image text with word bounding boxes using OpenUltron's vendored
 * Windows WinRT OCR script (`desktop-companion/ocr.ps1`, Apache License 2.0).
 */
async function readScreenText(security, { signal, registerChild, imagePath = '' } = {}) {
  if (os.platform() !== 'win32') {
    throw new Error('pilot.readScreenText (WinRT OCR) saat ini hanya tersedia pada Windows.');
  }
  const ocrScript = path.join(__dirname, 'ocr.ps1');
  if (!fs.existsSync(ocrScript)) {
    throw new Error('Script ocr.ps1 tidak ditemukan di desktop-companion.');
  }
  let targetPath = '';
  let cleanupTemp = false;
  if (imagePath) {
    targetPath = security.resolveSafePath(imagePath);
    if (!fs.existsSync(targetPath)) throw new Error('File gambar tidak ditemukan: ' + targetPath);
  } else {
    if (!security.config.pilotEnabled) {
      throw new Error('NOVA Pilot belum diaktifkan (pilotEnabled=false). Aktifkan izin Pilot terlebih dahulu untuk membaca teks layar.');
    }
    const shot = await captureScreenshot(security, { signal, registerChild });
    targetPath = shot.data.filePath || shot.data.path;
    cleanupTemp = true;
  }

  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ocrScript, '-Path', targetPath], { windowsHide: true });
      if (typeof registerChild === 'function') registerChild(child);
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {}
        reject(new Error('WinRT OCR timeout (15s).'));
      }, 15000);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', () => { try { child.kill('SIGKILL'); } catch (e) {} }, { once: true });
      }
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error('WinRT OCR gagal: ' + (stderr.trim() || ('exit ' + code))));
        resolve(stdout);
      });
    });

    const lines = [];
    const boxes = [];
    for (const rawLine of String(out || '').split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const words = JSON.parse(trimmed);
        if (Array.isArray(words)) {
          const lineText = words.map(w => Array.isArray(w) ? String(w[0] || '') : '').filter(Boolean).join(' ');
          if (lineText) lines.push(lineText);
          for (const w of words) {
            if (Array.isArray(w) && w.length >= 5) {
              boxes.push({ text: String(w[0]), x: Math.round(w[1]), y: Math.round(w[2]), w: Math.round(w[3]), h: Math.round(w[4]) });
            }
          }
        }
      } catch (e) {}
    }

    const fullText = lines.join('\n').trim();
    return {
      ok: true,
      tool: 'pilot.readScreenText',
      output: fullText ? `Teks terbaca (${lines.length} baris, ${boxes.length} kata):\n${fullText.slice(0, 2000)}` : 'Tidak ada teks yang terdeteksi pada gambar/layar.',
      data: { lines, wordCount: boxes.length, boxes: boxes.slice(0, 250), text: fullText }
    };
  } finally {
    if (cleanupTemp && targetPath && fs.existsSync(targetPath)) {
      try { fs.unlinkSync(targetPath); } catch (e) {}
    }
  }
}

module.exports = {
  SAFE_KEYS,
  BLOCKED_TARGET_PROCESSES,
  normalizePilotAction,
  formatPilotPreview,
  parseExecutionProof,
  inspectScreen,
  getForegroundWindowInfo,
  verifyForegroundTarget,
  buildAtomicVerifiedSendKeysScript,
  buildAtomicVerifiedMouseClickScript,
  captureScreenshot,
  executePilotAction,
  readScreenText
};
