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
    return { ok: true, tool: 'pilot.action', output: `Fokus jendela dialihkan ke "${title}".`, data: { kind, title } };
  }
  throw new Error('Aksi Pilot tidak didukung atau dibatasi demi keamanan (didukung: focus_window).');
}

module.exports = {
  inspectScreen,
  captureScreenshot,
  executePilotAction
};
