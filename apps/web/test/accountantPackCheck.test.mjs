/**
 * Accountant Pack upload checker. File parsing stays local. Receipt reads are mocked unless noted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPLETENESS_NOTE,
  SAMPLE_PACK_NOTE,
  SAMPLE_ROWS_NOTE,
  SAMPLE_CLAIM_NOTE,
  EXCLUDED_ROW_NOTE,
  STATUS_CHECKED,
  STATUS_MISMATCH,
  STATUS_NO_RECEIPT,
  STATUS_SAMPLE,
  STATUS_VERIFIED_AMOUNT,
  STATUS_UNREADABLE,
  STATUS_UNREACHABLE,
  STATUS_UNVERIFIED,
  checkPackFiles,
  classifyRow,
  copyPackFileList,
  decimalToAtomic,
  formatPackAmount,
  checkedTotals,
  packCheckView,
  parseCsv,
  parseManifest,
  packRefReadable,
  parsePackRef,
  parseQuickbooksCsv,
  receiptAmountAtomic,
  parseWeeklySpendCsv,
  parseXeroCsv,
  readPackFiles,
  reconcilePack,
  refFromQuickbooksDescription,
} from '../src/lib/accountantPackCheck.mjs';
import {
  buildAccountantPack,
  buildZipStore,
  readZipEntries,
} from '../src/lib/accountantPack.mjs';
import { sampleAccountantBook, sampleReceiptUrl, sampleTreasuryEntries, filterEntriesByPeriod, SHIPPED_SAMPLE_ROWS, SHIPPED_SAMPLE_LIVE_ROW } from '../src/lib/sampleTreasury.mjs';
import { readFileSync } from 'node:fs';

const LIVE_ID = 'chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';
const PUBLIC_RECEIPT = JSON.parse(readFileSync(new URL('./fixtures/public-receipt.json', import.meta.url), 'utf8'));
const HASH = PUBLIC_RECEIPT.inclusion.leaf_hash;
const PAY_TO = PUBLIC_RECEIPT.pay_to;
const ISSUER_KID = 'IvFpmC-vPhkY_v0vidsrWVT9uzlE5XWKZgAEOeJTq1Q';

function liveRow(extra = {}) {
  return {
    task_id: LIVE_ID,
    collected_at: '2026-12-17T12:00:00.000Z',
    evidence: 'collected',
    collected: true,
    agent_id: 7,
    agent_name: 'Ops',
    route: { hub: 'chit402', model: 'receipt' },
    payment: { rail: 'base', amount: '2000', ref: 'base:1' },
    payee: 'Chit402',
    row_hash: HASH,
    ...extra,
  };
}

function packFiles(book) {
  const zip = buildAccountantPack(book, { apiHost: 'https://api.chit402.com' });
  return Object.fromEntries(readZipEntries(zip).map((entry) => [entry.name, entry.text]));
}

function sampleFiles() {
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const book = sampleAccountantBook(sampleTreasuryEntries(now), now);
  const zip = buildAccountantPack(book, {
    apiHost: 'https://api.chit402.com',
    receiptUrlFor: (id) => sampleReceiptUrl(id, 'https://api.chit402.com'),
  });
  return { zip, files: Object.fromEntries(readZipEntries(zip).map((entry) => [entry.name, entry.text])) };
}

function receiptFetch(receipt, { status = 200 } = {}) {
  return async (url) => {
    const href = String(url);
    if (href.includes('format=json')) {
      return {
        ok: status === 200,
        status,
        url: href,
        json: async () => receipt,
      };
    }
    return {
      ok: status === 200,
      status,
      url: `https://api.chit402.com/receipt/${LIVE_ID}`,
      json: async () => receipt,
    };
  };
}

test('pack ref parsing accepts a leaf hash or none and rejects other text', () => {
  assert.deepEqual(parsePackRef('chit:3155b7d8:0123456789abcdef'), {
    ref: 'chit:3155b7d8:0123456789abcdef',
    shortId: '3155b7d8',
    leaf: '0123456789abcdef',
    missingHash: false,
  });
  assert.equal(parsePackRef('chit:3155b7d8:none')?.missingHash, true);
  assert.equal(parsePackRef('chit:3155b7d8:0123456789abcde'), null);
  assert.equal(parsePackRef('chit:3155b7d8:0123456789ABCDEF')?.leaf, '0123456789abcdef');
  assert.equal(packRefReadable('chit:3155b7d8:0123456789abcde'), false);
  assert.equal(packRefReadable('chit:3155b7d8:0123456789abcdef0'), false);
  assert.equal(parsePackRef('not-a-ref'), null);
  assert.equal(refFromQuickbooksDescription('Paid Chit402 (Chit receipt chit:3155b7d8:none)')?.ref, 'chit:3155b7d8:none');
  assert.equal(refFromQuickbooksDescription('Paid Chit402 chit:3155b7d8:0123456789abcdef')?.leaf, '0123456789abcdef');
});

test('CSV parsing keeps quoted commas, strips a BOM, and accepts CRLF', () => {
  const csv = '\uFEFFDate,Description,Amount\r\n2026/12/17,"Paid Northwind, Inc. (Chit receipt chit:3155b7d8:none)",-0.002\r\n';
  const parsed = parseCsv(csv);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rows[0][0], 'Date');
  assert.equal(parsed.rows[1][0], '2026/12/17');
  assert.equal(parsed.rows[1][2], '-0.002');
  assert.equal(parsed.rows[1][1], 'Paid Northwind, Inc. (Chit receipt chit:3155b7d8:none)');
  const qb = parseQuickbooksCsv(csv);
  assert.equal(qb.ok, true);
  assert.equal(qb.rows[0].time, '2026/12/17');
  assert.equal(qb.rows[0].ref, 'chit:3155b7d8:none');
  assert.equal(qb.rows[0].amountAtomic, '2000');
  assert.equal(qb.rows[0].refund, false);
  assert.equal(parseXeroCsv("*Date,*Amount,Payee,Description,Reference\n2026/12/17,-0.002,Chit402,Paid Chit402,'chit:3155b7d8:none\n").rows[0].ref, 'chit:3155b7d8:none');
  assert.equal(refFromQuickbooksDescription('chit:3155b7d8:none paid later'), null);
  assert.equal(refFromQuickbooksDescription('Paid (Chit receipt chit:3155b7d8:none) extra'), null);
});

test('the four pack files and a zip parse into the same finance refs', async () => {
  const files = packFiles({ entries: [liveRow()] });
  assert.equal(parseWeeklySpendCsv(files['weekly-spend.csv']).rows[0].amountAtomic, '2000');
  assert.equal(parseQuickbooksCsv(files['quickbooks.csv']).rows[0].ref, `chit:3155b7d8:${HASH.slice(0, 16)}`);
  assert.equal(parseXeroCsv(files['xero.csv']).rows[0].ref, `chit:3155b7d8:${HASH.slice(0, 16)}`);
  assert.equal(parseManifest(files['manifest.json']).manifest.row_count, 1);
  const zip = buildZipStore([
    { name: 'weekly-spend.csv', data: files['weekly-spend.csv'] },
    { name: 'quickbooks.csv', data: files['quickbooks.csv'] },
    { name: 'xero.csv', data: files['xero.csv'] },
    { name: 'manifest.json', data: files['manifest.json'] },
    { name: 'book-audit.json', data: files['book-audit.json'] },
  ]);
  const loaded = readPackFiles([{ name: 'accountant-pack.zip', bytes: zip }]);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.files['xero.csv'], files['xero.csv']);
  assert.equal(loaded.files['manifest.json'], files['manifest.json']);
  assert.equal(parseManifest(loaded.files['manifest.json']).manifest.row_count, 1);
});

test('malformed CSV, a wrong file, and a broken zip stay calm parse errors', async () => {
  assert.equal(parseCsv('Date,Description,Amount\n"unclosed').ok, false);
  assert.equal(parseQuickbooksCsv('nope,still,nope\n1,2,3\n').ok, false);
  assert.equal(parseQuickbooksCsv('Date,Description,Memo\n2026/12/17,Paid,-0.002\n').ok, false);
  assert.equal(parseXeroCsv('Date,Amount\n1,2\n').ok, false);
  assert.equal(parseXeroCsv('*Date,*Amount,Payee,Description,Memo\n2026/12/17,-0.002,Chit402,Paid,chit:3155b7d8:none\n').ok, false);
  assert.equal(parseWeeklySpendCsv('a,b,c\n1,2,3\n').ok, false);
  assert.equal(parseWeeklySpendCsv('time,trust,payee,call,amount,receipt_url\n2026-12-17T12:00:00.000Z,Checked,Chit402,receipt,2000,\n').ok, false);
  assert.equal(parseManifest('{').ok, false);
  assert.equal(parseManifest('{"schema":"chit402.finance_export.v1"}').ok, false);
  assert.equal(decimalToAtomic('1.1234567'), '');
  const wrong = readPackFiles([{ name: 'notes.txt', text: 'hello', bytes: new TextEncoder().encode('hello') }]);
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /not an Accountant Pack file/);
  const broken = await checkPackFiles([{ name: 'pack.zip', bytes: new Uint8Array([0x50, 0x4b, 0x00, 0x00]) }]);
  assert.equal(broken.ok, false);
  assert.match(broken.error, /zip|Accountant Pack/);
  const emptyZip = await checkPackFiles([{ name: 'empty.zip', bytes: buildZipStore([]) }]);
  assert.equal(emptyZip.ok, false);
  assert.equal(emptyZip.error, 'This zip could not be read.');
  const badCsv = await checkPackFiles([{ name: 'quickbooks.csv', text: 'Date,Description,Amount\n"unclosed' }]);
  assert.equal(badCsv.ok, false);
  assert.match(badCsv.error, /unclosed quote|QuickBooks/);
});

test('manifest reconciliation matches excluded counts and sums and notices a changed sum', () => {
  const { files } = sampleFiles();
  const matched = reconcilePack(files);
  assert.equal(matched.match, true);
  assert.deepEqual(matched.notes, ['Excluded counts and sums match the manifest.']);
  const manifest = JSON.parse(files['manifest.json']);
  manifest.excluded.other_rail.sum = '0';
  const changed = reconcilePack({ ...files, 'manifest.json': JSON.stringify(manifest) });
  assert.equal(changed.match, false);
  assert.equal(changed.notes.some((note) => /do not match/.test(note)), true);
  const bank = reconcilePack({ ...files, 'xero.csv': files['xero.csv'].replace('-0.002', '-0.003') });
  assert.equal(bank.match, false);
  assert.equal(bank.notes.some((note) => /bank rows/.test(note)), true);
  const weekly = reconcilePack({ ...files, 'weekly-spend.csv': files['weekly-spend.csv'].replace(',2000,base,', ',3000,base,') });
  assert.equal(weekly.match, false);
  assert.equal(weekly.notes.some((note) => /weekly-spend/.test(note)), true);
});

test('sample rows and a missing hash show No public receipt, and a bad amount does not match', async () => {
  const { zip, files } = sampleFiles();
  const sample = await checkPackFiles(
    [{ name: 'sample.zip', bytes: zip }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const weeklyCount = parseWeeklySpendCsv(files['weekly-spend.csv']).rows.length;
  const live = sample.rows.find((row) => row.ref === `chit:3155b7d8:${HASH.slice(0, 16)}`);
  const skipped = sample.rows.filter((row) => row !== live);
  assert.equal(SAMPLE_PACK_NOTE, 'This is the sample pack. Sample rows have no public receipts.');
  assert.equal(sample.rows.length, weeklyCount);
  assert.equal(live?.status, STATUS_VERIFIED_AMOUNT);
  assert.equal(live?.amount, '$0.002 USDC');
  assert.equal(skipped.length, weeklyCount - 1);
  assert.equal(skipped.every((row) => row.status === STATUS_SAMPLE), true);
  assert.equal(skipped.every((row) => row.note === ''), true);
  assert.equal(skipped.every((row) => row.note === row.status), false);
  assert.equal(sample.rows.some((row) => row.status === STATUS_NO_RECEIPT), false);
  assert.equal(sample.summary, `1 amount only · ${skipped.length} sample rows not checked`);
  assert.equal(sample.sampleNote, SAMPLE_ROWS_NOTE);
  assert.equal(sample.sampleNote, "Sample rows aren't checked.");
  assert.equal(sample.totals.spend.USDC, '0.002');
  assert.equal(packCheckView(sample).spend, '$0.002 USDC');
  assert.equal(sample.rows.some((row) => String(row.amount).startsWith('-')), false);
  assert.equal(sample.rows.some((row) => row.amount === '$4.20 USDC'), true);
  assert.equal(sample.rows.some((row) => row.amount === '$0.002 USDC'), true);
  assert.equal(sample.rows.some((row) => row.amount === '$12.50 USD'), true);
  assert.equal(sample.coverage, '');
  assert.equal(sample.sampleClaim, '');
  assert.equal(sample.rows.filter((row) => row.status === STATUS_SAMPLE).length, 9);
  assert.equal(sample.completeness, COMPLETENESS_NOTE);
  assert.equal(sample.completeness.includes('\u2014'), false);
  assert.equal(formatPackAmount('4200000', 'USDC'), '$4.20 USDC');
  assert.equal(formatPackAmount('2000', 'USDC'), '$0.002 USDC');
  assert.equal(formatPackAmount('12500000', 'USD'), '$12.50 USD');

  const good = await checkPackFiles(
    [{ name: 'quickbooks.csv', text: packFiles({ entries: [liveRow()] })['quickbooks.csv'] }, { name: 'manifest.json', text: packFiles({ entries: [liveRow()] })['manifest.json'] }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(good.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(good.rows[0].note, "Seller name isn't on the receipt, not checked.");
  assert.equal(good.rows[0].amount, '$0.002 USDC');
  assert.equal(good.summary, '1 amount only');

  const bad = await checkPackFiles(
    [{ name: 'xero.csv', text: packFiles({ entries: [liveRow({ payment: { rail: 'base', amount: '9999', ref: 'base:1' } })] })['xero.csv'] }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(bad.rows[0].status, STATUS_MISMATCH);
  assert.equal(bad.rows[0].status, 'Mismatch');
  assert.equal(bad.rows[0].note, 'Amount in file $0.009999 USDC, receipt says $0.002 USDC.');
  assert.equal(bad.rows[0].amount, '$0.009999 USDC');
  assert.equal(bad.summary, '1 mismatch');

  const missing = classifyRow(
    { ref: 'chit:3155b7d8:0123456789abcdef', parsedRef: parsePackRef('chit:3155b7d8:0123456789abcdef'), amountAtomic: '2000' },
    { kind: 'missing', receipt: null },
  );
  assert.equal(missing.status, STATUS_NO_RECEIPT);
  assert.equal(missing.note, 'No public receipt.');

  const noneFiles = packFiles({ entries: [liveRow({ row_hash: '' })] });
  let fetched = 0;
  const none = await checkPackFiles(
    [{ name: 'xero.csv', text: noneFiles['xero.csv'] }],
    {
      fetchImpl: async () => {
        fetched += 1;
        return { ok: true, status: 200, url: `https://api.chit402.com/receipt/${LIVE_ID}`, json: async () => ({ task_id: LIVE_ID, amount_settled: '2000' }) };
      },
    },
  );
  assert.equal(none.rows[0].status, STATUS_NO_RECEIPT);
  assert.equal(none.rows[0].note, 'No public receipt.');
  assert.equal(fetched, 0);
  assert.equal(classifyRow(
    { parsedRef: parsePackRef('chit:3155b7d8:none'), amountAtomic: '2000' },
    { kind: 'ok', receipt: { task_id: LIVE_ID, amount_settled: '2000' } },
  ).status, STATUS_NO_RECEIPT);

  const wrongId = await checkPackFiles(
    [{ name: 'xero.csv', text: packFiles({ entries: [liveRow({ task_id: 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })] })['xero.csv'] }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(wrongId.rows[0].status, STATUS_MISMATCH);
  assert.equal(wrongId.rows[0].note, 'Receipt id in file aaaaaaaa, receipt says xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15.');

  const absent = await checkPackFiles(
    [{ name: 'xero.csv', text: packFiles({ entries: [liveRow()] })['xero.csv'] }],
    { fetchImpl: receiptFetch({}, { status: 404 }) },
  );
  assert.equal(absent.rows[0].status, STATUS_NO_RECEIPT);
  assert.equal(absent.rows[0].note, 'No public receipt.');

  const unreachable = await checkPackFiles(
    [{ name: 'xero.csv', text: packFiles({ entries: [liveRow()] })['xero.csv'] }],
    { fetchImpl: async () => { throw new Error('network'); } },
  );
  assert.equal(unreachable.rows[0].status, STATUS_UNREACHABLE);
  assert.equal(unreachable.rows[0].retry, true);
  assert.equal(unreachable.summary, '1 unknown');
});

test('checked totals keep USDC and USD apart and leave refunds out of spend', async () => {
  const view = packCheckView({
    summary: '2 of 2 rows check out',
    completeness: COMPLETENESS_NOTE,
    reconciliation: { notes: ['Excluded counts and sums match the manifest.'] },
    rows: [],
    totals: {
      spend: { USDC: '1.5', USD: '2' },
      refunds: { USDC: '0.25', USD: '0' },
    },
  });
  assert.equal(view.spend, '$1.50 USDC · $2.00 USD');
  assert.equal(view.refunds, 'Refunds $0.25 USDC');
  assert.equal(view.completeness.includes('nothing is missing'), true);
  assert.equal(decimalToAtomic('-1.5'), '1500000');

  const refundPack = packFiles({
    entries: [
      liveRow(),
      liveRow({
        task_id: 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        act: 'refund',
        payment: { rail: 'base', amount: '1000', ref: 'base:2' },
        row_hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      }),
    ],
  });
  const checkedQb = parseQuickbooksCsv(refundPack['quickbooks.csv']);
  assert.equal(checkedQb.rows[0].refund, false);
  assert.equal(checkedQb.rows[1].refund, true);
  const checked = await checkPackFiles(
    [{ name: 'quickbooks.csv', text: refundPack['quickbooks.csv'] }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(checked.totals.spend.USDC, '0.002');
  assert.equal(checked.totals.refunds.USDC, '0');
  assert.equal(checked.totals.spend.USD, '0');
  assert.deepEqual(
    checkedTotals([{ status: STATUS_CHECKED, asset: 'USDC', amountDecimal: '0.001', refund: true }]).refunds,
    { USDC: '0.001', USD: '0' },
  );
});

test('a USD weekly row stays in the USD total when that row checks out', async () => {
  const result = await checkPackFiles(
    [{
      name: 'weekly-spend.csv',
      text: 'time,trust,payee,call,amount,rail,receipt_url\n2026-12-17T12:00:00.000Z,Checked,Card shop,seat,2500000,stripe,https://api.chit402.com/receipt/chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15\n',
    }],
    { fetchImpl: receiptFetch({ task_id: LIVE_ID, amount_settled: '2500000' }) },
  );
  assert.equal(result.rows[0].status, STATUS_NO_RECEIPT);
  assert.equal(result.rows[0].amount, '$2.50 USD');
  assert.equal(result.rows[0].asset, 'USD');
  assert.equal(result.coverage, '1 card row has no onchain receipt.');
  assert.equal(result.totals.spend.USD, '0');
  assert.equal(result.totals.spend.USDC, '0');
  const view = packCheckView({
    summary: '1 check out',
    completeness: COMPLETENESS_NOTE,
    reconciliation: { notes: [] },
    rows: [],
    totals: { spend: { USDC: '1.5', USD: '2.5' }, refunds: { USDC: '0', USD: '0' } },
  });
  assert.equal(view.spend, '$1.50 USDC · $2.50 USD');
  assert.deepEqual(
    checkedTotals([{ status: STATUS_CHECKED, asset: 'USD', amountDecimal: '2.5', refund: false }]).spend,
    { USDC: '0', USD: '2.5' },
  );
});

test('a mixed pack counts each status and lists every weekly row', async () => {
  const files = packFiles({
    entries: [
      liveRow(),
      liveRow({
        task_id: 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        payment: { rail: 'base', amount: '9999', ref: 'base:2' },
        row_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      liveRow({
        task_id: 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        row_hash: '',
        payment: { rail: 'base', amount: '4000', ref: 'base:3' },
      }),
    ],
  });
  const result = await checkPackFiles(
    [
      { name: 'weekly-spend.csv', text: files['weekly-spend.csv'] },
      { name: 'xero.csv', text: files['xero.csv'] },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    {
      fetchImpl: async (url) => {
        const href = String(url);
        const receipt = PUBLIC_RECEIPT;
        if (href.includes('format=json')) {
          return { ok: true, status: 200, url: href, json: async () => receipt };
        }
        return {
          ok: true,
          status: 200,
          url: href.includes('aaaaaaaa')
            ? 'https://api.chit402.com/receipt/chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
            : `https://api.chit402.com/receipt/${LIVE_ID}`,
          json: async () => receipt,
        };
      },
    },
  );
  assert.equal(result.rows.length, parseWeeklySpendCsv(files['weekly-spend.csv']).rows.length);
  assert.equal(result.rows.filter((row) => row.status === 'Receipt verified, amount matches').length, 1);
  assert.equal(result.rows.filter((row) => row.status === STATUS_MISMATCH).length, 1);
  assert.equal(result.rows.filter((row) => row.status === STATUS_NO_RECEIPT).length, 1);
  assert.equal(result.summary, '1 mismatch · 1 unknown · 1 amount only');
  assert.equal(result.rows[0].status, STATUS_MISMATCH);
  assert.equal(result.rows.at(-1).status, 'Receipt verified, amount matches');
  assert.match(result.rows.find((row) => row.status === STATUS_MISMATCH)?.note || '', /Amount in file \$0\.009999 USDC, receipt says \$0\.002 USDC\./);
});

test('a tampered leaf, a missing attestation, a missing proof, and a bad signature do not check out', async () => {
  const files = [{ name: 'xero.csv', text: packFiles({ entries: [liveRow()] })['xero.csv'] }];
  const tampered = structuredClone(PUBLIC_RECEIPT);
  tampered.inclusion.leaf_hash = 'ff'.repeat(32);
  const missingAttestation = structuredClone(PUBLIC_RECEIPT);
  delete missingAttestation.public_attestation;
  const missingProof = structuredClone(PUBLIC_RECEIPT);
  delete missingProof.inclusion.proof;
  const badJws = structuredClone(PUBLIC_RECEIPT);
  badJws.public_attestation.jws = `${badJws.public_attestation.jws.slice(0, -4)}AAAA`;
  const badProof = structuredClone(PUBLIC_RECEIPT);
  badProof.inclusion.proof[0].hash = '11'.repeat(32);
  const badHead = structuredClone(PUBLIC_RECEIPT);
  badHead.inclusion.signed_head.signature = `${badHead.inclusion.signed_head.signature.slice(0, -4)}AAAA`;
  for (const receipt of [tampered, missingAttestation, missingProof, badJws, badProof, badHead]) {
    const result = await checkPackFiles(files, { fetchImpl: receiptFetch(receipt) });
    assert.equal(result.rows[0].status, STATUS_MISMATCH);
    assert.equal(result.rows[0].status, 'Mismatch');
    assert.equal(result.rows[0].note, "The signature or proof doesn't verify.");
    assert.notEqual(result.rows[0].status, STATUS_CHECKED);
  }
  const unsigned = await checkPackFiles(files, { fetchImpl: receiptFetch({ task_id: LIVE_ID, amount_settled: '2000' }) });
  assert.equal(unsigned.rows[0].status, STATUS_MISMATCH);
  assert.equal(unsigned.rows[0].note, "The signature or proof doesn't verify.");
});

test('refund packs net returned refunds the same way the manifest does', () => {
  const refundOnly = packFiles({
    entries: [liveRow({
      act: 'refund',
      payment: { rail: 'base', amount: '2000', ref: 'base:1' },
    })],
  });
  const refundRecon = reconcilePack(refundOnly);
  assert.equal(refundRecon.match, true);
  assert.deepEqual(refundRecon.notes, ['Excluded counts and sums match the manifest.']);
  const mixed = packFiles({
    entries: [
      liveRow(),
      liveRow({
        task_id: 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        act: 'refund',
        payment: { rail: 'base', amount: '1000', ref: 'base:2' },
        row_hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      }),
    ],
  });
  const mixedRecon = reconcilePack(mixed);
  assert.equal(mixedRecon.match, true);
  assert.equal(parseQuickbooksCsv(mixed['quickbooks.csv']).rows.some((row) => row.refund), true);
  const sameAmount = packFiles({
    entries: [
      liveRow({ payee: 'Northwind' }),
      liveRow({
        task_id: 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        act: 'refund',
        payee: 'Chit402',
        payment: { rail: 'base', amount: '2000', ref: 'base:2' },
        row_hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      }),
    ],
  });
  assert.equal(reconcilePack(sameAmount).match, true);
});

test('seller pairing ignores case and extra spaces, and a lone weekly file fetches', async () => {
  const files = packFiles({ entries: [liveRow()] });
  const weekly = `${files['weekly-spend.csv'].trim()}\n2026-12-18T12:00:00.000Z,Checked,Other shop,receipt,2000,base,https://www.chit402.com/r/chit-aaaaaaaa\n`.replace(',Chit402,', ',  chit402  ,');
  const xeroLines = files['xero.csv'].trim().split('\n');
  const xero = `${xeroLines[0]}\n${xeroLines[1]}\n2026/12/18,-0.002,Other shop,Paid Other shop,chit:aaaaaaaa:bbbbbbbbbbbbbbbb\n`;
  const paired = await checkPackFiles(
    [
      { name: 'weekly-spend.csv', text: weekly },
      { name: 'xero.csv', text: xero },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(paired.rows.find((row) => row.ref.startsWith('chit:3155b7d8:'))?.payee.replace(/\s+/g, ' ').trim().toLowerCase(), 'chit402');
  assert.match(paired.rows.find((row) => /chit402/i.test(row.payee))?.ref || '', /^chit:3155b7d8:/);

  let fetched = 0;
  const lone = await checkPackFiles(
    [{ name: 'weekly-spend.csv', text: files['weekly-spend.csv'] }],
    {
      fetchImpl: async (url, init) => {
        fetched += 1;
        return receiptFetch(PUBLIC_RECEIPT)(url, init);
      },
    },
  );
  assert.equal(fetched > 0, true);
  assert.equal(lone.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(lone.rows[0].amount, '$0.002 USDC');
  assert.match(lone.rows[0].note, /only the receipt id was matched/);
});

test('a tampered pack ref leaf does not verify the row, and a wrong kid is a mismatch', async () => {
  const files = packFiles({ entries: [liveRow()] });
  const honest = files['xero.csv'];
  const leaf = HASH.slice(0, 16);
  const flipped = `${leaf.slice(0, 15)}${leaf.endsWith('0') ? '1' : '0'}`;
  for (const badLeaf of ['ffffffffffffffff', flipped]) {
    const tampered = honest.replace(leaf, badLeaf);
    assert.notEqual(tampered, honest);
    const result = await checkPackFiles(
      [{ name: 'xero.csv', text: tampered }],
      { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
    );
    assert.equal(result.rows[0].status, 'Mismatch');
    assert.notEqual(result.rows[0].status, STATUS_CHECKED);
    assert.notEqual(result.rows[0].status, 'Receipt verified, amount matches');
  }
  const wrongKid = structuredClone(PUBLIC_RECEIPT);
  const [header, payload, signature] = wrongKid.public_attestation.jws.split('.');
  const parsed = JSON.parse(Buffer.from(header, 'base64url').toString());
  assert.equal(parsed.kid, ISSUER_KID);
  parsed.kid = 'wrong-kid-not-the-issuer';
  wrongKid.public_attestation.jws = `${Buffer.from(JSON.stringify(parsed)).toString('base64url')}.${payload}.${signature}`;
  const kidResult = await checkPackFiles(
    [{ name: 'xero.csv', text: honest }],
    { fetchImpl: receiptFetch(wrongKid) },
  );
  assert.equal(kidResult.rows[0].status, 'Mismatch');
  assert.equal(kidResult.rows[0].note, "The signature or proof doesn't verify.");
});

test('seller checks use the wallet when both sides have one, and say when the name was not checked', async () => {
  const named = packFiles({ entries: [liveRow({ payee: 'CANARYSELLER-ALPHA' })] });
  const unchecked = await checkPackFiles(
    [{ name: 'xero.csv', text: named['xero.csv'] }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(unchecked.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(unchecked.rows[0].note, "Seller name isn't on the receipt, not checked.");
  assert.notEqual(unchecked.rows[0].status, 'Verified');

  const matchedWallet = packFiles({ entries: [liveRow({ payee: PAY_TO })] });
  const walletOk = await checkPackFiles(
    [
      { name: 'weekly-spend.csv', text: matchedWallet['weekly-spend.csv'] },
      { name: 'xero.csv', text: matchedWallet['xero.csv'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(walletOk.rows[0].status, 'Verified');
  assert.equal(walletOk.rows[0].note, '');

  const otherWallet = packFiles({ entries: [liveRow({ payee: '0x0000000000000000000000000000000000000001' })] });
  const walletMiss = await checkPackFiles(
    [
      { name: 'weekly-spend.csv', text: otherWallet['weekly-spend.csv'] },
      { name: 'xero.csv', text: otherWallet['xero.csv'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(walletMiss.rows[0].status, 'Mismatch');
  assert.match(walletMiss.rows[0].note, /Seller in file/);

  const thrown = await checkPackFiles(
    [{ name: 'xero.csv', text: packFiles({ entries: [liveRow()] })['xero.csv'] }],
    {
      fetchImpl: receiptFetch(PUBLIC_RECEIPT),
      verifyImpl: async () => { throw new Error('verify failed'); },
    },
  );
  assert.equal(thrown.rows[0].status, 'Mismatch');
  assert.equal(thrown.rows[0].note, "The signature or proof doesn't verify.");
});

test('a hung receipt fetch times out as Could not reach, and a non-receipt body is unreadable', async () => {
  const files = [{ name: 'xero.csv', text: packFiles({ entries: [liveRow()] })['xero.csv'] }];
  const hung = await checkPackFiles(files, {
    timeoutMs: 40,
    fetchImpl: () => new Promise((resolve) => {
      setTimeout(() => resolve({
        ok: true,
        status: 200,
        url: `https://api.chit402.com/receipt/${LIVE_ID}?format=json`,
        json: async () => PUBLIC_RECEIPT,
      }), 250);
    }),
  });
  assert.equal(hung.rows[0].status, STATUS_UNREACHABLE);
  assert.equal(hung.rows[0].retry, true);
  for (const body of [[], {}, null]) {
    const result = await checkPackFiles(files, { fetchImpl: receiptFetch(body) });
    assert.equal(result.rows[0].status, STATUS_UNREADABLE);
    assert.equal(result.rows[0].status, 'Unknown');
    assert.equal(result.rows[0].note.includes('no receipt body'), false);
  }
  const failed = packCheckView({
    ok: false,
    error: 'This pack could not be read.',
    summary: '',
    rows: [],
    reconciliation: { notes: [] },
    completeness: '',
    totals: { spend: { USDC: '0', USD: '0' }, refunds: { USDC: '0', USD: '0' } },
  });
  assert.equal(failed.completeness, COMPLETENESS_NOTE);
  assert.equal(failed.excluded, EXCLUDED_ROW_NOTE);
});

test('duplicate refs are flagged and Retry keeps the files chosen with Choose files', async () => {
  const files = packFiles({ entries: [liveRow()] });
  const doubled = `${files['xero.csv'].trim()}\n${files['xero.csv'].trim().split('\n').slice(1).join('\n')}\n`;
  const result = await checkPackFiles(
    [{ name: 'xero.csv', text: doubled }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows.every((row) => row.note.includes('This reference appears more than once.')), true);

  const chosen = [{ name: 'xero.csv' }];
  const live = {
    length: 1,
    0: chosen[0],
    *[Symbol.iterator]() { yield chosen[0]; },
  };
  const kept = copyPackFileList(live);
  live.length = 0;
  live[0] = undefined;
  assert.equal(kept.length, 1);
  assert.equal(kept[0].name, 'xero.csv');
  let reads = 0;
  const again = await checkPackFiles(
    [{ name: 'xero.csv', text: files['xero.csv'] }],
    {
      fetchImpl: async (url, init) => {
        reads += 1;
        return receiptFetch(PUBLIC_RECEIPT)(url, init);
      },
    },
  );
  assert.equal(again.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(reads > 0, true);
});

function splitFetch({ landingStatus = 200, jsonStatus = 200, receipt = PUBLIC_RECEIPT, urls = [] } = {}) {
  return async (url) => {
    const href = String(url);
    urls.push(href);
    if (href.includes('format=json')) {
      return {
        ok: jsonStatus === 200,
        status: jsonStatus,
        url: href,
        json: async () => receipt,
      };
    }
    return {
      ok: landingStatus === 200,
      status: landingStatus,
      url: href,
      json: async () => receipt,
    };
  };
}

test('receipt id compare ignores case, and settled amount is preferred over gross', async () => {
  const files = packFiles({ entries: [liveRow()] });
  const mixedCase = files['xero.csv'].replace('chit:3155b7d8:', 'chit:3155B7D8:');
  assert.notEqual(mixedCase, files['xero.csv']);
  const cased = await checkPackFiles(
    [{ name: 'xero.csv', text: mixedCase }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(cased.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(cased.rows[0].note, "Seller name isn't on the receipt, not checked.");

  assert.equal(receiptAmountAtomic({ amount_settled: '2000', amount_gross: '9999' }), '2000');
  const splitAmount = structuredClone(PUBLIC_RECEIPT);
  splitAmount.amount_gross = '9999';
  const preferred = await checkPackFiles(
    [{ name: 'xero.csv', text: files['xero.csv'] }],
    {
      fetchImpl: receiptFetch(splitAmount),
      verifyImpl: async () => ({ ok: true, verdict: 'VERIFIED_PUBLIC' }),
    },
  );
  assert.equal(preferred.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(preferred.rows[0].note.includes('Amount in file'), false);
});

test('JSON 404 is no public receipt, and JSON or landing 5xx is Could not reach with Retry', async () => {
  const files = [{ name: 'xero.csv', text: packFiles({ entries: [liveRow()] })['xero.csv'] }];
  const jsonMissing = await checkPackFiles(files, { fetchImpl: splitFetch({ jsonStatus: 404 }) });
  assert.equal(jsonMissing.rows[0].status, STATUS_NO_RECEIPT);
  assert.equal(jsonMissing.rows[0].note, 'No public receipt.');
  assert.equal(jsonMissing.rows[0].retry, false);

  const jsonDown = await checkPackFiles(files, { fetchImpl: splitFetch({ jsonStatus: 503 }) });
  assert.equal(jsonDown.rows[0].status, STATUS_UNREACHABLE);
  assert.equal(jsonDown.rows[0].note, "Couldn't reach the receipt.");
  assert.equal(jsonDown.rows[0].retry, true);

  const landingDown = await checkPackFiles(files, { fetchImpl: splitFetch({ landingStatus: 502 }) });
  assert.equal(landingDown.rows[0].status, STATUS_UNREACHABLE);
  assert.equal(landingDown.rows[0].note, "Couldn't reach the receipt.");
  assert.equal(landingDown.rows[0].retry, true);
});

test('sample rows never fetch, the full receipt id is used, and the chit- prefix is kept', async () => {
  const { zip, files } = sampleFiles();
  const sampleUrls = [];
  const sample = await checkPackFiles(
    [{ name: 'sample.zip', bytes: zip }],
    { fetchImpl: splitFetch({ urls: sampleUrls }) },
  );
  assert.equal(sample.sample, true);
  assert.equal(sampleUrls.length > 0, true);
  assert.equal(sampleUrls.every((url) => url.includes('/receipt/chit-3155b7d8')), true);
  assert.equal(sample.rows.filter((row) => row.status === STATUS_SAMPLE).length, sample.rows.length - 1);
  assert.equal(files['xero.csv'].includes(`chit:3155b7d8:${HASH.slice(0, 16)}`), true);
  assert.equal(files['quickbooks.csv'].includes(`chit:3155b7d8:${HASH.slice(0, 16)}`), true);

  const hashed = packFiles({ entries: [liveRow()] });
  const manifest = JSON.parse(hashed['manifest.json']);
  manifest.sample = true;
  let hashedSampleFetches = 0;
  const hashedSample = await checkPackFiles(
    [
      { name: 'xero.csv', text: hashed['xero.csv'] },
      { name: 'manifest.json', text: JSON.stringify(manifest) },
    ],
    {
      fetchImpl: async (url, init) => {
        hashedSampleFetches += 1;
        return receiptFetch(PUBLIC_RECEIPT)(url, init);
      },
    },
  );
  assert.equal(hashedSample.sample, true);
  assert.equal(hashedSampleFetches > 0, true);
  assert.equal(hashedSample.rows[0].status, STATUS_VERIFIED_AMOUNT);

  const bare = packFiles({ entries: [liveRow({ row_hash: '' })] });
  const bareManifest = JSON.parse(bare['manifest.json']);
  bareManifest.sample = true;
  let bareFetches = 0;
  const bareSample = await checkPackFiles(
    [
      { name: 'xero.csv', text: bare['xero.csv'] },
      { name: 'manifest.json', text: JSON.stringify(bareManifest) },
    ],
    {
      fetchImpl: async () => {
        bareFetches += 1;
        return { ok: true, status: 200, url: `https://api.chit402.com/receipt/${LIVE_ID}`, json: async () => PUBLIC_RECEIPT };
      },
    },
  );
  assert.equal(bareFetches, 0);
  assert.equal(bareSample.rows[0].status, STATUS_NO_RECEIPT);
  assert.equal(bareSample.rows[0].status, 'Unknown');
  assert.equal(bareSample.rows[0].note, 'No public receipt.');
  assert.equal(bareSample.summary, '1 unknown');
  assert.equal(bareSample.sampleClaim, SAMPLE_CLAIM_NOTE);
  assert.equal(bareSample.sampleClaim, "This file says it's a sample pack.");
  assert.equal(bareSample.totals.spend.USDC, '0');

  const weeklyUrls = [];
  const lone = await checkPackFiles(
    [{
      name: 'weekly-spend.csv',
      text: `time,trust,payee,call,amount,rail,receipt_url\n2026-12-17T12:00:00.000Z,Checked,Chit402,receipt,2000,base,https://api.chit402.com/receipt/${LIVE_ID}\n`,
    }],
    { fetchImpl: splitFetch({ urls: weeklyUrls }) },
  );
  assert.equal(lone.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(weeklyUrls[0].includes(`/receipt/${LIVE_ID}`), true);
  assert.equal(weeklyUrls[0].includes('/receipt/chit-'), true);

  const xeroUrls = [];
  const xero = await checkPackFiles(
    [{ name: 'xero.csv', text: hashed['xero.csv'] }],
    { fetchImpl: splitFetch({ urls: xeroUrls }) },
  );
  assert.equal(xero.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(xeroUrls[0].includes('/receipt/chit-3155b7d8'), true);
  assert.equal(files['xero.csv'].includes('chit:'), true);
});

test('reconciliation uses bank and weekly row counts, missing bank refs, and missing bucket sums', () => {
  const { files } = sampleFiles();
  const extraBank = reconcilePack({
    ...files,
    'xero.csv': `${files['xero.csv'].trim()}\n2026/12/28,0,Chit402,Paid extra,chit:zzzzzzzz:aaaaaaaaaaaaaaaa\n`,
  });
  assert.equal(extraBank.match, false);
  assert.equal(extraBank.notes.some((note) => /bank rows/.test(note)), true);

  const missingRef = reconcilePack({
    ...files,
    'xero.csv': files['xero.csv'].replace(`chit:3155b7d8:${HASH.slice(0, 16)}`, 'chit:3155b7d8:ffffffffffffffff'),
  });
  assert.equal(missingRef.match, false);
  assert.equal(missingRef.notes.some((note) => /bank row reference is missing/.test(note)), true);

  const extraWeekly = reconcilePack({
    ...files,
    'weekly-spend.csv': `${files['weekly-spend.csv'].trim()}\n2026-12-28T12:00:00.000Z,Checked,Chit402,receipt,0,base,\n`,
  });
  assert.equal(extraWeekly.match, false);
  assert.equal(extraWeekly.notes.some((note) => /weekly-spend/.test(note)), true);

  const manifest = JSON.parse(files['manifest.json']);
  delete manifest.excluded.other_rail.sum;
  const missingSum = reconcilePack({ ...files, 'manifest.json': JSON.stringify(manifest) });
  assert.equal(missingSum.match, false);
  assert.equal(missingSum.notes.some((note) => /bucket sum is missing/.test(note)), true);

  const zeroManifest = JSON.parse(files['manifest.json']);
  assert.equal(zeroManifest.excluded.refund_owed.sum, '0');
  delete zeroManifest.excluded.refund_owed.sum;
  const missingZero = reconcilePack({ ...files, 'manifest.json': JSON.stringify(zeroManifest) });
  assert.deepEqual(missingZero.notes, ['A manifest bucket sum is missing.']);
  assert.equal(missingZero.notes.some((note) => /do not match/.test(note)), false);
});

test('the summary counts amount-only rows apart from verified rows, and uppercase ref leaves verify', async () => {
  const named = packFiles({ entries: [liveRow({ payee: 'CANARYSELLER-ALPHA' })] });
  const wallet = packFiles({ entries: [liveRow({ payee: PAY_TO })] });
  const mixed = await checkPackFiles(
    [{
      name: 'weekly-spend.csv',
      text: [
        'time,trust,payee,call,amount,rail,receipt_url',
        `2026-12-17T12:00:00.000Z,Checked,${PAY_TO},receipt,2000,base,https://api.chit402.com/receipt/${LIVE_ID}`,
        `2026-12-17T12:01:00.000Z,Checked,CANARYSELLER-ALPHA,receipt,2000,base,https://api.chit402.com/receipt/${LIVE_ID}`,
      ].join('\n'),
    }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(mixed.rows.filter((row) => row.status === 'Verified').length, 1);
  assert.equal(mixed.rows.filter((row) => row.status === 'Receipt verified, amount matches').length, 1);
  assert.equal(mixed.summary, '1 verified · 1 amount only');

  const upperLeaf = HASH.slice(0, 16).toUpperCase();
  const upper = named['xero.csv'].replace(HASH.slice(0, 16), upperLeaf);
  assert.notEqual(upper, named['xero.csv']);
  const upperResult = await checkPackFiles(
    [{ name: 'xero.csv', text: upper }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(upperResult.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(upperResult.summary, '1 amount only');

  const noPayTo = structuredClone(PUBLIC_RECEIPT);
  delete noPayTo.pay_to;
  const walletUnchecked = await checkPackFiles(
    [
      { name: 'weekly-spend.csv', text: wallet['weekly-spend.csv'] },
      { name: 'xero.csv', text: wallet['xero.csv'] },
    ],
    { fetchImpl: receiptFetch(noPayTo) },
  );
  assert.equal(walletUnchecked.rows[0].status, 'Receipt verified, amount matches');
  assert.equal(walletUnchecked.rows[0].note, "Seller wallet isn't on the receipt, not checked.");

  for (const leaf of [HASH.slice(0, 15), `${HASH.slice(0, 16)}a`]) {
    const bad = named['xero.csv'].replace(HASH.slice(0, 16), leaf);
    const unreadable = await checkPackFiles(
      [{ name: 'xero.csv', text: bad }],
      { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
    );
    assert.equal(unreadable.rows[0].status, 'Unknown');
    assert.equal(unreadable.rows[0].note, 'Reference not readable.');
  }
});

test('joined row notes end with a period and do not run together', async () => {
  const mixed = await checkPackFiles(
    [{
      name: 'weekly-spend.csv',
      text: [
        'time,trust,payee,call,amount,rail,receipt_url',
        `2026-12-17T12:00:00.000Z,Checked,${PAY_TO},receipt,2000,base,https://api.chit402.com/receipt/${LIVE_ID}`,
        `2026-12-17T12:01:00.000Z,Checked,CANARYSELLER-ALPHA,receipt,2000,base,https://api.chit402.com/receipt/${LIVE_ID}`,
      ].join('\n'),
    }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const amountOnly = mixed.rows.find((row) => row.status === 'Receipt verified, amount matches');
  const verified = mixed.rows.find((row) => row.status === 'Verified');
  assert.equal(
    amountOnly?.note,
    "This reference has no leaf, so only the receipt id was matched. Seller name isn't on the receipt, not checked. This reference appears more than once.",
  );
  assert.equal(
    verified?.note,
    'This reference has no leaf, so only the receipt id was matched. This reference appears more than once.',
  );
  for (const row of mixed.rows) {
    assert.equal(/[^.!?]\s+[A-Z]/.test(row.note), false);
    assert.equal(row.note.endsWith('.'), true);
  }
});

test('/check drops Google Fonts, sets no-referrer, and keeps pack copy free of em dashes', () => {
  const prerender = readFileSync(new URL('../scripts/prerender-titles.mjs', import.meta.url), 'utf8');
  assert.match(prerender, /fonts\\.googleapis\\.com/);
  assert.match(prerender, /no-referrer/);
  const page = readFileSync(new URL('../src/pages/ReceiptCheck.tsx', import.meta.url), 'utf8');
  const checker = readFileSync(new URL('../src/lib/accountantPackCheck.mjs', import.meta.url), 'utf8');
  assert.equal(page.includes('\u2014'), false);
  assert.equal(checker.includes('\u2014'), false);
  assert.match(page, /no-referrer/);
  assert.match(page, /fonts\.googleapis\.com/);
  assert.match(page, /pack-check-note-mismatch/);
  assert.match(page, /shortPackRef/);
  assert.match(page, /title=\{full \|\| undefined\}/);
  assert.match(page, /navigator\.clipboard/);
  assert.match(page, /copyPackFileList\(event\.target\.files\)/);
  assert.match(page, /tabIndex=\{-1\}/);
  assert.match(page, /packView\.completeness/);
  assert.equal(page.includes('packView.summary && <p className="pack-check-note">{packView.completeness}'), false);
  const vite = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
  assert.match(vite, /\/pack-receipt/);
  assert.equal(vite.includes("'/receipt':"), false);
  const web = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const rootConfig = JSON.parse(readFileSync(new URL('../../../vercel.json', import.meta.url), 'utf8'));
  for (const [label, vercel] of [['apps/web', web], ['root', rootConfig]]) {
    for (const source of ['/check', '/check/']) {
      const block = vercel.headers.find((item) => item.source === source);
      assert.ok(block, `${label} ${source}`);
      assert.equal(
        block.headers.some((item) => item.key === 'Referrer-Policy' && item.value === 'no-referrer'),
        true,
        `${label} ${source}`,
      );
      assert.equal(
        vercel.rewrites.some((item) => item.source === source && item.destination === '/check/index.html'),
        true,
        `${label} rewrite ${source}`,
      );
    }
  }
});

function sampleManifest(files, sample) {
  const manifest = JSON.parse(files['manifest.json']);
  manifest.sample = sample;
  return JSON.stringify(manifest);
}

test('a sample flag alone does not hide unchecked rows, and only exact shipped sample rows stay unchecked', async () => {
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const week = filterEntriesByPeriod(sampleTreasuryEntries(now), '7d', now);
  const weekBook = sampleAccountantBook(week, now);
  const weekZip = buildAccountantPack(weekBook, {
    apiHost: 'https://api.chit402.com',
    receiptUrlFor: (id) => sampleReceiptUrl(id, 'https://api.chit402.com'),
  });
  const weekCheck = await checkPackFiles(
    [{ name: 'sample.zip', bytes: weekZip }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(weekCheck.rows.length, 8);
  assert.equal(weekCheck.rows.filter((row) => row.status === STATUS_SAMPLE).length, 7);
  assert.equal(weekCheck.summary, '1 amount only · 7 sample rows not checked');
  assert.equal(weekCheck.sampleClaim, '');
  assert.equal(weekCheck.coverage, '');
  assert.equal(packCheckView(weekCheck).spend, '$0.002 USDC');

  const shipped = sampleTreasuryEntries(now).filter((row) => row.task_id !== SHIPPED_SAMPLE_LIVE_ROW.taskId);
  assert.equal(SHIPPED_SAMPLE_ROWS.length, shipped.length);
  for (const item of SHIPPED_SAMPLE_ROWS) {
    const row = shipped.find((entry) => entry.task_id === item.taskId);
    assert.equal(row?.payee, item.seller);
    assert.equal(row?.payment.amount, item.amountAtomic);
  }

  const real = packFiles({
    entries: [
      liveRow(),
      liveRow({
        task_id: 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        payee: 'Other shop',
        payment: { rail: 'base', amount: '5000', ref: 'base:2' },
        row_hash: '',
      }),
    ],
  });
  for (const flag of [true, 1, 'true']) {
    const spoof = await checkPackFiles(
      [
        { name: 'xero.csv', text: real['xero.csv'] },
        { name: 'weekly-spend.csv', text: real['weekly-spend.csv'] },
        { name: 'manifest.json', text: sampleManifest(real, flag) },
      ],
      { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
    );
    const bare = spoof.rows.find((row) => row.payee === 'Other shop');
    assert.equal(spoof.sample, flag === true);
    assert.equal(bare?.status, STATUS_NO_RECEIPT);
    assert.equal(bare?.status, 'Unknown');
    assert.equal(bare?.note, 'No public receipt.');
    assert.equal(spoof.rows.some((row) => row.status === STATUS_SAMPLE), false);
    if (flag === true) assert.equal(spoof.sampleClaim, SAMPLE_CLAIM_NOTE);
    else assert.equal(spoof.sampleClaim, '');
  }

  const noRef = await checkPackFiles(
    [
      {
        name: 'weekly-spend.csv',
        text: 'time,trust,payee,call,amount,rail,receipt_url\n2026-12-17T12:00:00.000Z,Checked,Other shop,seat,5000,base,\n',
      },
      { name: 'manifest.json', text: sampleManifest(real, true) },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(noRef.rows[0].status, 'Unknown');
  assert.equal(noRef.rows[0].status === STATUS_SAMPLE, false);
  assert.equal(noRef.sampleClaim, SAMPLE_CLAIM_NOTE);

  const { files } = sampleFiles();
  const wrongSeller = await checkPackFiles(
    [
      { name: 'xero.csv', text: files['xero.csv'].replace('Research API', 'Other API') },
      { name: 'weekly-spend.csv', text: files['weekly-spend.csv'].replace('Research API', 'Other API') },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const renamed = wrongSeller.rows.find((row) => row.payee === 'Other API');
  assert.equal(renamed?.status, STATUS_NO_RECEIPT);
  assert.equal(renamed?.status === STATUS_SAMPLE, false);
  assert.equal(wrongSeller.sampleClaim, SAMPLE_CLAIM_NOTE);

  const wrongAmount = await checkPackFiles(
    [
      { name: 'xero.csv', text: files['xero.csv'].replace('-4.2,Research API', '-4.3,Research API') },
      { name: 'weekly-spend.csv', text: files['weekly-spend.csv'].replace(',Research API,llama,4200000,', ',Research API,llama,4300000,') },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const resized = wrongAmount.rows.find((row) => row.payee === 'Research API');
  assert.equal(resized?.amount, '$4.30 USDC');
  assert.equal(resized?.status, STATUS_NO_RECEIPT);
  assert.equal(resized?.status === STATUS_SAMPLE, false);

  const failed = await checkPackFiles(
    [
      { name: 'xero.csv', text: real['xero.csv'] },
      { name: 'manifest.json', text: sampleManifest(real, true) },
    ],
    {
      fetchImpl: receiptFetch(PUBLIC_RECEIPT),
      verifyImpl: async () => ({ ok: false, verdict: 'INVALID' }),
    },
  );
  const live = failed.rows.find((row) => row.amount === '$0.002 USDC');
  assert.equal(live?.status, STATUS_MISMATCH);
  assert.equal(live?.note, "The signature or proof doesn't verify.");
  assert.equal(live?.status === STATUS_SAMPLE, false);

  const unread = await checkPackFiles(
    [
      { name: 'xero.csv', text: real['xero.csv'].replace(/chit:3155b7d8:[0-9a-f]{16}/, 'chit:3155b7d8:notaleaf') },
      { name: 'manifest.json', text: sampleManifest(real, true) },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(unread.rows[0].status, 'Unknown');
  assert.equal(unread.rows[0].note, 'Reference not readable.');
  assert.equal(unread.rows[0].status === STATUS_SAMPLE, false);

  const twoCards = await checkPackFiles(
    [{
      name: 'weekly-spend.csv',
      text: [
        'time,trust,payee,call,amount,rail,receipt_url',
        '2026-12-17T12:00:00.000Z,Checked,Card shop,seat,2500000,stripe,',
        '2026-12-17T13:00:00.000Z,Checked,Icon shop,seat,6400000,stripe,',
        '',
      ].join('\n'),
    }],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(twoCards.coverage, '2 card rows have no onchain receipt.');
});

test('sample matching needs the exact id, exact seller, the sample flag, and one use of each shipped row', async () => {
  const { files } = sampleFiles();

  const cased = await checkPackFiles(
    [
      { name: 'xero.csv', text: files['xero.csv'].replaceAll('Research API', 'research api') },
      { name: 'weekly-spend.csv', text: files['weekly-spend.csv'].replaceAll('Research API', 'research api') },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const lowered = cased.rows.find((row) => row.payee === 'research api');
  assert.equal(lowered?.status, STATUS_NO_RECEIPT);
  assert.equal(lowered?.status, 'Unknown');
  assert.equal(lowered?.status === STATUS_SAMPLE, false);
  assert.equal(cased.sampleClaim, SAMPLE_CLAIM_NOTE);

  let leafFetches = 0;
  const leafed = await checkPackFiles(
    [
      { name: 'xero.csv', text: files['xero.csv'].replace('chit:sample-solana-standup-brief:none', 'chit:sample-solana-standup-brief:dbb7229f29b2fafc') },
      { name: 'weekly-spend.csv', text: files['weekly-spend.csv'] },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    {
      fetchImpl: async (url, init) => {
        leafFetches += 1;
        return receiptFetch(PUBLIC_RECEIPT)(url, init);
      },
    },
  );
  const fetchedSample = leafed.rows.find((row) => row.payee === 'Research API');
  assert.equal(leafFetches > 1, true);
  assert.equal(fetchedSample?.status === STATUS_SAMPLE, false);
  assert.equal(fetchedSample?.status, STATUS_MISMATCH);

  const unflaggedManifest = JSON.parse(files['manifest.json']);
  delete unflaggedManifest.sample;
  const unflagged = await checkPackFiles(
    [
      { name: 'xero.csv', text: files['xero.csv'] },
      { name: 'weekly-spend.csv', text: files['weekly-spend.csv'] },
      { name: 'manifest.json', text: JSON.stringify(unflaggedManifest) },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(unflagged.sample, false);
  assert.equal(unflagged.rows.some((row) => row.status === STATUS_SAMPLE), false);
  assert.equal(unflagged.rows.filter((row) => row.status === 'Unknown').length, 9);
  assert.equal(unflagged.sampleClaim, '');

  const noIdBank = await checkPackFiles(
    [
      {
        name: 'weekly-spend.csv',
        text: 'time,trust,payee,call,amount,rail,receipt_url\n2026-12-21T12:00:00.000Z,Checked,Research API,llama,4200000,solana,\n',
      },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(noIdBank.rows.length, 1);
  assert.equal(noIdBank.rows[0].ref, '');
  assert.equal(noIdBank.rows[0].status, 'Unknown');
  assert.equal(noIdBank.rows[0].status === STATUS_SAMPLE, false);
  assert.equal(noIdBank.sampleClaim, SAMPLE_CLAIM_NOTE);

  const extraWeekly = `${files['weekly-spend.csv'].trimEnd()}\n2026-12-21T12:00:00.000Z,Checked,Design shop,card-checkout,12500000,stripe,\n`;
  const extra = await checkPackFiles(
    [
      { name: 'xero.csv', text: files['xero.csv'] },
      { name: 'weekly-spend.csv', text: extraWeekly },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const designRows = extra.rows.filter((row) => row.payee === 'Design shop' && row.amount === '$12.50 USD');
  assert.equal(designRows.length, 2);
  assert.equal(designRows.filter((row) => row.status === STATUS_SAMPLE).length, 1);
  assert.equal(designRows.filter((row) => row.status === 'Unknown').length, 1);
  assert.equal(extra.rows.filter((row) => row.status === STATUS_SAMPLE).length, 9);
  assert.equal(extra.sampleClaim, SAMPLE_CLAIM_NOTE);
  assert.equal(extra.summary.includes('8 sample rows not checked'), false);

  const researchWeekly = files['weekly-spend.csv'].split('\n').find((line) => line.includes(',Research API,'));
  const researchXero = files['xero.csv'].split('\n').find((line) => line.includes('Research API'));
  const duplicated = await checkPackFiles(
    [
      { name: 'xero.csv', text: `${files['xero.csv'].trimEnd()}\n${researchXero}\n` },
      { name: 'weekly-spend.csv', text: `${files['weekly-spend.csv'].trimEnd()}\n${researchWeekly}\n` },
      { name: 'manifest.json', text: files['manifest.json'] },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  const researchRows = duplicated.rows.filter((row) => row.payee === 'Research API');
  assert.equal(researchRows.length, 2);
  assert.equal(researchRows.filter((row) => row.status === STATUS_SAMPLE).length, 1);
  assert.equal(researchRows.filter((row) => row.status === 'Unknown').length, 1);
  assert.equal(duplicated.sampleClaim, SAMPLE_CLAIM_NOTE);

  const liveOnly = packFiles({ entries: [liveRow()] });
  const liveOnlyManifest = JSON.parse(liveOnly['manifest.json']);
  liveOnlyManifest.sample = true;
  const liveOnlyCheck = await checkPackFiles(
    [
      { name: 'xero.csv', text: liveOnly['xero.csv'] },
      { name: 'manifest.json', text: JSON.stringify(liveOnlyManifest) },
    ],
    { fetchImpl: receiptFetch(PUBLIC_RECEIPT) },
  );
  assert.equal(liveOnlyCheck.rows[0].status, STATUS_VERIFIED_AMOUNT);
  assert.equal(liveOnlyCheck.sampleClaim, '');
});
