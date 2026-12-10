/**
 * Pending statement. Local servers, throwaway keys, no production host.
 */
import { createHash, createPublicKey, verify as verifySig } from 'node:crypto';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
import { INTAKE_FILE, readIntakeLeaves, sealIntakeLines, updateLeaf } from '../../chit-store/intake.js';
import { reconcileCommittedIntake } from '../../chit-store/store.js';
import { MAINNET_CHECKPOINT } from '../../chit-sealer/mainnet-pin.js';
import { startLagRpc } from '../../chit-sealer/test/helpers/lag-rpc.mjs';
import { houseIssueCallsForTest, releasedReceipt, resetHouseState, resumeAwaitingHouse, serveHousePending, setV13Runtime, withLock } from '../src/v13-issue.js';
import { wireV13Runtime } from '../src/v13-boot.js';
import { clearChainReaderForTests, setChainReaderForTests, wrapErc6492 } from '../src/x402-chain.js';
import { applyPaidBodyIdempotency, registerOpenAIRoutes, setChatInferenceForTests } from '../src/openai-gateway.js';
import { resetIssuerHistoryStore } from '../src/issuer-history.js';
import { _resetIssuerKey, getIssuerKid, getIssuerPublicKeyJwk } from '../src/issuer-key.js';
import { _setIssuerSignerForTest, createEnvSigner } from '../src/issuer-signer.js';
import {
  DEADLINE_SECONDS,
  PENDING_SCHEMA,
  PENDING_TYP,
  assertDeadlineFloor,
  loadPendingStatementFlag,
  createPendingStatement,
  liveStateWord,
  operatorMarkRefundOwed,
  prepareHousePendingCompletion,
  pendingStatementEnabled,
  resetDeadlineSecondsForTests,
  resetPendingStatementFlagForTests,
  setDeadlineSecondsForNewStatements,
  setRefundClockForTests,
} from '../src/pending-statement.js';
import { failNextStatementStoreForTests } from '../../chit-store/intake.js';
import {
  PAID_CAP_ENTRIES,
  PAID_CAP_PER_PAYER,
  PAID_HANDLE_MESSAGE,
  beginPaidIdempotency,
  failNextHandlePersistForTests,
  failNextPaidPersistsForTests,
  paidIdempotencySlotsForTests,
  rememberPaidFailure,
  rememberPaidHandle,
  reloadPaidIdempotencyForTests,
  resetPaidIdempotencyForTests,
  setPaidIdempotencyClockForTests,
  setPaidIdempotencyLimitsForTests,
  skipNextPaidPersistsForTests,
} from '../src/paid-idempotency.js';
import { clearReplayMemory } from '../src/paid-response-replay.js';
import { challengeStore } from '../src/x402-adapter.js';
import { retireLegacyRows } from '../src/v13-retire.js';
import { anchorStallStatus, intakeStall, legacyUnreleasedEpochs, v13AnchorHealth } from '../src/v13-anchor-scheduler.js';
import { healthIsDegraded, publicHealthBody } from '../src/public-metrics.js';
import { receiptFailureCount } from '../src/receipt-failures.js';
import { getReceiptMerkleTree } from '../src/receipt-merkle.js';
import { issuanceCapHealth } from '../src/issuance-cap.js';
import golden from './fixtures/pending-statement-golden.json' with { type: 'json' };
import flagOffGolden from './fixtures/flag-off-main-golden.json' with { type: 'json' };
import { normalizePaid, relevantHeaders } from './fixtures/normalize-paid-body.mjs';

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
const DUMMY_SECRET = 'dummy-secret-do-not-log';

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
  const dir = mkdtempSync(join(tmpdir(), 'ps-house-'));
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

function paymentHeader(label, payer = PAYER, signature = null) {
  const nonce = `0x${createHash('sha256').update(label).digest('hex')}`;
  const body = {
    x402Version: 1,
    network: 'base',
    payload: {
      signature: signature || `0x${'11'.repeat(65)}`,
      authorization: {
        from: payer, to: PAY_TO, value: AMOUNT, validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 3600), nonce,
      },
    },
    accepted: { asset: USDC },
  };
  return Buffer.from(JSON.stringify(body)).toString('base64');
}

function headerWith(header, { signature = null, value = null } = {}) {
  const body = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  if (signature) body.payload.signature = signature;
  if (value != null) body.payload.authorization.value = value;
  return Buffer.from(JSON.stringify(body)).toString('base64');
}

function assertReplayRefusal(out) {
  assert.equal(out.status, 409, JSON.stringify(out.body));
  const code = out.body && (out.body.code || (out.body.error && out.body.error.code));
  assert.equal(code, 'payment_replayed', JSON.stringify(out.body));
  const text = JSON.stringify(out.body);
  assert.equal(text.includes('pending_id'), false, text);
  assert.equal(text.includes('verify_url'), false, text);
  assert.equal(text.includes('receipt'), false, text);
}

async function bootGateway(box, { flag = false, holdBlock = false } = {}) {
  resetHouseState();
  resetIssuerHistoryStore();
  _resetIssuerKey();
  _setIssuerSignerForTest(null);
  resetDeadlineSecondsForTests();
  setRefundClockForTests(null);
  resetPendingStatementFlagForTests();
  const journalDir = join(box.root, 'journal');
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  chmodSync(journalDir, 0o700);
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = join(journalDir, 'paid.json');
  resetPaidIdempotencyForTests();
  if (flag) process.env.PENDING_STATEMENT_ENABLED = 'true';
  else delete process.env.PENDING_STATEMENT_ENABLED;
  const lag = await startLagRpc({ lag: 450, latest: 1000, salt: 'ps' });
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
  let settles = 0;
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
        if (String(req.url || '').endsWith('/settle')) settles += 1;
        if (!holdBlock && !String(req.url || '').endsWith('/verify')) lag.putReceipt(receiptFor(tx, nonce, lag.latest, payer));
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
    content: DUMMY_SECRET,
    provider: 'test',
    mock: true,
    resolvedModel: 'theta/qwen3',
    raw: {},
  }));
  const app = express();
  app.use(express.json());
  registerOpenAIRoutes(app, {
    rateLimit: (_req, _res, next) => next(),
    authenticate: (_req, _res, next) => next(),
    isAuthorised: () => false,
  });
  app.get('/health', (_req, res) => {
    try {
      const log = getReceiptMerkleTree().bundleStatus();
      const quarantinedCount = Number(log?.quarantined_heads?.count) || 0;
      return res.json(publicHealthBody({
        degraded: healthIsDegraded(log),
        lastAnchoredRoot: log?.last_anchored_root ?? null,
        lastAnchoredTx: log?.last_anchored_tx ?? null,
        quarantinedHeads: quarantinedCount > 0 ? log.quarantined_heads : null,
        anchorLagS: log?.anchor_lag_s ?? 0,
        unanchoredLeaves: log?.unanchored_leaves ?? 0,
        receiptFailures: receiptFailureCount(),
        issuanceCap: issuanceCapHealth(),
        anchorStall: anchorStallStatus(),
        legacyUnreleased: legacyUnreleasedEpochs(),
        v13Anchor: v13AnchorHealth(),
      }));
    } catch {
      return res.status(503).json({ error: 'internal', code: 'health_failed' });
    }
  });
  app.get('/receipt/:taskId', (req, res) => {
    const housePending = serveHousePending({
      receiptId: req.params.taskId,
      paymentHeader: req.get('x-payment') || null,
    });
    if (!housePending) return res.status(404).json({ error: 'not_found' });
    if (housePending.retryAfter != null) res.set('Retry-After', String(housePending.retryAfter));
    return res.status(housePending.status).json(housePending.body);
  });
  const server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    settles: () => settles,
    land(nonce, payer = PAYER) {
      const tx = `0x${createHash('sha256').update(`tx:${nonce}`).digest('hex')}`;
      lag.putReceipt(receiptFor(tx, nonce, lag.latest, payer));
    },
    async close() {
      setV13Runtime(null);
      setChatInferenceForTests(null);
      clearChainReaderForTests();
      Object.assign(config.x402, prev);
      for (const [name, value] of Object.entries(saved)) {
        if (value == null) delete process.env[name];
        else process.env[name] = value;
      }
      await new Promise((resolve) => server.close(resolve));
      await fac.close();
      await lag.close();
      rmSync(box.root, { recursive: true, force: true });
    },
  };
}

async function pay(base, label, { payer = PAYER, key = null, stream = false, header = null, challengeNonce = null, path = '/v1/chat/completions' } = {}) {
  const chat = { model: 'theta/qwen3', messages: [{ role: 'user', content: 'pending' }], max_tokens: 8 };
  if (stream === true) chat.stream = true;
  else if (stream) chat.stream = stream;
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
  if (key) headers['idempotency-key'] = key;
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(chat) });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = {}; }
  return { status: res.status, body, text, headers: res.headers, nonce, payment: headers['x-payment'] };
}

function payloadOf(jws) {
  return JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
}

function headerOf(jws) {
  return JSON.parse(Buffer.from(jws.split('.')[0], 'base64url').toString('utf8'));
}

