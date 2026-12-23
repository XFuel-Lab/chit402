/**
 * Holder-private signed lineage sidecar.
 *
 * One JSONL journal and one durable book ref per agent:
 *   data/lineage-rows/<agent_id>.jsonl
 *   data/lineage-rows/<agent_id>.bookref
 * Edges are appended only while CHIT_LINEAGE_ROWS_ENABLED is exactly
 * "true" or "1". Reads never create the directory, the journal, or the
 * book ref. Flag off never opens a sidecar file.
 *
 * A linked receipt keeps its sidecar rows for at least the gateway
 * retention floor (receipt-policy RETENTION_DAYS_FLOOR, 365 days). This
 * module has no deletion path.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RETENTION_DAYS_FLOOR } from './receipt-policy.js';
import { jcsCanonicalize } from './offer-receipt.js';
import { signJwsAsync, verifyJws, getIssuerPublicKeyJwk, getIssuerKid } from './issuer-key.js';
import { issuerHistoryPublicKeys, issuerKeyWindow, latestIssuerHistoryDocument } from './issuer-history.js';
import { buildReceipt } from './receipt.js';

export const LINEAGE_SIDECAR_DIR_MODE = 0o700;
export const LINEAGE_SIDECAR_FILE_MODE = 0o600;
export const LINEAGE_SIDECAR_RETENTION_DAYS_FLOOR = RETENTION_DAYS_FLOOR;
export const LINEAGE_EDGE_CAP = 4096;
export const LINEAGE_FILE_CAP_BYTES = 16 * 1024 * 1024;
export const LINEAGE_OPAQUE_CAP = 256;
export const LINEAGE_WALK_CAP = 64;
export const FLOCK_BIN = '/usr/bin/flock';
export const LINEAGE_ROW_TYP = 'chit402-lineage-row+jwt';
export const LINEAGE_CANON = 'chit402-jcs-v1';

export const INVALID_AGENT_ID_BODY = Object.freeze({ error: 'invalid_agent_id' });
export const LINEAGE_EXPORT_POST_REFUSED = Object.freeze({ error: 'lineage_export_post_refused' });
export const BOOK_OWNERSHIP_REQUIRED = Object.freeze({ error: 'book_ownership_required' });
export const INVALID_LINEAGE_REQUEST = Object.freeze({ error: 'invalid_lineage_request' });
export const SIDECAR_CORRUPT_BODY = Object.freeze({ error: 'sidecar_corrupt' });
export const UNMATCHED_NOT_FOUND = Object.freeze({ error: 'not_found' });

const EDGE_ID = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const AGENT_ID = /^[1-9][0-9]*$/;
const BOOKREF_TEXT = /^[0-9a-f]{32}\n$/;
const RFC3339_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const RELATIONS = new Set(['delegated_spend', 'subtask_payment', 'a2a_handoff']);
const TIMINGS = new Set(['settlement_adjacent', 'bound_later']);
const CONSENTS = new Set(['same_book', 'dual_possession', 'unconfirmed']);
const ROW_KEYS = [
  'anchor_ref', 'canon', 'child', 'cross_book', 'edge_id', 'issued_at',
  'parent', 'parent_consent', 'relation', 'row_hash', 'row_version', 'schema',
  'signature', 'timing',
];
const PARENT_KEYS = ['book_ref', 'payment_key', 'receipt_hash', 'task_id'];
const CHILD_KEYS = ['book_ref', 'payment_key', 'receipt_hash', 'task_id'];
const PAYMENT_KEYS = ['asset', 'auth_nonce', 'chain_id', 'payer', 'tx_ref'];
const SIG_KEYS = ['alg', 'jws', 'kid'];
const BODY_CREDENTIAL_KEYS = [
  'session', 'proof', 'hmac', 'parent_session', 'parent_book_proof', 'parent_proof', 'parent_hmac',
];
const CONFLICT_EXIT = 75;
const queues = new Map();
const openLog = [];
let openLogEnabled = false;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_CLOEXEC = fs.constants.O_CLOEXEC ?? 0;

const CHAIN_PREFIXES = [
  ['eip155:84532:', 'eip155:84532', false],
  ['eip155:8453:', 'eip155:8453', false],
  ['eip155:5042002:', 'eip155:5042002', false],
  ['eip155:5042:', 'eip155:5042', false],
  ['base-sepolia:', 'eip155:84532', false],
  ['base:', 'eip155:8453', false],
  ['solana-devnet:', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', true],
  ['solana:', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', true],
  ['arc-testnet:', 'eip155:5042002', false],
  ['arc:', 'eip155:5042', false],
];

function envOf(opts) {
  return opts?.env || process.env;
}

export function lineageRowsEnabled(env = process.env) {
  const value = env?.CHIT_LINEAGE_ROWS_ENABLED;
  return value === 'true' || value === '1';
}

export function canonicalAgentId(id) {
  if (typeof id !== 'string') return null;
  if (!AGENT_ID.test(id)) return null;
  const n = Number(id);
  if (!Number.isSafeInteger(n)) return null;
  if (String(n) !== id) return null;
  return id;
}

export function defaultLineageSidecarDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/lineage-rows');
}

export function resolveLineageSidecarDir(opts = {}) {
  if (opts.dir != null && String(opts.dir).trim() !== '') return path.resolve(String(opts.dir));
  const fromEnv = envOf(opts).CHIT_LINEAGE_ROWS_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  return defaultLineageSidecarDir();
}

export function lineageSidecarRetention() {
  return Object.freeze({
    min_days: LINEAGE_SIDECAR_RETENTION_DAYS_FLOOR,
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

function bookrefFile(dir, id) {
  const name = `${id}.bookref`;
  const file = path.join(dir, name);
  if (path.relative(dir, file) !== name) return null;
  return file;
}

function bookrefTmpFile(dir, id) {
  const name = `${id}.bookref.tmp`;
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

function sameKeys(value, keys) {
  if (!plainRow(value)) return false;
  const got = Object.keys(value).sort();
  if (got.length !== keys.length) return false;
  const want = keys.slice().sort();
  return got.every((key, i) => key === want[i]);
}

function noteOpen(file) {
  if (!openLogEnabled) return;
  openLog.push(String(file));
}

const JSON_ESCAPES = Object.freeze({
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
});

function jsonTextHasDuplicateKeys(text) {
  let i = 0;
  const n = text.length;
  const skip = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
  };
  const readString = () => {
    if (text[i] !== '"') return null;
    i += 1;
    let out = '';
    while (i < n) {
      const c = text[i];
      if (c === '"') {
        i += 1;
        return out;
      }
      if (c !== '\\') {
        out += c;
        i += 1;
        continue;
      }
      const esc = text[i + 1];
      if (esc === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 6;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(JSON_ESCAPES, esc)) return null;
      out += JSON_ESCAPES[esc];
      i += 2;
    }
    return null;
  };
  const readValue = () => {
    skip();
    if (i >= n) return false;
    if (text[i] === '"') return readString() !== null;
    if (text[i] === '{') return readObject();
    if (text[i] === '[') return readArray();
    const start = i;
    while (i < n && text[i] !== ',' && text[i] !== '}' && text[i] !== ']' && text[i] !== ' ' && text[i] !== '\t' && text[i] !== '\n' && text[i] !== '\r') {
      i += 1;
    }
    return i > start;
  };
  const readObject = () => {
    i += 1;
    skip();
    const seen = new Set();
    if (text[i] === '}') {
      i += 1;
      return true;
    }
    while (i < n) {
      skip();
      const key = readString();
      if (key == null) return false;
      if (seen.has(key)) return 'dup';
      seen.add(key);
      skip();
      if (text[i] !== ':') return false;
      i += 1;
      const child = readValue();
      if (child === 'dup') return 'dup';
      if (child !== true) return false;
      skip();
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      if (text[i] === '}') {
        i += 1;
        return true;
      }
      return false;
    }
    return false;
  };
  const readArray = () => {
    i += 1;
    skip();
    if (text[i] === ']') {
      i += 1;
      return true;
    }
    while (i < n) {
      const child = readValue();
      if (child === 'dup') return 'dup';
      if (child !== true) return false;
      skip();
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      if (text[i] === ']') {
        i += 1;
        return true;
      }
      return false;
    }
    return false;
  };
  skip();
  return readValue() === 'dup';
}

function isPaymentKey(value) {
  if (value === null) return true;
  if (!sameKeys(value, PAYMENT_KEYS)) return false;
  if (typeof value.chain_id !== 'string' || value.chain_id.length === 0) return false;
  if (typeof value.tx_ref !== 'string' || value.tx_ref.length === 0) return false;
  if (typeof value.asset !== 'string' || value.asset.length === 0) return false;
  if (typeof value.payer !== 'string' || value.payer.length === 0) return false;
  if (value.auth_nonce !== null && (typeof value.auth_nonce !== 'string' || value.auth_nonce.length === 0)) {
    return false;
  }
  return true;
}

function isEndpoint(value, child) {
  if (!sameKeys(value, child ? CHILD_KEYS : PARENT_KEYS)) return false;
  if (typeof value.receipt_hash !== 'string' || !HEX64.test(value.receipt_hash)) return false;
  if (child) {
    if (typeof value.task_id !== 'string' || value.task_id.length === 0) return false;
    if (typeof value.book_ref !== 'string' || !HEX32.test(value.book_ref)) return false;
  } else {
    if (value.task_id !== null && (typeof value.task_id !== 'string' || value.task_id.length === 0)) return false;
    if (value.book_ref !== null && (typeof value.book_ref !== 'string' || !HEX32.test(value.book_ref))) return false;
  }
  return isPaymentKey(value.payment_key);
}

export function isStoredLineageRow(value) {
  if (!sameKeys(value, ROW_KEYS)) return false;
  if (value.schema !== 'x402.lineage_row.v1' || value.canon !== LINEAGE_CANON) return false;
  if (!Number.isSafeInteger(value.row_version) || value.row_version !== 1) return false;
  if (typeof value.edge_id !== 'string' || !EDGE_ID.test(value.edge_id)) return false;
  if (typeof value.issued_at !== 'string' || !RFC3339_SECOND.test(value.issued_at)) return false;
  if (typeof value.relation !== 'string' || !RELATIONS.has(value.relation)) return false;
  if (typeof value.timing !== 'string' || !TIMINGS.has(value.timing)) return false;
  if (typeof value.cross_book !== 'boolean') return false;
  if (typeof value.parent_consent !== 'string' || !CONSENTS.has(value.parent_consent)) return false;
  if (value.anchor_ref !== null) return false;
  if (typeof value.row_hash !== 'string' || !HEX64.test(value.row_hash)) return false;
  if (!isEndpoint(value.parent, false) || !isEndpoint(value.child, true)) return false;
  if (value.parent.receipt_hash === value.child.receipt_hash) return false;
  if (!sameKeys(value.signature, SIG_KEYS)) return false;
  if (value.signature.alg !== 'ES256') return false;
  if (typeof value.signature.kid !== 'string' || value.signature.kid.length === 0) return false;
  if (typeof value.signature.jws !== 'string' || value.signature.jws.length === 0) return false;
  return true;
}

export function requestBodyHasDuplicateKeys(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return jsonTextHasDuplicateKeys(text);
}

function indexLineageRows(rows) {
  const byChild = new Map();
  const byParent = new Map();
  for (const row of rows || []) {
    byChild.set(row.child.receipt_hash, row);
    const list = byParent.get(row.parent.receipt_hash) || [];
    list.push(row);
    byParent.set(row.parent.receipt_hash, list);
  }
  return { byChild, byParent };
}

function bookRefOwners(opts) {
  const fsImpl = opts.fs || fs;
  const dir = resolveLineageSidecarDir(opts);
  const owners = new Map();
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch {
    return owners;
  }
  for (const name of names) {
    if (!name.endsWith('.bookref')) continue;
    const id = canonicalAgentId(name.slice(0, -'.bookref'.length));
    if (!id) continue;
    const ref = readBookrefValue(id, opts);
    if (ref.corrupt || ref.missing || typeof ref.value !== 'string') continue;
    owners.set(ref.value, id);
  }
  return owners;
}

function walkAncestors(startHash, startAgentId, opts) {
  const owners = bookRefOwners(opts);
  const cache = new Map();
  const rowsFor = (agentId) => {
    if (!cache.has(agentId)) cache.set(agentId, readLineageSidecar(agentId, { ...opts, env: envOf(opts) }));
    return cache.get(agentId);
  };
  const hashes = new Set([startHash]);
  const agents = new Set([startAgentId]);
  let cursor = startHash;
  let agentId = startAgentId;
  let hops = 0;
  while (true) {
    const loaded = rowsFor(agentId);
    if (!loaded.ok || loaded.corrupt) return { hops, cycle: false, hashes, agents, overflow: false, corrupt: true };
    const { byChild } = indexLineageRows(loaded.rows || []);
    const edge = byChild.get(cursor);
    if (!edge) return { hops, cycle: false, hashes, agents, overflow: false, corrupt: false };
    const parent = edge.parent.receipt_hash;
    if (hashes.has(parent)) return { hops, cycle: true, hashes, agents, overflow: false, corrupt: false };
    hashes.add(parent);
    cursor = parent;
    hops += 1;
    if (hops > LINEAGE_WALK_CAP) return { hops, cycle: false, hashes, agents, overflow: true, corrupt: false };
    if (edge.cross_book && typeof edge.parent.book_ref === 'string') {
      const next = owners.get(edge.parent.book_ref);
      if (!next) return { hops, cycle: false, hashes, agents, overflow: false, corrupt: true };
      agentId = next;
      agents.add(agentId);
    }
  }
}

function lineageWalkLockIds(childId, parentAgentId, parentHash, childHash, form, opts) {
  const ids = new Set([String(childId)]);
  if (parentAgentId) ids.add(String(parentAgentId));
  const parentAgent = form === 'dual_possession' ? parentAgentId : childId;
  const parentWalk = walkAncestors(parentHash, parentAgent, opts);
  const childWalk = walkAncestors(childHash, childId, opts);
  for (const agent of parentWalk.agents) ids.add(String(agent));
  for (const agent of childWalk.agents) ids.add(String(agent));
  return [...ids];
}

function descendantHops(rows, startHash) {
  const { byParent } = indexLineageRows(rows);
  let max = 0;
  const stack = [[startHash, 0]];
  const seen = new Set();
  while (stack.length) {
    const [hash, depth] = stack.pop();
    if (seen.has(hash)) return { hops: max, cycle: true };
    seen.add(hash);
    if (depth > max) max = depth;
    if (max > LINEAGE_WALK_CAP) return { hops: max, cycle: false, overflow: true };
    for (const edge of byParent.get(hash) || []) {
      stack.push([edge.child.receipt_hash, depth + 1]);
    }
  }
  return { hops: max, cycle: false, overflow: false };
}

export function parseLineageSidecar(text) {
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
    if (!isStoredLineageRow(value)) return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    const prev = seen.get(value.edge_id);
    if (prev != null && prev !== value.row_hash) {
      return { corrupt: true, reason: 'sidecar_corrupt', rows: null };
    }
    seen.set(value.edge_id, value.row_hash);
    rows.push(value);
  }
  return { corrupt: false, rows };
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
    fd = fsImpl.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | O_NOFOLLOW | O_CLOEXEC, LINEAGE_SIDECAR_FILE_MODE);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EEXIST') return { ok: false, error: 'sidecar_refused' };
    return { ok: false, error: 'sidecar_lock_unavailable' };
  }
  try {
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, error: 'sidecar_refused', fd };
    fsImpl.fchmodSync(fd, LINEAGE_SIDECAR_FILE_MODE);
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
      fsImpl.mkdirSync(dir, { recursive: true, mode: LINEAGE_SIDECAR_DIR_MODE });
      fsImpl.chmodSync(dir, LINEAGE_SIDECAR_DIR_MODE);
      st = fsImpl.lstatSync(dir);
    } catch {
      return fail(400, 'sidecar_refused');
    }
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return fail(400, 'sidecar_refused');
  if (modeBits(st) !== LINEAGE_SIDECAR_DIR_MODE) {
    try {
      fsImpl.chmodSync(dir, LINEAGE_SIDECAR_DIR_MODE);
      st = fsImpl.lstatSync(dir);
    } catch {
      return fail(400, 'sidecar_refused');
    }
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory() || modeBits(st) !== LINEAGE_SIDECAR_DIR_MODE) {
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

function readRegularFile(fsImpl, file) {
  let st;
  try {
    st = fsImpl.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return { missing: true };
    return { corrupt: true };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { corrupt: true };
  let fd = null;
  try {
    noteOpen(file);
    fd = fsImpl.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) return { corrupt: true };
    const buf = Buffer.alloc(opened.size);
    let off = 0;
    while (off < buf.length) {
      const n = fsImpl.readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off < buf.length) return { corrupt: true };
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, off));
    } catch (err) {
      if (err instanceof TypeError) return { corrupt: true };
      throw err;
    }
    return { missing: false, text, size: opened.size };
  } catch {
    return { corrupt: true };
  } finally {
    closeQuietly(fsImpl, fd);
  }
}

function journalState(id, opts) {
  const fsImpl = opts.fs || fs;
  const dir = resolveLineageSidecarDir(opts);
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { missingDir: true, empty: true, rows: [], corrupt: false };
    return { corrupt: true };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { corrupt: true };
  const file = sidecarFile(dir, id);
  if (!file) return { corrupt: true };
  const loaded = readRegularFile(fsImpl, file);
  if (loaded.corrupt) return { corrupt: true };
  if (loaded.missing) return { missingDir: false, empty: true, rows: [], corrupt: false, absent: true };
  const parsed = parseLineageSidecar(loaded.text);
  if (parsed.corrupt) return { corrupt: true };
  return {
    missingDir: false,
    empty: parsed.rows.length === 0 && loaded.text.length === 0,
    rows: parsed.rows,
    corrupt: false,
    size: loaded.size,
    absent: false,
  };
}

function readBookrefValue(id, opts) {
  const fsImpl = opts.fs || fs;
  const dir = resolveLineageSidecarDir(opts);
  const file = bookrefFile(dir, id);
  if (!file) return { corrupt: true };
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { missing: true };
    return { corrupt: true };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { corrupt: true };
  const loaded = readRegularFile(fsImpl, file);
  if (loaded.corrupt) return { corrupt: true };
  if (loaded.missing) return { missing: true };
  if (!BOOKREF_TEXT.test(loaded.text)) return { corrupt: true };
  return { missing: false, value: loaded.text.slice(0, 32) };
}

function unlinkStaleTmp(fsImpl, tmp) {
  let st;
  try {
    st = fsImpl.lstatSync(tmp);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true };
    return { ok: false, error: 'sidecar_corrupt' };
  }
  if (st.isSymbolicLink()) return { ok: false, error: 'sidecar_corrupt' };
  if (!st.isFile()) return { ok: false, error: 'sidecar_corrupt' };
  try {
    fsImpl.unlinkSync(tmp);
  } catch {
    return { ok: false, error: 'sidecar_corrupt' };
  }
  return { ok: true };
}

function createBookrefOnce(id, opts) {
  const fsImpl = opts.fs || fs;
  const dir = resolveLineageSidecarDir(opts);
  const dest = bookrefFile(dir, id);
  const tmp = bookrefTmpFile(dir, id);
  if (!dest || !tmp) return { ok: false, error: 'sidecar_corrupt' };
  const stale = unlinkStaleTmp(fsImpl, tmp);
  if (!stale.ok) return stale;
  const value = `${crypto.randomBytes(16).toString('hex')}\n`;
  let fd = null;
  try {
    fd = fsImpl.openSync(
      tmp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
      LINEAGE_SIDECAR_FILE_MODE,
    );
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, error: 'sidecar_corrupt' };
    fsImpl.fchmodSync(fd, LINEAGE_SIDECAR_FILE_MODE);
    const payload = Buffer.from(value, 'utf8');
    let off = 0;
    while (off < payload.length) {
      const n = fsImpl.writeSync(fd, payload, off, payload.length - off);
      if (n <= 0) return { ok: false, error: 'sidecar_unavailable' };
      off += n;
    }
    fsImpl.fsyncSync(fd);
  } catch (err) {
    if (err?.code === 'ELOOP') return { ok: false, error: 'sidecar_corrupt' };
    return { ok: false, error: 'sidecar_unavailable' };
  } finally {
    closeQuietly(fsImpl, fd);
  }
  try {
    fsImpl.renameSync(tmp, dest);
  } catch {
    return { ok: false, error: 'sidecar_unavailable' };
  }
  fsyncDir(fsImpl, dir);
  return { ok: true, value: value.slice(0, 32) };
}

/**
 * Book-ref lifecycle under the owning agent's exclusive lock.
 * Link may create a missing ref only when the journal is absent or empty.
 * Export never creates a ref.
 */
