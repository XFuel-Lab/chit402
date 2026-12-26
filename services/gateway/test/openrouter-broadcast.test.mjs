/**
 * OpenRouter Broadcast webhook → Chit receipts.
 *
 * Fixtures are FABRICATED OTLP JSON (see test/fixtures/openrouter/). They are
 * not captured customer traces. Prompt and completion strings in the fixture
 * must never appear on a receipt.
 */
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.OPENROUTER_BROADCAST_ENABLED = 'true';
process.env.OPENROUTER_BROADCAST_PILOT_FREE = 'true';
process.env.OPENROUTER_KEY_ENCRYPTION_SECRET = 'test-only-openrouter-key-secret';

const { Wallet } = await import('ethers');
const { createApp } = await import('../src/server.js');
const { UsageSettledLedger, entryQualifiesForCap, entryQualifiesForTotals } = await import('../src/usage-settled.js');
const { canonicalRegisterRecoverMessage } = await import('../src/agent-registry.js');
const {
  resetOpenRouterBroadcastForTests,
  createOpenRouterBook,
  ingestOpenRouterBroadcast,
  parseOtlpGenerations,
  setOpenRouterGenerationClientForTests,
  setOpenRouterVerificationDelayForTests,
  flushOpenRouterVerifications,
  encryptOpenRouterApiKey,
  decryptOpenRouterApiKey,
  configureOpenRouterBroadcast,
  OPENROUTER_LEDGER_BIND_NEXT,
} = await import('../src/openrouter-broadcast.js');
const { mergeReceiptView, verifyReceiptEcdsaWithJwks } = await import('../src/receipt.js');
const { getJwks } = await import('../src/issuer-key.js');

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'openrouter', 'broadcast-generation.json');
const FIXTURE = JSON.parse(readFileSync(fixturePath, 'utf8'));
const PROMPT = 'FABRICATED_PROMPT_DO_NOT_STORE';
const COMPLETION = 'FABRICATED_COMPLETION_DO_NOT_STORE';