function signatureHolds(jws) {
  const jwk = getIssuerPublicKeyJwk();
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const [h, p, s] = jws.split('.');
  return verifySig('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
}

test('T1 flag on booked house payment returns 200 with choices and a statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't1');
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.ok(Array.isArray(out.body.choices));
    assert.equal(out.body.choices.length, 1);
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), true);
    assert.equal(Object.hasOwn(out.body, 'xfuel'), false);
    assert.equal(gate.settles(), 1);
    const env = out.body.chit402_pending;
    assert.deepEqual(Object.keys(env), ['schema', 'pending_id', 'state', 'anchor_deadline', 'verify_url', 'jws']);
    assert.equal(env.schema, PENDING_SCHEMA);
    assert.equal(env.state, 'pending_anchor');
    const header = headerOf(env.jws);
    assert.equal(header.typ, 'chit402-pending-anchor+jwt');
    assert.equal(header.typ, PENDING_TYP);
    assert.equal(header.alg, 'ES256');
    const payload = payloadOf(env.jws);
    assert.equal(payload.schema, PENDING_SCHEMA);
    assert.equal(payload.state, 'pending_anchor');
    assert.equal(payload.pending_id, env.pending_id);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const lineBytes = Uint8Array.from(Buffer.from(row.line, 'hex'));
    const hashed = leafHash(lineBytes);
    assert.equal(payload.cs2_leaf_hash, Buffer.from(hashed.hash).toString('hex'));
    const accepted = acceptCoreLine(lineBytes);
    assert.equal(accepted.ok, true);
    assert.equal(payload.payment.amount, accepted.payment.value.toString(10));
    assert.equal(payload.finality, 'pending');
    const blockTime = Number(accepted.payment.blockTime);
    assert.equal(payload.hour_start, Math.floor(blockTime / 3600) * 3600);
    assert.notEqual(Math.floor(blockTime / 3600), Math.ceil(blockTime / 3600));
    assert.equal(payload.anchor_deadline, payload.hour_start + DEADLINE_SECONDS);
    assert.equal(payload.hour_start % 3600, 0);
    for (const key of ['v', 'payload_version', 'task_id', 'receipt_id', 'epoch', 'root', 'anchor_status', 'payment_finality', 'from', 'log_head']) {
      assert.equal(Object.hasOwn(payload, key), false, key);
    }
    assert.equal(Object.hasOwn(payload.payment, 'from'), false);
    assert.equal(row.pendingStatement, JSON.stringify(env));
    assert.equal(signatureHolds(env.jws), true);
  } finally {
    await gate.close();
  }
});

function shot(out) {
  return { status: out.status, headers: relevantHeaders(out.headers), body: normalizePaid(out.body) };
}

function normalizeStream(text) {
  const blocks = [];
  for (const block of String(text).split('\n\n')) {
    if (!block) continue;
    const rows = block.split('\n');
    const event = rows.find((line) => line.startsWith('event: '));
    const data = rows.find((line) => line.startsWith('data: '));
    if (!data) continue;
    if (data === 'data: [DONE]') {
      blocks.push('data: [DONE]');
      continue;
    }
    let json;
    try { json = JSON.parse(data.slice(6)); } catch { blocks.push(data); continue; }
    const line = `data: ${JSON.stringify(normalizePaid(json))}`;
    blocks.push(event ? `${event}\n${line}` : line);
  }
  return `${blocks.join('\n\n')}\n\n`;
}

function streamShot(out) {
  return { status: out.status, headers: relevantHeaders(out.headers), body: normalizeStream(out.text) };
}

test('T26 flag off matches main bytes for the paid paths', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  const got = {};
  try {
    const first = await pay(gate.base, 'house');
    got.house_first = shot(first);
    got.house_replay = shot(await pay(gate.base, 'house', { header: first.payment, challengeNonce: first.nonce }));
    clearReplayMemory();
    const issueCalls = houseIssueCallsForTest();
    got.house_same_header_after_stored = shot(await pay(gate.base, 'house', { header: first.payment, challengeNonce: first.nonce }));
    assert.equal(houseIssueCallsForTest(), issueCalls);
    const keyed = await pay(gate.base, 'keyed', { key: 'same-key' });
    got.keyed_first = shot(keyed);
    got.keyed_same_pending = shot(await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce }));
    got.keyed_replay = shot(await pay(gate.base, 'keyed-new', { key: 'same-key' }));
    const row = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === keyed.body.pending_id);
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'reorged'; });
    got.keyed_same_reorged = shot(await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce }));
    got.keyed_reorged = shot(await pay(gate.base, 'keyed-reorg', { key: 'same-key' }));
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'refund_owed'; });
    got.keyed_same_refund_owed = shot(await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce }));
    got.keyed_refund_owed = shot(await pay(gate.base, 'keyed-refund', { key: 'same-key' }));
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      target.state = 'pending_anchor';
      target.receiptId = 'ab'.repeat(16);
      target.epoch = 1;
    });
    got.keyed_same_released = shot(await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce }));
    got.keyed_released = shot(await pay(gate.base, 'keyed-released', { key: 'same-key' }));
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      target.state = 'pending_anchor';
      target.anchorOverdue = true;
      delete target.receiptId;
      delete target.epoch;
    });
    got.keyed_same_overdue = shot(await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce }));
    got.keyed_anchor_overdue = shot(await pay(gate.base, 'keyed-overdue', { key: 'same-key' }));
    got.responses = shot(await pay(gate.base, 'responses', { path: '/v1/responses' }));
    got.stream = shot(await pay(gate.base, 'stream', { stream: true }));
    got.stream_text = shot(await pay(gate.base, 'stream-text', { stream: 'true' }));
    setChatInferenceForTests(() => ({
      content: ` ${DUMMY_SECRET}`,
      provider: 'test',
      mock: true,
      resolvedModel: 'theta/qwen3',
      raw: {},
    }));
    got.stream_lead = streamShot(await pay(gate.base, 'stream-lead', { payer: OUTSIDER, stream: true }));
    setChatInferenceForTests(() => ({
      content: DUMMY_SECRET,
      provider: 'test',
      mock: true,
      resolvedModel: 'theta/qwen3',
      raw: {},
    }));
    const outsider = await pay(gate.base, 'outsider', { payer: OUTSIDER });
    got.outsider = shot(outsider);
    got.outsider_replay = shot(await pay(gate.base, 'outsider', { payer: OUTSIDER, header: outsider.payment, challengeNonce: outsider.nonce }));
    const pub = await fetch(`${gate.base}/receipt/${first.body.pending_id}`, { headers: { accept: 'application/json' } });
    got.public_get = { status: pub.status, headers: relevantHeaders(pub.headers), body: normalizePaid(await pub.json()) };
    const other = await fetch(`${gate.base}/receipt/${first.body.pending_id}`, {
      headers: { accept: 'application/json', 'x-payment': paymentHeader('other', OUTSIDER) },
    });
    got.public_get_other = { status: other.status, headers: relevantHeaders(other.headers), body: normalizePaid(await other.json()) };
    const held = await fetch(`${gate.base}/receipt/${first.body.pending_id}`, {
      headers: { accept: 'application/json', 'x-payment': first.payment },
    });
    got.holder_get = { status: held.status, headers: relevantHeaders(held.headers), body: normalizePaid(await held.json()) };
    // The golden compares normalizePaid bodies. hour_start above 1e9 becomes 0 there.
    const committed = box.store.commitEpoch({
      epoch: 1,
      hourStart: 1_699_999_200,
      size: 1,
      root: 'ab'.repeat(32),
      stateRoot: 'cd'.repeat(32),
      chainId: '8453',
      contract: PAY_TO,
      checkpoint: MAINNET_CHECKPOINT,
      receipts: [],
    });
    assert.equal(committed.ok, true, committed.reason);
    intakeStall({
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => 1_700_000_000, store: box.store, state: { commits: [{ epoch: 1 }] } },
    });
    const health = await fetch(`${gate.base}/health`);
    got.health = { status: health.status, headers: relevantHeaders(health.headers), body: normalizePaid(await health.json()) };
    assert.equal(gate.settles() > 0, true);
  } finally {
    await gate.close();
  }
  const capBox = freshBox();
  const cap = await bootGateway(capBox, { flag: false });
  try {
    setPaidIdempotencyLimitsForTests({ maxPerPayer: 1 });
    got.cap_first = shot(await pay(cap.base, 'cap-a', { key: 'cap-1' }));
    got.cap_503 = shot(await pay(cap.base, 'cap-b', { key: 'cap-2' }));
  } finally {
    setPaidIdempotencyLimitsForTests(null);
    await cap.close();
  }
  const totalBox = freshBox();
  const total = await bootGateway(totalBox, { flag: false });
  try {
    setPaidIdempotencyLimitsForTests({ maxEntries: 1 });
    got.cap_total_first = shot(await pay(total.base, 'total-a', { key: 'total-1' }));
    got.cap_total = shot(await pay(total.base, 'total-b', { key: 'total-2', payer: OUTSIDER }));
  } finally {
    setPaidIdempotencyLimitsForTests(null);
    await total.close();
  }
  assert.deepStrictEqual(Object.keys(got).sort(), Object.keys(flagOffGolden.cases).sort());
  for (const name of Object.keys(flagOffGolden.cases)) {
    assert.equal(JSON.stringify(got[name]), JSON.stringify(flagOffGolden.cases[name]), name);
  }
  assert.deepStrictEqual(Object.keys(got.health.body.v13_anchor), [
    'epoch', 'hour_start', 'size', 'released', 'pending_leaves',
  ]);
});

test('T2 flipping a signed field breaks the statement signature', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't2');
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const jws = out.body.chit402_pending.jws;
    assert.equal(signatureHolds(jws), true);
    const [h, p, s] = jws.split('.');
    const payload = payloadOf(jws);
    for (const field of ['state', 'anchor_deadline', 'cs2_leaf_hash']) {
      const flipped = { ...payload, [field]: field === 'state' ? 'released' : (field === 'anchor_deadline' ? payload.anchor_deadline + 1 : `${'ab'.repeat(32)}`) };
      const next = Buffer.from(JSON.stringify(flipped)).toString('base64url');
      assert.equal(signatureHolds(`${h}.${next}.${s}`), false, field);
    }
    void p;
  } finally {
    await gate.close();
  }
});

