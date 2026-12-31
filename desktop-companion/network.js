'use strict';

/**
 * NOVA Network Diagnostic & Optimizer
 * - Repeated, outlier-resistant median/p95 measurements for DNS lookup, ICMP latency/jitter/loss,
 *   and download/upload throughput.
 * - Strictly honest DNS assessment: flush_dns ONLY refreshes local DNS resolver cache (stale/failing domains)
 *   and NEVER assumes or claims it automatically boosts ISP bandwidth.
 * - NEVER modifies router settings, firewall rules, or network interfaces.
 */

const os = require('os');
const dns = require('dns');
const { execFile } = require('child_process');

function runCmd(file, args, { timeout = 8000, signal, registerChild } = {}) {
  return new Promise((resolve) => {
    const child = execFile(file, args, { timeout, windowsHide: true, signal }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : null
      });
    });
    if (typeof registerChild === 'function') registerChild(child);
  });
}

function roundNum(val, digits = 2) {
  if (!Number.isFinite(val)) return null;
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
}

function median(values) {
  const clean = (values || []).filter(Number.isFinite).sort((a, b) => a - b);
  if (!clean.length) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

function percentile(values, p) {
  const clean = (values || []).filter(Number.isFinite).sort((a, b) => a - b);
  if (!clean.length) return null;
  const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil((p / 100) * clean.length) - 1));
  return clean[idx];
}

function computeJitter(samples) {
  const clean = (samples || []).filter(Number.isFinite);
  if (clean.length >= 2) {
    let diffSum = 0;
    for (let i = 1; i < clean.length; i++) diffSum += Math.abs(clean[i] - clean[i - 1]);
    return roundNum(diffSum / (clean.length - 1), 1);
  }
  return clean.length === 1 ? 0 : null;
}

function parseWifiWindows(raw) {
  const get = (re) => {
    const m = raw.match(re);
    return m ? m[1].trim() : '';
  };
  const ssid = get(/^\s*SSID\s*:\s*(.+)$/m);
  const state = get(/^\s*State\s*:\s*(.+)$/m);
  const radio = get(/^\s*Radio type\s*:\s*(.+)$/m);
  const band = get(/^\s*Band\s*:\s*(.+)$/m);
  const channel = get(/^\s*Channel\s*:\s*(\d+)/m);
  const rxMbps = get(/^\s*Receive rate \(Mbps\)\s*:\s*([\d.]+)/m);
  const txMbps = get(/^\s*Transmit rate \(Mbps\)\s*:\s*([\d.]+)/m);
  const signalPct = Number(get(/^\s*Signal\s*:\s*(\d+)%/m)) || 0;
  return {
    connected: /connected/i.test(state),
    state: state || 'Unknown',
    ssid: ssid || '-',
    radio: radio || '-',
    band: band || (Number(channel) > 14 ? '5 GHz' : (channel ? '2.4 GHz' : '-')),
    channel: channel ? Number(channel) : null,
    rxMbps: rxMbps ? Number(rxMbps) : null,
    txMbps: txMbps ? Number(txMbps) : null,
    signalPct
  };
}

