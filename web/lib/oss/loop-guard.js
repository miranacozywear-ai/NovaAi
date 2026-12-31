'use strict';

/**
 * NOVA AI — Agent Loop Guard
 * Adapted from OpenJarvis `src/openjarvis/agents/loop_guard.py`
 * Copyright The OpenJarvis Authors (Apache License, Version 2.0).
 *
 * Detects and prevents degenerate agent tool-calling loops:
 * 1. SHA-256 identical (tool, args) hash tracking (maxIdenticalCalls)
 * 2. Per-tool call budget (pollToolBudget)
 * 3. Sliding-window ping-pong pattern detection (A-B-A-B, A-B-C-A-B-C)
 * 4. Warn-before-block option
 * 5. 4-stage context overflow compression
 */

const crypto = require('crypto');

class LoopGuard {
  constructor(config = {}) {
    this.config = {
      enabled: config.enabled !== false,
      maxIdenticalCalls: Number(config.maxIdenticalCalls) || 3,
      pingPongWindow: Number(config.pingPongWindow) || 6,
      pollToolBudget: Number(config.pollToolBudget) || 5,
      maxContextMessages: Number(config.maxContextMessages) || 40,
      warnBeforeBlock: config.warnBeforeBlock !== false
    };
    this._callCounts = new Map();
    this._toolSequence = [];
    this._perToolCounts = new Map();
    this._warnedCycles = new Set();
  }

  _detectPingPong() {
    const seq = this._toolSequence;
    const n = seq.length;
    for (const period of [2, 3]) {
      if (n < period * 2) continue;
      const tail = seq.slice(n - period * 2);
      let repeats = true;
      for (let i = 0; i < period; i++) {
        if (tail[i] !== tail[i + period]) { repeats = false; break; }
      }
      // Require at least 2 distinct tools in the cycle (pure A-A-A-A is handled by identical/poll checks)
      const unique = new Set(tail.slice(0, period));
      if (repeats && unique.size >= 2) return true;
    }
    return false;
  }

  checkCall(toolName, args) {
    if (!this.config.enabled) return { blocked: false, warned: false, reason: '' };
    const serialized = typeof args === 'string' ? args : JSON.stringify(args || {});
    let verdict = { blocked: false, warned: false, reason: '', _warnKey: '' };

    // 1. SHA-256 identical call tracking
    const callHash = crypto.createHash('sha256').update(`${toolName}:${serialized}`).digest('hex').slice(0, 16);
    const identicalCount = (this._callCounts.get(callHash) || 0) + 1;
    this._callCounts.set(callHash, identicalCount);
    if (identicalCount > this.config.maxIdenticalCalls) {
      verdict = {
        blocked: true,
        warned: false,
        reason: `Pemanggilan identik ke '${toolName}' berulang ${identicalCount} kali (maks ${this.config.maxIdenticalCalls}).`,
        _warnKey: `identical:${callHash}`
      };
    }

    // 2. Per-tool budget
    if (!verdict.blocked) {
      const toolCount = (this._perToolCounts.get(toolName) || 0) + 1;
      this._perToolCounts.set(toolName, toolCount);
      if (toolCount > this.config.pollToolBudget) {
        verdict = {
          blocked: true,
          warned: false,
          reason: `Tool '${toolName}' melampaui batas pemanggilan (${this.config.pollToolBudget}).`,
          _warnKey: `poll:${toolName}`
        };
      }
    }

    // 3. Ping-pong pattern detection
    if (!verdict.blocked) {
      this._toolSequence.push(toolName);
      const maxLen = this.config.pingPongWindow * 2;
      if (this._toolSequence.length > maxLen) this._toolSequence.shift();
      if (this._toolSequence.length >= this.config.pingPongWindow && this._detectPingPong()) {
        verdict = {
          blocked: true,
          warned: false,
          reason: 'Pola pemanggilan tool berulang (ping-pong) terdeteksi.',
          _warnKey: 'ping_pong'
        };
      }
    }

    // 4. Warn-before-block logic (matches OpenJarvis LoopGuard)
    if (verdict.blocked && this.config.warnBeforeBlock) {
      const key = verdict._warnKey || verdict.reason;
      if (!this._warnedCycles.has(key)) {
        this._warnedCycles.add(key);
        return { blocked: false, warned: true, reason: verdict.reason };
      }
    }
    return { blocked: verdict.blocked, warned: verdict.warned, reason: verdict.reason };
  }

  /**
   * 4-stage context overflow recovery (adapted from OpenJarvis compress_context).
   */
  compressContext(messages) {
    if (!Array.isArray(messages) || messages.length <= this.config.maxContextMessages) {
      return Array.isArray(messages) ? messages.slice() : [];
    }
    const max = this.config.maxContextMessages;
    const systemMsgs = messages.filter(m => m && m.role === 'system');
    const nonSystem = messages.filter(m => !m || m.role !== 'system');
    const keepRecent = Math.max(6, Math.floor(max * 0.6));
    const older = nonSystem.slice(0, Math.max(0, nonSystem.length - keepRecent));
    const recent = nonSystem.slice(-keepRecent);

    // Stage 1: truncate old tool outputs
    const compressedOlder = older.map(m => {
      if (m && m.role === 'tool') {
        return { ...m, content: '[Tool result truncated]' };
      }
      return { ...m, content: String(m?.content || '').slice(0, 220) };
    });

    // Stage 2: drop oldest non-system if still over budget
    const allowedOlder = Math.max(0, max - systemMsgs.length - recent.length);
    return [...systemMsgs, ...compressedOlder.slice(-allowedOlder), ...recent];
  }
}

module.exports = { LoopGuard };
