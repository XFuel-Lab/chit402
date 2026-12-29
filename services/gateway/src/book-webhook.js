import crypto from 'crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import logger from './logger.js';
import { deriveEvidence, BOOK_EVIDENCE, entryVisibleOnBook } from './usage-settled.js';
import { buildVerifyUrl, explorerUrlForRef } from './receipt.js';
import { testSwitchesOn } from './test-switch.js';
import { persistFailed } from './persist-error.js';
import { unlinkStaleAtomicTemps, writeAtomicJsonFile } from './atomic-json-file.js';

/** Signed envelope schema for treasury desk push. */
export const BOOK_WEBHOOK_SCHEMA = 'chit402.book_webhook.v1';

/** Book row events integrators can subscribe to. */
export const BOOK_WEBHOOK_EVENTS = Object.freeze({
  SETTLE: 'settle',
  INFLOW: 'inflow',
  POLICY_BLOCKED: 'policy_blocked',
  COLLECTED: 'collected',
});

const VALID_EVENTS = new Set(Object.values(BOOK_WEBHOOK_EVENTS));

function rejectWebhookRow() {
  throw persistFailed(new Error('bad webhook row'), 'book-webhook: load failed');
}

/**
 * Rebuild one stored row or refuse the file. Events stay in file order.
 * Tightening validateWebhookUrl would make boot refuse rows already stored.
 */
function validateStoredWebhook(key, row) {
  const id = Number(key);
  if (!Number.isInteger(id) || id < 1 || String(id) !== key) rejectWebhookRow();
  if (!row || typeof row !== 'object' || Array.isArray(row) || row.agent_id !== id) rejectWebhookRow();
  if (typeof row.url !== 'string') rejectWebhookRow();
  try {
    validateStoredWebhookUrl(row.url);
  } catch {
    rejectWebhookRow();
  }
  if (typeof row.secret !== 'string' || row.secret.length < 1) rejectWebhookRow();
  if (!Array.isArray(row.events)) rejectWebhookRow();
  const events = new Set();
  for (const event of row.events) {
    if (!VALID_EVENTS.has(event) || events.has(event)) rejectWebhookRow();
    events.add(event);
  }
  if (typeof row.enabled !== 'boolean') rejectWebhookRow();
  if (!Number.isInteger(row.createdAt) || !Number.isInteger(row.updatedAt)) rejectWebhookRow();
  if (!Number.isInteger(row.deliveries) || row.deliveries < 0) rejectWebhookRow();
  if (!Number.isInteger(row.failures) || row.failures < 0) rejectWebhookRow();
  if (!(row.lastStatus === null || Number.isInteger(row.lastStatus))) rejectWebhookRow();
  if (!(row.lastError === null || typeof row.lastError === 'string')) rejectWebhookRow();
  return {
    agent_id: id,
    url: row.url,
    secret: row.secret,
    events,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deliveries: row.deliveries,
    failures: row.failures,
    lastStatus: row.lastStatus,
    lastError: row.lastError,
  };
}

/**
 * Per-agent webhook registry.
 * One webhook URL per agent_id — treasury desk endpoint registered via possession session.
 * When persist is on, the map is book-webhooks.json in the agents dir.
 */
export class BookWebhookRegistry {
  /**
   * @param {{ dir?: string|null, persist?: boolean, fs?: typeof import('node:fs') }} [opts]
   */
  constructor({ dir = null, persist = false, fs: fsImpl = fs } = {}) {
    this.dir = persist && dir ? String(dir) : null;
    this.persist = !!this.dir;
    this._fs = fsImpl;
    /** @type {Map<number, object>} */
    this._hooks = new Map();
    if (this.persist) {
      try {
        this._fs.mkdirSync(this.dir, { recursive: true });
        unlinkStaleAtomicTemps(this.dir, this._fs);
        this._load();
      } catch (err) {
        throw err?.code === 'persist_failed' ? err : persistFailed(err, 'book-webhook: mkdir failed');
      }
    }
  }