function parsePingWindows(raw) {
  const lossMatch = raw.match(/\((\d+(?:\.\d+)?)%\s*loss\)/i) || raw.match(/(\d+(?:\.\d+)?)%\s*packet loss/i);
  const avgMatch = raw.match(/Average\s*=\s*([\d.]+)\s*ms/i) || raw.match(/min\/avg\/max.*?=\s*[\d.]+\/([\d.]+)/i);
  const minMatch = raw.match(/Minimum\s*=\s*([\d.]+)\s*ms/i) || raw.match(/min\/avg\/max.*?=\s*([\d.]+)\//i);
  const maxMatch = raw.match(/Maximum\s*=\s*([\d.]+)\s*ms/i) || raw.match(/min\/avg\/max.*?=\s*[\d.]+\/[\d.]+\/([\d.]+)/i);
  const samples = [...raw.matchAll(/time[=<]([\d.]+)\s*ms/gi)].map(m => Number(m[1])).filter(Number.isFinite);
  const jitterMs = computeJitter(samples);
  const med = samples.length ? roundNum(median(samples), 1) : (avgMatch ? roundNum(Number(avgMatch[1]), 1) : null);
  const lossPct = lossMatch ? Number(lossMatch[1]) : (samples.length ? 0 : 100);
  return {
    reachable: (samples.length > 0 || Boolean(avgMatch)) && lossPct < 100,
    packetLossPct: roundNum(lossPct, 1),
    avgMs: avgMatch ? roundNum(Number(avgMatch[1]), 1) : (samples.length ? roundNum(samples.reduce((a, b) => a + b, 0) / samples.length, 1) : null),
    medianMs: med,
    p95Ms: samples.length ? roundNum(percentile(samples, 95), 1) : null,
    minMs: minMatch ? roundNum(Number(minMatch[1]), 1) : (samples.length ? roundNum(Math.min(...samples), 1) : null),
    maxMs: maxMatch ? roundNum(Number(maxMatch[1]), 1) : (samples.length ? roundNum(Math.max(...samples), 1) : null),
    jitterMs,
    sampleCount: samples.length,
    samples
  };
}

async function runRepeatedPing(host, { rounds = 2, countPerRound = 4, signal, registerChild, cmdRunner = runCmd } = {}) {
  const plat = os.platform();
  const safeRounds = Math.max(1, Math.min(5, Number(rounds) || 2));
  const safeCount = Math.max(1, Math.min(8, Number(countPerRound) || 4));
  const allSamples = [];
  const lossValues = [];

  for (let r = 0; r < safeRounds; r++) {
    if (signal && signal.aborted) break;
    const args = plat === 'win32'
      ? ['-n', String(safeCount), '-w', '1200', host]
      : (plat === 'darwin'
        ? ['-c', String(safeCount), '-W', '2000', host]
        : ['-c', String(safeCount), '-W', '2', host]);
    const res = await cmdRunner('ping', args, { timeout: Math.max(6000, safeCount * 2200), signal, registerChild });
    const parsed = parsePingWindows(res.stdout);
    allSamples.push(...parsed.samples);
    lossValues.push(parsed.packetLossPct);
  }

  const avgLoss = lossValues.length ? roundNum(lossValues.reduce((a, b) => a + b, 0) / lossValues.length, 1) : 100;
  const avgMs = allSamples.length ? roundNum(allSamples.reduce((a, b) => a + b, 0) / allSamples.length, 1) : null;
  return {
    host,
    rounds: safeRounds,
    reachable: allSamples.length > 0 && avgLoss < 100,
    packetLossPct: avgLoss,
    avgMs,
    medianMs: roundNum(median(allSamples), 1),
    p95Ms: roundNum(percentile(allSamples, 95), 1),
    minMs: allSamples.length ? roundNum(Math.min(...allSamples), 1) : null,
    maxMs: allSamples.length ? roundNum(Math.max(...allSamples), 1) : null,
    jitterMs: computeJitter(allSamples),
    sampleCount: allSamples.length,
    samples: allSamples
  };
}

/**
 * Measures OS DNS resolution latency across repeated rounds — the actual metric affected by flush_dns.
 */
async function measureDnsResolution({
  hosts = ['cloudflare.com', 'google.com', 'github.com'],
  rounds = 2,
  signal,
  dnsLookupFn = null
} = {}) {
  const safeRounds = Math.max(1, Math.min(5, Number(rounds) || 2));
  const lookup = typeof dnsLookupFn === 'function' ? dnsLookupFn : (h) => dns.promises.lookup(h);
  const latencies = [];
  let failedCount = 0;
  let totalAttempts = 0;

  for (let r = 0; r < safeRounds; r++) {
    for (const h of hosts) {
      if (signal && signal.aborted) break;
      totalAttempts++;
      const t0 = performance.now();
      try {
        await Promise.race([
          lookup(h),
          new Promise((_, rej) => setTimeout(() => rej(new Error('DNS timeout')), 2500))
        ]);
        latencies.push(roundNum(performance.now() - t0, 1));
      } catch (e) {
        failedCount++;
      }
    }
  }

  return {
    rounds: safeRounds,
    hosts,
    totalAttempts,
    successCount: latencies.length,
    failedCount,
    medianMs: roundNum(median(latencies), 1),
    avgMs: latencies.length ? roundNum(latencies.reduce((a, b) => a + b, 0) / latencies.length, 1) : null,
    p95Ms: roundNum(percentile(latencies, 95), 1),
    maxMs: latencies.length ? roundNum(Math.max(...latencies), 1) : null,
    samples: latencies
  };
}

/**
 * Repeated internet speed measurement using outlier-resistant median across multiple trials.
 */
async function measureInternetSpeed({
  rounds = 3,
  downloadBytes = 1500000,
  uploadBytes = 512 * 1024,
  signal,
  fetchImpl = fetch
} = {}) {
  const safeRounds = Math.max(1, Math.min(5, Number(rounds) || 3));
  const downloadTrials = [];
  const uploadTrials = [];
  const uploadPayload = Buffer.alloc(uploadBytes, 0x41);

  for (let i = 0; i < safeRounds; i++) {
    if (signal && signal.aborted) break;

    const dlAc = new AbortController();
    const dlTimer = setTimeout(() => dlAc.abort(), 6500);
    const onAbortDl = () => dlAc.abort();
    if (signal) signal.addEventListener('abort', onAbortDl, { once: true });
    try {
      const t0 = performance.now();
      const r = await fetchImpl(`https://speed.cloudflare.com/__down?bytes=${downloadBytes}&r=${i}`, { signal: dlAc.signal });
      if (r.ok) {
        const buf = await r.arrayBuffer();
        const sec = Math.max(0.05, (performance.now() - t0) / 1000);
        downloadTrials.push(roundNum((buf.byteLength * 8) / sec / 1e6, 2));
      }
    } catch (e) {} finally {
      clearTimeout(dlTimer);
      if (signal) signal.removeEventListener('abort', onAbortDl);
    }

    if (signal && signal.aborted) break;

    const ulAc = new AbortController();
    const ulTimer = setTimeout(() => ulAc.abort(), 6500);
    const onAbortUl = () => ulAc.abort();
    if (signal) signal.addEventListener('abort', onAbortUl, { once: true });
    try {
      const t0 = performance.now();
      const r = await fetchImpl('https://speed.cloudflare.com/__up', { method: 'POST', body: uploadPayload, signal: ulAc.signal });
      if (r.ok) {
        const sec = Math.max(0.05, (performance.now() - t0) / 1000);
        uploadTrials.push(roundNum((uploadPayload.byteLength * 8) / sec / 1e6, 2));
      }
    } catch (e) {} finally {
      clearTimeout(ulTimer);
      if (signal) signal.removeEventListener('abort', onAbortUl);
    }
  }

  return {
    provider: 'speed.cloudflare.com',
    roundsAttempted: safeRounds,
    aggregation: 'median',
    downloadMbps: roundNum(median(downloadTrials), 2),
    uploadMbps: roundNum(median(uploadTrials), 2),
    downloadTrials,
    uploadTrials,
    downloadRange: downloadTrials.length ? [Math.min(...downloadTrials), Math.max(...downloadTrials)] : null,
    uploadRange: uploadTrials.length ? [Math.min(...uploadTrials), Math.max(...uploadTrials)] : null
  };
}

async function detectDefaultGateway(signal, registerChild, cmdRunner = runCmd) {
  const plat = os.platform();
  if (plat === 'win32') {
    const res = await cmdRunner('ipconfig', [], { timeout: 4000, signal, registerChild });
    const matches = [...res.stdout.matchAll(/Default Gateway[.\s]*:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})/gi)];
    if (matches.length) return matches[0][1];
  } else if (plat === 'linux') {
    const res = await cmdRunner('ip', ['route', 'show', 'default'], { timeout: 3000, signal, registerChild });
    const m = res.stdout.match(/default\s+via\s+([0-9]{1,3}(?:\.[0-9]{1,3}){3})/i);
    if (m) return m[1];
  } else if (plat === 'darwin') {
    const res = await cmdRunner('route', ['-n', 'get', 'default'], { timeout: 3000, signal, registerChild });
    const m = res.stdout.match(/gateway:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})/i);
    if (m) return m[1];
  }
  return '';
}

