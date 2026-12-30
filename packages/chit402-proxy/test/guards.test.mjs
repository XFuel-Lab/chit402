import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  tmpDir,
  startUpstream,
  startGateway,
  defaultGatewayHandler,
  closeServer,
  jsonCompletion,
  bootProxy,
  postChat,
  httpRequest,
  waitFor,
  readQueue,
  readArchive,
  delay,
  AGENT_ID,
  FAKE_SIDECAR,
} from './helpers.mjs';
import {
  validateRow,
  buildUploadRow,
  emptyUsage,
  usageFrom,
} from '../src/observe.js';
import { DEFAULT_PORT, AGENT_ID as AGENT_RE, parseAgentId, parseSidecarKey } from '../src/config.js';
import { framingUnsafe, requestTargetUnsafe, headerPairs, isRecordedPath } from '../src/forward.js';
import { openStore } from '../src/store.js';
import { createLogger } from '../src/log.js';
import { start } from '../src/index.js';

test('flush settles after an upload timeout', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(() => {});
  const dataDir = tmpDir();
  const intervalFns = [];
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
      options: {
        flushMs: 40,
        uploadTimeoutMs: 120,
        timers: {
          setTimeout,
          clearTimeout,
          setInterval(fn) {
            intervalFns.push(fn);
            return { unref() {} };
          },
          clearInterval() {},
        },
      },
    });
    await postChat(boot.port);
    const queuedAt = Date.now();
    while (!readQueue(dataDir)[0]) {
      if (Date.now() - queuedAt > 1500) assert.fail('queue row missing');
      await new Promise((resolve) => setImmediate(resolve));
    }
    intervalFns[0]();
    const seenAt = Date.now();
    while (!gateway.seen[0]) {
      if (Date.now() - seenAt > 1500) assert.fail('upload missing');
      await new Promise((resolve) => setImmediate(resolve));
    }
    const started = Date.now();
    const outcome = await Promise.race([
      boot.proxy.flush().then(() => 'settled'),
      delay(1000).then(() => 'hung'),
    ]);
    assert.equal(outcome, 'settled');
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(boot.proxy.sync._state().inFlight, false);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

function validRow(extra = {}) {
  return buildUploadRow({
    sidecar_id: 'sc_abc',
    call_id: 'call_abc',
    attempt_index: 1,
    upstream_origin: 'https://example.com',
    path: '/v1/chat/completions',
    request_digest: 'a'.repeat(64),
    requested_model: 'demo',
    response_model_reported: null,
    stream: false,
    terminal: 'done',
    http_status: 200,
    finish_reason: null,
    usage_reported: emptyUsage(),
    upstream_gen_id: null,
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:00:01.000Z',
    response_bytes_digest: 'b'.repeat(64),
    response_bytes_len: 0,
    ...extra,
  });
}

test('validator rejects bad schema, salted flag, time order, and forbidden keys', () => {
  const base = validRow();
  assert.equal(validateRow(base).ok, true);
  assert.equal(validateRow({ ...base, schema: 'nope' }).ok, false);
  assert.equal(validateRow({ ...base, request_digest_salted: false }).ok, false);
  assert.equal(validateRow({ ...base, finished_at: '2025-01-01T00:00:00.000Z' }).ok, false);
  assert.equal(validateRow({ ...base, messages: [] }).ok, false);
  assert.equal(validateRow({ ...base, messages: [] }).error, 'content_rejected');
});

test('usage missing fields stay null', () => {
  const usage = usageFrom({ prompt_tokens: 4 });
  assert.equal(usage.prompt_tokens, 4);
  assert.equal(usage.completion_tokens, null);
  assert.equal(usage.total_tokens, null);
});

test('config constants and parsers', async () => {
  assert.equal(DEFAULT_PORT, 8402);
  assert.equal(AGENT_RE.test('123'), true);
  assert.equal(AGENT_RE.test('0'), false);
  assert.throws(() => parseAgentId('0'));
  assert.throws(() => parseSidecarKey('x'.repeat(513)));
  const help = await start({
    argv: ['--help'],
    stdout: { write() { return true; } },
    stderr: { write() { return true; } },
  });
  assert.equal(help, 0);
});

