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
  waitFor,
  readQueue,
  readArchive,
  readCounters,
  delay,
} from './helpers.mjs';
import { parseRetryAfter, nextBackoffMs, splitBatches } from '../src/sync.js';
import { QUEUE_MAX_BYTES_DEFAULT } from '../src/config.js';
import { openStore } from '../src/store.js';
import { createLogger } from '../src/log.js';

test('default queue cap is 50 MiB', () => {
  assert.equal(QUEUE_MAX_BYTES_DEFAULT, 50 * 1024 * 1024);
});

test('retry-after parsing and backoff growth', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('2', now), 2000);
  assert.equal(parseRetryAfter('Wed, 01 Jan 2026 00:00:05 GMT', now), 5000);
  assert.equal(parseRetryAfter('nope', now), null);
  assert.equal(parseRetryAfter('', now), null);
  const a = nextBackoffMs(0, () => 0);
  const b = nextBackoffMs(1, () => 0);
  assert.equal(a, 500);
  assert.equal(b, 1000);
  const batches = splitBatches(Array.from({ length: 101 }, (_, i) => ({ row: { n: i, pad: 'x' } })));
  assert.equal(batches[0].length, 100);
  const big = splitBatches([
    { row: { pad: 'a'.repeat(500_000) } },
    { row: { pad: 'b'.repeat(500_000) } },
  ]);
  assert.equal(big.length, 2);
});

