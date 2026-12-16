/**
 * Records current rebook re-sign behavior. Local fakes, throwaway keys.
 * A failed re-sign is not repaired here.
 */
import { createHash, createPublicKey } from 'node:crypto';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bytesToBig } from '../../../packages/cs2-core/ecdsa/bytes.js';
import { SECP256K1 } from '../../../packages/cs2-core/ecdsa/index.js';
import { publicPoint, signRawDigest } from '../../../packages/cs2-core/ecdsa/sign.js';
import { leafHash } from '../../../packages/cs2-core/merkle/index.js';
import { acceptCoreLine } from '../../chit-sealer/lines.js';
import { openStore } from '../../chit-store/store.js';
import { readIntakeLeaves, updateLeaf } from '../../chit-store/intake.js';
import { MAINNET_CHECKPOINT } from '../../chit-sealer/mainnet-pin.js';
import { startLagRpc } from '../../chit-sealer/test/helpers/lag-rpc.mjs';
import { resetHouseState, serveHousePending, setV13Runtime } from '../src/v13-issue.js';
import { anchorStallStatus, runAnchorTick, setSupersedeClockForTests } from '../src/v13-anchor-scheduler.js';
import { wireV13Runtime } from '../src/v13-boot.js';
import { clearChainReaderForTests } from '../src/x402-chain.js';
import { registerOpenAIRoutes, resetServedBuildsForTests, setChatInferenceForTests } from '../src/openai-gateway.js';
import { resetServedLegacyFlagForTests } from '../src/receipt.js';
import { resetIssuerHistoryStore } from '../src/issuer-history.js';
import { _resetIssuerKey } from '../src/issuer-key.js';
import { _setIssuerSignerForTest } from '../src/issuer-signer.js';
import {
  failNextSupersedeForTests,
  loadPendingStatementFlag,
  pendingStatementEnabled,
  resetPendingStatementFlagForTests,
} from '../src/pending-statement.js';
import logger from '../src/logger.js';
import { resetPaidIdempotencyForTests } from '../src/paid-idempotency.js';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';

const USDC = ethers.getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const PAYER = ethers.getAddress(`0x${'5b'.repeat(20)}`);
const PAY_TO = ethers.getAddress('0x8453000000000000000000000000000000000001');
const AMOUNT = '5000000';
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const AUTH_USED = ethers.id('AuthorizationUsed(address,bytes32)');
const PAD = (addr) => ethers.zeroPadValue(addr, 32);
const CONTENT = 'rebook-resign-text';

function flagsOn(extra = {}) {
  return {
    CHIT_V13_ISSUANCE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_STORE: 'true',
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-2',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '100000000000',
    CHIT_SEALER_CLOSE_MARGIN_SEC: '0',
    CHIT_SEALER_STUCK_MS: '600000',
    ...extra,
  };
}

function mockKms() {
  const d = 0xA11CEn;
  const pub = publicPoint(d, SECP256K1);
  return {
    async send(command) {
      if (command?.name === 'GetPublicKey') {
        const jwk = {
          kty: 'EC', crv: 'secp256k1',
          x: Buffer.from(pub.subarray(1, 33)).toString('base64url'),
          y: Buffer.from(pub.subarray(33)).toString('base64url'),
        };
        return {
          KeySpec: 'ECC_SECG_P256K1',
          KeyUsage: 'SIGN_VERIFY',
          SigningAlgorithms: ['ECDSA_SHA_256'],
          PublicKey: createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' }),
        };
      }
      const digest = new Uint8Array(command.input.Message);
      let k = (bytesToBig(digest) % (SECP256K1.order - 3n)) + 2n;
      let sig;
      for (let i = 0; i < 8; i += 1) {
        try { sig = signRawDigest(digest, d, k, SECP256K1); break; } catch (err) {
          if (err.code !== 'bad_nonce') throw err;
          k += 1n;
        }
      }
      return { Signature: sig.der };
    },
  };
}

function freshBox() {
  const dir = mkdtempSync(join(tmpdir(), 'rebook-resign-'));
  const book = {
    id: 'aa'.repeat(32),
    token: 'test-house-token-1',
    bookPk: new Uint8Array(32).fill(7),
    wallets: [PAYER],
  };
  const store = openStore(join(dir, 'store'), { books: [book] });
  const bind = join(dir, 'bind');
  mkdirSync(bind, { recursive: true, mode: 0o700 });
  const secret = join(dir, 'secret');
  mkdirSync(secret, { mode: 0o700 });
  const file = join(secret, 'book.json');
  writeFileSync(file, JSON.stringify({
    v: 1, bookId: book.id, token: book.token, bookPk: Buffer.from(book.bookPk).toString('hex'),
  }), { mode: 0o600 });
  chmodSync(file, 0o600);
  chmodSync(secret, 0o700);
  chmodSync(bind, 0o700);
  chmodSync(store.dir, 0o700);
  return { root: dir, store, bind, book, file };
}

