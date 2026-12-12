/**
 * Book row state survives a restart as append-only state_update lines.
 * Offline. Dummy test issuer key only. No network.
 */
import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
const { url: facUrl, close: closeFac } = await startMockFacilitator();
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
} = await import('../src/usage-settled.js');
const { bookRowHash, verifyBookSeq, analyzeSeq } = await import('../src/book-seq.js');
const { totalsOf, buildBookExportCsv } = await import('../src/agent-book.js');
const { initIssuerSigner, _setIssuerSignerForTest } = await import('../src/issuer-signer.js');
const { AgentRegistry, registerAgent, canonicalRegisterPayMessage } = await import('../src/agent-registry.js');
const { registerRefundPersistHold, createApp } = await import('../src/server.js');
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

before(async () => {
  resetHubCatalogCache();
  await initAIListener();
  const app = await createApp();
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
  write(row.taskId, { model: 'first/model', hub: 'first' });
  fs.appendFileSync(file, '{"record_kind":"state_update",\n');
  write('task-does-not-exist', { model: 'nope/model', hub: 'nope' });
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
    'src/v13-issue.js': '3d510f33a834327b471144e53d07d02e2fffb5615260ca6cf4afdc5f9af885ba',
    'src/v13-anchor-scheduler.js': '5d7df7ecccba0f466d5677bb4b370e08c3a6ea77dd15d82f3e0f45835bf1e66e',
    'src/v13-retire.js': '9b3e9411b15c7f391d03dee8e691ca47eec2525bfd459b1acc3a57520f5802d2',
    'test/v13-wiring.test.mjs': '3f0bfee5e173b6397c5a9c6ec89358257b2f5c9be2658d81e477a3c6badace5a',
    'src/receipt.js': 'd243a6a3ae86bfb0e4d3f088bcf83b4acdade7f68ce808cd143b826f4816f65a',
    'src/book-seq.js': 'ef8f814d11f3394919104c5d61a6d60206e11497a7835b4f15970fdf99ca2e4c',
    'src/v11-seal.js': 'bd73d4d217cdf6e5d7d51e1c6507faf2b7f9da4b3642ea8aaaeae3da6b768d62',
    'src/task-store.js': '5b7a45f927c5daf8e4b16fa251bf5a7039cb926dcf9b528e0bdad1e6fe5c8971',
    'src/agent-registry.js': '7e9d3f076ec11958e5fd59a687392e30a0044b90465649a62f344034e2f969dd',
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
    held = registerRefundPersistHold(err, 'http://127.0.0.1');
  } finally {
    logger.error.mock.restore();
  }
  assert.equal(logs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed').length, 1);
  assert.equal(JSON.stringify(logs).includes(ref), false);
  assert.equal(JSON.stringify(logs).includes('task-'), false);
  assert.ok(held);
  assert.notEqual(held.status, 500);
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
