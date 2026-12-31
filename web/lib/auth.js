'use strict';

/**
 * NOVA AI — Server-Side User Authentication (Signed HttpOnly Session Cookie)
 * Never exposes secrets or passcodes to frontend JS, localStorage, or sessionStorage.
 */

const crypto = require('crypto');

const COOKIE_NAME = 'nova_session';
const SESSION_TTL_SEC = 12 * 60 * 60; // 12 hours

function getSessionSecret(env = process.env) {
  const explicit = String(env.NOVA_SESSION_SECRET || '').trim();
  if (explicit && explicit.length >= 16) return explicit;
  // Deterministic server-only fallback derived from GEMINI_API_KEY if explicit secret isn't set
  const base = String(env.GEMINI_API_KEY || env.ZANDILA_WEB_TOKEN || 'nova-dev-ephemeral-secret');
  return crypto.createHash('sha256').update('nova-session-key:' + base, 'utf8').digest('hex');
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update('nova-eq:' + String(a || ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update('nova-eq:' + String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function signSession(payload, env = process.env) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret(env)).update(body).digest('base64url');
  return body + '.' + sig;
}

function verifySessionToken(token, env = process.env) {
  const raw = String(token || '').trim();
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', getSessionSecret(env)).update(body).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || !parsed.uid || !parsed.exp || Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const header = String(req?.headers?.cookie || '');
  const out = {};
  header.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  });
  return out;
}

function getAuthenticatedUser(req, env = process.env) {
  const cookies = parseCookies(req);
  const session = verifySessionToken(cookies[COOKIE_NAME], env);
  if (session) {
    return { authenticated: true, userId: String(session.uid), role: String(session.role || 'owner'), method: 'cookie' };
  }
  const requiredKey = String(env.NOVA_API_ACCESS_TOKEN || '').trim();
  const headerKey = String(req?.headers?.['x-nova-api-key'] || String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '')).trim();
  if (requiredKey && headerKey && timingSafeEqualStr(headerKey, requiredKey)) {
    return { authenticated: true, userId: 'api-owner', role: 'owner', method: 'api-key' };
  }
  return { authenticated: false, userId: null, role: 'guest', method: 'none' };
}

function buildSessionCookieHeader(userId, env = process.env, { secure = true } = {}) {
  const token = signSession({
    uid: String(userId || 'owner'),
    role: 'owner',
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_SEC * 1000
  }, env);
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SEC}${secure ? '; Secure' : ''}`;
}

function buildClearCookieHeader({ secure = true } = {}) {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

function verifyOwnerPasscode(passcode, env = process.env) {
  const expected = String(env.NOVA_OWNER_PASSCODE || env.ZANDILA_WEB_TOKEN || '').trim();
  if (!expected) return { ok: false, configured: false, error: 'NOVA_OWNER_PASSCODE belum diatur di server.' };
  if (!timingSafeEqualStr(passcode, expected)) return { ok: false, configured: true, error: 'Passcode tidak valid.' };
  return { ok: true, configured: true };
}

module.exports = {
  COOKIE_NAME,
  signSession,
  verifySessionToken,
  getAuthenticatedUser,
  buildSessionCookieHeader,
  buildClearCookieHeader,
  verifyOwnerPasscode
};
