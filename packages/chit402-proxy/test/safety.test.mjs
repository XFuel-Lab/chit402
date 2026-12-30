import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  tmpDir,
  startUpstream,
  startGateway,
  defaultGatewayHandler,
  closeServer,
  jsonCompletion,
  bootProxy,
  postChat,
  delay,
  waitFor,
  readQueue,
  readCounters,
  listen,
  FAKE_PROVIDER,
  FAKE_SIDECAR,
  AGENT_ID,
} from './helpers.mjs';
import { parseUpstream } from '../src/config.js';
import { pairsToOutgoing, tlsServername, stripHeaders } from '../src/forward.js';
import { currentObserveMemory } from '../src/observe.js';

test('LAN http upstreams accept range interiors and reject boundaries', () => {
  for (const url of [
    'http://10.0.0.1/v1',
    'http://10.255.255.255/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.255/v1',
    'http://192.168.0.1/v1',
    'http://192.168.255.255/v1',
    'http://169.254.0.1/v1',
    'http://[fc00::1]/v1',
    'http://[fd12:3456:789a:1::1]/v1',
    'http://[fe80::1]/v1',
    'http://[febf::1]/v1',
    'http://localhost/v1',
    'http://127.0.0.1/v1',
  ]) {
    assert.doesNotThrow(() => parseUpstream(url), url);
  }
  for (const url of [
    'http://9.255.255.255/v1',
    'http://11.0.0.1/v1',
    'http://172.15.0.1/v1',
    'http://172.32.0.1/v1',
    'http://192.167.0.1/v1',
    'http://192.169.0.1/v1',
    'http://192.168.0.1.example/v1',
    'http://[fc::1]/v1',
    'http://[fd::1]/v1',
    'http://[fe8::1]/v1',
    'http://[fec0::1]/v1',
    'http://localhost./v1',
    'http://example.com/v1',
  ]) {
    assert.throws(() => parseUpstream(url), url);
  }
});

