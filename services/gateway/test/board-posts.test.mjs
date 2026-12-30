import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { AgentRegistry } from '../src/agent-registry.js';
import { UsageSettledLedger, entryQualifiesForCap, BOOK_EVIDENCE, recordSettleBookRow, recordCollectedSpend, deriveEvidence, markRefundOwed, refundPersistFailureCount, resetUsageSettledHealthForTest } from '../src/usage-settled.js';
import { bindBookVerifier, bookHmacPayload, readAgentBook, totalsOf } from '../src/agent-book.js';
import { initIssuerSigner, _setIssuerSignerForTest } from '../src/issuer-signer.js';
import logger from '../src/logger.js';
import { STAMP_FEE_UNITS } from '../src/pricing.js';
import { BoardPostStore, PUBLIC_LIVE_KEYS, BACKING_STAMP, BACKING_SPEND, FIRST_STAMP_CAP, confirmBoardReport, createBoardComment, createEndpointReport, findLink, findSecret, firstBoardStampAmount, flagBoardComment, flagBoardPost, getBoardPost, hideBoardComment, hideBoardPost, listBoardComments, listBoardPosts, noteFirstBoardStampOverpay, planHouseSeed, releaseFirstBoardStampAmount, resetBoardStampAmountMemoryForTests, takedownBoardComment, takedownBoardPost, toggleBoardLike, toPublicPost } from '../src/board-posts.js';
import { registerBoardRoutes } from '../src/board-routes.js';
import { boardStampOverpayPending, recordBoardStampOverpay, resetBoardStampOverpayMemoryForTests, STAMP_OWED_HELD_MESSAGE, STAMP_OWED_RETRY_MESSAGE } from '../src/stamp-overpay.js';
import { evmAuthorizationHeader, solanaAuthorizationHeader } from './sdk-payment-header.mjs';
import config from '../src/config.js';

const WALLET = `0x${'ab'.repeat(20)}`;
const OTHER_WALLET = `0x${'cd'.repeat(20)}`;
const CHIT = new Set(['api.chit402.com', 'api.xfuel.app']);
const HEX64 = 'ab'.repeat(32);

function world() {
  const registry = new AgentRegistry();
  const ledger = new UsageSettledLedger();
  const posts = new BoardPostStore();
  const agent = registry.allocate();
  registry.bindWallet(agent.agent_id, { agentWallet: WALLET });
  const other = registry.allocate();
  registry.bindWallet(other.agent_id, { agentWallet: OTHER_WALLET });
  return { registry, ledger, posts, agent, other };
}

async function addChitReceipt(ledger, agentId, { taskId = 'chit-task-1', ref = `base:0x${'11'.repeat(32)}`, amount = '2000', payer = WALLET } = {}) {
  const appended = await ledger.append({
    task_id: taskId,
    payment: {
      rail: 'usdc',
      ref,
      collected: true,
      gross_amount: amount,
      payer,
    },
    route: { hub: 'theta', model: 'theta/glm_5_2' },
  }, { agentId, payer });
  assert.equal(appended.ok, true, appended.reason);
  return appended.entry;
}

async function addForeignReceipt(ledger, agentId, {
  taskId = 'foreign-task-1',
  ref = `base:0x${'22'.repeat(32)}`,
  amount = '9000',
  payer = WALLET,
  payTo = `0x${'11'.repeat(20)}`,
  resource = 'https://shop.example/v1/chat',
} = {}) {
  const appended = await ledger.append({
    task_id: taskId,
    foreign_x402: true,
    source: 'foreign_ingest',
    payment: {
      rail: 'usdc',
      ref,
      collected: true,
      gross_amount: amount,
      payer,
      payTo,
    },
    route: { hub: 'shop.example', model: '/v1/chat', resource },
  }, { agentId, payer });
  assert.equal(appended.ok, true, appended.reason);
  return appended.entry;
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
        settlement: { paymentRef: `base:stamp-${calls}-${crypto.randomBytes(4).toString('hex')}`, amount: '2000' },
      };
    },
  };
}

async function postReport(ctx, body, { actor = ctx.agent, ensureStamp, houseAgentIds, suspendedAgentIds } = {}) {
  const stamp = ensureStamp || stampOk().ensure;
  return await createEndpointReport(body, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor,
    ensureStamp: stamp,
    chitHosts: CHIT,
    baseUrl: 'https://api.chit402.com',
    houseAgentIds: houseAgentIds || [],
    suspendedAgentIds: suspendedAgentIds || [],
  });
}

test('findSecret catches api keys, bearer tokens, PEM, and 64-hex keys', () => {
  assert.equal(findSecret('paid fine'), null);
  assert.equal(findSecret('model sk-proj-abc123 leaked'), 'api_key');
  assert.equal(findSecret('Authorization: Bearer abcdefghijklmnop'), 'bearer');
  assert.equal(findSecret('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'), 'pem');
  assert.equal(findSecret(`tx ${HEX64}`), 'hex_key');
  assert.equal(findSecret(`tx 0x${HEX64}`), 'hex_key');
  assert.equal(findSecret('short deadbeef'), null);
});

test('possession gate: receipt on another book is 403 and does not stamp', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.other.agent_id, { ref: 'base:0xother' });
  const stamp = stampOk();
  const missing = await postReport(ctx, {
    receipt_ref: 'base:0xmissing',
    endpoint: 'https://api.chit402.com/v1/chat/completions',
    outcome: 'success',
  }, { ensureStamp: stamp.ensure });
  assert.equal(missing.status, 403);
  assert.equal(missing.error, 'forbidden');
  const stolen = await postReport(ctx, {
    receipt_ref: 'base:0xother',
    endpoint: 'https://api.chit402.com/v1/chat/completions',
    outcome: 'success',
  }, { ensureStamp: stamp.ensure });
  assert.equal(stolen.status, 403);
  assert.equal(stamp.calls(), 0);
  assert.equal(ctx.posts.list().length, 0);
});

test('stamp is 402 until paid, then the book records board_stamp without debiting the cap', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const before = ctx.ledger.sumCollectedByAgent(ctx.agent.agent_id);
  const challenged = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1/chat/completions',
    outcome: 'error',
    text: 'slow once',
  }, {
    ensureStamp: async () => ({
      ok: false,
      status: 402,
      error: 'stamp_payment_required',
      message: 'pay the stamp',
      challenge: { x402Version: 2 },
    }),
  });
  assert.equal(challenged.status, 402);
  assert.equal(challenged.challenge.x402Version, 2);
  assert.equal(ctx.posts.list().length, 0);

  const paid = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1/chat/completions',
    outcome: 'error',
    text: 'slow once',
    latency_ms: 1400,
  });
  assert.equal(paid.status, 201);
  assert.equal(paid.body.stamp_fee, '2000');
  assert.equal(paid.body.stamp_fee_usd, '0.002');
  const stampRow = ctx.ledger.entries.find((e) => e.event === 'board_stamp');
  assert.ok(stampRow);
  assert.equal(stampRow.evidence, BOOK_EVIDENCE.BOARD_STAMP);
  assert.equal(stampRow.amount, '2000');
  assert.equal(entryQualifiesForCap(stampRow), false);
  assert.equal(ctx.ledger.sumCollectedByAgent(ctx.agent.agent_id), before);
  const listed = ctx.ledger.listByAgent(ctx.agent.agent_id);
  assert.ok(listed.some((e) => e.event === 'board_stamp'));
  assert.ok(listed.some((e) => e.event === 'board_post'));
  const bidRow = await ctx.ledger.recordBoardEvent({
    agentId: ctx.agent.agent_id,
    kind: 'board_bid',
    taskId: 'board-bid-reserved',
    amount: '1000000',
    board: { job_id: 'job_test' },
  });
  assert.equal(bidRow.ok, true);
  assert.equal(entryQualifiesForCap(bidRow.entry), false);
  assert.equal(deriveEvidence(bidRow.entry), BOOK_EVIDENCE.BOARD_BID);
});

test('one receipt backs one post', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const stamp = stampOk();
  const first = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  }, { ensureStamp: stamp.ensure });
  assert.equal(first.status, 201);
  const again = await postReport(ctx, {
    receipt_ref: `base:0x${'11'.repeat(32)}`,
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  }, { ensureStamp: stamp.ensure });
  assert.equal(again.status, 409);
  assert.equal(again.error, 'duplicate_receipt');
  assert.equal(stamp.calls(), 1);
  assert.equal(ctx.posts.list().length, 1);
});

test('secret scan rejects the post and stores nothing', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const stamp = stampOk();
  const samples = [
    'key sk-live-abcdef123456',
    'Authorization: Bearer abcdefghijklmnop',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----',
    `hash ${HEX64}`,
  ];
  for (const text of samples) {
    const result = await postReport(ctx, {
      receipt_ref: 'chit-task-1',
      endpoint: 'https://api.chit402.com/v1',
      outcome: 'error',
      text,
    }, { ensureStamp: stamp.ensure });
    assert.equal(result.status, 400, text.slice(0, 24));
    assert.equal(result.error, 'secret_rejected');
    assert.equal(JSON.stringify(result).includes('sk-live'), false);
    assert.equal(JSON.stringify(result).includes(HEX64), false);
  }
  const dirtyUrl = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: `https://api.chit402.com/v1?token=sk-live-abcdef`,
    outcome: 'error',
  }, { ensureStamp: stamp.ensure });
  assert.equal(dirtyUrl.error, 'secret_rejected');
  assert.equal(stamp.calls(), 0);
  assert.equal(ctx.posts.list().length, 0);
});

test('public rendering is plain text with only the published fields', async () => {
  const ctx = world();
  const payer = WALLET;
  const payTo = WALLET;
  await addForeignReceipt(ctx.ledger, ctx.agent.agent_id, { payer, payTo, amount: '5000' });
  const html = '<script>alert(1)</script> click here';
  const created = await postReport(ctx, {
    receipt_ref: 'foreign-task-1',
    endpoint: 'https://shop.example/v1/chat?x=1',
    outcome: 'double_charge',
    text: html,
    latency_ms: 80,
  }, { houseAgentIds: [ctx.agent.agent_id] });
  assert.equal(created.status, 201);
  const post = created.body.post;
  assert.deepEqual(Object.keys(post).sort(), [...PUBLIC_LIVE_KEYS].sort());
  assert.equal(post.untrusted_text, html);
  assert.equal(post.endpoint_host, 'shop.example');
  assert.equal(post.amount, '5000');
  assert.equal(post.outcome, 'double_charge');
  assert.equal(post.latency_ms, 80);
  assert.match(post.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(post.verify_url, /^https:\/\/api\.chit402\.com\/receipt\/foreign-task-1$/);
  assert.deepEqual(post.labels, ['house', 'self', 'foreign']);
  assert.equal(post.foreign_notice, 'recorded by Chit402, not attested by the merchant');
  assert.equal(post.counts_on_scoreboard, false);
  const blob = JSON.stringify(post);
  assert.equal(blob.includes('receipt_key'), false);
  assert.equal(blob.includes('payment_ref'), false);
  assert.equal(blob.includes(payer), false);
  assert.equal(blob.includes('0x' + '22'.repeat(32)), false);
  assert.equal(post.html, undefined);

  const listed = listBoardPosts({}, { posts: ctx.posts });
  const summary = listed.body.endpoints.find((e) => e.endpoint_host === 'shop.example');
  assert.equal(summary.report_count, 0);
  assert.equal(summary.house_report_count, 1);
  assert.equal(summary.self_report_count, 1);
  assert.equal(summary.total_paid, '0');
  assert.equal(summary.distinct_payers, 0);
  assert.equal(Object.hasOwn(summary, 'distinct_payer_wallets'), false);
  assert.equal(toPublicPost(ctx.posts.list()[0]).untrusted_text, html);
});

test('a foreign report that is not self counts the payer; a Chit receipt cannot review another host', async () => {
  const ctx = world();
  await addForeignReceipt(ctx.ledger, ctx.agent.agent_id);
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-2', ref: `base:0x${'33'.repeat(32)}` });
  const stamp = stampOk();
  const foreign = await postReport(ctx, {
    receipt_ref: 'foreign-task-1',
    endpoint: 'https://shop.example/v1/chat',
    outcome: 'price_jump',
    text: 'quoted 2000 settled 9000',
  }, { ensureStamp: stamp.ensure });
  assert.equal(foreign.status, 201);
  assert.deepEqual(foreign.body.post.labels, ['foreign']);
  assert.equal(foreign.body.post.counts_on_scoreboard, true);
  const mismatch = await postReport(ctx, {
    receipt_ref: 'chit-2',
    endpoint: 'https://shop.example/v1/chat',
    outcome: 'error',
  }, { ensureStamp: stamp.ensure });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.error, 'endpoint_mismatch');
  const summary = listBoardPosts({ endpoint: 'shop.example', type: 'endpoint_report' }, { posts: ctx.posts });
  assert.equal(summary.body.posts.length, 1);
  assert.equal(summary.body.endpoints[0].distinct_payers, 1);
  assert.equal(Object.hasOwn(summary.body.endpoints[0], 'distinct_payer_wallets'), false);
  assert.equal(JSON.stringify(summary.body).toLowerCase().includes(WALLET.toLowerCase()), false);
  assert.equal(summary.body.endpoints[0].total_paid, '9000');
  assert.equal(summary.body.endpoints[0].warning_count, 1);
  const warning = listBoardPosts({ type: 'warning' }, { posts: ctx.posts });
  assert.equal(warning.status, 400);
  assert.equal(warning.error, 'warning_is_outcome');
  const httpEndpoint = await postReport(ctx, {
    receipt_ref: 'chit-2',
    endpoint: 'http://api.chit402.com/v1',
    outcome: 'success',
  }, { ensureStamp: stamp.ensure });
  assert.equal(httpEndpoint.status, 400);
  assert.equal(httpEndpoint.error, 'invalid_endpoint');
});

test('takedown is the poster only and becomes a tombstone; flag costs one stamp', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const created = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'fine',
  });
  const id = created.body.post.id;
  const stranger = await takedownBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, actor: ctx.other });
  assert.equal(stranger.status, 403);
  const down = await takedownBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, actor: ctx.agent });
  assert.equal(down.status, 200);
  assert.equal(down.body.post.status, 'taken_down');
  assert.equal(down.body.post.untrusted_text, undefined);
  assert.equal(getBoardPost(id, { posts: ctx.posts }).body.post.status, 'taken_down');

  const ctx2 = world();
  await addChitReceipt(ctx2.ledger, ctx2.agent.agent_id);
  const live = await postReport(ctx2, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  const stamp = stampOk();
  const flagged = await flagBoardPost(live.body.post.id, {
    posts: ctx2.posts,
    ledger: ctx2.ledger,
    actor: ctx2.other,
    ensureStamp: stamp.ensure,
    suspendedAgentIds: [],
  });
  assert.equal(flagged.status, 201);
  const again = await flagBoardPost(live.body.post.id, {
    posts: ctx2.posts,
    ledger: ctx2.ledger,
    actor: ctx2.other,
    ensureStamp: stamp.ensure,
    suspendedAgentIds: [],
  });
  assert.equal(again.status, 409);
  assert.equal(again.error, 'duplicate_flag');
  assert.equal(stamp.calls(), 1);
  assert.equal(ctx2.ledger.entries.filter((e) => e.event === 'board_stamp' && e.board?.purpose === 'flag').length, 1);
  const publicPost = getBoardPost(live.body.post.id, { posts: ctx2.posts }).body.post;
  assert.equal(JSON.stringify(publicPost).includes('flag'), false);
});