test('T18 persist failure returns the 202 hold and settle count stays 1', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    failNextStatementStoreForTests();
    const out = await pay(gate.base, 't18');
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.code, 'pending_anchor');
    assert.equal(out.body.retryable, false);
    assert.equal(gate.settles(), 1);
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), false);
  } finally {
    await gate.close();
  }
});

test('T8 a keyed new authorization after the pending 200 is 409 and does not settle again', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const first = await pay(gate.base, 't8a', { key: 'key-t8' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(gate.settles(), 1);
    const second = await pay(gate.base, 't8b', { key: 'key-t8' });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.code, 'payment_outcome_held');
    assert.equal(second.body.retryable, false);
    assert.equal(second.body.paid, true);
    assert.equal(second.headers.get('x-should-retry'), 'false');
    assert.equal(second.body.pending_id, first.body.chit402_pending.pending_id);
    assert.equal(second.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(second.body, 'choices'), false);
    assert.equal(Object.hasOwn(second.body, 'chit402_pending'), false);
    assert.equal(JSON.stringify(second.body).toLowerCase().includes(PAYER.slice(2).toLowerCase()), false);
    assert.equal(gate.settles(), 1);
  } finally {
    await gate.close();
  }
});

test('T9 the same header replays the same bytes and a fresh authorization is 409', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const first = await pay(gate.base, 't9a', { key: 'key-t9' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const same = await pay(gate.base, 't9a', {
      key: 'key-t9', header: first.payment, challengeNonce: first.nonce,
    });
    assert.equal(same.status, 200);
    assert.equal(same.text, first.text);
    assert.equal(gate.settles(), 1);
    const fresh = await pay(gate.base, 't9b', { key: 'key-t9' });
    assert.equal(fresh.status, 409, JSON.stringify(fresh.body));
    assert.equal(fresh.body.code, 'payment_outcome_held');
    assert.equal(gate.settles(), 1);
    const other = await pay(gate.base, 't9c', { key: 'key-t9-new' });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.equal(gate.settles(), 2);
    assert.notEqual(other.body.chit402_pending.pending_id, first.body.chit402_pending.pending_id);
  } finally {
    await gate.close();
  }
});

test('T11 a non-enrolled wallet keeps the golden completion shape', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't11', { payer: OUTSIDER });
    assert.equal(out.status, golden.outsider.status);
    assert.deepEqual(Object.keys(out.body).sort(), golden.outsider.keys);
    assert.equal(out.body.xfuel.schema, golden.outsider.schema);
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), false);
    assert.deepEqual(Object.keys(out.body.xfuel).sort(), golden.outsider.xfuel_keys);
  } finally {
    await gate.close();
  }
});

test('T12 no-header GET keeps the four public keys', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't12');
    assert.equal(out.status, 200);
    const id = out.body.chit402_pending.pending_id;
    const pub = await fetch(`${gate.base}/receipt/${id}`, { headers: { accept: 'application/json' } });
    const body = await pub.json();
    assert.equal(pub.status, 202);
    assert.deepEqual(Object.keys(body).sort(), golden.no_header_get.keys);
    assert.equal(body.state, 'pending_anchor');
    assert.equal(body.stage, 'awaiting_finality');
    assert.equal(JSON.stringify(body).includes(DUMMY_SECRET), false);
    assert.equal(JSON.stringify(body).includes('chit402_pending'), false);
    const holder = await fetch(`${gate.base}/receipt/${id}`, {
      headers: { accept: 'application/json', 'x-payment': out.payment },
    });
    const held = await holder.json();
    assert.equal(holder.status, 202);
    assert.equal(held.chit402_pending.jws, out.body.chit402_pending.jws);
    const other = await fetch(`${gate.base}/receipt/${id}`, {
      headers: { accept: 'application/json', 'x-payment': paymentHeader('other', OUTSIDER) },
    });
    const denied = await other.json();
    assert.equal(Object.hasOwn(denied, 'chit402_pending'), false);
  } finally {
    await gate.close();
  }
});

test('T30 a stream stays on the 202 hold and a2a carries the statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const streamed = await pay(gate.base, 't30s', { stream: true });
    assert.equal(streamed.status, 202, JSON.stringify(streamed.body));
    assert.equal(streamed.body.code, 'pending_anchor');
    assert.equal(Object.hasOwn(streamed.body, 'chit402_pending'), false);
    const asText = await pay(gate.base, 't30t', { stream: 'true' });
    assert.equal(asText.status, 202, JSON.stringify(asText.body));
    assert.equal(asText.body.code, 'pending_anchor');
    assert.equal(Object.hasOwn(asText.body, 'choices'), false);
    assert.equal(String(asText.headers.get('content-type') || '').includes('text/event-stream'), false);
    const a2a = await pay(gate.base, 't30a', { path: '/a2a-message' });
    assert.equal(a2a.status, 200, JSON.stringify(a2a.body));
    assert.equal(a2a.body.object, 'chat.completion');
    assert.equal(Object.hasOwn(a2a.body, 'chit402_pending'), true);
    assert.equal(gate.settles(), 3);
  } finally {
    await gate.close();
  }
});

test('T7 a second contact does not replace the stored statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  const real = createEnvSigner();
  let signs = 0;
  _setIssuerSignerForTest({
    ...real,
    sign(buf, opts) {
      const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
      let typ = '';
      try { typ = JSON.parse(Buffer.from(text.split('.')[0], 'base64url').toString('utf8')).typ; } catch { typ = ''; }
      if (typ === 'chit402-pending-anchor+jwt') signs += 1;
      return real.sign(buf, opts);
    },
  });
  try {
    const first = await pay(gate.base, 't7');
    assert.equal(first.status, 200);
    assert.equal(signs, 1);
    const stored = readIntakeLeaves(box.store.dir).leaves[0].pendingStatement;
    clearReplayMemory();
    const again = await pay(gate.base, 't7', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(again.status, 202);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].pendingStatement, stored);
    assert.equal(signs, 1);
    assert.equal(gate.settles(), 1);
  } finally {
    _setIssuerSignerForTest(null);
    await gate.close();
  }
});

test('T14 the released receipt keeps the golden 18 keys', () => {
  const released = releasedReceipt({
    epochs: { get: () => ({ released: true, epoch: 1, hourStart: 0, size: 1, root: 'ab', stateRoot: 'cd' }) },
    receipts: { get: () => ({
      id: 'r', bookId: 'b', index: 0, line: 'ee', proof: [], epochProof: [], paymentProof: [],
      saltedBook: 's', slotKey: 'k', slotValue: 'v', slotProof: [],
    }) },
  }, { receiptId: 'r', epoch: 1 });
  assert.deepEqual(Object.keys(released), golden.released_v13_keys);
  assert.equal(Object.hasOwn(released, 'chit402_pending'), false);
});

test('T16 read handlers do not sign and two holder reads match', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't16');
    const id = out.body.chit402_pending.pending_id;
    const headers = { accept: 'application/json', 'x-payment': out.payment };
    const a = await (await fetch(`${gate.base}/receipt/${id}`, { headers })).json();
    const b = await (await fetch(`${gate.base}/receipt/${id}`, { headers })).json();
    assert.equal(a.chit402_pending.jws, b.chit402_pending.jws);
    assert.equal(a.chit402_pending.jws, out.body.chit402_pending.jws);
  } finally {
    await gate.close();
  }
  const src = readFileSync(new URL('../src/v13-issue.js', import.meta.url), 'utf8');
  const start = src.indexOf('export function serveHousePending');
  const end = src.indexOf('export function pendingOpen');
  const body = src.slice(start, end);
  assert.equal(body.includes('signJwsAsync'), false);
  assert.equal(body.includes('createPendingStatement'), false);
  assert.equal(body.includes('signPendingEnvelope'), false);
});

test('T17 the journal stores the handle and not the completion', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't17', { key: 'key-t17' });
    assert.equal(out.status, 200);
    const file = process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('choices'), false);
    assert.equal(text.includes('"status":200'), false);
    assert.equal(text.includes(DUMMY_SECRET), false);
    const parsed = JSON.parse(text);
    const slot = parsed.slots.map((row) => row[1]).find((item) => item.outcome && item.outcome.kind === 'handle');
    assert.deepEqual(Object.keys(slot.outcome.body).sort(), ['payment_ref', 'pending_id', 'verify_url']);
    const req = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'idempotency-key': 'fat-key', 'x-payment': paymentHeader('fat') },
      body: { model: 'theta/qwen3', messages: [{ role: 'user', content: 'x' }] },
    };
    assert.equal(beginPaidIdempotency(req), null);
    const fat = { code: 'inference_failed', payment_ref: `base:0x${'ab'.repeat(32)}`, choices: [{ content: 'z'.repeat(9000) }], error: { code: 'inference_failed', message: 'z' } };
    assert.equal(rememberPaidFailure(req, { status: 200, body: fat }), false);
    assert.equal(readFileSync(file, 'utf8').includes('"status":200'), false);
  } finally {
    await gate.close();
  }
});

