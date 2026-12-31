#!/usr/bin/env node
'use strict';

/**
 * NOVA AI — Production Environment & Upstash Redis Readiness Checker
 * Verifies required production env vars without ever printing secret values.
 * Usage: node scripts/check-production-env.js [--ping-redis]
 */

const { getAuthConfigDiagnostics } = require('../web/lib/auth');
const { hasRedis, isStrictFailClosedRequired } = require('../web/lib/guard');

async function main() {
  const env = process.env;
  const pingRedis = process.argv.includes('--ping-redis');
  const diag = getAuthConfigDiagnostics(env);
  const redisOk = hasRedis(env);
  const geminiOk = Boolean(String(env.GEMINI_API_KEY || '').trim());

  const checks = [
    { key: 'GEMINI_API_KEY', ok: geminiOk, required: true, hint: 'Wajib untuk AI cloud & voice live.' },
    { key: 'UPSTASH_REDIS_REST_URL + TOKEN', ok: redisOk, required: true, hint: 'Wajib untuk distributed rate limit & quota fail-closed.' },
    { key: 'NOVA_SESSION_SECRET (>=16 chars)', ok: diag.sessionSecretConfigured, required: true, hint: 'Generate: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"' },
    { key: 'NOVA_OWNER_PASSCODE', ok: diag.passcodeConfigured, required: true, hint: 'Passcode login HttpOnly pemilik NOVA AI.' },
    { key: 'NOVA_AUTH_REQUIRED=true', ok: diag.authRequired, required: true, hint: 'Mengaktifkan autentikasi wajib pada endpoint API berbayar.' },
    { key: 'NOVA_FAIL_CLOSED=true / VERCEL_ENV=production', ok: isStrictFailClosedRequired(env), required: true, hint: 'Memblokir akses bila Redis/Auth belum siap di production.' }
  ];

  console.log('=== NOVA AI Production Readiness Check ===');
  let failures = 0;
  for (const c of checks) {
    const icon = c.ok ? '[PASS]' : '[MISS]';
    if (!c.ok && c.required) failures++;
    console.log(`${icon} ${c.key}${c.ok ? '' : ' — ' + c.hint}`);
  }

  if (pingRedis && redisOk) {
    try {
      const url = String(env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '') + '/ping';
      const resp = await fetch(url, {
        headers: { Authorization: 'Bearer ' + String(env.UPSTASH_REDIS_REST_TOKEN).trim() }
      });
      const json = await resp.json().catch(() => ({}));
      if (resp.ok && json.result === 'PONG') {
        console.log('[PASS] Upstash Redis REST /ping -> PONG');
      } else {
        failures++;
        console.log('[FAIL] Upstash Redis REST /ping -> HTTP ' + resp.status);
      }
    } catch (e) {
      failures++;
      console.log('[FAIL] Upstash Redis REST /ping error: ' + (e.message || e));
    }
  }

  console.log(failures === 0 ? '\nREADY FOR PRODUCTION.' : `\nNOT READY: ${failures} konfigurasi belum terpenuhi.`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
