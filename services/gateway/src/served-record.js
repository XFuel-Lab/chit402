/**
 * Served record. A salted commitment to the response body Chit assembled.
 * Pure functions. No network, no disk, no environment reads.
 *
 * The binding id for a house line is `${chainId}:${txHash}:${localLogIndex}`
 * (decimal chain id, 64 lowercase hex, no 0x, then the transfer's index in
 * that receipt). A verifier reads `payment.chain_id`, `payment.tx_hash`, and
 * `payment.local_log_index` on the signed statement, and the same three
 * fields on the line. The digest uses the index on the line that was booked.
 * A legacy receipt has no local log index, so it keeps `payment.ref`.
 */

import { createHash, randomBytes } from 'node:crypto';

export const SERVED_FORM = 'chit402-served-body-v1';
export const SERVED_PROFILE = 'openai-chat-v1';
export const SERVED_DOMAIN = 'chit402-served/v1';
export const SERVED_HEADER = 'X-Chit-Served-Salt';
export const SERVED_NOT_BUILT = 'served_not_built';
export const SERVED_CONTENT_MAX = 1048576;

const HEX64 = /^[0-9a-f]{64}$/;

function notBuilt() {
  const err = new Error(SERVED_NOT_BUILT);
  err.code = SERVED_NOT_BUILT;
  return err;
}

function wellFormed(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

function utf16Compare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** RFC 8785 bytes, or null when the value is not a served body. */
export function rfc8785Bytes(value) {
  const text = rfcValue(value);
  if (typeof text !== 'string') return null;
  return Buffer.from(text, 'utf8');
}

function rfcValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) return null;
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (type === 'string') {
    if (!wellFormed(value)) return null;
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i += 1) {
      const child = value[i] === undefined ? 'null' : rfcValue(value[i]);
      if (typeof child !== 'string') return null;
      parts.push(child);
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort(utf16Compare);
    const parts = [];
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (value[key] === undefined) continue;
      if (!wellFormed(key)) return null;
      const child = rfcValue(value[key]);
      if (typeof child !== 'string') return null;
      parts.push(`${JSON.stringify(key)}:${child}`);
    }
    return `{${parts.join(',')}}`;
  }
  return null;
}

/**
 * House binding id. Decimal chain id, colon, 64 lowercase hex of the tx
 * hash, colon, local log index. The index is the one on the booked line.
 * @param {number|string|bigint|null} chainId
 * @param {string|null} txHash
 * @param {number|null} localLogIndex
 * @returns {string|null}
 */
export function houseBindingId(chainId, txHash, localLogIndex) {
  let chain = null;
  if (typeof chainId === 'bigint') {
    if (chainId < 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    chain = Number(chainId);
  } else if (typeof chainId === 'number') {
    if (!Number.isSafeInteger(chainId) || chainId < 0) return null;
    chain = chainId;
  } else if (typeof chainId === 'string' && /^[0-9]+$/.test(chainId)) {
    const n = Number(chainId);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    chain = n;
  }
  if (chain == null) return null;
  const raw = String(txHash || '').toLowerCase().split(':').pop().replace(/^0x/, '');
  if (!HEX64.test(raw || '')) return null;
  if (!Number.isSafeInteger(localLogIndex) || localLogIndex < 0) return null;
  return `${chain}:${raw}:${localLogIndex}`;
}

/**
 * SHA-256 over the served preimage. salt is 32 bytes. bindingId is UTF-8,
 * at most 255 bytes. canonical is the RFC 8785 body.
 * @param {Buffer} salt
 * @param {string} bindingId
 * @param {Buffer} canonical
 * @returns {string|null}
 */
export function digestServed(salt, bindingId, canonical) {
  if (!Buffer.isBuffer(salt) || salt.length !== 32) return null;
  if (typeof bindingId !== 'string' || bindingId.length === 0) return null;
  const id = Buffer.from(bindingId, 'utf8');
  if (id.length === 0 || id.length > 255) return null;
  if (!Buffer.isBuffer(canonical)) return null;
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(canonical.length));
  const hash = createHash('sha256');
  hash.update(Buffer.from(SERVED_DOMAIN, 'ascii'));
  hash.update(Buffer.from([0]));
  hash.update(salt);
  hash.update(Buffer.from([id.length]));
  hash.update(id);
  hash.update(len);
  hash.update(canonical);
  return hash.digest('hex');
}

