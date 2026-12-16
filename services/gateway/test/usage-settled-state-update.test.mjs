/**
 * Book row state survives a restart as append-only state_update lines.
 * Offline. Dummy test issuer key only. No network.
 */
import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';

import { testIssuerKey } from './helpers/test-issuer-keys.mjs';

process.env.NODE_ENV = 'test';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.ISSUER_PRIVATE_KEY = testIssuerKey(0).env;
process.env.X402_ENABLED = 'true';
process.env.X402_PAY_TO = '0x7000000000000000000000000000000000000001';
process.env.X402_NETWORK = 'base-sepolia';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.X402_FACILITATOR_PROVIDER = 'zan';
process.env.X402_FACILITATOR_API_KEY = 'testkey';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.OPENAI_GATEWAY_ALLOW_FALLBACK = 'false';
delete process.env.THETA_EDGECLOUD_API_KEY;
delete process.env.THETA_EDGE_URL;
delete process.env.AKASHML_API_KEY;

const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'state-http-'));
fs.chmodSync(storeRoot, 0o700);
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(storeRoot, 'tasks');

const { startMockFacilitator } = await import('../src/x402-mock-facilitator.js');
const { url: facUrl, close: closeFac, server: facServer } = await startMockFacilitator();
process.env.ZAN_X402_GATEWAY_URL = facUrl;

const { evmAuthHeader } = await import('./helpers/evm-auth-header.mjs');
const {
  UsageSettledLedger,
  recordCollectedSpend,
  recordSettleBookRow,
  markRefundOwed,
  markArrivalUnverified,
  alignRowModel,
  deriveEvidence,
  entryQualifiesForTotals,
  entryQualifiesForCap,
  bookLoadStatus,
  refundPersistFailureCount,
  refundAmountCappedCount,
  resetUsageSettledHealthForTest,
  applyRefundOwedMemory,
} = await import('../src/usage-settled.js');
const { publicAttestationEligibility, BASE_USDC } = await import('../src/public-attestation.js');
const { bookRowHash, verifyBookSeq, analyzeSeq } = await import('../src/book-seq.js');
const { totalsOf, buildBookExportCsv, readAgentBook } = await import('../src/agent-book.js');
const { STAMP_FEE_UNITS } = await import('../src/pricing.js');
const { initIssuerSigner, _setIssuerSignerForTest } = await import('../src/issuer-signer.js');
const { AgentRegistry, registerAgent, canonicalRegisterPayMessage } = await import('../src/agent-registry.js');
const { registerRefundPersistHold, setRegisterStampForTests, createApp } = await import('../src/server.js');
const { publicHealthBody } = await import('../src/public-metrics.js');
const { initAIListener } = await import('../src/ai-listener.js');
const { resetHubCatalogCache } = await import('../src/hub-catalog.js');
const logger = (await import('../src/logger.js')).default;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(HERE, 'fixtures', 'state-update');
const PAYER = `0x${'11'.repeat(20)}`;

function privateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-upd-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function registry() {
  return {
    allocate: () => ({ agent_id: 1, session: 'dummy' }),
    get: () => ({ agent_id: 1, session: 'dummy' }),
  };
}

function paymentRef(label) {
  return `base:0x${crypto.createHash('sha256').update(String(label)).digest('hex')}`;
}

function receiptFor(taskId, ref, amount = '2000') {
  return {
    schema: 'xfuel.receipt.v4',
    task_id: taskId,
    status: 'completed',
    payment: {
      rail: 'usdc',
      ref,
      collected: true,
      gross_amount: amount,
      payer: PAYER,
    },
    route: { model: 'openai/gpt-4o-mini', hub: 'openai' },
  };
}

async function appendRow(ledger, taskId, amount = '2000') {
  const ref = paymentRef(taskId);
  const recorded = await recordCollectedSpend(receiptFor(taskId, ref, amount), {
    ledger,
    registry: registry(),
    payer: PAYER,
    agentId: 1,
  });
  assert.equal(recorded.ok, true, recorded.reason);
  return { taskId, ref, amount };
}

function fileOf(dir) {
  return path.join(dir, 'usage-settled.jsonl');
}