  _file() {
    return path.join(this.dir, 'book-webhooks.json');
  }

  _load() {
    let raw;
    try {
      raw = this._fs.readFileSync(this._file(), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw persistFailed(err, 'book-webhook: load failed');
    }
    let snap;
    try {
      snap = JSON.parse(raw);
    } catch (err) {
      throw persistFailed(err, 'book-webhook: load failed');
    }
    if (!snap || typeof snap !== 'object' || Array.isArray(snap) || snap.version !== 1) {
      throw persistFailed(new Error('book-webhook shape'), 'book-webhook: load failed');
    }
    const webhooks = snap.webhooks;
    if (!webhooks || typeof webhooks !== 'object' || Array.isArray(webhooks)) {
      throw persistFailed(new Error('webhooks map missing'), 'book-webhook: load failed');
    }
    for (const [key, row] of Object.entries(webhooks)) {
      const hook = validateStoredWebhook(key, row);
      this._hooks.set(hook.agent_id, hook);
    }
  }

  _save() {
    if (!this.persist) return;
    const webhooks = {};
    for (const [key, hook] of this._hooks) {
      webhooks[String(key)] = {
        agent_id: hook.agent_id,
        url: hook.url,
        secret: hook.secret,
        events: [...hook.events],
        enabled: hook.enabled !== false,
        createdAt: hook.createdAt,
        updatedAt: hook.updatedAt,
        deliveries: hook.deliveries,
        failures: hook.failures,
        lastStatus: hook.lastStatus ?? null,
        lastError: hook.lastError ?? null,
      };
    }
    writeAtomicJsonFile(this._file(), JSON.stringify({ version: 1, webhooks }), {
      fs: this._fs,
      label: 'book-webhook: save failed',
    });
  }

  /**
   * @param {number|string} agentId
   * @param {{ url: string, secret?: string|null, events?: string[]|null }} input
   * @returns {{ config: object, secret_once?: string }}
   */
  upsert(agentId, { url, secret, events }) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) {
      throw new Error('invalid agent_id');
    }
    validateWebhookUrl(url);

    const normalizedEvents = normalizeBookWebhookEvents(events);
    const existing = this._hooks.get(id);
    const now = Date.now();
    let generatedSecret = null;
    let hookSecret = secret != null && String(secret).trim() !== ''
      ? String(secret)
      : (existing?.secret || null);
    if (!hookSecret) {
      hookSecret = crypto.randomBytes(32).toString('hex');
      generatedSecret = hookSecret;
    }

