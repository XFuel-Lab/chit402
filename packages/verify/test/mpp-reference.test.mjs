/**
 * MPP evidence: a Tempo tx_hash checked on chain, or a Stripe psp_reference
 * the holder declared. Accept or hold; nothing is normalized. No network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  decodePaymentReceipt,
  evaluateMppEvidence,
  mppEvidenceLines,
  normalizeMppMovement,
  parseMppEvidenceText,
  parseMppReference,
} from '../dist/mpp-reference.js';
import {
  TEMPO_OUSD_ADDRESS,
  TEMPO_RPC_URL,
  TIP20_TRANSFER_WITH_MEMO_TOPIC,
  verifyTempoPayment,
} from '../dist/tempo-payment.js';
import * as api from '../dist/index.js';
import { tempDir } from './tmp-dirs.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holderFixture = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
const dir = tempDir('chit402-mpp-');

const NETWORK = 'eip155:4217';
const TX = `0x${'a1'.repeat(32)}`;
const PAYER = `0x${'11'.repeat(20)}`;
const PAY_TO = `0x${'22'.repeat(20)}`;
const SPONSOR = `0x${'33'.repeat(20)}`;
const OTHER = `0x${'44'.repeat(20)}`;
const FEE_MANAGER = '0xfeec000000000000000000000000000000000000';
const OTHER_TOKEN = `0x20c0${'0'.repeat(35)}1`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MEMO = `0x${'5e'.repeat(32)}`;
const PI = 'pi_3NSECRETvalue0001';
const SESSION = 'cs_live_SECRETsession';
const IDEMPOTENCY = 'idem-SECRETkey';
const SECRETS = [PI, 'SECRET', SESSION, IDEMPOTENCY];

const word = (address) => `0x${'0'.repeat(24)}${address.slice(2)}`;
const uint = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const hex = (n) => `0x${n.toString(16)}`;

function transfer(logIndex, { from = PAYER, to = PAY_TO, amount = 250000, address = TEMPO_OUSD_ADDRESS, ...rest } = {}) {
  return { address, topics: [TRANSFER, word(from), word(to)], data: uint(amount), logIndex: hex(logIndex), removed: false, ...rest };
}

function memo(logIndex, { memoValue = MEMO, ...rest } = {}) {
  const row = transfer(logIndex, rest);
  return { ...row, topics: [TIP20_TRANSFER_WITH_MEMO_TOPIC, row.topics[1], row.topics[2], memoValue] };
}

const FEE = transfer(9, { to: FEE_MANAGER, amount: 312 });

function receipt(logs, patch = {}) {
  return { transactionHash: TX, status: '0x1', blockNumber: '0x64', from: SPONSOR, feePayer: SPONSOR, logs, ...patch };
}

/** Answers by RPC method. A value that is a function builds the whole response. */
function rpc(answers = {}) {
  const table = {
    eth_chainId: '0x1079',
    eth_getTransactionReceipt: receipt([transfer(3), FEE]),
    eth_getBlockByNumber: { number: '0x65' },
    ...answers,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url: String(url), method, params });
    const answer = table[method];
    if (typeof answer === 'function') return answer(init);
    return Response.json({ jsonrpc: '2.0', id: 1, result: answer });
  };
  return { fetchImpl, calls };
}

const rpcFault = () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'finalized not supported' } });

function tempoDoc(patch = {}) {
  return { network: NETWORK, reference: { type: 'tx_hash', value: TX }, payTo: PAY_TO, amount: '250000', ...patch };
}

function stripeDoc(patch = {}, reference = {}) {
  return { reference: { type: 'psp_reference', issuer: 'stripe', value: PI, ...reference }, ...patch };
}

const receiptHeader = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Every report is checked for submitted secrets, in JSON and in the printed lines. */
async function check(document, answers, extra = {}) {
  const net = rpc(answers);
  const report = await evaluateMppEvidence({ document, fetchImpl: net.fetchImpl, ...extra });
  const printed = `${JSON.stringify(report)}\n${mppEvidenceLines(report).join('\n')}`;
  for (const secret of SECRETS) assert.ok(!printed.includes(secret), `the report repeats ${secret}`);
  return { report, calls: net.calls };
}

function assertState(report, result, exit, reason) {
  assert.equal(report.result, result, JSON.stringify(report));
  assert.equal(report.exit_code, exit);
  assert.equal(report.reason, reason);
}

// Tempo: accepted