async function countNearbyNetworksWindows(signal, registerChild, cmdRunner = runCmd) {
  if (os.platform() !== 'win32') return null;
  const res = await cmdRunner('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], { timeout: 5000, signal, registerChild });
  if (!res.ok) return null;
  const bssids = (res.stdout.match(/^\s*BSSID\s+\d+\s*:/gm) || []).length;
  const channels = [...res.stdout.matchAll(/^\s*Channel\s*:\s*(\d+)/gm)].map(m => Number(m[1]));
  return { visibleAccessPoints: bssids, channels };
}

async function runNetworkDiagnostics({
  signal,
  registerChild,
  fetchImpl = fetch,
  dnsLookupFn = null,
  cmdRunner = runCmd,
  pingRounds = 2,
  pingsPerRound = 4,
  dnsRounds = 2,
  speedRounds = 3
} = {}) {
  const plat = os.platform();
  const ifaces = os.networkInterfaces();
  const activeIfaces = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of (list || [])) {
      if (!info.internal && info.family === 'IPv4') {
        activeIfaces.push({ name, address: info.address, netmask: info.netmask });
      }
    }
  }

  let wifi = { connected: false, state: 'N/A', ssid: '-', band: '-', channel: null, rxMbps: null, txMbps: null, signalPct: 0 };
  if (plat === 'win32') {
    const w = await cmdRunner('netsh', ['wlan', 'show', 'interfaces'], { timeout: 5000, signal, registerChild });
    if (w.ok) wifi = parseWifiWindows(w.stdout);
  }

  const gateway = await detectDefaultGateway(signal, registerChild, cmdRunner);
  const [gatewayPing, internetPing, dnsMetrics, nearby, internetSpeed] = await Promise.all([
    gateway
      ? runRepeatedPing(gateway, { rounds: pingRounds, countPerRound: pingsPerRound, signal, registerChild, cmdRunner })
      : Promise.resolve({ host: '-', rounds: 0, reachable: false, packetLossPct: 100, avgMs: null, medianMs: null, p95Ms: null, jitterMs: null, sampleCount: 0, samples: [] }),
    runRepeatedPing('1.1.1.1', { rounds: pingRounds, countPerRound: pingsPerRound, signal, registerChild, cmdRunner }),
    measureDnsResolution({ rounds: dnsRounds, signal, dnsLookupFn }),
    countNearbyNetworksWindows(signal, registerChild, cmdRunner),
    measureInternetSpeed({ rounds: speedRounds, signal, fetchImpl })
  ]);

  let interferenceRisk = 'Rendah';
  const notes = [];
  if (wifi.connected && wifi.signalPct > 0 && wifi.signalPct < 60) {
    interferenceRisk = 'Tinggi';
    notes.push(`Sinyal Wi-Fi lemah (${wifi.signalPct}%). Dekatkan perangkat ke router atau pindah ke band 5 GHz.`);
  }
  if (nearby && wifi.channel) {
    const sameChannel = nearby.channels.filter(c => c === wifi.channel).length;
    if (sameChannel >= 4) {
      interferenceRisk = 'Tinggi';
      notes.push(`Terdapat ${sameChannel} access point di channel ${wifi.channel} (potensi interferensi tinggi).`);
    } else if (sameChannel >= 2) {
      if (interferenceRisk === 'Rendah') interferenceRisk = 'Sedang';
      notes.push(`Ada ${sameChannel} AP berbagi channel ${wifi.channel}.`);
    }
  }
  if (gatewayPing.packetLossPct > 0 && gateway) {
    notes.push(`Packet loss ke gateway (${gateway}) sebesar ${gatewayPing.packetLossPct}%.`);
  }
  if (!internetPing.reachable) {
    notes.push('Internet (1.1.1.1) tidak terjangkau — perangkat dalam kondisi offline atau diblokir firewall.');
  }
  if (dnsMetrics.failedCount > 0) {
    notes.push(`Resolusi DNS mengalami ${dnsMetrics.failedCount}/${dnsMetrics.totalAttempts} kegagalan.`);
  } else if (dnsMetrics.medianMs != null && dnsMetrics.medianMs > 120) {
    notes.push(`Resolusi DNS lambat (median ${dnsMetrics.medianMs} ms, maks ${dnsMetrics.maxMs} ms).`);
  }

  const recommendations = [];
  if (wifi.connected && wifi.band && wifi.band.includes('2.4')) {
    recommendations.push({
      id: 'switch-5ghz',
      priority: 'medium',
      automated: false,
      title: 'Pindah ke Band 5 GHz (Manual)',
      reason: `Saat ini terhubung di 2.4 GHz (Ch ${wifi.channel || '-'}, ${wifi.rxMbps || '-'} Mbps). Band 5 GHz mengurangi interferensi dan menaikkan throughput.`
    });
  }
  if (wifi.connected && wifi.signalPct > 0 && wifi.signalPct < 65) {
    recommendations.push({
      id: 'improve-signal',
      priority: 'high',
      automated: false,
      title: 'Perbaiki Posisi / Sinyal Wi-Fi',
      reason: `Sinyal Wi-Fi ${wifi.signalPct}% tergolong lemah.`
    });
  }
  if (gatewayPing.packetLossPct > 0 && gateway) {
    recommendations.push({
      id: 'check-local-link',
      priority: 'high',
      automated: false,
      title: 'Periksa Kabel/Wi-Fi Lokal ke Router',
      reason: `Packet loss lokal ke gateway (${gateway}) sebesar ${gatewayPing.packetLossPct}%. Masalah terjadi di link lokal, bukan cache DNS.`
    });
  }

  // Recommend flush_dns ONLY when DNS resolution itself actually exhibits failures or high latency!
  // NEVER assume flush_dns increases download/upload bandwidth.
  const dnsNeedsRefresh = dnsMetrics.failedCount > 0 ||
    (dnsMetrics.medianMs != null && dnsMetrics.medianMs > 120) ||
    (dnsMetrics.maxMs != null && dnsMetrics.maxMs > 300);

  if (dnsNeedsRefresh) {
    recommendations.push({
      id: 'flush_dns',
      priority: dnsMetrics.failedCount > 0 ? 'high' : 'medium',
      automated: true,
      action: 'flush_dns',
      title: 'Segarkan Cache DNS Lokal (ipconfig /flushdns)',
      reason: `Terdeteksi kendala DNS (gagal ${dnsMetrics.failedCount}/${dnsMetrics.totalAttempts}, median ${dnsMetrics.medianMs ?? 'N/A'} ms). Catatan jujur: flush DNS hanya membersihkan cache domain lokal yang usang/macet dan TIDAK otomatis meningkatkan kecepatan bandwidth internet.`
    });
  }

  const data = {
    readOnly: true,
    measurementMethod: `Repeated median (${speedRounds}x speed, ${pingRounds}x${pingsPerRound} ping, ${dnsRounds}x DNS)`,
    dnsFlushDoesNotIncreaseBandwidth: true,
    activeInterfaces: activeIfaces,
    wifi,
    wifiLinkSpeed: { rxMbps: wifi.rxMbps, txMbps: wifi.txMbps, note: 'Kecepatan link lokal Wi-Fi ke router (bukan kecepatan internet).' },
    internetSpeed,
    dns: dnsMetrics,
    gateway: gateway || '-',
    gatewayPing,
    internetPing,
    nearbyAccessPoints: nearby ? nearby.visibleAccessPoints : null,
    interferenceRisk,
    recommendations,
    notes
  };

  const output = [
    `Wi-Fi Link: ${wifi.connected ? `${wifi.ssid} (${wifi.signalPct}%, ${wifi.band}, Ch ${wifi.channel || '-'}, Link ${wifi.rxMbps || '-'}/${wifi.txMbps || '-'} Mbps)` : 'Ethernet / Non-Wi-Fi'}`,
    `Internet Speed (Median ${internetSpeed.downloadTrials.length}/${internetSpeed.roundsAttempted}x): Down ${internetSpeed.downloadMbps ?? 'N/A'} Mbps · Up ${internetSpeed.uploadMbps ?? 'N/A'} Mbps`,
    `DNS Lookup (${dnsMetrics.successCount}/${dnsMetrics.totalAttempts}x): Median ${dnsMetrics.medianMs ?? 'N/A'} ms · Maks ${dnsMetrics.maxMs ?? 'N/A'} ms`,
    `Ping 1.1.1.1 (${internetPing.sampleCount} sampel): Median ${internetPing.medianMs ?? 'N/A'} ms · p95 ${internetPing.p95Ms ?? 'N/A'} ms · Jitter ${internetPing.jitterMs ?? 'N/A'} ms · Loss ${internetPing.packetLossPct}%`,
    `Gateway: ${data.gateway} (${gatewayPing.medianMs != null ? gatewayPing.medianMs + ' ms' : 'N/A'}, loss ${gatewayPing.packetLossPct}%)`,
    `Interferensi: ${interferenceRisk}`
  ].join(' | ');

  return { ok: true, tool: 'network.diagnostics', output, data };
}

