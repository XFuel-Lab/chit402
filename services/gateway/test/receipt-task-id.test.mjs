/**
 * Direct coverage of receipt-id alias helpers and the store / ledger /
 * merkle / spend-hold / mint paths that look up either public spelling.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.RECEIPT_SIGNING_SECRET = process.env.RECEIPT_SIGNING_SECRET || 'test-receipt-secret';
process.env.NODE_ENV = 'test';

const {
  mintReceiptTaskId,
  aliasReceiptTaskId,
  receiptTaskIdLookupKeys,
  mapGetByTaskId,
  mapHasByTaskId,
  mapStoredTaskId,
} = await import('../src/receipt-task-id.js');
const { PersistentTaskStore } = await import('../src/task-store.js');
const { UsageSettledLedger } = await import('../src/usage-settled.js');
const { ReceiptMerkleTree } = await import('../src/receipt-merkle.js');
const { SpendHoldStore } = await import('../src/spend-hold.js');
const { createSpendHoldService, BASE_SEPOLIA_USDC } = await import('../src/spend-hold-api.js');
const { registerTaskAndProveForTests } = await import('../src/openai-gateway.js');

const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CHIT = `chit-${UUID}`;
const XFUEL = `xfuel-${UUID}`;
const FUNDER = '0x1111111111111111111111111111111111111111';
const PAYTO = '0x2222222222222222222222222222222222222222';
const PAYER = '0x3333333333333333333333333333333333333333';
const TOKEN = 'test-token-not-a-secret';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function collectedReceipt(taskId, ref) {
  return {
    schema: 'xfuel.receipt.v4',
    task_id: taskId,
    status: 'completed',
    payment: {
      rail: 'usdc',
      ref,
      collected: true,
      gross_amount: '2000',
      payer: PAYER,
    },
    route: { model: 'openai/gpt-4o-mini', hub: 'openai' },
  };
}

test('mintReceiptTaskId uses the chit- prefix and a uuid', () => {
  const id = mintReceiptTaskId();
  assert.match(id, /^chit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(aliasReceiptTaskId(id), `xfuel-${id.slice(5)}`);
});

test('aliasReceiptTaskId swaps chit- and xfuel- by exact prefix slice', () => {
  assert.equal(aliasReceiptTaskId(CHIT), XFUEL);
  assert.equal(aliasReceiptTaskId(XFUEL), CHIT);
  assert.equal(aliasReceiptTaskId(CHIT).startsWith('xfuel-'), true);
  assert.equal(aliasReceiptTaskId(CHIT).slice(6), UUID);
  assert.equal(aliasReceiptTaskId(XFUEL).startsWith('chit-'), true);
  assert.equal(aliasReceiptTaskId(XFUEL).slice(5), UUID);
  assert.equal(aliasReceiptTaskId(null), null);
  assert.equal(aliasReceiptTaskId(undefined), null);
  assert.equal(aliasReceiptTaskId(12), null);
  assert.equal(aliasReceiptTaskId(''), null);
  assert.equal(aliasReceiptTaskId('openai-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), null);
  assert.equal(aliasReceiptTaskId('chit'), null);
  assert.equal(aliasReceiptTaskId('xfuel'), null);
});

test('receiptTaskIdLookupKeys returns requested spelling then alias', () => {
  assert.deepEqual(receiptTaskIdLookupKeys(null), []);
  assert.deepEqual(receiptTaskIdLookupKeys(undefined), []);
  assert.deepEqual(receiptTaskIdLookupKeys(''), []);
  assert.deepEqual(receiptTaskIdLookupKeys(CHIT), [CHIT, XFUEL]);
  assert.deepEqual(receiptTaskIdLookupKeys(XFUEL), [XFUEL, CHIT]);
  assert.deepEqual(receiptTaskIdLookupKeys('plain-id'), ['plain-id']);
});

test('map helpers handle missing maps, stored undefined, get-only maps, and stored keys', () => {
  for (const missing of [undefined, null, false]) {
    assert.equal(mapGetByTaskId(missing, CHIT), undefined);
    assert.equal(mapHasByTaskId(missing, CHIT), false);
    assert.equal(mapStoredTaskId(missing, CHIT), null);
  }

  const both = new Map([
    [CHIT, { id: 'chit-row' }],
    [XFUEL, { id: 'xfuel-row' }],
  ]);
  assert.equal(mapGetByTaskId(both, CHIT).id, 'chit-row');
  assert.equal(mapGetByTaskId(both, XFUEL).id, 'xfuel-row');
  assert.equal(mapStoredTaskId(both, CHIT), CHIT);
  assert.equal(mapStoredTaskId(both, XFUEL), XFUEL);

  const chitOnly = new Map([[CHIT, { id: 'stored-chit' }]]);
  assert.equal(mapGetByTaskId(chitOnly, XFUEL).id, 'stored-chit');
  assert.equal(mapHasByTaskId(chitOnly, XFUEL), true);
  assert.equal(mapStoredTaskId(chitOnly, XFUEL), CHIT);
  assert.equal(mapGetByTaskId(chitOnly, 'missing'), undefined);
  assert.equal(mapHasByTaskId(chitOnly, 'missing'), false);
  assert.equal(mapStoredTaskId(chitOnly, 'missing'), null);

  const xfuelOnly = new Map([[XFUEL, { id: 'stored-xfuel' }]]);
  assert.equal(mapGetByTaskId(xfuelOnly, CHIT).id, 'stored-xfuel');
  assert.equal(mapHasByTaskId(xfuelOnly, CHIT), true);
  assert.equal(mapStoredTaskId(xfuelOnly, CHIT), XFUEL);

  const undef = new Map([[CHIT, undefined]]);
  assert.equal(undef.has(CHIT), true);
  assert.equal(mapGetByTaskId(undef, CHIT), undefined);
  assert.equal(mapHasByTaskId(undef, CHIT), true);
  assert.equal(mapStoredTaskId(undef, CHIT), CHIT);
  assert.equal(mapHasByTaskId(undef, XFUEL), true);
  assert.equal(mapStoredTaskId(undef, XFUEL), CHIT);

  const getOnly = {
    get(key) {
      if (key === XFUEL) return { id: 'legacy' };
      return undefined;
    },
  };
  assert.equal(mapGetByTaskId(getOnly, CHIT).id, 'legacy');
  assert.equal(mapHasByTaskId(getOnly, CHIT), true);
  assert.equal(mapStoredTaskId(getOnly, CHIT), XFUEL);
  assert.equal(mapGetByTaskId(getOnly, 'nope'), undefined);
  assert.equal(mapHasByTaskId(getOnly, 'nope'), false);
  assert.equal(mapStoredTaskId(getOnly, 'nope'), null);
});

test('registerTaskAndProve without providedTaskId mints a chit-<uuid> id', async () => {
  const registered = await registerTaskAndProveForTests({
    model: 'theta/qwen3',
    messages: [{ role: 'user', content: 'hello' }],
    content: 'ok',
    provider: 'theta-edgecloud',
    deferProve: true,
  });
  assert.match(registered.taskId, /^chit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(registered.task.taskId, registered.taskId);
  assert.equal(registered.taskId.startsWith('xfuel-'), false);
});

test('spend-hold lookup resolves a chit- receipt by its xfuel- alias and the reverse', async () => {
  const dir = tmp('chit-hold-alias-');
  const store = new SpendHoldStore({ ttlMs: 60_000 });
  const api = createSpendHoldService({
    store,
    token: TOKEN,
    ceilings: new Map([[FUNDER, 10000n]]),
    dir,
    baseUrl: '',
  });
  const server = http.createServer((req, res) => {
    api.handle(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(err.message);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const placed = await fetch(`${base}/v1/spend/holds`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: 'alias-hold',
        amount: '2000',
        funder: FUNDER,
        network: 'eip155:84532',
        asset: BASE_SEPOLIA_USDC,
        pay_to: PAYTO,
        entry_at: 1_700_000_000_000,
      }),
    });
    assert.equal(placed.status, 201);
    const settled = await fetch(`${base}/v1/spend/holds/alias-hold/settle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        tx: `0x${'ab'.repeat(32)}`,
        payer: PAYER,
        resource: 'https://sandbox.example/v1/job',
        agent_id: 7,
      }),
    });
    assert.equal(settled.status, 200);
    const body = await settled.json();
    const storedId = body.receipt.task_id;
    assert.match(storedId, /^chit-/);
    const aliasId = aliasReceiptTaskId(storedId);
    const byStored = api.lookup(storedId);
    const byAlias = api.lookup(aliasId);
    assert.equal(byStored?.task_id, storedId);
    assert.equal(byAlias?.task_id, storedId);
    assert.equal(byAlias?.issuer_signature?.jws, byStored?.issuer_signature?.jws);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const legacyDir = tmp('chit-hold-legacy-');
  const legacyId = XFUEL;
  fs.writeFileSync(path.join(legacyDir, 'spend-hold-external.json'), JSON.stringify({
    entries: {},
    receipts: {
      'legacy-hold': {
        task_id: legacyId,
        schema: 'xfuel.receipt.v3',
        issuer_signature: { jws: 'legacy.jws.sig' },
      },
    },
  }));
  const legacyApi = createSpendHoldService({
    store: new SpendHoldStore({ ttlMs: 60_000 }),
    token: TOKEN,
    ceilings: new Map([[FUNDER, 10000n]]),
    dir: legacyDir,
    baseUrl: '',
  });
  assert.equal(legacyApi.lookup(legacyId)?.task_id, legacyId);
  assert.equal(legacyApi.lookup(CHIT)?.task_id, legacyId);
  assert.equal(legacyApi.lookup(CHIT)?.issuer_signature?.jws, 'legacy.jws.sig');
});

test('task-store rehydrates a chit- receipt by its xfuel- alias and the reverse', () => {
  const dir = tmp('chit-store-alias-');
  const store = new PersistentTaskStore({ dir, persist: true, autoFlushMs: 0 });
  store.set(CHIT, {
    taskId: CHIT,
    status: 'completed',
    intent: { paymentRef: `base:0x${'11'.repeat(32)}` },
  });
  store.set(XFUEL.replace(UUID, 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'), {
    taskId: `xfuel-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee`,
    status: 'completed',
    intent: { paymentRef: `base:0x${'22'.repeat(32)}` },
  });
  store.destroy();

  const again = new PersistentTaskStore({ dir, persist: true, autoFlushMs: 0 });
  try {
    const fromAlias = again.get(XFUEL);
    assert.equal(fromAlias?.taskId, CHIT);
    const fromStored = again.get(CHIT);
    assert.equal(fromStored?.taskId, CHIT);

    const legacyId = 'xfuel-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const legacyAlias = 'chit-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const legacy = again.get(legacyAlias);
    assert.equal(legacy?.taskId, legacyId);
    assert.equal(again.get(legacyId)?.taskId, legacyId);
  } finally {
    again.destroy();
  }
});

test('usage-settled findByTask, refusal lookup, and append dedup resolve via alias', async () => {
  const ledger = new UsageSettledLedger({ persist: false });
  await ledger.ready;

  const minted = mintReceiptTaskId();
  const mintedAlias = aliasReceiptTaskId(minted);
  const appended = await ledger.append(collectedReceipt(minted, `base:0x${'33'.repeat(32)}`), {
    payer: PAYER,
    agentId: 1,
  });
  assert.equal(appended.ok, true, appended.reason);
  assert.equal(ledger.findByTask(minted)?.task_id, minted);
  assert.equal(ledger.findByTask(mintedAlias)?.task_id, minted);

  const dup = await ledger.append(collectedReceipt(mintedAlias, `base:0x${'44'.repeat(32)}`), {
    payer: PAYER,
    agentId: 1,
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'duplicate_task');

  const legacy = XFUEL;
  const legacyAppend = await ledger.append(collectedReceipt(legacy, `base:0x${'55'.repeat(32)}`), {
    payer: PAYER,
    agentId: 1,
  });
  assert.equal(legacyAppend.ok, true, legacyAppend.reason);
  assert.equal(ledger.findByTask(CHIT)?.task_id, legacy);
  assert.equal(ledger.findByTask(legacy)?.task_id, legacy);

  const blockedId = mintReceiptTaskId();
  const blocked = await ledger.recordPolicyBlocked({
    agentId: 1,
    taskId: blockedId,
    policyCode: 'kill_switch',
    reason: 'killed',
  });
  assert.equal(blocked.ok, true, blocked.reason);
  assert.equal(ledger.findByRefusal(blockedId)?.task_id, blockedId);
  assert.equal(ledger.findByRefusal(aliasReceiptTaskId(blockedId))?.task_id, blockedId);
  assert.equal(ledger.findByRefusal(aliasReceiptTaskId(blockedId))?.refusal != null, true);

  const legacyBlockedId = 'xfuel-eeeeeeee-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const legacyBlocked = await ledger.recordPolicyBlocked({
    agentId: 1,
    taskId: legacyBlockedId,
    policyCode: 'kill_switch',
    reason: 'killed',
  });
  assert.equal(legacyBlocked.ok, true, legacyBlocked.reason);
  assert.equal(ledger.findByRefusal(legacyBlockedId)?.task_id, legacyBlockedId);
  assert.equal(ledger.findByRefusal(aliasReceiptTaskId(legacyBlockedId))?.task_id, legacyBlockedId);
  assert.equal(ledger.findByTask(aliasReceiptTaskId(minted))?.task_id, minted);
  const viaAlias = ledger.supersessionOf(aliasReceiptTaskId(minted));
  const viaStored = ledger.supersessionOf(minted);
  assert.deepEqual(viaAlias, viaStored);
});

test('merkle alias lookup returns the stored leaf and does not append a second leaf', async () => {
  const tree = new ReceiptMerkleTree();
  const stored = mintReceiptTaskId();
  const alias = aliasReceiptTaskId(stored);
  const first = await tree.appendReceipt(stored, 'row-chit', { publish: false });
  assert.equal(first?.task_id, stored);
  const sizeAfterFirst = tree.leaves.length;
  const again = await tree.appendReceipt(alias, 'row-chit', { publish: false });
  assert.equal(tree.leaves.length, sizeAfterFirst);
  assert.equal(again?.task_id, stored);
  assert.equal(again?.leaf_index, first.leaf_index);

  const preimages = tree.prefixLeafPreimages(alias);
  assert.equal(preimages.ok, true, preimages.reason);
  assert.equal(preimages.leaves[preimages.leaf_index].task_id, stored);
  assert.equal(tree.prefixRoot(alias), tree.prefixRoot(stored));
  assert.equal(tree.leafIndexOf(alias), tree.leafIndexOf(stored));
  assert.equal(tree._locate(alias)?.epoch, tree._locate(stored)?.epoch);
  assert.equal(tree._locate(alias)?.byTask.get(stored), tree._locate(stored)?.byTask.get(stored));
  assert.equal(tree._findClosed(alias), null);

  const live = await tree.inclusion(alias);
  assert.equal(live?.task_id, stored);

  const prevKey = process.env.RECEIPT_ANCHOR_PRIVATE_KEY;
  const prevSol = process.env.SOLANA_ANCHOR_SECRET_KEY;
  const prevSolRpc = process.env.SOLANA_RPC_URL;
  const prevBoot = process.env.RECEIPT_LOG_BOOT;
  delete process.env.SOLANA_ANCHOR_SECRET_KEY;
  delete process.env.SOLANA_RPC_URL;
  process.env.RECEIPT_LOG_BOOT = '0';
  process.env.RECEIPT_ANCHOR_PRIVATE_KEY = `0x${'ab'.repeat(32)}`;
  try {
    const anchoredTree = new ReceiptMerkleTree();
    anchoredTree.dir = tmp('chit-incl-alias-');
    const anchoredId = mintReceiptTaskId();
    const anchoredAlias = aliasReceiptTaskId(anchoredId);
    await anchoredTree.appendReceipt(anchoredId, 'row-anchored', { publish: false });
    const head = await anchoredTree.publishHead({
      force: true,
      now: '2026-10-08T05:32:00.000Z',
      nonce: 4,
      blockTimestamp: Math.floor(Date.parse('2026-10-08T05:32:00.000Z') / 1000),
      lookup: async (intent) => ({
        receiptOk: true,
        receiptStatus: '0x1',
        tx: intent.tx,
        root: intent.root,
        from: intent.from,
        to: intent.to,
        nonce: intent.nonce,
      }),
      send: async (args) => args.hash,
    });
    assert.equal(head.anchor_status, 'anchored');
    const anchored = await anchoredTree.inclusion(anchoredAlias);
    assert.equal(anchored?.task_id, anchoredId);
    assert.equal(anchored?.anchor_status, 'anchored');
  } finally {
    if (prevKey == null) delete process.env.RECEIPT_ANCHOR_PRIVATE_KEY;
    else process.env.RECEIPT_ANCHOR_PRIVATE_KEY = prevKey;
    if (prevSol == null) delete process.env.SOLANA_ANCHOR_SECRET_KEY;
    else process.env.SOLANA_ANCHOR_SECRET_KEY = prevSol;
    if (prevSolRpc == null) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = prevSolRpc;
    if (prevBoot == null) delete process.env.RECEIPT_LOG_BOOT;
    else process.env.RECEIPT_LOG_BOOT = prevBoot;
  }

  const closedTree = new ReceiptMerkleTree();
  const closedId = mintReceiptTaskId();
  const closedAlias = aliasReceiptTaskId(closedId);
  await closedTree.appendReceipt(closedId, 'row-closed', { publish: false });
  await closedTree.publishHead({ force: true, now: '2026-10-03T11:33:37.000Z' });
  closedTree.closedEpochs.push({
    epoch: 1,
    status: 'closed',
    leaves: closedTree.leaves.map((row) => Buffer.from(row)),
    byTask: new Map(closedTree.byTask),
    heads: closedTree.heads.slice(),
    meta: closedTree.meta.map((row) => ({ ...row })),
    prevEpochRoot: null,
    prevEpochSize: 0,
  });
  closedTree.epoch = 2;
  closedTree.leaves = [];
  closedTree.meta = [];
  closedTree.byTask = new Map();
  closedTree.heads = [];
  closedTree._epochOpened = false;
  closedTree.ensureGenesis();
  closedTree._push(closedId, Buffer.from(`${closedId}|row-closed`), 'receipt');
  await closedTree.publishHead({ force: true, now: '2026-10-05T11:22:57.000Z' });

  assert.equal(closedTree._findClosed(closedAlias)?.epoch, 1);
  assert.equal(closedTree.prefixRoot(closedAlias), closedTree.prefixRoot(closedId));
  const closedPreimages = closedTree.prefixLeafPreimages(closedAlias);
  assert.equal(closedPreimages.ok, true, closedPreimages.reason);
  assert.equal(closedPreimages.leaves[closedPreimages.leaf_index].task_id, closedId);
  const carry = await closedTree.carryForwardFor(closedAlias);
  assert.equal(carry?.status, 'VERIFIED_CARRIED_FORWARD', carry?.reason);
  const closedLive = await closedTree.inclusion(closedAlias);
  assert.equal(closedLive?.task_id, closedId);

  const legacyTree = new ReceiptMerkleTree();
  await legacyTree.appendReceipt(XFUEL, 'row-legacy', { publish: false });
  const legacyLive = await legacyTree.inclusion(CHIT);
  assert.equal(legacyLive?.task_id, XFUEL);
});
