/**
 * Assertion-dense coverage for voucher evidence, sweep checks, and closure store.
 * Flag default OFF. Side stores only.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voucher-mutation-'));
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
process.env.RECEIPT_SIGNING_SECRET = 'test-voucher-mutation-secret';
delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
delete process.env.UNSETTLED_CLOSURE_ENABLED;

const { createApp } = await import('../src/server.js');
const flags = await import('../src/x402-flags.js');
const engine = await import('../src/unsettled-closure.js');
const evidence = await import('../src/voucher-evidence.js');
const voucherStore = await import('../src/voucher-evidence-store.js');
const closureStore = await import('../src/unsettled-closure-store.js');
const sweep = await import('../src/voucher-sweep-check.js');
const { base58Encode } = await import('../src/solana-receipt-anchor.js');
const usage = await import('../src/usage-settled.js');

const CHANNEL = `0x${'ab'.repeat(32)}`;
const CHANNEL_B = `0x${'cd'.repeat(32)}`;
const PAY_TO = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SPAM = '0x4444444444444444444444444444444444444444';
const PAY_TO_SVM = 'PayTo111111111111111111111111111111111111';
const CHANNEL_SVM = 'Chan1111111111111111111111111111111111111';
const SOL_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SCHEMA = 'chit402.unsettled_closure.v1';

let server;
let base;
let app;

function storeOpts() {
  return { env: process.env, ledgerDir: process.env.AGENTS_DIR, file: path.join(tmp, 'unsettled-closure.jsonl') };
}

function pad(addr) {
  return `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
}

function claimInput(extra = {}) {
  return {
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '2000' },
    ...extra,
  };
}

function closureRow(overrides = {}) {
  return {
    schema: SCHEMA,
    closure_id: 'closure-1',
    agent_id: 7,
    close_method: 'eip3009',
    state: 'expired_unsettled',
    closed: true,
    expiry_applies: true,
    boundary: {
      field: 'validBefore',
      comparison: 'finalized_block_timestamp >= validBefore',
      value: '1',
    },
    reason: null,
    authorization: { auth_nonce: `0x${'11'.repeat(32)}` },
    attempt_ref: 'attempt-1',
    recorded_at: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

function evmReceipt(overrides = {}) {
  return {
    status: 1,
    blockNumber: 10,
    to: sweep.X402_BATCH_SETTLEMENT,
    input: `0x9db32a8f${'00'.repeat(64)}`,
    logs: [{
      address: USDC,
      topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
      data: `0x${(2000).toString(16)}`,
    }],
    channels: [{ channel_id: CHANNEL, total_claimed: '2000' }],
    ...overrides,
  };
}

function sweepRequest(extra = {}) {
  return {
    network: 'base',
    payout_tx: `0x${'11'.repeat(32)}`,
    expected_recipient: PAY_TO,
    asset: USDC,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    ...extra,
  };
}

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
  sweep.clearVoucherSweepReaderForTests();
  delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
  delete process.env.UNSETTLED_CLOSURE_ENABLED;
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
  delete process.env.UNSETTLED_CLOSURE_ENABLED;
  sweep.clearVoucherSweepReaderForTests();
});

test('flags accept only exact true or 1, with closure aliases trimmed', () => {
  for (const value of [undefined, '', 'false', '0', 'yes', 'TRUE', 'True', 'on']) {
    assert.equal(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: value }), false, String(value));
    assert.equal(flags.unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: value }), false, String(value));
    assert.equal(flags.unsettledClosureEnabled({ UNSETTLED_CLOSURE_ENABLED: value }), false, String(value));
  }
  assert.equal(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: 'true' }), true);
  assert.strictEqual(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: '1' }), true);
  assert.strictEqual(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: 'yes' }), false);
  assert.strictEqual(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: '2' }), false);
  assert.strictEqual(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: 'TRUE' }), false);
  assert.equal(flags.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: ' true' }), false);
  assert.equal(flags.unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: ' true ' }), true);
  assert.equal(flags.unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: ' 1 ' }), true);
  assert.equal(flags.unsettledClosureEnabled({ UNSETTLED_CLOSURE_ENABLED: ' true ' }), true);
  assert.equal(flags.unsettledClosureEnabled({ UNSETTLED_CLOSURE_ENABLED: '1' }), true);
  assert.equal(engine.unsettledClosureEnabled({ UNSETTLED_CLOSURE_ENABLED: ' true' }), true);
  assert.equal(evidence.voucherChannelEvidenceEnabled({ CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: '1' }), true);
  assert.equal(evidence.voucherChannelEvidenceEnabled({}), false);
});

test('normalizer covers sources, canonical ids, transactions, and charged ceilings', () => {
  assert.equal(evidence.canonicalChannelId('0x1', 'base'), null);
  assert.equal(evidence.canonicalChannelId(`0x${'ab'.repeat(20)}`, 'base'), null);
  assert.equal(evidence.canonicalChannelId(CHANNEL.toUpperCase().replace('0X', '0x'), 'base'), CHANNEL);
  assert.equal(evidence.canonicalChannelId('short', 'solana'), null);
  assert.equal(evidence.canonicalChannelId(CHANNEL_SVM, 'solana'), CHANNEL_SVM);
  assert.equal(evidence.canonicalAmount('-1'), null);
  assert.equal(evidence.canonicalAmount('01'), null);
  assert.equal(evidence.canonicalAmount('0'), '0');
  assert.equal(evidence.canonicalPayoutTx(`  0x${'AB'.repeat(32)}  `, 'base'), `0x${'ab'.repeat(32)}`);
  assert.equal(evidence.canonicalPayoutTx('0xabc', 'base'), null);
  assert.equal(evidence.canonicalPayoutTx(12, 'base'), null);

  const holder = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL, maxClaimableAmount: '2000' },
  });
  assert.equal(holder.ok, true);
  assert.equal(holder.recipient, PAY_TO);
  assert.equal(holder.asset, USDC);

  const payload = evidence.normalizeVoucherCommitment({
    network: 'base',
    payload: {
      recipient: PAY_TO,
      channelState: { channelId: CHANNEL, signedMaxClaimable: 2000 },
      chargedCumulativeAmount: '1500',
    },
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.charged_cumulative_amount, '1500');

  const extraCharged = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '10000' },
    extra: { channelState: { chargedCumulativeAmount: '2500' } },
  });
  assert.strictEqual(extraCharged.ok, true);
  assert.strictEqual(extraCharged.charged_cumulative_amount, '2500');
  assert.strictEqual(extraCharged.signed_max_claimable, '10000');

  const extraOnly = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    extra: { channelState: { channelId: CHANNEL, signedMaxClaimable: '10000', chargedCumulativeAmount: '2500' } },
  });
  assert.strictEqual(extraOnly.ok, true);
  assert.strictEqual(extraOnly.charged_cumulative_amount, '2500');
  assert.strictEqual(extraOnly.signed_max_claimable, '10000');

  const payloadExtra = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    payload: {
      extra: { channelState: { channelId: CHANNEL, signedMaxClaimable: '10000', chargedCumulativeAmount: '2500' } },
    },
  });
  assert.strictEqual(payloadExtra.ok, true);
  assert.strictEqual(payloadExtra.charged_cumulative_amount, '2500');
  assert.strictEqual(payloadExtra.signed_max_claimable, '10000');

  const chargedDisagree = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '10000', chargedCumulativeAmount: '2500' },
    extra: { channelState: { chargedCumulativeAmount: '3000' } },
  });
  assert.strictEqual(chargedDisagree.ok, false);
  assert.strictEqual(chargedDisagree.error, 'charged_cumulative_disagreement');

  const protocolState = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL, maxClaimableAmount: '10000' },
    extra: { channelState: { channelId: CHANNEL, chargedCumulativeAmount: '2500' } },
  });
  assert.strictEqual(protocolState.ok, true);
  assert.strictEqual(protocolState.signed_max_claimable, '10000');
  assert.strictEqual(protocolState.charged_cumulative_amount, '2500');

  const acceptedCharged = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '10000' },
    accepted: { extra: { channelState: { channelId: CHANNEL, chargedCumulativeAmount: '2500' } } },
  });
  assert.strictEqual(acceptedCharged.ok, true);
  assert.strictEqual(acceptedCharged.charged_cumulative_amount, '2500');

  const acceptedDisagree = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '10000', chargedCumulativeAmount: '2500' },
    accepted: { extra: { channelState: { chargedCumulativeAmount: '3000' } } },
  });
  assert.strictEqual(acceptedDisagree.ok, false);
  assert.strictEqual(acceptedDisagree.error, 'charged_cumulative_disagreement');

  const paymentCharged = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL, maxClaimableAmount: '10000' },
    payment: { extra: { channelState: { channelId: CHANNEL, chargedCumulativeAmount: '2500' } } },
  });
  assert.strictEqual(paymentCharged.ok, true);
  assert.strictEqual(paymentCharged.charged_cumulative_amount, '2500');

  const nestedPayloadCharged = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL, maxClaimableAmount: '10000' },
    payload: { payload: { extra: { channelState: { channelId: CHANNEL, chargedCumulativeAmount: '2500' } } } },
  });
  assert.strictEqual(nestedPayloadCharged.ok, true);
  assert.strictEqual(nestedPayloadCharged.charged_cumulative_amount, '2500');

  const paymentDisagree = evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '10000', chargedCumulativeAmount: '2500' },
    payment: { extra: { channelState: { chargedCumulativeAmount: '3000' } } },
  });
  assert.strictEqual(paymentDisagree.ok, false);
  assert.strictEqual(paymentDisagree.error, 'charged_cumulative_disagreement');

  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ transaction: { hash: '0xabc' } })).error, 'transaction_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ transaction: 7 })).error, 'transaction_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ transaction: ['0xabc'] })).error, 'transaction_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ payment: { ref: '0xabc' } })).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ payment: { auth_nonce: '0x11' } })).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    channelState: { channelId: CHANNEL, signedMaxClaimable: '2000' },
  }).error, 'voucher_recipient_required');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    chargedCumulativeAmount: '2001',
  })).error, 'charged_cumulative_exceeds_ceiling');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: '0x1', signedMaxClaimable: '2000' },
  })).error, 'non_canonical_cumulative_amount');
  assert.equal(evidence.normalizeVoucherCommitment(null).error, 'voucher_commitment_required');
  assert.equal(evidence.normalizeVoucherCommitment({ recipient: PAY_TO }).error, 'voucher_network_required');
});

test('pending total uses charged cumulative and payout hash case does not double count', () => {
  const ceilingOnly = [{
    kind: 'voucher_claim',
    network: 'eip155:8453',
    channel_id: CHANNEL,
    signed_max_claimable: '2000',
  }];
  assert.equal(evidence.voucherPendingTotal(ceilingOnly), '2000');

  const charged = [{
    kind: 'voucher_claim',
    network: 'eip155:8453',
    channel_id: CHANNEL,
    signed_max_claimable: '4000',
    charged_cumulative_amount: '1500',
  }];
  assert.equal(evidence.voucherPendingTotal(charged), '1500');

  const swept = [
    ...charged,
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: CHANNEL,
      payout_tx: `0x${'AB'.repeat(32)}`,
      settled_delta: '500',
      claimed_watermark_before: '0',
      claimed_watermark_after: '500',
    },
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: CHANNEL,
      payout_tx: `0x${'ab'.repeat(32)}`,
      settled_delta: '500',
      claimed_watermark_before: '0',
      claimed_watermark_after: '500',
    },
  ];
  assert.equal(evidence.voucherPendingTotal(swept), '1000');
  assert.equal(evidence.reconciledSettledDelta(swept), '500');

  const normalized = evidence.normalizeVoucherCommitment(claimInput({ chargedCumulativeAmount: '1500' }));
  const first = evidence.decideVoucherClaimAppend([], normalized, { charged_cumulative_amount: '1500' });
  assert.equal(first.idempotent, false);
  const row = evidence.buildVoucherClaimRow({ agentId: 1, normalized, chargedCumulativeAmount: '1500' });
  assert.equal(row.charged_cumulative_amount, '1500');
  assert.equal('payment' in row, false);
  const again = evidence.decideVoucherClaimAppend([row], normalized, { charged_cumulative_amount: '1500' });
  assert.equal(again.idempotent, true);
  const conflict = evidence.decideVoucherClaimAppend([row], normalized, { charged_cumulative_amount: '1400' });
  assert.equal(conflict.status, 409);

  const lower = evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: CHANNEL, signedMaxClaimable: '1000' },
  }));
  assert.equal(evidence.decideVoucherClaimAppend([row], lower).error, 'decreasing_cumulative_amount');

  const higherCeiling = evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: CHANNEL, signedMaxClaimable: '3000' },
    chargedCumulativeAmount: '100',
  }));
  assert.equal(
    evidence.decideVoucherClaimAppend([row], higherCeiling, { charged_cumulative_amount: '100' }).error,
    'decreasing_charged_cumulative_amount',
  );
  const rebound = evidence.normalizeVoucherCommitment(claimInput({
    recipient: OTHER,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '3000' },
    chargedCumulativeAmount: '1600',
  }));
  assert.equal(rebound.ok, true);
  assert.equal(
    evidence.decideVoucherClaimAppend([row], rebound, { charged_cumulative_amount: '1600' }).error,
    'voucher_channel_conflict',
  );
  const raised = evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: CHANNEL, signedMaxClaimable: '3000' },
    chargedCumulativeAmount: '1600',
  }));
  assert.equal(evidence.decideVoucherClaimAppend([row], raised, { charged_cumulative_amount: '1600' }).ok, true);

  const ceilingOnlyRow = evidence.buildVoucherClaimRow({
    agentId: 1,
    normalized: evidence.normalizeVoucherCommitment(claimInput({
      channelState: { channelId: CHANNEL, signedMaxClaimable: '10000' },
    })),
  });
  const laterCharged = evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: CHANNEL, signedMaxClaimable: '12000' },
    chargedCumulativeAmount: '2500',
  }));
  assert.strictEqual(
    evidence.decideVoucherClaimAppend([ceilingOnlyRow], laterCharged, { charged_cumulative_amount: '2500' }).ok,
    true,
  );
  const laterChargedRow = evidence.buildVoucherClaimRow({
    agentId: 1,
    normalized: laterCharged,
    chargedCumulativeAmount: '2500',
  });
  assert.strictEqual(evidence.voucherPendingTotal([ceilingOnlyRow, laterChargedRow]), '2500');

  const sweepRow = evidence.buildChannelSweepRow({
    agentId: 1,
    network: 'base',
    channelId: CHANNEL,
    payoutTx: `0x${'CD'.repeat(32)}`,
    settledDelta: '500',
    claimedWatermarkBefore: '0',
    claimedWatermarkAfter: '500',
  });
  assert.equal(sweepRow.payout_tx, `0x${'cd'.repeat(32)}`);
  assert.equal(evidence.decideSweepAppend([sweepRow], { ...sweepRow, payout_tx: `0x${'cd'.repeat(32)}` }).idempotent, true);
  assert.equal(evidence.decideSweepAppend([sweepRow], { ...sweepRow, settled_delta: '400' }).status, 409);
  assert.equal(evidence.lastSweptWatermark([sweepRow], 'eip155:8453', CHANNEL), '500');
  assert.equal(evidence.recordedChannelBinding([row], 'eip155:8453', CHANNEL).recipient, PAY_TO);
});

test('voucher and closure stores stay closed when flags are off and reads never create files', () => {
  const agentFile = path.join(process.env.AGENTS_DIR, 'voucher-evidence', '9.jsonl');
  assert.deepEqual(voucherStore.readVoucherEvidenceRows(9, storeOpts()), []);
  assert.equal(fs.existsSync(agentFile), false);
  assert.equal(voucherStore.appendVoucherEvidenceRow(9, { kind: 'voucher_claim' }, storeOpts()).status, 404);
  assert.equal(fs.existsSync(agentFile), false);

  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  assert.deepEqual(voucherStore.readVoucherEvidenceRows(9, storeOpts()), []);
  assert.equal(fs.existsSync(agentFile), false);
  const row = { kind: 'voucher_claim', channel_id: CHANNEL };
  assert.equal(voucherStore.appendVoucherEvidenceRows(9, [row, { ...row, channel_id: CHANNEL_B }], storeOpts()).ok, true);
  const text = fs.readFileSync(agentFile, 'utf8');
  assert.equal(text.trim().split('\n').length, 2);
  assert.equal(voucherStore.readVoucherEvidenceRows(9, storeOpts()).length, 2);
  assert.equal(fs.readFileSync(agentFile, 'utf8'), text);

  assert.deepEqual(closureStore.readUnsettledClosureRows(storeOpts()), []);
  assert.equal(fs.existsSync(storeOpts().file), false);
  assert.equal(closureStore.appendUnsettledClosureRow(closureRow(), storeOpts()).status, 404);
  assert.equal(fs.existsSync(storeOpts().file), false);
});

test('closure store rejects duplicate ids, bad attempt refs, and forked supersedes', () => {
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = '1';
  const opts = storeOpts();
  assert.equal(closureStore.appendUnsettledClosureRow(closureRow({ attempt_ref: null }), opts).error, 'attempt_ref_required');
  assert.equal(closureStore.appendUnsettledClosureRow(closureRow({ attempt_ref: { kind: 'x402' } }), opts).error, 'attempt_ref_required');

  const objectRef = { kind: 'x402_pending', pending_id: 'pend-1' };
  const first = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'obj-1',
    attempt_ref: objectRef,
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(first.ok, true);
  const same = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'obj-1',
    attempt_ref: objectRef,
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(same.idempotent, true);
  const authReplay = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'obj-1',
    attempt_ref: objectRef,
    state: 'open',
    closed: false,
    authorization: { auth_nonce: `0x${'22'.repeat(32)}` },
  }), opts);
  assert.equal(authReplay.status, 409);
  assert.equal(authReplay.error, 'closure_id_conflict');
  const boundaryReplay = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'obj-1',
    attempt_ref: objectRef,
    state: 'open',
    closed: false,
    boundary: {
      field: 'validBefore',
      comparison: 'finalized_block_timestamp >= validBefore',
      value: '9',
    },
  }), opts);
  assert.equal(boundaryReplay.status, 409);
  const dup = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'obj-1',
    attempt_ref: objectRef,
    state: 'expired_unsettled',
    closed: true,
  }), opts);
  assert.equal(dup.status, 409);
  assert.equal(dup.error, 'closure_id_conflict');

  const terminal = closureStore.appendUnsettledClosureRow(closureRow({ closure_id: 'term-1', attempt_ref: 'attempt-term' }), opts);
  assert.equal(terminal.ok, true);
  const overwrite = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'term-2',
    attempt_ref: 'attempt-term',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(overwrite.status, 409);

  let missing;
  assert.doesNotThrow(() => {
    missing = closureStore.appendUnsettledClosureRow(closureRow({
      closure_id: 'term-3',
      attempt_ref: 'attempt-term',
      supersedes: 'no-such-row',
      reason: 'missing',
      state: 'open',
      closed: false,
    }), opts);
  });
  assert.ok(missing && typeof missing === 'object');
  assert.strictEqual(missing.status, 409);
  assert.strictEqual(missing.error, 'supersedes_unknown');
  assert.strictEqual(missing.ok, false);

  const otherAgent = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'other-1',
    agent_id: 8,
    attempt_ref: 'attempt-other',
  }), opts);
  assert.equal(otherAgent.ok, true);
  const cross = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'term-4',
    attempt_ref: 'attempt-other',
    supersedes: 'other-1',
    reason: 'cross agent',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(cross.error, 'supersedes_cross_agent');

  const corrected = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'term-5',
    attempt_ref: 'attempt-term',
    supersedes: 'term-1',
    reason: 'rechecked',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(corrected.ok, true, corrected.error);
  const fork = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'term-6',
    attempt_ref: 'attempt-term',
    supersedes: 'term-1',
    reason: 'fork',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(fork.error, 'supersedes_not_current_tip');
  const rows = closureStore.readUnsettledClosureRows(opts);
  assert.equal(rows.find((row) => row.closure_id === 'term-1').state, 'expired_unsettled');
  assert.equal(rows.filter((row) => row.closure_id === 'term-1').length, 1);
});

test('EVM sweep rejects spam transfers, bad topics, claim-only, underpay, and unfinalized receipts', async () => {
  const pass = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt(), headBlock: 12 }),
  });
  assert.equal(pass.status, 'pass', pass.reason);

  const spam = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: SPAM,
          topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(spam.status, 'fail');
  assert.equal(spam.reason, 'claim_only');

  const topics = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), pad(PAY_TO), pad(OTHER)],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(topics.reason, 'claim_only');

  const removed = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({ logs: [{ ...evmReceipt().logs[0], removed: true }] }),
      headBlock: 12,
    }),
  });
  assert.equal(removed.status, 'could_not_check');
  assert.equal(removed.reason, 'removed_log');

  const unfinalized = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ blockNumber: 12 }), headBlock: 12 }),
    minConfirmations: 2,
  });
  assert.equal(unfinalized.reason, 'not_finalized');

  const claim = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({ input: `0xf05efd2c${'00'.repeat(32)}`, logs: [] }),
      headBlock: 12,
    }),
  });
  assert.equal(claim.reason, 'claim_only');

  const underpay = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
          data: `0x${(1999).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(underpay.reason, 'underpay');

  const wrong = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), pad(OTHER)],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(wrong.reason, 'wrong_recipient');

  const mismatch = await sweep.checkVoucherSweep(sweepRequest({
    channels: [
      { channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' },
      { channel_id: CHANNEL_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
    ],
  }), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
          data: `0x${(3000).toString(16)}`,
        }],
        channels: [
          { channel_id: CHANNEL, total_claimed: '2000' },
          { channel_id: CHANNEL_B, total_claimed: '999' },
        ],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(mismatch.reason, 'channel_delta_mismatch');

  const rpc = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => { throw new Error('rpc'); },
  });
  assert.equal(rpc.status, 'could_not_check');
  assert.equal(sweep.sweepHttpStatus(rpc), 502);
  assert.equal(sweep.sweepHttpStatus({ status: 'fail' }), 409);
  assert.equal(sweep.sweepHttpStatus({ status: 'pass' }), 200);

  const ignored = await sweep.checkVoucherSweep({
    ...sweepRequest(),
    chain: { finalized: true, kind: 'settle', recipient: PAY_TO, amount: '2000', channels: [] },
  });
  assert.equal(ignored.status, 'could_not_check');
});

function solTx({ amount = '2000', mint = SOL_MINT, destOwner = PAY_TO_SVM, err = null, discriminator = 7, includeChannel = true } = {}) {
  const keys = ['Fee111111111111111111111111111111111111111', 'Src111111111111111111111111111111111111111', 'Dst111111111111111111111111111111111111111'];
  if (includeChannel) keys.push(CHANNEL_SVM);
  keys.push(sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
  return {
    finalized: true,
    channels: [{ channel_id: CHANNEL_SVM, payout_watermark: '2000' }],
    meta: {
      err,
      preTokenBalances: [
        { accountIndex: 1, mint, owner: 'Payer111111111111111111111111111111111111', uiTokenAmount: { amount: '5000', decimals: 6 } },
        { accountIndex: 2, mint, owner: destOwner, uiTokenAmount: { amount: '0', decimals: 6 } },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint, owner: 'Payer111111111111111111111111111111111111', uiTokenAmount: { amount: String(5000 - Number(amount)), decimals: 6 } },
        { accountIndex: 2, mint, owner: destOwner, uiTokenAmount: { amount: String(amount), decimals: 6 } },
      ],
      innerInstructions: [],
    },
    transaction: {
      signatures: ['5'.repeat(64)],
      message: {
        accountKeys: keys.map((pubkey) => ({ pubkey })),
        instructions: [
          {
            program: 'spl-token',
            programId: TOKEN_PROGRAM,
            parsed: {
              type: 'transferChecked',
              info: {
                source: keys[1],
                destination: keys[2],
                mint,
                tokenAmount: { amount: String(amount), decimals: 6 },
                authority: 'Payer111111111111111111111111111111111111',
              },
            },
          },
          {
            programId: sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM,
            data: base58Encode(Buffer.from([discriminator])),
          },
        ],
      },
    },
  };
}

test('Solana sweep checks finalized distribute, mint, destination, and claim-only settlement', async () => {
  const request = {
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  };
  const pass = await sweep.checkVoucherSweep(request, { reader: async () => ({ tx: solTx() }) });
  assert.equal(pass.status, 'pass', pass.reason);

  const reverted = await sweep.checkVoucherSweep(request, { reader: async () => ({ tx: solTx({ err: { InstructionError: [0, 'Custom'] } }) }) });
  assert.equal(reverted.reason, 'tx_failed');

  const wrongMint = await sweep.checkVoucherSweep({ ...request, asset: 'Mint1111111111111111111111111111111111111' }, {
    reader: async () => ({ tx: solTx() }),
  });
  assert.equal(wrongMint.reason, 'wrong_asset');

  const wrongDest = await sweep.checkVoucherSweep(request, {
    reader: async () => ({ tx: solTx({ destOwner: 'Dest1111111111111111111111111111111111111' }) }),
  });
  assert.equal(wrongDest.status, 'fail');

  const under = await sweep.checkVoucherSweep(request, { reader: async () => ({ tx: solTx({ amount: '1999' }) }) });
  assert.equal(under.reason, 'underpay');

  const claimOnly = await sweep.checkVoucherSweep(request, {
    reader: async () => ({ tx: solTx({ discriminator: 2, amount: '0' }) }),
  });
  assert.equal(claimOnly.reason, 'claim_only');

  const missingChannel = await sweep.checkVoucherSweep(request, {
    reader: async () => ({ tx: solTx({ includeChannel: false }) }),
  });
  assert.equal(missingChannel.reason, 'channel_delta_mismatch');

  const rpc = await sweep.checkVoucherSweep(request, { reader: async () => ({ rpc_error: true }) });
  assert.equal(rpc.status, 'could_not_check');
});

test('sweep route ignores caller chain, binds recipient, and writes no partial multi-channel rows', async () => {
  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-sweep' });
  const post = (pathName, body) => fetch(`${base}/v1/agents/${agent.agent_id}${pathName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  const flagOff = await fetch(`${base}/v1/agents/${agent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session, ...claimInput() }),
  });
  const unmatched = await fetch(`${base}/v1/agents/${agent.agent_id}/book/does-not-exist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session }),
  });
  assert.equal(flagOff.status, 404);
  assert.equal(await flagOff.text(), '{"error":"not_found"}');
  assert.equal(await unmatched.text(), '{"error":"not_found"}');
  assert.equal(flagOff.headers.get('cache-control'), unmatched.headers.get('cache-control'));
  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';

  const unauth = await post('/book/vouchers', claimInput());
  assert.equal(unauth.status, 401);
  const wrong = await post('/book/vouchers', { ...claimInput(), session: 'wrong-session' });
  assert.equal(wrong.status, 403);

  for (const channel of [CHANNEL, CHANNEL_B]) {
    const claimed = await post('/book/vouchers', {
      session: agent.session,
      ...claimInput({ channelState: { channelId: channel, signedMaxClaimable: channel === CHANNEL ? '2000' : '1000' } }),
    });
    assert.equal(claimed.status, 200);
  }

  const mismatch = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'22'.repeat(32)}`,
    expected_recipient: OTHER,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    chain: { finalized: true, kind: 'settle', recipient: OTHER, amount: '2000', channels: [] },
  });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error, 'recipient_mismatch');

  sweep.setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '2000',
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }));
  const spoof = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'22'.repeat(32)}`,
    expected_recipient: PAY_TO,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    chain: { finalized: true, kind: 'claim', recipient: OTHER, amount: '1', channels: [] },
  });
  assert.equal(spoof.status, 200, await spoof.clone().text());

  const before = voucherStore.readVoucherEvidenceRows(agent.agent_id, storeOpts()).length;
  sweep.setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '1000',
    channels: [
      { channel_id: CHANNEL, claimed_watermark_before: '2000', claimed_watermark_after: '2000' },
      { channel_id: CHANNEL_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
    ],
  }));
  voucherStore.appendVoucherEvidenceRow(agent.agent_id, {
    kind: 'channel_sweep',
    network: 'eip155:8453',
    channel_id: CHANNEL_B,
    payout_tx: `0x${'33'.repeat(32)}`,
    settled_delta: '1',
    claimed_watermark_before: '0',
    claimed_watermark_after: '1',
  }, storeOpts());
  const conflict = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'33'.repeat(32)}`,
    channels: [
      { channel_id: CHANNEL, claimed_watermark_before: '2000', claimed_watermark_after: '2000' },
      { channel_id: CHANNEL_B, claimed_watermark_before: '0', claimed_watermark_after: '1000' },
    ],
  });
  assert.equal(conflict.status, 409);
  const after = voucherStore.readVoucherEvidenceRows(agent.agent_id, storeOpts());
  assert.equal(after.length, before + 1);
  assert.equal(after.some((row) => row.channel_id === CHANNEL && row.payout_tx === `0x${'33'.repeat(32)}`), false);

  const secret = await post('/book/vouchers', {
    session: agent.session,
    network: 'base',
    recipient: PAY_TO,
    payer: '0x1111111111111111111111111111111111111111',
    chargedCumulativeAmount: '9',
  });
  const secretText = await secret.text();
  assert.equal(secret.status, 400);
  assert.equal(secretText.includes(agent.session), false);
  assert.equal(secretText.includes(CHANNEL), false);

  const created = await post('/book/vouchers', {
    session: agent.session,
    ...claimInput({ channelState: { channelId: `0x${'ef'.repeat(32)}`, signedMaxClaimable: '500' } }),
  });
  const createdBody = await created.json();
  assert.equal(created.status, 200);
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.idempotent, false);
  const replay = await post('/book/vouchers', {
    session: agent.session,
    ...claimInput({ channelState: { channelId: `0x${'ef'.repeat(32)}`, signedMaxClaimable: '500' } }),
  });
  const replayBody = await replay.json();
  assert.equal(replayBody.ok, true);
  assert.equal(replayBody.idempotent, true);

  const badDelta = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'44'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '2000', claimed_watermark_after: '1000' }],
  });
  assert.equal(badDelta.status, 400);
  assert.equal((await badDelta.json()).error, 'channel_delta_invalid');
});

test('cap exclusion, store return flags, and remaining normalizer branches stay pinned', () => {
  assert.equal(usage.entryQualifiesForCap({
    evidence: 'collected',
    collected: true,
    rail: 'usdc',
    amount: '2000',
    payment_ref: `0x${'11'.repeat(32)}`,
    recorded_by: 'settle',
    fulfillment_closed: true,
  }), true);
  assert.equal(usage.entryQualifiesForCap({
    evidence: 'board_close',
    collected: true,
    rail: 'usdc',
    amount: '2000',
  }), false);
  assert.equal(usage.entryQualifiesForCap({
    evidence: 'voucher_channel_swept',
    collected: true,
    rail: 'usdc',
    amount: '2000',
  }), false);
  assert.equal(usage.deriveEvidence({ evidence: 'voucher_channel_unsettled', kind: 'channel_sweep' }), 'voucher_channel_unsettled');

  assert.equal(evidence.canonicalAmount(0), '0');
  assert.equal(evidence.canonicalAmount(-1), null);
  assert.equal(evidence.canonicalAmount(1.5), null);
  assert.equal(evidence.canonicalAmount(-1n), null);
  assert.equal(evidence.canonicalAmount(0n), '0');
  assert.equal(evidence.canonicalNetwork('BASE'), 'eip155:8453');
  assert.equal(evidence.canonicalChannelId(`  ${CHANNEL}  `, 'base'), CHANNEL);
  assert.equal(evidence.canonicalRecipient(PAY_TO_SVM, 'solana'), PAY_TO_SVM);
  assert.equal(evidence.canonicalRecipient('0x1234', 'base'), null);
  assert.equal(evidence.canonicalPayoutTx(`0x${'AB'.repeat(32)}`, null), `0x${'ab'.repeat(32)}`);

  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ ref: 'pay-1' })).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ auth_nonce: '0x11' })).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({ payment_ref: 'pay-2' })).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    payment: { ref: 'nested' },
  })).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'solana',
    recipient: PAY_TO_SVM,
    extra: { commitmentId: 'not-a-commitment' },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: CHANNEL, signedMaxClaimable: '02000' },
  })).error, 'non_canonical_cumulative_amount');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    channelState: { channelId: CHANNEL },
  })).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL, maxClaimableAmount: '01' },
  }).error, 'non_canonical_cumulative_amount');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: { type: 'voucher_commitment', scheme: 'exact', value: `${CHANNEL}:2000` },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: { type: 'voucher_commitment', value: 'nocolon' },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    chargedCumulativeAmount: '1000',
    payload: { charged_cumulative_amount: '1001' },
  })).error, 'charged_cumulative_disagreement');
  assert.equal(evidence.normalizeVoucherCommitment(claimInput({
    chargedCumulativeAmount: 'nope',
  })).error, 'non_canonical_cumulative_amount');

  const rows = [
    { kind: 'channel_sweep', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '9000' },
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '2000' },
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '1000' },
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL_B, signed_max_claimable: '4000', charged_cumulative_amount: '4000' },
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: CHANNEL_B,
      payout_tx: `0x${'55'.repeat(32)}`,
      settled_delta: '4000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '4000',
    },
  ];
  assert.equal(evidence.latestCumulativeByChannel(rows).get(`eip155:8453|${CHANNEL}`), '2000');
  assert.equal(evidence.voucherPendingTotal(rows), '2000');
  assert.equal(evidence.recordedChannelBinding(rows, 'eip155:8453', CHANNEL), null);
  assert.equal(evidence.publicErrorMentionsSecret({ error: 'nope' }, ['sess']), false);
  assert.equal(evidence.publicErrorMentionsSecret('leaked sess', ['sess']), true);
  const projected = evidence.projectVoucherRowForBook({
    kind: 'voucher_claim',
    payer: '0xdead',
    payment: { ref: 'secret-ref', auth_nonce: 'nonce', rail: 'usdc' },
  });
  assert.equal(projected.payer, undefined);
  assert.equal(projected.payment, undefined);

  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  assert.equal(voucherStore.canonicalVoucherAgentId(1), '1');
  assert.equal(voucherStore.canonicalVoucherAgentId(0), null);
  assert.equal(voucherStore.canonicalVoucherAgentId('01'), null);
  let invalidOne;
  assert.doesNotThrow(() => {
    invalidOne = voucherStore.appendVoucherEvidenceRow(0, { kind: 'voucher_claim' }, storeOpts());
  });
  assert.ok(invalidOne && typeof invalidOne === 'object');
  assert.strictEqual(invalidOne.ok, false);
  assert.strictEqual(invalidOne.status, 400);
  assert.strictEqual(invalidOne.error, 'invalid_agent_id');
  assert.equal(voucherStore.appendVoucherEvidenceRows(9, [], storeOpts()).ok, true);
  assert.equal(voucherStore.voucherEvidenceFileExists(0, storeOpts()), false);
  const corrupt = path.join(process.env.AGENTS_DIR, 'voucher-evidence', '9.jsonl');
  fs.appendFileSync(corrupt, 'not-json\n{"kind":"voucher_claim","channel_id":"keep"}\nnull\n');
  const kept = voucherStore.readVoucherEvidenceRows(9, storeOpts());
  assert.equal(kept.some((row) => row.channel_id === 'keep'), true);
  assert.equal(kept.some((row) => row == null), false);

  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  const opts = storeOpts();
  const invalid = closureStore.appendUnsettledClosureRow({ schema: 'nope' }, opts);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 400);
  const missingAttempt = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'missing-attempt',
    attempt_ref: '',
  }), opts);
  assert.equal(missingAttempt.ok, false);
  assert.equal(missingAttempt.error, 'attempt_ref_required');
  const mismatch = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'mismatch-1',
    attempt_ref: 'attempt-mismatch',
    supersedes: 'term-1',
    reason: 'wrong attempt',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, 'supersedes_attempt_mismatch');
  const open = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'open-blank',
    attempt_ref: 'attempt-blank',
    state: 'open',
    closed: false,
    supersedes: '   ',
  }), opts);
  assert.equal(open.ok, false);
  fs.appendFileSync(opts.file, 'not-json\n{"closure_id":"kept-line","agent_id":7}\n');
  assert.equal(closureStore.readUnsettledClosureRows(opts).some((row) => row.closure_id === 'kept-line'), true);
  assert.equal(closureStore.unsettledClosureFileExists(opts), true);
});

test('sweep decoder and receipt branches reject malformed payouts', async () => {
  assert.equal(sweep.decodeEvmChannelState('0x1234'), null);
  assert.equal(sweep.decodeEvmChannelState(null), null);
  assert.equal(sweep.evmChannelsCallData('0x1'), null);
  assert.equal(sweep.evmChannelsCallData(CHANNEL).startsWith('0x7a7ebd7b'), true);
  assert.equal(sweep.decodeSolanaChannelAccount('', sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM), null);
  assert.equal(sweep.decodeSolanaChannelAccount(Buffer.alloc(256).toString('base64'), 'Other111111111111111111111111111111111111'), null);
  const badDisc = Buffer.alloc(256);
  badDisc[0] = 1;
  badDisc[1] = 2;
  assert.equal(sweep.decodeSolanaChannelAccount(badDisc.toString('base64'), sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM), null);

  const hexStatus = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ status: '0x1' }), headBlock: 12 }),
  });
  assert.equal(hexStatus.status, 'pass', hexStatus.reason);
  const failed = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ status: 0 }), headBlock: 12 }),
  });
  assert.equal(failed.reason, 'tx_failed');
  const noHead = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt(), headBlock: null }),
  });
  assert.equal(noHead.reason, 'not_finalized');
  const exact = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ blockNumber: 10 }), headBlock: 11 }),
    minConfirmations: 2,
  });
  assert.equal(exact.status, 'pass', exact.reason);
  const removedReceipt = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ removed: true }), headBlock: 12 }),
  });
  assert.equal(removedReceipt.reason, 'removed_log');
  const stringRemoved = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({ logs: [{ ...evmReceipt().logs[0], removed: 'true' }] }),
      headBlock: 12,
    }),
  });
  assert.equal(stringRemoved.reason, 'removed_log');

  const settledLog = {
    address: sweep.X402_BATCH_SETTLEMENT,
    topics: [
      '0x7337b4386b690fdb8ba66905b92b9d45d33bc6626ee2620c905fb150ec0cc47d',
      pad(PAY_TO),
      pad(USDC),
      pad(OTHER),
    ],
    data: `0x${(1500).toString(16)}`,
  };
  const capped = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({ logs: [...evmReceipt().logs, settledLog] }),
      headBlock: 12,
    }),
  });
  assert.equal(capped.reason, 'underpay');

  const claimOnlyFlag = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      claim_only: true,
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(claimOnlyFlag.reason, 'claim_only');
  const methodOnly = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      method: 'claim',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(methodOnly.reason, 'claim_only');
  const wrongAsset = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      kind: 'settle',
      recipient: PAY_TO,
      asset: SPAM,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(wrongAsset.reason, 'wrong_asset');
  const namedDelta = await sweep.checkVoucherSweep(sweepRequest({
    channels: [{
      channel_id: CHANNEL,
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      settled_delta: '1999',
    }],
  }), {
    reader: async () => ({
      finalized: true,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(namedDelta.reason, 'channel_delta_invalid');
  const beforeMismatch = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '1', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(beforeMismatch.reason, 'channel_delta_mismatch');

  const noChannels = await sweep.checkVoucherSweep({ ...sweepRequest(), channels: [] });
  assert.equal(noChannels.reason, 'channels_required');
  const badRequest = await sweep.checkVoucherSweep(null);
  assert.equal(badRequest.status, 'fail');

  delete process.env.BASE_RPC_URL;
  delete process.env.SETTLEMENT_RPC_URL;
  delete process.env.SOLANA_RPC_URL;
  const liveMissing = await sweep.checkVoucherSweep(sweepRequest());
  assert.equal(liveMissing.status, 'could_not_check');
  const liveSolMissing = await sweep.checkVoucherSweep({
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  });
  assert.equal(liveSolMissing.status, 'could_not_check');

  const solRequest = {
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  };
  const unfinal = await sweep.checkVoucherSweep(solRequest, {
    reader: async () => ({ tx: { ...solTx(), finalized: false } }),
  });
  assert.equal(unfinal.reason, 'not_finalized');
  const noKind = await sweep.checkVoucherSweep(solRequest, {
    reader: async () => {
      const tx = solTx();
      tx.transaction.message.instructions = tx.transaction.message.instructions.filter((ix) => ix.programId !== sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
      return { tx };
    },
  });
  assert.equal(noKind.status, 'could_not_check');
  const indexed = await sweep.checkVoucherSweep(solRequest, {
    reader: async () => {
      const tx = solTx();
      const programIndex = tx.transaction.message.accountKeys.findIndex((key) => key.pubkey === sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
      tx.transaction.message.instructions = tx.transaction.message.instructions.map((ix) => (
        ix.programId === sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM
          ? { programIdIndex: programIndex, data: ix.data }
          : ix
      ));
      return { tx };
    },
  });
  assert.equal(indexed.status, 'pass', indexed.reason);
});

test('closure route reports idempotent replay and rejects a blank correction', async () => {
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-closure' });
  const body = {
    session: agent.session,
    close_method: 'eip3009',
    closure_id: 'route-closure-1',
    attempt_ref: 'route-attempt-1',
    authorization: { auth_nonce: `0x${'11'.repeat(32)}` },
  };
  const missingMethod = await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session }),
  });
  assert.equal(missingMethod.status, 400);
  assert.equal((await missingMethod.json()).error, 'close_method_required');

  const uncheckedClosure = await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      close_method: 'eip3009',
      closure_id: 'route-unchecked-1',
      attempt_ref: 'route-unchecked-attempt',
      authorization: { auth_nonce: `0x${'44'.repeat(32)}` },
    }),
  });
  const uncheckedBody = await uncheckedClosure.json();
  assert.equal(uncheckedClosure.status, 200, JSON.stringify(uncheckedBody));
  assert.equal(uncheckedBody.row.boundary.comparison, 'domain_mismatch');

  const first = await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const firstBody = await first.json();
  assert.equal(first.status, 200, JSON.stringify(firstBody));
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.idempotent, false);
  assert.equal(firstBody.row.closure_id, 'route-closure-1');

  const again = await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const againBody = await again.json();
  assert.equal(again.status, 200, JSON.stringify(againBody));
  assert.equal(againBody.ok, true);
  assert.equal(againBody.idempotent, true);

  const blank = await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...body,
      closure_id: 'route-closure-2',
      supersedes: 'route-closure-1',
      reason: '   ',
    }),
  });
  assert.equal(blank.status, 400);
  assert.equal((await blank.json()).error, 'correction_reason_required');
});

function listenRpc(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = handler(body.method, body.params);
      res.setHeader('content-type', 'application/json');
      if (result && result.rpcError) {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'boom' } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: result ?? null }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(done);
        }),
      });
    });
  });
}

function channelWord(total) {
  return `0x${'0'.repeat(64)}${BigInt(total).toString(16).padStart(64, '0')}`;
}

test('live sweep reader verifies finalized Base and Solana RPC responses', async () => {
  const receipt = {
    status: '0x1',
    blockNumber: '0xa',
    to: sweep.X402_BATCH_SETTLEMENT,
    logs: [{
      address: USDC,
      topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
      data: `0x${(2000).toString(16).padStart(64, '0')}`,
      removed: false,
    }],
  };
  const baseRpc = await listenRpc((method) => {
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getTransactionByHash') {
      return { to: sweep.X402_BATCH_SETTLEMENT, input: `0x9db32a8f${'00'.repeat(64)}` };
    }
    if (method === 'eth_blockNumber') return '0xc';
    if (method === 'eth_getBlockByNumber') return { number: '0xb' };
    if (method === 'eth_call') return channelWord(2000);
    return null;
  });
  const unfinalRpc = await listenRpc((method) => {
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getTransactionByHash') return { to: sweep.X402_BATCH_SETTLEMENT, input: '0x9db32a8f' };
    if (method === 'eth_blockNumber') return '0xc';
    if (method === 'eth_getBlockByNumber') return { number: '0x9' };
    if (method === 'eth_call') return channelWord(2000);
    return null;
  });
  const missingRpc = await listenRpc((method) => {
    if (method === 'eth_getTransactionReceipt') return null;
    return null;
  });
  const account = Buffer.alloc(256);
  account[0] = 1;
  account[1] = 1;
  account.writeBigUInt64LE(2000n, 28);
  const solRpc = await listenRpc((method) => {
    if (method === 'getTransaction') {
      const tx = solTx();
      delete tx.finalized;
      delete tx.channels;
      return tx;
    }
    if (method === 'getAccountInfo') {
      return { value: { owner: sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM, data: [account.toString('base64'), 'base64'] } };
    }
    return null;
  });
  const solMissing = await listenRpc((method) => (method === 'getTransaction' ? null : null));
  try {
    process.env.BASE_RPC_URL = baseRpc.url;
    delete process.env.SETTLEMENT_RPC_URL;
    const live = await sweep.checkVoucherSweep(sweepRequest());
    assert.equal(live.status, 'pass', live.reason);

    process.env.BASE_RPC_URL = unfinalRpc.url;
    const unfinal = await sweep.checkVoucherSweep(sweepRequest());
    assert.equal(unfinal.status, 'could_not_check');
    assert.equal(unfinal.reason, 'not_finalized');

    process.env.SETTLEMENT_RPC_URL = missingRpc.url;
    delete process.env.BASE_RPC_URL;
    const missing = await sweep.checkVoucherSweep(sweepRequest());
    assert.equal(missing.status, 'could_not_check');

    process.env.SOLANA_RPC_URL = solRpc.url;
    const solLive = await sweep.checkVoucherSweep({
      network: 'solana',
      payout_tx: '5'.repeat(64),
      expected_recipient: PAY_TO_SVM,
      asset: SOL_MINT,
      channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    });
    assert.equal(solLive.status, 'pass', solLive.reason);

    process.env.SOLANA_RPC_URL = solMissing.url;
    const solGone = await sweep.checkVoucherSweep({
      network: 'solana',
      payout_tx: '5'.repeat(64),
      expected_recipient: PAY_TO_SVM,
      asset: SOL_MINT,
      channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    });
    assert.equal(solGone.status, 'could_not_check');
  } finally {
    await baseRpc.close();
    await unfinalRpc.close();
    await missingRpc.close();
    await solRpc.close();
    await solMissing.close();
    delete process.env.BASE_RPC_URL;
    delete process.env.SETTLEMENT_RPC_URL;
    delete process.env.SOLANA_RPC_URL;
  }
});

test('store path resolution and remaining sweep fallbacks stay observable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voucher-path-'));
  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  process.env.CHIT_VOUCHER_EVIDENCE_DIR = dir;
  process.env.CHIT_UNSETTLED_CLOSURE_FILE = path.join(dir, 'closure.jsonl');
  assert.equal(voucherStore.resolveVoucherEvidenceDir({}), path.resolve(dir));
  assert.equal(closureStore.resolveUnsettledClosureFile({}), path.resolve(dir, 'closure.jsonl'));
  assert.equal(voucherStore.resolveVoucherEvidenceDir({ dir: '  ' , ledgerDir: dir }), voucherStore.defaultVoucherEvidenceDir(dir));
  assert.equal(closureStore.resolveUnsettledClosureFile({ file: ' ', ledgerDir: dir }), closureStore.defaultUnsettledClosureFile(dir));
  delete process.env.CHIT_VOUCHER_EVIDENCE_DIR;
  delete process.env.CHIT_UNSETTLED_CLOSURE_FILE;

  delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
  const off = voucherStore.appendVoucherEvidenceRows(3, [{ kind: 'voucher_claim' }], { env: process.env, ledgerDir: dir });
  assert.equal(off.ok, false);
  assert.equal(off.status, 404);
  const offOne = voucherStore.appendVoucherEvidenceRow(3, { kind: 'voucher_claim' }, { env: process.env, ledgerDir: dir });
  assert.equal(offOne.ok, false);
  const closureOff = closureStore.appendUnsettledClosureRow(closureRow({ closure_id: 'off-1' }), { env: process.env, file: path.join(dir, 'off.jsonl') });
  assert.equal(closureOff.ok, false);

  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  const conflict = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'obj-1',
    attempt_ref: { kind: 'x402_pending', pending_id: 'pend-1' },
    state: 'cancelled',
    closed: true,
  }), storeOpts());
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);

  assert.equal(evidence.canonicalChannelId(null, 'base'), null);
  assert.equal(evidence.canonicalChannelId('   ', 'solana'), null);
  assert.equal(sweep.decodeEvmChannelState(`0x${'0'.repeat(128)}`).total_claimed, '0');
  assert.equal(sweep.decodeEvmChannelState(`0x${'0'.repeat(127)}`), null);

  const dataFallback = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({ input: undefined, data: `0x9db32a8f${'00'.repeat(64)}` }),
      headBlock: 12,
    }),
  });
  assert.equal(dataFallback.status, 'pass', dataFallback.reason);

  const shortTopic = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), '0x1234'],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(shortTopic.status, 'fail');

  const equalWatermark = await sweep.checkVoucherSweep(sweepRequest({
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '2000', claimed_watermark_after: '2000' }],
  }), {
    reader: async () => ({
      finalized: true,
      kind: 'payout',
      recipient: PAY_TO,
      amount: '0',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '2000', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(equalWatermark.status, 'pass', equalWatermark.reason);

  const notPayout = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      kind: 'approve',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(notPayout.reason, 'not_payout');

  const leading = await sweep.checkVoucherSweep({
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => {
      const tx = solTx();
      const ix = tx.transaction.message.instructions.find((row) => row.programId === sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
      ix.data = `${ix.data}`;
      return { tx };
    },
  });
  assert.equal(leading.status, 'pass', leading.reason);
  const zeroPrefixed = base58Encode(Buffer.from([0, 7]));
  assert.equal(zeroPrefixed.startsWith('1'), true);
  const leadingZero = await sweep.checkVoucherSweep({
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => {
      const tx = solTx();
      const ix = tx.transaction.message.instructions.find((row) => row.programId === sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
      ix.data = zeroPrefixed;
      return { tx };
    },
  });
  assert.notEqual(leadingZero.status, 'pass');

  const bad58 = await sweep.checkVoucherSweep({
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => {
      const tx = solTx();
      const ix = tx.transaction.message.instructions.find((row) => row.programId === sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
      ix.data = '0OIl';
      return { tx };
    },
  });
  assert.equal(bad58.status, 'could_not_check');
});

test('mutation survivors stay pinned across stores, normalizers, and sweep branches', async () => {
  const savedAgents = process.env.AGENTS_DIR;
  const savedEvidenceDir = process.env.CHIT_VOUCHER_EVIDENCE_DIR;
  const savedClosureFile = process.env.CHIT_UNSETTLED_CLOSURE_FILE;
  delete process.env.CHIT_VOUCHER_EVIDENCE_DIR;
  delete process.env.CHIT_UNSETTLED_CLOSURE_FILE;

  assert.equal(
    voucherStore.defaultVoucherEvidenceDir(null),
    path.join(path.resolve(savedAgents.trim()), 'voucher-evidence'),
  );
  assert.equal(
    closureStore.defaultUnsettledClosureFile(null),
    path.join(path.resolve(savedAgents.trim()), 'unsettled-closure.jsonl'),
  );
  process.env.AGENTS_DIR = '   ';
  assert.equal(
    voucherStore.defaultVoucherEvidenceDir(null).endsWith(`${path.sep}data${path.sep}agents${path.sep}voucher-evidence`),
    true,
  );
  assert.equal(
    closureStore.defaultUnsettledClosureFile(null).endsWith(`${path.sep}data${path.sep}agents${path.sep}unsettled-closure.jsonl`),
    true,
  );
  delete process.env.AGENTS_DIR;
  assert.equal(voucherStore.defaultVoucherEvidenceDir(null).includes(`${path.sep}voucher-evidence`), true);
  assert.equal(closureStore.defaultUnsettledClosureFile(null).includes('unsettled-closure.jsonl'), true);
  process.env.AGENTS_DIR = savedAgents;

  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'voucher-isolated-'));
  const flagEnv = { CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: 'true', CHIT_UNSETTLED_CLOSURE_ENABLED: 'true' };
  assert.deepEqual(voucherStore.readVoucherEvidenceRows(4, { env: flagEnv, ledgerDir: isolated }), []);
  assert.deepEqual(closureStore.readUnsettledClosureRows({ env: flagEnv, file: path.join(isolated, 'missing.jsonl') }), []);
  assert.equal(voucherStore.appendVoucherEvidenceRows(4, [{ kind: 'voucher_claim', channel_id: CHANNEL }], { env: flagEnv, ledgerDir: isolated }).ok, true);
  assert.equal(voucherStore.readVoucherEvidenceRows(4, { env: flagEnv, ledgerDir: isolated }).length, 1);
  let invalidMany;
  assert.doesNotThrow(() => {
    invalidMany = voucherStore.appendVoucherEvidenceRows(0, [{ kind: 'voucher_claim' }], { env: flagEnv, ledgerDir: isolated });
  });
  assert.ok(invalidMany && typeof invalidMany === 'object');
  assert.strictEqual(invalidMany.ok, false);
  assert.strictEqual(invalidMany.status, 400);
  assert.strictEqual(invalidMany.error, 'invalid_agent_id');

  const dirAsFile = path.join(isolated, 'voucher-evidence', '5.jsonl');
  fs.mkdirSync(dirAsFile, { recursive: true });
  assert.throws(() => voucherStore.readVoucherEvidenceRows(5, { env: flagEnv, ledgerDir: isolated }));
  const closureDir = path.join(isolated, 'closure-dir');
  fs.mkdirSync(closureDir);
  assert.throws(() => closureStore.readUnsettledClosureRows({ env: flagEnv, file: closureDir }));

  const nullFile = path.join(isolated, 'nulls.jsonl');
  fs.writeFileSync(nullFile, 'null\n{"closure_id":"kept-null","agent_id":7}\n');
  const nullRows = closureStore.readUnsettledClosureRows({ env: flagEnv, file: nullFile });
  assert.equal(nullRows.length, 1);
  assert.equal(nullRows[0].closure_id, 'kept-null');

  const opts = { env: flagEnv, file: path.join(isolated, 'closure.jsonl') };
  let missing;
  assert.doesNotThrow(() => {
    missing = closureStore.appendUnsettledClosureRow(closureRow({
      closure_id: 'pin-missing',
      attempt_ref: 'pin-attempt',
      supersedes: 'nope',
      reason: 'missing',
      state: 'open',
      closed: false,
    }), opts);
  });
  assert.ok(missing && typeof missing === 'object');
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.status, 409);
  assert.strictEqual(missing.error, 'supersedes_unknown');

  assert.equal(closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'pin-a',
    attempt_ref: 'pin-attempt',
  }), opts).ok, true);
  const cross = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'pin-cross',
    agent_id: 8,
    attempt_ref: 'pin-other',
  }), opts);
  assert.equal(cross.ok, true);
  const crossSupersede = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'pin-cross-2',
    attempt_ref: 'pin-other',
    supersedes: 'pin-cross',
    reason: 'cross',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(crossSupersede.ok, false);
  assert.equal(crossSupersede.error, 'supersedes_cross_agent');

  const overwrite = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'pin-b',
    attempt_ref: 'pin-attempt',
    state: 'open',
    closed: false,
  }), opts);
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.error, 'terminal_requires_supersedes');

  const blankSupersede = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'pin-blank',
    attempt_ref: 'pin-fresh',
    state: 'open',
    closed: false,
    supersedes: '   ',
  }), opts);
  assert.equal(blankSupersede.ok, false);
  assert.equal(blankSupersede.error, 'invalid_closure_row');

  assert.equal(evidence.canonicalChannelId(CHANNEL_SVM, null), CHANNEL_SVM);
  assert.equal(evidence.canonicalChannelId(CHANNEL, 'not-a-network'), CHANNEL);
  assert.equal(evidence.canonicalRecipient(PAY_TO, null), PAY_TO);
  assert.equal(evidence.canonicalRecipient(PAY_TO_SVM, 'not-a-network'), PAY_TO_SVM);
  assert.equal(evidence.canonicalPayoutTx(`0x${'AB'.repeat(32)}`, 'solana'), `0x${'AB'.repeat(32)}`);
  assert.equal(evidence.canonicalPayoutTx(`0x${'ab'.repeat(32)}`, 'base'), `0x${'ab'.repeat(32)}`);

  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '2000' },
    payload: { payment: { ref: 'nested-only' } },
  }).error, 'payment_ref_not_allowed_on_voucher');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '2000' },
    payload: { payment: { auth_nonce: 'nested-nonce' } },
  }).error, 'payment_ref_not_allowed_on_voucher');

  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: { type: 'voucher_commitment', scheme: 'batch-settlement', value: 12 },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: { type: 'voucher_commitment', scheme: 'batch-settlement', value: ':2000' },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: { type: 'voucher_commitment', scheme: 'batch-settlement', value: `${CHANNEL}:` },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: {
      type: 'voucher_commitment',
      scheme: 'batch-settlement',
      value: { channelId: CHANNEL, signedMaxClaimable: '2000' },
    },
  }).ok, true);
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    reference: {
      type: 'voucher_commitment',
      scheme: 'batch-settlement',
      value: { signedMaxClaimable: '2000' },
    },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    channelState: { signedMaxClaimable: '2000' },
  }).error, 'voucher_commitment_invalid');
  assert.equal(evidence.normalizeVoucherCommitment({
    network: 'base',
    recipient: PAY_TO,
    voucher: { channelId: CHANNEL },
  }).error, 'voucher_commitment_invalid');

  const laterCharge = [
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '2000', charged_cumulative_amount: '2000', recipient: PAY_TO, asset: USDC },
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '2000', charged_cumulative_amount: '500', recipient: PAY_TO, asset: USDC },
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL_B, signed_max_claimable: '900', recipient: OTHER, asset: USDC },
  ];
  assert.equal(evidence.voucherPendingTotal(laterCharge), '2900');
  assert.equal(evidence.recordedChannelBinding(laterCharge, 'eip155:8453', CHANNEL).recipient, PAY_TO);
  const reboundRows = [
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '2000', recipient: PAY_TO, asset: USDC },
    { kind: 'voucher_claim', network: 'eip155:8453', channel_id: CHANNEL, signed_max_claimable: '3000', recipient: OTHER, asset: USDC },
  ];
  assert.equal(evidence.recordedChannelBinding(reboundRows, 'eip155:8453', CHANNEL).recipient, PAY_TO);
  assert.equal(evidence.recordedChannelBinding(laterCharge, 'eip155:8453', CHANNEL_B).recipient, OTHER);

  const projected = evidence.projectVoucherRowForBook({
    kind: 'voucher_claim',
    note: { ref: 'keep-me' },
    payment: 'raw-payment',
  });
  assert.equal(projected.note.ref, 'keep-me');
  assert.equal(projected.payment, undefined);

  const mixed = await sweep.checkVoucherSweep(sweepRequest({ expected_recipient: PAY_TO.toUpperCase().replace('0X', '0x') }), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), pad(PAY_TO.toUpperCase().replace('0X', '0x'))],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(mixed.status, 'pass', mixed.reason);

  const forty = PAY_TO.slice(2);
  assert.equal(forty.length, 40);
  const fortyTopic = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), forty],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(fortyTopic.status, 'pass', fortyTopic.reason);

  assert.equal(sweep.decodeEvmChannelState(`0x${'00'.repeat(64)}`).total_claimed, '0');
  assert.equal(sweep.decodeEvmChannelState(`0x${'00'.repeat(63)}0`), null);

  const settledWrongLen = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [
          ...evmReceipt().logs,
          {
            address: sweep.X402_BATCH_SETTLEMENT,
            topics: [
              '0x7337b4386b690fdb8ba66905b92b9d45d33bc6626ee2620c905fb150ec0cc47d',
              pad(PAY_TO),
              pad(USDC),
            ],
            data: `0x${(1).toString(16)}`,
          },
        ],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(settledWrongLen.status, 'pass', settledWrongLen.reason);

  const settledWrongReceiver = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [
          ...evmReceipt().logs,
          {
            address: sweep.X402_BATCH_SETTLEMENT,
            topics: [
              '0x7337b4386b690fdb8ba66905b92b9d45d33bc6626ee2620c905fb150ec0cc47d',
              pad(OTHER),
              pad(USDC),
              pad(OTHER),
            ],
            data: `0x${(1).toString(16)}`,
          },
        ],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(settledWrongReceiver.status, 'pass', settledWrongReceiver.reason);

  const injectedUnfinal = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: false,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(injectedUnfinal.reason, 'not_finalized');
  const injectedRemoved = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      removed: true,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(injectedRemoved.reason, 'removed_log');

  const noAssetMatch = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(noAssetMatch.status, 'pass', noAssetMatch.reason);

  const solRequest = {
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  };
  const noTransfer = await sweep.checkVoucherSweep(solRequest, {
    reader: async () => {
      const tx = solTx();
      tx.transaction.message.instructions = tx.transaction.message.instructions.filter((ix) => ix.programId !== TOKEN_PROGRAM);
      tx.meta.preTokenBalances = [];
      tx.meta.postTokenBalances = [];
      return { tx };
    },
  });
  assert.equal(noTransfer.reason, 'claim_only');

  const wrongDest = await sweep.checkVoucherSweep(solRequest, {
    reader: async () => ({ tx: solTx({ destOwner: 'Dest1111111111111111111111111111111111111' }) }),
  });
  assert.equal(wrongDest.status, 'fail');
  assert.equal(wrongDest.reason, 'claim_only');

  const midOneData = base58Encode(Buffer.from([7, 33, 4, 9]));
  assert.equal(midOneData, 'Ba1Ax');
  const midOne = await sweep.checkVoucherSweep(solRequest, {
    reader: async () => {
      const tx = solTx();
      const ix = tx.transaction.message.instructions.find((row) => row.programId === sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM);
      ix.data = midOneData;
      return { tx };
    },
  });
  assert.equal(midOne.status, 'pass', midOne.reason);

  const receipt = {
    status: '0x1',
    blockNumber: '0xa',
    to: sweep.X402_BATCH_SETTLEMENT,
    logs: [{
      address: USDC,
      topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
      data: `0x${(2000).toString(16).padStart(64, '0')}`,
    }],
  };
  const equalFinal = await listenRpc((method) => {
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getTransactionByHash') return { to: sweep.X402_BATCH_SETTLEMENT, input: `0x9db32a8f${'00'.repeat(64)}` };
    if (method === 'eth_blockNumber') return '0xc';
    if (method === 'eth_getBlockByNumber') return { number: '0xa' };
    if (method === 'eth_call') return channelWord(2000);
    return null;
  });
  const missingChannels = await listenRpc((method) => {
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getTransactionByHash') return { to: '', input: `0x9db32a8f${'00'.repeat(64)}` };
    if (method === 'eth_blockNumber') return '0xc';
    if (method === 'eth_getBlockByNumber') return { number: '0xb' };
    if (method === 'eth_call') return '0x1234';
    return null;
  });
  const dataOnly = await listenRpc((method) => {
    if (method === 'eth_getTransactionReceipt') return { ...receipt, to: '' };
    if (method === 'eth_getTransactionByHash') return { to: sweep.X402_BATCH_SETTLEMENT, data: `0x9db32a8f${'00'.repeat(64)}` };
    if (method === 'eth_blockNumber') return '0xc';
    if (method === 'eth_getBlockByNumber') return { number: '0xb' };
    if (method === 'eth_call') return channelWord(2000);
    return null;
  });
  const solNoAccount = await listenRpc((method) => {
    if (method === 'getTransaction') {
      const tx = solTx();
      delete tx.finalized;
      delete tx.channels;
      return tx;
    }
    if (method === 'getAccountInfo') return { value: null };
    return null;
  });
  try {
    process.env.BASE_RPC_URL = equalFinal.url;
    const equalLive = await sweep.checkVoucherSweep(sweepRequest());
    assert.equal(equalLive.status, 'pass', equalLive.reason);

    process.env.BASE_RPC_URL = missingChannels.url;
    const channelMiss = await sweep.checkVoucherSweep(sweepRequest());
    assert.equal(channelMiss.status, 'could_not_check');

    process.env.SETTLEMENT_RPC_URL = dataOnly.url;
    delete process.env.BASE_RPC_URL;
    const dataLive = await sweep.checkVoucherSweep(sweepRequest({ payout_tx: `0x${'AB'.repeat(32)}` }));
    assert.equal(dataLive.status, 'pass', dataLive.reason);

    process.env.SOLANA_RPC_URL = solNoAccount.url;
    const solMiss = await sweep.checkVoucherSweep(solRequest);
    assert.equal(solMiss.status, 'could_not_check');
  } finally {
    await equalFinal.close();
    await missingChannels.close();
    await dataOnly.close();
    await solNoAccount.close();
    delete process.env.BASE_RPC_URL;
    delete process.env.SETTLEMENT_RPC_URL;
    delete process.env.SOLANA_RPC_URL;
  }
  if (savedEvidenceDir != null) process.env.CHIT_VOUCHER_EVIDENCE_DIR = savedEvidenceDir;
  if (savedClosureFile != null) process.env.CHIT_UNSETTLED_CLOSURE_FILE = savedClosureFile;
  process.env.AGENTS_DIR = savedAgents;
});

test('sweep and closure routes pin auth, payout case, charged totals, and closure fallbacks', async () => {
  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-route-pin' });
  const post = (pathName, body) => fetch(`${base}/v1/agents/${agent.agent_id}${pathName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const sweepUnauth = await post('/book/vouchers/sweep', { network: 'base' });
  assert.equal(sweepUnauth.status, 401);
  const closureUnauth = await post('/book/unsettled-closure', { close_method: 'eip3009' });
  assert.equal(closureUnauth.status, 401);
  const sweepWrong = await post('/book/vouchers/sweep', { session: 'nope', network: 'base' });
  assert.equal(sweepWrong.status, 403);

  const claimed = await post('/book/vouchers', {
    session: agent.session,
    network: 'base',
    recipient: PAY_TO,
    payload: {
      channelState: { channelId: CHANNEL, signedMaxClaimable: '4000' },
      chargedCumulativeAmount: '1500',
    },
  });
  const claimedBody = await claimed.json();
  assert.equal(claimed.status, 200, JSON.stringify(claimedBody));
  assert.equal(claimedBody.voucher_pending_total, '1500');

  sweep.setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '500',
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
  }));
  const swept = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `  0x${'AB'.repeat(32)}  `,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
  });
  const sweptBody = await swept.json();
  assert.equal(swept.status, 200, JSON.stringify(sweptBody));
  assert.equal(sweptBody.ok, true);
  assert.equal(sweptBody.idempotent, false);
  assert.equal(sweptBody.voucher_pending_total, '1000');

  const replay = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'ab'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
  });
  const replayBody = await replay.json();
  assert.equal(replay.status, 200, JSON.stringify(replayBody));
  assert.equal(replayBody.idempotent, true);
  assert.equal(replayBody.voucher_pending_total, '1000');

  const missingNetwork = await post('/book/vouchers/sweep', {
    session: agent.session,
    payout_tx: `0x${'ab'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
  });
  assert.equal(missingNetwork.status, 400);

  sweep.setVoucherSweepReaderForTests(async () => ({ rpc_error: true }));
  const unchecked = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'ee'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '500', claimed_watermark_after: '700' }],
  });
  assert.equal(unchecked.status, 502);
  assert.equal((await unchecked.json()).error, 'COULD_NOT_CHECK');

  sweep.setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'claim',
    recipient: PAY_TO,
    amount: '200',
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '500', claimed_watermark_after: '700' }],
  }));
  const claimSweep = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'ef'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '500', claimed_watermark_after: '700' }],
  });
  assert.equal(claimSweep.status, 409);
  assert.equal((await claimSweep.json()).error, 'claim_only');

  const closed = await post('/book/unsettled-closure', {
    session: agent.session,
    close_method: 'eip3009',
    closure_id: 'route-pin-1',
    attempt_id: 'route-pin-attempt',
    receipt_ref: 'rcpt-1',
    authorization: { auth_nonce: `0x${'22'.repeat(32)}` },
  });
  const closedBody = await closed.json();
  assert.equal(closed.status, 200, JSON.stringify(closedBody));
  assert.equal(closedBody.row.closure_id, 'route-pin-1');
  assert.equal(closedBody.idempotent, false);

  delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
  const closureOff = await post('/book/unsettled-closure', {
    session: agent.session,
    close_method: 'eip3009',
  });
  const unmatched = await fetch(`${base}/v1/agents/${agent.agent_id}/book/does-not-exist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: agent.session }),
  });
  assert.equal(closureOff.status, 404);
  assert.equal(await closureOff.text(), await unmatched.text());
  assert.equal(closureOff.headers.get('cache-control'), unmatched.headers.get('cache-control'));
});

test('remaining non-equivalent branches reject the cases mutants would accept', async () => {
  const savedVoucher = process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  const savedClosure = process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
  delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'voucher-env-'));
  const onEnv = { CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED: 'true', CHIT_UNSETTLED_CLOSURE_ENABLED: 'true' };
  assert.equal(voucherStore.appendVoucherEvidenceRow(6, { kind: 'voucher_claim', channel_id: CHANNEL }, { env: onEnv, ledgerDir: isolated }).ok, true);
  assert.equal(voucherStore.readVoucherEvidenceRows(6, { env: onEnv, ledgerDir: isolated }).length, 1);
  const closureFile = path.join(isolated, 'closure.jsonl');
  assert.equal(closureStore.appendUnsettledClosureRow(closureRow({ closure_id: 'env-1', attempt_ref: 'env-attempt' }), { env: onEnv, file: closureFile }).ok, true);
  assert.equal(closureStore.readUnsettledClosureRows({ env: onEnv, file: closureFile }).length, 1);

  fs.writeFileSync(closureFile, `${JSON.stringify({ agent_id: 7, attempt_ref: 'tip-missing', state: 'open' })}\n`);
  const tipMissing = closureStore.appendUnsettledClosureRow(closureRow({
    closure_id: 'tip-next',
    attempt_ref: 'tip-missing',
    state: 'open',
    closed: false,
  }), { env: onEnv, file: closureFile });
  assert.equal(tipMissing.ok, false);
  assert.equal(tipMissing.error, 'closure_tip_missing');

  const badTopic = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{ address: USDC, topics: [TRANSFER, pad(OTHER), 12], data: `0x${(2000).toString(16)}` }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(badTopic.status, 'fail');

  const missingBefore = await sweep.checkVoucherSweep(sweepRequest({
    channels: [{ channel_id: CHANNEL, claimed_watermark_after: '2000' }],
  }), {
    reader: async () => ({ receipt: evmReceipt(), headBlock: 12 }),
  });
  assert.equal(missingBefore.reason, 'channel_delta_invalid');

  const flagged = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      finalized: true,
      not_finalized: true,
      kind: 'settle',
      recipient: PAY_TO,
      amount: '2000',
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
    }),
  });
  assert.equal(flagged.reason, 'not_finalized');

  const noBlock = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ blockNumber: null }), headBlock: 12 }),
  });
  assert.equal(noBlock.reason, 'not_finalized');

  const mixedTopic = `0x${'0'.repeat(24)}${PAY_TO.slice(2).toUpperCase()}`;
  const mixedCase = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [{
          address: USDC,
          topics: [TRANSFER, pad(OTHER), mixedTopic],
          data: `0x${(2000).toString(16)}`,
        }],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(mixedCase.status, 'pass', mixedCase.reason);

  const mixedReceiver = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({
        logs: [
          ...evmReceipt().logs,
          {
            address: sweep.X402_BATCH_SETTLEMENT,
            topics: [
              '0x7337b4386b690fdb8ba66905b92b9d45d33bc6626ee2620c905fb150ec0cc47d',
              `0x${'0'.repeat(24)}${PAY_TO.slice(2).toUpperCase()}`,
              pad(USDC),
              pad(OTHER),
            ],
            data: `0x${(1500).toString(16)}`,
          },
        ],
      }),
      headBlock: 12,
    }),
  });
  assert.equal(mixedReceiver.reason, 'underpay');

  const solPayout = await sweep.checkVoucherSweep({
    network: 'solana',
    payout_tx: '5'.repeat(64),
    expected_recipient: PAY_TO_SVM,
    asset: SOL_MINT,
    channels: [{ channel_id: CHANNEL_SVM, claimed_watermark_before: '0', claimed_watermark_after: '2000' }],
  }, {
    reader: async () => ({ tx: { ...solTx(), kind: 'payout' } }),
  });
  assert.equal(solPayout.status, 'pass', solPayout.reason);

  assert.equal(sweep.decodeEvmChannelState(12), null);
  assert.equal(sweep.decodeSolanaChannelAccount(null, sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM), null);
  assert.equal(sweep.decodeSolanaChannelAccount(Buffer.alloc(10).toString('base64'), sweep.SOLANA_PAYMENT_CHANNELS_PROGRAM), null);

  const seen = [];
  const receipt = {
    status: '0x1',
    blockNumber: '0xa',
    to: '',
    removed: false,
    logs: [{
      address: USDC,
      topics: [TRANSFER, pad(OTHER), pad(PAY_TO)],
      data: `0x${(2000).toString(16).padStart(64, '0')}`,
    }],
  };
  const rpc = await listenRpc((method, params) => {
    seen.push([method, params]);
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getTransactionByHash') return { to: sweep.X402_BATCH_SETTLEMENT, input: `0x9db32a8f${'00'.repeat(64)}` };
    if (method === 'eth_blockNumber') return '0xc';
    if (method === 'eth_getBlockByNumber') {
      if (params?.[1] !== false) return { rpcError: true };
      return { number: '0xb' };
    }
    if (method === 'eth_call') return channelWord(2000);
    return null;
  });
  try {
    process.env.BASE_RPC_URL = rpc.url;
    const live = await sweep.checkVoucherSweep(sweepRequest());
    assert.equal(live.status, 'pass', live.reason);
    assert.equal(seen.some((row) => row[0] === 'eth_getBlockByNumber' && row[1]?.[1] === false), true);
  } finally {
    await rpc.close();
    delete process.env.BASE_RPC_URL;
  }

  const oneConfirm = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ blockNumber: 12 }), headBlock: 12 }),
    minConfirmations: 0,
  });
  assert.equal(oneConfirm.status, 'pass', oneConfirm.reason);
  const zeroConfirm = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ blockNumber: 12 }), headBlock: 11 }),
    minConfirmations: 0,
  });
  assert.equal(zeroConfirm.reason, 'not_finalized');
  const negativeConfirm = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ blockNumber: 12 }), headBlock: 11 }),
    minConfirmations: -1,
  });
  assert.equal(negativeConfirm.reason, 'not_finalized');

  if (savedVoucher != null) process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = savedVoucher;
  else delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  if (savedClosure != null) process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = savedClosure;
  else delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;
});

test('closure route keeps receipt_ref and nonce account value', async () => {
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-closure-fields' });
  const res = await fetch(`${base}/v1/agents/${agent.agent_id}/book/unsettled-closure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: agent.session,
      close_method: 'solana_durable_nonce',
      closure_id: 'nonce-row-1',
      attempt_ref: 'nonce-attempt',
      receipt_ref: 'receipt-keep',
      signed_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
      read_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
      range_complete: true,
      read_from_slot: '250000000',
      earliest_required_block: '250000000',
      finalized_block_hash_matches: true,
      signed_nonce: 'Nonce1111111111111111111111111111111111111',
      nonce_account_value_at_finalized: 'Nonce1111111111111111111111111111111111111',
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.row.receipt_ref, 'receipt-keep');
  assert.equal(body.row.nonce_account_value, 'Nonce1111111111111111111111111111111111111');

  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';
  for (const pathName of ['/book/vouchers', '/book/vouchers/sweep', '/book/unsettled-closure']) {
    const nullBody = await fetch(`${base}/v1/agents/${agent.agent_id}${pathName}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xfuel-session': agent.session },
      body: 'null',
    });
    assert.equal(nullBody.status, 400, `${pathName} ${nullBody.status}`);
  }
});

test('extra channelState charged amounts and remaining sweep guards stay strict', async () => {
  process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED = 'true';
  process.env.CHIT_UNSETTLED_CLOSURE_ENABLED = 'true';

  const wrongTo = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({ receipt: evmReceipt({ to: OTHER }), headBlock: 12 }),
  });
  assert.strictEqual(wrongTo.status, 'fail');
  assert.strictEqual(wrongTo.reason, 'not_payout');

  const wrongSelector = await sweep.checkVoucherSweep(sweepRequest(), {
    reader: async () => ({
      receipt: evmReceipt({ input: `0xdeadbeef${'00'.repeat(64)}` }),
      headBlock: 12,
    }),
  });
  assert.strictEqual(wrongSelector.status, 'fail');
  assert.strictEqual(wrongSelector.reason, 'not_payout');

  const underflow = await sweep.checkVoucherSweep(sweepRequest({
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '2000', claimed_watermark_after: '1000' }],
  }), {
    reader: async () => ({ receipt: evmReceipt(), headBlock: 12 }),
  });
  assert.strictEqual(underflow.status, 'fail');
  assert.strictEqual(underflow.reason, 'channel_delta_invalid');

  const overswept = evidence.voucherPendingTotal([
    {
      kind: 'voucher_claim',
      network: 'eip155:8453',
      channel_id: CHANNEL,
      signed_max_claimable: '1000',
      charged_cumulative_amount: '1000',
    },
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: CHANNEL,
      payout_tx: `0x${'11'.repeat(32)}`,
      settled_delta: '1500',
    },
    {
      kind: 'voucher_claim',
      network: 'eip155:8453',
      channel_id: CHANNEL_B,
      signed_max_claimable: '2000',
      charged_cumulative_amount: '2000',
    },
  ]);
  assert.strictEqual(overswept, '2000');

  const agent = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-round3' });
  const post = (pathName, body) => fetch(`${base}/v1/agents/${agent.agent_id}${pathName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const extraClaim = await post('/book/vouchers', {
    session: agent.session,
    network: 'base',
    recipient: PAY_TO,
    channelState: { channelId: CHANNEL, signedMaxClaimable: '10000' },
    extra: { channelState: { chargedCumulativeAmount: '2500' } },
  });
  const extraBody = await extraClaim.json();
  assert.strictEqual(extraClaim.status, 200, JSON.stringify(extraBody));
  assert.strictEqual(extraBody.voucher_pending_total, '2500');
  const extraRows = voucherStore.readVoucherEvidenceRows(agent.agent_id, storeOpts());
  assert.ok(Array.isArray(extraRows));
  assert.strictEqual(extraRows.length, 1);
  assert.strictEqual(extraRows[0].charged_cumulative_amount, '2500');

  const payloadAgent = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-round3-payload' });
  const payloadClaim = await fetch(`${base}/v1/agents/${payloadAgent.agent_id}/book/vouchers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: payloadAgent.session,
      network: 'base',
      recipient: PAY_TO,
      payload: {
        extra: {
          channelState: {
            channelId: CHANNEL_B,
            signedMaxClaimable: '10000',
            chargedCumulativeAmount: '2500',
          },
        },
      },
    }),
  });
  const payloadBody = await payloadClaim.json();
  assert.strictEqual(payloadClaim.status, 200, JSON.stringify(payloadBody));
  assert.strictEqual(payloadBody.voucher_pending_total, '2500');

  const bare = app.locals.__test.agentRegistry.allocate({ taskId: 'mutation-round3-bare' });
  const noClaim = await fetch(`${base}/v1/agents/${bare.agent_id}/book/vouchers/sweep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: bare.session,
      network: 'base',
      payout_tx: `0x${'33'.repeat(32)}`,
      channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
    }),
  });
  const noClaimBody = await noClaim.json();
  assert.strictEqual(noClaim.status, 400);
  assert.strictEqual(noClaimBody.error, 'channel_claim_required');

  sweep.setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '500',
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
  }));
  const firstSweep = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'44'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '0', claimed_watermark_after: '500' }],
  });
  const firstSweepBody = await firstSweep.json();
  assert.strictEqual(firstSweep.status, 200, JSON.stringify(firstSweepBody));

  sweep.setVoucherSweepReaderForTests(async () => ({
    finalized: true,
    kind: 'settle',
    recipient: PAY_TO,
    amount: '700',
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '100', claimed_watermark_after: '800' }],
  }));
  const gap = await post('/book/vouchers/sweep', {
    session: agent.session,
    network: 'base',
    payout_tx: `0x${'55'.repeat(32)}`,
    channels: [{ channel_id: CHANNEL, claimed_watermark_before: '100', claimed_watermark_after: '800' }],
  });
  const gapBody = await gap.json();
  assert.strictEqual(gap.status, 400);
  assert.strictEqual(gapBody.error, 'channel_delta_invalid');

  const closed = await post('/book/unsettled-closure', {
    session: agent.session,
    close_method: 'eip3009',
    closure_id: 'round3-payer',
    attempt_ref: 'round3-attempt',
    payer: OTHER,
    authorization: { auth_nonce: `0x${'33'.repeat(32)}`, payer: OTHER },
  });
  const closedBody = await closed.json();
  assert.strictEqual(closed.status, 200, JSON.stringify(closedBody));
  assert.ok(closedBody.row && typeof closedBody.row === 'object');
  assert.strictEqual(closedBody.row.payer, undefined);
  assert.strictEqual('payer' in closedBody.row, false);
  assert.ok(closedBody.row.authorization && typeof closedBody.row.authorization === 'object');
  assert.strictEqual(closedBody.row.authorization.payer, undefined);
  assert.strictEqual('payer' in closedBody.row.authorization, false);
});
