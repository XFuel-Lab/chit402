/**
 * Gateway half of the Chit402 sidecar.
 *
 * A possession-gated book mints a write-only ingest key. The local proxy
 * posts salted digests and metadata to POST /v1/agents/:agent_id/book/sidecar.
 * Prompts, answers, and provider keys are never accepted. v1 is a free pilot:
 * no payment, no 402, no stamp, no wallet key.
 *
 * Rows land in an append-only side store. Signed book rows and the book chain
 * do not change. CHIT_SIDECAR_ROWS_ENABLED is default OFF.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import logger from './logger.js';
import {
  buildReceipt,
  baseUrlFromReq,
  REPORTED_ATTESTED_BY,
} from './receipt.js';
import { readIssuerRootConfig } from './issuer-root.js';
import { sidecarRowsEnabled } from './x402-flags.js';
import {
  appendSidecarRecords,
  readSidecarRecords,
} from './sidecar-rows-store.js';

export { sidecarRowsEnabled } from './x402-flags.js';

export const SIDECAR_SCHEMA = 'chit402.sidecar_call.v1';
export const SOURCE = 'sidecar';
export const JOB_KIND = 'sidecar';
export const PAYMENT_RAIL = 'reported';
export const EVIDENCE = 'sidecar_reported';
export const ATTESTED_BY = REPORTED_ATTESTED_BY;
export const ATTESTATION_NOTE =
  'Reported to this book via the Chit402 sidecar. Chit402 did not verify this payload with the upstream provider and did not settle the payment.';

const DEFAULT_DAILY_BATCH_CAP = 1_000;
const DEFAULT_RATE_PER_MIN = 60;
const DEFAULT_SIGN_CAP_PER_DAY = 10_000;
const DEFAULT_SIGN_CAP_PER_AGENT_PER_DAY = 10_000;
const AGENT_ID = /^[1-9][0-9]{0,15}$/;
const MAX_BATCH = 100;
const KEY_MAX_LEN = 512;

const TERMINALS = new Set([
  'done',
  'truncated',
  'client_abort',
  'upstream_error',
  'metadata_unavailable',
]);

const ROW_KEYS = new Set([
  'schema',
  'sidecar_id',
  'call_id',
  'attempt_index',
  'idempotency_key',
  'upstream_origin',
  'path',
  'request_digest',
  'request_digest_salted',
  'requested_model',
  'response_model_reported',
  'stream',
  'response_bytes_digest',
  'response_bytes_len',
  'terminal',
  'http_status',
  'finish_reason',
  'usage_reported',
  'cost_reported',
  'upstream_gen_id',
  'started_at',
  'finished_at',
  'response_digest_salted',
  'content_encoding',
]);

const REQUIRED_ROW_KEYS = [
  'schema',
  'sidecar_id',
  'call_id',
  'attempt_index',
  'upstream_origin',
  'path',
  'request_digest',
  'request_digest_salted',
  'requested_model',
  'response_model_reported',
  'stream',
  'terminal',
  'http_status',
  'finish_reason',
  'usage_reported',
  'upstream_gen_id',
  'started_at',
  'finished_at',
];

const USAGE_KEYS = new Set([
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'source',
]);

const COST_KEYS = new Set(['amount', 'currency']);

const FORBIDDEN_KEYS = new Set([
  'messages',
  'prompt',
  'content',
  'choices',
  'payment_ref_asserted',
]);

const HEX64 = /^[0-9a-f]{64}$/;
const ID_TEXT = /^[A-Za-z0-9._:-]{1,128}$/;
const MODEL_TEXT = /^[\x21-\x7e]{1,256}$/;
const DECIMAL = /^(0|[1-9]\d*)(\.\d{1,18})?$/;
const CURRENCY = /^[A-Z]{3,8}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** @type {Map<string, { agent_id: string, key_hash: string, created_at: string, revoked_at: string|null }>} */
const keysByAgent = new Map();
/** @type {Map<string, number>} */
const dailyBatches = new Map();
/** @type {Map<string, number>} */
const dailySigns = new Map();
/** @type {Map<string, Promise<void>>} */
const agentLocks = new Map();
let signChain = Promise.resolve();

let persistDir = null;
let persistKeys = false;
let keyPersistFailForTests = false;
let buildReceiptDelayForTests = null;
let signFailForTests = false;

class WindowLimiter {
  constructor(windowMs) {
    this.windowMs = windowMs;
    /** @type {Map<string, number[]>} */
    this.buckets = new Map();
    this._gcTimer = setInterval(() => this._gc(), 5 * 60_000);
    this._gcTimer.unref();
  }

  allow(key, maxHits) {
    const now = Date.now();
    const max = Number(maxHits);
    if (!Number.isFinite(max) || max < 0) return true;
    let hits = this.buckets.get(key);
    if (!hits) {
      hits = [];
      this.buckets.set(key, hits);
    }
    const cutoff = now - this.windowMs;
    while (hits.length && hits[0] <= cutoff) hits.shift();
    if (hits.length >= max) return false;
    hits.push(now);
    return true;
  }

