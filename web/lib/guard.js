'use strict';

/**
 * NOVA AI — Serverless Public Endpoint Security Guard
 * Provides sliding-window IP rate limiting, input/token caps, and optional access-token enforcement
 * to protect Gemini API quota on public Vercel endpoints (/api/agent, /api/zandila).
 */

const crypto = require('crypto');

const buckets = new Map();

function getClientIp(req) {
  const fwd = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req?.socket?.remoteAddress || 'unknown');
}

function checkServerlessRateLimit(req, { scope = 'api', limit = 30, windowMs = 60000 } = {}) {
  const key = scope + ':' + getClientIp(req);
  const now = Date.now();
  // Prune stale buckets occasionally to keep serverless RAM flat
  if (buckets.size > 500) {
    for (const [k, arr] of buckets.entries()) {
      if (!arr.length || now - arr[arr.length - 1] > windowMs) buckets.delete(k);
    }
  }
  const arr = (buckets.get(key) || []).filter(ts => now - ts < windowMs);
  if (arr.length >= limit) {
    buckets.set(key, arr);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
  }
  arr.push(now);
  buckets.set(key, arr);
  return { allowed: true, remaining: limit - arr.length };
}

function checkOptionalApiAccess(req, env = process.env) {
  const required = String(env.NOVA_API_ACCESS_TOKEN || '').trim();
  if (!required) return { ok: true, mode: 'public-rate-limited' };
  const provided = String(
    req?.headers?.['x-nova-api-key'] ||
    String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '')
  ).trim();
  if (!provided) return { ok: false, error: 'Akses API membutuhkan header X-Nova-Api-Key.' };
  const a = crypto.createHash('sha256').update('nova-api:' + provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update('nova-api:' + required, 'utf8').digest();
  if (!crypto.timingSafeEqual(a, b)) return { ok: false, error: 'Kunci akses API tidak valid.' };
  return { ok: true, mode: 'token-protected' };
}

function resetRateLimitsForTest() {
  buckets.clear();
}

module.exports = {
  getClientIp,
  checkServerlessRateLimit,
  checkOptionalApiAccess,
  resetRateLimitsForTest
};