test('T18b a throwing signer returns the 202 hold', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const kid = getIssuerKid();
    const challenge = await fetch(`${gate.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'theta/qwen3', messages: [{ role: 'user', content: 'pending' }], max_tokens: 8 }),
    });
    const nonce = (await challenge.json()).accepts?.[0]?.extra?.nonce;
    const real = createEnvSigner();
    _setIssuerSignerForTest({ ...real, kid, async sign() { throw new Error('sign refused'); } });
    const out = await pay(gate.base, 't18b', { key: 'key-t18b', challengeNonce: nonce });
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.code, 'pending_anchor');
    assert.equal(out.body.retryable, false);
    assert.equal(gate.settles(), 1);
    _setIssuerSignerForTest(null);
    const again = await pay(gate.base, 't18b2', { key: 'key-t18b' });
    assert.equal(again.status, 202);
    assert.equal(gate.settles(), 1);
  } finally {
    _setIssuerSignerForTest(null);
    await gate.close();
  }
});

test('T18c a hung signer returns the 202 hold', { timeout: 10000 }, async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const kid = getIssuerKid();
    const challenge = await fetch(`${gate.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'theta/qwen3', messages: [{ role: 'user', content: 'pending' }], max_tokens: 8 }),
    });
    const nonce = (await challenge.json()).accepts?.[0]?.extra?.nonce;
    const real = createEnvSigner();
    _setIssuerSignerForTest({
      ...real,
      kid,
      sign(buf, opts) {
        const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
        const headerPart = text.split('.')[0] || '';
        let typ = '';
        try { typ = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')).typ; } catch { typ = ''; }
        if (typ === 'chit402-pending-anchor+jwt') return new Promise(() => {});
        return real.sign(buf, opts);
      },
    });
    const out = await pay(gate.base, 't18c', { challengeNonce: nonce });
    assert.equal(out.status, 202);
    assert.equal(out.body.code, 'pending_anchor');
    assert.equal(out.body.retryable, false);
    assert.equal(gate.settles(), 1);
  } finally {
    _setIssuerSignerForTest(null);
    await gate.close();
  }
});

function flagOverdue(box) {
  const leaves = readIntakeLeaves(box.store.dir).leaves;
  const row = leaves[leaves.length - 1];
  const deadline = payloadOf(JSON.parse(row.pendingStatement).jws).anchor_deadline;
  intakeStall({
    dir: box.root,
    env: process.env,
    log: () => {},
    sealer: { clock: () => deadline + 1, store: box.store, state: { commits: [] } },
  });
}

test('T19 a refund_owed row is not sealed and a committed receipt is not refunded', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't19');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const deadline = payloadOf(JSON.parse(row.pendingStatement).jws).anchor_deadline;
    setRefundClockForTests(() => deadline);
    const atDeadline = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(atDeadline.ok, false);
    setRefundClockForTests(() => deadline - 1);
    const early = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(early.ok, false);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].state, 'pending_anchor');
    flagOverdue(box);
    const marked = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(marked.ok, true);
    const sealed = sealIntakeLines(box.store.dir, [{ paymentRef: row.paymentRef, receiptId: 'ab'.repeat(16), epoch: 1 }]);
    assert.equal(sealed.sealed, 0);
    const after = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(after.state, 'refund_owed');
    assert.equal(after.receiptId, null);
    const booked = await pay(gate.base, 't19b');
    assert.equal(booked.status, 200);
    const second = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === booked.body.chit402_pending.pending_id);
    const committed = box.store.commitEpoch({
      epoch: 1,
      hourStart: 0,
      size: 128,
      root: 'ab'.repeat(32),
      stateRoot: 'cd'.repeat(32),
      chainId: '8453',
      contract: PAY_TO,
      checkpoint: MAINNET_CHECKPOINT,
      receipts: [{
        id: 'cd'.repeat(16),
        bookId: box.book.id,
        epoch: 1,
        index: 0,
        line: second.line,
        proof: ['ef'.repeat(32)],
      }],
    });
    assert.equal(committed.ok, true, committed.reason);
    const secondDeadline = payloadOf(JSON.parse(second.pendingStatement).jws).anchor_deadline;
    setRefundClockForTests(() => secondDeadline + 1);
    flagOverdue(box);
    const refused = await operatorMarkRefundOwed(box.store.dir, second.paymentRef);
    assert.equal(refused.ok, false);
    const parked = readIntakeLeaves(box.store.dir).leaves.find((item) => item.paymentRef === second.paymentRef);
    assert.equal(parked.state, 'pending_anchor');
    assert.equal(parked.receiptId, null);
    reconcileCommittedIntake(box.store);
    const sealedRow = readIntakeLeaves(box.store.dir).leaves.find((item) => item.paymentRef === second.paymentRef);
    assert.equal(typeof sealedRow.receiptId, 'string');
    assert.notEqual(sealedRow.state, 'refund_owed');
    const still = await operatorMarkRefundOwed(box.store.dir, second.paymentRef);
    assert.equal(still.ok, false);
    const later = await pay(gate.base, 't19c');
    assert.equal(later.status, 200);
    const third = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === later.body.chit402_pending.pending_id);
    const thirdDeadline = payloadOf(JSON.parse(third.pendingStatement).jws).anchor_deadline;
    setRefundClockForTests(() => thirdDeadline + 1);
    const byDeadline = await operatorMarkRefundOwed(box.store.dir, third.paymentRef);
    assert.equal(byDeadline.ok, true);
    assert.equal(readIntakeLeaves(box.store.dir).leaves.find((item) => item.paymentRef === third.paymentRef).state, 'refund_owed');
  } finally {
    await gate.close();
  }
});

test('T20 retire skips a row that has a statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't20');
    assert.equal(out.status, 200);
    const before = readIntakeLeaves(box.store.dir).leaves[0].state;
    await retireLegacyRows({
      dir: box.store.dir,
      lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' }, meta: {} }, ledgerRow: null }),
    });
    const after = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(before, 'pending_anchor');
    assert.equal(after.state, 'pending_anchor');
    assert.equal(typeof after.pendingStatement, 'string');
  } finally {
    await gate.close();
  }
});

test('T23 awaiting a block stays 202 and the OpenAPI text names the statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true, holdBlock: true });
  try {
    const out = await pay(gate.base, 't23');
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), false);
  } finally {
    await gate.close();
  }
  const { buildOpenApiSpec } = await import('../src/x402-discovery.js');
  resetPendingStatementFlagForTests();
  delete process.env.PENDING_STATEMENT_ENABLED;
  loadPendingStatementFlag({});
  const off = JSON.stringify(buildOpenApiSpec('http://127.0.0.1'));
  assert.equal(off.includes('chit402_pending'), false);
  assert.equal(off.includes('anchor_overdue'), false);
  resetPendingStatementFlagForTests();
  loadPendingStatementFlag({ PENDING_STATEMENT_ENABLED: 'true' });
  const on = JSON.stringify(buildOpenApiSpec('http://127.0.0.1'));
  assert.equal(on.includes('chit402_pending'), true);
  assert.equal(on.includes('anchor_overdue'), true);
  assert.equal(on.includes('PENDING_STATEMENT_ENABLED'), true);
  assert.notEqual(on, off);
  delete process.env.PENDING_STATEMENT_ENABLED;
  resetPendingStatementFlagForTests();
});

test('T27 the handle is on disk before the 200 leaves and a failed handle write still holds the slot', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  const orig = http.ServerResponse.prototype.end;
  http.ServerResponse.prototype.end = function patched(chunk, ...rest) {
    const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    if (raw.includes('chit402_pending')) {
      const text = readFileSync(process.env.CHIT_PAID_IDEMPOTENCY_FILE, 'utf8');
      assert.equal(text.includes('"kind":"handle"'), true);
    }
    return orig.call(this, chunk, ...rest);
  };
  try {
    const out = await pay(gate.base, 't27a', { key: 'key-t27' });
    assert.equal(out.status, 200);
  } finally {
    http.ServerResponse.prototype.end = orig;
  }
  failNextHandlePersistForTests();
  try {
    const out = await pay(gate.base, 't27b', { key: 'key-t27b' });
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.code, 'pending_anchor');
    assert.equal(gate.settles(), 2);
    const slots = paidIdempotencySlotsForTests();
    assert.equal(slots.length >= 1, true);
    const fresh = await pay(gate.base, 't27c', { key: 'key-t27b' });
    assert.equal(fresh.status, 202, JSON.stringify(fresh.body));
    assert.equal(fresh.body.code, 'pending_anchor');
    assert.equal(gate.settles(), 2);
  } finally {
    await gate.close();
  }
});

test('T28 the handle file is mode 0600 and a corrupt journal refuses keyed calls', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't28', { key: 'key-t28' });
    assert.equal(out.status, 200);
    const file = process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(file, '..')).mode & 0o777, 0o700);
    writeFileSync(file, '{');
    const { reloadPaidIdempotencyForTests } = await import('../src/paid-idempotency.js');
    reloadPaidIdempotencyForTests();
    const refused = await pay(gate.base, 't28b', { key: 'key-t28b' });
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'idempotency_unavailable');
    assert.equal(gate.settles(), 1);
  } finally {
    await gate.close();
  }
});

test('T29 an invalid flag refuses boot and does not print the value', () => {
  resetPendingStatementFlagForTests();
  const bad = 'not-a-boolean';
  assert.throws(() => loadPendingStatementFlag({ PENDING_STATEMENT_ENABLED: bad }), (err) => {
    assert.equal(err.code, 'pending_statement_flag_invalid');
    assert.equal(String(err.message).includes('PENDING_STATEMENT_ENABLED'), true);
    assert.equal(String(err.message).includes(bad), false);
    return true;
  });
  resetPendingStatementFlagForTests();
});

