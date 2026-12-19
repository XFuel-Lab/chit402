/**
 * Holder-private identity sidecar: file safety, opt-in book export,
 * and public receipt surfaces that must not carry identity rows.
 * Local dummy keys and temp directories only.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import pino from 'pino';

const sidecarDir = mkdtempSync(path.join(tmpdir(), 'identity-sidecar-'));
const repoDataDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../data/identity-rows',
);
const repoDataExisted = fs.existsSync(repoDataDir);

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-identity-sidecar';
process.env.X402_ENABLED = 'false';
process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
process.env.CHIT_IDENTITY_ROWS_DIR = sidecarDir;

const {
  IDENTITY_ROWS_PER_RECEIPT_CAP,
  IDENTITY_SIDECAR_DIR_MODE,
  IDENTITY_SIDECAR_FILE_MODE,
  IDENTITY_SIDECAR_RETENTION_DAYS_FLOOR,
  INVALID_AGENT_ID_BODY,
  IDENTITY_EXPORT_POST_REFUSED,
  appendIdentityRow,
  bodyIncludesIdentity,
  canonicalAgentId,
  defaultIdentitySidecarDir,
  identityRowsEnabled,
  identitySidecarRetention,
  parseIdentitySidecar,
  loadIdentityExport,
  queryIncludesIdentity,
  readIdentitySidecar,
  _resetIdentitySidecarQueuesForTest,
} = await import('../src/identity-sidecar.js');
const { RETENTION_DAYS_FLOOR } = await import('../src/receipt-policy.js');
const { LOG_REDACT } = await import('../src/logger.js');
const { bookHmacPayload } = await import('../src/agent-book.js');
const { createApp } = await import('../src/server.js');
const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
const { buildReceipt } = await import('../src/receipt.js');
const { canonicalRegisterRecoverMessage } = await import('../src/agent-registry.js');
const { Wallet } = await import('ethers');

const ENABLED = { CHIT_IDENTITY_ROWS_ENABLED: 'true' };
const DISABLED = { CHIT_IDENTITY_ROWS_ENABLED: 'false' };
const SENTINEL = 'idr-sentinel-7f3a9c2b';
const FIXED_AGENT = '{"error":"invalid_agent_id"}';
const FIXED_POST = '{"error":"identity_export_post_refused"}';
const children = new Set();

function scratch() {
  return mkdtempSync(path.join(tmpdir(), 'identity-row-'));
}

function absentDir() {
  return path.join(scratch(), 'absent');
}

function hexId(n) {
  return n.toString(16).padStart(32, '0');
}

function sha(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function row(n, patch = {}) {
  return {
    row_id: hexId(n),
    row_hash: sha(`hash-${n}-${patch.salt || 'a'}`),
    receipt_hash: patch.receipt_hash || sha('receipt-a'),
    verdict: patch.verdict || 'fails',
    note: patch.note || SENTINEL,
  };
}

function fileOf(dir, id = '1') {
  return path.join(dir, `${id}.jsonl`);
}

function bytes(file) {
  return fs.readFileSync(file);
}

function wrapFs(overrides) {
  return new Proxy(fs, {
    get(target, prop) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop];
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function shiftStat(st, kind) {
  return new Proxy(st, {
    get(target, prop) {
      if (prop === 'dev' && (kind === 'dev' || kind === 'both')) return target.dev + 1;
      if (prop === 'ino' && (kind === 'ino' || kind === 'both')) return target.ino + 1;
      if (prop === 'isFile' && kind === 'not-file') return () => false;
      if (prop === 'mode' && kind === 'mode') return (target.mode & ~0o777) | 0o755;
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function flockStub(dir, probeStatus = 75) {
  const log = path.join(dir, 'flock-args.log');
  const script = path.join(dir, 'flock-stub.mjs');
  fs.writeFileSync(script, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
if (args.includes('--nonblock')) process.exit(${Number(probeStatus)});
process.exit(0);
`);
  fs.chmodSync(script, 0o755);
  return { script, log };
}

function storedLine(n, patch) {
  return `${JSON.stringify(row(n, patch))}\n`;
}

function proofFor(agentId, session) {
  const digest = crypto.createHmac('sha256', session).update(bookHmacPayload(agentId, 50)).digest('hex');
  return `sha256=${digest}`;
}

let server;
let base;

after(async () => {
  for (const child of children) {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
  }
  _resetIdentitySidecarQueuesForTest();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe('identity sidecar storage', { concurrency: false }, () => {
  test('T16 retention floor matches receipt policy and rows are not pruned', () => {
    assert.equal(IDENTITY_SIDECAR_RETENTION_DAYS_FLOOR, RETENTION_DAYS_FLOOR);
    assert.ok(IDENTITY_SIDECAR_RETENTION_DAYS_FLOOR >= 365);
    assert.deepEqual(identitySidecarRetention(), {
      min_days: RETENTION_DAYS_FLOOR,
      prune: false,
      while_receipt_retained: 'keep',
    });
    const src = fs.readFileSync(new URL('../src/identity-sidecar.js', import.meta.url), 'utf8');
    assert.equal(/\bunlink(Sync)?\s*\(/.test(src), false);
    assert.equal(/\brmSync\s*\(/.test(src), false);
    assert.equal(/\bftruncateSync\s*\(/.test(src), true);
    assert.equal(/\btruncate(Sync)?\s*\(/.test(src), false);
    assert.equal(src.includes('policy_hash'), false);
    assert.equal(src.includes('subject'), false);
    assert.equal(src.includes('console.'), false);
    assert.equal(src.includes("from './logger.js'"), false);
    assert.match(src, /fsyncSync/);
    assert.match(src, /O_NOFOLLOW/);
    assert.match(src, /O_APPEND/);
  });

  test('T16 the flag is off unless it is exactly true or 1', () => {
    assert.equal(identityRowsEnabled({}), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: '' }), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: 'false' }), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: '0' }), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: 'TRUE' }), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: ' true' }), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: 'yes' }), false);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: 'true' }), true);
    assert.equal(identityRowsEnabled({ CHIT_IDENTITY_ROWS_ENABLED: '1' }), true);
  });

  test('T16 canonical agent ids reject 01, 1e2, 0, -1, dotdot, and non-digits', async () => {
    const rejected = ['01', '1e2', '0', '-1', '../', '..', 'abc', '1.2', '+1', ' 1', '1 ', '', '00', '1/2', '1\n2', '9007199254740992', '9007199254740993'];
    for (const id of rejected) {
      assert.equal(canonicalAgentId(id), null, id);
      const dir = absentDir();
      const result = await appendIdentityRow(id, row(1), { dir, env: ENABLED });
      assert.deepEqual(result, {
        ok: false,
        status: 400,
        error: 'invalid_agent_id',
        body: INVALID_AGENT_ID_BODY,
      });
      assert.equal(fs.existsSync(dir), false, id);
    }
    assert.equal(canonicalAgentId('1'), '1');
    assert.equal(canonicalAgentId('10'), '10');
    assert.equal(canonicalAgentId('9007199254740991'), '9007199254740991');
    assert.equal(canonicalAgentId(1), null);
  });

  test('T16 flag off refuses writes and leaves an existing sidecar untouched', async () => {
    const missing = absentDir();
    const refused = await appendIdentityRow('1', row(1), { dir: missing, env: DISABLED });
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'identity_rows_disabled');
    assert.equal(fs.existsSync(missing), false);
    assert.equal(readIdentitySidecar('1', { dir: missing, env: DISABLED }).served, false);

    const dir = scratch();
    const created = await appendIdentityRow('4', row(4, { note: SENTINEL }), { dir, env: ENABLED });
    assert.equal(created.ok, true);
    const file = fileOf(dir, '4');
    const before = bytes(file);
    const stat = fs.statSync(file);
    const off = await appendIdentityRow('4', row(5), { dir, env: { CHIT_IDENTITY_ROWS_ENABLED: '0' } });
    assert.equal(off.ok, false);
    assert.deepEqual(bytes(file), before);
    assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
    const quiet = readIdentitySidecar('4', { dir, env: DISABLED });
    assert.equal(quiet.served, false);
    assert.equal(quiet.rows, null);
    assert.deepEqual(bytes(file), before);
  });

  test('T16 directory is 0700, file is 0600, and fsync failure refuses the append', async () => {
    const dir = scratch();
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const result = await appendIdentityRow('12', row(12), { dir, env: { CHIT_IDENTITY_ROWS_ENABLED: '1' } });
    assert.equal(result.ok, true);
    assert.equal(fs.lstatSync(dir).mode & 0o777, IDENTITY_SIDECAR_DIR_MODE);
    const file = fileOf(dir, '12');
    assert.equal(fs.lstatSync(file).isFile(), true);
    assert.equal(fs.lstatSync(file).mode & 0o777, IDENTITY_SIDECAR_FILE_MODE);
    assert.equal(fs.lstatSync(path.join(dir, '12.lock')).mode & 0o777, IDENTITY_SIDECAR_FILE_MODE);
    assert.equal(IDENTITY_SIDECAR_DIR_MODE, 0o700);
    assert.equal(IDENTITY_SIDECAR_FILE_MODE, 0o600);

    const broken = wrapFs({
      fsyncSync() {
        throw Object.assign(new Error('fsync failed'), { code: 'EIO' });
      },
    });
    const failed = await appendIdentityRow('12', row(13), { dir, env: ENABLED, fs: broken });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'sidecar_unavailable');
    assert.equal(JSON.stringify(failed).includes(SENTINEL), false);
    assert.equal(JSON.stringify(failed).includes(dir), false);
  });

  test('T16 symlink directory and symlink file are refused and not followed', async () => {
    const real = scratch();
    const link = path.join(scratch(), 'linked-dir');
    fs.symlinkSync(real, link);
    const outside = path.join(real, 'outside.jsonl');
    const planted = `{"note":"${SENTINEL}-outside"}\n`;
    fs.writeFileSync(outside, planted);
    const viaDir = await appendIdentityRow('1', row(1), { dir: link, env: ENABLED });
    assert.equal(viaDir.ok, false);
    assert.equal(viaDir.error, 'sidecar_refused');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readdirSync(real).includes('1.jsonl'), false);
    assert.equal(fs.readFileSync(outside, 'utf8'), planted);

    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    const target = path.join(scratch(), 'target.jsonl');
    fs.writeFileSync(target, planted);
    fs.symlinkSync(target, fileOf(dir, '3'));
    const viaFile = await appendIdentityRow('3', row(3), { dir, env: ENABLED });
    assert.equal(viaFile.ok, false);
    assert.equal(viaFile.error, 'sidecar_refused');
    assert.equal(fs.lstatSync(fileOf(dir, '3')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, 'utf8'), planted);
    const loaded = readIdentitySidecar('3', { dir, env: ENABLED });
    assert.equal(loaded.corrupt, true);
    assert.equal(loaded.reason, 'sidecar_corrupt');
    assert.equal(loaded.rows, null);
    assert.equal(JSON.stringify(loaded).includes(SENTINEL), false);
    assert.equal(fs.readFileSync(target, 'utf8'), planted);
  });

  test('T16 a non-regular sidecar path is refused', async () => {
    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    fs.mkdirSync(fileOf(dir, '8'));
    const result = await appendIdentityRow('8', row(8), { dir, env: ENABLED });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'sidecar_refused');
    assert.equal(fs.lstatSync(fileOf(dir, '8')).isDirectory(), true);

    const fifoDir = scratch();
    fs.chmodSync(fifoDir, 0o700);
    const fifo = fileOf(fifoDir, '9');
    spawnSync('mkfifo', [fifo], { timeout: 2000 });
    const fifoResult = await appendIdentityRow('9', row(9), { dir: fifoDir, env: ENABLED });
    assert.equal(fifoResult.ok, false);
    assert.equal(fifoResult.error, 'sidecar_refused');
    assert.equal(fs.lstatSync(fifo).isFIFO(), true);
  });

  test('T16 same row_id and row_hash is a no-op and a different hash is 409', async () => {
    const dir = scratch();
    const first = row(21);
    const created = await appendIdentityRow('6', first, { dir, env: ENABLED });
    assert.equal(created.created, true);
    const file = fileOf(dir, '6');
    const before = bytes(file);
    const again = await appendIdentityRow('6', { ...first, note: 'changed-note' }, { dir, env: ENABLED });
    assert.equal(again.ok, true);
    assert.equal(again.idempotent, true);
    assert.equal(again.created, false);
    assert.deepEqual(bytes(file), before);
    const other = await appendIdentityRow('6', { ...first, row_hash: sha('other-hash') }, { dir, env: ENABLED });
    assert.equal(other.ok, false);
    assert.equal(other.status, 409);
    assert.equal(other.error, 'equivocating_row_id');
    assert.deepEqual(bytes(file), before);
    const badRow = await appendIdentityRow('6', { row_id: 'ZZ', row_hash: sha('x'), receipt_hash: sha('y') }, { dir, env: ENABLED });
    assert.equal(badRow.status, 400);
    assert.equal(badRow.error, 'invalid_identity_row');
    assert.equal(JSON.stringify(badRow).includes('ZZ'), false);
  });

  test('T16 the 64th row for one receipt is kept and the 65th is refused', async () => {
    const dir = scratch();
    const receipt = sha('capped-receipt');
    for (let n = 1; n <= IDENTITY_ROWS_PER_RECEIPT_CAP; n += 1) {
      const result = await appendIdentityRow('15', row(n, { receipt_hash: receipt }), { dir, env: ENABLED });
      assert.equal(result.ok, true, `row ${n} ${result.error || ''}`);
    }
    const file = fileOf(dir, '15');
    const full = bytes(file);
    assert.equal(full.toString('utf8').split('\n').filter(Boolean).length, 64);
    const extra = await appendIdentityRow('15', row(65, { receipt_hash: receipt }), { dir, env: ENABLED });
    assert.equal(extra.ok, false);
    assert.equal(extra.status, 409);
    assert.equal(extra.error, 'identity_row_cap');
    assert.deepEqual(bytes(file), full);
    const replay = await appendIdentityRow('15', row(1, { receipt_hash: receipt }), { dir, env: ENABLED });
    assert.equal(replay.idempotent, true);
    assert.deepEqual(bytes(file), full);
    const clash = await appendIdentityRow('15', { ...row(1, { receipt_hash: receipt }), row_hash: sha('clash') }, { dir, env: ENABLED });
    assert.equal(clash.error, 'equivocating_row_id');
    assert.deepEqual(bytes(file), full);
    const otherReceipt = await appendIdentityRow('15', row(70, { receipt_hash: sha('other-receipt') }), { dir, env: ENABLED });
    assert.equal(otherReceipt.ok, true);
    assert.equal(bytes(file).toString('utf8').split('\n').filter(Boolean).length, 65);
  });

  test('T16 concurrent appends serialize, and a held flock blocks the next append', async () => {
    const dir = scratch();
    const ids = [81, 82, 83, 84, 85, 86, 87, 88];
    const results = await Promise.all(ids.map((n) => appendIdentityRow('18', row(n, { receipt_hash: sha(`r-${n}`) }), { dir, env: ENABLED })));
    assert.equal(results.every((result) => result.ok), true);
    const lines = bytes(fileOf(dir, '18')).toString('utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, ids.length);
    for (const line of lines) JSON.parse(line);

    const raceDir = scratch();
    const baseRow = row(90);
    const alt = { ...baseRow, row_hash: sha('alt-hash') };
    const [left, right] = await Promise.all([
      appendIdentityRow('19', baseRow, { dir: raceDir, env: ENABLED }),
      appendIdentityRow('19', alt, { dir: raceDir, env: ENABLED }),
    ]);
    const outcomes = [left, right];
    assert.equal(outcomes.filter((result) => result.ok).length, 1);
    assert.equal(outcomes.filter((result) => result.error === 'equivocating_row_id').length, 1);
    assert.equal(bytes(fileOf(raceDir, '19')).toString('utf8').split('\n').filter(Boolean).length, 1);

    const held = scratch();
    await appendIdentityRow('20', row(20), { dir: held, env: ENABLED });
    const lock = path.join(held, '20.lock');
    const child = spawn('/usr/bin/flock', ['--exclusive', lock, 'sleep', '30'], { stdio: 'ignore' });
    children.add(child);
    let heldLock = false;
    for (let i = 0; i < 50; i += 1) {
      const probe = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', lock, 'true'], { timeout: 1000 });
      if (probe.status === 75) {
        heldLock = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(heldLock, true);
    const before = bytes(fileOf(held, '20'));
    const blocked = await appendIdentityRow('20', row(21), { dir: held, env: ENABLED, lockTimeoutSeconds: 1 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'sidecar_lock_unavailable');
    assert.deepEqual(bytes(fileOf(held, '20')), before);
    child.kill('SIGKILL');
  });

  test('T16 a torn or unparseable line is sidecar_corrupt and is not skipped', () => {
    const good = row(30);
    const fails = row(31, { verdict: 'fails', note: `${SENTINEL}-fails` });
    const goodLine = `${JSON.stringify(good)}\n`;
    const failsLine = JSON.stringify(fails);
    const cases = [
      goodLine.slice(0, -1),
      failsLine,
      `${goodLine}${failsLine}`,
      `${goodLine}not-json\n`,
      `${goodLine}\n`,
      `${goodLine}{"row_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n`,
      '\n',
      `${goodLine}${JSON.stringify({ ...fails, row_hash: sha('equiv') })}\n${failsLine}\n`,
    ];
    for (const text of cases) {
      const parsed = parseIdentitySidecar(text);
      assert.equal(parsed.corrupt, true, text.slice(0, 40));
      assert.equal(parsed.reason, 'sidecar_corrupt');
      assert.equal(parsed.rows, null);
    }
    const dir = scratch();
    fs.chmodSync(dir, 0o755);
    const file = fileOf(dir, '30');
    fs.writeFileSync(file, `${goodLine}NOT JSON\n${failsLine}\n`, { mode: 0o644 });
    const before = bytes(file);
    const mode = fs.statSync(file).mode;
    const dirMode = fs.statSync(dir).mode;
    let mutations = 0;
    const fsImpl = wrapFs({
      writeSync() { mutations += 1; throw new Error('write'); },
      ftruncateSync() { mutations += 1; throw new Error('trunc'); },
      unlinkSync() { mutations += 1; throw new Error('unlink'); },
      mkdirSync() { mutations += 1; throw new Error('mkdir'); },
      chmodSync() { mutations += 1; throw new Error('chmod'); },
      fchmodSync() { mutations += 1; throw new Error('fchmod'); },
      appendFileSync() { mutations += 1; throw new Error('append'); },
      fsyncSync() { mutations += 1; throw new Error('fsync'); },
    });
    const loaded = readIdentitySidecar('30', { dir, env: ENABLED, fs: fsImpl });
    assert.equal(loaded.corrupt, true);
    assert.equal(loaded.reason, 'sidecar_corrupt');
    assert.equal(loaded.rows, null);
    assert.equal(mutations, 0);
    assert.deepEqual(bytes(file), before);
    assert.equal(fs.statSync(file).mode, mode);
    assert.equal(fs.statSync(dir).mode, dirMode);
    const missing = readIdentitySidecar('99', { dir: scratch(), env: ENABLED });
    assert.deepEqual(missing.rows, []);
    assert.equal(missing.corrupt, false);
  });

  test('T16 a corrupt sidecar refuses a later append and stays byte-identical', async () => {
    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    const file = fileOf(dir, '40');
    fs.writeFileSync(file, `${JSON.stringify(row(40))}`, { mode: 0o600 });
    const before = bytes(file);
    const appended = await appendIdentityRow('40', row(41), { dir, env: ENABLED });
    assert.equal(appended.ok, false);
    assert.equal(appended.error, 'sidecar_corrupt');
    assert.deepEqual(bytes(file), before);
  });

  test('T16 LOG_REDACT redacts session and book proof in all four forms', () => {
    const session = 'dummy-session-identity-0000';
    const proof = 'dummy-book-proof-identity-0000';
    for (const name of ['x-xfuel-session', 'x-xfuel-book-proof']) {
      assert.ok(LOG_REDACT.paths.includes(name), name);
      assert.ok(LOG_REDACT.paths.includes(`headers["${name}"]`), name);
      assert.ok(LOG_REDACT.paths.includes(`req.headers["${name}"]`), name);
      assert.ok(LOG_REDACT.paths.includes(`res.headers["${name}"]`), name);
    }
    const secret = { 'x-xfuel-session': session, 'x-xfuel-book-proof': proof };
    const forms = [
      secret,
      { headers: secret },
      { req: { headers: secret } },
      { res: { headers: secret } },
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
      log.info(fields, 'identity sidecar');
      const text = lines.join('');
      assert.equal(text.includes(session), false, text);
      assert.equal(text.includes(proof), false, text);
      assert.equal(text.includes(SENTINEL), false);
      assert.match(text, /Redacted/);
    }
  });

  test('T16 a newline agent id and a padded id are rejected before any file is opened', async () => {
    assert.equal(canonicalAgentId('1\n'), null);
    const missing = absentDir();
    const appended = await appendIdentityRow('1\n', row(1), { dir: missing, env: ENABLED });
    assert.equal(appended.status, 400);
    assert.equal(appended.error, 'invalid_agent_id');
    assert.equal(fs.existsSync(missing), false);

    const read = readIdentitySidecar('01', { dir: missing, env: ENABLED });
    assert.equal(read.status, 400);
    assert.equal(read.error, 'invalid_agent_id');
    assert.equal(read.rows, null);
    assert.equal(fs.existsSync(missing), false);

    const loaded = loadIdentityExport('01', { dir: missing, env: ENABLED });
    assert.equal(loaded.status, 400);
    assert.deepEqual(loaded.body, INVALID_AGENT_ID_BODY);
    assert.equal(loaded.serve, false);
    assert.equal(fs.existsSync(missing), false);
  });

  test('T16 hashes, rewritten JSON, empty files, duplicate lines, duplicate keys, and bad UTF-8', async () => {
    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    const shortHash = { ...row(2), row_hash: 'abcd' };
    const upperHash = { ...row(3), row_hash: sha('upper').toUpperCase() };
    const shortReceipt = { ...row(4), receipt_hash: 'abcd' };
    const upperReceipt = { ...row(5), receipt_hash: sha('receipt-upper').toUpperCase() };
    for (const bad of [shortHash, upperHash, shortReceipt, upperReceipt]) {
      const refused = await appendIdentityRow('1', bad, { dir: absentDir(), env: ENABLED });
      assert.equal(refused.status, 400);
      assert.equal(refused.error, 'invalid_identity_row');
      const text = `${JSON.stringify(bad)}\n`;
      const parsed = parseIdentitySidecar(text);
      assert.equal(parsed.corrupt, true);
      assert.equal(parsed.reason, 'sidecar_corrupt');
      assert.equal(parsed.rows, null);
    }

    const base = row(6);
    const rewriteId = {
      row_id: base.row_id,
      row_hash: base.row_hash,
      receipt_hash: base.receipt_hash,
      toJSON() {
        return { row_id: hexId(99), row_hash: base.row_hash, receipt_hash: base.receipt_hash };
      },
    };
    const rewriteHash = {
      row_id: base.row_id,
      row_hash: base.row_hash,
      receipt_hash: base.receipt_hash,
      toJSON() {
        return { row_id: base.row_id, row_hash: sha('rewritten'), receipt_hash: base.receipt_hash };
      },
    };
    for (const bad of [rewriteId, rewriteHash]) {
      const refused = await appendIdentityRow('1', bad, { dir: absentDir(), env: ENABLED });
      assert.equal(refused.status, 400);
      assert.equal(refused.error, 'invalid_identity_row');
    }

    const empty = fileOf(dir, '7');
    fs.writeFileSync(empty, Buffer.alloc(0), { mode: 0o600 });
    const emptyRead = readIdentitySidecar('7', { dir, env: ENABLED });
    assert.equal(emptyRead.corrupt, false);
    assert.deepEqual(emptyRead.rows, []);
    assert.equal(parseIdentitySidecar('').corrupt, false);
    assert.deepEqual(parseIdentitySidecar('').rows, []);

    const twin = storedLine(8);
    const twins = parseIdentitySidecar(twin + twin);
    assert.equal(twins.corrupt, false);
    assert.equal(twins.rows.length, 2);
    assert.equal(twins.rows[0].row_hash, twins.rows[1].row_hash);

    const good = row(9);
    const dupLiteral = `{"row_id":"${good.row_id}","row_hash":"${good.row_hash}","receipt_hash":"${good.receipt_hash}","verdict":"fails","verdict":"holds"}\n`;
    const dupNested = `{"row_id":"${good.row_id}","row_hash":"${good.row_hash}","receipt_hash":"${good.receipt_hash}","meta":{"verdict":"fails","verdict":"holds"}}\n`;
    const dupEscaped = `{"row_id":"${good.row_id}","row_hash":"${good.row_hash}","receipt_hash":"${good.receipt_hash}","verdict":"fails","\\u0076erdict":"holds"}\n`;
    for (const line of [dupLiteral, dupNested, dupEscaped]) {
      const parsed = parseIdentitySidecar(line);
      assert.equal(parsed.corrupt, true, line);
      assert.equal(parsed.reason, 'sidecar_corrupt');
      assert.equal(parsed.rows, null);
      assert.equal(JSON.stringify(parsed).includes('holds'), false);
    }
    assert.equal(parseIdentitySidecar(storedLine(9)).corrupt, false);

    const utf = Buffer.from(storedLine(10));
    const noteAt = utf.indexOf(Buffer.from(SENTINEL));
    assert.ok(noteAt > 0);
    utf[noteAt] = 0xff;
    const replaced = utf.toString('utf8');
    assert.equal(parseIdentitySidecar(replaced).corrupt, false);
    const utfFile = fileOf(dir, '11');
    fs.writeFileSync(utfFile, utf, { mode: 0o600 });
    const utfRead = readIdentitySidecar('11', { dir, env: ENABLED });
    assert.equal(utfRead.corrupt, true);
    assert.equal(utfRead.reason, 'sidecar_corrupt');
    assert.equal(utfRead.rows, null);
    assert.equal(JSON.stringify(utfRead).includes(SENTINEL), false);
  });

  test('T16 symlink reads, inode swaps, short reads, and a missing directory stay closed', () => {
    const real = scratch();
    fs.chmodSync(real, 0o700);
    fs.writeFileSync(fileOf(real, '1'), storedLine(12), { mode: 0o600 });
    const linkParent = scratch();
    const symlinkDir = path.join(linkParent, 'via');
    fs.symlinkSync(real, symlinkDir);
    const viaDir = readIdentitySidecar('1', { dir: symlinkDir, env: ENABLED });
    assert.equal(viaDir.corrupt, true);
    assert.equal(viaDir.reason, 'sidecar_corrupt');
    assert.equal(viaDir.rows, null);
    assert.equal(JSON.stringify(viaDir).includes(hexId(12)), false);
    assert.equal(fs.readFileSync(fileOf(real, '1')).equals(Buffer.from(storedLine(12))), true);

    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    const outsideDir = scratch();
    const outside = path.join(outsideDir, 'outside.jsonl');
    fs.writeFileSync(outside, storedLine(13), { mode: 0o600 });
    const link = fileOf(dir, '1');
    fs.symlinkSync(outside, link);
    let opens = 0;
    const noOpen = wrapFs({
      openSync(target, flags, mode) {
        opens += 1;
        return fs.openSync(target, flags, mode);
      },
    });
    const viaFile = readIdentitySidecar('1', { dir, env: ENABLED, fs: noOpen });
    assert.equal(opens, 0);
    assert.equal(viaFile.corrupt, true);
    assert.equal(viaFile.rows, null);
    assert.equal(fs.readFileSync(outside).equals(Buffer.from(storedLine(13))), true);

    const beforeOutside = bytes(outside);
    let sawNofollow = false;
    const raced = wrapFs({
      lstatSync(target) {
        if (target === link) return fs.statSync(outside);
        return fs.lstatSync(target);
      },
      openSync(target, flags, mode) {
        sawNofollow = (flags & fs.constants.O_NOFOLLOW) !== 0;
        const err = new Error('ELOOP');
        err.code = 'ELOOP';
        throw err;
      },
    });
    const toctou = readIdentitySidecar('1', { dir, env: ENABLED, fs: raced });
    assert.equal(sawNofollow, true);
    assert.equal(toctou.corrupt, true);
    assert.equal(toctou.reason, 'sidecar_corrupt');
    assert.equal(toctou.rows, null);
    assert.equal(JSON.stringify(toctou).includes(hexId(13)), false);
    assert.deepEqual(bytes(outside), beforeOutside);

    for (const kind of ['dev', 'ino']) {
      const one = scratch();
      fs.chmodSync(one, 0o700);
      fs.writeFileSync(fileOf(one, '1'), storedLine(14), { mode: 0o600 });
      const fsImpl = wrapFs({
        fstatSync(fd) {
          return shiftStat(fs.fstatSync(fd), kind);
        },
      });
      const swapped = readIdentitySidecar('1', { dir: one, env: ENABLED, fs: fsImpl });
      assert.equal(swapped.corrupt, true, kind);
      assert.equal(swapped.reason, 'sidecar_corrupt', kind);
      assert.equal(swapped.rows, null, kind);
    }

    const shortDir = scratch();
    fs.chmodSync(shortDir, 0o700);
    fs.writeFileSync(fileOf(shortDir, '1'), storedLine(15), { mode: 0o600 });
    let reads = 0;
    const shortFs = wrapFs({
      readSync() {
        reads += 1;
        if (reads > 3) throw new Error('spin');
        return 0;
      },
    });
    const short = readIdentitySidecar('1', { dir: shortDir, env: ENABLED, fs: shortFs });
    assert.equal(short.corrupt, true);
    assert.equal(short.reason, 'sidecar_corrupt');
    assert.equal(short.rows, null);
    assert.equal(reads, 1);

    const missing = absentDir();
    const absent = readIdentitySidecar('1', { dir: missing, env: ENABLED });
    assert.deepEqual(absent.rows, []);
    assert.equal(absent.corrupt, false);
    assert.equal(fs.existsSync(missing), false);
  });

  test('T16 append refuses a swapped file, a non-file fd, a short write, and a loose directory mode', async () => {
    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    const file = fileOf(dir, '1');
    fs.writeFileSync(file, storedLine(16), { mode: 0o600 });
    const before = bytes(file);
    let appendNofollow = false;
    const loopFs = wrapFs({
      openSync(target, flags, mode) {
        if (target === file && (flags & fs.constants.O_APPEND)) {
          appendNofollow = (flags & fs.constants.O_NOFOLLOW) !== 0;
          const err = new Error('ELOOP');
          err.code = 'ELOOP';
          throw err;
        }
        return fs.openSync(target, flags, mode);
      },
    });
    const looped = await appendIdentityRow('1', row(17), { dir, env: ENABLED, fs: loopFs });
    assert.equal(appendNofollow, true);
    assert.equal(looped.ok, false);
    assert.equal(looped.error, 'sidecar_refused');
    assert.deepEqual(bytes(file), before);

    const opened = new Map();
    const nonFileFs = wrapFs({
      openSync(target, flags, mode) {
        const fd = fs.openSync(target, flags, mode);
        opened.set(fd, { target, flags });
        return fd;
      },
      fstatSync(fd) {
        const st = fs.fstatSync(fd);
        const info = opened.get(fd);
        if (info && info.target === file && (info.flags & fs.constants.O_APPEND)) {
          return shiftStat(st, 'not-file');
        }
        return st;
      },
    });
    const nonFile = await appendIdentityRow('1', row(18), { dir, env: ENABLED, fs: nonFileFs });
    assert.equal(nonFile.ok, false);
    assert.equal(nonFile.error, 'sidecar_refused');
    assert.deepEqual(bytes(file), before);

    let writes = 0;
    const shortFs = wrapFs({
      writeSync() {
        writes += 1;
        if (writes > 3) throw new Error('spin');
        return 0;
      },
    });
    const short = await appendIdentityRow('1', row(19), { dir, env: ENABLED, fs: shortFs });
    assert.equal(short.status, 500);
    assert.equal(short.error, 'sidecar_unavailable');
    assert.equal(writes, 1);
    assert.deepEqual(bytes(file), before);

    const partialDir = scratch();
    const seeded = await appendIdentityRow('1', row(40), { dir: partialDir, env: ENABLED });
    assert.equal(seeded.ok, true, seeded.error);
    const partialFile = fileOf(partialDir, '1');
    const beforePartial = bytes(partialFile);
    const beforeSize = beforePartial.length;
    let partialWrites = 0;
    const partialFs = wrapFs({
      writeSync(fd, payload, offset, length) {
        partialWrites += 1;
        if (partialWrites === 1) {
          const n = Math.max(1, Math.floor(length / 2));
          return fs.writeSync(fd, payload, offset, n);
        }
        return 0;
      },
    });
    const partial = await appendIdentityRow('1', row(41), { dir: partialDir, env: ENABLED, fs: partialFs });
    assert.equal(partial.status, 500);
    assert.equal(partial.error, 'sidecar_unavailable');
    assert.equal(fs.statSync(partialFile).size, beforeSize);
    assert.deepEqual(bytes(partialFile), beforePartial);
    const afterPartial = readIdentitySidecar('1', { dir: partialDir, env: ENABLED });
    assert.equal(afterPartial.ok, true);
    assert.equal(afterPartial.corrupt, false);
    assert.equal(afterPartial.rows.length, 1);

    const thrownDir = scratch();
    const thrownSeed = await appendIdentityRow('2', row(42), { dir: thrownDir, env: ENABLED });
    assert.equal(thrownSeed.ok, true, thrownSeed.error);
    const thrownFile = fileOf(thrownDir, '2');
    const beforeThrown = bytes(thrownFile);
    const thrownSize = beforeThrown.length;
    let thrownWrites = 0;
    const thrownFs = wrapFs({
      writeSync(fd, payload, offset, length) {
        thrownWrites += 1;
        if (thrownWrites === 1) {
          const n = Math.max(1, Math.floor(length / 2));
          return fs.writeSync(fd, payload, offset, n);
        }
        throw Object.assign(new Error('mid-write'), { code: 'EIO' });
      },
    });
    const thrown = await appendIdentityRow('2', row(43), { dir: thrownDir, env: ENABLED, fs: thrownFs });
    assert.equal(thrown.status, 500);
    assert.equal(thrown.error, 'sidecar_unavailable');
    assert.equal(fs.statSync(thrownFile).size, thrownSize);
    assert.deepEqual(bytes(thrownFile), beforeThrown);
    const afterThrown = readIdentitySidecar('2', { dir: thrownDir, env: ENABLED });
    assert.equal(afterThrown.ok, true);
    assert.equal(afterThrown.corrupt, false);
    assert.equal(afterThrown.rows.length, 1);

    const loose = scratch();
    fs.chmodSync(loose, 0o755);
    const tightened = await appendIdentityRow('2', row(20), { dir: loose, env: ENABLED });
    assert.equal(tightened.ok, true, tightened.error);
    assert.equal(fs.statSync(loose).mode & 0o777, 0o700);
    assert.equal(fs.statSync(fileOf(loose, '2')).mode & 0o777, 0o600);

    const stuckDir = scratch();
    fs.chmodSync(stuckDir, 0o755);
    const stuckFs = wrapFs({
      lstatSync(target) {
        const st = fs.lstatSync(target);
        if (target === stuckDir) return shiftStat(st, 'mode');
        return st;
      },
      chmodSync(target, mode) {
        if (target === stuckDir) return undefined;
        return fs.chmodSync(target, mode);
      },
    });
    const stuck = await appendIdentityRow('3', row(21), { dir: stuckDir, env: ENABLED, fs: stuckFs });
    assert.equal(stuck.ok, false);
    assert.equal(stuck.error, 'sidecar_refused');
    assert.equal(fs.existsSync(fileOf(stuckDir, '3')), false);

    const modeDir = scratch();
    fs.chmodSync(modeDir, 0o700);
    const modeFile = fileOf(modeDir, '4');
    fs.writeFileSync(modeFile, storedLine(22), { mode: 0o644 });
    fs.chmodSync(modeFile, 0o644);
    assert.equal(fs.statSync(modeFile).mode & 0o777, 0o644);
    const modeAppend = await appendIdentityRow('4', row(23), { dir: modeDir, env: ENABLED });
    assert.equal(modeAppend.ok, true, modeAppend.error);
    assert.equal(fs.statSync(modeFile).mode & 0o777, 0o600);
  });

  test('T16 the lock file is a regular file, exclusive, and closed when acquire fails', async () => {
    const fifoDir = scratch();
    fs.chmodSync(fifoDir, 0o700);
    const fifo = path.join(fifoDir, '1.lock');
    const made = spawnSync('mkfifo', [fifo]);
    assert.equal(made.status, 0, made.stderr.toString());
    const started = Date.now();
    const fifoResult = await appendIdentityRow('1', row(24), { dir: fifoDir, env: ENABLED, lockTimeoutSeconds: 1 });
    assert.ok(Date.now() - started < 500);
    assert.equal(fifoResult.ok, false);
    assert.equal(fifoResult.error, 'sidecar_refused');
    assert.equal(fs.existsSync(fileOf(fifoDir, '1')), false);

    async function lockLost(kind, hit) {
      const dir = scratch();
      fs.chmodSync(dir, 0o700);
      const lockFile = path.join(dir, '1.lock');
      let hits = 0;
      const fsImpl = wrapFs({
        lstatSync(target) {
          if (target !== lockFile) return fs.lstatSync(target);
          const st = fs.lstatSync(target);
          hits += 1;
          if (hits === hit) return shiftStat(st, kind);
          return st;
        },
      });
      const result = await appendIdentityRow('1', row(25), { dir, env: ENABLED, fs: fsImpl });
      assert.equal(result.ok, false, `${kind}:${hit}`);
      assert.equal(result.error, 'sidecar_lock_lost', `${kind}:${hit}`);
      assert.equal(fs.existsSync(fileOf(dir, '1')), false, `${kind}:${hit}`);
    }
    await lockLost('dev', 1);
    await lockLost('ino', 1);
    await lockLost('dev', 2);
    await lockLost('ino', 2);

    const probeDir = scratch();
    fs.chmodSync(probeDir, 0o700);
    const probe = flockStub(probeDir, 0);
    const probed = await appendIdentityRow('1', row(26), {
      dir: probeDir,
      env: ENABLED,
      fs: wrapFs({ flockBin: probe.script }),
    });
    assert.equal(probed.ok, false);
    assert.equal(probed.error, 'sidecar_lock_unavailable');
    assert.equal(fs.existsSync(fileOf(probeDir, '1')), false);

    const heldDir = scratch();
    fs.chmodSync(heldDir, 0o700);
    const heldLock = path.join(heldDir, '1.lock');
    let heldHits = 0;
    const closed = [];
    const heldFs = wrapFs({
      lstatSync(target) {
        if (target !== heldLock) return fs.lstatSync(target);
        const st = fs.lstatSync(target);
        heldHits += 1;
        if (heldHits === 2) return shiftStat(st, 'ino');
        return st;
      },
      closeSync(fd) {
        closed.push(fd);
        return fs.closeSync(fd);
      },
    });
    const held = await appendIdentityRow('1', row(27), { dir: heldDir, env: ENABLED, fs: heldFs });
    assert.equal(held.error, 'sidecar_lock_lost');
    assert.ok(closed.length >= 1);
    const followed = await appendIdentityRow('1', row(28), { dir: heldDir, env: ENABLED, lockTimeoutSeconds: 1 });
    assert.equal(followed.ok, true, followed.error);

    const loopDir = scratch();
    fs.chmodSync(loopDir, 0o700);
    const loopLock = path.join(loopDir, '1.lock');
    let loopNofollow = false;
    const loopFs = wrapFs({
      lstatSync(target) {
        if (target === loopLock) {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        return fs.lstatSync(target);
      },
      openSync(target, flags, mode) {
        if (target === loopLock) {
          loopNofollow = (flags & fs.constants.O_NOFOLLOW) !== 0;
          const err = new Error('ELOOP');
          err.code = 'ELOOP';
          throw err;
        }
        return fs.openSync(target, flags, mode);
      },
    });
    const looped = await appendIdentityRow('1', row(29), { dir: loopDir, env: ENABLED, fs: loopFs });
    assert.equal(loopNofollow, true);
    assert.equal(looped.error, 'sidecar_refused');
    assert.equal(fs.existsSync(fileOf(loopDir, '1')), false);

    const linkDir = scratch();
    fs.chmodSync(linkDir, 0o700);
    const lockTarget = path.join(scratch(), 'lock-target');
    fs.writeFileSync(lockTarget, 'locked');
    fs.symlinkSync(lockTarget, path.join(linkDir, '1.lock'));
    const linkStarted = Date.now();
    const linked = await appendIdentityRow('1', row(30), { dir: linkDir, env: ENABLED, lockTimeoutSeconds: 1 });
    assert.ok(Date.now() - linkStarted < 500);
    assert.equal(linked.error, 'sidecar_refused');
    assert.equal(fs.readFileSync(lockTarget, 'utf8'), 'locked');
    assert.equal(fs.existsSync(fileOf(linkDir, '1')), false);

    const timeoutDir = scratch();
    fs.chmodSync(timeoutDir, 0o700);
    const timeout = flockStub(timeoutDir, 75);
    const timed = await appendIdentityRow('1', row(31), {
      dir: timeoutDir,
      env: ENABLED,
      lockTimeoutSeconds: 0,
      fs: wrapFs({ flockBin: timeout.script }),
    });
    assert.equal(timed.ok, true, timed.error);
    const logged = fs.readFileSync(timeout.log, 'utf8');
    assert.match(logged, /--timeout 5 /);
    assert.equal(logged.includes('--timeout 0'), false);
  });
});

describe('identity book export and public surfaces', { concurrency: false }, () => {
  let session;
  let agentId;
  const taskId = 'xfuel-identity-surface-1';
  const chitId = 'chit-identity-surface-1';
  const tx = `0x${'ab'.repeat(32)}`;

  before(async () => {
    await initAIListener();
    const app = await createApp();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
    const agent = Wallet.createRandom();
    const listener = getAIListener();
    const regTask = {
      taskId,
      status: 'completed',
      createdAt: '2026-09-26T17:27:32Z',
      updatedAt: '2026-09-26T17:27:32Z',
      intent: {
        type: 'inference_request',
        model: 'theta/qwen3',
        paymentRail: 'usdc',
        paymentRef: `base:${tx}`,
        amount: '100000',
      },
      feeAmount: '500',
      netAmount: '99500',
      feeBps: 50,
      meta: {
        chain: 'base',
        provider: 'theta-edgecloud',
        payerWallet: agent.address,
      },
      result: { provider: 'theta-edgecloud', model: 'theta/qwen3' },
    };
    listener.activeTasks.set(regTask.taskId, regTask);
    await buildReceipt(regTask, { persistSignature: true, payerWallet: agent.address });
    const signatureTimestamp = Math.floor(Date.now() / 1000);
    const walletSignature = await agent.signMessage(
      canonicalRegisterRecoverMessage(taskId, agent.address, signatureTimestamp),
    );
    const regRes = await fetch(`${base}/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        task_id: taskId,
        agent_wallet: agent.address,
        wallet_signature: walletSignature,
        signature_timestamp: signatureTimestamp,
      }),
    });
    const regText = await regRes.text();
    assert.equal(regRes.status, 200, regText);
    const regBody = JSON.parse(regText);
    agentId = String(regBody.agent_id);
    session = regBody.session;
    assert.equal(typeof session, 'string');
    assert.equal(canonicalAgentId(agentId), agentId);
  });

  async function grab(url, headers = {}) {
    const res = await fetch(url, { headers, redirect: 'manual' });
    const body = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      type: res.headers.get('content-type'),
      location: res.headers.get('location'),
      vary: res.headers.get('vary'),
      cache: res.headers.get('cache-control'),
      body,
    };
  }

  function surfaces() {
    return [
      [`${base}/receipt/${chitId}`, {}],
      [`${base}/receipt/${chitId}?format=json`, {}],
      [`${base}/receipt/${chitId}.json`, {}],
      [`${base}/receipt/${chitId}`, { accept: 'application/json' }],
      [`${base}/receipt/${chitId}?format=auditor`, {}],
      [`${base}/receipt/${chitId}/og.png`, {}],
      [`${base}/receipt/${chitId}/preimage`, {}],
      [`${base}/receipt/${chitId}/inclusion`, {}],
      [`${base}/v1/receipts/${chitId}/inclusion`, {}],
      [`${base}/v1/receipts/${taskId}/inclusion`, {}],
      [`${base}/receipt/by-tx?tx=${tx}`, {}],
      [`${base}/receipt/by-tx?tx=${encodeURIComponent(`base:${tx}`)}`, {}],
      [`${base}/receipt/by-tx`, {}],
      [`${base}/receipt/${chitId}?tx=${tx}`, {}],
      [`${base}/receipt/${taskId}?format=json`, {}],
      [`${base}/receipt/${taskId}?format=auditor`, {}],
      [`${base}/receipt/${taskId}.json`, {}],
      [`${base}/receipt/${taskId}/og.png`, {}],
      [`${base}/receipt/${taskId}/preimage`, {}],
      [`${base}/v1/receipts/${taskId}/owner`, {}],
      [`${base}/v1/agents/${agentId}/book/owner`, {}],
      [`${base}/v1/book/slice?token=dummy-slice-token`, {}],
      [`${base}/v1/book/slice`, {}],
      [`${base}/public/export/hemei-treasury?format=json`, {}],
      [`${base}/v1/agents/${agentId}/book/webhook`, {}],
      [`${base}/receipt/chit-identity-missing-404`, {}],
      [`${base}/receipt/chit-identity-missing-404?format=json`, {}],
      [`${base}/receipt/chit-identity-missing-404.json`, {}],
      [`${base}/receipt/chit-identity-missing-404?format=auditor`, {}],
      [`${base}/receipt/chit-identity-missing-404/preimage`, {}],
    ];
  }

  function stableBody(sample) {
    const type = String(sample.type || '');
    if (type.includes('png') || type.includes('image/')) return sample.body;
    let text = sample.body.toString('utf8');
    text = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, 'TIME');
    text = text.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, (token) => {
      const [header, payload] = token.split('.');
      try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (claims && typeof claims === 'object') {
          for (const key of ['iat', 'exp', 'nbf']) {
            if (Object.prototype.hasOwnProperty.call(claims, key)) claims[key] = 0;
          }
          for (const key of ['exported_at', 'generated_at', 'verified_at', 'observed_at']) {
            if (Object.prototype.hasOwnProperty.call(claims, key)) claims[key] = 'TIME';
          }
          const next = Buffer.from(JSON.stringify(claims)).toString('base64url');
          return `${header}.${next}.SIG`;
        }
      } catch {
        /* leave a token that is not a JSON claim set */
      }
      return `${header}.${payload}.SIG`;
    });
    return Buffer.from(text);
  }

  test('T14 public receipt routes stay byte-identical with a populated sidecar', async () => {
    process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
    const first = [];
    const second = [];
    for (const [url, headers] of surfaces()) {
      first.push(await grab(url, headers));
      second.push(await grab(url, headers));
    }
    const stored = await appendIdentityRow(agentId, row(101, { note: SENTINEL, verdict: 'fails' }), {
      dir: sidecarDir,
      env: ENABLED,
    });
    assert.equal(stored.ok, true, stored.error);
    const third = [];
    for (const [url, headers] of surfaces()) third.push(await grab(url, headers));
    for (let i = 0; i < first.length; i += 1) {
      const url = surfaces()[i][0];
      assert.equal(third[i].status, first[i].status, url);
      assert.equal(third[i].type, first[i].type, url);
      assert.equal(third[i].location, first[i].location, url);
      const text = third[i].body.toString('utf8');
      assert.equal(text.includes(SENTINEL), false, url);
      assert.equal(text.includes('identity_rows'), false, url);
      assert.equal(text.includes('sidecar_corrupt'), false, url);
      assert.equal(text.includes(hexId(101)), false, url);
      assert.equal(stableBody(first[i]).equals(stableBody(second[i])), true, url);
      assert.equal(stableBody(third[i]).equals(stableBody(first[i])), true, url);
      if (url.includes('/receipt/chit-identity-missing-404')) {
        assert.equal(first[i].status, 404, url);
        assert.equal(third[i].status, 404, url);
      }
    }
  });

  test('T15 export requires possession, sets private headers, and omits rows when the flag is off', async () => {
    const hint = '{"error":"possession_required","message":"Send your Chit402 book session from POST /v1/agents/register","docs":"https://www.chit402.com/docs/private-spend"}';
    const open = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=1`);
    assert.equal(open.status, 401);
    assert.equal(open.body.toString('utf8'), hint);
    assert.equal(open.cache, 'private, no-store');
    const vary = String(open.vary || '').toLowerCase();
    assert.ok(vary.includes('x-xfuel-session'));
    assert.ok(vary.includes('x-xfuel-book-proof'));

    const wrong = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=1`, {
      'x-xfuel-session': 'dummy-session-identity-0000',
    });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.length, 0);

    const bare = await grab(`${base}/v1/agents/${agentId}/book/export?format=json`, {
      'x-xfuel-session': session,
    });
    const withFile = JSON.parse(bare.body.toString('utf8'));
    assert.equal(Object.hasOwn(withFile, 'identity_rows'), false);
    assert.equal(Object.hasOwn(withFile, 'identity'), false);
    assert.equal(withFile.schema, 'chit402.book_audit.v1');
    assert.equal(JSON.stringify(withFile).includes(SENTINEL), false);

    process.env.CHIT_IDENTITY_ROWS_ENABLED = 'false';
    const hidden = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=1`, {
      'x-xfuel-session': session,
    });
    process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
    const hiddenBody = JSON.parse(hidden.body.toString('utf8'));
    assert.equal(Object.hasOwn(hiddenBody, 'identity_rows'), false);
    assert.equal(Object.hasOwn(hiddenBody, 'identity'), false);
    delete withFile.exported_at;
    delete hiddenBody.exported_at;
    assert.deepEqual(hiddenBody, withFile);

    const shown = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=1`, {
      'x-xfuel-session': session,
    });
    assert.equal(shown.status, 200);
    assert.equal(shown.cache, 'private, no-store');
    const shownVary = String(shown.vary || '').toLowerCase().split(',').map((part) => part.trim());
    assert.equal(shownVary.filter((part) => part === 'x-xfuel-session').length, 1);
    assert.equal(shownVary.filter((part) => part === 'x-xfuel-book-proof').length, 1);
    const packed = JSON.parse(shown.body.toString('utf8'));
    assert.equal(packed.identity.corrupt, false);
    assert.equal(packed.identity.reason, null);
    assert.equal(packed.identity_rows.length, 1);
    assert.equal(packed.identity_rows[0].verdict, 'fails');
    assert.equal(packed.identity_rows[0].note, SENTINEL);
    assert.equal(packed.identity_rows[0].row_id, hexId(101));

    const byProof = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&limit=50&include_identity=1`, {
      'x-xfuel-book-proof': proofFor(Number(agentId), session),
    });
    assert.equal(byProof.status, 200);
    assert.equal(JSON.parse(byProof.body.toString('utf8')).identity_rows[0].row_id, hexId(101));

    const csv = await grab(`${base}/v1/agents/${agentId}/book/export?include_identity=1`, {
      'x-xfuel-session': session,
    });
    assert.equal(csv.status, 200);
    assert.equal(csv.body.toString('utf8').includes(SENTINEL), false);
    assert.equal(csv.body.toString('utf8').includes('identity_rows'), false);
  });

  test('T15 POST include_identity=1 is a fixed 400 and does not echo the request', async () => {
    const cases = [
      [`${base}/v1/agents/${agentId}/book/export?include_identity=1`, { session }],
      [`${base}/v1/agents/${agentId}/book/export`, { include_identity: 1, note: SENTINEL, session }],
      [`${base}/v1/agents/${agentId}/book/export?format=json`, { include_identity: '1', session }],
      [`${base}/v1/agents/01/book/export?include_identity=1`, { include_identity: 1 }],
    ];
    for (const [url, body] of cases) {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-xfuel-session': session,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      assert.equal(res.status, 400, text);
      assert.equal(text, FIXED_POST);
      assert.equal(text.includes(session), false);
      assert.equal(text.includes(SENTINEL), false);
      assert.equal(text.includes(agentId), false);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const vary = String(res.headers.get('vary') || '').toLowerCase();
      assert.ok(vary.includes('x-xfuel-session'), vary);
      assert.ok(vary.includes('x-xfuel-book-proof'), vary);
    }
    const notOptIn = await fetch(`${base}/v1/agents/${agentId}/book/export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ include_identity: true, include_identity_note: SENTINEL }),
    });
    const notOptInText = await notOptIn.text();
    assert.equal(notOptIn.status, 401);
    assert.equal(notOptInText.includes(SENTINEL), false);
    assert.equal(queryIncludesIdentity({ url: '/book/export?include_identity=1' }), true);
    assert.equal(queryIncludesIdentity({ url: '/book/export?include_identity=true' }), false);
    assert.equal(bodyIncludesIdentity({ body: { include_identity: 1 } }), true);
    assert.equal(bodyIncludesIdentity({ body: { include_identity: '1' } }), true);
    assert.equal(bodyIncludesIdentity({ body: { include_identity: true } }), false);
    assert.equal(bodyIncludesIdentity({ body: { include_identity: 2 } }), false);
  });

  test('T15 and T16 non-canonical export ids are a fixed 400 with no echo', async () => {
    for (const id of ['01', '1e2', '0', '-1', 'abc', '..%2F', '1e2']) {
      const raw = id === '..%2F' ? '..%2F' : encodeURIComponent(id);
      const res = await fetch(`${base}/v1/agents/${raw}/book/export?format=json&include_identity=1`);
      const text = await res.text();
      assert.equal(res.status, 400, `${id} ${res.status} ${text}`);
      assert.equal(text, FIXED_AGENT, id);
      assert.equal(text.includes(id), false, id);
      assert.equal(text.includes(SENTINEL), false, id);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    }
  });

  test('T15 a corrupt sidecar is reported and the read does not change the file', async () => {
    const file = fileOf(sidecarDir, agentId);
    const before = bytes(file);
    const torn = `${before.toString('utf8')}${JSON.stringify(row(140, { verdict: 'fails', note: `${SENTINEL}-torn` }))}`;
    fs.writeFileSync(file, torn);
    const stat = fs.statSync(file);
    const res = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=1`, {
      'x-xfuel-session': session,
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body.toString('utf8'));
    assert.equal(body.identity.corrupt, true);
    assert.equal(body.identity.reason, 'sidecar_corrupt');
    assert.equal(Object.hasOwn(body, 'identity_rows'), false);
    assert.equal(JSON.stringify(body).includes(`${SENTINEL}-torn`), false);
    assert.equal(JSON.stringify(body).includes(hexId(140)), false);
    assert.deepEqual(bytes(file), Buffer.from(torn));
    assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
    fs.writeFileSync(file, before);
    const restored = readIdentitySidecar(agentId, { dir: sidecarDir, env: ENABLED });
    assert.equal(restored.corrupt, false);
    assert.equal(restored.rows.length, 1);
  });

  test('T15 slices, webhooks, public pull, owner view, and the default export omit identity rows', async () => {
    const urls = [
      `${base}/v1/book/slice?token=${SENTINEL}`,
      `${base}/public/export/hemei-treasury?format=json`,
      `${base}/public/export/hemei-treasury?format=csv`,
      `${base}/v1/receipts/${taskId}/owner`,
      `${base}/v1/agents/${agentId}/book/owner`,
      `${base}/v1/agents/${agentId}/book/webhook`,
      `${base}/v1/agents/${agentId}/book`,
    ];
    for (const url of urls) {
      const res = await grab(url, { 'x-xfuel-session': session, authorization: 'Bearer dummy' });
      const text = res.body.toString('utf8');
      assert.equal(text.includes('identity_rows'), false, url);
      assert.equal(text.includes('sidecar_corrupt'), false, url);
      assert.equal(text.includes(hexId(101)), false, url);
    }
    const csv = await grab(`${base}/v1/agents/${agentId}/book/export`, { 'x-xfuel-session': session });
    const html = await grab(`${base}/v1/agents/${agentId}/book/export?format=html`, { 'x-xfuel-session': session });
    assert.equal(csv.body.toString('utf8').includes(SENTINEL), false);
    assert.equal(html.body.toString('utf8').includes(SENTINEL), false);
    const plain = await grab(`${base}/v1/agents/${agentId}/book/export?format=json`, { 'x-xfuel-session': session });
    const opted = await grab(`${base}/v1/agents/${agentId}/book/export?format=json&include_identity=true`, {
      'x-xfuel-session': session,
    });
    const plainBody = JSON.parse(plain.body.toString('utf8'));
    const optedBody = JSON.parse(opted.body.toString('utf8'));
    assert.equal(Object.hasOwn(plainBody, 'identity_rows'), false);
    assert.equal(Object.hasOwn(optedBody, 'identity_rows'), false);
    delete plainBody.exported_at;
    delete optedBody.exported_at;
    assert.deepEqual(optedBody, plainBody);
  });

  test('T15 flag off export matches the unauthenticated book response', async () => {
    const hint = '{"error":"possession_required","message":"Send your Chit402 book session from POST /v1/agents/register","docs":"https://www.chit402.com/docs/private-spend"}';
    const plain = await grab(`${base}/v1/agents/01/book/export?format=json`);
    assert.equal(plain.status, 401);
    assert.equal(plain.body.toString('utf8'), hint);

    process.env.CHIT_IDENTITY_ROWS_ENABLED = 'false';
    try {
      const opted = await grab(`${base}/v1/agents/01/book/export?format=json&include_identity=1`);
      assert.equal(opted.status, 401);
      assert.equal(opted.body.toString('utf8'), hint);
      assert.equal(opted.body.toString('utf8').includes('invalid_agent_id'), false);

      const byQuery = await fetch(`${base}/v1/agents/${agentId}/book/export?include_identity=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ include_identity: 1 }),
      });
      const queryText = await byQuery.text();
      assert.equal(byQuery.status, 401);
      assert.equal(queryText, hint);

      const byBody = await fetch(`${base}/v1/agents/${agentId}/book/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ include_identity: 1 }),
      });
      const bodyText = await byBody.text();
      assert.equal(byBody.status, 401);
      assert.equal(bodyText, hint);
    } finally {
      process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
    }
  });

  test('T15 encoded include_identity is refused and uppercase JSON still opts in', async () => {
    process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
    const encoded = [
      `${base}/v1/agents/${agentId}/book/export?%69nclude_identity=1`,
      `${base}/v1/agents/${agentId}/book/export?include_identity=%31`,
    ];
    for (const url of encoded) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-xfuel-session': session },
        body: JSON.stringify({}),
      });
      const text = await res.text();
      assert.equal(res.status, 400, `${url} ${text}`);
      assert.equal(text, FIXED_POST);
      const vary = String(res.headers.get('vary') || '').toLowerCase();
      assert.ok(vary.includes('x-xfuel-session'), vary);
      assert.ok(vary.includes('x-xfuel-book-proof'), vary);
    }

    const shown = await grab(`${base}/v1/agents/${agentId}/book/export?format=JSON&include_identity=1`, {
      'x-xfuel-session': session,
    });
    assert.equal(shown.status, 200);
    const packed = JSON.parse(shown.body.toString('utf8'));
    assert.equal(packed.identity_rows[0].row_id, hexId(101));
  });

  test('the default sidecar directory is not created by reads or by this suite', () => {
    assert.equal(defaultIdentitySidecarDir().endsWith(`${path.sep}data${path.sep}identity-rows`), true);
    assert.equal(fs.existsSync(repoDataDir), repoDataExisted);
  });
});
