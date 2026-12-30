/**
 * Gateway route for reported sidecar rows. Flag default OFF. Possession-gated
 * mint and revoke. Ingest is write-only with x-chit-sidecar-key. Side store
 * only: signed book rows, totals, caps, and /stats stay unchanged.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import express from 'express';
import pino from 'pino';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-rows-'));
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.AGENTS_DIR = path.join(tmp, 'agents');
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.M2M_RATE_MAX_HITS = '100000';
process.env.RECEIPT_SIGNING_SECRET = 'test-sidecar-rows-secret';
process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
process.env.CHIT_SIDECAR_PILOT_FREE = 'true';
delete process.env.CHIT_SIDECAR_DAILY_BATCH_CAP;
delete process.env.CHIT_SIDECAR_RATE_PER_MIN;

const { testIssuerKey } = await import('./helpers/test-issuer-keys.mjs');
const BOOT_ISSUER = testIssuerKey(0);
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_PRIVATE_KEY = BOOT_ISSUER.env;
process.env.ISSUER_KID = BOOT_ISSUER.kid;
process.env.ISSUER_KEY_NOT_BEFORE = '2026-09-04T08:52:05Z';

const { createApp } = await import('../src/server.js');
const { sidecarRowsEnabled } = await import('../src/x402-flags.js');
const { LOG_REDACT, LOG_HOOKS, redactSidecarKeyFields } = await import('../src/logger.js');
const { readCapUsage, resetIssuanceCapForTests } = await import('../src/issuance-cap.js');
const {
  BOOK_EVIDENCE,
  deriveEvidence,
  entryQualifiesForCap,
  entryQualifiesForTotals,
  entryVisibleOnBook,
} = await import('../src/usage-settled.js');
const { totalsOf } = await import('../src/agent-book.js');
const { totalsByTrust } = await import('../../../packages/mcp/shared/book-read.mjs');
const {
  buildReceipt,
  canonicalSignedClaims,
  decodeReceiptClaims,
  mergeReceiptView,
  usageOf,
  verifyReceiptEcdsaWithJwks,
} = await import('../src/receipt.js');
const { getJwks, _resetIssuerKey } = await import('../src/issuer-key.js');
const { assertIssuerRootStartup, _resetIssuerRootStartupState } = await import('../src/issuer-root.js');
const { buildLegacyReceiptSet } = await import('../src/legacy-receipt-merkle.js');
const { fileURLToPath } = await import('node:url');
const {
  batchHasForbiddenKeys,
  configureSidecarRows,
  createSidecarWindowLimiterForTests,
  ingestSidecarBatch,
  mintSidecarKey,
  parseSidecarAgentId,
  parseSidecarBatch,
  parseSidecarRow,
  registerSidecarRows,
  resetSidecarRowsForTests,
  resetSidecarSignCountsForTests,
  revokeSidecarKey,
  setSidecarKeyPersistFailForTests,
  setSidecarBuildReceiptDelayForTests,
  setSidecarSignFailForTests,
  sidecarDailyBatchCap,
  sidecarHashesEqual,
  sidecarKeyFromRequest,
  sidecarKeyMatches,
  sidecarLiveKeyRecord,
  sidecarPilotFree,
  sidecarRatePerMin,
  sidecarSignCapPerDay,
} = await import('../src/sidecar-rows.js');
const {
  appendSidecarRecords,
  readSidecarRecords,
  setSidecarPersistFailForTests,
  sidecarRowsFile,
} = await import('../src/sidecar-rows-store.js');

const FLAG = 'CHIT_SIDECAR_ROWS_ENABLED';
const DIGEST = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

let server;
let base;
let app;
let bootError = null;

before(async () => {
  try {
    app = await createApp();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  } catch (err) {
    bootError = err;
  }
});

after(async () => {
  setSidecarPersistFailForTests(false);
  resetSidecarRowsForTests();
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

beforeEach(() => {
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
  process.env.CHIT_SIDECAR_PILOT_FREE = 'true';
  delete process.env.CHIT_SIDECAR_DAILY_BATCH_CAP;
  delete process.env.CHIT_SIDECAR_RATE_PER_MIN;
  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY;
  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_AGENT_PER_DAY;
  setSidecarPersistFailForTests(false);
  setSidecarKeyPersistFailForTests(false);
  setSidecarBuildReceiptDelayForTests(null);
  setSidecarSignFailForTests(false);
});

function newBook() {
  return app.locals.__test.agentRegistry.allocate({ taskId: `sidecar-${crypto.randomUUID()}` });
}

function validRow(over = {}) {
  return {
    schema: 'chit402.sidecar_call.v1',
    sidecar_id: 'sc-1',
    call_id: 'call-1',
    attempt_index: 0,
    upstream_origin: 'https://api.example.com',
    path: '/v1/chat/completions',
    request_digest: DIGEST,
    request_digest_salted: true,
    requested_model: 'example/model',
    response_model_reported: 'example/model',
    stream: false,
    response_bytes_digest: DIGEST_B,
    response_bytes_len: 42,
    terminal: 'done',
    http_status: 200,
    finish_reason: 'stop',
    usage_reported: {
      prompt_tokens: 3,
      completion_tokens: 5,
      total_tokens: 8,
      source: 'upstream_reported',
    },
    upstream_gen_id: 'gen-1',
    started_at: '2026-12-30T03:00:00.000Z',
    finished_at: '2026-12-30T03:00:01.000Z',
    response_digest_salted: true,
    ...over,
  };
}

async function http(method, route, { body, headers } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { status: res.status, text, body: parsed, headers: res.headers };
}

async function mint(book, extraHeaders = {}) {
  return http('POST', `/v1/agents/${book.agent_id}/book/sidecar-key`, {
    body: { session: book.session },
    headers: extraHeaders,
  });
}

async function revoke(book) {
  return http('POST', `/v1/agents/${book.agent_id}/book/sidecar-key/revoke`, {
    body: { session: book.session },
  });
}

async function ingest(book, rows, key, extra = {}) {
  return http('POST', `/v1/agents/${book.agent_id}/book/sidecar`, {
    body: extra.body !== undefined ? extra.body : { rows },
    headers: {
      ...(key ? { 'x-chit-sidecar-key': key } : {}),
      ...extra.headers,
    },
  });
}

function storeFile(agentId) {
  return sidecarRowsFile(agentId, { ledgerDir: process.env.AGENTS_DIR });
}

function storedCount(agentId) {
  const file = storeFile(agentId);
  if (!file || !fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).length;
}

test('gateway boots with the sidecar store configured', () => {
  assert.equal(bootError, null, bootError && bootError.stack);
  assert.ok(base);
});

test('flag turns on only for exact true or 1 and stays silent on health', async () => {
  for (const value of [undefined, '', 'TRUE', 'yes', 'on', 'true ', '2']) {
    const env = value === undefined ? {} : { [FLAG]: value };
    assert.equal(sidecarRowsEnabled(env), false, String(value));
  }
  assert.equal(sidecarRowsEnabled({ [FLAG]: 'true' }), true);
  assert.equal(sidecarRowsEnabled({ [FLAG]: '1' }), true);
  assert.equal(sidecarPilotFree({}), true);
  assert.equal(sidecarPilotFree({ CHIT_SIDECAR_PILOT_FREE: 'false' }), false);
  assert.equal(sidecarDailyBatchCap({}), 1000);
  assert.equal(sidecarDailyBatchCap({ CHIT_SIDECAR_DAILY_BATCH_CAP: '' }), 1000);
  assert.equal(sidecarDailyBatchCap({ CHIT_SIDECAR_DAILY_BATCH_CAP: '   ' }), 1000);
  assert.equal(sidecarRatePerMin({}), 60);
  assert.equal(sidecarRatePerMin({ CHIT_SIDECAR_RATE_PER_MIN: '' }), 60);
  assert.equal(sidecarPilotFree({ CHIT_SIDECAR_PILOT_FREE: '' }), true);

  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  const book = newBook();
  const minted = await mint(book);
  assert.equal(minted.status, 404);
  const posted = await ingest(book, [validRow()], 'chit_sc_dummy');
  assert.equal(posted.status, 404);
  const health = await http('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.text.toLowerCase().includes('sidecar'), false);
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
});

test('mint shows the key once, stores a hash, and revoke refuses the old key', async () => {
  const book = newBook();
  const minted = await mint(book);
  assert.equal(minted.status, 201, minted.text);
  assert.equal(minted.body.shown_once, true);
  assert.match(minted.body.sidecar_key, /^chit_sc_/);
  assert.equal(minted.body.pilot_free, true);
  const keysPath = path.join(process.env.AGENTS_DIR, 'sidecar-keys.json');
  assert.equal(fs.existsSync(keysPath), true);
  const stored = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
  const row = stored.keys.find((item) => String(item.agent_id) === String(book.agent_id));
  assert.ok(row);
  assert.equal(row.key_hash, crypto.createHash('sha256').update(minted.body.sidecar_key).digest('hex'));
  assert.equal(JSON.stringify(stored).includes(minted.body.sidecar_key), false);

  const accepted = await ingest(book, [validRow()], minted.body.sidecar_key);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.body.receipts.length, 1);
  assert.equal(accepted.body.stamp_charged, false);

  const revoked = await revoke(book);
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.body.revoked, true);
  const refused = await ingest(book, [validRow({ call_id: 'call-2' })], minted.body.sidecar_key);
  assert.equal(refused.status, 401);
  assert.equal(storedCount(book.agent_id), 1);
});

test('demo keys cannot mint, and mint without possession is refused', async () => {
  const book = newBook();
  const demo = await mint(book, { 'x-api-key': 'chit402-demo' });
  assert.equal(demo.status, 403);
  assert.equal(demo.body.error, 'demo_rejected');
  const anon = await http('POST', `/v1/agents/${book.agent_id}/book/sidecar-key`, { body: {} });
  assert.equal(anon.status, 401);
  const wrong = await http('POST', `/v1/agents/${book.agent_id}/book/sidecar-key`, {
    body: { session: 'not-the-session' },
  });
  assert.equal(wrong.status, 403);
});

test('sidecar key cannot read the book, change policy, or write another agent', async () => {
  const book = newBook();
  const other = newBook();
  const minted = await mint(book);
  const key = minted.body.sidecar_key;
  const read = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: {},
    headers: { 'x-chit-sidecar-key': key },
  });
  assert.equal(read.status, 401);
  const policy = await http('POST', `/v1/agents/${book.agent_id}/book/policy`, {
    body: { policy_type: 'kill_switch', value: true },
    headers: { 'x-chit-sidecar-key': key },
  });
  assert.equal(policy.status, 401);
  const crossed = await ingest(other, [validRow()], key);
  assert.equal(crossed.status, 401);
  assert.equal(storedCount(other.agent_id), 0);
  const otherMint = await mint(other);
  const own = await ingest(other, [validRow()], otherMint.body.sidecar_key);
  assert.equal(own.status, 200, own.text);
});

test('batch over 100 rows is rejected and stores nothing', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const rows = Array.from({ length: 101 }, (_, i) => validRow({ call_id: `call-${i}` }));
  const posted = await ingest(book, rows, key);
  assert.equal(posted.status, 400);
  assert.equal(posted.body.error, 'batch_too_large');
  assert.equal(storedCount(book.agent_id), 0);
  const parsed = parseSidecarBatch({ rows });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'batch_too_large');
});

test('row schema rejects unknown keys, unsalted digests, and bad origins', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const cases = [
    validRow({ extra: true }),
    validRow({ schema: 'other' }),
    validRow({ request_digest: 'A'.repeat(64) }),
    validRow({ request_digest: 'abc' }),
    validRow({ request_digest_salted: false }),
    validRow({ response_digest_salted: false }),
    validRow({ upstream_origin: 'https://api.example.com/v1' }),
    validRow({ upstream_origin: 'https://user:pass@api.example.com' }),
    validRow({ upstream_origin: 'https://api.example.com?x=1' }),
    validRow({ upstream_origin: 'ftp://api.example.com' }),
    validRow({ path: 'v1/chat/completions' }),
    validRow({ stream: 'no' }),
    validRow({ terminal: 'finished' }),
    validRow({ attempt_index: -1 }),
    validRow({ http_status: 99 }),
    validRow({ usage_reported: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, source: 'guess' } }),
    validRow({ started_at: 'yesterday' }),
    validRow({ finished_at: '2026-12-30T02:00:00.000Z' }),
  ];
  for (const row of cases) {
    const posted = await ingest(book, [row], key);
    assert.equal(posted.status, 400, JSON.stringify(row));
    assert.equal(storedCount(book.agent_id), 0);
  }
  const missing = validRow();
  delete missing.response_bytes_digest;
  const noDigest = await ingest(book, [missing], key);
  assert.equal(noDigest.status, 400);
  const parsed = parseSidecarRow(validRow({ cost_reported: { amount: '0.12', currency: 'USD' } }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.row.cost_reported.amount, '0.12');
});

test('metadata_unavailable requires omitting response byte fields', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const forbidden = validRow({ terminal: 'metadata_unavailable' });
  const bad = await ingest(book, [forbidden], key);
  assert.equal(bad.status, 400);
  const digestOnly = validRow({ terminal: 'metadata_unavailable', response_digest_salted: false });
  delete digestOnly.response_bytes_len;
  assert.equal((await ingest(book, [digestOnly], key)).status, 400);
  const lenOnly = validRow({ terminal: 'metadata_unavailable', response_digest_salted: false });
  delete lenOnly.response_bytes_digest;
  assert.equal((await ingest(book, [lenOnly], key)).status, 400);
  const missingLen = validRow();
  delete missingLen.response_bytes_len;
  assert.equal((await ingest(book, [missingLen], key)).status, 400);
  const row = validRow({ terminal: 'metadata_unavailable', http_status: 0, finish_reason: null });
  delete row.response_bytes_digest;
  delete row.response_bytes_len;
  delete row.response_digest_salted;
  const ok = await ingest(book, [row], key);
  assert.equal(ok.status, 200, ok.text);
  const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(stored[0].row.terminal, 'metadata_unavailable');
  assert.equal(Object.prototype.hasOwnProperty.call(stored[0].row, 'response_bytes_digest'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(stored[0].row, 'response_digest_salted'), false);
  const saltedTrue = validRow({
    terminal: 'metadata_unavailable',
    http_status: 0,
    finish_reason: null,
    call_id: 'call-meta-true',
    response_digest_salted: true,
  });
  delete saltedTrue.response_bytes_digest;
  delete saltedTrue.response_bytes_len;
  assert.equal((await ingest(book, [saltedTrue], key)).status, 400);
  const saltedFalse = validRow({
    terminal: 'metadata_unavailable',
    http_status: 0,
    finish_reason: null,
    call_id: 'call-meta-false',
    response_digest_salted: false,
  });
  delete saltedFalse.response_bytes_digest;
  delete saltedFalse.response_bytes_len;
  assert.equal(parseSidecarRow(saltedFalse).ok, true);
  assert.equal(parseSidecarRow(saltedFalse).row.response_digest_salted, false);
});

test('content-named keys and payment_ref_asserted are rejected at any depth', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const nested = [
    { rows: [validRow()], messages: [] },
    { rows: [{ ...validRow(), usage_reported: { ...validRow().usage_reported, prompt: 'nope' } }] },
    { rows: [validRow({ finish_reason: 'stop' })], extra: { nested: { content: 'secret' } } },
    { rows: [{ ...validRow(), wrap: { choices: [] } }] },
    { rows: [validRow()], payment_ref_asserted: 'base:0xabc' },
  ];
  for (const body of nested) {
    const posted = await ingest(book, null, key, { body });
    assert.equal(posted.status, 400, JSON.stringify(body));
    assert.equal(posted.body.error, 'content_rejected');
    assert.equal(storedCount(book.agent_id), 0);
  }
  assert.equal(parseSidecarBatch({ rows: [validRow()], messages: [] }).error, 'content_rejected');
  let deep = { leaf: true };
  for (let i = 0; i < 33; i += 1) deep = { wrap: deep };
  assert.equal(batchHasForbiddenKeys(deep), true);
  assert.equal(parseSidecarBatch({ rows: [validRow()], extra: deep }).error, 'content_rejected');
});

test('idempotent retry returns the original receipt id and stores once', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const first = await ingest(book, [validRow()], key);
  assert.equal(first.status, 200, first.text);
  const receiptId = first.body.receipts[0].receipt_id;
  const again = await ingest(book, [validRow({ request_digest: DIGEST_B })], key);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.receipts[0].receipt_id, receiptId);
  assert.equal(again.body.receipts[0].idempotent, true);
  assert.equal(storedCount(book.agent_id), 1);
});

test('rate limit and daily batch cap answer 429 and store nothing', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  process.env.CHIT_SIDECAR_RATE_PER_MIN = '1';
  const first = await ingest(book, [validRow()], key);
  assert.equal(first.status, 200, first.text);
  const limited = await ingest(book, [validRow({ call_id: 'call-rate' })], key);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 50);
  assert.equal(storedCount(book.agent_id), 1);

  process.env.CHIT_SIDECAR_RATE_PER_MIN = '60';
  process.env.CHIT_SIDECAR_DAILY_BATCH_CAP = '1';
  const other = newBook();
  const otherKey = (await mint(other)).body.sidecar_key;
  const capFirst = await ingest(other, [validRow()], otherKey);
  assert.equal(capFirst.status, 200, capFirst.text);
  const capped = await ingest(other, [validRow({ call_id: 'call-cap' })], otherKey);
  assert.equal(capped.status, 429);
  assert.ok(capped.headers.get('retry-after'));
  assert.equal(storedCount(other.agent_id), 1);
});

test('persist failure answers 503 and returns no receipt', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  setSidecarPersistFailForTests(true);
  const posted = await ingest(book, [validRow()], key);
  assert.equal(posted.status, 503);
  assert.equal(posted.body.error, 'unavailable');
  assert.equal(posted.body.receipts, undefined);
  assert.equal(storedCount(book.agent_id), 0);
  setSidecarPersistFailForTests(false);
  resetSidecarSignCountsForTests();
  process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY = '1';
  const cappedBook = newBook();
  const cappedKey = (await mint(cappedBook)).body.sidecar_key;
  setSidecarPersistFailForTests(true);
  const failed = await ingest(cappedBook, [validRow({ call_id: 'persist-cap' })], cappedKey);
  assert.equal(failed.status, 503);
  setSidecarPersistFailForTests(false);
  const retried = await ingest(cappedBook, [validRow({ call_id: 'persist-cap-2' })], cappedKey);
  assert.equal(retried.status, 429);
  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY;
  resetSidecarSignCountsForTests();
  process.env.CHIT_SIDECAR_DAILY_BATCH_CAP = '1';
  const dailyBook = newBook();
  const dailyKey = (await mint(dailyBook)).body.sidecar_key;
  setSidecarPersistFailForTests(true);
  const dailyFail = await ingest(dailyBook, [validRow({ call_id: 'daily-fail' })], dailyKey);
  assert.equal(dailyFail.status, 503);
  setSidecarPersistFailForTests(false);
  const dailyRetry = await ingest(dailyBook, [validRow({ call_id: 'daily-fail' })], dailyKey);
  assert.equal(dailyRetry.status, 200, dailyRetry.text);
  delete process.env.CHIT_SIDECAR_DAILY_BATCH_CAP;
});

test('stored receipt is issuer-signed, reported, and unpaid', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const posted = await ingest(book, [validRow()], key);
  assert.equal(posted.status, 200, posted.text);
  const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(stored.length, 1);
  const receipt = stored[0].receipt;
  const view = mergeReceiptView(receipt);
  assert.equal(receipt.evidence, 'sidecar_reported');
  assert.equal(receipt.source, 'sidecar');
  assert.equal(view.payment?.rail || receipt.payment.rail, 'reported');
  assert.equal(receipt.payment.collected, false);
  assert.equal(receipt.payment.gross_amount, '0');
  assert.equal(receipt.payment.net_amount, '0');
  assert.equal(receipt.payment.fee_amount, '0');
  assert.equal(receipt.stamp.charged, false);
  assert.ok(receipt.issuer_signature?.jws);
  const verified = await verifyReceiptEcdsaWithJwks(receipt, getJwks());
  assert.equal(verified.valid, true);
  assert.equal(posted.body.receipts[0].receipt_id, stored[0].receipt_id);
  assert.equal(receipt.verify_url, null);
  assert.equal(receipt.verification.status, 'unverified');
});

test('sidecar rows stay out of book totals, caps, stats, and signed_x402_total', async () => {
  const book = newBook();
  const ledger = app.locals.__test.usageSettled;
  const at = new Date().toISOString();
  const paid = {
    task_id: `paid-${crypto.randomUUID()}`,
    payment_ref: `base:paid-${book.agent_id}`,
    agent_id: book.agent_id,
    collected: true,
    evidence: 'collected',
    rail: 'usdc',
    amount: '1000',
    collected_at: at,
    recorded_at: at,
    model: 'example/model',
    hub: 'mock',
  };
  ledger.entries.push(paid);
  ledger.byTask.set(paid.task_id, paid);

  const beforeBook = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: { session: book.session },
  });
  assert.equal(beforeBook.status, 200, beforeBook.text);
  const beforeStats = await http('GET', '/stats?format=json');
  const beforeSpent = ledger.sumCollectedByAgent(book.agent_id).toString();

  const key = (await mint(book)).body.sidecar_key;
  const posted = await ingest(book, [validRow({
    cost_reported: { amount: '9.99', currency: 'USD' },
  })], key);
  assert.equal(posted.status, 200, posted.text);

  const afterBook = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: { session: book.session },
  });
  assert.equal(afterBook.status, 200, afterBook.text);
  assert.equal(afterBook.body.totals.usdc_sum, beforeBook.body.totals.usdc_sum);
  assert.equal(afterBook.body.totals.usdc_sum, '1000');
  assert.equal(afterBook.body.spent, beforeBook.body.spent);
  assert.equal(afterBook.body.entries.length, beforeBook.body.entries.length);
  assert.equal(afterBook.body.sidecar_rows.length, 1);
  assert.equal(afterBook.body.sidecar_rows[0].trust_tier, 'reported_unverified');
  assert.equal(afterBook.body.totals_by_trust.signed_x402_total.usdc_atomic, '1000');
  assert.equal(afterBook.body.totals_by_trust.reported_sidecar_total.count, 1);
  assert.equal(ledger.sumCollectedByAgent(book.agent_id).toString(), beforeSpent);
  assert.equal(ledger.sumCollectedByAgent(book.agent_id).toString(), '1000');

  const afterStats = await http('GET', '/stats?format=json');
  assert.deepEqual(afterStats.body, beforeStats.body);

  const sidecarEntry = {
    evidence: 'sidecar_reported',
    source: 'sidecar',
    rail: 'reported',
    collected: false,
    amount: '999999',
  };
  assert.equal(deriveEvidence(sidecarEntry), BOOK_EVIDENCE.SIDECAR_REPORTED);
  assert.equal(entryQualifiesForTotals(sidecarEntry), false);
  assert.equal(entryQualifiesForCap(sidecarEntry), false);
  const sidecarUsdc = {
    evidence: 'sidecar_reported',
    source: 'sidecar',
    rail: 'usdc',
    collected: true,
    amount: '999999',
  };
  assert.equal(entryQualifiesForCap(sidecarUsdc), false);
  assert.equal(entryQualifiesForTotals(sidecarUsdc), false);
  assert.equal(entryVisibleOnBook(sidecarUsdc), true);
  assert.equal(entryVisibleOnBook({
    evidence: 'sidecar_reported',
    source: 'sidecar',
    collected: false,
    rail: 'reported',
  }), true);
  const mixed = totalsOf([paid, sidecarEntry]);
  assert.equal(mixed.usdc_sum, '1000');
  assert.equal(mixed.count, 1);
  const trust = totalsByTrust([
    { evidence: 'collected', collected: true, rail: 'usdc', amount: '1000' },
    sidecarEntry,
  ], false);
  assert.equal(trust.signed_x402_total.usdc_atomic, '1000');
  assert.equal(trust.signed_x402_total.count, 1);
});

test('LOG_REDACT redacts x-chit-sidecar-key in the same forms as the ingest key', () => {
  const key = 'dummy-sidecar-key-0000';
  for (const name of ['x-chit-sidecar-key', 'X-Chit-Sidecar-Key', 'X-CHIT-SIDECAR-KEY']) {
    assert.equal(LOG_REDACT.paths.includes(name), true, name);
    assert.equal(LOG_REDACT.paths.includes(`req.headers["${name}"]`), true, name);
    assert.equal(LOG_REDACT.paths.includes(`headers["${name}"]`), true, name);
    assert.equal(LOG_REDACT.paths.includes(`res.headers["${name}"]`), true, name);
  }
  const forms = [
    { 'x-chit-sidecar-key': key },
    { req: { headers: { 'x-chit-sidecar-key': key } } },
    { headers: { 'x-chit-sidecar-key': key } },
    { res: { headers: { 'x-chit-sidecar-key': key } } },
    { 'X-Chit-Sidecar-Key': key },
    { req: { headers: { 'X-Chit-Sidecar-Key': key } } },
    { headers: { 'X-Chit-Sidecar-Key': key } },
    { res: { headers: { 'X-Chit-Sidecar-Key': key } } },
    { 'X-CHIT-SIDECAR-KEY': key },
    { req: { headers: { 'X-CHIT-SIDECAR-KEY': key } } },
    { headers: { 'X-CHIT-SIDECAR-KEY': key } },
    { res: { headers: { 'X-CHIT-SIDECAR-KEY': key } } },
  ];
  for (const fields of forms) {
    const lines = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const log = pino({ redact: LOG_REDACT, hooks: LOG_HOOKS }, stream);
    log.info(fields, 'sidecar');
    const text = lines.join('');
    assert.equal(text.includes(key), false, text);
    assert.match(text, /Redacted/);
  }
  const mixed = [];
  const mixedStream = new Writable({
    write(chunk, _enc, cb) {
      mixed.push(chunk.toString('utf8'));
      cb();
    },
  });
  const mixedLog = pino({ redact: LOG_REDACT, hooks: LOG_HOOKS }, mixedStream);
  mixedLog.info({ req: { headers: { 'X-Chit-SIDECAR-Key': key } } }, 'sidecar');
  const mixedText = mixed.join('');
  assert.equal(mixedText.includes(key), false, mixedText);
  assert.match(mixedText, /Redacted/);

  const errLines = [];
  const errStream = new Writable({
    write(chunk, _enc, cb) {
      errLines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const errLog = pino({ redact: LOG_REDACT, hooks: LOG_HOOKS }, errStream);
  errLog.error({ err: new Error('sidecar-log-boom'), reqId: 'r-err' }, 'sidecar failed');
  const errText = errLines.join('');
  assert.match(errText, /sidecar-log-boom/);
  const kept = redactSidecarKeyFields({ err: new Error('keep-error'), 'X-Chit-Sidecar-Key': key });
  assert.equal(kept.err.message, 'keep-error');
  assert.equal(kept['X-Chit-Sidecar-Key'], '[Redacted]');
});

test('torn tail stays readable and a later append does not join it', async () => {
  const book = newBook();
  const file = storeFile(book.agent_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"receipt_id":"torn"', 'utf8');
  const written = appendSidecarRecords(book.agent_id, [{
    receipt_id: 'sidecar-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    row: validRow(),
  }], { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(written.ok, true);
  const records = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt_id, 'sidecar-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

  const keptBook = newBook();
  const keptKey = (await mint(keptBook)).body.sidecar_key;
  const kept = await ingest(keptBook, [validRow({ call_id: 'kept-line' })], keptKey);
  assert.equal(kept.status, 200, kept.text);
  const keptFile = storeFile(keptBook.agent_id);
  const keptText = fs.readFileSync(keptFile, 'utf8');
  assert.equal(keptText.endsWith('\n'), true);
  fs.writeFileSync(keptFile, keptText.slice(0, -1), 'utf8');
  assert.equal(readSidecarRecords(keptBook.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR }).length, 1);
  const later = await ingest(keptBook, [validRow({ call_id: 'after-kept' })], keptKey);
  assert.equal(later.status, 200, later.text);
  assert.equal(storedCount(keptBook.agent_id), 2);
});

test('parser and key helpers pin each rejection with an exact status', () => {
  let nullRow;
  assert.doesNotThrow(() => { nullRow = parseSidecarRow(null); });
  assert.equal(nullRow.status, 400);
  assert.equal(parseSidecarRow([]).ok, false);
  assert.equal(parseSidecarRow(validRow({ http_status: 200.5 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ started_at: 1 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ upstream_origin: 12 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ upstream_origin: 'https://:pass@api.example.com' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ path: `/${'a'.repeat(2048)}` })).ok, false);
  const noIdem = parseSidecarRow(validRow());
  assert.equal(Object.prototype.hasOwnProperty.call(noIdem.row, 'idempotency_key'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(noIdem.row, 'content_encoding'), false);
  const nullOptional = parseSidecarRow(validRow({ idempotency_key: null, content_encoding: null }));
  assert.equal(nullOptional.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(nullOptional.row, 'idempotency_key'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(nullOptional.row, 'content_encoding'), false);
  assert.equal(parseSidecarBatch(null).status, 400);
  assert.equal(parseSidecarBatch({}).status, 400);
  assert.equal(parseSidecarBatch({ rows: [] }).status, 400);
  assert.equal(parseSidecarBatch({ rows: [validRow()], extra: 1 }).error, 'unknown_field');
  assert.equal(parseSidecarRow(validRow({ schema: 'nope' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ sidecar_id: '' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ call_id: 'bad id' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ attempt_index: 1.5 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ attempt_index: 10001 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ idempotency_key: '' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ upstream_origin: 'https://api.example.com/path' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ upstream_origin: 'https://api.example.com#x' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ path: '//evil' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ request_digest: 'g'.repeat(64) })).ok, false);
  assert.equal(parseSidecarRow(validRow({ requested_model: '' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ response_model_reported: 1 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ response_bytes_len: -1 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ http_status: 600 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ finish_reason: 1 })).ok, false);
  assert.equal(parseSidecarRow(validRow({ usage_reported: null })).ok, false);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, source: 'upstream_reported', extra: 1 },
  })).error, 'unknown_field');
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: -1, completion_tokens: 1, total_tokens: 2, source: 'upstream_reported' },
  })).ok, false);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: '1', completion_tokens: 1, total_tokens: 2, source: 'upstream_reported' },
  })).ok, false);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: true, completion_tokens: 1, total_tokens: 2, source: 'upstream_reported' },
  })).ok, false);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: 1.5, completion_tokens: 1, total_tokens: 2, source: 'upstream_reported' },
  })).ok, false);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: undefined, completion_tokens: 1, total_tokens: 2, source: 'upstream_reported' },
  })).ok, false);
  assert.equal(parseSidecarRow(validRow({ cost_reported: { amount: 1, currency: 'USD' } })).ok, false);
  assert.equal(parseSidecarRow(validRow({ cost_reported: { amount: '1.2', currency: 'usd' } })).ok, false);
  assert.equal(parseSidecarRow(validRow({ cost_reported: { amount: '1.2', currency: 'USD', extra: true } })).error, 'unknown_field');
  assert.equal(parseSidecarRow(validRow({ upstream_gen_id: '' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ content_encoding: '' })).ok, false);
  const missingUsage = validRow();
  delete missingUsage.usage_reported.total_tokens;
  assert.equal(parseSidecarRow(missingUsage).ok, false);
  assert.equal(parseSidecarRow(missingUsage).message, 'usage_reported is missing a required field.');
  const missingSource = validRow();
  delete missingSource.usage_reported.source;
  assert.equal(parseSidecarRow(missingSource).ok, false);
  assert.equal(parseSidecarRow(missingSource).message, 'usage_reported is missing a required field.');
  const ok = parseSidecarRow(validRow({
    idempotency_key: 'idem-1',
    cost_reported: { amount: '0.01', currency: 'USD' },
    content_encoding: 'gzip',
    response_model_reported: null,
    finish_reason: null,
    upstream_gen_id: null,
  }));
  assert.equal(ok.ok, true);
  assert.equal(ok.row.idempotency_key, 'idem-1');
  assert.equal(ok.row.cost_reported.currency, 'USD');
  assert.equal(batchHasForbiddenKeys({ rows: [{ nested: { Messages: [] } }] }), true);
  assert.equal(batchHasForbiddenKeys({ rows: [validRow()] }), false);
  assert.equal(batchHasForbiddenKeys('x'), false);
  assert.equal(mintSidecarKey('0').status, 400);
  assert.equal(mintSidecarKey('abc').error, 'invalid_agent_id');
});

test('key match, revoke, flag helpers, and store guards fail closed', () => {
  resetSidecarRowsForTests();
  configureSidecarRows({ dir: path.join(tmp, 'missing-keys'), persist: true });
  const minted = mintSidecarKey(42);
  assert.equal(minted.ok, true);
  assert.equal(sidecarKeyMatches(42, minted.key), true);
  assert.equal(sidecarKeyMatches(42, 'wrong'), false);
  assert.equal(sidecarKeyMatches(99, minted.key), false);
  assert.equal(sidecarKeyMatches(42, null), false);
  const revoked = revokeSidecarKey(42);
  assert.equal(revoked.revoked, true);
  assert.equal(sidecarKeyMatches(42, minted.key), false);
  assert.equal(revokeSidecarKey(42).revoked, false);
  assert.equal(revokeSidecarKey(7).revoked, false);

  assert.equal(sidecarPilotFree({ CHIT_SIDECAR_PILOT_FREE: '0' }), false);
  assert.equal(sidecarPilotFree({ CHIT_SIDECAR_PILOT_FREE: 'off' }), false);
  assert.equal(sidecarPilotFree({ CHIT_SIDECAR_PILOT_FREE: 'yes' }), true);
  assert.equal(sidecarDailyBatchCap({ CHIT_SIDECAR_DAILY_BATCH_CAP: '3' }), 3);
  assert.equal(sidecarDailyBatchCap({ CHIT_SIDECAR_DAILY_BATCH_CAP: '0' }), 0);
  assert.equal(sidecarDailyBatchCap({ CHIT_SIDECAR_DAILY_BATCH_CAP: '-1' }), 1000);
  assert.equal(sidecarDailyBatchCap({ CHIT_SIDECAR_DAILY_BATCH_CAP: '1.5' }), 1000);
  assert.equal(sidecarRatePerMin({ CHIT_SIDECAR_RATE_PER_MIN: '2' }), 2);
  assert.equal(sidecarRatePerMin({ CHIT_SIDECAR_RATE_PER_MIN: '0' }), 60);
  assert.equal(sidecarRatePerMin({ CHIT_SIDECAR_RATE_PER_MIN: 'nope' }), 60);
  assert.equal(sidecarSignCapPerDay({}), 10000);
  assert.equal(sidecarSignCapPerDay({ CHIT_SIDECAR_SIGN_CAP_PER_DAY: '' }), 10000);
  assert.equal(sidecarSignCapPerDay({ CHIT_SIDECAR_SIGN_CAP_PER_DAY: '1.5' }), 10000);
  assert.equal(sidecarSignCapPerDay({ CHIT_SIDECAR_SIGN_CAP_PER_DAY: '-1' }), 10000);
  assert.equal(redactSidecarKeyFields({ 'X-Chit-SIDECAR-Key': 'secret-sidecar' })['X-Chit-SIDECAR-Key'], '[Redacted]');
  assert.equal(redactSidecarKeyFields({ 'x-other': 'keep' })['x-other'], 'keep');
  assert.equal(parseSidecarAgentId('01'), null);
  assert.equal(parseSidecarAgentId('1'), 1);
  assert.equal(parseSidecarAgentId('12345678901234567'), null);
  assert.equal(sidecarRowsEnabled({ CHIT_SIDECAR_ROWS_ENABLED: 'true' }), true);
  assert.equal(sidecarRowsEnabled({ CHIT_SIDECAR_ROWS_ENABLED: '1' }), true);
  assert.equal(sidecarRowsEnabled({ CHIT_SIDECAR_ROWS_ENABLED: 'TRUE' }), false);

  assert.deepEqual(readSidecarRecords(1, { env: {}, ledgerDir: process.env.AGENTS_DIR }), []);
  assert.equal(sidecarRowsFile('0', { ledgerDir: process.env.AGENTS_DIR }), null);
  const off = appendSidecarRecords(1, [{ receipt_id: 'x' }], { env: {}, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(off.status, 404);
  const bad = appendSidecarRecords('nope', [{ receipt_id: 'x' }], { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(bad.status, 400);

  assert.equal(deriveEvidence({ evidence: 'sidecar_reported' }), BOOK_EVIDENCE.SIDECAR_REPORTED);
  assert.equal(deriveEvidence({ source: 'sidecar', rail: 'usdc', collected: true, amount: '5' }), BOOK_EVIDENCE.SIDECAR_REPORTED);
  assert.equal(entryQualifiesForTotals({ evidence: 'sidecar_reported', collected: true, rail: 'usdc', amount: '5' }), false);
  assert.equal(entryQualifiesForCap({ evidence: 'sidecar_reported', collected: true, rail: 'usdc', amount: '5' }), false);
  resetSidecarRowsForTests();
  configureSidecarRows({
    dir: process.env.AGENTS_DIR,
    persist: true,
  });
});

test('missing key, empty batch, and a 100-row batch keep exact HTTP statuses', async () => {
  const book = newBook();
  const minted = await mint(book);
  const missing = await ingest(book, [validRow()], null);
  assert.equal(missing.status, 401);
  const empty = await ingest(book, [], minted.body.sidecar_key);
  assert.equal(empty.status, 400);
  const rows = Array.from({ length: 100 }, (_, i) => validRow({ call_id: `ok-${i}` }));
  const full = await ingest(book, rows, minted.body.sidecar_key);
  assert.equal(full.status, 200, full.text);
  assert.equal(full.body.receipts.length, 100);
  const revoked = await revoke(book);
  assert.equal(revoked.status, 200);
  const again = await revoke(book);
  assert.equal(again.body.revoked, false);
});

test('wrong sidecar key, invalid agent id, and oversized key stay unauthorized', async () => {
  const book = newBook();
  const minted = await mint(book);
  const wrong = await ingest(book, [validRow()], 'chit_sc_not_the_key');
  assert.equal(wrong.status, 401);
  assert.equal(storedCount(book.agent_id), 0);
  const badId = await http('POST', '/v1/agents/0/book/sidecar', {
    body: { rows: [validRow()] },
    headers: { 'x-chit-sidecar-key': minted.body.sidecar_key },
  });
  assert.equal(badId.status, 400);
  assert.equal(badId.body.error, 'invalid_agent_id');
  const huge = await ingest(book, [validRow()], `chit_sc_${'a'.repeat(600)}`);
  assert.equal(huge.status, 401);
  assert.equal(sidecarKeyFromRequest({ headers: { 'x-chit-sidecar-key': '   ' } }), null);
  assert.equal(sidecarKeyFromRequest({ headers: { 'x-chit-sidecar-key': 'a'.repeat(513) } }), null);
  assert.equal(sidecarKeyFromRequest({ headers: {} }), null);
});

test('hash compare, limiter, and live key record fail closed', async () => {
  const left = 'a'.repeat(64);
  const right = 'b'.repeat(64);
  assert.equal(sidecarHashesEqual(left, left), true);
  assert.equal(sidecarHashesEqual(left, right), false);
  assert.equal(sidecarHashesEqual('aa', left), false);
  assert.equal(sidecarHashesEqual(left, 'bb'), false);
  assert.equal(sidecarHashesEqual('zz', 'yy'), false);

  const limiter = createSidecarWindowLimiterForTests(40);
  try {
    assert.equal(limiter.allow('k', Number.NaN), true);
    assert.equal(limiter.allow('k', -1), true);
    assert.equal(limiter.allow('live', 1), true);
    assert.equal(limiter.allow('live', 1), false);
    assert.ok(limiter.retryAfterSec('live') >= 1);
    assert.equal(limiter.retryAfterSec('missing'), 1);
    limiter._gc();
    assert.equal(limiter.buckets.has('live'), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    limiter._gc();
    assert.equal(limiter.buckets.has('live'), false);
  } finally {
    limiter.stop();
  }

  resetSidecarRowsForTests();
  configureSidecarRows({ dir: path.join(tmp, 'live-keys'), persist: false });
  const minted = mintSidecarKey(11);
  assert.equal(sidecarLiveKeyRecord(11)?.agent_id, '11');
  let missingLive;
  assert.doesNotThrow(() => { missingLive = sidecarLiveKeyRecord(12); });
  assert.equal(missingLive, null);
  revokeSidecarKey(11);
  assert.equal(sidecarLiveKeyRecord(11), null);
  assert.equal(sidecarKeyMatches(11, minted.key), false);
  resetSidecarRowsForTests();
  configureSidecarRows({ dir: process.env.AGENTS_DIR, persist: true });
});

test('key store reload keeps hashes and skips corrupt rows', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'keys-'));
  resetSidecarRowsForTests();
  configureSidecarRows({ dir, persist: true });
  try {
  const origFsync = fs.fsyncSync;
  let keyFsyncs = 0;
  fs.fsyncSync = (fd) => {
    keyFsyncs += 1;
    return origFsync(fd);
  };
  let minted;
  try {
    minted = mintSidecarKey(21);
  } finally {
    fs.fsyncSync = origFsync;
  }
  assert.equal(minted.ok, true);
  assert.ok(keyFsyncs >= 2);
  const keysPath = path.join(dir, 'sidecar-keys.json');
  assert.equal(fs.existsSync(keysPath), true);
  const saved = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
  assert.equal(typeof saved.keys[0].created_at, 'string');
  saved.keys.push(null, 'nope', { agent_id: '0', key_hash: minted.record.key_hash }, {
    agent_id: '22',
    key_hash: 12,
  }, {
    agent_id: '23',
    key_hash: 'not-a-hash',
  }, {
    agent_id: '24',
    key_hash: minted.record.key_hash,
    created_at: 9,
    revoked_at: 9,
  });
  fs.writeFileSync(keysPath, JSON.stringify(saved));
  assert.doesNotThrow(() => configureSidecarRows({ dir, persist: true }));
  assert.equal(sidecarKeyMatches(21, minted.key), true);
  assert.equal(sidecarKeyMatches(22, minted.key), false);
  assert.equal(sidecarKeyMatches(23, minted.key), false);
  assert.equal(sidecarLiveKeyRecord(23), null);
  assert.equal(sidecarLiveKeyRecord(24)?.revoked_at, null);
  assert.equal(sidecarLiveKeyRecord(21)?.created_at, saved.keys[0].created_at);
  configureSidecarRows({ dir, persist: false });
  assert.equal(sidecarKeyMatches(21, minted.key), false);

  const missing = fs.mkdtempSync(path.join(tmp, 'missing-'));
  assert.doesNotThrow(() => configureSidecarRows({ dir: missing, persist: true }));

  const blocked = fs.mkdtempSync(path.join(tmp, 'blocked-'));
  fs.mkdirSync(path.join(blocked, 'sidecar-keys.json'));
  assert.throws(() => configureSidecarRows({ dir: blocked, persist: true }));

  const noPersist = fs.mkdtempSync(path.join(tmp, 'nopersist-'));
  configureSidecarRows({ dir: noPersist, persist: false });
  mintSidecarKey(31);
  assert.equal(fs.existsSync(path.join(noPersist, 'sidecar-keys.json')), false);

  const failDir = fs.mkdtempSync(path.join(tmp, 'fail-'));
  configureSidecarRows({ dir: failDir, persist: true });
  fs.mkdirSync(path.join(failDir, 'sidecar-keys.json'));
  const failedMint = mintSidecarKey(41);
  assert.equal(failedMint.ok, false);
  assert.equal(failedMint.status, 503);
  fs.rmSync(path.join(failDir, 'sidecar-keys.json'), { recursive: true, force: true });
  resetSidecarRowsForTests();
  configureSidecarRows({ dir: failDir, persist: true });
  const okMint = mintSidecarKey(42);
  assert.equal(okMint.ok, true);
  fs.rmSync(path.join(failDir, 'sidecar-keys.json'), { force: true });
  fs.mkdirSync(path.join(failDir, 'sidecar-keys.json'));
  const failedRevoke = revokeSidecarKey(42);
  assert.equal(failedRevoke.ok, false);
  assert.equal(failedRevoke.status, 503);
  assert.equal(sidecarKeyMatches(42, okMint.key), true);
  } finally {
    resetSidecarRowsForTests();
    configureSidecarRows({ dir: process.env.AGENTS_DIR, persist: true });
  }
});

test('sidecar store path, torn empty file, fsync, and persist codes', async () => {
  const file = sidecarRowsFile(5);
  assert.equal(file.startsWith(process.env.AGENTS_DIR), true);
  const prev = process.env.AGENTS_DIR;
  process.env.AGENTS_DIR = '   ';
  const fallback = sidecarRowsFile(5);
  process.env.AGENTS_DIR = prev;
  assert.equal(fallback.includes(`${path.sep}data${path.sep}agents${path.sep}sidecar-rows`), true);

  const book = newBook();
  const journal = storeFile(book.agent_id);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, '', 'utf8');
  const orig = fs.fsyncSync;
  let fsyncs = 0;
  fs.fsyncSync = (fd) => {
    fsyncs += 1;
    return orig(fd);
  };
  try {
    const written = appendSidecarRecords(book.agent_id, [{
      receipt_id: 'sidecar-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      row: validRow(),
    }], { env: process.env, ledgerDir: process.env.AGENTS_DIR });
    assert.equal(written.ok, true);
    assert.ok(fsyncs >= 2);
  } finally {
    fs.fsyncSync = orig;
  }
  const text = fs.readFileSync(journal, 'utf8');
  assert.equal(text.startsWith('\n'), false);
  assert.equal(readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR }).length, 1);
  assert.deepEqual(readSidecarRecords(book.agent_id, { env: {}, ledgerDir: process.env.AGENTS_DIR }), []);

  fs.appendFileSync(journal, '[]\n"nope"\n');
  assert.throws(
    () => readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR }),
    (err) => err && err.code === 'sidecar_corrupt',
  );

  const dirAsFile = newBook();
  const blocked = storeFile(dirAsFile.agent_id);
  fs.mkdirSync(blocked, { recursive: true });
  assert.throws(
    () => readSidecarRecords(dirAsFile.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR }),
    (err) => err && err.code !== 'ENOENT',
  );
  assert.throws(
    () => appendSidecarRecords(dirAsFile.agent_id, [{ receipt_id: 'x', row: validRow() }], {
      env: process.env,
      ledgerDir: process.env.AGENTS_DIR,
    }),
    (err) => err && err.code === 'persist_failed',
  );

  setSidecarPersistFailForTests(true);
  assert.throws(
    () => appendSidecarRecords(book.agent_id, [{ receipt_id: 'y', row: validRow() }], {
      env: process.env,
      ledgerDir: process.env.AGENTS_DIR,
    }),
    (err) => err && err.code === 'persist_failed',
  );
  setSidecarPersistFailForTests(false);
});

test('ingest helpers keep receipts, idempotency, and store fallbacks', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const withCost = validRow({
    cost_reported: { amount: '1.25', currency: 'USD' },
    content_encoding: 'gzip',
  });
  let posted;
  await assert.doesNotReject(async () => { posted = await ingest(book, [withCost], key); });
  assert.equal(posted.status, 200, posted.text);
  const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(stored[0].receipt.reported.cost_reported?.amount, '1.25');
  assert.equal(stored[0].receipt.reported.content_encoding, 'gzip');
  assert.equal(stored[0].receipt.reported.cost_reported?.currency, 'USD');
  assert.equal(stored[0].row.response_digest_salted, true);
  assert.equal(stored[0].receipt.reported.response_digest_salted, true);

  const journal = storeFile(book.agent_id);
  const firstId = stored[0].receipt_id;
  fs.appendFileSync(journal, `${JSON.stringify({
    receipt_id: 'sidecar-cccccccccccccccccccccccccccccccc',
    row: stored[0].row,
  })}\n`);
  fs.appendFileSync(journal, `${JSON.stringify({ row: stored[0].row })}\n`);
  fs.appendFileSync(journal, `${JSON.stringify({ receipt_id: 'sidecar-dddddddddddddddddddddddddddddddd', row: null })}\n`);
  const again = await ingest(book, [validRow({
    cost_reported: { amount: '1.25', currency: 'USD' },
    content_encoding: 'gzip',
  })], key);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.receipts[0].receipt_id, firstId);

  const other = newBook();
  const otherKey = (await mint(other)).body.sidecar_key;
  const blocked = storeFile(other.agent_id);
  fs.mkdirSync(blocked, { recursive: true });
  const unreadable = await ingest(other, [validRow()], otherKey);
  assert.equal(unreadable.status, 503);
  assert.equal(unreadable.body.receipts, undefined);

  const unit = newBook();
  await mint(unit);
  const written = await ingestSidecarBatch(unit.agent_id, { rows: [validRow({ call_id: 'unit-1' })] }, {
    ledgerDir: process.env.AGENTS_DIR,
    signingSecret: process.env.RECEIPT_SIGNING_SECRET,
  });
  assert.equal(written.ok, true, written.message);
  const viaAgents = readSidecarRecords(unit.agent_id, { env: process.env });
  assert.equal(viaAgents.some((row) => row.row.call_id === 'unit-1'), true);

  const sideDir = fs.mkdtempSync(path.join(tmp, 'side-'));
  configureSidecarRows({ dir: sideDir, persist: true });
  const sideMint = mintSidecarKey(unit.agent_id);
  assert.equal(sideMint.ok, true);
  const prevFlag = process.env.CHIT_SIDECAR_ROWS_ENABLED;
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  let flagged;
  try {
    flagged = await ingestSidecarBatch(unit.agent_id, { rows: [validRow({ call_id: 'unit-flag' })] }, {
      env: { CHIT_SIDECAR_ROWS_ENABLED: 'true' },
      signingSecret: process.env.RECEIPT_SIGNING_SECRET,
    });
  } finally {
    process.env.CHIT_SIDECAR_ROWS_ENABLED = prevFlag;
    configureSidecarRows({ dir: process.env.AGENTS_DIR, persist: true });
  }
  assert.equal(flagged.ok, true, flagged.message);
  const sideFile = sidecarRowsFile(unit.agent_id, { ledgerDir: sideDir });
  assert.equal(fs.existsSync(sideFile), true);
  assert.equal(fs.readFileSync(sideFile, 'utf8').includes('unit-flag'), true);
});

function decodeJwsPayload(jws) {
  const payload = String(jws || '').split('.')[1];
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

test('concurrent identical batches store one row and reuse one receipt id', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const [left, right] = await Promise.all([
    ingest(book, [validRow()], key),
    ingest(book, [validRow()], key),
  ]);
  assert.equal(left.status, 200, left.text);
  assert.equal(right.status, 200, right.text);
  assert.equal(left.body.receipts[0].receipt_id, right.body.receipts[0].receipt_id);
  assert.equal(storedCount(book.agent_id), 1);
});

test('concurrent posts respect the daily batch cap exactly', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  process.env.CHIT_SIDECAR_DAILY_BATCH_CAP = '1';
  const results = await Promise.all([
    ingest(book, [validRow({ call_id: 'cap-a' })], key),
    ingest(book, [validRow({ call_id: 'cap-b' })], key),
    ingest(book, [validRow({ call_id: 'cap-c' })], key),
  ]);
  const ok = results.filter((row) => row.status === 200);
  const limited = results.filter((row) => row.status === 429);
  assert.equal(ok.length, 1);
  assert.equal(limited.length, 2);
  assert.equal(storedCount(book.agent_id), 1);
});

test('a corrupt middle line fails closed and a torn last line is skipped', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const first = await ingest(book, [validRow()], key);
  assert.equal(first.status, 200, first.text);
  const journal = storeFile(book.agent_id);
  const original = fs.readFileSync(journal, 'utf8');
  fs.writeFileSync(journal, `${original}{not-json\n${original}`, 'utf8');
  const corrupt = await ingest(book, [validRow({ call_id: 'after-corrupt' })], key);
  assert.equal(corrupt.status, 503);
  assert.equal(corrupt.body.error, 'unavailable');

  const tornBook = newBook();
  const tornKey = (await mint(tornBook)).body.sidecar_key;
  const stored = await ingest(tornBook, [validRow()], tornKey);
  assert.equal(stored.status, 200, stored.text);
  const tornFile = storeFile(tornBook.agent_id);
  fs.appendFileSync(tornFile, '{"receipt_id":"torn"', 'utf8');
  const again = await ingest(tornBook, [validRow({ call_id: 'after-torn' })], tornKey);
  assert.equal(again.status, 200, again.text);
  assert.equal(storedCount(tornBook.agent_id), 2);
});

test('sidecar JWS payload carries reported fields and envelope tampering is detectable', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const row = validRow({
    cost_reported: { amount: '1.25', currency: 'USD' },
    content_encoding: 'gzip',
  });
  const posted = await ingest(book, [row], key);
  assert.equal(posted.status, 200, posted.text);
  const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  const receipt = stored[0].receipt;
  const claims = decodeJwsPayload(receipt.issuer_signature.jws);
  const fields = [
    'request_digest',
    'response_bytes_digest',
    'terminal',
    'http_status',
    'usage_reported',
    'cost_reported',
    'requested_model',
    'response_model_reported',
    'sidecar_id',
    'call_id',
    'attempt_index',
    'started_at',
    'finished_at',
    'upstream_origin',
    'path',
    'finish_reason',
    'content_encoding',
    'attested_by',
    'request_digest_salted',
    'response_digest_salted',
  ];
  assert.equal(Boolean(claims.reported) && typeof claims.reported === 'object', true);
  for (const field of fields) {
    assert.equal(Object.prototype.hasOwnProperty.call(claims.reported, field), true, field);
    assert.deepEqual(claims.reported[field], receipt.reported[field], field);
  }
  assert.equal(claims.evidence, 'sidecar_reported');
  assert.equal(claims.source, 'sidecar');
  assert.equal(claims.payment.collected, false);
  assert.equal(claims.payment.gross_amount, '0');
  assert.equal(claims.reported && typeof claims.reported, 'object');
  assert.equal(claims.verification.status, 'unverified');
  assert.equal(Boolean(claims.usage) && typeof claims.usage === 'object', true);
  assert.strictEqual(claims.usage.prompt_tokens, receipt.usage.prompt_tokens);
  assert.strictEqual(claims.usage.completion_tokens, receipt.usage.completion_tokens);
  assert.strictEqual(claims.usage.total_tokens, receipt.usage.total_tokens);
  assert.strictEqual(claims.usage.source, receipt.usage.source);
  const tampered = {
    ...receipt,
    reported: { ...receipt.reported, terminal: 'truncated', request_digest: DIGEST_B },
  };
  assert.notEqual(tampered.reported.terminal, claims.reported.terminal);
  assert.notEqual(tampered.reported.request_digest, claims.reported.request_digest);
  const verified = await verifyReceiptEcdsaWithJwks(receipt, getJwks());
  assert.equal(verified.valid, true);
});

test('one sidecar row leaves global issuance hour_used and day_used unchanged', async () => {
  const prevHour = process.env.ISSUER_CAP_RECEIPTS_PER_HOUR;
  const prevDay = process.env.ISSUER_CAP_RECEIPTS_PER_DAY;
  process.env.ISSUER_CAP_RECEIPTS_PER_HOUR = '1000';
  process.env.ISSUER_CAP_RECEIPTS_PER_DAY = '1000';
  resetIssuanceCapForTests();
  try {
    const before = readCapUsage();
    const book = newBook();
    const key = (await mint(book)).body.sidecar_key;
    const posted = await ingest(book, [validRow()], key);
    assert.equal(posted.status, 200, posted.text);
    const after = readCapUsage();
    assert.equal(after.hour_used, before.hour_used);
    assert.equal(after.day_used, before.day_used);
  } finally {
    if (prevHour == null) delete process.env.ISSUER_CAP_RECEIPTS_PER_HOUR;
    else process.env.ISSUER_CAP_RECEIPTS_PER_HOUR = prevHour;
    if (prevDay == null) delete process.env.ISSUER_CAP_RECEIPTS_PER_DAY;
    else process.env.ISSUER_CAP_RECEIPTS_PER_DAY = prevDay;
    resetIssuanceCapForTests();
  }
});

test('a failed remint keeps the previous sidecar key', async () => {
  const book = newBook();
  const minted = await mint(book);
  assert.equal(minted.status, 201, minted.text);
  const oldKey = minted.body.sidecar_key;
  setSidecarKeyPersistFailForTests(true);
  const remint = await mint(book);
  assert.equal(remint.status, 503);
  setSidecarKeyPersistFailForTests(false);
  const posted = await ingest(book, [validRow()], oldKey);
  assert.equal(posted.status, 200, posted.text);
});

test('store modes, symlink refusal, and parser bounds stay pinned', async () => {
  const book = newBook();
  const minted = await mint(book);
  const keysPath = path.join(process.env.AGENTS_DIR, 'sidecar-keys.json');
  assert.equal(fs.statSync(keysPath).mode & 0o777, 0o600);
  const posted = await ingest(book, [validRow()], minted.body.sidecar_key);
  assert.equal(posted.status, 200, posted.text);
  const journal = storeFile(book.agent_id);
  assert.equal(fs.statSync(journal).mode & 0o777, 0o600);

  const linkBook = newBook();
  const target = path.join(tmp, `symlink-target-${linkBook.agent_id}`);
  fs.writeFileSync(target, 'keep-me\n', 'utf8');
  const linkFile = storeFile(linkBook.agent_id);
  fs.mkdirSync(path.dirname(linkFile), { recursive: true });
  fs.symlinkSync(target, linkFile);
  assert.throws(
    () => appendSidecarRecords(linkBook.agent_id, [{ receipt_id: 'sidecar-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', row: validRow() }], {
      env: process.env,
      ledgerDir: process.env.AGENTS_DIR,
    }),
    (err) => err && err.code === 'persist_failed',
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep-me\n');

  assert.equal(parseSidecarRow(validRow({ upstream_origin: 'https://api.example.com/' })).ok, false);
  assert.equal(parseSidecarRow(validRow({ path: '/v1/\nchat' })).ok, false);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: 10_000_000, completion_tokens: 0, total_tokens: 10_000_000, source: 'upstream_reported' },
  })).ok, true);
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: 10_000_001, completion_tokens: 0, total_tokens: 10_000_001, source: 'upstream_reported' },
  })).ok, false);
  assert.equal(parseSidecarRow(validRow({ cost_reported: { amount: '01.2', currency: 'USD' } })).ok, false);
  assert.equal(parseSidecarRow(validRow({ cost_reported: { amount: '1.1234567890123456789', currency: 'USD' } })).ok, false);
  assert.equal(parseSidecarRow(validRow({ messages: [] })).error, 'content_rejected');

  const refused = await ingestSidecarBatch('nope', { rows: [validRow()] }, {
    env: process.env,
    ledgerDir: process.env.AGENTS_DIR,
    signingSecret: process.env.RECEIPT_SIGNING_SECRET,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 400);

  const leadingZero = await http('POST', `/v1/agents/0${book.agent_id}/book/sidecar`, {
    body: { rows: [validRow({ call_id: 'lead' })] },
    headers: { 'x-chit-sidecar-key': minted.body.sidecar_key },
  });
  assert.equal(leadingZero.status, 400);
  assert.equal(leadingZero.body.error, 'invalid_agent_id');
});

test('sign caps, key symlink refusal, and corrupt complete lines fail closed', async () => {
  resetSidecarSignCountsForTests();
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY = '1';
  const first = await ingest(book, [validRow({ call_id: 'sign-1' })], key);
  assert.equal(first.status, 200, first.text);
  const capped = await ingest(book, [validRow({ call_id: 'sign-2' })], key);
  assert.equal(capped.status, 429);
  assert.equal(storedCount(book.agent_id), 1);

  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY;
  resetSidecarSignCountsForTests();
  process.env.CHIT_SIDECAR_SIGN_CAP_PER_AGENT_PER_DAY = '1';
  const agentBook = newBook();
  const agentKey = (await mint(agentBook)).body.sidecar_key;
  assert.equal((await ingest(agentBook, [validRow({ call_id: 'agent-sign-1' })], agentKey)).status, 200);
  const agentCapped = await ingest(agentBook, [validRow({ call_id: 'agent-sign-2' })], agentKey);
  assert.equal(agentCapped.status, 429);
  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_AGENT_PER_DAY;

  resetSidecarSignCountsForTests();
  process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY = '1';
  const leftBook = newBook();
  const rightBook = newBook();
  const leftKey = (await mint(leftBook)).body.sidecar_key;
  const rightKey = (await mint(rightBook)).body.sidecar_key;
  const raced = await Promise.all([
    ingest(leftBook, [validRow({ call_id: 'race-left' })], leftKey),
    ingest(rightBook, [validRow({ call_id: 'race-right' })], rightKey),
  ]);
  assert.equal(raced.filter((row) => row.status === 200).length, 1);
  assert.equal(raced.filter((row) => row.status === 429).length, 1);
  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY;

  resetSidecarSignCountsForTests();
  process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY = '1';
  const dupBook = newBook();
  const dupKey = (await mint(dupBook)).body.sidecar_key;
  const dupRow = validRow({ call_id: 'dup-once' });
  const dup = await ingest(dupBook, [dupRow, dupRow], dupKey);
  assert.equal(dup.status, 200, dup.text);
  assert.equal(dup.body.receipts.length, 2);
  assert.equal(dup.body.receipts[0].receipt_id, dup.body.receipts[1].receipt_id);
  assert.equal(storedCount(dupBook.agent_id), 1);
  delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY;

  const keysDir = fs.mkdtempSync(path.join(tmp, 'key-link-'));
  const target = path.join(keysDir, 'target.json');
  fs.writeFileSync(target, 'keep-key\n', 'utf8');
  resetSidecarRowsForTests();
  configureSidecarRows({ dir: keysDir, persist: true });
  fs.symlinkSync(target, path.join(keysDir, 'sidecar-keys.json.tmp'));
  const linked = mintSidecarKey(77);
  assert.equal(linked.ok, false);
  assert.equal(linked.status, 503);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep-key\n');
  resetSidecarRowsForTests();
  configureSidecarRows({ dir: process.env.AGENTS_DIR, persist: true });

  const tornBook = newBook();
  const tornTarget = path.join(tmp, `torn-target-${tornBook.agent_id}`);
  fs.writeFileSync(tornTarget, 'torn-target', 'utf8');
  const tornLink = storeFile(tornBook.agent_id);
  fs.mkdirSync(path.dirname(tornLink), { recursive: true });
  fs.symlinkSync(tornTarget, tornLink);
  assert.throws(
    () => appendSidecarRecords(tornBook.agent_id, [{ receipt_id: 'sidecar-ffffffffffffffffffffffffffffffff', row: validRow() }], {
      env: process.env,
      ledgerDir: process.env.AGENTS_DIR,
    }),
    (err) => err && err.code === 'persist_failed',
  );
  assert.equal(fs.readFileSync(tornTarget, 'utf8'), 'torn-target');

  const badBook = newBook();
  const badKey = (await mint(badBook)).body.sidecar_key;
  assert.equal((await ingest(badBook, [validRow()], badKey)).status, 200);
  const badFile = storeFile(badBook.agent_id);
  fs.appendFileSync(badFile, 'null\n', 'utf8');
  const nullLine = await ingest(badBook, [validRow({ call_id: 'after-null' })], badKey);
  assert.equal(nullLine.status, 503);
  fs.writeFileSync(badFile, `${fs.readFileSync(badFile, 'utf8').split('\n').filter((line) => line && line !== 'null').join('\n')}\nnot-json\n`, 'utf8');
  const lastBad = await ingest(badBook, [validRow({ call_id: 'after-last' })], badKey);
  assert.equal(lastBad.status, 503);

  const midBook = newBook();
  const midKey = (await mint(midBook)).body.sidecar_key;
  assert.equal((await ingest(midBook, [validRow()], midKey)).status, 200);
  const midFile = storeFile(midBook.agent_id);
  const midText = fs.readFileSync(midFile, 'utf8');
  fs.writeFileSync(midFile, `${midText}not-json\n{"receipt_id":"sidecar-11111111111111111111111111111111"}`, 'utf8');
  const midBad = await ingest(midBook, [validRow({ call_id: 'after-mid' })], midKey);
  assert.equal(midBad.status, 503);
});

test('flag off continues to the next matching route', async () => {
  const prev = process.env.CHIT_SIDECAR_ROWS_ENABLED;
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  const bare = express();
  bare.use(express.json());
  registerSidecarRows(bare, {});
  bare.post('/v1/agents/:agent_id/book/sidecar', (_req, res) => {
    res.status(418).json({ error: 'fell_through' });
  });
  const srv = await new Promise((resolve) => {
    const listening = bare.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const port = srv.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/1/book/sidecar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rows: [validRow()] }),
    });
    assert.equal(res.status, 418);
  } finally {
    process.env.CHIT_SIDECAR_ROWS_ENABLED = prev;
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('issuer-root signing refuses sidecar receipts instead of omitting reported fields', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const saved = {
    ISSUER_ROOT_ENABLED: process.env.ISSUER_ROOT_ENABLED,
    ISSUER_ROOT_REGISTRY: process.env.ISSUER_ROOT_REGISTRY,
    ISSUER_ROOT_SEQ: process.env.ISSUER_ROOT_SEQ,
    ISSUER_ROOT_HASH: process.env.ISSUER_ROOT_HASH,
    ISSUER_PRIVATE_KEY: process.env.ISSUER_PRIVATE_KEY,
  };
  process.env.ISSUER_ROOT_ENABLED = 'true';
  process.env.ISSUER_ROOT_REGISTRY = '0x9373499645292715a2275A78eD65B14215C41c06';
  process.env.ISSUER_ROOT_SEQ = '1';
  process.env.ISSUER_ROOT_HASH = `0x${'11'.repeat(32)}`;
  process.env.ISSUER_PRIVATE_KEY = 'sidecar-test-issuer-key';
  try {
    const refused = await ingest(book, [validRow({ call_id: 'v11-refuse' })], key);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, 'unavailable');
    assert.equal(storedCount(book.agent_id), 0);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  }

  const storedBook = newBook();
  const storedKey = (await mint(storedBook)).body.sidecar_key;
  const storedRow = validRow({ call_id: 'v11-retry' });
  const accepted = await ingest(storedBook, [storedRow], storedKey);
  assert.equal(accepted.status, 200, accepted.text);
  process.env.ISSUER_ROOT_ENABLED = 'true';
  try {
    const replay = await ingest(storedBook, [storedRow], storedKey);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.body.receipts[0].receipt_id, accepted.body.receipts[0].receipt_id);
    assert.equal(replay.body.receipts[0].idempotent, true);
    delete process.env.ISSUER_ROOT_REGISTRY;
    delete process.env.ISSUER_ROOT_SEQ;
    delete process.env.ISSUER_ROOT_HASH;
    delete process.env.ISSUER_PRIVATE_KEY;
    const incomplete = await ingest(storedBook, [validRow({ call_id: 'v11-incomplete' })], storedKey);
    assert.equal(incomplete.status, 503);
    assert.equal(incomplete.body.error, 'unavailable');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

const ISSUER_CHAIN = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./fixtures/issuer-root-chain.json', import.meta.url)), 'utf8'));
const SIDECAR_CLAIM_KEYS = ['evidence', 'source', 'reported', 'verification', 'usage'];

function paidTask(taskId) {
  return {
    taskId,
    status: 'completed',
    createdAt: '2026-09-26T17:27:32.000Z',
    updatedAt: '2026-09-26T17:27:32.000Z',
    intent: {
      type: 'inference_request',
      paymentRail: 'usdc',
      paymentRef: `base:0x${'ab'.repeat(32)}`,
      amount: '2000',
      modelId: 'theta/qwen3',
    },
    meta: {
      payerWallet: '0x1111111111111111111111111111111111111111',
      payTo: '0x2222222222222222222222222222222222222222',
      provider: 'theta-edgecloud',
      agentId: 4,
      quotedAmount: '2000',
      boundSettledAmount: '2000',
    },
    result: { provider: 'theta-edgecloud', model: 'theta/qwen3', content: 'ok' },
    request: {
      method: 'POST',
      path: '/v1/chat/completions',
      body: '{"model":"xfuel/auto"}',
      idempotency_key: `idem-${taskId}`,
      nonce: null,
      payer: '0x1111111111111111111111111111111111111111',
    },
  };
}

function sidecarTask(taskId, meta = {}) {
  return {
    taskId,
    status: 'completed',
    createdAt: 1_798_000_000,
    updatedAt: 1_798_000_001,
    kind: 'sidecar',
    intent: {
      type: 'sidecar',
      paymentRail: 'reported',
      paymentRef: `sidecar:1:${taskId}:0`,
      amount: '0',
      model: 'example/model',
      proveAllowed: false,
    },
    feeBps: 0,
    feeAmount: '0',
    netAmount: '0',
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, source: 'sidecar_reported' },
    meta: {
      job_kind: 'sidecar',
      provider: 'https://api.example.com',
      paymentAsset: 'USD',
      agentId: 1,
      sidecarReceipt: true,
      sidecarReported: { schema: 'chit402.sidecar_call.v1', call_id: taskId },
      sidecarEvidence: 'sidecar_reported',
      sidecarSource: 'sidecar',
      sidecarVerification: { status: 'unverified', reason: 'sidecar_reported' },
      ...meta,
    },
    sp1Proof: { skipped: true },
  };
}

function issuerChainFetch() {
  return async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.method === 'eth_chainId') return { ok: true, json: async () => ({ result: '0x14a34' }) };
    if (body.method === 'eth_getBlockByNumber') {
      const tag = body.params[0];
      if (tag === 'finalized') {
        return { ok: true, json: async () => ({ result: { number: `0x${ISSUER_CHAIN.finalizedNumber.toString(16)}`, hash: ISSUER_CHAIN.finalizedHash } }) };
      }
      if (Number(tag) === ISSUER_CHAIN.frozenBlock) {
        return { ok: true, json: async () => ({ result: { number: ISSUER_CHAIN.frozen.blockNumber, hash: ISSUER_CHAIN.frozenBlockHash } }) };
      }
      throw new Error(`unexpected block ${tag}`);
    }
    if (body.method === 'eth_getLogs') {
      const topic0 = body.params[0].topics[0];
      if (topic0 === ISSUER_CHAIN.frozen.topics[0]) return { ok: true, json: async () => ({ result: [ISSUER_CHAIN.frozen] }) };
      if (topic0 === ISSUER_CHAIN.rootCommitted.topics[0]) return { ok: true, json: async () => ({ result: [ISSUER_CHAIN.rootCommitted] }) };
      return { ok: true, json: async () => ({ result: [] }) };
    }
    throw new Error(body.method);
  };
}

async function armIssuerRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-v11-'));
  const file = path.join(dir, 'set.json');
  fs.writeFileSync(file, JSON.stringify(ISSUER_CHAIN.legacy || buildLegacyReceiptSet([])));
  process.env.ISSUER_PRIVATE_KEY = BOOT_ISSUER.env;
  process.env.ISSUER_KID = BOOT_ISSUER.kid;
  process.env.ISSUER_KEY_NOT_BEFORE = '2026-09-04T08:52:05Z';
  process.env.ISSUER_ROOT_ENABLED = 'true';
  process.env.ISSUER_ROOT_CHAIN_ID = 'eip155:84532';
  process.env.ISSUER_ROOT_REGISTRY = ISSUER_CHAIN.registry;
  process.env.ISSUER_ROOT_SEQ = String(ISSUER_CHAIN.rootSeq);
  process.env.ISSUER_ROOT_HASH = ISSUER_CHAIN.rootHash;
  process.env.ISSUER_ROOT_STARTUP_CHECK = 'strict';
  process.env.ISSUER_ROOT_RPC_URL = 'http://rpc.provider-a.example:9';
  process.env.ISSUER_ROOT_RPC_URL_2 = 'http://rpc.provider-b.test:10';
  process.env.ISSUER_ROOT_LEGACY_SET = file;
  delete process.env.ISSUER_ROOT_CUTOVER;
  _resetIssuerKey();
  _resetIssuerRootStartupState();
  await assertIssuerRootStartup({ fetchImpl: issuerChainFetch(), log() {} });
}

function snapshotIssuerEnv() {
  const names = [
    'ISSUER_ROOT_ENABLED', 'ISSUER_ROOT_CHAIN_ID', 'ISSUER_ROOT_REGISTRY', 'ISSUER_ROOT_SEQ',
    'ISSUER_ROOT_HASH', 'ISSUER_ROOT_STARTUP_CHECK', 'ISSUER_ROOT_RPC_URL', 'ISSUER_ROOT_RPC_URL_2',
    'ISSUER_ROOT_LEGACY_SET', 'ISSUER_PRIVATE_KEY', 'ISSUER_KEY_NOT_BEFORE', 'ISSUER_ROOT_CUTOVER',
    'ISSUER_KID',
  ];
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

function restoreIssuerEnv(saved, { resetKey = false } = {}) {
  for (const [name, value] of Object.entries(saved)) {
    if (value == null) delete process.env[name];
    else process.env[name] = value;
  }
  if (resetKey) _resetIssuerKey();
  _resetIssuerRootStartupState();
}

function assertNoSidecarClaims(claims) {
  assert.equal(Boolean(claims) && typeof claims === 'object', true);
  for (const key of SIDECAR_CLAIM_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(claims, key), false, key);
  }
}

test('buildReceipt rejects a sidecar task when the issuer root is active', async () => {
  const saved = snapshotIssuerEnv();
  process.env.ISSUER_ROOT_ENABLED = 'true';
  process.env.ISSUER_ROOT_REGISTRY = '0x9373499645292715a2275A78eD65B14215C41c06';
  process.env.ISSUER_ROOT_SEQ = '1';
  process.env.ISSUER_ROOT_HASH = `0x${'11'.repeat(32)}`;
  process.env.ISSUER_PRIVATE_KEY = 'sidecar-test-issuer-key';
  try {
    let shell = null;
    await assert.rejects(
      async () => {
        shell = await buildReceipt(sidecarTask('sidecar-v11-reject'), { signingSecret: 's', skipIssuanceCap: true });
      },
      (err) => err?.code === 'sidecar_v11_unsupported',
    );
    assert.equal(shell, null);
  } finally {
    restoreIssuerEnv(saved);
  }
});

test('a normal receipt omits sidecar claim keys on the legacy path', async () => {
  const receipt = await buildReceipt(paidTask(`paid-legacy-${crypto.randomUUID()}`), { signingSecret: 's', agentId: 4 });
  assert.equal(Boolean(receipt?.issuer_signature?.jws), true);
  assertNoSidecarClaims(decodeReceiptClaims(receipt));
});

test('a normal receipt consumes a global issuance slot on the legacy path', async () => {
  const prevHour = process.env.ISSUER_CAP_RECEIPTS_PER_HOUR;
  const prevDay = process.env.ISSUER_CAP_RECEIPTS_PER_DAY;
  process.env.ISSUER_CAP_RECEIPTS_PER_HOUR = '1000';
  process.env.ISSUER_CAP_RECEIPTS_PER_DAY = '1000';
  resetIssuanceCapForTests();
  try {
    const before = readCapUsage();
    const receipt = await buildReceipt(paidTask(`paid-cap-legacy-${crypto.randomUUID()}`), { signingSecret: 's', agentId: 4 });
    assert.equal(Boolean(receipt?.issuer_signature?.jws), true);
    const after = readCapUsage();
    assert.equal(after.hour_used, before.hour_used + 1);
    assert.equal(after.day_used, before.day_used + 1);
  } finally {
    if (prevHour == null) delete process.env.ISSUER_CAP_RECEIPTS_PER_HOUR;
    else process.env.ISSUER_CAP_RECEIPTS_PER_HOUR = prevHour;
    if (prevDay == null) delete process.env.ISSUER_CAP_RECEIPTS_PER_DAY;
    else process.env.ISSUER_CAP_RECEIPTS_PER_DAY = prevDay;
    resetIssuanceCapForTests();
  }
});

test('a sidecar view with source and no kind still signs sidecar claims', async () => {
  const task = sidecarTask('sidecar-source-only');
  delete task.kind;
  delete task.meta.sidecarSource;
  const receipt = await buildReceipt(task, { signingSecret: 's', skipIssuanceCap: true });
  const claims = decodeReceiptClaims(receipt);
  assert.equal(claims && claims.source, 'sidecar');
  assert.equal(claims && claims.evidence, 'sidecar_reported');
  assert.equal(Boolean(claims && claims.reported) && typeof claims.reported === 'object', true);
  assert.equal(claims && claims.verification && claims.verification.status, 'unverified');
});

test('a sidecar view with kind and no source still signs sidecar claims', async () => {
  const claims = await canonicalSignedClaims({
    task_id: 'sidecar-kind-only',
    kind: 'sidecar',
    evidence: 'sidecar_reported',
    reported: { call_id: 'sidecar-kind-only' },
    payment: { rail: 'reported', collected: false },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(claims, 'source'), true);
  assert.equal(claims.source, 'sidecar');
  assert.equal(claims.evidence, 'sidecar_reported');
  assert.equal(Boolean(claims.reported) && typeof claims.reported === 'object', true);
  assert.equal(claims.reported.call_id, 'sidecar-kind-only');
  assert.equal(claims.verification && claims.verification.status, 'unverified');
  assert.equal(claims.verification && claims.verification.reason, 'sidecar_reported');
});

test('a sidecar receipt has a null verify_url', async () => {
  const receipt = await buildReceipt(sidecarTask('sidecar-verify-url'), { signingSecret: 's', skipIssuanceCap: true });
  assert.equal(receipt.verify_url, null);
  assert.equal(Boolean(receipt.issuer_signature?.jws), true);
});

test('a sidecar receipt with null or missing verification signs the default', async () => {
  for (const mode of ['null', 'missing']) {
    const task = sidecarTask(`sidecar-verification-${mode}`);
    if (mode === 'null') task.meta.sidecarVerification = null;
    else delete task.meta.sidecarVerification;
    const receipt = await buildReceipt(task, { signingSecret: 's', skipIssuanceCap: true });
    const claims = decodeReceiptClaims(receipt);
    const verification = claims && claims.verification;
    assert.equal(Boolean(verification) && typeof verification === 'object', true, mode);
    assert.equal(verification && verification.status, 'unverified', mode);
    assert.equal(verification && verification.reason, 'sidecar_reported', mode);
  }
  const custom = sidecarTask('sidecar-verification-custom');
  custom.meta.sidecarVerification = { status: 'reported', reason: 'caller_supplied' };
  const kept = decodeReceiptClaims(await buildReceipt(custom, { signingSecret: 's', skipIssuanceCap: true }));
  assert.equal(kept && kept.verification && kept.verification.status, 'reported');
  assert.equal(kept && kept.verification && kept.verification.reason, 'caller_supplied');
});

test('a sidecar receipt with array verification signs the default', async () => {
  const task = sidecarTask('sidecar-verification-array');
  task.meta.sidecarVerification = ['unverified'];
  const receipt = await buildReceipt(task, { signingSecret: 's', skipIssuanceCap: true });
  const claims = decodeReceiptClaims(receipt);
  const verification = claims && claims.verification;
  assert.equal(Array.isArray(verification), false);
  assert.equal(Boolean(verification) && typeof verification === 'object', true);
  assert.equal(verification && verification.status, 'unverified');
  assert.equal(verification && verification.reason, 'sidecar_reported');
});

test('a sidecar receipt signs zero payment amounts', async () => {
  const receipt = await buildReceipt(sidecarTask('sidecar-amounts'), { signingSecret: 's', skipIssuanceCap: true });
  const claims = decodeReceiptClaims(receipt);
  assert.equal(claims && claims.payment && claims.payment.gross_amount, '0');
  assert.equal(claims && claims.payment && claims.payment.net_amount, '0');
  assert.equal(claims && claims.payment && claims.payment.fee_amount, '0');
});

test('a delayed sidecar sign still returns one receipt for a concurrent identical batch', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const row = validRow({ call_id: 'delayed-same' });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered;
  let sawDelay = false;
  const started = new Promise((resolve) => { entered = resolve; });
  setSidecarBuildReceiptDelayForTests(async () => {
    sawDelay = true;
    entered();
    await held;
  });
  let raceTimer = null;
  let settleTimer = null;
  try {
    const first = ingest(book, [row], key);
    await Promise.race([
      started,
      new Promise((resolve) => { raceTimer = setTimeout(resolve, 500); }),
    ]);
    clearTimeout(raceTimer);
    raceTimer = null;
    assert.equal(sawDelay, true);
    const second = ingest(book, [row], key);
    await new Promise((resolve) => { settleTimer = setTimeout(resolve, 40); });
    clearTimeout(settleTimer);
    settleTimer = null;
    release();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.status, 200, one.text);
    assert.equal(two.status, 200, two.text);
    assert.equal(one.body.receipts[0].receipt_id, two.body.receipts[0].receipt_id);
    const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].receipt_id, one.body.receipts[0].receipt_id);
  } finally {
    clearTimeout(raceTimer);
    clearTimeout(settleTimer);
    setSidecarBuildReceiptDelayForTests(null);
    release();
  }
});

test('cutover pause refuses a new sidecar ingest and still replays a stored row', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const row = validRow({ call_id: 'pause-row' });
  const accepted = await ingest(book, [row], key);
  assert.equal(accepted.status, 200, accepted.text);
  const prev = process.env.ISSUER_ROOT_CUTOVER;
  process.env.ISSUER_ROOT_CUTOVER = 'pause';
  try {
    const replay = await ingest(book, [row], key);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.body.receipts[0].idempotent, true);
    assert.equal(replay.body.receipts[0].receipt_id, accepted.body.receipts[0].receipt_id);
    const refused = await ingest(book, [validRow({ call_id: 'pause-new' })], key);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, 'unavailable');
    const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
    assert.equal(stored.length, 1);
  } finally {
    if (prev == null) delete process.env.ISSUER_ROOT_CUTOVER;
    else process.env.ISSUER_ROOT_CUTOVER = prev;
  }
});

test('cutover pause refuses ingest without consuming the sidecar sign slot', async () => {
  resetSidecarSignCountsForTests();
  process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY = '1';
  const prev = process.env.ISSUER_ROOT_CUTOVER;
  process.env.ISSUER_ROOT_CUTOVER = 'pause';
  try {
    const book = newBook();
    const key = (await mint(book)).body.sidecar_key;
    const refused = await ingest(book, [validRow({ call_id: 'pause-slot' })], key);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, 'unavailable');
    assert.equal(readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR }).length, 0);
    delete process.env.ISSUER_ROOT_CUTOVER;
    const accepted = await ingest(book, [validRow({ call_id: 'pause-slot-after' })], key);
    assert.equal(accepted.status, 200, accepted.text);
    const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].row.call_id, 'pause-slot-after');
  } finally {
    if (prev == null) delete process.env.ISSUER_ROOT_CUTOVER;
    else process.env.ISSUER_ROOT_CUTOVER = prev;
    delete process.env.CHIT_SIDECAR_SIGN_CAP_PER_DAY;
    resetSidecarSignCountsForTests();
  }
});

test('a sidecar signing failure returns unavailable without config details', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  setSidecarSignFailForTests(true);
  try {
    const posted = await ingest(book, [validRow({ call_id: 'sign-fail' })], key);
    assert.equal(posted.status, 503);
    assert.equal(posted.body.error, 'unavailable');
    assert.equal(posted.text.includes('issuer root'), false);
    assert.equal(posted.text.includes('ISSUER_'), false);
    const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
    assert.equal(stored.length, 0);
  } finally {
    setSidecarSignFailForTests(false);
  }
});

test('a normal receipt omits sidecar claim keys and consumes a slot on the v11 path', async () => {
  const saved = snapshotIssuerEnv();
  const prevHour = process.env.ISSUER_CAP_RECEIPTS_PER_HOUR;
  const prevDay = process.env.ISSUER_CAP_RECEIPTS_PER_DAY;
  process.env.ISSUER_CAP_RECEIPTS_PER_HOUR = '1000';
  process.env.ISSUER_CAP_RECEIPTS_PER_DAY = '1000';
  resetIssuanceCapForTests();
  try {
    await armIssuerRoot();
    const before = readCapUsage();
    const receipt = await buildReceipt(paidTask(`paid-v11-${crypto.randomUUID()}`), { signingSecret: 's', agentId: 4 });
    assert.equal(receipt?.issuer_signature?.payload_version, 11);
    assertNoSidecarClaims(decodeReceiptClaims(receipt));
    const after = readCapUsage();
    assert.equal(after.hour_used, before.hour_used + 1);
    assert.equal(after.day_used, before.day_used + 1);
  } finally {
    if (prevHour == null) delete process.env.ISSUER_CAP_RECEIPTS_PER_HOUR;
    else process.env.ISSUER_CAP_RECEIPTS_PER_HOUR = prevHour;
    if (prevDay == null) delete process.env.ISSUER_CAP_RECEIPTS_PER_DAY;
    else process.env.ISSUER_CAP_RECEIPTS_PER_DAY = prevDay;
    resetIssuanceCapForTests();
    restoreIssuerEnv(saved, { resetKey: true });
  }
});

test('null usage token counts are accepted and kept as unknown', () => {
  const cases = [
    { prompt_tokens: null, completion_tokens: 5, total_tokens: 8 },
    { prompt_tokens: 3, completion_tokens: null, total_tokens: 8 },
    { prompt_tokens: 3, completion_tokens: 5, total_tokens: null },
    { prompt_tokens: null, completion_tokens: null, total_tokens: null },
  ];
  for (const tokens of cases) {
    const parsed = parseSidecarRow(validRow({
      usage_reported: { ...tokens, source: 'upstream_reported' },
    }));
    assert.equal(parsed.ok, true, JSON.stringify(tokens));
    assert.equal(parsed.row.usage_reported.prompt_tokens, tokens.prompt_tokens);
    assert.equal(parsed.row.usage_reported.completion_tokens, tokens.completion_tokens);
    assert.equal(parsed.row.usage_reported.total_tokens, tokens.total_tokens);
    assert.equal(parsed.row.usage_reported.source, 'upstream_reported');
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.row.usage_reported, 'prompt_tokens'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.row.usage_reported, 'completion_tokens'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.row.usage_reported, 'total_tokens'), true);
  }
  assert.equal(parseSidecarRow(validRow({
    usage_reported: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, source: 'upstream_reported' },
  })).ok, true);
});

test('sidecar receipts sign null token counts and envelope tampering to 0 is detectable', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const cases = [
    { call_id: 'null-prompt', usage_reported: { prompt_tokens: null, completion_tokens: 5, total_tokens: 8, source: 'upstream_reported' } },
    { call_id: 'null-completion', usage_reported: { prompt_tokens: 3, completion_tokens: null, total_tokens: 8, source: 'upstream_reported' } },
    { call_id: 'null-total', usage_reported: { prompt_tokens: 3, completion_tokens: 5, total_tokens: null, source: 'upstream_reported' } },
    { call_id: 'null-all', usage_reported: { prompt_tokens: null, completion_tokens: null, total_tokens: null, source: 'upstream_reported' } },
  ];
  for (const over of cases) {
    const posted = await ingest(book, [validRow(over)], key);
    assert.equal(posted.status, 200, posted.text);
  }
  const stored = readSidecarRecords(book.agent_id, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(stored.length, 4);
  for (let i = 0; i < cases.length; i += 1) {
    const expected = cases[i].usage_reported;
    const record = stored[i];
    const receipt = record.receipt;
    const claims = decodeJwsPayload(receipt.issuer_signature.jws);
    assert.strictEqual(record.row.usage_reported.prompt_tokens, expected.prompt_tokens);
    assert.strictEqual(record.row.usage_reported.completion_tokens, expected.completion_tokens);
    assert.strictEqual(record.row.usage_reported.total_tokens, expected.total_tokens);
    assert.equal(Boolean(receipt.usage) && typeof receipt.usage === 'object', true);
    assert.strictEqual(receipt.usage.prompt_tokens, expected.prompt_tokens);
    assert.strictEqual(receipt.usage.completion_tokens, expected.completion_tokens);
    assert.strictEqual(receipt.usage.total_tokens, expected.total_tokens);
    assert.equal(Object.prototype.hasOwnProperty.call(receipt.usage, 'prompt_tokens'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(receipt.usage, 'completion_tokens'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(receipt.usage, 'total_tokens'), true);
    assert.strictEqual(receipt.reported.usage_reported.prompt_tokens, expected.prompt_tokens);
    assert.strictEqual(receipt.reported.usage_reported.completion_tokens, expected.completion_tokens);
    assert.strictEqual(receipt.reported.usage_reported.total_tokens, expected.total_tokens);
    assert.strictEqual(claims.reported.usage_reported.prompt_tokens, expected.prompt_tokens);
    assert.strictEqual(claims.reported.usage_reported.completion_tokens, expected.completion_tokens);
    assert.strictEqual(claims.reported.usage_reported.total_tokens, expected.total_tokens);
    assert.equal(Object.prototype.hasOwnProperty.call(claims.reported.usage_reported, 'prompt_tokens'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(claims.reported.usage_reported, 'completion_tokens'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(claims.reported.usage_reported, 'total_tokens'), true);
    assert.equal(Boolean(claims.usage) && typeof claims.usage === 'object', true);
    assert.strictEqual(claims.usage.prompt_tokens, expected.prompt_tokens);
    assert.strictEqual(claims.usage.completion_tokens, expected.completion_tokens);
    assert.strictEqual(claims.usage.total_tokens, expected.total_tokens);
    assert.strictEqual(claims.usage.source, receipt.usage.source);
    const verified = await verifyReceiptEcdsaWithJwks(receipt, getJwks());
    assert.equal(verified.valid, true);
    if (expected.prompt_tokens === null) {
      const tampered = {
        ...receipt,
        reported: {
          ...receipt.reported,
          usage_reported: { ...receipt.reported.usage_reported, prompt_tokens: 0 },
        },
      };
      assert.strictEqual(tampered.reported.usage_reported.prompt_tokens, 0);
      assert.strictEqual(claims.reported.usage_reported.prompt_tokens, null);
      assert.notEqual(tampered.reported.usage_reported.prompt_tokens, claims.reported.usage_reported.prompt_tokens);
      const usageTampered = {
        ...receipt,
        usage: { ...receipt.usage, prompt_tokens: 0 },
      };
      assert.strictEqual(usageTampered.usage.prompt_tokens, 0);
      assert.strictEqual(claims.usage.prompt_tokens, null);
      assert.notEqual(usageTampered.usage.prompt_tokens, claims.usage.prompt_tokens);
    }
    if (expected.completion_tokens === null) {
      const tampered = {
        ...receipt,
        reported: {
          ...receipt.reported,
          usage_reported: { ...receipt.reported.usage_reported, completion_tokens: 0 },
        },
      };
      assert.notEqual(tampered.reported.usage_reported.completion_tokens, claims.reported.usage_reported.completion_tokens);
      const usageTampered = {
        ...receipt,
        usage: { ...receipt.usage, completion_tokens: 0 },
      };
      assert.notEqual(usageTampered.usage.completion_tokens, claims.usage.completion_tokens);
    }
    if (expected.total_tokens === null) {
      const tampered = {
        ...receipt,
        reported: {
          ...receipt.reported,
          usage_reported: { ...receipt.reported.usage_reported, total_tokens: 0 },
        },
      };
      assert.notEqual(tampered.reported.usage_reported.total_tokens, claims.reported.usage_reported.total_tokens);
      const usageTampered = {
        ...receipt,
        usage: { ...receipt.usage, total_tokens: 0 },
      };
      assert.notEqual(usageTampered.usage.total_tokens, claims.usage.total_tokens);
    }
  }

  const sidecarUnknown = usageOf({
    kind: 'sidecar',
    meta: { sidecarReceipt: true },
    usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null, source: 'upstream_reported' },
  });
  assert.strictEqual(sidecarUnknown.prompt_tokens, null);
  assert.strictEqual(sidecarUnknown.completion_tokens, null);
  assert.strictEqual(sidecarUnknown.total_tokens, null);
  assert.strictEqual(sidecarUnknown.source, 'upstream_reported');
  const paidUnknown = usageOf({
    kind: 'inference_request',
    usage: { prompt_tokens: null, completion_tokens: 1, total_tokens: 1, source: 'provider' },
  });
  assert.strictEqual(paidUnknown.prompt_tokens, 0);
  assert.strictEqual(paidUnknown.completion_tokens, 1);

  const signed = await canonicalSignedClaims({
    task_id: 'sidecar-null-usage',
    kind: 'sidecar',
    source: 'sidecar',
    evidence: 'sidecar_reported',
    reported: {
      call_id: 'sidecar-null-usage',
      usage_reported: { prompt_tokens: null, completion_tokens: null, total_tokens: null, source: 'upstream_reported' },
    },
    usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null, source: 'upstream_reported' },
    payment: { rail: 'reported', collected: false },
  });
  assert.strictEqual(signed.reported.usage_reported.prompt_tokens, null);
  assert.strictEqual(signed.reported.usage_reported.completion_tokens, null);
  assert.strictEqual(signed.reported.usage_reported.total_tokens, null);
  assert.strictEqual(signed.usage.prompt_tokens, null);
  assert.strictEqual(signed.usage.completion_tokens, null);
  assert.strictEqual(signed.usage.total_tokens, null);
  assert.strictEqual(signed.usage.source, 'upstream_reported');
  const signedSplit = await canonicalSignedClaims({
    task_id: 'sidecar-null-usage-split',
    kind: 'sidecar',
    source: 'sidecar',
    evidence: 'sidecar_reported',
    reported: {
      call_id: 'sidecar-null-usage-split',
      usage_reported: { prompt_tokens: 9, completion_tokens: 9, total_tokens: 9, source: 'upstream_reported' },
    },
    usage: { prompt_tokens: null, completion_tokens: 2, total_tokens: 2, source: 'upstream_reported' },
    payment: { rail: 'reported', collected: false },
  });
  assert.strictEqual(signedSplit.usage.prompt_tokens, null);
  assert.strictEqual(signedSplit.usage.completion_tokens, 2);
  assert.strictEqual(signedSplit.usage.total_tokens, 2);
  assert.strictEqual(signedSplit.reported.usage_reported.prompt_tokens, 9);
});

test('sidecar usageOf keeps unknown counts null and ignores non-integer values', () => {
  const unknownUsage = {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    source: 'upstream_reported',
  };
  const byReceipt = usageOf({
    meta: { sidecarReceipt: true },
    usage: unknownUsage,
  });
  assert.strictEqual(byReceipt.prompt_tokens, null);
  assert.strictEqual(byReceipt.completion_tokens, null);
  assert.strictEqual(byReceipt.total_tokens, null);
  assert.strictEqual(byReceipt.source, 'upstream_reported');

  const byKind = usageOf({
    kind: 'sidecar',
    usage: unknownUsage,
  });
  assert.strictEqual(byKind.prompt_tokens, null);
  assert.strictEqual(byKind.completion_tokens, null);
  assert.strictEqual(byKind.total_tokens, null);
  assert.strictEqual(byKind.source, 'upstream_reported');

  const unmarked = usageOf({
    kind: 'inference_request',
    usage: { prompt_tokens: null, completion_tokens: 1, total_tokens: 1, source: 'provider' },
  });
  assert.strictEqual(unmarked.prompt_tokens, 0);
  assert.strictEqual(unmarked.completion_tokens, 1);
  assert.strictEqual(unmarked.total_tokens, 1);

  const sidecarTask = { kind: 'sidecar', meta: { sidecarReceipt: true } };
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, '', false, '5', -1, 1.5]) {
    const counted = usageOf({
      ...sidecarTask,
      usage: {
        prompt_tokens: value,
        completion_tokens: value,
        total_tokens: value,
        source: 'upstream_reported',
      },
    });
    assert.strictEqual(counted.prompt_tokens, null, String(value));
    assert.strictEqual(counted.completion_tokens, null, String(value));
    assert.strictEqual(counted.total_tokens, null, String(value));
  }
  const zero = usageOf({
    ...sidecarTask,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, source: 'upstream_reported' },
  });
  assert.strictEqual(zero.prompt_tokens, 0);
  assert.strictEqual(zero.completion_tokens, 0);
  assert.strictEqual(zero.total_tokens, 0);
  const seven = usageOf({
    ...sidecarTask,
    usage: { prompt_tokens: 7, completion_tokens: 7, total_tokens: 7, source: 'upstream_reported' },
  });
  assert.strictEqual(seven.prompt_tokens, 7);
  assert.strictEqual(seven.completion_tokens, 7);
  assert.strictEqual(seven.total_tokens, 7);

  const missingPrompt = usageOf({
    ...sidecarTask,
    usage: { completion_tokens: 5, total_tokens: 8, source: 'upstream_reported' },
  });
  assert.strictEqual(missingPrompt.prompt_tokens, null);
  assert.strictEqual(missingPrompt.completion_tokens, 5);
  assert.strictEqual(missingPrompt.total_tokens, 8);
  const missingCompletion = usageOf({
    ...sidecarTask,
    usage: { prompt_tokens: 3, total_tokens: 8, source: 'upstream_reported' },
  });
  assert.strictEqual(missingCompletion.prompt_tokens, 3);
  assert.strictEqual(missingCompletion.completion_tokens, null);
  assert.strictEqual(missingCompletion.total_tokens, 8);
  const missingTotal = usageOf({
    ...sidecarTask,
    usage: { prompt_tokens: 3, completion_tokens: 5, source: 'upstream_reported' },
  });
  assert.strictEqual(missingTotal.prompt_tokens, 3);
  assert.strictEqual(missingTotal.completion_tokens, 5);
  assert.strictEqual(missingTotal.total_tokens, null);

  const negZero = usageOf({
    ...sidecarTask,
    usage: { prompt_tokens: -0, completion_tokens: -0, total_tokens: -0, source: 'upstream_reported' },
  });
  assert.equal(Object.is(negZero.prompt_tokens, 0), true);
  assert.equal(Object.is(negZero.completion_tokens, 0), true);
  assert.equal(Object.is(negZero.total_tokens, 0), true);
});

test('sidecar signed usage treats missing token keys as null', async () => {
  const signed = await canonicalSignedClaims({ kind: 'sidecar', usage: {} });
  assert.strictEqual(signed.usage.prompt_tokens, null);
  assert.strictEqual(signed.usage.completion_tokens, null);
  assert.strictEqual(signed.usage.total_tokens, null);
});

test('sidecar rows with unknown token counts stay out of book totals, caps, and stats', async () => {
  const book = newBook();
  const ledger = app.locals.__test.usageSettled;
  const at = new Date().toISOString();
  const paid = {
    task_id: `paid-null-${crypto.randomUUID()}`,
    payment_ref: `base:paid-null-${book.agent_id}`,
    agent_id: book.agent_id,
    collected: true,
    evidence: 'collected',
    rail: 'usdc',
    amount: '1000',
    collected_at: at,
    recorded_at: at,
    model: 'example/model',
    hub: 'mock',
  };
  ledger.entries.push(paid);
  ledger.byTask.set(paid.task_id, paid);

  const beforeBook = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: { session: book.session },
  });
  assert.equal(beforeBook.status, 200, beforeBook.text);
  const beforeStats = await http('GET', '/stats?format=json');
  const beforeSpent = ledger.sumCollectedByAgent(book.agent_id).toString();

  const key = (await mint(book)).body.sidecar_key;
  const posted = await ingest(book, [validRow({
    call_id: 'null-usage-totals',
    usage_reported: {
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
      source: 'upstream_reported',
    },
    cost_reported: { amount: '9.99', currency: 'USD' },
  })], key);
  assert.equal(posted.status, 200, posted.text);

  const afterBook = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: { session: book.session },
  });
  assert.equal(afterBook.status, 200, afterBook.text);
  assert.equal(afterBook.body.totals.usdc_sum, beforeBook.body.totals.usdc_sum);
  assert.equal(afterBook.body.totals.usdc_sum, '1000');
  assert.equal(afterBook.body.spent, beforeBook.body.spent);
  assert.equal(afterBook.body.entries.length, beforeBook.body.entries.length);
  assert.equal(afterBook.body.sidecar_rows.length, 1);
  assert.equal(afterBook.body.sidecar_rows[0].usage_reported.total_tokens, null);
  assert.equal(afterBook.body.totals_by_trust.reported_sidecar_total.tokens_reported.complete, false);
  assert.equal(afterBook.body.totals_by_trust.reported_sidecar_total.tokens_reported.total_tokens, null);
  assert.equal(ledger.sumCollectedByAgent(book.agent_id).toString(), beforeSpent);
  const afterStats = await http('GET', '/stats?format=json');
  assert.deepEqual(afterStats.body, beforeStats.body);

  const sidecarEntry = {
    evidence: 'sidecar_reported',
    source: 'sidecar',
    rail: 'reported',
    collected: false,
    amount: '999999',
    usage_reported: { prompt_tokens: null, completion_tokens: null, total_tokens: null },
  };
  assert.equal(entryQualifiesForTotals(sidecarEntry), false);
  assert.equal(entryQualifiesForCap(sidecarEntry), false);
  const mixed = totalsOf([paid, sidecarEntry]);
  assert.equal(mixed.usdc_sum, '1000');
  assert.equal(mixed.count, 1);
});

