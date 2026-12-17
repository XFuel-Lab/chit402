import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';

import { AgentRegistry } from '../src/agent-registry.js';
import { UsageSettledLedger, entryQualifiesForCap, BOOK_EVIDENCE, deriveEvidence, markRefundOwed, resetUsageSettledHealthForTest } from '../src/usage-settled.js';
import { initIssuerSigner, _setIssuerSignerForTest } from '../src/issuer-signer.js';
import logger from '../src/logger.js';
import { STAMP_FEE_UNITS } from '../src/pricing.js';
import { bindBookVerifier } from '../src/agent-book.js';
import { FIRST_STAMP_CAP, boardStampAcceptsOverpay, noteFirstBoardStampOverpay, resetBoardStampAmountMemoryForTests } from '../src/board-posts.js';
import { evmAuthorizationHeader, solanaAuthorizationHeader } from './sdk-payment-header.mjs';
import { settledReplayDecision } from '../src/x402-settle.js';
import { withStampAttempt } from '../src/x402-server.js';
import { ChallengeStore } from '../src/x402-adapter.js';
import { DurableChallengeStore, setActiveChallengeStore } from '../src/x402-durable-store.js';
import { BoardJobStore, JOB_BUDGET_MAX, authorizeInbound, awardBoardBid, buildJobPayoutReceipt, challengeBoardJob, createBoardJob, deliverBoardJob, feeLegAmount, getAgentRecord, getBoardJob, ingestExternalCompletion, payBoardJob, placeBoardBid, revealBoardJob, sha256Prefixed } from '../src/board-jobs.js';
import { STAMP_OWED_RETRY_MESSAGE, resetBoardStampOverpayMemoryForTests, settlementPayer, stampOverpayPersistHold } from '../src/stamp-overpay.js';
import { registerBoardJobRoutes } from '../src/board-job-routes.js';
import config from '../src/config.js';
import { decodeReceiptClaims } from '../src/receipt.js';

const WALLET = `0x${'ab'.repeat(20)}`;
const OTHER = `0x${'cd'.repeat(20)}`;
const TREASURY = `0x${'11'.repeat(20)}`;

function world() {
  const registry = new AgentRegistry();
  const ledger = new UsageSettledLedger();
  const jobs = new BoardJobStore();
  const poster = registry.allocate();
  registry.bindWallet(poster.agent_id, { agentWallet: WALLET });
  const bidder = registry.allocate();
  registry.bindWallet(bidder.agent_id, { agentWallet: OTHER });
  return { registry, ledger, jobs, poster, bidder };
}

function stampOk() {
  let calls = 0;
  return {
    calls: () => calls,
    async ensure() {
      calls += 1;
      return {
        ok: true,
        waived: false,
        settlement: { paymentRef: `base:stamp${calls}${crypto.randomBytes(3).toString('hex')}`, amount: '2000', payer: WALLET },
      };
    },
  };
}

function deps(ctx, actor, extra = {}) {
  return {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    actor,
    baseUrl: 'https://api.chit402.com',
    reqHost: 'api.chit402.com',
    chitPayTo: TREASURY,
    ...extra,
  };
}

async function sdkOverpayStamp(amount = '5000') {
  const header = await evmAuthorizationHeader(amount);
  const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  const value = String(decoded.authorization.message.value);
  const payer = decoded.authorization.message.from;
  const ref = `base:sdk-${crypto.randomBytes(4).toString('hex')}`;
  let calls = 0;
  return {
    ref,
    calls: () => calls,
    async ensure() {
      calls += 1;
      return { ok: true, waived: false, settlement: { paymentRef: ref, amount: value, payer } };
    },
  };
}

function fillFirstAmountMap() {
  for (let i = 0; i < FIRST_STAMP_CAP; i += 1) {
    assert.equal(noteFirstBoardStampOverpay({ settlement: { amount: '8000' } }, `base:job-cap-${i}`), true);
  }
}

function futureDeadline() {
  return new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
}

async function openJob(ctx, stamp = stampOk()) {
  const created = await createBoardJob({
    text: 'Summarize the receipt and stop.',
    budget: '5000000',
    deadline: futureDeadline(),
    acceptance_test: 'Names the amount.',
  }, deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  assert.equal(created.status, 201, created.message);
  return { created, stamp, id: created.body.job.id };
}

function legs() {
  let header = false;
  return {
    arm() { header = true; },
    async settle(spec) {
      if (spec.challengeOnly || !header) {
        return {
          ok: false,
          status: 402,
          error: 'job_payment_required',
          message: 'payment required',
          challenge: {
            x402Version: 2,
            leg: spec.leg,
            payTo: spec.payTo,
            maxAmountRequired: String(spec.amount),
          },
        };
      }
      header = false;
      return {
        ok: true,
        settlement: {
          paymentRef: `base:${spec.leg}${crypto.randomBytes(4).toString('hex')}`,
          amount: String(spec.amount),
          quotedAmount: String(spec.amount),
          settledAmount: String(spec.amount),
          route: spec.route,
          payer: WALLET,
          payTo: spec.payTo,
        },
      };
    },
  };
}

test('job cap is $25 and the close fee is the stamp plus 1%', () => {
  assert.equal(JOB_BUDGET_MAX, 25_000_000n);
  assert.equal(feeLegAmount(1_000_000n), 12_000n);
  assert.equal(feeLegAmount('1000000'), 12000n);
});

test('post, bid, award, deliver, then one leg does not issue a receipt', async () => {
  const ctx = world();
  const stamp = stampOk();
  const { id } = await openJob(ctx, stamp);
  assert.equal(stamp.calls(), 1);

  const secret = await createBoardJob({
    text: 'sk-live-secret-key',
    budget: '1000',
    deadline: futureDeadline(),
  }, deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  assert.equal(secret.status, 400);
  assert.equal(secret.error, 'secret_rejected');
  assert.equal(stamp.calls(), 1);

  const over = await createBoardJob({
    text: 'too big',
    budget: '26000000',
    deadline: futureDeadline(),
  }, deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  assert.equal(over.status, 400);
  assert.equal(over.error, 'budget_cap');

  const self = await placeBoardBid(id, { price: '1000000', pitch: 'I can do it' }, deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  assert.equal(self.status, 409);
  assert.equal(stamp.calls(), 1);

  const bid = await placeBoardBid(id, { price: '1000000', pitch: 'Two pages, plain text.' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(bid.status, 201);
  const bidId = bid.body.bid_id;
  const revise = await placeBoardBid(id, { price: '900000', pitch: 'Revised once.' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(revise.status, 200);
  const again = await placeBoardBid(id, { price: '800000', pitch: 'no' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(again.status, 409);

  const awarded = await awardBoardBid(id, { bid_id: bidId }, deps(ctx, ctx.poster));
  assert.equal(awarded.status, 200);
  assert.equal(awarded.body.job.status, 'awarded');
  assert.equal(awarded.body.job.bids.filter((b) => b.status === 'awarded').length, 1);

  const early = await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: async () => ({ ok: true, settlement: {} }) }));
  assert.equal(early.status, 409);
  assert.equal(early.error, 'hash_required');

  const output = 'the amount is one dollar';
  const hash = sha256Prefixed(output);
  const delivered = deliverBoardJob(id, { output_sha256: hash, preview: 'one dollar' }, deps(ctx, ctx.bidder));
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.job.output_commitment.hash, hash);
  assert.equal(delivered.body.job.payout, null);

  const pay = legs();
  const challenge = await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: pay.settle }));
  assert.equal(challenge.status, 402);
  assert.equal(challenge.challenge.payTo, OTHER);
  pay.arm();
  const winnerOnly = await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: pay.settle }));
  assert.equal(winnerOnly.status, 402);
  assert.equal(winnerOnly.error, 'fee_payment_required');
  assert.equal(winnerOnly.winner_settled, true);
  const mid = getBoardJob(id, { jobs: ctx.jobs });
  assert.equal(mid.body.job.payout, null);
  assert.equal(mid.body.job.status, 'delivered');
});

