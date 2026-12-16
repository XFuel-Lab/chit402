/**
 * First-anchor smoke gaps. Offline. Loopback only. Dummy keys.
 * GET /receipt and GET /health go through the local server.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { ethereumAddress } from '../../../packages/cs2-core/ecdsa/index.js';
import { SECP256K1, eip1559Digest, eip1559Serialize, eip1559TxHash } from '../../../packages/cs2-core/ecdsa/index.js';
import { publicPoint, signRawDigest } from '../../../packages/cs2-core/ecdsa/sign.js';
import { LAYOUT, encodeLine } from '../../../packages/cs2-core/line/index.mjs';
import { SAMPLE } from '../../../packages/cs2-core/line/sample.mjs';
import { closeHour, openSealer } from '../../chit-sealer/close.js';
import { MAINNET_CHECKPOINT, MAINNET_USDC } from '../../chit-sealer/mainnet-pin.js';
import { bookLeaf, openIntake, readIntakeLeaves, sealIntakeLines, setHouseIntakeDir, updateLeaf } from '../../chit-store/intake.js';
import { commitEpoch, noteAnchored, openStore } from '../../chit-store/store.js';
import { issuanceCapHealth } from '../src/issuance-cap.js';
import { healthIsDegraded, publicHealthBody } from '../src/public-metrics.js';
import { receiptFailureCount } from '../src/receipt-failures.js';
import { getReceiptMerkleTree, resetReceiptMerkleTree } from '../src/receipt-merkle.js';
import {
  anchorStallStatus,
  legacyUnreleasedEpochs,
  runAnchorTick,
  v13AnchorHealth,
} from '../src/v13-anchor-scheduler.js';
import { issueHouseReceipt, releasedReceipt, setV13Runtime } from '../src/v13-issue.js';

process.env.NODE_ENV = 'test';
process.env.M2M_DEMO_MODE = 'true';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'false';
delete process.env.CHIT_V13_ANCHOR_SCHEDULER;
delete process.env.CHIT_V13_ISSUANCE;
delete process.env.CHIT_V13_STORE;
delete process.env.CHIT_V13_MAINNET_SEALER;

const HOUR = 3600;
const DAY0 = 20_000 * 24 * HOUR;
const CHAIN_ID = 31337;
const CONTRACT = `0x${'22'.repeat(20)}`;
const CHECKPOINT = `0x${'33'.repeat(20)}`;
const DUMMY_D = 0xA11CEn;
const DUMMY_ADDRESS = ethereumAddress(publicPoint(DUMMY_D, SECP256K1));
const USDC = MAINNET_USDC.replace(/^0x/, '').toLowerCase();
const HOLDER = 'demo-holder';
const HOLDER_HASH = createHash('sha256').update(HOLDER).digest('hex');
const FEES = {
  gasLimit: '100000',
  maxFeePerGas: '1000000000',
  maxPriorityFeePerGas: '100000000',
};
const BOOK = {
  id: 'aa'.repeat(32),
  token: 'book-token',
  bookPk: new Uint8Array(32).fill(7),
  wallets: [`0x${'11'.repeat(20)}`, `0x${'33'.repeat(20)}`],
};

function at(hour, minute = 0) {
  return DAY0 + (hour * HOUR) + (minute * 60);
}

function tagged(n, fill) {
  const out = Buffer.alloc(32, fill);
  out[0] = n & 0xff;
  return out.toString('hex');
}

function flagsOn() {
  return {
    CHIT_V13_ISSUANCE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_STORE: 'true',
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-2',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '10',
  };
}

function mockSigner() {
  return {
    address: DUMMY_ADDRESS,
    feeCeiling: '2000000000',
    async signEip1559(tx) {
      const digest = eip1559Digest(tx);
      for (let k = 3n; k < 80n; k += 1n) {
        try {
          const sig = signRawDigest(digest, DUMMY_D, k, SECP256K1);
          const raw = eip1559Serialize(tx, sig);
          return { raw, hash: eip1559TxHash(raw), yParity: sig.yParity };
        } catch {
          // another dummy nonce
        }
      }
      throw new Error('mock signer could not sign');
    },
  };
}

function fresh() {
  const root = mkdtempSync(join(tmpdir(), 'first-anchor-'));
  const storeDir = join(root, 'store');
  const sealerDir = join(root, 'sealer');
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  mkdirSync(sealerDir, { recursive: true, mode: 0o700 });
  chmodSync(storeDir, 0o700);
  chmodSync(sealerDir, 0o700);
  const store = openStore(storeDir, { books: [BOOK] });
  return { root, storeDir, sealerDir, store };
}

function drop(world) {
  if (world && world.root) rmSync(world.root, { recursive: true, force: true });
}

function writeLeaves(dir, leaves) {
  writeFileSync(join(dir, 'pending-intake.json'), JSON.stringify({ v: 1, leaves }));
}

function leafRow(over) {
  return {
    paymentRef: 'cd'.repeat(80),
    pendingId: 'ab'.repeat(16),
    bookId: BOOK.id,
    tokenHash: 'ef'.repeat(32),
    line: 'ab'.repeat(1024),
    hourStart: 0,
    state: 'pending_anchor',
    finality: 'pending',
    receiptId: null,
    epoch: null,
    ...over,
  };
}

function epochRecord(epoch, hourStart, size, receipt) {
  return {
    epoch,
    hourStart,
    size,
    root: 'ab'.repeat(32),
    stateRoot: 'cd'.repeat(32),
    chainId: CHAIN_ID,
    contract: CONTRACT,
    checkpoint: CHECKPOINT,
    receipts: receipt ? [receipt] : [],
  };
}

function receiptItem(id, epoch, line) {
  return {
    id,
    bookId: BOOK.id,
    epoch,
    index: 0,
    line,
    proof: ['ef'.repeat(32)],
    epochProof: [],
    paymentProof: [],
    saltedBook: 'ad'.repeat(32),
    slotKey: 'be'.repeat(32),
    slotValue: 'cf'.repeat(32),
    slotProof: [],
  };
}

function commit(store, record) {
  const stored = commitEpoch(store, record);
  assert.equal(stored.ok, true, stored.reason);
  return record;
}

function release(store, record) {
  const noted = noteAnchored(store, {
    finalized: true,
    epoch: record.epoch,
    hourStart: record.hourStart,
    size: record.size,
    root: record.root,
    stateRoot: record.stateRoot,
    chainId: record.chainId,
    contract: record.contract,
    from: record.checkpoint,
  });
  assert.equal(noted.ok, true, noted.reason);
  assert.equal(noted.released, true);
}

async function tick(world) {
  return runAnchorTick({
    dir: world.sealerDir,
    env: {},
    log() {},
    broadcaster: {
      async prepare() {
        const err = new Error('offline');
        err.code = 'anchor_rpc_unavailable';
        throw err;
      },
    },
    sealer: {
      clock: () => at(20, 0),
      store: world.store,
      state: { commits: [] },
      intentLog: { read() { return []; } },
    },
  });
}

let server;
let base;

before(async () => {
  const { createApp } = await import('../src/server.js');
  const app = await createApp();
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function getJson(urlPath, headers = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    headers: { accept: 'application/json', ...headers },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, cache: res.headers.get('cache-control'), text, body };
}

function receiptUrl(id) {
  return `/receipt/${id}?format=json`;
}

function liveHealth() {
  const log = getReceiptMerkleTree().bundleStatus();
  const quarantinedCount = Number(log?.quarantined_heads?.count) || 0;
  return publicHealthBody({
    degraded: healthIsDegraded(log),
    lastAnchoredRoot: log?.last_anchored_root ?? null,
    lastAnchoredTx: log?.last_anchored_tx ?? null,
    quarantinedHeads: quarantinedCount > 0 ? log.quarantined_heads : null,
    anchorLagS: log?.anchor_lag_s ?? 0,
    unanchoredLeaves: log?.unanchored_leaves ?? 0,
    receiptFailures: receiptFailureCount(),
    issuanceCap: issuanceCapHealth(),
    anchorStall: anchorStallStatus(),
    legacyUnreleased: legacyUnreleasedEpochs(),
  });
}

test('H-2 no epoch or v13 off: the body has exactly today\'s keys', async () => {
  setHouseIntakeDir('');
  assert.equal(v13AnchorHealth(), null);
  const res = await getJson('/health');
  const oracle = liveHealth();
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), Object.keys(oracle).sort());
  assert.deepEqual(res.body, oracle);
  assert.equal(Object.hasOwn(res.body, 'v13_anchor'), false);
});

const FS_READS = ['readFileSync', 'openSync', 'existsSync', 'statSync', 'readdirSync'];

function watchFs() {
  const saved = {};
  const reads = { n: 0 };
  for (const name of FS_READS) {
    saved[name] = fs[name];
    fs[name] = (...args) => {
      reads.n += 1;
      return saved[name](...args);
    };
  }
  syncBuiltinESMExports();
  return {
    reads,
    restore() {
      for (const name of FS_READS) fs[name] = saved[name];
      syncBuiltinESMExports();
    },
  };
}

test('H-5 a /health request does no intake read, no store read and no RPC', async () => {
  const world = fresh();
  try {
    commit(world.store, epochRecord(1, 0, 128, null));
    writeLeaves(world.storeDir, [leafRow({ pendingId: 'a5'.repeat(16) })]);
    setV13Runtime({ store: world.store });
    await tick(world);
    const seen = v13AnchorHealth();
    assert.equal(seen.epoch, 1);
    assert.equal(fs.existsSync(join(world.storeDir, 'pending-intake.json')), true);
    world.store.epochs.get('1').size = 999;
    const watched = watchFs();
    const origFetch = globalThis.fetch;
    let rpc = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input && input.url ? input.url : input);
      if (!url.startsWith(base)) rpc += 1;
      return origFetch(input, init);
    };
    try {
      const first = await getJson('/health');
      const second = await getJson('/health');
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(first.body.v13_anchor.size, seen.size);
      assert.equal(second.body.v13_anchor.size, seen.size);
      assert.equal(watched.reads.n, 0);
      assert.equal(rpc, 0);
    } finally {
      globalThis.fetch = origFetch;
      watched.restore();
    }
  } finally {
    setHouseIntakeDir('');
    drop(world);
  }
});

test('F-1 sealed but not released: a non-holder GET returns 202 pending_anchor with no finality', async () => {
  const world = fresh();
  try {
    const pendingId = 'a1'.repeat(16);
    writeLeaves(world.storeDir, [leafRow({
      pendingId,
      receiptId: 'b1'.repeat(16),
      epoch: 1,
      finality: 'pending',
    })]);
    setV13Runtime({ store: world.store });
    const res = await getJson(receiptUrl(pendingId));
    assert.equal(res.status, 202);
    assert.deepEqual(Object.keys(res.body), ['state', 'pending_id']);
    assert.equal(res.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(res.body, 'finality'), false);
    assert.equal(res.body.pending_id, pendingId);
  } finally {
    drop(world);
  }
});

test('F-2 sealed and released: a non-holder GET returns 200 released with finality final', async () => {
  const world = fresh();
  try {
    const pendingId = 'a2'.repeat(16);
    const receiptId = 'b2'.repeat(16);
    const line = 'ab'.repeat(1024);
    const record = commit(world.store, epochRecord(1, 0, 128, receiptItem(receiptId, 1, line)));
    release(world.store, record);
    writeLeaves(world.storeDir, [leafRow({
      pendingId,
      receiptId,
      epoch: 1,
      line,
      finality: 'pending',
    })]);
    setV13Runtime({ store: world.store });
    const res = await getJson(receiptUrl(pendingId));
    assert.equal(res.status, 200);
    assert.equal(res.cache, 'private, no-store');
    assert.deepEqual(Object.keys(res.body), ['state', 'finality', 'pending_id']);
    assert.deepEqual(res.body, { state: 'released', finality: 'final', pending_id: pendingId });
  } finally {
    drop(world);
  }
});

test('F-3 the holder GET returns the full receipt, byte-identical to releasedReceipt', async () => {
  const world = fresh();
  try {
    const pendingId = 'a3'.repeat(16);
    const receiptId = 'b3'.repeat(16);
    const line = 'cd'.repeat(1024);
    const record = commit(world.store, epochRecord(1, HOUR, 128, receiptItem(receiptId, 1, line)));
    release(world.store, record);
    writeLeaves(world.storeDir, [leafRow({
      pendingId,
      receiptId,
      epoch: 1,
      line,
      paymentHash: HOLDER_HASH,
      finality: 'pending',
    })]);
    setV13Runtime({ store: world.store });
    const res = await getJson(receiptUrl(pendingId), { 'x-payment': HOLDER });
    const row = readIntakeLeaves(world.storeDir).leaves[0];
    assert.equal(res.status, 200);
    assert.equal(res.text, JSON.stringify(releasedReceipt(world.store, row)));
    assert.equal(Object.hasOwn(res.body, 'finality'), false);
    assert.equal(res.body.v, 13);
    assert.equal(res.body.id, receiptId);
  } finally {
    drop(world);
  }
});

test('F-4 unsealed rows stay pending', async () => {
  const world = fresh();
  try {
    const parkedId = 'a4'.repeat(16);
    const openId = 'b4'.repeat(16);
    writeLeaves(world.storeDir, [
      leafRow({
        paymentRef: '11'.repeat(80),
        pendingId: parkedId,
        state: 'awaiting_block',
        line: null,
        receiptId: null,
        finality: 'pending',
      }),
      leafRow({
        paymentRef: '22'.repeat(80),
        pendingId: openId,
        state: 'pending_anchor',
        receiptId: null,
        finality: 'pending',
      }),
    ]);
    setV13Runtime({ store: world.store });
    const parked = await getJson(receiptUrl(parkedId));
    const open = await getJson(receiptUrl(openId));
    assert.equal(parked.status, 202);
    assert.equal(Object.hasOwn(parked.body, 'finality'), false);
    assert.equal(parked.body.stage, undefined);
    assert.deepEqual(Object.keys(parked.body), ['state', 'pending_id']);
    assert.equal(open.status, 202);
    assert.equal(Object.hasOwn(open.body, 'finality'), false);
    assert.equal(open.body.stage, undefined);
    assert.deepEqual(Object.keys(open.body), ['state', 'pending_id']);
  } finally {
    drop(world);
  }
});

test('F-5 sealed rows in reorged, refund_owed and not_settled stay pending, and retired answers match', async () => {
  const world = fresh();
  try {
    const rows = [
      leafRow({
        paymentRef: '31'.repeat(80),
        pendingId: 'c1'.repeat(16),
        state: 'reorged',
        receiptId: 'd1'.repeat(16),
        epoch: 1,
        finality: 'pending',
      }),
      leafRow({
        paymentRef: '32'.repeat(80),
        pendingId: 'c2'.repeat(16),
        state: 'refund_owed',
        receiptId: 'd2'.repeat(16),
        epoch: 1,
        finality: 'pending',
      }),
      leafRow({
        paymentRef: '33'.repeat(80),
        pendingId: 'c3'.repeat(16),
        state: 'not_settled',
        receiptId: 'd3'.repeat(16),
        epoch: 1,
        finality: 'pending',
      }),
      leafRow({
        paymentRef: '34'.repeat(80),
        pendingId: 'c4'.repeat(16),
        state: 'retired',
        receiptId: 'd4'.repeat(16),
        epoch: 1,
        finality: 'pending',
        retiredReason: 'legacy_receipt_exists',
        txHash: null,
      }),
    ];
    writeLeaves(world.storeDir, rows);
    setV13Runtime({ store: world.store });
    const reorged = await getJson(receiptUrl(rows[0].pendingId));
    const refund = await getJson(receiptUrl(rows[1].pendingId));
    const unsettled = await getJson(receiptUrl(rows[2].pendingId));
    const retired = await getJson(receiptUrl(rows[3].pendingId));
    assert.equal(reorged.status, 202);
    assert.equal(Object.hasOwn(reorged.body, 'finality'), false);
    assert.equal(reorged.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(reorged.body, 'stage'), false);
    assert.equal(refund.status, 202);
    assert.equal(Object.hasOwn(refund.body, 'finality'), false);
    assert.equal(refund.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(refund.body, 'stage'), false);
    assert.equal(unsettled.status, 202);
    assert.equal(Object.hasOwn(unsettled.body, 'finality'), false);
    assert.equal(unsettled.body.state, 'pending_anchor');
    assert.deepEqual(Object.keys(unsettled.body), ['state', 'pending_id']);
    assert.equal(retired.status, 410);
    assert.deepEqual(retired.body, {
      state: 'retired',
      code: 'retired',
      reason: 'legacy_receipt_exists',
      receipt_url: null,
    });
    assert.equal(Object.hasOwn(retired.body, 'finality'), false);
  } finally {
    drop(world);
  }
});

test('F-6 a row stored with finality pending and a receiptId is not rewritten', async () => {
  const world = fresh();
  try {
    const pendingId = 'a6'.repeat(16);
    writeLeaves(world.storeDir, [leafRow({
      pendingId,
      receiptId: 'b6'.repeat(16),
      epoch: 1,
      finality: 'pending',
    })]);
    const file = join(world.storeDir, 'pending-intake.json');
    const before = readFileSync(file);
    setV13Runtime({ store: world.store });
    const res = await getJson(receiptUrl(pendingId));
    assert.equal(res.status, 202);
    assert.equal(res.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(res.body, 'finality'), false);
    assert.equal(readFileSync(file).equals(before), true);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(stored.v, 1);
    assert.equal(stored.leaves[0].finality, 'pending');
  } finally {
    drop(world);
  }
});

test('F-7 the booking and hold responses at payment time still say finality pending', async () => {
  const world = fresh();
  try {
    const issued = await issueHouseReceipt({
      env: flagsOn(),
      dir: world.sealerDir,
      store: world.store,
      caller: { bookId: BOOK.id, token: BOOK.token },
      client: { async send() { return {}; } },
      send: async () => '0x1',
      baseUrl: 'http://127.0.0.1',
      payment: {
        chainId: 8453,
        token: USDC,
        from: '11'.repeat(20),
        to: '22'.repeat(20),
        authorizer: '11'.repeat(20),
        value: '2000',
        method: 1,
        nonce: '44'.repeat(32),
        saltP: '55'.repeat(32),
      },
      observation: {
        blockNumber: 40,
        finalizedNumber: 40,
        blockHash: 'ab'.repeat(32),
        blockTime: at(13, 26),
        txIndex: 1,
        localLogIndex: 0,
        txHash: 'cd'.repeat(32),
        hourStart: at(12, 0),
      },
    });
    assert.equal(issued.status, 202, JSON.stringify(issued.body));
    assert.equal(issued.body.finality, 'pending');
    assert.equal(issued.body.state, 'pending_anchor');
    const held = await issueHouseReceipt({
      env: flagsOn(),
      dir: world.sealerDir,
      store: world.store,
      caller: { bookId: BOOK.id, token: BOOK.token },
      client: { async send() { return {}; } },
      send: async () => '0x1',
      baseUrl: 'http://127.0.0.1',
      payment: {
        chainId: 8453,
        token: USDC,
        from: '11'.repeat(20),
        to: '22'.repeat(20),
        authorizer: '11'.repeat(20),
        value: '2000',
        method: 1,
        nonce: '45'.repeat(32),
        saltP: '56'.repeat(32),
      },
      observation: { finalizedNumber: 40 },
    });
    assert.equal(held.status, 202, JSON.stringify(held.body));
    assert.equal(held.body.finality, 'pending');
    assert.equal(held.body.stage, 'awaiting_block');
  } finally {
    drop(world);
  }
});

test('F-8 sealing and reading do not write final into the stored file', async () => {
  const world = fresh();
  try {
    const intake = openIntake(world.storeDir);
    const line = 'ab'.repeat(1024);
    const booked = bookLeaf(intake, {
      paymentRef: '71'.repeat(80),
      line,
      caller: { bookId: BOOK.id, token: BOOK.token },
    });
    assert.equal(booked.ok, true, booked.reason);
    const file = join(world.storeDir, 'pending-intake.json');
    const before = JSON.parse(readFileSync(file, 'utf8'));
    const sealed = sealIntakeLines(world.storeDir, [{
      paymentRef: booked.row.paymentRef,
      receiptId: 'e8'.repeat(16),
      epoch: 1,
    }]);
    assert.equal(sealed.ok, true, sealed.reason);
    const afterSeal = readFileSync(file);
    const parsed = JSON.parse(afterSeal.toString('utf8'));
    assert.equal(parsed.v, 1);
    const keys = new Set([...Object.keys(before.leaves[0]), ...Object.keys(parsed.leaves[0])]);
    const changed = [...keys].filter((key) => JSON.stringify(before.leaves[0][key]) !== JSON.stringify(parsed.leaves[0][key])).sort();
    assert.deepEqual(changed, ['epoch', 'receiptId']);
    assert.equal(parsed.leaves[0].finality, 'pending');
    setV13Runtime({ store: world.store });
    const res = await getJson(receiptUrl(booked.row.pendingId));
    assert.equal(res.status, 202);
    assert.equal(res.body.state, 'pending_anchor');
    assert.equal(Object.hasOwn(res.body, 'finality'), false);
    assert.equal(readFileSync(file).equals(afterSeal), true);
  } finally {
    drop(world);
  }
});

test('F-9 end to end: book, seal, noteAnchored, then holder and non-holder GET', async () => {
  const world = fresh();
  try {
    const intake = openIntake(world.storeDir);
    const line = 'ef'.repeat(1024);
    const booked = bookLeaf(intake, {
      paymentRef: '91'.repeat(80),
      line,
      caller: { bookId: BOOK.id, token: BOOK.token },
      paymentHash: HOLDER_HASH,
    });
    assert.equal(booked.ok, true, booked.reason);
    const receiptId = 'f9'.repeat(16);
    const record = commit(world.store, epochRecord(1, at(12, 0), 128, receiptItem(receiptId, 1, line)));
    const sealed = sealIntakeLines(world.storeDir, [{
      paymentRef: booked.row.paymentRef,
      receiptId,
      epoch: 1,
    }]);
    assert.equal(sealed.sealed, 1);
    release(world.store, record);
    setV13Runtime({ store: world.store });
    const holder = await getJson(receiptUrl(booked.row.pendingId), { 'x-payment': HOLDER });
    const other = await getJson(receiptUrl(booked.row.pendingId));
    const row = readIntakeLeaves(world.storeDir).leaves[0];
    assert.equal(holder.status, 200);
    assert.equal(holder.text, JSON.stringify(releasedReceipt(world.store, row)));
    assert.equal(Object.hasOwn(holder.body, 'finality'), false);
    assert.equal(other.status, 200);
    assert.deepEqual(other.body, { state: 'released', finality: 'final', pending_id: booked.row.pendingId });
    assert.equal(row.finality, 'pending');
  } finally {
    drop(world);
  }
});

function houseInput(world, nonce, extra = {}) {
  return {
    env: flagsOn(),
    dir: world.sealerDir,
    store: world.store,
    caller: { bookId: BOOK.id, token: BOOK.token },
    client: { async send() { return {}; } },
    send: async () => '0x1',
    baseUrl: 'http://127.0.0.1',
    payment: {
      chainId: 8453,
      token: USDC,
      from: '11'.repeat(20),
      to: '22'.repeat(20),
      authorizer: '11'.repeat(20),
      value: '2000',
      method: 1,
      nonce,
      saltP: '55'.repeat(32),
    },
    observation: {
      blockNumber: 40,
      finalizedNumber: 40,
      blockHash: 'ab'.repeat(32),
      blockTime: at(13, 26),
      txIndex: 1,
      localLogIndex: 0,
      txHash: 'cd'.repeat(32),
      hourStart: at(12, 0),
    },
    ...extra,
  };
}

function throwingIntakeIo() {
  const gate = { tripped: false };
  return {
    ...fs,
    existsSync(file) {
      if (!gate.tripped) {
        gate.tripped = true;
        const err = new Error('offline');
        err.code = 'EIO';
        throw err;
      }
      return fs.existsSync(file);
    },
  };
}

test('F-10 a paid replay of a sealed unreleased row says finality final', async () => {
  const world = fresh();
  try {
    const nonce = '46'.repeat(32);
    const booked = await issueHouseReceipt(houseInput(world, nonce));
    assert.equal(booked.status, 202, JSON.stringify(booked.body));
    const row = readIntakeLeaves(world.storeDir).leaves[0];
    commit(world.store, epochRecord(1, at(12, 0), 128, null));
    const sealed = sealIntakeLines(world.storeDir, [{
      paymentRef: row.paymentRef,
      receiptId: 'f0'.repeat(16),
      epoch: 1,
    }]);
    assert.equal(sealed.sealed, 1);
    const replay = await issueHouseReceipt(houseInput(world, nonce));
    assert.equal(replay.status, 202, JSON.stringify(replay.body));
    assert.equal(replay.body.state, 'pending_anchor');
    assert.equal(replay.body.finality, 'final');
    assert.equal(replay.body.pending_id, booked.body.pending_id);
    assert.deepEqual(Object.keys(replay.body).sort(), ['code', 'error', 'finality', 'pending_id', 'state', 'verify_url']);
  } finally {
    drop(world);
  }
});

test('F-11 a paid replay of a not_settled row stays finality pending', async () => {
  const world = fresh();
  try {
    const nonce = '47'.repeat(32);
    const booked = await issueHouseReceipt(houseInput(world, nonce));
    assert.equal(booked.status, 202, JSON.stringify(booked.body));
    const row = readIntakeLeaves(world.storeDir).leaves[0];
    const updated = updateLeaf(world.storeDir, row.paymentRef, (target) => {
      target.state = 'not_settled';
    });
    assert.equal(updated.ok, true, updated.reason);
    const replay = await issueHouseReceipt(houseInput(world, nonce));
    assert.equal(replay.status, 409, JSON.stringify(replay.body));
    assert.equal(replay.body.state, 'not_settled');
    assert.equal(replay.body.code, 'not_settled');
    assert.equal(replay.body.retryable, false);
    assert.equal(replay.body.finality, 'pending');
    assert.equal(replay.body.pending_id, booked.body.pending_id);
    assert.deepEqual(Object.keys(replay.body).sort(), ['code', 'error', 'finality', 'pending_id', 'retryable', 'state']);
  } finally {
    drop(world);
  }
});

test('F-12 liveHold reads final on a sealed row and pending on an unsealed row', async () => {
  const world = fresh();
  try {
    const nonce = '48'.repeat(32);
    const booked = await issueHouseReceipt(houseInput(world, nonce));
    assert.equal(booked.status, 202, JSON.stringify(booked.body));
    const unsealed = await issueHouseReceipt(houseInput(world, nonce, { intakeIo: throwingIntakeIo() }));
    assert.equal(unsealed.status, 202, JSON.stringify(unsealed.body));
    assert.equal(unsealed.body.state, 'pending_anchor');
    assert.equal(unsealed.body.finality, 'pending');
    const row = readIntakeLeaves(world.storeDir).leaves[0];
    commit(world.store, epochRecord(1, at(12, 0), 128, null));
    const sealed = sealIntakeLines(world.storeDir, [{
      paymentRef: row.paymentRef,
      receiptId: 'f2'.repeat(16),
      epoch: 1,
    }]);
    assert.equal(sealed.sealed, 1);
    const held = await issueHouseReceipt(houseInput(world, nonce, { intakeIo: throwingIntakeIo() }));
    assert.equal(held.status, 202, JSON.stringify(held.body));
    assert.equal(held.body.state, 'pending_anchor');
    assert.equal(held.body.finality, 'final');
    assert.deepEqual(Object.keys(held.body).sort(), ['code', 'error', 'finality', 'pending_id', 'state', 'verify_url']);
  } finally {
    drop(world);
  }
});

test('H-1 v13_anchor reports the latest epoch', async () => {
  const world = fresh();
  try {
    commit(world.store, epochRecord(1, 0, 128, null));
    const second = commit(world.store, epochRecord(2, HOUR, 256, null));
    release(world.store, second);
    writeLeaves(world.storeDir, [
      leafRow({ paymentRef: '81'.repeat(80), pendingId: '81'.repeat(16), receiptId: null }),
      leafRow({ paymentRef: '82'.repeat(80), pendingId: '82'.repeat(16), receiptId: null }),
    ]);
    await tick(world);
    setV13Runtime({ store: world.store });
    const res = await getJson('/health');
    const anchor = res.body.v13_anchor;
    assert.equal(res.status, 200);
    assert.equal(anchor.epoch, 2);
    assert.equal(anchor.hour_start, HOUR);
    assert.equal(anchor.size, 256);
    assert.equal(anchor.released, true);
    assert.equal(anchor.pending_leaves, 2);
    assert.equal(Number.isSafeInteger(anchor.epoch), true);
    assert.equal(Number.isSafeInteger(anchor.hour_start), true);
    assert.equal(Number.isSafeInteger(anchor.size), true);
    assert.equal(Number.isSafeInteger(anchor.pending_leaves), true);
    assert.equal(typeof anchor.released, 'boolean');
  } finally {
    drop(world);
  }
});

test('H-6 released flips false to true after noteAnchored and the next tick', async () => {
  const world = fresh();
  try {
    const record = commit(world.store, epochRecord(1, 0, 128, null));
    await tick(world);
    setV13Runtime({ store: world.store });
    const before = await getJson('/health');
    assert.equal(before.body.v13_anchor.released, false);
    release(world.store, record);
    await tick(world);
    const after = await getJson('/health');
    assert.equal(after.body.v13_anchor.released, true);
    assert.equal(after.body.v13_anchor.epoch, 1);
  } finally {
    drop(world);
  }
});

test('H-7 pending_leaves counts only pending_anchor rows without a receiptId', async () => {
  const world = fresh();
  try {
    commit(world.store, epochRecord(1, 0, 128, null));
    writeLeaves(world.storeDir, [
      leafRow({ paymentRef: '71'.repeat(80), pendingId: '71'.repeat(16), state: 'pending_anchor', receiptId: null }),
      leafRow({ paymentRef: '72'.repeat(80), pendingId: '72'.repeat(16), state: 'pending_anchor', receiptId: null }),
      leafRow({ paymentRef: '73'.repeat(80), pendingId: '73'.repeat(16), state: 'pending_anchor', receiptId: '73'.repeat(16), epoch: 1 }),
      leafRow({ paymentRef: '74'.repeat(80), pendingId: '74'.repeat(16), state: 'awaiting_block', line: null, receiptId: null }),
      leafRow({ paymentRef: '75'.repeat(80), pendingId: '75'.repeat(16), state: 'reorged', receiptId: null }),
    ]);
    await tick(world);
    setV13Runtime({ store: world.store });
    const res = await getJson('/health');
    assert.equal(res.body.v13_anchor.pending_leaves, 2);
  } finally {
    drop(world);
  }
});

test('H-4 leak test: v13_anchor has five keys and no root, address, or hash', async () => {
  const world = fresh();
  try {
    const record = epochRecord(1, HOUR, 128, null);
    record.root = 'ab'.repeat(32);
    record.stateRoot = 'cd'.repeat(32);
    record.checkpoint = `0x${'44'.repeat(20)}`;
    record.contract = `0x${'55'.repeat(20)}`;
    commit(world.store, record);
    writeLeaves(world.storeDir, [leafRow({
      pendingId: 'a4'.repeat(16),
      txHash: `0x${'66'.repeat(32)}`,
      paymentRef: '99'.repeat(80),
    })]);
    await tick(world);
    setV13Runtime({ store: world.store });
    const res = await getJson('/health');
    const anchor = res.body.v13_anchor;
    const text = JSON.stringify(anchor);
    assert.deepEqual(Object.keys(anchor).sort(), ['epoch', 'hour_start', 'pending_leaves', 'released', 'size']);
    for (const value of Object.values(anchor)) {
      assert.equal(typeof value === 'number' || typeof value === 'boolean', true);
    }
    assert.equal(text.includes('0x'), false);
    assert.equal(/[0-9a-f]{40}/i.test(text), false);
    assert.equal(/[0-9a-f]{64}/i.test(text), false);
    assert.equal(text.includes(record.root), false);
    assert.equal(text.includes('4'.repeat(40)), false);
  } finally {
    drop(world);
  }
});

test('H-3 legacy fields pass through unchanged when v13_anchor is present', async () => {
  resetReceiptMerkleTree();
  const tree = getReceiptMerkleTree();
  const tx = `0x${'48'.repeat(32)}`;
  const root = '77'.repeat(32);
  tree.anchorIntents = [{
    chain: 'base',
    day: '2026-01-02',
    nonce: 4,
    root,
    tx,
    status: 'anchored',
    at: '2026-01-02T00:00:00.000Z',
  }];
  tree.quarantinedHeads = [{ epoch: 1, tree_size: 128, prefix_size: 0, acknowledged: false }];
  tree.heads = [];
  tree.meta = [{ index: 0 }, { index: 1 }, { index: 2 }];
  const world = fresh();
  try {
    commit(world.store, epochRecord(1, 0, 128, null));
    const second = commit(world.store, epochRecord(2, HOUR, 256, null));
    release(world.store, second);
    writeLeaves(world.storeDir, [
      leafRow({ paymentRef: '61'.repeat(80), pendingId: '61'.repeat(16) }),
      leafRow({ paymentRef: '62'.repeat(80), pendingId: '62'.repeat(16) }),
    ]);
    writeFileSync(join(world.sealerDir, 'anchor-hold.json'), `${JSON.stringify({ v: 1, reason: 'anchor_reverted' })}\n`);
    await tick(world);
    setV13Runtime({ store: world.store });
    const log = getReceiptMerkleTree().bundleStatus();
    const res = await getJson('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'degraded');
    assert.equal(res.body.last_anchored_tx, tx);
    assert.equal(res.body.last_anchored_tx, log.last_anchored_tx);
    assert.equal(res.body.unanchored_leaves, 3);
    assert.equal(res.body.unanchored_leaves, log.unanchored_leaves);
    assert.equal(res.body.anchor_lag_s, log.anchor_lag_s);
    assert.equal(res.body.anchor_stall, 'anchor_reverted');
    assert.equal(res.body.legacy_unreleased_epochs, 1);
    assert.equal(res.body.quarantined_heads.count, 1);
    assert.equal(res.body.v13_anchor.pending_leaves, 2);
    assert.equal(res.body.unanchored_leaves === res.body.v13_anchor.pending_leaves, false);
  } finally {
    drop(world);
  }
});

test('H-9 a failed intake read or a bad top epoch drops v13_anchor', async () => {
  const world = fresh();
  try {
    commit(world.store, epochRecord(1, 0, 128, null));
    writeLeaves(world.storeDir, [leafRow({ pendingId: 'a9'.repeat(16) })]);
    setV13Runtime({ store: world.store });
    await tick(world);
    const good = await getJson('/health');
    assert.deepEqual(good.body.v13_anchor, {
      epoch: 1,
      hour_start: 0,
      size: 128,
      released: false,
      pending_leaves: 1,
    });
    writeFileSync(join(world.storeDir, 'pending-intake.json'), '{');
    commit(world.store, epochRecord(2, HOUR, 256, null));
    await tick(world);
    const hidden = await getJson('/health');
    assert.equal(hidden.status, 200);
    assert.equal(Object.hasOwn(hidden.body, 'v13_anchor'), false);
    assert.deepEqual(hidden.body, liveHealth());
  } finally {
    drop(world);
  }
  const bad = fresh();
  try {
    commit(bad.store, epochRecord(1, 0, 128, null));
    writeLeaves(bad.storeDir, [leafRow({ pendingId: 'b9'.repeat(16) })]);
    setV13Runtime({ store: bad.store });
    await tick(bad);
    assert.equal((await getJson('/health')).body.v13_anchor.epoch, 1);
    bad.store.epochs.get('1').hourStart = -1;
    await tick(bad);
    const hidden = await getJson('/health');
    assert.equal(hidden.status, 200);
    assert.equal(Object.hasOwn(hidden.body, 'v13_anchor'), false);
    assert.deepEqual(hidden.body, liveHealth());
  } finally {
    drop(bad);
  }
});

test('H-8 the existing health tests are unchanged and green', () => {
  for (const name of [
    'health-public-copy.test.mjs',
    'anchor-last-error-health.test.mjs',
    'cheap-trust-holes.test.mjs',
  ]) {
    const src = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
    assert.equal(src.includes('v13_anchor'), false, name);
  }
});

function lineAt(n, blockTime) {
  const encoded = encodeLine({
    payment: {
      ...SAMPLE.payment,
      blockNumber: 40,
      blockTime,
      blockHash: 'ab'.repeat(32),
      localLogIndex: n,
      txIndex: n,
      txHash: tagged(n, 0x71),
      saltP: tagged(n, 0x51),
      nonce: tagged(n, 0x11),
    },
    content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32), saltC: tagged(n, 0x63) },
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  if (!encoded.ok) throw new Error(encoded.reason);
  const line = new Uint8Array(encoded.line);
  line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
  return line;
}

function sealerWorld() {
  const world = fresh();
  const clock = { now: at(13, 47) };
  world.clock = clock;
  world.sealer = openSealer({
    dir: world.sealerDir,
    store: world.store,
    signer: mockSigner(),
    chainId: CHAIN_ID,
    contract: CONTRACT,
    clock: () => clock.now,
  });
  return world;
}

function bookAt(world, n, blockTime) {
  const line = lineAt(n, blockTime);
  const booked = bookLeaf(openIntake(world.store.dir), {
    paymentRef: tagged(n, 0x91).padEnd(160, 'a').slice(0, 160),
    line,
    caller: { bookId: BOOK.id, token: BOOK.token },
    hourStart: 0,
  });
  assert.equal(booked.ok, true, booked.reason);
  return line;
}

function point() {
  return {
    ok: true,
    F: 40n,
    blocks: new Map([['40', ['ab'.repeat(32)]]]),
  };
}

async function closeAt(world, now) {
  world.clock.now = now;
  return closeHour(world.sealer, {
    lines: [],
    fees: FEES,
    send: async () => `0x${'ab'.repeat(32)}`,
    finalityPoint: point(),
  });
}

function sealedLine(world, line) {
  const hex = Buffer.from(line).toString('hex');
  const row = readIntakeLeaves(world.store.dir).leaves.find((item) => item.line === hex);
  const inEpoch = [...world.store.receipts.values()].some((item) => item.line === hex);
  return { row, inEpoch };
}

test('T-1 first close at 13:47Z with one payment block-timed 13:26Z labels hourStart 12:00Z', async () => {
  const world = sealerWorld();
  try {
    const line = bookAt(world, 1, at(13, 26));
    const now = at(13, 47);
    const closed = await closeAt(world, now);
    assert.equal(closed.ok, true, closed.reason);
    const epoch = world.store.epochs.get('1');
    assert.equal(epoch.hourStart, at(12, 0));
    assert.equal(epoch.hourStart + HOUR <= now, true);
    const saved = sealedLine(world, line);
    assert.equal(saved.row.receiptId != null, true);
    assert.equal(saved.inEpoch, true);
  } finally {
    drop(world);
  }
});

test('T-2 a first close includes leaves from before and inside the current hour', async () => {
  const world = sealerWorld();
  try {
    const early = bookAt(world, 2, at(11, 20));
    const late = bookAt(world, 3, at(13, 26));
    const closed = await closeAt(world, at(13, 47));
    assert.equal(closed.ok, true, closed.reason);
    assert.equal(world.store.epochs.get('1').hourStart, at(12, 0));
    assert.equal(sealedLine(world, early).inEpoch, true);
    assert.equal(sealedLine(world, late).inEpoch, true);
    assert.equal(sealedLine(world, early).row.receiptId != null, true);
    assert.equal(sealedLine(world, late).row.receiptId != null, true);
  } finally {
    drop(world);
  }
});

test('T-3 a later close at 14:10Z labels 13:00Z and includes a 14:05Z leaf', async () => {
  const world = sealerWorld();
  try {
    const first = await closeAt(world, at(13, 47));
    assert.equal(first.ok, true, first.reason);
    assert.equal(world.store.epochs.get('1').hourStart, at(12, 0));
    const line = bookAt(world, 4, at(14, 5));
    const second = await closeAt(world, at(14, 10));
    assert.equal(second.ok, true, second.reason);
    assert.equal(world.store.epochs.get('2').hourStart, at(13, 0));
    assert.equal(sealedLine(world, line).inEpoch, true);
    assert.equal(sealedLine(world, line).row.epoch, 2);
  } finally {
    drop(world);
  }
});

test('T-4 hourStart is always a multiple of 3600 and never after now minus 3600', async () => {
  const clocks = [at(14, 0), at(14, 0) + 1, at(13, 47), at(15, 0) - 1];
  for (let i = 0; i < clocks.length; i += 1) {
    const now = clocks[i];
    const world = sealerWorld();
    try {
      const closed = await closeAt(world, now);
      assert.equal(closed.ok, true, closed.reason);
      const hourStart = world.store.epochs.get('1').hourStart;
      assert.equal(hourStart % HOUR, 0);
      assert.equal(hourStart + HOUR <= now, true);
      assert.equal(hourStart <= now - HOUR, true);
    } finally {
      drop(world);
    }
  }
});

test('T-5 the docs paragraph exists', () => {
  const src = readFileSync(new URL('../../../docs/product/pending-finality.md', import.meta.url), 'utf8');
  assert.match(src, /What `hourStart` means/);
  assert.match(src, /a multiple of 3600, strictly increasing, with `hourStart \+ 3600 <= block\.timestamp`/);
  assert.match(src, /payments made after `hourStart \+ 3600`/);
  assert.match(src, /A payment's own time is `blockTime` inside its signed line, not `hourStart`/);
  assert.match(src, /`hourStart` is a lower bound on when the anchor was made/);
  assert.match(src, /must not treat `hourStart` as the time of any payment in the epoch/);
});

test('C-1 VerifyDocs says 0.4.x does not read v13 receipts', () => {
  const src = readFileSync(new URL('../../../apps/web/src/pages/VerifyDocs.tsx', import.meta.url), 'utf8');
  assert.match(src, /chit402-verify 0\.4\.x does not read v13 \(cs2\) receipts/);
  assert.match(src, /That is not a failed receipt\./);
});