test('http upstream logs the unencrypted warning once and https does not', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const httpDir = tmpDir();
  const httpsDir = tmpDir();
  let httpBoot;
  let httpsBoot;
  try {
    httpBoot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir: httpDir,
    });
    const warning = 'warning: upstream traffic is unencrypted\n';
    assert.equal(httpBoot.logs.text().split(warning).length - 1, 1);
    httpsBoot = await bootProxy({
      upstream: 'https://example.com/v1',
      gateway: gateway.origin,
      dataDir: httpsDir,
    });
    assert.equal(httpsBoot.logs.text().includes('warning: upstream traffic is unencrypted'), false);
  } finally {
    if (httpBoot) await httpBoot.proxy.close();
    if (httpsBoot) await httpsBoot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('outgoing headers use a null prototype and ignore __proto__ pollution', () => {
  const headers = pairsToOutgoing([['__proto__', 'polluted'], ['X-Test', '1']]);
  assert.equal(Object.getPrototypeOf(headers), null);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(headers['__proto__'], 'polluted');
  assert.equal(headers['X-Test'], '1');
  const stripped = stripHeaders([['TE', 'trailers'], ['X-Keep', 'yes']]);
  assert.deepEqual(stripped, [['X-Keep', 'yes']]);
});

test('servername is omitted for IP literals and kept for hostnames', async () => {
  assert.equal(tlsServername('127.0.0.1'), undefined);
  assert.equal(tlsServername('::1'), undefined);
  assert.equal(tlsServername('[::1]'), undefined);
  assert.equal(tlsServername('example.com'), 'example.com');

  const seen = [];
  const original = http.request;
  http.request = function patched(options, cb) {
    seen.push(options);
    return original.call(this, options, cb);
  };
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
    });
    await postChat(boot.port);
    const ipCall = seen.find((item) => item && item.hostname === '127.0.0.1' && Number(item.port) === upstream.port);
    assert.ok(ipCall);
    assert.equal(Object.prototype.hasOwnProperty.call(ipCall, 'servername'), true);
    assert.equal(ipCall.servername, undefined);

    seen.length = 0;
    await boot.proxy.close();
    boot = await bootProxy({
      upstream: `http://localhost:${upstream.port}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
    });
    await postChat(boot.port);
    const hostCall = seen.find((item) => item && item.hostname === 'localhost' && Number(item.port) === upstream.port);
    assert.ok(hostCall);
    assert.equal(hostCall.servername, 'localhost');
  } finally {
    http.request = original;
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('uncaught throw drains, releases the lock, and exits 1', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const upstream = await startUpstream(async (req, res) => {
    await held;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  const exits = [];
  const beforeUncaught = process.listenerCount('uncaughtException');
  const beforeReject = process.listenerCount('unhandledRejection');
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
      options: {
        signals: true,
        exit(code) { exits.push(code); },
      },
    });
    assert.equal(process.listenerCount('uncaughtException'), beforeUncaught + 1);
    const pending = postChat(boot.port);
    await delay(30);
    const handlers = process.listeners('uncaughtException');
    handlers[handlers.length - 1](new Error('injected'));
    await delay(20);
    assert.equal(boot.proxy.server.listening, false);
    release();
    const res = await pending;
    assert.equal(res.status, 200);
    const started = Date.now();
    while (!exits.length && Date.now() - started < 2500) await delay(20);
    assert.deepEqual(exits, [1]);
    assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
    assert.equal(boot.logs.text().includes('uncaught_exception'), true);
    assert.equal(process.listenerCount('uncaughtException'), beforeUncaught);
    assert.equal(process.listenerCount('unhandledRejection'), beforeReject);
  } finally {
    release();
    if (boot) {
      try { boot.proxy.server.closeAllConnections?.(); } catch { /* ignore */ }
      try { boot.proxy.server.close(); } catch { /* ignore */ }
      await boot.proxy.close();
    }
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('second throw during drain exits immediately', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const upstream = await startUpstream(async (req, res) => {
    await held;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const exits = [];
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
      options: {
        signals: true,
        exit(code) { exits.push({ code, at: Date.now() }); },
      },
    });
    const pending = postChat(boot.port).catch(() => null);
    await delay(30);
    const handlers = process.listeners('uncaughtException');
    handlers[handlers.length - 1](new Error('first'));
    await delay(20);
    const secondAt = Date.now();
    handlers[handlers.length - 1](new Error('second'));
    assert.equal(exits.length >= 1, true);
    assert.equal(exits[0].code, 1);
    assert.ok(exits[0].at - secondAt < 200);
    const logs = boot.logs.text();
    assert.equal(logs.split('uncaught_exception').length - 1, 1);
    release();
    await pending;
  } finally {
    release();
    if (boot) {
      try { boot.proxy.server.closeAllConnections?.(); } catch { /* ignore */ }
      try { boot.proxy.server.close(); } catch { /* ignore */ }
      await boot.proxy.close();
    }
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('safety handlers install only when signals are enabled', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const before = process.listenerCount('uncaughtException');
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
    });
    assert.equal(process.listenerCount('uncaughtException'), before);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('close removes process safety handlers', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const beforeUncaught = process.listenerCount('uncaughtException');
  const beforeReject = process.listenerCount('unhandledRejection');
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
      options: { signals: true, exit() {} },
    });
    assert.equal(process.listenerCount('uncaughtException'), beforeUncaught + 1);
    assert.equal(process.listenerCount('unhandledRejection'), beforeReject + 1);
    await boot.proxy.close();
    assert.equal(process.listenerCount('uncaughtException'), beforeUncaught);
    assert.equal(process.listenerCount('unhandledRejection'), beforeReject);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

function readHttpMessage(socket, timeoutMs) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      resolve({ timedOut: true, closed: false, status: 0, headers: '', body: '' });
    }, timeoutMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const text = buf.toString('utf8');
      const split = text.indexOf('\r\n\r\n');
      if (split < 0) return;
      const headers = text.slice(0, split);
      const match = /Content-Length:\s*(\d+)/i.exec(headers);
      const need = match ? Number(match[1]) : 0;
      if (buf.length < split + 4 + need) return;
      cleanup();
      const status = Number((headers.split('\r\n')[0] || '').split(' ')[1] || 0);
      resolve({
        timedOut: false,
        closed: false,
        status,
        headers,
        body: text.slice(split + 4, split + 4 + need),
      });
    };
    const onClose = () => {
      cleanup();
      resolve({ timedOut: false, closed: true, status: 0, headers: '', body: '' });
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on('close', onClose);
  });
}

test('upstream drain resumes a paused upload', async () => {
  const upstream = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(jsonCompletion()));
    });
    req.pause();
    setTimeout(() => req.resume(), 30);
  });
  const upstreamPort = await listen(upstream);
  const gateway = await startGateway(defaultGatewayHandler);
  let boot;
  try {
    boot = await bootProxy({
      upstream: `http://127.0.0.1:${upstreamPort}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
    });
    const body = Buffer.from(`{"model":"demo","messages":[{"role":"user","content":"${'a'.repeat(2 * 1024 * 1024)}"}]}`);
    const status = await Promise.race([
      postChat(boot.port, { body }).then((res) => res.status),
      delay(1000).then(() => 0),
    ]);
    assert.equal(status, 200);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream);
    await closeServer(gateway.server);
  }
});