    const hook = {
      agent_id: id,
      url,
      secret: hookSecret,
      events: normalizedEvents,
      enabled: true,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      deliveries: existing?.deliveries || 0,
      failures: existing?.failures || 0,
      lastStatus: existing?.lastStatus || null,
      lastError: existing?.lastError || null,
    };
    const had = this._hooks.has(id);
    const prior = had ? this._hooks.get(id) : undefined;
    this._hooks.set(id, hook);
    try {
      this._save(); // upsert persist
    } catch (err) {
      if (had) this._hooks.set(id, prior);
      else this._hooks.delete(id);
      logger.warn({ agent_id: id, code: 'book_webhook_save_failed' }, 'book webhook save failed');
      throw err;
    }
    const out = { config: publicBookWebhookConfig(hook) };
    if (generatedSecret) out.secret_once = generatedSecret;
    return out;
  }

  /** @returns {object|null} internal hook (includes secret) */
  get(agentId) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) return null;
    return this._hooks.get(id) || null;
  }

  /** @returns {object|null} redacted public config */
  getPublic(agentId) {
    const hook = this.get(agentId);
    if (!hook) return null;
    return publicBookWebhookConfig(hook);
  }

  /** @returns {object|null} redacted config that was removed */
  remove(agentId) {
    const id = Number(agentId);
    const hook = this._hooks.get(id);
    if (!hook) return null;
    this._hooks.delete(id);
    try {
      this._save(); // remove persist
    } catch (err) {
      this._hooks.set(id, hook);
      logger.warn({ agent_id: id, code: 'book_webhook_save_failed' }, 'book webhook save failed');
      throw err;
    }
    return publicBookWebhookConfig(hook);
  }

  /**
   * Persist delivery counters for the hook the delivery was scheduled for.
   * A late result for a deleted or replaced hook is ignored.
   * A failed counter write is logged and does not throw.
   * @param {number|string} agentId
   * @param {object} hookRef
   * @param {{ ok?: boolean, status?: number|null, error?: string|null, threw?: boolean }} result
   */
  recordDelivery(agentId, hookRef, result) {
    const id = Number(agentId);
    let current = this._hooks.get(id);
    if (current !== hookRef) return;
    const priorDeliveries = current.deliveries;
    const priorFailures = current.failures;
    const priorStatus = current.lastStatus;
    const priorError = current.lastError;
    if (result?.ok) {
      current.deliveries += 1;
      current.lastStatus = result.status ?? null;
      current.lastError = null;
    } else if (result?.threw) {
      current.failures += 1;
      current.lastError = result.error || null;
    } else {
      current.failures += 1;
      current.lastStatus = result?.status ?? null;
      current.lastError = result?.error || null;
    }
    try {
      this._save(); // counter persist
    } catch {
      current.deliveries = priorDeliveries;
      current.failures = priorFailures;
      current.lastStatus = priorStatus;
      current.lastError = priorError;
      logger.warn({ agent_id: id, code: 'book_webhook_counter_persist_failed' }, 'book webhook counter persist failed');
    }
  }
}

let _registry = null;
export function getBookWebhookRegistry() {
  if (!_registry) _registry = new BookWebhookRegistry();
  return _registry;
}

export function resetBookWebhookRegistry(next = null) {
  _registry = next || null;
}

function parseWebhookUrl(url) {
  if (!url || typeof url !== 'string') {
    throw new Error('url is required');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('url must be a valid absolute URL');
  }
  return parsed;
}

function assertWebhookProtocol(parsed) {
  const isTest = testSwitchesOn();
  if (parsed.protocol === 'http:') {
    if (!isTest) throw new Error('url must use https');
  } else if (parsed.protocol !== 'https:') {
    throw new Error('url must use https');
  }
}

/**
 * Boot-time URL check. Matches the rules that were in force when older
 * rows were stored, so a tighter save/deliver check cannot refuse the file.
 */
export function validateStoredWebhookUrl(url) {
  const parsed = parseWebhookUrl(url);
  assertWebhookProtocol(parsed);
  const host = parsed.hostname.toLowerCase();
  const isTest = testSwitchesOn();
  if (!isTest && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) {
    throw new Error('localhost urls are not allowed');
  }
}

function hostnameOf(parsed) {
  return String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function parseIpv4(ip) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
}

function ipv4Blocked(parts, { allowLoopback = false } = {}) {
  const [a, b] = parts;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return !allowLoopback;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(ip) {
  const raw = String(ip || '').toLowerCase();
  if (!raw.includes(':')) return null;
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (head.some((part) => part.includes('.')) || tail.some((part) => part.includes('.'))) {
    const last = (tail.length ? tail : head).at(-1);
    const v4 = parseIpv4(last);
    if (!v4) return null;
    const mapped = `${v4[0].toString(16)}${v4[1].toString(16).padStart(2, '0')}:${v4[2].toString(16)}${v4[3].toString(16).padStart(2, '0')}`;
    if (tail.length) tail[tail.length - 1] = mapped;
    else head[head.length - 1] = mapped;
    const rebuiltHead = halves[0] && halves[0].includes('.')
      ? halves[0].replace(last, mapped)
      : halves[0];
    const rebuiltTail = halves.length === 2 && halves[1] && halves[1].includes('.')
      ? halves[1].replace(last, mapped)
      : (halves[1] || '');
    return expandIpv6(`${rebuiltHead}${halves.length === 2 ? '::' : ''}${rebuiltTail}`);
  }
  const filled = halves.length === 2
    ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
    : head;
  if (filled.length !== 8) return null;
  const nums = filled.map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    return Number.parseInt(part, 16);
  });
  if (nums.some((part) => part == null)) return null;
  return nums;
}

