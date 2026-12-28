/**
 * Read-only acceptance evidence packet route.
 * Flag default OFF. Possession-gated. Round-trip through packages/verify.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-packet-'));
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_METER_V1 = 'true';
process.env.X402_PAY_TO = '0xBasetreasury';
process.env.X402_NETWORK = 'base';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.AGENTS_DIR = path.join(tmp, 'agents');
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-acceptance-packet-secret';
delete process.env.CHIT_BUYER_ACCEPTANCE_ENABLED;
delete process.env.CHIT_ACCEPTANCE_PACKET_ENABLED;
process.env.OPS_ADMIN_TOKEN = 'test-acceptance-packet-ops';

const { createApp } = await import('../src/server.js');
const flags = await import('../src/x402-flags.js');
const engine = await import('../src/buyer-acceptance.js');
const store = await import('../src/buyer-acceptance-store.js');
const chain = await import('../src/buyer-acceptance-chain.js');
const packetApi = await import('../src/acceptance-evidence-packet.js');
const { signJws, initIssuerKey, getIssuerPublicKeyJwk, getIssuerKid, verifyJws } = await import('../src/issuer-key.js');
const { isCanonicalCompactEs256 } = await import('../src/jws-canonical.js');
const { publicHealthBody } = await import('../src/public-metrics.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const verifyPacketApi = await import('../../../packages/verify/dist/acceptance-evidence-packet.js');

const verifyAcceptanceEvidencePacket = verifyPacketApi.evaluateAcceptanceEvidencePacket;

const PACKET_FLAG = 'CHIT_ACCEPTANCE_PACKET_ENABLED';
const ACCEPT_FLAG = 'CHIT_BUYER_ACCEPTANCE_ENABLED';
const ACCEPT_DIR_FLAG = 'CHIT_BUYER_ACCEPTANCE_DIR';
const REQUEST_TIMEOUT_MS = 5000;
const parseAcceptancePacketQuery = packetApi.parsePacketReceiptTarget;
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const BUYER_KEY = `0x${'77'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const PAYMENT_TS = 1_700_000_000;
const WINDOW_S = 90;

const buyer = new ethers.Wallet(BUYER_KEY);

let server;
let base;
let app;
let identity;
let otherIdentity;
let live;
let seq = 0;
const reversalTxs = new Set();

function storeOpts() {
  return { env: process.env, ledgerDir: process.env.AGENTS_DIR };
}

async function json(res) {
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
}

function requestSignal() {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

function callNoThrow(fn) {
  try {
    return fn();
  } catch (err) {
    assert.fail(`unexpected throw: ${err.message}`);
  }
}

async function callNoThrowAsync(fn) {
  try {
    return await fn();
  } catch (err) {
    assert.fail(`unexpected throw: ${err.message}`);
  }
}

function signReceiptClaims(claims) {
  initIssuerKey();
  return signJws(claims, { typ: 'chit402-receipt+jwt' }).jws;
}

function builderOpts() {
  return { env: process.env, ledgerDir: process.env.AGENTS_DIR };
}

function assertPaymentTx(packet, expected) {
  assert.ok(packet.payment_ref, 'expected payment_ref');
  assert.strictEqual(packet.payment_ref.tx_hash, expected);
}

function dropDurableTask(taskId) {
  const store = getAIListener().activeTasks;
  store.delete(taskId);
  const file = path.join(process.env.TASK_STORE_DIR, `${encodeURIComponent(taskId)}.json`);
  fs.rmSync(file, { force: true });
  assert.strictEqual(store.has(taskId), false);
  assert.strictEqual(store.get(taskId), undefined);
}

function foreignSignedReceiptJws(claims) {
  initIssuerKey();
  const issued = signJws(claims, { typ: 'chit402-receipt+jwt' });
  const [header, payload] = issued.jws.split('.');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

async function getJson(url, headers = {}) {
  return json(await fetch(url, { headers, signal: requestSignal() }));
}

function enablePacket(value = '1') {
  process.env[PACKET_FLAG] = value;
}

function disablePacket() {
  delete process.env[PACKET_FLAG];
}

function enableAcceptance() {
  process.env[ACCEPT_FLAG] = '1';
}

function disableAcceptance() {
  delete process.env[ACCEPT_FLAG];
}

function liveState(overrides = {}) {
  return {
    amount: '2000',
    code: '0x',
    auth: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: PAYMENT_TS },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 10 },
    reversal: {
      amount: '500',
      payment_block: { number: 110, hash: REV_HASH, timestamp: PAYMENT_TS + 200 },
    },
    failRpc: false,
    ...overrides,
  };
}

function installReader() {
  const reader = async (req) => {
    if (live.failRpc) return { rpc_error: true };
    if (req?.head_only) return { finalized: live.finalized };
    const tx = String(req?.tx_hash || '').toLowerCase();
    const reversing = reversalTxs.has(tx);
    const amount = reversing ? live.reversal.amount : live.amount;
    const payment_block = reversing ? live.reversal.payment_block : live.payment_block;
    return {
      found: true,
      extracted: {
        authorizationKey: live.auth,
        amount,
        log_index: req.log_index,
        payer: live.auth.authorizer,
        payee: PAYEE,
      },
      transfer: {
        token: live.auth.token,
        from: reversing ? PAYEE : live.auth.authorizer,
        to: reversing ? live.auth.authorizer : PAYEE,
        amount,
        log_index: req.log_index,
      },
      code: live.code,
      status: 1,
      receipt: { status: '0x1', blockHash: payment_block.hash },
      payment_block,
      finalized: live.finalized,
    };
  };
  chain.setBuyerAcceptanceChainReaderForTests(reader);
  if (app) app.locals.buyerAcceptanceChainReader = reader;
}

function nextIds() {
  seq += 1;
  const hex = seq.toString(16).padStart(2, '0');
  return {
    taskId: `packet-task-${seq}`,
    tx: `0x${hex.repeat(32)}`.slice(0, 66),
    revTx: `0xcd${hex.repeat(31)}`.slice(0, 66),
    nonce: `${hex}${'11'.repeat(31)}`.slice(0, 64),
  };
}

function receiptJws(ids, extra = {}) {
  initIssuerKey();
  const claims = {
    task_id: ids.taskId,
    payment: {
      ref: `base:${ids.tx}`,
      rail: 'usdc',
      amount: '2000',
      log_index: 3,
    },
    route: { hub: 'akash', model: 'xfuel/auto' },
    offer_window_s: WINDOW_S,
    ...extra,
  };
  return signJws(claims, { typ: 'chit402-receipt+jwt' }).jws;
}

async function persistReceipt(agent, ids, jws) {
  const appended = await app.locals.__test.usageSettled.append({
    task_id: ids.taskId,
    payment: {
      rail: 'usdc',
      ref: `base:${ids.tx}`,
      collected: true,
      gross_amount: '2000',
      log_index: 3,
    },
    route: { hub: 'akash', model: 'xfuel/auto' },
  }, { agentId: agent.agent_id });
  assert.equal(appended.ok, true, appended.reason);
  getAIListener().activeTasks.set(ids.taskId, {
    taskId: ids.taskId,
    status: 'completed',
    issuerSignature: { jws },
    intent: { paymentRef: `base:${ids.tx}` },
    meta: { agentId: agent.agent_id, agent_id: agent.agent_id },
  });
  return {
    jws,
    receipt_ref: engine.receiptRefFromJws(jws),
    payment_ref: { chain_id: 8453, tx_hash: ids.tx, log_index: 3 },
    ids,
  };
}

async function signedAcceptance(agent, receipt, nonce) {
  const fields = {
    receipt_ref: receipt.receipt_ref,
    payment_ref: receipt.payment_ref,
    received_digest: RECEIVED,
    outcome: 'accept',
    signed_at: PAYMENT_TS + 5,
    row_nonce: nonce,
  };
  const typed = engine.acceptanceTypedMessage({
    ...fields,
    window_s: null,
  });
  const buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return {
    session: agent.session,
    receipt_jws: receipt.jws,
    ...fields,
    buyer_sig,
    signer: buyer.address,
  };
}

async function postJson(pathname, body, headers = {}) {
  return json(await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: requestSignal(),
  }));
}

function packetUrl(agent, query) {
  const params = new URLSearchParams(query);
  return `${base}/v1/agents/${agent.agent_id}/book/acceptance/packet?${params}`;
}

async function getPacket(agent, query, headers = {}) {
  return getJson(packetUrl(agent, query), {
    'x-xfuel-session': agent.session,
    ...headers,
  });
}

function ledgerRow(taskId) {
  return app.locals.__test.usageSettled.findByTask(taskId);
}

function journalPath(agentId, dir = path.join(process.env.AGENTS_DIR, 'buyer-acceptance')) {
  return path.join(dir, `${agentId}.jsonl`);
}

function writeJournal(agentId, rows, dir) {
  const file = journalPath(agentId, dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function clockCtx(overrides = {}) {
  return {
    receipt_ref: 'aa'.repeat(32),
    offer_window_s: WINDOW_S,
    payment_block: { timestamp: PAYMENT_TS },
    clock: {
      timestamp: PAYMENT_TS + 10,
      block_number: 120,
      block_hash: FINAL_HASH,
    },
    ...overrides,
  };
}

function digestOf(label) {
  return label.repeat(64).slice(0, 64);
}

function issuerHeaders() {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${process.env.OPS_ADMIN_TOKEN}`,
  };
}

function trust() {
  const jwk = getIssuerPublicKeyJwk();
  return {
    jwks: { keys: [jwk] },
    trustedKids: [getIssuerKid()],
    offline: true,
  };
}

async function verifyHttpPacket(packet) {
  return verifyAcceptanceEvidencePacket({
    document: packet,
    ...trust(),
  });
}

function assertPacketHeaders(res) {
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const vary = String(res.headers.get('vary') || '');
  assert.equal(vary.includes('Authorization'), true);
  assert.equal(vary.includes('Cookie'), true);
}

before(async () => {
  initIssuerKey();
  await initAIListener();
  app = await createApp();
  identity = app.locals.__test.agentRegistry.allocate({ taskId: 'acceptance-packet-book' });
  otherIdentity = app.locals.__test.agentRegistry.allocate({ taskId: 'acceptance-packet-other' });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  chain.clearBuyerAcceptanceChainReaderForTests();
  disablePacket();
  disableAcceptance();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  disablePacket();
  disableAcceptance();
  delete process.env[ACCEPT_DIR_FLAG];
  delete process.env.ISSUER_SIGNER;
  live = liveState();
  installReader();
  store.resetBuyerAcceptanceStoreOpenCount();
  const dir = path.join(process.env.AGENTS_DIR, 'buyer-acceptance');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('packet flag defaults off, stays silent on /health, and flag-off GET is an unmatched 404', async () => {
  assert.equal(flags.acceptancePacketEnabled({}), false);
  assert.equal(flags.acceptancePacketEnabled({ [PACKET_FLAG]: 'yes' }), false);
  assert.equal(flags.acceptancePacketEnabled({ [PACKET_FLAG]: 'TRUE' }), false);
  assert.equal(flags.acceptancePacketEnabled({ [PACKET_FLAG]: '2' }), false);
  assert.equal(flags.acceptancePacketEnabled({ [PACKET_FLAG]: 'true' }), true);
  assert.equal(flags.acceptancePacketEnabled({ [PACKET_FLAG]: '1' }), true);

  const health = JSON.stringify(publicHealthBody({}));
  assert.equal(health.includes('ACCEPTANCE_PACKET'), false);
  assert.equal(health.includes('acceptance_packet'), false);
  const healthOff = await getJson(`${base}/health`);
  assert.equal(healthOff.status, 200);
  assert.equal(healthOff.text.includes('ACCEPTANCE_PACKET'), false);
  assert.equal(healthOff.text.includes('acceptance_packet'), false);

  const unmatched = await getJson(`${base}/v1/agents/${identity.agent_id}/book/does-not-exist`, {
    'x-xfuel-session': identity.session,
  });
  const missing = await getJson(
    `${base}/v1/agents/${identity.agent_id}/book/acceptance/packet?receipt_ref=${'aa'.repeat(32)}`,
    { 'x-xfuel-session': identity.session },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.text, '{"error":"not_found"}');
  assert.equal(missing.text, unmatched.text);
  assert.equal(missing.headers.get('cache-control'), unmatched.headers.get('cache-control'));

  process.env[PACKET_FLAG] = 'yes';
  const stillOff = await getJson(
    `${base}/v1/agents/${identity.agent_id}/book/acceptance/packet?receipt_ref=${'aa'.repeat(32)}`,
    { 'x-xfuel-session': identity.session },
  );
  assert.equal(stillOff.status, 404);
  assert.equal(stillOff.text, unmatched.text);

  enablePacket('1');
  const healthOn = await getJson(`${base}/health`);
  assert.equal(healthOn.status, 200);
  assert.equal(healthOn.text, healthOff.text);
  disablePacket();

  assert.equal(store.buyerAcceptanceStoreOpenCount(), 0);
  assert.equal(store.buyerAcceptanceDirExists(storeOpts()), false);
});

test('query target parsing fails closed without echoing input', () => {
  assert.equal(packetApi.parsePacketReceiptTarget({}).error, 'receipt_target_required');
  assert.equal(packetApi.parsePacketReceiptTarget({ receipt_ref: 'nope' }).error, 'invalid_receipt_ref');
  assert.equal(packetApi.parsePacketReceiptTarget({
    receipt_ref: 'aa'.repeat(32),
    receipt_id: 'packet-task-1',
  }).error, 'receipt_target_required');
  const ok = packetApi.parsePacketReceiptTarget({ receipt_ref: `0x${'ab'.repeat(32)}` });
  assert.equal(ok.ok, true);
  assert.equal(ok.receipt_ref, 'ab'.repeat(32));
});

test('unauthenticated, wrong agent, missing, malformed, and unknown receipts fail closed', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const jws = receiptJws(ids);
  const receipt = await persistReceipt(identity, ids, jws);

  const noSession = await getJson(packetUrl(identity, { receipt_ref: receipt.receipt_ref }));
  assert.equal(noSession.status, 401);
  assertPacketHeaders(noSession);

  const wrongAgent = await getJson(packetUrl(identity, { receipt_ref: receipt.receipt_ref }), {
    'x-xfuel-session': otherIdentity.session,
  });
  assert.equal(wrongAgent.status, 403);

  const otherReceiptIds = nextIds();
  const otherJws = receiptJws(otherReceiptIds);
  const otherReceipt = await persistReceipt(otherIdentity, otherReceiptIds, otherJws);
  const stolen = await getPacket(identity, { receipt_ref: otherReceipt.receipt_ref });
  assert.equal(stolen.status, 404);
  assert.equal(stolen.text.includes(otherReceipt.receipt_ref), false);
  assert.equal(stolen.body.error, 'not_found');

  const missing = await getPacket(identity, {});
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error, 'receipt_target_required');

  const malformed = await getPacket(identity, { receipt_ref: 'not-a-receipt-ref' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.text.includes('not-a-receipt-ref'), false);

  const unknownRef = 'ff'.repeat(32);
  const unknown = await getPacket(identity, { receipt_ref: unknownRef });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.text.includes(unknownRef), false);

  const unknownId = await getPacket(identity, { receipt_id: 'missing-packet-receipt' });
  assert.equal(unknownId.status, 404);
  assert.equal(unknownId.text.includes('missing-packet-receipt'), false);
});

test('owned receipt packet is read-only and carries security headers', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  const beforeOpen = store.buyerAcceptanceStoreOpenCount();
  const packet = await getPacket(identity, { receipt_id: ids.taskId });
  assert.equal(packet.status, 200, packet.text);
  assertPacketHeaders(packet);
  assert.equal(packet.body.schema, 'chit402.acceptance_evidence_packet.v1');
  assert.equal(packet.body.receipt_ref, receipt.receipt_ref);
  assert.equal(packet.body.receipt_jws, receipt.jws);
  assert.equal(Array.isArray(packet.body.rows), true);
  assert.equal(typeof packet.body.issuer_jws, 'string');
  assert.equal(typeof packetApi.canonicalAcceptancePacketDigest(packet.body), 'string');
  const afterRows = store.readBuyerAcceptanceRows(identity.agent_id, storeOpts());
  assert.deepEqual(afterRows, []);
  assert.equal(store.buyerAcceptanceFileExists(identity.agent_id, storeOpts()), false);
  assert.equal(store.buyerAcceptanceStoreOpenCount() >= beforeOpen, true);
});

async function roundTrip(label, setup) {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  await setup(ids, receipt);
  const packet = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.equal(packet.status, 200, `${label}: ${packet.text}`);
  const verified = await verifyHttpPacket(packet.body);
  assert.equal(verified.exit_code, 0, `${label}: ${JSON.stringify(verified)}`);
  assert.equal(verified.derived_state, packet.body.derived_state);
  assert.equal(verified.release_hint, packet.body.release_hint);
  return { packet, verified, receipt, ids };
}

test('pending packet round-trips as unaccepted with release_hint none', async () => {
  const { packet, verified } = await roundTrip('pending', async () => {});
  assert.equal(packet.body.derived_state, 'unaccepted');
  assert.equal(packet.body.release_hint, 'none');
  assert.equal(verified.derived_state, 'unaccepted');
  assert.equal(verified.release_hint, 'none');
});

test('accepted packet round-trips as accepted with release_to_seller', async () => {
  const { packet, verified } = await roundTrip('accepted', async (ids, receipt) => {
    const written = await postJson(
      `/v1/agents/${identity.agent_id}/book/acceptance`,
      await signedAcceptance(identity, receipt, ids.nonce),
    );
    assert.equal(written.status, 200, written.text);
  });
  assert.equal(packet.body.derived_state, 'accepted');
  assert.equal(packet.body.release_hint, 'release_to_seller');
  assert.equal(verified.trigger.kind, 'acceptance');
});

test('open dispute packet round-trips as disputed and frozen', async () => {
  const { packet } = await roundTrip('open-dispute', async (ids, receipt) => {
    const accepted = await postJson(
      `/v1/agents/${identity.agent_id}/book/acceptance`,
      await signedAcceptance(identity, receipt, ids.nonce),
    );
    assert.equal(accepted.status, 200, accepted.text);
    const disputeFields = {
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      points_to: accepted.body.row.row_digest,
      reason: 'wrong_model',
      row_nonce: `${ids.nonce.slice(0, 62)}12`,
    };
    const buyer_sig = await buyer.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage(disputeFields),
    );
    const disputed = await postJson(`/v1/agents/${identity.agent_id}/book/acceptance/dispute`, {
      session: identity.session,
      ...disputeFields,
      buyer_sig,
      signer: buyer.address,
    });
    assert.equal(disputed.status, 200, disputed.text);
  });
  assert.equal(packet.body.derived_state, 'disputed');
  assert.equal(packet.body.release_hint, 'frozen');
});

test('resolved dispute packet round-trips from the buyer-signed outcome', async () => {
  const { packet } = await roundTrip('resolved-dispute', async (ids, receipt) => {
    const disputeFields = {
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      points_to: receipt.receipt_ref,
      reason: 'wrong_model',
      row_nonce: `${ids.nonce.slice(0, 62)}12`,
    };
    const disputeSig = await buyer.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage(disputeFields),
    );
    const disputed = await postJson(`/v1/agents/${identity.agent_id}/book/acceptance/dispute`, {
      session: identity.session,
      receipt_jws: receipt.jws,
      ...disputeFields,
      buyer_sig: disputeSig,
      signer: buyer.address,
    });
    assert.equal(disputed.status, 200, disputed.text);
    const resolutionFields = {
      points_to: disputed.body.row.row_digest,
      resolution: 'rejected',
      evidence_digest: '44'.repeat(32),
      row_nonce: `${ids.nonce.slice(0, 62)}13`,
    };
    const resolutionSig = await buyer.signTypedData(
      engine.RESOLUTION_DOMAIN,
      engine.RESOLUTION_TYPES,
      engine.resolutionTypedMessage(resolutionFields),
    );
    const resolved = await postJson(
      `/v1/agents/${identity.agent_id}/book/acceptance/resolution`,
      { ...resolutionFields, buyer_sig: resolutionSig },
      issuerHeaders(),
    );
    assert.equal(resolved.status, 200, resolved.text);
  });
  assert.equal(packet.body.derived_state, 'unaccepted');
  assert.equal(packet.body.release_hint, 'release_to_seller');
});

test('reversed packet round-trips as reversed with refund_to_buyer', async () => {
  const { packet } = await roundTrip('reversed', async (ids, receipt) => {
    const accepted = await postJson(
      `/v1/agents/${identity.agent_id}/book/acceptance`,
      await signedAcceptance(identity, receipt, ids.nonce),
    );
    assert.equal(accepted.status, 200, accepted.text);
    reversalTxs.add(ids.revTx);
    const reversed = await postJson(
      `/v1/agents/${identity.agent_id}/book/acceptance/reversal`,
      {
        points_to: accepted.body.row.row_digest,
        kind: 'reversal',
        amount: '500',
        tx_hash: ids.revTx,
        log_index: 1,
        block_number: 110,
        block_hash: REV_HASH,
        row_nonce: `${ids.nonce.slice(0, 62)}14`,
      },
      issuerHeaders(),
    );
    assert.equal(reversed.status, 200, reversed.text);
  });
  assert.equal(packet.body.derived_state, 'reversed');
  assert.equal(packet.body.release_hint, 'refund_to_buyer');
});

test('timeout packet round-trips as timed_out_released', async () => {
  live = liveState({
    finalized: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + WINDOW_S },
  });
  installReader();
  const { packet, verified } = await roundTrip('timeout', async () => {});
  assert.equal(packet.body.derived_state, 'timed_out_released');
  assert.equal(packet.body.release_hint, 'release_to_seller');
  assert.equal(verified.derived_label, 'silence: the seller window passed with no answer');
});

test('mutating a returned packet field fails verifyAcceptanceEvidencePacket closed', async () => {
  const { packet } = await roundTrip('tamper', async (ids, receipt) => {
    const written = await postJson(
      `/v1/agents/${identity.agent_id}/book/acceptance`,
      await signedAcceptance(identity, receipt, ids.nonce),
    );
    assert.equal(written.status, 200, written.text);
  });
  const tampered = structuredClone(packet.body);
  tampered.derived_state = 'timed_out_released';
  const verified = await verifyHttpPacket(tampered);
  assert.equal(verified.exit_code, 1);
  assert.equal(verified.result, 'invalid');
  assert.equal(verified.release_hint, 'none');
});

test('owned receipt with a missing signature fails closed as unavailable', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const jws = receiptJws(ids);
  const receipt = await persistReceipt(identity, ids, jws);
  getAIListener().activeTasks.set(ids.taskId, {
    taskId: ids.taskId,
    status: 'completed',
    intent: { paymentRef: `base:${ids.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });

  const byId = await getPacket(identity, { receipt_id: ids.taskId });
  assert.equal(byId.status, 503);
  assert.equal(byId.body.error, 'unavailable');
  assert.equal(byId.text.includes(ids.taskId), false);

  const byRef = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.equal(byRef.status, 503);
  assert.equal(byRef.body.error, 'unavailable');
  assert.equal(byRef.text.includes(receipt.receipt_ref), false);

  getAIListener().activeTasks.set(ids.taskId, {
    taskId: ids.taskId,
    status: 'completed',
    issuerSignature: { jws },
    intent: { paymentRef: `base:${ids.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });
});

test('packet includes stored rows when the acceptance write flag is off', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  const written = await postJson(
    `/v1/agents/${identity.agent_id}/book/acceptance`,
    await signedAcceptance(identity, receipt, ids.nonce),
  );
  assert.equal(written.status, 200, written.text);
  disableAcceptance();

  const packet = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.equal(packet.status, 200, packet.text);
  assert.equal(packet.body.rows.length, 1);
  assert.equal(packet.body.derived_state, 'accepted');
  assert.equal(packet.body.release_hint, 'release_to_seller');
  const verified = await verifyHttpPacket(packet.body);
  assert.equal(verified.exit_code, 0, JSON.stringify(verified));
  assert.equal(verified.derived_state, 'accepted');
});

test('pending chain finality fails the packet closed without a client error', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  live = liveState({
    finalized: { number: 50, hash: FINAL_HASH, timestamp: PAYMENT_TS + 10 },
  });
  installReader();

  const pending = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.equal(pending.status, 503);
  assert.equal(pending.body.error, 'unavailable');
  assert.equal(pending.text.includes('payment_not_finalized'), false);
  assert.equal(pending.text.includes(receipt.receipt_ref), false);
});

test('packet flag truth table accepts only exact true or 1', () => {
  assert.strictEqual(flags.acceptancePacketEnabled({ [PACKET_FLAG]: 'true' }), true);
  assert.strictEqual(flags.acceptancePacketEnabled({ [PACKET_FLAG]: '1' }), true);
  for (const value of ['TRUE', 'yes', 'on', '0', 'false', '', ' true ', undefined]) {
    assert.strictEqual(flags.acceptancePacketEnabled({ [PACKET_FLAG]: value }), false);
  }
  assert.strictEqual(flags.acceptancePacketEnabled({}), false);
});

test('query parser fails closed for null, arrays, both targets, and bad ids', () => {
  const cases = [
    [null, 'receipt_target_required'],
    [undefined, 'receipt_target_required'],
    [{}, 'receipt_target_required'],
    [{ receipt_id: { foo: 1 } }, 'invalid_receipt_id'],
    [{ receipt_id: ['a'] }, 'invalid_receipt_id'],
    [{ receipt_ref: [`0x${'ab'.repeat(32)}`] }, 'invalid_receipt_ref'],
    [{ receipt_id: 'x', receipt_ref: `0x${'ab'.repeat(32)}` }, 'receipt_target_required'],
    [{ receipt_id: '   ' }, 'invalid_receipt_id'],
    [{ receipt_ref: '   ' }, 'invalid_receipt_ref'],
    [{ receipt_ref: 'not-hex' }, 'invalid_receipt_ref'],
    [{ receipt_ref: 'ab'.repeat(31) }, 'invalid_receipt_ref'],
    [{ receipt_id: '' }, 'invalid_receipt_id'],
    [{ receipt_id: ` ${'a'.repeat(8)}` }, 'invalid_receipt_id'],
  ];
  for (const [query, error] of cases) {
    let parsed;
    assert.doesNotThrow(() => {
      parsed = parseAcceptancePacketQuery(query);
    });
    assert.deepStrictEqual(parsed, { ok: false, status: 400, error });
  }

  const id200 = 'a'.repeat(200);
  assert.deepStrictEqual(parseAcceptancePacketQuery({ receipt_id: id200 }), {
    ok: true,
    receipt_id: id200,
  });
  assert.deepStrictEqual(parseAcceptancePacketQuery({ receipt_id: 'a'.repeat(201) }), {
    ok: false,
    status: 400,
    error: 'invalid_receipt_id',
  });
});

test('packet route returns exact 400 for missing, dual, and invalid targets', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  await persistReceipt(identity, ids, receiptJws(ids));

  const missing = await getPacket(identity, {});
  assert.strictEqual(missing.status, 400);
  assert.strictEqual(missing.body.error, 'receipt_target_required');

  const both = await getPacket(identity, {
    receipt_id: ids.taskId,
    receipt_ref: 'aa'.repeat(32),
  });
  assert.strictEqual(both.status, 400);
  assert.strictEqual(both.body.error, 'receipt_target_required');

  const badId = await getPacket(identity, { receipt_id: 'a'.repeat(201) });
  assert.strictEqual(badId.status, 400);
  assert.strictEqual(badId.body.error, 'invalid_receipt_id');

  const badRef = await getPacket(identity, { receipt_ref: 'not-a-receipt-ref' });
  assert.strictEqual(badRef.status, 400);
  assert.strictEqual(badRef.body.error, 'invalid_receipt_ref');

  const okLen = await getPacket(identity, { receipt_id: 'a'.repeat(200) });
  assert.strictEqual(okLen.status, 404);
  assert.strictEqual(okLen.body.error, 'not_found');
});

test('window parsing and timeout boundaries derive exact packet state', () => {
  const base = clockCtx();
  const timed = packetApi.deriveAcceptancePacketState([], {
    ...base,
    offer_window_s: 90,
    clock: { ...base.clock, timestamp: PAYMENT_TS + 90 },
  });
  assert.strictEqual(timed.derived_state, 'timed_out_released');
  assert.strictEqual(timed.release_hint, 'release_to_seller');

  const fromString = packetApi.deriveAcceptancePacketState([], {
    ...base,
    offer_window_s: '90',
    clock: { ...base.clock, timestamp: PAYMENT_TS + 90 },
  });
  assert.strictEqual(fromString.derived_state, 'timed_out_released');

  const before = packetApi.deriveAcceptancePacketState([], {
    ...base,
    offer_window_s: 90,
    clock: { ...base.clock, timestamp: PAYMENT_TS + 89 },
  });
  assert.strictEqual(before.derived_state, 'unaccepted');
  assert.strictEqual(before.release_hint, 'none');

  const zero = packetApi.deriveAcceptancePacketState([], {
    ...base,
    offer_window_s: 0,
    clock: { ...base.clock, timestamp: PAYMENT_TS },
  });
  assert.strictEqual(zero.derived_state, 'timed_out_released');

  for (const offer_window_s of [
    'PT90S',
    '2023-11-14T22:13:20.000Z',
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '',
    null,
    undefined,
    { seconds: 90 },
    ['90'],
  ]) {
    const derived = packetApi.deriveAcceptancePacketState([], {
      ...base,
      offer_window_s,
      clock: { ...base.clock, timestamp: PAYMENT_TS + 10_000 },
    });
    assert.strictEqual(derived.derived_state, 'unaccepted');
    assert.strictEqual(derived.release_hint, 'none');
  }
});

test('invalid finalized block numbers become null trigger block_number', () => {
  const receiptRef = 'aa'.repeat(32);
  for (const number of ['nope', -1, 1.5, '', null, { n: 1 }]) {
    const derived = packetApi.deriveAcceptancePacketState([{
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      received_at: '2023-11-14T22:13:25.000Z',
      finalized_block: { number, hash: FINAL_HASH },
      row_digest: digestOf('a'),
    }], clockCtx({ receipt_ref: receiptRef }));
    assert.strictEqual(derived.derived_state, 'accepted');
    assert.strictEqual(derived.trigger.block_number, null);
  }
});

test('related-row chains include linked digests and skip unrelated reversals', () => {
  const receiptRef = 'aa'.repeat(32);
  const otherRef = 'bb'.repeat(32);
  const r1 = digestOf('1');
  const r2 = digestOf('2');
  const r3 = digestOf('3');
  const r4 = digestOf('4');
  const rows = [
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      received_at: '2023-11-14T22:13:21.000Z',
      row_digest: r1,
      finalized_block: { number: 120, hash: FINAL_HASH },
    },
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: receiptRef,
      points_to: r1,
      received_at: '2023-11-14T22:13:22.000Z',
      row_digest: r2,
      finalized_block: { number: 121, hash: FINAL_HASH },
    },
    {
      schema: engine.RESOLUTION_SCHEMA,
      points_to: r2,
      resolution: 'upheld',
      buyer_sig: '0xsig',
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: r3,
      finalized_block: { number: 122, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: r3,
      received_at: '2023-11-14T22:13:24.000Z',
      row_digest: r4,
      finalized_block: { number: 123, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      receipt_ref: otherRef,
      points_to: digestOf('9'),
      received_at: '2023-11-14T22:13:25.000Z',
      row_digest: digestOf('8'),
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: digestOf('8'),
      received_at: '2023-11-14T22:13:26.000Z',
      row_digest: digestOf('7'),
    },
  ];

  const upheld = packetApi.deriveAcceptancePacketState(rows, clockCtx({ receipt_ref: receiptRef }));
  assert.strictEqual(upheld.derived_state, 'reversed');
  assert.strictEqual(upheld.release_hint, 'refund_to_buyer');
  assert.strictEqual(upheld.trigger.kind, 'dispute_resolution');
  assert.strictEqual(upheld.trigger.row_digest, r3);

  const reversalChain = [
    rows[0],
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: r1,
      received_at: '2023-11-14T22:13:22.000Z',
      row_digest: r2,
      finalized_block: { number: 121, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: r2,
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: r3,
      finalized_block: { number: 122, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      receipt_ref: receiptRef,
      points_to: r3,
      received_at: '2023-11-14T22:13:24.000Z',
      row_digest: r4,
      finalized_block: { number: 123, hash: FINAL_HASH },
    },
  ];
  const reversed = packetApi.deriveAcceptancePacketState(reversalChain, clockCtx({ receipt_ref: receiptRef }));
  assert.strictEqual(reversed.derived_state, 'reversed');
  assert.strictEqual(reversed.release_hint, 'refund_to_buyer');
  assert.strictEqual(reversed.trigger.kind, 'reversal');
  assert.strictEqual(reversed.trigger.row_digest, r4);

  const rejected = packetApi.deriveAcceptancePacketState([
    rows[1],
    { ...rows[2], resolution: 'rejected' },
  ], clockCtx({ receipt_ref: receiptRef }));
  assert.strictEqual(rejected.derived_state, 'unaccepted');
  assert.strictEqual(rejected.release_hint, 'release_to_seller');
  assert.strictEqual(rejected.trigger.kind, 'dispute_resolution');

  const open = packetApi.deriveAcceptancePacketState([rows[0], rows[1]], clockCtx({ receipt_ref: receiptRef }));
  assert.strictEqual(open.derived_state, 'disputed');
  assert.strictEqual(open.release_hint, 'frozen');

  const accepted = packetApi.deriveAcceptancePacketState([rows[0]], clockCtx({ receipt_ref: receiptRef }));
  assert.strictEqual(accepted.derived_state, 'accepted');
  assert.strictEqual(accepted.release_hint, 'release_to_seller');

  const pending = packetApi.deriveAcceptancePacketState([], clockCtx({ receipt_ref: receiptRef }));
  assert.strictEqual(pending.derived_state, 'unaccepted');
  assert.strictEqual(pending.release_hint, 'none');

  const timeout = packetApi.deriveAcceptancePacketState([], clockCtx({
    receipt_ref: receiptRef,
    clock: { timestamp: PAYMENT_TS + WINDOW_S, block_number: 120, block_hash: FINAL_HASH },
  }));
  assert.strictEqual(timeout.derived_state, 'timed_out_released');
  assert.strictEqual(timeout.release_hint, 'release_to_seller');
});

test('receipt window strings time out only when the parser accepts seconds', async () => {
  enablePacket('1');
  enableAcceptance();
  live = liveState({
    finalized: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + WINDOW_S },
  });
  installReader();

  const numeric = nextIds();
  const numericReceipt = await persistReceipt(identity, numeric, receiptJws(numeric, { offer_window_s: '90' }));
  const timed = await getPacket(identity, { receipt_ref: numericReceipt.receipt_ref });
  assert.strictEqual(timed.status, 200, timed.text);
  assert.strictEqual(timed.body.derived_state, 'timed_out_released');
  assert.strictEqual(timed.body.release_hint, 'release_to_seller');
  assert.strictEqual(timed.body.offer_window_s, 90);

  const iso = nextIds();
  const isoReceipt = await persistReceipt(identity, iso, receiptJws(iso, { offer_window_s: 'PT90S' }));
  const pending = await getPacket(identity, { receipt_ref: isoReceipt.receipt_ref });
  assert.strictEqual(pending.status, 200, pending.text);
  assert.strictEqual(pending.body.derived_state, 'unaccepted');
  assert.strictEqual(pending.body.release_hint, 'none');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(pending.body, 'offer_window_s'), false);
});

test('packet journal keeps a four-row linked chain and drops an unrelated reversal chain', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  const other = 'bb'.repeat(32);
  const r1 = digestOf('1');
  const r2 = digestOf('2');
  const r3 = digestOf('3');
  const r4 = digestOf('4');
  writeJournal(identity.agent_id, [
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      received_at: '2023-11-14T22:13:21.000Z',
      row_digest: r1,
      finalized_block: { number: 120, hash: FINAL_HASH },
    },
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      points_to: r1,
      received_at: '2023-11-14T22:13:22.000Z',
      row_digest: r2,
      finalized_block: { number: 121, hash: FINAL_HASH },
    },
    {
      schema: engine.RESOLUTION_SCHEMA,
      points_to: r2,
      resolution: 'rejected',
      buyer_sig: '0xsig',
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: r3,
      finalized_block: { number: 122, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      points_to: r3,
      received_at: '2023-11-14T22:13:24.000Z',
      row_digest: r4,
      finalized_block: { number: 123, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      receipt_ref: other,
      points_to: digestOf('9'),
      received_at: '2023-11-14T22:13:25.000Z',
      row_digest: digestOf('8'),
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: digestOf('8'),
      received_at: '2023-11-14T22:13:26.000Z',
      row_digest: digestOf('7'),
    },
  ]);

  const packet = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(packet.status, 200, packet.text);
  assert.deepStrictEqual(packet.body.rows.map((row) => row.row_digest), [r1, r2, r3, r4]);
  assert.strictEqual(packet.body.rows.length, 4);
  assert.strictEqual(packet.body.rows.some((row) => row.row_digest === digestOf('8')), false);
  assert.strictEqual(packet.body.rows.some((row) => row.row_digest === digestOf('7')), false);
});

test('payment ref parsing accepts leading-zero hashes and rejects bad lengths', async () => {
  enablePacket('1');
  const leading = `0x0${'a'.repeat(63)}`;
  const ids = nextIds();
  const jws = receiptJws(ids, {
    payment: { ref: `eip155:8453:${leading}`, rail: 'usdc', amount: '2000', log_index: 3 },
  });
  const built = await packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: jws,
    payment_ref: null,
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.strictEqual(built.ok, true, JSON.stringify(built));
  assertPaymentTx(built.packet, leading);
  assert.strictEqual(built.packet.payment_ref.log_index, 3);

  const mixed = `0x${'Ab'.repeat(32)}`;
  const mixedBuilt = await packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: receiptJws(nextIds(), {
      payment: { ref: mixed, rail: 'usdc', amount: '2000', log_index: '3' },
    }),
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.strictEqual(mixedBuilt.ok, true, JSON.stringify(mixedBuilt));
  assertPaymentTx(mixedBuilt.packet, mixed.toLowerCase());

  for (const payment of [
    { ref: `0x${'a'.repeat(65)}`, log_index: 3 },
    { ref: `0x${'a'.repeat(63)}`, log_index: 3 },
    { ref: `base:${ids.tx}` },
    { ref: `base:${ids.tx}`, log_index: 1.5 },
    { ref: `base:${ids.tx}`, log_index: -1 },
    { ref: 'not-a-hash', log_index: 3 },
  ]) {
    const rejected = await packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
      receipt_jws: receiptJws(nextIds(), { payment: { rail: 'usdc', amount: '2000', ...payment } }),
    }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
    assert.strictEqual(rejected.ok, true, JSON.stringify(rejected));
    assert.strictEqual(rejected.packet.payment_ref, null);
  }

  assert.strictEqual(engine.canonicalTxHash(`0x${'a'.repeat(65)}`), null);
  assert.strictEqual(engine.canonicalTxHash(`0x${'a'.repeat(63)}`), null);
  assert.strictEqual(engine.canonicalTxHash('not-a-hash'), null);
});

test('payment log index or tx mismatch fails the packet with exact 503', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));

  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receipt.receipt_ref,
    payment_ref: { chain_id: 8453, tx_hash: ids.tx, log_index: 9 },
    received_at: '2023-11-14T22:13:25.000Z',
    row_digest: digestOf('c'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }]);
  const logMismatch = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(logMismatch.status, 503);
  assert.strictEqual(logMismatch.body.error, 'unavailable');

  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receipt.receipt_ref,
    payment_ref: { chain_id: 8453, tx_hash: `0x${'ee'.repeat(32)}`, log_index: 3 },
    received_at: '2023-11-14T22:13:25.000Z',
    row_digest: digestOf('d'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }]);
  const txMismatch = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(txMismatch.status, 503);
  assert.strictEqual(txMismatch.body.error, 'unavailable');
});

test('packet reads the acceptance journal from CHIT_BUYER_ACCEPTANCE_DIR', async () => {
  enablePacket('1');
  const side = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-packet-side-'));
  process.env[ACCEPT_DIR_FLAG] = side;
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receipt.receipt_ref,
    payment_ref: receipt.payment_ref,
    received_at: '2023-11-14T22:13:25.000Z',
    row_digest: digestOf('e'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }], side);

  const built = await packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: receipt.jws,
    payment_ref: receipt.payment_ref,
  }, { env: process.env });
  assert.strictEqual(built.ok, true, JSON.stringify(built));
  assert.strictEqual(built.packet.derived_state, 'accepted');
  assert.strictEqual(built.packet.rows.length, 1);
  fs.rmSync(side, { recursive: true, force: true });
  delete process.env[ACCEPT_DIR_FLAG];
});

test('fail-closed packet paths return exact 503 unavailable', async () => {
  enablePacket('1');
  enableAcceptance();
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));

  getAIListener().activeTasks.set(ids.taskId, {
    taskId: ids.taskId,
    status: 'completed',
    issuerSignature: { jws: 'not-a-canonical-jws' },
    intent: { paymentRef: `base:${ids.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });
  const nonCanonical = await getPacket(identity, { receipt_id: ids.taskId });
  assert.strictEqual(nonCanonical.status, 503);
  assert.strictEqual(nonCanonical.body.error, 'unavailable');

  const tampered = `${receipt.jws.slice(0, -2)}aa`;
  getAIListener().activeTasks.set(ids.taskId, {
    taskId: ids.taskId,
    status: 'completed',
    issuerSignature: { jws: tampered },
    intent: { paymentRef: `base:${ids.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });
  const badSig = await getPacket(identity, { receipt_id: ids.taskId });
  assert.strictEqual(badSig.status, 503);
  assert.strictEqual(badSig.body.error, 'unavailable');

  getAIListener().activeTasks.set(ids.taskId, {
    taskId: ids.taskId,
    status: 'completed',
    issuerSignature: { jws: receipt.jws },
    intent: { paymentRef: `base:${ids.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });

  process.env.ISSUER_SIGNER = 'kms';
  const noKey = await getPacket(identity, { receipt_id: ids.taskId });
  assert.strictEqual(noKey.status, 503);
  assert.strictEqual(noKey.body.error, 'unavailable');
  delete process.env.ISSUER_SIGNER;

  writeJournal(identity.agent_id, [
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      received_at: '2023-11-14T22:13:26.000Z',
      row_digest: digestOf('f'),
    },
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      points_to: digestOf('f'),
      received_at: '2023-11-14T22:13:25.000Z',
      row_digest: digestOf('0'),
    },
  ]);
  const unordered = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(unordered.status, 503);
  assert.strictEqual(unordered.body.error, 'unavailable');
  fs.rmSync(path.join(process.env.AGENTS_DIR, 'buyer-acceptance'), { recursive: true, force: true });

  live = liveState({ failRpc: true });
  installReader();
  const rpc = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(rpc.status, 503);
  assert.strictEqual(rpc.body.error, 'unavailable');

  live = liveState({ finalized: { number: 50, hash: FINAL_HASH, timestamp: PAYMENT_TS + 10 } });
  installReader();
  const pending = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(pending.status, 503);
  assert.strictEqual(pending.body.error, 'unavailable');

  live = liveState({ finalized: { number: 120, hash: 'bad', timestamp: PAYMENT_TS + 10 } });
  installReader();
  const head = await getPacket(identity, { receipt_ref: receipt.receipt_ref });
  assert.strictEqual(head.status, 503);
  assert.strictEqual(head.body.error, 'unavailable');
});

test('owned receipt lookup falls back across snapshot and task signature fields', async () => {
  enablePacket('1');
  enableAcceptance();

  const emptySnap = nextIds();
  const emptyReceipt = await persistReceipt(identity, emptySnap, receiptJws(emptySnap));
  ledgerRow(emptySnap.taskId).receipt_snapshot = {};
  const fromTask = await getPacket(identity, { receipt_id: emptySnap.taskId });
  assert.strictEqual(fromTask.status, 200, fromTask.text);
  assert.strictEqual(fromTask.body.receipt_jws, emptyReceipt.jws);

  const badSnap = nextIds();
  const badReceipt = await persistReceipt(identity, badSnap, receiptJws(badSnap));
  ledgerRow(badSnap.taskId).receipt_snapshot = { issuerSignature: { jws: 12345 } };
  const fromTaskAfterBadSnap = await getPacket(identity, { receipt_id: badSnap.taskId });
  assert.strictEqual(fromTaskAfterBadSnap.status, 200, fromTaskAfterBadSnap.text);
  assert.strictEqual(fromTaskAfterBadSnap.body.receipt_jws, badReceipt.jws);

  const snapOnly = nextIds();
  const snapReceipt = await persistReceipt(identity, snapOnly, receiptJws(snapOnly));
  ledgerRow(snapOnly.taskId).receipt_snapshot = { issuerSignature: { jws: snapReceipt.jws } };
  dropDurableTask(snapOnly.taskId);
  const fromSnap = await getPacket(identity, { receipt_id: snapOnly.taskId });
  assert.strictEqual(fromSnap.status, 200, fromSnap.text);
  assert.strictEqual(fromSnap.body.receipt_jws, snapReceipt.jws);

  const snake = nextIds();
  const snakeReceipt = await persistReceipt(identity, snake, receiptJws(snake));
  getAIListener().activeTasks.set(snake.taskId, {
    taskId: snake.taskId,
    status: 'completed',
    issuer_signature: { jws: snakeReceipt.jws },
    intent: { paymentRef: `base:${snake.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });
  const fromSnake = await getPacket(identity, { receipt_id: snake.taskId });
  assert.strictEqual(fromSnake.status, 200, fromSnake.text);
  assert.strictEqual(fromSnake.body.receipt_jws, snakeReceipt.jws);

  const broken = nextIds();
  await persistReceipt(identity, broken, receiptJws(broken));
  getAIListener().activeTasks.set(broken.taskId, {
    taskId: broken.taskId,
    status: 'completed',
    issuerSignature: { jws: 12345 },
    intent: { paymentRef: `base:${broken.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });
  const unknown = await getPacket(identity, { receipt_ref: 'ff'.repeat(32) });
  assert.strictEqual(unknown.status, 503);
  assert.strictEqual(unknown.body.error, 'unavailable');
  getAIListener().activeTasks.set(broken.taskId, {
    taskId: broken.taskId,
    status: 'completed',
    issuerSignature: { jws: receiptJws(broken) },
    intent: { paymentRef: `base:${broken.tx}` },
    meta: { agentId: identity.agent_id, agent_id: identity.agent_id },
  });
});

test('plain object, window, block, and timestamp guards reject bad shapes', () => {
  const receiptRef = 'aa'.repeat(32);
  const ctx = clockCtx({ receipt_ref: receiptRef });

  for (const finalized_block of [null, [], 'x', 5]) {
    const derived = callNoThrow(() => packetApi.deriveAcceptancePacketState([{
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      received_at: '2023-11-14T22:13:25.000Z',
      finalized_block,
      row_digest: digestOf('a'),
    }], ctx));
    assert.strictEqual(derived.derived_state, 'accepted');
    assert.strictEqual(derived.trigger.block_number, ctx.clock.block_number);
    assert.strictEqual(derived.trigger.block_hash, ctx.clock.block_hash);
  }

  for (const payment_block of [null, [], 'x', 5]) {
    const derived = callNoThrow(() => packetApi.deriveAcceptancePacketState([], {
      ...ctx,
      payment_block,
      offer_window_s: 90,
      clock: { ...ctx.clock, timestamp: PAYMENT_TS + 10_000 },
    }));
    assert.strictEqual(derived.derived_state, 'unaccepted');
    assert.strictEqual(derived.release_hint, 'none');
    assert.strictEqual(derived.trigger.kind, 'none');
  }

  const zeroWindow = callNoThrow(() => packetApi.deriveAcceptancePacketState([], {
    ...ctx,
    offer_window_s: '0',
    clock: { ...ctx.clock, timestamp: PAYMENT_TS },
  }));
  assert.strictEqual(zeroWindow.derived_state, 'timed_out_released');

  const ten = callNoThrow(() => packetApi.deriveAcceptancePacketState([], {
    ...ctx,
    offer_window_s: '10',
    clock: { ...ctx.clock, timestamp: PAYMENT_TS + 10 },
  }));
  assert.strictEqual(ten.derived_state, 'timed_out_released');
  const tenEarly = callNoThrow(() => packetApi.deriveAcceptancePacketState([], {
    ...ctx,
    offer_window_s: '10',
    clock: { ...ctx.clock, timestamp: PAYMENT_TS + 9 },
  }));
  assert.strictEqual(tenEarly.derived_state, 'unaccepted');

  const ninetyNine = callNoThrow(() => packetApi.deriveAcceptancePacketState([], {
    ...ctx,
    offer_window_s: '99',
    clock: { ...ctx.clock, timestamp: PAYMENT_TS + 99 },
  }));
  assert.strictEqual(ninetyNine.derived_state, 'timed_out_released');

  for (const offer_window_s of ['', null, {}]) {
    const derived = callNoThrow(() => packetApi.deriveAcceptancePacketState([], {
      ...ctx,
      offer_window_s,
      clock: { ...ctx.clock, timestamp: PAYMENT_TS + 10_000 },
    }));
    assert.strictEqual(derived.derived_state, 'unaccepted');
    assert.strictEqual(derived.release_hint, 'none');
  }

  for (const number of [0, 10, '0', '10', '19', '99']) {
    const derived = callNoThrow(() => packetApi.deriveAcceptancePacketState([{
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      received_at: '2023-11-14T22:13:25.000Z',
      finalized_block: { number, hash: FINAL_HASH },
      row_digest: digestOf('b'),
    }], ctx));
    assert.strictEqual(derived.trigger.block_number, Number(number));
    assert.strictEqual(derived.trigger.block_hash, FINAL_HASH);
  }

  for (const number of [-1, {}, true]) {
    const derived = callNoThrow(() => packetApi.deriveAcceptancePacketState([{
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      received_at: '2023-11-14T22:13:25.000Z',
      finalized_block: { number, hash: FINAL_HASH },
      row_digest: digestOf('c'),
    }], ctx));
    assert.strictEqual(derived.trigger.block_number, null);
  }
});

test('journal timestamps, buyer signatures, and resolution matching stay exact', async () => {
  const receiptRef = 'aa'.repeat(32);
  const disputeDigest = digestOf('2');
  const dispute = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: receiptRef,
    points_to: digestOf('1'),
    received_at: '2023-11-14T22:13:22.000Z',
    row_digest: disputeDigest,
    finalized_block: { number: 121, hash: FINAL_HASH },
  };

  for (const buyer_sig of [123, '']) {
    const derived = callNoThrow(() => packetApi.deriveAcceptancePacketState([
      dispute,
      {
        schema: engine.RESOLUTION_SCHEMA,
        points_to: disputeDigest,
        resolution: 'upheld',
        buyer_sig,
        received_at: '2023-11-14T22:13:23.000Z',
        row_digest: digestOf('3'),
        finalized_block: { number: 122, hash: FINAL_HASH },
      },
    ], clockCtx({ receipt_ref: receiptRef })));
    assert.strictEqual(derived.derived_state, 'disputed');
    assert.strictEqual(derived.release_hint, 'frozen');
  }

  const oneChar = callNoThrow(() => packetApi.deriveAcceptancePacketState([
    dispute,
    {
      schema: engine.RESOLUTION_SCHEMA,
      points_to: disputeDigest,
      resolution: 'upheld',
      buyer_sig: 'a',
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: digestOf('3'),
      finalized_block: { number: 122, hash: FINAL_HASH },
    },
  ], clockCtx({ receipt_ref: receiptRef })));
  assert.strictEqual(oneChar.derived_state, 'reversed');
  assert.strictEqual(oneChar.release_hint, 'refund_to_buyer');
  assert.strictEqual(oneChar.trigger.kind, 'dispute_resolution');

  const wrongSchema = callNoThrow(() => packetApi.deriveAcceptancePacketState([
    dispute,
    {
      schema: engine.REVERSAL_SCHEMA,
      receipt_ref: receiptRef,
      points_to: disputeDigest,
      resolution: 'upheld',
      buyer_sig: 'a',
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: digestOf('4'),
      finalized_block: { number: 122, hash: FINAL_HASH },
    },
  ], clockCtx({ receipt_ref: receiptRef })));
  assert.strictEqual(wrongSchema.derived_state, 'disputed');
  assert.strictEqual(wrongSchema.release_hint, 'frozen');

  enablePacket('1');
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));

  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receipt.receipt_ref,
    payment_ref: receipt.payment_ref,
    received_at: null,
    row_digest: digestOf('d'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }]);
  const missingAt = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: receipt.jws,
    payment_ref: `base:${ids.tx}`,
  }, builderOpts()));
  assert.strictEqual(missingAt.ok, false);
  assert.strictEqual(missingAt.status, 503);
  assert.strictEqual(missingAt.error, 'unavailable');

  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receipt.receipt_ref,
    payment_ref: receipt.payment_ref,
    row_digest: digestOf('e'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }]);
  const absentAt = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: receipt.jws,
    payment_ref: `base:${ids.tx}`,
  }, builderOpts()));
  assert.strictEqual(absentAt.status, 503);

  for (const received_at of [123, '   ']) {
    writeJournal(identity.agent_id, [{
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      received_at,
      row_digest: digestOf('f'),
      finalized_block: { number: 120, hash: FINAL_HASH },
    }]);
    const badAt = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
      receipt_jws: receipt.jws,
      payment_ref: `base:${ids.tx}`,
    }, builderOpts()));
    assert.strictEqual(badAt.ok, false);
    assert.strictEqual(badAt.status, 503);
  }

  const sameAt = '2023-11-14T22:13:25.000Z';
  writeJournal(identity.agent_id, [
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      received_at: sameAt,
      row_digest: digestOf('1'),
      finalized_block: { number: 120, hash: FINAL_HASH },
    },
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      points_to: digestOf('1'),
      received_at: sameAt,
      row_digest: digestOf('2'),
      finalized_block: { number: 121, hash: FINAL_HASH },
    },
  ]);
  const equalAt = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: receipt.jws,
    payment_ref: `base:${ids.tx}`,
  }, builderOpts()));
  assert.strictEqual(equalAt.ok, true, JSON.stringify(equalAt));
  assert.strictEqual(equalAt.packet.derived_state, 'disputed');
  assert.strictEqual(equalAt.packet.rows.length, 2);
});

test('timeout and row triggers copy exact block fields', () => {
  const receiptRef = 'aa'.repeat(32);
  const ctx = clockCtx({
    receipt_ref: receiptRef,
    clock: { timestamp: PAYMENT_TS + WINDOW_S, block_number: 120, block_hash: FINAL_HASH },
  });
  const timeout = callNoThrow(() => packetApi.deriveAcceptancePacketState([], ctx));
  assert.strictEqual(timeout.derived_state, 'timed_out_released');
  assert.strictEqual(timeout.trigger.kind, 'timeout');
  assert.strictEqual(timeout.trigger.row_digest, null);
  assert.strictEqual(timeout.trigger.block_number, ctx.clock.block_number);
  assert.strictEqual(timeout.trigger.block_hash, ctx.clock.block_hash);

  const rowHash = `0x${'ab'.repeat(32)}`;
  const withBlock = callNoThrow(() => packetApi.deriveAcceptancePacketState([{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receiptRef,
    received_at: '2023-11-14T22:13:25.000Z',
    finalized_block: { number: 500, hash: rowHash },
    row_digest: digestOf('a'),
  }], clockCtx({ receipt_ref: receiptRef })));
  assert.strictEqual(withBlock.trigger.kind, 'acceptance');
  assert.strictEqual(withBlock.trigger.block_number, 500);
  assert.strictEqual(withBlock.trigger.block_hash, rowHash);

  const badHash = callNoThrow(() => packetApi.deriveAcceptancePacketState([{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receiptRef,
    received_at: '2023-11-14T22:13:25.000Z',
    finalized_block: { number: 500, hash: 123 },
    row_digest: digestOf('a'),
  }], clockCtx({ receipt_ref: receiptRef })));
  assert.strictEqual(badHash.trigger.block_number, 500);
  assert.strictEqual(badHash.trigger.block_hash, FINAL_HASH);

  const missingBlock = callNoThrow(() => packetApi.deriveAcceptancePacketState([{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: receiptRef,
    received_at: '2023-11-14T22:13:25.000Z',
    finalized_block: null,
    row_digest: digestOf('a'),
  }], clockCtx({ receipt_ref: receiptRef })));
  assert.strictEqual(missingBlock.trigger.block_number, 120);
  assert.strictEqual(missingBlock.trigger.block_hash, FINAL_HASH);
});

test('related rows keep linked resolution and reversal chains and drop the rest', async () => {
  enablePacket('1');
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));
  const otherRef = 'bb'.repeat(32);
  const acceptDigest = digestOf('1');
  const disputeDigest = digestOf('2');
  const resolutionDigest = digestOf('3');
  const reversalDigest = digestOf('4');
  const secondReversal = digestOf('5');

  writeJournal(identity.agent_id, [
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      received_at: '2023-11-14T22:13:21.000Z',
      row_digest: acceptDigest,
      finalized_block: { number: 120, hash: FINAL_HASH },
    },
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      points_to: acceptDigest,
      received_at: '2023-11-14T22:13:22.000Z',
      row_digest: disputeDigest,
      finalized_block: { number: 121, hash: FINAL_HASH },
    },
    {
      schema: engine.RESOLUTION_SCHEMA,
      points_to: disputeDigest,
      resolution: 'rejected',
      buyer_sig: 'a',
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: resolutionDigest,
      finalized_block: { number: 122, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: resolutionDigest,
      received_at: '2023-11-14T22:13:24.000Z',
      row_digest: reversalDigest,
      finalized_block: { number: 123, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: disputeDigest,
      received_at: '2023-11-14T22:13:25.000Z',
      row_digest: secondReversal,
      finalized_block: { number: 124, hash: FINAL_HASH },
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: secondReversal,
      received_at: '2023-11-14T22:13:26.000Z',
      row_digest: digestOf('f'),
      finalized_block: { number: 125, hash: FINAL_HASH },
    },
  ]);
  const linked = await callNoThrowAsync(() => getPacket(identity, { receipt_ref: receipt.receipt_ref }));
  assert.strictEqual(linked.status, 200, linked.text);
  assert.deepStrictEqual(
    linked.body.rows.map((row) => row.row_digest),
    [acceptDigest, disputeDigest, resolutionDigest, reversalDigest, secondReversal, digestOf('f')],
  );

  const foreignAccept = digestOf('6');
  const foreignDispute = digestOf('7');
  const foreignResolution = digestOf('8');
  const pointedAtAccept = digestOf('9');
  const pointedAtDispute = digestOf('a');
  const missingTarget = digestOf('b');
  const foreignChain = digestOf('c');
  const unknown = digestOf('d');
  writeJournal(identity.agent_id, [
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receipt.receipt_ref,
      payment_ref: receipt.payment_ref,
      received_at: '2023-11-14T22:13:21.000Z',
      row_digest: acceptDigest,
      finalized_block: { number: 120, hash: FINAL_HASH },
    },
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: otherRef,
      received_at: '2023-11-14T22:13:22.000Z',
      row_digest: foreignAccept,
    },
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: otherRef,
      points_to: foreignAccept,
      received_at: '2023-11-14T22:13:23.000Z',
      row_digest: foreignDispute,
    },
    {
      schema: engine.RESOLUTION_SCHEMA,
      points_to: foreignDispute,
      resolution: 'rejected',
      buyer_sig: 'a',
      received_at: '2023-11-14T22:13:24.000Z',
      row_digest: foreignResolution,
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: foreignAccept,
      received_at: '2023-11-14T22:13:25.000Z',
      row_digest: pointedAtAccept,
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: foreignDispute,
      received_at: '2023-11-14T22:13:26.000Z',
      row_digest: pointedAtDispute,
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: digestOf('e'),
      received_at: '2023-11-14T22:13:27.000Z',
      row_digest: missingTarget,
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      points_to: foreignResolution,
      received_at: '2023-11-14T22:13:28.000Z',
      row_digest: foreignChain,
    },
    {
      schema: 'chit402.unknown_row.v1',
      receipt_ref: receipt.receipt_ref,
      received_at: '2023-11-14T22:13:29.000Z',
      row_digest: unknown,
    },
  ]);
  const filtered = await callNoThrowAsync(() => getPacket(identity, { receipt_ref: receipt.receipt_ref }));
  assert.strictEqual(filtered.status, 200, filtered.text);
  assert.deepStrictEqual(filtered.body.rows.map((row) => row.row_digest), [acceptDigest]);
  for (const digest of [pointedAtAccept, pointedAtDispute, missingTarget, foreignChain, unknown, foreignAccept]) {
    assert.strictEqual(filtered.body.rows.some((row) => row.row_digest === digest), false);
  }
});

test('payment ref parsing and receipt payment fallbacks stay strict', async () => {
  enablePacket('1');
  const hash = `0x${'09abcdef'.repeat(8)}`;
  const logIndex = 3;

  async function builtPayment(claims, ledgerPaymentRef = null) {
    return callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
      receipt_jws: signReceiptClaims(claims),
      payment_ref: ledgerPaymentRef,
    }, builderOpts()));
  }

  for (const ref of [null, 123, '', '   ']) {
    const built = await builtPayment({
      task_id: 'pay-bad',
      payment: { ref, rail: 'usdc', amount: '2000', log_index: logIndex },
      offer_window_s: WINDOW_S,
    });
    assert.strictEqual(built.ok, true, JSON.stringify(built));
    assert.strictEqual(built.packet.payment_ref, null);
  }

  const bare = await builtPayment({
    task_id: 'pay-bare',
    payment: { ref: hash, rail: 'usdc', amount: '2000', log_index: logIndex },
  });
  assert.strictEqual(bare.ok, true, JSON.stringify(bare));
  assertPaymentTx(bare.packet, hash);

  const upper = `0x${'09ABCDEF'.repeat(8)}`;
  const upperBuilt = await builtPayment({
    task_id: 'pay-upper',
    payment: { ref: upper, rail: 'usdc', amount: '2000', log_index: logIndex },
  });
  assert.strictEqual(upperBuilt.ok, true, JSON.stringify(upperBuilt));
  assertPaymentTx(upperBuilt.packet, upper.toLowerCase());

  for (const ref of [
    `1x${'09abcdef'.repeat(8)}`,
    `0x${'0'.repeat(65)}`,
    'base:not-a-valid-hash',
    'eip155:8453:not-a-valid-hash',
    `1x${'0'.repeat(64)}`,
    'base:not-a-hash',
    'eip155:8453:not-a-hash',
    `eip155:8453:1x${'0'.repeat(64)}`,
    `eip155:8453:0x${'0'.repeat(65)}`,
    'not-a-hash',
  ]) {
    const built = await builtPayment({
      task_id: 'pay-reject',
      payment: { ref, rail: 'usdc', amount: '2000', log_index: logIndex },
    });
    assert.strictEqual(built.ok, true, JSON.stringify(built));
    assert.strictEqual(built.packet.payment_ref, null);
  }

  for (const ref of [`base:${hash}`, `eip155:8453:${hash}`]) {
    const built = await builtPayment({
      task_id: 'pay-prefix',
      payment: { ref, rail: 'usdc', amount: '2000', log_index: logIndex },
    });
    assert.strictEqual(built.ok, true, JSON.stringify(built));
    assertPaymentTx(built.packet, hash);
  }

  const canonical = { chain_id: 8453, tx_hash: hash, log_index: 4 };
  const fromClaims = await builtPayment({
    task_id: 'pay-canonical',
    payment_ref: canonical,
  });
  assert.strictEqual(fromClaims.ok, true, JSON.stringify(fromClaims));
  assert.deepStrictEqual(fromClaims.packet.payment_ref, canonical);

  const fromLedger = await builtPayment({
    task_id: 'pay-ledger',
    payment_log_index: 3,
  }, `base:${hash}`);
  assert.strictEqual(fromLedger.ok, true, JSON.stringify(fromLedger));
  assertPaymentTx(fromLedger.packet, hash);
  assert.strictEqual(fromLedger.packet.payment_ref.log_index, 3);

  const fromPayment = await builtPayment({
    task_id: 'pay-object',
    payment: { ref: hash, log_index: 2, chain_id: 8453 },
  }, null);
  assert.strictEqual(fromPayment.ok, true, JSON.stringify(fromPayment));
  assertPaymentTx(fromPayment.packet, hash);
  assert.strictEqual(fromPayment.packet.payment_ref.log_index, 2);
  assert.strictEqual(fromPayment.packet.payment_ref.chain_id, 8453);

  const fromLog = await builtPayment({
    task_id: 'pay-log',
    payment: { ref: hash },
    log_index: 4,
  });
  assert.strictEqual(fromLog.ok, true, JSON.stringify(fromLog));
  assert.strictEqual(fromLog.packet.payment_ref.log_index, 4);

  for (const payment of [null, [], 'x', 5]) {
    const built = await builtPayment({
      task_id: 'pay-shape',
      payment,
      payment_log_index: 3,
    }, `base:${hash}`);
    assert.strictEqual(built.ok, true, JSON.stringify(built));
    assertPaymentTx(built.packet, hash);
    assert.strictEqual(built.packet.payment_ref.log_index, 3);
  }

  assert.strictEqual(callNoThrow(() => packetApi.canonicalAcceptancePacketDigest(null)), null);
  assert.strictEqual(callNoThrow(() => packetApi.canonicalAcceptancePacketDigest([])), null);
  assert.strictEqual(callNoThrow(() => packetApi.canonicalAcceptancePacketDigest('x')), null);

  assert.deepStrictEqual(callNoThrow(() => parseAcceptancePacketQuery({ receipt_ref: [`0x${'ab'.repeat(32)}`] })), {
    ok: false,
    status: 400,
    error: 'invalid_receipt_ref',
  });
  assert.deepStrictEqual(callNoThrow(() => parseAcceptancePacketQuery({ receipt_ref: 123 })), {
    ok: false,
    status: 400,
    error: 'invalid_receipt_ref',
  });
});

test('stored receipt checks and tx mismatches fail closed with exact 503', async () => {
  enablePacket('1');
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));

  for (const receipt_jws of ['', 'not-a-canonical-jws', `${receipt.jws.slice(0, -2)}aa`]) {
    const built = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
      receipt_jws,
      payment_ref: `base:${ids.tx}`,
    }, builderOpts()));
    assert.strictEqual(built.ok, false);
    assert.strictEqual(built.status, 503);
    assert.strictEqual(built.error, 'unavailable');
  }

  const otherTx = `0x${'ee'.repeat(32)}`;
  const noPaymentJws = signReceiptClaims({
    task_id: ids.taskId,
    offer_window_s: WINDOW_S,
  });
  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: engine.receiptRefFromJws(noPaymentJws),
    payment_ref: { chain_id: 8453, tx_hash: otherTx, log_index: 3 },
    received_at: '2023-11-14T22:13:25.000Z',
    row_digest: digestOf('c'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }]);
  const noPayment = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: noPaymentJws,
    payment_ref: `base:${ids.tx}`,
  }, builderOpts()));
  assert.strictEqual(noPayment.ok, false);
  assert.strictEqual(noPayment.status, 503);
  assert.strictEqual(noPayment.error, 'unavailable');

  const claimsOnlyJws = signReceiptClaims({
    task_id: ids.taskId,
    payment: { ref: `base:${ids.tx}`, rail: 'usdc', amount: '2000' },
    offer_window_s: WINDOW_S,
  });
  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: engine.receiptRefFromJws(claimsOnlyJws),
    payment_ref: { chain_id: 8453, tx_hash: otherTx, log_index: 3 },
    received_at: '2023-11-14T22:13:25.000Z',
    row_digest: digestOf('d'),
    finalized_block: { number: 120, hash: FINAL_HASH },
  }]);
  const claimsOnly = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: claimsOnlyJws,
    payment_ref: null,
  }, builderOpts()));
  assert.strictEqual(claimsOnly.ok, false);
  assert.strictEqual(claimsOnly.status, 503);
  assert.strictEqual(claimsOnly.error, 'unavailable');

  const foreignJws = foreignSignedReceiptJws({
    task_id: ids.taskId,
    payment: { ref: `base:${ids.tx}`, rail: 'usdc', amount: '2000', log_index: 3 },
    offer_window_s: WINDOW_S,
  });
  assert.strictEqual(isCanonicalCompactEs256(foreignJws), true);
  assert.strictEqual(verifyJws(foreignJws, getIssuerPublicKeyJwk()).valid, false);
  const foreign = await callNoThrowAsync(() => packetApi.buildAcceptanceEvidencePacket(identity.agent_id, {
    receipt_jws: foreignJws,
    payment_ref: `base:${ids.tx}`,
  }, builderOpts()));
  assert.strictEqual(foreign.ok, false);
  assert.strictEqual(foreign.status, 503);
  assert.strictEqual(foreign.error, 'unavailable');
});

test('acceptance store flag off returns no rows and packet route gates stay exact', async () => {
  disableAcceptance();
  writeJournal(identity.agent_id, [{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    received_at: '2023-11-14T22:13:25.000Z',
    row_digest: digestOf('a'),
  }]);
  const hidden = callNoThrow(() => store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()));
  assert.strictEqual(Array.isArray(hidden), true);
  assert.strictEqual(hidden.length, 0);

  disablePacket();
  const unmatched = await callNoThrowAsync(() => getJson(
    `${base}/v1/agents/${identity.agent_id}/book/does-not-exist`,
    { 'x-xfuel-session': identity.session },
  ));
  const flagOff = await callNoThrowAsync(() => getJson(
    `${base}/v1/agents/${identity.agent_id}/book/acceptance/packet?receipt_ref=${'aa'.repeat(32)}`,
    { 'x-xfuel-session': identity.session },
  ));
  assert.strictEqual(flagOff.status, 404);
  assert.strictEqual(flagOff.text, '{"error":"not_found"}');
  assert.strictEqual(flagOff.text, unmatched.text);
  assert.strictEqual(flagOff.body.schema, undefined);

  enablePacket('1');
  const ids = nextIds();
  const receipt = await persistReceipt(identity, ids, receiptJws(ids));

  const noSession = await callNoThrowAsync(() => getJson(packetUrl(identity, { receipt_ref: receipt.receipt_ref })));
  assert.strictEqual(noSession.status, 401);
  assert.deepStrictEqual(noSession.body, {
    error: 'possession_required',
    message: 'Send your Chit402 book session from POST /v1/agents/register',
    docs: 'https://www.chit402.com/docs/private-spend',
  });
  assert.strictEqual(noSession.body.schema, undefined);

  const wrongAgent = await callNoThrowAsync(() => getJson(packetUrl(identity, { receipt_ref: receipt.receipt_ref }), {
    'x-xfuel-session': otherIdentity.session,
  }));
  assert.strictEqual(wrongAgent.status, 403);
  assert.strictEqual(wrongAgent.text, '');
  assert.strictEqual(wrongAgent.body, null);

  ledgerRow(ids.taskId).receipt_snapshot = { issuer_signature: { jws: receipt.jws } };
  dropDurableTask(ids.taskId);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ledgerRow(ids.taskId).receipt_snapshot, 'issuerSignature'), false);
  const snakeSnap = await callNoThrowAsync(() => getPacket(identity, { receipt_id: ids.taskId }));
  assert.strictEqual(snakeSnap.status, 200, snakeSnap.text);
  assert.strictEqual(snakeSnap.body.receipt_jws, receipt.jws);
  assert.strictEqual(snakeSnap.body.schema, 'chit402.acceptance_evidence_packet.v1');
  assert.strictEqual(snakeSnap.body.receipt_ref, receipt.receipt_ref);

  const camelIds = nextIds();
  const camelReceipt = await persistReceipt(identity, camelIds, receiptJws(camelIds));
  ledgerRow(camelIds.taskId).receipt_snapshot = { issuerSignature: { jws: camelReceipt.jws } };
  dropDurableTask(camelIds.taskId);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(ledgerRow(camelIds.taskId).receipt_snapshot, 'issuer_signature'), false);
  const camelSnap = await callNoThrowAsync(() => getPacket(identity, { receipt_id: camelIds.taskId }));
  assert.strictEqual(camelSnap.status, 200, camelSnap.text);
  assert.strictEqual(camelSnap.body.receipt_jws, camelReceipt.jws);
  assert.strictEqual(camelSnap.body.schema, 'chit402.acceptance_evidence_packet.v1');
  assert.strictEqual(camelSnap.body.receipt_ref, camelReceipt.receipt_ref);
});
