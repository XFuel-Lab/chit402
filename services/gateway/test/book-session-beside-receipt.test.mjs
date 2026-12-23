/**
 * PR-A: the book possession session stays off the receipt object.
 * It is returned once on x-xfuel-book-session, not on a payment replay.
 * Signed bytes, public GET
 * bodies, and v13 issuance stay as they are. Local dummy keys only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import pino from 'pino';

process.env.NODE_ENV = 'test';
process.env.ISSUER_TEST_KEY = '1';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_PAY_TO = '0x1111111111111111111111111111111111111111';
process.env.X402_NETWORK = 'base-sepolia';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.X402_FACILITATOR_PROVIDER = 'zan';
process.env.X402_FACILITATOR_API_KEY = 'testkey';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.OPENAI_GATEWAY_ALLOW_FALLBACK = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.ISSUER_KEY_NOT_BEFORE = '2026-09-04T08:52:05Z';
delete process.env.THETA_EDGECLOUD_API_KEY;
delete process.env.THETA_EDGE_URL;
delete process.env.AKASHML_API_KEY;
delete process.env.M2M_API_KEYS;

import { evmAuthHeader } from './helpers/evm-auth-header.mjs';
import { testIssuerKey } from './helpers/test-issuer-keys.mjs';
import { startMockFacilitator } from '../src/x402-mock-facilitator.js';

// Known test key (seed "chit402 test issuer key 0"). Not a secret. A fixed
// key keeps the signed kid stable. The issuer-history snapshot hash still
// moves, because that snapshot is ECDSA-signed, so pins cover the claims
// with that hash removed.
process.env.ISSUER_PRIVATE_KEY = testIssuerKey(0).env;

const { url: facUrl, close: closeFac } = await startMockFacilitator();
process.env.ZAN_X402_GATEWAY_URL = facUrl;

const { createApp } = await import('../src/server.js');
const { initAIListener } = await import('../src/ai-listener.js');
const { BOOK_SESSION_HEADER, setChatInferenceForTests, stashBookSessionForTests } = await import('../src/openai-gateway.js');
const { paidFulfillmentRuns, resetPaidFulfillmentRuns } = await import('../src/paid-response-replay.js');
const {
  buildReceipt,
  decodeReceiptClaims,
  storedReceiptJson,
  renderReceiptHtml,
} = await import('../src/receipt.js');
const { toPublicShell } = await import('../src/receipt-shell.js');
const { resetIssuerHistoryStore } = await import('../src/issuer-history.js');
const { LOG_REDACT } = await import('../src/logger.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../../..');
const POSSESSION = /^[0-9a-f]{64}$/;

// Captured from receipt.js with test issuer key 0. Signing code is not part
// of PR-A. The ES256 signature and the issuer-history snapshot hash are
// non-deterministic; everything else in the signed claims is pinned.
const PIN = {
  payload_version: 10,
  claims: '59b6dcfa56ee775e140b39d73bb5f514d7f3254c1332dc6ff0287d93a3b83164',
  preimage: '93d7f3a40d528821ffa205aea457df81bd1ed7d244e705cf9c05304772ecb36b',
  stored: 'b08675820fb7f75a0f2a697a886dd596ccafee9006e931fe70b67f94a9a36296',
  shell: '089c3d0a78274dbac61fb83c3ae947e9af91f77f6ec960d83b075e3a322a7d79',
  html: 'aa7f0a1e52f6dcb2aa2fd375d88584d796ed4c885f7c39034c543e4cd4e1ee39',
};

const V13_PATHS = [
  'services/gateway/src/v13-anchor-scheduler.js',
  'services/gateway/src/v13-boot.js',
  'services/gateway/src/v13-flags.js',
  'services/gateway/src/v13-issue.js',
  'services/gateway/src/v13-retire.js',
];

let server;
let base;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function paidTask() {
  return {
    taskId: 'xfuel-canonical-1',
    status: 'completed',
    createdAt: '2026-09-26T17:27:32Z',
    updatedAt: '2026-09-26T17:27:32Z',
    intent: {
      type: 'inference_request',
      paymentRail: 'usdc',
      paymentRef: `base:0x${'ab'.repeat(32)}`,
      amount: '2000',
      modelId: 'theta/qwen3',
      prompt: 'super-secret-prompt-text',
      messages: [{ role: 'user', content: 'super-secret-prompt-text' }],
    },
    meta: {
      payerWallet: '0x1111111111111111111111111111111111111111',
      payTo: '0x2222222222222222222222222222222222222222',
      provider: 'theta-edgecloud',
      agentId: 4,
    },
    result: {
      provider: 'theta-edgecloud',
      model: 'theta/qwen3',
      output: 'model output text that stays private',
    },
  };
}

function payloadSegment(jws) {
  return Buffer.from(String(jws).split('.')[1], 'base64url').toString('utf8');
}

function historyHash(receipt) {
  return decodeReceiptClaims(receipt)?.issuer_history?.hash || '';
}

function stableClaims(receipt) {
  const claims = JSON.parse(JSON.stringify(decodeReceiptClaims(receipt)));
  delete claims.issuer_history?.hash;
  delete claims.payload_hash;
  return JSON.stringify(claims);
}

function stablePreimage(receipt) {
  const hash = historyHash(receipt);
  return receipt.issuer_signature.canonical_preimage.replaceAll(hash, 'HASH');
}

function stableStored(receipt) {
  const copy = JSON.parse(JSON.stringify(storedReceiptJson(receipt)));
  const hash = historyHash(receipt);
  if (copy.issuer_signature) {
    copy.issuer_signature.jws = 'JWS';
    copy.issuer_signature.payload_hash = 'HASH';
    if (typeof copy.issuer_signature.canonical_preimage === 'string' && hash) {
      copy.issuer_signature.canonical_preimage = copy.issuer_signature.canonical_preimage.replaceAll(hash, 'HASH');
    }
  }
  if (copy.issuer_history) copy.issuer_history.hash = 'HASH';
  return JSON.stringify(copy);
}

function htmlPin(receipt) {
  const hash = historyHash(receipt);
  return renderReceiptHtml(storedReceiptJson(receipt), { baseUrl: 'http://127.0.0.1:9' })
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, 'JWS')
    .replaceAll(hash, 'HASH');
}

function containsSecret(text, secret) {
  if (!secret) return false;
  return String(text).includes(secret);
}

async function read(res) {
  const raw = Buffer.from(await res.arrayBuffer());
  const text = raw.toString('utf8');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, raw, text, body, headers: res.headers };
}

async function post(url, { headers = {}, body = {}, payment = undefined, nonce = undefined } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (nonce) h['x-payment-nonce'] = nonce;
  if (payment != null) h['x-payment'] = payment;
  return read(await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) }));
}

function nonceOf(body) {
  return body?.accepts?.[0]?.extra?.nonce || null;
}

function receiptEvent(text) {
  const match = text.match(/event: xfuel\.receipt\ndata: (.*)\n/);
  assert.ok(match, text.slice(0, 400));
  return { json: match[1], data: JSON.parse(match[1]) };
}

function assertReceiptHasNoPossession(receipt, secret, label) {
  assert.equal(Object.hasOwn(receipt, 'session'), false, `${label}: no session key`);
  assert.equal(Object.hasOwn(receipt.usage_settled || {}, 'session'), false, `${label}: usage_settled`);
  const text = JSON.stringify(receipt);
  assert.equal(containsSecret(text, secret), false, `${label}: secret in receipt`);
  if (receipt.issuer_signature?.jws) {
    const claims = decodeReceiptClaims(receipt);
    assert.ok(claims, `${label}: jws decodes`);
    assert.equal(claims.session, null, `${label}: signed session stays null`);
    assert.equal(containsSecret(payloadSegment(receipt.issuer_signature.jws), secret), false);
    assert.equal(receipt.issuer_signature.payload_version, 10);
  }
}

async function sessionMismatches(verifyReceipt, receipt) {
  const result = await verifyReceipt(receipt, {});
  const mismatches = result?.claim_mismatches || [];
  return mismatches.filter((row) => row?.field === 'session' || String(row?.field || '').startsWith('session.'));
}

async function loadVerifier(specifier) {
  try {
    const mod = await import(specifier);
    if (typeof mod.verifyReceipt === 'function') return mod.verifyReceipt;
  } catch {
    /* CJS build of 0.4.11 */
  }
  const require = createRequire(import.meta.url);
  const mod = require(specifier);
  const fn = mod.verifyReceipt || mod.default?.verifyReceipt;
  assert.equal(typeof fn, 'function', `verifyReceipt missing from ${specifier}`);
  return fn;
}

