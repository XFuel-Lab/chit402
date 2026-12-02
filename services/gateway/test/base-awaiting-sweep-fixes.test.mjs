/**
 * Fix-round coverage for the Base awaiting_block sweep.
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
import { anchorStallStatus, intakeStall, parkedStallSec, startV13AnchorScheduler, stopV13AnchorScheduler } from '../src/v13-anchor-scheduler.js';
import {
  houseAuthorizationKey,
  houseRowRetired,
  issueHouseReceipt,
  resetHouseState,
  serveHousePending,
  setV13Runtime,
} from '../src/v13-issue.js';
import { byTxLocation } from '../src/legacy-for-payment.js';
import { ChallengeStore } from '../src/x402-adapter.js';
import { openDurableChallengeStore } from '../src/x402-durable-store.js';
import { normalizePaymentRef } from '../src/payment-ref.js';
import { bootChallengeSweeps } from '../src/x402-boot.js';
import {
  startBaseAwaitingSweep,
  stopBaseAwaitingSweep,
  stopSolanaHoldSweep,
  sweepBaseAwaiting,
} from '../src/x402-settle.js';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';

const CAP = '10000000000';
const USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const FROM = '11'.repeat(20);
const TO = '22'.repeat(20);
const OTHER = '33'.repeat(20);
const PRIMARY = 'http://primary.example.test/rpc';
const SECONDARY = 'http://secondary.example.org/rpc';
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const MISSING_PATH_LINE = 'x402 challenge store path missing; x402 will refuse';
const OPEN_FAIL_LINE = 'x402 challenge store failed to load; refusing a fresh spent-set';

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

function world(wallets = [`0x${FROM}`]) {
  const root = mkdtempSync(join(tmpdir(), 'base-sweep-fix-'));
  const book = {
    id: 'aa'.repeat(32),
    token: 'test-house-token-1',
    bookPk: new Uint8Array(32).fill(7),
    wallets,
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

function paymentOf(nonce, from = FROM, value = '2000') {
  return {
    chainId: 8453,
    token: USDC,
    from,
    to: TO,
    authorizer: from,
    value,
    method: 1,
    nonce,
  };
}

function transferLogs(value = '2000', token = USDC) {
  return [{
    address: `0x${token}`,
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

function intakeBytes(box) {
  return readFileSync(join(box.store.dir, 'pending-intake.json'));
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
    payment: extra.payment || paymentOf(nonce, extra.from || FROM),
    observation: {
      blockNumber: extra.blockNumber ?? 10,
      blockHash: extra.blockHash ?? null,
      blockTime: extra.blockTime ?? null,
      txIndex: extra.txIndex ?? null,
      localLogIndex: extra.localLogIndex ?? 0,
      txHash,
    },
  });
  assert.equal(out.status, 202, JSON.stringify(out.body));
  return out;
}

function remember(store, nonce, txHash, overrides = {}) {
  const id = `chal-${nonce.slice(0, 12)}`;
  store.put(id, {
    state: 'issued',
    asset: USDC,
    network: 'eip155:8453',
    amount: overrides.amount || '2000',
    payTo: `0x${TO}`,
    expiresAt: Date.now() + 60_000,
  });
  store.markSpent(id, {
    txRef: `0x${txHash}`,
    amount: overrides.amount || '2000',
    payTo: `0x${TO}`,
    chainId: overrides.chainId === undefined ? 8453 : overrides.chainId,
    authNonce: overrides.authNonce || nonce,
    token: overrides.token || USDC,
    authorizer: overrides.authorizer || FROM,
  });
  const ref = normalizePaymentRef('eip155:8453', `0x${txHash}`);
  assert.equal(ref.ok, true);
  store.markTxSpent(ref.key, { nonce: id });
  return ref.key;
}

function putReceipt(rpc, txHash, blockNumber, status = '0x1', logs = transferLogs()) {
  rpc.putReceipt({
    txHash: `0x${txHash}`,
    blockNumber,
    status,
    transactionIndex: '0x0',
    logs,
  });
}

function putBoth(left, right, txHash, blockNumber, status = '0x1', logs = transferLogs()) {
  putReceipt(left, txHash, blockNumber, status, logs);
  putReceipt(right, txHash, blockNumber, status, logs);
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
    intervalMs: 5000,
    timeoutMs: 1000,
    legacyLookup: extra.legacyLookup,
    baseUrl: 'http://127.0.0.1:9',
  };
}

function digest(label) {
  return createHash('sha256').update(label).digest('hex');
}

function durableFile(box) {
  const file = join(box.root, 'challenges.json');
  return openDurableChallengeStore(file, { createIfMissing: true });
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
      signDigest: (digestBytes, opts) => real.signDigest(digestBytes, opts),
      signEip1559: (tx, opts) => real.signEip1559(tx, opts),
    },
  };
}

async function stallBoot(box, clock, extra = {}) {
  const who = await signer();
  const left = await startLagRpc({ lag: 0, latest: 5, salt: extra.salt || 'stall' });
  const right = await startLagRpc({ lag: 0, latest: 5, salt: extra.salt || 'stall' });
  const handle = await startV13AnchorScheduler({
    env: flags({ CHIT_V13_SEALER_DIR: box.sealerDir, ...extra.env }),
    clock: () => clock.now,
    runtime: { store: box.store, client: who.client },
    deps: {
      testInjection: true,
      signer: who.signer,
      fetch: routeLagFetch(left, right),
      timeoutMs: 1000,
      legacyLookup: extra.legacyLookup,
    },
  });
  return { handle, left, right };
}

function finish() {
  stopBaseAwaitingSweep();
  stopSolanaHoldSweep();
  setV13Runtime(null);
  resetHouseState();
}

function healthyLookup() {
  const lookup = async () => ({ task: { meta: { receiptTrack: 'v13' } }, ledgerRow: { receipt_track: 'v13' } });
  return lookup;
}

function refusedLeaf(box, label, from) {
  const nonce = digest(`${label}-nonce`);
  const txHash = digest(`${label}-tx`);
  const payment = paymentOf(nonce, from);
  const bound = houseAuthorizationKey(payment);
  assert.equal(bound.ok, true);
  return {
    leaf: {
      paymentRef: bound.hex,
      pendingId: digest(`${label}-id`).slice(0, 32),
      bookId: box.book.id,
      tokenHash: tokenHashHex(box.book.token),
      line: null,
      hourStart: null,
      state: 'awaiting_block',
      finality: 'pending',
      receiptId: null,
      epoch: null,
      txHash,
      parkedAt: 10,
    },
    nonce,
    txHash,
    from,
  };
}

function writeLeaves(box, leaves) {
  writeFileSync(join(box.store.dir, 'pending-intake.json'), JSON.stringify({ v: 1, leaves }));
}

test('DS-1 durable store: settle-keyed record (base:0x<tx>) is found and the parked row is promoted in one pass', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds1' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds1' });
  const challenges = durableFile(box);
  const nonce = digest('ds1');
  const txHash = digest('ds1-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    const key = remember(challenges, nonce, txHash);
    assert.equal(key, `base:0x${txHash}`);
    assert.equal(typeof challenges.map, 'undefined');
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 1);
    const row = leafOf(box)[0];
    assert.equal(row.state, 'pending_anchor');
    assert.equal(typeof row.line, 'string');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('DS-2 durable store reopened after restart: legacy-shaped parked row is promoted after boot', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds2' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds2' });
  const file = join(box.root, 'challenges.json');
  const nonce = digest('ds2');
  const txHash = digest('ds2-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    const first = openDurableChallengeStore(file, { createIfMissing: true });
    remember(first, nonce, txHash);
    const reopened = openDurableChallengeStore(file, { createIfMissing: false });
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: reopened }));
    assert.equal(swept.promoted, 1);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('DS-3 durable store has no record for the tx: row stays awaiting_block, intake bytes unchanged, no refund', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds3' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds3' });
  const challenges = durableFile(box);
  const nonce = digest('ds3');
  const txHash = digest('ds3-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    putBoth(left, right, txHash, 1000);
    const before = intakeBytes(box);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    const row = leafOf(box)[0];
    assert.equal(row.state, 'awaiting_block');
    assert.equal(row.line, null);
    assert.equal(intakeBytes(box).equals(before), true);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('DS-4 a durable record for a different tx, or a mismatched paymentRef, is never used', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds4' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds4' });
  const challenges = durableFile(box);
  const nonce = digest('ds4');
  const txHash = digest('ds4-tx');
  const other = digest('ds4-other');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, digest('ds4-other-nonce'), other);
    putBoth(left, right, txHash, 1000);
    putBoth(left, right, other, 1000);
    const before = intakeBytes(box);
    runtime(box);
    let swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(intakeBytes(box).equals(before), true);
    remember(challenges, nonce, txHash);
    const row = leafOf(box)[0];
    updateLeaf(box.store.dir, row.paymentRef, (target) => { target.paymentRef = 'ab'.repeat(80); });
    swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    const after = leafOf(box)[0];
    assert.equal(after.state, 'awaiting_block');
    assert.equal(after.line, null);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('DS-5 SW-1 repeated on the durable store: promote, close, anchor send, GET 200', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds5' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ds5' });
  const challenges = durableFile(box);
  const nonce = digest('ds5');
  const txHash = digest('ds5-tx');
  const header = 'ds5-holder';
  const clock = { now: 10_800 };
  try {
    const parked = await park(box, nonce, txHash, { blockNumber: 1000, paymentHash: createHash('sha256').update(header).digest('hex') });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const started = startBaseAwaitingSweep(challenges, sweepOpts(box, left, right, { store: challenges }));
    assert.equal(started.started, true);
    await started.first;
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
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
  } finally {
    await stopV13AnchorScheduler();
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('WA-1 non-admitted payer: sweep never promotes, intake bytes unchanged, anchor_stalled after 900 s', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa1' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa1' });
  const challenges = new ChallengeStore();
  const made = refusedLeaf(box, 'wa1', OTHER);
  let rpc = null;
  try {
    writeLeaves(box, [made.leaf]);
    remember(challenges, made.nonce, made.txHash, { authorizer: OTHER });
    putBoth(left, right, made.txHash, 1000);
    const before = intakeBytes(box);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(intakeBytes(box).equals(before), true);
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    const clock = { now: made.leaf.parkedAt + parkedStallSec(flags()) + 1 };
    rpc = await stallBoot(box, clock, { salt: 'wa1b' });
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), 'anchor_stalled');
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('WA-2 one outside payer and one admitted payer in the same hour: only the admitted row is promoted; tick ok, one anchor send, no unknown_wallet; admitted receipt served 200 after noteAnchored', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa2' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa2' });
  const challenges = new ChallengeStore();
  const nonce = digest('wa2');
  const txHash = digest('wa2-tx');
  const header = 'wa2-holder';
  const outside = refusedLeaf(box, 'wa2-out', OTHER);
  const clock = { now: 10_800 };
  try {
    const parked = await park(box, nonce, txHash, {
      blockNumber: 1000,
      paymentHash: createHash('sha256').update(header).digest('hex'),
    });
    const admitted = leafOf(box)[0];
    writeLeaves(box, [outside.leaf, admitted]);
    remember(challenges, outside.nonce, outside.txHash, { authorizer: OTHER });
    remember(challenges, nonce, txHash);
    putBoth(left, right, outside.txHash, 1000);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 1);
    const rows = leafOf(box);
    assert.equal(rows[0].state, 'awaiting_block');
    assert.equal(rows[0].line, null);
    assert.equal(rows[1].state, 'pending_anchor');
    const who = await signer();
    const handle = await startV13AnchorScheduler({
      env: flags({ CHIT_V13_SEALER_DIR: box.sealerDir }),
      clock: () => clock.now,
      runtime: { store: box.store, client: who.client },
      deps: { testInjection: true, signer: who.signer, fetch: routeLagFetch(left, right), timeoutMs: 1000 },
    });
    const sealed = await handle.tick();
    assert.equal(sealed.ok, true, sealed.reason);
    assert.notEqual(sealed.reason, 'unknown_wallet');
    assert.equal(left.sends.length, 1);
    const epoch = box.store.epochs.get('1');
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
    assert.equal(noted.released, true);
    const page = serveHousePending({ receiptId: parked.body.pending_id, paymentHeader: header });
    assert.equal(page.status, 200);
  } finally {
    await stopV13AnchorScheduler();
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('WA-3 21 refused rows ahead of an admitted row: the admitted row is promoted in the first pass', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa3' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa3' });
  const challenges = new ChallengeStore();
  const nonce = digest('wa3');
  const txHash = digest('wa3-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    const admitted = leafOf(box)[0];
    const ahead = [];
    for (let i = 0; i < 21; i += 1) {
      const made = refusedLeaf(box, `wa3-${i}`, OTHER);
      ahead.push(made.leaf);
      remember(challenges, made.nonce, made.txHash, { authorizer: OTHER });
      putBoth(left, right, made.txHash, 1000);
    }
    writeLeaves(box, ahead.concat([admitted]));
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 1);
    const rows = leafOf(box);
    assert.equal(rows[21].state, 'pending_anchor');
    assert.equal(rows[0].state, 'awaiting_block');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('WA-4 house book with no wallets field: nothing promoted, stall fires', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa4' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa4' });
  const challenges = new ChallengeStore();
  const nonce = digest('wa4');
  const txHash = digest('wa4-tx');
  let rpc = null;
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    const parkedAt = leafOf(box)[0].parkedAt;
    box.store.bookRecord(box.book.id).wallets.clear();
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    const before = intakeBytes(box);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(intakeBytes(box).equals(before), true);
    const clock = { now: parkedAt + parkedStallSec(flags()) + 1 };
    rpc = await stallBoot(box, clock, { salt: 'wa4b' });
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), 'anchor_stalled');
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('WA-5 bookAdmits is called with the payer (from), not payTo', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world([`0x${FROM}`]);
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa5' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa5' });
  const challenges = new ChallengeStore();
  const nonce = digest('wa5');
  const txHash = digest('wa5-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 1);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
    assert.notEqual(FROM, TO);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('WA-6 a house_wallet_refused resume is skipped, not counted as promoted', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa6' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'wa6' });
  const challenges = new ChallengeStore();
  const nonce = digest('wa6');
  const txHash = digest('wa6-tx');
  let drop = true;
  const fetchImpl = (url, opts) => {
    if (drop) box.store.bookRecord(box.book.id).wallets.delete(`0x${FROM}`);
    return routeLagFetch(left, right)(url, opts);
  };
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const before = intakeBytes(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges, fetchImpl }));
    assert.equal(swept.promoted, 0);
    assert.equal(swept.retried, 0);
    assert.equal(swept.attempted, 1);
    assert.equal(intakeBytes(box).equals(before), true);
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    assert.equal(leafOf(box)[0].line, null);
    drop = false;
    box.store.bookRecord(box.book.id).wallets.add(`0x${FROM}`);
    const again = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges, fetchImpl }));
    assert.equal(again.promoted, 1);
    assert.equal(again.retried, 0);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('AG-1 RPCs agree on the receipt but disagree on the Transfer log index: row stays parked', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag1' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag1' });
  const challenges = new ChallengeStore();
  const nonce = digest('ag1');
  const txHash = digest('ag1-tx');
  const decoy = {
    address: `0x${USDC}`,
    topics: [TRANSFER, ethers.zeroPadValue(`0x${FROM}`, 32), ethers.zeroPadValue(`0x${TO}`, 32)],
    data: ethers.toBeHex(1n, 32),
  };
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putReceipt(left, txHash, 1000, '0x1', [decoy].concat(transferLogs()));
    putReceipt(right, txHash, 1000, '0x1', transferLogs());
    const before = intakeBytes(box);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    assert.equal(intakeBytes(box).equals(before), true);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('AG-2 block-by-number hash differs from the receipt block hash on one RPC: row stays parked', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag2' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag2' });
  const challenges = new ChallengeStore();
  const nonce = digest('ag2');
  const txHash = digest('ag2-tx');
  const base = routeLagFetch(left, right);
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const res = await base(url, opts);
    if (body.method === 'eth_getBlockByNumber' && String(url).includes('secondary')) {
      const parsed = await res.json();
      if (parsed && parsed.result) parsed.result.hash = `0x${'ab'.repeat(32)}`;
      return { ok: true, json: async () => parsed };
    }
    return res;
  };
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    const before = intakeBytes(box);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges, fetchImpl }));
    assert.equal(swept.promoted, 0);
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    assert.equal(intakeBytes(box).equals(before), true);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('AG-3 one RPC status 1, the other status 0: row stays parked', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag3' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag3' });
  const challenges = new ChallengeStore();
  const nonce = digest('ag3');
  const txHash = digest('ag3-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putReceipt(left, txHash, 1000, '0x1');
    putReceipt(right, txHash, 1000, '0x0');
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    assert.equal(leafOf(box)[0].line, null);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('AG-4 settlement record for another chain id, or with no chain id: row skipped, parked', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag4' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ag4' });
  const challenges = new ChallengeStore();
  const first = digest('ag4-a');
  const firstTx = digest('ag4-a-tx');
  const second = digest('ag4-b');
  const secondTx = digest('ag4-b-tx');
  try {
    await park(box, first, firstTx, { blockNumber: 1000 });
    await park(box, second, secondTx, { blockNumber: 1000 });
    remember(challenges, first, firstTx, { chainId: 1 });
    remember(challenges, second, secondTx, { chainId: null });
    putBoth(left, right, firstTx, 1000);
    putBoth(left, right, secondTx, 1000);
    const before = intakeBytes(box);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(intakeBytes(box).equals(before), true);
    const rows = leafOf(box);
    assert.equal(rows[0].state, 'awaiting_block');
    assert.equal(rows[1].state, 'awaiting_block');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('OW-1 a replay of a booked row by a different owner gets not_found and the row is unchanged', async () => {
  resetHouseState();
  const box = world();
  const nonce = digest('ow1');
  const txHash = digest('ow1-tx');
  const observation = {
    blockNumber: 10,
    blockHash: 'ab'.repeat(32),
    blockTime: 1_700_000_010,
    txIndex: 0,
    localLogIndex: 0,
    txHash,
    hourStart: 1_700_000_000,
  };
  try {
    const booked = await issueHouseReceipt({
      env: flags(),
      dir: box.bind,
      store: box.store,
      caller: box.caller,
      client: mockKms(),
      send: async () => '0x1',
      payment: paymentOf(nonce),
      observation,
    });
    assert.equal(booked.status, 202);
    const before = leafOf(box)[0].line;
    assert.equal(typeof before, 'string');
    const replay = await issueHouseReceipt({
      env: flags(),
      dir: box.bind,
      store: box.store,
      caller: { bookId: box.book.id, token: 'other-house-token' },
      client: mockKms(),
      send: async () => '0x1',
      payment: paymentOf(nonce),
      observation,
    });
    assert.equal(replay.status, 404);
    assert.equal(replay.body.error, 'not_found');
    assert.equal(leafOf(box)[0].line, before);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('OW-2 a not-owner row makes zero RPC calls and stays parked', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'ow2' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'ow2' });
  const challenges = new ChallengeStore();
  const nonce = digest('ow2');
  const txHash = digest('ow2-tx');
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    const before = intakeBytes(box);
    setV13Runtime({
      store: box.store,
      dir: box.bind,
      caller: { bookId: box.book.id, token: 'other-house-token' },
      client: mockKms(),
      send: async () => '0x1',
    });
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges }));
    assert.equal(swept.promoted, 0);
    assert.equal(left.methods.length, 0);
    assert.equal(right.methods.length, 0);
    const row = leafOf(box)[0];
    assert.equal(row.state, 'awaiting_block');
    assert.equal(row.line, null);
    assert.equal(intakeBytes(box).equals(before), true);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('BW-1 boot wiring: store opens → Base sweep started with that store; store open throws or path missing → sweep not started', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  stopSolanaHoldSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'bw1' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'bw1' });
  const file = join(box.root, 'challenges.json');
  const nonce = digest('bw1');
  const txHash = digest('bw1-tx');
  try {
    const challenges = openDurableChallengeStore(file, { createIfMissing: true });
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const opened = bootChallengeSweeps({
      storePath: file,
      required: true,
      env: flags(),
      x402: {},
      urls: [PRIMARY, SECONDARY],
      fetchImpl: routeLagFetch(left, right),
    });
    assert.equal(opened.started, true);
    assert.ok(opened.store);
    const deadline = Date.now() + 4000;
    let promoted = false;
    while (Date.now() < deadline) {
      if (leafOf(box)[0].state === 'pending_anchor') {
        promoted = true;
        break;
      }
      await new Promise((resolve) => { setTimeout(resolve, 40); });
    }
    assert.equal(promoted, true);
    stopBaseAwaitingSweep();
    stopSolanaHoldSweep();
    const missing = [];
    const missingGate = bootChallengeSweeps({
      storePath: '',
      required: true,
      env: flags(),
      log: (...args) => missing.push(args),
      markFailed() {},
    });
    assert.equal(missingGate.started, false);
    assert.equal(missingGate.store, null);
    const thrown = [];
    const thrownGate = bootChallengeSweeps({
      storePath: file,
      required: true,
      env: flags(),
      log: (...args) => thrown.push(args),
      markFailed() {},
      openStore() { throw new Error('store_open_failed'); },
    });
    assert.equal(thrownGate.started, false);
    assert.equal(thrownGate.store, null);
    assert.equal(leafOf(box)[0].state, 'pending_anchor');
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

function a4Lines(captured) {
  return captured.filter((args) => args[0] && args[0].code === 'base_sweep_not_started');
}

test('LG-1 store gate fails closed: exactly one base_sweep_not_started / challenge_store_unavailable line, for both the missing-path and the open-throws branch; existing lines byte-identical', () => {
  const missing = [];
  const missingGate = bootChallengeSweeps({
    storePath: '',
    required: true,
    env: flags(),
    log: (...args) => missing.push(args),
    markFailed() {},
  });
  assert.equal(missingGate.started, false);
  assert.equal(a4Lines(missing).length, 1);
  assert.deepEqual(a4Lines(missing)[0][0], { code: 'base_sweep_not_started', reason: 'challenge_store_unavailable' });
  assert.equal(a4Lines(missing)[0][1], 'base sweep not started');
  assert.deepEqual(missing[0], [MISSING_PATH_LINE]);
  const thrown = [];
  const path = join(tmpdir(), 'chit-sweep-gate', 'missing-store');
  const thrownGate = bootChallengeSweeps({
    storePath: path,
    required: true,
    env: flags(),
    log: (...args) => thrown.push(args),
    markFailed() {},
    openStore() { throw new Error('store_open_failed'); },
  });
  assert.equal(thrownGate.started, false);
  assert.equal(a4Lines(thrown).length, 1);
  assert.deepEqual(thrown[0], [{ err: 'store_open_failed', storePath: path }, OPEN_FAIL_LINE]);
});

test('LG-2 seeded dummy path, address, tx hash and error text never appear in that line', () => {
  const dummyPath = join(tmpdir(), 'chit-sweep-gate', 'seed-store');
  const dummyAddr = `0x${'ab'.repeat(20)}`;
  const dummyTx = `0x${'cd'.repeat(32)}`;
  const message = `store_open_failed ${dummyPath} ${dummyAddr} ${dummyTx}`;
  const captured = [];
  bootChallengeSweeps({
    storePath: dummyPath,
    required: true,
    env: flags(),
    log: (...args) => captured.push(args),
    markFailed() {},
    openStore() { throw new Error(message); },
  });
  const line = a4Lines(captured);
  assert.equal(line.length, 1);
  const text = JSON.stringify(line[0]);
  assert.equal(text.includes(dummyPath), false);
  assert.equal(text.includes(dummyAddr), false);
  assert.equal(text.includes(dummyTx), false);
  assert.equal(text.includes('store_open_failed'), false);
  assert.deepEqual(Object.keys(line[0][0]).sort(), ['code', 'reason']);
});

function legacyRow(box, ref, extra = {}) {
  return {
    paymentRef: ref,
    pendingId: digest(ref).slice(0, 32),
    bookId: box.book.id,
    tokenHash: tokenHashHex(box.book.token),
    state: 'awaiting_block',
    finality: 'pending',
    txHash: digest(`${ref}-tx`),
    ...extra,
  };
}

test('PR-1 a promoted or vanished ref is pruned from parked-stall-seen.json on the next write', { timeout: 20000 }, async () => {
  resetHouseState();
  const box = world();
  const live = 'ab'.repeat(80);
  const promoted = 'cd'.repeat(80);
  const vanished = 'ef'.repeat(80);
  writeLeaves(box, [
    legacyRow(box, live),
    legacyRow(box, promoted, { state: 'pending_anchor', line: 'aa'.repeat(40) }),
  ]);
  const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
  writeFileSync(seenPath, JSON.stringify({
    v: 1,
    rows: { [live]: 10, [promoted]: 20, [vanished]: 30 },
  }));
  const clock = { now: 100 };
  let rpc = null;
  try {
    rpc = await stallBoot(box, clock, { salt: 'pr1' });
    await rpc.handle.tick();
    const stamped = JSON.parse(readFileSync(seenPath, 'utf8'));
    assert.equal(stamped.rows[live], 10);
    assert.equal(Object.hasOwn(stamped.rows, promoted), false);
    assert.equal(Object.hasOwn(stamped.rows, vanished), false);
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

test('PR-2 a still-parked legacy row keeps its first-sight stamp across prune and a restart (ST-4 still passes)', { timeout: 20000 }, async () => {
  resetHouseState();
  const box = world();
  const live = 'a1'.repeat(80);
  const vanished = 'b2'.repeat(80);
  writeLeaves(box, [legacyRow(box, live)]);
  const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
  writeFileSync(seenPath, JSON.stringify({ v: 1, rows: { [live]: 50_000, [vanished]: 40_000 } }));
  const clock = { now: 50_000 };
  let rpc = null;
  try {
    rpc = await stallBoot(box, clock, { salt: 'pr2' });
    await rpc.handle.tick();
    assert.equal(JSON.parse(readFileSync(seenPath, 'utf8')).rows[live], 50_000);
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(seenPath, 'utf8')).rows, vanished), false);
    await stopV13AnchorScheduler();
    await rpc.left.close();
    await rpc.right.close();
    rpc = await stallBoot(box, clock, { salt: 'pr2b' });
    await rpc.handle.tick();
    assert.equal(JSON.parse(readFileSync(seenPath, 'utf8')).rows[live], 50_000);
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

test('PR-3 the file never holds more than 512 entries; over the cap the newest stamps are dropped', { timeout: 20000 }, async () => {
  resetHouseState();
  const box = world();
  const leaves = [];
  const rows = {};
  for (let i = 1; i <= 513; i += 1) {
    const ref = i.toString(16).padStart(160, '0');
    leaves.push(legacyRow(box, ref));
    rows[ref] = i;
  }
  writeLeaves(box, leaves);
  const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
  writeFileSync(seenPath, JSON.stringify({ v: 1, rows }));
  const clock = { now: 10_000 };
  let rpc = null;
  try {
    rpc = await stallBoot(box, clock, { salt: 'pr3' });
    await rpc.handle.tick();
    const stamped = JSON.parse(readFileSync(seenPath, 'utf8')).rows;
    const keys = Object.keys(stamped);
    assert.equal(keys.length, 512);
    assert.equal(stamped[(1).toString(16).padStart(160, '0')], 1);
    assert.equal(Object.hasOwn(stamped, (513).toString(16).padStart(160, '0')), false);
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

test('PR-4 a corrupt file does not throw and is rewritten valid; the stall is still computed', { timeout: 20000 }, async () => {
  resetHouseState();
  const box = world();
  const live = 'c3'.repeat(80);
  writeLeaves(box, [legacyRow(box, live)]);
  const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
  writeFileSync(seenPath, '{');
  const clock = { now: 1_000 };
  let rpc = null;
  try {
    rpc = await stallBoot(box, clock, { salt: 'pr4' });
    let tickThrew = false;
    try { await rpc.handle.tick(); } catch { tickThrew = true; }
    assert.equal(tickThrew, false);
    let threw = false;
    let parsed = null;
    try { parsed = JSON.parse(readFileSync(seenPath, 'utf8')); } catch { threw = true; }
    assert.equal(threw, false);
    assert.equal(parsed.v, 1);
    assert.equal(parsed.rows[live], 1_000);
    await stopV13AnchorScheduler();
    await rpc.left.close();
    await rpc.right.close();
    clock.now = 1_000 + parkedStallSec(flags()) + 1;
    rpc = await stallBoot(box, clock, { salt: 'pr4b' });
    await rpc.handle.tick();
    assert.equal(anchorStallStatus(), 'anchor_stalled');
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

test('PR-5 an unreadable intake leaves parked-stall-seen.json bytes unchanged', () => {
  resetHouseState();
  const box = world();
  const live = 'd4'.repeat(80);
  const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
  const body = `${JSON.stringify({ v: 1, rows: { [live]: 40 } })}\n`;
  writeFileSync(seenPath, body);
  writeFileSync(join(box.store.dir, 'pending-intake.json'), '{');
  const before = readFileSync(seenPath);
  try {
    let threw = false;
    try {
      intakeStall({
        dir: box.sealerDir,
        env: flags(),
        sealer: {
          clock: () => 1_000,
          store: box.store,
          state: { commits: [] },
          intentLog: { read() { return []; } },
        },
      });
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(readFileSync(seenPath).equals(before), true);
    assert.equal(JSON.parse(readFileSync(seenPath, 'utf8')).rows[live], 40);
  } finally {
    finish();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('RX-1 sweep skips a retired row (no promote, no cap use, no stall-seen entry)', { timeout: 30000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx1' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx1' });
  const challenges = new ChallengeStore();
  let rpc = null;
  try {
    const retiredRefs = [];
    for (let i = 0; i < 20; i += 1) {
      const nonce = digest(`rx1-old-${i}`);
      const txHash = digest(`rx1-old-tx-${i}`);
      await park(box, nonce, txHash, { blockNumber: 1000 });
      remember(challenges, nonce, txHash);
      putBoth(left, right, txHash, 1000);
      const row = leafOf(box)[i];
      retiredRefs.push(row.paymentRef);
      updateLeaf(box.store.dir, row.paymentRef, (target) => {
        target.retiredFrom = target.state;
        target.retiredReason = 'legacy_receipt_exists';
        target.state = 'retired';
      });
    }
    const nonce = digest('rx1-live');
    const txHash = digest('rx1-live-tx');
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges,
      legacyLookup: healthyLookup(),
    }));
    assert.equal(swept.promoted, 1);
    assert.equal(swept.attempted, 1);
    const rows = leafOf(box);
    for (let i = 0; i < 20; i += 1) {
      assert.equal(houseRowRetired(rows[i]), true);
      assert.equal(rows[i].line, null);
    }
    assert.equal(rows[20].state, 'pending_anchor');
    const seenPath = join(box.sealerDir, 'parked-stall-seen.json');
    const clock = { now: 20_000 };
    rpc = await stallBoot(box, clock, { salt: 'rx1b', legacyLookup: healthyLookup() });
    await rpc.handle.tick();
    const text = existsSync(seenPath) ? readFileSync(seenPath, 'utf8') : '';
    for (let i = 0; i < retiredRefs.length; i += 1) {
      assert.equal(text.includes(retiredRefs[i]), false);
    }
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('RX-2 a doubled payment (legacy signature present) is retired before the sweep runs and is never promoted', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx2' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx2' });
  const challenges = new ChallengeStore();
  const nonce = digest('rx2');
  const txHash = digest('rx2-tx');
  const lookup = async () => ({
    task: {
      taskId: 'task-doubled',
      meta: { receiptTrack: 'v13' },
      issuerSignature: { jws: 'aa.bb.cc' },
    },
    ledgerRow: { receipt_track: 'v13', task_id: 'task-doubled' },
  });
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges, legacyLookup: lookup }));
    assert.equal(swept.promoted, 0);
    assert.equal(swept.attempted, 0);
    const row = leafOf(box)[0];
    assert.equal(houseRowRetired(row), true);
    assert.equal(row.line, null);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('RX-3 an unresolved row stays parked and is counted by the close-path stall, not the sweep', { timeout: 20000 }, async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx3' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx3' });
  const challenges = new ChallengeStore();
  const nonce = digest('rx3');
  const txHash = digest('rx3-tx');
  const lookup = async () => ({ unresolved: true });
  let rpc = null;
  try {
    await park(box, nonce, txHash, { blockNumber: 1000 });
    const parkedAt = leafOf(box)[0].parkedAt;
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, { store: challenges, legacyLookup: lookup }));
    assert.equal(swept.promoted, 0);
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
    assert.equal(leafOf(box)[0].line, null);
    const clock = { now: parkedAt + parkedStallSec(flags()) + 1 };
    rpc = await stallBoot(box, clock, { salt: 'rx3b', legacyLookup: lookup });
    const sealed = await rpc.handle.tick();
    assert.equal(sealed.reason, 'intake_track_unresolved');
    assert.equal(anchorStallStatus(), 'intake_track_unresolved');
    assert.equal(leafOf(box)[0].state, 'awaiting_block');
  } finally {
    if (rpc) {
      await stopV13AnchorScheduler();
      await rpc.left.close();
      await rpc.right.close();
    }
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('RX-4 sweep promotion of a healthy v13 row does not create a legacy signature, and by-tx resolves to v13', async () => {
  resetHouseState();
  stopBaseAwaitingSweep();
  const box = world();
  const left = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx4' });
  const right = await startLagRpc({ lag: 0, latest: 1000, salt: 'rx4' });
  const challenges = new ChallengeStore();
  const nonce = digest('rx4');
  const txHash = digest('rx4-tx');
  try {
    const parked = await park(box, nonce, txHash, { blockNumber: 1000 });
    remember(challenges, nonce, txHash);
    putBoth(left, right, txHash, 1000);
    runtime(box);
    const swept = await sweepBaseAwaiting(sweepOpts(box, left, right, {
      store: challenges,
      legacyLookup: healthyLookup(),
    }));
    assert.equal(swept.promoted, 1);
    const row = leafOf(box)[0];
    assert.equal(row.state, 'pending_anchor');
    assert.equal(row.issuerSignature, undefined);
    assert.equal(String(row.line).includes('.'), false);
    const task = {
      taskId: parked.body.pending_id,
      meta: {
        receiptTrack: 'v13',
        pendingId: parked.body.pending_id,
        v13VerifyUrl: `http://127.0.0.1:9/receipt/${parked.body.pending_id}`,
      },
    };
    assert.equal(byTxLocation(task, null, 'http://127.0.0.1:9', ''), task.meta.v13VerifyUrl);
    assert.equal(task.issuerSignature, undefined);
  } finally {
    finish();
    await left.close();
    await right.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});
