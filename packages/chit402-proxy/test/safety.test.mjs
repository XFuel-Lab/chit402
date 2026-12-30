import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
  delay,
} from './helpers.mjs';
import { parseUpstream } from '../src/config.js';
import { pairsToOutgoing, tlsServername, stripHeaders } from '../src/forward.js';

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

