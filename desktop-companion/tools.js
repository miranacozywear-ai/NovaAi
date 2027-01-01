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
const { inspectScreen, captureScreenshot, executePilotAction, formatPilotPreview, readScreenText } = require('./pilot');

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

async function runOllamaChat({ model = '', prompt = '', system = '', ollamaUrl = 'http://127.0.0.1:11434', signal } = {}, fetchImpl = fetch) {
  const base = String(ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const probe = await probeOllama(base, fetchImpl);
  if (!probe.running) throw new Error('Ollama tidak berjalan di ' + base + '. Jalankan Ollama terlebih dahulu.');
  const targetModel = String(model || probe.models[0] || '').trim();
  if (!targetModel) throw new Error('Belum ada model terpasang di Ollama. Jalankan "node desktop-companion/nova-launcher.js setup-ollama".');

  const t0 = Date.now();
  const messages = [];
  if (system) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt || 'Halo') });

  const maxTokens = Math.max(64, Math.min(1200, Number(arguments[0]?.maxTokens) || 220));
  const ctrl = new AbortController();
  const timeoutMs = Math.max(5000, Math.min(120000, Number(arguments[0]?.timeoutMs) || 75000));
  const timer = setTimeout(() => ctrl.abort(new Error('Ollama timeout (' + timeoutMs + 'ms)')), timeoutMs);
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  let resp;
  try {
    resp = await fetchImpl(base + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: targetModel,
        messages,
        stream: false,
        options: { num_predict: maxTokens, temperature: Number.isFinite(Number(arguments[0]?.temperature)) ? Number(arguments[0].temperature) : 0.15 }
      }),
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(timer);
  }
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
    if (timers.has(task.id)) { clearInterval(timers.get(task.id)); clearTimeout(timers.get(task.id)); }
    if (task.kind === 'agenda' || task.action === 'agenda.reminder') {
      if (task.scheduledFor) {
        const targetTs = Date.parse(task.scheduledFor);
        if (Number.isFinite(targetTs)) {
          const delay = targetTs - Date.now();
          if (delay > 0 && delay <= 7 * 24 * 3600 * 1000) {
            const h = setTimeout(() => {
              task.lastRunAt = new Date().toISOString();
              task.status = 'triggered';
              save();
              if (typeof onRunTask === 'function') onRunTask(task);
            }, delay);
            h.unref();
            timers.set(task.id, h);
          }
        }
      }
      return;
    }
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
    add: ({ name, kind = 'interval', intervalMinutes = 60, action = 'system.diagnostics', scheduledFor = '', notes = '' } = {}) => {
      const SAFE_ACTIONS = new Set(['system.diagnostics', 'network.diagnostics', 'ollama.status', 'agenda.reminder']);
      const safeKind = (kind === 'agenda' || action === 'agenda.reminder') ? 'agenda' : 'interval';
      const safeAction = safeKind === 'agenda' ? 'agenda.reminder' : String(action || 'system.diagnostics').trim();
      if (!SAFE_ACTIONS.has(safeAction)) {
        throw new Error('Aksi jadwal ditolak: scheduler hanya mengizinkan tool read-only (system.diagnostics, network.diagnostics, ollama.status) atau agenda.reminder.');
      }
      const id = (safeKind === 'agenda' ? 'AGD-' : 'SCH-') + Date.now().toString(36).toUpperCase();
      const t = {
        id,
        kind: safeKind,
        name: String(name || (safeKind === 'agenda' ? 'Agenda NOVA' : 'Tugas Terjadwal')).slice(0, 120),
        intervalMinutes: safeKind === 'agenda' ? null : Math.max(1, Math.min(10080, Number(intervalMinutes) || 60)),
        scheduledFor: safeKind === 'agenda' ? String(scheduledFor || '').slice(0, 80) : null,
        notes: String(notes || '').slice(0, 400),
        action: safeAction,
        status: 'scheduled',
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
      if (timers.has(id)) { clearInterval(timers.get(id)); clearTimeout(timers.get(id)); timers.delete(id); }
      const [removed] = tasks.splice(idx, 1);
      save();
      return removed;
    },
    stopAll: () => {
      for (const h of timers.values()) { clearInterval(h); clearTimeout(h); }
      timers.clear();
    }
  };
}

