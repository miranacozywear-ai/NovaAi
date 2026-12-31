#!/usr/bin/env node
'use strict';

/**
 * NOVA AI — Continuous Stability & Memory-Leak Soak Test Runner
 * Usage:
 *   node scripts/soak-test-60m.js --duration-sec 3600   (full 60-minute continuous soak test)
 *   node scripts/soak-test-60m.js --duration-sec 15     (quick CI/local stability check)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCompanionServer } = require('../desktop-companion/server');

async function main() {
  const idx = process.argv.indexOf('--duration-sec');
  const durationSec = idx !== -1 ? Math.max(5, Number(process.argv[idx + 1]) || 60) : 3600;
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-soak-'));
  const { server, security, scheduler } = createCompanionServer({ stateDir: tmpState });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = security.getPairingToken();

  const startMs = Date.now();
  const endMs = startMs + durationSec * 1000;
  const startRssMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  let totalReqs = 0;
  let errors = 0;
  const latencies = [];

  try {
    while (Date.now() < endMs) {
      const t0 = Date.now();
      try {
        const r = await fetch(baseUrl + '/health');
        if (!r.ok) errors++;
        totalReqs++;
        latencies.push(Date.now() - t0);

        if (totalReqs % 5 === 0) {
          const td = Date.now();
          const rd = await fetch(baseUrl + '/api/diagnostics', { headers: { 'X-Nova-Token': token } });
          if (!rd.ok) errors++;
          totalReqs++;
          latencies.push(Date.now() - td);
        }
      } catch (e) {
        errors++;
      }
      await new Promise(r => setTimeout(r, 250));
    }
  } finally {
    scheduler.stopAll();
    server.close();
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  const sorted = latencies.slice().sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] || 0;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const endRssMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const elapsedSec = Number(((Date.now() - startMs) / 1000).toFixed(1));

  console.log(JSON.stringify({
    ok: errors === 0,
    elapsedSec,
    targetDurationSec: durationSec,
    totalRequests: totalReqs,
    errors,
    latencyMs: { p50, p95, max: sorted[sorted.length - 1] || 0 },
    memoryMB: { startRssMB, endRssMB, deltaRssMB: Number((endRssMB - startRssMB).toFixed(2)) }
  }, null, 2));
  process.exit(errors === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