before(async () => {
  setChatInferenceForTests(() => ({
    content: 'ok',
    provider: 'theta-edgecloud',
    mock: false,
    raw: {},
  }));
  resetIssuerHistoryStore();
  await initAIListener();
  const app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  setChatInferenceForTests(null);
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await closeFac();
});

test('A-T5 signed payload and payload_hash match the base pin', async () => {
  resetIssuerHistoryStore();
  const receipt = await buildReceipt(paidTask(), {
    signingSecret: 'byte-pin-secret',
    baseUrl: 'http://127.0.0.1:9',
    agentId: 4,
  });
  const claims = decodeReceiptClaims(receipt);
  assert.equal(claims.session, null);
  assert.equal(claims.payload_version, PIN.payload_version);
  assert.equal(sha256(stableClaims(receipt)), PIN.claims);
  assert.equal(sha256(stablePreimage(receipt)), PIN.preimage);
  const segment = payloadSegment(receipt.issuer_signature.jws);
  assert.equal(segment.includes('"session":null'), true);
  assert.equal(receipt.issuer_signature.canonical_preimage.includes('"session":null'), true);
  const again = await buildReceipt(paidTask(), {
    signingSecret: 'byte-pin-secret',
    baseUrl: 'http://127.0.0.1:9',
    agentId: 4,
  });
  assert.equal(again.issuer_signature.payload_hash, receipt.issuer_signature.payload_hash);
  assert.equal(payloadSegment(again.issuer_signature.jws), segment);
});

