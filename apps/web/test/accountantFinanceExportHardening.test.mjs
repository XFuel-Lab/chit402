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
  assert.match(files['README.txt'], /1 rows verified\. 0 left out/);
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
  assert.match(
    files['README.txt'],
    /1 rows verified\. 1 left out \(reported, unverified, blocked, other rail, refund owed\)\. To check every row, upload this file at chit402\.com\/check\./,
  );
  assert.match(files['README.txt'], /The CSV files do not prove that no rows were removed\. A completeness check comes later\./);
  assert.equal(files['README.txt'].includes('chit402-verify --pack'), false);
  assert.equal(files['quickbooks.csv'].includes('chit:aaaaaaaa:none'), true);
  assert.equal(files['xero.csv'].includes('chit:aaaaaaaa:none'), true);
});

test('weekly report shows a green check linked to the receipt with the ref shown small', () => {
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
    ],
  }, { apiHost: 'https://api.chit402.com' });
  assert.match(html, /class="verified-check"/);
  assert.match(html, /color: #0a7a32/);
  assert.match(html, /href="https:\/\/www\.chit402\.com\/r\/chit-aaaaaaaa"/);
  assert.match(html, /title="chit:aaaaaaaa:0123456789abcdef"/);
  assert.match(html, /<small class="short-code">chit:aaaaaaaa:0123456789abcdef<\/small>/);
  assert.equal((html.match(/class="verified-check"/g) || []).length, 2);
  const unverifiedHtml = weeklyReportHtml({
    entries: [{
      task_id: 'uv-1',
      evidence: 'UNVERIFIED',
      collected: false,
      collected_at: '2026-12-17T12:00:00.000Z',
      payment: { rail: 'usdc', amount: null, ref: 'base:uv' },
    }],
  });
  assert.equal((unverifiedHtml.match(/class="verified-check"/g) || []).length, 1);
  const files = packFiles({
    agent_id: 7,
    entries: [paid(), paid({ task_id: TASK_B, row_hash: ROW_HASH_B, payment: { rail: 'usdc', amount: '2000', ref: 'base:2' } })],
  });
  assert.equal(files['quickbooks.csv'].includes('✓'), false);
  assert.equal(files['xero.csv'].includes('✓'), false);
  assert.equal(files['weekly-spend.csv'].includes('✓'), false);
  assert.equal(files['weekly-report.html'].includes('✓') || files['weekly-report.html'].includes('&#10003;'), true);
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
  assert.match(html, /2000 reported/);
  assert.match(html, /undated-1/);
  assert.match(files['README.txt'], /1 rows verified\. 1 left out/);
  assert.match(files['README.txt'], /Rows left out of those two files/);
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