describe('OpenRouter Broadcast', { concurrency: 1 }, () => {

let server;
let base;
let app;

before(async () => {
  app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  resetOpenRouterBroadcastForTests();
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  resetOpenRouterBroadcastForTests();
  process.env.OPENROUTER_BROADCAST_ENABLED = 'true';
  process.env.OPENROUTER_BROADCAST_PILOT_FREE = 'true';
  delete process.env.OPENROUTER_BROADCAST_DAILY_CAP;
  delete process.env.OPENROUTER_BROADCAST_RATE_PER_MIN;
});

function authHeaders(key, extra = {}) {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${key}`,
    ...extra,
  };
}

async function mintBook(body = {}, key = null, headers = {}) {
  const res = await fetch(`${base}/v1/openrouter/books`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('parser keeps generation spans and drops prompt text', () => {
  assert.match(FIXTURE._fixture, /FABRICATED/);
  const generations = parseOtlpGenerations(FIXTURE);
  assert.equal(generations.length, 2);
  assert.equal(generations[0].generationId, 'gen-fixture-fabricated-001');
  assert.equal(generations[0].model, 'google/gemini-2.5-flash');
  assert.equal(generations[0].providerName, 'Google');
  assert.equal(generations[0].providerSlug, 'google');
  assert.equal(generations[0].promptTokens, 120);
  assert.equal(generations[0].completionTokens, 40);
  assert.equal(generations[0].inputCostUsd, '0.00012');
  assert.equal(generations[0].outputCostUsd, '0.00034');
  assert.equal(generations[0].totalCostUsd, '0.00046');
  assert.equal(generations[0].userId, 'user-fixture-1');
  assert.equal(generations[0].sessionId, 'session-fixture-1');
  assert.equal(generations[0].traceMetadata.environment, 'fabricated');
  assert.equal(generations[0].contentDropped, true);
  assert.equal(generations[1].agentId, 'fixture-agent');
  assert.equal(JSON.stringify(generations).includes(PROMPT), false);
  assert.equal(JSON.stringify(generations).includes(COMPLETION), false);
});

test('connection test returns 200 and a missing key is rejected', async () => {
  const created = await mintBook({ label: 'broadcast' });
  assert.equal(created.status, 201);
  assert.equal(created.json.shown_once, true);
  assert.match(created.json.ingest_key, /^chit_or_/);
  assert.match(created.json.webhook.url, /\/v1\/openrouter\/broadcast$/);

  const anon = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-connection': 'true' },
    body: '{}',
  });
  assert.equal(anon.status, 401);

  const testRes = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key, { 'x-test-connection': 'true' }),
    body: '{}',
  });
  assert.equal(testRes.status, 200);
  const testBody = await testRes.json();
  assert.equal(testBody.ok, true);
  assert.equal(testBody.test, true);

  const custom = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-chit-ingest-key': created.json.ingest_key,
      'x-test-connection': 'true',
    },
    body: '{}',
  });
  assert.equal(custom.status, 200);
});

test('fixture stamps reported receipts, drops content, and replays on generation id', async () => {
  const parent = await mintBook({ label: 'parent' });
  const child = await mintBook({ agent_id: 'fixture-agent', label: 'agent' }, parent.json.ingest_key);
  assert.equal(child.status, 201);
  assert.equal(child.json.family_id, parent.json.family_id);
  assert.notEqual(child.json.ingest_key, parent.json.ingest_key);

  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(parent.json.ingest_key),
    body: JSON.stringify(FIXTURE),
  });
  assert.equal(posted.status, 200);
  const body = await posted.json();
  assert.equal(body.stamped, 2);
  assert.equal(body.replayed, 0);
  assert.equal(body.skipped, 1);
  assert.equal(body.capped, 0);
  assert.equal(body.stamp_charged, false);
  assert.equal(body.stamp_fee_usd, '0.002');
  assert.equal(body.pilot_free, true);
  assert.equal(JSON.stringify(body).includes(PROMPT), false);
  assert.equal(JSON.stringify(body).includes(COMPLETION), false);

  const again = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(parent.json.ingest_key),
    body: JSON.stringify(FIXTURE),
  });
  const replay = await again.json();
  assert.equal(replay.stamped, 0);
  assert.equal(replay.replayed, 2);
  assert.equal(replay.receipts[0].verify_url, body.receipts[0].verify_url);

  const parentList = await fetch(`${base}/v1/openrouter/books/${parent.json.book_id}/receipts`, {
    headers: { authorization: `Bearer ${parent.json.ingest_key}` },
  });
  assert.equal(parentList.status, 200);
  const parentRows = await parentList.json();
  assert.equal(parentRows.receipts.length, 1);
  const receipt = parentRows.receipts[0];
  const view = mergeReceiptView(receipt);
  assert.equal(view.payment.rail, 'reported');
  assert.equal(view.payment.collected, false);
  assert.equal(view.payment.ref, `openrouter:${parent.json.family_id}:gen-fixture-fabricated-001`);
  assert.equal(view.payment.asset, 'USD');
  assert.equal(view.settlement.kind, 'reported');
  assert.equal(view.settlement.attested_by, 'book_holder_report');
  assert.equal(receipt.attestation_note.includes('did not verify this payload with OpenRouter'), true);
  assert.equal(receipt.task_id.includes('gen-fixture'), false);
  assert.match(receipt.task_id, /^openrouter-[0-9a-f]{32}$/);
  assert.equal(view.kind, 'openrouter_broadcast');
  assert.equal(view.route.model, 'google/gemini-2.5-flash');
  assert.equal(view.route.model, receipt.reported.model);
  assert.equal(view.route.requested_model ?? null, null);
  assert.notEqual(view.route.substituted, true);
  assert.equal(receipt.route_meta?.substituted ?? null, null);
  assert.equal(view.fulfillment.intent.job_kind, 'openrouter_broadcast');
  assert.equal(receipt.source, 'openrouter_broadcast');
  assert.equal(receipt.stamp.fee_usd, '0.002');
  assert.equal(receipt.stamp.charged, false);
  assert.equal(receipt.stamp.waived, true);
  assert.equal(receipt.reported.generation_id, 'gen-fixture-fabricated-001');
  assert.equal(receipt.reported.total_cost_usd, '0.00046');
  assert.equal(receipt.reported.user_id, 'user-fixture-1');
  assert.equal(receipt.reported.session_id, 'session-fixture-1');
  assert.equal(receipt.reported.trace_metadata.environment, 'fabricated');
  assert.equal(receipt.reported.content_dropped, true);
  assert.equal(receipt.usage.prompt_tokens, 120);
  assert.equal(receipt.usage.completion_tokens, 40);
  assert.match(receipt.verify_url, /\/receipt\/openrouter-[0-9a-f]{32}$/);
  assert.equal(receipt.verify_url.includes('gen-fixture'), false);
  const packed = JSON.stringify(parentRows);
  assert.equal(packed.includes(PROMPT), false);
  assert.equal(packed.includes(COMPLETION), false);

  const jwks = getJwks();
  const verified = await verifyReceiptEcdsaWithJwks(receipt, jwks);
  assert.equal(verified.valid, true);

  const childList = await fetch(`${base}/v1/openrouter/books/${child.json.book_id}/receipts`, {
    headers: { 'x-chit-ingest-key': child.json.ingest_key },
  });
  const childRows = await childList.json();
  assert.equal(childRows.receipts.length, 1);
  assert.equal(childRows.receipts[0].reported.generation_id, 'gen-fixture-fabricated-002');
  assert.equal(childRows.receipts[0].reported.agent_id, 'fixture-agent');
  assert.equal(childRows.receipts[0].reported.routed_by, 'agent_id');

  const locked = await fetch(`${base}/v1/openrouter/books/${parent.json.book_id}/receipts`);
  assert.equal(locked.status, 401);

  const summary = await fetch(`${base}/v1/openrouter/books/${parent.json.book_id}/summary`);
  assert.equal(summary.status, 200);
  const summaryBody = await summary.json();
  assert.equal(summaryBody.generations, 0);
  assert.equal(summaryBody.reported_usd, '0');
  assert.equal(summaryBody.stamp_charged, false);
  assert.equal(summaryBody.collected, false);
  assert.equal(summaryBody.verified, false);
  assert.equal(summaryBody.verified_with, null);
  assert.equal(summaryBody.stamp_fee_usd_recorded, '0');
  assert.equal(summaryBody.public, true);
  const summaryText = JSON.stringify(summaryBody);
  assert.equal(summaryText.includes('gen-fixture'), false);
  assert.equal(summaryText.includes(PROMPT), false);
  assert.equal(summaryText.includes('user-fixture'), false);

  const verify = await fetch(receipt.verify_url.replace(/^https?:\/\/[^/]+/, base), {
    headers: { accept: 'application/json' },
  });
  assert.equal(verify.status, 200);
  const verifyBody = await verify.json();
  assert.equal(verifyBody.task_id, receipt.task_id);
  assert.equal(JSON.stringify(verifyBody).includes(PROMPT), false);
  const html = await fetch(receipt.verify_url.replace(/^https?:\/\/[^/]+/, base));
  const page = await html.text();
  assert.match(page, /Check this receipt/);
  assert.doesNotMatch(page, /Unsigned shell/);
  assert.equal(page.includes('Attested by'), false);
  assert.equal(page.includes('OpenRouter report'), false);
  assert.equal(page.includes('REPORTED'), false);
  assert.equal(page.includes(PROMPT), false);
  assert.equal(page.includes(COMPLETION), false);
  assert.equal(page.includes('Foreign ingest'), false);
});

test('the same generation id on another family is a new receipt, and the id is not guessable', async () => {
  const a = await mintBook();
  const b = await mintBook();
  const one = structuredClone(FIXTURE);
  one.resourceSpans[0].scopeSpans[0].spans = [one.resourceSpans[0].scopeSpans[0].spans[0]];

  const post = (key) => fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(key),
    body: JSON.stringify(one),
  });

  const first = await (await post(a.json.ingest_key)).json();
  const second = await (await post(b.json.ingest_key)).json();
  assert.equal(first.stamped, 1);
  assert.equal(first.replayed, 0);
  assert.equal(second.stamped, 1);
  assert.equal(second.replayed, 0);
  assert.notEqual(first.receipts[0].book_id, second.receipts[0].book_id);
  assert.notEqual(first.receipts[0].task_id, second.receipts[0].task_id);
  assert.notEqual(first.receipts[0].verify_url, second.receipts[0].verify_url);
  for (const row of [first.receipts[0], second.receipts[0]]) {
    assert.equal(row.task_id.includes('gen-fixture-fabricated-001'), false);
    assert.match(row.task_id, /^openrouter-[0-9a-f]{32}$/);
  }

  const replay = await (await post(a.json.ingest_key)).json();
  assert.equal(replay.stamped, 0);
  assert.equal(replay.replayed, 1);
  assert.equal(replay.receipts[0].verify_url, first.receipts[0].verify_url);
  assert.equal(replay.receipts[0].book_id, a.json.book_id);

  const sibling = await mintBook({ label: 'sibling' }, a.json.ingest_key);
  assert.equal(sibling.json.family_id, a.json.family_id);
  const sib = await (await post(sibling.json.ingest_key)).json();
  assert.equal(sib.stamped, 0);
  assert.equal(sib.replayed, 1);
  assert.equal(sib.receipts[0].verify_url, first.receipts[0].verify_url);

  const guessed = await fetch(`${base}/receipt/openrouter-gen-fixture-fabricated-001`, {
    headers: { accept: 'application/json' },
  });
  assert.notEqual(guessed.status, 200);
  const guessedBody = await guessed.json();
  const guessedText = JSON.stringify(guessedBody);
  assert.equal(guessedText.includes(first.receipts[0].task_id), false);
  assert.equal(guessedText.includes(second.receipts[0].task_id), false);
  assert.equal(guessedText.includes('gemini'), false);
  assert.equal(guessedText.includes(PROMPT), false);
});

test('chit_book tag routes within the family and a foreign book id does not', async () => {
  const parent = await mintBook();
  const child = await mintBook({ label: 'tagged' }, parent.json.ingest_key);
  const payload = structuredClone(FIXTURE);
  payload.resourceSpans[0].scopeSpans[0].spans[0].attributes.push({
    key: 'trace.metadata.chit_book',
    value: { stringValue: child.json.book_id },
  });
  payload.resourceSpans[0].scopeSpans[0].spans[2].attributes =
    payload.resourceSpans[0].scopeSpans[0].spans[2].attributes.filter((attr) => attr.key !== 'trace.metadata.agent_id');

  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(parent.json.ingest_key),
    body: JSON.stringify(payload),
  });
  const body = await posted.json();
  assert.equal(body.stamped, 2);
  const first = body.receipts.find((row) => row.generation_id === 'gen-fixture-fabricated-001');
  const second = body.receipts.find((row) => row.generation_id === 'gen-fixture-fabricated-002');
  assert.equal(first.book_id, child.json.book_id);
  assert.equal(second.book_id, parent.json.book_id);

  const outsider = structuredClone(FIXTURE);
  const only = outsider.resourceSpans[0].scopeSpans[0].spans[0];
  only.attributes = only.attributes.map((attr) => (
    attr.key === 'gen_ai.response.id'
      ? { key: attr.key, value: { stringValue: 'gen-fixture-outsider' } }
      : attr
  ));
  only.attributes.push({
    key: 'trace.metadata.chit_book',
    value: { stringValue: 'orb_not_in_this_family' },
  });
  outsider.resourceSpans[0].scopeSpans[0].spans = [only];
  const missed = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(parent.json.ingest_key),
    body: JSON.stringify(outsider),
  });
  const missedBody = await missed.json();
  assert.equal(missedBody.stamped, 1);
  assert.equal(missedBody.receipts[0].book_id, parent.json.book_id);
});

test('daily cap stops new generations and still replays the one already stamped', async () => {
  process.env.OPENROUTER_BROADCAST_DAILY_CAP = '1';
  const created = await mintBook();
  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(FIXTURE),
  });
  const body = await posted.json();
  assert.equal(posted.status, 200);
  assert.equal(body.stamped, 1);
  assert.equal(body.capped, 1);
  assert.equal(body.capped_generation_ids.length, 1);

  const replay = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(FIXTURE),
  });
  const again = await replay.json();
  assert.equal(again.replayed, 1);
  assert.equal(again.stamped, 0);
  assert.equal(again.capped, 1);
});

test('rate limit applies per key', async () => {
  process.env.OPENROUTER_BROADCAST_RATE_PER_MIN = '2';
  const created = await mintBook();
  const send = () => fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key, { 'x-test-connection': 'true' }),
    body: '{}',
  });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get('retry-after'));
});

test('feature flag hides the routes', async () => {
  process.env.OPENROUTER_BROADCAST_ENABLED = 'false';
  const created = await mintBook();
  assert.equal(created.status, 404);
  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(posted.status, 404);
});

test('pilot off still records the fee and does not charge', async () => {
  process.env.OPENROUTER_BROADCAST_PILOT_FREE = 'false';
  const created = await mintBook();
  const one = structuredClone(FIXTURE);
  one.resourceSpans[0].scopeSpans[0].spans = [one.resourceSpans[0].scopeSpans[0].spans[0]];
  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(one),
  });
  const body = await posted.json();
  assert.equal(body.pilot_free, false);
  assert.equal(body.stamp_charged, false);
  const list = await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/receipts`, {
    headers: { authorization: `Bearer ${created.json.ingest_key}` },
  });
  const rows = await list.json();
  assert.equal(rows.receipts[0].stamp.charged, false);
  assert.equal(rows.receipts[0].stamp.waived, false);
  assert.equal(rows.receipts[0].stamp.charge_status, 'unbilled');
  assert.equal(rows.receipts[0].stamp.fee_usd, '0.002');
});