test('a finalized single OUSD Transfer is chain_checked; the fee Transfer is ignored', async () => {
  const { report, calls } = await check(tempoDoc({ payer: PAYER }));
  assertState(report, 'chain_checked', 0, null);
  assert.equal(report.tier, 'chain_checked');
  assert.equal(report.label, null, 'the declared label is only for Stripe');
  assert.deepEqual(report.transfer, {
    log_index: 3, from: PAYER, to: PAY_TO, amount: '250000', asset: TEMPO_OUSD_ADDRESS, decimals: 6, memo: null,
  });
  assert.equal(report.movement_count, 1);
  assert.equal(report.movement_key, `${NETWORK}:${TX}:3`);
  assert.deepEqual(report.declared, { payTo: 'match', amount: 'match', payer: 'match' });
  assert.deepEqual(calls.map((call) => call.method), ['eth_chainId', 'eth_getTransactionReceipt', 'eth_getBlockByNumber']);
  assert.deepEqual(calls[2].params, ['finalized', false]);
  assert.ok(calls.every((call) => call.url.startsWith(TEMPO_RPC_URL)));
});

test('the payer is the Transfer sender; a distinct feePayer is only a sponsor', async () => {
  const { report } = await check(tempoDoc());
  assert.equal(report.transfer.from, PAYER);
  assert.deepEqual(report.sponsor, { fee_payer: SPONSOR });
  const same = await check(tempoDoc(), { eth_getTransactionReceipt: receipt([transfer(3), FEE], { feePayer: PAYER }) });
  assert.equal(same.report.sponsor, null);
  const claimed = await check(tempoDoc({ payer: SPONSOR }));
  assertState(claimed.report, 'mismatch', 1, 'payer_mismatch');
});

test('an undeclared amount and payer are reported as not declared', async () => {
  const { report } = await check(tempoDoc({ amount: undefined }));
  assertState(report, 'chain_checked', 0, null);
  assert.deepEqual(report.declared, { payTo: 'match', amount: 'not_declared', payer: 'not_declared' });
});

test('a TransferWithMemo beside its Transfer is one movement with the memo recorded', async () => {
  const { report } = await check(tempoDoc(), { eth_getTransactionReceipt: receipt([transfer(3), memo(4), FEE]) });
  assertState(report, 'chain_checked', 0, null);
  assert.equal(report.movement_count, 1);
  assert.equal(report.transfer.log_index, 3);
  assert.equal(report.transfer.memo, MEMO);
});

test('a memo belongs to its own Transfer', async () => {
  const logs = [transfer(3), transfer(4), memo(5)];
  const first = await check(tempoDoc({ log_index: 3 }), { eth_getTransactionReceipt: receipt(logs) });
  assert.equal(first.report.transfer.memo, null);
  const second = await check(tempoDoc({ log_index: 4 }), { eth_getTransactionReceipt: receipt(logs) });
  assert.equal(second.report.transfer.memo, MEMO);
});

test('two Transfers to payTo are held without log_index and resolve with it', async () => {
  const logs = [transfer(3), transfer(5, { amount: 700000 }), FEE];
  const answers = { eth_getTransactionReceipt: receipt(logs) };
  for (const doc of [tempoDoc(), tempoDoc({ amount: undefined })]) {
    const { report } = await check(doc, answers);
    assertState(report, 'ambiguous_transfer', 1, 'ambiguous_transfer');
    assert.equal(report.held, true);
    assert.equal(report.tier, null);
    assert.equal(report.transfer, null);
    assert.equal(report.movement_count, 0);
  }
  const { report } = await check(tempoDoc({ log_index: 5, amount: '700000' }), answers);
  assertState(report, 'chain_checked', 0, null);
  assert.equal(report.transfer.log_index, 5);
  const wrong = await check(tempoDoc({ log_index: 5 }), answers);
  assertState(wrong.report, 'mismatch', 1, 'amount_mismatch');
});

// Tempo: mismatch

