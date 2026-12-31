import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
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
  chatBody,
  FAKE_PROVIDER,
  listen,
} from './helpers.mjs';
import {
  currentObserveMemory,
  resetObserveMemory,
  reserveObserve,
  MAX_OBSERVE_MEMORY,
  MAX_OBSERVE_LAG,
  MAX_DECOMPRESSED,
  ResponseObserver,
  newSalt,
  validateRow,
  parseContentEncodingHeaders,
} from '../src/observe.js';
import {
  DEFAULT_HOST,
  parseGateway,
  parseUpstream,
  resolveConfig,
} from '../src/config.js';

async function withServers(handler, fn, gatewayHandler = defaultGatewayHandler) {
  const upstream = await startUpstream(handler);
  const gateway = await startGateway(gatewayHandler);
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    await fn({ upstream, gateway, dataDir, ...boot });
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
}

test('unrecorded completions release observe memory', async () => {
  resetObserveMemory();
  const baseline = currentObserveMemory();
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  }, async ({ port, dataDir }) => {
    for (let i = 0; i < 200; i += 1) {
      const body = i % 2 === 0 ? 'not-json' : JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] });
      const res = await postChat(port, { body });
      assert.equal(res.status, 200);
    }
    const overflow = await postChat(port, { body: `{"model":"demo","pad":"${'x'.repeat(8 * 1024 * 1024)}"}` });
    assert.equal(overflow.status, 200);
    await waitFor(() => (readCounters(dataDir).unrecorded >= 201 ? true : null), { timeout: 8000 });
    assert.equal(currentObserveMemory(), baseline);
    await postChat(port);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'done');
    assert.equal(typeof rec.row.response_bytes_digest, 'string');
    assert.equal(rec.row.response_bytes_digest.length, 64);
    assert.equal(currentObserveMemory(), baseline);
  });
});