function house() {
  return {
    registry: app.locals.__test.agentRegistry,
    ledger: app.locals.__test.usageSettled,
  };
}

async function stampViaHttp(ingestKey, generationId) {
  const res = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(ingestKey),
    body: JSON.stringify(oneGeneration(generationId)),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('no auth plus a numeric agent_id writes no ledger rows', async () => {
  const { registry, ledger } = house();
  const identity = registry.allocate({ taskId: 'task-or-unauth' });
  const id = identity.agent_id;
  const before = ledger.listByAgent(id).length;
  const created = await mintBook({ agent_id: String(id) });
  assert.equal(created.status, 201);
  assert.equal(created.json.agent_id, String(id));
  assert.equal(created.json.ledger_attached, false);
  assert.equal(JSON.stringify(created.json).includes(identity.session), false);
  const posted = await stampViaHttp(created.json.ingest_key, 'gen-or-unauth');
  assert.equal(posted.status, 200);
  assert.equal(posted.json.stamped, 1);
  assert.equal(ledger.listByAgent(id).length, before);

  const known = { get(n) { return Number(n) === id ? { agent_id: id, session: identity.session } : null; } };
  const direct = createOpenRouterBook({ agent_id: String(id) }, { registry: known });
  assert.equal(direct.ok, true);
  assert.equal(direct.book.ledger_bound, false);
  assert.equal(direct.book.agent_id_numeric, null);
  const privateLedger = new UsageSettledLedger();
  const ingested = await ingestOpenRouterBroadcast(oneGeneration('gen-or-unauth-direct'), {
    book: direct.book,
    ledger: privateLedger,
    registry: known,
    baseUrl: 'http://127.0.0.1',
    signingSecret: 'test-receipt-secret',
  });
  assert.equal(ingested.body.stamped, 1);
  assert.equal(privateLedger.listByAgent(id).length, 0);
});

test('a session for a different agent is refused and writes no ledger rows', async () => {
  const { registry, ledger } = house();
  const owner = registry.allocate({ taskId: 'task-or-owner' });
  const other = registry.allocate({ taskId: 'task-or-other' });
  const before = ledger.listByAgent(owner.agent_id).length;
  const created = await mintBook({
    agent_id: String(owner.agent_id),
    session: other.session,
  });
  assert.equal(created.status, 403);
  assert.equal(created.json.error, 'session_mismatch');
  assert.equal(created.json.message, 'presented session does not match this agent');
  assert.equal(created.json.next, OPENROUTER_LEDGER_BIND_NEXT);
  assert.equal(created.json.ingest_key, undefined);
  assert.equal(JSON.stringify(created.json).includes(other.session), false);
  assert.equal(JSON.stringify(created.json).includes(owner.session), false);
  assert.equal(ledger.listByAgent(owner.agent_id).length, before);

  const viaHeader = await mintBook(
    { agent_id: String(owner.agent_id) },
    null,
    { 'x-xfuel-session': other.session },
  );
  assert.equal(viaHeader.status, 403);
  assert.equal(viaHeader.json.error, 'session_mismatch');
  assert.equal(ledger.listByAgent(owner.agent_id).length, before);
});

test('the agent session attaches the book and the USDC spent total stays put', async () => {
  const { registry, ledger } = house();
  const owner = registry.allocate({ taskId: 'task-or-self' });
  const second = registry.allocate({ taskId: 'task-or-self-2' });
  const created = await mintBook({
    agent_id: String(owner.agent_id),
    session: owner.session,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.ledger_attached, true);
  assert.equal(JSON.stringify(created.json).includes(owner.session), false);
  const posted = await stampViaHttp(created.json.ingest_key, 'gen-or-self');
  assert.equal(posted.status, 200);
  assert.equal(posted.json.stamped, 1);
  const rows = ledger.listByAgent(owner.agent_id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].evidence, 'openrouter_reported');
  assert.equal(rows[0].rail, 'reported');
  assert.equal(rows[0].collected, false);
  assert.equal(entryQualifiesForCap(rows[0]), false);
  assert.equal(entryQualifiesForTotals(rows[0]), false);
  assert.equal(ledger.sumCollectedByAgent(owner.agent_id), 0n);
  assert.equal(ledger.sumCollectedByAgentToday(owner.agent_id), 0n);

  const headerBound = await mintBook(
    { agent_id: String(second.agent_id) },
    null,
    { 'x-xfuel-session': second.session },
  );
  assert.equal(headerBound.status, 201);
  assert.equal(headerBound.json.ledger_attached, true);
  const again = await stampViaHttp(headerBound.json.ingest_key, 'gen-or-self-2');
  assert.equal(again.json.stamped, 1);
  assert.equal(ledger.listByAgent(second.agent_id).length, 1);
  assert.equal(ledger.listByAgent(second.agent_id)[0].collected, false);
  assert.equal(ledger.sumCollectedByAgent(second.agent_id), 0n);
  assert.equal(ledger.sumCollectedByAgent(owner.agent_id), 0n);

  const summary = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/summary`)).json();
  assert.equal(summary.generations, 0);
  assert.equal(summary.collected, false);
  assert.equal(summary.verified, false);
  assert.equal(summary.verified_with, null);
  assert.equal(JSON.stringify(summary).includes(PROMPT), false);
  assert.equal(JSON.stringify(summary).includes('gen-or-self'), false);
});

test('a valid wallet-control bind attaches the book to that agent', async () => {
  const { registry, ledger } = house();
  const signer = Wallet.createRandom();
  const bound = registry.upsert({
    agentWallet: signer.address,
    taskId: 'task-or-bind',
    kind: 'eoa',
  });
  const identity = bound.identity;
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signer.signMessage(
    canonicalRegisterRecoverMessage(identity.task_id, signer.address, timestamp),
  );
  const created = await mintBook({
    agent_id: String(identity.agent_id),
    wallet_signature: signature,
    signature_timestamp: timestamp,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.ledger_attached, true);
  assert.equal(JSON.stringify(created.json).includes(signature), false);
  assert.equal(JSON.stringify(created.json).includes(identity.session), false);
  const posted = await stampViaHttp(created.json.ingest_key, 'gen-or-bind');
  assert.equal(posted.json.stamped, 1);
  const rows = ledger.listByAgent(identity.agent_id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].collected, false);
  assert.equal(entryQualifiesForCap(rows[0]), false);
  assert.equal(ledger.sumCollectedByAgent(identity.agent_id), 0n);
});

test('a forged or expired wallet-control bind is refused', async () => {
  const { registry, ledger } = house();
  const signer = Wallet.createRandom();
  const bound = registry.upsert({
    agentWallet: signer.address,
    taskId: 'task-or-bind-bad',
    kind: 'eoa',
  });
  const identity = bound.identity;
  const before = ledger.listByAgent(identity.agent_id).length;
  const timestamp = Math.floor(Date.now() / 1000);
  const forger = Wallet.createRandom();
  const forged = await forger.signMessage(
    canonicalRegisterRecoverMessage(identity.task_id, signer.address, timestamp),
  );
  const forgedBook = await mintBook({
    agent_id: String(identity.agent_id),
    wallet_signature: forged,
    signature_timestamp: timestamp,
  });
  assert.equal(forgedBook.status, 401);
  assert.equal(forgedBook.json.error, 'wallet_signature_invalid');
  assert.equal(forgedBook.json.next, OPENROUTER_LEDGER_BIND_NEXT);
  assert.equal(forgedBook.json.ingest_key, undefined);
  assert.equal(JSON.stringify(forgedBook.json).includes(forged), false);

  const expiredAt = timestamp - 301;
  const expired = await signer.signMessage(
    canonicalRegisterRecoverMessage(identity.task_id, signer.address, expiredAt),
  );
  const expiredBook = await mintBook({
    agent_id: String(identity.agent_id),
    wallet_signature: expired,
    signature_timestamp: expiredAt,
  });
  assert.equal(expiredBook.status, 401);
  assert.equal(expiredBook.json.error, 'wallet_signature_invalid');
  assert.equal(expiredBook.json.message, 'wallet signature timestamp is outside the recovery window');
  assert.equal(expiredBook.json.next, OPENROUTER_LEDGER_BIND_NEXT);
  assert.equal(expiredBook.json.ingest_key, undefined);
  assert.equal(ledger.listByAgent(identity.agent_id).length, before);
});

const OR_KEY = 'sk-or-v1-fixture-redact-aaa';
const OR_KEY_ROTATED = 'sk-or-v1-fixture-redact-bbb';

function oneGeneration(id = 'gen-fixture-fabricated-001') {
  const payload = structuredClone(FIXTURE);
  const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
  span.attributes = span.attributes.map((attr) => (
    attr.key === 'gen_ai.response.id'
      ? { key: attr.key, value: { stringValue: id } }
      : attr
  ));
  payload.resourceSpans[0].scopeSpans[0].spans = [span];
  return payload;
}

function taggedGeneration(id, agentId) {
  const payload = oneGeneration(id);
  const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
  span.attributes = span.attributes.filter((attr) => attr.key !== 'trace.metadata.agent_id');
  span.attributes.push({
    key: 'trace.metadata.agent_id',
    value: { stringValue: String(agentId) },
  });
  return payload;
}

function generationBody(over = {}) {
  return {
    data: {
      id: 'gen-fixture-fabricated-001',
      model: 'google/gemini-2.5-flash',
      native_tokens_prompt: 120,
      native_tokens_completion: 40,
      total_cost: 0.00046,
      ...over,
    },
  };
}

async function attachKey(bookId, ingestKey, apiKey) {
  const res = await fetch(`${base}/v1/openrouter/books/${bookId}/openrouter-key`, {
    method: 'PUT',
    headers: authHeaders(ingestKey),
    body: JSON.stringify({ api_key: apiKey }),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('an OpenRouter key is encrypted at rest and never returned', async () => {
  const enc = encryptOpenRouterApiKey(OR_KEY);
  assert.equal(enc.ok, true);
  assert.equal(enc.enc.includes(OR_KEY), false);
  assert.equal(decryptOpenRouterApiKey(enc.enc), OR_KEY);

  const dir = mkdtempSync(join(tmpdir(), 'or-key-'));
  try {
    configureOpenRouterBroadcast({ dir, persist: true });
    const created = await mintBook();
    const put = await attachKey(created.json.book_id, created.json.ingest_key, OR_KEY);
    assert.equal(put.status, 200);
    assert.equal(put.json.openrouter_key_attached, true);
    assert.equal(JSON.stringify(put.json).includes(OR_KEY), false);

    const stored = readFileSync(join(dir, 'openrouter-books.json'), 'utf8');
    assert.equal(stored.includes(OR_KEY), false);
    assert.match(stored, /openrouter_key_enc/);

    const status = await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/openrouter-key`, {
      headers: { authorization: `Bearer ${created.json.ingest_key}` },
    });
    const statusBody = await status.json();
    assert.equal(statusBody.openrouter_key_attached, true);
    assert.equal(JSON.stringify(statusBody).includes(OR_KEY), false);

    const removed = await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/openrouter-key`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${created.json.ingest_key}` },
    });
    const removedBody = await removed.json();
    assert.equal(removed.status, 200);
    assert.equal(removedBody.openrouter_key_attached, false);
    const after = readFileSync(join(dir, 'openrouter-books.json'), 'utf8');
    assert.equal(after.includes('openrouter_key_enc'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a matching generation is verified with OpenRouter and counted in the public summary', async () => {
  const seen = [];
  setOpenRouterVerificationDelayForTests(async () => {});
  setOpenRouterGenerationClientForTests(async (id, apiKey) => {
    seen.push({ id, apiKey });
    return { status: 200, body: generationBody({ id }) };
  });
  const created = await mintBook();
  await attachKey(created.json.book_id, created.json.ingest_key, OR_KEY);
  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(oneGeneration()),
  });
  assert.equal(posted.status, 200);
  await flushOpenRouterVerifications();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].apiKey, OR_KEY);

  const list = await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/receipts`, {
    headers: authHeaders(created.json.ingest_key),
  });
  const rows = await list.json();
  const receipt = rows.receipts[0];
  assert.equal(receipt.verified_with, 'openrouter_generation_api');
  assert.equal(receipt.verification.status, 'verified');
  assert.equal(receipt.attestation_note, "Chit checked this generation against OpenRouter's own record. Chit did not settle the payment.");
  assert.equal(JSON.stringify(rows).includes(OR_KEY), false);
  const page = await (await fetch(receipt.verify_url.replace(/^https?:\/\/[^/]+/, base))).text();
  assert.match(page, /Check this receipt/);
  assert.doesNotMatch(page, /Unsigned shell/);
  assert.equal(page.includes('Verified with OpenRouter'), false);
  assert.equal(page.includes(OR_KEY), false);

  const summary = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/summary`)).json();
  assert.equal(summary.generations, 1);
  assert.equal(summary.reported_usd, '0.00046');
  assert.equal(summary.verified, true);
  assert.equal(summary.verified_with, 'openrouter_generation_api');
  assert.equal(summary.collected, false);
});