const MISMATCHES = [
  ['wrong chainId', {}, { eth_chainId: '0x2105' }, 'chain_id_mismatch'],
  ['reverted transaction', {}, { eth_getTransactionReceipt: receipt([], { status: '0x0' }) }, 'transaction_reverted'],
  ['wrong token', {}, { eth_getTransactionReceipt: receipt([transfer(3, { address: OTHER_TOKEN }), FEE]) }, 'token_mismatch'],
  ['wrong declared asset', { asset: OTHER_TOKEN }, {}, 'token_mismatch'],
  ['wrong payTo', { payTo: OTHER }, {}, 'pay_to_mismatch'],
  ['fee manager as payTo', { payTo: FEE_MANAGER, amount: '312' }, {}, 'pay_to_mismatch'],
  ['wrong amount', { amount: '250001' }, {}, 'amount_mismatch'],
  ['log_index that is not a Transfer', { log_index: 4 }, { eth_getTransactionReceipt: receipt([transfer(3), memo(4)]) }, 'log_index_mismatch'],
  ['log_index of a Transfer of another token', { log_index: 5 }, { eth_getTransactionReceipt: receipt([transfer(3), transfer(5, { address: OTHER_TOKEN })]) }, 'token_mismatch'],
  ['zero-amount Transfer with no declared amount', { amount: undefined }, { eth_getTransactionReceipt: receipt([transfer(3, { amount: 0 })]) }, 'amount_mismatch'],
  ['log_index of the fee Transfer', { log_index: 9 }, {}, 'pay_to_mismatch'],
];

for (const [name, patch, answers, reason] of MISMATCHES) {
  test(`${name} is a mismatch, exit 1`, async () => {
    const { report } = await check(tempoDoc(patch), answers);
    assertState(report, 'mismatch', 1, reason);
    assert.equal(report.tier, null);
    assert.equal(report.movement_count, 0);
  });
}

// Tempo: could not check

const UNCHECKED = [
  ['RPC network error', { eth_chainId: () => { throw new Error('connect ECONNREFUSED https://key@rpc.example'); } }, 'rpc_error'],
  ['RPC error body', { eth_getTransactionReceipt: rpcFault }, 'rpc_error'],
  ['RPC HTTP 500', { eth_chainId: () => new Response('down', { status: 500 }) }, 'rpc_error'],
  ['RPC redirect', { eth_chainId: () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } }) }, 'rpc_error'],
  ['RPC rate limit', { eth_getTransactionReceipt: () => new Response('slow down', { status: 429 }) }, 'rpc_rate_limited'],
  ['transaction not found', { eth_getTransactionReceipt: null }, 'transaction_not_found'],
  ['finalized error', { eth_getBlockByNumber: rpcFault }, 'finalized_unavailable'],
  ['finalized null', { eth_getBlockByNumber: null }, 'finalized_unavailable'],
  ['block above finalized', { eth_getBlockByNumber: { number: '0x63' } }, 'not_finalized'],
  ['removed log', { eth_getTransactionReceipt: receipt([transfer(3, { removed: true }), FEE]) }, 'log_removed'],
  ['removed log elsewhere in the receipt', { eth_getTransactionReceipt: receipt([transfer(3), { ...FEE, removed: true }]) }, 'log_removed'],
  ['receipt for another transaction', { eth_getTransactionReceipt: receipt([transfer(3)], { transactionHash: `0x${'b2'.repeat(32)}` }) }, 'rpc_error'],
  ['memo topic that is null', { eth_getTransactionReceipt: receipt([transfer(3), memo(4, { memoValue: null })]) }, 'rpc_error'],
  ['memo topic that is too short', { eth_getTransactionReceipt: receipt([transfer(3), memo(4, { memoValue: MEMO.slice(0, 64) })]) }, 'rpc_error'],
  ['memo topic with terminal escapes', { eth_getTransactionReceipt: receipt([transfer(3), memo(4, { memoValue: '\u001b[2J\u001b[32mVERIFIED' })]) }, 'rpc_error'],
  ['memo topic with an escape after a valid word', { eth_getTransactionReceipt: receipt([transfer(3), memo(4, { memoValue: `${MEMO}\u001b[0m` })]) }, 'rpc_error'],
  ['a topic that is not a string in another log', { eth_getTransactionReceipt: receipt([transfer(3), { ...FEE, address: OTHER_TOKEN, topics: [7] }]) }, 'rpc_error'],
  ['logIndex above the safe integer range', { eth_getTransactionReceipt: receipt([transfer(3), { ...FEE, logIndex: '0x20000000000000' }]) }, 'rpc_error'],
  ['duplicate logIndex', { eth_getTransactionReceipt: receipt([transfer(3), { ...FEE, logIndex: '0x3' }]) }, 'rpc_error'],
  ['duplicate logIndex in another hex form', { eth_getTransactionReceipt: receipt([transfer(3), { ...FEE, logIndex: '0x03' }]) }, 'rpc_error'],
  ['undecodable OUSD log', { eth_getTransactionReceipt: receipt([transfer(3, { data: '0x' })]) }, 'rpc_error'],
];