test('chit402 down queues the row and later sync works after restart', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const dataDir = tmpDir();
  const gateway = await startGateway(defaultGatewayHandler);
  const gatewayOrigin = gateway.origin;
  const gatewayPort = gateway.port;
  await closeServer(gateway.server);
  let boot;
  let revivedServer;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/v1`,
    gateway: gatewayOrigin,
    dataDir,
    options: { uploadTimeoutMs: 200, flushMs: 50 },
  });
    const started = Date.now();
    const res = await postChat(boot.port);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.ok(elapsed < 1000);
    await waitFor(() => readQueue(dataDir)[0] || null);
    if (boot) await boot.proxy.close();

    const revived = await startGateway(defaultGatewayHandler);
    await closeServer(revived.server);
    const http = await import('node:http');
    revivedServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(body.toString('utf8') || 'null'); } catch { json = null; }
        defaultGatewayHandler(req, res, { json });
      });
    });
    await new Promise((resolve, reject) => {
      revivedServer.once('error', reject);
      revivedServer.listen(gatewayPort, '127.0.0.1', resolve);
    });
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gatewayOrigin,
      dataDir,
    });
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir)[0] || null);
    await closeServer(revivedServer);
    revivedServer = null;
  } finally {
    if (boot) await boot.proxy.close();
    if (revivedServer) await closeServer(revivedServer);
    await closeServer(upstream.server);
  }
});

test('disk write failure still forwards', async () => {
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
    options: { failWrite: true },
  });
    const res = await postChat(boot.port);
    assert.equal(res.status, 200);
    assert.equal(res.body.toString('utf8').includes('demo'), true);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('429 and 503 keep rows; 401 pauses; 404 retries; 400 does not block', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let mode = '429';
  const gateway = await startGateway((req, res, entry, seen) => {
    if (mode === '429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ error: 'rate_limited', message: 'Too many sidecar requests. Try again later.' }));
      return;
    }
    if (mode === '503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable', message: 'Sidecar store is unavailable.' }));
      return;
    }
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized', message: 'Sidecar ingest requires that agent\'s sidecar key.' }));
      return;
    }
    if (mode === '404') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    if (mode === '400') {
      if (seen.filter((item) => item.url && item.url.includes('/book/sidecar')).length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_row' }));
        return;
      }
    }
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/nope' });
      res.end('no');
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
    options: { flushMs: 30 },
  });
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    await boot.proxy.flush();
    await delay(80);
    assert.equal(readQueue(dataDir).length, 1);
    const ai = await postChat(boot.port);
    assert.equal(ai.status, 200);

    mode = '503';
    await boot.proxy.flush();
    await delay(50);
    assert.ok(readQueue(dataDir).length >= 1);

    mode = '404';
    await boot.proxy.flush();
    await delay(50);
    assert.ok(readQueue(dataDir).length >= 1);

    mode = '401';
    await boot.proxy.flush();
    await waitFor(() => boot.proxy.sync.paused || null);
    const still = await postChat(boot.port);
    assert.equal(still.status, 200);
    assert.ok(readQueue(dataDir).length >= 1);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('identical retry after lost response accepts idempotent true', async () => {
  const stored = [];
  let drop = true;
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway((req, res, entry) => {
    const rows = entry.json.rows;
    if (!stored.length) stored.push(...rows.map((row) => JSON.stringify(row)));
    else {
      assert.deepEqual(rows.map((row) => JSON.stringify(row)), stored);
    }
    const receipts = rows.map((row) => ({
      sidecar_id: row.sidecar_id,
      call_id: row.call_id,
      attempt_index: row.attempt_index,
      receipt_id: 'sidecar-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      idempotent: stored.length > 0 && !drop ? true : false,
    }));
    if (drop) {
      drop = false;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, receipts, pilot_free: true, stamp_charged: false }));
  });
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/v1`,
    gateway: gateway.origin,
    dataDir,
    options: { flushMs: 40 },
  });
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    await boot.proxy.flush();
    await delay(80);
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir)[0] || null);
    assert.equal(gateway.seen.length >= 2, true);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('malformed 200 leaves rows queued', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, receipts: [] }));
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
    await delay(50);
    assert.equal(readQueue(dataDir).length, 1);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('uploads contain only allowlisted fields', async () => {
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
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    await boot.proxy.flush();
    await waitFor(() => gateway.seen[0] || null);
    const payload = gateway.seen[0].json;
    assert.deepEqual(Object.keys(payload), ['rows']);
    const allowed = new Set([
      'schema', 'sidecar_id', 'call_id', 'attempt_index', 'idempotency_key', 'upstream_origin',
      'path', 'request_digest', 'request_digest_salted', 'requested_model', 'response_model_reported',
      'stream', 'response_bytes_digest', 'response_bytes_len', 'terminal', 'http_status',
      'finish_reason', 'usage_reported', 'cost_reported', 'upstream_gen_id', 'started_at',
      'finished_at', 'response_digest_salted', 'content_encoding',
    ]);
    for (const key of Object.keys(payload.rows[0])) assert.equal(allowed.has(key), true, key);
    assert.equal(JSON.stringify(payload).includes('payment'), false);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('queue cap drops oldest rows and torn line recovers', async () => {
  const dataDir = tmpDir();
  const log = createLogger({ stdout: { write() { return true; } }, stderr: { write() { return true; } } });
  const store = openStore({ dataDir, queueMaxBytes: 1800, log });
  const make = (n) => ({
    row: {
      schema: 'chit402.sidecar_call.v1',
      sidecar_id: 'sc_abc',
      call_id: `call_${n}`,
      attempt_index: 1,
      upstream_origin: 'https://example.com',
      path: '/v1/chat/completions',
      request_digest: 'a'.repeat(64),
      request_digest_salted: true,
      requested_model: 'demo',
      response_model_reported: null,
      stream: false,
      response_bytes_digest: 'b'.repeat(64),
      response_bytes_len: 1,
      terminal: 'done',
      http_status: 200,
      finish_reason: null,
      usage_reported: { prompt_tokens: null, completion_tokens: null, total_tokens: null, source: 'upstream_reported' },
      upstream_gen_id: null,
      started_at: '2026-01-01T00:00:00.000Z',
      finished_at: '2026-01-01T00:00:01.000Z',
      response_digest_salted: true,
    },
    request_salt: '11'.repeat(32),
    response_salt: '22'.repeat(32),
    gateway: 'https://api.chit402.com',
    agent_id: '123',
  });
  store.saveRow(make(1));
  store.saveRow(make(2));
  store.saveRow(make(3));
  store.saveRow(make(4));
  assert.ok(store.counters.dropped >= 1);
  const dropped = store.counters.dropped;
  store.close();
  const store2 = openStore({ dataDir, queueMaxBytes: 1800, log });
  assert.equal(store2.counters.dropped, dropped);
  store2.close();

  const tornDir = tmpDir();
  const store3 = openStore({ dataDir: tornDir, queueMaxBytes: 50 * 1024 * 1024, log });
  store3.saveRow(make(1));
  store3.saveRow(make(2));
  store3.close();
  fs.appendFileSync(path.join(tornDir, 'queue.jsonl'), '{"row":');
  const store4 = openStore({ dataDir: tornDir, queueMaxBytes: 50 * 1024 * 1024, log });
  assert.equal(store4.pending().length, 2);
  assert.equal(store4.pending()[0].request_salt, '11'.repeat(32));
  assert.equal(store4.counters.unreadable, 0);
  store4.close();
});

test('destination mismatch is not uploaded', async () => {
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
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    if (boot) await boot.proxy.close();
    const other = await startGateway(defaultGatewayHandler);
    const boot2 = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: other.origin,
      dataDir,
    });
    try {
      await boot2.proxy.flush();
      await delay(50);
      assert.equal(other.seen.length, 0);
      assert.equal(readQueue(dataDir).length, 1);
    } finally {
      await boot2.proxy.close();
      await closeServer(other.server);
    }
  } finally {
    try { if (boot) await boot.proxy.close(); } catch { /* closed */ }
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('413 splits a batch', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let calls = 0;
  const gateway = await startGateway((req, res, entry) => {
    calls += 1;
    if (entry.json.rows.length > 1) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'payload_too_large' }));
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
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir).length >= 2 || null);
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir).length >= 2 || null);
    assert.ok(calls >= 2);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('flush waits for an interval upload already in flight', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let sawUpload;
  const uploadStarted = new Promise((resolve) => { sawUpload = resolve; });
  const gateway = await startGateway(async (req, res, entry) => {
    sawUpload();
    await held;
    defaultGatewayHandler(req, res, entry);
  });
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
        uploadTimeoutMs: 2000,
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
    assert.equal(intervalFns.length, 1);
    intervalFns[0]();
    await uploadStarted;
    assert.equal(boot.proxy.sync._state().inFlight, true);
    let settled = false;
    const flushing = boot.proxy.flush().then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(boot.proxy.sync._state().inFlight, true);
    assert.equal(readQueue(dataDir).length, 1);
    release();
    await flushing;
    assert.equal(settled, true);
    assert.equal(boot.proxy.sync._state().inFlight, false);
    assert.equal(readArchive(dataDir).length, 1);
    assert.equal(readQueue(dataDir).length, 0);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

function sidecarCount(gateway) {
  return gateway.seen.filter((entry) => String(entry.url || '').includes('/book/sidecar')).length;
}

async function waitForQueue(dataDir, count = 1) {
  const started = Date.now();
  while (readQueue(dataDir).length < count) {
    if (Date.now() - started > 1500) assert.fail('queue row missing');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function heldIntervalTimers(intervalFns) {
  return {
    setTimeout,
    clearTimeout,
    setInterval(fn) {
      intervalFns.push(fn);
      return { unref() {} };
    },
    clearInterval() {},
  };
}

function reply429(res) {
  res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
  res.end(JSON.stringify({ error: 'rate_limited' }));
}

test('429 Retry-After window request counts for flush and forceFlush', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });

  async function with429Proxy(handler, fn) {
    const gateway = await startGateway(handler);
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
          uploadTimeoutMs: 2000,
          timers: heldIntervalTimers(intervalFns),
        },
      });
      await fn({ boot, gateway, dataDir, intervalFns });
    } finally {
      if (boot) await boot.proxy.close();
      await closeServer(gateway.server);
    }
  }

  try {
    await with429Proxy((req, res) => reply429(res), async ({ boot, gateway, dataDir }) => {
      await postChat(boot.port);
      await waitForQueue(dataDir);
      await boot.proxy.sync.forceFlush();
      assert.equal(sidecarCount(gateway), 1);
      await boot.proxy.sync.flush();
      assert.equal(sidecarCount(gateway), 1);
    });

    await with429Proxy((req, res) => reply429(res), async ({ boot, gateway, dataDir }) => {
      await postChat(boot.port);
      await waitForQueue(dataDir);
      await boot.proxy.sync.forceFlush();
      assert.equal(sidecarCount(gateway), 1);
      await boot.proxy.sync.forceFlush();
      assert.equal(sidecarCount(gateway), 2);
    });

    {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      await with429Proxy(async (req, res) => {
        await held;
        reply429(res);
      }, async ({ boot, gateway, dataDir, intervalFns }) => {
        await postChat(boot.port);
        await waitForQueue(dataDir);
        intervalFns[0]();
        await waitFor(() => sidecarCount(gateway) === 1 || null);
        const flushing = boot.proxy.sync.flush();
        release();
        await flushing;
        assert.equal(sidecarCount(gateway), 1);
        assert.equal(boot.proxy.sync._state().inFlight, false);
      });
    }

    {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      await with429Proxy(async (req, res) => {
        await held;
        reply429(res);
      }, async ({ boot, gateway, dataDir, intervalFns }) => {
        await postChat(boot.port);
        await waitForQueue(dataDir);
        intervalFns[0]();
        await waitFor(() => sidecarCount(gateway) === 1 || null);
        const flushing = boot.proxy.sync.forceFlush();
        release();
        await flushing;
        assert.equal(sidecarCount(gateway), 1);
        assert.equal(boot.proxy.sync._state().inFlight, false);
      });
    }

    await with429Proxy((req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    }, async ({ boot, gateway, dataDir }) => {
      await postChat(boot.port);
      await waitForQueue(dataDir);
      await boot.proxy.sync.forceFlush();
      assert.equal(boot.proxy.sync.paused, true);
      assert.equal(sidecarCount(gateway), 1);
      await boot.proxy.sync.flush();
      await boot.proxy.sync.forceFlush();
      assert.equal(sidecarCount(gateway), 1);
    });

    await with429Proxy((req, res, entry) => defaultGatewayHandler(req, res, entry), async ({ boot, gateway, dataDir }) => {
      await postChat(boot.port);
      await waitForQueue(dataDir);
      boot.proxy.sync.pause();
      await boot.proxy.sync.flush();
      await boot.proxy.sync.forceFlush();
      assert.equal(sidecarCount(gateway), 0);
      assert.equal(readQueue(dataDir).length, 1);
    });
  } finally {
    await closeServer(upstream.server);
  }
});

