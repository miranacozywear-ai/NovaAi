'use strict';

/**
 * NOVA AI — Server-Side Auth & Quota Status Endpoint (/api/auth)
 * Uses HttpOnly SameSite=Strict session cookies (never exposes secrets to frontend JS).
 */

const {
  getAuthenticatedUser,
  getAuthConfigDiagnostics,
  buildSessionCookieHeader,
  buildClearCookieHeader,
  verifyOwnerPasscode
} = require('../lib/auth');
const { checkDistributedRateLimit, getAccountQuotaStatus, hasRedis } = require('../lib/guard');

async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const method = String(req.method || 'GET').toUpperCase();
  const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https');

  if (method === 'GET') {
    const auth = getAuthenticatedUser(req, process.env);
    const diag = getAuthConfigDiagnostics(process.env);
    const quota = await getAccountQuotaStatus(req, auth.userId, process.env);
    res.statusCode = 200;
    res.end(JSON.stringify({
      ok: true,
      authenticated: auth.authenticated,
      userId: auth.userId,
      role: auth.role,
      method: auth.method,
      authRequired: diag.authRequired,
      failClosed: diag.failClosed,
      productionMode: diag.productionMode,
      redisConfigured: hasRedis(process.env),
      sessionSecretConfigured: diag.sessionSecretConfigured,
      passcodeConfigured: diag.passcodeConfigured,
      apiKeyConfigured: diag.apiKeyConfigured,
      quota
    }));
    return;
  }

  if (method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, error: 'Metode tidak didukung.' }));
    return;
  }

  const rl = await checkDistributedRateLimit(req, { scope: 'auth', limit: 15, windowSec: 60 }, process.env);
  if (!rl.allowed) {
    res.statusCode = rl.failClosed ? 503 : 429;
    if (rl.retryAfterSec) res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.end(JSON.stringify({ ok: false, error: rl.error || 'Terlalu banyak percobaan login. Tunggu 1 menit.' }));
    return;
  }

  const body = await readJson(req).catch(() => ({}));
  const action = String(body.action || 'login');

  if (action === 'logout') {
    res.setHeader('Set-Cookie', buildClearCookieHeader({ secure: isHttps }));
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, authenticated: false }));
    return;
  }

  if (action === 'login') {
    const check = verifyOwnerPasscode(body.passcode, process.env);
    if (!check.ok) {
      res.statusCode = check.configured ? 401 : 503;
      res.end(JSON.stringify({ ok: false, error: check.error }));
      return;
    }
    // SECURITY: Always derive account identity strictly server-side — NEVER trust body.userId!
    const serverUid = String(process.env.NOVA_OWNER_ID || 'owner').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'owner';
    res.setHeader('Set-Cookie', buildSessionCookieHeader(serverUid, process.env, { secure: isHttps }));
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, authenticated: true, userId: serverUid }));
    return;
  }

  res.statusCode = 400;
  res.end(JSON.stringify({ ok: false, error: 'Action auth tidak dikenali.' }));
}

module.exports = handler;
