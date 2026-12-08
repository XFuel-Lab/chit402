/**
 * Stops a second settle when a paid chat call already moved money.
 *
 * The key is the one clientRequestForRefusal reads: Idempotency-Key,
 * X-Idempotency-Key, or body idempotency_key. The slot is SHA-256 of the
 * payer and the key, so a different payer reuses nothing. The digest is
 * the method, the path, and the body. The same key with a different
 * fingerprint is 409 idempotency_conflict and returns none of the stored
 * result (the same shape as a payment id bound to one request).
 *
 * beginPaidIdempotency writes the slot before facilitator /settle. A crash
 * before the outcome is filled answers 409 refund_owed and does not settle.
 * A stored outcome is replayed for 120 seconds. After that, and until the
 * tombstone expires, the answer is refund_owed and still not a second settle.
 * Outside test and development the slots are also written to
 * data/paid-idempotency.json, so a process restart reloads them. Set
 * CHIT_PAID_IDEMPOTENCY_FILE to choose the file.
 *
 * Re-presenting the same signed payment header is still the free retry.
 * This store is the additional guard for a new authorization.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clientRequestForRefusal } from './request-binding.js';
import { payerFromPaymentHeader } from './x402-facilitator.js';

const TTL_MS = 120_000;
const TOMBSTONE_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 256;
const MAX_BODY_BYTES = 8192;
const KEY_MAX = 200;

const CHAT_ROUTES = new Set([
  '/v1/chat/completions',
  '/v1/responses',
  '/a2a-message',
]);

export const GUARDED_PAID_CODES = new Set([
  'intake_not_booked',
  'intake_unavailable',
  'refund_owed',
  'not_settled',
  'payment_replayed',
]);

const slots = new Map();
let clock = () => Date.now();
let loaded = false;
let skipOutcome = false;
let limits = {
  ttlMs: TTL_MS,
  tombstoneMs: TOMBSTONE_MS,
  maxEntries: MAX_ENTRIES,
  maxBodyBytes: MAX_BODY_BYTES,
};

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}

function routeOf(req) {
  const raw = req?.path || req?.originalUrl || req?.url || '';
  const pathOnly = String(raw).split('?')[0];
  if (!pathOnly.startsWith('/')) return '';
  return pathOnly.length > 1 ? pathOnly.replace(/\/+$/, '') : pathOnly;
}

function chatRoute(req) {
  const pathOnly = routeOf(req);
  return CHAT_ROUTES.has(pathOnly) ? pathOnly : null;
}

export function journalFile() {
  if (process.env.CHIT_PAID_IDEMPOTENCY_FILE) return process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') return null;
  return path.join(process.cwd(), 'data', 'paid-idempotency.json');
}

function idempotencyKeyOf(req) {
  let idem = null;
  try {
    idem = clientRequestForRefusal(req, routeOf(req) || '/v1/chat/completions').idempotency_key;
  } catch {
    return null;
  }
  if (idem == null) return null;
  const key = String(idem).trim();
  if (key.length < 1 || key.length > KEY_MAX) return null;
  if (!/^[\x21-\x7e]+$/.test(key)) return null;
  return key;
}

function paymentHeaderOf(req) {
  const v1 = req?.headers?.['x-payment'];
  if (typeof v1 === 'string' && v1) return v1;
  const v2 = req?.headers?.['payment-signature'];
  if (typeof v2 === 'string' && v2) return v2;
  return null;
}

function payerOf(req) {
  const got = payerFromPaymentHeader(paymentHeaderOf(req));
  if (!got) return null;
  return got.toLowerCase();
}

function digestOf(req) {
  const method = String(req?.method || 'POST').toUpperCase();
  return sha256(`${method}\n${routeOf(req)}\n${stable(req?.body ?? null)}`);
}

function slotId(payer, key) {
  return sha256(`${payer}\0${key}`);
}

function contextOf(req) {
  const key = idempotencyKeyOf(req);
  const route = chatRoute(req);
  const payer = payerOf(req);
  if (!key || !route || !payer) return null;
  return { key, route, payer, id: slotId(payer, key), digest: digestOf(req) };
}

function cloneBody(body) {
  return JSON.parse(JSON.stringify(body));
}

function codeOf(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.code === 'string' && body.code) return body.code;
  if (typeof body.error?.code === 'string' && body.error.code) return body.error.code;
  return null;
}

const CONFLICT_BODY = {
  error: {
    message: 'Idempotency-Key was already used for a different request.',
    type: 'idempotency_conflict',
    code: 'idempotency_conflict',
  },
  code: 'idempotency_conflict',
  retryable: false,
};

const CLOSED_BODY = {
  error: {
    message: 'Payment may already have moved. Do not pay again.',
    type: 'refund_owed',
    code: 'refund_owed',
  },
  code: 'refund_owed',
  retryable: false,
  paid: true,
};

const FULL_BODY = {
  error: {
    message: 'Idempotency store is full. Do not pay again for a key that already settled.',
    type: 'server_error',
    code: 'idempotency_unavailable',
  },
  code: 'idempotency_unavailable',
  retryable: false,
};

function paidDecision(status, body, retryAfter = null) {
  return {
    kind: 'paid_idempotent',
    status,
    body: cloneBody(body),
    retryAfter,
  };
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  const file = journalFile();
  if (!file || !fs.existsSync(file)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = Array.isArray(parsed?.slots) ? parsed.slots : [];
    slots.clear();
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 2) continue;
      const [id, slot] = row;
      if (typeof id !== 'string' || !slot || typeof slot.payer !== 'string' || typeof slot.digest !== 'string') continue;
      slots.set(id, slot);
    }
  } catch {
    slots.clear();
  }
}

function persist() {
  const file = journalFile();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, slots: [...slots.entries()] }));
    fs.renameSync(tmp, file);
  } catch {
    /* memory still holds the slot for this process */
  }
}

