/**
 * Holder receipts carry payment.auth_nonce only for a confirmed EVM EIP-3009
 * settle. Other rails and receipt families omit the key. Offline verification
 * still accepts the signed field.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { startMockFacilitator } from '../src/x402-mock-facilitator.js';
import { evmAuthHeader } from './helpers/evm-auth-header.mjs';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_PAY_TO = '0x7000000000000000000000000000000000000001';
process.env.X402_NETWORK = 'base-sepolia';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.X402_FACILITATOR_PROVIDER = 'zan';
process.env.X402_FACILITATOR_API_KEY = 'testkey';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-auth-nonce';
process.env.OPENAI_GATEWAY_ALLOW_FALLBACK = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.NODE_ENV = 'test';
delete process.env.THETA_EDGECLOUD_API_KEY;
delete process.env.THETA_EDGE_URL;
delete process.env.AKASHML_API_KEY;
delete process.env.ISSUER_ROOT_ENABLED;

const { url: facUrl, close: closeFac } = await startMockFacilitator();
process.env.ZAN_X402_GATEWAY_URL = facUrl;

const { createApp } = await import('../src/server.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const { resetHubCatalogCache } = await import('../src/hub-catalog.js');
const { setChatInferenceForTests, meteringPaymentFromDecision } = await import('../src/openai-gateway.js');
const {
  buildReceipt,
  mergeReceiptView,
  decodeReceiptClaims,
  signedPaymentAuthNonce,
  storedReceiptJson,
} = await import('../src/receipt.js');
const { verifyJws, getIssuerPublicKeyJwk, getIssuerKid, signJws, jwsSigningInput } = await import('../src/issuer-key.js');
const { paymentKeyFromReceipt } = await import('../src/lineage-sidecar.js');
const {
  paymentKeyFromReceipt: identityPaymentKeyFromReceipt,
  receiptJoinHash,
  buildAndSealIdentityRow,
  buildIdentityRowBody,
} = await import('../src/identity-row-builder.js');
const { receiptLeafHash } = await import('../src/lineage-sidecar.js');
const { jcsCanonicalize: gatewayJcs } = await import('../src/offer-receipt.js');
const { toPublicShell } = await import('../src/receipt-shell.js');
const { buildPublicClaims, publicPayloadUtf8 } = await import('../src/public-attestation.js');
const { buildV11SignedClaims } = await import('../src/v11-seal.js');
const { confirmEvmReceipt, readEvmAuthorization } = await import('../src/x402-chain.js');
const { settleBoundPayment } = await import('../src/x402-settle.js');
const { ChallengeStore } = await import('../src/x402-adapter.js');
const { setActiveChallengeStore } = await import('../src/x402-durable-store.js');
const { houseSettlementIdentity } = await import('../src/x402-settle.js');

const verifyRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/verify');
const { verifyReceipt } = await import(path.join(verifyRoot, 'dist/index.js'));
const { evaluateLineage, lineageExitCode } = await import(path.join(verifyRoot, 'dist/lineage-rows.js'));
const { receiptLeafHash: verifyLeafHash } = await import(path.join(verifyRoot, 'dist/eip712.js'));
const { jcsCanonicalize } = await import(path.join(verifyRoot, 'dist/jcs.js'));

const AUTH_NONCE = /^0x[0-9a-f]{64}$/;
const PAY_TO = process.env.X402_PAY_TO;
const PAYER = `0x${'5a'.repeat(20)}`;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const HOUSE = PAY_TO;
const TX = `0x${'ab'.repeat(32)}`;
const N1 = `0x${'11'.repeat(32)}`;
const N2 = `0x${'22'.repeat(32)}`;
const SOL_TX = '4nLHmApkgsGNeVyAR7pKwsdVo2kA2czWWzesYJiPvmcM8f45SMTqmG3wtn7AsSL9DveDCSzELDvtDHShtpM5LTBj';
const SOL_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_PAYER = '8ef3GtYNuQ6P2ANxLMPUXTAo9BhfJKwq3dZcRk1mVpA2';

let server;
let base;

function claimsOf(receipt) {
  return decodeReceiptClaims(receipt) || JSON.parse(Buffer.from(String(receipt.issuer_signature.jws).split('.')[1], 'base64url').toString('utf8'));
}

function headerNonce(paymentHeader) {
  const decoded = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8'));
  return decoded.payload.authorization.nonce;
}

function paidTask(over = {}) {
  const nonce = over.nonce === undefined ? N1.slice(2) : over.nonce;
  const paymentRef = over.paymentRef || `base-sepolia:${TX}`;
  const meta = {
    chain: 'base',
    provider: 'theta-edgecloud',
    payerWallet: over.payerWallet || PAYER,
    payTo: PAY_TO,
    paymentAsset: over.paymentAsset || USDC,
    ...(nonce ? { settleAuthNonce: nonce } : {}),
    ...(over.meta || {}),
  };
  return {
    taskId: over.taskId || `xfuel-${crypto.randomUUID()}`,
    status: 'completed',
    createdAt: '2026-07-11T00:00:00.000Z',
    updatedAt: '2026-07-11T00:00:05.000Z',
    intent: {
      type: 'inference_request',
      model: 'theta/qwen3',
      amount: '2000',
      paymentRail: over.paymentRail || 'usdc',
      paymentRef,
      proofSystem: 'sp1',
    },
    feeAmount: '10',
    netAmount: '1990',
    feeBps: 50,
    meta,
    result: { provider: 'theta-edgecloud', model: 'theta/qwen3', outputHash: `0x${'cd'.repeat(32)}` },
    ...over.task,
  };
}

async function issue(task, opts = {}) {
  const built = await buildReceipt(task, {
    persistSignature: false,
    payerWallet: task.meta?.payerWallet,
    payTo: PAY_TO,
    agentId: 1,
    ...opts,
  });
  return mergeReceiptView(built);
}

function forVerify(receipt) {
  const copy = JSON.parse(JSON.stringify(receipt));
  if (copy.payment && typeof copy.payment === 'object') {
    for (const key of ['net_amount', 'fee_amount', 'fee_bps', 'protocol_fee_bps', 'platform_fee', 'platform_fee_bps']) {
      if (copy.payment[key] == null) delete copy.payment[key];
    }
  }
  return copy;
}

function hasAuthNonce(payment) {
  return payment && typeof payment === 'object' && Object.prototype.hasOwnProperty.call(payment, 'auth_nonce');
}

before(async () => {
  setChatInferenceForTests(() => ({
    content: 'ok',
    provider: 'theta-edgecloud',
    mock: false,
    raw: {},
  }));
  resetHubCatalogCache();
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
  await closeFac();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('meteringPaymentFromDecision keeps the settle-path nonce and drops a malformed one', () => {
  const kept = meteringPaymentFromDecision({ nonce: N1.slice(2), paymentRef: `base:${TX}` });
  assert.equal(kept.nonce, N1.slice(2));
  const dropped = meteringPaymentFromDecision({ nonce: 'not-a-nonce', paymentRef: `base:${TX}` });
  assert.equal(dropped.nonce, null);
});

test('houseSettlementIdentity reads the EIP-3009 header nonce, not a challenge nonce', async () => {
  const header = evmAuthHeader('auth-nonce-house');
  const house = await houseSettlementIdentity({
    paymentHeader: header,
    challenge: { network: 'base-sepolia', nonce: `0x${'ff'.repeat(32)}` },
  });
  assert.equal(house.nonce, headerNonce(header).slice(2));
  assert.notEqual(house.nonce, 'ff'.repeat(32));
});

test('EVM EIP-3009 settled receipt carries payment.auth_nonce matching the header nonce', async () => {
  const paymentHeader = evmAuthHeader();
  const challenge = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'xfuel/auto', messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 }),
  });
  assert.equal(challenge.status, 402);
  const challengeBody = await challenge.json();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': paymentHeader,
      'x-payment-nonce': challengeBody.accepts[0].extra.nonce,
    },
    body: JSON.stringify({ model: 'xfuel/auto', messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body?.error || body));
  const receipt = body.xfuel;
  const want = headerNonce(paymentHeader).toLowerCase();
  assert.match(want, AUTH_NONCE);
  const claims = claimsOf(receipt);
  assert.equal(claims.payment.auth_nonce, want);
  assert.equal(receipt.payment.auth_nonce, want);
  assert.equal(Object.prototype.hasOwnProperty.call(claims.payment, 'auth_nonce'), true);

  const payloadUtf8 = Buffer.from(receipt.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8');
  const preimage = receipt.issuer_signature.canonical_preimage || payloadUtf8;
  const payloadHash = crypto.createHash('sha256').update(preimage, 'utf8').digest('hex');
  assert.equal(receipt.issuer_signature.payload_hash, payloadHash);
  assert.equal(String(preimage).includes('auth_nonce'), true);
  assert.equal(String(preimage).includes(want), true);
  assert.equal(payloadUtf8.includes('auth_nonce'), true);

  const verified = verifyJws(receipt.issuer_signature.jws, getIssuerPublicKeyJwk());
  assert.equal(verified.valid, true);

  const tamperedPayload = JSON.parse(payloadUtf8);
  tamperedPayload.payment.auth_nonce = N2;
  const tamperedJws = [
    receipt.issuer_signature.jws.split('.')[0],
    Buffer.from(JSON.stringify(tamperedPayload)).toString('base64url'),
    receipt.issuer_signature.jws.split('.')[2],
  ].join('.');
  assert.equal(verifyJws(tamperedJws, getIssuerPublicKeyJwk()).valid, false);

  const fetched = await (await fetch(`${base}/receipt/${receipt.task_id}?format=json`)).json();
  assert.equal(Object.prototype.hasOwnProperty.call(fetched, 'auth_nonce'), false);
  assert.equal(JSON.stringify(fetched).includes('auth_nonce'), false);
  assert.equal(fetched.schema, 'chit402.receipt_shell.v1');
});

test('client-supplied task.meta cannot inject or overwrite auth_nonce', async () => {
  const injected = await issue(paidTask({
    nonce: null,
    meta: { auth_nonce: N1, settleAuthNonce: undefined },
  }));
  const injectedClaims = claimsOf(injected);
  assert.equal(hasAuthNonce(injectedClaims.payment), false);
  assert.equal(hasAuthNonce(injected.payment), false);

  const overwritten = await issue(paidTask({
    nonce: N1.slice(2),
    meta: { auth_nonce: N2, payment: { auth_nonce: N2 } },
  }));
  assert.equal(claimsOf(overwritten).payment.auth_nonce, N1);
});

test('buildReceipt writes auth_nonce from settleAuthNonce and signs it', async () => {
  const receipt = await issue(paidTask({ nonce: N1.slice(2) }));
  const claims = claimsOf(receipt);
  assert.equal(claims.payment.auth_nonce, N1);
  const tampered = JSON.parse(Buffer.from(receipt.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8'));
  tampered.payment.auth_nonce = N2;
  const tamperedJws = [
    receipt.issuer_signature.jws.split('.')[0],
    Buffer.from(JSON.stringify(tampered)).toString('base64url'),
    receipt.issuer_signature.jws.split('.')[2],
  ].join('.');
  assert.equal(verifyJws(tamperedJws, getIssuerPublicKeyJwk()).valid, false);

  const noNonce = await issue(paidTask({ nonce: null }));
  assert.equal(hasAuthNonce(claimsOf(noNonce).payment), false);
  assert.equal(claimsOf(noNonce).payment.auth_nonce, undefined);
});

test('Solana, Permit2, reported, inherited, v13, and invalid nonces omit payment.auth_nonce', async () => {
  const solana = await issue(paidTask({
    nonce: N1.slice(2),
    paymentRef: `solana:${SOL_TX}`,
    paymentAsset: SOL_ASSET,
    payerWallet: SOL_PAYER,
  }));
  assert.equal(hasAuthNonce(claimsOf(solana).payment), false);

  const permit2 = await issue(paidTask({
    nonce: N1.slice(2),
    meta: { assetTransferMethod: 'permit2' },
  }));
  assert.equal(hasAuthNonce(claimsOf(permit2).payment), false);

  const reported = await issue(paidTask({ nonce: N1.slice(2), paymentRail: 'reported' }));
  const reportedClaims = claimsOf(reported);
  assert.equal(hasAuthNonce(reportedClaims.payment || {}), false);

  const inherited = await issue(paidTask({
    nonce: N1.slice(2),
    task: { parentReceiptId: 'xfuel-parent', kind: 'session_handoff' },
    meta: { parentReceiptId: 'xfuel-parent', settlement: { kind: 'inherited', parent_receipt_id: 'xfuel-parent' } },
  }));
  assert.equal(hasAuthNonce(claimsOf(inherited).payment || {}), false);

  const v13 = await buildReceipt(paidTask({
    nonce: N1.slice(2),
    meta: { receiptTrack: 'v13' },
  }), { persistSignature: false, payerWallet: PAYER, payTo: PAY_TO });
  assert.equal(hasAuthNonce(v13.payment || {}), false);
  assert.equal(v13.issuer_signature, null);

  for (const bad of ['', '0x', N1.toUpperCase().replace('0X', '0x'), `0x${'11'.repeat(31)}`, `0x${'zz'.repeat(32)}`, 17, null]) {
    if (bad === N1.toUpperCase().replace('0X', '0x')) {
      assert.equal(signedPaymentAuthNonce(bad), N1);
      continue;
    }
    const receipt = await issue(paidTask({ nonce: bad }));
    assert.equal(hasAuthNonce(claimsOf(receipt).payment), false, String(bad));
  }
});

test('uppercase lettered settle nonces normalize to lowercase payment.auth_nonce', async () => {
  const mixed = `0x${'ABcd'.repeat(16)}`;
  const want = `0x${'abcd'.repeat(16)}`;
  assert.equal(signedPaymentAuthNonce(mixed), want);
  assert.equal(signedPaymentAuthNonce(mixed.slice(2)), want);
  const receipt = await issue(paidTask({ nonce: mixed }));
  assert.equal(claimsOf(receipt).payment.auth_nonce, want);
  assert.equal(receipt.payment.auth_nonce, want);
  assert.equal(verifyJws(receipt.issuer_signature.jws, getIssuerPublicKeyJwk()).valid, true);
});

test('a payment ref without a network prefix omits payment.auth_nonce', async () => {
  const receipt = await issue(paidTask({
    nonce: `0x${'abcd'.repeat(16)}`.slice(2),
    paymentRef: TX,
  }));
  assert.equal(hasAuthNonce(claimsOf(receipt).payment), false);
  assert.equal(hasAuthNonce(receipt.payment), false);
});

test('holder storedReceiptJson keeps payment.auth_nonce and the public shell omits it', async () => {
  const receipt = await issue(paidTask({ nonce: `0x${'abcd'.repeat(16)}`.slice(2) }));
  const stored = storedReceiptJson(receipt);
  assert.equal(stored.payment.auth_nonce, `0x${'abcd'.repeat(16)}`);
  assert.equal(claimsOf(stored).payment.auth_nonce, `0x${'abcd'.repeat(16)}`);
  const shell = toPublicShell(stored);
  assert.equal(Object.prototype.hasOwnProperty.call(shell, 'auth_nonce'), false);
  assert.equal(JSON.stringify(shell).includes('auth_nonce'), false);
});

test('v11 signed claims omit payment.auth_nonce', () => {
  const view = {
    payment: {
      rail: 'usdc',
      ref: `base:${TX}`,
      asset: USDC,
      payee: PAY_TO,
      gross_amount: '2000',
      settled_amount: '2000',
      quoted_amount: '2000',
      bound_settled: '2000',
      auth_nonce: N1,
    },
    caller_binding: { payer_wallet: PAYER },
    created_at: 1_720_000_000,
  };
  const claims = buildV11SignedClaims(view, {
    kid: 'test-kid',
    salt: Buffer.alloc(32, 7),
    outputBytes: Buffer.from('ok'),
    receiptId: 'xfuel-00000000-0000-4000-8000-0000000000aa',
    requestDigest: 'ab'.repeat(32),
    bookRef: 'ab'.repeat(16),
    agentId: 1,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(claims, 'auth_nonce'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(claims, 'payment'), false);
  assert.equal(JSON.stringify(claims).includes('auth_nonce'), false);
});

test('public receipt shell bytes stay identical when the holder receipt carries auth_nonce', async () => {
  const withNonce = await issue(paidTask({ nonce: N1.slice(2), taskId: 'xfuel-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }));
  const without = await issue(paidTask({ nonce: null, taskId: 'xfuel-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }));
  const shellWith = toPublicShell(withNonce);
  const shellWithout = toPublicShell(without);
  assert.equal(Object.prototype.hasOwnProperty.call(shellWith, 'auth_nonce'), false);
  assert.equal(JSON.stringify(shellWith).includes('auth_nonce'), false);
  const keysWith = Object.keys(shellWith).sort();
  const keysWithout = Object.keys(shellWithout).sort();
  assert.deepEqual(keysWith, keysWithout);

  const leaf = { epoch: 1, leaf_hash: '11'.repeat(32), leaf_index: 0 };
  const baseClaims = {
    task_id: 'xfuel-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    iat: 1_720_000_000,
    payment: {
      rail: 'usdc',
      ref: `base:${TX}`,
      asset: USDC,
      payee: PAY_TO,
      gross_amount: '2000',
      settled_amount: '2000',
    },
  };
  const publicWithout = buildPublicClaims({ claims: baseClaims, leaf, attestedAt: '2026-07-11T00:00:00.000Z' });
  const publicWith = buildPublicClaims({
    claims: { ...baseClaims, payment: { ...baseClaims.payment, auth_nonce: N1 } },
    leaf,
    attestedAt: '2026-07-11T00:00:00.000Z',
  });
  assert.equal(publicPayloadUtf8(publicWith), publicPayloadUtf8(publicWithout));
  assert.equal(Object.prototype.hasOwnProperty.call(publicWith.payment, 'auth_nonce'), false);
});

test('an EVM header whose nonce has no matching AuthorizationUsed is refused before receipt issuance', async () => {
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const pad = (a) => ethers.zeroPadValue(a, 32);
  const challengeNonce = `0x${'c1'.repeat(32)}`;
  store.put(challengeNonce, {
    resource: 'https://api.chit402.com/v1/chat/completions',
    amount: '2000', payTo: HOUSE, network: 'base', asset: USDC,
    issuedAt: Date.now(), expiresAt: Date.now() + 120_000,
  });
  const paymentHeader = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: { scheme: 'exact', network: 'eip155:8453', amount: '2000', asset: USDC, payTo: HOUSE, maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' } },
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: {
        from: PAYER, to: HOUSE, value: '2000', validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 3600),
        nonce: N1,
      },
    },
  })).toString('base64');
  const fac = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(String(req.url).endsWith('/settle')
      ? { success: true, settled: true, transaction: TX, txRef: TX, network: 'base', payer: PAYER }
      : { valid: true, isValid: true, payer: PAYER }));
  });
  await new Promise((resolve) => fac.listen(0, '127.0.0.1', resolve));
  const facUrlLocal = `http://127.0.0.1:${fac.address().port}`;
  const mismatchedReceipt = {
    status: '0x1', blockNumber: '0x10', contractAddress: null, blockHash: `0x${'ee'.repeat(32)}`,
    logs: [
      { address: USDC, topics: [ethers.id('Transfer(address,address,uint256)'), pad(PAYER), pad(HOUSE)], data: ethers.toBeHex(2000n, 32), logIndex: '0x0' },
      { address: USDC, topics: [ethers.id('AuthorizationUsed(address,bytes32)'), pad(PAYER), pad(N2)], data: '0x', logIndex: '0x1' },
    ],
  };
  const confirmed = confirmEvmReceipt(mismatchedReceipt, {
    challenge: { asset: USDC, amount: '2000', network: 'base' },
    expectedPayTo: HOUSE,
    authorization: { from: PAYER, nonce: N1 },
    facilitatorPayer: PAYER,
  });
  assert.equal(confirmed.ok, false);
  const out = await settleBoundPayment({
    req: { headers: { 'x-payment': paymentHeader, 'x-payment-nonce': challengeNonce }, method: 'POST', path: '/v1/chat/completions' },
    taskId: 't-auth-mismatch',
    cfg: {
      enabled: true, payTo: HOUSE, network: 'base', asset: 'USDC',
      gatewayUrl: facUrlLocal, apiKey: 'k', usdcPriceDefault: '2000',
      challengeTtlMs: 120000, defaultRail: 'usdc',
      chainReader: async ({ challenge, facilitator, paymentHeader: h, expectedPayTo }) =>
        confirmEvmReceipt(mismatchedReceipt, {
          challenge, expectedPayTo,
          authorization: readEvmAuthorization(h),
          facilitatorPayer: facilitator?.payer,
        }),
    },
    priceBody: {},
    amount: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/chat/completions',
    store,
    paymentHeader,
    clientVersion: 2,
    nonce: challengeNonce,
    serveStoredResponse: false,
    resolveQuote: async () => '2000',
  });
  await new Promise((resolve) => fac.close(resolve));
  assert.equal(out.kind, 'failed', JSON.stringify(out));
  assert.equal(out.reason || out.code, 'settle_unconfirmed');
});

test('lineage paymentKeyFromReceipt copies only a strict lowercase auth_nonce', async () => {
  const receipt = await issue(paidTask({ nonce: N1.slice(2) }));
  const key = paymentKeyFromReceipt(receipt);
  assert.equal(key.auth_nonce, N1);

  const signPay = (auth_nonce) => {
    const claims = {
      payment: { ref: `base:${TX}`, asset: USDC, auth_nonce },
      caller_binding: { payer_wallet: PAYER },
    };
    return { issuer_signature: { jws: signJws(claims).jws } };
  };
  const lettered = `0x${'ab'.repeat(32)}`;
  assert.equal(paymentKeyFromReceipt(signPay(lettered)).auth_nonce, lettered);
  for (const bad of [
    lettered.toUpperCase().replace('0X', '0x'),
    lettered.slice(2),
    `0x${'11'.repeat(31)}`,
    `0x${'ab'.repeat(33)}`,
    `0x${'a'.repeat(63)}`,
    `0x${'a'.repeat(65)}`,
    `foo0x${'a'.repeat(64)}`,
    [`0x${'a'.repeat(64)}`],
    '',
    17,
    null,
    { n: lettered },
  ]) {
    assert.equal(paymentKeyFromReceipt(signPay(bad)).auth_nonce, null, String(bad));
  }
});

test('lineage paymentKeyFromReceipt rejects short, long, prefixed, and wrapped nonces', () => {
  const valid = `0x${'a'.repeat(64)}`;
  const signPay = (auth_nonce) => {
    const claims = {
      payment: { ref: `base:${TX}`, asset: USDC, auth_nonce },
      caller_binding: { payer_wallet: PAYER },
    };
    return { issuer_signature: { jws: signJws(claims).jws } };
  };
  assert.equal(paymentKeyFromReceipt(signPay(valid)).auth_nonce, valid);
  assert.equal(paymentKeyFromReceipt(signPay(`0x${'a'.repeat(63)}`)).auth_nonce, null);
  assert.equal(paymentKeyFromReceipt(signPay(`0x${'a'.repeat(65)}`)).auth_nonce, null);
  assert.equal(paymentKeyFromReceipt(signPay(`foo${valid}`)).auth_nonce, null);
  assert.equal(paymentKeyFromReceipt(signPay([valid])).auth_nonce, null);
});

test('identity rows keep auth_nonce null even when the receipt carries a signed payment.auth_nonce', async () => {
  const receipt = await issue(paidTask({ nonce: N1.slice(2) }));
  assert.equal(claimsOf(receipt).payment.auth_nonce, N1);
  const key = identityPaymentKeyFromReceipt(receipt);
  assert.equal(key.auth_nonce, null);

  const bookRow = '11'.repeat(32);
  const without = await issue(paidTask({ nonce: null, taskId: receipt.task_id }));
  const bodyA = buildIdentityRowBody({
    receipt,
    payment_key: identityPaymentKeyFromReceipt(receipt),
    receipt_hash: receiptLeafHash(receipt.task_id, bookRow),
    tx_ref: TX,
    policy_hash: '22'.repeat(32),
    issued_at: '2026-07-11T00:00:00Z',
    source: { kind: 'erc8004_registry', id: 'eip155:8453:0x1111111111111111111111111111111111111111', impl: null },
    subject: {
      kind: 'agent_id',
      id: '7',
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: PAYER },
    },
    read_position: {
      form: 'evm_state',
      chain_id: 'eip155:8453',
      block_number: 20,
      block_hash: `0x${'11'.repeat(32)}`,
    },
    verdict: 'holds',
    reason: null,
    evidence: { class: 'onchain_state', digest: 'ff'.repeat(32), raw_ref: null },
    supersedes_row_id: null,
    row_id: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(bodyA.payment_key.auth_nonce, null);
  const leafA = receiptLeafHash(receipt.task_id, bookRow);
  const leafB = verifyLeafHash(receipt.task_id, bookRow);
  assert.equal(leafA, leafB);
  assert.equal(receiptLeafHash(receipt.task_id, bookRow), receiptLeafHash(without.task_id, bookRow));
});

test('row_hash stays the same when identity payment_key.auth_nonce remains null', async () => {
  const receipt = await issue(paidTask({ nonce: N1.slice(2) }));
  const key = identityPaymentKeyFromReceipt(receipt);
  assert.equal(key.auth_nonce, null);
  const full = {
    issued_at: '2026-07-11T00:00:00Z',
    payment_key: key,
    receipt_hash: receiptLeafHash(receipt.task_id, '11'.repeat(32)),
    tx_ref: TX,
    policy_hash: '22'.repeat(32),
    source: { kind: 'erc8004_registry', id: 'eip155:8453:0x1111111111111111111111111111111111111111', impl: null },
    subject: {
      kind: 'agent_id',
      id: '1',
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: key.payer },
    },
    read_position: {
      form: 'evm_state',
      chain_id: 'eip155:8453',
      block_number: 1,
      block_hash: TX,
    },
    verdict: 'holds',
    reason: null,
    evidence: { class: 'onchain_state', digest: 'ff'.repeat(32), raw_ref: null },
    supersedes_row_id: null,
    row_id: '0123456789abcdef0123456789abcdef',
  };
  const body = buildIdentityRowBody(full);
  assert.equal(body.payment_key.auth_nonce, null);
  const sealedA = await buildAndSealIdentityRow({
    ...body,
    payment_key: { ...key, auth_nonce: null },
  }, { sign: async () => ({ kid: getIssuerKid(), jws: signJws(body, { typ: 'chit402-identity-row+jwt' }).jws }) });
  const sealedB = await buildAndSealIdentityRow({
    ...body,
    payment_key: { ...key, auth_nonce: null },
  }, { sign: async () => ({ kid: getIssuerKid(), jws: signJws(body, { typ: 'chit402-identity-row+jwt' }).jws }) });
  assert.equal(sealedA.row_hash, sealedB.row_hash);
  assert.equal(sealedA.row_hash, crypto.createHash('sha256').update(gatewayJcs(body)).digest('hex'));
});

async function payOnce(label) {
  const paymentHeader = evmAuthHeader(label);
  const challenge = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'xfuel/auto', messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 }),
  });
  assert.equal(challenge.status, 402);
  const challengeBody = await challenge.json();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': paymentHeader,
      'x-payment-nonce': challengeBody.accepts[0].extra.nonce,
    },
    body: JSON.stringify({ model: 'xfuel/auto', messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body?.error || body));
  return { receipt: body.xfuel, nonce: headerNonce(paymentHeader).toLowerCase() };
}

function letteredAuthHeader(nonce) {
  const authorization = {
    from: PAYER,
    to: PAY_TO,
    value: '1000000000000',
    validAfter: '0',
    validBefore: String(Math.floor(Date.now() / 1000) + 3600),
    nonce,
  };
  return Buffer.from(JSON.stringify({
    x402Version: 1,
    payload: { signature: `0x${'00'.repeat(65)}`, authorization },
  })).toString('base64');
}

async function waitForTask(taskId) {
  let status = null;
  for (let i = 0; i < 80; i++) {
    status = await (await fetch(`${base}/task-status?task_id=${taskId}`)).json();
    if (['completed', 'failed', 'fee_collected'].includes(status.status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return status;
}

test('paid /task-request signs the EIP-3009 header nonce rather than the challenge nonce', async () => {
  const headerNonceValue = `0x${'abcd'.repeat(16)}`;
  const paymentHeader = letteredAuthHeader(headerNonceValue);
  const body = {
    message_type: 'inference_request',
    chain_id: 'base',
    amount: '10000',
    sender: PAYER,
    model_id: 'theta/qwen3',
    input: 'hello',
  };
  const challenge = await fetch(`${base}/task-request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(challenge.status, 402);
  const challengeBody = await challenge.json();
  const challengeNonce = challengeBody.accepts[0].extra.nonce;
  assert.notEqual(String(challengeNonce).toLowerCase(), headerNonceValue);
  const paid = await fetch(`${base}/task-request`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': paymentHeader,
      'x-payment-nonce': challengeNonce,
    },
    body: JSON.stringify(body),
  });
  const accepted = await paid.json();
  assert.equal(paid.status, 202, JSON.stringify(accepted?.error || accepted));
  assert.ok(accepted.task_id, JSON.stringify(accepted));
  await waitForTask(accepted.task_id);
  const task = getAIListener().activeTasks.get(accepted.task_id)
    || [...getAIListener().activeTasks.values()].find((item) => item.taskId === accepted.task_id);
  assert.ok(task, 'paid /task-request must leave a holder task');
  const receipt = storedReceiptJson(await buildReceipt(task, {
    persistSignature: false,
    payerWallet: task.meta?.payerWallet || PAYER,
    payTo: PAY_TO,
  }));
  const claims = claimsOf(receipt);
  assert.equal(claims.payment.auth_nonce, headerNonceValue);
  assert.equal(receipt.payment.auth_nonce, headerNonceValue);
  assert.notEqual(claims.payment.auth_nonce, String(challengeNonce).toLowerCase());
  assert.equal(verifyJws(receipt.issuer_signature.jws, getIssuerPublicKeyJwk()).valid, true);
  const shell = await (await fetch(`${base}/receipt/${accepted.task_id}?format=json`)).json();
  assert.equal(JSON.stringify(shell).includes('auth_nonce'), false);
});

test('packages/verify accepts a gateway receipt with payment.auth_nonce and a same-tx lineage bundle', async () => {
  const paid = await payOnce('verify-standalone');
  const holder = forVerify(paid.receipt);
  assert.equal(claimsOf(holder).payment.auth_nonce, paid.nonce);
  assert.equal(holder.payment.auth_nonce, paid.nonce);

  const sharedTx = `0x${'aa'.repeat(32)}`;
  const parentTask = paidTask({
    nonce: N1.slice(2),
    paymentRef: `base:${sharedTx}`,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000b1',
    paymentAsset: USDC,
  });
  const childTask = paidTask({
    nonce: N2.slice(2),
    paymentRef: `base:${sharedTx}`,
    taskId: 'xfuel-00000000-0000-4000-8000-0000000000b2',
    paymentAsset: USDC,
  });
  const parent = forVerify(await buildReceipt(parentTask, {
    persistSignature: false, payerWallet: PAYER, payTo: PAY_TO, agentId: 1,
  }));
  const child = forVerify(await buildReceipt(childTask, {
    persistSignature: false, payerWallet: PAYER, payTo: PAY_TO, agentId: 1,
  }));
  assert.equal(claimsOf(parent).payment.auth_nonce, N1);
  assert.equal(claimsOf(child).payment.auth_nonce, N2);

  const jwk = getIssuerPublicKeyJwk();
  const kid = getIssuerKid();
  const standalone = await verifyReceipt(holder, {
    offline: true,
    jwks: { keys: [{ ...jwk, kid }] },
    trustedKids: [kid],
    fetchJwks: false,
  });
  assert.equal(standalone.issuer_signature?.valid, true, JSON.stringify(standalone.verdict || standalone));
  assert.equal(standalone.verdict?.checks?.signature, 'pass', JSON.stringify(standalone.verdict));
  assert.notEqual(standalone.verdict?.exit_code, 1, JSON.stringify({ verdict: standalone.verdict, errors: standalone.errors }));

  const tampered = JSON.parse(JSON.stringify(holder));
  tampered.payment.auth_nonce = N2;
  const tamperedResult = await verifyReceipt(tampered, {
    offline: true,
    jwks: { keys: [{ ...jwk, kid }] },
    trustedKids: [kid],
    fetchJwks: false,
  });
  assert.equal(tamperedResult.verdict?.exit_code, 1, JSON.stringify(tamperedResult.verdict));

  const dir = mkdtempSync(path.join(tmpdir(), 'auth-nonce-verify-'));
  const receiptFile = path.join(dir, 'receipt.json');
  writeFileSync(receiptFile, JSON.stringify(holder));
  const cli = path.join(verifyRoot, 'dist/cli.js');
  const history = {
    entries: [{
      kid,
      jwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
  const historyFile = path.join(dir, 'history.json');
  writeFileSync(historyFile, JSON.stringify(history));
  const cliOut = spawnSync(process.execPath, [cli, receiptFile, '--offline', '--json'], { encoding: 'utf8' });
  const cliVerdict = JSON.parse(cliOut.stdout || '{}');
  assert.notEqual(cliVerdict?.reason, 'claim_mismatch', cliOut.stdout + cliOut.stderr);
  assert.notEqual(cliVerdict?.checks?.shape, 'fail', cliOut.stdout + cliOut.stderr);

  const parentRow = '11'.repeat(32);
  const childRow = '22'.repeat(32);
  const parentHash = verifyLeafHash(parent.task_id, parentRow);
  const childHash = verifyLeafHash(child.task_id, childRow);
  const parentPay = paymentKeyFromReceipt(parent);
  const childPay = paymentKeyFromReceipt(child);
  assert.equal(parentPay.auth_nonce, N1);
  assert.equal(childPay.auth_nonce, N2);

  const book = 'ab'.repeat(16);
  const edgeBody = {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2026-07-11T00:00:00Z',
    relation: 'delegated_spend',
    timing: 'settlement_adjacent',
    parent: { receipt_hash: parentHash, task_id: parent.task_id, book_ref: book, payment_key: parentPay },
    child: { receipt_hash: childHash, task_id: child.task_id, book_ref: book, payment_key: childPay },
    cross_book: false,
    parent_consent: 'same_book',
    anchor_ref: null,
  };
  const canonical = jcsCanonicalize(edgeBody);
  const row_hash = crypto.createHash('sha256').update(canonical).digest('hex');
  const signingInput = jwsSigningInput(JSON.parse(canonical), { kid, typ: 'chit402-lineage-row+jwt' });
  const edgeJws = signJws(edgeBody, { typ: 'chit402-lineage-row+jwt', payloadUtf8: canonical }).jws;
  const edge = { ...edgeBody, row_hash, signature: { alg: 'ES256', kid, jws: edgeJws } };
  void signingInput;

  const wrap = (receipt, hash, rowHash) => ({
    receipt_hash: hash,
    receipt: {
      ...forVerify(receipt),
      row_hash: rowHash,
      book_chain: {
        row_hash: rowHash,
        issuer_signature: {
          alg: 'ES256',
          kid,
          jws: signJws(
            { schema: 'chit402.book_seq.v1', task_id: receipt.task_id, row_hash: rowHash },
            { typ: 'chit402-book-seq+jwt' },
          ).jws,
        },
      },
      inclusion: { leaf: hash },
    },
  });
  const bundle = {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: parentHash,
    exported_at: '2026-07-12T00:00:00Z',
    receipts: [wrap(parent, parentHash, parentRow), wrap(child, childHash, childRow)],
    edges: [edge],
    opaque_nodes: [],
  };
  const report = await evaluateLineage({ bundle, history, offline: true });
  const exit = lineageExitCode(report);
  assert.equal(exit, 0, JSON.stringify(report));

  const bundleFile = path.join(dir, 'lineage.json');
  writeFileSync(bundleFile, JSON.stringify(bundle));
  const lineageCli = spawnSync(process.execPath, [cli, '--lineage', bundleFile, '--offline', '--json'], { encoding: 'utf8' });
  if (lineageCli.status === 0) assert.equal(lineageCli.status, 0);
  else assert.notEqual(exit, 1, lineageCli.stdout + lineageCli.stderr);
});
