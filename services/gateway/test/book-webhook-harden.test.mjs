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
  ];
  for (const url of blocked) {
    assert.throws(() => validateWebhookUrl(url), /not allowed|credentials|localhost/, url);
  }
  assert.doesNotThrow(() => validateWebhookUrl('https://hooks.example/chit'));
  assert.doesNotThrow(() => validateWebhookUrl('https://8.8.8.8/hook'));
  process.env.NODE_ENV = prev;
});

test('validateStoredWebhookUrl still loads an older private https row that save now refuses', () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  assert.doesNotThrow(() => validateStoredWebhookUrl('https://10.1.2.3/legacy'));
  assert.throws(() => validateWebhookUrl('https://10.1.2.3/legacy'), /not allowed/);
  process.env.NODE_ENV = prev;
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
  assert.equal(isBlockedWebhookAddress('10.0.0.1'), true);
  assert.equal(isBlockedWebhookAddress('127.0.0.1'), true);
  assert.equal(isBlockedWebhookAddress('127.0.0.1', { allowLoopback: true }), false);
  assert.equal(isBlockedWebhookAddress('169.254.169.254'), true);
  assert.equal(isBlockedWebhookAddress('100.64.0.1'), true);
  assert.equal(isBlockedWebhookAddress('192.168.1.1'), true);
  assert.equal(isBlockedWebhookAddress('8.8.8.8'), false);
  assert.equal(isBlockedWebhookAddress('172.15.0.1'), false);
  assert.equal(isBlockedWebhookAddress('172.32.0.1'), false);
  assert.equal(isBlockedWebhookAddress('100.63.0.1'), false);
  assert.equal(isBlockedWebhookAddress('100.128.0.1'), false);
  assert.equal(isBlockedWebhookAddress('192.167.0.1'), false);
  assert.equal(isBlockedWebhookAddress('11.0.0.1'), false);
  assert.equal(isBlockedWebhookAddress('::1'), true);
  assert.equal(isBlockedWebhookAddress('::1', { allowLoopback: true }), false);
  assert.equal(isBlockedWebhookAddress('::ffff:192.168.0.1'), true);
  assert.equal(isBlockedWebhookAddress('[::ffff:10.0.0.1]'), true);
  assert.equal(isBlockedWebhookAddress('2001:4860:4860::8888'), false);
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
  assert.equal(hits, 2);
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
  const res = await deliverBookWebhook('https://hooks.example/chit', envelope, 's', 't-dns', {
    lookup: async () => [{ address: '10.0.0.9', family: 4 }],
  });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /blocked address/);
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
    lookup: async () => {
      lookups += 1;
      if (lookups === 1) return [{ address: '127.0.0.1', family: 4 }];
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
  for (const name of ['x-chit-ingest-key']) {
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
  assert.equal(JSON.parse(received.body).schema, BOOK_WEBHOOK_SCHEMA);
});
