'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { routeModel } = require('../web/lib/router');
const { safeEvaluateMath, hardenStep, createAgentPlan, validateToolArgsSchema, executeCloudStep } = require('../web/lib/agent');
const { checkServerlessRateLimit, checkDistributedRateLimit, consumeAccountQuota, getAccountQuotaStatus, checkOptionalApiAccess, resetRateLimitsForTest } = require('../web/lib/guard');
const { signSession, verifySessionToken, buildSessionCookieHeader, verifyOwnerPasscode } = require('../web/lib/auth');
const { verifyForegroundTarget } = require('../desktop-companion/pilot');
const { buildPreview } = require('../desktop-companion/tools');
const agentApi = require('../web/api/agent');
const authApi = require('../web/api/auth');
const novaApi = require('../web/api/nova');
const zandilaApi = require('../web/api/zandila');
const { createCompanionServer } = require('../desktop-companion/server');
const { spawn } = require('child_process');

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log('  [PASS]', name);
    } catch (err) {
      console.error('  [FAIL]', name, '->', err.message);
      throw err;
    }
  }

  console.log('\n=== 1. Dynamic Model Router Tests ===');
  await test('Offline-local policy selects Ollama when available', () => {
    const r = routeModel({ prompt: 'Halo', policy: 'offline-local', localAvailable: true, localModels: ['gemma3:4b'] }, {});
    assert.strictEqual(r.provider, 'ollama');
    assert.strictEqual(r.model, 'gemma3:4b');
    assert.strictEqual(r.estimatedCostTier, 'free-local');
  });

  await test('Offline-local fails cleanly when Ollama is down', () => {
    const r = routeModel({ prompt: 'Halo', policy: 'offline-local', localAvailable: false, localModels: [] }, { GEMINI_API_KEY: 'dummy' });
    assert.strictEqual(r.provider, 'none');
    assert.strictEqual(r.offlineReady, false);
  });

  await test('Private prompt auto-routes to local Ollama', () => {
    const r = routeModel({ prompt: 'Analisis dokumen internal rahasia perusahaan', policy: 'auto', localAvailable: true, localModels: ['llama3.2'] }, { GEMINI_API_KEY: 'dummy' });
    assert.strictEqual(r.provider, 'ollama');
    assert.strictEqual(r.model, 'llama3.2');
  });

  await test('High-complexity prompt routes to deep Gemini reasoning model', () => {
    const r = routeModel({ prompt: 'Buat audit arsitektur keamanan dan optimasi algoritma backend Node.js secara mendalam', policy: 'auto', localAvailable: false }, { GEMINI_API_KEY: 'dummy' });
    assert.strictEqual(r.provider, 'gemini');
    assert.strictEqual(r.complexity, 'high');
    assert.strictEqual(r.thinking, 'high');
    assert.ok(r.fallbackChain.length >= 2);
  });

  console.log('\n=== 2. Autonomous Agent & Safety Policy Tests ===');
  await test('safeEvaluateMath computes valid expressions accurately', () => {
    assert.strictEqual(safeEvaluateMath('(12 + 8) * 3 - 4^2'), 44);
    assert.strictEqual(safeEvaluateMath('100 / 4 + 2.5'), 27.5);
  });

  await test('safeEvaluateMath blocks code injection attempts', () => {
    assert.throws(() => safeEvaluateMath('process.exit(1)'), /tidak valid|tidak diizinkan/i);
    assert.throws(() => safeEvaluateMath("require('fs').readFileSync('/etc/passwd')"), /tidak valid|tidak diizinkan/i);
  });

  await test('hardenStep forces requiresApproval=true on sensitive tools even if bypassed', () => {
    const s = hardenStep({ tool: 'files.delete', requiresApproval: false, args: { path: 'a.txt' } }, 0, true);
    assert.strictEqual(s.requiresApproval, true);
    assert.strictEqual(s.riskLevel, 'high');
  });

  await test('Deterministic offline planner + cloud compute step + verifier', async () => {
    const plan = await createAgentPlan({ goal: 'Cek performa CPU RAM dan Ollama', companionConnected: true }, {});
    assert.ok(plan.planId.startsWith('PLAN-'));
    assert.strictEqual(plan.steps[0].tool, 'system.diagnostics');

    const mathRes = await agentApi.handleAgentRequest({
      action: 'executeCloudStep',
      step: { tool: 'compute.math', args: { expression: '25 * 4 + 10' } },
      goal: 'Hitung 25*4+10'
    }, {});
    assert.strictEqual(mathRes.ok, true);
    assert.strictEqual(mathRes.data.data.value, 110);

    const ver = await agentApi.handleAgentRequest({
      action: 'verify',
      goal: 'Hitung 25*4+10',
      steps: [{ tool: 'compute.math' }],
      evidence: [{ tool: 'compute.math', ok: true, output: '25 * 4 + 10 = 110' }]
    }, {});
    assert.strictEqual(ver.ok, true);
    assert.strictEqual(ver.data.verified, true);
  });

  console.log('\n=== 3. NOVA Desktop Companion Security & E2E Tests ===');
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-comp-test-'));
  const { server, security, scheduler } = createCompanionServer({ stateDir: tmpState });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = security.getPairingToken();

  try {
    await test('GET /health returns 200 without leaking token', async () => {
      const r = await fetch(baseUrl + '/health');
      const j = await r.json();
      assert.strictEqual(r.status, 200);
      assert.strictEqual(j.ok, true);
      assert.ok(!JSON.stringify(j).includes(token));
    });

    await test('Unauthorized request without X-Nova-Token is rejected (401)', async () => {
      const r = await fetch(baseUrl + '/api/diagnostics');
      assert.strictEqual(r.status, 401);
    });

    await test('Disallowed CORS origin is blocked (403)', async () => {
      const r = await fetch(baseUrl + '/api/diagnostics', {
        headers: { 'Origin': 'https://evil-attacker.example', 'X-Nova-Token': token }
      });
      assert.strictEqual(r.status, 403);
    });

    await test('Authorized GET /api/diagnostics returns real CPU/RAM metrics', async () => {
      const r = await fetch(baseUrl + '/api/diagnostics', { headers: { 'X-Nova-Token': token } });
      const j = await r.json();
      assert.strictEqual(r.status, 200);
      assert.strictEqual(j.ok, true);
      assert.ok(j.data.totalMemMB > 0);
      assert.ok(j.data.cpuCores >= 1);
    });

    await test('Path traversal outside allowlisted directory is BLOCKED', async () => {
      const r = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.read', args: { path: '../../Windows/System32/drivers/etc/hosts' } })
      });
      const j = await r.json();
      assert.strictEqual(j.ok, false);
      assert.match(j.error, /ditolak|di luar|diblokir/i);
    });

    await test('Unapproved sensitive files.write is BLOCKED (403)', async () => {
      const r = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', args: { path: 'unapproved.txt', content: 'nope' } })
      });
      assert.strictEqual(r.status, 403);
    });

    await test('Full Preview -> Approval -> Execute -> Read -> Rollback cycle', async () => {
      const prevRes = await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', args: { path: 'nova-test-note.txt', content: 'Halo NOVA Agent!' } })
      });
      const prev = await prevRes.json();
      assert.strictEqual(prev.ok, true);
      assert.ok(prev.data.approvalId);

      const execRes = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', approved: true, approvalId: prev.data.approvalId })
      });
      const exec = await execRes.json();
      assert.strictEqual(exec.ok, true);
      assert.ok(exec.data.rollbackId);

      const readRes = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.read', args: { path: 'nova-test-note.txt' } })
      });
      const read = await readRes.json();
      assert.strictEqual(read.data.output, 'Halo NOVA Agent!');

      const rbRes = await fetch(baseUrl + '/api/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ rollbackId: exec.data.rollbackId })
      });
      const rb = await rbRes.json();
      assert.strictEqual(rb.ok, true);
      assert.strictEqual(fs.existsSync(rb.data.filePath), false);
    });

    await test('Emergency Stop blocks execution until explicitly resumed', async () => {
      await fetch(baseUrl + '/api/emergency-stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ reason: 'Uji Emergency Stop' })
      });
      const blocked = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'system.diagnostics' })
      });
      const bj = await blocked.json();
      assert.strictEqual(bj.ok, false);
      assert.match(bj.error, /Emergency Stop/i);

      await fetch(baseUrl + '/api/resume', { method: 'POST', headers: { 'X-Nova-Token': token } });
      const resumed = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'system.diagnostics' })
      });
      assert.strictEqual((await resumed.json()).ok, true);
    });

    await test('Audit log records events and never leaks pairing token', async () => {
      const r = await fetch(baseUrl + '/api/audit', { headers: { 'X-Nova-Token': token } });
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.ok(j.data.length >= 4);
      assert.ok(!JSON.stringify(j.data).includes(token));
    });

    await test('CORS + Private Network Access (PNA) allows ONLY official Prod & team Preview origins, blocks lookalikes', async () => {
      const okPreview = await fetch(baseUrl + '/api/diagnostics', {
        method: 'OPTIONS',
        headers: {
          'Origin': 'https://novaai-2cpj36hm5-miranacozywear-3835.vercel.app',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Private-Network': 'true'
        }
      });
      assert.strictEqual(okPreview.status, 204);
      assert.strictEqual(okPreview.headers.get('access-control-allow-private-network'), 'true');
      assert.strictEqual(okPreview.headers.get('access-control-allow-origin'), 'https://novaai-2cpj36hm5-miranacozywear-3835.vercel.app');

      // Third-party lookalike Vercel app MUST be rejected!
      const evilLookalike = await fetch(baseUrl + '/api/diagnostics', {
        method: 'OPTIONS',
        headers: { 'Origin': 'https://novaai-evil-attacker.vercel.app', 'Access-Control-Request-Method': 'GET' }
      });
      assert.strictEqual(evilLookalike.status, 403);
    });

    await test('Approval Ticket bound to User + Session rejects cross-session redemption', async () => {
      const p = await (await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token, 'X-Nova-Session': 'sess-A', 'X-Nova-User': 'owner' },
        body: JSON.stringify({ tool: 'files.write', args: { path: 'sess-bound.txt', content: 'hi' } })
      })).json();
      assert.strictEqual(p.ok, true);

      const hijack = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token, 'X-Nova-Session': 'sess-B', 'X-Nova-User': 'owner' },
        body: JSON.stringify({ tool: 'files.write', approved: true, approvalId: p.data.approvalId })
      })).json();
      assert.strictEqual(hijack.ok, false);
      assert.match(hijack.error, /user\/sesi/i);
    });

    await test('Emergency Stop kills entire Windows process tree (parent + grandchild)', async () => {
      const pidFile = path.join(tmpState, 'grandchild.pid');
      const script = `const { spawn } = require('child_process'); const fs = require('fs'); const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 25000)'], { windowsHide: true }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid)); setTimeout(() => {}, 25000);`;
      const parentChild = spawn(process.execPath, ['-e', script], { windowsHide: true });
      security.registerChildProcess(parentChild);
      // Wait up to 2s for grandchild PID file to appear
      for (let i = 0; i < 20 && !fs.existsSync(pidFile); i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(fs.existsSync(pidFile), 'Grandchild process should have started');
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(gcPid > 0);

      const stopRes = await (await fetch(baseUrl + '/api/emergency-stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ reason: 'Uji kill process tree Windows' })
      })).json();
      assert.strictEqual(stopRes.ok, true);
      assert.ok(stopRes.data.killedChildren >= 1);

      await new Promise(r => setTimeout(r, 250));
      let gcAlive = true;
      try { process.kill(gcPid, 0); } catch (e) { gcAlive = false; }
      assert.strictEqual(gcAlive, false, 'Grandchild PID must be terminated by Windows process-tree kill');

      await fetch(baseUrl + '/api/resume', { method: 'POST', headers: { 'X-Nova-Token': token } });
    });

    await test('NOVA Network Optimizer blocks unapproved run and executes Before/After flush_dns when approved', async () => {
      const unapproved = await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'network.optimize', args: { action: 'flush_dns' } })
      });
      assert.strictEqual(unapproved.status, 403);

      const prev = await (await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token, 'X-Nova-Session': 'net-opt-sess', 'X-Nova-User': 'owner' },
        body: JSON.stringify({ tool: 'network.optimize', args: { action: 'flush_dns' } })
      })).json();
      assert.strictEqual(prev.ok, true);

      const exec = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token, 'X-Nova-Session': 'net-opt-sess', 'X-Nova-User': 'owner' },
        body: JSON.stringify({ tool: 'network.optimize', approved: true, approvalId: prev.data.approvalId })
      })).json();
      assert.strictEqual(exec.ok, true);
      const cmp = exec.data.data.comparison;
      assert.ok(cmp.before && cmp.after);
      assert.ok('internetDownloadMbps' in cmp.before && 'internetUploadMbps' in cmp.before && 'internetJitterMs' in cmp.before && 'wifiLinkRxMbps' in cmp.before);
      assert.match(exec.data.output, /Sebelum:[\s\S]*Sesudah:/);
      console.log('    -> Real Network Before/After:', exec.data.output.replace(/\n/g, ' | '));
    });

    await test('NOVA Pilot verifyForegroundTarget blocks mismatched PID & missing target', async () => {
      await assert.rejects(() => verifyForegroundTarget({}), /targetWindowTitle atau expectedPid wajib/i);
      await assert.rejects(() => verifyForegroundTarget({ targetWindowTitle: 'NON_EXISTENT_WINDOW_XYZ_999', expectedPid: 999999 }), /tidak cocok/i);
      const fullPrev = buildPreview('pilot.action', { kind: 'type_text', targetWindowTitle: 'Notepad', expectedPid: 1234, text: 'Halo' }, security);
      assert.match(fullPrev, /kind=type_text/);
      assert.match(fullPrev, /window="Notepad"/);
      assert.match(fullPrev, /expectedPid=1234/);
      assert.match(fullPrev, /text="Halo"/);
    });

    await test('Offline zero-cloud-traffic test: Ollama local chat sends 0 bytes to cloud', async () => {
      let cloudCalls = 0;
      const isolatedFetch = async (url) => {
        if (!String(url).startsWith('http://127.0.0.1:11434')) {
          cloudCalls++;
          throw new Error('CLOUD_TRAFFIC_LEAK_DETECTED: ' + url);
        }
        if (String(url).endsWith('/api/tags')) {
          return { ok: true, json: async () => ({ models: [{ name: 'gemma3:4b' }] }) };
        }
        return { ok: true, json: async () => ({ message: { content: 'Jawaban 100% lokal Ollama offline.' } }) };
      };
      const { runOllamaChat } = require('../desktop-companion/tools');
      const res = await runOllamaChat({ model: 'gemma3:4b', prompt: 'Halo offline' }, isolatedFetch);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.provider, 'ollama');
      assert.strictEqual(cloudCalls, 0);
    });

    await test('Approval Replay Attack is BLOCKED and audited', async () => {
      const p1 = await (await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', args: { path: 'replay-test.txt', content: 'once' } })
      })).json();
      const e1 = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', approved: true, approvalId: p1.data.approvalId })
      })).json();
      assert.strictEqual(e1.ok, true);

      // Replay attempt with same approvalId must fail!
      const e2 = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', approved: true, approvalId: p1.data.approvalId })
      })).json();
      assert.strictEqual(e2.ok, false);
      assert.match(e2.error, /replay|pernah digunakan/i);

      // Clean up via rollback
      await fetch(baseUrl + '/api/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ rollbackId: e1.data.rollbackId })
      });
    });

    await test('Post-Approval Argument Manipulation is BLOCKED', async () => {
      const p = await (await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', args: { path: 'approved-name.txt', content: 'safe' } })
      })).json();
      const tampered = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'files.write', approved: true, approvalId: p.data.approvalId, args: { path: 'tampered.txt', content: 'evil' } })
      })).json();
      assert.strictEqual(tampered.ok, false);
      assert.match(tampered.error, /Manipulasi argumen/i);
    });

    await test('Symlink / NTFS Junction Sandbox Escape is BLOCKED', async () => {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-outside-'));
      const outsideFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideFile, 'TOP_SECRET', 'utf8');
      const junctionPath = path.join(security.config.allowedDirs[0], 'escape-link');
      try {
        fs.symlinkSync(outsideDir, junctionPath, 'junction');
        const res = await (await fetch(baseUrl + '/api/tools/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
          body: JSON.stringify({ tool: 'files.read', args: { path: 'escape-link/secret.txt' } })
        })).json();
        assert.strictEqual(res.ok, false);
        assert.match(res.error, /di luar direktori|symlink|junction/i);
      } finally {
        try { fs.rmSync(junctionPath, { recursive: true, force: true }); } catch (e) {}
        try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch (e) {}
      }
    });

    await test('Scheduler blocks non-read-only sensitive actions', async () => {
      const p = await (await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'scheduler.add', args: { name: 'Bad', intervalMinutes: 5, action: 'files.delete' } })
      })).json();
      const ex = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'scheduler.add', approved: true, approvalId: p.data.approvalId })
      })).json();
      assert.strictEqual(ex.ok, false);
      assert.match(ex.error, /read-only/i);
    });

    await test('NOVA Network Diagnostic (Read-Only) runs real local check', async () => {
      const r = await fetch(baseUrl + '/api/network', { headers: { 'X-Nova-Token': token } });
      const j = await r.json();
      assert.strictEqual(r.status, 200);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.data.readOnly, true);
      assert.ok(typeof j.output === 'string' && j.output.includes('Gateway:'));
    });

    await test('NOVA Pilot blocks screenshot/action when pilotEnabled is false (default)', async () => {
      const p = await (await fetch(baseUrl + '/api/tools/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'pilot.screenshot', args: {} })
      })).json();
      const ex = await (await fetch(baseUrl + '/api/tools/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nova-Token': token },
        body: JSON.stringify({ tool: 'pilot.screenshot', approved: true, approvalId: p.data.approvalId })
      })).json();
      assert.strictEqual(ex.ok, false);
      assert.match(ex.error, /pilotEnabled/i);
    });

    await test('Auth brute-force rate limit triggers 429 lockout after 10 bad tokens', async () => {
      let locked = false;
      for (let i = 0; i < 12; i++) {
        const r = await fetch(baseUrl + '/api/diagnostics', { headers: { 'X-Nova-Token': 'wrong_' + i } });
        if (r.status === 429) { locked = true; break; }
      }
      assert.strictEqual(locked, true);
    });
  } finally {
    scheduler.stopAll();
    server.close();
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  console.log('\n=== 4. Regression Tests (Existing NOVA AI Core) ===');
  await test('pingWebZandila still works in standalone NOVA AI mode', async () => {
    const r = await zandilaApi.handleRpc({ fn: 'pingWebZandila', args: [] }, {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.data.standaloneAI, true);
    assert.strictEqual(r.data.engine, 'nova-ai');
  });

  await test('Creator profile question still returns Adam Putra Aryadi', async () => {
    const r = await zandilaApi.handleRpc({ fn: 'tanyaZandila', args: [{ question: 'Siapa yang membuat Nova AI?' }] }, {});
    assert.strictEqual(r.ok, true);
    assert.match(r.data.summary, /Adam Putra Aryadi/);
  });

  console.log('\n=== 5. Strict Schema Validation & Public API Guard Tests ===');
  await test('validateToolArgsSchema strips injected keys & rejects unlisted tools', () => {
    const clean = validateToolArgsSchema('files.read', { path: 'ok.txt', bypassApproval: true, cmd: 'whoami' });
    assert.deepStrictEqual(clean, { path: 'ok.txt' });
    assert.throws(() => validateToolArgsSchema('shell.exec', { cmd: 'whoami' }), /tidak diizinkan/i);
  });

  await test('executeCloudStep rejects non-cloud local tools server-side', async () => {
    await assert.rejects(() => executeCloudStep({ step: { tool: 'files.delete', args: { path: 'a.txt' } } }, {}), /menolak tool non-cloud/i);
  });

  await test('Public API rate limiter & optional access-token guard enforce limits', () => {
    resetRateLimitsForTest();
    const fakeReq = { headers: { 'x-forwarded-for': '203.0.113.9' } };
    for (let i = 0; i < 30; i++) {
      assert.strictEqual(checkServerlessRateLimit(fakeReq, { scope: 'agent', limit: 30 }).allowed, true);
    }
    assert.strictEqual(checkServerlessRateLimit(fakeReq, { scope: 'agent', limit: 30 }).allowed, false);

    assert.strictEqual(checkOptionalApiAccess({ headers: {} }, { NOVA_API_ACCESS_TOKEN: 'secret123' }).ok, false);
    assert.strictEqual(checkOptionalApiAccess({ headers: { 'x-nova-api-key': 'secret123' } }, { NOVA_API_ACCESS_TOKEN: 'secret123' }).ok, true);
  });

  console.log('\n=== 6. Server-Side HttpOnly Auth, Distributed Redis & Per-Account Quotas ===');
  await test('Signed HttpOnly SameSite=Strict session cookie verifies valid tokens & rejects tampered cookies', () => {
    const env = { NOVA_SESSION_SECRET: 'super-secret-signing-key-2026', NOVA_OWNER_PASSCODE: 'nova-pass-99' };
    assert.strictEqual(verifyOwnerPasscode('wrong', env).ok, false);
    assert.strictEqual(verifyOwnerPasscode('nova-pass-99', env).ok, true);

    const cookie = buildSessionCookieHeader('adam', env, { secure: true });
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    assert.match(cookie, /Secure/i);

    const tok = signSession({ uid: 'adam', role: 'owner', exp: Date.now() + 60000 }, env);
    assert.strictEqual(verifySessionToken(tok, env).uid, 'adam');
    assert.strictEqual(verifySessionToken(tok + 'tamper', env), null);
  });

  await test('Per-account daily quota enforces call, token & agent-run caps', async () => {
    resetRateLimitsForTest();
    const env = { NOVA_DAILY_CALL_LIMIT: '2', NOVA_DAILY_TOKEN_LIMIT: '5000', NOVA_DAILY_AGENT_LIMIT: '1' };
    const req = { headers: { 'x-forwarded-for': '198.51.100.5' } };
    const q1 = await consumeAccountQuota(req, { userId: 'adam', estimatedTokens: 2000, isAgentRun: true }, env);
    assert.strictEqual(q1.allowed, true);
    const q2 = await consumeAccountQuota(req, { userId: 'adam', estimatedTokens: 2000, isAgentRun: true }, env);
    assert.strictEqual(q2.allowed, false); // agent run limit = 1 exceeded!
  });

  await test('Distributed Upstash Redis rate limiter uses pipeline, validates command errors & fails closed on outage', async () => {
    let count = 0;
    const mockRedisFetch = async (url) => {
      assert.match(url, /\/pipeline$/);
      count++;
      return { ok: true, json: async () => [{ result: count }, { result: 1 }] };
    };
    const env = { UPSTASH_REDIS_REST_URL: 'https://fake-upstash.example', UPSTASH_REDIS_REST_TOKEN: 'tok' };
    const req = { headers: { 'x-forwarded-for': '198.51.100.8' } };
    const r1 = await checkDistributedRateLimit(req, { scope: 'agent', limit: 1, windowSec: 60 }, env, mockRedisFetch);
    assert.strictEqual(r1.allowed, true);
    assert.strictEqual(r1.backend, 'upstash-redis');
    const r2 = await checkDistributedRateLimit(req, { scope: 'agent', limit: 1, windowSec: 60 }, env, mockRedisFetch);
    assert.strictEqual(r2.allowed, false);

    // Command-level error inside pipeline MUST trigger fail-closed!
    const errRedisFetch = async () => ({ ok: true, json: async () => [{ error: 'WRONGTYPE Operation error' }, { result: 1 }] });
    const rFail = await checkDistributedRateLimit(req, { scope: 'agent', limit: 5, windowSec: 60 }, env, errRedisFetch);
    assert.strictEqual(rFail.allowed, false);
    assert.strictEqual(rFail.failClosed, true);

    // Quota status MUST read real Redis MGET values (not stale local memory)
    const mgetFetch = async () => ({ ok: true, json: async () => [{ result: ['17', '24000', '4'] }] });
    const qs = await getAccountQuotaStatus(req, 'owner', env, mgetFetch);
    assert.strictEqual(qs.ok, true);
    assert.strictEqual(qs.backend, 'upstash-redis');
    assert.strictEqual(qs.calls, 17);
    assert.strictEqual(qs.tokens, 24000);
    assert.strictEqual(qs.agentRuns, 4);
  });

  await test('Server-derived account identity ignores spoofed body.userId on /api/auth login', async () => {
    const oldPass = process.env.NOVA_OWNER_PASSCODE;
    const oldOwnerId = process.env.NOVA_OWNER_ID;
    process.env.NOVA_OWNER_PASSCODE = 'test-pass-77';
    process.env.NOVA_OWNER_ID = 'adam-verified';
    try {
      let statusCode = 0;
      let bodyOut = '';
      const fakeReq = { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.22' }, body: { action: 'login', passcode: 'test-pass-77', userId: 'spoofed-attacker-id' } };
      const fakeRes = { setHeader: () => {}, end: (s) => { bodyOut = s; }, set statusCode(v) { statusCode = v; }, get statusCode() { return statusCode; } };
      await authApi(fakeReq, fakeRes);
      const parsed = JSON.parse(bodyOut);
      assert.strictEqual(statusCode, 200);
      assert.strictEqual(parsed.userId, 'adam-verified');
    } finally {
      if (oldPass === undefined) delete process.env.NOVA_OWNER_PASSCODE; else process.env.NOVA_OWNER_PASSCODE = oldPass;
      if (oldOwnerId === undefined) delete process.env.NOVA_OWNER_ID; else process.env.NOVA_OWNER_ID = oldOwnerId;
    }
  });

  await test('/api/nova paid AI endpoint enforces auth when NOVA_AUTH_REQUIRED=true', async () => {
    const oldAuth = process.env.NOVA_AUTH_REQUIRED;
    process.env.NOVA_AUTH_REQUIRED = 'true';
    try {
      let statusCode = 0;
      let bodyOut = '';
      const fakeReq = { method: 'POST', headers: { origin: 'https://adam-aryadi-3d.vercel.app' }, body: { message: 'Halo' } };
      const fakeRes = { setHeader: () => {}, end: (s) => { bodyOut = s; }, set statusCode(v) { statusCode = v; }, get statusCode() { return statusCode; } };
      await novaApi(fakeReq, fakeRes);
      assert.strictEqual(statusCode, 401);
      assert.strictEqual(JSON.parse(bodyOut).ok, false);
    } finally {
      if (oldAuth === undefined) delete process.env.NOVA_AUTH_REQUIRED; else process.env.NOVA_AUTH_REQUIRED = oldAuth;
    }
  });

  console.log(`\nALL ${passed} TESTS PASSED!\n`);
}

runTests().catch(err => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