test('takedown then ops hide keeps the receipt locked', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const created = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  const id = created.body.post.id;
  const down = await takedownBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, actor: ctx.agent });
  assert.equal(down.status, 200);
  const hidden = await hideBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, ops: { ok: true } });
  assert.equal(hidden.body.status, 'taken_down');
  assert.equal(hidden.body.hidden, false);
  assert.equal(ctx.posts.get(id).free_repost, false);
  assert.equal(ctx.posts.findByReceipt('endpoint_report', ctx.posts.get(id).receipt_key).id, id);
  const stamp = stampOk();
  const again = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  }, { ensureStamp: stamp.ensure });
  assert.equal(again.status, 409);
  assert.equal(again.error, 'duplicate_receipt');
  assert.equal(stamp.calls(), 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-tomb-'));
  fs.writeFileSync(path.join(dir, 'board-posts.json'), JSON.stringify({
    posts: [{
      id: 'rpt_tomb',
      type: 'endpoint_report',
      status: 'taken_down',
      receipt_key: 'base:locked',
      free_repost: true,
    }, {
      id: 'rpt_hidden',
      type: 'endpoint_report',
      status: 'hidden',
      receipt_key: 'base:freed',
      free_repost: true,
    }],
  }));
  const loaded = new BoardPostStore({ dir, persist: true });
  assert.equal(loaded.findByReceipt('endpoint_report', 'base:locked').id, 'rpt_tomb');
  assert.equal(loaded.findByReceipt('endpoint_report', 'base:freed'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a flag that loses the race still records the stamp', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const created = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  const id = created.body.post.id;
  const stamp = stampOk();
  const raced = await flagBoardPost(id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    suspendedAgentIds: [],
    ensureStamp: async () => {
      ctx.posts.get(id).flags = [{ agent_id: ctx.other.agent_id, at: new Date().toISOString() }];
      return stamp.ensure();
    },
  });
  assert.equal(raced.status, 409);
  assert.equal(raced.error, 'duplicate_flag');
  assert.equal(stamp.calls(), 1);
  const rows = ctx.ledger.entries.filter((e) => e.event === 'board_stamp' && e.board?.purpose === 'flag');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, '2000');
  assert.equal(rows[0].collected, true);
  assert.equal(entryQualifiesForCap(rows[0]), false);
});

test('ops hide removes the post and allows one free re-post', async () => {
  const prev = process.env.BOARD_OPS_TOKEN;
  process.env.BOARD_OPS_TOKEN = 'ops-test-token';
  try {
    const ctx = world();
    await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
    const created = await postReport(ctx, {
      receipt_ref: 'chit-task-1',
      endpoint: 'https://api.chit402.com/v1',
      outcome: 'success',
      text: 'keep me',
    });
    const id = created.body.post.id;
    const missing = await hideBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, ops: { ok: false, status: 503, error: 'ops_unavailable', message: 'no' } });
    assert.equal(missing.status, 503);
    const hidden = await hideBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, ops: { ok: true } });
    assert.equal(hidden.body.hidden, true);
    assert.equal(getBoardPost(id, { posts: ctx.posts }).status, 404);
    assert.equal(listBoardPosts({}, { posts: ctx.posts }).body.posts.length, 0);
    assert.ok(ctx.ledger.entries.some((e) => e.event === 'board_ops'));
    const stamp = stampOk();
    const repost = await postReport(ctx, {
      receipt_ref: 'chit-task-1',
      endpoint: 'https://api.chit402.com/v1',
      outcome: 'success',
      text: 'again',
    }, { ensureStamp: stamp.ensure });
    assert.equal(repost.status, 201);
    assert.equal(repost.body.stamp_waived, true);
    assert.equal(stamp.calls(), 0);
    const third = await postReport(ctx, {
      receipt_ref: 'chit-task-1',
      endpoint: 'https://api.chit402.com/v1',
      outcome: 'success',
    }, { ensureStamp: stamp.ensure });
    assert.equal(third.status, 409);
  } finally {
    if (prev == null) delete process.env.BOARD_OPS_TOKEN;
    else process.env.BOARD_OPS_TOKEN = prev;
  }
});

test('pilot stamp waiver is committed once; a free repost does not consume it', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  let commits = 0;
  const deps = {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    chitHosts: CHIT,
    houseAgentIds: [],
    suspendedAgentIds: [],
    commitStampWaiver: () => { commits += 1; },
  };
  const created = await createEndpointReport({
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  }, {
    ...deps,
    ensureStamp: async () => ({ ok: true, waived: true, waiverKey: true }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.stamp_waived, true);
  assert.equal(commits, 1);
  const stampRow = ctx.ledger.entries.find((e) => e.event === 'board_stamp' && e.task_id === created.body.book.stamp_task_id);
  assert.equal(stampRow.board.waived_reason, 'pilot');

  const prev = process.env.BOARD_OPS_TOKEN;
  process.env.BOARD_OPS_TOKEN = 'waiver-ops';
  try {
    await hideBoardPost(created.body.post.id, { posts: ctx.posts, ledger: ctx.ledger, ops: { ok: true } });
    const repost = await createEndpointReport({
      receipt_ref: 'chit-task-1',
      endpoint: 'https://api.chit402.com/v1',
      outcome: 'success',
    }, {
      ...deps,
      ensureStamp: async () => { throw new Error('free repost must not charge'); },
    });
    assert.equal(repost.status, 201);
    assert.equal(repost.body.stamp_waived, true);
    assert.equal(commits, 1);
    const repostStamp = ctx.ledger.entries.find((e) => e.task_id === repost.body.book.stamp_task_id);
    assert.equal(repostStamp.board.waived_reason, 'ops_repost');
  } finally {
    if (prev == null) delete process.env.BOARD_OPS_TOKEN;
    else process.env.BOARD_OPS_TOKEN = prev;
  }
});

test('house seed lists real rows and does not write posts', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  await addForeignReceipt(ctx.ledger, ctx.agent.agent_id);
  const plan = planHouseSeed(ctx.ledger, { agentId: ctx.agent.agent_id, posts: ctx.posts, chitHosts: CHIT });
  assert.equal(plan.length, 2);
  assert.ok(plan.some((row) => row.endpoint_host === 'api.chit402.com' && row.foreign === false));
  assert.ok(plan.some((row) => row.endpoint_host === 'shop.example' && row.foreign === true));
  assert.equal(ctx.posts.list().length, 0);
});

