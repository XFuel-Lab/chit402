/**
 * Record flag-off paid bytes from a main checkout. Pass the checkout root.
 * Network is not used. Throwaway keys only.
 *
 *   node scripts/capture-flag-off-golden.mjs /path/to/main-checkout
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ethers } from 'ethers';
import { normalizePaid, relevantHeaders } from '../services/gateway/test/fixtures/normalize-paid-body.mjs';

const root = process.argv[2];
if (!root) {
  console.error('usage: node scripts/capture-flag-off-golden.mjs <main-checkout>');
  process.exit(2);
}
const fromRoot = (rel) => import(pathToFileURL(join(root, rel)).href);

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';
delete process.env.PENDING_STATEMENT_ENABLED;

const { createPublicKey } = await import('node:crypto');
const { bytesToBig } = await fromRoot('packages/cs2-core/ecdsa/bytes.js');
const { SECP256K1 } = await fromRoot('packages/cs2-core/ecdsa/index.js');
const { publicPoint, signRawDigest } = await fromRoot('packages/cs2-core/ecdsa/sign.js');
const { MAINNET_CHECKPOINT } = await fromRoot('services/chit-sealer/mainnet-pin.js');
const { startLagRpc } = await fromRoot('services/chit-sealer/test/helpers/lag-rpc.mjs');
const { resetHouseState, serveHousePending, setV13Runtime } = await fromRoot('services/gateway/src/v13-issue.js');
const { wireV13Runtime } = await fromRoot('services/gateway/src/v13-boot.js');
const { clearChainReaderForTests } = await fromRoot('services/gateway/src/x402-chain.js');
const { registerOpenAIRoutes, setChatInferenceForTests } = await fromRoot('services/gateway/src/openai-gateway.js');
const { resetIssuerHistoryStore } = await fromRoot('services/gateway/src/issuer-history.js');
const { _resetIssuerKey } = await fromRoot('services/gateway/src/issuer-key.js');
const { _setIssuerSignerForTest } = await fromRoot('services/gateway/src/issuer-signer.js');
const { openStore } = await fromRoot('services/chit-store/store.js');
const { readIntakeLeaves, updateLeaf } = await fromRoot('services/chit-store/intake.js');
const { publicHealthBody, healthIsDegraded } = await fromRoot('services/gateway/src/public-metrics.js');
const { anchorStallStatus, intakeStall, legacyUnreleasedEpochs, v13AnchorHealth } = await fromRoot('services/gateway/src/v13-anchor-scheduler.js');
const { clearReplayMemory } = await fromRoot('services/gateway/src/paid-response-replay.js');
const { receiptFailureCount } = await fromRoot('services/gateway/src/receipt-failures.js');
const { getReceiptMerkleTree } = await fromRoot('services/gateway/src/receipt-merkle.js');
const { issuanceCapHealth } = await fromRoot('services/gateway/src/issuance-cap.js');
const {
  resetPaidIdempotencyForTests,
  setPaidIdempotencyLimitsForTests,
} = await fromRoot('services/gateway/src/paid-idempotency.js');

const USDC = ethers.getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const PAYER = ethers.getAddress(`0x${'5b'.repeat(20)}`);
const OUTSIDER = ethers.getAddress(`0x${'11'.repeat(20)}`);
const PAY_TO = ethers.getAddress('0x8453000000000000000000000000000000000001');
const AMOUNT = '5000000';
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const AUTH_USED = ethers.id('AuthorizationUsed(address,bytes32)');
const PAD = (addr) => ethers.zeroPadValue(addr, 32);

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
  const dir = mkdtempSync(join(tmpdir(), 'ps-main-'));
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
  chmodSync(dir, 0o700);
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

async function bootGateway(box) {
  resetHouseState();
  resetIssuerHistoryStore();
  _resetIssuerKey();
  _setIssuerSignerForTest(null);
  const journalDir = join(box.root, 'journal');
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  chmodSync(journalDir, 0o700);
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = join(journalDir, 'paid.json');
  resetPaidIdempotencyForTests();
  const lag = await startLagRpc({ lag: 450, latest: 1000, salt: 'ps' });
  const { default: config } = await fromRoot('services/gateway/src/config.js');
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
  const env = {
    CHIT_V13_ISSUANCE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_STORE: 'true',
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-2',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '100000000000',
    CHIT_SEALER_CLOSE_MARGIN_SEC: '0',
    CHIT_SEALER_STUCK_MS: '600000',
    CHIT_V13_STORE_PATH: box.store.dir,
    CHIT_V13_BIND_DIR: box.bind,
    CHIT_V13_HOUSE_BOOK_ID: box.book.id,
    CHIT_V13_HOUSE_TOKEN_FILE: box.file,
  };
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
    content: 'dummy-secret-do-not-log',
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
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
  return {
    status: res.status,
    body: normalizePaid(body),
    headers: relevantHeaders(res.headers),
    nonce,
    payment: headers['x-payment'],
    pendingId: body.pending_id || null,
  };
}

function setState(dir, paymentRef, patch) {
  updateLeaf(dir, paymentRef, (row) => Object.assign(row, patch));
}

const box = freshBox();
const gate = await bootGateway(box);
const cases = {};
try {
  const first = await pay(gate.base, 'house');
  cases.house_first = { status: first.status, headers: first.headers, body: first.body };
  const replay = await pay(gate.base, 'house', { header: first.payment, challengeNonce: first.nonce });
  cases.house_replay = { status: replay.status, headers: replay.headers, body: replay.body };
  clearReplayMemory();
  const afterStored = await pay(gate.base, 'house', { header: first.payment, challengeNonce: first.nonce });
  cases.house_same_header_after_stored = { status: afterStored.status, headers: afterStored.headers, body: afterStored.body };
  const keyed = await pay(gate.base, 'keyed', { key: 'same-key' });
  cases.keyed_first = { status: keyed.status, headers: keyed.headers, body: keyed.body };
  const keyedSame = await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce });
  cases.keyed_same_pending = { status: keyedSame.status, headers: keyedSame.headers, body: keyedSame.body };
  const keyedReplay = await pay(gate.base, 'keyed-new', { key: 'same-key' });
  cases.keyed_replay = { status: keyedReplay.status, headers: keyedReplay.headers, body: keyedReplay.body };
  const row = readIntakeLeaves(box.store.dir).leaves.find((item) => item.pendingId === keyed.pendingId);
  setState(box.store.dir, row.paymentRef, { state: 'reorged' });
  const sameReorg = await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce });
  cases.keyed_same_reorged = { status: sameReorg.status, headers: sameReorg.headers, body: sameReorg.body };
  const afterReorg = await pay(gate.base, 'keyed-reorg', { key: 'same-key' });
  cases.keyed_reorged = { status: afterReorg.status, headers: afterReorg.headers, body: afterReorg.body };
  setState(box.store.dir, row.paymentRef, { state: 'refund_owed' });
  const sameRefund = await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce });
  cases.keyed_same_refund_owed = { status: sameRefund.status, headers: sameRefund.headers, body: sameRefund.body };
  const afterRefund = await pay(gate.base, 'keyed-refund', { key: 'same-key' });
  cases.keyed_refund_owed = { status: afterRefund.status, headers: afterRefund.headers, body: afterRefund.body };
  setState(box.store.dir, row.paymentRef, { state: 'pending_anchor', receiptId: 'ab'.repeat(16), epoch: 1 });
  const sameReleased = await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce });
  cases.keyed_same_released = { status: sameReleased.status, headers: sameReleased.headers, body: sameReleased.body };
  const afterReleased = await pay(gate.base, 'keyed-released', { key: 'same-key' });
  cases.keyed_released = { status: afterReleased.status, headers: afterReleased.headers, body: afterReleased.body };
  setState(box.store.dir, row.paymentRef, { state: 'pending_anchor', anchorOverdue: true });
  updateLeaf(box.store.dir, row.paymentRef, (target) => {
    delete target.receiptId;
    delete target.epoch;
  });
  const sameOverdue = await pay(gate.base, 'keyed', { key: 'same-key', header: keyed.payment, challengeNonce: keyed.nonce });
  cases.keyed_same_overdue = { status: sameOverdue.status, headers: sameOverdue.headers, body: sameOverdue.body };
  const afterOverdue = await pay(gate.base, 'keyed-overdue', { key: 'same-key' });
  cases.keyed_anchor_overdue = { status: afterOverdue.status, headers: afterOverdue.headers, body: afterOverdue.body };
  const responses = await pay(gate.base, 'responses', { path: '/v1/responses' });
  cases.responses = { status: responses.status, headers: responses.headers, body: responses.body };
  const stream = await pay(gate.base, 'stream', { stream: true });
  cases.stream = { status: stream.status, headers: stream.headers, body: stream.body };
  const streamText = await pay(gate.base, 'stream-text', { stream: 'true' });
  cases.stream_text = { status: streamText.status, headers: streamText.headers, body: streamText.body };
  const outsider = await pay(gate.base, 'outsider', { payer: OUTSIDER });
  cases.outsider = { status: outsider.status, headers: outsider.headers, body: outsider.body };
  const outsiderReplay = await pay(gate.base, 'outsider', { payer: OUTSIDER, header: outsider.payment, challengeNonce: outsider.nonce });
  cases.outsider_replay = { status: outsiderReplay.status, headers: outsiderReplay.headers, body: outsiderReplay.body };
  const pub = await fetch(`${gate.base}/receipt/${first.pendingId}`, { headers: { accept: 'application/json' } });
  cases.public_get = { status: pub.status, headers: relevantHeaders(pub.headers), body: normalizePaid(await pub.json()) };
  const other = await fetch(`${gate.base}/receipt/${first.pendingId}`, {
    headers: { accept: 'application/json', 'x-payment': paymentHeader('other', OUTSIDER) },
  });
  cases.public_get_other = { status: other.status, headers: relevantHeaders(other.headers), body: normalizePaid(await other.json()) };
  const held = await fetch(`${gate.base}/receipt/${first.pendingId}`, {
    headers: { accept: 'application/json', 'x-payment': first.payment },
  });
  cases.holder_get = { status: held.status, headers: relevantHeaders(held.headers), body: normalizePaid(await held.json()) };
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
  if (!committed.ok) throw new Error(committed.reason || 'epoch not committed');
  intakeStall({
    dir: box.root,
    env: process.env,
    log: () => {},
    sealer: { clock: () => 1_700_000_000, store: box.store, state: { commits: [{ epoch: 1 }] } },
  });
  const health = await fetch(`${gate.base}/health`);
  cases.health = { status: health.status, headers: relevantHeaders(health.headers), body: normalizePaid(await health.json()) };
} finally {
  await gate.close();
}

const capBox = freshBox();
const cap = await bootGateway(capBox);
try {
  setPaidIdempotencyLimitsForTests({ maxPerPayer: 1 });
  const one = await pay(cap.base, 'cap-a', { key: 'cap-1' });
  cases.cap_first = { status: one.status, headers: one.headers, body: one.body };
  const two = await pay(cap.base, 'cap-b', { key: 'cap-2' });
  cases.cap_503 = { status: two.status, headers: two.headers, body: two.body };
  setPaidIdempotencyLimitsForTests(null);
} finally {
  await cap.close();
}

const totalBox = freshBox();
const total = await bootGateway(totalBox);
try {
  setPaidIdempotencyLimitsForTests({ maxEntries: 1 });
  const totalFirst = await pay(total.base, 'total-a', { key: 'total-1' });
  cases.cap_total_first = { status: totalFirst.status, headers: totalFirst.headers, body: totalFirst.body };
  const totalSecond = await pay(total.base, 'total-b', { key: 'total-2', payer: OUTSIDER });
  cases.cap_total = { status: totalSecond.status, headers: totalSecond.headers, body: totalSecond.body };
  setPaidIdempotencyLimitsForTests(null);
} finally {
  await total.close();
}

const outPath = process.argv[3];
const source = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const out = {
  source,
  cases,
};
const text = `${JSON.stringify(out, null, 2)}\n`;
if (outPath) writeFileSync(outPath, text, { mode: 0o600 });
else process.stdout.write(text);
