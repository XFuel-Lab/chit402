/**
 * Index-zero, equality, and isolated-operand cases for remaining delta mutants.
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

const { receiptLeafHash } = await import('../dist/eip712.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const { locateTransferInstruction, verifySolanaTransferIxOnline } = await import('../dist/solana-transfer-ix.js');
const { evaluateVoucherEvidence, evaluateVoucherEvidenceOffline, normalizeVoucherClaim } = await import('../dist/voucher-evidence.js');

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
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const RECIPIENT_TOKEN = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g4-'));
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

function holder(key, taskId, rowHash, loc) {
  const payment = { rail: 'usdc', ref: `solana:${SIG}`, asset: MINT, gross_amount: '2000', payee: OWNER, transfer_ix: loc };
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

function zeroIndexTx() {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(2000n);
  return {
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
        instructions: [{
          programIdIndex: 3,
          accounts: [1, 0, 2],
          data: encodeBase58(Buffer.concat([Buffer.from([3]), amount])),
        }],
      },
    },
  };
}

test('account index zero, amount zero, and one-character fields stay accepted', async () => {
  const located = locateTransferInstruction(zeroIndexTx(), locator());
  assert.equal(located.ok, true, located.reason);
  assert.equal(located.transfer.dest, DEST);
  assert.equal(located.transfer.source, SOURCE);
  assert.equal(located.transfer.authority, PAYER);
  assert.equal(located.transfer.amount, '2000');

  const online = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payerWallet: PAYER,
    payee: OWNER,
    fetchTransaction: async () => zeroIndexTx(),
  });
  assert.equal(online.exit, 0, online.reason);
  assert.equal(online.credited, '2000');
  assert.equal(online.instructionAmount, '2000');

  const locateFail = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 4 }),
    settledAmount: '2000',
    fetchTransaction: async () => zeroIndexTx(),
  });
  assert.equal(locateFail.checked, true);
  assert.equal(locateFail.valid, false);
  assert.equal(locateFail.exit, 1);
  assert.equal(locateFail.reason, 'transfer_ix_instruction_mismatch');

  const destFail = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: SOURCE }),
    settledAmount: '2000',
    fetchTransaction: async () => zeroIndexTx(),
  });
  assert.equal(destFail.checked, true);
  assert.equal(destFail.valid, false);
  assert.equal(destFail.exit, 1);
  assert.equal(destFail.reason, 'transfer_ix_instruction_mismatch');

  const payeeUnknown = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payee: PAYER,
    fetchTransaction: async () => {
      const tx = zeroIndexTx();
      tx.meta.preTokenBalances = [
        { accountIndex: 0, mint: MINT, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ];
      tx.meta.postTokenBalances = [
        { accountIndex: 0, mint: MINT, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ];
      return tx;
    },
  });
  assert.equal(payeeUnknown.checked, false);
  assert.equal(payeeUnknown.valid, false);
  assert.equal(payeeUnknown.exit, 2);
  assert.equal(payeeUnknown.reason, 'payer_unchecked');

  const zeroAmount = Buffer.alloc(8);
  const zeroTx = zeroIndexTx();
  zeroTx.transaction.message.instructions[0].data = encodeBase58(Buffer.concat([Buffer.from([3]), zeroAmount]));
  zeroTx.meta.postTokenBalances[0].uiTokenAmount.amount = '0';
  const zero = locateTransferInstruction(zeroTx, locator({ amount: '0' }));
  assert.equal(zero.ok, true, zero.reason);
  assert.equal(zero.transfer.amount, '0');

  const named = zeroIndexTx();
  named.transaction.message.instructions[0] = {
    programId: TOKEN,
    parsed: {
      type: 'transferChecked',
      info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: 0 }, authority: PAYER },
    },
  };
  const namedZero = locateTransferInstruction(named, locator({ amount: '0' }));
  assert.equal(namedZero.ok, true, namedZero.reason);
  assert.equal(namedZero.transfer.amount, '0');
});

test('check-input names a verified locator failure and the offline locator print', async () => {
  const key = syntheticIssuerKey('r2-gate4');
  const history = signedHistory(key);
  const source = JSON.parse(readFileSync(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  const fixtureKey = syntheticIssuerKey();
  const payload = JSON.parse(Buffer.from(source.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  const badClaims = { ...payload, payment: { ...payload.payment, transfer_ix: locator({ mint: DEST }) } };
  const bad = JSON.parse(JSON.stringify(source));
  bad.issuer_signature = {
    ...source.issuer_signature,
    jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: fixtureKey.kid }, JSON.stringify(badClaims), fixtureKey),
    kid: fixtureKey.kid,
    issuer_jwk: fixtureKey.publicJwk,
  };
  delete bad.verify_url;
  if (bad.verification) delete bad.verification.jwks_uri;
  bad.payment = badClaims.payment;
  const checked = await checkReceiptInput(writeTemp('bad-mint.json', bad), {
    offline: true, trustedKids: [fixtureKey.kid], checkPayer: false,
  });
  assert.equal(checked.verdict.exit_code, 1);
  assert.equal(checked.verdict.reason, 'transfer_ix_not_solana');
  assert.equal(checked.verdict.result, 'invalid');

  const good = holder(key, 'xfuel-00000000-0000-4000-8000-0000000004a2', 'c2'.repeat(32), locator());
  const printed = await checkReceiptInput(writeTemp('good-ix.json', good), {
    offline: true, trustedKids: [key.kid], checkPayer: true, issuerHistory: history,
  });
  assert.equal(printed.verdict.prints.includes('transfer_ix_signed_not_chain_checked'), true);
  assert.equal(printed.verdict.checks.signature, 'pass');
});

test('CLI exit precedence isolates lineage and voucher failures', () => {
  const good = writeTemp('good.json', {
    schema: 'chit402.voucher_evidence.v1',
    rows: [{
      kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      signed_max_claimable: '5000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
    }],
  });
  const badVoucher = writeTemp('bad-voucher.json', { schema: 'nope', rows: [] });
  const openVoucher = writeTemp('open-voucher.json', {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      {
        kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        signed_max_claimable: '2000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
      },
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
      },
    ],
  });
  const lineageBad = writeTemp('lineage-bad.json', { schema: 'nope' });
  const lineageOpen = writeTemp('lineage-open.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: '11'.repeat(32),
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [],
    edges: [],
    opaque_nodes: [],
  });

  const lineageInvalid = runCli(['--offline', '--json', '--lineage', lineageBad, '--voucher-evidence', good]);
  assert.equal(lineageInvalid.status, 1, lineageInvalid.stdout + lineageInvalid.stderr);
  assert.equal(JSON.parse(lineageInvalid.stdout).exit_code, 1);

  const lineageIncomplete = runCli(['--offline', '--json', '--lineage', lineageOpen, '--voucher-evidence', good]);
  assert.equal(lineageIncomplete.status, 2, lineageIncomplete.stdout + lineageIncomplete.stderr);
  assert.equal(JSON.parse(lineageIncomplete.stdout).exit_code, 2);
  assert.equal(JSON.parse(lineageIncomplete.stdout).voucher_pending_total, '5000');

  const voucherInvalid = runCli(['--offline', '--json', '--lineage', lineageOpen, '--voucher-evidence', badVoucher]);
  assert.equal(voucherInvalid.status, 1);
  assert.equal(JSON.parse(voucherInvalid.stdout).reason, 'voucher_schema_invalid');

  const voucherOpen = runCli(['--json', '--lineage', lineageOpen, '--voucher-evidence', openVoucher]);
  assert.equal(voucherOpen.status, 2, voucherOpen.stdout + voucherOpen.stderr);

  const invalidBeatsOpen = runCli(['--json', '--lineage', lineageBad, '--voucher-evidence', openVoucher]);
  assert.equal(invalidBeatsOpen.status, 2);

  const plain = runCli(['--offline', '--json', '--voucher-evidence', good]);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.equal(JSON.parse(plain.stdout).voucher_evidence.channels.length, 1);
});

test('voucher equality boundaries and index-zero SVM accounts', async () => {
  const sameCeiling = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET },
      { kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '6', charged_cumulative_amount: '5', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET },
    ],
  });
  assert.equal(sameCeiling.exit_code, 0, sameCeiling.reason);
  assert.equal(sameCeiling.channels[0].pending, '5');

  const settledEqual = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', charged_cumulative_amount: '5', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET },
      { kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL, settled_delta: '5', claimed_watermark_before: '0', claimed_watermark_after: '5' },
    ],
  });
  assert.equal(settledEqual.exit_code, 0, settledEqual.reason);
  assert.equal(settledEqual.channels[0].pending, '0');

  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '1', transaction: '',
  }).ok, true);
  assert.equal(normalizeVoucherClaim({ network: 'e', channel_id: EVM_CHANNEL, signed_max_claimable: '1' }).ok, false);

  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(10000);
  const data = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
  const raw = Buffer.alloc(9);
  raw[0] = 3;
  raw.writeBigUInt64LE(2000n, 1);
  const tx = {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{
        index: 0,
        instructions: [{ programIdIndex: 6, accounts: [5, 0], data: encodeBase58(raw) }],
      }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, DEST, TOKEN, CHANNELS],
        instructions: [{
          programIdIndex: 7,
          accounts: [3, 1, 1, 5, 1, 5, 5, 4, 4, 4, 4, 0],
          data,
        }],
      },
    },
  };
  const paid = await evaluateVoucherEvidence({
    document: {
      schema: 'chit402.voucher_evidence.v1',
      rows: [
        {
          kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` },
          payer: PAYER, recipient: OWNER, asset: MINT, transaction: '',
        },
        {
          kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST,
          settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
          payout_tx: SIG, recipient: OWNER, asset: MINT,
        },
      ],
    },
    offline: false,
    fetchSolanaTransaction: async () => tx,
  });
  assert.equal(paid.exit_code, 0, paid.reason);

  const equalBlock = await evaluateVoucherEvidence({
    document: {
      schema: 'chit402.voucher_evidence.v1',
      rows: [
        { kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '2000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET },
        {
          kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
          settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
          payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
        },
      ],
    },
    offline: false,
    fetchEvmReceipt: async () => ({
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
    }),
    fetchEvmTransaction: async () => ({
      to: EVM_SETTLEMENT,
      input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
    }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [{
      address: EVM_SETTLEMENT,
      topics: ['0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd', EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
      data: `0x${(2000).toString(16).padStart(64, '0')}${(2000).toString(16).padStart(64, '0')}`,
      blockNumber: '0xf',
      transactionIndex: '0x0',
    }],
  });
  assert.equal(equalBlock.exit_code, 0, equalBlock.reason);

  const mintDoc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      {
        kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` },
        payer: PAYER, recipient: OWNER, asset: MINT, transaction: '',
      },
      {
        kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: SIG, recipient: OWNER, asset: MINT,
      },
    ],
  };
  const mintTx = JSON.parse(JSON.stringify(tx));
  mintTx.transaction.message.accountKeys[4] = PAYER;
  mintTx.transaction.message.instructions[0].accounts[7] = 4;
  const mintMismatch = await evaluateVoucherEvidence({
    document: mintDoc,
    offline: false,
    fetchSolanaTransaction: async () => mintTx,
  });
  assert.equal(mintMismatch.exit_code, 1);
  assert.equal(mintMismatch.reason, 'voucher_sweep_mismatch');
  assert.equal(mintMismatch.result, 'invalid');

  const missingLists = await evaluateVoucherEvidence({
    document: mintDoc,
    offline: false,
    fetchSolanaTransaction: async () => ({
      meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
      transaction: { signatures: [SIG], message: { accountKeys: [DEST] } },
    }),
  });
  assert.equal(missingLists.exit_code, 2);
  assert.equal(missingLists.reason, 'voucher_sweep_not_finalized');
});