function readLines(dir) {
  const text = fs.readFileSync(fileOf(dir), 'utf8');
  return text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

async function reload(dir) {
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  return ledger;
}

function snap(entry) {
  return {
    derived: deriveEvidence(entry),
    evidence: entry.evidence,
    refund_status: entry.refund_status ?? null,
    collected: entry.collected,
    model: entry.model,
    hub: entry.hub,
    amount: entry.amount,
    agent_id: entry.agent_id,
    seq: entry.seq,
    row_hash: entry.row_hash,
    payer: entry.payer,
    payment_ref: entry.payment_ref,
    rail: entry.rail,
    totals: entryQualifiesForTotals(entry),
    cap: entryQualifiesForCap(entry),
  };
}

let server;
let base;
let app;

before(async () => {
  resetHubCatalogCache();
  await initAIListener();
  app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await closeFac();
  fs.rmSync(storeRoot, { recursive: true, force: true });
});

test('T1 restart-refund', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const keep = await appendRow(ledger, 'keep', '2000');
  const refund = await appendRow(ledger, 'refund', '3000');
  const marked = markRefundOwed(ledger, {
    taskId: refund.taskId,
    amount: refund.amount,
    payer: PAYER,
    paymentRef: refund.ref,
  });
  assert.equal(marked.ok, true);
  const live = snap(ledger.findByTask(refund.taskId));
  const again = await reload(dir);
  const loaded = snap(again.findByTask(refund.taskId));
  assert.equal(loaded.derived, live.derived);
  assert.equal(loaded.derived, 'refund_owed');
  assert.equal(loaded.evidence, 'refund_owed');
  assert.equal(loaded.refund_status, 'owed');
  assert.equal(loaded.collected, false);
  assert.equal(loaded.totals, false);
  assert.equal(loaded.cap, false);
  assert.equal(entryQualifiesForTotals(again.findByTask(keep.taskId)), true);
  assert.equal(totalsOf(again.entries).count, totalsOf(ledger.entries).count);
  assert.equal(totalsOf(again.entries).usdc_sum, '2000');
  assert.equal(String(again.sumCollectedByAgent(1)), String(ledger.sumCollectedByAgent(1)));
  assert.equal(String(again.sumCollectedByAgentToday(1)), String(ledger.sumCollectedByAgentToday(1)));
  assert.equal(String(again.sumCollectedByAgentThisHour(1)), String(ledger.sumCollectedByAgentThisHour(1)));
  assert.equal(String(again.sumCollectedByAgent(1)), '2000');
  const disk = readLines(dir).find((line) => line.task_id === refund.taskId && line.record_kind !== 'state_update');
  assert.equal(bookRowHash(disk), disk.row_hash);
  assert.equal(again.findByTask(refund.taskId).row_hash, disk.row_hash);
  assert.equal(verifyBookSeq(again.findByTask(refund.taskId).book_chain).valid, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T2 restart-model', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'align');
  const served = 'deepseek/deepseek-chat-v3';
  alignRowModel(ledger, row.taskId, served);
  const again = await reload(dir);
  const loaded = again.findByTask(row.taskId);
  assert.equal(loaded.model, served);
  assert.equal(loaded.hub, 'deepseek');
  fs.rmSync(dir, { recursive: true, force: true });
});

async function openSettle(ledger, taskId) {
  const ref = paymentRef(taskId);
  const opened = await recordSettleBookRow({
    taskId,
    paymentRef: ref,
    amount: '2000',
    payer: PAYER,
    model: 'openai/gpt-4o-mini',
    hub: 'openai',
    ledger,
    registry: registry(),
    agentId: 1,
  });
  assert.equal(opened.ok, true, opened.reason);
  return { taskId, ref };
}

test('T3 refund-then-close-restart', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await openSettle(ledger, 'refund-closed');
  markRefundOwed(ledger, { taskId: row.taskId, amount: '2000', payer: PAYER, paymentRef: row.ref });
  const closed = await recordCollectedSpend(receiptFor(row.taskId, row.ref), {
    ledger,
    registry: registry(),
    payer: PAYER,
    agentId: 1,
    closeSettle: true,
  });
  assert.equal(closed.ok, true, closed.reason);
  const live = ledger.findByTask(row.taskId);
  assert.equal(live.evidence, 'refund_owed');
  assert.equal(live.collected, false);
  assert.equal(live.fulfillment_closed, true);
  assert.equal(entryQualifiesForTotals(live), false);
  assert.equal(entryQualifiesForCap(live), false);
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({
    record_kind: 'state_update',
    v: 1,
    task_id: row.taskId,
    at: '2026-06-15T12:00:00.000Z',
    set: { collected: true, evidence: 'collected' },
  })}\n`);
  const again = await reload(dir);
  const loaded = again.findByTask(row.taskId);
  assert.equal(loaded.evidence, 'refund_owed');
  assert.equal(loaded.refund_status, 'owed');
  assert.equal(loaded.collected, false);
  assert.equal(loaded.fulfillment_closed, true);
  assert.equal(entryQualifiesForTotals(loaded), false);
  assert.equal(entryQualifiesForCap(loaded), false);
  assert.equal(totalsOf(again.entries).count, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T4 restart-closed', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await openSettle(ledger, 'closed');
  const closed = await recordCollectedSpend(receiptFor(row.taskId, row.ref), {
    ledger,
    registry: registry(),
    payer: PAYER,
    agentId: 1,
    closeSettle: true,
  });
  assert.equal(closed.ok, true, closed.reason);
  const again = await reload(dir);
  const loaded = again.findByTask(row.taskId);
  assert.equal(loaded.fulfillment_closed, true);
  assert.equal(loaded.arrival_status, 'confirmed');
  assert.equal(loaded.evidence, 'collected');
  assert.equal(entryQualifiesForTotals(loaded), true);
  assert.equal(entryQualifiesForCap(loaded), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T5 restart-settle-markers', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await openSettle(ledger, 'settle-markers');
  const unverified = await openSettle(ledger, 'arrival-unverified');
  const marked = markArrivalUnverified(ledger, unverified.taskId, 1);
  assert.equal(marked.ok, true, marked.reason);
  const again = await reload(dir);
  const loaded = again.findByTask(row.taskId);
  assert.equal(loaded.recorded_by, 'settle');
  assert.equal(loaded.arrival_status, 'pending');
  assert.equal(loaded.evidence, 'RECORDED_BY_SETTLE');
  assert.equal(loaded.fulfillment_closed, undefined);
  assert.equal(entryQualifiesForTotals(loaded), false);
  assert.equal(entryQualifiesForCap(loaded), true);
  const omitted = again.findByTask(unverified.taskId);
  assert.equal(omitted.arrival_status, 'unverified');
  assert.equal(omitted.evidence, 'ARRIVAL_UNVERIFIED');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T11 no-extra-line', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'same-model');
  const updates = () => readLines(dir).filter((line) => line.record_kind === 'state_update').length;
  const before = updates();
  alignRowModel(ledger, row.taskId, 'openai/gpt-4o-mini');
  assert.equal(updates(), before);
  assert.equal(ledger.findByTask(row.taskId).model, 'openai/gpt-4o-mini');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T6 refund-write-fails-loud', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'loud');
  const before = snap(ledger.findByTask(row.taskId));
  const file = fileOf(dir);
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(
    () => markRefundOwed(ledger, { taskId: row.taskId, amount: '2000', payer: PAYER, paymentRef: row.ref }),
    (err) => err && err.code === 'persist_failed',
  );
  assert.deepEqual(snap(ledger.findByTask(row.taskId)), before);
  assert.equal(ledger.findByTask(row.taskId).refund_status, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T12 load-writes-nothing', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  await appendRow(ledger, 'quiet');
  const file = fileOf(dir);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const mtime = fs.statSync(file).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  const again = new UsageSettledLedger({ dir, persist: true });
  await again.ready;
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), sha);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(again.entries.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T13 append-only', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'prefix');
  const before = fs.readFileSync(fileOf(dir));
  markRefundOwed(ledger, { taskId: row.taskId, amount: '2000', payer: PAYER, paymentRef: row.ref });
  const after = fs.readFileSync(fileOf(dir));
  assert.equal(before.equals(after.subarray(0, before.length)), true);
  assert.ok(after.length > before.length);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T14 update-not-a-row', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'nota');
  markRefundOwed(ledger, { taskId: row.taskId, amount: '2000', payer: PAYER, paymentRef: row.ref });
  const again = await reload(dir);
  assert.equal(again.entries.length, 1);
  assert.equal(again.byTask.size, 1);
  assert.equal(again.byRef.size >= 1, true);
  assert.equal(again.byRefusal.size, 0);
  const report = again.seqReport(1);
  assert.equal(report.status, 'ok');
  assert.equal(analyzeSeq(again.entries).count, 1);
  assert.equal(again.supersessionOf(row.taskId) != null, true);
  assert.equal(totalsOf(again.entries).count, 0);
  const csv = await buildBookExportCsv(again.entries, 1, 'http://127.0.0.1');
  const csvRows = csv.trim().split('\n').filter((line) => line.startsWith(`${row.taskId},`));
  assert.equal(csvRows.length, 1);
  const update = readLines(dir).find((line) => line.record_kind === 'state_update');
  assert.ok(update);
  for (const key of ['agent_id', 'seq', 'prev_hash', 'row_hash', 'book_chain', 'payment_ref']) {
    assert.equal(Object.prototype.hasOwnProperty.call(update, key), false, key);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T15 allowlist', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'allow');
  markRefundOwed(ledger, { taskId: row.taskId, amount: '2000', payer: PAYER, paymentRef: row.ref });
  const hostile = {
    record_kind: 'state_update',
    v: 1,
    task_id: row.taskId,
    at: '2026-06-15T12:00:00.000Z',
    set: {
      amount: 2000,
      agent_id: 99,
      seq: 7,
      row_hash: 'ffff',
      book_chain: { seq: 1 },
      task_id: 'other-task',
      rail: 'nano',
      collected: true,
      evidence: 'collected',
      not_a_field: 'nope',
    },
  };
  fs.appendFileSync(fileOf(dir), `${JSON.stringify(hostile)}\n`);
  const before = snap(ledger.findByTask(row.taskId));
  const again = await reload(dir);
  const loaded = snap(again.findByTask(row.taskId));
  assert.equal(loaded.amount, before.amount);
  assert.equal(typeof loaded.amount, 'string');
  assert.equal(loaded.agent_id, 1);
  assert.equal(loaded.seq, before.seq);
  assert.equal(loaded.row_hash, before.row_hash);
  assert.equal(loaded.collected, false);
  assert.equal(loaded.evidence, 'refund_owed');
  assert.equal(loaded.rail, 'usdc');
  assert.equal(again.findByTask(row.taskId).not_a_field, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T16 last-wins and idempotent', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'wins');
  const file = fileOf(dir);
  const write = (taskId, set) => {
    fs.appendFileSync(file, `${JSON.stringify({
      record_kind: 'state_update',
      v: 1,
      task_id: taskId,
      at: '2026-06-15T12:00:00.000Z',
      set,
    })}\n`);
  };
  fs.appendFileSync(file, '{"record_kind":"state_update",\n');
  write('task-does-not-exist', { model: 'nope/model', hub: 'nope' });
  write(row.taskId, { model: 'first/model', hub: 'first' });
  write(row.taskId, { model: 'second/model', hub: 'second' });
  const logs = [];
  const original = logger.warn;
  mock.method(logger, 'warn', (obj, msg) => {
    logs.push({ obj, msg });
    return original.call(logger, obj, msg);
  });
  let again;
  try {
    again = await reload(dir);
  } finally {
    logger.warn.mock.restore();
  }
  assert.equal(again.findByTask(row.taskId).model, 'second/model');
  assert.equal(again.findByTask(row.taskId).hub, 'second');
  const skipped = logs.filter((line) => line.obj && line.obj.code === 'state_update_skipped');
  assert.equal(skipped.length, 1);
  assert.equal(JSON.stringify(skipped[0].obj).includes(row.taskId), false);
  assert.equal(JSON.stringify(skipped[0].obj).includes('task-does-not-exist'), false);
  const third = await reload(dir);
  assert.equal(third.findByTask(row.taskId).model, again.findByTask(row.taskId).model);
  assert.equal(third.findByTask(row.taskId).hub, again.findByTask(row.taskId).hub);
  assert.equal(third.entries.length, again.entries.length);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T17 legacy-row-signature', async () => {
  const dir = privateDir();
  const legacy = {
    agent_id: 1,
    task_id: 'task-legacy',
    payment_ref: paymentRef('legacy'),
    payer: PAYER,
    collected: true,
    evidence: 'collected',
    rail: 'usdc',
    amount: '2000',
    model: 'openai/gpt-4o-mini',
    hub: 'openai',
  };
  const update = {
    record_kind: 'state_update',
    v: 1,
    task_id: 'task-legacy',
    at: '2026-06-15T12:00:00.000Z',
    set: { refund_status: 'owed', collected: false, evidence: 'refund_owed' },
  };
  fs.writeFileSync(fileOf(dir), `${JSON.stringify(legacy)}\n${JSON.stringify(update)}\n`);
  const bareDir = privateDir();
  fs.writeFileSync(fileOf(bareDir), `${JSON.stringify(legacy)}\n`);
  const withUpdate = await reload(dir);
  const without = await reload(bareDir);
  const left = withUpdate.findByTask('task-legacy');
  const right = without.findByTask('task-legacy');
  assert.equal(left.row_hash, right.row_hash);
  assert.equal(left.book_chain.row_hash, right.book_chain.row_hash);
  const leftJws = left.book_chain.issuer_signature.jws.split('.');
  const rightJws = right.book_chain.issuer_signature.jws.split('.');
  assert.equal(leftJws[0], rightJws[0]);
  assert.equal(leftJws[1], rightJws[1]);
  assert.equal(left.evidence, 'refund_owed');
  assert.equal(verifyBookSeq(left.book_chain).valid, true);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(bareDir, { recursive: true, force: true });
});

test('T18 no-persist-mode', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: false });
  await ledger.ready;
  const ref = paymentRef('memory');
  const recorded = await recordCollectedSpend(receiptFor('task-memory', ref), {
    ledger,
    registry: registry(),
    payer: PAYER,
    agentId: 1,
  });
  assert.equal(recorded.ok, true, recorded.reason);
  let marked;
  try {
    marked = markRefundOwed(ledger, { taskId: 'task-memory', amount: '2000', payer: PAYER, paymentRef: ref });
  } catch (err) {
    marked = { ok: false, code: err && err.code };
  }
  assert.equal(marked.ok, true);
  assert.equal(ledger.findByTask('task-memory').refund_status, 'owed');
  assert.equal(ledger.findByTask('task-memory').collected, false);
  assert.equal(fs.existsSync(fileOf(dir)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T19 original-row-bytes', async () => {
  const real = await initIssuerSigner();
  _setIssuerSignerForTest({
    kind: real.kind,
    kid: real.kid,
    publicJwk: real.publicJwk,
    async sign(input) {
      const message = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const h1 = crypto.createHash('sha256').update('golden-v1').update(message).digest();
      const h2 = crypto.createHash('sha256').update('golden-v2').update(message).digest();
      return Buffer.concat([h1, h2]);
    },
  });
  const FIXED = new Date('2026-06-15T12:00:00.000Z');
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(FIXED.getTime());
      else super(...args);
    }
    static now() { return FIXED.getTime(); }
  };
  try {
    const dir = privateDir();
    const ledger = new UsageSettledLedger({ dir, persist: true });
    await ledger.ready;
    for (const n of ['a', 'b']) {
      const ref = `base:0x${crypto.createHash('sha256').update(`golden-ref-${n}`).digest('hex')}`;
      const recorded = await recordCollectedSpend({
        schema: 'xfuel.receipt.v4',
        task_id: `task-golden-${n}`,
        status: 'completed',
        payment: {
          rail: 'usdc',
          ref,
          collected: true,
          gross_amount: '2000',
          collected_at: '2026-06-15T12:00:00.000Z',
        },
        route: { model: 'openai/gpt-4o-mini', hub: 'openai' },
      }, { ledger, registry: registry(), payer: PAYER, agentId: 1 });
      assert.equal(recorded.ok, true, recorded.reason);
    }
    const got = fs.readFileSync(fileOf(dir));
    const golden = fs.readFileSync(path.join(GOLDEN, 'phase1-append.jsonl'));
    assert.equal(got.equals(golden), true);
    const settleDir = privateDir();
    const settle = new UsageSettledLedger({ dir: settleDir, persist: true });
    await settle.ready;
    const opened = await recordSettleBookRow({
      taskId: 'task-golden-settle',
      paymentRef: `base:0x${crypto.createHash('sha256').update('golden-ref-settle').digest('hex')}`,
      amount: '2000',
      payer: PAYER,
      model: 'openai/gpt-4o-mini',
      hub: 'openai',
      ledger: settle,
      registry: registry(),
      agentId: 1,
    });
    assert.equal(opened.ok, true, opened.reason);
    const settleGolden = fs.readFileSync(path.join(GOLDEN, 'settle-row.jsonl'), 'utf8');
    const settleRows = fs.readFileSync(fileOf(settleDir), 'utf8').split('\n').filter((line) => {
      if (!line.trim()) return false;
      return JSON.parse(line).record_kind !== 'state_update';
    });
    assert.equal(`${settleRows.join('\n')}\n`, settleGolden.endsWith('\n') ? settleGolden : `${settleGolden}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(settleDir, { recursive: true, force: true });
  } finally {
    globalThis.Date = RealDate;
    _setIssuerSignerForTest(real);
  }
});

