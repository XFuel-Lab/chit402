import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  tmpDir,
  startUpstream,
  startGateway,
  defaultGatewayHandler,
  closeServer,
  jsonCompletion,
  FAKE_SIDECAR,
  AGENT_ID,
  bootProxy,
  postChat,
  waitFor,
  readQueue,
} from './helpers.mjs';
import { DEFAULT_HOST } from '../src/config.js';

test('default listen host is loopback', () => {
  assert.equal(DEFAULT_HOST, '127.0.0.1');
});

test('close stops accepting connections and releases the lock', async () => {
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
    await boot.rawClose();
    assert.equal(boot.proxy.server.listening, false);
    assert.equal(fs.existsSync(path.join(dataDir, 'proxy.lock')), false);
  } finally {
    if (boot) {
      try { boot.proxy.server.closeAllConnections?.(); } catch { /* ignore */ }
      try { boot.proxy.server.close(); } catch { /* ignore */ }
    }
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

const root = joinRoot();
function joinRoot() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function run(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, 'bin', 'chit402-proxy.mjs'), ...args], {
      cwd: root,
      env: { ...process.env, ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    if (opts.input) child.stdin.end(opts.input);
    else child.stdin.end();
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, opts.timeout ?? 4000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('help and version exit without a key', async () => {
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--upstream/);
  const version = await run(['--version']);
  assert.equal(version.code, 0);
  assert.match(version.stdout, /0\.1\.0/);
});

test('missing key without a terminal names the environment variable', async () => {
  const dataDir = tmpDir();
  const result = await run([
    '--upstream', 'http://127.0.0.1:9',
    '--agent-id', AGENT_ID,
    '--data-dir', dataDir,
    '--port', '0',
  ], { env: { CHIT402_SIDECAR_KEY: '' } });
  assert.notEqual(result.code, 0);
  assert.match(`${result.stdout}${result.stderr}`, /CHIT402_SIDECAR_KEY/);
});

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* gone */ }
}

test('pack install help version and listen', async () => {
  const packDir = tmpDir('pack-');
  const cacheDir = tmpDir('cache-');
  const installDir = tmpDir('install-');
  const packed = await new Promise((resolve, reject) => {
    const child = spawn(npmCommand(), ['pack', '--json'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(err || 'pack timed out'));
    }, 20000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(err || 'pack failed'));
      else resolve(out);
    });
  });
  const info = JSON.parse(packed);
  const filename = Array.isArray(info) ? info[0].filename : info.filename;
  assert.ok(filename);
  const tarball = path.join(root, filename);
  fs.copyFileSync(tarball, path.join(packDir, filename));
  fs.unlinkSync(tarball);
  const listing = Array.isArray(info) ? info[0].files.map((f) => f.path) : [];
  if (listing.length) {
    assert.equal(listing.some((name) => name.includes('test/')), false);
    assert.equal(listing.some((name) => name.includes('scripts/')), false);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  await new Promise((resolve, reject) => {
    const child = spawn(npmCommand(), [
      'install',
      '--offline',
      '--no-audit',
      '--no-fund',
      '--cache', cacheDir,
      '--prefix', installDir,
      path.join(packDir, filename),
    ], { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(err || 'install timed out'));
    }, 20000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(err || 'install failed'));
      else resolve();
    });
  });

  const installedCli = path.join(installDir, 'node_modules', 'chit402-proxy', 'bin', 'chit402-proxy.mjs');
  assert.equal(fs.existsSync(installedCli), true);
  const help = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [installedCli, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout }));
  });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /chit402-proxy/);

  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  const child = spawn(process.execPath, [
    installedCli,
    '--upstream', `${upstream.origin}/v1`,
    '--agent-id', AGENT_ID,
    '--port', '0',
    '--data-dir', dataDir,
    '--gateway', gateway.origin,
  ], {
    env: { ...process.env, CHIT402_SIDECAR_KEY: FAKE_SIDECAR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exited = false;
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  child.on('exit', () => { exited = true; });
  try {
    await waitFor(() => {
      if (/Sidecar listening on http:\/\/127\.0\.0\.1:\d+\/v1/.test(stdout)) return true;
      if (exited) assert.fail(stderr || 'proxy exited before listen');
      return null;
    }, { timeout: 8000 });
  } finally {
    killTree(child);
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        killTree(child);
        resolve();
      }, 2000);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('config persistence, sidecar id, modes, mapping, non-chat path', async () => {
  const upstream = await startUpstream((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let first;
  try {
    first = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    const cfgPath = path.join(dataDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(typeof cfg.sidecar_id, 'string');
    assert.match(cfg.sidecar_id, /^sc_[0-9a-f]+$/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }
    const models = await postChat(first.port, { path: '/v1/models', body: '' });
    assert.equal(models.status, 200);
    await postChat(first.port);
    const rows = await waitFor(() => {
      const queued = readQueue(dataDir);
      return queued.length ? queued : null;
    });
    assert.equal(rows.length, 1);
    assert.equal(upstream.seen.some((item) => item.url === '/v1/models'), true);
    const sidecar = cfg.sidecar_id;
    await first.proxy.close();

    const second = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    try {
      const cfg2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(cfg2.sidecar_id, sidecar);
    } finally {
      await second.proxy.close();
    }
  } finally {
    try { if (first) await first.proxy.close(); } catch { /* already closed */ }
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});