  retryAfterSec(key) {
    const hits = this.buckets.get(key) || [];
    if (!hits.length) return 1;
    const resetMs = hits[0] + this.windowMs - Date.now();
    return Math.max(1, Math.ceil(resetMs / 1000));
  }

  reset() {
    this.buckets.clear();
  }

  _gc() {
    const cutoff = Date.now() - this.windowMs;
    for (const [key, hits] of this.buckets) {
      const active = hits.filter((t) => t > cutoff);
      if (active.length === 0) this.buckets.delete(key);
      else this.buckets.set(key, active);
    }
  }

  stop() {
    clearInterval(this._gcTimer);
  }
}

export function createSidecarWindowLimiterForTests(windowMs) {
  return new WindowLimiter(windowMs);
}

const minuteLimiter = new WindowLimiter(60_000);

function flagOn(raw, defaultOn) {
  if (raw == null || String(raw).trim() === '') return defaultOn;
  return !/^(0|false|off|no)$/i.test(String(raw).trim());
}

export function sidecarPilotFree(env = process.env) {
  return flagOn(env.CHIT_SIDECAR_PILOT_FREE, true);
}

export function sidecarDailyBatchCap(env = process.env) {
  const raw = env.CHIT_SIDECAR_DAILY_BATCH_CAP;
  if (raw == null || String(raw).trim() === '') return DEFAULT_DAILY_BATCH_CAP;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) return DEFAULT_DAILY_BATCH_CAP;
  return n;
}

export function sidecarRatePerMin(env = process.env) {
  const raw = env.CHIT_SIDECAR_RATE_PER_MIN;
  if (raw == null || String(raw).trim() === '') return DEFAULT_RATE_PER_MIN;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1) return DEFAULT_RATE_PER_MIN;
  return n;
}

function parseDailyCap(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n;
}

export function sidecarSignCapPerDay(env = process.env) {
  return parseDailyCap(env.CHIT_SIDECAR_SIGN_CAP_PER_DAY, DEFAULT_SIGN_CAP_PER_DAY);
}

export function sidecarSignCapPerAgentPerDay(env = process.env) {
  return parseDailyCap(env.CHIT_SIDECAR_SIGN_CAP_PER_AGENT_PER_DAY, DEFAULT_SIGN_CAP_PER_AGENT_PER_DAY);
}

export function parseSidecarAgentId(raw) {
  const text = String(raw ?? '');
  if (!AGENT_ID.test(text)) return null;
  return Number(text);
}

export function hashSidecarKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

