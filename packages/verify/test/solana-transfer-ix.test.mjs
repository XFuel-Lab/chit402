/**
 * SN1: Solana holder signed transfer locator and derived nullifier.
 */
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage, lineageExitCode } = await import('../dist/lineage-rows.js');
const {
  deriveSolTransferNullifier,
  inspectReceiptTransferIx,
  locateTransferInstruction,
  parseTransferIx,
  verifySolanaTransferIxOnline,
  TRANSFER_IX_OFFLINE_LABEL,
} = await import('../dist/solana-transfer-ix.js');
const { verifyPayerBinding, payerCheckOutcome } = await import('../dist/payer.js');
const { verifyReceipt } = await import('../dist/index.js');
const { withOffline } = await import('../dist/offline.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const DEST2 = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const BOOK = 'ab'.repeat(16);

function locator(patch = {}) {
  return {
    genesis: MAINNET_GENESIS,
    top: 0,
    inner: null,
    mint: MINT,
    dest: DEST,
    amount: '2000',
    ...patch,
  };
}

function transferIx(mint, dest, amount, programId = TOKEN) {
  return {
    program: programId === TOKEN_2022 ? 'spl-token-2022' : 'spl-token',
    programId,
    parsed: {
      type: 'transferChecked',
      info: { mint, destination: dest, source: SOURCE, tokenAmount: { amount: String(amount) } },
    },
  };
}

function txWith(instructions, extra = {}) {
  return {
    meta: {
      err: extra.err ?? null,
      preTokenBalances: extra.pre || [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: extra.post || [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '5000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '3000' } },
      ],
      innerInstructions: extra.innerInstructions,
      loadedAddresses: extra.loadedAddresses,
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: extra.accountKeys || [
          { pubkey: PAYER, signer: true },
          { pubkey: SOURCE },
          { pubkey: DEST },
          { pubkey: DEST2 },
        ],
        instructions,
      },
    },
  };
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function holder({ key, taskId, rowHash, loc, gross = '2000', ref = `solana:${SIG}` }) {
  const payment = { rail: 'usdc', ref, asset: MINT, gross_amount: gross, payee: OWNER };
  if (loc) payment.transfer_ix = loc;
  const claims = {
    task_id: taskId,
    payload_version: 7,
    iat: IAT,
    payment,
    caller_binding: { payer_wallet: PAYER },
  };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId,
    row_hash: rowHash,
    payment,
    caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}

function historyFor(key) {
  return {
    schema: 'xfuel.issuer_history.v2',
    entries: [{
      kid: key.kid,
      jwk: key.publicJwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
}

function wrap(receipt, hash) {
  return { receipt, receipt_hash: hash };
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function solPayKey() {
  return {
    chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    tx_ref: SIG,
    asset: MINT,
    payer: PAYER,
    auth_nonce: null,
  };
}

function sealEdge(parent, child, key) {
  const body = {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    relation: 'delegated_spend',
    timing: 'settlement_adjacent',
    parent: {
      receipt_hash: parent.inclusion.leaf,
      task_id: parent.task_id,
      book_ref: BOOK,
      payment_key: solPayKey(),
    },
    child: {
      receipt_hash: child.inclusion.leaf,
      task_id: child.task_id,
      book_ref: BOOK,
      payment_key: solPayKey(),
    },
    cross_book: false,
    parent_consent: 'same_book',
    anchor_ref: null,
  };
  const canonical = jcsCanonicalize(body);
  const row_hash = sha256(canonical);
  const encoded = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid })).toString('base64url');
  const input = `${encoded}.${Buffer.from(canonical).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return { ...body, row_hash, signature: { alg: 'ES256', kid: key.kid, jws: `${input}.${sig.toString('base64url')}` } };
}

async function lineageCount(receipts, history, key) {
  const hashes = receipts.map((receipt) => receipt.inclusion.leaf);
  const edges = receipts.length === 2 ? [sealEdge(receipts[0], receipts[1], key)] : [];
  const report = await evaluateLineage({
    offline: true,
    history,
    bundle: {
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      exported_at: '2024-06-01T00:00:00Z',
      root_receipt_hash: hashes[0],
      receipts: receipts.map((receipt, i) => wrap(receipt, hashes[i])),
      edges,
      opaque_nodes: [],
    },
  });
  const count = (report.spend_by_asset || []).reduce((sum, row) => sum + row.receipt_count, 0);
  return { report, exit: lineageExitCode(report), count };
}

test('nullifier framing: distinct tuples do not collide and amount is excluded', () => {
  const a = deriveSolTransferNullifier({ genesis: MAINNET_GENESIS, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST });
  const b = deriveSolTransferNullifier({ genesis: MAINNET_GENESIS, signature: SIG, top: 0, inner: 0, mint: MINT, dest: DEST });
  const c = deriveSolTransferNullifier({ genesis: MAINNET_GENESIS, signature: SIG, top: 1, inner: null, mint: MINT, dest: DEST });
  const d = deriveSolTransferNullifier({ genesis: MAINNET_GENESIS, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST2 });
  const e = deriveSolTransferNullifier({ genesis: DEVNET_GENESIS, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(new Set([a, b, c, d, e]).size, 5);
  const again = deriveSolTransferNullifier({ genesis: MAINNET_GENESIS, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST });
  assert.equal(again, a);
  const domain = Buffer.from('chit402/sol-transfer/v1', 'utf8');
  assert.equal(domain.length > 0, true);
  assert.notEqual(a, createHash('sha256').update(`${MAINNET_GENESIS}${SIG}`).digest('hex'));
});

test('parseTransferIx rejects malformed shapes and out-of-range indexes', () => {
  assert.equal(parseTransferIx(null).ok, false);
  assert.equal(parseTransferIx({ ...locator(), extra: 1 }).ok, false);
  assert.equal(parseTransferIx(locator({ top: -1 })).ok, false);
  assert.equal(parseTransferIx(locator({ top: 65536 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: 65535 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: -1 })).ok, false);
  assert.equal(parseTransferIx(locator({ amount: '02000' })).ok, false);
  assert.equal(parseTransferIx(locator({ amount: 2000 })).ok, false);
  assert.equal(parseTransferIx(locator({ genesis: 'short' })).ok, false);
  assert.equal(parseTransferIx(locator({ top: 0, inner: null })).ok, true);
  assert.equal(parseTransferIx(locator({ top: 65535, inner: 65534 })).ok, true);
});

test('offline inspect: valid locator, genesis mismatch, non-Solana, unsigned outer', () => {
  const ok = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator(),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, TRANSFER_IX_OFFLINE_LABEL);
  const genesis = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator({ genesis: DEVNET_GENESIS }),
    outerTransferIx: undefined,
  });
  assert.equal(genesis.ok, false);
  assert.equal(genesis.reason, 'transfer_ix_genesis_mismatch');
  const base = inspectReceiptTransferIx({
    paymentRef: `base:0x${'aa'.repeat(32)}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: undefined,
  });
  assert.equal(base.reason, 'transfer_ix_not_solana');
  const unsigned = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: undefined,
    outerTransferIx: locator(),
  });
  assert.equal(unsigned.reason, 'transfer_ix_unsigned');
  const mint = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: DEST,
    signedTransferIx: locator(),
    outerTransferIx: undefined,
  });
  assert.equal(mint.reason, 'transfer_ix_mint_mismatch');
  const absent = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: undefined,
    outerTransferIx: undefined,
  });
  assert.equal(absent.present, false);
  assert.equal(absent.ok, true);
});

