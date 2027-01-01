/* global window, module */
'use strict';

/**
 * NOVA AI — Shared Understanding, WIB Timezone (Asia/Jakarta, UTC+7),
 * Deterministic CSV Arithmetic, Anti-Hallucination Clarification Gate & Acceptance Verifier.
 * Shared between Browser (web/agent-ui.js, web/app.js) and Node (web/lib/agent.js, tests).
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
    'network.optimize',
    'excel.write'
  ]);

  const STUB_CONTENT_RE = /Tujuan:\s*[\s\S]*Dibuat oleh NOVA AI Personal Agent\.?\s*$/i;
  const WIB_OFFSET_MS = 7 * 3600 * 1000;
  const ID_DAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const ID_MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

  /**
   * Compute exact WIB (Asia/Jakarta, UTC+7) calendar date/time regardless of server UTC timezone.
   */
  function getWibDateParts(dateInput = new Date(), addDays = 0) {
    const baseMs = (dateInput instanceof Date ? dateInput.getTime() : Date.now()) + (addDays * 24 * 3600 * 1000);
    const wib = new Date(baseMs + WIB_OFFSET_MS);
    const year = wib.getUTCFullYear();
    const month = wib.getUTCMonth() + 1;
    const day = wib.getUTCDate();
    const hour = wib.getUTCHours();
    const minute = wib.getUTCMinutes();
    const pad = (n) => String(n).padStart(2, '0');
    const ymd = `${year}-${pad(month)}-${pad(day)}`;
    const dayName = ID_DAYS[wib.getUTCDay()];
    const monthName = ID_MONTHS[month - 1];
    return {
      year,
      month,
      day,
      hour,
      minute,
      ymd,
      dayName,
      dateReadable: `${dayName}, ${day} ${monthName} ${year}`,
      timeReadable: `${pad(hour)}:${pad(minute)} WIB`
    };
  }

  function formatWibIso(year, month, day, hour = 9, minute = 0) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+07:00`;
  }

  function formatRupiah(n) {
    const rounded = Math.round(Number(n) || 0);
    return 'Rp ' + rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }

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

  function extractScheduleTime(raw, nowDate = new Date()) {
    const q = String(raw || '');
    const norm = normalizeIndonesian(q);
    const timeMatch = norm.match(/\b(?:jam|pukul)\s*(\d{1,2})(?:[.:](\d{2}))?\s*(pagi|siang|sore|malam|wib)?\b/i)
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

    const addDays = hasTomorrow ? 1 : (dayMatch && dayMatch[1] === 'lusa' ? 2 : 0);
    const wibTarget = getWibDateParts(nowDate, addDays);

    if (hour !== null) {
      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');
      const dayLabel = hasTomorrow ? 'Besok' : (hasToday ? 'Hari ini' : (dayMatch ? dayMatch[1] : 'Hari ini'));
      return {
        hasExplicitTime: true,
        timezone: 'WIB (UTC+7)',
        iso: formatWibIso(wibTarget.year, wibTarget.month, wibTarget.day, hour, minute),
        ymd: wibTarget.ymd,
        dateReadable: wibTarget.dateReadable,
        label: `${dayLabel} ${hh}:${mm} WIB`
      };
    }
    if (hasTomorrow || dayMatch) {
      return {
        hasExplicitTime: false,
        timezone: 'WIB (UTC+7)',
        iso: '',
        ymd: wibTarget.ymd,
        dateReadable: wibTarget.dateReadable,
        label: hasTomorrow ? `Besok (${wibTarget.dateReadable})` : dayMatch[1]
      };
    }
    return { hasExplicitTime: false, timezone: 'WIB (UTC+7)', iso: '', ymd: wibTarget.ymd, dateReadable: wibTarget.dateReadable, label: '' };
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
   * Detect if the user is replying to a previous NOVA clarification question in conversationHistory.
   */
  function detectClarificationFollowUp(q, history) {
    if (!Array.isArray(history) || history.length < 2) return null;
    const lastNova = [...history].reverse().find((h) => h.role === 'assistant');
    if (!lastNova) return null;
    const novaTxt = String(lastNova.text || '');
    if (!/Klarifikasi Diperlukan/i.test(novaTxt)) return null;
    const prevUser = [...history].reverse().find((h) => h.role === 'user');
    const prevGoal = String(prevUser?.text || '').trim();
    if (!prevGoal) return null;
    if (/laporan pekerjaan/i.test(novaTxt)) {
      return { kind: 'work_report_followup', prevGoal, details: q };
    }
    if (/jadwal pekerjaan/i.test(novaTxt) || /kegiatan\/agenda apa saja/i.test(novaTxt)) {
      return { kind: 'schedule_followup', prevGoal, details: q };
    }
    return null;
  }

  /**
   * Understand & Plan: detects intent, ambiguity/clarification needs (anti-hallucination!),
   * WIB dates, multi-step analysis/content chaining, personal agenda vs recurring automation,
   * and offline-local routing.
   */
  function detectChatAgentIntent(rawText, opts = {}) {
    const q = String(rawText || '').trim();
    if (!q) {
      return { shouldUseAgent: false, needsClarification: false, reason: 'empty', requiresCompanion: false, steps: [] };
    }
    const nowDate = opts.now instanceof Date ? opts.now : new Date();
    const wibToday = getWibDateParts(nowDate, 0);
    const wibTomorrow = getWibDateParts(nowDate, 1);
    const history = Array.isArray(opts.conversationHistory) ? opts.conversationHistory : [];
    const routingPolicy = String(opts.routingPolicy || 'auto');
    const isOnline = opts.isOnline !== false;
    const isStrictOffline = routingPolicy === 'offline-local' || !isOnline;

    // Handle direct follow-up reply to NOVA's clarification question!
    const followUp = detectClarificationFollowUp(q, history);
    if (followUp) {
      if (followUp.kind === 'work_report_followup') {
        const combined = `${followUp.prevGoal} — Detail pekerjaan nyata dari pengguna: ${followUp.details}`;
        const explicitF = extractQuotedOrFilename(combined);
        const isDesign = /desain\s+grafis|desain/i.test(followUp.prevGoal);
        const targetFile = explicitF || (isDesign ? `laporan-desain-grafis-${wibToday.ymd}.md` : `laporan-pekerjaan-${wibToday.ymd}.md`);
        const steps = [
          {
            id: 'chat-step-1',
            order: 1,
            title: 'Susun Laporan Pekerjaan Nyata (Tanpa Mengarang)',
            agentRole: 'analyst',
            target: isStrictOffline ? 'ollama-local' : 'cloud',
            tool: isStrictOffline ? 'ollama.chat' : 'reasoning.synthesize',
            args: {
              instruction: `Susun laporan pekerjaan harian dalam Markdown untuk tanggal ${wibToday.dateReadable} WIB HANYA berdasarkan fakta yang diberikan pengguna berikut: "${followUp.details}". DILARANG KERAS mengarang proyek, klien, angka, atau progres fiktif di luar data pengguna. Sertakan: Ringkasan, Daftar Pekerjaan & Progres, Kendala (tulis "Tidak ada kendala dilaporkan" jika tidak disebutkan), dan Rencana Tindak Lanjut.`,
              prompt: `Susun laporan pekerjaan tanggal ${wibToday.dateReadable} WIB HANYA dari fakta ini (jangan mengarang): ${followUp.details}`
            },
            contentFromPriorStep: false,
            riskLevel: 'low',
            requiresApproval: false,
            needsCompanion: isStrictOffline,
            preview: 'Menyusun laporan lengkap berbasis fakta aktual yang Anda berikan.',
            rollbackStrategy: 'Read-only / non-destruktif.'
          }
        ];
        if (Boolean(opts.companionConnected) || /novaworkspace|simpan|file/i.test(followUp.prevGoal)) {
          steps.push({
            id: 'chat-step-2',
            order: 2,
            title: `Simpan Laporan "${targetFile}" ke NovaWorkspace`,
            agentRole: 'executor',
            target: 'desktop-companion',
            tool: 'files.write',
            args: { path: targetFile, content: '' },
            contentFromPriorStep: true,
            riskLevel: 'medium',
            requiresApproval: true,
            needsCompanion: true,
            preview: `Menyimpan laporan "${targetFile}" ke NovaWorkspace (wajib persetujuan + backup rollback).`,
            rollbackStrategy: 'Backup otomatis dibuat sebelum eksekusi dan dapat di-rollback dari panel Audit.'
          });
        }
        return {
          shouldUseAgent: true,
          needsClarification: false,
          reason: 'clarification_followup_work_report',
          requiresCompanion: steps.some((s) => s.needsCompanion),
          steps
        };
      }

      if (followUp.kind === 'schedule_followup') {
        const combined = `${followUp.prevGoal} — Detail agenda nyata dari pengguna: ${followUp.details}`;
        const schedTime = extractScheduleTime(combined, nowDate);
        const steps = [
          {
            id: 'chat-step-1',
            order: 1,
            title: `Susun Jadwal Pekerjaan (${schedTime.dateReadable} WIB)`,
            agentRole: 'analyst',
            target: isStrictOffline ? 'ollama-local' : 'cloud',
            tool: isStrictOffline ? 'ollama.chat' : 'reasoning.synthesize',
            args: {
              instruction: `Permintaan awal: "${followUp.prevGoal}". Susun jadwal pekerjaan yang konkret untuk ${schedTime.dateReadable} (${schedTime.label || 'WIB'}) HANYA berdasarkan daftar tugas & jam yang disampaikan pengguna: "${followUp.details}". DILARANG mengarang rapat atau tugas fiktif. Format rapi dengan blok waktu WIB dan urutan prioritas.`,
              prompt: `Susun jadwal pekerjaan ${schedTime.dateReadable} WIB HANYA berdasarkan tugas ini (jangan mengarang): ${followUp.details}`
            },
            contentFromPriorStep: false,
            riskLevel: 'low',
            requiresApproval: false,
            needsCompanion: isStrictOffline,
            preview: `Menyusun jadwal pekerjaan ${schedTime.dateReadable} WIB dari daftar tugas Anda.`,
            rollbackStrategy: 'Read-only / non-destruktif.'
          }
        ];
        if (schedTime.hasExplicitTime && opts.companionConnected) {
          steps.push({
            id: 'chat-step-2',
            order: 2,
            title: `Simpan Pengingat Agenda (${schedTime.label})`,
            agentRole: 'executor',
            target: 'desktop-companion',
            tool: 'scheduler.add',
            args: {
              kind: 'agenda',
              name: followUp.details.slice(0, 100),
              scheduledFor: schedTime.iso,
              notes: `Jadwal: ${schedTime.label} (${schedTime.dateReadable}) — ${followUp.details}`,
              action: 'agenda.reminder'
            },
            contentFromPriorStep: false,
            riskLevel: 'medium',
            requiresApproval: true,
            needsCompanion: true,
            preview: `Menyimpan pengingat agenda "${followUp.details.slice(0, 80)}" pada ${schedTime.label} (${schedTime.iso}) (wajib persetujuan).`,
            rollbackStrategy: 'Agenda dapat dihapus kapan saja melalui scheduler.remove atau panel Keamanan & Audit.'
          });
        }
        return {
          shouldUseAgent: true,
          needsClarification: false,
          reason: 'clarification_followup_schedule',
          requiresCompanion: steps.some((s) => s.needsCompanion),
          steps
        };
      }
    }

    const norm = normalizeIndonesian(q);
    const steps = [];
    let order = 1;

    // 0. TOP PRIORITY: Natural Emergency Stop ("Berhenti sekarang", "Stop semua", "Batalkan semua aksi")
    if (/^(?:tolong\s+)?(?:berhenti|stop|hentikan|batalkan)(?:\s+(?:sekarang|dulu|semua|semuanya|aksi|eksekusi|pilot|agen|proses|kerjaan|tugas|dong|ya)){0,4}[!.]*$/i.test(norm)) {
      return {
        shouldUseAgent: true,
        needsClarification: false,
        isEmergencyStop: true,
        reason: 'emergency_stop_command',
        requiresCompanion: false,
        steps: [{
          id: 'chat-step-1',
          order: 1,
          title: 'Emergency Stop — Hentikan Eksekusi & Antrean Aksi',
          agentRole: 'guardian',
          target: 'desktop-companion',
          tool: 'emergency.stop',
          args: { reason: q },
          contentFromPriorStep: false,
          riskLevel: 'low',
          requiresApproval: false,
          needsCompanion: false,
          preview: 'Menghentikan seluruh eksekusi agen, Pilot Mode, dan antrean tindakan dengan aman.',
          rollbackStrategy: 'Status Emergency Stop dapat diaktifkan kembali kapan saja dari Agent Hub.'
        }]
      };
    }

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
    const asksAnalysis = /\b(?:analisis|evaluasi|rekomendasi|saran|bandingkan|kenapa|penyebab|diagnosa|optimal|upgrade|bagus\s+tidak|aman\s+tidak|rangkum|ringkas|kesimpulan|performa\s+(?:laptop|pc|perangkat|sistem)|kesehatan\s+(?:laptop|pc|perangkat|sistem))\b/i.test(norm);
    const asksSubstantiveDoc = /\b(?:buat\s+laporan|tulis\s+laporan|simpan\s+laporan|laporan\s+(?:pekerjaan|kinerja|analisis|harian|mingguan|sistem|jaringan|perangkat|desain)|buat\s+dokumen|tulis\s+dokumen|buat\s+ringkasan|simpan\s+analisis|simpan\s+hasil)\b/i.test(norm);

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
    const asksListFiles = !asksSubstantiveDoc && /\b(?:daftar\s+file|list\s+file|lihat\s+folder|isi\s+folder|cek\s+file|lihat\s+file|cek\s+workspace|isi\s+workspace|file\s+apa\s+saja)\b/i.test(norm);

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

    // 3B. Real Microsoft Excel Data & Formula Automation (COM Verified!)
    const asksExcelFormulaWork = /\bexcel\b/i.test(norm) && /\b(?:isi|tulis|buat|hitung|rumus|formula|tabel|sel|cell|sum|average|data)\b/i.test(norm);
    let handledExcelDirect = false;
    if (asksExcelFormulaWork) {
      handledExcelDirect = true;
      const defaultCells = [
        { address: 'A1', value: 'Item' },
        { address: 'B1', value: 'Qty' },
        { address: 'C1', value: 'Harga' },
        { address: 'D1', value: 'Subtotal' },
        { address: 'A2', value: 'Desain Banner' },
        { address: 'B2', value: 3 },
        { address: 'C2', value: 150000 },
        { address: 'D2', formula: '=B2*C2' },
        { address: 'A3', value: 'Desain Katalog' },
        { address: 'B3', value: 2 },
        { address: 'C3', value: 250000 },
        { address: 'D3', formula: '=B3*C3' },
        { address: 'A4', value: 'TOTAL' },
        { address: 'D4', formula: '=SUM(D2:D3)' }
      ];
      pushStep({
        title: 'Buka Microsoft Excel, Isi Data & Rumus (=B*C, =SUM)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'excel.write',
        args: { openIfClosed: true, cells: defaultCells, verifyRange: 'A1:D5' },
        requiresApproval: true,
        preview: 'Membuka/mengaktifkan Microsoft Excel lalu menulis 14 sel data & rumus aktif (=B2*C2, =B3*C3, =SUM(D2:D3)) dan memverifikasi nilai terhitung (wajib persetujuan).'
      });
    }

    // 4. OpenUltron Autonomous Multi-Step Pilot Loop (takes priority over single-step apps.open on multi-step commands!)
    const explicitPilotRe = /^(?:pilot|mode\s+pilot|ultron)\s*[:,-]?\s*(.+)$/i;
    const multiStepDesktopRe = /\b(?:buka\s+(?:chrome|google\s+chrome|edge|notepad|kalkulator|calculator|excel|word|explorer|photoshop|illustrator|capcut|vscode|youtube)\s*(?:,|\s+(?:lalu|terus|dan|kemudian|trus))\s+.+|scroll\s+(?:ke\s+)?(?:bawah|atas|down|up)|buka\s+tab\s+baru|tutup\s+tab|tekan\s+(?:ctrl|alt|shift|win)\s*\+|operasikan\s+(?:pc|laptop|komputer)|kendalikan\s+(?:pc|laptop|layar)|klik\s+(?:menu|tab|link|video|hasil|pertama|kedua|ketiga)\s+.+)\b/i;
    const explicitPilotMatch = q.match(explicitPilotRe);
    let routedToAutonomousPilot = handledExcelDirect;
    if (!handledExcelDirect && explicitPilotMatch && explicitPilotMatch[1].trim().length >= 3) {
      routedToAutonomousPilot = true;
      pushStep({
        title: 'OpenUltron Autonomous Pilot Loop (UI Automation)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.autonomous',
        args: { request: explicitPilotMatch[1].trim(), maxRounds: 6 },
        preview: `Menjalankan OpenUltron Autonomous Pilot (UI Automation + mouse/keyboard) untuk: "${explicitPilotMatch[1].trim().slice(0, 90)}".`
      });
    } else if (!handledExcelDirect && multiStepDesktopRe.test(norm)) {
      routedToAutonomousPilot = true;
      pushStep({
        title: 'OpenUltron Autonomous Pilot Loop (UI Automation)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.autonomous',
        args: { request: q, maxRounds: 6 },
        preview: `Menjalankan OpenUltron Autonomous Pilot multi-langkah untuk: "${q.slice(0, 90)}".`
      });
    }

    // 4B. Single-Step Safe App Launching (14 allowlisted Windows apps)
    const appMatch = !routedToAutonomousPilot ? norm.match(/\bbuka\s+(?:aplikasi\s+)?(notepad|calculator|kalkulator|explorer|file\s*explorer|vscode|vs\s*code|excel|microsoft\s*excel|word|microsoft\s*word|powerpoint|power\s*point|ppt|photoshop|adobe\s*photoshop|illustrator|adobe\s*illustrator|capcut|cap\s*cut|chrome|google\s*chrome|edge|paint|task\s*manager|taskmgr)\b/i) : null;
    if (appMatch) {
      const rawApp = appMatch[1].toLowerCase().replace(/\s+/g, '');
      const aliasMap = {
        kalkulator: 'calculator',
        fileexplorer: 'explorer',
        microsoftexcel: 'excel',
        microsoftword: 'word',
        ppt: 'powerpoint',
        adobephotoshop: 'photoshop',
        adobeillustrator: 'illustrator',
        googlechrome: 'chrome',
        taskmanager: 'taskmgr'
      };
      const app = aliasMap[rawApp] || rawApp;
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

    // 5. NOVA Pilot (Natural Window Controls ✕/—/□/❐, Autonomous Mouse Move/Drag/OCR Click, Keyboard Type, Key Press, Focus Window, WinRT OCR)
    const appTargetGroup = '(?:google\\s+chrome|chrome|microsoft\\s+edge|edge|notepad|excel|microsoft\\s+excel|word|microsoft\\s+word|powerpoint|power\\s+point|ppt|photoshop|adobe\\s+photoshop|illustrator|adobe\\s+illustrator|capcut|cap\\s+cut|vscode|vs\\s*code|file\\s+explorer|explorer|calculator|kalkulator|paint)';
    const winCloseRe = new RegExp(`\\b(?:tutup|close|silang|keluar\\s+dari|matikan)\\s+(?:jendela\\s+|window\\s+|aplikasi\\s+)?(${appTargetGroup})\\b`, 'i');
    const winMinRe = new RegExp(`\\b(?:kecilkan|minimize|minimalkan|sembunyikan|turunkan|turunin)\\s+(?:jendela\\s+|window\\s+|aplikasi\\s+)?(${appTargetGroup})\\b`, 'i');
    const winMaxRe = new RegExp(`\\b(?:perbesar|besarkan|maximize|maksimalkan|full\\s*screen|layar\\s+penuh)\\s+(?:jendela\\s+|window\\s+|aplikasi\\s+)?(${appTargetGroup})\\b`, 'i');
    const winRestoreRe = new RegExp(`\\b(?:perkecil|kembalikan\\s+ukuran|restore|kecilkan\\s+ukuran|setengah\\s+layar)\\s+(?:jendela\\s+|window\\s+|aplikasi\\s+)?(${appTargetGroup})\\b`, 'i');

    const normalizeAppHint = (raw) => {
      const k = String(raw || '').toLowerCase().replace(/\s+/g, '');
      const map = {
        googlechrome: 'chrome',
        microsoftedge: 'msedge',
        edge: 'msedge',
        microsoftexcel: 'excel',
        microsoftword: 'winword',
        word: 'winword',
        powerpoint: 'powerpnt',
        ppt: 'powerpnt',
        adobephotoshop: 'photoshop',
        adobeillustrator: 'illustrator',
        vscode: 'code',
        fileexplorer: 'explorer',
        kalkulator: 'calculator'
      };
      return map[k] || k;
    };

    const winCtrlMatch =
      (winCloseRe.exec(q) ? { winAction: 'close', label: 'Tutup (✕)', raw: winCloseRe.exec(q)[1] } : null)
      || (winRestoreRe.exec(q) ? { winAction: 'restore', label: 'Perkecil / Restore (❐)', raw: winRestoreRe.exec(q)[1] } : null)
      || (winMinRe.exec(q) ? { winAction: 'minimize', label: 'Kecilkan / Minimize (—)', raw: winMinRe.exec(q)[1] } : null)
      || (winMaxRe.exec(q) ? { winAction: 'maximize', label: 'Perbesar / Maximize (□)', raw: winMaxRe.exec(q)[1] } : null);

    const dragCoordMatch = q.match(/(?:drag|seret|geser)\s+(?:mouse|kursor)?\s*dari\s+(\d{1,4})[\s,x]+(\d{1,4})\s+ke\s+(\d{1,4})[\s,x]+(\d{1,4})/i);
    const moveCoordMatch = q.match(/(?:geser|gerakkan|pindahkan|arahkan)\s+(?:mouse|kursor|pointer)\s+(?:ke\s+)?(?:koordinat\s+)?(\d{1,4})[\s,x]+(\d{1,4})/i);
    const moveOcrMatch = q.match(/(?:geser|gerakkan|pindahkan|arahkan)\s+(?:mouse|kursor|pointer)\s+(?:ke\s+)?(?:tulisan|teks|tombol|menu|ikon)\s+["'`]?([^"'`\r\n]{2,60})["'`]?/i);
    const clickCoordMatch = q.match(/klik(?:\s+(kanan|kiri))?\s+(?:di\s+|pada\s+)?(?:koordinat\s+)?(\d{1,4})[\s,x]+(\d{1,4})/i);
    const clickOcrMatch = q.match(/klik(?:\s+(kanan|kiri))?\s+(?:tulisan|teks|tombol|menu|ikon)\s+["'`]?([^"'`\r\n]{2,60})["'`]?/i);
    const typeMatch = q.match(/^(?:tolong\s+|coba\s+)?(?:ketik(?:kan)?|tulis(?:kan)?)\s+["'`]?(.+?)["'`]?(?:\s+(?:di|ke|pada)\s+(?:aplikasi\s+|jendela\s+)?(notepad|excel|word|powerpoint|chrome|edge|vscode|vs\s*code|paint|photoshop|illustrator|capcut|whatsapp))?\s*$/i);
    const pressMatch = q.match(/^(?:tolong\s+|coba\s+)?tekan\s+(?:tombol\s+)?(enter|tab|esc|escape|space|spasi|backspace|delete|up|down|left|right)(?:\s+(?:di|ke|pada)\s+(?:aplikasi\s+|jendela\s+)?(notepad|excel|word|chrome|edge|vscode|paint))?\s*$/i);
    const focusMatch = q.match(/^(?:tolong\s+|coba\s+)?(?:fokus(?:kan)?|pindah)\s+(?:ke\s+)?(?:jendela\s+|window\s+|aplikasi\s+)?(notepad|excel|word|powerpoint|chrome|edge|vscode|vs\s*code|photoshop|illustrator|capcut|explorer)\s*$/i);

    if (winCtrlMatch) {
      const targetHint = normalizeAppHint(winCtrlMatch.raw);
      pushStep({
        title: `Cari Jendela ${winCtrlMatch.raw} Aktif (NOVA Pilot)`,
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: `Mencari PID & posisi tombol ${winCtrlMatch.label} pada jendela ${winCtrlMatch.raw}.`
      });
      pushStep({
        title: `${winCtrlMatch.label} · ${winCtrlMatch.raw}`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'window_control', winAction: winCtrlMatch.winAction, targetHint },
        requiresApproval: true,
        preview: `NOVA Pilot akan menggeser mouse secara mulus ke ${winCtrlMatch.label} pada jendela ${winCtrlMatch.raw} lalu mengkliknya.`
      });
    } else if (dragCoordMatch) {
      const fromX = Number(dragCoordMatch[1]);
      const fromY = Number(dragCoordMatch[2]);
      const toX = Number(dragCoordMatch[3]);
      const toY = Number(dragCoordMatch[4]);
      pushStep({
        title: `Drag Mouse (${fromX},${fromY}) → (${toX},${toY})`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'mouse_drag', fromX, fromY, toX, toY, steps: 20 },
        requiresApproval: true,
        preview: `NOVA Pilot akan menyeret (drag) mouse secara mulus dari (${fromX}, ${fromY}) ke (${toX}, ${toY}) (wajib persetujuan).`
      });
    } else if (moveCoordMatch) {
      const x = Number(moveCoordMatch[1]);
      const y = Number(moveCoordMatch[2]);
      pushStep({
        title: `Geser Mouse ke (${x}, ${y})`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'mouse_move', x, y, steps: 16 },
        requiresApproval: true,
        preview: `NOVA Pilot akan menggeser kursor mouse secara mulus ke koordinat (${x}, ${y}) (wajib persetujuan).`
      });
    } else if (moveOcrMatch) {
      const ocrText = moveOcrMatch[1].replace(/\s+di\s+layar$/i, '').trim();
      pushStep({
        title: `Cari Posisi "${ocrText}" di Layar (WinRT OCR)`,
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.readScreenText',
        args: {},
        preview: `Membaca layar via OpenUltron WinRT OCR untuk menemukan koordinat persis "${ocrText}".`
      });
      pushStep({
        title: `Geser Mouse ke "${ocrText}" (NOVA Pilot)`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'mouse_move', ocrTargetText: ocrText, steps: 16 },
        requiresApproval: true,
        preview: `NOVA Pilot akan menggeser mouse secara mulus ke "${ocrText}" berdasarkan hasil OCR layar.`
      });
    } else if (clickCoordMatch) {
      const button = String(clickCoordMatch[1] || 'kiri').toLowerCase() === 'kanan' ? 'right' : 'left';
      const x = Number(clickCoordMatch[2]);
      const y = Number(clickCoordMatch[3]);
      pushStep({
        title: 'Inspeksi Jendela Aktif Windows (NOVA Pilot)',
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Memeriksa jendela target sebelum mengklik koordinat.'
      });
      pushStep({
        title: `Klik ${button === 'right' ? 'Kanan' : 'Kiri'} di (${x}, ${y})`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'mouse_click', x, y, button },
        requiresApproval: true,
        preview: `NOVA Pilot akan melakukan klik ${button} di koordinat (${x}, ${y}) (wajib persetujuan).`
      });
    } else if (clickOcrMatch) {
      const button = String(clickOcrMatch[1] || 'kiri').toLowerCase() === 'kanan' ? 'right' : 'left';
      const ocrText = clickOcrMatch[2].replace(/\s+di\s+layar$/i, '').trim();
      pushStep({
        title: `Cari Tombol/Teks "${ocrText}" di Layar (WinRT OCR)`,
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.readScreenText',
        args: {},
        preview: `Membaca layar via OpenUltron WinRT OCR untuk menemukan posisi persis "${ocrText}".`
      });
      pushStep({
        title: 'Inspeksi Jendela Aktif Windows (NOVA Pilot)',
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Memverifikasi PID & judul jendela target sebelum klik.'
      });
      pushStep({
        title: `Klik "${ocrText}" di Layar (NOVA Pilot)`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'mouse_click', ocrTargetText: ocrText, button },
        requiresApproval: true,
        preview: `NOVA Pilot akan menggeser & mengklik "${ocrText}" sesuai posisi OCR layar (wajib persetujuan).`
      });
    } else if (typeMatch && !/\b(?:file|dokumen|laporan|catatan|novaworkspace|\.md|\.txt|\.csv)\b/i.test(norm)) {
      const textToType = typeMatch[1].trim();
      const targetHint = String(typeMatch[2] || '').trim().toLowerCase();
      pushStep({
        title: 'Inspeksi Jendela Aktif Windows (NOVA Pilot)',
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Mencari PID & judul jendela target secara nyata sebelum mengetik.'
      });
      pushStep({
        title: `Ketik Teks${targetHint ? ' di ' + targetHint : ''} (NOVA Pilot)`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'type_text', text: textToType, targetHint },
        requiresApproval: true,
        preview: `NOVA Pilot akan mengetik "${textToType.slice(0, 80)}"${targetHint ? ` ke jendela ${targetHint}` : ''} (wajib persetujuan).`
      });
    } else if (pressMatch) {
      const rawKey = pressMatch[1].toUpperCase();
      const key = rawKey === 'ESCAPE' ? 'ESC' : (rawKey === 'SPASI' ? 'SPACE' : rawKey);
      const targetHint = String(pressMatch[2] || '').trim().toLowerCase();
      pushStep({
        title: 'Inspeksi Jendela Aktif Windows (NOVA Pilot)',
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Mencari PID & judul jendela target secara nyata sebelum menekan tombol.'
      });
      pushStep({
        title: `Tekan Tombol ${key} (NOVA Pilot)`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'press_key', key, targetHint },
        requiresApproval: true,
        preview: `NOVA Pilot akan menekan tombol ${key}${targetHint ? ` di ${targetHint}` : ''} (wajib persetujuan).`
      });
    } else if (focusMatch) {
      const targetHint = focusMatch[1].trim().toLowerCase();
      pushStep({
        title: 'Inspeksi Jendela Aktif Windows (NOVA Pilot)',
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'pilot.inspectScreen',
        args: {},
        preview: 'Mencari jendela target secara nyata sebelum memindahkan fokus.'
      });
      pushStep({
        title: `Fokus Jendela ${targetHint} (NOVA Pilot)`,
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.action',
        args: { kind: 'focus_window', targetHint },
        requiresApproval: true,
        preview: `NOVA Pilot akan mengalihkan fokus ke jendela ${targetHint} (wajib persetujuan).`
      });
    } else if (/\b(?:baca\s+layar|lihat\s+layar|analisis\s+layar|cek\s+layar|apa\s+(?:isi|yang\s+(?:ada|tampil|terlihat))\s+di\s+layar)\b/i.test(norm)) {
      pushStep({
        title: 'Analisis Visual Layar Nyata (Vision + UIA + OCR)',
        agentRole: 'researcher',
        target: 'desktop-companion',
        tool: 'vision.analyze',
        args: { question: q },
        preview: 'Mengambil screenshot layar saat ini + kontrol UIA lalu menganalisisnya menggunakan Gemini Vision (fallback WinRT OCR saat offline).'
      });
    } else if (/\b(?:baca\s+teks\s+layar|ocr\s+layar|teks\s+di\s+layar)\b/i.test(norm)) {
      pushStep({
        title: 'Baca Teks Layar (OpenUltron WinRT OCR)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'pilot.readScreenText',
        args: {},
        preview: 'Membaca teks dan posisi elemen di layar menggunakan WinRT OCR (memerlukan Pilot aktif).'
      });
    } else if (/\b(?:screenshot\s+layar|ambil\s+screenshot|tangkap\s+layar)\b/i.test(norm)) {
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

    // 5B. OpenJarvis Persistent BM25 Memory & Benchmark Tools
    const isMemoryRecallQuery = /\b(?:cari\s+(?:di\s+)?memori|apa\s+yang\s+(?:kamu|anda|nova)\s+ingat|masih\s+ingat|ingat\s+(?:tentang|soal|pekerjaan|kerjaan|tugas|file|obrolan|percakapan|yang\s+tadi|tadi)|cek\s+memori|panggil\s+memori)\b/i.test(norm)
      || /\bingat\b[\s\S]{0,40}\b(?:tadi|sebelumnya|kemarin|barusan|enggak|tidak|kan)\b/i.test(norm);
    const memSaveMatch = !isMemoryRecallQuery
      ? q.match(/^(?:tolong\s+)?(?:ingat(?:\s+bahwa)?|simpan\s+ke\s+memori|catat\s+di\s+memori)\s*[:,-]?\s*(.+)$/i)
      : null;
    if (memSaveMatch && memSaveMatch[1].trim().length >= 3 && !/^(?:tentang|apa\s+yang|soal)\b/i.test(memSaveMatch[1].trim())) {
      pushStep({
        title: 'Simpan ke Memori Permanen (OpenJarvis BM25)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'memory.save',
        args: { text: memSaveMatch[1].trim(), category: 'user', source: 'chat' },
        preview: `Menyimpan fakta permanen ke OpenJarvis BM25 Memory Store: "${memSaveMatch[1].trim().slice(0, 80)}".`
      });
    } else if (isMemoryRecallQuery) {
      pushStep({
        title: 'Panggil Memori & Konteks Sebelumnya (OpenJarvis BM25)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'memory.search',
        args: { query: q, topK: 6 },
        preview: 'Mencari memori permanen relevan di OpenJarvis BM25 Store serta konteks percakapan terbaru.'
      });
    }

    if (/\b(?:jalankan\s+benchmark|benchmark\s+(?:laptop|pc|perangkat|ollama|nova|sistem)|uji\s+kecepatan\s+(?:ollama|lokal))\b/i.test(norm)) {
      pushStep({
        title: 'Benchmark Perangkat & Ollama (OpenJarvis Bench)',
        agentRole: 'executor',
        target: 'desktop-companion',
        tool: 'benchmark.run',
        args: { includeOllama: /\bollama|model|llm\b/i.test(norm), samples: 5 },
        preview: 'Menjalankan benchmark latensi p50/p95 lokal & throughput Ollama (OpenJarvis Benchmark).'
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
      // Personal agenda / schedule — NEVER route to 60-min system.diagnostics!
      const schedTime = extractScheduleTime(q, nowDate);
      const strippedTopic = norm
        .replace(/\b(?:tolong|buat|susun|atur|tambah|jadwalkan|jadwal|agenda|ingatkan|pekerjaan|kerjaan|kerja|kegiatan|harian|saya|untuk|besok|hari|ini|jam|pukul|pagi|siang|sore|malam|dong|ya|wib|\d{1,2}(?:[.:]\d{2})?)\b/gi, '')
        .replace(/[^a-z0-9\s]/gi, '')
        .trim();
      const hasConcreteTask = strippedTopic.length >= 4;

      if (!hasConcreteTask && !schedTime.hasExplicitTime) {
        return {
          shouldUseAgent: true,
          needsClarification: true,
          reason: 'ambiguous_schedule_request',
          requiresCompanion: false,
          clarifyingQuestion: `Agar jadwal pekerjaan untuk ${schedTime.label || 'besok (' + wibTomorrow.dateReadable + ')'} (zona waktu WIB) realistis dan tidak mengarang agenda, sebutkan: (1) daftar tugas/prioritas yang ingin dikerjakan, (2) jam kerja (mis. 09:00–17:00 WIB), dan (3) jam rapat/deadline khusus bila ada.`,
          steps: []
        };
      }
      pushStep({
        title: `Susun Jadwal & Agenda (${schedTime.dateReadable} WIB)`,
        agentRole: 'analyst',
        target: isStrictOffline ? 'ollama-local' : 'cloud',
        tool: isStrictOffline ? 'ollama.chat' : 'reasoning.synthesize',
        args: {
          instruction: `Susun agenda/jadwal yang konkret dan terstruktur dalam zona waktu WIB untuk ${schedTime.dateReadable} HANYA berdasarkan permintaan pengguna: "${q}". Jangan mengarang rapat atau klien fiktif.`,
          prompt: `Susun agenda terstruktur zona waktu WIB (${schedTime.dateReadable}) untuk: ${q}`
        },
        preview: `Menyusun rencana jadwal terstruktur zona waktu WIB (${schedTime.dateReadable}).`
      });
      if (schedTime.hasExplicitTime && opts.companionConnected) {
        pushStep({
          title: `Simpan Pengingat Agenda (${schedTime.label})`,
          agentRole: 'executor',
          target: 'desktop-companion',
          tool: 'scheduler.add',
          args: {
            kind: 'agenda',
            name: q.slice(0, 100),
            scheduledFor: schedTime.iso,
            notes: `Jadwal: ${schedTime.label} (${schedTime.dateReadable}) — ${q}`,
            action: 'agenda.reminder'
          },
          requiresApproval: true,
          preview: `Menyimpan pengingat agenda "${q.slice(0, 80)}" pada ${schedTime.label} (${schedTime.iso}) di Desktop Companion (wajib persetujuan).`
        });
      }
    }

    // 7. Anti-Hallucination Gate for Personal Work Reports without Concrete Task Details
    const hasObservedSource = steps.some((s) => s.tool === 'system.diagnostics' || s.tool === 'network.diagnostics' || s.tool === 'files.read');
    const isPersonalWorkReport = asksSubstantiveDoc && !hasObservedSource && /\b(?:laporan\s+pekerjaan|laporan\s+harian|laporan\s+desain)\b/i.test(norm);
    if (isPersonalWorkReport) {
      const strippedDetails = norm
        .replace(/\b(?:tolong|buat|tulis|simpan|laporan|pekerjaan|desain|grafis|harian|hari|ini|di|ke|folder|novaworkspace|workspace|dan|saya|untuk|file|dong|ya)\b/gi, '')
        .replace(/[a-z0-9._-]+\.(?:md|txt|json|csv)/gi, '')
        .replace(/[^a-z0-9\s]/gi, '')
        .trim();
      const hasTaskDetailsInPrompt = strippedDetails.length >= 12 || /[:;-]/.test(q);
      const hasPriorWorkContext = history.some((h) => h.role === 'user' && /\b(?:selesai|progres|revisi|banner|katalog|logo|proyek|klien|tugas)\b/i.test(String(h.text || '')));

      if (!hasTaskDetailsInPrompt && !hasPriorWorkContext) {
        return {
          shouldUseAgent: true,
          needsClarification: true,
          reason: 'missing_work_report_details',
          requiresCompanion: false,
          clarifyingQuestion: `Agar laporan pekerjaan hari ini (${wibToday.dateReadable} WIB) akurat, substantif, dan tidak mengarang data, mohon sebutkan: (1) proyek/tugas yang dikerjakan hari ini, (2) status atau progres masing-masing (mis. selesai / 80%), dan (3) kendala atau rencana lanjutannya bila ada.`,
          steps: []
        };
      }
    }

    // 8. Chain LLM Analysis / Substantive Content Generation BEFORE files.write (NEVER hardcoded 3-line stubs!)
    const needsSynthesisAfterReadOrDiag =
      (hasObservedSource && (asksAnalysis || asksSubstantiveDoc)) ||
      asksSubstantiveDoc ||
      asksWriteNamedFile;

    if (needsSynthesisAfterReadOrDiag && !steps.some((s) => s.tool === 'reasoning.synthesize' || s.tool === 'ollama.chat')) {
      const targetDoc = explicitFile || (asksSubstantiveDoc ? `laporan-${wibToday.ymd}.md` : '');
      const synthInstruction = (asksSubstantiveDoc || asksWriteNamedFile)
        ? `Tulis konten dokumen/laporan Markdown tanggal ${wibToday.dateReadable} WIB yang LENGKAP, SUBSTANTIF, dan AKURAT HANYA berdasarkan bukti langkah sebelumnya atau fakta yang disampaikan pengguna pada permintaan: "${q}". DILARANG mengarang data/proyek/angka fiktif.`
        : `Analisis secara mendalam seluruh data NYATA dari bukti langkah sebelumnya untuk menjawab: "${q}". Wajib sebutkan angka/metrik asli yang terukur dan berikan rekomendasi konkret.`;
      pushStep({
        title: (asksSubstantiveDoc || asksWriteNamedFile) ? 'Susun Isi Dokumen/Laporan Substantif' : 'Analisis Berbasis Data Nyata & Rekomendasi',
        agentRole: 'analyst',
        target: isStrictOffline ? 'ollama-local' : 'cloud',
        tool: isStrictOffline ? 'ollama.chat' : 'reasoning.synthesize',
        args: { instruction: synthInstruction, prompt: synthInstruction },
        preview: (asksSubstantiveDoc || asksWriteNamedFile)
          ? `Menyusun isi lengkap dokumen${targetDoc ? ' "' + targetDoc + '"' : ''} berbasis bukti nyata (tanggal WIB ${wibToday.ymd}) sebelum disimpan.`
          : 'Menganalisis data nyata yang terbaca dan menyusun rekomendasi konkret.'
      });
    }

    // 9. If user explicitly asked to SAVE/WRITE a file or report, chain files.write AFTER synthesis using contentFromPriorStep!
    if ((asksSubstantiveDoc || asksWriteNamedFile) && !steps.some((s) => s.tool === 'files.write')) {
      const isDesign = /\bdesain\s+grafis\b/i.test(norm);
      const targetFile = explicitFile || (isDesign ? `laporan-desain-grafis-${wibToday.ymd}.md` : `laporan-${wibToday.ymd}.md`);
      const wantsFileWrite = Boolean(explicitFile) || /\b(?:simpan|tulis\s+file|buat\s+file|ke\s+file|simpan\s+laporan|novaworkspace|workspace)\b/i.test(norm) || (asksSubstantiveDoc && Boolean(opts.companionConnected));
      if (wantsFileWrite) {
        pushStep({
          title: `Simpan Dokumen "${targetFile}" ke NovaWorkspace`,
          agentRole: 'executor',
          target: 'desktop-companion',
          tool: 'files.write',
          args: { path: targetFile, content: '' },
          contentFromPriorStep: true,
          requiresApproval: true,
          preview: `Menyimpan dokumen lengkap "${targetFile}" (WIB ${wibToday.ymd}) ke NovaWorkspace (wajib persetujuan + backup rollback).`
        });
      }
    }

    // 10. Strict Offline-Local Mode: route ALL prompts to local Ollama, NEVER cloud!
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
   * Deterministic CSV parser & exact numeric calculator (zero arithmetic hallucinations!).
   */
  function analyzeCsvContent(filePath, content) {
    const rawLines = String(content || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (rawLines.length < 2 || !rawLines[0].includes(',')) return null;
    const headers = rawLines[0].split(',').map((h) => h.trim());
    const rows = rawLines.slice(1).map((line) => line.split(',').map((c) => c.trim()));
    const lowerH = headers.map((h) => h.toLowerCase());
    const qtyIdx = lowerH.findIndex((h) => /^(qty|jumlah|kuantitas|unit|terjual|pcs)$/.test(h));
    const priceIdx = lowerH.findIndex((h) => /^(harga|price|harga_satuan|tarif|nominal)$/.test(h));
    const nameIdx = lowerH.findIndex((h) => /^(produk|nama|item|barang|judul|kategori)$/.test(h));

    const lines = [
      `# Analisis Data CSV \`${filePath || 'data.csv'}\``,
      `- **Struktur:** ${rawLines.length} baris non-kosong (1 header + ${rows.length} baris data) · Kolom: ${headers.join(', ')}`
    ];

    if (qtyIdx >= 0 && priceIdx >= 0) {
      let totalQty = 0;
      let totalRevenue = 0;
      const breakdown = [];
      for (const r of rows) {
        const qty = Number(String(r[qtyIdx] || '0').replace(/[^0-9.-]/g, ''));
        const price = Number(String(r[priceIdx] || '0').replace(/[^0-9.-]/g, ''));
        if (Number.isFinite(qty) && Number.isFinite(price)) {
          const sub = qty * price;
          totalQty += qty;
          totalRevenue += sub;
          const label = nameIdx >= 0 ? (r[nameIdx] || '-') : r[0];
          breakdown.push(`  - **${label}:** ${qty} × ${formatRupiah(price)} = **${formatRupiah(sub)}**`);
        }
      }
      lines.push(`- **Rincian Perhitungan Akurat:**`);
      lines.push(...breakdown);
      lines.push(`- **Total Kuantitas:** ${totalQty} unit`);
      lines.push(`- **Total Omzet / Nilai:** **${formatRupiah(totalRevenue)}**`);
      if (totalQty > 0) {
        lines.push(`- **Rata-rata Harga per Unit:** ${formatRupiah(totalRevenue / totalQty)}`);
      }
    } else {
      lines.push(`- **Cuplikan Data:**\n\`\`\`\n${rawLines.slice(0, 12).join('\n')}\n\`\`\``);
    }
    return lines.join('\n');
  }

  /**
   * Data-driven substantive local analysis when cloud LLM is unavailable or offline.
   * Uses ACTUAL measured metrics or user-provided facts (never fabricates!).
   */
  function buildEvidenceGroundedAnalysis(goal, evidence, opts = {}) {
    const nowDate = opts.now instanceof Date ? opts.now : new Date();
    const wibToday = getWibDateParts(nowDate, 0);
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
        `# Analisis & Rekomendasi Perangkat (${d.hostname || 'Windows'} · ${wibToday.dateReadable} WIB)`,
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
        `# Analisis Jaringan (${wifi.ssid || 'Koneksi Aktif'} · ${wibToday.dateReadable} WIB)`,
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
      const filePath = readEv.data.path || '';
      const csvReport = /\.csv$/i.test(filePath) ? analyzeCsvContent(filePath, content) : null;
      if (csvReport) {
        sections.push(csvReport);
      } else {
        const nonEmptyLines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
        const wordCount = content.trim() ? content.trim().split(/\s+/).length : 0;
        sections.push([
          `# Ringkasan & Analisis File \`${filePath}\``,
          `- **Statistik:** ${nonEmptyLines.length} baris non-kosong · ${wordCount} kata · ${readEv.data.size ?? Buffer.byteLength(content, 'utf8')} byte`,
          `- **Cuplikan Utama:**`,
          content.slice(0, 600)
        ].join('\n'));
      }
    }

    if (!sections.length) {
      const refText = String(opts.contextText || goal || '');
      const norm = normalizeIndonesian(refText);
      if (/\b(?:jadwal|agenda|ingatkan|meeting|rapat)\b/i.test(norm)) {
        const t = extractScheduleTime(refText, nowDate);
        sections.push([
          `# Rencana Jadwal & Agenda (${t.dateReadable} · WIB)`,
          `- **Rincian dari Pengguna:** ${String(goal || '').trim()}`,
          `- **Waktu Utama:** ${t.label || (t.dateReadable + ' (WIB)')}`,
          `- **Persiapan (15 menit sebelum mulai):** Siapkan catatan, materi utama, dan pastikan perangkat siap.`,
          `- **Catatan:** Disusun langsung dari informasi yang Anda sampaikan tanpa menambah agenda fiktif.`
        ].join('\n'));
      } else if (/\b(?:laporan\s+pekerjaan|laporan\s+desain)\b/i.test(norm)) {
        sections.push([
          `# Laporan Pekerjaan (${wibToday.dateReadable} · WIB)`,
          '',
          '## 1. Ringkasan Pekerjaan Aktual',
          `- **Fakta yang Dilaporkan:** ${String(goal || '').trim()}`,
          '',
          '## 2. Catatan & Tindak Lanjut',
          '- Laporan ini disusun langsung dari data yang Anda berikan tanpa mengarang proyek, klien, atau angka tambahan.'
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

    const failed = evList.filter((e) => !e.ok);
    if (failed.length) {
      issues.push({
        code: 'STEP_FAILED',
        severity: 'high',
        message: `Langkah gagal dieksekusi: ${failed.map((f) => `${f.tool} (${f.error || 'error'})`).join('; ')}`
      });
    }

    const isPersonalAgenda = /\b(?:jadwal|agenda)\b/i.test(normGoal) && /\b(?:besok|rapat|meeting|belajar|kerja|pekerjaan|olahraga|kegiatan|jam|pukul|acara)\b/i.test(normGoal);
    if (isPersonalAgenda && stepList.some((s) => s.tool === 'scheduler.add' && s.args?.action === 'system.diagnostics')) {
      issues.push({
        code: 'WRONG_SCHEDULE_ACTION',
        severity: 'critical',
        message: 'Permintaan agenda pribadi salah diarahkan ke scheduler system.diagnostics.'
      });
    }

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
      const diagRecs = [];
      if (usedPct != null && usedPct >= 85) {
        diagRecs.push(`RAM hampir penuh (${usedPct}% terpakai, sisa ${data.freeMemMB} MB) — tutup tab/aplikasi berat agar tidak swap ke disk.`);
      } else if (usedPct != null && usedPct >= 65) {
        diagRecs.push(`RAM cukup padat (${usedPct}% terpakai, tersisa ${data.freeMemMB} MB) — hindari membuka model lokal >3B bersamaan dengan aplikasi grafis berat.`);
      } else if (usedPct != null) {
        diagRecs.push(`Kapasitas RAM sehat (${usedPct}% terpakai, bebas ${data.freeMemMB} MB dari ${data.totalMemMB} MB).`);
      }
      if ((data.cpuCores || 0) <= 4) {
        diagRecs.push(`CPU ${data.cpuCores} core/thread optimal dipasangkan dengan qwen2.5:1.5b untuk offline dan Gemini Flash untuk tugas berat.`);
      }
      if ((data.uptimeMinutes || 0) > 10080) {
        diagRecs.push(`Uptime sudah ${Math.round(data.uptimeMinutes / 1440)} hari — pertimbangkan restart berkala agar performa Windows tetap segar.`);
      }
      if (diagRecs.length) {
        lines.push(`- **Rekomendasi Cepat:** ${diagRecs.join(' ')}`);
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

    if (ev.tool === 'emergency.stop') {
      return `⛔ **Emergency Stop Aktif:** ${typeof rawOut === 'string' && rawOut.trim() ? rawOut.trim() : 'Seluruh eksekusi agen, NOVA Pilot, dan antrean tindakan telah dihentikan dengan aman.'}`;
    }

    if (ev.tool === 'vision.analyze' && data) {
      const win = data.activeWindow ? `Jendela aktif: **${data.activeWindow}**` : '';
      const eng = data.engine ? ` · Engine: \`${data.engine}\`` : '';
      const model = data.model ? ` (\`${data.model}\`)` : '';
      const bodyTxt = String(data.analysis || rawOut || '').trim();
      return `👁️ **Analisis Layar Nyata**${eng}${model}\n${win ? win + '\n\n' : ''}${bodyTxt}`;
    }

    if (ev.tool === 'excel.write' && data) {
      const cells = Array.isArray(data.verifiedCells) ? data.verifiedCells : [];
      const rows = cells.map(c => `- **${c.address}**: \`${c.value}\`${c.formula && String(c.formula).startsWith('=') ? ` (rumus \`${c.formula}\`)` : ''}`).join('\n');
      return `✅ **Microsoft Excel Terverifikasi (${data.workbook || 'Workbook'} · ${data.sheet || 'Sheet1'}):**\n${rows || rawOut}`;
    }

    if (ev.tool === 'excel.read' && data) {
      const cells = Array.isArray(data.cells) ? data.cells : [];
      const rows = cells.slice(0, 25).map(c => `- **${c.address}**: \`${c.value}\`${c.formula && String(c.formula).startsWith('=') ? ` (rumus \`${c.formula}\`)` : ''}`).join('\n');
      return `✅ **Pembacaan Sel Excel (${data.workbook || 'Workbook'} · ${data.sheet || 'Sheet1'} · ${data.range || ''}):**\n${rows || 'Rentang kosong.'}`;
    }

    if (ev.tool === 'memory.search') {
      const hits = Array.isArray(data) ? data : (Array.isArray(data?.hits) ? data.hits : []);
      const recent = Array.isArray(data?.recentContext) ? data.recentContext : [];
      const lines = ['🧠 **Memori & Konteks Sebelumnya (OpenJarvis BM25):**'];
      if (hits.length) {
        lines.push(...hits.map(h => `- ${h.text} ${h.score != null ? `(skor ${Number(h.score).toFixed(2)})` : ''}`));
      }
      if (recent.length) {
        lines.push('', '**Konteks Percakapan Terbaru:**', ...recent.map(r => `- ${r}`));
      }
      if (!hits.length && !recent.length) {
        lines.push('- Belum ada catatan pekerjaan tersimpan di memori permanen maupun sesi ini.');
      }
      return lines.join('\n');
    }

    if (ev.tool === 'memory.save') {
      return `🧠 **Memori Permanen Disimpan:** ${typeof rawOut === 'string' && rawOut.trim() ? rawOut.trim() : (data?.text || 'Berhasil disimpan ke OpenJarvis BM25 Store.')}`;
    }

    if (ev.tool === 'apps.open') {
      return `✅ **Aplikasi Lokal Dibuka:** ${typeof rawOut === 'string' ? rawOut : (data?.app || 'berhasil')}`;
    }

    if (ev.tool === 'pilot.autonomous' && data) {
      const traceLines = Array.isArray(data.trace) && data.trace.length
        ? '\n' + data.trace.map(t => `${t.step}. \`${t.command?.cmd || 'step'}\` — ${t.ok ? '✅' : '⚠️'} ${String(t.output || '').slice(0, 140)}`).join('\n')
        : '';
      return `🚀 **OpenUltron Autonomous Pilot (${data.status || 'selesai'} · ${data.steps || 0} langkah${data.engine ? ' · ' + data.engine : ''}):**\n${data.summary || rawOut}${traceLines}`;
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
          ? `- \`${j.id}\` — **${j.name}** (Agenda · ${j.scheduledFor || 'terjadwal'} · status: ${j.status || 'scheduled'})`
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
    getWibDateParts,
    formatWibIso,
    formatRupiah,
    normalizeIndonesian,
    extractQuotedOrFilename,
    extractScheduleTime,
    analyzeCsvContent,
    detectChatAgentIntent,
    buildEvidenceGroundedAnalysis,
    evaluateAcceptance,
    formatStepOutput,
    formatExecutionSummary
  };
});