function buildPreview(tool, args = {}, security) {
  switch (tool) {
    case 'files.write': {
      const target = security.resolveSafePath(args.path);
      const text = String(args.content || '');
      const bytes = Buffer.byteLength(text, 'utf8');
      const exists = fs.existsSync(target);
      const snippet = text.trim().slice(0, 220).replace(/\s+/g, ' ');
      return `${exists ? 'Menimpa' : 'Membuat'} file "${target}" (${bytes} byte). Cuplikan isi: "${snippet}${text.length > 220 ? '…' : ''}". Backup rollback otomatis akan dibuat.`;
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
      if (args.kind === 'agenda' || args.action === 'agenda.reminder') {
        return `Menyimpan agenda/pengingat "${args.name || 'Agenda NOVA'}" untuk waktu "${args.scheduledFor || 'sesuai permintaan'}"${args.notes ? (' · Catatan: ' + String(args.notes).slice(0, 120)) : ''}.`;
      }
      return `Menambah jadwal otomatisasi "${args.name || 'Tugas NOVA'}" setiap ${args.intervalMinutes || 60} menit (${args.action || 'system.diagnostics'}).`;
    case 'scheduler.remove':
      return `Menghapus tugas terjadwal ID ${args.id || ''}.`;
    case 'pilot.screenshot':
      return 'Mengambil tangkapan layar lokal untuk verifikasi visual NOVA Pilot (tersimpan di ~/.nova-companion/captures/).';
    case 'pilot.action':
      return formatPilotPreview(args);
    case 'network.optimize':
      return `NOVA Network Optimizer akan menjalankan aksi="${args.action || 'flush_dns'}" (hanya menyegarkan cache DNS lokal OS, tidak menyentuh router & tidak otomatis menaikkan bandwidth ISP) dengan pengukuran berulang Sebelum dan Sesudah (median speed, DNS lookup, ping/p95/jitter/loss).`;
    default:
      return `Menjalankan tool ${tool} secara aman.`;
  }
}

async function executeLocalTool(tool, args = {}, security, scheduler, fetchImpl = fetch, { signal, memoryStore, toolRegistry } = {}) {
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
      const res = await runNetworkDiagnostics({ signal, registerChild: security.registerChildProcess, fetchImpl });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'network.optimize': {
      const res = await runNetworkOptimize(args, { signal, registerChild: security.registerChildProcess, fetchImpl });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: res.output });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'pilot.inspectScreen': {
      const res = await inspectScreen({ signal, registerChild: security.registerChildProcess });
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

    case 'pilot.readScreenText': {
      const res = await readScreenText(security, { signal, registerChild: security.registerChildProcess, imagePath: String(args.path || '') });
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `OCR membaca ${res.data.wordCount} kata` });
      return { ...res, ms: Date.now() - t0 };
    }

    case 'memory.save': {
      if (!memoryStore) throw new Error('PersistentMemoryStore tidak tersedia.');
      const saved = memoryStore.add(args.text, { category: args.category || 'general', source: args.source || 'agent', trust: args.trust || 'trusted' });
      security.logAudit({ action: 'memory.save', tool, status: saved.quarantined ? 'quarantined' : 'ok', detail: `Memori ${saved.id} (${saved.trust})` });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        output: saved.quarantined
          ? `Memori dikarantina (${saved.id}) karena pola mencurigakan (untrusted) dan tidak akan dipakai ulang ke model.`
          : `Memori tersimpan permanen (${saved.id}): "${saved.text}"`,
        data: saved
      };
    }

    case 'memory.search': {
      if (!memoryStore) throw new Error('PersistentMemoryStore tidak tersedia.');
      const hits = memoryStore.search(args.query || '', { topK: Number(args.topK) || 5 });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        output: hits.length
          ? `Ditemukan ${hits.length} memori relevan (BM25):\n` + hits.map(h => `- [${h.id} · skor ${h.score}] ${h.text}`).join('\n')
          : 'Tidak ditemukan memori yang cocok.',
        data: hits
      };
    }

    case 'memory.list': {
      if (!memoryStore) throw new Error('PersistentMemoryStore tidak tersedia.');
      const items = memoryStore.list();
      return { ok: true, tool, ms: Date.now() - t0, output: `Total ${items.length} memori permanen tersimpan.`, data: items };
    }

    case 'memory.delete': {
      if (!memoryStore) throw new Error('PersistentMemoryStore tidak tersedia.');
      const removed = memoryStore.delete(String(args.id || ''));
      if (!removed) throw new Error('Memori tidak ditemukan: ' + args.id);
      security.logAudit({ action: 'memory.delete', tool, status: 'ok', detail: `Hapus memori ${args.id}` });
      return { ok: true, tool, ms: Date.now() - t0, output: `Memori ${args.id} berhasil dihapus.`, data: { id: args.id, deleted: true } };
    }

    case 'benchmark.run': {
      const { runSystemBenchmark } = require('./oss/benchmark');
      const bench = await runSystemBenchmark({
        security,
        memoryStore,
        probeOllama,
        runOllamaChat,
        includeOllama: Boolean(args.includeOllama),
        samples: Number(args.samples) || 5
      });
      security.logAudit({ action: 'benchmark.run', tool, status: 'ok', detail: `Diag p50=${bench.diagnostics.p50_ms}ms, RSS=${bench.hardware.processRssMB}MB` });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        output: `Benchmark selesai (${bench.samples} sampel): Diag p50 ${bench.diagnostics.p50_ms} ms, RAM proses ${bench.hardware.processRssMB} MB` + (bench.ollama?.tokensPerSec ? `, Ollama ${bench.ollama.model} ${bench.ollama.tokensPerSec} tok/s` : ''),
        data: bench
      };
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
        const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' });
        const pid = child.pid || null;
        child.unref();
        security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Buka URL ${url} (pid=${pid})` });
        return { ok: true, tool, ms: Date.now() - t0, output: `Membuka browser ke ${url} (PID peluncur: ${pid || '-'}).`, data: { app: 'browser', target: url, pid, verified: Boolean(pid) } };
      }
      const spec = SAFE_APPS[appKey];
      if (!spec || !spec[plat]) {
        throw new Error('Aplikasi tidak ada di daftar izin aman (diizinkan: notepad, calculator, explorer, vscode, browser).');
      }
      const cmd = spec[plat];
      const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' });
      let spawnErr = null;
      child.on('error', (e) => { spawnErr = e; });
      const pid = child.pid || null;
      await new Promise((r) => setTimeout(r, 350));
      if (spawnErr) throw new Error(`Gagal membuka aplikasi "${appKey}": ${spawnErr.message}`);
      let processAlive = false;
      if (pid) {
        try { process.kill(pid, 0); processAlive = true; } catch (e) { processAlive = false; }
      }
      // On Windows UWP/launcher apps (calc.exe / code), verify via image name if direct wrapper exited cleanly
      if (!processAlive && plat === 'win32') {
        const imgMap = { notepad: 'notepad.exe', calculator: 'CalculatorApp.exe', explorer: 'explorer.exe', vscode: 'Code.exe' };
        const img = imgMap[appKey];
        if (img) {
          try {
            const { execFileSync } = require('child_process');
            const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${img}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 2500 });
            if (out.toLowerCase().includes(img.toLowerCase())) processAlive = true;
          } catch (e) {}
        }
      }
      child.unref();
      if (!pid && !processAlive) {
        throw new Error(`Peluncuran aplikasi "${appKey}" tidak dapat diverifikasi (tidak ada PID/proses aktif).`);
      }
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: `Buka aplikasi ${appKey} (pid=${pid}, verified=${processAlive})` });
      return {
        ok: true,
        tool,
        ms: Date.now() - t0,
        output: `Aplikasi "${appKey}" berhasil dibuka dan terverifikasi aktif (PID: ${pid || '-'}).`,
        data: { app: appKey, pid, verified: processAlive }
      };
    }

    case 'scheduler.list': {
      const list = scheduler.list();
      return { ok: true, tool, ms: Date.now() - t0, output: `Terdapat ${list.length} jadwal/agenda lokal.`, data: list };
    }

    case 'scheduler.add': {
      const added = scheduler.add(args);
      const desc = added.kind === 'agenda'
        ? `Agenda "${added.name}" dijadwalkan untuk ${added.scheduledFor || 'sesuai catatan'} (${added.id}).`
        : `Jadwal otomatisasi "${added.name}" aktif setiap ${added.intervalMinutes} menit (${added.id}).`;
      security.logAudit({ action: 'tool.execute', tool, status: 'ok', detail: desc });
      return { ok: true, tool, ms: Date.now() - t0, output: desc, data: added };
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
