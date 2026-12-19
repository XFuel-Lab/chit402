/**
 * Holder-private identity sidecar.
 *
 * One JSONL file per agent: data/identity-rows/<agent_id>.jsonl.
 * Receipt files, the receipt log, and public receipt routes are not read
 * or written here. Rows are appended only while CHIT_IDENTITY_ROWS_ENABLED
 * is exactly "true" or "1". Turning the flag off stops writes and exports
 * and leaves any sidecar file already on disk as it is.
 *
 * A linked receipt keeps its sidecar rows for at least the gateway
 * retention floor (receipt-policy RETENTION_DAYS_FLOOR, 365 days). This
 * module has no deletion path, so a row is not removed while that receipt
 * is still inside its retention window.
 *
 * Reads do not create, repair, or shorten a file. A torn tail, invalid
 * UTF-8, a duplicate object key, or a line that is not one identity row
 * marks the whole file corrupt. Concurrent
 * appends for one agent take an exclusive flock on a lock file opened
 * with O_NOFOLLOW, the same shape as the receipt log lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RETENTION_DAYS_FLOOR } from './receipt-policy.js';

export const IDENTITY_ROWS_PER_RECEIPT_CAP = 64;
export const IDENTITY_SIDECAR_DIR_MODE = 0o700;
export const IDENTITY_SIDECAR_FILE_MODE = 0o600;
export const IDENTITY_SIDECAR_RETENTION_DAYS_FLOOR = RETENTION_DAYS_FLOOR;
export const FLOCK_BIN = '/usr/bin/flock';

export const INVALID_AGENT_ID_BODY = Object.freeze({ error: 'invalid_agent_id' });
export const IDENTITY_EXPORT_POST_REFUSED = Object.freeze({
  error: 'identity_export_post_refused',
});

const ROW_ID = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AGENT_ID = /^[1-9][0-9]*$/;
const CONFLICT_EXIT = 75;
const queues = new Map();

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_CLOEXEC = fs.constants.O_CLOEXEC ?? 0;

function envOf(opts) {
  return opts?.env || process.env;
}

export function identityRowsEnabled(env = process.env) {
  const value = env?.CHIT_IDENTITY_ROWS_ENABLED;
  return value === 'true' || value === '1';
}

/**
 * Canonical agent id. Digits only, no leading zero, and the same text
 * Number() would print back. `01`, `1e2`, `0`, `-1`, and `../` are rejected.
 * @param {unknown} id
 * @returns {string|null}
 */
export function canonicalAgentId(id) {
  if (typeof id !== 'string') return null;
  if (!AGENT_ID.test(id)) return null;
  const n = Number(id);
  if (!Number.isSafeInteger(n)) return null;
  if (String(n) !== id) return null;
  return id;
}

export function defaultIdentitySidecarDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/identity-rows');
}

export function resolveIdentitySidecarDir(opts = {}) {
  if (opts.dir != null && String(opts.dir).trim() !== '') return path.resolve(String(opts.dir));
  const fromEnv = envOf(opts).CHIT_IDENTITY_ROWS_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  return defaultIdentitySidecarDir();
}

/** Retention floor wired to receipt policy. Rows are kept, not pruned. */
export function identitySidecarRetention() {
  return Object.freeze({
    min_days: IDENTITY_SIDECAR_RETENTION_DAYS_FLOOR,
    prune: false,
    while_receipt_retained: 'keep',
  });
}

function fail(status, error) {
  return { ok: false, status, error };
}

function sidecarFile(dir, id) {
  const name = `${id}.jsonl`;
  const file = path.join(dir, name);
  if (path.relative(dir, file) !== name) return null;
  return file;
}

function lockPath(dir, id) {
  const name = `${id}.lock`;
  const file = path.join(dir, name);
  if (path.relative(dir, file) !== name) return null;
  return file;
}

function modeBits(st) {
  return st.mode & 0o777;
}

function closeQuietly(fsImpl, fd) {
  if (fd == null) return;
  try { fsImpl.closeSync(fd); } catch { /* already closed */ }
}