test('a generation that disagrees with OpenRouter is a mismatch and is not counted', async () => {
  setOpenRouterVerificationDelayForTests(async () => {});
  setOpenRouterGenerationClientForTests(async () => ({
    status: 200,
    body: generationBody({ total_cost: 1.25, native_tokens_prompt: 999 }),
  }));
  const created = await mintBook();
  await attachKey(created.json.book_id, created.json.ingest_key, OR_KEY);
  await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(oneGeneration('gen-fixture-mismatch')),
  });
  await flushOpenRouterVerifications();
  const list = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/receipts`, {
    headers: authHeaders(created.json.ingest_key),
  })).json();
  const receipt = list.receipts[0];
  assert.equal(receipt.verified_with, null);
  assert.equal(receipt.verification.status, 'mismatch');
  assert.ok(receipt.verification.fields.includes('total_cost'));
  assert.ok(receipt.verification.fields.includes('native_tokens_prompt'));
  assert.equal(receipt.verification.fields.includes('model'), false);
  const page = await (await fetch(receipt.verify_url.replace(/^https?:\/\/[^/]+/, base))).text();
  assert.match(page, /Check this receipt/);
  assert.doesNotMatch(page, /Unsigned shell/);
  assert.equal(page.includes('mismatch'), false);
  assert.equal(page.includes('Verified with OpenRouter'), false);
  const summary = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/summary`)).json();
  assert.equal(summary.generations, 0);
  assert.equal(summary.verified, false);
});

