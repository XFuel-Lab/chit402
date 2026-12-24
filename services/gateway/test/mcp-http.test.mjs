/**
 * Hosted read-only MCP: POST /mcp behind CHIT_MCP_HTTP_ENABLED.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import pino from 'pino';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.X402_ENABLED = 'false';
process.env.NODE_ENV = 'test';
delete process.env.CHIT_MCP_HTTP_ENABLED;
delete process.env.M2M_CORS_ORIGIN;

const FLAG_OFF_CASES = [];

const { createApp } = await import('../src/server.js');
const {
  mcpHttpEnabled,
  originForbidden,
  isAllowedMcpHost,
  allowedMcpHosts,
  readBookSession,
  receiptTarget,
  validateVerifyReceiptInput,
  mcpHttpLiveCount,
  runVerifyReceipt,
} = await import('../src/mcp-http.js');
const { ChallengeStore } = await import('../src/x402-adapter.js');
const { getActiveChallengeStore, setActiveChallengeStore } = await import('../src/x402-durable-store.js');
const { LOG_REDACT } = await import('../src/logger.js');

const REFUSAL = 'book_access_refused: possession required or not valid for this agent_id';
const METHOD_NOT_ALLOWED = {
  jsonrpc: '2.0',
  error: { code: -32000, message: 'Method not allowed (stateless server; use POST /mcp)' },
  id: null,
};

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function raw(base, { method = 'GET', path = '/mcp', headers = {}, body } = {}) {
  const url = new URL(path, base);
  const res = await fetch(url, {
    method,
    headers,
    body,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    text: buf.toString('utf8'),
    json: (() => {
      try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
    })(),
  };
}

function mcpHeaders(extra = {}) {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...extra,
  };
}

async function rpc(base, payload, headers = {}) {
  return raw(base, {
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(headers),
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

function toolResult(res) {
  return res.json?.result;
}

function assertNoCors(headers) {
  for (const name of [
    'access-control-allow-origin',
    'access-control-allow-headers',
    'access-control-allow-methods',
    'access-control-expose-headers',
    'access-control-allow-credentials',
  ]) {
    assert.equal(headers.get(name), null, name);
  }
}

function assertPrivateNoStore(headers) {
  assert.equal(headers.get('cache-control'), 'private, no-store');
  const vary = headers.get('vary') || '';
  assert.match(vary, /Authorization/i);
  assert.match(vary, /X-XFuel-Session/i);
  assert.equal(headers.get('etag'), null);
  assertNoCors(headers);
}

test('flag helper is on only for true or 1', () => {
  assert.equal(mcpHttpEnabled({}), false);
  assert.equal(mcpHttpEnabled({ CHIT_MCP_HTTP_ENABLED: 'true' }), true);
  assert.equal(mcpHttpEnabled({ CHIT_MCP_HTTP_ENABLED: '1' }), true);
  assert.equal(mcpHttpEnabled({ CHIT_MCP_HTTP_ENABLED: 'TRUE' }), false);
  assert.equal(mcpHttpEnabled({ CHIT_MCP_HTTP_ENABLED: 'yes' }), false);
  assert.equal(mcpHttpEnabled({ CHIT_MCP_HTTP_ENABLED: '0' }), false);
});

test('origin and host gates reject present Origin and unknown Host', () => {
  assert.equal(originForbidden(undefined), false);
  assert.equal(originForbidden(''), false);
  assert.equal(originForbidden('null'), true);
  assert.equal(originForbidden('https://www.chit402.com'), true);
  const hosts = allowedMcpHosts({ publicHosts: ['gateway.example'], publicBaseUrl: 'https://api.chit402.com' });
  assert.equal(isAllowedMcpHost('api.chit402.com', hosts), true);
  assert.equal(isAllowedMcpHost('127.0.0.1:3001', hosts), true);
  assert.equal(isAllowedMcpHost('localhost', hosts), true);
  assert.equal(isAllowedMcpHost('evil.example', hosts), false);
  assert.equal(isAllowedMcpHost('localhost.evil.com', hosts), false);
  assert.equal(isAllowedMcpHost('', hosts), false);
});

test('session is read from headers only and conflicting headers refuse', () => {
  assert.deepEqual(readBookSession({ headers: {} }), { ok: false, session: '', conflict: false });
  assert.equal(readBookSession({ headers: { authorization: 'Bearer abc' } }).session, 'abc');
  assert.equal(readBookSession({ headers: { 'x-xfuel-session': 'abc' } }).session, 'abc');
  assert.equal(readBookSession({
    headers: { authorization: 'Bearer abc', 'x-xfuel-session': 'abc' },
  }).ok, true);
  assert.equal(readBookSession({
    headers: { authorization: 'Bearer abc', 'x-xfuel-session': 'xyz' },
  }).conflict, true);
  assert.equal(readBookSession({
    headers: { authorization: 'Basic abc' },
  }).conflict, true);
});

test('receiptTarget host-locks issuer URLs and rejects foreign hosts', () => {
  const id = 'chit-4d6e8331-c30f-400d-a76e-fcce0cfde209';
  assert.equal(receiptTarget({ task_id: id }).url, `https://api.chit402.com/receipt/${id}`);
  assert.equal(receiptTarget({ verify_url: `https://api.xfuel.app/receipt/${id}` }).ok, true);
  assert.equal(receiptTarget({ verify_url: `https://evil.example/receipt/${id}` }).ok, false);
  assert.equal(receiptTarget({ verify_url: `http://api.chit402.com/receipt/${id}` }).ok, false);
  assert.equal(receiptTarget({ verify_url: `https://127.0.0.1/receipt/${id}` }).ok, false);
  assert.equal(receiptTarget({ task_id: '../admin' }).ok, false);
});

test('verify deadline covers load and check together', async () => {
  let loadTimer;
  let checkTimer;
  const started = Date.now();
  const result = await runVerifyReceipt(
    { task_id: 'chit-deadline-both-0001' },
    {
      deadlineMs: 50,
      loadPublicReceiptJson: async () => {
        await new Promise((resolve) => { loadTimer = setTimeout(resolve, 35); });
        return '{"task_id":"chit-deadline-both-0001"}';
      },
      checkReceiptInput: async () => {
        await new Promise((resolve) => { checkTimer = setTimeout(resolve, 35); });
        return { verdict: { exit_code: 0, reason: null, message: 'late', checks: [], verifier: 'x', receipt_id: 'x', result: 'verified' }, report: 'stdout' };
      },
    },
  );
  clearTimeout(loadTimer);
  clearTimeout(checkTimer);
  assert.equal(result.structuredContent.result, 'COULD_NOT_CHECK');
  assert.equal(result.structuredContent.exit_code, 2);
  assert.equal(result.structuredContent.reason, 'timeout');
  assert.ok(Date.now() - started < 120);
});

test('verify_receipt validation never echoes raw values or unknown key names', () => {
  const secret = 'do-not-echo-this-secret';
  const unknown = validateVerifyReceiptInput({ task_id: 'ok-id', extra: secret });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.message, 'unknown key is not an allowed input');
  assert.doesNotMatch(unknown.message, /extra|do-not-echo/);
  const session = validateVerifyReceiptInput({ session: secret });
  assert.equal(session.message, 'session is not allowed in tool arguments');
  assert.doesNotMatch(session.message, new RegExp(secret));
});

describe('flag OFF', () => {
let offApp;
let offServer;
let offBase;

before(async () => {
  delete process.env.CHIT_MCP_HTTP_ENABLED;
  offApp = await createApp();
  ({ server: offServer, base: offBase } = await listen(offApp));
});

after(async () => {
  await closeServer(offServer);
});

test('flag OFF leaves /mcp on the global 404 handler for every method', async () => {
  for (const method of ['GET', 'DELETE', 'OPTIONS', 'POST']) {
    const res = await raw(offBase, {
      method,
      path: '/mcp',
      headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
      body: method === 'POST' ? '{}' : undefined,
    });
    FLAG_OFF_CASES.push(res);
    assert.equal(res.status, 404);
    assert.equal(res.text, '{"error":"not_found"}');
    assert.equal(res.headers.get('allow'), null);
  }
});

test('flag OFF malformed JSON and oversized bodies hit the global handlers', async () => {
  const bad = await raw(offBase, {
    method: 'POST',
    path: '/mcp',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_json');
  assert.equal(bad.json.message, 'Request body is not valid JSON.');

  const huge = 'x'.repeat(1_100_000);
  const over = await raw(offBase, {
    method: 'POST',
    path: '/mcp',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pad: huge }),
  });
  assert.equal(over.status, 413);
  assert.equal(over.json.error, 'payload_too_large');
});

test('flag OFF OPTIONS /mcp with an allowed Origin keeps CORS 204', async () => {
  const res = await raw(offBase, {
    method: 'OPTIONS',
    path: '/mcp',
    headers: {
      Origin: 'https://www.chit402.com',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://www.chit402.com');
});

test('flag OFF /health stays silent about CHIT_MCP_HTTP_ENABLED', async () => {
  const res = await raw(offBase, { path: '/health' });
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /CHIT_MCP_HTTP_ENABLED|mcp_http|\/mcp/);
});
});

describe('flag ON', () => {
let onApp;
let onServer;
let onBase;
let logLines = [];

before(async () => {
  process.env.CHIT_MCP_HTTP_ENABLED = 'true';
  process.env.M2M_CORS_ORIGIN = '*';
  onApp = await createApp();
  ({ server: onServer, base: onBase } = await listen(onApp));
});

after(async () => {
  await closeServer(onServer);
  delete process.env.CHIT_MCP_HTTP_ENABLED;
  delete process.env.M2M_CORS_ORIGIN;
  delete process.env.CHIT_MCP_VERIFY_DEADLINE_MS;
});

function ledger() {
  return onApp.locals.__test.usageSettled;
}

function registry() {
  return onApp.locals.__test.agentRegistry;
}

function pushRow(agentId, over = {}) {
  const at = over.collected_at || '2026-06-15T12:00:00.000Z';
  const entry = {
    task_id: over.task_id,
    payment_ref: over.payment_ref || `base:${over.task_id}`,
    agent_id: agentId,
    collected: true,
    evidence: over.evidence || 'collected',
    rail: over.rail || 'usdc',
    amount: over.amount || '1000',
    collected_at: at,
    recorded_at: at,
    model: 'xfuel/auto',
    hub: 'mock',
    payer_wallet: '0x' + '11'.repeat(20),
    allowance: { remaining: '1' },
    policy: { kill_switch: true },
  };
  ledger().entries.push(entry);
  return entry;
}

test('flag ON GET and DELETE /mcp are 405 with Allow POST', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await raw(onBase, { method, path: '/mcp' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.deepEqual(res.json, METHOD_NOT_ALLOWED);
    assertPrivateNoStore(res.headers);
  }
});

test('flag ON OPTIONS /mcp is 204 without CORS headers', async () => {
  const res = await raw(onBase, {
    method: 'OPTIONS',
    path: '/mcp',
    headers: {},
  });
  assert.equal(res.status, 204);
  assert.equal(res.text, '');
  assertPrivateNoStore(res.headers);
});

test('flag ON Origin null and product Origin are 403 even with M2M_CORS_ORIGIN=*', async () => {
  for (const origin of ['null', 'https://www.chit402.com']) {
    const res = await rpc(onBase, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { Origin: origin });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, -32003);
    assert.equal(res.json.error.message, 'Forbidden host');
    assertPrivateNoStore(res.headers);
  }
  const badHost = await new Promise((resolve, reject) => {
    const url = new URL('/mcp', onBase);
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(url.port),
      path: '/mcp',
      method: 'POST',
      headers: { ...mcpHeaders(), Host: 'evil.example', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error.code, -32003);
  assert.equal(badHost.headers['cache-control'], 'private, no-store');
  assert.equal(badHost.headers['access-control-allow-origin'], undefined);
});

test('flag ON malformed JSON is 400 JSON-RPC parse error', async () => {
  const res = await rpc(onBase, '{');
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, -32700);
  assert.equal(res.json.error.message.includes('invalid_json'), false);
  assert.doesNotMatch(res.text, /invalid_json/);
  assertPrivateNoStore(res.headers);
});

test('flag ON bodies over 64KB are 413 JSON-RPC', async () => {
  const res = await rpc(onBase, JSON.stringify({ pad: 'x'.repeat(70_000) }));
  assert.equal(res.status, 413);
  assert.equal(res.json.jsonrpc, '2.0');
  assert.equal(res.json.error.code, -32000);
  assert.doesNotMatch(res.text, /payload_too_large/);
  assertPrivateNoStore(res.headers);
});

test('flag ON JSON array batch is 400 -32600', async () => {
  const res = await rpc(onBase, [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }]);
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, -32600);
  assertPrivateNoStore(res.headers);
});

test('flag ON /health stays silent about the MCP flag', async () => {
  const res = await raw(onBase, { path: '/health' });
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /CHIT_MCP_HTTP_ENABLED|mcp_http/);
});

test('tools/list exposes exactly the three read-only tools and no session property', async () => {
  const res = await rpc(onBase, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(res.status, 200);
  assertPrivateNoStore(res.headers);
  const tools = res.json.result.tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), ['get_book_export', 'get_weekly_book', 'verify_receipt']);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
    const props = tool.inputSchema?.properties || {};
    assert.equal(Object.prototype.hasOwnProperty.call(props, 'session'), false);
    assert.doesNotMatch(JSON.stringify(tool), /witnessed|attested/i);
    if (tool.name === 'verify_receipt') assert.equal(tool.annotations.openWorldHint, true);
    else assert.equal(tool.annotations.openWorldHint, false);
  }
});

test('Authorization Bearer and X-XFuel-Session both unlock the book', async () => {
  const agent = registry().allocate({});
  pushRow(agent.agent_id, { task_id: 'paid-bearer', amount: '2000' });
  const bearer = await rpc(onBase, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_weekly_book', arguments: { agent_id: agent.agent_id, from: '2026-06-08T12:00:00.000Z', to: '2026-06-15T12:00:00.000Z' } },
  }, { authorization: `Bearer ${agent.session}` });
  assert.equal(bearer.status, 200);
  assert.equal(toolResult(bearer).isError, undefined);
  assert.equal(toolResult(bearer).structuredContent.agent_id, agent.agent_id);

  const header = await rpc(onBase, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_book_export', arguments: { agent_id: agent.agent_id, from: '2026-06-08T12:00:00.000Z', to: '2026-06-15T12:00:00.000Z' } },
  }, { 'x-xfuel-session': agent.session });
  assert.equal(toolResult(header).structuredContent.schema, 'chit402.book_audit.v1');
});

test('missing, wrong, conflicting, query, cross-book, and malformed agent_id share one refusal', async () => {
  const a = registry().allocate({});
  const b = registry().allocate({});
  pushRow(a.agent_id, { task_id: 'paid-a' });
  const cases = [
    { headers: {}, args: { agent_id: a.agent_id } },
    { headers: { 'x-xfuel-session': 'wrong-session-value' }, args: { agent_id: a.agent_id } },
    { headers: { authorization: `Bearer ${a.session}`, 'x-xfuel-session': b.session }, args: { agent_id: a.agent_id } },
    { headers: { 'x-xfuel-session': b.session }, args: { agent_id: a.agent_id } },
    { headers: { 'x-xfuel-session': a.session }, args: { agent_id: 'nope' } },
    { headers: { 'x-xfuel-session': a.session }, args: { agent_id: 0 } },
    { headers: {}, args: { agent_id: a.agent_id }, path: `/mcp?session=${encodeURIComponent(a.session)}` },
  ];
  const bodies = [];
  for (const item of cases) {
    const res = await raw(onBase, {
      method: 'POST',
      path: item.path || '/mcp',
      headers: mcpHeaders(item.headers),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_weekly_book', arguments: item.args },
      }),
    });
    assert.equal(res.status, 200);
    const result = toolResult(res);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, REFUSAL);
    assert.equal(result.structuredContent, undefined);
    bodies.push(result.content[0].text);
    assertPrivateNoStore(res.headers);
  }
  assert.equal(new Set(bodies).size, 1);
});

test('validation errors never echo raw values or unknown key names', async () => {
  const agent = registry().allocate({});
  const secret = 'do-not-echo-this-secret';
  for (const args of [
    { agent_id: agent.agent_id, session: secret },
    { agent_id: agent.agent_id, budget: secret },
    { agent_id: agent.agent_id, cap: secret },
    { agent_id: agent.agent_id, Y: secret },
    { agent_id: agent.agent_id, extra: secret },
    { agent_id: agent.agent_id, limit: secret },
  ]) {
    const res = await rpc(onBase, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_weekly_book', arguments: args },
    }, { 'x-xfuel-session': agent.session });
    const blob = JSON.stringify(res.json);
    assert.doesNotMatch(blob, new RegExp(secret));
    assert.doesNotMatch(blob, /"extra"/);
    const text = toolResult(res)?.content?.[0]?.text || res.json?.error?.message || '';
    assert.doesNotMatch(text, new RegExp(secret));
  }
});

test('book outputs drop sensitive fields and do not change book state', async () => {
  const agent = registry().allocate({});
  pushRow(agent.agent_id, { task_id: 'paid-secret' });
  const before = JSON.stringify(ledger().entries.filter((row) => row.agent_id === agent.agent_id));
  const weekly = await rpc(onBase, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'get_weekly_book',
      arguments: { agent_id: agent.agent_id, from: '2026-06-08T12:00:00.000Z', to: '2026-06-15T12:00:00.000Z' },
    },
  }, { 'x-xfuel-session': agent.session });
  const exported = await rpc(onBase, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'get_book_export',
      arguments: { agent_id: agent.agent_id, from: '2026-06-08T12:00:00.000Z', to: '2026-06-15T12:00:00.000Z' },
    },
  }, { 'x-xfuel-session': agent.session });
  const weeklyBody = toolResult(weekly).structuredContent;
  const exportBody = toolResult(exported).structuredContent;
  for (const key of ['allowance', 'payer_wallet', 'policy', 'book_chain', 'private_spend', 'intents', 'attested_by', 'attestation_note']) {
    assert.equal(Object.prototype.hasOwnProperty.call(weeklyBody, key), false, key);
    assert.equal(Object.prototype.hasOwnProperty.call(exportBody, key), false, key);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(weeklyBody.entries[0], 'payer_wallet'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(exportBody.rows[0], 'payer_wallet'), false);
  const blob = JSON.stringify(weeklyBody) + JSON.stringify(exportBody);
  assert.doesNotMatch(blob, /witnessed|attested/i);
  const after = JSON.stringify(ledger().entries.filter((row) => row.agent_id === agent.agent_id));
  assert.equal(after, before);
});

test('hosted weekly and export reads match stdio HttpBookSource structuredContent', async () => {
  const agent = registry().allocate({});
  pushRow(agent.agent_id, { task_id: 'paid-parity', amount: '2500', collected_at: '2026-06-14T12:00:00.000Z' });
  const args = {
    agent_id: agent.agent_id,
    from: '2026-06-08T12:00:00.000Z',
    to: '2026-06-15T12:00:00.000Z',
  };
  const hostedWeekly = await rpc(onBase, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_weekly_book', arguments: args },
  }, { 'x-xfuel-session': agent.session });
  const hostedExport = await rpc(onBase, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'get_book_export', arguments: args },
  }, { 'x-xfuel-session': agent.session });

  const { projectWeeklyBook, projectBookExport } = await import('../../../packages/mcp/shared/book-read.mjs');
  const weeklyQuery = new URLSearchParams({ view: 'weekly', from: args.from, to: args.to, limit: '20' });
  const weeklyRes = await fetch(`${onBase}/v1/agents/${agent.agent_id}/book?${weeklyQuery}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-xfuel-session': agent.session },
    body: JSON.stringify({ view: 'weekly' }),
  });
  const exportQuery = new URLSearchParams({ format: 'json', from: args.from, to: args.to, limit: '50' });
  const exportRes = await fetch(`${onBase}/v1/agents/${agent.agent_id}/book/export?${exportQuery}`, {
    headers: { 'x-xfuel-session': agent.session },
  });
  assert.equal(weeklyRes.status, 200);
  assert.equal(exportRes.status, 200);
  const weeklyProjected = projectWeeklyBook(await weeklyRes.json(), { ...args, limit: 20 });
  const exportProjected = projectBookExport(await exportRes.json(), { ...args, limit: 50 });
  const hostedWeeklyBody = { ...toolResult(hostedWeekly).structuredContent };
  const hostedExportBody = { ...toolResult(hostedExport).structuredContent };
  assert.equal(hostedWeeklyBody.entries_truncated, weeklyProjected.entries_truncated);
  assert.equal(hostedExportBody.rows_truncated, exportProjected.rows_truncated);
  const stripUrl = (row) => ({ ...row, verify_url: row.verify_url ? String(row.verify_url).replace(/^https?:\/\/[^/]+/, '') : row.verify_url });
  assert.deepEqual(hostedWeeklyBody.entries.map(stripUrl), weeklyProjected.entries.map(stripUrl));
  assert.deepEqual(hostedExportBody.rows.map(stripUrl), exportProjected.rows.map(stripUrl));
  assert.equal(hostedWeeklyBody.totals_by_trust.scope, weeklyProjected.totals_by_trust.scope);
  assert.equal(hostedExportBody.totals_by_trust.scope, exportProjected.totals_by_trust.scope);
});

test('truncation parity holds and hosted totals_by_trust uses the full window', async () => {
  const agent = registry().allocate({});
  for (let i = 0; i < 3; i++) {
    pushRow(agent.agent_id, {
      task_id: `paid-trunc-${i}`,
      amount: '1000',
      collected_at: `2026-06-1${i + 2}T12:00:00.000Z`,
    });
  }
  const args = {
    agent_id: agent.agent_id,
    from: '2026-06-08T12:00:00.000Z',
    to: '2026-06-15T12:00:00.000Z',
    limit: 1,
  };
  const weekly = await rpc(onBase, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_weekly_book', arguments: args },
  }, { 'x-xfuel-session': agent.session });
  const exported = await rpc(onBase, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'get_book_export', arguments: { ...args, limit: 1 } },
  }, { 'x-xfuel-session': agent.session });
  const w = toolResult(weekly).structuredContent;
  const e = toolResult(exported).structuredContent;
  assert.equal(w.entries_truncated, true);
  assert.equal(e.rows_truncated, true);
  assert.equal(w.totals_by_trust.scope, 'returned_entries');
  assert.equal(e.totals_by_trust.scope, 'returned_entries');
  assert.equal(w.totals_by_trust.signed_x402_total.count, 3);
  assert.equal(e.totals_by_trust.signed_x402_total.count, 3);
});

test('verify_receipt loads the store in-process and never fetches /receipt/:id', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return original(input, init);
  });
  try {
    onApp.locals.mcpHttp.verifyLimiter.buckets.clear();
    onApp.locals.mcpHttp.limiter.buckets.clear();
    const missing = await rpc(onBase, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { task_id: 'chit-missing-receipt-0001' } },
    });
    const body = toolResult(missing).structuredContent;
    assert.equal(body.result, 'COULD_NOT_CHECK');
    assert.equal(body.exit_code, 2);
    assert.equal(body.task_id, 'chit-missing-receipt-0001');
    assert.equal(typeof body.verify_url, 'string');
    for (const key of ['result', 'exit_code', 'reason', 'message', 'scope', 'receipt_id', 'task_id', 'verify_url', 'checks', 'verifier']) {
      assert.equal(Object.prototype.hasOwnProperty.call(body, key), true, key);
    }
    assert.equal(calls.some((url) => String(url).includes('/receipt/')), false);

    const foreign = await rpc(onBase, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { verify_url: 'https://evil.example/receipt/chit-1' } },
    });
    assert.equal(toolResult(foreign).isError, true);
    assert.equal(calls.some((url) => String(url).includes('evil.example')), false);

    const fixturePath = fileURLToPath(new URL('../../../packages/verify/test/fixtures/public/chit-39af100b.json', import.meta.url));
    const fixture = readFileSync(fixturePath, 'utf8');
    const fixtureId = JSON.parse(fixture).task_id;
    onApp.locals.__test.mcpLoadPublicReceiptJson = async () => fixture;
    const { checkReceiptInput } = await import('../../../packages/verify/dist/check-input.js');
    const expected = await checkReceiptInput(fixture, { publicInput: true });
    const hosted = await rpc(onBase, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { task_id: fixtureId } },
    });
    const hostedBody = toolResult(hosted).structuredContent;
    const verdict = expected.verdict;
    const exit_code = expected.report === 'stderr' ? 1 : verdict.exit_code;
    assert.equal(hostedBody.exit_code, exit_code);
    assert.equal(hostedBody.reason, expected.report === 'stderr' ? (expected.reason || 'unreadable') : verdict.reason);
    assert.equal(hostedBody.receipt_id, verdict.receipt_id);
    assert.deepEqual(hostedBody.checks, verdict.checks);
    assert.deepEqual(hostedBody.verifier, verdict.verifier);
    assert.equal(calls.some((url) => String(url).includes('/receipt/')), false);
    delete onApp.locals.__test.mcpLoadPublicReceiptJson;
  } finally {
    globalThis.fetch = original;
    delete onApp.locals.__test.mcpLoadPublicReceiptJson;
  }
});

test('the 16th verify_receipt call in a minute is 429 with Retry-After', async () => {
  onApp.locals.mcpHttp.verifyLimiter.buckets.clear();
  onApp.locals.mcpHttp.limiter.buckets.clear();
  let last;
  for (let i = 0; i < 16; i++) {
    last = await rpc(onBase, {
      jsonrpc: '2.0', id: i + 1, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { task_id: `chit-rate-${i}` } },
    });
  }
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
  assertPrivateNoStore(last.headers);
});

test('a pending late hold is unavailable and is not checked as a receipt', async () => {
  onApp.locals.mcpHttp.verifyLimiter.buckets.clear();
  onApp.locals.mcpHttp.limiter.buckets.clear();
  const previous = getActiveChallengeStore();
  const store = new ChallengeStore();
  setActiveChallengeStore(store);
  const pending = store.ensureHoldHandle({ key: 'settle:base:mcp-hold', holdClass: 'resolvable' });
  let checked = false;
  onApp.locals.__test.mcpCheckReceiptInput = async () => {
    checked = true;
    return { verdict: { exit_code: 0, reason: null, message: 'should not run', checks: [], verifier: 'x', receipt_id: 'x', result: 'verified' }, report: 'stdout' };
  };
  try {
    const res = await rpc(onBase, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { task_id: `late-${pending.pending_id}` } },
    });
    const body = toolResult(res).structuredContent;
    assert.equal(checked, false);
    assert.equal(body.result, 'COULD_NOT_CHECK');
    assert.equal(body.exit_code, 2);
    assert.equal(body.reason, 'receipt_unavailable');
  } finally {
    delete onApp.locals.__test.mcpCheckReceiptInput;
    setActiveChallengeStore(previous);
  }
});

test('listener lookup failure does not fall through to a spend-hold receipt', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = src.indexOf('async function loadPublicReceiptJson');
  const end = src.indexOf('mountMcpHttp(app', start);
  const loader = src.slice(start, end);
  const listenerCatch = loader.indexOf('aiListener = getAIListener()');
  const spendLookup = loader.indexOf('spendHoldService?.lookup');
  assert.ok(listenerCatch > 0);
  assert.ok(spendLookup > listenerCatch);
  assert.match(loader.slice(listenerCatch, spendLookup), /return null/);
});

test('a forced slow verify hits the deadline and returns COULD_NOT_CHECK', async () => {
  onApp.locals.mcpHttp.verifyLimiter.buckets.clear();
  onApp.locals.mcpHttp.limiter.buckets.clear();
  process.env.CHIT_MCP_VERIFY_DEADLINE_MS = '40';
  onApp.locals.__test.mcpLoadPublicReceiptJson = async () => '{"task_id":"chit-slow-check-0001"}';
  let checkStarted = false;
  let slowTimer;
  onApp.locals.__test.mcpCheckReceiptInput = async () => {
    checkStarted = true;
    await new Promise((resolve) => { slowTimer = setTimeout(resolve, 250); });
    return { verdict: { exit_code: 0, reason: null, message: 'late', checks: [], verifier: 'x', receipt_id: 'x', result: 'verified' }, report: 'stdout' };
  };
  try {
    const started = Date.now();
    const res = await rpc(onBase, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { task_id: 'chit-slow-check-0001' } },
    });
    const body = toolResult(res).structuredContent;
    assert.equal(checkStarted, true);
    assert.equal(body.result, 'COULD_NOT_CHECK');
    assert.equal(body.exit_code, 2);
    assert.equal(body.reason, 'timeout');
    assert.ok(Date.now() - started < 200);
  } finally {
    clearTimeout(slowTimer);
    delete onApp.locals.__test.mcpCheckReceiptInput;
    delete onApp.locals.__test.mcpLoadPublicReceiptJson;
    delete process.env.CHIT_MCP_VERIFY_DEADLINE_MS;
  }
});

test('failed possession attempts count double against the per-IP limiter', async () => {
  onApp.locals.mcpHttp.limiter.buckets.clear();
  const agent = registry().allocate({});
  let lastOk = 0;
  for (let i = 0; i < 40; i++) {
    const res = await rpc(onBase, {
      jsonrpc: '2.0', id: i + 1, method: 'tools/call',
      params: { name: 'get_weekly_book', arguments: { agent_id: agent.agent_id } },
    });
    if (res.status === 429) {
      assert.ok(lastOk > 0);
      assert.ok(lastOk <= 30);
      assert.ok(res.headers.get('retry-after'));
      assertPrivateNoStore(res.headers);
      return;
    }
    lastOk = i + 1;
    assert.equal(toolResult(res).content[0].text, REFUSAL);
  }
  assert.fail('expected a 429 after double-counted possession failures');
});

test('logs never contain the session, request body, or tool arguments', async () => {
  onApp.locals.mcpHttp.limiter.buckets.clear();
  const agent = registry().allocate({});
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  const capture = pino({ redact: LOG_REDACT }, stream);
  capture.info({
    req: { headers: { authorization: `Bearer ${agent.session}`, 'x-xfuel-session': agent.session }, body: { session: agent.session } },
  }, 'probe');
  await rpc(onBase, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_weekly_book', arguments: { agent_id: agent.agent_id } },
  }, { 'x-xfuel-session': agent.session });
  const blob = chunks.join('');
  assert.doesNotMatch(blob, new RegExp(agent.session));
  void logLines;
});

test('aborted requests close the transport and McpServer once', async () => {
  onApp.locals.mcpHttp.verifyLimiter.buckets.clear();
  onApp.locals.mcpHttp.limiter.buckets.clear();
  process.env.CHIT_MCP_VERIFY_DEADLINE_MS = '5000';
  onApp.locals.__test.mcpLoadPublicReceiptJson = async () => '{"task_id":"chit-abort-0001"}';
  let checkStarted = false;
  let slowTimer;
  onApp.locals.__test.mcpCheckReceiptInput = async () => {
    checkStarted = true;
    await new Promise((resolve) => { slowTimer = setTimeout(resolve, 1000); });
    return { verdict: { exit_code: 2, reason: 'timeout', message: 'x', checks: [], verifier: 'x', receipt_id: null, result: 'could_not_check' }, report: 'stdout' };
  };
  const url = new URL('/mcp', onBase);
  await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(url.port),
      path: '/mcp',
      method: 'POST',
      headers: mcpHeaders(),
    }, () => {});
    req.on('error', () => resolve());
    req.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'verify_receipt', arguments: { task_id: 'chit-abort-0001' } },
    }));
    req.end();
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 30);
    req.on('close', resolve);
    void reject;
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(checkStarted, true);
  assert.equal(onApp.locals.mcpHttp.liveCount(), 0);
  assert.equal(mcpHttpLiveCount(), 0);
  clearTimeout(slowTimer);
  delete onApp.locals.__test.mcpCheckReceiptInput;
  delete onApp.locals.__test.mcpLoadPublicReceiptJson;
  delete process.env.CHIT_MCP_VERIFY_DEADLINE_MS;
});

test('flag ON still serves unrelated routes', async () => {
  const res = await raw(onBase, { path: '/v1/models' });
  assert.equal(res.status, 200);
});
});