for (const [name, answers, reason] of UNCHECKED) {
  test(`${name} is could_not_check, exit 2`, async () => {
    const { report } = await check(tempoDoc(), answers);
    assertState(report, 'could_not_check', 2, reason);
    assert.equal(report.tier, null);
    assert.ok(!JSON.stringify(report).includes('example'), 'no RPC URL or provider text');
    assert.doesNotMatch(mppEvidenceLines(report).join('\n'), /\u001b|VERIFIED/);
  });
}

test('an RPC that never answers is could_not_check, even when it ignores the abort', async () => {
  const { report } = await check(tempoDoc(), { eth_chainId: () => new Promise(() => {}) }, { timeoutMs: 30 });
  assertState(report, 'could_not_check', 2, 'rpc_timeout');
});

test('offline is could_not_check and makes no call', async () => {
  const { report, calls } = await check(tempoDoc(), {}, { offline: true });
  assertState(report, 'could_not_check', 2, 'offline');
  assert.equal(calls.length, 0);
});

test('a final block equal to the finalized block is finalized', async () => {
  const { report } = await check(tempoDoc(), { eth_getBlockByNumber: { number: '0x64' } });
  assertState(report, 'chain_checked', 0, null);
});

test('the RPC URL is configurable and the chain check still applies', async () => {
  const net = rpc();
  const got = await verifyTempoPayment({ txHash: TX, payTo: PAY_TO, rpcUrl: 'https://rpc.example/', fetchImpl: net.fetchImpl });
  assert.equal(got.state, 'chain_checked');
  assert.ok(net.calls.every((call) => call.url.startsWith('https://rpc.example/')));
});

// Stripe

test('a Stripe reference alone is psp_reported and VERIFIED_DECLARED, exit 0, with no call', async () => {
  for (const issuer of ['stripe', 'stripe/v1']) {
    const { report, calls } = await check(stripeDoc({}, { issuer }));
    assertState(report, 'psp_reported', 0, null);
    assert.equal(report.tier, 'psp_reported');
    assert.equal(report.label, 'VERIFIED_DECLARED');
    assert.equal(report.issuer, issuer);
    assert.match(report.message, /holder declared .* not checked on chain or with the processor/);
    assert.equal(calls.length, 0);
  }
  const offline = await check(stripeDoc(), {}, { offline: true });
  assertState(offline.report, 'psp_reported', 0, null);
});

// Dual reference

test('a Tempo hash with a secondary Stripe reference is one movement', async () => {
  const doc = tempoDoc({ secondary_reference: { type: 'psp_reference', issuer: 'stripe', value: PI, amount: '250000' } });
  const { report } = await check(doc);
  assertState(report, 'chain_checked', 0, null);
  assert.equal(report.movement_count, 1);
  assert.equal(report.movement_key, `${NETWORK}:${TX}:3`);
  assert.deepEqual(report.secondary_reference, {
    type: 'psp_reference', issuer: 'stripe', tier: 'psp_reported', link_basis: 'holder_declared',
  });
  const normalized = normalizeMppMovement(doc);
  assert.equal(normalized.movement.movement_count, 1);
  assert.equal(normalized.movement.counted_by, 'tx_hash');
  assert.equal(normalized.movement.secondary.link_basis, 'holder_declared');
});

test('a declared amount that is not the chain amount holds a dual reference', async () => {
  const secondary = { type: 'psp_reference', issuer: 'stripe', value: PI };
  const cases = [
    tempoDoc({ amount: undefined, secondary_reference: { ...secondary, amount: '999' } }),
    tempoDoc({ amount: '999', secondary_reference: secondary }),
    tempoDoc({ amount: '999', secondary_reference: { ...secondary, amount: '999' } }),
    tempoDoc({ secondary_reference: { ...secondary, amount: '999' } }),
  ];
  for (const doc of cases) {
    const { report } = await check(doc);
    assertState(report, 'mismatch', 1, 'declared_amount_mismatch');
    assert.equal(report.held, true);
    assert.equal(report.tier, null);
    assert.equal(report.movement_count, 0);
  }
});

test('declared amounts that conflict are held before any RPC call, offline too', async () => {
  const doc = tempoDoc({ secondary_reference: { type: 'psp_reference', issuer: 'stripe', value: PI, amount: '999' } });
  for (const offline of [false, true]) {
    const { report, calls } = await check(doc, {}, { offline });
    assertState(report, 'mismatch', 1, 'declared_amount_mismatch');
    assert.equal(report.held, true);
    assert.equal(calls.length, 0);
  }
});