test('T20 pinned-files', () => {
  const expected = {
    'src/v13-issue.js': '41adabf9b64f7f93ec55fc31f79a5c6c5f54aec5b242332cc65e1ad3cd9d5361',
    'src/v13-anchor-scheduler.js': '5d7df7ecccba0f466d5677bb4b370e08c3a6ea77dd15d82f3e0f45835bf1e66e',
    'src/v13-retire.js': '9b3e9411b15c7f391d03dee8e691ca47eec2525bfd459b1acc3a57520f5802d2',
    'test/v13-wiring.test.mjs': '3f0bfee5e173b6397c5a9c6ec89358257b2f5c9be2658d81e477a3c6badace5a',
    'src/receipt.js': 'd243a6a3ae86bfb0e4d3f088bcf83b4acdade7f68ce808cd143b826f4816f65a',
    'src/book-seq.js': 'ef8f814d11f3394919104c5d61a6d60206e11497a7835b4f15970fdf99ca2e4c',
    'src/v11-seal.js': 'bd73d4d217cdf6e5d7d51e1c6507faf2b7f9da4b3642ea8aaaeae3da6b768d62',
    'src/task-store.js': '5b7a45f927c5daf8e4b16fa251bf5a7039cb926dcf9b528e0bdad1e6fe5c8971',
    'src/agent-registry.js': '5c7819a8fc3b0e2f95325513f8a59596c46ef6e4aa1736a3debeb4f96eae22b2',
  };
  const root = path.join(HERE, '..');
  for (const [rel, hash] of Object.entries(expected)) {
    const bytes = fs.readFileSync(path.join(root, rel));
    const got = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(got, hash, rel);
  }
  const src = fs.readFileSync(path.join(root, 'src/usage-settled.js'), 'utf8');
  assert.ok(/persistStateUpdate\(/.test(src), 'state updates append through persistStateUpdate');
  assert.ok(/record_kind: 'state_update'/.test(src), 'update lines use record_kind state_update');
});

test('T10 register-refund-restart', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const reg = new AgentRegistry();
  const wallet = Wallet.createRandom();
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const ref = paymentRef('register-underpay');
  const result = await registerAgent({
    agentWallet: wallet.address,
    wallet_signature,
    signature_timestamp: timestamp,
  }, {
    registry: reg,
    ledger,
    ensureRegisterStamp: async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: ref, amount: '1', payerWallet: wallet.address },
    }),
  });
  assert.equal(result.ok, false);
  assert.notEqual(result.status, 500);
  const again = await reload(dir);
  const row = again.entries.find((entry) => entry.payment_ref === ref);
  assert.ok(row);
  assert.equal(row.refund_status, 'owed');
  assert.equal(row.collected, false);
  assert.equal(deriveEvidence(row), 'refund_owed');
  const logs = [];
  const original = logger.error;
  mock.method(logger, 'error', (obj, msg) => {
    logs.push({ obj, msg });
    return original.call(logger, obj, msg);
  });
  let held;
  try {
    const err = new Error('usage-settled: state update append failed');
    err.code = 'persist_failed';
    err.payment_ref = ref;
    held = registerRefundPersistHold(err, 'http://127.0.0.1', {
      ledger: again,
      agentWallet: wallet.address,
    });
  } finally {
    logger.error.mock.restore();
  }
  assert.equal(logs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed').length, 1);
  assert.equal(JSON.stringify(logs).includes(ref), false);
  assert.equal(JSON.stringify(logs).includes('task-'), false);
  assert.ok(held);
  assert.equal(held.status, 409);
  assert.equal(held.code, 'stamp_underpaid');
  assert.notEqual(held.status, 402);
  assert.ok(held.pending_id || held.message);
  fs.rmSync(dir, { recursive: true, force: true });
});

function agentsDir() {
  return path.join(storeRoot, 'agents');
}

async function paidFailure(label) {
  const chatBody = {
    model: 'theta/qwen3',
    messages: [{ role: 'user', content: 'hello after settle' }],
    max_tokens: 16,
  };
  const probe = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody),
  });
  assert.equal(probe.status, 402);
  const challenge = await probe.json();
  const nonce = challenge.accepts[0].extra.nonce;
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': evmAuthHeader(label),
      'x-payment-nonce': nonce,
    },
    body: JSON.stringify(chatBody),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { res, text, json };
}

test('T8 real-path-refund', async () => {
  const out = await paidFailure('state-update-t8');
  assert.notEqual(out.res.status, 500, out.text);
  assert.equal(out.json.xfuel.refund.refund_status, 'owed');
  const taskId = out.json.task_id || out.json.xfuel.task_id;
  const again = await reload(agentsDir());
  const row = again.findByTask(taskId);
  assert.ok(row);
  assert.equal(row.refund_status, 'owed');
  assert.equal(row.collected, false);
  assert.equal(deriveEvidence(row), 'refund_owed');
  assert.equal(entryQualifiesForTotals(row), false);
  assert.equal(entryQualifiesForCap(row), false);
});

test('T7 failure-path-survives-persist-failure', async () => {
  const original = fs.appendFileSync;
  const logs = [];
  const originalError = logger.error;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  mock.method(logger, 'error', (obj, msg) => {
    logs.push({ obj, msg });
    return originalError.call(logger, obj, msg);
  });
  const failsBefore = refundPersistFailureCount();
  try {
    const out = await paidFailure('state-update-t7');
    assert.notEqual(out.res.status, 500, out.text);
    assert.ok(out.json.xfuel);
    assert.equal(out.json.xfuel.schema, 'xfuel.receipt.v4');
    assert.equal(out.json.xfuel.status, 'failed');
    assert.equal(out.json.xfuel.refund.refund_status, 'owed');
    assert.equal(typeof out.json.error.code, 'string');
    assert.ok(out.json.task_id || out.json.xfuel.task_id);
    assert.ok(out.json.payment_ref || out.json.xfuel.payment.ref);
    const refundLogs = logs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed');
    assert.equal(refundLogs.length, 1);
    assert.equal(refundPersistFailureCount() - failsBefore, 2);
    const encoded = JSON.stringify(refundLogs[0]);
    assert.equal(encoded.includes(out.json.xfuel.task_id), false);
    assert.equal(encoded.includes(String(out.json.xfuel.payment.ref)), false);
    const session = out.res.headers.get('x-xfuel-book-session');
    const taskId = out.json.task_id || out.json.xfuel.task_id;
    const disk = readLines(agentsDir()).find((line) => line.task_id === taskId && line.record_kind !== 'state_update');
    const agentId = out.res.headers.get('x-xfuel-agent-id') || disk?.agent_id;
    assert.equal(typeof session, 'string');
    assert.ok(agentId);
    const bookRes = await fetch(`${base}/v1/agents/${agentId}/book`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session }),
    });
    const bookText = await bookRes.text();
    assert.equal(bookRes.status, 200, bookText);
    const book = JSON.parse(bookText);
    const row = (book.entries || []).find((entry) => entry.task_id === taskId);
    assert.ok(row, bookText);
    assert.equal(row.evidence, 'refund_owed');
    assert.equal(row.refund_status, 'owed');
  } finally {
    fs.appendFileSync.mock.restore();
    logger.error.mock.restore();
  }
});

function writeUpdate(dir, taskId, set, extra = {}) {
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({
    record_kind: 'state_update',
    v: 1,
    task_id: taskId,
    at: '2026-06-15T12:00:00.000Z',
    set,
    ...extra,
  })}\n`);
}

test('torn tail then a later append keeps the refund owed', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const refund = await appendRow(ledger, 'torn-refund', '2000');
  markRefundOwed(ledger, {
    taskId: refund.taskId,
    amount: refund.amount,
    payer: PAYER,
    paymentRef: refund.ref,
  });
  fs.appendFileSync(fileOf(dir), '{"record_kind":"state_update"');
  const first = await reload(dir);
  const owed = first.findByTask(refund.taskId);
  assert.equal(owed.refund_status, 'owed');
  assert.equal(owed.collected, false);
  assert.equal(entryQualifiesForTotals(owed), false);
  const next = await appendRow(first, 'torn-next', '2000');
  const text = fs.readFileSync(fileOf(dir), 'utf8');
  assert.equal(text.endsWith('\n'), true);
  assert.equal(text.includes('{"record_kind":"state_update"{'), false);
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    assert.doesNotThrow(() => JSON.parse(line));
  }
  const second = await reload(dir);
  const still = second.findByTask(refund.taskId);
  assert.equal(still.refund_status, 'owed');
  assert.equal(still.collected, false);
  assert.equal(entryQualifiesForTotals(still), false);
  assert.ok(second.findByTask(next.taskId));
  assert.equal(second.entries.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a complete tail without a newline is kept and a torn tail is dropped', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const kept = await appendRow(ledger, 'tail-kept', '2000');
  const file = fileOf(dir);
  const buf = fs.readFileSync(file);
  assert.equal(buf[buf.length - 1], 0x0a);
  fs.writeFileSync(file, buf.subarray(0, buf.length - 1));
  const loaded = await reload(dir);
  assert.equal(loaded.findByTask(kept.taskId).task_id, kept.taskId);
  assert.equal(loaded.entries.length, 1);
  const next = await appendRow(loaded, 'tail-next', '2000');
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.endsWith('\n'), true);
  const lines = text.split('\n').filter((line) => line.trim());
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).task_id, kept.taskId);
  assert.equal(JSON.parse(lines[1]).task_id, next.taskId);
  const again = await reload(dir);
  assert.equal(again.findByTask(kept.taskId).task_id, kept.taskId);
  assert.ok(again.findByTask(next.taskId));
  assert.equal(again.entries.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });

  const tornDir = privateDir();
  const tornLedger = new UsageSettledLedger({ dir: tornDir, persist: true });
  await tornLedger.ready;
  const baseRow = await appendRow(tornLedger, 'torn-base', '2000');
  fs.appendFileSync(fileOf(tornDir), '{"task_id":"zzz-fragment');
  const tornLoaded = await reload(tornDir);
  assert.equal(tornLoaded.entries.length, 1);
  assert.equal(tornLoaded.findByTask(baseRow.taskId).task_id, baseRow.taskId);
  assert.equal(tornLoaded.findByTask('zzz-fragment'), null);
  await appendRow(tornLoaded, 'torn-next', '2000');
  const tornText = fs.readFileSync(fileOf(tornDir), 'utf8');
  assert.equal(tornText.includes('zzz-fragment'), false);
  assert.equal(tornText.endsWith('\n'), true);
  for (const line of tornText.split('\n')) {
    if (!line.trim()) continue;
    assert.doesNotThrow(() => JSON.parse(line));
  }
  const tornAgain = await reload(tornDir);
  assert.equal(tornAgain.entries.length, 2);
  assert.ok(tornAgain.findByTask(baseRow.taskId));
  fs.rmSync(tornDir, { recursive: true, force: true });
});

test('refund memory amount matches the capped persisted amount', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const over = await appendRow(ledger, 'cap-memory-over', '2000');
  const under = await appendRow(ledger, 'cap-memory-under', '2000');
  const junk = await appendRow(ledger, 'cap-memory-junk', '2000');
  markRefundOwed(ledger, {
    taskId: over.taskId,
    amount: '999999',
    payer: PAYER,
    paymentRef: over.ref,
  });
  markRefundOwed(ledger, {
    taskId: under.taskId,
    amount: '500',
    payer: PAYER,
    paymentRef: under.ref,
  });
  markRefundOwed(ledger, {
    taskId: junk.taskId,
    amount: '12ab',
    payer: PAYER,
    paymentRef: junk.ref,
  });
  const liveOver = ledger.findByTask(over.taskId);
  const liveUnder = ledger.findByTask(under.taskId);
  const liveJunk = ledger.findByTask(junk.taskId);
  assert.equal(liveOver.amount, '2000');
  assert.equal(liveOver.refund.amount, '2000');
  assert.equal(liveUnder.amount, '500');
  assert.equal(liveUnder.refund.amount, '500');
  assert.equal(liveJunk.amount, '2000');
  assert.equal(liveJunk.refund.amount, '2000');
  const again = await reload(dir);
  assert.equal(again.findByTask(over.taskId).amount, liveOver.amount);
  assert.equal(again.findByTask(over.taskId).refund.amount, liveOver.refund.amount);
  assert.equal(again.findByTask(under.taskId).amount, liveUnder.amount);
  assert.equal(again.findByTask(under.taskId).refund.amount, liveUnder.refund.amount);
  assert.equal(again.findByTask(junk.taskId).amount, liveJunk.amount);
  assert.equal(again.findByTask(junk.taskId).refund.amount, liveJunk.refund.amount);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a replayed payment ref is indexed for findByRef', async () => {
  const ref = paymentRef('replay-ref');
  const memDir = privateDir();
  fs.writeFileSync(fileOf(memDir), `${JSON.stringify({
    task_id: 'mem-ref',
    agent_id: 1,
    seq: 1,
    book_chain: { seq: 1 },
    amount: '2000',
  })}\n`);
  const mem = await reload(memDir);
  assert.equal(mem.findByRef(ref), null);
  const marked = applyRefundOwedMemory(mem, {
    taskId: 'mem-ref',
    amount: '2000',
    payer: PAYER,
    paymentRef: ref,
  });
  assert.equal(marked.ok, true);
  assert.equal(mem.findByRef(ref)?.task_id, 'mem-ref');

  const dir = privateDir();
  fs.writeFileSync(fileOf(dir), `${JSON.stringify({
    task_id: 'replay-ref',
    agent_id: 1,
    seq: 1,
    book_chain: { seq: 1 },
    amount: '2000',
  })}\n`);
  writeUpdate(dir, 'replay-ref', { payment_ref: ref });
  const again = await reload(dir);
  assert.equal(again.findByTask('replay-ref').payment_ref, ref);
  assert.equal(again.findByRef(ref)?.task_id, 'replay-ref');
  const settled = await recordSettleBookRow({
    taskId: 'replay-ref-settle',
    paymentRef: ref,
    amount: '2000',
    ledger: again,
    registry: registry(),
  });
  assert.equal(settled.ok, true, settled.reason);
  assert.equal(settled.duplicate, true);
  assert.equal(again.entries.length, 1);
  fs.rmSync(memDir, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a throw while indexing a book row degrades book load', async () => {
  resetUsageSettledHealthForTest();
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'index-throw-ok');
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({
    task_id: 'index-throw',
    agent_id: 1,
    seq: 2,
    amount: '2000',
  })}\n`);
  writeUpdate(dir, row.taskId, { hub: 'after-throw' });
  const originalPrepare = UsageSettledLedger.prototype._prepareSeq;
  mock.method(UsageSettledLedger.prototype, '_prepareSeq', function prepare(entry) {
    if (entry && entry.task_id === 'index-throw') throw new Error('sign failed');
    return originalPrepare.call(this, entry);
  });
  try {
    const again = await reload(dir);
    assert.equal(again.findByTask(row.taskId).hub, 'after-throw');
    assert.equal(again.findByTask('index-throw'), null);
    assert.equal(bookLoadStatus(), 'degraded');
    const health = await fetch(`${base}/health`);
    const body = await health.json();
    assert.equal(health.status, 200);
    assert.equal(body.status, 'degraded');
    assert.equal(body.book_load, 'degraded');
  } finally {
    UsageSettledLedger.prototype._prepareSeq.mock.restore();
    resetUsageSettledHealthForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('arrival unverified keeps refund owed evidence', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await openSettle(ledger, 'arrival-refund');
  markRefundOwed(ledger, {
    taskId: row.taskId,
    amount: '2000',
    payer: PAYER,
    paymentRef: row.ref,
  });
  const before = ledger.findByTask(row.taskId);
  assert.equal(before.evidence, 'refund_owed');
  assert.equal(before.refund_status, 'owed');
  const refundCopy = { ...before.refund };
  const marked = markArrivalUnverified(ledger, row.taskId, 1);
  assert.equal(marked.ok, true, marked.reason);
  const live = marked.entry;
  assert.equal(live.arrival_status, 'unverified');
  assert.equal(live.evidence, 'refund_owed');
  assert.equal(live.refund_status, 'owed');
  assert.equal(live.collected, false);
  assert.ok(live.refund);
  assert.equal(live.refund.amount, refundCopy.amount);
  assert.equal(live.refund.payer, refundCopy.payer);
  assert.equal(live.refund.payment_ref, refundCopy.payment_ref);
  assert.equal(live.refund.refund_status, 'owed');
  const saved = readLines(dir).filter((line) => (
    line.record_kind === 'state_update'
    && line.task_id === row.taskId
    && line.set
    && line.set.arrival_status === 'unverified'
  ));
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].set, { arrival_status: 'unverified' });
  const again = await reload(dir);
  const loaded = again.findByTask(row.taskId);
  assert.equal(loaded.evidence, live.evidence);
  assert.equal(loaded.refund_status, live.refund_status);
  assert.equal(loaded.collected, live.collected);
  assert.equal(loaded.arrival_status, 'unverified');
  assert.ok(loaded.refund);
  assert.equal(loaded.refund.amount, live.refund.amount);
  assert.equal(loaded.refund.payer, live.refund.payer);
  assert.equal(loaded.refund.payment_ref, live.refund.payment_ref);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function droppedTail(label, tail) {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const kept = await appendRow(ledger, label, '2000');
  const raw = typeof tail === 'string' ? tail : JSON.stringify(tail);
  fs.appendFileSync(fileOf(dir), raw);
  const loaded = await reload(dir);
  assert.equal(loaded.entries.length, 1, raw);
  assert.equal(loaded.findByTask(kept.taskId).task_id, kept.taskId, raw);
  await appendRow(loaded, `${label}-next`, '2000');
  const text = fs.readFileSync(fileOf(dir), 'utf8');
  assert.equal(text.includes(raw), false, raw);
  assert.equal(text.endsWith('\n'), true, raw);
  fs.rmSync(dir, { recursive: true, force: true });
}

