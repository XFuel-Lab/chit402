/**
 * Retire intake rows that already have a legacy receipt. Offline.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openIntake, readIntakeLeaves, bookLeaf } from '../../chit-store/intake.js';
import { openStore } from '../../chit-store/store.js';
import { byTxLocation, setLegacyLookup } from '../src/legacy-for-payment.js';
import { withLock } from '../src/v13-issue.js';
import { retireLegacyRows } from '../src/v13-retire.js';
import { publicHealthBody } from '../src/public-metrics.js';
import { serveHousePending, setV13Runtime } from '../src/v13-issue.js';
import { setHouseIntakeDir } from '../../chit-store/intake.js';
import { deriveKeyPair } from '../../../packages/cs2-core/seal/hpke.js';

// This file's failures are quiet. The mutant runner reads a pipe, and a
// block-buffered assertion can miss the 180 s cap. The scheduler file turns
// this back off so the rest of the suite keeps its pace.
for (const stream of [process.stdout, process.stderr]) {
  if (stream.isTTY !== true && stream._handle && typeof stream._handle.setBlocking === 'function') {
    stream._handle.setBlocking(true);
  }
}

function dir() {
  const root = mkdtempSync(join(tmpdir(), 'retire-'));
  const storeDir = join(root, 'store');
  mkdirSync(storeDir, { mode: 0o700 });
  chmodSync(storeDir, 0o700);
  return { root, storeDir };
}

function plant(storeDir, row) {
  const intake = openIntake(storeDir);
  intake.leaves.push(row);
  intake.io.writeFileSync(join(storeDir, 'pending-intake.json'), `${JSON.stringify({ v: 1, leaves: intake.leaves })}\n`);
  return row;
}

function baseRow(over) {
  return {
    paymentRef: 'aa'.repeat(80),
    pendingId: 'bb'.repeat(16),
    bookId: 'cc'.repeat(32),
    tokenHash: 'dd'.repeat(32),
    line: null,
    hourStart: 0,
    state: 'pending_anchor',
    finality: 'pending',
    receiptId: null,
    epoch: null,
    txHash: 'ee'.repeat(32),
    ...over,
  };
}

function sha(storeDir) {
  const file = join(storeDir, 'pending-intake.json');
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

test('R-1 open row with a legacy JWS retires and keeps legacy', async () => {
  const box = dir();
  const row = plant(box.storeDir, baseRow({ line: 'cd'.repeat(32) }));
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: LEGACY_TASK, ledgerRow: null }),
  });
  assert.equal(pass.retired, 1);
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(saved.state, 'retired');
  assert.equal(saved.retiredReason, 'legacy_receipt_exists');
  assert.equal(saved.line, row.line);
  assert.equal(saved.receiptId, null);
  rmSync(box.root, { recursive: true, force: true });
});

test('R-2 sealed row with a legacy JWS is not retired and is recorded as doubled', async () => {
  const box = dir();
  const row = plant(box.storeDir, sealedRow());
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: LEGACY_TASK, ledgerRow: null }),
  });
  assert.equal(pass.doubled, 1);
  assert.equal(pass.retired, 0);
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(saved.state, row.state);
  assert.equal(saved.receiptId, row.receiptId);
  assert.equal(saved.epoch, row.epoch);
  assert.equal(saved.line, row.line);
  assert.equal(saved.paymentRef, row.paymentRef);
  assert.equal(saved.doubled, 'legacy_receipt_exists');
  rmSync(box.root, { recursive: true, force: true });
});

test('R-3 sealed row without a legacy receipt is untouched', async () => {
  const box = dir();
  plant(box.storeDir, sealedRow());
  const before = sha(box.storeDir);
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: { taskId: 'v13', meta: { receiptTrack: 'v13' } }, ledgerRow: null }),
  });
  assert.equal(pass.doubled, 0);
  assert.equal(pass.retired, 0);
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(Object.hasOwn(saved, 'doubled'), false);
  assert.equal(sha(box.storeDir), before);
  rmSync(box.root, { recursive: true, force: true });
});

test('R-4 doubled recording is idempotent across passes and a restart', async () => {
  const box = dir();
  plant(box.storeDir, sealedRow());
  const lookup = async () => ({ task: LEGACY_TASK, ledgerRow: null });
  const first = await retireLegacyRows({ dir: box.storeDir, lookup });
  assert.equal(first.doubled, 1);
  const file = sha(box.storeDir);
  const second = await retireLegacyRows({ dir: box.storeDir, lookup });
  assert.equal(second.doubled, 0);
  assert.equal(sha(box.storeDir), file);
  const reopened = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(reopened.doubled, 'legacy_receipt_exists');
  assert.equal(reopened.state, 'pending_anchor');
  rmSync(box.root, { recursive: true, force: true });
});

test('R-5 sealed row with an unresolved lookup does not count as unresolved', async () => {
  const box = dir();
  plant(box.storeDir, sealedRow());
  const healthBefore = publicHealthBody({ anchorStall: null });
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => { throw new Error('lookup down'); },
  });
  assert.equal(pass.unresolved, 0);
  assert.equal(pass.doubled, 0);
  assert.equal(pass.retired, 0);
  assert.deepEqual(publicHealthBody({ anchorStall: null }), healthBefore);
  assert.equal(Object.hasOwn(healthBefore, 'anchor_stall'), false);
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'pending_anchor');
  rmSync(box.root, { recursive: true, force: true });
});

test('R-6 sealed rows are never retired even when the lookup says legacy_track', async () => {
  const box = dir();
  const row = plant(box.storeDir, sealedRow());
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: null, ledgerRow: { task_id: 'leg-track' } }),
  });
  assert.equal(pass.retired, 0);
  assert.equal(pass.doubled, 0);
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(saved.state, row.state);
  assert.equal(saved.receiptId, row.receiptId);
  assert.equal(Object.hasOwn(saved, 'doubled'), false);
  rmSync(box.root, { recursive: true, force: true });
});

test('R-7 retire pass log carries bounded integers only', async () => {
  const box = dir();
  const wallet = `0x${'11'.repeat(20)}`;
  const tx = 'ee'.repeat(32);
  plant(box.storeDir, sealedRow({ txHash: tx }));
  const logs = [];
  await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({
      task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' }, meta: { payer: wallet } },
      ledgerRow: null,
    }),
    log: (fields, msg) => logs.push({ fields, msg }),
  });
  const text = JSON.stringify(logs);
  assert.equal(logs[0].msg, 'v13 retire pass');
  assert.equal(typeof logs[0].fields.retired, 'number');
  assert.equal(typeof logs[0].fields.unresolved, 'number');
  assert.equal(typeof logs[0].fields.doubled, 'number');
  assert.deepEqual(Object.keys(logs[0].fields).sort(), ['doubled', 'retired', 'unresolved']);
  assert.equal(text.includes(wallet), false);
  assert.equal(text.includes(tx), false);
  assert.equal(text.includes('aa'.repeat(40)), false);
  rmSync(box.root, { recursive: true, force: true });
});

test('R-8 R-RB paper test', async () => {
  const box = dir();
  plant(box.storeDir, sealedRow());
  const lookup = async () => ({ task: LEGACY_TASK, ledgerRow: null });
  const first = await retireLegacyRows({ dir: box.storeDir, lookup });
  assert.equal(first.doubled, 1);
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(saved.doubled, 'legacy_receipt_exists');
  const file = sha(box.storeDir);
  const boot = await retireLegacyRows({ dir: box.storeDir, lookup });
  assert.equal(boot.doubled, 0);
  assert.equal(boot.retired, 0);
  assert.equal(sha(box.storeDir), file);
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'pending_anchor');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-1 a pending row with a legacy JWS is retired in place', async () => {
  const box = dir();
  const row = plant(box.storeDir, baseRow({ line: 'ab'.repeat(1024) }));
  const before = { ...row };
  const logs = [];
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' }, meta: {} }, ledgerRow: null }),
    log: (fields, msg) => logs.push({ fields, msg }),
  });
  assert.equal(pass.retired, 1);
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(saved.state, 'retired');
  assert.equal(saved.retiredReason, 'legacy_receipt_exists');
  assert.equal(saved.retiredFrom, 'pending_anchor');
  assert.equal(saved.line, before.line);
  assert.equal(saved.pendingId, before.pendingId);
  assert.equal(saved.paymentRef, before.paymentRef);
  assert.equal(saved.receiptId, null);
  assert.equal(logs[0].msg, 'v13 retire pass');
  assert.equal(JSON.stringify(logs).includes(row.txHash), false);
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-2 a ledger row without a v13 marker is retired as legacy_track', async () => {
  const box = dir();
  plant(box.storeDir, baseRow());
  await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: null, ledgerRow: { task_id: 'leg-2' } }),
  });
  const saved = readIntakeLeaves(box.storeDir).leaves[0];
  assert.equal(saved.state, 'retired');
  assert.equal(saved.retiredReason, 'legacy_track');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-3 a v13-marked task is not retired', async () => {
  const box = dir();
  plant(box.storeDir, baseRow());
  await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({
      task: { taskId: 'v13', meta: { receiptTrack: 'v13' } },
      ledgerRow: { task_id: 'v13', receipt_track: 'v13' },
    }),
  });
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'pending_anchor');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-4 an awaiting_block row with a legacy track is retired', async () => {
  const box = dir();
  plant(box.storeDir, baseRow({ state: 'awaiting_block', line: null }));
  await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null }),
  });
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'retired');
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].retiredFrom, 'awaiting_block');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-5 a second pass changes nothing', async () => {
  const box = dir();
  plant(box.storeDir, baseRow());
  const lookup = async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null });
  await retireLegacyRows({ dir: box.storeDir, lookup });
  const file = join(box.storeDir, 'pending-intake.json');
  const beforeSha = sha(box.storeDir);
  const beforeTime = statSync(file).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const again = await retireLegacyRows({ dir: box.storeDir, lookup });
  assert.equal(again.retired, 0);
  assert.equal(sha(box.storeDir), beforeSha);
  assert.equal(statSync(file).mtimeMs, beforeTime);
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-7 retire does not delete the row', async () => {
  const box = dir();
  plant(box.storeDir, baseRow());
  plant(box.storeDir, baseRow({ paymentRef: 'ff'.repeat(32), pendingId: 'ab'.repeat(16), txHash: '11'.repeat(32), state: 'reorged' }));
  const before = readIntakeLeaves(box.storeDir).leaves.length;
  await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: { taskId: 'leg', meta: {} }, ledgerRow: null }),
  });
  assert.equal(readIntakeLeaves(box.storeDir).leaves.length, before);
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-11 a replay of a retired row does not revive it', () => {
  const box = dir();
  const row = plant(box.storeDir, baseRow({ state: 'retired', retiredReason: 'legacy_track', retiredFrom: 'pending_anchor', line: 'ab'.repeat(1024) }));
  const replay = bookLeaf(openIntake(box.storeDir), {
    paymentRef: row.paymentRef,
    line: 'ab'.repeat(1024),
    caller: { bookId: row.bookId, token: 'book-token' },
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.row.state, 'retired');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-12 serveHousePending returns 410 retired', () => {
  const box = dir();
  const derived = deriveKeyPair(Uint8Array.of(3, 3, 3, 3));
  derived.sk.fill(0);
  const store = openStore(box.storeDir, { books: [{ id: 'aa'.repeat(32), token: 't', bookPk: derived.pk, wallets: [] }] });
  setV13Runtime({ store, dir: box.dir, caller: { bookId: 'aa'.repeat(32), token: 't' } });
  setHouseIntakeDir(box.storeDir);
  setLegacyLookup(() => ({ task: { taskId: 'leg-row' }, ledgerRow: null }));
  plant(box.storeDir, baseRow({ state: 'retired', retiredReason: 'legacy_receipt_exists', retiredFrom: 'pending_anchor' }));
  const page = serveHousePending({ receiptId: 'bb'.repeat(16) });
  assert.equal(page.status, 410);
  assert.equal(page.body.state, 'retired');
  assert.equal(page.body.code, 'retired');
  assert.equal(page.body.receipt_url, '/receipt/leg-row');
  assert.notEqual(page.status, 202);
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-14 a row with no tx hash is unresolved and not retired', async () => {
  const box = dir();
  plant(box.storeDir, baseRow({ txHash: null }));
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => { throw new Error('down'); },
  });
  assert.equal(pass.unresolved, 1);
  assert.equal(pass.retired, 0);
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'pending_anchor');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-6 a retired row stays retired when the file is reopened', async () => {
  const box = dir();
  plant(box.storeDir, baseRow());
  const lookup = async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null });
  await retireLegacyRows({ dir: box.storeDir, lookup });
  const first = sha(box.storeDir);
  const again = await retireLegacyRows({ dir: box.storeDir, lookup });
  assert.equal(again.retired, 0);
  assert.equal(sha(box.storeDir), first);
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'retired');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-13 by-tx for a retired payment stays on the legacy receipt', () => {
  const task = {
    taskId: 'legacy-task',
    issuerSignature: { jws: 'eyJ' },
    meta: { pendingId: 'ab'.repeat(16) },
  };
  const location = byTxLocation(task, null, 'https://example.test', '');
  assert.equal(location, 'https://example.test/receipt/legacy-task');
  assert.equal(location.includes(task.meta.pendingId), false);
});

test('RT-16 the retire pass waits for the payment lock', async () => {
  const box = dir();
  const row = plant(box.storeDir, baseRow());
  const file = join(box.storeDir, 'pending-intake.json');
  const stale = readFileSync(file);
  let release;
  const holder = withLock(row.paymentRef, () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  const pass = retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  writeFileSync(file, stale);
  release();
  await holder;
  await pass;
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'retired');
  rmSync(box.root, { recursive: true, force: true });
});

test('RT-17 the retire log has no 40-hex or 64-hex value', async () => {
  const box = dir();
  const row = plant(box.storeDir, baseRow());
  const logs = [];
  await retireLegacyRows({
    dir: box.storeDir,
    lookup: async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null }),
    log: (fields, msg) => logs.push({ fields, msg }),
  });
  const text = JSON.stringify(logs);
  assert.equal(/[0-9a-f]{40}/i.test(text), false);
  assert.equal(/[0-9a-f]{64}/i.test(text), false);
  assert.equal(text.includes(row.txHash), false);
  assert.equal(text.includes(row.paymentRef), false);
  assert.equal(text.includes(row.pendingId), false);
  rmSync(box.root, { recursive: true, force: true });
});

function sealedRow(over) {
  return baseRow({
    receiptId: 'rcpt-sealed',
    epoch: 7,
    line: 'ab'.repeat(32),
    state: 'pending_anchor',
    ...over,
  });
}

const LEGACY_TASK = { taskId: 'leg', issuerSignature: { jws: 'eyJ' }, meta: {} };

function countIntakeRenames(storeDir) {
  let writes = 0;
  const file = join(storeDir, 'pending-intake.json');
  const io = {
    ...fs,
    renameSync(from, to) {
      if (String(to) === file) writes += 1;
      return fs.renameSync(from, to);
    },
  };
  return {
    io,
    writes: () => writes,
    file,
  };
}

test('RC-1 a sealed legacy_track pass does not write', async () => {
  const box = dir();
  plant(box.storeDir, sealedRow());
  const spy = countIntakeRenames(box.storeDir);
  const past = new Date(Date.now() - 60_000);
  utimesSync(spy.file, past, past);
  const before = statSync(spy.file);
  const beforeSha = sha(box.storeDir);
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    io: spy.io,
    lookup: async () => ({ task: null, ledgerRow: { task_id: 'leg-track' } }),
  });
  const after = statSync(spy.file);
  assert.equal(pass.retired, 0);
  assert.equal(pass.doubled, 0);
  assert.equal(spy.writes(), 0);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ino, before.ino);
  assert.equal(sha(box.storeDir), beforeSha);
  assert.equal(Object.hasOwn(readIntakeLeaves(box.storeDir).leaves[0], 'doubled'), false);
  rmSync(box.root, { recursive: true, force: true });
});

test('RC-2 a pass that retires a row still writes', async () => {
  const box = dir();
  plant(box.storeDir, baseRow());
  const spy = countIntakeRenames(box.storeDir);
  const past = new Date(Date.now() - 60_000);
  utimesSync(spy.file, past, past);
  const before = statSync(spy.file);
  const pass = await retireLegacyRows({
    dir: box.storeDir,
    io: spy.io,
    lookup: async () => ({ task: LEGACY_TASK, ledgerRow: null }),
  });
  const after = statSync(spy.file);
  assert.equal(pass.retired, 1);
  assert.equal(spy.writes(), 1);
  assert.ok(after.mtimeMs > before.mtimeMs);
  assert.equal(readIntakeLeaves(box.storeDir).leaves[0].state, 'retired');
  rmSync(box.root, { recursive: true, force: true });
});

test('RC-3 a leaf booked after the retire read survives a sealed legacy_track no-op', async () => {
  const box = dir();
  plant(box.storeDir, sealedRow());
  const file = join(box.storeDir, 'pending-intake.json');
  const planted = [];
  let armed = true;
  let writes = 0;
  const io = {
    ...fs,
    readFileSync(target, encoding) {
      const text = fs.readFileSync(target, encoding);
      if (!armed || typeof target !== 'number') return text;
      let parsed;
      try { parsed = JSON.parse(text); } catch { return text; }
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.leaves)) return text;
      const n = planted.length;
      const leaf = {
        paymentRef: (n === 0 ? 'c3' : 'd4').repeat(80),
        pendingId: (n === 0 ? 'a1' : 'b2').repeat(16),
        bookId: 'cc'.repeat(32),
        tokenHash: 'dd'.repeat(32),
        line: null,
        hourStart: 0,
        state: 'pending_anchor',
        finality: 'pending',
        receiptId: null,
        epoch: null,
        txHash: (n === 0 ? '11' : '22').repeat(32),
      };
      planted.push(leaf.pendingId);
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      disk.leaves.push(leaf);
      fs.writeFileSync(file, JSON.stringify(disk));
      return text;
    },
    renameSync(from, to) {
      if (String(to) === file) writes += 1;
      return fs.renameSync(from, to);
    },
  };
  try {
    const pass = await retireLegacyRows({
      dir: box.storeDir,
      io,
      lookup: async () => ({ task: null, ledgerRow: { task_id: 'leg-track' } }),
    });
    armed = false;
    assert.equal(pass.retired, 0);
    assert.equal(pass.doubled, 0);
    assert.ok(planted.length >= 1);
    const saved = readIntakeLeaves(box.storeDir).leaves;
    for (let i = 0; i < planted.length; i += 1) {
      assert.equal(saved.some((row) => row.pendingId === planted[i]), true, planted[i]);
    }
    assert.equal(writes, 0);
    assert.equal(saved[0].receiptId, 'rcpt-sealed');
    assert.equal(Object.hasOwn(saved[0], 'doubled'), false);
  } finally {
    armed = false;
    rmSync(box.root, { recursive: true, force: true });
  }
});

