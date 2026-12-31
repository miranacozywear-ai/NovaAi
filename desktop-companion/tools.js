'use strict';

/**
 * NOVA Desktop Companion — Local Tool Implementations
 * Real OS diagnostics, Ollama local AI, sandboxed file manager, safe app launcher, & scheduler.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { runNetworkDiagnostics, runNetworkOptimize } = require('./network');
const { inspectScreen, captureScreenshot, executePilotAction } = require('./pilot');

const SAFE_APPS = Object.freeze({
  notepad: { win32: ['notepad.exe'], darwin: ['open', '-a', 'TextEdit'], linux: ['gedit'] },
  calculator: { win32: ['calc.exe'], darwin: ['open', '-a', 'Calculator'], linux: ['gnome-calculator'] },
  explorer: { win32: ['explorer.exe'], darwin: ['open', '.'], linux: ['xdg-open', '.'] },
  vscode: { win32: ['code'], darwin: ['code'], linux: ['code'] }
});

async function probeOllama(ollamaUrl = 'http://127.0.0.1:11434', fetchImpl = fetch) {
  const base = String(ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2200);
  try {
    const resp = await fetchImpl(base + '/api/tags', { signal: ac.signal });
    if (!resp.ok) return { running: false, models: [], url: base };
    const json = await resp.json().catch(() => ({}));
    const models = Array.isArray(json.models) ? json.models.map(m => String(m.name || '')).filter(Boolean) : [];
    return { running: true, models, url: base };
  } catch (e) {
    return { running: false, models: [], url: base };
  } finally {
    clearTimeout(timer);
  }
}

async function runOllamaChat({ model = '', prompt = '', system = '', ollamaUrl = 'http://127.0.0.1:11434' } = {}, fetchImpl = fetch) {
  const base = String(ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const probe = await probeOllama(base, fetchImpl);
  if (!probe.running) throw new Error('Ollama tidak berjalan di ' + base + '. Jalankan Ollama terlebih dahulu.');
  const targetModel = String(model || probe.models[0] || '').trim();
  if (!targetModel) throw new Error('Belum ada model terpasang di Ollama. Jalankan "ollama pull gemma3:4b" atau "ollama pull llama3.2".');

  const t0 = Date.now();
  const messages = [];
  if (system) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt || 'Halo') });

  const resp = await fetchImpl(base + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: targetModel, messages, stream: false })
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json.error || ('Ollama HTTP ' + resp.status));
  const text = String(json?.message?.content || '').trim();
  return {
    ok: true,
    provider: 'ollama',
    model: targetModel,
    ms: Date.now() - t0,
    text
  };
}

async function runDiagnostics(security, fetchImpl = fetch) {
  const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
  const usedPct = Math.round(((totalMemMB - freeMemMB) / Math.max(1, totalMemMB)) * 100);
  const cpus = os.cpus() || [];
  const ollama = await probeOllama(security.config.ollamaUrl, fetchImpl);

  const data = {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    hostname: os.hostname(),
    cpuModel: cpus[0]?.model || 'Unknown',
    cpuCores: cpus.length,
    totalMemMB,
    freeMemMB,
    usedMemPct: usedPct,
    uptimeMinutes: Math.round(os.uptime() / 60),
    allowedDirs: security.config.allowedDirs,
    ollama
  };

  const summary = [
    `OS: ${data.platform} ${data.release} (${data.arch})`,
    `CPU: ${data.cpuModel} (${data.cpuCores} core)`,
    `RAM: ${data.freeMemMB} MB bebas / ${data.totalMemMB} MB (${data.usedMemPct}% terpakai)`,
    `Ollama Lokal: ${ollama.running ? ('Aktif · ' + (ollama.models.join(', ') || 'belum ada model')) : 'Tidak aktif'}`
  ].join(' | ');

  return { ok: true, tool: 'system.diagnostics', output: summary, data };
}

function createScheduler(stateDir, onRunTask) {
  const schedPath = path.join(stateDir, 'schedules.json');
  let tasks = [];
  if (fs.existsSync(schedPath)) {
    try { tasks = JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch (e) { tasks = []; }
  }
  const timers = new Map();

  function save() {
    fs.writeFileSync(schedPath, JSON.stringify(tasks, null, 2), 'utf8');
  }

  function arm(task) {
    if (timers.has(task.id)) clearInterval(timers.get(task.id));
    const ms = Math.max(1, Number(task.intervalMinutes) || 60) * 60 * 1000;
    const h = setInterval(() => {
      task.lastRunAt = new Date().toISOString();
      save();
      if (typeof onRunTask === 'function') onRunTask(task);
    }, ms);
    h.unref();
    timers.set(task.id, h);
  }

  tasks.forEach(arm);

  return {
    list: () => tasks.slice(),
    add: ({ name, intervalMinutes = 60, action = 'system.diagnostics' } = {}) => {
      const SAFE_ACTIONS = new Set(['system.diagnostics', 'network.diagnostics', 'ollama.status']);
      const safeAction = String(action || 'system.diagnostics').trim();
      if (!SAFE_ACTIONS.has(safeAction)) {
        throw new Error('Aksi jadwal ditolak: scheduler hanya mengizinkan tool read-only (system.diagnostics, network.diagnostics, ollama.status).');
      }
      const id = 'SCH-' + Date.now().toString(36).toUpperCase();
      const t = {
        id,
        name: String(name || 'Tugas Terjadwal').slice(0, 80),
        intervalMinutes: Math.max(1, Math.min(10080, Number(intervalMinutes) || 60)),
        action: safeAction,
        createdAt: new Date().toISOString(),
        lastRunAt: null
      };
      tasks.push(t);
      save();
      arm(t);
      return t;
    },
    remove: (id) => {
      const idx = tasks.findIndex(t => t.id === id);
      if (idx === -1) throw new Error('Jadwal tidak ditemukan: ' + id);
      if (timers.has(id)) { clearInterval(timers.get(id)); timers.delete(id); }
      const [removed] = tasks.splice(idx, 1);
      save();
      return removed;
    },
    stopAll: () => {
      for (const h of timers.values()) clearInterval(h);
      timers.clear();
    }
  };
}

function buildPreview(tool, args = {}, security) {
  switch (tool) {
    case 'files.write': {
      const target = security.resolveSafePath(args.path);
      const bytes = Buffer.byteLength(String(args.content || ''), 'utf8');
      const exists = fs.existsSync(target);
      return `${exists ? 'Menimpa' : 'Membuat'} file "${target}" (${bytes} byte). Backup rollback otomatis akan dibuat.`;
    }
    case 'files.delete': {
      const target = security.resolveSafePath(args.path);
      return `Menghapus file "${target}". Backup rollback otomatis akan disimpan sebelum dihapus.`;
    }
    case 'apps.open': {
      const app = String(args.app || '').toLowerCase();
      return `Membuka aplikasi lokal "${app}"${args.target ? (' dengan target ' + String(args.target).slice(0, 80)) : ''}.`;
    }
    case 'scheduler.add':
      return `Menambah jadwal otomatis "${args.name || 'Tugas NOVA'}" setiap ${args.intervalMinutes || 60} menit (${args.action || 'system.diagnostics'}).`;
    case 'scheduler.remove':
      return `Menghapus tugas terjadwal ID ${args.id || ''}.`;
    case 'pilot.screenshot':
      return 'Mengambil tangkapan layar lokal untuk verifikasi visual NOVA Pilot (tersimpan di ~/.nova-companion/captures/).';
    case 'pilot.action': {
      const details = [
        `kind=${args.kind || 'unknown'}`,
        args.targetWindowTitle || args.windowTitle ? `window="${args.targetWindowTitle || args.windowTitle}"` : null,
        args.expectedPid != null ? `expectedPid=${args.expectedPid}` : null,
        args.url ? `url="${args.url}"` : null,
        args.text ? `text="${String(args.text).slice(0, 120)}" (${String(args.text).length} chars)` : null,
        args.key ? `key=${args.key}` : null
      ].filter(Boolean).join(', ');
      return `NOVA Pilot akan menjalankan aksi UI [${details}]. Verifikasi foreground window & PID aktif sebelum eksekusi.`;
    }
    case 'network.optimize':
      return `NOVA Network Optimizer akan menjalankan aksi="${args.action || 'flush_dns'}" (lokal OS Windows, tidak menyentuh router) + mengukur download, upload, latency, jitter & packet loss Sebelum dan Sesudah.`;
    default:
      return `Menjalankan tool ${tool} secara aman.`;
  }
}

async function executeLocalTool(tool, args = {}, security, scheduler, fetchImpl = fetch, { signal } = {}) {
  if (security.isHalted()) {
    throw new Error('Emergency Stop aktif. Semua eksekusi lokal diblokir.');
  }
  const t0 = Date.now();

  switch (tool) {
    case 'system.diagnostics': {
      const res = await runDiagnostics(security, fetchImpl);
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'network.diagnostics': {
      const res = await runNetworkDiagnostics({ signal });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'network.optimize': {
      const res = await runNetworkOptimize(args, { signal, registerChild: security.registerChildProcess });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'pilot.inspectScreen': {
      const res = await inspectScreen({ signal });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'pilot.screenshot': {
      const res = await captureScreenshot(security, { signal });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'pilot.action': {
      const res = await executePilotAction(args, security, { signal });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'ollama.status': {
      const ollama = await probeOllama(security.config.ollamaUrl, fetchImpl);
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        output: ollama.running ? ('Ollama aktif: ' + (ollama.models.join(', ') || 'belum ada model')) : 'Ollama tidak terdeteksi berjalan di 127.0.0.1:11434.',
        data: ollama
      };
    }

    case 'files.list': {
      const target = security.resolveSafePath(args.path || '');
      if (!fs.existsSync(target)) throw new Error('Direktori tidak ditemukan: ' + target);
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 100).map(e => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file'
      }));
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `List ${entries.length} item di ${target}` });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        output: `Ditemukan ${entries.length} item di ${target}: ` + entries.slice(0, 15).map(e => (e.type === 'dir' ? '[DIR] ' : '') + e.name).join(', '),
        data: { dir: target, entries }
      };
    }

    case 'files.read': {
      const target = security.resolveSafePath(args.path);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        throw new Error('File tidak ditemukan: ' + target);
      }
      const stat = fs.statSync(target);
      if (stat.size > 512 * 1024) throw new Error('Ukuran file melebihi batas baca aman 512 KB.');
      const text = fs.readFileSync(target, 'utf8');
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Baca ${target} (${stat.size} B)` });
      return { ok: true, tool, ms: Date.now() - t0, output: text.slice(0, 6000), data: { path: target, size: stat.size, content: text } };
    }

    case 'files.write': {
      const target = security.resolveSafePath(args.path);
      const rollbackId = security.createRollbackSnapshot(target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = String(args.content ?? '');
      fs.writeFileSync(target, content, 'utf8');
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Tulis ${target} (${Buffer.byteLength(content, 'utf8')} B)`, rollbackId });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        rollbackId,
        output: `File berhasil disimpan di ${target}. (Rollback ID: ${rollbackId})`,
        data: { path: target, rollbackId }
      };
    }

    case 'files.delete': {
      const target = security.resolveSafePath(args.path);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        throw new Error('File tidak ditemukan: ' + target);
      }
      const rollbackId = security.createRollbackSnapshot(target);
      fs.unlinkSync(target);
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Hapus ${target}`, rollbackId });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        rollbackId,
        output: `File ${target} berhasil dihapus. Dapat dikembalikan dengan Rollback ID: ${rollbackId}.`,
        data: { path: target, rollbackId }
      };
    }

    case 'apps.open': {
      const appKey = String(args.app || '').toLowerCase().trim();
      const plat = os.platform();
      if (appKey === 'browser') {
        const url = String(args.target || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('URL browser wajib diawali http:// atau https://.');
        const cmd = plat === 'win32' ? ['cmd', '/c', 'start', '', url] : (plat === 'darwin' ? ['open', url] : ['xdg-open', url]);
        spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' }).unref();
        security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Buka URL ${url}` });
        return { ok: true, tool, ms: Date.now() - t0, output: `Membuka browser ke ${url}.` };
      }
      const spec = SAFE_APPS[appKey];
      if (!spec || !spec[plat]) {
        throw new Error('Aplikasi tidak ada di daftar izin aman (diizinkan: notepad, calculator, explorer, vscode, browser).');
      }
      const cmd = spec[plat];
      spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' }).unref();
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Buka aplikasi ${appKey}` });
      return { ok: true, tool, ms: Date.now() - t0, output: `Aplikasi "${appKey}" berhasil dibuka.` };
    }

    case 'scheduler.list': {
      const list = scheduler.list();
      return { ok: true, tool, ms: Date.now() - t0, output: `Terdapat ${list.length} tugas terjadwal lokal.`, data: list };
    }

    case 'scheduler.add': {
      const added = scheduler.add(args);
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Tambah jadwal ${added.id}: ${added.name}` });
      return { ok: true, tool, ms: Date.now() - t0, output: `Jadwal "${added.name}" aktif setiap ${added.intervalMinutes} menit (${added.id}).`, data: added };
    }

    case 'scheduler.remove': {
      const removed = scheduler.remove(String(args.id || ''));
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Hapus jadwal ${removed.id}` });
      return { ok: true, tool, ms: Date.now() - t0, output: `Jadwal "${removed.name}" berhasil dihapus.`, data: removed };
    }

    default:
      throw new Error('Tool lokal tidak dikenali: ' + tool);
  }
}

module.exports = {
  SAFE_APPS,
  probeOllama,
  runOllamaChat,
  runDiagnostics,
  createScheduler,
  buildPreview,
  executeLocalTool
};