test('a lagged generation record is retried and then verified', async () => {
  let calls = 0;
  setOpenRouterVerificationDelayForTests(async () => {});
  setOpenRouterGenerationClientForTests(async (id) => {
    calls += 1;
    if (calls === 1) return { status: 404, body: { error: { message: 'not found yet' } } };
    return { status: 200, body: generationBody({ id }) };
  });
  const created = await mintBook();
  await attachKey(created.json.book_id, created.json.ingest_key, OR_KEY);
  await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(oneGeneration()),
  });
  await flushOpenRouterVerifications();
  assert.equal(calls, 2);
  const list = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/receipts`, {
    headers: authHeaders(created.json.ingest_key),
  })).json();
  assert.equal(list.receipts[0].verified_with, 'openrouter_generation_api');
  assert.equal(JSON.stringify(list).includes(OR_KEY), false);
});

test('with no OpenRouter key the receipt stays unverified and no lookup runs', async () => {
  let calls = 0;
  setOpenRouterGenerationClientForTests(async () => {
    calls += 1;
    return { status: 200, body: generationBody() };
  });
  const created = await mintBook();
  await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(oneGeneration()),
  });
  await flushOpenRouterVerifications();
  assert.equal(calls, 0);
  const list = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/receipts`, {
    headers: authHeaders(created.json.ingest_key),
  })).json();
  const receipt = list.receipts[0];
  assert.equal(receipt.verified_with, null);
  assert.equal(receipt.verification.status, 'unverified');
  assert.equal(receipt.verification.reason, 'no_openrouter_key');
  const page = await (await fetch(receipt.verify_url.replace(/^https?:\/\/[^/]+/, base))).text();
  assert.match(page, /Check this receipt/);
  assert.doesNotMatch(page, /Unsigned shell/);
  assert.equal(page.includes('Verified with OpenRouter'), false);
  const summary = await (await fetch(`${base}/v1/openrouter/books/${created.json.book_id}/summary`)).json();
  assert.equal(summary.generations, 0);

  const rotated = await attachKey(created.json.book_id, created.json.ingest_key, OR_KEY_ROTATED);
  assert.equal(rotated.json.openrouter_key_attached, true);
  assert.equal(JSON.stringify(rotated.json).includes(OR_KEY_ROTATED), false);
  let used = null;
  setOpenRouterVerificationDelayForTests(async () => {});
  setOpenRouterGenerationClientForTests(async (id, apiKey) => {
    used = apiKey;
    return { status: 200, body: generationBody({ id }) };
  });
  await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(created.json.ingest_key),
    body: JSON.stringify(oneGeneration('gen-fixture-after-rotate')),
  });
  await flushOpenRouterVerifications();
  assert.equal(used, OR_KEY_ROTATED);
});

