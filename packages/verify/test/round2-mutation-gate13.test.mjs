/**
 * CLI exit-2 identity precedence and separate SVM transfer field failures.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

await import('./dist-built.mjs');

const { evaluateVoucherEvidence } = await import('../dist/voucher-evidence.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const RECIPIENT_TOKEN = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g13-'));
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

function corpusShell() {
  const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
  const key = 'GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json';
  return JSON.parse(tape.entries[key].body);
}

test('identity could-not-check sets exit 2 when lineage verifies', () => {
  const shell = corpusShell();
  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: shell.inclusion.leaf_hash,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: shell }],
    edges: [],
    opaque_nodes: [],
  });
  const ok = runCli(['--offline', '--json', '--lineage', lineage]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).lineage.result, 'verified');

  const body = {
    schema: 'chit402.identity_policy.v1',
    policy_version: 1,
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    effective_position: {
      form: 'evm_state', chain_id: 'eip155:8453', block_number: 1, block_hash: `0x${'33'.repeat(32)}`,
    },
    combination_rule: 'majority',
    reject_unknown_rows: true,
    require_chain_recompute: false,
    trusted_row_kids: [],
    required_sources: [{ kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}`, max_lag_blocks: 5 }],
    optional_sources: [],
  };
  const policy = {
    ...body,
    policy_hash: createHash('sha256').update(jcsCanonicalize(body)).digest('hex'),
    principal_signature: null,
  };
  const rows = writeTemp('rows.json', []);
  const policyFile = writeTemp('policy.json', policy);
  const combined = runCli([
    '--offline', '--json', '--lineage', lineage, '--identity-rows', rows, '--identity-policy', policyFile,
  ]);
  assert.equal(combined.status, 2, combined.stdout + combined.stderr);
  const report = JSON.parse(combined.stdout);
  assert.equal(report.exit_code, 2);
  assert.equal(report.lineage.result, 'verified');
  assert.equal(report.identity.exit_code, 2);
  assert.equal(report.reason, 'unknown_policy_rule');
});

test('SVM parsed transfer fails when only one field is bad', async () => {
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
          parsed: { type: 'transfer', info: { source: DEST, destination: RECIPIENT_TOKEN, amount: '2000' } },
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

  for (const patch of [
    { source: '' },
    { destination: '' },
    { amount: '20.00' },
    { amount: 2000 },
  ]) {
    const bad = JSON.parse(JSON.stringify(svm));
    Object.assign(bad.meta.innerInstructions[0].instructions[0].parsed.info, patch);
    const got = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => bad });
    assert.equal(got.exit_code, 1, JSON.stringify(patch));
    assert.equal(got.reason, 'voucher_sweep_mismatch', JSON.stringify(patch));
  }

  const noInfo = JSON.parse(JSON.stringify(svm));
  noInfo.meta.innerInstructions[0].instructions[0].parsed = { type: 'transfer' };
  const missingInfo = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => noInfo });
  assert.equal(missingInfo.exit_code, 1);
  assert.equal(missingInfo.reason, 'voucher_sweep_mismatch');
});
