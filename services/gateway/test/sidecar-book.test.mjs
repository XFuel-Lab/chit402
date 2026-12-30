/**
 * Owner book read of reported sidecar rows. Flag default OFF.
 * Exports, public receipts, MCP, and payment totals stay unchanged.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-book-'));
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.AGENTS_DIR = path.join(tmp, 'agents');
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.M2M_RATE_MAX_HITS = '100000';
process.env.RECEIPT_SIGNING_SECRET = 'test-sidecar-book-secret';
process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
process.env.CHIT_SIDECAR_PILOT_FREE = 'true';
process.env.CHIT_MCP_HTTP_ENABLED = 'true';
delete process.env.CHIT_MPP_ADAPTER_ENABLED;

const { testIssuerKey } = await import('./helpers/test-issuer-keys.mjs');
const BOOT_ISSUER = testIssuerKey(1);
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_PRIVATE_KEY = BOOT_ISSUER.env;
process.env.ISSUER_KID = BOOT_ISSUER.kid;
process.env.ISSUER_KEY_NOT_BEFORE = '2026-09-04T08:52:05Z';

const { createApp } = await import('../src/server.js');
const { sidecarRowsEnabled } = await import('../src/x402-flags.js');
const {
  sidecarStoreOpenCount,
  resetSidecarStoreOpenCount,
  sidecarRowsFile,
} = await import('../src/sidecar-rows-store.js');
const {
  addDecimalStrings,
  attachSidecarBookFields,
  projectSidecarBookRow,
  sidecarTrustTotals,
} = await import('../src/sidecar-rows-book.js');
const { totalsByTrust } = await import('../../../packages/mcp/shared/book-read.mjs');
const logger = (await import('../src/logger.js')).default;

const FLAG = 'CHIT_SIDECAR_ROWS_ENABLED';
const DIGEST = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const SECRET_SALT_MARK = 'salt-should-never-leave-store';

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
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

beforeEach(() => {
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
  process.env.CHIT_SIDECAR_PILOT_FREE = 'true';
  delete process.env.CHIT_MPP_ADAPTER_ENABLED;
  resetSidecarStoreOpenCount();
});

function newBook() {
  return app.locals.__test.agentRegistry.allocate({ taskId: `sidecar-book-${crypto.randomUUID()}` });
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

async function mint(book) {
  return http('POST', `/v1/agents/${book.agent_id}/book/sidecar-key`, {
    body: { session: book.session },
  });
}

async function ingest(book, rows, key) {
  return http('POST', `/v1/agents/${book.agent_id}/book/sidecar`, {
    body: { rows },
    headers: { 'x-chit-sidecar-key': key },
  });
}

async function readBook(book, body = {}) {
  return http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: { session: book.session, ...body },
  });
}

function pushPaid(book, over = {}) {
  const at = over.collected_at || new Date().toISOString();
  const taskId = over.task_id || `paid-${crypto.randomUUID()}`;
  const row = {
    task_id: taskId,
    payment_ref: `base:${taskId}`,
    agent_id: book.agent_id,
    collected: true,
    evidence: 'collected',
    rail: 'usdc',
    amount: '1000',
    collected_at: at,
    recorded_at: at,
    model: 'example/model',
    hub: 'mock',
    ...over,
  };
  const ledger = app.locals.__test.usageSettled;
  ledger.entries.push(row);
  ledger.byTask.set(row.task_id, row);
  return row;
}

function storeFile(agentId) {
  return sidecarRowsFile(agentId, { ledgerDir: process.env.AGENTS_DIR });
}

function assertNoSecrets(text) {
  assert.equal(text.includes(DIGEST), false);
  assert.equal(text.includes(DIGEST_B), false);
  assert.equal(text.includes('request_digest'), false);
  assert.equal(text.includes('response_bytes_digest'), false);
  assert.equal(text.includes('request_digest_salted'), false);
  assert.equal(text.includes('sidecar_key'), false);
  assert.equal(text.includes('key_hash'), false);
  assert.equal(text.includes(SECRET_SALT_MARK), false);
  assert.equal(text.includes('"prompt"'), false);
  assert.equal(text.includes('"messages"'), false);
}

test('gateway boots for sidecar book reads', () => {
  assert.equal(bootError, null, bootError && bootError.stack);
  assert.ok(base);
});

test('owner sees a submitted sidecar row on the book read', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  const posted = await ingest(book, [validRow({
    cost_reported: { amount: '1.25', currency: 'USD' },
  })], key);
  assert.equal(posted.status, 200, posted.text);
  const receiptId = posted.body.receipts[0].receipt_id;

  const read = await readBook(book);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.body.entries.length, 0);
  assert.equal(read.body.sidecar_rows.length, 1);
  const row = read.body.sidecar_rows[0];
  assert.equal(row.receipt_id, receiptId);
  assert.equal(row.trust_tier, 'reported_unverified');
  assert.equal(row.label, 'Recorded by your sidecar (reported)');
  assert.equal(row.requested_model, 'example/model');
  assert.equal(row.usage_reported.total_tokens, 8);
  assert.equal(row.cost_reported.amount, '1.25');
  assert.equal(row.upstream_origin, 'https://api.example.com');
  assert.equal(read.body.totals.usdc_sum, '0');
  assert.equal(read.body.totals_by_trust.signed_x402_total.usdc_atomic, '0');
  assert.equal(read.body.totals_by_trust.reported_sidecar_total.count, 1);
  assert.equal(read.body.totals_by_trust.reported_sidecar_total.tokens_reported.total_tokens, 8);
  assert.equal(read.body.totals_by_trust.reported_sidecar_total.tokens_reported.complete, true);
  assert.equal(read.body.totals_by_trust.reported_sidecar_total.cost_reported_by_currency.USD, '1.25');
  assertNoSecrets(read.text);
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'receipt'), false);
});

test('another agent, no session, demo key, and sidecar key cannot read the rows', async () => {
  const book = newBook();
  const other = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [validRow()], key)).status, 200);

  const stranger = await readBook(other);
  assert.equal(stranger.status, 200, stranger.text);
  assert.equal('sidecar_rows' in stranger.body, true);
  assert.deepEqual(stranger.body.sidecar_rows, []);
  assert.equal(stranger.text.includes('example/model'), false);

  const crossed = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: { session: other.session },
  });
  assert.equal(crossed.status, 403);
  assert.equal(crossed.text.includes('sidecar_rows'), false);

  const anon = await http('POST', `/v1/agents/${book.agent_id}/book`, { body: {} });
  assert.equal(anon.status, 401);
  assert.equal((anon.text || '').includes('sidecar_rows'), false);

  const demo = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: {},
    headers: { 'x-api-key': 'chit402-demo' },
  });
  assert.equal(demo.status, 401);
  assert.equal((demo.text || '').includes('sidecar_rows'), false);

  const writeOnly = await http('POST', `/v1/agents/${book.agent_id}/book`, {
    body: {},
    headers: { 'x-chit-sidecar-key': key },
  });
  assert.equal(writeOnly.status, 401);
  assert.equal((writeOnly.text || '').includes('example/model'), false);
});

test('exports, public receipts, health, stats, and MCP omit sidecar rows', async () => {
  const book = newBook();
  pushPaid(book);
  const key = (await mint(book)).body.sidecar_key;
  const posted = await ingest(book, [validRow({ call_id: 'public-omit' })], key);
  assert.equal(posted.status, 200, posted.text);
  const receiptId = posted.body.receipts[0].receipt_id;

  const exported = await http('GET', `/v1/agents/${book.agent_id}/book/export?format=json`, {
    headers: { 'x-xfuel-session': book.session },
  });
  assert.equal(exported.status, 200, exported.text);
  assert.equal('sidecar_rows' in exported.body, false);
  assert.equal(exported.text.includes(receiptId), false);
  assert.equal(exported.text.includes('sidecar_reported'), false);

  const exportedPost = await http('POST', `/v1/agents/${book.agent_id}/book/export`, {
    body: { session: book.session, format: 'json' },
  });
  assert.equal(exportedPost.status, 200, exportedPost.text);
  assert.equal('sidecar_rows' in exportedPost.body, false);

  const csv = await http('GET', `/v1/agents/${book.agent_id}/book/export?format=csv`, {
    headers: { 'x-xfuel-session': book.session },
  });
  assert.equal(csv.status, 200, csv.text);
  assert.equal(csv.text.includes('sidecar'), false);
  assert.equal(csv.text.includes(receiptId), false);

  const receipt = await http('GET', `/receipt/${receiptId}?format=json`);
  assert.notEqual(receipt.status, 200);
  assert.equal((receipt.text || '').includes('example/model'), false);
  assert.equal((receipt.text || '').includes('sidecar_reported'), false);
  assert.equal((receipt.text || '').includes(DIGEST), false);

  const health = await http('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.text.toLowerCase().includes('sidecar'), false);

  const stats = await http('GET', '/stats?format=json');
  assert.equal(stats.status, 200);
  assert.equal(stats.text.includes(receiptId), false);
  assert.equal(stats.text.includes('sidecar_reported'), false);

  const mcp = await http('POST', '/mcp', {
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_weekly_book',
        arguments: {
          agent_id: book.agent_id,
          from: '2026-12-01T00:00:00.000Z',
          to: '2026-12-31T00:00:00.000Z',
        },
      },
    },
    headers: {
      'x-xfuel-session': book.session,
      accept: 'application/json, text/event-stream',
    },
  });
  assert.equal(mcp.status, 200, mcp.text);
  assert.equal(mcp.text.includes('sidecar_rows'), false);
  assert.equal(mcp.text.includes(receiptId), false);
  assert.equal(mcp.text.includes('reported_sidecar_total'), false);
});

test('flag off leaves the book unchanged and does not open sidecar files', async () => {
  const book = newBook();
  pushPaid(book);
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [validRow()], key)).status, 200);

  const window = { from: '2026-01-01T00:00:00.000Z', to: '2099-01-01T00:00:00.000Z' };
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  resetSidecarStoreOpenCount();
  const off = await readBook(book, window);
  assert.equal(off.status, 200, off.text);
  assert.equal('sidecar_rows' in off.body, false);
  assert.equal('totals_by_trust' in off.body, false);
  assert.equal(sidecarStoreOpenCount(), 0);

  for (const value of ['TRUE', 'yes', 'on', 'true ', '2', '']) {
    process.env.CHIT_SIDECAR_ROWS_ENABLED = value;
    resetSidecarStoreOpenCount();
    const read = await readBook(book, window);
    assert.equal(read.status, 200, read.text);
    assert.equal('sidecar_rows' in read.body, false, value);
    assert.equal(sidecarStoreOpenCount(), 0, value);
    assert.equal(sidecarRowsEnabled({ [FLAG]: value }), false, value);
  }

  process.env.CHIT_SIDECAR_ROWS_ENABLED = '1';
  const on = await readBook(book, window);
  assert.equal(on.body.sidecar_rows.length, 1);
});

test('null usage stays distinct from zero in rows and totals', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({
      call_id: 'zero-usage',
      usage_reported: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        source: 'upstream_reported',
      },
    }),
    validRow({
      call_id: 'null-usage',
      usage_reported: {
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        source: 'upstream_reported',
      },
    }),
  ], key)).status, 200);

  const read = await readBook(book);
  const zero = read.body.sidecar_rows.find((row) => row.call_id === 'zero-usage');
  const unknown = read.body.sidecar_rows.find((row) => row.call_id === 'null-usage');
  assert.equal(zero.usage_reported.total_tokens, 0);
  assert.equal(unknown.usage_reported.total_tokens, null);
  const totals = read.body.totals_by_trust.reported_sidecar_total;
  assert.equal(totals.tokens_reported.complete, false);
  assert.equal(totals.tokens_reported.total_tokens, null);
  assert.notEqual(totals.tokens_reported.total_tokens, 0);
});

test('costs in multiple currencies stay separate and exact', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({ call_id: 'usd-a', cost_reported: { amount: '0.1', currency: 'USD' } }),
    validRow({ call_id: 'usd-b', cost_reported: { amount: '0.2', currency: 'USD' } }),
    validRow({ call_id: 'usdc-a', cost_reported: { amount: '1.000001', currency: 'USDC' } }),
    validRow({ call_id: 'eur-a', cost_reported: { amount: '2.50', currency: 'EUR' } }),
  ], key)).status, 200);

  const read = await readBook(book);
  const costs = read.body.totals_by_trust.reported_sidecar_total.cost_reported_by_currency;
  assert.equal(costs.USD, '0.3');
  assert.equal(costs.USDC, '1.000001');
  assert.equal(costs.EUR, '2.5');
  assert.equal(Object.keys(costs).sort().join(','), 'EUR,USD,USDC');
  assert.equal(addDecimalStrings('0.1', '0.2'), '0.3');
  assert.equal(0.1 + 0.2 === 0.3, false);
});

async function captureSidecarLogs(run) {
  const lines = [];
  const original = logger.warn.bind(logger);
  logger.warn = (...args) => {
    lines.push(JSON.stringify(args));
    return original(...args);
  };
  try {
    const result = await run();
    return { result, lines };
  } finally {
    logger.warn = original;
  }
}

function sidecarUnavailableLogs(lines) {
  return (Array.isArray(lines) ? lines : [])
    .filter((line) => String(line).includes('sidecar rows unavailable'));
}

async function assertFailSoftBook(book, file, expectedCode) {
  pushPaid(book);
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  const off = await readBook(book);
  assert.equal(off.status, 200, off.text);
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
  const captured = await captureSidecarLogs(() => readBook(book));
  const read = captured.result;
  assert.equal(read.status, 200, read.text);
  assert.equal(JSON.stringify(read.body.entries), JSON.stringify(off.body.entries));
  assert.equal(
    JSON.stringify(read.body.totals_by_trust ?? null),
    JSON.stringify(off.body.totals_by_trust ?? null),
  );
  assert.equal('sidecar_rows' in read.body, false);
  assert.equal(read.body.sidecar_status, 'unavailable');
  assert.equal('reported_sidecar_total' in (read.body.totals_by_trust || {}), false);
  const logs = sidecarUnavailableLogs(captured.lines);
  assert.equal(logs.length, 1, captured.lines.join('\n'));
  assert.equal(logs[0].includes(expectedCode), true, logs[0]);
  assert.equal(logs[0].includes(file), false, logs[0]);
  assert.equal(logs[0].includes('sidecar-rows'), false, logs[0]);
  assert.equal(logs[0].includes(path.basename(file)), false, logs[0]);
  assert.equal(read.text.includes(file), false);
}

test('time windows, limits, and a torn final line', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({
      call_id: 'old-call',
      started_at: '2026-12-01T03:00:00.000Z',
      finished_at: '2026-12-01T03:00:01.000Z',
    }),
    validRow({
      call_id: 'new-call',
      started_at: '2026-12-30T03:00:00.000Z',
      finished_at: '2026-12-30T03:00:01.000Z',
    }),
    validRow({
      call_id: 'newer-call',
      started_at: '2026-12-30T04:00:00.000Z',
      finished_at: '2026-12-30T04:00:01.000Z',
    }),
  ], key)).status, 200);

  const windowed = await readBook(book, {
    from: '2026-12-29T00:00:00.000Z',
    to: '2026-12-31T00:00:00.000Z',
  });
  assert.deepEqual(windowed.body.sidecar_rows.map((row) => row.call_id), ['new-call', 'newer-call']);

  const limited = await readBook(book, {
    from: '2026-12-29T00:00:00.000Z',
    to: '2026-12-31T00:00:00.000Z',
    limit: 1,
  });
  assert.equal(limited.body.sidecar_rows.length, 1);
  assert.equal(limited.body.sidecar_rows[0].call_id, 'newer-call');
  assert.equal(limited.body.totals_by_trust.reported_sidecar_total.count, 1);

  const file = storeFile(book.agent_id);
  fs.appendFileSync(file, '{"receipt_id":"torn"', 'utf8');
  const torn = await readBook(book, {
    from: '2026-12-29T00:00:00.000Z',
    to: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(torn.status, 200, torn.text);
  assert.equal(torn.body.sidecar_rows.length, 2);
});

test('a corrupt middle line fails soft and keeps the paid book', async () => {
  const mid = newBook();
  const midKey = (await mint(mid)).body.sidecar_key;
  assert.equal((await ingest(mid, [validRow({ call_id: 'keep-me' })], midKey)).status, 200);
  const midFile = storeFile(mid.agent_id);
  const midText = fs.readFileSync(midFile, 'utf8');
  fs.writeFileSync(midFile, `${midText}not-json\n{"receipt_id":"sidecar-x"}\n`, 'utf8');
  await assertFailSoftBook(mid, midFile, 'sidecar_corrupt');
  const read = await readBook(mid);
  assert.equal(read.text.includes('not-json'), false);
  assert.equal(read.text.includes('keep-me'), false);
});

test('an unreadable sidecar file fails soft and keeps the paid book', async (t) => {
  if (process.platform === 'win32') {
    t.skip('chmod 000 is not reliable on Windows');
    return;
  }
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [validRow({ call_id: 'locked-row' })], key)).status, 200);
  const file = storeFile(book.agent_id);
  fs.chmodSync(file, 0o000);
  let denied = false;
  try {
    fs.readFileSync(file);
  } catch (err) {
    denied = err.code === 'EACCES' || err.code === 'EPERM';
  }
  if (!denied) {
    fs.chmodSync(file, 0o600);
    t.skip('this process can still read a mode-000 file');
    return;
  }
  try {
    await assertFailSoftBook(book, file, 'EACCES');
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

test('trust labels stay the reported literals', () => {
  const projected = projectSidecarBookRow({
    receipt_id: 'sidecar-trust',
    stored_at: '2026-12-30T03:00:02.000Z',
    row: validRow(),
  });
  assert.equal(projected.evidence, 'sidecar_reported');
  assert.equal(projected.label, 'Recorded by your sidecar (reported)');
  assert.equal(projected.trust_tier, 'reported_unverified');
});

test('inclusive window edges keep a row exactly at from and exactly at to', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({
      call_id: 'edge-from',
      started_at: '2026-12-30T03:00:00.000Z',
      finished_at: '2026-12-30T03:00:00.000Z',
    }),
    validRow({
      call_id: 'edge-to',
      started_at: '2026-12-30T04:00:00.000Z',
      finished_at: '2026-12-30T04:00:00.000Z',
    }),
    validRow({
      call_id: 'before-from',
      started_at: '2026-12-30T02:59:59.000Z',
      finished_at: '2026-12-30T02:59:59.000Z',
    }),
  ], key)).status, 200);
  const read = await readBook(book, {
    from: '2026-12-30T03:00:00.000Z',
    to: '2026-12-30T04:00:00.000Z',
  });
  assert.deepEqual(read.body.sidecar_rows.map((row) => row.call_id), ['edge-from', 'edge-to']);
});

test('limit keeps the newest call when appends are out of order', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({
      call_id: 'newer-first',
      started_at: '2026-12-30T05:00:00.000Z',
      finished_at: '2026-12-30T05:00:01.000Z',
    }),
    validRow({
      call_id: 'older-second',
      started_at: '2026-12-30T04:00:00.000Z',
      finished_at: '2026-12-30T04:00:01.000Z',
    }),
  ], key)).status, 200);
  const limited = await readBook(book, { limit: 1 });
  assert.equal(limited.body.sidecar_rows.length, 1);
  assert.equal(limited.body.sidecar_rows[0].call_id, 'newer-first');
});

test('an unparseable from or to leaves that side unbounded', async () => {
  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({
      call_id: 'dated-row',
      started_at: '2026-12-30T03:00:00.000Z',
      finished_at: '2026-12-30T03:00:01.000Z',
    }),
  ], key)).status, 200);
  const file = storeFile(book.agent_id);
  const stored = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  stored.push({
    receipt_id: 'sidecar-undated',
    stored_at: 'not-a-date',
    agent_id: book.agent_id,
    row: {
      ...validRow({ call_id: 'undated-row' }),
      started_at: 'not-a-date',
      finished_at: 'not-a-date',
    },
  });
  fs.writeFileSync(file, `${stored.map((row) => JSON.stringify(row)).join('\n')}\n`);

  const badFrom = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { from: 'not-a-date' } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(badFrom.sidecar_rows.map((row) => row.call_id).sort(), ['dated-row', 'undated-row']);

  const badTo = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { to: 'also-bad' } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(badTo.sidecar_rows.map((row) => row.call_id).sort(), ['dated-row', 'undated-row']);
});

test('sidecar and MPP flags together keep both sets of totals', async () => {
  process.env.CHIT_MPP_ADAPTER_ENABLED = 'true';
  const book = newBook();
  pushPaid(book);
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [validRow({
    cost_reported: { amount: '4.00', currency: 'USD' },
  })], key)).status, 200);

  const submitted = await http('POST', `/v1/agents/${book.agent_id}/book/mpp`, {
    body: {
      session: book.session,
      reference: { type: 'psp_reference', issuer: 'stripe', value: 'pi_3NTESTVALUE0001' },
      amount: '250000',
    },
  });
  assert.equal(submitted.status, 200, submitted.text);

  const read = await readBook(book);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.body.sidecar_rows.length, 1);
  assert.equal(Array.isArray(read.body.mpp_rows), true);
  assert.equal(read.body.mpp_rows.length, 1);
  assert.equal(read.body.totals_by_trust.signed_x402_total.usdc_atomic, '1000');
  assert.equal(read.body.totals_by_trust.declared_psp_total.count, 1);
  assert.equal(read.body.totals_by_trust.reported_sidecar_total.count, 1);
  assert.equal(read.body.totals_by_trust.reported_sidecar_total.cost_reported_by_currency.USD, '4');
  delete process.env.CHIT_MPP_ADAPTER_ENABLED;
});

test('sidecar rows stay out of payment totals, caps, spent, and signed totals', async () => {
  const book = newBook();
  const paid = pushPaid(book);
  const before = await readBook(book);
  const beforeStats = await http('GET', '/stats?format=json');
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [validRow({
    cost_reported: { amount: '9.99', currency: 'USD' },
  })], key)).status, 200);
  const after = await readBook(book);
  assert.equal(after.body.totals.usdc_sum, before.body.totals.usdc_sum);
  assert.equal(after.body.totals.usdc_sum, '1000');
  assert.equal(after.body.spent, before.body.spent);
  assert.equal(after.body.cap, before.body.cap);
  assert.equal(after.body.remaining, before.body.remaining);
  assert.equal(after.body.entries.length, 1);
  assert.equal(after.body.entries[0].task_id, paid.task_id);
  assert.equal(after.body.sidecar_rows.length, 1);
  assert.equal(after.body.totals_by_trust.signed_x402_total.usdc_atomic, '1000');
  assert.equal(after.body.totals_by_trust.signed_x402_total.count, 1);
  const afterStats = await http('GET', '/stats?format=json');
  assert.deepEqual(afterStats.body, beforeStats.body);
  const board = await http('GET', '/v1/board/posts?format=json');
  assert.equal(board.status, 200, board.text);
  assert.equal(board.text.includes(after.body.sidecar_rows[0].receipt_id), false);
  assert.equal(board.text.includes('sidecar_reported'), false);
  const trust = totalsByTrust([
    { evidence: 'collected', collected: true, rail: 'usdc', amount: '1000' },
    { evidence: 'sidecar_reported', collected: false, rail: 'reported', amount: '999999' },
  ], false);
  assert.equal(trust.signed_x402_total.usdc_atomic, '1000');
});

test('projection helpers drop secrets and treat unknown tokens as incomplete', () => {
  const projected = projectSidecarBookRow({
    receipt_id: 'sidecar-abc',
    stored_at: '2026-12-30T03:00:02.000Z',
    agent_id: 7,
    row: {
      ...validRow(),
      request_digest: DIGEST,
      prompt: 'secret prompt',
    },
    receipt: { reported: { salt: SECRET_SALT_MARK } },
  });
  assert.equal(projected.receipt_id, 'sidecar-abc');
  assert.equal('request_digest' in projected, false);
  assert.equal('prompt' in projected, false);
  assert.equal(JSON.stringify(projected).includes(DIGEST), false);
  assert.equal(projectSidecarBookRow(null), null);

  const incomplete = sidecarTrustTotals([
    { usage_reported: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, cost_reported: { amount: '1.00', currency: 'USD' } },
    { usage_reported: { prompt_tokens: null, completion_tokens: 1, total_tokens: 1 } },
  ]);
  assert.equal(incomplete.tokens_reported.prompt_tokens, null);
  assert.equal(incomplete.tokens_reported.complete, false);
  assert.equal(incomplete.cost_complete, false);
  const completionUnknown = sidecarTrustTotals([
    { usage_reported: { prompt_tokens: 1, completion_tokens: null, total_tokens: 1 }, cost_reported: { amount: '1', currency: 'USD' } },
  ]);
  assert.equal(completionUnknown.tokens_reported.completion_tokens, null);
  assert.equal(completionUnknown.tokens_reported.prompt_tokens, 1);

  const zero = sidecarTrustTotals([
    { usage_reported: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, cost_reported: { amount: '0', currency: 'USD' } },
  ]);
  assert.equal(zero.tokens_reported.total_tokens, 0);
  assert.equal(zero.tokens_reported.complete, true);
  assert.equal(zero.cost_complete, true);
  const totalUnknown = sidecarTrustTotals([
    { usage_reported: { prompt_tokens: 1, completion_tokens: 1, total_tokens: null }, cost_reported: { amount: '1', currency: 'USD' } },
  ]);
  assert.equal(totalUnknown.tokens_reported.complete, false);
  assert.equal(totalUnknown.tokens_reported.total_tokens, null);
  assert.equal(totalUnknown.tokens_reported.prompt_tokens, 1);

  const body = { entries: [], limit: 50, coverage: { scope: { limit: 50 } } };
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  assert.equal(attachSidecarBookFields(1, body, { env: process.env, ledgerDir: process.env.AGENTS_DIR }), body);
});

test('projection helpers pin allowlist, decimals, windows, and incomplete totals', async () => {
  assert.equal(projectSidecarBookRow({ receipt_id: 'x' }), null);
  assert.equal(projectSidecarBookRow([]), null);
  const sparse = projectSidecarBookRow({
    receipt_id: '',
    stored_at: 12,
    row: {
      call_id: 'call-sparse',
      requested_model: '',
      response_model_reported: '',
      terminal: 'done',
      http_status: '200',
      finish_reason: '',
      usage_reported: { source: 'other' },
      cost_reported: { amount: '1.2.3', currency: 'USD' },
      upstream_origin: 'https://api.example.com',
      upstream_gen_id: '',
      started_at: '2026-12-30T03:00:00.000Z',
      finished_at: '',
    },
  });
  assert.equal(sparse.receipt_id, null);
  assert.equal(sparse.stored_at, null);
  assert.equal(sparse.requested_model, null);
  assert.equal(sparse.response_model_reported, null);
  assert.equal(sparse.http_status, null);
  assert.equal(sparse.finish_reason, null);
  assert.equal(sparse.usage_reported.prompt_tokens, null);
  assert.equal(sparse.usage_reported.completion_tokens, null);
  assert.equal(sparse.usage_reported.total_tokens, null);
  assert.equal(sparse.usage_reported.source, null);
  assert.equal(sparse.cost_reported, null);
  assert.equal(projectSidecarBookRow({
    receipt_id: 'sidecar-cost-shape',
    stored_at: '2026-12-30T03:00:02.000Z',
    row: { ...validRow(), cost_reported: '1.25 USD' },
  }).cost_reported, null);
  assert.equal(sparse.upstream_gen_id, null);
  assert.equal(sparse.finished_at, null);

  const badTokens = projectSidecarBookRow({
    receipt_id: 'sidecar-bad-tokens',
    stored_at: '2026-12-30T03:00:02.000Z',
    row: {
      ...validRow(),
      usage_reported: {
        prompt_tokens: -1,
        completion_tokens: 1.5,
        total_tokens: '8',
        source: 'upstream_reported',
      },
      cost_reported: { amount: '1.25', currency: 'usd' },
      response_model_reported: null,
      finish_reason: null,
      upstream_gen_id: null,
    },
  });
  assert.equal(badTokens.usage_reported.prompt_tokens, null);
  assert.equal(badTokens.usage_reported.completion_tokens, null);
  assert.equal(badTokens.usage_reported.total_tokens, null);
  assert.equal(badTokens.usage_reported.source, 'upstream_reported');
  assert.equal(badTokens.cost_reported, null);
  assert.equal(badTokens.response_model_reported, null);
  assert.equal(badTokens.finish_reason, null);
  assert.equal(badTokens.upstream_gen_id, null);

  assert.equal(addDecimalStrings('1', '2'), '3');
  assert.equal(addDecimalStrings('1.20', '0.03'), '1.23');
  assert.equal(addDecimalStrings('nope', '1'), null);
  assert.equal(addDecimalStrings('1', 'nope'), null);

  const empty = sidecarTrustTotals([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.tokens_reported.complete, true);
  assert.equal(empty.cost_complete, true);
  const mixed = sidecarTrustTotals([
    { usage_reported: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }, cost_reported: { amount: '1.5', currency: 'USD' } },
    { usage_reported: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 }, cost_reported: { amount: '2.50', currency: 'USD' } },
    { usage_reported: null, cost_reported: { amount: 'bad', currency: 'USD' } },
  ]);
  assert.equal(mixed.tokens_reported.complete, false);
  assert.equal(mixed.cost_reported_by_currency.USD, '4');
  assert.equal(mixed.cost_complete, false);
  const invalidToken = sidecarTrustTotals([
    { usage_reported: { prompt_tokens: -3, completion_tokens: 0, total_tokens: 0 }, cost_reported: { amount: '1', currency: 'USDC' } },
  ]);
  assert.equal(invalidToken.tokens_reported.prompt_tokens, null);
  assert.equal(invalidToken.tokens_reported.complete, false);

  const book = newBook();
  const key = (await mint(book)).body.sidecar_key;
  assert.equal((await ingest(book, [
    validRow({
      call_id: 'started-only',
      started_at: '2026-12-15T03:00:00.000Z',
      finished_at: '2026-12-15T03:00:01.000Z',
    }),
    validRow({
      call_id: 'in-window',
      started_at: '2026-12-30T03:00:00.000Z',
      finished_at: '2026-12-30T03:00:01.000Z',
    }),
  ], key)).status, 200);

  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'true';
  const collectedOnly = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { filters: { evidence: 'collected' } } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(collectedOnly.sidecar_rows, []);

  const reportedOnly = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { filters: { evidence: 'sidecar_reported' } } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(reportedOnly.sidecar_rows.length, 2);

  const intent = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { filters: { intent_id: 'intent-1' } } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(intent.sidecar_rows, []);

  const startedWindow = await readBook(book, {
    from: '2026-12-14T00:00:00.000Z',
    to: '2026-12-16T00:00:00.000Z',
  });
  assert.deepEqual(startedWindow.body.sidecar_rows.map((row) => row.call_id), ['started-only']);

  const fromOnly = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { from: '2026-12-29T00:00:00.000Z' } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(fromOnly.sidecar_rows.map((row) => row.call_id), ['in-window']);
  const toOnly = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { to: '2026-12-16T00:00:00.000Z' } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(toOnly.sidecar_rows.map((row) => row.call_id), ['started-only']);

  const file = storeFile(book.agent_id);
  const stored = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  stored[0].row.finished_at = 'not-a-date';
  stored[0].row.started_at = 'not-a-date';
  stored[0].stored_at = 'not-a-date';
  fs.writeFileSync(file, `${stored.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const datedOnly = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.deepEqual(datedOnly.sidecar_rows.map((row) => row.call_id), ['in-window']);

  const unbounded = attachSidecarBookFields(book.agent_id, { entries: [] }, {
    env: process.env,
    ledgerDir: process.env.AGENTS_DIR,
  });
  assert.equal(unbounded.sidecar_rows.length, 2);
  const wideLimit = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { limit: 50 } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(wideLimit.sidecar_rows.length, 2);
  const zeroLimit = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { limit: 0 } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(zeroLimit.sidecar_rows.length, 2);
  const limited = attachSidecarBookFields(book.agent_id, {
    entries: [],
    coverage: { scope: { limit: 1 } },
  }, { env: process.env, ledgerDir: process.env.AGENTS_DIR });
  assert.equal(limited.sidecar_rows.length, 1);
  assert.equal(limited.sidecar_rows[0].call_id, 'in-window');
  const envOnly = attachSidecarBookFields(book.agent_id, { entries: [] }, {
    ledgerDir: process.env.AGENTS_DIR,
  });
  assert.equal(envOnly.sidecar_rows.length, 2);
  const previousFlag = process.env.CHIT_SIDECAR_ROWS_ENABLED;
  process.env.CHIT_SIDECAR_ROWS_ENABLED = 'false';
  const optsOn = attachSidecarBookFields(book.agent_id, { entries: [] }, {
    env: { CHIT_SIDECAR_ROWS_ENABLED: 'true' },
    ledgerDir: process.env.AGENTS_DIR,
  });
  assert.equal(optsOn.sidecar_rows.length, 2);
  process.env.CHIT_SIDECAR_ROWS_ENABLED = previousFlag;
  assert.equal(attachSidecarBookFields(book.agent_id, null, { env: process.env }), null);
});