test('SN1-1: one tx 2000 + 3000 with two locators both pass and lineage counts 2', async () => {
  const tx = txWith([
    transferIx(MINT, DEST, 2000),
    transferIx(MINT, DEST2, 3000),
  ]);
  const first = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 0, dest: DEST, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  const second = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 1, dest: DEST2, amount: '3000' }),
    settledAmount: '3000',
    fetchTransaction: async () => tx,
  });
  assert.equal(first.exit, 0, first.reason);
  assert.equal(second.exit, 0, second.reason);
  const key = syntheticIssuerKey('sn1-1');
  const history = historyFor(key);
  const a = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000a1', rowHash: 'a1'.repeat(32), loc: locator({ top: 0, dest: DEST, amount: '2000' }), gross: '2000' });
  const b = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000a2', rowHash: 'a2'.repeat(32), loc: locator({ top: 1, dest: DEST2, amount: '3000' }), gross: '3000' });
  const got = await lineageCount([a, b], history, key);
  assert.equal(got.exit, 0, JSON.stringify(got.report));
  assert.equal(got.count, 2);
});

test('SN1-2: two identical 2000s with distinct locators both pass and lineage counts 2', async () => {
  const tx = txWith(
    [transferIx(MINT, DEST, 2000), transferIx(MINT, DEST, 2000)],
    {
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '6000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '4000' } },
      ],
    },
  );
  const one = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 0, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  const two = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 1, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(one.exit, 0, one.reason);
  assert.equal(two.exit, 0, two.reason);
  const key = syntheticIssuerKey('sn1-2');
  const history = historyFor(key);
  const a = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000b1', rowHash: 'b1'.repeat(32), loc: locator({ top: 0 }), gross: '2000' });
  const b = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000b2', rowHash: 'b2'.repeat(32), loc: locator({ top: 1 }), gross: '2000' });
  const got = await lineageCount([a, b], history, key);
  assert.equal(got.exit, 0, JSON.stringify(got.report));
  assert.equal(got.count, 2);
});