test('A-T6 public JSON, HTML, and shell match the base pin and carry no session', async () => {
  resetIssuerHistoryStore();
  const receipt = await buildReceipt(paidTask(), {
    signingSecret: 'byte-pin-secret',
    baseUrl: 'http://127.0.0.1:9',
    agentId: 4,
  });
  const leaked = 'cd'.repeat(32);
  const stored = storedReceiptJson({ ...receipt, session: leaked });
  assert.equal(Object.hasOwn(stored, 'session'), false);
  assert.equal(stableStored({ ...receipt, session: leaked }).includes(leaked), false);
  assert.equal(htmlPin({ ...receipt, session: leaked }).includes(leaked), false);
  assert.equal(sha256(stableStored(receipt)), PIN.stored);
  assert.equal(sha256(JSON.stringify(toPublicShell(receipt))), PIN.shell);
  assert.equal(sha256(htmlPin(receipt)), PIN.html);
});

test('A-T9 logs redact the book-session header', () => {
  const secret = 'ab'.repeat(32);
  assert.ok(LOG_REDACT.paths.includes('res.headers["x-xfuel-book-session"]'));
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const log = pino({ redact: LOG_REDACT }, stream);
  log.info({
    res: { headers: { 'x-xfuel-book-session': secret } },
    headers: { 'x-xfuel-book-session': secret },
    'x-xfuel-book-session': secret,
  }, 'paid response');
  const text = lines.join('');
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes(secret.slice(0, 6)), false);
});

