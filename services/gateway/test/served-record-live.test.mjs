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
import { acceptServedNoteForTests, failNextHouseContentForTests, failNextNoteServedForTests, rebuildHouseLine, resetHouseState, servedBookFlagsForTests, setV13Runtime } from '../src/v13-issue.js';
import { clearSupersedeCallsForTests, runAnchorTick, setSupersedeClockForTests } from '../src/v13-anchor-scheduler.js';
import { wireV13Runtime } from '../src/v13-boot.js';
import { clearChainReaderForTests } from '../src/x402-chain.js';
import {
  failNextSaltDiscloseForTests,
  failNextServedBuildForTests,
  registerOpenAIRoutes,
  resetServedBuildsForTests,
  servedAttachCallsForTests,
  servedBuildsForTests,
  setChatInferenceForTests,
} from '../src/openai-gateway.js';
import { failNextOutputDraftForTests, failNextSignedOutputForTests, resetServedLegacyFlagForTests } from '../src/receipt.js';
import { resetIssuerHistoryStore } from '../src/issuer-history.js';
import { _resetIssuerKey } from '../src/issuer-key.js';
import { _setIssuerSignerForTest } from '../src/issuer-signer.js';
import {
  createSupersedingStatement,
  failNextServedBlockForTests,
  failNextSupersedeForTests,
  loadPendingStatementFlag,
  resetPendingStatementFlagForTests,
} from '../src/pending-statement.js';
import { failNextHandlePersistForTests } from '../src/paid-idempotency.js';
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

