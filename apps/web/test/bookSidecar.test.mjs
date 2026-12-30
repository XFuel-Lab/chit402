/**
 * /book rendering of sidecar-reported rows. Offline. Reported strings stay text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SIDECAR_CHIP,
  SIDECAR_DRAWER_NOTE,
  SIDECAR_LABEL,
  SIDECAR_OPENROUTER_NOTE,
  SIDECAR_SELLER_NOTE,
  isSidecarReportedRow,
  mergeLiveBookRows,
  reportedSidecarTotalLabel,
  sidecarAlsoReportedViaOpenRouter,
  sidecarCostLabel,
  sidecarHostOf,
  sidecarRowsToTreasuryRows,
  sidecarTokenLabel,
  sidecarUsageUnknown,
  generationIdOfOpenRouterRow,
} from '../src/lib/bookSidecar.mjs';
import {
  refundOwnerLine,
  resolveSeller,
  sellerLineModel,
} from '../src/lib/bookSeller.mjs';
import {
  buildAccountantPack,
  isFinanceExportRow,
  quickbooksCsv,
  readZipEntries,
  xeroCsv,
} from '../src/lib/accountantPack.mjs';
import { sampleTreasuryEntries } from '../src/lib/sampleTreasury.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EM = '\u2014';

function read(rel) {
  return readFileSync(join(root, rel), 'utf8');
}

function sidecarRow(over = {}) {
  return {
    receipt_id: 'sidecar-row-1',
    call_id: 'call-1',
    requested_model: 'example/model',
    response_model_reported: 'example/model',
    terminal: 'done',
    http_status: 200,
    usage_reported: {
      prompt_tokens: 3,
      completion_tokens: 5,
      total_tokens: 8,
      source: 'upstream_reported',
    },
    cost_reported: { amount: '1.25', currency: 'USD' },
    upstream_origin: 'https://api.example.com',
    upstream_gen_id: 'gen-shared',
    started_at: '2026-12-30T03:00:00.000Z',
    finished_at: '2026-12-30T03:00:01.000Z',
    trust_tier: 'reported_unverified',
    label: 'Recorded by your sidecar (reported)',
    evidence: 'sidecar_reported',
    ...over,
  };
}

test('sidecar helpers keep unknown tokens and missing cost distinct from zero', () => {
  assert.equal(sidecarTokenLabel(null), 'Unknown');
  assert.equal(sidecarTokenLabel(undefined), 'Unknown');
  assert.equal(sidecarTokenLabel(0), '0');
  assert.equal(sidecarCostLabel(null), 'Unknown');
  assert.equal(sidecarCostLabel({ amount: '1.25', currency: 'USD' }), '1.25 USD');
  const incomplete = reportedSidecarTotalLabel({
    count: 2,
    tokens_reported: { total_tokens: null, complete: false },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: false,
  });
  assert.match(incomplete, /Reported by your sidecar/);
  assert.match(incomplete, /tokens reported: unknown/);
  assert.equal(incomplete.includes('0 tokens'), false);
});

test('seller line uses the upstream host and omits refunds for sidecar rows', () => {
  const row = sidecarRowsToTreasuryRows([sidecarRow()], 7)[0];
  assert.equal(isSidecarReportedRow(row), true);
  assert.equal(sidecarHostOf(row), 'api.example.com');
  assert.deepEqual(resolveSeller(row), {
    kind: 'domain',
    name: 'api.example.com',
    display: 'api.example.com',
    full: 'api.example.com',
    copyValue: 'api.example.com',
    isAddress: false,
  });
  assert.equal(refundOwnerLine(row), '');
  const model = sellerLineModel(row);
  assert.equal(model.refundLine, '');
  assert.equal(model.sidecarNote, SIDECAR_SELLER_NOTE);
  assert.equal(SIDECAR_SELLER_NOTE, 'Billed by your provider. Reported by your sidecar.');
  const hostless = sidecarRow({ upstream_origin: '' });
  assert.equal(resolveSeller(hostless).kind, 'unknown');
  assert.equal(refundOwnerLine(hostless), '');
  assert.equal(sellerLineModel(hostless).sidecarNote, SIDECAR_SELLER_NOTE);
});

test('OpenRouter duplicate note matches generation id and does not merge rows', () => {
  const sidecar = sidecarRowsToTreasuryRows([sidecarRow()], 7)[0];
  const openrouter = {
    task_id: 'openrouter-1',
    evidence: 'openrouter_reported',
    source: 'openrouter_broadcast',
    payment: { rail: 'reported', ref: 'openrouter:fam:gen-shared', amount: '9000' },
  };
  const other = {
    task_id: 'openrouter-2',
    evidence: 'openrouter_reported',
    source: 'openrouter_broadcast',
    payment: { rail: 'reported', ref: 'openrouter:fam:other-gen', amount: '9000' },
  };
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [sidecar, openrouter]), true);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [sidecar, other]), false);
  const merged = mergeLiveBookRows([openrouter], [sidecarRow()], 7);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].task_id, 'openrouter-1');
  assert.equal(merged[1].task_id, 'sidecar-row-1');
});

test('hostile reported strings stay text in the book UI sources', () => {
  const hostile = '<img src=x onerror=alert(1)>{{7*7}}';
  const row = sidecarRowsToTreasuryRows([sidecarRow({
    requested_model: hostile,
    response_model_reported: hostile,
    terminal: hostile,
  })], 7)[0];
  assert.equal(row.what_bought.includes(hostile), true);
  assert.equal(row.requested_model, hostile);
  const feed = read('src/components/BookSpendFeed.tsx');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  const seller = read('src/components/BookSellerLine.tsx');
  const book = read('src/pages/Book.tsx');
  for (const src of [feed, drawer, seller, book]) {
    assert.equal(src.includes('dangerouslySetInnerHTML'), false);
  }
  assert.equal(feed.includes('SIDECAR_CHIP'), true);
  assert.equal(feed.includes('book-reported-chip'), true);
  assert.equal((feed.match(/book-reported-chip/g) || []).length, 1);
  assert.equal(drawer.includes('SIDECAR_DRAWER_NOTE'), true);
  assert.equal(drawer.includes('SIDECAR_OPENROUTER_NOTE'), true);
  assert.equal(drawer.includes('Requested model'), true);
  assert.equal(drawer.includes('Paid once'), true);
  assert.equal(drawer.includes('{sidecar ?'), true);
  assert.equal(drawer.includes('sidecar ? null : hideReceipt'), true);
  assert.equal(drawer.includes('This hop was blocked by policy'), true);
  assert.equal(seller.includes('model.sidecarNote'), true);
  assert.equal(seller.includes('model.refundLine ?'), true);
  assert.equal(book.includes('mergeLiveBookRows'), true);
  assert.equal(book.includes('reportedSidecarTotalLabel'), true);
  assert.equal(book.includes('paymentRows'), true);
  assert.equal(book.includes('railsInEntries(paymentRows)'), true);
  assert.equal(book.includes('sparklineBuckets(paymentRows'), true);
  assert.equal(book.includes('buildAgentTree(paymentRows'), true);
  assert.equal(SIDECAR_CHIP, 'Reported');
  assert.equal(SIDECAR_DRAWER_NOTE, 'Recorded by your sidecar. Reported, not a checked payment.');
  assert.equal(SIDECAR_OPENROUTER_NOTE, 'also reported via OpenRouter Broadcast');
});

test('sidecar rows stay out of Accountant Pack Checked totals and finance CSVs', () => {
  const paid = {
    task_id: 'chit-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    collected_at: '2026-12-17T12:00:00.000Z',
    evidence: 'collected',
    collected: true,
    payment: { rail: 'usdc', amount: '1500000', ref: 'base:1' },
    payee: 'Chit402',
  };
  const sidecar = sidecarRowsToTreasuryRows([sidecarRow({
    receipt_id: 'sidecar-pack-1',
    cost_reported: { amount: '9.99', currency: 'USD' },
  })], 7)[0];
  sidecar.payment = { rail: 'usdc', amount: '999999', ref: 'sidecar:1' };
  sidecar.collected = true;
  sidecar.evidence = 'sidecar_reported';
  assert.equal(isFinanceExportRow(sidecar), false);
  assert.equal(quickbooksCsv([paid, sidecar]).includes('sidecar-pack-1'), false);
  assert.equal(xeroCsv([paid, sidecar]).includes('sidecar-pack-1'), false);
  assert.equal(quickbooksCsv([paid]).includes('1.5'), true);
  const zip = buildAccountantPack({
    agent_id: 7,
    entries: [paid],
    sidecar_rows: [sidecarRow({ receipt_id: 'sidecar-pack-1' })],
    summary: { spend_atomic: '1500000' },
  }, { apiHost: 'https://api.chit402.com' });
  const files = Object.fromEntries(readZipEntries(zip).map((entry) => [entry.name, entry.text]));
  assert.equal(files['quickbooks.csv'].includes('sidecar-pack-1'), false);
  assert.equal(files['xero.csv'].includes('sidecar-pack-1'), false);
  assert.equal(files['quickbooks.csv'].includes('9.99'), false);
  assert.match(files['weekly-report.html'], /Checked/);
  assert.equal(files['weekly-report.html'].includes('sidecar-pack-1'), false);
});

test('sidecar helpers pin host, detection, totals, and mapping branches', () => {
  assert.equal(isSidecarReportedRow(null), false);
  assert.equal(isSidecarReportedRow('row'), false);
  assert.equal(isSidecarReportedRow({ evidence: 'collected' }), false);
  assert.equal(isSidecarReportedRow({ source: 'sidecar' }), true);
  assert.equal(isSidecarReportedRow({
    trust_tier: 'reported_unverified',
    label: SIDECAR_LABEL,
  }), true);
  assert.equal(isSidecarReportedRow({
    trust_tier: 'reported_unverified',
    label: 'other',
  }), false);

  assert.equal(sidecarHostOf({ upstream_origin: 'https://api.example.com/v1' }), 'api.example.com');
  assert.equal(sidecarHostOf({ route: { hub: 'api.example.com' } }), 'api.example.com');
  assert.equal(sidecarHostOf({ upstream_origin: 'not a host' }), '');
  assert.equal(sidecarHostOf({}), '');
  assert.equal(sidecarHostOf({ upstream_origin: { host: 'api.example.com' } }), '');
  assert.equal(sidecarHostOf({ upstream_origin: 12 }), '0.0.0.12');

  assert.equal(sidecarTokenLabel(12), '12');
  assert.equal(sidecarTokenLabel(1.5), 'Unknown');
  assert.equal(sidecarTokenLabel(-1), 'Unknown');
  assert.equal(sidecarCostLabel({ amount: '', currency: 'USD' }), 'Unknown');
  assert.equal(sidecarCostLabel({ amount: '1.25', currency: '' }), 'Unknown');
  assert.equal(sidecarCostLabel({ amount: 1.25, currency: 'USD' }), 'Unknown');
  assert.equal(sidecarUsageUnknown(null), true);
  assert.equal(sidecarUsageUnknown({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }), false);
  assert.equal(sidecarUsageUnknown({ prompt_tokens: 1, completion_tokens: null, total_tokens: 1 }), true);

  const sidecar = sidecarRowsToTreasuryRows([sidecarRow()], 7)[0];
  assert.equal(sidecarAlsoReportedViaOpenRouter({ evidence: 'collected' }, [sidecar]), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecarRow({ upstream_gen_id: '' }), [sidecar]), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, null), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [{
    evidence: 'openrouter_reported',
    generation_id: 'gen-shared',
  }]), true);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [{
    source: 'openrouter_broadcast',
    reported: { generation_id: 'gen-shared' },
  }]), true);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [{
    kind: 'openrouter_broadcast',
    payment_ref: 'openrouter:fam:gen-shared',
  }]), true);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [sidecar]), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [null]), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [{
    evidence: 'collected',
    generation_id: 'gen-shared',
  }]), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [{
    evidence: 'openrouter_reported',
    generation_id: 12,
  }]), false);
  assert.equal(sidecarAlsoReportedViaOpenRouter(sidecar, [{
    evidence: 'collected',
    payment: { ref: 'openrouter:fam:gen-shared' },
  }]), false);
  assert.equal(generationIdOfOpenRouterRow(null), '');
  assert.equal(generationIdOfOpenRouterRow({ generation_id: 'gen-shared' }), 'gen-shared');
  assert.equal(generationIdOfOpenRouterRow({ generation_id: 12, payment_ref: 'openrouter:fam:other' }), 'other');

  const mapped = sidecarRowsToTreasuryRows([sidecarRow({
    requested_model: 'alpha',
    response_model_reported: 'beta',
    receipt_id: '',
    call_id: 'call-z',
    upstream_origin: '',
  })], 9)[0];
  assert.equal(mapped.what_bought, 'alpha (reported beta)');
  assert.equal(mapped.task_id, 'call-z');
  assert.equal(mapped.route.hub, 'provider');
  assert.equal(mapped.collected, false);
  assert.equal(mapped.payment.amount, null);
  const sameModel = sidecarRowsToTreasuryRows([sidecarRow({
    requested_model: 'alpha',
    response_model_reported: '',
  })], 9)[0];
  assert.equal(sameModel.what_bought, 'alpha');
  const hosted = sidecarRowsToTreasuryRows([sidecarRow()], 9)[0];
  assert.equal(hosted.route.hub, 'api.example.com');
  assert.equal(hosted.route.model, 'example/model');
  const startedOnly = sidecarRowsToTreasuryRows([sidecarRow({
    finished_at: '',
    started_at: '2026-12-30T03:00:00.000Z',
  })], 9)[0];
  assert.equal(startedOnly.collected_at, '2026-12-30T03:00:00.000Z');
  const storedOnly = sidecarRowsToTreasuryRows([sidecarRow({
    finished_at: '',
    started_at: '',
    stored_at: '2026-12-30T03:00:02.000Z',
  })], 9)[0];
  assert.equal(storedOnly.collected_at, '2026-12-30T03:00:02.000Z');
  const untimed = sidecarRowsToTreasuryRows([sidecarRow({
    finished_at: '',
    started_at: '',
    stored_at: '',
  })], 9)[0];
  assert.equal(untimed.collected_at, null);
  const unnamed = sidecarRowsToTreasuryRows([{ evidence: 'sidecar_reported' }], null)[0];
  assert.equal(unnamed.what_bought, 'Reported call');
  assert.equal(unnamed.agent_id, 'live');
  assert.equal(unnamed.route.model, undefined);
  assert.equal(sidecarRowsToTreasuryRows([{ evidence: 'sidecar_reported' }], undefined)[0].agent_id, 'live');
  assert.deepEqual(mergeLiveBookRows(null, null, 1), []);
  assert.equal(reportedSidecarTotalLabel(null), '');
  assert.equal(reportedSidecarTotalLabel({ count: 0 }), '');
  const complete = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: 8, complete: true },
    cost_reported_by_currency: { USD: '1.25', EUR: '2' },
    cost_complete: true,
  });
  assert.equal(complete, 'Reported by your sidecar: 1 calls, 8 tokens reported, 2 EUR, 1.25 USD');
  const missingCost = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: 8, complete: true },
    cost_reported_by_currency: {},
    cost_complete: true,
  });
  assert.match(missingCost, /cost unknown/);
  const partialCost = reportedSidecarTotalLabel({
    count: 2,
    tokens_reported: { total_tokens: 8, complete: true },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: false,
  });
  assert.match(partialCost, /some costs unknown/);
  const incompleteKnown = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: 8, complete: false },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: true,
  });
  assert.match(incompleteKnown, /tokens reported: unknown/);
  const completeNull = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: null, complete: true },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: true,
  });
  assert.match(completeNull, /tokens reported: unknown/);
  assert.equal(sidecarCostLabel(null), 'Unknown');
});

test('public sample book stays free of sidecar rows and reported copy', () => {
  const sample = sampleTreasuryEntries(Date.parse('2026-12-30T00:00:00.000Z'));
  assert.equal(sample.some((row) => isSidecarReportedRow(row)), false);
  const book = read('src/pages/Book.tsx');
  assert.equal(book.includes('sampleMode ? sampleRows : liveRows'), true);
  for (const rel of [
    'src/lib/bookSidecar.mjs',
    'src/lib/bookSeller.mjs',
    'src/components/BookSellerLine.tsx',
    'src/components/BookSpendFeed.tsx',
    'src/components/BookDetailDrawer.tsx',
    'src/pages/Book.tsx',
    'test/bookSidecar.test.mjs',
  ]) {
    assert.equal(read(rel).includes(EM), false, rel);
  }
  for (const rel of [
    'src/lib/bookSidecar.mjs',
    'src/components/BookSellerLine.tsx',
    'src/components/BookSpendFeed.tsx',
    'src/components/BookDetailDrawer.tsx',
    'src/pages/Book.tsx',
  ]) {
    assert.equal(/XFuel|xfuel-lab/i.test(read(rel)), false, rel);
  }
});
