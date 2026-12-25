/**
 * Boundary and one-operand cases for the remaining delta mutants.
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
const { verifyPayerBinding } = await import('../dist/payer.js');
const {
  locateTransferInstruction,
  parseTransferIx,
  paymentRefCluster,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');
const {
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  normalizeVoucherClaim,
  parseVoucherEvidenceText,
} = await import('../dist/voucher-evidence.js');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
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
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g10-'));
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

function fixtureReceipt(paymentPatch = {}, receiptPatch = {}) {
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
  return { receipt: { ...receipt, ...receiptPatch }, key, payment, claims };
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

function holder({ key, taskId, rowHash, loc, ref = `solana:${SIG}`, paymentPatch = {} }) {
  const payment = { rail: 'usdc', ref, asset: MINT, gross_amount: '2000', payee: OWNER, ...paymentPatch };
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
    signed_max_claimable: '5000', payer: EVM_PAYER, recipient: EVM_RECIPIENT, asset: EVM_ASSET, ...patch,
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
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ],
      innerInstructions: patch.innerInstructions,
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: patch.keys || [DEST, SOURCE, PAYER, TOKEN, TOKEN_2022],
        instructions: patch.instructions || [{
          programId: TOKEN,
          parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
        }],
      },
    },
  };
}

function rawAmount(opcode, amount, extra = Buffer.alloc(0)) {
  const body = Buffer.alloc(8);
  body.writeBigUInt64LE(BigInt(amount));
  return encodeBase58(Buffer.concat([Buffer.from([opcode]), body, extra]));
}

test('receipt verdict reason stays invalid when only the locator fails', async () => {
  const bad = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
  const verified = await verifyReceipt(bad.receipt, { trustedKids: [bad.key.kid], checkPayer: false, offline: true });
  assert.equal(verified.issuer_signature.valid, true);
  assert.deepEqual(verified.errors, ['transfer_ix_mint_mismatch']);
  assert.equal(verified.overall, 'failed');
  assert.equal(verified.verdict.exit_code, 1);
  assert.equal(verified.verdict.result, 'invalid');
  assert.equal(verified.verdict.reason, 'invalid');

  const mismatch = fixtureReceipt();
  mismatch.receipt.payment = { ...mismatch.receipt.payment, gross_amount: '2001' };
  const claimFail = await verifyReceipt(mismatch.receipt, { trustedKids: [mismatch.key.kid], checkPayer: false, offline: true });
  assert.equal(claimFail.overall, 'failed');
  assert.equal(claimFail.verdict.exit_code, 1);
  assert.equal(claimFail.verdict.reason, 'claim_mismatch');

  const good = fixtureReceipt();
  const passing = await checkReceiptInput(writeTemp('pass-bind.json', {
    ...good.receipt,
    payer_binding: undefined,
  }), { offline: true, trustedKids: [good.key.kid], checkPayer: false });
  assert.notEqual(passing.verdict.reason, 'payer_binding_invalid');

  const bound = fixtureReceipt();
  const unchecked = await checkReceiptInput(writeTemp('unchecked-bind.json', {
    ...bound.receipt,
    payer_binding: { status: 'Signed', binding: { nope: true }, payer_salt: '00' },
  }), { offline: true, trustedKids: [bound.key.kid], checkPayer: false });
  assert.equal(unchecked.verdict.payer_binding.checked, false);
  assert.equal(unchecked.verdict.payer_binding.valid, false);
  assert.notEqual(unchecked.verdict.reason, 'payer_binding_invalid');
});

test('CLI receipt path changes when voucher evidence is attached', () => {
  const receipt = fixtureReceipt();
  const receiptPath = writeTemp('receipt.json', receipt.receipt);
  const alone = runCli([receiptPath, '--offline', '--json']);
  assert.equal(alone.status === 0 || alone.status === 1 || alone.status === 2, true, alone.stdout + alone.stderr);
  const aloneBody = JSON.parse(alone.stdout);
  assert.equal(aloneBody.voucher_evidence, undefined);

  const voucher = writeTemp('voucher.json', {
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim()],
  });
  const combined = runCli([receiptPath, '--offline', '--json', '--voucher-evidence', voucher]);
  const combinedBody = JSON.parse(combined.stdout);
  assert.equal(combinedBody.voucher_evidence.exit_code, 0);
  assert.equal(combinedBody.voucher_evidence.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
  assert.equal(typeof combinedBody.exit_code, 'number');

  const text = runCli([receiptPath, '--offline', '--voucher-evidence', voucher]);
  assert.match(text.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);
  assert.equal(text.stdout.includes('"voucher_evidence"'), false);

  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: '11'.repeat(32),
    exported_at: '2024-06-02T00:00:00Z', receipts: [], edges: [], opaque_nodes: [],
  });
  const incomplete = runCli(['--offline', '--json', '--lineage', lineage, '--voucher-evidence', voucher]);
  assert.equal(incomplete.status, 2, incomplete.stdout + incomplete.stderr);
  assert.equal(JSON.parse(incomplete.stdout).exit_code, 2);
  assert.equal(JSON.parse(incomplete.stdout).reason, 'lineage_incomplete');
});

test('locator parser, raw decode, and authority boundaries', async () => {
  assert.equal(parseTransferIx(locator()).ok, true);
  assert.equal(parseTransferIx({ ...locator(), extra: 1 }).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx({ genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST }).reason, 'transfer_ix_malformed');
  assert.equal(paymentRefCluster(null), null);
  assert.equal(paymentRefCluster(''), null);
  assert.equal(paymentRefCluster(`solana:${SIG}`).genesis, MAINNET);
  assert.equal(paymentRefCluster(`solana-devnet:${SIG}`).genesis, DEVNET);
  assert.equal(paymentRefCluster('base:abc'), null);

  const leading = parsedTx({
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 0, 2],
      data: `1${rawAmount(3, 2000)}`,
    }],
  });
  assert.equal(locateTransferInstruction(leading, locator()).ok, false);
  assert.equal(locateTransferInstruction(leading, locator()).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(parsedTx({
    instructions: [{ programIdIndex: 3, accounts: [1, 0, 2], data: rawAmount(3, 2000) }],
  }), locator()).transfer.amount, '2000');

  const token2022 = parsedTx({
    instructions: [{
      programIdIndex: 4,
      accounts: [1, 0, 2],
      data: rawAmount(3, 2000),
    }],
  });
  assert.equal(locateTransferInstruction(token2022, locator()).ok, true);

  const namedProgram = parsedTx({
    instructions: [{
      program: 'spl-token',
      accounts: [SOURCE, DEST, PAYER],
      data: rawAmount(3, 2000),
    }],
  });
  assert.equal(locateTransferInstruction(namedProgram, locator()).ok, true);

  const emptyAccount = parsedTx({
    instructions: [{
      programId: TOKEN,
      accounts: ['', DEST, PAYER],
      parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  });
  assert.equal(locateTransferInstruction(emptyAccount, locator()).ok, true);

  const indexAccount = parsedTx({
    instructions: [{
      programId: TOKEN,
      accounts: [1, 0, 2],
      data: rawAmount(3, 2000),
    }],
  });
  assert.equal(locateTransferInstruction(indexAccount, locator()).transfer.dest, DEST);

  const opcodeOnly = parsedTx({
    instructions: [{ programId: TOKEN, accounts: [1, 0, 2], data: encodeBase58(Buffer.from([3])) }],
  });
  assert.equal(locateTransferInstruction(opcodeOnly, locator()).ok, false);
  assert.equal(locateTransferInstruction(opcodeOnly, locator()).reason, 'transfer_ix_instruction_mismatch');

  const checked = parsedTx({
    instructions: [{
      programId: TOKEN,
      accounts: [1, 3, 0, 2],
      data: rawAmount(12, 2000, Buffer.from([6])),
    }],
  });
  assert.equal(locateTransferInstruction(checked, locator()).ok, true);
  assert.equal(locateTransferInstruction(checked, locator()).transfer.mint, TOKEN);

  const shortChecked = parsedTx({
    instructions: [{
      programId: TOKEN,
      accounts: [1, 3, 0, 2],
      data: rawAmount(12, 2000),
    }],
  });
  assert.equal(locateTransferInstruction(shortChecked, locator()).ok, false);

  const missingRawDest = parsedTx({
    instructions: [{ programId: TOKEN, accounts: [1], data: rawAmount(3, 2000) }],
  });
  assert.equal(locateTransferInstruction(missingRawDest, locator()).reason, 'transfer_ix_instruction_mismatch');

  const topPast = locateTransferInstruction(parsedTx(), locator({ top: 1 }));
  assert.equal(topPast.ok, false);
  assert.equal(topPast.exit, 1);
  assert.equal(topPast.reason, 'transfer_ix_instruction_mismatch');

  const innerMissing = locateTransferInstruction(parsedTx(), locator({ inner: 0 }));
  assert.equal(innerMissing.ok, false);
  assert.equal(innerMissing.exit, 2);
  assert.equal(innerMissing.reason, 'transfer_ix_inner_instructions_missing');

  const innerPast = locateTransferInstruction(parsedTx({
    innerInstructions: [{ index: 0, instructions: [] }],
  }), locator({ inner: 0 }));
  assert.equal(innerPast.ok, false);
  assert.equal(innerPast.exit, 1);

  const emptyOwner = parsedTx({
    pre: [
      { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      { accountIndex: 1, mint: MINT, owner: '', uiTokenAmount: { amount: '10000' } },
    ],
    post: [
      { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      { accountIndex: 1, mint: MINT, owner: '', uiTokenAmount: { amount: '8000' } },
    ],
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, amount: '2000' } },
    }],
  });
  const emptyOwnerOnline = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), payerWallet: PAYER, payee: OWNER,
    fetchTransaction: async () => emptyOwner,
  });
  assert.equal(emptyOwnerOnline.exit, 2);
  assert.equal(emptyOwnerOnline.reason, 'payer_unchecked');

  const ownerChanged = parsedTx({
    post: [
      { accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '2000' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
    ],
  });
  const changed = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), payerWallet: PAYER, payee: OWNER,
    fetchTransaction: async () => ownerChanged,
  });
  assert.equal(changed.exit, 1);
  assert.equal(changed.reason, 'transfer_ix_owner_changed');

  const setAuth = parsedTx({
    instructions: [
      { programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } },
      { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: DEST, source: SOURCE } } },
    ],
  });
  const authority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => setAuth,
  });
  assert.equal(authority.reason, 'transfer_ix_owner_changed');

  const setAuthSource = parsedTx({
    instructions: [
      { programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } },
      { programId: TOKEN, parsed: { type: 'setAuthority', info: { source: DEST } } },
    ],
  });
  const authoritySource = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => setAuthSource,
  });
  assert.equal(authoritySource.reason, 'transfer_ix_owner_changed');

  const rawAuth = parsedTx({
    instructions: [
      { programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } },
      { programId: TOKEN, accounts: [0], data: encodeBase58(Buffer.from([6, 1])) },
    ],
  });
  const rawAuthority = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), fetchTransaction: async () => rawAuth,
  });
  assert.equal(rawAuthority.reason, 'transfer_ix_owner_changed');

  const newDest = parsedTx({
    pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
    post: [
      { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
    ],
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  });
  const created = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ dest: OWNER }), payee: OWNER,
    fetchTransaction: async () => newDest,
  });
  assert.equal(created.exit, 0, created.reason);
  assert.equal(created.valid, true);

  const equalCredit = parsedTx({
    post: [
      { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
    ],
  });
  const short = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000',
    fetchTransaction: async () => equalCredit,
  });
  assert.equal(short.exit, 1);
  assert.equal(short.reason, 'transfer_ix_credit_short');
  assert.equal(short.credited, '0');

  const payeeDirect = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ dest: DEST }), payee: DEST,
    fetchTransaction: async () => parsedTx(),
  });
  assert.equal(payeeDirect.exit, 0, payeeDirect.reason);

  const noSource = parsedTx({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  });
  assert.equal(locateTransferInstruction(noSource, locator()).ok, true);
  assert.equal(locateTransferInstruction(noSource, locator()).transfer.source, null);

  const blankSource = parsedTx({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, source: '', destination: DEST, authority: PAYER, amount: '2000' } },
    }],
  });
  assert.equal(locateTransferInstruction(blankSource, locator()).ok, true);
  assert.equal(locateTransferInstruction(blankSource, locator()).transfer.source, null);
});

test('payer binding reports each transfer locator outcome', async () => {
  const payment = {
    ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator(),
  };
  const pass = await verifyPayerBinding({
    payment, caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => parsedTx() });
  assert.equal(pass.checked, true);
  assert.equal(pass.valid, true);
  assert.equal(pass.reason ?? null, null);

  const missingRpc = await verifyPayerBinding({
    payment, caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => { throw new Error('rpc'); } });
  assert.equal(missingRpc.checked, false);
  assert.equal(missingRpc.valid, false);

  const payerMismatch = await verifyPayerBinding({
    payment, caller_binding: { payer_wallet: OWNER },
  }, { fetchSolanaTransactionFinalized: async () => parsedTx() });
  assert.equal(payerMismatch.valid, false);
  assert.match(String(payerMismatch.reason), /^payer_mismatch:/);

  const payeeMismatch = await verifyPayerBinding({
    payment: { ...payment, payee: PAYER }, caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => parsedTx() });
  assert.equal(payeeMismatch.valid, false);
  assert.match(String(payeeMismatch.reason), /^payee_mismatch:/);
});

test('voucher normalizer and sweep boundaries stay exact', async () => {
  assert.equal(normalizeVoucherClaim(claim({ network: '' })).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim({ ...claim(), channel_id: undefined, signed_max_claimable: undefined, commitmentId: `${EVM_CHANNEL}:5000` }).ok, true);
  assert.equal(normalizeVoucherClaim(claim({ channel_id: undefined })).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim(claim({ signed_max_claimable: undefined })).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim(claim({ signed_max_claimable: undefined, charged_cumulative_amount: '1' })).reason, 'voucher_charged_without_signed_max');
  assert.equal(normalizeVoucherClaim({ ...claim(), reference: { type: 'voucher_commitment', value: 'nocolon' } }).reason, 'voucher_commitment_malformed');
  assert.equal(normalizeVoucherClaim({ ...claim(), reference: { type: 'other', value: `${EVM_CHANNEL}:5000` } }).reason, 'voucher_reference_malformed');
  assert.equal(normalizeVoucherClaim(claim({ transaction: '0xabc' })).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim(claim({ transaction: '' })).ok, true);
  assert.equal(normalizeVoucherClaim(claim({ charged_cumulative_amount: '5000' })).ok, true);
  assert.equal(normalizeVoucherClaim(claim({ charged_cumulative_amount: '5001' })).reason, 'voucher_charged_exceeds_signed_max');

  const decreased = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim({ signed_max_claimable: '5000' }), claim({ signed_max_claimable: '4000' })],
  });
  assert.equal(decreased.reason, 'voucher_cumulative_decreased');
  const sameCeiling = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim({ signed_max_claimable: '4000' }), claim({ signed_max_claimable: '5000', charged_cumulative_amount: '1000' })],
  });
  assert.equal(sameCeiling.exit_code, 0, sameCeiling.reason);
  assert.equal(sameCeiling.channels[0].pending, '1000');
  assert.equal(sameCeiling.channels[0].latest_cumulative, '5000');

  const missingParty = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [claim({ recipient: undefined })],
  });
  assert.equal(missingParty.reason, 'voucher_party_invalid');

  assert.equal(parseVoucherEvidenceText('01').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('1.').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('x'.repeat(2 * 1024 * 1024 + 1)).reason, 'voucher_input_limit_exceeded');
  assert.equal(parseVoucherEvidenceText('{"schema":"chit402.voucher_evidence.v1","rows":[]}').ok, true);

  const sweepDoc = (patch = {}) => ({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim({ signed_max_claimable: '2000' }),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`, ...patch,
      },
    ],
  });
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
  const claimLog = (patch = {}) => ({
    address: EVM_SETTLEMENT,
    topics: ['0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd', EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${(2000).toString(16).padStart(64, '0')}${(2000).toString(16).padStart(64, '0')}`,
    blockNumber: '0xf',
    transactionIndex: '0x0',
    ...patch,
  });
  const online = (doc, logs) => evaluateVoucherEvidence({
    document: doc, offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => logs,
  });

  const paid = await online(sweepDoc(), [claimLog()]);
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(paid.result, 'verified');
  assert.equal(paid.label, null);

  const inherited = await online(sweepDoc(), [claimLog()]);
  assert.equal(inherited.exit_code, 0, inherited.reason);

  const wrongTopic = await online(sweepDoc(), [claimLog({ topics: ['0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd', EVM_CHANNEL_B] })]);
  assert.equal(wrongTopic.exit_code, 1);
  assert.equal(wrongTopic.reason, 'voucher_sweep_channel_mismatch');

  const shortData = await online(sweepDoc(), [claimLog({ data: '0x1234' })]);
  assert.equal(shortData.exit_code, 1);

  const laterClaim = await online(sweepDoc(), [claimLog({ blockNumber: '0x10', transactionIndex: '0x2' })]);
  assert.equal(laterClaim.exit_code, 1);

  const sameBlockEarlier = await online(sweepDoc(), [claimLog({ blockNumber: '0x10', transactionIndex: '0x0' })]);
  assert.equal(sameBlockEarlier.exit_code, 0, sameBlockEarlier.reason);

  const badTx = await evaluateVoucherEvidence({
    document: sweepDoc({ payout_tx: '0x1234' }), offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog()],
  });
  assert.equal(badTx.exit_code, 1);
  assert.equal(badTx.reason, 'voucher_sweep_tx_invalid');

  const sharedConflict = evaluateVoucherEvidenceOffline({
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      claim({ signed_max_claimable: '2000' }),
      claim({ channel_id: EVM_CHANNEL_B, signed_max_claimable: '2000', recipient: EVM_PAYER }),
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`,
      },
      {
        kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL_B,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_PAYER,
      },
    ],
  });
  assert.equal(sharedConflict.exit_code, 0, sharedConflict.reason);
  const conflictOnline = await evaluateVoucherEvidence({
    document: {
      schema: 'chit402.voucher_evidence.v1',
      rows: [
        claim({ signed_max_claimable: '2000' }),
        claim({ channel_id: EVM_CHANNEL_B, signed_max_claimable: '2000', recipient: EVM_PAYER }),
        {
          kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
          settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
          payout_tx: `0x${'22'.repeat(32)}`,
        },
        {
          kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL_B,
          settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
          payout_tx: `0x${'22'.repeat(32)}`, recipient: EVM_PAYER,
        },
      ],
    },
    offline: false,
    fetchEvmReceipt: async () => receipt,
    fetchEvmTransaction: async () => tx,
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [claimLog()],
  });
  assert.equal(conflictOnline.exit_code, 1);
  assert.equal(conflictOnline.reason, 'voucher_sweep_mismatch');
});

test('SVM distribute parsing rejects one bad field and credits the recipient', async () => {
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
  const doc = {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
      { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT },
    ],
  };
  const ok = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => svm });
  assert.equal(ok.exit_code, 0, ok.reason);

  const indexed = JSON.parse(JSON.stringify(svm));
  indexed.transaction.message.instructions[0].programId = undefined;
  indexed.transaction.message.instructions[0].programIdIndex = 7;
  const byIndex = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => indexed });
  assert.equal(byIndex.exit_code, 0, byIndex.reason);

  const badIndex = JSON.parse(JSON.stringify(indexed));
  badIndex.transaction.message.instructions[0].programIdIndex = 8;
  const indexMiss = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => badIndex });
  assert.equal(indexMiss.exit_code, 1);
  assert.equal(indexMiss.reason, 'voucher_sweep_not_settle');

  const zeroShare = Buffer.alloc(2);
  zeroShare.writeUInt16LE(0);
  const zeroData = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), zeroShare]));
  const zero = JSON.parse(JSON.stringify(svm));
  zero.transaction.message.instructions[0].data = zeroData;
  const zeroRun = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => zero });
  assert.equal(zeroRun.exit_code, 1);
  assert.equal(zeroRun.reason, 'voucher_sweep_mismatch');

  const raw = Buffer.alloc(9);
  raw[0] = 3;
  raw.writeBigUInt64LE(2000n, 1);
  const rawIx = JSON.parse(JSON.stringify(svm));
  rawIx.meta.innerInstructions[0].instructions = [{ programId: TOKEN, accounts: [3, 0], data: encodeBase58(raw) }];
  const rawOk = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => rawIx });
  assert.equal(rawOk.exit_code, 0, rawOk.reason);

  const rawChecked = Buffer.alloc(10);
  rawChecked[0] = 12;
  rawChecked.writeBigUInt64LE(2000n, 1);
  rawChecked[9] = 6;
  const checkedIx = JSON.parse(JSON.stringify(svm));
  checkedIx.meta.innerInstructions[0].instructions = [{ programId: TOKEN, accounts: [3, 4, 0], data: encodeBase58(rawChecked) }];
  const checkedOk = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => checkedIx });
  assert.equal(checkedOk.exit_code, 0, checkedOk.reason);

  const noInner = JSON.parse(JSON.stringify(svm));
  delete noInner.meta.innerInstructions;
  const missingInner = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => noInner });
  assert.equal(missingInner.exit_code, 2);
  assert.equal(missingInner.reason, 'voucher_sweep_not_finalized');

  const stacked = JSON.parse(JSON.stringify(svm));
  stacked.meta.innerInstructions[0].instructions = [
    { programId: CHANNELS, accounts: svm.transaction.message.instructions[0].accounts, data, stackHeight: 2 },
    { programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } }, stackHeight: 3 },
    { programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '1' } } }, stackHeight: 2 },
  ];
  stacked.transaction.message.instructions = [{ programId: TOKEN, data: encodeBase58(Buffer.from([1])) }];
  const nested = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => stacked });
  assert.equal(nested.exit_code, 0, nested.reason);

  const leadingZero = JSON.parse(JSON.stringify(svm));
  leadingZero.transaction.message.instructions[0].data = `1${data}`;
  const zeroPrefix = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => leadingZero });
  assert.equal(zeroPrefix.exit_code, 1);

  const sigMismatch = JSON.parse(JSON.stringify(svm));
  sigMismatch.transaction.signatures = ['1'.repeat(64)];
  const badSig = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => sigMismatch });
  assert.equal(badSig.exit_code, 1);
  assert.equal(badSig.reason, 'voucher_sweep_signature_mismatch');

  const failedTx = JSON.parse(JSON.stringify(svm));
  failedTx.meta.err = { InstructionError: [0, 'Custom'] };
  const failed = await evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => failedTx });
  assert.equal(failed.exit_code, 1);
  assert.equal(failed.reason, 'voucher_sweep_tx_failed');
});

test('lineage locator reads stay tied to a verified Solana payment', async () => {
  const key = syntheticIssuerKey('r2-gate10');
  const history = historyFor(key);
  const good = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000010a1', rowHash: 'a1'.repeat(32), loc: locator(),
  });
  const verified = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: good.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: good.inclusion.leaf, receipt: good }],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(verified.result, 'verified', JSON.stringify({ result: verified.result, reason: verified.reason }));

  const bare = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000010a2', rowHash: 'a2'.repeat(32),
  });
  const bareReport = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: bare.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: bare.inclusion.leaf, receipt: bare }],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(bareReport.result, 'verified', JSON.stringify({ result: bareReport.result, reason: bareReport.reason }));

  const outerOnly = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000010a3', rowHash: 'a3'.repeat(32),
  });
  outerOnly.payment = { ...outerOnly.payment, transfer_ix: locator() };
  const unsigned = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: outerOnly.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: outerOnly.inclusion.leaf, receipt: outerOnly }],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(unsigned.result, 'invalid');
  assert.equal(unsigned.reason, 'signature_invalid');

  const mixedA = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000010a4', rowHash: 'a4'.repeat(32), loc: locator(),
  });
  const mixedB = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000010a5', rowHash: 'a5'.repeat(32),
  });
  const mixed = await evaluateLineage({
    offline: true, history, trustedKids: [key.kid],
    bundle: {
      schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: mixedA.inclusion.leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [
        { receipt_hash: mixedA.inclusion.leaf, receipt: mixedA },
        { receipt_hash: mixedB.inclusion.leaf, receipt: mixedB },
      ],
      edges: [], opaque_nodes: [],
    },
  });
  assert.equal(mixed.result, 'incomplete', JSON.stringify({ result: mixed.result, reason: mixed.reason }));
});
