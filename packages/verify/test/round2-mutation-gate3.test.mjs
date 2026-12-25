/**
 * Boundary and branch assertions for the remaining Round 2 delta mutants.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { verifyReceipt } = await import('../dist/index.js');
const { checkReceiptInput, verifyPublicShell } = await import('../dist/check-input.js');
const { evaluateLineage } = await import('../dist/lineage-rows.js');
const { verifyPayerBinding } = await import('../dist/payer.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const {
  inspectReceiptTransferIx,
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
const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_SETTLEMENT = '0x1111111111111111111111111111111111111111';
const EVM_CLAIMED_TOPIC = '0x36bd546bb573e8921fdbfd934bbed62d872796b01792cd240cce27f79dd3eddd';
const SVM_CHANNEL = DEST;
const SVM_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const CHANNELS = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const PAYEE_TOKEN = DEST;
const RECIPIENT_TOKEN = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';

function locator(patch = {}) {
  return { genesis: MAINNET, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2g3-'));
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

function distributeData(entries) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(entries.length);
  const parts = [Buffer.from([7]), count];
  for (const entry of entries) {
    const share = Buffer.alloc(2);
    share.writeUInt16LE(entry.bps ?? 10000);
    parts.push(decodeBase58(entry.recipient), share);
  }
  return encodeBase58(Buffer.concat(parts));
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

function holder({ key, taskId, rowHash, loc, claimsPatch = {}, receiptPatch = {} }) {
  const payment = { rail: 'usdc', ref: `solana:${SIG}`, asset: MINT, gross_amount: '2000', payee: OWNER };
  if (loc) payment.transfer_ix = loc;
  const claims = { task_id: taskId, payload_version: 7, iat: IAT, payment, caller_binding: { payer_wallet: PAYER }, ...claimsPatch };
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
    ...receiptPatch,
  };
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

function padAddr(addr) {
  return addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

function settleInput() {
  return `0x9db32a8f${padAddr(EVM_RECIPIENT)}${padAddr(EVM_ASSET)}`;
}

function transferLog(amount) {
  return {
    address: EVM_ASSET,
    topics: [
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
      `0x${padAddr(EVM_SETTLEMENT)}`,
      `0x${padAddr(EVM_RECIPIENT)}`,
    ],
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

function sweepDoc(patch = {}) {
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
      ...patch,
    },
  ]);
}

function svmClaim() {
  return {
    kind: 'voucher_claim',
    network: SVM_NETWORK,
    extra: { commitmentId: `${SVM_CHANNEL}:2000` },
    payer: PAYER,
    recipient: OWNER,
    asset: MINT,
    transaction: '',
  };
}

function svmDoc(patch = {}) {
  return evidence([
    svmClaim(),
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

function svmPaidTx(extra = {}) {
  const accounts = extra.accounts || [
    SVM_CHANNEL, PAYER, PAYER, PAYEE_TOKEN, PAYER, PAYEE_TOKEN, PAYEE_TOKEN, MINT,
    MINT, MINT, MINT, RECIPIENT_TOKEN,
  ];
  return {
    meta: {
      err: extra.err ?? null,
      preTokenBalances: extra.pre || [
        { accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: extra.post || [
        { accountIndex: 0, mint: MINT, owner: extra.owner || OWNER, uiTokenAmount: { amount: extra.credit || '2000' } },
      ],
      innerInstructions: extra.inner === undefined ? [{
        index: 0,
        instructions: extra.innerIxs || [{
          programId: TOKEN,
          parsed: {
            type: 'transferChecked',
            info: { source: PAYEE_TOKEN, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: extra.transferAmount || '2000' } },
          },
        }],
      }] : extra.inner,
    },
    transaction: {
      signatures: extra.signatures || [SIG],
      message: {
        accountKeys: extra.keys || [RECIPIENT_TOKEN, PAYER, OWNER, SVM_CHANNEL, MINT, PAYEE_TOKEN, TOKEN, CHANNELS],
        instructions: extra.instructions || [{
          programId: CHANNELS,
          accounts,
          data: extra.data || distributeData([{ recipient: extra.recipient || OWNER }]),
        }],
      },
    },
  };
}

test('locator parser and payment-ref boundaries', () => {
  assert.equal(paymentRefCluster(null), null);
  assert.equal(paymentRefCluster(''), null);
  assert.equal(paymentRefCluster(` solana:${SIG}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG} `), null);
  assert.equal(paymentRefCluster(`solana:${SIG.slice(0, 10)} ${SIG.slice(11)}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG}`).genesis, MAINNET);
  assert.equal(paymentRefCluster(`solana-devnet:${SIG}`).genesis, DEVNET);
  assert.equal(paymentRefCluster('base:0x1'), null);

  assert.equal(parseTransferIx(null).ok, false);
  assert.equal(parseTransferIx([]).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx({ ...locator(), extra: 1 }).reason, 'transfer_ix_malformed');
  const missing = locator();
  delete missing.amount;
  assert.equal(parseTransferIx(missing).reason, 'transfer_ix_malformed');
  assert.equal(parseTransferIx(locator({ top: -1 })).ok, false);
  assert.equal(parseTransferIx(locator({ top: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
  assert.equal(parseTransferIx(locator({ top: 65536 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: -1 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65534 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65535 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: null })).locator.inner, null);
  assert.equal(parseTransferIx(locator({ genesis: '0OIl' })).ok, false);
  assert.equal(parseTransferIx(locator({ amount: '01' })).ok, false);
  assert.equal(parseTransferIx(locator({ amount: '0' })).ok, true);

  const ok = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: locator(), outerTransferIx: locator(),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, 'transfer_ix_signed_not_chain_checked');
  assert.equal(ok.signature, SIG);
  for (const field of ['genesis', 'top', 'inner', 'mint', 'dest', 'amount']) {
    const outer = locator();
    outer[field] = field === 'top' || field === 'inner' ? 1 : field === 'amount' ? '1999' : field === 'genesis' ? DEVNET : OWNER;
    const mismatch = inspectReceiptTransferIx({
      paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: locator(), outerTransferIx: outer,
    });
    assert.equal(mismatch.ok, false, field);
    assert.equal(mismatch.reason, field === 'genesis' || field === 'mint' || field === 'dest' || field === 'amount' || field === 'top' || field === 'inner' ? 'transfer_ix_mismatch' : mismatch.reason);
  }
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: locator(), outerTransferIx: undefined, publicShell: true,
  }).reason, 'transfer_ix_holder_only');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: undefined, outerTransferIx: locator(),
  }).reason, 'transfer_ix_unsigned');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `base:0xabc`, asset: MINT, signedTransferIx: locator(), outerTransferIx: undefined,
  }).reason, 'transfer_ix_not_solana');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: MINT, signedTransferIx: locator({ genesis: DEVNET }), outerTransferIx: undefined,
  }).reason, 'transfer_ix_genesis_mismatch');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`, asset: OWNER, signedTransferIx: locator(), outerTransferIx: undefined,
  }).reason, 'transfer_ix_mint_mismatch');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: null, asset: MINT, signedTransferIx: undefined, outerTransferIx: undefined,
  }).present, false);
});

test('locateTransferInstruction covers raw opcodes, indexes, and balances', async () => {
  const topHit = locateTransferInstruction(txWith(), locator({ top: 0 }));
  assert.equal(topHit.ok, true);
  assert.equal(topHit.transfer.amount, '2000');
  assert.equal(topHit.transfer.dest, DEST);
  assert.equal(topHit.transfer.mint, MINT);
  assert.equal(locateTransferInstruction(txWith(), locator({ top: 1 })).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(txWith({ instructions: [] }), locator({ top: 0 })).exit, 1);

  const innerTx = txWith({
    inner: [{ index: 0, instructions: [txWith().transaction.message.instructions[0]] }],
  });
  assert.equal(locateTransferInstruction(innerTx, locator({ inner: 0 })).ok, true);
  assert.equal(locateTransferInstruction(innerTx, locator({ inner: 1 })).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(txWith({ inner: null }), locator({ inner: 0 })).reason, 'transfer_ix_inner_instructions_missing');
  assert.equal(locateTransferInstruction(txWith({ inner: {} }), locator({ inner: 0 })).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(txWith({ inner: [{ index: 0, instructions: null }] }), locator({ inner: 0 })).reason, 'transfer_ix_instruction_mismatch');
  assert.equal(locateTransferInstruction(txWith({ instructions: [null] }), locator()).reason, 'transfer_ix_instruction_mismatch');

  const indexed = txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{
      programIdIndex: 3,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, amount: 2000, authority: PAYER } },
    }],
  });
  assert.equal(locateTransferInstruction(indexed, locator()).ok, true);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programIdIndex: 4, parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000' } } }],
  }), locator()).ok, false);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programIdIndex: -1, parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000' } } }],
  }), locator()).ok, false);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: '', programIdIndex: 3, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } } }],
  }), locator()).ok, true);
  assert.equal(locateTransferInstruction(txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN22],
    instructions: [{ programId: TOKEN22, parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000', authority: PAYER } } }],
  }), locator()).ok, true);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '02000' } } } }],
  }), locator()).ok, false);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: {} } }],
  }), locator()).ok, false);

  const rawTransfer = encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)]));
  const rawTx = txWith({
    instructions: [{ programId: TOKEN, accounts: [1, 2, 0], data: rawTransfer }],
  });
  const raw = locateTransferInstruction(rawTx, locator());
  assert.equal(raw.ok, true, raw.reason);
  assert.equal(raw.transfer.amount, '2000');
  assert.equal(raw.transfer.source, SOURCE);
  assert.equal(raw.transfer.authority, PAYER);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [1, 2, 0], data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000), Buffer.from([0])])) }],
  }), locator()).ok, true);
  const noAuthority = locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [1, 2], data: rawTransfer }],
  }), locator());
  assert.equal(noAuthority.ok, true);
  assert.equal(noAuthority.transfer.authority, null);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: ['', 2, 0], data: rawTransfer }],
  }), locator()).ok, false);
  assert.equal(locateTransferInstruction(txWith({
    pre: [{ accountIndex: 1, mint: OWNER, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
    instructions: [{ programId: TOKEN, accounts: [1, 2, 0], data: rawTransfer }],
  }), locator()).ok, false);

  const checked = encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])]));
  const checkedTx = txWith({
    instructions: [{ programId: TOKEN, accounts: [1, 3, 2, 0], data: checked }],
  });
  const checkedLoc = locateTransferInstruction(checkedTx, locator());
  assert.equal(checkedLoc.ok, true, checkedLoc.reason);
  assert.equal(checkedLoc.transfer.mint, TOKEN);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [1, 3, 2, 0], data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000)])) }],
  }), locator()).ok, false);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, accounts: [1, 3, 2], data: checked }],
  }), locator()).ok, true);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, data: '0' }],
  }), locator()).ok, false);
  assert.equal(locateTransferInstruction(txWith({
    instructions: [{ programId: TOKEN, data: '' }],
  }), locator()).ok, false);

  const loaded = txWith({
    keys: [PAYER],
    loaded: { writable: [SOURCE, DEST], readonly: [TOKEN] },
    instructions: [{
      programIdIndex: 3,
      accounts: [1, 2, 0],
      data: rawTransfer,
    }],
    pre: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
    ],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  assert.equal(locateTransferInstruction(loaded, locator()).ok, true);

  const created = txWith({
    pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  const createdOk = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ dest: OWNER }), settledAmount: '2000', payerWallet: PAYER, payee: OWNER,
    fetchTransaction: async () => created,
  });
  assert.equal(createdOk.exit, 0, createdOk.reason);
  assert.equal(createdOk.credited, '2000');

  const equalCredit = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000',
    fetchTransaction: async () => txWith({
      pre: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(equalCredit.reason, 'transfer_ix_credit_short');
  assert.equal(equalCredit.credited, '0');
  assert.equal(equalCredit.exit, 1);

  const short = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000',
    fetchTransaction: async () => txWith({
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '1999' } },
      ],
    }),
  });
  assert.equal(short.reason, 'transfer_ix_credit_short');
  assert.equal(short.credited, '1999');

  const badSettled = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '01',
    fetchTransaction: async () => txWith(),
  });
  assert.equal(badSettled.reason, 'transfer_ix_settled_amount_malformed');

  const ownerChanged = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000',
    fetchTransaction: async () => txWith({
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(ownerChanged.reason, 'transfer_ix_owner_changed');

  const setAuth = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000',
    fetchTransaction: async () => txWith({
      instructions: [
        txWith().transaction.message.instructions[0],
        { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: DEST, source: SOURCE } } },
      ],
    }),
  });
  assert.equal(setAuth.reason, 'transfer_ix_owner_changed');

  const rawAuth = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000',
    fetchTransaction: async () => txWith({
      instructions: [
        txWith().transaction.message.instructions[0],
        { programId: TOKEN, accounts: [2], data: encodeBase58(Buffer.from([6, 2])) },
      ],
    }),
  });
  assert.equal(rawAuth.reason, 'transfer_ix_owner_changed');

  const payerMiss = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000', payerWallet: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(payerMiss.exit, 1);
  assert.match(payerMiss.reason, /^payer_mismatch:/);

  const payeeMiss = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(), settledAmount: '2000', payee: PAYER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(payeeMiss.exit, 1);
  assert.match(payeeMiss.reason, /^payee_mismatch:/);

  const destMiss = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ dest: SOURCE }), settledAmount: '2000',
    fetchTransaction: async () => txWith(),
  });
  assert.equal(destMiss.reason, 'transfer_ix_instruction_mismatch');
  assert.equal(destMiss.checked, true);

  const amountMiss = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator({ amount: '1999' }), settledAmount: '1999',
    fetchTransaction: async () => txWith(),
  });
  assert.equal(amountMiss.reason, 'transfer_ix_instruction_mismatch');

  const notFoundMeta = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`, locator: locator(),
    fetchTransaction: async () => ({ meta: null, transaction: { signatures: [SIG] } }),
  });
  assert.equal(notFoundMeta.checked, false);
  assert.equal(notFoundMeta.exit, 2);

  const badRef = await verifySolanaTransferIxOnline({
    paymentRef: 'base:0x1', locator: locator(),
    fetchTransaction: async () => txWith(),
  });
  assert.equal(badRef.reason, 'transfer_ix_not_solana');
  assert.equal(badRef.exit, 1);
  assert.equal(badRef.checked, true);
});

test('voucher normalize, parse, and offline boundaries', () => {
  assert.equal(normalizeVoucherClaim(null).reason, 'voucher_malformed');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', payment: { ref: 'x' } }).reason, 'voucher_payment_ref_forbidden');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', payment: { auth_nonce: 'x' } }).reason, 'voucher_auth_nonce_forbidden');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: EVM_CHANNEL }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', signed_max_claimable: '1' }).reason, 'voucher_incomplete');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, charged_cumulative_amount: '1',
  }).reason, 'voucher_charged_without_signed_max');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', reference: { type: 'voucher_commitment', value: `${EVM_CHANNEL}:` },
  }).reason, 'voucher_commitment_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', reference: { type: 'other', value: `${EVM_CHANNEL}:1` },
  }).reason, 'voucher_reference_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', reference: { type: 'voucher_commitment', scheme: 'other', value: `${EVM_CHANNEL}:1` },
  }).reason, 'voucher_reference_malformed');
  assert.equal(normalizeVoucherClaim(evmClaim({ transaction: '' })).ok, true);
  assert.equal(normalizeVoucherClaim(evmClaim({ transaction: null })).ok, true);
  assert.equal(normalizeVoucherClaim(evmClaim({ transaction: '0x1' })).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim(evmClaim({ signed_max_claimable: 0 })).ok, true);
  assert.equal(normalizeVoucherClaim(evmClaim({ signed_max_claimable: -1 })).ok, false);
  assert.equal(normalizeVoucherClaim(evmClaim({ network: '' })).ok, false);
  assert.equal(normalizeVoucherClaim(evmClaim({ channel_id: '' })).ok, false);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', charged_cumulative_amount: '5',
  }).ok, true);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', charged_cumulative_amount: '6',
  }).reason, 'voucher_charged_exceeds_signed_max');

  const exact = 'x'.repeat(2 * 1024 * 1024);
  assert.equal(parseVoucherEvidenceText(exact).reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText(`${exact}x`).reason, 'voucher_input_limit_exceeded');
  assert.equal(parseVoucherEvidenceText('01').reason, 'voucher_unreadable');
  assert.equal(parseVoucherEvidenceText('1.').ok, false);
  const parsed = parseVoucherEvidenceText('{"schema":"chit402.voucher_evidence.v1","rows":[]}');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.document.schema, 'chit402.voucher_evidence.v1');

  const same = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5' }),
    evmClaim({ signed_max_claimable: '5' }),
  ]));
  assert.equal(same.exit_code, 0, same.reason);
  assert.equal(same.channels[0].pending, '5');
  const raised = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5' }),
    evmClaim({ signed_max_claimable: '6' }),
  ]));
  assert.equal(raised.exit_code, 0, raised.reason);
  assert.equal(raised.channels[0].latest_cumulative, '6');
  const chargedDrop = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5', charged_cumulative_amount: '4' }),
    evmClaim({ signed_max_claimable: '6', charged_cumulative_amount: '3' }),
  ]));
  assert.equal(chargedDrop.reason, 'voucher_cumulative_decreased');
  const chargedSame = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5', charged_cumulative_amount: '4' }),
    evmClaim({ signed_max_claimable: '6', charged_cumulative_amount: '4' }),
  ]));
  assert.equal(chargedSame.exit_code, 0, chargedSame.reason);
  assert.equal(chargedSame.channels[0].pending, '4');

  const swept = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '5', claimed_watermark_before: '0', claimed_watermark_after: '5',
      recipient: EVM_RECIPIENT, asset: EVM_ASSET,
    },
  ]));
  assert.equal(swept.exit_code, 0, swept.reason);
  assert.equal(swept.channels[0].pending, '0');
  assert.equal(swept.channels[0].settled_delta, '5');

  const missingSweep = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    { kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL, settled_delta: '1' },
  ]));
  assert.equal(missingSweep.reason, 'voucher_sweep_malformed');
  const badNetwork = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    { kind: 'channel_sweep', network: '', channel_id: EVM_CHANNEL, settled_delta: '1', claimed_watermark_before: '0', claimed_watermark_after: '1' },
  ]));
  assert.equal(badNetwork.reason, 'voucher_sweep_malformed');
  const watermark = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1', claimed_watermark_before: '0', claimed_watermark_after: '2',
    },
  ]));
  assert.equal(watermark.reason, 'voucher_sweep_watermark_mismatch');
  const unknown = evaluateVoucherEvidenceOffline(evidence([{
    kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
    settled_delta: '1', claimed_watermark_before: '0', claimed_watermark_after: '1',
  }]));
  assert.equal(unknown.reason, 'voucher_sweep_unknown_channel');
  const party = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ payer: 'nope' }),
  ]));
  assert.equal(party.reason, 'voucher_party_invalid');
  const conflict = evaluateVoucherEvidenceOffline(evidence([
    evmClaim(),
    evmClaim({ signed_max_claimable: '6000', payer: '0x1111111111111111111111111111111111111111' }),
  ]));
  assert.equal(conflict.reason, 'voucher_channel_party_conflict');
  assert.equal(evaluateVoucherEvidenceOffline({ schema: 'nope', rows: [] }).reason, 'voucher_schema_invalid');
  assert.equal(evaluateVoucherEvidenceOffline({ schema: 'chit402.voucher_evidence.v1', rows: {} }).reason, 'voucher_schema_invalid');
  assert.equal(evaluateVoucherEvidenceOffline(evidence([null])).reason, 'voucher_row_malformed');
  assert.equal(evaluateVoucherEvidenceOffline(evidence([{ kind: 'other' }])).reason, 'voucher_row_kind_invalid');
});

test('online voucher sweeps cover claim windows and SVM payouts', async () => {
  const paid = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(2000, '0x10', '0x0')],
  });
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(paid.result, 'verified');
  assert.equal(paid.label, null);

  const sameIndex = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(2000, '0x10', '0x1')],
  });
  assert.equal(sameIndex.exit_code, 1);
  assert.equal(sameIndex.reason, 'voucher_sweep_channel_mismatch');

  const shortClaim = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(1999)],
  });
  assert.equal(shortClaim.reason, 'voucher_sweep_channel_mismatch');

  const removed = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(2000, '0xf', '0x0', { removed: true })],
  });
  assert.equal(removed.exit_code, 2);
  assert.equal(removed.reason, 'voucher_sweep_log_removed');

  const windows = [];
  const genesis = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x1f4', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x1f4' }),
    fetchEvmLogs: async (filter) => {
      windows.push([filter.fromBlock, filter.toBlock]);
      return [];
    },
  });
  assert.equal(genesis.exit_code, 1);
  assert.equal(genesis.reason, 'voucher_sweep_channel_mismatch');
  assert.deepEqual(windows, [['0x1', '0x1f4'], ['0x0', '0x0']]);

  const edge = [];
  const lookback = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0xc350', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0xc350' }),
    fetchEvmLogs: async (filter) => {
      edge.push(filter.fromBlock);
      return filter.fromBlock === '0x0' ? [channelLog(2000, '0x0', '0x0')] : [];
    },
  });
  assert.equal(lookback.exit_code, 0, lookback.reason);
  assert.equal(edge.at(-1), '0x0');

  const capped = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0xc351', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0xc351' }),
    fetchEvmLogs: async () => [],
  });
  assert.equal(capped.exit_code, 2);
  assert.equal(capped.reason, 'voucher_sweep_not_finalized');

  const missingReceipt = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => null,
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [],
  });
  assert.equal(missingReceipt.exit_code, 2);
  assert.equal(missingReceipt.reason, 'voucher_sweep_not_finalized');

  const ahead = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x11', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [],
  });
  assert.equal(ahead.exit_code, 2);

  const exactPay = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(2000)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(2000)],
  });
  assert.equal(exactPay.exit_code, 0, exactPay.reason);

  const shortPay = await evaluateVoucherEvidence({
    document: sweepDoc(),
    offline: false,
    fetchEvmReceipt: async () => ({ status: '0x1', blockNumber: '0x10', transactionIndex: '0x1', logs: [transferLog(1999)] }),
    fetchEvmTransaction: async () => ({ input: settleInput(), to: EVM_SETTLEMENT }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [channelLog(2000)],
  });
  assert.equal(shortPay.reason, 'voucher_sweep_mismatch');

  const svmOk = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(svmOk.exit_code, 0, svmOk.reason);

  const svmExact = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ credit: '2000', transferAmount: '2000' }),
  });
  assert.equal(svmExact.exit_code, 0, svmExact.reason);

  const svmShort = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ transferAmount: '1999', credit: '1999' }),
  });
  assert.equal(svmShort.exit_code, 1);
  assert.equal(svmShort.reason, 'voucher_sweep_mismatch');

  const owner = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ owner: PAYER }),
  });
  assert.equal(owner.exit_code, 1);
  assert.equal(owner.reason, 'voucher_sweep_mismatch');

  const missingBal = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ post: [] }),
  });
  assert.equal(missingBal.exit_code, 2);
  assert.equal(missingBal.reason, 'voucher_sweep_not_finalized');

  const noInner = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ inner: null }),
  });
  assert.equal(noInner.exit_code, 2);
  assert.equal(noInner.reason, 'voucher_sweep_not_finalized');

  const wrongRecipient = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ recipient: PAYER, data: distributeData([{ recipient: PAYER }]) }),
  });
  assert.equal(wrongRecipient.reason, 'voucher_sweep_mismatch');

  const bpsZero = Buffer.concat([Buffer.from([7]), (() => { const c = Buffer.alloc(4); c.writeUInt32LE(1); return c; })(), decodeBase58(OWNER), Buffer.from([0, 0])]);
  const zeroShare = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ data: encodeBase58(bpsZero) }),
  });
  assert.equal(zeroShare.exit_code, 1);
  assert.equal(zeroShare.reason, 'voucher_sweep_mismatch');

  const overBps = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      accounts: [
        SVM_CHANNEL, PAYER, PAYER, PAYEE_TOKEN, PAYER, PAYEE_TOKEN, PAYEE_TOKEN, MINT,
        MINT, MINT, MINT, RECIPIENT_TOKEN, SOURCE,
      ],
      data: distributeData([{ recipient: OWNER, bps: 6000 }, { recipient: PAYER, bps: 4001 }]),
    }),
  });
  assert.equal(overBps.reason, 'voucher_sweep_mismatch');

  const fullShare = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      accounts: [
        SVM_CHANNEL, PAYER, PAYER, PAYEE_TOKEN, PAYER, PAYEE_TOKEN, PAYEE_TOKEN, MINT,
        MINT, MINT, MINT, RECIPIENT_TOKEN, SOURCE,
      ],
      data: distributeData([{ recipient: OWNER, bps: 6000 }, { recipient: PAYER, bps: 4000 }]),
    }),
  });
  assert.equal(fullShare.exit_code, 0, fullShare.reason);

  const rawIx = encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)]));
  const rawPaid = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      innerIxs: [{ programId: TOKEN, accounts: [PAYEE_TOKEN, RECIPIENT_TOKEN], data: rawIx }],
    }),
  });
  assert.equal(rawPaid.exit_code, 0, rawPaid.reason);

  const rawChecked = encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])]));
  const checkedPaid = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      innerIxs: [{ programId: TOKEN, accounts: [PAYEE_TOKEN, MINT, RECIPIENT_TOKEN], data: rawChecked }],
    }),
  });
  assert.equal(checkedPaid.exit_code, 0, checkedPaid.reason);

  const shortChecked = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      innerIxs: [{ programId: TOKEN, accounts: [PAYEE_TOKEN, MINT, RECIPIENT_TOKEN], data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000)])) }],
    }),
  });
  assert.equal(shortChecked.reason, 'voucher_sweep_mismatch');

  const indexed = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      instructions: [{
        programIdIndex: 7,
        accounts: [3, 1, 1, 5, 1, 5, 5, 4, 4, 4, 4, 0],
        data: distributeData([{ recipient: OWNER }]),
      }],
      innerIxs: [{
        programIdIndex: 6,
        accounts: [5, 0],
        data: rawIx,
      }],
    }),
  });
  assert.equal(indexed.exit_code, 0, indexed.reason);

  const innerDistribute = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      instructions: [{ programId: TOKEN, parsed: { type: 'transfer', info: {} } }],
      inner: [{
        index: 0,
        instructions: [
          {
            programId: CHANNELS,
            accounts: [
              SVM_CHANNEL, PAYER, PAYER, PAYEE_TOKEN, PAYER, PAYEE_TOKEN, PAYEE_TOKEN, MINT,
              MINT, MINT, MINT, RECIPIENT_TOKEN,
            ],
            data: distributeData([{ recipient: OWNER }]),
            stackHeight: 2,
          },
          {
            programId: TOKEN,
            parsed: {
              type: 'transferChecked',
              info: { source: PAYEE_TOKEN, destination: RECIPIENT_TOKEN, mint: MINT, tokenAmount: { amount: '2000' } },
            },
            stackHeight: 3,
          },
          {
            programId: TOKEN,
            parsed: {
              type: 'transferChecked',
              info: { source: PAYEE_TOKEN, destination: SOURCE, mint: MINT, tokenAmount: { amount: '9' } },
            },
            stackHeight: 2,
          },
        ],
      }],
    }),
  });
  assert.equal(innerDistribute.exit_code, 0, innerDistribute.reason);

  const settleOnly = encodeBase58(Buffer.from([2]));
  const claim = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      instructions: [{ programId: CHANNELS, accounts: [SVM_CHANNEL], data: settleOnly }],
    }),
  });
  assert.equal(claim.reason, 'voucher_sweep_claim_only');

  const seal = await evaluateVoucherEvidence({
    document: svmDoc(),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({
      instructions: [{ programId: CHANNELS, accounts: [SVM_CHANNEL], data: encodeBase58(Buffer.from([4])) }],
    }),
  });
  assert.equal(seal.reason, 'voucher_sweep_claim_only');

  const missingTx = await evaluateVoucherEvidence({
    document: evidence([
      svmClaim(),
      {
        kind: 'channel_sweep', network: SVM_NETWORK, channel_id: SVM_CHANNEL,
        settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
        recipient: OWNER, asset: MINT,
      },
    ]),
    offline: false,
    fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(missingTx.exit_code, 2);
  assert.equal(missingTx.reason, 'voucher_sweep_tx_missing');

  const badTx = await evaluateVoucherEvidence({
    document: svmDoc({ payout_tx: 'not-a-signature' }),
    offline: false,
  });
  assert.equal(badTx.exit_code, 1);
  assert.equal(badTx.reason, 'voucher_sweep_tx_invalid');

  const padded = await evaluateVoucherEvidence({
    document: sweepDoc({ payout_tx: ` 0x${'22'.repeat(32)}` }),
    offline: false,
  });
  assert.equal(padded.reason, 'voucher_sweep_tx_invalid');

  const offlineSweep = await evaluateVoucherEvidence({ document: sweepDoc(), offline: true });
  assert.equal(offlineSweep.exit_code, 0);
  assert.equal(offlineSweep.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
});

test('CLI voucher branches, text lines, and exit precedence', () => {
  const good = writeTemp('good.json', evidence([evmClaim()]));
  const bad = writeTemp('bad.json', '{');
  const missing = runCli(['--offline', '--voucher-evidence']);
  assert.equal(missing.status, 1);
  const absent = runCli(['--offline', '--json', '--voucher-evidence', path.join(tmpdir(), 'chit402-missing-voucher.json')]);
  assert.equal(absent.status, 1);
  assert.equal(JSON.parse(absent.stdout).reason, 'unreadable');

  const invalid = runCli(['--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).reason, 'voucher_unreadable');
  assert.equal(JSON.parse(invalid.stdout).exit_code, 1);
  assert.equal(JSON.parse(invalid.stdout).voucher_pending_total, null);

  const text = runCli(['--offline', '--voucher-evidence', good]);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /^VERIFIED$/m);
  assert.match(text.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);
  assert.match(text.stdout, /voucher_pending_total: 5000/);

  const online = runCli(['--json', '--voucher-evidence', good]);
  assert.equal(online.status, 0, online.stdout + online.stderr);
  const onlineBody = JSON.parse(online.stdout);
  assert.equal(onlineBody.exit_code, 0);
  assert.equal(onlineBody.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
  assert.equal(onlineBody.voucher_evidence.channels[0].pending, '5000');

  const openSweep = writeTemp('open.json', sweepDoc());
  const open = runCli(['--json', '--voucher-evidence', openSweep]);
  assert.equal(open.status, 2, open.stdout + open.stderr);
  assert.equal(JSON.parse(open.stdout).reason, 'voucher_sweep_rpc_unavailable');

  const shell = writeTemp('shell-missing.json', {});
  const withReceipt = runCli([shell, '--offline', '--json', '--voucher-evidence', good]);
  assert.equal(withReceipt.status === 1 || withReceipt.status === 2, true);
  const combined = JSON.parse(withReceipt.stdout);
  assert.equal(combined.voucher_evidence.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
  assert.equal(combined.exit_code, withReceipt.status);

  const textReceipt = runCli([shell, '--offline', '--voucher-evidence', good]);
  assert.match(textReceipt.stdout, /VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED/);
  assert.equal(textReceipt.status, withReceipt.status);

  const lineageBad = writeTemp('lineage-bad.json', { schema: 'nope' });
  const lineageWins = runCli(['--offline', '--json', '--lineage', lineageBad, '--voucher-evidence', openSweep]);
  assert.equal(lineageWins.status, 1);
  const voucherExit2 = runCli(['--json', '--lineage', lineageBad, '--voucher-evidence', openSweep]);
  assert.equal(voucherExit2.status, 2);

  const lineageOk = writeTemp('lineage-ok.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: '11'.repeat(32),
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [],
    edges: [],
    opaque_nodes: [],
  });
  const lineageIncomplete = runCli(['--offline', '--json', '--lineage', lineageOk, '--voucher-evidence', good]);
  assert.equal(lineageIncomplete.status, 2, lineageIncomplete.stdout + lineageIncomplete.stderr);
  assert.equal(JSON.parse(lineageIncomplete.stdout).voucher_pending_total, '5000');
});

test('receipt, check-input, payer, and lineage locator failures stay exact', async () => {
  const key = syntheticIssuerKey('r2-gate3');
  const history = signedHistory(key);
  const opts = { trustedKids: [key.kid], issuerHistory: history, checkPayer: false };
  const clean = await verifyReceipt(holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000003a1', rowHash: 'b1'.repeat(32),
  }), opts);
  assert.equal(clean.overall, 'partial');
  assert.equal(clean.verdict.exit_code, 2);
  assert.deepEqual(clean.errors, []);

  const located = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000003a2', rowHash: 'b2'.repeat(32), loc: locator({ mint: DEST }),
  });
  const badLoc = await verifyReceipt(located, opts);
  assert.equal(badLoc.overall, 'failed');
  assert.equal(badLoc.verdict.exit_code, 1);
  assert.deepEqual(badLoc.errors, ['transfer_ix_mint_mismatch']);

  const unchecked = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000003a3', rowHash: 'b3'.repeat(32), loc: locator(),
  });
  delete unchecked.issuer_signature.issuer_jwk;
  const uncheckedResult = await verifyReceipt(unchecked, { issuerHistory: history, checkPayer: false });
  assert.notEqual(uncheckedResult.errors.includes('transfer_ix_mint_mismatch'), true);
  assert.equal(uncheckedResult.issuer_signature.valid, false);

  const shell = await verifyPublicShell({
    public_attestation: {},
    payment: { transfer_ix: locator() },
  }, { offline: true });
  assert.equal(shell.result, 'invalid');
  assert.equal(shell.reason, 'transfer_ix_holder_only');
  assert.equal(shell.exit_code, 1);

  const printed = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000003a4', rowHash: 'b4'.repeat(32), loc: locator(),
  });
  const printCheck = await checkReceiptInput(writeTemp('print.json', printed), {
    offline: true, trustedKids: [key.kid], checkPayer: true, issuerHistory: history,
  });
  assert.equal(printCheck.verdict.prints.includes('transfer_ix_signed_not_chain_checked'), true);
  assert.equal(printCheck.verdict.checks.signature, 'pass');

  const mismatch = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000003a5', rowHash: 'b5'.repeat(32), loc: locator(),
  });
  mismatch.payment = { ...mismatch.payment, transfer_ix: locator({ dest: SOURCE }) };
  const mismatchCheck = await checkReceiptInput(writeTemp('mismatch.json', mismatch), {
    offline: true, trustedKids: [key.kid], checkPayer: false,
  });
  assert.equal(mismatchCheck.verdict.exit_code, 1);
  assert.equal(mismatchCheck.verdict.reason, 'claim_mismatch');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator({ dest: SOURCE }),
  }).reason, 'transfer_ix_mismatch');

  const payerPass = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => txWith() });
  assert.equal(payerPass.checked, true);
  assert.equal(payerPass.valid, true);
  assert.equal(payerPass.rail, 'solana');
  assert.equal(payerPass.reason, undefined);

  const payerMissing = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => null });
  assert.equal(payerMissing.checked, false);
  assert.equal(payerMissing.valid, false);
  assert.equal(payerMissing.reason, 'transaction_not_found');

  const noPayee = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => txWith() });
  assert.equal(noPayee.reason, 'no_payee');
  assert.equal(noPayee.checked, false);

  const payerBad = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator({ mint: DEST }) },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(payerBad.reason, 'transfer_ix_mint_mismatch');
  assert.equal(payerBad.checked, true);
  assert.equal(payerBad.valid, false);

  const devnetBad = await verifyPayerBinding({
    payment: { ref: `solana-devnet:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(devnetBad.rail, 'solana');
  assert.equal(devnetBad.reason, 'transfer_ix_genesis_mismatch');

  const lineageReceipt = holder({
    key, taskId: 'xfuel-00000000-0000-4000-8000-0000000003a6', rowHash: 'b6'.repeat(32), loc: locator({ amount: '1999' }),
  });
  lineageReceipt.payment = { ...lineageReceipt.payment, transfer_ix: locator({ mint: DEST }) };
  const leaf = lineageReceipt.inclusion.leaf;
  const lineage = await evaluateLineage({
    bundleText: JSON.stringify({
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      root_receipt_hash: leaf,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [{ receipt_hash: leaf, receipt: lineageReceipt }],
      edges: [],
      opaque_nodes: [],
    }),
    history,
    trustedKids: [key.kid],
    offline: true,
  });
  assert.equal(lineage.result, 'invalid', JSON.stringify({ result: lineage.result, reason: lineage.reason }));
  assert.equal(lineage.reason, 'signature_invalid');
});
