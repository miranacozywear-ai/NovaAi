(function () {
  'use strict';

  /**
   * NOVA AI — Autonomous Agent Hub, Dynamic Model Router, Desktop Companion Bridge,
   * Long-Term Memory Manager, Performance Dashboard & Security Controls.
   * Zero dummy buttons: every action connects to /api/agent or 127.0.0.1:47821 Companion.
   */

  const KEYS = {
    POLICY: 'nova_routing_policy_v1',
    MEMORY: 'nova_long_term_memory_v1',
    COMPANION_URL: 'nova_companion_url_v1',
    COMPANION_TOKEN_SESSION: 'nova_companion_token_session_v2',
    LEGACY_TOKEN_LOCAL: 'nova_companion_token_v1'
  };

  // Security hygiene: purge legacy tokens from BOTH localStorage AND sessionStorage!
  // Token lives strictly in private JS closure RAM only (mitigates storage-scraping XSS).
  try { localStorage.removeItem(KEYS.LEGACY_TOKEN_LOCAL); } catch (e) {}
  try { sessionStorage.removeItem(KEYS.COMPANION_TOKEN_SESSION); } catch (e) {}

  let _companionTokenMemory = '';

  const SESSION_ID = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : ('sess-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));

  const state = {
    open: false,
    tab: 'agent',
    policy: localStorage.getItem(KEYS.POLICY) || 'auto',
    companionUrl: localStorage.getItem(KEYS.COMPANION_URL) || 'http://127.0.0.1:47821',
    lnaPermission: 'unknown', // 'granted' | 'prompt' | 'denied' | 'revoked' | 'unsupported' | 'unknown'
    companionConnected: false,
    companionAutoConnect: false,
    pilotEnabled: false,
    localCompanionProxy: '',
    bridgeCsrf: '',
    manualDisconnected: false,
    companionHalted: false,
    diagnostics: null,
    toolRegistry: [],
    benchmarkResult: null,
    networkDiag: null,
    networkOptResult: null,
    authStatus: null,
    localStatus: null,
    schedules: [],
    audit: [],
    memories: loadMemories(),
    currentPlan: null,
    stepStates: {},
    evidence: [],
    finalReport: null,
    running: false,
    aborted: false
  };

  async function probeLocalNetworkPermission() {
    if (!navigator.permissions || typeof navigator.permissions.query !== 'function') {
      state.lnaPermission = 'unsupported';
      return state.lnaPermission;
    }
    try {
      const status = await navigator.permissions.query({ name: 'local-network-access' });
      const prev = state.lnaPermission;
      state.lnaPermission = (prev === 'granted' && status.state === 'denied') ? 'revoked' : status.state;
      status.onchange = () => {
        const wasGranted = state.lnaPermission === 'granted';
        state.lnaPermission = (wasGranted && status.state === 'denied') ? 'revoked' : status.state;
        if (state.lnaPermission === 'denied' || state.lnaPermission === 'revoked') {
          state.companionConnected = false;
          state.diagnostics = null;
          updateHeaderBadge();
        }
        if (state.open) renderHub();
      };
      return state.lnaPermission;
    } catch (e) {
      state.lnaPermission = 'unsupported';
      return state.lnaPermission;
    }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function loadMemories() {
    try {
      const arr = JSON.parse(localStorage.getItem(KEYS.MEMORY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveMemories() {
    localStorage.setItem(KEYS.MEMORY, JSON.stringify(state.memories));
    // Expose merged summary for main Nova AI chat memory injection
    window.NOVA_LONG_TERM_MEMORY = state.memories.map(m => m.text).join('\n').slice(0, 800);
  }
  saveMemories();

  async function apiAgent(payload) {
    const resp = await fetch('/api/agent', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json = await resp.json().catch(() => ({ ok: false, error: 'Respons server tidak valid.' }));
    if (!resp.ok || !json.ok) throw new Error(json.error || ('Permintaan agent gagal (HTTP ' + resp.status + ').'));
    return json.data;
  }

  async function refreshAuthStatus() {
    try {
      const resp = await fetch('/api/auth', { method: 'GET', credentials: 'same-origin' });
      const json = await resp.json().catch(() => null);
      if (resp.ok && json && json.ok) {
        state.authStatus = json;
        return json;
      }
    } catch (e) {}
    return state.authStatus;
  }

  async function refreshLocalStatus() {
    try {
      const host = String(window.location.hostname || '').toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost') return null;
      const resp = await fetch('/api/local-status', { method: 'GET', credentials: 'same-origin' });
      const json = await resp.json().catch(() => null);
      if (resp.ok && json && json.ok) {
        state.localStatus = json;
        if (json.localMode && json.companionProxyPath) {
          state.localCompanionProxy = String(json.companionProxyPath).replace(/\/+$/, '');
        }
        if (json.bridgeCsrf) {
          state.bridgeCsrf = String(json.bridgeCsrf);
        }
        return json;
      }
    } catch (e) {}
    return state.localStatus;
  }

  async function loginServerAuth(passcode) {
    const resp = await fetch('/api/auth', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'login', passcode: String(passcode || '') })
    });
    const json = await resp.json().catch(() => ({ ok: false, error: 'Respons login tidak valid.' }));
    if (!resp.ok || !json.ok) throw new Error(json.error || ('Login gagal (HTTP ' + resp.status + ').'));
    await refreshAuthStatus();
    return json;
  }

  async function logoutServerAuth() {
    const resp = await fetch('/api/auth', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'logout' })
    });
    const json = await resp.json().catch(() => ({ ok: false }));
    await refreshAuthStatus();
    return json;
  }

  async function apiCompanion(path, { method = 'GET', body = null, allowUnpaired = false } = {}) {
    const useLocalBridge = Boolean(state.localCompanionProxy && !state.manualDisconnected);
    if (!useLocalBridge && !allowUnpaired && !_companionTokenMemory && !state.companionAutoConnect) {
      throw new Error('Pairing Token Desktop Companion belum diisi.');
    }
    if (!useLocalBridge && (state.lnaPermission === 'denied' || state.lnaPermission === 'revoked')) {
      throw new Error('Izin Local Network Access ditolak/dicabut oleh browser. Aktifkan kembali di Pengaturan Situs browser.');
    }
    const url = useLocalBridge
      ? (state.localCompanionProxy + path)
      : (state.companionUrl.replace(/\/+$/, '') + path);
    const headers = {
      'X-Nova-Session': SESSION_ID,
      'X-Nova-User': state.authStatus?.userId || 'owner'
    };
    if (useLocalBridge && state.bridgeCsrf) {
      headers['X-Nova-Bridge-Csrf'] = state.bridgeCsrf;
    }
    if (!useLocalBridge && _companionTokenMemory) {
      headers['X-Nova-Token'] = _companionTokenMemory;
    }
    const opts = {
      method,
      credentials: useLocalBridge ? 'same-origin' : 'include',
      headers
    };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    let resp;
    try {
      resp = await fetch(url, opts);
      if (useLocalBridge && resp.status === 403) {
        await refreshLocalStatus();
        if (state.bridgeCsrf) {
          opts.headers['X-Nova-Bridge-Csrf'] = state.bridgeCsrf;
          resp = await fetch(url, opts);
        }
      }
    } catch (netErr) {
      await probeLocalNetworkPermission();
      if (state.lnaPermission === 'denied' || state.lnaPermission === 'revoked') {
        throw new Error('Browser memblokir akses jaringan lokal (Local Network Access: ' + state.lnaPermission + '). Izinkan di ikon gembok/Site Settings.');
      }
      throw new Error('Tidak dapat menjangkau Desktop Companion di ' + state.companionUrl + '. Pastikan service NOVA Desktop Companion berjalan dan izin Local Network Access diizinkan.');
    }
    const json = await resp.json().catch(() => ({ ok: false, error: 'Respons Companion tidak valid.' }));
    if (!resp.ok || !json.ok) throw new Error(json.error || ('Companion HTTP ' + resp.status));
    return json;
  }

  async function refreshCompanion(silent = true) {
    try {
      const useLocalBridge = Boolean(state.localCompanionProxy && !state.manualDisconnected);
      if (useLocalBridge) {
        // Local-first Desktop App: automatically authenticated via same-origin local server bridge (zero manual token!)
        state.companionAutoConnect = true;
      } else if (!_companionTokenMemory) {
        // Zero-friction auto-connect check via signed HttpOnly cookie (one-time pairing)
        const sess = await apiCompanion('/api/session', { allowUnpaired: true }).catch(() => null);
        if (!sess || !sess.authenticated) {
          state.companionConnected = false;
          state.companionAutoConnect = false;
          state.diagnostics = null;
          updateHeaderBadge();
          return false;
        }
        state.companionAutoConnect = sess.authMethod === 'httponly-cookie';
      } else {
        // Pair once to establish 30-day signed HttpOnly auto-connect session cookie
        const paired = await apiCompanion('/api/auth/pair', { method: 'POST', body: {} }).catch(() => null);
        if (paired && paired.autoConnectEnabled) {
          state.companionAutoConnect = true;
        }
      }
      const diag = await apiCompanion('/api/diagnostics');
      state.companionConnected = true;
      state.companionHalted = Boolean(diag.halted);
      state.pilotEnabled = Boolean(diag.pilotEnabled);
      state.diagnostics = diag.data;
      const [aud, sch, reg, mem] = await Promise.all([
        apiCompanion('/api/audit').catch(() => ({ data: [] })),
        apiCompanion('/api/schedules').catch(() => ({ data: [] })),
        apiCompanion('/api/tools/registry').catch(() => ({ data: [] })),
        apiCompanion('/api/memory').catch(() => ({ data: [] }))
      ]);
      state.audit = aud.data || [];
      state.schedules = sch.data || [];
      state.toolRegistry = reg.data || [];
      if (Array.isArray(mem.data) && mem.data.length) {
        // Merge OpenJarvis persistent BM25 memories into local memory list without duplicates
        const existingTexts = new Set(state.memories.map(m => m.text.toLowerCase()));
        for (const f of mem.data) {
          if (f.text && !existingTexts.has(f.text.toLowerCase())) {
            state.memories.unshift({ id: f.id, text: f.text, category: f.category || 'persistent', ts: f.createdAt || Date.now() });
            existingTexts.add(f.text.toLowerCase());
          }
        }
        saveMemories();
      }
      updateHeaderBadge();
      return true;
    } catch (e) {
      state.companionConnected = false;
      state.companionAutoConnect = false;
      state.diagnostics = null;
      updateHeaderBadge();
      if (!silent) throw e;
      return false;
    }
  }

  function updateHeaderBadge() {
    const dot = document.getElementById('novaAgentDot');
    const lbl = document.getElementById('novaAgentLbl');
    if (!dot || !lbl) return;
    dot.className = 'nova-agent-dot ' + (
      state.companionHalted ? 'halted' :
      state.running ? 'running' :
      state.companionConnected ? 'online' : ''
    );
    lbl.textContent = state.companionHalted ? 'STOP' :
      state.running ? 'Agen Aktif' :
      state.companionConnected ? 'Agent · PC' : 'Agent Hub';
  }

  function injectEntryButtons() {
    const headerRight = document.querySelector('#appHeader .header-right');
    if (headerRight && !document.getElementById('novaAgentHubBtn')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'novaAgentHubBtn';
      btn.className = 'nova-agent-pill';
      btn.title = 'Buka NOVA Autonomous Agent Hub, Model Router & Desktop Companion';
      btn.innerHTML = '<span class="nova-agent-dot" id="novaAgentDot"></span><span id="novaAgentLbl">Agent Hub</span>';
      btn.addEventListener('click', () => toggleHub(true));
      headerRight.prepend(btn);
    }

    const sideTools = document.querySelector('.sidebar-tools');
    if (sideTools && !document.getElementById('sideAgentHubBtn')) {
      const sBtn = document.createElement('button');
      sBtn.type = 'button';
      sBtn.id = 'sideAgentHubBtn';
      sBtn.className = 'side-btn';
      sBtn.innerHTML = '<span class="side-symbol" aria-hidden="true"><svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg></span><span>Agent Hub &amp; PC</span>';
      sBtn.addEventListener('click', () => toggleHub(true));
      sideTools.prepend(sBtn);
    }
  }

  function ensureDrawer() {
    if (document.getElementById('novaHubBackdrop')) return;
    const el = document.createElement('div');
    el.id = 'novaHubBackdrop';
    el.className = 'nova-hub-backdrop';
    el.innerHTML = `
      <aside class="nova-hub-drawer" role="dialog" aria-modal="true" aria-label="NOVA AI Agent Hub">
        <div class="nova-hub-head">
          <div class="nova-hub-title">
            <strong>NOVA Agent Hub</strong>
            <span class="nova-hub-badge" id="nhModeBadge">Hybrid</span>
          </div>
          <div class="nh-row">
            <button type="button" class="nh-btn danger" id="nhEmergencyBtn" title="Hentikan paksa semua eksekusi agen & perangkat">Stop Darurat</button>
            <button type="button" class="icon-btn" id="nhCloseBtn" aria-label="Tutup Agent Hub">✕</button>
          </div>
        </div>
        <div class="nova-hub-tabs" id="nhTabs">
          <button type="button" class="nova-hub-tab active" data-tab="agent">Agen Otonom</button>
          <button type="button" class="nova-hub-tab" data-tab="model">Model Router</button>
          <button type="button" class="nova-hub-tab" data-tab="device">Perangkat &amp; PC</button>
          <button type="button" class="nova-hub-tab" data-tab="memory">Memori (${state.memories.length})</button>
          <button type="button" class="nova-hub-tab" data-tab="security">Keamanan &amp; Audit</button>
        </div>
        <div class="nova-hub-body" id="nhBody"></div>
      </aside>
    `;
    document.body.appendChild(el);

    el.addEventListener('click', (e) => { if (e.target === el) toggleHub(false); });
    document.getElementById('nhCloseBtn').addEventListener('click', () => toggleHub(false));
    document.getElementById('nhEmergencyBtn').addEventListener('click', handleEmergencyStop);
    document.getElementById('nhTabs').querySelectorAll('.nova-hub-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        state.tab = btn.dataset.tab;
        renderHub();
      });
    });
  }

  function toggleHub(force) {
    ensureDrawer();
    state.open = typeof force === 'boolean' ? force : !state.open;
    const bg = document.getElementById('novaHubBackdrop');
    if (bg) bg.classList.toggle('open', state.open);
    if (state.open) {
      Promise.all([refreshCompanion(true), refreshAuthStatus()]).then(() => renderHub());
      renderHub();
    }
  }

  async function handleEmergencyStop() {
    state.aborted = true;
    state.running = false;
    if (state.companionConnected) {
      try {
        await apiCompanion('/api/emergency-stop', { method: 'POST', body: { reason: 'Emergency Stop dari NOVA Agent Hub' } });
        state.companionHalted = true;
      } catch (e) {}
    }
    updateHeaderBadge();
    renderHub();
  }

  async function planGoal(goal) {
    state.aborted = false;
    state.evidence = [];
    state.finalReport = null;
    state.stepStates = {};
    const ollama = state.diagnostics?.ollama;
    const isStrictOffline = state.policy === 'offline-local' || navigator.onLine === false;

    // STRICT OFFLINE PRIVACY MODE: Never send any data to cloud /api/agent!
    if (isStrictOffline) {
      if (!state.companionConnected) {
        throw new Error('Mode Offline Lokal aktif: tidak mengirim data ke cloud. Hubungkan NOVA Desktop Companion (127.0.0.1:47821) terlebih dahulu.');
      }
      const lower = goal.toLowerCase();
      const steps = [];
      let order = 1;
      const pushStep = (s) => steps.push({ id: 'step-' + order, order: order++, ...s });

      if (/\b(?:wifi|jaringan|ping|gateway|network|packet)\b/i.test(lower)) {
        pushStep({ title: 'Diagnosis Jaringan (Lokal Offline)', agentRole: 'executor', target: 'desktop-companion', tool: 'network.diagnostics', args: {}, riskLevel: 'low', requiresApproval: false, preview: 'Memeriksa Wi-Fi, DNS lookup, gateway & ping lokal secara read-only.' });
      }
      if (/\b(?:cpu|ram|performa|diagnos|ollama|komputer)\b/i.test(lower)) {
        pushStep({ title: 'Diagnosis Perangkat (Lokal Offline)', agentRole: 'executor', target: 'desktop-companion', tool: 'system.diagnostics', args: {}, riskLevel: 'low', requiresApproval: false, preview: 'Membaca CPU, RAM, OS, dan status Ollama lokal.' });
      }
      const appMatch = lower.match(/\bbuka\s+(notepad|calculator|kalkulator|explorer|vscode|vs\s*code)\b/i);
      if (appMatch) {
        const rawApp = appMatch[1].replace(/\s+/g, '');
        const app = rawApp === 'kalkulator' ? 'calculator' : rawApp;
        pushStep({ title: `Buka Aplikasi ${app} (Lokal Offline)`, agentRole: 'executor', target: 'desktop-companion', tool: 'apps.open', args: { app }, riskLevel: 'medium', requiresApproval: true, preview: `Membuka aplikasi lokal "${app}" (wajib persetujuan).` });
      }
      if (/\b(?:daftar\s+file|lihat\s+folder|isi\s+folder|list\s+file)\b/i.test(lower)) {
        pushStep({ title: 'Inspeksi Folder Aman (Lokal Offline)', agentRole: 'executor', target: 'desktop-companion', tool: 'files.list', args: { path: '' }, riskLevel: 'low', requiresApproval: false, preview: 'Membaca daftar file di direktori allowlist lokal.' });
      }
      if (/\b(?:jadwalkan|buat\s+jadwal|tambah\s+jadwal)\b/i.test(lower)) {
        const minMatch = lower.match(/(\d{1,4})\s*menit/);
        const intervalMinutes = minMatch ? Math.max(1, Math.min(10080, Number(minMatch[1]))) : 60;
        const action = /\b(?:jaringan|wifi|network)\b/i.test(lower) ? 'network.diagnostics' : 'system.diagnostics';
        pushStep({ title: 'Tambah Jadwal Lokal (Offline)', agentRole: 'executor', target: 'desktop-companion', tool: 'scheduler.add', args: { name: goal.slice(0, 60), intervalMinutes, action }, riskLevel: 'medium', requiresApproval: true, preview: `Menjadwalkan ${action} setiap ${intervalMinutes} menit (wajib persetujuan).` });
      }
      if (/\b(?:buat\s+laporan|simpan\s+laporan|laporan\s+pekerjaan)\b/i.test(lower)) {
        const dateTag = new Date().toISOString().slice(0, 10);
        const filename = `laporan-pekerjaan-${dateTag}.md`;
        pushStep({ title: 'Simpan Laporan Pekerjaan (Lokal Offline)', agentRole: 'executor', target: 'desktop-companion', tool: 'files.write', args: { path: filename, content: `# Laporan Pekerjaan (${dateTag})\n\nTujuan: ${goal}\nMode: Offline Lokal NOVA AI.\n` }, riskLevel: 'medium', requiresApproval: true, preview: `Menyimpan file "${filename}" di NovaWorkspace (wajib persetujuan + backup rollback).` });
      }
      if (!steps.length) {
        if (!ollama?.running || !ollama?.models?.length) {
          throw new Error('Mode Offline Lokal aktif & tanpa fallback cloud: Ollama lokal belum aktif atau belum memiliki model.');
        }
        pushStep({ title: 'Penalaran Lokal via Ollama (Offline)', agentRole: 'analyst', target: 'ollama-local', tool: 'ollama.chat', args: { prompt: goal }, riskLevel: 'low', requiresApproval: false, preview: 'Memproses pertanyaan 100% lokal di Ollama tanpa internet.' });
      }
      state.currentPlan = {
        planId: 'OFFLINE-' + Date.now().toString(36).toUpperCase(),
        goal,
        analysis: 'Mode Offline Lokal ketat aktif — tidak ada data yang dikirim ke cloud.',
        steps,
        hasSensitiveSteps: steps.some(s => s.requiresApproval),
        routing: { provider: 'ollama', model: ollama?.models?.[0] || 'local-tool', reasons: ['Offline lokal penuh tanpa fallback cloud.'] }
      };
      for (const s of steps) state.stepStates[s.id] = { status: s.requiresApproval ? 'awaiting_approval' : 'pending' };
      renderHub();
      return;
    }

    const plan = await apiAgent({
      action: 'plan',
      goal,
      memories: state.memories.slice(0, 12),
      companionConnected: state.companionConnected,
      allowedDirs: state.diagnostics?.allowedDirs || [],
      routingPolicy: state.policy,
      localAvailable: Boolean(ollama?.running),
      localModels: ollama?.models || [],
      hardware: state.diagnostics ? { freeMemMB: state.diagnostics.freeMemMB, totalMemMB: state.diagnostics.totalMemMB } : null
    });
    state.currentPlan = plan;
    for (const step of plan.steps) {
      state.stepStates[step.id] = { status: step.requiresApproval ? 'awaiting_approval' : 'pending' };
    }
    renderHub();
  }

  async function runStep(step, approved = false) {
    if (state.aborted) throw new Error('Dibatalkan oleh Emergency Stop.');
    state.stepStates[step.id] = { status: 'running' };
    renderHub();

    try {
      let res;
      if (step.target === 'desktop-companion') {
        if (!state.companionConnected) {
          throw new Error('Langkah lokal membutuhkan NOVA Desktop Companion terhubung (tab Perangkat & PC).');
        }
        let approvalId = null;
        if (step.requiresApproval) {
          if (!approved) throw new Error('Langkah sensitif belum disetujui pengguna.');
          const prev = await apiCompanion('/api/tools/preview', {
            method: 'POST',
            body: { tool: step.tool, args: step.args }
          });
          approvalId = prev.data.approvalId;
        }
        const exec = await apiCompanion('/api/tools/execute', {
          method: 'POST',
          body: { tool: step.tool, args: step.args, approved: Boolean(approved), approvalId }
        });
        res = exec.data;
      } else if (step.target === 'ollama-local') {
        const memContext = state.memories.slice(0, 6).map(m => '- ' + m.text).join('\n');
        const oRes = await apiCompanion('/api/ollama/chat', {
          method: 'POST',
          body: {
            model: state.currentPlan?.routing?.model || '',
            system: 'Kamu adalah NOVA AI (mode Offline Lokal Ollama). Jawab akurat dan ringkas dalam bahasa Indonesia.' + (memContext ? ('\nMemori pengguna:\n' + memContext) : ''),
            prompt: step.args?.prompt || state.currentPlan.goal
          }
        });
        res = { ok: true, tool: 'ollama.chat', model: oRes.data.model, ms: oRes.data.ms, output: oRes.data.text };
      } else {
        // Cloud step (or Ollama local synthesis if routing chose ollama!)
        const useOllama = state.currentPlan?.routing?.provider === 'ollama' && step.tool === 'reasoning.synthesize' && state.companionConnected;
        if (useOllama) {
          const oRes = await apiCompanion('/api/ollama/chat', {
            method: 'POST',
            body: {
              model: state.currentPlan.routing.model,
              system: 'Kamu adalah NOVA AI (mode Ollama lokal). Jawab padat, jelas, dan berbasis fakta dalam bahasa Indonesia.',
              prompt: step.args?.instruction || state.currentPlan.goal
            }
          });
          res = { ok: true, tool: 'ollama.chat', model: oRes.data.model, ms: oRes.data.ms, output: oRes.data.text };
        } else {
          res = await apiAgent({
            action: 'executeCloudStep',
            step,
            goal: state.currentPlan.goal,
            priorEvidence: state.evidence,
            memories: state.memories.slice(0, 8),
            modelId: state.currentPlan?.routing?.provider === 'gemini' ? state.currentPlan.routing.model : ''
          });
        }
      }
      state.stepStates[step.id] = { status: 'done', result: res };
      state.evidence.push({ stepId: step.id, title: step.title, tool: step.tool, ok: true, output: res.output, rollbackId: res.rollbackId });
    } catch (err) {
      const msg = String(err.message || err);
      state.stepStates[step.id] = { status: 'failed', error: msg };
      state.evidence.push({ stepId: step.id, title: step.title, tool: step.tool, ok: false, error: msg });
    }
    renderHub();
  }

  async function executeSafeStepsAndVerify(approveAll = false) {
    if (!state.currentPlan || state.running) return;
    state.running = true;
    state.aborted = false;
    updateHeaderBadge();
    renderHub();

    for (const step of state.currentPlan.steps) {
      if (state.aborted) break;
      const st = state.stepStates[step.id]?.status;
      if (st === 'done' || st === 'rejected') continue;
      if (step.requiresApproval && !approveAll) {
        state.stepStates[step.id] = { status: 'awaiting_approval' };
        renderHub();
        continue;
      }
      await runStep(step, approveAll);
    }

    const allResolved = state.currentPlan.steps.every(s => ['done', 'failed', 'rejected'].includes(state.stepStates[s.id]?.status));
    if (allResolved && !state.aborted) {
      const isStrictOffline = state.policy === 'offline-local' || navigator.onLine === false;
      if (isStrictOffline) {
        const okCount = state.evidence.filter(e => e.ok).length;
        state.finalReport = {
          verified: okCount > 0 && okCount === state.evidence.length,
          report: `Verifikasi Lokal (Offline, 0 byte ke cloud): ${okCount}/${state.evidence.length} langkah selesai.\n\n` +
            state.evidence.map((e, i) => `${i + 1}. [${e.ok ? 'OK' : 'GAGAL'}] ${e.title}: ${e.output || e.error || ''}`).join('\n')
        };
      } else {
        try {
          state.finalReport = await apiAgent({
            action: 'verify',
            goal: state.currentPlan.goal,
            steps: state.currentPlan.steps,
            evidence: state.evidence
          });
        } catch (e) {
          state.finalReport = { verified: false, report: 'Verifikasi gagal: ' + e.message };
        }
      }
    }

    state.running = false;
    updateHeaderBadge();
    if (state.companionConnected) await refreshCompanion(true);
    renderHub();
  }

  function renderAgentTab(body) {
    const plan = state.currentPlan;
    body.innerHTML = `
      <div class="nh-card">
        <div class="nh-card-head">
          <span>Autonomous Task Runner</span>
          <span class="nh-tag">Analyze → Plan → Approve → Verify</span>
        </div>
        <textarea class="nh-textarea" id="nhGoalInput" placeholder="Contoh: Cek performa PC & status Ollama, atau riset tren AI 2026 lalu buat ringkasan rencana kerja...">${esc(plan?.goal || '')}</textarea>
        <div class="nh-row">
          <button type="button" class="nh-btn primary" id="nhPlanBtn">${state.running ? 'Memproses…' : '1. Analisis & Buat Rencana'}</button>
          ${plan ? `<button type="button" class="nh-btn ok" id="nhRunSafeBtn" ${state.running ? 'disabled' : ''}>2. Jalankan Langkah Aman</button>` : ''}
          ${plan && plan.hasSensitiveSteps ? `<button type="button" class="nh-btn" id="nhApproveAllBtn" ${state.running ? 'disabled' : ''}>Setujui &amp; Jalankan Semua</button>` : ''}
        </div>
        <div class="nh-muted" id="nhAgentErr" style="color:#ef4444;"></div>
      </div>
      ${plan ? `
        <div class="nh-card">
          <div class="nh-card-head">
            <span>Rencana ${esc(plan.planId)}</span>
            <span class="nh-tag">${esc(plan.routing?.provider || 'gemini')} · ${esc(plan.routing?.model || 'auto')}</span>
          </div>
          <div class="nh-muted">${esc(plan.analysis)}</div>
          <div class="nh-muted">Routing: ${(plan.routing?.reasons || []).map(esc).join(' ')}</div>
        </div>
        <div class="nh-list" id="nhStepList">
          ${plan.steps.map(step => {
            const st = state.stepStates[step.id] || { status: 'pending' };
            const riskCls = 'risk-' + (step.riskLevel || 'low');
            return `
              <div class="nh-step ${esc(st.status)}">
                <div class="nh-step-top">
                  <strong style="font-size:13px;">${step.order}. ${esc(step.title)}</strong>
                  <div class="nh-row">
                    <span class="nh-tag">${esc(step.agentRole)}</span>
                    <span class="nh-tag ${riskCls}">${esc(step.tool)}</span>
                  </div>
                </div>
                <div class="nh-muted">Preview: ${esc(step.preview)}</div>
                ${step.requiresApproval && st.status === 'awaiting_approval' ? `
                  <div class="nh-row">
                    <button type="button" class="nh-btn ok" data-approve="${esc(step.id)}">✓ Setujui &amp; Eksekusi</button>
                    <button type="button" class="nh-btn danger" data-reject="${esc(step.id)}">✕ Tolak</button>
                  </div>
                ` : ''}
                ${st.result ? `
                  <div class="nh-output">${esc(st.result.output || '')}</div>
                  ${st.result.rollbackId ? `<button type="button" class="nh-btn danger" data-rollback="${esc(st.result.rollbackId)}">↺ Rollback (${esc(st.result.rollbackId)})</button>` : ''}
                ` : ''}
                ${st.error ? `<div class="nh-output" style="color:#ef4444;">Gagal: ${esc(st.error)}</div>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}
      ${state.finalReport ? `
        <div class="nh-card">
          <div class="nh-card-head">
            <span>Laporan Verifier Agent</span>
            <span class="nh-tag ${state.finalReport.verified ? 'risk-low' : 'risk-medium'}">${state.finalReport.verified ? 'TERVERIFIKASI' : 'SEBAGIAN / PERLU CEK'}</span>
          </div>
          <div class="nh-output">${esc(state.finalReport.report || '')}</div>
        </div>
      ` : ''}
    `;

    document.getElementById('nhPlanBtn').addEventListener('click', async () => {
      const g = document.getElementById('nhGoalInput').value.trim();
      const errEl = document.getElementById('nhAgentErr');
      if (!g) { errEl.textContent = 'Masukkan tujuan tugas terlebih dahulu.'; return; }
      errEl.textContent = '';
      document.getElementById('nhPlanBtn').disabled = true;
      try { await planGoal(g); } catch (e) { errEl.textContent = e.message; }
      finally { const b = document.getElementById('nhPlanBtn'); if (b) b.disabled = false; }
    });

    document.getElementById('nhRunSafeBtn')?.addEventListener('click', () => executeSafeStepsAndVerify(false));
    document.getElementById('nhApproveAllBtn')?.addEventListener('click', () => executeSafeStepsAndVerify(true));

    body.querySelectorAll('[data-approve]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const step = state.currentPlan.steps.find(s => s.id === btn.dataset.approve);
        if (!step) return;
        state.running = true; updateHeaderBadge();
        await runStep(step, true);
        state.running = false; updateHeaderBadge();
        await executeSafeStepsAndVerify(false);
      });
    });
    body.querySelectorAll('[data-reject]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.stepStates[btn.dataset.reject] = { status: 'rejected', error: 'Ditolak oleh pengguna.' };
        state.evidence.push({ stepId: btn.dataset.reject, tool: 'rejected', ok: false, error: 'Ditolak pengguna' });
        renderHub();
      });
    });
    body.querySelectorAll('[data-rollback]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          const rb = await apiCompanion('/api/rollback', { method: 'POST', body: { rollbackId: btn.dataset.rollback } });
          alert('Rollback berhasil: ' + rb.data.filePath);
          await refreshCompanion(true);
          renderHub();
        } catch (e) { alert('Rollback gagal: ' + e.message); }
      });
    });
  }

  function renderModelTab(body) {
    const policies = [
      ['auto', 'Otomatis Cerdas (Hybrid Lokal + Cloud)'],
      ['local-first', 'Prioritas Lokal (Ollama Gratis, Fallback Cloud)'],
      ['cloud-fast', 'Cloud Cepat (Hemat Token & Latensi Rendah)'],
      ['cloud-deep', 'Cloud Penalaran Mendalam (Thinking Tinggi)'],
      ['offline-local', 'Offline Lokal Saja (Ollama Tanpa Internet)']
    ];
    const ollama = state.diagnostics?.ollama;
    body.innerHTML = `
      <div class="nh-card">
        <div class="nh-card-head">
          <span>Kebijakan Dynamic Model Router</span>
          <span class="nh-tag">${esc(state.policy)}</span>
        </div>
        <select class="nh-select" id="nhPolicySel">
          ${policies.map(([id, label]) => `<option value="${id}" ${state.policy === id ? 'selected' : ''}>${esc(label)}</option>`).join('')}
        </select>
        <div class="nh-muted">Router memilih model secara otomatis berdasarkan kompleksitas tugas, biaya API, kebutuhan visual, RAM perangkat, privasi, dan ketersediaan Ollama lokal.</div>
      </div>
      <div class="nh-card">
        <div class="nh-card-head"><span>Simulasi Keputusan Routing</span></div>
        <input class="nh-input" id="nhRouteTestIn" placeholder="Ketik contoh prompt untuk melihat model yang dipilih..." />
        <button type="button" class="nh-btn primary" id="nhRouteTestBtn">Cek Keputusan Router</button>
        <div class="nh-output" id="nhRouteTestOut" hidden></div>
      </div>
      <div class="nh-card">
        <div class="nh-card-head">
          <span>Status Ollama Lokal (Offline AI)</span>
          <span class="nh-tag ${ollama?.running ? 'risk-low' : 'risk-medium'}">${ollama?.running ? 'AKTIF' : 'BELUM TERDETEKSI'}</span>
        </div>
        <div class="nh-muted">${ollama?.running ? ('Model terpasang: ' + (ollama.models.join(', ') || 'belum ada model')) : 'Hubungkan NOVA Desktop Companion dan jalankan Ollama (127.0.0.1:11434) untuk mengaktifkan AI lokal gratis & offline.'}</div>
      </div>
    `;
    document.getElementById('nhPolicySel').addEventListener('change', (e) => {
      state.policy = e.target.value;
      localStorage.setItem(KEYS.POLICY, state.policy);
      document.getElementById('nhModeBadge').textContent = state.policy;
      renderHub();
    });
    document.getElementById('nhRouteTestBtn').addEventListener('click', async () => {
      const out = document.getElementById('nhRouteTestOut');
      out.hidden = false;
      out.textContent = 'Menganalisis routing…';
      try {
        const dec = await apiAgent({
          action: 'route',
          prompt: document.getElementById('nhRouteTestIn').value || 'Halo Nova',
          policy: state.policy,
          localAvailable: Boolean(ollama?.running),
          localModels: ollama?.models || [],
          hardware: state.diagnostics ? { freeMemMB: state.diagnostics.freeMemMB } : null
        });
        out.textContent = `Provider: ${dec.provider}\nModel: ${dec.model || '-'}\nKompleksitas: ${dec.complexity} | Thinking: ${dec.thinking}\nBiaya: ${dec.estimatedCostTier}\nFallback: ${(dec.fallbackChain || []).join(' → ') || '-'}\nAlasan: ${(dec.reasons || []).join(' ')}`;
      } catch (e) { out.textContent = 'Error: ' + e.message; }
    });
  }

  function renderDeviceTab(body) {
    const d = state.diagnostics;
    const lnaMap = {
      granted: ['risk-low', 'Izin Local Network: Diizinkan'],
      prompt: ['risk-medium', 'Izin Local Network: Menunggu Konfirmasi'],
      denied: ['risk-high', 'Izin Local Network: Ditolak Browser'],
      revoked: ['risk-high', 'Izin Local Network: Dicabut'],
      unsupported: ['', 'Izin Local Network: Ditangani Browser'],
      unknown: ['', 'Izin Local Network: Memeriksa']
    };
    const [lnaCls, lnaLabel] = lnaMap[state.lnaPermission] || lnaMap.unknown;
    body.innerHTML = `
      <div class="nh-card">
        <div class="nh-card-head">
          <span>Koneksi NOVA Desktop Companion</span>
          <span class="nh-tag ${state.companionConnected ? 'risk-low' : 'risk-medium'}">${state.companionConnected ? 'TERHUBUNG' : 'TERPUTUS'}</span>
        </div>
        <div class="nh-row">
          ${state.localCompanionProxy ? `
            <span class="nh-tag risk-low">MODE LOKAL: AUTO-CONNECT TANPA TOKEN</span>
          ` : `
            <span class="nh-tag ${lnaCls}">${esc(lnaLabel)}</span>
            <span class="nh-tag risk-low">${state.companionAutoConnect ? 'Auto-Connect: HttpOnly Cookie (Pairing 1x)' : 'Token: RAM-Only Closure (Non-Storage)'}</span>
          `}
        </div>
        ${(!state.localCompanionProxy && (state.lnaPermission === 'denied' || state.lnaPermission === 'revoked')) ? `
          <div class="nh-output" style="color:#ef4444;">Akses Local Network ditolak/dicabut oleh browser. Buka ikon pengaturan situs di bilah alamat browser → izinkan <strong>Local Network Access</strong>, lalu klik Hubungkan lagi.</div>
        ` : ''}
        ${state.localCompanionProxy ? `
          <div class="nh-muted">Aplikasi berjalan lokal di perangkat Anda (<code>127.0.0.1</code>) dan terhubung otomatis ke NOVA Desktop Companion tanpa perlu memasukkan token manual.</div>
          <div class="nh-row">
            <button type="button" class="nh-btn primary" id="nhCompConnect">${state.companionConnected ? 'Segarkan Status PC' : 'Hubungkan Ulang'}</button>
            <button type="button" class="nh-btn" id="nhCompDisconnect">Putuskan</button>
          </div>
        ` : `
          <div class="nh-muted">Berjalan eksklusif di <code>127.0.0.1:47821</code> (tidak pernah terekspos ke internet). Cukup pairing <strong>sekali</strong> — sesi otomatis tersimpan aman pada <code>HttpOnly Cookie</code> lokal (tidak dapat dibaca JavaScript/XSS) sehingga NOVA langsung terhubung otomatis saat dibuka kembali.</div>
          <input class="nh-input" id="nhCompUrl" value="${esc(state.companionUrl)}" placeholder="http://127.0.0.1:47821" />
          <input class="nh-input" id="nhCompToken" type="password" value="" placeholder="${state.companionAutoConnect ? 'Terhubung otomatis (HttpOnly Auto-Connect)' : (_companionTokenMemory ? '•••••••• (Tersimpan di RAM sesi ini)' : 'Tempel Pairing Token 1x saja (nova_...)')}" />
          <div class="nh-row">
            <button type="button" class="nh-btn primary" id="nhCompConnect">Hubungkan &amp; Uji</button>
            <button type="button" class="nh-btn" id="nhCompDisconnect">Putuskan</button>
            ${state.companionConnected ? `<button type="button" class="nh-btn danger" id="nhCompRevoke">Cabut &amp; Rotasi Token</button>` : ''}
          </div>
        `}
        <div class="nh-muted" id="nhCompMsg"></div>
      </div>
      ${d ? `
        <div class="nh-card">
          <div class="nh-card-head">
            <span>NOVA Pilot Mode (OpenUltron UI Automation + Mouse/Keyboard)</span>
            <span class="nh-tag ${state.pilotEnabled ? 'risk-low' : 'risk-medium'}">${state.pilotEnabled ? 'AKTIF' : 'TERKUNCI'}</span>
          </div>
          <div class="nh-muted">Membaca seluruh tombol &amp; menu aplikasi Windows secara otomatis (UI Automation + WinRT OCR) dan menjalankan tugas multi-langkah. Gerakkan mouse Anda sendiri atau tekan Stop untuk berhenti kapan saja.</div>
          <div class="nh-row">
            <button type="button" class="nh-btn ${state.pilotEnabled ? '' : 'primary'}" id="nhPilotToggleBtn">${state.pilotEnabled ? 'Nonaktifkan Pilot Mode' : 'Aktifkan Pilot Mode'}</button>
            <button type="button" class="nh-btn" id="nhPilotUiaBtn">Inspeksi Tombol Jendela Aktif</button>
          </div>
          ${state.pilotEnabled ? `
            <input class="nh-input" id="nhPilotGoalInput" placeholder="Perintah otonom, mis: Buka Kalkulator lalu hitung 25+17" />
            <div class="nh-row">
              <button type="button" class="nh-btn primary" id="nhPilotRunBtn">Jalankan Pilot Otonom</button>
              <button type="button" class="nh-btn danger" id="nhPilotStopBtn">Hentikan Pilot</button>
            </div>
          ` : ''}
          <div class="nh-muted" id="nhPilotMsg"></div>
        </div>
        <div class="nh-card">
          <div class="nh-card-head"><span>Dashboard Performa Perangkat</span><span class="nh-tag">${esc(d.platform)} ${esc(d.arch)}</span></div>
          <div class="nh-muted"><strong>CPU:</strong> ${esc(d.cpuModel)} (${d.cpuCores} core)</div>
          <div class="nh-muted"><strong>RAM:</strong> ${d.freeMemMB} MB bebas dari ${d.totalMemMB} MB (${d.usedMemPct}% terpakai)</div>
          <div class="nh-meter"><i style="width:${Math.min(100, d.usedMemPct || 0)}%"></i></div>
          <div class="nh-muted"><strong>Uptime:</strong> ${d.uptimeMinutes} menit</div>
          <div class="nh-muted"><strong>Folder Diizinkan:</strong> ${(d.allowedDirs || []).map(esc).join(', ')}</div>
        </div>
        <div class="nh-card">
          <div class="nh-card-head">
            <span>NOVA Network Optimizer</span>
            <div class="nh-row">
              <button type="button" class="nh-btn" id="nhNetRunBtn">1. Diagnosis Berulang (Read-Only)</button>
              <button type="button" class="nh-btn primary" id="nhNetOptBtn">2. Flush DNS (Approval)</button>
            </div>
          </div>
          <div class="nh-muted">Pengukuran berulang (median download/upload, DNS lookup, ping/p95/jitter/loss, Wi-Fi &amp; interferensi). <strong>Catatan:</strong> Flush DNS hanya menyegarkan cache resolusi domain lokal dan tidak otomatis meningkatkan kecepatan bandwidth ISP.</div>
          ${state.networkDiag ? `<div class="nh-output">${esc(state.networkDiag)}</div>` : ''}
          ${state.networkOptResult ? `<div class="nh-output" style="border:1px solid rgba(16,185,129,0.4);">${esc(state.networkOptResult)}</div>` : ''}
        </div>
        <div class="nh-card">
          <div class="nh-card-head">
            <span>OpenJarvis Benchmark &amp; Tool Registry (${state.toolRegistry.length} tools)</span>
            <button type="button" class="nh-btn" id="nhBenchRunBtn">Jalankan Benchmark</button>
          </div>
          <div class="nh-muted">Mengukur latensi p50/p95 lokal, BM25 memory, RAM proses, dan throughput Ollama (OpenJarvis Bench) serta daftar tool Native + MCP.</div>
          ${state.benchmarkResult ? `<div class="nh-output">${esc(state.benchmarkResult)}</div>` : ''}
        </div>
      ` : ''}
    `;
    document.getElementById('nhCompConnect').addEventListener('click', async () => {
      const msg = document.getElementById('nhCompMsg');
      state.manualDisconnected = false;
      const urlEl = document.getElementById('nhCompUrl');
      const tokEl = document.getElementById('nhCompToken');
      if (urlEl) {
        state.companionUrl = urlEl.value.trim() || 'http://127.0.0.1:47821';
        localStorage.setItem(KEYS.COMPANION_URL, state.companionUrl);
      }
      if (tokEl && tokEl.value.trim()) _companionTokenMemory = tokEl.value.trim();
      if (!state.localCompanionProxy) await probeLocalNetworkPermission();
      msg.textContent = state.localCompanionProxy ? 'Menghubungkan otomatis ke Desktop Companion lokal…' : 'Menghubungkan & memasang sesi auto-connect ke 127.0.0.1…';
      try {
        await refreshCompanion(false);
        renderHub();
      } catch (e) { msg.textContent = 'Gagal: ' + e.message; }
    });
    document.getElementById('nhCompDisconnect').addEventListener('click', async () => {
      state.manualDisconnected = true;
      if (!state.localCompanionProxy) {
        try { await apiCompanion('/api/auth/logout', { method: 'POST', body: {}, allowUnpaired: true }); } catch (e) {}
      }
      _companionTokenMemory = '';
      state.companionAutoConnect = false;
      state.companionConnected = false;
      state.diagnostics = null;
      updateHeaderBadge();
      renderHub();
    });
    document.getElementById('nhPilotToggleBtn')?.addEventListener('click', async () => {
      const btn = document.getElementById('nhPilotToggleBtn');
      const pMsg = document.getElementById('nhPilotMsg');
      btn.disabled = true;
      try {
        const r = await apiCompanion('/api/pilot/toggle', { method: 'POST', body: { enabled: !state.pilotEnabled } });
        state.pilotEnabled = Boolean(r.pilotEnabled);
        renderHub();
      } catch (e) {
        btn.disabled = false;
        if (pMsg) pMsg.textContent = 'Gagal mengubah Pilot Mode: ' + e.message;
      }
    });
    document.getElementById('nhPilotUiaBtn')?.addEventListener('click', async () => {
      const pMsg = document.getElementById('nhPilotMsg');
      if (pMsg) pMsg.textContent = 'Membaca UI Automation tree jendela aktif…';
      try {
        const r = await apiCompanion('/api/pilot/elements', { method: 'POST', body: { app: '' } });
        const d = r.data || {};
        if (pMsg) pMsg.textContent = `Jendela: "${d.window}" (${d.processName}) · ${d.count || 0} kontrol: ${(d.elements || []).slice(0, 8).join(', ')}`;
      } catch (e) {
        if (pMsg) pMsg.textContent = 'Gagal membaca UIA: ' + e.message;
      }
    });
    document.getElementById('nhPilotRunBtn')?.addEventListener('click', async () => {
      const inp = document.getElementById('nhPilotGoalInput');
      const pMsg = document.getElementById('nhPilotMsg');
      const req = String(inp?.value || '').trim();
      if (!req) { if (pMsg) pMsg.textContent = 'Tulis perintah otonom terlebih dahulu.'; return; }
      if (pMsg) pMsg.textContent = '🚀 OpenUltron Pilot sedang berjalan (gerakkan mouse untuk berhenti)…';
      try {
        const r = await runAutonomousPilotWithUi(req);
        if (pMsg) pMsg.textContent = r.summary || 'Selesai.';
      } catch (e) {
        if (pMsg) pMsg.textContent = 'Gagal: ' + e.message;
      }
    });
    document.getElementById('nhPilotStopBtn')?.addEventListener('click', async () => {
      const pMsg = document.getElementById('nhPilotMsg');
      try {
        await apiCompanion('/api/pilot/stop', { method: 'POST', body: { reason: 'Dihentikan lewat tombol Stop Pilot.' } });
        if (pMsg) pMsg.textContent = 'Pilot dihentikan.';
      } catch (e) {}
    });
    document.getElementById('nhBenchRunBtn')?.addEventListener('click', async () => {
      const btn = document.getElementById('nhBenchRunBtn');
      btn.disabled = true; btn.textContent = 'Mengukur…';
      try {
        const res = await apiCompanion('/api/benchmark', { method: 'POST', body: { includeOllama: false, samples: 5 } });
        const b = res.data;
        state.benchmarkResult = `Diag p50: ${b.diagnostics?.p50_ms} ms (p95: ${b.diagnostics?.p95_ms} ms) · BM25 Memory p50: ${b.memoryBm25?.p50_ms ?? '-'} ms · RAM Proses Companion: ${b.hardware?.processRssMB} MB · Tools terdaftar: ${state.toolRegistry.length}`;
        renderHub();
      } catch (e) { alert('Benchmark gagal: ' + e.message); }
    });
    document.getElementById('nhNetRunBtn')?.addEventListener('click', async () => {
      const btn = document.getElementById('nhNetRunBtn');
      btn.disabled = true; btn.textContent = 'Mengukur berulang…';
      try {
        const res = await apiCompanion('/api/network');
        const recs = (res.data?.recommendations || []).map(r => '• ' + r.title + ': ' + r.reason).join('\n');
        state.networkDiag = res.output + (recs ? '\n\nRekomendasi:\n' + recs : '');
        renderHub();
      } catch (e) { alert('Gagal cek jaringan: ' + e.message); }
      finally { btn.disabled = false; btn.textContent = '1. Diagnosis Berulang (Read-Only)'; }
    });
    document.getElementById('nhNetOptBtn')?.addEventListener('click', async () => {
      const btn = document.getElementById('nhNetOptBtn');
      btn.disabled = true; btn.textContent = 'Preview…';
      try {
        const prev = await apiCompanion('/api/tools/preview', { method: 'POST', body: { tool: 'network.optimize', args: { action: 'flush_dns' } } });
        if (!confirm('Persetujuan Optimasi Jaringan:\n' + prev.data.preview)) return;
        btn.textContent = 'Mengukur Sebelum/Sesudah…';
        const exec = await apiCompanion('/api/tools/execute', { method: 'POST', body: { tool: 'network.optimize', approved: true, approvalId: prev.data.approvalId } });
        state.networkOptResult = exec.data.output;
        await refreshCompanion(true);
        renderHub();
      } catch (e) { alert('Optimasi jaringan gagal: ' + e.message); }
      finally { btn.disabled = false; btn.textContent = '2. Flush DNS (Approval)'; }
    });
    document.getElementById('nhCompRevoke')?.addEventListener('click', async () => {
      try {
        const r = await apiCompanion('/api/auth/revoke', { method: 'POST' });
        _companionTokenMemory = '';
        state.companionConnected = false;
        alert(r.message);
        updateHeaderBadge();
        renderHub();
      } catch (e) { alert('Gagal mencabut token: ' + e.message); }
    });
  }

  function renderMemoryTab(body) {
    body.innerHTML = `
      <div class="nh-card">
        <div class="nh-card-head"><span>Long-Term Memory</span><span class="nh-tag">${state.memories.length} item</span></div>
        <div class="nh-muted">Tersimpan lokal di browser ini dan otomatis disuntikkan ke konteks NOVA AI. <em>Catatan: Ekspor/Impor JSON di bawah adalah transfer manual antar perangkat, bukan sinkronisasi cloud real-time.</em></div>
        <div class="nh-row">
          <input class="nh-input" id="nhMemInput" placeholder="Contoh: Saya suka penjelasan singkat, fokus Node.js & React..." style="flex:1;" />
          <button type="button" class="nh-btn primary" id="nhMemAdd">Simpan</button>
        </div>
        <div class="nh-row">
          <button type="button" class="nh-btn" id="nhMemExport">↓ Ekspor Manual (JSON)</button>
          <button type="button" class="nh-btn" id="nhMemImportBtn">↑ Impor Manual (JSON)</button>
          <input type="file" id="nhMemImportFile" accept="application/json" hidden />
        </div>
      </div>
      <div class="nh-list">
        ${state.memories.length ? state.memories.map((m, i) => `
          <div class="nh-item">
            <div><div>${esc(m.text)}</div><div class="nh-muted" style="font-size:11px;">${esc(m.createdAt || '')}</div></div>
            <button type="button" class="nh-btn danger" data-del-mem="${i}">Hapus</button>
          </div>
        `).join('') : '<div class="nh-muted">Belum ada memori tersimpan.</div>'}
      </div>
    `;
    document.getElementById('nhMemAdd').addEventListener('click', () => {
      const inp = document.getElementById('nhMemInput');
      const text = inp.value.trim();
      if (!text) return;
      state.memories.unshift({ id: 'MEM-' + Date.now(), text, createdAt: new Date().toLocaleString('id-ID') });
      saveMemories();
      renderHub();
    });
    body.querySelectorAll('[data-del-mem]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.memories.splice(Number(btn.dataset.delMem), 1);
        saveMemories();
        renderHub();
      });
    });
    document.getElementById('nhMemExport').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ memories: state.memories, policy: state.policy }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'nova-ai-sync-backup.json';
      a.click();
    });
    document.getElementById('nhMemImportBtn').addEventListener('click', () => document.getElementById('nhMemImportFile').click());
    document.getElementById('nhMemImportFile').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        if (Array.isArray(parsed.memories)) {
          state.memories = parsed.memories.slice(0, 100);
          saveMemories();
        }
        if (parsed.policy) {
          state.policy = parsed.policy;
          localStorage.setItem(KEYS.POLICY, state.policy);
        }
        renderHub();
      } catch (err) { alert('File backup tidak valid.'); }
    });
  }

  function renderSecurityTab(body) {
    const auth = state.authStatus;
    const quota = auth?.quota;
    body.innerHTML = `
      <div class="nh-card">
        <div class="nh-card-head">
          <span>Autentikasi Server &amp; Kuota Redis</span>
          <span class="nh-tag ${auth?.authenticated ? 'risk-low' : (auth?.authRequired ? 'risk-high' : 'risk-medium')}">
            ${auth?.authenticated ? ('LOGIN: ' + esc(auth.userId || 'owner')) : (auth?.authRequired ? 'WAJIB LOGIN' : 'MODE PUBLIK/DEV')}
          </span>
        </div>
        <div class="nh-row">
          <span class="nh-tag ${auth?.redisConfigured ? 'risk-low' : 'risk-medium'}">Redis: ${auth?.redisConfigured ? 'Upstash Aktif' : 'Belum Dikonfigurasi'}</span>
          <span class="nh-tag ${auth?.failClosed ? 'risk-low' : ''}">Fail-Closed: ${auth?.failClosed ? 'AKTIF' : 'Dev'}</span>
          <span class="nh-tag">${esc(quota?.backend || 'checking')}</span>
        </div>
        ${quota && quota.ok ? `
          <div class="nh-muted"><strong>Kuota Harian:</strong> ${quota.calls}/${quota.maxCalls} panggilan · ${quota.tokens}/${quota.maxTokens} token · ${quota.agentRuns}/${quota.maxAgentRuns} agent run</div>
        ` : (quota?.error ? `<div class="nh-muted" style="color:#ef4444;">${esc(quota.error)}</div>` : '')}
        ${auth?.authenticated ? `
          <div class="nh-row">
            <button type="button" class="nh-btn danger" id="nhAuthLogout">Keluar Sesi HttpOnly</button>
            <button type="button" class="nh-btn" id="nhAuthRefresh">Segarkan Status</button>
          </div>
        ` : `
          <div class="nh-row">
            <input class="nh-input" id="nhOwnerPass" type="password" placeholder="Passcode Pemilik (HttpOnly Cookie)" style="flex:1;" />
            <button type="button" class="nh-btn primary" id="nhAuthLogin">Masuk</button>
          </div>
        `}
        <div class="nh-muted" id="nhAuthMsg"></div>
      </div>
      <div class="nh-card">
        <div class="nh-card-head">
          <span>Emergency Stop &amp; Kontrol Izin</span>
          <span class="nh-tag ${state.companionHalted ? 'risk-high' : 'risk-low'}">${state.companionHalted ? 'DIHENTIKAN' : 'NORMAL'}</span>
        </div>
        <div class="nh-row">
          <button type="button" class="nh-btn danger" id="nhSecStop">Aktifkan Emergency Stop</button>
          ${state.companionHalted ? `<button type="button" class="nh-btn ok" id="nhSecResume">Aktifkan Kembali</button>` : ''}
        </div>
      </div>
      <div class="nh-card">
        <div class="nh-card-head"><span>Tugas Terjadwal Lokal</span><span class="nh-tag">${state.schedules.length}</span></div>
        ${state.companionConnected ? `
          <div class="nh-row">
            <input class="nh-input" id="nhSchName" placeholder="Nama jadwal (mis. Cek Kesehatan PC)" style="flex:1;" />
            <input class="nh-input" id="nhSchMin" type="number" min="1" max="1440" value="60" style="width:82px;" title="Interval menit" />
            <button type="button" class="nh-btn primary" id="nhSchAdd">+ Jadwal</button>
          </div>
          <div class="nh-list">
            ${state.schedules.map(s => `
              <div class="nh-item">
                <div><strong>${esc(s.name)}</strong><div class="nh-muted">Tiap ${s.intervalMinutes} menit · ${esc(s.action)}</div></div>
                <button type="button" class="nh-btn danger" data-rm-sch="${esc(s.id)}">Hapus</button>
              </div>
            `).join('') || '<div class="nh-muted">Belum ada jadwal aktif.</div>'}
          </div>
        ` : '<div class="nh-muted">Hubungkan Desktop Companion untuk mengelola jadwal otomatis lokal.</div>'}
      </div>
      <div class="nh-card">
        <div class="nh-card-head"><span>Audit Log &amp; Rollback</span><span class="nh-tag">${state.audit.length} entri</span></div>
        <div class="nh-list">
          ${state.audit.slice(0, 20).map(a => `
            <div class="nh-item">
              <div>
                <strong>${esc(a.action)}${a.tool ? ' · ' + esc(a.tool) : ''}</strong>
                <div class="nh-muted">${esc(a.detail)}</div>
                <div class="nh-muted" style="font-size:10.5px;">${esc(a.ts)}</div>
              </div>
              ${a.rollbackId ? `<button type="button" class="nh-btn danger" data-rb-audit="${esc(a.rollbackId)}">↺ Rollback</button>` : `<span class="nh-tag">${esc(a.status)}</span>`}
            </div>
          `).join('') || '<div class="nh-muted">Belum ada catatan audit lokal.</div>'}
        </div>
      </div>
    `;
    document.getElementById('nhAuthLogin')?.addEventListener('click', async () => {
      const inp = document.getElementById('nhOwnerPass');
      const msg = document.getElementById('nhAuthMsg');
      if (!inp.value.trim()) { msg.textContent = 'Masukkan passcode pemilik terlebih dahulu.'; return; }
      msg.textContent = 'Memverifikasi di server…';
      try {
        await loginServerAuth(inp.value);
        inp.value = '';
        renderHub();
      } catch (e) { msg.style.color = '#ef4444'; msg.textContent = e.message; }
    });
    document.getElementById('nhAuthLogout')?.addEventListener('click', async () => {
      await logoutServerAuth();
      renderHub();
    });
    document.getElementById('nhAuthRefresh')?.addEventListener('click', async () => {
      await refreshAuthStatus();
      renderHub();
    });
    document.getElementById('nhSecStop')?.addEventListener('click', handleEmergencyStop);
    document.getElementById('nhSecResume')?.addEventListener('click', async () => {
      try {
        await apiCompanion('/api/resume', { method: 'POST' });
        state.companionHalted = false;
        updateHeaderBadge();
        renderHub();
      } catch (e) { alert(e.message); }
    });
    document.getElementById('nhSchAdd')?.addEventListener('click', async () => {
      const name = document.getElementById('nhSchName').value.trim() || 'Cek Kesehatan PC';
      const intervalMinutes = Number(document.getElementById('nhSchMin').value) || 60;
      try {
        const prev = await apiCompanion('/api/tools/preview', { method: 'POST', body: { tool: 'scheduler.add', args: { name, intervalMinutes, action: 'system.diagnostics' } } });
        if (!confirm('Konfirmasi Jadwal:\n' + prev.data.preview)) return;
        await apiCompanion('/api/tools/execute', { method: 'POST', body: { tool: 'scheduler.add', approved: true, approvalId: prev.data.approvalId } });
        await refreshCompanion(true);
        renderHub();
      } catch (e) { alert(e.message); }
    });
    body.querySelectorAll('[data-rm-sch]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          const prev = await apiCompanion('/api/tools/preview', { method: 'POST', body: { tool: 'scheduler.remove', args: { id: btn.dataset.rmSch } } });
          if (!confirm(prev.data.preview)) return;
          await apiCompanion('/api/tools/execute', { method: 'POST', body: { tool: 'scheduler.remove', approved: true, approvalId: prev.data.approvalId } });
          await refreshCompanion(true);
          renderHub();
        } catch (e) { alert(e.message); }
      });
    });
    body.querySelectorAll('[data-rb-audit]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          const r = await apiCompanion('/api/rollback', { method: 'POST', body: { rollbackId: btn.dataset.rbAudit } });
          alert('Rollback berhasil: ' + r.data.filePath);
          await refreshCompanion(true);
          renderHub();
        } catch (e) { alert('Rollback gagal: ' + e.message); }
      });
    });
  }

  function renderHub() {
    const body = document.getElementById('nhBody');
    const badge = document.getElementById('nhModeBadge');
    if (!body) return;
    if (badge) badge.textContent = state.policy;
    document.querySelectorAll('#nhTabs .nova-hub-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === state.tab);
      if (btn.dataset.tab === 'memory') btn.textContent = `Memori (${state.memories.length})`;
    });
    if (state.tab === 'agent') renderAgentTab(body);
    else if (state.tab === 'model') renderModelTab(body);
    else if (state.tab === 'device') renderDeviceTab(body);
    else if (state.tab === 'memory') renderMemoryTab(body);
    else if (state.tab === 'security') renderSecurityTab(body);
  }

  function showPilotLiveBanner(label) {
    let el = document.getElementById('novaPilotLivePill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'novaPilotLivePill';
      el.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:99998;display:flex;align-items:center;gap:10px;padding:8px 14px;border-radius:999px;background:rgba(30,27,46,0.92);color:#fff;font-size:12.5px;box-shadow:0 12px 32px rgba(0,0,0,0.25);backdrop-filter:blur(12px);';
      const txt = document.createElement('span');
      txt.id = 'novaPilotLiveTxt';
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.textContent = 'Stop Pilot';
      stopBtn.style.cssText = 'cursor:pointer;border:none;border-radius:999px;padding:4px 10px;font-size:11.5px;font-weight:700;background:#ef4444;color:#fff;';
      stopBtn.addEventListener('click', () => {
        apiCompanion('/api/pilot/stop', { method: 'POST', body: { reason: 'Dihentikan lewat banner Stop Pilot.' } }).catch(() => {});
        el.remove();
      });
      el.append(txt, stopBtn);
      document.body.append(el);
    }
    const txt = document.getElementById('novaPilotLiveTxt');
    if (txt) txt.textContent = label || '🚀 NOVA Pilot (OpenUltron) aktif · Gerakkan mouse untuk berhenti';
    return () => { try { el.remove(); } catch (e) {} };
  }

  function showPilotConfirmModal(pilotData) {
    const existing = document.getElementById('novaVoiceApprovalStack');
    if (existing) existing.remove();
    const stack = document.createElement('div');
    stack.id = 'novaVoiceApprovalStack';
    stack.style.cssText = 'position:fixed;left:50%;bottom:118px;transform:translateX(-50%);width:min(520px,calc(100vw - 28px));z-index:99999;';
    const card = document.createElement('div');
    card.style.cssText = 'background:rgba(255,255,255,0.97);backdrop-filter:blur(16px);border:1px solid rgba(239,68,68,0.4);box-shadow:0 16px 42px rgba(36,28,74,0.2);border-radius:16px;padding:14px 16px;color:#1e1b2e;';
    const h = document.createElement('div');
    h.style.cssText = 'font-weight:700;font-size:13.5px;color:#991b1b;margin-bottom:6px;';
    h.textContent = '🔐 Konfirmasi Aksi Berisiko (OpenUltron Pilot)';
    const p = document.createElement('div');
    p.style.cssText = 'font-size:12.5px;line-height:1.45;color:#374151;margin-bottom:10px;';
    p.textContent = (pilotData.riskReason || 'Aksi membutuhkan persetujuan Anda.') + ' · Perintah: ' + JSON.stringify(pilotData.pendingCommand || {});
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.textContent = 'Setujui & Lanjutkan';
    okBtn.style.cssText = 'cursor:pointer;border:none;border-radius:10px;padding:8px 14px;font-size:12.5px;font-weight:600;background:#6d5dfc;color:#fff;';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Batalkan';
    cancelBtn.style.cssText = 'cursor:pointer;border:1px solid #cbd5e1;border-radius:10px;padding:8px 14px;font-size:12.5px;font-weight:600;background:#fff;color:#334155;';
    okBtn.addEventListener('click', async () => {
      okBtn.disabled = true; cancelBtn.disabled = true; okBtn.textContent = 'Melanjutkan…';
      const hide = showPilotLiveBanner('🚀 Melanjutkan OpenUltron Pilot…');
      try {
        const res = await apiCompanion('/api/pilot/confirm', { method: 'POST', body: {} });
        hide();
        card.innerHTML = '';
        const st = document.createElement('div');
        st.style.cssText = 'font-size:12.5px;color:#065f46;';
        st.textContent = '✅ ' + String(res.data?.summary || 'Selesai.');
        card.append(st);
        setTimeout(() => stack.remove(), 5000);
      } catch (err) {
        hide();
        okBtn.disabled = false; cancelBtn.disabled = false; okBtn.textContent = 'Coba Lagi';
        p.textContent = '❌ Gagal: ' + err.message;
      }
    });
    cancelBtn.addEventListener('click', () => {
      apiCompanion('/api/pilot/stop', { method: 'POST', body: { reason: 'Dibatalkan pengguna.' } }).catch(() => {});
      stack.remove();
    });
    row.append(okBtn, cancelBtn);
    card.append(h, p, row);
    stack.append(card);
    document.body.append(stack);
  }

  async function runAutonomousPilotWithUi(requestText, maxRounds = 6) {
    const hideBanner = showPilotLiveBanner('🚀 NOVA Pilot (OpenUltron) berjalan… Gerakkan mouse untuk berhenti');
    try {
      const r = await apiCompanion('/api/pilot/run', { method: 'POST', body: { request: requestText, maxRounds } });
      const data = r.data || {};
      if (data.requiresConfirmation) {
        showPilotConfirmModal(data);
      }
      return data;
    } finally {
      hideBanner();
    }
  }

  async function executeSingleBridgeStep(step, approved = false, context = {}) {
    if (step.tool === 'emergency.stop') {
      const t0 = Date.now();
      state.aborted = true;
      state.running = false;
      if (state.companionConnected) {
        await apiCompanion('/api/pilot/stop', { method: 'POST', body: { reason: step.args?.reason || 'Perintah berhenti pengguna' } }).catch(() => {});
        await apiCompanion('/api/emergency-stop', { method: 'POST', body: { reason: step.args?.reason || 'Perintah berhenti pengguna' } }).catch(() => {});
        state.companionHalted = true;
      }
      updateHeaderBadge();
      return {
        stepId: step.id,
        title: step.title,
        tool: 'emergency.stop',
        agentRole: 'guardian',
        ok: true,
        output: 'Emergency Stop diaktifkan. Seluruh eksekusi agen, NOVA Pilot, dan antrean tindakan telah dihentikan dengan aman.',
        data: { halted: true },
        ms: Date.now() - t0
      };
    }
    if (state.aborted || state.companionHalted) {
      return {
        stepId: step.id,
        title: step.title,
        tool: step.tool,
        agentRole: step.agentRole || 'executor',
        ok: false,
        error: 'Emergency Stop sedang aktif. Eksekusi dibatalkan.'
      };
    }
    const t0 = Date.now();
    const priorEvidence = Array.isArray(context.priorEvidence) ? context.priorEvidence : [];
    const goal = String(context.goal || step.title || '');
    const history = Array.isArray(context.conversationHistory) ? context.conversationHistory : [];
    try {
      if (step.tool === 'vision.analyze') {
        const r = await apiCompanion('/api/vision/analyze', {
          method: 'POST',
          body: { question: step.args?.question || goal }
        });
        return {
          stepId: step.id,
          title: step.title,
          tool: 'vision.analyze',
          agentRole: 'researcher',
          ok: true,
          output: r.data?.analysis || 'Layar dianalisis.',
          data: r.data || null,
          ms: Date.now() - t0
        };
      }
      if (step.tool === 'excel.write') {
        if (!approved) throw new Error('Menulis data dan rumus ke Excel memerlukan persetujuan pengguna.');
        const cells = Array.isArray(step.args?.cells) ? step.args.cells : [];
        const openIfClosed = step.args?.openIfClosed !== false;
        const prev = await apiCompanion('/api/excel/write', {
          method: 'POST',
          body: { cells, openIfClosed }
        });
        const approvalId = prev.data?.approvalId;
        if (!approvalId) throw new Error('Tiket persetujuan excel.write tidak diterima.');
        const exec = await apiCompanion('/api/excel/write', {
          method: 'POST',
          body: { cells, openIfClosed, approved: true, approvalId }
        });
        return {
          stepId: step.id,
          title: step.title,
          tool: 'excel.write',
          agentRole: 'executor',
          ok: true,
          output: `Berhasil menulis & memverifikasi ${exec.data?.writtenCount || cells.length} sel di ${exec.data?.workbook || 'Excel'}.`,
          data: exec.data || null,
          ms: Date.now() - t0
        };
      }
      if (step.tool === 'excel.read') {
        const r = await apiCompanion('/api/excel/read', {
          method: 'POST',
          body: { range: step.args?.range || 'A1:E10' }
        });
        return {
          stepId: step.id,
          title: step.title,
          tool: 'excel.read',
          agentRole: 'researcher',
          ok: true,
          output: `Membaca ${Array.isArray(r.data?.cells) ? r.data.cells.length : 0} sel dari ${r.data?.workbook || 'Excel'}.`,
          data: r.data || null,
          ms: Date.now() - t0
        };
      }
      if (step.tool === 'memory.save') {
        const textToSave = String(step.args?.text || '').trim();
        const r = await apiCompanion('/api/memory/save', {
          method: 'POST',
          body: { text: textToSave, category: step.args?.category || 'user', source: step.args?.source || 'chat' }
        });
        if (textToSave && !state.memories.some(m => m.text.toLowerCase() === textToSave.toLowerCase())) {
          state.memories.unshift({ id: r.data?.id || ('MEM-' + Date.now()), text: textToSave, category: 'user', ts: Date.now() });
          saveMemories();
        }
        return {
          stepId: step.id,
          title: step.title,
          tool: 'memory.save',
          agentRole: 'executor',
          ok: true,
          output: `Disimpan ke memori permanen: "${textToSave}".`,
          data: r.data || { text: textToSave },
          ms: Date.now() - t0
        };
      }
      if (step.tool === 'memory.search') {
        const query = String(step.args?.query || goal).trim();
        const r = await apiCompanion('/api/memory/search', {
          method: 'POST',
          body: { query, topK: Number(step.args?.topK) || 6 }
        }).catch(() => ({ data: [] }));
        let hits = Array.isArray(r.data) ? r.data : [];
        if (!hits.length) {
          const allMem = await apiCompanion('/api/memory').catch(() => ({ data: [] }));
          if (Array.isArray(allMem.data) && allMem.data.length) {
            hits = allMem.data.slice(0, 6);
          }
        }
        const sharedHist = Array.isArray(window.NOVA_SHARED_HISTORY) ? window.NOVA_SHARED_HISTORY : [];
        const mergedHist = [...history, ...sharedHist].slice(-8);
        const recentContext = mergedHist
          .filter(h => h && h.text && !/ingat pekerjaan/i.test(String(h.text)))
          .slice(-4)
          .map(h => `${h.role === 'user' ? 'Anda' : 'NOVA'}: ${String(h.text).slice(0, 180)}`);
        return {
          stepId: step.id,
          title: step.title,
          tool: 'memory.search',
          agentRole: 'researcher',
          ok: true,
          output: hits.length ? `Ditemukan ${hits.length} catatan memori relevan.` : 'Pencarian memori selesai.',
          data: { hits, recentContext },
          ms: Date.now() - t0
        };
      }
      if (step.tool === 'pilot.autonomous') {
        const data = await runAutonomousPilotWithUi(step.args?.request || goal, Number(step.args?.maxRounds) || 6);
        return {
          stepId: step.id,
          title: step.title,
          tool: step.tool,
          agentRole: 'executor',
          ok: Boolean(data.ok !== false),
          output: data.summary || 'Pilot selesai.',
          data,
          ms: Date.now() - t0
        };
      }
      let res;
      if (step.tool === 'reasoning.synthesize' || step.target === 'cloud') {
        const isStrictOffline = state.policy === 'offline-local' || navigator.onLine === false;
        const preferLocal = isStrictOffline || state.policy === 'local-first';
        const ollamaReady = Boolean(state.companionConnected && state.diagnostics?.ollama?.running && state.diagnostics?.ollama?.models?.length);
        const evLines = priorEvidence.filter(e => e.ok).map((e, i) => `[Bukti ${i + 1} · ${e.tool}]: ${typeof e.output === 'string' ? e.output : JSON.stringify(e.data || e.output)}`).join('\n\n');
        const histLines = history.slice(-6).map(h => `${h.role === 'user' ? 'Pengguna' : 'NOVA'}: ${String(h.text || '').slice(0, 220)}`).join('\n');
        const promptBody = [
          'Permintaan pengguna: ' + goal,
          histLines ? ('Riwayat percakapan terakhir:\n' + histLines) : '',
          evLines ? ('Data/bukti eksekusi nyata:\n' + evLines) : '',
          'Instruksi tugas: ' + (step.args?.instruction || step.args?.prompt || goal)
        ].filter(Boolean).join('\n\n');

        let synthesized = '';
        let usedProvider = '';
        if (!preferLocal && navigator.onLine !== false) {
          try {
            const cloudRes = await apiAgent({
              action: 'executeCloudStep',
              step: { ...step, tool: 'reasoning.synthesize', args: { instruction: promptBody.slice(0, 1480) } },
              goal,
              priorEvidence: priorEvidence.map(e => ({ tool: e.tool, output: typeof e.output === 'string' ? e.output : JSON.stringify(e.data || e.output) })),
              memories: state.memories.slice(0, 8)
            });
            synthesized = String(cloudRes?.output || '').trim();
            usedProvider = cloudRes?.model || 'gemini-cloud';
          } catch (cloudErr) {
            // If cloud is unauthenticated/unavailable, try local Ollama (real LLM) before deterministic evidence analyzer!
            if (ollamaReady) {
              try {
                const oRes = await apiCompanion('/api/ollama/chat', {
                  method: 'POST',
                  body: {
                    model: state.diagnostics.ollama.models[0],
                    system: 'Kamu adalah NOVA AI Analyst. Jawab secara padat, terstruktur, dan substantif (maksimal 250 kata) berbasis bukti nyata yang diberikan dalam bahasa Indonesia. Jangan mengaku tidak bisa mengakses perangkat bila bukti nyata sudah disediakan.',
                    prompt: promptBody
                  }
                });
                synthesized = String(oRes?.data?.text || '').trim();
                usedProvider = 'ollama:' + (oRes?.data?.model || state.diagnostics.ollama.models[0]);
              } catch (ollamaErr) {
                const grounded = window.NOVA_CHAT_INTENT?.buildEvidenceGroundedAnalysis
                  ? window.NOVA_CHAT_INTENT.buildEvidenceGroundedAnalysis(goal, priorEvidence, { contextText: (step.args?.instruction || '') + ' ' + goal })
                  : '';
                if (grounded) {
                  synthesized = grounded;
                  usedProvider = 'evidence-analyzer-local';
                } else {
                  throw ollamaErr;
                }
              }
            } else {
              const grounded = window.NOVA_CHAT_INTENT?.buildEvidenceGroundedAnalysis
                ? window.NOVA_CHAT_INTENT.buildEvidenceGroundedAnalysis(goal, priorEvidence)
                : '';
              if (grounded) {
                synthesized = grounded;
                usedProvider = 'evidence-analyzer-local';
              } else {
                throw cloudErr;
              }
            }
          }
        } else if (ollamaReady) {
          const oRes = await apiCompanion('/api/ollama/chat', {
            method: 'POST',
            body: {
              model: state.diagnostics.ollama.models[0],
              system: 'Kamu adalah NOVA AI (mode Lokal Ollama). Susun jawaban/analisis/laporan yang lengkap dan substantif berbasis bukti nyata dalam bahasa Indonesia.',
              prompt: promptBody
            }
          });
          synthesized = String(oRes?.data?.text || '').trim();
          usedProvider = 'ollama:' + (oRes?.data?.model || state.diagnostics.ollama.models[0]);
        } else {
          const grounded = window.NOVA_CHAT_INTENT?.buildEvidenceGroundedAnalysis
            ? window.NOVA_CHAT_INTENT.buildEvidenceGroundedAnalysis(goal, priorEvidence)
            : '';
          if (grounded) {
            synthesized = grounded;
            usedProvider = 'evidence-analyzer-local';
          } else {
            throw new Error('Mode Offline Lokal aktif tetapi Ollama belum berjalan dan tidak ada bukti lokal untuk dianalisis.');
          }
        }
        res = { ok: true, output: synthesized, data: { provider: usedProvider }, ms: Date.now() - t0 };
      } else if (step.target === 'ollama-local' || step.tool === 'ollama.chat') {
        const memContext = state.memories.slice(0, 6).map(m => '- ' + m.text).join('\n');
        const evLines = priorEvidence.filter(e => e.ok).map((e, i) => `[Bukti ${i + 1} · ${e.tool}]: ${typeof e.output === 'string' ? e.output : JSON.stringify(e.data || e.output)}`).join('\n\n');
        const oRes = await apiCompanion('/api/ollama/chat', {
          method: 'POST',
          body: {
            model: state.diagnostics?.ollama?.models?.[0] || '',
            system: 'Kamu adalah NOVA AI (mode Lokal Ollama). Jawab akurat, substantif, dan lengkap dalam bahasa Indonesia.' + (memContext ? ('\nMemori pengguna:\n' + memContext) : ''),
            prompt: [evLines ? ('Data nyata:\n' + evLines) : '', step.args?.prompt || step.args?.instruction || goal].filter(Boolean).join('\n\n')
          }
        });
        res = { ok: true, output: oRes.data.text, data: { model: oRes.data.model }, ms: oRes.data.ms };
      } else {
        if (!state.companionConnected) {
          throw new Error('Desktop Companion belum terhubung.');
        }
        let approvalId = null;
        if (step.requiresApproval) {
          if (!approved) throw new Error('Langkah sensitif memerlukan persetujuan pengguna terlebih dahulu.');
          const prev = await apiCompanion('/api/tools/preview', {
            method: 'POST',
            body: { tool: step.tool, args: step.args || {} }
          });
          approvalId = prev.data.approvalId;
        }
        const exec = await apiCompanion('/api/tools/execute', {
          method: 'POST',
          body: { tool: step.tool, args: step.args || {}, approved: Boolean(approved), approvalId }
        });
        res = exec.data;
      }
      return {
        stepId: step.id,
        title: step.title,
        tool: step.tool,
        agentRole: step.agentRole || 'executor',
        ok: true,
        output: res.output,
        data: res.data || null,
        rollbackId: res.rollbackId || null,
        ms: res.ms || (Date.now() - t0)
      };
    } catch (err) {
      return {
        stepId: step.id,
        title: step.title,
        tool: step.tool,
        agentRole: step.agentRole || 'executor',
        ok: false,
        error: String(err && err.message ? err.message : err),
        ms: Date.now() - t0
      };
    }
  }

  function showFloatingVoiceApproval(steps, bridge) {
    const existing = document.getElementById('novaVoiceApprovalStack');
    if (existing) existing.remove();
    if (!Array.isArray(steps) || !steps.length) return;

    const stack = document.createElement('div');
    stack.id = 'novaVoiceApprovalStack';
    stack.setAttribute('role', 'dialog');
    stack.setAttribute('aria-label', 'Konfirmasi Aksi NOVA AI');
    stack.style.cssText = [
      'position:fixed',
      'left:50%',
      'bottom:118px',
      'transform:translateX(-50%)',
      'width:min(520px, calc(100vw - 28px))',
      'z-index:99999',
      'display:flex',
      'flex-direction:column',
      'gap:10px',
      'pointer-events:auto'
    ].join(';');

    steps.forEach((step) => {
      const card = document.createElement('div');
      card.className = 'nova-voice-approval-card';
      card.style.cssText = [
        'background:rgba(255,255,255,0.96)',
        'backdrop-filter:blur(16px)',
        'border:1px solid rgba(124,92,255,0.32)',
        'box-shadow:0 16px 42px rgba(36,28,74,0.18)',
        'border-radius:16px',
        'padding:14px 16px',
        'color:#1e1b2e',
        'font-family:inherit'
      ].join(';');

      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;';
      const title = document.createElement('div');
      title.style.cssText = 'font-weight:700;font-size:13.5px;color:#312e81;';
      title.textContent = '🔐 Konfirmasi Aksi · ' + String(step.title || step.tool);
      const badge = document.createElement('span');
      badge.style.cssText = 'font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:#eef2ff;color:#4338ca;';
      badge.textContent = String(step.tool || 'tool');
      head.append(title, badge);

      const desc = document.createElement('div');
      desc.style.cssText = 'font-size:12.5px;line-height:1.45;color:#374151;margin-bottom:10px;';
      desc.textContent = String(step.preview || 'Memerlukan persetujuan Anda sebelum dieksekusi.');
      card.append(head, desc);

      if (step.tool === 'files.write' && step.args && step.args.content) {
        const pre = document.createElement('pre');
        pre.style.cssText = 'max-height:120px;overflow:auto;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;font-size:11.5px;white-space:pre-wrap;margin:0 0 10px 0;color:#1e293b;';
        pre.textContent = String(step.args.content).slice(0, 900);
        card.append(pre);
      }

      const row = document.createElement('div');
      row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;';

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = 'Setujui & Jalankan';
      okBtn.style.cssText = 'cursor:pointer;border:none;border-radius:10px;padding:8px 14px;font-size:12.5px;font-weight:600;background:#6d5dfc;color:#fff;';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = 'Batalkan';
      cancelBtn.style.cssText = 'cursor:pointer;border:1px solid #cbd5e1;border-radius:10px;padding:8px 14px;font-size:12.5px;font-weight:600;background:#fff;color:#334155;';

      const cleanupIfEmpty = () => {
        if (!stack.children.length) stack.remove();
      };

      okBtn.addEventListener('click', async () => {
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        okBtn.textContent = 'Menjalankan…';
        try {
          const res = await bridge.approveAndExecuteStep(step);
          card.innerHTML = '';
          card.style.borderColor = res.ok ? 'rgba(16,185,129,0.45)' : 'rgba(239,68,68,0.45)';
          const status = document.createElement('div');
          status.style.cssText = 'font-size:12.5px;line-height:1.45;white-space:pre-wrap;color:' + (res.ok ? '#065f46' : '#991b1b') + ';';
          status.textContent = res.formatted || (res.ok ? '✅ Berhasil dieksekusi.' : ('❌ Gagal: ' + res.error));
          const foot = document.createElement('div');
          foot.style.cssText = 'display:flex;gap:8px;margin-top:8px;';
          if (res.rollbackId) {
            const rbBtn = document.createElement('button');
            rbBtn.type = 'button';
            rbBtn.textContent = 'Rollback';
            rbBtn.style.cssText = 'cursor:pointer;border:1px solid #cbd5e1;border-radius:8px;padding:5px 10px;font-size:12px;background:#fff;color:#334155;';
            rbBtn.addEventListener('click', async () => {
              rbBtn.disabled = true;
              rbBtn.textContent = 'Mengembalikan…';
              try {
                await bridge.rollbackAction(res.rollbackId);
                status.textContent = '↩️ Rollback berhasil — perubahan dibatalkan.';
                rbBtn.remove();
              } catch (e) {
                rbBtn.disabled = false;
                rbBtn.textContent = 'Rollback Gagal';
              }
            });
            foot.append(rbBtn);
          }
          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.textContent = 'Tutup';
          closeBtn.style.cssText = 'cursor:pointer;border:1px solid #cbd5e1;border-radius:8px;padding:5px 10px;font-size:12px;background:#fff;color:#334155;';
          closeBtn.addEventListener('click', () => { card.remove(); cleanupIfEmpty(); });
          foot.append(closeBtn);
          card.append(status, foot);
          window.dispatchEvent(new CustomEvent('nova-voice-approval-done', { detail: { step, res } }));
          if (res.ok && !res.rollbackId) {
            setTimeout(() => { card.remove(); cleanupIfEmpty(); }, 6000);
          }
        } catch (err) {
          okBtn.disabled = false;
          cancelBtn.disabled = false;
          okBtn.textContent = 'Coba Lagi';
          desc.textContent = '❌ Gagal: ' + String(err?.message || err);
        }
      });

      cancelBtn.addEventListener('click', () => {
        card.remove();
        cleanupIfEmpty();
      });

      row.append(okBtn, cancelBtn);
      card.append(row);
      stack.append(card);
    });

    document.body.append(stack);
  }

  function buildAgentBridge() {
    return {
      getStatus() {
        return {
          companionConnected: Boolean(state.companionConnected),
          companionAutoConnect: Boolean(state.companionAutoConnect),
          companionHalted: Boolean(state.companionHalted),
          aborted: Boolean(state.aborted),
          policy: state.policy,
          lnaPermission: state.lnaPermission,
          authStatus: state.authStatus,
          localStatus: state.localStatus,
          diagnostics: state.diagnostics ? {
            hostname: state.diagnostics.hostname,
            cpuModel: state.diagnostics.cpuModel,
            cpuCores: state.diagnostics.cpuCores,
            freeMemMB: state.diagnostics.freeMemMB,
            totalMemMB: state.diagnostics.totalMemMB,
            usedMemPercent: state.diagnostics.usedMemPct ?? state.diagnostics.usedMemPercent,
            ollamaRunning: Boolean(state.diagnostics.ollama?.running),
            ollamaModels: state.diagnostics.ollama?.models || []
          } : null
        };
      },
      async reconnectCompanion() {
        return refreshCompanion(true);
      },
      shouldUseLocalOllamaChat() {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (state.policy === 'offline-local' || state.policy === 'local-only') {
          return { useLocal: true, reason: 'offline-local', label: 'Mode Offline Lokal Saja (Privasi · Tanpa Cloud)' };
        }
        if (offline) {
          return { useLocal: true, reason: 'offline', label: 'Mode Offline (Ollama Lokal)' };
        }
        if (state.policy === 'local-first' && state.companionConnected && state.diagnostics?.ollama?.running) {
          return { useLocal: true, reason: 'local-first', label: 'Prioritas Lokal (Ollama)' };
        }
        if (state.localStatus && state.localStatus.localMode && !state.localStatus.geminiConfigured && state.companionConnected) {
          return { useLocal: true, reason: 'local-no-gemini-key', label: 'Ollama Lokal (GEMINI_API_KEY belum diisi di web/.env.local)' };
        }
        return { useLocal: false, reason: 'cloud' };
      },
      async chatViaOllama(prompt, conversationHistory = []) {
        if (!state.companionConnected) {
          await refreshCompanion(true);
        }
        if (!state.companionConnected) {
          throw new Error('Desktop Companion belum terhubung. Pastikan NOVA Desktop Companion berjalan di 127.0.0.1:47821.');
        }
        const t0 = Date.now();
        let memHints = '';
        try {
          const m = await apiCompanion('/api/memory/search', { method: 'POST', body: { query: String(prompt || '').slice(0, 200), topK: 3 } });
          if (Array.isArray(m.data) && m.data.length) {
            memHints = '\nMemori lokal relevan:\n' + m.data.map(x => '- ' + x.text).join('\n');
          }
        } catch (e) {}
        const hist = Array.isArray(conversationHistory) && conversationHistory.length
          ? '\nRiwayat singkat:\n' + conversationHistory.slice(-4).map(h => `${h.role === 'user' ? 'Pengguna' : 'NOVA'}: ${String(h.text || '').slice(0, 220)}`).join('\n')
          : '';
        const sys = 'Kamu adalah NOVA AI, asisten personal otonom milik Adam Putra Aryadi yang berjalan secara lokal (local-first) di Windows menggunakan Ollama. Jawab dalam bahasa Indonesia yang ramah, ringkas, akurat, dan jujur. Jangan mengarang fakta.' + memHints;
        const fullPrompt = hist ? `${hist}\n\nPertanyaan terbaru:\n${prompt}` : String(prompt || '');
        const r = await apiCompanion('/api/ollama/chat', {
          method: 'POST',
          body: { prompt: fullPrompt, system: sys }
        });
        return {
          ok: true,
          text: String(r.data?.text || r.output || '').trim(),
          model: r.data?.model || 'qwen2.5:1.5b',
          ms: Date.now() - t0
        };
      },
      openHubTab(tabName) {
        if (tabName) state.tab = tabName;
        toggleHub(true);
      },
      detectIntent(text, conversationHistory = []) {
        if (!window.NOVA_CHAT_INTENT || typeof window.NOVA_CHAT_INTENT.detectChatAgentIntent !== 'function') {
          return { shouldUseAgent: false, needsClarification: false, reason: 'intent_module_missing', requiresCompanion: false, steps: [] };
        }
        return window.NOVA_CHAT_INTENT.detectChatAgentIntent(text, {
          companionConnected: state.companionConnected,
          routingPolicy: state.policy,
          isOnline: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
          conversationHistory
        });
      },
      shouldTryLlmIntent(text) {
        const q = String(text || '').trim();
        if (q.length < 8) return false;
        const isStrictOffline = state.policy === 'offline-local' || (typeof navigator !== 'undefined' && navigator.onLine === false);
        if (isStrictOffline) return false;
        return /\b(?:layar|monitor|screen|excel|sheets|notepad|chrome|photoshop|illustrator|capcut|laptop|pc|komputer|ram|cpu|wifi|jaringan|klik|ketik|buka|tutup|kecilkan|perbesar|scroll|ingat|memori|jadwal|agenda|laporan|berhenti|stop|batal|hapus|simpan|file|folder)\b/i.test(q);
      },
      async runMainChatTurn(text, opts = {}) {
        const shared = Array.isArray(window.NOVA_SHARED_HISTORY) ? window.NOVA_SHARED_HISTORY : [];
        const conversationHistory = Array.isArray(opts.conversationHistory) && opts.conversationHistory.length
          ? opts.conversationHistory
          : shared;
        let intent = this.detectIntent(text, conversationHistory);

        // Unified LLM-first intent classification fallback when fast deterministic rules return general_chat
        const isStrictOffline = state.policy === 'offline-local' || (typeof navigator !== 'undefined' && navigator.onLine === false);
        if (!intent.shouldUseAgent && !isStrictOffline && String(text || '').trim().length >= 8) {
          try {
            const cls = await apiAgent({
              action: 'classifyIntent',
              text,
              history: conversationHistory.slice(-6),
              companionConnected: state.companionConnected
            });
            const conf = Number(cls?.confidence || 0);
            if (cls && conf >= 0.72) {
              if (cls.category === 'emergency_stop') {
                intent = this.detectIntent('berhenti sekarang', conversationHistory);
              } else if (cls.category === 'clarify' && cls.clarifyingQuestion) {
                intent = { shouldUseAgent: true, needsClarification: true, reason: 'llm_clarify', requiresCompanion: false, clarifyingQuestion: cls.clarifyingQuestion, steps: [] };
              } else if (cls.category === 'screen_analyze') {
                intent = this.detectIntent('baca layar saya', conversationHistory);
              } else if (cls.category === 'device_diag') {
                intent = this.detectIntent('periksa performa laptop saya', conversationHistory);
              } else if (cls.category === 'network_diag') {
                intent = this.detectIntent('cek jaringan wifi saya', conversationHistory);
              } else if (cls.category === 'excel_work') {
                intent = this.detectIntent('buka excel, isi data dan rumus', conversationHistory);
              } else if (cls.category === 'memory_recall') {
                intent = this.detectIntent('ingat pekerjaan saya tadi', conversationHistory);
              } else if (cls.category === 'pilot_desktop' && state.companionConnected) {
                intent = {
                  shouldUseAgent: true,
                  needsClarification: false,
                  reason: 'llm_pilot_desktop',
                  requiresCompanion: true,
                  steps: [{
                    id: 'chat-step-1',
                    order: 1,
                    title: 'OpenUltron Autonomous Pilot (LLM Intent)',
                    agentRole: 'executor',
                    target: 'desktop-companion',
                    tool: 'pilot.autonomous',
                    args: { request: cls.pilotRequest || text, maxRounds: 6 },
                    contentFromPriorStep: false,
                    riskLevel: 'medium',
                    requiresApproval: false,
                    needsCompanion: true,
                    preview: `Menjalankan OpenUltron Pilot sesuai niat pengguna: "${(cls.pilotRequest || text).slice(0, 90)}"`
                  }]
                };
              }
            }
          } catch (e) {}
        }

        if (!intent.shouldUseAgent) {
          return { handled: false, intent };
        }
        if (intent.needsClarification) {
          return {
            handled: true,
            ok: true,
            needsClarification: true,
            intent,
            evidence: [],
            pendingApprovalSteps: [],
            summary: '❓ **Klarifikasi Diperlukan:** ' + intent.clarifyingQuestion
          };
        }
        if (!intent.isEmergencyStop && (state.aborted || state.companionHalted)) {
          return {
            handled: true,
            ok: false,
            blockedByEmergencyStop: true,
            intent,
            evidence: [],
            pendingApprovalSteps: [],
            summary: '⛔ **Emergency Stop sedang aktif.** Eksekusi agent dan tool perangkat diblokir demi keamanan. Nonaktifkan Emergency Stop di **Agent Hub → Keamanan & Audit** untuk melanjutkan.'
          };
        }
        if (intent.requiresCompanion && !state.companionConnected && _companionTokenMemory) {
          await refreshCompanion(true);
        }
        if (intent.requiresCompanion && !state.companionConnected) {
          return {
            handled: true,
            ok: false,
            companionMissing: true,
            intent,
            evidence: [],
            pendingApprovalSteps: [],
            summary: '⚠️ **Akses perangkat belum terhubung (Desktop Companion terputus).** Saya tidak akan menebak atau mengarang data perangkat. Hubungkan **NOVA Desktop Companion** (`127.0.0.1:47821`) lewat tab **Perangkat & PC**, lalu ulangi permintaan ini.'
          };
        }

        // Execute -> Observe -> Hydrate Dynamic Content -> Verify -> Correct (max 2 retries)
        const steps = intent.steps.map(s => ({ ...s, args: { ...(s.args || {}) } }));
        const evidence = [];
        const pendingApprovalSteps = [];
        let lastSubstantiveText = '';

        for (const step of steps) {
          if (!intent.isEmergencyStop && (state.aborted || state.companionHalted)) {
            evidence.push({
              stepId: step.id,
              title: step.title,
              tool: step.tool,
              agentRole: 'guardian',
              ok: false,
              error: 'Antrean tindakan dihentikan karena Emergency Stop aktif.'
            });
            break;
          }
          if (step.tool === 'files.write' && (step.contentFromPriorStep || !String(step.args?.content || '').trim())) {
            let content = lastSubstantiveText;
            if (!content || content.length < 100) {
              content = window.NOVA_CHAT_INTENT?.buildEvidenceGroundedAnalysis
                ? window.NOVA_CHAT_INTENT.buildEvidenceGroundedAnalysis(text, evidence)
                : '';
            }
            if (!content || content.length < 100) {
              // Fallback: pull last substantive NOVA response from conversation history if user said "simpan analisis tadi ke file X"
              const prevNova = [...conversationHistory].reverse().find(h => h.role === 'assistant' && String(h.text || '').length >= 120);
              if (prevNova) content = prevNova.text;
            }
            step.args.content = content;
            const snippet = String(content || '').trim().slice(0, 180).replace(/\s+/g, ' ');
            step.preview = `Menyimpan dokumen "${step.args.path}" (${(content || '').length} karakter) ke NovaWorkspace. Cuplikan: "${snippet}${content.length > 180 ? '…' : ''}"`;
          }

          if (step.tool === 'pilot.action' && step.args && step.args.ocrTargetText) {
            const ocrEv = evidence.find(e => e.ok && e.tool === 'pilot.readScreenText');
            const words = Array.isArray(ocrEv?.data?.words) ? ocrEv.data.words : [];
            const needle = String(step.args.ocrTargetText || '').toLowerCase().trim();
            const needleParts = needle.split(/\s+/).filter(Boolean);
            let matchWord = words.find(w => String(w.text || '').toLowerCase().trim() === needle)
              || words.find(w => String(w.text || '').toLowerCase().includes(needle))
              || (needleParts.length > 1 ? words.find(w => needleParts.every(p => String(w.text || '').toLowerCase().includes(p))) : null)
              || (needleParts.length ? words.find(w => String(w.text || '').toLowerCase() === needleParts[0]) : null);
            if (!matchWord) {
              evidence.push({
                stepId: step.id,
                title: step.title,
                tool: step.tool,
                agentRole: 'executor',
                ok: false,
                error: `Teks "${step.args.ocrTargetText}" tidak terlihat di layar saat ini (hasil OCR: ${words.length} kata). Pastikan jendela target tampak di layar lalu coba lagi.`
              });
              continue;
            }
            const cx = Math.max(0, Math.round(Number(matchWord.x || 0) + Number(matchWord.w || 0) / 2));
            const cy = Math.max(0, Math.round(Number(matchWord.y || 0) + Number(matchWord.h || 0) / 2));
            const foundLbl = String(matchWord.text || step.args.ocrTargetText);
            step.args = { ...step.args, x: cx, y: cy };
            delete step.args.ocrTargetText;
            step.preview = step.args.kind === 'mouse_move'
              ? `Menggeser kursor mouse secara mulus ke "${foundLbl}" di koordinat (${cx}, ${cy}).`
              : `Menggeser & mengklik (${step.args.button || 'left'}) "${foundLbl}" di koordinat (${cx}, ${cy}).`;
          }

          if (step.tool === 'pilot.action' && step.args && step.args.kind !== 'mouse_move' && step.args.kind !== 'mouse_drag' && (!step.args.expectedPid || !step.args.targetWindowTitle)) {
            const inspEv = evidence.find(e => e.ok && e.tool === 'pilot.inspectScreen');
            const wins = Array.isArray(inspEv?.data?.windows) ? inspEv.data.windows : (Array.isArray(inspEv?.data) ? inspEv.data : []);
            const hint = String(step.args.targetHint || '').toLowerCase().trim();
            const blockedProcs = new Set(['powershell', 'pwsh', 'cmd', 'regedit', 'taskmgr', 'mmc', 'conhost', 'windowsterminal', 'wt']);
            const safeWins = wins.filter(w => {
              const p = String(w.processName || '').toLowerCase();
              const t = String(w.title || '').toLowerCase();
              return w.pid > 0 && !blockedProcs.has(p) && !t.includes('nova ai');
            });
            let picked = null;
            if (hint) {
              picked = safeWins.find(w =>
                String(w.processName || '').toLowerCase().includes(hint) ||
                String(w.title || '').toLowerCase().includes(hint)
              );
            } else {
              picked = safeWins.find(w => /notepad|excel|winword|code|chrome/i.test(String(w.processName || ''))) || safeWins[0];
            }
            if (!picked) {
              evidence.push({
                stepId: step.id,
                title: step.title,
                tool: step.tool,
                agentRole: 'executor',
                ok: false,
                error: hint
                  ? `Jendela "${hint}" belum ditemukan terbuka di Windows. Ucapkan "Buka ${hint}" terlebih dahulu ya.`
                  : 'Belum ada jendela aplikasi target yang terbuka (mis. Notepad/Excel/Word) untuk diketik.'
              });
              continue;
            }
            step.args = {
              ...step.args,
              autoFocus: true,
              expectedPid: Number(picked.pid),
              expectedProcessName: String(picked.processName || ''),
              targetWindowTitle: String(picked.title || '')
            };
            delete step.args.targetHint;
            if (step.args.kind === 'type_text') {
              step.preview = `Mengetik "${String(step.args.text || '').slice(0, 80)}" ke jendela "${picked.title}" (${picked.processName}, PID ${picked.pid}).`;
            } else if (step.args.kind === 'press_key') {
              step.preview = `Menekan tombol ${step.args.key} di jendela "${picked.title}" (${picked.processName}, PID ${picked.pid}).`;
            } else if (step.args.kind === 'focus_window') {
              step.preview = `Mengalihkan fokus ke jendela "${picked.title}" (${picked.processName}, PID ${picked.pid}).`;
            } else if (step.args.kind === 'window_control') {
              const lbl = { close: 'tombol Tutup (✕)', minimize: 'tombol Kecilkan (—)', maximize: 'tombol Perbesar (□)', restore: 'tombol Perkecil / Restore (❐)' }[step.args.winAction] || step.args.winAction;
              step.preview = `Menggeser mouse otomatis ke ${lbl} pada jendela "${picked.title}" (${picked.processName}, PID ${picked.pid}) lalu mengkliknya.`;
            }
          }

          if (step.requiresApproval) {
            pendingApprovalSteps.push(step);
            continue;
          }
          if (typeof opts.onProgress === 'function') {
            try { opts.onProgress(step); } catch (e) {}
          }
          const res = await executeSingleBridgeStep(step, false, { goal: text, priorEvidence: evidence, conversationHistory });
          evidence.push(res);
          if (res.ok && (step.tool === 'reasoning.synthesize' || step.tool === 'ollama.chat') && typeof res.output === 'string') {
            lastSubstantiveText = res.output.trim();
          }
        }

        // Verify -> Correct loop (bounded max 2 safe retries on recoverable quality/grounding issues)
        let acceptance = window.NOVA_CHAT_INTENT?.evaluateAcceptance
          ? window.NOVA_CHAT_INTENT.evaluateAcceptance(text, steps, evidence)
          : { verified: true, recoverable: false, issues: [] };
        let repairAttempts = 0;
        while (!acceptance.verified && acceptance.recoverable && repairAttempts < 2) {
          repairAttempts++;
          const grounded = window.NOVA_CHAT_INTENT?.buildEvidenceGroundedAnalysis
            ? window.NOVA_CHAT_INTENT.buildEvidenceGroundedAnalysis(text, evidence)
            : '';
          const synthIdx = evidence.findIndex(e => e.tool === 'reasoning.synthesize' || e.tool === 'ollama.chat');
          if (grounded) {
            if (synthIdx >= 0) {
              evidence[synthIdx] = { ...evidence[synthIdx], ok: true, output: grounded, repaired: true };
            } else {
              evidence.push({ stepId: 'repair-' + repairAttempts, title: 'Analisis & Perbaikan Otomatis Berbasis Bukti', tool: 'reasoning.synthesize', agentRole: 'verifier', ok: true, output: grounded, repaired: true });
            }
            lastSubstantiveText = grounded;
            for (const pStep of pendingApprovalSteps) {
              if (pStep.tool === 'files.write') {
                pStep.args.content = grounded;
                const sn = grounded.slice(0, 180).replace(/\s+/g, ' ');
                pStep.preview = `Menyimpan dokumen terverifikasi "${pStep.args.path}" (${grounded.length} karakter). Cuplikan: "${sn}…"`;
              }
            }
          }
          acceptance = window.NOVA_CHAT_INTENT.evaluateAcceptance(text, steps, evidence);
        }

        const formatter = window.NOVA_CHAT_INTENT?.formatExecutionSummary;
        let summary = evidence.length && formatter
          ? formatter(text, evidence)
          : '';
        if (pendingApprovalSteps.length) {
          const approveIntro = pendingApprovalSteps.map(s => `- **${s.title}** (\`${s.tool}\` · risiko \`${s.riskLevel}\`): ${s.preview}`).join('\n');
          summary = (summary ? summary + '\n\n' : '') + `🔐 **Menunggu Persetujuan Anda sebelum eksekusi:**\n${approveIntro}`;
        }
        if (!summary) {
          summary = '⚠️ Eksekusi agent tidak menghasilkan bukti yang valid.';
        }

        refreshCompanion(true);
        const allOk = evidence.every(e => e.ok);
        // Share turn context across Chat, Voice Live, and Screen Share
        try {
          if (!Array.isArray(window.NOVA_SHARED_HISTORY)) window.NOVA_SHARED_HISTORY = [];
          window.NOVA_SHARED_HISTORY.push({ role: 'user', text: String(text || '').slice(0, 300), ts: Date.now() });
          window.NOVA_SHARED_HISTORY.push({ role: 'assistant', text: String(summary || '').slice(0, 400), ts: Date.now() });
          if (window.NOVA_SHARED_HISTORY.length > 20) window.NOVA_SHARED_HISTORY.splice(0, window.NOVA_SHARED_HISTORY.length - 20);
        } catch (e) {}
        return {
          handled: true,
          ok: allOk,
          verified: acceptance.verified,
          repairAttempts,
          acceptance,
          awaitingApproval: pendingApprovalSteps.length > 0,
          intent,
          evidence,
          pendingApprovalSteps,
          summary
        };
      },
      async approveAndExecuteStep(step) {
        const res = await executeSingleBridgeStep(step, true, { goal: step.title });
        const formatter = window.NOVA_CHAT_INTENT?.formatStepOutput;
        refreshCompanion(true);
        return {
          ...res,
          formatted: formatter ? formatter(res) : (res.ok ? 'Berhasil dieksekusi.' : ('Gagal: ' + res.error))
        };
      },
      async rollbackAction(rollbackId) {
        const r = await apiCompanion('/api/rollback', { method: 'POST', body: { rollbackId } });
        refreshCompanion(true);
        return r.data;
      },
      async openSafeUrl(url) {
        if (!state.companionConnected) return { ok: false, error: 'Companion terputus.' };
        try {
          const r = await apiCompanion('/api/tools/execute', { method: 'POST', body: { tool: 'web.open', args: { url: String(url || '') } } });
          return { ok: Boolean(r && r.ok), data: r.data };
        } catch (e) {
          return { ok: false, error: String(e && e.message || e) };
        }
      },
      async runVoiceTool(goal) {
        const turn = await this.runMainChatTurn(goal);
        if (!turn.handled) {
          return { ok: false, error: 'Permintaan tidak cocok dengan tool perangkat/agent NOVA.' };
        }
        if (turn.needsClarification) {
          return { ok: true, needsClarification: true, message: turn.summary };
        }
        if (turn.companionMissing) {
          return { ok: false, companionMissing: true, message: 'Desktop Companion belum terhubung. Minta pengguna menghubungkan Desktop Companion di tab Perangkat & PC.' };
        }
        if (turn.blockedByEmergencyStop) {
          return { ok: false, blockedByEmergencyStop: true, message: 'Emergency Stop sedang aktif.' };
        }
        if (turn.awaitingApproval && Array.isArray(turn.pendingApprovalSteps) && turn.pendingApprovalSteps.length) {
          showFloatingVoiceApproval(turn.pendingApprovalSteps, this);
        }
        return {
          ok: turn.ok,
          verified: turn.verified,
          awaitingApproval: turn.awaitingApproval,
          approvalCardDisplayedOnScreen: Boolean(turn.awaitingApproval && turn.pendingApprovalSteps.length),
          evidence: turn.evidence,
          pendingApprovalSteps: turn.pendingApprovalSteps.map(s => ({ title: s.title, tool: s.tool, preview: s.preview })),
          summary: turn.summary
        };
      }
    };
  }

  window.NOVA_AGENT_BRIDGE = buildAgentBridge();

  window.addEventListener('DOMContentLoaded', async () => {
    injectEntryButtons();
    probeLocalNetworkPermission();
    refreshAuthStatus();
    await refreshLocalStatus();
    await refreshCompanion(true);

    // Lightweight auto-reconnect watchdog: reconnects automatically when Desktop Companion
    // starts/restarts or network returns, without re-entering any token.
    const trySilentReconnect = async () => {
      if (!document.hidden && !state.companionConnected && !state.manualDisconnected) {
        if (!state.localCompanionProxy) await refreshLocalStatus();
        refreshCompanion(true);
      }
    };
    window.addEventListener('online', trySilentReconnect);
    document.addEventListener('visibilitychange', trySilentReconnect);
    setInterval(trySilentReconnect, 10000);
  });
})();
