'use strict';

/**
 * NOVA Pilot — Modular Computer Use & Windows UI Automation Foundation
 * Strictly opt-in (`config.pilotEnabled === true`), gated by Preview -> Approval -> Emergency Stop -> Audit Log.
 *
 * Supported foundation actions:
 * - pilot.inspectScreen (read-only: lists active foreground window & visible top-level windows)
 * - pilot.screenshot (sensitive: captures screen to sandboxed capturesDir for visual verification)
 * - pilot.action (sensitive, opt-in: previewed UI actions like focus_window, open_url — safe Win32 calls, no arbitrary shell)
 */

const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function runPs(script, { timeout = 8000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (os.platform() !== 'win32') {
      return reject(new Error('NOVA Pilot UI Automation saat ini hanya mendukung Windows.'));
    }
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout,
      windowsHide: true,
      signal
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message || 'PowerShell UI Automation gagal.'));
      resolve(String(stdout || '').trim());
    });
  });
}

async function inspectScreen({ signal } = {}) {
  if (os.platform() !== 'win32') {
    return { ok: true, tool: 'pilot.inspectScreen', output: 'Platform non-Windows (mode ringkas).', data: { windows: [] } };
  }
  const ps = `Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 15 ProcessName, MainWindowTitle | ConvertTo-Json -Compress`;
  const raw = await runPs(ps, { timeout: 6000, signal });
  let list = [];
  try {
    const parsed = JSON.parse(raw || '[]');
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) { list = []; }
  const summary = list.map(w => `${w.ProcessName}: ${w.MainWindowTitle}`).join(' | ') || 'Tidak ada jendela aktif terdeteksi.';
  return {
    ok: true,
    tool: 'pilot.inspectScreen',
    output: `Jendela aktif (${list.length}): ${summary.slice(0, 800)}`,
    data: { windows: list }
  };
}

async function captureScreenshot(security, { signal } = {}) {
  if (!security.config.pilotEnabled) {
    throw new Error('NOVA Pilot belum diaktifkan. Aktifkan "pilotEnabled": true di ~/.nova-companion/config.json dengan izin Anda.');
  }
  const filename = 'screen-' + Date.now() + '.png';
  const outPath = path.join(security.capturesDir, filename);
  const safeOut = outPath.replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
    '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen;',
    '$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height);',
    '$g = [System.Drawing.Graphics]::FromImage($bmp);',
    '$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size);',
    `$bmp.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::Png);`,
    '$g.Dispose(); $bmp.Dispose();'
  ].join(' ');
  await runPs(ps, { timeout: 8000, signal });
  return {
    ok: true,
    tool: 'pilot.screenshot',
    output: `Screenshot verifikasi visual tersimpan aman di ${outPath}.`,
    data: { path: outPath, filename }
  };
}

const SAFE_KEYS = Object.freeze({
  ENTER: '{ENTER}',
  TAB: '{TAB}',
  ESC: '{ESC}',
  UP: '{UP}',
  DOWN: '{DOWN}',
  PGUP: '{PGUP}',
  PGDN: '{PGDN}'
});

async function getForegroundWindowInfo({ signal } = {}) {
  if (os.platform() !== 'win32') return { pid: 0, title: '', processName: '' };
  const ps = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class NovaWin { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }';",
    '$h = [NovaWin]::GetForegroundWindow();',
    '$sb = New-Object System.Text.StringBuilder 256;',
    '[void][NovaWin]::GetWindowText($h, $sb, 256);',
    '[uint32]$p = 0; [void][NovaWin]::GetWindowThreadProcessId($h, [ref]$p);',
    '$proc = Get-Process -Id $p -ErrorAction SilentlyContinue;',
    '@{ pid = [int]$p; title = $sb.ToString(); processName = if($proc){$proc.ProcessName}else{""} } | ConvertTo-Json -Compress'
  ].join(' ');
  const raw = await runPs(ps, { timeout: 6000, signal });
  try { return JSON.parse(raw || '{}'); } catch (e) { return { pid: 0, title: '', processName: '' }; }
}

