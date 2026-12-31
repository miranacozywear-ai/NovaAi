'use strict';

/**
 * NOVA Desktop Companion — Hardened Security Manager
 * - Localhost-only binding, strict CORS + Private Network Access (PNA) allowlist
 * - Timing-safe SHA-256 pairing token auth + rotation/revocation
 * - Sliding-window rate limiting + auth lockout
 * - Canonical realpathSync() sandbox (blocks symlinks & NTFS junction escapes)
 * - Argument-bound single-use Approval Tickets (blocks replay & post-approval tampering)
 * - Active AbortController registry for immediate Emergency Stop during in-flight tasks
 * - Append-only sanitized Audit Log + file Rollback snapshots
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SENSITIVE_TOOLS = new Set([
  'files.write',
  'files.delete',
  'apps.open',
  'scheduler.add',
  'scheduler.remove',
  'pilot.screenshot',
  'pilot.action',
  'network.optimize'
]);

const SAFE_SCHEDULE_ACTIONS = new Set([
  'system.diagnostics',
  'network.diagnostics',
  'ollama.status'
]);

const FORBIDDEN_PATH_PATTERNS = [
  /[/\\]\.ssh([/\\]|$)/i,
  /[/\\]\.env(\.|$)/i,
  /[/\\]\.git([/\\]|$)/i,
  /[/\\]\.nova-companion([/\\]|$)/i,
  /^c:[/\\]windows([/\\]|$)/i,
  /^c:[/\\]program files/i,
  /^\/etc(\/|$)/i,
  /^\/root(\/|$)/i
];

// Strict exact-origin allowlist + team-scoped official NOVA AI Vercel Preview pattern ONLY
const EXACT_ALLOWED_ORIGINS = new Set([
  'https://novaai-web-omega.vercel.app',
  'http://localhost',
  'http://127.0.0.1'
]);
const TEAM_PREVIEW_ORIGIN_RE = /^https:\/\/novaai-[a-z0-9]{9}-miranacozywear-3835\.vercel\.app$/i;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function stableHash(obj) {
  const canonical = JSON.stringify(obj, Object.keys(obj || {}).sort());
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function timingSafeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update('nova-companion:' + String(provided), 'utf8').digest();
  const b = crypto.createHash('sha256').update('nova-companion:' + String(expected), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Resolves the real canonical path of a target even if the final file doesn't exist yet,
 * by walking up to the nearest existing ancestor and calling fs.realpathSync().
 * This defeats symlink & Windows NTFS directory junction sandbox escapes.
 */
function resolveRealCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

