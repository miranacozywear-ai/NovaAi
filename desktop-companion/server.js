'use strict';

/**
 * NOVA Desktop Companion — Localhost-Only Secure Bridge (127.0.0.1:47821)
 * Connects NOVA AI Web securely to local Ollama AI, OS diagnostics, sandboxed files,
 * allowlisted desktop apps, scheduler, audit log, rollback, and emergency stop.
 */

const http = require('http');
const { createSecurityManager, SENSITIVE_TOOLS } = require('./security');
const { runDiagnostics, runOllamaChat, createScheduler, buildPreview, executeLocalTool } = require('./tools');
const { runNetworkDiagnostics } = require('./network');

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
        version: '1.2.0',
        halted: security.isHalted(),
        pilotEnabled: Boolean(security.config.pilotEnabled),
        requiresAuth: true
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

    // All /api/* endpoints require valid X-Nova-Token
    const token = req.headers['x-nova-token'] || '';
    if (!security.verifyToken(token)) {
      security.recordAuthFailure(ipKey);
      security.logAudit({ action: 'auth.denied', status: 'blocked', detail: 'Token tidak valid pada ' + urlPath });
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

      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
      }

      const body = await readJson(req);

      if (urlPath === '/api/emergency-stop') {
        scheduler.stopAll();
        return sendJson(res, 200, { ok: true, data: security.triggerEmergencyStop(body.reason) });
      }

      if (urlPath === '/api/resume') {
        return sendJson(res, 200, { ok: true, data: security.resumeFromEmergencyStop() });
      }

      if (urlPath === '/api/auth/revoke') {
        const newToken = security.rotateToken();
        return sendJson(res, 200, { ok: true, message: 'Token lama dicabut. Token baru tersimpan di .nova-companion/token.secret', tokenPreview: newToken.slice(0, 10) + '…' });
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
        const result = await executeLocalTool(tool, args, security, scheduler, fetchImpl, { signal: abortHandle.signal });
        return sendJson(res, 200, { ok: true, data: result });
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

  return { server, security, scheduler };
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