test('early upstream close resumes a paused 8 MB upload', async () => {
  const upstream = http.createServer((req, res) => {
    req.socket.pause();
    res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': 2, Connection: 'close' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let boot;
  let socket;
  try {
    boot = await bootProxy({
      upstream: `http://127.0.0.1:${upstreamPort}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    const prefix = '{"model":"demo","messages":[{"role":"user","content":"';
    const suffix = '"}]}';
    const pad = (8 * 1024 * 1024) - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    const body = Buffer.from(prefix + 'a'.repeat(pad) + suffix);
    assert.equal(body.length, 8 * 1024 * 1024);
    socket = net.connect(boot.port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    const firstWait = readHttpMessage(socket, 1000);
    socket.write(
      `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${boot.port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nAuthorization: ${FAKE_PROVIDER}\r\n\r\n`,
    );
    socket.write(body);
    const first = await firstWait;
    assert.equal(first.timedOut, false);
    assert.equal(first.closed, false);
    assert.equal(first.status > 0, true);

    await waitFor(() => {
      const rows = readQueue(dataDir).length;
      const unrecorded = readCounters(dataDir).unrecorded || 0;
      return rows + unrecorded >= 1 ? { rows, unrecorded } : null;
    });
    assert.equal(readQueue(dataDir).length + (readCounters(dataDir).unrecorded || 0), 1);

    const secondBody = Buffer.from('{"model":"demo","messages":[{"role":"user","content":"hi"}]}');
    const secondWait = readHttpMessage(socket, 1000);
    if (!socket.destroyed) {
      socket.write(
        `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${boot.port}\r\nContent-Type: application/json\r\nContent-Length: ${secondBody.length}\r\nAuthorization: ${FAKE_PROVIDER}\r\nConnection: close\r\n\r\n`,
      );
      socket.write(secondBody);
    }
    const second = await secondWait;
    assert.equal(second.timedOut, false);
    assert.equal(second.closed || second.status > 0, true);
    if (second.status > 0) {
      await waitFor(() => {
        const rows = readQueue(dataDir).length;
        const unrecorded = readCounters(dataDir).unrecorded || 0;
        return rows + unrecorded >= 2 ? { rows, unrecorded } : null;
      });
      assert.equal(readQueue(dataDir).length + (readCounters(dataDir).unrecorded || 0), 2);
    }
  } finally {
    if (socket) socket.destroy();
    if (boot) await boot.proxy.close();
    await closeServer(upstream);
    await closeServer(gateway.server);
  }
});

function uploadBody(size) {
  if (size === 0) return Buffer.alloc(0);
  const prefix = '{"model":"demo","messages":[{"role":"user","content":"';
  const suffix = '"}]}';
  const pad = size - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  const body = Buffer.from(prefix + 'a'.repeat(pad) + suffix);
  assert.equal(body.length, size);
  return body;
}

async function assertEarlyCloseReleases(mode, size) {
  const upstream = http.createServer((req, res) => {
    req.socket.pause();
    res.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': 2 });
    res.end('{}', () => {
      if (mode === 'fin') req.socket.end();
      else req.socket.destroy();
    });
  });
  const upstreamPort = await listen(upstream);
  const gateway = await startGateway(defaultGatewayHandler);
  let boot;
  let socket;
  try {
    boot = await bootProxy({
      upstream: `http://127.0.0.1:${upstreamPort}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
    });
    const body = uploadBody(size);
    socket = net.connect(boot.port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    const firstWait = readHttpMessage(socket, 1000);
    socket.write(
      `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${boot.port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nAuthorization: ${FAKE_PROVIDER}\r\n\r\n`,
    );
    if (body.length) socket.write(body);
    const first = await firstWait;
    assert.equal(first.timedOut, false);
    assert.equal(first.closed, false);
    assert.equal(first.status > 0, true);
    await waitFor(() => (currentObserveMemory() === 0 ? true : null), { timeout: 1000 });
    assert.equal(currentObserveMemory(), 0);
    assert.equal(socket.destroyed, false);

    const secondBody = Buffer.from('{"model":"demo","messages":[{"role":"user","content":"hi"}]}');
    const started = Date.now();
    const secondWait = readHttpMessage(socket, 1000);
    socket.write(
      `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${boot.port}\r\nContent-Type: application/json\r\nContent-Length: ${secondBody.length}\r\nAuthorization: ${FAKE_PROVIDER}\r\n\r\n`,
    );
    socket.write(secondBody);
    const second = await secondWait;
    assert.equal(second.timedOut, false);
    assert.equal(second.closed, false);
    assert.equal(second.status > 0, true);
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(currentObserveMemory(), 0);
  } finally {
    if (socket) socket.destroy();
    if (boot) await boot.proxy.close();
    await closeServer(upstream);
    await closeServer(gateway.server);
  }
}

test('clean upstream FIN releases a paused upload and keeps the socket reusable', async () => {
  for (const size of [0, 64 * 1024, 8 * 1024 * 1024, 9 * 1024 * 1024]) {
    await assertEarlyCloseReleases('fin', size);
  }
});

test('upstream RST releases a paused upload and keeps the socket reusable', async () => {
  for (const size of [0, 64 * 1024, 8 * 1024 * 1024, 9 * 1024 * 1024]) {
    await assertEarlyCloseReleases('rst', size);
  }
});

test('close detaches SIGINT and SIGTERM across repeated starts', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const beforeInt = process.listenerCount('SIGINT');
  const beforeTerm = process.listenerCount('SIGTERM');
  const boots = [];
  try {
    for (let i = 0; i < 4; i += 1) {
      const boot = await bootProxy({
        upstream: `${upstream.origin}/v1`,
        gateway: gateway.origin,
        dataDir: tmpDir(),
        options: { signals: true, exit() {} },
      });
      boots.push(boot);
      assert.equal(process.listenerCount('SIGINT'), beforeInt + 1);
      assert.equal(process.listenerCount('SIGTERM'), beforeTerm + 1);
      await boot.rawClose();
      assert.equal(process.listenerCount('SIGINT'), beforeInt);
      assert.equal(process.listenerCount('SIGTERM'), beforeTerm);
      assert.equal(boot.proxy.server.listening, false);
    }
  } finally {
    for (const boot of boots) {
      try { boot.proxy.server.closeAllConnections?.(); } catch { /* ignore */ }
      try { boot.proxy.server.close(); } catch { /* ignore */ }
    }
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('close clears the drain timer', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const armed = new Set();
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir: tmpDir(),
      options: {
        timers: {
          setTimeout(fn, ms) {
            const timer = setTimeout(fn, ms);
            if (ms === 2000) armed.add(timer);
            return timer;
          },
          clearTimeout(timer) {
            armed.delete(timer);
            clearTimeout(timer);
          },
          setInterval,
          clearInterval,
        },
      },
    });
    await boot.rawClose();
    assert.equal(armed.size, 0);
    assert.equal(boot.proxy.store.recording, false);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('shutdown timeout counts unfinished rows once', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let sawUpstream;
  const upstreamSawRequest = new Promise((resolve) => { sawUpstream = resolve; });
  const upstream = await startUpstream(async (req, res) => {
    sawUpstream();
    await held;
    if (res.writableEnded || res.destroyed) return;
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
    const pending = postChat(boot.port).catch(() => null);
    await upstreamSawRequest;
    const shutdown = boot.rawClose();
    await shutdown;
    assert.equal(boot.logs.text().includes('shutdown_unrecorded'), true);
    release();
    await pending;
    assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
    assert.equal(readQueue(dataDir).length, 0);
    assert.equal(readCounters(dataDir).unrecorded, 1);
    assert.equal(boot.logs.text().split('shutdown_unrecorded').length - 1, 1);
    assert.equal(readQueue(dataDir).length, 0);
    assert.equal(boot.proxy.store.recording, false);
    assert.equal(boot.proxy.store.saveRow({ row: { sidecar_id: 'late' } }), false);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('early shutdown timer still counts unfinished rows once', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let sawUpstream;
  const upstreamSawRequest = new Promise((resolve) => { sawUpstream = resolve; });
  const upstream = await startUpstream(async (req, res) => {
    sawUpstream();
    await held;
    if (res.writableEnded || res.destroyed) return;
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
      options: {
        timers: {
          setTimeout(fn, ms) {
            return setTimeout(fn, ms === 2000 ? 50 : ms);
          },
          clearTimeout,
          setInterval,
          clearInterval,
        },
      },
    });
    const order = [];
    const origCloseAll = boot.proxy.server.closeAllConnections.bind(boot.proxy.server);
    boot.proxy.server.closeAllConnections = () => {
      order.push('closeAll');
      return origCloseAll();
    };
    const origUnrecorded = boot.proxy.store.incrementUnrecorded.bind(boot.proxy.store);
    boot.proxy.store.incrementUnrecorded = () => {
      order.push('unrecorded');
      return origUnrecorded();
    };
    const pending = postChat(boot.port).catch(() => null);
    await upstreamSawRequest;
    await boot.rawClose();
    release();
    await pending;
    assert.equal(readQueue(dataDir).length, 0);
    assert.equal(readCounters(dataDir).unrecorded, 1);
    assert.equal(boot.logs.text().split('shutdown_unrecorded').length - 1, 1);
    assert.equal(order.indexOf('unrecorded') >= 0, true);
    assert.equal(order.indexOf('closeAll') >= 0, true);
    assert.equal(order.indexOf('unrecorded') < order.indexOf('closeAll'), true);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('concurrent close counts unfinished rows once', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let sawUpstream;
  const upstreamSawRequest = new Promise((resolve) => { sawUpstream = resolve; });
  const upstream = await startUpstream(async (req, res) => {
    sawUpstream();
    await held;
    if (res.writableEnded || res.destroyed) return;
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
    const pending = postChat(boot.port).catch(() => null);
    await upstreamSawRequest;
    const first = boot.rawClose();
    const second = boot.rawClose();
    await first;
    await second;
    release();
    await pending;
    assert.equal(readQueue(dataDir).length, 0);
    assert.equal(readCounters(dataDir).unrecorded, 1);
    assert.equal(boot.logs.text().split('shutdown_unrecorded').length - 1, 1);
    assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
  } finally {
    release();
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('SIGTERM persists a row whose decode is still running', async () => {
  const payload = zlib.gzipSync(Buffer.from(JSON.stringify(jsonCompletion({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'x'.repeat(400000) } }],
  }))));
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': payload.length,
    });
    res.end(payload);
  });
  const upstreamPort = await listen(upstream);
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  let child;
  let boot;
  try {
    if (process.platform === 'win32') {
      const exits = [];
      boot = await bootProxy({
        upstream: `http://127.0.0.1:${upstreamPort}/v1`,
        gateway: gateway.origin,
        dataDir,
        options: {
          signals: true,
          exit(code) { exits.push(code); },
        },
      });
      const res = await postChat(boot.port);
      assert.equal(res.status, 200);
      const listeners = process.listeners('SIGTERM');
      listeners[listeners.length - 1]();
      const started = Date.now();
      while (!exits.length && Date.now() - started < 2500) await delay(20);
      assert.deepEqual(exits, [0]);
    } else {
      child = spawn(process.execPath, [
        path.join(root, 'bin', 'chit402-proxy.mjs'),
        '--upstream', `http://127.0.0.1:${upstreamPort}/v1`,
        '--agent-id', AGENT_ID,
        '--port', '0',
        '--data-dir', dataDir,
        '--gateway', gateway.origin,
      ], {
        cwd: root,
        env: { ...process.env, CHIT402_SIDECAR_KEY: FAKE_SIDECAR },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('listen_timeout')), 4000);
        const check = () => {
          const match = /:(\d+)\/v1/.exec(stdout);
          if (!match) return;
          clearTimeout(timer);
          resolve(Number(match[1]));
        };
        child.stdout.on('data', check);
        check();
      });
      const res = await postChat(port);
      assert.equal(res.status, 200);
      child.kill('SIGTERM');
      const exitCode = await new Promise((resolve) => child.on('exit', (code) => resolve(code)));
      assert.equal(exitCode, 0);
    }
    assert.equal(readQueue(dataDir).length, 1);
    assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
  } finally {
    if (child && child.exitCode == null) child.kill('SIGKILL');
    if (boot) await boot.proxy.close();
    await closeServer(upstream);
    await closeServer(gateway.server);
  }
});

test('second SIGTERM during drain releases the lock and exits 1', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const upstream = await startUpstream(async (req, res) => {
    await held;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  let child;
  let boot;
  try {
    if (process.platform === 'win32') {
      const exits = [];
      boot = await bootProxy({
        upstream: `${upstream.origin}/v1`,
        gateway: gateway.origin,
        dataDir,
        options: {
          signals: true,
          exit(code) { exits.push(code); },
        },
      });
      const beforeTerm = process.listenerCount('SIGTERM');
      const pending = postChat(boot.port).catch(() => null);
      await delay(30);
      const listeners = process.listeners('SIGTERM');
      listeners[listeners.length - 1]();
      await delay(40);
      assert.equal(process.listenerCount('SIGTERM'), beforeTerm);
      listeners[listeners.length - 1]();
      assert.deepEqual(exits, [1]);
      assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
      release();
      await pending;
      const rows = readQueue(dataDir).length;
      const unrecorded = readCounters(dataDir).unrecorded || 0;
      assert.equal(rows === 1 || unrecorded >= 1, true);
      if (rows !== 1) {
        assert.equal(boot.logs.text().split('shutdown_unrecorded').length - 1, 1);
      }
    } else {
      child = spawn(process.execPath, [
        path.join(root, 'bin', 'chit402-proxy.mjs'),
        '--upstream', `${upstream.origin}/v1`,
        '--agent-id', AGENT_ID,
        '--port', '0',
        '--data-dir', dataDir,
        '--gateway', gateway.origin,
      ], {
        cwd: root,
        env: { ...process.env, CHIT402_SIDECAR_KEY: FAKE_SIDECAR },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('listen_timeout')), 4000);
        const check = () => {
          const match = /:(\d+)\/v1/.exec(stdout);
          if (!match) return;
          clearTimeout(timer);
          resolve(Number(match[1]));
        };
        child.stdout.on('data', check);
        check();
      });
      const pending = postChat(port).catch(() => null);
      await delay(40);
      child.kill('SIGTERM');
      await delay(40);
      child.kill('SIGTERM');
      const exitCode = await new Promise((resolve) => child.on('exit', (code) => resolve(code)));
      release();
      await pending;
      assert.equal(exitCode, 1);
      assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
      const rows = readQueue(dataDir).length;
      const unrecorded = readCounters(dataDir).unrecorded || 0;
      assert.equal(rows === 1 || unrecorded >= 1, true);
      if (rows !== 1) {
        assert.equal(`${stdout}\n${stderr}`.split('shutdown_unrecorded').length - 1, 1);
      }
      assert.equal(stderr.split('shutdown_forced').length - 1, 1);
    }
  } finally {
    release();
    if (child && child.exitCode == null) child.kill('SIGKILL');
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

async function assertTicketSettled(options) {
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
      options,
    });
    const result = await postChat(boot.port).catch(() => null);
    if (options.failLocalWrite) assert.equal(result, null);
    else assert.equal(result.status, 502);
    const started = Date.now();
    await boot.rawClose();
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(readQueue(dataDir).length, 0);
    assert.equal(readCounters(dataDir).unrecorded || 0, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
}

test('failed upstream creation settles the shutdown ticket', async () => {
  await assertTicketSettled({ failUpstreamCreate: true });
  await assertTicketSettled({ failUpstreamCreate: true, failLocalWrite: true });
});