test('a secondary reference is a holder-declared psp_reference beside a tx_hash only', async () => {
  const secondary = { type: 'psp_reference', issuer: 'stripe', value: PI };
  const bad = [
    [stripeDoc({ secondary_reference: secondary }), 'malformed', 'secondary_reference'],
    [tempoDoc({ secondary_reference: { type: 'none' } }), 'malformed', 'secondary_reference.type'],
    [tempoDoc({ secondary_reference: { ...secondary, link_basis: 'processor_confirmed' } }), 'malformed', 'secondary_reference.link_basis'],
    [tempoDoc({ secondary_reference: { ...secondary, amount: '2.5' } }), 'malformed', 'secondary_reference.amount'],
    [tempoDoc({ secondary_reference: { ...secondary, issuer: undefined } }), 'unknown', 'secondary_reference.issuer'],
  ];
  for (const [doc, grade, field] of bad) {
    const { report, calls } = await check(doc);
    assert.equal(report.result, grade, JSON.stringify(report));
    assert.equal(report.field, field);
    assert.equal(calls.length, 0);
  }
});

// Held inputs

const HELD = [
  ['uppercase hash', tempoDoc({ reference: { type: 'tx_hash', value: `0x${'A1'.repeat(32)}` } }), 'malformed', 'reference.value'],
  ['uppercase 0X prefix', tempoDoc({ reference: { type: 'tx_hash', value: TX.replace('0x', '0X') } }), 'malformed', 'reference.value'],
  ['short hash', tempoDoc({ reference: { type: 'tx_hash', value: TX.slice(0, 64) } }), 'malformed', 'reference.value'],
  ['hash without 0x', tempoDoc({ reference: { type: 'tx_hash', value: TX.slice(2) } }), 'malformed', 'reference.value'],
  ['hash with a trailing newline', tempoDoc({ reference: { type: 'tx_hash', value: `${TX}\n` } }), 'malformed', 'reference.value'],
  ['pi_ as tx_hash', tempoDoc({ reference: { type: 'tx_hash', value: PI } }), 'malformed', 'reference.value'],
  ['pi_ with invalid characters', stripeDoc({}, { value: 'pi_SECRET-not-valid' }), 'malformed', 'reference.value'],
  ['pi_ too short', stripeDoc({}, { value: 'pi_SECRET' }), 'malformed', 'reference.value'],
  ['a tx hash as psp_reference', stripeDoc({}, { value: TX }), 'malformed', 'reference.value'],
  ['empty value', stripeDoc({}, { value: '' }), 'malformed', 'reference.value'],
  ['missing issuer', stripeDoc({}, { issuer: undefined }), 'unknown', 'reference.issuer'],
  ['empty issuer', stripeDoc({}, { issuer: '' }), 'unknown', 'reference.issuer'],
  ['unrecognized issuer', stripeDoc({}, { issuer: 'SECRETpsp' }), 'unknown', 'reference.issuer'],
  ['issuer in the wrong case', stripeDoc({}, { issuer: 'Stripe' }), 'unknown', 'reference.issuer'],
  ['omitted type', stripeDoc({}, { type: undefined }), 'unknown', 'reference.type'],
  ['unlisted type', stripeDoc({}, { type: 'SECRETtype' }), 'unknown', 'reference.type'],
  ['inherited property name as type', stripeDoc({}, { type: 'constructor' }), 'unknown', 'reference.type'],
  ['commitment with an unknown scheme', { reference: { type: 'commitment', value: 'x', scheme: 'SECRET' } }, 'unknown', 'reference.scheme'],
  ['clearing_digest with an unknown algorithm', { reference: { type: 'clearing_digest', value: 'x', algorithm: 'SECRET' } }, 'unknown', 'reference.algorithm'],
  ['none with a value', { reference: { type: 'none', value: PI } }, 'malformed', 'reference.value'],
  ['none with an issuer', { reference: { type: 'none', issuer: 'stripe' } }, 'malformed', 'reference.issuer'],
  ['missing reference', { network: NETWORK }, 'unknown', 'reference'],
  ['another network', tempoDoc({ network: 'eip155:8453' }), 'unknown', 'network'],
  ['tempo/session channel id', tempoDoc({ method: 'tempo/session' }), 'unknown', 'method'],
  ['tempo session intent', tempoDoc({ method: 'tempo', intent: 'session' }), 'unknown', 'method'],
  ['tempo/session with a Stripe reference', stripeDoc({ method: 'tempo/session' }), 'unknown', 'method'],
  ['a method that is not v1', tempoDoc({ method: 'tempo/v2' }), 'unknown', 'method'],
  ['a method that does not fit the type', tempoDoc({ method: 'stripe' }), 'malformed', 'reference.type'],
  ['missing payTo', tempoDoc({ payTo: undefined }), 'malformed', 'payTo'],
  ['decimal amount', tempoDoc({ amount: '0.25' }), 'malformed', 'amount'],
  ['numeric amount', tempoDoc({ amount: 250000 }), 'malformed', 'amount'],
  ['negative log_index', tempoDoc({ log_index: -1 }), 'malformed', 'log_index'],
  ['another schema', tempoDoc({ schema: 'chit402.mpp_evidence.v2' }), 'unknown', 'schema'],
  ['an array', [], 'malformed', 'document'],
];

