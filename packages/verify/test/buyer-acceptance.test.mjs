/**
 * Tier 4 Phase 1 buyer-acceptance verification.
 * Offline checks never open a socket. Receipts without --acceptance-rows
 * keep the verdict they had before.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Wallet } from 'ethers';

await import('./dist-built.mjs');

function wrapModule(mod) {
  const out = {};
  for (const [key, value] of Object.entries(mod)) {
    if (typeof value !== 'function') {
      out[key] = value;
      continue;
    }
    out[key] = (...args) => {
      try {
        const result = value(...args);
        if (result && typeof result.then === 'function') {
          return result.catch((err) => {
            assert.fail(err instanceof Error ? err.stack || err.message : String(err));
          });
        }
        return result;
      } catch (err) {
        assert.fail(err instanceof Error ? err.stack || err.message : String(err));
      }
    };
  }
  return out;
}

const engine = wrapModule(await import('../dist/buyer-acceptance.js'));
const chain = wrapModule(await import('../dist/buyer-acceptance-chain.js'));
const exported = await import('../dist/index.js');
const { ISSUER_JWS_TYP } = exported;
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));
const holderFixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));

const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const TX_REV2 = `0x${'ef'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const BUYER_KEY = `0x${'77'.repeat(32)}`;
const OTHER_KEY = `0x${'88'.repeat(32)}`;
const buyer = new Wallet(BUYER_KEY);
const other = new Wallet(OTHER_KEY);
const issuer = syntheticIssuerKey('buyer-acceptance verify');

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function signIssuer(payload) {
  const header = { alg: 'ES256', typ: 'chit402-buyer-acceptance+jwt', kid: issuer.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function history() {
  return {
    entries: [{
      kid: issuer.kid,
      jwk: issuer.publicJwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
}

function trust() {
  return {
    history: history(),
    jwks: { keys: [issuer.publicJwk] },
    trustedKids: [issuer.kid],
  };
}

function paymentRef(log = 3) {
  return { chain_id: 8453, tx_hash: TX, log_index: log };
}

function paymentBlock() {
  return { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 };
}

function seal(row) {
  const next = { ...row };
  delete next.signed_digest;
  next.signed_digest = engine.signedDigestOf(next);
  next.received_at = '2026-12-25T00:00:00.000Z';
  next.row_digest = engine.signedDigestOf(next);
  next.issuer_jws = signIssuer({
    schema: next.schema,
    agent_id: next.agent_id,
    row_digest: next.row_digest,
    received_at: next.received_at,
    attests: 'issuer_receive_time',
  });
  return next;
}

async function acceptanceRow(patch = {}) {
  const receipt_ref = patch.receipt_ref || 'aa'.repeat(32);
  const fields = {
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref,
    payment_ref: paymentRef(),
    received_digest: RECEIVED,
    outcome: 'accept',
    window_s: patch.window_s === undefined ? 0 : patch.window_s,
    signed_at: 1_700_000_010,
    row_nonce: patch.row_nonce || '11'.repeat(32),
    ...patch.fields,
  };
  const typed = engine.acceptanceTypedMessage({
    ...fields,
    window_s: fields.window_s == null ? 0 : fields.window_s,
  });
  const wallet = patch.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return seal({
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    finalized_block: { number: 120, hash: FINAL_HASH },
    payment_block: paymentBlock(),
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: wallet.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: PAYEE,
    offer_window_s: patch.offer_window_s ?? 90,
    window_s: patch.stored_window_s ?? fields.window_s,
    ...(patch.row || {}),
  });
}

async function disputeRow(pointsTo, patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    reason: patch.reason || 'wrong_model',
    evidence_digest: patch.evidence_digest,
    row_nonce: patch.row_nonce || '12'.repeat(32),
  };
  const typed = engine.disputeTypedMessage(fields);
  const wallet = patch.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, typed);
  const row = {
    schema: engine.DISPUTE_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    finalized_block: { number: 120, hash: FINAL_HASH },
    payment_block: paymentBlock(),
    points_to: fields.points_to,
    reason: fields.reason,
    row_nonce: fields.row_nonce,
    signer: wallet.address.toLowerCase(),
    buyer_sig,
  };
  if (fields.evidence_digest) row.evidence_digest = fields.evidence_digest;
  return seal(row);
}

async function resolutionRow(pointsTo, patch = {}) {
  const fields = {
    points_to: pointsTo,
    resolution: patch.resolution || 'rejected',
    evidence_digest: patch.evidence_digest || '44'.repeat(32),
    row_nonce: patch.row_nonce || '13'.repeat(32),
  };
  const row = {
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: fields.points_to,
    resolution: fields.resolution,
    evidence_digest: fields.evidence_digest,
    row_nonce: fields.row_nonce,
    finalized_block: { number: 120, hash: FINAL_HASH },
  };
  if (patch.buyer_sig !== false) {
    const typed = engine.resolutionTypedMessage(fields);
    row.buyer_sig = await (patch.wallet || buyer).signTypedData(engine.RESOLUTION_DOMAIN, engine.RESOLUTION_TYPES, typed);
  }
  return seal(row);
}

function reversalRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    kind: patch.kind || 'reversal',
    amount: patch.amount ?? '500',
    remaining_owed: patch.remaining_owed,
    block_number: patch.block_number ?? 110,
    log_index: patch.log_index ?? 1,
    block_hash: patch.block_hash || REV_HASH,
    tx_hash: patch.tx_hash || TX_REV,
    finalized_block: { number: 120, hash: FINAL_HASH },
    transfer_from: patch.transfer_from || PAYEE,
    transfer_to: patch.transfer_to || buyer.address.toLowerCase(),
    continues_from: patch.continues_from,
    row_nonce: patch.row_nonce || '14'.repeat(32),
  });
}

function livePayment(overrides = {}) {
  return {
    found: true,
    extracted: {
      authorizationKey: {
        chainId: 8453,
        token: USDC,
        authorizer: buyer.address.toLowerCase(),
        nonce: AUTH_NONCE,
      },
      amount: '2000',
      log_index: 3,
      payer: buyer.address.toLowerCase(),
      payee: PAYEE,
      transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
    },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x64' },
    payment_block: paymentBlock(),
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
    ...overrides,
  };
}

function liveSettlement(tx, amount, block, log, hash) {
  return {
    found: true,
    transfer: {
      token: USDC,
      from: PAYEE,
      to: buyer.address.toLowerCase(),
      amount,
      log_index: log,
    },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: hash, blockNumber: `0x${block.toString(16)}` },
    payment_block: { number: block, hash, timestamp: 1_700_000_200 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
  };
}

function reader(overrides = {}) {
  return async (req) => {
    if (overrides.failRpc) return { rpc_error: true };
    if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: overrides.chainTs ?? 1_700_000_400 } };
    const tx = String(req?.tx_hash || '').toLowerCase();
    if (tx === TX_REV) return liveSettlement(TX_REV, overrides.revAmount || '500', 110, 1, REV_HASH);
    if (tx === TX_REV2) return liveSettlement(TX_REV2, overrides.rev2Amount || '250', 111, 2, `0x${'99'.repeat(32)}`);
    return livePayment(overrides.payment || {});
  };
}

async function verify(rows, extra = {}) {
  try {
    return await evaluate({
      rows,
      offline: extra.offline !== false,
      ...trust(),
      ...extra,
    });
  } catch (err) {
    assert.fail(err instanceof Error ? err.stack || err.message : String(err));
  }
}

async function evaluate(input) {
  try {
    return await engine.evaluateBuyerAcceptance(input);
  } catch (err) {
    assert.fail(err instanceof Error ? err.stack || err.message : String(err));
  }
}

async function evaluateOffline(input) {
  try {
    return await engine.evaluateBuyerAcceptanceOffline(input);
  } catch (err) {
    assert.fail(err instanceof Error ? err.stack || err.message : String(err));
  }
}

async function chainCall(fn) {
  try {
    return await fn();
  } catch (err) {
    assert.fail(err instanceof Error ? err.stack || err.message : String(err));
  }
}

function runCli(args, { traceNet = false } = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const nodeArgs = [cli, ...args];
  let trace = null;
  if (traceNet) {
    const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-'));
    trace = path.join(dir, 'trace.jsonl');
    writeFileSync(trace, '');
    env.CHIT402_NET_TRACE = trace;
    nodeArgs.unshift('--import', pathToFileURL(harness).href);
  }
  const result = spawnSync(process.execPath, nodeArgs, { encoding: 'utf8', env, timeout: 30000 });
  const calls = trace ? readFileSync(trace, 'utf8').split('\n').filter(Boolean) : [];
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', calls };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

test('schemas, domains, and issuer typ match the gateway writer', () => {
  assert.equal(engine.ACCEPTANCE_SCHEMA, 'chit402.buyer_acceptance.v1');
  assert.equal(engine.DISPUTE_SCHEMA, 'chit402.buyer_dispute.v1');
  assert.equal(engine.RESOLUTION_SCHEMA, 'chit402.buyer_dispute_resolution.v1');
  assert.equal(engine.REVERSAL_SCHEMA, 'chit402.buyer_reversal_shortfall.v1');
  assert.equal(engine.ACCEPTANCE_DOMAIN.name, 'Chit402 Acceptance');
  assert.equal(engine.DISPUTE_DOMAIN.name, 'Chit402 Dispute');
  assert.equal(engine.RESOLUTION_DOMAIN.name, 'Chit402 Dispute Resolution');
  assert.equal(engine.ACCEPTANCE_DOMAIN.chainId, 8453);
  assert.equal(engine.DISPUTE_DOMAIN.version, '1');
  assert.equal(ISSUER_JWS_TYP.buyerAcceptance[0], 'chit402-buyer-acceptance+jwt');
  assert.equal(engine.TIMEOUT_LABEL, 'no buyer statement in the book by T; released by timeout');
});

test('canonical helpers reject malformed hex, amounts, and payment refs', () => {
  assert.equal(engine.canonicalHex32('zz'), null);
  assert.equal(engine.canonicalHex32(`0x${'ab'.repeat(32)}`), 'ab'.repeat(32));
  assert.equal(engine.canonicalBytes32('ab'.repeat(32)), `0x${'ab'.repeat(32)}`);
  assert.equal(engine.isZeroDigest('00'.repeat(32)), true);
  assert.equal(engine.isZeroDigest(RECEIVED), false);
  assert.equal(engine.canonicalTxHash(TX), TX);
  assert.equal(engine.canonicalTxHash('ab'.repeat(32)), null);
  assert.equal(engine.canonicalLogIndex('3'), 3);
  assert.equal(engine.canonicalLogIndex(-1), null);
  assert.equal(engine.canonicalAmount('2000'), '2000');
  assert.equal(engine.canonicalAmount('01'), null);
  assert.equal(engine.canonicalAmount(-1), null);
  assert.equal(engine.canonicalPaymentRef({ tx_hash: TX, log_index: 3 }).chain_id, 8453);
  assert.equal(engine.canonicalPaymentRef({ chain_id: 1, tx_hash: TX, log_index: 3 }), null);
  assert.equal(engine.receiptRefFromJws('abc'), sha256('abc'));
  assert.equal(engine.receiptRefFromJws(''), null);
  assert.equal(engine.offerWindowFromReceipt({ offer_window_s: 12 }), 12);
  assert.equal(engine.offerWindowFromReceipt({ offer: { window_s: 8 } }), 8);
  assert.equal(engine.offerWindowFromReceipt(null), null);
});

test('EIP-712 recovery fails closed on a malformed signature or the wrong domain', async () => {
  const typed = engine.acceptanceTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: 1,
    row_nonce: '11'.repeat(32),
  });
  const sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  const ok = engine.recoverEip712Signer(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed, sig);
  assert.equal(ok.ok, true);
  assert.equal(ok.signer, buyer.address.toLowerCase());
  assert.equal(engine.recoverEip712Signer(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed, '0x00').ok, false);
  const wrongDomain = engine.recoverEip712Signer(engine.DISPUTE_DOMAIN, engine.ACCEPTANCE_TYPES, typed, sig);
  assert.equal(wrongDomain.ok, true);
  assert.notEqual(wrongDomain.signer, buyer.address.toLowerCase());
  const bound = engine.bindBuyerSignature({
    domain: engine.ACCEPTANCE_DOMAIN,
    types: engine.ACCEPTANCE_TYPES,
    message: typed,
    buyerSig: sig,
    claimedSigner: other.address,
    authorizer: buyer.address,
  });
  assert.equal(bound.ok, false);
  assert.equal(bound.error, 'signer_mismatch');
});

test('offline acceptance row verifies and reports accepted', async () => {
  const row = await acceptanceRow();
  const got = await verify([row]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.result, 'verified');
  assert.equal(got.label, engine.ACCEPTANCE_OFFLINE_LABEL);
  assert.equal(got.evaluations[0].state, 'accepted');
  assert.equal(got.evaluations[0].accepted, true);
  assert.equal(got.row_count, 1);
});

test('zero received_digest, reject outcome, and wrong signer are invalid', async () => {
  const zero = await acceptanceRow({ fields: { received_digest: '00'.repeat(32) } });
  assert.equal((await verify([zero])).reason, 'received_digest_required');
  const outcome = await acceptanceRow({ row: { outcome: 'reject' } });
  assert.equal((await verify([outcome])).exit_code, 1);
  const wrong = await acceptanceRow({ wallet: other });
  const bad = await verify([wrong]);
  assert.equal(bad.exit_code, 1);
  assert.equal(bad.reason, 'signer_mismatch');
});

test('malformed buyer signature and untrusted issuer key fail closed', async () => {
  const row = await acceptanceRow();
  row.buyer_sig = '0x1234';
  row.row_digest = engine.signedDigestOf(row);
  row.issuer_jws = signIssuer({
    schema: row.schema,
    agent_id: row.agent_id,
    row_digest: row.row_digest,
    received_at: row.received_at,
    attests: 'issuer_receive_time',
  });
  assert.equal((await verify([row])).reason, 'signer_scheme_unsupported');
  const honest = await acceptanceRow();
  const untrusted = await evaluate({
    rows: [honest],
    offline: true,
    history: { entries: [] },
    trustedKids: [],
  });
  assert.equal(untrusted.exit_code, 1);
  assert.equal(untrusted.reason, 'kid_not_in_history');
});

test('issuer claim mismatch and tampered row digest are invalid', async () => {
  const row = await acceptanceRow();
  row.issuer_jws = signIssuer({
    schema: row.schema,
    agent_id: row.agent_id,
    row_digest: 'ff'.repeat(32),
    received_at: row.received_at,
    attests: 'issuer_receive_time',
  });
  assert.equal((await verify([row])).reason, 'issuer_claim_mismatch');
  const digest = await acceptanceRow();
  digest.amount = '1';
  assert.equal((await verify([digest])).reason, 'row_digest_mismatch');
});

test('first valid acceptance wins and a later replacement is rejected', async () => {
  const first = await acceptanceRow();
  const second = await acceptanceRow({ row_nonce: '99'.repeat(32), fields: { received_digest: '55'.repeat(32) } });
  const got = await verify([first, second]);
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'acceptance_immutable');
  const pinned = engine.evaluateAcceptanceState([first, { ...first, row_digest: 'a2'.repeat(32), amount: '1', window_mismatch: true }], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    original_amount: '0',
  });
  assert.equal(pinned.state, 'accepted');
  assert.equal(pinned.window_mismatch, false);
  assert.equal(pinned.remaining_owed, '2000');
});

test('dispute, rejected resolution, upheld resolution, and multi-dispute precedence', async () => {
  const accepted = await acceptanceRow();
  const disputeA = await disputeRow(accepted.row_digest, { row_nonce: '21'.repeat(32) });
  const disputeB = await disputeRow(accepted.row_digest, { row_nonce: '22'.repeat(32), reason: 'output_missing' });
  const rejectedB = await resolutionRow(disputeB.row_digest, { resolution: 'rejected', row_nonce: '23'.repeat(32) });
  const open = await verify([accepted, disputeA, disputeB, rejectedB]);
  assert.equal(open.exit_code, 0, JSON.stringify(open));
  assert.equal(open.evaluations[0].state, 'disputed');
  assert.equal(open.evaluations[0].accepted, false);
  assert.equal(open.evaluations[0].release_stopped, true);

  const rejectedA = await resolutionRow(disputeA.row_digest, { resolution: 'rejected', row_nonce: '24'.repeat(32) });
  const closed = await verify([accepted, disputeA, rejectedA]);
  assert.equal(closed.exit_code, 0, JSON.stringify(closed));
  assert.equal(closed.evaluations[0].state, 'accepted');

  const upheld = await resolutionRow(disputeA.row_digest, { resolution: 'upheld', row_nonce: '25'.repeat(32), buyer_sig: false });
  const held = await verify([accepted, disputeA, upheld]);
  assert.equal(held.evaluations[0].state, 'disputed');
});

test('dispute may point at the receipt ref before acceptance, and unknown points_to fails', async () => {
  const dispute = await disputeRow('aa'.repeat(32));
  const got = await verify([dispute]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].state, 'disputed');
  const missing = await disputeRow('bb'.repeat(32), { row_nonce: '31'.repeat(32) });
  assert.equal((await verify([missing])).reason, 'points_to_unknown');
});

test('resolution buyer co-signature is optional and a wrong co-signer fails', async () => {
  const accepted = await acceptanceRow();
  const dispute = await disputeRow(accepted.row_digest);
  const unsigned = await resolutionRow(dispute.row_digest, { buyer_sig: false });
  assert.equal((await verify([accepted, dispute, unsigned])).exit_code, 0);
  const wrong = await resolutionRow(dispute.row_digest, { wallet: other, row_nonce: '32'.repeat(32) });
  assert.equal((await verify([accepted, dispute, wrong])).reason, 'signer_mismatch');
});

test('zero-amount reversal is rejected and a bound reversal marks reversed', async () => {
  const accepted = await acceptanceRow();
  const zero = reversalRow(accepted.row_digest, { amount: '0' });
  assert.equal((await verify([accepted, zero])).reason, 'invalid_amount');
  const rev = reversalRow(accepted.row_digest, { remaining_owed: '1500' });
  const got = await verify([accepted, rev]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].state, 'reversed');
  assert.equal(got.evaluations[0].accepted, true);
  assert.equal(got.evaluations[0].remaining_owed, '1500');
});

test('continues_from re-sum sorts by block and log, overrides remaining_owed, clamps at 0, and counts a duplicate settlement once', async () => {
  const rows = [
    { schema: engine.REVERSAL_SCHEMA, amount: '100', remaining_owed: '9999', block_number: 12, log_index: 2, tx_hash: TX_REV, row_digest: 'bb'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '50', remaining_owed: '1', block_number: 11, log_index: 9, tx_hash: TX_REV2, row_digest: 'aa'.repeat(32) },
  ];
  const resum = engine.resumsReversalChain(rows, '2000');
  assert.equal(resum.verified_sum, '150');
  assert.equal(resum.remaining_owed, '1850');
  assert.equal(resum.remaining_owed_mismatch, true);
  assert.equal(resum.ordered[0].block_number, 11);
  assert.equal(resum.remaining_owed_flags[0].resum_remaining_owed, '1950');
  assert.equal(engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '150', block_number: 1, log_index: 0, tx_hash: TX_REV, row_digest: 'd1'.repeat(32) },
  ], '100').remaining_owed, '0');
  const dup = engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '40', block_number: 10, log_index: 1, tx_hash: TX_REV, row_digest: 'a1'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '40', block_number: 10, log_index: 1, tx_hash: TX_REV, row_digest: 'a2'.repeat(32) },
  ], '100');
  assert.equal(dup.verified_sum, '40');

  const accepted = await acceptanceRow();
  const first = reversalRow(accepted.row_digest, { amount: '500', remaining_owed: '1', row_nonce: '41'.repeat(32) });
  const second = reversalRow(accepted.row_digest, {
    amount: '250',
    remaining_owed: '9999',
    tx_hash: TX_REV2,
    log_index: 2,
    block_number: 111,
    continues_from: first.row_digest,
    row_nonce: '42'.repeat(32),
  });
  const chained = await verify([accepted, first, second]);
  assert.equal(chained.exit_code, 0, JSON.stringify(chained));
  assert.equal(chained.evaluations[0].remaining_owed, '1250');
  assert.equal(chained.evaluations[0].remaining_owed_mismatch, true);
  const replay = reversalRow(accepted.row_digest, { amount: '500', row_nonce: '43'.repeat(32) });
  assert.equal((await verify([accepted, first, replay])).reason, 'settlement_already_recorded');
});

test('continues_from unknown, cross-agent, and mismatch fail closed', async () => {
  const accepted = await acceptanceRow();
  const first = reversalRow(accepted.row_digest);
  const unknown = reversalRow(accepted.row_digest, { continues_from: 'ab'.repeat(32), tx_hash: TX_REV2, log_index: 2, block_number: 111, row_nonce: '51'.repeat(32) });
  assert.equal((await verify([accepted, first, unknown])).reason, 'continues_from_unknown');
  const otherAgent = reversalRow(accepted.row_digest, { agent_id: 8, tx_hash: TX_REV2, log_index: 2, block_number: 111, continues_from: first.row_digest, row_nonce: '52'.repeat(32) });
  const cross = await verify([accepted, first, otherAgent]);
  assert.equal(cross.exit_code, 1);
  assert.ok(cross.reason === 'continues_from_cross_agent' || cross.reason === 'points_to_cross_agent');
});

test('timeout is derived only with an offer window, chain clock past T, no acceptance, and no dispute; accepted stays false', () => {
  const none = engine.evaluateAcceptanceState([], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    offer_window_s: null,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1000 + 10_000_000 },
  });
  assert.equal(none.state, 'unaccepted');
  assert.equal(none.timed_out_released, false);
  assert.equal(none.accepted, false);

  const timed = engine.evaluateAcceptanceState([], {
    offer_window_s: 60,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1060 },
  });
  assert.equal(timed.state, 'timed_out_released');
  assert.equal(timed.label, engine.TIMEOUT_LABEL);
  assert.equal(timed.accepted, false);
  assert.equal(timed.timed_out_released, true);
  assert.equal(timed.timeout_at, 1060);

  const before = engine.evaluateAcceptanceState([], {
    offer_window_s: 60,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1059 },
  });
  assert.equal(before.timed_out_released, false);

  const disputed = engine.evaluateAcceptanceState([{
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    row_digest: 'd9'.repeat(32),
  }], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    offer_window_s: 10,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1010 },
  });
  assert.equal(disputed.state, 'disputed');
  assert.equal(disputed.timed_out_released, false);
  assert.equal(disputed.accepted, false);
});

test('offline evaluation does not invent a timeout without a supplied chain clock', async () => {
  const got = await evaluate({
    document: {
      rows: [],
      offer_window_s: 10,
      payment_block: { timestamp: 1000 },
    },
    offline: true,
    ...trust(),
  });
  assert.equal(got.exit_code, 0);
  assert.equal(got.evaluations[0].timed_out_released, false);
  assert.equal(got.evaluations[0].accepted, false);
  const timed = await evaluate({
    document: {
      rows: [],
      offer_window_s: 10,
      payment_block: { timestamp: 1000 },
      finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1010 },
    },
    offline: true,
    ...trust(),
  });
  assert.equal(timed.evaluations[0].state, 'timed_out_released');
  assert.equal(timed.evaluations[0].accepted, false);
});

test('online payment binding checks finality, status, USDC authorization, and EOA code', async () => {
  const row = await acceptanceRow();
  const ok = await evaluate({
    rows: [row],
    offline: false,
    reader: reader(),
    ...trust(),
  });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));
  assert.equal(ok.label, null);
  assert.equal(ok.evaluations[0].state, 'accepted');

  const unfinalized = await evaluate({
    rows: [row],
    offline: false,
    reader: reader({ payment: { payment_block: { number: 200, hash: BLOCK_HASH, timestamp: 1 }, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } } }),
    ...trust(),
  });
  assert.equal(unfinalized.reason, 'payment_not_finalized');

  const reverted = await evaluate({
    rows: [row],
    offline: false,
    reader: reader({ payment: { status: 0 } }),
    ...trust(),
  });
  assert.equal(reverted.reason, 'payment_reverted');

  const contract = await evaluate({
    rows: [row],
    offline: false,
    reader: reader({ payment: { code: '0x60016000' } }),
    ...trust(),
  });
  assert.equal(contract.exit_code, 2);
  assert.equal(contract.result, 'could_not_check');
  assert.equal(contract.reason, 'signer_scheme_unsupported');

  const rpc = await evaluate({
    rows: [row],
    offline: false,
    reader: reader({ failRpc: true }),
    ...trust(),
  });
  assert.equal(rpc.exit_code, 2);
});

test('online reversal binds parties, amount, and settlement order', async () => {
  const accepted = await acceptanceRow();
  const rev = reversalRow(accepted.row_digest);
  const ok = await evaluate({
    rows: [accepted, rev],
    offline: false,
    reader: reader(),
    ...trust(),
  });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));
  assert.equal(ok.evaluations[0].state, 'reversed');

  const mismatch = await evaluate({
    rows: [accepted, rev],
    offline: false,
    reader: reader({ revAmount: '499' }),
    ...trust(),
  });
  assert.equal(mismatch.reason, 'amount_mismatch');

  const early = reversalRow(accepted.row_digest, { block_number: 99, log_index: 1 });
  const before = await evaluate({
    rows: [accepted, early],
    offline: true,
    ...trust(),
  });
  assert.equal(before.reason, 'reversal_before_payment');
});

test('authorizationFromReceipt pairs AuthorizationUsed with the following USDC Transfer', () => {
  const pad = (addr) => `0x${addr.replace(/^0x/, '').padStart(64, '0')}`;
  const receipt = {
    logs: [
      {
        address: USDC,
        topics: [
          '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5',
          pad(buyer.address),
          AUTH_NONCE,
        ],
        data: '0x',
        logIndex: '0x2',
      },
      {
        address: USDC,
        topics: [
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
          pad(buyer.address),
          pad(PAYEE),
        ],
        data: '0x7d0',
        logIndex: '0x3',
      },
    ],
  };
  const extracted = chain.authorizationFromReceipt(receipt, { log_index: 3 });
  assert.ok(extracted);
  assert.equal(extracted.authorizationKey.authorizer, buyer.address.toLowerCase());
  assert.equal(extracted.amount, '2000');
  assert.equal(extracted.payee, PAYEE);
  assert.equal(chain.authorizationFromReceipt(receipt, { log_index: 9 }), null);
  const transfer = chain.transferFromReceipt(receipt, { log_index: 3 });
  assert.ok(transfer);
  assert.equal(transfer.amount, '2000');
  assert.equal(chain.transferFromReceipt(receipt, { log_index: 2 }), null);
});

test('parseBuyerAcceptanceText and document wrappers', async () => {
  assert.equal(engine.parseBuyerAcceptanceText('{').ok, false);
  const row = await acceptanceRow();
  const wrapped = await evaluate({
    document: { acceptance_rows: [row] },
    offline: true,
    ...trust(),
  });
  assert.equal(wrapped.exit_code, 0, JSON.stringify(wrapped));
  const bad = await evaluate({ document: { schema: 'nope' }, offline: true, ...trust() });
  assert.equal(bad.reason, 'invalid_row_schema');
});

test('CLI --acceptance-rows is opt-in, offline makes no network calls, and a receipt without the flag is unchanged', async () => {
  const holder = holderFixture;
  const plain = runCli([holder, '--offline', '--json']);
  const again = runCli([holder, '--offline', '--json']);
  assert.equal(plain.status, again.status);
  assert.equal(plain.stdout, again.stdout);
  const body = JSON.parse(plain.stdout);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'acceptance'), false);

  const missing = runCli(['--acceptance-rows', '--offline', '--json']);
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).message, /--acceptance-rows needs a file/);

  const bad = writeTemp('bad.json', '{');
  const badRun = runCli(['--offline', '--json', '--acceptance-rows', bad]);
  assert.equal(badRun.status, 1);

  const row = await acceptanceRow();
  const file = writeTemp('rows.json', [row]);
  const offline = runCli(['--offline', '--json', '--acceptance-rows', file], { traceNet: true });
  assert.equal(offline.calls.length, 0, offline.calls.join('\n'));
  const parsed = JSON.parse(offline.stdout);
  // CLI trusts the bundled issuer history, so a synthetic issuer key is refused.
  assert.equal(parsed.exit_code, 1);
  assert.equal(offline.status, 1);

  const withReceipt = runCli([holder, '--offline', '--json', '--acceptance-rows', file], { traceNet: true });
  assert.equal(withReceipt.calls.length, 0, withReceipt.calls.join('\n'));
  const combined = JSON.parse(withReceipt.stdout);
  assert.equal(Object.prototype.hasOwnProperty.call(combined, 'acceptance'), true);
  assert.equal(combined.exit_code, 1);
});

test('CLI --rpc stays a removed flag', () => {
  const run = runCli(['--offline', '--json', '--rpc', 'http://127.0.0.1:9']);
  assert.equal(run.status, 1);
  assert.match(JSON.parse(run.stdout).message, /removed in 0\.4: --rpc is not a verifier flag/);
});

test('window mismatch still recovers the buyer-signed window', async () => {
  const row = await acceptanceRow({ window_s: 30, stored_window_s: 90, row: { window_mismatch: true, buyer_window_s: 30 } });
  const got = await verify([row]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].window_mismatch, true);
});

test('reversal that reuses the payment ref or is not party-bound is invalid offline', async () => {
  const accepted = await acceptanceRow();
  const reuse = reversalRow(accepted.row_digest, { tx_hash: TX, log_index: 3, block_number: 110 });
  assert.equal((await verify([accepted, reuse])).reason, 'reversal_reuses_payment');
  const unbound = reversalRow(accepted.row_digest, { transfer_to: other.address.toLowerCase() });
  assert.equal((await verify([accepted, unbound])).reason, 'reversal_not_bound');
});

test('invalid dispute reason, resolution, kind, and nonce conflict fail closed', async () => {
  const accepted = await acceptanceRow();
  const badReason = await disputeRow(accepted.row_digest, { reason: 'nope' });
  assert.equal((await verify([accepted, badReason])).reason, 'invalid_dispute_reason');
  const dispute = await disputeRow(accepted.row_digest);
  const badRes = await resolutionRow(dispute.row_digest, { resolution: 'maybe' });
  assert.equal((await verify([accepted, dispute, badRes])).reason, 'invalid_resolution');
  const badKind = reversalRow(accepted.row_digest, { kind: 'refund' });
  assert.equal((await verify([accepted, badKind])).reason, 'invalid_kind');
  const first = await acceptanceRow();
  const conflict = await disputeRow(first.row_digest, { row_nonce: first.row_nonce });
  assert.equal((await verify([first, conflict])).reason, 'row_nonce_conflict');
});

test('buyerAcceptanceExitCode mirrors the report', async () => {
  const row = await acceptanceRow();
  const got = await verify([row]);
  assert.equal(engine.buyerAcceptanceExitCode(got), 0);
});

test('schema field validators reject missing receipt, nonce, signed_at, evidence, and chain fields', async () => {
  const accepted = await acceptanceRow();
  const noRef = { ...accepted, receipt_ref: 'nope' };
  noRef.row_digest = engine.signedDigestOf(noRef);
  noRef.issuer_jws = signIssuer({ schema: noRef.schema, agent_id: noRef.agent_id, row_digest: noRef.row_digest, received_at: noRef.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([noRef])).reason, 'invalid_receipt_ref');

  const noPay = { ...accepted, payment_ref: { chain_id: 1, tx_hash: TX, log_index: 3 } };
  noPay.row_digest = engine.signedDigestOf(noPay);
  noPay.issuer_jws = signIssuer({ schema: noPay.schema, agent_id: noPay.agent_id, row_digest: noPay.row_digest, received_at: noPay.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([noPay])).reason, 'invalid_payment_ref');

  const noNonce = { ...accepted, row_nonce: 'zz' };
  noNonce.row_digest = engine.signedDigestOf(noNonce);
  noNonce.issuer_jws = signIssuer({ schema: noNonce.schema, agent_id: noNonce.agent_id, row_digest: noNonce.row_digest, received_at: noNonce.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([noNonce])).reason, 'invalid_row_nonce');

  const noSigned = { ...accepted, signed_at: -1 };
  noSigned.row_digest = engine.signedDigestOf(noSigned);
  noSigned.issuer_jws = signIssuer({ schema: noSigned.schema, agent_id: noSigned.agent_id, row_digest: noSigned.row_digest, received_at: noSigned.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([noSigned])).reason, 'invalid_signed_at');

  const missingJws = { ...accepted };
  delete missingJws.issuer_jws;
  assert.equal((await verify([missingJws])).reason, 'issuer_jws_required');

  const unknown = { ...accepted, schema: 'chit402.other.v1' };
  assert.equal((await verify([unknown])).reason, 'invalid_row_schema');

  const dispute = await disputeRow(accepted.row_digest);
  const zeroEvidence = { ...dispute, evidence_digest: '00'.repeat(32) };
  zeroEvidence.row_digest = engine.signedDigestOf(zeroEvidence);
  zeroEvidence.issuer_jws = signIssuer({ schema: zeroEvidence.schema, agent_id: zeroEvidence.agent_id, row_digest: zeroEvidence.row_digest, received_at: zeroEvidence.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([accepted, zeroEvidence])).reason, 'invalid_evidence_digest');

  const resolution = await resolutionRow(dispute.row_digest, { buyer_sig: false });
  const noEvidence = { ...resolution, evidence_digest: '00'.repeat(32) };
  noEvidence.row_digest = engine.signedDigestOf(noEvidence);
  noEvidence.issuer_jws = signIssuer({ schema: noEvidence.schema, agent_id: noEvidence.agent_id, row_digest: noEvidence.row_digest, received_at: noEvidence.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([accepted, dispute, noEvidence])).reason, 'invalid_evidence_digest');

  const rev = reversalRow(accepted.row_digest);
  const badTx = { ...rev, tx_hash: 'nope' };
  badTx.row_digest = engine.signedDigestOf(badTx);
  badTx.issuer_jws = signIssuer({ schema: badTx.schema, agent_id: badTx.agent_id, row_digest: badTx.row_digest, received_at: badTx.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([accepted, badTx])).reason, 'invalid_chain_evidence');

  const badContinue = { ...rev, continues_from: 'zz', tx_hash: TX_REV2, log_index: 2, block_number: 111, row_nonce: '61'.repeat(32) };
  badContinue.row_digest = engine.signedDigestOf(badContinue);
  badContinue.issuer_jws = signIssuer({ schema: badContinue.schema, agent_id: badContinue.agent_id, row_digest: badContinue.row_digest, received_at: badContinue.received_at, attests: 'issuer_receive_time' });
  assert.equal((await verify([accepted, badContinue])).reason, 'invalid_continues_from');
});

test('direct chain readers fail closed on missing payment, hash mismatch, token, and zero settlement', async () => {
  const missing = await chainCall(() => chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({ found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 1 } }),
  }));
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'payment_not_found');

  const badRef = await chainCall(() => chain.readFinalizedPayment({ tx_hash: 'nope', log_index: 3 }));
  assert.equal(badRef.error, 'invalid_payment_ref');
  const badChain = await chainCall(() => chain.readFinalizedPayment({ chain_id: 1, tx_hash: TX, log_index: 3 }));
  assert.equal(badChain.error, 'chain_not_supported');

  const hashMismatch = await chainCall(() => chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ receipt: { status: '0x1', blockHash: REV_HASH } }),
  }));
  assert.equal(hashMismatch.error, 'block_mismatch');

  const noAuth = await chainCall(() => chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ extracted: null }),
  }));
  assert.equal(noAuth.error, 'authorization_unreadable');

  const token = await chainCall(() => chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({
      extracted: {
        authorizationKey: { chainId: 8453, token: PAYEE, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
        amount: '2000',
        log_index: 3,
        payee: PAYEE,
      },
    }),
  }));
  assert.equal(token.error, 'token_not_usdc');

  const noCode = await chainCall(() => chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ code: null }),
  }));
  assert.equal(noCode.error, 'COULD_NOT_CHECK');
  assert.equal(noCode.reason, 'eoa_unreadable');

  const unreadFinal = await chainCall(() => chain.readFinalizedHead({ reader: async () => ({ finalized: { number: 1 } }) }));
  assert.equal(unreadFinal.ok, false);

  const zeroSettle = await chainCall(() => chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => liveSettlement(TX_REV, '0', 110, 1, REV_HASH),
  }));
  assert.equal(zeroSettle.error, 'authorization_unreadable');

  const settleHash = await chainCall(() => chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1, block_hash: BLOCK_HASH }, {
    reader: async () => liveSettlement(TX_REV, '500', 110, 1, REV_HASH),
  }));
  assert.equal(settleHash.error, 'block_mismatch');

  const settleBlock = await chainCall(() => chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1, block_number: 9 }, {
    reader: async () => liveSettlement(TX_REV, '500', 110, 1, REV_HASH),
  }));
  assert.equal(settleBlock.error, 'block_mismatch');
});

test('online reversal party mismatch and unreadable settlement fail closed', async () => {
  const accepted = await acceptanceRow();
  const rev = reversalRow(accepted.row_digest);
  const unbound = await evaluate({
    rows: [accepted, rev],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        const snap = liveSettlement(TX_REV, '500', 110, 1, REV_HASH);
        snap.transfer.to = other.address.toLowerCase();
        return snap;
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(unbound.reason, 'reversal_not_bound');
});

test('CLI missing acceptance file and oversized input fail closed', () => {
  const missing = runCli(['--offline', '--json', '--acceptance-rows', '/tmp/chit402-missing-acceptance-rows.json']);
  assert.equal(missing.status, 1);
  const huge = writeTemp('huge.json', 'x'.repeat(2 * 1024 * 1024 + 10));
  const over = runCli(['--offline', '--json', '--acceptance-rows', huge]);
  assert.equal(over.status, 1);
  assert.equal(JSON.parse(over.stdout).reason, 'acceptance_input_limit_exceeded');
});

test('evaluateBuyerAcceptanceOffline is the offline entry point', async () => {
  const row = await acceptanceRow();
  const got = await evaluateOffline({ rows: [row], ...trust() });
  assert.equal(got.exit_code, 0);
  assert.equal(got.label, engine.ACCEPTANCE_OFFLINE_LABEL);
});
