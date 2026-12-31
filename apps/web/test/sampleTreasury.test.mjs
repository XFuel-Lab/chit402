/**
 * Sample Treasury, Visual Agent Tree, policy guards, and compact copy helpers.
 * Offline. No network. Every check is a strict assertion.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIVE_RECEIPT_LEAF_HASH,
  LIVE_RECEIPT_TASK_ID,
  SHIPPED_SAMPLE_LIVE_ROW,
  SHIPPED_SAMPLE_ROWS,
  SAMPLE_AGENTS,
  SAMPLE_PACK_NOTE,
  SAMPLE_ROOT_CAP_ATOMIC,
  agentStatus,
  applySampleAgentState,
  compactCopyLabel,
  compactWhen,
  exceptionAlerts,
  filterEntriesByPeriod,
  formatSpendUsd,
  isPendingRow,
  isVerifiedRow,
  liveEntriesToTreasuryRows,
  payableAmount,
  periodPresetFromLabel,
  periodWindow,
  proofDetailsForRow,
  railLabel,
  railsInEntries,
  remainingAtomic,
  rowEvidence,
  rowHidesAmount,
  rowHidesReceipt,
  sampleAccountantBook,
  sampleAgentRollup,
  sampleReceiptUrl,
  sampleTreasuryEntries,
  sparklineBuckets,
  spendPct,
  spendStatusLabel,
  sumSpendAtomic,
  verifiedCoverage,
} from '../src/lib/sampleTreasury.mjs';
import {
  buildAgentTree,
  findTreeNode,
  flattenAgentTree,
  lineageForRow,
  rowHasLineage,
  uniqueCallSpendAtomic,
} from '../src/lib/agentTree.mjs';
import { buildAccountantPack, listZipNames, readZipEntries } from '../src/lib/accountantPack.mjs';
import {
  killSwitchAfterPause,
  nextPolicyGeneration,
  pauseFailureMessage,
  shouldApplyPolicyLoad,
  shouldApplyPolicyRead,
} from '../src/lib/bookPolicyControl.mjs';
import { bookAuditJson, receiptShareUrl } from '../src/lib/accountantPack.mjs';
import { retainBookSearch } from '../src/lib/weeklyBook.mjs';
import { bookCredentialsReady } from '../src/lib/bookStorageCore.mjs';

const PUBLIC_RECEIPT_ID = 'chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';
const PUBLIC_RECEIPT = JSON.parse(readFileSync(new URL('./fixtures/public-receipt.json', import.meta.url), 'utf8'));
const LIVE_RECEIPT_AMOUNT_ATOMIC = '2000';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const EM = '\u2014';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function read(rel) {
  return readFileSync(join(root, rel), 'utf8');
}

test('sample treasury has three agents across Base, Solana, and Stripe', () => {
  assert.equal(SAMPLE_AGENTS.length, 3);
  assert.deepEqual(SAMPLE_AGENTS.map((agent) => railLabel(agent.rail)).sort(), ['Base', 'Solana', 'Stripe / Cards']);
  const rows = sampleTreasuryEntries(NOW);
  assert.equal(rows.length, 10);
  assert.equal(rows.some((row) => row.payment.rail === 'base'), true);
  assert.equal(rows.some((row) => row.payment.rail === 'solana'), true);
  assert.equal(rows.some((row) => row.payment.rail === 'stripe'), true);
  assert.equal(rows.every((row) => !String(row.what_bought).includes(EM)), true);
  assert.equal(rows.some((row) => row.route?.model === 'xfuel/auto'), false);
  assert.equal(rows.some((row) => row.route?.model === 'theta/qwen3_8_flash'), true);
});

test('the live receipt sample row matches the public receipt facts', () => {
  const rows = sampleTreasuryEntries(NOW);
  const live = rows.find((row) => row.task_id === LIVE_RECEIPT_TASK_ID);
  assert.equal(LIVE_RECEIPT_TASK_ID, PUBLIC_RECEIPT_ID);
  assert.equal(live.payment.amount, LIVE_RECEIPT_AMOUNT_ATOMIC);
  assert.equal(live.payment.amount, '2000');
  assert.equal(live.payment.rail, 'base');
  assert.equal(railLabel(live.payment.rail), 'Base');
  assert.equal(formatSpendUsd(live.payment.amount), '$0.002');
  assert.match(live.what_bought, /\$0\.002/);
  assert.match(live.what_bought, /Base/);
  assert.equal(live.payee, 'Chit402');
  assert.equal(live.row_hash, LIVE_RECEIPT_LEAF_HASH);
  assert.equal(live.row_hash, PUBLIC_RECEIPT.inclusion.leaf_hash);
  assert.equal(live.payment.amount, PUBLIC_RECEIPT.amount_settled);
  const reused = rows.filter((row) => row.task_id === LIVE_RECEIPT_TASK_ID);
  assert.equal(reused.length, 1);
  assert.equal(rows.filter((row) => row.task_id !== LIVE_RECEIPT_TASK_ID).every((row) => String(row.task_id).startsWith('chit-sample-')), true);
  assert.equal(sampleReceiptUrl(LIVE_RECEIPT_TASK_ID, 'https://api.chit402.com'), `https://api.chit402.com/receipt/${LIVE_RECEIPT_TASK_ID}`);
  assert.equal(sampleReceiptUrl('chit-sample-solana-rpc-quote', 'https://api.chit402.com'), '');
  assert.equal(SHIPPED_SAMPLE_LIVE_ROW.taskId, LIVE_RECEIPT_TASK_ID);
  assert.equal(SHIPPED_SAMPLE_LIVE_ROW.seller, live.payee);
  assert.equal(SHIPPED_SAMPLE_LIVE_ROW.amountAtomic, live.payment.amount);
  const shipped = rows.filter((row) => row.task_id !== LIVE_RECEIPT_TASK_ID);
  assert.equal(SHIPPED_SAMPLE_ROWS.length, shipped.length);
  for (const item of SHIPPED_SAMPLE_ROWS) {
    const row = shipped.find((entry) => entry.task_id === item.taskId);
    assert.equal(row?.payee, item.seller);
    assert.equal(String(row?.payment.amount), item.amountAtomic);
  }
});

test('sample treasury period filters change the visible rows', () => {
  const rows = sampleTreasuryEntries(NOW);
  const today = filterEntriesByPeriod(rows, '24h', NOW);
  const week = filterEntriesByPeriod(rows, '7d', NOW);
  const month = filterEntriesByPeriod(rows, '30d', NOW);
  const all = filterEntriesByPeriod(rows, 'all', NOW);
  assert.equal(today.length < week.length, true);
  assert.equal(week.length <= month.length, true);
  assert.equal(all.length, rows.length);
  assert.equal(today.every((row) => Date.parse(row.collected_at) >= NOW - 24 * 60 * 60 * 1000), true);
  assert.equal(week.every((row) => Date.parse(row.collected_at) >= NOW - 7 * 24 * 60 * 60 * 1000), true);
  assert.deepEqual(periodWindow('all', NOW), { from: null, to: null, label: 'All time' });
  assert.equal(periodWindow('24h', NOW).label, 'Today');
  assert.equal(periodWindow('7d', NOW).label, 'Last 7 days');
  assert.equal(periodWindow('30d', NOW).label, 'Last 30 days');
  assert.equal(periodWindow('24h', NOW).from, new Date(NOW - 24 * 60 * 60 * 1000).toISOString());
  assert.equal(periodPresetFromLabel('Today'), '24h');
  assert.equal(periodPresetFromLabel('30d'), '30d');
  assert.equal(periodPresetFromLabel('all'), 'all');
  assert.equal(periodPresetFromLabel('nope'), '7d');
  const undated = [{ task_id: 'live-undated', collected_at: null, payment: { amount: '2000' } }];
  assert.equal(filterEntriesByPeriod(undated, '7d', NOW).length, 0);
  assert.equal(filterEntriesByPeriod(undated, '7d', NOW, { keepUndated: true }).length, 1);
  assert.equal(filterEntriesByPeriod(undated, 'all', NOW).length, 1);
  assert.deepEqual(filterEntriesByPeriod(null, 'all', NOW), []);
});

test('sample agent caps use all rows and pause stays local', () => {
  const rows = sampleTreasuryEntries(NOW);
  const today = filterEntriesByPeriod(rows, '24h', NOW);
  const full = sampleAgentRollup(SAMPLE_AGENTS, rows);
  const windowed = sampleAgentRollup(SAMPLE_AGENTS, today);
  const researchFull = full.find((agent) => agent.id === 'agent-b');
  const researchToday = windowed.find((agent) => agent.id === 'agent-b');
  assert.equal(BigInt(researchFull.spentAtomic) > BigInt(researchToday.spentAtomic), true);
  assert.equal(full.find((agent) => agent.id === 'agent-c').status, 'Paused');
  assert.equal(['Near cap', 'Active'].includes(full.find((agent) => agent.id === 'agent-b').status), true);
  const paused = applySampleAgentState(SAMPLE_AGENTS, { id: 'agent-a', paused: true });
  assert.equal(paused.find((agent) => agent.id === 'agent-a').paused, true);
  assert.equal(paused.find((agent) => agent.id === 'agent-b').paused, false);
  const capped = applySampleAgentState(SAMPLE_AGENTS, { id: 'agent-a', capAtomic: '1000' });
  assert.equal(capped.find((agent) => agent.id === 'agent-a').capAtomic, '1000');
  assert.deepEqual(applySampleAgentState(SAMPLE_AGENTS, null), SAMPLE_AGENTS.map((agent) => ({ ...agent })));
  assert.equal(agentStatus({ spentAtomic: '90', capAtomic: '100', paused: false }), 'Near cap');
  assert.equal(agentStatus({ spentAtomic: '84', capAtomic: '100', paused: false }), 'Active');
  assert.equal(agentStatus({ spentAtomic: '85', capAtomic: '100', paused: false }), 'Near cap');
  assert.equal(agentStatus({ spentAtomic: '10', capAtomic: '100', paused: true }), 'Paused');
  assert.equal(agentStatus({ spentAtomic: 'x', capAtomic: '100', paused: false }), 'Active');
  assert.equal(remainingAtomic('40', '100'), '60');
  assert.equal(remainingAtomic('140', '100'), '0');
  assert.equal(remainingAtomic('bad', '100'), '0');
  assert.equal(spendPct('50', '100'), 50);
  assert.equal(spendPct('200', '100'), 100);
  assert.equal(spendPct('10', '0'), 0);
  assert.equal(spendPct('x', '100'), 0);
  assert.equal(SAMPLE_ROOT_CAP_ATOMIC, '250000000');
  assert.equal(sumSpendAtomic(rows), full.reduce((sum, agent) => sum + BigInt(agent.spentAtomic), 0n).toString());
});

test('evidence fallback, hidden amounts, and spend totals stay consistent', () => {
  assert.equal(isVerifiedRow({ evidence: 'collected' }), true);
  assert.equal(isVerifiedRow({ evidence: 'foreign_ingest' }), true);
  assert.equal(isVerifiedRow({ collected: true, payment: { amount: '2000' } }), true);
  assert.equal(isVerifiedRow({ evidence: 'UNVERIFIED' }), false);
  assert.equal(isVerifiedRow(null), false);
  assert.equal(spendStatusLabel({ evidence: 'collected' }), 'Verified');
  assert.equal(spendStatusLabel({ evidence: 'UNVERIFIED' }), 'Pending');
  assert.equal(spendStatusLabel({ event: 'policy_blocked' }), 'Blocked');
  assert.equal(spendStatusLabel({ evidence: 'policy_blocked' }), 'Blocked');
  assert.equal(rowHidesAmount({ evidence: 'policy_blocked' }), true);
  assert.equal(rowHidesAmount({ evidence: 'UNVERIFIED' }), true);
  assert.equal(rowHidesAmount({ evidence: 'ARRIVAL_UNVERIFIED' }), true);
  assert.equal(rowHidesAmount({ evidence: 'collected' }), false);
  assert.equal(rowHidesReceipt({ evidence: 'policy_blocked' }), true);
  assert.equal(rowHidesReceipt({ evidence: 'UNVERIFIED' }), false);
  assert.equal(isPendingRow({ evidence: 'UNVERIFIED' }), true);
  assert.equal(isPendingRow({ evidence: 'collected' }), false);
  assert.equal(payableAmount({ payment: { amount: '2000' } }), 2000n);
  assert.equal(payableAmount({ payment: { amount: 'nope' } }), 0n);
  assert.equal(payableAmount({}), 0n);
  assert.equal(sumSpendAtomic([
    { evidence: 'collected', payment: { amount: '2000' } },
    { evidence: 'policy_blocked', payment: { amount: '9000' } },
    { evidence: 'UNVERIFIED', payment: { amount: '3000' } },
  ]), '2000');
  assert.deepEqual(verifiedCoverage([
    { evidence: 'collected' },
    { evidence: 'UNVERIFIED' },
  ]), { receipts: 2, verified: 1, percent: 50 });
  assert.deepEqual(verifiedCoverage([]), { receipts: 0, verified: 0, percent: 0 });
});

test('live rows keep missing evidence and missing timestamps', () => {
  const live = liveEntriesToTreasuryRows([
    {
      task_id: 'live-1',
      collected: true,
      payment: { rail: 'usdc', ref: 'base:1', amount: '2000' },
      route: { hub: 'chit402', model: 'theta/qwen3_8_flash' },
    },
    {
      task_id: 'live-2',
      event: 'policy_blocked',
      collected_at: null,
      payment: { amount: null },
    },
  ], 187);
  assert.equal(live[0].agent_id, '187');
  assert.equal(live[0].agent_name, 'Agent 187');
  assert.equal(live[0].evidence, 'collected');
  assert.equal(live[0].what_bought, 'chit402 theta/qwen3_8_flash');
  const prefixed = liveEntriesToTreasuryRows([
    {
      task_id: 'live-openrouter',
      route: { hub: 'openrouter', model: 'openrouter/anthropic/claude-x' },
      payment: { rail: 'reported', amount: '9000' },
    },
    {
      task_id: 'live-openrouter-case',
      route: { hub: 'OpenRouter', model: 'openrouter/anthropic/claude-x' },
      payment: { rail: 'reported', amount: '9000' },
    },
    {
      task_id: 'live-other-hub',
      route: { hub: 'openrouter', model: 'anthropic/claude-x' },
      payment: { rail: 'reported', amount: '9000' },
    },
  ], 1);
  assert.equal(prefixed[0].what_bought, 'openrouter/anthropic/claude-x');
  assert.equal(prefixed[1].what_bought, 'openrouter/anthropic/claude-x');
  assert.equal(prefixed[2].what_bought, 'openrouter anthropic/claude-x');
  assert.equal(live[0].collected_at, null);
  assert.equal(spendStatusLabel(live[0]), 'Verified');
  assert.equal(live[1].evidence, 'policy_blocked');
  assert.equal(rowHidesAmount(live[1]), true);
  assert.equal(rowHidesReceipt(live[1]), true);
  assert.deepEqual(liveEntriesToTreasuryRows(null, 187), []);
});

function liveLabel(hub, model) {
  return liveEntriesToTreasuryRows([{
    task_id: 'live-label',
    route: { hub, model },
    payment: { rail: 'reported', amount: '9000' },
  }], 1)[0].what_bought;
}

test('live labels match a hub prefix when the model case differs', () => {
  assert.equal(liveLabel('openrouter', 'OPENROUTER/x'), 'OPENROUTER/x');
});

test('live labels keep the hub when the model only shares a stem', () => {
  assert.equal(liveLabel('open', 'openrouter/x'), 'open openrouter/x');
  assert.equal(liveLabel('openrouter', 'openrouterx/y'), 'openrouter openrouterx/y');
});

test('live labels keep the hub when the model contains the hub later', () => {
  assert.equal(liveLabel('openrouter', 'x/openrouter/y'), 'openrouter x/openrouter/y');
});

test('live labels trim the hub and the model', () => {
  assert.equal(liveLabel('  openrouter  ', 'openrouter/x'), 'openrouter/x');
  assert.equal(liveLabel('openrouter', '  openrouter/x  '), 'openrouter/x');
  assert.equal(liveLabel('   ', 'openrouter/x'), 'Paid call openrouter/x');
});

test('live labels show a hub that equals the model once', () => {
  assert.equal(liveLabel('openrouter', 'openrouter'), 'openrouter');
  assert.equal(liveLabel('OpenRouter', 'openrouter'), 'openrouter');
});

test('visual agent tree builds a multi-hop sample lineage without double counting', () => {
  const rows = sampleTreasuryEntries(NOW);
  const tree = buildAgentTree(rows, { rootName: 'Root Budget', rootCap: SAMPLE_ROOT_CAP_ATOMIC });
  assert.equal(tree.kind, 'root');
  assert.equal(tree.name, 'Root Budget');
  assert.equal(tree.capAtomic, SAMPLE_ROOT_CAP_ATOMIC);
  const flat = flattenAgentTree(tree);
  assert.equal(flat.filter((node) => node.name === 'Coordinator').length, 1);
  assert.equal(flat.filter((node) => node.name === 'Research specialist').length, 1);
  assert.equal(flat.filter((node) => node.name === 'Design buyer').length, 1);
  assert.equal(flat.filter((node) => node.kind === 'call').length, rows.length);
  const coordinator = findTreeNode(tree, 'agent:agent-a');
  const research = findTreeNode(tree, 'agent:agent-b');
  const design = findTreeNode(tree, 'agent:agent-c');
  assert.equal(coordinator.children.some((child) => child.id === 'agent:agent-b'), true);
  assert.equal(research.children.some((child) => child.id === 'agent:agent-c'), true);
  assert.equal(coordinator.children.some((child) => child.id === 'agent:agent-c'), false);
  assert.equal(design.children.some((child) => child.taskId === 'chit-sample-base-eval-run'), true);
  assert.equal(tree.spendAtomic, sumSpendAtomic(rows));
  assert.equal(uniqueCallSpendAtomic(tree), sumSpendAtomic(rows));
  const evalRow = rows.find((row) => row.task_id === 'chit-sample-base-eval-run');
  const hops = lineageForRow(evalRow);
  assert.equal(hops.length, 3);
  assert.equal(hops[0].name, 'Coordinator');
  assert.equal(hops[1].name, 'Research specialist');
  assert.equal(hops[2].name, 'Design buyer');
  assert.equal(rowHasLineage(evalRow), true);
});

test('visual agent tree groups flat live rows and honors hops fields', () => {
  const live = liveEntriesToTreasuryRows([
    {
      task_id: 'live-1',
      collected_at: '2026-12-26T12:00:00.000Z',
      evidence: 'collected',
      route: { hub: 'akash-network', model: 'llama' },
      payment: { rail: 'usdc', ref: 'base:1', amount: '2000' },
    },
    {
      task_id: 'live-2',
      collected_at: '2026-12-26T13:00:00.000Z',
      evidence: 'collected',
      route: { hub: 'openrouter', model: 'gpt' },
      payment: { rail: 'usdc', ref: 'base:2', amount: '4000' },
    },
  ], 187);
  const tree = buildAgentTree(live, { agentId: 187, forceFlat: true });
  assert.equal(tree.children.length, 1);
  assert.equal(tree.children[0].name, 'Agent 187');
  assert.equal(tree.children[0].children.length, 2);
  assert.equal(tree.spendAtomic, '6000');
  assert.equal(rowHasLineage(live[0]), false);

  const hopped = buildAgentTree([
    {
      task_id: 'hop-1',
      agent_id: 'c',
      what_bought: 'Handoff call',
      evidence: 'collected',
      payment: { rail: 'stripe', amount: '5000' },
      hops: [
        { agent_id: 'a', name: 'Root agent', rail: 'base', verified: true },
        { agent_id: 'b', name: 'Middle agent', rail: 'solana', verified: true },
        { agent_id: 'c', name: 'Leaf agent', rail: 'stripe', verified: true },
      ],
    },
  ]);
  assert.equal(findTreeNode(hopped, 'agent:a').children[0].id, 'agent:b');
  assert.equal(findTreeNode(hopped, 'agent:b').children.some((child) => child.id === 'agent:c'), true);
  assert.equal(hopped.spendAtomic, '5000');
  assert.equal(rowHasLineage({ hops: [{ agent_id: 'a' }] }), true);
  assert.equal(rowHasLineage({ delegation: [{ agent_id: 'a' }] }), true);
  assert.equal(rowHasLineage({ parent_ref: 'agent-a' }), true);
  assert.equal(rowHasLineage({ child_agent_id: 'agent-c' }), true);

  const empty = buildAgentTree([], { rootName: 'Root Budget' });
  assert.equal(empty.kind, 'root');
  assert.equal(empty.children.length, 0);
  assert.equal(empty.spendAtomic, '0');
  assert.equal(findTreeNode(null, 'x'), null);
  assert.deepEqual(flattenAgentTree(null), []);
  assert.deepEqual(lineageForRow({ agent_id: 'solo', agent_name: 'Solo', payment: { amount: '1', rail: 'base' }, evidence: 'collected' }).map((hop) => hop.name), ['Solo']);
});

test('compact copy and format helpers stay plain', () => {
  assert.equal(compactCopyLabel(false), 'Copy link');
  assert.equal(compactCopyLabel(true), 'Copied');
  assert.equal(railLabel('base'), 'Base');
  assert.equal(railLabel('usdc'), 'Base');
  assert.equal(railLabel('solana'), 'Solana');
  assert.equal(railLabel('sol'), 'Solana');
  assert.equal(railLabel('stripe'), 'Stripe / Cards');
  assert.equal(railLabel('card'), 'Stripe / Cards');
  assert.equal(railLabel('nano'), 'Nano');
  assert.equal(railLabel(''), 'Unknown rail');
  assert.equal(railLabel('other'), 'other');
  assert.equal(formatSpendUsd('2000'), '$0.002');
  assert.equal(formatSpendUsd('0'), '$0.00');
  assert.equal(compactWhen(null), 'Unknown time');
  assert.equal(compactWhen('not-a-date'), 'not-a-date');
  assert.equal(compactCopyLabel(false).includes(EM), false);
  assert.deepEqual(railsInEntries([{ payment: { rail: 'solana' } }, { payment: { rail: 'base' } }]).sort(), ['Base', 'Solana']);
  assert.deepEqual(railsInEntries([{ payment: { rail: '' } }]), []);
  const spark = sparklineBuckets(sampleTreasuryEntries(NOW), '7d', NOW, 7);
  assert.equal(spark.length, 7);
  assert.equal(spark.every((bar) => typeof bar.height === 'number'), true);
});

test('sample accountant pack is marked sample, matches KPI spend, and skips 404 urls', () => {
  const rows = sampleTreasuryEntries(NOW);
  const book = sampleAccountantBook(rows, NOW);
  assert.equal(book.sample, true);
  assert.equal(book.summary.spend_atomic, sumSpendAtomic(rows));
  assert.equal(book.summary.payments, rows.length);
  const zip = buildAccountantPack(book, {
    apiHost: 'https://api.chit402.com',
    summaryLine: SAMPLE_PACK_NOTE,
    receiptUrlFor: (taskId) => sampleReceiptUrl(taskId, 'https://api.chit402.com'),
  });
  const names = listZipNames(zip);
  assert.deepEqual(names, ['weekly-spend.csv', 'quickbooks.csv', 'xero.csv', 'manifest.json', 'book-audit.json', 'weekly-report.html', 'README.txt']);
  const files = Object.fromEntries(readZipEntries(zip).map((entry) => [entry.name, entry.text]));
  for (const name of names) {
    if (name !== 'quickbooks.csv' && name !== 'xero.csv' && name !== 'manifest.json') assert.match(files[name], /Sample/);
    assert.equal(files[name].includes(EM), false);
  }
  assert.match(files['manifest.json'], /"sample": true/);
  assert.match(files['quickbooks.csv'], /^Date,Description,Amount\n/);
  assert.match(files['xero.csv'], /^\*Date,\*Amount,Payee,Description,Reference\n/);
  assert.match(files['README.txt'], /quickbooks\.csv/);
  assert.match(files['README.txt'], /xero\.csv/);
  assert.match(files['weekly-spend.csv'], /Sample treasury/);
  assert.match(files['book-audit.json'], /"sample": true/);
  assert.match(files['weekly-report.html'], /Sample row. No public receipt./);
  assert.match(files['weekly-report.html'], /\$4\.20 USDC/);
  assert.match(files['weekly-report.html'], /\$12\.50 USD/);
  assert.equal(files['weekly-report.html'].includes('$12.50 USDC'), false);
  assert.match(files['weekly-report.html'], /chit:sample-base-router-call/);
  assert.equal(files['weekly-report.html'].includes('chit:sample-base-router-call:none'), false);
  assert.match(files['weekly-report.html'], /no log hash/);
  assert.equal(files['quickbooks.csv'].includes('chit:sample-base-router-call:none'), true);
  const routerCall = files['weekly-report.html'].split('<tr class="spend-row">').find((row) => row.includes('sample-base-router-call')) || '';
  assert.match(routerCall, /data-label="Trust">Checked</);
  assert.match(routerCall, /class="verified-check"/);
  assert.match(routerCall, /\$0\.002 USDC/);
  assert.equal(routerCall.includes('>–<') || routerCall.includes('>–</'), false);
  assert.match(files['weekly-report.html'], /Checked spend \$15\.504 USDC · \$28\.30 USD/);
  assert.equal(files['weekly-report.html'].includes('4200000'), false);
  assert.equal(files['weekly-report.html'].includes('fonts.googleapis'), false);
  assert.equal(files['weekly-report.html'].includes('chit:chit-sample-'), false);
  assert.equal(files['quickbooks.csv'].includes('chit:chit-sample-'), false);
  assert.equal(files['xero.csv'].includes('chit:chit-sample-'), false);
  assert.match(files['weekly-report.html'], /chit:sample-solana-standup-brief/);
  assert.equal(files['weekly-report.html'].includes('chit:sample-solana-standup-brief:none'), false);
  assert.equal(files['weekly-spend.csv'].includes('chit-sample-solana-rpc-quote') && files['weekly-spend.csv'].includes('/receipt/chit-sample-'), false);
  assert.match(files['weekly-spend.csv'], new RegExp(LIVE_RECEIPT_TASK_ID));
  assert.match(files['README.txt'], /Not live money/);
  assert.match(files['README.txt'], /quickbooks\.csv and xero\.csv contain sample data/);
  const coverage = verifiedCoverage(rows);
  assert.equal(coverage.verified < coverage.receipts, true);
  const alerts = exceptionAlerts({
    agents: sampleAgentRollup(SAMPLE_AGENTS, rows),
    entries: rows,
  });
  assert.equal(alerts.some((line) => /paused/i.test(line)), true);
  assert.equal(alerts.some((line) => /pending/i.test(line)), true);
  assert.deepEqual(exceptionAlerts({ agents: [{ name: 'A', status: 'Near cap' }], entries: [] }), ['A is near its cap.']);
  assert.deepEqual(exceptionAlerts({ agents: [], entries: [{ evidence: 'UNVERIFIED' }] }), ['1 receipt is still pending.']);
});

test('live pause keeps the previous kill switch on failure and ignores a stale policy load', () => {
  assert.equal(killSwitchAfterPause({ previous: false, requested: true, ok: true }), true);
  assert.equal(killSwitchAfterPause({ previous: true, requested: false, ok: true }), false);
  assert.equal(killSwitchAfterPause({ previous: false, requested: true, ok: false }), false);
  assert.equal(killSwitchAfterPause({ previous: true, requested: false, ok: false }), true);
  assert.equal(shouldApplyPolicyLoad(3, 3), true);
  assert.equal(shouldApplyPolicyLoad(4, 3), false);
  assert.equal(nextPolicyGeneration(3), 4);
  assert.equal(nextPolicyGeneration('x'), 1);
  assert.equal(pauseFailureMessage(''), 'Could not update pause. The previous pause state is unchanged.');
  assert.equal(pauseFailureMessage('Gateway refused'), 'Gateway refused');
  const book = read('src/pages/Book.tsx');
  assert.match(book, /killSwitchAfterPause/);
  assert.match(book, /shouldApplyPolicyLoad/);
  assert.match(book, /setKillSwitch\(next\)/);
  assert.doesNotMatch(book, /setKillSwitch\(paused\);\s*const agentId/);
});

test('WeeklyBook keeps view when it strips the session from the URL', () => {
  const kept = retainBookSearch('agent_id=187&session=secret&view=weekly&from=a&limit=20');
  assert.equal(kept.get('view'), 'weekly');
  assert.equal(kept.get('agent_id'), '187');
  assert.equal(kept.get('from'), 'a');
  assert.equal(kept.get('limit'), '20');
  assert.equal(kept.get('session'), null);
  const rows = retainBookSearch(new URLSearchParams('view=rows'));
  assert.equal(rows.get('view'), 'rows');
  const empty = retainBookSearch('');
  assert.equal(empty.toString(), '');
  const book = read('src/pages/Book.tsx');
  assert.doesNotMatch(book, /WeeklyBook/);
  assert.match(book, /BookSignInModal/);
  assert.match(book, /rowHasLineage/);
  assert.match(book, /Copy sample link|shareLabel/);
  assert.equal(book.includes('Share Read-Only Link'), false);
  assert.equal(book.includes('xfuel/auto'), false);
});

test('sample period windows, caps, and spend totals use exact values', () => {
  const rows = sampleTreasuryEntries(NOW);
  const today = filterEntriesByPeriod(rows, '24h', NOW);
  const week = filterEntriesByPeriod(rows, '7d', NOW);
  const month = filterEntriesByPeriod(rows, '30d', NOW);
  assert.deepEqual(today.map((row) => row.task_id), [
    LIVE_RECEIPT_TASK_ID,
    'chit-sample-solana-standup-brief',
    'chit-sample-solana-rpc-quote',
    'chit-sample-base-router-call',
    'chit-sample-base-weekly-refund',
  ]);
  assert.equal(week.length, 8);
  assert.equal(month.length, 10);
  assert.equal(sumSpendAtomic(today), '6004000');
  assert.equal(sumSpendAtomic(week), '27104000');
  assert.equal(sumSpendAtomic(month), '43804000');
  assert.equal(sumSpendAtomic(rows), '43804000');
  const boundary = [{ task_id: 'edge', collected_at: new Date(NOW - 7 * 24 * 60 * 60 * 1000).toISOString(), payment: { amount: '1' } }];
  assert.equal(filterEntriesByPeriod(boundary, '7d', NOW).length, 1);
  const before = [{ task_id: 'old', collected_at: new Date(NOW - 7 * 24 * 60 * 60 * 1000 - 1).toISOString(), payment: { amount: '1' } }];
  assert.equal(filterEntriesByPeriod(before, '7d', NOW).length, 0);
  const rollup = sampleAgentRollup(SAMPLE_AGENTS, rows);
  assert.deepEqual(rollup.map((agent) => ({ id: agent.id, spent: agent.spentAtomic, status: agent.status, pct: agent.pct })), [
    { id: 'agent-a', spent: '4000', status: 'Active', pct: 0 },
    { id: 'agent-b', spent: '15500000', status: 'Near cap', pct: 86.11 },
    { id: 'agent-c', spent: '28300000', status: 'Paused', pct: 70.75 },
  ]);
  assert.deepEqual(verifiedCoverage(rows), { receipts: 10, verified: 8, percent: 80 });
  assert.equal(remainingAtomic(sumSpendAtomic(rows), SAMPLE_ROOT_CAP_ATOMIC), '206196000');
  assert.equal(spendPct('85', '100'), 85);
  assert.equal(spendPct('0', '100'), 0);
  assert.equal(remainingAtomic('0', '100'), '100');
  assert.equal(agentStatus({ spentAtomic: '0', capAtomic: '0', paused: false }), 'Active');
  assert.equal(payableAmount({ amount: '7' }), 7n);
  assert.equal(payableAmount({ payment: { amount: '  9  ' } }), 9n);
  assert.equal(isPendingRow({ evidence: 'ARRIVAL_UNVERIFIED' }), true);
  assert.equal(isPendingRow({ evidence: 'RECORDED_BY_SETTLE' }), true);
  assert.equal(isPendingRow({ evidence: 'inflow_claimed' }), true);
  assert.equal(isPendingRow({ evidence: '' }), false);
  assert.equal(isVerifiedRow({ evidence: '' }), true);
  assert.equal(isPendingRow({ collected: false, payment: { amount: null } }), true);
  assert.equal(isPendingRow({ evidence: 'policy_blocked' }), false);
  assert.equal(rowHidesAmount({ evidence: 'collected' }), false);
  assert.equal(rowEvidence({ evidence: 'foreign_ingest' }), 'foreign_ingest');
  assert.equal(formatSpendUsd(null), '$0.00');
  assert.equal(formatSpendUsd(''), '$0.00');
  assert.equal(railLabel('cards'), 'Stripe / Cards');
  assert.equal(railLabel('eip155:8453'), 'Base');
  assert.equal(periodPresetFromLabel('24h'), '24h');
  assert.equal(periodPresetFromLabel('Today'), '24h');
  assert.deepEqual(sparklineBuckets(rows, '7d', NOW, 7).map((bar) => bar.atomic), ['0', '0', '8600000', '0', '0', '12500000', '6004000']);
  assert.deepEqual(sparklineBuckets([], '7d', NOW, 3).map((bar) => bar.height), [0, 0, 0]);
  assert.deepEqual(applySampleAgentState(null, { id: 'agent-a', paused: true }), []);
  assert.equal(applySampleAgentState(SAMPLE_AGENTS, { id: 'missing', paused: true })[0].paused, false);
  assert.deepEqual(exceptionAlerts({ agents: [{ name: 'B', paused: true }], entries: [{ evidence: 'UNVERIFIED' }, { evidence: 'UNVERIFIED' }] }), [
    'B is paused.',
    '2 receipts are still pending.',
  ]);
  const liveNamed = liveEntriesToTreasuryRows([{
    task_id: 'live-3',
    agent_id: 9,
    agent_name: 'Named',
    what_bought: 'Named call',
    collected_at: '2026-12-26T00:00:00.000Z',
    evidence: 'collected',
    payment: { rail: 'solana', ref: 'sol:1', amount: '5' },
  }], 187);
  assert.equal(liveNamed[0].agent_id, '9');
  assert.equal(liveNamed[0].agent_name, 'Named');
  assert.equal(liveNamed[0].what_bought, 'Named call');
  assert.equal(liveNamed[0].payment.rail, 'solana');
  const liveHubOnly = liveEntriesToTreasuryRows([{ task_id: 'live-4', route: { hub: 'akash-network' }, payment: {} }], null);
  assert.equal(liveHubOnly[0].agent_id, 'live');
  assert.equal(liveHubOnly[0].what_bought, 'akash-network');
  assert.equal(liveHubOnly[0].payment.rail, 'usdc');
  assert.equal(sampleReceiptUrl(LIVE_RECEIPT_TASK_ID), `https://api.chit402.com/receipt/${LIVE_RECEIPT_TASK_ID}`);
  const emptyBook = sampleAccountantBook([], NOW);
  assert.equal(emptyBook.summary.spend_atomic, '0');
  assert.equal(emptyBook.summary.payments, 0);
});

test('agent tree keeps one parent, hides blocked spend, and rolls up unique calls', () => {
  const rows = sampleTreasuryEntries(NOW);
  const tree = buildAgentTree(rows, { rootName: 'Root Budget', rootCap: SAMPLE_ROOT_CAP_ATOMIC });
  assert.equal(tree.capAtomic, SAMPLE_ROOT_CAP_ATOMIC);
  assert.equal(tree.spendAtomic, '43804000');
  assert.equal(uniqueCallSpendAtomic(tree), '43804000');
  const icons = findTreeNode(tree, 'task:chit-sample-card-stock-icons');
  assert.equal(icons.spendAtomic, '0');
  assert.equal(icons.status, 'Pending');
  const design = findTreeNode(tree, 'agent:agent-c');
  assert.equal(design.spendAtomic, '28300000');
  const research = findTreeNode(tree, 'agent:agent-b');
  assert.equal(research.spendAtomic, '43800000');
  const coordinator = findTreeNode(tree, 'agent:agent-a');
  assert.equal(coordinator.spendAtomic, '43804000');
  assert.equal(flattenAgentTree(tree).filter((node) => node.id === 'agent:agent-c').length, 1);

  const conflict = buildAgentTree([
    {
      task_id: 'shared-1',
      agent_id: 'leaf',
      what_bought: 'Shared leaf',
      evidence: 'collected',
      payment: { rail: 'base', amount: '1000' },
      lineage: [
        { agent_id: 'root-a', name: 'Root A' },
        { agent_id: 'leaf', name: 'Leaf' },
      ],
    },
    {
      task_id: 'shared-2',
      agent_id: 'leaf',
      what_bought: 'Deeper leaf',
      evidence: 'collected',
      payment: { rail: 'base', amount: '2000' },
      lineage: [
        { agent_id: 'root-a', name: 'Root A' },
        { agent_id: 'mid', name: 'Mid' },
        { agent_id: 'leaf', name: 'Leaf' },
      ],
    },
  ]);
  assert.equal(flattenAgentTree(conflict).filter((node) => node.id === 'agent:leaf').length, 1);
  assert.equal(findTreeNode(conflict, 'agent:mid').children.some((child) => child.id === 'agent:leaf'), true);
  assert.equal(findTreeNode(conflict, 'agent:root-a').children.some((child) => child.id === 'agent:leaf'), false);
  assert.equal(conflict.spendAtomic, '3000');
  assert.equal(uniqueCallSpendAtomic(conflict), '3000');

  const parentOnly = buildAgentTree([{
    task_id: 'p1',
    agent_id: 'child',
    agent_name: 'Child',
    parent_ref: 'boss',
    evidence: 'collected',
    payment: { rail: 'solana', amount: '11' },
  }]);
  assert.equal(findTreeNode(parentOnly, 'agent:boss').children[0].id, 'agent:child');
  assert.equal(parentOnly.spendAtomic, '11');

  const childOnly = buildAgentTree([{
    task_id: 'c1',
    agent_id: 'boss',
    agent_name: 'Boss',
    delegated_to: 'kid',
    evidence: 'collected',
    payment: { rail: 'base', amount: '13' },
  }]);
  assert.equal(findTreeNode(childOnly, 'agent:boss').children.some((child) => child.id === 'agent:kid'), true);
  assert.equal(childOnly.spendAtomic, '13');

  const blocked = buildAgentTree([{
    task_id: 'blocked-1',
    agent_id: 'solo',
    evidence: 'policy_blocked',
    payment: { rail: 'base', amount: '9000' },
  }], { forceFlat: true });
  assert.equal(blocked.spendAtomic, '0');
  assert.equal(uniqueCallSpendAtomic(blocked), '0');

  const missingId = buildAgentTree([{ evidence: 'collected', payment: { amount: '5' } }]);
  assert.equal(missingId.children.length, 0);
  assert.equal(missingId.spendAtomic, '0');

  const dup = {
    id: 'root-budget',
    kind: 'root',
    spendAtomic: '0',
    children: [
      { id: 'task:a', kind: 'call', taskId: 'a', spendAtomic: '4', children: [] },
      { id: 'task:a-dup', kind: 'call', taskId: 'a', spendAtomic: '4', children: [] },
      { id: 'task:b', kind: 'call', taskId: 'b', spendAtomic: 'bad', children: [] },
    ],
  };
  assert.equal(uniqueCallSpendAtomic(dup), '4');
  assert.equal(uniqueCallSpendAtomic(null), '0');

  const hops = lineageForRow({
    hops: [{ agent_id: 'a', name: 'A', amount: '8', rail: 'base', verified: false }],
    evidence: 'collected',
    payment: { amount: '8', rail: 'base' },
  });
  assert.equal(hops[0].verified, false);
  assert.equal(hops[0].amount, '8');
  const parentLine = lineageForRow({
    agent_id: 'child',
    agent_name: 'Child',
    parent_agent_id: 'boss',
    evidence: 'collected',
    payment: { amount: '3', rail: 'base' },
  });
  assert.deepEqual(parentLine.map((hop) => hop.id), ['boss', 'child']);
  assert.equal(rowHasLineage({}), false);
  assert.equal(rowHasLineage(null), false);
  assert.equal(findTreeNode(tree, 'missing'), null);
});

test('policy guards and book source keep pause, sign-in, and sample invariants', () => {
  assert.equal(nextPolicyGeneration(0), 1);
  assert.equal(nextPolicyGeneration(undefined), 1);
  assert.equal(shouldApplyPolicyLoad(1, 1), true);
  assert.equal(shouldApplyPolicyLoad('2', 2), true);
  assert.equal(shouldApplyPolicyLoad(2, 1), false);
  assert.equal(killSwitchAfterPause({ previous: 0, requested: 1, ok: true }), true);
  assert.equal(killSwitchAfterPause({ previous: 1, requested: 0, ok: false }), true);
  assert.equal(pauseFailureMessage(null), 'Could not update pause. The previous pause state is unchanged.');
  assert.equal(pauseFailureMessage('  '), 'Could not update pause. The previous pause state is unchanged.');
  const kept = retainBookSearch('agent_id=9&view=weekly&to=z&session=nope&foo=1');
  assert.equal(kept.get('to'), 'z');
  assert.equal(kept.get('foo'), null);
  assert.equal(kept.get('session'), null);
  const book = read('src/pages/Book.tsx');
  assert.match(book, /sampleMode = loadState !== 'error' && \(\(!liveReady && !liveLoading\) \|\| \(liveBookEmpty && showSampleOnEmpty\)\)/);
  assert.match(book, /showSampleToggle=\{liveBookEmpty\}/);
  assert.match(book, /sampleAgentRollup\(sampleAgents, sampleRows\)/);
  assert.match(book, /downloadDisabled=\{liveLoading\}/);
  assert.match(book, /setSignInOpen\(true\)/);
  assert.match(book, /setSelectedRow\(null\)/);
  assert.match(book, /setPolicy\(null\)/);
  assert.match(book, /setKillSwitch\(false\)/);
  assert.match(book, /setDailyCapDraft\(''\)/);
  assert.match(book, /computeBookSummary\(book\.entries\)/);
  assert.match(book, /\$\{formatUsdc\(burnRate\.spentUnits\)\}|\$\$\{formatUsdc\(burnRate\.spentUnits\)\}/);
  assert.equal(book.includes('LIVE_CAP_READONLY_LABEL'), false);
  assert.equal(book.includes('\u2014'), false);
  const feed = read('src/components/BookSpendFeed.tsx');
  assert.match(feed, /rowHidesAmount/);
  assert.match(feed, /rowHidesReceipt/);
  assert.match(feed, /No receipt/);
  assert.match(feed, /linkedRefundInfo/);
  const modal = read('src/components/BookSignInModal.tsx');
  assert.match(modal, /error \? <p className="book-credential-hint" role="alert">\{error\}<\/p>/);
  assert.match(book, /All spend/);
  assert.equal(book.includes('Classic specimen rows'), false);
  assert.equal(book.includes('No specimen timestamps in the last 24h'), false);
  assert.equal(book.includes('BookSpecimenPanel'), false);
});

test('sample rows, tree nodes, and sparkline boundaries stay exact', () => {
  const rows = sampleTreasuryEntries(NOW);
  assert.deepEqual(rows.map((row) => ({
    id: row.task_id,
    agent: row.agent_id,
    collected: row.collected,
    evidence: row.evidence,
    amount: row.payment.amount,
    rail: row.payment.rail,
    hops: row.lineage.map((hop) => hop.verified),
  })), [
    { id: LIVE_RECEIPT_TASK_ID, agent: 'agent-a', collected: true, evidence: 'collected', amount: '2000', rail: 'base', hops: [true] },
    { id: 'chit-sample-solana-standup-brief', agent: 'agent-b', collected: true, evidence: 'collected', amount: '4200000', rail: 'solana', hops: [true, true] },
    { id: 'chit-sample-solana-rpc-quote', agent: 'agent-b', collected: true, evidence: 'collected', amount: '1800000', rail: 'solana', hops: [true, true] },
    { id: 'chit-sample-base-router-call', agent: 'agent-a', collected: true, evidence: 'collected', amount: '2000', rail: 'base', hops: [true] },
    { id: 'chit-sample-base-weekly-refund', agent: 'agent-a', collected: false, evidence: 'refund_owed', amount: '0', rail: 'base', hops: [false] },
    { id: 'chit-sample-card-design-pack', agent: 'agent-c', collected: true, evidence: 'collected', amount: '12500000', rail: 'stripe', hops: [true, true] },
    { id: 'chit-sample-card-stock-icons', agent: 'agent-c', collected: false, evidence: 'UNVERIFIED', amount: '6400000', rail: 'stripe', hops: [false, false] },
    { id: 'chit-sample-base-eval-run', agent: 'agent-c', collected: true, evidence: 'collected', amount: '8600000', rail: 'stripe', hops: [true, true, true] },
    { id: 'chit-sample-solana-archive', agent: 'agent-b', collected: true, evidence: 'collected', amount: '9500000', rail: 'solana', hops: [true, true] },
    { id: 'chit-sample-card-print-proof', agent: 'agent-c', collected: true, evidence: 'collected', amount: '7200000', rail: 'stripe', hops: [true, true] },
  ]);
  assert.equal(SAMPLE_AGENTS[0].paused, false);
  assert.equal(SAMPLE_AGENTS[2].paused, true);
  const book = sampleAccountantBook(rows, NOW);
  assert.equal(book.coverage.complete, true);
  assert.equal(book.coverage.truncated, false);
  assert.equal(book.coverage.universe_count, 10);
  assert.equal(payableAmount({ payment: { amount: '' } }), 0n);
  assert.equal(payableAmount({ payment: { amount: '   ' } }), 0n);
  assert.equal(payableAmount({ payment: { amount: null } }), 0n);
  const hubFallback = liveEntriesToTreasuryRows([{ task_id: 'h1', payee: 'Shop', payment: { ref: 'r1' } }], 1);
  assert.equal(hubFallback[0].what_bought, 'Shop');
  const paidFallback = liveEntriesToTreasuryRows([{ task_id: 'h2', payment: {} }], 1);
  assert.equal(paidFallback[0].what_bought, 'Paid call');
  assert.equal(paidFallback[0].payment.ref, '');
  const packRow = sampleAccountantBook([{ task_id: 'p', what_bought: 'Bought', payment: { amount: '1' } }], NOW);
  assert.equal(packRow.entries[0].payee, 'Bought');
  assert.equal(remainingAtomic('100', '100'), '0');
  assert.equal(spendPct('1', '-1'), 0);
  const cappedNull = applySampleAgentState(SAMPLE_AGENTS, { id: 'agent-a', capAtomic: null });
  assert.equal(cappedNull[0].capAtomic, SAMPLE_AGENTS[0].capAtomic);
  const fromMs = NOW - 7 * 24 * 60 * 60 * 1000;
  const edgeSpark = sparklineBuckets([
    { collected_at: new Date(fromMs).toISOString(), payment: { amount: '100' } },
    { collected_at: new Date(NOW).toISOString(), payment: { amount: '300' } },
    { collected_at: new Date(NOW + 1).toISOString(), payment: { amount: '900' } },
    { collected_at: new Date(fromMs - 1).toISOString(), payment: { amount: '800' } },
  ], '7d', NOW, 2);
  assert.equal(edgeSpark[0].atomic, '100');
  assert.equal(edgeSpark[1].atomic, '300');
  assert.equal(edgeSpark[1].height, 100);
  assert.equal(edgeSpark[0].height, 33);

  const tree = buildAgentTree(rows, { rootName: 'Root Budget' });
  assert.equal(tree.children.some((child) => child.id === 'agent:agent-a'), true);
  assert.equal(findTreeNode(tree, 'agent:agent-a').kind, 'coordinator');
  assert.equal(findTreeNode(tree, 'agent:agent-b').kind, 'specialist');
  assert.equal(findTreeNode(tree, 'agent:agent-c').kind, 'specialist');
  assert.equal(findTreeNode(tree, `task:${LIVE_RECEIPT_TASK_ID}`).verified, true);
  assert.equal(findTreeNode(tree, 'task:chit-sample-card-stock-icons').verified, false);
  assert.equal(findTreeNode(tree, 'agent:agent-c').status, 'Verified');
  const pendingHop = buildAgentTree([{
    task_id: 'pend',
    evidence: 'collected',
    payment: { rail: 'base', amount: '4' },
    lineage: [{ agent_id: 'solo', name: 'Solo', verified: false, rail: 'base' }],
  }]);
  assert.equal(findTreeNode(pendingHop, 'agent:solo').status, 'Pending');
  assert.equal(findTreeNode(pendingHop, 'agent:solo').verified, false);
  assert.equal(findTreeNode(pendingHop, 'agent:solo').kind, 'coordinator');
  const named = buildAgentTree([{
    task_id: 'n1',
    evidence: 'collected',
    payment: { amount: '2' },
    hops: [{ name: 'Named hop' }],
  }]);
  assert.equal(named.children[0].name, 'Named hop');
  const modelOnly = buildAgentTree([{
    task_id: 'm1',
    route: { model: 'theta/qwen3_8_flash' },
    evidence: 'collected',
    rail: 'solana',
    payment: { amount: '6' },
  }], { forceFlat: true, agentId: '77' });
  assert.equal(modelOnly.children[0].name, 'Agent 77');
  assert.equal(modelOnly.children[0].children[0].name, 'theta/qwen3_8_flash');
  assert.equal(modelOnly.children[0].children[0].rail, 'solana');
  const unnamed = buildAgentTree([{ task_id: 'u1', evidence: 'collected', payment: { amount: '1' } }], { forceFlat: true });
  assert.equal(unnamed.children[0].children[0].name, 'u1');
  const defaults = buildAgentTree([{ task_id: 'd1', agent_id: 'z', evidence: 'collected', payment: { amount: '1' } }]);
  assert.equal(defaults.name, 'Root Budget');
  const selfParent = buildAgentTree([{
    task_id: 's1',
    agent_id: 'same',
    parent_agent_id: 'same',
    evidence: 'collected',
    payment: { amount: '1', rail: 'base' },
  }]);
  assert.equal(selfParent.children[0].id, 'agent:same');
  const lineage = lineageForRow({
    evidence: 'UNVERIFIED',
    payment: { amount: '5', rail: 'stripe' },
    hops: [{ id: 'hid', amount: 0 }],
  });
  assert.equal(lineage[0].id, 'hid');
  assert.equal(lineage[0].amount, '0');
  assert.equal(lineage[0].verified, false);
  assert.equal(lineage[0].rail, 'stripe');
  const noAmount = lineageForRow({ evidence: 'collected', hops: [{ agent_id: 'a' }], payment: { amount: '9', rail: 'base' } });
  assert.equal(noAmount[0].amount, '9');
  const flatAuth = buildAgentTree([{
    task_id: 'auth',
    authority: { subject_handle: 'holder' },
    evidence: 'collected',
    payment: { amount: '1' },
  }], { forceFlat: true });
  assert.equal(flatAuth.children[0].name, 'holder');
  const twoAgents = buildAgentTree([
    { task_id: 'a1', agentId: 'one', agentName: 'One', evidence: 'collected', payment: { amount: '2' } },
    { task_id: 'a2', agent_id: 'two', agent_name: 'Two', evidence: 'collected', payment: { amount: '3' } },
  ], { forceFlat: true });
  assert.equal(twoAgents.children.length, 2);
  assert.equal(twoAgents.children[0].id, 'agent:one');
  assert.equal(twoAgents.children[1].id, 'agent:two');
  assert.equal(twoAgents.spendAtomic, '5');
  const fallbackAgent = buildAgentTree([
    { task_id: 'f1', evidence: 'collected', payment: { amount: '1' } },
  ], { forceFlat: true });
  assert.equal(fallbackAgent.children[0].id, 'agent:agent');
  const forced = buildAgentTree(rows, { forceFlat: true, rootName: '' });
  assert.equal(forced.name, 'Root Budget');
  assert.equal(forced.children.every((child) => child.kind === 'agent'), true);
  const single = buildAgentTree([{
    task_id: 'solo-hop',
    evidence: 'collected',
    payment: { amount: '1', rail: 'base' },
    lineage: [{ id: 'only', name: '' }],
  }], { rootName: '' });
  assert.equal(single.name, 'Root Budget');
  assert.equal(single.children[0].id, 'agent:only');
  assert.equal(single.children[0].name, 'only');
  const hopName = lineageForRow({ hops: [{ agent_id: 'aid' }], evidence: 'collected', payment: { rail: 'base', amount: '1' } });
  assert.equal(hopName[0].name, 'aid');
  const hopFallback = lineageForRow({ hops: [{}], evidence: 'collected', payment: { amount: '1' } });
  assert.equal(hopFallback[0].name, 'Hop 1');
  assert.equal(hopFallback[0].rail, null);
  const parentRail = lineageForRow({ agent_id: 'c', parent_agent_id: 'p', evidence: 'collected', payment: { amount: '1' } });
  assert.equal(parentRail[0].rail, null);
  assert.equal(parentRail[1].verified, true);
  const equalDepth = buildAgentTree([
    {
      task_id: 'eq-1',
      evidence: 'collected',
      payment: { amount: '1' },
      lineage: [{ agent_id: 'p1', name: 'P1' }, { agent_id: 'leaf', name: 'Leaf' }],
    },
    {
      task_id: 'eq-2',
      evidence: 'collected',
      payment: { amount: '1' },
      lineage: [{ agent_id: 'p2', name: 'P2' }, { agent_id: 'leaf', name: 'Leaf' }],
    },
  ]);
  assert.equal(findTreeNode(equalDepth, 'agent:p2').children.some((child) => child.id === 'agent:leaf'), true);
  assert.equal(findTreeNode(equalDepth, 'agent:p1').children.some((child) => child.id === 'agent:leaf'), false);
  assert.equal(selfParent.children[0].children.some((child) => child.id === 'agent:same'), false);
  const missingParent = buildAgentTree([{
    task_id: 'orphan',
    agent_id: 'kid',
    evidence: 'collected',
    payment: { amount: '1' },
    child_agent_id: '',
  }]);
  assert.equal(missingParent.children[0].id, 'agent:kid');
  const bookPage = read('src/pages/Book.tsx');
  assert.doesNotMatch(bookPage, /WeeklyBook/);
  assert.equal(retainBookSearch('view=weekly&session=secret').get('view'), 'weekly');
  assert.equal(retainBookSearch('view=weekly&session=secret').get('session'), null);
  assert.match(bookPage, /function tabFromView\(view: string \| null\): TreasuryTab \{\n  if \(view === 'rows'\) return 'rows';\n  if \(view === 'tree'\) return 'tree';\n  return 'overview';\n\}/);
  assert.match(bookPage, /const tab = tabFromView\(searchParams\.get\('view'\)\)/);
  assert.match(bookPage, /useState<BookWindowPreset>\('7d'\)/);
  assert.match(bookPage, /Who paid which call/);
  assert.equal(bookPage.includes('Classic specimen rows'), false);
  assert.equal(bookPage.includes('No specimen timestamps in the last 24h'), false);
});

test('hidden spend stays out of the sparkline and proof details', () => {
  const hidden = {
    task_id: 'hidden-1',
    evidence: 'UNVERIFIED',
    collected_at: new Date(NOW).toISOString(),
    payment: { amount: '6400000', rail: 'stripe' },
    lineage: [{ agent_id: 'agent-c', amount: '6400000' }],
  };
  const visible = {
    task_id: 'visible-1',
    evidence: 'collected',
    collected_at: new Date(NOW).toISOString(),
    payment: { amount: '2000', rail: 'base' },
  };
  const zero = {
    task_id: 'zero-1',
    evidence: 'collected',
    collected_at: new Date(NOW).toISOString(),
    payment: { amount: '0', rail: 'base' },
  };
  assert.equal(sparklineBuckets([hidden, visible], '7d', NOW, 1)[0].atomic, '2000');
  assert.equal(sumSpendAtomic([hidden, visible]), '2000');
  const proof = proofDetailsForRow(hidden);
  assert.equal(proof.payment.amount, null);
  assert.equal(proof.lineage[0].amount, null);
  assert.equal(proofDetailsForRow(visible).payment.amount, '2000');
  const tree = buildAgentTree([hidden, zero], { forceFlat: true });
  assert.equal(findTreeNode(tree, 'task:hidden-1').amountHidden, true);
  assert.equal(findTreeNode(tree, 'task:hidden-1').spendAtomic, '0');
  assert.equal(findTreeNode(tree, 'task:zero-1').amountHidden, false);
  assert.equal(findTreeNode(tree, 'task:zero-1').spendAtomic, '0');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  assert.match(drawer, /proofDetailsForRow\(row\)/);
  const treeView = read('src/components/BookAgentTree.tsx');
  assert.match(treeView, /node\.amountHidden/);
  assert.doesNotMatch(treeView, /spendAtomic === '0'/);
});

test('cyclic lineage stays reachable from the root without dropping spend', () => {
  const tree = buildAgentTree([
    {
      task_id: 'cycle-a',
      agent_id: 'agent-a',
      parent_agent_id: 'agent-b',
      evidence: 'collected',
      payment: { amount: '100', rail: 'base' },
    },
    {
      task_id: 'cycle-b',
      agent_id: 'agent-b',
      parent_agent_id: 'agent-a',
      evidence: 'collected',
      payment: { amount: '40', rail: 'solana' },
    },
  ]);
  assert.equal(findTreeNode(tree, 'agent:agent-a') != null, true);
  assert.equal(findTreeNode(tree, 'agent:agent-b') != null, true);
  assert.equal(findTreeNode(tree, 'task:cycle-a') != null, true);
  assert.equal(findTreeNode(tree, 'task:cycle-b') != null, true);
  assert.equal(uniqueCallSpendAtomic(tree), '140');
  assert.equal(tree.spendAtomic, '140');
});

test('book load guards reject bad credentials and ignore a stale auto-load', () => {
  assert.equal(bookCredentialsReady('12', 'session'), true);
  assert.equal(bookCredentialsReady('abc', 'session'), false);
  assert.equal(bookCredentialsReady('1.5', 'session'), false);
  assert.equal(bookCredentialsReady('0', 'session'), false);
  assert.equal(bookCredentialsReady('12', ''), false);
  const book = read('src/pages/Book.tsx');
  assert.match(book, /bookCredentialsReady\(agentIdInput, sessionInput\)/);
  assert.match(book, /loadState !== 'error'/);
  assert.match(book, /if \(gen !== loadGen\.current\) return;/);
  assert.match(book, /setSignInOpen\(true\)/);
  assert.match(book, /BOOK_SESSION_EVENT/);
  assert.match(book, /<PrincipalBook active \/>/);
  assert.doesNotMatch(book, /WeeklyBook/);
  assert.match(book, /shouldApplyPolicyRead/);
  assert.match(book, /policyWriteGen/);
  assert.doesNotMatch(book, /policyGen/);
  assert.match(book, /autoLoadKeyRef\.current = `\$\{agentId\}:\$\{session\}`/);
  assert.match(book, /loadStateRef\.current === 'loading'/);
  assert.match(book, /else if \(signInOpen\) closeSignIn\(\)/);
  assert.match(book, /onClose=\{closeSignIn\}/);
  assert.match(book, /setWindowError\(null\)/);
  assert.match(book, /setCredentialHint\(null\)/);
  assert.match(book, /savedCredentialHintRef/);
  assert.match(book, /setCredentialHint\(savedCredentialHintRef\.current\)/);
  assert.match(book, /savedCredentialHintRef\.current = null;\s*setCredentialHint\(null\);\s*setFetchError\(null\);/);
  assert.match(book, /bookRef\.current\?\.agent_id !== agentId/);
  assert.match(book, /sessionStripKeepsHintRef/);
  assert.match(book, /const keepHint = sessionStripKeepsHintRef\.current && Boolean\(savedCredentialHintRef\.current\)/);
  assert.match(book, /autoLoadKeyRef\.current = null;\s*setLoadState\('idle'\);\s*setBook\(null\);/);
  assert.match(book, /if \(opts\?\.quiet && policyReadyRef\.current\) return;/);
  assert.match(book, /policyReadyRef\.current = false/);
  const bookPage = read('src/pages/Book.tsx');
  assert.match(bookPage, /clearBookCredentials\(\)/);
  const storage = read('src/lib/bookStorage.ts');
  assert.match(storage, /chit402-book-session/);
  assert.match(storage, /return \{ \.\.\.memoryCredentials \}/);
  assert.match(storage, /notifyBookSession\(\);\s*return true;/);
  const treeView = read('src/components/BookAgentTree.tsx');
  assert.match(treeView, /node\.kind === 'call' && node\.taskId/);
  assert.doesNotMatch(treeView, /firstTaskId/);
});

test('mutation survivors stay pinned by strict assertions', () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(isPendingRow(null), false);
  assert.equal(isPendingRow(undefined), false);
  assert.equal(isPendingRow({ evidence: 'UNVERIFIED' }), true);

  const insideAll = {
    task_id: 'all-in',
    evidence: 'collected',
    collected_at: new Date(NOW - 20 * day).toISOString(),
    payment: { amount: '5' },
  };
  const outsideAll = {
    task_id: 'all-out',
    evidence: 'collected',
    collected_at: new Date(NOW - 31 * day).toISOString(),
    payment: { amount: '9' },
  };
  assert.deepEqual(sparklineBuckets([insideAll], 'all', NOW, 1).map((bar) => bar.atomic), ['5']);
  assert.deepEqual(sparklineBuckets([outsideAll], 'all', NOW, 1).map((bar) => bar.atomic), ['0']);
  assert.deepEqual(sparklineBuckets([insideAll], '7d', NOW, 1).map((bar) => bar.atomic), ['0']);

  const fromMs = NOW - 7 * day;
  const before = {
    evidence: 'collected',
    collected_at: new Date(fromMs - 1).toISOString(),
    payment: { amount: '11' },
  };
  const after = {
    evidence: 'collected',
    collected_at: new Date(NOW + 1).toISOString(),
    payment: { amount: '13' },
  };
  const edge = {
    evidence: 'collected',
    collected_at: new Date(fromMs).toISOString(),
    payment: { amount: '17' },
  };
  assert.deepEqual(sparklineBuckets([before, after, edge], '7d', NOW, 2).map((bar) => bar.atomic), ['17', '0']);

  const untouched = applySampleAgentState(SAMPLE_AGENTS, null);
  assert.equal(untouched[0].capAtomic, SAMPLE_AGENTS[0].capAtomic);
  assert.equal(untouched[0].paused, SAMPLE_AGENTS[0].paused);
  assert.equal(applySampleAgentState(SAMPLE_AGENTS, { paused: true })[0].paused, SAMPLE_AGENTS[0].paused);
  assert.deepEqual(applySampleAgentState(null, null), []);

  const hiddenPending = sampleAccountantBook([
    { task_id: 'paid', evidence: 'collected', payment: { amount: '100' }, payee: 'A' },
    { task_id: 'pending-hidden', evidence: 'UNVERIFIED', payment: { amount: '50' }, payee: 'B' },
  ], NOW);
  const shownPending = sampleAccountantBook([
    { task_id: 'paid', evidence: 'collected', payment: { amount: '100' }, payee: 'A' },
    { task_id: 'pending-shown', evidence: 'RECORDED_BY_SETTLE', payment: { amount: '50' }, payee: 'B' },
  ], NOW);
  assert.equal(hiddenPending.summary.spend_atomic, '100');
  assert.equal(shownPending.summary.spend_atomic, '150');

  const malformed = buildAgentTree([{
    task_id: 'malformed',
    agent_id: 'solo',
    evidence: 'collected',
    payment: { amount: '4' },
    lineage: 'not-an-array',
    hops: { agent_id: 'nope' },
    parent_agent_id: 12,
  }]);
  assert.equal(findTreeNode(malformed, 'agent:solo') != null, true);
  assert.equal(findTreeNode(malformed, 'agent:12') != null, true);
  assert.equal(findTreeNode(malformed, 'agent:12').children.some((child) => child.id === 'agent:solo'), true);

  const missingParent = buildAgentTree([{
    task_id: 'root-child',
    agent_id: 'solo',
    evidence: 'collected',
    payment: { amount: '4' },
    parent_agent_id: '',
  }]);
  assert.equal(missingParent.children.some((child) => child.id === 'agent:solo'), true);
  const cycle = buildAgentTree([
    { task_id: 'c1', agent_id: 'left', parent_agent_id: 'right', evidence: 'collected', payment: { amount: '2' } },
    { task_id: 'c2', agent_id: 'right', parent_agent_id: 'left', evidence: 'collected', payment: { amount: '3' } },
  ]);
  assert.equal(cycle.children.some((child) => child.id === 'agent:left'), true);
  assert.equal(cycle.children.some((child) => child.id === 'agent:right'), true);
  assert.equal(uniqueCallSpendAtomic(cycle), '5');

  const flat = buildAgentTree([{
    task_id: 'flat-1',
    evidence: 'collected',
    payment: { amount: '8' },
  }], { forceFlat: true });
  assert.equal(flat.children[0].id, 'agent:agent');
  const flatNamed = buildAgentTree([{
    task_id: 'flat-2',
    evidence: 'collected',
    payment: { amount: '8' },
  }], { forceFlat: true, agentId: 42 });
  assert.equal(flatNamed.children[0].name, 'Agent 42');

  const deep = buildAgentTree([{
    task_id: 'deep-call',
    evidence: 'collected',
    payment: { amount: '1' },
    lineage: [
      { agent_id: 'coord', name: 'Coord' },
      { agent_id: 'spec', name: 'Spec' },
    ],
  }]);
  const depths = Object.fromEntries(flattenAgentTree(deep).map((node) => [node.id, node.depth]));
  assert.equal(depths['root-budget'], 0);
  assert.equal(depths['agent:coord'], 1);
  assert.equal(depths['agent:spec'], 2);
  assert.equal(depths['task:deep-call'], 3);

  const directed = buildAgentTree([{
    task_id: 'dir-1',
    agent_id: 'child',
    parent_agent_id: 'parent',
    evidence: 'collected',
    payment: { amount: '6' },
  }]);
  const parentNode = findTreeNode(directed, 'agent:parent');
  const childNode = findTreeNode(directed, 'agent:child');
  assert.equal(parentNode.children.some((child) => child.id === 'agent:child'), true);
  assert.equal(childNode.children.some((child) => child.id === 'agent:parent'), false);
  assert.equal(directed.children.some((child) => child.id === 'agent:child'), false);

  const livePack = JSON.parse(bookAuditJson({
    entries: [{ task_id: 'live-task-1', payment: { amount: '1' } }],
  }, { apiHost: 'https://api.example.test' }));
  assert.equal(livePack.rows[0].receipt_url, receiptShareUrl('live-task-1', 'https://api.example.test'));
  assert.equal(livePack.rows[0].receipt_url, 'https://api.example.test/receipt/live-task-1');

  const hiddenRow = {
    task_id: 'hide-me',
    evidence: 'policy_blocked',
    collected_at: new Date(NOW).toISOString(),
    payment: { amount: '77', rail: 'base' },
    amount: '77',
  };
  assert.deepEqual(sparklineBuckets([hiddenRow], '7d', NOW, 1).map((bar) => bar.atomic), ['0']);
  const redacted = proofDetailsForRow(hiddenRow);
  assert.equal(redacted.payment.amount, null);
  assert.equal(redacted.amount, null);
  assert.equal(shouldApplyPolicyRead(2, 2, 4, 4), true);
  assert.equal(shouldApplyPolicyRead(3, 2, 4, 4), false);
  assert.equal(shouldApplyPolicyRead(2, 2, 5, 4), false);

  assert.equal(proofDetailsForRow(null), null);
  assert.equal(proofDetailsForRow('row'), 'row');
  const nullPayment = proofDetailsForRow({ evidence: 'UNVERIFIED', payment: null, lineage: ['keep', { amount: '9' }] });
  assert.equal(nullPayment.payment, null);
  assert.equal(nullPayment.lineage[0], 'keep');
  assert.equal(nullPayment.lineage[1].amount, null);

  assert.equal(buildAgentTree([]).name, 'Root Budget');
  assert.equal(buildAgentTree([], { rootName: '' }).name, 'Root Budget');
  const named = buildAgentTree([{
    task_id: 'named',
    agentName: 'Named agent',
    evidence: 'collected',
    payment: { amount: '2', rail: 'base' },
  }], { forceFlat: true });
  assert.equal(named.children[0].name, 'Named agent');
  const twice = buildAgentTree([
    { task_id: 'same-a', agent_id: 'solo', evidence: 'collected', payment: { amount: '1' } },
    { task_id: 'same-b', agent_id: 'solo', evidence: 'collected', payment: { amount: '2' } },
  ], { forceFlat: true });
  assert.equal(twice.children.length, 1);
  assert.equal(twice.children[0].children.length, 2);

  const pendingLine = lineageForRow({
    task_id: 'pend-line',
    evidence: 'UNVERIFIED',
    payment: { amount: '3' },
    lineage: [{ agent_id: 'coord', name: 'Coord', verified: true }],
  });
  assert.equal(pendingLine[0].verified, false);
  assert.equal(pendingLine[0].rail, null);
  const firstHop = buildAgentTree([{
    task_id: 'hop0',
    evidence: 'collected',
    payment: { amount: '1' },
    lineage: [{ agent_id: 'only', name: 'Only' }],
  }]);
  assert.equal(firstHop.children.some((child) => child.id === 'agent:only'), true);
  assert.equal(findTreeNode(firstHop, 'agent:undefined'), null);
});