test('both legs issue one signed receipt on both books and reveal checks the hash', async () => {
  const ctx = world();
  const { id } = await openJob(ctx);
  const bid = await placeBoardBid(id, { price: '1000000', pitch: 'ready' }, deps(ctx, ctx.bidder, { ensureStamp: stampOk().ensure }));
  await awardBoardBid(id, { bid_id: bid.body.bid_id }, deps(ctx, ctx.poster));
  const output = 'delivered work';
  const hash = sha256Prefixed(output);
  deliverBoardJob(id, { output_sha256: hash, preview: 'work' }, deps(ctx, ctx.bidder));

  const pay = legs();
  pay.arm();
  const first = await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: pay.settle }));
  assert.equal(first.status, 402);
  pay.arm();
  const stored = [];
  const paid = await payBoardJob(id, deps(ctx, ctx.poster, {
    settleLeg: pay.settle,
    persistTask: (task) => stored.push(task),
  }));
  assert.equal(paid.status, 200, paid.message);
  const payout = paid.body.payout;
  assert.equal(payout.payer_wallet.toLowerCase(), WALLET);
  assert.equal(payout.winner_wallet.toLowerCase(), OTHER);
  assert.match(payout.payment_ref, /^base:winner/);
  assert.equal(payout.amount, '1000000');
  assert.equal(payout.output_commitment.hash, hash);
  assert.equal(payout.output_commitment.kind, 'sha256');
  assert.equal(payout.verify_url, `https://api.chit402.com/receipt/${payout.task_id.replace(/^xfuel-/, 'chit-')}`);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].intent.paymentRef, payout.payment_ref);
  assert.equal(stored[0].outputHash, hash);

  const claims = decodeReceiptClaims(paid.body.receipt);
  assert.equal(claims.caller_binding.payer_wallet.toLowerCase(), WALLET);
  assert.equal(claims.payment.ref, payout.payment_ref);
  assert.equal(claims.payment.gross_amount, '1000000');
  assert.equal(claims.payment.payee.toLowerCase(), OTHER);
  assert.equal(claims.fulfillment.output_commitment.hash, hash);
  assert.ok(paid.body.receipt.issuer_signature.jws);

  const closes = ctx.ledger.entries.filter((e) => e.event === 'board_close');
  assert.equal(closes.length, 2);
  assert.equal(closes[0].board.verify_url, closes[1].board.verify_url);
  assert.equal(closes[0].board.verify_url, payout.verify_url);
  for (const row of closes) {
    assert.equal(entryQualifiesForCap(row), false);
    assert.equal(deriveEvidence(row), BOOK_EVIDENCE.BOARD_CLOSE);
  }
  const publicJob = getBoardJob(id, { jobs: ctx.jobs }).body.job;
  assert.equal(publicJob.payout.verify_url, payout.verify_url);
  assert.equal(JSON.stringify(publicJob).includes(output), false);

  const bad = revealBoardJob(id, { output: 'other work' }, deps(ctx, ctx.bidder));
  assert.equal(bad.status, 409);
  const closed = revealBoardJob(id, { output }, deps(ctx, ctx.bidder));
  assert.equal(closed.status, 200);
  assert.equal(closed.body.job.status, 'closed');
  assert.equal(closed.body.job.outcome, 'paid');
  assert.equal(closed.body.payout.verify_url, payout.verify_url);

  const again = await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: pay.settle }));
  assert.equal(again.body.idempotent, true);
});

test('a challenged job counts as paid, not delivered, and a mutual pair is related', async () => {
  const ctx = world();
  const { id } = await openJob(ctx);
  const bid = await placeBoardBid(id, { price: '1000000' }, deps(ctx, ctx.bidder, { ensureStamp: stampOk().ensure }));
  await awardBoardBid(id, { bid_id: bid.body.bid_id }, deps(ctx, ctx.poster));
  const hash = sha256Prefixed('hidden');
  deliverBoardJob(id, { output_sha256: hash }, deps(ctx, ctx.bidder));
  const pay = legs();
  pay.arm();
  await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: pay.settle }));
  pay.arm();
  await payBoardJob(id, deps(ctx, ctx.poster, { settleLeg: pay.settle }));
  const challenged = challengeBoardJob(id, deps(ctx, ctx.poster));
  assert.equal(challenged.body.job.outcome, 'paid_not_delivered');
  const card = getAgentRecord(ctx.bidder.agent_id, {}, deps(ctx, null));
  assert.equal(card.body.record.paid_not_delivered, 1);
  assert.equal(card.body.record.jobs_won_independent, 0);

  revealBoardJob(id, { output: 'hidden' }, deps(ctx, ctx.bidder));
  const won = getAgentRecord(ctx.bidder.agent_id, {}, deps(ctx, null));
  assert.equal(won.body.record.jobs_won_independent, 1);
  assert.equal(won.body.record.earned_range, '$0–10');

  const back = await createBoardJob({
    text: 'return job',
    budget: '2000000',
    deadline: futureDeadline(),
  }, deps(ctx, ctx.bidder, { ensureStamp: stampOk().ensure }));
  const backBid = await placeBoardBid(back.body.job.id, { price: '1000000' }, deps(ctx, ctx.poster, { ensureStamp: stampOk().ensure }));
  const awarded = await awardBoardBid(back.body.job.id, { bid_id: backBid.body.bid_id }, deps(ctx, ctx.bidder));
  assert.equal(awarded.body.job.related, true);
});

test('inbound completion returns a Chit receipt and replays the same verify_url', async () => {
  const ctx = world();
  const prev = process.env.CHIT_BOARD_INBOUND_SECRET;
  process.env.CHIT_BOARD_INBOUND_SECRET = 'inbound-test-secret';
  try {
    const denied = await ingestExternalCompletion({
      source: 'daydreams',
      external_id: 'task-1',
      payer: WALLET,
      payee: OTHER,
      amount: '2500000',
      payment_ref: 'base:0xabc123',
      output_hash: sha256Prefixed('market output'),
    }, deps(ctx, null, { inboundAuth: authorizeInbound('nope') }));
    assert.equal(denied.status, 403);

    const hash = sha256Prefixed('market output');
    const body = {
      source: 'agent.market',
      external_id: 'near-9',
      payer: WALLET,
      payee: OTHER,
      amount: '2500000',
      payment_tx: '5solanaTx111',
      network: 'solana',
      output_hash: hash,
    };
    const created = await ingestExternalCompletion(body, deps(ctx, null, { inboundAuth: authorizeInbound('inbound-test-secret') }));
    assert.equal(created.status, 201);
    assert.match(created.body.verify_url, /^https:\/\/api\.chit402\.com\/receipt\//);
    const claims = decodeReceiptClaims(created.body.receipt);
    assert.equal(claims.payment.ref, 'solana:5solanaTx111');
    assert.equal(claims.payment.gross_amount, '2500000');
    assert.equal(claims.caller_binding.payer_wallet.toLowerCase(), WALLET);
    assert.equal(claims.payment.payee.toLowerCase(), OTHER);
    assert.equal(claims.fulfillment.output_commitment.hash, hash);
    const replay = await ingestExternalCompletion(body, deps(ctx, null, { inboundAuth: authorizeInbound('inbound-test-secret') }));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent, true);
    assert.equal(replay.body.payout.verify_url, created.body.verify_url);
    const closes = ctx.ledger.entries.filter((e) => e.event === 'board_close');
    assert.equal(closes.length, 2);
  } finally {
    if (prev == null) delete process.env.CHIT_BOARD_INBOUND_SECRET;
    else process.env.CHIT_BOARD_INBOUND_SECRET = prev;
  }
});

test('buildJobPayoutReceipt does not invent a new signed schema', async () => {
  const built = await buildJobPayoutReceipt({
    taskId: 'xfuel-job-example',
    payerWallet: WALLET,
    paymentRef: 'base:0xexample',
    amount: '1000000',
    winnerWallet: OTHER,
    outputHash: sha256Prefixed('example'),
    baseUrl: 'https://api.chit402.com',
    reqHost: 'api.chit402.com',
  });
  const claims = decodeReceiptClaims(built.receipt);
  assert.equal(claims.iss, 'chit402');
  assert.equal(Object.prototype.hasOwnProperty.call(claims, 'merkle_witness'), false);
  assert.ok(claims.fulfillment.output_commitment);
  assert.equal(built.receipt.verify_url, 'https://api.chit402.com/receipt/chit-job-example');
});

test('HTTP pay challenge names the winner wallet, then the treasury', async () => {
  const prevPayTo = config.x402.payTo;
  config.x402.payTo = TREASURY;
  const ctx = world();
  const { id } = await openJob(ctx);
  const bid = await placeBoardBid(id, { price: '1000000', pitch: 'ok' }, deps(ctx, ctx.bidder, { ensureStamp: stampOk().ensure }));
  await awardBoardBid(id, { bid_id: bid.body.bid_id }, deps(ctx, ctx.poster));
  deliverBoardJob(id, { output_sha256: sha256Prefixed('http') }, deps(ctx, ctx.bidder));

  let calls = 0;
  const app = express();
  app.use(express.json());
  registerBoardJobRoutes(app, {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: async (req, spec) => {
      calls += 1;
      const header = req.headers?.['payment-signature'] || req.headers?.['x-payment'];
      if (!header) {
        return { kind: 'challenge', body: { x402Version: 2, accepts: [{ payTo: spec.payTo, maxAmountRequired: spec.amount }] } };
      }
      return {
        kind: 'settled',
        confirmed: true,
        paymentRef: `base:http${calls}`,
        quotedAmount: spec.amount,
        settledAmount: spec.amount,
        route: spec.resource || spec.route || null,
        payerWallet: WALLET,
        payTo: spec.payTo || config.x402.payTo,
      };
    },
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
    chitPayTo: TREASURY,
    persistTask: () => {},
    signingSecret: null,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const first = await fetch(`${base}/v1/board/jobs/${id}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XFuel-Session': ctx.poster.session },
      body: '{}',
    });
    assert.equal(first.status, 402);
    const firstBody = await first.json();
    assert.equal(firstBody.accepts[0].payTo, OTHER);
    assert.equal(firstBody.legs.winner.settled, false);

    const second = await fetch(`${base}/v1/board/jobs/${id}/pay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-XFuel-Session': ctx.poster.session,
        'PAYMENT-SIGNATURE': 'winner-proof',
      },
      body: '{}',
    });
    assert.equal(second.status, 402);
    const secondBody = await second.json();
    assert.equal(secondBody.winner_settled, true);
    assert.equal(secondBody.legs.fee.pay_to, TREASURY);
    assert.equal(secondBody.accepts[0].payTo, TREASURY);
  } finally {
    config.x402.payTo = prevPayTo;
    server.close();
  }
});