function gitRefExists(ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: REPO,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/** CI checks out the PR with a shallow history and no local `main`. */
function diffBaseRef() {
  if (gitRefExists('origin/main')) return 'origin/main';
  if (gitRefExists('main')) return 'main';
  try {
    execFileSync('git', ['fetch', '--depth=1', 'origin', 'main'], {
      cwd: REPO,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    const detail = Buffer.concat([err.stderr || Buffer.alloc(0), err.stdout || Buffer.alloc(0)]).toString('utf8').trim();
    const message = `A-T10: git fetch origin main failed (${detail || err.message})`;
    if (process.env.CI) throw new Error(message);
    console.log(`${message}; comparing the working tree to HEAD`);
    return 'HEAD';
  }
  if (gitRefExists('origin/main')) return 'origin/main';
  if (gitRefExists('FETCH_HEAD')) return 'FETCH_HEAD';
  const missing = 'A-T10: origin/main is still missing after fetch';
  if (process.env.CI) throw new Error(missing);
  console.log(`${missing}; comparing the working tree to HEAD`);
  return 'HEAD';
}

function sliceBetween(src, start, end) {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + start.length);
  assert.ok(from >= 0, start);
  assert.ok(to > from, end);
  return src.slice(from, to);
}

test('A-T10 v13 issuance files are unchanged', () => {
  const settled = readFileSync(join(REPO, 'services/gateway/src/usage-settled.js'), 'utf8');
  const slices = {
    prepare: [
      sliceBetween(settled, '_prepareSeq(row) {', '_noteFork(agentId, info) {'),
      '7a86826d17b099353132b910dcc5e132ea10c525a45aea7567fa8f98861800f2',
    ],
    remember: [
      sliceBetween(settled, '_rememberLoaded(row) {', '_forget(row) {'),
      '0de49b5dca38bdedf96a28aa00f38c9c370da56183a45b792859da8a5f3d01fa',
    ],
    append: [
      sliceBetween(settled, 'async append(receipt, {', '_applyArrival(entry, ingressReceipt) {'),
      '82ceb3aa5cf99406e4a139ae27e4d6418da9cd4192a918eee5198d3bac9a1ce0',
    ],
  };
  for (const [name, [text, pin]] of Object.entries(slices)) {
    const digest = crypto.createHash('sha256').update(text).digest('hex');
    assert.equal(digest, pin, name);
  }
  const persistStart = settled.indexOf('_persistRow(row) {');
  const persistTail = "persistFailed(err, 'usage-settled: append failed');\n    }\n  }";
  const persistEnd = settled.indexOf(persistTail, persistStart);
  assert.ok(persistStart >= 0);
  assert.ok(persistEnd > persistStart);
  const persist = settled.slice(persistStart, persistEnd + persistTail.length);
  assert.equal(
    crypto.createHash('sha256').update(persist).digest('hex'),
    '9c640101408ced5ed48daa0e9a2f3905343a7a9be934c6f4ccb77cbe24ce5169',
  );
  const base = diffBaseRef();
  let names = [];
  try {
    names = execFileSync('git', ['diff', '--name-only', base], {
      cwd: REPO,
      encoding: 'utf8',
    }).split('\n').filter(Boolean);
  } catch (err) {
    const message = `A-T10: git diff ${base} failed (${err.message})`;
    if (process.env.CI) throw new Error(message);
    console.log(`${message}; skipping the name check`);
    return;
  }
  // packages/verify is a different PR. This job runs on every branch, so a
  // verifier diff must not fail the issuer checks below.
  names = names.filter((name) => !name.startsWith('packages/verify/'));
  // PR #745 keeps the #740 fence. These files may differ from main only
  // while their bytes equal the pin. A later edit, delete, or rename fails.
  // The served record updates the line, the rebook, and the signed output claim.
  // These pins are the file bytes. Flag-off response bytes stay on the main golden.
  const V13_CONTENT_PIN = {
    'services/gateway/src/v13-issue.js': '62846837885b0cf2ff3db4323ea19daad5215ff08939a532d60b1db53753e22b',
    'services/gateway/test/v13-rebook-resign.test.mjs': '862e80af0d9ca2429414748b144698bc8f9a8c14f6467c92adbd582dc274d506',
    'services/gateway/test/v13-public-anchor.test.mjs': 'a2fb91e5c92e4f7bd2dd368ecf8a51c08d2bde853b83d277acb29c5361fb6ec1',
    'services/gateway/src/v13-anchor-scheduler.js': '44424748ec98d21a60a7356dbe4f556c4178e0c7d2a3da8a872c5ea13c57d3cc',
    'services/gateway/test/v13-anchor-scheduler.test.mjs': '7f4ef85ef32832b6795c8e34520ededfc40e0a330bf8e11e61f6170f45488429',
    'services/gateway/src/v13-retire.js': '9b3e9411b15c7f391d03dee8e691ca47eec2525bfd459b1acc3a57520f5802d2',
    'services/gateway/test/v13-wiring.test.mjs': '6befe7a4d6d48adb448fb1f50661b67995571b0b4fafcfee8ad6fbdb7d05da72',
    'services/gateway/src/receipt.js': 'd399cd4938addb7b1ed0e95109b9d5ff5a374163dec5e222b1edba84f68789a1',
  };
  const pinned = new Set(Object.keys(V13_CONTENT_PIN));
  for (const [rel, pin] of Object.entries(V13_CONTENT_PIN)) {
    const abs = join(REPO, rel);
    assert.equal(existsSync(abs), true, `${rel} must stay at this path`);
    const digest = crypto.createHash('sha256').update(readFileSync(abs)).digest('hex');
    assert.equal(digest, pin, rel);
  }
  const v13 = names.filter((name) => /v13/i.test(name) && !pinned.has(name));
  assert.deepEqual(v13, []);
  for (const path of V13_PATHS) {
    if (pinned.has(path)) continue;
    assert.equal(names.includes(path), false, path);
  }
});

test('JSON.stringify drops the book-session stash symbol', () => {
  const secret = 'ef'.repeat(32);
  const receipt = stashBookSessionForTests({ task_id: 'xfuel-symbol-pin' }, secret);
  const symbols = Object.getOwnPropertySymbols(receipt);
  assert.equal(symbols.length, 1);
  const stash = symbols[0];
  assert.equal(receipt.propertyIsEnumerable(stash), false);
  assert.deepEqual(symbols.filter((sym) => receipt.propertyIsEnumerable(sym)), []);
  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('chit402.bookSession'), false);
  assert.equal(JSON.stringify({ ...receipt }).includes(secret), false);
  assert.equal(Object.keys(receipt).includes('session'), false);
  assert.equal(receipt[stash], secret);
});

const VERIFY_0411_ROOT = join(tmpdir(), 'chit402-verify-0.4.11');

function verify0411Dist() {
  const dist = join(VERIFY_0411_ROOT, 'node_modules', 'chit402-verify', 'dist', 'index.js');
  const pkgPath = join(VERIFY_0411_ROOT, 'node_modules', 'chit402-verify', 'package.json');
  if (!existsSync(dist) || !existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return pkg.version === '0.4.11' ? dist : null;
  } catch {
    return null;
  }
}

function ensureVerify0411() {
  const ready = verify0411Dist();
  if (ready) return ready;
  try {
    mkdirSync(VERIFY_0411_ROOT, { recursive: true });
    execFileSync('npm', [
      'install',
      '--ignore-scripts',
      '--no-fund',
      '--no-audit',
      '--prefix', VERIFY_0411_ROOT,
      'chit402-verify@0.4.11',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
      env: { ...process.env, npm_config_update_notifier: 'false' },
    });
  } catch (err) {
    const detail = Buffer.concat([
      err.stderr || Buffer.alloc(0),
      err.stdout || Buffer.alloc(0),
    ]).toString('utf8').trim().split('\n').slice(-3).join(' ');
    const message = `A-T8: chit402-verify@0.4.11 install failed: ${detail || err.message}`;
    if (process.env.CI) throw new Error(message);
    console.log(`A-T8: skipped chit402-verify@0.4.11 because install failed: ${detail || err.message}`);
    return null;
  }
  const installed = verify0411Dist();
  if (!installed) {
    const message = 'A-T8: chit402-verify@0.4.11 dist/index.js was not in the published package';
    if (process.env.CI) throw new Error(message);
    console.log(`A-T8: skipped ${message}`);
  }
  return installed;
}

test('A-T paid doors keep the possession session beside the receipt', async () => {
  const chatBody = {
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 16,
  };

  async function pay(url, body) {
    const open = await post(url, { body });
    assert.equal(open.status, 402, open.text.slice(0, 300));
    const nonce = nonceOf(open.body);
    assert.ok(nonce, open.text.slice(0, 300));
    const payment = evmAuthHeader();
    resetPaidFulfillmentRuns();
    const first = await post(url, { body, payment, nonce });
    return { first, payment, nonce };
  }

  const success = await pay(`${base}/v1/chat/completions`, chatBody);
  assert.equal(success.first.status, 200, success.first.text.slice(0, 500));
  const secret = success.first.headers.get(BOOK_SESSION_HEADER);
  assert.match(secret, POSSESSION);
  assertReceiptHasNoPossession(success.first.body.xfuel, secret, 'A-T1');
  assert.equal(containsSecret(success.first.text, secret), false, 'A-T1 body');
  const agentId = success.first.headers.get('x-xfuel-agent-id');
  assert.ok(agentId);
  const book = await fetch(`${base}/v1/agents/${agentId}/book`, {
    headers: { 'x-xfuel-session': secret },
  });
  const bookBody = await book.json();
  assert.equal(book.status, 200, JSON.stringify(bookBody));
  assert.ok(Array.isArray(bookBody.entries) && bookBody.entries.length >= 1);

  const again = await post(`${base}/v1/chat/completions`, {
    body: chatBody,
    payment: success.payment,
    nonce: success.nonce,
  });
  assert.equal(again.status, 200, again.text.slice(0, 400));
  assert.equal(again.text, success.first.text, 'A-T7 body bytes');
  assert.equal(again.headers.get(BOOK_SESSION_HEADER), null, 'A-T7 header');
  assert.equal(again.headers.get('x-xfuel-book-session-status'), 'issued_once', 'A-T7 issued once');
  const replayNames = readFileSync(join(HERE, '../src/openai-gateway.js'), 'utf8');
  const replayList = replayNames.match(/const REPLAY_HEADER_NAMES = \[([\s\S]*?)\];/);
  assert.ok(replayList, 'A-T7 replay list');
  assert.equal(replayList[1].includes('x-xfuel-book-session'), false, 'A-T7 replay names');
  assert.equal(again.headers.get('x-xfuel-task-id'), success.first.headers.get('x-xfuel-task-id'));
  assert.equal(again.body.xfuel.issuer_signature.jws, success.first.body.xfuel.issuer_signature.jws);
  assert.equal(paidFulfillmentRuns(), 1, 'A-T7 one fulfillment, no second sign');
  assert.equal(again.body.xfuel.task_id, success.first.body.xfuel.task_id);

  setChatInferenceForTests(() => ({
    content: '',
    provider: 'none',
    mock: true,
    resolvedModel: 'xfuel/auto',
    raw: null,
    error: { status: 503, code: 'inference_failed', message: 'forced test failure' },
  }));
  let failure;
  try {
    failure = await pay(`${base}/v1/chat/completions`, chatBody);
  } finally {
    setChatInferenceForTests(() => ({
      content: 'ok',
      provider: 'theta-edgecloud',
      mock: false,
      raw: {},
    }));
  }
  assert.equal(failure.first.status, 503, failure.first.text.slice(0, 500));
  const failureSecret = failure.first.headers.get(BOOK_SESSION_HEADER);
  assert.match(failureSecret, POSSESSION);
  assertReceiptHasNoPossession(failure.first.body.xfuel, failureSecret, 'A-T2');
  assert.equal(containsSecret(failure.first.text, failureSecret), false, 'A-T2 error body');
  assert.equal(failure.first.body.error.code, 'inference_failed');

  const streamed = await pay(`${base}/v1/chat/completions`, { ...chatBody, stream: true });
  assert.equal(streamed.first.status, 200, streamed.first.text.slice(0, 400));
  assert.match(streamed.first.headers.get('content-type') || '', /text\/event-stream/);
  const streamSecret = streamed.first.headers.get(BOOK_SESSION_HEADER);
  assert.match(streamSecret, POSSESSION);
  const event = receiptEvent(streamed.first.text);
  assert.equal(Object.hasOwn(event.data, 'session'), false, 'A-T3');
  assert.equal(containsSecret(event.json, streamSecret), false, 'A-T3 data');
  assertReceiptHasNoPossession(event.data, streamSecret, 'A-T3');

  const responses = await pay(`${base}/v1/responses`, {
    model: 'xfuel/auto',
    input: 'ping',
    max_output_tokens: 16,
  });
  assert.equal(responses.first.status, 200, responses.first.text.slice(0, 400));
  const responsesSecret = responses.first.headers.get(BOOK_SESSION_HEADER);
  assert.match(responsesSecret, POSSESSION);
  assertReceiptHasNoPossession(responses.first.body.xfuel, responsesSecret, 'A-T4 responses');

  const image = await post(`${base}/v1/images/generations`, {
    body: { model: 'theta/stable_diffusion_xl_turbo', prompt: 'a red circle' },
  });
  assert.equal(image.status, 200, image.text.slice(0, 400));
  assert.equal(Object.hasOwn(image.body.xfuel, 'session'), false, 'A-T4 images');
  assert.equal(image.headers.get(BOOK_SESSION_HEADER), null);

  const audio = await post(`${base}/v1/audio/transcriptions`, {
    body: { model: 'theta/whisper', audio_url: 'http://127.0.0.1/clip' },
  });
  assert.equal(audio.status, 200, audio.text.slice(0, 400));
  assert.equal(Object.hasOwn(audio.body.xfuel, 'session'), false, 'A-T4 audio');
  assert.equal(audio.headers.get(BOOK_SESSION_HEADER), null);

  const taskId = success.first.body.xfuel.task_id;
  const surfaces = [
    `${base}/receipt/${taskId}?format=json`,
    `${base}/receipt/${taskId}`,
    `${base}/receipt/${taskId}.json`,
    `${base}/v1/receipts/${taskId}/inclusion`,
    `${base}/receipt/${taskId}/og.png`,
  ];
  const ref = success.first.body.xfuel.payment?.ref || success.first.body.payment_ref || null;
  if (ref) {
    const tx = String(ref).includes(':') ? String(ref).slice(String(ref).indexOf(':') + 1) : String(ref);
    surfaces.push(`${base}/receipt/by-tx?tx=${encodeURIComponent(tx)}`);
  }
  for (const url of surfaces) {
    const res = await read(await fetch(url));
    assert.equal(containsSecret(res.text, secret), false, url);
    assert.equal(res.headers.get(BOOK_SESSION_HEADER), null, url);
  }

  const bad = await post(`${base}/v1/chat/completions`, { body: {} });
  assert.notEqual(bad.status, 200);
  assert.equal(containsSecret(bad.text, secret), false, 'unrelated error body');

  const localVerify = await loadVerifier(join(REPO, 'packages/verify/dist/index.js'));
  const localMiss = await sessionMismatches(localVerify, success.first.body.xfuel);
  assert.deepEqual(localMiss, [], 'A-T8 local 0.5.0');

  const oldDist = ensureVerify0411();
  if (oldDist) {
    const oldVerify = await loadVerifier(oldDist);
    const oldMiss = await sessionMismatches(oldVerify, success.first.body.xfuel);
    assert.deepEqual(oldMiss, [], 'A-T8 0.4.11');
  }

  assert.equal(JSON.stringify(success.first.body).includes(secret), false, 'serialized body drops the stash');
  assert.equal(Object.getOwnPropertySymbols(success.first.body.xfuel).length, 0);

  const cli = join(REPO, 'packages/verify/dist/cli.js');
  if (existsSync(cli)) {
    const { writeFileSync } = await import('node:fs');
    const { spawnSync } = await import('node:child_process');
    const file = join('/tmp', `chit-at8-${taskId}.json`);
    writeFileSync(file, JSON.stringify(success.first.body.xfuel));
    const run = spawnSync(process.execPath, [cli, file, '--json'], { encoding: 'utf8' });
    const combined = `${run.stdout || ''}\n${run.stderr || ''}`;
    assert.equal(combined.includes(secret), false, 'cli leaks session');
    assert.equal(combined.includes('"field":"session"'), false, 'cli session mismatch');
  }
});
