/**
 * Exact ok/exit/overall assertions for remaining Round 2 mutants.
 */
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { test } from 'node:test';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { verifyReceipt } = await import('../dist/index.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const { verifySolanaTransferIxOnline, locateTransferInstruction, parseTransferIx } = await import('../dist/solana-transfer-ix.js');
const {
  evaluateVoucherEvidenceOffline,
  normalizeVoucherClaim,
  parseVoucherEvidenceText,
} = await import('../dist/voucher-evidence.js');

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function signedHistory(key) {
  const body = {
    kid: key.kid, jwk: key.publicJwk, alg: 'ES256', not_before: '2020-01-01T00:00:00Z',
    not_after: null, status: 'active', revoked_at: null, reason: null, prev_hash: null,
  };
  const entry = { ...body, entry_hash: issuerHistoryEntryHash(body) };
  const claims = {
    schema: 'chit402.issuer_history.v1', payload_version: 1, entry_count: 1,
    head_hash: entry.entry_hash, version: 1, seq: 1,
  };
  return {
    schema: 'chit402.issuer_history.v1', payload_version: 1, version: 1, seq: 1,
    entries: [entry], head_hash: entry.entry_hash,
    issuer_signature: {
      alg: 'ES256', typ: 'chit402-issuer-history+jwt', payload_version: 1,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-issuer-history+jwt', kid: key.kid }, jcsCanonicalize(claims), key),
      kid: key.kid, issuer_jwk: key.publicJwk,
    },
  };
}

function holder({ key, taskId, rowHash, loc, claimsPatch = {}, receiptPatch = {} }) {
  const payment = { rail: 'usdc', ref: `solana:${SIG}`, asset: MINT, gross_amount: '2000', payee: OWNER };
  if (loc) payment.transfer_ix = loc;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment, caller_binding: { payer_wallet: PAYER }, ...claimsPatch };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId, row_hash: rowHash, payment, caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256', kid: key.kid, issuer_jwk: key.publicJwk,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256', kid: key.kid, issuer_jwk: key.publicJwk,
        jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
    ...receiptPatch,
  };
}

function txWith(extra = {}) {
  return {
    meta: {
      err: extra.err ?? null,
      preTokenBalances: extra.pre || [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: extra.post || [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
      innerInstructions: extra.inner,
    },
    transaction: {
      signatures: extra.signatures || [SIG],
      message: {
        accountKeys: extra.keys || [PAYER, SOURCE, DEST, TOKEN],
        instructions: extra.instructions || [{
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
        }],
      },
    },
  };
}

test('each isolated receipt failure sets overall failed', async () => {
  const key = syntheticIssuerKey('r2-gate2');
  const history = signedHistory(key);
  const opts = { trustedKids: [key.kid], issuerHistory: history, checkPayer: false };
  const base = (n) => holder({ key, taskId: `xfuel-00000000-0000-4000-8000-0000000001${n}`, rowHash: `${n}`.repeat(32) });

  const clean = await verifyReceipt(base('a1'), opts);
  assert.equal(clean.overall, 'partial');
  assert.deepEqual(clean.errors, []);

  const badSigReceipt = base('a2');
  const parts = badSigReceipt.issuer_signature.jws.split('.');
  const sigBytes = Buffer.from(parts[2], 'base64url');
  sigBytes[0] ^= 0xff;
  badSigReceipt.issuer_signature.jws = `${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`;
  const badSig = await verifyReceipt(badSigReceipt, opts);
  assert.equal(badSig.overall, 'failed');
  assert.equal(badSig.issuer_signature.valid, false);
  assert.equal(badSig.issuer_history.ok, true);
  assert.deepEqual(badSig.errors, ['Issuer signature invalid: signature_invalid']);

  const mismatchReceipt = base('a3');
  mismatchReceipt.payment = { ...mismatchReceipt.payment, gross_amount: '1999' };
  const mismatch = await verifyReceipt(mismatchReceipt, opts);
  assert.equal(mismatch.overall, 'failed');
  assert.equal(mismatch.claim_mismatches.length > 0, true);
  assert.equal(mismatch.issuer_history.ok, true);
  assert.equal((mismatch.errors || []).every((err) => String(err).includes('mismatch') || String(err).includes('payment')), true);

  const refused = await verifyReceipt(holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000001a4', rowHash: 'a4'.repeat(32), claimsPatch: { claim_id: null },
  }), opts);
  assert.equal(refused.overall, 'failed');
  assert.deepEqual(refused.errors, ['payment.ref is set and claim_id is null']);

  const located = await verifyReceipt(holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000001a5', rowHash: 'a5'.repeat(32),     loc: locator({ mint: DEST }),
  }), opts);
  assert.equal(located.overall, 'failed');
  assert.deepEqual(located.errors, ['transfer_ix_mint_mismatch']);

  const historyBad = signedHistory(key);
  historyBad.issuer_signature.jws = `${historyBad.issuer_signature.jws.slice(0, -2)}aa`;
  const historyFail = await verifyReceipt(base('a6'), { ...opts, issuerHistory: historyBad });
  assert.equal(historyFail.overall, 'failed');
  assert.equal(historyFail.issuer_history.ok, false);

  const preimageReceipt = base('a7');
  preimageReceipt.preimages = { output: 'not-the-hash' };
  const preimageFail = await verifyReceipt(preimageReceipt, { ...opts, requirePreimages: true });
  assert.equal(preimageFail.overall, 'failed');
  assert.equal(preimageFail.preimages.ok, false);

  const canonicalReceipt = base('a8');
  canonicalReceipt.issuer_signature.canonical_preimage = '00';
  const canonicalFail = await verifyReceipt(canonicalReceipt, opts);
  assert.equal(canonicalFail.overall, 'failed');

  const headReceipt = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000001a9',
    rowHash: 'a9'.repeat(32),
    claimsPatch: { payload_version: 9 },
  });
  const headFail = await verifyReceipt(headReceipt, opts);
  assert.equal(headFail.overall, 'failed');
  assert.equal((headFail.errors || []).some((err) => String(err).includes('tree_head_hash')), true);
});

