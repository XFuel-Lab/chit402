/**
 * Assertion-dense cases for delta mutants that survived the first Round 2 pass.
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
  locateTransferInstruction,
  parseTransferIx,
  paymentRefCluster,
  isSolanaPaymentRef,
  verifySolanaTransferIxOnline,
  transferIxFromPayment,
} = await import('../dist/solana-transfer-ix.js');
const { verifyPayerBinding, payerCheckOutcome, receiptPayerClaimsFromEnvelope } = await import('../dist/payer.js');
const { verifyReceipt } = await import('../dist/index.js');
const { verifyPublicShell, checkReceiptInput } = await import('../dist/check-input.js');
const { withOffline } = await import('../dist/offline.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const {
  normalizeVoucherClaim,
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  parseVoucherEvidenceText,
} = await import('../dist/voucher-evidence.js');
const { fetchSolanaTransactionFinalized } = await import('../dist/solana-payer.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const DEST2 = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const BOOK = 'ab'.repeat(16);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holderFixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));

const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_CHANNEL_B = `0x${'cd'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
const EVM_CLAIMED_TOPIC = '0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd';
const SVM_CHANNEL = DEST;
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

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

function signedHistory(key) {
  const body = {
    kid: key.kid,
    jwk: key.publicJwk,
    alg: 'ES256',
    not_before: '2020-01-01T00:00:00Z',
    not_after: null,
    status: 'active',
    revoked_at: null,
    reason: null,
    prev_hash: null,
  };
  const entry = { ...body, entry_hash: issuerHistoryEntryHash(body) };
  const claims = {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    entry_count: 1,
    head_hash: entry.entry_hash,
    version: 1,
    seq: 1,
  };
  return {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    version: 1,
    seq: 1,
    entries: [entry],
    head_hash: entry.entry_hash,
    issuer_signature: {
      alg: 'ES256',
      typ: 'chit402-issuer-history+jwt',
      payload_version: 1,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-issuer-history+jwt', kid: key.kid }, jcsCanonicalize(claims), key),
      kid: key.kid,
      issuer_jwk: key.publicJwk,
    },
  };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2s-'));
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.isBuffer(value) ? value : (typeof value === 'string' ? value : JSON.stringify(value)));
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

function u64le(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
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
        accountKeys: extra.keys || [
          { pubkey: PAYER, signer: true },
          { pubkey: SOURCE },
          { pubkey: DEST },
          { pubkey: TOKEN },
        ],
        instructions: extra.instructions || [{
          program: 'spl-token',
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
        }],
      },
    },
  };
}

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function evmPaidFetchers(claimPatch = {}) {
  const claim = {
    address: EVM_SETTLEMENT,
    topics: [EVM_CLAIMED_TOPIC, EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${word(2000)}${word(2000)}`,
    blockNumber: '0x0f',
    transactionIndex: '0x0',
    ...claimPatch,
  };
  return {
    fetchEvmReceipt: async () => ({
      status: '0x1',
      blockNumber: '0x10',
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
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claim],
  };
}

function evmSweepDoc() {
  return evidence([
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
}

function distributeData(recipient, bps = 10000) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(bps);
  return encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(recipient), share]));
}

function svmDoc() {
  return evidence([
    {
      kind: 'voucher_claim',
      network: SVM_NETWORK,
      extra: { commitmentId: `${SVM_CHANNEL}:2000` },
      payer: PAYER,
      recipient: OWNER,
      asset: MINT,
      transaction: '',
    },
    {
      kind: 'channel_sweep',
      network: SVM_NETWORK,
      channel_id: SVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: SIG,
      recipient: OWNER,
      asset: MINT,
    },
  ]);
}

function svmPaidTx(patch = {}) {
  const payeeToken = DEST;
  const recipientToken = DEST2;
  const distributeAccounts = [
    SVM_CHANNEL, PAYER, PAYER, payeeToken, PAYER, payeeToken, payeeToken, MINT,
    MINT, MINT, MINT, recipientToken,
  ];
  const tx = {
    meta: {
      err: null,
      preTokenBalances: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
      innerInstructions: [{
        index: 0,
        instructions: [{
          programId: TOKEN,
          parsed: {
            type: 'transferChecked',
            info: { source: payeeToken, destination: recipientToken, mint: MINT, tokenAmount: { amount: '2000' } },
          },
        }],
      }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [recipientToken, PAYER, OWNER, SVM_CHANNEL, MINT, payeeToken],
        instructions: [{
          programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
          accounts: distributeAccounts,
          data: distributeData(OWNER),
        }],
      },
    },
  };
  return { ...tx, ...patch, meta: { ...tx.meta, ...(patch.meta || {}) }, transaction: patch.transaction || tx.transaction };
}

test('locator parsers reject each malformed boundary and keep exact success fields', () => {
  assert.equal(paymentRefCluster(null), null);
  assert.equal(paymentRefCluster(''), null);
  assert.equal(paymentRefCluster(`solana:${SIG}`).signature, SIG);
  assert.equal(isSolanaPaymentRef(`solana:${SIG}`), true);
  assert.equal(isSolanaPaymentRef(`solana-devnet:${SIG}`), true);
  assert.equal(isSolanaPaymentRef('solana'), false);
  assert.equal(isSolanaPaymentRef(1), false);
  assert.deepEqual(parseTransferIx(null), { ok: false, reason: 'transfer_ix_malformed' });
  assert.deepEqual(parseTransferIx({ ...locator(), top: 1.5 }), { ok: false, reason: 'transfer_ix_malformed' });
  const parsed = parseTransferIx(locator());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.locator.top, 0);
  assert.equal(parsed.locator.inner, null);
  assert.equal(transferIxFromPayment(null), undefined);
  assert.equal(transferIxFromPayment({}), undefined);
  assert.deepEqual(transferIxFromPayment({ transfer_ix: locator() }), locator());

  const holderOnly = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: locator(), outerTransferIx: undefined, publicShell: true,
  });
  assert.deepEqual(holderOnly, {
    present: true, ok: false, exit: 1, reason: 'transfer_ix_holder_only', locator: null, signature: null, cluster: null,
  });
  const malformed = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: locator({ top: -1 }), outerTransferIx: undefined,
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.present, true);
  assert.equal(malformed.reason, 'transfer_ix_malformed');
  const notSol = inspectReceiptTransferIx({
    paymentRef: 'base:0xabc', asset: MINT, signedTransferIx: locator(), outerTransferIx: undefined,
  });
  assert.equal(notSol.present, true);
  assert.equal(notSol.ok, false);
  assert.equal(notSol.locator.amount, '2000');
});

test('locateTransferInstruction covers program, amount, inner, and raw opcode edges', () => {
  const ok = locateTransferInstruction(txWith(), locator());
  assert.equal(ok.ok, true);
  assert.equal(ok.transfer.amount, '2000');
  assert.equal(ok.transfer.dest, DEST);
  assert.equal(ok.transfer.source, SOURCE);

  assert.equal(locateTransferInstruction(txWith(), locator({ top: 1 })).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(txWith(), locator({ top: 1 })).ok, false);

  const missingInner = locateTransferInstruction(txWith(), locator({ inner: 0 }));
  assert.equal(missingInner.exit, 2);
  assert.equal(missingInner.reason, 'transfer_ix_inner_instructions_missing');

  const badGroups = txWith({ inner: { index: 0 } });
  assert.equal(locateTransferInstruction(badGroups, locator({ inner: 0 })).exit, 1);

  const innerTx = txWith({
    inner: [{
      index: 0,
      instructions: [{
        programId: TOKEN22,
        parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: 2000 } },
      }],
    }],
  });
  const inner = locateTransferInstruction(innerTx, locator({ inner: 0 }));
  assert.equal(inner.ok, true, inner.reason);
  assert.equal(inner.transfer.amount, '2000');
  assert.equal(locateTransferInstruction(innerTx, locator({ inner: 1 })).ok, false);

  const numericAmount = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, amount: 0 } },
    }],
  });
  assert.equal(locateTransferInstruction(numericAmount, locator({ amount: '0' })).transfer.amount, '0');

  const emptyProgram = txWith({
    instructions: [{
      programId: '',
      program: 'spl-token',
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
    }],
  });
  assert.equal(locateTransferInstruction(emptyProgram, locator()).ok, true);

  const indexed = txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 2, 0],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
    }],
  });
  assert.equal(locateTransferInstruction(indexed, locator()).ok, true);
  const negIndex = txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{
      programIdIndex: -1,
      accounts: [1, 2, 0],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
    }],
  });
  assert.equal(locateTransferInstruction(negIndex, locator()).ok, false);
  const edgeIndex = txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{
      programIdIndex: 4,
      accounts: [1, 2, 0],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
    }],
  });
  assert.equal(locateTransferInstruction(edgeIndex, locator()).ok, false);

  const shortRaw = txWith({
    instructions: [{
      programId: TOKEN,
      accounts: [SOURCE, DEST, PAYER],
      data: encodeBase58(Buffer.from([3])),
    }],
  });
  assert.equal(locateTransferInstruction(shortRaw, locator()).ok, false);

  const checked = Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])]);
  const checkedIx = txWith({
    instructions: [{ programId: TOKEN, accounts: [SOURCE, MINT, DEST, PAYER], data: encodeBase58(checked) }],
  });
  assert.equal(locateTransferInstruction(checkedIx, locator()).ok, true);
  const checkedShort = txWith({
    instructions: [{ programId: TOKEN, accounts: [SOURCE, MINT, DEST, PAYER], data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000)])) }],
  });
  assert.equal(locateTransferInstruction(checkedShort, locator()).ok, false);

  const noData = txWith({ instructions: [{ programId: TOKEN, accounts: [SOURCE, DEST] }] });
  assert.equal(locateTransferInstruction(noData, locator()).ok, false);
  const bad58 = txWith({ instructions: [{ programId: TOKEN, data: '0OIl' }] });
  assert.equal(locateTransferInstruction(bad58, locator()).ok, false);

  const leading = encodeBase58(Buffer.concat([Buffer.alloc(1), Buffer.from([3]), u64le(2000)]));
  assert.equal(leading.startsWith('1'), true);
  const leadingZero = txWith({
    instructions: [{
      programId: TOKEN,
      accounts: [SOURCE, DEST, PAYER],
      data: leading,
    }],
  });
  assert.equal(locateTransferInstruction(leadingZero, locator()).ok, false);
});

test('online locator asserts checked, valid, exit, and reason on every failure', async () => {
  const cases = [
    [{ paymentRef: 'base:0x1', locator: locator() }, { checked: true, valid: false, exit: 1, reason: 'transfer_ix_not_solana' }],
  ];
  for (const [input, expect] of cases) {
    const got = await verifySolanaTransferIxOnline(input);
    assert.equal(got.checked, expect.checked);
    assert.equal(got.valid, expect.valid);
    assert.equal(got.exit, expect.exit);
    assert.equal(got.reason, expect.reason);
  }

  const offline = await withOffline(true, () => verifySolanaTransferIxOnline({ paymentRef: `solana:${SIG}`, locator: locator() }));
  assert.equal(offline.checked, false);
  assert.equal(offline.valid, false);
  assert.equal(offline.exit, 2);

  const missing = await verifySolanaTransferIxOnline({ paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => null });
  assert.equal(missing.checked, false);
  assert.equal(missing.reason, 'transaction_not_found');

  const noMeta = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => ({ meta: null, transaction: { signatures: [SIG] } }),
  });
  assert.equal(noMeta.checked, false);
  assert.equal(noMeta.exit, 2);
  assert.equal(noMeta.reason, 'payer_unchecked');

  const badSig = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => txWith({ signatures: [OWNER] }),
  });
  assert.equal(badSig.checked, true);
  assert.equal(badSig.valid, false);
  assert.equal(badSig.reason, 'transfer_ix_signature_mismatch');

  const failed = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => txWith({ err: { InstructionError: [0, 'Custom'] } }),
  });
  assert.equal(failed.checked, true);
  assert.equal(failed.reason, 'transaction_failed');

  const mint = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ mint: DEST }), fetchTransaction: async () => txWith(),
  });
  assert.equal(mint.checked, true);
  assert.equal(mint.reason, 'transfer_ix_mint_mismatch');

  const amount = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ amount: '2001' }), fetchTransaction: async () => txWith(),
  });
  assert.equal(amount.checked, true);
  assert.equal(amount.valid, false);
  assert.equal(amount.reason, 'transfer_ix_instruction_mismatch');

  const owner = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      post: [
        { accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(owner.checked, true);
  assert.equal(owner.reason, 'transfer_ix_owner_changed');

  const payerUnknown = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payerWallet: PAYER,
    fetchTransaction: async () => txWith({
      instructions: [{
        programId: TOKEN,
        parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, tokenAmount: { amount: '2000' } } },
      }],
      pre: [{ accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
    }),
  });
  assert.equal(payerUnknown.checked, false);
  assert.equal(payerUnknown.exit, 2);

  const payeeUnknown = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: DEST2 }),
    payee: OWNER,
    fetchTransaction: async () => txWith({
      instructions: [{
        programId: TOKEN,
        parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST2, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
      }],
      keys: [PAYER, SOURCE, DEST2, TOKEN],
      pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
      post: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } }],
    }),
  });
  assert.equal(payeeUnknown.exit, 2);
  assert.equal(payeeUnknown.checked, false);

  const malformed = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '02', fetchTransaction: async () => txWith(),
  });
  assert.equal(malformed.checked, true);
  assert.equal(malformed.valid, false);

  const emptySettled = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '', payerWallet: PAYER, payee: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(emptySettled.exit, 0);
  assert.equal(emptySettled.checked, true);
  assert.equal(emptySettled.valid, true);

  const badBalance = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(),
    fetchTransaction: async () => txWith({
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: 'nope' } },
      ],
    }),
  });
  assert.equal(badBalance.exit, 2);
  assert.equal(badBalance.checked, false);

  const authority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [
        {
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
        },
        { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: SOURCE } } },
      ],
    }),
  });
  assert.equal(authority.reason, 'transfer_ix_owner_changed');
  assert.equal(authority.checked, true);

  const rawAuthority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [
        {
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
        },
        { programId: TOKEN, accounts: [SOURCE], data: encodeBase58(Buffer.from([6, 2])) },
      ],
    }),
  });
  assert.equal(rawAuthority.reason, 'transfer_ix_owner_changed');
});

test('payer binding and receipt verdicts keep exact locator fields', async () => {
  assert.equal(payerCheckOutcome({ valid: true }), 'pass');
  assert.equal(payerCheckOutcome({ reason: 'transfer_ix_signed_not_chain_checked' }), 'unchecked');
  assert.equal(payerCheckOutcome({ reason: 'transfer_ix_inner_instructions_missing' }), 'unchecked');
  assert.equal(payerCheckOutcome({ reason: 'transfer_ix_mismatch' }), 'fail');

  const claims = receiptPayerClaimsFromEnvelope({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', settled_amount: null, asset: MINT, payee: OWNER, transfer_ix: locator() },
  });
  assert.equal(claims.payment.settled_amount, null);
  assert.equal(claims.payment.transfer_ix.amount, '2000');
  const numeric = receiptPayerClaimsFromEnvelope({
    payment: { ref: `solana:${SIG}`, settled_amount: 0, gross_amount: 2000 },
  });
  assert.equal(numeric.payment.settled_amount, '0');
  assert.equal(numeric.payment.gross_amount, '2000');

  const bad = await verifyPayerBinding({
    payment: { ref: `solana-devnet:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator({ top: -1 }) },
    caller_binding: { payer_wallet: PAYER },
  }, {});
  assert.equal(bad.checked, true);
  assert.equal(bad.valid, false);
  assert.equal(bad.rail, 'solana');
  assert.equal(bad.reason, 'transfer_ix_malformed');

  const key = syntheticIssuerKey('r2-surv');
  const history = historyFor(key);
  const jwks = { keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256' }] };
  const signed = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000b1', rowHash: 'b1'.repeat(32), loc: locator() });
  const offline = await withOffline(true, () => verifyReceipt(signed, { jwks, trustedKids: [key.kid], issuerHistory: history, offline: true }));
  assert.equal((offline.warnings || []).includes('transfer_ix_signed_not_chain_checked'), true);
  assert.notEqual(offline.overall, 'verified');

  const plain = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000b2', rowHash: 'b2'.repeat(32) });
  const plainOffline = await withOffline(true, () => verifyReceipt(plain, { jwks, trustedKids: [key.kid], issuerHistory: history, offline: true }));
  assert.equal((plainOffline.warnings || []).includes('transfer_ix_signed_not_chain_checked'), false);

  const unchecked = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000b3', rowHash: 'b3'.repeat(32), loc: locator() });
  const uncheckedResult = await verifyReceipt(unchecked, { issuerHistory: history });
  assert.equal(uncheckedResult.issuer_signature.valid, false);
  assert.equal((uncheckedResult.warnings || []).includes('transfer_ix_signed_not_chain_checked'), false);
  assert.equal((uncheckedResult.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const mismatched = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000b4', rowHash: 'b4'.repeat(32), loc: locator() });
  mismatched.payment = { ...mismatched.payment, transfer_ix: locator({ dest: DEST2 }) };
  const mismatchResult = await verifyReceipt(mismatched, { jwks, trustedKids: [key.kid], issuerHistory: history });
  assert.equal(mismatchResult.overall, 'failed');
  assert.equal((mismatchResult.errors || []).includes('transfer_ix_mismatch'), true);

  const shell = await verifyPublicShell({ public_attestation: {}, payment: 'nope' }, {});
  assert.notEqual(shell?.reason, 'transfer_ix_holder_only');
  const shellIx = await verifyPublicShell({ public_attestation: {}, payment: { transfer_ix: locator() } }, {});
  assert.equal(shellIx.reason, 'transfer_ix_holder_only');
  assert.equal(shellIx.exit_code, 1);

  const receiptPath = writeTemp('holder.json', mismatched);
  const historyPath = writeTemp('history.json', history);
  const checked = await checkReceiptInput(receiptPath, {
    offline: true,
    issuerHistoryBytes: JSON.stringify({ ...history, schema: 'chit402.issuer_history.v1' }),
    trustedKids: [key.kid],
  });
  assert.equal(checked.verdict.exit_code, 1, JSON.stringify(checked.verdict));
  assert.equal(typeof checked.verdict.reason, 'string');
  void historyPath;
});

test('CLI voucher combinations cover text, exit precedence, and capped file kinds', () => {
  const helpOnly = runCli(['--voucher-evidence', writeTemp('good.json', evidence([evmClaim()]))]);
  assert.equal(helpOnly.status, 0, helpOnly.stderr + helpOnly.stdout);

  const bad = writeTemp('bad.json', evidence([{ kind: 'nope' }]));
  const receipt = runCli([holderFixture, '--offline', '--voucher-evidence', bad]);
  assert.equal(receipt.status, 1);
  assert.equal(receipt.stdout.includes('INVALID'), true);
  assert.equal(receipt.stdout.includes('voucher_row_kind_invalid'), true);

  const uncheckedFile = writeTemp('nopay.json', evidence([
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
  const receiptUnchecked = runCli(['--json', '--voucher-evidence', uncheckedFile]);
  assert.equal(receiptUnchecked.status, 2);
  assert.equal(JSON.parse(receiptUnchecked.stdout).exit_code, 2);
  const receiptInvalid = runCli([holderFixture, '--json', '--voucher-evidence', bad]);
  assert.equal(receiptInvalid.status, 1);

  const good = writeTemp('good2.json', evidence([evmClaim()]));
  const onlineGood = runCli(['--json', '--voucher-evidence', good]);
  assert.equal(onlineGood.status, 0, onlineGood.stderr + onlineGood.stdout);
  assert.equal(JSON.parse(onlineGood.stdout).label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');

  const lineage = writeTemp('lineage.json', { schema: 'nope' });
  const combinedText = runCli(['--offline', '--voucher-evidence', good, '--lineage', lineage]);
  assert.equal(combinedText.status, 1);

  const invalidUtf = writeTemp('utf.json', Buffer.from([0xff, 0xfe, 0xfd]));
  const utf = runCli(['--offline', '--json', '--voucher-evidence', invalidUtf]);
  assert.equal(utf.status, 1);
  assert.equal(JSON.parse(utf.stdout).reason, 'voucher_unreadable');

  const bigLineage = writeTemp('big-lineage.json', 'x'.repeat(2 * 1024 * 1024 + 1));
  const lineageBig = runCli(['--offline', '--json', '--lineage', bigLineage]);
  assert.equal(JSON.parse(lineageBig.stdout).reason, 'lineage_input_limit_exceeded');
  assert.equal((lineageBig.stdout + lineageBig.stderr).includes('too large'), true);

  const missingLineage = runCli(['--offline', '--json', '--lineage', '/no/such/lineage.json']);
  assert.equal(JSON.parse(missingLineage.stdout).reason, 'unreadable');
  assert.equal(JSON.parse(missingLineage.stdout).message.includes('lineage file'), true);

  const missingHead = runCli(['--offline', '--json', '--lineage', lineage, '--signed-head', '/no/such/head.json']);
  assert.equal(JSON.parse(missingHead.stdout).message.includes('signed head file'), true);

  const bigHead = writeTemp('big-head.json', 'x'.repeat(128 * 1024 + 1));
  const headBig = runCli(['--offline', '--json', '--lineage', lineage, '--signed-head', bigHead]);
  assert.equal((headBig.stdout + headBig.stderr).includes('signed head file is too large'), true);

  const badHead = writeTemp('bad-head.json', Buffer.from([0xff, 0x00]));
  const headUtf = runCli(['--offline', '--json', '--lineage', lineage, '--signed-head', badHead]);
  assert.equal(JSON.parse(headUtf.stdout).reason, 'signature_invalid');

  const badLineageUtf = writeTemp('bad-lineage.json', Buffer.from([0xff, 0x00]));
  const lineageUtf = runCli(['--offline', '--json', '--lineage', badLineageUtf]);
  assert.equal(JSON.parse(lineageUtf.stdout).reason, 'invalid_lineage_bundle_schema');
});

test('voucher normalizer and offline evaluator cover party, ceiling, and parse edges', () => {
  assert.deepEqual(normalizeVoucherClaim(null), { ok: false, reason: 'voucher_malformed' });
  assert.deepEqual(normalizeVoucherClaim([]), { ok: false, reason: 'voucher_malformed' });
  assert.equal(normalizeVoucherClaim({ network: '' }).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', signed_max_claimable: '5000' }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, charged_cumulative_amount: '1',
  }).reason, 'voucher_charged_without_signed_max');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', charged_cumulative_amount: 1,
  }).reason, 'voucher_charged_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', charged_cumulative_amount: '5001',
  }).reason, 'voucher_charged_exceeds_signed_max');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', extra: { commitmentId: ':5000' },
  }).reason, 'voucher_commitment_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', extra: { commitmentId: `${EVM_CHANNEL}:` },
  }).reason, 'voucher_commitment_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', transaction: 'abc',
  }).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', transaction: 1,
  }).reason, 'voucher_transaction_forbidden');
  const payee = normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: 0, payee: EVM_RECIPIENT, payer: EVM_PAYER, asset: EVM_ASSET,
  });
  assert.equal(payee.ok, true);
  assert.equal(payee.key.signed_max_claimable, '0');
  assert.equal(payee.recipient, EVM_RECIPIENT);
  assert.equal(payee.payer, EVM_PAYER);
  assert.equal(payee.asset, EVM_ASSET);

  assert.equal(parseVoucherEvidenceText('{').ok, false);
  assert.equal(parseVoucherEvidenceText('{').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('{"a":1,"a":2}').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('x'.repeat(2 * 1024 * 1024 + 1)).reason, 'voucher_input_limit_exceeded');
  const parsed = parseVoucherEvidenceText(JSON.stringify(evidence([evmClaim()])));
  assert.equal(parsed.ok, true);

  const decreased = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000' }),
    evmClaim({ signed_max_claimable: '4000' }),
  ]));
  assert.equal(decreased.exit_code, 1);
  assert.equal(decreased.reason, 'voucher_cumulative_decreased');

  const chargedDrop = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '3000' }),
    evmClaim({ signed_max_claimable: '6000', charged_cumulative_amount: '2000' }),
  ]));
  assert.equal(chargedDrop.reason, 'voucher_cumulative_decreased');

  const party = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    evmClaim({ signed_max_claimable: '6000', recipient: EVM_PAYER }),
  ]));
  assert.equal(party.reason, 'voucher_channel_party_conflict');

  const sweepParty = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      recipient: EVM_PAYER, asset: EVM_ASSET,
    },
  ]));
  assert.equal(sweepParty.reason, 'voucher_channel_party_conflict');

  const missingSweep = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    { kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL, settled_delta: '2000' },
  ]));
  assert.equal(missingSweep.reason, 'voucher_sweep_malformed');

  const watermark = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '4000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '0', claimed_watermark_after: '1000',
    },
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '500', claimed_watermark_after: '1500',
    },
  ]));
  assert.equal(watermark.reason, 'voucher_sweep_watermark_mismatch');

  const sorted = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ channel_id: EVM_CHANNEL_B, signed_max_claimable: '1000' }),
    evmClaim({ channel_id: EVM_CHANNEL, signed_max_claimable: '1000' }),
  ]));
  assert.equal(sorted.channels[0].channel_id, EVM_CHANNEL);
  assert.equal(sorted.channels[1].channel_id, EVM_CHANNEL_B);
  assert.equal(sorted.voucher_pending_total, '2000');
});

test('online voucher sweeps reject each RPC and claim-window failure', async () => {
  const doc = evmSweepDoc();
  const base = evmPaidFetchers();
  const paid = await evaluateVoucherEvidence({ document: doc, offline: false, ...base });
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(paid.result, 'verified');

  const failedStatus = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), status: '0x0' }),
  });
  assert.equal(failedStatus.exit_code, 1);
  assert.equal(failedStatus.reason, 'voucher_sweep_tx_failed');

  const numericStatus = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), status: 1 }),
  });
  assert.equal(numericStatus.exit_code, 0, numericStatus.reason);

  const missingReceipt = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base, fetchEvmReceipt: async () => null,
  });
  assert.equal(missingReceipt.exit_code, 2);
  assert.equal(missingReceipt.result, 'could_not_check');

  const missingFinal = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base, fetchFinalizedBlock: async () => null,
  });
  assert.equal(missingFinal.reason, 'voucher_sweep_not_finalized');

  const badTo = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmTransaction: async () => ({ to: 'nope', input: (await base.fetchEvmTransaction()).input }),
  });
  assert.equal(badTo.exit_code, 2);

  const shortInput = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmTransaction: async () => ({ to: EVM_SETTLEMENT, input: '0x9db32a8f' }),
  });
  assert.equal(shortInput.exit_code, 1);
  assert.equal(shortInput.reason, 'voucher_sweep_mismatch');
  const tinyInput = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmTransaction: async () => ({ to: EVM_SETTLEMENT, input: '0x9db32a' }),
  });
  assert.equal(tinyInput.exit_code, 2);
  assert.equal(tinyInput.reason, 'voucher_sweep_not_finalized');

  const claimOnly = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmTransaction: async () => ({
      to: EVM_SETTLEMENT,
      input: `0xeeb9dbea${'00'.repeat(64)}`,
    }),
  });
  assert.equal(claimOnly.reason, 'voucher_sweep_claim_only');
  assert.equal(claimOnly.exit_code, 1);

  const wrongRecipient = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmTransaction: async () => ({
      to: EVM_SETTLEMENT,
      input: `0x9db32a8f${EVM_PAYER.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
    }),
  });
  assert.equal(wrongRecipient.reason, 'voucher_sweep_mismatch');

  const noLogs = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), logs: null }),
  });
  assert.equal(noLogs.exit_code, 2);

  const sameIndex = await evaluateVoucherEvidence({
    document: doc, offline: false, ...evmPaidFetchers({ blockNumber: '0x10', transactionIndex: '0x1' }),
  });
  assert.equal(sameIndex.exit_code, 1);
  assert.equal(sameIndex.reason, 'voucher_sweep_channel_mismatch');

  const laterIndex = await evaluateVoucherEvidence({
    document: doc, offline: false, ...evmPaidFetchers({ blockNumber: '0x10', transactionIndex: '0x0' }),
  });
  assert.equal(laterIndex.exit_code, 0, laterIndex.reason);

  const thrown = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmLogs: async () => { throw new Error('rpc'); },
  });
  assert.equal(thrown.exit_code, 2);
  assert.equal(thrown.reason, 'voucher_sweep_rpc_unavailable');

  const badPage = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base, fetchEvmLogs: async () => null,
  });
  assert.equal(badPage.exit_code, 2);

  const genesis = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), blockNumber: '0x0' }),
    fetchFinalizedBlock: async () => ({ number: '0x0' }),
    fetchEvmLogs: async () => [],
  });
  assert.equal(genesis.exit_code, 1);
  assert.equal(genesis.reason, 'voucher_sweep_channel_mismatch');
});

test('SVM voucher sweeps bind distribute transfers and reject malformed payouts', async () => {
  const doc = svmDoc();
  const paid = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(paid.exit_code, 0, paid.reason);

  const missing = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => null,
  });
  assert.equal(missing.exit_code, 2);
  assert.equal(missing.reason, 'voucher_sweep_not_finalized');

  const thrown = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => { throw new Error('rpc'); },
  });
  assert.equal(thrown.reason, 'voucher_sweep_rpc_unavailable');

  const failed = await evaluateVoucherEvidence({
    document: doc, offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ meta: { err: { err: 1 } } }),
  });
  assert.equal(failed.exit_code, 1);
  assert.equal(failed.reason, 'voucher_sweep_tx_failed');

  const noInner = svmPaidTx();
  delete noInner.meta.innerInstructions;
  const unchecked = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => noInner,
  });
  assert.equal(unchecked.exit_code, 2);

  const shortDistribute = svmPaidTx();
  shortDistribute.transaction.message.instructions[0].data = encodeBase58(Buffer.from([7, 1]));
  const malformed = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => shortDistribute,
  });
  assert.equal(malformed.exit_code, 1);
  assert.equal(malformed.reason, 'voucher_sweep_mismatch');

  const rawTransfer = svmPaidTx();
  rawTransfer.meta.innerInstructions[0].instructions = [{
    programId: TOKEN,
    accounts: [DEST, DEST2],
    data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
  }];
  const rawPaid = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => rawTransfer,
  });
  assert.equal(rawPaid.exit_code, 0, rawPaid.reason);

  const rawChecked = svmPaidTx();
  rawChecked.meta.innerInstructions[0].instructions = [{
    programId: TOKEN,
    accounts: [DEST, MINT, DEST2],
    data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])])),
  }];
  const checkedPaid = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => rawChecked,
  });
  assert.equal(checkedPaid.exit_code, 0, checkedPaid.reason);

  const ownerMismatch = svmPaidTx();
  ownerMismatch.meta.postTokenBalances[0].owner = PAYER;
  const owner = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => ownerMismatch,
  });
  assert.equal(owner.exit_code, 1);
  assert.equal(owner.reason, 'voucher_sweep_mismatch');

  const missingBalance = svmPaidTx();
  missingBalance.meta.postTokenBalances = [];
  const balance = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => missingBalance,
  });
  assert.equal(balance.exit_code, 2);
  assert.equal(balance.reason, 'voucher_sweep_not_finalized');

  const sweepNoParty = evidence([
    {
      kind: 'voucher_claim',
      network: SVM_NETWORK,
      extra: { commitmentId: `${SVM_CHANNEL}:2000` },
      payer: PAYER,
      recipient: OWNER,
      asset: MINT,
      transaction: '',
    },
    {
      kind: 'channel_sweep',
      network: SVM_NETWORK,
      channel_id: SVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: SIG,
    },
  ]);
  const inherited = await evaluateVoucherEvidence({
    document: sweepNoParty, offline: false, fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(inherited.exit_code, 0, inherited.reason);

  const badSig = evidence([
    svmDoc().rows[0],
    { ...svmDoc().rows[1], payout_tx: 'not-a-signature' },
  ]);
  const invalidTx = evaluateVoucherEvidenceOffline(badSig);
  assert.equal(invalidTx.reason, 'voucher_sweep_tx_invalid');
});

test('lineage rejects a bad locator, a conflicting transfer amount, and a mixed bare receipt', async () => {
  const key = syntheticIssuerKey('r2-surv-lineage');
  const history = historyFor(key);
  async function reportFor(receipts) {
    const hashes = receipts.map((receipt) => receipt.inclusion.leaf);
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
        task_id: receipts[0].task_id,
        book_ref: BOOK,
        payment_key: { chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', tx_ref: SIG, asset: MINT, payer: PAYER, auth_nonce: null },
      },
      child: {
        receipt_hash: hashes[1],
        task_id: receipts[1].task_id,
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
    return evaluateLineage({
      offline: true,
      history,
      bundle: {
        schema: 'x402.lineage_bundle.v1',
        bundle_version: 1,
        exported_at: '2024-06-01T00:00:00Z',
        root_receipt_hash: hashes[0],
        receipts: receipts.map((receipt, index) => ({ receipt, receipt_hash: hashes[index] })),
        edges: [{ ...body, row_hash: rowHash, signature: { alg: 'ES256', kid: key.kid, jws: `${input}.${sig.toString('base64url')}` } }],
        opaque_nodes: [],
      },
    });
  }

  const bad = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c1', rowHash: 'c1'.repeat(32), loc: locator({ top: -1 }) });
  const other = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c2', rowHash: 'c2'.repeat(32), loc: locator() });
  const badReport = await reportFor([bad, other]);
  assert.equal(badReport.result, 'invalid', JSON.stringify(badReport));

  const one = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c3', rowHash: 'c3'.repeat(32), loc: locator({ amount: '2000' }) });
  const two = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c4', rowHash: 'c4'.repeat(32), loc: locator({ amount: '1000' }), gross: '2000' });
  const conflict = await reportFor([one, two]);
  assert.equal(conflict.result, 'invalid', JSON.stringify(conflict));

  const bare = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000c5', rowHash: 'c5'.repeat(32) });
  const mixed = await reportFor([one, bare]);
  assert.equal(mixed.result, 'invalid', JSON.stringify(mixed));
  assert.equal(mixed.reason, 'lineage_payment_conflict');
});

test('solana finalized fetch returns null and rejects a non-object result', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200 });
    const missing = await fetchSolanaTransactionFinalized(SIG, 'http://127.0.0.1:9');
    assert.equal(missing, null);
    globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'nope' }), { status: 200 });
    await assert.rejects(() => fetchSolanaTransactionFinalized(SIG, 'http://127.0.0.1:9'), /not an object/);
  } finally {
    globalThis.fetch = original;
  }
});

test('failure results keep ok, checked, and valid false', async () => {
  for (const input of [null, [], { network: 'eip155:0' }, { network: 'eip155:8453' }]) {
    const got = normalizeVoucherClaim(input);
    assert.equal(got.ok, false);
    assert.equal(typeof got.reason, 'string');
  }
  const unread = parseVoucherEvidenceText('{');
  assert.equal(unread.ok, false);
  assert.equal(unread.reason, 'voucher_unreadable');
  const located = locateTransferInstruction(txWith(), locator({ top: 4 }));
  assert.equal(located.ok, false);
  assert.equal(located.exit, 1);
  const online = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ amount: '1' }),
    fetchTransaction: async () => txWith(),
  });
  assert.equal(online.checked, true);
  assert.equal(online.valid, false);
  assert.equal(online.exit, 1);
  const payer = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator({ amount: '1' }) },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => txWith() });
  assert.equal(payer.checked, true);
  assert.equal(payer.valid, false);
  assert.equal(String(payer.reason).startsWith('transfer_ix_'), true);
});

test('checkReceiptInput reports a locator failure only after the issuer signature verifies', async () => {
  const source = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  const key = syntheticIssuerKey();
  const payload = JSON.parse(Buffer.from(source.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  const resign = (claims) => {
    const receipt = JSON.parse(JSON.stringify(source));
    receipt.issuer_signature = {
      ...source.issuer_signature,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
      kid: key.kid,
      issuer_jwk: key.publicJwk,
    };
    delete receipt.verify_url;
    if (receipt.verification) delete receipt.verification.jwks_uri;
    receipt.payment = claims.payment;
    return receipt;
  };
  const badClaims = {
    ...payload,
    payment: { ...payload.payment, transfer_ix: locator() },
  };
  const badPath = writeTemp('v7-locator.json', resign(badClaims));
  const checked = await checkReceiptInput(badPath, {
    offline: true,
    trustedKids: [key.kid],
    checkPayer: false,
  });
  assert.equal(checked.verdict.exit_code, 1, JSON.stringify(checked.verdict));
  assert.equal(checked.verdict.reason, 'transfer_ix_not_solana');
  assert.equal(checked.verdict.checks.signature, 'pass');
  assert.equal(checked.verdict.checks.payment_binding, 'pass');

  const unsigned = resign(badClaims);
  delete unsigned.issuer_signature.issuer_jwk;
  const unchecked = await checkReceiptInput(writeTemp('v7-untrusted.json', unsigned), {
    offline: true,
    trustedKids: [key.kid],
    checkPayer: false,
  });
  assert.equal(unchecked.verdict.reason, 'key untrusted');
  assert.notEqual(unchecked.verdict.reason, 'transfer_ix_not_solana');
});