test('an empty object tail is dropped', async () => {
  await droppedTail('empty-tail-base', '{}');
});

test('a book_chain tail is kept', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const baseRow = await appendRow(ledger, 'chain-tail-base', '2000');
  fs.appendFileSync(fileOf(dir), JSON.stringify({ book_chain: { seq: 2 } }));
  const loaded = await reload(dir);
  assert.equal(loaded.findByTask(baseRow.taskId).task_id, baseRow.taskId);
  assert.equal(loaded.entries.length, 2);
  assert.equal(loaded.entries.some((entry) => entry.book_chain && entry.book_chain.seq === 2), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a null seq tail is rejected', async () => {
  await droppedTail('null-seq-tail', { agent_id: 1, seq: null });
});

test('an empty payment_ref tail is rejected', async () => {
  await droppedTail('empty-ref-tail', { payment_ref: '' });
});

test('a non-string task_id tail is rejected', async () => {
  await droppedTail('numeric-task-tail', { task_id: 7 });
});

test('a state update tail is kept', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const upd = await appendRow(ledger, 'upd-tail', '2000');
  fs.appendFileSync(fileOf(dir), JSON.stringify({
    record_kind: 'state_update',
    v: 1,
    task_id: upd.taskId,
    at: '2026-06-15T12:00:00.000Z',
    set: { hub: 'tail-hub' },
  }));
  const loaded = await reload(dir);
  assert.equal(loaded.findByTask(upd.taskId).hub, 'tail-hub');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a non-object json tail is dropped', async () => {
  const tails = ['123', '"hello"', '[]', 'null'];
  for (const [index, tail] of tails.entries()) {
    const dir = privateDir();
    const ledger = new UsageSettledLedger({ dir, persist: true });
    await ledger.ready;
    const kept = await appendRow(ledger, `plain-tail-${index}`, '2000');
    const file = fileOf(dir);
    fs.appendFileSync(file, tail);
    const loaded = await reload(dir);
    assert.equal(loaded.entries.length, 1, tail);
    assert.equal(loaded.findByTask(kept.taskId).task_id, kept.taskId, tail);
    await appendRow(loaded, `plain-next-${index}`, '2000');
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n').filter((line) => line.trim());
    assert.equal(lines.length, 2, tail);
    assert.equal(text.endsWith('\n'), true, tail);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      assert.equal(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), true, tail);
      assert.equal(typeof parsed.task_id, 'string', tail);
    }
    assert.equal(lines.some((line) => JSON.parse(line).task_id === kept.taskId), true, tail);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lone collected false does not drop a collected row', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'collected-only');
  writeUpdate(dir, row.taskId, { collected: false });
  const again = await reload(dir);
  assert.equal(again.findByTask(row.taskId).collected, true);
  assert.equal(entryQualifiesForTotals(again.findByTask(row.taskId)), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a refund amount cannot exceed the row amount', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'cap-amount', '2000');
  writeUpdate(dir, row.taskId, {
    refund_status: 'owed',
    collected: false,
    amount: '999999',
    refund: { refund_status: 'owed', amount: '888888', payer: PAYER, payment_ref: row.ref },
  });
  const again = await reload(dir);
  const loaded = again.findByTask(row.taskId);
  assert.equal(loaded.amount, '2000');
  assert.equal(loaded.refund.amount, '2000');
  assert.equal(loaded.collected, false);
  writeUpdate(dir, row.taskId, { amount: '1' });
  const kept = await reload(dir);
  assert.equal(kept.findByTask(row.taskId).amount, '2000');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a model longer than 300 characters stays on the booked id', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'long-model');
  const before = ledger.findByTask(row.taskId).model;
  const lines = readLines(dir).length;
  const served = `hub/${'m'.repeat(301)}`;
  const aligned = alignRowModel(ledger, row.taskId, served);
  assert.equal(aligned.model, before);
  assert.equal(readLines(dir).length, lines);
  const again = await reload(dir);
  assert.equal(again.findByTask(row.taskId).model, before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an extra envelope key drops the whole update', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'extra-key');
  writeUpdate(dir, row.taskId, { model: 'other/model' }, { extra: true });
  const again = await reload(dir);
  assert.equal(again.findByTask(row.taskId).model, 'openai/gpt-4o-mini');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unknown update version is ignored', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'bad-version');
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({
    record_kind: 'state_update',
    v: 2,
    task_id: row.taskId,
    at: '2026-06-15T12:00:00.000Z',
    set: { model: 'other/model' },
  })}\n`);
  const again = await reload(dir);
  assert.equal(again.findByTask(row.taskId).model, 'openai/gpt-4o-mini');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('replay does not replace the payer', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'keep-payer');
  const other = `0x${'22'.repeat(20)}`;
  writeUpdate(dir, row.taskId, { payer: other });
  const again = await reload(dir);
  assert.equal(again.findByTask(row.taskId).payer, PAYER);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an oversized commitment is not applied', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'huge-commit');
  writeUpdate(dir, row.taskId, {
    issuance_commitment: { blob: 'x'.repeat(5000) },
  });
  const again = await reload(dir);
  assert.equal(again.findByTask(row.taskId).issuance_commitment, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unknown record kind is not a row', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'known-kind');
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({ record_kind: 'ghost', task_id: 'ghost-row' })}\n`);
  const logs = [];
  const original = logger.warn;
  mock.method(logger, 'warn', (obj, msg) => {
    logs.push({ obj, msg });
    return original.call(logger, obj, msg);
  });
  let again;
  try {
    again = await reload(dir);
  } finally {
    logger.warn.mock.restore();
  }
  assert.equal(again.entries.length, 1);
  assert.equal(again.findByTask('ghost-row'), null);
  assert.equal(again.findByTask(row.taskId).task_id, row.taskId);
  const skipped = logs.filter((line) => line.obj && line.obj.code === 'state_update_skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].obj.kind >= 1, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a non-string record kind is not a row', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'kind-row');
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({ record_kind: 1, task_id: 'numeric-kind' })}\n`);
  fs.appendFileSync(fileOf(dir), `${JSON.stringify({ record_kind: null, task_id: 'null-kind' })}\n`);
  const logs = [];
  const original = logger.error;
  mock.method(logger, 'error', (obj, msg) => {
    logs.push({ obj, msg });
    return original.call(logger, obj, msg);
  });
  let again;
  try {
    again = await reload(dir);
  } finally {
    logger.error.mock.restore();
  }
  assert.equal(again.entries.length, 1);
  assert.equal(again.findByTask('numeric-kind'), null);
  assert.equal(again.findByTask('null-kind'), null);
  assert.equal(again.findByTask(row.taskId).task_id, row.taskId);
  const skipped = logs.filter((line) => line.obj && line.obj.code === 'unknown_record_kind');
  assert.equal(skipped.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a corrupt line in the middle degrades book load', async () => {
  resetUsageSettledHealthForTest();
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'corrupt-middle');
  fs.appendFileSync(fileOf(dir), '{not-json\n');
  writeUpdate(dir, row.taskId, { hub: 'after-corrupt' });
  const logs = [];
  const original = logger.error;
  mock.method(logger, 'error', (obj, msg) => {
    logs.push({ obj, msg });
    return original.call(logger, obj, msg);
  });
  try {
    const again = await reload(dir);
    assert.equal(again.findByTask(row.taskId).hub, 'after-corrupt');
    assert.equal(again.entries.length, 1);
    assert.equal(bookLoadStatus(), 'degraded');
    const failed = logs.filter((line) => line.obj && line.obj.code === 'book_load_failed');
    assert.equal(failed.length, 1);
    const health = await fetch(`${base}/health`);
    const body = await health.json();
    assert.equal(health.status, 200);
    assert.equal(body.status, 'degraded');
    assert.equal(body.book_load, 'degraded');
  } finally {
    logger.error.mock.restore();
    resetUsageSettledHealthForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a load failure is an error and a health flag', async () => {
  resetUsageSettledHealthForTest();
  const dir = privateDir();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(fileOf(dir));
  const logs = [];
  const original = logger.error;
  mock.method(logger, 'error', (obj, msg) => {
    logs.push({ obj, msg });
    return original.call(logger, obj, msg);
  });
  try {
    const ledger = new UsageSettledLedger({ dir, persist: true });
    await ledger.ready;
    assert.equal(ledger.entries.length, 0);
    assert.equal(bookLoadStatus(), 'degraded');
    const failed = logs.filter((line) => line.obj && line.obj.code === 'book_load_failed');
    assert.equal(failed.length, 1);
    const health = await fetch(`${base}/health`);
    const body = await health.json();
    assert.equal(health.status, 200);
    assert.equal(body.status, 'degraded');
    assert.equal(body.book_load, 'degraded');
  } finally {
    logger.error.mock.restore();
    resetUsageSettledHealthForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const restored = await fetch(`${base}/health`);
  const okBody = await restored.json();
  assert.equal(okBody.status, 'ok');
  assert.equal(okBody.book_load, undefined);
  assert.equal(bookLoadStatus(), 'ok');
});

test('offline scripts skip state lines', async () => {
  const dir = privateDir();
  const file = fileOf(dir);
  fs.writeFileSync(file, `${JSON.stringify({
    task_id: 'row-1',
    payment_ref: 'base:0xabc',
    payTo: '0x7000000000000000000000000000000000000001',
  })}\n${JSON.stringify({ record_kind: 'state_update', v: 1, task_id: 'row-1', set: {} })}\n`);
  const gateway = path.join(HERE, '..');
  const audit = spawnSync(process.execPath, ['scripts/audit-payment-refs.mjs', file], {
    cwd: gateway,
    encoding: 'utf8',
  });
  assert.equal(audit.status, 0, audit.stderr);
  const counted = JSON.parse(audit.stdout);
  assert.equal(counted.rows, 1);
  const { readRows } = await import('../scripts/build-legacy-receipt-set.mjs');
  assert.equal(readRows(file).length, 1);
  assert.equal(readRows(file)[0].record_kind, undefined);
  for (const script of [
    'scripts/backfill-receipt-log.mjs',
    'scripts/rebuild-receipt-epoch1.mjs',
    'scripts/build-legacy-receipt-set.mjs',
    'scripts/audit-payment-refs.mjs',
  ]) {
    const src = fs.readFileSync(path.join(gateway, script), 'utf8');
    assert.equal(src.includes('record_kind'), true, script);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('register route persist failure is a terminal hold and a retry finds the row', async () => {
  const ledger = app.locals.__test.usageSettled;
  const registry = app.locals.__test.agentRegistry;
  const wallet = Wallet.createRandom();
  const other = Wallet.createRandom();
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const body = { agentWallet: wallet.address, wallet_signature, signature_timestamp: timestamp };
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    const underRef = paymentRef('route-under');
    let underErr;
    try {
      await registerAgent(body, {
        registry,
        ledger,
        ensureRegisterStamp: async () => ({
          ok: true,
          waived: false,
          settlement: { paymentRef: underRef, amount: '1', payerWallet: wallet.address },
        }),
      });
    } catch (err) {
      underErr = err;
    }
    assert.equal(underErr && underErr.code, 'persist_failed');
    const underHeld = registerRefundPersistHold(underErr, base, {
      ledger,
      agentWallet: wallet.address,
    });
    assert.equal(underHeld.status, 409);
    assert.notEqual(underHeld.status, 402);
    assert.equal(underHeld.code, 'stamp_underpaid');
    const underRow = ledger.findByRef(underRef);
    assert.equal(underRow.collected, false);
    assert.equal(underRow.refund_status, 'owed');
    assert.equal(entryQualifiesForTotals(underRow), false);
    assert.equal(entryQualifiesForCap(underRow), false);
    let retryErr;
    try {
      await registerAgent(body, {
        registry,
        ledger,
        ensureRegisterStamp: async () => ({
          ok: true,
          waived: false,
          settlement: { paymentRef: underRef, amount: '1', payerWallet: wallet.address },
        }),
      });
    } catch (err) {
      retryErr = err;
    }
    assert.equal(retryErr && retryErr.code, 'persist_failed');
    assert.equal(ledger.entries.filter((entry) => entry.payment_ref === underRef).length, 1);
    const retryHeld = registerRefundPersistHold(retryErr, base, {
      ledger,
      agentWallet: wallet.address,
    });
    assert.equal(retryHeld.status, 409);
    assert.equal(retryHeld.code, 'stamp_underpaid');
    assert.equal(ledger.findByRef(underRef).collected, false);

    const mismatchRef = paymentRef('route-mismatch');
    let mismatchErr;
    try {
      await registerAgent(body, {
        registry,
        ledger,
        ensureRegisterStamp: async () => ({
          ok: true,
          waived: false,
          settlement: { paymentRef: mismatchRef, amount: '2000', payerWallet: other.address },
        }),
      });
    } catch (err) {
      mismatchErr = err;
    }
    assert.equal(mismatchErr && mismatchErr.code, 'persist_failed');
    const mismatchHeld = registerRefundPersistHold(mismatchErr, base, {
      ledger,
      agentWallet: wallet.address,
    });
    assert.equal(mismatchHeld.code, 'payer_mismatch');
    assert.equal(mismatchHeld.status, 409);
    assert.equal(ledger.findByRef(mismatchRef).collected, false);

    const fullRef = paymentRef('route-full');
    let fullErr = null;
    try {
      await registerAgent(body, {
        registry,
        ledger,
        ensureRegisterStamp: async () => ({
          ok: true,
          waived: false,
          settlement: { paymentRef: fullRef, amount: '2000', payerWallet: wallet.address },
        }),
      });
    } catch (err) {
      fullErr = err;
    }
    if (!fullErr || fullErr.code !== 'persist_failed') {
      assert.ok(ledger.findByRef(fullRef));
      fullErr = new Error('usage-settled: append failed');
      fullErr.code = 'persist_failed';
      fullErr.payment_ref = fullRef;
    }
    const fullHeld = registerRefundPersistHold(fullErr, base, {
      ledger,
      agentWallet: wallet.address,
    });
    assert.equal(fullHeld.code, 'book_persist_failed');
    assert.equal(fullHeld.status, 409);
    assert.notEqual(fullHeld.status, 402);
    const fullRow = ledger.findByRef(fullRef);
    assert.equal(fullRow.collected, true);
    assert.notEqual(fullRow.refund_status, 'owed');
    assert.equal(entryQualifiesForTotals(fullRow), true);
    assert.equal(entryQualifiesForCap(fullRow), true);
  } finally {
    fs.appendFileSync.mock.restore();
  }

  resetUsageSettledHealthForTest();
  const failsBefore = refundPersistFailureCount();
  const owedLogs = [];
  const originalError = logger.error;
  mock.method(logger, 'error', (obj, msg) => {
    owedLogs.push({ obj, msg });
    return originalError.call(logger, obj, msg);
  });
  const signer = Wallet.createRandom();
  const open = await fetch(`${base}/v1/agents/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(await signedRegister(signer)),
  });
  assert.equal(open.status, 402);
  const challenge = await open.json();
  const nonce = challenge.accepts[0].extra.nonce;
  const settlesBefore = facServer.settleCount || 0;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(file).includes('usage-settled.jsonl')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    const paid = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-payment': evmAuthHeader('register-persist', { from: signer.address, value: '2000' }),
        'x-payment-nonce': nonce,
      },
      body: JSON.stringify(await signedRegister(signer)),
    });
    const paidBody = await paid.json();
    assert.notEqual(paid.status, 500, JSON.stringify(paidBody));
    assert.notEqual(paid.status, 402, JSON.stringify(paidBody));
    assert.equal(paid.status, 409, JSON.stringify(paidBody));
    assert.equal(paidBody.code, 'book_persist_failed');
    assert.equal(refundPersistFailureCount() - failsBefore >= 1, true);
    assert.equal(owedLogs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed').length >= 1, true);
    const health = await fetch(`${base}/health`);
    const healthBody = await health.json();
    assert.equal(health.status, 200);
    assert.equal(healthBody.refund_persist_failures >= 1, true);
    const afterFirst = facServer.settleCount || 0;
    assert.equal(afterFirst, settlesBefore + 1);
    const retry = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-payment': evmAuthHeader('register-persist', { from: signer.address, value: '2000' }),
        'x-payment-nonce': nonce,
      },
      body: JSON.stringify(await signedRegister(signer)),
    });
    const retryBody = await retry.json();
    assert.notEqual(retry.status, 500, JSON.stringify(retryBody));
    assert.notEqual(retry.status, 402, JSON.stringify(retryBody));
    assert.equal(retry.status, 409, JSON.stringify(retryBody));
    assert.equal(facServer.settleCount || 0, afterFirst);
  } finally {
    fs.appendFileSync.mock.restore();
    logger.error.mock.restore();
    resetUsageSettledHealthForTest();
  }
});