test('a pre-fix book with agent_id_numeric and no boolean ledger_bound writes no ledger rows', async () => {
  const ledger = new UsageSettledLedger();
  const registry = { get(id) { return Number(id) === 7 ? { agent_id: 7 } : null; } };
  const shapes = [
    { agent_id: '7', agent_id_numeric: 7 },
    { agent_id: '7', agent_id_numeric: 7, ledger_bound: 'true' },
  ];
  for (const [index, shape] of shapes.entries()) {
    const book = {
      book_id: `orb_legacy_${index}`,
      family_id: `orb_legacy_family_${index}`,
      ...shape,
    };
    const result = await ingestOpenRouterBroadcast(oneGeneration(`gen-or-legacy-${index}`), {
      book,
      ledger,
      registry,
      baseUrl: 'http://127.0.0.1',
      signingSecret: 'test-receipt-secret',
    });
    assert.equal(result.body.stamped, 1);
  }
  assert.equal(ledger.listByAgent(7).length, 0);
});

test('body session wins over X-XFuel-Session', async () => {
  const { registry, ledger } = house();
  const owner = registry.allocate({ taskId: 'task-or-precedence' });
  const other = registry.allocate({ taskId: 'task-or-precedence-other' });
  const before = ledger.listByAgent(owner.agent_id).length;
  const mismatch = await mintBook(
    { agent_id: String(owner.agent_id), session: other.session },
    null,
    { 'x-xfuel-session': owner.session },
  );
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.json.error, 'session_mismatch');
  assert.equal(mismatch.json.ingest_key, undefined);
  assert.equal(ledger.listByAgent(owner.agent_id).length, before);

  const possession = await mintBook(
    { agent_id: String(owner.agent_id), possession_session: other.session },
    null,
    { 'x-xfuel-session': owner.session },
  );
  assert.equal(possession.status, 403);
  assert.equal(possession.json.error, 'session_mismatch');
  assert.equal(ledger.listByAgent(owner.agent_id).length, before);

  const attached = await mintBook(
    { agent_id: String(owner.agent_id), session: owner.session },
    null,
    { 'x-xfuel-session': 'not-a-session' },
  );
  assert.equal(attached.status, 201);
  assert.equal(attached.json.ledger_attached, true);
  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(attached.json.ingest_key),
    body: JSON.stringify(taggedGeneration('gen-or-precedence', owner.agent_id)),
  });
  const body = await posted.json();
  assert.equal(body.stamped, 1);
  assert.equal(ledger.listByAgent(owner.agent_id).length, before + 1);
});