test('job store reloads from disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-jobs-'));
  const ctx = world();
  ctx.jobs = new BoardJobStore({ dir, persist: true });
  const { id } = await openJob(ctx);
  const reloaded = new BoardJobStore({ dir, persist: true });
  assert.equal(reloaded.get(id).untrusted_text, 'Summarize the receipt and stop.');
  fs.rmSync(dir, { recursive: true, force: true });
});

const STAMP_PAYER = `0x${'ef'.repeat(20)}`;
const FEE_TEXT = String(STAMP_FEE_UNITS);
const ABOVE_FEE = String(BigInt(STAMP_FEE_UNITS) + 3000n);

function paidJobStamp(amount, payer = STAMP_PAYER) {
  const ref = `base:jobstamp-${crypto.randomBytes(6).toString('hex')}`;
  return {
    ref,
    async ensure() {
      return { ok: true, waived: false, settlement: { paymentRef: ref, amount: String(amount), payer } };
    },
  };
}

async function persistedJobs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-job-stamp-'));
  fs.chmodSync(dir, 0o700);
  const ctx = world();
  ctx.dir = dir;
  ctx.ledger = new UsageSettledLedger({ dir, persist: true });
  await ctx.ledger.ready;
  return ctx;
}

function jobStateLines(dir) {
  const file = path.join(dir, 'usage-settled.jsonl');
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
    .filter((row) => row.record_kind === 'state_update');
}

function assertJobOwed(row, payer = STAMP_PAYER) {
  assert.ok(row);
  assert.equal(row.amount, FEE_TEXT);
  assert.equal(row.collected, true);
  assert.equal(row.event, 'board_stamp');
  assert.equal(row.settled_amount, ABOVE_FEE);
  assert.equal(row.refund.amount, '3000');
  assert.equal(row.refund.reason, 'overpaid');
  assert.equal(row.refund.refund_status, 'owed');
  assert.equal(row.refund.payer, payer);
}

function jobBody() {
  return {
    text: 'Summarize the receipt and stop.',
    budget: '5000000',
    deadline: futureDeadline(),
    acceptance_test: 'Names the amount.',
  };
}

async function assertJobStampBytes(dir, paymentRef, recordArgs) {
  const lines = fs.readFileSync(path.join(dir, 'usage-settled.jsonl'), 'utf8').split('\n').filter((line) => line.length > 0);
  const index = lines.findIndex((line) => {
    const row = JSON.parse(line);
    return row.payment_ref === paymentRef && row.event === 'board_stamp';
  });
  assert.ok(index >= 0);
  const stampLine = lines[index];
  assert.equal(stampLine.includes('"settled_amount"'), false);
  const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-stamp-ref-'));
  fs.chmodSync(refDir, 0o700);
  const prior = lines.slice(0, index);
  if (prior.length) fs.writeFileSync(path.join(refDir, 'usage-settled.jsonl'), `${prior.join('\n')}\n`);
  const refLedger = new UsageSettledLedger({ dir: refDir, persist: true });
  await refLedger.ready;
  const written = await refLedger.recordBoardEvent(recordArgs);
  assert.equal(written.ok, true, written.reason);
  const refLines = fs.readFileSync(path.join(refDir, 'usage-settled.jsonl'), 'utf8').split('\n').filter((line) => line.length > 0);
  const refStamp = refLines.find((line) => JSON.parse(line).payment_ref === paymentRef && JSON.parse(line).event === 'board_stamp');
  assert.equal(refStamp, stampLine);
  fs.rmSync(refDir, { recursive: true, force: true });
}

async function withFixedJobClock(fn) {
  const real = await initIssuerSigner();
  _setIssuerSignerForTest({
    kind: real.kind,
    kid: real.kid,
    publicJwk: real.publicJwk,
    async sign(input) {
      const message = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const h1 = crypto.createHash('sha256').update('job-stamp-v1').update(message).digest();
      const h2 = crypto.createHash('sha256').update('job-stamp-v2').update(message).digest();
      return Buffer.concat([h1, h2]);
    },
  });
  const fixed = new Date('2026-06-15T12:00:00.000Z');
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed.getTime());
      else super(...args);
    }
    static now() { return fixed.getTime(); }
  };
  try {
    await fn();
  } finally {
    globalThis.Date = RealDate;
    _setIssuerSignerForTest(real);
  }
}

function listenJobs(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('board job and bid stamps paid above the fee record the difference and survive reload', async () => {
  const ctx = await persistedJobs();
  try {
    const jobStamp = paidJobStamp(ABOVE_FEE);
    const created = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: jobStamp.ensure }));
    assert.equal(created.status, 201, created.message);
    assert.equal(JSON.stringify(created.body).includes('settled_amount'), false);
    assert.equal(JSON.stringify(created.body).includes('"refund"'), false);
    assertJobOwed(ctx.ledger.findByRef(jobStamp.ref));
    const bidStamp = paidJobStamp(ABOVE_FEE);
    const bid = await placeBoardBid(created.body.job.id, { price: '1000000', pitch: 'ready' }, deps(ctx, ctx.bidder, { ensureStamp: bidStamp.ensure }));
    assert.equal(bid.status, 201, bid.message);
    assertJobOwed(ctx.ledger.findByRef(bidStamp.ref));
    const reviseStamp = paidJobStamp(ABOVE_FEE);
    const revise = await placeBoardBid(created.body.job.id, { price: '900000', pitch: 'revised' }, deps(ctx, ctx.bidder, { ensureStamp: reviseStamp.ensure }));
    assert.equal(revise.status, 200, revise.message);
    assertJobOwed(ctx.ledger.findByRef(reviseStamp.ref));
    const again = new UsageSettledLedger({ dir: ctx.dir, persist: true });
    await again.ready;
    for (const ref of [jobStamp.ref, bidStamp.ref, reviseStamp.ref]) {
      assertJobOwed(again.findByRef(ref));
    }
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('an exact job and bid stamp row matches a direct stamp write', async () => {
  await withFixedJobClock(async () => {
    const ctx = await persistedJobs();
    try {
      const jobStamp = paidJobStamp(FEE_TEXT);
      const created = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: jobStamp.ensure }));
      assert.equal(created.status, 201, created.message);
      const jobId = created.body.job.id;
      assert.equal(ctx.ledger.findByRef(jobStamp.ref).settled_amount, undefined);
      assert.equal(ctx.ledger.findByRef(jobStamp.ref).refund, undefined);
      await assertJobStampBytes(ctx.dir, jobStamp.ref, {
        agentId: ctx.poster.agent_id,
        kind: 'board_stamp',
        taskId: `board-job-stamp-${jobId}`,
        paymentRef: jobStamp.ref,
        amount: FEE_TEXT,
        collected: true,
        rail: 'usdc',
        board: { job_id: jobId, purpose: 'job_post', waived: false, fee_units: FEE_TEXT },
      });
      const bidStamp = paidJobStamp(FEE_TEXT);
      const bid = await placeBoardBid(jobId, { price: '1000000', pitch: 'exact' }, deps(ctx, ctx.bidder, { ensureStamp: bidStamp.ensure }));
      assert.equal(bid.status, 201, bid.message);
      assert.equal(ctx.ledger.findByRef(bidStamp.ref).refund, undefined);
      await assertJobStampBytes(ctx.dir, bidStamp.ref, {
        agentId: ctx.bidder.agent_id,
        kind: 'board_stamp',
        taskId: `board-bid-stamp-${bid.body.bid_id}-0`,
        paymentRef: bidStamp.ref,
        amount: FEE_TEXT,
        collected: true,
        rail: 'usdc',
        board: { job_id: jobId, bid_id: bid.body.bid_id, purpose: 'bid', waived: false },
      });
      assert.equal(jobStateLines(ctx.dir).length, 0);
      const exactKeys = Object.keys(created.body).sort();
      const overCtx = world();
      const overStamp = paidJobStamp(ABOVE_FEE);
      const over = await createBoardJob(jobBody(), deps(overCtx, overCtx.poster, { ensureStamp: overStamp.ensure }));
      assert.deepEqual(Object.keys(over.body).sort(), exactKeys);
    } finally {
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
  });
});

test('a waived job stamp and a non-digit job amount record nothing', async () => {
  const ctx = world();
  const waived = await createBoardJob(jobBody(), deps(ctx, ctx.poster, {
    ensureStamp: async () => ({ ok: true, waived: true }),
  }));
  assert.equal(waived.status, 201, waived.message);
  const waivedRow = ctx.ledger.entries.find((entry) => entry.event === 'board_stamp');
  assert.equal(waivedRow.collected, false);
  assert.equal(waivedRow.settled_amount, undefined);
  assert.equal(waivedRow.refund, undefined);
  const odd = paidJobStamp('12ab');
  let created;
  await assert.doesNotReject(async () => {
    created = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: odd.ensure }));
  });
  assert.equal(created.status, 201, created.message);
  assert.equal(ctx.ledger.findByRef(odd.ref).amount, FEE_TEXT);
  assert.equal(ctx.ledger.findByRef(odd.ref).settled_amount, undefined);
  const bid = await placeBoardBid(created.body.job.id, { price: '1000000' }, deps(ctx, ctx.bidder, {
    ensureStamp: async () => ({ ok: true, waived: true }),
  }));
  assert.equal(bid.status, 201, bid.message);
  const bidRow = ctx.ledger.entries.find((entry) => entry.board?.purpose === 'bid');
  assert.equal(bidRow.collected, false);
  assert.equal(bidRow.settled_amount, undefined);
});

