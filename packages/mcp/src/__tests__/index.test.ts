import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { bearerMatches, runHttp } from '../index.js';
import { DEFAULT_API_URL, parseArgs } from '../config.js';

function rawRequest(
  port: number,
  opts: {
    method?: string;
    path?: string;
    host?: string;
    origin?: string;
    authorization?: string;
    body?: string;
  },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.host) headers.host = opts.host;
    if (opts.origin) headers.origin = opts.origin;
    if (opts.authorization) headers.authorization = opts.authorization;
    if (opts.body != null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(opts.body));
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: opts.path ?? '/health',
      method: opts.method ?? 'GET',
      headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk as Buffer));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    if (opts.body != null) req.write(opts.body);
    req.end();
  });
}

test('the bearer check uses a length guard and timingSafeEqual', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, '../index.ts'), 'utf8');
  assert.match(source, /return timingSafeEqual\(left, right\)/);
  assert.match(source, /left\.length !== right\.length/);
  assert.match(source, /!bearerMatches\(token, config\.httpAuthToken\)/);
  const listen = source.slice(source.indexOf('app.listen'));
  assert.match(listen, /app\.listen\(config\.port, config\.host/);
});

test('bearerMatches accepts the right token and rejects a wrong one', () => {
  assert.equal(bearerMatches('right-token', 'right-token'), true);
  assert.equal(bearerMatches('wrong-token', 'right-token'), false);
  assert.equal(bearerMatches('right-toke', 'right-token'), false);
  assert.equal(bearerMatches('', 'right-token'), false);
});

test('listen binds the configured host, default 127.0.0.1, and auth runs before the body', async () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.config.host, '127.0.0.1');
  assert.equal(defaults.config.apiUrl, DEFAULT_API_URL);

  const server = await runHttp({
    apiUrl: DEFAULT_API_URL,
    apiKey: '',
    transport: 'http',
    port: 0,
    host: '127.0.0.1',
    httpAuthToken: 'right-token',
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    assert.equal(address.address, '127.0.0.1');
    const port = address.port;

    const health = await rawRequest(port, { path: '/health' });
    assert.equal(health.status, 200);
    assert.match(health.body, /chit402-mcp/);
    assert.doesNotMatch(health.body, /stack|node_modules|\.ts:/);

    const rebound = await rawRequest(port, { path: '/health', host: 'evil.example' });
    assert.equal(rebound.status, 403);
    assert.match(rebound.body, /Forbidden host/);

    const origin = await rawRequest(port, { path: '/health', origin: 'http://evil.example' });
    assert.equal(origin.status, 403);

    const lookalike = await rawRequest(port, { path: '/health', host: 'localhost.evil.com' });
    assert.equal(lookalike.status, 403);

    const wrong = await rawRequest(port, {
      method: 'POST',
      path: '/mcp',
      authorization: 'Bearer wrong-token',
      body: '{',
    });
    assert.equal(wrong.status, 401);
    assert.doesNotMatch(wrong.body, /Invalid JSON/);
    assert.doesNotMatch(wrong.body, /stack|node_modules|\/agent\//);

    const short = await rawRequest(port, {
      method: 'POST',
      path: '/mcp',
      authorization: 'Bearer right',
      body: '{',
    });
    assert.equal(short.status, 401);
    assert.doesNotMatch(short.body, /stack|node_modules|\.ts:/);

    const badJson = await rawRequest(port, {
      method: 'POST',
      path: '/mcp',
      authorization: 'Bearer right-token',
      body: '{',
    });
    assert.equal(badJson.status, 400);
    assert.match(badJson.body, /Invalid JSON/);
    assert.doesNotMatch(badJson.body, /stack|node_modules|\/agent\/|SyntaxError|Unexpected/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('index.ts launches and prints the version', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', '--version'], {
    cwd: root,
    env: { ...process.env, CHIT402_API_KEY: '', XFUEL_API_KEY: '' },
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk as Buffer));
  child.stderr.on('data', (chunk) => stderr.push(chunk as Buffer));
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (status) => resolve(status ?? 1));
  });
  assert.equal(code, 0, Buffer.concat(stderr).toString('utf8'));
  assert.match(Buffer.concat(stdout).toString('utf8'), /0\.6\.0/);
});