test('T31 the 17th keyed slot is refused before settle', async () => {
  assert.equal(PAID_CAP_PER_PAYER, 16);
  assert.equal(PAID_CAP_ENTRIES, 256);
  const capDir = mkdtempSync(join(tmpdir(), 'ps-cap-'));
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = join(capDir, 'paid.json');
  resetPendingStatementFlagForTests();
  delete process.env.PENDING_STATEMENT_ENABLED;
  loadPendingStatementFlag({});
  resetPaidIdempotencyForTests();
  const offHeader = paymentHeader('cap-off');
  for (let i = 0; i < 16; i += 1) {
    assert.equal(beginPaidIdempotency({
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'idempotency-key': `off-${i}`, 'x-payment': offHeader },
      body: { n: i },
    }), null, String(i));
  }
  const offFull = beginPaidIdempotency({
    method: 'POST', path: '/v1/chat/completions',
    headers: { 'idempotency-key': 'off-16', 'x-payment': offHeader },
    body: { n: 16 },
  });
  assert.equal(offFull.status, 503);
  assert.equal(offFull.body.error.message, 'Idempotency store is full. Do not pay again for a key that already settled.');
  resetPaidIdempotencyForTests();
  resetPendingStatementFlagForTests();
  loadPendingStatementFlag({ PENDING_STATEMENT_ENABLED: 'true' });
  const payerHeader = paymentHeader('cap');
  for (let i = 0; i < 16; i += 1) {
    const req = {
      method: 'POST', path: '/v1/chat/completions',
      headers: { 'idempotency-key': `cap-${i}`, 'x-payment': payerHeader },
      body: { n: i },
    };
    assert.equal(beginPaidIdempotency(req), null, String(i));
  }
  const overflow = beginPaidIdempotency({
    method: 'POST', path: '/v1/chat/completions',
    headers: { 'idempotency-key': 'cap-16', 'x-payment': payerHeader },
    body: { n: 16 },
  });
  assert.equal(overflow.status, 503);
  assert.equal(overflow.body.code, 'idempotency_unavailable');
  assert.equal(overflow.body.error.message.includes('16'), true);
  assert.equal(overflow.body.error.message.includes('24 hours'), true);
  assert.equal(overflow.body.error.message.includes('not charged'), true);
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    setPaidIdempotencyLimitsForTests({ maxPerPayer: 1 });
    const first = await pay(gate.base, 't31a', { key: 'cap-http' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await pay(gate.base, 't31b', { key: 'cap-http-2' });
    assert.equal(second.status, 503, JSON.stringify(second.body));
    assert.equal(second.body.error.message.includes('1 paid call'), true);
    assert.equal(second.body.error.message.includes('1 paid calls'), false);
    assert.equal(second.body.error.message.includes('not charged'), true);
    assert.equal(gate.settles(), 1);
  } finally {
    setPaidIdempotencyLimitsForTests(null);
    await gate.close();
  }
});

test('T32 and T34 the watcher uses the stored deadline and still runs with the flag off', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  let row;
  try {
    const out = await pay(gate.base, 't32');
    assert.equal(out.status, 200);
    row = readIntakeLeaves(box.store.dir).leaves[0];
    const deadline = payloadOf(out.body.chit402_pending.jws).anchor_deadline;
    setDeadlineSecondsForNewStatements(DEADLINE_SECONDS + 3600);
    const session = {
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => deadline - 10, store: box.store, state: { commits: [] } },
    };
    intakeStall(session);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, undefined);
    session.sealer.clock = () => deadline + 1;
    intakeStall(session);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, true);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].state, 'pending_anchor');
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    loadPendingStatementFlag(process.env);
    await retireLegacyRows({
      dir: box.store.dir,
      lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' }, meta: {} }, ledgerRow: null }),
    });
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].state, 'pending_anchor');
  } finally {
    resetDeadlineSecondsForTests();
    await gate.close();
  }
  void row;
});

test('T24 a keyed replay after overdue or refund_owed keeps the handle and the live word', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't24', { key: 'key-t24' });
    assert.equal(out.status, 200);
    const deadline = payloadOf(out.body.chit402_pending.jws).anchor_deadline;
    intakeStall({
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => deadline + 1, store: box.store, state: { commits: [] } },
    });
    const overdue = await pay(gate.base, 't24b', { key: 'key-t24' });
    assert.equal(overdue.status, 409);
    assert.equal(overdue.body.state, 'anchor_overdue');
    assert.equal(overdue.body.code, 'payment_outcome_held');
    assert.equal(Object.hasOwn(overdue.body, 'choices'), false);
    assert.equal(Object.hasOwn(overdue.body, 'chit402_pending'), false);
    const second = await pay(gate.base, 't24c', { key: 'key-t24c' });
    assert.equal(second.status, 200);
    flagOverdue(box);
    const row = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === second.body.chit402_pending.pending_id);
    const marked = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(marked.ok, true);
    const owed = await pay(gate.base, 't24d', { key: 'key-t24c' });
    assert.equal(owed.status, 409);
    assert.equal(owed.body.state, 'refund_owed');
    assert.equal(Object.hasOwn(owed.body, 'choices'), false);
    assert.equal(gate.settles(), 2);
  } finally {
    await gate.close();
  }
});

test('T13 the statement is refused by the receipt, tree-head, public, and x402 slots', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const jwsMod = require('../../../packages/verify/dist/jws.js');
  const pub = require('../../../packages/verify/dist/public-attestation.js');
  const { signJwsAsync } = await import('../src/issuer-key.js');
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 't13');
    assert.equal(out.status, 200);
    const compact = out.body.chit402_pending.jws;
    const jwk = getIssuerPublicKeyJwk();
    for (const slot of ['receipt', 'treeHead', 'x402Receipt']) {
      const checked = jwsMod.verifyIssuerJws(compact, jwk, { expectTyp: jwsMod.ISSUER_JWS_TYP[slot] });
      assert.equal(checked.valid, false);
      assert.equal(checked.reason, 'typ_mismatch');
    }
    const parsed = pub.parsePublicAttestation(compact);
    assert.equal(parsed.ok, false);
    assert.equal(String(parsed.detail || parsed.reason || '').includes('typ'), true);
    const payload = payloadOf(compact);
    const jwt = await signJwsAsync(payload, { typ: 'JWT', kid: getIssuerKid(), jku: null, capKind: null });
    for (const slot of ['treeHead', 'x402Receipt']) {
      const checked = jwsMod.verifyIssuerJws(jwt.jws, jwk, { expectTyp: jwsMod.ISSUER_JWS_TYP[slot] });
      assert.equal(checked.reason, 'typ_mismatch');
    }
    const jwtPublic = pub.parsePublicAttestation(jwt.jws);
    assert.equal(jwtPublic.ok, false);
    const asReceipt = jwsMod.verifyIssuerJws(jwt.jws, jwk, { expectTyp: jwsMod.ISSUER_JWS_TYP.receipt });
    if (asReceipt.valid === true) {
      assert.equal(asReceipt.payload.schema, PENDING_SCHEMA);
      assert.equal(asReceipt.payload.schema === 'chit402.receipt.v5', false);
    } else {
      assert.equal(asReceipt.valid, false);
    }
  } finally {
    await gate.close();
  }
});

test('T2b the deadline floor refuses 7199', () => {
  assert.throws(() => assertDeadlineFloor(7199), (err) => err.code === 'pending_statement_deadline_floor');
  assert.equal(assertDeadlineFloor(DEADLINE_SECONDS), undefined);
});

test('T8 message names the issued completion', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const header = paymentHeader('msg-a');
    const nonce = JSON.parse(Buffer.from(header, 'base64').toString('utf8')).payload.authorization.nonce;
    const first = await pay(gate.base, 'msg-a', { key: 'key-msg', header });
    assert.equal(first.status, 200);
    const second = await pay(gate.base, 'msg-b', { key: 'key-msg' });
    assert.equal(second.body.message, PAID_HANDLE_MESSAGE);
    assert.equal(second.body.message.includes('Do not pay again'), true);
    assert.equal(second.body.message.includes('Fetch the statement from verify_url with the original payment header.'), true);
    assert.equal(second.body.message.includes('cannot be sent'), false);
    assert.equal(second.body.message.includes('cannot be resent'), false);
    assert.equal(second.body.message.includes('Payment may already have moved'), false);
    assert.equal(second.body.authorization_nonce, nonce);
  } finally {
    await gate.close();
  }
});