export function resolveBookref(id, { create, opts }) {
  const journal = journalState(id, opts);
  if (journal.corrupt) return { ok: false, status: 500, error: 'sidecar_corrupt' };
  const ref = readBookrefValue(id, opts);
  if (ref.corrupt) return { ok: false, status: 500, error: 'sidecar_corrupt' };
  if (!ref.missing) return { ok: true, value: ref.value };
  if (!journal.empty) return { ok: false, status: 500, error: 'sidecar_corrupt' };
  if (!create) return { ok: true, value: null };
  const created = createBookrefOnce(id, opts);
  if (!created.ok) {
    const status = created.error === 'sidecar_unavailable' ? 500 : 500;
    return { ok: false, status, error: created.error === 'sidecar_unavailable' ? 'sidecar_unavailable' : 'sidecar_corrupt' };
  }
  return { ok: true, value: created.value };
}

export function readLineageSidecar(agentId, opts = {}) {
  const env = envOf(opts);
  if (!lineageRowsEnabled(env)) {
    return { ok: true, served: false, corrupt: false, rows: null };
  }
  const id = canonicalAgentId(agentId);
  if (!id) return { ok: false, served: true, status: 400, error: 'invalid_agent_id', corrupt: false, rows: null };
  const journal = journalState(id, { ...opts, env });
  if (journal.corrupt) {
    return { ok: false, served: true, corrupt: true, reason: 'sidecar_corrupt', rows: null };
  }
  return { ok: true, served: true, corrupt: false, rows: journal.rows || [] };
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

function enqueueAgents(dir, ids, fn) {
  const ordered = [...new Set(ids.map(String))].sort((a, b) => Number(a) - Number(b));
  function nest(i) {
    if (i >= ordered.length) return fn();
    return enqueue(`${dir}\0${ordered[i]}`, () => nest(i + 1));
  }
  return nest(0);
}

async function withLocks(ids, opts, fn) {
  const fsImpl = opts.fs || fs;
  const dir = resolveLineageSidecarDir(opts);
  const ready = ensureDir(fsImpl, dir);
  if (!ready.ok) return ready;
  const ordered = [...new Set(ids.map(String))].sort((a, b) => Number(a) - Number(b));
  const timeoutSec = Number.isInteger(opts.lockTimeoutSeconds) && opts.lockTimeoutSeconds > 0
    ? opts.lockTimeoutSeconds
    : 5;
  const held = [];
  try {
    for (const id of ordered) {
      const lockFile = lockPath(dir, id);
      if (!lockFile) return fail(400, 'sidecar_refused');
      const lock = acquireAppendLock(fsImpl, lockFile, timeoutSec);
      if (!lock.ok) {
        closeQuietly(fsImpl, lock.fd);
        return fail(lock.error === 'sidecar_refused' ? 400 : 503, lock.error);
      }
      held.push(lock.fd);
    }
    return await fn();
  } finally {
    for (let i = held.length - 1; i >= 0; i -= 1) closeQuietly(fsImpl, held[i]);
  }
}

function rowWithoutHashAndSig(row) {
  const copy = { ...row };
  delete copy.row_hash;
  delete copy.signature;
  return copy;
}

async function signLineageRow(unsigned) {
  const canonical = jcsCanonicalize(unsigned);
  const row_hash = crypto.createHash('sha256').update(canonical).digest('hex');
  const signed = await signJwsAsync(unsigned, { typ: LINEAGE_ROW_TYP, payloadUtf8: canonical });
  const kid = signed.kid || getIssuerKid();
  return {
    ...unsigned,
    row_hash,
    signature: { alg: 'ES256', kid, jws: signed.jws },
  };
}

function appendLine(id, line, opts) {
  const fsImpl = opts.fs || fs;
  const dir = resolveLineageSidecarDir(opts);
  const file = sidecarFile(dir, id);
  if (!file) return fail(400, 'sidecar_refused');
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
    noteOpen(file);
    fd = fsImpl.openSync(
      file,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | O_NOFOLLOW | O_CLOEXEC,
      LINEAGE_SIDECAR_FILE_MODE,
    );
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile()) return fail(400, 'sidecar_refused');
    if (before && (opened.dev !== before.dev || opened.ino !== before.ino)) {
      return fail(400, 'sidecar_refused');
    }
    fsImpl.fchmodSync(fd, LINEAGE_SIDECAR_FILE_MODE);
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
  return { ok: true };
}