test('early upstream 401 while the client streams does not crash', async () => {
  const upstream = http.createServer((req, res) => {
    req.on('data', () => {});
    res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': 2 });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
      upstream: `http://127.0.0.1:${upstreamPort}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    const body = Buffer.alloc(64, 0x61);
    await new Promise((resolve, reject) => {
      const socket = net.connect(boot.port, '127.0.0.1', () => {
        socket.write(
          `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${boot.port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nAuthorization: ${FAKE_PROVIDER}\r\n\r\n`,
        );
        socket.write(body.subarray(0, 8));
      });
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\r\n\r\n')) {
          socket.write(body.subarray(8));
          socket.end();
        }
      });
      socket.on('error', reject);
      socket.on('close', () => resolve(buf));
      setTimeout(() => {
        socket.destroy();
        resolve(buf);
      }, 1500);
    });
    const next = await postChat(boot.port);
    assert.equal(next.status, 401);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream);
    await closeServer(gateway.server);
  }
});

test('gateway overflow, disconnect, and hang settle and later flush uploads', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let mode = 'overflow';
  const gateway = await startGateway((req, res, entry) => {
    if (mode === 'overflow') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('x'.repeat(1024 * 1024 + 8));
      res.end('yyyy');
      return;
    }
    if (mode === 'disconnect') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"ok":');
      res.socket.destroy();
      return;
    }
    if (mode === 'hang') {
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
      options: { uploadTimeoutMs: 250, flushMs: 40 },
    });
    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    const overflowFlush = boot.proxy.flush();
    await Promise.race([overflowFlush, delay(2000).then(() => { throw new Error('overflow_flush_hung'); })]);
    assert.equal(boot.proxy.sync._state().inFlight, false);
    assert.equal(readQueue(dataDir).length, 1);

    mode = 'disconnect';
    await boot.proxy.flush();
    assert.equal(boot.proxy.sync._state().inFlight, false);
    assert.equal(readQueue(dataDir).length, 1);

    mode = 'hang';
    const hangStarted = Date.now();
    await boot.proxy.flush();
    assert.ok(Date.now() - hangStarted < 2000);
    assert.equal(boot.proxy.sync._state().inFlight, false);
    assert.equal(readQueue(dataDir).length, 1);

    mode = 'ok';
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir)[0] || null);
    assert.equal(readQueue(dataDir).length, 0);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('stacked content-encoding is metadata_unavailable and forwarded unchanged', async () => {
  const json = Buffer.from(JSON.stringify(jsonCompletion()));
  const gz = zlib.gzipSync(json);
  const stacked = zlib.brotliCompressSync(gz);

  await withServers((req, res) => {
    res.writeHead(200, [
      'Content-Type', 'application/json',
      'Content-Encoding', 'gzip',
      'Content-Encoding', 'br',
    ]);
    res.end(stacked);
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.deepEqual(res.body, stacked);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'metadata_unavailable');
    assert.equal(Object.prototype.hasOwnProperty.call(rec.row, 'response_bytes_digest'), false);
    assert.equal(validateRow(rec.row).ok, true);
  });

  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip, br',
    });
    res.end(stacked);
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.equal(res.headers['content-encoding'], 'gzip, br');
    assert.deepEqual(res.body, stacked);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'metadata_unavailable');
    assert.equal(validateRow(rec.row).ok, true);
  });

  const parsed = parseContentEncodingHeaders(['gzip', 'br']);
  assert.equal(parsed.kind, 'unknown');
});

test('client abort during metadata_unavailable stays metadata_unavailable', async () => {
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'compress',
    });
    res.write('abc');
    setTimeout(() => {
      try { res.end('def'); } catch { /* client gone */ }
    }, 200);
  }, async ({ port, dataDir }) => {
    await new Promise((resolve) => {
      const body = Buffer.from(chatBody());
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => resolve());
      req.end(body);
    });
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'metadata_unavailable');
    assert.equal(validateRow(rec.row).ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(rec.row, 'response_bytes_digest'), false);
  });
});

test('gzip bomb stops promptly and 16 MiB bound is enforced', async () => {
  const bomb = zlib.gzipSync(Buffer.alloc(256 * 1024 * 1024, 0));
  const started = Date.now();
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    });
    res.end(bomb);
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.deepEqual(res.body, bomb);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null, { timeout: 8000 });
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'metadata_unavailable');
    assert.ok(Date.now() - started < 8000);
  });

  const over = zlib.gzipSync(Buffer.alloc(MAX_DECOMPRESSED + 64, 1));
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'gzip',
    });
    res.end(over);
  }, async ({ port, dataDir }) => {
    await postChat(port);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'metadata_unavailable');
  });

  const small = Buffer.alloc(64, 7);
  const gz = zlib.gzipSync(small);
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    });
    res.end(gz);
  }, async ({ port, dataDir }) => {
    await postChat(port);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.terminal, 'done');
    assert.equal(rec.row.response_bytes_len, small.length);
  });
});

test('observe lag and memory bounds mark metadata unavailable', async () => {
  const observer = new ResponseObserver({
    encoding: { kind: 'identity' },
    streamHint: false,
    reserve: reserveObserve,
  });
  observer.start(newSalt());
  observer.setContentType('application/json');
  observer.pushCompressed(Buffer.alloc(MAX_OBSERVE_LAG + 1, 1));
  const lagged = await observer.finish();
  assert.equal(lagged.unavailable, true);

  resetObserveMemory();
  assert.equal(reserveObserve(MAX_OBSERVE_MEMORY), true);
  assert.equal(currentObserveMemory(), MAX_OBSERVE_MEMORY);
  assert.equal(reserveObserve(1), false);
  assert.equal(currentObserveMemory(), MAX_OBSERVE_MEMORY);
  resetObserveMemory();
});

test('duplicate Host is refused and never reaches upstream', async () => {
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  }, async ({ port, upstream }) => {
    const status = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        );
      });
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const match = buf.match(/^HTTP\/1\.\d\s+(\d+)/);
        if (match) resolve(Number(match[1]));
      });
      socket.on('error', reject);
      socket.on('close', () => {
        const match = buf.match(/^HTTP\/1\.\d\s+(\d+)/);
        resolve(match ? Number(match[1]) : 0);
      });
      setTimeout(() => {
        socket.destroy();
        resolve(0);
      }, 1000);
    });
    assert.equal(status, 400);
    assert.equal(upstream.seen.length, 0);
  });
});

test('401 pause stops later uploads and backoff resets after success', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  let mode = '503';
  const gateway = await startGateway((req, res, entry) => {
    if (mode === '503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable' }));
      return;
    }
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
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
    assert.equal(boot.proxy.sync._state().backoffAttempt, 1);

    mode = 'ok';
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir)[0] || null);
    assert.equal(boot.proxy.sync._state().backoffAttempt, 0);

    await postChat(boot.port);
    await waitFor(() => readQueue(dataDir)[0] || null);
    mode = '503';
    await boot.proxy.flush();
    assert.equal(boot.proxy.sync._state().backoffAttempt, 1);

    mode = '401';
    await boot.proxy.flush();
    assert.equal(boot.proxy.sync.paused, true);
    assert.equal(boot.proxy.sync._state().paused, true);
    const seen = gateway.seen.length;
    await boot.proxy.flush();
    await delay(40);
    assert.equal(gateway.seen.length, seen);
    assert.equal(readQueue(dataDir).length, 1);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('secret metadata is not recorded', async () => {
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion({ model: 'DUMMY_PROVIDER_KEY_abc' })));
  }, async ({ port, dataDir }) => {
    await postChat(port);
    await delay(80);
    assert.equal(readQueue(dataDir).length, 0);
    assert.ok((readCounters(dataDir).unrecorded || 0) >= 1);
  });
});

test('default host, wildcard guard, and gateway https rules', async () => {
  assert.equal(DEFAULT_HOST, '127.0.0.1');
  assert.throws(() => parseGateway('http://example.com'));
  assert.equal(parseGateway('http://127.0.0.1:9').protocol, 'http:');
  assert.equal(parseUpstream('http://192.168.1.10/v1').protocol, 'http:');
  assert.equal(parseUpstream('http://10.0.0.8/v1').hostname, '10.0.0.8');
  assert.throws(() => parseUpstream('http://example.com/v1'));
  assert.equal(parseUpstream('http://[fd12:3456:789a:1::1]/v1').protocol, 'http:');
  assert.equal(parseUpstream('http://[fe80::1]/v1').protocol, 'http:');
  assert.equal(parseUpstream('https://example.com/v1').protocol, 'https:');

  await assert.rejects(() => resolveConfig({
    argv: ['--upstream', 'http://127.0.0.1:9/v1', '--agent-id', '123', '--host', '0.0.0.0', '--data-dir', tmpDir()],
    env: { CHIT402_SIDECAR_KEY: 'chit_sc_DUMMY_SIDECAR_KEY_xyz' },
    stdin: { isTTY: false },
    stderr: { write() { return true; } },
  }));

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
    assert.equal(boot.proxy.config.host, '127.0.0.1');
    const addr = boot.proxy.server.address();
    assert.equal(addr.address, '127.0.0.1');
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('retry-after is capped at one hour', async () => {
  const { parseRetryAfter } = await import('../src/sync.js');
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('7200', now), 60 * 60 * 1000);
});