test('R9 the watcher uses a deadline mutated after signing', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'r9');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const original = payloadOf(out.body.chit402_pending.jws).anchor_deadline;
    const mutated = original - 5000;
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      const env = JSON.parse(target.pendingStatement);
      const [h, p, s] = env.jws.split('.');
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      payload.anchor_deadline = mutated;
      env.jws = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${s}`;
      target.pendingStatement = JSON.stringify(env);
    });
    setDeadlineSecondsForNewStatements(DEADLINE_SECONDS + 7200);
    const session = {
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => mutated, store: box.store, state: { commits: [] } },
    };
    intakeStall(session);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, undefined);
    session.sealer.clock = () => mutated + 1;
    intakeStall(session);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, true);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].state, 'pending_anchor');
  } finally {
    resetDeadlineSecondsForTests();
    await gate.close();
  }
});

test('R10 the watcher does not flag when now equals the stored deadline', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'r10');
    assert.equal(out.status, 200);
    const deadline = payloadOf(out.body.chit402_pending.jws).anchor_deadline;
    const session = {
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => deadline, store: box.store, state: { commits: [] } },
    };
    intakeStall(session);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, undefined);
    session.sealer.clock = () => deadline + 1;
    intakeStall(session);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, true);
  } finally {
    await gate.close();
  }
});

test('R11 and R13 the flag is read once at boot', async () => {
  const offBox = freshBox();
  const off = await bootGateway(offBox, { flag: false });
  process.env.PENDING_STATEMENT_ENABLED = 'not-a-boolean';
  try {
    const out = await pay(off.base, 'r11');
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), false);
  } finally {
    delete process.env.PENDING_STATEMENT_ENABLED;
    await off.close();
  }
  const onBox = freshBox();
  const on = await bootGateway(onBox, { flag: true });
  delete process.env.PENDING_STATEMENT_ENABLED;
  try {
    const out = await pay(on.base, 'r13');
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), true);
  } finally {
    await on.close();
  }
});

test('R21 a real handle persist failure returns the 202 hold', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    skipNextPaidPersistsForTests(1);
    failNextPaidPersistsForTests(1);
    const out = await pay(gate.base, 'r21', { key: 'key-r21' });
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.code, 'pending_anchor');
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), false);
    assert.equal(gate.settles(), 1);
    const again = await pay(gate.base, 'r21b', { key: 'key-r21' });
    assert.equal(again.status, 202, JSON.stringify(again.body));
    assert.equal(again.body.code, 'pending_anchor');
    assert.equal(gate.settles(), 1);
  } finally {
    await gate.close();
  }
});

test('F4 a bad flag refuses route boot and a paid read does not throw', () => {
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'sometimes';
  assert.equal(pendingStatementEnabled(), false);
  assert.throws(
    () => loadPendingStatementFlag(process.env),
    (err) => err.code === 'pending_statement_flag_invalid' && !String(err.message).includes('sometimes'),
  );
  resetPendingStatementFlagForTests();
  assert.throws(() => registerOpenAIRoutes({
    use() {},
    get() {},
    post() {},
  }, {
    rateLimit: (_req, _res, next) => next(),
    authenticate: (_req, _res, next) => next(),
    isAuthorised: () => false,
  }), (err) => err.code === 'pending_statement_flag_invalid');
  assert.equal(pendingStatementEnabled(), false);
  delete process.env.PENDING_STATEMENT_ENABLED;
  resetPendingStatementFlagForTests();
});

test('F3 unset, empty, and false stay off', () => {
  for (const value of ['false', '']) {
    resetPendingStatementFlagForTests();
    process.env.PENDING_STATEMENT_ENABLED = value;
    assert.equal(loadPendingStatementFlag(process.env), false, value);
    assert.equal(pendingStatementEnabled(), false);
  }
  resetPendingStatementFlagForTests();
  delete process.env.PENDING_STATEMENT_ENABLED;
  assert.equal(loadPendingStatementFlag(process.env), false);
  delete process.env.PENDING_STATEMENT_ENABLED;
  resetPendingStatementFlagForTests();
});

test('S4 and J9 a reorged row stays reorged and a stored reorged word is not overwritten', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const first = await pay(gate.base, 's4', { key: 'key-s4', stream: true });
    assert.equal(first.status, 202);
    assert.equal(first.body.state, 'pending_anchor');
    const row = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === first.body.pending_id);
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'reorged'; });
    const live = await pay(gate.base, 's4b', { key: 'key-s4', stream: true });
    assert.equal(live.status, 202);
    assert.equal(live.body.state, 'reorged');
    assert.equal(live.body.code, 'pending_anchor');
    const held = await fetch(`${gate.base}/receipt/${first.body.pending_id}`, {
      headers: { accept: 'application/json', 'x-payment': first.payment },
    });
    const heldBody = await held.json();
    assert.equal(heldBody.state, 'reorged');
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'pending_anchor'; });
    const file = process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    let patched = false;
    for (const slot of parsed.slots) {
      if (slot[1]?.outcome?.body && slot[1].outcome.status === 202) {
        slot[1].outcome.body.state = 'reorged';
        patched = true;
      }
    }
    assert.equal(patched, true);
    writeFileSync(file, JSON.stringify(parsed), { mode: 0o600 });
    reloadPaidIdempotencyForTests();
    const kept = await pay(gate.base, 's4c', { key: 'key-s4', stream: true });
    assert.equal(kept.status, 202);
    assert.equal(kept.body.state, 'reorged');
  } finally {
    await gate.close();
  }
});

test('S7 a tampered statement is not served and S9 a mismatched verify url is refused', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 's7');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      const env = JSON.parse(target.pendingStatement);
      env.pending_id = 'ab'.repeat(16);
      target.pendingStatement = JSON.stringify(env);
    });
    const held = await fetch(`${gate.base}/receipt/${out.body.chit402_pending.pending_id}`, {
      headers: { accept: 'application/json', 'x-payment': out.payment },
    });
    const body = await held.json();
    assert.equal(Object.hasOwn(body, 'chit402_pending'), false);
    assert.equal(body.state, 'pending_anchor');
    const stored = readIntakeLeaves(box.store.dir).leaves[0].pendingStatement;
    assert.equal(typeof stored, 'string');
  } finally {
    await gate.close();
  }
  const offBox = freshBox();
  const off = await bootGateway(offBox, { flag: false });
  try {
    const booked = await pay(off.base, 's9');
    assert.equal(booked.status, 202);
    const row = readIntakeLeaves(offBox.store.dir).leaves[0];
    await assert.rejects(
      () => createPendingStatement(row, 'http://127.0.0.1/not-the-receipt'),
      (err) => err.code === 'statement_refused',
    );
    const after = readIntakeLeaves(offBox.store.dir).leaves[0];
    assert.equal(typeof after.pendingStatement === 'string' && after.pendingStatement.length > 0, false);
  } finally {
    await off.close();
  }
});

test('W2 a row with no statement is not flagged and W3 a sealed row is not flagged', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'w2');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => { delete target.pendingStatement; });
    intakeStall({
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => Math.floor(Date.now() / 1000) + 100000, store: box.store, state: { commits: [] } },
    });
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].anchorOverdue, undefined);
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      target.pendingStatement = JSON.stringify(out.body.chit402_pending);
      target.receiptId = 'ab'.repeat(16);
    });
    const deadline = payloadOf(out.body.chit402_pending.jws).anchor_deadline;
    intakeStall({
      dir: box.root,
      env: process.env,
      log: () => {},
      sealer: { clock: () => deadline + 1, store: box.store, state: { commits: [] } },
    });
    const sealed = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(sealed.anchorOverdue, undefined);
    assert.equal(sealed.receiptId, 'ab'.repeat(16));
    const refused = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(refused.ok, false);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].state, 'pending_anchor');
  } finally {
    await gate.close();
  }
});

test('R2 a statement row is not retired and R3 a row without a statement is', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const kept = await pay(gate.base, 'r2');
    const dropped = await pay(gate.base, 'r3');
    assert.equal(kept.status, 200);
    assert.equal(dropped.status, 200);
    const second = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === dropped.body.chit402_pending.pending_id);
    updateLeaf(box.store.dir, second.paymentRef, (target) => { target.pendingStatement = ''; });
    await retireLegacyRows({
      dir: box.store.dir,
      lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' }, meta: {} }, ledgerRow: null }),
    });
    const leaves = readIntakeLeaves(box.store.dir).leaves;
    const still = leaves.find((item) => item.pendingId === kept.body.chit402_pending.pending_id);
    const gone = leaves.find((item) => item.pendingId === dropped.body.chit402_pending.pending_id);
    assert.equal(still.state, 'pending_anchor');
    assert.equal(typeof still.pendingStatement, 'string');
    assert.equal(still.pendingStatement.length > 0, true);
    assert.equal(gone.state, 'retired');
  } finally {
    await gate.close();
  }
});

test('J5 the handle 409 names the original payment header and the same header still returns the completion', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const header = paymentHeader('j5');
    const first = await pay(gate.base, 'j5', { key: 'key-j5', header });
    assert.equal(first.status, 200);
    const again = await pay(gate.base, 'j5', { key: 'key-j5', header, challengeNonce: first.nonce });
    assert.equal(again.status, 200);
    assert.equal(again.text, first.text);
    const fresh = await pay(gate.base, 'j5b', { key: 'key-j5' });
    assert.equal(fresh.status, 409);
    assert.equal(fresh.body.message, PAID_HANDLE_MESSAGE);
    assert.equal(fresh.body.message.endsWith('Fetch the statement from verify_url with the original payment header.'), true);
    assert.equal(Object.hasOwn(fresh.body, 'choices'), false);
    assert.equal(gate.settles(), 1);
  } finally {
    await gate.close();
  }
});

test('a JWT typ header is the 202 hold and stores no statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const kid = getIssuerKid();
    const real = createEnvSigner();
    _setIssuerSignerForTest({ ...real, kid, statementTyp: 'JWT' });
    const out = await pay(gate.base, 'jwt-typ');
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.code, 'pending_anchor');
    assert.equal(Object.hasOwn(out.body, 'choices'), false);
    assert.equal(Object.hasOwn(out.body, 'chit402_pending'), false);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(typeof row.pendingStatement === 'string' && row.pendingStatement.length > 0, false);
    assert.equal(gate.settles(), 1);
  } finally {
    _setIssuerSignerForTest(null);
    await gate.close();
  }
});

test('a signer that resolves after 3s is the 202 hold inside 2.5s', { timeout: 10000 }, async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  let late = null;
  try {
    const kid = getIssuerKid();
    const real = createEnvSigner();
    _setIssuerSignerForTest({
      ...real,
      kid,
      sign(buf, opts) {
        const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
        const headerPart = text.split('.')[0] || '';
        let typ = '';
        try { typ = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')).typ; } catch { typ = ''; }
        if (typ === 'chit402-pending-anchor+jwt') {
          return new Promise((resolve) => {
            late = setTimeout(() => resolve(real.sign(buf, opts)), 3000);
          });
        }
        return real.sign(buf, opts);
      },
    });
    const started = Date.now();
    const out = await pay(gate.base, 'sign-slow');
    const elapsed = Date.now() - started;
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.equal(out.body.code, 'pending_anchor');
    assert.ok(elapsed < 2500, String(elapsed));
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(typeof row.pendingStatement === 'string' && row.pendingStatement.length > 0, false);
  } finally {
    if (late) clearTimeout(late);
    _setIssuerSignerForTest(null);
    await gate.close();
  }
});

test('a same-header resend after the block lands does not return the completion', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  setChainReaderForTests(async ({ challenge, facilitator }) => ({
    ok: true,
    confirmed: true,
    amount: AMOUNT,
    payer: facilitator?.payer,
    payTo: challenge.payTo,
    transaction: facilitator?.transaction || facilitator?.txRef,
    network: challenge.network,
  }));
  try {
    const first = await pay(gate.base, 'after-block');
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(row?.state, 'awaiting_block', JSON.stringify({ body: first.body, state: row?.state }));
    assert.equal(row.line, null);
    assert.equal(Object.hasOwn(first.body, 'choices'), false);
    const page = await fetch(`${gate.base}/receipt/${row.pendingId}`, { headers: { 'x-payment': first.payment } });
    const held = await page.json();
    assert.equal(page.status, 202, JSON.stringify(held));
    assert.equal(held.stage, 'awaiting_block');
    const header = JSON.parse(Buffer.from(first.payment, 'base64').toString('utf8'));
    gate.land(header.payload.authorization.nonce);
    const again = await pay(gate.base, 'after-block', { header: first.payment, challengeNonce: first.nonce });
    assert.notEqual(again.status, 200, JSON.stringify(again.body));
    assert.equal(Object.hasOwn(again.body, 'choices'), false);
    assert.equal(Object.hasOwn(again.body, 'chit402_pending'), false);
    const landed = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(landed.state, 'pending_anchor', JSON.stringify(again.body));
    assert.equal(typeof landed.line, 'string');
  } finally {
    setChainReaderForTests(null);
    await gate.close();
  }
});

test('a store whose version is not 1 refuses a refund', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'corrupt-store');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const deadline = payloadOf(JSON.parse(row.pendingStatement).jws).anchor_deadline;
    setRefundClockForTests(() => deadline + 1);
    writeFileSync(join(box.store.dir, 'store-state.json'), JSON.stringify({ v: 2, epochs: [], receipts: [] }), { mode: 0o600 });
    const marked = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(marked.ok, false);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].state, 'pending_anchor');
  } finally {
    setRefundClockForTests(null);
    await gate.close();
  }
});

test('a 200 without keepSlot does not delete a stored handle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-r28-'));
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = join(dir, 'paid.json');
  resetPaidIdempotencyForTests();
  try {
    const header = paymentHeader('r28');
    const chat = { model: 'theta/qwen3', messages: [{ role: 'user', content: 'pending' }] };
    const req = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'idempotency-key': 'key-r28', 'x-payment': header },
      body: chat,
    };
    assert.equal(beginPaidIdempotency(req), null);
    const pendingId = 'ab'.repeat(16);
    assert.equal(rememberPaidHandle(req, {
      pending_id: pendingId,
      verify_url: `http://127.0.0.1/receipt/${pendingId}`,
      payment_ref: 'cd'.repeat(80),
    }), true);
    applyPaidBodyIdempotency(req, { set() {} }, 200, {
      id: 'chatcmpl-r28',
      choices: [{ message: { content: 'x' } }],
      payment_ref: 'cd'.repeat(80),
    });
    const again = beginPaidIdempotency({
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'idempotency-key': 'key-r28', 'x-payment': paymentHeader('r28b') },
      body: chat,
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'payment_outcome_held');
    assert.equal(again.body.pending_id, pendingId);
    assert.equal(Object.hasOwn(again.body, 'choices'), false);
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a seal asked to stamp a refund_owed row writes nothing', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const owedPay = await pay(gate.base, 'seal-owed');
    const keptPay = await pay(gate.base, 'seal-kept');
    assert.equal(owedPay.status, 200);
    assert.equal(keptPay.status, 200);
    const leaves = readIntakeLeaves(box.store.dir).leaves;
    const owed = leaves.find((item) => item.pendingId === owedPay.body.chit402_pending.pending_id);
    const kept = leaves.find((item) => item.pendingId === keptPay.body.chit402_pending.pending_id);
    const deadline = payloadOf(JSON.parse(owed.pendingStatement).jws).anchor_deadline;
    setRefundClockForTests(() => deadline + 1);
    const marked = await operatorMarkRefundOwed(box.store.dir, owed.paymentRef);
    assert.equal(marked.ok, true);
    const sealed = sealIntakeLines(box.store.dir, [
      { paymentRef: owed.paymentRef, receiptId: 'ab'.repeat(16), epoch: 1 },
      { paymentRef: kept.paymentRef, receiptId: 'cd'.repeat(16), epoch: 1 },
    ]);
    assert.equal(sealed.ok, false);
    assert.equal(sealed.sealed, 0);
    const after = readIntakeLeaves(box.store.dir).leaves;
    assert.equal(after.find((item) => item.paymentRef === owed.paymentRef).state, 'refund_owed');
    assert.equal(after.find((item) => item.paymentRef === owed.paymentRef).receiptId, null);
    assert.equal(after.find((item) => item.paymentRef === kept.paymentRef).receiptId, null);
    assert.equal(after.find((item) => item.paymentRef === kept.paymentRef).state, 'pending_anchor');
  } finally {
    setRefundClockForTests(null);
    await gate.close();
  }
});