function findIdempotent(rows, childHash, parentHash, relation) {
  for (const row of rows) {
    if (row.child.receipt_hash === childHash && row.parent.receipt_hash === parentHash && row.relation === relation) {
      return row;
    }
  }
  return null;
}

function conflictFor(rows, childHash, parentHash, relation) {
  for (const row of rows) {
    if (row.child.receipt_hash !== childHash) continue;
    if (row.parent.receipt_hash !== parentHash) return 'conflicting_parent';
    if (row.relation !== relation) return 'lineage_conflicting_relation';
  }
  return null;
}

export function receiptLeafHash(taskId, rowHash) {
  return crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from([0x00]), Buffer.from(`${taskId}|${rowHash}`)]))
    .digest('hex');
}

function splitRef(ref) {
  for (const [prefix, chainId, solana] of CHAIN_PREFIXES) {
    if (ref.startsWith(prefix)) return { chainId, tx: ref.slice(prefix.length), solana };
  }
  return null;
}

function evmAddr(value) {
  return /^0x[0-9a-fA-F]{40}$/.test(value) ? value.toLowerCase() : null;
}

function evmHash(value) {
  return /^0x[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : null;
}

function solanaWord(value, min, max) {
  return value.length >= min && value.length <= max && /^[1-9A-HJ-NP-Za-km-z]+$/.test(value);
}

function jwsKid(jws) {
  try {
    const header = JSON.parse(Buffer.from(String(jws).split('.')[0], 'base64url').toString('utf8'));
    return typeof header?.kid === 'string' ? header.kid : '';
  } catch {
    return '';
  }
}

function receiptVerifyJwk(jws) {
  const current = getIssuerPublicKeyJwk();
  const kid = jwsKid(jws);
  if (!kid || kid === current.kid || kid === getIssuerKid()) return { jwk: current, historical: false };
  for (const entry of issuerHistoryPublicKeys()) {
    if (entry?.kid !== kid || !entry.jwk) continue;
    if (entry.status === 'revoked' || (entry.revoked_at != null && entry.revoked_at !== '')) return null;
    return { jwk: { ...entry.jwk, kid: entry.kid }, historical: true };
  }
  return null;
}

export function paymentKeyFromReceipt(receipt) {
  const jws = receipt?.issuer_signature?.jws;
  if (typeof jws !== 'string') return null;
  const resolved = receiptVerifyJwk(jws);
  if (!resolved) return null;
  const verified = verifyJws(jws, resolved.jwk);
  if (!verified?.valid) return null;
  const claims = verified.payload;
  if (resolved.historical) {
    const history = latestIssuerHistoryDocument();
    const kid = jwsKid(jws);
    const listed = Array.isArray(history?.entries) && history.entries.some((entry) => entry?.kid === kid);
    if (listed) {
      const window = issuerKeyWindow(history, kid, claims?.iat);
      if (!window.ok) return null;
    } else {
      const extra = issuerHistoryPublicKeys().find((entry) => entry?.kid === kid);
      const bounded = extra && (
        (extra.not_before != null && extra.not_before !== '')
        || (extra.not_after != null && extra.not_after !== '')
        || (extra.revoked_at != null && extra.revoked_at !== '')
        || extra.status === 'revoked'
      );
      if (bounded) {
        const window = issuerKeyWindow({ entries: [extra] }, kid, claims?.iat);
        if (!window.ok) return null;
      }
    }
  }
  if (!claims || typeof claims !== 'object') return null;
  const payment = claims.payment && typeof claims.payment === 'object' ? claims.payment : null;
  const ref = typeof payment?.ref === 'string' ? payment.ref : null;
  const split = ref ? splitRef(ref) : null;
  const rawAsset = typeof payment?.asset === 'string' ? payment.asset : null;
  let asset = null;
  let txRef = null;
  if (split && !split.solana) {
    txRef = evmHash(split.tx.startsWith('0x') || split.tx.startsWith('0X') ? split.tx : `0x${split.tx}`);
    asset = rawAsset ? evmAddr(rawAsset) : null;
  } else if (split && split.solana) {
    txRef = solanaWord(split.tx, 64, 88) ? split.tx : null;
    asset = rawAsset && solanaWord(rawAsset, 32, 44) ? rawAsset : null;
  }
  const caller = claims.caller_binding && typeof claims.caller_binding === 'object' ? claims.caller_binding : null;
  const payerRaw = typeof caller?.payer_wallet === 'string' ? caller.payer_wallet : null;
  let payer = null;
  if (payerRaw && split && !split.solana) payer = evmAddr(payerRaw);
  else if (payerRaw && split?.solana && solanaWord(payerRaw, 32, 44)) payer = payerRaw;
  if (!split?.chainId || !txRef || !asset || !payer) return null;
  let auth_nonce = null;
  if (typeof claims.auth_nonce === 'string' && claims.auth_nonce.length > 0) auth_nonce = claims.auth_nonce;
  else if (typeof payment?.auth_nonce === 'string' && payment.auth_nonce.length > 0) auth_nonce = payment.auth_nonce;
  return { chain_id: split.chainId, tx_ref: txRef, asset, payer, auth_nonce };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function stripUnsignedParentFields(receipt) {
  if (!plainRow(receipt)) return receipt;
  const out = cloneJson(receipt);
  if (Object.prototype.hasOwnProperty.call(out, 'parent_ref')) delete out.parent_ref;
  if (Object.prototype.hasOwnProperty.call(out, 'lineage')) delete out.lineage;
  return out;
}

function storedJwsOf(task) {
  const a = task?.issuerSignature?.jws;
  const b = task?.issuer_signature?.jws;
  if (typeof a === 'string' && a.length > 0) return a;
  if (typeof b === 'string' && b.length > 0) return b;
  return null;
}

/**
 * Load the stored signed holder receipt without persisting. A missing
 * stored document returns null so export can omit it.
 */
export async function loadStoredHolderReceipt(taskId, deps = {}) {
  const ledger = deps.ledger;
  const entry = ledger && typeof ledger.findByTask === 'function' ? ledger.findByTask(String(taskId)) : null;
  const snap = entry?.receipt_snapshot;
  if (snap && typeof snap === 'object' && typeof snap.issuer_signature?.jws === 'string' && snap.issuer_signature.jws) {
    const receipt = cloneJson(snap);
    if (entry?.book_chain && !receipt.book_chain) receipt.book_chain = cloneJson(entry.book_chain);
    if (entry?.row_hash && !receipt.row_hash) receipt.row_hash = entry.row_hash;
    return receipt;
  }
  const findTask = deps.findTask;
  const task = typeof findTask === 'function' ? findTask(String(taskId)) : null;
  if (!task || !storedJwsOf(task)) return null;
  const receipt = await buildReceipt(task, {
    baseUrl: deps.baseUrl || '',
    signingSecret: deps.signingSecret || null,
    agentId: entry?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
    persistSignature: false,
    readOnly: true,
  });
  if (!receipt || typeof receipt.issuer_signature?.jws !== 'string' || !receipt.issuer_signature.jws) return null;
  if (receipt.issuer_signature.jws !== storedJwsOf(task)) return null;
  if (entry?.book_chain) receipt.book_chain = cloneJson(entry.book_chain);
  if (entry?.row_hash) receipt.row_hash = entry.row_hash;
  if (task && Object.prototype.hasOwnProperty.call(task, 'parent_ref') && !Object.prototype.hasOwnProperty.call(receipt, 'parent_ref')) {
    receipt.parent_ref = cloneJson(task.parent_ref);
  }
  if (task && Object.prototype.hasOwnProperty.call(task, 'lineage') && !Object.prototype.hasOwnProperty.call(receipt, 'lineage')) {
    receipt.lineage = cloneJson(task.lineage);
  }
  return receipt;
}

export function leafHashForEntry(entry) {
  if (!entry || typeof entry.task_id !== 'string') return null;
  const rowHash = entry.book_chain?.row_hash || entry.row_hash;
  if (typeof rowHash !== 'string' || !HEX64.test(rowHash)) return null;
  return receiptLeafHash(entry.task_id, rowHash);
}

function ownedEntry(ledger, taskId, agentId) {
  if (!ledger || typeof ledger.findByTask !== 'function') return null;
  if (typeof taskId !== 'string' || taskId.length === 0) return null;
  const entry = ledger.findByTask(taskId);
  if (!entry) return null;
  if (Number(entry.agent_id) !== Number(agentId)) return null;
  return entry;
}

function isCorrectionRow(entry) {
  if (!entry) return false;
  if (entry.event === 'inflow_correction' || entry.evidence === 'inflow_correction') return true;
  if (entry.corrects) return true;
  if (entry.supersedes) return true;
  return false;
}

export function gatewayTiming(entry, nowMs = Date.now()) {
  const parsed = Date.parse(entry?.recorded_at);
  if (!Number.isFinite(parsed)) return 'bound_later';
  const delta = nowMs - parsed;
  if (delta >= 0 && delta <= 300_000) return 'settlement_adjacent';
  return 'bound_later';
}

export function headerPossession(req) {
  const headers = req?.headers || {};
  const session = headers['x-xfuel-session'] || null;
  const proof = headers['x-xfuel-book-proof'] || null;
  return {
    session: session ? String(session) : null,
    proof: proof ? String(proof) : null,
  };
}

export function parentHeaderPossession(req) {
  const headers = req?.headers || {};
  const session = headers['x-xfuel-parent-session'] || null;
  const proof = headers['x-xfuel-parent-book-proof'] || null;
  return {
    session: session ? String(session) : null,
    proof: proof ? String(proof) : null,
  };
}

export function bodyHasCredentialKeys(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return BODY_CREDENTIAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(body, key));
}

export function queryFormatIsLineage(req) {
  const raw = req?.query?.format;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return String(value || '').toLowerCase() === 'lineage';
}

export function requestWantsLineageExport(req) {
  if (queryFormatIsLineage(req)) return true;
  const body = req?.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return String(body.format || '').toLowerCase() === 'lineage';
}

function presentField(body, key) {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] != null && body[key] !== '';
}

