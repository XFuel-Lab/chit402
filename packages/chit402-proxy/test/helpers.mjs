import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { start } from '../src/index.js';
import { requestDigest, responseDigest } from '../src/observe.js';

export const FAKE_PROVIDER = 'Bearer DUMMY_PROVIDER_KEY_abc';
export const FAKE_SIDECAR = 'chit_sc_DUMMY_SIDECAR_KEY_xyz';
export const AGENT_ID = '123';

export function tmpDir(prefix = 'chit402-proxy-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

export function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
  });
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(fn, { timeout = 1500, interval = 20 } = {}) {
  const startAt = Date.now();
  while (Date.now() - startAt < timeout) {
    const value = await fn();
    if (value) return value;
    await delay(interval);
  }
  const value = await fn();
  assert.ok(value, 'timed out waiting for condition');
  return value;
}

export function readQueue(dataDir) {
  const file = path.join(dataDir, 'queue.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export function readArchive(dataDir) {
  const file = path.join(dataDir, 'archive.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export function readCounters(dataDir) {
  const file = path.join(dataDir, 'counters.json');
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function httpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null, host = '127.0.0.1' }) {
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
  const hdrs = { Host: `${host}:${port}`, ...headers };
  if (payload && !Object.keys(hdrs).some((key) => key.toLowerCase() === 'content-length')) {
    hdrs['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port,
      method,
      path: reqPath,
      headers: hdrs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks),
        });
      });
      res.on('aborted', () => reject(new Error('response_aborted')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(4000, () => {
      req.destroy();
      reject(new Error('request_timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export function collectLogs() {
  const lines = [];
  const stream = {
    write(chunk) {
      lines.push(String(chunk));
      return true;
    },
  };
  return { lines, stream, text() { return lines.join(''); } };
}

export async function startUpstream(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        body,
      });
      handler(req, res, body, seen);
    });
  });
  const port = await listen(server);
  return { server, port, seen, origin: `http://127.0.0.1:${port}` };
}

export async function startGateway(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        json: null,
      };
      try { entry.json = JSON.parse(body.toString('utf8') || 'null'); } catch { entry.json = null; }
      seen.push(entry);
      handler(req, res, entry, seen);
    });
  });
  const port = await listen(server);
  return { server, port, seen, origin: `http://127.0.0.1:${port}` };
}

export function defaultGatewayHandler(req, res, entry) {
  if (req.method !== 'POST' || !String(req.url || '').includes('/book/sidecar')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
    return;
  }
  const rows = entry.json && Array.isArray(entry.json.rows) ? entry.json.rows : [];
  const receipts = rows.map((row) => ({
    sidecar_id: row.sidecar_id,
    call_id: row.call_id,
    attempt_index: row.attempt_index,
    receipt_id: `sidecar-${crypto.randomBytes(16).toString('hex')}`,
    idempotent: false,
  }));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, receipts, pilot_free: true, stamp_charged: false }));
}

export function jsonCompletion(overrides = {}) {
  return {
    id: 'gen_dummy_1',
    model: 'demo',
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    ...overrides,
  };
}

export async function bootProxy({
  upstream,
  gateway,
  dataDir,
  extraArgs = [],
  env = {},
  options = {},
} = {}) {
  const logs = collectLogs();
  const argv = [
    '--upstream', upstream,
    '--agent-id', AGENT_ID,
    '--port', '0',
    '--data-dir', dataDir,
    '--gateway', gateway,
    ...extraArgs,
  ];
  const proxy = await start({
    argv,
    env: { CHIT402_SIDECAR_KEY: FAKE_SIDECAR, ...env },
    stdin: { isTTY: false },
    stdout: logs.stream,
    stderr: logs.stream,
    flushMs: options.flushMs ?? 60_000,
    uploadTimeoutMs: options.uploadTimeoutMs ?? 1000,
    ...options,
  });
  const close = proxy.close.bind(proxy);
  proxy.close = async () => {
    try {
      await close();
    } finally {
      try { proxy.server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        proxy.server.close(() => resolve());
        setTimeout(resolve, 50);
      });
    }
  };
  const addr = proxy.address();
  return { proxy, port: addr.port, logs, dataDir, rawClose: close };
}

export function chatBody(extra = {}) {
  return JSON.stringify({ model: 'demo', messages: [{ role: 'user', content: 'hi' }], ...extra });
}

export async function postChat(port, { body, headers = {}, path = '/v1/chat/completions' } = {}) {
  return httpRequest({
    port,
    method: 'POST',
    path,
    headers: {
      'Content-Type': 'application/json',
      Authorization: FAKE_PROVIDER,
      ...headers,
    },
    body: body ?? chatBody(),
  });
}

export function decodeSalt(hex) {
  return Buffer.from(hex, 'hex');
}

export { requestDigest, responseDigest };
