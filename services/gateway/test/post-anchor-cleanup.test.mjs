/**
 * Post-anchor cleanup. Offline. Loopback and local files only. Dummy keys.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAINNET_CHECKPOINT, MAINNET_USDC } from '../../chit-sealer/mainnet-pin.js';
import { bookLeaf, openIntake, pendingIdFor, readIntakeLeaves, setHouseIntakeDir, tokenHashHex, updateLeaf, sealIntakeLines } from '../../chit-store/intake.js';
import { openStore } from '../../chit-store/store.js';
import { deriveKeyPair } from '../../../packages/cs2-core/seal/hpke.js';
import {
  buildReceipt,
  openPaidHouseTask,
  registerOpenAIRoutes,
  rememberV13Target,
  v13PaidHookFailure,
} from '../src/openai-gateway.js';
import { PersistentTaskStore } from '../src/task-store.js';
import { houseAuthorizationKey, issueHouseReceipt, serveHousePending, setV13Runtime } from '../src/v13-issue.js';
import { legacyForPayment, lookupLegacyPayment, receiptGetAction, setLegacyLookup, txLookupKey } from '../src/legacy-for-payment.js';
import { renderHoldPage } from '../src/receipt-shell.js';
import { ChallengeStore } from '../src/x402-adapter.js';
import { setActiveChallengeStore } from '../src/x402-durable-store.js';
import { retireLegacyRows } from '../src/v13-retire.js';
import { UsageSettledLedger } from '../src/usage-settled.js';
import { startV13AnchorScheduler, stopV13AnchorScheduler } from '../src/v13-anchor-scheduler.js';

process.env.NODE_ENV = 'test';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';

// The mutant runner reads a pipe. Block until the first lock and retire
// assertions have been written, then the slow tests turn this off.
for (const stream of [process.stdout, process.stderr]) {
  if (stream.isTTY !== true && stream._handle && typeof stream._handle.setBlocking === 'function') {
    stream._handle.setBlocking(true);
  }
}

function unblockTestOutput() {
  for (const stream of [process.stdout, process.stderr]) {
    if (stream._handle && typeof stream._handle.setBlocking === 'function') {
      stream._handle.setBlocking(false);
    }
  }
}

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

async function assertSignedLegacy(task, baseUrl) {
  let thrown = null;
  let receipt = null;
  try {
    receipt = await buildReceipt({
      task,
      taskId: task.taskId,
      provider: 'mock',
      mock: true,
      proverConfigured: false,
      baseUrl,
      payment: housePayment(),
    });
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown, null);
  return receipt;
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

test('R-5 sealed row with an unresolved lookup does not count as unresolved', async () => {
  const box = raceDir();
  try {
    const row = {
      paymentRef: 'aa'.repeat(80),
      pendingId: 'bb'.repeat(16),
      bookId: 'cc'.repeat(32),
      tokenHash: 'dd'.repeat(32),
      line: 'ab'.repeat(32),
      hourStart: 0,
      state: 'pending_anchor',
      finality: 'pending',
      receiptId: 'rcpt-sealed',
      epoch: 7,
      txHash: 'ee'.repeat(32),
    };
    writeFileSync(join(box, 'pending-intake.json'), `${JSON.stringify({ v: 1, leaves: [row] })}\n`);
    const pass = await retireLegacyRows({
      dir: box,
      lookup: async () => { throw new Error('lookup down'); },
    });
    assert.equal(pass.unresolved, 0);
    assert.equal(readIntakeLeaves(box).leaves[0].state, 'pending_anchor');
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

test('S4 an older random pending id is the redirect and still resolves', () => {
  const dir = raceDir();
  try {
    const ref = raceRef('o', 1);
    const stored = 'cd'.repeat(16);
    const hinted = pendingIdFor(ref);
    assert.notEqual(stored, hinted);
    const row = {
      paymentRef: ref,
      pendingId: stored,
      bookId: 'aa'.repeat(32),
      tokenHash: 'bb'.repeat(32),
      line: null,
      hourStart: 0,
      state: 'pending_anchor',
      finality: 'pending',
      receiptId: null,
      epoch: null,
      txHash: 'ee'.repeat(32),
    };
    writeFileSync(join(dir, 'pending-intake.json'), `${JSON.stringify({ v: 1, leaves: [row] })}\n`);
    setHouseIntakeDir(dir);
    const task = {
      taskId: 'task-old-row',
      meta: {
        receiptTrack: 'v13',
        pendingId: hinted,
        v13VerifyUrl: `https://evil.example/receipt/${hinted}`,
      },
    };
    const action = receiptGetAction(task, 'http://127.0.0.1:9');
    assert.equal(action.kind, 'redirect');
    assert.equal(action.location, `http://127.0.0.1:9/receipt/${stored}`);
    assert.equal(new URL(action.location).host, '127.0.0.1:9');
    const hit = serveHousePending({ receiptId: stored });
    assert.equal(hit && hit.status, 202);
    assert.equal(hit.body.pending_id, stored);
    assert.equal(serveHousePending({ receiptId: hinted }), null);
  } finally {
    setHouseIntakeDir('');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S5 a stored verify url cannot choose the redirect origin', () => {
  setHouseIntakeDir('');
  const pending = 'ab'.repeat(16);
  const task = {
    taskId: 'task-hostile',
    meta: {
      receiptTrack: 'v13',
      pendingId: pending,
      v13VerifyUrl: `https://evil.example/receipt/${pending}`,
    },
  };
  const action = receiptGetAction(task, 'http://127.0.0.1:9');
  assert.equal(action.kind, 'redirect');
  assert.equal(action.location, `http://127.0.0.1:9/receipt/${pending}`);
  assert.equal(action.location.includes('evil.example'), false);
  const orphan = receiptGetAction(task, '');
  assert.equal(orphan.kind, 'orphan');
});

test('H1-1 refused wallet after marking gets exactly one signed legacy receipt', async () => {
  unblockTestOutput();
  const box = world([PAYER]);
  try {
    const task = await markedTask(box, 'task-h1-1');
    dropWallet(box);
    const before = readIntakeLeaves(box.dir);
    const receipt = await assertSignedLegacy(task, 'http://127.0.0.1:9');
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
  const receipt = await assertSignedLegacy(task, 'http://127.0.0.1:9');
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
    await assertSignedLegacy(task, 'http://127.0.0.1:9');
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
    const receipt = await assertSignedLegacy(task, 'http://127.0.0.1:9');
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

function settledKey(payment) {
  const hex = (value, width) => {
    const raw = String(value).trim().toLowerCase().replace(/^0x/, '');
    if (raw.length !== width * 2) return null;
    return raw;
  };
  return houseAuthorizationKey({
    chainId: payment.chainId,
    token: hex(payment.token, 20),
    authorizer: hex(payment.authorizer, 20),
    nonce: hex(payment.nonce, 32),
  });
}

async function parkV13(box, taskId, baseUrl) {
  const task = await markedTask(box, taskId);
  let thrown = null;
  try {
    await buildReceipt({
      task,
      taskId: task.taskId,
      provider: 'mock',
      mock: true,
      proverConfigured: false,
      baseUrl,
      payment: housePayment(),
    });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown);
  assert.equal(task.meta.receiptTrack, 'v13');
  return task;
}

async function httpApp() {
  const { createApp } = await import('../src/server.js');
  const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
  try { getAIListener(); } catch { await initAIListener(); }
  const app = await createApp();
  const listener = getAIListener();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    listener,
    base,
    close: () => new Promise((done) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(done);
    }),
  };
}

async function hopsOf(url, init = {}) {
  const hops = [];
  let current = url;
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(current, { redirect: 'manual', ...init });
    const location = res.headers.get('location');
    hops.push({ status: res.status, location, res });
    if (!location || res.status < 300 || res.status >= 400) break;
    current = new URL(location, current).toString();
  }
  return hops;
}

test('H2-1 v13 task resolves in at most one redirect from /receipt/<taskId>', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const root = httpd.base;
    const task = await parkV13(box, 'task-h2-1', root);
    httpd.listener.activeTasks.set(task.taskId, task);
    const hops = await hopsOf(`${httpd.base}/receipt/${task.taskId}?format=json`);
    assert.equal(hops.length, 2);
    assert.equal(hops[0].status, 302);
    assert.equal(hops[0].location, `${root}/receipt/${task.meta.pendingId}`);
    assert.equal(new URL(hops[0].location).pathname === `/receipt/${task.taskId}`, false);
    assert.equal(hops[1].status < 300 || hops[1].status >= 400, true);
    assert.equal(hops[1].location, null);
    const bare = receiptGetAction({ taskId: task.taskId, meta: { receiptTrack: 'v13' } }, root);
    assert.equal(bare.kind, 'orphan');
    const selfUrl = `${root}/receipt/${task.taskId}`;
    const self = receiptGetAction({
      taskId: task.taskId,
      meta: { receiptTrack: 'v13', v13VerifyUrl: selfUrl },
    }, root);
    assert.equal(self.kind, 'orphan');
  } finally {
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H2-2 v13 task resolves in at most one redirect from by-tx', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const root = httpd.base;
    const task = await parkV13(box, 'task-h2-2', root);
    httpd.listener.activeTasks.set(task.taskId, task);
    const mixed = `0x${'AB'.repeat(32)}`;
    const bare = 'ab'.repeat(32).toUpperCase();
    for (const tx of [mixed, bare]) {
      const hops = await hopsOf(`${httpd.base}/receipt/by-tx?tx=${tx}&format=json`);
      assert.equal(hops.length, 2, tx);
      assert.equal(hops[0].status, 302);
      assert.equal(hops[0].location, `${root}/receipt/${task.meta.pendingId}`);
      assert.equal(hops[0].location.includes('/receipt/by-tx'), false);
      assert.equal(new URL(hops[0].location).pathname === `/receipt/${task.taskId}`, false);
      assert.equal(hops[1].location, null);
    }
  } finally {
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H2-3 pendingId and v13VerifyUrl are set by production code', async () => {
  const box = world([PAYER]);
  try {
    const root = 'https://allow.example.test';
    const payment = housePayment();
    const task = await parkV13(box, 'task-h2-3', root);
    const key = settledKey(payment);
    assert.equal(key.ok, true);
    const leaf = readIntakeLeaves(box.dir).leaves.find((row) => row.paymentRef === key.hex);
    assert.equal(typeof leaf.pendingId, 'string');
    assert.match(leaf.pendingId, /^[0-9a-f]{32}$/);
    assert.equal(task.meta.pendingId, leaf.pendingId);
    assert.equal(task.meta.v13VerifyUrl, `${root}/receipt/${leaf.pendingId}`);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H2-4 both fields survive a task-store reload', async () => {
  const box = world([PAYER]);
  const storeDir = mkdtempSync(join(tmpdir(), 'post-anchor-tasks-'));
  try {
    const root = 'https://allow.example.test';
    const tasks = new PersistentTaskStore({ dir: storeDir, persist: true });
    const task = await markedTask(box, 'task-h2-4');
    tasks.set(task.taskId, task);
    let thrown = null;
    try {
      await buildReceipt({
        task,
        taskId: task.taskId,
        provider: 'mock',
        mock: true,
        proverConfigured: false,
        baseUrl: root,
        payment: housePayment(),
      });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown);
    const again = new PersistentTaskStore({ dir: storeDir, persist: true });
    const loaded = again.get(task.taskId);
    assert.equal(loaded.meta.pendingId, task.meta.pendingId);
    assert.equal(loaded.meta.v13VerifyUrl, task.meta.v13VerifyUrl);
    assert.equal(loaded.meta.receiptTrack, 'v13');
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('H2-5 spoofed Host never changes Location', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const root = httpd.base;
    const task = await parkV13(box, 'task-h2-5', root);
    httpd.listener.activeTasks.set(task.taskId, task);
    const res = await fetch(`${httpd.base}/receipt/${task.taskId}?format=json`, {
      redirect: 'manual',
      headers: {
        Host: 'evil.example',
        'X-Forwarded-Host': 'also.evil.example',
      },
    });
    assert.equal(res.status, 302);
    const location = res.headers.get('location');
    assert.equal(location, `${root}/receipt/${task.meta.pendingId}`);
    assert.equal(location.includes('evil.example'), false);
  } finally {
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H2-6 a different caller following the redirect gets nothing', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const task = await parkV13(box, 'task-h2-6', 'https://allow.example.test');
    httpd.listener.activeTasks.set(task.taskId, task);
    const first = await fetch(`${httpd.base}/receipt/${task.meta.pendingId}?format=json`, { redirect: 'manual' });
    const second = await fetch(`${httpd.base}/receipt/${task.meta.pendingId}?format=json`, {
      redirect: 'manual',
      headers: { 'payment-signature': 'different-caller' },
    });
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    const a = await first.json();
    const b = await second.json();
    assert.deepEqual(a, b);
    assert.notEqual(a.v, 13);
    assert.equal(Object.hasOwn(a, 'proof'), false);
    assert.equal(Object.hasOwn(a, 'line'), false);
  } finally {
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('H2-7 orphan marked task never redirects to itself', async () => {
  const httpd = await httpApp();
  try {
    const taskId = 'task-h2-7';
    const task = {
      taskId,
      status: 'completed',
      meta: { receiptTrack: 'v13', source: 'openai-gateway' },
    };
    httpd.listener.activeTasks.set(taskId, task);
    const json = await fetch(`${httpd.base}/receipt/${taskId}?format=json`, { redirect: 'manual' });
    assert.equal(json.status, 409);
    assert.equal(json.headers.get('location'), null);
    assert.equal(json.headers.get('cache-control'), 'private, no-store');
    assert.equal(await json.text(), '{"code":"track_orphan","state":"track_orphan"}');
    const html = await fetch(`${httpd.base}/receipt/${taskId}`, {
      redirect: 'manual',
      headers: { Accept: 'text/html' },
    });
    assert.equal(html.status, 409);
    assert.equal(html.headers.get('cache-control'), 'private, no-store');
    const page = await html.text();
    assert.equal(page, '<!doctype html><title>Chit402</title><p>This receipt is not ready.</p>');
    assert.equal(page.includes(taskId), false);
  } finally {
    await httpd.close();
  }
});

test('N2 by-tx orphan is track_orphan and not a self redirect', async () => {
  const httpd = await httpApp();
  try {
    const taskId = 'task-n2-orphan';
    const tx = 'ab'.repeat(32);
    httpd.listener.activeTasks.set(taskId, {
      taskId,
      status: 'completed',
      intent: { paymentRef: `0x${tx}` },
      meta: { receiptTrack: 'v13', source: 'openai-gateway' },
    });
    const json = await fetch(`${httpd.base}/receipt/by-tx?tx=0x${tx}&format=json`, { redirect: 'manual' });
    assert.equal(json.status, 409);
    assert.equal(json.headers.get('location'), null);
    assert.equal(json.headers.get('cache-control'), 'private, no-store');
    assert.equal(await json.text(), '{"code":"track_orphan","state":"track_orphan"}');
    const html = await fetch(`${httpd.base}/receipt/by-tx?tx=0x${tx}`, {
      redirect: 'manual',
      headers: { Accept: 'text/html' },
    });
    assert.equal(html.status, 409);
    assert.equal(html.headers.get('location'), null);
    assert.equal(html.headers.get('cache-control'), 'private, no-store');
    assert.equal(await html.text(), '<!doctype html><title>Chit402</title><p>This receipt is not ready.</p>');
  } finally {
    await httpd.close();
  }
});

test('H2-8 legacy-track tasks are unchanged', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const task = await markedTask(box, 'task-h2-8');
    dropWallet(box);
    const receipt = await assertSignedLegacy(task, httpd.base);
    assert.equal(typeof receipt.issuer_signature.jws, 'string');
    httpd.listener.activeTasks.set(task.taskId, task);
    const tx = `0x${'AB'.repeat(32)}`;
    const byTx = await fetch(`${httpd.base}/receipt/by-tx?tx=${tx}&format=json`, { redirect: 'manual' });
    assert.equal(byTx.status, 302);
    const location = byTx.headers.get('location');
    assert.equal(location, `${httpd.base}/receipt/${encodeURIComponent(task.taskId)}?format=json`);
    assert.equal(await byTx.text(), `Found. Redirecting to ${location}`);
    const direct = await fetch(location, { redirect: 'manual' });
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('location'), null);
    const body = await direct.json();
    assert.equal(body.schema, 'chit402.receipt_shell.v1');
    assert.equal(body.receipt_id, task.taskId);
  } finally {
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

const RACE_LINE = 'ab'.repeat(1024);
const RACE_CALLER = { bookId: 'aa'.repeat(32), token: 'book-token' };

function raceRef(prefix, n) {
  return `${prefix}${n.toString(16).padStart(2, '0')}`.padEnd(160, 'a');
}

function raceDir() {
  const dir = mkdtempSync(join(tmpdir(), 'intake-race-'));
  chmodSync(dir, 0o700);
  return dir;
}

const HOLD_REFRESH = '<meta http-equiv="refresh" content="30">';

test('D-1 pending hold page has a 30 s meta refresh', async () => {
  const rendered = renderHoldPage('pending');
  assert.equal(rendered.includes(HOLD_REFRESH), true);
  const httpd = await httpApp();
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const pending = store.ensureHoldHandle({ key: 'settle:base:page-pending', holdClass: 'resolvable' });
  try {
    const res = await fetch(`${httpd.base}/receipt/late-${pending.pending_id}`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.equal(page.includes(HOLD_REFRESH), true);
    assert.equal(page.includes('pending'), true);
  } finally {
    await httpd.close();
  }
});

test('D-2 refund_owed hold page has none', async () => {
  const rendered = renderHoldPage('refund_owed');
  assert.equal(rendered.includes('http-equiv="refresh"'), false);
  const httpd = await httpApp();
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const owed = store.ensureHoldHandle({ key: 'stamp:page-owed', holdClass: 'terminal' });
  try {
    const res = await fetch(`${httpd.base}/receipt/late-${owed.pending_id}`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.text()).includes('http-equiv="refresh"'), false);
  } finally {
    await httpd.close();
  }
});

test('D-3 JSON bodies and headers are unchanged', async () => {
  const httpd = await httpApp();
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const pending = store.ensureHoldHandle({ key: 'settle:base:page-json', holdClass: 'resolvable' });
  const owed = store.ensureHoldHandle({ key: 'stamp:page-json', holdClass: 'terminal' });
  try {
    const pendingJson = await fetch(`${httpd.base}/receipt/late-${pending.pending_id}?format=json`);
    const owedJson = await fetch(`${httpd.base}/receipt/late-${owed.pending_id}?format=json`);
    assert.deepEqual(await pendingJson.json(), { status: 'pending' });
    assert.deepEqual(await owedJson.json(), { status: 'refund_owed', message: 'refund owed, do not pay again' });
    assert.equal(pendingJson.headers.get('cache-control'), 'private, no-store');
    assert.equal(owedJson.headers.get('cache-control'), 'private, no-store');
    assert.match(pendingJson.headers.get('content-type'), /application\/json/);
  } finally {
    await httpd.close();
  }
});

test('D-4 the v13 pending page keeps its refresh', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const task = await parkV13(box, 'task-d-4', httpd.base);
    const res = await fetch(`${httpd.base}/receipt/${task.meta.pendingId}`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(res.status, 202);
    const page = await res.text();
    assert.equal(page.includes(HOLD_REFRESH), true);
    assert.equal(page.includes('state pending_anchor'), true);
  } finally {
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('D-5 no id, address or payment fact appears in the page', async () => {
  const wallet = `0x${'22'.repeat(20)}`;
  const tx = 'cd'.repeat(32);
  const rendered = renderHoldPage('pending') + renderHoldPage('refund_owed');
  assert.equal(rendered.includes(wallet), false);
  assert.equal(rendered.includes(tx), false);
  const httpd = await httpApp();
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const pending = store.ensureHoldHandle({
    key: `settle:base:${wallet}:${tx}`,
    holdClass: 'resolvable',
  });
  try {
    const res = await fetch(`${httpd.base}/receipt/late-${pending.pending_id}`, {
      headers: { Accept: 'text/html' },
    });
    const page = await res.text();
    assert.equal(page.includes(pending.pending_id), false);
    assert.equal(page.includes(wallet), false);
    assert.equal(page.includes(tx), false);
    assert.equal(page.includes('settle:base'), false);
  } finally {
    await httpd.close();
  }
});

const BASE58 = 'ZooBase58MixCaseSigAaBbCc';

test('N3 a mixed-case base58 id with a non-hex letter is not folded', async () => {
  const sig = 'ZooBase58MixCaseSigAaBbCc';
  const lower = sig.toLowerCase();
  assert.notEqual(lower, sig);
  assert.equal(/[^0-9a-f]/i.test(sig), true);
  assert.equal(txLookupKey(sig), sig);
  assert.equal(txLookupKey(lower), lower);

  const snap = mkdtempSync(join(tmpdir(), 'post-anchor-b58-'));
  chmodSync(snap, 0o700);
  try {
    const tasks = new PersistentTaskStore({ dir: snap, persist: true, autoFlushMs: 0 });
    tasks.set('task-n3', {
      taskId: 'task-n3',
      status: 'completed',
      intent: { paymentRef: `solana:${sig}`, paymentRail: 'solana' },
    });
    tasks._refIndex.delete(sig);
    tasks._refIndex.delete(`solana:${sig}`);
    assert.equal(tasks.getByPaymentRef(sig).taskId, 'task-n3');
    assert.equal(tasks.getByPaymentRef(lower), undefined);
  } finally {
    rmSync(snap, { recursive: true, force: true });
  }

  const ledger = new UsageSettledLedger();
  const recorded = await ledger.append({
    task_id: 'task-n3-ledger',
    payment: { rail: 'solana', collected: true, ref: sig, amount: '1' },
  }, { agentId: 1 });
  assert.equal(recorded.ok === true || recorded.code === 'duplicate_ref', true);
  assert.equal(ledger.findByPaymentQuery(sig).task_id, 'task-n3-ledger');
  assert.equal(ledger.findByPaymentQuery(lower), null);
});

const SIG88 = `zN${'2'.repeat(86)}`;
const SIG64 = `zN${'2'.repeat(62)}`;

test('N3-88 an 88-char base58 signature is not folded', async () => {
  assert.equal(SIG88.length, 88);
  assert.notEqual(SIG88.toLowerCase(), SIG88);
  assert.equal(/[g-z]/i.test(SIG88), true);
  assert.equal(txLookupKey(SIG88), SIG88);
  assert.equal(txLookupKey(`0x${SIG88}`), `0x${SIG88}`);
  assert.equal(txLookupKey(SIG88.toLowerCase()), SIG88.toLowerCase());

  const snap = mkdtempSync(join(tmpdir(), 'post-anchor-b88-'));
  chmodSync(snap, 0o700);
  try {
    const tasks = new PersistentTaskStore({ dir: snap, persist: true, autoFlushMs: 0 });
    tasks.set('task-n88', {
      taskId: 'task-n88',
      status: 'completed',
      intent: { paymentRef: `solana:${SIG88}`, paymentRail: 'solana' },
    });
    tasks._refIndex.delete(SIG88);
    tasks._refIndex.delete(`solana:${SIG88}`);
    assert.equal(tasks.getByPaymentRef(SIG88).taskId, 'task-n88');
    assert.equal(tasks.getByPaymentRef(`solana:${SIG88}`).taskId, 'task-n88');
    assert.equal(tasks.getByPaymentRef(SIG88.toLowerCase()), undefined);
    assert.equal(tasks.getByPaymentRef(`solana:${SIG88.toLowerCase()}`), undefined);
  } finally {
    rmSync(snap, { recursive: true, force: true });
  }

  const ledger = new UsageSettledLedger();
  const recorded = await ledger.append({
    task_id: 'task-n88-ledger',
    payment: { rail: 'solana', collected: true, ref: SIG88, amount: '1' },
  }, { agentId: 1 });
  assert.equal(recorded.ok === true || recorded.code === 'duplicate_ref', true);
  assert.equal(ledger.findByPaymentQuery(SIG88).task_id, 'task-n88-ledger');
  assert.equal(ledger.findByPaymentQuery(SIG88.toLowerCase()), null);
  const prefixed = await ledger.append({
    task_id: 'task-n88-ox',
    payment: { rail: 'solana', collected: true, ref: `0x${SIG88}`, amount: '1' },
  }, { agentId: 1 });
  assert.equal(prefixed.ok === true || prefixed.code === 'duplicate_ref', true);
  assert.equal(ledger.findByPaymentQuery(`0x${SIG88}`).task_id, 'task-n88-ox');
  assert.equal(ledger.findByPaymentQuery(`0x${SIG88.toLowerCase()}`), null);

  const httpd = await httpApp();
  httpd.listener.activeTasks.set('task-n88-http', {
    taskId: 'task-n88-http',
    status: 'completed',
    intent: { paymentRef: `solana:${SIG88}`, paymentRail: 'solana' },
    issuerSignature: { jws: 'eyJ' },
    meta: { source: 'openai-gateway' },
  });
  try {
    const hit = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG88)}`, { redirect: 'manual' });
    assert.equal(hit.status, 302);
    assert.equal(hit.headers.get('location').endsWith('/receipt/task-n88-http'), true);
    const miss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG88.toLowerCase())}`, { redirect: 'manual' });
    assert.equal(miss.headers.get('location'), null);
    const oxMiss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(`0x${SIG88.toLowerCase()}`)}`, { redirect: 'manual' });
    assert.equal(oxMiss.headers.get('location'), null);
  } finally {
    await httpd.close();
  }
});

test('N3-64 a 64-char base58 signature is not folded', async () => {
  assert.equal(SIG64.length, 64);
  assert.notEqual(SIG64.toLowerCase(), SIG64);
  assert.equal(/[g-z]/i.test(SIG64), true);
  assert.equal(/^[0-9a-fA-F]{64}$/.test(SIG64), false);
  assert.equal(txLookupKey(SIG64), SIG64);
  assert.equal(txLookupKey(SIG64.toLowerCase()), SIG64.toLowerCase());

  const snap = mkdtempSync(join(tmpdir(), 'post-anchor-b64-'));
  chmodSync(snap, 0o700);
  try {
    const tasks = new PersistentTaskStore({ dir: snap, persist: true, autoFlushMs: 0 });
    tasks.set('task-n64', {
      taskId: 'task-n64',
      status: 'completed',
      intent: { paymentRef: `solana:${SIG64}`, paymentRail: 'solana' },
    });
    tasks._refIndex.delete(SIG64);
    tasks._refIndex.delete(`solana:${SIG64}`);
    assert.equal(tasks.getByPaymentRef(SIG64).taskId, 'task-n64');
    assert.equal(tasks.getByPaymentRef(SIG64.toLowerCase()), undefined);
    assert.equal(tasks.getByPaymentRef(`solana:${SIG64.toLowerCase()}`), undefined);
  } finally {
    rmSync(snap, { recursive: true, force: true });
  }

  const ledger = new UsageSettledLedger();
  const recorded = await ledger.append({
    task_id: 'task-n64-ledger',
    payment: { rail: 'solana', collected: true, ref: SIG64, amount: '1' },
  }, { agentId: 1 });
  assert.equal(recorded.ok === true || recorded.code === 'duplicate_ref', true);
  assert.equal(ledger.findByPaymentQuery(SIG64).task_id, 'task-n64-ledger');
  assert.equal(ledger.findByPaymentQuery(SIG64.toLowerCase()), null);

  const httpd = await httpApp();
  httpd.listener.activeTasks.set('task-n64-http', {
    taskId: 'task-n64-http',
    status: 'completed',
    intent: { paymentRef: `solana:${SIG64}`, paymentRail: 'solana' },
    issuerSignature: { jws: 'eyJ' },
    meta: { source: 'openai-gateway' },
  });
  try {
    const hit = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG64)}`, { redirect: 'manual' });
    assert.equal(hit.status, 302);
    assert.equal(hit.headers.get('location').endsWith('/receipt/task-n64-http'), true);
    const miss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG64.toLowerCase())}`, { redirect: 'manual' });
    assert.equal(miss.headers.get('location'), null);
  } finally {
    await httpd.close();
  }
});

const SIG87 = 'zN18FNVcjry6DLTahpw4BJRYfnu29GPWdksz7EMUbiqx5CKSZgov3AHQXemt18FNVcjry6DLTahpw4BJRYfnu29';
const SIG88B = 'zN18FNVcjry6DLTahpw4BJRYfnu29GPWdksz7EMUbiqx5CKSZgov3AHQXemt18FNVcjry6DLTahpw4BJRYfnu29G';

test('RX3 an 87-char and an 88-char base58 signature are not folded', async () => {
  for (const sig of [SIG87, SIG88B]) {
    assert.equal(sig.length === 87 || sig.length === 88, true);
    assert.equal(/^[1-9A-HJ-NP-Za-km-z]+$/.test(sig), true);
    assert.notEqual(sig.toLowerCase(), sig);
    assert.equal(/[g-z]/i.test(sig), true);
    assert.equal(/^[0-9a-fA-F]+$/.test(sig), false);
    assert.equal(txLookupKey(sig), sig);
    assert.equal(txLookupKey(sig.toLowerCase()), sig.toLowerCase());
  }

  const snap = mkdtempSync(join(tmpdir(), 'post-anchor-b87-'));
  chmodSync(snap, 0o700);
  try {
    const tasks = new PersistentTaskStore({ dir: snap, persist: true, autoFlushMs: 0 });
    for (const [id, sig] of [['task-rx87', SIG87], ['task-rx88', SIG88B]]) {
      tasks.set(id, {
        taskId: id,
        status: 'completed',
        intent: { paymentRef: `solana:${sig}`, paymentRail: 'solana' },
      });
      tasks._refIndex.delete(sig);
      tasks._refIndex.delete(`solana:${sig}`);
      assert.equal(tasks.getByPaymentRef(sig).taskId, id);
      assert.equal(tasks.getByPaymentRef(sig.toLowerCase()), undefined);
      assert.equal(tasks.getByPaymentRef(`solana:${sig.toLowerCase()}`), undefined);
    }
  } finally {
    rmSync(snap, { recursive: true, force: true });
  }

  const ledger = new UsageSettledLedger();
  for (const [id, sig] of [['task-rx87-ledger', SIG87], ['task-rx88-ledger', SIG88B]]) {
    const recorded = await ledger.append({
      task_id: id,
      payment: { rail: 'solana', collected: true, ref: sig, amount: '1' },
    }, { agentId: 1 });
    assert.equal(recorded.ok === true || recorded.code === 'duplicate_ref', true);
    assert.equal(ledger.findByPaymentQuery(sig).task_id, id);
    assert.equal(ledger.findByPaymentQuery(sig.toLowerCase()), null);
  }

  const httpd = await httpApp();
  httpd.listener.activeTasks.set('task-rx87-http', {
    taskId: 'task-rx87-http',
    status: 'completed',
    intent: { paymentRef: `solana:${SIG87}`, paymentRail: 'solana' },
    issuerSignature: { jws: 'eyJ' },
    meta: { source: 'openai-gateway' },
  });
  try {
    const hit = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG87)}`, { redirect: 'manual' });
    assert.equal(hit.status, 302);
    assert.equal(hit.headers.get('location').endsWith('/receipt/task-rx87-http'), true);
    const miss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG87.toLowerCase())}`, { redirect: 'manual' });
    assert.equal(miss.headers.get('location'), null);
  } finally {
    await httpd.close();
  }
});

test('RR1 a doubled row is counted once', async () => {
  const dir = raceDir();
  try {
    const row = {
      paymentRef: raceRef('f', 9),
      pendingId: 'bb'.repeat(16),
      bookId: 'cc'.repeat(32),
      tokenHash: 'dd'.repeat(32),
      line: RACE_LINE,
      hourStart: 0,
      state: 'pending_anchor',
      finality: 'pending',
      receiptId: 'ee'.repeat(16),
      epoch: 1,
      txHash: 'ee'.repeat(32),
    };
    const intake = openIntake(dir);
    intake.leaves.push(row);
    intake.io.writeFileSync(join(dir, 'pending-intake.json'), `${JSON.stringify({ v: 1, leaves: intake.leaves })}\n`);
    const lookup = async () => ({
      task: { taskId: 'leg', issuerSignature: { jws: 'eyJhbGciOiJub25lIn0.e30.e30' } },
      ledgerRow: null,
    });
    let links = 0;
    const io = {
      ...fs,
      linkSync(from, to) {
        if (String(to).endsWith('.lock')) links += 1;
        return fs.linkSync(from, to);
      },
    };
    const first = await retireLegacyRows({ dir, lookup, io });
    assert.equal(first.doubled, 1);
    links = 0;
    const second = await retireLegacyRows({ dir, lookup, io });
    assert.equal(second.doubled, 0);
    assert.equal(links, 0);
    assert.equal(readIntakeLeaves(dir).leaves[0].doubled, 'legacy_receipt_exists');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function holdIntake(dir) {
  const flag = { held: true };
  const real = fs.openSync;
  fs.openSync = function holdOpen(p, flags, mode) {
    if (flag.held && String(p).endsWith('pending-intake.json.tmp')) {
      const err = new Error('intake held');
      err.code = 'intake_not_booked';
      throw err;
    }
    return real.call(fs, p, flags, mode);
  };
  return {
    child: { on(ev, fn) { if (ev === 'close' && typeof fn === 'function') fn(); }, kill() {} },
    ready: Promise.resolve(),
    release() { flag.held = false; },
    restore() {
      flag.held = false;
      fs.openSync = real;
    },
  };
}

function paidIssue(box, nonce, ready) {
  flagsOn();
  return {
    env: process.env,
    dir: box.sealerDir,
    store: box.store,
    caller: { bookId: box.book.id, token: box.book.token },
    client: { async send() { return {}; } },
    send: async () => '0x1',
    baseUrl: 'http://127.0.0.1:9',
    payment: {
      chainId: 8453,
      token: TOKEN.toLowerCase(),
      from: '11'.repeat(20),
      to: '22'.repeat(20),
      authorizer: '11'.repeat(20),
      nonce,
      value: '2000',
      method: 1,
      saltP: '55'.repeat(32),
    },
    observation: ready ? {
      blockNumber: 40,
      finalizedNumber: 40,
      blockHash: 'ab'.repeat(32),
      blockTime: 1700000000,
      txIndex: 1,
      localLogIndex: 0,
      txHash: 'cd'.repeat(32),
      hourStart: 1699999200,
    } : { txHash: 'cd'.repeat(32) },
  };
}

test('N1-short a brief intake hold still books the paid leaf', async () => {
  const box = world([PAYER]);
  const hold = holdIntake(box.dir);
  try {
    await hold.ready;
    const pending = issueHouseReceipt(paidIssue(box, '61'.repeat(32), true));
    await new Promise((resolve) => { setTimeout(resolve, 70); });
    hold.release();
    const issued = await pending;
    assert.equal(issued.status, 202, JSON.stringify(issued.body));
    assert.equal(issued.body.state, 'pending_anchor');
    assert.notEqual(issued.body.code, 'refund_owed');
    const leaves = readIntakeLeaves(box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].state, 'pending_anchor');
  } finally {
    hold.release();
    try { hold.child.kill(); } catch { /* already exited */ }
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('N1-long a held intake lock is retryable and a later replay books', async () => {
  const box = world([PAYER]);
  const hold = holdIntake(box.dir);
  try {
    await hold.ready;
    const started = Date.now();
    const issued = await issueHouseReceipt(paidIssue(box, '62'.repeat(32), true));
    assert.ok(Date.now() - started < 1500);
    assert.equal(issued.status, 503, JSON.stringify(issued.body));
    assert.equal(issued.paid, true);
    assert.equal(issued.body.retryable, true);
    assert.equal(issued.body.code, 'intake_not_booked');
    assert.notEqual(issued.body.code, 'refund_owed');
    assert.notEqual(issued.body.state, 'refund_owed');
    const blocked = readIntakeLeaves(box.dir).leaves;
    assert.equal(blocked.length, 0);
    hold.release();
    await new Promise((resolve) => { hold.child.on('close', resolve); });
    const replay = await issueHouseReceipt(paidIssue(box, '62'.repeat(32), true));
    assert.equal(replay.status, 202, JSON.stringify(replay.body));
    const leaves = readIntakeLeaves(box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].state, 'pending_anchor');
    assert.notEqual(leaves[0].state, 'refund_owed');
  } finally {
    hold.release();
    try { hold.child.kill(); } catch { /* already exited */ }
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('N1-await a brief hold still parks an awaiting row', async () => {
  const box = world([PAYER]);
  const hold = holdIntake(box.dir);
  try {
    await hold.ready;
    const pending = issueHouseReceipt(paidIssue(box, '63'.repeat(32), false));
    await new Promise((resolve) => { setTimeout(resolve, 70); });
    hold.release();
    const issued = await pending;
    assert.equal(issued.status, 202, JSON.stringify(issued.body));
    assert.notEqual(issued.body.code, 'refund_owed');
    const leaves = readIntakeLeaves(box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].state, 'awaiting_block');
  } finally {
    hold.release();
    try { hold.child.kill(); } catch { /* already exited */ }
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('PR3 a long hold on the awaiting path stays retryable and writes no refund leaf', async () => {
  const box = world([PAYER]);
  const hold = holdIntake(box.dir);
  try {
    await hold.ready;
    const started = Date.now();
    const issued = await issueHouseReceipt(paidIssue(box, '64'.repeat(32), false));
    assert.ok(Date.now() - started < 1500);
    assert.equal(issued.status, 503, JSON.stringify(issued.body));
    assert.equal(issued.paid, true);
    assert.equal(issued.retryAfter, 1);
    assert.equal(issued.body.retryable, true);
    assert.equal(issued.body.code, 'intake_not_booked');
    assert.equal(issued.body.paid, true);
    assert.notEqual(issued.body.state, 'refund_owed');
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    hold.release();
    try { hold.child.kill(); } catch { /* already exited */ }
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('B1-1 an EIO on the awaiting path is intake_unavailable and writes no refund leaf', async () => {
  const box = world([PAYER]);
  const issue = paidIssue(box, '71'.repeat(32), false);
  issue.intakeIo = {
    ...fs,
    openSync(p, flags, mode) {
      if (String(p).endsWith('pending-intake.json.tmp')) {
        const err = new Error('eio');
        err.code = 'EIO';
        throw err;
      }
      return fs.openSync(p, flags, mode);
    },
  };
  try {
    const started = Date.now();
    const issued = await issueHouseReceipt(issue);
    assert.ok(Date.now() - started < 200, `elapsed ${Date.now() - started}`);
    assert.equal(issued.status, 503, JSON.stringify(issued.body));
    assert.equal(issued.body.code, 'intake_unavailable');
    assert.equal(issued.body.paid, true);
    assert.equal(issued.body.retryable, false);
    assert.equal(issued.paid, true);
    assert.equal(issued.retryAfter, null);
    assert.notEqual(issued.body.state, 'refund_owed');
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

function failFirstIntakeRead() {
  let failed = false;
  return {
    ...fs,
    openSync(p, flags, mode) {
      const path = String(p);
      if (!failed && path.endsWith('pending-intake.json') && !path.endsWith('.tmp')) {
        failed = true;
        const err = new Error('transient');
        err.code = 'EIO';
        throw err;
      }
      return fs.openSync(p, flags, mode);
    },
  };
}

test('PU2 a transient read failure then a good reread is not a refund', async () => {
  const box = world([PAYER]);
  writeFileSync(join(box.dir, 'pending-intake.json'), `${JSON.stringify({ v: 1, leaves: [] })}\n`, { mode: 0o600 });
  const readyIssue = paidIssue(box, '72'.repeat(32), true);
  readyIssue.intakeIo = failFirstIntakeRead();
  const awaitIssue = paidIssue(box, '73'.repeat(32), false);
  awaitIssue.intakeIo = failFirstIntakeRead();
  try {
    const ready = await issueHouseReceipt(readyIssue);
    assert.equal(ready.status, 503, JSON.stringify(ready.body));
    assert.equal(ready.body.code, 'intake_unavailable');
    assert.equal(ready.body.paid, true);
    assert.equal(ready.body.retryable, false);
    assert.notEqual(ready.status, 409);
    assert.notEqual(ready.body.code, 'refund_owed');
    const parked = await issueHouseReceipt(awaitIssue);
    assert.equal(parked.status, 503, JSON.stringify(parked.body));
    assert.equal(parked.body.code, 'intake_unavailable');
    assert.equal(parked.body.paid, true);
    assert.equal(parked.body.retryable, false);
    assert.notEqual(parked.status, 409);
    assert.notEqual(parked.body.code, 'refund_owed');
    const leaves = readIntakeLeaves(box.dir).leaves;
    assert.equal(leaves.length, 0);
    assert.equal(leaves.filter((row) => row.state === 'refund_owed').length, 0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('B-1 txLookupKey leaves mixed-case base58 unchanged', () => {
  assert.equal(txLookupKey(BASE58), BASE58);
  assert.equal(txLookupKey(`solana:${BASE58}`), `solana:${BASE58}`);
  assert.equal(txLookupKey(`  ${BASE58}  `), BASE58);
});

test('B-2 hex folds to lowercase with 0x added', () => {
  const lower = 'ab'.repeat(32);
  const upper = 'AB'.repeat(32);
  assert.equal(txLookupKey(`0x${upper}`), `0x${lower}`);
  assert.equal(txLookupKey(upper), `0x${lower}`);
  assert.equal(txLookupKey(`base:0x${upper}`), `base:0x${lower}`);
  assert.equal(txLookupKey(`base:${upper}`), `base:0x${lower}`);
});

test('B-3 a base58 id that looks like hex-only letters but is not 64 or 0x stays unchanged', () => {
  const shortHexLetters = 'ab'.repeat(20);
  const almost = 'abcdef'.repeat(10) + 'a';
  assert.equal(shortHexLetters.length === 64, false);
  assert.equal(txLookupKey(shortHexLetters), shortHexLetters);
  assert.equal(txLookupKey(`solana:${almost}`), `solana:${almost}`);
  assert.equal(txLookupKey(BASE58), BASE58);
});

test('B-4 every caller', async () => {
  setLegacyLookup(null);
  const httpd = await httpApp();
  const wrong = BASE58.toLowerCase();
  httpd.listener.activeTasks.set('task-b58', {
    taskId: 'task-b58',
    status: 'completed',
    intent: { paymentRef: `solana:${BASE58}`, paymentRail: 'solana' },
    issuerSignature: { jws: 'eyJ' },
    meta: { source: 'openai-gateway' },
  });
  try {
    const found = lookupLegacyPayment(BASE58);
    assert.equal(found.task && found.task.taskId, 'task-b58');
    const viaLegacy = legacyForPayment(BASE58);
    assert.equal(viaLegacy.task && viaLegacy.task.taskId, 'task-b58');
    const missed = lookupLegacyPayment(wrong);
    assert.equal(missed.task, null);
    assert.equal(missed.ledgerRow, null);
    const saved = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(BASE58)}`, { redirect: 'manual' });
    assert.equal(saved.status, 302);
    assert.equal(saved.headers.get('location').endsWith('/receipt/task-b58'), true);
    const missedHttp = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(wrong)}`, { redirect: 'manual' });
    assert.equal(missedHttp.headers.get('location'), null);

    const { lateIssueLedger } = await import('../src/usage-settled.js');
    const ledgerSig = 'YakLedger58MixCaseSigQq';
    const recorded = await lateIssueLedger().append({
      task_id: 'task-b58-ledger',
      payment: { rail: 'solana', collected: true, ref: ledgerSig, amount: '1' },
    }, { agentId: 1 });
    assert.equal(recorded.ok === true || recorded.code === 'duplicate_ref', true);
    const ledgerHit = lookupLegacyPayment(ledgerSig);
    assert.equal(ledgerHit.task, null);
    assert.equal(ledgerHit.ledgerRow && ledgerHit.ledgerRow.task_id, 'task-b58-ledger');
    const ledgerMiss = lookupLegacyPayment(ledgerSig.toLowerCase());
    assert.equal(ledgerMiss.ledgerRow, null);
    const booked = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(ledgerSig)}`, { redirect: 'manual' });
    assert.equal(booked.status, 302);
    assert.equal(booked.headers.get('location').endsWith('/receipt/task-b58-ledger'), true);
  } finally {
    await httpd.close();
  }
});

test('B-5 the parked-row retire trace still works', async () => {
  setLegacyLookup(null);
  const httpd = await httpApp();
  const box = world([PAYER]);
  const bare = 'cd'.repeat(32);
  const primary = await listen(() => '0x2105');
  const secondary = await listen(() => '0x2105');
  let handle = null;
  try {
    httpd.listener.activeTasks.set('task-b5', {
      taskId: 'task-b5',
      status: 'completed',
      intent: { paymentRef: `base:0x${bare}` },
      issuerSignature: { jws: 'eyJ' },
      meta: { source: 'openai-gateway' },
    });
    httpd.listener.activeTasks.set('task-b5-sol', {
      taskId: 'task-b5-sol',
      status: 'completed',
      intent: { paymentRef: `solana:${BASE58}` },
      issuerSignature: { jws: 'eyJ' },
      meta: { source: 'openai-gateway' },
    });
    const intake = openIntake(box.dir);
    const booked = bookLeaf(intake, {
      paymentRef: raceRef('f', 1),
      line: RACE_LINE,
      caller: RACE_CALLER,
      hourStart: 0,
    });
    const bookedSol = bookLeaf(intake, {
      paymentRef: raceRef('f', 2),
      line: RACE_LINE,
      caller: RACE_CALLER,
      hourStart: 0,
    });
    assert.equal(booked.ok, true);
    assert.equal(bookedSol.ok, true);
    assert.equal(updateLeaf(box.dir, raceRef('f', 1), (row) => { row.txHash = bare; }).ok, true);
    assert.equal(updateLeaf(box.dir, raceRef('f', 2), (row) => { row.txHash = BASE58; }).ok, true);
    const ports = { 'primary.example.test': primary.port, 'secondary.example.org': secondary.port };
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
      },
    });
    assert.equal(handle.started, true);
    const leaves = readIntakeLeaves(box.dir).leaves;
    const hexRow = leaves.find((row) => row.txHash === bare);
    const solRow = leaves.find((row) => row.txHash === BASE58);
    assert.equal(hexRow.state, 'retired');
    assert.equal(hexRow.retiredReason, 'legacy_receipt_exists');
    assert.equal(solRow.state, 'retired');
    assert.equal(solRow.retiredReason, 'legacy_receipt_exists');
  } finally {
    if (handle) await handle.stop();
    else stopV13AnchorScheduler();
    await primary.close();
    await secondary.close();
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('R3-hook a paid intake miss stays intake_not_booked and a store error does not', () => {
  const busy = v13PaidHookFailure(Object.assign(new Error('busy'), { code: 'intake_not_booked' }), { ref: 'base:local' });
  assert.equal(busy.status, 503);
  assert.equal(busy.retryAfter, 1);
  assert.equal(busy.body.code, 'intake_not_booked');
  assert.equal(busy.body.paid, true);
  assert.equal(busy.body.retryable, true);
  const down = v13PaidHookFailure(Object.assign(new Error('down'), { code: 'intake_unavailable' }), null);
  assert.equal(down.status, 503);
  assert.equal(down.retryAfter, null);
  assert.equal(down.body.code, 'intake_unavailable');
  assert.equal(down.body.paid, true);
  assert.equal(down.body.retryable, false);
});

function listenLocal(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('R3 a paid chat 503 while the lock is held replays into one leaf and one settle', async () => {
  const payTo = '0x8453000000000000000000000000000000000001';
  let settles = 0;
  const fac = await listenLocal((req, res) => {
    if (String(req.url || '').endsWith('/settle')) settles += 1;
    const txRef = `0x${'ab'.repeat(32)}`;
    const payload = String(req.url || '').endsWith('/verify')
      ? { isValid: true, valid: true, payer: PAYER }
      : { success: true, settled: true, transaction: txRef, txRef, network: 'base', payer: PAYER };
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(payload));
  });
  const rpc = await listenLocal((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id || 1,
        result: { number: '0x28', timestamp: '0x6553f000', hash: `0x${'ab'.repeat(32)}` },
      }));
    });
  });
  const { default: config } = await import('../src/config.js');
  const { installEchoChainReader, clearChainReaderForTests } = await import('../src/x402-chain.js');
  const express = (await import('express')).default;
  const prev = { ...config.x402 };
  config.x402.enabled = true;
  config.x402.network = 'base';
  config.x402.payTo = payTo;
  config.x402.gatewayUrl = fac.url;
  config.x402.facilitatorProvider = 'zan';
  config.x402.baseRpcUrl = rpc.url;
  config.x402.apiKey = 'testkey';
  installEchoChainReader();
  flagsOn();
  const box = world([PAYER]);
  const hold = holdIntake(box.dir);
  let server;
  try {
    const app = express();
    app.use(express.json());
    registerOpenAIRoutes(app, {
      rateLimit: (_req, _res, next) => next(),
      authenticate: (_req, _res, next) => next(),
      isAuthorised: () => false,
    });
    server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const chat = { model: 'theta/qwen3', messages: [{ role: 'user', content: 'book' }], max_tokens: 8 };
    const header = Buffer.from(JSON.stringify({
      x402Version: 1,
      payload: {
        signature: `0x${'11'.repeat(65)}`,
        authorization: {
          from: PAYER,
          to: payTo,
          value: '2000',
          validAfter: '0',
          validBefore: String(Math.floor(Date.now() / 1000) + 3600),
          nonce: `0x${'71'.repeat(32)}`,
        },
      },
      accepted: { asset: `0x${TOKEN}` },
    })).toString('base64');
    const challenge = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chat),
    });
    assert.equal(challenge.status, 402);
    const offered = await challenge.json();
    const nonce = offered.accepts[0].extra.nonce;
    await hold.ready;
    const paid = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-payment': header,
        'x-payment-nonce': nonce,
      },
      body: JSON.stringify(chat),
    });
    const missedText = await paid.text();
    let missed = {};
    try { missed = JSON.parse(missedText); } catch { missed = { raw: missedText }; }
    assert.equal(paid.status, 503, missedText);
    assert.equal(missed.code, 'intake_not_booked');
    assert.equal(missed.paid, true);
    assert.equal(missed.retryable, true);
    assert.equal(paid.headers.get('retry-after'), '1');
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    assert.equal(settles, 1);
    hold.release();
    await new Promise((resolve) => { hold.child.on('close', resolve); });
    const replay = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-payment': header,
        'x-payment-nonce': nonce,
      },
      body: JSON.stringify(chat),
    });
    const bookedText = await replay.text();
    let booked = {};
    try { booked = JSON.parse(bookedText); } catch { booked = { raw: bookedText }; }
    assert.equal(replay.status, 202, bookedText);
    assert.equal(settles, 1);
    const leaves = readIntakeLeaves(box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.notEqual(leaves[0].state, 'refund_owed');
  } finally {
    hold.release();
    try { hold.child.kill(); } catch { /* already exited */ }
    setV13Runtime(null);
    clearChainReaderForTests();
    Object.assign(config.x402, prev);
    if (server) await new Promise((resolve) => server.close(resolve));
    await fac.close();
    await rpc.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SHOULD-1 a paid chat replay stays 503 until the awaiting row is booked, then one real redirect', async () => {
  const payTo = '0x8453000000000000000000000000000000000001';
  const txRef = `0x${'6a'.repeat(32)}`;
  let settles = 0;
  const rpcMode = { receipt: false };
  const fac = await listenLocal((req, res) => {
    if (String(req.url || '').endsWith('/settle')) settles += 1;
    const payload = String(req.url || '').endsWith('/verify')
      ? { isValid: true, valid: true, payer: PAYER }
      : { success: true, settled: true, transaction: txRef, txRef, network: 'base', payer: PAYER };
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(payload));
  });
  const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const word = (hex) => `0x${String(hex).replace(/^0x/i, '').toLowerCase().padStart(64, '0')}`;
  const rpc = await listenLocal((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
      const block = { number: '0x28', timestamp: '0x6553f000', hash: `0x${'ab'.repeat(32)}` };
      let result = block;
      if (parsed.method === 'eth_getTransactionReceipt') {
        result = rpcMode.receipt ? {
          status: '0x1',
          blockNumber: '0x28',
          blockHash: block.hash,
          transactionIndex: '0x1',
          logs: [{
            address: `0x${TOKEN.toLowerCase()}`,
            topics: [transferTopic, word('11'.repeat(20)), word(payTo)],
            data: word('7d0'),
            logIndex: '0x0',
          }],
        } : null;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id || 1, result }));
    });
  });
  const { default: config } = await import('../src/config.js');
  const { clearChainReaderForTests, setChainReaderForTests } = await import('../src/x402-chain.js');
  const { stopBaseAwaitingSweep } = await import('../src/x402-settle.js');
  const express = (await import('express')).default;
  const prevX402 = { ...config.x402 };
  const prevBase = config.service?.publicBaseUrl;
  config.x402.enabled = true;
  config.x402.network = 'base';
  config.x402.payTo = payTo;
  config.x402.gatewayUrl = fac.url;
  config.x402.facilitatorProvider = 'zan';
  config.x402.baseRpcUrl = rpc.url;
  config.x402.apiKey = 'testkey';
  setChainReaderForTests(async ({ challenge, facilitator }) => {
    const tx = facilitator?.transaction || facilitator?.txRef || null;
    const payer = facilitator?.payer || null;
    if (!challenge || !tx || !payer) return { ok: false, code: 'settle_unconfirmed' };
    return {
      ok: true,
      confirmed: true,
      amount: String(challenge.amount),
      payer,
      payTo: challenge.payTo,
      transaction: tx,
      network: challenge.network,
      logIndex: 0,
      blockNumber: 40,
      transactionIndex: 1,
      localLogIndex: 0,
      slot: null,
    };
  });
  flagsOn();
  const httpd = await httpApp();
  const box = world([PAYER]);
  stopBaseAwaitingSweep();
  const bound = houseAuthorizationKey({
    chainId: 8453,
    token: TOKEN.toLowerCase(),
    authorizer: '11'.repeat(20),
    nonce: '4e'.repeat(32),
  });
  assert.equal(bound.ok, true);
  plantAwaiting(box, bound.hex);
  const hold = holdIntake(box.dir);
  let server;
  try {
    if (config.service) config.service.publicBaseUrl = httpd.base;
    const app = express();
    app.use(express.json());
    registerOpenAIRoutes(app, {
      rateLimit: (_req, _res, next) => next(),
      authenticate: (_req, _res, next) => next(),
      isAuthorised: () => false,
    });
    server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const chat = { model: 'theta/qwen3', messages: [{ role: 'user', content: 'book' }], max_tokens: 8 };
    const header = Buffer.from(JSON.stringify({
      x402Version: 1,
      payload: {
        signature: `0x${'11'.repeat(65)}`,
        authorization: {
          from: PAYER,
          to: payTo,
          value: '2000',
          validAfter: '0',
          validBefore: String(Math.floor(Date.now() / 1000) + 3600),
          nonce: `0x${'4e'.repeat(32)}`,
        },
      },
      accepted: { asset: `0x${TOKEN}` },
    })).toString('base64');
    const challenge = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chat),
    });
    assert.equal(challenge.status, 402);
    const offered = await challenge.json();
    const nonce = offered.accepts[0].extra.nonce;
    const seen = new Set(httpd.listener.activeTasks.keys());
    await hold.ready;
    const paidHeaders = {
      'content-type': 'application/json',
      'x-payment': header,
      'x-payment-nonce': nonce,
    };
    const paid = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: paidHeaders, body: JSON.stringify(chat) });
    const missedText = await paid.text();
    let missed = {};
    try { missed = JSON.parse(missedText); } catch { missed = { raw: missedText }; }
    assert.equal(paid.status, 503, missedText);
    assert.equal(missed.code, 'intake_not_booked');
    assert.equal(missed.retryable, true);
    const opened = [...httpd.listener.activeTasks.keys()].filter((id) => !seen.has(id));
    assert.equal(opened.length, 1);
    const taskUrl = `${httpd.base}/receipt/${opened[0]}?format=json`;
    hold.release();
    rpcMode.receipt = false;
    const cold = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: paidHeaders, body: JSON.stringify(chat) });
    const coldText = await cold.text();
    let coldBody = {};
    try { coldBody = JSON.parse(coldText); } catch { coldBody = { raw: coldText }; }
    assert.equal(cold.status, 503, coldText);
    assert.equal(coldBody.code, 'intake_not_booked');
    assert.equal(coldBody.retryable, true);
    const parked = readIntakeLeaves(box.dir).leaves;
    assert.equal(parked.length, 1);
    assert.equal(parked[0].state, 'awaiting_block');
    assert.equal(parked[0].line, null);
    assert.equal(parked[0].paymentRef, bound.hex);
    const orphan = await fetch(taskUrl, { redirect: 'manual' });
    assert.equal(orphan.status, 409);
    assert.equal(orphan.headers.get('location'), null);
    assert.equal(await orphan.text(), '{"code":"track_orphan","state":"track_orphan"}');
    rpcMode.receipt = true;
    const warm = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: paidHeaders, body: JSON.stringify(chat) });
    const warmText = await warm.text();
    assert.equal(warm.status, 202, warmText);
    assert.equal(settles, 1);
    const leaves = readIntakeLeaves(box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].state, 'pending_anchor');
    assert.notEqual(leaves[0].state, 'refund_owed');
    assert.equal(leaves[0].paymentRef, bound.hex);
    assert.match(leaves[0].pendingId, /^[0-9a-f]{32}$/);
    assert.equal(leaves[0].line == null, false);
    const hops = await hopsOf(taskUrl);
    assert.equal(hops.length, 2, JSON.stringify(hops.map((hop) => ({ status: hop.status, location: hop.location }))));
    assert.equal(hops[0].status, 302);
    assert.equal(hops[0].location, `${httpd.base}/receipt/${leaves[0].pendingId}`);
    assert.match(hops[0].location, /\/receipt\/[0-9a-f]{32}$/);
    assert.equal(hops[1].status, 202);
    assert.equal(hops[1].location, null);
  } finally {
    hold.restore();
    stopBaseAwaitingSweep();
    setV13Runtime(null);
    clearChainReaderForTests();
    Object.assign(config.x402, prevX402);
    if (config.service) config.service.publicBaseUrl = prevBase;
    if (server) await new Promise((resolve) => server.close(resolve));
    await httpd.close();
    await fac.close();
    await rpc.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

// The committing rename of a booked leaf is the last write before
// houseIntakeReplay re-reads the row for bookedAwaitingReplay. Rewriting
// pendingId there leaves the response body on the real leaf id.
function swapNextBookedPendingId(nextId) {
  const real = fs.renameSync;
  let armed = true;
  fs.renameSync = function swapBookedId(from, to) {
    if (armed && String(to).endsWith('pending-intake.json') && String(from).endsWith('pending-intake.json.tmp')) {
      const parsed = JSON.parse(fs.readFileSync(from, 'utf8'));
      const leaf = parsed && parsed.leaves && parsed.leaves[0];
      if (leaf && leaf.state === 'pending_anchor' && typeof leaf.pendingId === 'string') {
        leaf.pendingId = nextId;
        fs.writeFileSync(from, JSON.stringify(parsed), { mode: 0o600 });
        armed = false;
      }
    }
    return real.call(fs, from, to);
  };
  return () => { fs.renameSync = real; };
}

async function openParkedPaidChat({ authNonce, txHex }) {
  const payTo = '0x8453000000000000000000000000000000000001';
  const txRef = `0x${txHex}`;
  let settles = 0;
  const rpcMode = { receipt: false };
  let hold = null;
  let server = null;
  let httpd = null;
  let fac = null;
  let rpc = null;
  let box = null;
  let config = null;
  let prevX402 = null;
  let prevBase = null;
  let closed = false;
  const { clearChainReaderForTests, setChainReaderForTests } = await import('../src/x402-chain.js');
  const { stopBaseAwaitingSweep } = await import('../src/x402-settle.js');
  const close = async () => {
    if (closed) return;
    closed = true;
    if (hold) hold.restore();
    stopBaseAwaitingSweep();
    setV13Runtime(null);
    clearChainReaderForTests();
    if (config) {
      Object.assign(config.x402, prevX402);
      if (config.service) config.service.publicBaseUrl = prevBase;
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    if (httpd) await httpd.close();
    if (fac) await fac.close();
    if (rpc) await rpc.close();
    if (box) rmSync(box.root, { recursive: true, force: true });
  };
  try {
    fac = await listenLocal((req, res) => {
      if (String(req.url || '').endsWith('/settle')) settles += 1;
      const payload = String(req.url || '').endsWith('/verify')
        ? { isValid: true, valid: true, payer: PAYER }
        : { success: true, settled: true, transaction: txRef, txRef, network: 'base', payer: PAYER };
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(payload));
    });
    const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const word = (hex) => `0x${String(hex).replace(/^0x/i, '').toLowerCase().padStart(64, '0')}`;
    rpc = await listenLocal((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
        const block = { number: '0x28', timestamp: '0x6553f000', hash: `0x${'ab'.repeat(32)}` };
        let result = block;
        if (parsed.method === 'eth_getTransactionReceipt') {
          result = rpcMode.receipt ? {
            status: '0x1',
            blockNumber: '0x28',
            blockHash: block.hash,
            transactionIndex: '0x1',
            logs: [{
              address: `0x${TOKEN.toLowerCase()}`,
              topics: [transferTopic, word('11'.repeat(20)), word(payTo)],
              data: word('7d0'),
              logIndex: '0x0',
            }],
          } : null;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id || 1, result }));
      });
    });
    ({ default: config } = await import('../src/config.js'));
    prevX402 = { ...config.x402 };
    prevBase = config.service?.publicBaseUrl;
    config.x402.enabled = true;
    config.x402.network = 'base';
    config.x402.payTo = payTo;
    config.x402.gatewayUrl = fac.url;
    config.x402.facilitatorProvider = 'zan';
    config.x402.baseRpcUrl = rpc.url;
    config.x402.apiKey = 'testkey';
    setChainReaderForTests(async ({ challenge, facilitator }) => {
      const tx = facilitator?.transaction || facilitator?.txRef || null;
      const payer = facilitator?.payer || null;
      if (!challenge || !tx || !payer) return { ok: false, code: 'settle_unconfirmed' };
      return {
        ok: true,
        confirmed: true,
        amount: String(challenge.amount),
        payer,
        payTo: challenge.payTo,
        transaction: tx,
        network: challenge.network,
        logIndex: 0,
        blockNumber: 40,
        transactionIndex: 1,
        localLogIndex: 0,
        slot: null,
      };
    });
    flagsOn();
    httpd = await httpApp();
    box = world([PAYER]);
    stopBaseAwaitingSweep();
    const bound = houseAuthorizationKey({
      chainId: 8453,
      token: TOKEN.toLowerCase(),
      authorizer: '11'.repeat(20),
      nonce: authNonce,
    });
    assert.equal(bound.ok, true);
    plantAwaiting(box, bound.hex);
    hold = holdIntake(box.dir);
    if (config.service) config.service.publicBaseUrl = httpd.base;
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    registerOpenAIRoutes(app, {
      rateLimit: (_req, _res, next) => next(),
      authenticate: (_req, _res, next) => next(),
      isAuthorised: () => false,
    });
    server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const chat = { model: 'theta/qwen3', messages: [{ role: 'user', content: 'book' }], max_tokens: 8 };
    const header = Buffer.from(JSON.stringify({
      x402Version: 1,
      payload: {
        signature: `0x${'11'.repeat(65)}`,
        authorization: {
          from: PAYER,
          to: payTo,
          value: '2000',
          validAfter: '0',
          validBefore: String(Math.floor(Date.now() / 1000) + 3600),
          nonce: `0x${authNonce}`,
        },
      },
      accepted: { asset: `0x${TOKEN}` },
    })).toString('base64');
    const challenge = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chat),
    });
    assert.equal(challenge.status, 402);
    const offered = await challenge.json();
    const nonce = offered.accepts[0].extra.nonce;
    const seen = new Set(httpd.listener.activeTasks.keys());
    await hold.ready;
    const paidHeaders = {
      'content-type': 'application/json',
      'x-payment': header,
      'x-payment-nonce': nonce,
    };
    const paid = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: paidHeaders, body: JSON.stringify(chat) });
    const missedText = await paid.text();
    assert.equal(paid.status, 503, missedText);
    hold.restore();
    hold = null;
    const opened = [...httpd.listener.activeTasks.keys()].filter((id) => !seen.has(id));
    assert.equal(opened.length, 1);
    const task = httpd.listener.activeTasks.get(opened[0]);
    return {
      settles: () => settles,
      httpd,
      box,
      task,
      taskUrl: `${httpd.base}/receipt/${opened[0]}?format=json`,
      armReceipt() { rpcMode.receipt = true; },
      replay: () => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: paidHeaders, body: JSON.stringify(chat) }),
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

test('D2-4 a landed pending id that is not the booked leaf stays 503 and stores no hint', async () => {
  const ctx = await openParkedPaidChat({ authNonce: '3e'.repeat(32), txHex: '9d'.repeat(32) });
  const unswap = swapNextBookedPendingId('cdcd');
  try {
    ctx.armReceipt();
    const warm = await ctx.replay();
    const warmText = await warm.text();
    let body = {};
    try { body = JSON.parse(warmText); } catch { body = { raw: warmText }; }
    assert.notEqual(warm.status, 202);
    assert.equal(warm.status, 503, warmText);
    assert.equal(body.code, 'intake_not_booked');
    assert.equal(body.retryable, true);
    assert.equal(ctx.settles(), 1);
    const leaves = readIntakeLeaves(ctx.box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].state, 'pending_anchor');
    assert.equal(leaves[0].pendingId, 'cdcd');
    assert.equal(leaves[0].line == null, false);
    assert.equal(ctx.task.meta.pendingId, undefined);
    assert.equal(ctx.task.meta.v13VerifyUrl, undefined);
    const orphan = await fetch(ctx.taskUrl, { redirect: 'manual' });
    assert.equal(orphan.status, 409);
    assert.equal(orphan.headers.get('location'), null);
  } finally {
    unswap();
    await ctx.close();
  }
});

test('D2-9 a newer legacy task with the same payment ref does not take the v13 hint', async () => {
  const ctx = await openParkedPaidChat({ authNonce: 'c8'.repeat(32), txHex: '1f'.repeat(32) });
  try {
    const paymentRef = ctx.task.intent && ctx.task.intent.paymentRef;
    assert.equal(typeof paymentRef, 'string');
    assert.equal(ctx.task.meta.receiptTrack, 'v13');
    const legacy = {
      taskId: 'legacy-d2-9',
      meta: { receiptTrack: 'legacy' },
      intent: { paymentRef },
    };
    ctx.httpd.listener.activeTasks.set(legacy.taskId, legacy);
    const order = [...ctx.httpd.listener.activeTasks.keys()];
    assert.equal(order.indexOf(legacy.taskId) > order.indexOf(ctx.task.taskId), true);
    ctx.armReceipt();
    const warm = await ctx.replay();
    const warmText = await warm.text();
    assert.equal(warm.status, 202, warmText);
    assert.equal(ctx.settles(), 1);
    const leaves = readIntakeLeaves(ctx.box.dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].state, 'pending_anchor');
    assert.notEqual(leaves[0].state, 'refund_owed');
    assert.match(leaves[0].pendingId, /^[0-9a-f]{32}$/);
    const leafId = leaves[0].pendingId;
    assert.equal(ctx.task.meta.pendingId, leafId);
    assert.equal(ctx.task.meta.v13VerifyUrl, `${ctx.httpd.base}/receipt/${leafId}`);
    assert.equal(legacy.meta.pendingId, undefined);
    assert.equal(legacy.meta.v13VerifyUrl, undefined);
    const hops = await hopsOf(ctx.taskUrl);
    assert.equal(hops.length, 2, JSON.stringify(hops.map((hop) => ({ status: hop.status, location: hop.location }))));
    assert.equal(hops[0].status, 302);
    assert.equal(hops[0].location, `${ctx.httpd.base}/receipt/${leafId}`);
    assert.match(hops[0].location, /\/receipt\/[0-9a-f]{32}$/);
    assert.equal(hops[1].status, 202);
  } finally {
    await ctx.close();
  }
});

function plantSpent(store, id, authNonce) {
  store.put(id, { state: 'claimed', expiresAt: Date.now() + 60_000 });
  store.markSpent(id, {
    txRef: `0x${'ab'.repeat(32)}`,
    amount: '2000',
    payer: PAYER,
    payTo: `0x${'22'.repeat(20)}`,
    chainId: 8453,
    authNonce,
    token: TOKEN.toLowerCase(),
    authorizer: '11'.repeat(20),
    paymentHash: 'cd'.repeat(32),
    observation: {
      blockNumber: 40,
      finalizedNumber: 40,
      blockHash: 'ab'.repeat(32),
      blockTime: 1700000000,
      txIndex: 1,
      localLogIndex: 0,
      txHash: 'cd'.repeat(32),
      hourStart: 1699999200,
    },
  });
}

function blockReadyPayment() {
  return housePayment({
    method: 1,
    saltP: '55'.repeat(32),
    observation: {
      blockNumber: 40,
      finalizedNumber: 40,
      blockHash: 'ab'.repeat(32),
      blockTime: 1700000000,
      txIndex: 1,
      localLogIndex: 0,
      txHash: 'cd'.repeat(32),
      hourStart: 1699999200,
    },
  });
}

function plantAwaiting(box, paymentRef) {
  const row = {
    paymentRef,
    pendingId: 'ab'.repeat(16),
    bookId: box.book.id,
    tokenHash: tokenHashHex(box.book.token),
    line: null,
    hourStart: null,
    state: 'awaiting_block',
    finality: 'pending',
    receiptId: null,
    epoch: null,
  };
  writeFileSync(join(box.dir, 'pending-intake.json'), `${JSON.stringify({ v: 1, leaves: [row] })}\n`, { mode: 0o600 });
  return row;
}

function failingPromoteIo() {
  let failed = false;
  return {
    io: {
      ...fs,
      openSync(p, flags, mode) {
        if (!failed && String(p).endsWith('pending-intake.json.tmp')) {
          failed = true;
          const err = new Error('intake held');
          err.code = 'intake_not_booked';
          throw err;
        }
        return fs.openSync(p, flags, mode);
      },
    },
    failed: () => failed,
  };
}

test('C1 a failed bookLeaf write leaves the awaiting row byte-equal', () => {
  const box = world([PAYER]);
  try {
    const paymentRef = 'aa'.repeat(80);
    plantAwaiting(box, paymentRef);
    const failing = {
      ...fs,
      openSync(p, flags, mode) {
        if (String(p).endsWith('pending-intake.json.tmp')) {
          const err = new Error('intake held');
          err.code = 'intake_not_booked';
          throw err;
        }
        return fs.openSync(p, flags, mode);
      },
    };
    const intake = openIntake(box.dir, { io: failing });
    const row = intake.leaves[0];
    const before = Buffer.from(JSON.stringify(row));
    let thrown = null;
    try {
      bookLeaf(intake, {
        paymentRef,
        line: 'ab'.repeat(1024),
        caller: { bookId: box.book.id, token: box.book.token },
        hourStart: 10,
        txHash: 'cd'.repeat(32),
        paymentHash: 'ef'.repeat(32),
      });
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown && thrown.code, 'intake_not_booked');
    const now = Buffer.from(JSON.stringify(intake.leaves[0]));
    const same = Buffer.from(JSON.stringify(row));
    assert.equal(before.equals(now), true);
    assert.equal(before.equals(same), true);
    assert.equal(intake.leaves[0], row);
    assert.equal(row.state, 'awaiting_block');
    assert.equal(row.line, null);
    const disk = JSON.parse(readFileSync(join(box.dir, 'pending-intake.json'), 'utf8'));
    assert.equal(disk.leaves[0].state, 'awaiting_block');
    assert.equal(disk.leaves[0].line, null);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('C1b a failed promote retried on the paid path never answers 202 with disk still awaiting_block', async () => {
  const box = world([PAYER]);
  const issue = paidIssue(box, '81'.repeat(32), true);
  const key = houseAuthorizationKey(issue.payment);
  assert.equal(key.ok, true);
  plantAwaiting(box, key.hex);
  const failing = failingPromoteIo();
  issue.intakeIo = failing.io;
  try {
    const issued = await issueHouseReceipt(issue);
    const disk = readIntakeLeaves(box.dir).leaves[0];
    assert.equal(failing.failed(), true);
    assert.equal(issued.status === 202 && disk.state === 'awaiting_block', false);
    if (issued.status === 202) {
      assert.equal(disk.state, 'pending_anchor');
      assert.equal(typeof disk.line, 'string');
      assert.equal(disk.line.length, 2048);
    } else {
      assert.equal(issued.status, 503);
      assert.equal(disk.state, 'awaiting_block');
      assert.equal(disk.line, null);
    }
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('C2 a failed booking leaves the task URL at track_orphan and a replay stores one real redirect', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  const snap = mkdtempSync(join(tmpdir(), 'post-anchor-c2-'));
  chmodSync(snap, 0o700);
  const hold = holdIntake(box.dir);
  try {
    const root = httpd.base;
    const payment = blockReadyPayment();
    const key = settledKey(payment);
    assert.equal(key.ok, true);
    const task = await markedTask(box, 'task-c2');
    httpd.listener.activeTasks.set(task.taskId, task);
    const tasks = new PersistentTaskStore({ dir: snap, autoFlushMs: 0 });
    tasks.set(task.taskId, task);
    const taskFile = join(snap, `${task.taskId}.json`);
    const before = readFileSync(taskFile);
    assert.equal(before.includes(Buffer.from('v13VerifyUrl')), false);
    await hold.ready;
    let thrown = null;
    try {
      await buildReceipt({
        task,
        taskId: task.taskId,
        provider: 'mock',
        mock: true,
        proverConfigured: false,
        baseUrl: root,
        payment,
      });
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown && thrown.code, 'intake_not_booked');
    assert.equal(task.meta.v13VerifyUrl, undefined);
    assert.equal(task.meta.pendingId, undefined);
    assert.equal(readFileSync(taskFile).equals(before), true);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    const missed = await fetch(`${root}/receipt/${task.taskId}?format=json`, { redirect: 'manual' });
    assert.equal(missed.status, 409);
    assert.equal(missed.headers.get('location'), null);
    assert.equal(await missed.text(), '{"code":"track_orphan","state":"track_orphan"}');
    hold.release();
    let replayed = null;
    try {
      await buildReceipt({
        task,
        taskId: task.taskId,
        provider: 'mock',
        mock: true,
        proverConfigured: false,
        baseUrl: root,
        payment,
      });
    } catch (err) {
      replayed = err;
    }
    assert.ok(replayed);
    const leaf = readIntakeLeaves(box.dir).leaves[0];
    assert.equal(leaf.state, 'pending_anchor');
    assert.match(leaf.pendingId, /^[0-9a-f]{32}$/);
    assert.notEqual(leaf.pendingId, pendingIdFor(key.hex));
    assert.equal(task.meta.pendingId, leaf.pendingId);
    assert.equal(task.meta.v13VerifyUrl, `${root}/receipt/${leaf.pendingId}`);
    const saved = JSON.parse(readFileSync(taskFile, 'utf8'));
    assert.equal(saved.meta.pendingId, leaf.pendingId);
    assert.equal(saved.meta.v13VerifyUrl, `${root}/receipt/${leaf.pendingId}`);
    const hops = await hopsOf(`${root}/receipt/${task.taskId}?format=json`);
    assert.equal(hops.length, 2);
    assert.equal(hops[0].status, 302);
    assert.equal(hops[0].location, `${root}/receipt/${leaf.pendingId}`);
    assert.equal(hops[1].status === 200 || hops[1].status === 202, true);
    assert.equal(hops[1].location, null);
  } finally {
    hold.restore();
    await httpd.close();
    rmSync(box.root, { recursive: true, force: true });
    rmSync(snap, { recursive: true, force: true });
  }
});

test('SHOULD-2 a malformed or uppercase pending_id stores no hint', () => {
  const root = 'http://127.0.0.1:9';
  const payment = blockReadyPayment();
  const hintOf = (pendingId) => {
    let writes = 0;
    const task = {
      meta: {},
      persistSignatureSnapshot() { writes += 1; },
    };
    rememberV13Target(task, payment, root, { status: 202, body: { pending_id: pendingId } });
    return { task, writes };
  };
  const good = 'ab'.repeat(16);
  const kept = hintOf(good);
  assert.equal(kept.writes, 1);
  assert.equal(kept.task.meta.pendingId, good);
  assert.equal(kept.task.meta.v13VerifyUrl, `${root}/receipt/${good}`);
  for (const pendingId of [
    'a'.repeat(31),
    'a'.repeat(33),
    'g'.repeat(32),
    'A'.repeat(32),
    `${'a'.repeat(31)}B`,
    `0x${'ab'.repeat(16)}`,
  ]) {
    const missed = hintOf(pendingId);
    assert.equal(missed.writes, 0, pendingId);
    assert.equal(missed.task.meta.pendingId, undefined, pendingId);
    assert.equal(missed.task.meta.v13VerifyUrl, undefined, pendingId);
  }
});

test('D3-7 an unreadable intake on the paid path is intake_unavailable', async () => {
  flagsOn();
  const box = world([PAYER]);
  try {
    writeFileSync(join(box.dir, 'pending-intake.json'), '{', { mode: 0o600 });
    const ready = await issueHouseReceipt(paidIssue(box, '97'.repeat(32), true));
    assert.equal(ready.status, 503);
    assert.equal(ready.body.code, 'intake_unavailable');
    assert.equal(ready.body.paid, true);
    assert.equal(ready.body.retryable, false);
    assert.equal(ready.retryAfter, null);
    assert.notEqual(ready.body.code, 'refund_owed');
    const parked = await issueHouseReceipt(paidIssue(box, '98'.repeat(32), false));
    assert.equal(parked.status, 503);
    assert.equal(parked.body.code, 'intake_unavailable');
    assert.equal(parked.body.retryable, false);
    assert.equal(parked.body.paid, true);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});