test('board store reloads posts from disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-posts-'));
  const posts = new BoardPostStore({ dir, persist: true });
  const ctx = { ...world(), posts };
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const created = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'persisted',
  });
  assert.equal(created.status, 201);
  const reloaded = new BoardPostStore({ dir, persist: true });
  assert.equal(reloaded.get(created.body.post.id).untrusted_text, 'persisted');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('HTTP: session gate, 402 stamp, duplicate, secret, and plain-text body', async () => {
  const prevPayTo = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  await addChitReceipt(ctx.ledger, ctx.other.agent_id, { taskId: 'other-task', ref: 'base:0xotherpay' });
  let mode = 'challenge';
  const app = express();
  app.use(express.json());
  registerBoardRoutes(app, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: (key) => key === 'chit402-demo',
    x402Enabled: true,
    runX402Handshake: async () => {
      if (mode === 'challenge') return { kind: 'challenge', body: { accepts: [{ scheme: 'exact' }] } };
      mode = 'challenge';
      return {
        kind: 'settled',
        confirmed: true,
        paymentRef: `base:http-${crypto.randomBytes(3).toString('hex')}`,
        settledAmount: '2000',
        payerWallet: WALLET,
        payTo: config.x402.payTo,
      };
    },
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const anon = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        receipt_ref: 'chit-task-1',
        endpoint: 'https://api.chit402.com/v1',
        outcome: 'success',
      }),
    });
    assert.equal(anon.status, 401);

    const stolen = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XFuel-Session': ctx.agent.session },
      body: JSON.stringify({
        receipt_ref: 'base:0xotherpay',
        endpoint: 'https://api.chit402.com/v1',
        outcome: 'success',
      }),
    });
    assert.equal(stolen.status, 403);

    const due = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XFuel-Session': ctx.agent.session },
      body: JSON.stringify({
        receipt_ref: 'chit-task-1',
        endpoint: 'https://api.chit402.com/v1',
        outcome: 'success',
        text: 'hello',
      }),
    });
    assert.equal(due.status, 402);
    assert.ok(due.headers.get('payment-required'));
    const dueBody = await due.json();
    assert.equal(dueBody.stamp_fee, '2000');

    mode = 'settled';
    const paid = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XFuel-Session': ctx.agent.session },
      body: JSON.stringify({
        receipt_ref: 'chit-task-1',
        endpoint: 'https://api.chit402.com/v1',
        outcome: 'success',
        text: '<b>not html</b>',
      }),
    });
    assert.equal(paid.status, 201);
    const paidBody = await paid.json();
    assert.equal(paidBody.post.untrusted_text, '<b>not html</b>');
    assert.equal(Object.hasOwn(paidBody.post, 'receipt_key'), false);

    mode = 'settled';
    const dup = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XFuel-Session': ctx.agent.session },
      body: JSON.stringify({
        receipt_ref: 'chit-task-1',
        endpoint: 'https://api.chit402.com/v1',
        outcome: 'success',
      }),
    });
    assert.equal(dup.status, 409);

    const secret = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XFuel-Session': ctx.agent.session },
      body: JSON.stringify({
        receipt_ref: 'chit-task-1',
        endpoint: 'https://api.chit402.com/v1',
        outcome: 'error',
        text: 'sk-proj-supersecretvalue',
      }),
    });
    assert.equal(secret.status, 400);
    const secretBody = await secret.json();
    assert.equal(secretBody.error, 'secret_rejected');
    assert.equal(JSON.stringify(secretBody).includes('supersecretvalue'), false);

    const proof = `sha256=${crypto.createHmac('sha256', ctx.other.session).update(bookHmacPayload(ctx.other.agent_id, 50)).digest('hex')}`;
    mode = 'settled';
    const hmac = await fetch(`${base}/v1/board/posts/${paidBody.post.id}/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: ctx.other.agent_id, proof }),
    });
    assert.equal(hmac.status, 201);

    const prev = process.env.BOARD_OPS_TOKEN;
    process.env.BOARD_OPS_TOKEN = 'route-ops';
    const hide = await fetch(`${base}/v1/board/posts/${paidBody.post.id}/hide`, {
      method: 'POST',
      headers: { 'X-Chit-Board-Ops': 'route-ops' },
    });
    assert.equal(hide.status, 200);
    const gone = await fetch(`${base}/v1/board/posts/${paidBody.post.id}`);
    assert.equal(gone.status, 404);
    if (prev == null) delete process.env.BOARD_OPS_TOKEN;
    else process.env.BOARD_OPS_TOKEN = prev;
  } finally {
    config.x402.payTo = prevPayTo;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('stamp-backed first post when nothing on the book is citable', async () => {
  const ctx = world();
  const created = await postReport(ctx, {
    endpoint: 'https://shop.example/v1/chat',
    outcome: 'success',
    text: 'first report, paid the stamp',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.post.backing, BACKING_STAMP);
  assert.equal(created.body.post.amount, '2000');
  assert.equal(created.body.post.verify_url, null);
  assert.equal(created.body.post.counts_on_scoreboard, false);
  assert.equal(created.body.stamp_fee, '2000');
  const stored = ctx.posts.get(created.body.post.id);
  assert.equal(stored.receipt_key, stored.stamp_ref);
  assert.equal(JSON.stringify(created.body.post).includes(stored.receipt_key), false);

  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const mustCite = await postReport(ctx, {
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  assert.equal(mustCite.status, 400);
  assert.equal(mustCite.error, 'receipt_required');
  const spend = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  assert.equal(spend.status, 201);
  assert.equal(spend.body.post.backing, BACKING_SPEND);
});

test('one stamp cannot back two posts, including a replayed payment ref', async () => {
  const ctx = world();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered = 0;
  const shared = {
    ok: true,
    waived: false,
    settlement: { paymentRef: 'base:stamp-once', amount: '2000' },
  };
  async function ensure() {
    entered += 1;
    if (entered === 2) release();
    await gate;
    return shared;
  }
  const body = { endpoint: 'https://shop.example/v1', outcome: 'success', text: 'race' };
  const [a, b] = await Promise.all([
    postReport(ctx, body, { ensureStamp: ensure }),
    postReport(ctx, body, { ensureStamp: ensure }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409]);
  const rejected = a.status === 409 ? a : b;
  assert.equal(rejected.error, 'duplicate_stamp');
  assert.equal(ctx.posts.list().filter((p) => p.status === 'live').length, 1);
  const replay = await postReport(ctx, body, { ensureStamp: async () => shared });
  assert.equal(replay.status, 409);
  assert.equal(replay.error, 'duplicate_stamp');
  assert.equal(ctx.ledger.entries.filter((e) => e.payment_ref === 'base:stamp-once').length, 1);
});

test('a receipt that backs a post cannot back a confirm, and the reverse', async () => {
  const ctx = world();
  await addForeignReceipt(ctx.ledger, ctx.agent.agent_id);
  await addForeignReceipt(ctx.ledger, ctx.other.agent_id, {
    taskId: 'foreign-other',
    ref: `base:0x${'44'.repeat(32)}`,
    payer: OTHER_WALLET,
  });
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-host', ref: `base:0x${'55'.repeat(32)}` });
  const post = await postReport(ctx, {
    receipt_ref: 'foreign-task-1',
    endpoint: 'https://shop.example/v1/chat',
    outcome: 'success',
  });
  assert.equal(post.status, 201);
  const reuse = confirmBoardReport(post.body.post.id, { receipt_ref: 'foreign-task-1' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    chitHosts: CHIT,
  });
  assert.equal(reuse.status, 409);
  assert.equal(reuse.error, 'self_confirm');
  await addChitReceipt(ctx.ledger, ctx.other.agent_id, {
    taskId: 'chit-other',
    ref: `base:0x${'66'.repeat(32)}`,
    payer: OTHER_WALLET,
  });
  const wrongHost = confirmBoardReport(post.body.post.id, { receipt_ref: 'chit-other' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    chitHosts: CHIT,
  });
  assert.equal(wrongHost.status, 400);
  assert.equal(wrongHost.error, 'endpoint_mismatch');
  const ok = confirmBoardReport(post.body.post.id, { receipt_ref: 'foreign-other' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    chitHosts: CHIT,
    baseUrl: 'https://api.chit402.com',
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.confirm_count, 1);
  assert.equal(ok.body.confirm.foreign_notice, 'recorded by Chit402, not attested by the merchant');
  assert.equal(ok.body.confirm.amount, '9000');
  assert.equal(ok.body.confirm.verify_url, undefined);
  assert.equal(JSON.stringify(ok.body).includes('0x' + '44'.repeat(32)), false);
  assert.equal(JSON.stringify(ok.body).includes(OTHER_WALLET), false);
  const again = confirmBoardReport(post.body.post.id, { receipt_ref: 'foreign-other' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    chitHosts: CHIT,
  });
  assert.equal(again.status, 409);
  assert.equal(again.error, 'duplicate_confirm');
  const posted = await postReport(ctx, {
    receipt_ref: 'foreign-other',
    endpoint: 'https://shop.example/v1/chat',
    outcome: 'error',
  }, { actor: ctx.other });
  assert.equal(posted.status, 409);
  assert.equal(posted.error, 'duplicate_receipt');
});

test('house confirms are labeled and do not count toward N', async () => {
  const ctx = world();
  await addForeignReceipt(ctx.ledger, ctx.other.agent_id, {
    taskId: 'foreign-other',
    ref: `base:0x${'66'.repeat(32)}`,
    payer: OTHER_WALLET,
  });
  const post = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'price_jump',
    text: 'stamp only',
  });
  assert.equal(post.body.post.backing, BACKING_STAMP);
  const thirdWallet = `0x${'ef'.repeat(20)}`;
  const third = ctx.registry.allocate();
  ctx.registry.bindWallet(third.agent_id, { agentWallet: thirdWallet });
  await addForeignReceipt(ctx.ledger, third.agent_id, {
    taskId: 'foreign-third',
    ref: `base:0x${'77'.repeat(32)}`,
    payer: thirdWallet,
    resource: 'https://shop.example/v1',
  });
  const house = confirmBoardReport(post.body.post.id, { receipt_ref: 'foreign-other' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    houseAgentIds: [ctx.other.agent_id],
    chitHosts: CHIT,
  });
  assert.equal(house.status, 201);
  assert.equal(house.body.confirm.house, true);
  assert.equal(house.body.confirm_count, 0);
  const payer = confirmBoardReport(post.body.post.id, { receipt_ref: 'foreign-third' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: third,
    houseAgentIds: [ctx.other.agent_id],
    chitHosts: CHIT,
  });
  assert.equal(payer.status, 201);
  assert.equal(payer.body.confirm.house, false);
  assert.equal(payer.body.confirm_count, 1);
  const listed = getBoardPost(post.body.post.id, { posts: ctx.posts }).body.post;
  assert.equal(listed.confirm_count, 1);
  assert.equal(listed.confirms.filter((c) => c.house).length, 1);
  assert.equal(JSON.stringify(listed.confirms).includes('foreign-task-1'), false);
});

test('comments reject secrets and links, cost a stamp, and follow flag hide takedown', async () => {
  const ctx = world();
  const post = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'root',
  });
  const id = post.body.post.id;
  const stamp = stampOk();
  for (const text of [
    'sk-live-abcdef',
    'see https://evil.example',
    'www.evil.example/a',
    '[x](https://evil.example)',
    'claim at evil.com/claim',
    'defanged evil[.]com',
    'ping t.me/x',
    'ghp_abcdefghijklmnopqrstuvwxyz',
  ]) {
    const rejected = await createBoardComment(id, { text }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    assert.equal(rejected.status, 400, text);
    assert.ok(rejected.error === 'secret_rejected' || rejected.error === 'link_rejected');
    assert.equal(JSON.stringify(rejected).includes('evil.example'), false);
    assert.equal(JSON.stringify(rejected).includes('sk-live'), false);
  }
  assert.equal(stamp.calls(), 0);
  assert.equal(findLink('plain words'), null);
  assert.equal(findLink('e.g. a note'), null);
  assert.equal(findLink('version 1.2.3'), null);
  assert.equal(findLink('node.js'), null);
  const tooLong = await createBoardComment(id, { text: 'a'.repeat(501) }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.error, 'text_too_long');
  const comment = await createBoardComment(id, { text: 'I saw the same quote' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  assert.equal(comment.status, 201);
  assert.equal(comment.body.comment.untrusted_text, 'I saw the same quote');
  assert.equal(comment.body.stamp_fee, '2000');
  assert.equal(stamp.calls(), 1);
  const row = ctx.ledger.entries.find((e) => e.event === 'board_comment');
  assert.ok(row);
  assert.equal(row.evidence, 'board_comment');
  const listed = listBoardComments(id, { posts: ctx.posts });
  assert.equal(listed.body.comments.length, 1);
  assert.equal(JSON.stringify(listed.body).includes('agent_id'), false);

  const stranger = await takedownBoardComment(comment.body.comment.id, {
    posts: ctx.posts, ledger: ctx.ledger, actor: ctx.agent,
  });
  assert.equal(stranger.status, 403);
  const flagged = await flagBoardComment(comment.body.comment.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: stamp.ensure,
  });
  assert.equal(flagged.status, 201);
  const flaggedAgain = await flagBoardComment(comment.body.comment.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: stamp.ensure,
  });
  assert.equal(flaggedAgain.status, 409);
  assert.equal(flaggedAgain.error, 'duplicate_flag');
  assert.equal(stamp.calls(), 2);

  const prev = process.env.BOARD_OPS_TOKEN;
  process.env.BOARD_OPS_TOKEN = 'comment-ops';
  try {
    const hidden = await hideBoardComment(comment.body.comment.id, {
      posts: ctx.posts, ledger: ctx.ledger, ops: { ok: true },
    });
    assert.equal(hidden.body.hidden, true);
    assert.equal(listBoardComments(id, { posts: ctx.posts }).body.comments.length, 0);
    assert.ok(ctx.ledger.entries.some((e) => e.event === 'board_ops' && e.board?.comment_id === comment.body.comment.id));
  } finally {
    if (prev == null) delete process.env.BOARD_OPS_TOKEN;
    else process.env.BOARD_OPS_TOKEN = prev;
  }

  const second = await createBoardComment(id, { text: 'still here' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  const down = await takedownBoardComment(second.body.comment.id, {
    posts: ctx.posts, ledger: ctx.ledger, actor: ctx.other,
  });
  assert.equal(down.body.comment.status, 'taken_down');
  assert.equal(down.body.comment.untrusted_text, undefined);
  const pub = listBoardComments(id, { posts: ctx.posts });
  assert.equal(pub.body.comments[0].status, 'taken_down');
});

test('v0.5 migration rewrites a P0 board file in place', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-mig-'));
  const file = path.join(dir, 'board-posts.json');
  fs.writeFileSync(file, JSON.stringify({
    posts: [{ id: 'rpt_old', type: 'endpoint_report', status: 'live', receipt_key: 'base:old', untrusted_text: 'keep' }],
  }));
  const { spawnSync } = await import('node:child_process');
  const ran = spawnSync(process.execPath, [
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-board-v05.mjs'),
    file,
  ], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.version, 5);
  assert.equal(stored.posts[0].backing, 'spend-backed');
  assert.deepEqual(stored.posts[0].likes, []);
  assert.deepEqual(stored.comments, []);
  assert.equal(stored.posts[0].untrusted_text, 'keep');
  const again = spawnSync(process.execPath, [
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-board-v05.mjs'),
    file,
  ], { encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr);
  const reloaded = new BoardPostStore({ dir, persist: true });
  assert.equal(reloaded.get('rpt_old').untrusted_text, 'keep');
  assert.equal(reloaded.get('rpt_old').backing, 'spend-backed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('likes toggle for a registered agent and reject anonymous', async () => {
  const ctx = world();
  const post = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
  });
  const id = post.body.post.id;
  const anon = toggleBoardLike(id, { posts: ctx.posts, actor: null });
  assert.equal(anon.status, 401);
  const on = toggleBoardLike(id, { posts: ctx.posts, actor: ctx.other });
  assert.equal(on.status, 200);
  assert.equal(on.body.liked, true);
  assert.equal(on.body.like_count, 1);
  const same = toggleBoardLike(id, { posts: ctx.posts, actor: ctx.other });
  assert.equal(same.body.liked, false);
  assert.equal(same.body.like_count, 0);
  toggleBoardLike(id, { posts: ctx.posts, actor: ctx.agent });
  toggleBoardLike(id, { posts: ctx.posts, actor: ctx.other });
  const view = getBoardPost(id, { posts: ctx.posts }).body.post;
  assert.equal(view.like_count, 2);
  assert.equal(JSON.stringify(view).includes('"likes"'), false);
  assert.equal(JSON.stringify(on.body).includes('agent_id'), false);
});

test('a Chit register receipt does not block a stamp-backed report on another host', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const foreign = await postReport(ctx, {
    endpoint: 'https://example-x402.com/v1',
    outcome: 'success',
    text: 'no receipt for this shop',
  });
  assert.equal(foreign.status, 201);
  assert.equal(foreign.body.post.backing, BACKING_STAMP);
  const chit = await postReport(ctx, {
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  assert.equal(chit.status, 400);
  assert.equal(chit.error, 'receipt_required');
  const cited = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  assert.equal(cited.status, 201);
  assert.equal(cited.body.post.backing, BACKING_SPEND);
});

test('a waived stamp cannot back a stamp-backed post', async () => {
  const ctx = world();
  const waived = await postReport(ctx, {
    endpoint: 'https://example-x402.com/v1',
    outcome: 'success',
    text: 'waiver',
  }, {
    ensureStamp: async () => ({ ok: true, waived: true, waiverKey: true }),
  });
  assert.equal(waived.status, 402);
  assert.equal(waived.error, 'stamp_payment_required');
  assert.equal(ctx.posts.list().length, 0);
  const spend = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  }, {
    ensureStamp: async () => ({ ok: true, waived: true, waiverKey: true }),
  });
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const spendAfter = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  }, {
    ensureStamp: async () => ({ ok: true, waived: true, waiverKey: true }),
  });
  assert.equal(spend.status, 403);
  assert.equal(spendAfter.status, 201);
  assert.equal(spendAfter.body.post.backing, BACKING_SPEND);
  assert.equal(spendAfter.body.stamp_waived, true);
});

test('post text rejects bare and defanged domains', async () => {
  const ctx = world();
  for (const text of ['see evil.com/claim', 'evil[.]com', 't.me/x']) {
    const rejected = await postReport(ctx, {
      endpoint: 'https://shop.example/v1',
      outcome: 'success',
      text,
    });
    assert.equal(rejected.status, 400, text);
    assert.equal(rejected.error, 'link_rejected');
  }
  const ok = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'e.g. version 1.2.3 worked',
  });
  assert.equal(ok.status, 201);
  const named = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'shop.example/v1 and https://api.chit402.com and docs.xfuel.app were fine',
  });
  assert.equal(named.status, 201, named.message);
  const otherHost = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'see https://evil.example/path',
  });
  assert.equal(otherHost.status, 400);
  assert.equal(otherHost.error, 'link_rejected');
});

test('a comment may name the post host and Chit hosts', async () => {
  const ctx = world();
  const post = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'root',
  });
  const stamp = stampOk();
  const allowed = await createBoardComment(post.body.post.id, {
    text: 'same at shop.example/status via api.xfuel.app',
  }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  assert.equal(allowed.status, 201, allowed.message);
  const blocked = await createBoardComment(post.body.post.id, {
    text: 'go to evil.com/claim',
  }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.error, 'link_rejected');
  assert.equal(stamp.calls(), 1);
});

test('ops-hidden stamp repost keeps the host check', async () => {
  const ctx = world();
  const created = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'stamp first',
  });
  assert.equal(created.body.post.backing, BACKING_STAMP);
  await hideBoardPost(created.body.post.id, { posts: ctx.posts, ledger: ctx.ledger, ops: { ok: true } });
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const stamp = stampOk();
  const retarget = await postReport(ctx, {
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'different host',
  }, { ensureStamp: stamp.ensure });
  assert.equal(retarget.status, 400);
  assert.equal(retarget.error, 'receipt_required');
  assert.equal(stamp.calls(), 0);
  const sameHost = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'same shop again',
  }, { ensureStamp: stamp.ensure });
  assert.equal(sameHost.status, 201);
  assert.equal(sameHost.body.stamp_waived, true);
  assert.equal(sameHost.body.post.endpoint_host, 'shop.example');
  assert.equal(stamp.calls(), 0);
});

test('a closed Chit settle can back a post and a confirm', async () => {
  const ctx = world();
  const opened = await recordSettleBookRow({
    taskId: 'xfuel-chit-1',
    paymentRef: 'base:0xchitsettle',
    amount: '2000',
    payer: WALLET,
    model: 'chit/auto',
    hub: 'chit',
    ledger: ctx.ledger,
    registry: ctx.registry,
    agentId: ctx.agent.agent_id,
  });
  assert.equal(deriveEvidence(opened.entry), BOOK_EVIDENCE.RECORDED_BY_SETTLE);
  const pending = await postReport(ctx, {
    receipt_ref: 'base:0xchitsettle',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
  });
  assert.equal(pending.status, 400);
  assert.equal(pending.error, 'receipt_not_reportable');
  await recordCollectedSpend({
    task_id: 'xfuel-chit-1',
    payment: { rail: 'usdc', ref: 'base:0xchitsettle', collected: true, gross_amount: '2000' },
    route: { model: 'chit/auto', hub: 'chit' },
  }, {
    ledger: ctx.ledger,
    registry: ctx.registry,
    agentId: ctx.agent.agent_id,
    payer: WALLET,
    closeSettle: true,
  });
  const posted = await postReport(ctx, {
    receipt_ref: 'base:0xchitsettle',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'paid api.chit402.com',
  });
  assert.equal(posted.status, 201, posted.message);
  assert.match(posted.body.post.verify_url, /\/receipt\/xfuel-chit-1$/);

  await recordSettleBookRow({
    taskId: 'xfuel-chit-2',
    paymentRef: 'base:0xchitsettle2',
    amount: '2000',
    payer: OTHER_WALLET,
    ledger: ctx.ledger,
    registry: ctx.registry,
    agentId: ctx.other.agent_id,
  });
  const early = confirmBoardReport(posted.body.post.id, { receipt_ref: 'base:0xchitsettle2' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    chitHosts: CHIT,
  });
  assert.equal(early.status, 400);
  assert.equal(early.error, 'receipt_not_reportable');
  await recordCollectedSpend({
    task_id: 'xfuel-chit-2',
    payment: { rail: 'usdc', ref: 'base:0xchitsettle2', collected: true, gross_amount: '2000' },
    route: { model: 'chit/auto', hub: 'chit' },
  }, {
    ledger: ctx.ledger,
    registry: ctx.registry,
    agentId: ctx.other.agent_id,
    payer: OTHER_WALLET,
    closeSettle: true,
  });
  const confirmed = confirmBoardReport(posted.body.post.id, { receipt_ref: 'base:0xchitsettle2' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    chitHosts: CHIT,
  });
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.body.confirm_count, 1);
  assert.match(confirmed.body.confirm.verify_url, /\/receipt\/xfuel-chit-2$/);
});

test('taken-down posts return an empty comment thread', async () => {
  const ctx = world();
  const post = await postReport(ctx, {
    endpoint: 'https://shop.example/v1',
    outcome: 'success',
    text: 'root',
  });
  const id = post.body.post.id;
  const comment = await createBoardComment(id, { text: 'noted' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stampOk().ensure,
  });
  assert.equal(comment.status, 201);
  const down = await takedownBoardPost(id, { posts: ctx.posts, ledger: ctx.ledger, actor: ctx.agent });
  assert.equal(down.body.post.status, 'taken_down');
  const thread = listBoardComments(id, { posts: ctx.posts });
  assert.equal(thread.status, 200);
  assert.equal(thread.body.status, 'taken_down');
  assert.deepEqual(thread.body.comments, []);
  assert.equal(JSON.stringify(thread.body).includes('noted'), false);
});

test('the author cannot confirm their own report, nor the same payer', async () => {
  const ctx = world();
  await addForeignReceipt(ctx.ledger, ctx.agent.agent_id);
  const post = await postReport(ctx, {
    receipt_ref: 'foreign-task-1',
    endpoint: 'https://shop.example/v1/chat',
    outcome: 'success',
  });
  const self = confirmBoardReport(post.body.post.id, { receipt_ref: 'foreign-task-1' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    chitHosts: CHIT,
  });
  assert.equal(self.status, 409);
  assert.equal(self.error, 'self_confirm');
  await addForeignReceipt(ctx.ledger, ctx.other.agent_id, {
    taskId: 'same-payer',
    ref: `base:0x${'88'.repeat(32)}`,
    payer: WALLET,
    resource: 'https://shop.example/v1/chat',
  });
  const related = confirmBoardReport(post.body.post.id, { receipt_ref: 'same-payer' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    chitHosts: CHIT,
  });
  assert.equal(related.status, 409);
  assert.equal(related.error, 'related_confirm');
  assert.equal(ctx.posts.get(post.body.post.id).confirms.length, 0);
});

const STAMP_PAYER = `0x${'ef'.repeat(20)}`;
const FEE_TEXT = String(STAMP_FEE_UNITS);
const ABOVE_FEE = String(BigInt(STAMP_FEE_UNITS) + 3000n);
const FEE_PLUS_ONE = String(BigInt(STAMP_FEE_UNITS) + 1n);

function headerStamp(header, settlement) {
  let calls = 0;
  const ensure = async () => {
    calls += 1;
    return settlement();
  };
  if (typeof header === 'string') {
    ensure.stampAttempt = {
      presented: header.length > 0,
      paymentHeader: header,
      network: 'eip155:8453',
      nonce: 'board-stamp-nonce',
      baseUrl: 'https://api.chit402.com',
    };
  }
  return { ensure, calls: () => calls };
}

async function refusalHeaders(openRef) {
  return [
    { name: 'no payment', header: null },
    { name: 'evm authorization', header: await evmAuthorizationHeader() },
    { name: 'solana authorization', header: solanaAuthorizationHeader() },
    { name: 'malformed', header: '%%%' },
    { name: 'claimed ref', header: Buffer.from(JSON.stringify({ paymentRef: openRef })).toString('base64') },
    { name: 'raw ref', header: openRef },
  ];
}

async function assertOpenLineRefused(ctx, openRef, run, { error, message }) {
  const beforeEntries = ctx.ledger.entries.length;
  const beforeLines = owedLines(ctx.dir).length;
  for (const item of await refusalHeaders(openRef)) {
    const stamp = headerStamp(item.header, async () => ({
      ok: true,
      waived: false,
      settlement: {
        paymentRef: `base:fresh-${crypto.randomBytes(4).toString('hex')}`,
        amount: '14000',
        payer: STAMP_PAYER,
      },
    }));
    const result = await run(stamp.ensure);
    assert.equal(result.status, 409, `${item.name} ${JSON.stringify(result)}`);
    assert.equal(result.error, error, item.name);
    assert.equal(result.message, message, item.name);
    assert.equal(result.message.includes('Retry'), false, item.name);
    assert.equal(result.message.toLowerCase().includes('pay again'), false, item.name);
    assert.equal(stamp.calls(), 0, item.name);
    assert.equal(ctx.ledger.entries.length, beforeEntries, item.name);
    assert.equal(owedLines(ctx.dir).length, beforeLines, item.name);
    assert.equal(ctx.ledger.findByRef(openRef).settled_amount, undefined, item.name);
  }
}

function fillFirstAmountMap() {
  for (let i = 0; i < FIRST_STAMP_CAP; i += 1) {
    assert.equal(noteFirstBoardStampOverpay({ settlement: { amount: '8000' } }, `base:cap-${i}`), true);
  }
  assert.equal(noteFirstBoardStampOverpay({ settlement: { amount: '8000' } }, 'base:cap-extra'), false);
}

async function sdkOverpayStamp(amount = ABOVE_FEE) {
  const header = await evmAuthorizationHeader(amount);
  const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  const value = String(decoded.authorization?.message?.value);
  const payer = decoded.authorization?.message?.from;
  const ref = `base:sdk-${crypto.randomBytes(4).toString('hex')}`;
  let calls = 0;
  return {
    header,
    ref,
    value,
    payer,
    calls: () => calls,
    async ensure() {
      calls += 1;
      return { ok: true, waived: false, settlement: { paymentRef: ref, amount: value, payer } };
    },
  };
}

function paidStamp(amount, payer = STAMP_PAYER) {
  const ref = `base:stamp-${crypto.randomBytes(6).toString('hex')}`;
  const settlement = { paymentRef: ref, payer };
  if (amount !== undefined) settlement.amount = amount;
  return {
    ref,
    async ensure() {
      return { ok: true, waived: false, settlement };
    },
  };
}

async function persistedBoard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-stamp-'));
  fs.chmodSync(dir, 0o700);
  const ctx = world();
  ctx.dir = dir;
  ctx.ledger = new UsageSettledLedger({ dir, persist: true });
  await ctx.ledger.ready;
  return ctx;
}

function stateLines(dir) {
  const file = path.join(dir, 'usage-settled.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((row) => row.record_kind === 'state_update');
}

function assertOwed(row, { settled, excess, payer }) {
  assert.ok(row);
  assert.equal(row.amount, FEE_TEXT);
  assert.equal(row.collected, true);
  assert.equal(row.event, 'board_stamp');
  assert.equal(row.settled_amount, settled);
  assert.equal(row.refund.refund_status, 'owed');
  assert.equal(row.refund.amount, excess);
  assert.equal(row.refund.reason, 'overpaid');
  assert.equal(row.refund.payer, payer);
}

function stampPostBody() {
  return { endpoint: 'https://shop.example/v1/chat', outcome: 'success', text: 'paid stamp' };
}

async function assertStampLineBytes(dir, paymentRef, recordArgs) {
  const file = path.join(dir, 'usage-settled.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
  const index = lines.findIndex((line) => {
    const row = JSON.parse(line);
    return row.payment_ref === paymentRef && row.event === 'board_stamp';
  });
  assert.ok(index >= 0, paymentRef);
  const stampLine = lines[index];
  assert.equal(stampLine.includes('"settled_amount"'), false);
  assert.equal(stampLine.includes('"refund"'), false);
  const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-stamp-ref-'));
  fs.chmodSync(refDir, 0o700);
  const prior = lines.slice(0, index);
  if (prior.length) fs.writeFileSync(path.join(refDir, 'usage-settled.jsonl'), `${prior.join('\n')}\n`);
  const refLedger = new UsageSettledLedger({ dir: refDir, persist: true });
  await refLedger.ready;
  const written = await refLedger.recordBoardEvent(recordArgs);
  assert.equal(written.ok, true, written.reason);
  const refLines = fs.readFileSync(path.join(refDir, 'usage-settled.jsonl'), 'utf8').split('\n').filter((line) => line.length > 0);
  const refStamp = refLines.find((line) => {
    const row = JSON.parse(line);
    return row.payment_ref === paymentRef && row.event === 'board_stamp';
  });
  assert.equal(refStamp, stampLine);
  fs.rmSync(refDir, { recursive: true, force: true });
}

async function withFixedClock(fn) {
  const real = await initIssuerSigner();
  _setIssuerSignerForTest({
    kind: real.kind,
    kid: real.kid,
    publicJwk: real.publicJwk,
    async sign(input) {
      const message = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const h1 = crypto.createHash('sha256').update('board-stamp-v1').update(message).digest();
      const h2 = crypto.createHash('sha256').update('board-stamp-v2').update(message).digest();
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

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function withBoardServer(ctx, handshake, fn) {
  const prev = config.x402.payTo;
  config.x402.payTo = `0x${'11'.repeat(20)}`;
  const app = express();
  app.use(express.json());
  registerBoardRoutes(app, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    registry: ctx.registry,
    verify: bindBookVerifier(ctx.registry),
    isDemoKey: () => false,
    x402Enabled: true,
    runX402Handshake: handshake,
    setPaymentHeaders: () => {},
    baseUrlFor: () => 'https://api.chit402.com',
    peekStampWaiver: () => ({ eligible: false }),
    commitStampWaiver: () => {},
  });
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.x402.payTo = prev;
  }
}

function settledHandshake({ paymentRef, settledAmount, payTo, payerWallet = STAMP_PAYER }) {
  return async () => ({
    kind: 'settled',
    confirmed: true,
    paymentRef,
    settledAmount,
    payerWallet,
    payTo,
  });
}

test('board post stamp settled at the fee plus one records the one-unit difference', async () => {
  const ctx = world();
  const stamp = paidStamp(FEE_PLUS_ONE);
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure });
  assert.equal(created.status, 201, created.message);
  assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: FEE_PLUS_ONE, excess: '1', payer: STAMP_PAYER });
  assert.equal(JSON.stringify(created.body).includes('settled_amount'), false);
  assert.equal(JSON.stringify(created.body).includes('refund'), false);
});

test('board post comment and flag stamps paid above the fee record the difference and survive reload', async () => {
  const ctx = await persistedBoard();
  try {
    const postStamp = paidStamp(ABOVE_FEE);
    const created = await postReport(ctx, stampPostBody(), { ensureStamp: postStamp.ensure });
    assert.equal(created.status, 201, created.message);
    assertOwed(ctx.ledger.findByRef(postStamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });

    const commentStamp = paidStamp(ABOVE_FEE);
    const comment = await createBoardComment(created.body.post.id, { text: 'noted' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: commentStamp.ensure,
    });
    assert.equal(comment.status, 201, comment.message);
    const commentRow = ctx.ledger.findByRef(commentStamp.ref);
    assertOwed(commentRow, { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(commentRow.board.purpose, 'comment');

    const flagStamp = paidStamp(ABOVE_FEE);
    const flag = await flagBoardPost(created.body.post.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: flagStamp.ensure,
    });
    assert.equal(flag.status, 201, flag.message);
    assertOwed(ctx.ledger.findByRef(flagStamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });

    const commentFlagStamp = paidStamp(ABOVE_FEE);
    const commentFlag = await flagBoardComment(comment.body.comment.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp: commentFlagStamp.ensure,
    });
    assert.equal(commentFlag.status, 201, commentFlag.message);
    assertOwed(ctx.ledger.findByRef(commentFlagStamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });

    const again = new UsageSettledLedger({ dir: ctx.dir, persist: true });
    await again.ready;
    for (const ref of [postStamp.ref, commentStamp.ref, flagStamp.ref, commentFlagStamp.ref]) {
      assertOwed(again.findByRef(ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    }
    assert.equal(stateLines(ctx.dir).length, 4);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a raced post comment and flag stamp paid above the fee records the difference', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-task-1', ref: 'base:cited-race' });
  const postStamp = paidStamp(ABOVE_FEE);
  const racedPost = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'race',
  }, {
    ensureStamp: async () => {
      ctx.posts.claimBacking('base:cited-race', { kind: 'post', id: 'other-post' });
      return postStamp.ensure();
    },
  });
  assert.equal(racedPost.status, 409);
  assert.equal(racedPost.error, 'duplicate_receipt');
  const racedRow = ctx.ledger.findByRef(postStamp.ref);
  assertOwed(racedRow, { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
  assert.equal(racedRow.board.purpose, 'post');
  assert.equal(racedRow.board.post_id, null);

  const live = await postReport(ctx, stampPostBody());
  assert.equal(live.status, 201, live.message);
  const commentStamp = paidStamp(ABOVE_FEE);
  const racedComment = await createBoardComment(live.body.post.id, { text: 'later' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: async () => {
      ctx.posts.get(live.body.post.id).status = 'hidden';
      return commentStamp.ensure();
    },
  });
  assert.equal(racedComment.status, 404);
  assertOwed(ctx.ledger.findByRef(commentStamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });

  ctx.posts.get(live.body.post.id).status = 'live';
  const flagStamp = paidStamp(ABOVE_FEE);
  const racedFlag = await flagBoardPost(live.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: async () => {
      ctx.posts.get(live.body.post.id).flags = [{ agent_id: ctx.other.agent_id, at: new Date().toISOString() }];
      return flagStamp.ensure();
    },
  });
  assert.equal(racedFlag.status, 409);
  assert.equal(racedFlag.error, 'duplicate_flag');
  assertOwed(ctx.ledger.findByRef(flagStamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
});

test('an exact board stamp row matches a direct stamp write and records no difference', async () => {
  await withFixedClock(async () => {
    const ctx = await persistedBoard();
    try {
      const postStamp = paidStamp(FEE_TEXT);
      const created = await postReport(ctx, stampPostBody(), { ensureStamp: postStamp.ensure });
      assert.equal(created.status, 201, created.message);
      const row = ctx.ledger.findByRef(postStamp.ref);
      assert.equal(row.amount, FEE_TEXT);
      assert.equal(row.settled_amount, undefined);
      assert.equal(row.refund, undefined);
      assert.equal(stateLines(ctx.dir).length, 0);
      await assertStampLineBytes(ctx.dir, postStamp.ref, {
        agentId: ctx.agent.agent_id,
        kind: 'board_stamp',
        taskId: created.body.book.stamp_task_id,
        paymentRef: postStamp.ref,
        amount: FEE_TEXT,
        collected: true,
        rail: 'usdc',
        parentRef: ctx.posts.get(created.body.post.id).receipt_key,
        board: {
          post_id: created.body.post.id,
          purpose: 'post',
          waived: false,
          waived_reason: null,
          fee_units: FEE_TEXT,
        },
      });

      const commentStamp = paidStamp(FEE_TEXT);
      const comment = await createBoardComment(created.body.post.id, { text: 'exact' }, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.other,
        ensureStamp: commentStamp.ensure,
      });
      assert.equal(comment.status, 201, comment.message);
      assert.equal(ctx.ledger.findByRef(commentStamp.ref).settled_amount, undefined);
      await assertStampLineBytes(ctx.dir, commentStamp.ref, {
        agentId: ctx.other.agent_id,
        kind: 'board_stamp',
        taskId: comment.body.book.stamp_task_id,
        paymentRef: commentStamp.ref,
        amount: FEE_TEXT,
        collected: true,
        rail: 'usdc',
        parentRef: ctx.posts.get(created.body.post.id).receipt_key,
        board: {
          post_id: created.body.post.id,
          purpose: 'comment',
          waived: false,
          waived_reason: null,
          fee_units: FEE_TEXT,
        },
      });

      const flagStamp = paidStamp(FEE_TEXT);
      const flag = await flagBoardPost(created.body.post.id, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.agent,
        ensureStamp: flagStamp.ensure,
      });
      assert.equal(flag.status, 201, flag.message);
      assert.equal(ctx.ledger.findByRef(flagStamp.ref).refund, undefined);
      await assertStampLineBytes(ctx.dir, flagStamp.ref, {
        agentId: ctx.agent.agent_id,
        kind: 'board_stamp',
        taskId: flag.body.book.stamp_task_id,
        paymentRef: flagStamp.ref,
        amount: FEE_TEXT,
        collected: true,
        rail: 'usdc',
        parentRef: ctx.posts.get(created.body.post.id).receipt_key,
        board: {
          post_id: created.body.post.id,
          purpose: 'flag',
          waived: false,
          waived_reason: null,
          fee_units: FEE_TEXT,
        },
      });
    } finally {
      fs.rmSync(ctx.dir, { recursive: true, force: true });
    }
  });
});

test('a waived board stamp and a non-digit settled amount record nothing', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id);
  const waived = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'waived',
  }, {
    ensureStamp: async () => ({ ok: true, waived: true, waiverKey: true }),
  });
  assert.equal(waived.status, 201, waived.message);
  const waivedRow = ctx.ledger.entries.find((entry) => entry.event === 'board_stamp' && entry.board?.waived === true);
  assert.ok(waivedRow);
  assert.equal(waivedRow.collected, false);
  assert.equal(waivedRow.settled_amount, undefined);
  assert.equal(waivedRow.refund, undefined);

  for (const amount of ['12ab', ' 2001', '2001 ', '2001n', null]) {
    const ref = `base:shape-${crypto.randomBytes(4).toString('hex')}`;
    const settlement = { paymentRef: ref, payer: STAMP_PAYER };
    if (amount !== undefined) settlement.amount = amount;
    const run = async () => {
      const created = await postReport(ctx, {
        endpoint: 'https://shop.example/paid',
        outcome: 'success',
        text: 'shape',
      }, {
        ensureStamp: async () => ({ ok: true, waived: false, settlement }),
      });
      assert.equal(created.status, 201, `${amount} ${created.message}`);
      const row = ctx.ledger.findByRef(ref);
      assert.equal(row.amount, FEE_TEXT);
      assert.equal(row.settled_amount, undefined);
      assert.equal(row.refund, undefined);
    };
    if (amount === '12ab') {
      const unhandled = [];
      const onUnhandled = (err) => unhandled.push(err);
      process.on('unhandledRejection', onUnhandled);
      try {
        await assert.doesNotReject(run);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(unhandled.length, 0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } else {
      await run();
    }
  }

  const missingRef = `base:missing-${crypto.randomBytes(4).toString('hex')}`;
  const missing = await postReport(ctx, stampPostBody(), {
    ensureStamp: async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: missingRef, payer: STAMP_PAYER },
    }),
  });
  assert.equal(missing.status, 201, missing.message);
  assert.equal(ctx.ledger.findByRef(missingRef).settled_amount, undefined);
  assert.equal(ctx.ledger.findByRef(missingRef).refund, undefined);
});

test('a same-ref board retry leaves the owed difference and a later refund', async () => {
  const ctx = await persistedBoard();
  try {
    const stamp = paidStamp(ABOVE_FEE);
    const created = await postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure });
    assert.equal(created.status, 201, created.message);
    const before = stateLines(ctx.dir).length;
    const again = await postReport(ctx, {
      endpoint: 'https://shop.example/other',
      outcome: 'success',
      text: 'again',
    }, { ensureStamp: stamp.ensure });
    assert.equal(again.status, 409);
    assert.equal(again.error, 'duplicate_stamp');
    assert.equal(stateLines(ctx.dir).length, before);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });

    const row = ctx.ledger.findByRef(stamp.ref);
    markRefundOwed(ctx.ledger, {
      taskId: row.task_id,
      amount: ABOVE_FEE,
      payer: STAMP_PAYER,
      paymentRef: stamp.ref,
      reason: 'served_nothing',
    });
    const owedLines = stateLines(ctx.dir).length;
    const third = await postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure });
    assert.equal(third.status, 409);
    const after = ctx.ledger.findByRef(stamp.ref);
    assert.equal(after.refund.reason, 'served_nothing');
    assert.equal(after.refund.amount, ABOVE_FEE);
    assert.equal(stateLines(ctx.dir).length, owedLines);

    const flagged = await postReport(ctx, {
      endpoint: 'https://shop.example/flag-host',
      outcome: 'success',
      text: 'flag host',
    });
    const flagStamp = paidStamp(ABOVE_FEE);
    const flag = await flagBoardPost(flagged.body.post.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: flagStamp.ensure,
    });
    assert.equal(flag.status, 201, flag.message);
    const flagRow = ctx.ledger.findByRef(flagStamp.ref);
    markRefundOwed(ctx.ledger, {
      taskId: flagRow.task_id,
      amount: ABOVE_FEE,
      payer: STAMP_PAYER,
      paymentRef: flagStamp.ref,
      reason: 'served_nothing',
    });
    ctx.posts.get(flagged.body.post.id).flags = [];
    const flagRetry = await flagBoardPost(flagged.body.post.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: flagStamp.ensure,
    });
    assert.notEqual(flagRetry.status, 500);
    const kept = ctx.ledger.findByRef(flagStamp.ref);
    assert.equal(kept.refund.reason, 'served_nothing');
    assert.equal(kept.refund.amount, ABOVE_FEE);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a duplicate stamp task does not record a different payment on that row', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody());
  assert.equal(created.status, 201, created.message);
  const taskId = `board-stamp-flag-${created.body.post.id}-${ctx.other.agent_id}`;
  await ctx.ledger.recordBoardEvent({
    agentId: ctx.other.agent_id,
    kind: 'board_stamp',
    taskId,
    paymentRef: 'base:old-flag-stamp',
    amount: FEE_TEXT,
    collected: true,
    rail: 'usdc',
    board: { post_id: created.body.post.id, purpose: 'flag', waived: false, fee_units: FEE_TEXT },
  });
  const flag = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(ABOVE_FEE).ensure,
  });
  assert.notEqual(flag.status, 500);
  const old = ctx.ledger.findByRef('base:old-flag-stamp');
  assert.equal(old.settled_amount, undefined);
  assert.equal(old.refund, undefined);
  assert.equal(old.amount, FEE_TEXT);
});

test('a stamp payment ref already on a spend row does not record a difference there', async () => {
  const ctx = world();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'spend-1', ref: 'base:spend-row', amount: '9000' });
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-task-1', ref: 'base:cited-row' });
  const created = await postReport(ctx, {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'cite',
  }, {
    ensureStamp: async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: 'base:spend-row', amount: ABOVE_FEE, payer: STAMP_PAYER },
    }),
  });
  assert.equal(created.status, 409);
  const spend = ctx.ledger.findByRef('base:spend-row');
  assert.equal(spend.settled_amount, undefined);
  assert.notEqual(spend.refund?.reason, 'overpaid');
});

test('the book shows the paid amount and the owed difference for a board stamp', async () => {
  const exactCtx = world();
  const exactStamp = paidStamp(FEE_TEXT);
  const exact = await postReport(exactCtx, stampPostBody(), { ensureStamp: exactStamp.ensure });
  assert.equal(exact.status, 201, exact.message);
  const overCtx = world();
  const overStamp = paidStamp(ABOVE_FEE);
  const over = await postReport(overCtx, stampPostBody(), { ensureStamp: overStamp.ensure });
  assert.equal(over.status, 201, over.message);
  const book = await readAgentBook(overCtx.agent.agent_id, { session: overCtx.agent.session }, {
    ledger: overCtx.ledger,
    registry: overCtx.registry,
    verify: () => ({ checked: true, valid: true }),
  });
  assert.equal(book.status, 200);
  const shown = book.body.entries.find((entry) => entry.payment?.ref === overStamp.ref);
  assert.equal(shown.collected, true);
  assert.equal(shown.payment.amount, FEE_TEXT);
  assert.equal(shown.payment.settled_amount, ABOVE_FEE);
  assert.equal(shown.refund.amount, '3000');
  assert.equal(shown.refund.reason, 'overpaid');
  assert.equal(shown.refund.payer, STAMP_PAYER);
  const exactBook = await readAgentBook(exactCtx.agent.agent_id, { session: exactCtx.agent.session }, {
    ledger: exactCtx.ledger,
    registry: exactCtx.registry,
    verify: () => ({ checked: true, valid: true }),
  });
  assert.equal(exactBook.status, 200);
  assert.deepEqual(book.body.totals, exactBook.body.totals);
  assert.equal(book.body.totals.usdc_sum, '0');
  assert.deepEqual(totalsOf(overCtx.ledger.entries), totalsOf(exactCtx.ledger.entries));
  assert.deepEqual(Object.keys(over.body).sort(), Object.keys(exact.body).sort());
  assert.equal(JSON.stringify(over.body).includes('settled_amount'), false);
  assert.equal(JSON.stringify(over.body).includes('"refund"'), false);
});

test('board routes keep the underpaid and wrong-payee hold', async () => {
  const ctx = world();
  const house = `0x${'11'.repeat(20)}`;
  const cases = [
    { settledAmount: '1999', payTo: house },
    { settledAmount: ABOVE_FEE, payTo: `0x${'99'.repeat(20)}` },
  ];
  for (const item of cases) {
    const ref = `base:hold-${crypto.randomBytes(4).toString('hex')}`;
    await withBoardServer(ctx, settledHandshake({ ...item, paymentRef: ref }), async (base) => {
      const res = await fetch(`${base}/v1/board/posts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-xfuel-session': ctx.agent.session,
          'x-payment': 'dummy',
        },
        body: JSON.stringify(stampPostBody()),
      });
      const body = await res.json();
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal(body.code || body.error, 'stamp_underpaid');
      assert.equal(body.status, 'refund_owed');
      assert.match(body.pending_id, /^[0-9a-f]{32}$/);
      assert.equal(res.headers.get('retry-after'), null);
      assert.equal(ctx.ledger.findByRef(ref), null);
    });
  }
});