function receiptFor(tx, nonce, blockNumber, payer) {
  return {
    txHash: tx,
    transactionIndex: '0x4',
    blockNumber,
    from: payer,
    status: '0x1',
    logs: [
      {
        address: USDC,
        topics: [TRANSFER, PAD(payer), PAD(PAY_TO)],
        data: ethers.toBeHex(BigInt(AMOUNT), 32),
        logIndex: '0x0',
      },
      {
        address: USDC,
        topics: [AUTH_USED, PAD(payer), PAD(nonce)],
        data: '0x',
        logIndex: '0x1',
      },
    ],
  };
}

function paymentHeader(label, payer = PAYER) {
  const nonce = `0x${createHash('sha256').update(label).digest('hex')}`;
  const body = {
    x402Version: 1,
    network: 'base',
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: {
        from: payer, to: PAY_TO, value: AMOUNT, validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 3600), nonce,
      },
    },
    accepted: { asset: USDC },
  };
  return Buffer.from(JSON.stringify(body)).toString('base64');
}

async function bootGateway(box) {
  resetHouseState();
  resetIssuerHistoryStore();
  _resetIssuerKey();
  _setIssuerSignerForTest(null);
  resetPendingStatementFlagForTests();
  resetServedBuildsForTests();
  const journalDir = join(box.root, 'journal');
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  chmodSync(journalDir, 0o700);
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = join(journalDir, 'paid.json');
  resetPaidIdempotencyForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  delete process.env.SERVED_LEGACY_ENABLED;
  const lag = await startLagRpc({ lag: 450, latest: 1000, salt: 'rr' });
  const { default: config } = await import('../src/config.js');
  const express = (await import('express')).default;
  const prev = { ...config.x402 };
  config.x402.enabled = true;
  config.x402.meterV1 = true;
  config.x402.network = 'base';
  config.x402.payTo = PAY_TO;
  config.x402.asset = USDC;
  config.x402.facilitatorProvider = 'zan';
  config.x402.baseRpcUrl = lag.url;
  config.x402.apiKey = 'testkey';
  const fac = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
        let auth = {};
        if (typeof body.payment === 'string') {
          try { auth = JSON.parse(Buffer.from(body.payment, 'base64').toString('utf8')).payload?.authorization || {}; } catch { auth = {}; }
        }
        const nonce = auth.nonce || `0x${'ab'.repeat(32)}`;
        const payer = auth.from || PAYER;
        const tx = `0x${createHash('sha256').update(`tx:${nonce}`).digest('hex')}`;
        if (!String(req.url || '').endsWith('/verify')) lag.putReceipt(receiptFor(tx, nonce, lag.latest, payer));
        const payload = String(req.url || '').endsWith('/verify')
          ? { isValid: true, valid: true, payer }
          : { success: true, settled: true, transaction: tx, txRef: tx, network: 'base', payer };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
  config.x402.gatewayUrl = fac.url;
  clearChainReaderForTests();
  const env = flagsOn({
    CHIT_V13_STORE_PATH: box.store.dir,
    CHIT_V13_BIND_DIR: box.bind,
    CHIT_V13_HOUSE_BOOK_ID: box.book.id,
    CHIT_V13_HOUSE_TOKEN_FILE: box.file,
  });
  const saved = {};
  for (const [name, value] of Object.entries(env)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  await wireV13Runtime(env, {
    testInjection: true,
    addressOf: () => MAINNET_CHECKPOINT,
    client: mockKms(),
    openStore: () => box.store,
  });
  setChatInferenceForTests(() => ({
    content: CONTENT, provider: 'test', mock: true, resolvedModel: 'theta/qwen3', raw: {},
  }));
  const app = express();
  app.use(express.json());
  resetServedLegacyFlagForTests();
  registerOpenAIRoutes(app, {
    rateLimit: (_req, _res, next) => next(),
    authenticate: (_req, _res, next) => next(),
    isAuthorised: () => false,
  });
  const server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      setV13Runtime(null);
      setChatInferenceForTests(null);
      clearChainReaderForTests();
      Object.assign(config.x402, prev);
      for (const [name, value] of Object.entries(saved)) {
        if (value == null) delete process.env[name];
        else process.env[name] = value;
      }
      delete process.env.PENDING_STATEMENT_ENABLED;
      delete process.env.SERVED_LEGACY_ENABLED;
      resetPendingStatementFlagForTests();
      resetServedLegacyFlagForTests();
      await new Promise((resolve) => server.close(resolve));
      await fac.close();
      await lag.close();
      rmSync(box.root, { recursive: true, force: true });
    },
  };
}