function plainRow(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isStoredRow(value) {
  if (!plainRow(value)) return false;
  if (typeof value.row_id !== 'string' || !ROW_ID.test(value.row_id)) return false;
  if (typeof value.row_hash !== 'string' || !HEX64.test(value.row_hash)) return false;
  if (typeof value.receipt_hash !== 'string' || !HEX64.test(value.receipt_hash)) return false;
  return true;
}

/**
 * True when a JSON text repeats an object key at the same object, at any
 * depth. JSON.parse keeps the last key. A tampered line must not do that.
 * A structural miss returns false so the caller can fail closed on parse.
 */
function jsonTextHasDuplicateKeys(text) {
  let i = 0;
  const n = text.length;

  function skipWs() {
    while (i < n) {
      const c = text[i];
      if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') return;
      i += 1;
    }
  }

  function parseString() {
    if (text[i] !== '"') return null;
    i += 1;
    let out = '';
    while (i < n) {
      const c = text[i];
      if (c === '\\') {
        const e = text[i + 1];
        if (e === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (!Object.prototype.hasOwnProperty.call(map, e)) return null;
        out += map[e];
        i += 2;
        continue;
      }
      if (c === '"') {
        i += 1;
        return out;
      }
      if (c.charCodeAt(0) < 0x20) return null;
      out += c;
      i += 1;
    }
    return null;
  }

  function parseNumber() {
    const start = i;
    if (text[i] === '-') i += 1;
    if (text[i] === '0') i += 1;
    else if (text[i] >= '1' && text[i] <= '9') {
      while (text[i] >= '0' && text[i] <= '9') i += 1;
    } else return false;
    if (text[i] === '.') {
      i += 1;
      if (!(text[i] >= '0' && text[i] <= '9')) return false;
      while (text[i] >= '0' && text[i] <= '9') i += 1;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i += 1;
      if (text[i] === '+' || text[i] === '-') i += 1;
      if (!(text[i] >= '0' && text[i] <= '9')) return false;
      while (text[i] >= '0' && text[i] <= '9') i += 1;
    }
    return i > start;
  }

  function parseValue() {
    skipWs();
    if (i >= n) return false;
    const c = text[i];
    if (c === '"') return parseString() !== null;
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === 't' && text.startsWith('true', i)) { i += 4; return true; }
    if (c === 'f' && text.startsWith('false', i)) { i += 5; return true; }
    if (c === 'n' && text.startsWith('null', i)) { i += 4; return true; }
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    return false;
  }

  function parseObject() {
    i += 1;
    skipWs();
    const seen = new Set();
    if (text[i] === '}') { i += 1; return true; }
    while (i < n) {
      skipWs();
      if (text[i] !== '"') return false;
      const key = parseString();
      if (key == null) return false;
      if (seen.has(key)) return 'dup';
      seen.add(key);
      skipWs();
      if (text[i] !== ':') return false;
      i += 1;
      const child = parseValue();
      if (child === 'dup') return 'dup';
      if (child !== true) return false;
      skipWs();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === '}') { i += 1; return true; }
      return false;
    }
    return false;
  }

  function parseArray() {
    i += 1;
    skipWs();
    if (text[i] === ']') { i += 1; return true; }
    while (i < n) {
      const child = parseValue();
      if (child === 'dup') return 'dup';
      if (child !== true) return false;
      skipWs();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === ']') { i += 1; return true; }
      return false;
    }
    return false;
  }

  return parseValue() === 'dup';
}

/**
 * Fail closed. A missing file is an empty book. Anything that is not a
 * sequence of complete row lines is corrupt, including a torn last line
 * that would still parse.
 * @param {string} text
 */
