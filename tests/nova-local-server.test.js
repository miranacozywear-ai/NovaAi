'use strict';

/**
 * NOVA AI — Local-First Full-Stack Server Unit & Integration Tests
 * Verifies localhost canonicalization, strict static sandbox, security headers,
 * placeholder `[SENSITIVE]` stripping, and real mounted /api/* endpoints.
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createLocalWebServer, parseEnvFile } = require('../web/local-server');

function request(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  }

  console.log('NOVA AI Local-First Server Test Suite');

  await test('parseEnvFile strips [SENSITIVE] placeholders and quotes cleanly', async () => {
    const tmp = path.join(os.tmpdir(), 'nova-env-test-' + Date.now() + '.env');
    fs.writeFileSync(tmp, 'GEMINI_API_KEY="[SENSITIVE]"\nFOO="bar_123"\nEMPTY=\n# comment\nPLAIN=ok\n', 'utf8');
    try {
      const parsed = parseEnvFile(tmp);
      assert.strictEqual(parsed.GEMINI_API_KEY, undefined);
      assert.strictEqual(parsed.FOO, 'bar_123');
      assert.strictEqual(parsed.PLAIN, 'ok');
      assert.strictEqual(parsed.EMPTY, undefined);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  const server = createLocalWebServer({ port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    await test('GET / returns 200 with Strict CSP, X-Frame-Options DENY, and nosniff', async () => {
      const r = await request(port, '/');
      assert.strictEqual(r.status, 200);
      assert.ok(r.headers['content-security-policy'].includes("default-src 'self'"));
      assert.strictEqual(r.headers['x-frame-options'], 'DENY');
      assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
      assert.ok(r.body.includes('Nova AI'));
    });

    await test('GET / with Host: localhost canonicalizes via 302 to 127.0.0.1 for same-site cookies', async () => {
      const r = await request(port, '/', { Host: `localhost:${port}` });
      assert.strictEqual(r.status, 302);
      assert.strictEqual(r.headers.location, `http://127.0.0.1:${port}/`);
    });

    await test('Blocks sensitive files (.env.local, local-server.js, lib/, encoded traversal) with 403/404', async () => {
      for (const p of ['/.env.local', '/local-server.js', '/lib/auth.js', '/%2e%2e/package.json']) {
        const r = await request(port, p);
        assert.strictEqual(r.status, 403, `Expected 403 for ${p}, got ${r.status}`);
      }
      const normTrav = await request(port, '/../package.json');
      assert.ok(normTrav.status === 403 || normTrav.status === 404, `Expected 403/404 for /../package.json, got ${normTrav.status}`);
    });

    await test('Mounts live /api/local-status, /api/agent, /api/auth, and /api/nova without leaking secrets', async () => {
      const s = await request(port, '/api/local-status');
      assert.strictEqual(s.status, 200);
      const sj = JSON.parse(s.body);
      assert.strictEqual(sj.ok, true);
      assert.strictEqual(sj.localMode, true);
      assert.strictEqual(sj.companionUrl, 'http://127.0.0.1:47821');

      const ag = await request(port, '/api/agent');
      assert.strictEqual(ag.status, 200);
      assert.strictEqual(JSON.parse(ag.body).ok, true);

      const au = await request(port, '/api/auth');
      assert.strictEqual(au.status, 200);
      assert.strictEqual(JSON.parse(au.body).ok, true);

      const nv = await request(port, '/api/nova');
      assert.strictEqual(nv.status, 200);
      assert.strictEqual(JSON.parse(nv.body).databaseAccess, false);
    });

    await test('Local Companion bridge blocks cross-origin & missing X-Nova-Session (403)', async () => {
      const noHdr = await request(port, '/local-companion/health', { Host: `127.0.0.1:${port}` });
      assert.strictEqual(noHdr.status, 403);

      const evilOrigin = await request(port, '/local-companion/health', {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example.com',
        'X-Nova-Session': 'sess-test'
      });
      assert.strictEqual(evilOrigin.status, 403);

      const evilHost = await request(port, '/local-companion/health', {
        Host: 'attacker.local:3000',
        'X-Nova-Session': 'sess-test'
      });
      assert.strictEqual(evilHost.status, 403);

      // Missing double-submit CSRF cookie/header must also be rejected (403)
      const noCsrf = await request(port, '/local-companion/health', {
        Host: `127.0.0.1:${port}`,
        'X-Nova-Session': 'sess-test'
      });
      assert.strictEqual(noCsrf.status, 403);

      // Wrong CSRF header even with valid cookie must be rejected (403)
      const statusResp = await request(port, '/api/local-status', { Host: `127.0.0.1:${port}` });
      const statusJson = JSON.parse(statusResp.body);
      assert.ok(statusJson.bridgeCsrf && statusJson.bridgeCsrf.length >= 32, 'Expected bridgeCsrf token');
      const setCookie = [].concat(statusResp.headers['set-cookie'] || []).join('; ');
      const cookieMatch = setCookie.match(/nova_local_bridge=([^;]+)/);
      assert.ok(cookieMatch, 'Expected HttpOnly nova_local_bridge cookie');

      const badCsrf = await request(port, '/local-companion/health', {
        Host: `127.0.0.1:${port}`,
        Cookie: `nova_local_bridge=${cookieMatch[1]}`,
        'X-Nova-Session': 'sess-test',
        'X-Nova-Bridge-Csrf': 'invalid-csrf-token'
      });
      assert.strictEqual(badCsrf.status, 403);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  console.log(`\nALL ${passed} LOCAL-FIRST SERVER TESTS PASSED.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
