/**
 * QuickBooks and Xero bank-statement CSVs in the Accountant Pack.
 * Offline: dummy rows only, no network.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNTANT_PACK_FILES,
  atomicToUsdcDecimal,
  buildAccountantPack,
  csvAmountCell,
  csvSafeCell,
  financeCostCenter,
  financeSellerName,
  isFinanceExportRow,
  quickbooksCsv,
  readZipEntries,
  xeroCsv,
} from '../src/lib/accountantPack.mjs';
import { resolveSeller } from '../src/lib/bookSeller.mjs';
import { withoutLiveSample } from '../src/lib/sampleTreasury.mjs';

const EM = '\u2014';
const TASK = 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SHARE = 'https://www.chit402.com/r/chit-aaaaaaaa';

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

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
    ...extra,
  };
}

test('ACCOUNTANT_PACK_FILES lists QuickBooks and Xero beside the original files', () => {
  assert.deepEqual(ACCOUNTANT_PACK_FILES, [
    'weekly-spend.csv',
    'quickbooks.csv',
    'xero.csv',
    'book-audit.json',
    'weekly-report.html',
    'README.txt',
  ]);
});

test('csvAmountCell keeps a negative USDC amount numeric and csvSafeCell still escapes text', () => {
  assert.equal(csvAmountCell('-1.5'), '-1.5');
  assert.equal(csvAmountCell('-0.002'), '-0.002');
  assert.equal(csvAmountCell('1.5'), '1.5');
  assert.equal(csvAmountCell('0'), '0');
  assert.equal(csvSafeCell('-1.5'), '"\'-1.5"');
  assert.equal(csvAmountCell('=1+1'), '"\'=1+1"');
  assert.equal(csvAmountCell('-1.5e2'), csvSafeCell('-1.5e2'));
});

test('atomicToUsdcDecimal uses 6-decimal integer math and never floating point', () => {
  assert.equal(atomicToUsdcDecimal('1'), '0.000001');
  assert.equal(atomicToUsdcDecimal('2000'), '0.002');
  assert.equal(atomicToUsdcDecimal('1500000'), '1.5');
  assert.equal(atomicToUsdcDecimal('1000000'), '1');
  assert.equal(atomicToUsdcDecimal('0'), '0');
  assert.equal(atomicToUsdcDecimal('-1500000'), '-1.5');
  assert.equal(atomicToUsdcDecimal('1500000.5'), '');
  assert.equal(atomicToUsdcDecimal('01'), '');
  assert.equal(atomicToUsdcDecimal('1e6'), '');
  assert.equal(atomicToUsdcDecimal(''), '');
  assert.equal(Number('0.002') === 0.002, true);
  assert.equal(atomicToUsdcDecimal(String(2000)), '0.002');
});

test('isFinanceExportRow keeps checked paid USDC spend and drops the rest', () => {
  assert.equal(isFinanceExportRow(paid()), true);
  assert.equal(isFinanceExportRow(paid({ evidence: 'foreign_ingest' })), true);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'base', amount: '2000', ref: 'base:1' } })), true);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'solana', amount: '2000', ref: 'sol:1' } })), true);
  assert.equal(isFinanceExportRow(paid({ collected: undefined })), true);
  assert.equal(isFinanceExportRow(null), false);
  assert.equal(isFinanceExportRow('row'), false);
  assert.equal(isFinanceExportRow(paid({ evidence: 'openrouter_reported' })), false);
  assert.equal(isFinanceExportRow(paid({ evidence: 'UNVERIFIED' })), false);
  assert.equal(isFinanceExportRow(paid({ evidence: 'ARRIVAL_UNVERIFIED' })), false);
  assert.equal(isFinanceExportRow(paid({ evidence: 'policy_blocked' })), false);
  assert.equal(isFinanceExportRow(paid({ evidence: 'inflow_claimed' })), false);
  assert.equal(isFinanceExportRow(paid({ evidence: 'RECORDED_BY_SETTLE' })), false);
  assert.equal(isFinanceExportRow(paid({ collected: false })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'nano', amount: '2000', ref: 'nano:1' } })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'stripe', amount: '2000', ref: 'stripe:1' } })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'reported', amount: '2000', ref: 'r:1' } })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'usdc', amount: '1.5', ref: 'base:1' } })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'usdc', amount: '01', ref: 'base:1' } })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'usdc', amount: '0', ref: 'base:1' } })), false);
  assert.equal(isFinanceExportRow(paid({ payment: { rail: 'usdc', amount: '', ref: 'base:1' } })), false);
});

test('QuickBooks CSV uses Date Description Amount, negative spend, and a numeric amount cell', () => {
  const csv = quickbooksCsv([
    paid(),
    paid({
      task_id: 'skip-reported',
      evidence: 'openrouter_reported',
      payment: { rail: 'reported', amount: '9000', ref: 'or:1' },
    }),
  ], 'https://api.chit402.com', { agent_id: 7 });
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], 'Date,Description,Amount');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^2026\/12\/17,/);
  assert.equal(lines[1].endsWith(',-1.5'), true);
  assert.equal(lines[1].includes(',"-1.5"'), false);
  assert.equal(lines[1].includes("'-1.5"), false);
  assert.match(lines[1], /Chit402/);
  assert.match(lines[1], /cost center Research specialist/);
  assert.match(lines[1], new RegExp(SHARE.replace(/\//g, '\\/')));
  assert.equal(csv.includes('skip-reported'), false);
  assert.equal(csv.includes(EM), false);
  assert.equal(csv.includes('XFuel'), false);
});

test('Xero CSV uses the bank-statement headers and puts seller, memo, and cost center in their columns', () => {
  const csv = xeroCsv([paid()], 'https://api.chit402.com', { agent_id: 7 });
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], '*Date,*Amount,Payee,Description,Reference');
  assert.equal(lines.length, 2);
  const cells = lines[1].split(',');
  assert.equal(cells[0], '2026/12/17');
  assert.equal(cells[1], '-1.5');
  assert.equal(cells[2], 'Chit402');
  assert.match(lines[1], /cost center Research specialist/);
  assert.match(lines[1], new RegExp(SHARE.replace(/\//g, '\\/')));
  assert.equal(cells[cells.length - 1], 'Research specialist');
  assert.equal(csv.includes(EM), false);
});

test('a linked refund row is a positive inflow and spend stays negative', () => {
  const refund = paid({
    task_id: 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    act: 'refund',
    parent_ref: TASK,
    payment: { rail: 'usdc', amount: '2000', ref: 'base:refund' },
  });
  const qb = quickbooksCsv([paid({ payment: { rail: 'usdc', amount: '2000', ref: 'base:1' } }), refund], 'https://api.chit402.com');
  const xero = xeroCsv([paid({ payment: { rail: 'usdc', amount: '2000', ref: 'base:1' } }), refund], 'https://api.chit402.com');
  assert.match(qb, /,-0\.002\n/);
  assert.match(qb, /,0\.002\n/);
  assert.match(qb, /Refund /);
  assert.match(xero, /,0\.002,/);
  assert.match(xero, /,-0\.002,/);
  const owed = paid({
    evidence: 'refund_owed',
    collected: false,
    act: 'refund',
    payment: { rail: 'usdc', amount: '2000', ref: 'base:owed' },
  });
  assert.equal(isFinanceExportRow(owed), false);
  assert.equal(quickbooksCsv([owed]).includes('0.002'), false);
});

test('live rows resolve seller through withoutLiveSample and sample rows keep sample behavior', () => {
  const live = paid({
    sample: true,
    merchant_name: 'Design shop',
    payee: 'Design shop',
    evidence: 'foreign_ingest',
    route: { hub: 'stripe', model: 'card-checkout' },
  });
  const stripped = withoutLiveSample(live);
  assert.equal(Object.prototype.hasOwnProperty.call(stripped, 'sample'), false);
  assert.equal(financeSellerName(live), resolveSeller(live).display);
  const liveNamed = paid({
    sample: false,
    merchant_name: 'Print shop',
    payee: 'Print shop',
    evidence: 'foreign_ingest',
    route: { hub: 'other', model: 'job' },
  });
  assert.equal(financeSellerName(liveNamed), resolveSeller(withoutLiveSample(liveNamed)).display);
  assert.equal(financeSellerName(liveNamed), 'Print shop');
  const sample = paid({ sample: true, payee: 'Icon shop', merchant_name: 'Icon shop' });
  assert.equal(financeSellerName(sample), resolveSeller(sample).display);
});

test('cost center falls back from agent name to agent id to the book agent id', () => {
  assert.equal(financeCostCenter(paid()), 'Research specialist');
  assert.equal(financeCostCenter(paid({ agent_name: '' })), '7');
  assert.equal(financeCostCenter({ agent_id: null }, { agent_id: 42 }), '42');
  assert.equal(financeCostCenter({}, {}), '');
  const csv = xeroCsv([paid({ agent_name: '', agent_id: 9 })], 'https://api.chit402.com', { agent_id: 7 });
  assert.match(csv, /cost center 9/);
  assert.match(csv, /,9\n/);
});

test('receiptUrlFor overrides the share URL in the memo', () => {
  const csv = quickbooksCsv(
    [paid()],
    'https://api.chit402.com',
    { agent_id: 7 },
    () => 'https://example.test/custom-receipt',
  );
  assert.match(csv, /https:\/\/example\.test\/custom-receipt/);
  assert.equal(csv.includes(SHARE), false);
});

test('formula text in seller or cost center is escaped and the pack README explains the new files', () => {
  const formulaRow = paid({
    evidence: 'foreign_ingest',
    merchant_name: '=1+1',
    payee: '=1+1',
    agent_name: '+cmd',
    route: { hub: 'shop', model: 'job' },
  });
  const csv = xeroCsv([formulaRow]);
  assert.match(csv, /"'=1\+1"/);
  assert.match(csv, /"'\+cmd"/);
  assert.equal(csv.includes(',=1+1,'), false);
  assert.equal(csv.includes(',+cmd'), false);
  const zip = buildAccountantPack({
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
  const files = Object.fromEntries(readZipEntries(zip).map((entry) => [entry.name, entry.text]));
  assert.equal(files['weekly-spend.csv'].includes('reported-1'), true);
  assert.equal(files['quickbooks.csv'].includes('reported-1'), false);
  assert.equal(files['xero.csv'].includes('reported-1'), false);
  assert.match(files['README.txt'], /quickbooks\.csv/);
  assert.match(files['README.txt'], /xero\.csv/);
  assert.match(files['README.txt'], /Amounts are USDC/);
  assert.match(files['README.txt'], /weekly-spend\.csv/);
  assert.match(files['README.txt'], /agent name or agent id is used as the cost center/);
  assert.equal(files['README.txt'].includes(EM), false);
  assert.equal(files['README.txt'].includes('XFuel'), false);
  const packSrc = read('../src/lib/accountantPack.mjs');
  assert.equal(packSrc.includes('resolveSeller'), true);
  assert.equal(packSrc.includes('withoutLiveSample'), true);
  assert.equal(packSrc.includes(EM), false);
});

test('invalid dates stay blank and non-array entries produce only headers', () => {
  const csv = quickbooksCsv([paid({ collected_at: 'not-a-date' })]);
  assert.match(csv, /^Date,Description,Amount\n,/);
  assert.equal(quickbooksCsv(null), 'Date,Description,Amount\n');
  assert.equal(xeroCsv(undefined), '*Date,*Amount,Payee,Description,Reference\n');
});
