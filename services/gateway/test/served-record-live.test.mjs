/**
 * Served record on the paid request path. Local fakes, throwaway keys.
 */
import { createHash, createPublicKey } from 'node:crypto';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bytesToBig } from '../../../packages/cs2-core/ecdsa/bytes.js';
import { SECP256K1 } from '../../../packages/cs2-core/ecdsa/index.js';
import { publicPoint, signRawDigest } from '../../../packages/cs2-core/ecdsa/sign.js';
import { acceptCoreLine } from '../../chit-sealer/lines.js';
import { openStore } from '../../chit-store/store.js';
import { bookLeaf, noteServedFields, openIntake, readIntakeLeaves, updateLeaf } from '../../chit-store/intake.js';
import { MAINNET_CHECKPOINT } from '../../chit-sealer/mainnet-pin.js';
import { startLagRpc } from '../../chit-sealer/test/helpers/lag-rpc.mjs';
import { rebuildHouseLine, resetHouseState, setV13Runtime } from '../src/v13-issue.js';
import { wireV13Runtime } from '../src/v13-boot.js';
import { clearChainReaderForTests } from '../src/x402-chain.js';
import {
  failNextServedBuildForTests,
  registerOpenAIRoutes,
  resetServedBuildsForTests,
  servedBuildsForTests,
  setChatInferenceForTests,
} from '../src/openai-gateway.js';
import { resetIssuerHistoryStore } from '../src/issuer-history.js';
import { _resetIssuerKey } from '../src/issuer-key.js';
import { _setIssuerSignerForTest } from '../src/issuer-signer.js';
import { createSupersedingStatement, resetPendingStatementFlagForTests } from '../src/pending-statement.js';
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
const OUTSIDER = ethers.getAddress(`0x${'11'.repeat(20)}`);
const PAY_TO = ethers.getAddress('0x8453000000000000000000000000000000000001');
const AMOUNT = '5000000';
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const AUTH_USED = ethers.id('AuthorizationUsed(address,bytes32)');
const PAD = (addr) => ethers.zeroPadValue(addr, 32);
const CONTENT = 'served-plain-text';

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
  const dir = mkdtempSync(join(tmpdir(), 'served-live-'));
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
      { address: USDC, topics: [TRANSFER, PAD(payer), PAD(PAY_TO)], data: ethers.toBeHex(BigInt(AMOUNT), 32), logIndex: '0x0' },
      { address: USDC, topics: [AUTH_USED, PAD(payer), PAD(nonce)], data: '0x', logIndex: '0x1' },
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

async function bootGateway(box, { flag = false, content = CONTENT } = {}) {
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
  if (flag) process.env.PENDING_STATEMENT_ENABLED = 'true';
  else delete process.env.PENDING_STATEMENT_ENABLED;
  const lag = await startLagRpc({ lag: 450, latest: 1000, salt: 'sr' });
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
    content, provider: 'test', mock: true, resolvedModel: 'theta/qwen3', raw: {},
  }));
  const app = express();
  app.use(express.json());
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
      resetPendingStatementFlagForTests();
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

async function pay(base, label, { payer = PAYER, stream = false, header = null, challengeNonce = null, path = '/v1/chat/completions', model = 'theta/qwen3' } = {}) {
  const chat = { model, messages: [{ role: 'user', content: 'pending' }], max_tokens: 8 };
  if (stream) chat.stream = true;
  if (path === '/v1/responses') {
    delete chat.messages;
    chat.input = 'pending';
  }
  let nonce = challengeNonce;
  if (!nonce) {
    const challenge = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chat),
    });
    const offered = await challenge.json();
    nonce = offered.accepts?.[0]?.extra?.nonce;
  }
  const headers = {
    'content-type': 'application/json',
    'x-payment': header || paymentHeader(label, payer),
    'x-payment-nonce': nonce,
  };
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(chat) });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: res.status, body, text, headers: res.headers, nonce, payment: headers['x-payment'] };
}

function filesUnder(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) filesUnder(p, out);
    else out.push(p);
  }
  return out;
}

function saltHits(dir, salt) {
  const needle = Buffer.from(salt, 'utf8');
  let hits = 0;
  for (const file of filesUnder(dir)) {
    if (readFileSync(file).includes(needle)) hits += 1;
  }
  return hits;
}