function receiptFor(tx, nonce, blockNumber, payer, transferAt = 0) {
  const logs = [];
  for (let i = 0; i < transferAt; i += 1) {
    logs.push({
      address: `0x${'22'.repeat(20)}`,
      topics: [`0x${'ee'.repeat(32)}`],
      data: '0x',
      logIndex: `0x${i.toString(16)}`,
    });
  }
  logs.push({
    address: USDC,
    topics: [TRANSFER, PAD(payer), PAD(PAY_TO)],
    data: ethers.toBeHex(BigInt(AMOUNT), 32),
    logIndex: `0x${transferAt.toString(16)}`,
  });
  logs.push({
    address: USDC,
    topics: [AUTH_USED, PAD(payer), PAD(nonce)],
    data: '0x',
    logIndex: `0x${(transferAt + 1).toString(16)}`,
  });
  return {
    txHash: tx,
    transactionIndex: '0x4',
    blockNumber,
    from: payer,
    status: '0x1',
    logs,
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

async function bootGateway(box, { flag = false, legacy = false, content = CONTENT, transferAt = 0 } = {}) {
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
  if (legacy) process.env.SERVED_LEGACY_ENABLED = 'true';
  else delete process.env.SERVED_LEGACY_ENABLED;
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
        if (!String(req.url || '').endsWith('/verify')) lag.putReceipt(receiptFor(tx, nonce, lag.latest, payer, transferAt));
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

function jcs(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => jcs(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(',')}}`;
}

function independentDigest(salt, bindingId, canonical) {
  const id = Buffer.from(bindingId, 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(canonical.length));
  return createHash('sha256')
    .update(Buffer.from('chit402-served/v1', 'ascii'))
    .update(Buffer.from([0]))
    .update(salt)
    .update(Buffer.from([id.length]))
    .update(id)
    .update(len)
    .update(canonical)
    .digest('hex');
}

function digestFrom(saltHex, bindingId, model, content, finish = 'stop') {
  const canonical = Buffer.from(jcs({
    profile: 'openai-chat-v1',
    model_served: model,
    choices: [{ index: 0, content, tool_calls: null, finish_reason: finish }],
  }), 'utf8');
  return independentDigest(Buffer.from(saltHex, 'hex'), bindingId, canonical);
}

function houseBinding(payload) {
  const tx = String(payload.payment.tx_hash).toLowerCase().replace(/^0x/, '');
  return `${payload.payment.chain_id}:${tx}`;
}

function assembledStream(text) {
  let content = '';
  let model = null;
  let receipt = null;
  for (const block of text.split('\n\n')) {
    const data = block.split('\n').find((line) => line.startsWith('data: '));
    if (!data || data === 'data: [DONE]') continue;
    let json;
    try { json = JSON.parse(data.slice(6)); } catch { continue; }
    if (json.issuer_signature) receipt = json;
    if (typeof json.model === 'string') model = json.model;
    const piece = json.choices?.[0]?.delta?.content;
    if (typeof piece === 'string') content += piece;
  }
  return { content, model, receipt };
}

async function pay(base, label, { payer = PAYER, stream = false, header = null, challengeNonce = null, path = '/v1/chat/completions', model = 'theta/qwen3', extra = null } = {}) {
  const chat = { model, messages: [{ role: 'user', content: 'pending' }], max_tokens: 8 };
  if (stream) chat.stream = true;
  if (extra) Object.assign(chat, extra);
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
    assert.equal(servedAttachCallsForTests() > 0, true);
    const salt = out.headers.get('x-chit-served-salt');
    assert.match(salt, /^[0-9a-f]{64}$/);
    assert.equal(out.headers.get('cache-control'), 'private, no-store');
    assert.equal(out.text.includes(salt), false);
    const env = out.body.chit402_pending;
    const payload = payloadOf(env.jws);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(Object.hasOwn(row, 'digest'), true);
    assert.equal(typeof row.digest, 'string');
    assert.equal(payload.served == null, false);
    assert.equal(payload.served.form, 'chit402-served-body-v1');
    assert.equal(Object.keys(payload).at(-1), 'served');
    assert.equal(row.digest, payload.served.digest);
    assert.equal(
      digestFrom(salt, houseBinding(payload), out.body.model, out.body.choices[0].message.content),
      payload.served.digest,
    );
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
      form: 'chit402-served-body-v1', digest: row.digest, served_at: 1, route: 'other',
    });
    const still = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(still.digest, row.digest);
    assert.equal(still.served_at, row.served_at);
    assert.equal(still.route, row.route);
    const servedAt = still.served_at;
    updateLeaf(box.store.dir, still.paymentRef, (target) => { target.state = 'reorged'; });
    const current = readIntakeLeaves(box.store.dir).leaves[0];
    const priorLine = acceptCoreLine(Uint8Array.from(Buffer.from(current.line, 'hex')));
    const rebuilt = rebuildHouseLine(Uint8Array.from(Buffer.from(current.line, 'hex')), {
      blockHash: 'ab'.repeat(32),
      blockNumber: Number(priorLine.payment.blockNumber) + 1,
      blockTime: Number(priorLine.payment.blockTime),
      txIndex: 3,
      localLogIndex: Number(priorLine.payment.localLogIndex),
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
    assert.equal(nextPayload.payment.local_log_index, Number(priorLine.payment.localLogIndex));
    assert.equal(nextPayload.served.served_at, servedAt);
    assert.equal(nextPayload.supersedes, createHash('sha256').update(priorJws, 'utf8').digest('hex'));
    const after = readIntakeLeaves(box.store.dir).leaves[0];
    let history = null;
    let historyThrew = false;
    try {
      history = after.statementHistory;
    } catch {
      historyThrew = true;
    }
    assert.equal(historyThrew, false);
    assert.equal(Array.isArray(history), true);
    assert.equal(history.length, 1);
    assert.equal(typeof history[0], 'string');
    assert.equal(JSON.parse(history[0]).jws, priorJws);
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
    const outsider = await pay(gate.base, 'outsider-off', { payer: OUTSIDER });
    assert.equal(outsider.status, 200, outsider.text.slice(0, 300));
    assert.equal(outsider.headers.get('x-chit-served-salt'), null);
    assert.equal(outsider.text.includes('chit402-served-body-v1'), false);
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
  const gate = await bootGateway(box, { flag: false, legacy: true, content: `\n\n${CONTENT}` });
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
    assert.equal(
      digestFrom(salt, claims.payment.ref, out.body.model, out.body.choices[0].message.content),
      claims.output.served.digest,
    );
    assert.equal(saltHits(box.root, salt), 0);
    const streamed = await pay(gate.base, 'legacy-stream', { payer: OUTSIDER, stream: true });
    assert.equal(streamed.status, 200, streamed.text.slice(0, 300));
    assert.equal(streamed.headers.get('cache-control'), 'private, no-store');
    const streamSalt = streamed.headers.get('x-chit-served-salt');
    assert.match(streamSalt, /^[0-9a-f]{64}$/);
    const assembled = assembledStream(streamed.text);
    const streamClaims = payloadOf(assembled.receipt.issuer_signature.jws);
    assert.equal(
      digestFrom(streamSalt, streamClaims.payment.ref, assembled.model, assembled.content),
      streamClaims.output.served.digest,
    );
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
    setChatInferenceForTests(() => ({
      content: null, provider: 'test', mock: true, resolvedModel: 'theta/qwen3', raw: {},
    }));
    const blank = await pay(gate.base, 'legacy-null-stream', { payer: OUTSIDER, stream: true });
    assert.equal(blank.status, 200, blank.text.slice(0, 300));
    const blankSalt = blank.headers.get('x-chit-served-salt');
    assert.match(blankSalt, /^[0-9a-f]{64}$/);
    const blankAssembled = assembledStream(blank.text);
    assert.equal(blankAssembled.content, '');
    const blankClaims = payloadOf(blankAssembled.receipt.issuer_signature.jws);
    assert.equal(
      digestFrom(blankSalt, blankClaims.payment.ref, blankAssembled.model, ''),
      blankClaims.output.served.digest,
    );
  } finally {
    logger.warn = origWarn;
    await gate.close();
  }
});

test('a tool-call stream and a responses call build no record', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true, legacy: true });
  try {
    setChatInferenceForTests(() => ({
      content: '',
      provider: 'test',
      mock: true,
      resolvedModel: 'theta/qwen3',
      raw: {},
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'sum', arguments: '{}' } }],
    }));
    const streamed = await pay(gate.base, 'tool-stream', { payer: OUTSIDER, stream: true });
    assert.equal(streamed.status, 200, streamed.text.slice(0, 300));
    assert.equal(streamed.headers.get('x-chit-served-salt'), null);
    assert.equal(streamed.text.includes('sum'), false);
    assert.equal(streamed.text.includes('chit402-served-body-v1'), false);
    setChatInferenceForTests(() => ({
      content: CONTENT, provider: 'test', mock: true, resolvedModel: 'theta/qwen3', raw: {},
    }));
    const responses = await pay(gate.base, 'responses', { payer: OUTSIDER, path: '/v1/responses' });
    assert.equal(responses.status, 200, responses.text.slice(0, 400));
    assert.equal(responses.headers.get('x-chit-served-salt'), null);
    assert.equal(responses.text.includes('chit402-served-body-v1'), false);
    const beforeResponses = servedAttachCallsForTests();
    const houseResponses = await pay(gate.base, 'house-responses', { path: '/v1/responses' });
    assert.equal(houseResponses.headers.get('x-chit-served-salt'), null);
    assert.equal(houseResponses.text.includes('chit402-served-body-v1'), false);
    assert.equal(servedAttachCallsForTests(), beforeResponses + 1);
    const builds = servedBuildsForTests();
    const calls = servedAttachCallsForTests();
    const houseStream = await pay(gate.base, 'house-stream-flag', { stream: true });
    assert.equal(houseStream.status === 200 || houseStream.status === 202, true, houseStream.text.slice(0, 300));
    assert.equal(houseStream.headers.get('x-chit-served-salt'), null);
    assert.equal(houseStream.text.includes('chit402-served-body-v1'), false);
    assert.equal(servedBuildsForTests(), builds);
    assert.equal(servedAttachCallsForTests(), calls + 1);
    assert.equal(acceptServedNoteForTests({ ok: true, replay: true, rebooked: false }), false);
    assert.equal(acceptServedNoteForTests({ ok: true, replay: false, rebooked: true }), false);
    assert.equal(acceptServedNoteForTests({ ok: true, replay: false, rebooked: false }), true);
  } finally {
    await gate.close();
  }
});

test('a 202 hold sends no salt', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    failNextHandlePersistForTests();
    const out = await pay(gate.base, 'hold-202', { extra: { idempotency_key: 'served-hold-1' } });
    assert.equal(out.status, 202, out.text.slice(0, 400));
    assert.equal(out.headers.get('x-chit-served-salt'), null);
  } finally {
    await gate.close();
  }
});

test('a throw after the record is built still returns the paid response without a salt', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true, legacy: true });
  const logs = [];
  const origWarn = logger.warn.bind(logger);
  logger.warn = (obj, msg) => {
    logs.push(`${typeof obj === 'string' ? obj : JSON.stringify(obj)} ${msg || ''}`);
    return origWarn(obj, msg);
  };
  try {
    const once = async (arm, label, payer = PAYER) => {
      logs.length = 0;
      arm();
      const out = await pay(gate.base, label, { payer });
      assert.equal(out.status, 200, `${label} ${out.text.slice(0, 300)}`);
      assert.equal(out.headers.get('x-chit-served-salt'), null);
      const hits = logs.filter((item) => item.includes('served_not_built'));
      assert.equal(hits.length, 1, logs.join('\n'));
      return out;
    };
    const content = await once(() => failNextHouseContentForTests(), 'throw-content');
    assert.equal(payloadOf(content.body.chit402_pending.jws).served, undefined);
    const block = await once(() => failNextServedBlockForTests(), 'throw-block');
    assert.equal(payloadOf(block.body.chit402_pending.jws).served, undefined);
    const draft = await once(() => failNextOutputDraftForTests(), 'throw-draft', OUTSIDER);
    assert.equal(payloadOf(draft.body.xfuel.issuer_signature.jws).output.served, undefined);
    const signed = await once(() => failNextSignedOutputForTests(), 'throw-signed', OUTSIDER);
    assert.equal(payloadOf(signed.body.xfuel.issuer_signature.jws).output.served, undefined);
    assert.equal(JSON.stringify(signed.body).includes('chit402-served-body-v1'), false);
    const legacyGap = await once(() => failNextSaltDiscloseForTests(), 'throw-salt', OUTSIDER);
    const gapServed = payloadOf(legacyGap.body.xfuel.issuer_signature.jws).output.served;
    assert.equal(gapServed.form, 'chit402-served-body-v1');
    assert.match(gapServed.digest, /^[0-9a-f]{64}$/);
    const houseSalt = await once(() => failNextSaltDiscloseForTests(), 'throw-house-salt');
    assert.equal(payloadOf(houseSalt.body.chit402_pending.jws).served, undefined);
    const generic = await once(() => failNextHouseContentForTests(true), 'throw-generic');
    assert.notEqual(generic.body && generic.body.code, 'refund_owed');
    assert.equal(payloadOf(generic.body.chit402_pending.jws).served, undefined);
    assert.equal(servedBookFlagsForTests().servedFault, true);
    assert.equal(servedBookFlagsForTests().servedForLine, false);
    const missed = await once(() => failNextNoteServedForTests(), 'note-miss');
    assert.equal(payloadOf(missed.body.chit402_pending.jws).served, undefined);
    assert.equal(servedBookFlagsForTests().servedFault, true);
  } finally {
    logger.warn = origWarn;
    await gate.close();
  }
});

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

function anchorSession(box, leaf, tag, transferAt = 0) {
  const dir = join(box.root, `anchor-${tag}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const blockHash = createHash('sha256').update(`reorg-${tag}`).digest('hex');
  const logs = [];
  for (let i = 0; i < transferAt; i += 1) {
    logs.push({
      address: `0x${'22'.repeat(20)}`,
      topics: [`0x${'ee'.repeat(32)}`],
      data: '0x',
    });
  }
  logs.push({
    address: leaf.token,
    topics: [TRANSFER, PAD(leaf.from), PAD(leaf.to)],
    data: ethers.toBeHex(leaf.value, 32),
  });
  return {
    dir,
    env: {},
    log() {},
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
            logs,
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

test('a rebook that moves the local log index keeps the served digest', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true, transferAt: 1 });
  try {
    const out = await pay(gate.base, 'rebook-index');
    assert.equal(out.status, 200, out.text.slice(0, 300));
    const salt = out.headers.get('x-chit-served-salt');
    assert.match(salt, /^[0-9a-f]{64}$/);
    const payload = payloadOf(out.body.chit402_pending.jws);
    const content = out.body.choices[0].message.content;
    const model = out.body.model;
    assert.equal(payload.payment.local_log_index, 1);
    assert.equal(digestFrom(salt, houseBinding(payload), model, content), payload.served.digest);
    const first = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, first.paymentRef, (target) => { target.state = 'reorged'; });
    const leaf = paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]);
    await runAnchorTick(anchorSession(box, leaf, 'index-move', 3));
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const next = payloadOf(JSON.parse(row.pendingStatement).jws);
    assert.equal(next.payment.local_log_index, 3);
    assert.equal(next.payment.chain_id, payload.payment.chain_id);
    assert.equal(next.payment.tx_hash, payload.payment.tx_hash);
    assert.equal(next.payment.amount, payload.payment.amount);
    assert.equal(next.payment.pay_to, payload.payment.pay_to);
    assert.equal(next.served.digest, payload.served.digest);
    assert.equal(next.served.served_at, payload.served.served_at);
    assert.equal(digestFrom(salt, houseBinding(next), model, content), next.served.digest);
    assert.notEqual(digestFrom(salt, `${houseBinding(next)}:1`, model, content), next.served.digest);
    assert.notEqual(digestFrom(salt, `${houseBinding(next)}:3`, model, content), next.served.digest);
    const accepted = acceptCoreLine(Uint8Array.from(Buffer.from(row.line, 'hex')));
    assert.equal(accepted.ok, true);
    assert.equal(Number(accepted.payment.localLogIndex), 3);
    assert.equal(Buffer.from(accepted.content.contentDigest).toString('hex'), next.served.digest);
  } finally {
    await gate.close();
  }
});