const LINK_BODY_KEYS = new Set([
  'child_task_id', 'parent_task_id', 'parent_agent_id', 'parent_receipt_hash', 'relation',
]);

export function classifyLinkBody(body, agentId, parentHeadersPresent) {
  if (!plainRow(body)) return { ok: false };
  for (const key of Object.keys(body)) {
    if (!LINK_BODY_KEYS.has(key)) return { ok: false };
  }
  if (presentField(body, 'timing') || presentField(body, 'parent_book_ref')) return { ok: false };
  if (typeof body.child_task_id !== 'string' || body.child_task_id.length === 0) return { ok: false };
  if (typeof body.relation !== 'string' || !RELATIONS.has(body.relation)) return { ok: false };
  const hasParentTask = presentField(body, 'parent_task_id');
  const hasParentAgent = presentField(body, 'parent_agent_id');
  const hasParentHash = presentField(body, 'parent_receipt_hash');
  if (hasParentTask && typeof body.parent_task_id !== 'string') return { ok: false };
  if (hasParentAgent && typeof body.parent_agent_id !== 'string') return { ok: false };
  if (hasParentAgent && String(body.parent_agent_id) === String(agentId)) return { ok: false };
  if (hasParentTask && !hasParentAgent && !hasParentHash && !parentHeadersPresent) {
    return { ok: true, form: 'same_book' };
  }
  if (hasParentTask && hasParentAgent && !hasParentHash) {
    return { ok: true, form: 'dual_possession' };
  }
  if (!hasParentTask && !hasParentAgent && hasParentHash && !parentHeadersPresent) {
    if (typeof body.parent_receipt_hash !== 'string' || !HEX64.test(body.parent_receipt_hash)) return { ok: false };
    return { ok: true, form: 'unconfirmed' };
  }
  return { ok: false };
}