function payloadOf(jws) {
  return JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
}

function statementLeaf(bytes) {
  const payload = payloadOf(JSON.parse(bytes).jws);
  return typeof payload.cs2_leaf_hash === 'string' ? payload.cs2_leaf_hash.replace(/^0x/, '').toLowerCase() : '';
}

function lineLeafHex(line) {
  const hashed = leafHash(Buffer.from(line, 'hex'));
  assert.equal(hashed && hashed.ok, true);
  return Buffer.from(hashed.hash).toString('hex');
}

async function pay(base, label) {
  const chat = { model: 'theta/qwen3', messages: [{ role: 'user', content: 'pending' }], max_tokens: 8 };
  const challenge = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chat),
  });
  const offered = await challenge.json();
  const nonce = offered.accepts?.[0]?.extra?.nonce;
  const header = paymentHeader(label);
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': header,
      'x-payment-nonce': nonce,
    },
    body: JSON.stringify(chat),
  });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: res.status, body, text, payment: header };
}

function paymentLeaf(row) {
  const accepted = acceptCoreLine(Uint8Array.from(Buffer.from(row.line, 'hex')));
  assert.equal(accepted.ok, true);
  const pay = accepted.payment;
  return {
    blockNumber: pay.blockNumber,
    blockTime: Number(pay.blockTime),
    token: `0x${Buffer.from(pay.token).toString('hex')}`,
    from: `0x${Buffer.from(pay.from).toString('hex')}`,
    to: `0x${Buffer.from(pay.to).toString('hex')}`,
    value: pay.value,
  };
}

function rpcResult(result) {
  const text = JSON.stringify({ jsonrpc: '2.0', id: 1, result });
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
}