test('register route hold prefers agentWallet when both wallet fields are sent', async () => {
  const ledger = app.locals.__test.usageSettled;
  const wallet = Wallet.createRandom();
  const other = Wallet.createRandom();
  assert.notEqual(wallet.address.toLowerCase(), other.address.toLowerCase());
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const body = {
    agentWallet: wallet.address,
    agent_wallet: other.address,
    wallet_signature,
    signature_timestamp: timestamp,
  };
  const ref = paymentRef('route-both-wallets');
  setRegisterStampForTests(async () => ({
    ok: true,
    waived: false,
    settlement: { paymentRef: ref, amount: '2000', payerWallet: other.address },
  }));
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    const paid = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const paidBody = await paid.json();
    assert.equal(paid.status, 409, JSON.stringify(paidBody));
    assert.notEqual(paid.status, 402, JSON.stringify(paidBody));
    assert.equal(paidBody.code, 'payer_mismatch', JSON.stringify(paidBody));
    const row = ledger.findByRef(ref);
    assert.ok(row, 'row was written before the state update failed');
    assert.equal(row.collected, false);
    assert.equal(row.refund_status, 'owed');
    assert.equal(row.evidence, 'refund_owed');
  } finally {
    fs.appendFileSync.mock.restore();
    setRegisterStampForTests(null);
    resetUsageSettledHealthForTest();
  }
});