test('a non-canonical agent_id stays a tag with or without a session', async () => {
  const { registry, ledger } = house();
  const owner = registry.allocate({ taskId: 'task-or-tag' });
  const before = ledger.listByAgent(7).length;
  const tags = ['fixture-agent', '07', '-7', '7.0'];
  for (const tag of tags) {
    const plain = await mintBook({ agent_id: tag });
    assert.equal(plain.status, 201);
    assert.equal(plain.json.ledger_attached, false);
    const withSession = await mintBook({ agent_id: tag, session: owner.session });
    assert.equal(withSession.status, 201);
    assert.equal(withSession.json.ledger_attached, false);
  }
  assert.equal(ledger.listByAgent(7).length, before);
  assert.equal(ledger.listByAgent(owner.agent_id).length, 0);
});

test('a malformed wallet signature is refused with fixed text', async () => {
  const { registry } = house();
  const signer = Wallet.createRandom();
  const bound = registry.upsert({
    agentWallet: signer.address,
    taskId: 'task-or-malformed',
    kind: 'eoa',
  });
  const junk = '0xdeadbeef<script>';
  const created = await mintBook({
    agent_id: String(bound.identity.agent_id),
    wallet_signature: junk,
    signature_timestamp: Math.floor(Date.now() / 1000),
  });
  assert.equal(created.status, 401);
  assert.equal(created.json.error, 'wallet_signature_invalid');
  assert.equal(created.json.message, 'wallet signature did not prove control');
  assert.equal(created.json.next, OPENROUTER_LEDGER_BIND_NEXT);
  const text = JSON.stringify(created.json);
  assert.equal(text.includes(junk), false);
  assert.equal(text.includes('INVALID_ARGUMENT'), false);
  assert.equal(text.includes('BytesLike'), false);
  assert.equal(created.json.ingest_key, undefined);
});

