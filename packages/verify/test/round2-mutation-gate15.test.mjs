/**
 * Receipt-scoped CLI flags and remaining voucher, locator, and lineage operands.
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
const { locateTransferInstruction, paymentRefCluster } = await import('../dist/solana-transfer-ix.js');
const {
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  normalizeVoucherClaim,
  parseVoucherEvidenceText,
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
const EVM_CLAIMED_TOPIC = '0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-g15-'));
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

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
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

function claim(patch = {}) {
  return {
    kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL,
    signed_max_claimable: '5000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET, ...patch,
  };
}

function sweep(patch = {}) {
  return {
    kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
    settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
    payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_RECIPIENT, asset: EVM_ASSET, ...patch,
  };
}

function evidence(rows) {
  return { schema: 'chit402.voucher_evidence.v1', rows };
}

function padAddr(addr) {
  return addr.replace(/^0x/, '').toLowerCase().padStart(64, '0');
}

function settleInput() {
  return `0x9db32a8f${padAddr(EVM_RECIPIENT)}${padAddr(EVM_ASSET)}`;
}

function transferLog(amount) {
  return {
    address: EVM_ASSET,
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${padAddr(EVM_SETTLEMENT)}`, `0x${padAddr(EVM_RECIPIENT)}`],
    data: `0x${BigInt(amount).toString(16).padStart(64, '0')}`,
  };
}

function channelLog() {
  const word = (value) => BigInt(value).toString(16).padStart(64, '0');
  return {
    address: EVM_SETTLEMENT,
    topics: [EVM_CLAIMED_TOPIC, EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${word(2000)}${word(2000)}`,
    blockNumber: '0xf',
    transactionIndex: '0x0',
  };
}

function fixtureReceipt(paymentPatch = {}) {
  const source = JSON.parse(readFileSync(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  const payload = JSON.parse(Buffer.from(source.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  const key = syntheticIssuerKey();
  const payment = { ...payload.payment, ref: `solana:${SIG}`, asset: MINT, payee: DEST, transfer_ix: locator(), ...paymentPatch };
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

function holder({ key, taskId, rowHash, loc, ref = `solana:${SIG}`, paymentPatch = {} }) {
  const payment = { rail: 'usdc', ref, asset: MINT, gross_amount: '2000', payee: OWNER, ...paymentPatch };
  if (loc) payment.transfer_ix = loc;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment, caller_binding: { payer_wallet: PAYER } };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId,
    row_hash: rowHash,
    payment,
    caller_binding: claims.caller_binding,
    issuer_signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key) },
    book_chain: { row_hash: rowHash, issuer_signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key) } },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}

function historyFor(key) {
  return {
    schema: 'xfuel.issuer_history.v2',
    entries: [{ kid: key.kid, jwk: key.publicJwk, alg: 'ES256', not_before: '2020-01-01T00:00:00Z', not_after: null, status: 'active', revoked_at: null }],
  };
}

test('receipt CLI keeps identity, policy, and lineage when each flag is alone', () => {
  const receiptPath = writeTemp('receipt.json', fixtureReceipt().receipt);
  const alone = runCli([receiptPath, '--offline']);
  const rows = writeTemp('rows.json', []);
  const policy = writeTemp('policy.json', { schema: 'chit402.identity_policy.v1' });
  const rowsOnly = runCli([receiptPath, '--offline', '--identity-rows', rows]);
  assert.notEqual(rowsOnly.stdout, alone.stdout);
  assert.match(rowsOnly.stdout, /Identity/);
  const policyOnly = runCli([receiptPath, '--offline', '--identity-policy', policy]);
  assert.notEqual(policyOnly.stdout, alone.stdout);
  assert.match(policyOnly.stdout, /policy|Identity|identity/);

  const key = syntheticIssuerKey('g15-cli-lineage');
  const receipt = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000e001', rowHash: 'e1'.repeat(32), loc: locator() });
  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: receipt.inclusion.leaf,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: receipt.inclusion.leaf, receipt }],
    edges: [],
    opaque_nodes: [],
  });
  const history = writeTemp('history.json', historyFor(key));
  const receiptFile = writeTemp('holder.json', receipt);
  const withLineage = runCli([receiptFile, '--offline', '--json', '--issuer-history', history, '--lineage', lineage]);
  const body = JSON.parse(withLineage.stdout);
  assert.equal(typeof body.lineage?.result, 'string', withLineage.stdout + withLineage.stderr);
  assert.notEqual(body.lineage.result, undefined);
});

test('unchecked or invalid signatures do not take a transfer_ix failure reason', async () => {
  const badMint = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
  const checked = await checkReceiptInput(writeTemp('mint.json', badMint.receipt), {
    offline: true, trustedKids: [badMint.key.kid], checkPayer: false,
  });
  assert.equal(checked.verdict.reason, 'transfer_ix_mint_mismatch');
  assert.equal(checked.verdict.exit_code, 1);

  const unsignedTrust = await checkReceiptInput(writeTemp('untrusted.json', badMint.receipt), {
    offline: true, trustedKids: [], checkPayer: false,
  });
  assert.equal(unsignedTrust.verdict.reason, 'key untrusted');
  assert.equal(unsignedTrust.verdict.exit_code, 1);
  assert.notEqual(unsignedTrust.verdict.reason, 'transfer_ix_mint_mismatch');

  const broken = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
  const parts = broken.receipt.issuer_signature.jws.split('.');
  const sigBytes = Buffer.from(parts[2], 'base64url');
  sigBytes[0] ^= 0xff;
  broken.receipt.issuer_signature.jws = `${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`;
  const verified = await verifyReceipt(broken.receipt, { trustedKids: [broken.key.kid], checkPayer: false, offline: true });
  assert.equal(verified.issuer_signature.valid, false);
  assert.equal(verified.errors.some((err) => String(err).startsWith('transfer_ix_')), false);
  const checkedBroken = await checkReceiptInput(writeTemp('broken.json', broken.receipt), {
    offline: true, trustedKids: [broken.key.kid], checkPayer: false,
  });
  assert.equal(checkedBroken.verdict.reason, 'signature_invalid');
  assert.equal(checkedBroken.verdict.exit_code, 1);
});

test('voucher normalizer and offline rows reject each missing operand', async () => {
  assert.equal(normalizeVoucherClaim({ network: 8453, channel_id: EVM_CHANNEL, signed_max_claimable: '1', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET }).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim({ network: '', channel_id: EVM_CHANNEL, signed_max_claimable: '1', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET }).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL, payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', signed_max_claimable: '1', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, charged_cumulative_amount: '1', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
  }).reason, 'voucher_charged_without_signed_max');

  const missingSweepPayer = sweep();
  delete missingSweepPayer.recipient;
  delete missingSweepPayer.asset;
  const claimNoRecipient = claim();
  delete claimNoRecipient.recipient;
  assert.equal(evaluateVoucherEvidenceOffline(evidence([claimNoRecipient, sweep()])).reason, 'voucher_party_invalid');

  const sweepNoPayer = sweep({ payer: undefined });
  const claimNoPayer = claim();
  delete claimNoPayer.payer;
  assert.equal(evaluateVoucherEvidenceOffline(evidence([claimNoPayer])).reason, 'voucher_party_invalid');
  assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep({ recipient: 'nope' })])).reason, 'voucher_party_invalid');
  assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep({ asset: 'nope' })])).reason, 'voucher_party_invalid');
  assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep({ payer: 'nope' })])).reason, 'voucher_party_invalid');
  assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep()])).reason, null);

  assert.equal(parseVoucherEvidenceText('{"schema":"chit402.voucher_evidence.v1","rows":[],"note":"\uD800"}').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('{"a":1,"a":2}').reason, 'voucher_unreadable');

  const pendingEqual = evaluateVoucherEvidenceOffline(evidence([
    claim({ signed_max_claimable: '2000' }),
    sweep({ settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000' }),
  ]));
  assert.equal(pendingEqual.exit_code, 0);
  assert.equal(pendingEqual.channels[0].pending, '0');
  assert.equal(pendingEqual.voucher_pending_total, '0');

  const onlineMissingParty = await evaluateVoucherEvidence({
    document: evidence([claim({ signed_max_claimable: '2000' }), sweep({ recipient: undefined })]),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x20' }),
    fetchEvmLogs: async () => [channelLog()],
  });
  assert.equal(onlineMissingParty.exit_code, 0);

  const missingReceiptBlock = await evaluateVoucherEvidence({
    document: evidence([claim({ signed_max_claimable: '2000' }), sweep()]),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x20' }),
    fetchEvmLogs: async () => [channelLog()],
  });
  assert.equal(missingReceiptBlock.exit_code, 2);
  assert.equal(missingReceiptBlock.reason, 'voucher_sweep_not_finalized');

  const missingFinalized = await evaluateVoucherEvidence({
    document: evidence([claim({ signed_max_claimable: '2000' }), sweep()]),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({}),
    fetchEvmLogs: async () => [channelLog()],
  });
  assert.equal(missingFinalized.reason, 'voucher_sweep_not_finalized');

  const badTopic = await evaluateVoucherEvidence({
    document: evidence([claim({ signed_max_claimable: '2000' }), sweep()]),
    offline: false,
    fetchEvmReceipt: async () => ({
      status: '0x1',
      blockNumber: '0x10',
      transactionIndex: '0x1',
      logs: [{ ...transferLog(2000), topics: [12, `0x${padAddr(EVM_SETTLEMENT)}`, `0x${padAddr(EVM_RECIPIENT)}`] }],
    }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x20' }),
    fetchEvmLogs: async () => [channelLog()],
  });
  assert.equal(badTopic.exit_code, 1);
  assert.equal(badTopic.reason, 'voucher_sweep_mismatch');
});

test('SVM sweep rejects a missing channel token and a non-canonical transfer amount', async () => {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(10000);
  const distData = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
  const svmTx = (patch = {}) => ({
    meta: {
      err: null,
      preTokenBalances: patch.pre === undefined ? [null, { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }] : patch.pre,
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{ index: 0, instructions: patch.innerIxs || [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: patch.amount || '2000' } } } }] }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, DEST, TOKEN, CHANNELS],
        instructions: [{
          programId: CHANNELS,
          accounts: patch.accounts || [DEST, PAYER, PAYER, patch.channelToken === undefined ? DEST : patch.channelToken, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN],
          data: distData,
        }],
      },
    },
  });
  const doc = evidence([
    { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
    { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT },
  ]);
  const paid = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => svmTx() });
  assert.equal(paid.exit_code, 0, paid.reason);
  const missingToken = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => svmTx({ channelToken: '' }),
  });
  assert.equal(missingToken.exit_code, 1);
  assert.equal(missingToken.reason, 'voucher_sweep_channel_mismatch');
  const badAmount = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => svmTx({ amount: '02000' }),
  });
  assert.equal(badAmount.exit_code, 1);
  assert.equal(badAmount.reason, 'voucher_sweep_mismatch');
  const shortCredit = await evaluateVoucherEvidence({
    document: doc, offline: false, fetchSolanaTransaction: async () => svmTx({ amount: '1999' }),
  });
  assert.equal(shortCredit.reason, 'voucher_sweep_mismatch');
});

test('locator and lineage keep each failed operand observable', async () => {
  assert.equal(paymentRefCluster(`solana:${SIG}\n`), null);
  assert.equal(paymentRefCluster(`solana:${SIG}\t`), null);
  const located = locateTransferInstruction({
    meta: {
      err: null,
      preTokenBalances: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ],
      postTokenBalances: [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [DEST, SOURCE, PAYER, TOKEN],
        instructions: [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { source: SOURCE, destination: DEST, mint: 12, authority: PAYER, amount: '2000' } } }],
      },
    },
  }, locator());
  assert.equal(located.ok, true);
  assert.equal(located.transfer.mint, MINT);

  const key = syntheticIssuerKey('g15-lineage');
  const history = historyFor(key);
  const line = async (receipt) => evaluateLineage({
    offline: true,
    history,
    trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      root_receipt_hash: receipt.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: receipt.inclusion.leaf, receipt }],
      edges: [],
      opaque_nodes: [],
    },
  });
  const good = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000e101', rowHash: 'f1'.repeat(32), loc: locator() });
  const goodReport = await line(good);
  assert.equal(goodReport.result, 'verified', goodReport.reason);
  assert.equal(goodReport.reason, null);
  assert.equal(goodReport.spend_by_asset[0].receipt_count, 1);
  assert.equal(goodReport.spend_by_asset[0].total_gross_atomic, '2000');

  const badAsset = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-00000000e102', rowHash: 'f2'.repeat(32), loc: locator(), paymentPatch: { asset: 'not-a-mint' },
  });
  const badAssetReport = await line(badAsset);
  assert.equal(badAssetReport.result, 'invalid');

  const notSol = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-00000000e103', rowHash: 'f3'.repeat(32), loc: locator(), ref: 'eip155:8453:0xabc',
  });
  const notSolReport = await line(notSol);
  assert.equal(notSolReport.result, 'invalid');
});

test('inner distribute without stack height does not credit a later transfer', async () => {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(10000);
  const distData = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
  const transfer = (stackHeight) => ({
    programId: TOKEN,
    ...(stackHeight === undefined ? {} : { stackHeight }),
    parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } },
  });
  const distribute = (stackHeight) => ({
    programId: CHANNELS,
    ...(stackHeight === undefined ? {} : { stackHeight }),
    accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN],
    data: distData,
  });
  const tx = (instructions) => ({
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{ index: 0, instructions }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, DEST, TOKEN, CHANNELS],
        instructions: [{ programId: TOKEN, data: encodeBase58(Buffer.from([1])) }],
      },
    },
  });
  const doc = evidence([
    { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
    { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT },
  ]);
  const run = (instructions) => evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchSolanaTransaction: async () => tx(instructions),
  });

  const nested = await run([distribute(2), transfer(3)]);
  assert.equal(nested.exit_code, 0, nested.reason);
  assert.equal(nested.result, 'verified');

  const missingParent = await run([distribute(), transfer(3)]);
  assert.equal(missingParent.exit_code, 2);
  assert.equal(missingParent.reason, 'voucher_sweep_not_finalized');
  assert.equal(missingParent.result, 'could_not_check');

  const missingChild = await run([distribute(2), transfer()]);
  assert.equal(missingChild.exit_code, 2);
  assert.equal(missingChild.reason, 'voucher_sweep_not_finalized');
  assert.equal(missingChild.result, 'could_not_check');

  const missingBoth = await run([distribute(), transfer()]);
  assert.equal(missingBoth.exit_code, 2);
  assert.equal(missingBoth.reason, 'voucher_sweep_not_finalized');
  assert.equal(missingBoth.result, 'could_not_check');

  const siblingOnly = await run([
    distribute(2),
    { programId: TOKEN, stackHeight: 3, parsed: { type: 'transferChecked', info: { source: DEST, destination: PAYER, mint: MINT, tokenAmount: { amount: '1' } } } },
    transfer(2),
  ]);
  assert.equal(siblingOnly.exit_code, 1);
  assert.equal(siblingOnly.reason, 'voucher_sweep_mismatch');
});
