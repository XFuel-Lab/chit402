/**
 * Sample Treasury, Visual Agent Tree, and compact copy helpers.
 * Offline. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SAMPLE_AGENTS,
  SAMPLE_ROOT_CAP_ATOMIC,
  agentStatus,
  applySampleAgentState,
  compactCopyLabel,
  compactWhen,
  exceptionAlerts,
  filterEntriesByPeriod,
  formatSpendUsd,
  liveEntriesToTreasuryRows,
  railLabel,
  railsInEntries,
  remainingAtomic,
  sampleAccountantBook,
  sampleAgentRollup,
  sampleTreasuryEntries,
  spendStatusLabel,
  sumSpendAtomic,
  verifiedCoverage,
} from '../src/lib/sampleTreasury.mjs';
import {
  buildAgentTree,
  flattenAgentTree,
  lineageForRow,
} from '../src/lib/agentTree.mjs';
import { buildAccountantPack, listZipNames } from '../src/lib/accountantPack.mjs';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const EM = '\u2014';

test('sample treasury has three agents across Base, Solana, and Stripe', () => {
  assert.equal(SAMPLE_AGENTS.length, 3);
  const rails = SAMPLE_AGENTS.map((agent) => railLabel(agent.rail)).sort();
  assert.deepEqual(rails, ['Base', 'Solana', 'Stripe / Cards']);
  const rows = sampleTreasuryEntries(NOW);
  assert.ok(rows.length >= 6);
  assert.ok(rows.some((row) => row.payment.rail === 'base'));
  assert.ok(rows.some((row) => row.payment.rail === 'solana'));
  assert.ok(rows.some((row) => row.payment.rail === 'stripe'));
  assert.ok(rows.every((row) => !String(row.what_bought).includes(EM)));
});

test('sample treasury period filters change the visible rows', () => {
  const rows = sampleTreasuryEntries(NOW);
  const today = filterEntriesByPeriod(rows, '24h', NOW);
  const week = filterEntriesByPeriod(rows, '7d', NOW);
  const month = filterEntriesByPeriod(rows, '30d', NOW);
  const all = filterEntriesByPeriod(rows, 'all', NOW);
  assert.ok(today.length < week.length);
  assert.ok(week.length <= month.length);
  assert.equal(all.length, rows.length);
  assert.ok(today.every((row) => Date.parse(row.collected_at) >= NOW - 24 * 60 * 60 * 1000));
});

test('sample agent caps, pause, and near-cap status stay local', () => {
  const rows = sampleTreasuryEntries(NOW);
  const rollup = sampleAgentRollup(SAMPLE_AGENTS, rows);
  assert.equal(rollup.find((agent) => agent.id === 'agent-c').status, 'Paused');
  assert.ok(['Near cap', 'Active'].includes(rollup.find((agent) => agent.id === 'agent-b').status));
  const paused = applySampleAgentState(SAMPLE_AGENTS, { id: 'agent-a', paused: true });
  assert.equal(paused.find((agent) => agent.id === 'agent-a').paused, true);
  const capped = applySampleAgentState(SAMPLE_AGENTS, { id: 'agent-a', capAtomic: '1000' });
  assert.equal(capped.find((agent) => agent.id === 'agent-a').capAtomic, '1000');
  assert.equal(agentStatus({ spentAtomic: '90', capAtomic: '100', paused: false }), 'Near cap');
  assert.equal(remainingAtomic('40', '100'), '60');
  assert.equal(SAMPLE_ROOT_CAP_ATOMIC, '250000000');
});

test('visual agent tree builds a multi-hop sample lineage', () => {
  const rows = sampleTreasuryEntries(NOW);
  const tree = buildAgentTree(rows, { rootName: 'Root Budget' });
  assert.equal(tree.kind, 'root');
  assert.equal(tree.name, 'Root Budget');
  const flat = flattenAgentTree(tree);
  assert.ok(flat.some((node) => node.name === 'Coordinator'));
  assert.ok(flat.some((node) => node.name === 'Research specialist'));
  assert.ok(flat.some((node) => node.name === 'Design buyer'));
  assert.ok(flat.some((node) => node.kind === 'call'));
  const evalRow = rows.find((row) => row.task_id === 'chit-sample-base-eval-run');
  const hops = lineageForRow(evalRow);
  assert.equal(hops.length, 3);
  assert.equal(hops[0].name, 'Coordinator');
  assert.equal(hops[2].name, 'Design buyer');
});

test('visual agent tree groups flat live rows under the agent root', () => {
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
});

test('compact copy and format helpers stay plain', () => {
  assert.equal(compactCopyLabel(false), 'Copy link');
  assert.equal(compactCopyLabel(true), 'Copied');
  assert.equal(railLabel('base'), 'Base');
  assert.equal(railLabel('solana'), 'Solana');
  assert.equal(railLabel('stripe'), 'Stripe / Cards');
  assert.equal(formatSpendUsd('2000'), '$0.002');
  assert.equal(spendStatusLabel({ evidence: 'collected' }), 'Verified');
  assert.equal(spendStatusLabel({ evidence: 'UNVERIFIED' }), 'Pending');
  assert.equal(compactWhen(null), 'Unknown time');
  assert.equal(compactCopyLabel(false).includes(EM), false);
});

test('sample accountant pack is a real zip and alerts stay exception-first', () => {
  const rows = sampleTreasuryEntries(NOW);
  const book = sampleAccountantBook(rows, NOW);
  const zip = buildAccountantPack(book, { apiHost: 'https://api.chit402.com', summaryLine: 'Sample treasury. Not live money.' });
  const names = listZipNames(zip);
  assert.ok(names.includes('weekly-spend.csv'));
  assert.ok(names.includes('README.txt'));
  const coverage = verifiedCoverage(rows);
  assert.ok(coverage.verified < coverage.receipts);
  const alerts = exceptionAlerts({
    agents: sampleAgentRollup(SAMPLE_AGENTS, rows),
    entries: rows,
  });
  assert.ok(alerts.some((line) => /paused/i.test(line)));
  assert.ok(alerts.some((line) => /pending/i.test(line)));
  assert.equal(sumSpendAtomic(rows).length > 0, true);
  assert.ok(railsInEntries(rows).includes('Solana'));
});
