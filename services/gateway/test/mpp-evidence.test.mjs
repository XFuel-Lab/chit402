/**
 * MPP evidence rows: a Tempo tx_hash checked on chain, or a Stripe
 * psp_reference the holder declared. Flag default OFF. Possession-gated. Side
 * store only. Tempo RPC is injected; nothing here uses the network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAddress } from 'ethers';
import pino from 'pino';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-evidence-'));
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
process.env.LOG_LEVEL = 'trace';
process.env.M2M_RATE_MAX_HITS = '100000';
process.env.RECEIPT_SIGNING_SECRET = 'test-mpp-evidence-secret';
for (const name of [
  'CHIT_MPP_ADAPTER_ENABLED',
  'CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED',
  'CHIT_UNSETTLED_CLOSURE_ENABLED',
  'UNSETTLED_CLOSURE_ENABLED',
  'CHIT_BUYER_ACCEPTANCE_ENABLED',
]) delete process.env[name];

const { createApp } = await import('../src/server.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const { default: logger } = await import('../src/logger.js');
const { buildReceipt } = await import('../src/receipt.js');
const { mppAdapterEnabled } = await import('../src/x402-flags.js');
const { foldMppRecords, mppTrustTotals } = await import('../src/mpp-evidence.js');
const {
  mppEvidenceFile, mppStoreOpenCount, readMppEvidenceRows, resetMppStoreOpenCount, submitMppEvidence,
} = await import('../src/mpp-evidence-store.js');

const FLAG = 'CHIT_MPP_ADAPTER_ENABLED';
const OUSD = '0x20c0000000000000000000006a37da5c996874be';
const OTHER_TOKEN = `0x20c0${'0'.repeat(35)}1`;
const FEE_MANAGER = '0xfeec000000000000000000000000000000000000';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TRANSFER_WITH_MEMO = '0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0';
const TX = `0x${'a1'.repeat(32)}`;
const TX_B = `0x${'b2'.repeat(32)}`;
const PAYER = `0x${'11'.repeat(20)}`;
const PAY_TO = `0x${'22'.repeat(20)}`;
const SPONSOR = `0x${'33'.repeat(20)}`;
const OTHER = `0x${'44'.repeat(20)}`;
const MEMO = `0x${'5e'.repeat(32)}`;
const PI = 'pi_3NSECRETvalue0001';
const PI_B = 'pi_3NSECRETvalue0002';
const IDEMPOTENCY = 'idem-SECRETkey';
const PROOF = 'proof-SECRETvalue';
const ZERO_CHAIN = { ousd_atomic: '0', count: 0 };

let server;
let base;
let app;
let logs = '';

const word = (address) => `0x${'0'.repeat(24)}${address.slice(2)}`;
const uint = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const hex = (n) => `0x${n.toString(16)}`;

function transfer(logIndex, { from = PAYER, to = PAY_TO, amount = 250000, address = OUSD, ...rest } = {}) {
  return { address, topics: [TRANSFER, word(from), word(to)], data: uint(amount), logIndex: hex(logIndex), removed: false, ...rest };
}

function memoTransfer(logIndex, rest = {}) {
  const row = transfer(logIndex, rest);
  return { ...row, topics: [TRANSFER_WITH_MEMO, row.topics[1], row.topics[2], MEMO] };
}

const FEE = transfer(9, { to: FEE_MANAGER, amount: 312 });

/** Install a Tempo RPC. A function answer builds the whole response. */
function tempo(answers = {}, { logs: eventLogs = [transfer(3), FEE], receipt = {}, timeoutMs } = {}) {
  const calls = [];
  app.locals.mppTempoRpc = {
    timeoutMs,
    fetchImpl: async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      calls.push(method);
      const table = {
        eth_chainId: '0x1079',
        eth_getTransactionReceipt: {
          transactionHash: params?.[0], status: '0x1', blockNumber: '0x64', from: SPONSOR, feePayer: SPONSOR, logs: eventLogs, ...receipt,
        },
        eth_getBlockByNumber: { number: '0x65' },
        ...answers,
      };
      const answer = table[method];
      if (typeof answer === 'function') return answer(init);
      return Response.json({ jsonrpc: '2.0', id: 1, result: answer });
    },
  };
  return calls;
}

const receiptHeader = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const storeOpts = () => ({ env: process.env, ledgerDir: process.env.AGENTS_DIR });
const newBook = () => app.locals.__test.agentRegistry.allocate({ taskId: `mpp-${crypto.randomUUID()}` });

function tempoBody(patch = {}) {
  return { network: 'eip155:4217', reference: { type: 'tx_hash', value: TX }, payTo: PAY_TO, amount: '250000', ...patch };
}

function stripeBody(patch = {}, reference = {}) {
  return { reference: { type: 'psp_reference', issuer: 'stripe', value: PI, ...reference }, amount: '250000', ...patch };
}

const withPi = (value = PI) => ({ secondary_refs: [{ type: 'psp_reference', issuer: 'stripe', value }] });

