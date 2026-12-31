#!/usr/bin/env node
'use strict';

/**
 * NOVA AI — Practical Daily Desktop Companion Launcher (Cross-Platform)
 * Commands:
 *   start [--fg] [--open] [--copy-token]   Start Companion (background by default)
 *   stop                                   Stop running background Companion
 *   status                                 Show Companion, Ollama & hardware status
 *   token [--copy]                         Display or copy pairing token
 *   doctor                                 Run full local health diagnostics
 *   setup-ollama [--model=...]             Auto-configure Ollama for this laptop's RAM/CPU
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { createSecurityManager } = require('./security');
const { probeOllama } = require('./tools');
const { detectHardwareProfile, findOllamaBinary, runSetup } = require('./ollama-setup');
const { HOST, PORT } = require('./server');

const WEB_URL = process.env.NOVA_WEB_URL || 'https://novaai-web-omega.vercel.app';
const STATE_DIR = path.join(os.homedir(), '.nova-companion');
const PID_FILE = path.join(STATE_DIR, 'companion.pid');
const LOG_FILE = path.join(STATE_DIR, 'companion.log');
const SERVER_SCRIPT = path.join(__dirname, 'server.js');

async function checkHealth(port = PORT) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 1800);
  try {
    const r = await fetch(`http://${HOST}:${port}/health`, { signal: ac.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function readPid() {
  try {
    const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch (e) {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

function copyToClipboard(text) {
  const plat = os.platform();
  try {
    if (plat === 'win32') {
      execFileSync('clip', [], { input: text, windowsHide: true });
      return true;
    }
    if (plat === 'darwin') {
      execFileSync('pbcopy', [], { input: text });
      return true;
    }
    for (const [cmd, args] of [['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']], ['wl-copy', []]]) {
      try { execFileSync(cmd, args, { input: text }); return true; } catch (e) {}
    }
  } catch (e) {}
  return false;
}

function openBrowserUrl(url) {
  const plat = os.platform();
  try {
    const cmd = plat === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : (plat === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]);
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch (e) {
    return false;
  }
}

async function cmdStart(flags) {
  const sec = createSecurityManager(STATE_DIR);
  const token = sec.getPairingToken();
  const existing = await checkHealth();

  if (existing && existing.ok) {
    console.log(`[OK] NOVA Desktop Companion sudah berjalan di http://${HOST}:${PORT} (v${existing.version || '1.2.0'})`);
  } else if (flags.fg) {
    console.log(`[*] Menjalankan NOVA Desktop Companion di foreground (http://${HOST}:${PORT})...`);
    const child = spawn(process.execPath, [SERVER_SCRIPT, ...(flags.showToken ? ['--show-token'] : [])], {
      stdio: 'inherit'
    });
    child.on('exit', code => process.exit(code || 0));
    return;
  } else {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const outFd = fs.openSync(LOG_FILE, 'a');
    const child = spawn(process.execPath, [SERVER_SCRIPT], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, outFd]
    });
    child.unref();
    fs.closeSync(outFd);
    fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');

    let healthy = null;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 250));
      healthy = await checkHealth();
      if (healthy && healthy.ok) break;
    }
    if (!healthy || !healthy.ok) {
      throw new Error(`NOVA Desktop Companion gagal merespons di http://${HOST}:${PORT}. Periksa log: ${LOG_FILE}`);
    }
    console.log(`[OK] NOVA Desktop Companion aktif di latar belakang (PID ${child.pid}) -> http://${HOST}:${PORT}`);
  }

  const ollama = await probeOllama(sec.config.ollamaUrl);
  console.log(`     Ollama     : ${ollama.running ? ('Aktif (' + (ollama.models.join(', ') || 'belum ada model') + ')') : 'Belum aktif (jalankan setup-ollama untuk mode offline)'}`);
  console.log(`     Workspace  : ${sec.config.allowedDirs.join(', ')}`);
  console.log(`     Log File   : ${LOG_FILE}`);
  console.log(`     Token File : ${path.join(STATE_DIR, 'token.secret')}`);

  if (flags.copyToken) {
    const copied = copyToClipboard(token);
    console.log(copied
      ? '[OK] Pairing Token disalin ke clipboard — langsung tempel di Agent Hub -> Perangkat & PC.'
      : `     Pairing Token: ${token}`);
  } else if (flags.showToken) {
    console.log(`     Pairing Token: ${token}`);
  } else {
    console.log(`     Pairing Token: ${token.slice(0, 9)}…${token.slice(-4)} (gunakan "token" atau "--copy-token")`);
  }

  if (flags.open) {
    openBrowserUrl(WEB_URL);
    console.log(`[OK] Membuka NOVA AI Web: ${WEB_URL}`);
  }
}

async function cmdStop() {
  const pid = readPid();
  if (!pid || !isPidAlive(pid)) {
    try { fs.unlinkSync(PID_FILE); } catch (e) {}
    const h = await checkHealth();
    if (h) {
      console.log(`[!] Companion berjalan di port ${PORT} tanpa PID file (mungkin dijalankan manual di terminal lain).`);
    } else {
      console.log('[OK] NOVA Desktop Companion tidak sedang berjalan.');
    }
    return;
  }
  try {
    if (os.platform() === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
    await new Promise(r => setTimeout(r, 400));
    try { fs.unlinkSync(PID_FILE); } catch (e) {}
    console.log(`[OK] NOVA Desktop Companion (PID ${pid}) berhasil dihentikan.`);
  } catch (e) {
    console.error('[ERROR] Gagal menghentikan PID ' + pid + ':', e.message || e);
    process.exitCode = 1;
  }
}

async function cmdStatus() {
  const sec = createSecurityManager(STATE_DIR);
  const health = await checkHealth();
  const ollama = await probeOllama(sec.config.ollamaUrl);
  const hw = detectHardwareProfile();
  const pid = readPid();

  console.log('=== NOVA Desktop Companion Status ===');
  console.log(`Companion  : ${health ? `AKTIF (v${health.version}, http://${HOST}:${PORT}, PID ${pid || 'manual'})` : 'TIDAK BERJALAN'}`);
  if (health) {
    console.log(`Emergency  : ${health.halted ? 'DIHENTIKAN (HALTED)' : 'Normal'}`);
    console.log(`NOVA Pilot : ${health.pilotEnabled ? 'Aktif (opt-in)' : 'Nonaktif (default aman)'}`);
  }
  console.log(`Ollama     : ${ollama.running ? `AKTIF (${ollama.models.join(', ') || 'belum ada model'})` : 'Tidak aktif'}`);
  console.log(`Default LLM: ${sec.config.defaultOllamaModel || '(otomatis: ' + hw.recommendedModel + ')'}`);
  console.log(`Hardware   : ${hw.cpuCores} cores · ${hw.freeMemGB}/${hw.totalMemGB} GB RAM · Rekomendasi: ${hw.recommendedModel}`);
  console.log(`Workspace  : ${sec.config.allowedDirs.join(', ')}`);
  console.log(`Token File : ${path.join(STATE_DIR, 'token.secret')}`);
}

async function cmdToken(flags) {
  const sec = createSecurityManager(STATE_DIR);
  const tok = sec.getPairingToken();
  if (flags.copy && copyToClipboard(tok)) {
    console.log('[OK] Pairing Token berhasil disalin ke clipboard.');
    return;
  }
  console.log(tok);
}

async function cmdDoctor() {
  const sec = createSecurityManager(STATE_DIR);
  const health = await checkHealth();
  const ollama = await probeOllama(sec.config.ollamaUrl);
  const ollamaBin = findOllamaBinary();
  const hw = detectHardwareProfile();
  const nodeMajor = Number(process.versions.node.split('.')[0]);

  console.log('=== NOVA Desktop Companion Doctor ===');
  console.log(`[${nodeMajor >= 18 ? 'PASS' : 'FAIL'}] Node.js ${process.versions.node} (min >= 18)`);
  console.log(`[${fs.existsSync(sec.config.allowedDirs[0]) ? 'PASS' : 'WARN'}] Workspace aman: ${sec.config.allowedDirs[0]}`);
  console.log(`[${health ? 'PASS' : 'INFO'}] Companion HTTP 127.0.0.1:${PORT}: ${health ? 'Berjalan' : 'Belum dijalankan (ketik: npm run launch)'}`);
  console.log(`[${ollamaBin ? 'PASS' : 'WARN'}] Binary Ollama: ${ollamaBin || 'Belum terpasang'}`);
  console.log(`[${ollama.running ? 'PASS' : 'WARN'}] Ollama Daemon (${sec.config.ollamaUrl}): ${ollama.running ? ('Aktif · ' + (ollama.models.join(', ') || 'belum ada model')) : 'Tidak aktif'}`);
  console.log(`[INFO] Rekomendasi model untuk laptop ini (${hw.totalMemGB} GB RAM, ${hw.cpuCores} core): ${hw.recommendedModel}`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = (args.find(a => !a.startsWith('-')) || 'start').toLowerCase();
  const flags = {
    fg: args.includes('--fg') || args.includes('--foreground'),
    open: args.includes('--open'),
    copyToken: args.includes('--copy-token') || args.includes('--copy'),
    copy: args.includes('--copy') || args.includes('--copy-token'),
    showToken: args.includes('--show-token')
  };
  const modelArg = args.find(a => a.startsWith('--model='));
  const customModel = modelArg ? modelArg.slice('--model='.length) : '';

  switch (cmd) {
    case 'start':
      await cmdStart(flags);
      break;
    case 'stop':
      await cmdStop();
      break;
    case 'restart':
      await cmdStop();
      await cmdStart(flags);
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'token':
      await cmdToken(flags);
      break;
    case 'doctor':
      await cmdDoctor();
      break;
    case 'setup-ollama':
      await runSetup({ pull: !args.includes('--no-pull'), testOffline: !args.includes('--no-test'), customModel });
      break;
    default:
      console.log('Penggunaan: node nova-launcher.js <start|stop|restart|status|token|doctor|setup-ollama> [--open] [--copy-token] [--fg]');
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('[ERROR]', err.message || err);
    process.exit(1);
  });
}

module.exports = { checkHealth, cmdStatus, cmdDoctor };
