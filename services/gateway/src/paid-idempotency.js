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
 * beginPaidIdempotency writes the slot before facilitator /settle. A failed
 * write refuses the settle. A crash before the outcome is filled answers
 * 409 payment_outcome_held and does not settle. A stored failure is replayed
 * for 120 seconds. A pending_anchor or reorged 202 is replayed for the whole
 * tombstone (24 hours), including the same pending_id. After the replay
 * window, and until the tombstone expires, the answer is payment_outcome_held
 * and still not a second settle. A pending-statement handle uses the same
 * code for 24 hours and tells the buyer the completion was already issued.
 * It is not a statement that no refund row was written.
 *
 * rememberPaidFailure only fills a slot this request's begin created, and
 * only when the request carries the stamp begin wrote. A pre-verify refusal
 * does not create a slot and cannot overwrite another payer's in-flight one.
 * The cap is per payer, then global, and expired tombstones are dropped
 * before either cap is applied.
 *
 * The journal is services/gateway/data/paid-idempotency.json (mode 0600,
 * directory 0700), resolved from this file, not from the process cwd. Or
 * CHIT_PAID_IDEMPOTENCY_FILE. It is skipped only while test switches are on.
 * A corrupt journal is renamed aside and keyed settles are refused until
 * that file is removed. A completed 200 does not keep the completion.
 * A pending-statement 200 keeps a three-field handle on the same slot.
 *
 * Re-presenting the same signed payment header is still the free retry.
 * This store is the additional guard for a new authorization.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from './logger.js';
import { clientRequestForRefusal, suppliedIdempotencyKey } from './request-binding.js';
import { testSwitchesOn } from './test-switch.js';
import { decodePaymentHeader, payerFromPaymentHeader, paymentHeaderNetwork } from './x402-facilitator.js';
import { liveStateWord, pendingStatementEnabled } from './pending-statement.js';

const TTL_MS = 120_000;
const TOMBSTONE_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 256;
const MAX_PER_PAYER = 16;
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

const HOLD_CODES = new Set(['pending_anchor', 'reorged']);
const LIVE_STATES = new Set(['pending_anchor', 'anchor_overdue', 'refund_owed', 'released']);

export const PAID_CAP_PER_PAYER = MAX_PER_PAYER;
export const PAID_CAP_ENTRIES = MAX_ENTRIES;
export const PAID_HANDLE_MESSAGE = 'This payment was already received for this key. Do not pay again. This response is not the completion. Fetch the statement from verify_url with the original payment header.';

const GATEWAY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUEST_STAMPS = new WeakMap();

const slots = new Map();
let clock = () => Date.now();
let loaded = false;
let skipOutcome = false;
let journalCorrupt = false;
let limits = defaultLimits();
let failPersistCount = 0;
let skipPersistCount = 0;
let failHandlePersist = false;

function defaultLimits() {
  return {
    ttlMs: TTL_MS,
    tombstoneMs: TOMBSTONE_MS,
    maxEntries: MAX_ENTRIES,
    maxPerPayer: MAX_PER_PAYER,
    maxBodyBytes: MAX_BODY_BYTES,
  };
}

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

/** Absolute journal path under the gateway package. Never process.cwd(). */
export function defaultJournalPath() {
  return path.join(GATEWAY_ROOT, 'data', 'paid-idempotency.json');
}

export function journalFile() {
  if (process.env.CHIT_PAID_IDEMPOTENCY_FILE) return process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  if (testSwitchesOn()) return null;
  return defaultJournalPath();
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

function boundedString(value, max) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) return null;
  return value;
}

const AUTHORIZATION_NONCE = /^0x[0-9a-fA-F]{64}$/;
const HELD_NETWORKS = new Map([
  ['base', 'base'],
  ['eip155:8453', 'base'],
  ['base-sepolia', 'base-sepolia'],
  ['eip155:84532', 'base-sepolia'],
]);

function paymentFacts(req) {
  const header = paymentHeaderOf(req);
  const decoded = decodePaymentHeader(header);
  const nonce = decoded?.payload?.authorization?.nonce
    ?? decoded?.authorization?.message?.nonce
    ?? null;
  const network = paymentHeaderNetwork(header);
  const canonical = typeof network === 'string' ? HELD_NETWORKS.get(network.toLowerCase()) : null;
  return {
    authorizationNonce: typeof nonce === 'string' && AUTHORIZATION_NONCE.test(nonce) ? nonce : null,
    network: canonical || null,
  };
}