function evaluateBeforeAfter(before, after) {
  const bDl = before.data.internetSpeed.downloadMbps;
  const aDl = after.data.internetSpeed.downloadMbps;
  const bUl = before.data.internetSpeed.uploadMbps;
  const aUl = after.data.internetSpeed.uploadMbps;
  const bPing = before.data.internetPing.medianMs ?? before.data.internetPing.avgMs;
  const aPing = after.data.internetPing.medianMs ?? after.data.internetPing.avgMs;
  const bDns = before.data.dns.medianMs;
  const aDns = after.data.dns.medianMs;

  const dlDelta = (bDl != null && aDl != null) ? roundNum(aDl - bDl, 2) : null;
  const dlPct = (bDl != null && bDl > 0 && aDl != null) ? roundNum(((aDl - bDl) / bDl) * 100, 1) : null;
  const ulDelta = (bUl != null && aUl != null) ? roundNum(aUl - bUl, 2) : null;
  const pingDelta = (bPing != null && aPing != null) ? roundNum(aPing - bPing, 1) : null;
  const jitterDelta = (before.data.internetPing.jitterMs != null && after.data.internetPing.jitterMs != null)
    ? roundNum(after.data.internetPing.jitterMs - before.data.internetPing.jitterMs, 1) : null;
  const dnsDelta = (bDns != null && aDns != null) ? roundNum(aDns - bDns, 1) : null;
  const lossDelta = roundNum(after.data.internetPing.packetLossPct - before.data.internetPing.packetLossPct, 1);

  // Honest statistical thresholds: ignore minor fluctuations inside normal variance!
  const dnsImproved = (after.data.dns.failedCount < before.data.dns.failedCount) || (dnsDelta != null && dnsDelta <= -15);
  const dnsRegressed = (after.data.dns.failedCount > before.data.dns.failedCount) || (dnsDelta != null && dnsDelta >= 25);
  const speedWithinNoise = dlPct == null || Math.abs(dlPct) < 10;
  const pingWithinNoise = pingDelta == null || Math.abs(pingDelta) < 5;

  let verdict = 'no_significant_change';
  let explanation = '';

  if (dnsImproved) {
    verdict = 'dns_improved';
    explanation = `Resolusi DNS membaik (delta ${dnsDelta ?? 0} ms, gagal ${before.data.dns.failedCount}→${after.data.dns.failedCount}).`;
  } else if (dnsRegressed) {
    verdict = 'dns_slower_cold_cache';
    explanation = `Resolusi DNS sedikit lebih lambat sementara (+${dnsDelta ?? 0} ms) — normal sesaat setelah cache DNS dikosongkan karena domain di-resolve ulang dari server DNS.`;
  } else {
    verdict = 'no_significant_change';
    explanation = 'Tidak ada perubahan signifikan di luar fluktuasi normal jaringan.';
  }

  const bandwidthNote = speedWithinNoise
    ? 'Perubahan kecepatan download/upload berada dalam rentang fluktuasi normal (±10%). Flush DNS tidak menambah kapasitas bandwidth ISP.'
    : `Selisih median download ${dlDelta >= 0 ? '+' : ''}${dlDelta} Mbps (${dlPct >= 0 ? '+' : ''}${dlPct}%) tercatat, namun variasi ini umumnya dipengaruhi kepadatan jalur ISP/CDN, bukan semata-mata efek flush DNS.`;

  return {
    delta: {
      downloadMbps: dlDelta,
      downloadPct: dlPct,
      uploadMbps: ulDelta,
      internetMs: pingDelta,
      jitterMs: jitterDelta,
      dnsMedianMs: dnsDelta,
      lossPct: lossDelta
    },
    assessment: {
      verdict,
      dnsImproved,
      speedWithinNormalNoise: speedWithinNoise,
      pingWithinNormalNoise: pingWithinNoise,
      flushDnsBoostsBandwidth: false,
      explanation,
      bandwidthNote
    }
  };
}