export function parseIdentitySidecar(text) {
  if (typeof text !== 'string') return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
  if (text.length === 0) return { corrupt: false, rows: [] };
  if (!text.endsWith('\n')) return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
  const lines = text.split('\n');
  lines.pop();
  const rows = [];
  const seen = new Map();
  for (const line of lines) {
    if (line.length === 0) return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    if (jsonTextHasDuplicateKeys(line)) {
      return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    if (!isStoredRow(value)) return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    const prev = seen.get(value.row_id);
    if (prev != null && prev !== value.row_hash) {
      return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    seen.set(value.row_id, value.row_hash);
    rows.push(value);
  }
  return { corrupt: false, rows };
}

function rowLine(row) {
  if (!plainRow(row)) return null;
  let text;
  try {
    text = JSON.stringify(row);
  } catch {
    return null;
  }
  if (typeof text !== 'string' || text.length < 2 || text.includes('\n')) return null;
  let again;
  try {
    again = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isStoredRow(again)) return null;
  if (again.row_id !== row.row_id || again.row_hash !== row.row_hash || again.receipt_hash !== row.receipt_hash) {
    return null;
  }
  return text;
}

function queryStringOf(req) {
  const url = String(req?.originalUrl || req?.url || '');
  const noHash = url.split('#')[0];
  const mark = noHash.indexOf('?');
  if (mark < 0) return '';
  return noHash.slice(mark + 1);
}

/** True when the raw query has include_identity=1. Other values do not opt in. */
export function queryIncludesIdentity(req) {
  const query = queryStringOf(req);
  if (!query) return false;
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    const val = eq < 0 ? '' : part.slice(eq + 1);
    let decodedKey;
    let decodedVal;
    try {
      decodedKey = decodeURIComponent(key.replace(/\+/g, ' '));
      decodedVal = decodeURIComponent(val.replace(/\+/g, ' '));
    } catch {
      continue;
    }
    if (decodedKey === 'include_identity' && decodedVal === '1') return true;
  }
  return false;
}

/** True when the JSON body field include_identity is 1 or "1". */
export function bodyIncludesIdentity(req) {
  const body = req?.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (!Object.prototype.hasOwnProperty.call(body, 'include_identity')) return false;
  const value = body.include_identity;
  return value === 1 || value === '1';
}

function runFlock(fsImpl, fd, args, timeoutMs) {
  const bin = fsImpl === fs ? FLOCK_BIN : (fsImpl.flockBin || FLOCK_BIN);
  return spawnSync(bin, args, {
    stdio: ['ignore', 'ignore', 'ignore', fd],
    timeout: timeoutMs,
  });
}

function sameInode(fsImpl, fd, file) {
  let a;
  let b;
  try {
    a = fsImpl.fstatSync(fd);
    b = fsImpl.lstatSync(file);
  } catch {
    return false;
  }
  return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Exclusive flock for one append. The descriptor stays open until `release`.
 * A second open of the lock file must fail a non-blocking flock.
 */
function acquireAppendLock(fsImpl, file, timeoutSec) {
  let st = null;
  try {
    st = fsImpl.lstatSync(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') return { ok: false, error: 'sidecar_refused' };
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, error: 'sidecar_refused' };
  }
  let fd;
  try {
    fd = fsImpl.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | O_NOFOLLOW | O_CLOEXEC, IDENTITY_SIDECAR_FILE_MODE);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EEXIST') return { ok: false, error: 'sidecar_refused' };
    return { ok: false, error: 'sidecar_lock_unavailable' };
  }
  try {
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, error: 'sidecar_refused', fd };
    fsImpl.fchmodSync(fd, IDENTITY_SIDECAR_FILE_MODE);
    const wait = runFlock(fsImpl, fd, ['--exclusive', '--timeout', String(timeoutSec), '3'], (timeoutSec + 2) * 1000);
    if (wait.status !== 0) return { ok: false, error: 'sidecar_lock_unavailable', fd };
    if (!sameInode(fsImpl, fd, file)) return { ok: false, error: 'sidecar_lock_lost', fd };
    let probeFd = null;
    let probe;
    try {
      probeFd = fsImpl.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
      probe = runFlock(
        fsImpl,
        probeFd,
        ['--exclusive', '--nonblock', '--conflict-exit-code', String(CONFLICT_EXIT), '3'],
        5000,
      );
    } catch (err) {
      probe = { status: null, code: err?.code || 'probe_open' };
    } finally {
      closeQuietly(fsImpl, probeFd);
    }
    if (probe.status !== CONFLICT_EXIT) return { ok: false, error: 'sidecar_lock_unavailable', fd };
    if (!sameInode(fsImpl, fd, file)) return { ok: false, error: 'sidecar_lock_lost', fd };
    return { ok: true, fd };
  } catch {
    return { ok: false, error: 'sidecar_lock_unavailable', fd };
  }
}

