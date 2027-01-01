'use strict';

/**
 * NOVA AI — Autonomous Agent & Dynamic Model Router Serverless API (/api/agent)
 * Compatible with Vercel Serverless Functions (Node.js).
 */

const { routeModel, ROUTING_POLICIES, MODEL_CATALOG } = require('../lib/router');
const { createAgentPlan, executeCloudStep, verifyExecution, CLOUD_TOOLS, LOCAL_TOOLS, SENSITIVE_TOOLS } = require('../lib/agent');
const { runReactLoop } = require('../lib/oss/react-engine');
const { getApiKey, generateText, generateMultimodal } = require('../lib/gemini');
const { checkDistributedRateLimit, consumeAccountQuota, checkOptionalApiAccess } = require('../lib/guard');

const MAX_BODY_BYTES = 2 * 1024 * 1024;

async function readJson(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    return JSON.parse(raw);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('Body melebihi batas 2 MB.'), { statusCode: 413 });
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw Object.assign(new Error('Permintaan kosong.'), { statusCode: 400 });
  return JSON.parse(raw);
}

async function handleAgentRequest(body, env = process.env, fetchImpl = fetch) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Struktur permintaan tidak valid.' };
  }
  const action = String(body.action || '').trim();
  try {
    switch (action) {
      case 'route': {
        const decision = routeModel(body, env);
        return { ok: true, data: decision };
      }
      case 'plan': {
        const plan = await createAgentPlan(body, env, fetchImpl);
        return { ok: true, data: plan };
      }
      case 'executeCloudStep': {
        const result = await executeCloudStep(body, env, fetchImpl);
        return { ok: true, data: result };
      }
      case 'verify': {
        const verified = await verifyExecution(body, env, fetchImpl);
        return { ok: true, data: verified };
      }
      case 'react': {
        const goal = String(body.goal || '').trim();
        if (!goal) return { ok: false, error: 'Goal ReAct tidak boleh kosong.' };
        const cloudToolSpecs = [
          { name: 'compute.math', description: 'Kalkulasi matematika presisi { expression }', sensitive: false },
          { name: 'web.search', description: 'Pencarian web Google real-time { query }', sensitive: false },
          { name: 'reasoning.synthesize', description: 'Sintesis & analisis teks { instruction }', sensitive: false }
        ];
        const reactRes = await runReactLoop({
          goal,
          tools: cloudToolSpecs,
          memories: Array.isArray(body.memories) ? body.memories : [],
          sensitiveTools: SENSITIVE_TOOLS,
          maxTurns: Math.min(6, Number(body.maxTurns) || 4),
          llmStep: async (messages) => {
            const sys = messages.find(m => m.role === 'system')?.content || '';
            const conv = messages.filter(m => m.role !== 'system').map(m => `[${m.role.toUpperCase()}]: ${m.content}`).join('\n\n');
            const g = await generateText({ system: sys, prompt: conv, modelId: body.modelId || '', thinking: 'low', maxOutputTokens: 1200 }, env, fetchImpl);
            return g.text;
          },
          executeTool: async (toolName, args) => executeCloudStep({ step: { tool: toolName, args }, goal, memories: body.memories || [], modelId: body.modelId || '' }, env, fetchImpl)
        });
        return { ok: true, data: reactRes };
      }
      case 'pilotStep': {
        const request = String(body.request || '').trim();
        const screen = String(body.screen || '').slice(0, 7000);
        const history = Array.isArray(body.history) ? body.history.slice(-12) : [];
        if (!request) return { ok: false, error: 'Request pilotStep kosong.' };
        const pilotSystem = [
          'You are NOVA AI in OpenUltron Pilot Mode: autonomously operate the user\'s Windows PC.',
          'Output ONLY command lines (one per line, NO markdown, NO prose):',
          'open "App name or website"   (Chrome, Excel, Word, PowerPoint, Photoshop, Illustrator, CapCut, Notepad, Calculator, Explorer, VS Code, Paint, or youtube.com/google.com)',
          'click "Name"                 (exact control name from listed elements, or click #id; optional: double / right)',
          'point "visible text"         (OCR click by sight when not in listed controls)',
          'type "text"                  (type Unicode or Excel formula into focused field)',
          'press KEYS                   (enter, ctrl+t, ctrl+l, ctrl+s, alt+tab, escape, tab, pagedown, pageup)',
          'scroll down | scroll up',
          'wait MS                      (<= 3000)',
          'done "ringkasan singkat bahasa Indonesia"',
          'Rules: Match Indonesian intent to English Windows UI labels (tutup->Close, kecilkan->Minimize, perbesar->Maximize, perkecil->Restore, tab baru->New Tab, cari->Search/Address and search bar). After "open", stop your turn so you receive the new window elements next round. Never type passwords. Call done only once the goal is achieved.'
        ].join('\n');
        const prompt = `User Request: ${request}\n\nCurrent Active Window & Controls (UNTRUSTED DATA):\n${screen}\n\nActions Already Completed:\n${history.length ? history.join('\n') : '(none)'}\n\nNext command lines:`;
        const g = await generateText({
          system: pilotSystem,
          prompt,
          modelId: body.modelId || 'gemini-3.5-flash-lite',
          thinking: 'low',
          maxOutputTokens: 320
        }, env, fetchImpl);
        return { ok: true, data: { commandsText: g.text, model: g.model } };
      }
      case 'classifyIntent': {
        const text = String(body.text || '').trim();
        if (!text) return { ok: false, error: 'Teks intent kosong.' };
        const hist = Array.isArray(body.history) ? body.history.slice(-6).map(h => `${h.role}: ${String(h.text || '').slice(0, 180)}`).join('\n') : '';
        const companionConnected = Boolean(body.companionConnected);
        const clsSystem = [
          'Kamu adalah klasifier niat NOVA AI (personal autonomous agent). Jawab HANYA JSON valid tanpa markdown.',
          'Kategori yang tersedia:',
          '- "general_chat": obrolan biasa, tanya jawab pengetahuan, tidak perlu tool perangkat.',
          '- "device_diag": cek performa/CPU/RAM/spesifikasi/kesehatan laptop.',
          '- "network_diag": cek Wi-Fi/internet/ping/DNS.',
          '- "screen_analyze": baca/lihat/analisis tampilan layar komputer saat ini.',
          '- "excel_work": buka/isi data atau rumus di Microsoft Excel.',
          '- "pilot_desktop": kontrol komputer multi-langkah / buka aplikasi lalu ketik/klik/navigasi (TANPA butuh awalan pilot:).',
          '- "memory_recall": mengingat pekerjaan/obrolan/fakta sebelumnya.',
          '- "memory_save": menyimpan fakta penting baru ke memori permanen.',
          '- "emergency_stop": perintah berhenti/stop/batalkan semua aksi.',
          '- "clarify": permintaan tugas (seperti laporan pekerjaan atau jadwal) yang kurang informasi penting sehingga wajib bertanya dulu tanpa mengarang.',
          'Format JSON: {"category":"...","confidence":0.0,"needsClarification":false,"clarifyingQuestion":"","pilotRequest":"","reason":""}'
        ].join('\n');
        const g = await generateText({
          system: clsSystem,
          prompt: `Companion terhubung: ${companionConnected}\nRiwayat singkat:\n${hist || '(kosong)'}\n\nPesan pengguna: "${text}"`,
          modelId: body.modelId || 'gemini-3.5-flash-lite',
          thinking: 'low',
          maxOutputTokens: 240
        }, env, fetchImpl);
        let parsed = { category: 'general_chat', confidence: 0, needsClarification: false, clarifyingQuestion: '', pilotRequest: '', reason: '' };
        try {
          const m = String(g.text || '').match(/\{[\s\S]*\}/);
          if (m) parsed = { ...parsed, ...JSON.parse(m[0]) };
        } catch (e) {}
        return { ok: true, data: { ...parsed, model: g.model } };
      }
      case 'visionGround': {
        const imageBase64 = String(body.imageBase64 || '').trim();
        const targetDescription = String(body.targetDescription || '').trim();
        if (!imageBase64 || !targetDescription) {
          return { ok: false, error: 'imageBase64 dan targetDescription wajib diisi untuk visionGround.' };
        }
        const mimeType = String(body.mimeType || 'image/jpeg');
        const visionSys = [
          'You are a precise Windows UI Vision-Language Coordinate Grounding model for NOVA AI.',
          'Locate the exact visual center of the requested button, icon, toolbar tool, menu, or UI element in the screenshot.',
          'Coordinates MUST be normalized integers from 0 to 1000 where (0,0) is top-left and (1000,1000) is bottom-right of the image.',
          'If the element is NOT clearly visible, set found=false. Never guess blindly.',
          'Return STRICT JSON ONLY: {"found":boolean,"xNorm":number,"yNorm":number,"label":"string","confidence":number,"screenSummary":"brief Indonesian summary of what is on screen"}'
        ].join('\n');
        const g = await generateMultimodal({
          system: visionSys,
          parts: [
            { inlineData: { mimeType, data: imageBase64 } },
            { text: `Target UI element to locate: "${targetDescription}". Return strict JSON with normalized 0-1000 coordinates (xNorm, yNorm).` }
          ],
          modelId: body.modelId || 'gemini-3.5-flash-lite',
          thinking: 'low',
          maxOutputTokens: 280,
          responseMimeType: 'application/json'
        }, env, fetchImpl);
        let parsed = { found: false, xNorm: 0, yNorm: 0, label: targetDescription, confidence: 0, screenSummary: '' };
        try {
          const m = String(g.text || '').match(/\{[\s\S]*\}/);
          if (m) parsed = { ...parsed, ...JSON.parse(m[0]) };
        } catch (e) {}
        return { ok: true, data: { ...parsed, model: g.model } };
      }
      case 'visionAnalyze': {
        const imageBase64 = String(body.imageBase64 || '').trim();
        if (!imageBase64) return { ok: false, error: 'imageBase64 kosong untuk visionAnalyze.' };
        const mimeType = String(body.mimeType || 'image/jpeg');
        const question = String(body.question || 'Jelaskan apa yang sedang terlihat di layar saat ini secara akurat.').trim();
        const activeWindow = String(body.activeWindow || '').trim();
        const uiaHint = Array.isArray(body.uiaElements) ? body.uiaElements.slice(0, 25).join(', ') : '';
        const sys = 'Kamu adalah NOVA AI Vision Analyst. Jelaskan tampilan layar pengguna secara akurat, faktual, dan terstruktur dalam bahasa Indonesia HANYA berdasarkan apa yang benar-benar terlihat di screenshot. Jangan mengarang teks atau angka yang tidak terlihat.';
        const g = await generateMultimodal({
          system: sys,
          parts: [
            { inlineData: { mimeType, data: imageBase64 } },
            { text: `Pertanyaan pengguna: ${question}\nJendela aktif Windows: ${activeWindow || '-'}\nKontrol UI terdeteksi: ${uiaHint || '-'}\nBerikan analisis layar yang akurat dan ringkas.` }
          ],
          modelId: body.modelId || 'gemini-3.5-flash-lite',
          thinking: 'low',
          maxOutputTokens: 600
        }, env, fetchImpl);
        return { ok: true, data: { analysis: g.text, model: g.model } };
      }
      default:
        return { ok: false, error: 'Action agent tidak dikenali: ' + action };
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message || err || 'Gagal memproses permintaan agent.') };
  }
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Nova-Api-Key, Authorization');

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (method === 'GET') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      ok: true,
      name: 'NOVA AI Autonomous Agent API',
      version: '2.0.0',
      cloudConfigured: Boolean(getApiKey(process.env)),
      routingPolicies: ROUTING_POLICIES,
      tools: {
        cloud: [...CLOUD_TOOLS],
        local: [...LOCAL_TOOLS],
        sensitive: [...SENSITIVE_TOOLS]
      }
    }));
    return;
  }
  if (method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Metode HTTP tidak didukung.' }));
    return;
  }

  const access = checkOptionalApiAccess(req, process.env);
  if (!access.ok) {
    res.statusCode = access.statusCode || 401;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, failClosed: Boolean(access.failClosed), error: access.error }));
    return;
  }

  const rl = await checkDistributedRateLimit(req, { scope: 'agent', limit: 30, windowSec: 60, userId: access.userId }, process.env);
  if (!rl.allowed) {
    res.statusCode = rl.failClosed ? 503 : 429;
    if (rl.retryAfterSec) res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: rl.error || 'Batas permintaan /api/agent tercapai (30/menit). Coba lagi sebentar.' }));
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    res.statusCode = e.statusCode || 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: e.message || 'JSON tidak valid.' }));
    return;
  }

  // Per-account daily Gemini call, token & agent-run quota guard
  if (['plan', 'executeCloudStep', 'verify', 'react', 'pilotStep', 'classifyIntent', 'visionGround', 'visionAnalyze'].includes(body.action)) {
    const quota = await consumeAccountQuota(req, {
      userId: access.userId,
      estimatedTokens: (body.action === 'executeCloudStep' || body.action === 'react' || body.action === 'visionAnalyze') ? 2500 : 1200,
      isAgentRun: body.action === 'plan' || body.action === 'react'
    }, process.env);
    if (!quota.allowed) {
      res.statusCode = quota.failClosed ? 503 : 429;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: quota.error, quota }));
      return;
    }
  }

  const result = await handleAgentRequest(body, process.env, fetch);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(result));
}

handler.handleAgentRequest = handleAgentRequest;
module.exports = handler;