test('a reorged row without a confirmed transfer stays reorged', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'reorg-refuse');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const deadline = payloadOf(JSON.parse(row.pendingStatement).jws).anchor_deadline;
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'reorged'; });
    setRefundClockForTests(() => deadline + 1);
    const marked = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(marked.ok, false);
    assert.equal(marked.reason, 'reorg_unconfirmed');
    const after = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(after.state, 'reorged');
    assert.equal(after.receiptId, null);
  } finally {
    setRefundClockForTests(null);
    await gate.close();
  }
});

test('a reorged row can be marked refund_owed after the transfer is confirmed', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'reorg-refund');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const deadline = payloadOf(JSON.parse(row.pendingStatement).jws).anchor_deadline;
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      target.state = 'reorged';
      target.transferConfirmed = true;
    });
    setRefundClockForTests(() => deadline + 1);
    const marked = await operatorMarkRefundOwed(box.store.dir, row.paymentRef);
    assert.equal(marked.ok, true);
    const after = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(after.state, 'refund_owed');
    assert.equal(after.receiptId, null);
  } finally {
    setRefundClockForTests(null);
    await gate.close();
  }
});

test('a replayed booking does not sign another statement', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const out = await pay(gate.base, 'replay-sign');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      delete target.pendingStatement;
      delete target.statementReserved;
    });
    const fresh = readIntakeLeaves(box.store.dir).leaves[0];
    const signed = await prepareHousePendingCompletion({
      req: { body: {} },
      err: { replay: true, pending_id: fresh.pendingId, verify_url: `http://127.0.0.1/receipt/${fresh.pendingId}` },
      failure: { status: 202, body: { code: 'pending_anchor', state: 'pending_anchor' } },
    });
    assert.equal(signed, null);
    assert.equal(readIntakeLeaves(box.store.dir).leaves[0].pendingStatement, undefined);
  } finally {
    await gate.close();
  }
});

test('two callers of the same payment lock do not overlap', async () => {
  const key = 'ab'.repeat(80);
  let depth = 0;
  let max = 0;
  const run = () => withLock(key, async () => {
    depth += 1;
    max = Math.max(max, depth);
    await new Promise((resolve) => setTimeout(resolve, 30));
    depth -= 1;
  });
  await Promise.all([run(), run(), run()]);
  assert.equal(max, 1);
  assert.equal(depth, 0);
});

test('a JWT typ on the signer is ignored when test switches are off', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  const prev = process.env.NODE_ENV;
  try {
    const out = await pay(gate.base, 'typ-off');
    assert.equal(out.status, 200);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      delete target.pendingStatement;
      delete target.statementReserved;
    });
    const fresh = readIntakeLeaves(box.store.dir).leaves[0];
    _setIssuerSignerForTest({ ...createEnvSigner(), kid: getIssuerKid(), statementTyp: 'JWT' });
    process.env.NODE_ENV = 'production';
    const envelope = await createPendingStatement(fresh, `http://127.0.0.1/receipt/${fresh.pendingId}`);
    assert.equal(headerOf(envelope.jws).typ, PENDING_TYP);
  } finally {
    process.env.NODE_ENV = prev;
    _setIssuerSignerForTest(null);
    await gate.close();
  }
});

