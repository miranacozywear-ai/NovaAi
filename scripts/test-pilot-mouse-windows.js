#!/usr/bin/env node
'use strict';

/**
 * REAL Windows Win32 Mouse Control & Occluded-Window E2E Verification
 * Spawns real Windows Forms test windows (non-shell, isolated PIDs),
 * tests:
 *  1) Real visible target click (DPI-aware SetCursorPos + GetCursorPos + WindowFromPoint + GetWindowRect)
 *  2) Real occluded target click (TopMost covering window placed directly over click coords -> MUST ABORT!)
 */

const assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const { executePilotAction } = require('../desktop-companion/pilot');

function spawnTestWinForm(title, x, y, w, h, topMost = false) {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
    `$f = New-Object System.Windows.Forms.Form; $f.Text = '${title}'; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(${x},${y}); $f.Size = New-Object System.Drawing.Size(${w},${h}); $f.TopMost = $${topMost};`,
    '$f.Add_Shown({ $f.Activate() });',
    '[void]$f.ShowDialog();'
  ].join(' ');
  return spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true });
}

async function waitForWindow(titlePart, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `Get-Process | Where-Object { $_.MainWindowTitle -like '*${titlePart}*' } | Select-Object -First 1 Id, ProcessName, MainWindowTitle | ConvertTo-Json -Compress`
      ], { encoding: 'utf8', windowsHide: true }).trim();
      if (out) return JSON.parse(out);
    } catch (e) {}
    await new Promise(r => setTimeout(r, 250));
  }
  return null;
}

async function main() {
  // Spawn a real Notepad window (allowed non-shell process!)
  const np = spawn('notepad.exe', [], { windowsHide: false });
  let coverWin = null;
  const pilotSec = { config: { pilotEnabled: true }, registerChildProcess: () => () => {} };

  try {
    const npInfo = await waitForWindow('Notepad', 8000);
    assert.ok(npInfo && npInfo.Id, 'Real Notepad window did not appear');
    const npPid = Number(npInfo.Id);

    // Move Notepad to deterministic position (160, 120, 520x360) and activate via WScript.Shell AppActivate (PID)
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Mv { [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int h2, bool r); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd); }';
      $p = Get-Process -Id ${npPid};
      [void][Mv]::ShowWindow($p.MainWindowHandle, 9);
      [void][Mv]::MoveWindow($p.MainWindowHandle, 160, 120, 520, 360, $true);
      $ws = New-Object -ComObject WScript.Shell;
      [void]$ws.AppActivate(${npPid});
    `], { windowsHide: true });
    await new Promise(r => setTimeout(r, 450));

    // TEST 1: Real visible mouse_click inside Notepad at (360, 260)
    const clickRes = await executePilotAction({
      kind: 'mouse_click',
      x: 360,
      y: 260,
      button: 'left',
      targetWindowTitle: 'Notepad',
      expectedPid: npPid
    }, pilotSec);
    assert.strictEqual(clickRes.ok, true);
    assert.strictEqual(clickRes.data.verifiedAtExecution, true);
    assert.strictEqual(clickRes.data.targetPid, npPid);
    assert.strictEqual(clickRes.data.pointPid, npPid);
    console.log('[REAL-WIN32 PASS] Visible Notepad click:', clickRes.output);

    // TEST 2: Real Occluded Target — place a TopMost window directly covering (360, 260), keep Notepad focused, and attempt click -> MUST FAIL CLOSED!
    coverWin = spawnTestWinForm('NOVA_OCCLUDER_TEST', 200, 150, 360, 240, true);
    await waitForWindow('NOVA_OCCLUDER_TEST', 6000);
    // Re-focus Notepad behind the TopMost occluder so Foreground === Notepad, while WindowFromPoint(360, 260) === Occluder!
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Fg2 { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }';
      $p = Get-Process -Id ${npPid}; [void][Fg2]::SetForegroundWindow($p.MainWindowHandle);
    `], { windowsHide: true });
    await new Promise(r => setTimeout(r, 350));

    let blockedErr = '';
    try {
      await executePilotAction({
        kind: 'mouse_click',
        x: 360,
        y: 260,
        button: 'left',
        targetWindowTitle: 'Notepad',
        expectedPid: npPid
      }, pilotSec);
    } catch (e) {
      blockedErr = String(e.message || e);
    }
    assert.ok(blockedErr, 'Occluded window click MUST be blocked!');
    assert.match(blockedErr, /WINDOW_UNDER_POINT_ABORT|TOCTOU_ABORT|Verifikasi PID gagal|Verifikasi target window gagal/i);
    console.log('[REAL-WIN32 PASS] Occluded target click BLOCKED:', blockedErr.split('\n')[0]);
  } finally {
    try { execFileSync('taskkill', ['/PID', String(np.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) {}
    if (coverWin) {
      try { execFileSync('taskkill', ['/PID', String(coverWin.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) {}
    }
  }
}

main().catch(err => {
  console.error('[REAL-WIN32 FAIL]', err.message || err);
  process.exit(1);
});
