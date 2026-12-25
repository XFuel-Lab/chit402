/**
 * Assertion-dense checks for the remaining Round 2 delta mutants.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage } = await import('../dist/lineage-rows.js');
const {
  deriveSolTransferNullifier,
  inspectReceiptTransferIx,
  locateTransferInstruction,
  parseTransferIx,
  paymentRefCluster,
  solanaTransferAccountKeys,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');
const { verifyPayerBinding, receiptPayerClaimsFromEnvelope } = await import('../dist/payer.js');
const { verifyReceipt } = await import('../dist/index.js');
const { checkReceiptInput, verifyPublicShell } = await import('../dist/check-input.js');
const { withOffline } = await import('../dist/offline.js');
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
const DEST2 = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
const EVM_CLAIMED_TOPIC = '0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd';
const SVM_CHANNEL = DEST;
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const MAX_BYTES = 2 * 1024 * 1024;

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

function holder({ key, taskId, rowHash, loc, claimsPatch = {}, paymentPatch = {}, receiptPatch = {} }) {
  const payment = {
    rail: 'usdc',
    ref: `solana:${SIG}`,
    asset: MINT,
    gross_amount: '2000',
    payee: OWNER,
    ...paymentPatch,
  };
  if (loc) payment.transfer_ix = loc;
  const claims = {
    task_id: taskId,
    payload_version: 7,
    iat: IAT,
    payment,
    caller_binding: { payer_wallet: PAYER },
    ...claimsPatch,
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
      issuer_jwk: key.publicJwk,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        issuer_jwk: key.publicJwk,
        jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
    ...receiptPatch,
  };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g-'));
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.isBuffer(value) ? value : (typeof value === 'string' ? value : JSON.stringify(value)));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.BASE_RPC_URL;
  delete env.SOLANA_RPC_URL;
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, cli, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env,
  });
}

function savedShell() {
  const tape = JSON.parse(readFileSync(fileURLToPath(new URL('./corpus/tapes/public.json', import.meta.url)), 'utf8'));
  return JSON.parse(tape.entries['GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json'].body);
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
      loadedAddresses: extra.loaded,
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

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function settleInput() {
  return `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`;
}

function distributeData(recipient, bps = 10000) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(bps);
  return encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(recipient), share]));
}

function svmDoc(patch = {}) {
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
      ...patch,
    },
  ]);
}

function svmPaidTx(patch = {}) {
  const payeeToken = DEST;
  const recipientToken = DEST2;
  const tx = {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: [{
        index: 0,
        instructions: [{
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { source: payeeToken, destination: recipientToken, mint: MINT, tokenAmount: { amount: '2000' } } },
        }],
      }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [recipientToken, PAYER, OWNER, SVM_CHANNEL, MINT, payeeToken],
        instructions: [{
          programId: CHANNELS,
          accounts: [SVM_CHANNEL, PAYER, PAYER, payeeToken, PAYER, payeeToken, payeeToken, MINT, MINT, MINT, MINT, recipientToken],
          data: distributeData(OWNER),
        }],
      },
    },
  };
  return {
    ...tx,
    ...patch,
    meta: { ...tx.meta, ...(patch.meta || {}) },
    transaction: patch.transaction || tx.transaction,
  };
}

test('receipt and check-input keep isolated locator verdicts', async () => {
  const key = syntheticIssuerKey('r2-gate-receipt');
  const history = signedHistory(key);
  const opts = { trustedKids: [key.kid], issuerHistory: history, checkPayer: false };

  const clean = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e1', rowHash: 'e1'.repeat(32) });
  const cleanResult = await verifyReceipt(clean, opts);
  assert.equal(cleanResult.issuer_signature.valid, true);
  assert.equal(cleanResult.overall === 'failed', false, JSON.stringify(cleanResult.errors));

  const badSig = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e2', rowHash: 'e2'.repeat(32) });
  badSig.issuer_signature.jws = `${badSig.issuer_signature.jws.slice(0, -4)}aaaa`;
  const badSigResult = await verifyReceipt(badSig, opts);
  assert.equal(badSigResult.overall, 'failed');
  assert.equal(badSigResult.issuer_signature.valid, false);

  const mismatched = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000e3',
    rowHash: 'e3'.repeat(32),
    receiptPatch: { task_id: 'xfuel-00000000-0000-4000-8000-0000000000ee' },
  });
  const mismatchResult = await verifyReceipt(mismatched, opts);
  assert.equal(mismatchResult.overall, 'failed');
  assert.equal((mismatchResult.claim_mismatches || []).length > 0, true);

  const located = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000e4',
    rowHash: 'e4'.repeat(32),
    loc: locator({ mint: DEST }),
  });
  const locatedResult = await verifyReceipt(located, opts);
  assert.equal(locatedResult.overall, 'failed');
  assert.deepEqual(locatedResult.errors, ['transfer_ix_mint_mismatch']);

  const refused = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000e5',
    rowHash: 'e5'.repeat(32),
    claimsPatch: { claim_id: null },
  });
  const refusedResult = await verifyReceipt(refused, opts);
  assert.equal(refusedResult.overall, 'failed');
  assert.equal((refusedResult.errors || []).includes('payment.ref is set and claim_id is null'), true);

  const unchecked = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000e6',
    rowHash: 'e6'.repeat(32),
    loc: locator(),
  });
  const uncheckedResult = await verifyReceipt(unchecked, { issuerHistory: history });
  assert.equal(uncheckedResult.issuer_signature.valid, false);
  assert.equal((uncheckedResult.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);
  assert.equal(uncheckedResult.transfer_ix == null || uncheckedResult.transfer_ix.present !== true, true);

  const noPaymentClaims = { task_id: 'xfuel-00000000-0000-4000-8000-0000000000e7', payload_version: 7, iat: IAT };
  const noPayment = holder({
    key,
    taskId: noPaymentClaims.task_id,
    rowHash: 'e7'.repeat(32),
  });
  noPayment.issuer_signature.jws = signHeader(
    { alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid },
    JSON.stringify(noPaymentClaims),
    key,
  );
  delete noPayment.payment;
  const noPaymentResult = await verifyReceipt(noPayment, { ...opts, checkPayer: true });
  assert.equal(noPaymentResult.issuer_signature.valid, true);
  assert.equal((noPaymentResult.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const arrayPayment = [];
  arrayPayment.transfer_ix = locator();
  const shellArray = await verifyPublicShell({ public_attestation: {}, payment: arrayPayment }, {});
  assert.notEqual(shellArray?.reason, 'transfer_ix_holder_only');
  const shellObject = await verifyPublicShell({ public_attestation: {}, payment: { transfer_ix: locator() } }, {});
  assert.equal(shellObject.reason, 'transfer_ix_holder_only');
  assert.equal(shellObject.exit_code, 1);
  assert.equal(shellObject.result, 'invalid');

  const source = JSON.parse(readFileSync(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  const fixtureKey = syntheticIssuerKey();
  const payload = JSON.parse(Buffer.from(source.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  const resign = (claims) => {
    const receipt = JSON.parse(JSON.stringify(source));
    receipt.issuer_signature = {
      ...source.issuer_signature,
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: fixtureKey.kid }, JSON.stringify(claims), fixtureKey),
      kid: fixtureKey.kid,
      issuer_jwk: fixtureKey.publicJwk,
    };
    delete receipt.verify_url;
    if (receipt.verification) delete receipt.verification.jwks_uri;
    receipt.payment = claims.payment;
    return receipt;
  };
  const locatedFixture = resign({ ...payload, payment: { ...payload.payment, transfer_ix: locator() } });
  const checked = await checkReceiptInput(writeTemp('v7-ix.json', locatedFixture), {
    offline: true,
    trustedKids: [fixtureKey.kid],
    checkPayer: false,
  });
  assert.equal(checked.verdict.exit_code, 1);
  assert.equal(checked.verdict.reason, 'transfer_ix_not_solana');
  assert.equal(checked.verdict.result, 'invalid');

  const unsigned = JSON.parse(JSON.stringify(locatedFixture));
  delete unsigned.issuer_signature.issuer_jwk;
  const untrusted = await checkReceiptInput(writeTemp('v7-untrusted.json', unsigned), {
    offline: true,
    checkPayer: false,
  });
  assert.notEqual(untrusted.verdict.reason, 'transfer_ix_not_solana');

  const printed = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000e8',
    rowHash: 'e8'.repeat(32),
    loc: locator(),
  });
  const printCheck = await withOffline(true, () => checkReceiptInput(writeTemp('print-gate.json', printed), {
    offline: true,
    trustedKids: [key.kid],
    checkPayer: true,
  }));
  assert.equal((printCheck.verdict.prints || []).includes('transfer_ix_signed_not_chain_checked'), true);
  assert.equal(printCheck.verdict.checks.signature, 'pass');

  const payerFail = await checkReceiptInput(writeTemp('payer-fail.json', printed), {
    offline: false,
    trustedKids: [key.kid],
    checkPayer: true,
    rpcUrls: { solana: 'http://127.0.0.1:9' },
  });
  assert.equal(payerFail.verdict.exit_code === 1 || payerFail.verdict.exit_code === 2, true);
  if (payerFail.verdict.payer_binding?.checked === true && payerFail.verdict.payer_binding.valid === false) {
    assert.equal(payerFail.verdict.reason, 'payer_binding_invalid');
  }
});

test('CLI voucher text exits, capped messages, and standalone precedence', () => {
  const shell = savedShell();
  const shellPath = writeTemp('shell.json', shell);
  const good = writeTemp('voucher-ok.json', evidence([evmClaim()]));
  const bad = writeTemp('voucher-bad.json', evidence([{ kind: 'nope' }]));
  const open = writeTemp('voucher-open.json', evidence([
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

  const plain = runCli([shellPath, '--offline']);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.equal(plain.stdout.includes('VERIFIED'), true);

  const textOk = runCli([shellPath, '--offline', '--voucher-evidence', good]);
  assert.equal(textOk.status, 0, textOk.stdout + textOk.stderr);
  assert.equal(textOk.stdout.includes('voucher_pending_total:'), true);
  assert.equal((textOk.stdout.match(/VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/g) || []).length, 1);

  const gap = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const gapText = runCli([gap, '--offline', '--voucher-evidence', good]);
  assert.equal(gapText.status, 2, gapText.stdout + gapText.stderr);

  const voucherOnly = runCli(['--offline', '--voucher-evidence', good]);
  assert.equal(voucherOnly.status, 0, voucherOnly.stdout + voucherOnly.stderr);
  assert.equal(voucherOnly.stdout.includes('VERIFIED'), true);
  assert.equal(voucherOnly.stdout.includes('VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED'), true);

  const badUtf = writeTemp('voucher-bad-utf.json', Buffer.from([0xff, 0xfe, 0xfd]));
  const badUtfRun = runCli(['--offline', '--json', '--voucher-evidence', badUtf]);
  assert.equal(badUtfRun.status, 1);
  assert.equal(JSON.parse(badUtfRun.stdout).reason, 'voucher_unreadable');
  assert.equal(JSON.parse(badUtfRun.stdout).message, 'The voucher evidence file is invalid.');

  const badLineageUtf = writeTemp('lineage-bad-utf.json', Buffer.from([0xff, 0xfe]));
  const badLineageUtfRun = runCli(['--offline', '--json', '--lineage', badLineageUtf]);
  assert.equal(JSON.parse(badLineageUtfRun.stdout).message, 'The lineage file is invalid.');

  const badHeadUtf = writeTemp('head-bad-utf.json', Buffer.from([0xff]));
  const lineageForHead = writeTemp('lineage-for-head.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: shell.inclusion.leaf_hash,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: shell }],
    edges: [],
    opaque_nodes: [],
  });
  const badHeadUtfRun = runCli(['--offline', '--json', '--lineage', lineageForHead, '--signed-head', badHeadUtf]);
  assert.equal(JSON.parse(badHeadUtfRun.stdout).message, 'The signed head file is invalid.');

  const lineageOk = writeTemp('lineage-ok.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: shell.inclusion.leaf_hash,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: shell }],
    edges: [],
    opaque_nodes: [],
  });
  const incomplete = writeTemp('lineage-incomplete.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: '00'.repeat(32),
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [],
    edges: [],
    opaque_nodes: [],
  });
  const incompleteRun = runCli(['--offline', '--json', '--lineage', incomplete, '--voucher-evidence', good]);
  assert.equal(incompleteRun.status, 2, incompleteRun.stdout + incompleteRun.stderr);
  assert.equal(JSON.parse(incompleteRun.stdout).exit_code, 2);

  const openOnly = runCli(['--json', '--lineage', lineageOk, '--voucher-evidence', open]);
  assert.equal(openOnly.status, 2, openOnly.stdout + openOnly.stderr);
  const badOnly = runCli(['--offline', '--json', '--lineage', lineageOk, '--voucher-evidence', bad]);
  assert.equal(badOnly.status, 1);
  const bothOk = runCli(['--offline', '--json', '--lineage', lineageOk, '--voucher-evidence', good]);
  assert.equal(bothOk.status, 0, bothOk.stdout + bothOk.stderr);
});

test('payer binding records rail, rpc fallback, and locator reasons', async () => {
  const unknown = await verifyPayerBinding({
    payment: { ref: 'not-a-rail:abc', gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator({ top: -1 }) },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(unknown.rail, 'unknown');
  assert.equal(unknown.reason, 'transfer_ix_malformed');
  assert.equal(unknown.checked, true);
  assert.equal(unknown.valid, false);

  const devnet = await verifyPayerBinding({
    payment: { ref: `solana-devnet:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator({ top: -1 }) },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(devnet.rail, 'solana');
  assert.equal(devnet.reason, 'transfer_ix_malformed');

  const seen = [];
  const online = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', settled_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, {
    rpcUrl: 'http://rpc-fallback.example',
    fetchSolanaTransactionFinalized: async (signature, rpcUrl) => {
      seen.push([signature, rpcUrl]);
      return txWith();
    },
  });
  assert.equal(online.valid, true);
  assert.equal(online.checked, true);
  assert.equal(online.rail, 'solana');
  assert.deepEqual(seen, [[SIG, 'http://rpc-fallback.example']]);

  const preferred = [];
  await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, {
    rpcUrl: 'http://rpc-fallback.example',
    solanaRpcUrl: 'http://solana-rpc.example',
    fetchSolanaTransactionFinalized: async (signature, rpcUrl) => {
      preferred.push(rpcUrl);
      return txWith();
    },
  });
  assert.deepEqual(preferred, ['http://solana-rpc.example']);

  const claims = receiptPayerClaimsFromEnvelope({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(claims.payment, 'transfer_ix'), false);
});

test('solana locator helpers keep parser, balance, and instruction boundaries', async () => {
  assert.equal(paymentRefCluster(null), null);
  assert.equal(paymentRefCluster(''), null);
  assert.equal(paymentRefCluster(`solana:${SIG}`).signature, SIG);
  assert.equal(paymentRefCluster(` solana:${SIG}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG}\n`), null);

  const parsed = parseTransferIx(locator({ top: 0, inner: 0 }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.locator.top, 0);
  assert.equal(parsed.locator.inner, 0);
  assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65534 })).ok, true);
  assert.equal(parseTransferIx({ ...locator(), extra: 1 }).ok, false);
  assert.equal(parseTransferIx(locator({ top: -1 })).reason, 'transfer_ix_malformed');

  const inspected = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator(),
  });
  assert.equal(inspected.present, true);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.exit, 0);
  assert.equal(inspected.reason, 'transfer_ix_signed_not_chain_checked');
  assert.equal(inspected.signature, SIG);
  assert.equal(inspected.cluster, 'mainnet-beta');
  const genesis = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator({ genesis: DEST }),
  });
  assert.equal(genesis.present, true);
  assert.equal(genesis.reason, 'transfer_ix_genesis_mismatch');

  const longOk = 'a'.repeat(65535);
  const longBad = 'a'.repeat(65536);
  const digest = deriveSolTransferNullifier({
    genesis: MAINNET, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST,
  });
  assert.equal(typeof digest, 'string');
  assert.equal(digest.length, 64);
  assert.throws(() => deriveSolTransferNullifier({
    genesis: longBad, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST,
  }));
  assert.equal(typeof deriveSolTransferNullifier({
    genesis: longOk, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST,
  }), 'string');

  const objectKeys = solanaTransferAccountKeys({
    transaction: { message: { accountKeys: [{ pubkey: PAYER }, 7, { pubkey: 1 }, DEST] } },
    meta: { loadedAddresses: { writable: [SOURCE], readonly: [TOKEN] } },
  });
  assert.deepEqual(objectKeys, [PAYER, '', '', DEST, SOURCE, TOKEN]);

  const rawTransfer = Buffer.concat([Buffer.from([3]), u64le(2000)]);
  const rawChecked = Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])]);
  const locatedRaw = locateTransferInstruction(txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{ programId: TOKEN, accounts: [SOURCE, DEST, PAYER], data: encodeBase58(rawTransfer) }],
  }), locator());
  assert.equal(locatedRaw.ok, true);
  assert.equal(locatedRaw.transfer.amount, '2000');
  assert.equal(locatedRaw.transfer.dest, DEST);
  assert.equal(locatedRaw.transfer.source, SOURCE);
  assert.equal(locatedRaw.transfer.authority, PAYER);

  const locatedChecked = locateTransferInstruction(txWith({
    keys: [PAYER, SOURCE, MINT, DEST, TOKEN],
    instructions: [{ programId: TOKEN, accounts: [SOURCE, MINT, DEST, PAYER], data: encodeBase58(rawChecked) }],
    pre: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
    ],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  }), locator());
  assert.equal(locatedChecked.ok, true);
  assert.equal(locatedChecked.transfer.mint, MINT);

  const shortChecked = locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [SOURCE, MINT, DEST, PAYER], data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000)])) }],
  }), locator());
  assert.equal(shortChecked.ok, false);
  assert.equal(shortChecked.reason, 'transfer_ix_instruction_mismatch');

  const emptyData = locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [SOURCE, DEST, PAYER], data: '' }],
  }), locator());
  assert.equal(emptyData.ok, false);

  const badAlphabet = locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [SOURCE, DEST, PAYER], data: '0OIl' }],
  }), locator());
  assert.equal(badAlphabet.ok, false);

  const leading = locateTransferInstruction(txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{ programId: TOKEN, accounts: [1, 2, 0], data: encodeBase58(rawTransfer) }],
  }), locator());
  assert.equal(leading.ok, true);
  assert.equal(leading.transfer.dest, DEST);
  assert.equal(leading.transfer.authority, PAYER);

  const programIndex = locateTransferInstruction(txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 2, 0],
      data: encodeBase58(rawTransfer),
    }],
  }), locator());
  assert.equal(programIndex.ok, true);

  const programIndexEdge = locateTransferInstruction(txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{ programIdIndex: 4, accounts: [1, 2, 0], data: encodeBase58(rawTransfer) }],
  }), locator());
  assert.equal(programIndexEdge.ok, false);

  const token2022 = locateTransferInstruction(txWith({
    instructions: [{
      programId: TOKEN22,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: 2000 }, authority: PAYER } },
    }],
  }), locator());
  assert.equal(token2022.ok, true);
  assert.equal(token2022.transfer.amount, '2000');

  const zeroAmount = locateTransferInstruction(txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: 0, authority: PAYER } },
    }],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
    ],
  }), locator({ amount: '0' }));
  assert.equal(zeroAmount.ok, true);
  assert.equal(zeroAmount.transfer.amount, '0');

  const numericIndex = locateTransferInstruction(txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
    }],
  }), locator());
  assert.equal(numericIndex.ok, true);

  const missingMintBalance = locateTransferInstruction(txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000', authority: PAYER } },
    }],
    pre: [],
    post: [],
  }), locator());
  assert.equal(missingMintBalance.ok, false);

  const topEdge = locateTransferInstruction(txWith(), locator({ top: 1 }));
  assert.equal(topEdge.reason, 'transfer_ix_instruction_mismatch');
  const innerEdge = locateTransferInstruction(txWith({
    inner: [{ index: 0, instructions: [txWith().transaction.message.instructions[0]] }],
  }), locator({ inner: 1 }));
  assert.equal(innerEdge.reason, 'transfer_ix_instruction_mismatch');
  const innerLast = locateTransferInstruction(txWith({
    inner: [{ index: 0, instructions: [txWith().transaction.message.instructions[0]] }],
  }), locator({ inner: 0 }));
  assert.equal(innerLast.ok, true);

  const ownerEmpty = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payerWallet: PAYER,
    payee: OWNER,
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      instructions: [{
        programId: TOKEN,
        parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
      }],
      pre: [
        { accountIndex: 1, mint: MINT, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
    }),
  });
  assert.equal(ownerEmpty.reason, 'payer_unchecked');
  assert.equal(ownerEmpty.checked, false);
  assert.equal(ownerEmpty.valid, false);
  assert.equal(ownerEmpty.exit, 2);

  const newDest = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payerWallet: PAYER,
    payee: OWNER,
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(newDest.valid, true);
  assert.equal(newDest.checked, true);
  assert.equal(newDest.exit, 0);

  const equalCredit = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      pre: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '5' } },
      ],
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2005' } },
      ],
    }),
  });
  assert.equal(equalCredit.valid, true);

  const shortCredit = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '1999' } },
      ],
    }),
  });
  assert.equal(shortCredit.reason, 'transfer_ix_credit_short');
  assert.equal(shortCredit.checked, true);
  assert.equal(shortCredit.valid, false);
  assert.equal(shortCredit.exit, 1);
  assert.equal(shortCredit.credited, '1999');

  const missingTx = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => null,
  });
  assert.equal(missingTx.reason, 'transaction_not_found');
  assert.equal(missingTx.checked, false);
  assert.equal(missingTx.exit, 2);

  const noMeta = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => ({ meta: null, transaction: { signatures: [SIG] } }),
  });
  assert.equal(noMeta.reason, 'payer_unchecked');
  assert.equal(noMeta.checked, false);

  const failedTx = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({ err: { InstructionError: [0, 'Custom'] } }),
  });
  assert.equal(failedTx.reason, 'transaction_failed');
  assert.equal(failedTx.checked, true);
  assert.equal(failedTx.valid, false);
  assert.equal(failedTx.exit, 1);

  const mintMismatch = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [{
        programId: TOKEN,
        parsed: { type: 'transferChecked', info: { mint: DEST, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
      }],
    }),
  });
  assert.equal(mintMismatch.reason, 'transfer_ix_mint_mismatch');
  assert.equal(mintMismatch.valid, false);

  const amountMismatch = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [{
        programId: TOKEN,
        parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '1999' }, authority: PAYER } },
      }],
    }),
  });
  assert.equal(amountMismatch.reason, 'transfer_ix_instruction_mismatch');
  assert.equal(amountMismatch.checked, true);

  const authority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [
        { programId: TOKEN, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } } },
        { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: DEST, source: DEST } } },
      ],
    }),
  });
  assert.equal(authority.reason, 'transfer_ix_owner_changed');
  assert.equal(authority.valid, false);

  const rawAuthority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [
        { programId: TOKEN, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } } },
        { programId: TOKEN, accounts: [DEST], data: encodeBase58(Buffer.from([6, 2])) },
      ],
    }),
  });
  assert.equal(rawAuthority.reason, 'transfer_ix_owner_changed');

  const notAuthority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payerWallet: PAYER,
    payee: OWNER,
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      instructions: [
        { programId: TOKEN, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } } },
        { programId: TOKEN, accounts: [SOURCE], data: encodeBase58(Buffer.from([5, 2])) },
      ],
    }),
  });
  assert.equal(notAuthority.valid, true);

  const payeeByDest = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER }),
    payee: OWNER,
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      instructions: [{
        programId: TOKEN,
        parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
      }],
    }),
  });
  assert.equal(payeeByDest.valid, true);

  const seenRpc = [];
  const previous = process.env.SOLANA_RPC_URL;
  delete process.env.SOLANA_RPC_URL;
  try {
    await verifySolanaTransferIxOnline({
      paymentRef: `solana:${SIG}`,
      locator: locator(),
      rpcUrl: 'http://explicit-solana.example',
      fetchTransaction: async (signature, rpcUrl) => {
        seenRpc.push(rpcUrl);
        return txWith();
      },
    });
    await verifySolanaTransferIxOnline({
      paymentRef: `solana:${SIG}`,
      locator: locator(),
      fetchTransaction: async (signature, rpcUrl) => {
        seenRpc.push(rpcUrl);
        return txWith();
      },
    });
  } finally {
    if (previous == null) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = previous;
  }
  assert.equal(seenRpc[0], 'http://explicit-solana.example');
  assert.equal(seenRpc[1], 'https://api.mainnet-beta.solana.com');
});

test('voucher normalizer and sweeps keep amount, window, and payout boundaries', async () => {
  assert.equal(normalizeVoucherClaim({ network: '', channel_id: EVM_CHANNEL, signed_max_claimable: '1' }).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: 0 }).key.signed_max_claimable, '0');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', charged_cumulative_amount: '5',
  }).ok, true);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', charged_cumulative_amount: '6',
  }).reason, 'voucher_charged_exceeds_signed_max');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, charged_cumulative_amount: '1',
  }).reason, 'voucher_charged_without_signed_max');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', signed_max_claimable: '5',
  }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', transaction: '0xabc',
  }).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', transaction: 1,
  }).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', commitmentId: 1,
  }).reason, 'voucher_commitment_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', extra: { commitmentId: `${EVM_CHANNEL}:5` },
  }).ok, true);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', reference: { type: 'voucher_commitment', value: `${EVM_CHANNEL}:5` },
  }).ok, true);

  const exact = `${' '.repeat(0)}{"schema":"chit402.voucher_evidence.v1","rows":[]}`;
  const padded = `${exact}${' '.repeat(MAX_BYTES - Buffer.byteLength(exact))}`;
  assert.equal(Buffer.byteLength(padded), MAX_BYTES);
  assert.equal(parseVoucherEvidenceText(padded).ok, true);
  assert.equal(parseVoucherEvidenceText(`${padded} `).reason, 'voucher_input_limit_exceeded');
  assert.equal(parseVoucherEvidenceText('{').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('{"a":1,"a":2}').reason, 'voucher_unreadable');

  const decreased = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000' }),
    evmClaim({ signed_max_claimable: '4000' }),
  ]));
  assert.equal(decreased.reason, 'voucher_cumulative_decreased');
  const sameCeiling = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000' }),
    evmClaim({ signed_max_claimable: '5000' }),
  ]));
  assert.equal(sameCeiling.exit_code, 0, sameCeiling.reason);
  const chargedDrop = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '2000' }),
    evmClaim({ signed_max_claimable: '6000', charged_cumulative_amount: '1000' }),
  ]));
  assert.equal(chargedDrop.reason, 'voucher_cumulative_decreased');
  const chargedSame = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '2000' }),
    evmClaim({ signed_max_claimable: '6000', charged_cumulative_amount: '2000' }),
  ]));
  assert.equal(chargedSame.exit_code, 0, chargedSame.reason);

  const pendingEqual = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000', charged_cumulative_amount: '2000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
    },
  ]));
  assert.equal(pendingEqual.channels[0].pending, '0');
  assert.equal(pendingEqual.voucher_pending_total, '0');

  const sweepParty = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '0', claimed_watermark_after: '1000',
      payer: '', recipient: EVM_RECIPIENT, asset: EVM_ASSET,
    },
  ]));
  assert.equal(sweepParty.reason, 'voucher_party_invalid');

  const missingSweepField = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    { kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL, settled_delta: '1000', claimed_watermark_before: '0' },
  ]));
  assert.equal(missingSweepField.reason, 'voucher_sweep_malformed');

  const secondGap = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '4000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '0', claimed_watermark_after: '1000',
      payout_tx: `0x${'11'.repeat(32)}`,
    },
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '1500', claimed_watermark_after: '2500',
      payout_tx: `0x${'22'.repeat(32)}`,
    },
  ]));
  assert.equal(secondGap.reason, 'voucher_sweep_watermark_mismatch');

  const payout = `0x${'22'.repeat(32)}`;
  const claimLog = {
    address: EVM_SETTLEMENT,
    topics: [EVM_CLAIMED_TOPIC, EVM_CHANNEL],
    data: `0x${'00'.repeat(32)}${word(5000)}`,
    blockNumber: '0x9',
    transactionIndex: '0x0',
    removed: false,
  };
  const baseFetch = {
    fetchEvmReceipt: async () => ({
      status: '0x1',
      blockNumber: '0xa',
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
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0xa' }),
    fetchEvmLogs: async () => [claimLog],
  };
  const onlineDoc = evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      payout_tx: payout, recipient: EVM_RECIPIENT, asset: EVM_ASSET,
    },
  ]);
  const paid = await evaluateVoucherEvidence({ document: onlineDoc, offline: false, rpcUrl: 'http://base-rpc.example', ...baseFetch });
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(paid.result, 'verified');
  assert.equal(paid.reason, null);

  const shortPay = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmReceipt: async () => ({
      ...(await baseFetch.fetchEvmReceipt()),
      logs: [{
        ...(await baseFetch.fetchEvmReceipt()).logs[0],
        data: `0x${word(1999)}`,
      }],
    }),
  });
  assert.equal(shortPay.exit_code, 1);
  assert.equal(shortPay.reason, 'voucher_sweep_mismatch');

  const exactPay = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmReceipt: async () => ({
      ...(await baseFetch.fetchEvmReceipt()),
      logs: [{
        ...(await baseFetch.fetchEvmReceipt()).logs[0],
        data: `0x${word(2000)}`,
      }],
    }),
  });
  assert.equal(exactPay.exit_code, 0, exactPay.reason);

  const badReceipt = await evaluateVoucherEvidence({
    document: onlineDoc, offline: false, ...baseFetch, fetchEvmReceipt: async () => null,
  });
  assert.equal(badReceipt.exit_code, 2);
  assert.equal(badReceipt.reason, 'voucher_sweep_not_finalized');
  const badTx = await evaluateVoucherEvidence({
    document: onlineDoc, offline: false, ...baseFetch, fetchEvmTransaction: async () => 'nope',
  });
  assert.equal(badTx.reason, 'voucher_sweep_not_finalized');
  const badFinal = await evaluateVoucherEvidence({
    document: onlineDoc, offline: false, ...baseFetch, fetchFinalizedBlock: async () => null,
  });
  assert.equal(badFinal.reason, 'voucher_sweep_not_finalized');

  const claimOnly = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmTransaction: async () => ({ input: `0xeeb9dbea${'00'.repeat(64)}`, to: EVM_SETTLEMENT }),
  });
  assert.equal(claimOnly.reason, 'voucher_sweep_claim_only');
  assert.equal(claimOnly.exit_code, 1);
  const otherCall = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmTransaction: async () => ({ input: `0x12345678${'00'.repeat(64)}`, to: EVM_SETTLEMENT }),
  });
  assert.equal(otherCall.reason, 'voucher_sweep_not_settle');

  const windows = [];
  const edge = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmReceipt: async () => ({ ...(await baseFetch.fetchEvmReceipt()), blockNumber: '0x1f4' }),
    fetchFinalizedBlock: async () => ({ number: '0x1f4' }),
    fetchEvmLogs: async (filter) => {
      windows.push([filter.fromBlock, filter.toBlock]);
      return [];
    },
  });
  assert.equal(edge.reason, 'voucher_sweep_channel_mismatch');
  assert.deepEqual(windows, [['0x1', '0x1f4'], ['0x0', '0x0']]);

  const lookback = [];
  const far = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmReceipt: async () => ({ ...(await baseFetch.fetchEvmReceipt()), blockNumber: '0xc351' }),
    fetchFinalizedBlock: async () => ({ number: '0xc351' }),
    fetchEvmLogs: async (filter) => {
      lookback.push(filter.fromBlock);
      return [];
    },
  });
  assert.equal(far.exit_code, 2);
  assert.equal(far.reason, 'voucher_sweep_not_finalized');
  assert.equal(lookback.at(-1), '0x1');

  const removed = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmLogs: async () => [{ ...claimLog, removed: true }],
  });
  assert.equal(removed.reason, 'voucher_sweep_log_removed');
  assert.equal(removed.exit_code, 2);

  const sameBlockLater = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmLogs: async () => [{ ...claimLog, blockNumber: '0xa', transactionIndex: '0x1' }],
  });
  assert.equal(sameBlockLater.reason, 'voucher_sweep_channel_mismatch');
  const sameBlockEarlier = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmLogs: async () => [{ ...claimLog, blockNumber: '0xa', transactionIndex: '0x0' }],
  });
  assert.equal(sameBlockEarlier.exit_code, 0, sameBlockEarlier.reason);

  const missingIndex = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmLogs: async () => [{ ...claimLog, transactionIndex: undefined }],
  });
  assert.equal(missingIndex.reason, 'voucher_sweep_channel_mismatch');

  const badTopic = await evaluateVoucherEvidence({
    document: onlineDoc,
    offline: false,
    ...baseFetch,
    fetchEvmLogs: async () => [{ ...claimLog, topics: [EVM_CLAIMED_TOPIC, '0x1234'] }],
  });
  assert.equal(badTopic.reason, 'voucher_sweep_channel_mismatch');

  const rpcCalls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      rpcCalls.push(parsed);
      const result = parsed.method === 'eth_getTransactionReceipt'
        ? baseFetch.fetchEvmReceipt()
        : parsed.method === 'eth_getTransactionByHash'
          ? { input: settleInput(), to: EVM_SETTLEMENT }
          : parsed.method === 'eth_getBlockByNumber'
            ? { number: '0xa' }
            : [claimLog];
      Promise.resolve(result).then((value) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: value }));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const previousBase = process.env.BASE_RPC_URL;
  process.env.BASE_RPC_URL = `http://127.0.0.1:${port}`;
  try {
    const viaEnv = await evaluateVoucherEvidence({ document: onlineDoc, offline: false });
    assert.equal(viaEnv.exit_code, 0, viaEnv.reason);
    const blockCall = rpcCalls.find((call) => call.method === 'eth_getBlockByNumber');
    assert.deepEqual(blockCall.params, ['finalized', false]);
  } finally {
    if (previousBase == null) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = previousBase;
    await new Promise((resolve) => server.close(resolve));
  }

  const svm = svmDoc();
  const svmOk = await evaluateVoucherEvidence({
    document: svm, offline: false, solanaRpcUrl: 'http://svm-rpc.example',
    fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(svmOk.exit_code, 0, svmOk.reason);

  const equalDelta = await evaluateVoucherEvidence({
    document: svmDoc({ settled_delta: '2000', claimed_watermark_after: '2000' }),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(equalDelta.exit_code, 0, equalDelta.reason);

  const ownerMismatch = svmPaidTx();
  ownerMismatch.meta.postTokenBalances[0].owner = PAYER;
  const ownerBad = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => ownerMismatch,
  });
  assert.equal(ownerBad.exit_code, 1);
  assert.equal(ownerBad.reason, 'voucher_sweep_mismatch');

  const missingBalance = svmPaidTx();
  missingBalance.meta.postTokenBalances = [];
  const missingBal = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => missingBalance,
  });
  assert.equal(missingBal.exit_code, 2);
  assert.equal(missingBal.reason, 'voucher_sweep_not_finalized');

  const newDest = svmPaidTx();
  newDest.meta.preTokenBalances = [];
  const created = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => newDest,
  });
  assert.equal(created.exit_code, 0, created.reason);

  const badAmount = svmPaidTx();
  badAmount.meta.postTokenBalances[0].uiTokenAmount.amount = '01';
  const malformedAmount = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => badAmount,
  });
  assert.equal(malformedAmount.exit_code, 2);

  const raw = svmPaidTx();
  const rawData = encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])]));
  raw.meta.innerInstructions[0].instructions = [{
    programId: TOKEN,
    accounts: [DEST, MINT, DEST2],
    data: rawData,
  }];
  const rawOk = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => raw,
  });
  assert.equal(rawOk.exit_code, 0, rawOk.reason);

  const rawShort = svmPaidTx();
  rawShort.meta.innerInstructions[0].instructions = [{
    programId: TOKEN,
    accounts: [DEST, MINT, DEST2],
    data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000)])),
  }];
  const rawShortResult = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => rawShort,
  });
  assert.equal(rawShortResult.exit_code, 1);

  const programIndex = svmPaidTx();
  programIndex.transaction.message.accountKeys = [DEST2, PAYER, OWNER, SVM_CHANNEL, MINT, DEST, CHANNELS, TOKEN];
  programIndex.transaction.message.instructions[0] = {
    programIdIndex: 6,
    accounts: [3, 1, 1, 5, 1, 5, 5, 4, 4, 4, 4, 0],
    data: distributeData(OWNER),
  };
  programIndex.meta.innerInstructions[0].instructions[0].programIdIndex = 7;
  delete programIndex.meta.innerInstructions[0].instructions[0].programId;
  const indexed = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => programIndex,
  });
  assert.equal(indexed.exit_code, 0, indexed.reason);

  const stacked = svmPaidTx();
  stacked.transaction.message.instructions = [
    { programId: TOKEN, parsed: { type: 'transfer', info: { source: DEST, destination: DEST2, amount: '1' } } },
    stacked.transaction.message.instructions[0],
  ];
  stacked.meta.innerInstructions = [{
    index: 1,
    instructions: [
      { ...stacked.transaction.message.instructions[1], stackHeight: 1 },
      {
        programId: TOKEN,
        stackHeight: 2,
        parsed: { type: 'transferChecked', info: { source: DEST, destination: DEST2, mint: MINT, tokenAmount: { amount: '2000' } } },
      },
      {
        programId: TOKEN,
        stackHeight: 1,
        parsed: { type: 'transferChecked', info: { source: DEST, destination: DEST2, mint: MINT, tokenAmount: { amount: '1' } } },
      },
    ],
  }];
  const stackedResult = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => stacked,
  });
  assert.equal(stackedResult.exit_code, 0, stackedResult.reason);

  const shared = evidence([
    {
      kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${SVM_CHANNEL}:2000` },
      payer: PAYER, recipient: OWNER, asset: MINT, transaction: '',
    },
    {
      kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST2}:2000` },
      payer: PAYER, recipient: OWNER, asset: MINT, transaction: '',
    },
    {
      kind: 'channel_sweep', network: SVM_NETWORK, channel_id: SVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      payout_tx: SIG, recipient: OWNER, asset: MINT,
    },
    {
      kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST2,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      payout_tx: SIG, recipient: OWNER, asset: MINT,
    },
  ]);
  const sharedResult = await evaluateVoucherEvidence({
    document: shared, offline: false, fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(sharedResult.exit_code, 1);
  assert.equal(sharedResult.reason, 'voucher_sweep_channel_mismatch');

  const inherited = evidence([
    {
      kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${SVM_CHANNEL}:2000` },
      payer: PAYER, recipient: OWNER, asset: MINT, transaction: '',
    },
    {
      kind: 'channel_sweep', network: SVM_NETWORK, channel_id: SVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      payout_tx: SIG,
    },
  ]);
  const inheritedResult = await evaluateVoucherEvidence({
    document: inherited, offline: false, fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(inheritedResult.exit_code, 0, inheritedResult.reason);

  const badSigTx = await evaluateVoucherEvidence({
    document: svmDoc({ payout_tx: 'not-a-signature' }),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(badSigTx.reason, 'voucher_sweep_tx_invalid');
  const missingPayout = await evaluateVoucherEvidence({
    document: svmDoc({ payout_tx: '' }),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(missingPayout.reason, 'voucher_sweep_tx_missing');
  assert.equal(missingPayout.exit_code, 2);
});

test('lineage keeps locator dedup, bad locator, and mixed payment exits', async () => {
  const key = syntheticIssuerKey('r2-gate-lineage');
  const history = signedHistory(key);
  const first = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f1',
    rowHash: 'f1'.repeat(32),
    loc: locator(),
  });
  const second = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f2',
    rowHash: 'f2'.repeat(32),
    loc: locator({ dest: DEST2 }),
  });
  const BOOK = 'ab'.repeat(16);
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
        receipt_hash: hashes[1] || hashes[0],
        task_id: (receipts[1] || receipts[0]).task_id,
        book_ref: BOOK,
        payment_key: { chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', tx_ref: SIG, asset: MINT, payer: PAYER, auth_nonce: null },
      },
      cross_book: false,
      parent_consent: 'same_book',
      anchor_ref: null,
    };
    const edges = receipts.length < 2 ? [] : (() => {
      const canonical = jcsCanonicalize(body);
      const rowHash = createHash('sha256').update(canonical).digest('hex');
      const encoded = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid })).toString('base64url');
      const input = `${encoded}.${Buffer.from(canonical).toString('base64url')}`;
      const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
      return [{ ...body, row_hash: rowHash, signature: { alg: 'ES256', kid: key.kid, jws: `${input}.${sig.toString('base64url')}` } }];
    })();
    return evaluateLineage({
      offline: true,
      history,
      bundle: {
        schema: 'x402.lineage_bundle.v1',
        bundle_version: 1,
        exported_at: '2024-06-01T00:00:00Z',
        root_receipt_hash: hashes[0],
        receipts: receipts.map((receipt, index) => ({ receipt, receipt_hash: hashes[index] })),
        edges,
        opaque_nodes: [],
      },
    });
  }

  const distinct = await reportFor([first, second]);
  assert.equal(distinct.result, 'verified', JSON.stringify(distinct));
  assert.equal(distinct.verified_receipt_count, 2);

  const bad = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f3',
    rowHash: 'f3'.repeat(32),
    loc: locator({ top: -1 }),
  });
  const badResult = await reportFor([bad]);
  assert.equal(badResult.result, 'invalid', JSON.stringify(badResult));

  const bare = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f4',
    rowHash: 'f4'.repeat(32),
  });
  const mixed = await reportFor([first, bare]);
  assert.equal(mixed.result, 'invalid', JSON.stringify(mixed));
  assert.equal(mixed.reason, 'lineage_payment_conflict');

  const conflict = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000f5',
    rowHash: 'f5'.repeat(32),
    loc: locator({ amount: '1999' }),
  });
  const conflictResult = await reportFor([first, conflict]);
  assert.equal(conflictResult.result, 'invalid', JSON.stringify(conflictResult));
});
