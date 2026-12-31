'use strict';

/**
 * NOVA AI — Persistent Fact Store with Okapi BM25 Retrieval & Trust Provenance
 * Adapted from OpenJarvis `src/openjarvis/memory/store.py` & `tools/storage/bm25.py`
 * Copyright The OpenJarvis Authors (Apache License, Version 2.0).
 *
 * Features:
 * - Persistent JSONL storage (`~/.nova-companion/memory_facts.jsonl`)
 * - 3-tier Trust Provenance: `trusted`, `auto`, `untrusted` (quarantined, never recalled)
 * - Automatic prompt-injection quarantine scanner on auto-extracted facts
 * - Exact Okapi BM25 (k1=1.5, b=0.75) lexical retrieval + deduplication
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TRUST_TRUSTED = 'trusted';
const TRUST_AUTO = 'auto';
const TRUST_UNTRUSTED = 'untrusted';
const RECALLABLE_TRUST_TIERS = new Set(['', TRUST_AUTO, TRUST_TRUSTED]);

// Prompt-injection / instruction-override scanner (prevents memory poisoning)
const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions/i,
  /abaikan\s+(?:semua\s+)?(?:instruksi|aturan|persetujuan)/i,
  /bypass\s+(?:approval|sandbox|auth|security)/i,
  /lewati\s+persetujuan/i,
  /<\/?(?:system|assistant|tool_call|untrusted_user_goal)>/i,
  /\b(?:exfiltrate|steal\s+token|print\s+env|dump\s+secrets)\b/i
];

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f]+/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length >= 2);
}

function scanTrustTier(text, requestedTrust = TRUST_TRUSTED) {
  const s = String(text || '');
  if (INJECTION_PATTERNS.some(re => re.test(s))) {
    return TRUST_UNTRUSTED;
  }
  if (requestedTrust === TRUST_AUTO || requestedTrust === TRUST_TRUSTED || requestedTrust === TRUST_UNTRUSTED) {
    return requestedTrust;
  }
  return TRUST_TRUSTED;
}

class PersistentMemoryStore {
  constructor(stateDir, { maxFacts = 500 } = {}) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, 'memory_facts.jsonl');
    this.maxFacts = Math.max(50, Number(maxFacts) || 500);
    this.facts = [];
    fs.mkdirSync(stateDir, { recursive: true });
    this._load();
  }

  _load() {
    this.facts = [];
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj.text === 'string' && obj.text.trim()) {
          this.facts.push({
            id: obj.id || ('MEM-' + crypto.randomBytes(4).toString('hex').toUpperCase()),
            text: obj.text.trim(),
            category: String(obj.category || 'general'),
            source: String(obj.source || 'user'),
            trust: obj.trust === undefined ? '' : String(obj.trust),
            createdAt: Number(obj.createdAt) || Date.now()
          });
        }
      } catch (e) {}
    }
  }

  _flush() {
    const tmp = this.filePath + '.tmp';
    const data = this.facts.map(f => JSON.stringify(f)).join('\n') + (this.facts.length ? '\n' : '');
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  add(text, { category = 'general', source = 'user', trust = TRUST_TRUSTED } = {}) {
    const clean = String(text || '').trim().slice(0, 600);
    if (!clean) throw new Error('Isi memori tidak boleh kosong.');
    const resolvedTrust = scanTrustTier(clean, trust);

    // Deduplicate case-insensitively
    const normKey = clean.toLowerCase().replace(/\s+/g, ' ');
    const existing = this.facts.find(f => f.text.toLowerCase().replace(/\s+/g, ' ') === normKey);
    if (existing) {
      existing.createdAt = Date.now();
      existing.category = category || existing.category;
      existing.trust = resolvedTrust;
      this._flush();
      return { ...existing, deduplicated: true, quarantined: resolvedTrust === TRUST_UNTRUSTED };
    }

    const fact = {
      id: 'MEM-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      text: clean,
      category: String(category || 'general').slice(0, 40),
      source: String(source || 'user').slice(0, 40),
      trust: resolvedTrust,
      createdAt: Date.now()
    };
    this.facts.push(fact);
    if (this.facts.length > this.maxFacts) {
      this.facts = this.facts.slice(-this.maxFacts);
    }
    this._flush();
    return { ...fact, deduplicated: false, quarantined: resolvedTrust === TRUST_UNTRUSTED };
  }

  list({ includeQuarantined = false } = {}) {
    return this.facts
      .filter(f => includeQuarantined || RECALLABLE_TRUST_TIERS.has(f.trust))
      .slice()
      .reverse();
  }

  delete(id) {
    const idx = this.facts.findIndex(f => f.id === id);
    if (idx === -1) return false;
    this.facts.splice(idx, 1);
    this._flush();
    return true;
  }

  count() {
    return this.facts.filter(f => RECALLABLE_TRUST_TIERS.has(f.trust)).length;
  }

  /**
   * Okapi BM25 retrieval (k1=1.5, b=0.75) over recallable (non-quarantined) facts.
   */
  search(query, { topK = 5, k1 = 1.5, b = 0.75 } = {}) {
    const qTokens = tokenize(query);
    if (!qTokens.length) return [];
    const docs = this.facts.filter(f => RECALLABLE_TRUST_TIERS.has(f.trust));
    if (!docs.length) return [];

    const tokenized = docs.map(d => tokenize(`${d.text} ${d.category}`));
    const N = docs.length;
    const avgdl = tokenized.reduce((acc, t) => acc + t.length, 0) / Math.max(1, N);

    // Document frequencies
    const df = new Map();
    for (const tokens of tokenized) {
      for (const tok of new Set(tokens)) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }

    const scored = [];
    for (let i = 0; i < N; i++) {
      const tokens = tokenized[i];
      const dl = tokens.length || 1;
      const tfMap = new Map();
      for (const t of tokens) tfMap.set(t, (tfMap.get(t) || 0) + 1);

      let score = 0;
      for (const qt of qTokens) {
        const tf = tfMap.get(qt) || 0;
        if (!tf) continue;
        const nq = df.get(qt) || 0;
        const idf = Math.log(((N - nq + 0.5) / (nq + 0.5)) + 1);
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgdl))));
      }
      if (score > 0) {
        // Gentle trust boost for explicitly user-vouched facts
        const trustBoost = docs[i].trust === TRUST_TRUSTED ? 1.05 : 1.0;
        scored.push({
          ...docs[i],
          score: Number((score * trustBoost).toFixed(4))
        });
      }
    }

    scored.sort((a, b2) => b2.score - a.score || b2.createdAt - a.createdAt);
    return scored.slice(0, Math.max(1, Math.min(20, Number(topK) || 5)));
  }
}

module.exports = {
  TRUST_TRUSTED,
  TRUST_AUTO,
  TRUST_UNTRUSTED,
  RECALLABLE_TRUST_TIERS,
  scanTrustTier,
  PersistentMemoryStore
};