function utcSecond(ms = Date.now()) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function buildUnsignedRow({
  relation,
  timing,
  parent,
  child,
  cross_book,
  parent_consent,
}) {
  return {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: crypto.randomBytes(16).toString('hex'),
    canon: LINEAGE_CANON,
    issued_at: utcSecond(),
    relation,
    timing,
    parent,
    child,
    cross_book,
    parent_consent,
    anchor_ref: null,
  };
}

/**
 * Append one signed edge to the child's sidecar. Dual possession may also
 * create the parent book ref after parent possession and ownership pass.
 */
export async function linkLineageEdge(input) {
  const opts = input.opts || {};
  if (!lineageRowsEnabled(envOf(opts))) return fail(404, 'not_found');
  const id = canonicalAgentId(input.agentId);
  if (!id) return { ...fail(400, 'invalid_agent_id'), body: INVALID_AGENT_ID_BODY };
  const childEntry = ownedEntry(input.ledger, input.childTaskId, id);
  if (!childEntry) return { ...fail(403, 'book_ownership_required'), body: BOOK_OWNERSHIP_REQUIRED };
  if (isCorrectionRow(childEntry)) return fail(409, 'lineage_correction_row_not_linkable');

  const childHash = leafHashForEntry(childEntry);
  if (!childHash) return fail(409, 'lineage_receipt_unavailable');
  const childReceipt = await loadStoredHolderReceipt(childEntry.task_id, input.receiptDeps || {});
  const childPay = childReceipt ? paymentKeyFromReceipt(childReceipt) : null;
  const timing = gatewayTiming(childEntry, input.nowMs ?? Date.now());

  let parentHash = null;
  let parentTaskId = null;
  let parentPay = null;
  let parentBook = null;
  let cross = false;
  let consent = 'same_book';
  let parentAgentId = null;

  if (input.form === 'same_book') {
    const parentEntry = ownedEntry(input.ledger, input.parentTaskId, id);
    if (!parentEntry) return { ...fail(403, 'book_ownership_required'), body: BOOK_OWNERSHIP_REQUIRED };
    if (isCorrectionRow(parentEntry)) return fail(409, 'lineage_correction_row_not_linkable');
    parentHash = leafHashForEntry(parentEntry);
    if (!parentHash) return fail(409, 'lineage_receipt_unavailable');
    parentTaskId = parentEntry.task_id;
    const parentReceipt = await loadStoredHolderReceipt(parentEntry.task_id, input.receiptDeps || {});
    parentPay = parentReceipt ? paymentKeyFromReceipt(parentReceipt) : null;
    consent = 'same_book';
    cross = false;
  } else if (input.form === 'dual_possession') {
    parentAgentId = canonicalAgentId(String(input.parentAgentId || ''));
    if (!parentAgentId) return fail(400, 'invalid_lineage_request');
    const parentEntry = ownedEntry(input.ledger, input.parentTaskId, parentAgentId);
    if (!parentEntry) return { ...fail(403, 'book_ownership_required'), body: BOOK_OWNERSHIP_REQUIRED };
    if (isCorrectionRow(parentEntry)) return fail(409, 'lineage_correction_row_not_linkable');
    parentHash = leafHashForEntry(parentEntry);
    if (!parentHash) return fail(409, 'lineage_receipt_unavailable');
    parentTaskId = parentEntry.task_id;
    const parentReceipt = await loadStoredHolderReceipt(parentEntry.task_id, input.receiptDeps || {});
    parentPay = parentReceipt ? paymentKeyFromReceipt(parentReceipt) : null;
    consent = 'dual_possession';
    cross = true;
  } else if (input.form === 'unconfirmed') {
    parentHash = input.parentReceiptHash;
    parentTaskId = null;
    parentPay = null;
    parentBook = null;
    consent = 'unconfirmed';
    cross = true;
  } else {
    return fail(400, 'invalid_lineage_request');
  }

  if (parentHash === childHash) return fail(400, 'invalid_lineage_request');

  const dir = resolveLineageSidecarDir(opts);
  let lockIds = lineageWalkLockIds(id, parentAgentId, parentHash, childHash, input.form, opts);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const outcome = await enqueueAgents(dir, lockIds, async () => withLocks(lockIds, opts, async () => {
      const needed = lineageWalkLockIds(id, parentAgentId, parentHash, childHash, input.form, opts);
      const held = new Set(lockIds.map(String));
      if (needed.some((agentId) => !held.has(String(agentId)))) {
        return { retry: true, lockIds: [...new Set([...lockIds.map(String), ...needed.map(String)])] };
      }
      const childRef = resolveBookref(id, { create: true, opts });
      if (!childRef.ok) return childRef;
      if (input.form === 'dual_possession') {
        const pref = resolveBookref(parentAgentId, { create: true, opts });
        if (!pref.ok) return pref;
        parentBook = pref.value;
      } else if (input.form === 'same_book') {
        parentBook = childRef.value;
      }

      const loaded = readLineageSidecar(id, { ...opts, env: envOf(opts) });
      if (loaded.corrupt) return fail(500, 'sidecar_corrupt');
      const rows = loaded.rows || [];
      const existing = findIdempotent(rows, childHash, parentHash, input.relation);
      if (existing) return { ok: true, status: 200, row: existing, idempotent: true };
      const conflict = conflictFor(rows, childHash, parentHash, input.relation);
      if (conflict) return fail(409, conflict);
      const journal = journalState(id, opts);
      if (journal.corrupt) return fail(500, 'sidecar_corrupt');
      if ((journal.rows || []).length >= LINEAGE_EDGE_CAP) return fail(409, 'lineage_sidecar_cap');
      if ((journal.size || 0) >= LINEAGE_FILE_CAP_BYTES) return fail(409, 'lineage_sidecar_cap');

      if (input.form === 'dual_possession') {
        const parentLoaded = readLineageSidecar(parentAgentId, { ...opts, env: envOf(opts) });
        if (parentLoaded.corrupt) return fail(500, 'sidecar_corrupt');
      }
      const parentAgentForWalk = input.form === 'dual_possession' ? parentAgentId : id;
      const parentWalk = walkAncestors(parentHash, parentAgentForWalk, opts);
      if (parentWalk.corrupt) return fail(500, 'sidecar_corrupt');
      if (parentWalk.cycle || parentWalk.hashes.has(childHash)) return fail(409, 'lineage_cycle');
      const childWalk = walkAncestors(childHash, id, opts);
      if (childWalk.corrupt) return fail(500, 'sidecar_corrupt');
      if (childWalk.cycle) return fail(409, 'lineage_cycle');
      const childDown = descendantHops(rows, childHash);
      if (childDown.cycle) return fail(409, 'lineage_cycle');
      if (parentWalk.overflow || childDown.overflow || parentWalk.hops + 1 + childDown.hops > LINEAGE_WALK_CAP) {
        return fail(409, 'lineage_depth_exceeded');
      }

      const unsigned = await buildUnsignedRow({
        relation: input.relation,
        timing,
        parent: {
          receipt_hash: parentHash,
          task_id: parentTaskId,
          book_ref: parentBook,
          payment_key: parentPay,
        },
        child: {
          receipt_hash: childHash,
          task_id: childEntry.task_id,
          book_ref: childRef.value,
          payment_key: childPay,
        },
        cross_book: cross,
        parent_consent: consent,
      });
      const row = await signLineageRow(unsigned);
      if (!isStoredLineageRow(row)) return fail(500, 'sidecar_unavailable');
      const line = JSON.stringify(row);
      const appended = appendLine(id, line, opts);
      if (!appended.ok) return appended;
      return { ok: true, status: 201, row, idempotent: false };
    }));
    if (outcome && outcome.retry) {
      lockIds = outcome.lockIds;
      continue;
    }
    return outcome;
  }
  return fail(503, 'sidecar_unavailable');
}

