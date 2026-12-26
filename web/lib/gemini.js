'use strict';

const TTS_VOICES = Object.freeze([
  { id: 'Fola', label: 'Fola · Wanita (Baru · Super Natural)' },
  { id: 'Aoede', label: 'Aoede · Wanita (Ramah & Natural)' },
  { id: 'Kore', label: 'Kore · Wanita (Tegas & Jelas)' },
  { id: 'Zephyr', label: 'Zephyr · Wanita (Cerah & Ceria)' },
  { id: 'Leda', label: 'Leda · Wanita (Lembut & Tenang)' },
  { id: 'Puck', label: 'Puck · Pria (Santai & Ceria)' },
  { id: 'Orus', label: 'Orus · Pria (Hangat & Profesional)' },
  { id: 'Fenrir', label: 'Fenrir · Pria (Tegas & Berwibawa)' },
  { id: 'Charon', label: 'Charon · Pria (Berat & Tenang)' }
]);

const DEFAULT_MODELS = Object.freeze([
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', tag: 'Cepat', supportsThinking: true },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', tag: 'Penalaran Mendalam', supportsThinking: true },
  { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', tag: 'Cadangan', supportsThinking: true },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', tag: 'Stabil', supportsThinking: true },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', tag: 'Cepat Stabil', supportsThinking: true },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', tag: 'Mendalam', supportsThinking: true }
]);

function cleanModelId(v) {
  return String(v || '').trim().replace(/^models\//, '');
}

function validModelId(m) {
  return /^gemini-[a-z0-9][a-z0-9.-]{0,88}$/i.test(m) && !m.includes('..');
}

function getApiKey(env = process.env) {
  return String(env.GEMINI_API_KEY || '').trim();
}

function buildModelChain(preferredId, deep = false, env = process.env) {
  const chat = cleanModelId(env.GEMINI_CHAT_MODEL || env.GEMINI_MODEL || 'gemini-3.5-flash-lite');
  const deepDef = cleanModelId(env.GEMINI_DEEP_MODEL || 'gemini-3.8-flash');
  const pref = cleanModelId(preferredId);
  const raw = deep
    ? [pref, deepDef, 'gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-2.5-pro', chat, 'gemini-2.5-flash-lite']
    : [pref, chat, 'gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', deepDef];
  return [...new Set(raw.filter(id => id && validModelId(id)))];
}

function buildThinkingConfig(modelId, level) {
  const m = cleanModelId(modelId).toLowerCase();
  const lv = ['low', 'medium', 'high', 'max'].includes(level) ? level : 'medium';
  if (/^gemini-[34][.-]/.test(m)) {
    const map = { low: m.includes('lite') ? 'MINIMAL' : 'LOW', medium: 'MEDIUM', high: 'HIGH', max: 'HIGH' };
    return { thinkingLevel: map[lv], includeThoughts: false };
  }
  if (/^gemini-2\.5-/.test(m)) {
    const map = { low: 512, medium: 2048, high: 4096, max: 8192 };
    return { thinkingBudget: map[lv], includeThoughts: false };
  }
  return null;
}

async function mintLiveToken({ voice = 'Aoede', owner = false } = {}, env = process.env, fetchImpl = fetch) {
  const key = getApiKey(env);
  if (!key) throw new Error('GEMINI_API_KEY belum diisi di Vercel Environment Variables.');
  const allowed = TTS_VOICES.map(v => v.id);
  const safeVoice = allowed.includes(String(voice || '')) ? String(voice) : 'Aoede';
  const modelId = cleanModelId(env.GEMINI_LIVE_MODEL || 'gemini-4-live');
  const now = Date.now();
  const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();
  const attempts = [
    { url: 'https://generativelanguage.googleapis.com/v1beta/auth_tokens', body: { uses: 1, expireTime, newSessionExpireTime } },
    { url: 'https://generativelanguage.googleapis.com/v1beta/auth_tokens', body: { config: { uses: 1, expireTime, newSessionExpireTime } } },
    { url: 'https://generativelanguage.googleapis.com/v1alpha/auth_tokens', body: { uses: 1, expireTime, newSessionExpireTime } },
    { url: 'https://generativelanguage.googleapis.com/v1alpha/auth_tokens', body: { config: { uses: 1, expireTime, newSessionExpireTime } } }
  ];
  let lastErr = 'Gagal membuat token suara live.';
  for (const att of attempts) {
    const resp = await fetchImpl(att.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(att.body)
    });
    const text = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) {}
    if (resp.ok && parsed && parsed.name) {
      const fbModel = modelId === 'gemini-live-1' ? 'models/gemini-4-live' : 'models/gemini-live-1';
      return {
        token: String(parsed.name).trim(),
        model: 'models/' + modelId,
        fallbackModels: fbModel ? [fbModel] : [],
        voice: safeVoice,
        owner: Boolean(owner),
        apiVersion: att.url.includes('/v1beta/') ? 'v1beta' : 'v1alpha',
        engine: 'vercel-api'
      };
    }
    lastErr = parsed?.error?.message || ('HTTP ' + resp.status);
  }
  throw new Error('Token suara live belum tersedia (' + lastErr + ').');
}

