/**
 * Post-anchor cleanup. Offline. Loopback and local files only. Dummy keys.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';import test from 'node:test';
import { MAINNET_CHECKPOINT, MAINNET_USDC } from '../../chit-sealer/mainnet-pin.js';
import { bookLeaf, openIntake, pendingIdFor, readIntakeLeaves, setHouseIntakeDir, tokenHashHex, updateLeaf, sealIntakeLines } from '../../chit-store/intake.js';
import { openStore } from '../../chit-store/store.js';
import { deriveKeyPair } from '../../../packages/cs2-core/seal/hpke.js';
import {
  buildReceipt,
  openPaidHouseTask,
  registerOpenAIRoutes,
  rememberV13Target,
  setChatInferenceForTests,
  v13PaidHookFailure,
} from '../src/openai-gateway.js';
import { PersistentTaskStore } from '../src/task-store.js';
import { handleHouse, healUnbookedSettlements, houseAuthorizationKey, issueHouseReceipt, resetHouseState, serveHousePending, setV13Runtime } from '../src/v13-issue.js';
import { bindLegacyFinders, legacyForPayment, lookupLegacyPayment, receiptGetAction, setLegacyLookup, txLookupKey } from '../src/legacy-for-payment.js';import { renderHoldPage } from '../src/receipt-shell.js';
import { ChallengeStore } from '../src/x402-adapter.js';
import { setActiveChallengeStore } from '../src/x402-durable-store.js';
import { retireLegacyRows } from '../src/v13-retire.js';
import { UsageSettledLedger } from '../src/usage-settled.js';
import { ANCHOR_TICK_MS, runAnchorTick, startV13AnchorScheduler, stopV13AnchorScheduler } from '../src/v13-anchor-scheduler.js';
process.env.NODE_ENV = 'test';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.HUB_CATALOG_OFFLINE = 'true';
setChatInferenceForTests(() => ({
  content: 'ok',
  provider: 'theta-edgecloud',
  mock: false,
  raw: {},
}));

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

test('L-5 a stale lock from a dead pid is recovered; a lock held by a live process is not stolen', async () => {
  const staleDir = raceDir();
  try {
    writeFileSync(join(staleDir, 'pending-intake.json.lock'), '99999', { mode: 0o600 });
    const booked = bookLeaf(openIntake(staleDir), {
      paymentRef: raceRef('e', 3),
      line: RACE_LINE,
      caller: RACE_CALLER,
      hourStart: 0,
    });
    assert.equal(booked.ok, true);
    assert.equal(existsSync(join(staleDir, 'pending-intake.json.lock')), false);
    assert.equal(readIntakeLeaves(staleDir).leaves.length, 1);
  } finally {
    rmSync(staleDir, { recursive: true, force: true });
  }

  const liveDir = raceDir();
  const barrier = join(liveDir, 'barrier');
  const child = spawn(process.execPath, [RACE_CHILD, 'hold', liveDir, 'h', barrier, '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    waitForFile(`${barrier}.held`);
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(liveDir), {
        paymentRef: raceRef('e', 4),
        line: RACE_LINE,
        caller: RACE_CALLER,
        hourStart: 0,
      }),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 5000);
    const held = readFileSync(join(liveDir, 'pending-intake.json.lock'), 'utf8').trim();
    assert.equal(held, String(child.pid));
    assert.equal(existsSync(join(liveDir, 'pending-intake.json')), false);
    writeFileSync(join(liveDir, 'release-hold'), '1');
    const closed = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(closed, 0);
  } finally {
    try { child.kill(); } catch { /* already exited */ }
    rmSync(liveDir, { recursive: true, force: true });
  }
});

function procStart(pid) {
  const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const end = text.lastIndexOf(')');
  const start = text.slice(end + 1).trim().split(/\s+/)[19];
  if (!/^[0-9]+$/.test(start || '')) throw new Error('no start time');
  return start;
}

function bookInput(prefix, n) {
  return {
    paymentRef: raceRef(prefix, n),
    line: RACE_LINE,
    caller: RACE_CALLER,
    hourStart: 0,
  };
}

test('L-9 a pid-1 restart leftover is recovered and a live pid-only lock is not stolen', () => {
  const real = procStart(1);
  const wrong = real === '1' ? '2' : '1';
  const token = 'ab'.repeat(8);
  const freshMismatch = raceDir();
  try {
    writeFileSync(join(freshMismatch, 'pending-intake.json.lock'), `1:${wrong}:${token}`, { mode: 0o600 });
    let thrown = null;
    let booked = null;
    try {
      booked = bookLeaf(openIntake(freshMismatch), bookInput('a', 1));
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown, null);
    assert.equal(booked && booked.ok, true);
    assert.equal(existsSync(join(freshMismatch, 'pending-intake.json.lock')), false);
    assert.equal(readIntakeLeaves(freshMismatch).leaves.length, 1);
  } finally {
    rmSync(freshMismatch, { recursive: true, force: true });
  }

  const live = raceDir();
  try {
    const body = `1:${real}:${token}`;
    writeFileSync(join(live, 'pending-intake.json.lock'), body, { mode: 0o600 });
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(live), bookInput('a', 2)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(readFileSync(join(live, 'pending-intake.json.lock'), 'utf8'), body);
    assert.equal(existsSync(join(live, 'pending-intake.json')), false);
  } finally {
    rmSync(live, { recursive: true, force: true });
  }

  const oldBare = raceDir();
  try {
    const lockFile = join(oldBare, 'pending-intake.json.lock');
    const livePid = String(process.pid);
    writeFileSync(lockFile, livePid, { mode: 0o600 });
    const old = new Date(Date.now() - 60000);
    utimesSync(lockFile, old, old);
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(oldBare), bookInput('a', 3)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(readFileSync(lockFile, 'utf8'), livePid);
    assert.equal(readIntakeLeaves(oldBare).leaves.length, 0);
  } finally {
    rmSync(oldBare, { recursive: true, force: true });
  }
});

test('L-10 an empty lock is recovered only after the grace period', () => {
  const fresh = raceDir();
  try {
    const lockFile = join(fresh, 'pending-intake.json.lock');
    writeFileSync(lockFile, '', { mode: 0o600 });
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(fresh), bookInput('b', 1)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(readFileSync(lockFile, 'utf8'), '');
    assert.equal(existsSync(join(fresh, 'pending-intake.json')), false);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }

  const aged = raceDir();
  try {
    const lockFile = join(aged, 'pending-intake.json.lock');
    writeFileSync(lockFile, '', { mode: 0o600 });
    const old = new Date(Date.now() - 60000);
    utimesSync(lockFile, old, old);
    const booked = bookLeaf(openIntake(aged), bookInput('b', 2));
    assert.equal(booked.ok, true);
    assert.equal(readIntakeLeaves(aged).leaves.length, 1);
    assert.equal(existsSync(lockFile), false);
  } finally {
    rmSync(aged, { recursive: true, force: true });
  }
});