function ipv4FromMapped(parts) {
  if (!parts) return null;
  const mapped = parts[0] === 0 && parts[1] === 0 && parts[2] === 0 && parts[3] === 0
    && parts[4] === 0 && parts[5] === 0xffff;
  if (!mapped) return null;
  return [
    (parts[6] >> 8) & 0xff,
    parts[6] & 0xff,
    (parts[7] >> 8) & 0xff,
    parts[7] & 0xff,
  ];
}

function ipv6Blocked(ip, { allowLoopback = false } = {}) {
  const parts = expandIpv6(ip);
  if (!parts) return true;
  const mapped = ipv4FromMapped(parts);
  if (mapped) return ipv4Blocked(mapped, { allowLoopback });
  const first = parts[0];
  if (parts.every((part) => part === 0)) return true;
  if (parts.slice(0, 7).every((part) => part === 0) && parts[7] === 1) return !allowLoopback;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0xfd00 && parts[1] === 0x0ec2 && parts[7] === 0x0254) return true;
  return false;
}

/** True when an IP literal is private, loopback, link-local, CGNAT, multicast, unspecified, or metadata. */
export function isBlockedWebhookAddress(address, { allowLoopback = false } = {}) {
  const ip = String(address || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!ip) return true;
  if (net.isIP(ip) === 4) {
    const parts = parseIpv4(ip);
    return !parts || ipv4Blocked(parts, { allowLoopback });
  }
  if (net.isIP(ip) === 6 || ip.includes(':')) {
    return ipv6Blocked(ip, { allowLoopback });
  }
  return false;
}

function hostIsBlockedLiteral(host, { allowLoopback = false } = {}) {
  const name = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!name) return true;
  if (name === 'localhost' || name.endsWith('.localhost')) return !allowLoopback;
  if (net.isIP(name)) return isBlockedWebhookAddress(name, { allowLoopback });
  return false;
}

/** HTTPS only; localhost allowed only in NODE_ENV=test. Save and deliver use this stricter check. */
export function validateWebhookUrl(url) {
  const parsed = parseWebhookUrl(url);
  assertWebhookProtocol(parsed);
  if (parsed.username || parsed.password) {
    throw new Error('url must not include credentials');
  }
  const host = hostnameOf(parsed);
  const allowLoopback = testSwitchesOn();
  if (!allowLoopback && (host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1')) {
    throw new Error('localhost urls are not allowed');
  }
  if (hostIsBlockedLiteral(host, { allowLoopback })) {
    throw new Error('url host is not allowed');
  }
}

export function webhookUrlHost(url) {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

async function resolveWebhookAddresses(hostname, lookup = dns.promises.lookup) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    return [{ address: host, family: net.isIP(host) }];
  }
  const rows = await lookup(host, { all: true });
  const list = Array.isArray(rows) ? rows : [rows];
  return list
    .filter((row) => row && row.address)
    .map((row) => ({ address: row.address, family: row.family || net.isIP(row.address) }));
}

export async function assertWebhookDeliveryTarget(url, { lookup } = {}) {
  validateWebhookUrl(url);
  const parsed = new URL(url);
  const host = hostnameOf(parsed);
  const allowLoopback = testSwitchesOn();
  const addresses = await resolveWebhookAddresses(host, lookup || dns.promises.lookup);
  if (addresses.length === 0) {
    throw new Error('webhook host did not resolve');
  }
  for (const row of addresses) {
    if (isBlockedWebhookAddress(row.address, { allowLoopback })) {
      throw new Error('webhook host resolved to a blocked address');
    }
  }
  return { parsed, address: addresses[0].address, family: addresses[0].family };
}