test('a same-ref job retry leaves the owed difference and a later refund', async () => {
  const ctx = await persistedJobs();
  try {
    const jobStamp = paidJobStamp(ABOVE_FEE);
    const created = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: jobStamp.ensure }));
    assert.equal(created.status, 201, created.message);
    const before = jobStateLines(ctx.dir).length;
    const again = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: jobStamp.ensure }));
    assert.equal(again.status, 201, again.message);
    assert.equal(jobStateLines(ctx.dir).length, before);
    const row = ctx.ledger.findByRef(jobStamp.ref);
    markRefundOwed(ctx.ledger, {
      taskId: row.task_id,
      amount: ABOVE_FEE,
      payer: STAMP_PAYER,
      paymentRef: jobStamp.ref,
      reason: 'served_nothing',
    });
    const lines = jobStateLines(ctx.dir).length;
    await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: jobStamp.ensure }));
    const after = ctx.ledger.findByRef(jobStamp.ref);
    assert.equal(after.refund.reason, 'served_nothing');
    assert.equal(after.refund.amount, ABOVE_FEE);
    assert.equal(jobStateLines(ctx.dir).length, lines);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a second agent reusing a job stamp ref gets their own job', async () => {
  const ctx = world();
  const stamp = paidJobStamp(FEE_TEXT);
  const first = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  assert.equal(first.status, 201, first.message);
  const second = await createBoardJob({ ...jobBody(), text: 'A different job.' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(second.status, 201, second.message);
  assert.notEqual(second.body.job.id, first.body.job.id);
  assert.equal(ctx.jobs.list().length, 2);
  assert.equal(ctx.jobs.get(second.body.job.id).poster_agent_id, ctx.bidder.agent_id);
  const stamps = ctx.ledger.entries.filter((entry) => entry.event === 'board_stamp' && entry.payment_ref === stamp.ref);
  assert.equal(stamps.length, 1);
  assert.equal(Number(stamps[0].agent_id), ctx.poster.agent_id);
  assert.equal(stamps[0].settled_amount, undefined);
});

test('job routes keep the underpaid and wrong-payee hold', async () => {
  const prev = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const ctx = world();
  const app = express();
  app.use(express.json());
  let mode = 'under';
  registerBoardJobRoutes(app, {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: async () => ({
      kind: 'settled',
      confirmed: true,
      paymentRef: `base:job-hold-${mode}`,
      settledAmount: mode === 'under' ? '1999' : ABOVE_FEE,
      payerWallet: STAMP_PAYER,
      payTo: mode === 'payee' ? `0x${'99'.repeat(20)}` : config.x402.payTo,
    }),
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await listenJobs(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const next of ['under', 'payee']) {
      mode = next;
      const res = await fetch(`${base}/v1/board/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-xfuel-session': ctx.poster.session,
          'x-payment': 'dummy',
        },
        body: JSON.stringify(jobBody()),
      });
      const body = await res.json();
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal(body.code || body.error, 'stamp_underpaid');
      assert.equal(body.status, 'refund_owed');
      assert.equal(res.headers.get('retry-after'), null);
      assert.equal(ctx.ledger.entries.some((entry) => entry.event === 'board_stamp'), false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.x402.payTo = prev;
  }
});

test('a failed job stamp state line tells the payer to retry without paying again', async () => {
  const ctx = await persistedJobs();
  const ref = `base:job-persist-${crypto.randomBytes(4).toString('hex')}`;
  let failState = true;
  const original = fs.appendFileSync;
  const logs = [];
  const originalError = logger.error;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (failState && String(data).includes('"record_kind":"state_update"')) {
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
  resetUsageSettledHealthForTest();
  const prev = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const app = express();
  app.use(express.json());
  registerBoardJobRoutes(app, {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: async () => ({
      kind: 'settled',
      confirmed: true,
      paymentRef: ref,
      settledAmount: ABOVE_FEE,
      payerWallet: STAMP_PAYER,
      payTo: config.x402.payTo,
    }),
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await listenJobs(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const headers = {
      'content-type': 'application/json',
      'x-xfuel-session': ctx.poster.session,
      'x-payment': 'dummy',
    };
    const first = await fetch(`${base}/v1/board/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify(jobBody()),
    });
    const firstBody = await first.json();
    assert.equal(first.status, 409, JSON.stringify(firstBody));
    assert.equal(firstBody.code, 'book_persist_failed');
    assert.equal(firstBody.message, 'Do not pay again. Retry the same request without paying again.');
    assert.equal(first.headers.get('retry-after'), '5');
    const logged = logs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed');
    assert.equal(logged.length, 1);
    assert.equal(logged[0].obj.payment_ref_hash, crypto.createHash('sha256').update(ref).digest('hex'));
    assert.equal(JSON.stringify(logged[0]).includes(ref), false);
    assert.equal(ctx.ledger.findByRef(ref).settled_amount, undefined);
    assert.equal(ctx.jobs.list().length, 1);
    failState = false;
    const second = await fetch(`${base}/v1/board/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify(jobBody()),
    });
    const secondBody = await second.json();
    assert.equal(second.status, 201, JSON.stringify(secondBody));
    assert.equal(ctx.jobs.list().length, 1);
    assert.equal(secondBody.job.id, ctx.jobs.list()[0].id);
    assertJobOwed(ctx.ledger.findByRef(ref));
    assert.equal(jobStateLines(ctx.dir).length, 1);
    const third = await fetch(`${base}/v1/board/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify(jobBody()),
    });
    const thirdBody = await third.json();
    assert.equal(third.status, 201, JSON.stringify(thirdBody));
    assert.equal(thirdBody.job.id, secondBody.job.id);
    assert.equal(ctx.jobs.list().length, 1);
    assert.equal(jobStateLines(ctx.dir).length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.appendFileSync.mock.restore();
    logger.error.mock.restore();
    resetUsageSettledHealthForTest();
    config.x402.payTo = prev;
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a failed bid stamp state line tells the payer to retry without paying again', async () => {
  const ctx = await persistedJobs();
  const opened = await openJob(ctx, { async ensure() { return { ok: true, waived: true }; } });
  const ref = `base:bid-persist-${crypto.randomBytes(4).toString('hex')}`;
  let failState = true;
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (failState && String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  resetUsageSettledHealthForTest();
  const prev = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const app = express();
  app.use(express.json());
  registerBoardJobRoutes(app, {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: async () => ({
      kind: 'settled',
      confirmed: true,
      paymentRef: ref,
      settledAmount: ABOVE_FEE,
      payerWallet: STAMP_PAYER,
      payTo: config.x402.payTo,
    }),
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await listenJobs(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const headers = {
      'content-type': 'application/json',
      'x-xfuel-session': ctx.bidder.session,
      'x-payment': 'dummy',
    };
    const first = await fetch(`${base}/v1/board/jobs/${opened.id}/bid`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ price: '1000000', pitch: 'hold' }),
    });
    const firstBody = await first.json();
    assert.equal(first.status, 409, JSON.stringify(firstBody));
    assert.equal(firstBody.code, 'book_persist_failed');
    assert.equal(firstBody.message, 'Do not pay again. Retry the same request without paying again.');
    assert.equal(first.headers.get('retry-after'), '5');
    assert.equal(ctx.ledger.findByRef(ref).settled_amount, undefined);
    const held = ctx.jobs.get(opened.id).bids;
    assert.equal(held.length, 1);
    assert.equal(held[0].revision, 0);
    failState = false;
    const second = await fetch(`${base}/v1/board/jobs/${opened.id}/bid`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ price: '1000000', pitch: 'hold' }),
    });
    const secondBody = await second.json();
    assert.equal(second.status, 201, JSON.stringify(secondBody));
    const bids = ctx.jobs.get(opened.id).bids;
    assert.equal(bids.length, 1);
    assert.equal(bids[0].revision, 0);
    assert.equal(secondBody.bid_id, bids[0].id);
    assertJobOwed(ctx.ledger.findByRef(ref));
    assert.equal(jobStateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.appendFileSync.mock.restore();
    resetUsageSettledHealthForTest();
    config.x402.payTo = prev;
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

function armJobStateFailure() {
  let armed = true;
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    if (armed && String(data).includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  return {
    disarm() { armed = false; },
    restore() { fs.appendFileSync.mock.restore(); },
  };
}

function jobOwedHold(err) {
  return !!(err && err.code === 'persist_failed' && err.owed_line === true);
}

async function diskJobs() {
  const ctx = await persistedJobs();
  ctx.jobs = new BoardJobStore({ dir: ctx.dir, persist: true });
  return ctx;
}

async function durableBidDesk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-bid-restart-'));
  fs.chmodSync(dir, 0o700);
  const registry = new AgentRegistry({ dir, persist: true });
  const poster = registry.allocate();
  registry.bindWallet(poster.agent_id, { agentWallet: WALLET });
  const bidder = registry.allocate();
  registry.bindWallet(bidder.agent_id, { agentWallet: OTHER });
  const ledger = new UsageSettledLedger({ dir, persist: true });
  await ledger.ready;
  const jobs = new BoardJobStore({ dir, persist: true });
  return {
    dir,
    registry,
    ledger,
    jobs,
    poster,
    bidder,
    storeFile: path.join(dir, 'x402-challenges.json'),
  };
}

async function restartJobs(ctx) {
  resetBoardStampOverpayMemoryForTests();
  resetBoardStampAmountMemoryForTests();
  ctx.jobs = new BoardJobStore({ dir: ctx.dir, persist: true });
  ctx.ledger = new UsageSettledLedger({ dir: ctx.dir, persist: true });
  await ctx.ledger.ready;
}

test('a restart writes the open job owed line and delivers the job', async () => {
  const ctx = await diskJobs();
  const stamp = paidJobStamp(ABOVE_FEE);
  const fail = armJobStateFailure();
  try {
    await assert.rejects(
      () => createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure })),
      jobOwedHold,
    );
    assert.equal(ctx.jobs.list().length, 1);
    const id = ctx.jobs.list()[0].id;
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    fail.disarm();
    await restartJobs(ctx);
    const again = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
    assert.equal(again.status, 201, again.message);
    assert.equal(again.body.job.id, id);
    assert.equal(ctx.jobs.list().length, 1);
    assertJobOwed(ctx.ledger.findByRef(stamp.ref));
    assert.equal(jobStateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a restart writes the open bid owed line and delivers the bid', async () => {
  const ctx = await diskJobs();
  const opened = await openJob(ctx, { async ensure() { return { ok: true, waived: true }; } });
  const stamp = paidJobStamp(ABOVE_FEE);
  const fail = armJobStateFailure();
  try {
    await assert.rejects(
      () => placeBoardBid(opened.id, { price: '1000000', pitch: 'restart' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure })),
      jobOwedHold,
    );
    assert.equal(ctx.jobs.get(opened.id).bids.length, 1);
    assert.equal(ctx.jobs.get(opened.id).bids[0].revision, 0);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    fail.disarm();
    await restartJobs(ctx);
    const again = await placeBoardBid(opened.id, { price: '1000000', pitch: 'restart' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
    assert.equal(again.status, 201, again.message);
    const bids = ctx.jobs.get(opened.id).bids;
    assert.equal(bids.length, 1);
    assert.equal(bids[0].revision, 0);
    assert.equal(again.body.bid_id, bids[0].id);
    assertJobOwed(ctx.ledger.findByRef(stamp.ref));
    assert.equal(jobStateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('the first concurrent job amount stays the recorded amount', async () => {
  const ctx = world();
  const ref = `base:job-first-${crypto.randomBytes(4).toString('hex')}`;
  let release;
  let paused = false;
  const original = ctx.ledger.recordBoardEvent.bind(ctx.ledger);
  ctx.ledger.recordBoardEvent = async (spec) => {
    if (spec.kind === 'board_post' && String(spec.taskId || '').startsWith('board-job-')) {
      paused = true;
      await new Promise((resolve) => { release = resolve; });
    }
    return original(spec);
  };
  const stampOf = (amount) => async () => ({
    ok: true,
    waived: false,
    settlement: { paymentRef: ref, amount, payer: STAMP_PAYER },
  });
  const first = createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stampOf('5000') }));
  for (let i = 0; i < 50 && !paused; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(paused, true);
  const second = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stampOf('14000') }));
  release();
  const done = await first;
  assert.equal(second.status, 201, second.message);
  assert.equal(done.status, 201, done.message);
  assert.equal(ctx.jobs.list().length, 1);
  assert.equal(second.body.job.id, done.body.job.id);
  const row = ctx.ledger.findByRef(ref);
  assert.equal(row.settled_amount, '5000');
  assert.equal(row.refund.amount, '3000');
  assert.equal(row.refund.reason, 'overpaid');
});

test('a settled amount longer than the state line does not write the job', async () => {
  const ctx = world();
  const ref = `base:job-wide-${crypto.randomBytes(4).toString('hex')}`;
  const wide = '9'.repeat(41);
  await assert.rejects(
    () => createBoardJob(jobBody(), deps(ctx, ctx.poster, {
      ensureStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: ref, amount: wide, payer: STAMP_PAYER },
      }),
    })),
    (err) => err && err.code === 'overpay_amount',
  );
  assert.equal(ctx.ledger.findByRef(ref), null);
  assert.equal(ctx.jobs.list().length, 0);
  assert.equal(ctx.ledger.entries.some((entry) => entry.event === 'board_stamp'), false);
});