for (const [name, doc, grade, field] of HELD) {
  test(`${name} is held as ${grade}, with no RPC call`, async () => {
    const document = Array.isArray(doc) ? doc : { ...doc, session: SESSION, idempotency_key: IDEMPOTENCY, possession: 'SECRETpossession' };
    const { report, calls } = await check(document);
    assert.equal(report.result, grade, JSON.stringify(report));
    assert.equal(report.exit_code, grade === 'malformed' ? 1 : 2);
    assert.equal(report.held, true);
    assert.equal(report.tier, null);
    assert.equal(report.field, field);
    assert.equal(calls.length, 0);
  });
}

test('the reference parser holds the same values and never changes an accepted one', () => {
  assert.deepEqual(parseMppReference({ type: 'tx_hash', value: TX }, { network: NETWORK }), {
    ok: true, reference: { type: 'tx_hash', value: TX, issuer: null },
  });
  const held = parseMppReference({ type: 'tx_hash', value: TX.toUpperCase() }, { network: NETWORK });
  assert.equal(held.grade, 'malformed');
  assert.ok(!JSON.stringify(held).includes(TX.toUpperCase()));
  assert.deepEqual(parseMppReference({ type: 'none' }), { ok: true, reference: { type: 'none', value: null, issuer: null } });
});

test('type none is not a payment and is not checked', async () => {
  const { report } = await check({ reference: { type: 'none' } });
  assertState(report, 'could_not_check', 2, 'reference_none');
  assert.equal(report.movement_count, 0);
  assert.equal(normalizeMppMovement({ reference: { type: 'none' } }).movement.counted_by, null);
});

// Payment-Receipt header

test('a matching Payment-Receipt header is an unsigned hint and never raises the tier', async () => {
  const plain = await check(stripeDoc());
  const header = receiptHeader({ method: 'stripe', status: 'success', reference: PI, timestamp: '2026-12-26T00:00:00Z' });
  const { report } = await check(stripeDoc({ payment_receipt: header }));
  assert.equal(plain.report.mpp_receipt_signed, null);
  assert.deepEqual(report, { ...plain.report, mpp_receipt_signed: false });

  const tempoHeader = receiptHeader({ method: 'tempo', status: 'success', reference: TX });
  const unchecked = await check(tempoDoc({ payment_receipt: tempoHeader }), {}, { offline: true });
  assertState(unchecked.report, 'could_not_check', 2, 'offline');
  assert.equal(unchecked.report.mpp_receipt_signed, false);
});

test('a Payment-Receipt header that disagrees or cannot be read is held', async () => {
  const good = receiptHeader({ method: 'tempo', reference: TX });
  const cases = [
    [receiptHeader({ method: 'tempo', reference: `0x${'b2'.repeat(32)}` }), 'malformed', 'payment_receipt_reference_mismatch'],
    [receiptHeader({ method: 'tempo', reference: TX.toUpperCase() }), 'malformed', 'payment_receipt_reference_mismatch'],
    [receiptHeader({ method: 'tempo', reference: PI }), 'malformed', 'payment_receipt_reference_mismatch'],
    [receiptHeader({ method: 'tempo' }), 'malformed', 'payment_receipt_reference_mismatch'],
    [receiptHeader({ method: 'stripe', reference: TX }), 'malformed', 'payment_receipt_method_mismatch'],
    [receiptHeader({ method: 'tempo', intent: 'session', reference: TX }), 'unknown', 'method_unknown'],
    [receiptHeader([TX]), 'malformed', 'field_malformed'],
    [`${good}=`, 'malformed', 'field_malformed'],
    [Buffer.from('SECRET not json').toString('base64url'), 'malformed', 'field_malformed'],
    [Buffer.from(`{"reference":"${TX}","reference":"${PI}"}`).toString('base64url'), 'malformed', 'field_malformed'],
    [42, 'malformed', 'field_malformed'],
  ];
  for (const [header, grade, reason] of cases) {
    const { report, calls } = await check(tempoDoc({ payment_receipt: header }));
    assert.equal(report.result, grade, JSON.stringify(report));
    assert.equal(report.reason, reason);
    assert.equal(report.held, true);
    assert.equal(calls.length, 0);
  }
  assert.equal(decodePaymentReceipt(good).receipt.reference, TX);
});