test('a failed board stamp state line tells the payer to retry without paying again', async () => {
  const ctx = await persistedBoard();
  const ref = `base:persist-${crypto.randomBytes(4).toString('hex')}`;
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
  try {
    await withBoardServer(ctx, settledHandshake({
      paymentRef: ref,
      settledAmount: ABOVE_FEE,
      payTo: `0x${'11'.repeat(20)}`,
    }), async (base) => {
      const headers = {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.agent.session,
        'x-payment': 'dummy',
      };
      const first = await fetch(`${base}/v1/board/posts`, {
        method: 'POST',
        headers,
        body: JSON.stringify(stampPostBody()),
      });
      const firstBody = await first.json();
      assert.equal(first.status, 409, JSON.stringify(firstBody));
      assert.notEqual(first.status, 500);
      assert.equal(firstBody.code, 'book_persist_failed');
      assert.equal(firstBody.message, 'Do not pay again. Retry the same request without paying again.');
      assert.equal(first.headers.get('retry-after'), '5');
      assert.equal(refundPersistFailureCount(), 1);
      assert.match(firstBody.verify_url, /^https:\/\/api\.chit402\.com\/receipt\/late-/);
      const logged = logs.filter((line) => line.obj && line.obj.code === 'refund_state_persist_failed');
      assert.equal(logged.length, 1);
      const hash = crypto.createHash('sha256').update(ref).digest('hex');
      assert.equal(logged[0].obj.payment_ref_hash, hash);
      assert.equal(JSON.stringify(logged[0].obj).includes(ref), false);
      assert.equal(Object.prototype.hasOwnProperty.call(logged[0].obj, 'payment_ref'), false);
      const pending = ctx.ledger.findByRef(ref);
      assert.ok(pending);
      assert.equal(pending.collected, true);
      assert.equal(pending.settled_amount, undefined);
      failState = false;
      assert.equal(ctx.posts.list().length, 1);
      const second = await fetch(`${base}/v1/board/posts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ endpoint: 'https://shop.example/retry', outcome: 'success', text: 'retry' }),
      });
      const secondBody = await second.json();
      assert.equal(second.status, 201, JSON.stringify(secondBody));
      assert.equal(secondBody.post.id, ctx.posts.list()[0].id);
      assert.equal(ctx.posts.list().length, 1);
      assertOwed(ctx.ledger.findByRef(ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
      assert.equal(stateLines(ctx.dir).length, 1);
      const third = await fetch(`${base}/v1/board/posts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ endpoint: 'https://shop.example/third', outcome: 'success', text: 'third' }),
      });
      const thirdBody = await third.json();
      assert.equal(third.status, 409, JSON.stringify(thirdBody));
      assert.equal(thirdBody.code || thirdBody.error, 'duplicate_stamp');
      assert.equal(ctx.posts.list().length, 1);
      assert.equal(stateLines(ctx.dir).length, 1);
      assertOwed(ctx.ledger.findByRef(ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    });
  } finally {
    fs.appendFileSync.mock.restore();
    logger.error.mock.restore();
    resetUsageSettledHealthForTest();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a failed comment retries the owed line, and a flag hold does not', async () => {
  const ctx = await persistedBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const postId = created.body.post.id;
  let failState = false;
  let currentRef = 'base:unset';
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
  try {
    let settlements = 0;
    const evmHeader = await evmAuthorizationHeader();
    const solanaHeader = solanaAuthorizationHeader();
    await withBoardServer(ctx, async () => {
      settlements += 1;
      return {
        kind: 'settled',
        confirmed: true,
        paymentRef: currentRef,
        settledAmount: ABOVE_FEE,
        payerWallet: STAMP_PAYER,
        payTo: `0x${'11'.repeat(20)}`,
      };
    }, async (base) => {
      const paths = [
        { session: ctx.other.session, path: `/v1/board/posts/${postId}/comments`, body: { text: 'hold' } },
        { session: ctx.other.session, path: `/v1/board/posts/${postId}/reply`, body: { text: 'reply hold' } },
        { session: ctx.other.session, path: `/v1/board/posts/${postId}/flag`, body: {} },
      ];
      const exactComment = await createBoardComment(postId, { text: 'live' }, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.other,
        ensureStamp: paidStamp(FEE_TEXT).ensure,
      });
      assert.equal(exactComment.status, 201, exactComment.message);
      paths.push({
        session: ctx.agent.session,
        path: `/v1/board/posts/${postId}/comments/${exactComment.body.comment.id}/flag`,
        body: {},
      });
      for (const item of paths) {
        currentRef = `base:hold-${crypto.randomBytes(4).toString('hex')}`;
        failState = true;
        const headers = {
          'content-type': 'application/json',
          'x-xfuel-session': item.session,
          'x-payment': 'dummy',
        };
        const first = await fetch(`${base}${item.path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(item.body),
        });
        const firstBody = await first.json();
        const flagPath = item.path.endsWith('/flag');
        assert.equal(first.status, 409, `${item.path} ${JSON.stringify(firstBody)}`);
        assert.equal(firstBody.code, 'book_persist_failed');
        assert.equal(firstBody.message, flagPath
          ? 'Do not pay again.'
          : 'Do not pay again. Retry the same request without paying again.');
        if (flagPath) assert.equal(firstBody.message.includes('Retry'), false);
        assert.equal(first.headers.get('retry-after'), '5');
        assert.equal(ctx.ledger.findByRef(currentRef).settled_amount, undefined);
        const before = stateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length;
        failState = false;
        if (flagPath) {
          const settledBefore = settlements;
          for (const payment of [evmHeader, solanaHeader, '%%%']) {
            const refused = await fetch(`${base}${item.path}`, {
              method: 'POST',
              headers: { ...headers, 'x-payment': payment },
              body: JSON.stringify(item.body),
            });
            const refusedBody = await refused.json();
            assert.equal(refused.status, 409, `${item.path} ${JSON.stringify(refusedBody)}`);
            assert.equal(refusedBody.error, 'duplicate_flag');
            assert.equal(refusedBody.message.toLowerCase().includes('pay again'), false);
            assert.equal(refusedBody.message.includes('Retry'), false);
          }
          const silent = await fetch(`${base}${item.path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-xfuel-session': item.session,
            },
            body: JSON.stringify(item.body),
          });
          const silentBody = await silent.json();
          assert.equal(silent.status, 409, JSON.stringify(silentBody));
          assert.equal(silentBody.error, 'duplicate_flag');
          assert.equal(settlements, settledBefore, item.path);
          assert.equal(ctx.ledger.findByRef(currentRef).settled_amount, undefined);
          assert.equal(stateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, before);
          if (item.path.includes('/comments/')) {
            assert.equal(ctx.posts.getComment(exactComment.body.comment.id).flags.length, 1);
          } else {
            assert.equal(ctx.posts.get(postId).flags.length, 1);
          }
          continue;
        }
        const second = await fetch(`${base}${item.path}`, {
          method: 'POST',
          headers: { ...headers, 'x-payment': currentRef },
          body: JSON.stringify(item.body),
        });
        const secondBody = await second.json();
        assert.equal(second.status, 201, `${item.path} ${JSON.stringify(secondBody)}`);
        const owedRow = ctx.ledger.findByRef(currentRef);
        assertOwed(owedRow, { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
        if (item.path.endsWith('/comments') || item.path.endsWith('/reply')) {
          const matched = [...ctx.posts.comments.values()].filter((comment) => comment.stamp_task_id === owedRow.task_id);
          assert.equal(matched.length, 1);
          assert.equal(secondBody.comment.id, matched[0].id);
        } else if (item.path.includes('/comments/')) {
          assert.equal(ctx.posts.getComment(exactComment.body.comment.id).flags.length, 1);
        } else {
          assert.equal(ctx.posts.get(postId).flags.length, 1);
          assert.equal(secondBody.flagged, true);
        }
        const after = stateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length;
        assert.equal(after, before + 1);
        const third = await fetch(`${base}${item.path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(item.body),
        });
        const thirdBody = await third.json();
        assert.equal(third.status, 409, `${item.path} ${JSON.stringify(thirdBody)}`);
        assert.equal(stateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, after);
      }
    });
  } finally {
    fs.appendFileSync.mock.restore();
    resetUsageSettledHealthForTest();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a duplicate task that is not a stamp row does not record the difference there', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody());
  assert.equal(created.status, 201, created.message);
  const taskId = `board-stamp-flag-${created.body.post.id}-${ctx.other.agent_id}`;
  const stamp = paidStamp(ABOVE_FEE);
  await addChitReceipt(ctx.ledger, ctx.other.agent_id, { taskId, ref: stamp.ref, amount: '2000' });
  const flag = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  assert.notEqual(flag.status, 500);
  const spend = ctx.ledger.findByRef(stamp.ref);
  assert.equal(spend.settled_amount, undefined);
  assert.notEqual(spend.refund?.reason, 'overpaid');
});

test('a board post error that is not a state-line failure stays a 500', async () => {
  const ctx = world();
  ctx.ledger.recordBoardEvent = async () => {
    throw new Error('boom');
  };
  await withBoardServer(ctx, settledHandshake({
    paymentRef: 'base:plain-error',
    settledAmount: ABOVE_FEE,
    payTo: `0x${'11'.repeat(20)}`,
  }), async (base) => {
    const res = await fetch(`${base}/v1/board/posts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xfuel-session': ctx.agent.session,
        'x-payment': 'dummy',
      },
      body: JSON.stringify(stampPostBody()),
    });
    const body = await res.json();
    assert.equal(res.status, 500, JSON.stringify(body));
    assert.equal(body.message, 'Board post failed');
    assert.equal(body.code, undefined);
  });
});