function stampRequest(req) {
  const token = crypto.randomBytes(16).toString('hex');
  if (req && typeof req === 'object') REQUEST_STAMPS.set(req, token);
  return token;
}

function requestStamp(req) {
  if (!req || typeof req !== 'object') return null;
  const token = REQUEST_STAMPS.get(req);
  return typeof token === 'string' && token.length > 0 ? token : null;
}

const INVALID_KEY_BODY = {
  error: {
    message: 'Idempotency-Key must be a string of 1 to 200 characters of printable ASCII.',
    type: 'invalid_request_error',
    code: 'invalid_idempotency_key',
  },
  code: 'invalid_idempotency_key',
};

/**
 * A key the client actually sent. The source is the same first non-empty
 * value the slot uses. Null when that value is absent (the call stays
 * unguarded) or when it is 1-200 chars of printable ASCII (0x21-0x7e).
 * A non-string, including a JSON number, is 400 and is not stringified
 * into a slot key. Otherwise 400, before the 402.
 */
export function malformedIdempotencyKey(req) {
  const raw = suppliedIdempotencyKey(req);
  if (raw == null) return null;
  if (typeof raw !== 'string') return { status: 400, body: cloneBody(INVALID_KEY_BODY) };
  const key = raw.trim();
  if (key.length >= 1 && key.length <= KEY_MAX && /^[\x21-\x7e]+$/.test(key)) return null;
  return { status: 400, body: cloneBody(INVALID_KEY_BODY) };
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

/** A replay that fits the cap. Drops the receipt and any other large field. */
function compactBody(body) {
  const code = codeOf(body);
  const message = typeof body?.error?.message === 'string'
    ? body.error.message.slice(0, 300)
    : 'Payment may already have moved. Do not pay again.';
  const compact = {
    error: {
      message,
      type: typeof body?.error?.type === 'string' ? body.error.type.slice(0, 80) : 'server_error',
      code,
    },
    code,
    retryable: false,
  };
  if (body?.paid === true) compact.paid = true;
  if (typeof body?.message === 'string') compact.message = body.message.slice(0, 300);
  if (typeof body?.payment_ref === 'string' && body.payment_ref.length <= 200) compact.payment_ref = body.payment_ref;
  if (typeof body?.pending_id === 'string' && body.pending_id.length <= 80) compact.pending_id = body.pending_id;
  if (typeof body?.verify_url === 'string' && body.verify_url.length <= 300) compact.verify_url = body.verify_url;
  return compact;
}

function codeOf(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.code === 'string' && body.code) return body.code;
  if (typeof body.error?.code === 'string' && body.error.code) return body.error.code;
  return null;
}

/**
 * Allowlist by kind. A 2xx is stored only when it is a 202 hold code.
 * A handle is not stored here. A completion is never stored.
 */