export function sidecarHashesEqual(leftHex, rightHex) {
  const left = Buffer.from(String(leftHex), 'hex');
  const right = Buffer.from(String(rightHex), 'hex');
  if (left.length !== 32 || right.length !== 32 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function issueKey() {
  return `chit_sc_${crypto.randomBytes(32).toString('base64url')}`;
}

function keysFile() {
  return persistDir ? path.join(persistDir, 'sidecar-keys.json') : null;
}

function fsyncDir(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    fs.fsyncSync(fd);
  } catch {
    /* directory fsync is best effort */
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function persistKeyStore() {
  if (!persistKeys || !persistDir) return;
  if (keyPersistFailForTests) {
    const err = new Error('sidecar key persist forced fail');
    err.code = 'persist_failed';
    throw err;
  }
  const file = keysFile();
  fs.mkdirSync(persistDir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ keys: [...keysByAgent.values()] });
  const tmp = `${file}.tmp`;
  try {
    const st = fs.lstatSync(tmp);
    if (st.isSymbolicLink()) {
      const err = new Error('sidecar key tmp is a symlink');
      err.code = 'ELOOP';
      throw err;
    }
    fs.unlinkSync(tmp);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmp, flags, 0o600);
  try {
    fs.writeSync(fd, body, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(persistDir);
}

/** Test hook. The next key persist throws and leaves the previous record. */
export function setSidecarKeyPersistFailForTests(value) {
  keyPersistFailForTests = value === true;
}

/** Test hook. ingest waits here before buildReceipt. */
export function setSidecarBuildReceiptDelayForTests(fn) {
  buildReceiptDelayForTests = typeof fn === 'function' ? fn : null;
}

/** Test hook. The next sidecar sign throws before buildReceipt. */
export function setSidecarSignFailForTests(value) {
  signFailForTests = value === true;
}

function loadKeyStore() {
  keysByAgent.clear();
  const file = keysFile();
  if (!persistKeys || !file) return;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const rows = Array.isArray(parsed?.keys) ? parsed.keys : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const agentId = String(row.agent_id || '');
    if (!AGENT_ID.test(agentId)) continue;
    if (typeof row.key_hash !== 'string' || !HEX64.test(row.key_hash)) continue;
    keysByAgent.set(agentId, {
      agent_id: agentId,
      key_hash: row.key_hash,
      created_at: typeof row.created_at === 'string' ? row.created_at : new Date().toISOString(),
      revoked_at: typeof row.revoked_at === 'string' ? row.revoked_at : null,
    });
  }
}

export function configureSidecarRows({ dir = null, persist = false } = {}) {
  persistDir = dir ? String(dir) : null;
  persistKeys = persist === true && !!persistDir;
  dailyBatches.clear();
  dailySigns.clear();
  minuteLimiter.reset();
  loadKeyStore();
}

export function resetSidecarSignCountsForTests() {
  dailySigns.clear();
}

export function resetSidecarRowsForTests() {
  keysByAgent.clear();
  dailyBatches.clear();
  dailySigns.clear();
  agentLocks.clear();
  signChain = Promise.resolve();
  minuteLimiter.reset();
  persistDir = null;
  persistKeys = false;
  keyPersistFailForTests = false;
  buildReceiptDelayForTests = null;
  signFailForTests = false;
}

function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function dailyKey(agentId, now = new Date()) {
  return `${agentId}:${utcDay(now)}`;
}

function pruneDailyMap(map, now = new Date()) {
  const today = utcDay(now);
  for (const key of map.keys()) {
    if (!key.endsWith(`:${today}`)) map.delete(key);
  }
}

function countDaily(agentId, now = new Date()) {
  pruneDailyMap(dailyBatches, now);
  return dailyBatches.get(dailyKey(agentId, now)) || 0;
}

function bumpDaily(agentId, now = new Date()) {
  pruneDailyMap(dailyBatches, now);
  const key = dailyKey(agentId, now);
  dailyBatches.set(key, (dailyBatches.get(key) || 0) + 1);
}

function signCountKey(scope, now = new Date()) {
  return `${scope}:${utcDay(now)}`;
}

function countSigns(scope, now = new Date()) {
  pruneDailyMap(dailySigns, now);
  return dailySigns.get(signCountKey(scope, now)) || 0;
}

function bumpSigns(scope, count, now = new Date()) {
  if (count < 1) return;
  pruneDailyMap(dailySigns, now);
  const key = signCountKey(scope, now);
  dailySigns.set(key, (dailySigns.get(key) || 0) + count);
}

function withAgentLock(agentId, fn) {
  const key = String(agentId);
  const prev = agentLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = prev.catch(() => {}).then(() => gate);
  agentLocks.set(key, tail);
  return prev.catch(() => {}).then(fn).finally(() => {
    release();
    if (agentLocks.get(key) === tail) agentLocks.delete(key);
  });
}

function withSignLock(fn) {
  const prev = signChain;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  signChain = prev.catch(() => {}).then(() => gate);
  return prev.catch(() => {}).then(fn).finally(() => {
    release();
  });
}

export function sidecarKeyFromRequest(req) {
  const custom = req?.headers?.['x-chit-sidecar-key'];
  if (custom == null) return null;
  const text = String(custom).trim();
  if (!text || text.length > KEY_MAX_LEN) return null;
  return text;
}

export function sidecarLiveKeyRecord(agentId) {
  const rec = keysByAgent.get(String(agentId));
  if (!rec || rec.revoked_at) return null;
  return rec;
}

export function sidecarKeyMatches(agentId, raw) {
  const rec = keysByAgent.get(String(agentId));
  const presented = hashSidecarKey(raw == null ? '' : raw);
  if (!rec) {
    sidecarHashesEqual(presented, hashSidecarKey('missing-sidecar-key'));
    return false;
  }
  const match = sidecarHashesEqual(presented, rec.key_hash);
  if (!match) return false;
  if (rec.revoked_at) return false;
  return true;
}

export function mintSidecarKey(agentId, { now = new Date() } = {}) {
  const id = String(agentId);
  if (!AGENT_ID.test(id)) {
    return { ok: false, status: 400, error: 'invalid_agent_id' };
  }
  const key = issueKey();
  const record = {
    agent_id: id,
    key_hash: hashSidecarKey(key),
    created_at: now.toISOString(),
    revoked_at: null,
  };
  const previous = keysByAgent.get(id) || null;
  keysByAgent.set(id, record);
  try {
    persistKeyStore();
  } catch (err) {
    if (previous) keysByAgent.set(id, previous);
    else keysByAgent.delete(id);
    logger.error({ code: err?.code || 'persist_failed' }, 'sidecar key persist failed');
    return { ok: false, status: 503, error: 'unavailable' };
  }
  return { ok: true, status: 201, key, record };
}

export function revokeSidecarKey(agentId, { now = new Date() } = {}) {
  const id = String(agentId);
  const rec = keysByAgent.get(id);
  if (!rec || rec.revoked_at) {
    return { ok: true, status: 200, revoked: false };
  }
  rec.revoked_at = now.toISOString();
  try {
    persistKeyStore();
  } catch (err) {
    rec.revoked_at = null;
    logger.error({ code: err?.code || 'persist_failed' }, 'sidecar key revoke persist failed');
    return { ok: false, status: 503, error: 'unavailable' };
  }
  return { ok: true, status: 200, revoked: true };
}

function forbiddenKeyName(key) {
  return FORBIDDEN_KEYS.has(String(key || '').toLowerCase());
}

export function batchHasForbiddenKeys(value, depth = 0) {
  if (depth > 32) return true;
  if (value == null) return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (batchHasForbiddenKeys(item, depth + 1)) return true;
    }
    return false;
  }
  if (typeof value !== 'object') return false;
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKeyName(key)) return true;
    if (batchHasForbiddenKeys(child, depth + 1)) return true;
  }
  return false;
}