test('L-11 leftover temp names from a same-pid crash do not block the next write', () => {
  const dir = raceDir();
  try {
    const file = join(dir, 'pending-intake.json');
    const leftovers = [];
    for (let i = 1; i <= 8; i += 1) {
      const name = `${file}.${process.pid}.${i.toString(16).padStart(16, '0')}.tmp`;
      writeFileSync(name, 'partial', { mode: 0o600 });
      leftovers.push(name);
    }
    const booked = bookLeaf(openIntake(dir), bookInput('c', 1));
    assert.equal(booked.ok, true);
    for (const name of leftovers) assert.equal(readFileSync(name, 'utf8'), 'partial');
    assert.equal(readIntakeLeaves(dir).leaves.length, 1);
    assert.equal(existsSync(join(dir, 'pending-intake.json.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-12 stale recovery restores a live holder that replaced the stale lock', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const live = `${process.pid}:${procStart(process.pid)}:${'cd'.repeat(8)}`;
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    const io = {
      ...fs,
      readFileSync(file, enc) {
        if (String(file) === lockFile) return '99999';
        return fs.readFileSync(file, enc);
      },
      renameSync(from, to) {
        if (String(from) === lockFile) fs.writeFileSync(lockFile, live);
        return fs.renameSync(from, to);
      },
    };
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(dir, { io }), bookInput('r', 1)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(readFileSync(lockFile, 'utf8'), live);
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-13 a failed stale unlink returns instead of spinning', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    const io = {
      ...fs,
      renameSync(from, to) {
        if (String(from) === lockFile || String(from).includes('.stale.')) {
          const err = new Error('denied');
          err.code = 'EPERM';
          throw err;
        }
        return fs.renameSync(from, to);
      },
      unlinkSync(file) {
        const name = String(file);
        if (name === lockFile || name.includes('.stale.')) {
          const err = new Error('denied');
          err.code = 'EPERM';
          throw err;
        }
        return fs.unlinkSync(file);
      },
    };
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(dir, { io }), bookInput('s', 1)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(readFileSync(lockFile, 'utf8'), '99999');
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-14 release unlinks the lock only when the token is ours', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const foreign = `${process.pid}:${procStart(process.pid)}:${'ef'.repeat(8)}`;
    let writes = 0;
    const io = {
      ...fs,
      writeSync(...args) {
        writes += 1;
        if (writes === 2) fs.writeFileSync(lockFile, foreign);
        return fs.writeSync(...args);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('d', 1));
    assert.equal(booked && booked.ok, true);
    let text = null;
    let readErr = null;
    try { text = readFileSync(lockFile, 'utf8'); } catch (err) { readErr = err; }
    assert.equal(readErr, null);
    assert.equal(text, foreign);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D5-1 D releases while C is live: C keeps the lock and E does not enter', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const liveC = `${process.pid}:${procStart(process.pid)}:${'c1'.repeat(8)}`;
    let writes = 0;
    let nested = null;
    const io = {
      ...fs,
      writeSync(...args) {
        writes += 1;
        if (writes === 2) fs.writeFileSync(lockFile, liveC);
        return fs.writeSync(...args);
      },
      renameSync(from, to) {
        if (String(from) === lockFile && String(to).includes('.stale.')) {
          fs.renameSync(from, to);
          try {
            nested = bookLeaf(openIntake(dir), bookInput('e', 1));
          } catch (err) {
            nested = err;
          }
          return;
        }
        return fs.renameSync(from, to);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('d', 1));
    assert.equal(booked && booked.ok, true);
    assert.equal(nested && nested.ok, undefined);
    assert.equal(nested && nested.code, 'intake_not_booked');
    const leaves = readIntakeLeaves(dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].paymentRef, raceRef('d', 1));
    assert.equal(readFileSync(lockFile, 'utf8'), liveC);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D5C-1 D quarantines live C, releases, and E does not enter while C is still live', () => {
  // RN1 stops when link-back fails: the recoverer never books, so nobody releases.
  // Here D's claim finishes, D holds the path (C cannot link back), D releases, then E arrives.
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const liveC = `${process.pid}:${procStart(process.pid)}:${'c2'.repeat(8)}`;
    const parked = `${lockFile}.stale.holder`;
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    let moved = false;
    const io = {
      ...fs,
      renameSync(from, to) {
        if (moved !== true && String(from) === lockFile && String(to).includes('.stale.')) {
          moved = true;
          const staleBody = fs.readFileSync(lockFile);
          fs.writeFileSync(lockFile, liveC);
          fs.renameSync(lockFile, parked);
          fs.writeFileSync(lockFile, staleBody);
          return fs.renameSync(lockFile, to);
        }
        return fs.renameSync(from, to);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('d', 8));
    assert.equal(booked && booked.ok, true);
    let nested = null;
    try {
      nested = bookLeaf(openIntake(dir), bookInput('e', 8));
    } catch (err) {
      nested = err;
    }
    assert.equal(nested && nested.ok, undefined);
    assert.equal(nested && nested.code, 'intake_not_booked');
    const leaves = readIntakeLeaves(dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].paymentRef, raceRef('d', 8));
    assert.equal(readFileSync(lockFile, 'utf8'), liveC);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3-1 a dead quarantined body does not block a later book', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    writeFileSync(`${lockFile}.stale.dead`, '99999', { mode: 0o600 });
    const first = bookLeaf(openIntake(dir), bookInput('d', 9));
    assert.equal(first && first.ok, true);
    const second = bookLeaf(openIntake(dir), bookInput('e', 9));
    assert.equal(second && second.ok, true);
    assert.equal(readIntakeLeaves(dir).leaves.length, 2);
    assert.equal(existsSync(lockFile), false);
    assert.equal(existsSync(`${lockFile}.stale.dead`), true);
    assert.equal(readFileSync(`${lockFile}.stale.dead`, 'utf8'), '99999');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GT4 release frees our lock while the gate is busy', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const gate = `${lockFile}.gate`;
    const live = `${process.pid}:${procStart(process.pid)}:${'ab'.repeat(8)}`;
    const io = {
      ...fs,
      renameSync(from, to) {
        if (String(to).endsWith('pending-intake.json')) writeFileSync(gate, live);
        return fs.renameSync(from, to);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('4', 4));
    assert.equal(booked.ok, true);
    assert.equal(existsSync(lockFile), false);
    assert.equal(existsSync(gate), true);
    assert.equal(existsSync(join(dir, 'pending-intake.json')), true);
    rmSync(gate);
    const again = bookLeaf(openIntake(dir), bookInput('5', 4));
    assert.equal(again.ok, true);
    assert.equal(existsSync(lockFile), false);
    assert.equal(readIntakeLeaves(dir).leaves.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N1 an unknown start time is not treated as pid reuse', () => {
  for (const start of ['0', '-']) {
    const dir = raceDir();
    try {
      const lockFile = join(dir, 'pending-intake.json.lock');
      const body = `${process.pid}:${start}:${'ab'.repeat(8)}`;
      writeFileSync(lockFile, body, { mode: 0o600 });
      const started = Date.now();
      assert.throws(
        () => bookLeaf(openIntake(dir), bookInput('a', 9)),
        (err) => err && err.code === 'intake_not_booked',
      );
      assert.ok(Date.now() - started < 500);
      assert.equal(readFileSync(lockFile, 'utf8'), body);
      assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const dir = raceDir();
  try {
    let seen = '';
    const io = {
      ...fs,
      writeSync(fd, buf, offset, length, position) {
        const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
        if (/^[0-9]+:/.test(text)) seen = text;
        return fs.writeSync(fd, buf, offset, length, position);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('a', 8));
    assert.equal(booked.ok, true);
    assert.match(seen, new RegExp(`^${process.pid}:${procStart(process.pid)}:[0-9a-f]{16}$`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-15 a recoverer does not strand a live lock when a third writer takes the path', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const liveC = `${process.pid}:${procStart(process.pid)}:${'11'.repeat(8)}`;
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    let reads = 0;
    const io = {
      ...fs,
      readFileSync(file, enc) {
        const text = fs.readFileSync(file, enc);
        if (String(file) === lockFile) {
          reads += 1;
          if (reads === 1) {
            fs.writeFileSync(lockFile, liveC);
            return text;
          }
        }
        return text;
      },
      renameSync(from, to) {
        if (String(from) === lockFile) fs.writeFileSync(lockFile, `${process.pid}:${procStart(process.pid)}:${'22'.repeat(8)}`);
        return fs.renameSync(from, to);
      },
      linkSync(from, to) {
        if (String(to) === lockFile && String(from).includes('.stale.')) {
          const err = new Error('taken');
          err.code = 'EEXIST';
          throw err;
        }
        return fs.linkSync(from, to);
      },
    };
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(dir, { io }), bookInput('a', 7)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(readFileSync(lockFile, 'utf8'), liveC);
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
    const stranded = readdirSync(dir).filter((name) => name.includes('.stale.') && readFileSync(join(dir, name), 'utf8') === liveC);
    assert.equal(stranded.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-16 a fresh publish during claimStale cannot pass a live gate', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    let nested = null;
    let injected = false;
    const io = {
      ...fs,
      renameSync(from, to) {
        const moved = fs.renameSync(from, to);
        if (String(from) === lockFile && injected !== true) {
          injected = true;
          try {
            nested = bookLeaf(openIntake(dir), bookInput('d', 6));
          } catch (err) {
            nested = err;
          }
        }
        return moved;
      },
    };
    let thrown = null;
    let booked = null;
    try {
      booked = bookLeaf(openIntake(dir, { io }), bookInput('c', 6));
    } catch (err) {
      thrown = err;
    }
    const leaves = readIntakeLeaves(dir).leaves;
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].paymentRef, raceRef('c', 6));
    assert.equal(nested && nested.ok, undefined);
    assert.equal(nested && nested.code, 'intake_not_booked');
    assert.equal(booked && booked.ok, true);
    assert.equal(thrown, null);
    assert.equal(readdirSync(dir).filter((name) => name.includes('.stale.')).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-17 a live body on the path is left in place when recovery moved another live lock', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const liveC = `${process.pid}:${procStart(process.pid)}:${'cc'.repeat(8)}`;
    const liveD = `${process.pid}:${procStart(process.pid)}:${'dd'.repeat(8)}`;
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    let armed = false;
    const io = {
      ...fs,
      renameSync(from, to) {
        if (String(from) === lockFile && armed !== true) {
          armed = true;
          fs.writeFileSync(lockFile, liveC);
          fs.renameSync(from, to);
          fs.writeFileSync(lockFile, liveD);
          return;
        }
        return fs.renameSync(from, to);
      },
    };
    let thrown = null;
    try {
      bookLeaf(openIntake(dir, { io }), bookInput('e', 7));
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown && thrown.code, 'intake_not_booked');
    assert.equal(readFileSync(lockFile, 'utf8'), liveD);
    const quarantined = readdirSync(dir).filter((name) => name.includes('.stale.'));
    assert.equal(quarantined.length, 1);
    assert.equal(readFileSync(join(dir, quarantined[0]), 'utf8'), liveC);
    assert.equal(readdirSync(dir).some((name) => name.includes('.bump.')), false);
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
    assert.throws(
      () => bookLeaf(openIntake(dir), bookInput('f', 7)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.equal(readFileSync(lockFile, 'utf8'), liveD);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GT1 a live gate blocks recovery of a stale lock', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const liveGate = `${process.pid}:${procStart(process.pid)}:${'cd'.repeat(8)}`;
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    // The gate appears after publishLock's gate check and before acquireGate
    // finishes, which is the path that continues only when the gate is busy.
    const io = {
      ...fs,
      linkSync(from, to) {
        if (String(to) === `${lockFile}.gate` && !existsSync(to)) writeFileSync(to, liveGate);
        return fs.linkSync(from, to);
      },
    };
    const started = Date.now();
    assert.throws(
      () => bookLeaf(openIntake(dir, { io }), bookInput('g', 1)),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(existsSync(lockFile), true);
    assert.equal(readIntakeLeaves(dir).leaves.length, 0);
    assert.equal(readFileSync(lockFile, 'utf8'), '99999');
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RN1 a failed link-back during recovery leaves the live quarantine and does not book', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const liveC = `${process.pid}:${procStart(process.pid)}:${'33'.repeat(8)}`;
    writeFileSync(lockFile, '99999', { mode: 0o600 });
    const io = {
      ...fs,
      renameSync(from, to) {
        if (String(from) === lockFile) fs.writeFileSync(lockFile, liveC);
        return fs.renameSync(from, to);
      },
      linkSync(from, to) {
        if (String(to) === lockFile && String(from).includes('.stale.')) {
          const err = new Error('taken');
          err.code = 'EEXIST';
          throw err;
        }
        return fs.linkSync(from, to);
      },
    };
    assert.throws(
      () => bookLeaf(openIntake(dir, { io }), bookInput('b', 7)),
      (err) => err && err.code === 'intake_not_booked',
    );
    const kept = readdirSync(dir).filter((name) => name.includes('.stale.')).map((name) => readFileSync(join(dir, name), 'utf8'));
    assert.equal(kept.includes(liveC), true);
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RN3 a failed link-back during release leaves the other holder', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const foreign = `${process.pid}:${procStart(process.pid)}:${'44'.repeat(8)}`;
    const io = {
      ...fs,
      renameSync(from, to) {
        if (String(from) === lockFile) fs.writeFileSync(lockFile, foreign);
        return fs.renameSync(from, to);
      },
      linkSync(from, to) {
        if (String(to) === lockFile && String(from).includes('.stale.')) {
          const err = new Error('taken');
          err.code = 'EEXIST';
          throw err;
        }
        return fs.linkSync(from, to);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('c', 7));
    assert.equal(booked && booked.ok, true);
    const kept = readdirSync(dir).filter((name) => name.includes('.stale.')).map((name) => readFileSync(join(dir, name), 'utf8'));
    assert.equal(kept.includes(foreign), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RT2 release does not take an empty lock', () => {
  const dir = raceDir();
  try {
    const lockFile = join(dir, 'pending-intake.json.lock');
    const io = {
      ...fs,
      renameSync(from, to) {
        const out = fs.renameSync(from, to);
        if (String(from) === lockFile && String(to).includes('.stale.')) fs.writeFileSync(to, '');
        return out;
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('d', 7));
    assert.equal(booked && booked.ok, true);
    assert.equal(existsSync(lockFile), true);
    assert.equal(readFileSync(lockFile, 'utf8'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RL7 an intake write fsyncs the directory', () => {
  const dir = raceDir();
  try {
    let dirSync = 0;
    const io = {
      ...fs,
      fsyncSync(fd) {
        const st = fs.fstatSync(fd);
        if (st.isDirectory()) dirSync += 1;
        return fs.fsyncSync(fd);
      },
    };
    const booked = bookLeaf(openIntake(dir, { io }), bookInput('e', 7));
    assert.equal(booked.ok, true);
    assert.equal(dirSync >= 1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
  let tasks = null;
  let again = null;
  try {
    const root = 'https://allow.example.test';
    tasks = new PersistentTaskStore({ dir: storeDir, persist: true });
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
    again = new PersistentTaskStore({ dir: storeDir, persist: true });
    const loaded = again.get(task.taskId);
    assert.equal(loaded.meta.pendingId, task.meta.pendingId);
    assert.equal(loaded.meta.v13VerifyUrl, task.meta.v13VerifyUrl);
    assert.equal(loaded.meta.receiptTrack, 'v13');
  } finally {
    for (const store of [tasks, again]) {
      if (!store) continue;
      try { store.flushAll(); } catch { /* the set already wrote the snapshot */ }
      store.destroy();
    }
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

const RACE_CHILD = fileURLToPath(new URL('./helpers/intake-race-child.mjs', import.meta.url));const RACE_LINE = 'ab'.repeat(1024);
const RACE_CALLER = { bookId: 'aa'.repeat(32), token: 'book-token' };

function raceRef(prefix, n) {
  return `${prefix}${n.toString(16).padStart(2, '0')}`.padEnd(160, 'a');
}

function raceDir() {
  const dir = mkdtempSync(join(tmpdir(), 'intake-race-'));
  chmodSync(dir, 0o700);
  return dir;
}

function runChild(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RACE_CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, err }));
  });
}

function waitForFile(file) {
  const deadline = Date.now() + 10000;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error('barrier wait expired');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

function namesIn(dir) {
  return readdirSync(dir);
}

test('L-7 lock and tmp are released on write, fsync and rename failure', () => {
  for (const kind of ['write', 'fsync', 'rename']) {
    const dir = raceDir();
    try {
      let writes = 0;
      let syncs = 0;
      const io = {
        ...fs,
        writeSync(...args) {
          writes += 1;
          if (kind === 'write' && writes === 2) throw Object.assign(new Error('write failed'), { code: 'EIO' });
          return fs.writeSync(...args);
        },
        fsyncSync(fd) {
          syncs += 1;
          if (kind === 'fsync' && syncs === 2) throw Object.assign(new Error('fsync failed'), { code: 'EIO' });
          return fs.fsyncSync(fd);
        },
        renameSync(from, to) {
          if (kind === 'rename' && String(to).endsWith('pending-intake.json')) {
            throw Object.assign(new Error('rename failed'), { code: 'EIO' });
          }
          return fs.renameSync(from, to);
        },
      };
      const intake = openIntake(dir, { io });
      assert.throws(
        () => bookLeaf(intake, { paymentRef: raceRef('e', 1), line: RACE_LINE, caller: RACE_CALLER, hourStart: 0 }),
        (err) => err && err.code === 'intake_not_booked',
      );
      const left = namesIn(dir);
      assert.equal(left.some((name) => name.endsWith('.lock')), false, kind);
      assert.equal(left.some((name) => name.endsWith('.tmp')), false, kind);
      assert.equal(existsSync(join(dir, 'pending-intake.json')), false, kind);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('L-6 a live lock refuses the write immediately and writes nothing', () => {
  const dir = raceDir();
  try {
    const io = {
      ...fs,
      linkSync(from, to) {
        if (String(to).endsWith('.lock')) {
          const err = new Error('lock held');
          err.code = 'EEXIST';
          throw err;
        }
        return fs.linkSync(from, to);
      },
      readFileSync(file, enc) {
        if (String(file).endsWith('.lock')) return String(process.pid);
        return fs.readFileSync(file, enc);
      },
    };
    const intake = openIntake(dir, { io });
    const started = Date.now();
    assert.throws(
      () => bookLeaf(intake, { paymentRef: raceRef('e', 2), line: RACE_LINE, caller: RACE_CALLER, hourStart: 0 }),
      (err) => err && err.code === 'intake_not_booked',
    );
    assert.ok(Date.now() - started < 500);
    assert.equal(existsSync(join(dir, 'pending-intake.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-3 two writers never share a tmp name', () => {
  const dir = raceDir();
  try {
    const opened = [];
    const io = {
      ...fs,
      openSync(file, flags, mode) {
        opened.push(String(file));
        return fs.openSync(file, flags, mode);
      },
    };
    const intake = openIntake(dir, { io });
    const first = bookLeaf(intake, { paymentRef: raceRef('e', 5), line: RACE_LINE, caller: RACE_CALLER, hourStart: 0 });
    const second = bookLeaf(intake, { paymentRef: raceRef('e', 6), line: RACE_LINE, caller: RACE_CALLER, hourStart: 0 });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    const temps = opened.filter((name) => name.endsWith('.tmp'));
    assert.equal(temps.length, 2);
    assert.notEqual(temps[0], temps[1]);
    assert.equal(temps.every((name) => name.includes(`.${process.pid}.`)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-4 a crash leftover tmp file does not break the next write and is not reused', () => {
  const dir = raceDir();
  try {
    const file = join(dir, 'pending-intake.json');
    const leftover = `${file}.tmp`;
    writeFileSync(leftover, 'leftover', { mode: 0o600 });
    writeFileSync(`${file}.99999.dead.tmp`, 'dead', { mode: 0o600 });
    const booked = bookLeaf(openIntake(dir), {
      paymentRef: raceRef('e', 7),
      line: RACE_LINE,
      caller: RACE_CALLER,
      hourStart: 0,
    });
    assert.equal(booked.ok, true);
    assert.equal(readFileSync(leftover, 'utf8'), 'leftover');
    assert.equal(readFileSync(`${file}.99999.dead.tmp`, 'utf8'), 'dead');
    assert.equal(readIntakeLeaves(dir).leaves.length, 1);
    assert.equal(existsSync(join(dir, 'pending-intake.json.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-1 two processes booking different leaves keep every leaf', async () => {
  const dir = raceDir();
  const barrier = join(dir, 'barrier');
  try {
    const count = 40;
    const first = runChild(['book', dir, 'c', barrier, String(count)]);
    const second = runChild(['book', dir, 'd', barrier, String(count)]);
    waitForFile(`${barrier}.ready.c`);
    waitForFile(`${barrier}.ready.d`);
    writeFileSync(barrier, '1');
    const done = await Promise.all([first, second]);
    assert.deepEqual(done.map((row) => row.code), [0, 0], done.map((row) => row.err).join('\n'));
    const leaves = readIntakeLeaves(dir).leaves;
    const refs = leaves.map((row) => row.paymentRef);
    assert.equal(refs.length, count * 2);
    for (let i = 0; i < count; i += 1) {
      assert.equal(refs.filter((ref) => ref === raceRef('c', i)).length, 1);
      assert.equal(refs.filter((ref) => ref === raceRef('d', i)).length, 1);
    }
    const left = namesIn(dir);
    assert.equal(left.some((name) => name.endsWith('.lock')), false);
    assert.equal(left.some((name) => name.endsWith('.tmp')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-2 mixed bookLeaf, updateLeaf and sealIntakeLines across two processes lose nothing', async () => {
  const dir = raceDir();
  const barrier = join(dir, 'barrier');
  try {
    const count = 20;
    const intake = openIntake(dir);
    for (let i = 0; i < count; i += 1) {
      const booked = bookLeaf(intake, {
        paymentRef: raceRef('b', i),
        line: RACE_LINE,
        caller: RACE_CALLER,
        hourStart: 0,
      });
      assert.equal(booked.ok, true);
    }
    const booking = runChild(['book', dir, 'a', barrier, String(count)]);
    const sealing = runChild(['mix-seal', dir, 's', barrier, String(count)]);
    waitForFile(`${barrier}.ready.a`);
    waitForFile(`${barrier}.ready.s`);
    writeFileSync(barrier, '1');
    const done = await Promise.all([booking, sealing]);
    assert.deepEqual(done.map((row) => row.code), [0, 0], done.map((row) => row.err).join('\n'));
    const leaves = readIntakeLeaves(dir).leaves;
    assert.equal(leaves.length, count * 2);
    for (let i = 0; i < count; i += 1) {
      const seeded = leaves.find((row) => row.paymentRef === raceRef('b', i));
      const added = leaves.find((row) => row.paymentRef === raceRef('a', i));
      assert.ok(seeded);
      assert.equal(seeded.mark, 1);
      assert.equal(seeded.receiptId, `r${i}`);
      assert.equal(seeded.epoch, 1);
      assert.ok(added);
      assert.equal(added.state, 'pending_anchor');
    }
    const left = namesIn(dir);
    assert.equal(left.some((name) => name.endsWith('.lock')), false);
    assert.equal(left.some((name) => name.endsWith('.tmp')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L-8 existing single-process behaviour is unchanged', () => {
  const source = readFileSync(fileURLToPath(new URL('./epoch-intake-crash.test.mjs', import.meta.url)), 'utf8');
  assert.equal(source.includes("['existsSync', 'intake tmp exists']"), false);
  assert.equal(source.includes("['openSync', 'intake lock open']"), true);
  const dir = raceDir();
  try {
    const intake = openIntake(dir);
    const booked = bookLeaf(intake, {
      paymentRef: raceRef('e', 8),
      line: RACE_LINE,
      caller: RACE_CALLER,
      hourStart: 0,
    });
    assert.equal(booked.ok, true);
    const updated = updateLeaf(dir, raceRef('e', 8), (row) => { row.mark = 2; });
    assert.equal(updated.ok, true);
    const sealed = sealIntakeLines(dir, [{ paymentRef: raceRef('e', 8), receiptId: 'r8', epoch: 2 }]);
    assert.equal(sealed.ok, true);
    const row = readIntakeLeaves(dir).leaves[0];
    assert.equal(row.mark, 2);
    assert.equal(row.receiptId, 'r8');
    assert.equal(row.epoch, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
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

test('D-4 the v13 pending page is the public anchor claim', async () => {
  const httpd = await httpApp();
  const box = world([PAYER]);
  try {
    const task = await parkV13(box, 'task-d-4', httpd.base);
    const res = await fetch(`${httpd.base}/receipt/${task.meta.pendingId}`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(res.status, 202);
    const page = await res.text();
    assert.equal(page.includes(HOLD_REFRESH), false);
    assert.equal(page.includes('Chit402 reports'), true);
    assert.equal(page.includes('Reload this page'), true);
    assert.equal(page.includes('state pending_anchor'), false);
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
    const miss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG88.toLowerCase())}&format=json`, {
      redirect: 'manual',
      headers: { accept: 'application/json' },
    });
    assert.equal(miss.status, 404);
    assert.equal(miss.headers.get('location'), null);
    const missBody = await miss.json();
    assert.equal(missBody.error, 'not_found');
    const oxMiss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(`0x${SIG88.toLowerCase()}`)}&format=json`, {
      redirect: 'manual',
      headers: { accept: 'application/json' },
    });
    assert.equal(oxMiss.status, 404);
    assert.equal(oxMiss.headers.get('location'), null);
    const oxBody = await oxMiss.json();
    assert.equal(oxBody.error, 'not_found');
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
    const miss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(SIG64.toLowerCase())}&format=json`, {
      redirect: 'manual',
      headers: { accept: 'application/json' },
    });
    assert.equal(miss.status, 404);
    assert.equal(miss.headers.get('location'), null);
    const missBody = await miss.json();
    assert.equal(missBody.error, 'not_found');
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
  for (const [id, sig] of [['task-rx87-http', SIG87], ['task-rx88-http', SIG88B]]) {
    httpd.listener.activeTasks.set(id, {
      taskId: id,
      status: 'completed',
      intent: { paymentRef: `solana:${sig}`, paymentRail: 'solana' },
      issuerSignature: { jws: 'eyJ' },
      meta: { source: 'openai-gateway' },
    });
  }
  try {
    for (const [id, sig] of [['task-rx87-http', SIG87], ['task-rx88-http', SIG88B]]) {
      const hit = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(sig)}`, { redirect: 'manual' });
      assert.equal(hit.status, 302);
      assert.equal(hit.headers.get('location').endsWith(`/receipt/${id}`), true);
      const miss = await fetch(`${httpd.base}/receipt/by-tx?tx=${encodeURIComponent(sig.toLowerCase())}&format=json`, {
        redirect: 'manual',
        headers: { accept: 'application/json' },
      });
      assert.equal(miss.status, 404);
      assert.equal(miss.headers.get('location'), null);
      const missBody = await miss.json();
      assert.equal(missBody.error, 'not_found');
    }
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
  const barrier = join(dir, 'barrier');
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('./helpers/intake-race-child.mjs', import.meta.url)),
    'hold', dir, 'h', barrier, '0',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    child,
    ready: new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (existsSync(`${barrier}.held`)) return resolve();
        if (Date.now() > deadline) return reject(new Error('hold did not start'));
        setTimeout(tick, 5);
      };
      tick();
    }),
    release() {
      writeFileSync(join(dir, 'release-hold'), '1');
    },
    restore() {
      writeFileSync(join(dir, 'release-hold'), '1');
      try { child.kill(); } catch { /* already exited */ }
    },
  };
}

function holdPersist() {
  const flag = { held: true };
  const real = fs.openSync;
  fs.openSync = function holdOpen(p, flags, mode) {
    if (flag.held && String(p).endsWith('.tmp')) {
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

test('N1-long a held intake lock is intake_not_booked and a later replay books', async () => {
  const box = world([PAYER]);
  const hold = holdIntake(box.dir);
  try {
    await hold.ready;
    const started = Date.now();
    const issued = await issueHouseReceipt(paidIssue(box, '62'.repeat(32), true));
    assert.ok(Date.now() - started < 1500);
    assert.equal(issued.status, 503, JSON.stringify(issued.body));
    assert.equal(issued.paid, true);
    assert.equal(issued.body.retryable, false);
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

test('PR3 a long hold on the awaiting path is intake_not_booked and writes no refund leaf', async () => {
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
    assert.equal(issued.body.retryable, false);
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

const INTAKE_SENTENCE = 'Payment collected; the receipt is not ready yet. Resending the same payment header may return it for a short time and never charges again. Do not pay again.';

function eioIntakeIo() {
  return {
    ...fs,
    openSync(p, flags, mode) {
      if (String(p).endsWith('.tmp')) {
        const err = new Error('eio');
        err.code = 'EIO';
        throw err;
      }
      return fs.openSync(p, flags, mode);
    },
  };
}

async function postHouse(issue) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let sent = {};
      try { sent = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { sent = {}; }
      try {
        const out = await handleHouse({
          method: 'POST',
          body: sent,
          caller: issue.caller,
        }, issue);
        res.writeHead(out.status || 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out.body || {}));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: err && err.code ? err.code : 'error' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        payment: issue.payment,
        observation: issue.observation,
      }),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((done) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(done);
    });
  }
}

test('the intake sentence is the HTTP body on both v13 issue paths', async () => {
  const awaiting = world([PAYER]);
  const awaitingIssue = paidIssue(awaiting, '91'.repeat(32), false);
  awaitingIssue.intakeIo = eioIntakeIo();
  const ready = world([PAYER]);
  const hold = holdIntake(ready.dir);
  try {
    const parked = await postHouse(awaitingIssue);
    assert.equal(parked.status, 503, JSON.stringify(parked.body));
    assert.equal(parked.body.code, 'intake_not_booked');
    assert.equal(parked.body.message, INTAKE_SENTENCE);
    assert.equal(parked.body.error.message, INTAKE_SENTENCE);
    assert.equal(parked.body.retryable, false);
    assert.equal(parked.body.paid, true);

    await hold.ready;
    const booked = await postHouse(paidIssue(ready, '92'.repeat(32), true));
    assert.equal(booked.status, 503, JSON.stringify(booked.body));
    assert.equal(booked.body.code, 'intake_not_booked');
    assert.equal(booked.body.message, INTAKE_SENTENCE);
    assert.equal(booked.body.error.message, INTAKE_SENTENCE);
    assert.equal(booked.body.retryable, false);
    assert.equal(booked.body.paid, true);
  } finally {
    hold.release();
    try { hold.child.kill(); } catch { /* already exited */ }
    rmSync(awaiting.root, { recursive: true, force: true });
    rmSync(ready.root, { recursive: true, force: true });
  }
});

test('B1-1 an EIO on the awaiting path is non-retryable and writes no refund leaf', async () => {
  const box = world([PAYER]);
  const issue = paidIssue(box, '71'.repeat(32), false);
  issue.intakeIo = {
    ...fs,
    openSync(p, flags, mode) {
      if (String(p).endsWith('.tmp')) {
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
    assert.ok(Date.now() - started < 2000, `elapsed ${Date.now() - started}`);
    assert.equal(issued.status, 503, JSON.stringify(issued.body));
    assert.equal(issued.body.code, 'intake_not_booked');
    assert.equal(issued.body.paid, true);
    assert.equal(issued.body.retryable, false);
    assert.equal(issued.paid, true);
    assert.equal(issued.retryAfter, 1);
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
  assert.equal(busy.body.retryable, false);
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
    assert.equal(missed.retryable, false);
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
  const hold = holdPersist();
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
    assert.equal(missed.retryable, false);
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
    assert.equal(coldBody.retryable, false);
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
    if (armed && String(to).endsWith('pending-intake.json') && String(from).endsWith('.tmp')) {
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
    hold = holdPersist();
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
    assert.equal(body.retryable, false);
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

function admitV13Lookup() {
  setLegacyLookup(() => ({ task: { meta: { receiptTrack: 'v13' } }, ledgerRow: null }));
}

test('R3-heal a settled payment with no leaf is booked once, and a race still writes one leaf', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  admitV13Lookup();
  try {
    plantSpent(store, 'heal-1', '81'.repeat(32));
    plantSpent(store, 'heal-rejected', '82'.repeat(32));
    store.replayRecord('heal-rejected').settlement.rejected = 'payer_mismatch';
    const first = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(first.booked, 1);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 1);
    const second = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(second.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 1);
    const nonce = '83'.repeat(32);
    plantSpent(store, 'heal-race', nonce);
    const [healed, replay] = await Promise.all([
      healUnbookedSettlements({ challenges: store, env: process.env }),
      issueHouseReceipt(paidIssue(box, nonce, true)),
    ]);
    assert.equal(healed.booked === 1 || replay.status === 202, true);
    const leaves = readIntakeLeaves(box.dir).leaves;
    const key = houseAuthorizationKey(paidIssue(box, nonce, true).payment);
    const raced = leaves.filter((row) => row.paymentRef === key.hex);
    assert.equal(raced.length, 1);
    assert.equal(leaves.length, 2);
    assert.equal(leaves.filter((row) => row.state === 'refund_owed').length, 0);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

function restoreFlag(name, saved) {
  if (saved == null) delete process.env[name];
  else process.env[name] = saved;
}

test('SH6 self-heal books nothing when issuance, the sealer, or the store is off', async () => {
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const saved = process.env.CHIT_V13_ISSUANCE;
  const savedSealer = process.env.CHIT_V13_MAINNET_SEALER;
  const savedStore = process.env.CHIT_V13_STORE;
  try {
    plantSpent(store, 'flag-off', '92'.repeat(32));
    flagsOn();
    process.env.CHIT_V13_ISSUANCE = 'false';
    const off = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(off.booked, 0);
    delete process.env.CHIT_V13_ISSUANCE;
    const unset = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(unset.booked, 0);
    flagsOn();
    process.env.CHIT_V13_MAINNET_SEALER = 'false';
    const sealer = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(sealer.booked, 0);
    flagsOn();
    process.env.CHIT_V13_STORE = 'false';
    const stored = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(stored.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    restoreFlag('CHIT_V13_ISSUANCE', saved);
    restoreFlag('CHIT_V13_MAINNET_SEALER', savedSealer);
    restoreFlag('CHIT_V13_STORE', savedStore);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SH2 a non-8453 settlement is not healed', async () => {
  flagsOn();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  try {
    plantSpent(store, 'chain-101', '93'.repeat(32));
    store.replayRecord('chain-101').settlement.chainId = 101;
    const healed = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(healed.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SH3 a settlement with no chainId is not healed', async () => {
  flagsOn();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  try {
    plantSpent(store, 'chain-missing', '94'.repeat(32));
    delete store.replayRecord('chain-missing').settlement.chainId;
    const healed = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(healed.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SH-legacy a signed legacy receipt is not booked again', async () => {
  flagsOn();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  setLegacyLookup(() => ({
    task: {
      taskId: 'legacy-task',
      issuerSignature: { jws: 'eyJhbGciOiJFUzI1NiJ9.e30.sig' },
      meta: { receiptTrack: 'legacy' },
    },
    ledgerRow: { receipt_track: 'legacy' },
  }));
  try {
    plantSpent(store, 'legacy-jws', '95'.repeat(32));
    const healed = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(healed.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('D3-4 a 4000-row backlog tick books at most 50 leaves in one write', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  admitV13Lookup();
  let writes = 0;
  const io = {
    ...fs,
    renameSync(from, to) {
      if (String(to).endsWith(`${join('store', 'pending-intake.json')}`) || String(to).endsWith('pending-intake.json')) writes += 1;
      return fs.renameSync(from, to);
    },
  };
  try {
    for (let i = 0; i < 4000; i += 1) {
      plantSpent(store, `backlog-${i}`, i.toString(16).padStart(64, '0'));
    }
    const started = Date.now();
    const healed = await healUnbookedSettlements({ challenges: store, env: process.env, io });
    const elapsed = Date.now() - started;
    assert.equal(healed.booked, 50);
    assert.equal(writes, 1);
    assert.ok(elapsed < ANCHOR_TICK_MS / 2, `elapsed ${elapsed}`);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 50);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SH8 a tick books a settled payment that missed its leaf', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  admitV13Lookup();
  const lines = [];
  try {
    plantSpent(store, 'tick-heal', '96'.repeat(32));
    const result = await runAnchorTick({
      dir: box.sealerDir,
      env: process.env,
      log(fields, msg) { lines.push({ fields, msg }); },
      broadcaster: {
        async prepare() {
          const err = new Error('offline');
          err.code = 'anchor_rpc_unavailable';
          throw err;
        },
      },
      sealer: { store: box.store, state: { commits: [] }, intentLog: { read() { return []; } } },
    });
    assert.equal(result.ok, false);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 1);
    const heal = lines.filter((row) => row && row.msg === 'v13 heal');
    assert.equal(heal.length, 1);
    assert.equal(heal[0].fields.code, 'heal_booked');
    assert.equal(heal[0].fields.booked, 1);
    assert.equal(typeof heal[0].fields.skipped, 'number');
    const text = JSON.stringify(heal[0].fields);
    assert.equal(text.includes('0x'), false);
    assert.equal(text.includes(PAYER.slice(2)), false);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SH7 a throwing heal does not stop the tick', async () => {
  flagsOn();
  const box = world([PAYER]);
  let prepared = false;
  setActiveChallengeStore({
    listSpent() { throw new Error('heal-boom'); },
  });
  let thrown = null;
  let result = null;
  try {
    result = await runAnchorTick({
      dir: box.sealerDir,
      env: process.env,
      log() {},
      broadcaster: {
        async prepare() {
          prepared = true;
          const err = new Error('offline');
          err.code = 'anchor_rpc_unavailable';
          throw err;
        },
      },
      sealer: { store: box.store, state: { commits: [] }, intentLog: { read() { return []; } } },
    });
  } catch (err) {
    thrown = err;
  } finally {
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
  assert.equal(thrown, null);
  assert.equal(prepared, true);
  assert.equal(result && result.ok, false);
});

test('D4-2 a non-USDC settlement is not healed', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  admitV13Lookup();
  try {
    plantSpent(store, 'not-usdc', '96'.repeat(32));
    store.replayRecord('not-usdc').settlement.token = '33'.repeat(20);
    const healed = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(healed.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('D4-3 an unbound or throwing legacy lookup is skipped and not remembered', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  setLegacyLookup(null);
  bindLegacyFinders({});
  try {
    plantSpent(store, 'legacy-unbound', '97'.repeat(32));
    const blocked = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(blocked.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    setLegacyLookup(() => { throw new Error('lookup down'); });
    const thrown = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(thrown.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    setLegacyLookup(() => ({ task: { meta: { receiptTrack: 'v13' } }, ledgerRow: null }));
    const booked = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(booked.booked, 1);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 1);
  } finally {
    setLegacyLookup(null);
    bindLegacyFinders({});
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('D5-2 a permanently bad line is remembered and a throwing lookup is not', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  let lookups = 0;
  setLegacyLookup(() => {
    lookups += 1;
    return { task: { meta: { receiptTrack: 'v13' } }, ledgerRow: null };
  });
  try {
    plantSpent(store, 'bad-line', '9a'.repeat(32));
    store.replayRecord('bad-line').settlement.observation.blockHash = '00'.repeat(32);
    const first = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(first.booked, 0);
    assert.equal(lookups, 1);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    const second = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(second.booked, 0);
    assert.equal(lookups, 1);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);

    lookups = 0;
    setLegacyLookup(() => {
      lookups += 1;
      throw new Error('lookup down');
    });
    plantSpent(store, 'lookup-down', '9b'.repeat(32));
    const blocked = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(blocked.booked, 0);
    const again = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(again.booked, 0);
    assert.equal(lookups, 2);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('D4-4 a payer refused once is healed after the wallet is admitted', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  setLegacyLookup(() => ({ task: null, ledgerRow: null }));
  try {
    plantSpent(store, 'admit-later', '98'.repeat(32));
    dropWallet(box);
    const refused = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(refused.booked, 0);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
    box.store.bookRecord(box.book.id).wallets.add(PAYER.toLowerCase());
    const healed = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(healed.booked, 1);
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 1);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SH4 heal does not promote an awaiting_block leaf', async () => {
  flagsOn();
  resetHouseState();
  const box = world([PAYER]);
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  setLegacyLookup(() => ({ task: null, ledgerRow: null }));
  try {
    plantSpent(store, 'await-promote', '99'.repeat(32));
    const rec = store.replayRecord('await-promote');
    rec.settlement.observation = { txHash: 'cd'.repeat(32) };
    const first = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(first.booked, 1);
    const parked = readIntakeLeaves(box.dir).leaves;
    assert.equal(parked.length, 1);
    assert.equal(parked[0].state, 'awaiting_block');
    rec.settlement.observation = {
      blockNumber: 40,
      finalizedNumber: 40,
      blockHash: 'ab'.repeat(32),
      blockTime: 1700000000,
      txIndex: 1,
      localLogIndex: 0,
      txHash: 'cd'.repeat(32),
      hourStart: 1699999200,
    };
    resetHouseState();
    const second = await healUnbookedSettlements({ challenges: store, env: process.env });
    assert.equal(second.booked, 0);
    const kept = readIntakeLeaves(box.dir).leaves;
    assert.equal(kept.length, 1);
    assert.equal(kept[0].state, 'awaiting_block');
    assert.equal(kept[0].pendingId, parked[0].pendingId);
  } finally {
    setLegacyLookup(null);
    setActiveChallengeStore(null);
    rmSync(box.root, { recursive: true, force: true });
  }
});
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
        if (!failed && String(p).endsWith('.tmp')) {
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
        if (String(p).endsWith('.tmp')) {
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
  const hold = holdPersist();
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

function failSettledWrite(kind) {
  return {
    ...fs,
    openSync(p, flags, mode) {
      if (String(p).endsWith('.tmp') && (kind === 'EIO' || kind === 'EAGAIN' || kind === 'EBUSY' || kind === 'ETIMEDOUT' || kind === 'lock' || kind === 'EACCES')) {
        const err = new Error(kind);
        err.code = kind === 'lock' ? 'intake_not_booked' : kind;
        throw err;
      }
      return fs.openSync(p, flags, mode);
    },
    writeSync(...args) {
      if (kind === 'ENOSPC') {
        const err = new Error('enospc');
        err.code = 'ENOSPC';
        throw err;
      }
      return fs.writeSync(...args);
    },
    fsyncSync(fd) {
      if (kind === 'fsync') {
        const err = new Error('fsync failed');
        err.syscall = 'fsync';
        throw err;
      }
      return fs.fsyncSync(fd);
    },
    renameSync(from, to) {
      if (kind === 'rename' && String(to).endsWith('pending-intake.json')) {
        const err = new Error('rename failed');
        err.code = 'ENOENT';
        err.syscall = 'rename';
        throw err;
      }
      return fs.renameSync(from, to);
    },
  };
}

async function expectSettledWrite(kind, nonce, retryable) {
  resetHouseState();
  const box = world([PAYER]);
  const issue = paidIssue(box, nonce, true);
  issue.intakeIo = failSettledWrite(kind);
  try {
    const issued = await issueHouseReceipt(issue);
    assert.equal(issued.status, 503, JSON.stringify(issued.body));
    assert.equal(issued.body.paid, true);
    assert.equal(issued.body.retryable, false, JSON.stringify(issued.body));
    if (retryable) {
      assert.equal(issued.body.code, 'intake_not_booked');
      assert.equal(issued.retryAfter, 1);
    } else {
      assert.equal(issued.body.code, 'intake_unavailable');
      assert.equal(issued.retryAfter, null);
    }
    assert.notEqual(issued.body.state, 'refund_owed');
    assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
}

test('W1 EIO after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('EIO', 'a1'.repeat(32), true);
});

test('W2 ENOSPC after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('ENOSPC', 'a2'.repeat(32), true);
});

test('W3 EAGAIN after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('EAGAIN', 'a3'.repeat(32), true);
});

test('W4 EBUSY after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('EBUSY', 'a4'.repeat(32), true);
});

test('W5 a lock timeout after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('ETIMEDOUT', 'a5'.repeat(32), true);
});

test('W6 lock contention after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('lock', 'a6'.repeat(32), true);
});

test('W7 a failed rename after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('rename', 'a7'.repeat(32), true);
});

test('W8 a failed fsync after a settled payment is non-retryable intake_not_booked', async () => {
  await expectSettledWrite('fsync', 'a8'.repeat(32), true);
});

test('W9 EACCES after a settled payment is not retryable', async () => {
  await expectSettledWrite('EACCES', 'a9'.repeat(32), false);
});
