#!/usr/bin/env node
'use strict';

/**
 * NOVA AI — Hardware-Aware Ollama Auto-Configuration & Offline Verification
 * Inspects local RAM, CPU cores, and GPU presence, recommends the safest fast model
 * for daily offline use, pulls it if requested, updates ~/.nova-companion/config.json,
 * and runs a strict offline localhost-only inference test.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { probeOllama, runOllamaChat } = require('./tools');

function detectHardwareProfile() {
  const totalMemGB = Number((os.totalmem() / (1024 ** 3)).toFixed(1));
  const freeMemGB = Number((os.freemem() / (1024 ** 3)).toFixed(1));
  const cpus = os.cpus() || [];
  const cpuCores = cpus.length || 1;
  const cpuModel = cpus[0]?.model || 'Unknown CPU';

  let gpuName = '';
  let hasDiscreteGpu = false;
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (out) {
      gpuName = out.split(/\r?\n/)[0].trim();
      hasDiscreteGpu = true;
    }
  } catch (e) {}

  let freeStorageGB = null;
  let totalStorageGB = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const rootDrive = os.platform() === 'win32' ? (process.env.SystemDrive || 'C:') + '\\' : '/';
      const st = fs.statfsSync(rootDrive);
      totalStorageGB = Number(((st.blocks * st.bsize) / (1024 ** 3)).toFixed(1));
      freeStorageGB = Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(1));
    }
  } catch (e) {}

  let recommendedModel = 'qwen2.5:1.5b';
  let tier = 'balanced-cpu';
  let rationale = '';

  if (totalMemGB < 6 || (freeStorageGB !== null && freeStorageGB < 4)) {
    recommendedModel = 'qwen2.5:0.5b';
    tier = 'ultra-light';
    rationale = `RAM ${totalMemGB} GB / Storage bebas ${freeStorageGB ?? '?'} GB terbatas — pilih qwen2.5:0.5b (~400 MB) agar laptop tetap responsif.`;
  } else if (totalMemGB < 12 || (!hasDiscreteGpu && cpuCores <= 4)) {
    recommendedModel = 'qwen2.5:1.5b';
    tier = 'cpu-laptop-optimal';
    rationale = `RAM ${totalMemGB} GB, ${cpuCores} core CPU${hasDiscreteGpu ? '' : ' (CPU-only)'}, Storage bebas ${freeStorageGB ?? '?'} GB — qwen2.5:1.5b (~1.0 GB) cepat untuk bahasa Indonesia, ringkas, dan tidak membebani RAM.`;
  } else if (totalMemGB < 20 && !hasDiscreteGpu) {
    recommendedModel = 'qwen2.5:3b';
    tier = 'cpu-mid';
    rationale = `RAM ${totalMemGB} GB dengan ${cpuCores} core CPU, Storage bebas ${freeStorageGB ?? '?'} GB — qwen2.5:3b (~1.9 GB) seimbang antara kualitas dan kecepatan.`;
  } else {
    recommendedModel = 'gemma3:4b';
    tier = 'high-capacity';
    rationale = `RAM ${totalMemGB} GB${hasDiscreteGpu ? ' + GPU ' + gpuName : ''}, Storage bebas ${freeStorageGB ?? '?'} GB — mampu menjalankan gemma3:4b (~3.3 GB) dengan lancar.`;
  }

  return {
    platform: os.platform(),
    arch: os.arch(),
    cpuModel,
    cpuCores,
    totalMemGB,
    freeMemGB,
    totalStorageGB,
    freeStorageGB,
    hasDiscreteGpu,
    gpuName: gpuName || 'Tidak terdeteksi (CPU mode)',
    tier,
    recommendedModel,
    fallbackModel: 'qwen2.5:0.5b',
    rationale
  };
}

function findOllamaBinary() {
  const candidates = os.platform() === 'win32'
    ? ['ollama.exe', path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe')]
    : ['ollama', '/usr/local/bin/ollama', '/usr/bin/ollama', path.join(os.homedir(), '.local', 'bin', 'ollama')];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 3000 });
      return bin;
    } catch (e) {}
  }
  return null;
}

function updateCompanionConfig(modelName, stateDir = path.join(os.homedir(), '.nova-companion')) {
  fs.mkdirSync(stateDir, { recursive: true });
  const configPath = path.join(stateDir, 'config.json');
  let cfg = {
    allowedDirs: [path.join(os.homedir(), 'Documents', 'NovaWorkspace')],
    allowedOrigins: ['https://novaai-web-omega.vercel.app', 'http://localhost', 'http://127.0.0.1'],
    ollamaUrl: 'http://127.0.0.1:11434',
    defaultOllamaModel: modelName,
    pilotEnabled: false
  };
  if (fs.existsSync(configPath)) {
    try {
      cfg = { ...cfg, ...JSON.parse(fs.readFileSync(configPath, 'utf8')), defaultOllamaModel: modelName };
    } catch (e) {}
  }
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  return configPath;
}

async function ensureOllamaServing(bin, ollamaUrl = 'http://127.0.0.1:11434') {
  let status = await probeOllama(ollamaUrl);
  if (status.running) return status;
  const child = spawn(bin, ['serve'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11434' }
  });
  child.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 500));
    status = await probeOllama(ollamaUrl);
    if (status.running) return status;
  }
  throw new Error('Ollama daemon tidak merespons di ' + ollamaUrl + ' setelah 10 detik.');
}

async function runSetup({ pull = true, testOffline = true, customModel = '' } = {}) {
  const hw = detectHardwareProfile();
  const targetModel = String(customModel || hw.recommendedModel).trim();
  console.log('=== NOVA AI — Hardware & Ollama Auto-Setup ===');
  console.log(`OS/Arch : ${hw.platform} (${hw.arch})`);
  console.log(`CPU     : ${hw.cpuModel} (${hw.cpuCores} cores)`);
  console.log(`RAM     : ${hw.freeMemGB} GB bebas / ${hw.totalMemGB} GB total`);
  console.log(`GPU     : ${hw.gpuName}`);
  console.log(`Model   : ${targetModel} (${hw.tier})`);
  console.log(`Alasan  : ${hw.rationale}`);

  const bin = findOllamaBinary();
  if (!bin) {
    console.log('\n[!] Ollama belum terpasang di perangkat ini.');
    if (os.platform() === 'win32') {
      console.log('    Instal di Windows: winget install Ollama.Ollama  (atau unduh https://ollama.com/download/windows)');
    } else if (os.platform() === 'darwin') {
      console.log('    Instal di macOS: brew install ollama  (atau unduh https://ollama.com/download/mac)');
    } else {
      console.log('    Instal di Linux: curl -fsSL https://ollama.com/install.sh | sh');
    }
    return { ok: false, hw, installed: false };
  }

  console.log(`\n[+] Binary Ollama ditemukan: ${bin}`);
  let status = await ensureOllamaServing(bin);
  console.log(`[+] Ollama aktif di ${status.url} (model saat ini: ${status.models.join(', ') || 'belum ada'})`);

  if (pull && !status.models.some(m => m === targetModel || m.startsWith(targetModel + ':'))) {
    console.log(`\n[*] Mengunduh model ${targetModel} ...`);
    execFileSync(bin, ['pull', targetModel], { stdio: 'inherit', timeout: 15 * 60 * 1000 });
    status = await probeOllama(status.url);
  }

  const cfgPath = updateCompanionConfig(targetModel);
  console.log(`[+] Konfigurasi tersimpan: defaultOllamaModel="${targetModel}" di ${cfgPath}`);

  let offlineTest = null;
  if (testOffline) {
    console.log('\n[*] Menjalankan uji inferensi lokal (127.0.0.1:11434, 0 traffic cloud)...');
    const localOnlyFetch = (url, opts) => {
      if (!String(url).startsWith('http://127.0.0.1:11434')) {
        throw new Error('BLOCKED_NON_LOCAL_REQUEST: ' + url);
      }
      return fetch(url, opts);
    };
    offlineTest = await runOllamaChat({
      model: targetModel,
      system: 'Kamu adalah NOVA AI mode offline. Jawab sangat singkat dalam 1 kalimat bahasa Indonesia.',
      prompt: 'Konfirmasi bahwa kamu aktif secara offline.'
    }, localOnlyFetch);
    console.log(`[PASS] Respons Ollama (${offlineTest.model}, ${offlineTest.ms} ms): ${offlineTest.text}`);
  }

  return { ok: true, hw, model: targetModel, configPath: cfgPath, offlineTest };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const noPull = args.includes('--no-pull');
  const noTest = args.includes('--no-test');
  const modelFlag = args.find(a => a.startsWith('--model='));
  const customModel = modelFlag ? modelFlag.slice('--model='.length) : '';
  runSetup({ pull: !noPull, testOffline: !noTest, customModel }).catch(err => {
    console.error('[ERROR]', err.message || err);
    process.exit(1);
  });
}

module.exports = { detectHardwareProfile, findOllamaBinary, updateCompanionConfig, runSetup };