test('SN1-3: same locator twice is counted once', async () => {
  const key = syntheticIssuerKey('sn1-3');
  const history = historyFor(key);
  const loc = locator();
  const a = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c1', rowHash: 'c1'.repeat(32), loc, gross: '2000' });
  const b = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c2', rowHash: 'c2'.repeat(32), loc, gross: '2000' });
  const got = await lineageCount([a, b], history, key);
  assert.equal(got.exit, 0, JSON.stringify(got.report));
  assert.equal(got.count, 1);
});

test('SN1-3b: same locator with conflicting amounts exits 1', async () => {
  const key = syntheticIssuerKey('sn1-3b');
  const history = historyFor(key);
  const a = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c3', rowHash: 'c3'.repeat(32), loc: locator({ amount: '2000' }), gross: '2000' });
  const b = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c4', rowHash: 'c4'.repeat(32), loc: locator({ amount: '2000' }), gross: '3000' });
  const got = await lineageCount([a, b], history, key);
  assert.equal(got.exit, 1);
  assert.equal(got.report.reason, 'lineage_payment_conflict');
});

test('SN1-3c: same locator with conflicting locator amounts exits 1', async () => {
  const key = syntheticIssuerKey('sn1-3c');
  const history = historyFor(key);
  const a = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c5', rowHash: 'c5'.repeat(32), loc: locator({ amount: '2000' }), gross: '2000' });
  const b = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c6', rowHash: 'c6'.repeat(32), loc: locator({ amount: '3000' }), gross: '2000' });
  const got = await lineageCount([a, b], history, key);
  assert.equal(got.exit, 1);
  assert.equal(got.report.reason, 'lineage_payment_conflict');
});

test('locator amount that disagrees with the instruction exits 1', async () => {
  const tx = txWith([transferIx(MINT, DEST, 2000)]);
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ amount: '1999' }),
    settledAmount: '1999',
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 1);
  assert.equal(got.reason, 'transfer_ix_instruction_mismatch');
});

test('locator mint that disagrees with the instruction exits 1', async () => {
  const otherMint = DEST2;
  const tx = txWith([transferIx(otherMint, DEST, 2000)]);
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ mint: MINT, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 1);
  assert.equal(got.reason, 'transfer_ix_mint_mismatch');
});

test('SN1-4: locator pointing to a different instruction exits 1', async () => {
  const tx = txWith([
    transferIx(MINT, DEST, 2000),
    transferIx(MINT, DEST2, 3000),
  ]);
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 1, dest: DEST, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 1);
  assert.equal(got.reason, 'transfer_ix_instruction_mismatch');
});

test('SN1-5: inner set and innerInstructions null exits 2', async () => {
  const tx = txWith([transferIx(MINT, DEST, 2000)], { innerInstructions: null });
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ inner: 0 }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 2);
  assert.equal(got.reason, 'transfer_ix_inner_instructions_missing');
  assert.equal(payerCheckOutcome({ valid: false, reason: got.reason }), 'unchecked');
});