function ensureDir(fsImpl, dir) {
  let st;
  try {
    st = fsImpl.lstatSync(dir);
  } catch (err) {
    if (err?.code !== 'ENOENT') return fail(400, 'sidecar_refused');
    try {
      fsImpl.mkdirSync(dir, { recursive: true, mode: IDENTITY_SIDECAR_DIR_MODE });
      fsImpl.chmodSync(dir, IDENTITY_SIDECAR_DIR_MODE);
      st = fsImpl.lstatSync(dir);
    } catch {
      return fail(400, 'sidecar_refused');
    }
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return fail(400, 'sidecar_refused');
  if (modeBits(st) !== IDENTITY_SIDECAR_DIR_MODE) {
    try {
      fsImpl.chmodSync(dir, IDENTITY_SIDECAR_DIR_MODE);
      st = fsImpl.lstatSync(dir);
    } catch {
      return fail(400, 'sidecar_refused');
    }
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory() || modeBits(st) !== IDENTITY_SIDECAR_DIR_MODE) {
    return fail(400, 'sidecar_refused');
  }
  return { ok: true };
}

function fsyncDir(fsImpl, dir) {
  let fd = null;
  try {
    fd = fsImpl.openSync(dir, fs.constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    const st = fsImpl.fstatSync(fd);
    if (!st.isDirectory()) return;
    fsImpl.fsyncSync(fd);
  } catch {
    /* directory fsync is best effort */
  } finally {
    closeQuietly(fsImpl, fd);
  }
}

/**
 * Read one sidecar file. Does not create the directory or the file, and
 * does not repair a torn line. Flag off returns served:false and does not
 * open the file.
 */
export function readIdentitySidecar(agentId, opts = {}) {
  const env = envOf(opts);
  if (!identityRowsEnabled(env)) {
    return { ok: true, served: false, corrupt: false, rows: null };
  }
  const id = canonicalAgentId(agentId);
  if (!id) return { ok: false, served: true, status: 400, error: 'invalid_agent_id', corrupt: false, rows: null };
  const fsImpl = opts.fs || fs;
  const dir = resolveIdentitySidecarDir(opts);
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, served: true, corrupt: false, rows: [] };
    }
    return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  }
  const file = sidecarFile(dir, id);
  if (!file) return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  let st;
  try {
    st = fsImpl.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, served: true, corrupt: false, rows: [] };
    return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  }
  let fd = null;
  try {
    fd = fsImpl.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) {
      return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    const buf = Buffer.alloc(opened.size);
    let off = 0;
    while (off < buf.length) {
      const n = fsImpl.readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off < buf.length) {
      return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (err) {
      if (err instanceof TypeError) {
        return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
      }
      throw err;
    }
    const parsed = parseIdentitySidecar(text);
    if (parsed.corrupt) {
      return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    return { ok: true, served: true, corrupt: false, rows: parsed.rows };
  } catch {
    return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  } finally {
    closeQuietly(fsImpl, fd);
  }
}

function countsOf(rows) {
  const byId = new Map();
  const perReceipt = new Map();
  for (const row of rows) {
    byId.set(row.row_id, row.row_hash);
    perReceipt.set(row.receipt_hash, (perReceipt.get(row.receipt_hash) || 0) + 1);
  }
  return { byId, perReceipt };
}

function appendUnderLock(id, line, row, opts) {
  const fsImpl = opts.fs || fs;
  const dir = resolveIdentitySidecarDir(opts);
  const ready = ensureDir(fsImpl, dir);
  if (!ready.ok) return ready;
  const file = sidecarFile(dir, id);
  const lockFile = lockPath(dir, id);
  if (!file || !lockFile) return fail(400, 'sidecar_refused');
  const timeoutSec = Number.isInteger(opts.lockTimeoutSeconds) && opts.lockTimeoutSeconds > 0
    ? opts.lockTimeoutSeconds
    : 5;
  const lock = acquireAppendLock(fsImpl, lockFile, timeoutSec);
  if (!lock.ok) {
    closeQuietly(fsImpl, lock.fd);
    return fail(lock.error === 'sidecar_refused' ? 400 : 503, lock.error);
  }
  try {
    let existing = null;
    try {
      existing = fsImpl.lstatSync(file);
    } catch (err) {
      if (err?.code !== 'ENOENT') return fail(400, 'sidecar_refused');
    }
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      return fail(400, 'sidecar_refused');
    }
    const loaded = readIdentitySidecar(id, { ...opts, env: envOf(opts), dir, fs: fsImpl });
    if (loaded.corrupt) return fail(409, 'sidecar_corrupt');
    const rows = loaded.rows || [];
    const { byId, perReceipt } = countsOf(rows);
    const prev = byId.get(row.row_id);
    if (prev === row.row_hash) return { ok: true, status: 200, idempotent: true, created: false };
    if (prev != null) return fail(409, 'equivocating_row_id');
    const used = perReceipt.get(row.receipt_hash) || 0;
    if (used >= IDENTITY_ROWS_PER_RECEIPT_CAP) return fail(409, 'identity_row_cap');
    let before = null;
    try {
      before = fsImpl.lstatSync(file);
    } catch (err) {
      if (err?.code !== 'ENOENT') return fail(400, 'sidecar_refused');
    }
    if (before && (before.isSymbolicLink() || !before.isFile())) return fail(400, 'sidecar_refused');
    const payload = Buffer.from(`${line}\n`, 'utf8');
    let fd = null;
    try {
      fd = fsImpl.openSync(
        file,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | O_NOFOLLOW | O_CLOEXEC,
        IDENTITY_SIDECAR_FILE_MODE,
      );
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile()) return fail(400, 'sidecar_refused');
      if (before && (opened.dev !== before.dev || opened.ino !== before.ino)) {
        return fail(400, 'sidecar_refused');
      }
      fsImpl.fchmodSync(fd, IDENTITY_SIDECAR_FILE_MODE);
      const beforeSize = opened.size;
      const rollbackPartialWrite = () => {
        try {
          fsImpl.ftruncateSync(fd, beforeSize);
          fsImpl.fsyncSync(fd);
        } catch {
          /* a failed rollback still returns sidecar_unavailable */
        }
      };
      let off = 0;
      while (off < payload.length) {
        let n;
        try {
          n = fsImpl.writeSync(fd, payload, off, payload.length - off);
        } catch (err) {
          rollbackPartialWrite();
          throw err;
        }
        if (n <= 0) {
          rollbackPartialWrite();
          return fail(500, 'sidecar_unavailable');
        }
        off += n;
      }
      fsImpl.fsyncSync(fd);
    } catch (err) {
      if (err?.code === 'ELOOP') return fail(400, 'sidecar_refused');
      return fail(500, 'sidecar_unavailable');
    } finally {
      closeQuietly(fsImpl, fd);
    }
    fsyncDir(fsImpl, dir);
    return { ok: true, status: 201, idempotent: false, created: true };
  } finally {
    closeQuietly(fsImpl, lock.fd);
  }
}

