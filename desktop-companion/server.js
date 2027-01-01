'use strict';

/**
 * NOVA Desktop Companion — Localhost-Only Secure Bridge (127.0.0.1:47821)
 * Connects NOVA AI Web securely to local Ollama AI, OS diagnostics, sandboxed files,
 * allowlisted desktop apps, scheduler, audit log, rollback, and emergency stop.
 */

const http = require('http');
const { createSecurityManager, SENSITIVE_TOOLS } = require('./security');
const { runDiagnostics, runOllamaChat, probeOllama, createScheduler, buildPreview, executeLocalTool } = require('./tools');
const { runNetworkDiagnostics } = require('./network');
const { PersistentMemoryStore } = require('./oss/memory-store');
const { ToolRegistry } = require('./oss/mcp-client');
const { runSystemBenchmark } = require('./oss/benchmark');
const { createUltronDesktop } = require('./oss/ultron-desktop');
const { createUltronPilot } = require('./oss/ultron-pilot');

const HOST = '127.0.0.1';
const PORT = Number(process.env.NOVA_COMPANION_PORT || 47821);
const MAX_BODY = 2 * 1024 * 1024;

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Body terlalu besar.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON tidak valid.')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(obj));
}

function createCompanionServer({ stateDir, fetchImpl = fetch } = {}) {
  const security = createSecurityManager(stateDir);
  const memoryStore = new PersistentMemoryStore(security.stateDir);
  const toolRegistry = new ToolRegistry();
  const ultronDesktop = createUltronDesktop(security, { fetchImpl });
  const ultronPilot = createUltronPilot({ security, ultronDesktop, executeLocalTool, runOllamaChat, fetchImpl });

  // Arm persistent Native Win32 Worker + Global Esc-2x Emergency Stop thread
  if (ultronDesktop.worker && ultronDesktop.worker.isSupported()) {
    ultronDesktop.worker.on('global_esc_stop', (ev) => {
      const why = String(ev?.reason || 'Emergency Stop global (Esc 2x).');
      scheduler.stopAll();
      ultronPilot.requestStop(why);
      security.triggerEmergencyStop(why);
    });
    if (security.config.pilotEnabled) {
      ultronDesktop.worker.ensureStarted().catch(() => {});
    }
  }
  const nativeSpecs = [
    { name: 'system.diagnostics', category: 'diagnostics', description: 'Baca CPU, RAM, OS, uptime, dan status Ollama', sensitive: false },
    { name: 'network.diagnostics', category: 'network', description: 'Diagnosis Wi-Fi, link speed, DNS, ping/p95, jitter, loss (read-only)', sensitive: false },
    { name: 'network.optimize', category: 'network', description: 'Optimasi Flush DNS dengan perbandingan sebelum-sesudah', sensitive: true },
    { name: 'files.list', category: 'files', description: 'Daftar file di folder sandbox allowlist', sensitive: false },
    { name: 'files.read', category: 'files', description: 'Baca file teks di folder sandbox allowlist', sensitive: false },
    { name: 'files.write', category: 'files', description: 'Tulis file dengan backup rollback otomatis', sensitive: true },
    { name: 'files.delete', category: 'files', description: 'Hapus file dengan backup rollback otomatis', sensitive: true },
    { name: 'apps.open', category: 'apps', description: 'Buka aplikasi allowlist dengan verifikasi PID aktif', sensitive: true },
    { name: 'scheduler.list', category: 'scheduler', description: 'Daftar agenda dan jadwal otomatis lokal', sensitive: false },
    { name: 'scheduler.add', category: 'scheduler', description: 'Tambah agenda WIB atau jadwal read-only berkala', sensitive: true },
    { name: 'scheduler.remove', category: 'scheduler', description: 'Hapus agenda atau jadwal lokal', sensitive: true },
    { name: 'pilot.inspectScreen', category: 'pilot', description: 'Inspeksi jendela aktif Windows & PID (read-only)', sensitive: false },
    { name: 'pilot.readScreenText', category: 'pilot', description: 'Baca teks & kotak kata layar via WinRT OCR (OpenUltron)', sensitive: false },
    { name: 'pilot.screenshot', category: 'pilot', description: 'Ambil tangkapan layar verifikasi visual', sensitive: true },
    { name: 'pilot.action', category: 'pilot', description: 'Aksi mouse/keyboard/window terverifikasi TOCTOU + DPI', sensitive: true },
    { name: 'memory.save', category: 'memory', description: 'Simpan fakta ke OpenJarvis Persistent BM25 Memory Store', sensitive: false },
    { name: 'memory.search', category: 'memory', description: 'Cari memori relevan menggunakan Okapi BM25', sensitive: false },
    { name: 'memory.list', category: 'memory', description: 'Daftar memori permanen lokal', sensitive: false },
    { name: 'memory.delete', category: 'memory', description: 'Hapus entri memori permanen', sensitive: false },
    { name: 'benchmark.run', category: 'benchmark', description: 'Benchmark latensi lokal & throughput Ollama (OpenJarvis)', sensitive: false }
  ];
  nativeSpecs.forEach(s => toolRegistry.register(s));

  const scheduler = createScheduler(security.stateDir, async (task) => {
    if (security.isHalted()) return;
    if (task.kind === 'agenda' || task.action === 'agenda.reminder') {
      security.logAudit({
        action: 'agenda.triggered',
        tool: 'agenda.reminder',
        status: 'ok',
        detail: `Pengingat agenda terpicu: "${task.name}" (${task.id}) · Jadwal: ${task.scheduledFor || '-'}${task.notes ? ' · ' + task.notes : ''}`
      });
      return;
    }
    try {
      const res = await executeLocalTool(task.action, {}, security, scheduler, fetchImpl);
      security.logAudit({ action: 'scheduler.run', tool: task.action, status: 'ok', detail: `Jadwal "${task.name}" (${task.id}): ${res.output}` });
    } catch (e) {
      security.logAudit({ action: 'scheduler.run', tool: task.action, status: 'error', detail: `Jadwal "${task.name}" gagal: ${e.message || e}` });
    }
  });

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    if (!security.isOriginAllowed(origin)) {
      return sendJson(res, 403, { ok: false, error: 'Origin tidak diizinkan oleh NOVA Desktop Companion.' });
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Nova-Token, X-Nova-Session, X-Nova-User');
    if (String(req.headers['access-control-request-private-network'] || '').toLowerCase() === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }

    const urlPath = String(req.url || '/').split('?')[0];
    const ipKey = String(req.socket?.remoteAddress || '127.0.0.1');

    // Public localhost health check (no sensitive data exposed)
    if (req.method === 'GET' && urlPath === '/health') {
      return sendJson(res, 200, {
        ok: true,
        name: 'NOVA Desktop Companion',
        version: '2.0.0-oss',
        halted: security.isHalted(),
        pilotEnabled: Boolean(security.config.pilotEnabled),
        autoConnectSupported: true,
        ossModules: ['openjarvis-react', 'openjarvis-loop-guard', 'openjarvis-bm25-memory', 'openjarvis-mcp-client', 'openjarvis-benchmark', 'openultron-winrt-ocr'],
        requiresAuth: true
      });
    }

    // Auto-connect session probe (returns 200 { authenticated: true|false } without triggering 401 console noise)
    if (req.method === 'GET' && urlPath === '/api/session') {
      const tokenHdr = req.headers['x-nova-token'] || '';
      const validByCookie = security.verifySessionCookieHeader(req.headers.cookie || '');
      const validByToken = tokenHdr ? security.verifyToken(tokenHdr) : false;
      const authenticated = validByCookie || validByToken;
      return sendJson(res, 200, {
        ok: true,
        authenticated,
        authMethod: validByCookie ? 'httponly-cookie' : (validByToken ? 'header-token' : 'none'),
        halted: security.isHalted(),
        pilotEnabled: Boolean(security.config.pilotEnabled)
      });
    }

    // Auth brute-force lockout & general sliding-window rate limit
    if (security.isAuthLocked(ipKey)) {
      return sendJson(res, 429, { ok: false, error: 'Terlalu banyak percobaan token gagal. Coba lagi dalam 60 detik.' });
    }
    const rl = security.checkRateLimit(ipKey, 80, 60000);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      security.logAudit({ action: 'security.rate_limited', status: 'blocked', detail: 'Rate limit tercapai pada ' + urlPath });
      return sendJson(res, 429, { ok: false, error: 'Rate limit tercapai. Tunggu beberapa detik.' });
    }

    // All /api/* endpoints accept valid X-Nova-Token OR signed HttpOnly auto-connect pairing cookie
    const token = req.headers['x-nova-token'] || '';
    const validCookie = security.verifySessionCookieHeader(req.headers.cookie || '');
    const validToken = token ? security.verifyToken(token) : false;
    if (!validToken && !validCookie) {
      security.recordAuthFailure(ipKey);
      security.logAudit({ action: 'auth.denied', status: 'blocked', detail: 'Token/sesi tidak valid pada ' + urlPath });
      return sendJson(res, 401, { ok: false, error: 'Token perangkat tidak valid atau sudah dicabut.' });
    }

    const abortHandle = security.registerAbortController();
    const sessionId = String(req.headers['x-nova-session'] || 'default').slice(0, 96);
    const userId = String(req.headers['x-nova-user'] || 'owner').slice(0, 64);
    try {
      if (req.method === 'GET' && urlPath === '/api/diagnostics') {
        const diag = await runDiagnostics(security, fetchImpl);
        return sendJson(res, 200, { ok: true, data: diag.data, halted: security.isHalted(), pilotEnabled: Boolean(security.config.pilotEnabled) });
      }

      if (req.method === 'GET' && urlPath === '/api/network') {
        const net = await runNetworkDiagnostics({ signal: abortHandle.signal, registerChild: security.registerChildProcess, fetchImpl });
        return sendJson(res, 200, { ok: true, data: net.data, output: net.output });
      }

      if (req.method === 'GET' && urlPath === '/api/audit') {
        return sendJson(res, 200, { ok: true, data: security.readAudit(60), halted: security.isHalted() });
      }

      if (req.method === 'GET' && urlPath === '/api/schedules') {
        return sendJson(res, 200, { ok: true, data: scheduler.list() });
      }

      if (req.method === 'GET' && urlPath === '/api/memory') {
        return sendJson(res, 200, { ok: true, data: memoryStore.list(), count: memoryStore.count() });
      }

      if (req.method === 'GET' && urlPath === '/api/tools/registry') {
        return sendJson(res, 200, { ok: true, data: toolRegistry.list(), count: toolRegistry.list().length });
      }

      if (req.method === 'GET' && urlPath === '/api/pilot/status') {
        return sendJson(res, 200, { ok: true, data: ultronPilot.getStatus(), pilotEnabled: Boolean(security.config.pilotEnabled) });
      }

      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
      }

      const body = await readJson(req);

      if (urlPath === '/api/auth/pair') {
        res.setHeader('Set-Cookie', security.issueSessionCookie(origin));
        security.logAudit({ action: 'auth.paired', status: 'ok', detail: 'One-time HttpOnly auto-connect session diterbitkan untuk ' + (origin || 'localhost') });
        return sendJson(res, 200, { ok: true, paired: true, autoConnectEnabled: true, authMethod: 'httponly-cookie' });
      }

      if (urlPath === '/api/auth/logout') {
        res.setHeader('Set-Cookie', security.buildClearSessionCookie(origin));
        return sendJson(res, 200, { ok: true, loggedOut: true });
      }

      if (urlPath === '/api/emergency-stop') {
        scheduler.stopAll();
        ultronPilot.requestStop('Emergency Stop diaktifkan oleh pengguna.');
        return sendJson(res, 200, { ok: true, data: security.triggerEmergencyStop(body.reason) });
      }

      if (urlPath === '/api/resume') {
        return sendJson(res, 200, { ok: true, data: security.resumeFromEmergencyStop() });
      }

      if (urlPath === '/api/auth/revoke') {
        const newToken = security.rotateToken();
        res.setHeader('Set-Cookie', security.buildClearSessionCookie(origin));
        return sendJson(res, 200, { ok: true, message: 'Token lama & seluruh sesi auto-connect dicabut. Token baru tersimpan di .nova-companion/token.secret', tokenPreview: newToken.slice(0, 10) + '…' });
      }

      if (urlPath === '/api/memory/save' || urlPath === '/api/memory/add') {
        const saved = memoryStore.add(body.text, { category: body.category, source: body.source || 'user', trust: body.trust || 'trusted' });
        return sendJson(res, 200, { ok: true, data: saved });
      }

      if (urlPath === '/api/memory/search') {
        const hits = memoryStore.search(body.query || '', { topK: Number(body.topK) || 5 });
        return sendJson(res, 200, { ok: true, data: hits });
      }

      if (urlPath === '/api/memory/delete') {
        const deleted = memoryStore.delete(String(body.id || ''));
        return sendJson(res, 200, { ok: true, deleted });
      }

      if (urlPath === '/api/benchmark') {
        const bench = await runSystemBenchmark({
          security,
          memoryStore,
          probeOllama,
          runOllamaChat,
          includeOllama: Boolean(body.includeOllama),
          samples: Number(body.samples) || 5
        });
        return sendJson(res, 200, { ok: true, data: bench });
      }

      if (urlPath === '/api/ollama/chat') {
        if (security.isHalted()) return sendJson(res, 423, { ok: false, error: 'Emergency Stop aktif.' });
        const result = await runOllamaChat({
          model: body.model || security.config.defaultOllamaModel || '',
          prompt: body.prompt,
          system: body.system,
          ollamaUrl: security.config.ollamaUrl,
          signal: abortHandle.signal
        }, fetchImpl);
        security.logAudit({ action: 'ollama.chat', status: 'ok', detail: `Model ${result.model} (${result.ms} ms)` });
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (urlPath === '/api/tools/preview') {
        const tool = String(body.tool || '').trim();
        const args = (body.args && typeof body.args === 'object') ? body.args : {};
        const preview = buildPreview(tool, args, security);
        const sensitive = SENSITIVE_TOOLS.has(tool);
        const ticket = sensitive ? security.createApprovalTicket(tool, args, preview, { userId, sessionId }) : null;
        return sendJson(res, 200, {
          ok: true,
          data: {
            tool,
            sensitive,
            preview,
            approvalId: ticket ? ticket.id : null,
            expiresAt: ticket ? ticket.expiresAt : null
          }
        });
      }

      if (urlPath === '/api/tools/execute') {
        const tool = String(body.tool || '').trim();
        let args = (body.args && typeof body.args === 'object') ? body.args : {};
        if (SENSITIVE_TOOLS.has(tool)) {
          if (!body.approved || !body.approvalId) {
            return sendJson(res, 403, {
              ok: false,
              requiresApproval: true,
              error: 'Tindakan sensitif memerlukan persetujuan eksplisit pengguna (Preview -> Approval).'
            });
          }
          // Rejects replay, wrong user/session, expired tickets, AND post-approval argument tampering!
          const ticket = security.consumeApprovalTicket(body.approvalId, tool, args, { userId, sessionId });
          args = ticket.args;
        }
        const result = await executeLocalTool(tool, args, security, scheduler, fetchImpl, { signal: abortHandle.signal, memoryStore, toolRegistry });
        return sendJson(res, 200, { ok: true, data: result });
      }

      if (urlPath === '/api/pilot/elements') {
        const snap = await ultronDesktop.desktopElements({ app: body.app || '', maxElements: Number(body.maxElements) || 85 }, { signal: abortHandle.signal });
        return sendJson(res, 200, { ok: true, data: snap });
      }

      if (urlPath === '/api/pilot/run') {
        const out = await ultronPilot.runPilot({ request: body.request, maxRounds: Number(body.maxRounds) || 6 }, { signal: abortHandle.signal });
        return sendJson(res, 200, { ok: true, data: out });
      }

      if (urlPath === '/api/pilot/confirm') {
        const out = await ultronPilot.confirmAndResume({ signal: abortHandle.signal });
        return sendJson(res, 200, { ok: true, data: out });
      }

      if (urlPath === '/api/pilot/stop') {
        ultronPilot.requestStop(body.reason || 'Dihentikan oleh pengguna.');
        return sendJson(res, 200, { ok: true, data: ultronPilot.getStatus() });
      }

      if (urlPath === '/api/vision/analyze') {
        const out = await ultronDesktop.analyzeCurrentScreen({ question: body.question || 'Analisis tampilan layar saat ini.' }, { signal: abortHandle.signal });
        return sendJson(res, 200, { ok: true, data: out });
      }

      if (urlPath === '/api/excel/read') {
        const out = await ultronDesktop.excelRead({ range: body.range || 'A1:F15' });
        return sendJson(res, 200, { ok: true, data: out });
      }

      if (urlPath === '/api/excel/write') {
        if (!body.approved || !body.approvalId) {
          const preview = `Menulis ${Array.isArray(body.cells) ? body.cells.length : 0} sel/rumus langsung ke Microsoft Excel aktif.`;
          const ticket = security.createApprovalTicket('excel.write', { cells: body.cells || [], openIfClosed: body.openIfClosed !== false }, preview, { userId, sessionId });
          return sendJson(res, 200, { ok: true, requiresApproval: true, data: { approvalId: ticket.id, preview, expiresAt: ticket.expiresAt } });
        }
        const ticket = security.consumeApprovalTicket(body.approvalId, 'excel.write', { cells: body.cells || [], openIfClosed: body.openIfClosed !== false }, { userId, sessionId });
        const out = await ultronDesktop.excelWrite({ cells: ticket.args.cells || [], openIfClosed: ticket.args.openIfClosed !== false });
        return sendJson(res, 200, { ok: true, data: out });
      }

      if (urlPath === '/api/pilot/toggle') {
        const nextVal = Boolean(body.enabled);
        security.config.pilotEnabled = nextVal;
        if (nextVal && ultronDesktop.worker && ultronDesktop.worker.isSupported()) {
          ultronDesktop.worker.ensureStarted().catch(() => {});
        }
        try {
          const fs = require('fs');
          const path = require('path');
          fs.writeFileSync(path.join(security.stateDir, 'config.json'), JSON.stringify(security.config, null, 2), 'utf8');
        } catch (e) {}
        security.logAudit({ action: 'pilot.toggle', status: 'ok', detail: 'NOVA Pilot Mode diubah menjadi: ' + (nextVal ? 'AKTIF' : 'NONAKTIF') });
        return sendJson(res, 200, { ok: true, pilotEnabled: nextVal });
      }

      if (urlPath === '/api/rollback') {
        const out = security.executeRollback(body.rollbackId);
        return sendJson(res, 200, { ok: true, data: out });
      }

      return sendJson(res, 404, { ok: false, error: 'Endpoint tidak ditemukan.' });
    } catch (err) {
      security.logAudit({ action: 'error', status: 'error', detail: String(err.message || err) });
      return sendJson(res, 400, { ok: false, error: String(err.message || err) });
    } finally {
      abortHandle.release();
    }
  });

  return { server, security, scheduler, memoryStore, toolRegistry };
}

if (require.main === module) {
  const { server, security } = createCompanionServer();
  const showToken = process.argv.includes('--show-token');
  const tok = security.getPairingToken();
  server.listen(PORT, HOST, () => {
    console.log('');
    console.log('==============================================================');
    console.log('  NOVA AI — Desktop Companion (Localhost-Only Secure Bridge)');
    console.log('==============================================================');
    console.log(`  URL          : http://${HOST}:${PORT}`);
    console.log(`  Allowed Dirs : ${security.config.allowedDirs.join(', ')}`);
    console.log(`  Token File   : ${security.stateDir}\\token.secret`);
    console.log(`  Pairing Token: ${showToken ? tok : (tok.slice(0, 9) + '…' + tok.slice(-4) + ' (gunakan --show-token atau baca token.secret)')}`);
    console.log('  Security     : Bound strictly to 127.0.0.1 (exact CORS + PNA)');
    console.log('==============================================================');
    console.log('');
  });
}

module.exports = { createCompanionServer, HOST, PORT };
