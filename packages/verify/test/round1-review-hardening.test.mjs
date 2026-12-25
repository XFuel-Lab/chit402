/**
 * Round 1 review hardening for the Solana locator and voucher evidence.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

await import('./dist-built.mjs');

const { receiptLeafHash } = await import('../dist/eip712.js');
const { evaluateLineage, lineageExitCode } = await import('../dist/lineage-rows.js');
const {
  inspectReceiptTransferIx,
  locateTransferInstruction,
  parseTransferIx,
  paymentRefCluster,
  verifySolanaTransferIxOnline,
} = await import('../dist/solana-transfer-ix.js');
const { verifyPayerBinding, payerCheckOutcome } = await import('../dist/payer.js');
const { fetchSolanaTransactionFinalized } = await import('../dist/solana-payer.js');
const { verifyReceipt } = await import('../dist/index.js');
const { verifyPublicShell, checkReceiptInput } = await import('../dist/check-input.js');
const { withOffline } = await import('../dist/offline.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const {
  normalizeVoucherClaim,
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
} = await import('../dist/voucher-evidence.js');

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const DEST2 = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const OWNER = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SPONSOR = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const OTHER_SIG = '3SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOURCE = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const BOOK = 'ab'.repeat(16);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

const EVM_CHANNEL = `0x${'ab'.repeat(32)}`;
const SVM_CHANNEL = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const EVM_PAYER = '0x253695ff2daa549980d9181b962d042b73a5e499';
const EVM_RECIPIENT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const EVM_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SVM_PAYER = PAYER;
const SVM_RECIPIENT = OWNER;
const SVM_ASSET = MINT;
const PAYEE_TOKEN = DEST;

function locator(patch = {}) {
  return { genesis: MAINNET_GENESIS, top: 0, inner: null, mint: MINT, dest: DEST, amount: '2000', ...patch };
}

function transferIx(mint, dest, amount, programId = TOKEN) {
  return {
    program: programId === TOKEN_2022 ? 'spl-token-2022' : 'spl-token',
    programId,
    parsed: { type: 'transferChecked', info: { mint, destination: dest, source: SOURCE, tokenAmount: { amount: String(amount) } } },
  };
}

function txWith(instructions, extra = {}) {
  return {
    meta: extra.meta === null ? null : {
      err: extra.err ?? null,
      preTokenBalances: extra.pre || [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
        { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: extra.post || [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '5000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
        { accountIndex: 3, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '3000' } },
      ],
      innerInstructions: extra.innerInstructions,
      loadedAddresses: extra.loadedAddresses,
    },
    transaction: {
      signatures: extra.signatures || [SIG],
      message: {
        accountKeys: extra.accountKeys || [
          { pubkey: extra.feePayer || PAYER, signer: true },
          { pubkey: SOURCE },
          { pubkey: DEST },
          { pubkey: DEST2 },
          { pubkey: TOKEN },
        ],
        instructions,
      },
    },
  };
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

function distributeData(recipient, bps = 10000) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const share = Buffer.alloc(2);
  share.writeUInt16LE(bps);
  return encodeBase58(Buffer.concat([Buffer.from([7]), count, decodeBase58(recipient), share]));
}

function payoutInner(source, destination, amount, index = 0) {
  return [{
    index,
    instructions: [{
      programId: TOKEN,
      parsed: {
        type: 'transferChecked',
        info: { source, destination, mint: MINT, tokenAmount: { amount: String(amount) } },
      },
    }],
  }];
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
  return '1'.repeat(zeros) + digits.reverse().map((digit) => alphabet[digit]).join('');
}

function u64le(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function holder({ key, taskId, rowHash, loc, gross = '2000', ref = `solana:${SIG}`, settled }) {
  const payment = { rail: 'usdc', ref, asset: MINT, gross_amount: gross, payee: OWNER };
  if (settled) payment.settled_amount = settled;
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
      jws: signHeader({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }, JSON.stringify(claims), key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        jws: signHeader({ alg: 'ES256', typ: 'chit402-book-seq+jwt', kid: key.kid }, JSON.stringify(book), key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}

function historyFor(key) {
  return {
    schema: 'xfuel.issuer_history.v2',
    entries: [{
      kid: key.kid,
      jwk: key.publicJwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function sealEdge(parent, child, key) {
  const pay = {
    chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    tx_ref: SIG,
    asset: MINT,
    payer: PAYER,
    auth_nonce: null,
  };
  const body = {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    relation: 'delegated_spend',
    timing: 'settlement_adjacent',
    parent: { receipt_hash: parent.inclusion.leaf, task_id: parent.task_id, book_ref: BOOK, payment_key: pay },
    child: { receipt_hash: child.inclusion.leaf, task_id: child.task_id, book_ref: BOOK, payment_key: pay },
    cross_book: false,
    parent_consent: 'same_book',
    anchor_ref: null,
  };
  const canonical = jcsCanonicalize(body);
  const row_hash = sha256(canonical);
  const encoded = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'chit402-lineage-row+jwt', kid: key.kid })).toString('base64url');
  const input = `${encoded}.${Buffer.from(canonical).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return { ...body, row_hash, signature: { alg: 'ES256', kid: key.kid, jws: `${input}.${sig.toString('base64url')}` } };
}

async function lineageCount(receipts, history, key) {
  const hashes = receipts.map((receipt) => receipt.inclusion.leaf);
  const edges = receipts.length === 2 ? [sealEdge(receipts[0], receipts[1], key)] : [];
  const report = await evaluateLineage({
    offline: true,
    history,
    bundle: {
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      exported_at: '2024-06-01T00:00:00Z',
      root_receipt_hash: hashes[0],
      receipts: receipts.map((receipt, i) => ({ receipt, receipt_hash: hashes[i] })),
      edges,
      opaque_nodes: [],
    },
  });
  const count = (report.spend_by_asset || []).reduce((sum, row) => sum + row.receipt_count, 0);
  return { report, exit: lineageExitCode(report), count };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-r1-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 20000 });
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

function sweep(patch = {}) {
  return {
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
  };
}

test('paymentRefCluster rejects whitespace and non-base58 signatures', () => {
  assert.equal(paymentRefCluster(`solana:${SIG}`).signature, SIG);
  assert.equal(paymentRefCluster(` solana:${SIG}`), null);
  assert.equal(paymentRefCluster(`solana:${SIG} `), null);
  assert.equal(paymentRefCluster(`solana: ${SIG}`), null);
  assert.equal(paymentRefCluster('solana:0OIl'), null);
  assert.equal(paymentRefCluster(`solana-devnet:${SIG}`).cluster, 'devnet');
  assert.equal(inspectReceiptTransferIx({
    paymentRef: `solana: ${SIG}`,
    asset: MINT,
    signedTransferIx: locator(),
  }).reason, 'transfer_ix_not_solana');
});

test('parseTransferIx accepts inner 0 and rejects inner 65535, bad mint and dest', () => {
  assert.equal(parseTransferIx(locator({ inner: 0 })).ok, true);
  assert.equal(parseTransferIx(locator({ inner: 65535 })).ok, false);
  assert.equal(parseTransferIx(locator({ mint: 'not-a-mint' })).ok, false);
  assert.equal(parseTransferIx(locator({ dest: 'not-a-dest' })).ok, false);
  assert.equal(parseTransferIx(locator({ top: 65535 })).ok, true);
});

test('batched owner dest credits only the located ATA', async () => {
  const tx = txWith([
    transferIx(MINT, DEST, 2000),
    transferIx(MINT, DEST2, 3000),
  ]);
  const over = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER, amount: '2000' }),
    settledAmount: '5000',
    fetchTransaction: async () => tx,
  });
  assert.equal(over.exit, 1);
  assert.equal(over.reason, 'transfer_ix_credit_short');
  assert.equal(over.credited, '2000');
  const exact = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER, amount: '2000' }),
    settledAmount: '2000',
    fetchTransaction: async () => tx,
  });
  assert.equal(exact.exit, 0, exact.reason);
  assert.equal(exact.credited, '2000');
});

test('online locator guards signature, meta, owner change, and malformed amounts', async () => {
  const good = txWith([transferIx(MINT, DEST, 2000)]);
  const mismatch = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith([transferIx(MINT, DEST, 2000)], { signatures: [OTHER_SIG] }),
  });
  assert.equal(mismatch.exit, 1);
  assert.equal(mismatch.reason, 'transfer_ix_signature_mismatch');

  const missingMeta = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    fetchTransaction: async () => ({ ...good, meta: null }),
  });
  assert.equal(missingMeta.exit, 2);
  assert.equal(missingMeta.reason, 'payer_unchecked');

  const ownerChange = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith([transferIx(MINT, DEST, 2000)], {
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: SPONSOR, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(ownerChange.exit, 1);
  assert.equal(ownerChange.reason, 'transfer_ix_owner_changed');

  const setAuth = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith([
      transferIx(MINT, DEST, 2000),
      { programId: TOKEN, parsed: { type: 'setAuthority', info: { account: DEST } } },
    ]),
  });
  assert.equal(setAuth.exit, 1);
  assert.equal(setAuth.reason, 'transfer_ix_owner_changed');

  const malformedSettled = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '02000',
    fetchTransaction: async () => good,
  });
  assert.equal(malformedSettled.exit, 1);
  assert.equal(malformedSettled.reason, 'transfer_ix_settled_amount_malformed');

  const malformedBalance = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    fetchTransaction: async () => txWith([transferIx(MINT, DEST, 2000)], {
      post: [
        { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2,000' } },
      ],
    }),
  });
  assert.equal(malformedBalance.exit, 2);
  assert.equal(malformedBalance.reason, 'payer_unchecked');
});

test('raw Transfer and TransferChecked lengths, decimals, and program index', async () => {
  const transferData = encodeBase58(Buffer.concat([Buffer.from([3]), u64le(2000)]));
  const checked = Buffer.concat([Buffer.from([12]), u64le(2000), Buffer.from([6])]);
  const rawTransfer = {
    programIdIndex: 4,
    accounts: [1, 2, 0],
    data: transferData,
  };
  const located = locateTransferInstruction(txWith([rawTransfer]), locator());
  assert.equal(located.ok, true, located.reason);
  assert.equal(located.transfer.amount, '2000');

  const shortTransfer = locateTransferInstruction(txWith([{ ...rawTransfer, data: encodeBase58(Buffer.from([3, 1, 2])) }]), locator());
  assert.equal(shortTransfer.ok, false);
  assert.equal(shortTransfer.reason, 'transfer_ix_instruction_mismatch');

  const checkedIx = { programId: TOKEN, accounts: [1, 4, 2, 0], data: encodeBase58(checked) };
  const checkedLoc = locateTransferInstruction(txWith([checkedIx]), locator());
  assert.equal(checkedLoc.ok, true, checkedLoc.reason);

  const noDecimals = locateTransferInstruction(txWith([{
    programId: TOKEN,
    accounts: [1, 4, 2, 0],
    data: encodeBase58(Buffer.concat([Buffer.from([12]), u64le(2000)])),
  }]), locator());
  assert.equal(noDecimals.ok, false);

  const oob = locateTransferInstruction(txWith([{
    program: 'spl-token',
    programIdIndex: 99,
    accounts: [1, 2, 0],
    data: transferData,
  }]), locator());
  assert.equal(oob.ok, false);
  assert.equal(oob.reason, 'transfer_ix_instruction_mismatch');

  const top = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ top: 3 }),
    fetchTransaction: async () => txWith([transferIx(MINT, DEST, 2000)]),
  });
  assert.equal(top.exit, 1);
});

test('source owner comes from preTokenBalances, not the fee payer', async () => {
  const spoof = txWith([{
    programId: TOKEN,
    parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
  }], {
    feePayer: SPONSOR,
    pre: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
    ],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  const asSponsor = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payerWallet: SPONSOR,
    payee: OWNER,
    fetchTransaction: async () => spoof,
  });
  assert.equal(asSponsor.exit, 1);
  assert.match(String(asSponsor.reason), /^payer_mismatch:/);

  const missingOwner = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator(),
    settledAmount: '2000',
    payerWallet: SPONSOR,
    fetchTransaction: async () => txWith([{
      programId: TOKEN,
      parsed: { type: 'transferChecked', info: { mint: MINT, destination: DEST, source: SOURCE, tokenAmount: { amount: '2000' } } },
    }], {
      feePayer: SPONSOR,
      pre: [
        { accountIndex: 1, mint: MINT, uiTokenAmount: { amount: '10000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      post: [
        { accountIndex: 1, mint: MINT, uiTokenAmount: { amount: '8000' } },
        { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
      ],
    }),
  });
  assert.equal(missingOwner.exit, 2);
  assert.equal(missingOwner.reason, 'payer_unchecked');
});

test('payer locator path rejects payee mismatch and keeps the bare Solana path', async () => {
  const tx = txWith([transferIx(MINT, DEST, 2000)]);
  const missingPayee = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', asset: MINT, transfer_ix: locator() },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransactionFinalized: async () => tx });
  assert.equal(missingPayee.reason, 'no_payee');
  assert.equal(payerCheckOutcome(missingPayee), 'unchecked');

  const bare = await verifyPayerBinding({
    payment: { ref: `solana:${SIG}`, gross_amount: '2000', payee: OWNER, asset: MINT },
    caller_binding: { payer_wallet: PAYER },
  }, { fetchSolanaTransaction: async () => tx });
  assert.equal(bare.rail, 'solana');
});

test('fetchSolanaTransactionFinalized sends finalized jsonParsed params', async () => {
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: { slot: 1 } }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { slot: 1 } }),
    };
  };
  try {
    const got = await fetchSolanaTransactionFinalized(SIG, 'http://127.0.0.1:9');
    assert.equal(got.slot, 1);
    assert.equal(seen[0].body.method, 'getTransaction');
    assert.deepEqual(seen[0].body.params[1], {
      encoding: 'jsonParsed',
      commitment: 'finalized',
      maxSupportedTransactionVersion: 0,
    });
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: null }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }),
    });
    assert.equal(await fetchSolanaTransactionFinalized(SIG, 'http://127.0.0.1:9'), null);
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: 'nope' }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'nope' }),
    });
    await assert.rejects(() => fetchSolanaTransactionFinalized(SIG, 'http://127.0.0.1:9'));
  } finally {
    globalThis.fetch = original;
  }
});

test('public shell rejects transfer_ix and holder check prints the offline locator label', async () => {
  const shell = await verifyPublicShell({
    public_attestation: { status: 'pending' },
    payment: { transfer_ix: locator() },
  }, { history: null });
  assert.equal(shell.result, 'invalid');
  assert.equal(shell.reason, 'transfer_ix_holder_only');

  const key = syntheticIssuerKey('r1-offline');
  const receipt = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d1',
    rowHash: 'd1'.repeat(32),
    loc: locator(),
  });
  const offline = await withOffline(true, () => verifyReceipt(receipt, {
    jwks: { keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256' }] },
    trustedKids: [key.kid],
    offline: true,
  }));
  assert.equal((offline.warnings || []).includes('transfer_ix_signed_not_chain_checked'), true);

  const file = writeTemp('holder.json', receipt);
  const checked = await withOffline(true, () => checkReceiptInput(file, { offline: true }));
  assert.equal(JSON.stringify(checked).includes('transfer_ix_holder_only'), false);
  const publicChecked = await checkReceiptInput(JSON.stringify({
    public_attestation: { status: 'pending' },
    payment: { transfer_ix: locator() },
  }), { offline: true, publicInput: true });
  assert.equal(JSON.stringify(publicChecked).includes('transfer_ix_holder_only'), true);
});

test('verifyReceipt locator branches: mismatch, unchecked signature, offline without JWKS', async () => {
  const key = syntheticIssuerKey('r1-index');
  const receipt = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d2',
    rowHash: 'd2'.repeat(32),
    loc: locator(),
  });
  receipt.payment = { ...receipt.payment, transfer_ix: locator({ amount: '3000' }) };
  const mismatch = await verifyReceipt(receipt, {
    jwks: { keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256' }] },
    trustedKids: [key.kid],
  });
  assert.equal((mismatch.errors || []).includes('transfer_ix_mismatch'), true);

  const unchecked = holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d3',
    rowHash: 'd3'.repeat(32),
    loc: locator(),
  });
  unchecked.issuer_signature = { alg: 'ES256', kid: key.kid };
  const uncheckedResult = await verifyReceipt(unchecked);
  assert.equal((uncheckedResult.errors || []).some((err) => String(err).startsWith('transfer_ix_')), false);

  const offline = await withOffline(true, () => verifyReceipt(holder({
    key,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000d4',
    rowHash: 'd4'.repeat(32),
    loc: locator(),
  }), {
    jwks: { keys: [{ ...key.publicJwk, kid: key.kid, alg: 'ES256' }] },
    trustedKids: [key.kid],
    offline: true,
  }));
  assert.equal((offline.warnings || []).includes('transfer_ix_signed_not_chain_checked'), true);
});

test('lineage locator dedup, conflicting amounts, and mixed bare receipts', async () => {
  const key = syntheticIssuerKey('r1-lineage');
  const history = historyFor(key);
  const same = await lineageCount([
    holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e1', rowHash: 'e1'.repeat(32), loc: locator() }),
    holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e2', rowHash: 'e2'.repeat(32), loc: locator() }),
  ], history, key);
  assert.equal(same.exit, 0, JSON.stringify(same.report));
  assert.equal(same.count, 1);

  const conflict = await lineageCount([
    holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e3', rowHash: 'e3'.repeat(32), loc: locator({ amount: '2000' }), gross: '2000' }),
    holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e4', rowHash: 'e4'.repeat(32), loc: locator({ amount: '3000' }), gross: '3000' }),
  ], history, key);
  assert.equal(conflict.exit, 1);
  assert.equal(conflict.report.reason, 'lineage_payment_conflict');

  const mixed = await lineageCount([
    holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e5', rowHash: 'e5'.repeat(32), loc: locator() }),
    holder({ key, taskId: 'xfuel-00000000-0000-4000-8000-0000000000e6', rowHash: 'e6'.repeat(32) }),
  ], history, key);
  assert.equal(mixed.exit, 1);
  assert.equal(mixed.report.reason, 'lineage_payment_conflict');
});

test('voucher normalizer rejects empty refs, bad CAIP-2, charged amounts, and source disagreement', () => {
  const emptyRef = normalizeVoucherClaim(evmClaim({ payment: { ref: '' } }));
  assert.equal(emptyRef.ok, false);
  assert.equal(emptyRef.reason, 'voucher_payment_ref_forbidden');
  const emptyNonce = normalizeVoucherClaim(evmClaim({ payment: { auth_nonce: '' } }));
  assert.equal(emptyNonce.ok, false);
  assert.equal(emptyNonce.reason, 'voucher_auth_nonce_forbidden');
  assert.equal(normalizeVoucherClaim(evmClaim({ network: 'eip155:0' })).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim(evmClaim({ network: 'eip155:08453' })).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim(evmClaim({ network: 'solana:short' })).reason, 'voucher_network_invalid');
  assert.equal(normalizeVoucherClaim(evmClaim({ charged_cumulative_amount: '05000' })).reason, 'voucher_charged_malformed');
  assert.equal(normalizeVoucherClaim(evmClaim({ charged_cumulative_amount: '6000' })).reason, 'voucher_charged_exceeds_signed_max');
  const disagree = normalizeVoucherClaim({
    network: 'eip155:8453',
    channelState: { channelId: EVM_CHANNEL, signedMaxClaimable: '5000' },
    voucher: { maxClaimableAmount: '6000' },
  });
  assert.equal(disagree.ok, false);
  assert.equal(disagree.reason, 'voucher_source_disagreement');
  const charged = normalizeVoucherClaim(evmClaim({ charged_cumulative_amount: '3000' }));
  assert.equal(charged.ok, true, charged.reason);
  assert.equal(charged.charged_cumulative_amount, '3000');
});

test('offline voucher uses charged pending and canonical payout_tx idempotency', () => {
  const charged = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '3000' }),
  ]));
  assert.equal(charged.exit_code, 0, charged.reason);
  assert.equal(charged.voucher_pending_total, '3000');

  const lower = `0x${'ab'.repeat(32)}`;
  const upper = `0x${'AB'.repeat(32)}`;
  const same = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    sweep({ payout_tx: lower }),
    sweep({ payout_tx: upper }),
  ]));
  assert.equal(same.exit_code, 0, same.reason);
  assert.equal(same.channels[0].settled_delta, '2000');

  const conflict = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000' }),
    sweep({ payout_tx: lower, settled_delta: '2000', claimed_watermark_after: '2000' }),
    sweep({ payout_tx: upper, settled_delta: '3000', claimed_watermark_before: '0', claimed_watermark_after: '3000' }),
  ]));
  assert.equal(conflict.exit_code, 1);
  assert.equal(conflict.reason, 'voucher_duplicate_conflict');
});

test('online voucher sweep guards removed logs, SVM signature, and meta', async () => {
  const doc = evidence([evmClaim({ signed_max_claimable: '2000' }), sweep()]);
  const removed = await evaluateVoucherEvidence({
    document: doc,
    offline: false,
    fetchEvmReceipt: async () => ({
      status: '0x1',
      blockNumber: '0x10',
      transactionIndex: '0x1',
      logs: [{ removed: true, address: EVM_ASSET, topics: [], data: '0x' }],
    }),
    fetchEvmTransaction: async () => ({
      to: '0x1111111111111111111111111111111111111111',
      input: `0x9db32a8f${EVM_RECIPIENT.slice(2).padStart(64, '0')}${EVM_ASSET.slice(2).padStart(64, '0')}`,
    }),
    fetchFinalizedBlock: async () => ({ number: '0x10' }),
    fetchEvmLogs: async () => [],
  });
  assert.equal(removed.exit_code, 2);
  assert.equal(removed.reason, 'voucher_sweep_log_removed');

  const sig = SIG;
  const svmDoc = evidence([
    {
      kind: 'voucher_claim',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      extra: { commitmentId: `${SVM_CHANNEL}:2000` },
      payer: SVM_PAYER,
      recipient: SVM_RECIPIENT,
      asset: SVM_ASSET,
      transaction: '',
    },
    {
      kind: 'channel_sweep',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      channel_id: SVM_CHANNEL,
      settled_delta: '2000',
      claimed_watermark_before: '0',
      claimed_watermark_after: '2000',
      payout_tx: sig,
      recipient: SVM_RECIPIENT,
      asset: SVM_ASSET,
    },
  ]);
  const baseTx = {
    meta: {
      err: null,
      preTokenBalances: [{ accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '2000' } }],
      innerInstructions: payoutInner(PAYEE_TOKEN, DEST2, 2000),
    },
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [DEST2, SVM_ASSET, PAYEE_TOKEN],
        instructions: [{
          programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
          accounts: [
            SVM_CHANNEL, SVM_PAYER, SVM_PAYER, PAYEE_TOKEN, SVM_PAYER, PAYEE_TOKEN, PAYEE_TOKEN, SVM_ASSET,
            SVM_ASSET, SVM_ASSET, SVM_ASSET, DEST2,
          ],
          data: distributeData(SVM_RECIPIENT),
        }],
      },
    },
  };
  const paid = await evaluateVoucherEvidence({
    document: svmDoc,
    offline: false,
    fetchSolanaTransaction: async () => baseTx,
  });
  assert.equal(paid.exit_code, 0, paid.reason);

  const badSig = await evaluateVoucherEvidence({
    document: svmDoc,
    offline: false,
    fetchSolanaTransaction: async () => ({ ...baseTx, transaction: { ...baseTx.transaction, signatures: [OTHER_SIG] } }),
  });
  assert.equal(badSig.exit_code, 1);
  assert.equal(badSig.reason, 'voucher_sweep_signature_mismatch');

  const noMeta = await evaluateVoucherEvidence({
    document: svmDoc,
    offline: false,
    fetchSolanaTransaction: async () => ({ ...baseTx, meta: null }),
  });
  assert.equal(noMeta.exit_code, 2);
  assert.equal(noMeta.reason, 'voucher_sweep_not_finalized');

  const logsOnly = await evaluateVoucherEvidence({
    document: svmDoc,
    offline: false,
    fetchSolanaTransaction: async () => ({
      ...baseTx,
      meta: { ...baseTx.meta, logMessages: ['Program log: Instruction: Distribute'] },
      transaction: {
        signatures: [sig],
        message: {
          accountKeys: baseTx.transaction.message.accountKeys,
          instructions: [{ programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX', accounts: [SVM_CHANNEL], data: '3' }],
        },
      },
    }),
  });
  assert.equal(logsOnly.exit_code, 1);
  assert.equal(logsOnly.reason, 'voucher_sweep_claim_only');
});

test('CLI voucher paths cover missing arg, invalid JSON, oversized file, and exit codes', () => {
  const missing = runCli(['--voucher-evidence']);
  assert.equal(missing.status, 1);

  const bad = writeTemp('bad.json', '{');
  const invalid = runCli(['--offline', '--json', '--voucher-evidence', bad]);
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).reason, 'voucher_unreadable');

  const big = writeTemp('big.json', 'x'.repeat(2 * 1024 * 1024 + 1));
  const oversized = runCli(['--offline', '--json', '--voucher-evidence', big]);
  assert.equal(oversized.status, 1);
  assert.equal(JSON.parse(oversized.stdout).reason, 'voucher_input_limit_exceeded');

  const good = writeTemp('good.json', evidence([evmClaim()]));
  const offline = runCli(['--offline', '--json', '--voucher-evidence', good]);
  assert.equal(offline.status, 0, offline.stderr + offline.stdout);

  const onlineMissing = writeTemp('nopay.json', evidence([
    evmClaim({ signed_max_claimable: '2000' }),
    sweep({ payout_tx: undefined }),
  ]));
  const unchecked = runCli(['--json', '--voucher-evidence', onlineMissing]);
  assert.equal(unchecked.status, 2);
  assert.equal(JSON.parse(unchecked.stdout).reason, 'voucher_sweep_tx_missing');

  const lineage = writeTemp('lineage.json', { schema: 'nope' });
  const combined = runCli(['--offline', '--json', '--voucher-evidence', good, '--lineage', lineage]);
  assert.equal(combined.status, 1);
  assert.equal(JSON.parse(combined.stdout).voucher_evidence.label, 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED');
});

test('newly created destination ATA is owned from the post balance', async () => {
  const created = txWith([transferIx(MINT, DEST, 2000)], {
    pre: [{ accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '10000' } }],
    post: [
      { accountIndex: 1, mint: MINT, owner: PAYER, uiTokenAmount: { amount: '8000' } },
      { accountIndex: 2, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2000' } },
    ],
  });
  const got = await verifySolanaTransferIxOnline({
    paymentRef: `solana:${SIG}`,
    locator: locator({ dest: OWNER }),
    settledAmount: '2000',
    payerWallet: PAYER,
    payeeWallet: OWNER,
    fetchTransaction: async () => created,
  });
  assert.equal(got.exit, 0, got.reason);
  assert.equal(got.credited, '2000');
});

test('charged amount stays off the signed settlement ceiling', () => {
  const later = evaluateVoucherEvidenceOffline(evidence([
    evmClaim({ signed_max_claimable: '5000', charged_cumulative_amount: '3000' }),
    evmClaim({ signed_max_claimable: '6000' }),
    sweep({ settled_delta: '4000', claimed_watermark_after: '4000' }),
  ]));
  assert.equal(later.exit_code, 0, later.reason);
  assert.equal(later.channels[0].latest_cumulative, '6000');
  assert.equal(later.channels[0].settled_delta, '4000');
  assert.equal(later.voucher_pending_total, '0');
});

test('SVM distribute credits the recipient account and does not reuse one credit', async () => {
  const sig = SIG;
  const otherChannel = DEST2;
  const recipientToken = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
  const accounts = (channel) => [
    channel, SVM_PAYER, SVM_PAYER, PAYEE_TOKEN, SVM_PAYER, PAYEE_TOKEN, PAYEE_TOKEN, SVM_ASSET,
    SVM_ASSET, SVM_ASSET, SVM_ASSET, recipientToken,
  ];
  const claim = (channel, amount) => ({
    kind: 'voucher_claim',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    extra: { commitmentId: `${channel}:${amount}` },
    payer: SVM_PAYER,
    recipient: SVM_RECIPIENT,
    asset: SVM_ASSET,
    transaction: '',
  });
  const sweepRow = (channel, amount) => ({
    kind: 'channel_sweep',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    channel_id: channel,
    settled_delta: amount,
    claimed_watermark_before: '0',
    claimed_watermark_after: amount,
    payout_tx: sig,
    recipient: SVM_RECIPIENT,
    asset: SVM_ASSET,
  });
  const tx = (instructions, owner = SVM_RECIPIENT, credited = '2000') => ({
    meta: {
      err: null,
      preTokenBalances: [
        { accountIndex: 0, mint: SVM_ASSET, owner, uiTokenAmount: { amount: '0' } },
        { accountIndex: 2, mint: SVM_ASSET, owner: SVM_PAYER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: [
        { accountIndex: 0, mint: SVM_ASSET, owner, uiTokenAmount: { amount: credited } },
        { accountIndex: 2, mint: SVM_ASSET, owner: SVM_PAYER, uiTokenAmount: { amount: '0' } },
      ],
      innerInstructions: payoutInner(PAYEE_TOKEN, recipientToken, credited),
    },
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [recipientToken, SVM_ASSET, PAYEE_TOKEN],
        instructions,
      },
    },
  });
  const distribute = (channel) => ({
    programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
    accounts: accounts(channel),
    data: distributeData(SVM_RECIPIENT),
  });

  const paid = await evaluateVoucherEvidence({
    document: evidence([claim(SVM_CHANNEL, '2000'), sweepRow(SVM_CHANNEL, '2000')]),
    offline: false,
    fetchSolanaTransaction: async () => tx([distribute(SVM_CHANNEL)]),
  });
  assert.equal(paid.exit_code, 0, paid.reason);

  const wrongOwner = await evaluateVoucherEvidence({
    document: evidence([claim(SVM_CHANNEL, '2000'), sweepRow(SVM_CHANNEL, '2000')]),
    offline: false,
    fetchSolanaTransaction: async () => tx([distribute(SVM_CHANNEL)], SVM_PAYER),
  });
  assert.equal(wrongOwner.exit_code, 1);
  assert.equal(wrongOwner.reason, 'voucher_sweep_mismatch');

  const shared = await evaluateVoucherEvidence({
    document: evidence([
      claim(SVM_CHANNEL, '2000'),
      claim(otherChannel, '2000'),
      sweepRow(SVM_CHANNEL, '2000'),
      sweepRow(otherChannel, '2000'),
    ]),
    offline: false,
    fetchSolanaTransaction: async () => tx([distribute(SVM_CHANNEL), distribute(otherChannel)]),
  });
  assert.equal(shared.exit_code, 1);
  assert.equal(shared.reason, 'voucher_sweep_mismatch');
});

test('SVM distribute credits split recipient transfers and ignores an unrelated increase', async () => {
  const recipientToken = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
  const secondToken = DEST;
  const otherRecipient = SVM_PAYER;
  const claim = {
    kind: 'voucher_claim',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    extra: { commitmentId: `${SVM_CHANNEL}:2000` },
    payer: SVM_PAYER,
    recipient: SVM_RECIPIENT,
    asset: SVM_ASSET,
    transaction: '',
  };
  const sweepRow = {
    kind: 'channel_sweep',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    channel_id: SVM_CHANNEL,
    settled_delta: '2000',
    claimed_watermark_before: '0',
    claimed_watermark_after: '2000',
    payout_tx: SIG,
    recipient: SVM_RECIPIENT,
    asset: SVM_ASSET,
  };
  const count = Buffer.alloc(4);
  count.writeUInt32LE(2);
  const share = (bps) => {
    const buf = Buffer.alloc(2);
    buf.writeUInt16LE(bps);
    return buf;
  };
  const splitData = encodeBase58(Buffer.concat([
    Buffer.from([7]),
    count,
    decodeBase58(SVM_RECIPIENT),
    share(5000),
    decodeBase58(SVM_RECIPIENT),
    share(5000),
  ]));
  const splitAccounts = [
    SVM_CHANNEL, SVM_PAYER, SVM_PAYER, PAYEE_TOKEN, SVM_PAYER, PAYEE_TOKEN, PAYEE_TOKEN, SVM_ASSET,
    SVM_ASSET, SVM_ASSET, SVM_ASSET, recipientToken, secondToken,
  ];
  const split = await evaluateVoucherEvidence({
    document: evidence([claim, sweepRow]),
    offline: false,
    fetchSolanaTransaction: async () => ({
      meta: {
        err: null,
        preTokenBalances: [
          { accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '0' } },
          { accountIndex: 1, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '0' } },
        ],
        postTokenBalances: [
          { accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '1000' } },
          { accountIndex: 1, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '1000' } },
        ],
        innerInstructions: [{
          index: 0,
          instructions: [
            {
              programId: TOKEN,
              parsed: { type: 'transferChecked', info: { source: PAYEE_TOKEN, destination: recipientToken, mint: SVM_ASSET, tokenAmount: { amount: '1000' } } },
            },
            {
              programId: TOKEN,
              parsed: { type: 'transferChecked', info: { source: PAYEE_TOKEN, destination: secondToken, mint: SVM_ASSET, tokenAmount: { amount: '1000' } } },
            },
          ],
        }],
      },
      transaction: {
        signatures: [SIG],
        message: {
          accountKeys: [recipientToken, secondToken, PAYEE_TOKEN],
          instructions: [{
            programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
            accounts: splitAccounts,
            data: splitData,
          }],
        },
      },
    }),
  });
  assert.equal(split.exit_code, 0, split.reason);

  const unrelatedData = encodeBase58(Buffer.concat([
    Buffer.from([7]),
    count,
    decodeBase58(SVM_RECIPIENT),
    share(1),
    decodeBase58(otherRecipient),
    share(9999),
  ]));
  const unrelated = await evaluateVoucherEvidence({
    document: evidence([claim, sweepRow]),
    offline: false,
    fetchSolanaTransaction: async () => ({
      meta: {
        err: null,
        preTokenBalances: [
          { accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '0' } },
          { accountIndex: 1, mint: SVM_ASSET, owner: otherRecipient, uiTokenAmount: { amount: '0' } },
        ],
        postTokenBalances: [
          { accountIndex: 0, mint: SVM_ASSET, owner: SVM_RECIPIENT, uiTokenAmount: { amount: '2000' } },
          { accountIndex: 1, mint: SVM_ASSET, owner: otherRecipient, uiTokenAmount: { amount: '2000' } },
        ],
        innerInstructions: [{
          index: 0,
          instructions: [{
            programId: TOKEN,
            parsed: { type: 'transferChecked', info: { source: PAYEE_TOKEN, destination: secondToken, mint: SVM_ASSET, tokenAmount: { amount: '2000' } } },
          }],
        }],
      },
      transaction: {
        signatures: [SIG],
        message: {
          accountKeys: [recipientToken, secondToken, PAYEE_TOKEN],
          instructions: [
            {
              programId: 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX',
              accounts: [
                SVM_CHANNEL, SVM_PAYER, SVM_PAYER, PAYEE_TOKEN, SVM_PAYER, PAYEE_TOKEN, PAYEE_TOKEN, SVM_ASSET,
                SVM_ASSET, SVM_ASSET, SVM_ASSET, recipientToken, secondToken,
              ],
              data: unrelatedData,
            },
            {
              programId: TOKEN,
              parsed: { type: 'transferChecked', info: { source: PAYEE_TOKEN, destination: recipientToken, mint: SVM_ASSET, tokenAmount: { amount: '2000' } } },
            },
          ],
        },
      },
    }),
  });
  assert.equal(unrelated.exit_code, 1);
  assert.equal(unrelated.reason, 'voucher_sweep_mismatch');
});
