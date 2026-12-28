/**
 * Read-only acceptance evidence packet route.
 * Flag default OFF. Possession-gated. Round-trip through packages/verify.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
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
const { signJws, initIssuerKey, getIssuerPublicKeyJwk, getIssuerKid } = await import('../src/issuer-key.js');
const { publicHealthBody } = await import('../src/public-metrics.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const verifyPacketApi = await import('../../../packages/verify/dist/acceptance-evidence-packet.js');

const verifyAcceptanceEvidencePacket = verifyPacketApi.evaluateAcceptanceEvidencePacket;

const PACKET_FLAG = 'CHIT_ACCEPTANCE_PACKET_ENABLED';
const ACCEPT_FLAG = 'CHIT_BUYER_ACCEPTANCE_ENABLED';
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
  }));
}

function packetUrl(agent, query) {
  const params = new URLSearchParams(query);
  return `${base}/v1/agents/${agent.agent_id}/book/acceptance/packet?${params}`;
}

async function getPacket(agent, query, headers = {}) {
  return json(await fetch(packetUrl(agent, query), {
    headers: { 'x-xfuel-session': agent.session, ...headers },
  }));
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
  const healthOff = await json(await fetch(`${base}/health`));
  assert.equal(healthOff.status, 200);
  assert.equal(healthOff.text.includes('ACCEPTANCE_PACKET'), false);
  assert.equal(healthOff.text.includes('acceptance_packet'), false);

  const unmatched = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/does-not-exist`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  const missing = await json(await fetch(
    `${base}/v1/agents/${identity.agent_id}/book/acceptance/packet?receipt_ref=${'aa'.repeat(32)}`,
    { headers: { 'x-xfuel-session': identity.session } },
  ));
  assert.equal(missing.status, 404);
  assert.equal(missing.text, '{"error":"not_found"}');
  assert.equal(missing.text, unmatched.text);
  assert.equal(missing.headers.get('cache-control'), unmatched.headers.get('cache-control'));

  process.env[PACKET_FLAG] = 'yes';
  const stillOff = await json(await fetch(
    `${base}/v1/agents/${identity.agent_id}/book/acceptance/packet?receipt_ref=${'aa'.repeat(32)}`,
    { headers: { 'x-xfuel-session': identity.session } },
  ));
  assert.equal(stillOff.status, 404);
  assert.equal(stillOff.text, unmatched.text);

  enablePacket('1');
  const healthOn = await json(await fetch(`${base}/health`));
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

  const noSession = await json(await fetch(packetUrl(identity, { receipt_ref: receipt.receipt_ref })));
  assert.equal(noSession.status, 401);
  assertPacketHeaders(noSession);

  const wrongAgent = await json(await fetch(packetUrl(identity, { receipt_ref: receipt.receipt_ref }), {
    headers: { 'x-xfuel-session': otherIdentity.session },
  }));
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
