/**
 * /book rendering of sidecar-reported rows. Offline. Reported strings stay text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withChromeLockSync } from './chromePage.mjs';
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
  sidecarStatusPresentation,
  sidecarTokenLabel,
  sidecarUsageUnknown,
  generationIdOfOpenRouterRow,
  SIDECAR_UNAVAILABLE,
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
  assert.equal(sidecarCostLabel(null), 'Not reported');
  assert.equal(sidecarCostLabel({ amount: '1.25', currency: 'USD' }), '$1.25');
  assert.equal(sidecarCostLabel({ amount: '0.0042', currency: 'USD' }), '$0.0042');
  assert.equal(sidecarCostLabel({ amount: '2', currency: 'EUR' }), '2 EUR');
  const incomplete = reportedSidecarTotalLabel({
    count: 2,
    tokens_reported: { total_tokens: null, complete: false },
    cost_reported_by_currency: { USD: '0.0042' },
    cost_complete: false,
  }, [
    { cost_reported: { amount: '0.0042', currency: 'USD' } },
    { cost_reported: null },
  ]);
  assert.equal(incomplete, 'Your sidecar reported 2 calls. Known cost $0.0042. 1 call had no cost reported.');
  assert.equal(incomplete.includes('tokens'), false);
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
  assert.equal(feed.includes('sidecarStatusPresentation'), true);
  assert.equal(feed.includes('book-reported-chip') || feed.includes('sidecarStatus.className'), true);
  assert.equal((feed.match(/book-reported-chip/g) || []).length, 0);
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
  assert.equal(book.includes('SIDECAR_UNAVAILABLE'), true);
  assert.equal(book.includes('book-sidecar-unavailable'), true);
  assert.equal(book.includes('{sidecarUnavailable ? ('), true);
  assert.equal(book.includes('{false && sidecarUnavailable ? ('), false);
  assert.equal(SIDECAR_UNAVAILABLE, 'Sidecar rows are unavailable right now.');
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
  assert.equal(sidecarCostLabel({ amount: '', currency: 'USD' }), 'Not reported');
  assert.equal(sidecarCostLabel({ amount: '1.25', currency: '' }), 'Not reported');
  assert.equal(sidecarCostLabel({ amount: 1.25, currency: 'USD' }), 'Not reported');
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
  }, [{ cost_reported: { amount: '1.25', currency: 'USD' } }]);
  assert.equal(complete, 'Your sidecar reported 1 call. 8 tokens reported. Known cost 2 EUR and $1.25.');
  const missingCost = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: 8, complete: true },
    cost_reported_by_currency: {},
    cost_complete: false,
  }, [{ cost_reported: null }]);
  assert.equal(missingCost, 'Your sidecar reported 1 call. 8 tokens reported. 1 call had no cost reported.');
  const partialCost = reportedSidecarTotalLabel({
    count: 2,
    tokens_reported: { total_tokens: 8, complete: true },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: false,
  }, [
    { cost_reported: { amount: '1.25', currency: 'USD' } },
    { cost_reported: null },
  ]);
  assert.equal(partialCost, 'Your sidecar reported 2 calls. 8 tokens reported. Known cost $1.25. 1 call had no cost reported.');
  const incompleteKnown = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: 8, complete: false },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: true,
  }, [{ cost_reported: { amount: '1.25', currency: 'USD' } }]);
  assert.equal(incompleteKnown.includes('tokens'), false);
  const completeNull = reportedSidecarTotalLabel({
    count: 1,
    tokens_reported: { total_tokens: null, complete: true },
    cost_reported_by_currency: { USD: '1.25' },
    cost_complete: true,
  }, [{ cost_reported: { amount: '1.25', currency: 'USD' } }]);
  assert.equal(completeNull.includes('tokens'), false);
  assert.equal(sidecarCostLabel(null), 'Not reported');
});

test('reported sidecar rows never render Verified or a green chip', () => {
  const mapped = sidecarRowsToTreasuryRows([sidecarRow()], 7)[0];
  assert.equal(mapped.evidence, 'sidecar_reported');
  assert.equal(mapped.label, 'Recorded by your sidecar (reported)');
  assert.equal(mapped.trust_tier, 'reported_unverified');
  const view = sidecarStatusPresentation(mapped);
  assert.equal(view.label, 'Reported');
  assert.equal(view.label.includes('Verified'), false);
  assert.equal(view.className.includes('badge-green'), false);
  assert.equal(view.className.includes('book-reported-chip'), true);
  const feed = read('src/components/BookSpendFeed.tsx');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  assert.equal(feed.includes("sidecar ? SIDECAR_CHIP : spendStatusLabel(row)"), false);
  assert.equal(feed.includes('sidecarStatusPresentation'), true);
  assert.equal(drawer.includes('sidecarStatusPresentation'), true);
  assert.equal(feed.includes("verified ? 'badge-green'"), true);
  assert.match(feed, /sidecarStatus \? sidecarStatus\.className : `badge \$\{verified \? 'badge-green'/);
  assert.equal(drawer.includes("status === 'Verified' ? 'badge-green'"), true);
  assert.equal(drawer.includes('sidecarStatus ? sidecarStatus.className'), true);
  assert.equal(drawer.includes('sidecarStatus.className}>{sidecarStatus.label}'), true);
  assert.equal(feed.includes('sidecarStatus?.className'), false);
  const amountCell = feed.slice(
    feed.indexOf('data-label="Amount & rail"'),
    feed.indexOf('data-label="Status"'),
  );
  assert.equal(amountCell.includes('sidecarCostLabel(row.cost_reported)'), true);
  assert.equal(amountCell.includes('sidecarStatus'), false);
  assert.equal(amountCell.includes('Reported'), false);
  assert.equal(amountCell.includes('book-reported-chip'), false);
  const statusCell = feed.slice(
    feed.indexOf('data-label="Status"'),
    feed.indexOf('data-label="When"'),
  );
  assert.equal(statusCell.includes('sidecarStatus.className'), true);
  assert.equal((feed.match(/book-spend-row-sidecar/g) || []).length, 1);
  const css = read('src/index.css');
  assert.equal(css.includes('.book-spend-feed tr.book-spend-row-sidecar td[data-label="Agent"]'), true);
  assert.equal(css.includes('.book-spend-feed tr.book-spend-row-sidecar td[data-label="When"]'), true);
  assert.equal(css.includes('.book-spend-feed:has(.book-spend-row-sidecar) td[data-label="What it bought"]'), true);
  assert.equal(css.includes('.book-spend-feed:has(.book-spend-row-sidecar) td[data-label="Actions"]'), true);
  assert.equal(css.includes('.book-spend-feed:has(.book-spend-row-sidecar) td[data-label="Actions"] .book-muted'), true);
  assert.equal(css.includes('white-space: nowrap'), true);
});

async function renderSpendFeed(rows) {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const { build } = require('esbuild');
  const outfile = join(root, 'test', '.book-spend-feed.mjs');
  try {
    await build({
      absWorkingDir: root,
      entryPoints: ['src/components/BookSpendFeed.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime'],
      logLevel: 'silent',
    });
    const { default: BookSpendFeed } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
    const React = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    return renderToStaticMarkup(React.createElement(BookSpendFeed, {
      rows,
      verifyHref: (taskId) => `/v1/receipts/${taskId}`,
      shareHref: (taskId) => `/r/${taskId}`,
      onOpen: () => {},
    }));
  } finally {
    rmSync(outfile, { force: true });
  }
}

function sidecarFeedRows(html) {
  return [...html.matchAll(/<tr class="book-spend-row book-spend-row-sidecar">([\s\S]*?)<\/tr>/g)]
    .map((match) => match[1]);
}

function cellHtml(rowHtml, label) {
  const encoded = label.replaceAll('&', '&amp;');
  const start = Math.max(
    rowHtml.indexOf(`data-label="${label}"`),
    rowHtml.indexOf(`data-label="${encoded}"`),
  );
  assert.equal(start >= 0, true, label);
  const open = rowHtml.lastIndexOf('<td', start);
  const close = rowHtml.indexOf('</td>', start);
  return rowHtml.slice(open, close);
}

test('a rendered sidecar row has exactly one Reported chip', async () => {
  const paid = sidecarRowsToTreasuryRows([sidecarRow({
    receipt_id: 'sidecar-paid',
    cost_reported: { amount: '0.0042', currency: 'USD' },
  })], 1)[0];
  const missing = sidecarRowsToTreasuryRows([sidecarRow({
    receipt_id: 'sidecar-missing',
    cost_reported: null,
    requested_model: 'example/<img>',
  })], 1)[0];
  paid.agent_name = 'Agent 1';
  missing.agent_name = 'Agent 1';
  const html = await renderSpendFeed([paid, missing]);
  const rows = sidecarFeedRows(html);
  assert.equal(rows.length, 2);
  const amounts = [];
  for (const row of rows) {
    const chips = row.match(/book-reported-chip/g) || [];
    assert.equal(chips.length, 1);
    const amount = cellHtml(row, 'Amount & rail');
    const status = cellHtml(row, 'Status');
    assert.equal(amount.includes('book-reported-chip'), false);
    assert.equal(amount.includes('Reported'), false);
    assert.equal(status.includes('book-reported-chip'), true);
    assert.equal(status.includes('>Reported<'), true);
    amounts.push(amount.replace(/<[^>]+>/g, '').trim());
  }
  assert.deepEqual(amounts, ['$0.0042', 'Not reported']);
});

function chromePath() {
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((path) => existsSync(path)) || '';
}

test('flag-ON action items share one offsetTop at 1440', async (t) => {
  const chrome = chromePath();
  if (!chrome) {
    t.skip('Chrome is not available for the 1440 action layout check');
    return;
  }
  const paid = {
    task_id: 'paid-1',
    agent_id: '1',
    agent_name: 'Agent 1',
    what_bought: 'openrouter openrouter/model',
    collected_at: '2026-12-30T19:30:00.000Z',
    evidence: 'collected',
    collected: true,
    payment: { rail: 'reported', amount: '9000', ref: 'openrouter:1' },
  };
  const sidecar = sidecarRowsToTreasuryRows([sidecarRow({
    receipt_id: 'sidecar-paid',
    cost_reported: { amount: '0.0042', currency: 'USD' },
  })], 1)[0];
  sidecar.agent_name = 'Agent 1';
  const feed = await renderSpendFeed([paid, sidecar]);
  const dir = mkdtempSync(join(tmpdir(), 'book-actions-'));
  const pagePath = join(dir, 'feed.html');
  const css = read('src/index.css');
  writeFileSync(pagePath, `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
html, body { margin: 0; background: #0b0d12; color: #e5e7eb; }
.page { width: 1440px; }
${css}
</style>
</head>
<body>
<div class="page">${feed}</div>
<script>
  const rows = [...document.querySelectorAll('.book-spend-feed tbody tr')].map((tr) => {
    const items = [...tr.querySelectorAll('.book-row-actions > *')];
    return {
      labels: items.map((el) => el.textContent.trim()),
      tops: [...new Set(items.map((el) => el.offsetTop))],
    };
  });
  document.documentElement.setAttribute('data-action-tops', JSON.stringify(rows));
</script>
</body>
</html>`);
  const profile = mkdtempSync(join(tmpdir(), 'chrome-profile-'));
  try {
    const dump = () => spawnSync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      '--window-size=1440,1100',
      '--virtual-time-budget=3000',
      '--dump-dom',
      pathToFileURL(pagePath).href,
    ], { encoding: 'utf8', timeout: 30000 });
    const dumped = withChromeLockSync(() => {
      const first = dump();
      if (first.status === 0) return first;
      if (first.error && first.error.code === 'ETIMEDOUT') return dump();
      return first;
    });
    assert.equal(dumped.status, 0, dumped.stderr || 'chrome dump-dom failed');
    const match = dumped.stdout.match(/data-action-tops="([^"]*)"/);
    assert.equal(Boolean(match), true, 'action offsetTop report missing');
    const rows = JSON.parse(match[1].replaceAll('&quot;', '"'));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].labels, ['Verify', 'Copy link', 'Details']);
    assert.equal(rows[0].tops.length, 1);
    assert.deepEqual(rows[1].labels, ['No receipt', 'Details']);
    assert.equal(rows[1].tops.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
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
