/**
 * VC-1..VC-10: PayAI / x402 batch-settlement voucher-channel evidence.
 * Flag default OFF. Possession-gated. Side store only.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voucher-evidence-'));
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
process.env.RECEIPT_SIGNING_SECRET = 'test-voucher-evidence-secret';
delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
delete process.env.UNSETTLED_CLOSURE_ENABLED;

const { createApp } = await import('../src/server.js');
const {
  voucherChannelEvidenceEnabled,
  normalizeVoucherCommitment,
  voucherPendingTotal,
  decideVoucherClaimAppend,
  decideSweepAppend,
  publicErrorMentionsSecret,
  canonicalPayoutTx,
} = await import('../src/voucher-evidence.js');
const {
  readVoucherEvidenceRows,
  voucherEvidenceFileExists,
  voucherStoreOpenCount,
  resetVoucherStoreOpenCount,
} = await import('../src/voucher-evidence-store.js');
const {
  checkVoucherSweep,
  setVoucherSweepReaderForTests,
  clearVoucherSweepReaderForTests,
  decodeEvmChannelState,
  decodeSolanaChannelAccount,
  SOLANA_PAYMENT_CHANNELS_PROGRAM,
} = await import('../src/voucher-sweep-check.js');
const { BOOK_EVIDENCE, deriveEvidence, entryQualifiesForTotals, entryQualifiesForCap } = await import('../src/usage-settled.js');
const { totalsOf } = await import('../src/agent-book.js');
const { publicHealthBody } = await import('../src/public-metrics.js');

const FLAG = 'CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED';
const CHANNEL_EVM = `0x${'ab'.repeat(32)}`;
const CHANNEL_EVM_B = `0x${'cd'.repeat(32)}`;
const CHANNEL_SVM = 'Chan1111111111111111111111111111111111111';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const PAY_TO_SVM = 'PayTo111111111111111111111111111111111111';
const SESSION_LEAK = 'session-secret-must-not-echo';
const PAYER_LEAK = '0x1111111111111111111111111111111111111111';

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
}

before(async () => {
  app = await createApp();
  identity = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-book' });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  clearVoucherSweepReaderForTests();
  disableFlag();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  disableFlag();
  clearVoucherSweepReaderForTests();
  resetVoucherStoreOpenCount();
});

test('VC-1 flag accepts only true or 1, stays off /health, and flag-off book bytes omit voucher fields', async () => {
  assert.equal(voucherChannelEvidenceEnabled({}), false);
  assert.equal(voucherChannelEvidenceEnabled({ [FLAG]: 'false' }), false);
  assert.equal(voucherChannelEvidenceEnabled({ [FLAG]: 'TRUE' }), false);
  assert.equal(voucherChannelEvidenceEnabled({ [FLAG]: 'true' }), true);
  assert.equal(voucherChannelEvidenceEnabled({ [FLAG]: '1' }), true);
  const health = JSON.stringify(publicHealthBody({}));
  assert.equal(health.includes('VOUCHER'), false);
  assert.equal(health.includes('voucher_channel'), false);

  const healthHttp = await json(await fetch(`${base}/health`));
  assert.equal(healthHttp.status, 200);
  assert.equal(healthHttp.text.includes('voucher'), false);
  assert.equal(healthHttp.text.includes('VOUCHER'), false);

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 200);
  assert.equal('voucher_rows' in book.body, false);
  assert.equal('voucher_pending_total' in book.body, false);
  assert.equal(Array.isArray(book.body.entries), true);

  const exported = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/export?format=json`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(exported.status, 200);
  assert.equal('voucher_rows' in exported.body, false);
  assert.equal('voucher_pending_total' in exported.body, false);

  const missing = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session, network: 'base' }),
  }));
  assert.equal(missing.status, 404);
  assert.equal(missing.text, '{"error":"not_found"}');
  const unmatched = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/does-not-exist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(unmatched.status, 404);
  assert.equal(unmatched.text, missing.text);
  assert.equal(missing.headers.get('cache-control'), unmatched.headers.get('cache-control'));

  const sweepMissing = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(sweepMissing.status, 404);
  assert.equal(sweepMissing.text, '{"error":"not_found"}');
  assert.equal(sweepMissing.headers.get('cache-control'), unmatched.headers.get('cache-control'));

  assert.equal(voucherEvidenceFileExists(identity.agent_id, storeOpts()), false);
  assert.equal(voucherStoreOpenCount(), 0);
  assert.deepEqual(readVoucherEvidenceRows(identity.agent_id, storeOpts()), []);
  assert.equal(voucherStoreOpenCount(), 0);
});

test('VC-2 EVM and SVM commitments normalize; disagreement and illegal shapes are 400', () => {
  const evm = normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
  });
  assert.equal(evm.ok, true);
  assert.equal(evm.network, 'eip155:8453');
  assert.equal(evm.channel_id, CHANNEL_EVM);
  assert.equal(evm.signed_max_claimable, '2000');

  const svm = normalizeVoucherCommitment({
    network: 'solana',
    recipient: PAY_TO_SVM,
    extra: { commitmentId: `${CHANNEL_SVM}:4000` },
  });
  assert.equal(svm.ok, true);
  assert.equal(svm.channel_id, CHANNEL_SVM);
  assert.equal(svm.signed_max_claimable, '4000');

  const reference = normalizeVoucherCommitment({
    network: 'eip155:8453',
    recipient: PAY_TO,
    reference: { type: 'voucher_commitment', value: `${CHANNEL_EVM}:2000`, scheme: 'batch-settlement' },
    channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
  });
  assert.equal(reference.ok, true);

  const disagree = normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
    reference: { type: 'voucher_commitment', value: `${CHANNEL_EVM}:4000` },
  });
  assert.equal(disagree.ok, false);
  assert.equal(disagree.status, 400);
  assert.equal(disagree.error, 'voucher_commitment_disagreement');

  assert.equal(normalizeVoucherCommitment({
    network: 'base',
    chargedCumulativeAmount: '2000',
  }).error, 'charged_cumulative_without_signed_ceiling');

  assert.equal(normalizeVoucherCommitment({
    network: 'base',
    transaction: '',
  }).error, 'empty_transaction_without_commitment');

  assert.equal(normalizeVoucherCommitment({
    network: 'base',
    transaction: '0xabc',
    channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
  }).error, 'transaction_not_allowed_on_voucher');

  assert.equal(normalizeVoucherCommitment({
    network: 'base',
    channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '02000' },
  }).error, 'non_canonical_cumulative_amount');
});

test('VC-3 cumulative 2000/4000/6000 pending total is 6000, never blended into signed totals', async () => {
  enableFlag('true');
  for (const amount of ['2000', '4000', '6000']) {
    const res = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: identity.session,
        network: 'base',
        recipient: PAY_TO,
        channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: amount },
        payer: PAYER_LEAK,
      }),
    }));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.voucher_pending_total, amount);
  }
  const rows = readVoucherEvidenceRows(identity.agent_id, storeOpts());
  assert.equal(voucherPendingTotal(rows), '6000');
  assert.equal(rows.every((row) => row.payment?.ref == null && row.payment?.auth_nonce == null), true);
  assert.equal(rows.some((row) => 'payment' in row), false);

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 200);
  assert.equal(book.body.voucher_pending_total, '6000');
  assert.equal(book.body.voucher_rows.length, 3);
  assert.equal(book.body.totals.usdc_sum, '0');
  assert.equal(totalsOf(book.body.entries).usdc_sum, '0');
  assert.equal(book.body.entries.some((row) => row.evidence === 'voucher_channel_unsettled'), false);

  const decreasing = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '4000' },
    }),
  }));
  assert.equal(decreasing.status, 400);
  assert.equal(decreasing.body.error, 'decreasing_cumulative_amount');
});

test('VC-4 identical repeat is zero-charge idempotent 200; conflicting fields are 409', async () => {
  enableFlag('1');
  const payload = {
    session: identity.session,
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL_EVM_B, signedMaxClaimable: '2500' },
  };
  const first = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }));
  assert.equal(first.status, 200);
  const before = readVoucherEvidenceRows(identity.agent_id, storeOpts()).length;
  const repeat = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }));
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.idempotent, true);
  assert.equal(readVoucherEvidenceRows(identity.agent_id, storeOpts()).length, before);

  const conflict = decideVoucherClaimAppend(
    readVoucherEvidenceRows(identity.agent_id, storeOpts()),
    normalizeVoucherCommitment(payload),
    { charged_cumulative_amount: '1' },
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error, 'voucher_channel_conflict');

  const httpConflict = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, chargedCumulativeAmount: '1' }),
  }));
  assert.equal(httpConflict.status, 409);
  assert.equal(httpConflict.body.error, 'voucher_channel_conflict');
});

test('VC-5 single-channel EVM settle reconciles pending and is idempotent on payout_tx', async () => {
  enableFlag('true');
  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '6000',
    channels: [{
      channel_id: CHANNEL_EVM,
      claimed_watermark_before: '0',
      claimed_watermark_after: '6000',
    }],
  }));
  const sweep = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      network: 'base',
      payout_tx: `0x${'11'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{
        channel_id: CHANNEL_EVM,
        claimed_watermark_before: '0',
        claimed_watermark_after: '6000',
      }],
    }),
  }));
  assert.equal(sweep.status, 200, sweep.text);
  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.body.voucher_pending_total, '2500');
  const swept = book.body.voucher_rows.filter((row) => row.kind === 'channel_sweep');
  assert.equal(swept.length, 1);
  assert.equal(swept[0].evidence, BOOK_EVIDENCE.VOUCHER_CHANNEL_SWEPT);
  assert.equal(swept[0].trust_tier, 'voucher_swept');

  const again = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      network: 'base',
      payout_tx: `0x${'11'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{
        channel_id: CHANNEL_EVM,
        claimed_watermark_before: '0',
        claimed_watermark_after: '6000',
      }],
    }),
  }));
  assert.equal(again.status, 200);
  assert.equal(again.body.idempotent, true);
});

test('VC-6 multi-channel EVM settle and SVM distribute reconcile each channel independently', async () => {
  enableFlag('true');
  const other = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-multi' });
  for (const [channel, amount] of [[CHANNEL_EVM, '3000'], [CHANNEL_EVM_B, '1000']]) {
    const res = await json(await fetch(`${base}/v1/agents/${other.agent_id}/book/vouchers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: other.session,
        network: 'base',
        recipient: PAY_TO,
        channelState: { channelId: channel, signedMaxClaimable: amount },
      }),
    }));
    assert.equal(res.status, 200, res.text);
  }
  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '4000',
    channels: [
      { channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '3000' },
      { channel_id: CHANNEL_EVM_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
    ],
  }));
  const evmSweep = await json(await fetch(`${base}/v1/agents/${other.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: other.session,
      network: 'base',
      payout_tx: `0x${'22'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [
        { channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '3000' },
        { channel_id: CHANNEL_EVM_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
      ],
    }),
  }));
  assert.equal(evmSweep.status, 200, evmSweep.text);
  assert.equal(evmSweep.body.voucher_pending_total, '0');

  const svmAgent = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-svm' });
  const svmClaim = await json(await fetch(`${base}/v1/agents/${svmAgent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: svmAgent.session,
      network: 'solana',
      recipient: PAY_TO_SVM,
      extra: { commitmentId: `${CHANNEL_SVM}:1500` },
    }),
  }));
  assert.equal(svmClaim.status, 200, svmClaim.text);
  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'distribute',
    recipient: PAY_TO_SVM,
    amount: '1500',
    channels: [{
      channel_id: CHANNEL_SVM,
      claimed_watermark_before: '0',
      claimed_watermark_after: '1500',
    }],
  }));
  const svmSweep = await json(await fetch(`${base}/v1/agents/${svmAgent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: svmAgent.session,
      network: 'solana',
      payout_tx: '5'.repeat(64),
      expected_recipient: PAY_TO_SVM,
      channels: [{
        channel_id: CHANNEL_SVM,
        claimed_watermark_before: '0',
        claimed_watermark_after: '1500',
      }],
    }),
  }));
  assert.equal(svmSweep.status, 200, svmSweep.text);
  assert.equal(svmSweep.body.voucher_pending_total, '0');
});

test('VC-7 claim-only stays unswept; underpay and wrong recipient fail closed', async () => {
  enableFlag('true');
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-fail' });
  await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
    }),
  });

  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'claim',
    claim_only: true,
    recipient: PAY_TO,
    amount: '2000',
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }));
  const claimOnly = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'33'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(claimOnly.status, 409);
  assert.equal(claimOnly.body.status, 'fail');

  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '1999',
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }));
  const underpay = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'44'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(underpay.status, 409);

  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: '0x3333333333333333333333333333333333333333',
    amount: '2000',
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }));
  const wrong = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'55'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(wrong.status, 409);

  const book = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session }),
  }));
  assert.equal(book.body.voucher_pending_total, '2000');
  assert.equal(book.body.voucher_rows.every((row) => row.kind !== 'channel_sweep'), true);
});

test('VC-8 RPC down or not finalized is 502 COULD_NOT_CHECK', async () => {
  enableFlag('true');
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-rpc' });
  await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
    }),
  });
  setVoucherSweepReaderForTests(async () => {
    throw new Error('rpc down');
  });
  const down = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'66'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(down.status, 502);
  assert.equal(down.body.error, 'COULD_NOT_CHECK');

  setVoucherSweepReaderForTests(async () => ({ finalized: false, kind: 'settle' }));
  const pending = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'77'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(pending.status, 502);

  const unit = await checkVoucherSweep({
    network: 'base',
    payout_tx: `0x${'88'.repeat(32)}`,
    expected_recipient: PAY_TO,
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => ({ removed: true, kind: 'settle', recipient: PAY_TO, amount: '2000', channels: [] }),
  });
  assert.equal(unit.status, 'could_not_check');
});

test('caller chain snapshot cannot mint a sweep, and live watermarks come from chain state', async () => {
  enableFlag('true');
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-chain-spoof' });
  const claimed = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
    }),
  }));
  assert.equal(claimed.status, 200, claimed.text);

  const spoof = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'99'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
      chain: {
        finalized: true,
        kind: 'settle',
        recipient: PAY_TO,
        amount: '2000',
        channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
      },
    }),
  }));
  assert.equal(spoof.status, 502);
  assert.equal(spoof.body.error, 'COULD_NOT_CHECK');
  const book = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session }),
  }));
  assert.equal(book.body.voucher_pending_total, '2000');
  assert.equal(book.body.voucher_rows.every((row) => row.kind !== 'channel_sweep'), true);

  const unobserved = await checkVoucherSweep({
    network: 'base',
    payout_tx: `0x${'aa'.repeat(32)}`,
    expected_recipient: PAY_TO,
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => ({
      receipt: {
        status: 1,
        blockNumber: 10,
        to: '0x4020074e9df2ce1dee5a9c1b5c3f541d02a10003',
        input: '0x9db32a8f',
        logs: [],
      },
      headBlock: 12,
    }),
  });
  assert.equal(unobserved.status, 'could_not_check');
  assert.equal(unobserved.reason, 'channel_delta_unobserved');

  const observed = await checkVoucherSweep({
    network: 'base',
    payout_tx: `0x${'bb'.repeat(32)}`,
    expected_recipient: PAY_TO,
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => ({
      receipt: {
        status: 1,
        blockNumber: 10,
        to: '0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003',
        input: `0x9db32a8f${'00'.repeat(64)}`,
        logs: [{
          address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            `0x${'00'.repeat(12)}${'11'.repeat(20)}`,
            `0x${'00'.repeat(12)}${PAY_TO.slice(2)}`,
          ],
          data: `0x${(2000).toString(16)}`,
        }],
        channels: [{ channel_id: CHANNEL_EVM, total_claimed: '2000' }],
      },
      headBlock: 12,
    }),
  });
  assert.equal(observed.status, 'pass', observed.reason);

  const short = await checkVoucherSweep({
    network: 'base',
    payout_tx: `0x${'cc'.repeat(32)}`,
    expected_recipient: PAY_TO,
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => ({
      finalized: true,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL_EVM, total_claimed: '1999' }],
    }),
  });
  assert.equal(short.status, 'fail');
  assert.equal(short.reason, 'channel_delta_mismatch');

  const word = `${'0'.repeat(64)}${BigInt(2000).toString(16).padStart(64, '0')}`;
  assert.equal(decodeEvmChannelState(`0x${word}`).total_claimed, '2000');
  const account = Buffer.alloc(256);
  account[0] = 1;
  account[1] = 1;
  account.writeBigUInt64LE(2500n, 20);
  account.writeBigUInt64LE(1500n, 28);
  const decoded = decodeSolanaChannelAccount(account.toString('base64'), SOLANA_PAYMENT_CHANNELS_PROGRAM);
  assert.equal(decoded.settled, '2500');
  assert.equal(decoded.payout_watermark, '1500');
  assert.equal(decodeSolanaChannelAccount(account.toString('base64'), '11111111111111111111111111111111'), null);
});

test('EVM payout hash case, nested charged amount, and multi-channel conflict stay consistent', async () => {
  enableFlag('true');
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'voucher-consistency' });
  const nested = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
      payment: { chargedCumulativeAmount: '2000' },
    }),
  }));
  assert.equal(nested.status, 200, nested.text);
  const stored = readVoucherEvidenceRows(agent.agent_id, storeOpts());
  assert.equal(stored[0].charged_cumulative_amount, '2000');

  const disagree = normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL_EVM_B, signedMaxClaimable: '1000', chargedCumulativeAmount: '1000' },
    payment: { chargedCumulativeAmount: '1' },
  });
  assert.equal(disagree.ok, false);
  assert.equal(disagree.error, 'charged_cumulative_disagreement');

  const other = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM_B, signedMaxClaimable: '1000' },
    }),
  }));
  assert.equal(other.status, 200, other.text);

  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '2000',
    channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }));
  const mixed = `0x${'Ab'.repeat(32)}`;
  const first = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: mixed,
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(first.status, 200, first.text);
  assert.equal(canonicalPayoutTx(mixed, 'base'), mixed.toLowerCase());

  const replay = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: mixed.toLowerCase(),
      expected_recipient: PAY_TO,
      channels: [{ channel_id: CHANNEL_EVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  }));
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.body.idempotent, true);
  assert.equal(replay.body.voucher_pending_total, '1000');

  const beforeConflict = readVoucherEvidenceRows(agent.agent_id, storeOpts()).length;
  setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '3000',
    channels: [
      { channel_id: CHANNEL_EVM, claimed_watermark_before: '2000', claimed_watermark_after: '2000' },
      { channel_id: CHANNEL_EVM_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
    ],
  }));
  const conflictRows = readVoucherEvidenceRows(agent.agent_id, storeOpts());
  const seeded = decideSweepAppend(conflictRows, {
    network: 'eip155:8453',
    channel_id: CHANNEL_EVM_B,
    payout_tx: `0x${'dd'.repeat(32)}`,
    settled_delta: '999',
    claimed_watermark_before: '0',
    claimed_watermark_after: '999',
  });
  assert.equal(seeded.ok, true);
  const { appendVoucherEvidenceRow } = await import('../src/voucher-evidence-store.js');
  appendVoucherEvidenceRow(agent.agent_id, {
    schema: 'chit402.voucher_evidence.v1',
    kind: 'channel_sweep',
    evidence: 'voucher_channel_swept',
    network: 'eip155:8453',
    channel_id: CHANNEL_EVM_B,
    payout_tx: `0x${'dd'.repeat(32)}`,
    settled_delta: '999',
    claimed_watermark_before: '0',
    claimed_watermark_after: '999',
  }, storeOpts());

  const partial = await json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      network: 'base',
      payout_tx: `0x${'dd'.repeat(32)}`,
      expected_recipient: PAY_TO,
      channels: [
        { channel_id: CHANNEL_EVM, claimed_watermark_before: '2000', claimed_watermark_after: '2000' },
        { channel_id: CHANNEL_EVM_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
      ],
    }),
  }));
  assert.equal(partial.status, 409, partial.text);
  const afterConflict = readVoucherEvidenceRows(agent.agent_id, storeOpts());
  assert.equal(afterConflict.length, beforeConflict + 1);
  assert.equal(afterConflict.some((row) => row.channel_id === CHANNEL_EVM && row.payout_tx === `0x${'dd'.repeat(32)}`), false);
});

test('VC-9 possession gating, privacy, and receipt/health silence', async () => {
  enableFlag('true');
  const unauth = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
    }),
  }));
  assert.equal(unauth.status, 401);

  const wrong = await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: 'wrong-session',
      network: 'base',
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL_EVM, signedMaxClaimable: '2000' },
    }),
  });
  assert.equal(wrong.status, 403);

  const bad = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: SESSION_LEAK,
      network: 'base',
      payer: PAYER_LEAK,
      chargedCumulativeAmount: '9',
    }),
  }));
  assert.equal(bad.status, 403);
  assert.equal(publicErrorMentionsSecret(bad.body, [SESSION_LEAK, PAYER_LEAK, CHANNEL_EVM]), false);

  const ownedBad = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      network: 'base',
      payer: PAYER_LEAK,
      chargedCumulativeAmount: '9',
    }),
  }));
  assert.equal(ownedBad.status, 400);
  assert.equal(publicErrorMentionsSecret(ownedBad.body, [identity.session, PAYER_LEAK, CHANNEL_EVM]), false);

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(JSON.stringify(book.body.voucher_rows).includes('"payer"'), false);
  assert.equal(book.body.voucher_rows.some((row) => row.payer != null), false);
  assert.equal(JSON.stringify(book.body).includes(identity.session), false);

  const receipt = await fetch(`${base}/receipt/does-not-exist`);
  const receiptText = await receipt.text();
  assert.equal(receiptText.includes('voucher_pending_total'), false);
  assert.equal(receiptText.includes(CHANNEL_EVM), false);

  const health = await (await fetch(`${base}/health`)).text();
  assert.equal(health.includes('voucher'), false);
});

test('VC-10 BOOK_EVIDENCE labels are read-time only and voucher rows never qualify for totals or cap', () => {
  assert.equal(BOOK_EVIDENCE.VOUCHER_CHANNEL_UNSETTLED, 'voucher_channel_unsettled');
  assert.equal(BOOK_EVIDENCE.VOUCHER_CHANNEL_SWEPT, 'voucher_channel_swept');
  assert.equal(deriveEvidence({ evidence: 'voucher_channel_unsettled' }), 'voucher_channel_unsettled');
  assert.equal(deriveEvidence({ kind: 'voucher_claim' }), 'voucher_channel_unsettled');
  assert.equal(deriveEvidence({ kind: 'channel_sweep' }), 'voucher_channel_swept');
  assert.equal(deriveEvidence({ evidence: 'voucher_channel_swept' }), 'voucher_channel_swept');
  assert.equal(entryQualifiesForTotals({
    evidence: 'voucher_channel_unsettled',
    collected: true,
    rail: 'usdc',
    amount: '6000',
  }), false);
  assert.equal(entryQualifiesForTotals({
    kind: 'channel_sweep',
    collected: true,
    rail: 'usdc',
    amount: '6000',
  }), false);
  assert.equal(entryQualifiesForCap({
    evidence: 'voucher_channel_unsettled',
    collected: true,
    rail: 'usdc',
    amount: '6000',
  }), false);
  assert.equal(entryQualifiesForCap({
    evidence: 'voucher_channel_swept',
    collected: true,
    rail: 'usdc',
    amount: '6000',
  }), false);
  assert.equal(totalsOf([{
    evidence: 'voucher_channel_unsettled',
    collected: true,
    rail: 'usdc',
    amount: '6000',
  }]).usdc_sum, '0');
});