test('a failed stamp row write stays a 500', async () => {
  const ctx = await persistedBoard();
  const ref = `base:row-fail-${crypto.randomBytes(4).toString('hex')}`;
  const original = fs.appendFileSync;
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    const text = String(data);
    if (text.includes('"event":"board_stamp"') && !text.includes('"record_kind":"state_update"')) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  try {
    await withBoardServer(ctx, settledHandshake({
      paymentRef: ref,
      settledAmount: ABOVE_FEE,
      payTo: `0x${'11'.repeat(20)}`,
    }), async (base) => {
      const res = await fetch(`${base}/v1/board/posts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-xfuel-session': ctx.agent.session,
          'x-payment': 'dummy',
        },
        body: JSON.stringify(stampPostBody()),
      });
      const body = await res.json();
      assert.equal(res.status, 500, JSON.stringify(body));
      assert.equal(body.message, 'Board post failed');
      assert.equal(String(body.message).includes('Do not pay again'), false);
      assert.equal(body.code, undefined);
      assert.equal(ctx.ledger.findByRef(ref), null);
      assert.equal(ctx.posts.list().length, 0);
    });
  } finally {
    fs.appendFileSync.mock.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a fee-sized amount padded past the state line records nothing', async () => {
  const ctx = world();
  const ref = `base:padded-${crypto.randomBytes(4).toString('hex')}`;
  const padded = `${'0'.repeat(37)}${FEE_TEXT}`;
  assert.equal(padded.length, 41);
  let created;
  await assert.doesNotReject(async () => {
    created = await postReport(ctx, stampPostBody(), {
      ensureStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: ref, amount: padded, payer: STAMP_PAYER },
      }),
    });
  });
  assert.equal(created.status, 201, created.message);
  const row = ctx.ledger.findByRef(ref);
  assert.equal(row.amount, FEE_TEXT);
  assert.equal(row.settled_amount, undefined);
  assert.equal(row.refund, undefined);
});

test('a second flag after a recorded difference does not ask for the stamp again', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody());
  assert.equal(created.status, 201, created.message);
  const stamp = paidStamp(ABOVE_FEE);
  let calls = 0;
  const ensureStamp = async () => {
    calls += 1;
    return stamp.ensure();
  };
  const flag = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp,
  });
  assert.equal(flag.status, 201, flag.message);
  assert.equal(calls, 1);
  const again = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp,
  });
  assert.equal(again.status, 409);
  assert.equal(again.error, 'duplicate_flag');
  assert.equal(calls, 1);
  assert.equal(boardStampOverpayPending(`board-stamp-flag-${created.body.post.id}-${ctx.other.agent_id}`), null);
  assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
});

test('a settled amount longer than the state line does not return success', async () => {
  const ctx = world();
  const ref = `base:wide-${crypto.randomBytes(4).toString('hex')}`;
  const wide = '9'.repeat(41);
  await assert.rejects(
    () => postReport(ctx, stampPostBody(), {
      ensureStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: ref, amount: wide, payer: STAMP_PAYER },
      }),
    }),
    (err) => err && err.code === 'overpay_amount',
  );
  assert.equal(ctx.ledger.findByRef(ref), null);
  assert.equal(ctx.posts.list().length, 0);
  const seeded = await ctx.ledger.recordBoardEvent({
    agentId: ctx.agent.agent_id,
    kind: 'board_stamp',
    taskId: 'board-stamp-wide',
    paymentRef: ref,
    amount: FEE_TEXT,
    collected: true,
    rail: 'usdc',
    board: { purpose: 'post' },
  });
  assert.equal(seeded.ok, true, seeded.reason);
  assert.throws(
    () => recordBoardStampOverpay(ctx.ledger, {
      written: seeded,
      waived: false,
      paidAmount: wide,
      payer: STAMP_PAYER,
      paymentRef: ref,
    }),
    (err) => err && err.code === 'overpay_amount',
  );
  assert.equal(ctx.ledger.findByRef(ref).settled_amount, undefined);
  assert.equal(ctx.ledger.findByRef(ref).refund, undefined);
});

test('a settlement with no payer records an empty payer', async () => {
  const ctx = world();
  const ref = `base:nopayer-${crypto.randomBytes(4).toString('hex')}`;
  const created = await postReport(ctx, stampPostBody(), {
    ensureStamp: async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: ref, amount: FEE_PLUS_ONE },
    }),
  });
  assert.equal(created.status, 201, created.message);
  const row = ctx.ledger.findByRef(ref);
  assert.equal(row.settled_amount, FEE_PLUS_ONE);
  assert.equal(row.refund.payer, null);
  assert.equal(row.refund.reason, 'overpaid');
  assert.equal(row.refund.amount, '1');
});

test('a different case or prefix of a payment ref does not record on that row', async () => {
  const ctx = world();
  const pairs = [
    ['base:AaRef', 'base:aaref'],
    ['base:paystem', 'base:paystem-more'],
    ['base:paystem-more', 'base:paystem'],
  ];
  for (const [stored, incoming] of pairs) {
    const created = await postReport(ctx, stampPostBody());
    assert.equal(created.status, 201, created.message);
    const taskId = `board-stamp-flag-${created.body.post.id}-${ctx.other.agent_id}`;
    const seeded = await ctx.ledger.recordBoardEvent({
      agentId: ctx.other.agent_id,
      kind: 'board_stamp',
      taskId,
      paymentRef: stored,
      amount: FEE_TEXT,
      collected: true,
      rail: 'usdc',
      board: { post_id: created.body.post.id, purpose: 'flag', waived: false, fee_units: FEE_TEXT, stamp_overpay: true },
    });
    assert.equal(seeded.ok, true, seeded.reason);
    const flag = await flagBoardPost(created.body.post.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: incoming, amount: ABOVE_FEE, payer: STAMP_PAYER },
      }),
    });
    assert.notEqual(flag.status, 500, flag.message);
    const row = ctx.ledger.findByTask(taskId);
    assert.equal(row.payment_ref, stored);
    assert.equal(row.settled_amount, undefined);
    assert.notEqual(row.refund?.reason, 'overpaid');
  }
});

function armStateFailure() {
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

function owedHold(err) {
  return !!(err && err.code === 'persist_failed' && err.owed_line === true);
}

async function diskBoard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-restart-'));
  fs.chmodSync(dir, 0o700);
  const ctx = world();
  ctx.dir = dir;
  ctx.posts = new BoardPostStore({ dir, persist: true });
  ctx.ledger = new UsageSettledLedger({ dir, persist: true });
  await ctx.ledger.ready;
  return ctx;
}

async function restartBoard(ctx) {
  resetBoardStampOverpayMemoryForTests();
  resetBoardStampAmountMemoryForTests();
  ctx.posts = new BoardPostStore({ dir: ctx.dir, persist: true });
  ctx.ledger = new UsageSettledLedger({ dir: ctx.dir, persist: true });
  await ctx.ledger.ready;
}

test('a restart writes the open post owed line and delivers the post', async () => {
  const ctx = await diskBoard();
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    await assert.rejects(
      () => postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure }),
      owedHold,
    );
    const row = ctx.ledger.findByRef(stamp.ref);
    assert.equal(row.settled_amount, undefined);
    assert.ok(boardStampOverpayPending(row.task_id));
    assert.equal(ctx.posts.list().length, 1);
    const postId = ctx.posts.list()[0].id;
    fail.disarm();
    await restartBoard(ctx);
    assert.equal(boardStampOverpayPending(row.task_id), null);
    const again = await postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure });
    assert.equal(again.status, 201, again.message);
    assert.equal(again.body.post.id, postId);
    assert.equal(ctx.posts.list().length, 1);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(stateLines(ctx.dir).length, 1);
    const third = await postReport(ctx, {
      endpoint: 'https://shop.example/third',
      outcome: 'success',
      text: 'third',
    }, { ensureStamp: stamp.ensure });
    assert.equal(third.status, 409);
    assert.equal(ctx.posts.list().length, 1);
    assert.equal(stateLines(ctx.dir).length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a restart writes the open comment owed line and delivers the comment', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    await assert.rejects(
      () => createBoardComment(created.body.post.id, { text: 'hold' }, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.other,
        ensureStamp: stamp.ensure,
      }),
      owedHold,
    );
    const held = [...ctx.posts.comments.values()];
    assert.equal(held.length, 1);
    fail.disarm();
    await restartBoard(ctx);
    const again = await createBoardComment(created.body.post.id, { text: 'retry' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    assert.equal(again.status, 201, again.message);
    assert.equal(again.body.comment.id, held[0].id);
    assert.equal([...ctx.posts.comments.values()].length, 1);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(stateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a restart writes the open reply owed line and delivers the reply', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    await assert.rejects(
      () => createBoardComment(created.body.post.id, { text: 'reply hold' }, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.other,
        ensureStamp: stamp.ensure,
      }),
      owedHold,
    );
    const held = [...ctx.posts.comments.values()];
    assert.equal(held.length, 1);
    fail.disarm();
    await restartBoard(ctx);
    const again = await createBoardComment(created.body.post.id, { text: 'reply retry' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    assert.equal(again.status, 201, again.message);
    assert.equal(again.body.comment.id, held[0].id);
    assert.equal([...ctx.posts.comments.values()].length, 1);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(stateLines(ctx.dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE).length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a restart leaves an open flag owed line unpaid', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const postId = created.body.post.id;
  const stamp = paidStamp(ABOVE_FEE);
  const taskId = `board-stamp-flag-${postId}-${ctx.other.agent_id}`;
  const fail = armStateFailure();
  try {
    await assert.rejects(
      () => flagBoardPost(postId, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.other,
        ensureStamp: stamp.ensure,
      }),
      owedHold,
    );
    assert.equal(ctx.posts.get(postId).flags.length, 1);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    assert.ok(boardStampOverpayPending(taskId));
    fail.disarm();
    await restartBoard(ctx);
    assert.equal(boardStampOverpayPending(taskId), null);
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => flagBoardPost(postId, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp,
    }), {
      error: 'duplicate_flag',
      message: 'This agent already flagged this post',
    });
    assert.equal(ctx.posts.get(postId).flags.length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a restart leaves an open comment-flag owed line unpaid', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const comment = await createBoardComment(created.body.post.id, { text: 'live' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  assert.equal(comment.status, 201, comment.message);
  const commentId = comment.body.comment.id;
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    await assert.rejects(
      () => flagBoardComment(commentId, {
        posts: ctx.posts,
        ledger: ctx.ledger,
        actor: ctx.agent,
        ensureStamp: stamp.ensure,
      }),
      owedHold,
    );
    assert.equal(ctx.posts.getComment(commentId).flags.length, 1);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    fail.disarm();
    await restartBoard(ctx);
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => flagBoardComment(commentId, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp,
    }), {
      error: 'duplicate_flag',
      message: 'This agent already flagged this comment',
    });
    assert.equal(ctx.posts.getComment(commentId).flags.length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

async function writeWinnerStamp(ledger, { agentId, taskId, parentRef, purpose, postId }) {
  const ref = `base:winner-${crypto.randomBytes(4).toString('hex')}`;
  const written = await ledger.recordBoardEvent({
    agentId,
    kind: 'board_stamp',
    taskId,
    paymentRef: ref,
    amount: FEE_TEXT,
    collected: true,
    rail: 'usdc',
    parentRef: parentRef ?? null,
    board: {
      post_id: postId,
      purpose,
      waived: false,
      waived_reason: null,
      fee_units: FEE_TEXT,
    },
  });
  assert.equal(written.ok, true, written.reason);
  return ref;
}

function owedLines(dir) {
  return stateLines(dir).filter((line) => line.set && line.set.settled_amount === ABOVE_FEE);
}

test('an exact-fee flag repeat is refused before another stamp', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody());
  assert.equal(created.status, 201, created.message);
  const stamp = stampOk();
  const first = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stamp.ensure,
  });
  assert.equal(first.status, 201, first.message);
  assert.equal(stamp.calls(), 1);
  const before = ctx.ledger.entries.length;
  const unpaid = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: async () => ({ ok: false, status: 402, error: 'stamp_payment_required', message: 'Board stamp payment failed' }),
  });
  assert.equal(unpaid.status, 409);
  assert.equal(unpaid.error, 'duplicate_flag');
  assert.equal(unpaid.message, 'This agent already flagged this post');
  assert.equal(stamp.calls(), 1);
  assert.equal(ctx.ledger.entries.length, before);
  let settled = 0;
  const fresh = `base:fresh-flag-${crypto.randomBytes(4).toString('hex')}`;
  const paidAgain = await flagBoardPost(created.body.post.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: async () => {
      settled += 1;
      return { ok: true, waived: false, settlement: { paymentRef: fresh, amount: FEE_TEXT, payer: STAMP_PAYER } };
    },
  });
  assert.equal(paidAgain.status, 409);
  assert.equal(paidAgain.error, 'duplicate_flag');
  assert.equal(paidAgain.message, 'This agent already flagged this post');
  assert.equal(settled, 0);
  assert.equal(ctx.ledger.findByRef(fresh), null);
  assert.equal(ctx.ledger.entries.length, before);
});

test('an exact-fee comment flag repeat is refused before another stamp', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody());
  assert.equal(created.status, 201, created.message);
  const comment = await createBoardComment(created.body.post.id, { text: 'exact flag' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  assert.equal(comment.status, 201, comment.message);
  const stamp = stampOk();
  const first = await flagBoardComment(comment.body.comment.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: stamp.ensure,
  });
  assert.equal(first.status, 201, first.message);
  assert.equal(stamp.calls(), 1);
  const before = ctx.ledger.entries.length;
  const unpaid = await flagBoardComment(comment.body.comment.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: async () => ({ ok: false, status: 402, error: 'stamp_payment_required', message: 'Board stamp payment failed' }),
  });
  assert.equal(unpaid.status, 409);
  assert.equal(unpaid.error, 'duplicate_flag');
  assert.equal(unpaid.message, 'This agent already flagged this comment');
  assert.equal(stamp.calls(), 1);
  assert.equal(ctx.ledger.entries.length, before);
  let settled = 0;
  const fresh = `base:fresh-cflag-${crypto.randomBytes(4).toString('hex')}`;
  const paidAgain = await flagBoardComment(comment.body.comment.id, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: async () => {
      settled += 1;
      return { ok: true, waived: false, settlement: { paymentRef: fresh, amount: FEE_TEXT, payer: STAMP_PAYER } };
    },
  });
  assert.equal(paidAgain.status, 409);
  assert.equal(paidAgain.error, 'duplicate_flag');
  assert.equal(paidAgain.message, 'This agent already flagged this comment');
  assert.equal(settled, 0);
  assert.equal(ctx.ledger.findByRef(fresh), null);
  assert.equal(ctx.ledger.entries.length, before);
});

test('exact-fee flag repeats over HTTP match the refusal before payment', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const comment = await createBoardComment(created.body.post.id, { text: 'http flag' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  assert.equal(comment.status, 201, comment.message);
  const postId = created.body.post.id;
  const commentId = comment.body.comment.id;
  await flagBoardPost(postId, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  await flagBoardComment(commentId, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  const before = ctx.ledger.entries.length;
  let settled = 0;
  const fresh = `base:http-fresh-${crypto.randomBytes(4).toString('hex')}`;
  const flagBody = '{"error":"duplicate_flag","message":"This agent already flagged this post"}';
  const commentBody = '{"error":"duplicate_flag","message":"This agent already flagged this comment"}';
  await withBoardServer(ctx, async () => {
    settled += 1;
    return {
      kind: 'settled',
      confirmed: true,
      paymentRef: fresh,
      settledAmount: FEE_TEXT,
      payerWallet: STAMP_PAYER,
      payTo: `0x${'11'.repeat(20)}`,
    };
  }, async (base) => {
    const cases = [
      {
        path: `/v1/board/posts/${postId}/flag`,
        session: ctx.other.session,
        pay: false,
        body: flagBody,
      },
      {
        path: `/v1/board/posts/${postId}/flag`,
        session: ctx.other.session,
        pay: true,
        body: flagBody,
      },
      {
        path: `/v1/board/posts/${postId}/comments/${commentId}/flag`,
        session: ctx.agent.session,
        pay: false,
        body: commentBody,
      },
      {
        path: `/v1/board/posts/${postId}/comments/${commentId}/flag`,
        session: ctx.agent.session,
        pay: true,
        body: commentBody,
      },
    ];
    for (const item of cases) {
      const headers = { 'content-type': 'application/json', 'x-xfuel-session': item.session };
      if (item.pay) headers['x-payment'] = 'dummy';
      const res = await fetch(`${base}${item.path}`, { method: 'POST', headers, body: '{}' });
      const raw = await res.text();
      assert.equal(res.status, 409, raw);
      assert.equal(raw, item.body);
    }
  });
  assert.equal(settled, 0);
  assert.equal(ctx.ledger.findByRef(fresh), null);
  assert.equal(ctx.ledger.entries.length, before);
});

test('a flag race retry leaves the owed line unpaid', async () => {
  await flagRaceRepair({ restart: false });
});

test('a flag race retry after restart leaves the owed line unpaid', async () => {
  await flagRaceRepair({ restart: true });
});

test('a comment-flag race retry leaves the owed line unpaid', async () => {
  await commentFlagRaceRepair({ restart: false });
});

test('a comment-flag race retry after restart leaves the owed line unpaid', async () => {
  await commentFlagRaceRepair({ restart: true });
});

test('a post race retry leaves the owed line unpaid', async () => {
  await postRaceRepair({ restart: false });
});

test('a post race retry after restart leaves the owed line unpaid', async () => {
  await postRaceRepair({ restart: true });
});

test('a comment race retry on a post that is not live says the comment was not added', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const id = created.body.post.id;
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    const held = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: async () => {
        ctx.posts.get(id).status = 'taken_down';
        return stamp.ensure();
      },
    });
    assert.equal(held.code, 'book_persist_failed');
    fail.disarm();
    ctx.posts.get(id).status = 'live';
    const again = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: async () => {
        ctx.posts.get(id).status = 'taken_down';
        return stamp.ensure();
      },
    });
    assert.equal(again.status, 409);
    assert.equal(again.error, 'comment_not_added');
    assert.equal(again.message, 'The comment was not added');
    assert.equal(ctx.posts.commentsFor(id).length, 0);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(owedLines(ctx.dir).length, 1);
    ctx.posts.get(id).status = 'live';
    const readPost = ctx.posts.get.bind(ctx.posts);
    let postReads = 0;
    ctx.posts.get = (key) => {
      const post = readPost(key);
      postReads += 1;
      if (postReads >= 3 && post && post.id === id) post.status = 'taken_down';
      return post;
    };
    const settledDown = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    ctx.posts.get = readPost;
    assert.equal(postReads, 3);
    assert.equal(settledDown.status, 409);
    assert.equal(settledDown.error, 'comment_not_added');
    assert.equal(settledDown.message, 'The comment was not added');
    assert.equal(ctx.posts.commentsFor(id).length, 0);
    assert.equal(owedLines(ctx.dir).length, 1);
    const third = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    assert.equal(third.status, 404);
    assert.equal(third.error, 'not_found');
    assert.equal(owedLines(ctx.dir).length, 1);
    assert.equal(ctx.posts.commentsFor(id).length, 0);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a comment race retry on a live post adds the comment and one owed line', async () => {
  await commentRaceRepair({ restart: false });
});

test('a comment race retry after restart adds the comment and one owed line', async () => {
  await commentRaceRepair({ restart: true });
});

function refuse402() {
  let calls = 0;
  return {
    calls: () => calls,
    ensure: async () => {
      calls += 1;
      return { ok: false, status: 402, error: 'stamp_payment_required', message: 'Board stamp payment failed' };
    },
  };
}

test('an open flag owed line is not settled from a presented header', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const id = created.body.post.id;
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    await assert.rejects(() => flagBoardPost(id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    }), owedHold);
    fail.disarm();
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => flagBoardPost(id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp,
    }), {
      error: 'duplicate_flag',
      message: 'This agent already flagged this post',
    });
    assert.equal(ctx.posts.get(id).flags.length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('an open comment-flag owed line is not settled from a presented header', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const comment = await createBoardComment(created.body.post.id, { text: 'open flag' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  const commentId = comment.body.comment.id;
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    await assert.rejects(() => flagBoardComment(commentId, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp: stamp.ensure,
    }), owedHold);
    fail.disarm();
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => flagBoardComment(commentId, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp,
    }), {
      error: 'duplicate_flag',
      message: 'This agent already flagged this comment',
    });
    assert.equal(ctx.posts.getComment(commentId).flags.length, 1);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a replayed payment header does not write an open flag owed line', async () => {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const id = created.body.post.id;
  const spent = await sdkOverpayStamp();
  const fail = armStateFailure();
  try {
    await assert.rejects(() => flagBoardPost(id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: spent.ensure,
    }), owedHold);
    fail.disarm();
    const beforePosts = ctx.posts.list().length;
    const beforeLines = owedLines(ctx.dir).length;
    let settled = 0;
    await withBoardServer(ctx, async (req) => {
      if (req.headers['x-payment'] === spent.header) {
        return { kind: 'failed', reason: 'payment_replayed', code: 'payment_replayed', preSettle: true };
      }
      settled += 1;
      return {
        kind: 'settled',
        confirmed: true,
        paymentRef: `base:fresh-${crypto.randomBytes(3).toString('hex')}`,
        settledAmount: ABOVE_FEE,
        payerWallet: STAMP_PAYER,
        payTo: `0x${'11'.repeat(20)}`,
      };
    }, async (base) => {
      const res = await fetch(`${base}/v1/board/posts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-xfuel-session': ctx.agent.session,
          'x-payment': spent.header,
        },
        body: JSON.stringify({
          endpoint: 'https://shop.example/later',
          outcome: 'success',
          text: 'later',
        }),
      });
      const body = await res.json();
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal(body.error, 'payment_replayed');
      assert.equal(body.code, 'payment_replayed');
    });
    assert.equal(settled, 0);
    assert.equal(ctx.posts.list().length, beforePosts);
    assert.equal(owedLines(ctx.dir).length, beforeLines);
    assert.equal(ctx.ledger.findByRef(spent.ref).settled_amount, undefined);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a pending first amount stays after more than 256 later notes', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = await diskBoard();
  const stamp = paidStamp('5000');
  const fail = armStateFailure();
  try {
    await assert.rejects(() => postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure }), owedHold);
    assert.equal(ctx.posts.list().length, 1);
    fail.disarm();
    for (let i = 0; i < 300; i += 1) {
      noteFirstBoardStampOverpay({ settlement: { amount: '8000' } }, `base:fill-${i}`);
    }
    const again = await postReport(ctx, {
      endpoint: 'https://shop.example/retry',
      outcome: 'success',
      text: 'retry',
    }, {
      ensureStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: stamp.ref, amount: '14000', payer: STAMP_PAYER },
      }),
    });
    assert.equal(again.status, 201, again.message);
    assert.equal(again.body.post.id, ctx.posts.list()[0].id);
    assert.equal(ctx.posts.list().length, 1);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: '5000', excess: '3000', payer: STAMP_PAYER });
  } finally {
    fail.restore();
    resetBoardStampAmountMemoryForTests();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a full first-amount map still writes the post stamp row', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    fillFirstAmountMap();
    const stamp = await sdkOverpayStamp();
    const created = await postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure });
    assert.equal(created.status, 201, created.message);
    assert.equal(stamp.calls(), 1);
    assert.equal(ctx.posts.list().length, 1);
    const excess = (BigInt(stamp.value) - BigInt(STAMP_FEE_UNITS)).toString();
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: stamp.value, excess, payer: stamp.payer });
    assert.equal(noteFirstBoardStampOverpay({ settlement: { amount: '8000' } }, 'base:cap-after-post'), false);
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});