function sweep(now) {
  for (const [id, slot] of slots) {
    const started = Number(slot.begunAt) || Number(slot.outcome?.at) || 0;
    if (started && now - started > limits.tombstoneMs) slots.delete(id);
  }
}

function decisionFor(slot, digest) {
  if (digest !== slot.digest) return paidDecision(409, CONFLICT_BODY);
  const now = clock();
  const outcome = slot.outcome;
  if (outcome && outcome.body && now - Number(outcome.at) <= limits.ttlMs) {
    return paidDecision(Number(outcome.status) || 409, outcome.body, outcome.retryAfter ?? null);
  }
  return paidDecision(409, CLOSED_BODY);
}

/**
 * Stored result, a fingerprint conflict, or a fail-closed refund_owed.
 * Null when this call should settle as usual.
 */
export function replayPaidIdempotency(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return null;
  sweep(clock());
  const slot = slots.get(ctx.id);
  if (!slot || slot.payer !== ctx.payer) return null;
  return decisionFor(slot, ctx.digest);
}

/**
 * Write the slot before /settle. A slot that is already here is the answer
 * and the caller must not settle. Null means settle.
 */
export function beginPaidIdempotency(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return null;
  const now = clock();
  sweep(now);
  const slot = slots.get(ctx.id);
  if (slot) {
    if (slot.payer !== ctx.payer) return null;
    return decisionFor(slot, ctx.digest);
  }
  if (slots.size >= limits.maxEntries) return paidDecision(503, FULL_BODY);
  slots.set(ctx.id, {
    payer: ctx.payer,
    digest: ctx.digest,
    begunAt: now,
    outcome: null,
  });
  persist();
  return null;
}

/** Drop a slot whose outcome was never recorded. A recorded failure stays. */
export function abortUnfinishedPaidIdempotency(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return false;
  const slot = slots.get(ctx.id);
  if (!slot || slot.outcome) return false;
  slots.delete(ctx.id);
  persist();
  return true;
}

/**
 * Store a guarded post-payment failure. No-ops without a chat route, a
 * payer, or an Idempotency-Key. A body over the size cap is not stored;
 * the pre-settle slot then fail-closes to refund_owed.
 */
export function rememberPaidFailure(req, failure) {
  ensureLoaded();
  const ctx = contextOf(req);
  const body = failure?.body;
  const code = codeOf(body);
  if (!ctx || !GUARDED_PAID_CODES.has(code) || !body) return false;
  if (skipOutcome) return false;
  let encoded;
  try {
    encoded = JSON.stringify(body);
  } catch {
    return false;
  }
  if (Buffer.byteLength(encoded) > limits.maxBodyBytes) return false;
  const now = clock();
  sweep(now);
  const prev = slots.get(ctx.id);
  if (!prev && slots.size >= limits.maxEntries) return false;
  const retryAfter = Number.isInteger(failure.retryAfter) ? failure.retryAfter : null;
  slots.set(ctx.id, {
    payer: ctx.payer,
    digest: ctx.digest,
    begunAt: prev?.begunAt || now,
    outcome: {
      status: Number(failure.status) || 409,
      body: JSON.parse(encoded),
      retryAfter,
      at: now,
    },
  });
  persist();
  return true;
}

/** x-should-retry: false on the guarded after-payment failures, and remember. */
export function guardPaidFailure(req, res, failure) {
  const code = codeOf(failure?.body);
  const guarded = GUARDED_PAID_CODES.has(code);
  const hold = code === 'pending_anchor' || code === 'reorged';
  if ((guarded || hold) && res && typeof res.set === 'function') res.set('x-should-retry', 'false');
  if (guarded) {
    if (req) rememberPaidFailure(req, failure);
    return;
  }
  if (hold && req) abortUnfinishedPaidIdempotency(req);
}

export function resetPaidIdempotencyForTests() {
  slots.clear();
  clock = () => Date.now();
  skipOutcome = false;
  loaded = false;
  limits = {
    ttlMs: TTL_MS,
    tombstoneMs: TOMBSTONE_MS,
    maxEntries: MAX_ENTRIES,
    maxBodyBytes: MAX_BODY_BYTES,
  };
  const file = journalFile();
  if (file && fs.existsSync(file)) {
    try { fs.unlinkSync(file); } catch { /* test cleanup */ }
  }
}

export function setPaidIdempotencyClockForTests(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

export function setSkipPaidOutcomeForTests(on) {
  skipOutcome = !!on;
}

export function setPaidIdempotencyLimitsForTests(next = null) {
  limits = next
    ? {
      ttlMs: TTL_MS,
      tombstoneMs: TOMBSTONE_MS,
      maxEntries: MAX_ENTRIES,
      maxBodyBytes: MAX_BODY_BYTES,
      ...next,
    }
    : {
      ttlMs: TTL_MS,
      tombstoneMs: TOMBSTONE_MS,
      maxEntries: MAX_ENTRIES,
      maxBodyBytes: MAX_BODY_BYTES,
    };
}

/** Drop the in-memory copy and read the journal, as a process restart would. */
export function reloadPaidIdempotencyForTests() {
  slots.clear();
  loaded = false;
  ensureLoaded();
}