function postPinnedWebhook(parsed, { address, family, headers, body, timeoutMs = 10000 }) {
  const lib = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: { ...headers, Host: parsed.host },
      servername: parsed.hostname.replace(/^\[|\]$/g, ''),
      lookup: (_hostname, options, callback) => {
        if (options && options.all) {
          callback(null, [{ address, family }]);
          return;
        }
        callback(null, address, family);
      },
    }, (res) => {
      res.resume();
      resolve({ status: res.statusCode || 0, headers: res.headers });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** @param {string[]|undefined|null} events */
export function normalizeBookWebhookEvents(events) {
  if (!events || (Array.isArray(events) && events.length === 0)) {
    return new Set(VALID_EVENTS);
  }
  const list = Array.isArray(events) ? events : [events];
  const out = new Set();
  for (const e of list) {
    if (!VALID_EVENTS.has(e)) {
      throw new Error(`unknown event "${e}"; valid: ${[...VALID_EVENTS].join(', ')}`);
    }
    out.add(e);
  }
  return out;
}

function publicBookWebhookConfig(hook) {
  let urlHost = null;
  let urlPath = null;
  try {
    const u = new URL(hook.url);
    urlHost = u.host;
    urlPath = u.pathname + u.search;
  } catch {
    urlHost = null;
  }
  return {
    agent_id: hook.agent_id,
    enabled: hook.enabled !== false,
    url_host: urlHost,
    url_path: urlPath,
    events: [...hook.events],
    has_secret: !!hook.secret,
    createdAt: hook.createdAt,
    updatedAt: hook.updatedAt,
    deliveries: hook.deliveries,
    failures: hook.failures,
    lastStatus: hook.lastStatus,
    lastError: hook.lastError,
  };
}

/**
 * Map a ledger row to a webhook event name.
 * @param {object} entry
 * @returns {string|null}
 */
export function bookWebhookEventOf(entry) {
  const evidence = deriveEvidence(entry);
  if (evidence === BOOK_EVIDENCE.POLICY_BLOCKED) return BOOK_WEBHOOK_EVENTS.POLICY_BLOCKED;
  if (evidence === BOOK_EVIDENCE.INFLOW_CLAIMED) return BOOK_WEBHOOK_EVENTS.INFLOW;
  if (evidence === BOOK_EVIDENCE.RECORDED_BY_SETTLE
    || evidence === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED) {
    return BOOK_WEBHOOK_EVENTS.SETTLE;
  }
  if (evidence === BOOK_EVIDENCE.COLLECTED) return BOOK_WEBHOOK_EVENTS.COLLECTED;
  return null;
}

/**
 * Build a flat envelope aligned with book export columns (hemei specimen shape).
 * @param {object} entry — ledger row (final state)
 * @param {string} baseUrl
 * @param {{ deliveryId?: string }} [opts]
 */
export function buildBookWebhookEnvelope(entry, baseUrl, { deliveryId = null } = {}) {
  const event = bookWebhookEventOf(entry);
  if (!event) return null;

  const evidence = deriveEvidence(entry);
  const isBlocked = evidence === BOOK_EVIDENCE.POLICY_BLOCKED;
  const hideAmount = evidence === BOOK_EVIDENCE.UNVERIFIED
    || evidence === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED;

  const taskId = entry.task_id;
  const paymentRef = entry.payment_ref ?? null;
  const verifyUrl = buildVerifyUrl(baseUrl, taskId);
  const explorerUrl = explorerUrlForRef(paymentRef) || null;

  const delivery_id = deliveryId || crypto.createHash('sha256')
    .update(`${entry.agent_id}:${taskId}:${event}:${entry.recorded_at || entry.collected_at || ''}`)
    .digest('hex')
    .slice(0, 32);

  const envelope = {
    schema: BOOK_WEBHOOK_SCHEMA,
    delivery_id,
    event,
    agent_id: Number(entry.agent_id),
    task_id: taskId,
    receipt_id: taskId,
    evidence,
    collected_at: entry.collected_at || entry.recorded_at || null,
    hub: entry.hub || null,
    model: entry.model || null,
    amount: hideAmount ? null : (entry.amount ?? null),
    payment_ref: paymentRef,
    rail: entry.rail ?? null,
    bucket: entry.bucket || entry.inflow_claim?.bucket || null,
    payer_wallet: entry.payer || null,
    intent_id: entry.intent_id || null,
    attempt_index: entry.attempt_index ?? null,
    replay_count: entry.replay_events?.length ?? null,
    verify_url: verifyUrl,
    explorer_url: explorerUrl,
    emitted_at: new Date().toISOString(),
  };

  if (isBlocked) {
    envelope.policy_code = entry.policy_code || 'policy_blocked';
    envelope.reason = entry.reason || null;
    envelope.collected = false;
    if (entry.amount_requested != null) envelope.amount_requested = String(entry.amount_requested);
    if (entry.refusal?.refusal_id) {
      envelope.refusal_id = entry.refusal.refusal_id;
      const root = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
      envelope.refusal_verify_url = `${root}/refusal/${encodeURIComponent(entry.refusal.refusal_id)}`;
    }
    if (entry.policy_key) envelope.policy_key = entry.policy_key;
    if (entry.spent_atomic != null) envelope.spent_atomic = String(entry.spent_atomic);
    if (entry.cap_atomic != null) envelope.cap_atomic = String(entry.cap_atomic);
    if (entry.period_start) envelope.period_start = entry.period_start;
  } else if (entry.inflow_claim) {
    envelope.inflow_claim = entry.inflow_claim;
    envelope.collected = entry.collected === true;
  } else if (evidence === BOOK_EVIDENCE.RECORDED_BY_SETTLE) {
    envelope.recorded_by = 'settle';
    envelope.arrival_status = entry.arrival_status || 'pending';
    envelope.collected = false;
  } else {
    envelope.collected = entry.collected === true;
  }

  return envelope;
}

/**
 * POST a signed envelope. Headers: X-Chit-Signature (+ X-XFuel-Signature alias).
 * Resolves DNS, refuses blocked addresses, pins the checked address, and does
 * not follow redirects.
 * @returns {Promise<{ ok: boolean, status: number|null, error?: string }>}
 */
export async function deliverBookWebhook(url, envelope, secret, ref = '', deps = {}) {
  const body = JSON.stringify(envelope);
  const headers = {
    'Content-Type': 'application/json',
    'X-Chit-Event': envelope?.event || '',
    'X-XFuel-Event': envelope?.event || '',
    'X-Chit-Delivery-Id': envelope?.delivery_id || '',
  };

  if (secret) {
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(body);
    const sig = `sha256=${hmac.digest('hex')}`;
    headers['X-Chit-Signature'] = sig;
    headers['X-XFuel-Signature'] = sig;
  }

  const host = webhookUrlHost(url);
  const attempts = 2;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const target = await assertWebhookDeliveryTarget(url, { lookup: deps.lookup });
      const res = await postPinnedWebhook(target.parsed, {
        address: target.address,
        family: target.family,
        headers,
        body,
      });
      if (res.status >= 300 && res.status < 400) {
        lastError = `HTTP ${res.status}`;
        logger.warn({ host, status: res.status, attempt, ref, agentId: envelope?.agent_id }, 'Book webhook redirect refused');
      } else if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status };
      } else {
        lastError = `HTTP ${res.status}`;
        logger.warn({ host, status: res.status, attempt, ref, agentId: envelope?.agent_id }, 'Book webhook non-2xx');
      }
    } catch (err) {
      lastError = err.message?.slice(0, 160) || 'delivery error';
      logger.warn({ host, attempt, ref, err: lastError, agentId: envelope?.agent_id }, 'Book webhook delivery failed');
    }
    if (attempt < attempts) {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  return { ok: false, status: null, error: lastError };
}