function asContent(value, toolCalls) {
  if (toolCalls) return value == null || value === '' ? null : value;
  if (value == null) return null;
  return value;
}

/**
 * Canonical body for one assembled choice. Throws served_not_built.
 * @param {{ model: string, content: string|null, toolCalls: object[]|null, finishReason: string }} input
 */
export function canonicalServedBody(input) {
  const model = input && input.model;
  if (typeof model !== 'string' || model.length === 0) throw notBuilt();
  const toolCalls = input.toolCalls == null ? null : input.toolCalls;
  if (toolCalls != null && !Array.isArray(toolCalls)) throw notBuilt();
  const content = asContent(input.content, toolCalls);
  if (content != null && typeof content !== 'string') throw notBuilt();
  if (typeof content === 'string' && content.length > SERVED_CONTENT_MAX) throw notBuilt();
  const finish = typeof input.finishReason === 'string' && input.finishReason.length > 0
    ? input.finishReason
    : (toolCalls ? 'tool_calls' : 'stop');
  const body = {
    profile: SERVED_PROFILE,
    model_served: model,
    choices: [{
      index: 0,
      content,
      tool_calls: toolCalls,
      finish_reason: finish,
    }],
  };
  const bytes = rfc8785Bytes(body);
  if (!bytes) throw notBuilt();
  return bytes;
}

export function servedRecordShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 4) return false;
  if (keys[0] !== 'form' || keys[1] !== 'digest' || keys[2] !== 'served_at' || keys[3] !== 'route') return false;
  if (value.form !== SERVED_FORM) return false;
  if (typeof value.digest !== 'string' || !HEX64.test(value.digest)) return false;
  if (!Number.isSafeInteger(value.served_at) || value.served_at < 0) return false;
  if (typeof value.route !== 'string' || value.route.length === 0 || value.route.length > 300) return false;
  return true;
}

/**
 * Build the record and the salt hex. Throws served_not_built. A CSPRNG
 * failure propagates. The salt is not part of the record.
 * @param {object} input
 * @returns {{ record: { form: string, digest: string, served_at: number, route: string }, salt: string }}
 */
export function buildServedRecord(input) {
  if (!input || typeof input !== 'object') throw notBuilt();
  const route = typeof input.route === 'string' && input.route.length > 0 ? input.route : input.model;
  if (typeof route !== 'string' || route.length === 0) throw notBuilt();
  const bindingId = input.bindingId;
  if (typeof bindingId !== 'string' || bindingId.length === 0) throw notBuilt();
  if (Buffer.byteLength(bindingId, 'utf8') > 255) {
    const err = notBuilt();
    err.limit = 255;
    throw err;
  }
  const canonical = canonicalServedBody({
    model: input.model,
    content: input.content,
    toolCalls: input.toolCalls ?? null,
    finishReason: input.finishReason,
  });
  let salt;
  if (Buffer.isBuffer(input.salt) && input.salt.length === 32) salt = input.salt;
  else if (typeof input.salt === 'string' && HEX64.test(input.salt)) salt = Buffer.from(input.salt, 'hex');
  else salt = randomBytes(32);
  const digest = digestServed(salt, bindingId, canonical);
  if (!digest) throw notBuilt();
  const servedAt = Number.isSafeInteger(input.now) ? input.now : Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(servedAt) || servedAt < 0) throw notBuilt();
  const record = {
    form: SERVED_FORM,
    digest,
    served_at: servedAt,
    route,
  };
  if (!servedRecordShape(record)) throw notBuilt();
  const encoded = JSON.stringify(record);
  if (encoded.includes('VALID')) throw notBuilt();
  return { record, salt: salt.toString('hex') };
}