test('absolute-form and framing helpers', () => {
  assert.equal(requestTargetUnsafe('http://other-host/v1/chat/completions'), true);
  assert.equal(requestTargetUnsafe('/v1/chat/completions'), false);
  const pairs = headerPairs(['Content-Length', '2', 'Transfer-Encoding', 'chunked']);
  assert.equal(framingUnsafe(pairs), true);
  assert.equal(isRecordedPath('POST', '/v1/chat/completions'), true);
  assert.equal(isRecordedPath('GET', '/v1/chat/completions'), false);
});

test('upstream host is replaced and /api/v1 mapping is used', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/api/v1`,
    gateway: gateway.origin,
    dataDir,
  });
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(upstream.seen[0].url, '/api/v1/chat/completions');
    assert.equal(upstream.seen[0].headers.host, `127.0.0.1:${upstream.port}`);
    const row = readQueue(dataDir)[0].row;
    assert.equal(row.path, '/api/v1/chat/completions');
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('absolute-form request is refused over HTTP', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/v1`,
    gateway: gateway.origin,
    dataDir,
  });
    const abs = await new Promise((resolve, reject) => {
      import('node:http').then(({ default: http }) => {
        const req = http.request({
          host: '127.0.0.1',
          port: boot.port,
          method: 'GET',
          path: 'http://other-host/v1/models',
          headers: { Host: `127.0.0.1:${boot.port}` },
        }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      }).catch(reject);
    });
    assert.equal(abs, 400);
    assert.equal(upstream.seen.length, 0);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('live lock blocks a second recorder', async () => {
  const dataDir = tmpDir();
  const log = createLogger({ stdout: { write() { return true; } }, stderr: { write() { return true; } } });
  const first = openStore({ dataDir, queueMaxBytes: 50 * 1024 * 1024, log });
  const second = openStore({ dataDir, queueMaxBytes: 50 * 1024 * 1024, log });
  assert.equal(first.recording, true);
  assert.equal(second.recording, false);
  first.close();
  second.close();
});

test('400 does not block later rows and Retry-After holds the queue', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let mode = '400';
  const gateway = await startGateway((req, res, entry, seen) => {
    if (mode === '400' && seen.length === 1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_row' }));
      return;
    }
    if (mode === '429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ error: 'rate_limited' }));
      return;
    }
    defaultGatewayHandler(req, res, entry);
  });
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/v1`,
    gateway: gateway.origin,
    dataDir,
  });
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir)[0] || null);
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    mode = 'ok';
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir).length >= 2 || null);

    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    mode = '429';
    await boot.proxy.sync.flush();
    const before = gateway.seen.length;
    await postChat(boot.port);
    await boot.proxy.sync.flush();
    await delay(1600);
    assert.equal(gateway.seen.length, before);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('incomplete receipt list is not treated as success', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway((req, res, entry) => {
    const row = entry.json.rows[0];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      receipts: [
        {
          sidecar_id: row.sidecar_id,
          call_id: row.call_id,
          attempt_index: row.attempt_index,
          receipt_id: 'sidecar-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          idempotent: false,
        },
        {
          sidecar_id: row.sidecar_id,
          call_id: 'extra',
          attempt_index: 1,
          receipt_id: 'sidecar-cccccccccccccccccccccccccccccccc',
          idempotent: false,
        },
      ],
    }));
  });
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/v1`,
    gateway: gateway.origin,
    dataDir,
  });
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    await boot.proxy.flush();
    await delay(40);
    assert.equal(readQueue(dataDir).length, 1);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('help works through resolveConfig path', async () => {
  let out = '';
  const code = await start({
    argv: ['--help'],
    stdout: { write(chunk) { out += chunk; return true; } },
    stderr: { write() { return true; } },
  });
  assert.equal(code, 0);
  assert.match(out, /--upstream/);
});

void AGENT_ID;
void FAKE_SIDECAR;
void fs;
void path;
void httpRequest;
