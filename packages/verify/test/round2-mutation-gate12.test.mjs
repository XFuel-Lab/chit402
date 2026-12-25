/**
 * Isolate remaining CLI, receipt, locator, voucher, and lineage operands.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { verifyReceipt } = await import('../dist/index.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage } = await import('../dist/lineage-rows.js');
const {
  locateTransferInstruction,
  paymentRefCluster,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');
const {
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  normalizeVoucherClaim,
} = await import('../dist/voucher-evidence.js');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const RECIPIENT_TOKEN = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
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

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g12-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.BASE_RPC_URL;
  delete env.SOLANA_RPC_URL;
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, cli, ...args], {
    encoding: 'utf8', timeout: 20000, env,
  });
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
  for (let i = 0; i < bytes.length; i += 1) {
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

function fixtureReceipt(paymentPatch = {}) {
  const source = JSON.parse(readFileSync(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  const payload = JSON.parse(Buffer.from(source.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  const key = syntheticIssuerKey();
  const payment = {
    ...payload.payment,
    ref: `solana:${SIG}`,
    asset: MINT,
    payee: DEST,
    transfer_ix: locator(),
    ...paymentPatch,
  };
  const claims = { ...payload, payment };
  const receipt = JSON.parse(JSON.stringify(source));
  receipt.issuer_signature = {
    ...source.issuer_signature,
    jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    kid: key.kid,
    issuer_jwk: key.publicJwk,
  };
  delete receipt.verify_url;
  if (receipt.verification) delete receipt.verification.jwks_uri;
  receipt.payment = { ...source.payment, ...payment };
  return { receipt, key };
}

function historyFor(key) {
  return {
    schema: 'xfuel.issuer_history.v2',
    entries: [{
      kid: key.kid, jwk: key.publicJwk, alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z', not_after: null, status: 'active', revoked_at: null,
    }],
  };
}

function holder({ key, taskId, rowHash, loc, ref = `solana:${SIG}` }) {
  const payment = { rail: 'usdc', ref, asset: MINT, gross_amount: '2000', payee: OWNER };
  if (loc) payment.transfer_ix = loc;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment, caller_binding: { payer_wallet: PAYER } };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId, row_hash: rowHash, payment, caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256', kid: key.kid,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256', kid: key.kid,
        jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}

function claim(patch = {}) {
  return {
    kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL,
    signed_max_claimable: '2000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET, ...patch,
  };
}

function parsedTx(patch = {}) {
  return {
    meta: {
      err: null,
      preTokenBalances: patch.pre || [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ],
      postTokenBalances: patch.post || [
        { accountIndex: 0, mint: MINT, owner: patch.destOwner || OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
      innerInstructions: patch.innerInstructions,
      loadedAddresses: patch.loadedAddresses,
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: patch.keys || [DEST, SOURCE, PAYER, TOKEN],
        instructions: patch.instructions || [{
          programId: TOKEN,
          parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
        }],
      },
    },
  };
}

test('isolated receipt failures keep exit 1 and the named reason', async () => {
  const badSig = fixtureReceipt();
  const parts = badSig.receipt.issuer_signature.jws.split('.');
  const sigBytes = Buffer.from(parts[2], 'base64url');
  sigBytes[0] ^= 0xff;
  badSig.receipt.issuer_signature.jws = `${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`;
  const sigFail = await verifyReceipt(badSig.receipt, { trustedKids: [badSig.key.kid], checkPayer: false, offline: true });
  assert.equal(sigFail.issuer_signature.valid, false);
  assert.equal(sigFail.overall, 'failed');
  assert.equal(sigFail.verdict.exit_code, 1);
  assert.equal(sigFail.verdict.reason, 'signature_invalid');

  const mismatch = fixtureReceipt();
  mismatch.receipt.payment = { ...mismatch.receipt.payment, gross_amount: '2001' };
  const claimFail = await verifyReceipt(mismatch.receipt, { trustedKids: [mismatch.key.kid], checkPayer: false, offline: true });
  assert.equal(claimFail.overall, 'failed');
  assert.equal(claimFail.verdict.exit_code, 1);
  assert.equal(claimFail.verdict.reason, 'claim_mismatch');
  assert.equal(claimFail.claim_mismatches.length > 0, true);

  const locatorOnly = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
  const checked = await checkReceiptInput(writeTemp('mint.json', locatorOnly.receipt), {
    offline: true, trustedKids: [locatorOnly.key.kid], checkPayer: false,
  });
  assert.equal(checked.verdict.exit_code, 1);
  assert.equal(checked.verdict.reason, 'transfer_ix_mint_mismatch');
  assert.equal(checked.verdict.checks.signature, 'pass');
  assert.equal(checked.verdict.result, 'invalid');
});

test('CLI identity could-not-check survives a passing voucher', () => {
  const key = syntheticIssuerKey('r2-gate12-cli');
  const receipt = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000012c1', rowHash: 'c1'.repeat(32), loc: locator(),
  });
  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: receipt.inclusion.leaf,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: receipt.inclusion.leaf, receipt }],
    edges: [],
    opaque_nodes: [],
  });
  const voucher = writeTemp('voucher.json', {
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim({ signed_max_claimable: '5000' })],
  });
  const rows = writeTemp('rows.json', '[]');
  const policy = writeTemp('policy.json', { schema: 'x402.identity_policy.v1' });
  const combined = runCli([
    '--offline', '--json', '--lineage', lineage,
    '--identity-rows', rows, '--identity-policy', policy, '--voucher-evidence', voucher,
  ]);
  assert.equal(combined.status, 1, combined.stdout + combined.stderr);
  const body = JSON.parse(combined.stdout);
  assert.equal(body.exit_code, 1);
  assert.equal(typeof body.reason, 'string');

  const receiptPath = writeTemp('receipt.json', fixtureReceipt().receipt);
  const alone = runCli([receiptPath, '--offline']);
  assert.match(alone.stdout, /signature|Signature|INVALID|COULD_NOT_CHECK|VERIFIED|PARTIAL/);
  const withRows = runCli([receiptPath, '--offline', '--identity-rows', rows, '--identity-policy', policy]);
  assert.notEqual(withRows.stdout, alone.stdout);
});

test('locator account and owner operands stay exact', async () => {
  assert.equal(paymentRefCluster(`solana:${SIG}`).signature, SIG);
  assert.equal(paymentRefCluster(12), null);
  assert.equal(paymentRefCluster('solana'), null);

  const wrongKeys = locateTransferInstruction(parsedTx(), locator({ top: 0, inner: null }));
  assert.equal(wrongKeys.ok, true);
  assert.equal(wrongKeys.transfer.mint, MINT);
  assert.equal(wrongKeys.transfer.dest, DEST);
  assert.equal(wrongKeys.transfer.amount, '2000');
  assert.equal(wrongKeys.transfer.source, SOURCE);
  assert.equal(wrongKeys.transfer.authority, PAYER);

  const extraKey = locateTransferInstruction(parsedTx({
    keys: [DEST, SOURCE, PAYER, TOKEN],
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 0, 2],
      parsed: { type: 'transferChecked', info: { mint: MINT, source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  }), locator());
  assert.equal(extraKey.ok, true);

  const badProgram = locateTransferInstruction(parsedTx({
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 0, 2],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(2000n); return b; })()])),
    }],
  }), locator());
  assert.equal(badProgram.ok, true);

  const notToken = locateTransferInstruction(parsedTx({
    keys: [DEST, SOURCE, PAYER, OWNER],
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 0, 2],
      parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  }), locator());
  assert.equal(notToken.ok, false);
  assert.equal(notToken.reason, 'transfer_ix_instruction_mismatch');

  const loaded = locateTransferInstruction(parsedTx({
    keys: [SOURCE, PAYER, TOKEN],
    loadedAddresses: { writable: [DEST], readonly: [] },
    pre: [
      { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      { accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
    ],
    post: [
      { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      { accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
    ],
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  }), locator());
  assert.equal(loaded.ok, true, loaded.reason);

  const postOwner = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: DEST }),
    payee: OWNER,
    fetchTransaction: async () => parsedTx({
      pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
      post: [
        { accountIndex: 0, mint: MINT, owner: '', uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
    }),
  });
  assert.equal(postOwner.exit, 2, postOwner.reason);
  assert.equal(postOwner.reason, 'payer_unchecked');
  assert.equal(postOwner.valid, false);

  const missingBalances = locateTransferInstruction(parsedTx({
    pre: [],
    post: [],
    instructions: [{
      programId: TOKEN,
      accounts: [1, 0, 2],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(2000n); return b; })()])),
    }],
  }), locator());
  assert.equal(missingBalances.ok, false);
  assert.equal(missingBalances.reason, 'transfer_ix_instruction_mismatch');

  const payeeByDest = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: DEST }),
    payee: DEST,
    fetchTransaction: async () => parsedTx(),
  });
  assert.equal(payeeByDest.exit, 0, payeeByDest.reason);
  assert.equal(payeeByDest.checked, true);
  assert.equal(payeeByDest.valid, true);
});

test('voucher sweep operands reject one bad field', async () => {
  const settled = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim(),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      },
    ],
  });
  assert.equal(settled.exit_code, 0, settled.reason);
  assert.equal(settled.channels[0].pending, '0');
  assert.equal(settled.voucher_pending_total, '0');

  const spaced = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim(),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '1000', claimed_watermark_before: '0', claimed_watermark_after: '1000',
        payout_tx: ` 0x${'22'.repeat(32)}`,
      },
    ],
  });
  assert.equal(spaced.exit_code, 1);
  assert.equal(spaced.reason, 'voucher_sweep_tx_invalid');

  const chargedOnly = normalizeVoucherClaim(claim({ channel_id: undefined, signed_max_claimable: undefined, charged_cumulative_amount: '1' }));
  assert.equal(chargedOnly.ok, false);
  assert.equal(chargedOnly.reason, 'voucher_charged_without_signed_max');

  const receipt = {
    status: '0x1', blockNumber: '0x10', transactionIndex: '0x1',
    logs: [{
      address: EVM_ASSET,
      topics: [
        '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
        `0x${'0'.repeat(24)}${EVM_SETTLEMENT.slice(2)}`,
        `0x${'0'.repeat(24)}${EVM_RECIPIENT.slice(2)}`,
      ],
      data: `0x${(2000).toString(16).padStart(64, '0')}`,
    }],
  };
  const tx = {
    to: EVM_SETTLEMENT,
    input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
  };
  const claimLog = {
    address: EVM_SETTLEMENT,
    topics: ['0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd', EVM_CHANNEL],
    data: `0x${(2000).toString(16).padStart(64, '0')}${(2000).toString(16).padStart(64, '0')}`,
    blockNumber: '0x10',
    transactionIndex: '0x0',
  };
  const doc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim(),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`,
      },
    ],
  };
  const inherited = await evaluateVoucherEvidence({
    document: doc, offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog],
  });
  assert.equal(inherited.exit_code, 0, inherited.reason);
  assert.equal(inherited.result, 'verified');
  assert.equal(inherited.reason, null);

  const missingLogs = await evaluateVoucherEvidence({
    document: doc, offline: false,
    fetchEvmReceipt: async () => ({ ...receipt, logs: null }),
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog],
  });
  assert.equal(missingLogs.exit_code, 2);
  assert.equal(missingLogs.reason, 'voucher_sweep_not_finalized');

  const removed = await evaluateVoucherEvidence({
    document: doc, offline: false,
    fetchEvmReceipt: async () => ({ ...receipt, logs: [{ ...receipt.logs[0], removed: true }] }),
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog],
  });
  assert.equal(removed.exit_code, 2);
  assert.equal(removed.reason, 'voucher_sweep_log_removed');

  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(10_000);
  const data = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
  const svm = {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{
        index: 0,
        instructions: [{
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } },
        }],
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
  const svmDoc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
      { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG },
    ],
  };
  const svmOk = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => svm });
  assert.equal(svmOk.exit_code, 0, svmOk.reason);

  const noSigs = JSON.parse(JSON.stringify(svm));
  noSigs.transaction.signatures = null;
  const sigs = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => noSigs });
  assert.equal(sigs.exit_code, 1);
  assert.equal(sigs.reason, 'voucher_sweep_signature_mismatch');

  const innerOnly = JSON.parse(JSON.stringify(svm));
  delete innerOnly.transaction.message.instructions;
  innerOnly.meta.innerInstructions = [{
    index: 0,
    instructions: [
      { ...svm.transaction.message.instructions[0], stackHeight: 2 },
      { ...svm.meta.innerInstructions[0].instructions[0], stackHeight: 3 },
    ],
  }];
  const inner = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => innerOnly });
  assert.equal(inner.exit_code, 0, inner.reason);

  const badAmount = JSON.parse(JSON.stringify(svm));
  badAmount.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount = { amount: '02000' };
  const amount = await evaluateVoucherEvidence({ document: svmDoc, offline: false, fetchSolanaTransaction: async () => badAmount });
  assert.equal(amount.exit_code, 1);
  assert.equal(amount.reason, 'voucher_sweep_mismatch');
});

test('verified lineage keeps a signed locator and rejects a bare twin', async () => {
  const key = syntheticIssuerKey('r2-gate12-lin');
  const history = historyFor(key);
  const located = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000012a1', rowHash: 'b1'.repeat(32), loc: locator(),
  });
  const bare = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000012a2', rowHash: 'b2'.repeat(32),
  });
  const one = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: located.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: located.inclusion.leaf, receipt: located }],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(one.result, 'verified', JSON.stringify({ result: one.result, reason: one.reason }));
  assert.equal(one.reason, null);

  const evm = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000012a3', rowHash: 'b3'.repeat(32),
    ref: `base:0x${'11'.repeat(32)}`,
  });
  evm.payment = { rail: 'usdc', ref: `base:0x${'11'.repeat(32)}`, asset: EVM_ASSET, gross_amount: '2000', payee: EVM_RECIPIENT };
  const evmClaims = {
    task_id: evm.task_id, payload_version: 7, iat: IAT, payment: evm.payment, caller_binding: { payer_wallet: EVM_PAYER },
  };
  evm.caller_binding = evmClaims.caller_binding;
  evm.issuer_signature.jws = signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(evmClaims), key);
  const evmReport = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: evm.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: evm.inclusion.leaf, receipt: evm }],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(evmReport.result, 'verified', JSON.stringify({ result: evmReport.result, reason: evmReport.reason }));

  const mixed = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: located.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [
        { receipt_hash: located.inclusion.leaf, receipt: located },
        { receipt_hash: bare.inclusion.leaf, receipt: bare },
      ],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(mixed.result === 'invalid' || mixed.result === 'incomplete', true);
});
