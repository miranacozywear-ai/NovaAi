/* global window, module */
'use strict';

/**
 * NOVA AI — Shared Chat-to-Agent Intent Detector & Real Evidence Formatter
 * Used by BOTH browser main chat/voice (web/agent-ui.js + web/app.js)
 * and server/Node planner & tests (web/lib/agent.js + tests/nova-agent.test.js).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.NOVA_CHAT_INTENT = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  const SENSITIVE_TOOLS = new Set([
    'files.write',
    'files.delete',
    'apps.open',
    'scheduler.add',
    'scheduler.remove',
    'pilot.screenshot',
    'pilot.action',
    'network.optimize'
  ]);

  function extractQuotedOrFilename(q) {
    const quoted = q.match(/["'`]([^"'`\r\n]{1,180})["'`]/);
    if (quoted) return quoted[1].trim();
    const ext = q.match(/\b([a-zA-Z0-9._-]+\.(?:txt|md|json|csv|log|js|ts|html|css|py|yaml|yml))\b/i);
    if (ext) return ext[1].trim();
    return '';
  }

  /**
   * Detects whether a main-chat or voice utterance requires NOVA Agent / Desktop Companion execution.
   * Returns { shouldUseAgent, reason, requiresCompanion, steps }.
   */
  function detectChatAgentIntent(rawText, opts = {}) {
    const q = String(rawText || '').trim();
    if (!q) {
      return { shouldUseAgent: false, reason: 'empty', requiresCompanion: false, steps: [] };
    }
    const lower = q.toLowerCase();
    const routingPolicy = String(opts.routingPolicy || 'auto');
    const isOnline = opts.isOnline !== false;
    const isStrictOffline = routingPolicy === 'offline-local' || !isOnline;
    const steps = [];
    let order = 1;

    const pushStep = (s) => {
      const sensitive = SENSITIVE_TOOLS.has(s.tool) || Boolean(s.requiresApproval);
      steps.push({
        id: 'chat-step-' + order,
        order: order++,
        title: s.title,
        agentRole: s.agentRole || 'executor',
        target: s.target || 'desktop-companion',
        tool: s.tool,
        args: s.args || {},
        riskLevel: sensitive ? (s.tool === 'files.delete' ? 'high' : 'medium') : 'low',
        requiresApproval: sensitive,
        needsCompanion: (s.target || 'desktop-companion') !== 'cloud',
        preview: s.preview || ('Menjalankan tool ' + s.tool),
        rollbackStrategy: sensitive
          ? (s.rollbackStrategy || 'Backup otomatis dibuat sebelum eksekusi dan dapat di-rollback dari panel Audit.')
          : 'Read-only / non-destruktif (tidak mengubah state permanen).'
      });
    };

    // 1. Hardware / Device / CPU / RAM / Performance / Ollama Diagnostics
    const asksDeviceDiag =
      /\b(?:cpu|prosesor|processor|ram|memori\s+(?:laptop|pc|komputer|perangkat|sistem)|performa\s+(?:laptop|pc|komputer|perangkat|sistem)|spesifikasi|spek\s+(?:laptop|pc|komputer|perangkat)|kesehatan\s+perangkat|uptime|status\s+ollama|cek\s+ollama|model\s+ollama)\b/i.test(lower) ||
      /\b(?:cek|periksa|lihat|berapa|apa|tampilkan|info|status|baca|akses)\b[\s\S]{0,36}\b(?:laptop|pc|komputer|perangkat|hardware|sistem\s+windows|cpu|ram|storage|penyimpanan|disk)\b/i.test(lower) ||
      /\b(?:bisa|apakah\s+(?:kamu|lu|anda|nova)\s+bisa)\s+(?:cek|akses|baca|lihat)\s+(?:laptop|pc|komputer|perangkat|cpu|ram|sistem)\b/i.test(lower);

    if (asksDeviceDiag) {
      pushStep({
        title: 'Diagnosis Perangkat, CPU, RAM & Ollama',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'system.diagnostics',
        args: {},
        preview: 'Membaca metrik nyata CPU, RAM, OS, uptime, folder allowlist, dan status Ollama lokal dari Desktop Companion.'
      });
    }

    // 2. Network Optimizer (Sensitive: flush_dns requires approval) vs Read-Only Network Diagnostics
    const asksFlushDns = /\b(?:flush\s*dns|bersihkan\s+(?:cache\s+)?dns|segarkan\s+(?:cache\s+)?dns|optimasi\s+(?:jaringan|wifi|wi-fi|internet))\b/i.test(lower);
    const asksNetDiag = /\b(?:wifi|wi-fi|jaringan|network|ping|packet\s*loss|jitter|gateway|interferensi|link\s*speed|kecepatan\s+internet|speed\s*test|cek\s+dns|cek\s+internet)\b/i.test(lower);

    if (asksFlushDns) {
      pushStep({
        title: 'Optimasi Jaringan — Flush DNS Lokal (Approval)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'network.optimize',
        args: { action: 'flush_dns' },
        requiresApproval: true,
        preview: 'Membersihkan DNS Resolver Cache Windows (ipconfig /flushdns) dengan pengukuran sebelum-sesudah (wajib persetujuan).'
      });
    } else if (asksNetDiag) {
      pushStep({
        title: 'Diagnosis Jaringan & Wi-Fi (Read-Only)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'network.diagnostics',
        args: {},
        preview: 'Memeriksa Wi-Fi, link speed, kecepatan internet median, DNS lookup, ping/p95, jitter, packet loss, dan interferensi secara read-only.'
      });
    }

    // 3. File Operations inside allowlisted NovaWorkspace
    const fileName = extractQuotedOrFilename(q);
    if (/\b(?:hapus\s+file|delete\s+file)\b/i.test(lower) && fileName) {
      pushStep({
        title: `Hapus File "${fileName}"`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.delete',
        args: { path: fileName },
        requiresApproval: true,
        preview: `Menghapus file "${fileName}" di NovaWorkspace (wajib persetujuan + backup rollback otomatis).`
      });
    } else if (/\b(?:buat\s+laporan|simpan\s+laporan|tulis\s+laporan|laporan\s+pekerjaan)\b/i.test(lower)) {
      const dateTag = new Date().toISOString().slice(0, 10);
      const targetFile = fileName || `laporan-pekerjaan-${dateTag}.md`;
      pushStep({
        title: `Simpan Laporan "${targetFile}"`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.write',
        args: {
          path: targetFile,
          content: `# Laporan Pekerjaan (${dateTag})\n\nTujuan: ${q}\nDibuat oleh NOVA AI Personal Agent.\n`
        },
        requiresApproval: true,
        preview: `Menulis file "${targetFile}" di NovaWorkspace (wajib persetujuan + backup rollback otomatis).`
      });
    } else if (/\b(?:buat\s+file|tulis\s+file|simpan\s+file)\b/i.test(lower) && fileName) {
      pushStep({
        title: `Tulis File "${fileName}"`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.write',
        args: {
          path: fileName,
          content: `# ${fileName}\n\nDibuat oleh NOVA AI pada ${new Date().toISOString()}\nPermintaan: ${q}\n`
        },
        requiresApproval: true,
        preview: `Menulis file "${fileName}" di NovaWorkspace (wajib persetujuan + backup rollback otomatis).`
      });
    } else if (/\b(?:baca\s+file|isi\s+file|tampilkan\s+file)\b/i.test(lower) && fileName) {
      pushStep({
        title: `Baca File "${fileName}"`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.read',
        args: { path: fileName },
        preview: `Membaca isi file "${fileName}" di NovaWorkspace (read-only).`
      });
    } else if (/\b(?:daftar\s+file|list\s+file|lihat\s+folder|isi\s+folder|cek\s+file|lihat\s+file|cek\s+workspace|isi\s+workspace|novaworkspace|file\s+apa\s+saja)\b/i.test(lower)) {
      pushStep({
        title: 'Inspeksi Folder Aman (NovaWorkspace)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.list',
        args: { path: '' },
        preview: 'Menampilkan daftar file di direktori allowlist Desktop Companion secara read-only.'
      });
    }

    // 4. Open Allowlisted Local App
    const appMatch = lower.match(/\bbuka\s+(?:aplikasi\s+)?(notepad|calculator|kalkulator|explorer|vscode|vs\s*code)\b/i);
    if (appMatch) {
      const rawApp = appMatch[1].replace(/\s+/g, '');
      const app = rawApp === 'kalkulator' ? 'calculator' : rawApp;
      pushStep({
        title: `Buka Aplikasi ${app}`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'apps.open',
        args: { app },
        requiresApproval: true,
        preview: `Membuka aplikasi allowlist "${app}" di Windows lokal (wajib persetujuan).`
      });
    }

    // 5. NOVA Pilot (Read-Only Window Inspection vs Screenshot Approval)
    if (/\b(?:screenshot\s+layar|ambil\s+screenshot|tangkap\s+layar)\b/i.test(lower)) {
      pushStep({
        title: 'Ambil Screenshot Layar (NOVA Pilot)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.screenshot',
        args: {},
        requiresApproval: true,
        preview: 'Mengambil tangkapan layar via NOVA Pilot (wajib Pilot diaktifkan + persetujuan).'
      });
    } else if (/\b(?:jendela\s+aktif|window\s+aktif|aplikasi\s+(?:apa\s+)?yang\s+(?:sedang\s+)?(?:terbuka|jalan|aktif)|inspect\s+screen|cek\s+layar\s+aktif)\b/i.test(lower)) {
      pushStep({
        title: 'Inspeksi Jendela Aktif (NOVA Pilot Read-Only)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Membaca daftar jendela aktif dan PID di Windows secara read-only.'
      });
    }

    // 6. Local Scheduler
    if (/\b(?:jadwalkan|buat\s+jadwal|tambah\s+jadwal)\b/i.test(lower)) {
      const minMatch = lower.match(/(\d{1,4})\s*menit/);
      const intervalMinutes = minMatch ? Math.max(1, Math.min(10080, Number(minMatch[1]))) : 60;
      const action = /\b(?:jaringan|wifi|network)\b/i.test(lower) ? 'network.diagnostics' : 'system.diagnostics';
      pushStep({
        title: 'Tambah Jadwal Lokal',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'scheduler.add',
        args: { name: q.slice(0, 60), intervalMinutes, action },
        requiresApproval: true,
        preview: `Menjadwalkan "${action}" setiap ${intervalMinutes} menit di Desktop Companion (wajib persetujuan).`
      });
    } else if (/\b(?:lihat\s+jadwal|daftar\s+jadwal|cek\s+jadwal)\b/i.test(lower)) {
      pushStep({
        title: 'Daftar Jadwal Lokal',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'scheduler.list',
        args: {},
        preview: 'Membaca daftar tugas terjadwal aktif di Desktop Companion secara read-only.'
      });
    }

    // 7. Strict Offline-Local Mode: route ALL prompts to Ollama local, never cloud!
    if (!steps.length && isStrictOffline) {
      pushStep({
        title: 'Penalaran Lokal via Ollama (Mode Offline)',
        agentRole: 'analyst',
        target: 'ollama-local',
        tool: 'ollama.chat',
        args: { prompt: q },
        preview: 'Memproses pertanyaan 100% lokal di Ollama tanpa mengirim data ke cloud.'
      });
    }

    if (!steps.length) {
      return { shouldUseAgent: false, reason: 'general_chat', requiresCompanion: false, steps: [] };
    }

    return {
      shouldUseAgent: true,
      reason: isStrictOffline ? 'offline_local_policy' : 'device_or_agent_intent',
      requiresCompanion: steps.some((s) => s.needsCompanion),
      steps
    };
  }

  function formatStepOutput(ev) {
    if (!ev.ok) {
      return `❌ **${ev.title}** gagal dieksekusi: ${ev.error || 'Kesalahan tidak diketahui.'}`;
    }
    const rawOut = ev.output;
    const data = (ev.data && typeof ev.data === 'object')
      ? ev.data
      : (rawOut && typeof rawOut === 'object' ? (rawOut.data && typeof rawOut.data === 'object' ? rawOut.data : rawOut) : null);

    if (ev.tool === 'system.diagnostics' && data) {
      const usedPct = data.usedMemPct != null ? data.usedMemPct : data.usedMemPercent;
      const lines = [
        `✅ **Hasil Diagnosis Perangkat Nyata (Desktop Companion)**`,
        `- **Host / OS:** ${data.hostname || '-'} (${data.platform || '-'} ${data.arch || ''} · ${data.release || data.osRelease || ''})`,
        `- **CPU:** ${data.cpuModel || '-'} (${data.cpuCores || '-'} core)`,
        `- **RAM:** ${data.freeMemMB != null ? data.freeMemMB : '-'} MB bebas dari ${data.totalMemMB != null ? data.totalMemMB : '-'} MB (${usedPct != null ? usedPct : '-'}% terpakai)`,
        `- **Uptime:** ${data.uptimeMinutes != null ? data.uptimeMinutes : '-'} menit`
      ];
      if (data.ollama) {
        const models = Array.isArray(data.ollama.models) && data.ollama.models.length
          ? data.ollama.models.join(', ')
          : 'belum ada model';
        lines.push(`- **Ollama Lokal:** ${data.ollama.running ? 'Aktif' : 'Tidak aktif'} (${models})`);
      }
      if (Array.isArray(data.allowedDirs) && data.allowedDirs.length) {
        lines.push(`- **Folder Sandbox Diizinkan:** \`${data.allowedDirs.join(', ')}\``);
      }
      return lines.join('\n');
    }

    if (ev.tool === 'network.diagnostics' && data) {
      const wifi = data.wifi || {};
      const speed = data.internetSpeed || {};
      const dns = data.dnsLookup || {};
      const ping = data.internetPing || {};
      const lines = [
        `✅ **Hasil Diagnosis Jaringan Nyata (Read-Only)**`,
        `- **Wi-Fi Link:** ${wifi.ssid || 'Tidak terdeteksi'} (${wifi.signalPercent != null ? wifi.signalPercent + '%' : '-'}, ${wifi.band || '-'}, Link ${wifi.receiveMbps || '-'}/${wifi.transmitMbps || '-'} Mbps)`,
        `- **Kecepatan Internet (Median):** Download ${speed.downloadMbps != null ? speed.downloadMbps + ' Mbps' : 'N/A'} · Upload ${speed.uploadMbps != null ? speed.uploadMbps + ' Mbps' : 'N/A'}`,
        `- **DNS Lookup:** Median ${dns.medianMs != null ? dns.medianMs + ' ms' : 'N/A'} (gagal ${dns.failed != null ? dns.failed : 0}/${dns.samples != null ? dns.samples : 0})`,
        `- **Ping 1.1.1.1:** Median ${ping.medianMs != null ? ping.medianMs + ' ms' : 'N/A'} · p95 ${ping.p95Ms != null ? ping.p95Ms + ' ms' : 'N/A'} · Jitter ${ping.jitterMs != null ? ping.jitterMs + ' ms' : 'N/A'} · Packet Loss ${ping.lossPercent != null ? ping.lossPercent + '%' : 'N/A'}`
      ];
      if (Array.isArray(data.recommendations) && data.recommendations.length) {
        lines.push(`- **Rekomendasi:** ${data.recommendations.map((r) => r.title).join('; ')}`);
      }
      return lines.join('\n');
    }

    if (ev.tool === 'network.optimize') {
      if (typeof rawOut === 'string' && rawOut.trim()) return `✅ **Optimasi Jaringan Selesai**\n${rawOut.trim()}`;
      if (data) return `✅ **Optimasi Jaringan Selesai (${data.action || 'flush_dns'})**\n${data.message || ''}\n${data.honestAssessment?.explanation || ''}`.trim();
    }

    if (ev.tool === 'files.list' && data) {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (!entries.length) {
        return `✅ **Isi Folder Sandbox (\`${data.dir || 'NovaWorkspace'}\`)**: Folder saat ini masih kosong.`;
      }
      const list = entries.slice(0, 25).map((e) => `- \`${e.name}\` (${e.type}${e.size != null ? ', ' + e.size + ' byte' : ''})`).join('\n');
      return `✅ **Isi Folder Sandbox (\`${data.dir || 'NovaWorkspace'}\`) — ${entries.length} item:**\n${list}`;
    }

    if (ev.tool === 'files.read' && data) {
      const snippet = String(data.content || rawOut || '').slice(0, 2000);
      return `✅ **Isi File \`${data.path || ''}\`:**\n\`\`\`\n${snippet}\n\`\`\``;
    }

    if (ev.tool === 'files.write') {
      return `✅ **File Berhasil Disimpan:** \`${data?.path || ''}\`${ev.rollbackId ? ` · Rollback ID: \`${ev.rollbackId}\`` : ''}`;
    }

    if (ev.tool === 'files.delete') {
      return `✅ **File Berhasil Dihapus:** \`${data?.path || ''}\`${ev.rollbackId ? ` · Rollback ID: \`${ev.rollbackId}\`` : ''}`;
    }

    if (ev.tool === 'apps.open') {
      return `✅ **Aplikasi Lokal Dibuka:** ${typeof rawOut === 'string' ? rawOut : (data?.app || 'berhasil')}`;
    }

    if (ev.tool === 'pilot.inspectScreen' && data) {
      const wins = Array.isArray(data.windows) ? data.windows : (Array.isArray(data) ? data : []);
      if (!wins.length) return `✅ **Inspeksi Jendela Aktif:** Tidak ada jendela aktif yang terdeteksi.`;
      const list = wins.slice(0, 15).map((w) => `- **${w.title || w.processName}** (PID \`${w.pid}\` · \`${w.processName}\`)`).join('\n');
      return `✅ **Jendela Aktif Windows (${wins.length} jendela):**\n${list}`;
    }

    if (ev.tool === 'scheduler.list' && data) {
      const jobs = Array.isArray(data) ? data : (Array.isArray(data.jobs) ? data.jobs : []);
      if (!jobs.length) return `✅ **Tugas Terjadwal Lokal:** Belum ada jadwal aktif.`;
      return `✅ **Tugas Terjadwal Lokal (${jobs.length}):**\n` + jobs.map((j) => `- \`${j.id}\` — ${j.name} (${j.action}, setiap ${j.intervalMinutes} menit)`).join('\n');
    }

    if (ev.tool === 'ollama.chat') {
      return String(rawOut || '').trim() || 'Ollama lokal tidak mengembalikan teks.';
    }

    if (typeof rawOut === 'string' && rawOut.trim()) {
      return `✅ **${ev.title}:**\n${rawOut.trim()}`;
    }
    const raw = JSON.stringify(data || rawOut, null, 2);
    return `✅ **${ev.title}:**\n\`\`\`json\n${String(raw || '').slice(0, 1800)}\n\`\`\``;
  }

  function formatExecutionSummary(goal, stepResults) {
    if (!Array.isArray(stepResults) || !stepResults.length) {
      return 'Tidak ada langkah agent yang dijalankan.';
    }
    return stepResults.map(formatStepOutput).join('\n\n');
  }

  return {
    SENSITIVE_TOOLS,
    detectChatAgentIntent,
    formatStepOutput,
    formatExecutionSummary
  };
});