function createSecurityManager(baseStateDir) {
  const stateDir = ensureDir(baseStateDir || path.join(os.homedir(), '.nova-companion'));
  const defaultWorkspace = ensureDir(path.join(os.homedir(), 'Documents', 'NovaWorkspace'));
  const rollbackDir = ensureDir(path.join(stateDir, 'rollbacks'));
  const capturesDir = ensureDir(path.join(stateDir, 'captures'));
  const configPath = path.join(stateDir, 'config.json');
  const tokenPath = path.join(stateDir, 'token.secret');
  const auditPath = path.join(stateDir, 'audit.jsonl');

  let config = {
    allowedDirs: [defaultWorkspace],
    allowedOrigins: [
      'https://novaai-web-omega.vercel.app',
      'http://localhost',
      'http://127.0.0.1'
    ],
    ollamaUrl: 'http://127.0.0.1:11434',
    defaultOllamaModel: '',
    pilotEnabled: false
  };

  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (Array.isArray(parsed.allowedDirs) && parsed.allowedDirs.length) {
        config.allowedDirs = parsed.allowedDirs.map(d => path.resolve(d));
      }
      if (Array.isArray(parsed.allowedOrigins) && parsed.allowedOrigins.length) {
        config.allowedOrigins = parsed.allowedOrigins;
      }
      if (typeof parsed.ollamaUrl === 'string' && parsed.ollamaUrl.trim()) {
        config.ollamaUrl = parsed.ollamaUrl.trim();
      }
      if (typeof parsed.defaultOllamaModel === 'string') {
        config.defaultOllamaModel = parsed.defaultOllamaModel.trim();
      }
      if (typeof parsed.pilotEnabled === 'boolean') {
        config.pilotEnabled = parsed.pilotEnabled;
      }
    } catch (e) {}
  } else {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  }

  let pairingToken = '';
  if (fs.existsSync(tokenPath)) {
    pairingToken = fs.readFileSync(tokenPath, 'utf8').trim();
  }
  if (!pairingToken || pairingToken.length < 32) {
    pairingToken = 'nova_' + crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, pairingToken, { encoding: 'utf8', mode: 0o600 });
  }

  let emergencyHalted = false;
  const pendingApprovals = new Map();
  const consumedApprovals = new Set();
  const activeAbortControllers = new Set();
  const activeChildren = new Set();
  const rateBuckets = new Map();
  const authFailBuckets = new Map();

  function sanitizeDetail(detail, maxLen = 680) {
    let s = String(detail || '');
    if (pairingToken) s = s.split(pairingToken).join('[REDACTED_TOKEN]');
    s = s.replace(/nova_[a-f0-9]{16,}/gi, '[REDACTED_TOKEN]');
    s = s.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]');
    return s.slice(0, maxLen);
  }

  function logAudit(event) {
    const safeEntry = {
      ts: new Date().toISOString(),
      id: 'AUD-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      action: String(event.action || 'unknown'),
      tool: event.tool ? String(event.tool) : undefined,
      status: String(event.status || 'info'),
      detail: sanitizeDetail(event.detail),
      rollbackId: event.rollbackId || undefined
    };
    try {
      fs.appendFileSync(auditPath, JSON.stringify(safeEntry) + '\n', 'utf8');
    } catch (e) {}
    return safeEntry;
  }

  function readAudit(limit = 60) {
    if (!fs.existsSync(auditPath)) return [];
    const lines = fs.readFileSync(auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(200, Number(limit) || 60))).reverse().map(l => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean);
  }

  function checkRateLimit(key, limit = 60, windowMs = 60000) {
    const now = Date.now();
    const arr = (rateBuckets.get(key) || []).filter(ts => now - ts < windowMs);
    if (arr.length >= limit) {
      rateBuckets.set(key, arr);
      return { allowed: false, retryAfterSec: Math.ceil((windowMs - (now - arr[0])) / 1000) };
    }
    arr.push(now);
    rateBuckets.set(key, arr);
    return { allowed: true, remaining: limit - arr.length };
  }

  function checkAuthRateLimit(ipKey) {
    return checkRateLimit('authfail:' + ipKey, 10, 60000);
  }

  function recordAuthFailure(ipKey) {
    const now = Date.now();
    const arr = (authFailBuckets.get(ipKey) || []).filter(ts => now - ts < 60000);
    arr.push(now);
    authFailBuckets.set(ipKey, arr);
    return arr.length;
  }

  function isAuthLocked(ipKey) {
    const now = Date.now();
    const arr = (authFailBuckets.get(ipKey) || []).filter(ts => now - ts < 60000);
    authFailBuckets.set(ipKey, arr);
    return arr.length >= 10;
  }

  function isOriginAllowed(origin) {
    if (!origin) return true;
    const clean = String(origin).trim().toLowerCase();
    if (EXACT_ALLOWED_ORIGINS.has(clean)) return true;
    if (/^http:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}$/i.test(clean)) return true;
    if (TEAM_PREVIEW_ORIGIN_RE.test(clean)) return true;
    return config.allowedOrigins.some(o => clean === String(o).trim().toLowerCase());
  }

  function verifyToken(reqToken) {
    return timingSafeTokenMatch(reqToken, pairingToken);
  }

  function rotateToken() {
    pairingToken = 'nova_' + crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, pairingToken, { encoding: 'utf8', mode: 0o600 });
    pendingApprovals.clear();
    authFailBuckets.clear();
    logAudit({ action: 'auth.rotate', status: 'ok', detail: 'Pairing token dirotasi; seluruh sesi lama dicabut.' });
    return pairingToken;
  }

  function resolveSafePath(relOrAbsPath = '') {
    const raw = String(relOrAbsPath || '').trim();
    const rootDir = path.resolve(config.allowedDirs[0]);
    const logicalTarget = raw
      ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootDir, raw))
      : rootDir;

    // Resolve symlinks and NTFS directory junctions on both target and allowed roots!
    const realTarget = resolveRealCanonicalPath(logicalTarget);

    for (const pat of FORBIDDEN_PATH_PATTERNS) {
      if (pat.test(logicalTarget) || pat.test(realTarget)) {
        logAudit({ action: 'security.path_blocked', status: 'blocked', detail: 'Blocked forbidden path: ' + logicalTarget });
        throw new Error('Akses ditolak: path mengarah ke area sistem/rahasia yang diblokir.');
      }
    }

    const insideAllowed = config.allowedDirs.some(dir => {
      const realDir = resolveRealCanonicalPath(dir);
      const rel = path.relative(realDir, realTarget);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });

    if (!insideAllowed) {
      logAudit({ action: 'security.sandbox_escape_blocked', status: 'blocked', detail: 'Blocked escape: ' + logicalTarget + ' -> ' + realTarget });
      throw new Error('Akses ditolak: path (termasuk symlink/junction) berada di luar direktori yang diizinkan.');
    }
    return realTarget;
  }

  function createApprovalTicket(tool, args, preview, { userId = 'owner', sessionId = 'default' } = {}) {
    if (emergencyHalted) throw new Error('Emergency Stop aktif. Eksekusi diblokir sampai diaktifkan kembali.');
    const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? JSON.parse(JSON.stringify(args)) : {};
    const safeUser = String(userId || 'owner').slice(0, 64);
    const safeSession = String(sessionId || 'default').slice(0, 96);
    const id = 'APR-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    const ticket = {
      id,
      userId: safeUser,
      sessionId: safeSession,
      tool,
      args: safeArgs,
      argsHash: stableHash(safeArgs),
      preview: sanitizeDetail(preview, 900),
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60 * 1000
    };
    pendingApprovals.set(id, ticket);
    logAudit({ action: 'approval.created', tool, status: 'pending', detail: `[${safeUser}/${safeSession.slice(0, 8)}] ${preview}` });
    return ticket;
  }

  function consumeApprovalTicket(approvalId, expectedTool, submittedArgs = null, { userId = 'owner', sessionId = 'default' } = {}) {
    if (emergencyHalted) throw new Error('Emergency Stop aktif. Semua eksekusi dihentikan.');
    const id = String(approvalId || '');
    const safeUser = String(userId || 'owner').slice(0, 64);
    const safeSession = String(sessionId || 'default').slice(0, 96);

    if (consumedApprovals.has(id)) {
      logAudit({ action: 'security.approval_replay_blocked', tool: expectedTool, status: 'blocked', detail: 'Replay tiket terdeteksi: ' + id });
      throw new Error('Tiket persetujuan sudah pernah digunakan (approval replay diblokir).');
    }
    const ticket = pendingApprovals.get(id);
    if (!ticket) {
      logAudit({ action: 'security.approval_invalid', tool: expectedTool, status: 'blocked', detail: 'Tiket tidak valid: ' + id });
      throw new Error('Tiket persetujuan tidak valid atau sudah kedaluwarsa.');
    }
    if (Date.now() > ticket.expiresAt) {
      pendingApprovals.delete(id);
      throw new Error('Tiket persetujuan sudah kedaluwarsa (batas 5 menit).');
    }
    if (ticket.userId !== safeUser || ticket.sessionId !== safeSession) {
      logAudit({ action: 'security.approval_session_mismatch', tool: expectedTool, status: 'blocked', detail: `Sesi/user tidak cocok pada tiket ${id}` });
      throw new Error('Tiket persetujuan tidak terikat pada user/sesi ini — eksekusi ditolak.');
    }
    if (expectedTool && ticket.tool !== expectedTool) {
      logAudit({ action: 'security.approval_tool_mismatch', tool: expectedTool, status: 'blocked', detail: `Ticket tool ${ticket.tool} != ${expectedTool}` });
      throw new Error('Tiket persetujuan tidak cocok dengan tool yang diminta.');
    }
    if (submittedArgs && typeof submittedArgs === 'object' && Object.keys(submittedArgs).length > 0) {
      const submittedHash = stableHash(submittedArgs);
      if (submittedHash !== ticket.argsHash) {
        pendingApprovals.delete(id);
        consumedApprovals.add(id);
        logAudit({ action: 'security.arg_tampering_blocked', tool: expectedTool, status: 'blocked', detail: 'Manipulasi argumen setelah approval diblokir pada tiket ' + id });
        throw new Error('Manipulasi argumen setelah persetujuan terdeteksi — eksekusi dibatalkan.');
      }
    }
    pendingApprovals.delete(id);
    consumedApprovals.add(id);
    return ticket;
  }

  function createRollbackSnapshot(filePath) {
    const id = 'RB-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const existed = fs.existsSync(filePath);
    const snap = {
      id,
      createdAt: new Date().toISOString(),
      filePath,
      existed,
      contentBase64: existed ? fs.readFileSync(filePath).toString('base64') : null
    };
    fs.writeFileSync(path.join(rollbackDir, id + '.json'), JSON.stringify(snap), 'utf8');
    return id;
  }

  function executeRollback(rollbackId) {
    const safeId = String(rollbackId || '').replace(/[^A-Za-z0-9_-]/g, '');
    const p = path.join(rollbackDir, safeId + '.json');
    if (!fs.existsSync(p)) throw new Error('Snapshot rollback tidak ditemukan: ' + safeId);
    const snap = JSON.parse(fs.readFileSync(p, 'utf8'));
    const safeTarget = resolveSafePath(snap.filePath);
    if (snap.existed) {
      ensureDir(path.dirname(safeTarget));
      fs.writeFileSync(safeTarget, Buffer.from(snap.contentBase64 || '', 'base64'));
    } else if (fs.existsSync(safeTarget)) {
      fs.unlinkSync(safeTarget);
    }
    logAudit({ action: 'rollback.executed', status: 'ok', detail: 'Rollback diterapkan pada ' + safeTarget, rollbackId: safeId });
    return { ok: true, rollbackId: safeId, filePath: safeTarget, restoredExisted: snap.existed };
  }

  function registerAbortController() {
    const ac = new AbortController();
    activeAbortControllers.add(ac);
    return {
      signal: ac.signal,
      release: () => activeAbortControllers.delete(ac)
    };
  }

  function registerChildProcess(child) {
    if (!child) return () => {};
    activeChildren.add(child);
    const cleanup = () => activeChildren.delete(child);
    child.once('exit', cleanup);
    child.once('error', cleanup);
    return cleanup;
  }

  function collectUnixDescendants(rootPid) {
    const descendants = [];
    const queue = [Number(rootPid)];
    const visited = new Set(queue);
    while (queue.length) {
      const pid = queue.shift();
      let children = [];
      try {
        const out = execFileSync('ps', ['-o', 'pid=', '--ppid', String(pid)], { encoding: 'utf8', timeout: 1500 });
        children = out.split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 0 && !visited.has(n));
      } catch (e) {}
      for (const c of children) {
        visited.add(c);
        descendants.push(c);
        queue.push(c);
      }
    }
    return descendants.reverse();
  }

  function triggerEmergencyStop(reason = 'Diaktifkan oleh pengguna') {
    emergencyHalted = true;
    pendingApprovals.clear();
    let abortedInFlight = 0;
    for (const ac of activeAbortControllers) {
      try { ac.abort('Emergency Stop'); abortedInFlight++; } catch (e) {}
    }
    activeAbortControllers.clear();

    let killedChildren = 0;
    for (const child of activeChildren) {
      try {
        if (!child.killed && child.pid) {
          if (os.platform() === 'win32') {
            try {
              // Kill entire Windows process tree (parent + all grandchildren!)
              execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
            } catch (e) {
              try { child.kill('SIGKILL'); } catch (e2) {}
            }
          } else {
            const desc = collectUnixDescendants(child.pid);
            for (const dPid of desc) {
              try { process.kill(dPid, 'SIGKILL'); } catch (e) {}
            }
            try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {}
            try { child.kill('SIGKILL'); } catch (e) {}
          }
          killedChildren++;
        }
      } catch (e) {}
    }
    activeChildren.clear();

    logAudit({ action: 'emergency.stop', status: 'halted', detail: `${reason} (${abortedInFlight} request & ${killedChildren} process tree dihentikan)` });
    return { halted: true, abortedInFlight, killedChildren, reason };
  }

  function resumeFromEmergencyStop() {
    emergencyHalted = false;
    logAudit({ action: 'emergency.resume', status: 'ok', detail: 'Sistem dilanjutkan oleh pengguna.' });
    return { halted: false };
  }

  const SESSION_COOKIE_NAME = 'nova_comp_sess';
  const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days one-time pairing

  function _sessionHmacKey() {
    return crypto.createHash('sha256').update('nova-companion-sess-v1:' + pairingToken).digest();
  }

  function issueSessionCookie(origin = '') {
    const payload = Buffer.from(JSON.stringify({
      v: 1,
      iat: Date.now(),
      exp: Date.now() + SESSION_TTL_MS
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', _sessionHmacKey()).update(payload).digest('base64url');
    const val = `${payload}.${sig}`;
    const isHttps = /^https:\/\//i.test(String(origin || ''));
    const attrs = isHttps
      ? `HttpOnly; SameSite=None; Secure; Partitioned; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
      : `HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
    return `${SESSION_COOKIE_NAME}=${val}; ${attrs}`;
  }

  function buildClearSessionCookie(origin = '') {
    const isHttps = /^https:\/\//i.test(String(origin || ''));
    const attrs = isHttps
      ? 'HttpOnly; SameSite=None; Secure; Partitioned; Path=/; Max-Age=0'
      : 'HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
    return `${SESSION_COOKIE_NAME}=; ${attrs}`;
  }

  function verifySessionCookieHeader(cookieHeader) {
    if (!cookieHeader || typeof cookieHeader !== 'string') return false;
    const parts = cookieHeader.split(';');
    let rawVal = '';
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === SESSION_COOKIE_NAME) {
        rawVal = part.slice(idx + 1).trim();
        break;
      }
    }
    if (!rawVal || !rawVal.includes('.')) return false;
    const [payload, sig] = rawVal.split('.');
    if (!payload || !sig) return false;
    const expected = crypto.createHmac('sha256', _sessionHmacKey()).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return Boolean(parsed && parsed.v === 1 && Number(parsed.exp) > Date.now());
    } catch (e) {
      return false;
    }
  }

  return {
    stateDir,
    capturesDir,
    config,
    SENSITIVE_TOOLS,
    SAFE_SCHEDULE_ACTIONS,
    getPairingToken: () => pairingToken,
    isHalted: () => emergencyHalted,
    isOriginAllowed,
    verifyToken,
    rotateToken,
    issueSessionCookie,
    buildClearSessionCookie,
    verifySessionCookieHeader,
    checkRateLimit,
    checkAuthRateLimit,
    recordAuthFailure,
    isAuthLocked,
    resolveSafePath,
    createApprovalTicket,
    consumeApprovalTicket,
    createRollbackSnapshot,
    executeRollback,
    registerAbortController,
    registerChildProcess,
    triggerEmergencyStop,
    resumeFromEmergencyStop,
    logAudit,
    readAudit
  };
}

module.exports = {
  SENSITIVE_TOOLS,
  SAFE_SCHEDULE_ACTIONS,
  resolveRealCanonicalPath,
  createSecurityManager
};