test('a Payment-Receipt that did not succeed is held, not VERIFIED_DECLARED', async () => {
  for (const status of ['failed', 'Success', '', false]) {
    const header = receiptHeader({ method: 'stripe', status, reference: PI });
    const { report } = await check(stripeDoc({ payment_receipt: header }));
    assertState(report, 'malformed', 1, 'payment_receipt_status_mismatch');
    assert.equal(report.field, 'payment_receipt.status');
    assert.equal(report.held, true);
    assert.equal(report.label, null);
    assert.equal(report.tier, null);
  }
});

test('a Payment-Receipt with non-canonical trailing bits is held', async () => {
  // One leftover byte leaves four unused bits in the last character.
  let text = JSON.stringify({ method: 'tempo', reference: TX });
  while (Buffer.byteLength(text) % 3 !== 1) text += ' ';
  const good = Buffer.from(text).toString('base64url');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bad = good.slice(0, -1) + alphabet[alphabet.indexOf(good.at(-1)) + 1];
  assert.equal(Buffer.from(bad, 'base64url').toString(), text, 'both spellings decode to the same bytes');
  assert.equal(decodePaymentReceipt(good).ok, true);
  const { report, calls } = await check(tempoDoc({ payment_receipt: bad }));
  assertState(report, 'malformed', 1, 'field_malformed');
  assert.equal(report.message, 'payment_receipt must be canonical base64url.');
  assert.equal(calls.length, 0);
});

test('a Payment-Receipt with a channelId is a session, even with no intent', async () => {
  const header = receiptHeader({ method: 'tempo', status: 'success', reference: TX, channelId: TX });
  const { report, calls } = await check(tempoDoc({ payment_receipt: header }));
  assertState(report, 'unknown', 2, 'method_unknown');
  assert.equal(report.field, 'payment_receipt.method');
  assert.equal(calls.length, 0);
});

test('evidence text with a duplicate name or broken JSON is malformed and not repeated', () => {
  for (const text of [`{"reference":"${PI}","reference":1}`, `{"reference": ${PI}`]) {
    const got = parseMppEvidenceText(text);
    assert.equal(got.ok, false);
    assert.equal(got.grade, 'malformed');
    assert.ok(!JSON.stringify(got).includes('SECRET'));
  }
});

test('the package exports the parser and the Tempo check', () => {
  for (const name of ['parseMppReference', 'evaluateMppEvidence', 'normalizeMppMovement', 'verifyTempoPayment']) {
    assert.equal(typeof api[name], 'function', name);
  }
});

// CLI. A child process cannot reach a server in this one, so its fetch is answered in process.

const preload = path.join(dir, 'tempo-rpc.mjs');
writeFileSync(preload, `
const answers = JSON.parse(process.env.TEMPO_ANSWERS || '{}');
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('http://127.0.0.1:4217')) throw new Error('unexpected network call');
  return Response.json({ jsonrpc: '2.0', id: 1, result: answers[JSON.parse(init.body).method] ?? null });
};
`);
const LOCAL_RPC = 'http://127.0.0.1:4217';
let files = 0;

function save(value) {
  files += 1;
  const file = path.join(dir, `evidence-${files}.json`);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args, answers = {}) {
  const env = {
    ...process.env,
    TEMPO_ANSWERS: JSON.stringify({
      eth_chainId: '0x1079',
      eth_getTransactionReceipt: receipt([transfer(3), memo(4), FEE]),
      eth_getBlockByNumber: { number: '0x65' },
      ...answers,
    }),
  };
  delete env.NODE_TEST_CONTEXT;
  const got = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], { encoding: 'utf8', env, timeout: 60000 });
  const all = `${got.stdout}${got.stderr}`;
  for (const secret of SECRETS) assert.ok(!all.includes(secret), `the CLI repeats ${secret}`);
  return { status: got.status, stdout: got.stdout || '', stderr: got.stderr || '' };
}