export function storesPaidOutcome(body, status = null) {
  const code = codeOf(body);
  if (!code || !body || typeof body !== 'object') return false;
  const numeric = Number(status);
  const twoXx = Number.isInteger(numeric) && numeric >= 200 && numeric < 300;
  if (twoXx) return numeric === 202 && HOLD_CODES.has(code);
  if (GUARDED_PAID_CODES.has(code) || HOLD_CODES.has(code)) return true;
  return typeof body.payment_ref === 'string' && body.payment_ref.length > 0;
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

const HELD_BODY = {
  error: {
    message: 'Payment may already have moved. Do not pay again.',
    type: 'payment_outcome_held',
    code: 'payment_outcome_held',
  },
  code: 'payment_outcome_held',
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

function capBody(which) {
  if (pendingStatementEnabled() !== true) return FULL_BODY;
  const limit = which === 'payer' ? limits.maxPerPayer : limits.maxEntries;
  const noun = limit === 1 ? 'paid call' : 'paid calls';
  const who = which === 'payer'
    ? `This wallet already has ${limit} ${noun} waiting on this list.`
    : `This list already holds ${limit} ${noun}.`;
  return {
    error: {
      message: `${who} The oldest slot frees 24 hours after it started. This call was not charged. Do not pay again for a key that is already on the list.`,
      type: 'server_error',
      code: 'idempotency_unavailable',
    },
    code: 'idempotency_unavailable',
    retryable: false,
  };
}

const UNAVAILABLE_BODY = {
  error: {
    message: 'Idempotency store is unavailable. Do not pay again for a key that already settled.',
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

function corruptNames(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((name) => name.startsWith(`${base}.corrupt-`));
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  const file = journalFile();
  if (!file) return;
  if (corruptNames(file).length > 0) {
    journalCorrupt = true;
    return;
  }
  if (!fs.existsSync(file)) return;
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
    journalCorrupt = false;
  } catch {
    const aside = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, aside); } catch { /* the original file stays put */ }
    slots.clear();
    journalCorrupt = true;
    logger.error({ file: path.basename(aside) }, 'paid idempotency journal unreadable');
  }
}

function persist() {
  if (skipPersistCount > 0) {
    skipPersistCount -= 1;
  } else if (failPersistCount > 0) {
    failPersistCount -= 1;
    return false;
  }
  const file = journalFile();
  if (!file) return true;
  if (journalCorrupt) return false;
  const dir = path.resolve(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  let fd = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o700);
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeSync(fd, JSON.stringify({ v: 1, slots: [...slots.entries()] }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
    try {
      const dirFd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* some hosts cannot fsync a directory; the file fsync already landed */ }
    return true;
  } catch {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* no tmp left */ }
    return false;
  }
}

function sweep(now) {
  for (const [id, slot] of slots) {
    const started = Number(slot.begunAt) || Number(slot.outcome?.at) || 0;
    if (started && now - started > limits.tombstoneMs) slots.delete(id);
  }
}

function payerCount(payer) {
  let n = 0;
  for (const slot of slots.values()) {
    if (slot.payer === payer) n += 1;
  }
  return n;
}

function roomFor(payer) {
  if (payerCount(payer) >= limits.maxPerPayer) return 'payer';
  if (slots.size >= limits.maxEntries) return 'total';
  return null;
}

function liveWord(paymentRef) {
  if (pendingStatementEnabled() !== true) return null;
  try {
    const word = liveStateWord(paymentRef);
    if (word === 'reorged' || LIVE_STATES.has(word)) return word;
    return null;
  } catch {
    return null;
  }
}

function applyLiveWord(body, status) {
  if (body?.state === 'reorged') return;
  const live = liveWord(body?.payment_ref);
  if (!live) return;
  const code = codeOf(body);
  if (Number(status) === 202 && code === 'pending_anchor' && live === 'released') return;
  body.state = live;
}

function copyHandle(body, from) {
  if (!from || typeof from !== 'object') return;
  const paymentRef = boundedString(from.payment_ref, 200);
  const pendingId = boundedString(from.pending_id, 80);
  const verifyUrl = boundedString(from.verify_url, 300);
  if (paymentRef) body.payment_ref = paymentRef;
  if (pendingId) body.pending_id = pendingId;
  if (verifyUrl) body.verify_url = verifyUrl;
}

function heldDecision(slot) {
  const body = cloneBody(HELD_BODY);
  copyHandle(body, slot?.outcome?.body);
  if (typeof slot?.authorizationNonce === 'string') body.authorization_nonce = slot.authorizationNonce;
  if (typeof slot?.network === 'string') body.network = slot.network;
  return paidDecision(409, body);
}

function handleDecision(slot) {
  const stored = slot?.outcome?.body;
  const pendingId = boundedString(stored?.pending_id, 80);
  const verifyUrl = boundedString(stored?.verify_url, 300);
  const paymentRef = boundedString(stored?.payment_ref, 200);
  const body = {
    error: {
      message: PAID_HANDLE_MESSAGE,
      type: 'payment_outcome_held',
      code: 'payment_outcome_held',
    },
    code: 'payment_outcome_held',
    retryable: false,
    paid: true,
    message: PAID_HANDLE_MESSAGE,
  };
  if (pendingId) body.pending_id = pendingId;
  if (verifyUrl) body.verify_url = verifyUrl;
  if (paymentRef) body.payment_ref = paymentRef;
  const live = paymentRef ? liveWord(paymentRef) : null;
  if (live) body.state = live;
  if (typeof slot?.authorizationNonce === 'string') body.authorization_nonce = slot.authorizationNonce;
  if (typeof slot?.network === 'string') body.network = slot.network;
  return paidDecision(409, body);
}

function decisionFor(slot, digest) {
  if (digest !== slot.digest) return paidDecision(409, CONFLICT_BODY);
  const now = clock();
  const outcome = slot.outcome;
  if (outcome && outcome.kind === 'handle') return handleDecision(slot);
  if (outcome && outcome.body) {
    const age = now - Number(outcome.at);
    const code = codeOf(outcome.body);
    if (HOLD_CODES.has(code) || age <= limits.ttlMs) {
      const body = cloneBody(outcome.body);
      if (HOLD_CODES.has(code)) applyLiveWord(body, outcome.status);
      return paidDecision(Number(outcome.status) || 409, body, outcome.retryAfter ?? null);
    }
  }
  return heldDecision(slot);
}

/**
 * Stored result, a fingerprint conflict, or a fail-closed payment_outcome_held.
 * Null when this call should settle as usual.
 */
export function replayPaidIdempotency(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return null;
  if (journalCorrupt) return paidDecision(503, UNAVAILABLE_BODY);
  sweep(clock());
  const slot = slots.get(ctx.id);
  if (!slot || slot.payer !== ctx.payer) return null;
  return decisionFor(slot, ctx.digest);
}

/**
 * Write the slot before /settle. A slot that is already here is the answer
 * and the caller must not settle. Null means settle. A journal that cannot
 * be written, or a corrupt journal, refuses the settle.
 */
export function beginPaidIdempotency(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return null;
  if (journalCorrupt) return paidDecision(503, UNAVAILABLE_BODY);
  const now = clock();
  sweep(now);
  const slot = slots.get(ctx.id);
  if (slot) {
    if (slot.payer !== ctx.payer) return null;
    return decisionFor(slot, ctx.digest);
  }
  const blocked = roomFor(ctx.payer);
  if (blocked) return paidDecision(503, capBody(blocked));
  const facts = paymentFacts(req);
  slots.set(ctx.id, {
    payer: ctx.payer,
    digest: ctx.digest,
    begunAt: now,
    outcome: null,
    stamp: stampRequest(req),
    authorizationNonce: facts.authorizationNonce,
    network: facts.network,
  });
  if (!persist()) {
    slots.delete(ctx.id);
    return paidDecision(503, UNAVAILABLE_BODY);
  }
  return null;
}

/**
 * A stored handle stays. A 200 that goes out without keepSlot must not
 * delete it, or a new authorization could settle twice.
 */
export function forgetPaidHandle(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return false;
  const slot = slots.get(ctx.id);
  if (!slot || slot.outcome?.kind !== 'handle') return false;
  if (!slot.stamp || slot.stamp !== requestStamp(req)) return false;
  if (slot.outcome.kind === 'handle') return false;
  slots.delete(ctx.id);
  persist();
  return true;
}

/** Drop a slot whose outcome was never recorded. A recorded failure stays. */
export function abortUnfinishedPaidIdempotency(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return false;
  const slot = slots.get(ctx.id);
  if (!slot || slot.outcome) return false;
  if (!slot.stamp || slot.stamp !== requestStamp(req)) return false;
  slots.delete(ctx.id);
  persist();
  return true;
}

/**
 * Fill the slot beginPaidIdempotency created for this request. Does not
 * create a slot, and ignores a request that does not carry this slot's
 * stamp, so a pre-verify refusal cannot fill the cap or overwrite an
 * in-flight payer.
 */
export function rememberPaidFailure(req, failure) {
  ensureLoaded();
  if (journalCorrupt) return false;
  const ctx = contextOf(req);
  const body = failure?.body;
  if (!ctx || !storesPaidOutcome(body, failure?.status)) return false;
  if (skipOutcome) return false;
  let encoded;
  try {
    encoded = JSON.stringify(body);
  } catch {
    return false;
  }
  if (Buffer.byteLength(encoded) > limits.maxBodyBytes) {
    try { encoded = JSON.stringify(compactBody(body)); } catch { return false; }
    if (Buffer.byteLength(encoded) > limits.maxBodyBytes) return false;
  }
  const now = clock();
  sweep(now);
  const prev = slots.get(ctx.id);
  if (!prev || prev.outcome || prev.digest !== ctx.digest || prev.payer !== ctx.payer) return false;
  if (!prev.stamp || prev.stamp !== requestStamp(req)) return false;
  const retryAfter = Number.isInteger(failure.retryAfter) ? failure.retryAfter : null;
  prev.outcome = {
    status: Number(failure.status) || 409,
    body: JSON.parse(encoded),
    retryAfter,
    at: now,
  };
  persist();
  return true;
}

/**
 * Three-field handle on the slot begin created. The object is built from
 * the three checked fields. A failed persist leaves the slot outcome-null.
 */
export function rememberPaidHandle(req, handle) {
  ensureLoaded();
  if (journalCorrupt) return false;
  const ctx = contextOf(req);
  if (!ctx) return false;
  const pendingId = boundedString(handle?.pending_id, 80);
  const verifyUrl = boundedString(handle?.verify_url, 300);
  const paymentRef = boundedString(handle?.payment_ref, 200);
  if (!pendingId || !verifyUrl || !paymentRef) return false;
  if (!/^[0-9a-f]{32}$/.test(pendingId)) return false;
  const body = { pending_id: pendingId, verify_url: verifyUrl, payment_ref: paymentRef };
  if (Object.keys(body).length !== 3) return false;
  const prev = slots.get(ctx.id);
  if (!prev || prev.outcome || prev.digest !== ctx.digest || prev.payer !== ctx.payer) return false;
  if (!prev.stamp || prev.stamp !== requestStamp(req)) return false;
  prev.outcome = {
    status: 409,
    kind: 'handle',
    body,
    retryAfter: null,
    at: clock(),
  };
  if (failHandlePersist) {
    failHandlePersist = false;
    prev.outcome = null;
    return false;
  }
  if (!persist()) {
    prev.outcome = null;
    return false;
  }
  return true;
}

/** x-should-retry: false on a stored after-payment result, and remember it. */
export function guardPaidFailure(req, res, failure) {
  if (!storesPaidOutcome(failure?.body)) return;
  if (res && typeof res.set === 'function') res.set('x-should-retry', 'false');
  if (req) rememberPaidFailure(req, failure);
}

export function resetPaidIdempotencyForTests() {
  slots.clear();
  clock = () => Date.now();
  skipOutcome = false;
  loaded = false;
  journalCorrupt = false;
  limits = defaultLimits();
  failPersistCount = 0;
  skipPersistCount = 0;
  failHandlePersist = false;
  const file = journalFile();
  if (!file) return;
  const dir = path.dirname(file);
  for (const name of corruptNames(file)) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* test cleanup */ }
  }
  if (fs.existsSync(file)) {
    try { fs.unlinkSync(file); } catch { /* test cleanup */ }
  }
}

