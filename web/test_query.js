'use strict';

const assert = require('assert');
const sheets = require('./lib/sheets');

// Deterministic fixture mirroring real Zandila Google Sheets structure
const fixtureCatalog = {
  readAt: '2026-12-26 15:00 WIB',
  legging: {
    rows: [
      { ds: 'legging', p: 'LEGGING KAOS PJG L', v: 'Hitam', g: 'Dewasa', u: 'Kodi', n: 661, row: 2 },
      { ds: 'legging', p: 'LEGGING PANJANG SPANDEK STANDAR', v: 'Hitam', g: 'Dewasa', u: 'Kodi', n: 2016, row: 3 },
      { ds: 'legging', p: 'LEGGING PANJANG SPANDEK JUMBO', v: 'Navy', g: 'Dewasa', u: 'Kodi', n: 982, row: 4 },
      { ds: 'legging', p: 'SHORT PANTS STANDAR', v: 'Hitam', g: 'Dewasa', u: 'Kodi', n: 470, row: 5 },
      { ds: 'legging', p: 'SHORT PANTS JUMBO', v: 'Maroon', g: 'Dewasa', u: 'Kodi', n: 314, row: 6 },
      { ds: 'legging', p: 'MANSET KT XL', v: 'Hitam', g: 'Dewasa', u: 'Pcs', n: 1000, row: 7 },
      { ds: 'legging', p: 'TANKTOP L', v: 'Putih', g: 'Dewasa', u: 'Pcs', n: 1072, row: 8 },
      { ds: 'legging', p: 'SINGLET M', v: 'Putih', g: 'Dewasa', u: 'Pcs', n: 0, row: 9 }
    ],
    moves: [
      { ds: 'legging', d: '2026-12-25', p: 'LEGGING PANJANG SPANDEK STANDAR', v: 'Hitam', kind: 'keluar', n: 23, u: 'Kodi', adjust: false, note: '', row: 2 }
    ],
    skipped: 0, blank: 0, read: 8, issues: []
  },
  supplies: {
    rows: [
      { ds: 'supplies', p: 'BENANG OBRAS', v: 'Hitam', g: '', u: 'Pcs / Kg', n: 147, row: 2 },
      { ds: 'supplies', p: 'BENANG JAIT', v: 'Hitam', g: '', u: 'Pcs', n: 1230, row: 3 },
      { ds: 'supplies', p: 'KARET BESAR', v: 'Standar', g: '', u: 'Kg', n: 47, row: 4 },
      { ds: 'supplies', p: 'JARUM', v: 'No 11', g: '', u: 'Pcs', n: 341, row: 5 },
      { ds: 'supplies', p: 'LABEL SIZE', v: 'M', g: '', u: 'Pcs', n: 283, row: 6 }
    ],
    moves: [
      { ds: 'supplies', d: '2026-10-30', p: 'BENANG OBRAS', v: 'Hitam', kind: 'keluar', n: 20, u: 'Pcs / Kg', adjust: false, note: '', row: 2 },
      { ds: 'supplies', d: '2026-10-29', p: 'BENANG OBRAS', v: 'Hitam', kind: 'keluar', n: 22, u: 'Pcs / Kg', adjust: false, note: '', row: 3 },
      { ds: 'supplies', d: '2026-10-28', p: 'BENANG OBRAS', v: 'Hitam', kind: 'masuk', n: 50, u: 'Pcs / Kg', adjust: false, note: '', row: 4 }
    ],
    skipped: 0, blank: 0, read: 5, issues: []
  }
};

sheets.readCatalog = async () => fixtureCatalog;

const { queryInventoryDirect, classifyVoiceFast } = require('./lib/query');