function fail(status, error, message) {
  return { ok: false, status, error, message };
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeys(obj, allowed) {
  return Object.keys(obj).filter((key) => !allowed.has(key));
}

function parseOrigin(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 256) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.pathname && url.pathname !== '/') return null;
  if (value !== url.origin) return null;
  return url.origin;
}

function parsePath(value) {
  if (typeof value !== 'string') return null;
  if (value.length < 1 || value.length > 2048) return null;
  if (!value.startsWith('/')) return null;
  if (value.startsWith('//')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function parseId(value) {
  if (typeof value !== 'string' || !ID_TEXT.test(value)) return null;
  return value;
}

function parseModel(value, { allowNull = false } = {}) {
  if (allowNull && value == null) return null;
  if (typeof value !== 'string' || !MODEL_TEXT.test(value)) return undefined;
  return value;
}

function parseDigest(value) {
  if (typeof value !== 'string' || !HEX64.test(value)) return null;
  return value;
}

function parseTime(value) {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return { text: value, ms };
}

function parseUsage(value) {
  if (!isPlainObject(value)) return fail(400, 'invalid_row', 'usage_reported must be an object.');
  const extra = unknownKeys(value, USAGE_KEYS);
  if (extra.length) return fail(400, 'unknown_field', 'usage_reported has an unknown field.');
  for (const key of USAGE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return fail(400, 'invalid_row', 'usage_reported is missing a required field.');
    }
  }
  if (value.source !== 'upstream_reported') {
    return fail(400, 'invalid_row', 'usage_reported.source must be upstream_reported.');
  }
  const out = { source: 'upstream_reported' };
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    const n = value[key];
    if (n === null) {
      out[key] = null;
      continue;
    }
    if (!Number.isInteger(n) || n < 0 || n > 10_000_000) {
      return fail(400, 'invalid_row', 'usage_reported tokens must be whole numbers in range.');
    }
    out[key] = n;
  }
  return { ok: true, usage: out };
}

function parseCost(value) {
  if (value == null) return { ok: true, cost: null };
  if (!isPlainObject(value)) return fail(400, 'invalid_row', 'cost_reported must be an object.');
  const extra = unknownKeys(value, COST_KEYS);
  if (extra.length) return fail(400, 'unknown_field', 'cost_reported has an unknown field.');
  if (typeof value.amount !== 'string' || value.amount.length > 32 || !DECIMAL.test(value.amount)) {
    return fail(400, 'invalid_row', 'cost_reported.amount must be a decimal string.');
  }
  if (typeof value.currency !== 'string' || !CURRENCY.test(value.currency)) {
    return fail(400, 'invalid_row', 'cost_reported.currency must be an uppercase currency code.');
  }
  return { ok: true, cost: { amount: value.amount, currency: value.currency } };
}