function sameBookTaskIds(ledger, agentId) {
  const ids = new Set();
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  for (const entry of entries) {
    if (Number(entry.agent_id) === Number(agentId) && typeof entry.task_id === 'string') {
      ids.add(entry.task_id);
    }
  }
  return ids;
}

export async function exportLineageBundle(input) {
  const opts = input.opts || {};
  if (!lineageRowsEnabled(envOf(opts))) return { ok: false, status: 404, error: 'not_found' };
  const id = canonicalAgentId(input.agentId);
  if (!id) return { ok: false, status: 400, body: INVALID_AGENT_ID_BODY };
  const start = ownedEntry(input.ledger, input.taskId, id);
  if (!start) return { ok: false, status: 403, body: BOOK_OWNERSHIP_REQUIRED };

  const loaded = readLineageSidecar(id, { ...opts, env: envOf(opts) });
  if (!loaded.ok || loaded.corrupt) return { ok: false, status: 500, body: SIDECAR_CORRUPT_BODY };
  const rows = loaded.rows || [];
  if (rows.length > 0) {
    const ref = resolveBookref(id, { create: false, opts });
    if (!ref.ok) return { ok: false, status: 500, body: SIDECAR_CORRUPT_BODY };
  }

  const startHash = leafHashForEntry(start);
  if (!startHash) return { ok: false, status: 409, error: 'lineage_receipt_unavailable' };

  const byChild = new Map();
  const byParent = new Map();
  for (const row of rows) {
    byChild.set(row.child.receipt_hash, row);
    const list = byParent.get(row.parent.receipt_hash) || [];
    list.push(row);
    byParent.set(row.parent.receipt_hash, list);
  }

  const bookTasks = sameBookTaskIds(input.ledger, id);
  const hashToTask = new Map();
  const entries = Array.isArray(input.ledger?.entries) ? input.ledger.entries : [];
  for (const entry of entries) {
    if (Number(entry.agent_id) !== Number(id)) continue;
    const hash = leafHashForEntry(entry);
    if (hash) hashToTask.set(hash, entry.task_id);
  }
  const includedEdges = [];
  const hashes = new Set([startHash]);
  const opaque = new Map();

  let cursor = startHash;
  let hops = 0;
  const seenUp = new Set([startHash]);
  while (hops < LINEAGE_WALK_CAP) {
    const edge = byChild.get(cursor);
    if (!edge) break;
    includedEdges.push(edge);
    hashes.add(edge.parent.receipt_hash);
    hashes.add(edge.child.receipt_hash);
    const localParentTask = hashToTask.get(edge.parent.receipt_hash);
    const parentInBook = Boolean(localParentTask && bookTasks.has(localParentTask));
    if (!parentInBook) {
      opaque.set(edge.parent.receipt_hash, {
        receipt_hash: edge.parent.receipt_hash,
        book_ref: edge.parent.book_ref,
        node_status: 'cross_book_opaque',
      });
      cursor = edge.parent.receipt_hash;
      break;
    }
    if (seenUp.has(edge.parent.receipt_hash)) {
      return { ok: false, status: 409, body: { error: 'lineage_cycle' } };
    }
    seenUp.add(edge.parent.receipt_hash);
    cursor = edge.parent.receipt_hash;
    hops += 1;
  }
  if (byChild.has(cursor) && hops >= LINEAGE_WALK_CAP) {
    return { ok: false, status: 409, body: { error: 'lineage_depth_exceeded' } };
  }
  const root = cursor;

  const queue = [[startHash, 0]];
  const seenDown = new Set([startHash]);
  let downHops = 0;
  while (queue.length) {
    const [current, depth] = queue.shift();
    const kids = byParent.get(current) || [];
    for (const edge of kids) {
      if (!edge.child.task_id || !bookTasks.has(edge.child.task_id)) continue;
      if (hops + depth + 1 > LINEAGE_WALK_CAP) {
        return { ok: false, status: 409, body: { error: 'lineage_depth_exceeded' } };
      }
      if (depth + 1 > downHops) downHops = depth + 1;
      if (!includedEdges.includes(edge)) includedEdges.push(edge);
      hashes.add(edge.child.receipt_hash);
      hashes.add(edge.parent.receipt_hash);
      if (!seenDown.has(edge.child.receipt_hash)) {
        seenDown.add(edge.child.receipt_hash);
        queue.push([edge.child.receipt_hash, depth + 1]);
      } else {
        return { ok: false, status: 409, body: { error: 'lineage_cycle' } };
      }
    }
  }
  if (hops + downHops > LINEAGE_WALK_CAP) {
    return { ok: false, status: 409, body: { error: 'lineage_depth_exceeded' } };
  }

  const receipts = [];
  for (const hash of hashes) {
    if (opaque.has(hash)) continue;
    const taskId = hashToTask.get(hash);
    if (!taskId) continue;
    const stored = await loadStoredHolderReceipt(taskId, input.receiptDeps || {});
    if (!stored) continue;
    receipts.push({
      receipt_hash: hash,
      receipt: stripUnsignedParentFields(stored),
    });
  }

  const opaque_nodes = [...opaque.values()].slice(0, LINEAGE_OPAQUE_CAP);
  const bundle = {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: root,
    exported_at: utcSecond(),
    receipts,
    edges: includedEdges,
    opaque_nodes,
  };
  return { ok: true, status: 200, bundle };
}

/** Test helper. Drops in-process queues. */
export function _resetLineageSidecarQueuesForTest() {
  queues.clear();
}

/** Test helper. Paths opened by this module since the last reset. */
export function _lineageSidecarOpenLogForTest() {
  return openLog.slice();
}

export function _resetLineageSidecarOpenLogForTest() {
  openLogEnabled = true;
  openLog.length = 0;
}

export function _disableLineageSidecarOpenLogForTest() {
  openLogEnabled = false;
  openLog.length = 0;
}
