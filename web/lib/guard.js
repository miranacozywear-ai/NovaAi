'use strict';

/**
 * NOVA AI — Distributed Rate Limiter, Token Budget & Per-Account Quota Guard
 * Supports Upstash Redis REST API (distributed across Vercel regions/instances)
 * with clean in-memory fallback when Redis env vars are not configured.
 */

const crypto = require('crypto');
const { getAuthenticatedUser, isAuthRequired, isProductionLike, isSessionSecretConfigured } = require('./auth');

const buckets = new Map();
const dailyUsage = new Map();

function getClientIp(req) {
  const fwd = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req?.socket?.remoteAddress || 'unknown');
}

function getDayKey() {
  return new Date().toISOString().slice(0, 10);
}

function getAccountKey(req, userId) {
  if (userId) return 'user:' + String(userId);
  return 'ip:' + getClientIp(req);
}

function hasRedis(env = process.env) {
  return Boolean(String(env.UPSTASH_REDIS_REST_URL || '').trim() && String(env.UPSTASH_REDIS_REST_TOKEN || '').trim());
}

function isStrictFailClosedRequired(env = process.env) {
  return String(env.NOVA_FAIL_CLOSED || '').toLowerCase() === 'true' ||
    String(env.VERCEL_ENV || '').toLowerCase() === 'production';
}

function isFailClosed(env = process.env) {
  return isStrictFailClosedRequired(env) || hasRedis(env);
}

async function redisPipeline(commands, env = process.env, fetchImpl = fetch) {
  const rawUrl = String(env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/i.test(rawUrl)) {
    throw new Error('Format UPSTASH_REDIS_REST_URL tidak valid (wajib URL https:// dari tab REST API Upstash).');
  }
  const url = rawUrl + '/pipeline';
  const token = String(env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2200);
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: ac.signal
    });
    if (!resp.ok) throw new Error('Redis HTTP ' + resp.status);
    const out = await resp.json();
    if (!Array.isArray(out) || out.length !== commands.length) {
      throw new Error('Respons pipeline Redis tidak valid.');
    }
    for (let i = 0; i < out.length; i++) {
      const item = out[i];
      if (!item || typeof item !== 'object' || item.error) {
        throw new Error('Command Redis #' + (i + 1) + ' gagal.');
      }
    }
    return out;
  } finally {
    clearTimeout(timer);
  }
}

