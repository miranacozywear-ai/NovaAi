'use strict';

/**
 * NOVA AI — Distributed Rate Limiter, Token Budget & Per-Account Quota Guard
 * Supports Upstash Redis REST API (distributed across Vercel regions/instances)
 * with clean in-memory fallback when Redis env vars are not configured.
 */

const crypto = require('crypto');
const { getAuthenticatedUser } = require('./auth');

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

async function redisPipeline(commands, env = process.env, fetchImpl = fetch) {
  const url = String(env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '') + '/pipeline';
  const token = String(env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1800);
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: ac.signal
    });
    if (!resp.ok) throw new Error('Redis HTTP ' + resp.status);
    return await resp.json();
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
      const count = Number(out?.[0]?.result || 0);
      if (count > limit) {
        return { allowed: false, backend: 'upstash-redis', retryAfterSec: windowSec };
      }
      return { allowed: true, backend: 'upstash-redis', remaining: Math.max(0, limit - count) };
    } catch (e) {
      // Fall back cleanly if Redis temporarily unreachable
    }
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
      const calls = Number(out?.[0]?.result || 0);
      const tokens = Number(out?.[2]?.result || 0);
      const agentRuns = isAgentRun ? Number(out?.[4]?.result || 0) : 0;
      if (calls > maxCalls || tokens > maxTokens || (isAgentRun && agentRuns > maxAgentRuns)) {
        return { allowed: false, backend: 'upstash-redis', calls, maxCalls, tokens, maxTokens, agentRuns, maxAgentRuns, error: 'Kuota harian akun tercapai. Coba lagi besok.' };
      }
      return { allowed: true, backend: 'upstash-redis', calls, maxCalls, tokens, maxTokens, agentRuns, maxAgentRuns };
    } catch (e) {}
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

async function getAccountQuotaStatus(req, userId = null, env = process.env) {
  const maxCalls = Number(env.NOVA_DAILY_CALL_LIMIT || 150);
  const maxTokens = Number(env.NOVA_DAILY_TOKEN_LIMIT || 150000);
  const maxAgentRuns = Number(env.NOVA_DAILY_AGENT_LIMIT || 40);
  const mKey = `${getDayKey()}:${getAccountKey(req, userId)}`;
  const cur = dailyUsage.get(mKey) || { calls: 0, tokens: 0, agentRuns: 0 };
  return {
    backend: hasRedis(env) ? 'upstash-redis' : 'memory-fallback',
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

  const authRequired = String(env.NOVA_AUTH_REQUIRED || '').toLowerCase() === 'true';
  const required = String(env.NOVA_API_ACCESS_TOKEN || '').trim();
  if (!authRequired && !required) return { ok: true, userId: null, mode: 'public-rate-limited' };

  const provided = String(
    req?.headers?.['x-nova-api-key'] ||
    String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '')
  ).trim();
  if (required && provided) {
    const a = crypto.createHash('sha256').update('nova-api:' + provided, 'utf8').digest();
    const b = crypto.createHash('sha256').update('nova-api:' + required, 'utf8').digest();
    if (crypto.timingSafeEqual(a, b)) return { ok: true, userId: 'api-owner', mode: 'token-protected' };
  }
  return { ok: false, error: 'Autentikasi diperlukan (login sesi HttpOnly atau header X-Nova-Api-Key).' };
}

function resetRateLimitsForTest() {
  buckets.clear();
  dailyUsage.clear();
}

module.exports = {
  getClientIp,
  hasRedis,
  checkServerlessRateLimit,
  checkDistributedRateLimit,
  consumeAccountQuota,
  getAccountQuotaStatus,
  checkOptionalApiAccess,
  resetRateLimitsForTest
};