test('register route holds an owed row when agent_wallet mismatches and the state write fails', async () => {
  const ledger = app.locals.__test.usageSettled;
  const wallet = Wallet.createRandom();
  const other = Wallet.createRandom();
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const body = { agent_wallet: wallet.address, wallet_signature, signature_timestamp: timestamp };
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'agentWallet'), false);
  const ref = paymentRef('route-snake-mismatch');
  const settlesBefore = facServer.settleCount || 0;
  setRegisterStampForTests(async () => ({
    ok: true,
    waived: false,
    settlement: { paymentRef: ref, amount: '2000', payerWallet: other.address },
  }));
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    const paid = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const paidBody = await paid.json();
    assert.notEqual(paid.status, 500, JSON.stringify(paidBody));
    assert.notEqual(paid.status, 402, JSON.stringify(paidBody));
    assert.equal(paid.status, 409, JSON.stringify(paidBody));
    assert.equal(paidBody.code, 'payer_mismatch', JSON.stringify(paidBody));
    const row = ledger.findByRef(ref);
    assert.ok(row, 'row was written before the state update failed');
    assert.equal(row.collected, false);
    assert.equal(row.refund_status, 'owed');
    assert.equal(row.evidence, 'refund_owed');
    const afterFirst = facServer.settleCount || 0;
    assert.equal(afterFirst, settlesBefore);
    const retry = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const retryBody = await retry.json();
    assert.notEqual(retry.status, 500, JSON.stringify(retryBody));
    assert.notEqual(retry.status, 402, JSON.stringify(retryBody));
    assert.equal(retry.status, 409, JSON.stringify(retryBody));
    assert.equal(retryBody.code, 'payer_mismatch', JSON.stringify(retryBody));
    assert.equal(facServer.settleCount || 0, afterFirst);
    assert.equal(ledger.entries.filter((entry) => entry.payment_ref === ref).length, 1);
    const held = ledger.findByRef(ref);
    assert.equal(held.collected, false);
    assert.equal(held.refund_status, 'owed');
  } finally {
    fs.appendFileSync.mock.restore();
    setRegisterStampForTests(null);
    resetUsageSettledHealthForTest();
  }
});

test('a register hold does not mark a fully paid row owed', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'full-paid-hold', '2000');
  const err = new Error('usage-settled: append failed');
  err.code = 'persist_failed';
  err.payment_ref = row.ref;
  const held = registerRefundPersistHold(err, 'http://127.0.0.1', {
    ledger,
    agentWallet: PAYER,
  });
  assert.equal(held.status, 409);
  assert.notEqual(held.status, 402);
  assert.equal(held.code, 'book_persist_failed');
  const kept = ledger.findByRef(row.ref);
  assert.equal(kept.collected, true);
  assert.notEqual(kept.refund_status, 'owed');
  assert.equal(kept.evidence, 'collected');
  assert.equal(entryQualifiesForTotals(kept), true);
  assert.equal(entryQualifiesForCap(kept), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a payment ref already held is not replaced', async () => {
  const ref = paymentRef('held-ref');
  const memDir = privateDir();
  fs.writeFileSync(fileOf(memDir), `${JSON.stringify({
    task_id: 'row-a',
    agent_id: 1,
    seq: 1,
    book_chain: { seq: 1 },
    amount: '2000',
    payment_ref: ref,
  })}\n${JSON.stringify({
    task_id: 'row-b',
    agent_id: 1,
    seq: 2,
    book_chain: { seq: 2 },
    amount: '2000',
  })}\n`);
  const mem = await reload(memDir);
  assert.equal(mem.findByRef(ref)?.task_id, 'row-a');
  const marked = applyRefundOwedMemory(mem, {
    taskId: 'row-b',
    amount: '2000',
    payer: PAYER,
    paymentRef: ref,
  });
  assert.equal(marked.ok, true);
  assert.equal(mem.findByTask('row-b').payment_ref, ref);
  assert.equal(mem.findByRef(ref)?.task_id, 'row-a');

  const dir = privateDir();
  fs.writeFileSync(fileOf(dir), `${JSON.stringify({
    task_id: 'row-a',
    agent_id: 1,
    seq: 1,
    book_chain: { seq: 1 },
    amount: '2000',
    payment_ref: ref,
  })}\n${JSON.stringify({
    task_id: 'row-b',
    agent_id: 1,
    seq: 2,
    book_chain: { seq: 2 },
    amount: '2000',
  })}\n`);
  writeUpdate(dir, 'row-b', { payment_ref: ref });
  const again = await reload(dir);
  assert.equal(again.findByTask('row-b').payment_ref, ref);
  assert.equal(again.findByRef(ref)?.task_id, 'row-a');
  fs.rmSync(memDir, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

async function registerStamp(amount, wallet, ref) {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const reg = new AgentRegistry();
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const result = await registerAgent({
    agentWallet: wallet.address,
    wallet_signature,
    signature_timestamp: timestamp,
  }, {
    registry: reg,
    ledger,
    ensureRegisterStamp: async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: ref, amount: String(amount), payerWallet: wallet.address },
    }),
  });
  return { dir, ledger, reg, result };
}

function attestClaims(entry) {
  return {
    task_id: entry.task_id,
    kind: 'receipt',
    iat: '2026-06-15T12:00:00.000Z',
    payment: {
      rail: 'usdc',
      ref: entry.payment_ref,
      asset: BASE_USDC,
      payee: '0x7000000000000000000000000000000000000001',
      gross_amount: String(STAMP_FEE_UNITS),
      settled_amount: String(STAMP_FEE_UNITS),
    },
  };
}