/** A request that never gets an answer is status 0, so the caller's status assertion fails, not the suite. */
async function http(method, route, body, headers = {}) {
  let res;
  let text;
  try {
    res = await fetch(`${base}${route}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      signal: AbortSignal.timeout(3000),
    });
    text = await res.text();
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
    return { status: 0, text: 'no response in 3000 ms', body: null, headers: new Headers() };
  }
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // An HTML page is compared as text.
  }
  return { status: res.status, text, body: parsed, headers: res.headers };
}

const submit = (book, body) => http('POST', `/v1/agents/${book.agent_id}/book/mpp`, { session: book.session, ...body });

async function accept(book, body) {
  const res = await submit(book, body);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true);
  return res.body;
}

const readBook = (book, body = {}) => http('POST', `/v1/agents/${book.agent_id}/book`, { session: book.session, ...body });
const readExport = (book, query = '') => http('GET', `/v1/agents/${book.agent_id}/book/export?format=json${query}`, undefined, { 'x-xfuel-session': book.session });

async function buckets(book) {
  const res = await readBook(book);
  assert.equal(res.status, 200, res.text);
  const { chain_checked_tempo_total: chain, declared_psp_total: declared } = res.body.totals_by_trust;
  return { chain, declared, rows: res.body.mpp_rows };
}

function pushLedgerRow(book, over = {}) {
  const at = new Date().toISOString();
  const taskId = `mpp-ledger-${crypto.randomUUID()}`;
  const row = {
    task_id: taskId, payment_ref: `base:${taskId}`, agent_id: book.agent_id, collected: true, evidence: 'collected',
    rail: 'usdc', amount: '1000', collected_at: at, recorded_at: at, model: 'xfuel/auto', hub: 'mock', ...over,
  };
  const ledger = app.locals.__test.usageSettled;
  ledger.entries.push(row);
  ledger.byTask.set(row.task_id, row);
  return row;
}

/** ES256 signatures are randomized. With the clock held still, nothing else may differ. */
const stableText = (text) => text.replace(/"jws":"[^"]*"/g, '"jws":""');

before(async () => {
  logger[pino.symbols.streamSym].write = (line) => {
    logs += line;
    return true;
  };
  await initAIListener();
  app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  delete process.env[FLAG];
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  getAIListener().activeTasks.destroy();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  process.env[FLAG] = 'true';
  delete app.locals.mppTempoRpc;
  logs = '';
});

// Flag

test('the flag is on only for exact true or 1', () => {
  for (const value of [undefined, '', '0', 'false', 'TRUE', 'True', ' true', 'yes', 'on']) {
    assert.equal(mppAdapterEnabled({ [FLAG]: value }), false, String(value));
  }
  assert.equal(mppAdapterEnabled({ [FLAG]: 'true' }), true);
  assert.equal(mppAdapterEnabled({ [FLAG]: '1' }), true);
});

test('flag OFF: the route is the unknown-path 404 and never opens the store', async () => {
  delete process.env[FLAG];
  resetMppStoreOpenCount();
  const book = newBook();
  const unknown = await http('POST', `/v1/agents/${book.agent_id}/book/no-such-route`, { session: book.session });
  const off = await submit(book, tempoBody());
  assert.equal(off.status, 404);
  assert.equal(off.text, unknown.text);
  const names = (res) => [...res.headers.keys()].filter((name) => !/^x-ratelimit|^ratelimit/.test(name));
  assert.deepEqual(names(off), names(unknown));
  assert.equal(off.headers.get('cache-control'), unknown.headers.get('cache-control'));
  const anonymous = await http('POST', `/v1/agents/${book.agent_id}/book/mpp`, {});
  assert.equal(anonymous.status, 404);
  await readBook(book);
  await readExport(book);
  assert.equal(fs.existsSync(mppEvidenceFile(book.agent_id, storeOpts())), false);
  assert.equal(mppStoreOpenCount(), 0);
});

test('/health does not change with the flag', async () => {
  const on = await http('GET', '/health');
  delete process.env[FLAG];
  const off = await http('GET', '/health');
  assert.deepEqual(Object.keys(on.body), Object.keys(off.body));
  assert.doesNotMatch(on.text, /mpp|tempo|psp/i);
});

test('flag OFF: book and export bytes are the same before and after rows exist on disk', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const book = newBook();
  pushLedgerRow(book);
  const window = { from: '2026-01-01T00:00:00.000Z', to: '2099-01-01T00:00:00.000Z' };
  const query = `&from=${window.from}&to=${window.to}`;
  const reads = async () => ({ book: await readBook(book, window), exported: await readExport(book, query) });

  delete process.env[FLAG];
  const first = await reads();
  process.env[FLAG] = 'true';
  tempo();
  await accept(book, tempoBody(withPi()));
  assert.equal((await readBook(book)).body.mpp_rows.length, 1);
  delete process.env[FLAG];
  const second = await reads();

  for (const name of ['book', 'exported']) {
    assert.equal(first[name].status, 200);
    assert.equal(stableText(second[name].text), stableText(first[name].text), name);
    assert.equal('mpp_rows' in second[name].body, false);
    assert.equal('totals_by_trust' in second[name].body, false);
  }
});

// Auth and limits

test('no possession is 401 and failed possession is 403; neither writes', async () => {
  const book = newBook();
  const calls = tempo();
  const route = `/v1/agents/${book.agent_id}/book/mpp`;
  assert.equal((await http('POST', route, tempoBody())).status, 401);
  assert.equal((await http('POST', route, { ...tempoBody(), session: 'wrong-session' })).status, 403);
  assert.equal((await http('POST', route, { ...tempoBody(), proof: PROOF })).status, 403);
  const stranger = newBook();
  assert.equal((await http('POST', route, { ...tempoBody(), session: stranger.session })).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(readMppEvidenceRows(book.agent_id, storeOpts()), []);
  assert.ok(!logs.includes(PROOF));
});

test('an oversized body is 413 before possession or a reference is read', async () => {
  const book = newBook();
  const calls = tempo();
  const res = await http('POST', `/v1/agents/${book.agent_id}/book/mpp`, { ...tempoBody(), pad: 'x'.repeat(1_100_000) });
  assert.equal(res.status, 413);
  assert.equal(res.body.error, 'payload_too_large');
  assert.deepEqual(calls, []);
});

// Tempo: accepted

test('a finalized OUSD Transfer is chain_checked with its log index; the fee Transfer is ignored', async () => {
  const book = newBook();
  tempo();
  const { row, idempotent } = await accept(book, tempoBody({
    payment_receipt: receiptHeader({ method: 'tempo', status: 'success', reference: TX }),
    receipt_ref: 'xfuel-receipt-1',
  }));
  assert.equal(idempotent, false);
  const { row_id: rowId, recorded_at: recordedAt, check, ...rest } = row;
  assert.match(rowId, /^mpp_[0-9a-f]{32}$/);
  assert.ok(Number.isFinite(Date.parse(recordedAt)));
  assert.ok(Number.isFinite(Date.parse(check.checked_at)));
  assert.equal(check.state, 'chain_checked');
  assert.equal(Number(check.finalized_block), 0x65);
  assert.deepEqual(rest, {
    schema: 'chit402.mpp_evidence.v1',
    evidence: 'mpp_tempo_chain_checked',
    network: 'eip155:4217',
    reference: { type: 'tx_hash', value: TX },
    log_index: 3,
    asset: OUSD,
    amount_atomic: '250000',
    payer: PAYER,
    payTo: PAY_TO,
    fee_payer: SPONSOR,
    declared: { amount_atomic: '250000' },
    link_basis: 'holder_declared',
    receipt_ref: 'xfuel-receipt-1',
    mpp_receipt_signed: false,
  });
  const totals = await buckets(book);
  assert.deepEqual(totals.chain, { ousd_atomic: '250000', count: 1 });
  assert.deepEqual(totals.declared, ZERO_CHAIN);
  assert.deepEqual(totals.rows, [row]);
});

test('TransferWithMemo and its Transfer are one payment, with the memo recorded', async () => {
  const book = newBook();
  tempo({}, { logs: [transfer(3), memoTransfer(4), FEE] });
  const { row } = await accept(book, tempoBody());
  assert.equal(row.check.state, 'chain_checked');
  assert.equal(row.memo, MEMO);
  assert.equal(row.amount_atomic, '250000');
  assert.deepEqual((await buckets(book)).chain, { ousd_atomic: '250000', count: 1 });
});

test('two matching transfers are ambiguous until log_index names one; both can then be booked', async () => {
  const book = newBook();
  tempo({}, { logs: [transfer(3), transfer(5), FEE] });
  const first = await accept(book, tempoBody());
  assert.equal(first.row.check.state, 'ambiguous_transfer');
  assert.equal(first.row.evidence, 'mpp_tempo_unchecked');
  assert.equal(first.row.log_index, null);
  let totals = await buckets(book);
  assert.deepEqual([totals.chain, totals.declared], [ZERO_CHAIN, ZERO_CHAIN]);

  const named = await accept(book, tempoBody({ log_index: 3 }));
  assert.equal(named.row.row_id, first.row.row_id);
  assert.equal(named.row.log_index, 3);
  const second = await accept(book, tempoBody({ log_index: 5 }));
  assert.notEqual(second.row.row_id, first.row.row_id);
  totals = await buckets(book);
  assert.deepEqual(totals.chain, { ousd_atomic: '500000', count: 2 });

  const unnamed = await submit(book, tempoBody());
  assert.equal(unnamed.status, 409);
  assert.deepEqual(unnamed.body, {
    error: 'mpp_evidence_conflict', field: 'log_index', rule: 'is required: this transaction already has a chain-checked row',
  });
  assert.equal((await buckets(book)).rows.length, 2);
});

// Tempo: not chain_checked

const reply = (status) => () => new Response('{}', { status });
for (const [name, setup, body, state, reason] of [
  ['wrong chain id', [{ eth_chainId: '0x2105' }], {}, 'mismatch', 'chain_id_mismatch'],
  ['reverted transaction', [{}, { receipt: { status: '0x0' } }], {}, 'mismatch', 'transaction_reverted'],
  ['wrong token', [{}, { logs: [transfer(3, { address: OTHER_TOKEN }), FEE] }], {}, 'mismatch', 'token_mismatch'],
  ['wrong payTo', [{}, { logs: [transfer(3, { to: OTHER }), FEE] }], {}, 'mismatch', 'pay_to_mismatch'],
  ['wrong amount', [], { amount: '250001' }, 'mismatch', 'amount_mismatch'],
  ['wrong asset', [], { asset: OTHER_TOKEN }, 'mismatch', 'token_mismatch'],
  ['wrong payer', [], { payer: OTHER }, 'mismatch', 'payer_mismatch'],
  ['RPC timeout', [{ eth_chainId: () => new Promise(() => {}) }, { timeoutMs: 25 }], {}, 'could_not_check', 'rpc_timeout'],
  ['rate limit', [{ eth_getTransactionReceipt: reply(429) }], {}, 'could_not_check', 'rpc_rate_limited'],
  ['RPC failure', [{ eth_getTransactionReceipt: reply(500) }], {}, 'could_not_check', 'rpc_error'],
  ['transaction not found', [{ eth_getTransactionReceipt: null }], {}, 'could_not_check', 'transaction_not_found'],
  ['not finalized', [{ eth_getBlockByNumber: { number: '0x63' } }], {}, 'could_not_check', 'not_finalized'],
  ['removed log', [{}, { logs: [transfer(3, { removed: true }), FEE] }], {}, 'could_not_check', 'log_removed'],
]) {
  test(`${name} is ${state}, counted nowhere, and a good check later completes the same row`, async () => {
    const book = newBook();
    tempo(...setup);
    const { row } = await accept(book, tempoBody(body));
    assert.equal(row.check.state, state);
    assert.equal(row.check.reason, reason);
    assert.equal(row.evidence, 'mpp_tempo_unchecked');
    const totals = await buckets(book);
    assert.deepEqual([totals.chain, totals.declared], [ZERO_CHAIN, ZERO_CHAIN]);

    tempo();
    const checked = await accept(book, tempoBody());
    assert.equal(checked.row.row_id, row.row_id);
    assert.equal(checked.row.recorded_at, row.recorded_at);
    assert.equal(checked.row.check.state, 'chain_checked');
    assert.equal(checked.row.log_index, 3);
    const settled = await buckets(book);
    assert.deepEqual(settled.chain, { ousd_atomic: '250000', count: 1 });
    assert.equal(settled.rows.length, 1);
  });
}

test('a chain_checked row is never downgraded and contradicting fields are refused', async () => {
  const book = newBook();
  tempo();
  const { row } = await accept(book, tempoBody());
  await refuse(book, tempoBody({ amount: '1' }), 409, 'amount', NOT_CHECKED_ROW);
  await refuse(book, tempoBody({ payer: OTHER }), 409, 'reference', 'is already chain-checked with other details');
  tempo({ eth_getTransactionReceipt: reply(500) });
  const repeat = await accept(book, tempoBody());
  assert.equal(repeat.idempotent, true);
  assert.deepEqual(repeat.row, row);
  const unanswered = await submit(book, tempoBody(withPi()));
  assert.equal(unanswered.status, 502);
  assert.deepEqual(unanswered.body, { error: 'COULD_NOT_CHECK', reason: 'rpc_error' });
  assert.deepEqual((await buckets(book)).rows, [row]);
});

// Stripe

test('a pi_ alone is reported by the holder and leaves the x402 total alone', async () => {
  const book = newBook();
  pushLedgerRow(book, { amount: '1000' });
  const calls = tempo();
  const { row } = await accept(book, stripeBody());
  assert.equal(row.evidence, 'mpp_psp_reported');
  assert.deepEqual(row.reference, { type: 'psp_reference', issuer: 'stripe', value: PI });
  assert.deepEqual(row.declared, { amount_atomic: '250000' });
  for (const key of ['network', 'log_index', 'asset', 'amount_atomic', 'payer', 'payTo', 'fee_payer', 'check', 'payment']) {
    assert.equal(key in row, false, key);
  }
  assert.deepEqual(calls, []);
  const res = await readBook(book);
  assert.deepEqual(res.body.totals_by_trust, {
    signed_x402_total: { usdc_atomic: '1000', count: 1 },
    reported_openrouter_total: { usd_micro: '0', count: 0, provider_matched_count: 0 },
    other_rows_count: 0,
    scope: 'window',
    chain_checked_tempo_total: ZERO_CHAIN,
    declared_psp_total: { ousd_atomic: '250000', count: 1 },
  });
  await refuse(book, stripeBody({ amount: '99' }), 409, 'amount', 'does not equal the amount already declared for this psp_reference');
  const corrected = await accept(book, stripeBody({ amount: '99', supersedes: row.row_id }));
  assert.equal(corrected.row.row_id, row.row_id);
  assert.deepEqual((await buckets(book)).declared, { ousd_atomic: '99', count: 1 });
  assert.deepEqual(journalKinds(book), ['row', 'correction']);
});

// Both references

test('tx_hash and pi_ together are one row, counted once by the chain', async () => {
  const book = newBook();
  tempo();
  const { row } = await accept(book, tempoBody(withPi()));
  assert.deepEqual(row.reference, { type: 'tx_hash', value: TX });
  assert.deepEqual(row.secondary_refs, [{ type: 'psp_reference', issuer: 'stripe', value: PI }]);
  assert.equal(row.link_basis, 'holder_declared');
  const totals = await buckets(book);
  assert.equal(totals.rows.length, 1);
  assert.deepEqual(totals.chain, { ousd_atomic: '250000', count: 1 });
  assert.deepEqual(totals.declared, ZERO_CHAIN);

  const alone = await accept(book, stripeBody());
  assert.equal(alone.idempotent, true);
  assert.equal(alone.row.row_id, row.row_id);
});

test('pi_ first, then its tx_hash: the same row moves to the chain total', async () => {
  const book = newBook();
  const first = await accept(book, stripeBody({
    payment_receipt: receiptHeader({ method: 'stripe', status: 'success', reference: PI }),
  }));
  assert.equal(first.row.mpp_receipt_signed, false);
  assert.deepEqual((await buckets(book)).declared, { ousd_atomic: '250000', count: 1 });
  tempo();
  const linked = await accept(book, tempoBody({ amount: undefined, ...withPi() }));
  assert.equal(linked.row.row_id, first.row.row_id);
  assert.equal(linked.row.recorded_at, first.row.recorded_at);
  assert.equal(linked.row.evidence, 'mpp_tempo_chain_checked');
  assert.equal(linked.row.mpp_receipt_signed, false, 'an earlier unsigned receipt stays on the row');
  assert.deepEqual(linked.row.reference, { type: 'tx_hash', value: TX });
  const totals = await buckets(book);
  assert.equal(totals.rows.length, 1);
  assert.deepEqual(totals.chain, { ousd_atomic: '250000', count: 1 });
  assert.deepEqual(totals.declared, ZERO_CHAIN);
  const journal = fs.readFileSync(mppEvidenceFile(book.agent_id, storeOpts()), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(journal.map((record) => record.record), ['row', 'link']);
});

test('pi_ first and an RPC that cannot answer: still one declared payment until the chain check passes', async () => {
  const book = newBook();
  await accept(book, stripeBody());
  tempo({ eth_getTransactionReceipt: reply(429) });
  const open = await accept(book, tempoBody(withPi()));
  assert.equal(open.row.evidence, 'mpp_tempo_unchecked');
  let totals = await buckets(book);
  assert.deepEqual([totals.chain, totals.declared], [ZERO_CHAIN, { ousd_atomic: '250000', count: 1 }]);
  tempo();
  await accept(book, tempoBody(withPi()));
  totals = await buckets(book);
  assert.deepEqual([totals.chain, totals.declared], [{ ousd_atomic: '250000', count: 1 }, ZERO_CHAIN]);
  assert.equal(totals.rows.length, 1);
});

test('a chain amount that disagrees with the declared amount is held until a correction names the row', async () => {
  for (const order of ['together', 'pi_first']) {
    const book = newBook();
    tempo();
    if (order === 'pi_first') await accept(book, stripeBody({ amount: '99' }));
    const wrong = tempoBody({ amount: order === 'pi_first' ? undefined : '99', ...withPi() });
    const { row } = await accept(book, wrong);
    assert.equal(row.check.state, 'declared_amount_mismatch', order);
    assert.equal(row.check.reason, 'declared_amount_mismatch');
    assert.equal(row.evidence, 'mpp_tempo_unchecked');
    assert.equal(row.amount_atomic, '250000');
    assert.equal(row.log_index, 3);
    assert.deepEqual(row.declared, { amount_atomic: '99' });
    const inNeither = async () => {
      const totals = await buckets(book);
      assert.equal(totals.rows.length, 1);
      assert.deepEqual([totals.chain, totals.declared], [ZERO_CHAIN, ZERO_CHAIN]);
    };
    await inNeither();

    const unused = tempo();
    for (const repeat of [wrong, tempoBody(withPi()), stripeBody({ amount: '99' })]) {
      const again = await accept(book, repeat);
      assert.equal(again.idempotent, true);
      assert.deepEqual(again.row, row, 'a repeat does not clear the hold');
    }
    assert.deepEqual(unused, [], 'a held row is not checked again');
    await inNeither();

    tempo({ eth_getTransactionReceipt: reply(500) });
    const correction = tempoBody({ ...withPi(), supersedes: row.row_id });
    assert.equal((await submit(book, correction)).status, 502);
    await inNeither();

    tempo();
    const fixed = await accept(book, correction);
    assert.equal(fixed.row.row_id, row.row_id);
    assert.equal(fixed.row.check.state, 'chain_checked');
    const totals = await buckets(book);
    assert.deepEqual([totals.chain, totals.declared], [{ ousd_atomic: '250000', count: 1 }, ZERO_CHAIN]);
  }
});

test('a tx row and a pi_ row booked apart become one row when they are linked', async () => {
  const book = newBook();
  tempo();
  const chain = await accept(book, tempoBody({ receipt_ref: 'xfuel-receipt-2' }));
  const declared = await accept(book, stripeBody());
  assert.equal((await buckets(book)).rows.length, 2);
  const linked = await accept(book, tempoBody({ log_index: 3, ...withPi() }));
  assert.equal(linked.row.row_id, declared.row.row_id);
  assert.notEqual(linked.row.row_id, chain.row.row_id);
  assert.equal(linked.row.receipt_ref, 'xfuel-receipt-2');
  const totals = await buckets(book);
  assert.equal(totals.rows.length, 1);
  assert.deepEqual([totals.chain, totals.declared], [{ ousd_atomic: '250000', count: 1 }, ZERO_CHAIN]);
});

test('one pi_ cannot be linked to two transfers, nor one transfer to two pi_', async () => {
  const book = newBook();
  tempo();
  await accept(book, tempoBody(withPi()));
  const second = await submit(book, tempoBody({ reference: { type: 'tx_hash', value: TX_B }, ...withPi() }));
  assert.equal(second.status, 409);
  const otherPi = await submit(book, tempoBody(withPi(PI_B)));
  assert.equal(otherPi.status, 409);
  for (const res of [second, otherPi]) assert.doesNotMatch(res.text, /pi_|SECRET|0x/);
  assert.equal((await buckets(book)).rows.length, 1);
});

// Idempotency and storage

test('a repeat returns the stored row and appends nothing, also when requests race', async () => {
  for (const body of [tempoBody(), stripeBody(), tempoBody(withPi())]) {
    const book = newBook();
    tempo();
    const raced = await Promise.all(Array.from({ length: 5 }, () => accept(book, body)));
    assert.equal(new Set(raced.map((res) => res.row.row_id)).size, 1);
    assert.equal(raced.filter((res) => !res.idempotent).length, 1);
    const file = mppEvidenceFile(book.agent_id, storeOpts());
    const bytes = fs.readFileSync(file, 'utf8');
    const again = await accept(book, body);
    assert.equal(again.idempotent, true);
    assert.deepEqual(again.row, raced[0].row);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    const totals = await buckets(book);
    assert.equal(totals.chain.count + totals.declared.count, 1);
  }
});

test('books are isolated, files are private, and a torn line does not lose the next record', async () => {
  const [one, two] = [newBook(), newBook()];
  tempo();
  await accept(one, tempoBody());
  assert.deepEqual((await buckets(two)).rows, []);
  await accept(two, tempoBody());
  assert.equal((await buckets(two)).chain.count, 1);

  const file = mppEvidenceFile(one.agent_id, storeOpts());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.appendFileSync(file, '{"schema":"chit402.mpp_evid');
  await accept(one, stripeBody());
  assert.equal((await buckets(one)).rows.length, 2);
  const stored = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(stored, /auth_nonce|"payment"|"ref"|session|proof/);
  assert.ok(!stored.includes(one.session));
});

const journalText = (book) => fs.readFileSync(mppEvidenceFile(book.agent_id, storeOpts()), 'utf8');

const journalKinds = (book) => journalText(book).trim().split('\n').map((line) => JSON.parse(line).record);

/** The submission is refused with exactly this answer, and the journal does not change. */
async function refuse(book, body, status, field, rule) {
  const earlier = journalText(book);
  const res = await submit(book, body);
  assert.equal(res.status, status, res.text);
  assert.deepEqual(res.body, status === 409
    ? { error: 'mpp_evidence_conflict', field, rule }
    : { error: 'mpp_evidence_held', reason: 'field_malformed', field, rule });
  assert.equal(journalText(book), earlier);
}

const REF_SET = 'is already set on this row';
const NOT_CHECKED_ROW = 'does not equal the chain-checked row';
const OTHER_PI = 'is not the psp_reference already linked to this transfer';
const OTHER_TRANSFER = 'is already linked to another transfer';
const NEEDS_AMOUNT = 'is required with a psp_reference: atomic OUSD';
const SUPERSEDES = 'must name the row of this psp_reference, and that row must not be chain_checked';
const DOWN = { eth_getTransactionReceipt: () => new Response('{}', { status: 500 }) };

/** The submission returns the stored row and the journal does not change. */
async function repeats(book, body, row) {
  const earlier = journalText(book);
  const again = await accept(book, body);
  assert.equal(again.idempotent, true);
  assert.deepEqual(again.row, row);
  assert.equal(journalText(book), earlier);
}

test('journal lines that are not MPP rows are skipped and the book still reads', async () => {
  const book = newBook();
  const { row } = await accept(book, stripeBody());
  const lines = [
    { ...row, row_id: 'mpp_foreign', schema: 'other.v1' },
    { ...row, row_id: 7 },
    { ...row, row_id: 'mpp_text_reference', reference: PI },
    { ...row, row_id: 'mpp_list_reference', reference: [] },
    null,
    [],
  ];
  fs.appendFileSync(mppEvidenceFile(book.agent_id, storeOpts()), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  const totals = await buckets(book);
  assert.deepEqual(totals.rows, [row]);
  assert.deepEqual(totals.declared, { ousd_atomic: '250000', count: 1 });
});

test('a symlink in place of the journal fails closed and its target is never written', async () => {
  for (const existing of [true, false]) {
    const book = newBook();
    const target = path.join(tmp, `target-${book.agent_id}`);
    if (existing) fs.writeFileSync(target, 'keep\n');
    const file = mppEvidenceFile(book.agent_id, storeOpts());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, file);
    const res = await submit(book, stripeBody());
    assert.equal(res.status, 500, res.text);
    assert.deepEqual(res.body, { error: 'internal', code: 'mpp_submit_failed' });
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), existing);
    if (existing) assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
  }
});

test('the store throws a read error, needs the flag and a real agent id, and starts an empty file clean', async () => {
  const unreadable = newBook();
  fs.mkdirSync(mppEvidenceFile(unreadable.agent_id, storeOpts()), { recursive: true });
  assert.throws(() => readMppEvidenceRows(unreadable.agent_id, storeOpts()), { code: 'EISDIR' });

  const book = newBook();
  const file = mppEvidenceFile(book.agent_id, storeOpts());
  const dir = path.dirname(file);
  assert.equal(file, path.join(process.env.AGENTS_DIR, 'mpp-evidence', `${book.agent_id}.jsonl`));
  const files = fs.readdirSync(dir);
  const notFound = { ok: false, status: 404, body: { error: 'not_found' } };
  assert.deepEqual(await submitMppEvidence(book.agent_id, stripeBody(), { ...storeOpts(), env: {} }), notFound);
  for (const id of ['0', '01', '-1', 'abc', '../1', '1/2', '']) {
    assert.equal(mppEvidenceFile(id, storeOpts()), null, id);
    assert.deepEqual(await submitMppEvidence(id, stripeBody(), storeOpts()), notFound, id);
    assert.deepEqual(readMppEvidenceRows(id, storeOpts()), [], id);
  }
  assert.deepEqual(fs.readdirSync(dir), files);

  fs.writeFileSync(file, '');
  await accept(book, stripeBody());
  await accept(book, stripeBody({}, { value: PI_B }));
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text[0], '{');
  assert.equal(text.split('\n').length, 3, 'two records, each with one newline');

  resetMppStoreOpenCount();
  assert.deepEqual(readMppEvidenceRows(book.agent_id, { ...storeOpts(), env: {} }), []);
  assert.equal(mppStoreOpenCount(), 0, 'flag off never opens the file');
  assert.equal(readMppEvidenceRows(book.agent_id, storeOpts()).length, 2);
  assert.equal(mppStoreOpenCount(), 1);
  resetMppStoreOpenCount();
  assert.equal(mppStoreOpenCount(), 0);
  assert.deepEqual(foldMppRecords(undefined), []);
});

test('the journal lives under ledgerDir, else AGENTS_DIR, else the default data directory', () => {
  const saved = process.env.AGENTS_DIR;
  const fallback = new URL('../data/agents/mpp-evidence/7.jsonl', import.meta.url).pathname;
  try {
    assert.equal(mppEvidenceFile(7, { ledgerDir: '/ledger' }), '/ledger/mpp-evidence/7.jsonl');
    process.env.AGENTS_DIR = ' /agents ';
    assert.equal(mppEvidenceFile(7), '/agents/mpp-evidence/7.jsonl');
    process.env.AGENTS_DIR = '  ';
    assert.equal(mppEvidenceFile(7), fallback);
    delete process.env.AGENTS_DIR;
    assert.equal(mppEvidenceFile(7), fallback);
  } finally {
    process.env.AGENTS_DIR = saved;
  }
});

test('a receipt_ref can be repeated but not replaced', async () => {
  for (const body of [tempoBody(), stripeBody(), tempoBody(withPi())]) {
    const book = newBook();
    tempo();
    const { row } = await accept(book, { ...body, receipt_ref: 'xfuel-receipt-1' });
    assert.equal(row.receipt_ref, 'xfuel-receipt-1');
    await repeats(book, { ...body, receipt_ref: 'xfuel-receipt-1' }, row);
    await repeats(book, body, row);
    await refuse(book, { ...body, receipt_ref: 'xfuel-receipt-2' }, 409, 'receipt_ref', REF_SET);
  }

  const linking = newBook();
  tempo();
  await accept(linking, tempoBody({ receipt_ref: 'xfuel-receipt-1' }));
  await refuse(linking, tempoBody({ ...withPi(), receipt_ref: 'xfuel-receipt-2' }), 409, 'receipt_ref', REF_SET);

  const open = newBook();
  tempo({ eth_getTransactionReceipt: reply(500) });
  await accept(open, tempoBody({ receipt_ref: 'xfuel-receipt-1' }));
  await refuse(open, tempoBody({ receipt_ref: 'xfuel-receipt-2' }), 409, 'receipt_ref', REF_SET);

  const added = newBook();
  tempo();
  const plain = await accept(added, tempoBody());
  assert.equal('receipt_ref' in plain.row, false);
  const later = await accept(added, tempoBody({ receipt_ref: 'xfuel-receipt-3' }));
  assert.equal(later.idempotent, false);
  assert.deepEqual(journalKinds(added), ['row', 'link']);
  assert.deepEqual({ ...later.row, updated_at: undefined }, { ...plain.row, receipt_ref: 'xfuel-receipt-3', updated_at: undefined });
});

test('a chain_checked row repeats with its own payer, asset and log_index, and refuses any other', async () => {
  const book = newBook();
  tempo();
  const { row } = await accept(book, tempoBody({ payer: PAYER, asset: OUSD }));
  assert.deepEqual(row.declared, { amount_atomic: '250000', payer: PAYER, asset: OUSD });
  for (const patch of [{ payer: PAYER }, { asset: OUSD }, { payer: PAYER, asset: OUSD }]) {
    await repeats(book, tempoBody(patch), row);
  }
  const calls = tempo({ eth_getTransactionReceipt: reply(500) });
  await repeats(book, tempoBody({ log_index: 3 }), row);
  for (const [field, value] of [['payer', OTHER], ['asset', OTHER_TOKEN], ['payTo', OTHER], ['amount', '1']]) {
    await refuse(book, tempoBody({ log_index: 3, [field]: value }), 409, field, NOT_CHECKED_ROW);
  }
  assert.deepEqual(calls, [], 'a named log index needs no RPC');
});

test('a tx_hash with nothing declared has no declared key; linking a pi_ to it needs an amount', async () => {
  const book = newBook();
  tempo();
  const { row } = await accept(book, tempoBody({ amount: undefined }));
  assert.equal(row.check.state, 'chain_checked');
  assert.equal('declared' in row, false);
  for (const key of ['secondary_refs', 'memo', 'receipt_ref', 'mpp_receipt_signed', 'updated_at']) {
    assert.equal(key in row, false, key);
  }
  await repeats(book, tempoBody({ amount: undefined }), row);
  await refuse(book, tempoBody({ amount: undefined, ...withPi() }), 400, 'amount', NEEDS_AMOUNT);
  const linked = await accept(book, tempoBody(withPi()));
  await repeats(book, tempoBody({ amount: undefined, ...withPi() }), linked.row);
  assert.equal(linked.idempotent, false);
  assert.equal(linked.row.row_id, row.row_id);
  assert.deepEqual(linked.row.declared, { amount_atomic: '250000' });
  assert.deepEqual(linked.row.secondary_refs, withPi().secondary_refs);
  assert.ok(linked.row.updated_at);
  assert.deepEqual(journalKinds(book), ['row', 'link']);
  const totals = await buckets(book);
  assert.deepEqual([totals.chain, totals.declared, totals.rows.length], [{ ousd_atomic: '250000', count: 1 }, ZERO_CHAIN, 1]);

  const unlinked = newBook();
  assert.equal((await submit(unlinked, tempoBody({ amount: undefined, ...withPi() }))).status, 400);
  assert.deepEqual((await buckets(unlinked)).rows, []);
});

test('an unchecked row that declared log 5 is completed by log 5, not by log 3', async () => {
  const book = newBook();
  tempo({ eth_getTransactionReceipt: reply(500) });
  const open = await accept(book, tempoBody({ log_index: 5 }));
  assert.equal(open.row.check.state, 'could_not_check');
  assert.equal(open.row.declared.log_index, 5);
  tempo({}, { logs: [transfer(3), transfer(5), FEE] });
  const three = await accept(book, tempoBody({ log_index: 3 }));
  assert.notEqual(three.row.row_id, open.row.row_id);
  assert.equal(three.row.log_index, 3);
  const five = await accept(book, tempoBody({ log_index: 5 }));
  assert.equal(five.row.row_id, open.row.row_id);
  assert.equal(five.row.log_index, 5);
  const totals = await buckets(book);
  assert.deepEqual([totals.chain, totals.rows.length], [{ ousd_atomic: '500000', count: 2 }, 2]);
});

test('with the RPC down, another log_index is not answered with the checked row', async () => {
  const book = newBook();
  tempo({}, { logs: [transfer(3), transfer(5), FEE] });
  const checked = await accept(book, tempoBody({ log_index: 3 }));
  tempo({ eth_getTransactionReceipt: reply(500) });
  const other = await accept(book, tempoBody({ log_index: 5 }));
  assert.notEqual(other.row.row_id, checked.row.row_id);
  assert.equal(other.row.check.state, 'could_not_check');
  assert.equal(other.row.log_index, null);
  const totals = await buckets(book);
  assert.deepEqual(totals.rows[0], checked.row);
  assert.deepEqual(totals.chain, { ousd_atomic: '250000', count: 1 });
});

test('supersedes must name the unsettled row of the same pi_', async () => {
  const book = newBook();
  const one = await accept(book, stripeBody());
  const two = await accept(book, stripeBody({}, { value: PI_B }));
  for (const supersedes of [`mpp_${'0'.repeat(32)}`, two.row.row_id]) {
    await refuse(book, stripeBody({ amount: '99', supersedes }), 409, 'supersedes', SUPERSEDES);
  }
  await refuse(book, stripeBody({ amount: '99', supersedes: one.row.row_id }, { value: 'pi_3NSECRETvalue0003' }), 409, 'supersedes', SUPERSEDES);
  tempo();
  const checked = await accept(book, tempoBody(withPi()));
  assert.equal(checked.row.row_id, one.row.row_id);
  await refuse(book, tempoBody({ ...withPi(), supersedes: checked.row.row_id }), 409, 'supersedes', SUPERSEDES);
  await refuse(book, stripeBody({ supersedes: checked.row.row_id }), 409, 'supersedes', SUPERSEDES);

  const held = newBook();
  const wrong = await accept(held, tempoBody({ amount: '99', ...withPi() }));
  assert.equal(wrong.row.check.state, 'declared_amount_mismatch');
  await refuse(held, stripeBody({ supersedes: wrong.row.row_id }), 409, 'reference', 'must name the tx_hash to correct a linked row');
});

test('a pi_ linked to log 3 repeats with log 3 and is refused with log 5', async () => {
  const book = newBook();
  const calls = tempo({}, { logs: [transfer(3), transfer(5), FEE] });
  const { row } = await accept(book, tempoBody({ log_index: 3, ...withPi() }));
  assert.equal(row.log_index, 3);
  calls.length = 0;
  await refuse(book, tempoBody({ log_index: 5, ...withPi() }), 409, 'secondary_reference', OTHER_TRANSFER);
  await repeats(book, tempoBody({ log_index: 3, ...withPi() }), row);
  assert.deepEqual(calls, [], 'the stored row answers');
  tempo(DOWN);
  await repeats(book, tempoBody(), row);
});

test('a named, checked transfer takes a pi_ with the RPC down, under the same rules', async () => {
  const book = newBook();
  tempo();
  const { row } = await accept(book, tempoBody({ receipt_ref: 'xfuel-receipt-1' }));
  const calls = tempo(DOWN);
  const named = (patch) => tempoBody({ log_index: 3, ...withPi(), ...patch });
  await refuse(book, named({ amount: undefined }), 400, 'amount', NEEDS_AMOUNT);
  await refuse(book, named({ receipt_ref: 'xfuel-receipt-2' }), 409, 'receipt_ref', REF_SET);
  const linked = await accept(book, named());
  assert.equal(linked.row.row_id, row.row_id);
  assert.deepEqual(linked.row.secondary_refs, withPi().secondary_refs);
  assert.equal(linked.row.receipt_ref, 'xfuel-receipt-1');
  await refuse(book, named(withPi(PI_B)), 409, 'secondary_reference', OTHER_PI);
  assert.deepEqual(calls, []);
});

test('two transactions with the same log index are two payments', async () => {
  const book = newBook();
  tempo();
  const one = await accept(book, tempoBody());
  const other = { reference: { type: 'tx_hash', value: TX_B } };
  const two = await accept(book, tempoBody(other));
  assert.notEqual(two.row.row_id, one.row.row_id);
  assert.equal(two.row.reference.value, TX_B);
  await repeats(book, tempoBody(), one.row);
  await repeats(book, tempoBody({ ...other, log_index: 3 }), two.row);
  assert.deepEqual((await buckets(book)).chain, { ousd_atomic: '500000', count: 2 });
});

test('an unresolved row belongs to its payTo; only a mismatch with no pi_ takes a corrected payTo', async () => {
  const open = newBook();
  tempo(DOWN);
  const other = await accept(open, tempoBody({ payTo: OTHER }));
  const mine = await accept(open, tempoBody());
  assert.notEqual(mine.row.row_id, other.row.row_id);
  tempo();
  assert.equal((await accept(open, tempoBody())).row.row_id, mine.row.row_id);
  assert.deepEqual((await buckets(open)).rows[0], other.row);

  const wrong = newBook();
  const mismatch = await accept(wrong, tempoBody({ payTo: OTHER }));
  assert.equal(mismatch.row.check.reason, 'pay_to_mismatch');
  const fixed = await accept(wrong, tempoBody());
  assert.equal(fixed.row.row_id, mismatch.row.row_id);
  assert.equal(fixed.row.payTo, PAY_TO);
  assert.deepEqual(journalKinds(wrong), ['row', 'check']);

  const linked = newBook();
  const withRef = await accept(linked, tempoBody({ payTo: OTHER, ...withPi() }));
  assert.equal(withRef.row.check.state, 'mismatch');
  assert.notEqual((await accept(linked, tempoBody())).row.row_id, withRef.row.row_id);

  const unanswered = newBook();
  tempo(DOWN);
  const waiting = await accept(unanswered, tempoBody({ payTo: OTHER }));
  tempo();
  assert.notEqual((await accept(unanswered, tempoBody())).row.row_id, waiting.row.row_id);
});

test('checking an open row again keeps its pi_, records a new reason, and appends nothing when nothing changed', async () => {
  for (const body of [tempoBody(), tempoBody(withPi())]) {
    const book = newBook();
    tempo(DOWN);
    const { row } = await accept(book, body);
    await repeats(book, body, row);
    tempo({}, { receipt: { status: '0x0' } });
    const reverted = await accept(book, body);
    assert.equal(reverted.idempotent, false);
    assert.deepEqual([reverted.row.check.state, reverted.row.check.reason], ['mismatch', 'transaction_reverted']);
    tempo({ eth_chainId: '0x2105' });
    const wrongChain = await accept(book, body);
    assert.equal(wrongChain.row.check.reason, 'chain_id_mismatch');
    tempo(DOWN);
    await repeats(book, body, wrongChain.row);
    tempo();
    const checked = await accept(book, tempoBody());
    assert.equal(checked.row.row_id, row.row_id);
    assert.deepEqual(checked.row.secondary_refs, body.secondary_refs);
    assert.deepEqual(journalKinds(book), ['row', 'check', 'check', 'check']);
  }
});

test('a pi_ can be linked while the RPC is down, and an open row with a pi_ is completed first', async () => {
  const book = newBook();
  tempo(DOWN);
  const { row } = await accept(book, tempoBody({ amount: undefined }));
  await refuse(book, tempoBody({ amount: undefined, ...withPi() }), 400, 'amount', NEEDS_AMOUNT);
  const linked = await accept(book, tempoBody(withPi()));
  assert.equal(linked.row.row_id, row.row_id);
  assert.equal(linked.row.check.state, 'could_not_check');
  assert.deepEqual(linked.row.declared, { amount_atomic: '250000' });
  assert.deepEqual((await buckets(book)).declared, { ousd_atomic: '250000', count: 1 });
  assert.deepEqual(journalKinds(book), ['row', 'link']);

  const both = newBook();
  const plain = await accept(both, tempoBody({ log_index: 3 }));
  const paired = await accept(both, tempoBody(withPi()));
  assert.notEqual(paired.row.row_id, plain.row.row_id);
  tempo();
  assert.equal((await accept(both, tempoBody())).row.row_id, paired.row.row_id);
});

test('two declared amounts that disagree are both kept, with or without a chain answer', async () => {
  for (const answers of [{}, DOWN]) {
    const book = newBook();
    await accept(book, stripeBody({ amount: '99' }));
    tempo(answers);
    const { row } = await accept(book, tempoBody(withPi()));
    assert.equal(row.check.state, 'declared_amount_mismatch');
    assert.deepEqual(row.declared, { amount_atomic: '99', link_amount_atomic: '250000' });
    assert.deepEqual([row.log_index, row.amount_atomic], answers === DOWN ? [null, null] : [3, '250000']);
    const totals = await buckets(book);
    assert.deepEqual([totals.chain, totals.declared], [ZERO_CHAIN, ZERO_CHAIN]);
    tempo();
    const fixed = await accept(book, tempoBody({ ...withPi(), supersedes: row.row_id, receipt_ref: 'xfuel-receipt-9' }));
    assert.equal(fixed.row.check.state, 'chain_checked');
    assert.deepEqual(fixed.row.declared, { amount_atomic: '250000' });
    assert.deepEqual(journalKinds(book), ['row', 'link', 'correction']);
  }
});

test('addresses are compared and stored in lowercase', async () => {
  const mixed = getAddress(`0x${'ab'.repeat(20)}`);
  const token = getAddress(OUSD);
  assert.notEqual(mixed, mixed.toLowerCase());
  const book = newBook();
  tempo({}, { logs: [transfer(3, { from: mixed.toLowerCase(), to: mixed.toLowerCase() }), FEE] });
  const body = tempoBody({ payTo: mixed, payer: mixed, asset: token });
  const { row } = await accept(book, body);
  assert.equal(row.check.state, 'chain_checked');
  assert.equal(row.payTo, mixed.toLowerCase());
  assert.deepEqual(row.declared, { amount_atomic: '250000', payer: mixed.toLowerCase(), asset: OUSD });
  await repeats(book, body, row);
  await accept(book, stripeBody({ asset: token }));
});

test('a transfer linked to one pi_ cannot absorb the row of another', async () => {
  const book = newBook();
  tempo();
  await accept(book, tempoBody(withPi()));
  await accept(book, stripeBody({}, { value: PI_B }));
  await refuse(book, tempoBody(withPi(PI_B)), 409, 'secondary_reference', OTHER_PI);
  const totals = await buckets(book);
  assert.deepEqual([totals.chain.count, totals.declared.count, totals.rows.length], [1, 1, 2]);
});

test('trust totals count only a positive decimal string on a row whose evidence and state agree', () => {
  const chain = (amount, state = 'chain_checked', extra = {}) => ({
    evidence: 'mpp_tempo_chain_checked', reference: { type: 'tx_hash', value: TX }, amount_atomic: amount, check: { state }, ...extra,
  });
  const psp = (amount) => ({ evidence: 'mpp_psp_reported', reference: { type: 'psp_reference', issuer: 'stripe', value: PI }, declared: { amount_atomic: amount } });
  const none = { chain_checked_tempo_total: ZERO_CHAIN, declared_psp_total: ZERO_CHAIN };
  assert.deepEqual(mppTrustTotals([]), none);
  for (const amount of [250000, 250000n, null, undefined, '0', '007', '-1', '1.5', '1e3', '0x10', '', ' 1']) {
    assert.deepEqual(mppTrustTotals([chain(amount), psp(amount)]), none, String(amount));
  }
  const linked = { ...withPi(), declared: { amount_atomic: '5' } };
  for (const row of [
    chain('5', 'mismatch'),
    chain('5', 'could_not_check'),
    chain('5', 'chain_checked', { evidence: 'mpp_tempo_unchecked', ...linked }),
    chain('5', 'mismatch', linked),
    chain('5', 'ambiguous_transfer', linked),
    chain('5', 'declared_amount_mismatch', linked),
    { ...psp('5'), declared: undefined },
  ]) assert.deepEqual(mppTrustTotals([row]), none, JSON.stringify(row));
  assert.deepEqual(mppTrustTotals([chain('9007199254740993'), chain('2'), psp('7'), chain(null, 'could_not_check', { ...linked, evidence: 'mpp_tempo_unchecked' })]), {
    chain_checked_tempo_total: { ousd_atomic: '9007199254740995', count: 2 },
    declared_psp_total: { ousd_atomic: '12', count: 2 },
  });
});

// Book and export scope

test('export carries the same rows and totals, and both follow the read filters', async () => {
  const book = newBook();
  pushLedgerRow(book);
  pushLedgerRow(book);
  tempo();
  await accept(book, tempoBody());
  await accept(book, stripeBody());
  const exported = await readExport(book);
  assert.equal(exported.status, 200, exported.text);
  assert.equal(exported.body.mpp_rows.length, 2);
  assert.deepEqual(exported.body.totals_by_trust, (await readBook(book)).body.totals_by_trust);
  assert.equal(exported.body.totals_by_trust.signed_x402_total.usdc_atomic, '2000');
  assert.equal(exported.body.totals.usdc_sum, '2000');

  const limited = await readBook(book, { limit: 1 });
  assert.equal(limited.body.totals_by_trust.scope, 'returned_entries');
  assert.equal(limited.body.totals_by_trust.signed_x402_total.count, 1);
  const limitedExport = await readExport(book, '&limit=1');
  for (const { status, body } of [limited, limitedExport]) {
    assert.equal(status, 200);
    assert.equal(body.totals_by_trust.scope, 'returned_entries');
    assert.deepEqual(body.mpp_rows.map((row) => row.evidence), ['mpp_psp_reported'], 'the newest row stays');
    assert.deepEqual(body.totals_by_trust.chain_checked_tempo_total, ZERO_CHAIN);
    assert.deepEqual(body.totals_by_trust.declared_psp_total, { ousd_atomic: '250000', count: 1 });
  }
  pushLedgerRow(book);
  pushLedgerRow(book);
  const roomy = await readBook(book, { limit: 3 });
  assert.equal(roomy.body.totals_by_trust.scope, 'returned_entries');
  assert.equal(roomy.body.mpp_rows.length, 2, 'a limit above the row count drops nothing');
  assert.equal(roomy.body.totals_by_trust.chain_checked_tempo_total.count, 1);
  const whole = await readBook(book, { limit: 4 });
  assert.equal(whole.body.totals_by_trust.scope, 'window');
  assert.equal(whole.body.mpp_rows.length, 2);
  const past = await readBook(book, { from: '2020-01-01T00:00:00.000Z', to: '2020-01-02T00:00:00.000Z' });
  assert.deepEqual(past.body.mpp_rows, []);
  assert.deepEqual(past.body.totals_by_trust.chain_checked_tempo_total, ZERO_CHAIN);
  const filtered = await readExport(book, '&evidence=mpp_psp_reported');
  assert.deepEqual(filtered.body.mpp_rows.map((row) => row.evidence), ['mpp_psp_reported']);
  assert.deepEqual(filtered.body.totals_by_trust.chain_checked_tempo_total, ZERO_CHAIN);
});

// Held input

test('malformed and unknown input is held, stores nothing, and echoes nothing', async () => {
  const book = newBook();
  const calls = tempo();
  const tx = (value, extra = {}) => ({ reference: { type: 'tx_hash', value, ...extra } });
  const paid = (patch) => receiptHeader({ method: 'tempo', status: 'success', reference: TX, ...patch });
  const cases = [
    ['uppercase hash', tempoBody(tx(`0x${'A1'.repeat(32)}`)), 'reference.value'],
    ['short hash', tempoBody(tx(`0x${'a1'.repeat(31)}`)), 'reference.value'],
    ['pi_ in tx_hash', tempoBody(tx(PI)), 'reference.value'],
    ['other network', tempoBody({ network: 'eip155:8453' }), 'network'],
    ['no network', tempoBody({ network: undefined }), 'network'],
    ['no payTo', tempoBody({ payTo: undefined }), 'payTo', 'field_malformed', 'is missing or not in canonical form'],
    ['number amount', tempoBody({ amount: 250000 }), 'amount'],
    ['bad log_index', tempoBody({ log_index: '3' }), 'log_index'],
    ['short pi_', stripeBody({}, { value: 'pi_SECRET' }), 'reference.value'],
    ['pi_ with a symbol', stripeBody({}, { value: `${PI}-x` }), 'reference.value'],
    ['checkout session id', stripeBody({}, { value: 'cs_live_SECRETsession' }), 'reference.value'],
    ['no issuer', stripeBody({}, { issuer: undefined }), 'reference.issuer'],
    ['other issuer', stripeBody({}, { issuer: 'adyen' }), 'reference.issuer'],
    ['qualified issuer', stripeBody({}, { issuer: 'stripe/acct_SECRET' }), 'reference.issuer', 'reference_issuer_unknown', 'must be stripe'],
    ['qualified secondary issuer', tempoBody({ secondary_refs: [{ type: 'psp_reference', issuer: 'stripe/acct_SECRET', value: PI }] }), 'secondary_reference.issuer', 'reference_issuer_unknown', 'must be stripe'],
    ['no amount on pi_', stripeBody({ amount: undefined }), 'amount', 'field_malformed', 'is required with a psp_reference: atomic OUSD'],
    ['currency on pi_', stripeBody({ currency: 'usd' }), 'currency', 'field_malformed', 'must be absent: amount is atomic OUSD'],
    ['other asset on pi_', stripeBody({ asset: OTHER_TOKEN }), 'asset', 'field_malformed', 'must be OUSD'],
    ['omitted type', stripeBody({}, { type: undefined }), 'reference.type'],
    ['unlisted type', stripeBody({}, { type: 'SECRETtype' }), 'reference.type'],
    ['type none', { reference: { type: 'none' } }, 'reference.type', 'reference_type_unknown', 'must be tx_hash or psp_reference'],
    ['no reference', { amount: '1' }, 'reference'],
    ['two secondary references', tempoBody({ secondary_refs: [...withPi().secondary_refs, ...withPi(PI_B).secondary_refs] }), 'secondary_refs', 'field_malformed', 'must be an array of at most one reference'],
    ['secondary reference given twice', tempoBody({ ...withPi(), secondary_reference: withPi().secondary_refs[0] }), 'secondary_refs', 'field_malformed', 'must be absent beside secondary_reference'],
    ['secondary_refs that is not a list', tempoBody({ secondary_refs: withPi().secondary_refs[0] }), 'secondary_refs'],
    ['other schema', tempoBody({ schema: 'SECRET.v1' }), 'schema'],
    ['session intent', tempoBody({ intent: 'session' }), 'method'],
    ['session method', tempoBody({ method: 'tempo/session' }), 'method'],
    ['session channel', tempoBody({ channelId: TX }), 'method', 'method_unknown', 'is not a known charge method'],
    ['session channel in reference', tempoBody(tx(TX, { channelId: TX })), 'method'],
    ['failed receipt', tempoBody({ payment_receipt: paid({ status: 'failed-SECRET' }) }), 'payment_receipt.status'],
    ['receipt with no status', tempoBody({ payment_receipt: paid({ status: undefined }) }), 'payment_receipt.status', 'payment_receipt_status_mismatch', 'must be success'],
    ['receipt for another payment', tempoBody({ payment_receipt: paid({ reference: TX_B }) }), 'payment_receipt.reference'],
    ['receipt that is not base64url', tempoBody({ payment_receipt: '{"SECRET"}' }), 'payment_receipt'],
    ['receipt_ref with a path', tempoBody({ receipt_ref: '../SECRET' }), 'receipt_ref', 'field_malformed', 'must be a receipt id'],
    ['supersedes that is not a row id', tempoBody({ supersedes: 'SECRET' }), 'supersedes', 'field_malformed', 'must be a row_id'],
  ];
  for (const [name, body, field, reason, rule] of cases) {
    const res = await submit(book, { ...body, idempotency_key: IDEMPOTENCY, payer: PAYER });
    assert.equal(res.status, 400, `${name}: ${res.text}`);
    assert.deepEqual(Object.keys(res.body), ['error', 'reason', 'field', 'rule'], name);
    assert.equal(res.body.error, 'mpp_evidence_held', name);
    assert.equal(res.body.field, field, name);
    if (rule) assert.deepEqual([res.body.reason, res.body.rule], [reason, rule], name);
    assert.doesNotMatch(res.text, /pi_|SECRET|0x[0-9a-fA-F]{8}|cs_/, name);
    assert.ok(!res.text.includes(book.session), name);
  }
  const twice = JSON.stringify({ session: book.session, ...tempoBody() }).replace('"amount":"250000"', '"amount":"1","amount":"250000"');
  const duplicate = await http('POST', `/v1/agents/${book.agent_id}/book/mpp`, twice);
  assert.equal(duplicate.status, 400);
  assert.deepEqual(duplicate.body, {
    error: 'mpp_evidence_held', reason: 'field_malformed', field: 'document', rule: 'must not repeat a name',
  });
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(mppEvidenceFile(book.agent_id, storeOpts())), false);
});

test('a JSON body that is not an object is 400, never 500', async () => {
  const book = newBook();
  const route = `/v1/agents/${book.agent_id}/book/mpp`;
  const list = await http('POST', route, '[]', { 'x-xfuel-session': book.session });
  assert.equal(list.status, 400);
  const hold = { error: 'mpp_evidence_held', reason: 'field_malformed', field: 'document', rule: 'must be a JSON object' };
  assert.deepEqual(list.body, hold);
  // The global parser refuses a bare null before the route, so the route's own hold is checked directly.
  assert.equal((await http('POST', route, 'null', { 'x-xfuel-session': book.session })).status, 400);
  for (const body of [null, undefined, [], 'text', 7]) {
    assert.deepEqual(await submitMppEvidence(book.agent_id, body, storeOpts()), { ok: false, status: 400, body: hold });
  }
  assert.equal(fs.existsSync(mppEvidenceFile(book.agent_id, storeOpts())), false);
});

test('logs never carry references, addresses, idempotency keys, or possession', async () => {
  const book = newBook();
  tempo();
  const secretBody = { idempotency_key: IDEMPOTENCY, payer: PAYER, proof: PROOF };
  await submit(book, tempoBody({ ...withPi(), ...secretBody }));
  await submit(book, stripeBody({ ...secretBody }, { value: `${PI}-x` }));
  await submit(book, tempoBody({ ...withPi(PI_B), ...secretBody }));
  tempo({ eth_getTransactionReceipt: reply(500) });
  await submit(book, tempoBody({ reference: { type: 'tx_hash', value: TX_B }, ...withPi(PI_B), ...secretBody }));
  await readBook(book);

  // A storage fault reaches the route's own error log.
  const broken = newBook();
  fs.mkdirSync(mppEvidenceFile(broken.agent_id, storeOpts()), { recursive: true });
  const failed = await submit(broken, stripeBody(secretBody));
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: 'internal', code: 'mpp_submit_failed' });
  assert.match(logs, /POST book\/mpp error/, 'the log capture works');
  for (const secret of ['pi_', 'SECRET', PAYER, PAY_TO, TX, TX_B, book.session, broken.session]) {
    assert.ok(!logs.includes(secret), `the log repeats ${secret.slice(0, 6)}`);
  }
});

// Public surfaces

test('public and unauthenticated reads never show MPP rows', async () => {
  const book = newBook();
  const taskId = `xfuel-${crypto.randomUUID()}`;
  const at = '2026-09-26T17:27:32.000Z';
  const task = {
    taskId,
    status: 'completed',
    createdAt: at,
    updatedAt: at,
    intent: { type: 'inference_request', paymentRail: 'usdc', paymentRef: `base:0x${'cd'.repeat(32)}`, amount: '2000', modelId: 'theta/qwen3' },
    meta: { payerWallet: OTHER, payTo: SPONSOR, provider: 'theta-edgecloud', chain: 'base' },
    result: { provider: 'theta-edgecloud', model: 'theta/qwen3' },
  };
  task.issuerSignature = (await buildReceipt(task, { baseUrl: base, persistSignature: true, agentId: book.agent_id })).issuer_signature;
  getAIListener().activeTasks.set(taskId, task);
  const entry = pushLedgerRow(book, { task_id: taskId });
  const probes = async () => Promise.all([
    http('GET', `/receipt/${taskId}?format=json`),
    http('GET', `/receipt/${taskId}`, undefined, { accept: 'text/html' }),
    http('GET', `/receipt/${taskId}/preimage`),
    http('GET', '/public/export/hemei-treasury?format=json'),
    http('GET', `/v1/agents/${book.agent_id}/book`),
    http('POST', `/v1/agents/${book.agent_id}/book`, {}),
    http('POST', `/v1/agents/${book.agent_id}/book`, { session: 'wrong-session' }),
    http('GET', `/v1/agents/${book.agent_id}/book/export?format=json`),
    http('GET', '/health'),
    http('GET', '/v1/models'),
  ]);
  const earlier = await probes();
  assert.equal(earlier[0].status, 200, earlier[0].text);
  assert.equal(earlier[1].status, 200);
  assert.equal(earlier[2].status, 200, earlier[2].text);
  const frozen = JSON.stringify([entry, getAIListener().activeTasks.get(taskId)]);
  tempo({}, { logs: [transfer(3), memoTransfer(4), FEE] });
  await accept(book, tempoBody({ ...withPi(), receipt_ref: taskId }));
  assert.equal(JSON.stringify([entry, getAIListener().activeTasks.get(taskId)]), frozen, 'the ledger row and the receipt are not touched');
  const later = await probes();
  later.forEach((res, index) => {
    assert.equal(res.status, earlier[index].status, `probe ${index}`);
    assert.doesNotMatch(res.text, /mpp_|chit402\.mpp|psp_reference|declared_psp|chain_checked_tempo|pi_3N|totals_by_trust/, `probe ${index}`);
    for (const value of [TX, PAYER, PAY_TO, MEMO]) assert.ok(!res.text.includes(value), `probe ${index}`);
  });
  assert.deepEqual(Object.keys(later[0].body), Object.keys(earlier[0].body));
});