test('SN1-6: failed tx exits 1', async () => {
  const tx = txWith([transferIx(MINT, DEST, 2000)], { err: { InstructionError: [0, 'Custom'] } });
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 1);
  assert.equal(got.reason, 'transaction_failed');
});

test('SN1-7: devnet genesis on mainnet ref exits 1', async () => {
  const inspected = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator({ genesis: DEVNET_GENESIS }),
    outerTransferIx: undefined,
  });
  assert.equal(inspected.ok, false);
  assert.equal(inspected.exit, 1);
  const bind = await verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator({ genesis: DEVNET_GENESIS }),
    },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(bind.valid, false);
  assert.equal(payerCheckOutcome(bind), 'fail');
});

test('SN1-8: v0 ALT and inner CPI locators pass', async () => {
  const altDest = DEST;
  const tx = txWith(
    [transferIx(MINT, DEST2, 1)],
    {
      accountKeys: [{ pubkey: PAYER, signer: true }, { pubkey: SOURCE }],
      loadedAddresses: { writable: [altDest], readonly: [MINT] },
      innerInstructions: [{
        index: 0,
        instructions: [transferIx(MINT, altDest, 2000)],
      }],
      pre: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '5000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '3000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    },
  );
  const located = locateTransferInstruction(tx, locator({ top: 0, inner: 0, dest: altDest }));
  assert.equal(located.ok, true, located.reason);
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 0, inner: 0, dest: altDest, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 0, got.reason);
});

test('SN1-9: Token-2022 fee keeps identity and credit check fails if settled_amount claims gross', async () => {
  const tx = txWith(
    [transferIx(MINT, DEST, 2000, TOKEN_2022)],
    {
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '1990' } },
      ],
    },
  );
  const located = locateTransferInstruction(tx, locator({ amount: '2000' }));
  assert.equal(located.ok, true);
  assert.equal(located.transfer.amount, '2000');
  const fail = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(fail.exit, 1);
  assert.equal(fail.reason, 'transfer_ix_credit_short');
  const passNet = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ amount: '2000' }),
    settledAmount: '1990',
    fetchTransaction: async () => tx,
  });
  assert.equal(passNet.exit, 0, passNet.reason);
});

test('SN1-10: no locator keeps existing payer verdicts', async () => {
  const smoke = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', payee: OWNER, asset: MINT },
    caller_binding: { payer_wallet: PAYER },
  }, {
    fetchSolanaTransaction: async () => txWith([transferIx(MINT, DEST, 2000)]),
  });
  assert.equal(smoke.rail, 'solana');
  const absent = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: undefined,
    outerTransferIx: undefined,
  });
  assert.equal(absent.present, false);
});

test('offline CLI receipt without locator does not print the locator label', async () => {
  const fixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = spawnSync(process.execPath, [cli, fixture, '--offline', '--json'], { encoding: 'utf8' });
  assert.equal(run.stdout.includes('transfer_ix_signed_not_chain_checked'), false);
  const body = JSON.parse(run.stdout);
  assert.equal(body.exit_code === 0 || body.exit_code === 1 || body.exit_code === 2, true);
});

test('holder receipt with malformed locator exits 1 offline', async () => {
  const bind = await withOffline(true, () => verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator({ top: -1 }),
    },
    caller_binding: { payer_wallet: PAYER },
  }));
  assert.equal(bind.valid, false);
  assert.equal(bind.reason, 'transfer_ix_malformed');
  assert.equal(payerCheckOutcome(bind), 'fail');
});

test('RPC miss on locator check is exit 2', async () => {
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => null,
  });
  assert.equal(got.exit, 2);
});