/**
 * Fire webhook asynchronously — never blocks the settle path.
 * @param {object} entry
 * @param {{ registry?: BookWebhookRegistry, baseUrl?: string }} deps
 */
export function scheduleBookWebhook(entry, { registry, baseUrl } = {}) {
  if (!entry || entry.agent_id == null) return;
  const reg = registry || getBookWebhookRegistry();
  const hook = reg.get(entry.agent_id);
  if (!hook?.url || hook.enabled === false) return;

  const event = bookWebhookEventOf(entry);
  if (!event || !hook.events.has(event)) return;
  if (!entryVisibleOnBook(entry)) return;

  const url = baseUrl || process.env.PUBLIC_BASE_URL || 'https://api.chit402.com';
  const envelope = buildBookWebhookEnvelope(entry, url);
  if (!envelope) return;

  setImmediate(() => {
    deliverBookWebhook(hook.url, envelope, hook.secret, entry.task_id)
      .then((res) => {
        try {
          reg.recordDelivery(entry.agent_id, hook, res);
        } catch {
          logger.warn({ agent_id: entry.agent_id, code: 'book_webhook_counter_persist_failed' }, 'book webhook counter persist failed');
          return;
        }
        if (res.ok) {
          logger.info({ agentId: entry.agent_id, taskId: entry.task_id, event }, 'Book webhook delivered');
        }
      })
      .catch((err) => {
        try {
          const lastError = err.message?.slice(0, 160) || 'delivery error';
          reg.recordDelivery(entry.agent_id, hook, { ok: false, threw: true, error: lastError });
          logger.warn({ err: lastError, agentId: entry.agent_id, taskId: entry.task_id }, 'Book webhook dispatch error');
        } catch {
          logger.warn({ agent_id: entry.agent_id, code: 'book_webhook_counter_persist_failed' }, 'book webhook counter persist failed');
        }
      });
  });
}