test('the same payment header reaches issue again after booking and is a replay', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  try {
    const first = await pay(gate.base, 'issue-again');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const calls = houseIssueCallsForTest();
    clearReplayMemory();
    const again = await pay(gate.base, 'issue-again', { header: first.payment, challengeNonce: first.nonce });
    assert.ok(houseIssueCallsForTest() > calls);
    assert.notEqual(again.status, 200, JSON.stringify(again.body));
    assert.equal(Object.hasOwn(again.body, 'choices'), false);
    assert.equal(Object.hasOwn(again.body, 'chit402_pending'), false);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const accepted = acceptCoreLine(Uint8Array.from(Buffer.from(row.line, 'hex')));
    assert.equal(accepted.ok, true);
    const payFields = accepted.payment;
    const hex = (bytes) => Buffer.from(bytes).toString('hex');
    const replayed = await resumeAwaitingHouse({
      row,
      observation: {
        blockNumber: Number(payFields.blockNumber),
        blockHash: hex(payFields.blockHash),
        blockTime: Number(payFields.blockTime),
        txIndex: Number(payFields.txIndex),
        localLogIndex: Number(payFields.localLogIndex),
        txHash: hex(payFields.txHash),
        hourStart: Math.floor(Number(payFields.blockTime) / 3600) * 3600,
        finalizedNumber: Number(payFields.blockNumber),
      },
      paymentHeader: first.payment,
      challenge: { asset: USDC, payTo: PAY_TO, amount: AMOUNT },
      baseUrl: gate.base,
    });
    assert.equal(replayed && replayed.replay, true, JSON.stringify(replayed && replayed.body));
    assert.notEqual(replayed.status, 200);
  } finally {
    await gate.close();
  }
});

test('house replay checks the stored payment hash', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    const first = await pay(gate.base, 'original');
    assert.equal(first.status, 202, JSON.stringify(first.body));
    clearReplayMemory();
    const again = await pay(gate.base, 'original', { header: first.payment, challengeNonce: first.nonce });
    clearReplayMemory();
    const same = await pay(gate.base, 'original', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(again.status, 202);
    assert.equal(same.status, 202);
    assert.equal(same.text, again.text);
    const other = await pay(gate.base, 'original', {
      header: headerWith(first.payment, { signature: `0x${'22'.repeat(65)}` }),
      challengeNonce: first.nonce,
    });
    assertReplayRefusal(other);
  } finally {
    await gate.close();
  }
});

test('house replay checks the stored payment hash on a released row', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    const first = await pay(gate.base, 'released-header');
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const committed = box.store.commitEpoch({
      epoch: 1,
      hourStart: Number.isSafeInteger(row.hourStart) ? row.hourStart : 0,
      size: 1,
      root: 'ab'.repeat(32),
      stateRoot: 'cd'.repeat(32),
      chainId: '8453',
      contract: PAY_TO,
      checkpoint: MAINNET_CHECKPOINT,
      receipts: [{
        id: 'cd'.repeat(16),
        bookId: box.book.id,
        epoch: 1,
        index: 0,
        line: row.line,
        proof: ['ef'.repeat(32)],
      }],
    });
    assert.equal(committed.ok, true, committed.reason);
    box.store.epochs.get('1').released = true;
    reconcileCommittedIntake(box.store);
    assert.equal(typeof readIntakeLeaves(box.store.dir).leaves[0].receiptId, 'string');
    clearReplayMemory();
    const other = await pay(gate.base, 'released-header', {
      header: headerWith(first.payment, { signature: `0x${'44'.repeat(65)}` }),
      challengeNonce: first.nonce,
    });
    assertReplayRefusal(other);
    const exact = await pay(gate.base, 'released-header', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(exact.status, 200, JSON.stringify(exact.body));
    assert.equal(exact.body.schema, 'chit402.cs2.receipt.v1');
  } finally {
    await gate.close();
  }
});

test('house replay checks the stored payment hash on an awaiting row', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  setChainReaderForTests(async ({ challenge, facilitator }) => ({
    ok: true,
    confirmed: true,
    amount: AMOUNT,
    payer: facilitator?.payer,
    payTo: challenge.payTo,
    transaction: facilitator?.transaction || facilitator?.txRef,
    network: challenge.network,
  }));
  try {
    const first = await pay(gate.base, 'awaiting-header');
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    assert.equal(row.state, 'awaiting_block');
    assert.equal(row.line, null);
    const before = readFileSync(join(box.store.dir, INTAKE_FILE));
    const calls = houseIssueCallsForTest();
    const auth = JSON.parse(Buffer.from(first.payment, 'base64').toString('utf8')).payload.authorization;
    gate.land(auth.nonce);
    const other = await pay(gate.base, 'awaiting-header', {
      header: headerWith(first.payment, { signature: `0x${'55'.repeat(65)}`, value: '999999999999' }),
      challengeNonce: first.nonce,
    });
    assertReplayRefusal(other);
    assert.equal(houseIssueCallsForTest(), calls);
    assert.deepEqual(readFileSync(join(box.store.dir, INTAKE_FILE)), before);
    clearReplayMemory();
    const exact = await pay(gate.base, 'awaiting-header', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(exact.status, 202, JSON.stringify(exact.body));
    const leaves = readIntakeLeaves(box.store.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(typeof leaves[0].line, 'string');
    const line = leaves[0].line;
    clearReplayMemory();
    const second = await pay(gate.base, 'awaiting-header', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(second.status, 202);
    const after = readIntakeLeaves(box.store.dir).leaves;
    assert.equal(after.length, 1);
    assert.equal(after[0].line, line);
  } finally {
    setChainReaderForTests(null);
    await gate.close();
  }
});

test('house replay falls back to the settlement hash', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    const first = await pay(gate.base, 'settlement-hash');
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => { delete target.paymentHash; });
    clearReplayMemory();
    const other = await pay(gate.base, 'settlement-hash', {
      header: headerWith(first.payment, { signature: `0x${'66'.repeat(65)}` }),
      challengeNonce: first.nonce,
    });
    assertReplayRefusal(other);
    const exact = await pay(gate.base, 'settlement-hash', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(exact.status, 202, JSON.stringify(exact.body));
    assert.equal(exact.body.pending_id, first.body.pending_id);
    const rec = challengeStore.replayRecord(first.nonce);
    assert.equal(typeof rec?.settlement?.paymentHash, 'string');
    delete rec.settlement.paymentHash;
    clearReplayMemory();
    const exactGone = await pay(gate.base, 'settlement-hash', { header: first.payment, challengeNonce: first.nonce });
    const otherGone = await pay(gate.base, 'settlement-hash', {
      header: headerWith(first.payment, { signature: `0x${'66'.repeat(65)}` }),
      challengeNonce: first.nonce,
    });
    assertReplayRefusal(exactGone);
    assertReplayRefusal(otherGone);
  } finally {
    await gate.close();
  }
});

test('house replay checks the stored payment hash on reorged and refund_owed rows', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    const first = await pay(gate.base, 'row-state');
    assert.equal(first.status, 202);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    const otherHeader = headerWith(first.payment, { signature: `0x${'77'.repeat(65)}` });
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'reorged'; });
    clearReplayMemory();
    assertReplayRefusal(await pay(gate.base, 'row-state', { header: otherHeader, challengeNonce: first.nonce }));
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'refund_owed'; });
    clearReplayMemory();
    assertReplayRefusal(await pay(gate.base, 'row-state', { header: otherHeader, challengeNonce: first.nonce }));
  } finally {
    await gate.close();
  }
});

test('house replay checks the stored payment hash on a not_settled row', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    const first = await pay(gate.base, 'not-settled-header');
    assert.equal(first.status, 202);
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.state = 'not_settled'; });
    clearReplayMemory();
    const other = await pay(gate.base, 'not-settled-header', {
      header: headerWith(first.payment, { signature: `0x${'88'.repeat(65)}` }),
      challengeNonce: first.nonce,
    });
    assertReplayRefusal(other);
  } finally {
    await gate.close();
  }
});

test('house replay checks the stored payment hash with an ERC-6492 header', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: false });
  try {
    const signature = wrapErc6492({
      factory: PAY_TO,
      salt: `0x${'ab'.repeat(32)}`,
      initCodeHash: `0x${'cd'.repeat(32)}`,
    });
    const header = paymentHeader('erc6492', PAYER, signature);
    const first = await pay(gate.base, 'erc6492', { header });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    clearReplayMemory();
    const again = await pay(gate.base, 'erc6492', { header: first.payment, challengeNonce: first.nonce });
    assert.equal(again.status, 202);
    assert.equal(again.body.pending_id, first.body.pending_id);
    const chars = signature.split('');
    chars[20] = chars[20] === 'a' ? 'b' : 'a';
    const changed = headerWith(first.payment, { signature: chars.join('') });
    clearReplayMemory();
    assertReplayRefusal(await pay(gate.base, 'erc6492', { header: changed, challengeNonce: first.nonce }));
  } finally {
    await gate.close();
  }
});

test('a flag-on keyed 202 stays pending_anchor when the row is released', async () => {
  const box = freshBox();
  const gate = await bootGateway(box, { flag: true });
  setChainReaderForTests(async ({ challenge, facilitator }) => ({
    ok: true,
    confirmed: true,
    amount: AMOUNT,
    payer: facilitator?.payer,
    payTo: challenge.payTo,
    transaction: facilitator?.transaction || facilitator?.txRef,
    network: challenge.network,
  }));
  try {
    const first = await pay(gate.base, 'keyed-released', { key: 'key-released' });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.code, 'pending_anchor');
    assert.equal(typeof first.body.payment_ref, 'string');
    const tx = String(first.body.payment_ref).split(':').pop().replace(/^0x/, '');
    const row = readIntakeLeaves(box.store.dir).leaves[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => {
      target.txHash = tx;
      target.receiptId = 'ab'.repeat(16);
      target.epoch = 1;
    });
    assert.equal(liveStateWord(first.body.payment_ref), 'released');
    const again = await pay(gate.base, 'keyed-released-next', { key: 'key-released', header: paymentHeader('keyed-released-next') });
    assert.equal(again.status, 202, JSON.stringify(again.body));
    assert.equal(again.body.state, 'pending_anchor');
  } finally {
    setChainReaderForTests(null);
    await gate.close();
  }
});

void setPaidIdempotencyClockForTests;
void updateLeaf;
void sealIntakeLines;