(async () => {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log('PASS:', name);
  }

  // 1. Whole-tab Database Stok Legging totals
  for (const q of ['cek stok legging', 'cek semua stok legging', 'total stok legging', 'isi database stok legging']) {
    await test('whole-tab legging: ' + q, async () => {
      const r = await queryInventoryDirect({ question: q, useAI: false }, false);
      assert.strictEqual(r.dataset, 'legging');
      assert.strictEqual(r.totalRows, 8);
      assert.strictEqual(r.totalText, '4.443 Kodi · 2.072 Pcs');
    });
  }

  // 2. Specific legging filters stay strict
  await test('specific legging hitam excludes shortpan/manset', async () => {
    const r = await queryInventoryDirect({ question: 'cek stok legging hitam', useAI: false }, false);
    assert.strictEqual(r.totalRows, 2);
    assert(r.rows.every(row => row[0].includes('LEGGING')));
  });

  await test('khusus legging excludes shortpan/manset', async () => {
    const r = await queryInventoryDirect({ question: 'cek stok khusus legging', useAI: false }, false);
    assert.strictEqual(r.totalRows, 3);
  });

  // 3. Whole-tab supplies & sheet order preservation
  await test('database benang & karet keeps Google Sheets order', async () => {
    const r = await queryInventoryDirect({ question: 'cek stok database benang dan karet', useAI: false }, false);
    assert.strictEqual(r.dataset, 'supplies');
    assert.strictEqual(r.totalRows, 5);
    assert.strictEqual(r.rows[0][0], 'BENANG OBRAS');
    assert.strictEqual(r.rows[1][0], 'BENANG JAIT');
  });

  // 4. Follow-up dataset inheritance & per-kategori order
  await test('follow-up "sesuai dong per kategori" keeps previousDataset', async () => {
    const r = await queryInventoryDirect({ question: 'sesuai dong per kategori', previousDataset: 'supplies', useAI: false }, false);
    assert.strictEqual(r.dataset, 'supplies');
    assert.strictEqual(r.totalRows, 5);
    assert.strictEqual(r.rows[0][0], 'BENANG OBRAS');
  });

  await test('follow-up "Barang keluar yang lain?" broadens across all datasets', async () => {
    const r = await queryInventoryDirect({ question: 'Barang keluar yang lain?', previousDataset: 'supplies', useAI: false }, false);
    assert.strictEqual(r.title, 'Riwayat barang keluar');
    assert.strictEqual(r.totalRows, 3);
  });

  // 5. Casual Indonesian slang, abbreviations, and typos
  for (const q of [
    'Gua pengen cek stok',
    'Cek data bisa gak lu?',
    'Itu tadi kenapa gua kan mao cek stok',
    'cek smua stok brg skrg',
    'Tadi perasaan gua cuma blablabla cek stok'
  ]) {
    await test('casual/typo stock query: ' + q, async () => {
      const r = await queryInventoryDirect({ question: q, useAI: false }, false);
      assert.strictEqual(r.totalRows, 13, 'Expected all 13 rows for: ' + q + ', got ' + r.totalRows);
    });
  }

  // 6. Fuzzy 1-edit product typo correction
  await test('1-edit product typo: cek stok benag hitam', async () => {
    const r = await queryInventoryDirect({ question: 'cek stok benag hitam', useAI: false }, false);
    assert.strictEqual(r.totalRows, 2);
  });

  await test('1-edit product typo: cek stok mansett xl', async () => {
    const r = await queryInventoryDirect({ question: 'cek stok mansett xl', useAI: false }, false);
    assert.strictEqual(r.totalRows, 1);
    assert.strictEqual(r.rows[0][0], 'MANSET KT XL');
  });

  // 7. Genuinely non-existent product still returns 0
  await test('non-existent product after stok returns 0', async () => {
    const r = await queryInventoryDirect({ question: 'cek stok jaket denim', useAI: false }, false);
    assert.strictEqual(r.totalRows, 0);
  });

  // 8. Outgoing movement queries & 1-bulan period + latest log hint
  await test('Semua benang hitam obras yang keluar -> Riwayat barang keluar', async () => {
    const r = await queryInventoryDirect({ question: 'Semua benang hitam obras yang keluar', useAI: false }, false);
    assert.strictEqual(r.title, 'Riwayat barang keluar');
    assert.strictEqual(r.totalRows, 2);
    assert.strictEqual(r.totalText, 'Keluar: 42 Pcs / Kg');
  });

  await test('Cek stok benang hitam yang keluar selama 1 bulan -> period + latest log hint', async () => {
    const r = await queryInventoryDirect({ question: 'Cek stok benang hitam yang keluar selama 1 bulan', useAI: false }, false);
    assert.strictEqual(r.title, 'Riwayat barang keluar');
    assert(r.summary.includes('2026-10-29 s.d. 2026-10-30'), 'Missing latest log date hint: ' + r.summary);
  });

  // 9. Routing check
  await test('DB routing check', async () => {
    assert.strictEqual(classifyVoiceFast('cek isi database').route, 'data');
    assert.strictEqual(classifyVoiceFast('Cek data bisa gak lu?').route, 'data');
  });

  // 10. Meta / capability / complaint / creative questions must NOT dump raw DB tables when useAI=true
  const gemini = require('./lib/gemini');
  const origGen = gemini.generateText;
  let capturedPrompt = '';
  gemini.generateText = async (opts) => {
    capturedPrompt = opts.prompt;
    return { text: 'Jawaban penalaran kontekstual.', model: 'mock-gemini', attempts: [] };
  };
  // Re-require query so mocked generateText is used if cached, or test via fresh require
  delete require.cache[require.resolve('./lib/query')];
  const { queryInventoryDirect: queryWithMockAI } = require('./lib/query');
  for (const mq of [
    'Cek data bisa gak lu?',
    'Itu tadi kenapa gua kan mao cek stok',
    'Buatin caption IG jualan legging spandek',
    'Tips kelola stok gudang biar gak habis'
  ]) {
    await test('meta/reasoning routes to Gemini (no table dump): ' + mq, async () => {
      capturedPrompt = '';
      const r = await queryWithMockAI({
        question: mq,
        useAI: true,
        recentHistory: [{ role: 'user', text: 'cek stok' }, { role: 'model', text: 'Stok saat ini: 13 varian' }]
      }, false);
      assert.strictEqual(r.general, true, 'Expected general=true for: ' + mq);
      assert.strictEqual(r.rows.length, 0, 'Expected no raw table dump for: ' + mq);
      assert(capturedPrompt.includes('Konteks singkat percakapan terakhir'), 'Expected recentHistory in prompt');
    });
  }
  gemini.generateText = origGen;

  console.log('\nALL ' + passed + ' REGRESSION TESTS PASSED!');
})().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
