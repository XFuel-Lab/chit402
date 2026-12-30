/**
 * Book webhook URL blocking, DNS pin, redirect refusal, delivery id, and log host-only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Writable } from 'node:stream';
import pino from 'pino';
import {
  validateWebhookUrl,
  validateStoredWebhookUrl,
  isBlockedWebhookAddress,
  deliverBookWebhook,
  buildBookWebhookEnvelope,
  scheduleBookWebhook,
  BookWebhookRegistry,
  BOOK_WEBHOOK_SCHEMA,
  pinnedAddressLookup,
  assertWebhookDeliveryTarget,
  webhookStatusIsSuccess,
  webhookStatusIsRedirect,
  BOOK_WEBHOOK_DELIVERY_TIMEOUT_MS,
  webhookUrlHost,
  webhookConnectPort,
} from '../src/book-webhook.js';
import { LOG_REDACT } from '../src/logger.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

test('validateWebhookUrl blocks private, loopback, link-local, CGNAT, multicast, metadata, mapped, and credential URLs in production', () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const blocked = [
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://[::1]/hook',
    'https://10.0.0.8/hook',
    'https://192.168.0.9/hook',
    'https://172.16.4.1/hook',
    'https://100.64.1.2/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://0.0.0.0/hook',
    'https://224.0.0.1/hook',
    'https://[::]/hook',
    'https://[fc00::1]/hook',
    'https://[fe80::1]/hook',
    'https://[ff02::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:10.1.2.3]/hook',
    'https://[fd00:ec2::254]/hook',
    'https://user:secret@hooks.example/path',
    'https://user@hooks.example/path',
    'https://:secret@hooks.example/path',
    'https://localhost./hook',
    'https://foo.localhost./hook',
    'https://192.0.0.1/hook',
    'https://192.0.2.1/hook',
    'https://192.88.99.1/hook',
    'https://198.18.0.1/hook',
    'https://198.51.100.1/hook',
    'https://203.0.113.1/hook',
    'https://[2001:db8::1]/hook',
    'https://[2001::1]/hook',
    'https://[2002::1]/hook',
    'https://[3fff::1]/hook',
    'https://[64:ff9b::808:808]/hook',
    'https://[::8.8.8.8]/hook',
    'https://[::ffff:0:808:808]/hook',
    'https://[fec0::1]/hook',
    'https://[100::1]/hook',
  ];
  for (const url of blocked) {
    assert.throws(() => validateWebhookUrl(url), /not allowed|credentials|localhost/, url);
  }
  assert.doesNotThrow(() => validateWebhookUrl('https://hooks.example/chit'));
  assert.doesNotThrow(() => validateWebhookUrl('https://8.8.8.8/hook'));
  assert.doesNotThrow(() => validateWebhookUrl('https://[2001:4860:4860::8888]/hook'));
  assert.doesNotThrow(() => validateWebhookUrl('https://[::ffff:8.8.8.8]/hook'));
  assert.doesNotThrow(() => validateWebhookUrl('https://[::ffff:200.1.2.3]/hook'));
  assert.throws(() => validateWebhookUrl(''), /url is required/);
  assert.throws(() => validateWebhookUrl(null), /url is required/);
  assert.throws(() => validateWebhookUrl(12), /url is required/);
  process.env.NODE_ENV = prev;
});

test('validateWebhookUrl allows loopback only while test switches are on', () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  assert.doesNotThrow(() => validateWebhookUrl('http://127.0.0.1/hook'));
  assert.doesNotThrow(() => validateWebhookUrl('http://[::1]/hook'));
  process.env.NODE_ENV = 'production';
  assert.throws(() => validateWebhookUrl('https://127.0.0.1/hook'), /localhost/);
  assert.throws(() => validateWebhookUrl('https://[::1]/hook'), /localhost/);
  process.env.NODE_ENV = prev;
});

test('validateStoredWebhookUrl still loads an older private https row that save now refuses', () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  assert.doesNotThrow(() => validateStoredWebhookUrl('https://10.1.2.3/legacy'));
  assert.throws(() => validateWebhookUrl('https://10.1.2.3/legacy'), /not allowed/);
  assert.doesNotThrow(() => validateStoredWebhookUrl('https://localhost./legacy'));
  assert.throws(() => validateWebhookUrl('https://localhost./legacy'), /localhost/);
  assert.throws(() => validateStoredWebhookUrl('https://localhost/legacy'), /localhost/);
  assert.throws(() => validateStoredWebhookUrl('https://127.0.0.1/legacy'), /localhost/);
  assert.doesNotThrow(() => validateStoredWebhookUrl('https://[::1]/legacy'));
  assert.throws(() => validateWebhookUrl('https://[::1]/legacy'), /localhost/);
  process.env.NODE_ENV = prev;
});

test('a persisted https://[::1]/h row still boots and delivery to it is refused', async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'book-webhook-v6-boot-'));
  const now = Date.now();
  const row = (agentId, url) => ({
    agent_id: agentId,
    url,
    secret: `secret-${agentId}`,
    events: ['collected'],
    enabled: true,
    createdAt: now,
    updatedAt: now,
    deliveries: 0,
    failures: 0,
    lastStatus: null,
    lastError: null,
  });
  fs.writeFileSync(path.join(dir, 'book-webhooks.json'), JSON.stringify({
    version: 1,
    webhooks: {
      1: row(1, 'https://[::1]/h'),
      2: row(2, 'https://hooks.example/h'),
    },
  }));
  try {
    const registry = new BookWebhookRegistry({ dir, persist: true });
    assert.equal(registry.get(1).url, 'https://[::1]/h');
    assert.equal(registry.get(2).url, 'https://hooks.example/h');
    const delivered = await deliverBookWebhook(registry.get(1).url, {
      schema: BOOK_WEBHOOK_SCHEMA,
      delivery_id: 'v6-boot',
      event: 'collected',
      agent_id: 1,
      task_id: 't-v6-boot',
    }, registry.get(1).secret, 't-v6-boot');
    assert.equal(delivered.ok, false);
    assert.match(String(delivered.error), /localhost|not allowed/);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test('stored webhook file with a legacy private URL still boots', () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'book-webhook-legacy-'));
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'book-webhooks.json'), JSON.stringify({
    version: 1,
    webhooks: {
      1: {
        agent_id: 1,
        url: 'https://10.9.8.7/legacy-hook',
        secret: 'legacy-secret',
        events: ['collected'],
        enabled: true,
        createdAt: now,
        updatedAt: now,
        deliveries: 0,
        failures: 0,
        lastStatus: null,
        lastError: null,
      },
    },
  }));
  const registry = new BookWebhookRegistry({ dir, persist: true });
  assert.equal(registry.get(1).url, 'https://10.9.8.7/legacy-hook');
  process.env.NODE_ENV = prev;
});

test('isBlockedWebhookAddress covers IPv4 and IPv6 ranges', () => {
  const blocked = [
    '0.0.0.0', '0.255.255.255',
    '10.0.0.0', '10.255.255.255',
    '100.64.0.0', '100.127.255.255',
    '127.0.0.1', '127.255.255.255',
    '169.254.0.0', '169.254.255.255',
    '172.16.0.0', '172.31.255.255',
    '192.0.0.0', '192.0.0.255',
    '192.0.2.0', '192.0.2.255',
    '192.31.196.0', '192.31.196.255',
    '192.52.193.0', '192.52.193.255',
    '192.88.99.0', '192.88.99.255',
    '192.168.0.0', '192.168.255.255',
    '192.175.48.0', '192.175.48.255',
    '198.18.0.0', '198.19.255.255',
    '198.51.100.0', '198.51.100.255',
    '203.0.113.0', '203.0.113.255',
    '224.0.0.0', '239.255.255.255',
    '240.0.0.0', '255.255.255.255',
    '::', '::1',
    '::ffff:192.168.0.1', '[::ffff:10.0.0.1]', '::ffff:192.0.2.1',
    '64:ff9b::808:808', '::8.8.8.8', '::ffff:0:808:808',
    'fc00::1', 'fd00:ec2::254', 'fe80::1', 'fec0::1', 'ff02::1', '100::1',
    '2001::1', '2001:1ff::1', '2001:db8::1', '2001:db8:8000::1', '2002::1', '2002:8000::1', '3fff::1', '3fff:fff::1',
    '1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '4000::1',
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedWebhookAddress(ip), true, ip);
  }
  const allowed = [
    '1.0.0.0', '9.255.255.255', '11.0.0.0',
    '100.63.255.255', '100.128.0.0',
    '169.253.255.255', '169.255.0.0',
    '172.15.255.255', '172.32.0.0',
    '192.0.1.0', '192.0.3.0',
    '192.31.195.255', '192.31.197.0',
    '192.52.192.255', '192.52.194.0',
    '192.88.98.255', '192.88.100.0',
    '192.167.255.255', '192.169.0.0',
    '192.175.47.255', '192.175.49.0',
    '198.17.255.255', '198.20.0.0',
    '198.51.99.255', '198.51.101.0',
    '203.0.112.255', '203.0.114.0',
    '8.8.8.8', '1.1.1.1',
    '2000::1', '2001:200::1', '2001:db9::1', '2003::1', '3fff:1000::1',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '::ffff:200.1.2.3',
    'hooks.example',
  ];
  for (const ip of allowed) {
    assert.equal(isBlockedWebhookAddress(ip), false, ip);
  }
  assert.equal(isBlockedWebhookAddress('127.0.0.1', { allowLoopback: true }), false);
  assert.equal(isBlockedWebhookAddress('127.255.255.255', { allowLoopback: true }), false);
  assert.equal(isBlockedWebhookAddress('::1', { allowLoopback: true }), false);
  assert.equal(isBlockedWebhookAddress('::ffff:127.0.0.1', { allowLoopback: true }), false);
  assert.equal(isBlockedWebhookAddress('::ffff:192.0.2.1'), true);
  assert.equal(isBlockedWebhookAddress('::ffff:c000:201'), true);
  assert.equal(isBlockedWebhookAddress('::ffff:192.0.0.255'), true);
  assert.equal(isBlockedWebhookAddress('::ffff:c000:ff'), true);
  assert.equal(isBlockedWebhookAddress('10.0.0.1', { allowLoopback: true }), true);
  assert.equal(isBlockedWebhookAddress(''), true);
});

test('deliverBookWebhook sends X-Chit-Delivery-Id and does not follow redirects', async () => {
  let hits = 0;
  let deliveryId = null;
  let redirected = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    deliveryId = req.headers['x-chit-delivery-id'];
    if (req.url === '/hook') {
      res.writeHead(302, { Location: '/next' });
      res.end('no');
      return;
    }
    redirected += 1;
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'deliv-123',
    event: 'collected',
    agent_id: 1,
    task_id: 't-redir',
  };
  const res = await deliverBookWebhook(`http://127.0.0.1:${port}/hook`, envelope, 'redir-secret', 't-redir');
  server.close();
  assert.equal(res.ok, false);
  assert.equal(res.status, null);
  assert.match(String(res.error), /HTTP 302/);
  assert.equal(hits, 1);
  assert.equal(redirected, 0);
  assert.equal(deliveryId, 'deliv-123');
});

test('deliverBookWebhook refuses a hostname that resolves to a private address', async () => {
  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'dns-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-dns',
  };
  let lookups = 0;
  const res = await deliverBookWebhook('https://hooks.example/chit', envelope, 's', 't-dns', {
    lookup: async () => {
      lookups += 1;
      return [{ address: '10.0.0.9', family: 4 }];
    },
  });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /blocked address/);
  assert.equal(lookups, 1);
});

test('assertWebhookDeliveryTarget treats a resolved address that is not an IP literal as blocked', async () => {
  await assert.rejects(
    () => assertWebhookDeliveryTarget('https://hooks.example/chit', {
      lookup: async () => [{ address: 'not-an-ip', family: 4 }],
    }),
    /blocked address/,
  );
});

test('deliverBookWebhook pins the checked address so a later lookup cannot rebind', async () => {
  let seenHost = null;
  const server = http.createServer((req, res) => {
    seenHost = req.headers.host;
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  let lookups = 0;
  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'pin-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-pin',
  };
  const res = await deliverBookWebhook(`http://pin.example:${port}/hook`, envelope, 'pin-secret', 't-pin', {
    lookup: async (_host, opts) => {
      lookups += 1;
      assert.equal(opts && opts.all, true);
      if (lookups === 1) return [{ address: '127.0.0.1' }, { address: '' }, null];
      return [{ address: '10.0.0.9', family: 4 }];
    },
  });
  server.close();
  assert.equal(res.ok, true);
  assert.equal(lookups, 1);
  assert.equal(seenHost, `pin.example:${port}`);
});

test('unverified envelope hides amount the same way /book does', () => {
  const envelope = buildBookWebhookEnvelope({
    agent_id: 3,
    task_id: 'uv-1',
    evidence: 'ARRIVAL_UNVERIFIED',
    collected: false,
    amount: '9999',
    payment_ref: 'base:0xuv',
    arrival_status: 'unverified',
    hub: 'pool',
    model: 'auto',
    recorded_at: '2026-12-17T12:00:00.000Z',
  }, 'https://api.chit402.com');
  assert.equal(envelope.event, 'settle');
  assert.equal(envelope.amount, null);
  assert.equal(envelope.hub, 'pool');
  assert.equal(envelope.model, 'auto');
});

test('scheduleBookWebhook skips a row /book would hide', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  const registry = new BookWebhookRegistry();
  registry.upsert(4, { url: `http://127.0.0.1:${port}/hook`, secret: 's', events: ['collected'] });
  scheduleBookWebhook({
    agent_id: 4,
    task_id: 'hidden-1',
    evidence: 'collected',
    collected: false,
    rail: 'usdc',
    amount: '1000',
  }, { registry, baseUrl: 'https://api.chit402.com' });
  await new Promise((r) => setTimeout(r, 80));
  server.close();
  assert.equal(hits, 0);
});

test('webhook delivery logs host only, never the full URL', async () => {
  const src = fs.readFileSync(new URL('../src/book-webhook.js', import.meta.url), 'utf8');
  assert.equal(src.includes('logger.warn({ url,'), false);
  assert.equal(src.includes('{ host,'), true);
  const secretPath = '/hooks/slack/T000/B000/super-secret-path';
  const server = http.createServer((_req, res) => {
    res.writeHead(500).end('no');
  });
  await listen(server);
  const { port } = server.address();
  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'log-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-log',
  };
  await deliverBookWebhook(`http://127.0.0.1:${port}${secretPath}`, envelope, 's', 't-log');
  server.close();
});

test('LOG_REDACT redacts x-chit-ingest-key in the same forms as the other headers', () => {
  const key = 'dummy-ingest-key-0000';
  for (const name of ['x-chit-ingest-key', 'X-Chit-Ingest-Key', 'X-CHIT-INGEST-KEY']) {
    assert.equal(LOG_REDACT.paths.includes(name), true, name);
    assert.equal(LOG_REDACT.paths.includes(`req.headers["${name}"]`), true, name);
    assert.equal(LOG_REDACT.paths.includes(`headers["${name}"]`), true, name);
    assert.equal(LOG_REDACT.paths.includes(`res.headers["${name}"]`), true, name);
  }
  const forms = [
    { 'x-chit-ingest-key': key },
    { req: { headers: { 'x-chit-ingest-key': key } } },
    { headers: { 'x-chit-ingest-key': key } },
    { res: { headers: { 'x-chit-ingest-key': key } } },
    { 'X-Chit-Ingest-Key': key },
    { req: { headers: { 'X-Chit-Ingest-Key': key } } },
    { headers: { 'X-Chit-Ingest-Key': key } },
    { res: { headers: { 'X-Chit-Ingest-Key': key } } },
    { 'X-CHIT-INGEST-KEY': key },
    { req: { headers: { 'X-CHIT-INGEST-KEY': key } } },
    { headers: { 'X-CHIT-INGEST-KEY': key } },
    { res: { headers: { 'X-CHIT-INGEST-KEY': key } } },
  ];
  for (const fields of forms) {
    const lines = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const log = pino({ redact: LOG_REDACT }, stream);
    log.info(fields, 'ingest');
    const text = lines.join('');
    assert.equal(text.includes(key), false, text);
    assert.match(text, /Redacted/);
  }
});

test('successful delivery still signs X-Chit-Signature and keeps envelope schema', async () => {
  let received = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received = { headers: req.headers, body };
      res.writeHead(200).end('ok');
    });
  });
  await listen(server);
  const { port } = server.address();
  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'sig-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-sig',
  };
  const secret = 'sig-secret';
  const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, envelope, secret, 't-sig');
  server.close();
  assert.equal(res.ok, true);
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(JSON.stringify(envelope)).digest('hex')}`;
  assert.equal(received.headers['x-chit-signature'], expected);
  assert.equal(received.headers['x-xfuel-signature'], expected);
  assert.equal(received.headers['x-chit-delivery-id'], 'sig-1');
  assert.equal(received.headers['x-chit-event'], 'collected');
  assert.equal(JSON.parse(received.body).schema, BOOK_WEBHOOK_SCHEMA);
});

test('missing webhook event is sent as an empty header', async () => {
  let eventHeader = 'missing';
  const server = http.createServer((req, res) => {
    eventHeader = req.headers['x-chit-event'];
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'evt-1',
    agent_id: 1,
    task_id: 't-evt',
  }, 's', 't-evt');
  server.close();
  assert.equal(res.ok, true);
  assert.equal(eventHeader, '');
});

test('default delivery deadline is 10000 ms', () => {
  assert.equal(BOOK_WEBHOOK_DELIVERY_TIMEOUT_MS, 10000);
  assert.equal(webhookUrlHost('https://hooks.example/chit'), 'hooks.example');
  assert.equal(webhookUrlHost('not a url'), null);
  assert.equal(webhookConnectPort(new URL('https://hooks.example/chit')), 443);
  assert.equal(webhookConnectPort(new URL('http://hooks.example/chit')), 80);
  assert.equal(webhookConnectPort(new URL('https://hooks.example:8443/chit')), 8443);
});

test('pinnedAddressLookup supports options.all true, options.all false, and a bare callback', async () => {
  const lookup = pinnedAddressLookup('127.0.0.1', 4);
  const all = await new Promise((resolve, reject) => {
    lookup('pin.example', { all: true }, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
  assert.deepEqual(all, [{ address: '127.0.0.1', family: 4 }]);
  const one = await new Promise((resolve, reject) => {
    lookup('pin.example', { all: false }, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(one, { address: '127.0.0.1', family: 4 });
  const bare = await new Promise((resolve, reject) => {
    lookup('pin.example', (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(bare, { address: '127.0.0.1', family: 4 });
});

test('delivery status boundaries 199 200 299 300 399 400 and retry counts', async () => {
  assert.equal(webhookStatusIsSuccess(199), false);
  assert.equal(webhookStatusIsSuccess(200), true);
  assert.equal(webhookStatusIsSuccess(299), true);
  assert.equal(webhookStatusIsSuccess(300), false);
  assert.equal(webhookStatusIsRedirect(299), false);
  assert.equal(webhookStatusIsRedirect(300), true);
  assert.equal(webhookStatusIsRedirect(399), true);
  assert.equal(webhookStatusIsRedirect(400), false);
  const cases = [
    { status: 200, ok: true, hits: 1 },
    { status: 299, ok: true, hits: 1 },
    { status: 300, ok: false, hits: 1 },
    { status: 399, ok: false, hits: 1 },
    { status: 400, ok: false, hits: 2 },
  ];
  for (const row of cases) {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(row.status).end('x');
    });
    await listen(server);
    const { port } = server.address();
    const envelope = {
      schema: BOOK_WEBHOOK_SCHEMA,
      delivery_id: `st-${row.status}`,
      event: 'collected',
      agent_id: 1,
      task_id: `t-${row.status}`,
    };
    const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, envelope, 's', `t-${row.status}`);
    server.close();
    assert.equal(res.ok, row.ok, String(row.status));
    assert.equal(hits, row.hits, String(row.status));
    if (row.ok) assert.equal(res.status, row.status);
    else {
      assert.equal(res.status, null);
      assert.match(String(res.error), new RegExp(`HTTP ${row.status}`));
    }
  }
});

test('each delivery attempt sends Content-Length and destroys the response after headers', async () => {
  let contentLength = null;
  let ended = false;
  let late = null;
  const server = http.createServer((req, res) => {
    contentLength = req.headers['content-length'];
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200);
      res.flushHeaders();
      late = setTimeout(() => {
        ended = true;
        res.end('later');
      }, 400);
    });
  });
  await listen(server);
  const { port } = server.address();
  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'len-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-len',
  };
  const body = JSON.stringify(envelope);
  const started = Date.now();
  try {
    const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, envelope, 's', 't-len', { timeoutMs: 250 });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, true);
    assert.equal(contentLength, String(Buffer.byteLength(body)));
    assert.equal(elapsed < 350, true, String(elapsed));
    assert.equal(ended, false);
  } finally {
    if (late) clearTimeout(late);
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('timeoutMs of 1 is honored and a late lookup cannot deliver after the deadline', async () => {
  const started = Date.now();
  const fast = await deliverBookWebhook('https://hooks.example/chit', {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'to-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-to-1',
  }, 's', 't-to-1', {
    timeoutMs: 1,
    lookup: () => new Promise(() => {}),
  });
  assert.equal(fast.ok, false);
  assert.match(String(fast.error), /timeout/);
  assert.equal(Date.now() - started < 1500, true);

  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  const late = await deliverBookWebhook(`http://late.example:${port}/hook`, {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'to-late',
    event: 'collected',
    agent_id: 1,
    task_id: 't-late',
  }, 's', 't-late', {
    timeoutMs: 40,
    lookup: async () => {
      await new Promise((r) => setTimeout(r, 120));
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  await new Promise((r) => setTimeout(r, 150));
  server.close();
  assert.equal(late.ok, false);
  assert.match(String(late.error), /timeout/);
  assert.equal(hits, 0);
});

test('a 500 response retries after the delay and clips a long delivery error', async () => {
  const hitsAt = [];
  const server = http.createServer((_req, res) => {
    hitsAt.push(Date.now());
    res.writeHead(500).end('no');
  });
  await listen(server);
  const { port } = server.address();
  const started = Date.now();
  const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'retry-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-retry',
  }, 's', 't-retry');
  const elapsed = Date.now() - started;
  server.close();
  assert.equal(res.ok, false);
  assert.equal(hitsAt.length, 2);
  assert.equal(hitsAt[1] - hitsAt[0] >= 450, true, String(hitsAt[1] - hitsAt[0]));
  assert.equal(elapsed < 900, true, String(elapsed));

  const long = await deliverBookWebhook('https://hooks.example/chit', {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'long-1',
    agent_id: 1,
    task_id: 't-long',
  }, 's', 't-long', {
    lookup: async () => {
      throw new Error('x'.repeat(200));
    },
  });
  assert.equal(long.ok, false);
  assert.equal(String(long.error).length, 160);

  const blank = await deliverBookWebhook('https://hooks.example/chit', {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'blank-1',
    agent_id: 1,
    task_id: 't-blank',
  }, 's', 't-blank', {
    lookup: async () => {
      throw new Error('');
    },
  });
  assert.equal(blank.ok, false);
  assert.equal(blank.error, 'delivery error');
});

test('a hard wall-clock deadline covers DNS lookup and response headers', async () => {
  const dnsStarted = Date.now();
  const dnsRes = await deliverBookWebhook('https://hooks.example/chit', {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'to-dns',
    event: 'collected',
    agent_id: 1,
    task_id: 't-dns-to',
  }, 's', 't-dns-to', {
    timeoutMs: 60,
    lookup: () => new Promise(() => {}),
  });
  const dnsElapsed = Date.now() - dnsStarted;
  assert.equal(dnsRes.ok, false);
  assert.match(String(dnsRes.error), /timeout/);
  assert.equal(dnsElapsed < 1500, true, String(dnsElapsed));

  const server = http.createServer(() => {});
  await listen(server);
  const { port } = server.address();
  const headerStarted = Date.now();
  const headerRes = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'to-hdr',
    event: 'collected',
    agent_id: 1,
    task_id: 't-hdr-to',
  }, 's', 't-hdr-to', { timeoutMs: 60 });
  const headerElapsed = Date.now() - headerStarted;
  server.close();
  assert.equal(headerRes.ok, false);
  assert.match(String(headerRes.error), /timeout/);
  assert.equal(headerElapsed < 1500, true, String(headerElapsed));
});

test('successful delivery clears the attempt timer', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const started = Date.now();
  const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'clr-1',
    event: 'collected',
    agent_id: 1,
    task_id: 't-clr',
  }, 's', 't-clr', { timeoutMs: 400 });
  const elapsed = Date.now() - started;
  const after = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  server.close();
  assert.equal(res.ok, true);
  assert.equal(elapsed < 300, true, String(elapsed));
  assert.equal(after <= before, true, `${before} -> ${after}`);
});

test('timeoutMs 0 falls back to the default and still delivers', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200).end('ok');
  });
  await listen(server);
  const { port } = server.address();
  const res = await deliverBookWebhook(`http://127.0.0.1:${port}/h`, {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id: 'to-0',
    event: 'collected',
    agent_id: 1,
    task_id: 't-to-0',
  }, 's', 't-to-0', { timeoutMs: 0 });
  server.close();
  assert.equal(res.ok, true);
});