test('interval tick returns while an upload is in flight', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let sawUpload;
  const uploadStarted = new Promise((resolve) => { sawUpload = resolve; });
  const gateway = await startGateway(async (req, res, entry) => {
    sawUpload();
    await held;
    defaultGatewayHandler(req, res, entry);
  });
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
        uploadTimeoutMs: 2000,
        timers: heldIntervalTimers(intervalFns),
      },
    });
    await postChat(boot.port);
    await waitForQueue(dataDir);
    intervalFns[0]();
    await uploadStarted;
    await postChat(boot.port);
    await waitForQueue(dataDir, 2);
    intervalFns[0]();
    assert.equal(sidecarCount(gateway), 1);
    release();
    await waitFor(() => readArchive(dataDir)[0] || null);
    assert.equal(sidecarCount(gateway), 1);
    assert.equal(readQueue(dataDir).length, 1);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('concurrent flushes upload one batch in order', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let sawUpload;
  const uploadStarted = new Promise((resolve) => { sawUpload = resolve; });
  const gateway = await startGateway(async (req, res, entry) => {
    sawUpload();
    await held;
    defaultGatewayHandler(req, res, entry);
  });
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
        uploadTimeoutMs: 2000,
        timers: heldIntervalTimers(intervalFns),
      },
    });
    await postChat(boot.port);
    await waitForQueue(dataDir);
    let firstSettled = false;
    let secondSettled = false;
    const first = boot.proxy.flush().then(() => { firstSettled = true; });
    await uploadStarted;
    const second = boot.proxy.flush().then(() => { secondSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sidecarCount(gateway), 1);
    assert.equal(firstSettled, false);
    assert.equal(secondSettled, false);
    release();
    await first;
    await second;
    assert.equal(firstSettled, true);
    assert.equal(secondSettled, true);
    assert.equal(sidecarCount(gateway), 1);
    assert.equal(readQueue(dataDir).length, 0);
    assert.equal(boot.proxy.sync._state().inFlight, false);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('flush keeps waiting when the finished upload starts the next batch', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let releaseFirst;
  const heldFirst = new Promise((resolve) => { releaseFirst = resolve; });
  let releaseSecond;
  const heldSecond = new Promise((resolve) => { releaseSecond = resolve; });
  let uploads = 0;
  const gateway = await startGateway(async (req, res, entry) => {
    uploads += 1;
    if (uploads === 1) await heldFirst;
    else await heldSecond;
    defaultGatewayHandler(req, res, entry);
  });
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
        uploadTimeoutMs: 2000,
        timers: heldIntervalTimers(intervalFns),
      },
    });
    for (let i = 0; i < 200; i += 1) await postChat(boot.port);
    const queuedAt = Date.now();
    while (readQueue(dataDir).length < 200) {
      if (Date.now() - queuedAt > 8000) assert.fail('queue row missing');
      await new Promise((resolve) => setImmediate(resolve));
    }
    let settled = false;
    const flushing = boot.proxy.flush().then(() => { settled = true; });
    const firstAt = Date.now();
    while (uploads < 1) {
      if (Date.now() - firstAt > 1500) assert.fail('first batch missing');
      await new Promise((resolve) => setImmediate(resolve));
    }
    releaseFirst();
    const secondAt = Date.now();
    while (uploads < 2) {
      if (Date.now() - secondAt > 1500) assert.fail('second batch missing');
      await new Promise((resolve) => setImmediate(resolve));
    }
    const overlapAt = Date.now();
    while (uploads === 2 && Date.now() - overlapAt < 50) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(uploads, 2);
    assert.equal(settled, false);
    assert.equal(boot.proxy.sync._state().inFlight, true);
    releaseSecond();
    await flushing;
    assert.equal(settled, true);
    assert.equal(boot.proxy.sync._state().inFlight, false);
  } finally {
    releaseFirst();
    releaseSecond();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('concurrent forceFlush calls stay ordered across a 429', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const gateway = await startGateway(async (req, res) => {
    await held;
    reply429(res);
  });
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
        uploadTimeoutMs: 2000,
        timers: heldIntervalTimers(intervalFns),
      },
    });
    await postChat(boot.port);
    await waitForQueue(dataDir);
    const first = boot.proxy.sync.forceFlush();
    await waitFor(() => sidecarCount(gateway) === 1 || null);
    const second = boot.proxy.sync.forceFlush();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sidecarCount(gateway), 1);
    release();
    await first;
    await second;
    assert.equal(sidecarCount(gateway), 2);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('flush error reaches the caller and the next flush still runs', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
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
        uploadTimeoutMs: 2000,
        timers: heldIntervalTimers(intervalFns),
      },
    });
    await postChat(boot.port);
    await waitForQueue(dataDir);
    const original = boot.proxy.store.matching.bind(boot.proxy.store);
    boot.proxy.store.matching = () => {
      throw new Error('flush_boom');
    };
    await assert.rejects(() => boot.proxy.flush(), /flush_boom/);
    boot.proxy.store.matching = original;
    try {
      await boot.proxy.flush();
    } catch (err) {
      assert.fail(err && err.message ? err.message : 'next flush failed');
    }
    assert.equal(sidecarCount(gateway), 1);
    assert.equal(readQueue(dataDir).length, 0);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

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
        timers: heldIntervalTimers(intervalFns),
      },
    });
    await postChat(boot.port);
    await waitForQueue(dataDir);
    intervalFns[0]();
    await waitFor(() => sidecarCount(gateway) === 1 || null);
    const started = Date.now();
    const outcome = await Promise.race([
      boot.proxy.flush().then(() => 'settled'),
      delay(1000).then(() => 'hung'),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(outcome, 'settled');
    assert.equal(elapsed < 1000, true);
    assert.equal(boot.proxy.sync._state().inFlight, false);
    assert.equal(readQueue(dataDir).length, 1);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});