test('a bound re-mint in the same family receives a tagged span', async () => {
  const { registry, ledger } = house();
  const owner = registry.allocate({ taskId: 'task-or-remint' });
  const tag = String(owner.agent_id);
  const before = ledger.listByAgent(owner.agent_id).length;
  const root = await mintBook({ label: 'family' });
  const legacy = await mintBook({ agent_id: tag, label: 'legacy' }, root.json.ingest_key);
  assert.equal(legacy.status, 201);
  assert.equal(legacy.json.ledger_attached, false);
  const bound = await mintBook({
    agent_id: tag,
    session: owner.session,
    label: 'bound',
  }, root.json.ingest_key);
  assert.equal(bound.status, 201);
  assert.equal(bound.json.ledger_attached, true);
  assert.equal(bound.json.family_id, legacy.json.family_id);
  const posted = await fetch(`${base}/v1/openrouter/broadcast`, {
    method: 'POST',
    headers: authHeaders(bound.json.ingest_key),
    body: JSON.stringify(taggedGeneration('gen-or-remint', tag)),
  });
  const body = await posted.json();
  assert.equal(posted.status, 200);
  assert.equal(body.stamped, 1);
  assert.equal(body.receipts[0].book_id, bound.json.book_id);
  assert.equal(ledger.listByAgent(owner.agent_id).length, before + 1);
});

test('a non-string session is rejected', async () => {
  const { registry, ledger } = house();
  const owner = registry.allocate({ taskId: 'task-or-session-type' });
  const before = ledger.listByAgent(owner.agent_id).length;
  const created = await mintBook({
    agent_id: String(owner.agent_id),
    session: [owner.session],
  });
  assert.equal(created.status, 400);
  assert.equal(created.json.error, 'validation_error');
  assert.equal(created.json.message, 'session must be a string');
  assert.equal(created.json.ingest_key, undefined);
  const possession = await mintBook({
    agent_id: String(owner.agent_id),
    possession_session: { token: owner.session },
  });
  assert.equal(possession.status, 400);
  assert.equal(possession.json.message, 'possession_session must be a string');
  assert.equal(ledger.listByAgent(owner.agent_id).length, before);
});
});
