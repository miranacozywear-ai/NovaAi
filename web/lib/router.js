'use strict';

/**
 * NOVA AI — Intelligent Dynamic Model Router
 * Selects optimal local (Ollama) or cloud (Gemini) model based on:
 * complexity, latency, cost, reasoning needs, vision, privacy, and hardware availability.
 */

const { DEFAULT_MODELS, cleanModelId, getApiKey } = require('./gemini');

/**
 * Hardware- & Cost-Aware Model Catalog
 * Adapted from OpenJarvis `src/openjarvis/intelligence/model_catalog.py` (Apache 2.0).
 */
const MODEL_CATALOG = Object.freeze({
  'qwen2.5:1.5b': { provider: 'ollama', minRamGB: 4, ramFootprintGB: 1.4, contextTokens: 32768, vision: false, speedTier: 'fast-cpu', costTier: 'free-local', recommendedFor: 'i5-6300U CPU-only offline & private tasks' },
  'qwen2.5:3b': { provider: 'ollama', minRamGB: 8, ramFootprintGB: 2.6, contextTokens: 32768, vision: false, speedTier: 'medium-cpu', costTier: 'free-local', recommendedFor: '8GB+ RAM local reasoning' },
  'llama3.2:3b': { provider: 'ollama', minRamGB: 8, ramFootprintGB: 2.5, contextTokens: 128000, vision: false, speedTier: 'medium-cpu', costTier: 'free-local', recommendedFor: '8GB+ RAM general local tasks' },
  'gemini-2.5-flash-lite': { provider: 'gemini', minRamGB: 0, ramFootprintGB: 0, contextTokens: 1000000, vision: true, speedTier: 'ultra-fast-cloud', costTier: 'free-tier-fast', recommendedFor: 'Low-latency daily chat & quick tool synthesis' },
  'gemini-2.5-flash': { provider: 'gemini', minRamGB: 0, ramFootprintGB: 0, contextTokens: 1000000, vision: true, speedTier: 'fast-cloud', costTier: 'standard-deep', recommendedFor: 'Balanced reasoning, search & multimodal' },
  'gemini-3.6-flash': { provider: 'gemini', minRamGB: 0, ramFootprintGB: 0, contextTokens: 1000000, vision: true, speedTier: 'fast-cloud', costTier: 'standard-deep', recommendedFor: 'Deep multi-step planning & analysis' }
});

const DEEP_REASONING_RE = /\b(?:arsitektur|architecture|debug|refactor|algoritma|algorithm|psikotes|silogisme|analisis\s+mendalam|bandingkan|strategi|rencana|plan|audit|keamanan|security|optimasi|sql|kode|coding|program|matematika|bukti|verifikasi|evaluasi)\b/i;
const PRIVACY_RE = /\b(?:rahasia|pribadi|offline|lokal|local|sensitif|password|kredensial|dokumen\s+internal|file\s+lokal)\b/i;

const ROUTING_POLICIES = Object.freeze([
  { id: 'auto', label: 'Otomatis Cerdas (Hybrid)', desc: 'Memilih model lokal/cloud terbaik sesuai kompleksitas, biaya, & privasi.' },
  { id: 'local-first', label: 'Prioritas Lokal (Ollama)', desc: 'Mengutamakan Ollama gratis di perangkat, fallback ke Gemini bila perlu.' },
  { id: 'cloud-fast', label: 'Cloud Cepat (Hemat Token)', desc: 'Mengutamakan Gemini Flash Lite untuk latensi terendah.' },
  { id: 'cloud-deep', label: 'Cloud Penalaran Mendalam', desc: 'Mengutamakan Gemini Flash/Pro dengan thinking tinggi.' },
  { id: 'offline-local', label: 'Offline Lokal Saja', desc: 'Hanya memakai Ollama lokal tanpa mengirim data ke internet.' }
]);

function classifyComplexity(prompt = '', { hasAttachments = false, stepCount = 1 } = {}) {
  const text = String(prompt || '').trim();
  let score = 0;
  if (text.length > 320) score += 2;
  else if (text.length > 110) score += 1;
  const deepHits = text.match(new RegExp(DEEP_REASONING_RE.source, 'gi')) || [];
  if (deepHits.length >= 2) score += 3;
  else if (deepHits.length === 1) score += 2;
  if (hasAttachments) score += 1;
  if (stepCount > 1) score += 1;
  if (score >= 3) return 'high';
  if (score >= 1) return 'medium';
  return 'low';
}

function pickLocalModel(localModels = [], { needsVision = false, complexity = 'medium' } = {}) {
  const list = Array.isArray(localModels) ? localModels.map(m => String(m || '').trim()).filter(Boolean) : [];
  if (!list.length) return '';
  if (needsVision) {
    const vis = list.find(m => /vision|llava|gemma3|qwen2\.5vl|minicpm-v|moondream/i.test(m));
    if (vis) return vis;
  }
  if (complexity === 'high') {
    const deep = list.find(m => /deepseek-r1|qwen2\.5|qwen3|llama3\.1|llama3\.3|gemma3|mistral|phi4/i.test(m));
    if (deep) return deep;
  }
  return list[0];
}

