/**
 * Base awaiting_block sweep, parked stall, and additive GET stage.
 * Offline. Loopback fixtures only. No production host.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bytesToBig } from '../../../packages/cs2-core/ecdsa/bytes.js';
import { SECP256K1 } from '../../../packages/cs2-core/ecdsa/index.js';
import { publicPoint, signRawDigest } from '../../../packages/cs2-core/ecdsa/sign.js';
import { openStore, noteAnchored } from '../../chit-store/store.js';
import { readIntakeLeaves, tokenHashHex, updateLeaf } from '../../chit-store/intake.js';
import { MAINNET_CHECKPOINT } from '../../chit-sealer/mainnet-pin.js';
import { guardKmsClient } from '../../chit-sealer/anchor-mainnet.js';
import { createCheckpointSigner } from '../../chit-sealer/kms-secp256k1.js';
import { startLagRpc, routeLagFetch } from '../../chit-sealer/test/helpers/lag-rpc.mjs';
import { anchorStallStatus, parkedStallSec, startV13AnchorScheduler, stopV13AnchorScheduler } from '../src/v13-anchor-scheduler.js';
import { publicHealthBody } from '../src/public-metrics.js';
import {
  issueHouseReceipt,
  readHouse,
  resetHouseState,
  resumeAwaitingHouse,
  serveHousePending,
  setV13Runtime,
} from '../src/v13-issue.js';
import { ChallengeStore } from '../src/x402-adapter.js';
import { normalizePaymentRef } from '../src/payment-ref.js';
import {
  baseSweepIntervalMs,
  startBaseAwaitingSweep,
  stopBaseAwaitingSweep,
  sweepBaseAwaiting,
} from '../src/x402-settle.js';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';

const CAP = '100000000000';
const USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const FROM = '11'.repeat(20);
const TO = '22'.repeat(20);
const PRIMARY = 'http://primary.example.test/rpc';
const SECONDARY = 'http://secondary.example.org/rpc';
const TRANSFER = ethers.id('Transfer(address,address,uint256)');

function flags(extra = {}) {
  return {
    NODE_ENV: 'test',
    CHIT_V13_ISSUANCE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_STORE: 'true',
    CHIT_V13_ANCHOR_SCHEDULER: 'true',
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-2',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: CAP,
    CHIT_SEALER_CLOSE_MARGIN_SEC: '0',
    CHIT_SEALER_STUCK_MS: '600000',
    CHIT_SEALER_RPC_URL: PRIMARY,
    CHIT_SEALER_RPC_URL_2: SECONDARY,
    ...extra,
  };
}

function mockKms() {
  const d = 0xA11CEn;
  const pub = publicPoint(d, SECP256K1);
  return {
    async send(command) {
      if (command?.name === 'GetPublicKey') {
        const jwk = {
          kty: 'EC', crv: 'secp256k1',
          x: Buffer.from(pub.subarray(1, 33)).toString('base64url'),
          y: Buffer.from(pub.subarray(33)).toString('base64url'),
        };
        const { createPublicKey: pubKey } = await import('node:crypto');
        return {
          KeySpec: 'ECC_SECG_P256K1',
          KeyUsage: 'SIGN_VERIFY',
          SigningAlgorithms: ['ECDSA_SHA_256'],
          PublicKey: pubKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' }),
        };
      }
      const digest = new Uint8Array(command.input.Message);
      let k = (bytesToBig(digest) % (SECP256K1.order - 3n)) + 2n;
      let sig;
      for (let i = 0; i < 8; i += 1) {
        try { sig = signRawDigest(digest, d, k, SECP256K1); break; } catch (err) {
          if (err.code !== 'bad_nonce') throw err;
          k += 1n;
        }
      }
      return { Signature: sig.der };
    },
  };
}

function world() {
  const root = mkdtempSync(join(tmpdir(), 'base-sweep-'));
  const book = {
    id: 'aa'.repeat(32),
    token: 'test-house-token-1',
    bookPk: new Uint8Array(32).fill(7),
    wallets: [`0x${FROM}`],
  };
  const store = openStore(join(root, 'store'), { books: [book] });
  const sealerDir = join(root, 'sealer');
  mkdirSync(sealerDir, { mode: 0o700 });
  chmodSync(sealerDir, 0o700);
  chmodSync(store.dir, 0o700);
  mkdirSync(join(root, 'bind'), { recursive: true });
  return {
    root,
    store,
    sealerDir,
    bind: join(root, 'bind'),
    book,
    caller: { bookId: book.id, token: book.token },
  };
}

function paymentOf(nonce, value = '2000') {
  return {
    chainId: 8453,
    token: USDC,
    from: FROM,
    to: TO,
    authorizer: FROM,
    value,
    method: 1,
    nonce,
  };
}

function transferLogs(value = '2000') {
  return [{
    address: `0x${USDC}`,
    topics: [
      TRANSFER,
      ethers.zeroPadValue(`0x${FROM}`, 32),
      ethers.zeroPadValue(`0x${TO}`, 32),
    ],
    data: ethers.toBeHex(BigInt(value), 32),
  }];
}

function leafOf(box) {
  const loaded = readIntakeLeaves(box.store.dir);
  assert.equal(loaded.ok, true);
  return loaded.leaves;
}

async function park(box, nonce, txHash, extra = {}) {
  const out = await issueHouseReceipt({
    env: flags(),
    dir: box.bind,
    store: box.store,
    caller: box.caller,
    client: mockKms(),
    send: async () => '0x1',
    paymentHash: extra.paymentHash || null,
    intakeIo: extra.intakeIo,
    payment: paymentOf(nonce, extra.value),
    observation: {
      blockNumber: extra.blockNumber ?? 10,
      blockHash: extra.blockHash ?? null,
      blockTime: extra.blockTime ?? null,
      txIndex: null,
      localLogIndex: extra.localLogIndex ?? 0,
      txHash,
    },
  });
  assert.equal(out.status, 202, JSON.stringify(out.body));
  return out;
}

function rememberChallenge(challenges, nonce, txHash, value = '2000', overrides = {}) {
  const id = `chal-${nonce.slice(0, 8)}`;
  challenges.put(id, {
    state: 'issued',
    asset: USDC,
    network: 'eip155:8453',
    amount: value,
    payTo: `0x${TO}`,
    expiresAt: Date.now() + 60_000,
  });
  challenges.markSpent(id, {
    txRef: `0x${txHash}`,
    amount: overrides.amount || value,
    payTo: `0x${TO}`,
    chainId: overrides.chainId === undefined ? 8453 : overrides.chainId,
    authNonce: overrides.authNonce || nonce,
    token: overrides.token || USDC,
    authorizer: overrides.authorizer || FROM,
  });
  const ref = normalizePaymentRef('eip155:8453', `0x${txHash}`);
  if (ref.ok) challenges.markTxSpent(ref.key, { nonce: id });
}

function putBoth(left, right, txHash, blockNumber, status = '0x1', value = '2000') {
  const input = {
    txHash: `0x${txHash}`,
    blockNumber,
    status,
    transactionIndex: '0x0',
    logs: transferLogs(value),
  };
  left.putReceipt(input);
  right.putReceipt(input);
}

function runtime(box) {
  setV13Runtime({
    store: box.store,
    dir: box.bind,
    caller: box.caller,
    client: mockKms(),
    send: async () => '0x1',
  });
}

function sweepOpts(box, left, right, extra = {}) {
  return {
    env: extra.env || flags(),
    urls: [PRIMARY, SECONDARY],
    fetchImpl: extra.fetchImpl || routeLagFetch(left, right),
    store: extra.store,
    intervalMs: extra.intervalMs ?? 5000,
    timeoutMs: extra.timeoutMs ?? 1000,
    now: extra.now,
    beforeBook: extra.beforeBook,
    intakeIo: extra.intakeIo,
    baseUrl: 'http://127.0.0.1:9',
  };
}

async function signer() {
  const d = 0xA11CEn;
  const pub = publicPoint(d, SECP256K1);
  const { ethereumAddress } = await import('../../../packages/cs2-core/ecdsa/index.js');
  const address = ethereumAddress(pub);
  const client = mockKms();
  const real = await createCheckpointSigner({
    client: guardKmsClient(client, { address }),
    env: {
      CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/DUMMY_KEY_CANARY',
      CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
      CHIT_CHECKPOINT_ADDRESS: address,
      CHIT_CHECKPOINT_MAX_FEE_PER_GAS: CAP,
    },
  });
  return {
    client,
    signer: {
      kind: real.kind,
      address: MAINNET_CHECKPOINT.toLowerCase(),
      feeCeiling: CAP,
      signDigest: (digest, opts) => real.signDigest(digest, opts),
      signEip1559: (tx, opts) => real.signEip1559(tx, opts),
    },
  };
}

function finish() {
  stopBaseAwaitingSweep();
  setV13Runtime(null);
  resetHouseState();
}

test('SW-1 parked at settle, sweep promotes, scheduler closes the hour, anchor lands, no replay', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'sw1' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'sw1' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw1').digest('hex');
  const txHash = createHash('sha256').update('sw1-tx').digest('hex');
  const header = 'sw1-holder';
  const paymentHash = createHash('sha256').update(header, 'utf8').digest('hex');
  const clock = { now: 10_800 };
  try {
    const parked = await park(box, nonce, txHash, { paymentHash, blockNumber: 1000 });
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    assert.equal(leafOf(box)[0].line, null);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const started = startBaseAwaitingSweep(challenges, sweepOpts(box, left, right, { store: challenges }));
    assert.equal(started.started, true);
    await started.first;
    const booked = leafOf(box);
    assert.equal(booked.length, 1);
    assert.equal(booked[0].state, 'pending_anchor');
    assert.equal(typeof booked[0].line, 'string');
    assert.equal(booked[0].pendingId, parked.body.pending_id);
    stopBaseAwaitingSweep();
    const who = await signer();
    const handle = await startV13AnchorScheduler({
      env: flags({ CHIT_V13_SEALER_DIR: box.sealerDir }),
      clock: () => clock.now,
      runtime: { store: box.store, client: who.client },
      deps: { testInjection: true, signer: who.signer, fetch: routeLagFetch(left, right), timeoutMs: 1000 },
    });
    const sealed = await handle.tick();
    assert.equal(sealed.ok, true, sealed.reason);
    assert.equal(left.sends.length, 1);
    const epoch = box.store.epochs.get('1');
    assert.ok(epoch);
    const noted = noteAnchored(box.store, {
      finalized: true,
      epoch: epoch.epoch,
      hourStart: epoch.hourStart,
      size: epoch.size,
      root: epoch.root,
      stateRoot: epoch.stateRoot,
      chainId: epoch.chainId,
      contract: epoch.contract,
      from: epoch.checkpoint,
    });
    assert.equal(noted.released, true, JSON.stringify(noted));
    const page = serveHousePending({ receiptId: parked.body.pending_id, paymentHeader: header });
    assert.equal(page.status, 200);
    assert.equal(page.body.v, 13);
    assert.equal(page.body.stage, undefined);
    await stopV13AnchorScheduler();
  } finally {
    await stopV13AnchorScheduler();
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-2 sweep and replay race on one row: one line, one receipt', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw2' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw2' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw2').digest('hex');
  const txHash = createHash('sha256').update('sw2-tx').digest('hex');
  let bodyWrites = 0;
  let inside = 0;
  let maxInside = 0;
  const intakeIo = {
    ...fs,
    writeSync(...args) {
      const buf = args[1];
      if (Buffer.isBuffer(buf) && buf.includes(Buffer.from('{"v":1'))) bodyWrites += 1;
      return fs.writeSync(...args);
    },
  };
  const beforeBook = async () => {
    inside += 1;
    if (inside > maxInside) maxInside = inside;
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    inside -= 1;
  };
  try {
    await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    runtime(box);
    bodyWrites = 0;
    const observation = {
      blockNumber: 10,
      blockHash: left.hashOf(10).slice(2),
      blockTime: 1_700_000_010,
      txIndex: 0,
      localLogIndex: 0,
      txHash,
      hourStart: 1_700_000_010 - (1_700_000_010 % 3600),
    };
    const header = Buffer.from(JSON.stringify({
      payload: {
        authorization: {
          from: `0x${FROM}`,
          to: `0x${TO}`,
          nonce: `0x${nonce}`,
          value: '2000',
        },
      },
    })).toString('base64');
    const row = leafOf(box)[0];
    const replay = () => resumeAwaitingHouse({
      row,
      observation,
      paymentHeader: header,
      challenge: { asset: USDC, payTo: `0x${TO}`, amount: '2000' },
      baseUrl: 'http://127.0.0.1:9',
      beforeBook,
      intakeIo,
      env: flags(),
    });
    const swept = sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges, beforeBook, intakeIo,
    }));
    const [replayed, sweepResult] = await Promise.all([replay(), swept]);
    assert.equal(maxInside, 1);
    assert.equal(bodyWrites, 1);
    assert.equal(sweepResult.promoted >= 0, true);
    assert.equal(replayed.status, 202);
    const after = leafOf(box);
    assert.equal(after.length, 1);
    assert.equal(typeof after[0].line, 'string');
    const line = after[0].line;
    const again = await replay();
    assert.equal(again.status, 202);
    assert.equal(again.body.pending_id, after[0].pendingId);
    assert.equal(leafOf(box).length, 1);
    assert.equal(leafOf(box)[0].line, line);
    assert.equal(bodyWrites, 1);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-3 two concurrent sweep passes: one booking', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw3' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw3' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw3').digest('hex');
  const txHash = createHash('sha256').update('sw3-tx').digest('hex');
  let bodyWrites = 0;
  let inside = 0;
  let maxInside = 0;
  const intakeIo = {
    ...fs,
    writeSync(...args) {
      const buf = args[1];
      if (Buffer.isBuffer(buf) && buf.includes(Buffer.from('{"v":1'))) bodyWrites += 1;
      return fs.writeSync(...args);
    },
  };
  const beforeBook = async () => {
    inside += 1;
    if (inside > maxInside) maxInside = inside;
    await new Promise((resolve) => { setImmediate(resolve); });
    inside -= 1;
  };
  try {
    await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    runtime(box);
    bodyWrites = 0;
    const opts = sweepOpts(box, left, right, { store: challenges, beforeBook, intakeIo });
    await Promise.all([sweepBaseAwaiting(opts), sweepBaseAwaiting(opts)]);
    assert.equal(maxInside, 1);
    assert.equal(bodyWrites, 1);
    const rows = leafOf(box);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'pending_anchor');
    assert.equal(typeof rows[0].line, 'string');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-4 rpc disagreement keeps the row parked, no refund', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw4' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw4' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw4').digest('hex');
  const txHash = createHash('sha256').update('sw4-tx').digest('hex');
  const clock = { now: 0 };
  try {
    await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash);
    left.putReceipt({
      txHash: `0x${txHash}`, blockNumber: 10, status: '0x1', transactionIndex: '0x0', logs: transferLogs(),
    });
    right.putReceipt({
      txHash: `0x${txHash}`, blockNumber: 10, status: '0x1', transactionIndex: '0x7', logs: transferLogs(),
    });
    runtime(box);
    const first = await sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges, now: () => clock.now, intervalMs: 5000,
    }));
    assert.equal(first.promoted, 0);
    const parked = leafOf(box)[0];
    assert.equal(parked.state, 'awaiting_block');
    assert.equal(parked.line, null);
    assert.equal(leafOf(box).some((row) => row.state === 'refund_owed'), false);
    assert.equal(leafOf(box).some((row) => row.state === 'not_settled'), false);
    clock.now = 5000;
    const agreed = routeLagFetch(left, left);
    const second = await sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges, fetchImpl: agreed, now: () => clock.now, intervalMs: 5000,
    }));
    assert.equal(second.promoted, 1);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
    assert.equal(typeof leafOf(box)[0].line, 'string');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-5 rpc unavailable or timeout keeps the row parked, backoff doubles, later pass promotes', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw5' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw5' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw5').digest('hex');
  const txHash = createHash('sha256').update('sw5-tx').digest('hex');
  const clock = { now: 0 };
  let calls = 0;
  let fail = true;
  const fetchImpl = (url, opts) => {
    calls += 1;
    if (fail) return Promise.reject(new Error('down'));
    return routeLagFetch(left, right)(url, opts);
  };
  try {
    await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    runtime(box);
    const run = () => sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges, fetchImpl, now: () => clock.now, intervalMs: 5000,
    }));
    await run();
    assert.equal(calls > 0, true);
    const afterFirst = calls;
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    clock.now = 1000;
    await run();
    assert.equal(calls, afterFirst);
    clock.now = 5000;
    await run();
    assert.equal(calls > afterFirst, true);
    const afterSecond = calls;
    clock.now = 14_999;
    await run();
    assert.equal(calls, afterSecond);
    fail = false;
    clock.now = 15_000;
    const promoted = await run();
    assert.equal(promoted.promoted, 1);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
    assert.equal(leafOf(box).some((row) => row.state === 'refund_owed' || row.state === 'not_settled'), false);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-6 receipt status 0 or missing keeps the row parked', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw6' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw6' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw6').digest('hex');
  const txHash = createHash('sha256').update('sw6-tx').digest('hex');
  const missingNonce = createHash('sha256').update('sw6b').digest('hex');
  const missingTx = createHash('sha256').update('sw6b-tx').digest('hex');
  const clock = { now: 0 };
  try {
    await park(box, nonce, txHash);
    await park(box, missingNonce, missingTx);
    rememberChallenge(challenges, nonce, txHash);
    rememberChallenge(challenges, missingNonce, missingTx);
    putBoth(left, right, txHash, 10, '0x0');
    runtime(box);
    const opts = () => sweepOpts(box, left, right, { store: challenges, now: () => clock.now, intervalMs: 5000 });
    const failed = await sweepBaseAwaiting(opts());
    assert.equal(failed.promoted, 0);
    assert.equal(leafOf(box).every((row) => row.state === 'awaiting_block' && row.line == null), true);
    assert.equal(leafOf(box).some((row) => row.state === 'refund_owed'), false);
    clock.now = 5000;
    left.dropReceipt(`0x${txHash}`);
    right.dropReceipt(`0x${txHash}`);
    putBoth(left, right, txHash, 10, '0x1');
    const later = await sweepBaseAwaiting(opts());
    assert.equal(later.promoted, 1);
    const booked = leafOf(box).find((row) => row.txHash === txHash);
    const still = leafOf(box).find((row) => row.txHash === missingTx);
    assert.equal(booked.state, 'pending_anchor');
    assert.equal(still.state, 'awaiting_block');
    assert.equal(still.line, null);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-7 reorged settle block: promoted row becomes reorged, GET says reorged', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'sw7' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'sw7' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw7').digest('hex');
  const txHash = createHash('sha256').update('sw7-tx').digest('hex');
  const otherNonce = createHash('sha256').update('sw7b').digest('hex');
  const otherTx = createHash('sha256').update('sw7b-tx').digest('hex');
  const clock = { now: 10_800 };
  const sweepClock = { now: 0 };
  try {
    const parked = await park(box, nonce, txHash, { blockNumber: 1000 });
    await park(box, otherNonce, otherTx, { blockNumber: 1000 });
    rememberChallenge(challenges, nonce, txHash);
    rememberChallenge(challenges, otherNonce, otherTx);
    putBoth(left, right, txHash, 1000);
    putBoth(left, right, otherTx, 1000);
    runtime(box);
    const agreed = await sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges,
      now: () => sweepClock.now,
      fetchImpl: (url, opts) => {
        const body = JSON.parse(opts.body);
        const tx = String(body.params && body.params[0] || '');
        if (body.method === 'eth_getTransactionReceipt' && tx.toLowerCase() === `0x${otherTx}`) {
          return Promise.resolve({ ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: null }) });
        }
        return routeLagFetch(left, right)(url, opts);
      },
    }));
    assert.equal(agreed.promoted, 1);
    left.dropReceipt(`0x${txHash}`);
    right.dropReceipt(`0x${txHash}`);
    right.reorg(1000);
    sweepClock.now = 60_000;
    const disagreed = await sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges, now: () => sweepClock.now,
    }));
    assert.equal(disagreed.promoted, 0);
    const rows = leafOf(box);
    const kept = rows.find((row) => row.pendingId !== parked.body.pending_id);
    const moved = rows.find((row) => row.pendingId === parked.body.pending_id);
    assert.equal(kept.state, 'awaiting_block');
    assert.equal(kept.line, null);
    assert.equal(moved.state, 'pending_anchor');
    left.reorg(1000);
    const who = await signer();
    const handle = await startV13AnchorScheduler({
      env: flags({ CHIT_V13_SEALER_DIR: box.sealerDir }),
      clock: () => clock.now,
      runtime: { store: box.store, client: who.client },
      deps: { testInjection: true, signer: who.signer, fetch: routeLagFetch(left, right), timeoutMs: 1000 },
    });
    await handle.tick();
    const reorged = leafOf(box).find((row) => row.pendingId === parked.body.pending_id);
    assert.equal(reorged.state, 'reorged');
    const page = serveHousePending({ receiptId: parked.body.pending_id });
    assert.equal(page.status, 202);
    assert.equal(JSON.stringify(page.body), JSON.stringify({
      state: 'reorged',
      finality: 'pending',
      pending_id: parked.body.pending_id,
    }));
    assert.equal(page.body.stage, undefined);
    await stopV13AnchorScheduler();
  } finally {
    await stopV13AnchorScheduler();
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-8 payment fields not matching paymentRef: row skipped', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw8' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw8' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw8').digest('hex');
  const txHash = createHash('sha256').update('sw8-tx').digest('hex');
  try {
    await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash, '2000', { authNonce: 'ee'.repeat(32) });
    putBoth(left, right, txHash, 10);
    runtime(box);
    const result = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(result.promoted, 0);
    const rows = leafOf(box);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'awaiting_block');
    assert.equal(rows[0].line, null);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-9 legacy-shaped row (no parkedAt, no extra fields) is promoted', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw9' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw9' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw9').digest('hex');
  const txHash = createHash('sha256').update('sw9-tx').digest('hex');
  try {
    await park(box, nonce, txHash);
    const file = join(box.store.dir, 'pending-intake.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const row = parsed.leaves[0];
    parsed.leaves[0] = {
      paymentRef: row.paymentRef,
      pendingId: row.pendingId,
      bookId: row.bookId,
      tokenHash: row.tokenHash,
      state: row.state,
      finality: row.finality,
      txHash: row.txHash,
      paymentHash: row.paymentHash,
    };
    writeFileSync(file, JSON.stringify(parsed));
    assert.equal(Object.hasOwn(parsed.leaves[0], 'parkedAt'), false);
    assert.equal(parsed.leaves[0].line, undefined);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    runtime(box);
    const result = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(result.promoted, 1);
    const booked = leafOf(box);
    assert.equal(booked.length, 1);
    assert.equal(booked[0].state, 'pending_anchor');
    assert.equal(typeof booked[0].line, 'string');
    assert.equal(booked[0].pendingId, row.pendingId);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-10 owner binding: sweep books for the parking owner; other caller gets not_found on GET', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw10' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw10' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw10').digest('hex');
  const txHash = createHash('sha256').update('sw10-tx').digest('hex');
  try {
    const parked = await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    runtime(box);
    const result = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(result.promoted, 1);
    const row = leafOf(box)[0];
    assert.equal(row.bookId, box.caller.bookId);
    assert.equal(row.tokenHash, tokenHashHex(box.caller.token));
    const other = readHouse({
      dir: box.bind,
      store: box.store,
      storeDir: box.store.dir,
      receiptId: parked.body.pending_id,
      caller: { bookId: 'bb'.repeat(32), token: 'other-house-token' },
    });
    assert.equal(other.status, 404);
    assert.equal(JSON.stringify(other.body), JSON.stringify({ error: 'not_found' }));
    assert.equal(serveHousePending({ receiptId: 'ab'.repeat(16) }), null);
    const owner = readHouse({
      dir: box.bind,
      store: box.store,
      storeDir: box.store.dir,
      receiptId: parked.body.pending_id,
      caller: box.caller,
    });
    assert.equal(owner.status, 202);
    assert.equal(owner.body.pending_id, parked.body.pending_id);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-11 restart: parked row survives reopen and is swept after boot', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw11' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw11' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw11').digest('hex');
  const txHash = createHash('sha256').update('sw11-tx').digest('hex');
  try {
    await park(box, nonce, txHash);
    const file = join(box.store.dir, 'pending-intake.json');
    const text = readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    delete parsed.leaves[0].parkedAt;
    delete parsed.leaves[0].line;
    delete parsed.leaves[0].hourStart;
    writeFileSync(file, JSON.stringify(parsed));
    setV13Runtime(null);
    runtime(box);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    const started = startBaseAwaitingSweep(challenges, sweepOpts(box, left, right, { store: challenges }));
    assert.equal(started.started, true);
    await started.first;
    const rows = leafOf(box);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'pending_anchor');
    assert.equal(typeof rows[0].line, 'string');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-12 interval clamp, backoff cap, row cap, per-call timeout (fake clock)', async () => {
  assert.equal(baseSweepIntervalMs(1), 5000);
  assert.equal(baseSweepIntervalMs(15_000), 15_000);
  assert.equal(baseSweepIntervalMs(999_999), 60_000);
  assert.equal(baseSweepIntervalMs('nope'), 15_000);
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  runtime(box);
  const clampStart = startBaseAwaitingSweep(new ChallengeStore(), {
    env: flags(), intervalMs: 1, urls: [PRIMARY, SECONDARY], fetchImpl: async () => { throw new Error('idle'); },
  });
  assert.equal(clampStart.intervalMs, 5000);
  stopBaseAwaitingSweep();

  const challenges = new ChallengeStore();
  const left = await startLagRpc({ lag: 0, latest: 40, salt: 'sw12' });
  const right = await startLagRpc({ lag: 0, latest: 40, salt: 'sw12' });
  try {
    for (let n = 0; n < 21; n += 1) {
      const nonce = createHash('sha256').update(`sw12-${n}`).digest('hex');
      const txHash = createHash('sha256').update(`sw12-tx-${n}`).digest('hex');
      await park(box, nonce, txHash, { blockNumber: 10 });
      rememberChallenge(challenges, nonce, txHash);
      putBoth(left, right, txHash, 10);
    }
    runtime(box);
    const capped = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(capped.attempted, 20);
    assert.equal(capped.promoted, 20);
    assert.equal(leafOf(box).filter((row) => row.line == null).length, 1);

    stopBaseAwaitingSweep();
    const slowBox = world();
    const slowChallenges = new ChallengeStore();
    const slowNonce = createHash('sha256').update('sw12-slow').digest('hex');
    const slowTx = createHash('sha256').update('sw12-slow-tx').digest('hex');
    await park(slowBox, slowNonce, slowTx);
    rememberChallenge(slowChallenges, slowNonce, slowTx);
    putBoth(left, right, slowTx, 10);
    runtime(slowBox);
    const slowFetch = (url, opts) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(routeLagFetch(left, right)(url, opts));
      }, 200);
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      }
    });
    const hung = await sweepBaseAwaiting(sweepOpts(slowBox, left, right, {
      store: slowChallenges, fetchImpl: slowFetch, timeoutMs: 30,
    }));
    assert.equal(hung.promoted, 0);
    assert.equal(leafOf(slowBox)[0].state, 'awaiting_block');

    stopBaseAwaitingSweep();
    const backBox = world();
    const backChallenges = new ChallengeStore();
    const backNonce = createHash('sha256').update('sw12-back').digest('hex');
    const backTx = createHash('sha256').update('sw12-back-tx').digest('hex');
    await park(backBox, backNonce, backTx);
    rememberChallenge(backChallenges, backNonce, backTx);
    putBoth(left, right, backTx, 10);
    runtime(backBox);
    const clock = { now: 0 };
    let calls = 0;
    const failFetch = () => {
      calls += 1;
      return Promise.reject(new Error('down'));
    };
    const failOpts = () => sweepOpts(backBox, left, right, {
      store: backChallenges, fetchImpl: failFetch, now: () => clock.now, intervalMs: 60_000,
    });
    await sweepBaseAwaiting(failOpts());
    clock.now = 60_000;
    await sweepBaseAwaiting(failOpts());
    clock.now = 180_000;
    await sweepBaseAwaiting(failOpts());
    clock.now = 420_000;
    await sweepBaseAwaiting(failOpts());
    const beforeCap = calls;
    clock.now = 720_000;
    await sweepBaseAwaiting(failOpts());
    assert.equal(calls > beforeCap, true);
    rmSync(slowBox.root, { recursive: true, force: true });
    rmSync(backBox.root, { recursive: true, force: true });
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('SW-13 sweep off when issuance, sealer or store flag is off', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 30, salt: 'sw13' });
  const right = await startLagRpc({ lag: 0, latest: 30, salt: 'sw13' });
  const challenges = new ChallengeStore();
  const nonce = createHash('sha256').update('sw13').digest('hex');
  const txHash = createHash('sha256').update('sw13-tx').digest('hex');
  try {
    await park(box, nonce, txHash);
    rememberChallenge(challenges, nonce, txHash);
    putBoth(left, right, txHash, 10);
    runtime(box);
    const off = [
      { CHIT_V13_ISSUANCE: 'false' },
      { CHIT_V13_MAINNET_SEALER: 'false' },
      { CHIT_V13_STORE: 'false' },
    ];
    for (let i = 0; i < off.length; i += 1) {
      const env = flags(off[i]);
      const started = startBaseAwaitingSweep(challenges, sweepOpts(box, left, right, { store: challenges, env }));
      assert.equal(started.started, false);
      const result = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges, env }));
      assert.equal(result.armed, false);
      assert.equal(result.promoted, 0);
      stopBaseAwaitingSweep();
    }
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    const on = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(on.promoted, 1);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

async function stallBoot(box, clock, envExtra = {}) {
  const who = await signer();
  const left = await startLagRpc({ lag: 0, latest: 5, salt: 'stall' });
  const right = await startLagRpc({ lag: 0, latest: 5, salt: 'stall' });
  const handle = await startV13AnchorScheduler({
    env: flags({ CHIT_V13_SEALER_DIR: box.sealerDir, ...envExtra }),
    clock: () => clock.now,
    runtime: { store: box.store, client: who.client },
    deps: { testInjection: true, signer: who.signer, fetch: routeLagFetch(left, right), timeoutMs: 1000 },
  });
  return { handle, left, right };
}

test('ST-1 parked row past threshold raises anchor_stalled', { timeout: 15000 }, async () => {
  resetHouseState();
  const box = world();
  const nonce = createHash('sha256').update('st1').digest('hex');
  const txHash = createHash('sha256').update('st1-tx').digest('hex');
  let rpc = null;
  try {
    await park(box, nonce, txHash);
    const parkedAt = leafOf(box)[0].parkedAt;
    assert.equal(Number.isSafeInteger(parkedAt), true);
    const clock = { now: parkedAt + parkedStallSec(flags()) + 1 };
    rpc = await stallBoot(box, clock);
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), 'anchor_stalled');
    const health = publicHealthBody({ anchorStall: anchorStallStatus() });
    assert.equal(health.anchor_stall, 'anchor_stalled');
    assert.equal(Object.hasOwn(health, 'stage'), false);
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('ST-2 parked row under threshold does not', { timeout: 15000 }, async () => {
  resetHouseState();
  const box = world();
  const nonce = createHash('sha256').update('st2').digest('hex');
  const txHash = createHash('sha256').update('st2-tx').digest('hex');
  let rpc = null;
  try {
    await park(box, nonce, txHash);
    const parkedAt = leafOf(box)[0].parkedAt;
    const clock = { now: parkedAt + parkedStallSec(flags()) };
    rpc = await stallBoot(box, clock);
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), null);
    clock.now = parkedAt + parkedStallSec(flags()) - 1;
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), null);
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('ST-3 promoted row stops counting', { timeout: 15000 }, async () => {
  resetHouseState();
  const box = world();
  const nonce = createHash('sha256').update('st3').digest('hex');
  const txHash = createHash('sha256').update('st3-tx').digest('hex');
  let rpc = null;
  try {
    await park(box, nonce, txHash);
    const parkedAt = leafOf(box)[0].parkedAt;
    const hourStart = Math.floor((parkedAt + 5000) / 3600) * 3600;
    await issueHouseReceipt({
      env: flags(),
      dir: box.bind,
      store: box.store,
      caller: box.caller,
      client: mockKms(),
      send: async () => '0x1',
      payment: paymentOf(nonce),
      observation: {
        blockNumber: 10,
        blockHash: 'ab'.repeat(32),
        blockTime: hourStart + 10,
        txIndex: 0,
        localLogIndex: 0,
        txHash,
        hourStart,
      },
    });
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
    const clock = { now: parkedAt + parkedStallSec(flags()) + 1 };
    rpc = await stallBoot(box, clock);
    await rpc.handle.tick();
    assert.notEqual(anchorStallStatus(), 'anchor_stalled');
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('ST-4 legacy row stall clock starts at first sight and survives restart', { timeout: 20000 }, async () => {
  resetHouseState();
  const box = world();
  const paymentRef = 'ab'.repeat(80);
  const row = {
    paymentRef,
    pendingId: 'cd'.repeat(16),
    bookId: box.book.id,
    tokenHash: tokenHashHex(box.book.token),
    state: 'awaiting_block',
    finality: 'pending',
    txHash: 'ef'.repeat(32),
  };
  writeFileSync(join(box.store.dir, 'pending-intake.json'), JSON.stringify({ v: 1, leaves: [row] }));
  const clock = { now: 50_000 };
  let rpc = null;
  try {
    rpc = await stallBoot(box, clock);
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), null);
    const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
    assert.equal(existsSync(seenPath), true);
    const stamped = JSON.parse(readFileSync(seenPath, 'utf8'));
    assert.equal(stamped.v, 1);
    assert.equal(stamped.rows[paymentRef], 50_000);
    await stopV13AnchorScheduler();
    await rpc.left.close();
    await rpc.right.close();
    clock.now = 50_000 + parkedStallSec(flags()) + 1;
    rpc = await stallBoot(box, clock);
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), 'anchor_stalled');
    assert.equal(JSON.parse(readFileSync(seenPath, 'utf8')).rows[paymentRef], 50_000);
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('ST-5 threshold env parse is closed (bad, negative, above cap fall back to default)', { timeout: 20000 }, async () => {
  assert.equal(parkedStallSec({}), 900);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '900' }), 900);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '600' }), 600);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '1800' }), 1800);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: 'abc' }), 900);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '-1' }), 900);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '599' }), 900);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '1801' }), 900);
  assert.equal(parkedStallSec({ CHIT_SEALER_PARKED_STALL_SEC: '' }), 900);
  resetHouseState();
  const box = world();
  const paymentRef = 'bc'.repeat(80);
  writeFileSync(join(box.store.dir, 'pending-intake.json'), JSON.stringify({
    v: 1,
    leaves: [{
      paymentRef,
      pendingId: 'de'.repeat(16),
      bookId: box.book.id,
      tokenHash: tokenHashHex(box.book.token),
      state: 'awaiting_block',
      finality: 'pending',
      txHash: '11'.repeat(32),
      parkedAt: 10_000,
    }],
  }));
  const clock = { now: 10_901 };
  let rpc = null;
  try {
    rpc = await stallBoot(box, clock, { CHIT_SEALER_PARKED_STALL_SEC: '1801' });
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), 'anchor_stalled');
    await stopV13AnchorScheduler();
    await rpc.left.close();
    await rpc.right.close();
    clock.now = 10_600;
    rpc = await stallBoot(box, clock, { CHIT_SEALER_PARKED_STALL_SEC: '599' });
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), null);
    await stopV13AnchorScheduler();
    await rpc.left.close();
    await rpc.right.close();
    clock.now = 10_001;
    rpc = await stallBoot(box, clock, { CHIT_SEALER_PARKED_STALL_SEC: '-5' });
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), null);
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-1 GET parked row: 202, state pending_anchor, stage awaiting_block, Retry-After 30', async () => {
  resetHouseState();
  const box = world();
  try {
    const nonce = createHash('sha256').update('gt1').digest('hex');
    const parked = await park(box, nonce, '');
    runtime(box);
    const page = serveHousePending({ receiptId: parked.body.pending_id });
    assert.equal(page.status, 202);
    assert.equal(page.retryAfter, 30);
    assert.equal(page.body.state, 'pending_anchor');
    assert.equal(page.body.stage, 'awaiting_block');
    assert.equal(JSON.stringify(page.body), JSON.stringify({
      state: 'pending_anchor',
      finality: 'pending',
      pending_id: parked.body.pending_id,
      stage: 'awaiting_block',
    }));
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-2 GET promoted unsealed row: stage awaiting_finality', async () => {
  resetHouseState();
  const box = world();
  try {
    const nonce = createHash('sha256').update('gt2').digest('hex');
    const booked = await issueHouseReceipt({
      env: flags(),
      dir: box.bind,
      store: box.store,
      caller: box.caller,
      client: mockKms(),
      send: async () => '0x1',
      payment: paymentOf(nonce),
      observation: {
        blockNumber: 10,
        blockHash: 'ab'.repeat(32),
        blockTime: 1_700_000_000,
        txIndex: 0,
        localLogIndex: 0,
        txHash: 'cd'.repeat(32),
        hourStart: 1_699_999_200,
      },
    });
    assert.equal(booked.status, 202);
    runtime(box);
    const page = serveHousePending({ receiptId: booked.body.pending_id });
    assert.equal(page.status, 202);
    assert.equal(page.body.state, 'pending_anchor');
    assert.equal(page.body.stage, 'awaiting_finality');
    assert.equal(page.retryAfter, 30);
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-3 GET refund_owed: 409 body byte-identical to today', async () => {
  resetHouseState();
  const box = world();
  try {
    const nonce = createHash('sha256').update('gt3').digest('hex');
    const parked = await park(box, nonce, 'aa'.repeat(32));
    updateLeaf(box.store.dir, leafOf(box)[0].paymentRef, (target) => { target.state = 'refund_owed'; });
    runtime(box);
    const page = serveHousePending({ receiptId: parked.body.pending_id });
    assert.equal(page.status, 409);
    assert.equal(page.retryAfter, null);
    assert.equal(JSON.stringify(page.body), JSON.stringify({
      state: 'refund_owed',
      finality: 'pending',
      pending_id: parked.body.pending_id,
    }));
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-4 GET reorged: body byte-identical to today', async () => {
  resetHouseState();
  const box = world();
  try {
    const nonce = createHash('sha256').update('gt4').digest('hex');
    const parked = await park(box, nonce, 'aa'.repeat(32));
    updateLeaf(box.store.dir, leafOf(box)[0].paymentRef, (target) => { target.state = 'reorged'; });
    runtime(box);
    const page = serveHousePending({ receiptId: parked.body.pending_id });
    assert.equal(page.status, 202);
    assert.equal(page.retryAfter, 30);
    assert.equal(JSON.stringify(page.body), JSON.stringify({
      state: 'reorged',
      finality: 'pending',
      pending_id: parked.body.pending_id,
    }));
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-5 GET not_settled and released: byte-identical', async () => {
  resetHouseState();
  const box = world();
  try {
    const nonce = createHash('sha256').update('gt5').digest('hex');
    const parked = await park(box, nonce, 'aa'.repeat(32));
    const pendingId = parked.body.pending_id;
    updateLeaf(box.store.dir, leafOf(box)[0].paymentRef, (target) => { target.state = 'not_settled'; });
    runtime(box);
    const unsettled = serveHousePending({ receiptId: pendingId });
    assert.equal(unsettled.status, 409);
    assert.equal(JSON.stringify(unsettled.body), JSON.stringify({
      code: 'not_settled',
      state: 'not_settled',
      retryable: false,
      pending_id: pendingId,
      finality: 'pending',
    }));
    const receiptId = 'ee'.repeat(16);
    updateLeaf(box.store.dir, leafOf(box)[0].paymentRef, (target) => {
      target.state = 'pending_anchor';
      target.receiptId = receiptId;
      target.epoch = 1;
      target.line = 'ab'.repeat(1024);
    });
    box.store.epochs.set('1', {
      epoch: 1, released: true, hourStart: 0, size: 1,
      root: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32),
    });
    box.store.receipts.set(receiptId, {
      id: receiptId, bookId: box.book.id, epoch: 1, index: 0, line: 'ab'.repeat(1024),
      proof: [], epochProof: '00'.repeat(32), paymentProof: '00'.repeat(32),
      saltedBook: '11'.repeat(32), slotKey: '22'.repeat(32), slotValue: '33'.repeat(32),
      slotProof: '44'.repeat(32),
    });
    const shell = serveHousePending({ receiptId: pendingId, paymentHeader: '' });
    assert.equal(shell.status, 200);
    assert.equal(JSON.stringify(shell.body), JSON.stringify({
      state: 'released',
      finality: 'pending',
      pending_id: pendingId,
    }));
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-6 stage leaks nothing: seeded dummy secrets, tx hash, block number and age absent from every body and log line', async () => {
  resetHouseState();
  const box = world();
  const secret = 'canary-secret-value';
  const txHash = 'd4'.repeat(32);
  const blockNumber = 424242;
  const age = 99999;
  const lines = [];
  const logger = (await import('../src/logger.js')).default;
  const levels = ['info', 'warn', 'error', 'debug'];
  const saved = {};
  for (const level of levels) {
    saved[level] = logger[level].bind(logger);
    logger[level] = (...args) => {
      lines.push(JSON.stringify(args));
      return saved[level](...args);
    };
  }
  try {
    const nonce = createHash('sha256').update('gt6').digest('hex');
    const parked = await park(box, nonce, txHash, { blockNumber });
    updateLeaf(box.store.dir, leafOf(box)[0].paymentRef, (target) => {
      target.secret = secret;
      target.age = age;
      target.blockNumber = blockNumber;
    });
    runtime(box);
    const bodies = [];
    bodies.push(serveHousePending({ receiptId: parked.body.pending_id }));
    const booked = await issueHouseReceipt({
      env: flags(),
      dir: box.bind,
      store: box.store,
      caller: box.caller,
      client: mockKms(),
      send: async () => '0x1',
      payment: paymentOf(nonce),
      observation: {
        blockNumber: 10,
        blockHash: 'ab'.repeat(32),
        blockTime: 1_700_000_000,
        txIndex: 1,
        localLogIndex: 0,
        txHash,
        hourStart: 1_699_999_200,
      },
    });
    bodies.push(serveHousePending({ receiptId: booked.body.pending_id }));
    bodies.push(booked);
    updateLeaf(box.store.dir, leafOf(box)[0].paymentRef, (target) => { target.state = 'reorged'; });
    bodies.push(serveHousePending({ receiptId: parked.body.pending_id }));
    const blob = JSON.stringify(bodies) + lines.join('\n');
    assert.equal(blob.includes(secret), false);
    assert.equal(blob.includes(txHash), false);
    assert.equal(blob.includes(String(blockNumber)), false);
    assert.equal(blob.includes(String(age)), false);
    assert.equal(bodies[0].body.stage, 'awaiting_block');
    assert.equal(bodies[1].body.stage, 'awaiting_finality');
  } finally {
    for (const level of levels) logger[level] = saved[level];
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('GT-7 POST 202 body for a parked row carries the same state and stage', async () => {
  resetHouseState();
  const box = world();
  try {
    const nonce = createHash('sha256').update('gt7').digest('hex');
    const parked = await park(box, nonce, 'aa'.repeat(32));
    assert.equal(parked.status, 202);
    assert.equal(parked.retryAfter, 30);
    assert.equal(parked.body.state, 'pending_anchor');
    assert.equal(parked.body.stage, 'awaiting_block');
    assert.equal(parked.body.code, 'pending_anchor');
    assert.match(parked.body.pending_id, /^[0-9a-f]{32}$/);
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});
