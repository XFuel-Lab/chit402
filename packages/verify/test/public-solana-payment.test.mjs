/**
 * Solana public-shell on-chain payment verification.
 * Local JSON-RPC, a throwaway issuer key, and a local log. No production host.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { tempDir } from './tmp-dirs.mjs';

await import('./dist-built.mjs');

const {
  verifyPublicSolanaPayment,
  verifyPublicPayment,
  verifyPublicBasePayment,
} = await import('../dist/public-payment.js');
const { checkReceiptInput, verifyPublicShell } = await import('../dist/check-input.js');
const { TEST_SNAPSHOT } = await import('../dist/internal/test-seam.js');
const { withOffline } = await import('../dist/offline.js');
const { PINNED_BASE_ANCHOR_WALLET } = await import('../dist/anchor-trust.js');
const { jwkThumbprint } = await import('../dist/jws.js');
const { jcsCanonicalize } = await import('../dist/jcs.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SPOOF_PROGRAM = '11111111111111111111111111111111';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OTHER_MINT = 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr';
const PAYEE = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const SENDER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const FEE_PAYER = 'CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww';
const DEST_ATA = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const SOURCE_ATA = 'AG7Fkh8zhsrEM8FZdeEz25d4ehCsyifSZRVg778MFBxF';
const OTHER_OWNER = 'BHTnbPu6UZ7zQZ7Qpkpz4LcUQbMN73YDsMtvaNXpEioD';
const SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const OTHER_SIG = '4VuG5uicEGqcjU6KLrycnLQ5Fx4XLfzNouCLU74gq319Gmzv4JXSCTQ3TcSsHaMCLmHRCZmZdWDCeG7gaSNvmaBM';
const AMOUNT = '2000';

const TASK = 'xfuel-0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_TASK = 'xfuel-ffffffff-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const ROW = 'row-hash-public-solana';
const ANCHOR_TX = `0x${'ab'.repeat(32)}`;
const PAY_TX = `0x${'ef'.repeat(32)}`;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BASE_PAYEE = '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334';
const BASE_PAYER = '0x1111111111111111111111111111111111111111';
const topic = (addr) => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
const amountHex = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const TAG = 'chit402.public_receipt.v1';
const TYP = 'chit402-public-receipt+jwt';

const fail = { state: 'fail', reason: 'transfer_mismatch', from: null };
const unchecked = { state: 'could_not_check', reason: 'payer_unchecked', from: null };
const unsupported = { state: 'could_not_check', reason: 'public_rail_unsupported', from: null };

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const sha = (buf) => createHash('sha256').update(buf).digest();
const leafOf = (body) => sha(Buffer.concat([Buffer.from([0]), Buffer.from(body)]));
const node = (l, r) => sha(Buffer.concat([Buffer.from([1]), l, r]));

function issuerKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j = publicKey.export({ format: 'jwk' });
  const kid = jwkThumbprint(j);
  return { privateKey, kid, publicJwk: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, kid, alg: 'ES256', use: 'sig' } };
}

function signRaw(key, header, payloadText) {
  const input = `${b64(header)}.${b64(payloadText)}`;
  const s = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${s.toString('base64url')}`;
}

function attest(key, claims) {
  return signRaw(key, { alg: 'ES256', typ: TYP, kid: key.kid }, `${TAG}\n${jcsCanonicalize(claims)}`);
}

function sealHead(head, key) {
  const claims = JSON.parse(JSON.stringify(head));
  const header = { alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid };
  return {
    ...claims,
    issuer_signature: { alg: 'ES256', typ: 'chit402-tree-head+jwt', jws: signRaw(key, header, JSON.stringify(claims)), kid: key.kid, issuer_jwk: key.publicJwk },
  };
}

function historyDoc(key) {
  const body = {
    kid: key.kid, jwk: key.publicJwk, alg: 'ES256', not_before: '2020-01-01T00:00:00.000Z', not_after: null,
    status: 'active', revoked_at: null, reason: null, custody: 'test custody', prev_hash: null,
  };
  const entry = { ...body, entry_hash: issuerHistoryEntryHash(body) };
  const claims = {
    schema: 'chit402.issuer_history.v1', payload_version: 1, entry_count: 1,
    head_hash: entry.entry_hash, version: 1, seq: 1,
  };
  const header = { alg: 'ES256', typ: 'chit402-issuer-history+jwt', kid: key.kid };
  return {
    schema: 'chit402.issuer_history.v1', payload_version: 1, version: 1, seq: 1, entries: [entry], head_hash: entry.entry_hash,
    issuer_signature: {
      alg: 'ES256', typ: 'chit402-issuer-history+jwt', payload_version: 1,
      jws: signRaw(key, header, JSON.stringify(claims)), kid: key.kid, issuer_jwk: key.publicJwk,
    },
  };
}

const key = issuerKey();
const leaf = leafOf(`${TASK}|${ROW}`);
const sibling = leafOf('genesis');
const root = node(sibling, leaf).toString('hex');
const proof = [{ hash: sibling.toString('hex'), position: 'left' }];
const headClaims = {
  schema: 'chit402.tree_head.v1',
  payload_version: 1,
  root,
  tree_size: 2,
  anchors: {
    base: { status: 'anchored', tx: ANCHOR_TX, calldata: `0x${root}`, chain_id: 8453, from: PINNED_BASE_ANCHOR_WALLET },
    solana: { status: 'pending' },
  },
};
const head = sealHead(headClaims, key);
const embeddedHeadClaims = {
  ...headClaims,
  epoch: 1,
  published_at: '2026-10-17T18:29:00.000Z',
};
const embeddedHeadJws = signRaw(
  key,
  { alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid },
  JSON.stringify(embeddedHeadClaims),
);

function tokenBalance(accountIndex, owner, amount, mint = MINT) {
  return { accountIndex, mint, owner, uiTokenAmount: { amount: String(amount) } };
}

function transferCheckedIx(over = {}) {
  return {
    program: 'spl-token',
    programId: TOKEN_PROGRAM,
    parsed: {
      type: 'transferChecked',
      info: {
        authority: SENDER,
        destination: DEST_ATA,
        mint: MINT,
        source: SOURCE_ATA,
        tokenAmount: { amount: AMOUNT, decimals: 6 },
        ...over,
      },
    },
  };
}

function transferIx(over = {}) {
  return {
    program: 'spl-token',
    programId: TOKEN_PROGRAM,
    parsed: {
      type: 'transfer',
      info: {
        authority: SENDER,
        destination: DEST_ATA,
        source: SOURCE_ATA,
        amount: AMOUNT,
        ...over,
      },
    },
  };
}

function setAuthorityIx(account = DEST_ATA) {
  return {
    program: 'spl-token',
    programId: TOKEN_PROGRAM,
    parsed: {
      type: 'setAuthority',
      info: {
        account,
        authority: OTHER_OWNER,
        authorityType: 'accountOwner',
        newAuthority: PAYEE,
      },
    },
  };
}

function honestTx(over = {}) {
  const base = {
    meta: {
      err: null,
      preTokenBalances: [
        tokenBalance(2, PAYEE, 948000),
        tokenBalance(3, SENDER, 100000),
      ],
      postTokenBalances: [
        tokenBalance(2, PAYEE, 950000),
        tokenBalance(3, SENDER, 98000),
      ],
      innerInstructions: [],
    },
    transaction: {
      signatures: [SIG],
      message: {
        accountKeys: [
          { pubkey: FEE_PAYER, signer: true },
          { pubkey: SENDER, signer: true },
          { pubkey: DEST_ATA, signer: false },
          { pubkey: SOURCE_ATA, signer: false },
        ],
        instructions: [transferCheckedIx()],
      },
    },
  };
  return {
    ...base,
    ...over,
    meta: { ...base.meta, ...(over.meta || {}) },
    transaction: {
      ...base.transaction,
      ...(over.transaction || {}),
      message: { ...base.transaction.message, ...((over.transaction && over.transaction.message) || {}) },
    },
  };
}

const world = {
  tx: honestTx(),
  rpcMode: 'ok',
  posts: 0,
  gets: [],
  shell: null,
  lastRpc: null,
  rpcCalls: [],
  rpcResult: null,
};

function resetWorld() {
  world.tx = honestTx();
  world.rpcMode = 'ok';
  world.posts = 0;
  world.gets = [];
  world.lastRpc = null;
  world.rpcCalls = [];
  world.rpcResult = null;
}

let server;
let origin;
let rpcUrl;

before(async () => {
  server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      world.posts += 1;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        world.lastRpc = msg;
        world.rpcCalls.push(msg);
        if (world.rpcMode === 'http500') return send(500, { error: 'down' });
        if (world.rpcMode === 'rpcError') {
          return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom' } });
        }
        let result = null;
        const hash = msg.params?.[0];
        if (msg.method === 'eth_chainId') result = '0x2105';
        else if (msg.method === 'eth_blockNumber') result = '0x80';
        else if (msg.method === 'eth_getTransactionByHash' && hash === ANCHOR_TX) {
          result = { hash: ANCHOR_TX, input: `0x${root}`, from: PINNED_BASE_ANCHOR_WALLET.toLowerCase(), blockNumber: '0x64', chainId: '0x2105' };
        } else if (msg.method === 'eth_getTransactionReceipt' && hash === ANCHOR_TX) {
          result = { transactionHash: ANCHOR_TX, status: '0x1', blockNumber: '0x64', from: PINNED_BASE_ANCHOR_WALLET.toLowerCase() };
        } else if (msg.method === 'eth_getTransactionReceipt' && hash === PAY_TX) {
          result = {
            transactionHash: PAY_TX, status: '0x1', blockNumber: '0x64',
            logs: [{ address: USDC, topics: [TRANSFER, topic(BASE_PAYER), topic(BASE_PAYEE)], data: amountHex(2000) }],
          };
        } else if (msg.method === 'getTransaction') {
          if (world.rpcMode === 'null') result = null;
          else if (world.rpcMode === 'noMeta') result = { transaction: world.tx.transaction };
          else if (world.rpcMode === 'noTx') result = { meta: world.tx.meta };
          else if (world.rpcMode === 'custom') result = world.rpcResult;
          else result = world.tx;
        }
        send(200, { jsonrpc: '2.0', id: msg.id, result });
      });
      return;
    }
    world.gets.push(req.url);
    if (req.url.startsWith(`/receipt/${TASK}`)) return send(200, world.shell);
    if (req.url.startsWith(`/v1/receipts/${TASK}/inclusion`)) {
      return send(200, {
        task_id: TASK, epoch: 1, leaf_index: 1, tree_size: 2, root,
        leaf: leaf.toString('hex'), proof,
      });
    }
    if (req.url.startsWith('/v1/receipts/tree/head')) return send(200, head);
    if (req.url.startsWith('/.well-known/issuer-history.json')) return send(200, historyDoc(key));
    return send(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  rpcUrl = `${origin}/rpc`;
  process.env.BASE_RPC_URL = rpcUrl;
  process.env.SOLANA_RPC_URL = rpcUrl;
  process.env.CHIT402_RPC_BACKOFF_MS = '0';
});
after(() => server?.close());

function payment(over = {}) {
  return {
    ref: `solana:${SIG}`,
    asset: MINT,
    payee: PAYEE,
    settledAmount: AMOUNT,
    rpcUrl,
    ...over,
  };
}

function solClaims(over = {}) {
  return {
    attested_at: '2026-10-17T18:30:00.000Z',
    iss: 'chit402',
    issued_at: '2026-10-17T18:29:00.000Z',
    log: { epoch: 1, leaf_hash: leaf.toString('hex'), leaf_index: 1 },
    payment: {
      asset: MINT, gross_amount: AMOUNT, payee: PAYEE, rail: 'usdc',
      ref: `solana:${SIG}`, settled_amount: AMOUNT,
    },
    task_id: TASK,
    ...over,
  };
}

function solShell(jws, over = {}) {
  return {
    schema: 'chit402.receipt_shell.v1',
    unsigned: true,
    receipt_id: TASK,
    task_id: TASK,
    payload_version: 11,
    asset: MINT,
    chain: 'solana',
    pay_to: PAYEE,
    amount_gross: AMOUNT,
    amount_settled: AMOUNT,
    payment_tx: SIG,
    issued_at: '2026-10-17T18:29:00.000Z',
    inclusion: {
      leaf_hash: leaf.toString('hex'),
      proof,
      signed_head: { root, tree_size: 2, epoch: 1, signature: embeddedHeadJws },
    },
    public_attestation: { jws },
    ...over,
  };
}

function shellOpts(over = {}) {
  return {
    history: historyDoc(key),
    historySource: 'file',
    requestedId: TASK,
    origin,
    publicInput: false,
    rpcUrl,
    solanaRpcUrl: rpcUrl,
    trustedKids: [key.kid],
    ...over,
  };
}

async function withFetchCount(run) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push(String(input));
    return prev(input, init);
  };
  try {
    const value = await run();
    return { value, calls };
  } finally {
    globalThis.fetch = prev;
  }
}

test('exports: Base helper stays, Solana helper and dispatcher are public', async () => {
  const lib = await import('../dist/index.js');
  assert.equal(typeof lib.verifyPublicBasePayment, 'function');
  assert.equal(typeof lib.verifyPublicSolanaPayment, 'function');
  assert.equal(typeof lib.verifyPublicPayment, 'function');
  assert.equal(typeof verifyPublicBasePayment, 'function');
});

test('happy path: transferChecked, transfer, inner CPI, sponsored fee payer', async () => {
  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });
  assert.equal((await verifyPublicSolanaPayment(payment())).from === FEE_PAYER, false);

  resetWorld();
  world.tx = honestTx({ transaction: { message: { instructions: [transferIx()] } } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: { innerInstructions: [{ index: 0, instructions: [transferCheckedIx()] }] },
    transaction: { message: { instructions: [] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: { innerInstructions: [{ index: 0, instructions: [transferIx()] }] },
    transaction: { message: { instructions: [] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  assert.deepEqual(await verifyPublicPayment(payment()), { state: 'pass', reason: null, from: SENDER });
});

test('v0 loadedAddresses indexing still finds the destination owner', async () => {
  resetWorld();
  world.tx = honestTx({
    meta: {
      loadedAddresses: { writable: [DEST_ATA, SOURCE_ATA], readonly: [] },
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: [
          { pubkey: FEE_PAYER, signer: true },
          { pubkey: SENDER, signer: true },
        ],
        instructions: [transferCheckedIx()],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });
});

test('negative tampered rows fail transfer_mismatch', async () => {
  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '1999' })), fail);

  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ payee: OTHER_OWNER })), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, OTHER_OWNER, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx(), setAuthorityIx(DEST_ATA)] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      innerInstructions: [{ index: 0, instructions: [setAuthorityIx(DEST_ATA)] }],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000, OTHER_MINT), tokenBalance(3, SENDER, 100000, OTHER_MINT)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000, OTHER_MINT), tokenBalance(3, SENDER, 98000, OTHER_MINT)],
    },
    transaction: { message: { instructions: [transferCheckedIx({ mint: OTHER_MINT })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({ meta: { err: { InstructionError: [0, 'Custom'] } } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({ transaction: { signatures: [OTHER_SIG] } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx(), transferCheckedIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 949000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ asset: 'not-a-mint' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ payee: '0xabc' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '0' })), fail);
});

test('RPC gaps and unsupported rails are could_not_check, never pass', async () => {
  resetWorld();
  world.rpcMode = 'http500';
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'rpcError';
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'null';
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'noMeta';
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'noTx';
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ rpcUrl: 'http://127.0.0.1:1/rpc' })), unchecked);

  resetWorld();
  assert.deepEqual(await verifyPublicPayment(payment({ ref: 'eth:0xabc' })), unsupported);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ ref: 'solana:short' })), unsupported);
  assert.deepEqual(await verifyPublicPayment(payment({ ref: `base:0x${'cd'.repeat(32)}` })), unchecked);
});

test('offline Solana payment never passes', async () => {
  resetWorld();
  const { value, calls } = await withFetchCount(() => withOffline(true, () => verifyPublicSolanaPayment(payment())));
  assert.equal(calls.length, 0, calls.join(' '));
  assert.deepEqual(value, unchecked);
});

test('checkReceiptInput: online pass, tampered payment, RPC down, offline embedded proof', async () => {
  resetWorld();
  const jws = attest(key, solClaims());
  const dir = tempDir('chit-pub-sol-');
  const write = (name, body) => {
    const file = path.join(dir, name);
    writeFileSync(file, JSON.stringify(body));
    return file;
  };
  const history = historyDoc(key);
  const opts = {
    trustedKids: [key.kid],
    rpcUrl,
    solanaRpcUrl: rpcUrl,
    [TEST_SNAPSHOT]: { issuerHistory: { document: history, bytes: JSON.stringify(history) } },
  };

  const honestShell = solShell(jws);
  world.shell = honestShell;
  const honestFile = write('honest.json', honestShell);
  const receiptUrl = `${origin}/receipt/${TASK}?format=json`;
  const online = await checkReceiptInput(receiptUrl, opts);
  assert.equal(online.verdict.exit_code, 0, JSON.stringify(online.verdict));
  assert.equal(online.verdict.result, 'verified_public');
  assert.equal(online.verdict.checks.payment_binding, 'pass');
  assert.equal(online.verdict.checks.signature, 'pass');
  assert.equal(online.verdict.checks.key_window, 'pass');
  assert.equal(online.verdict.checks.shape, 'pass');
  assert.equal(online.verdict.checks.log_inclusion, 'pass');
  assert.equal(online.verdict.public.chain_from, `${SENDER.slice(0, 6)}…${SENDER.slice(-4)}`);
  assert.equal(JSON.stringify(online.verdict).includes(FEE_PAYER), false);

  resetWorld();
  world.tx = honestTx({
    meta: {
      postTokenBalances: [tokenBalance(2, PAYEE, 949000), tokenBalance(3, SENDER, 98000)],
    },
    transaction: { message: { instructions: [transferCheckedIx({ tokenAmount: { amount: '1999', decimals: 6 } })] } },
  });
  const tampered = await checkReceiptInput(receiptUrl, opts);
  assert.equal(tampered.verdict.exit_code, 1, JSON.stringify(tampered.verdict));
  assert.equal(tampered.verdict.result, 'invalid');
  assert.equal(tampered.verdict.reason, 'transfer_mismatch');
  assert.equal(tampered.verdict.checks.payment_binding, 'fail');

  resetWorld();
  world.rpcMode = 'http500';
  const down = await checkReceiptInput(receiptUrl, opts);
  assert.equal(down.verdict.exit_code, 2, JSON.stringify(down.verdict));
  assert.equal(down.verdict.result, 'could_not_check');
  assert.equal(down.verdict.checks.payment_binding, 'could_not_check');
  assert.notEqual(down.verdict.checks.payment_binding, 'pass');

  resetWorld();
  const { value, calls } = await withFetchCount(() => checkReceiptInput(honestFile, { ...opts, offline: true }));
  assert.equal(calls.length, 0, calls.join(' '));
  assert.equal(value.verdict.exit_code, 0, JSON.stringify(value.verdict));
  assert.equal(value.verdict.result, 'verified_public');
  assert.equal(value.verdict.offline, true);
  assert.equal(value.verdict.checks.payment_binding, 'could_not_check');
  assert.equal(value.verdict.checks.signature, 'pass');
  assert.equal(value.verdict.checks.key_window, 'pass');
  assert.equal(value.verdict.checks.shape, 'pass');
  assert.equal(value.verdict.checks.log_inclusion, 'pass');
  assert.equal(value.verdict.checks.anchor, 'could_not_check');
  assert.match(value.verdict.message, /not checked/i);

  resetWorld();
  const shellPass = await verifyPublicShell(solShell(jws), shellOpts());
  assert.equal(shellPass.exit_code, 0, JSON.stringify(shellPass));
  assert.equal(shellPass.checks.payment_binding, 'pass');
});

test('Round 2: fail-closed amounts, signatures, unparsed SetAuthority', async () => {
  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [
        { accountIndex: 2, mint: MINT, owner: PAYEE, uiTokenAmount: { amount: 'not-a-number' } },
        tokenBalance(3, SENDER, 100000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [
        { accountIndex: 2, mint: MINT, owner: PAYEE },
        tokenBalance(3, SENDER, 100000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      postTokenBalances: [
        { accountIndex: 2, mint: MINT, owner: PAYEE, uiTokenAmount: { amount: '12.5' } },
        tokenBalance(3, SENDER, 98000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 2000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({ transaction: { signatures: undefined } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.tx = honestTx({ transaction: { signatures: [] } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.tx = honestTx({ transaction: { signatures: [123] } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.tx = honestTx({ transaction: { signatures: [''] } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.tx = honestTx({ transaction: { signatures: [OTHER_SIG] } });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 2000), tokenBalance(3, SENDER, 98000)],
    },
    transaction: {
      message: {
        instructions: [
          transferCheckedIx(),
          { programId: TOKEN_2022, accounts: [DEST_ATA, OTHER_OWNER, PAYEE], data: 'Bg==' },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 2000), tokenBalance(3, SENDER, 98000)],
    },
    transaction: {
      message: {
        instructions: [
          transferCheckedIx(),
          { programId: TOKEN_PROGRAM, accounts: [2], data: 'Bg==' },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);
});

test('Round 2: mutation-hardening branches', async () => {
  resetWorld();
  const happy = await verifyPublicSolanaPayment(payment());
  assert.deepEqual(happy, { state: 'pass', reason: null, from: SENDER });
  assert.equal(world.lastRpc.method, 'getTransaction');
  assert.equal(world.lastRpc.params[0], SIG);
  assert.equal(world.lastRpc.params[1].commitment, 'finalized');
  assert.equal(world.lastRpc.params[1].encoding, 'jsonParsed');
  assert.equal(world.lastRpc.params[1].maxSupportedTransactionVersion, 0);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        instructions: [{
          program: 'spl-token-2022',
          programId: TOKEN_2022,
          parsed: transferCheckedIx().parsed,
        }],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        instructions: [{
          program: 'spl-token',
          programId: SPOOF_PROGRAM,
          parsed: transferCheckedIx().parsed,
        }],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        instructions: [{
          program: 'spl-token',
          programId: SPOOF_PROGRAM,
          parsed: { type: 'transferChecked', info: transferCheckedIx().parsed.info },
        }],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, OTHER_OWNER, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, OTHER_OWNER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ asset: 'not-a-mint' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ payee: '0xabc' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '0' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '-5' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: 'abc' })), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000, OTHER_MINT)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000, OTHER_MINT)],
    },
    transaction: { message: { instructions: [transferIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000, OTHER_MINT), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000, OTHER_MINT), tokenBalance(3, SENDER, 98000)],
    },
    transaction: { message: { instructions: [transferIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: { innerInstructions: [{ index: 0, instructions: [setAuthorityIx(DEST_ATA)] }] },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: { innerInstructions: [{ index: 0, instructions: [setAuthorityIx(SOURCE_ATA)] }] },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      loadedAddresses: { writable: [null, DEST_ATA], readonly: [123, SOURCE_ATA] },
      preTokenBalances: [tokenBalance(3, PAYEE, 948000), tokenBalance(5, SENDER, 100000)],
      postTokenBalances: [tokenBalance(3, PAYEE, 950000), tokenBalance(5, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: [
          { pubkey: FEE_PAYER, signer: true },
          { pubkey: SENDER, signer: true },
        ],
        instructions: [transferCheckedIx()],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });
});

test('Round 2: Solana shell field mismatch and RPC routing', async () => {
  resetWorld();
  const jws = attest(key, solClaims());
  const honest = await verifyPublicShell(solShell(jws), shellOpts());
  assert.equal(honest.exit_code, 0, JSON.stringify(honest));
  assert.equal(honest.checks.payment_binding, 'pass');

  const caip = await verifyPublicShell(solShell(jws, { chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }), shellOpts());
  assert.equal(caip.exit_code, 0, JSON.stringify(caip));

  for (const over of [
    { payment_tx: OTHER_SIG },
    { pay_to: OTHER_OWNER },
    { asset: OTHER_MINT },
    { amount_settled: '1999' },
    { chain: 'solana:devnet' },
    { task_id: OTHER_TASK },
  ]) {
    const verdict = await verifyPublicShell(solShell(jws, over), shellOpts());
    assert.equal(verdict.exit_code, 1, JSON.stringify(verdict));
    assert.equal(verdict.result, 'invalid');
    assert.equal(verdict.reason, 'claim_mismatch');
  }

  resetWorld();
  const dead = 'http://127.0.0.1:1/rpc';
  const override = await verifyPublicShell(solShell(jws), shellOpts({ rpcUrl: dead, solanaRpcUrl: rpcUrl }));
  assert.equal(override.exit_code, 0, JSON.stringify(override));
  assert.equal(override.checks.payment_binding, 'pass');

  resetWorld();
  const fallback = await verifyPublicShell(solShell(jws), shellOpts({ rpcUrl, solanaRpcUrl: undefined }));
  assert.equal(fallback.exit_code, 0, JSON.stringify(fallback));
  assert.equal(fallback.checks.payment_binding, 'pass');

  resetWorld();
  const baseJws = attest(key, {
    attested_at: '2026-10-17T18:30:00.000Z',
    iss: 'chit402',
    issued_at: '2026-10-17T18:29:00.000Z',
    log: { epoch: 1, leaf_hash: leaf.toString('hex'), leaf_index: 1 },
    payment: {
      asset: USDC, gross_amount: AMOUNT, payee: BASE_PAYEE, rail: 'usdc',
      ref: `base:${PAY_TX}`, settled_amount: AMOUNT,
    },
    task_id: TASK,
  });
  const baseShell = {
    schema: 'chit402.receipt_shell.v1',
    unsigned: true,
    receipt_id: TASK,
    task_id: TASK,
    payload_version: 11,
    asset: USDC,
    chain: 'base',
    pay_to: BASE_PAYEE,
    amount_gross: AMOUNT,
    amount_settled: AMOUNT,
    payment_tx: PAY_TX,
    issued_at: '2026-10-17T18:29:00.000Z',
    inclusion: {
      leaf_hash: leaf.toString('hex'),
      proof,
      signed_head: { root, tree_size: 2, epoch: 1, signature: embeddedHeadJws },
    },
    public_attestation: { jws: baseJws },
  };
  const base = await verifyPublicShell(baseShell, shellOpts({ rpcUrl, solanaRpcUrl: dead }));
  assert.equal(base.exit_code, 0, JSON.stringify(base));
  assert.equal(base.checks.payment_binding, 'pass');
  assert.equal(world.rpcCalls.some((call) => call.method === 'eth_getTransactionReceipt' && call.params?.[0] === PAY_TX), true);
  assert.equal(world.rpcCalls.some((call) => call.method === 'getTransaction'), false);
});

function ixWithoutProgramId(program, parsed) {
  return { program, parsed };
}

test('Round 3: token-program fallback, unparsed indices, and input validation', async () => {
  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [ixWithoutProgramId('spl-token', transferCheckedIx().parsed)] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [ixWithoutProgramId('spl-token-2022', transferCheckedIx().parsed)] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [ixWithoutProgramId('memo', transferCheckedIx().parsed)] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        instructions: [{
          program: 'spl-token',
          programId: SPOOF_PROGRAM,
          parsed: transferCheckedIx().parsed,
        }],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 2000), tokenBalance(3, SENDER, 98000)],
    },
    transaction: {
      message: {
        instructions: [
          transferCheckedIx(),
          { programId: TOKEN_PROGRAM, accounts: [2, 3], data: 'Bg==' },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        instructions: [
          transferCheckedIx(),
          { programId: TOKEN_2022, accounts: [-1, 1.5, 99], data: 'Bg==' },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ asset: 'not-a-mint', payee: PAYEE })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ asset: MINT, payee: '0xabc' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '0' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '-1' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: 'abc' })), fail);
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ settledAmount: '02000' })), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000, 'not-a-mint'), tokenBalance(3, SENDER, 100000, 'not-a-mint')],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000, 'not-a-mint'), tokenBalance(3, SENDER, 98000, 'not-a-mint')],
    },
    transaction: { message: { instructions: [transferCheckedIx({ mint: 'not-a-mint' })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ asset: 'not-a-mint', payee: PAYEE })), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, '0xabc', 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, '0xabc', 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment({ asset: MINT, payee: '0xabc' })), fail);
});

test('Round 3: malformed RPC payloads and transfer matching edges', async () => {
  resetWorld();
  world.rpcMode = 'custom';
  world.rpcResult = 'bad';
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'custom';
  world.rpcResult = { meta: 'bad', transaction: {} };
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'custom';
  world.rpcResult = { meta: {}, transaction: 'bad' };
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'custom';
  world.rpcResult = { meta: null, transaction: honestTx().transaction };
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.rpcMode = 'custom';
  world.rpcResult = { meta: honestTx().meta, transaction: null };
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), unchecked);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000, OTHER_MINT), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000, OTHER_MINT), tokenBalance(3, SENDER, 98000)],
    },
    transaction: { message: { instructions: [transferIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000, OTHER_MINT)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000, OTHER_MINT)],
    },
    transaction: { message: { instructions: [transferIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 2000)],
    },
    transaction: { message: { instructions: [transferIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx({ destination: '' })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx({ destination: undefined })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx({ source: '' })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferIx({ amount: undefined })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferIx({ amount: 'nope' })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx({ tokenAmount: { amount: 'nope', decimals: 6 } })] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });
});

test('Round 3: token rows, account keys, spoofing, and sender resolution', async () => {
  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [
        null,
        'skip',
        tokenBalance(2, PAYEE, 948000),
        tokenBalance(3, SENDER, 100000),
      ],
      postTokenBalances: [
        12,
        tokenBalance(2, PAYEE, 950000),
        tokenBalance(3, SENDER, 98000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      postTokenBalances: [
        { accountIndex: 2, mint: MINT, uiTokenAmount: { amount: '950000' } },
        tokenBalance(3, SENDER, 98000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      postTokenBalances: [
        { accountIndex: 2, mint: MINT, owner: 12, uiTokenAmount: { amount: '950000' } },
        tokenBalance(3, SENDER, 98000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      postTokenBalances: [
        { accountIndex: 2.5, mint: MINT, owner: PAYEE, uiTokenAmount: { amount: '950000' } },
        tokenBalance(3, SENDER, 98000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      postTokenBalances: [
        { accountIndex: -1, mint: MINT, owner: PAYEE, uiTokenAmount: { amount: '950000' } },
        tokenBalance(3, SENDER, 98000),
      ],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        accountKeys: [
          FEE_PAYER,
          { pubkey: SENDER, signer: true },
          null,
          7,
          { pubkey: DEST_ATA },
          { notAKey: true },
          SOURCE_ATA,
        ],
      },
    },
    meta: {
      preTokenBalances: [tokenBalance(4, PAYEE, 948000), tokenBalance(6, SENDER, 100000)],
      postTokenBalances: [tokenBalance(4, PAYEE, 950000), tokenBalance(6, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx(), setAuthorityIx('')] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [transferCheckedIx(), setAuthorityIx(12)] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      innerInstructions: [{
        index: 0,
        instructions: [{ programId: TOKEN_PROGRAM, accounts: [DEST_ATA], data: 'Bg==' }],
      }],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: { innerInstructions: [{ index: 0, instructions: [setAuthorityIx(DEST_ATA)] }] },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, OTHER_OWNER, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [
        tokenBalance(2, PAYEE, 948000),
        { accountIndex: 3, mint: MINT, uiTokenAmount: { amount: '100000' } },
      ],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, 'not-a-key', 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, 'not-a-key', 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        accountKeys: 'not-an-array',
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        accountKeys: [
          '',
          { pubkey: '' },
          { pubkey: DEST_ATA },
          SOURCE_ATA,
        ],
        instructions: [transferCheckedIx()],
      },
    },
    meta: {
      preTokenBalances: [tokenBalance(2, PAYEE, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(2, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: {
      message: {
        accountKeys: [SOURCE_ATA, DEST_ATA, FEE_PAYER, SENDER],
        instructions: [transferCheckedIx()],
      },
    },
    meta: {
      preTokenBalances: [tokenBalance(1, PAYEE, 948000), tokenBalance(0, SENDER, 100000)],
      postTokenBalances: [tokenBalance(1, PAYEE, 950000), tokenBalance(0, SENDER, 98000)],
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [
        tokenBalance(2, PAYEE, 948000),
        tokenBalance(3, SENDER, 100000),
        tokenBalance(4, OTHER_OWNER, 50),
      ],
      postTokenBalances: [
        tokenBalance(2, PAYEE, 950000),
        tokenBalance(3, SENDER, 98000),
        tokenBalance(4, OTHER_OWNER, 50),
      ],
    },
    transaction: {
      message: {
        accountKeys: [
          { pubkey: FEE_PAYER, signer: true },
          { pubkey: SENDER, signer: true },
          { pubkey: DEST_ATA, signer: false },
          { pubkey: SOURCE_ATA, signer: false },
          { pubkey: OTHER_OWNER, signer: false },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    transaction: { message: { instructions: [null, transferCheckedIx()] } },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(0, PAYEE, 948000), tokenBalance(3, SENDER, 100000)],
      postTokenBalances: [tokenBalance(0, PAYEE, 950000), tokenBalance(3, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: [DEST_ATA, SENDER, FEE_PAYER, SOURCE_ATA],
        instructions: [
          transferCheckedIx(),
          { programId: TOKEN_PROGRAM, accounts: [0], data: 'Bg==' },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(0, PAYEE, 948000), tokenBalance(1, SENDER, 100000)],
      postTokenBalances: [tokenBalance(0, PAYEE, 950000), tokenBalance(1, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: [DEST_ATA, SOURCE_ATA, FEE_PAYER, SENDER],
        instructions: [transferCheckedIx()],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(1, PAYEE, 948000), tokenBalance(0, SENDER, 100000)],
      postTokenBalances: [tokenBalance(1, PAYEE, 950000), tokenBalance(0, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: [SOURCE_ATA, DEST_ATA, FEE_PAYER, SENDER],
        instructions: [transferIx()],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(0, PAYEE, 948000), tokenBalance(1, SENDER, 100000)],
      postTokenBalances: [tokenBalance(0, PAYEE, 950000), tokenBalance(1, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: [{ pubkey: 'D' }, { pubkey: 'S' }, FEE_PAYER, SENDER],
        instructions: [transferCheckedIx({ destination: 'D', source: 'S' })],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(0, PAYEE, 948000), tokenBalance(1, SENDER, 100000)],
      postTokenBalances: [tokenBalance(0, PAYEE, 950000), tokenBalance(1, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: ['D', 'S', FEE_PAYER, SENDER],
        instructions: [transferIx({ destination: 'D', source: 'S' })],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), { state: 'pass', reason: null, from: SENDER });

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(0, PAYEE, 948000), tokenBalance(1, SENDER, 100000)],
      postTokenBalances: [tokenBalance(0, PAYEE, 950000), tokenBalance(1, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: ['D', 'S', FEE_PAYER, SENDER],
        instructions: [transferCheckedIx({ destination: 'D', source: 'S' }), setAuthorityIx('D')],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);

  resetWorld();
  world.tx = honestTx({
    meta: {
      preTokenBalances: [tokenBalance(0, PAYEE, 948000), tokenBalance(1, SENDER, 100000)],
      postTokenBalances: [tokenBalance(0, PAYEE, 950000), tokenBalance(1, SENDER, 98000)],
    },
    transaction: {
      message: {
        accountKeys: ['D', 'S', FEE_PAYER, SENDER],
        instructions: [
          transferCheckedIx({ destination: 'D', source: 'S' }),
          { programId: TOKEN_PROGRAM, accounts: ['D'], data: 'Bg==' },
        ],
      },
    },
  });
  assert.deepEqual(await verifyPublicSolanaPayment(payment()), fail);
});

test('Round 3: shell asset/chain/tx binding and Solana RPC body', async () => {
  resetWorld();
  const jws = attest(key, solClaims());
  const usdc = await verifyPublicShell(solShell(jws, { asset: 'USDC' }), shellOpts());
  assert.equal(usdc.exit_code, 0, JSON.stringify(usdc));
  assert.equal(usdc.checks.payment_binding, 'pass');

  const usdt = await verifyPublicShell(solShell(jws, { asset: 'USDT' }), shellOpts());
  assert.equal(usdt.exit_code, 1, JSON.stringify(usdt));
  assert.equal(usdt.result, 'invalid');
  assert.equal(usdt.reason, 'claim_mismatch');

  const chainName = await verifyPublicShell(solShell(jws, { chain: 'solana' }), shellOpts());
  assert.equal(chainName.exit_code, 0, JSON.stringify(chainName));
  const chainCaip = await verifyPublicShell(solShell(jws, { chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }), shellOpts());
  assert.equal(chainCaip.exit_code, 0, JSON.stringify(chainCaip));
  const chainDevnet = await verifyPublicShell(solShell(jws, { chain: 'solana:devnet' }), shellOpts());
  assert.equal(chainDevnet.exit_code, 1, JSON.stringify(chainDevnet));
  assert.equal(chainDevnet.reason, 'claim_mismatch');

  const prefixed = await verifyPublicShell(solShell(jws, { payment_tx: `solana:${SIG}` }), shellOpts());
  assert.equal(prefixed.exit_code, 0, JSON.stringify(prefixed));
  const raw = await verifyPublicShell(solShell(jws, { payment_tx: SIG }), shellOpts());
  assert.equal(raw.exit_code, 0, JSON.stringify(raw));
  const badTx = await verifyPublicShell(solShell(jws, { payment_tx: OTHER_SIG }), shellOpts());
  assert.equal(badTx.exit_code, 1, JSON.stringify(badTx));
  assert.equal(badTx.reason, 'claim_mismatch');

  resetWorld();
  const dead = 'http://127.0.0.1:1/rpc';
  const override = await verifyPublicShell(solShell(jws), shellOpts({ rpcUrl: dead, solanaRpcUrl: rpcUrl }));
  assert.equal(override.exit_code, 0, JSON.stringify(override));
  assert.equal(world.lastRpc.method, 'getTransaction');
  assert.equal(world.lastRpc.params[0], SIG);
  assert.equal(world.lastRpc.params[1].commitment, 'finalized');
  assert.equal(world.lastRpc.params[1].encoding, 'jsonParsed');
  assert.equal(world.lastRpc.params[1].maxSupportedTransactionVersion, 0);

  resetWorld();
  const fallback = await verifyPublicShell(solShell(jws), shellOpts({ rpcUrl, solanaRpcUrl: undefined }));
  assert.equal(fallback.exit_code, 0, JSON.stringify(fallback));
  assert.equal(world.lastRpc.params[1].commitment, 'finalized');
  assert.equal(world.lastRpc.params[1].maxSupportedTransactionVersion, 0);

  resetWorld();
  const baseJws = attest(key, {
    attested_at: '2026-10-17T18:30:00.000Z',
    iss: 'chit402',
    issued_at: '2026-10-17T18:29:00.000Z',
    log: { epoch: 1, leaf_hash: leaf.toString('hex'), leaf_index: 1 },
    payment: {
      asset: USDC, gross_amount: AMOUNT, payee: BASE_PAYEE, rail: 'usdc',
      ref: `base:${PAY_TX}`, settled_amount: AMOUNT,
    },
    task_id: TASK,
  });
  const baseShell = (over = {}) => ({
    schema: 'chit402.receipt_shell.v1',
    unsigned: true,
    receipt_id: TASK,
    task_id: TASK,
    payload_version: 11,
    asset: USDC,
    chain: 'base',
    pay_to: BASE_PAYEE,
    amount_gross: AMOUNT,
    amount_settled: AMOUNT,
    payment_tx: PAY_TX,
    issued_at: '2026-10-17T18:29:00.000Z',
    inclusion: {
      leaf_hash: leaf.toString('hex'),
      proof,
      signed_head: { root, tree_size: 2, epoch: 1, signature: embeddedHeadJws },
    },
    public_attestation: { jws: baseJws },
    ...over,
  });
  const baseUsdc = await verifyPublicShell(baseShell({ asset: 'USDC' }), shellOpts({ rpcUrl, solanaRpcUrl: dead }));
  assert.equal(baseUsdc.exit_code, 0, JSON.stringify(baseUsdc));
  const baseUsdt = await verifyPublicShell(baseShell({ asset: 'USDT' }), shellOpts({ rpcUrl, solanaRpcUrl: dead }));
  assert.equal(baseUsdt.exit_code, 1, JSON.stringify(baseUsdt));
  assert.equal(baseUsdt.result, 'invalid');
  assert.equal(baseUsdt.reason, 'claim_mismatch');
  const baseCaip = await verifyPublicShell(baseShell({ chain: 'eip155:8453' }), shellOpts({ rpcUrl, solanaRpcUrl: dead }));
  assert.equal(baseCaip.exit_code, 0, JSON.stringify(baseCaip));
});