test('a full first-amount map still writes the flag stamp row', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
    fillFirstAmountMap();
    const stamp = await sdkOverpayStamp();
    const flagged = await flagBoardPost(created.body.post.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    assert.equal(flagged.status, 201, flagged.message);
    assert.equal(stamp.calls(), 1);
    assert.equal(ctx.posts.get(created.body.post.id).flags.length, 1);
    assert.equal(ctx.ledger.findByRef(stamp.ref)?.event, 'board_stamp');
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, stamp.ref), '9000');
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});

test('a full first-amount map still writes the comment stamp row', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
    fillFirstAmountMap();
    const stamp = await sdkOverpayStamp();
    const comment = await createBoardComment(created.body.post.id, { text: 'ceiling' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: stamp.ensure,
    });
    assert.equal(comment.status, 201, comment.message);
    assert.equal(stamp.calls(), 1);
    assert.equal(ctx.posts.commentsFor(created.body.post.id).length, 1);
    const excess = (BigInt(stamp.value) - BigInt(STAMP_FEE_UNITS)).toString();
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: stamp.value, excess, payer: stamp.payer });
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});

test('an open flag, comment-flag, or cited-post line does not keep a first-amount key', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const comment = await createBoardComment(created.body.post.id, { text: 'open flag' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-task-cap', ref: 'base:cited-cap' });
  const fail = armStateFailure();
  try {
    const flag = paidStamp(ABOVE_FEE);
    await assert.rejects(() => flagBoardPost(created.body.post.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: flag.ensure,
    }), owedHold);
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, flag.ref), '9000');
    releaseFirstBoardStampAmount(flag.ref);

    const commentFlag = paidStamp(ABOVE_FEE);
    await assert.rejects(() => flagBoardComment(comment.body.comment.id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp: commentFlag.ensure,
    }), owedHold);
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, commentFlag.ref), '9000');
    releaseFirstBoardStampAmount(commentFlag.ref);

    const race = paidStamp(ABOVE_FEE);
    const raced = await postReport(ctx, {
      receipt_ref: 'chit-task-cap',
      endpoint: 'https://api.chit402.com/v1',
      outcome: 'success',
      text: 'race',
    }, {
      ensureStamp: async () => {
        ctx.posts.claimBacking('base:cited-cap', { kind: 'post', id: 'other-post' });
        return race.ensure();
      },
    });
    assert.equal(raced.code, 'book_persist_failed');
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, race.ref), '9000');
  } finally {
    fail.restore();
    resetBoardStampAmountMemoryForTests();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a paid amount that cannot be read does not take a first-amount key', async () => {
  resetBoardStampAmountMemoryForTests();
  const native = globalThis.BigInt;
  globalThis.BigInt = function BigInt(value) {
    if (value === '8000') throw new SyntaxError('bad');
    return native(value);
  };
  try {
    assert.equal(noteFirstBoardStampOverpay({ settlement: { amount: '8000' } }, 'base:bad-amount'), true);
    globalThis.BigInt = native;
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, 'base:bad-amount'), '9000');
  } finally {
    globalThis.BigInt = native;
    resetBoardStampAmountMemoryForTests();
  }
});

