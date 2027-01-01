'use strict';

/**
 * NOVA AI — Autonomous Agent & Dynamic Model Router Serverless API (/api/agent)
 * Compatible with Vercel Serverless Functions (Node.js).
 */

const { routeModel, ROUTING_POLICIES, MODEL_CATALOG } = require('../lib/router');
const { createAgentPlan, executeCloudStep, verifyExecution, CLOUD_TOOLS, LOCAL_TOOLS, SENSITIVE_TOOLS } = require('../lib/agent');
const { runReactLoop } = require('../lib/oss/react-engine');
const { getApiKey, generateText } = require('../lib/gemini');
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
  if (body.action === 'plan' || body.action === 'executeCloudStep' || body.action === 'verify' || body.action === 'react') {
    const quota = await consumeAccountQuota(req, {
      userId: access.userId,
      estimatedTokens: (body.action === 'executeCloudStep' || body.action === 'react') ? 2500 : 1800,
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
