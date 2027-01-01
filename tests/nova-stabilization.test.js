'use strict';

/**
 * NOVA AI — Local-First Stabilization Sprint Automated & Native Verification Suite
 * Covers:
 * 1. Natural Indonesian intent routing (no pilot: prefix required)
 * 2. Memory recall vs memory save disambiguation ("Ingat pekerjaan gua tadi.")
 * 3. Emergency Stop natural command & queue stop
 * 4. Vision Grounding & Vision Analyze API contracts
 * 5. Persistent Native Worker (NovaNativeWorker.exe) real latency p95 < 100ms
 */

const assert = require('assert');
const os = require('os');
const chatIntent = require('../web/chat-intent');
const agentApi = require('../web/api/agent');
const { NativeWorkerClient } = require('../desktop-companion/native/worker-client');

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function run() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  }

  console.log('NOVA AI Stabilization Sprint Test Suite');

  await test('Natural Emergency Stop ("Berhenti sekarang.") triggers emergency.stop without approval', async () => {
    for (const phrase of ['Berhenti sekarang.', 'Stop sekarang!', 'Hentikan semua', 'Batalkan semua aksi']) {
      const intent = chatIntent.detectChatAgentIntent(phrase, { companionConnected: true });
      assert.strictEqual(intent.shouldUseAgent, true, phrase);
      assert.strictEqual(intent.isEmergencyStop, true, phrase);
      assert.strictEqual(intent.steps[0].tool, 'emergency.stop', phrase);
      assert.strictEqual(intent.steps[0].requiresApproval, false, phrase);
    }
  });

  await test('Natural Vision Screen Analysis ("Baca layar gua.") routes to vision.analyze', async () => {
    for (const phrase of ['Baca layar gua.', 'Lihat layar saya sekarang', 'Apa yang ada di layar sekarang?']) {
      const intent = chatIntent.detectChatAgentIntent(phrase, { companionConnected: true });
      assert.strictEqual(intent.shouldUseAgent, true, phrase);
      assert.strictEqual(intent.steps[0].tool, 'vision.analyze', phrase);
    }
  });

  await test('Natural Excel Data & Formula ("Buka Excel, isi data dan rumus.") routes to approval-gated excel.write', async () => {
    const intent = chatIntent.detectChatAgentIntent('Buka Excel, isi data dan rumus.', { companionConnected: true });
    assert.strictEqual(intent.shouldUseAgent, true);
    assert.strictEqual(intent.steps[0].tool, 'excel.write');
    assert.strictEqual(intent.steps[0].requiresApproval, true);
    assert.ok(Array.isArray(intent.steps[0].args.cells) && intent.steps[0].args.cells.some(c => String(c.formula || '').startsWith('=SUM')));
  });

  await test('Natural Multi-Step Notepad without pilot: prefix ("Buka Notepad dan tulis catatan.") routes to pilot.autonomous', async () => {
    const intent = chatIntent.detectChatAgentIntent('Buka Notepad dan tulis catatan rapat.', { companionConnected: true });
    assert.strictEqual(intent.shouldUseAgent, true);
    assert.strictEqual(intent.steps[0].tool, 'pilot.autonomous');
  });

  await test('Memory Recall ("Ingat pekerjaan gua tadi.") routes to memory.search (NOT memory.save!)', async () => {
    const recall = chatIntent.detectChatAgentIntent('Ingat pekerjaan gua tadi.', { companionConnected: true });
    assert.strictEqual(recall.shouldUseAgent, true);
    assert.strictEqual(recall.steps[0].tool, 'memory.search');

    const save = chatIntent.detectChatAgentIntent('Ingat bahwa proyek Zandila deadline Jumat sore.', { companionConnected: true });
    assert.strictEqual(save.shouldUseAgent, true);
    assert.strictEqual(save.steps[0].tool, 'memory.save');
  });

  await test('Anti-hallucination clarification triggers for vague work report & tomorrow schedule', async () => {
    const rep = chatIntent.detectChatAgentIntent('Buat laporan pekerjaan desain hari ini.', { companionConnected: true });
    assert.strictEqual(rep.needsClarification, true);
    assert.ok(rep.clarifyingQuestion.includes('WIB'));

    const sch = chatIntent.detectChatAgentIntent('Buat jadwal pekerjaan besok.', { companionConnected: true });
    assert.strictEqual(sch.needsClarification, true);
    assert.strictEqual(sch.steps.length, 0);
  });

  await test('/api/agent classifyIntent, visionGround, and visionAnalyze validate structured outputs', async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"found":true,"xNorm":500,"yNorm":250,"label":"Save Icon","confidence":0.94,"screenSummary":"Editor aktif","category":"screen_analyze"}' }] } }]
      })
    });
    const env = { GEMINI_API_KEY: 'test-key-only' };

    const cls = await agentApi.handleAgentRequest({ action: 'classifyIntent', text: 'tolong cek ada apa di monitor', companionConnected: true }, env, mockFetch);
    assert.strictEqual(cls.ok, true);
    assert.strictEqual(cls.data.category, 'screen_analyze');

    const vg = await agentApi.handleAgentRequest({ action: 'visionGround', imageBase64: 'AAAA', targetDescription: 'Save Icon' }, env, mockFetch);
    assert.strictEqual(vg.ok, true);
    assert.strictEqual(vg.data.found, true);
    assert.strictEqual(vg.data.xNorm, 500);
    assert.strictEqual(vg.data.yNorm, 250);

    const va = await agentApi.handleAgentRequest({ action: 'visionAnalyze', imageBase64: 'AAAA', question: 'Baca layar' }, env, mockFetch);
    assert.strictEqual(va.ok, true);
    assert.ok(va.data.analysis.length > 5);
  });

  if (os.platform() === 'win32') {
    await test('Persistent Native Worker achieves p95 < 100ms on native cursor_pos, press_keys, and mouse_move', async () => {
      const worker = new NativeWorkerClient();
      try {
        await worker.ensureStarted();
        // Warm up 1 ping
        await worker.call('ping', {});
        const curTimes = [];
        const keyTimes = [];
        const moveTimes = [];
        const startPos = (await worker.call('cursor_pos', {})).data;
        for (let i = 0; i < 8; i++) {
          curTimes.push((await worker.call('cursor_pos', {})).ms);
          keyTimes.push((await worker.call('press_keys', { keys: 'shift' })).ms);
          moveTimes.push((await worker.call('mouse_move', { x: Math.max(10, startPos.x), y: Math.max(10, startPos.y), steps: 1 })).ms);
        }
        const curP95 = percentile(curTimes, 95);
        const keyP95 = percentile(keyTimes, 95);
        const moveP95 = percentile(moveTimes, 95);
        console.log(`        [Native p95] cursor_pos=${curP95}ms, press_keys=${keyP95}ms, mouse_move=${moveP95}ms`);
        assert.ok(curP95 < 100, `cursor_pos p95 ${curP95}ms >= 100ms`);
        assert.ok(keyP95 < 100, `press_keys p95 ${keyP95}ms >= 100ms`);
        assert.ok(moveP95 < 100, `mouse_move p95 ${moveP95}ms >= 100ms`);
      } finally {
        worker.stop();
      }
    });
  }

  console.log(`\nALL ${passed} STABILIZATION SPRINT TESTS PASSED.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
