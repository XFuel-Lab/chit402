/**
 * Assertion-dense probes for remaining delta mutants.
 * Exit 0 only when every observable boundary matches the current implementation.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

await import('./dist-built.mjs');

const { verifyReceipt } = await import('../dist/index.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage } = await import('../dist/lineage-rows.js');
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
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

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
function rawAmount(opcode, amount, extra = Buffer.alloc(0)) {
  const body = Buffer.alloc(8);
  body.writeBigUInt64LE(BigInt(amount));
  return encodeBase58(Buffer.concat([Buffer.from([opcode]), body, extra]));
}
function parsedTx(patch = {}) {
  return {
    meta: patch.meta === undefined ? {
      err: null,
      preTokenBalances: patch.pre === undefined ? [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      ] : patch.pre,
      postTokenBalances: patch.post === undefined ? [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: patch.credited || '2000' } },
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      ] : patch.post,
      innerInstructions: patch.innerInstructions,
    } : patch.meta,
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
function evidence(rows) { return { schema: 'chit402.voucher_evidence.v1', rows }; }
function padAddr(addr) { return addr.replace(/^0x/, '').toLowerCase().padStart(64, '0'); }
function settleInput() { return `0x9db32a8f${padAddr(EVM_RECIPIENT)}${padAddr(EVM_ASSET)}`; }
function transferLog(amount) {
  return {
    address: EVM_ASSET,
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${padAddr(EVM_SETTLEMENT)}`, `0x${padAddr(EVM_RECIPIENT)}`],
    data: `0x${BigInt(amount).toString(16).padStart(64, '0')}`,
  };
}
function channelLog(claimed = 2000, blockNumber = '0xf', transactionIndex = '0x0', extra = {}) {
  const word = (value) => BigInt(value).toString(16).padStart(64, '0');
  return {
    address: EVM_SETTLEMENT,
    topics: [EVM_CLAIMED_TOPIC, EVM_CHANNEL, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
    data: `0x${word(claimed)}${word(claimed)}`,
    blockNumber,
    transactionIndex,
    ...extra,
  };
}
function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-kill-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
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
function historyFor(key) {
  return {
    schema: 'xfuel.issuer_history.v2',
    entries: [{ kid: key.kid, jwk: key.publicJwk, alg: 'ES256', not_before: '2020-01-01T00:00:00Z', not_after: null, status: 'active', revoked_at: null }],
  };
}
function holder({ key, taskId, rowHash, loc, ref = `solana:${SIG}`, paymentPatch = {}, outerPatch = {}, signPayment = true }) {
  const payment = { rail: 'usdc', ref, asset: MINT, gross_amount: '2000', payee: OWNER, ...paymentPatch };
  if (loc) payment.transfer_ix = loc;
  const signedPayment = signPayment ? payment : { ...payment };
  if (!signPayment) delete signedPayment.transfer_ix;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment: signedPayment, caller_binding: { payer_wallet: PAYER } };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId, row_hash: rowHash, payment: { ...payment, ...outerPatch }, caller_binding: claims.caller_binding,
    issuer_signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key) },
    book_chain: { row_hash: rowHash, issuer_signature: { alg: 'ES256', kid: key.kid, jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key) } },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}

const loc = locator();

test('boundary assertions kill remaining delta mutants', async () => {
assert.equal(paymentRefCluster(`solana:${SIG}`).signature, SIG);
assert.equal(paymentRefCluster(` solana:${SIG}`), null);
assert.equal(paymentRefCluster(`solana:${SIG} `), null);
assert.equal(paymentRefCluster(`solana: ${SIG}`), null);
assert.equal(paymentRefCluster(''), null);
assert.equal(paymentRefCluster(null), null);

assert.equal(parseTransferIx(locator({ top: 0 })).ok, true);
assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
assert.equal(parseTransferIx(locator({ top: 65536 })).ok, false);
assert.equal(parseTransferIx(locator({ inner: 0 })).ok, true);
assert.equal(parseTransferIx(locator({ inner: 65534 })).ok, true);
assert.equal(parseTransferIx(locator({ inner: 65535 })).ok, false);
assert.equal(parseTransferIx({ amount: '2000', dest: DEST, genesis: MAINNET, inner: null, mint: MINT, top: 0 }).ok, true);
assert.equal(parseTransferIx({ amount: '2000', dest: DEST, genesis: MAINNET, inner: null, mint: MINT }).reason, 'transfer_ix_malformed');
assert.equal(parseTransferIx({ amount: '2000', dest: DEST, genesis: MAINNET, inner: null, mint: MINT, top: 0, z: 1 }).reason, 'transfer_ix_malformed');

assert.equal(locateTransferInstruction(parsedTx(), loc).ok, true);
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programIdIndex: 3, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } }] }), loc).ok, true);
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programIdIndex: 4, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programIdIndex: -1, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programIdIndex: 1.5, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, accounts: [1, 0, 2], data: rawAmount(3, 2000) }] }), loc).ok, true);
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, accounts: ['', 0, 2], data: rawAmount(3, 2000) }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, accounts: [1, '', 2], data: rawAmount(3, 2000) }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, accounts: [1, 4, 2], data: rawAmount(3, 2000) }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, accounts: [1, 0, 2], data: '' }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, accounts: [1, 0, 2], data: encodeBase58(Buffer.from([3, 1, 2])) }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({
  keys: [DEST, SOURCE, PAYER, MINT, TOKEN],
  instructions: [{ programId: TOKEN, accounts: [1, 3, 0, 2], data: rawAmount(12, 2000, Buffer.from([6])) }],
}), loc).ok, true);
assert.equal(locateTransferInstruction(parsedTx({
  keys: [DEST, SOURCE, PAYER, MINT, TOKEN],
  instructions: [{ programId: TOKEN, accounts: [1, 3, '', 2], data: rawAmount(12, 2000, Buffer.from([6])) }],
}), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({
  keys: [DEST, SOURCE, PAYER, MINT, TOKEN],
  instructions: [{ programId: TOKEN, accounts: [1, '', 0, 2], data: rawAmount(12, 2000, Buffer.from([6])) }],
}), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: null } }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [{ programId: TOKEN, parsed: 'transfer' }] }), loc).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({ instructions: [] }), locator({ top: 0 })).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx(), locator({ top: 1 })).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({
  innerInstructions: [{ index: 0, instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } }] }],
}), locator({ inner: 0 })).ok, true);
assert.equal(locateTransferInstruction(parsedTx({
  innerInstructions: [{ index: 0, instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } }] }],
}), locator({ inner: 1 })).reason, 'transfer_ix_instruction_mismatch');
assert.equal(locateTransferInstruction(parsedTx({
  pre: [
    { accountIndex: 0, mint: MINT, owner: '', uiTokenAmount: { amount: '0' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
  ],
  post: [
    { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
  ],
}), loc).ok, true);

const online = (tx, extra = {}) => verifySolanaTransferIxOnline({
  paymentRef: `solana:${SIG}`, locator: extra.locator || loc,
  payerWallet: extra.payerWallet === undefined ? PAYER : extra.payerWallet,
  payee: extra.payee === undefined ? OWNER : extra.payee,
  settledAmount: extra.settledAmount,
  fetchTransaction: async () => tx,
});
assert.equal((await online(parsedTx())).exit, 0);
assert.equal((await online(parsedTx({ credited: '2000' }))).credited, '2000');
assert.equal((await online(parsedTx({
  pre: [
    { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
  ],
  credited: '2000',
}))).reason, 'transfer_ix_credit_short');
assert.equal((await online(parsedTx({
  pre: [
    { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '1999' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
  ],
  credited: '2000',
  instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '1' } } }],
}), { locator: locator({ amount: '1' }), settledAmount: '1' })).exit, 0);
assert.equal((await online(parsedTx({ meta: null }))).reason, 'payer_unchecked');
assert.equal((await online(parsedTx({ pre: null }))).reason, 'payer_unchecked');
assert.equal((await online(parsedTx({
  pre: [{ accountIndex: 1, mint: DEST, owner: PAYER, uiTokenAmount: { amount: '10000' } }, { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }],
}))).reason, 'transfer_ix_instruction_mismatch');
assert.equal((await online(parsedTx({
  instructions: [
    { programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } },
    { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: DEST } } },
  ],
}))).reason, 'transfer_ix_owner_changed');
assert.equal((await online(parsedTx({
  instructions: [
    { programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } },
    { programId: TOKEN, parsed: { type: 'setAuthority', info: { source: SOURCE } } },
  ],
}))).reason, 'transfer_ix_owner_changed');
assert.equal((await online(parsedTx({
  instructions: [
    { programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: DEST, authority: PAYER, amount: '2000' } } },
    { programId: TOKEN, parsed: { type: 'setAuthority', info: {} } },
  ],
}))).exit, 0);
assert.equal((await online(parsedTx(), { payee: DEST })).exit, 0);
assert.equal((await online(parsedTx({
  keys: [RECIPIENT_TOKEN, SOURCE, PAYER, TOKEN],
  instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: { source: SOURCE, destination: RECIPIENT_TOKEN, authority: PAYER, amount: '2000' } } }],
  pre: [
    { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
  ],
  post: [
    { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
  ],
}), { locator: locator({ dest: OWNER }), payee: OWNER })).exit, 0);
assert.equal((await online(parsedTx({
  post: [
    { accountIndex: 0, mint: MINT, owner: '', uiTokenAmount: { amount: '2000' } },
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
  ],
  pre: [
    { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
  ],
}), { locator: locator({ dest: OWNER }), payee: OWNER })).reason, 'transfer_ix_instruction_mismatch');

assert.equal(normalizeVoucherClaim(claim()).ok, true);
assert.equal(normalizeVoucherClaim({ ...claim(), network: '' }).reason, 'voucher_network_invalid');
assert.equal(normalizeVoucherClaim({ ...claim(), network: 'eip155:8453' }).ok, true);
assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL }).reason, 'voucher_incomplete');
assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', signed_max_claimable: '5000' }).reason, 'voucher_incomplete');
assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL, charged_cumulative_amount: '1' }).reason, 'voucher_charged_without_signed_max');
assert.equal(normalizeVoucherClaim(claim({ transaction: 'x' })).reason, 'voucher_transaction_forbidden');
assert.equal(normalizeVoucherClaim(claim({ transaction: '' })).ok, true);

assert.equal(evaluateVoucherEvidenceOffline(evidence([claim({ signed_max_claimable: '5000' }), claim({ signed_max_claimable: '4000' })])).reason, 'voucher_cumulative_decreased');
assert.equal(evaluateVoucherEvidenceOffline(evidence([claim({ charged_cumulative_amount: '1000' }), claim({ signed_max_claimable: '6000', charged_cumulative_amount: '1000' })])).exit_code, 0);
assert.equal(evaluateVoucherEvidenceOffline(evidence([claim({ signed_max_claimable: '2000' }), sweep({ settled_delta: '2000' })])).channels[0].pending, '0');
assert.equal(evaluateVoucherEvidenceOffline(evidence([claim({ signed_max_claimable: '2001' }), sweep({ settled_delta: '2000' })])).channels[0].pending, '1');
assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep({ payer: undefined, recipient: undefined, asset: undefined })])).exit_code, 0);
const missingPayer = claim();
delete missingPayer.payer;
assert.equal(evaluateVoucherEvidenceOffline(evidence([missingPayer])).reason, 'voucher_party_invalid');
const missingRecipient = claim();
delete missingRecipient.recipient;
assert.equal(evaluateVoucherEvidenceOffline(evidence([missingRecipient])).reason, 'voucher_party_invalid');
const missingAsset = claim();
delete missingAsset.asset;
assert.equal(evaluateVoucherEvidenceOffline(evidence([missingAsset])).reason, 'voucher_party_invalid');
assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep({ payout_tx: `0x${'22'.repeat(32)} ` })])).reason, 'voucher_sweep_tx_invalid');
assert.equal(evaluateVoucherEvidenceOffline(evidence([claim(), sweep({ payout_tx: ` 0x${'22'.repeat(32)}` })])).reason, 'voucher_sweep_tx_invalid');

const exact = 'x'.repeat(2 * 1024 * 1024);
assert.equal(parseVoucherEvidenceText(exact).ok, false);
assert.equal(parseVoucherEvidenceText('x'.repeat(2 * 1024 * 1024 + 1)).reason, 'voucher_input_limit_exceeded');
assert.equal(parseVoucherEvidenceText('{"a":1,"a":2}').reason, 'voucher_unreadable');
assert.equal(parseVoucherEvidenceText('{"schema":"chit402.voucher_evidence.v1","rows":[]}').ok, true);
assert.equal(parseVoucherEvidenceText('01').reason, 'voucher_unreadable');

const evm = (extra = {}) => evaluateVoucherEvidence({
  document: extra.doc || evidence([claim({ signed_max_claimable: '2000' }), sweep()]),
  offline: false,
  fetchEvmReceipt: extra.receipt || (async () => ({ status: '0x1', blockNumber: extra.block || '0x10', transactionIndex: '0x1', logs: extra.receiptLogs || [transferLog(2000)] })),
  fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
  fetchFinalizedBlock: extra.finalized || (async () => ({ number: '0x20' })),
  fetchEvmLogs: extra.logs || (async () => [channelLog()]),
});
assert.equal((await evm()).exit_code, 0);
assert.equal((await evm({ logs: async () => [channelLog(2000, '0x10', '0x0')] })).exit_code, 0);
assert.equal((await evm({ logs: async () => [channelLog(2000, '0x10', '0x1')] })).reason, 'voucher_sweep_channel_mismatch');
assert.equal((await evm({ logs: async () => [{ ...channelLog(), address: 12 }] })).reason, 'voucher_sweep_channel_mismatch');
assert.equal((await evm({ logs: async () => [{ ...channelLog(), topics: ['0x' + '11'.repeat(32)] }] })).reason, 'voucher_sweep_channel_mismatch');
assert.equal((await evm({ logs: async () => [{ ...channelLog(), blockNumber: '10' }] })).reason, 'voucher_sweep_channel_mismatch');
assert.equal((await evm({ receipt: async () => ({ status: '0x1', blockNumber: 16, transactionIndex: '0x1', logs: [transferLog(2000)] }) })).reason, 'voucher_sweep_not_finalized');
assert.equal((await evm({ finalized: async () => ({ number: '0x' }) })).reason, 'voucher_sweep_not_finalized');
assert.equal((await evm({ finalized: async () => ({}) })).reason, 'voucher_sweep_not_finalized');
assert.equal((await evm({ block: '0xc351', finalized: async () => ({ number: '0xc400' }), logs: async () => [channelLog(2000, '0xc350', '0x0')] })).exit_code, 0);
assert.equal((await evm({ doc: evidence([claim({ signed_max_claimable: '2000' }), sweep({ recipient: undefined, asset: undefined })]) })).exit_code, 0);
assert.equal((await evm({ doc: evidence([claim({ signed_max_claimable: '2000' }), sweep({ transaction: `0x${'22'.repeat(32)}`, payout_tx: undefined })]) })).exit_code, 0);

const count = Buffer.alloc(4); count.writeUInt32LE(1);
const share = Buffer.alloc(2); share.writeUInt16LE(10000);
const distData = encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(OWNER), share]));
const svmTx = (patch = {}) => ({
  meta: {
    err: null,
    preTokenBalances: patch.pre === undefined ? [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }] : patch.pre,
    postTokenBalances: patch.post === undefined ? [{ accountIndex: 0, mint: MINT, owner: patch.owner || OWNER, uiTokenAmount: { amount: patch.credited || '2000' } }] : patch.post,
    innerInstructions: patch.inner === undefined ? [{ index: 0, instructions: patch.innerIxs || [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } } }] }] : patch.inner,
  },
  transaction: {
    signatures: [SIG],
    message: {
      accountKeys: patch.keys || [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, DEST, TOKEN, CHANNELS],
      instructions: patch.instructions || [{
        programId: Object.prototype.hasOwnProperty.call(patch, 'programId') ? patch.programId : CHANNELS,
        programIdIndex: patch.programIdIndex,
        accounts: patch.accounts || [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN],
        data: Object.prototype.hasOwnProperty.call(patch, 'data') ? patch.data : distData,
      }],
    },
  },
});
const svmDoc = (patch = {}) => evidence([
  { kind: 'voucher_claim', network: SVM_NETWORK, extra: { commitmentId: `${DEST}:2000` }, payer: PAYER, recipient: OWNER, asset: MINT },
  { kind: 'channel_sweep', network: SVM_NETWORK, channel_id: DEST, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: SIG, recipient: OWNER, asset: MINT, ...patch },
]);
const svm = (tx, doc = svmDoc()) => evaluateVoucherEvidence({ document: doc, offline: false, fetchSolanaTransaction: async () => tx });
assert.equal((await svm(svmTx())).exit_code, 0);
assert.equal((await svm(svmTx({ programId: '', programIdIndex: 7 }))).exit_code, 0);
assert.equal((await svm(svmTx({ programId: undefined, programIdIndex: 0 }))).reason, 'voucher_sweep_not_settle');
assert.equal((await svm(svmTx({ programId: undefined, programIdIndex: 7 }))).exit_code, 0);
assert.equal((await svm(svmTx({ programId: undefined, programIdIndex: 8 }))).reason, 'voucher_sweep_not_settle');
assert.equal((await svm(svmTx({ programId: undefined, programIdIndex: -1 }))).reason, 'voucher_sweep_not_settle');
assert.equal((await svm(svmTx({ accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, ''] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, 0] }))).exit_code, 0);
assert.equal((await svm(svmTx({ accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, 8] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ data: '' }))).reason, 'voucher_sweep_not_settle');
const raw3 = Buffer.alloc(9); raw3[0] = 3; raw3.writeBigUInt64LE(2000n, 1);
const raw3short = Buffer.alloc(8); raw3short[0] = 3;
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, accounts: [3, 0], data: encodeBase58(raw3) }] }))).exit_code, 0);
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, accounts: [3, 0], data: encodeBase58(raw3short) }] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, accounts: ['', 0], data: encodeBase58(raw3) }] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, accounts: [3, ''], data: encodeBase58(raw3) }] }))).reason, 'voucher_sweep_mismatch');
const raw12 = Buffer.alloc(10); raw12[0] = 12; raw12.writeBigUInt64LE(2000n, 1); raw12[9] = 6;
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, accounts: [3, 4, 0], data: encodeBase58(raw12) }] }))).exit_code, 0);
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, accounts: [3, 4, ''], data: encodeBase58(raw12) }] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: '2000' } } }] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ innerIxs: [{ programId: TOKEN, parsed: { type: 'transfer', info: { source: DEST, destination: RECIPIENT_TOKEN, amount: '2000' } } }] }))).exit_code, 0);
assert.equal((await svm(svmTx({ innerIxs: [null] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ instructions: [null] }))).reason, 'voucher_sweep_not_settle');
assert.equal((await svm(svmTx({ inner: [{ index: '0', instructions: [] }] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ inner: [{ index: 0 }] }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ credited: '2000', pre: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }] }))).exit_code, 0);
assert.equal((await svm(svmTx({ credited: '2000', pre: [{ accountIndex: 0, mint: DEST, owner: OWNER, uiTokenAmount: { amount: '0' } }] }))).exit_code, 0);
assert.equal((await svm(svmTx({ post: [{ accountIndex: 0, mint: DEST, owner: OWNER, uiTokenAmount: { amount: '2000' } }] }))).reason, 'voucher_sweep_not_finalized');
assert.equal((await svm(svmTx({ pre: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: 'bad' } }] }))).reason, 'voucher_sweep_not_finalized');
assert.equal((await svm(svmTx({ credited: '0', pre: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }] }))).exit_code, 0);
assert.equal((await svm(svmTx({
  innerIxs: [
    { programId: CHANNELS, accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN], data: distData, stackHeight: 2 },
    { programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } }, stackHeight: 2 },
  ],
  instructions: [{ programId: TOKEN, data: encodeBase58(Buffer.from([1])) }],
}))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({
  innerIxs: [
    { programId: CHANNELS, accounts: [DEST, PAYER, PAYER, DEST, PAYER, DEST, DEST, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN], data: distData, stackHeight: 2 },
    { programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } }, stackHeight: 3 },
  ],
  instructions: [{ programId: TOKEN, data: encodeBase58(Buffer.from([1])) }],
}))).exit_code, 0);
const count0 = Buffer.alloc(4); count0.writeUInt32LE(0);
assert.equal((await svm(svmTx({ data: encodeBase58(Buffer.concat([Buffer.from([7]), count0])) }))).reason, 'voucher_sweep_mismatch');
const count17 = Buffer.alloc(4); count17.writeUInt32LE(17);
assert.equal((await svm(svmTx({ data: encodeBase58(Buffer.concat([Buffer.from([7]), count17, Buffer.alloc(17 * 34)])) }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx({ data: encodeBase58(Buffer.from([7, 1, 0, 0])) }))).reason, 'voucher_sweep_mismatch');
assert.equal((await svm(svmTx(), svmDoc({ recipient: undefined, asset: undefined }))).exit_code, 0);
assert.equal((await evaluateVoucherEvidence({
  document: evidence([
    claim({ signed_max_claimable: '2000' }),
    sweep({ settled_delta: '1000', claimed_watermark_before: '0', claimed_watermark_after: '1000' }),
    sweep({ settled_delta: '1000', claimed_watermark_before: '1000', claimed_watermark_after: '2000', payout_tx: `0x${'33'.repeat(32)}` }),
  ]),
  offline: false,
  fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
  fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
  fetchFinalizedBlock: async () => ({ number: '0x20' }),
  fetchEvmLogs: async () => [channelLog(2000)],
})).exit_code, 0);

const badMint = fixtureReceipt({ transfer_ix: locator({ mint: DEST }) });
const verifiedBad = await verifyReceipt(badMint.receipt, { trustedKids: [badMint.key.kid], checkPayer: false, offline: true });
assert.equal(verifiedBad.overall, 'failed');
assert.deepEqual(verifiedBad.errors, ['transfer_ix_mint_mismatch']);
assert.equal(verifiedBad.verdict.exit_code, 1);
const checkedBad = await checkReceiptInput(writeTemp('bad.json', badMint.receipt), { offline: true, trustedKids: [badMint.key.kid], checkPayer: false });
assert.equal(checkedBad.verdict.reason, 'transfer_ix_mint_mismatch');
assert.equal(checkedBad.verdict.exit_code, 1);

const badSig = fixtureReceipt();
const parts = badSig.receipt.issuer_signature.jws.split('.');
const sigBytes = Buffer.from(parts[2], 'base64url');
sigBytes[0] ^= 0xff;
badSig.receipt.issuer_signature.jws = `${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`;
const verifiedSig = await verifyReceipt(badSig.receipt, { trustedKids: [badSig.key.kid], checkPayer: false, offline: true });
assert.equal(verifiedSig.issuer_signature.valid, false);
assert.equal(verifiedSig.overall, 'failed');
assert.equal(verifiedSig.errors.includes('transfer_ix_mint_mismatch'), false);

const key = syntheticIssuerKey('kill-lineage');
const history = historyFor(key);
const line = async (receipts) => evaluateLineage({
  offline: true, history, trustedKids: [key.kid],
  bundle: {
    schema: 'x402.lineage_bundle.v1', bundle_version: 1, root_receipt_hash: receipts[0].inclusion.leaf,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: receipts.map((receipt) => ({ receipt_hash: receipt.inclusion.leaf, receipt })),
    edges: [], opaque_nodes: [],
  },
});
const good = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d001', rowHash: 'd1'.repeat(32), loc: locator() });
const bare = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d002', rowHash: 'd2'.repeat(32) });
const outerOnly = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d003', rowHash: 'd3'.repeat(32), loc: locator(), signPayment: false, outerPatch: { transfer_ix: locator() } });
const signedOnly = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d004', rowHash: 'd4'.repeat(32), loc: locator(), outerPatch: { transfer_ix: undefined } });
delete signedOnly.payment.transfer_ix;
const badLoc = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d005', rowHash: 'd5'.repeat(32), loc: locator({ mint: DEST }) });
const notSol = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d006', rowHash: 'd6'.repeat(32), loc: locator(), ref: 'base:0xabc' });
const assetBad = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-00000000d007', rowHash: 'd7'.repeat(32), loc: locator(), paymentPatch: { asset: MINT } });
assert.equal((await line([good])).result, 'verified');
assert.equal((await line([bare])).result, 'verified');
assert.equal((await line([outerOnly])).reason, 'signature_invalid');
assert.equal((await line([signedOnly])).result, 'verified');
assert.equal((await line([badLoc])).result, 'invalid');
assert.equal((await line([notSol])).result, 'invalid');
assert.equal((await line([good, bare])).reason, 'lineage_disconnected_subgraph');
assert.equal((await line([assetBad])).result, 'verified');

const cli = new URL('../dist/cli.js', import.meta.url).pathname;
const harness = new URL('./offline-net-harness.mjs', import.meta.url).pathname;
const runCli = (args) => {
  const env = { ...process.env };
  delete env.BASE_RPC_URL;
  delete env.SOLANA_RPC_URL;
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, cli, ...args], { encoding: 'utf8', timeout: 20000, env });
};
const receiptPath = writeTemp('receipt.json', fixtureReceipt().receipt);
const alone = runCli([receiptPath, '--offline', '--json']);
assert.equal(alone.stdout.includes('voucher_evidence'), false);
const voucherPath = writeTemp('voucher.json', evidence([claim()]));
const combined = runCli([receiptPath, '--offline', '--json', '--voucher-evidence', voucherPath]);
assert.equal(JSON.parse(combined.stdout).voucher_evidence.exit_code, 0);
const text = runCli([receiptPath, '--offline', '--voucher-evidence', voucherPath]);
assert.match(text.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);



  const OTHER = '0x1111111111111111111111111111111111111111';
  const SETTLE2 = '0x2222222222222222222222222222222222222222';
  const channelB = `0x${'cd'.repeat(32)}`;
  const pad2 = (addr) => addr.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  const word2 = (value) => BigInt(value).toString(16).padStart(64, '0');
  const onlineClaim = (channel, recipient, asset, logs) => evaluateVoucherEvidence({
    document: evidence([
      claim({ signed_max_claimable: '2000' }),
      claim({ channel_id: channelB, signed_max_claimable: '2000', recipient: OTHER, asset: OTHER }),
      { kind: 'channel_sweep', network: 'eip155:8453', channel_id: channel, settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000', payout_tx: `0x${'22'.repeat(32)}`, ...logs },
    ]),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [{ address: asset, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${pad2(SETTLE2)}`, `0x${pad2(recipient)}`], data: `0x${word2(2000)}` }] }),
    fetchEvmTransaction: async () => ({ input: `0x9db32a8f${pad2(recipient)}${pad2(asset)}`, to: SETTLE2 }),
    fetchFinalizedBlock: async () => ({ number: '0x20' }),
    fetchEvmLogs: async () => [{ address: SETTLE2, topics: [EVM_CLAIMED_TOPIC, channel, `0x${'0'.repeat(24)}${'11'.repeat(20)}`], data: `0x${word2(2000)}${word2(2000)}`, blockNumber: '0xf', transactionIndex: '0x0' }],
  });
  const recipientFallback = await onlineClaim(channelB, OTHER, OTHER, {});
  assert.equal(recipientFallback.exit_code, 0, recipientFallback.reason);
  const assetFallback = await onlineClaim(channelB, OTHER, OTHER, { recipient: OTHER });
  assert.equal(assetFallback.exit_code, 0, assetFallback.reason);

  const payeeDest = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER }),
    payerWallet: PAYER,
    payee: DEST,
    fetchTransaction: async () => parsedTx(),
  });
  assert.equal(payeeDest.exit, 0, payeeDest.reason);
  assert.equal(payeeDest.valid, true);

  const numeric = svmTx({
    innerIxs: [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { source: DEST, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: 2000 } } } }],
  });
  const numericRun = await svm(numeric);
  assert.equal(numericRun.exit_code, 1);
  assert.equal(numericRun.reason, 'voucher_sweep_mismatch');

  const otherChannel = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
  const foreign = svmTx({
    keys: [RECIPIENT_TOKEN, PAYER, OWNER, DEST, MINT, otherChannel, TOKEN, CHANNELS],
    accounts: [otherChannel, PAYER, PAYER, otherChannel, PAYER, otherChannel, otherChannel, MINT, MINT, MINT, MINT, RECIPIENT_TOKEN],
    innerIxs: [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { source: otherChannel, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } } } }],
  });
  const foreignRun = await svm(foreign);
  assert.equal(foreignRun.exit_code, 1);
  assert.equal(foreignRun.reason, 'voucher_sweep_channel_mismatch');

});