export function parseSidecarRow(row) {
  if (!isPlainObject(row)) return fail(400, 'invalid_row', 'Each row must be an object.');
  if (batchHasForbiddenKeys(row)) {
    return fail(400, 'content_rejected', 'Sidecar batches cannot carry prompt, content, messages, choices, or payment_ref_asserted.');
  }
  const extra = unknownKeys(row, ROW_KEYS);
  if (extra.length) return fail(400, 'unknown_field', 'A sidecar row has an unknown field.');
  for (const key of REQUIRED_ROW_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) {
      return fail(400, 'invalid_row', 'A sidecar row is missing a required field.');
    }
  }
  if (row.schema !== SIDECAR_SCHEMA) {
    return fail(400, 'invalid_row', 'schema must be chit402.sidecar_call.v1.');
  }
  const sidecarId = parseId(row.sidecar_id);
  const callId = parseId(row.call_id);
  if (!sidecarId || !callId) return fail(400, 'invalid_row', 'sidecar_id and call_id are invalid.');
  if (!Number.isInteger(row.attempt_index) || row.attempt_index < 0 || row.attempt_index > 10_000) {
    return fail(400, 'invalid_row', 'attempt_index must be a whole number in range.');
  }
  if (Object.prototype.hasOwnProperty.call(row, 'idempotency_key')) {
    if (row.idempotency_key != null && !parseId(row.idempotency_key)) {
      return fail(400, 'invalid_row', 'idempotency_key is invalid.');
    }
  }
  const origin = parseOrigin(row.upstream_origin);
  if (!origin) return fail(400, 'invalid_row', 'upstream_origin must be an http(s) origin.');
  const reqPath = parsePath(row.path);
  if (!reqPath) return fail(400, 'invalid_row', 'path must start with /.');
  const requestDigest = parseDigest(row.request_digest);
  if (!requestDigest) return fail(400, 'invalid_row', 'request_digest must be lowercase hex SHA-256.');
  if (row.request_digest_salted !== true) {
    return fail(400, 'invalid_row', 'request_digest_salted must be true.');
  }
  const requestedModel = parseModel(row.requested_model);
  if (!requestedModel) return fail(400, 'invalid_row', 'requested_model is invalid.');
  const responseModel = parseModel(row.response_model_reported, { allowNull: true });
  if (responseModel === undefined) return fail(400, 'invalid_row', 'response_model_reported is invalid.');
  if (typeof row.stream !== 'boolean') return fail(400, 'invalid_row', 'stream must be a boolean.');
  if (!TERMINALS.has(row.terminal)) return fail(400, 'invalid_row', 'terminal is invalid.');
  const metadataUnavailable = row.terminal === 'metadata_unavailable';
  const hasResponseSalted = Object.prototype.hasOwnProperty.call(row, 'response_digest_salted');
  if (metadataUnavailable) {
    if (hasResponseSalted && row.response_digest_salted !== false) {
      return fail(400, 'invalid_row', 'response_digest_salted must be absent or false when terminal is metadata_unavailable.');
    }
  } else if (row.response_digest_salted !== true) {
    return fail(400, 'invalid_row', 'response_digest_salted must be true.');
  }
  const hasDigest = Object.prototype.hasOwnProperty.call(row, 'response_bytes_digest');
  const hasLen = Object.prototype.hasOwnProperty.call(row, 'response_bytes_len');
  if (metadataUnavailable) {
    if (hasDigest || hasLen) {
      return fail(400, 'invalid_row', 'response_bytes_digest and response_bytes_len are forbidden when terminal is metadata_unavailable.');
    }
  } else {
    if (!hasDigest || !hasLen) {
      return fail(400, 'invalid_row', 'response_bytes_digest and response_bytes_len are required.');
    }
    if (!parseDigest(row.response_bytes_digest)) {
      return fail(400, 'invalid_row', 'response_bytes_digest must be lowercase hex SHA-256.');
    }
    if (!Number.isInteger(row.response_bytes_len) || row.response_bytes_len < 0 || row.response_bytes_len > 100_000_000) {
      return fail(400, 'invalid_row', 'response_bytes_len must be a whole number in range.');
    }
  }
  if (!Number.isInteger(row.http_status) || row.http_status < 0 || row.http_status > 599) {
    return fail(400, 'invalid_row', 'http_status must be a whole number in range.');
  }
  if (row.http_status !== 0 && row.http_status < 100) {
    return fail(400, 'invalid_row', 'http_status must be a whole number in range.');
  }
  if (row.finish_reason != null && (typeof row.finish_reason !== 'string' || row.finish_reason.length > 128)) {
    return fail(400, 'invalid_row', 'finish_reason is invalid.');
  }
  const usage = parseUsage(row.usage_reported);
  if (!usage.ok) return usage;
  const cost = parseCost(row.cost_reported);
  if (!cost.ok) return cost;
  if (row.upstream_gen_id != null && (typeof row.upstream_gen_id !== 'string' || row.upstream_gen_id.length < 1 || row.upstream_gen_id.length > 256)) {
    return fail(400, 'invalid_row', 'upstream_gen_id is invalid.');
  }
  const started = parseTime(row.started_at);
  const finished = parseTime(row.finished_at);
  if (!started || !finished) return fail(400, 'invalid_row', 'started_at and finished_at must be ISO-8601 timestamps.');
  if (finished.ms < started.ms) return fail(400, 'invalid_row', 'finished_at must not be before started_at.');
  if (Object.prototype.hasOwnProperty.call(row, 'content_encoding')) {
    if (row.content_encoding != null && (typeof row.content_encoding !== 'string' || row.content_encoding.length < 1 || row.content_encoding.length > 64)) {
      return fail(400, 'invalid_row', 'content_encoding is invalid.');
    }
  }
  const parsed = {
    schema: SIDECAR_SCHEMA,
    sidecar_id: sidecarId,
    call_id: callId,
    attempt_index: row.attempt_index,
    upstream_origin: origin,
    path: reqPath,
    request_digest: requestDigest,
    request_digest_salted: true,
    requested_model: requestedModel,
    response_model_reported: responseModel,
    stream: row.stream,
    terminal: row.terminal,
    http_status: row.http_status,
    finish_reason: row.finish_reason == null ? null : row.finish_reason,
    usage_reported: usage.usage,
    upstream_gen_id: row.upstream_gen_id == null ? null : row.upstream_gen_id,
    started_at: started.text,
    finished_at: finished.text,
  };
  if (metadataUnavailable) {
    if (hasResponseSalted) parsed.response_digest_salted = false;
  } else {
    parsed.response_digest_salted = true;
  }
  if (Object.prototype.hasOwnProperty.call(row, 'idempotency_key') && row.idempotency_key != null) {
    parsed.idempotency_key = row.idempotency_key;
  }
  if (!metadataUnavailable) {
    parsed.response_bytes_digest = row.response_bytes_digest;
    parsed.response_bytes_len = row.response_bytes_len;
  }
  if (cost.cost) parsed.cost_reported = cost.cost;
  if (Object.prototype.hasOwnProperty.call(row, 'content_encoding') && row.content_encoding != null) {
    parsed.content_encoding = row.content_encoding;
  }
  return { ok: true, row: parsed };
}

