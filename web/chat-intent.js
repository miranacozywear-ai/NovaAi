/* global window, module */
'use strict';

/**
 * NOVA AI — Shared Understanding, Intent Normalization, Substantive Evidence Analysis & Acceptance Verifier
 * Implements Understand -> Context -> Plan -> Observe -> Verify -> Correct semantics
 * shared between Browser (web/agent-ui.js, web/app.js) and Node (web/lib/agent.js, tests).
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

  const STUB_CONTENT_RE = /Tujuan:\s*[\s\S]*Dibuat oleh NOVA AI Personal Agent\.?\s*$/i;

  /**
   * Normalize Indonesian informal slang and common typos for robust intent understanding.
   */
  function normalizeIndonesian(raw) {
    return String(raw || '')
      .toLowerCase()
      .replace(/\b(lepi|leptop|lapotop|lptp|kompi|komptr|komputerku|laptopku)\b/g, 'laptop')
      .replace(/\b(brp|brapa)\b/g, 'berapa')
      .replace(/\b(knp|knapa|ngapa)\b/g, 'kenapa')
      .replace(/\b(lemot|lelet|ngelag|lag|lamban)\b/g, 'lambat')
      .replace(/\b(bikin|bikinin|buatin|bwt)\b/g, 'buat')
      .replace(/\b(liat|liatin|intip)\b/g, 'lihat')
      .replace(/\b(cekin|cek in|periksain)\b/g, 'cek')
      .replace(/\b(bsk|besuk)\b/g, 'besok')
      .replace(/\b(jdwal|jadwl)\b/g, 'jadwal')
      .replace(/\b(hps|hpus|apus)\b/g, 'hapus')
      .replace(/\b(bka|bukain)\b/g, 'buka')
      .replace(/\b(simpen|simpenin)\b/g, 'simpan')
      .replace(/\b(rangkumin|ringkasin)\b/g, 'rangkum')
      .replace(/\b(analisa|analisain|analisisin)\b/g, 'analisis')
      .replace(/\b(tolongin|tlg)\b/g, 'tolong')
      .replace(/\b(gw|gue|gua|aku|sy)\b/g, 'saya')
      .replace(/\b(jg|jga)\b/g, 'juga')
      .replace(/\b(sm|sma)\b/g, 'sama')
      .replace(/\b(dgn|dg)\b/g, 'dengan')
      .replace(/\b(yg)\b/g, 'yang')
      .replace(/\b(gk|gak|ga|ngga|nggak|tdk)\b/g, 'tidak')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractQuotedOrFilename(q) {
    const quoted = String(q || '').match(/["'`]([^"'`\r\n]{1,180})["'`]/);
    if (quoted) return quoted[1].trim();
    const ext = String(q || '').match(/\b([a-zA-Z0-9._-]+\.(?:txt|md|json|csv|log|js|ts|html|css|py|yaml|yml))\b/i);
    if (ext) return ext[1].trim();
    return '';
  }

  function extractScheduleTime(raw) {
    const q = String(raw || '');
    const norm = normalizeIndonesian(q);
    const timeMatch = norm.match(/\b(?:jam|pukul)\s*(\d{1,2})(?:[.:](\d{2}))?\s*(pagi|siang|sore|malam)?\b/i)
      || norm.match(/\b(\d{1,2})[.:](\d{2})\s*(wib|wita|wit|pagi|siang|sore|malam)?\b/i);
    const hasTomorrow = /\bbesok\b/i.test(norm);
    const hasToday = /\bhari\s+ini\b/i.test(norm);
    const dayMatch = norm.match(/\b(senin|selasa|rabu|kamis|jumat|sabtu|minggu|lusa)\b/i);

    let hour = null;
    let minute = 0;
    if (timeMatch) {
      hour = Number(timeMatch[1]);
      minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
      const period = String(timeMatch[3] || '').toLowerCase();
      if (period === 'sore' || period === 'malam') {
        if (hour >= 1 && hour < 12) hour += 12;
      } else if (period === 'siang' && hour >= 1 && hour <= 5) {
        hour += 12;
      }
      if (hour > 23 || minute > 59) { hour = null; minute = 0; }
    }

    const base = new Date();
    if (hasTomorrow) base.setDate(base.getDate() + 1);
    if (hour !== null) {
      base.setHours(hour, minute, 0, 0);
      const dayLabel = hasTomorrow ? 'Besok' : (hasToday ? 'Hari ini' : (dayMatch ? dayMatch[1] : 'Hari ini'));
      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');
      return {
        hasExplicitTime: true,
        iso: base.toISOString(),
        label: `${dayLabel} ${hh}:${mm}`
      };
    }
    if (hasTomorrow || dayMatch) {
      return {
        hasExplicitTime: false,
        iso: '',
        label: hasTomorrow ? 'Besok' : dayMatch[1]
      };
    }
    return { hasExplicitTime: false, iso: '', label: '' };
  }

  function resolveFileFromHistory(history) {
    if (!Array.isArray(history)) return '';
    for (let i = history.length - 1; i >= 0; i--) {
      const text = String(history[i]?.text || history[i]?.content || '');
      const f = extractQuotedOrFilename(text);
      if (f) return f;
    }
    return '';
  }

  /**
   * Understand & Plan: detects intent, ambiguity/clarification needs, multi-step analysis/content chaining,
   * personal agenda vs recurring automation scheduling, and offline-local routing.
   */
  function detectChatAgentIntent(rawText, opts = {}) {
    const q = String(rawText || '').trim();
    if (!q) {
      return { shouldUseAgent: false, needsClarification: false, reason: 'empty', requiresCompanion: false, steps: [] };
    }
    const norm = normalizeIndonesian(q);
    const routingPolicy = String(opts.routingPolicy || 'auto');
    const isOnline = opts.isOnline !== false;
    const isStrictOffline = routingPolicy === 'offline-local' || !isOnline;
    const history = Array.isArray(opts.conversationHistory) ? opts.conversationHistory : [];
    const steps = [];
    let order = 1;

    const pushStep = (s) => {
      const sensitive = SENSITIVE_TOOLS.has(s.tool) || Boolean(s.requiresApproval);
      steps.push({
        id: 'chat-step-' + order,
        order: order++,
        title: s.title,
        agentRole: s.agentRole || (s.target === 'cloud' ? 'analyst' : 'executor'),
        target: s.target || 'desktop-companion',
        tool: s.tool,
        args: s.args || {},
        contentFromPriorStep: Boolean(s.contentFromPriorStep),
        riskLevel: sensitive ? (s.tool === 'files.delete' ? 'high' : 'medium') : 'low',
        requiresApproval: sensitive,
        needsCompanion: (s.target || 'desktop-companion') !== 'cloud',
        preview: s.preview || ('Menjalankan tool ' + s.tool),
        rollbackStrategy: sensitive
          ? (s.rollbackStrategy || 'Backup otomatis dibuat sebelum eksekusi dan dapat di-rollback dari panel Audit.')
          : 'Read-only / non-destruktif (tidak mengubah state permanen).'
      });
    };

    // Detect whether user wants deep analysis / recommendations / substantive report writing
    const asksAnalysis = /\b(?:analisis|evaluasi|rekomendasi|saran|bandingkan|kenapa|penyebab|diagnosa|optimal|upgrade|bagus\s+tidak|aman\s+tidak|rangkum|ringkas|kesimpulan)\b/i.test(norm);
    const asksSubstantiveDoc = /\b(?:buat\s+laporan|tulis\s+laporan|simpan\s+laporan|laporan\s+(?:pekerjaan|kinerja|analisis|harian|mingguan|sistem|jaringan|perangkat)|buat\s+dokumen|tulis\s+dokumen|buat\s+ringkasan|simpan\s+analisis|simpan\s+hasil)\b/i.test(norm);

    // Detect recurring schedule-only requests FIRST so "jadwalkan cek wifi setiap 30 menit" doesn't also run an unrequested immediate check
    const asksScheduleList = /\b(?:lihat\s+jadwal|daftar\s+jadwal|cek\s+jadwal|lihat\s+agenda|daftar\s+agenda|cek\s+agenda)\b/i.test(norm);
    const asksScheduleCreate = /\b(?:jadwalkan|buat\s+jadwal|tambah\s+jadwal|susun\s+jadwal|atur\s+jadwal|buat\s+agenda|tambah\s+agenda|ingatkan\s+saya)\b/i.test(norm);
    const isSystemAutomationSchedule = asksScheduleCreate && /\b(?:setiap|tiap|per)\s+\d+\s*(?:menit|jam)\b/i.test(norm) && /\b(?:cpu|ram|pc|laptop|performa|perangkat|sistem|jaringan|wifi|network|ollama|diagnos)\b/i.test(norm);
    const isPureRecurringSchedule = isSystemAutomationSchedule && !/\b(?:lalu|kemudian|sekarang|dan\s+jadwalkan|buat\s+laporan)\b/i.test(norm);

    // 1. Hardware / Device / CPU / RAM / Performance / Ollama Diagnostics
    const asksDeviceDiag = !isPureRecurringSchedule && (
      /\b(?:cpu|prosesor|processor|ram|memori\s+(?:laptop|pc|perangkat|sistem)|performa\s+(?:laptop|pc|perangkat|sistem)|spesifikasi|spek\s+(?:laptop|pc|perangkat)|kesehatan\s+perangkat|uptime|status\s+ollama|cek\s+ollama|model\s+ollama)\b/i.test(norm) ||
      /\b(?:cek|periksa|lihat|berapa|apa|tampilkan|info|status|baca|akses|analisis|evaluasi)\b[\s\S]{0,40}\b(?:laptop|pc|perangkat|hardware|sistem\s+windows|cpu|ram|storage|penyimpanan|disk)\b/i.test(norm) ||
      /\b(?:bisa|apakah\s+(?:kamu|anda|nova)\s+bisa)\s+(?:cek|akses|baca|lihat)\s+(?:laptop|pc|perangkat|cpu|ram|sistem)\b/i.test(norm) ||
      /\blaptop\s+(?:saya\s+)?(?:lambat|panas|berat)\b/i.test(norm)
    );

    if (asksDeviceDiag) {
      pushStep({
        title: 'Baca Metrik Perangkat Nyata (CPU, RAM, OS, Ollama)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'system.diagnostics',
        args: {},
        preview: 'Membaca metrik nyata CPU, RAM, OS, uptime, folder sandbox, dan status Ollama lokal.'
      });
    }

    // 2. Network Optimizer (Sensitive) vs Network Diagnostics (Read-Only)
    const asksFlushDns = /\b(?:flush\s*dns|bersihkan\s+(?:cache\s+)?dns|segarkan\s+(?:cache\s+)?dns|optimasi\s+(?:jaringan|wifi|wi-fi|internet))\b/i.test(norm);
    const asksNetDiag = !isPureRecurringSchedule && /\b(?:wifi|wi-fi|jaringan|network|ping|packet\s*loss|jitter|gateway|interferensi|link\s*speed|kecepatan\s+internet|speed\s*test|cek\s+dns|cek\s+internet|internet\s+lambat)\b/i.test(norm);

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
        title: 'Diagnosis Jaringan & Wi-Fi Nyata (Read-Only)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'network.diagnostics',
        args: {},
        preview: 'Memeriksa Wi-Fi, link speed, kecepatan internet median, DNS lookup, ping/p95, jitter, packet loss, dan interferensi secara read-only.'
      });
    }

    // 3. File Operations inside allowlisted NovaWorkspace (with Ambiguity/Clarification detection!)
    const explicitFile = extractQuotedOrFilename(q);
    const inferredFile = explicitFile || (/\b(?:file\s+(?:itu|tadi|barusan|tersebut))\b/i.test(norm) ? resolveFileFromHistory(history) : '');

    const asksDeleteFile = /\b(?:hapus\s+file|delete\s+file)\b/i.test(norm);
    const asksReadFile = /\b(?:baca\s+file|isi\s+file|tampilkan\s+file|analisis\s+file|rangkum\s+file|ringkas\s+file)\b/i.test(norm);
    const asksWriteNamedFile = /\b(?:buat\s+file|tulis\s+file|simpan\s+(?:ke\s+)?file)\b/i.test(norm) || (Boolean(explicitFile) && /\b(?:simpan\s+ke|tulis\s+ke|ekspor\s+ke|simpan\s+sebagai)\b/i.test(norm));
    const asksListFiles = /\b(?:daftar\s+file|list\s+file|lihat\s+folder|isi\s+folder|cek\s+file|lihat\s+file|cek\s+workspace|isi\s+workspace|novaworkspace|file\s+apa\s+saja)\b/i.test(norm);

    if (asksDeleteFile) {
      if (!inferredFile) {
        return {
          shouldUseAgent: true,
          needsClarification: true,
          reason: 'missing_filename_for_delete',
          requiresCompanion: false,
          clarifyingQuestion: 'File mana di `NovaWorkspace` yang ingin Anda hapus? Sebutkan nama file lengkapnya (misalnya `catatan.md`) agar saya tidak salah menghapus file.',
          steps: []
        };
      }
      pushStep({
        title: `Hapus File "${inferredFile}"`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.delete',
        args: { path: inferredFile },
        requiresApproval: true,
        preview: `Menghapus file "${inferredFile}" di NovaWorkspace (wajib persetujuan + backup rollback otomatis).`
      });
    } else if (asksReadFile) {
      if (!inferredFile) {
        return {
          shouldUseAgent: true,
          needsClarification: true,
          reason: 'missing_filename_for_read',
          requiresCompanion: false,
          clarifyingQuestion: 'File mana di `NovaWorkspace` yang ingin Anda baca atau analisis? Sebutkan nama filenya, atau katakan `"lihat daftar file di workspace"` untuk mengecek file yang tersedia.',
          steps: []
        };
      }
      pushStep({
        title: `Baca File "${inferredFile}"`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'files.read',
        args: { path: inferredFile },
        preview: `Membaca isi file "${inferredFile}" di NovaWorkspace secara read-only.`
      });
    } else if (asksListFiles) {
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
    const appMatch = norm.match(/\bbuka\s+(?:aplikasi\s+)?(notepad|calculator|kalkulator|explorer|vscode|vs\s*code)\b/i);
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
        preview: `Membuka aplikasi allowlist "${app}" di Windows lokal dengan verifikasi proses aktif (wajib persetujuan).`
      });
    }

    // 5. NOVA Pilot (Read-Only Window Inspection vs Screenshot Approval)
    if (/\b(?:screenshot\s+layar|ambil\s+screenshot|tangkap\s+layar)\b/i.test(norm)) {
      pushStep({
        title: 'Ambil Screenshot Layar (NOVA Pilot)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.screenshot',
        args: {},
        requiresApproval: true,
        preview: 'Mengambil tangkapan layar via NOVA Pilot (wajib Pilot diaktifkan + persetujuan).'
      });
    } else if (/\b(?:jendela\s+aktif|window\s+aktif|aplikasi\s+(?:apa\s+)?yang\s+(?:sedang\s+)?(?:terbuka|jalan|aktif)|inspect\s+screen|cek\s+layar\s+aktif)\b/i.test(norm)) {
      pushStep({
        title: 'Inspeksi Jendela Aktif (NOVA Pilot Read-Only)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Membaca daftar jendela aktif dan PID di Windows secara read-only.'
      });
    }

    // 6. CRITICAL FIX: Distinguish PERSONAL AGENDA / SCHEDULE vs RECURRING SYSTEM AUTOMATION!
    if (asksScheduleList) {
      pushStep({
        title: 'Daftar Jadwal & Agenda Lokal',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'scheduler.list',
        args: {},
        preview: 'Membaca daftar agenda dan otomatisasi terjadwal di Desktop Companion secara read-only.'
      });
    } else if (isSystemAutomationSchedule) {
      const minMatch = norm.match(/(\d{1,4})\s*menit/);
      const hourMatch = norm.match(/(\d{1,3})\s*jam/);
      const intervalMinutes = minMatch
        ? Math.max(1, Math.min(10080, Number(minMatch[1])))
        : (hourMatch ? Math.max(1, Math.min(10080, Number(hourMatch[1]) * 60)) : 60);
      const action = /\b(?:jaringan|wifi|network)\b/i.test(norm) ? 'network.diagnostics' : 'system.diagnostics';
      pushStep({
        title: `Otomatisasi ${action} Setiap ${intervalMinutes} Menit`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'scheduler.add',
        args: { kind: 'interval', name: q.slice(0, 80), intervalMinutes, action },
        requiresApproval: true,
        preview: `Menjadwalkan otomatisasi read-only "${action}" setiap ${intervalMinutes} menit (wajib persetujuan).`
      });
    } else if (asksScheduleCreate) {
      // Personal agenda / schedule for tomorrow / specific time — NEVER route to 60-min system.diagnostics!
      const schedTime = extractScheduleTime(q);
      const hasTopic = q.replace(/\b(?:tolong|buat|buatin|bikin|susun|atur|tambah|jadwalkan|jadwal|agenda|ingatkan|saya|untuk|besok|hari|ini|jam|pukul|pagi|siang|sore|malam|dong|ya|\d{1,2}(?:[.:]\d{2})?)\b/gi, '').trim().length >= 3;
      if (!hasTopic && !schedTime.hasExplicitTime) {
        return {
          shouldUseAgent: true,
          needsClarification: true,
          reason: 'ambiguous_schedule_request',
          requiresCompanion: false,
          clarifyingQuestion: 'Agar jadwalnya tepat, kegiatan/agenda apa saja yang ingin dijadwalkan, untuk hari/tanggal apa, dan mulai jam berapa?',
          steps: []
        };
      }
      // Step 1: Always synthesize a real, structured personal schedule/agenda with LLM!
      pushStep({
        title: 'Susun Jadwal & Agenda Terstruktur',
        agentRole: 'analyst',
        target: isStrictOffline ? 'ollama-local' : 'cloud',
        tool: isStrictOffline ? 'ollama.chat' : 'reasoning.synthesize',
        args: {
          instruction: `Susun agenda/jadwal yang konkret, realistis, dan terstruktur lengkap dengan blok waktu untuk permintaan pengguna: "${q}". Sertakan prioritas dan persiapan singkat.`,
          prompt: `Susun agenda/jadwal terstruktur dengan blok waktu untuk: ${q}`
        },
        preview: 'Menyusun rencana jadwal dan blok waktu yang konkret sesuai permintaan Anda.'
      });
      // Step 2: If an explicit time/event was given AND Companion is connected, ALSO offer saving it as a real local reminder/agenda item (with approval!)
      if (schedTime.hasExplicitTime && opts.companionConnected) {
        pushStep({
          title: `Simpan Pengingat Agenda (${schedTime.label})`,
          agentRole: 'executor',
          target: 'desktop-companion',
          tool: 'scheduler.add',
          args: {
            kind: 'agenda',
            name: q.slice(0, 100),
            scheduledFor: schedTime.iso || schedTime.label,
            notes: `Jadwal: ${schedTime.label} — ${q}`,
            action: 'agenda.reminder'
          },
          requiresApproval: true,
          preview: `Menyimpan pengingat agenda "${q.slice(0, 80)}" pada ${schedTime.label} di Desktop Companion (wajib persetujuan).`
        });
      }
    }

    // 7. Chain LLM Analysis / Substantive Content Generation BEFORE files.write (NEVER hardcoded 3-line stubs!)
    const needsSynthesisAfterReadOrDiag =
      (steps.some((s) => s.tool === 'system.diagnostics' || s.tool === 'network.diagnostics' || s.tool === 'files.read') && (asksAnalysis || asksSubstantiveDoc)) ||
      asksSubstantiveDoc ||
      asksWriteNamedFile;

    if (needsSynthesisAfterReadOrDiag && !steps.some((s) => s.tool === 'reasoning.synthesize' || s.tool === 'ollama.chat')) {
      const targetDoc = explicitFile || (asksSubstantiveDoc ? `laporan-${new Date().toISOString().slice(0, 10)}.md` : '');
      const synthInstruction = (asksSubstantiveDoc || asksWriteNamedFile)
        ? `Tulis konten dokumen/laporan Markdown yang LENGKAP, SUBSTANTIF, dan SIAP PAKAI (minimal memiliki Ringkasan Eksekutif, Temuan/Data Utama dari bukti langkah sebelumnya bila ada, Analisis, dan Rekomendasi/Tindak Lanjut konkret) untuk memenuhi permintaan: "${q}". Jangan menulis template kosong atau placeholder.`
        : `Analisis secara mendalam seluruh data NYATA dari bukti langkah sebelumnya untuk menjawab: "${q}". Wajib sebutkan angka/metrik asli yang terukur dan berikan rekomendasi konkret yang bisa langsung dilakukan.`;
      pushStep({
        title: (asksSubstantiveDoc || asksWriteNamedFile) ? 'Susun Isi Dokumen/Laporan Substantif' : 'Analisis Berbasis Data Nyata & Rekomendasi',
        agentRole: 'analyst',
        target: isStrictOffline ? 'ollama-local' : 'cloud',
        tool: isStrictOffline ? 'ollama.chat' : 'reasoning.synthesize',
        args: { instruction: synthInstruction, prompt: synthInstruction },
        preview: (asksSubstantiveDoc || asksWriteNamedFile)
          ? `Menyusun isi lengkap dokumen${targetDoc ? ' "' + targetDoc + '"' : ''} berbasis bukti nyata sebelum disimpan.`
          : 'Menganalisis data nyata yang terbaca dan menyusun rekomendasi konkret.'
      });
    }

    // 8. If user explicitly asked to SAVE/WRITE a file or report, chain files.write AFTER synthesis using contentFromPriorStep!
    if ((asksSubstantiveDoc || asksWriteNamedFile) && !steps.some((s) => s.tool === 'files.write')) {
      const dateTag = new Date().toISOString().slice(0, 10);
      const targetFile = explicitFile || `laporan-${dateTag}.md`;
      // Only write to disk if user asked to save/write a file OR explicitly named a file (or asked "buat laporan" with Companion connected)
      const wantsFileWrite = Boolean(explicitFile) || /\b(?:simpan|tulis\s+file|buat\s+file|ke\s+file|simpan\s+laporan|workspace)\b/i.test(norm) || (asksSubstantiveDoc && Boolean(opts.companionConnected));
      if (wantsFileWrite) {
        pushStep({
          title: `Simpan Dokumen "${targetFile}" ke NovaWorkspace`,
          agentRole: 'executor',
          target: 'desktop-companion',
          tool: 'files.write',
          args: { path: targetFile, content: '' },
          contentFromPriorStep: true,
          requiresApproval: true,
          preview: `Menyimpan dokumen lengkap "${targetFile}" hasil penyusunan NOVA ke NovaWorkspace (wajib persetujuan + backup rollback).`
        });
      }
    }

    // 9. Strict Offline-Local Mode: route ALL prompts to local Ollama, NEVER cloud!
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
      return { shouldUseAgent: false, needsClarification: false, reason: 'general_chat', requiresCompanion: false, steps: [] };
    }

    return {
      shouldUseAgent: true,
      needsClarification: false,
      reason: isStrictOffline ? 'offline_local_policy' : 'agent_workflow_intent',
      requiresCompanion: steps.some((s) => s.needsCompanion),
      steps
    };
  }

  /**
   * Data-driven substantive local analysis when cloud LLM is unavailable or offline.
   * Uses ACTUAL measured metrics (never generic boilerplate).
   */
  function buildEvidenceGroundedAnalysis(goal, evidence) {
    const sections = [];
    const diagEv = (evidence || []).find((e) => e.ok && e.tool === 'system.diagnostics' && e.data);
    const netEv = (evidence || []).find((e) => e.ok && e.tool === 'network.diagnostics' && e.data);
    const readEv = (evidence || []).find((e) => e.ok && e.tool === 'files.read' && e.data);

    if (diagEv) {
      const d = diagEv.data;
      const pct = d.usedMemPct != null ? d.usedMemPct : d.usedMemPercent;
      const recs = [];
      if (pct >= 85) recs.push(`Penggunaan RAM tinggi (${pct}%, sisa ${d.freeMemMB} MB). Tutup tab browser atau aplikasi berat yang tidak dipakai agar sistem tidak melakukan swap ke disk.`);
      else if (pct >= 70) recs.push(`Penggunaan RAM menengah-tinggi (${pct}%, tersisa ${d.freeMemMB} MB dari ${d.totalMemMB} MB). Masih aman untuk kerja harian, hindari menjalankan model LLM lokal besar (>3B) bersamaan dengan banyak tab.`);
      else recs.push(`Kapasitas RAM dalam kondisi sehat (${pct}% terpakai, masih bebas ${d.freeMemMB} MB dari ${d.totalMemMB} MB).`);

      if ((d.cpuCores || 0) <= 4) {
        recs.push(`CPU ${d.cpuModel} memiliki ${d.cpuCores} core/thread — ideal dipasangkan dengan model lokal ringan seperti qwen2.5:1.5b untuk offline, dan Gemini Flash untuk tugas berat.`);
      }
      if (d.uptimeMinutes > 10080) {
        recs.push(`Uptime perangkat sudah ${Math.round(d.uptimeMinutes / 1440)} hari (${d.uptimeMinutes} menit). Pertimbangkan restart berkala agar memori kernel Windows tetap segar.`);
      }
      if (d.ollama?.running) {
        recs.push(`Ollama lokal aktif (${(d.ollama.models || []).join(', ') || 'tanpa model'}) — siap dipakai mode offline 0 byte ke cloud.`);
      } else {
        recs.push('Ollama lokal belum aktif — jalankan `Start-NOVA-Companion.bat` atau `ollama serve` bila ingin mengaktifkan mode offline.');
      }

      sections.push([
        `# Analisis & Rekomendasi Perangkat (${d.hostname || 'Windows'})`,
        '',
        '## 1. Ringkasan Data Terukur',
        `- **Perangkat & OS:** ${d.hostname || '-'} (${d.platform || '-'} ${d.arch || ''} ${d.release || ''})`,
        `- **Prosesor:** ${d.cpuModel} (${d.cpuCores} core)`,
        `- **Memori RAM:** ${d.freeMemMB} MB bebas dari ${d.totalMemMB} MB (${pct}% terpakai)`,
        `- **Uptime:** ${d.uptimeMinutes} menit`,
        `- **Ollama Lokal:** ${d.ollama?.running ? 'Aktif (' + ((d.ollama.models || []).join(', ') || 'belum ada model') + ')' : 'Tidak aktif'}`,
        '',
        '## 2. Analisis & Rekomendasi Konkret',
        ...recs.map((r) => `- ${r}`)
      ].join('\n'));
    }

    if (netEv) {
      const n = netEv.data;
      const wifi = n.wifi || {};
      const speed = n.internetSpeed || {};
      const dns = n.dns || n.dnsLookup || {};
      const ping = n.internetPing || {};
      const dnsFailed = dns.failedCount != null ? dns.failedCount : (dns.failed || 0);
      const dnsSamples = dns.totalTrials != null ? dns.totalTrials : (dns.samples || 0);
      const lossPct = ping.packetLossPct != null ? ping.packetLossPct : (ping.lossPercent != null ? ping.lossPercent : 0);
      const recs = [];
      if ((dns.medianMs || 0) > 120 || dnsFailed > 0) {
        recs.push(`Resolusi DNS lambat (median ${dns.medianMs} ms, gagal ${dnsFailed}/${dnsSamples}). Jalankan Flush DNS (memerlukan persetujuan) atau periksa resolver DNS.`);
      } else {
        recs.push(`Resolusi DNS normal (median ${dns.medianMs ?? '-'} ms) — Flush DNS tidak diperlukan saat ini.`);
      }
      if (lossPct > 0) {
        recs.push(`Terdeteksi packet loss ${lossPct}% ke 1.1.1.1 — periksa stabilitas jalur Wi-Fi/ISP.`);
      } else {
        recs.push(`Kestabilan ping baik (median ${ping.medianMs ?? '-'} ms, p95 ${ping.p95Ms ?? '-'} ms, jitter ${ping.jitterMs ?? '-'} ms, loss 0%).`);
      }
      if (wifi.signalPercent != null && wifi.signalPercent < 65) {
        recs.push(`Sinyal Wi-Fi ${wifi.ssid || ''} lemah (${wifi.signalPercent}%) — dekatkan posisi ke router atau gunakan band 5 GHz bebas halangan.`);
      }
      sections.push([
        `# Analisis Jaringan (${wifi.ssid || 'Koneksi Aktif'})`,
        '',
        '## 1. Metrik Terukur',
        `- **Wi-Fi Link:** ${wifi.ssid || '-'} (${wifi.signalPercent ?? '-'}%, ${wifi.band || '-'}, Link ${wifi.receiveMbps ?? '-'}/${wifi.transmitMbps ?? '-'} Mbps)`,
        `- **Kecepatan Internet:** Download ${speed.downloadMbps ?? 'N/A'} Mbps · Upload ${speed.uploadMbps ?? 'N/A'} Mbps`,
        `- **DNS & Ping:** DNS median ${dns.medianMs ?? 'N/A'} ms · Ping median ${ping.medianMs ?? 'N/A'} ms · Jitter ${ping.jitterMs ?? 'N/A'} ms · Loss ${lossPct}%`,
        '',
        '## 2. Rekomendasi',
        ...recs.map((r) => `- ${r}`)
      ].join('\n'));
    }

    if (readEv) {
      const content = String(readEv.data.content || readEv.output || '');
      const lineCount = content.split(/\r?\n/).length;
      const wordCount = content.trim() ? content.trim().split(/\s+/).length : 0;
      sections.push([
        `# Ringkasan & Analisis File \`${readEv.data.path || ''}\``,
        `- **Statistik:** ${lineCount} baris · ${wordCount} kata · ${readEv.data.size ?? Buffer.byteLength(content, 'utf8')} byte`,
        `- **Cuplikan Utama:**`,
        content.slice(0, 600)
      ].join('\n'));
    }

    if (!sections.length) {
      const norm = normalizeIndonesian(goal);
      if (/\b(?:jadwal|agenda|ingatkan|meeting|rapat)\b/i.test(norm)) {
        const t = extractScheduleTime(goal);
        const topic = String(goal || '').trim();
        sections.push([
          `# Rencana Agenda (${t.label || 'Sesuai Permintaan'})`,
          `- **Kegiatan Utama:** ${topic}`,
          `- **Waktu Mulai:** ${t.label || 'Menunggu konfirmasi jam'}`,
          `- **Persiapan (15 menit sebelumnya):** Siapkan catatan, materi utama, dan pastikan perangkat/koneksi siap.`,
          `- **Tindak Lanjut:** Catat keputusan dan action items setelah agenda selesai.`
        ].join('\n'));
      }
    }

    return sections.join('\n\n').trim();
  }

  /**
   * Semantic & Structural Acceptance Verifier (Observe -> Verify -> Correct gate).
   */
  function evaluateAcceptance(goal, steps, evidence) {
    const issues = [];
    const normGoal = normalizeIndonesian(goal);
    const evList = Array.isArray(evidence) ? evidence : [];
    const stepList = Array.isArray(steps) ? steps : [];

    // Rule 1: Any failed executed step must be flagged honestly
    const failed = evList.filter((e) => !e.ok);
    if (failed.length) {
      issues.push({
        code: 'STEP_FAILED',
        severity: 'high',
        message: `Langkah gagal dieksekusi: ${failed.map((f) => `${f.tool} (${f.error || 'error'})`).join('; ')}`
      });
    }

    // Rule 2: Personal agenda/schedule MUST NOT be misrouted to system.diagnostics!
    const isPersonalAgenda = /\b(?:jadwal|agenda)\b/i.test(normGoal) && /\b(?:besok|rapat|meeting|belajar|kerja|olahraga|kegiatan|jam|pukul|acara)\b/i.test(normGoal);
    if (isPersonalAgenda && stepList.some((s) => s.tool === 'scheduler.add' && s.args?.action === 'system.diagnostics')) {
      issues.push({
        code: 'WRONG_SCHEDULE_ACTION',
        severity: 'critical',
        message: 'Permintaan agenda pribadi salah diarahkan ke scheduler system.diagnostics.'
      });
    }

    // Rule 3: Substantive report/document MUST NOT be a short stub/template!
    const writeStep = stepList.find((s) => s.tool === 'files.write');
    if (writeStep) {
      const content = String(writeStep.args?.content || '');
      if (!content.trim() || content.trim().length < 100 || STUB_CONTENT_RE.test(content)) {
        issues.push({
          code: 'STUB_DOCUMENT_CONTENT',
          severity: 'high',
          recoverable: true,
          message: 'Konten dokumen terlalu singkat atau masih berupa stub/template kosong.'
        });
      }
    }

    // Rule 4: Laptop/network analysis MUST reference real measured data, not generic refusal!
    const diagEv = evList.find((e) => e.ok && e.tool === 'system.diagnostics' && e.data);
    const synthEv = evList.find((e) => e.ok && (e.tool === 'reasoning.synthesize' || e.tool === 'ollama.chat'));
    if (diagEv && synthEv) {
      const txt = String(synthEv.output || '');
      if (/tidak bisa mengakses perangkat|tidak memiliki akses ke perangkat/i.test(txt)) {
        issues.push({
          code: 'FALSE_REFUSAL_DESPITE_EVIDENCE',
          severity: 'critical',
          recoverable: true,
          message: 'Model mengaku tidak bisa mengakses perangkat padahal data diagnosis nyata sudah tersedia.'
        });
      }
      const hasCpuOrRam = txt.includes(String(diagEv.data.totalMemMB)) ||
        txt.toLowerCase().includes(String(diagEv.data.cpuModel || '').split(' ')[0].toLowerCase()) ||
        /\b(ram|cpu|memori|core|gb|mb)\b/i.test(txt);
      if (!hasCpuOrRam || txt.trim().length < 80) {
        issues.push({
          code: 'INSUFFICIENT_ANALYSIS',
          severity: 'medium',
          recoverable: true,
          message: 'Hasil analisis belum merujuk data perangkat yang sebenarnya secara memadai.'
        });
      }
    }

    // Rule 5: apps.open must have process verification
    const appEv = evList.find((e) => e.ok && e.tool === 'apps.open');
    if (appEv && appEv.data && appEv.data.verified === false) {
      issues.push({
        code: 'APP_LAUNCH_UNVERIFIED',
        severity: 'medium',
        message: `Peluncuran aplikasi ${appEv.data.app || ''} belum terverifikasi berjalan.`
      });
    }

    return {
      verified: issues.length === 0,
      recoverable: issues.some((i) => i.recoverable),
      issues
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
      const dns = data.dns || data.dnsLookup || {};
      const ping = data.internetPing || {};
      const dnsFailed = dns.failedCount != null ? dns.failedCount : (dns.failed || 0);
      const dnsSamples = dns.totalTrials != null ? dns.totalTrials : (dns.samples || 0);
      const lossPct = ping.packetLossPct != null ? ping.packetLossPct : ping.lossPercent;
      const lines = [
        `✅ **Hasil Diagnosis Jaringan Nyata (Read-Only)**`,
        `- **Wi-Fi Link:** ${wifi.ssid || 'Tidak terdeteksi'} (${wifi.signalPercent != null ? wifi.signalPercent + '%' : '-'}, ${wifi.band || '-'}, Link ${wifi.receiveMbps || '-'}/${wifi.transmitMbps || '-'} Mbps)`,
        `- **Kecepatan Internet (Median):** Download ${speed.downloadMbps != null ? speed.downloadMbps + ' Mbps' : 'N/A'} · Upload ${speed.uploadMbps != null ? speed.uploadMbps + ' Mbps' : 'N/A'}`,
        `- **DNS Lookup:** Median ${dns.medianMs != null ? dns.medianMs + ' ms' : 'N/A'} (gagal ${dnsFailed}/${dnsSamples})`,
        `- **Ping 1.1.1.1:** Median ${ping.medianMs != null ? ping.medianMs + ' ms' : 'N/A'} · p95 ${ping.p95Ms != null ? ping.p95Ms + ' ms' : 'N/A'} · Jitter ${ping.jitterMs != null ? ping.jitterMs + ' ms' : 'N/A'} · Packet Loss ${lossPct != null ? lossPct + '%' : 'N/A'}`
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
      if (!jobs.length) return `✅ **Jadwal & Agenda Lokal:** Belum ada jadwal aktif.`;
      return `✅ **Jadwal & Agenda Lokal (${jobs.length}):**\n` + jobs.map((j) =>
        j.kind === 'agenda'
          ? `- \`${j.id}\` — **${j.name}** (Agenda · ${j.scheduledFor || 'terjadwal'})`
          : `- \`${j.id}\` — ${j.name} (${j.action}, setiap ${j.intervalMinutes} menit)`
      ).join('\n');
    }

    if (ev.tool === 'scheduler.add' && data) {
      return data.kind === 'agenda'
        ? `✅ **Agenda Disimpan:** \`${data.id}\` — **${data.name}** (${data.scheduledFor || 'terjadwal'})`
        : `✅ **Otomatisasi Dijadwalkan:** \`${data.id}\` — ${data.name} (${data.action}, setiap ${data.intervalMinutes} menit)`;
    }

    if (ev.tool === 'reasoning.synthesize' || ev.tool === 'ollama.chat') {
      return String(rawOut || '').trim() || 'Model tidak mengembalikan teks.';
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
    normalizeIndonesian,
    extractQuotedOrFilename,
    extractScheduleTime,
    detectChatAgentIntent,
    buildEvidenceGroundedAnalysis,
    evaluateAcceptance,
    formatStepOutput,
    formatExecutionSummary
  };
});