test('voucher failures keep ok false and exact reasons', () => {
  const failures = [
    [{ network: 'eip155:8453' }, 'voucher_incomplete'],
    [{ network: '', channel_id: EVM_CHANNEL, signed_max_claimable: '1' }, 'voucher_network_invalid'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', commitmentId: 'nope' }, 'voucher_commitment_malformed'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', reference: [] }, 'voucher_reference_malformed'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', charged_cumulative_amount: 'x' }, 'voucher_charged_malformed'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, charged_cumulative_amount: '1' }, 'voucher_charged_without_signed_max'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', charged_cumulative_amount: '2' }, 'voucher_charged_exceeds_signed_max'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', transaction: '0x1' }, 'voucher_transaction_forbidden'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', transaction: false }, 'voucher_transaction_forbidden'],
  ];
  for (const [claim, reason] of failures) {
    const result = normalizeVoucherClaim(claim);
    assert.equal(result.ok, false, reason);
    assert.equal(result.reason, reason);
  }
  const ok = normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.key.kind, 'voucher');
  assert.equal(ok.charged_cumulative_amount, null);

  assert.equal(parseVoucherEvidenceText('').ok, false);
  assert.equal(parseVoucherEvidenceText('01').ok, false);
  assert.equal(parseVoucherEvidenceText('01').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('{"schema":"chit402.voucher_evidence.v1","rows":[]}').ok, true);

  const offline = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [{
      kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5',
      payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
    }],
  });
  assert.equal(offline.exit_code, 0);
  assert.equal(offline.result, 'verified');
  assert.equal(offline.channels[0].pending, '5');

  const decreased = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET },
      { kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '4', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET },
    ],
  });
  assert.equal(decreased.exit_code, 1);
  assert.equal(decreased.reason, 'voucher_cumulative_decreased');
  assert.equal(decreased.result, 'invalid');
});

test('solana online failures keep checked valid exit and reason', async () => {
  assert.equal(parseTransferIx(locator({ inner: null })).ok, true);
  const missingInner = locateTransferInstruction(txWith({ inner: null }), locator({ inner: 0 }));
  assert.equal(missingInner.ok, false);
  assert.equal(missingInner.exit, 2);
  assert.equal(missingInner.reason, 'transfer_ix_inner_instructions_missing');

  const cases = [
    [{ fetchTransaction: async () => null }, 'transaction_not_found', false, false, 2],
    [{ fetchTransaction: async () => ({ meta: null, transaction: { signatures: [SIG] } }) }, 'payer_unchecked', false, false, 2],
    [{ fetchTransaction: async () => txWith({ err: { InstructionError: [0, 1] } }) }, 'transaction_failed', true, false, 1],
    [{ fetchTransaction: async () => txWith({ signatures: [OWNER] }) }, 'transfer_ix_signature_mismatch', true, false, 1],
    [{ fetchTransaction: async () => { throw new Error('rpc'); } }, 'payer_unchecked', false, false, 2],
  ];
  for (const [extra, reason, checked, valid, exit] of cases) {
    const result = await verifySolanaTransferIxOnline({
      paymentRef: `solana:${SIG}`,
      locator: locator(),
      settledAmount: '2000',
      ...extra,
    });
    assert.equal(result.reason, reason);
    assert.equal(result.checked, checked);
    assert.equal(result.valid, valid);
    assert.equal(result.exit, exit);
  }

  const ok = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payerWallet: PAYER,
    payee: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(ok.checked, true);
  assert.equal(ok.valid, true);
  assert.equal(ok.exit, 0);
  assert.equal(ok.reason, null);

  const payeeUnknown = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payee: OWNER,
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
      post: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } }],
    }),
  });
  assert.equal(payeeUnknown.reason, 'payer_unchecked');
  assert.equal(payeeUnknown.checked, false);
  assert.equal(payeeUnknown.exit, 2);

  const creditMissing = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith({ post: [] }),
  });
  assert.equal(creditMissing.reason, 'payer_unchecked');
  assert.equal(creditMissing.checked, false);
  assert.equal(creditMissing.valid, false);
  assert.equal(creditMissing.exit, 2);
});