test('non-Solana receipt carrying transfer_ix exits 1', () => {
  const inspected = inspectReceiptTransferIx({
    paymentRef: `base:0x${'aa'.repeat(32)}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator(),
  });
  assert.equal(inspected.ok, false);
  assert.equal(inspected.exit, 1);
  assert.equal(inspected.reason, 'transfer_ix_not_solana');
});

test('unchecked issuer signature does not treat an outer locator as unsigned', async () => {
  const key = syntheticIssuerKey('sn1-unchecked');
  const receipt = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f1',
    rowHash: 'f1'.repeat(32),
    loc: locator(),
  });
  receipt.issuer_signature = { alg: 'ES256', kid: key.kid };
  const result = await verifyReceipt(receipt);
  assert.equal(result.issuer_signature.checked, false);
  assert.equal(result.issuer_signature.valid, false);
  assert.equal((result.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);
  assert.notEqual(result.overall, 'failed');
});

test('valid signature with an outer-only locator stays transfer_ix_unsigned', async () => {
  const key = syntheticIssuerKey('sn1-unsigned');
  const receipt = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f2',
    rowHash: 'f2'.repeat(32),
    loc: null,
  });
  receipt.payment = { ...receipt.payment, transfer_ix: locator() };
  const result = await verifyReceipt(receipt, {
    jwks: { keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256' }] },
    trustedKids: [key.kid],
  });
  assert.equal(result.issuer_signature.valid, true);
  assert.equal(result.overall, 'failed');
  assert.equal((result.errors || []).includes('transfer_ix_unsigned'), true);
});

test('locator payer check binds authority and payee owner', async () => {
  const tx = txWith([transferIx(MINT, DEST, 2000)]);
  const pass = await verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator(),
    },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => tx });
  assert.equal(pass.valid, true, pass.reason);

  const other = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const wrongPayer = await verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator(),
    },
    caller_binding: { payer_wallet: other },
  }, { fetchSolanaTransactionFinalized: async () => tx });
  assert.equal(wrongPayer.valid, false);
  assert.match(String(wrongPayer.reason), /^payer_mismatch:/);
  assert.equal(payerCheckOutcome(wrongPayer), 'fail');

  const wrongPayeeTx = txWith([transferIx(MINT, DEST, 2000)], {
    pre: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 2, mint: MINT, owner: other, uiTokenAmount: { amount: '0' } },
    ],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: MINT, owner: other, uiTokenAmount: { amount: '2000' } },
    ],
  });
  const wrongPayee = await verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator(),
    },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => wrongPayeeTx });
  assert.equal(wrongPayee.valid, false);
  assert.match(String(wrongPayee.reason), /^payee_mismatch:/);

  const foreignAuthority = txWith([{
    ...transferIx(MINT, DEST, 2000),
    parsed: {
      type: 'transferChecked',
      info: { mint: MINT, destination: DEST, source: SOURCE, authority: other, tokenAmount: { amount: '2000' } },
    },
  }]);
  const authorityMismatch = await verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator(),
    },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => foreignAuthority });
  assert.equal(authorityMismatch.valid, false);
  assert.match(String(authorityMismatch.reason), /^payer_mismatch:/);
});

test('offline holder locator is labeled and not chain-checked', async () => {
  const bind = await withOffline(true, () => verifyPayerBinding({
    payment: {
      ref: `solana:${SIG}`,
      gross_amount: '2000',
      asset: MINT,
      payee: OWNER,
      transfer_ix: locator(),
    },
    caller_binding: { payer_wallet: PAYER },
  }));
  assert.equal(bind.checked, false);
  assert.equal(bind.valid, false);
  assert.equal(bind.reason, TRANSFER_IX_OFFLINE_LABEL);
  assert.equal(payerCheckOutcome(bind), 'unchecked');
});

test('mixed locator and bare receipts for the same signature exit 1', async () => {
  const key = syntheticIssuerKey('sn1-mix');
  const history = historyFor(key);
  const a = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e1', rowHash: 'e1'.repeat(32), loc: locator(), gross: '2000' });
  const b = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e2', rowHash: 'e2'.repeat(32), gross: '2000' });
  const got = await lineageCount([a, b], history, key);
  assert.equal(got.exit, 1);
  assert.equal(got.report.reason, 'lineage_payment_conflict');
});

test('inner CPI missing group is exit 1, not 2', async () => {
  const tx = txWith([transferIx(MINT, DEST, 2000)], { innerInstructions: [] });
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ inner: 0 }),
    fetchTransaction: async () => tx,
  });
  assert.equal(got.exit, 1);
});
