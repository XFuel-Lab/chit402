/**
 * Post-anchor cleanup. Offline. Loopback and local files only. Dummy keys.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAINNET_CHECKPOINT, MAINNET_USDC } from '../../chit-sealer/mainnet-pin.js';
import { readIntakeLeaves } from '../../chit-store/intake.js';
import { openStore } from '../../chit-store/store.js';
import { deriveKeyPair } from '../../../packages/cs2-core/seal/hpke.js';
import {
  buildReceipt,
  openPaidHouseTask,
} from '../src/openai-gateway.js';
import { PersistentTaskStore } from '../src/task-store.js';
import { setV13Runtime } from '../src/v13-issue.js';
import { retireLegacyRows } from '../src/v13-retire.js';
import { startV13AnchorScheduler, stopV13AnchorScheduler } from '../src/v13-anchor-scheduler.js';

process.env.NODE_ENV = 'test';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';

const PAYER = `0x${'11'.repeat(20)}`;
const TOKEN = MAINNET_USDC.replace(/^0x/i, '');

function flagsOn() {
  process.env.CHIT_V13_ISSUANCE = 'true';
  process.env.CHIT_V13_MAINNET_SEALER = 'true';
  process.env.CHIT_V13_STORE = 'true';
  process.env.CHIT_CHECKPOINT_ADDRESS = MAINNET_CHECKPOINT;
  process.env.CHIT_CHECKPOINT_KMS_KEY_ID = 'alias/test-checkpoint';
  process.env.CHIT_CHECKPOINT_KMS_REGION = 'us-east-1';
  process.env.CHIT_CHECKPOINT_MAX_FEE_PER_GAS = (10n ** 9n).toString();
}

function world(wallets) {
  const root = mkdtempSync(join(tmpdir(), 'post-anchor-'));
  const dir = join(root, 'store');
  const sealerDir = join(root, 'sealer');
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(sealerDir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  chmodSync(sealerDir, 0o700);
  const derived = deriveKeyPair(Uint8Array.of(4, 4, 4, 4));
  if (!derived.ok) throw new Error(derived.reason);
  derived.sk.fill(0);
  const book = { id: 'aa'.repeat(32), token: 'book-token', bookPk: derived.pk, wallets };
  const store = openStore(dir, { books: [book] });
  setV13Runtime({
    store,
    dir,
    caller: { bookId: book.id, token: book.token },
    client: { async send() { return {}; } },
    send: async () => '0x1',
  });
  return { root, dir, sealerDir, store, book };
}

function housePayment(extra = {}) {
  const from = PAYER.replace(/^0x/, '');
  return {
    chainId: 8453,
    token: TOKEN,
    from,
    to: '22'.repeat(20),
    authorizer: from,
    nonce: '01'.repeat(32),
    value: '2000',
    payer: PAYER,
    amount: '2000',
    settledAmount: '2000',
    ref: `base:0x${'ab'.repeat(32)}`,
    network: 'base',
    ...extra,
  };
}

function dropWallet(box) {
  const record = box.store.bookRecord(box.book.id);
  record.wallets.delete(PAYER);
  record.wallets.delete(PAYER.toLowerCase());
}

async function markedTask(box, taskId) {
  flagsOn();
  const opened = await openPaidHouseTask({
    taskId,
    payment: housePayment(),
    model: 'example/model',
    messages: [{ role: 'user', content: 'ping' }],
  });
  assert.equal(opened.houseV13, true);
  assert.equal(opened.registered.task.meta.receiptTrack, 'v13');
  return opened.registered.task;
}

async function listen(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
      const out = handler(body.method);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: out }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(done);
        }),
      });
    });
  });
}

test('H1-1 refused wallet after marking gets exactly one signed legacy receipt', async () => {
  const box = world([PAYER]);
  try {
    const task = await markedTask(box, 'task-h1-1');
    dropWallet(box);
    const before = readIntakeLeaves(box.dir);
    const receipt = await buildReceipt({
      task,
      taskId: task.taskId,
      provider: 'mock',
      mock: true,
      proverConfigured: false,
      baseUrl: 'http://127.0.0.1:9',
      payment: housePayment(),
    });
    assert.equal(typeof receipt.issuer_signature.jws, 'string');
    assert.ok(receipt.issuer_signature.jws.length > 20);
    assert.equal(task.meta.receiptTrack, 'legacy');
    const leaves = readIntakeLeaves(box.dir);
    assert.equal(leaves.ok, true);
    assert.equal(leaves.leaves.length, before.leaves.length);
    assert.equal(leaves.leaves.length, 0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H1-2 refused wallet leaves no stub on a later GET', async () => {
  const box = world([PAYER]);
  const { createApp } = await import('../src/server.js');
  const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
  try { getAIListener(); } catch { await initAIListener(); }
  const app = await createApp();
  const task = await markedTask(box, 'task-h1-2');
  dropWallet(box);
  const receipt = await buildReceipt({
    task,
    taskId: task.taskId,
    provider: 'mock',
    mock: true,
    proverConfigured: false,
    baseUrl: 'http://127.0.0.1:9',
    payment: housePayment(),
  });
  assert.equal(task.meta.receiptTrack, 'legacy');
  getAIListener().activeTasks.set(task.taskId, task);
  const server = await new Promise((resolve) => {
    const httpServer = app.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${httpServer.address().port}`,
        close: () => new Promise((done) => httpServer.close(done)),
      });
    });
  });
  try {
    const direct = await fetch(`${server.base}/receipt/${task.taskId}?format=json`, {
      redirect: 'manual',
    });
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('location'), null);
    const body = await direct.json();
    assert.equal(body.schema, 'chit402.receipt_shell.v1');
    assert.equal(body.receipt_id, task.taskId);
    assert.equal(Object.hasOwn(body, 'issuer_signature'), false);
    assert.equal(task.issuerSignature.jws, receipt.issuer_signature.jws);
    const tx = 'ab'.repeat(32);
    const byTx = await fetch(`${server.base}/receipt/by-tx?tx=0x${tx}&format=json`, { redirect: 'manual' });
    assert.equal(byTx.status, 302);
    const location = byTx.headers.get('location');
    assert.ok(location.endsWith(`/receipt/${task.taskId}?format=json`));
    assert.equal(location.includes('/receipt/by-tx'), false);
    const followed = await fetch(location, { redirect: 'manual' });
    assert.equal(followed.status, 200);
    assert.equal(followed.headers.get('location'), null);
    const again = await followed.json();
    assert.equal(again.schema, 'chit402.receipt_shell.v1');
    assert.equal(again.receipt_id, task.taskId);
    assert.equal(task.issuerSignature.jws, receipt.issuer_signature.jws);
  } finally {
    await server.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H1-3 a healthy v13 payment keeps its marker', async () => {
  const box = world([PAYER]);
  try {
    const task = await markedTask(box, 'task-h1-3');
    let thrown = null;
    try {
      await buildReceipt({
        task,
        taskId: task.taskId,
        provider: 'mock',
        mock: true,
        proverConfigured: false,
        baseUrl: 'http://127.0.0.1:9',
        payment: housePayment(),
      });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown);
    assert.notEqual(thrown.code, 'house_wallet_refused');
    assert.equal(task.meta.receiptTrack, 'v13');
    assert.equal(task.issuerSignature, undefined);
    const leaves = readIntakeLeaves(box.dir);
    assert.equal(leaves.leaves.length, 1);
    assert.equal(typeof leaves.leaves[0].pendingId, 'string');
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H1-4 refusal marker change survives a task-store reload', async () => {
  const box = world([PAYER]);
  const snap = mkdtempSync(join(tmpdir(), 'post-anchor-snap-'));
  chmodSync(snap, 0o700);
  try {
    const task = await markedTask(box, 'task-h1-4');
    task.issuerSignature = { jws: 'legacy-marker-not-a-compact-jws' };
    const store = new PersistentTaskStore({ dir: snap, autoFlushMs: 0 });
    store.set(task.taskId, task);
    assert.equal(JSON.parse(readFileSync(join(snap, `${task.taskId}.json`), 'utf8')).meta.receiptTrack, 'v13');
    dropWallet(box);
    await buildReceipt({
      task,
      taskId: task.taskId,
      provider: 'mock',
      mock: true,
      proverConfigured: false,
      baseUrl: 'http://127.0.0.1:9',
      payment: housePayment(),
    });
    const reloaded = new PersistentTaskStore({ dir: snap, autoFlushMs: 0 });
    const again = reloaded.get(task.taskId);
    assert.equal(again.meta.receiptTrack, 'legacy');
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(snap, { recursive: true, force: true });
  }
});

test('H1-5 a refused payment is never both', async () => {
  const box = world([PAYER]);
  const primary = await listen(() => '0x2105');
  const secondary = await listen(() => '0x2105');
  let handle = null;
  try {
    const task = await markedTask(box, 'task-h1-5');
    dropWallet(box);
    const receipt = await buildReceipt({
      task,
      taskId: task.taskId,
      provider: 'mock',
      mock: true,
      proverConfigured: false,
      baseUrl: 'http://127.0.0.1:9',
      payment: housePayment(),
    });
    assert.equal(typeof receipt.issuer_signature.jws, 'string');
    const pass = await retireLegacyRows({
      dir: box.dir,
      lookup: async () => ({ task, ledgerRow: null }),
    });
    assert.equal(pass.retired, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    const ports = {
      'primary.example.test': primary.port,
      'secondary.example.org': secondary.port,
    };
    handle = await startV13AnchorScheduler({
      env: {
        NODE_ENV: 'test',
        ISSUER_TEST_KEY: '1',
        CHIT_V13_STORE: 'true',
        CHIT_V13_MAINNET_SEALER: 'true',
        CHIT_V13_ANCHOR_SCHEDULER: 'true',
        CHIT_V13_SEALER_DIR: box.sealerDir,
        CHIT_CHECKPOINT_MAX_FEE_PER_GAS: (10n ** 9n).toString(),
        CHIT_SEALER_RPC_URL: 'http://primary.example.test/rpc',
        CHIT_SEALER_RPC_URL_2: 'http://secondary.example.org/rpc',
        CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
        CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
        CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
        CHIT_SEALER_CLOSE_MARGIN_SEC: '0',
      },
      clock: () => 3600,
      runtime: { store: box.store, client: { async send() { return {}; } } },
      deps: {
        testInjection: true,
        signer: { feeCeiling: (10n ** 9n).toString(), async signEip1559() { return { raw: '0x', hash: '0x1' }; } },
        timeoutMs: 1000,
        fetch(url, opts) {
          const parsed = new URL(url);
          const port = ports[parsed.hostname];
          if (!port) return Promise.reject(new Error('unrouted'));
          const next = new URL(url);
          next.protocol = 'http:';
          next.hostname = '127.0.0.1';
          next.port = String(port);
          return fetch(next, opts);
        },
        legacyLookup: async () => ({ task, ledgerRow: null }),
      },
    });
    assert.equal(handle.started, true);
    const tick = await handle.tick();
    assert.equal(typeof tick, 'object');
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    assert.equal(task.issuerSignature.jws, receipt.issuer_signature.jws);
    assert.equal(task.meta.receiptTrack, 'legacy');
  } finally {
    if (handle) await handle.stop();
    else stopV13AnchorScheduler();
    await primary.close();
    await secondary.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});