test('a rebook tick signs one superseding statement and retries a failed one', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'rebook-tick');
    assert.equal(out.status, 200, out.text.slice(0, 300));
    const first = readIntakeLeaves(box.store.dir).leaves[0];
    const ref = first.paymentRef;
    const originalStatement = first.pendingStatement;
    const mark = () => updateLeaf(box.store.dir, ref, (target) => { target.state = 'reorged'; });
    const stored = () => readIntakeLeaves(box.store.dir).leaves[0].pendingStatement;
    const supersedes = (bytes) => payloadOf(JSON.parse(bytes).jws).supersedes;
    mark();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'one'));
    const signed = stored();
    assert.match(supersedes(signed), /^[0-9a-f]{64}$/);
    mark();
    failNextSupersedeForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'two'));
    assert.equal(stored(), signed);
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'three'));
    const retried = stored();
    assert.notEqual(retried, signed);
    assert.match(supersedes(retried), /^[0-9a-f]{64}$/);
    updateLeaf(box.store.dir, ref, (target) => {
      target.state = 'reorged';
      target.pendingStatement = originalStatement;
    });
    const parked = stored();
    const parkedSession = anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'parked');
    parkedSession.rpc.fetchImpl = async () => { throw new Error('rpc down'); };
    await runAnchorTick(parkedSession);
    assert.equal(stored(), parked);
    mark();
    failNextSupersedeForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'backoff-fail'));
    const stalled = stored();
    failNextSupersedeForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'backoff-retry'));
    assert.equal(stored(), stalled);
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'backoff-wait'));
    assert.equal(stored(), stalled);
    setSupersedeClockForTests(() => Date.now() + 60_000);
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'backoff-later'));
    const later = stored();
    assert.notEqual(later, stalled);
    setSupersedeClockForTests(null);
    mark();
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'four'));
    assert.equal(stored(), later);
  } finally {
    setSupersedeClockForTests(null);
    await gate.close();
  }
});

