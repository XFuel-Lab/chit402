/**
 * Remaining operand cases for the delta mutation gate.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

await import('./dist-built.mjs');

const {
  locateTransferInstruction,
  parseTransferIx,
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
const EVM_CHANNEL_B = `0x${'cd'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g9-'));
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

function claim(patch = {}) {
  return {
    kind: 'voucher_claim',
    network: 'eip155:8453',
    channel_id: EVM_CHANNEL,
    signed_max_claimable: '2000',
    payer: EVM_PAYER,
    recipient: EVM_RECIPIENT,
    asset: EVM_ASSET,
    ...patch,
  };
}

test('locator parser and authority checks reject one bad field', () => {
  assert.equal(parseTransferIx(locator({ amount: '2000' })).ok, true);
  assert.equal(parseTransferIx({ ...locator(), amount: 2000 }).ok, false);
  assert.equal(parseTransferIx({ ...locator(), mint: 1 }).ok, false);
  assert.equal(parseTransferIx({ ...locator(), genesis: '' }).ok, false);

  const parsed = {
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
          programId: TOKEN,
          parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
        }],
      },
    },
  };
  assert.equal(locateTransferInstruction(parsed, locator()).ok, true);
  const noType = JSON.parse(JSON.stringify(parsed));
  noType.transaction.message.instructions[0].parsed = { info: { source: SOURCE, destination: DEST, amount: '2000' } };
  assert.equal(locateTransferInstruction(noType, locator()).ok, false);
  const noInfo = JSON.parse(JSON.stringify(parsed));
  noInfo.transaction.message.instructions[0].parsed = { type: 'transfer' };
  assert.equal(locateTransferInstruction(noInfo, locator()).ok, false);
  const noDest = JSON.parse(JSON.stringify(parsed));
  noDest.transaction.message.instructions[0].parsed.info.destination = '';
  assert.equal(locateTransferInstruction(noDest, locator()).reason, 'transfer_ix_instruction_mismatch');
  const noAmount = JSON.parse(JSON.stringify(parsed));
  delete noAmount.transaction.message.instructions[0].parsed.info.amount;
  assert.equal(locateTransferInstruction(noAmount, locator()).ok, false);
  const checkedNoMint = JSON.parse(JSON.stringify(parsed));
  checkedNoMint.transaction.message.instructions[0].parsed = {
    type: 'transferChecked',
    info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' },
  };
  assert.equal(locateTransferInstruction(checkedNoMint, locator()).ok, true);
  assert.equal(locateTransferInstruction(checkedNoMint, locator()).transfer.mint, MINT);
});

test('shared payout transactions keep every channel and reject one bad party', async () => {
  const receipt = {
    status: '0x1', blockNumber: '0x10', transactionIndex: '0x1',
    logs: [{
      address: EVM_ASSET,
      topics: [
        '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
        `0x${'0'.repeat(24)}${EVM_SETTLEMENT.slice(2)}`,
        `0x${'0'.repeat(24)}${EVM_RECIPIENT.slice(2)}`,
      ],
      data: `0x${(4000).toString(16).padStart(64, '0')}`,
    }],
  };
  const tx = {
    to: EVM_SETTLEMENT,
    input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
  };
  const claimLog = (channel) => ({
    address: EVM_SETTLEMENT,
    topics: ['0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd', channel, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${(2000).toString(16).padStart(64, '0')}${(2000).toString(16).padStart(64, '0')}`,
    blockNumber: '0xf',
    transactionIndex: '0x0',
  });
  const doc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim(),
      claim({ channel_id: EVM_CHANNEL_B }),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`,
      },
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL_B,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`,
      },
    ],
  };
  const seen = [];
  const shared = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async (filter) => {
      seen.push(filter.topics[1]);
      return [claimLog(filter.topics[1])];
    },
  });
  assert.equal(shared.exit_code, 0, shared.reason);
  assert.equal(seen.includes(EVM_CHANNEL), true);
  assert.equal(seen.includes(EVM_CHANNEL_B), true);

  const missingAsset = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim({ asset: undefined })],
  });
  assert.equal(missingAsset.reason, 'voucher_party_invalid');
  assert.equal(normalizeVoucherClaim(claim({ channel_id: undefined, signed_max_claimable: '1' })).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim(claim({ signed_max_claimable: undefined, channel_id: EVM_CHANNEL })).reason, 'voucher_incomplete');
});

test('SVM sweep rejects one missing transfer field', async () => {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(1);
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
  const doc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
      { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT },
    ],
  };
  const ok = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => svm });
  assert.equal(ok.exit_code, 0, ok.reason);

  const noDest = JSON.parse(JSON.stringify(svm));
  noDest.meta.innerInstructions[0].instructions[0].parsed.info.destination = '';
  const missingDest = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => noDest });
  assert.equal(missingDest.exit_code, 1);
  assert.equal(missingDest.reason, 'voucher_sweep_mismatch');

  const badAmount = JSON.parse(JSON.stringify(svm));
  badAmount.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount = { amount: '20.00' };
  const malformed = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => badAmount });
  assert.equal(malformed.exit_code, 1);

  const noTops = JSON.parse(JSON.stringify(svm));
  delete noTops.transaction.message.instructions;
  const topsMissing = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => noTops });
  assert.equal(topsMissing.exit_code, 1);
  assert.equal(topsMissing.reason, 'voucher_sweep_not_settle');

  const short = Buffer.alloc(8);
  short[0] = 3;
  short.writeBigUInt64LE(2000n, 0);
  const shortIx = JSON.parse(JSON.stringify(svm));
  shortIx.meta.innerInstructions[0].instructions = [{ programId: TOKEN, accounts: [DEST, RECIPIENT_TOKEN], data: encodeBase58(short) }];
  const shortRun = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => shortIx });
  assert.equal(shortRun.exit_code, 1);
});

test('CLI receipt checks still print voucher evidence', () => {
  const voucher = writeTemp('voucher.json', {
    schema: 'chit402.voucher_evidence.v1',
    rows: [{
      kind: 'voucher_claim', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      signed_max_claimable: '5000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
    }],
  });
  const receipt = writeTemp('receipt.json', {});
  const combined = runCli([receipt, '--offline', '--voucher-evidence', voucher]);
  assert.match(combined.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);
  assert.match(combined.stdout, /voucher_pending_total: 5000/);

  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: '11'.repeat(32),
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [],
    edges: [],
    opaque_nodes: [],
  });
  const incomplete = runCli(['--offline', '--lineage', lineage, '--voucher-evidence', voucher]);
  assert.equal(incomplete.status, 2, incomplete.stdout + incomplete.stderr);
  assert.match(incomplete.stdout, /Lineage: incomplete/);
  assert.match(incomplete.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);
});