test('A3 A7 A8 A10 house completion binds the digest to the tx and chain', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  const logs = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, enc, cb) => {
    logs.push(String(chunk));
    return orig(chunk, enc, cb);
  };
  try {
    const out = await pay(gate.base, 'house-served');
    assert.equal(out.status, 200, out.text.slice(0, 400));
    const salt = out.headers.get('x-chit-served-salt');
    assert.match(salt, /^[0-9a-f]{64}$/);
    assert.equal(out.headers.get('cache-control'), 'private, no-store');
    assert.equal(out.text.includes(salt), false);
    const env = out.body.chit402_pending;
    const payload = payloadOf(env.jws);
    assert.equal(payload.served.form, 'chit402-served-body-v1');
    assert.equal(Object.keys(payload).at(-1), 'served');
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(row.digest, payload.served.digest);
    assert.equal(row.served_at, payload.served.served_at);
    assert.equal(row.route, 'theta/qwen3');
    assert.equal(row.form, 'chit402-served-body-v1');
    const extra = Object.keys(row).filter((key) => ['digest', 'served_at', 'route', 'form', 'statementHistory'].includes(key) === false);
    assert.equal(extra.includes('salt'), false);
    assert.equal(JSON.stringify(row).includes('"salt"'), false);
    const line = Uint8Array.from(Buffer.from(row.line, 'hex'));
    const accepted = acceptCoreLine(line);
    assert.equal(accepted.ok, true);
    const lineDigest = Buffer.from(accepted.content.contentDigest).toString('hex');
    assert.equal(lineDigest, payload.served.digest);
    assert.equal(payload.payment.chain_id, Number(accepted.payment.chainId));
    const tx = Buffer.from(accepted.payment.txHash).toString('hex');
    assert.equal(payload.payment.tx_hash.toLowerCase().replace(/^0x/, ''), tx);
    assert.equal(saltHits(box.root, salt), 0);
    assert.equal(logs.join('').includes(salt), false);
    assert.equal(logs.join('').includes(CONTENT), false);
    const again = await pay(gate.base, 'house-served', { header: out.payment, challengeNonce: out.nonce });
    assert.equal(again.headers.get('x-chit-served-salt'), null);
    const kept = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(kept.digest, row.digest);
    assert.equal(kept.served_at, row.served_at);
    noteServedFields(box.store.dir, row.paymentRef, {
      form: 'chit402-served-body-v1', digest: 'ab'.repeat(32), served_at: 1, route: 'other',
    });
    const still = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(still.digest, row.digest);
    assert.equal(still.served_at, row.served_at);
    const servedAt = still.served_at;
    updateLeaf(box.store.dir, still.paymentRef, (target) => { target.state = 'reorged'; });
    const current = readIntakeLeaves(box.store.dir).leaves[0];
    const priorLine = acceptCoreLine(Uint8Array.from(Buffer.from(current.line, 'hex')));
    const rebuilt = rebuildHouseLine(Uint8Array.from(Buffer.from(current.line, 'hex')), {
      blockHash: 'ab'.repeat(32),
      blockNumber: Number(priorLine.payment.blockNumber) + 1,
      blockTime: Number(priorLine.payment.blockTime),
      txIndex: 3,
      localLogIndex: 4,
    });
    const oldSha = createHash('sha256').update(Buffer.from(current.line, 'hex')).digest('hex');
    const intake = openIntake(box.store.dir);
    const booked = bookLeaf(intake, {
      paymentRef: current.paymentRef,
      line: rebuilt,
      caller: { bookId: box.book.id, token: box.book.token },
      rebookedFrom: oldSha,
      hourStart: current.hourStart,
      txHash: current.txHash,
    });
    assert.equal(booked.rebooked, true);
    const priorJws = JSON.parse(current.pendingStatement).jws;
    const next = await createSupersedingStatement(booked.row, box.store.dir);
    assert.ok(next && next.jws);
    const nextPayload = payloadOf(next.jws);
    assert.equal(nextPayload.served.digest, row.digest);
    assert.equal(nextPayload.served.served_at, servedAt);
    assert.equal(nextPayload.supersedes, createHash('sha256').update(priorJws, 'utf8').digest('hex'));
    const after = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(JSON.parse(after.statementHistory[0]).jws, priorJws);
    assert.equal(after.served_at, servedAt);
    const bare = { ...after, pendingStatement: '' };
    assert.equal(await createSupersedingStatement(bare, box.store.dir), null);
  } finally {
    process.stdout.write = orig;
    await gate.close();
  }
});