export function parseSidecarBatch(body) {
  if (!isPlainObject(body)) return fail(400, 'invalid_payload', 'Expected a JSON object.');
  if (batchHasForbiddenKeys(body)) {
    return fail(400, 'content_rejected', 'Sidecar batches cannot carry prompt, content, messages, choices, or payment_ref_asserted.');
  }
  const extra = Object.keys(body).filter((key) => key !== 'rows');
  if (extra.length) return fail(400, 'unknown_field', 'The sidecar batch has an unknown field.');
  if (!Array.isArray(body.rows)) return fail(400, 'invalid_payload', 'rows must be an array.');
  if (body.rows.length < 1) return fail(400, 'invalid_payload', 'rows must contain at least one row.');
  if (body.rows.length > MAX_BATCH) return fail(400, 'batch_too_large', 'A sidecar batch may contain at most 100 rows.');
  const rows = [];
  for (const row of body.rows) {
    const parsed = parseSidecarRow(row);
    if (!parsed.ok) return parsed;
    rows.push(parsed.row);
  }
  return { ok: true, rows };
}

function idempotencyTuple(row) {
  return `${row.sidecar_id}\0${row.call_id}\0${row.attempt_index}`;
}

function indexExisting(records) {
  const byTuple = new Map();
  for (const record of records) {
    const row = record?.row;
    if (!row || typeof row !== 'object') continue;
    const key = idempotencyTuple(row);
    if (!byTuple.has(key) && record.receipt_id) byTuple.set(key, record);
  }
  return byTuple;
}

function freshReceiptId() {
  return `sidecar-${crypto.randomBytes(16).toString('hex')}`;
}

async function signReportedReceipt(row, agentId, deps) {
  const receiptId = freshReceiptId();
  const startSec = Math.floor(Date.parse(row.started_at) / 1000);
  const endSec = Math.floor(Date.parse(row.finished_at) / 1000);
  const usage = {
    prompt_tokens: row.usage_reported.prompt_tokens,
    completion_tokens: row.usage_reported.completion_tokens,
    total_tokens: row.usage_reported.total_tokens,
    source: ATTESTED_BY,
  };
  const task = {
    taskId: receiptId,
    status: 'completed',
    createdAt: startSec,
    updatedAt: endSec,
    kind: SOURCE,
    intent: {
      type: SOURCE,
      paymentRail: PAYMENT_RAIL,
      paymentRef: `sidecar:${agentId}:${row.sidecar_id}:${row.call_id}:${row.attempt_index}`,
      amount: '0',
      model: row.requested_model,
      proveAllowed: false,
    },
    feeBps: 0,
    feeAmount: '0',
    netAmount: '0',
    usage,
    meta: {
      job_kind: JOB_KIND,
      provider: row.upstream_origin,
      paymentAsset: 'USD',
      resource: row.upstream_origin,
      agentId,
    },
    sp1Proof: { skipped: true },
  };
  const reported = {
    schema: row.schema,
    sidecar_id: row.sidecar_id,
    call_id: row.call_id,
    attempt_index: row.attempt_index,
    upstream_origin: row.upstream_origin,
    path: row.path,
    request_digest: row.request_digest,
    request_digest_salted: true,
    requested_model: row.requested_model,
    response_model_reported: row.response_model_reported,
    stream: row.stream,
    response_bytes_digest: row.response_bytes_digest ?? null,
    response_bytes_len: row.response_bytes_len ?? null,
    terminal: row.terminal,
    http_status: row.http_status,
    finish_reason: row.finish_reason,
    usage_reported: row.usage_reported,
    cost_reported: row.cost_reported || null,
    upstream_gen_id: row.upstream_gen_id,
    started_at: row.started_at,
    finished_at: row.finished_at,
    content_encoding: row.content_encoding || null,
    attested_by: ATTESTED_BY,
    agent_id: parseSidecarAgentId(agentId) ?? String(agentId),
  };
  if (Object.prototype.hasOwnProperty.call(row, 'response_digest_salted')) {
    reported.response_digest_salted = row.response_digest_salted;
  } else if (row.terminal !== 'metadata_unavailable') {
    reported.response_digest_salted = true;
  }
  const verification = { status: 'unverified', reason: 'sidecar_reported' };
  task.meta.sidecarReceipt = true;
  task.meta.sidecarReported = reported;
  task.meta.sidecarEvidence = EVIDENCE;
  task.meta.sidecarSource = SOURCE;
  task.meta.sidecarVerification = verification;
  if (buildReceiptDelayForTests) await buildReceiptDelayForTests();
  let envelope;
  try {
    if (signFailForTests) {
      const err = new Error('issuer root config is incomplete');
      err.code = 'sign_failed';
      throw err;
    }
    envelope = await buildReceipt(task, {
      baseUrl: deps.baseUrl,
      signingSecret: deps.signingSecret,
      coSignerSecret: deps.coSignerSecret,
      reqHost: deps.reqHost,
      agentId,
      skipIssuanceCap: true,
    });
  } catch {
    logger.error({ code: 'sidecar_sign_failed' }, 'sidecar signing failed');
    const unavailable = new Error('unavailable');
    unavailable.code = 'unavailable';
    unavailable.status = 503;
    throw unavailable;
  }
  envelope.source = SOURCE;
  envelope.kind = SOURCE;
  envelope.evidence = EVIDENCE;
  envelope.attestation_note = ATTESTATION_NOTE;
  envelope.stamp = { charged: false, waived: false, pilot_free: sidecarPilotFree(deps.env) };
  envelope.verify_url = null;
  envelope.payment = {
    rail: PAYMENT_RAIL,
    ref: task.intent.paymentRef,
    collected: false,
    gross_amount: '0',
    net_amount: '0',
    fee_amount: '0',
    asset: 'USD',
  };
  envelope.reported = reported;
  envelope.verified_with = null;
  envelope.verification = verification;
  return { receiptId, envelope };
}