test('an overpaid register stamp keeps the fee collected and owes the excess', async () => {
  const fee = String(STAMP_FEE_UNITS);
  const exactWallet = Wallet.createRandom();
  const exactRef = paymentRef('overpay-base');
  const exact = await registerStamp(fee, exactWallet, exactRef);
  assert.equal(exact.result.ok, true, exact.result.message);
  const baseRow = exact.ledger.findByRef(exactRef);
  const baseTotals = totalsOf(exact.ledger.entries);
  const baseAttest = publicAttestationEligibility(baseRow, attestClaims(baseRow));
  const extras = [1n, 3000n, BigInt('9'.repeat(40)) - BigInt(fee)];
  for (const extra of extras) {
    const wallet = Wallet.createRandom();
    const ref = paymentRef(`overpay-${extra}`);
    const settled = (BigInt(fee) + extra).toString();
    const excess = extra.toString();
    const { dir, ledger, reg, result } = await registerStamp(settled, wallet, ref);
    assert.equal(result.ok, true, result.message);
    const live = ledger.findByRef(ref);
    assert.equal(live.amount, fee);
    assert.equal(live.collected, true);
    assert.equal(live.evidence, 'collected');
    assert.notEqual(live.refund_status, 'owed');
    assert.equal(live.settled_amount, settled);
    assert.ok(live.refund);
    assert.equal(live.refund.amount, excess);
    assert.equal(live.refund.reason, 'overpaid');
    assert.equal(live.refund.refund_status, 'owed');
    const lines = readLines(dir);
    assert.equal(lines.filter((line) => line.record_kind === 'state_update').length, 1);
    const rowLine = lines.find((line) => line.record_kind == null && line.payment_ref === ref);
    assert.equal(rowLine.amount, fee);
    assert.equal(rowLine.settled_amount, undefined);
    assert.equal(rowLine.row_hash, live.row_hash);
    const book = await readAgentBook(live.agent_id, { session: result.body.session }, {
      ledger,
      registry: reg,
      verify: () => ({ checked: true, valid: true }),
    });
    assert.equal(book.status, 200);
    const shown = book.body.entries.find((entry) => entry.payment.ref === ref);
    assert.equal(shown.collected, true);
    assert.equal(shown.payment.amount, fee);
    assert.equal(shown.payment.settled_amount, settled);
    assert.equal(shown.refund.amount, excess);
    assert.equal(shown.refund.reason, 'overpaid');
    assert.equal(book.body.totals.usdc_sum, fee);
    assert.equal(book.body.totals.count, 1);
    assert.deepEqual(totalsOf(ledger.entries), baseTotals);
    assert.deepEqual(publicAttestationEligibility(live, attestClaims(live)), baseAttest);
    const attestedId = 'chit-01234567-89ab-cdef-0123-456789abcdef';
    const liveCopy = { ...live, task_id: attestedId };
    const baseCopy = { ...baseRow, task_id: attestedId };
    assert.deepEqual(publicAttestationEligibility(liveCopy, attestClaims(liveCopy)), { ok: true });
    assert.deepEqual(publicAttestationEligibility(baseCopy, attestClaims(baseCopy)), { ok: true });
    const again = await reload(dir);
    const loaded = again.findByRef(ref);
    assert.equal(loaded.amount, fee);
    assert.equal(loaded.collected, true);
    assert.equal(loaded.evidence, 'collected');
    assert.equal(loaded.settled_amount, settled);
    assert.ok(loaded.refund);
    assert.equal(loaded.refund.amount, excess);
    assert.equal(loaded.refund.reason, 'overpaid');
    assert.equal(loaded.row_hash, live.row_hash);
    assert.deepEqual(totalsOf(again.entries), baseTotals);
    assert.equal(again.entries.length, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.rmSync(exact.dir, { recursive: true, force: true });
});

test('an exact register stamp is unchanged and not owed', async () => {
  const wallet = Wallet.createRandom();
  const ref = paymentRef('exact-stamp');
  const { dir, ledger, result } = await registerStamp(String(STAMP_FEE_UNITS), wallet, ref);
  assert.equal(result.ok, true, result.message);
  const live = ledger.findByRef(ref);
  assert.equal(live.amount, String(STAMP_FEE_UNITS));
  assert.equal(live.settled_amount, undefined);
  assert.equal(live.collected, true);
  assert.notEqual(live.refund_status, 'owed');
  assert.equal(live.refund, undefined);
  const lines = readLines(dir);
  assert.equal(lines.some((line) => line.record_kind === 'state_update'), false);
  const again = await reload(dir);
  const loaded = again.findByRef(ref);
  assert.equal(loaded.amount, live.amount);
  assert.equal(loaded.settled_amount, undefined);
  assert.equal(loaded.collected, true);
  assert.notEqual(loaded.refund_status, 'owed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a chat settle books the payment amount and is not owed', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const ref = paymentRef('chat-amount');
  const amount = String(BigInt(STAMP_FEE_UNITS) + 3000n);
  const recorded = await recordSettleBookRow({
    taskId: 'chat-amount',
    paymentRef: ref,
    amount,
    payer: PAYER,
    model: 'openai/gpt-4o-mini',
    hub: 'openai',
    ledger,
    registry: registry(),
    agentId: 1,
  });
  assert.equal(recorded.ok, true, recorded.reason);
  const live = ledger.findByRef(ref);
  assert.equal(live.amount, amount);
  assert.equal(live.settled_amount, undefined);
  assert.equal(live.collected, true);
  assert.notEqual(live.refund_status, 'owed');
  assert.equal(live.refund, undefined);
  const rowLine = readLines(dir).find((line) => line.record_kind == null && line.payment_ref === ref);
  assert.equal(rowLine.amount, amount);
  assert.equal(rowLine.settled_amount, undefined);
  const again = await reload(dir);
  const loaded = again.findByRef(ref);
  assert.equal(loaded.amount, amount);
  assert.equal(loaded.settled_amount, undefined);
  assert.notEqual(loaded.refund_status, 'owed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a refund above the cap records capped_excess_amount and bumps the counter', async () => {
  resetUsageSettledHealthForTest();
  const clean = await fetch(`${base}/health`);
  const cleanBody = await clean.json();
  assert.equal(clean.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanBody, 'refund_amount_capped'), false);
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'cap-settled', '2000');
  const entry = ledger.findByTask(row.taskId);
  ledger.persistStateUpdate(row.taskId, { settled_amount: '5000' });
  entry.settled_amount = '5000';
  const before = refundAmountCappedCount();
  const logs = [];
  const originalWarn = logger.warn;
  mock.method(logger, 'warn', (obj, msg) => {
    logs.push({ obj, msg });
    return originalWarn.call(logger, obj, msg);
  });
  try {
    markRefundOwed(ledger, {
      taskId: row.taskId,
      amount: '9000',
      payer: PAYER,
      paymentRef: row.ref,
    });
    const live = ledger.findByTask(row.taskId);
    assert.equal(live.amount, '5000');
    assert.ok(live.refund);
    assert.equal(live.refund.amount, '5000');
    assert.equal(live.refund.capped_excess_amount, '4000');
    assert.equal(live.refund.excess_amount, undefined);
    assert.equal(refundAmountCappedCount() - before, 1);
    const warned = logs.filter((line) => line.msg === 'refund_amount_capped');
    assert.equal(warned.length, 1);
    const hash = crypto.createHash('sha256').update(row.ref).digest('hex');
    assert.equal(warned[0].obj.payment_ref_hash, hash);
    assert.equal(Object.prototype.hasOwnProperty.call(warned[0].obj, 'payment_ref'), false);
    assert.equal(JSON.stringify(warned[0].obj).includes(row.ref), false);
    assert.equal(JSON.stringify(warned[0].obj).includes(PAYER), false);
    const health = await fetch(`${base}/health`);
    const healthBody = await health.json();
    assert.equal(health.status, 200);
    assert.equal(healthBody.refund_amount_capped, 1);
    const paired = publicHealthBody({ refundPersistFailures: 2, refundAmountCapped: 1 });
    const keys = Object.keys(paired);
    assert.equal(keys.indexOf('refund_amount_capped'), keys.indexOf('refund_persist_failures') + 1);
    assert.equal(publicHealthBody({ refundAmountCapped: 0 }).refund_amount_capped, undefined);
    const again = await reload(dir);
    const loaded = again.findByTask(row.taskId);
    assert.equal(loaded.settled_amount, '5000');
    assert.equal(loaded.amount, live.amount);
    assert.ok(loaded.refund);
    assert.equal(loaded.refund.amount, live.refund.amount);
    assert.equal(loaded.refund.capped_excess_amount, live.refund.capped_excess_amount);
    assert.equal(loaded.refund.excess_amount, undefined);
    assert.equal(refundAmountCappedCount() - before, 1);
  } finally {
    logger.warn.mock.restore();
    resetUsageSettledHealthForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed overpay state line is repaired once on retry', async () => {
  const wallet = Wallet.createRandom();
  const ref = paymentRef('overpay-retry');
  const settled = String(BigInt(STAMP_FEE_UNITS) + 3000n);
  const excess = '3000';
  const fee = String(STAMP_FEE_UNITS);
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const reg = new AgentRegistry();
  let stateAppends = 0;
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      stateAppends += 1;
      if (stateAppends <= 2) {
        const err = new Error('disk');
        err.code = 'EIO';
        throw err;
      }
    }
    return original.call(fs, file, data, ...rest);
  });
  async function once() {
    const timestamp = Math.floor(Date.now() / 1000);
    const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
    return registerAgent({
      agentWallet: wallet.address,
      wallet_signature,
      signature_timestamp: timestamp,
    }, {
      registry: reg,
      ledger,
      ensureRegisterStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: ref, amount: settled, payerWallet: wallet.address },
      }),
    });
  }
  try {
    await assert.rejects(once, (err) => err.code === 'persist_failed');
    await assert.rejects(once, (err) => err.code === 'persist_failed');
    const result = await once();
    assert.equal(result.ok, true, result.message);
    const again = await once();
    assert.equal(again.ok, true, again.message);
    const live = ledger.findByRef(ref);
    assert.equal(live.amount, fee);
    assert.equal(live.collected, true);
    assert.equal(live.settled_amount, settled);
    assert.ok(live.refund);
    assert.equal(live.refund.amount, excess);
    assert.equal(live.refund.reason, 'overpaid');
    assert.equal(stateAppends, 3);
    const lines = readLines(dir).filter((line) => line.record_kind === 'state_update');
    assert.equal(lines.length, 1);
    assert.equal(lines[0].set.settled_amount, settled);
    assert.equal(lines[0].set.refund.amount, excess);
    assert.equal(lines[0].set.collected, undefined);
    assert.equal(lines[0].set.amount, undefined);
    const loaded = (await reload(dir)).findByRef(ref);
    assert.equal(loaded.amount, fee);
    assert.equal(loaded.collected, true);
    assert.equal(loaded.settled_amount, settled);
    assert.ok(loaded.refund);
    assert.equal(loaded.refund.amount, excess);
    assert.equal(totalsOf([loaded]).usdc_sum, fee);
  } finally {
    fs.appendFileSync.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a same-ref retry after a full refund leaves the owed amount', async () => {
  const wallet = Wallet.createRandom();
  const ref = paymentRef('overpay-then-refund');
  const settled = String(BigInt(STAMP_FEE_UNITS) + 3000n);
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const reg = new AgentRegistry();
  async function once(amount, paymentRefValue = ref) {
    const timestamp = Math.floor(Date.now() / 1000);
    const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
    return registerAgent({
      agentWallet: wallet.address,
      wallet_signature,
      signature_timestamp: timestamp,
    }, {
      registry: reg,
      ledger,
      ensureRegisterStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: paymentRefValue, amount: String(amount), payerWallet: wallet.address },
      }),
    });
  }
  const first = await once(settled);
  assert.equal(first.ok, true, first.message);
  const live = ledger.findByRef(ref);
  assert.ok(live.refund);
  assert.equal(live.refund.amount, '3000');
  markRefundOwed(ledger, {
    taskId: live.task_id,
    amount: settled,
    payer: wallet.address,
    paymentRef: ref,
    reason: 'served_nothing',
  });
  const owed = ledger.findByRef(ref);
  assert.ok(owed.refund);
  assert.equal(owed.refund.amount, settled);
  assert.equal(owed.refund.reason, 'served_nothing');
  assert.equal(owed.collected, false);
  const owedAmount = owed.refund.amount;
  const owedReason = owed.refund.reason;
  const rowAmount = owed.amount;
  const linesBefore = readLines(dir).filter((line) => line.record_kind === 'state_update').length;
  const again = await once(settled);
  assert.equal(again.ok, true, again.message);
  const after = ledger.findByRef(ref);
  assert.ok(after.refund);
  assert.equal(after.refund.amount, owedAmount);
  assert.equal(after.refund.reason, owedReason);
  assert.equal(after.amount, rowAmount);
  assert.equal(after.collected, false);
  assert.equal(readLines(dir).filter((line) => line.record_kind === 'state_update').length, linesBefore);
  const loaded = (await reload(dir)).findByRef(ref);
  assert.ok(loaded.refund);
  assert.equal(loaded.refund.amount, owedAmount);
  assert.equal(loaded.refund.reason, owedReason);
  fs.rmSync(dir, { recursive: true, force: true });

  const kept = Wallet.createRandom();
  const keptRef = paymentRef('overpay-settled-kept');
  const keptDir = privateDir();
  const keptLedger = new UsageSettledLedger({ dir: keptDir, persist: true });
  await keptLedger.ready;
  const keptReg = new AgentRegistry();
  async function stamp(registry, book, payment, amount) {
    const timestamp = Math.floor(Date.now() / 1000);
    const wallet_signature = await kept.signMessage(canonicalRegisterPayMessage(kept.address, timestamp));
    return registerAgent({
      agentWallet: kept.address,
      wallet_signature,
      signature_timestamp: timestamp,
    }, {
      registry,
      ledger: book,
      ensureRegisterStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: payment, amount: String(amount), payerWallet: kept.address },
      }),
    });
  }
  assert.equal((await stamp(keptReg, keptLedger, keptRef, settled)).ok, true);
  const keptRow = keptLedger.findByRef(keptRef);
  keptRow.refund.amount = '1';
  const keptRetry = await stamp(keptReg, keptLedger, keptRef, settled);
  assert.equal(keptRetry.ok, true);
  assert.ok(keptLedger.findByRef(keptRef).refund);
  assert.equal(keptLedger.findByRef(keptRef).refund.amount, '1');
  fs.rmSync(keptDir, { recursive: true, force: true });

  const idle = Wallet.createRandom();
  const idleRef = paymentRef('overpay-uncollected');
  const idleDir = privateDir();
  const idleLedger = new UsageSettledLedger({ dir: idleDir, persist: true });
  await idleLedger.ready;
  const idleReg = new AgentRegistry();
  const fee = String(STAMP_FEE_UNITS);
  async function idleStamp(amount, payment) {
    const timestamp = Math.floor(Date.now() / 1000);
    const wallet_signature = await idle.signMessage(canonicalRegisterPayMessage(idle.address, timestamp));
    return registerAgent({
      agentWallet: idle.address,
      wallet_signature,
      signature_timestamp: timestamp,
    }, {
      registry: idleReg,
      ledger: idleLedger,
      ensureRegisterStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: payment, amount: String(amount), payerWallet: idle.address },
      }),
    });
  }
  assert.equal((await idleStamp(fee, idleRef)).ok, true);
  const idleRow = idleLedger.findByRef(idleRef);
  idleRow.collected = false;
  delete idleRow.refund;
  assert.equal((await idleStamp(settled, idleRef)).ok, true);
  assert.equal(idleLedger.findByRef(idleRef).settled_amount, undefined);
  assert.equal(idleLedger.findByRef(idleRef).refund, undefined);
  fs.rmSync(idleDir, { recursive: true, force: true });

  const other = Wallet.createRandom();
  const otherRef = paymentRef('overpay-other-reason');
  const otherDir = privateDir();
  const otherLedger = new UsageSettledLedger({ dir: otherDir, persist: true });
  await otherLedger.ready;
  const otherReg = new AgentRegistry();
  async function otherStamp(amount) {
    const timestamp = Math.floor(Date.now() / 1000);
    const wallet_signature = await other.signMessage(canonicalRegisterPayMessage(other.address, timestamp));
    return registerAgent({
      agentWallet: other.address,
      wallet_signature,
      signature_timestamp: timestamp,
    }, {
      registry: otherReg,
      ledger: otherLedger,
      ensureRegisterStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: otherRef, amount: String(amount), payerWallet: other.address },
      }),
    });
  }
  assert.equal((await otherStamp(fee)).ok, true);
  const otherRow = otherLedger.findByRef(otherRef);
  otherRow.refund = { refund_status: 'owed', amount: fee, reason: 'served_nothing', payment_ref: otherRef };
  assert.equal((await otherStamp(settled)).ok, true);
  assert.ok(otherLedger.findByRef(otherRef).refund);
  assert.equal(otherLedger.findByRef(otherRef).refund.reason, 'served_nothing');
  assert.equal(otherLedger.findByRef(otherRef).refund.amount, fee);
  assert.equal(otherLedger.findByRef(otherRef).settled_amount, undefined);
  fs.rmSync(otherDir, { recursive: true, force: true });
});

