'use strict';

/**
 * NOVA AI — Persistent Native Win32/UIA Worker Client (Node.js <-> NovaNativeWorker.exe)
 * Eliminates repeated powershell.exe + Add-Type (csc.exe) cold compiles (3-6s -> <15ms p95!)
 * and provides real-time Global Esc-2x Emergency Stop events from native background thread.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');

const NATIVE_DIR = __dirname;
const CS_PATH = path.join(NATIVE_DIR, 'NovaNativeWorker.cs');
const CSC_EXE = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const WPF_DIR = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF';

function getCacheExePath() {
  const dir = path.join(os.homedir(), '.nova-companion', 'native-bin');
  fs.mkdirSync(dir, { recursive: true });
  const hash = crypto.createHash('sha256').update(fs.readFileSync(CS_PATH)).digest('hex').slice(0, 12);
  return path.join(dir, `NovaNativeWorker-${hash}.exe`);
}

function ensureCompiledExe() {
  if (os.platform() !== 'win32') return null;
  if (!fs.existsSync(CSC_EXE) || !fs.existsSync(CS_PATH)) return null;
  const exePath = getCacheExePath();
  if (fs.existsSync(exePath)) return exePath;

  const args = [
    '/nologo',
    '/optimize+',
    '/target:exe',
    `/out:${exePath}`,
    '/r:System.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Web.Extensions.dll',
    '/r:Microsoft.CSharp.dll',
    `/r:${path.join(WPF_DIR, 'WindowsBase.dll')}`,
    `/r:${path.join(WPF_DIR, 'UIAutomationClient.dll')}`,
    `/r:${path.join(WPF_DIR, 'UIAutomationTypes.dll')}`,
    CS_PATH
  ];
  execFileSync(CSC_EXE, args, { windowsHide: true, timeout: 20000, encoding: 'utf8' });
  return fs.existsSync(exePath) ? exePath : null;
}

class NativeWorkerClient extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.exePath = null;
    this.readyPromise = null;
    this.nextId = 0;
    this.pending = new Map();
    this.buf = '';
  }

  isSupported() {
    return os.platform() === 'win32' && fs.existsSync(CSC_EXE) && fs.existsSync(CS_PATH);
  }

  async ensureStarted() {
    if (!this.isSupported()) throw new Error('Native worker hanya tersedia pada Windows.');
    if (this.proc && !this.proc.killed && this.readyPromise) return this.readyPromise;

    this.exePath = ensureCompiledExe();
    if (!this.exePath) throw new Error('Gagal mengompilasi NovaNativeWorker.exe.');

    this.readyPromise = new Promise((resolve, reject) => {
      const child = spawn(this.exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.proc = child;
      this.buf = '';

      let settled = false;
      const startTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timeout memulai NovaNativeWorker.exe'));
        }
      }, 6000);

      child.stdout.on('data', (chunk) => {
        this.buf += chunk.toString('utf8');
        let nl;
        while ((nl = this.buf.indexOf('\n')) !== -1) {
          const raw = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!raw) continue;
          let msg;
          try { msg = JSON.parse(raw); } catch (e) { continue; }
          if (msg.event === 'ready') {
            if (!settled) {
              settled = true;
              clearTimeout(startTimer);
              resolve(msg);
            }
            this.emit('ready', msg);
            continue;
          }
          if (msg.event === 'global_esc_stop') {
            this.emit('global_esc_stop', msg);
            continue;
          }
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.ok) p.resolve({ ok: true, ms: msg.ms, data: msg.data });
            else p.reject(new Error(msg.error || 'Native worker command gagal.'));
          }
        }
      });

      child.on('exit', () => {
        this.proc = null;
        this.readyPromise = null;
        for (const [, p] of this.pending.entries()) {
          clearTimeout(p.timer);
          p.reject(new Error('Native worker berhenti sebelum menyelesaikan perintah.'));
        }
        this.pending.clear();
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(startTimer);
          reject(err);
        }
      });
    });

    return this.readyPromise;
  }

  async call(cmd, args = {}, { timeoutMs = 10000 } = {}) {
    await this.ensureStarted();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native worker timeout (${timeoutMs}ms) pada ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, cmd, args }) + '\n', 'utf8');
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  stop() {
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill(); } catch (e) {}
    }
    this.proc = null;
    this.readyPromise = null;
  }
}

let singleton = null;
function getNativeWorker() {
  if (!singleton) singleton = new NativeWorkerClient();
  return singleton;
}

module.exports = {
  NativeWorkerClient,
  getNativeWorker,
  ensureCompiledExe
};
