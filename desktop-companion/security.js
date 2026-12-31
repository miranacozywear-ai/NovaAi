'use strict';

/**
 * NOVA Desktop Companion — Security, Sandboxing, Pairing Auth, Audit Log & Rollback
 * Zero external dependencies. Localhost-only, least-privilege design.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const SENSITIVE_TOOLS = new Set([
  'files.write',
  'files.delete',
  'apps.open',
  'scheduler.add',
  'scheduler.remove'
]);

const FORBIDDEN_PATH_PATTERNS = [
  /[/\\]\.ssh([/\\]|$)/i,
  /[/\\]\.env(\.|$)/i,
  /[/\\]\.git([/\\]|$)/i,
  /^c:[/\\]windows([/\\]|$)/i,
  /^c:[/\\]program files/i,
  /^\/etc(\/|$)/i,
  /^\/root(\/|$)/i
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function timingSafeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update('nova-companion:' + String(provided), 'utf8').digest();
  const b = crypto.createHash('sha256').update('nova-companion:' + String(expected), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function createSecurityManager(baseStateDir) {
  const stateDir = ensureDir(baseStateDir || path.join(os.homedir(), '.nova-companion'));
  const defaultWorkspace = ensureDir(path.join(os.homedir(), 'Documents', 'NovaWorkspace'));
  const rollbackDir = ensureDir(path.join(stateDir, 'rollbacks'));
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
    ollamaUrl: 'http://127.0.0.1:11434'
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

  function logAudit(event) {
    const safeEntry = {
      ts: new Date().toISOString(),
      id: 'AUD-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      action: String(event.action || 'unknown'),
      tool: event.tool ? String(event.tool) : undefined,
      status: String(event.status || 'info'),
      detail: String(event.detail || '').slice(0, 400),
      rollbackId: event.rollbackId || undefined
    };
    try {
      fs.appendFileSync(auditPath, JSON.stringify(safeEntry) + '\n', 'utf8');
    } catch (e) {}
    return safeEntry;
  }

  function readAudit(limit = 50) {
    if (!fs.existsSync(auditPath)) return [];
    const lines = fs.readFileSync(auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(200, Number(limit) || 50))).reverse().map(l => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean);
  }

  function isOriginAllowed(origin) {
    if (!origin) return true; // non-browser / local CLI
    const clean = String(origin).trim().toLowerCase();
    return config.allowedOrigins.some(o => {
      const target = String(o).toLowerCase();
      return clean === target || clean.startsWith(target + ':') || clean.startsWith(target + '/');
    });
  }

  function verifyToken(reqToken) {
    return timingSafeTokenMatch(reqToken, pairingToken);
  }

  function rotateToken() {
    pairingToken = 'nova_' + crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, pairingToken, { encoding: 'utf8', mode: 0o600 });
    pendingApprovals.clear();
    logAudit({ action: 'auth.rotate', status: 'ok', detail: 'Pairing token dirotasi; sesi lama dicabut.' });
    return pairingToken;
  }

  function resolveSafePath(relOrAbsPath = '') {
    const raw = String(relOrAbsPath || '').trim();
    const rootDir = path.resolve(config.allowedDirs[0]);
    const target = raw
      ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootDir, raw))
      : rootDir;

    for (const pat of FORBIDDEN_PATH_PATTERNS) {
      if (pat.test(target)) {
        throw new Error('Akses ditolak: path mengarah ke area sistem/rahasia yang diblokir.');
      }
    }

    const insideAllowed = config.allowedDirs.some(dir => {
      const resolvedDir = path.resolve(dir);
      const rel = path.relative(resolvedDir, target);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });

    if (!insideAllowed) {
      throw new Error('Akses ditolak: path berada di luar direktori yang diizinkan (' + config.allowedDirs.join(', ') + ').');
    }
    return target;
  }

  function createApprovalTicket(tool, args, preview) {
    if (emergencyHalted) throw new Error('Emergency Stop aktif. Eksekusi diblokir sampai diaktifkan kembali.');
    const id = 'APR-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const ticket = {
      id,
      tool,
      args,
      preview: String(preview || ''),
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60 * 1000
    };
    pendingApprovals.set(id, ticket);
    logAudit({ action: 'approval.created', tool, status: 'pending', detail: preview });
    return ticket;
  }

  function consumeApprovalTicket(approvalId, expectedTool) {
    if (emergencyHalted) throw new Error('Emergency Stop aktif. Semua eksekusi dihentikan.');
    const ticket = pendingApprovals.get(String(approvalId || ''));
    if (!ticket) throw new Error('Tiket persetujuan tidak valid atau sudah dipakai.');
    if (Date.now() > ticket.expiresAt) {
      pendingApprovals.delete(ticket.id);
      throw new Error('Tiket persetujuan sudah kedaluwarsa (batas 5 menit).');
    }
    if (expectedTool && ticket.tool !== expectedTool) {
      throw new Error('Tiket persetujuan tidak cocok dengan tool yang diminta.');
    }
    pendingApprovals.delete(ticket.id);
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

  function triggerEmergencyStop(reason = 'Diaktifkan oleh pengguna') {
    emergencyHalted = true;
    pendingApprovals.clear();
    logAudit({ action: 'emergency.stop', status: 'halted', detail: reason });
    return { halted: true, reason };
  }

  function resumeFromEmergencyStop() {
    emergencyHalted = false;
    logAudit({ action: 'emergency.resume', status: 'ok', detail: 'Sistem dilanjutkan oleh pengguna.' });
    return { halted: false };
  }

  return {
    stateDir,
    config,
    SENSITIVE_TOOLS,
    getPairingToken: () => pairingToken,
    isHalted: () => emergencyHalted,
    isOriginAllowed,
    verifyToken,
    rotateToken,
    resolveSafePath,
    createApprovalTicket,
    consumeApprovalTicket,
    createRollbackSnapshot,
    executeRollback,
    triggerEmergencyStop,
    resumeFromEmergencyStop,
    logAudit,
    readAudit
  };
}

module.exports = {
  SENSITIVE_TOOLS,
  createSecurityManager
};
