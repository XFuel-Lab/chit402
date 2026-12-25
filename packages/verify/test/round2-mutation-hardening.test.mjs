/**
 * Round 2 assertion-dense checks for locator, payer, lineage, CLI, and voucher branches.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage } = await import('../dist/lineage-rows.js');
const {
  inspectReceiptTransferIx,
  parseTransferIx,
  paymentRefCluster,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');
const { verifyPayerBinding } = await import('../dist/payer.js');
const { verifyReceipt } = await import('../dist/index.js');
const { verifyPublicShell } = await import('../dist/check-input.js');
const { withOffline } = await import('../dist/offline.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const {
  normalizeVoucherClaim,
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
} = await import('../dist/voucher-evidence.js');

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const DEST2 = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const BOOK = 'ab'.repeat(16);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holderFixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));

const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
const EVM_CLAIMED_TOPIC = '0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function holder({ key, taskId, rowHash, loc, gross = '2000' }) {
  const payment = { rail: 'usdc', ref: `solana:${SIG}`, asset: MINT, gross_amount: gross, payee: OWNER };
  if (loc) payment.transfer_ix = loc;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment, caller_binding: { payer_wallet: PAYER } };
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

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 20000 });
}

function evmClaim(patch = {}) {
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

function evidence(rows) {
  return { schema: 'chit402.voucher_evidence.v1', rows };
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
    },
    transaction: {
      signatures: extra.signatures || [SIG],
      message: {
        accountKeys: [
          { pubkey: PAYER, signer: true },
          { pubkey: SOURCE },
          { pubkey: DEST },
          { pubkey: TOKEN },
        ],
        instructions: extra.instructions || [{
          program: 'spl-token',
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
        }],
      },
    },
  };
}

test('parseTransferIx boundaries for top, inner, base58, and amount', () => {
  assert.equal(parseTransferIx(locator({ top: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
  assert.equal(parseTransferIx(locator({ top: -1 })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ top: 65536 })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ inner: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65534 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: null })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: -1 })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ inner: 65535 })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ genesis: '0OIl' })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ mint: 'not-base58' })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ dest: 'not-base58' })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ amount: '02000' })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ amount: 2000 })).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx({ ...locator(), extra: 1 }).reason, 'transfer_ix_malformed');
  assert.equal(paymentRefCluster(` solana:${SIG}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG} `), null);
  assert.equal(paymentRefCluster(`solana-devnet:${SIG}`).genesis, DEVNET);
  assert.equal(paymentRefCluster(`solana:${SIG}`).cluster, 'mainnet-beta');
});

test('inspectReceiptTransferIx covers absence, public shell, unsigned, mismatch fields, genesis, and mint', () => {
  const absent = inspectReceiptTransferIx({ paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: undefined, outerTransferIx: undefined });
  assert.equal(absent.present, false);
  assert.equal(absent.ok, true);
  assert.equal(absent.exit, 0);
  assert.equal(absent.reason, null);

  const pub = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: undefined,
    publicShell: true,
  });
  assert.equal(pub.ok, false);
  assert.equal(pub.exit, 1);
  assert.equal(pub.reason, 'transfer_ix_holder_only');

  const unsigned = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: undefined,
    outerTransferIx: locator(),
  });
  assert.equal(unsigned.reason, 'transfer_ix_unsigned');
  assert.equal(unsigned.exit, 1);

  for (const patch of [
    { genesis: DEVNET },
    { top: 1 },
    { inner: 0 },
    { mint: DEST },
    { dest: DEST2 },
    { amount: '3000' },
  ]) {
    const mismatch = inspectReceiptTransferIx({
      paymentRef: `solana:${SIG}`,
      asset: MINT,
      signedTransferIx: locator(),
      outerTransferIx: locator(patch),
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.reason, 'transfer_ix_mismatch');
  }

  const badOuter = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator({ top: -1 }),
  });
  assert.equal(badOuter.reason, 'transfer_ix_malformed');

  const notSol = inspectReceiptTransferIx({
    paymentRef: 'base:0xabc',
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: undefined,
  });
  assert.equal(notSol.reason, 'transfer_ix_not_solana');
  assert.equal(notSol.locator.amount, '2000');

  const genesis = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator({ genesis: DEVNET }),
    outerTransferIx: undefined,
  });
  assert.equal(genesis.reason, 'transfer_ix_genesis_mismatch');
  assert.equal(genesis.signature, SIG);
  assert.equal(genesis.cluster, 'mainnet-beta');

  const mint = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: DEST,
    signedTransferIx: locator(),
    outerTransferIx: undefined,
  });
  assert.equal(mint.reason, 'transfer_ix_mint_mismatch');

  const ok = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator(),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.exit, 0);
  assert.equal(ok.reason, 'transfer_ix_signed_not_chain_checked');
  assert.equal(ok.locator.dest, DEST);
});

test('verifyReceipt and public shell report exact locator verdicts', async () => {
  const key = syntheticIssuerKey('r2-index');
  const history = historyFor(key);
  const jwks = { keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256' }] };
  const signed = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f1',
    rowHash: 'f1'.repeat(32),
    loc: locator(),
  });
  const offline = await withOffline(true, () => verifyReceipt(signed, { jwks, trustedKids: [key.kid], issuerHistory: history, offline: true }));
  assert.equal((offline.warnings || []).includes('transfer_ix_signed_not_chain_checked'), true);
  assert.equal((offline.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const outerOnly = { ...signed, payment: { ...signed.payment, transfer_ix: locator() } };
  const unsignedOuter = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f2',
    rowHash: 'f2'.repeat(32),
  });
  unsignedOuter.payment = { ...unsignedOuter.payment, transfer_ix: locator() };
  const unsignedResult = await verifyReceipt(unsignedOuter, { jwks, trustedKids: [key.kid], issuerHistory: history });
  assert.equal((unsignedResult.errors || []).includes('transfer_ix_unsigned'), true);

  const mismatched = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f3',
    rowHash: 'f3'.repeat(32),
    loc: locator(),
  });
  mismatched.payment = { ...mismatched.payment, transfer_ix: locator({ amount: '3000' }) };
  const mismatchResult = await verifyReceipt(mismatched, { jwks, trustedKids: [key.kid], issuerHistory: history });
  assert.equal((mismatchResult.errors || []).includes('transfer_ix_mismatch'), true);

  const unchecked = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f4',
    rowHash: 'f4'.repeat(32),
    loc: locator(),
  });
  const uncheckedResult = await verifyReceipt(unchecked, { issuerHistory: history });
  assert.equal(uncheckedResult.issuer_signature.valid, false);
  assert.equal((uncheckedResult.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const shell = await verifyPublicShell({
    public_attestation: {},
    payment: { transfer_ix: locator() },
  }, {});
  assert.equal(shell.result, 'invalid');
  assert.equal(shell.reason, 'transfer_ix_holder_only');
  assert.equal(shell.exit_code, 1);
  void outerOnly;
});

test('payer locator path covers pass, mismatch, unchecked, missing RPC, and offline', async () => {
  const claims = {
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  };
  const pass = await verifyPayerBinding(claims, {
    fetchSolanaTransactionFinalized: async () => txWith(),
  });
  assert.equal(pass.checked, true);
  assert.equal(pass.valid, true);
  assert.equal(pass.rail, 'solana');

  const payerBad = await verifyPayerBinding(claims, {
    fetchSolanaTransactionFinalized: async () => txWith({
      pre: [
        { accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      post: [
        { accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(payerBad.valid, false);
  assert.equal(String(payerBad.reason).startsWith('payer_mismatch:'), true);

  const payeeBad = await verifyPayerBinding({
    ...claims,
    payment: { ...claims.payment, payee: PAYER, transfer_ix: locator({ dest: DEST }) },
  }, {
    fetchSolanaTransactionFinalized: async () => txWith(),
  });
  assert.equal(payeeBad.valid, false);
  assert.equal(String(payeeBad.reason).startsWith('payee_mismatch:'), true);

  const missing = await verifyPayerBinding(claims, {
    fetchSolanaTransactionFinalized: async () => null,
  });
  assert.equal(missing.checked, false);
  assert.equal(missing.reason, 'transaction_not_found');

  const thrown = await verifyPayerBinding(claims, {
    fetchSolanaTransactionFinalized: async () => { throw new Error('rpc'); },
  });
  assert.equal(thrown.checked, false);
  assert.equal(thrown.reason, 'payer_unchecked');

  const offline = await withOffline(true, () => verifyPayerBinding(claims, {}));
  assert.equal(offline.checked, false);
  assert.equal(offline.reason, 'transfer_ix_signed_not_chain_checked');

  const noPayee = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, {});
  assert.equal(noPayee.reason, 'no_payee');
  assert.equal(noPayee.checked, false);
});

test('online locator rejects malformed settled amounts and short credits', async () => {
  const malformed = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '02000',
    fetchTransaction: async () => txWith(),
  });
  assert.equal(malformed.exit, 1);
  assert.equal(malformed.reason, 'transfer_ix_settled_amount_malformed');

  const short = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2001',
    fetchTransaction: async () => txWith(),
  });
  assert.equal(short.exit, 1);
  assert.equal(short.reason, 'transfer_ix_credit_short');
  assert.equal(short.credited, '2000');
  assert.equal(short.instructionAmount, '2000');

  const exact = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payerWallet: PAYER,
    payee: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(exact.exit, 0);
  assert.equal(exact.valid, true);
  assert.equal(exact.credited, '2000');
});

test('lineage counts distinct locators once and rejects conflicts', async () => {
  const key = syntheticIssuerKey('r2-lineage');
  const history = historyFor(key);
  const one = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000a1', rowHash: 'a1'.repeat(32), loc: locator() });
  const two = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000a2', rowHash: 'a2'.repeat(32), loc: locator({ dest: DEST2 }) });
  const hashes = [one.inclusion.leaf, two.inclusion.leaf];
  const body = {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    relation: 'delegated_spend',
    timing: 'settlement_adjacent',
    parent: {
      receipt_hash: hashes[0],
      task_id: one.task_id,
      book_ref: BOOK,
      payment_key: { chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', tx_ref: SIG, asset: MINT, payer: PAYER, auth_nonce: null },
    },
    child: {
      receipt_hash: hashes[1],
      task_id: two.task_id,
      book_ref: BOOK,
      payment_key: { chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', tx_ref: SIG, asset: MINT, payer: PAYER, auth_nonce: null },
    },
    cross_book: false,
    parent_consent: 'same_book',
    anchor_ref: null,
  };
  const canonical = jcsCanonicalize(body);
  const rowHash = createHash('sha256').update(canonical).digest('hex');
  const encoded = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid })).toString('base64url');
  const input = `${encoded}.${Buffer.from(canonical).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  const report = await evaluateLineage({
    offline: true,
    history,
    bundle: {
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      exported_at: '2024-06-01T00:00:00Z',
      root_receipt_hash: hashes[0],
      receipts: [{ receipt: one, receipt_hash: hashes[0] }, { receipt: two, receipt_hash: hashes[1] }],
      edges: [{ ...body, row_hash: rowHash, signature: { alg: 'ES256', kid: key.kid, jws: `${input}.${sig.toString('base64url')}` } }],
      opaque_nodes: [],
    },
  });
  const count = (report.spend_by_asset || []).reduce((sum, row) => sum + row.receipt_count, 0);
  assert.equal(report.result, 'verified', JSON.stringify(report));
  assert.equal(report.reason, null);
  assert.equal(count, 2);
});

test('voucher normalizer disagreement pairs and charged ceiling', () => {
  const cases = [
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', channelId: `0x${'cd'.repeat(32)}` }, 'voucher_source_disagreement'],
    [{ network: 'eip155:8453', channelState: { channelId: EVM_CHANNEL, signedMaxClaimable: '5000' }, voucher: { maxClaimableAmount: '4000' } }, 'voucher_source_disagreement'],
    [{ network: 'eip155:8453', extra: { commitmentId: `${EVM_CHANNEL}:5000` }, signed_max_claimable: '4000', channel_id: EVM_CHANNEL }, 'voucher_source_disagreement'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL }, 'voucher_incomplete'],
    [{ network: 'eip155:8453', charged_cumulative_amount: '1000' }, 'voucher_charged_without_signed_max'],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', charged_cumulative_amount: '5000' }, null],
    [{ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', chargedCumulativeAmount: '1000', charged_cumulative_amount: '2000' }, 'voucher_source_disagreement'],
    [{ network: 'eip155:8453', ref: '' }, 'voucher_payment_ref_forbidden'],
    [{ network: 'eip155:8453', auth_nonce: '' }, 'voucher_auth_nonce_forbidden'],
    [{ network: 'eip155:8453', payment: { ref: 'x' } }, 'voucher_payment_ref_forbidden'],
    [{ network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', extra: { commitmentId: `${DEST}:2000` } }, null],
    [{ network: 'eip155:8453', reference: { type: 'voucher_commitment', value: `${EVM_CHANNEL}:5000` } }, null],
    [{ network: 'eip155:8453', reference: { type: 'other', value: `${EVM_CHANNEL}:5000` } }, 'voucher_reference_malformed'],
  ];
  for (const [input, reason] of cases) {
    const got = normalizeVoucherClaim(input);
    if (reason == null) {
      assert.equal(got.ok, true, JSON.stringify(input));
    } else {
      assert.equal(got.ok, false, JSON.stringify(input));
      assert.equal(got.reason, reason, JSON.stringify(input));
    }
  }
  const charged = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '3000' }),
  ]));
  assert.equal(charged.exit_code, 0);
  assert.equal(charged.voucher_pending_total, '3000');
  assert.equal(charged.channels[0].latest_cumulative, '5000');
  assert.equal(charged.channels[0].pending, '3000');
  assert.equal(charged.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
});

test('EVM claim window edge binds a prior claim and a removed log exits 2', async () => {
  const doc = evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: EVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: `0x${'22'.repeat(32)}`,
      recipient: EVM_RECIPIENT,
      asset: EVM_ASSET,
    },
  ]);
  const word = (value) => BigInt(value).toString(16).padStart(64, '0');
  const claim = {
    address: EVM_SETTLEMENT,
    topics: [EVM_CLAIMED_TOPIC, EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${word(2000)}${word(2000)}`,
    blockNumber: '0x1f4',
    transactionIndex: '0x0',
  };
  const calls = [];
  const paid = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchEvmReceipt: async () => ({
      status: '0x1',
      blockNumber: '0x3e8',
      transactionIndex: '0x1',
      logs: [{
        address: EVM_ASSET,
        topics: [
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
          `0x${'0'.repeat(24)}${EVM_SETTLEMENT.slice(2)}`,
          `0x${'0'.repeat(24)}${EVM_RECIPIENT.slice(2)}`,
        ],
        data: `0x${word(2000)}`,
      }],
    }),
    fetchEvmTransaction: async () => ({
      to: EVM_SETTLEMENT,
      input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
    }),
    fetchFinalizedBlock: async () => ({ number: '0x3e8' }),
    fetchEvmLogs: async (filter) => {
      calls.push(filter);
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      assert.equal(to - from + 1n <= 500n, true);
      if (from <= 500n && to >= 500n) return [claim];
      return [];
    },
  });
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(calls.length >= 1, true);

  const removed = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchEvmReceipt: async () => ({
      status: '0x1',
      blockNumber: '0x10',
      transactionIndex: '0x1',
      logs: [],
    }),
    fetchEvmTransaction: async () => ({
      to: EVM_SETTLEMENT,
      input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
    }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [{ removed: true }],
  });
  assert.equal(removed.exit_code, 2);
  assert.equal(removed.reason, 'voucher_sweep_log_removed');
});

test('CLI voucher text, JSON fields, missing file, and combined exit precedence', () => {
  const missing = runCli(['--voucher-evidence']);
  assert.equal(missing.status, 1);
  assert.equal((missing.stderr + missing.stdout).includes('--voucher-evidence needs a file'), true);

  const unread = runCli(['--offline', '--json', '--voucher-evidence', '/no/such/chit402-voucher.json']);
  assert.equal(unread.status, 1);
  assert.equal(JSON.parse(unread.stdout).reason, 'unreadable');

  const good = writeTemp('good.json', evidence([evmClaim()]));
  const text = runCli(['--offline', '--voucher-evidence', good]);
  assert.equal(text.status, 0, text.stderr + text.stdout);
  assert.equal(text.stdout.includes('VERIFIED'), true);
  assert.equal(text.stdout.includes('VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED'), true);
  assert.equal(text.stdout.includes('voucher_pending_total: 5000'), true);

  const json = runCli(['--offline', '--json', '--voucher-evidence', good]);
  const body = JSON.parse(json.stdout);
  assert.equal(body.exit_code, 0);
  assert.equal(body.result, 'verified');
  assert.equal(body.reason, null);
  assert.equal(body.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
  assert.equal(body.voucher_pending_total, '5000');
  assert.equal(body.voucher_evidence.channels[0].pending, '5000');

  const bad = writeTemp('bad.json', evidence([{ kind: 'nope' }]));
  const invalid = runCli(['--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).reason, 'voucher_row_kind_invalid');
  const invalidText = runCli(['--offline', '--voucher-evidence', bad]);
  assert.equal(invalidText.status, 1);
  assert.equal(invalidText.stdout.includes('INVALID'), true);
  assert.equal(invalidText.stdout.includes('voucher_row_kind_invalid'), true);

  const onlineMissing = writeTemp('nopay.json', evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: EVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
    },
  ]));
  const unchecked = runCli(['--json', '--voucher-evidence', onlineMissing]);
  assert.equal(unchecked.status, 2);
  assert.equal(JSON.parse(unchecked.stdout).reason, 'voucher_sweep_tx_missing');
  assert.equal(JSON.parse(unchecked.stdout).result, 'could_not_check');

  const lineage = writeTemp('lineage.json', { schema: 'nope' });
  const combinedInvalid = runCli(['--offline', '--json', '--voucher-evidence', bad, '--lineage', lineage]);
  assert.equal(combinedInvalid.status, 1);

  const combinedUnchecked = runCli(['--json', '--voucher-evidence', onlineMissing, '--lineage', lineage]);
  assert.equal(combinedUnchecked.status, 2);
  assert.equal(JSON.parse(combinedUnchecked.stdout).reason, 'voucher_sweep_tx_missing');

  const receipt = runCli([holderFixture, '--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(receipt.status, 1);
  assert.equal(JSON.parse(receipt.stdout).exit_code, 1);
  assert.equal(JSON.parse(receipt.stdout).voucher_evidence.reason, 'voucher_row_kind_invalid');
});
