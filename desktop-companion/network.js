'use strict';

/**
 * NOVA Network Diagnostic (Strictly Read-Only)
 * Inspects local Wi-Fi link, SSID, signal %, link speed, channel/interference risk,
 * default gateway, ping latency, and packet loss.
 * NEVER modifies router settings, DNS, firewall, or network interfaces.
 */

const os = require('os');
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
  const lossMatch = raw.match(/\((\d+)%\s*loss\)/i) || raw.match(/(\d+)%\s*packet loss/i);
  const avgMatch = raw.match(/Average\s*=\s*(\d+)\s*ms/i) || raw.match(/min\/avg\/max.*?=\s*[\d.]+\/([\d.]+)/i);
  const minMatch = raw.match(/Minimum\s*=\s*(\d+)\s*ms/i);
  const maxMatch = raw.match(/Maximum\s*=\s*(\d+)\s*ms/i);
  return {
    reachable: Boolean(avgMatch) && Number(lossMatch ? lossMatch[1] : 0) < 100,
    packetLossPct: lossMatch ? Number(lossMatch[1]) : 100,
    avgMs: avgMatch ? Number(avgMatch[1]) : null,
    minMs: minMatch ? Number(minMatch[1]) : null,
    maxMs: maxMatch ? Number(maxMatch[1]) : null
  };
}

async function detectDefaultGateway(signal) {
  if (os.platform() === 'win32') {
    const res = await runCmd('ipconfig', [], { timeout: 4000, signal });
    const matches = [...res.stdout.matchAll(/Default Gateway[.\s]*:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})/gi)];
    if (matches.length) return matches[0][1];
  }
  return '';
}