function anchorSession(box, leaf, tag) {
  const dir = join(box.root, `anchor-${tag}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const blockHash = createHash('sha256').update(`reorg-${tag}`).digest('hex');
  const notes = [];
  return {
    notes,
    dir,
    env: {},
    log(fields) { notes.push(fields); },
    lookup: async () => ({ ok: true }),
    broadcaster: { async prepare() {} },
    sealer: {
      clock: () => Date.now(),
      store: { dir: box.store.dir },
      state: { commits: [] },
    },
    rpc: {
      urls: ['http://127.0.0.1:9'],
      timeoutMs: 2000,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_getTransactionReceipt') {
          return rpcResult({
            status: '0x1',
            blockNumber: `0x${(Number(leaf.blockNumber) + 3).toString(16)}`,
            blockHash: `0x${blockHash}`,
            transactionIndex: '0x2',
            logs: [{
              address: leaf.token,
              topics: [TRANSFER, PAD(leaf.from), PAD(leaf.to)],
              data: ethers.toBeHex(leaf.value, 32),
            }],
          });
        }
        if (body.method === 'eth_getBlockByHash') {
          return rpcResult({ hash: `0x${blockHash}`, timestamp: `0x${leaf.blockTime.toString(16)}` });
        }
        return rpcResult(null);
      },
    },
  };
}

function rowOf(box, pendingId) {
  return readIntakeLeaves(box.store.dir).leaves.find((item) => item && item.pendingId === pendingId);
}

function setFlag(on) {
  if (on) process.env.PENDING_STATEMENT_ENABLED = 'true';
  else delete process.env.PENDING_STATEMENT_ENABLED;
  resetPendingStatementFlagForTests();
  loadPendingStatementFlag(process.env);
  assert.equal(pendingStatementEnabled(), on);
}

function watchLogs() {
  const lines = [];
  const levels = ['info', 'warn', 'error', 'fatal', 'debug'];
  const saved = {};
  for (const level of levels) {
    saved[level] = logger[level].bind(logger);
    logger[level] = (...args) => {
      lines.push(JSON.stringify(args));
      return saved[level](...args);
    };
  }
  return {
    lines,
    restore() {
      for (const level of levels) logger[level] = saved[level];
    },
  };
}

test('records current rebook re-sign behavior', async () => {
  const box = freshBox();
  const gate = await bootGateway(box);
  const logs = watchLogs();
  let now = 1_700_000_000_000;
  setSupersedeClockForTests(() => now);
  try {
    const out = await pay(gate.base, 'rebook-gap');
    assert.equal(out.status, 200, out.text.slice(0, 300));
    const first = readIntakeLeaves(box.store.dir).leaves[0];
    const pendingId = first.pendingId;
    const stale = first.pendingStatement;
    const staleLeaf = statementLeaf(stale);
    assert.match(staleLeaf, /^[0-9a-f]{64}$/);
    const beforeLine = first.line;
    updateLeaf(box.store.dir, first.paymentRef, (target) => { target.state = 'reorged'; });
    failNextSupersedeForTests();
    const rebook = anchorSession(box, paymentLeaf(rowOf(box, pendingId)), 'flag-on');
    await runAnchorTick(rebook);
    const gap = rowOf(box, pendingId);
    assert.equal(gap.state, 'pending_anchor');
    assert.notEqual(gap.line, beforeLine);
    assert.match(gap.rebooked_from, /^[0-9a-f]{64}$/);
    assert.equal(gap.pendingStatement, stale);
    assert.equal(Object.hasOwn(gap, 'supersedeAttempts'), false);
    assert.equal(Object.hasOwn(gap, 'supersedeNotBefore'), false);
    assert.notEqual(statementLeaf(gap.pendingStatement), lineLeafHex(gap.line));
    const held = serveHousePending({ receiptId: pendingId, paymentHeader: out.payment });
    assert.equal(held.status, 202);
    assert.equal(held.body.state, 'pending_anchor');
    assert.equal(held.body.chit402_pending.jws, JSON.parse(stale).jws);
    assert.equal(statementLeaf(JSON.stringify(held.body.chit402_pending)), staleLeaf);
    assert.equal(logs.lines.join('\n').includes('served_not_built'), false);
    assert.equal(logs.lines.join('\n').includes(JSON.parse(stale).jws), false);
    assert.equal(JSON.stringify(rebook.notes).includes('served_not_built'), false);
    assert.equal(JSON.stringify(rebook.notes).includes('supersede'), false);

    for (let n = 1; n <= 4; n += 1) {
      failNextSupersedeForTests();
      const session = anchorSession(box, paymentLeaf(rowOf(box, pendingId)), `persist-${n}`);
      await runAnchorTick(session);
      const row = rowOf(box, pendingId);
      assert.equal(row.pendingStatement, stale);
      assert.equal(row.supersedeAttempts, n);
      assert.equal(Number.isSafeInteger(row.supersedeNotBefore), true);
      assert.equal(row.supersedeNotBefore > now, true);
      assert.equal(logs.lines.join('\n').includes('served_not_built'), false);
      assert.equal(logs.lines.join('\n').includes(JSON.parse(stale).jws), false);
      assert.equal(JSON.stringify(session.notes).includes('served_not_built'), false);
      assert.equal(JSON.stringify(session.notes).includes('supersede'), false);
      now = row.supersedeNotBefore;
    }
    const bounded = rowOf(box, pendingId);
    assert.equal(bounded.supersedeAttempts, 4);
    assert.equal(bounded.pendingStatement, stale);

    const off = await pay(gate.base, 'rebook-flag-off');
    assert.equal(off.status, 200, off.text.slice(0, 300));
    const second = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === off.body.chit402_pending.pending_id);
    const offId = second.pendingId;
    const offStatement = second.pendingStatement;
    const offLine = second.line;
    updateLeaf(box.store.dir, second.paymentRef, (target) => { target.state = 'reorged'; });
    setFlag(false);
    failNextSupersedeForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(rowOf(box, offId)), 'flag-off'));
    const offRow = rowOf(box, offId);
    assert.equal(offRow.state, 'pending_anchor');
    assert.notEqual(offRow.line, offLine);
    assert.equal(offRow.pendingStatement, offStatement);
    assert.equal(Object.hasOwn(offRow, 'supersedeAttempts'), false);
    assert.notEqual(statementLeaf(offRow.pendingStatement), lineLeafHex(offRow.line));
    const offHeld = serveHousePending({ receiptId: offId, paymentHeader: off.payment });
    assert.equal(offHeld.body.chit402_pending.jws, JSON.parse(offStatement).jws);
    await runAnchorTick(anchorSession(box, paymentLeaf(rowOf(box, offId)), 'flag-off-again'));
    const offStill = rowOf(box, offId);
    assert.equal(offStill.pendingStatement, offStatement);
    assert.equal(Object.hasOwn(offStill, 'supersedeAttempts'), false);
    assert.equal(anchorStallStatus() === 'served_not_built', false);
  } finally {
    logs.restore();
    setSupersedeClockForTests(null);
    setFlag(false);
    await gate.close();
  }
});
