'use strict';

/**
 * NOVA AI — ReAct Agent Engine (Thought -> Action -> Observation -> Final Answer)
 * Adapted from OpenJarvis `src/openjarvis/agents/native_react.py` & `orchestrator.py`
 * Copyright The OpenJarvis Authors (Apache License, Version 2.0).
 *
 * Security & Governance Guarantees:
 * - Strict JSON envelope parser (rejects malformed/ambiguous tool calls)
 * - Protected by OpenJarvis LoopGuard (identical call, poll budget, ping-pong detection)
 * - Non-bypassable NOVA approval gate: if ReAct selects a sensitive tool, it pauses
 *   in `stage: 'awaiting_approval'` and returns exact preview for human consent.
 */

const { LoopGuard } = require('./loop-guard');

const REACT_SYSTEM_PROMPT = [
  'Kamu adalah ReAct Agent NOVA AI (berbasis arsitektur OpenJarvis ReAct).',
  'Pada setiap giliran, balas HANYA dengan satu objek JSON valid (tanpa teks di luar JSON):',
  '1) Untuk berpikir dan memanggil tool:',
  '{"thought":"alasan singkat","action":"nama_tool","action_input":{}}',
  '2) Untuk memberikan jawaban akhir berbasis bukti observasi:',
  '{"thought":"kesimpulan akhir","final_answer":"jawaban lengkap dalam bahasa Indonesia"}',
  'ATURAN KETAT:',
  '- Jangan pernah mengarang hasil eksekusi tool.',
  '- Gunakan hanya tool yang tercantum pada daftar tool tersedia.',
  '- Jika tool mengembalikan error atau membutuhkan persetujuan pengguna, laporkan secara jujur.'
].join('\n');

/**
 * Strict ReAct JSON envelope parser (ported from OpenJarvis `_parse_json_response`).
 */
function parseReactEnvelope(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;

  // Support classic "Thought: ... Action: ... Action Input: ..." text fallback too
  if (!candidate.startsWith('{')) {
    const finalM = candidate.match(/Final\s*Answer\s*:\s*([\s\S]+)$/i);
    if (finalM) {
      const thoughtM = candidate.match(/Thought\s*:\s*([\s\S]*?)(?=Final\s*Answer\s*:)/i);
      return {
        thought: thoughtM ? thoughtM[1].trim() : '',
        action: '',
        actionInput: {},
        finalAnswer: finalM[1].trim(),
        parseError: ''
      };
    }
    const actM = candidate.match(/Action\s*:\s*([a-zA-Z0-9._-]+)[\s\S]*?Action\s*Input\s*:\s*(\{[\s\S]*\})/i);
    if (actM) {
      try {
        const parsedArgs = JSON.parse(actM[2]);
        if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
          const thoughtM = candidate.match(/Thought\s*:\s*([\s\S]*?)(?=Action\s*:)/i);
          return {
            thought: thoughtM ? thoughtM[1].trim() : '',
            action: actM[1].trim(),
            actionInput: parsedArgs,
            finalAnswer: '',
            parseError: ''
          };
        }
      } catch (e) {}
    }
    // Plain non-ReAct answer treated as final_answer when no tool markers exist
    if (!/\bAction\s*:/i.test(candidate)) {
      return { thought: '', action: '', actionInput: {}, finalAnswer: candidate, parseError: '' };
    }
    return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'Format ReAct tidak valid.' };
  }

  let payload;
  try {
    payload = JSON.parse(candidate);
  } catch (e) {
    return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'JSON ReAct tidak valid.' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'Harus berupa satu objek JSON.' };
  }

  const fields = {};
  for (const [k, v] of Object.entries(payload)) {
    const norm = k.trim().toLowerCase().replace(/\s+/g, '_');
    if (['thought', 'action', 'action_input', 'final_answer'].includes(norm)) {
      if (norm in fields) {
        return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'Field JSON ReAct duplikat/ambigu.' };
      }
      fields[norm] = v;
    }
  }
  if (!Object.keys(fields).length) {
    return { thought: '', action: '', actionInput: {}, finalAnswer: candidate, parseError: '' };
  }
  const thought = typeof fields.thought === 'string' ? fields.thought.trim() : '';
  const action = typeof fields.action === 'string' ? fields.action.trim() : '';
  const finalAnswer = typeof fields.final_answer === 'string' ? fields.final_answer.trim() : '';
  if (action && finalAnswer) {
    return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'Tidak boleh mengisi action dan final_answer bersamaan.' };
  }
  if (finalAnswer) {
    return { thought, action: '', actionInput: {}, finalAnswer, parseError: '' };
  }
  if (!action) {
    return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'JSON ReAct wajib memiliki action atau final_answer.' };
  }

  let actionInput = fields.action_input === undefined ? {} : fields.action_input;
  if (typeof actionInput === 'string') {
    try { actionInput = JSON.parse(actionInput); } catch (e) {
      return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'action_input bukan JSON object valid.' };
    }
  }
  if (!actionInput || typeof actionInput !== 'object' || Array.isArray(actionInput)) {
    return { thought: '', action: '', actionInput: {}, finalAnswer: '', parseError: 'action_input harus berupa JSON object.' };
  }
  return { thought, action, actionInput, finalAnswer: '', parseError: '' };
}

