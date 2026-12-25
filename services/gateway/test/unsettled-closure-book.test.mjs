/**
 * Unsettled-row closure PR 2: persistence, possession routes, /book projection.
 * Flag default OFF. Uses the PR 1 evaluator and fixture vectors.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unsettled-closure-book-'));
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_METER_V1 = 'true';
process.env.X402_PAY_TO = '0xBasetreasury';
process.env.X402_NETWORK = 'base';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.AGENTS_DIR = path.join(tmp, 'agents');
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-unsettled-closure-book-secret';
delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
delete process.env.UNSETTLED_CLOSURE_ENABLED;

const { createApp } = await import('../src/server.js');
const { unsettledClosureEnabled: flagFromEngine, evaluateUnsettledClosure } = await import('../src/unsettled-closure.js');
const { unsettledClosureEnabled } = await import('../src/x402-flags.js');
const {
  readUnsettledClosureRows,
  unsettledClosureFileExists,
  closureStoreOpenCount,
  resetClosureStoreOpenCount,
} = await import('../src/unsettled-closure-store.js');
const { totalsOf } = await import('../src/agent-book.js');
const { entryQualifiesForTotals, entryQualifiesForCap } = await import('../src/usage-settled.js');
const { publicHealthBody } = await import('../src/public-metrics.js');

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/unsettled-closure-vectors.json', import.meta.url), 'utf8'),
);

const FLAG = 'CHIT_UNSETTLED_CLOSURE_ENABLED';

let server;
let base;
let app;
let identity;

function storeOpts() {
  return { env: process.env, ledgerDir: process.env.AGENTS_DIR };
}

async function json(res) {
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
}

function enableFlag(value = 'true') {
  process.env[FLAG] = value;
}

function disableFlag() {
  delete process.env[FLAG];
  delete process.env.UNSETTLED_CLOSURE_ENABLED;
}

function vector(id) {
  const found = FIXTURE.evaluations.find((row) => row.id === id);
  assert.ok(found, id);
  return found;
}

async function postClosure(agent, input, extra = {}) {
  return json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session, ...input, ...extra }),
  }));
}

before(async () => {
  app = await createApp();
  identity = app.locals.__test.agentRegistry.allocate({ taskId: 'closure-book' });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  disableFlag();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  disableFlag();
  resetClosureStoreOpenCount();
});

test('flag-off is silent, 404s the new route, and never opens the side file', async () => {
  assert.equal(unsettledClosureEnabled({}), false);
  assert.equal(flagFromEngine({}), false);
  assert.equal(unsettledClosureEnabled({ [FLAG]: 'TRUE' }), false);
  assert.equal(unsettledClosureEnabled({ [FLAG]: 'true' }), true);
  assert.equal(unsettledClosureEnabled({ [FLAG]: '1' }), true);
  assert.equal(unsettledClosureEnabled({ UNSETTLED_CLOSURE_ENABLED: 'true' }), true);
  const health = JSON.stringify(publicHealthBody({}));
  assert.equal(health.includes('UNSETTLED'), false);
  assert.equal(health.includes('unsettled_closure'), false);

  const healthHttp = await json(await fetch(`${base}/health`));
  assert.equal(healthHttp.text.includes('unsettled'), false);

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 200);
  assert.equal('unsettled_summary' in book.body, false);
  assert.equal('unsettled_rows' in book.body, false);

  const exported = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/export?format=json`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(exported.status, 200);
  assert.equal('unsettled_summary' in exported.body, false);
  assert.equal('unsettled_rows' in exported.body, false);

  const missing = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session, close_method: 'eip3009' }),
  }));
  assert.equal(missing.status, 404);
  assert.equal(missing.text, '{"error":"not_found"}');
  const unmatched = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/does-not-exist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session, close_method: 'eip3009' }),
  }));
  assert.equal(unmatched.status, 404);
  assert.equal(unmatched.text, missing.text);
  assert.equal(missing.headers.get('cache-control'), unmatched.headers.get('cache-control'));
  assert.equal(unsettledClosureFileExists(storeOpts()), false);
  assert.equal(closureStoreOpenCount(), 0);
  assert.deepEqual(readUnsettledClosureRows(storeOpts()), []);
  assert.equal(closureStoreOpenCount(), 0);
});

test('possession is required and unauth does not open the side file', async () => {
  enableFlag('true');
  const unauth = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ close_method: 'eip3009' }),
  }));
  assert.equal(unauth.status, 401);
  const wrong = await fetch(`${base}/v1/agents/${identity.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: 'nope', close_method: 'eip3009' }),
  });
  assert.equal(wrong.status, 403);
});

test('five worked fixture vectors persist with locked v14 invariants', async () => {
  enableFlag('1');
  const cases = [
    ['vector-1-eip3009-exact-boundary', 'expired_unsettled'],
    ['vector-2-permit2-exact-boundary', 'open'],
    ['vector-3-solana-durable-nonce-open', 'open'],
    ['vector-4-wrong-domain-verifying-contract', 'could_not_be_checked'],
    ['vector-5-permit2-cross-token-nonce-reuse', 'cancelled'],
  ];
  for (const [id, state] of cases) {
    const row = vector(id);
    const evaluated = evaluateUnsettledClosure(row.input);
    assert.equal(evaluated.state, state, id);
    const posted = await postClosure(identity, row.input, { attempt_ref: id });
    assert.equal(posted.status, 200, `${id} ${posted.text}`);
    assert.equal(posted.body.row.state, state, id);
    assert.equal(posted.body.row.close_method, row.input.close_method);
    if (id.startsWith('vector-3')) {
      assert.notEqual(posted.body.row.state, 'expired_unsettled');
      assert.equal(posted.body.row.expiry_applies, false);
    }
    if (id.startsWith('vector-5')) {
      assert.equal(posted.body.row.consuming_evidence?.kind, 'consuming_tx');
    }
    if (id.startsWith('vector-1')) {
      assert.equal(posted.body.row.boundary.comparison, 'finalized_block_timestamp >= validBefore');
    }
    if (id.startsWith('vector-2')) {
      assert.equal(posted.body.row.boundary.comparison, 'finalized_block_timestamp > deadline');
    }
  }
});

test('append-only supersedes never rewrites a terminal row', async () => {
  enableFlag('true');
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'closure-supersede' });
  const openInput = vector('vector-1-contrast-eip3009-still-open').input;
  const first = await postClosure(agent, openInput, {
    attempt_ref: 'attempt-open',
    closure_id: 'closure-open-1',
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.row.state, 'open');

  const expired = await postClosure(agent, vector('vector-1-eip3009-exact-boundary').input, {
    attempt_ref: 'attempt-open',
    closure_id: 'closure-expired-2',
  });
  assert.equal(expired.status, 200, expired.text);
  assert.equal(expired.body.row.state, 'expired_unsettled');

  const rewrite = await postClosure(agent, vector('vector-1-eip3009-exact-boundary').input, {
    attempt_ref: 'attempt-open',
    closure_id: 'closure-expired-3',
  });
  assert.equal(rewrite.status, 409);

  const correction = await postClosure(agent, vector('vector-1-contrast-eip3009-still-open').input, {
    attempt_ref: 'attempt-open',
    closure_id: 'closure-correct-4',
    supersedes: 'closure-expired-2',
    reason: 'rechecked finalized timestamp',
  });
  assert.equal(correction.status, 200, correction.text);
  assert.equal(correction.body.row.supersedes, 'closure-expired-2');

  const rows = readUnsettledClosureRows({ ...storeOpts(), agentId: agent.agent_id });
  assert.equal(rows.length, 3);
  assert.equal(rows[1].state, 'expired_unsettled');
  assert.equal(rows[1].closure_id, 'closure-expired-2');

  const stale = await postClosure(agent, vector('vector-1-eip3009-exact-boundary').input, {
    attempt_ref: 'attempt-open',
    closure_id: 'closure-stale-5',
    supersedes: 'closure-expired-2',
    reason: 'must name the current tip',
  });
  assert.equal(stale.status, 409);
  assert.equal(readUnsettledClosureRows({ ...storeOpts(), agentId: agent.agent_id }).length, 3);
});

test('book and export project unsettled fields without changing entries, totals, or payer leak', async () => {
  enableFlag('true');
  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 200);
  assert.equal(typeof book.body.unsettled_summary, 'object');
  assert.equal(Array.isArray(book.body.unsettled_rows), true);
  assert.ok(book.body.unsettled_rows.length >= 5);
  assert.equal(JSON.stringify(book.body.unsettled_rows).includes('"payer"'), false);
  assert.equal(book.body.unsettled_rows.some((row) => row.payer != null || row.authorization?.payer != null), false);
  assert.equal(book.body.entries.some((row) => row.schema === 'chit402.unsettled_closure.v1'), false);
  assert.equal(totalsOf(book.body.entries).usdc_sum, book.body.totals.usdc_sum);
  assert.equal(entryQualifiesForTotals({ schema: 'chit402.unsettled_closure.v1', collected: true, amount: '2000' }), false);
  assert.equal(entryQualifiesForCap({ schema: 'chit402.unsettled_closure.v1', collected: true, amount: '2000', rail: 'usdc' }), false);

  const exported = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/export?format=json`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(exported.status, 200);
  assert.equal(typeof exported.body.unsettled_summary, 'object');
  assert.equal(Array.isArray(exported.body.unsettled_rows), true);
  assert.equal(exported.body.totals.usdc_sum, '0');
  assert.equal(JSON.stringify(exported.body.unsettled_rows).includes('"payer"'), false);
});