function checkServerlessRateLimit(req, { scope = 'api', limit = 30, windowMs = 60000 } = {}) {
  const key = scope + ':' + getClientIp(req);
  const now = Date.now();
  if (buckets.size > 500) {
    for (const [k, arr] of buckets.entries()) {
      if (!arr.length || now - arr[arr.length - 1] > windowMs) buckets.delete(k);
    }
  }
  const arr = (buckets.get(key) || []).filter(ts => now - ts < windowMs);
  if (arr.length >= limit) {
    buckets.set(key, arr);
    return { allowed: false, backend: 'memory-fallback', retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
  }
  arr.push(now);
  buckets.set(key, arr);
  return { allowed: true, backend: 'memory-fallback', remaining: limit - arr.length };
}

async function checkDistributedRateLimit(req, { scope = 'api', limit = 30, windowSec = 60, userId = null } = {}, env = process.env, fetchImpl = fetch) {
  if (hasRedis(env)) {
    const id = getAccountKey(req, userId);
    const windowBucket = Math.floor(Date.now() / (windowSec * 1000));
    const rKey = `nova:rl:${scope}:${id}:${windowBucket}`;
    try {
      const out = await redisPipeline([['INCR', rKey], ['EXPIRE', rKey, windowSec + 5]], env, fetchImpl);
      const count = Number(out[0].result);
      if (!Number.isFinite(count)) throw new Error('Nilai counter Redis tidak valid.');
      if (count > limit) {
        return { allowed: false, backend: 'upstash-redis', retryAfterSec: windowSec };
      }
      return { allowed: true, backend: 'upstash-redis', remaining: Math.max(0, limit - count) };
    } catch (e) {
      if (isFailClosed(env)) {
        return {
          allowed: false,
          failClosed: true,
          backend: 'upstash-redis',
          retryAfterSec: 15,
          error: 'Layanan rate-limit terdistribusi sedang tidak tersedia (fail-closed).'
        };
      }
    }
  } else if (isStrictFailClosedRequired(env)) {
    return {
      allowed: false,
      failClosed: true,
      backend: 'unconfigured',
      retryAfterSec: 30,
      error: 'Fail-closed production aktif tetapi UPSTASH_REDIS_REST_URL/TOKEN belum dikonfigurasi.'
    };
  }
  return checkServerlessRateLimit(req, { scope, limit, windowMs: windowSec * 1000 });
}

async function consumeAccountQuota(req, { userId = null, estimatedTokens = 1500, isAgentRun = false } = {}, env = process.env, fetchImpl = fetch) {
  const maxCalls = Number(env.NOVA_DAILY_CALL_LIMIT || 150);
  const maxTokens = Number(env.NOVA_DAILY_TOKEN_LIMIT || 150000);
  const maxAgentRuns = Number(env.NOVA_DAILY_AGENT_LIMIT || 40);
  const acct = getAccountKey(req, userId);
  const day = getDayKey();

  if (hasRedis(env)) {
    const cKey = `nova:q:calls:${day}:${acct}`;
    const tKey = `nova:q:tokens:${day}:${acct}`;
    const aKey = `nova:q:agent:${day}:${acct}`;
    try {
      const cmds = [
        ['INCR', cKey], ['EXPIRE', cKey, 90000],
        ['INCRBY', tKey, Math.max(1, Math.round(estimatedTokens))], ['EXPIRE', tKey, 90000]
      ];
      if (isAgentRun) cmds.push(['INCR', aKey], ['EXPIRE', aKey, 90000]);
      const out = await redisPipeline(cmds, env, fetchImpl);
      const calls = Number(out[0].result);
      const tokens = Number(out[2].result);
      const agentRuns = isAgentRun ? Number(out[4].result) : 0;
      if (!Number.isFinite(calls) || !Number.isFinite(tokens) || !Number.isFinite(agentRuns)) {
        throw new Error('Counter kuota Redis tidak valid.');
      }
      if (calls > maxCalls || tokens > maxTokens || (isAgentRun && agentRuns > maxAgentRuns)) {
        return { allowed: false, backend: 'upstash-redis', calls, maxCalls, tokens, maxTokens, agentRuns, maxAgentRuns, error: 'Kuota harian akun tercapai. Coba lagi besok.' };
      }
      return { allowed: true, backend: 'upstash-redis', calls, maxCalls, tokens, maxTokens, agentRuns, maxAgentRuns };
    } catch (e) {
      if (isFailClosed(env)) {
        return {
          allowed: false,
          failClosed: true,
          backend: 'upstash-redis',
          error: 'Layanan kuota terdistribusi gagal (fail-closed).'
        };
      }
    }
  } else if (isStrictFailClosedRequired(env)) {
    return {
      allowed: false,
      failClosed: true,
      backend: 'unconfigured',
      error: 'Fail-closed kuota production aktif tetapi Upstash Redis belum dikonfigurasi.'
    };
  }

  const mKey = `${day}:${acct}`;
  const cur = dailyUsage.get(mKey) || { calls: 0, tokens: 0, agentRuns: 0 };
  if (cur.calls + 1 > maxCalls || cur.tokens + estimatedTokens > maxTokens || (isAgentRun && cur.agentRuns + 1 > maxAgentRuns)) {
    return { allowed: false, backend: 'memory-fallback', ...cur, maxCalls, maxTokens, maxAgentRuns, error: 'Kuota harian akun tercapai. Coba lagi besok.' };
  }
  cur.calls += 1;
  cur.tokens += Math.max(1, Math.round(estimatedTokens));
  if (isAgentRun) cur.agentRuns += 1;
  dailyUsage.set(mKey, cur);
  return { allowed: true, backend: 'memory-fallback', ...cur, maxCalls, maxTokens, maxAgentRuns };
}

async function getAccountQuotaStatus(req, userId = null, env = process.env, fetchImpl = fetch) {
  const maxCalls = Number(env.NOVA_DAILY_CALL_LIMIT || 150);
  const maxTokens = Number(env.NOVA_DAILY_TOKEN_LIMIT || 150000);
  const maxAgentRuns = Number(env.NOVA_DAILY_AGENT_LIMIT || 40);
  const acct = getAccountKey(req, userId);
  const day = getDayKey();

  if (hasRedis(env)) {
    const cKey = `nova:q:calls:${day}:${acct}`;
    const tKey = `nova:q:tokens:${day}:${acct}`;
    const aKey = `nova:q:agent:${day}:${acct}`;
    try {
      const out = await redisPipeline([['MGET', cKey, tKey, aKey]], env, fetchImpl);
      const vals = Array.isArray(out[0].result) ? out[0].result : [0, 0, 0];
      return {
        ok: true,
        backend: 'upstash-redis',
        calls: Number(vals[0] || 0),
        maxCalls,
        tokens: Number(vals[1] || 0),
        maxTokens,
        agentRuns: Number(vals[2] || 0),
        maxAgentRuns
      };
    } catch (e) {
      return {
        ok: false,
        failClosed: true,
        backend: 'upstash-redis',
        error: 'Gagal membaca status kuota dari Redis (periksa format UPSTASH_REDIS_REST_URL https:// dan token REST API).',
        maxCalls,
        maxTokens,
        maxAgentRuns
      };
    }
  }

  if (isStrictFailClosedRequired(env)) {
    return {
      ok: false,
      failClosed: true,
      backend: 'unconfigured',
      error: 'Upstash Redis belum dikonfigurasi (fail-closed production aktif).',
      maxCalls,
      maxTokens,
      maxAgentRuns
    };
  }

  const mKey = `${day}:${acct}`;
  const cur = dailyUsage.get(mKey) || { calls: 0, tokens: 0, agentRuns: 0 };
  return {
    ok: true,
    backend: 'memory-fallback',
    calls: cur.calls,
    maxCalls,
    tokens: cur.tokens,
    maxTokens,
    agentRuns: cur.agentRuns,
    maxAgentRuns
  };
}

function checkOptionalApiAccess(req, env = process.env) {
  const auth = getAuthenticatedUser(req, env);
  if (auth.authenticated) return { ok: true, userId: auth.userId, mode: auth.method };

  const authRequired = isAuthRequired(env);
  const requiredKey = String(env.NOVA_API_ACCESS_TOKEN || '').trim();
  if (!authRequired && !requiredKey) return { ok: true, userId: null, mode: 'public-rate-limited' };

  const provided = String(
    req?.headers?.['x-nova-api-key'] ||
    String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '')
  ).trim();
  if (requiredKey && provided) {
    const a = crypto.createHash('sha256').update('nova-api:' + provided, 'utf8').digest();
    const b = crypto.createHash('sha256').update('nova-api:' + requiredKey, 'utf8').digest();
    if (crypto.timingSafeEqual(a, b)) return { ok: true, userId: 'api-owner', mode: 'token-protected' };
  }

  const hasPasscode = Boolean(String(env.NOVA_OWNER_PASSCODE || env.ZANDILA_WEB_TOKEN || '').trim());
  if (isProductionLike(env) && (!hasPasscode && !requiredKey)) {
    return {
      ok: false,
      failClosed: true,
      statusCode: 503,
      error: 'Mode fail-closed production aktif tetapi NOVA_OWNER_PASSCODE dan NOVA_API_ACCESS_TOKEN belum diatur di server.'
    };
  }
  if (isProductionLike(env) && hasPasscode && !isSessionSecretConfigured(env) && !requiredKey) {
    return {
      ok: false,
      failClosed: true,
      statusCode: 503,
      error: 'Mode fail-closed production aktif tetapi NOVA_SESSION_SECRET (min 16 karakter) belum diatur di server.'
    };
  }

  return { ok: false, statusCode: 401, error: 'Autentikasi diperlukan (login sesi HttpOnly atau header X-Nova-Api-Key).' };
}

function resetRateLimitsForTest() {
  buckets.clear();
  dailyUsage.clear();
}

module.exports = {
  getClientIp,
  hasRedis,
  isFailClosed,
  isStrictFailClosedRequired,
  checkServerlessRateLimit,
  checkDistributedRateLimit,
  consumeAccountQuota,
  getAccountQuotaStatus,
  checkOptionalApiAccess,
  resetRateLimitsForTest
};