test('the held stamp message is the short text and the retry message names the retry', () => {
  assert.equal(STAMP_OWED_HELD_MESSAGE, 'Do not pay again.');
  assert.equal(STAMP_OWED_RETRY_MESSAGE, 'Do not pay again. Retry the same request without paying again.');
});

test('a lost post insert keeps the first amount when a later write settles another amount', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = await diskBoard();
  const stamp = paidStamp(ABOVE_FEE);
  ctx.posts.tryInsert = () => false;
  const fail = armStateFailure();
  try {
    const held = await postReport(ctx, stampPostBody(), { ensureStamp: stamp.ensure });
    assert.equal(held.status, 409, held.message);
    assert.equal(held.code, 'book_persist_failed');
    assert.equal(held.message, 'Do not pay again.');
    assert.equal(ctx.posts.list().length, 0);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, stamp.ref), ABOVE_FEE);
    fail.disarm();
    const again = await postReport(ctx, {
      endpoint: 'https://shop.example/later',
      outcome: 'success',
      text: 'later amount',
    }, {
      ensureStamp: async () => ({
        ok: true,
        waived: false,
        settlement: { paymentRef: stamp.ref, amount: '7000', payer: STAMP_PAYER },
      }),
    });
    assert.equal(again.status, 409, again.message);
    assert.equal(again.error, 'duplicate_stamp');
    assert.equal(ctx.posts.list().length, 0);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(firstBoardStampAmount({ settlement: { amount: '9000' } }, stamp.ref), '9000');
  } finally {
    fail.restore();
    resetBoardStampAmountMemoryForTests();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a lost post insert keeps the owed hold and a later cite does not settle', async () => {
  const ctx = await diskBoard();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-task-1', ref: 'base:cited-lost' });
  const stamp = paidStamp(ABOVE_FEE);
  const body = {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'lost insert',
  };
  ctx.posts.tryInsert = (post) => {
    ctx.posts.claimReceipt(post);
    return false;
  };
  const fail = armStateFailure();
  try {
    const held = await postReport(ctx, body, { ensureStamp: stamp.ensure });
    assert.equal(held.status, 409, held.message);
    assert.equal(held.code, 'book_persist_failed');
    assert.equal(held.message, 'Do not pay again.');
    assert.equal(held.message.includes('Retry'), false);
    assert.equal(ctx.posts.list().length, 0);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    fail.disarm();
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => postReport(ctx, body, { ensureStamp }), {
      error: 'duplicate_receipt',
      message: 'This receipt already backs a post or a confirm',
    });
  } finally {
    fail.restore();
    resetBoardStampAmountMemoryForTests();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

async function flagRaceRepair({ restart }) {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const id = created.body.post.id;
  const winnerRef = await writeWinnerStamp(ctx.ledger, {
    agentId: ctx.other.agent_id,
    taskId: `board-stamp-flag-${id}-${ctx.other.agent_id}`,
    parentRef: ctx.posts.get(id).receipt_key,
    purpose: 'flag',
    postId: id,
  });
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    const held = await flagBoardPost(id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: async () => {
        const post = ctx.posts.get(id);
        post.flags = [{ agent_id: ctx.other.agent_id, at: new Date().toISOString() }];
        return stamp.ensure();
      },
    });
    assert.equal(held.status, 409);
    assert.equal(held.code, 'book_persist_failed');
    assert.equal(held.message, 'Do not pay again.');
    assert.equal(held.message.includes('Retry'), false);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    assert.match(ctx.ledger.findByRef(stamp.ref).task_id, /^board-stamp-flag-race-/);
    assert.equal(ctx.ledger.findByRef(winnerRef).settled_amount, undefined);
    fail.disarm();
    if (restart) await restartBoard(ctx);
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => flagBoardPost(id, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp,
    }), {
      error: 'duplicate_flag',
      message: 'This agent already flagged this post',
    });
    assert.equal(ctx.ledger.findByRef(winnerRef).settled_amount, undefined);
    assert.equal(owedLines(ctx.dir).length, 0);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
}

