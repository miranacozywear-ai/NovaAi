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

    await test('NOVA Network Optimizer blocks unapproved run, uses repeated median measurements, and assesses DNS honestly', async () => {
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
      assert.match(prev.data.preview, /tidak otomatis menaikkan bandwidth/i);

      const { runNetworkDiagnostics, runNetworkOptimize } = require('../desktop-companion/network');
      // Deterministic fast repeated test with injected runners (proves median outlier resistance & honest DNS verdict)
      let dlCall = 0;
      const dlSpeeds = [10, 50, 52, 51, 53, 52]; // first trial outlier should be ignored by median!
      const mockFetch = async (url) => {
        if (String(url).includes('__down')) {
          const mbps = dlSpeeds[dlCall++ % dlSpeeds.length];
          const bytes = Math.round((mbps * 1e6 * 0.1) / 8);
          await new Promise(r => setTimeout(r, 95));
          return { ok: true, arrayBuffer: async () => Buffer.alloc(bytes) };
        }
        await new Promise(r => setTimeout(r, 80));
        return { ok: true };
      };
      const mockPingRunner = async (file) => {
        if (file === 'ping') {
          return { ok: true, stdout: '64 bytes: time=22.0 ms\n64 bytes: time=24.0 ms\n64 bytes: time=26.0 ms\n64 bytes: time=25.0 ms\n0% packet loss' };
        }
        return { ok: true, stdout: '' };
      };
      const healthyDns = async () => ({ address: '1.1.1.1' });

      // Healthy DNS should NOT recommend flush_dns even if ping runs
      const diag = await runNetworkDiagnostics({
        pingRounds: 2, pingsPerRound: 4, dnsRounds: 2, speedRounds: 3,
        fetchImpl: mockFetch, dnsLookupFn: healthyDns, cmdRunner: mockPingRunner
      });
      assert.strictEqual(diag.data.dnsFlushDoesNotIncreaseBandwidth, true);
      assert.strictEqual(diag.data.recommendations.some(r => r.id === 'flush_dns'), false);
      assert.strictEqual(diag.data.internetSpeed.downloadTrials.length, 3);
      assert.strictEqual(diag.data.internetPing.sampleCount, 8);

      const opt = await runNetworkOptimize({ action: 'flush_dns' }, {
        pingRounds: 2, pingsPerRound: 4, dnsRounds: 2, speedRounds: 3, settleMs: 10,
        fetchImpl: mockFetch, dnsLookupFn: healthyDns, cmdRunner: mockPingRunner
      });
      assert.strictEqual(opt.ok, true);
      const cmp = opt.data.comparison;
      assert.strictEqual(cmp.assessment.flushDnsBoostsBandwidth, false);
      assert.strictEqual(cmp.before.downloadTrials.length, 3);
      assert.strictEqual(cmp.after.downloadTrials.length, 3);
      assert.match(opt.output, /Sebelum:[\s\S]*Sesudah:[\s\S]*Penilaian Jujur/i);
    });

    await test('NOVA Pilot enforces simultaneous PID + targetWindowTitle, execution-time TOCTOU re-check, and exact full preview', async () => {
      const { executePilotAction, normalizePilotAction } = require('../desktop-companion/pilot');

      // Missing either PID or targetWindowTitle MUST be rejected!
      await assert.rejects(() => verifyForegroundTarget({}), /expectedPid.*targetWindowTitle wajib/i);
      await assert.rejects(() => verifyForegroundTarget({ targetWindowTitle: 'Notepad' }), /expectedPid.*targetWindowTitle wajib/i);
      await assert.rejects(() => verifyForegroundTarget({ expectedPid: 1234 }), /expectedPid.*targetWindowTitle wajib/i);
      await assert.rejects(() => verifyForegroundTarget({ targetWindowTitle: 'Notepad', expectedPid: -5 }), /expectedPid.*targetWindowTitle wajib/i);

      // Simultaneous validation passes ONLY when BOTH match
      const okFg = await verifyForegroundTarget(
        { targetWindowTitle: 'Notepad', expectedPid: 4321 },
        { getForegroundFn: async () => ({ pid: 4321, title: 'Catatan.txt - Notepad', processName: 'notepad' }) }
      );
      assert.strictEqual(okFg.pid, 4321);

      // Mismatched PID with matching title MUST fail!
      await assert.rejects(
        () => verifyForegroundTarget(
          { targetWindowTitle: 'Notepad', expectedPid: 4321 },
          { getForegroundFn: async () => ({ pid: 9999, title: 'Catatan.txt - Notepad', processName: 'notepad' }) }
        ),
        /Verifikasi PID gagal/i
      );

      // Full 200-char preview MUST match exact normalized text (including stripped SendKeys modifiers)
      const longText = 'Laporan harian NOVA AI 2026: ' + 'A'.repeat(160) + ' ^%+{ENTER}';
      const norm = normalizePilotAction({ kind: 'type_text', targetWindowTitle: 'Notepad', expectedPid: 4321, text: longText });
      const fullPrev = buildPreview('pilot.action', { kind: 'type_text', targetWindowTitle: 'Notepad', expectedPid: 4321, text: longText }, security);
      assert.ok(fullPrev.includes(norm.actualText), 'Preview must include full actual normalized text without truncation');
      assert.ok(!fullPrev.includes('^%+'), 'Preview must reflect sanitized actual text');
      assert.match(fullPrev, /expectedPid=4321/);
      assert.match(fullPrev, /targetWindow="Notepad"/);

      // Execution-time TOCTOU re-verification: foreground changes between pre-check and execution -> MUST ABORT!
      const pilotSec = { config: { pilotEnabled: true }, registerChildProcess: () => () => {} };
      let fgCalls = 0;
      await assert.rejects(
        () => executePilotAction(
          { kind: 'type_text', targetWindowTitle: 'Notepad', expectedPid: 4321, text: 'Aman' },
          pilotSec,
          {
            getForegroundFn: async () => {
              fgCalls++;
              return fgCalls === 1
                ? { pid: 4321, title: 'Catatan - Notepad', processName: 'notepad' }
                : { pid: 8888, title: 'Windows PowerShell', processName: 'powershell' };
            },
            execPsFn: async (script) => {
              assert.match(script, /TOCTOU_ABORT/, 'PowerShell script must contain atomic execution-time foreground check');
              return JSON.stringify({ pid: 4321, title: 'Catatan - Notepad', verifiedAtExecution: true });
            }
          }
        ),
        /Verifikasi PID gagal/i
      );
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

  await test('VERCEL_ENV=production fails closed (503) when Upstash Redis or Auth secrets are unconfigured', async () => {
    const prodEnvNoRedis = { VERCEL_ENV: 'production' };
    const req = { headers: { 'x-forwarded-for': '198.51.100.77' } };

    const rl = await checkDistributedRateLimit(req, { scope: 'agent', limit: 10 }, prodEnvNoRedis);
    assert.strictEqual(rl.allowed, false);
    assert.strictEqual(rl.failClosed, true);
    assert.strictEqual(rl.backend, 'unconfigured');

    const qt = await consumeAccountQuota(req, { userId: 'owner', estimatedTokens: 1000 }, prodEnvNoRedis);
    assert.strictEqual(qt.allowed, false);
    assert.strictEqual(qt.failClosed, true);

    const qs = await getAccountQuotaStatus(req, 'owner', prodEnvNoRedis);
    assert.strictEqual(qs.ok, false);
    assert.strictEqual(qs.failClosed, true);

    const acc = checkOptionalApiAccess(req, prodEnvNoRedis);
    assert.strictEqual(acc.ok, false);
    assert.strictEqual(acc.failClosed, true);
    assert.strictEqual(acc.statusCode, 503);

    // Production login without NOVA_SESSION_SECRET must also fail closed!
    const loginCheck = verifyOwnerPasscode('my-pass-123', { VERCEL_ENV: 'production', NOVA_OWNER_PASSCODE: 'my-pass-123' });
    assert.strictEqual(loginCheck.ok, false);
    assert.strictEqual(loginCheck.configured, false);
    assert.match(loginCheck.error, /NOVA_SESSION_SECRET/i);
  });

  console.log('\n=== 7. Strict CSP, Launcher & Daily Workflow Tests ===');
  await test('Hardened CSP has zero inline <script> in index.html and no script-src unsafe-inline in vercel.json/_headers', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/gi)];
    assert.strictEqual(inlineScripts.length, 0, 'web/index.html must contain zero inline <script> tags');
    assert.strictEqual(/\son[a-z]+\s*=/i.test(html), false, 'web/index.html must contain zero inline HTML event attributes');

    const vercelCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'web', 'vercel.json'), 'utf8'));
    const headers = vercelCfg.headers[0].headers;
    const csp = headers.find(h => h.key === 'Content-Security-Policy').value;
    const perm = headers.find(h => h.key === 'Permissions-Policy').value;
    const scriptSrc = csp.match(/script-src[^;]+/i)[0];
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), 'script-src must NOT contain unsafe-inline');
    assert.ok(!scriptSrc.includes("'unsafe-eval'"), 'script-src must NOT contain unsafe-eval');
    assert.match(csp, /worker-src 'self' blob:/i);
    assert.match(perm, /microphone=\(self\)/);
    assert.match(perm, /camera=\(self\)/);

    const cfHeaders = fs.readFileSync(path.join(__dirname, '..', 'web', '_headers'), 'utf8');
    assert.ok(cfHeaders.includes(csp), 'web/_headers CSP must match web/vercel.json');
  });

  await test('Hardware-aware Ollama setup module (including storage) & daily workflow deterministic planner work cleanly', async () => {
    const { detectHardwareProfile } = require('../desktop-companion/ollama-setup');
    const hw = detectHardwareProfile();
    assert.ok(hw.totalMemGB > 0 && hw.cpuCores >= 1);
    assert.ok(typeof hw.freeStorageGB === 'number' && hw.freeStorageGB >= 0);
    assert.ok(typeof hw.totalStorageGB === 'number' && hw.totalStorageGB > 0);
    assert.ok(typeof hw.recommendedModel === 'string' && hw.recommendedModel.length > 0);

    const reportPlan = await createAgentPlan({ goal: 'Cek performa PC lalu buat laporan pekerjaan harian dan jadwalkan cek tiap 30 menit', companionConnected: true }, {});
    const tools = reportPlan.steps.map(s => s.tool);
    assert.ok(tools.includes('system.diagnostics'));
    assert.ok(tools.includes('files.write'));
    assert.ok(tools.includes('scheduler.add'));
    assert.strictEqual(reportPlan.hasSensitiveSteps, true);
  });

  await test('NOVA Pilot mouse_click enforces DPI, VirtualScreen, WindowFromPoint, GetWindowRect & blocks invalid coords', async () => {
    const { buildAtomicVerifiedMouseClickScript, normalizePilotAction, formatPilotPreview } = require('../desktop-companion/pilot');
    assert.throws(() => normalizePilotAction({ kind: 'mouse_click', x: -5, y: 100, targetWindowTitle: 'Notepad', expectedPid: 4321 }), /batas layar/i);
    assert.throws(() => normalizePilotAction({ kind: 'mouse_click', x: 100, y: 100, button: 'middle', targetWindowTitle: 'Notepad', expectedPid: 4321 }), /left.*right/i);
    assert.throws(() => normalizePilotAction({ kind: 'mouse_click', x: 100, y: 100, targetWindowTitle: 'Notepad' }), /expectedPid/i);

    const prev = formatPilotPreview({ kind: 'mouse_click', x: 320, y: 240, button: 'left', targetWindowTitle: 'Notepad', expectedPid: 4321 });
    assert.match(prev, /mouse_click.*\(320, 240\).*Notepad.*4321/);

    const ps = buildAtomicVerifiedMouseClickScript({ expectedPid: 4321, targetWindowTitle: 'Notepad', x: 320, y: 240, button: 'left' });
    assert.match(ps, /SetProcessDpiAwarenessContext/);
    assert.match(ps, /VirtualScreen/);
    assert.match(ps, /GetWindowRect/);
    assert.match(ps, /WindowFromPoint/);
    assert.match(ps, /GetAncestor/);
    assert.match(ps, /BLOCKED_PROCESS_ABORT/);
    assert.match(ps, /CURSOR_MOVE_ABORT/);
    assert.match(ps, /CURSOR_POS_ABORT/);
    assert.match(ps, /GetCursorPos/);
    assert.match(ps, /FOCUS_CHANGE_ABORT/);
  });

  await test('NOVA Pilot fails closed when execution proof is empty, malformed, unverified, or has mismatched PID/pointPid', async () => {
    const { executePilotAction } = require('../desktop-companion/pilot');
    const pilotSec = { config: { pilotEnabled: true }, registerChildProcess: () => () => {} };
    const goodFg = async () => ({ pid: 4321, title: 'Catatan - Notepad', processName: 'notepad' });

    // 1. Empty output -> MUST FAIL CLOSED
    await assert.rejects(
      () => executePilotAction({ kind: 'type_text', targetWindowTitle: 'Notepad', expectedPid: 4321, text: 'Halo' }, pilotSec, { getForegroundFn: goodFg, execPsFn: async () => '' }),
      /FAIL_CLOSED/
    );
    // 2. verifiedAtExecution: false -> MUST FAIL CLOSED
    await assert.rejects(
      () => executePilotAction({ kind: 'press_key', targetWindowTitle: 'Notepad', expectedPid: 4321, key: 'ENTER' }, pilotSec, { getForegroundFn: goodFg, execPsFn: async () => JSON.stringify({ pid: 4321, verifiedAtExecution: false }) }),
      /FAIL_CLOSED/
    );
    // 3. mouse_click with mismatched pointPid -> MUST FAIL CLOSED
    await assert.rejects(
      () => executePilotAction({ kind: 'mouse_click', x: 320, y: 240, button: 'left', targetWindowTitle: 'Notepad', expectedPid: 4321 }, pilotSec, {
        getForegroundFn: goodFg,
        execPsFn: async () => JSON.stringify({ pid: 4321, pointPid: 9999, title: 'Catatan - Notepad', verifiedAtExecution: true })
      }),
      /FAIL_CLOSED.*pointPid/
    );
    // 4. mouse_click with missing cursorMoved / drifted actualX -> MUST FAIL CLOSED
    await assert.rejects(
      () => executePilotAction({ kind: 'mouse_click', x: 320, y: 240, button: 'left', targetWindowTitle: 'Notepad', expectedPid: 4321 }, pilotSec, {
        getForegroundFn: goodFg,
        execPsFn: async () => JSON.stringify({ pid: 4321, pointPid: 4321, title: 'Catatan - Notepad', cursorMoved: true, actualX: 500, actualY: 240, dpiAware: true, verifiedAtExecution: true })
      }),
      /FAIL_CLOSED.*posisi kursor/
    );
    // 5. mouse_click with complete valid proof -> PASS
    const okClick = await executePilotAction({ kind: 'mouse_click', x: 320, y: 240, button: 'left', targetWindowTitle: 'Notepad', expectedPid: 4321 }, pilotSec, {
      getForegroundFn: goodFg,
      execPsFn: async () => JSON.stringify({ pid: 4321, pointPid: 4321, title: 'Catatan - Notepad', cursorMoved: true, actualX: 320, actualY: 240, dpiAware: true, verifiedAtExecution: true })
    });
    assert.strictEqual(okClick.ok, true);
    assert.strictEqual(okClick.data.verifiedAtExecution, true);
    assert.strictEqual(okClick.data.pointPid, 4321);
  });

  await test('NOVA Pilot blocks dangerous system/shell target processes even if PID and title match', async () => {
    const { verifyForegroundTarget } = require('../desktop-companion/pilot');
    for (const proc of ['powershell', 'cmd', 'regedit', 'taskmgr']) {
      await assert.rejects(
        () => verifyForegroundTarget(
          { targetWindowTitle: 'Admin', expectedPid: 5555 },
          { getForegroundFn: async () => ({ pid: 5555, title: 'Admin Console', processName: proc }), requireBoth: true }
        ),
        /proses sistem\/shell yang diblokir/i
      );
    }
  });

  console.log('\n=== 8. Main Chat & Voice Agent Integration Regression Tests ===');

  await test('Main chat intent detector routes device/network/file/app/pilot/offline prompts accurately with approval flags', async () => {
    const { detectChatAgentIntent } = require('../web/chat-intent');

    const cpu = detectChatAgentIntent('cek CPU dan RAM laptop gua sekarang');
    assert.strictEqual(cpu.shouldUseAgent, true);
    assert.strictEqual(cpu.requiresCompanion, true);
    assert.strictEqual(cpu.steps[0].tool, 'system.diagnostics');
    assert.strictEqual(cpu.steps[0].requiresApproval, false);

    const accessAsk = detectChatAgentIntent('apakah kamu bisa akses perangkat laptop gua?');
    assert.strictEqual(accessAsk.shouldUseAgent, true);
    assert.strictEqual(accessAsk.steps[0].tool, 'system.diagnostics');

    const wifi = detectChatAgentIntent('cek jaringan wifi dan ping internet');
    assert.strictEqual(wifi.shouldUseAgent, true);
    assert.strictEqual(wifi.steps[0].tool, 'network.diagnostics');
    assert.strictEqual(wifi.steps[0].requiresApproval, false);

    const flush = detectChatAgentIntent('tolong flush dns sekarang');
    assert.strictEqual(flush.shouldUseAgent, true);
    assert.strictEqual(flush.steps[0].tool, 'network.optimize');
    assert.strictEqual(flush.steps[0].requiresApproval, true);

    const files = detectChatAgentIntent('lihat daftar file di workspace');
    assert.strictEqual(files.shouldUseAgent, true);
    assert.strictEqual(files.steps[0].tool, 'files.list');
    assert.strictEqual(files.steps[0].requiresApproval, false);

    const writeFile = detectChatAgentIntent('buat file catatan-harian.md');
    assert.strictEqual(writeFile.shouldUseAgent, true);
    assert.strictEqual(writeFile.steps[0].tool, 'reasoning.synthesize');
    assert.strictEqual(writeFile.steps[1].tool, 'files.write');
    assert.strictEqual(writeFile.steps[1].contentFromPriorStep, true);
    assert.strictEqual(writeFile.steps[1].requiresApproval, true);

    const openApp = detectChatAgentIntent('buka notepad dong');
    assert.strictEqual(openApp.shouldUseAgent, true);
    assert.strictEqual(openApp.steps[0].tool, 'apps.open');
    assert.strictEqual(openApp.steps[0].requiresApproval, true);

    const chitchat = detectChatAgentIntent('halo apa kabar hari ini?');
    assert.strictEqual(chitchat.shouldUseAgent, false);

    const offline = detectChatAgentIntent('jelaskan teori relativitas', { routingPolicy: 'offline-local', isOnline: false });
    assert.strictEqual(offline.shouldUseAgent, true);
    assert.strictEqual(offline.steps[0].tool, 'ollama.chat');
  });

  await test('Main chat evidence formatter renders real CPU/RAM output & honest failure without generic fallback', async () => {
    const { formatExecutionSummary } = require('../web/chat-intent');
    const { runDiagnostics } = require('../desktop-companion/tools');

    const realDiag = await runDiagnostics({ config: { ollamaUrl: 'http://127.0.0.1:11434', allowedDirs: [os.tmpdir()] } });
    const okText = formatExecutionSummary('cek CPU dan RAM', [{
      stepId: 's1',
      title: 'Diagnosis Perangkat',
      tool: 'system.diagnostics',
      ok: true,
      output: realDiag.summary,
      data: realDiag.data
    }]);
    assert.ok(okText.includes(realDiag.data.cpuModel), 'Formatted chat response must contain real CPU model');
    assert.ok(okText.includes(String(realDiag.data.totalMemMB)), 'Formatted chat response must contain real total RAM');
    assert.ok(!/tidak bisa mengakses perangkat/i.test(okText), 'Must never claim inability to access device');

    const failText = formatExecutionSummary('cek file', [{
      stepId: 's2',
      title: 'Baca File',
      tool: 'files.read',
      ok: false,
      error: 'Path di luar direktori allowlist.'
    }]);
    assert.ok(failText.includes('gagal dieksekusi') && failText.includes('Path di luar direktori allowlist'));
  });

  await test('Main chat (app.js), Agent UI bridge (agent-ui.js), and index.html are wired with zero inline scripts', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
    const agentUiJs = fs.readFileSync(path.join(__dirname, '..', 'web', 'agent-ui.js'), 'utf8');

    const idxIntent = html.indexOf('./chat-intent.js');
    const idxAgentUi = html.indexOf('./agent-ui.js');
    assert.ok(idxIntent > -1 && idxAgentUi > -1 && idxIntent < idxAgentUi, 'chat-intent.js must load before agent-ui.js');
    assert.strictEqual(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'Zero inline scripts must remain enforced');

    assert.ok(appJs.includes('window.NOVA_AGENT_BRIDGE'), 'app.js must wire main chat to NOVA_AGENT_BRIDGE');
    assert.ok(appJs.includes('runMainChatAgentFlow'), 'app.js must run agent flow before generic sendSource353');
    assert.ok(appJs.includes("name:'jalankan_agen_nova'"), 'Gemini Live voice must declare jalankan_agen_nova tool');
    assert.ok(agentUiJs.includes('window.NOVA_AGENT_BRIDGE = buildAgentBridge()'), 'agent-ui.js must expose NOVA_AGENT_BRIDGE');
    assert.strictEqual(/NOVA_AGENT_BRIDGE[\s\S]*_companionTokenMemory\s*[:,}]/.test(agentUiJs), false, 'Bridge must never expose raw pairing token');
  });

  console.log(`\nALL ${passed} TESTS PASSED!\n`);
}

runTests().catch(err => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