/**
 * Runs a bounded Thought -> Action -> Observation -> Final Answer ReAct loop.
 *
 * @param {object} opts
 * @param {string} opts.goal
 * @param {Array<{name:string, description:string, sensitive?:boolean}>} opts.tools
 * @param {Function} opts.llmStep  async (messages) => string
 * @param {Function} opts.executeTool async (toolName, args) => { ok, output, data?, error? }
 * @param {Set<string>} [opts.sensitiveTools]
 * @param {number} [opts.maxTurns=6]
 */
async function runReactLoop({
  goal,
  tools = [],
  memories = [],
  llmStep,
  executeTool,
  sensitiveTools = new Set(),
  maxTurns = 6,
  loopGuardConfig = {}
}) {
  if (!goal || typeof llmStep !== 'function' || typeof executeTool !== 'function') {
    throw new Error('runReactLoop membutuhkan goal, llmStep, dan executeTool.');
  }
  const guard = new LoopGuard(loopGuardConfig);
  const toolCatalog = tools.map(t => `- ${t.name}: ${t.description || ''}${t.sensitive ? ' [SENSITIF - WAJIB APPROVAL]' : ''}`).join('\n');
  const memBlock = memories.length ? ('\nMemori relevan pengguna:\n' + memories.slice(0, 6).map(m => '- ' + (m.text || m)).join('\n')) : '';

  let messages = [
    { role: 'system', content: REACT_SYSTEM_PROMPT + '\n\nDAFTAR TOOL:\n' + toolCatalog + memBlock },
    { role: 'user', content: String(goal) }
  ];

  const trace = [];
  const observations = [];
  const boundedTurns = Math.max(1, Math.min(10, Number(maxTurns) || 6));

  for (let turn = 1; turn <= boundedTurns; turn++) {
    messages = guard.compressContext(messages);
    const rawReply = await llmStep(messages, turn);
    const parsed = parseReactEnvelope(rawReply);

    if (parsed.parseError) {
      trace.push({ turn, status: 'parse_error', error: parsed.parseError });
      messages.push({ role: 'assistant', content: String(rawReply).slice(0, 400) });
      messages.push({ role: 'user', content: `Format tidak valid (${parsed.parseError}). Balas HANYA dengan satu JSON valid berisi action+action_input atau final_answer.` });
      continue;
    }

    if (parsed.finalAnswer) {
      trace.push({ turn, thought: parsed.thought, status: 'final_answer' });
      return {
        ok: true,
        stage: 'completed',
        finalAnswer: parsed.finalAnswer,
        turns: turn,
        trace,
        observations,
        pendingApproval: null
      };
    }

    // Check OpenJarvis LoopGuard before tool execution
    const verdict = guard.checkCall(parsed.action, parsed.actionInput);
    if (verdict.blocked) {
      trace.push({ turn, thought: parsed.thought, action: parsed.action, status: 'loop_blocked', reason: verdict.reason });
      return {
        ok: false,
        stage: 'loop_blocked',
        finalAnswer: `Eksekusi dihentikan oleh OpenJarvis LoopGuard untuk mencegah pengulangan tanpa henti: ${verdict.reason}`,
        turns: turn,
        trace,
        observations,
        pendingApproval: null
      };
    }
    if (verdict.warned) {
      trace.push({ turn, thought: parsed.thought, action: parsed.action, status: 'loop_warning', reason: verdict.reason });
      messages.push({ role: 'assistant', content: JSON.stringify({ thought: parsed.thought, action: parsed.action, action_input: parsed.actionInput }) });
      messages.push({ role: 'user', content: `PERINGATAN LoopGuard: ${verdict.reason} Ubah pendekatan atau berikan final_answer berdasarkan bukti yang sudah ada.` });
      continue;
    }

    // Non-bypassable sensitive tool approval pause!
    const toolMeta = tools.find(t => t.name === parsed.action);
    if (sensitiveTools.has(parsed.action) || (toolMeta && toolMeta.sensitive)) {
      trace.push({ turn, thought: parsed.thought, action: parsed.action, args: parsed.actionInput, status: 'awaiting_approval' });
      return {
        ok: true,
        stage: 'awaiting_approval',
        finalAnswer: '',
        turns: turn,
        trace,
        observations,
        pendingApproval: {
          tool: parsed.action,
          args: parsed.actionInput,
          thought: parsed.thought
        }
      };
    }

    // Execute non-sensitive tool & record Observation
    let obs;
    try {
      obs = await executeTool(parsed.action, parsed.actionInput);
    } catch (err) {
      obs = { ok: false, error: String(err && err.message ? err.message : err) };
    }
    observations.push({ turn, tool: parsed.action, args: parsed.actionInput, ...obs });
    trace.push({ turn, thought: parsed.thought, action: parsed.action, ok: Boolean(obs.ok), status: obs.ok ? 'observed' : 'tool_error' });

    messages.push({ role: 'assistant', content: JSON.stringify({ thought: parsed.thought, action: parsed.action, action_input: parsed.actionInput }) });
    messages.push({
      role: 'tool',
      content: `Observation (${parsed.action}, ${obs.ok ? 'OK' : 'ERROR'}): ${String(obs.output || obs.error || JSON.stringify(obs.data || {})).slice(0, 1800)}`
    });
  }

  return {
    ok: false,
    stage: 'max_turns_reached',
    finalAnswer: 'Batas maksimum giliran ReAct tercapai sebelum jawaban akhir selesai. Berikut ringkasan observasi yang berhasil dikumpulkan.',
    turns: boundedTurns,
    trace,
    observations,
    pendingApproval: null
  };
}

module.exports = {
  REACT_SYSTEM_PROMPT,
  parseReactEnvelope,
  runReactLoop
};
