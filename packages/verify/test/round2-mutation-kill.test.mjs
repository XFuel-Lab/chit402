/**
 * Boundary and return-field checks for the remaining Round 2 delta mutants.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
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

function holder({ key, taskId, rowHash, loc, gross = '2000', paymentPatch = {} }) {
  const payment = {
    rail: 'usdc',
    ref: `solana:${SIG}`,
    asset: MINT,
    gross_amount: gross,
    payee: OWNER,
    ...paymentPatch,
  };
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
  };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r2k-'));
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
      loadedAddresses: extra.loaded,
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
          programId: CHANNELS,
          accounts: distributeAccounts,
          data: distributeData(OWNER),
        }],
      },
    },
  };
  return { ...tx, ...patch, meta: { ...tx.meta, ...(patch.meta || {}) }, transaction: patch.transaction || tx.transaction };
}

test('locator parsers keep exact boundaries and success fields', () => {
  assert.equal(paymentRefCluster(` solana:${SIG}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG} `), null);
  assert.equal(paymentRefCluster(`solana: ${SIG}`), null);
  assert.equal(paymentRefCluster(`solana-devnet:${SIG}`).genesis, DEVNET);
  assert.equal(paymentRefCluster(`solana:${SIG}`).cluster, 'mainnet-beta');

  assert.deepEqual(parseTransferIx(locator({ top: 0, inner: 0 })), {
    ok: true,
    locator: locator({ top: 0, inner: 0 }),
  });
  assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
  assert.equal(parseTransferIx(locator({ top: 65536 })).ok, false);
  assert.equal(parseTransferIx(locator({ top: -1 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: 65534 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65535 })).ok, false);
  assert.equal(parseTransferIx(locator({ inner: -1 })).ok, false);
  assert.equal(parseTransferIx({ ...locator(), extra: 1 }).ok, false);
  assert.equal(parseTransferIx(locator({ genesis: 'not-base58-0' })).ok, false);
  assert.equal(parseTransferIx(locator({ amount: '01' })).ok, false);

  const ok = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
    outerTransferIx: locator(),
  });
  assert.deepEqual(ok, {
    present: true,
    ok: true,
    exit: 0,
    reason: 'transfer_ix_signed_not_chain_checked',
    locator: locator(),
    signature: SIG,
    cluster: 'mainnet-beta',
  });
  for (const field of ['genesis', 'top', 'inner', 'mint', 'dest', 'amount']) {
    const patch = field === 'genesis' ? { genesis: DEVNET }
      : field === 'top' ? { top: 1 }
        : field === 'inner' ? { inner: 0 }
          : field === 'mint' ? { mint: DEST }
            : field === 'dest' ? { dest: DEST2 }
              : { amount: '2001' };
    const mismatch = inspectReceiptTransferIx({
      paymentRef: `solana:${SIG}`,
      asset: MINT,
      signedTransferIx: locator(),
      outerTransferIx: locator(patch),
    });
    assert.equal(mismatch.ok, false, field);
    assert.equal(mismatch.reason, 'transfer_ix_mismatch', field);
  }
  const mint = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: DEST,
    signedTransferIx: locator(),
    outerTransferIx: undefined,
  });
  assert.equal(mint.reason, 'transfer_ix_mint_mismatch');
  assert.equal(mint.locator.mint, MINT);
  const absent = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: undefined,
    outerTransferIx: undefined,
  });
  assert.deepEqual(absent, {
    present: false, ok: true, exit: 0, reason: null, locator: null, signature: null, cluster: null,
  });
  const unsigned = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: undefined,
    outerTransferIx: locator(),
  });
  assert.equal(unsigned.reason, 'transfer_ix_unsigned');
  const genesis = inspectReceiptTransferIx({
    paymentRef: `solana:${SIG}`,
    asset: MINT,
    signedTransferIx: locator({ genesis: DEVNET }),
    outerTransferIx: locator({ genesis: DEVNET }),
  });
  assert.equal(genesis.reason, 'transfer_ix_genesis_mismatch');

  const nullifier = deriveSolTransferNullifier({
    genesis: MAINNET, signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST,
  });
  assert.equal(nullifier.length, 64);
  assert.notEqual(nullifier, deriveSolTransferNullifier({
    genesis: MAINNET, signature: SIG, top: 65535, inner: 65534, mint: MINT, dest: DEST,
  }));
  assert.throws(() => deriveSolTransferNullifier({
    genesis: MAINNET, signature: SIG, top: 65536, inner: null, mint: MINT, dest: DEST,
  }), /u16be out of range/);
  assert.throws(() => deriveSolTransferNullifier({
    genesis: MAINNET, signature: SIG, top: -1, inner: null, mint: MINT, dest: DEST,
  }), /u16be out of range/);
  assert.throws(() => deriveSolTransferNullifier({
    genesis: 'g'.repeat(70000), signature: SIG, top: 0, inner: null, mint: MINT, dest: DEST,
  }), /framed field too long/);
});

test('locateTransferInstruction covers key indexes, balances, and raw opcodes', () => {
  const keys = solanaTransferAccountKeys({
    transaction: { message: { accountKeys: [{ pubkey: PAYER }, SOURCE] } },
    meta: { loadedAddresses: { writable: [DEST], readonly: [TOKEN] } },
  });
  assert.deepEqual(keys, [PAYER, SOURCE, DEST, TOKEN]);

  const programName = txWith({
    instructions: [{
      program: 'spl-token-2022',
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
    }],
  });
  assert.equal(locateTransferInstruction(programName, locator()).ok, true);
  const wrongProgram = txWith({
    instructions: [{
      program: 'system',
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
    }],
  });
  assert.equal(locateTransferInstruction(wrongProgram, locator()).ok, false);

  const indexZero = txWith({
    keys: [TOKEN, SOURCE, DEST, PAYER],
    instructions: [{
      programIdIndex: 0,
      accounts: [1, 2, 3],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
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
  const located = locateTransferInstruction(indexZero, locator());
  assert.equal(located.ok, true, located.reason);
  assert.equal(located.transfer.authority, PAYER);
  assert.equal(located.transfer.source, SOURCE);

  const floatIndex = txWith({
    instructions: [{
      programIdIndex: 1.5,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
    }],
  });
  assert.equal(locateTransferInstruction(floatIndex, locator()).ok, false);

  const emptyNamed = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000', authority: '' } },
    }],
  });
  assert.equal(locateTransferInstruction(emptyNamed, locator()).transfer.authority, null);

  const numericIndexAccount = txWith({
    keys: [PAYER, SOURCE, DEST, TOKEN],
    instructions: [{
      programId: TOKEN,
      accounts: [1, 2, 0],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
    }],
  });
  assert.equal(locateTransferInstruction(numericIndexAccount, locator()).ok, true);
  const zeroIndexAccount = txWith({
    keys: [SOURCE, DEST, PAYER, TOKEN],
    instructions: [{
      programId: TOKEN,
      accounts: [0, 1, 2],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
    }],
    pre: [
      { accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
    ],
    post: [
      { accountIndex: 0, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  assert.equal(locateTransferInstruction(zeroIndexAccount, locator()).ok, true);

  const missingMintBalance = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000', authority: PAYER } },
    }],
    pre: [],
    post: [],
  });
  assert.equal(locateTransferInstruction(missingMintBalance, locator()).ok, false);

  const onlyPost = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000', authority: PAYER } },
    }],
    pre: [],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  assert.equal(locateTransferInstruction(onlyPost, locator()).ok, true);

  const wrongMintRow = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transfer', info: { destination: DEST, source: SOURCE, amount: '2000', authority: PAYER } },
    }],
    pre: [
      { accountIndex: 1, mint: DEST, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 2, mint: DEST, owner: OWNER, uiTokenAmount: { amount: '0' } },
    ],
    post: [
      { accountIndex: 1, mint: DEST, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: DEST, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  assert.equal(locateTransferInstruction(wrongMintRow, locator()).ok, false);

  const innerEdge = txWith({
    inner: [{
      index: 0,
      instructions: [
        { programId: TOKEN, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '1' }, authority: PAYER } } },
        { programId: TOKEN, parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } } },
      ],
    }],
  });
  assert.equal(locateTransferInstruction(innerEdge, locator({ inner: 1 })).ok, true);
  assert.equal(locateTransferInstruction(innerEdge, locator({ inner: 2 })).ok, false);
  const nullIx = txWith({
    inner: [{ index: 0, instructions: [null] }],
  });
  assert.equal(locateTransferInstruction(nullIx, locator({ inner: 0 })).reason, 'transfer_ix_instruction_mismatch');

  const checkedNoMintAccount = txWith({
    instructions: [{
      programId: TOKEN,
      accounts: [SOURCE, DEST],
      data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])])),
    }],
  });
  assert.equal(locateTransferInstruction(checkedNoMintAccount, locator()).ok, false);

  const rawNoSource = txWith({
    instructions: [{
      programId: TOKEN,
      accounts: [],
      data: encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)])),
    }],
  });
  assert.equal(locateTransferInstruction(rawNoSource, locator()).ok, false);

  const unsafeAmount = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: 1.5 } } },
    }],
  });
  assert.equal(locateTransferInstruction(unsafeAmount, locator()).ok, false);
  const negativeAmount = txWith({
    instructions: [{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, amount: -1 } },
    }],
  });
  assert.equal(locateTransferInstruction(negativeAmount, locator()).ok, false);
});

test('online locator reports payer, payee, credit, and owner edges exactly', async () => {
  const paid = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payerWallet: PAYER,
    payee: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.deepEqual(paid, {
    checked: true,
    valid: true,
    exit: 0,
    reason: null,
    credited: '2000',
    instructionAmount: '2000',
  });

  const thrown = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => { throw new Error('rpc'); },
  });
  assert.deepEqual(thrown, { checked: false, valid: false, exit: 2, reason: 'payer_unchecked' });

  const payerMismatch = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payerWallet: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(payerMismatch.checked, true);
  assert.equal(payerMismatch.valid, false);
  assert.equal(payerMismatch.exit, 1);
  assert.equal(payerMismatch.reason, `payer_mismatch: authority !== ${OWNER}`);

  const payeeMismatch = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payee: PAYER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(payeeMismatch.reason, `payee_mismatch: destination owner !== ${PAYER}`);
  assert.equal(payeeMismatch.checked, true);

  const destByOwner = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER }),
    payee: OWNER,
    fetchTransaction: async () => txWith(),
  });
  assert.equal(destByOwner.exit, 0, destByOwner.reason);

  const short = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2001',
    fetchTransaction: async () => txWith(),
  });
  assert.equal(short.reason, 'transfer_ix_credit_short');
  assert.equal(short.credited, '2000');
  assert.equal(short.valid, false);

  const equalCredit = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith({
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(equalCredit.exit, 0);

  const noIncrease = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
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
  assert.equal(noIncrease.reason, 'transfer_ix_credit_short');
  assert.equal(noIncrease.credited, '0');

  const missingPreAmount = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      pre: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: 'nope' } },
      ],
    }),
  });
  assert.equal(missingPreAmount.exit, 2);
  assert.equal(missingPreAmount.reason, 'payer_unchecked');

  const newDest = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    payee: OWNER,
    fetchTransaction: async () => txWith({
      pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(newDest.exit, 0, newDest.reason);

  const innerMissing = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ inner: 0 }),
    fetchTransaction: async () => txWith(),
  });
  assert.equal(innerMissing.checked, false);
  assert.equal(innerMissing.exit, 2);
  assert.equal(innerMissing.reason, 'transfer_ix_inner_instructions_missing');

  const topPast = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 1 }),
    fetchTransaction: async () => txWith(),
  });
  assert.equal(topPast.checked, true);
  assert.equal(topPast.reason, 'transfer_ix_instruction_mismatch');

  const setAuthSource = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [
        {
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
        },
        { programId: TOKEN, parsed: { type: 'setAuthority', info: { source: DEST } } },
      ],
    }),
  });
  assert.equal(setAuthSource.reason, 'transfer_ix_owner_changed');

  const rawAuthOther = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith({
      instructions: [
        {
          programId: TOKEN,
          parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' }, authority: PAYER } },
        },
        { programId: TOKEN, accounts: [PAYER], data: encodeBase58(Buffer.from([6, 2])) },
      ],
    }),
  });
  assert.equal(rawAuthOther.exit, 0, rawAuthOther.reason);

  const ownerUnchanged = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => txWith(),
  });
  assert.equal(ownerUnchanged.exit, 0);
});

test('payer binding and receipt checks keep locator verdicts', async () => {
  const claims = receiptPayerClaimsFromEnvelope({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(claims.payment, 'transfer_ix'), false);

  const baseMalformed = await verifyPayerBinding({
    payment: { ref: `base:0x${'11'.repeat(32)}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(baseMalformed.rail, 'base');
  assert.equal(baseMalformed.reason, 'transfer_ix_not_solana');
  assert.equal(baseMalformed.valid, false);

  const mismatch = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: DEST, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  });
  assert.equal(mismatch.reason, 'transfer_ix_mint_mismatch');
  assert.equal(mismatch.checked, true);

  const offline = await withOffline(true, () => verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }));
  assert.equal(offline.checked, false);
  assert.equal(offline.valid, false);
  assert.equal(offline.reason, 'transfer_ix_signed_not_chain_checked');

  const online = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', settled_amount: '2000', asset: MINT, payee: OWNER, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => txWith(), rpcUrl: 'http://127.0.0.1:9' });
  assert.equal(online.valid, true);
  assert.equal(online.checked, true);
  assert.equal(online.reason, undefined);

  const key = syntheticIssuerKey('r2-kill-receipt');
  const history = signedHistory(key);
  const bad = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d1',
    rowHash: 'd1'.repeat(32),
    loc: locator({ mint: DEST }),
  });
  const failed = await verifyReceipt(bad, { trustedKids: [key.kid], issuerHistory: history, checkPayer: false });
  assert.equal(failed.issuer_signature.valid, true);
  assert.equal(failed.issuer_history.ok, true);
  assert.deepEqual(failed.errors, ['transfer_ix_mint_mismatch']);
  assert.equal(failed.overall, 'failed');

  const good = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d2',
    rowHash: 'd2'.repeat(32),
    loc: locator(),
  });
  const offlineGood = await withOffline(true, () => verifyReceipt(good, {
    trustedKids: [key.kid], issuerHistory: history, checkPayer: true, offline: true,
  }));
  assert.equal((offlineGood.warnings || []).includes('transfer_ix_signed_not_chain_checked'), true);
  assert.equal(offlineGood.overall === 'failed', false);

  const noPayment = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d3',
    rowHash: 'd3'.repeat(32),
  });
  delete noPayment.payment;
  const bare = await verifyReceipt(noPayment, { trustedKids: [key.kid], issuerHistory: history, checkPayer: false });
  assert.equal(bare.issuer_signature.valid, true);
  assert.equal((bare.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const outerOnly = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d4',
    rowHash: 'd4'.repeat(32),
  });
  outerOnly.payment = { ...outerOnly.payment, transfer_ix: locator() };
  const unsignedOuter = await verifyReceipt(outerOnly, { trustedKids: [key.kid], issuerHistory: history, checkPayer: false });
  assert.equal((unsignedOuter.errors || []).includes('transfer_ix_unsigned'), true);
  assert.equal(unsignedOuter.overall, 'failed');

  const shellArray = await verifyPublicShell({ public_attestation: {}, payment: [] }, {});
  assert.notEqual(shellArray?.reason, 'transfer_ix_holder_only');
  const shellMissing = await verifyPublicShell({ public_attestation: {}, payment: { asset: MINT } }, {});
  assert.notEqual(shellMissing?.reason, 'transfer_ix_holder_only');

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
  const located = resign({ ...payload, payment: { ...payload.payment, transfer_ix: locator() } });
  const checked = await checkReceiptInput(writeTemp('v7-ix.json', located), {
    offline: true,
    trustedKids: [fixtureKey.kid],
    checkPayer: false,
  });
  assert.equal(checked.verdict.reason, 'transfer_ix_not_solana');
  assert.equal(checked.verdict.exit_code, 1);

  const solKey = syntheticIssuerKey('r2-kill-print');
  const printed = holder({
    key: solKey,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d5',
    rowHash: 'd5'.repeat(32),
    loc: locator(),
  });
  const printCheck = await withOffline(true, () => checkReceiptInput(writeTemp('print.json', printed), {
    offline: true,
    trustedKids: [solKey.kid],
    checkPayer: true,
  }));
  assert.equal((printCheck.verdict.prints || []).includes('transfer_ix_signed_not_chain_checked'), true);

  const plainPrinted = holder({
    key: solKey,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d6',
    rowHash: 'd6'.repeat(32),
  });
  const plainCheck = await checkReceiptInput(writeTemp('plain.json', plainPrinted), {
    offline: true,
    trustedKids: [solKey.kid],
    checkPayer: false,
  });
  assert.equal((plainCheck.verdict.prints || []).includes('transfer_ix_signed_not_chain_checked'), false);
});

test('CLI combined exits follow receipt and voucher precedence', () => {
  const shell = savedShell();
  const shellPath = writeTemp('shell.json', shell);
  const plain = runCli([shellPath, '--offline', '--json']);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.equal(JSON.parse(plain.stdout).exit_code, 0);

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

  const okBoth = runCli([shellPath, '--offline', '--json', '--voucher-evidence', good]);
  assert.equal(okBoth.status, 0, okBoth.stdout + okBoth.stderr);
  const okBody = JSON.parse(okBoth.stdout);
  assert.equal(okBody.exit_code, 0);
  assert.equal(okBody.voucher_evidence.exit_code, 0);
  assert.equal(okBody.result, 'verified_public');

  const voucherInvalid = runCli([shellPath, '--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(voucherInvalid.status, 1);
  assert.equal(JSON.parse(voucherInvalid.stdout).exit_code, 1);
  assert.equal(JSON.parse(voucherInvalid.stdout).voucher_evidence.reason, 'voucher_row_kind_invalid');

  const voucherText = runCli([shellPath, '--offline', '--voucher-evidence', bad]);
  assert.equal(voucherText.status, 1);
  assert.equal(voucherText.stdout.trim().startsWith('{'), false);
  assert.equal(voucherText.stdout.includes('INVALID'), true);
  assert.equal(voucherText.stdout.includes('voucher_row_kind_invalid'), true);

  const receiptGap = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const gapPlain = runCli([receiptGap, '--offline', '--json']);
  assert.equal(gapPlain.status, 2, gapPlain.stdout + gapPlain.stderr);
  const gapAndOk = runCli([receiptGap, '--offline', '--json', '--voucher-evidence', good]);
  assert.equal(gapAndOk.status, 2, gapAndOk.stdout + gapAndOk.stderr);
  assert.equal(JSON.parse(gapAndOk.stdout).exit_code, 2);
  const gapAndBad = runCli([receiptGap, '--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(gapAndBad.status, 1);
  const gapText = runCli([receiptGap, '--offline', '--voucher-evidence', good]);
  assert.equal(gapText.status, 2);
  assert.equal(gapText.stdout.includes('COULD_NOT_CHECK'), true);

  const onlineOpen = runCli([shellPath, '--json', '--voucher-evidence', open]);
  assert.equal(onlineOpen.status, 2, onlineOpen.stdout + onlineOpen.stderr);
  assert.equal(JSON.parse(onlineOpen.stdout).voucher_evidence.exit_code, 2);

  const missing = runCli(['--offline', '--json', '--voucher-evidence', '/no/such/voucher-r2.json']);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).message.includes('voucher evidence file'), true);

  const big = writeTemp('big-voucher.json', 'x'.repeat(2 * 1024 * 1024 + 1));
  const oversized = runCli(['--offline', '--json', '--voucher-evidence', big]);
  assert.equal(JSON.parse(oversized.stdout).reason, 'voucher_input_limit_exceeded');
  assert.equal(JSON.parse(oversized.stdout).message, 'The voucher evidence file is too large.');

  const lineageOk = writeTemp('lineage-ok.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: shell.inclusion.leaf_hash,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: shell }],
    edges: [],
    opaque_nodes: [],
  });
  const lineagePlain = runCli(['--offline', '--json', '--lineage', lineageOk]);
  assert.equal(lineagePlain.status, 0, lineagePlain.stdout + lineagePlain.stderr);

  const lineageAndBad = runCli(['--offline', '--json', '--lineage', lineageOk, '--voucher-evidence', bad]);
  assert.equal(lineageAndBad.status, 1, lineageAndBad.stdout + lineageAndBad.stderr);
  assert.equal(JSON.parse(lineageAndBad.stdout).exit_code, 1);

  const lineageAndOpen = runCli(['--json', '--lineage', lineageOk, '--voucher-evidence', open]);
  assert.equal(lineageAndOpen.status, 2, lineageAndOpen.stdout + lineageAndOpen.stderr);
  assert.equal(JSON.parse(lineageAndOpen.stdout).exit_code, 2);

  const lineageAndOk = runCli(['--offline', '--json', '--lineage', lineageOk, '--voucher-evidence', good]);
  assert.equal(lineageAndOk.status, 0, lineageAndOk.stdout + lineageAndOk.stderr);
  assert.equal(JSON.parse(lineageAndOk.stdout).exit_code, 0);

  const badLineage = writeTemp('lineage-bad.json', { schema: 'nope' });
  const badLineageAndOpen = runCli(['--json', '--lineage', badLineage, '--voucher-evidence', open]);
  assert.equal(badLineageAndOpen.status, 2);
  const badLineageAndOk = runCli(['--offline', '--json', '--lineage', badLineage, '--voucher-evidence', good]);
  assert.equal(badLineageAndOk.status, 1);

  const withReceipt = runCli([shellPath, '--offline', '--json', '--lineage', lineageOk, '--voucher-evidence', good]);
  assert.equal(withReceipt.status, 0, withReceipt.stdout + withReceipt.stderr);
  assert.equal(JSON.parse(withReceipt.stdout).result, 'verified_public');
  assert.equal(JSON.parse(withReceipt.stdout).voucher_evidence.exit_code, 0);

  const offlineLabel = runCli(['--offline', '--json', '--voucher-evidence', good]);
  assert.equal(JSON.parse(offlineLabel.stdout).label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
  const onlineLabel = runCli(['--json', '--voucher-evidence', good]);
  assert.equal(JSON.parse(onlineLabel.stdout).label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
  const invalidLabel = runCli(['--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(JSON.parse(invalidLabel.stdout).label, null);
});

test('voucher normalizer and sweeps cover remaining amount, party, and instruction edges', async () => {
  assert.equal(normalizeVoucherClaim({ network: 'eip155:8453', channel_id: '', signed_max_claimable: '1' }).ok, false);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', transaction: '   ',
  }).reason, 'voucher_transaction_forbidden');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', transaction: null,
  }).ok, true);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5000', reference: 'nope',
  }).reason, 'voucher_reference_malformed');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', extra: { commitmentId: `${EVM_CHANNEL}:5000` },
  }).ok, true);
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channelId: EVM_CHANNEL, signedMaxClaimable: 7,
  }).key.signed_max_claimable, '7');
  assert.equal(normalizeVoucherClaim({
    network: 'eip155:8453', channel_id: EVM_CHANNEL, signed_max_claimable: '5', chargedCumulativeAmount: '5',
  }).charged_cumulative_amount, '5');
  const typed = evaluateVoucherEvidenceOffline(evidence([{ ...evmClaim(), kind: undefined, type: 'voucher_claim' }]));
  assert.equal(typed.exit_code, 0, typed.reason);

  const sameCharged = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '1000' }),
    evmClaim({ signed_max_claimable: '6000', charged_cumulative_amount: '1000' }),
  ]));
  assert.equal(sameCharged.exit_code, 0, sameCharged.reason);
  assert.equal(sameCharged.voucher_pending_total, '1000');

  const pendingZero = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000', charged_cumulative_amount: '1000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '0', claimed_watermark_after: '1000',
    },
  ]));
  assert.equal(pendingZero.channels[0].pending, '0');

  const firstSweepGap = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '4000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '1000', claimed_watermark_before: '500', claimed_watermark_after: '1500',
    },
  ]));
  assert.equal(firstSweepGap.exit_code, 0, firstSweepGap.reason);
  const secondSweepGap = evaluateVoucherEvidenceOffline(evidence([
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
  assert.equal(secondSweepGap.reason, 'voucher_sweep_watermark_mismatch');

  const missingParty = evaluateVoucherEvidenceOffline(evidence([
    { ...evmClaim(), payer: 'nope' },
  ]));
  assert.equal(missingParty.reason, 'voucher_party_invalid');

  const sweepMissingParty = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      payer: 'nope',
    },
  ]));
  assert.equal(sweepMissingParty.reason, 'voucher_party_invalid');

  assert.equal(parseVoucherEvidenceText(JSON.stringify(evidence([evmClaim()]))).ok, true);
  assert.equal(parseVoucherEvidenceText(`{"schema":"chit402.voucher_evidence.v1","rows":[],"rows":[]}`).reason, 'voucher_unreadable');

  const doc = evmSweepDoc();
  const base = evmPaidFetchers();
  const paid = await evaluateVoucherEvidence({ document: doc, offline: false, ...base });
  assert.equal(paid.exit_code, 0, paid.reason);
  assert.equal(paid.result, 'verified');
  assert.equal(paid.label, null);

  const statusString = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), status: '1' }),
  });
  assert.equal(statusString.exit_code, 0, statusString.reason);

  const missingBlock = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), blockNumber: 'nope' }),
  });
  assert.equal(missingBlock.reason, 'voucher_sweep_not_finalized');
  assert.equal(missingBlock.exit_code, 2);

  const missingIndex = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), transactionIndex: null }),
  });
  assert.equal(missingIndex.exit_code, 2);

  const ahead = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchFinalizedBlock: async () => ({ number: '0x0f' }),
  });
  assert.equal(ahead.exit_code, 2);

  const removedReceiptLog = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({
      ...(await base.fetchEvmReceipt()),
      logs: [{ ...(await base.fetchEvmReceipt()).logs[0], removed: true }],
    }),
  });
  assert.equal(removedReceiptLog.reason, 'voucher_sweep_log_removed');

  const badAmountLog = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({
      ...(await base.fetchEvmReceipt()),
      logs: [{ ...(await base.fetchEvmReceipt()).logs[0], data: '0xzz' }],
    }),
  });
  assert.equal(badAmountLog.exit_code, 1);
  assert.equal(badAmountLog.reason, 'voucher_sweep_mismatch');

  const shortPay = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({
      ...(await base.fetchEvmReceipt()),
      logs: [{ ...(await base.fetchEvmReceipt()).logs[0], data: `0x${word(1999)}` }],
    }),
  });
  assert.equal(shortPay.reason, 'voucher_sweep_mismatch');

  const skippedLog = await evaluateVoucherEvidence({
    document: doc, offline: false, ...base,
    fetchEvmReceipt: async () => ({
      ...(await base.fetchEvmReceipt()),
      logs: [null, { address: 1 }, (await base.fetchEvmReceipt()).logs[0]],
    }),
  });
  assert.equal(skippedLog.exit_code, 0, skippedLog.reason);

  const claimOtherChannel = await evaluateVoucherEvidence({
    document: doc, offline: false, ...evmPaidFetchers({ topics: [EVM_CLAIMED_TOPIC, `0x${'cd'.repeat(32)}`, `0x${'0'.repeat(24)}${'11'.repeat(20)}`] }),
  });
  assert.equal(claimOtherChannel.reason, 'voucher_sweep_channel_mismatch');

  const claimShort = await evaluateVoucherEvidence({
    document: doc, offline: false, ...evmPaidFetchers({ data: `0x${word(1)}${word(1)}` }),
  });
  assert.equal(claimShort.reason, 'voucher_sweep_channel_mismatch');

  const claimBadTopic = await evaluateVoucherEvidence({
    document: doc, offline: false, ...evmPaidFetchers({ topics: ['0x'+'11'.repeat(32), EVM_CHANNEL] }),
  });
  assert.equal(claimBadTopic.reason, 'voucher_sweep_channel_mismatch');

  const far = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), blockNumber: '0xc351' }),
    fetchFinalizedBlock: async () => ({ number: '0xc351' }),
    fetchEvmLogs: async (filter) => {
      if (filter.fromBlock === '0x0') return [];
      return [];
    },
  });
  assert.equal(far.exit_code, 2);
  assert.equal(far.reason, 'voucher_sweep_not_finalized');

  const windowEdge = [];
  const edge = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    ...base,
    fetchEvmReceipt: async () => ({ ...(await base.fetchEvmReceipt()), blockNumber: '0x1f4' }),
    fetchFinalizedBlock: async () => ({ number: '0x1f4' }),
    fetchEvmLogs: async (filter) => {
      windowEdge.push([filter.fromBlock, filter.toBlock]);
      return [];
    },
  });
  assert.equal(edge.reason, 'voucher_sweep_channel_mismatch');
  assert.deepEqual(windowEdge, [['0x1', '0x1f4'], ['0x0', '0x0']]);

  const svm = svmDoc();
  const svmPaid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(svmPaid.exit_code, 0, svmPaid.reason);

  const noMeta = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => ({ meta: null, transaction: { signatures: [SIG] } }),
  });
  assert.equal(noMeta.exit_code, 2);

  const badSig = await evaluateVoucherEvidence({
    document: svm, offline: false,
    fetchSolanaTransaction: async () => svmPaidTx({ transaction: { signatures: [OWNER], message: svmPaidTx().transaction.message } }),
  });
  assert.equal(badSig.reason, 'voucher_sweep_signature_mismatch');

  const settleOnly = svmPaidTx();
  settleOnly.transaction.message.instructions[0].data = encodeBase58(Buffer.from([2]));
  const claimOnly = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => settleOnly,
  });
  assert.equal(claimOnly.reason, 'voucher_sweep_claim_only');

  const neither = svmPaidTx();
  neither.transaction.message.instructions[0] = { programId: TOKEN, parsed: { type: 'transfer', info: {} } };
  const notSettle = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => neither,
  });
  assert.equal(notSettle.reason, 'voucher_sweep_not_settle');

  const noInstructions = svmPaidTx();
  noInstructions.transaction.message.instructions = [];
  noInstructions.meta.innerInstructions = [];
  const uncheckedIx = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => noInstructions,
  });
  assert.equal(uncheckedIx.exit_code, 2);

  const indexedProgram = svmPaidTx();
  indexedProgram.transaction.message.accountKeys = [...indexedProgram.transaction.message.accountKeys, CHANNELS];
  indexedProgram.transaction.message.instructions[0] = {
    programIdIndex: indexedProgram.transaction.message.accountKeys.length - 1,
    accounts: indexedProgram.transaction.message.instructions[0].accounts,
    data: indexedProgram.transaction.message.instructions[0].data,
  };
  const indexedPaid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => indexedProgram,
  });
  assert.equal(indexedPaid.exit_code, 0, indexedPaid.reason);

  const programIndexZero = svmPaidTx();
  programIndexZero.transaction.message.accountKeys = [CHANNELS, ...programIndexZero.transaction.message.accountKeys];
  programIndexZero.meta.preTokenBalances = [{ accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } }];
  programIndexZero.meta.postTokenBalances = [{ accountIndex: 1, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } }];
  programIndexZero.transaction.message.instructions[0] = {
    programIdIndex: 0,
    accounts: svmPaidTx().transaction.message.instructions[0].accounts,
    data: svmPaidTx().transaction.message.instructions[0].data,
  };
  const zeroPaid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => programIndexZero,
  });
  assert.equal(zeroPaid.exit_code, 0, zeroPaid.reason);

  const innerDistribute = svmPaidTx();
  const distribute = innerDistribute.transaction.message.instructions[0];
  innerDistribute.transaction.message.instructions = [{ programId: TOKEN, parsed: { type: 'transfer', info: {} } }];
  innerDistribute.meta.innerInstructions = [{
    index: 0,
    instructions: [
      { ...distribute, stackHeight: 2 },
      { ...svmPaidTx().meta.innerInstructions[0].instructions[0], stackHeight: 3 },
    ],
  }];
  const innerPaid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => innerDistribute,
  });
  assert.equal(innerPaid.exit_code, 0, innerPaid.reason);

  const skippedGroup = svmPaidTx();
  skippedGroup.meta.innerInstructions = [
    null,
    { index: '0', instructions: [] },
    { index: 0, instructions: svmPaidTx().meta.innerInstructions[0].instructions },
  ];
  const skippedPaid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => skippedGroup,
  });
  assert.equal(skippedPaid.exit_code, 0, skippedPaid.reason);

  const stacked = svmPaidTx();
  stacked.meta.innerInstructions[0].instructions = [
    { ...stacked.meta.innerInstructions[0].instructions[0], stackHeight: 2 },
    { programId: TOKEN, stackHeight: 2, parsed: { type: 'transferChecked', info: { source: DEST, destination: DEST2, mint: MINT, tokenAmount: { amount: '2000' } } } },
    { programId: TOKEN, stackHeight: 1, parsed: { type: 'transferChecked', info: { source: DEST, destination: DEST2, mint: MINT, tokenAmount: { amount: '1' } } } },
  ];
  stacked.transaction.message.instructions[0] = {
    ...stacked.transaction.message.instructions[0],
  };
  const stackedPaid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => stacked,
  });
  assert.equal(stackedPaid.exit_code, 0, stackedPaid.reason);

  const shortRaw = svmPaidTx();
  shortRaw.meta.innerInstructions[0].instructions = [{
    programId: TOKEN,
    accounts: [DEST, DEST2],
    data: encodeBase58(Buffer.from([3, 1, 2])),
  }];
  const shortRawResult = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => shortRaw,
  });
  assert.equal(shortRawResult.exit_code, 1);

  const token2022 = svmPaidTx();
  token2022.meta.innerInstructions[0].instructions[0].programId = TOKEN22;
  const token2022Paid = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => token2022,
  });
  assert.equal(token2022Paid.exit_code, 0, token2022Paid.reason);

  const wrongMintTransfer = svmPaidTx();
  wrongMintTransfer.meta.innerInstructions[0].instructions[0].parsed.info.mint = DEST;
  const wrongMint = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => wrongMintTransfer,
  });
  assert.equal(wrongMint.exit_code, 1);

  const noDestinations = svmPaidTx();
  noDestinations.transaction.message.instructions[0].data = distributeData(PAYER);
  const destMiss = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => noDestinations,
  });
  assert.equal(destMiss.reason, 'voucher_sweep_mismatch');
  assert.equal(destMiss.exit_code, 1);

  const countZero = svmPaidTx();
  const zeroCount = Buffer.alloc(5);
  zeroCount[0] = 7;
  countZero.transaction.message.instructions[0].data = encodeBase58(zeroCount);
  const zero = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => countZero,
  });
  assert.equal(zero.exit_code, 1);

  const bpsZero = svmPaidTx();
  bpsZero.transaction.message.instructions[0].data = distributeData(OWNER, 0);
  const bps = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => bpsZero,
  });
  assert.equal(bps.exit_code, 1);

  const missingBalances = svmPaidTx();
  missingBalances.meta.preTokenBalances = null;
  const balances = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => missingBalances,
  });
  assert.equal(balances.exit_code, 2);

  const newAccount = svmPaidTx();
  newAccount.meta.preTokenBalances = [];
  const created = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => newAccount,
  });
  assert.equal(created.exit_code, 0, created.reason);

  const badPost = svmPaidTx();
  badPost.meta.postTokenBalances[0].uiTokenAmount.amount = 'nope';
  const badPostResult = await evaluateVoucherEvidence({
    document: svm, offline: false, fetchSolanaTransaction: async () => badPost,
  });
  assert.equal(badPostResult.exit_code, 2);

  const shared = evidence([
    svmDoc().rows[0],
    { ...svmDoc().rows[0], extra: { commitmentId: `${DEST2}:2000` }, channel_id: undefined },
    svmDoc().rows[1],
    { ...svmDoc().rows[1], channel_id: DEST2 },
  ]);
  const sharedResult = await evaluateVoucherEvidence({
    document: shared, offline: false, fetchSolanaTransaction: async () => svmPaidTx(),
  });
  assert.equal(sharedResult.exit_code, 1);

  const missingTx = evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
    },
  ]);
  const onlineMissing = await evaluateVoucherEvidence({ document: missingTx, offline: false });
  assert.equal(onlineMissing.exit_code, 2);
  assert.equal(onlineMissing.reason, 'voucher_sweep_tx_missing');

  const inheritedMissing = evidence([
    { ...evmClaim({ signed_max_claimable: '2000' }), recipient: undefined, asset: undefined },
    {
      kind: 'channel_sweep', network: 'eip155:8453', channel_id: EVM_CHANNEL,
      settled_delta: '2000', claimed_watermark_before: '0', claimed_watermark_after: '2000',
      payout_tx: `0x${'22'.repeat(32)}`,
    },
  ]);
  const inherited = evaluateVoucherEvidenceOffline(inheritedMissing);
  assert.equal(inherited.exit_code, 1);
});

test('lineage accepts signed history and rejects locator, asset, and mixed-payment edges', async () => {
  const key = syntheticIssuerKey('r2-kill-lineage');
  const history = signedHistory(key);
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

  const one = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e1', rowHash: 'e1'.repeat(32), loc: locator() });
  const two = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e2', rowHash: 'e2'.repeat(32), loc: locator({ top: 1 }) });
  const distinct = await reportFor([one, two]);
  assert.equal(distinct.result, 'verified', JSON.stringify(distinct));
  assert.equal(distinct.verified_receipt_count, 2);

  const bad = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e3', rowHash: 'e3'.repeat(32), loc: locator({ top: -1 }) });
  const badReport = await reportFor([bad, one]);
  assert.equal(badReport.result, 'invalid', JSON.stringify(badReport));
  assert.equal(badReport.reason, 'signature_invalid');
  assert.equal(badReport.verified_receipt_count, 0);

  const noAsset = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000e4',
    rowHash: 'e4'.repeat(32),
    loc: locator(),
    paymentPatch: { asset: undefined },
  });
  const assetReport = await reportFor([noAsset, one]);
  assert.equal(typeof assetReport.result, 'string');

  const bare = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e5', rowHash: 'e5'.repeat(32) });
  const mixed = await reportFor([one, bare]);
  assert.equal(mixed.reason, 'lineage_payment_conflict');

  const same = holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e6', rowHash: 'e6'.repeat(32), loc: locator() });
  const dedup = await reportFor([one, same]);
  assert.equal(dedup.result, 'verified', JSON.stringify(dedup));
});