function storeOpts(deps) {
  return {
    env: deps.env || process.env,
    ledgerDir: deps.ledgerDir || persistDir,
  };
}

export async function ingestSidecarBatch(agentId, body, deps = {}) {
  const env = deps.env || process.env;
  if (!sidecarRowsEnabled(env)) return fail(404, 'not_found', 'Not found.');
  const parsed = parseSidecarBatch(body);
  if (!parsed.ok) return parsed;
  return withAgentLock(agentId, () => withSignLock(() => ingestSidecarBatchLocked(agentId, parsed.rows, deps, env)));
}

function sidecarSigningUnavailable() {
  const cfg = readIssuerRootConfig();
  return cfg.enabled === true || cfg.cutover === 'pause';
}

async function ingestSidecarBatchLocked(agentId, rows, deps, env) {
  const now = deps.now || new Date();
  if (countDaily(agentId, now) >= sidecarDailyBatchCap(env)) {
    return fail(429, 'rate_limited', 'Too many sidecar requests. Try again later.');
  }
  const opts = storeOpts(deps);
  let existing;
  try {
    existing = indexExisting(readSidecarRecords(agentId, opts));
  } catch (err) {
    logger.error({ code: err?.code || 'read_failed' }, 'sidecar rows read failed');
    return fail(503, 'unavailable', 'Sidecar store is unavailable.');
  }
  const receipts = [];
  const toStore = [];
  const pending = new Set();
  let newSigns = 0;
  for (const row of rows) {
    const tuple = idempotencyTuple(row);
    if (!existing.get(tuple) && !pending.has(tuple)) {
      pending.add(tuple);
      newSigns += 1;
    }
  }
  if (newSigns > 0 && sidecarSigningUnavailable()) {
    return fail(503, 'unavailable', 'Sidecar signing is unavailable.');
  }
  if (newSigns > 0) {
    const globalUsed = countSigns('all', now);
    const agentUsed = countSigns(String(agentId), now);
    if (globalUsed + newSigns > sidecarSignCapPerDay(env)
      || agentUsed + newSigns > sidecarSignCapPerAgentPerDay(env)) {
      return fail(429, 'rate_limited', 'Too many sidecar requests. Try again later.');
    }
    bumpSigns('all', newSigns, now);
    bumpSigns(String(agentId), newSigns, now);
  }
  for (const row of rows) {
    const prior = existing.get(idempotencyTuple(row));
    if (prior) {
      receipts.push({
        sidecar_id: row.sidecar_id,
        call_id: row.call_id,
        attempt_index: row.attempt_index,
        receipt_id: prior.receipt_id,
        idempotent: true,
      });
      continue;
    }
    let signed;
    try {
      signed = await signReportedReceipt(row, agentId, { ...deps, env });
    } catch (err) {
      if (err?.code === 'unavailable' || err?.status === 503) {
        return fail(503, 'unavailable', 'Sidecar signing is unavailable.');
      }
      throw err;
    }
    const record = {
      receipt_id: signed.receiptId,
      stored_at: now.toISOString(),
      agent_id: parseSidecarAgentId(agentId) ?? String(agentId),
      row,
      receipt: signed.envelope,
    };
    toStore.push(record);
    existing.set(idempotencyTuple(row), record);
    receipts.push({
      sidecar_id: row.sidecar_id,
      call_id: row.call_id,
      attempt_index: row.attempt_index,
      receipt_id: signed.receiptId,
      idempotent: false,
    });
  }
  if (toStore.length) {
    try {
      const written = appendSidecarRecords(agentId, toStore, opts);
      if (!written.ok) return fail(written.status, written.error, 'Sidecar store refused the write.');
    } catch (err) {
      logger.error({ code: err?.code || 'persist_failed' }, 'sidecar rows persist failed');
      return fail(503, 'unavailable', 'Sidecar store is unavailable.');
    }
  }
  bumpDaily(agentId, now);
  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      receipts,
      pilot_free: sidecarPilotFree(env),
      stamp_charged: false,
    },
  };
}