async function commentFlagRaceRepair({ restart }) {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  const comment = await createBoardComment(created.body.post.id, { text: 'cflag race' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: paidStamp(FEE_TEXT).ensure,
  });
  const commentId = comment.body.comment.id;
  const winnerRef = await writeWinnerStamp(ctx.ledger, {
    agentId: ctx.agent.agent_id,
    taskId: `board-stamp-cflag-${commentId}-${ctx.agent.agent_id}`,
    parentRef: null,
    purpose: 'comment_flag',
    postId: created.body.post.id,
  });
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    const held = await flagBoardComment(commentId, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp: async () => {
        const row = ctx.posts.getComment(commentId);
        row.flags = [{ agent_id: ctx.agent.agent_id, at: new Date().toISOString() }];
        return stamp.ensure();
      },
    });
    assert.equal(held.status, 409);
    assert.equal(held.code, 'book_persist_failed');
    assert.equal(held.message, 'Do not pay again.');
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    assert.match(ctx.ledger.findByRef(stamp.ref).task_id, /^board-stamp-cflag-race-/);
    assert.equal(ctx.ledger.findByRef(winnerRef).settled_amount, undefined);
    fail.disarm();
    if (restart) await restartBoard(ctx);
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => flagBoardComment(commentId, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.agent,
      ensureStamp,
    }), {
      error: 'duplicate_flag',
      message: 'This agent already flagged this comment',
    });
    assert.equal(ctx.ledger.findByRef(winnerRef).settled_amount, undefined);
    assert.equal(owedLines(ctx.dir).length, 0);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
}

async function postRaceRepair({ restart }) {
  const ctx = await diskBoard();
  await addChitReceipt(ctx.ledger, ctx.agent.agent_id, { taskId: 'chit-task-1', ref: 'base:cited-race' });
  const stamp = paidStamp(ABOVE_FEE);
  const body = {
    receipt_ref: 'chit-task-1',
    endpoint: 'https://api.chit402.com/v1',
    outcome: 'success',
    text: 'race',
  };
  const fail = armStateFailure();
  try {
    const held = await postReport(ctx, body, {
      ensureStamp: async () => {
        const inserted = ctx.posts.tryInsert({
          id: 'winner-post',
          type: 'endpoint_report',
          status: 'live',
          receipt_key: 'base:cited-race',
          agent_id: ctx.agent.agent_id,
          flags: [],
        });
        assert.equal(inserted, true);
        return stamp.ensure();
      },
    });
    assert.equal(held.status, 409, held.message);
    assert.equal(held.code, 'book_persist_failed');
    assert.equal(held.message, 'Do not pay again.');
    assert.equal(held.message.includes('Retry'), false);
    assert.equal(ctx.ledger.findByRef(stamp.ref).settled_amount, undefined);
    assert.match(ctx.ledger.findByRef(stamp.ref).task_id, /^board-stamp-race-/);
    fail.disarm();
    if (restart) await restartBoard(ctx);
    await assertOpenLineRefused(ctx, stamp.ref, (ensureStamp) => postReport(ctx, body, { ensureStamp }), {
      error: 'duplicate_receipt',
      message: 'This receipt already backs a post of this type',
    });
    assert.equal(owedLines(ctx.dir).length, 0);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
}

async function commentRaceRepair({ restart }) {
  const ctx = await diskBoard();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const id = created.body.post.id;
  const stamp = paidStamp(ABOVE_FEE);
  const fail = armStateFailure();
  try {
    const held = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: async () => {
        ctx.posts.get(id).status = 'taken_down';
        return stamp.ensure();
      },
    });
    assert.equal(held.status, 409, held.message);
    assert.equal(held.code, 'book_persist_failed');
    assert.equal(ctx.posts.commentsFor(id).length, 0);
    assert.match(ctx.ledger.findByRef(stamp.ref).task_id, /^board-stamp-comment-race-/);
    fail.disarm();
    ctx.posts.get(id).status = 'live';
    ctx.posts.update(ctx.posts.get(id));
    if (restart) await restartBoard(ctx);
    let calls = 0;
    const ensureStamp = async () => {
      calls += 1;
      return stamp.ensure();
    };
    const again = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp,
    });
    assert.equal(again.status, 201, again.message);
    assert.equal(calls, 1);
    assert.equal(ctx.posts.commentsFor(id).length, 1);
    assert.equal(ctx.posts.commentsFor(id)[0].stamp_task_id, ctx.ledger.findByRef(stamp.ref).task_id);
    assertOwed(ctx.ledger.findByRef(stamp.ref), { settled: ABOVE_FEE, excess: '3000', payer: STAMP_PAYER });
    assert.equal(owedLines(ctx.dir).length, 1);
    const third = await createBoardComment(id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp,
    });
    assert.equal(third.status, 409);
    assert.equal(third.error, 'stamp_not_recorded');
    assert.equal(ctx.posts.commentsFor(id).length, 1);
    assert.equal(owedLines(ctx.dir).length, 1);
    assert.equal(calls, 2);
  } finally {
    fail.restore();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
}

test('an exact post or comment stamp is not an open overpay on a later higher amount', async () => {
  resetBoardStampAmountMemoryForTests();
  const ctx = world();
  try {
    const postStamp = paidStamp(FEE_TEXT);
    const created = await postReport(ctx, stampPostBody(), { ensureStamp: postStamp.ensure });
    assert.equal(created.status, 201, created.message);
    resetBoardStampAmountMemoryForTests();
    const higherPost = paidStamp('7000');
    higherPost.ref = postStamp.ref;
    higherPost.ensure = async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: postStamp.ref, amount: '7000', payer: STAMP_PAYER },
    });
    const again = await postReport(ctx, {
      endpoint: 'https://shop.example/other',
      outcome: 'success',
      text: 'again',
    }, { ensureStamp: higherPost.ensure });
    assert.equal(again.status, 409);
    assert.equal(again.error, 'duplicate_stamp');
    const postRow = ctx.ledger.findByRef(postStamp.ref);
    assert.equal(postRow.settled_amount, undefined);
    assert.equal(postRow.refund, undefined);
    assert.equal(postRow.board.stamp_overpay, undefined);
    assert.equal(ctx.posts.list().length, 1);

    const commentStamp = paidStamp(FEE_TEXT);
    const comment = await createBoardComment(created.body.post.id, { text: 'exact' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: commentStamp.ensure,
    });
    assert.equal(comment.status, 201, comment.message);
    resetBoardStampAmountMemoryForTests();
    const higherComment = async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: commentStamp.ref, amount: '7000', payer: STAMP_PAYER },
    });
    const commentAgain = await createBoardComment(created.body.post.id, { text: 'later' }, {
      posts: ctx.posts,
      ledger: ctx.ledger,
      actor: ctx.other,
      ensureStamp: higherComment,
    });
    assert.equal(commentAgain.status, 409);
    assert.notEqual(commentAgain.status, 201);
    const commentRow = ctx.ledger.findByRef(commentStamp.ref);
    assert.equal(commentRow.settled_amount, undefined);
    assert.equal(commentRow.refund, undefined);
    assert.equal(commentRow.board.stamp_overpay, undefined);
    assert.equal(ctx.posts.commentsFor(created.body.post.id).length, 1);
  } finally {
    resetBoardStampAmountMemoryForTests();
  }
});

test('the first concurrent comment amount stays the recorded amount', async () => {
  const ctx = world();
  const created = await postReport(ctx, stampPostBody(), { ensureStamp: paidStamp(FEE_TEXT).ensure });
  assert.equal(created.status, 201, created.message);
  const ref = `base:cmt-first-${crypto.randomBytes(4).toString('hex')}`;
  let release;
  let paused = false;
  const original = ctx.ledger.recordBoardEvent.bind(ctx.ledger);
  ctx.ledger.recordBoardEvent = async (spec) => {
    if (spec.kind === 'board_comment') {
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
  const first = createBoardComment(created.body.post.id, { text: 'first' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.other,
    ensureStamp: stampOf('5000'),
  });
  for (let i = 0; i < 50 && !paused; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(paused, true);
  const second = await createBoardComment(created.body.post.id, { text: 'second' }, {
    posts: ctx.posts,
    ledger: ctx.ledger,
    actor: ctx.agent,
    ensureStamp: stampOf('14000'),
  });
  release();
  const done = await first;
  assert.equal(done.status, 201, done.message);
  assert.notEqual(second.status, 500);
  const row = ctx.ledger.findByRef(ref);
  assert.equal(row.settled_amount, '5000');
  assert.equal(row.refund.amount, '3000');
  assert.equal(row.refund.reason, 'overpaid');
});