async function synthesizeTts({ text = '', voice = 'Aoede' } = {}, env = process.env, fetchImpl = fetch) {
  const key = getApiKey(env);
  if (!key) throw new Error('GEMINI_API_KEY belum diisi di Vercel Environment Variables.');
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
  if (!cleanText) throw new Error('Teks suara kosong.');
  const allowed = TTS_VOICES.map(v => v.id);
  const safeVoice = allowed.includes(String(voice || '')) ? String(voice) : 'Aoede';
  const model = cleanModelId(env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts');
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: cleanText }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: safeVoice } } }
      }
    })
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error('Suara AI gagal (' + (json.error?.message || ('HTTP ' + resp.status)) + ').');
  const part = (json.candidates?.[0]?.content?.parts || []).find(p => p?.inlineData?.data);
  if (!part) throw new Error('Audio TTS tidak dikembalikan oleh Gemini.');
  return {
    audio: part.inlineData.data,
    mimeType: part.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000',
    voice: safeVoice,
    model
  };
}

async function generateText({ system, prompt, modelId = '', thinking = 'medium', deep = false, maxOutputTokens = 2048, useSearch = false } = {}, env = process.env, fetchImpl = fetch) {
  const key = getApiKey(env);
  if (!key) throw new Error('GEMINI_API_KEY belum diisi di Vercel Environment Variables.');
  const chain = buildModelChain(modelId, deep, env);
  const attempts = [];
  let lastErr = 'Layanan Gemini sedang sibuk.';
  for (const id of chain) {
    const t0 = Date.now();
    const genCfg = { maxOutputTokens, temperature: 0.35 };
    const tc = buildThinkingConfig(id, thinking);
    if (tc) genCfg.thinkingConfig = tc;
    const payload = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: genCfg
    };
    if (useSearch) payload.tools = [{ googleSearch: {} }];
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(id) + ':generateContent';
    try {
      let resp = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(payload)
      });
      if (!resp.ok && useSearch && (resp.status === 400 || resp.status === 429)) {
        delete payload.tools;
        resp = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(payload)
        });
      }
      const json = await resp.json().catch(() => ({}));
      const ms = Date.now() - t0;
      if (resp.ok) {
        const cand = json.candidates?.[0] || {};
        const parts = cand.content?.parts || [];
        const text = parts.filter(p => p && !p.thought && typeof p.text === 'string').map(p => p.text).join('').trim();
        const rawChunks = cand.groundingMetadata?.groundingChunks || [];
        const seenUrls = new Set();
        const webLinks = [];
        for (const ch of rawChunks) {
          const u = String(ch?.web?.uri || '').trim();
          const ttl = String(ch?.web?.title || '').trim();
          if (u && /^https?:\/\//i.test(u) && !seenUrls.has(u)) {
            seenUrls.add(u);
            webLinks.push({ title: ttl || u.replace(/^https?:\/\/(?:www\.)?/i, '').slice(0, 42), url: u });
            if (webLinks.length >= 6) break;
          }
        }
        if (text) {
          attempts.push({ id, thinking, stage: 'vercel-gemini', ms, ok: true, search: Boolean(useSearch) });
          return { text, model: id, attempts, webLinks };
        }
      }
      const status = resp.status;
      lastErr = json.error?.message || ('HTTP ' + status);
      attempts.push({ id, thinking, stage: 'vercel-gemini', ms, status });
      if (status === 401 || status === 403) break;
    } catch (e) {
      lastErr = String(e.message || e);
      attempts.push({ id, thinking, stage: 'vercel-gemini', ms: Date.now() - t0, error: lastErr });
    }
  }
  throw new Error('Layanan Gemini sedang sibuk (' + lastErr + ').');
}

async function generateMultimodal({ system, parts, modelId = '', thinking = 'medium', deep = false, maxOutputTokens = 4096, responseMimeType = '' } = {}, env = process.env, fetchImpl = fetch) {
  const key = getApiKey(env);
  if (!key) throw new Error('GEMINI_API_KEY belum diisi di Vercel Environment Variables.');
  const chain = buildModelChain(modelId, deep, env);
  const attempts = [];
  let lastErr = 'Layanan Gemini sedang sibuk.';
  for (const id of chain) {
    const t0 = Date.now();
    const genCfg = { maxOutputTokens, temperature: 0.2 };
    if (responseMimeType) genCfg.responseMimeType = responseMimeType;
    const tc = buildThinkingConfig(id, thinking);
    if (tc) genCfg.thinkingConfig = tc;
    const payload = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts }],
      generationConfig: genCfg
    };
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(id) + ':generateContent';
    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(payload)
      });
      const json = await resp.json().catch(() => ({}));
      const ms = Date.now() - t0;
      if (resp.ok) {
        const outParts = json.candidates?.[0]?.content?.parts || [];
        const text = outParts.filter(p => p && !p.thought && typeof p.text === 'string').map(p => p.text).join('').trim();
        if (text) {
          attempts.push({ id, thinking, stage: 'vercel-gemini-vision', ms, ok: true });
          return { text, model: id, attempts };
        }
      }
      const status = resp.status;
      lastErr = json.error?.message || ('HTTP ' + status);
      attempts.push({ id, thinking, stage: 'vercel-gemini-vision', ms, status });
      if (status === 401 || status === 403) break;
    } catch (e) {
      lastErr = String(e.message || e);
      attempts.push({ id, thinking, stage: 'vercel-gemini-vision', ms: Date.now() - t0, error: lastErr });
    }
  }
  throw new Error('Layanan Gemini sedang sibuk (' + lastErr + ').');
}

module.exports = {
  TTS_VOICES,
  DEFAULT_MODELS,
  cleanModelId,
  validModelId,
  getApiKey,
  buildModelChain,
  mintLiveToken,
  synthesizeTts,
  generateText,
  generateMultimodal
};
