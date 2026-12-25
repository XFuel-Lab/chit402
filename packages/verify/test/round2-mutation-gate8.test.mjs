/**
 * Voucher and lineage cases that isolate one remaining operand.
 */
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { test } from 'node:test';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage } = await import('../dist/lineage-rows.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const {
  evaluateVoucherEvidence,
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
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const RECIPIENT_TOKEN = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_CHANNEL_B = `0x${'cd'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);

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

function holder({ key, taskId, rowHash, loc }) {
  const payment = { rail: 'usdc', ref: `solana:${SIG}`, asset: MINT, gross_amount: '2000', payee: OWNER };
  if (loc) payment.transfer_ix = loc;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment, caller_binding: { payer_wallet: PAYER } };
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
  };
}

function claim(patch = {}) {
  return {
    kind: 'voucher_claim',
    network: 'eip155:8453',
    channel_id: EVM_CHANNEL,
    signed_max_claimable: '5000',
    payer: EVM_PAYER,
    recipient: EVM_RECIPIENT,
    asset: EVM_ASSET,
    ...patch,
  };
}

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  const digits = [0];
  for (let i = zeros; i < value.length; i += 1) {
    let carry = alphabet.indexOf(value[i]);
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] * 58;
      digits[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(digits.reverse())]);
}

function encodeBase58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return `${'1'.repeat(zeros)}${digits.reverse().map((digit) => alphabet[digit]).join('')}`;
}

test('voucher online grouping rejects one mismatched sweep field', async () => {
  assert.equal(normalizeVoucherClaim(claim({ network: 'eip155:8453' })).ok, true);
  assert.equal(normalizeVoucherClaim({ ...claim(), network: '' }).reason, 'voucher_network_invalid');
  assert.equal(parseVoucherEvidenceText('01').reason, 'voucher_unreadable');
  assert.equal(evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim(), claim({ channel_id: EVM_CHANNEL, signed_max_claimable: '5000', payer: EVM_PAYER })],
  }).exit_code, 0);

  const padded = await evaluateVoucherEvidence({
    document: {
      schema: 'chit402.voucher_evidence.v1',
      rows: [claim({ signed_max_claimable: '2000' }), {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: ` 0x${'22'.repeat(32)}`, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
      }],
    },
    offline: false,
  });
  assert.equal(padded.exit_code, 1);
  assert.equal(padded.reason, 'voucher_sweep_tx_invalid');

  const shared = await evaluateVoucherEvidence({
    document: {
      schema: 'chit402.voucher_evidence.v1',
      rows: [
        claim({ signed_max_claimable: '2000' }),
        claim({ channel_id: EVM_CHANNEL_B, signed_max_claimable: '2000' }),
        {
          kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
          settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
          payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
        },
        {
          kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL_B,
          settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
          payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_PAYER, asset: EVM_ASSET,
        },
      ],
    },
    offline: false,
  });
  assert.equal(shared.exit_code, 1);
  assert.equal(shared.reason, 'voucher_channel_party_conflict');
});

test('SVM distribute credits only the named inner transfer', async () => {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(1);
  const data = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
  const raw = Buffer.alloc(9);
  raw[0] = 3;
  raw.writeBigUInt64LE(2000n, 1);
  const svm = {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{
        index: 0,
        instructions: [{ programId: TOKEN, accounts: [DEST, RECIPIENT_TOKEN], data: encodeBase58(raw) }],
      }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, DEST, TOKEN, CHANNELS],
        instructions: [{
          programId: CHANNELS,
          accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN],
          data,
        }],
      },
    },
  };
  const doc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
      { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT },
    ],
  };
  const ok = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => svm });
  assert.equal(ok.exit_code, 0, ok.reason);

  const innerOnly = JSON.parse(JSON.stringify(svm));
  innerOnly.transaction.message.instructions = [];
  innerOnly.meta.innerInstructions = [{
    index: 0,
    instructions: [
      { ...svm.transaction.message.instructions[0], stackHeight: 2 },
      { ...svm.meta.innerInstructions[0].instructions[0], stackHeight: 3 },
    ],
  }];
  const inner = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => innerOnly });
  assert.equal(inner.exit_code, 0, inner.reason);

  const parsed = JSON.parse(JSON.stringify(svm));
  parsed.meta.innerInstructions[0].instructions = [{
    programId: TOKEN,
    parsed: { type: 'transfer', info: { source: DEST, destination: RECIPIENT_TOKEN, amount: '2000' } },
  }];
  const parsedOk = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => parsed });
  assert.equal(parsedOk.exit_code, 0, parsedOk.reason);

  const noSource = JSON.parse(JSON.stringify(parsed));
  noSource.meta.innerInstructions[0].instructions[0].parsed.info.source = '';
  const missingSource = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => noSource });
  assert.equal(missingSource.exit_code, 1);
  assert.equal(missingSource.reason, 'voucher_sweep_mismatch');

  const wrongMint = JSON.parse(JSON.stringify(parsed));
  wrongMint.meta.innerInstructions[0].instructions[0].parsed.info.mint = DEST;
  const mintSkip = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => wrongMint });
  assert.equal(mintSkip.exit_code, 1);
  assert.equal(mintSkip.reason, 'voucher_sweep_mismatch');

  const owner = JSON.parse(JSON.stringify(svm));
  owner.meta.postTokenBalances[0].owner = PAYER;
  const ownerMismatch = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => owner });
  assert.equal(ownerMismatch.exit_code, 1);
  assert.equal(ownerMismatch.reason, 'voucher_sweep_mismatch');

  const noBalance = JSON.parse(JSON.stringify(svm));
  noBalance.meta.postTokenBalances = [];
  const missingBalance = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => noBalance });
  assert.equal(missingBalance.exit_code, 2);
  assert.equal(missingBalance.reason, 'voucher_sweep_not_finalized');
});

test('lineage locator failures keep the first invalid reason', async () => {
  const key = syntheticIssuerKey('r2-gate8');
  const history = signedHistory(key);
  const bad = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000008a1', rowHash: '81'.repeat(32), loc: locator({ top: -1 }),
  });
  const bare = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000008a2', rowHash: '82'.repeat(32),
  });
  const report = await evaluateLineage({
    offline: true,
    history,
    trustedKids: [key.kid],
    bundleText: JSON.stringify({
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      root_receipt_hash: bad.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: bad.inclusion.leaf, receipt: bad }],
      edges: [],
      opaque_nodes: [],
    }),
  });
  assert.equal(report.result, 'invalid', JSON.stringify({ result: report.result, reason: report.reason }));
  assert.equal(report.reason, 'signature_invalid');

  const signedOnly = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000008a3', rowHash: '83'.repeat(32), loc: locator(),
  });
  const located = await evaluateLineage({
    offline: true,
    history,
    trustedKids: [key.kid],
    bundleText: JSON.stringify({
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      root_receipt_hash: signedOnly.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: signedOnly.inclusion.leaf, receipt: signedOnly }],
      edges: [],
      opaque_nodes: [],
    }),
  });
  assert.equal(located.result, 'verified', JSON.stringify({ result: located.result, reason: located.reason }));
  assert.equal(located.reason, null);
});