test('a failed overpay save tells the client to retry the same request', async () => {
  const ledger = app.locals.__test.usageSettled;
  const wallet = Wallet.createRandom();
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const body = { agentWallet: wallet.address, wallet_signature, signature_timestamp: timestamp };
  const ref = paymentRef('overpay-save-fail');
  const settled = String(BigInt(STAMP_FEE_UNITS) + 3000n);
  setRegisterStampForTests(async () => ({
    ok: true,
    waived: false,
    settlement: { paymentRef: ref, amount: settled, payerWallet: wallet.address },
  }));
  const owedLogs = [];
  const originalError = logger.error;
  mock.method(logger, 'error', (obj, msg) => {
    owedLogs.push({ obj, msg });
    return originalError.call(logger, obj, msg);
  });
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    const paid = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const paidBody = await paid.json();
    assert.equal(paid.status, 409, JSON.stringify(paidBody));
    assert.equal(paidBody.code, 'book_persist_failed');
    assert.match(paidBody.message, /Do not pay again/);
    assert.match(paidBody.message, /Retry the same request without paying again/);
    assert.equal(paid.headers.get('retry-after'), '5');
    const logged = owedLogs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed');
    assert.equal(logged.length >= 1, true);
    const hash = crypto.createHash('sha256').update(ref).digest('hex');
    assert.equal(logged[0].obj.payment_ref_hash, hash);
    const dumped = JSON.stringify(logged[0].obj);
    assert.equal(dumped.includes(ref), false);
    assert.equal(Object.prototype.hasOwnProperty.call(logged[0].obj, 'payment_ref'), false);
    assert.equal(/x-payment/i.test(dumped), false);
    const row = ledger.findByRef(ref);
    assert.ok(row);
    assert.equal(row.collected, true);
    assert.equal(row.settled_amount, undefined);
  } finally {
    fs.appendFileSync.mock.restore();
    logger.error.mock.restore();
    setRegisterStampForTests(null);
    resetUsageSettledHealthForTest();
  }
});

test('a paid amount that is not decimal digits is not an overpay', async () => {
  for (const amount of ['0x7d0', ' 2001', '2001 ', '2001n']) {
    const wallet = Wallet.createRandom();
    const ref = paymentRef(`paid-shape-${amount}`);
    const { dir, ledger, result } = await registerStamp(amount, wallet, ref);
    assert.equal(result.ok, false, amount);
    assert.equal(result.code, 'stamp_underpaid', amount);
    const live = ledger.findByRef(ref);
    if (live) {
      assert.equal(live.settled_amount, undefined);
      assert.notEqual(live.refund?.reason, 'overpaid');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a 40-digit paid amount is owed and a 41-digit amount is not stored', async () => {
  const forty = '9'.repeat(40);
  const fortyOne = '9'.repeat(41);
  assert.equal(/^\d+$/.test(forty), true);
  assert.equal(/^\d+$/.test(fortyOne), true);
  const wallet = Wallet.createRandom();
  const ref = paymentRef('paid-40');
  const paid = await registerStamp(forty, wallet, ref);
  assert.equal(paid.result.ok, true, paid.result.message);
  const live = paid.ledger.findByRef(ref);
  assert.equal(live.amount, String(STAMP_FEE_UNITS));
  assert.equal(live.collected, true);
  assert.equal(live.settled_amount, forty);
  assert.ok(live.refund);
  assert.equal(live.refund.amount, (BigInt(forty) - BigInt(STAMP_FEE_UNITS)).toString());
  fs.rmSync(paid.dir, { recursive: true, force: true });

  const wide = Wallet.createRandom();
  const wideRef = paymentRef('paid-41');
  const over = await registerStamp(fortyOne, wide, wideRef);
  assert.equal(over.result.ok, true, over.result.message);
  const row = over.ledger.findByRef(wideRef);
  assert.equal(row.amount, String(STAMP_FEE_UNITS));
  assert.equal(row.collected, true);
  assert.equal(row.settled_amount, undefined);
  assert.equal(row.refund, undefined);
  fs.rmSync(over.dir, { recursive: true, force: true });
});

test('register stamp settled at 2001 keeps the fee and records the one-unit difference', async () => {
  const wallet = Wallet.createRandom();
  const ref = paymentRef('stamp-2001');
  const settled = String(BigInt(STAMP_FEE_UNITS) + 1n);
  const { dir, ledger, result } = await registerStamp(settled, wallet, ref);
  assert.equal(result.ok, true, result.message);
  const live = ledger.findByRef(ref);
  assert.equal(live.amount, String(STAMP_FEE_UNITS));
  assert.equal(live.collected, true);
  assert.equal(live.settled_amount, settled);
  assert.equal(live.refund.refund_status, 'owed');
  assert.equal(live.refund.amount, '1');
  assert.equal(live.refund.reason, 'overpaid');
  assert.equal(live.refund.payer, wallet.address);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a refund one unit above a settled amount of 5000 records the one-unit refused amount', async () => {
  resetUsageSettledHealthForTest();
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'cap-5001', '2000');
  const entry = ledger.findByTask(row.taskId);
  ledger.persistStateUpdate(row.taskId, { settled_amount: '5000' });
  entry.settled_amount = '5000';
  const before = refundAmountCappedCount();
  markRefundOwed(ledger, {
    taskId: row.taskId,
    amount: '5001',
    payer: PAYER,
    paymentRef: row.ref,
  });
  const live = ledger.findByTask(row.taskId);
  assert.equal(live.amount, '5000');
  assert.equal(live.refund.amount, '5000');
  assert.equal(live.refund.capped_excess_amount, '1');
  assert.equal(refundAmountCappedCount() - before, 1);
  fs.rmSync(dir, { recursive: true, force: true });
  resetUsageSettledHealthForTest();
});

test('a refund equal to the cap stays at the cap without a refused amount', async () => {
  resetUsageSettledHealthForTest();
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'cap-equal', '2000');
  const entry = ledger.findByTask(row.taskId);
  ledger.persistStateUpdate(row.taskId, { settled_amount: '5000' });
  entry.settled_amount = '5000';
  const before = refundAmountCappedCount();
  markRefundOwed(ledger, {
    taskId: row.taskId,
    amount: '5000',
    payer: PAYER,
    paymentRef: row.ref,
  });
  const live = ledger.findByTask(row.taskId);
  assert.equal(live.amount, '5000');
  assert.ok(live.refund);
  assert.equal(live.refund.amount, '5000');
  assert.equal(live.refund.capped_excess_amount, undefined);
  assert.equal(refundAmountCappedCount() - before, 0);
  const loaded = (await reload(dir)).findByTask(row.taskId);
  assert.equal(loaded.amount, '5000');
  assert.ok(loaded.refund);
  assert.equal(loaded.refund.amount, '5000');
  assert.equal(loaded.refund.capped_excess_amount, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
  resetUsageSettledHealthForTest();
});

test('a non-digit settled_amount is ignored on reload', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'settled-nondigit', '2000');
  writeUpdate(dir, row.taskId, { settled_amount: '12ab' });
  writeUpdate(dir, row.taskId, { settled_amount: ' 5000' });
  writeUpdate(dir, row.taskId, { settled_amount: '0x10' });
  const loaded = (await reload(dir)).findByTask(row.taskId);
  assert.equal(loaded.settled_amount, undefined);
  assert.equal(loaded.amount, '2000');
  assert.equal(loaded.collected, true);
  assert.equal(totalsOf([loaded]).usdc_sum, '2000');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a non-digit refused amount is ignored and a legacy excess_amount still loads', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'refused-nondigit', '2000');
  writeUpdate(dir, row.taskId, {
    settled_amount: '9000',
    refund: {
      refund_status: 'owed',
      amount: '2000',
      payer: PAYER,
      payment_ref: row.ref,
      excess_amount: '12ab',
      capped_excess_amount: ' 4000',
    },
  });
  const ignored = (await reload(dir)).findByTask(row.taskId);
  assert.equal(ignored.refund.amount, '2000');
  assert.equal(ignored.refund.capped_excess_amount, undefined);
  assert.equal(ignored.refund.excess_amount, undefined);
  writeUpdate(dir, row.taskId, {
    refund: {
      refund_status: 'owed',
      amount: '2000',
      payer: PAYER,
      payment_ref: row.ref,
      excess_amount: '4000',
    },
  });
  const legacy = (await reload(dir)).findByTask(row.taskId);
  assert.equal(legacy.refund.amount, '2000');
  assert.equal(legacy.refund.capped_excess_amount, '4000');
  assert.equal(legacy.refund.excess_amount, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('both capped_excess_amount and legacy excess_amount keep the capped value', async () => {
  const dir = privateDir();
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const row = await appendRow(ledger, 'both-excess', '2000');
  writeUpdate(dir, row.taskId, {
    settled_amount: '9000',
    refund: {
      refund_status: 'owed',
      amount: '5000',
      payer: PAYER,
      payment_ref: row.ref,
      capped_excess_amount: '4000',
      excess_amount: '1111',
    },
  });
  const loaded = (await reload(dir)).findByTask(row.taskId);
  assert.ok(loaded.refund);
  assert.equal(loaded.refund.amount, '5000');
  assert.equal(loaded.refund.capped_excess_amount, '4000');
  assert.equal(loaded.refund.excess_amount, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pre-761 journals still load with the same totals', async () => {
  const dir = privateDir();
  const kept = paymentRef('pre761-kept');
  const owed = paymentRef('pre761-owed');
  const row = (taskId, ref, seq) => ({
    task_id: taskId,
    agent_id: 1,
    seq,
    book_chain: { seq },
    amount: '2000',
    payment_ref: ref,
    collected: true,
    evidence: 'collected',
    rail: 'usdc',
  });
  fs.writeFileSync(fileOf(dir), `${JSON.stringify(row('kept', kept, 1))}\n${JSON.stringify(row('owed', owed, 2))}\n`);
  writeUpdate(dir, 'kept', { model: 'chit402/register', hub: 'chit' });
  writeUpdate(dir, 'owed', {
    refund_status: 'owed',
    collected: false,
    evidence: 'refund_owed',
    amount: '2000',
    refund: {
      refund_status: 'owed',
      amount: '2000',
      payer: PAYER,
      payment_ref: owed,
    },
  });
  const loaded = await reload(dir);
  const keptRow = loaded.findByTask('kept');
  const owedRow = loaded.findByTask('owed');
  assert.equal(keptRow.amount, '2000');
  assert.equal(keptRow.collected, true);
  assert.equal(keptRow.model, 'chit402/register');
  assert.equal(owedRow.collected, false);
  assert.equal(owedRow.refund_status, 'owed');
  assert.equal(owedRow.settled_amount, undefined);
  assert.equal(totalsOf(loaded.entries).usdc_sum, '2000');
  assert.equal(totalsOf(loaded.entries).count, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a space-padded wallet that differs from the payer is payer_mismatch', async () => {
  const ledger = app.locals.__test.usageSettled;
  const wallet = Wallet.createRandom();
  const other = Wallet.createRandom();
  assert.notEqual(wallet.address.toLowerCase(), other.address.toLowerCase());
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  const body = {
    agentWallet: ` ${wallet.address} `,
    wallet_signature,
    signature_timestamp: timestamp,
  };
  const ref = paymentRef('padded-mismatch');
  setRegisterStampForTests(async () => ({
    ok: true,
    waived: false,
    settlement: { paymentRef: ref, amount: String(STAMP_FEE_UNITS), payerWallet: other.address },
  }));
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    const paid = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const paidBody = await paid.json();
    assert.equal(paid.status, 409, JSON.stringify(paidBody));
    assert.equal(paidBody.code, 'payer_mismatch', JSON.stringify(paidBody));
  } finally {
    fs.appendFileSync.mock.restore();
    setRegisterStampForTests(null);
    resetUsageSettledHealthForTest();
  }
});

async function signedRegister(wallet) {
  const timestamp = Math.floor(Date.now() / 1000);
  const wallet_signature = await wallet.signMessage(canonicalRegisterPayMessage(wallet.address, timestamp));
  return {
    agentWallet: wallet.address,
    wallet_signature,
    signature_timestamp: timestamp,
  };
}