function enqueue(key, fn) {
  const prev = queues.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

/**
 * Append one identity row. Same row_id and row_hash is an idempotent no-op.
 * Same row_id and a different row_hash is 409 equivocating_row_id.
 * The 65th distinct row for one receipt_hash is refused.
 * Flag off does not touch the filesystem.
 */
export function appendIdentityRow(agentId, row, opts = {}) {
  if (!identityRowsEnabled(envOf(opts))) return Promise.resolve(fail(403, 'identity_rows_disabled'));
  const id = canonicalAgentId(agentId);
  if (!id) return Promise.resolve({ ...fail(400, 'invalid_agent_id'), body: INVALID_AGENT_ID_BODY });
  const line = rowLine(row);
  if (!line) return Promise.resolve(fail(400, 'invalid_identity_row'));
  const stored = JSON.parse(line);
  const dir = resolveIdentitySidecarDir(opts);
  return enqueue(`${dir}\0${id}`, () => appendUnderLock(id, line, stored, { ...opts, dir }));
}

/**
 * Opt-in book export attachment. Flag off returns serve:false and does not
 * open a sidecar file. A corrupt file sets the identity section and does
 * not return a partial row list.
 */
export function loadIdentityExport(agentId, opts = {}) {
  const env = envOf(opts);
  if (!identityRowsEnabled(env)) return { serve: false };
  const id = canonicalAgentId(typeof agentId === 'string' ? agentId : '');
  if (!id) return { serve: false, status: 400, body: INVALID_AGENT_ID_BODY };
  const loaded = readIdentitySidecar(id, { ...opts, env });
  if (!loaded || loaded.served === false) return { serve: false };
  if (loaded.corrupt) {
    return { serve: true, identity: { corrupt: true, reason: 'sidecar_corrupt' } };
  }
  return {
    serve: true,
    identity_rows: Array.isArray(loaded.rows) ? loaded.rows.slice() : [],
    identity: { corrupt: false, reason: null },
  };
}

/** Test helper. Drops in-process append queues. */
export function _resetIdentitySidecarQueuesForTest() {
  queues.clear();
}