/**
 * NOVA Network Optimizer (Approval-Gated, Repeated Before/After Measurement Comparison)
 * Only executes strictly safe local OS network actions (never modifies router settings).
 */
async function runNetworkOptimize(args = {}, {
  signal,
  registerChild,
  fetchImpl = fetch,
  dnsLookupFn = null,
  cmdRunner = runCmd,
  pingRounds = 2,
  pingsPerRound = 4,
  dnsRounds = 2,
  speedRounds = 3,
  settleMs = 800
} = {}) {
  const action = String(args.action || 'flush_dns').toLowerCase().trim();
  const ALLOWED_OPTIMIZE = new Set(['flush_dns']);
  if (!ALLOWED_OPTIMIZE.has(action)) {
    throw new Error('Aksi optimasi jaringan tidak diizinkan (didukung: flush_dns). Perubahan router otomatis dilarang.');
  }

  const diagOpts = { signal, registerChild, fetchImpl, dnsLookupFn, cmdRunner, pingRounds, pingsPerRound, dnsRounds, speedRounds };

  // 1. Repeated BEFORE measurements
  const before = await runNetworkDiagnostics(diagOpts);

  // 2. Execute approved safe local OS action
  let actionDetail = '';
  let executedOnOs = false;
  if (action === 'flush_dns') {
    if (os.platform() === 'win32') {
      const res = await cmdRunner('ipconfig', ['/flushdns'], { timeout: 6000, signal, registerChild });
      if (!res.ok) throw new Error('ipconfig /flushdns gagal: ' + (res.error || res.stderr));
      executedOnOs = true;
      actionDetail = 'DNS Resolver Cache Windows berhasil dibersihkan (ipconfig /flushdns).';
    } else if (os.platform() === 'darwin') {
      actionDetail = 'macOS memerlukan izin administrator manual (dscacheutil -flushcache); dilewati secara aman tanpa elevasi otomatis.';
    } else {
      const res = await cmdRunner('resolvectl', ['flush-caches'], { timeout: 4000, signal, registerChild });
      if (res.ok) {
        executedOnOs = true;
        actionDetail = 'DNS cache systemd-resolved berhasil dibersihkan (resolvectl flush-caches).';
      } else {
        actionDetail = 'Platform Linux tanpa systemd-resolved aktif: tidak ada cache DNS OS lokal yang perlu dibersihkan (dilewati secara aman).';
      }
    }
  }

  if (settleMs > 0 && !(signal && signal.aborted)) {
    await new Promise(r => setTimeout(r, Math.min(3000, settleMs)));
  }

  // 3. Repeated AFTER measurements
  const after = await runNetworkDiagnostics(diagOpts);

  const { delta, assessment } = evaluateBeforeAfter(before, after);

  const comparison = {
    measurementMethod: before.data.measurementMethod,
    before: {
      wifiLinkRxMbps: before.data.wifi.rxMbps,
      internetDownloadMbps: before.data.internetSpeed.downloadMbps,
      downloadTrials: before.data.internetSpeed.downloadTrials,
      internetUploadMbps: before.data.internetSpeed.uploadMbps,
      uploadTrials: before.data.internetSpeed.uploadTrials,
      dnsMedianMs: before.data.dns.medianMs,
      dnsFailedCount: before.data.dns.failedCount,
      gatewayAvgMs: before.data.gatewayPing.medianMs,
      internetAvgMs: before.data.internetPing.medianMs,
      internetP95Ms: before.data.internetPing.p95Ms,
      internetJitterMs: before.data.internetPing.jitterMs,
      internetLossPct: before.data.internetPing.packetLossPct
    },
    after: {
      wifiLinkRxMbps: after.data.wifi.rxMbps,
      internetDownloadMbps: after.data.internetSpeed.downloadMbps,
      downloadTrials: after.data.internetSpeed.downloadTrials,
      internetUploadMbps: after.data.internetSpeed.uploadMbps,
      uploadTrials: after.data.internetSpeed.uploadTrials,
      dnsMedianMs: after.data.dns.medianMs,
      dnsFailedCount: after.data.dns.failedCount,
      gatewayAvgMs: after.data.gatewayPing.medianMs,
      internetAvgMs: after.data.internetPing.medianMs,
      internetP95Ms: after.data.internetPing.p95Ms,
      internetJitterMs: after.data.internetPing.jitterMs,
      internetLossPct: after.data.internetPing.packetLossPct
    },
    delta,
    assessment
  };

  const output = [
    `Optimasi: ${actionDetail}`,
    `Metode Ukur: ${comparison.measurementMethod}`,
    `Sebelum: Down ${comparison.before.internetDownloadMbps ?? 'N/A'} Mbps · Up ${comparison.before.internetUploadMbps ?? 'N/A'} Mbps · DNS ${comparison.before.dnsMedianMs ?? 'N/A'} ms · Ping ${comparison.before.internetAvgMs ?? 'N/A'} ms (p95 ${comparison.before.internetP95Ms ?? 'N/A'} ms) · Jitter ${comparison.before.internetJitterMs ?? 'N/A'} ms · Loss ${comparison.before.internetLossPct}%`,
    `Sesudah: Down ${comparison.after.internetDownloadMbps ?? 'N/A'} Mbps · Up ${comparison.after.internetUploadMbps ?? 'N/A'} Mbps · DNS ${comparison.after.dnsMedianMs ?? 'N/A'} ms · Ping ${comparison.after.internetAvgMs ?? 'N/A'} ms (p95 ${comparison.after.internetP95Ms ?? 'N/A'} ms) · Jitter ${comparison.after.internetJitterMs ?? 'N/A'} ms · Loss ${comparison.after.internetLossPct}%`,
    `Penilaian Jujur (${assessment.verdict}): ${assessment.explanation} ${assessment.bandwidthNote}`
  ].join('\n');

  return { ok: true, tool: 'network.optimize', output, data: { action, executedOnOs, actionDetail, comparison } };
}

module.exports = {
  median,
  percentile,
  computeJitter,
  parseWifiWindows,
  parsePingWindows,
  runRepeatedPing,
  measureDnsResolution,
  measureInternetSpeed,
  evaluateBeforeAfter,
  runNetworkDiagnostics,
  runNetworkOptimize
};
