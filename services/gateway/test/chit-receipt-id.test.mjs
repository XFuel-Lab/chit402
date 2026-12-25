/**
 * Newly minted gateway receipt ids use chit-<uuid>. Legacy xfuel-<uuid>
 * rows stay readable under both public spellings, and a new chit-<uuid>
 * receipt verifies through packages/verify.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.X402_ENABLED = 'false';
process.env.NODE_ENV = 'test';

const { createApp } = await import('../src/server.js');
const { resetHubCatalogCache } = await import('../src/hub-catalog.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const { buildReceipt, decodeReceiptClaims } = await import('../src/receipt.js');
const { mintReceiptTaskId, aliasReceiptTaskId } = await import('../src/receipt-task-id.js');
const { getJwks } = await import('../src/issuer-key.js');
const { resetIssuerHistoryStore } = await import('../src/issuer-history.js');
const { verifyReceipt } = await import('../../../packages/verify/dist/index.js');

const LEGACY_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LEGACY_ID = `xfuel-${LEGACY_UUID}`;
const LEGACY_TX = `0x${'ab'.repeat(32)}`;
const NEW_TX = `0x${'cd'.repeat(32)}`;

let server;
let base;
let legacyJws;

function chat() {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'xfuel-demo' },
    body: JSON.stringify({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 16,
    }),
  });
}

function paidTask(taskId, tx) {
  return {
    taskId,
    status: 'completed',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    intent: {
      type: 'inference_request',
      paymentRail: 'usdc',
      paymentRef: `base:${tx}`,
      amount: '2000',
      modelId: 'theta/qwen3',
      requestedModel: 'theta/qwen3',
    },
    meta: {
      payerWallet: '0x9F8951CB8b060f52fdf87297b3c5B00f7aa18f52',
      payTo: '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334',
      paymentAsset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      provider: 'theta-edgecloud',
      chain: 'base',
    },
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    outputHash: `0x${'11'.repeat(32)}`,
    result: { provider: 'theta-edgecloud', model: 'theta/qwen3', content: 'ok' },
  };
}

before(async () => {
  resetIssuerHistoryStore();
  resetHubCatalogCache();
  await initAIListener();
  const app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const legacy = paidTask(LEGACY_ID, LEGACY_TX);
  const drafted = await buildReceipt(legacy, {
    baseUrl: 'https://api.chit402.com',
    persistSignature: true,
  });
  legacyJws = drafted.issuer_signature.jws;
  getAIListener().activeTasks.set(LEGACY_ID, legacy);
});

after(async () => {
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  resetIssuerHistoryStore();
});

test('mintReceiptTaskId uses the chit- prefix and a uuid', () => {
  const id = mintReceiptTaskId();
  assert.match(id, /^chit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(aliasReceiptTaskId(id), `xfuel-${id.slice(5)}`);
});

test('a new gateway call mints chit- task_id and verify_url without a double prefix', async () => {
  const res = await chat();
  assert.equal(res.status, 200);
  const body = await res.json();
  const taskId = body.xfuel.task_id;
  assert.match(taskId, /^chit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(body.xfuel.receipt_id ?? taskId, taskId);
  assert.equal(typeof body.xfuel.verify_url, 'string');
  assert.ok(body.xfuel.verify_url.endsWith(`/receipt/${taskId}`), body.xfuel.verify_url);
  assert.equal(body.xfuel.verify_url.includes('/receipt/chit-chit-'), false);
  assert.equal(body.xfuel.verify_url.includes('/receipt/xfuel-chit-'), false);
  assert.equal(res.headers.get('x-xfuel-task-id'), taskId);

  const direct = await fetch(`${base}/receipt/${taskId}?format=json`);
  assert.equal(direct.status, 200, await direct.clone().text());
  const shell = await direct.json();
  assert.equal(shell.receipt_id, taskId);
  assert.equal(shell.task_id, taskId);

  const stored = getAIListener().activeTasks.get(taskId);
  assert.equal(stored?.taskId, taskId);
});

test('/receipt/by-tx redirects a new chit- receipt to the stored id', async () => {
  const minted = mintReceiptTaskId();
  const task = paidTask(minted, NEW_TX);
  await buildReceipt(task, { baseUrl: base, persistSignature: true });
  getAIListener().activeTasks.set(minted, task);

  const res = await fetch(`${base}/receipt/by-tx?tx=${NEW_TX}`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const location = res.headers.get('location') || '';
  assert.ok(location.endsWith(`/receipt/${minted}`) || location.includes(`/receipt/${minted}?`), location);
  assert.equal(location.includes('/receipt/chit-chit-'), false);
  assert.equal(location.includes(`/receipt/xfuel-${minted.slice(5)}`), false);

  const followed = await fetch(`${base}/receipt/by-tx?tx=${NEW_TX}&format=json`);
  assert.equal(followed.status, 200);
  const shell = await followed.json();
  assert.equal(shell.receipt_id || shell.task_id, minted);
});

test('legacy stored xfuel-<uuid> receipts resolve via both public spellings and keep the signed id', async () => {
  for (const pathId of [LEGACY_ID, `chit-${LEGACY_UUID}`]) {
    const res = await fetch(`${base}/receipt/${pathId}?format=json`);
    assert.equal(res.status, 200, pathId);
    const shell = await res.json();
    assert.equal(shell.receipt_id, LEGACY_ID);
    assert.equal(shell.task_id, LEGACY_ID);
  }

  const holder = await buildReceipt(getAIListener().activeTasks.get(LEGACY_ID), {
    baseUrl: 'https://api.chit402.com',
    persistSignature: false,
  });
  assert.equal(holder.task_id, LEGACY_ID);
  assert.equal(holder.issuer_signature.jws, legacyJws);
  const claims = decodeReceiptClaims(holder);
  assert.equal(claims.task_id, LEGACY_ID);

  const jwks = getJwks();
  const kid = jwks?.keys?.[0]?.kid;
  const verified = await verifyReceipt(holder, {
    offline: true,
    jwks,
    trustedKids: kid ? [kid] : [],
  });
  assert.equal(verified.issuer_signature.valid, true, verified.issuer_signature.reason || verified.errors?.join('; '));
  assert.equal(verified.errors.includes('id_prefix_version_mismatch'), false, verified.errors?.join('; '));
  assert.equal(verified.receipt_id ?? holder.task_id, LEGACY_ID);

  const byTx = await fetch(`${base}/receipt/by-tx?tx=${LEGACY_TX}`, { redirect: 'manual' });
  assert.equal(byTx.status, 302);
  const location = byTx.headers.get('location') || '';
  assert.ok(location.includes(`/receipt/${LEGACY_ID}`), location);
});

test('a new chit-<uuid> receipt verifies through packages/verify', async () => {
  const res = await chat();
  assert.equal(res.status, 200);
  const { xfuel } = await res.json();
  assert.match(xfuel.task_id, /^chit-/);
  assert.ok(xfuel.verify_url.endsWith(`/receipt/${xfuel.task_id}`));

  const stored = getAIListener().activeTasks.get(xfuel.task_id);
  assert.equal(stored?.taskId, xfuel.task_id);
  const holder = await buildReceipt(stored, {
    baseUrl: 'https://api.chit402.com',
    persistSignature: true,
  });
  assert.equal(holder.task_id, xfuel.task_id);
  const claims = decodeReceiptClaims(holder);
  assert.equal(claims.task_id, xfuel.task_id);

  const jwks = getJwks();
  const kid = jwks?.keys?.[0]?.kid;
  const verified = await verifyReceipt(holder, {
    offline: true,
    jwks,
    trustedKids: kid ? [kid] : [],
  });
  assert.equal(verified.issuer_signature.valid, true, verified.issuer_signature.reason || verified.errors?.join('; '));
  assert.equal(verified.errors.includes('id_prefix_version_mismatch'), false, verified.errors?.join('; '));
  assert.notEqual(verified.overall, 'failed');
  assert.equal(verified.receipt_id ?? holder.task_id, xfuel.task_id);
});
