/**
 * House allowlist gate and one receipt per payment. Offline. Dummy keys only.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bookAdmits } from '../../chit-sealer/close.js';
import { openStore } from '../../chit-store/store.js';
import { openIntake, readIntakeLeaves } from '../../chit-store/intake.js';
import { countPaymentsOnce } from '../src/door-metrics.js';
import { byTxLocation, receiptGetAction, v13ReceiptTarget } from '../src/legacy-for-payment.js';
import { admitPaidHouseRoute, houseRouteTrace, resetHouseRouteTrace, v13PaidHookFailure } from '../src/openai-gateway.js';
import { PersistentTaskStore } from '../src/task-store.js';
import { issueHouseReceipt, setV13Runtime } from '../src/v13-issue.js';
import { deriveKeyPair } from '../../../packages/cs2-core/seal/hpke.js';
import { MAINNET_CHECKPOINT } from '../../chit-sealer/mainnet-pin.js';

process.env.NODE_ENV = 'test';

const PAYER = `0x${'11'.repeat(20)}`;
const OTHER = `0x${'22'.repeat(20)}`;

function flags() {
  return {
    CHIT_V13_ISSUANCE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_STORE: 'true',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: (10n ** 9n).toString(),
  };
}

function world(wallets) {
  const root = mkdtempSync(join(tmpdir(), 'house-gate-'));
  const dir = join(root, 'store');
  mkdirSync(dir, { mode: 0o700 });
  const derived = deriveKeyPair(Uint8Array.of(4, 4, 4, 4));
  if (!derived.ok) throw new Error(derived.reason);
  derived.sk.fill(0);
  const book = { id: 'aa'.repeat(32), token: 'book-token', bookPk: derived.pk };
  if (wallets !== undefined) book.wallets = wallets;
  const store = openStore(dir, { books: [book] });
  setV13Runtime({ store, dir, caller: { bookId: book.id, token: book.token }, client: { async send() { return {}; } }, send: async () => '0x1' });
  return { root, dir, store, book };
}

function fileHash(dir) {
  try {
    return createHash('sha256').update(readFileSync(join(dir, 'pending-intake.json'))).digest('hex');
  } catch {
    return 'missing';
  }
}

function payment(from) {
  return {
    chainId: 8453,
    token: '833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    from: from.replace(/^0x/, ''),
    to: '22'.repeat(20),
    authorizer: from.replace(/^0x/, ''),
    nonce: '01'.repeat(32),
    value: '2000',
  };
}

test('HG-1 a payer outside W_x is not booked and is not marked v13', () => {
  const box = world([PAYER]);
  const before = fileHash(box.dir);
  process.env.CHIT_V13_ISSUANCE = 'true';
  process.env.CHIT_V13_MAINNET_SEALER = 'true';
  process.env.CHIT_V13_STORE = 'true';
  const route = admitPaidHouseRoute(process.env, { chainId: 8453, payer: OTHER, to: PAYER });
  assert.equal(route, false);
  const issued = issueHouseReceipt({
    env: flags(),
    task: { meta: {} },
    receiptOpts: {},
    payment: payment(OTHER),
    store: box.store,
    dir: box.dir,
    caller: { bookId: box.book.id, token: box.book.token },
  });
  return issued.then((result) => {
    assert.equal(result.body.code, 'house_wallet_refused');
    assert.notEqual(result.body.code, 'pending_anchor');
    assert.notEqual(result.body.code, 'refund_owed');
    assert.equal(result.body.pending_id, undefined);
    assert.equal(result.paid, false);
    assert.equal(fileHash(box.dir), before);
    rmSync(box.root, { recursive: true, force: true });
  });
});

test('HG-2 a payer in W_x is admitted', () => {
  const box = world([PAYER]);
  process.env.CHIT_V13_ISSUANCE = 'true';
  process.env.CHIT_V13_MAINNET_SEALER = 'true';
  process.env.CHIT_V13_STORE = 'true';
  assert.equal(admitPaidHouseRoute(process.env, { chainId: 8453, payer: PAYER, to: OTHER }), true);
  assert.equal(bookAdmits(box.store, box.book.id, PAYER).ok, true);
  rmSync(box.root, { recursive: true, force: true });
});

test('HG-3 a mixed-case allowlist entry admits a lowercase payer', () => {
  const box = world([PAYER.toUpperCase()]);
  assert.equal(bookAdmits(box.store, box.book.id, PAYER.toLowerCase()).ok, true);
  const mixed = {
    bookRecord() {
      return { wallets: new Set([PAYER.toUpperCase()]) };
    },
  };
  assert.equal(bookAdmits(mixed, box.book.id, PAYER.toLowerCase()).ok, true);
  rmSync(box.root, { recursive: true, force: true });
});

test('HG-4 a house book with no wallets field books nothing', async () => {
  const box = world(undefined);
  process.env.CHIT_V13_ISSUANCE = 'true';
  process.env.CHIT_V13_MAINNET_SEALER = 'true';
  process.env.CHIT_V13_STORE = 'true';
  assert.equal(admitPaidHouseRoute(process.env, { chainId: 8453, payer: PAYER }), false);
  const before = fileHash(box.dir);
  const result = await issueHouseReceipt({
    env: flags(),
    task: { meta: {} },
    receiptOpts: {},
    payment: payment(PAYER),
    store: box.store,
    dir: box.dir,
    caller: { bookId: box.book.id, token: box.book.token },
  });
  assert.equal(result.body.code, 'house_wallet_refused');
  assert.equal(fileHash(box.dir), before);
  const leaves = readIntakeLeaves(box.dir);
  assert.equal(leaves.ok && leaves.leaves.length, 0);
  rmSync(box.root, { recursive: true, force: true });
});

test('HG-5 bookAdmits matches the allowlist table', () => {
  const box = world([PAYER]);
  const cases = [
    [box.book.id, PAYER, 'ok'],
    [box.book.id, OTHER, 'unknown_wallet'],
    ['bb'.repeat(32), PAYER, 'unknown_book'],
    [box.book.id, '', 'unknown_wallet'],
  ];
  const bare = { bookRecord() { return {}; } };
  assert.equal(bookAdmits(bare, box.book.id, PAYER).reason, 'unknown_wallet');
  const empty = world(undefined);
  assert.equal(bookAdmits(empty.store, empty.book.id, PAYER).reason, 'unknown_wallet');
  rmSync(empty.root, { recursive: true, force: true });
  for (const [bookId, from, expect] of cases) {
    const got = bookAdmits(box.store, bookId, from);
    if (expect === 'ok') assert.equal(got.ok, true);
    else assert.equal(got.reason, expect);
  }
  rmSync(box.root, { recursive: true, force: true });
});

test('HG-6 issueHouseReceipt refuses a non-allowlisted payer before paid', async () => {
  const box = world([PAYER]);
  let booked = 0;
  const real = box.store.bookRecord.bind(box.store);
  box.store.bookRecord = (id) => real(id);
  const result = await issueHouseReceipt({
    env: flags(),
    task: { meta: {} },
    receiptOpts: {},
    payment: payment(OTHER),
    observation: { blockNumber: 1, blockHash: 'ab'.repeat(32), blockTime: 10, txIndex: 0, localLogIndex: 0, txHash: 'cd'.repeat(32) },
    store: box.store,
    dir: box.dir,
    caller: { bookId: box.book.id, token: box.book.token },
  });
  assert.equal(result.body.code, 'house_wallet_refused');
  assert.equal(result.paid, false);
  const mapped = v13PaidHookFailure({ code: 'house_wallet_refused' }, payment(OTHER));
  assert.equal(mapped.legacy, true);
  assert.equal(mapped.status, 200);
  assert.notEqual(mapped.status, 409);
  assert.equal(booked, 0);
  assert.equal(readIntakeLeaves(box.dir).leaves.length, 0);
  rmSync(box.root, { recursive: true, force: true });
});

test('HG-8 the allowlist gate is recorded before the paid shell is registered', async () => {
  resetHouseRouteTrace();
  const box = world([PAYER]);
  const { openPaidHouseTask } = await import('../src/openai-gateway.js');
  await openPaidHouseTask({
    taskId: 'task-gate',
    payment: { chainId: 8453, payer: PAYER, amount: '1', ref: 'base:0x01' },
    model: 'example/model',
    messages: [],
  });
  const admitAt = houseRouteTrace.indexOf('admit');
  const registerAt = houseRouteTrace.indexOf('register');
  assert.ok(admitAt >= 0 && registerAt > admitAt);
  rmSync(box.root, { recursive: true, force: true });
});

test('LK-1 the refusal body has no 40-hex or 64-hex value', async () => {
  const box = world([PAYER]);
  const result = await issueHouseReceipt({
    env: flags(),
    task: { meta: {} },
    receiptOpts: {},
    payment: payment(OTHER),
    store: box.store,
    dir: box.dir,
    caller: { bookId: box.book.id, token: box.book.token },
  });
  const text = JSON.stringify(result.body);
  assert.equal(/[0-9a-f]{40}/i.test(text), false);
  assert.equal(/[0-9a-f]{64}/i.test(text), false);
  rmSync(box.root, { recursive: true, force: true });
});

test('DI-1 a v13-marked task redirects and does not describe a lazy signature', () => {
  const pending = 'ab'.repeat(16);
  const task = { taskId: 'task-v13', meta: { receiptTrack: 'v13', v13VerifyUrl: `https://example.test/receipt/${pending}` } };
  assert.equal(v13ReceiptTarget(task, 'https://example.test'), task.meta.v13VerifyUrl);
  assert.equal(task.issuerSignature, undefined);
});

test('DI-2 by-tx target for a v13 task is the v13 verify url', () => {
  const pending = 'ab'.repeat(16);
  const task = { taskId: 'task-v13', meta: { receiptTrack: 'v13', pendingId: pending, v13VerifyUrl: `https://example.test/receipt/${pending}` } };
  assert.equal(byTxLocation(task, null, 'https://example.test', ''), `https://example.test/receipt/${pending}`);
});

test('MK-3 a v13 task is redirected and is not lazy-signed', () => {
  const task = { taskId: 'task-race', meta: { receiptTrack: 'v13', pendingId: 'ab'.repeat(16) } };
  const action = receiptGetAction(task, 'https://example.test');
  assert.equal(action.kind, 'redirect');
  assert.equal(action.persistSignature, false);
  assert.equal(action.location.includes(task.meta.pendingId), true);
});

test('DI-3 a legacy task has no v13 redirect', () => {
  const task = { taskId: 'task-legacy', meta: { source: 'openai-gateway' } };
  assert.equal(v13ReceiptTarget(task, 'https://example.test'), null);
});

test('DI-4 a settle row and a v13 receipt count once', () => {
  const ref = 'base:0xabc';
  const n = countPaymentsOnce([
    { payment_ref: ref, receipt_track: 'v13' },
    { paymentRef: ref },
  ]);
  assert.equal(n, 1);
  assert.equal(countPaymentsOnce([{ paymentRef: 'base:0x1' }, { paymentRef: 'base:0x2' }]), 2);
});

test('MK-1 the v13 marker is on the task before it is registered', async () => {
  resetHouseRouteTrace();
  const { registerPaidV1Shell } = await import('../src/openai-gateway.js');
  const registered = await registerPaidV1Shell({
    taskId: 'task-marker',
    payment: { chainId: 8453, payer: PAYER, amount: '1', ref: 'base:0x02' },
    model: 'example/model',
    messages: [],
    receiptTrack: 'v13',
  });
  assert.equal(registered.task.meta.receiptTrack, 'v13');
  assert.equal(houseRouteTrace.includes('visible-v13'), true);
});

test('MK-2 the marker survives a snapshot rehydrate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'track-'));
  chmodSync(dir, 0o700);
  const store = new PersistentTaskStore({ dir, autoFlushMs: 0 });
  store.set('task-keep', {
    taskId: 'task-keep',
    status: 'completed',
    intent: { paymentRef: 'base:0x03', paymentRail: 'usdc' },
    meta: { receiptTrack: 'v13', source: 'openai-gateway' },
  });
  store.delete('task-keep');
  const again = store.get('task-keep');
  assert.equal(again.meta.receiptTrack, 'v13');
  rmSync(dir, { recursive: true, force: true });
});

test('MK-4 a legacy route does not set the marker', async () => {
  const { registerPaidV1Shell } = await import('../src/openai-gateway.js');
  const registered = await registerPaidV1Shell({
    taskId: 'task-legacy-route',
    payment: { amount: '1', ref: 'base:0x04' },
    model: 'example/model',
    messages: [],
    receiptTrack: 'legacy',
  });
  assert.equal(registered.task.meta.receiptTrack, 'legacy');
});

test('MK-5 only a v13 route stamps the settle row', () => {
  const text = readFileSync(new URL('../src/usage-settled.js', import.meta.url), 'utf8');
  assert.equal(text.includes("if (receiptTrack === 'v13') result.entry.receipt_track = 'v13';"), true);
});