export function setPaidIdempotencyClockForTests(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

export function setSkipPaidOutcomeForTests(on) {
  skipOutcome = !!on;
}

export function failNextPaidPersistsForTests(count = 1) {
  if (!testSwitchesOn()) return;
  failPersistCount = count;
}

/** Let the next persists succeed, then failNextPaidPersistsForTests applies. */
export function skipNextPaidPersistsForTests(count = 1) {
  if (!testSwitchesOn()) return;
  skipPersistCount = count;
}

/** True when this request opened an idempotency slot that must hold a handle. */
export function paidIdempotencyArmed(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return false;
  return slots.has(ctx.id);
}

/** True when this request's slot holds a pending-statement handle. */
export function paidHandleStored(req) {
  ensureLoaded();
  const ctx = contextOf(req);
  if (!ctx) return false;
  const slot = slots.get(ctx.id);
  return slot?.outcome?.kind === 'handle';
}

export function failNextHandlePersistForTests() {
  if (!testSwitchesOn()) return;
  failHandlePersist = true;
}

export function setPaidIdempotencyLimitsForTests(next = null) {
  limits = next ? { ...defaultLimits(), ...next } : defaultLimits();
}

/** Drop the in-memory copy and read the journal, as a process restart would. */
export function reloadPaidIdempotencyForTests() {
  slots.clear();
  loaded = false;
  journalCorrupt = false;
  ensureLoaded();
}

export function paidIdempotencySlotsForTests() {
  return [...slots.entries()].map(([id, slot]) => ({
    id,
    payer: slot.payer,
    digest: slot.digest,
    begunAt: slot.begunAt,
    status: slot.outcome?.status ?? null,
    code: codeOf(slot.outcome?.body),
  }));
}