test('a full first-amount map still writes the job stamp row', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    fillFirstAmountMap();
    const stamp = await sdkOverpayStamp();
    const created = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
    assert.equal(created.status, 201, created.message);
    assert.equal(stamp.calls(), 1);
    assert.equal(ctx.jobs.list().length, 1);
    assert.equal(ctx.ledger.findByRef(stamp.ref)?.event, 'board_stamp');
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});

test('a bid past its one revision is refused before a new stamp is collected', async () => {
  const ctx = world();
  const stamp = stampOk();
  const { id } = await openJob(ctx, { async ensure() { return { ok: true, waived: true }; } });
  const first = await placeBoardBid(id, { price: '1000000', pitch: 'first' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(first.status, 201, first.message);
  const revise = await placeBoardBid(id, { price: '900000', pitch: 'revised' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(revise.status, 200, revise.message);
  const calls = stamp.calls();
  const again = await placeBoardBid(id, { price: '800000', pitch: 'again' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
  assert.equal(again.status, 409);
  assert.equal(again.error, 'revision_used');
  assert.equal(stamp.calls(), calls);
  assert.equal(ctx.jobs.get(id).bids.length, 1);
  assert.equal(ctx.jobs.get(id).bids[0].revision, 1);
});

test('a caller-supplied payment ref does not reopen a revised bid', async () => {
  const ctx = world();
  const { id } = await openJob(ctx, { async ensure() { return { ok: true, waived: true }; } });
  const first = paidJobStamp(FEE_TEXT);
  const opened = await placeBoardBid(id, { price: '1000000', pitch: 'first' }, deps(ctx, ctx.bidder, { ensureStamp: first.ensure }));
  assert.equal(opened.status, 201, opened.message);
  const revise = paidJobStamp(ABOVE_FEE);
  const original = ctx.ledger.persistStateUpdate.bind(ctx.ledger);
  ctx.ledger.persistStateUpdate = () => {
    const err = new Error('disk');
    err.code = 'persist_failed';
    throw err;
  };
  await assert.rejects(
    () => placeBoardBid(id, { price: '900000', pitch: 'revised' }, deps(ctx, ctx.bidder, { ensureStamp: revise.ensure })),
    (err) => err && err.code === 'persist_failed',
  );
  ctx.ledger.persistStateUpdate = original;
  const row = ctx.ledger.findByRef(revise.ref);
  assert.equal(row.settled_amount, undefined);
  assert.equal(ctx.jobs.get(id).bids.length, 1);
  assert.equal(ctx.jobs.get(id).bids[0].revision, 1);
  revise.ensure.paymentRef = revise.ref;
  const again = await placeBoardBid(id, { price: '900000', pitch: 'revised' }, deps(ctx, ctx.bidder, { ensureStamp: revise.ensure }));
  assert.equal(again.status, 409);
  assert.equal(again.error, 'revision_used');
  assert.equal(ctx.ledger.findByRef(revise.ref).settled_amount, undefined);
  assert.equal(ctx.jobs.get(id).bids.length, 1);
});

test('a later bid with no settled same-ref decision is refused before a stamp', async () => {
  const ctx = world();
  const { id } = await openJob(ctx, { async ensure() { return { ok: true, waived: true }; } });
  const first = paidJobStamp(FEE_TEXT);
  const opened = await placeBoardBid(id, { price: '1000000', pitch: 'first' }, deps(ctx, ctx.bidder, { ensureStamp: first.ensure }));
  assert.equal(opened.status, 201, opened.message);
  const revise = paidJobStamp(ABOVE_FEE);
  const revised = await placeBoardBid(id, { price: '900000', pitch: 'revised' }, deps(ctx, ctx.bidder, { ensureStamp: revise.ensure }));
  assert.equal(revised.status, 200, revised.message);
  const otherRef = `base:other-${crypto.randomBytes(4).toString('hex')}`;
  let calls = 0;
  const ensure = async () => {
    calls += 1;
    return { ok: true, waived: false, settlement: { paymentRef: otherRef, amount: ABOVE_FEE, payer: STAMP_PAYER } };
  };
  ensure.stampAttempt = { paymentRef: otherRef, settledAmount: ABOVE_FEE, payer: STAMP_PAYER };
  let result;
  try {
    result = await placeBoardBid(id, { price: '800000', pitch: 'again', payment_ref: otherRef }, deps(ctx, ctx.bidder, { ensureStamp: ensure }));
  } catch (err) {
    result = { status: 500, error: err && err.name };
  }
  assert.equal(result.status, 409);
  assert.equal(result.error, 'revision_used');
  assert.equal(calls, 0);
  assert.equal(ctx.jobs.get(id).bids[0].revision, 1);
  assert.equal(ctx.jobs.get(id).bids[0].stamp_refs.includes(otherRef), false);
  assert.equal(ctx.ledger.findByRef(otherRef), null);
});

async function heldBidSameRequest(header, nonce, ref, opts = {}) {
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const ctx = await persistedJobs();
  let handshake = 0;
  let settles = 0;
  let revised = false;
  const fail = armJobStateFailure();
  const prev = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const app = express();
  app.use(express.json());
  registerBoardJobRoutes(app, {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: async (req) => {
      handshake += 1;
      const paid = req.headers['x-payment'];
      const path = req.path || '';
      if (paid === header) {
        if (!path.endsWith('/bid') || store.isSpent(nonce)) {
          return { kind: 'failed', reason: 'payment_replayed', code: 'payment_replayed', preSettle: true };
        }
        settles += 1;
        revised = true;
        const spentResource = opts.resource || path;
        store.put(nonce, {
          amount: FEE_TEXT,
          resource: spentResource,
          state: 'issued',
          expiresAt: Date.now() + 60_000,
        });
        store.markSpent(nonce, {
          txRef: ref,
          amount: ABOVE_FEE,
          payer: STAMP_PAYER,
          payTo: config.x402.payTo,
          quotedAmount: FEE_TEXT,
          paymentHash: crypto.createHash('sha256').update(header, 'utf8').digest('hex'),
          route: spentResource,
        });
        return {
          kind: 'settled',
          confirmed: true,
          paymentRef: ref,
          settledAmount: ABOVE_FEE,
          payerWallet: STAMP_PAYER,
          payTo: config.x402.payTo,
        };
      }
      settles += 1;
      return {
        kind: 'settled',
        confirmed: true,
        paymentRef: `base:fresh-${handshake}`,
        settledAmount: FEE_TEXT,
        payerWallet: STAMP_PAYER,
        payTo: config.x402.payTo,
      };
    },
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await listenJobs(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const opened = await fetch(`${base}/v1/board/jobs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.poster.session,
        'x-payment': 'dummy-job',
      },
      body: JSON.stringify(jobBody()),
    });
    const openedBody = await opened.json();
    assert.equal(opened.status, 201, JSON.stringify(openedBody));
    const first = await fetch(`${base}/v1/board/jobs/${openedBody.job.id}/bid`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.bidder.session,
        'x-payment': 'dummy-bid',
      },
      body: JSON.stringify({ price: '1000000', pitch: 'first' }),
    });
    const firstBody = await first.json();
    assert.equal(first.status, 201, JSON.stringify(firstBody));
    const reviseHeaders = {
      'content-type': 'application/json',
      'x-xfuel-session': ctx.bidder.session,
      'x-payment': header,
      'x-payment-nonce': nonce,
    };
    const revise = await fetch(`${base}/v1/board/jobs/${openedBody.job.id}/bid`, {
      method: 'POST',
      headers: reviseHeaders,
      body: JSON.stringify({ price: '900000', pitch: 'revised', payment_ref: 'client-supplied' }),
    });
    const reviseBody = await revise.json();
    assert.equal(revise.status, 409, JSON.stringify(reviseBody));
    assert.equal(reviseBody.code, 'book_persist_failed');
    assert.equal(revised, true);
    fail.disarm();
    const calls = handshake;
    const settled = settles;
    const again = await fetch(`${base}/v1/board/jobs/${openedBody.job.id}/bid`, {
      method: 'POST',
      headers: reviseHeaders,
      body: JSON.stringify({ price: '900000', pitch: 'revised', payment_ref: 'client-supplied' }),
    });
    const againBody = await again.json();
    if (opts.resource) {
      assert.equal(again.status, 409, JSON.stringify(againBody));
      assert.equal(againBody.error, 'revision_used');
      assert.equal(handshake, calls);
      assert.equal(settles, settled);
      const held = ctx.ledger.findByRef(ref);
      assert.equal(held && held.settled_amount, undefined);
      assert.equal(held && held.refund, undefined);
      return;
    }
    assert.equal(again.status, 200, JSON.stringify(againBody));
    assert.equal(handshake, calls);
    assert.equal(settles, settled);
    assert.equal(ctx.jobs.get(openedBody.job.id).bids.length, 1);
    assertJobOwed(ctx.ledger.findByRef(ref));
    const other = await fetch(`${base}/v1/board/jobs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.poster.session,
        'x-payment': header,
        'x-payment-nonce': nonce,
      },
      body: JSON.stringify(jobBody()),
    });
    const otherBody = await other.json();
    assert.equal(other.status, 409, JSON.stringify(otherBody));
    assert.equal(otherBody.error, 'payment_replayed');
    assert.equal(otherBody.code, 'payment_replayed');
    assert.equal(settles, settled);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fail.restore();
    setActiveChallengeStore(null);
    config.x402.payTo = prev;
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
}

test('a same-request retry of a held revised bid records the owed line without a new settle', async () => {
  const header = await evmAuthorizationHeader(ABOVE_FEE);
  await heldBidSameRequest(header, `0x${'ab'.repeat(32)}`, `base:0x${'cd'.repeat(32)}`);
});

test('a same-request Solana retry of a held revised bid records the owed line without a new settle', async () => {
  const header = solanaAuthorizationHeader(ABOVE_FEE);
  await heldBidSameRequest(header, `sol-nonce-${'ab'.repeat(16)}`, `solana:${'cd'.repeat(32)}`);
});

test('a settled nonce from another route does not reopen a revised bid', async () => {
  const header = await evmAuthorizationHeader(ABOVE_FEE);
  await heldBidSameRequest(header, `0x${'ba'.repeat(32)}`, `base:0x${'dc'.repeat(32)}`, {
    resource: '/v1/chat/completions',
  });
});

function spendReplay(store, nonce, resource, settlement, amount = FEE_TEXT) {
  store.put(nonce, {
    amount,
    resource,
    state: 'issued',
    expiresAt: Date.now() + 60_000,
  });
  if (settlement !== undefined) store.markSpent(nonce, settlement);
}

function lookupDecision(store, nonce, header, resource) {
  try {
    return {
      threw: false,
      value: settledReplayDecision({
        nonce,
        paymentHeader: header,
        resource: resource ? `https://api.chit402.com${resource}` : resource,
        store,
      }),
    };
  } catch (err) {
    return { threw: true, value: err && err.name };
  }
}

function assertNoRef(got) {
  assert.equal(got.threw, false);
  assert.equal(got.value, null);
}

test('a settled replay names the settled amount for this header and route', async () => {
  const header = await evmAuthorizationHeader(ABOVE_FEE);
  const nonce = `0x${'ef'.repeat(32)}`;
  const resource = '/v1/board/jobs/job-1/bid';
  const ref = `base:0x${'11'.repeat(32)}`;
  const hash = crypto.createHash('sha256').update(header, 'utf8').digest('hex');
  const settlement = {
    txRef: ref,
    amount: ABOVE_FEE,
    payer: STAMP_PAYER,
    quotedAmount: FEE_TEXT,
    paymentHash: hash,
    route: resource,
  };
  const store = new ChallengeStore();
  spendReplay(store, nonce, resource, settlement);
  const named = lookupDecision(store, nonce, header, resource);
  assert.equal(named.threw, false);
  assert.equal(named.value && named.value.paymentRef, ref);
  assert.equal(named.value && named.value.amount, ABOVE_FEE);
  assert.notEqual(named.value && named.value.amount, FEE_TEXT);
  assert.equal(named.value && named.value.payer, STAMP_PAYER);

  const blankStore = new ChallengeStore();
  spendReplay(blankStore, '   ', resource, settlement);
  assertNoRef(lookupDecision(blankStore, '   ', header, resource));
  assertNoRef(lookupDecision(store, nonce, '', resource));
  assertNoRef(lookupDecision({}, nonce, header, resource));

  const bare = new ChallengeStore();
  bare.put(nonce, { amount: FEE_TEXT, resource, state: 'issued', expiresAt: Date.now() + 60_000 });
  bare.markSpent(nonce, null);
  assertNoRef(lookupDecision(bare, nonce, header, resource));

  const replayed = new ChallengeStore();
  spendReplay(replayed, nonce, resource, { ...settlement, replay: true });
  assertNoRef(lookupDecision(replayed, nonce, header, resource));
  const rejected = new ChallengeStore();
  spendReplay(rejected, nonce, resource, { ...settlement, rejected: true });
  assertNoRef(lookupDecision(rejected, nonce, header, resource));
  const noRef = new ChallengeStore();
  spendReplay(noRef, nonce, resource, { ...settlement, txRef: '' });
  assertNoRef(lookupDecision(noRef, nonce, header, resource));
  const noAmount = new ChallengeStore();
  spendReplay(noAmount, nonce, resource, { ...settlement, amount: '' });
  assertNoRef(lookupDecision(noAmount, nonce, header, resource));

  const otherRoute = new ChallengeStore();
  spendReplay(otherRoute, nonce, '/v1/chat/completions', { ...settlement, route: '/v1/chat/completions' });
  assertNoRef(lookupDecision(otherRoute, nonce, header, resource));
  const badQuote = new ChallengeStore();
  spendReplay(badQuote, nonce, resource, { ...settlement, quotedAmount: '1' });
  assertNoRef(lookupDecision(badQuote, nonce, header, resource));
  const badIssued = new ChallengeStore();
  spendReplay(badIssued, nonce, resource, settlement, 'nope');
  assertNoRef(lookupDecision(badIssued, nonce, header, resource));
  const wrongHash = new ChallengeStore();
  spendReplay(wrongHash, nonce, resource, {
    ...settlement,
    paymentHash: crypto.createHash('sha256').update('different-header', 'utf8').digest('hex'),
  });
  assertNoRef(lookupDecision(wrongHash, nonce, header, resource));
  assertNoRef(lookupDecision(store, 1, header, resource));
  assertNoRef(lookupDecision({
    replayRecord() {
      return { state: 'spent', resource, amount: FEE_TEXT, settlement: null };
    },
  }, nonce, header, resource));
  const missingTx = { ...settlement };
  delete missingTx.txRef;
  const noTx = new ChallengeStore();
  spendReplay(noTx, nonce, resource, missingTx);
  assertNoRef(lookupDecision(noTx, nonce, header, resource));
  const emptyPayer = new ChallengeStore();
  spendReplay(emptyPayer, nonce, resource, { ...settlement, payer: '' });
  const paid = lookupDecision(emptyPayer, nonce, header, resource);
  assert.equal(paid.threw, false);
  assert.equal(paid.value && paid.value.amount, ABOVE_FEE);
  assert.equal(paid.value && paid.value.payer, null);
});

test('a missing stamp row still accepts an overpay', () => {
  let accepted = 'unset';
  try {
    accepted = boardStampAcceptsOverpay({ findByRef() { return null; } }, 'base:missing-row', null);
  } catch (err) {
    accepted = err && err.name;
  }
  assert.equal(accepted, true);
  const recorded = { event: 'board_stamp', settled_amount: ABOVE_FEE, board: {} };
  try {
    accepted = boardStampAcceptsOverpay({ findByRef() { return recorded; } }, 'base:already', null);
  } catch (err) {
    accepted = err && err.name;
  }
  assert.equal(accepted, true);
});

test('a stamp attempt keeps the presented header, nonce, and network', async () => {
  const header = await evmAuthorizationHeader(ABOVE_FEE);
  const nonce = `0x${'ad'.repeat(32)}`;
  const prev = config.x402.network;
  config.x402.network = 'base-sepolia';
  try {
    const fn = withStampAttempt(async () => {}, {
      headers: { 'x-payment': header, 'x-payment-nonce': nonce },
      path: '/v1/board/jobs/job-1/bid',
    }, 'https://api.chit402.com');
    const attempt = fn && fn.stampAttempt;
    assert.equal(attempt && attempt.presented, true);
    assert.equal(attempt && attempt.network, 'base-sepolia');
    assert.equal(attempt && attempt.nonce, nonce);
    assert.equal(attempt && attempt.baseUrl, 'https://api.chit402.com');
    assert.equal(attempt && attempt.paymentHeader, header);
  } finally {
    config.x402.network = prev;
  }
});

test('a settlement payer is the string on the settlement or empty', () => {
  function payerOf(settlement) {
    try {
      return { threw: false, value: settlementPayer(settlement) };
    } catch (err) {
      return { threw: true, value: err && err.name };
    }
  }
  const missing = payerOf(null);
  assert.equal(missing.threw, false);
  assert.equal(missing.value, null);
  const text = payerOf('wallet');
  assert.equal(text.threw, false);
  assert.equal(text.value, null);
  assert.equal(payerOf({ payer: '' }).value, null);
  assert.equal(payerOf({ payer: STAMP_PAYER }).value, STAMP_PAYER);
});

test('a state-line hold names the retry and the payment ref', () => {
  const err = new Error('disk');
  err.code = 'persist_failed';
  err.owed_line = true;
  err.payment_ref = `base:0x${'ab'.repeat(32)}`;
  let held = 'unset';
  try {
    held = stampOverpayPersistHold(err, 'https://api.chit402.com');
  } catch (error) {
    held = error && error.name;
  }
  assert.equal(held && held.status, 409);
  assert.equal(held && held.code, 'book_persist_failed');
  assert.equal(held && held.message, STAMP_OWED_RETRY_MESSAGE);
  assert.equal(held && held.retryAfter, 5);
});

function heldRetryChild(gatewayRoot) {
  const src = (name) => pathToFileURL(path.join(gatewayRoot, 'src', name)).href;
  return `import { createRequire } from 'node:module';
import fs from 'node:fs';
import { DurableChallengeStore, setActiveChallengeStore } from '${src('x402-durable-store.js')}';
import { UsageSettledLedger } from '${src('usage-settled.js')}';
import { BoardJobStore } from '${src('board-jobs.js')}';
import { AgentRegistry } from '${src('agent-registry.js')}';
import { bindBookVerifier } from '${src('agent-book.js')}';
import { registerBoardJobRoutes } from '${src('board-job-routes.js')}';
import config from '${src('config.js')}';

const require = createRequire(${JSON.stringify(path.join(gatewayRoot, 'package.json'))});
const express = require('express');
const dir = process.env.HOLD_DIR;
const store = new DurableChallengeStore(process.env.HOLD_STORE, { createIfMissing: false });
setActiveChallengeStore(store);
config.x402.payTo = process.env.HOLD_PAYTO;
const registry = new AgentRegistry({ dir, persist: true });
const ledger = new UsageSettledLedger({ dir, persist: true });
await ledger.ready;
const jobs = new BoardJobStore({ dir, persist: true });
let handshake = 0;
let settles = 0;
const app = express();
app.use(express.json());
registerBoardJobRoutes(app, {
  jobs,
  ledger,
  registry,
  verify: bindBookVerifier(registry),
  isDemoKey: () => false,
  x402Enabled: true,
  runX402Handshake: async (req) => {
    handshake += 1;
    if (req.headers['x-payment'] === process.env.HOLD_HEADER) {
      return { kind: 'failed', reason: 'payment_replayed', code: 'payment_replayed', preSettle: true };
    }
    settles += 1;
    return {
      kind: 'settled',
      confirmed: true,
      paymentRef: 'base:fresh-child',
      settledAmount: '2000',
      payerWallet: process.env.HOLD_PAYER,
      payTo: config.x402.payTo,
    };
  },
  setPaymentHeaders: () => {},
  baseUrlFor: () => 'https://api.chit402.com',
  peekStampWaiver: () => ({ eligible: false }),
  commitStampWaiver: () => {},
});
const server = await new Promise((resolve) => {
  const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
});
let report;
try {
  const base = 'http://127.0.0.1:' + server.address().port;
  const res = await fetch(base + '/v1/board/jobs/' + process.env.HOLD_JOB + '/bid', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-xfuel-session': process.env.HOLD_SESSION,
      'x-payment': process.env.HOLD_HEADER,
      'x-payment-nonce': process.env.HOLD_NONCE,
    },
    body: JSON.stringify({ price: '900000', pitch: 'revised', payment_ref: 'client-supplied' }),
  });
  const body = await res.json();
  const row = ledger.findByRef(process.env.HOLD_REF);
  report = {
    status: res.status,
    error: body.error || null,
    code: body.code || null,
    handshake,
    settles,
    settled_amount: row && row.settled_amount != null ? row.settled_amount : null,
    refund_amount: row && row.refund ? row.refund.amount : null,
    refund_payer: row && row.refund ? row.refund.payer : null,
  };
} catch (err) {
  report = { status: 0, error: err && err.name, handshake, settles, settled_amount: null, refund_amount: null, refund_payer: null };
}
await new Promise((resolve) => server.close(resolve));
setActiveChallengeStore(null);
fs.writeFileSync(process.env.HOLD_OUT, JSON.stringify(report));
`;
}

test('a held revised bid books the settled amount after a fresh process', async () => {
  const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ctx = await durableBidDesk();
  const store = new DurableChallengeStore(ctx.storeFile, { createIfMissing: true });
  setActiveChallengeStore(store);
  const header = await evmAuthorizationHeader(ABOVE_FEE);
  const nonce = `0x${'ac'.repeat(32)}`;
  const ref = `base:0x${'ce'.repeat(32)}`;
  let handshake = 0;
  let settles = 0;
  const fail = armJobStateFailure();
  const prev = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const app = express();
  app.use(express.json());
  registerBoardJobRoutes(app, {
    jobs: ctx.jobs,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: async (req) => {
      handshake += 1;
      const paid = req.headers['x-payment'];
      const route = req.path || '';
      if (paid === header) {
        if (!route.endsWith('/bid') || store.isSpent(nonce)) {
          return { kind: 'failed', reason: 'payment_replayed', code: 'payment_replayed', preSettle: true };
        }
        settles += 1;
        store.put(nonce, {
          amount: FEE_TEXT,
          resource: route,
          state: 'issued',
          expiresAt: Date.now() + 60_000,
        });
        store.markSpent(nonce, {
          txRef: ref,
          amount: ABOVE_FEE,
          payer: STAMP_PAYER,
          payTo: config.x402.payTo,
          quotedAmount: FEE_TEXT,
          paymentHash: crypto.createHash('sha256').update(header, 'utf8').digest('hex'),
          route,
        });
        return {
          kind: 'settled',
          confirmed: true,
          paymentRef: ref,
          settledAmount: ABOVE_FEE,
          payerWallet: STAMP_PAYER,
          payTo: config.x402.payTo,
        };
      }
      settles += 1;
      return {
        kind: 'settled',
        confirmed: true,
        paymentRef: `base:fresh-${handshake}`,
        settledAmount: FEE_TEXT,
        payerWallet: STAMP_PAYER,
        payTo: config.x402.payTo,
      };
    },
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await listenJobs(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const scriptPath = path.join(ctx.dir, 'held-retry.mjs');
  const outFile = path.join(ctx.dir, 'held-retry.json');
  try {
    const opened = await fetch(`${base}/v1/board/jobs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.poster.session,
        'x-payment': 'dummy-job',
      },
      body: JSON.stringify(jobBody()),
    });
    const openedBody = await opened.json();
    assert.equal(opened.status, 201, JSON.stringify(openedBody));
    const first = await fetch(`${base}/v1/board/jobs/${openedBody.job.id}/bid`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.bidder.session,
        'x-payment': 'dummy-bid',
      },
      body: JSON.stringify({ price: '1000000', pitch: 'first' }),
    });
    assert.equal(first.status, 201, JSON.stringify(await first.json()));
    const revise = await fetch(`${base}/v1/board/jobs/${openedBody.job.id}/bid`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.bidder.session,
        'x-payment': header,
        'x-payment-nonce': nonce,
      },
      body: JSON.stringify({ price: '900000', pitch: 'revised', payment_ref: 'client-supplied' }),
    });
    const reviseBody = await revise.json();
    assert.equal(revise.status, 409, JSON.stringify(reviseBody));
    assert.equal(reviseBody.code, 'book_persist_failed');
    assert.equal(settles, 3);
    assert.equal(ctx.ledger.findByRef(ref).settled_amount, undefined);
    const dumped = JSON.parse(fs.readFileSync(ctx.storeFile, 'utf8'));
    const spent = dumped.map.map((entry) => entry[1]).find((row) => row && row.settlement && row.settlement.txRef === ref);
    assert.equal(spent && String(spent.amount), FEE_TEXT);
    assert.equal(spent && spent.settlement && String(spent.settlement.amount), ABOVE_FEE);
    fail.disarm();
    await new Promise((resolve) => server.close(resolve));
    resetBoardStampAmountMemoryForTests();
    fs.writeFileSync(scriptPath, heldRetryChild(gatewayRoot));
    const child = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ISSUER_TEST_KEY: '1',
        ISSUER_HISTORY_TEST_ROTATION: 'true',
        HOLD_DIR: ctx.dir,
        HOLD_STORE: ctx.storeFile,
        HOLD_JOB: openedBody.job.id,
        HOLD_HEADER: header,
        HOLD_NONCE: nonce,
        HOLD_SESSION: ctx.bidder.session,
        HOLD_REF: ref,
        HOLD_PAYTO: config.x402.payTo,
        HOLD_PAYER: STAMP_PAYER,
        HOLD_OUT: outFile,
      },
    });
    assert.equal(child.status, 0, `${child.stderr || ''}\n${child.stdout || ''}`);
    const report = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(report.status, 200, JSON.stringify(report));
    assert.equal(report.handshake, 0);
    assert.equal(report.settles, 0);
    assert.equal(report.settled_amount, ABOVE_FEE);
    assert.notEqual(report.settled_amount, FEE_TEXT);
    assert.equal(report.refund_amount, '3000');
    assert.equal(report.refund_payer, STAMP_PAYER);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fail.restore();
    setActiveChallengeStore(null);
    config.x402.payTo = prev;
    resetBoardStampAmountMemoryForTests();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a later retry by a second agent does not rewrite the first stamp row', async () => {
  const ctx = world();
  const stamp = paidJobStamp(ABOVE_FEE);
  const first = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  assert.equal(first.status, 201, first.message);
  const row = ctx.ledger.findByRef(stamp.ref);
  row.board = { ...row.board, stamp_overpay: true };
  delete row.settled_amount;
  delete row.refund;
  const otherPayer = `0x${'22'.repeat(20)}`;
  const shared = async () => ({
    ok: true,
    waived: false,
    settlement: { paymentRef: stamp.ref, amount: '7000', payer: otherPayer },
  });
  const second = await createBoardJob({ ...jobBody(), text: 'A different job.' }, deps(ctx, ctx.bidder, { ensureStamp: shared }));
  assert.equal(second.status, 201, second.message);
  const third = await createBoardJob({ ...jobBody(), text: 'A different job.' }, deps(ctx, ctx.bidder, { ensureStamp: shared }));
  assert.equal(third.status, 201, third.message);
  assert.equal(third.body.job.id, second.body.job.id);
  const after = ctx.ledger.findByRef(stamp.ref);
  assert.equal(after.settled_amount, undefined);
  assert.equal(after.refund, undefined);
  assert.equal(after.payer, null);
  assert.notEqual(after.payer, otherPayer);
  assert.equal(Number(after.agent_id), ctx.poster.agent_id);
  const stamps = ctx.ledger.entries.filter((entry) => entry.event === 'board_stamp' && entry.payment_ref === stamp.ref);
  assert.equal(stamps.length, 1);
  assert.equal(ctx.jobs.list().length, 2);
});

test('a same-agent retry creates the job when the stamp row is already written', async () => {
  const ctx = world();
  const stamp = paidJobStamp(ABOVE_FEE);
  let thrown = false;
  const original = ctx.jobs.insert.bind(ctx.jobs);
  ctx.jobs.insert = (job) => {
    if (!thrown) {
      thrown = true;
      throw new Error('stop');
    }
    return original(job);
  };
  await assert.rejects(
    () => createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure })),
    (err) => err && err.message === 'stop',
  );
  assert.equal(ctx.jobs.list().length, 0);
  assert.equal(ctx.ledger.entries.filter((entry) => entry.event === 'board_stamp' && entry.payment_ref === stamp.ref).length, 1);
  const again = await runRecoveredJob(ctx, stamp);
  assert.equal(again.status, 201, again.message);
  assertRecoveredJobIds(ctx, stamp.ref, again.body && again.body.job);
  assertJobOwed(ctx.ledger.findByRef(stamp.ref));
});

function readField(obj, key) {
  if (!obj || typeof obj !== 'object' || !Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
  return obj[key];
}

async function runRecoveredJob(ctx, stamp) {
  try {
    return await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
  } catch (err) {
    return { status: 0, message: err && err.name, error: err && err.name, body: {} };
  }
}

function assertRecoveredJobIds(ctx, paymentRef, responseJob) {
  const stamps = ctx.ledger.entries.filter((entry) => entry.event === 'board_stamp' && entry.payment_ref === paymentRef);
  const posts = ctx.ledger.entries.filter((entry) => entry.event === 'board_post');
  assert.equal(stamps.length, 1);
  assert.equal(posts.length, 1);
  const stampJobId = readField(readField(stamps[0], 'board'), 'job_id');
  assert.equal(typeof stampJobId, 'string');
  const stored = ctx.jobs.get(stampJobId);
  assert.equal(readField(stored, 'id'), stampJobId);
  assert.equal(readField(posts[0], 'task_id'), `board-job-${stampJobId}`);
  assert.equal(readField(readField(posts[0], 'board'), 'job_id'), stampJobId);
  assert.equal(readField(responseJob, 'id'), stampJobId);
  assert.equal(ctx.jobs.list().length, 1);
}

function lostJobInsert(ctx) {
  let thrown = false;
  const original = ctx.jobs.insert.bind(ctx.jobs);
  ctx.jobs.insert = (job) => {
    if (!thrown) {
      thrown = true;
      throw new Error('stop');
    }
    return original(job);
  };
  return () => { ctx.jobs.insert = original; };
}

test('parallel same-agent retries of a lost job insert leave one job and one post', async () => {
  const ctx = world();
  const stamp = paidJobStamp(ABOVE_FEE);
  const restore = lostJobInsert(ctx);
  await assert.rejects(
    () => createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure })),
    (err) => err && err.message === 'stop',
  );
  restore();
  const [left, right] = await Promise.all([
    runRecoveredJob(ctx, stamp),
    runRecoveredJob(ctx, stamp),
  ]);
  assert.equal(left.status, 201, left.message);
  assert.equal(right.status, 201, right.message);
  assert.equal(readField(left.body && left.body.job, 'id'), readField(right.body && right.body.job, 'id'));
  assertRecoveredJobIds(ctx, stamp.ref, left.body && left.body.job);
  assertJobOwed(ctx.ledger.findByRef(stamp.ref));
});

test('parallel retries after restart of a lost job insert leave one job and one post', async () => {
  const ctx = await diskJobs();
  const stamp = paidJobStamp(ABOVE_FEE);
  const restore = lostJobInsert(ctx);
  try {
    await assert.rejects(
      () => createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure })),
      (err) => err && err.message === 'stop',
    );
  } finally {
    restore();
  }
  await restartJobs(ctx);
  const [left, right] = await Promise.all([
    runRecoveredJob(ctx, stamp),
    runRecoveredJob(ctx, stamp),
  ]);
  assert.equal(left.status, 201, left.message);
  assert.equal(right.status, 201, right.message);
  assert.equal(readField(left.body && left.body.job, 'id'), readField(right.body && right.body.job, 'id'));
  assertRecoveredJobIds(ctx, stamp.ref, left.body && left.body.job);
  assertJobOwed(ctx.ledger.findByRef(stamp.ref));
  assert.equal(jobStateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, 1);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('an exact job stamp is not recorded as an overpay on a later higher amount', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    const stamp = paidJobStamp(FEE_TEXT);
    const created = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: stamp.ensure }));
    assert.equal(created.status, 201, created.message);
    resetBoardStampAmountMemoryForTests();
    const higher = async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: stamp.ref, amount: '7000', payer: STAMP_PAYER },
    });
    const again = await createBoardJob(jobBody(), deps(ctx, ctx.poster, { ensureStamp: higher }));
    assert.equal(again.status, 201, again.message);
    assert.equal(again.body.job.id, created.body.job.id);
    const row = ctx.ledger.findByRef(stamp.ref);
    assert.equal(row.settled_amount, undefined);
    assert.equal(row.refund, undefined);
    assert.equal(row.board.stamp_overpay, undefined);
    assert.equal(ctx.jobs.list().length, 1);
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});

test('a full first-amount map still writes the bid stamp row', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    const { id } = await openJob(ctx);
    fillFirstAmountMap();
    const stamp = await sdkOverpayStamp();
    const bid = await placeBoardBid(id, { price: '1000000', pitch: 'ceiling' }, deps(ctx, ctx.bidder, { ensureStamp: stamp.ensure }));
    assert.equal(bid.status, 201, bid.message);
    assert.equal(stamp.calls(), 1);
    assert.equal(ctx.ledger.findByRef(stamp.ref)?.event, 'board_stamp');
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});