function rateLimited(res, seconds) {
  res.set('Retry-After', String(seconds));
  return res.status(429).json({
    error: 'rate_limited',
    message: 'Too many sidecar requests. Try again later.',
  });
}

function disabled(res) {
  return res.status(404).json({ error: 'not_found' });
}

function gatePossession(req, res, deps) {
  const apiKey = req.headers['x-api-key'] || null;
  if (deps.isDemoKey && deps.isDemoKey(apiKey)) {
    res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot mint or revoke a sidecar key' });
    return null;
  }
  const claim = deps.claimFromRequest(req);
  const session = claim.session;
  const proof = claim.proof;
  if (!session && !proof) {
    res.status(401).end();
    return null;
  }
  const id = parseSidecarAgentId(req.params.agent_id);
  if (id == null) {
    res.status(400).json({ error: 'invalid_agent_id' });
    return null;
  }
  const checked = deps.verifyBook({ agentId: id, window: 50, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    res.status(403).end();
    return null;
  }
  return { id };
}

/**
 * Mount mint, revoke, and ingest. Flag OFF answers 404.
 */
export function registerSidecarRows(app, deps = {}) {
  function flagOff(req, res, next) {
    if (!sidecarRowsEnabled(process.env)) return next('route');
    return next();
  }

  function ctx(req) {
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const baseUrl = baseUrlFromReq(req, deps.publicBaseUrl, deps.publicHosts);
    return { reqHost, baseUrl };
  }

  app.post('/v1/agents/:agent_id/book/sidecar-key', flagOff, (req, res) => {
    try {
      if (!sidecarRowsEnabled(process.env)) return disabled(res);
      const gated = gatePossession(req, res, deps);
      if (!gated) return;
      const minted = mintSidecarKey(gated.id);
      if (!minted.ok) return res.status(minted.status).json({ error: minted.error });
      return res.status(201).json({
        agent_id: gated.id,
        sidecar_key: minted.key,
        shown_once: true,
        headers: { 'X-Chit-Sidecar-Key': minted.key },
        pilot_free: sidecarPilotFree(),
      });
    } catch (err) {
      logger.error({ code: err?.code || err?.name || 'error', reqId: req.id }, 'POST book/sidecar-key error');
      return res.status(500).json({ error: 'internal', code: 'sidecar_key_mint_failed' });
    }
  });

  app.post('/v1/agents/:agent_id/book/sidecar-key/revoke', flagOff, (req, res) => {
    try {
      if (!sidecarRowsEnabled(process.env)) return disabled(res);
      const gated = gatePossession(req, res, deps);
      if (!gated) return;
      const revoked = revokeSidecarKey(gated.id);
      if (!revoked.ok) return res.status(revoked.status).json({ error: revoked.error });
      return res.status(200).json({ ok: true, agent_id: gated.id, revoked: revoked.revoked });
    } catch (err) {
      logger.error({ code: err?.code || err?.name || 'error', reqId: req.id }, 'POST book/sidecar-key/revoke error');
      return res.status(500).json({ error: 'internal', code: 'sidecar_key_revoke_failed' });
    }
  });

  app.post('/v1/agents/:agent_id/book/sidecar', flagOff, async (req, res) => {
    try {
      if (!sidecarRowsEnabled(process.env)) return disabled(res);
      const agentId = parseSidecarAgentId(req.params.agent_id);
      if (agentId == null) {
        return res.status(400).json({ error: 'invalid_agent_id' });
      }
      const presented = sidecarKeyFromRequest(req);
      if (!presented || !sidecarKeyMatches(agentId, presented)) {
        return res.status(401).json({ error: 'unauthorized', message: 'Sidecar ingest requires that agent\'s sidecar key.' });
      }
      if (!sidecarLiveKeyRecord(agentId)) {
        return res.status(401).json({ error: 'unauthorized', message: 'Sidecar ingest requires that agent\'s sidecar key.' });
      }
      const rateKey = `sidecar:${agentId}`;
      if (!minuteLimiter.allow(rateKey, sidecarRatePerMin())) {
        return rateLimited(res, minuteLimiter.retryAfterSec(rateKey));
      }
      const { baseUrl, reqHost } = ctx(req);
      const written = await ingestSidecarBatch(agentId, req.body, {
        env: process.env,
        ledgerDir: deps.ledgerDir,
        signingSecret: deps.signingSecret,
        coSignerSecret: deps.coSignerSecret,
        baseUrl,
        reqHost,
      });
      if (!written.ok) {
        if (written.status === 429) return rateLimited(res, 60);
        return res.status(written.status).json({ error: written.error, message: written.message });
      }
      return res.status(200).json(written.body);
    } catch (err) {
      logger.error({ code: err?.code || err?.name || 'error', reqId: req.id }, 'POST book/sidecar error');
      return res.status(500).json({ error: 'internal', code: 'sidecar_submit_failed' });
    }
  });
}
