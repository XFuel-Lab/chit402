import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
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

test('bearerMatches hashes both sides and rejects a different case', () => {
  const body = bearerMatches.toString();
  assert.match(body, /createHash\((['"])sha256\1\)/);
  assert.match(body, /timingSafeEqual\(left,\s*right\)/);
  assert.doesNotMatch(body, /\.equals\(/);
  assert.doesNotMatch(body, /toLowerCase|toUpperCase/);
  assert.equal(bearerMatches('right-token', 'right-token'), true);
  assert.equal(bearerMatches('Right-Token', 'right-token'), false);
  assert.equal(bearerMatches('RIGHT-TOKEN', 'right-token'), false);
  assert.equal(bearerMatches('wrong-token', 'right-token'), false);
  assert.equal(bearerMatches('right-toke', 'right-token'), false);
  assert.equal(bearerMatches('', 'right-token'), false);
  assert.equal(bearerMatches('x', 'right-token-value'), false);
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

    const opaque = await rawRequest(port, { path: '/health', origin: 'null' });
    assert.equal(opaque.status, 403);
    assert.match(opaque.body, /Forbidden host/);

    const folded = await rawRequest(port, {
      method: 'POST',
      path: '/mcp',
      authorization: 'Bearer RIGHT-TOKEN',
      body: '{',
    });
    assert.equal(folded.status, 401);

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

function cleanEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CHIT402_API_KEY: '',
    CHIT_API_KEY: '',
    XFUEL_API_KEY: '',
    CHIT402_API_URL: '',
    XFUEL_API_URL: '',
  };
}

test('a symlink to the server prints the version and answers stdio initialize', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const target = join(root, 'src/index.ts');
  const dir = mkdtempSync(join(tmpdir(), 'xfuel-mcp-link-'));
  const link = join(dir, 'xfuel-mcp');
  symlinkSync(target, link);
  try {
    const version = spawn(process.execPath, ['--import', 'tsx', link, '--version'], {
      cwd: root,
      env: cleanEnv(),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    version.stdout.on('data', (chunk) => stdout.push(chunk as Buffer));
    version.stderr.on('data', (chunk) => stderr.push(chunk as Buffer));
    const code = await new Promise<number>((resolve, reject) => {
      version.on('error', reject);
      version.on('exit', (status) => resolve(status ?? 1));
    });
    const out = Buffer.concat(stdout).toString('utf8');
    assert.equal(code, 0, Buffer.concat(stderr).toString('utf8'));
    assert.match(out, /0\.6\.0/);

    const init = spawn(process.execPath, ['--import', 'tsx', link], {
      cwd: root,
      env: cleanEnv(),
    });
    let replied = '';
    let errText = '';
    const response = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        init.kill('SIGKILL');
        reject(new Error(`stdio initialize timed out: ${errText}`));
      }, 8000);
      init.stdout.on('data', (chunk) => {
        replied += chunk.toString('utf8');
        if (replied.includes('\n')) {
          clearTimeout(timer);
          init.kill('SIGKILL');
          resolve(replied);
        }
      });
      init.stderr.on('data', (chunk) => {
        errText += chunk.toString('utf8');
      });
      init.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    init.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'symlink-test', version: '0.0.0' },
      },
    }) + '\n');
    const body = await response;
    assert.match(body, /"jsonrpc"\s*:\s*"2\.0"/);
    assert.match(body, /"id"\s*:\s*1/);
    assert.match(body, /chit402-mcp/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