test('a substituted model is the served model and the route stays the catalog route', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    setChatInferenceForTests(() => ({
      content: CONTENT,
      provider: 'openrouter',
      mock: true,
      resolvedModel: 'theta/qwen3',
      raw: { model: 'qwen/qwen3-substituted' },
    }));
    const out = await pay(gate.base, 'substituted');
    assert.equal(out.status, 200, out.text.slice(0, 300));
    const payload = payloadOf(out.body.chit402_pending.jws);
    const salt = out.headers.get('x-chit-served-salt');
    assert.match(salt, /^[0-9a-f]{64}$/);
    assert.equal(out.body.model, 'theta/qwen3');
    assert.equal(payload.served.route, 'theta/qwen3');
    assert.equal(
      digestFrom(salt, houseBinding(payload), out.body.model, CONTENT),
      payload.served.digest,
    );
    assert.notEqual(
      digestFrom(salt, houseBinding(payload), 'qwen/qwen3-substituted', CONTENT),
      payload.served.digest,
    );
  } finally {
    setChatInferenceForTests(null);
    await gate.close();
  }
});

test('a substituted model stream rebuilds from the chunk model', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false, legacy: true });
  try {
    setChatInferenceForTests(() => ({
      content: CONTENT,
      provider: 'openrouter',
      mock: true,
      resolvedModel: 'theta/qwen3',
      raw: { model: 'qwen/qwen3-substituted' },
    }));
    const streamed = await pay(gate.base, 'substituted-stream', { payer: OUTSIDER, stream: true });
    assert.equal(streamed.status, 200, streamed.text.slice(0, 300));
    const salt = streamed.headers.get('x-chit-served-salt');
    assert.match(salt, /^[0-9a-f]{64}$/);
    const assembled = assembledStream(streamed.text);
    assert.equal(assembled.model, 'theta/qwen3');
    assert.equal(assembled.content, CONTENT);
    const claims = payloadOf(assembled.receipt.issuer_signature.jws);
    assert.equal(
      digestFrom(salt, claims.payment.ref, assembled.model, assembled.content),
      claims.output.served.digest,
    );
    assert.notEqual(
      digestFrom(salt, claims.payment.ref, 'qwen/qwen3-substituted', assembled.content),
      claims.output.served.digest,
    );
  } finally {
    setChatInferenceForTests(null);
    await gate.close();
  }
});

