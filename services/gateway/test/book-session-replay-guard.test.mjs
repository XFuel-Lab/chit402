/**
 * S-1: a paid replay must not return the book session, and a header whose
 * EIP-3009 auth nonce is the challenge nonce must not return the stored body.
 * Local dummy keys and the mock facilitator only. No live host.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
delete process.env.BASE_RPC_URL;
delete process.env.SETTLEMENT_RPC_URL;
delete process.env.ERC8004_RPC_URL;

import { testIssuerKey } from './helpers/test-issuer-keys.mjs';
import { startMockFacilitator } from '../src/x402-mock-facilitator.js';
import { Wallet } from 'ethers';

process.env.ISSUER_PRIVATE_KEY = testIssuerKey(0).env;

const { url: facUrl, close: closeFac } = await startMockFacilitator();
process.env.ZAN_X402_GATEWAY_URL = facUrl;

const { createApp } = await import('../src/server.js');
const { initAIListener } = await import('../src/ai-listener.js');
const { setChatInferenceForTests } = await import('../src/openai-gateway.js');
const { paidFulfillmentRuns, resetPaidFulfillmentRuns, setReplayLimitsForTests } = await import('../src/paid-response-replay.js');
const { setChainReaderForTests, echoChainReader } = await import('../src/x402-chain-hook.js');
const { canonicalRegisterRecoverMessage } = await import('../src/agent-registry.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'http://localhost:5173';
const SESSION = 'x-xfuel-book-session';
const STATUS = 'x-xfuel-book-session-status';
const POSSESSION = /^[0-9a-f]{64}$/;
const ANSWER = 's1-model-answer-private';
const FROM = `0x${'5a'.repeat(20)}`;
const CHAT = () => ({
  model: 'xfuel/auto',
  messages: [{ role: 'user', content: 'ping' }],
  max_tokens: 16,
});

let server;
let base;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function randomNonce() {
  return `0x${crypto.randomBytes(32).toString('hex')}`;
}

function encodeHeader(body, { space = false } = {}) {
  const json = JSON.stringify(body);
  const text = space ? json.replace('{', '{ ') : json;
  return Buffer.from(text).toString('base64');
}

function standardHeader({ from = FROM, authNonce, signature = `0x${'ab'.repeat(65)}` }) {
  return encodeHeader({
    x402Version: 1,
    payload: {
      signature,
      authorization: {
        from,
        to: process.env.X402_PAY_TO,
        value: '2000',
        validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 3600),
        nonce: authNonce,
      },
    },
  });
}

function decodeHeader(header) {
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
}

async function read(res) {
  const raw = Buffer.from(await res.arrayBuffer());
  const text = raw.toString('utf8');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, raw, text, body, headers: res.headers };
}

async function post(url, { headers = {}, body = {}, payment, nonce } = {}) {
  const h = { 'content-type': 'application/json', origin: ORIGIN, ...headers };
  if (nonce) h['x-payment-nonce'] = nonce;
  if (payment != null) h['x-payment'] = payment;
  return read(await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) }));
}

function nonceOf(body) {
  return body?.accepts?.[0]?.extra?.nonce || null;
}

async function challenge(body = CHAT()) {
  const open = await post(`${base}/v1/chat/completions`, { body });
  assert.equal(open.status, 402, open.text.slice(0, 300));
  const nonce = nonceOf(open.body);
  assert.match(nonce, /^0x[0-9a-f]{64}$/);
  return { nonce, body };
}

function assertNoSession(res, secret, label) {
  assert.equal(res.headers.get(SESSION), null, `${label} session header`);
  assert.equal(res.text.includes(secret), false, `${label} body`);
  for (const [name, value] of res.headers) {
    assert.equal(String(value).includes(secret), false, `${label} ${name}`);
    if (name.toLowerCase() === 'access-control-expose-headers') {
      const exposed = String(value).toLowerCase();
      assert.equal(exposed.includes('x-xfuel-book-session'), false, `${label} cors`);
    }
  }
}

function assertSessionOnlyInHeader(res, secret, label) {
  assert.equal(res.headers.get(SESSION), secret, label);
  assert.equal(res.text.includes(secret), false, `${label} body`);
  for (const [name, value] of res.headers) {
    if (name.toLowerCase() === SESSION) continue;
    assert.equal(String(value).includes(secret), false, `${label} ${name}`);
    if (name.toLowerCase() === 'access-control-expose-headers') {
      assert.equal(String(value).toLowerCase().includes('x-xfuel-book-session'), false, `${label} cors`);
    }
  }
}

function assertRefused(res, secret, answer, label) {
  assert.equal(res.status, 409, `${label} ${res.text.slice(0, 300)}`);
  assert.equal(res.body?.error?.code, 'payment_replayed', label);
  assert.equal(res.text.includes(answer), false, `${label} answer`);
  assertNoSession(res, secret, label);
}

function holdChain() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let notify;
  const started = new Promise((resolve) => { notify = resolve; });
  let armed = false;
  setChainReaderForTests(async (args) => {
    if (!armed) {
      armed = true;
      notify();
      await gate;
    }
    return echoChainReader(args);
  });
  return {
    started,
    release() { release(); },
    restore() { setChainReaderForTests(echoChainReader); },
  };
}

async function untilChainHeld(hold, firstPromise) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 8000); });
  const which = await Promise.race([
    hold.started.then(() => 'started'),
    firstPromise.then(() => 'finished'),
    timeout,
  ]);
  clearTimeout(timer);
  if (which === 'started') return;
  const first = which === 'finished' ? await firstPromise : null;
  throw new Error(`chain confirm did not start (${which}) ${first ? first.text.slice(0, 400) : ''}`);
}

before(async () => {
  await initAIListener();
  setChatInferenceForTests(() => ({
    content: ANSWER,
    provider: 'theta-edgecloud',
    mock: true,
    resolvedModel: 'xfuel/auto',
    raw: null,
  }));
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
  setReplayLimitsForTests(null);
  setChainReaderForTests(echoChainReader);
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await closeFac();
});

test('T1 rebuilt header with auth nonce equal to the challenge returns 409', async () => {
  const { nonce, body } = await challenge();
  const payment = standardHeader({ authNonce: nonce });
  const rebuilt = encodeHeader(decodeHeader(payment));
  assert.equal(rebuilt, payment, 'rebuilt header bytes match the settled header');
  resetPaidFulfillmentRuns();
  const first = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(first.status, 200, first.text.slice(0, 400));
  const secret = first.headers.get(SESSION);
  assert.match(secret, POSSESSION);
  assert.equal(first.text.includes(ANSWER), true);
  const replay = await post(`${base}/v1/chat/completions`, {
    body: { model: 'xfuel/auto', messages: [{ role: 'user', content: 'other-prompt' }], max_tokens: 16 },
    payment: rebuilt,
    nonce,
  });
  assertRefused(replay, secret, ANSWER, 'T1');
  assert.equal(paidFulfillmentRuns(), 1);
});

test('T2 legit retry keeps the body and drops the session', async () => {
  const { nonce, body } = await challenge();
  const payment = standardHeader({ authNonce: randomNonce() });
  resetPaidFulfillmentRuns();
  const first = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(first.status, 200, first.text.slice(0, 400));
  const secret = first.headers.get(SESSION);
  assert.match(secret, POSSESSION);
  const again = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(again.status, 200, again.text.slice(0, 400));
  assert.equal(again.text, first.text, 'T2 body bytes');
  assert.equal(again.body.xfuel.task_id, first.body.xfuel.task_id);
  assert.equal(again.body.xfuel.issuer_signature.jws, first.body.xfuel.issuer_signature.jws);
  assert.equal(again.headers.get('x-xfuel-task-id'), first.headers.get('x-xfuel-task-id'));
  assert.equal(again.headers.get(STATUS), 'issued_once');
  assert.equal(paidFulfillmentRuns(), 1);
  assertNoSession(again, secret, 'T2');
});

test('T3 in-flight waiter matches the spent replay', async () => {
  const stolen = { model: 'xfuel/auto', messages: [{ role: 'user', content: 'inflight-other' }], max_tokens: 16 };

  const pub = await challenge();
  const pubPay = standardHeader({ authNonce: pub.nonce });
  const pubHold = holdChain();
  try {
    resetPaidFulfillmentRuns();
    const firstPromise = post(`${base}/v1/chat/completions`, { body: pub.body, payment: pubPay, nonce: pub.nonce });
    await untilChainHeld(pubHold, firstPromise);
    const replay = await withTimeout(post(`${base}/v1/chat/completions`, {
      body: stolen,
      payment: pubPay,
      nonce: pub.nonce,
    }), 1500, 'T3 public replay');
    pubHold.release();
    const first = await firstPromise;
    assert.equal(first.status, 200, first.text.slice(0, 400));
    const secret = first.headers.get(SESSION);
    assert.match(secret, POSSESSION);
    assertRefused(replay, secret, ANSWER, 'T3 public');
    assert.equal(paidFulfillmentRuns(), 1);
  } finally {
    pubHold.release();
    pubHold.restore();
  }

  const legit = await challenge();
  const legitPay = standardHeader({ authNonce: randomNonce() });
  const legitHold = holdChain();
  try {
    resetPaidFulfillmentRuns();
    const firstPromise = post(`${base}/v1/chat/completions`, {
      body: legit.body,
      payment: legitPay,
      nonce: legit.nonce,
    });
    await untilChainHeld(legitHold, firstPromise);
    let replayDone = false;
    const replayPromise = post(`${base}/v1/chat/completions`, {
      body: legit.body,
      payment: legitPay,
      nonce: legit.nonce,
    }).then((res) => {
      replayDone = true;
      return res;
    });
    await delay(200);
    assert.equal(replayDone, false, 'T3 legit replay waits for the first response');
    legitHold.release();
    const [first, again] = await Promise.all([firstPromise, replayPromise]);
    assert.equal(first.status, 200, first.text.slice(0, 400));
    assert.equal(again.status, 200, again.text.slice(0, 400));
    assert.equal(again.text, first.text, 'T3 body bytes');
    assert.equal(again.body.xfuel.task_id, first.body.xfuel.task_id);
    assert.equal(again.body.xfuel.issuer_signature.jws, first.body.xfuel.issuer_signature.jws);
    assert.equal(paidFulfillmentRuns(), 1);
    assertNoSession(again, first.headers.get(SESSION), 'T3 legit');
  } finally {
    legitHold.release();
    legitHold.restore();
  }
});

test('T4 the session is only on the first response header', async () => {
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  assert.match(llms, /returns the book session once/);
  assert.match(llms, /not on retries/);
  assert.match(llms, /Recover it by wallet signature/);

  const gateway = readFileSync(join(HERE, '../src/openai-gateway.js'), 'utf8');
  const capture = gateway.slice(
    gateway.indexOf('function captureReplayHeaders'),
    gateway.indexOf('function sendStoredPaidResponse'),
  );
  assert.match(gateway, /const POSSESSION_REPLAY_DENY = new Set\(\[\s*BOOK_SESSION_HEADER,/);
  assert.match(capture, /possessionReplayHeader\(name\)/);
  const cors = readFileSync(join(HERE, '../src/server.js'), 'utf8');
  const expose = cors.slice(cors.indexOf("res.header('Access-Control-Expose-Headers'"));
  assert.equal(expose.slice(0, 800).includes('x-xfuel-book-session'), false);

  const { nonce, body } = await challenge();
  const payment = standardHeader({ authNonce: randomNonce() });
  const first = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(first.status, 200, first.text.slice(0, 400));
  const secret = first.headers.get(SESSION);
  assert.match(secret, POSSESSION);
  assert.equal(first.headers.get(STATUS), null);
  assertSessionOnlyInHeader(first, secret, 'T4 first');

  const again = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(again.status, 200, again.text.slice(0, 300));
  assert.equal(again.headers.get(STATUS), 'issued_once');
  assert.notEqual(again.headers.get(STATUS), secret);
  assertNoSession(again, secret, 'T4 replay');

  const streamed = await challenge({ ...CHAT(), stream: true });
  const streamPay = standardHeader({ authNonce: randomNonce() });
  const sse = await post(`${base}/v1/chat/completions`, {
    body: streamed.body,
    payment: streamPay,
    nonce: streamed.nonce,
  });
  assert.equal(sse.status, 200, sse.text.slice(0, 300));
  assert.match(sse.headers.get('content-type') || '', /text\/event-stream/);
  const streamSecret = sse.headers.get(SESSION);
  assert.match(streamSecret, POSSESSION);
  assertSessionOnlyInHeader(sse, streamSecret, 'T4 sse');
  const sseReplay = await post(`${base}/v1/chat/completions`, {
    body: streamed.body,
    payment: streamPay,
    nonce: streamed.nonce,
  });
  assertRefused(sseReplay, streamSecret, ANSWER, 'T4 sse replay');

  setChatInferenceForTests(() => ({
    content: '',
    provider: 'none',
    mock: true,
    resolvedModel: 'xfuel/auto',
    raw: null,
    error: { status: 503, code: 'inference_failed', message: 'forced test failure' },
  }));
  try {
    const failed = await challenge();
    const failPay = standardHeader({ authNonce: randomNonce() });
    const failure = await post(`${base}/v1/chat/completions`, {
      body: failed.body,
      payment: failPay,
      nonce: failed.nonce,
    });
    assert.equal(failure.status, 503, failure.text.slice(0, 400));
    const failureSecret = failure.headers.get(SESSION);
    assert.match(failureSecret, POSSESSION);
    assertSessionOnlyInHeader(failure, failureSecret, 'T4 failure');
    const failureReplay = await post(`${base}/v1/chat/completions`, {
      body: failed.body,
      payment: failPay,
      nonce: failed.nonce,
    });
    assert.equal(failureReplay.status, 503, failureReplay.text.slice(0, 300));
    assert.equal(failureReplay.text, failure.text);
    assert.equal(failureReplay.headers.get(STATUS), 'issued_once');
    assertNoSession(failureReplay, failureSecret, 'T4 failure replay');
  } finally {
    setChatInferenceForTests(() => ({
      content: ANSWER,
      provider: 'theta-edgecloud',
      mock: true,
      resolvedModel: 'xfuel/auto',
      raw: null,
    }));
  }
});

test('T5 after the replay TTL the retry is 409', async () => {
  setReplayLimitsForTests({ ttlMs: 200 });
  try {
    const { nonce, body } = await challenge();
    const payment = standardHeader({ authNonce: randomNonce() });
    const first = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
    assert.equal(first.status, 200, first.text.slice(0, 400));
    const secret = first.headers.get(SESSION);
    assert.match(secret, POSSESSION);
    await delay(400);
    const again = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
    assertRefused(again, secret, ANSWER, 'T5');
  } finally {
    setReplayLimitsForTests(null);
  }
});

test('T6 wallet-signed recover issues the session after a lost first response', async () => {
  const wallet = Wallet.createRandom();
  const { nonce, body } = await challenge();
  const payment = standardHeader({ from: wallet.address, authNonce: randomNonce() });
  const first = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(first.status, 200, first.text.slice(0, 500));
  const secret = first.headers.get(SESSION);
  assert.match(secret, POSSESSION);
  const lost = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(lost.status, 200, lost.text.slice(0, 300));
  assertNoSession(lost, secret, 'T6 retry');

  const taskId = first.body.xfuel.task_id;
  const agentId = first.headers.get('x-xfuel-agent-id');
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await wallet.signMessage(
    canonicalRegisterRecoverMessage(taskId, wallet.address, timestamp),
  );
  const reg = await post(`${base}/v1/agents/register`, {
    body: {
      agentWallet: wallet.address,
      task_id: taskId,
      wallet_signature: signature,
      signature_timestamp: timestamp,
    },
  });
  assert.equal(reg.status, 200, reg.text.slice(0, 500));
  assert.equal(reg.body.session, secret);
  assert.equal(String(reg.body.agent_id), agentId);
  const book = await read(await fetch(`${base}/v1/agents/${reg.body.agent_id}/book`, {
    headers: { 'x-xfuel-session': reg.body.session, origin: ORIGIN },
  }));
  assert.equal(book.status, 200, book.text.slice(0, 300));
  assert.ok(Array.isArray(book.body.entries));
});

test('T7 header shape variants stay 409 and do not burn a legit copy', async () => {
  const { nonce, body } = await challenge();
  const payment = standardHeader({ authNonce: nonce });
  const first = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assert.equal(first.status, 200, first.text.slice(0, 400));
  const secret = first.headers.get(SESSION);
  const parsed = decodeHeader(payment);
  const auth = parsed.payload.authorization;
  const reordered = encodeHeader({
    payload: {
      authorization: {
        nonce: auth.nonce,
        validBefore: auth.validBefore,
        validAfter: auth.validAfter,
        value: auth.value,
        to: auth.to,
        from: auth.from,
      },
      signature: parsed.payload.signature,
    },
    x402Version: 1,
  });
  assert.notEqual(reordered, payment);
  const spaced = encodeHeader(parsed, { space: true });
  assert.notEqual(spaced, payment);
  const upperOpen = await challenge();
  const upperPay = standardHeader({
    authNonce: `0x${upperOpen.nonce.slice(2).toUpperCase()}`,
  });
  const upperFirst = await post(`${base}/v1/chat/completions`, {
    body: upperOpen.body,
    payment: upperPay,
    nonce: upperOpen.nonce,
  });
  assert.equal(upperFirst.status, 200, upperFirst.text.slice(0, 400));
  const upperSecret = upperFirst.headers.get(SESSION);
  assert.match(upperSecret, POSSESSION);

  const variants = [
    ['key order', reordered, nonce, secret],
    ['whitespace', spaced, nonce, secret],
    ['challenge without 0x', payment, nonce.slice(2), secret],
    ['auth nonce case', upperPay, upperOpen.nonce, upperSecret],
  ];
  for (const [label, header, presented, session] of variants) {
    const got = await post(`${base}/v1/chat/completions`, {
      body: { model: 'xfuel/auto', messages: [{ role: 'user', content: label }], max_tokens: 16 },
      payment: header,
      nonce: presented,
    });
    assertRefused(got, session, ANSWER, `T7 ${label}`);
  }
  const exact = await post(`${base}/v1/chat/completions`, { body, payment, nonce });
  assertRefused(exact, secret, ANSWER, 'T7 exact rebuild');

  const legit = await challenge();
  const legitPay = standardHeader({ authNonce: randomNonce() });
  resetPaidFulfillmentRuns();
  const legitFirst = await post(`${base}/v1/chat/completions`, {
    body: legit.body,
    payment: legitPay,
    nonce: legit.nonce,
  });
  assert.equal(legitFirst.status, 200, legitFirst.text.slice(0, 300));
  const legitParsed = decodeHeader(legitPay);
  const legitAuth = legitParsed.payload.authorization;
  const legitReordered = encodeHeader({
    x402Version: 1,
    payload: {
      signature: legitParsed.payload.signature,
      authorization: {
        nonce: legitAuth.nonce,
        from: legitAuth.from,
        to: legitAuth.to,
        value: legitAuth.value,
        validAfter: legitAuth.validAfter,
        validBefore: legitAuth.validBefore,
      },
    },
  });
  const missed = await post(`${base}/v1/chat/completions`, {
    body: legit.body,
    payment: legitReordered,
    nonce: legit.nonce,
  });
  assertRefused(missed, legitFirst.headers.get(SESSION), ANSWER, 'T7 legit variant');
  const kept = await post(`${base}/v1/chat/completions`, {
    body: legit.body,
    payment: legitPay,
    nonce: legit.nonce,
  });
  assert.equal(kept.status, 200, kept.text.slice(0, 300));
  assert.equal(kept.text, legitFirst.text);
  assert.equal(paidFulfillmentRuns(), 1);
  assertNoSession(kept, legitFirst.headers.get(SESSION), 'T7 legit kept');
});

test('T8 digest compare stays timingSafeEqual and G runs before the waiter', async () => {
  const settle = readFileSync(join(HERE, '../src/x402-settle.js'), 'utf8');
  const digest = settle.slice(settle.indexOf('function digestEqual'), settle.indexOf('function replayAllowed'));
  assert.match(digest, /return crypto\.timingSafeEqual\(Buffer\.from\(left\), Buffer\.from\(right\)\)/);
  const decide = settle.slice(settle.indexOf('function decideReplay'), settle.indexOf('function awaitInflight'));
  assert.ok(decide.indexOf('publicAuthNonceReplay(') >= 0);
  assert.ok(decide.indexOf('publicAuthNonceReplay(') < decide.indexOf('replayBytesReady'));
  const inflight = settle.slice(settle.indexOf("if (claim.reason === 'payment_in_flight')"));
  const guardAt = inflight.indexOf('publicAuthNonceReplay(');
  const waitAt = inflight.indexOf('awaitInflight(');
  assert.ok(guardAt >= 0 && waitAt > guardAt, 'G before the waiter');

  const { nonce, body } = await challenge();
  const payment = standardHeader({ authNonce: nonce });
  const hold = holdChain();
  try {
    const firstPromise = post(`${base}/v1/chat/completions`, { body, payment, nonce });
    await untilChainHeld(hold, firstPromise);
    const started = Date.now();
    const replay = await withTimeout(post(`${base}/v1/chat/completions`, {
      body: { model: 'xfuel/auto', messages: [{ role: 'user', content: 'while-held' }], max_tokens: 16 },
      payment,
      nonce,
    }), 1500, 'T8 replay');
    assert.ok(Date.now() - started < 1500);
    assert.equal(replay.status, 409, replay.text.slice(0, 300));
    assert.equal(replay.headers.get(SESSION), null);
    assert.equal(replay.text.includes(ANSWER), false);
    hold.release();
    const first = await firstPromise;
    assert.equal(first.status, 200, first.text.slice(0, 400));
    assert.match(first.headers.get(SESSION), POSSESSION);
    assert.equal(replay.text.includes(first.headers.get(SESSION)), false);
  } finally {
    hold.release();
    hold.restore();
  }
});
