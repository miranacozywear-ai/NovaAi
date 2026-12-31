'use strict';

/**
 * NOVA AI — Real-Time Latency & Throughput Benchmark Engine
 * Adapted from OpenJarvis `src/openjarvis/bench/_stats.py` & `bench/latency.py`
 * Copyright The OpenJarvis Authors (Apache License, Version 2.0).
 */

function percentile(data, p) {
  if (!Array.isArray(data) || !data.length) return 0;
  const sorted = data.slice().sort((a, b) => a - b);
  const k = (sorted.length - 1) * p;
  const f = Math.floor(k);
  const c = f + 1;
  if (c >= sorted.length) return sorted[sorted.length - 1];
  return sorted[f] + (k - f) * (sorted[c] - sorted[f]);
}

function computeStats(name, values) {
  if (!Array.isArray(values) || !values.length) return {};
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  let std = 0;
  if (n > 1) {
    const variance = values.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (n - 1);
    std = Math.sqrt(variance);
  }
  const round = (v) => Number(v.toFixed(2));
  return {
    [`mean_${name}`]: round(mean),
    [`p50_${name}`]: round(percentile(values, 0.5)),
    [`p95_${name}`]: round(percentile(values, 0.95)),
    [`min_${name}`]: round(Math.min(...values)),
    [`max_${name}`]: round(Math.max(...values)),
    [`std_${name}`]: round(std)
  };
}

/**
 * Run a real local benchmark against Desktop Companion diagnostics, BM25 memory, and optionally live Ollama.
 */
async function runSystemBenchmark({ security, memoryStore, probeOllama, runOllamaChat, includeOllama = false, samples = 5 } = {}) {
  const n = Math.max(2, Math.min(10, Number(samples) || 5));
  const diagLatencies = [];
  const memLatencies = [];

  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const cpus = require('os').cpus();
    void cpus.length;
    diagLatencies.push(performance.now() - t0);
  }

  if (memoryStore) {
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      memoryStore.search('desain laporan ram laptop', { topK: 5 });
      memLatencies.push(performance.now() - t0);
    }
  }

  let ollamaBench = null;
  if (includeOllama && typeof probeOllama === 'function' && typeof runOllamaChat === 'function') {
    const probe = await probeOllama(security?.config?.ollamaUrl || 'http://127.0.0.1:11434');
    if (probe.running && probe.models.length) {
      const t0 = Date.now();
      const res = await runOllamaChat({
        ollamaUrl: security?.config?.ollamaUrl || 'http://127.0.0.1:11434',
        model: probe.models[0],
        maxTokens: 48,
        temperature: 0.1,
        system: 'Jawab sangat singkat dalam 1 kalimat bahasa Indonesia.',
        prompt: 'Apa kepanjangan dari RAM?'
      });
      const elapsedSec = Math.max(0.05, (Date.now() - t0) / 1000);
      const approxTokens = Math.max(1, Math.round(String(res.text || '').split(/\s+/).length * 1.35));
      ollamaBench = {
        model: res.model,
        latencyMs: Date.now() - t0,
        approxTokens,
        tokensPerSec: Number((approxTokens / elapsedSec).toFixed(2)),
        sampleExcerpt: String(res.text || '').slice(0, 100)
      };
    } else {
      ollamaBench = { running: false, reason: 'Ollama lokal belum aktif.' };
    }
  }

  return {
    ok: true,
    samples: n,
    hardware: {
      cpuModel: require('os').cpus()[0]?.model || 'Unknown',
      cpuCores: require('os').cpus().length,
      totalMemMB: Math.round(require('os').totalmem() / (1024 * 1024)),
      freeMemMB: Math.round(require('os').freemem() / (1024 * 1024)),
      processRssMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2))
    },
    diagnostics: computeStats('ms', diagLatencies),
    memoryBm25: memLatencies.length ? computeStats('ms', memLatencies) : null,
    ollama: ollamaBench
  };
}

module.exports = { percentile, computeStats, runSystemBenchmark };