/**
 * Possession-gated register / read / delete for per-agent book webhook.
 * @param {number|string} agentId
 * @param {'GET'|'PUT'|'POST'|'DELETE'} method
 * @param {{ session?: string|null, proof?: string|null }} claim
 * @param {{ url?: string, secret?: string|null, events?: string[] }} body
 * @param {{ verify: Function, registry?: BookWebhookRegistry }} deps
 */
export function manageBookWebhook(agentId, method, claim = {}, body = {}, { verify, registry } = {}) {
  const session = claim.session ? String(claim.session) : null;
  const proof = claim.proof ? String(claim.proof) : null;
  if (!session && !proof) {
    return { status: 401, body: null };
  }

  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) {
    return { status: 403, body: null };
  }
  if (typeof verify !== 'function' || !registry) {
    return { status: 403, body: null };
  }

  const checked = verify({ agentId: id, window: 50, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    return { status: 403, body: null };
  }

  const reg = registry;

  if (method === 'GET') {
    const config = reg.getPublic(id);
    if (!config) {
      return {
        status: 200,
        body: { agent_id: id, webhook: null, supported_events: [...VALID_EVENTS] },
      };
    }
    return {
      status: 200,
      body: { agent_id: id, webhook: config, supported_events: [...VALID_EVENTS] },
    };
  }

  if (method === 'DELETE') {
    const removed = reg.remove(id);
    return {
      status: 200,
      body: {
        agent_id: id,
        status: 'removed',
        webhook: removed,
      },
    };
  }

  if (method === 'PUT' || method === 'POST') {
    const { url, secret, events } = body || {};
    if (!url) {
      return {
        status: 400,
        body: { error: 'invalid_request', message: 'url is required' },
      };
    }
    try {
      const result = reg.upsert(id, { url, secret, events });
      const response = {
        agent_id: id,
        webhook: result.config,
        supported_events: [...VALID_EVENTS],
      };
      if (result.secret_once) {
        response.secret_once = result.secret_once;
      }
      return { status: 200, body: response };
    } catch (err) {
      if (err?.code === 'persist_failed') throw err;
      return {
        status: 400,
        body: { error: 'invalid_webhook', message: err.message },
      };
    }
  }

  return { status: 405, body: { error: 'method_not_allowed' } };
}