async function countNearbyNetworksWindows(signal) {
  if (os.platform() !== 'win32') return null;
  const res = await runCmd('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], { timeout: 5000, signal });
  if (!res.ok) return null;
  const bssids = (res.stdout.match(/^\s*BSSID\s+\d+\s*:/gm) || []).length;
  const channels = [...res.stdout.matchAll(/^\s*Channel\s*:\s*(\d+)/gm)].map(m => Number(m[1]));
  return { visibleAccessPoints: bssids, channels };
}

async function runNetworkDiagnostics({ signal } = {}) {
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
    const w = await runCmd('netsh', ['wlan', 'show', 'interfaces'], { timeout: 5000, signal });
    if (w.ok) wifi = parseWifiWindows(w.stdout);
  }

  const gateway = await detectDefaultGateway(signal);
  const pingCountFlag = plat === 'win32' ? '-n' : '-c';
  const [gwPingRaw, internetPingRaw, nearby] = await Promise.all([
    gateway ? runCmd('ping', [pingCountFlag, '3', '-w', '1200', gateway], { timeout: 7000, signal }) : Promise.resolve({ stdout: '' }),
    runCmd('ping', [pingCountFlag, '3', '-w', '1200', '1.1.1.1'], { timeout: 7000, signal }),
    countNearbyNetworksWindows(signal)
  ]);

  const gatewayPing = gateway ? parsePingWindows(gwPingRaw.stdout) : { reachable: false, packetLossPct: 100, avgMs: null };
  const internetPing = parsePingWindows(internetPingRaw.stdout);

  // Interference & health risk assessment (read-only analysis)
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
  if (gatewayPing.packetLossPct > 0) {
    notes.push(`Packet loss ke gateway (${gateway}) sebesar ${gatewayPing.packetLossPct}%.`);
  }
  if (!internetPing.reachable) {
    notes.push('Internet (1.1.1.1) tidak terjangkau — perangkat dalam kondisi offline atau diblokir firewall.');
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
  if (gatewayPing.packetLossPct > 0 || (internetPing.avgMs != null && internetPing.avgMs > 35) || true) {
    recommendations.push({
      id: 'flush_dns',
      priority: (gatewayPing.packetLossPct > 0 || (internetPing.avgMs || 0) > 35) ? 'high' : 'low',
      automated: true,
      action: 'flush_dns',
      title: 'Bersihkan Cache DNS Lokal (ipconfig /flushdns)',
      reason: 'Menyegarkan cache DNS OS Windows secara aman (membutuhkan persetujuan pengguna, tidak mengubah konfigurasi router).'
    });
  }

  const data = {
    readOnly: true,
    activeInterfaces: activeIfaces,
    wifi,
    gateway: gateway || '-',
    gatewayPing,
    internetPing,
    nearbyAccessPoints: nearby ? nearby.visibleAccessPoints : null,
    interferenceRisk,
    recommendations,
    notes
  };

  const output = [
    `Wi-Fi: ${wifi.connected ? `${wifi.ssid} (${wifi.signalPct}%, ${wifi.band}, Ch ${wifi.channel || '-'}, ${wifi.rxMbps || '-'} Mbps)` : 'Tidak terhubung / Ethernet'}`,
    `Gateway: ${data.gateway} (${gatewayPing.avgMs != null ? gatewayPing.avgMs + ' ms' : 'N/A'}, loss ${gatewayPing.packetLossPct}%)`,
    `Internet (1.1.1.1): ${internetPing.reachable ? `${internetPing.avgMs} ms, loss ${internetPing.packetLossPct}%` : 'Offline / tidak terjangkau'}`,
    `Risiko Interferensi: ${interferenceRisk}`
  ].join(' | ');

  return { ok: true, tool: 'network.diagnostics', output, data };
}

/**
 * NOVA Network Optimizer (Approval-Gated, Before/After Measurement Comparison)
 * Only executes strictly safe local OS network actions (never modifies router settings).
 */
async function runNetworkOptimize(args = {}, { signal, registerChild } = {}) {
  const action = String(args.action || 'flush_dns').toLowerCase().trim();
  const ALLOWED_OPTIMIZE = new Set(['flush_dns']);
  if (!ALLOWED_OPTIMIZE.has(action)) {
    throw new Error('Aksi optimasi jaringan tidak diizinkan (didukung: flush_dns). Perubahan router otomatis dilarang.');
  }

  // 1. Measure BEFORE
  const before = await runNetworkDiagnostics({ signal });

  // 2. Execute approved safe OS action
  let actionDetail = '';
  if (action === 'flush_dns') {
    if (os.platform() === 'win32') {
      const res = await runCmd('ipconfig', ['/flushdns'], { timeout: 6000, signal, registerChild });
      if (!res.ok) throw new Error('ipconfig /flushdns gagal: ' + (res.error || res.stderr));
      actionDetail = 'DNS Resolver Cache Windows berhasil dibersihkan.';
    } else {
      actionDetail = 'Platform non-Windows: simulasi flush DNS dilewati secara aman.';
    }
  }

  // 3. Measure AFTER
  const after = await runNetworkDiagnostics({ signal });

  const comparison = {
    before: {
      signalPct: before.data.wifi.signalPct,
      gatewayAvgMs: before.data.gatewayPing.avgMs,
      internetAvgMs: before.data.internetPing.avgMs,
      internetLossPct: before.data.internetPing.packetLossPct
    },
    after: {
      signalPct: after.data.wifi.signalPct,
      gatewayAvgMs: after.data.gatewayPing.avgMs,
      internetAvgMs: after.data.internetPing.avgMs,
      internetLossPct: after.data.internetPing.packetLossPct
    },
    delta: {
      internetMs: (before.data.internetPing.avgMs != null && after.data.internetPing.avgMs != null)
        ? (after.data.internetPing.avgMs - before.data.internetPing.avgMs)
        : null,
      lossPct: after.data.internetPing.packetLossPct - before.data.internetPing.packetLossPct
    }
  };

  const output = [
    `Optimasi: ${actionDetail}`,
    `Sebelum: Internet ${comparison.before.internetAvgMs ?? 'N/A'} ms (loss ${comparison.before.internetLossPct}%)`,
    `Sesudah: Internet ${comparison.after.internetAvgMs ?? 'N/A'} ms (loss ${comparison.after.internetLossPct}%)`,
    `Selisih Latency: ${comparison.delta.internetMs != null ? (comparison.delta.internetMs > 0 ? '+' : '') + comparison.delta.internetMs + ' ms' : 'N/A'}`
  ].join(' | ');

  return { ok: true, tool: 'network.optimize', output, data: { action, actionDetail, comparison } };
}

module.exports = {
  runNetworkDiagnostics,
  runNetworkOptimize,
  parseWifiWindows,
  parsePingWindows
};