test('supersede retry caps the wait, does not give up, and ignores a flag-off null', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'rebook-cap');
    assert.equal(out.status, 200, out.text.slice(0, 300));
    const first = readIntakeLeaves(box.store.dir).leaves[0];
    const ref = first.paymentRef;
    const original = first.pendingStatement;
    updateLeaf(box.store.dir, ref, (target) => { target.state = 'reorged'; });
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'cap-one'));
    const signed = readIntakeLeaves(box.store.dir).leaves[0].pendingStatement;
    assert.notEqual(signed, original);
    const park = (attempts, notBefore) => updateLeaf(box.store.dir, ref, (target) => {
      target.state = 'pending_anchor';
      target.pendingStatement = original;
      target.supersedeAttempts = attempts;
      target.supersedeNotBefore = notBefore;
    });
    const started = 1_700_000_000_000;
    setSupersedeClockForTests(() => started);
    park(30, started - 1);
    failNextSupersedeForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'cap-fail'));
    const capped = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(capped.pendingStatement, original);
    assert.equal(capped.supersedeNotBefore - started, 5 * 60 * 1000);
    park(8, started - 1);
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'cap-sign'));
    const resigned = readIntakeLeaves(box.store.dir).leaves[0].pendingStatement;
    assert.notEqual(resigned, original);
    park(3, started + 10 * 60 * 1000);
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'cap-off'));
    const paused = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(paused.pendingStatement, original);
    assert.equal(Object.hasOwn(paused, 'supersedeAttempts'), false);
    assert.equal(Object.hasOwn(paused, 'supersedeNotBefore'), false);
    const writes = clearSupersedeCallsForTests();
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'cap-off-quiet'));
    const quiet = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(quiet.pendingStatement, original);
    assert.equal(Object.hasOwn(quiet, 'supersedeAttempts'), false);
    assert.equal(clearSupersedeCallsForTests(), writes);
    process.env.PENDING_STATEMENT_ENABLED = 'true';
    loadPendingStatementFlag(process.env);
    await runAnchorTick(anchorSession(box, paymentLeaf(readIntakeLeaves(box.store.dir).leaves[0]), 'cap-on'));
    assert.notEqual(readIntakeLeaves(box.store.dir).leaves[0].pendingStatement, original);
  } finally {
    setSupersedeClockForTests(null);
    process.env.PENDING_STATEMENT_ENABLED = 'true';
    await gate.close();
  }
});