test('A8 flag off leaves the house response without a served record', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    resetServedBuildsForTests();
    const out = await pay(gate.base, 'house-off');
    assert.equal(out.headers.get('x-chit-served-salt'), null);
    assert.equal(out.text.includes('chit402-served-body-v1'), false);
    assert.equal(servedBuildsForTests(), 0);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(Object.hasOwn(row, 'digest'), false);
    assert.equal(Object.hasOwn(row, 'served_at'), false);
  } finally {
    await gate.close();
  }
});

test('A3 A6 A10 A11 legacy paid response carries the salt once', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false, content: `\n\n${CONTENT}` });
  const logs = [];
  const origWarn = logger.warn.bind(logger);
  logger.warn = (obj, msg) => {
    logs.push(`${typeof obj === 'string' ? obj : JSON.stringify(obj)} ${msg || ''}`);
    return origWarn(obj, msg);
  };
  try {
    const out = await pay(gate.base, 'legacy-served', { payer: OUTSIDER });
    assert.equal(out.status, 200, out.text.slice(0, 500));
    const salt = out.headers.get('x-chit-served-salt');
    assert.match(salt, /^[0-9a-f]{64}$/);
    assert.equal(out.text.includes(salt), false);
    assert.equal(logs.join('').includes(salt), false);
    const claims = payloadOf(out.body.xfuel.issuer_signature.jws);
    assert.equal(claims.output.served.form, 'chit402-served-body-v1');
    assert.equal(claims.output.served.digest.length, 64);
    assert.equal(saltHits(box.root, salt), 0);
    const streamed = await pay(gate.base, 'legacy-stream', { payer: OUTSIDER, stream: true });
    assert.equal(streamed.status, 200, streamed.text.slice(0, 300));
    assert.match(streamed.headers.get('x-chit-served-salt'), /^[0-9a-f]{64}$/);
    assert.equal(streamed.text.includes('\n\n'), true);
    assert.equal(streamed.text.includes(streamed.headers.get('x-chit-served-salt')), false);
    const image = await fetch(`${gate.base}/v1/models`);
    assert.equal(image.headers.get('x-chit-served-salt'), null);
    setChatInferenceForTests(() => ({
      content: CONTENT, provider: 'test', mock: true, resolvedModel: 'marker-VALID', raw: {},
    }));
    logs.length = 0;
    const bad = await pay(gate.base, 'legacy-hostile-route', { payer: OUTSIDER });
    assert.equal(bad.status, 200, bad.text.slice(0, 300));
    assert.equal(bad.headers.get('x-chit-served-salt'), null);
    assert.equal(bad.text.includes('chit402-served-body-v1'), false);
    const line = logs.find((item) => item.includes('served_not_built'));
    assert.ok(line);
    assert.equal(line.includes(CONTENT), false);
    assert.equal(line.includes('VALID'), false);
    setChatInferenceForTests(() => ({
      content: 'z'.repeat(1048577), provider: 'test', mock: true, resolvedModel: 'theta/qwen3', raw: {},
    }));
    const huge = await pay(gate.base, 'legacy-huge', { payer: OUTSIDER });
    assert.equal(huge.status, 200, huge.text.slice(0, 200));
    assert.equal(huge.headers.get('x-chit-served-salt'), null);
    failNextServedBuildForTests();
    setChatInferenceForTests(() => ({
      content: CONTENT, provider: 'test', mock: true, resolvedModel: 'theta/qwen3', raw: {},
    }));
    const thrown = await pay(gate.base, 'legacy-throw', { payer: OUTSIDER });
    assert.equal(thrown.status, 200, thrown.text.slice(0, 200));
    assert.equal(thrown.headers.get('x-chit-served-salt'), null);
    assert.equal(thrown.text.includes('chit402-served-body-v1'), false);
    const v13stream = await pay(gate.base, 'v13-stream', { payer: PAYER, stream: true });
    assert.equal(v13stream.headers.get('x-chit-served-salt'), null);
    assert.equal(v13stream.text.includes('chit402-served-body-v1'), false);
  } finally {
    logger.warn = origWarn;
    await gate.close();
  }
});
