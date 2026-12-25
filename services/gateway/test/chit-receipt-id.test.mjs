/**
 * Newly minted gateway receipt ids use chit-<uuid>. Legacy xfuel-<uuid>
 * rows stay readable under both public spellings, and a new chit-<uuid>
 * receipt verifies through packages/verify.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Wallet } from 'ethers';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.X402_ENABLED = 'false';
process.env.NODE_ENV = 'test';

const { createApp } = await import('../src/server.js');
const { resetHubCatalogCache } = await import('../src/hub-catalog.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const { buildReceipt, decodeReceiptClaims, canonicalOriginHandoffMessage, canonicalDestAckMessage } = await import('../src/receipt.js');
const { mintReceiptTaskId, aliasReceiptTaskId } = await import('../src/receipt-task-id.js');
const { getJwks } = await import('../src/issuer-key.js');
const { resetIssuerHistoryStore } = await import('../src/issuer-history.js');
const { getReceiptMerkleTree } = await import('../src/receipt-merkle.js');
const { verifyReceipt } = await import('../../../packages/verify/dist/index.js');

const ORIGIN_WALLET = Wallet.createRandom();
const DEST_WALLET = Wallet.createRandom();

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

function matchingKeys(taskId) {
  const uuid = String(taskId).replace(/^(chit|xfuel)-/, '');
  return [...getAIListener().activeTasks.keys()].filter((key) => String(key).includes(uuid));
}

function matchingSnapshots(taskId) {
  const uuid = String(taskId).replace(/^(chit|xfuel)-/, '');
  const store = getAIListener().activeTasks;
  const rows = typeof store.allSnapshots === 'function' ? store.allSnapshots() : [...store.values()];
  return rows.filter((row) => String(row?.taskId || '').includes(uuid));
}

async function attachHandoff(pathId, storedId, signId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const originSig = await ORIGIN_WALLET.signMessage(
    canonicalOriginHandoffMessage(signId, DEST_WALLET.address, timestamp),
  );
  const origin = await fetch(`${base}/receipt/${pathId}/handoff/origin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      origin_address: ORIGIN_WALLET.address,
      dest_address: DEST_WALLET.address,
      timestamp,
      signature: originSig,
    }),
  });
  const originBody = await origin.json();
  assert.equal(origin.status, 200, JSON.stringify(originBody));
  assert.equal(originBody.task_id, storedId);

  const destSig = await DEST_WALLET.signMessage(
    canonicalDestAckMessage(signId, ORIGIN_WALLET.address, timestamp),
  );
  const dest = await fetch(`${base}/receipt/${pathId}/handoff/dest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dest_address: DEST_WALLET.address,
      timestamp,
      signature: destSig,
    }),
  });
  const destBody = await dest.json();
  assert.equal(dest.status, 200, JSON.stringify(destBody));
  assert.equal(destBody.task_id, storedId);
  assert.equal(destBody.status, 'handoff_complete');
}

test('a newly minted chit- receipt resolves via its xfuel- alias on public routes', async () => {
  const res = await chat();
  assert.equal(res.status, 200);
  const { xfuel } = await res.json();
  const storedId = xfuel.task_id;
  assert.match(storedId, /^chit-/);
  const aliasId = aliasReceiptTaskId(storedId);

  const receipt = await fetch(`${base}/receipt/${aliasId}?format=json`);
  assert.equal(receipt.status, 200, await receipt.clone().text());
  const shell = await receipt.json();
  assert.equal(shell.receipt_id, storedId);
  assert.equal(shell.task_id, storedId);

  const htmlShell = await fetch(`${base}/receipt/${aliasId}`, {
    headers: { accept: 'text/html' },
  });
  assert.equal(htmlShell.status, 200, await htmlShell.clone().text());
  const html = await htmlShell.text();
  assert.equal(html.includes(storedId), true);

  const stored = getAIListener().activeTasks.get(storedId);
  assert.equal(stored?.taskId, storedId);
  await getReceiptMerkleTree().appendReceipt(storedId, 'alias-route', { publish: false });

  const inclusion = await fetch(`${base}/v1/receipts/${aliasId}/inclusion`);
  assert.equal(inclusion.status, 200, await inclusion.clone().text());
  const proof = await inclusion.json();
  assert.equal(proof.task_id, storedId);

  const legacyInclusion = await fetch(`${base}/v1/receipts/${`chit-${LEGACY_UUID}`}/inclusion`);
  if (legacyInclusion.status === 404) {
    await getReceiptMerkleTree().appendReceipt(LEGACY_ID, 'legacy-alias', { publish: false });
  }
  const legacyProofRes = await fetch(`${base}/v1/receipts/${`chit-${LEGACY_UUID}`}/inclusion`);
  assert.equal(legacyProofRes.status, 200, await legacyProofRes.clone().text());
  const legacyProof = await legacyProofRes.json();
  assert.equal(legacyProof.task_id, LEGACY_ID);
});

test('origin and dest handoffs on a new chit- receipt keep one stored key', async () => {
  const res = await chat();
  assert.equal(res.status, 200);
  const { xfuel } = await res.json();
  const storedId = xfuel.task_id;
  assert.match(storedId, /^chit-/);

  await attachHandoff(storedId, storedId, storedId);
  assert.deepEqual(matchingKeys(storedId), [storedId]);
  assert.equal(matchingSnapshots(storedId).length, 1);
  assert.equal(getAIListener().activeTasks.has(aliasReceiptTaskId(storedId)), false);
  assert.equal(getAIListener().activeTasks.get(storedId)?.handoff?.dest != null, true);
});

test('handoff via the xfuel- alias URL still writes the stored chit- key', async () => {
  const res = await chat();
  assert.equal(res.status, 200);
  const { xfuel } = await res.json();
  const storedId = xfuel.task_id;
  const aliasId = aliasReceiptTaskId(storedId);

  await attachHandoff(aliasId, storedId, storedId);
  assert.deepEqual(matchingKeys(storedId), [storedId]);
  assert.equal(matchingSnapshots(storedId).length, 1);
});

test('handoff via the xfuel- alias URL accepts a signature over the alias spelling', async () => {
  const res = await chat();
  assert.equal(res.status, 200);
  const { xfuel } = await res.json();
  const storedId = xfuel.task_id;
  const aliasId = aliasReceiptTaskId(storedId);

  await attachHandoff(aliasId, storedId, aliasId);
  assert.deepEqual(matchingKeys(storedId), [storedId]);
  assert.equal(matchingSnapshots(storedId).length, 1);
  assert.equal(getAIListener().activeTasks.has(aliasId), false);
});

test('legacy xfuel- receipts accept origin and dest handoffs signed over either spelling', async () => {
  const uuid = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const storedId = `xfuel-${uuid}`;
  const aliasId = `chit-${uuid}`;
  const task = paidTask(storedId, `0x${'ef'.repeat(32)}`);
  await buildReceipt(task, { baseUrl: base, persistSignature: true });
  getAIListener().activeTasks.set(storedId, task);

  await attachHandoff(storedId, storedId, storedId);
  assert.deepEqual(matchingKeys(storedId), [storedId]);
  assert.equal(matchingSnapshots(storedId).length, 1);

  const uuid2 = 'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const storedId2 = `xfuel-${uuid2}`;
  const aliasId2 = `chit-${uuid2}`;
  const task2 = paidTask(storedId2, `0x${'aa'.repeat(32)}`);
  await buildReceipt(task2, { baseUrl: base, persistSignature: true });
  getAIListener().activeTasks.set(storedId2, task2);

  await attachHandoff(aliasId2, storedId2, aliasId2);
  assert.deepEqual(matchingKeys(storedId2), [storedId2]);
  assert.equal(matchingSnapshots(storedId2).length, 1);
  assert.equal(getAIListener().activeTasks.has(aliasId2), false);
});
