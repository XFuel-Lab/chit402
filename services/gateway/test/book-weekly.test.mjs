/**
 * Weekly book view. Without `view`, GET and POST /book keep today's body.
 * `view=weekly` adds a full-window payee summary and strict window checks.
 * POST /book is private, no-store on every status. Possession is checked
 * before any weekly 400, and a weekly POST never writes a budget.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.X402_ENABLED = 'false';
process.env.NODE_ENV = 'test';

const { createApp } = await import('../src/server.js');
const { LOG_REDACT } = await import('../src/logger.js');
const { readAgentBook, bindBookVerifier, payeeOfEntry, gateBookRead, summarizeBookWindow } = await import('../src/agent-book.js');
const { AgentRegistry } = await import('../src/agent-registry.js');
const {
  UsageSettledLedger,
  recordCollectedSpend,
  markOverpayOwed,
  entryQualifiesForTotals,
} = await import('../src/usage-settled.js');

const SUMMARY_KEYS = [
  'from',
  'to',
  'spend_atomic',
  'payments',
  'vendors_paid',
  'receipts',
  'receipts_verified',
  'verified_percent',
];

const FIXED = {
  bad_view: '{"error":"bad_view"}',
  bad_window: '{"error":"bad_window"}',
  bad_limit: '{"error":"bad_limit"}',
  weekly_read_only: '{"error":"weekly_read_only"}',
};

const WEEKLY_MAX_RANGE_MS = 90 * 24 * 60 * 60 * 1000;

let app;
let server;
let base;

before(async () => {
  app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function ledger() {
  return app.locals.__test.usageSettled;
}

function registry() {
  return app.locals.__test.agentRegistry;
}

function allocate() {
  return registry().allocate({});
}

function pushRow(agentId, over = {}) {
  const at = over.collected_at || '2026-06-15T12:00:00.000Z';
  const entry = {
    task_id: over.task_id,
    payment_ref: over.payment_ref || `base:${over.task_id}`,
    agent_id: agentId,
    collected: Object.prototype.hasOwnProperty.call(over, 'collected') ? over.collected : true,
    evidence: over.evidence || 'collected',
    rail: over.rail || 'usdc',
    amount: Object.prototype.hasOwnProperty.call(over, 'amount') ? over.amount : '1000',
    collected_at: at,
    recorded_at: over.recorded_at || at,
    model: over.model || 'xfuel/auto',
  };
  if (!over.omitHub) entry.hub = over.hub === undefined ? 'mock' : over.hub;
  if (over.payee !== undefined) entry.payee = over.payee;
  if (over.pay_to !== undefined) entry.pay_to = over.pay_to;
  if (over.endpoint !== undefined) entry.endpoint = over.endpoint;
  if (over.event) entry.event = over.event;
  if (over.refund) entry.refund = over.refund;
  if (over.refund_status) entry.refund_status = over.refund_status;
  if (over.settled_amount !== undefined) entry.settled_amount = over.settled_amount;
  if (over.receipt_snapshot) entry.receipt_snapshot = over.receipt_snapshot;
  if (over.source) entry.source = over.source;
  ledger().entries.push(entry);
  return entry;
}

function sessionHeaders(agent, extra = {}) {
  return { 'x-xfuel-session': agent.session, ...extra };
}

async function callBook(agentId, { method = 'GET', query = '', body, headers, agent } = {}) {
  const init = { method, headers: headers ? { ...headers } : {} };
  if (!headers && agent) {
    init.headers = method === 'POST'
      ? { 'content-type': 'application/json', 'x-xfuel-session': agent.session }
      : { 'x-xfuel-session': agent.session };
  }
  if (body !== undefined) {
    init.headers['content-type'] = init.headers['content-type'] || 'application/json';
    init.body = JSON.stringify(body);
  } else if (method === 'POST' && agent && !headers) {
    init.body = '{}';
  }
  const res = await fetch(`${base}/v1/agents/${agentId}/book${query}`, init);
  const text = await res.text();
  let json = null;
  if (text.startsWith('{') || text.startsWith('[')) json = JSON.parse(text);
  return { status: res.status, text, json, headers: res.headers };
}

function assertPrivate(res, label) {
  assert.equal(res.headers.get('cache-control'), 'private, no-store', `${label} cache`);
  const vary = String(res.headers.get('vary') || '').toLowerCase();
  assert.ok(vary.includes('x-xfuel-session'), `${label} vary session (${vary})`);
  assert.ok(vary.includes('x-xfuel-book-proof'), `${label} vary proof (${vary})`);
  assert.equal(res.headers.get('etag'), null, `${label} etag`);
}

function assertFixed(res, code) {
  assert.equal(res.status, 400, res.text);
  assert.equal(res.text, FIXED[code], res.text);
  assertPrivate(res, code);
}

function budgetOf(agent) {
  return registry().get(agent.agent_id).budget;
}

test('non-weekly GET and POST /book keep today\'s body', async () => {
  const agent = allocate();
  pushRow(agent.agent_id, { task_id: `plain-a-${agent.agent_id}`, amount: '1000', hub: 'Theta' });
  pushRow(agent.agent_id, { task_id: `plain-b-${agent.agent_id}`, amount: '2500', hub: 'akash', payee: '0xAbCd' });

  const getRes = await callBook(agent.agent_id, { agent });
  const postRes = await callBook(agent.agent_id, { method: 'POST', agent, body: {} });
  assert.equal(getRes.status, 200);
  assert.equal(postRes.status, 200);
  for (const body of [getRes.json, postRes.json]) {
    assert.deepEqual(Object.keys(body.summary), SUMMARY_KEYS);
    assert.equal(body.summary.spend_atomic, '3500');
    assert.equal(body.summary.payments, 2);
    assert.equal(body.summary.vendors_paid, 2);
    assert.equal(body.summary.receipts, 2);
    assert.equal(body.summary.receipts_verified, 2);
    assert.equal(body.summary.verified_percent, 100);
    assert.equal(body.entries.length, 2);
    for (const entry of body.entries) {
      assert.equal(Object.prototype.hasOwnProperty.call(entry, 'payee'), false);
    }
  }
  const getClone = structuredClone(getRes.json);
  const postClone = structuredClone(postRes.json);
  delete getClone.allowance;
  delete postClone.allowance;
  assert.deepEqual(getClone, postClone);

  const loose = await callBook(agent.agent_id, { agent, query: '?from=not-a-date' });
  assert.equal(loose.status, 200, loose.text);
  assert.equal(loose.json.entries.length, 2);
  assert.deepEqual(Object.keys(loose.json.summary), SUMMARY_KEYS);

  const set = await callBook(agent.agent_id, { method: 'POST', agent, body: { budget: '1000' } });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.json.cap, '1000');
  assert.equal(budgetOf(agent), '1000');
  assert.deepEqual(Object.keys(set.json.summary), SUMMARY_KEYS);
});

test('view=weekly over 200 rows summarizes the full set and pages 200', async () => {
  const agent = allocate();
  const payeeA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const payeeB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  for (let i = 0; i < 205; i++) {
    pushRow(agent.agent_id, {
      task_id: `bulk-${agent.agent_id}-${i}`,
      amount: '2',
      payee: payeeA,
      collected_at: `2026-06-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
    });
  }
  for (let i = 0; i < 3; i++) {
    pushRow(agent.agent_id, {
      task_id: `side-${agent.agent_id}-${i}`,
      amount: '5',
      payee: payeeB,
    });
  }
  pushRow(agent.agent_id, {
    task_id: `nano-${agent.agent_id}`,
    amount: '99999',
    rail: 'nano',
    payee: 'nano_FullSet',
  });
  pushRow(agent.agent_id, {
    task_id: `blocked-${agent.agent_id}`,
    evidence: 'policy_blocked',
    event: 'policy_blocked',
    collected: false,
    amount: null,
  });
  pushRow(agent.agent_id, {
    task_id: `owed-${agent.agent_id}`,
    evidence: 'refund_owed',
    refund_status: 'owed',
    collected: false,
    amount: '9999',
    refund: { refund_status: 'owed', amount: '7' },
  });

  const res = await callBook(agent.agent_id, { agent, query: '?view=weekly&limit=200' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.entries.length, 200);
  assert.equal(res.json.limit, 200);
  assert.ok(res.json.entries.every((row) => Object.prototype.hasOwnProperty.call(row, 'payee')));
  assert.ok(res.json.entries.some((row) => row.payee === 'nano_FullSet'));
  const summary = res.json.summary;
  assert.equal(summary.spend_atomic, '425');
  assert.equal(summary.payments, 209);
  assert.equal(summary.vendors_paid, 3);
  assert.deepEqual(summary.top_payees, [
    { payee: payeeA, spend_atomic: '410', payments: 205, nano_payments: 0 },
    { payee: payeeB, spend_atomic: '15', payments: 3, nano_payments: 0 },
    { payee: 'nano_FullSet', spend_atomic: '0', payments: 1, nano_payments: 1 },
  ]);
  assert.equal(summary.payees_distinct, 3);
  assert.equal(summary.payees_unlabeled, 0);
  assert.equal(summary.payees_new, null);
  assert.equal(summary.payees_repeat, null);
  assert.equal(summary.owed_count, 1);
  assert.equal(summary.owed_atomic, '7');
  assert.equal(summary.owed_amount_unavailable_count, 0);
  assert.equal(summary.blocked_count, 1);
  assert.equal(summary.receipts, 211);
});

test('foreign ingest payees follow the receipt payee and vendors stay on the host', async () => {
  const agent = allocate();
  const hub = 'shop.example';
  const first = '0xAaAa000000000000000000000000000000000001';
  const second = '0xBbBb000000000000000000000000000000000002';
  const rows = [
    pushRow(agent.agent_id, {
      task_id: `fx-${agent.agent_id}-1`,
      amount: '100',
      hub,
      evidence: 'foreign_ingest',
      source: 'foreign_ingest',
      receipt_snapshot: { payment: { payee: first, payTo: first } },
    }),
    pushRow(agent.agent_id, {
      task_id: `fx-${agent.agent_id}-2`,
      amount: '40',
      hub,
      evidence: 'foreign_ingest',
      source: 'foreign_ingest',
      receipt_snapshot: { payment: { payee: second, payTo: second } },
    }),
  ];
  const hosts = new Set();
  for (const row of rows) {
    if (!entryQualifiesForTotals(row)) continue;
    const host = payeeOfEntry(row);
    if (host) hosts.add(host);
  }
  assert.equal(hosts.size, 1);

  const res = await callBook(agent.agent_id, { agent, query: '?view=weekly' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.summary.vendors_paid, 1);
  assert.equal(res.json.summary.payees_distinct, 2);
  assert.equal(res.json.summary.spend_atomic, '140');
  assert.deepEqual(res.json.summary.top_payees, [
    { payee: first.toLowerCase(), spend_atomic: '100', payments: 1, nano_payments: 0 },
    { payee: second.toLowerCase(), spend_atomic: '40', payments: 1, nano_payments: 0 },
  ]);
  const byTask = new Map(res.json.entries.map((row) => [row.task_id, row.payee]));
  assert.equal(byTask.get(`fx-${agent.agent_id}-1`), first.toLowerCase());
  assert.equal(byTask.get(`fx-${agent.agent_id}-2`), second.toLowerCase());
});

test('invalid view, window, and limit are fixed 400s with no input echo', async () => {
  const agent = allocate();
  pushRow(agent.agent_id, { task_id: `valid-${agent.agent_id}`, amount: '10' });
  const badWindows = [
    'NOT-A-REAL-WINDOW',
    '2026-12-11T13:00:00',
    '2026-12-11',
    '2026-12-11T13:00:00+05:00',
    '2026-12-11T13:00:00.000+05:00',
    '2026-12-11T13:00:00z',
    '2026-02-31T00:00:00Z',
  ];
  for (const value of badWindows) {
    const res = await callBook(agent.agent_id, {
      agent,
      query: `?view=weekly&from=${encodeURIComponent(value)}`,
    });
    assertFixed(res, 'bad_window');
    assert.equal(res.text.includes(value), false, value);
  }

  const empty = await callBook(agent.agent_id, { agent, query: '?view=weekly&from=' });
  assertFixed(empty, 'bad_window');
  const repeated = await callBook(agent.agent_id, {
    agent,
    query: '?view=weekly&from=2026-06-01T00:00:00.000Z&from=2026-06-02T00:00:00.000Z',
  });
  assertFixed(repeated, 'bad_window');
  const asArray = await callBook(agent.agent_id, {
    agent,
    query: '?view=weekly&from[]=2026-06-01T00:00:00.000Z',
  });
  assertFixed(asArray, 'bad_window');
  const escaped = await callBook(agent.agent_id, { agent, query: '?view=weekly&from=%ZZ' });
  assertFixed(escaped, 'bad_window');

  const from = '2026-01-01T00:00:00.000Z';
  const fromMs = Date.parse(from);
  const exactTo = new Date(fromMs + WEEKLY_MAX_RANGE_MS).toISOString();
  const overTo = new Date(fromMs + WEEKLY_MAX_RANGE_MS + 1).toISOString();
  const exact = await callBook(agent.agent_id, {
    agent,
    query: `?view=weekly&from=${encodeURIComponent(from)}&to=${encodeURIComponent(exactTo)}`,
  });
  assert.equal(exact.status, 200, exact.text);
  assert.equal(exact.json.summary.from, from);
  assert.equal(exact.json.summary.to, exactTo);
  const tooLong = await callBook(agent.agent_id, {
    agent,
    query: `?view=weekly&from=${encodeURIComponent(from)}&to=${encodeURIComponent(overTo)}`,
  });
  assertFixed(tooLong, 'bad_window');
  const reversed = await callBook(agent.agent_id, {
    agent,
    query: `?view=weekly&from=${encodeURIComponent(exactTo)}&to=${encodeURIComponent(from)}`,
  });
  assertFixed(reversed, 'bad_window');

  const bodyWindow = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly',
    body: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-11T13:00:00.000Z', limit: 200 },
  });
  assert.equal(bodyWindow.status, 200, bodyWindow.text);
  assert.equal(bodyWindow.json.limit, 200);
  assert.equal(bodyWindow.json.summary.from, '2026-06-01T00:00:00.000Z');
  assert.equal(bodyWindow.json.summary.to, '2026-06-11T13:00:00.000Z');

  const mismatch = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly&from=2026-06-01T00:00:00.000Z',
    body: { from: '2026-06-02T00:00:00.000Z' },
  });
  assertFixed(mismatch, 'bad_window');
  assert.equal(mismatch.text.includes('2026-06-02'), false);

  const views = [
    '?view=',
    '?view=month',
    '?view=Weekly',
    '?view=weekly&view=weekly',
    '?view[]=weekly',
  ];
  for (const query of views) {
    const res = await callBook(agent.agent_id, { agent, query });
    assertFixed(res, 'bad_view');
    assert.equal(res.text.includes('month'), false);
    assert.equal(res.text.includes('Weekly'), false);
  }
  const bodyOnly = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    body: { view: 'weekly' },
  });
  assertFixed(bodyOnly, 'bad_view');
  const bodyClash = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly',
    body: { view: 'month' },
  });
  assertFixed(bodyClash, 'bad_view');
  const bodyMatch = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly',
    body: { view: 'weekly' },
  });
  assert.equal(bodyMatch.status, 200, bodyMatch.text);
  assert.ok(bodyMatch.json.summary.top_payees);

  const limits = [
    '?view=weekly&limit=10&limit=10',
    '?view=weekly&limit[]=10',
  ];
  for (const query of limits) {
    const res = await callBook(agent.agent_id, { agent, query });
    assertFixed(res, 'bad_limit');
  }
  const limitClash = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly&limit=10',
    body: { limit: 20 },
  });
  assertFixed(limitClash, 'bad_limit');
  const limitSame = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly&limit=200',
    body: { limit: 200 },
  });
  assert.equal(limitSame.status, 200, limitSame.text);
  assert.equal(limitSame.json.limit, 200);
  const limitClamp = await callBook(agent.agent_id, {
    method: 'POST',
    agent,
    query: '?view=weekly&limit=999',
    body: { limit: 200 },
  });
  assert.equal(limitClamp.status, 200, limitClamp.text);
  assert.equal(limitClamp.json.limit, 200);
});

test('unauthenticated and wrong-session weekly POSTs never 400 and do not write', async () => {
  const agent = allocate();
  const other = allocate();
  const seeded = await callBook(agent.agent_id, { method: 'POST', agent, body: { budget: '1000' } });
  assert.equal(seeded.status, 200, seeded.text);
  assert.equal(budgetOf(agent), '1000');

  const unauth = await callBook(agent.agent_id, {
    method: 'POST',
    query: '?view=weekly&from=NOT-A-REAL-WINDOW',
    headers: { 'content-type': 'application/json' },
    body: { budget: '9999', cap: '1', Y: '1' },
  });
  assert.equal(unauth.status, 401, unauth.text);
  assert.equal(unauth.text.includes('bad_'), false);
  assert.equal(unauth.text.includes('weekly_read_only'), false);
  assert.equal(unauth.text.includes('NOT-A-REAL-WINDOW'), false);
  assertPrivate(unauth, 'weekly 401');
  assert.equal(budgetOf(agent), '1000');

  const wrong = await callBook(agent.agent_id, {
    method: 'POST',
    query: '?view=weekly',
    headers: { 'content-type': 'application/json', 'x-xfuel-session': other.session },
    body: { budget: '9999' },
  });
  assert.equal(wrong.status, 403, wrong.text);
  assert.equal(wrong.text, '');
  assertPrivate(wrong, 'weekly 403');
  assert.equal(budgetOf(agent), '1000');
  assert.equal(budgetOf(other), null);

  const badId = await callBook('abc', {
    method: 'POST',
    query: '?view=weekly',
    headers: { 'content-type': 'application/json', 'x-xfuel-session': agent.session },
    body: { budget: '5' },
  });
  assert.equal(badId.status, 403, badId.text);
  assert.equal(badId.text, '');
  assert.equal(budgetOf(agent), '1000');
});

test('weekly POST with budget, cap, or Y writes nothing', async () => {
  const agent = allocate();
  const seeded = await callBook(agent.agent_id, { method: 'POST', agent, body: { Y: '1000' } });
  assert.equal(seeded.status, 200, seeded.text);
  assert.equal(budgetOf(agent), '1000');

  const cases = [
    { query: '?view=weekly', body: { budget: '9999' } },
    { query: '?view=weekly', body: { cap: '5' } },
    { query: '?view=weekly', body: { Y: '5' } },
    { query: '?view=weekly&from=NOT-A-REAL-WINDOW', body: { budget: '5' } },
    { query: '?view=weekly&limit=1&limit=2', body: { cap: '5' } },
    { query: '?view=nope', body: { budget: '5' } },
    { query: '', body: { view: 'weekly', budget: '5' } },
  ];
  for (const item of cases) {
    const res = await callBook(agent.agent_id, {
      method: 'POST',
      agent,
      query: item.query,
      body: item.body,
    });
    assert.equal(res.status, 400, `${item.query} ${res.text}`);
    if (item.query.includes('view=weekly') && !item.query.includes('view=nope')) {
      assert.equal(res.text, FIXED.weekly_read_only, item.query);
    }
    assertPrivate(res, item.query || 'body-view');
    assert.equal(budgetOf(agent), '1000', item.query || 'body view');
  }
});

test('POST /book is private no-store on 200, 400, 401, and 403', async () => {
  const agent = allocate();
  const other = allocate();
  const ok = await callBook(agent.agent_id, { method: 'POST', agent, body: {} });
  assert.equal(ok.status, 200, ok.text);
  assertPrivate(ok, 'post 200');
  const weeklyOk = await callBook(agent.agent_id, { method: 'POST', agent, query: '?view=weekly', body: {} });
  assert.equal(weeklyOk.status, 200, weeklyOk.text);
  assertPrivate(weeklyOk, 'post weekly 200');
  const bad = await callBook(agent.agent_id, { method: 'POST', agent, query: '?view=nope', body: {} });
  assert.equal(bad.status, 400);
  assertPrivate(bad, 'post 400');
  const missing = await callBook(agent.agent_id, {
    method: 'POST',
    query: '?view=weekly',
    headers: { 'content-type': 'application/json' },
    body: {},
  });
  assert.equal(missing.status, 401);
  assertPrivate(missing, 'post 401');
  const wrong = await callBook(agent.agent_id, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-xfuel-session': other.session },
    body: {},
  });
  assert.equal(wrong.status, 403);
  assertPrivate(wrong, 'post 403');
});

test('owed totals use refund amount, reloaded overpay, and never the overpaid fee', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'weekly-owed-'));
  try {
    const bookRegistry = new AgentRegistry();
    const identity = bookRegistry.allocate({});
    const durable = new UsageSettledLedger({ dir, persist: true });
    await durable.ready;
    const recorded = await recordCollectedSpend({
      task_id: 'overpay-disk',
      payment: {
        rail: 'usdc',
        ref: 'base:overpay-disk',
        collected: true,
        gross_amount: '2000',
        collected_at: '2026-06-15T00:00:00.000Z',
      },
      route: { model: 'xfuel/auto', hub: 'mock' },
    }, { ledger: durable, registry: bookRegistry, agentId: identity.agent_id });
    assert.equal(recorded.ok, true, recorded.reason);
    const marked = markOverpayOwed(durable, {
      taskId: 'overpay-disk',
      settled: '5000',
      excess: '3000',
    });
    assert.equal(marked.ok, true, marked.reason);
    const reloaded = new UsageSettledLedger({ dir, persist: true });
    await reloaded.ready;
    const disk = reloaded.findByTask('overpay-disk');
    assert.ok(disk, 'overpay row reloaded');
    assert.equal(disk.collected, true);
    assert.equal(disk.amount, '2000');
    assert.equal(disk.settled_amount, '5000');
    assert.equal(disk.refund.reason, 'overpaid');
    assert.equal(disk.refund.refund_status, 'owed');
    assert.equal(disk.refund.amount, '3000');

    const extra = [
      {
        task_id: 'refund-named',
        payment_ref: 'base:refund-named',
        evidence: 'refund_owed',
        refund_status: 'owed',
        collected: false,
        amount: '9999',
        refund: { refund_status: 'owed', amount: '1500' },
      },
      {
        task_id: 'refund-fallback',
        payment_ref: 'base:refund-fallback',
        evidence: 'refund_owed',
        refund_status: 'owed',
        collected: false,
        amount: '4000',
        refund: { refund_status: 'owed', amount: null },
      },
      {
        task_id: 'refund-unread',
        payment_ref: 'base:refund-unread',
        evidence: 'refund_owed',
        refund_status: 'owed',
        collected: false,
        amount: 'nope',
        refund: { refund_status: 'owed', amount: null },
      },
      {
        task_id: 'over-computable',
        payment_ref: 'base:over-computable',
        evidence: 'collected',
        collected: true,
        amount: '1000',
        settled_amount: '9000',
        refund: { refund_status: 'owed', amount: null, reason: 'overpaid' },
      },
      {
        task_id: 'over-unread',
        payment_ref: 'base:over-unread',
        evidence: 'collected',
        collected: true,
        amount: '1000',
        settled_amount: null,
        refund: { refund_status: 'owed', amount: null, reason: 'overpaid' },
      },
      {
        task_id: 'blocked-owed',
        payment_ref: 'base:blocked-owed',
        evidence: 'policy_blocked',
        event: 'policy_blocked',
        collected: false,
        amount: null,
      },
    ];
    for (const row of extra) {
      reloaded.entries.push({
        ...row,
        agent_id: identity.agent_id,
        rail: 'usdc',
        hub: 'mock',
        collected_at: '2026-06-15T00:00:00.000Z',
        recorded_at: '2026-06-15T00:00:00.000Z',
      });
    }

    const book = await readAgentBook(identity.agent_id, { session: identity.session }, {
      ledger: reloaded,
      verify: bindBookVerifier(bookRegistry),
      registry: bookRegistry,
      weekly: true,
    });
    assert.equal(book.status, 200);
    assert.equal(book.body.summary.owed_count, 6);
    assert.equal(book.body.summary.owed_atomic, '16500');
    assert.equal(book.body.summary.owed_amount_unavailable_count, 2);
    assert.equal(book.body.summary.blocked_count, 1);
    assert.equal(book.body.summary.payees_new, null);
    assert.equal(book.body.summary.payees_repeat, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Solana and Nano payees keep case and Nano stays out of USDC spend', async () => {
  const agent = allocate();
  const rows = [
    ['sol-upper', '100', 'usdc', 'SoLanaAddr111'],
    ['sol-lower', '40', 'usdc', 'solanaaddr111'],
    ['nano-upper', '5000', 'nano', 'nano_3Topen1'],
    ['nano-lower', '7000', 'nano', 'nano_3topen1'],
    ['evm-upper', '10', 'usdc', '0xABCDEF'],
    ['evm-lower', '15', 'usdc', '0xabcdef'],
  ];
  for (const [id, amount, rail, payee] of rows) {
    pushRow(agent.agent_id, {
      task_id: `${id}-${agent.agent_id}`,
      amount,
      rail,
      payee,
    });
  }
  const res = await callBook(agent.agent_id, { agent, query: '?view=weekly' });
  assert.equal(res.status, 200, res.text);
  const summary = res.json.summary;
  assert.equal(summary.spend_atomic, '165');
  assert.equal(summary.payments, 6);
  assert.equal(summary.vendors_paid, 3);
  assert.equal(summary.payees_distinct, 5);
  assert.deepEqual(summary.top_payees, [
    { payee: 'SoLanaAddr111', spend_atomic: '100', payments: 1, nano_payments: 0 },
    { payee: 'solanaaddr111', spend_atomic: '40', payments: 1, nano_payments: 0 },
    { payee: '0xabcdef', spend_atomic: '25', payments: 2, nano_payments: 0 },
    { payee: 'nano_3Topen1', spend_atomic: '0', payments: 1, nano_payments: 1 },
    { payee: 'nano_3topen1', spend_atomic: '0', payments: 1, nano_payments: 1 },
  ]);
});

test('payees_new and payees_repeat follow earlier rows of the same agent', async () => {
  const agent = allocate();
  const other = allocate();
  const before = '2026-05-01T00:00:00.000Z';
  const inside = '2026-06-15T00:00:00.000Z';
  pushRow(agent.agent_id, { task_id: `old-alpha-${agent.agent_id}`, payee: 'alpha', collected_at: before, amount: '1' });
  pushRow(agent.agent_id, { task_id: `old-beta-${agent.agent_id}`, payee: 'beta', collected_at: before, amount: '1' });
  pushRow(agent.agent_id, {
    task_id: `old-blocked-gamma-${agent.agent_id}`,
    payee: 'gamma',
    collected_at: before,
    evidence: 'policy_blocked',
    event: 'policy_blocked',
    collected: false,
    amount: null,
  });
  pushRow(other.agent_id, { task_id: `other-gamma-${other.agent_id}`, payee: 'gamma', collected_at: before, amount: '9' });
  pushRow(agent.agent_id, { task_id: `now-alpha-${agent.agent_id}`, payee: 'alpha', collected_at: inside, amount: '4' });
  pushRow(agent.agent_id, { task_id: `now-gamma-${agent.agent_id}`, payee: 'gamma', collected_at: inside, amount: '6' });
  pushRow(agent.agent_id, {
    task_id: `now-blank-${agent.agent_id}`,
    collected_at: inside,
    amount: '8',
    omitHub: true,
  });

  const from = '2026-06-01T00:00:00.000Z';
  const to = '2026-06-30T00:00:00.000Z';
  // First time this payee appears is exactly `from`. That row is inside the
  // window and is not strictly before it, so the payee is new.
  pushRow(agent.agent_id, {
    task_id: `now-delta-${agent.agent_id}`,
    payee: 'delta',
    collected_at: from,
    amount: '2',
  });
  const res = await callBook(agent.agent_id, {
    agent,
    query: `?view=weekly&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  });
  assert.equal(res.status, 200, res.text);
  const summary = res.json.summary;
  assert.equal(summary.payees_new, 2);
  assert.equal(summary.payees_repeat, 1);
  assert.notEqual(summary.payees_new, summary.payees_repeat);
  assert.equal(summary.payees_distinct, 4);
  assert.equal(summary.payees_unlabeled, 1);
  assert.equal(summary.payees_new + summary.payees_repeat, summary.payees_distinct - 1);
  assert.equal(summary.spend_atomic, '20');
  const blank = res.json.entries.find((row) => row.task_id === `now-blank-${agent.agent_id}`);
  assert.equal(blank.payee, null);
  assert.ok(res.json.entries.every((row) => row.task_id.startsWith('now-')));

  const open = await callBook(agent.agent_id, { agent, query: '?view=weekly' });
  assert.equal(open.status, 200, open.text);
  assert.equal(open.json.summary.payees_new, null);
  assert.equal(open.json.summary.payees_repeat, null);
  assert.equal(open.json.summary.payees_distinct, 5);
});

test('weekly owed skips paid, non-overpaid, uncollected, equal settle, and negative amounts', () => {
  const control = {
    task_id: 'owed-control',
    payment_ref: 'base:owed-control',
    evidence: 'refund_owed',
    refund_status: 'owed',
    collected: false,
    amount: '9999',
    rail: 'usdc',
    refund: { refund_status: 'owed', amount: '500' },
  };
  const paid = {
    task_id: 'owed-paid',
    payment_ref: 'base:owed-paid',
    evidence: 'collected',
    collected: true,
    amount: '2000',
    rail: 'usdc',
    hub: 'mock',
    refund: { reason: 'overpaid', refund_status: 'paid', amount: '500' },
  };
  const otherReason = {
    task_id: 'owed-other',
    payment_ref: 'base:owed-other',
    evidence: 'collected',
    collected: true,
    amount: '2000',
    rail: 'usdc',
    hub: 'mock',
    refund: { reason: 'other', refund_status: 'owed', amount: '500' },
  };
  const uncollected = {
    task_id: 'owed-uncollected',
    payment_ref: 'base:owed-uncollected',
    evidence: 'collected',
    collected: undefined,
    amount: '2000',
    rail: 'usdc',
    hub: 'mock',
    refund: { reason: 'overpaid', refund_status: 'owed', amount: '500' },
  };
  const equalSettle = {
    task_id: 'owed-equal',
    payment_ref: 'base:owed-equal',
    evidence: 'collected',
    collected: true,
    amount: '2000',
    settled_amount: '2000',
    rail: 'usdc',
    hub: 'mock',
    refund: { reason: 'overpaid', refund_status: 'owed', amount: null },
  };
  const negative = {
    task_id: 'owed-negative',
    payment_ref: 'base:owed-negative',
    evidence: 'collected',
    collected: true,
    amount: '2000',
    rail: 'usdc',
    hub: 'mock',
    refund: { reason: 'overpaid', refund_status: 'owed', amount: '-500' },
  };
  const summary = summarizeBookWindow(
    [control, paid, otherReason, uncollected, equalSettle, negative],
    { weekly: true },
  );
  assert.equal(summary.owed_count, 3);
  assert.equal(summary.owed_atomic, '500');
  assert.equal(summary.owed_amount_unavailable_count, 2);
});

test('gateBookRead with no session and no proof is 401', () => {
  const verify = () => ({ checked: true, valid: true });
  const ledger = {};
  assert.deepEqual(gateBookRead(1, {}, { verify, ledger }), { status: 401, body: null });
});

test('LOG_REDACT redacts the book session and book proof headers', () => {
  const session = 'dummy-session-weekly-0000';
  const proof = 'dummy-book-proof-weekly-0000';
  for (const name of ['x-xfuel-session', 'x-xfuel-book-proof']) {
    assert.ok(LOG_REDACT.paths.includes(name), name);
    assert.ok(LOG_REDACT.paths.includes(`req.headers["${name}"]`), name);
    assert.ok(LOG_REDACT.paths.includes(`headers["${name}"]`), name);
    assert.ok(LOG_REDACT.paths.includes(`res.headers["${name}"]`), name);
  }
  const secret = { 'x-xfuel-session': session, 'x-xfuel-book-proof': proof };
  const forms = [
    { 'x-xfuel-session': session, 'x-xfuel-book-proof': proof },
    { req: { headers: secret } },
    { headers: secret },
    { res: { headers: secret } },
  ];
  for (const fields of forms) {
    const lines = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const log = pino({ redact: LOG_REDACT }, stream);
    log.info(fields, 'weekly book');
    const text = lines.join('');
    assert.equal(text.includes(session), false, text);
    assert.equal(text.includes(proof), false, text);
    assert.match(text, /Redacted/);
  }
});
