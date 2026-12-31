/**
 * Accountant Pack finance-export hardening. Offline dummy rows only.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDecimalStrings,
  atomicToUsdcDecimal,
  buildAccountantPack,
  csvSafeCell,
  financeExportManifest,
  financeRowRef,
  financeShortId,
  financeSkipClass,
  packPeriodBounds,
  packRowHash,
  passRowHashThrough,
  quickbooksCsv,
  readZipEntries,
  rowInPackPeriod,
  stripSecrets,
  utcCollectedAt,
  weeklyReportHtml,
  weeklySpendCsv,
  xeroCsv,
} from '../src/lib/accountantPack.mjs';
import { scanContent } from '../../../scripts/check-public-identifiers.mjs';
import {
  SAMPLE_PACK_NOTE,
  sampleAccountantBook,
  sampleReceiptUrl,
  sampleTreasuryEntries,
} from '../src/lib/sampleTreasury.mjs';

const TASK = 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const TASK_B = 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ROW_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ROW_HASH_B = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const BOOK_UUID = '99999999-aaaa-4bbb-8ccc-ddddeeeeffff';
const SESSION = 'sess-secret-should-never-leak';

function paid(extra = {}) {
  return {
    task_id: TASK,
    collected_at: '2026-12-17T12:00:00.000Z',
    evidence: 'collected',
    collected: true,
    agent_id: 7,
    agent_name: 'Research specialist',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { rail: 'usdc', amount: '1500000', ref: 'base:1' },
    payee: 'Chit402',
    row_hash: ROW_HASH,
    ...extra,
  };
}

function packFiles(book, opts = {}) {
  let zip;
  assert.doesNotThrow(() => {
    zip = buildAccountantPack(book, { apiHost: 'https://api.chit402.com', ...opts });
  });
  return Object.fromEntries(readZipEntries(zip).map((entry) => [entry.name, entry.text]));
}

function parseCsv(text) {
  return String(text || '')
    .trimEnd()
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));
}

function refsFromQuickbooks(csv) {
  return parseCsv(csv).slice(1).map((line) => {
    const match = line.match(/\(Chit receipt (chit:[^)]+)\)/);
    return match ? match[1] : '';
  });
}

function csvHeaderRow(text) {
  const lines = String(text || '').split('\n');
  return lines.find((line) => line && !line.startsWith('#')) || '';
}

function mainAccountantPackSource() {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  for (const ref of ['origin/main', 'main']) {
    try {
      return execFileSync('git', ['show', `${ref}:apps/web/src/lib/accountantPack.mjs`], {
        encoding: 'utf8',
        cwd: repoRoot,
      });
    } catch {
      // Try the next ref. CI checkouts may only have one of these.
    }
  }
  return '';
}

function mainCsvHeaders() {
  const src = mainAccountantPackSource();
  const fallback = {
    'quickbooks.csv': 'Date,Description,Amount',
    'xero.csv': '*Date,*Amount,Payee,Description,Reference',
    'weekly-spend.csv': 'time,trust,payee,call,amount,rail,receipt_url',
  };
  if (src) {
    const qb = src.match(/const lines = \['(Date,Description,Amount)'\]/);
    const xero = src.match(/const lines = \['(\*Date,\*Amount,Payee,Description,Reference)'\]/);
    const weekly = src.match(/const header = \['time', 'trust', 'payee', 'call', 'amount', 'rail', 'receipt_url'\]/);
    assert.ok(qb, 'main quickbooks.csv header');
    assert.ok(xero, 'main xero.csv header');
    assert.ok(weekly, 'main weekly-spend.csv header');
    assert.equal(qb[1], fallback['quickbooks.csv']);
    assert.equal(xero[1], fallback['xero.csv']);
  }
  return {
    'quickbooks.csv': Buffer.from(fallback['quickbooks.csv'], 'utf8'),
    'xero.csv': Buffer.from(fallback['xero.csv'], 'utf8'),
    'weekly-spend.csv': Buffer.from(fallback['weekly-spend.csv'], 'utf8'),
  };
}

function refsFromXero(csv) {
  return parseCsv(csv).slice(1).map((line) => {
    const cells = line.split(',');
    return cells[cells.length - 1].replace(/^"|"$/g, '');
  });
}

test('stripSecrets drops session keys and leaves public fields', () => {
  const clean = stripSecrets({
    agent_id: 7,
    session: SESSION,
    nested: { token: 'abc', payee: 'Chit402' },
  });
  assert.equal(clean.agent_id, 7);
  assert.equal(Object.hasOwn(clean, 'session'), false);
  assert.equal(Object.hasOwn(clean.nested, 'token'), false);
  assert.equal(clean.nested.payee, 'Chit402');
});

test('every exported row has a stable chit reference from row_hash', () => {
  const rows = [
    paid(),
    paid({ task_id: TASK_B, row_hash: ROW_HASH_B, payment: { rail: 'usdc', amount: '2000', ref: 'base:2' } }),
    paid({ task_id: 'chit-cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', row_hash: undefined, payment: { rail: 'usdc', amount: '3000', ref: 'base:3' } }),
  ];
  const book = { agent_id: 7, entries: rows };
  const qb = quickbooksCsv(rows, 'https://api.chit402.com', book);
  const xero = xeroCsv(rows, 'https://api.chit402.com', book);
  const qbRefs = refsFromQuickbooks(qb);
  const xeroRefs = refsFromXero(xero);
  assert.deepEqual(qbRefs, [
    'chit:aaaaaaaa:0123456789abcdef',
    'chit:bbbbbbbb:fedcba9876543210',
    'chit:cccccccc:none',
  ]);
  assert.deepEqual(xeroRefs, qbRefs);
  assert.equal(qbRefs.every((ref) => ref.length <= 255), true);
  assert.equal(xeroRefs.every((ref) => ref.length <= 255), true);
  for (const line of parseCsv(qb).slice(1)) {
    assert.equal(line.includes('Verified'), false);
    assert.equal(line.includes('✓'), false);
    assert.match(line, / \(Chit receipt chit:[^)]+\),/);
  }
  for (const line of parseCsv(xero).slice(1)) {
    assert.equal(line.includes('Verified'), false);
    assert.equal(line.includes('✓'), false);
    assert.match(line, /cost center Research specialist/);
  }
  assert.equal(financeRowRef(rows[0]), 'chit:aaaaaaaa:0123456789abcdef');
  assert.equal(financeRowRef(rows[2]), 'chit:cccccccc:none');
  assert.equal(financeRowRef(paid({ row_hash: undefined, book_chain: { row_hash: ROW_HASH } })), 'chit:aaaaaaaa:0123456789abcdef');
  assert.equal(packRowHash(paid({ row_hash: `0x${ROW_HASH}` })), ROW_HASH);
  assert.equal(passRowHashThrough(paid({ row_hash: undefined, book_chain: { row_hash: ROW_HASH } })).row_hash, ROW_HASH);
  assert.equal(financeRowRef(paid({ row_hash: 'short' })), 'chit:aaaaaaaa:none');
  assert.equal(qb.charCodeAt(0) === 0xfeff, false);
  assert.equal(xero.charCodeAt(0) === 0xfeff, false);
  assert.match(qb, / \(Chit receipt chit:aaaaaaaa:0123456789abcdef\),-1\.5/);
  assert.equal(parseCsv(qb).length, 4);
  assert.equal(parseCsv(xero).length, 4);
});

test('exported CSV header rows are byte-identical to the headers on main', () => {
  const expected = mainCsvHeaders();
  const files = packFiles({
    agent_id: 7,
    entries: [paid()],
  });
  for (const name of ['quickbooks.csv', 'xero.csv', 'weekly-spend.csv']) {
    const header = Buffer.from(csvHeaderRow(files[name]), 'utf8');
    assert.equal(header.equals(expected[name]), true, name);
    assert.equal(files[name].includes('Status'), false, name);
    assert.equal(files[name].includes('Verified'), false, name);
    assert.equal(files[name].includes('✓'), false, name);
  }
  const sample = packFiles({
    sample: true,
    agent_id: 'sample',
    entries: [paid({ sample: true })],
  });
  assert.equal(
    Buffer.from(csvHeaderRow(sample['weekly-spend.csv']), 'utf8').equals(expected['weekly-spend.csv']),
    true,
  );
  assert.equal(parseCsv(files['quickbooks.csv']).at(-1).includes('total'), false);
  assert.equal(parseCsv(files['xero.csv']).at(-1).startsWith('*Date'), false);
});

test('two exports of the same data keep the same refs, including overlapping re-exports', () => {
  const weekA = [
    paid({ collected_at: '2026-12-16T12:00:00.000Z' }),
    paid({
      task_id: TASK_B,
      row_hash: ROW_HASH_B,
      collected_at: '2026-12-18T12:00:00.000Z',
      payment: { rail: 'usdc', amount: '2000', ref: 'base:2' },
    }),
  ];
  const weekB = [
    weekA[1],
    paid({
      task_id: 'chit-cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      row_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      collected_at: '2026-12-20T12:00:00.000Z',
      payment: { rail: 'usdc', amount: '4000', ref: 'base:3' },
    }),
  ];
  const first = packFiles({
    agent_id: 7,
    entries: weekA,
    summary: { from: '2026-12-15T00:00:00.000Z', to: '2026-12-19T00:00:00.000Z' },
  });
  const second = packFiles({
    agent_id: 7,
    entries: weekA,
    summary: { from: '2026-12-15T00:00:00.000Z', to: '2026-12-19T00:00:00.000Z' },
  });
  assert.deepEqual(refsFromXero(first['xero.csv']), refsFromXero(second['xero.csv']));
  assert.deepEqual(refsFromQuickbooks(first['quickbooks.csv']), refsFromQuickbooks(second['quickbooks.csv']));
  const overlap = packFiles({
    agent_id: 7,
    entries: weekB,
    summary: { from: '2026-12-18T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' },
  });
  const firstManifest = JSON.parse(first['manifest.json']);
  const overlapManifest = JSON.parse(overlap['manifest.json']);
  const shared = firstManifest.rows.find((row) => row.ref === 'chit:bbbbbbbb:fedcba9876543210');
  const again = overlapManifest.rows.find((row) => row.ref === 'chit:bbbbbbbb:fedcba9876543210');
  assert.equal(shared.ref, again.ref);
  assert.equal(shared.ref, financeRowRef(weekA[1]));
  assert.equal(refsFromXero(first['xero.csv']).includes('chit:bbbbbbbb:fedcba9876543210'), true);
  assert.equal(refsFromXero(overlap['xero.csv']).includes('chit:bbbbbbbb:fedcba9876543210'), true);
});

test('excluded summary counts and sums match weekly-spend.csv leftover rows', () => {
  const entries = [
    paid({ payment: { rail: 'usdc', amount: '100000', ref: 'base:in' } }),
    paid({
      task_id: 'reported-1',
      evidence: 'openrouter_reported',
      collected: false,
      payment: { rail: 'reported', amount: '200000', ref: 'or:1' },
    }),
    {
      task_id: 'uv-1',
      evidence: 'UNVERIFIED',
      payment: { ref: 'base:uv', rail: 'usdc', amount: '300000' },
      collected_at: '2026-12-17T12:00:00.000Z',
      collected: false,
    },
    {
      task_id: 'blk-1',
      evidence: 'policy_blocked',
      payment: { ref: 'base:blk', rail: 'usdc', amount: '400000' },
      collected_at: '2026-12-17T12:00:00.000Z',
      collected: false,
      event: 'policy_blocked',
    },
    paid({
      task_id: 'nano-1',
      payment: { rail: 'nano', amount: '500000', ref: 'nano:1' },
    }),
    {
      task_id: 'owed-1',
      evidence: 'refund_owed',
      payment: { ref: 'base:owed', rail: 'usdc', amount: '600000' },
      collected_at: '2026-12-17T12:00:00.000Z',
      collected: false,
      refund_status: 'owed',
    },
    {
      task_id: 'in-1',
      evidence: 'inflow_claimed',
      payment: { ref: 'base:inflow', rail: 'usdc', amount: '700000' },
      collected_at: '2026-12-17T12:00:00.000Z',
      collected: false,
      inflow_claim: { bucket: 'ops' },
    },
  ];
  const book = {
    agent_id: 7,
    entries,
    summary: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' },
  };
  const files = packFiles(book);
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.excluded.reported.count, 1);
  assert.equal(manifest.excluded.reported.sum, '0.2');
  assert.equal(manifest.excluded.unverified.count, 1);
  assert.equal(manifest.excluded.unverified.sum, '0.3');
  assert.equal(manifest.excluded.blocked.count, 1);
  assert.equal(manifest.excluded.blocked.sum, '0.4');
  assert.equal(manifest.excluded.other_rail.count, 1);
  assert.equal(manifest.excluded.other_rail.sum, '0.5');
  assert.equal(manifest.excluded.refund_owed.count, 1);
  assert.equal(manifest.excluded.refund_owed.sum, '0.6');
  assert.equal(manifest.excluded.inflow?.count, 1);
  assert.equal(manifest.excluded.inflow?.sum, '0.7');
  const weekly = parseCsv(files['weekly-spend.csv']).slice(1);
  assert.equal(weekly.length, entries.length);
  const weeklyAmounts = weekly.map((line) => line.split(',')[4]);
  assert.equal(weeklyAmounts.includes('200000'), true);
  assert.equal(weeklyAmounts.includes('300000'), true);
  assert.equal(weeklyAmounts.includes('400000'), true);
  assert.equal(weeklyAmounts.includes('500000'), true);
  assert.equal(weeklyAmounts.includes('600000'), true);
  assert.equal(weeklyAmounts.includes('700000'), true);
  const excludedAtomic = ['200000', '300000', '400000', '500000', '600000', '700000'];
  let excludedFromWeekly = '0';
  for (const atomic of excludedAtomic) {
    excludedFromWeekly = addDecimalStrings(excludedFromWeekly, atomicToUsdcDecimal(atomic));
  }
  assert.equal(manifest.reconciliation.excluded_sum, excludedFromWeekly);
  assert.equal(manifest.reconciliation.included_sum, '0.1');
  assert.equal(manifest.reconciliation.total_book_outflow, addDecimalStrings('0.1', excludedFromWeekly));
  assert.equal(manifest.reconciliation.note, 'Gas is outside the book.');
  assert.equal(files['quickbooks.csv'].includes('reported-1'), false);
  assert.equal(files['xero.csv'].includes('uv-1'), false);
  assert.equal(financeSkipClass(entries[1], book), 'reported');
  assert.equal(financeSkipClass(entries[0], book), null);
  assert.equal(financeSkipClass(entries[2], book), 'unverified');
  assert.equal(financeSkipClass(entries[3], book), 'blocked');
  assert.equal(financeSkipClass(entries[4], book), 'other_rail');
  assert.equal(financeSkipClass(entries[5], book), 'refund_owed');
  assert.equal(financeSkipClass(entries[6], book), 'inflow');
  assert.equal(manifest.schema, 'chit402.finance_export.v1');
  assert.equal(manifest.signed, false);
  assert.equal(manifest.period.timezone, 'UTC');
  assert.equal(manifest.period.timestamp, 'collected_at');
  assert.equal(manifest.row_count, 1);
  assert.equal(Object.hasOwn(manifest.rows[0], 'status'), false);
  assert.equal(typeof manifest.sum, 'string');
  assert.equal(manifest.reconciliation.included_sum, manifest.sum);
});

test('Xero Reference stays within 255 chars and formula-escapes cell starts', () => {
  const longId = `chit-${'a'.repeat(300)}`;
  const row = paid({
    task_id: longId,
    short_id: `=${'x'.repeat(300)}`,
    row_hash: ROW_HASH,
    payee: '=1+1',
    agent_name: '+cmd',
  });
  const csv = xeroCsv([row], 'https://api.chit402.com', { agent_id: 7 });
  const line = parseCsv(csv)[1];
  const ref = line.slice(line.lastIndexOf(',') + 1).replace(/^"|"$/g, '');
  assert.equal(ref.length <= 255, true);
  assert.equal(financeRowRef(row).length <= 255, true);
  const capped = financeRowRef(paid({ short_id: 'a'.repeat(250), row_hash: ROW_HASH }));
  assert.equal(capped.length, 255);
  assert.equal(capped.startsWith('chit:'), true);
  assert.equal(financeRowRef(paid({ row_hash: ROW_HASH })), 'chit:aaaaaaaa:0123456789abcdef');
  assert.equal(financeRowRef(paid({ row_hash: ROW_HASH })).endsWith(ROW_HASH.slice(0, 16)), true);
  assert.equal(financeRowRef(paid({ row_hash: ROW_HASH })).includes(ROW_HASH.slice(0, 17)), false);
  assert.match(csv, /"'=1\+1"/);
  assert.equal(csvSafeCell('=1+1'), '"\'=1+1"');
  assert.equal(csvSafeCell('+1'), '"\'+1"');
  assert.equal(csvSafeCell('-1'), '"\'-1"');
  assert.equal(csvSafeCell('@sum'), '"\'@sum"');
  assert.equal(csvSafeCell('\t=1'), '"\'\t=1"');
  assert.equal(csvSafeCell('\r=1'), '"\'\r=1"');
  const formulaRef = xeroCsv([paid({ short_id: '=hijack', row_hash: ROW_HASH })]);
  const formulaLine = parseCsv(formulaRef)[1];
  const formulaCell = formulaLine.slice(formulaLine.lastIndexOf(',') + 1);
  assert.equal(formulaCell.startsWith('='), false);
  assert.equal(csvSafeCell('=chit:aaaaaaaa:0123456789abcdef'), '"\'=chit:aaaaaaaa:0123456789abcdef"');
  const qbFormula = quickbooksCsv([paid({ short_id: '=hijack', row_hash: ROW_HASH })]);
  assert.equal(qbFormula.includes('(Chit receipt ='), false);
});

test('sample pack manifest is marked sample true', () => {
  const files = packFiles({
    sample: true,
    agent_id: 'sample',
    entries: [paid({ sample: true })],
  });
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.sample, true);
  assert.equal(manifest.signed, false);
  assert.equal(manifest.schema, 'chit402.finance_export.v1');
  assert.match(files['README.txt'], /Each bank row carries a reference anyone can look up\./);
  assert.equal(files['README.txt'].includes('rows verified'), false);
  assert.equal(files['README.txt'].includes('Verified'), false);
  const live = JSON.parse(packFiles({ agent_id: 7, entries: [paid()] })['manifest.json']);
  assert.equal(Object.hasOwn(live, 'sample'), false);
});

test('pack files contain no secrets or full book ids and pass the public identifier guard', () => {
  const book = {
    agent_id: 7,
    book_id: BOOK_UUID,
    session: SESSION,
    coverage: { book_id: BOOK_UUID, scope: { book_id: BOOK_UUID, from: null, to: null, limit: 200 } },
    entries: [paid({ session: SESSION, token: 'tok-secret' })],
    summary: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z', session: SESSION },
  };
  const files = packFiles(book, { forbiddenSecrets: [SESSION] });
  for (const [name, text] of Object.entries(files)) {
    assert.equal(text.includes(SESSION), false, name);
    assert.equal(text.includes(BOOK_UUID), false, name);
    assert.equal(text.includes('tok-secret'), false, name);
    assert.equal(text.includes('session='), false, name);
    assert.equal(text.includes('Bearer '), false, name);
    assert.deepEqual(scanContent(`apps/web/pack/${name}`, text), []);
  }
  assert.throws(
    () => buildAccountantPack({
      entries: [paid({ payee: SESSION })],
      book_id: BOOK_UUID,
    }, { forbiddenSecrets: [SESSION] }),
    /secret would leak/,
  );
});

test('decimal sums stay exact for 0.1 plus 0.2 and 6-decimal USDC', () => {
  assert.equal(addDecimalStrings('0.1', '0.2'), '0.3');
  assert.equal(addDecimalStrings('0.000001', '0.000002'), '0.000003');
  assert.equal(addDecimalStrings(atomicToUsdcDecimal('100000'), atomicToUsdcDecimal('200000')), '0.3');
  assert.equal(addDecimalStrings('1.5', '-0.002'), '1.498');
  assert.equal(addDecimalStrings('0', '0.000001'), '0.000001');
  assert.equal(addDecimalStrings('-0.1', '-0.2'), '-0.3');
  assert.equal(addDecimalStrings('', '0.2'), '0.2');
  assert.equal(addDecimalStrings('nope', '0.2'), '0.2');
  assert.equal(Number('0.1') + Number('0.2') === 0.3, false);
  const rows = [
    paid({ payment: { rail: 'usdc', amount: '100000', ref: 'base:a' } }),
    paid({
      task_id: TASK_B,
      row_hash: ROW_HASH_B,
      payment: { rail: 'usdc', amount: '200000', ref: 'base:b' },
    }),
    paid({
      task_id: 'chit-cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      row_hash: ROW_HASH,
      payment: { rail: 'usdc', amount: '1', ref: 'base:c' },
    }),
  ];
  const refund = paid({
    task_id: 'chit-dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    act: 'refund',
    row_hash: ROW_HASH_B,
    payment: { rail: 'usdc', amount: '2000', ref: 'base:refund' },
  });
  const manifest = JSON.parse(financeExportManifest({ agent_id: 7, entries: [...rows, refund] }));
  assert.equal(manifest.sum, '0.298001');
  const spendOnly = JSON.parse(financeExportManifest({ agent_id: 7, entries: rows }));
  assert.equal(spendOnly.sum, '0.300001');
  assert.equal(spendOnly.row_count, 3);
  assert.equal(spendOnly.rows.length, 3);
  assert.equal(typeof manifest.sum, 'string');
  assert.equal(manifest.row_count, 4);
  assert.equal(manifest.rows.length, 4);
  assert.equal(manifest.missing_row_hash_count, 0);
  assert.equal(manifest.rows[3].ref, 'chit:dddddddd:fedcba9876543210');
  const qb = quickbooksCsv(rows);
  assert.match(qb, /,-0\.1\n/);
  assert.match(qb, /,-0\.2\n/);
  assert.match(qb, /,-0\.000001\n/);
});

test('period basis is collected_at in UTC and week-boundary rows match in both CSVs', () => {
  const book = {
    agent_id: 7,
    entries: [
      paid({
        collected_at: '2026-12-18T00:30:00+02:00',
        payment: { rail: 'usdc', amount: '2000', ref: 'base:in' },
      }),
      paid({
        task_id: TASK_B,
        row_hash: ROW_HASH_B,
        collected_at: '2026-12-18T00:30:00-02:00',
        payment: { rail: 'usdc', amount: '3000', ref: 'base:out' },
      }),
    ],
    summary: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' },
  };
  assert.equal(utcCollectedAt('2026-12-18T00:30:00+02:00'), '2026-12-17T22:30:00.000Z');
  assert.equal(utcCollectedAt('2026-12-18T00:30:00-02:00'), '2026-12-18T02:30:00.000Z');
  assert.deepEqual(packPeriodBounds(book), {
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
    timezone: 'UTC',
    timestamp: 'collected_at',
  });
  assert.equal(rowInPackPeriod(book.entries[0], book), true);
  assert.equal(rowInPackPeriod(book.entries[1], book), false);
  assert.equal(rowInPackPeriod({ collected_at: '2026-12-11T00:00:00.000Z' }, book), true);
  assert.equal(rowInPackPeriod({ collected_at: '2026-12-18T00:00:00.000Z' }, book), true);
  assert.equal(rowInPackPeriod({ collected_at: '2026-12-10T23:59:59.999Z' }, book), false);
  assert.equal(rowInPackPeriod({ collected_at: '2026-12-18T00:00:00.001Z' }, book), false);
  assert.equal(rowInPackPeriod({ collected_at: '' }, book), false);
  assert.equal(rowInPackPeriod({ collected_at: '' }, book, { keepUndated: true }), true);
  assert.equal(utcCollectedAt(''), '');
  assert.equal(utcCollectedAt('not-a-date'), '');
  assert.equal(utcCollectedAt(null), '');
  const weekly = weeklySpendCsv(book.entries, 'https://api.chit402.com', book);
  const qb = quickbooksCsv(book.entries, 'https://api.chit402.com', book);
  const xero = xeroCsv(book.entries, 'https://api.chit402.com', book);
  assert.equal(weekly.includes('2026-12-17T22:30:00.000Z'), true);
  assert.equal(weekly.includes('2026-12-18T02:30:00.000Z'), false);
  assert.equal(weekly.includes(TASK), false);
  assert.match(qb, /^Date,Description,Amount\n2026\/12\/17,/);
  assert.equal(qb.trimEnd().split('\n').length, 2);
  assert.match(xero, /\n2026\/12\/17,/);
  assert.equal(xero.includes('chit:bbbbbbbb:'), false);
  const files = packFiles(book);
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.period.timezone, 'UTC');
  assert.equal(manifest.period.timestamp, 'collected_at');
  assert.equal(manifest.row_count, 1);
  assert.match(files['README.txt'], /collected_at in UTC/);
  assert.match(files['README.txt'], /week boundary/);
});

test('rows with no row_hash use :none and the manifest counts them', () => {
  const files = packFiles({
    agent_id: 7,
    entries: [
      paid({ row_hash: undefined }),
      paid({
        task_id: 'reported-1',
        evidence: 'openrouter_reported',
        collected: false,
        payment: { rail: 'reported', amount: '9000', ref: 'or:1' },
      }),
    ],
  });
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.rows[0].ref, 'chit:aaaaaaaa:none');
  assert.equal(manifest.rows[0].missing_row_hash, true);
  assert.equal(Object.hasOwn(manifest.rows[0], 'status'), false);
  assert.equal(manifest.missing_row_hash_count, 1);
  assert.match(manifest.missing_row_hash_note, /none/);
  assert.match(files['README.txt'], /Each bank row carries a reference anyone can look up\./);
  assert.match(files['README.txt'], /The CSV files do not prove that no rows were removed\. A completeness check comes later\./);
  assert.equal(files['README.txt'].includes('rows verified'), false);
  assert.equal(files['README.txt'].includes('chit402.com/check'), false);
  assert.equal(files['README.txt'].includes('Verified'), false);
  assert.equal((files['README.txt'].match(/do not prove that no rows were removed/g) || []).length, 2);
  assert.equal(files['README.txt'].includes('chit402-verify --pack'), false);
  assert.equal(files['quickbooks.csv'].includes('chit:aaaaaaaa:none'), true);
  assert.equal(files['xero.csv'].includes('chit:aaaaaaaa:none'), true);
});

function spendRows(html) {
  return String(html || '').split('<tr class="spend-row">').slice(1);
}

function rowByTrust(html, trust) {
  return spendRows(html).find((row) => row.includes(`data-label="Trust">${trust}<`)) || '';
}

test('weekly report shows a green check only on rows that were checked and paid', () => {
  const html = weeklyReportHtml({
    agent_id: 7,
    entries: [
      paid(),
      paid({
        task_id: 'reported-1',
        evidence: 'openrouter_reported',
        collected: false,
        payment: { rail: 'reported', amount: '9000', ref: 'or:1' },
      }),
      {
        task_id: 'uv-1',
        evidence: 'UNVERIFIED',
        collected: false,
        collected_at: '2026-12-17T12:00:00.000Z',
        payment: { rail: 'usdc', amount: '3000', ref: 'base:uv' },
      },
      {
        task_id: 'owed-1',
        evidence: 'refund_owed',
        collected: false,
        collected_at: '2026-12-17T12:00:00.000Z',
        refund_status: 'owed',
        payment: { rail: 'usdc', amount: '4000', ref: 'base:owed' },
      },
      paid({
        task_id: 'inflow-1',
        evidence: 'inflow_claimed',
        collected: false,
        inflow_claim: { bucket: 'ops' },
        payment: { rail: 'usdc', amount: '5000', ref: 'base:in' },
      }),
    ],
  }, { apiHost: 'https://api.chit402.com' });
  const checked = rowByTrust(html, 'Checked');
  assert.match(checked, /class="verified-check"/);
  assert.match(html, /color: #0a7a32/);
  assert.match(html, /href="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa"/);
  assert.match(html, /title="chit:aaaaaaaa:0123456789abcdef"/);
  assert.match(html, /<small class="short-code">chit:aaaaaaaa:0123456789abcdef<\/small>/);
  assert.match(html, /font-size: 13px/);
  assert.equal((html.match(/class="verified-check"/g) || []).length, 1);
  assert.equal(rowByTrust(html, 'Could not check').includes('class="verified-check"'), false);
  assert.match(rowByTrust(html, 'Could not check'), /class="unchecked-mark"/);
  const reported = spendRows(html).find((row) => row.includes('reported-1') || row.includes('$0.009 USDC')) || '';
  assert.equal(reported.includes('class="verified-check"'), false);
  assert.match(reported, /class="unchecked-mark"/);
  const unverified = spendRows(html).find((row) => row.includes('uv-1') || row.includes('Could not check')) || '';
  assert.equal(unverified.includes('class="verified-check"'), false);
  const owed = spendRows(html).find((row) => row.includes('owed-1') || row.includes('$0.004 USDC')) || '';
  assert.equal(owed.includes('class="verified-check"'), false);
  assert.match(owed, /class="unchecked-mark"/);
  const selfReported = rowByTrust(html, 'Self-reported');
  assert.equal(selfReported.includes('class="verified-check"'), false);
  assert.match(selfReported, /class="unchecked-mark"/);
  const unverifiedHtml = weeklyReportHtml({
    entries: [{
      task_id: 'uv-1',
      evidence: 'UNVERIFIED',
      collected: false,
      collected_at: '2026-12-17T12:00:00.000Z',
      payment: { rail: 'usdc', amount: null, ref: 'base:uv' },
    }],
  });
  assert.equal((unverifiedHtml.match(/class="verified-check"/g) || []).length, 0);
  assert.match(unverifiedHtml, /class="unchecked-mark"/);
  const files = packFiles({
    agent_id: 7,
    entries: [paid(), paid({ task_id: TASK_B, row_hash: ROW_HASH_B, payment: { rail: 'usdc', amount: '2000', ref: 'base:2' } })],
  });
  assert.equal(files['quickbooks.csv'].includes('✓'), false);
  assert.equal(files['xero.csv'].includes('✓'), false);
  assert.equal(files['weekly-spend.csv'].includes('✓'), false);
  assert.equal(files['weekly-report.html'].includes('✓') || files['weekly-report.html'].includes('&#10003;'), true);
  assert.match(files['weekly-report.html'], /white-space: nowrap/);
  assert.match(files['weekly-report.html'], /@media \(max-width: 768px\)/);
  assert.match(files['weekly-report.html'], /td\.receipt-cell \{ min-width: 16rem; \}/);
  assert.match(files['weekly-report.html'], /\.short-code, \.receipt-link \{ display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/);
  assert.equal(files['weekly-report.html'].includes('overflow-wrap: anywhere'), false);
  assert.match(files['weekly-report.html'], /@media \(max-width: 768px\) \{[\s\S]*\.short-code, \.receipt-link, \.verified-link \{ max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/);
  assert.match(files['weekly-report.html'], /@media print \{[\s\S]*td\.receipt-cell \{ min-width: 0; \}/);
  assert.match(files['weekly-report.html'], /@media print \{[\s\S]*grid-template-areas: "time amount" "payee payee" "trust trust" "call call" "rail rail" "receipt receipt"/);
  assert.match(files['weekly-report.html'], /@media print/);
});

test('mutation pins cover hash length, skip classes, escaping, and pack guards', () => {
  assert.equal(packRowHash({ row_hash: '0123456789abcdef' }), '0123456789abcdef');
  assert.equal(financeRowRef({ task_id: TASK, row_hash: '0123456789abcdef' }), 'chit:aaaaaaaa:0123456789abcdef');
  const onlyFrom = { summary: { from: '2026-12-11T00:00:00.000Z' } };
  assert.equal(rowInPackPeriod(paid(), onlyFrom), true);
  assert.equal(rowInPackPeriod(paid({ collected_at: '2026-12-10T00:00:00.000Z' }), onlyFrom), false);
  const onlyTo = { summary: { to: '2026-12-18T00:00:00.000Z' } };
  assert.equal(rowInPackPeriod(paid(), onlyTo), true);
  assert.equal(rowInPackPeriod(paid({ collected_at: '2026-12-19T00:00:00.000Z' }), onlyTo), false);
  assert.equal(addDecimalStrings('1.10', '0.00'), '1.1');
  assert.equal(addDecimalStrings('1.0', '0'), '1');
  const longTask = `row-${'z'.repeat(30)}`;
  assert.equal(financeShortId({ task_id: longTask }), longTask);
  assert.equal(financeShortId({}), 'unknown');
  assert.equal(financeShortId({ task_id: '' }), 'unknown');
  const exact = financeRowRef({ short_id: 'a'.repeat(233), row_hash: ROW_HASH });
  assert.equal(exact.length, 255);
  assert.equal(exact.endsWith(`:${ROW_HASH.slice(0, 16)}`), true);
  const periodBook = { summary: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' } };
  assert.equal(financeSkipClass(paid({ collected_at: '2026-12-01T00:00:00.000Z' }), periodBook), 'out_of_period');
  assert.equal(financeSkipClass(paid({ evidence: 'refund_owed' })), 'refund_owed');
  assert.equal(financeSkipClass(paid({ payment: { rail: 'REPORTED', amount: '2000', ref: 'r:1' } })), 'reported');
  assert.equal(financeSkipClass(paid({ evidence: 'inflow_claimed' })), 'inflow');
  assert.equal(financeSkipClass(paid({ evidence: 'RECORDED_BY_SETTLE' })), 'recorded');
  assert.equal(financeSkipClass(paid({ collected_at: 'not-a-date' })), 'invalid_date');
  assert.equal(financeSkipClass(paid({ collected: false })), 'unverified');
  assert.equal(financeSkipClass(paid({ payment: { rail: 'usdc', amount: '0', ref: 'base:0' } })), 'invalid_amount');
  const undated = paid({
    task_id: 'undated-1',
    collected_at: '',
    evidence: 'openrouter_reported',
    collected: false,
    payment: { rail: 'reported', amount: '2000', ref: 'or:u' },
  });
  const undatedBook = {
    agent_id: 7,
    entries: [paid(), undated],
    summary: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' },
  };
  const files = packFiles(undatedBook);
  assert.equal(files['weekly-spend.csv'].includes(',2000,'), true);
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.excluded.reported.count, 1);
  const html = weeklyReportHtml(undatedBook, { apiHost: 'https://api.chit402.com' });
  assert.match(html, /\$0\.002 USDC/);
  assert.match(html, />Reported</);
  assert.equal(html.includes('2000 reported'), false);
  assert.match(html, /undated-1/);
  assert.match(files['README.txt'], /Each bank row carries a reference anyone can look up\./);
  assert.match(files['README.txt'], /Rows left out of those two files/);
  assert.equal(files['README.txt'].includes('rows verified'), false);
  const xero = xeroCsv([paid()], 'https://api.chit402.com', { agent_id: 7 });
  assert.equal(xero.includes('Chit receipt'), false);
  assert.match(xero, /cost center Research specialist/);
  const commaRow = paid({ agent_name: 'ops,west' });
  assert.match(quickbooksCsv([commaRow], 'https://api.chit402.com', { agent_id: 7 }), /"Paid Chit402 cost center ops,west /);
  assert.match(xeroCsv([commaRow], 'https://api.chit402.com', { agent_id: 7 }), /"Paid Chit402 cost center ops,west /);
  assert.doesNotThrow(() => buildAccountantPack({ agent_id: 7, entries: [paid()] }));
  assert.doesNotThrow(() => buildAccountantPack({ book_id: '', agent_id: 7, entries: [paid()] }));
  assert.throws(
    () => buildAccountantPack({
      book_id: BOOK_UUID,
      agent_id: 7,
      entries: [paid({ payee: BOOK_UUID, agent_name: BOOK_UUID })],
    }),
    /full book id would leak/,
  );
});

test('hash, short-id, period, and excluded-sum mutants die on strict assertions', () => {
  assert.equal(packRowHash({ row_hash: '0123456789abcde' }), '');
  assert.equal(financeRowRef({ task_id: TASK, row_hash: '0123456789abcde' }), 'chit:aaaaaaaa:none');
  assert.equal(packRowHash({ row_hash: ROW_HASH.toUpperCase() }), ROW_HASH);
  assert.equal(financeRowRef(paid({ row_hash: ROW_HASH.toUpperCase() })), 'chit:aaaaaaaa:0123456789abcdef');
  assert.equal(financeShortId({ short_id: 'a'.repeat(240) }), 'a'.repeat(240));
  assert.equal(financeShortId({ short_id: 'a'.repeat(240) }).length, 240);
  assert.equal(financeShortId({ short_id: 'a'.repeat(241) }), 'a'.repeat(240));
  assert.equal(financeShortId({ short_id: 'a'.repeat(241) }).length, 240);
  assert.equal(financeShortId({ task_id: 'b'.repeat(241) }).length, 240);
  const coverageOnly = {
    coverage: { scope: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' } },
  };
  assert.deepEqual(packPeriodBounds(coverageOnly), {
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
    timezone: 'UTC',
    timestamp: 'collected_at',
  });
  assert.equal(rowInPackPeriod(paid(), coverageOnly), true);
  assert.equal(rowInPackPeriod(paid({ collected_at: '2026-12-10T23:59:59.999Z' }), coverageOnly), false);
  assert.equal(rowInPackPeriod(paid({ collected_at: '2026-12-18T00:00:00.001Z' }), coverageOnly), false);
  const coverageFiles = packFiles({
    agent_id: 7,
    coverage: { scope: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' } },
    entries: [
      paid(),
      paid({
        task_id: TASK_B,
        row_hash: ROW_HASH_B,
        collected_at: '2026-12-10T12:00:00.000Z',
        payment: { rail: 'usdc', amount: '2000', ref: 'base:out' },
      }),
    ],
  });
  assert.equal(coverageFiles['quickbooks.csv'].includes('chit:bbbbbbbb:'), false);
  assert.equal(JSON.parse(coverageFiles['manifest.json']).row_count, 1);
  const accumulated = JSON.parse(financeExportManifest({
    agent_id: 7,
    entries: [
      paid({
        task_id: 'reported-a',
        evidence: 'openrouter_reported',
        collected: false,
        payment: { rail: 'reported', amount: '200000', ref: 'or:a' },
      }),
      paid({
        task_id: 'reported-b',
        evidence: 'openrouter_reported',
        collected: false,
        payment: { rail: 'reported', amount: '300000', ref: 'or:b' },
      }),
    ],
  }));
  assert.equal(accumulated.excluded.reported.count, 2);
  assert.equal(accumulated.excluded.reported.sum, '0.5');
  assert.equal(accumulated.excluded.reported.sum === '0.3', false);
});

test('sample refs, UUID refs, description caps, and refund-owed signs stay public-safe', () => {
  assert.equal(
    financeRowRef({ task_id: 'chit-sample-solana-standup-brief', row_hash: ROW_HASH }),
    'chit:sample-solana-standup-brief:0123456789abcdef',
  );
  assert.equal(financeRowRef({ task_id: 'chit-sample-solana-standup-brief' }).includes('chit:chit-'), false);
  assert.equal(financeShortId({ task_id: '3155b7d8-4315-44bc-bfdc-bf6b78ff2d15' }), '3155b7d8');
  assert.equal(
    financeRowRef({ task_id: '3155b7d8-4315-44bc-bfdc-bf6b78ff2d15', row_hash: ROW_HASH }),
    'chit:3155b7d8:0123456789abcdef',
  );
  assert.equal(financeRowRef({ task_id: '3155b7d8-4315-44bc-bfdc-bf6b78ff2d15' }).includes('3155b7d8-4315'), false);
  assert.equal(financeShortId({ short_id: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' }), 'aaaaaaaa');
  const longPayee = `Vendor ${'Q'.repeat(280)}`;
  const qb = quickbooksCsv([paid({ payee: longPayee })], 'https://api.chit402.com', { agent_id: 7 });
  const qbLine = parseCsv(qb)[1];
  const qbDesc = qbLine.slice(qbLine.indexOf(',') + 1, qbLine.lastIndexOf(','));
  const unquoted = qbDesc.startsWith('"') ? qbDesc.slice(1, -1).replace(/""/g, '"') : qbDesc;
  assert.equal(unquoted.length, 255);
  assert.equal(unquoted.endsWith('(Chit receipt chit:aaaaaaaa:0123456789abcdef)'), true);
  assert.equal(unquoted.includes('0123456789abcde)'), false);
  const cappedRef = financeRowRef(paid({ short_id: 'a'.repeat(250), row_hash: ROW_HASH }));
  assert.equal(cappedRef.length, 255);
  assert.equal(cappedRef.endsWith(':0123456789abcdef'), true);
  const owedRefund = {
    task_id: 'owed-refund',
    act: 'refund',
    evidence: 'refund_owed',
    refund_status: 'owed',
    collected: false,
    collected_at: '2026-12-17T12:00:00.000Z',
    payment: { rail: 'usdc', amount: '1000', ref: 'base:owed' },
  };
  const owedManifest = JSON.parse(financeExportManifest({ agent_id: 7, entries: [owedRefund] }));
  assert.equal(owedManifest.excluded.refund_owed.count, 1);
  assert.equal(owedManifest.excluded.refund_owed.sum, '0.001');
  assert.equal(owedManifest.excluded.refund_owed.sum.startsWith('-'), false);
  assert.equal(String(owedManifest.reconciliation.excluded_sum).includes('-0.001'), false);
});

test('date-only period starts and zone-less timestamps normalize to UTC', () => {
  assert.equal(utcCollectedAt('2026-12-11'), '2026-12-11T00:00:00.000Z');
  assert.equal(utcCollectedAt('2026-12-17T12:00:00'), '2026-12-17T12:00:00.000Z');
  const book = {
    agent_id: 7,
    entries: [paid({ collected_at: '2026-12-17T12:00:00' })],
    summary: { from: '2026-12-11', to: '2026-12-18' },
  };
  assert.deepEqual(packPeriodBounds(book), {
    from: '2026-12-11T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
    timezone: 'UTC',
    timestamp: 'collected_at',
  });
  const files = packFiles(book);
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.period.start, '2026-12-11T00:00:00.000Z');
  assert.equal(manifest.period.end.includes('T'), true);
  assert.match(files['quickbooks.csv'], /^Date,Description,Amount\n2026\/12\/17,/);
  assert.equal(files['weekly-spend.csv'].includes('2026-12-17T12:00:00.000Z'), true);
  const zoned = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { utcCollectedAt, packPeriodBounds } from ${JSON.stringify(new URL('../src/lib/accountantPack.mjs', import.meta.url).href)};
    const bounds = packPeriodBounds({ summary: { from: '2026-12-11', to: '2026-12-18T00:00:00' } });
    process.stdout.write([
      utcCollectedAt('2026-12-11'),
      utcCollectedAt('2026-12-17T12:00:00'),
      bounds.from,
      bounds.to,
    ].join('|'));
  `], { encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York' } });
  assert.equal(
    zoned,
    '2026-12-11T00:00:00.000Z|2026-12-17T12:00:00.000Z|2026-12-11T00:00:00.000Z|2026-12-18T00:00:00.000Z',
  );
});

test('skip-class fallbacks, invalid dates, and README completeness stay pinned', () => {
  const periodBook = { summary: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' } };
  assert.equal(financeSkipClass(paid({ collected_at: '' }), periodBook), 'invalid_date');
  assert.equal(financeSkipClass(paid({ collected_at: 'not-a-date' }), periodBook), 'invalid_date');
  assert.equal(financeSkipClass({
    task_id: 'owed-status',
    evidence: 'collected',
    collected: false,
    collected_at: '2026-12-17T12:00:00.000Z',
    refund_status: 'owed',
    payment: { rail: 'usdc', amount: '2000', ref: 'base:owed' },
  }), 'refund_owed');
  assert.equal(financeSkipClass({
    task_id: 'blk-event',
    event: 'policy_blocked',
    collected: false,
    collected_at: '2026-12-17T12:00:00.000Z',
    payment: { rail: 'usdc', amount: '2000', ref: 'base:blk' },
  }), 'blocked');
  assert.equal(financeSkipClass(paid({
    evidence: 'collected',
    payment: { rail: 'reported', amount: '2000', ref: 'r:1' },
  })), 'reported');
  assert.equal(financeSkipClass(paid({
    evidence: 'collected',
    collected: false,
    inflow_claim: { bucket: 'ops' },
  })), 'inflow');
  const badDate = packFiles({
    agent_id: 7,
    entries: [paid(), paid({ task_id: TASK_B, row_hash: ROW_HASH_B, collected_at: 'not-a-date' })],
  });
  assert.equal(badDate['quickbooks.csv'].includes('chit:bbbbbbbb:'), false);
  assert.equal(JSON.parse(badDate['manifest.json']).excluded.invalid_date.count, 1);
  const readme = packFiles({ agent_id: 7, entries: [paid()] })['README.txt'];
  assert.equal((readme.match(/do not prove that no rows were removed/g) || []).length, 2);
  assert.equal(readme.includes('prove that no rows were removed') && !readme.includes('do not prove that no rows were removed'), false);
  assert.equal(utcCollectedAt(''), '');
  assert.equal(utcCollectedAt('   '), '');
  assert.equal(financeShortId({ task_id: 'xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }), 'aaaaaaaa');
  assert.equal(financeRowRef({ task_id: 'xfuel-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', row_hash: ROW_HASH }), 'chit:aaaaaaaa:0123456789abcdef');
  assert.equal(financeSkipClass({
    task_id: 'blk-evidence',
    evidence: 'collected',
    event: 'policy_blocked',
    collected: false,
    collected_at: '2026-12-17T12:00:00.000Z',
    payment: { rail: 'usdc', amount: '2000', ref: 'base:blk' },
  }), 'blocked');
  assert.equal(financeSkipClass({
    task_id: 'arr-1',
    evidence: 'ARRIVAL_UNVERIFIED',
    collected: false,
    collected_at: '2026-12-17T12:00:00.000Z',
    payment: { rail: 'usdc', amount: '2000', ref: 'base:arr' },
  }), 'unverified');
  assert.deepEqual(packPeriodBounds({}), {
    from: null,
    to: null,
    timezone: 'UTC',
    timestamp: 'collected_at',
  });
  assert.equal(passRowHashThrough(null), null);
  assert.equal(addDecimalStrings('', ''), '0');
  const expanded = JSON.parse(financeExportManifest({
    agent_id: 7,
    entries: [
      paid({ collected_at: '2026-12-16T12:00:00.000Z' }),
      paid({
        task_id: TASK_B,
        row_hash: ROW_HASH_B,
        collected_at: '2026-12-18T12:00:00.000Z',
        payment: { rail: 'usdc', amount: '2000', ref: 'base:2' },
      }),
    ],
  }));
  assert.equal(expanded.period.start, '2026-12-16T12:00:00.000Z');
  assert.equal(expanded.period.end, '2026-12-18T12:00:00.000Z');
  const owedStatus = JSON.parse(financeExportManifest({
    agent_id: 7,
    entries: [{
      task_id: 'owed-status-refund',
      act: 'refund',
      evidence: 'collected',
      refund_status: 'owed',
      collected: false,
      collected_at: '2026-12-17T12:00:00.000Z',
      payment: { rail: 'usdc', amount: '1000', ref: 'base:owed' },
    }],
  }));
  assert.equal(owedStatus.excluded.refund_owed.sum, '0.001');
  const owedEvent = JSON.parse(financeExportManifest({
    agent_id: 7,
    entries: [{
      task_id: 'owed-event-refund',
      act: 'refund',
      event: 'refund_owed',
      collected: false,
      collected_at: '2026-12-17T12:00:00.000Z',
      payment: { rail: 'usdc', amount: '1000', ref: 'base:owed' },
    }],
  }));
  assert.equal(owedEvent.excluded.unverified.sum, '0.001');
  assert.equal(String(owedEvent.reconciliation.excluded_sum).startsWith('-'), false);
  const checkedOwedHtml = weeklyReportHtml({
    entries: [paid({ refund_status: 'owed' })],
  }, { apiHost: 'https://api.chit402.com' });
  assert.match(checkedOwedHtml, /class="verified-check"/);
  assert.match(checkedOwedHtml, /\$1\.50 USDC/);
  assert.match(checkedOwedHtml, /Checked spend \$1\.50 USDC/);
  const zeroHtml = weeklyReportHtml({
    entries: [paid({ payment: { rail: 'usdc', amount: '0', ref: 'base:0' } })],
  });
  assert.equal(zeroHtml.includes('class="verified-check"'), false);
  assert.doesNotThrow(() => buildAccountantPack({ book_id: '', agent_id: 7, entries: [paid()] }));
});

test('weekly report HTML uses human amounts, rails, times, and a self-contained layout', () => {
  const html = weeklyReportHtml({
    agent_id: 7,
    summary: { from: '2026-12-24T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
    entries: [
      paid({ collected_at: '2026-12-29T15:04:00.000Z' }),
      paid({
        task_id: TASK_B,
        row_hash: ROW_HASH_B,
        collected_at: '2026-12-29T16:10:00.000Z',
        payment: { rail: 'base', amount: '4200000', ref: 'base:2' },
        payee: 'OpenRouter',
      }),
      paid({
        task_id: 'reported-1',
        evidence: 'openrouter_reported',
        collected: false,
        collected_at: '2026-12-28T11:00:00.000Z',
        payment: { rail: 'reported', amount: '9000', ref: 'or:1' },
      }),
      paid({
        task_id: 'card-1',
        evidence: 'UNVERIFIED',
        collected: false,
        collected_at: '2026-12-28T12:00:00.000Z',
        payment: { rail: 'stripe', amount: '6400000', ref: 'stripe:1' },
      }),
      paid({
        task_id: 'sol-1',
        collected_at: '2026-12-27T09:00:00.000Z',
        payment: { rail: 'solana', amount: '1800000', ref: 'sol:1' },
      }),
      paid({
        task_id: 'nano-1',
        collected_at: '2026-12-27T10:00:00.000Z',
        payment: { rail: 'nano', amount: '5000', ref: 'nano:1' },
      }),
    ],
  }, { apiHost: 'https://api.chit402.com' });
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.equal(html.includes('fonts.googleapis'), false);
  assert.equal(html.includes('fonts.gstatic'), false);
  assert.equal(/https?:\/\/[^"']+\.(?:css|woff2?|png|svg)/.test(html), false);
  assert.match(html, /box-sizing: border-box/);
  assert.match(html, /max-width: 100%/);
  assert.match(html, /Outfit, ui-sans-serif, system-ui, sans-serif/);
  assert.match(html, /"IBM Plex Mono"/);
  assert.match(html, /a \{ color: #007a96;/);
  assert.match(html, /a:hover \{ text-decoration: underline; \}/);
  assert.match(html, /<svg class="brand-mark"/);
  assert.match(html, /aria-label="Chit402"/);
  assert.match(html, /\$1\.50 USDC/);
  assert.match(html, /\$4\.20 USDC/);
  assert.match(html, /\$0\.009 USDC/);
  assert.match(html, /\$6\.40 USD/);
  assert.match(html, /\$1\.80 USDC/);
  assert.match(html, /5000 nano/);
  assert.equal(html.includes('$6.40 USDC'), false);
  assert.equal(html.includes('$1.5 '), false);
  assert.equal(html.includes('4200000'), false);
  assert.equal(html.includes('9000 reported'), false);
  assert.equal(html.includes('6400000 stripe'), false);
  assert.match(html, />Base</);
  assert.match(html, />Solana</);
  assert.match(html, />Card</);
  assert.match(html, />Reported</);
  assert.equal(html.includes('>base<'), false);
  assert.equal(html.includes('>solana<'), false);
  assert.equal(html.includes('>stripe<'), false);
  assert.equal(html.includes('>reported<'), false);
  assert.match(html, /Dec 29, 3:04 PM UTC/);
  assert.match(html, /title="2026-12-29T15:04:00.000Z"/);
  assert.match(html, /href="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa"/);
  assert.match(html, /title="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa"/);
  assert.match(html, />\/r\/chit-aaaaaaaa</);
  assert.equal(html.includes('>https://www.chit402.com/r/chit-aaaaaaaa<'), false);
  assert.match(html, /class="mark-col"/);
  assert.match(html, /class="legend"/);
  assert.match(html, /Checked spend \$7\.50 USDC/);
  assert.match(html, /grid-template-areas: "time amount"/);
  assert.match(html, /@media print/);
});

test('weekly report totals, noon, midnight, nano, refunds, and undated times stay exact', () => {
  const noon = weeklyReportHtml({
    entries: [paid({ collected_at: '2026-12-29T12:00:00.000Z' })],
  });
  assert.match(noon, /Dec 29, 12:00 PM UTC/);
  assert.equal(noon.includes('12:00 AM'), false);
  const midnight = weeklyReportHtml({
    entries: [paid({ collected_at: '2026-12-29T00:04:00.000Z' })],
  });
  assert.match(midnight, /Dec 29, 12:04 AM UTC/);
  assert.equal(midnight.includes('>0:04'), false);
  assert.equal(midnight.includes(' 0:04 '), false);
  const collectedFalse = weeklyReportHtml({
    entries: [paid({ collected: false })],
  });
  assert.match(collectedFalse, /data-label="Trust">Checked</);
  assert.equal(collectedFalse.includes('class="verified-check"'), false);
  assert.match(collectedFalse, /class="unchecked-mark"/);
  const selfReported = weeklyReportHtml({
    entries: [paid({ evidence: 'inflow_claimed', collected: true, inflow_claim: { bucket: 'ops' } })],
  });
  assert.match(selfReported, /data-label="Trust">Self-reported</);
  assert.equal(selfReported.includes('class="verified-check"'), false);
  const nano = weeklyReportHtml({
    entries: [paid({ payment: { rail: 'nano', amount: '123', ref: 'nano:1' } })],
  });
  assert.match(nano, /123 nano/);
  assert.equal(nano.includes('Amount not checked'), false);
  const undated = weeklyReportHtml({
    entries: [paid({ collected_at: '' })],
  });
  assert.match(undated, /Time unknown/);
  const refund = paid({
    task_id: TASK_B,
    row_hash: ROW_HASH_B,
    act: 'refund',
    parent_ref: TASK,
    payment: { rail: 'usdc', amount: '250000', ref: 'base:refund' },
  });
  const mixed = weeklyReportHtml({
    entries: [
      paid({ payment: { rail: 'usdc', amount: '1500000', ref: 'base:1' } }),
      paid({
        task_id: 'card-paid',
        evidence: 'collected',
        collected: true,
        payment: { rail: 'stripe', amount: '6400000', ref: 'stripe:1' },
      }),
      refund,
    ],
  });
  assert.match(mixed, /\$6\.40 USD/);
  assert.equal(mixed.includes('$6.40 USDC'), false);
  assert.match(mixed, /Checked spend \$1\.50 USDC · \$6\.40 USD · Refunds \$0\.25 USDC/);
  assert.equal(mixed.includes('Checked spend $1.75'), false);
  const cardRefund = weeklyReportHtml({
    entries: [
      paid({
        task_id: 'card-paid',
        payment: { rail: 'stripe', amount: '6400000', ref: 'stripe:1' },
      }),
      paid({
        task_id: 'card-refund',
        row_hash: ROW_HASH_B,
        act: 'refund',
        payment: { rail: 'stripe', amount: '250000', ref: 'stripe:refund' },
      }),
    ],
  });
  assert.match(cardRefund, /\$6\.40 USD/);
  assert.match(cardRefund, /Checked spend \$6\.40 USD · Refunds \$0\.25 USD/);
  assert.equal(cardRefund.includes('Checked spend $6.65'), false);
  assert.equal(cardRefund.includes('$0.25 USDC'), false);
  const owedChecked = weeklyReportHtml({
    entries: [paid({
      task_id: 'chit-sample-base-router-call',
      refund_status: 'owed',
      payment: { rail: 'base', amount: '2000', ref: 'base:sample-weekly-plan' },
    })],
  });
  assert.match(owedChecked, /data-label="Trust">Checked</);
  assert.match(owedChecked, /class="verified-check"/);
  assert.match(owedChecked, /\$0\.002 USDC/);
  assert.match(owedChecked, /Checked spend \$0\.002 USDC/);
});

test('refund-owed clamp does not strip the minus from other skip classes', () => {
  const refund = paid({
    task_id: 'card-refund',
    act: 'refund',
    payment: { rail: 'stripe', amount: '250000', ref: 'stripe:refund' },
  });
  const manifest = JSON.parse(financeExportManifest({ agent_id: 7, entries: [paid(), refund] }));
  assert.equal(manifest.excluded.other_rail.count, 1);
  assert.equal(manifest.excluded.other_rail.sum, '-0.25');
  assert.equal(String(manifest.excluded.other_rail.sum).startsWith('-'), true);
  assert.equal(manifest.excluded.refund_owed.sum, '0');
});

test('QuickBooks keeps the receipt URL and the same Chit ref as Xero when fields are long', () => {
  const row = paid({
    payee: `Northwind ${'Seller'.repeat(40)}`,
    agent_name: `Research ${'Center'.repeat(40)}`,
  });
  const ref = financeRowRef(row);
  const qb = quickbooksCsv([row], 'https://api.chit402.com', { agent_id: 7 });
  const xero = xeroCsv([row], 'https://api.chit402.com', { agent_id: 7 });
  const qbLine = parseCsv(qb)[1];
  const qbDesc = qbLine.slice(qbLine.indexOf(',') + 1, qbLine.lastIndexOf(','));
  const unquoted = qbDesc.startsWith('"') ? qbDesc.slice(1, -1).replace(/""/g, '"') : qbDesc;
  assert.equal(unquoted.length <= 255, true);
  assert.equal(unquoted.includes('https://www.chit402.com/r/chit-aaaaaaaa'), true);
  assert.equal(unquoted.endsWith(`(Chit receipt ${ref})`), true);
  assert.equal(unquoted.includes('…'), true);
  const xeroCells = parseCsv(xero)[1].split(',');
  assert.equal(xeroCells[xeroCells.length - 1], ref);
  assert.equal(unquoted.includes(ref), true);
});

function quickbooksDescription(csv) {
  const line = parseCsv(csv)[1];
  const cell = line.slice(line.indexOf(',') + 1, line.lastIndexOf(','));
  return cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell;
}

test('QuickBooks keeps an exact 255-character description and clips only the overflowing field', () => {
  const url = 'https://www.chit402.com/r/chit-aaaaaaaa';
  const ref = financeRowRef(paid());
  const suffix = ` (Chit receipt ${ref})`;
  const tail = ` ${url}${suffix}`;
  const head = 'Paid ';
  const seller = 'Chit402';
  const center = 'C'.repeat(255 - `${head}${seller} cost center `.length - tail.length);
  const exact = quickbooksDescription(quickbooksCsv([paid({ agent_name: center })], 'https://api.chit402.com', { agent_id: 7 }));
  assert.equal(exact.length, 255);
  assert.equal(exact.includes(center), true);
  assert.equal(exact.includes('…'), false);
  assert.equal(exact.includes(url), true);
  assert.equal(exact.endsWith(suffix), true);

  const clippedCenter = quickbooksDescription(quickbooksCsv(
    [paid({ agent_name: `${center}Z` })],
    'https://api.chit402.com',
    { agent_id: 7 },
  ));
  assert.equal(clippedCenter.length, 255);
  assert.equal(clippedCenter.includes('…'), true);
  assert.equal(clippedCenter.includes(`${center}Z`), false);
  assert.equal(clippedCenter.includes(url), true);
  assert.equal(clippedCenter.endsWith(suffix), true);

  const room = 255 - head.length - tail.length;
  const oneCharRoom = quickbooksDescription(quickbooksCsv(
    [paid({ payee: 'S'.repeat(room - ' cost center '.length - 1), agent_name: 'CenterNameThatIsLong' })],
    'https://api.chit402.com',
    { agent_id: 7 },
  ));
  assert.equal(oneCharRoom.includes('cost center …'), true);
  assert.equal(oneCharRoom.includes(url), true);
  assert.equal(oneCharRoom.endsWith(suffix), true);
  assert.equal(oneCharRoom.length, 255);

  const fitSeller = 'P'.repeat(room);
  const fit = quickbooksDescription(quickbooksCsv(
    [paid({ payee: fitSeller, agent_name: 'Ops' })],
    'https://api.chit402.com',
    { agent_id: 7 },
  ));
  assert.equal(fit.includes(fitSeller), true);
  assert.equal(fit.includes('…'), false);
  assert.equal(fit.includes(url), true);
  assert.equal(fit.endsWith(suffix), true);

  const overSeller = quickbooksDescription(quickbooksCsv(
    [paid({ payee: `${fitSeller}Q`, agent_name: 'Ops' })],
    'https://api.chit402.com',
    { agent_id: 7 },
  ));
  assert.equal(overSeller.includes('…'), true);
  assert.equal(overSeller.includes(fitSeller), false);
  assert.equal(overSeller.includes(url), true);
  assert.equal(overSeller.endsWith(suffix), true);
  const xeroRef = parseCsv(xeroCsv([paid({ payee: `${fitSeller}Q`, agent_name: 'Ops' })], 'https://api.chit402.com', { agent_id: 7 }))[1].split(',').at(-1);
  assert.equal(xeroRef, ref);
  assert.equal(overSeller.includes(ref), true);
});

test('weekly report mutation survivors change nano, totals, and clipping output', () => {
  const nanoMissing = weeklyReportHtml({
    entries: [paid({ payment: { rail: 'nano', amount: '', ref: 'nano:1' } })],
  });
  assert.match(nanoMissing, /Amount not checked/);
  assert.equal(nanoMissing.includes(' nano'), false);

  const badAmount = weeklyReportHtml({
    entries: [paid({ payment: { rail: 'usdc', amount: '12.5', ref: 'base:bad' } })],
  });
  assert.match(badAmount, /Amount not checked/);
  assert.equal(badAmount.includes('12.5 USDC'), false);

  const empty = weeklyReportHtml({ entries: [] });
  assert.match(empty, /Checked spend \$0\.00 USDC/);

  const usdOnly = weeklyReportHtml({
    entries: [paid({ payment: { rail: 'stripe', amount: '6400000', ref: 'stripe:1' } })],
  });
  assert.match(usdOnly, /Checked spend \$6\.40 USD/);
  assert.equal(usdOnly.includes('$0.00 USDC'), false);

  const usdRefundOnly = weeklyReportHtml({
    entries: [paid({
      act: 'refund',
      payment: { rail: 'stripe', amount: '250000', ref: 'stripe:refund' },
    })],
  });
  assert.match(usdRefundOnly, /Checked spend \$0\.00 USD · Refunds \$0\.25 USD/);

  const url = 'https://www.chit402.com/r/chit-aaaaaaaa';
  const ref = financeRowRef(paid());
  const tail = ` ${url} (Chit receipt ${ref})`;
  const room = 255 - 'Paid '.length - tail.length;
  const boundarySeller = 'S'.repeat(room - ' cost center '.length);
  const boundary = quickbooksDescription(quickbooksCsv(
    [paid({ payee: boundarySeller, agent_name: 'CenterNameThatIsLong' })],
    'https://api.chit402.com',
    {},
  ));
  assert.equal(boundary.includes(boundarySeller), true);
  assert.equal(boundary.includes('cost center'), false);
  assert.equal(boundary.includes(url), true);
  assert.equal(boundary.endsWith(`(Chit receipt ${ref})`), true);

  const noCenter = quickbooksDescription(quickbooksCsv(
    [paid({ payee: 'P'.repeat(room + 8), agent_name: '', agent_id: '' })],
    'https://api.chit402.com',
    {},
  ));
  assert.equal(noCenter.length <= 255, true);
  assert.equal(noCenter.includes('…'), true);
  assert.equal(noCenter.includes('P'.repeat(room + 8)), false);
  assert.equal(noCenter.includes(url), true);
  assert.equal(noCenter.endsWith(`(Chit receipt ${ref})`), true);

  const zeroRoomRow = paid({ short_id: 'a'.repeat(172), payee: 'VisibleSeller', agent_name: '' , agent_id: '' });
  const zeroRoom = quickbooksDescription(quickbooksCsv(
    [zeroRoomRow],
    'https://api.chit402.com',
    {},
  ));
  assert.equal(zeroRoom.length, 255);
  assert.equal(zeroRoom.includes('VisibleSeller'), false);
  assert.equal(zeroRoom.includes(url), true);
  assert.equal(zeroRoom.includes(financeRowRef(zeroRoomRow)), true);
});

function csvDescriptions(csv) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const text = String(csv || '');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.slice(1).map((cols) => cols[1] || '');
}

test('every QuickBooks Description stays within 255 characters and keeps the Xero ref', () => {
  const maxRef = paid({
    short_id: 'a'.repeat(250),
    payee: `Northwind ${'Seller'.repeat(40)}`,
    agent_name: `Research ${'Center'.repeat(40)}`,
  });
  const fixtures = [
    [paid()],
    [paid({ payee: `Northwind ${'Seller'.repeat(40)}`, agent_name: `Research ${'Center'.repeat(40)}` })],
    [paid({ task_id: 'receipt-row-with-a-long-public-id', payee: 'N'.repeat(180) })],
    [maxRef],
    [paid({ row_hash: '', payee: 'No hash seller' })],
  ];
  for (const rows of fixtures) {
    const qb = quickbooksCsv(rows, 'https://api.chit402.com', { agent_id: 7 });
    const xero = xeroCsv(rows, 'https://api.chit402.com', { agent_id: 7 });
    const descriptions = csvDescriptions(qb);
    const refs = parseCsv(xero).slice(1).map((line) => line.split(',').at(-1));
    assert.equal(descriptions.length, rows.length);
    descriptions.forEach((description, index) => {
      assert.equal(description.length <= 255, true, description);
      assert.equal(description.includes(refs[index]), true, description);
    });
  }
  const dropped = csvDescriptions(quickbooksCsv([maxRef], 'https://api.chit402.com', { agent_id: 7 }))[0];
  assert.equal(dropped.length <= 255, true);
  assert.equal(dropped.includes(financeRowRef(maxRef)), true);
  assert.equal(dropped.includes('https://www.chit402.com/r/chit-aaaaaaaa'), false);

  const sampleNow = Date.parse('2026-12-27T12:00:00.000Z');
  const sampleFiles = packFiles(sampleAccountantBook(sampleTreasuryEntries(sampleNow), sampleNow), {
    summaryLine: SAMPLE_PACK_NOTE,
    receiptUrlFor: (taskId) => sampleReceiptUrl(taskId, 'https://api.chit402.com'),
  });
  const sampleDescriptions = csvDescriptions(sampleFiles['quickbooks.csv']);
  const sampleRefs = parseCsv(sampleFiles['xero.csv']).slice(1).map((line) => line.split(',').at(-1));
  assert.equal(sampleDescriptions.length, sampleRefs.length);
  sampleDescriptions.forEach((description, index) => {
    assert.equal(description.length <= 255, true, description);
    assert.equal(description.includes(sampleRefs[index]), true, description);
  });
});

test('unknown rail, receipt wrapper fallback, kept-ref prefix, and seller clip stay exact', () => {
  const unknownRail = weeklyReportHtml({
    entries: [paid({ payment: { rail: 'theta', amount: '1500000', ref: 'theta:1' } })],
  });
  const amountCell = unknownRail.split('data-label="Amount">')[1]?.split('</td>')[0] || '';
  assert.equal(amountCell, '<span class="amount-unknown">Amount not checked</span>');
  assert.equal(unknownRail.includes('$1.50'), false);

  const url = 'https://www.chit402.com/r/chit-aaaaaaaa';
  const wrapperRow = paid({ short_id: 'a'.repeat(180), payee: 'Northwind Seller', agent_name: 'Ops' });
  const wrapperRef = financeRowRef(wrapperRow);
  const wrapperDesc = quickbooksDescription(quickbooksCsv([wrapperRow], 'https://api.chit402.com', { agent_id: 7 }));
  assert.equal(wrapperDesc.length <= 255, true);
  assert.equal(wrapperDesc.includes(url), false);
  assert.equal(wrapperDesc.includes(`(Chit receipt ${wrapperRef})`), true);
  assert.equal(wrapperDesc.startsWith('Paid '), true);

  const keptRow = paid({ short_id: 'a'.repeat(220), payee: 'Northwind Seller', agent_name: 'Ops' });
  const keptRef = financeRowRef(keptRow);
  const keptDesc = quickbooksDescription(quickbooksCsv([keptRow], 'https://api.chit402.com', { agent_id: 7 }));
  assert.equal(keptDesc.length <= 255, true);
  assert.equal(keptDesc.startsWith('Paid '), true);
  assert.equal(keptDesc.startsWith('Paid Northw'), true);
  assert.equal(keptDesc.startsWith('Paid Ops'), false);
  assert.equal(keptDesc.includes(' cost center '), false);
  assert.equal(keptDesc.includes(keptRef), true);
  assert.equal(keptDesc.includes('(Chit receipt '), false);

  const ref = financeRowRef(paid());
  const tail = ` ${url} (Chit receipt ${ref})`;
  const room = 255 - 'Paid '.length - tail.length;
  const clippedSeller = `${'P'.repeat(room - 1)}…`;
  const noCenter = quickbooksDescription(quickbooksCsv(
    [paid({ payee: 'P'.repeat(room + 8), agent_name: '', agent_id: '' })],
    'https://api.chit402.com',
    {},
  ));
  assert.equal(noCenter.length, 255);
  assert.equal(noCenter, `Paid ${clippedSeller}${tail}`);
});

test('weekly report shows a missing log hash in plain words and leaves the CSV ref unchanged', () => {
  const row = paid({ row_hash: '' });
  const html = weeklyReportHtml({ entries: [row] });
  assert.match(html, /<small class="short-code">chit:aaaaaaaa<\/small>/);
  assert.match(html, /no log hash/);
  assert.equal(html.includes('chit:aaaaaaaa:none'), false);
  const files = packFiles({ agent_id: 7, entries: [row] });
  assert.equal(files['quickbooks.csv'].includes('chit:aaaaaaaa:none'), true);
  assert.equal(files['xero.csv'].includes('chit:aaaaaaaa:none'), true);
});