async function verifyForegroundTarget(args = {}, { signal } = {}) {
  const expectedTitle = String(args.targetWindowTitle || args.windowTitle || '').trim();
  const expectedPid = args.expectedPid != null ? Number(args.expectedPid) : null;
  if (!expectedTitle && !expectedPid) {
    throw new Error('Keamanan NOVA Pilot: targetWindowTitle atau expectedPid wajib ditentukan sebelum mengetik/menekan tombol.');
  }
  const fg = await getForegroundWindowInfo({ signal });
  if (expectedPid && Number(fg.pid) !== expectedPid) {
    throw new Error(`Foreground PID tidak cocok! Aktif: PID ${fg.pid} ("${fg.title}"), diharapkan: PID ${expectedPid}. Aksi dibatalkan.`);
  }
  if (expectedTitle && !String(fg.title || '').toLowerCase().includes(expectedTitle.toLowerCase())) {
    throw new Error(`Foreground window tidak cocok! Aktif: "${fg.title}" (PID ${fg.pid}), diharapkan mengandung "${expectedTitle}". Aksi dibatalkan.`);
  }
  return fg;
}

async function executePilotAction(args = {}, security, { signal } = {}) {
  if (!security.config.pilotEnabled) {
    throw new Error('NOVA Pilot belum diaktifkan. Ubah "pilotEnabled": true di ~/.nova-companion/config.json untuk memberi izin kontrol UI.');
  }
  const kind = String(args.kind || '').toLowerCase().trim();
  if (kind === 'focus_window') {
    const title = String(args.windowTitle || '').replace(/['"`$;|&<>]/g, '').trim().slice(0, 80);
    if (!title) throw new Error('windowTitle wajib diisi.');
    const ps = `$ws = New-Object -ComObject WScript.Shell; $ok = $ws.AppActivate('${title}'); if (-not $ok) { throw 'Jendela tidak ditemukan' }`;
    await runPs(ps, { timeout: 5000, signal });
    const fg = await getForegroundWindowInfo({ signal });
    return { ok: true, tool: 'pilot.action', output: `Fokus jendela dialihkan ke "${fg.title || title}" (PID ${fg.pid}).`, data: { kind, title: fg.title || title, pid: fg.pid } };
  }
  if (kind === 'open_url') {
    const url = String(args.url || '').trim();
    if (!/^https:\/\//i.test(url) || url.length > 400) {
      throw new Error('open_url hanya mengizinkan tautan https:// yang valid.');
    }
    const safeUrl = url.replace(/'/g, "''");
    await runPs(`Start-Process '${safeUrl}'`, { timeout: 5000, signal });
    return { ok: true, tool: 'pilot.action', output: `Browser diarahkan ke ${url}.`, data: { kind, url } };
  }
  if (kind === 'type_text') {
    const fg = await verifyForegroundTarget(args, { signal });
    // Strip SendKeys special modifier characters (+ ^ % ~ ( ) { }) so no unintended shortcuts can fire!
    const text = String(args.text || '').replace(/[+^%~(){}\r\n'"`$]/g, '').trim().slice(0, 200);
    if (!text) throw new Error('text wajib diisi (karakter teks biasa tanpa shortcut).');
    const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${text}')`;
    await runPs(ps, { timeout: 5000, signal });
    return { ok: true, tool: 'pilot.action', output: `Teks (${text.length} karakter) dikirim ke "${fg.title}" (PID ${fg.pid}).`, data: { kind, length: text.length, targetPid: fg.pid, targetTitle: fg.title } };
  }
  if (kind === 'press_key') {
    const fg = await verifyForegroundTarget(args, { signal });
    const key = String(args.key || '').toUpperCase().trim();
    if (!SAFE_KEYS[key]) throw new Error('Tombol tidak diizinkan (hanya: ' + Object.keys(SAFE_KEYS).join(', ') + ').');
    const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${SAFE_KEYS[key]}')`;
    await runPs(ps, { timeout: 5000, signal });
    return { ok: true, tool: 'pilot.action', output: `Tombol aman ${key} ditekan pada "${fg.title}" (PID ${fg.pid}).`, data: { kind, key, targetPid: fg.pid, targetTitle: fg.title } };
  }
  throw new Error('Aksi Pilot tidak didukung (didukung: focus_window, open_url, type_text, press_key).');
}

module.exports = {
  inspectScreen,
  getForegroundWindowInfo,
  verifyForegroundTarget,
  captureScreenshot,
  executePilotAction
};