test('CLI: --mpp-evidence alone reports exits 0, 1, and 2', () => {
  const ok = runCli(['--mpp-evidence', save(tempoDoc()), '--tempo-rpc', LOCAL_RPC, '--json']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const body = JSON.parse(ok.stdout);
  assert.equal(body.result, 'chain_checked');
  assert.equal(body.transfer.memo, MEMO);

  const wrong = runCli(['--mpp-evidence', save(tempoDoc()), '--tempo-rpc', LOCAL_RPC], { eth_chainId: '0x1' });
  assert.equal(wrong.status, 1, wrong.stdout + wrong.stderr);
  assert.match(wrong.stdout, /^MPP evidence: MISMATCH$/m);

  const offline = runCli(['--mpp-evidence', save(tempoDoc()), '--offline']);
  assert.equal(offline.status, 2, offline.stdout + offline.stderr);
  assert.match(offline.stdout, /^Reason: offline$/m);

  const stripe = runCli(['--mpp-evidence', save(stripeDoc())]);
  assert.equal(stripe.status, 0, stripe.stdout + stripe.stderr);
  assert.match(stripe.stdout, /^MPP evidence: VERIFIED_DECLARED$/m);
  assert.match(stripe.stdout, /not checked on chain or with the processor/);

  const broken = runCli(['--mpp-evidence', save(`{"reference": ${PI}`)]);
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.stdout, /^MPP evidence: MALFORMED \(held\)$/m);
  assert.match(broken.stdout, /^document must be JSON without duplicate names or broken text\.$/m);
  const twice = runCli(['--mpp-evidence', save('{"network":"a","network":"b"}')]);
  assert.equal(twice.status, 1, twice.stdout + twice.stderr);
  assert.match(twice.stdout, /^document must be JSON without duplicate names or broken text\.$/m);
});

test('CLI: the flags fail closed when they are incomplete or combined', () => {
  const evidence = save(stripeDoc());
  const cases = [
    [['--mpp-evidence', '--json'], /--mpp-evidence needs a file/],
    [['--mpp-evidence', evidence, '--json', '--tempo-rpc'], /--tempo-rpc needs an http or https URL/],
    [['--mpp-evidence', evidence, '--json', '--tempo-rpc', 'file:///etc/passwd'], /--tempo-rpc needs an http or https URL/],
    [[holderFixture, '--offline', '--json', '--tempo-rpc', LOCAL_RPC], /--tempo-rpc requires --mpp-evidence/],
    [['--mpp-evidence', evidence, '--lineage', evidence, '--json'], /checked alone or beside one receipt/],
    ...[['--identity-rows', evidence], ['--identity-policy', evidence], ['--issuer-history', evidence], ['--released', evidence],
      ['--served-response', evidence], ['--served-salt', 'ab'.repeat(32)]]
      .map((flags) => [['--mpp-evidence', evidence, '--json', ...flags], /Without a receipt, --mpp-evidence takes only/]),
    [['--mpp-evidence', path.join(dir, 'missing.json'), '--json'], /Error reading MPP evidence file/],
  ];
  for (const [args, message] of cases) {
    const got = runCli(args);
    assert.equal(got.status, 1, got.stdout + got.stderr);
    assert.match(JSON.parse(got.stdout).message, message);
  }
});

test('CLI: evidence beside a receipt never changes the receipt headline or verdict', () => {
  const alone = runCli([holderFixture, '--offline']);
  const beside = runCli([holderFixture, '--offline', '--mpp-evidence', save(stripeDoc())]);
  assert.equal(beside.status, alone.status);
  assert.ok(beside.stdout.startsWith(alone.stdout), 'the receipt lines come first, unchanged');
  assert.match(beside.stdout, /The receipt does not vouch for it\./);

  const json = JSON.parse(runCli([holderFixture, '--offline', '--json']).stdout);
  const both = JSON.parse(runCli([holderFixture, '--offline', '--json', '--mpp-evidence', save(stripeDoc())]).stdout);
  const { mpp_evidence: evidence, ...verdict } = both;
  assert.equal(evidence.label, 'VERIFIED_DECLARED');
  assert.deepEqual(verdict, json);

  const bad = runCli([holderFixture, '--offline', '--json', '--mpp-evidence', save(stripeDoc({}, { value: 'pi_x' }))]);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.equal(JSON.parse(bad.stdout).result, json.result);
});

test('receipts checked without --mpp-evidence keep the 0.5.8 verdict shape', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '0.5.8');
  const got = runCli([holderFixture, '--offline', '--json']);
  const body = JSON.parse(got.stdout);
  assert.equal(got.status, body.exit_code);
  assert.equal(Object.hasOwn(body, 'mpp_evidence'), false);
  const human = runCli([holderFixture, '--offline']);
  assert.doesNotMatch(human.stdout, /MPP|VERIFIED_DECLARED|psp_reported/);
});