function routeModel({
  prompt = '',
  policy = 'auto',
  preferredModel = '',
  needsVision = false,
  needsWebSearch = false,
  privacy = 'standard',
  localAvailable = false,
  localModels = [],
  hardware = null,
  stepCount = 1
} = {}, env = process.env) {
  const safePolicy = ROUTING_POLICIES.some(p => p.id === policy) ? policy : 'auto';
  const complexity = classifyComplexity(prompt, { hasAttachments: needsVision, stepCount });
  const isPrivate = privacy === 'private' || PRIVACY_RE.test(prompt);
  const cloudConfigured = Boolean(getApiKey(env));
  const fastCloud = cleanModelId(env.GEMINI_CHAT_MODEL || env.GEMINI_MODEL || DEFAULT_MODELS[0].id);
  const deepCloud = cleanModelId(env.GEMINI_DEEP_MODEL || DEFAULT_MODELS[1].id);
  const pref = cleanModelId(preferredModel);
  const localChoice = localAvailable ? pickLocalModel(localModels, { needsVision, complexity }) : '';
  const lowRam = hardware && Number(hardware.freeMemMB) > 0 && Number(hardware.freeMemMB) < 2048;

  const reasons = [];

  if (safePolicy === 'offline-local') {
    if (localChoice) {
      reasons.push('Mode Offline Lokal aktif — seluruh inferensi dijalankan di Ollama lokal tanpa internet.');
      return {
        provider: 'ollama',
        model: localChoice,
        thinking: complexity === 'high' ? 'high' : 'low',
        complexity,
        policy: safePolicy,
        estimatedCostTier: 'free-local',
        fallbackChain: localModels.filter(m => m !== localChoice).slice(0, 3),
        offlineReady: true,
        reasons
      };
    }
    return {
      provider: 'none',
      model: '',
      thinking: 'low',
      complexity,
      policy: safePolicy,
      estimatedCostTier: 'free-local',
      fallbackChain: [],
      offlineReady: false,
      reasons: ['Mode Offline Lokal dipilih, tetapi Ollama belum terdeteksi berjalan di Desktop Companion (127.0.0.1:11434).']
    };
  }

  // Prefer local Ollama when policy is local-first, or private task, or simple auto task with healthy RAM and no web search
  const shouldUseLocal = Boolean(localChoice) && !needsWebSearch && (
    safePolicy === 'local-first' ||
    isPrivate ||
    (safePolicy === 'auto' && complexity === 'low' && !needsVision && !lowRam)
  );

  if (shouldUseLocal) {
    if (isPrivate) reasons.push('Permintaan terdeteksi sensitif/pribadi — diprioritaskan ke model lokal Ollama.');
    else if (safePolicy === 'local-first') reasons.push('Kebijakan Prioritas Lokal aktif — menggunakan Ollama gratis di perangkat.');
    else reasons.push('Tugas ringan dan RAM mencukupi — dialihkan ke Ollama lokal untuk menghemat biaya API.');

    return {
      provider: 'ollama',
      model: localChoice,
      thinking: complexity === 'high' ? 'high' : 'medium',
      complexity,
      policy: safePolicy,
      estimatedCostTier: 'free-local',
      fallbackChain: cloudConfigured ? [fastCloud, deepCloud, 'gemini-2.5-flash'] : [],
      offlineReady: true,
      reasons
    };
  }

  if (!cloudConfigured) {
    return {
      provider: localChoice ? 'ollama' : 'none',
      model: localChoice || '',
      thinking: 'medium',
      complexity,
      policy: safePolicy,
      estimatedCostTier: 'free-local',
      fallbackChain: [],
      offlineReady: Boolean(localChoice),
      reasons: [localChoice
        ? 'GEMINI_API_KEY tidak tersedia — otomatis fallback ke model lokal Ollama.'
        : 'Tidak ada provider AI aktif (GEMINI_API_KEY kosong dan Ollama lokal tidak terhubung).']
    };
  }

  // Cloud Gemini selection
  const useDeep = safePolicy === 'cloud-deep' || (safePolicy !== 'cloud-fast' && complexity === 'high');
  const chosen = pref || (useDeep ? deepCloud : fastCloud);
  const thinking = useDeep ? 'high' : (complexity === 'medium' ? 'medium' : 'low');

  if (needsWebSearch) reasons.push('Membutuhkan pencarian web real-time — diarahkan ke Gemini dengan Google Search.');
  if (needsVision) reasons.push('Membutuhkan pemahaman visual/multimodal — diarahkan ke Gemini Vision.');
  if (lowRam && localAvailable) reasons.push('RAM bebas perangkat terbatas (< 2 GB) — menggunakan cloud agar perangkat tetap ringan.');
  if (useDeep) reasons.push('Kompleksitas tinggi — memakai model penalaran mendalam (' + chosen + ') dengan thinking tinggi.');
  else reasons.push('Kompleksitas ' + complexity + ' — memakai model cepat hemat biaya (' + chosen + ').');

  const fallbackChain = [...new Set([
    useDeep ? fastCloud : deepCloud,
    'gemini-3.6-flash',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite'
  ].filter(m => m && m !== chosen))];

  return {
    provider: 'gemini',
    model: chosen,
    thinking,
    complexity,
    policy: safePolicy,
    estimatedCostTier: useDeep ? 'standard-deep' : 'free-tier-fast',
    fallbackChain,
    offlineReady: Boolean(localChoice),
    reasons
  };
}

module.exports = {
  ROUTING_POLICIES,
  MODEL_CATALOG,
  classifyComplexity,
  routeModel
};
