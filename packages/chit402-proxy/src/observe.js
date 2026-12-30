import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const REQUEST_DOMAIN = 'chit402.sidecar.request.v1';
export const RESPONSE_DOMAIN = 'chit402.sidecar.response.v1';
export const SCHEMA = 'chit402.sidecar_call.v1';
export const HEX64 = /^[0-9a-f]{64}$/;
export const ID_TEXT = /^[A-Za-z0-9._:-]{1,128}$/;
export const MODEL_TEXT = /^[\x21-\x7e]{1,256}$/;
export const DECIMAL = /^(0|[1-9]\d*)(\.\d{1,18})?$/;
export const CURRENCY = /^[A-Z]{3,8}$/;
export const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export const MAX_DECOMPRESSED = 16 * 1024 * 1024;
export const MAX_SSE_LINE = 1 * 1024 * 1024;
export const MAX_REQUEST_CAPTURE = 8 * 1024 * 1024;
export const MAX_OBSERVE_LAG = 4 * 1024 * 1024;
export const MAX_OBSERVE_MEMORY = 64 * 1024 * 1024;

export const ROW_KEYS = [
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
];

export const REQUIRED_ROW_KEYS = [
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

const TERMINALS = new Set(['done', 'truncated', 'client_abort', 'upstream_error', 'metadata_unavailable']);
const FORBIDDEN = new Set(['messages', 'prompt', 'content', 'choices', 'payment_ref_asserted']);
const USAGE_KEYS = new Set(['prompt_tokens', 'completion_tokens', 'total_tokens', 'source']);
const COST_KEYS = new Set(['amount', 'currency']);

let observeMemory = 0;

export function currentObserveMemory() {
  return observeMemory;
}

export function resetObserveMemory() {
  observeMemory = 0;
}

export function newSalt(randomBytes = crypto.randomBytes) {
  return randomBytes(32);
}

export function createDigest(domain, salt) {
  const hash = crypto.createHash('sha256');
  hash.update(Buffer.from(domain, 'ascii'));
  hash.update(Buffer.from([0x00]));
  hash.update(salt);
  return hash;
}

export function digestHex(domain, salt, body) {
  const hash = createDigest(domain, salt);
  hash.update(body);
  return hash.digest('hex');
}

export function requestDigest(salt, body) {
  return digestHex(REQUEST_DOMAIN, salt, body);
}

export function responseDigest(salt, body) {
  return digestHex(RESPONSE_DOMAIN, salt, body);
}

export function emptyUsage() {
  return {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    source: 'upstream_reported',
  };
}

function tokenOrNull(value) {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 10_000_000) return null;
  return value;
}

export function usageFrom(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return emptyUsage();
  return {
    prompt_tokens: tokenOrNull(obj.prompt_tokens),
    completion_tokens: tokenOrNull(obj.completion_tokens),
    total_tokens: tokenOrNull(obj.total_tokens),
    source: 'upstream_reported',
  };
}

export function decimalFromNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  let text;
  if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
    text = String(value);
  } else {
    text = value.toFixed(18).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  }
  if (text.length > 32 || !DECIMAL.test(text)) return null;
  return text;
}

export function costFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const cost = usage.cost;
  if (typeof cost === 'number') {
    const amount = decimalFromNumber(cost);
    if (!amount) return undefined;
    return { amount, currency: 'USD' };
  }
  if (cost && typeof cost === 'object' && !Array.isArray(cost)) {
    if (typeof cost.amount !== 'string' || cost.amount.length > 32 || !DECIMAL.test(cost.amount)) return undefined;
    if (typeof cost.currency !== 'string' || !CURRENCY.test(cost.currency)) return undefined;
    const extra = Object.keys(cost).filter((key) => !COST_KEYS.has(key));
    if (extra.length) return undefined;
    return { amount: cost.amount, currency: cost.currency };
  }
  return undefined;
}

export function validModel(value) {
  return typeof value === 'string' && MODEL_TEXT.test(value) ? value : null;
}

export function parseContentEncoding(raw) {
  if (raw == null || raw === '') return { kind: 'identity' };
  const text = String(raw).trim();
  if (!text) return { kind: 'identity' };
  if (text.length > 64) return { kind: 'unknown' };
  const parts = text.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (parts.length !== 1) return { kind: 'unknown', value: text };
  const enc = parts[0];
  if (enc === 'identity') return { kind: 'identity', value: text };
  if (enc === 'gzip' || enc === 'deflate' || enc === 'br') return { kind: enc, value: text };
  return { kind: 'unknown', value: text };
}

export function parseContentEncodingHeaders(values) {
  const lines = Array.isArray(values) ? values : (values == null || values === '' ? [] : [values]);
  const parts = [];
  let combined = '';
  for (const raw of lines) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    combined = combined ? `${combined}, ${text}` : text;
    for (const part of text.split(',')) {
      const token = part.trim();
      if (token) parts.push(token);
    }
  }
  if (!parts.length) return { kind: 'identity' };
  if (combined.length > 64) return { kind: 'unknown', value: combined.slice(0, 64) };
  if (parts.length !== 1) return { kind: 'unknown', value: combined };
  return parseContentEncoding(parts[0]);
}

export function createDecompressor(kind) {
  const opts = { maxOutputLength: MAX_DECOMPRESSED + 1 };
  if (kind === 'gzip') return zlib.createGunzip(opts);
  if (kind === 'deflate') return zlib.createInflate(opts);
  if (kind === 'br') return zlib.createBrotliDecompress(opts);
  return null;
}

export function decompressBounded(kind, input, limit = MAX_DECOMPRESSED) {
  if (kind === 'identity') {
    if (input.length > limit) return { ok: false, reason: 'bound' };
    return { ok: true, bytes: Buffer.from(input) };
  }
  const decoder = createDecompressor(kind);
  if (!decoder) return { ok: false, reason: 'unknown' };
  try {
    const out = zlib.inflateSync && kind === 'deflate'
      ? zlib.inflateSync(input, { maxOutputLength: limit })
      : kind === 'gzip'
        ? zlib.gunzipSync(input, { maxOutputLength: limit })
        : zlib.brotliDecompressSync(input, { maxOutputLength: limit });
    if (out.length > limit) return { ok: false, reason: 'bound' };
    return { ok: true, bytes: out };
  } catch {
    return { ok: false, reason: 'corrupt' };
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasForbidden(value, depth = 0) {
  if (depth > 32) return true;
  if (value == null) return false;
  if (Array.isArray(value)) return value.some((item) => hasForbidden(item, depth + 1));
  if (typeof value !== 'object') return false;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN.has(String(key).toLowerCase())) return true;
    if (hasForbidden(child, depth + 1)) return true;
  }
  return false;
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

function parseTime(value) {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return { text: value, ms };
}

export function validateRow(row) {
  if (!isPlainObject(row)) return { ok: false, error: 'invalid_row' };
  if (hasForbidden(row)) return { ok: false, error: 'content_rejected' };
  for (const key of Object.keys(row)) {
    if (!ROW_KEYS.includes(key)) return { ok: false, error: 'unknown_field' };
  }
  for (const key of REQUIRED_ROW_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) return { ok: false, error: 'invalid_row' };
  }
  if (row.schema !== SCHEMA) return { ok: false, error: 'invalid_row' };
  if (typeof row.sidecar_id !== 'string' || !ID_TEXT.test(row.sidecar_id)) return { ok: false, error: 'invalid_row' };
  if (typeof row.call_id !== 'string' || !ID_TEXT.test(row.call_id)) return { ok: false, error: 'invalid_row' };
  if (!Number.isInteger(row.attempt_index) || row.attempt_index < 0 || row.attempt_index > 10_000) {
    return { ok: false, error: 'invalid_row' };
  }
  if (Object.prototype.hasOwnProperty.call(row, 'idempotency_key')) {
    if (row.idempotency_key != null && (typeof row.idempotency_key !== 'string' || !ID_TEXT.test(row.idempotency_key))) {
      return { ok: false, error: 'invalid_row' };
    }
  }
  if (!parseOrigin(row.upstream_origin)) return { ok: false, error: 'invalid_row' };
  if (!parsePath(row.path)) return { ok: false, error: 'invalid_row' };
  if (typeof row.request_digest !== 'string' || !HEX64.test(row.request_digest)) return { ok: false, error: 'invalid_row' };
  if (row.request_digest_salted !== true) return { ok: false, error: 'invalid_row' };
  if (typeof row.requested_model !== 'string' || !MODEL_TEXT.test(row.requested_model)) return { ok: false, error: 'invalid_row' };
  if (row.response_model_reported != null && (typeof row.response_model_reported !== 'string' || !MODEL_TEXT.test(row.response_model_reported))) {
    return { ok: false, error: 'invalid_row' };
  }
  if (typeof row.stream !== 'boolean') return { ok: false, error: 'invalid_row' };
  if (!TERMINALS.has(row.terminal)) return { ok: false, error: 'invalid_row' };
  const unavailable = row.terminal === 'metadata_unavailable';
  if (unavailable) {
    if (Object.prototype.hasOwnProperty.call(row, 'response_bytes_digest')) return { ok: false, error: 'invalid_row' };
    if (Object.prototype.hasOwnProperty.call(row, 'response_bytes_len')) return { ok: false, error: 'invalid_row' };
    if (Object.prototype.hasOwnProperty.call(row, 'response_digest_salted') && row.response_digest_salted !== false) {
      return { ok: false, error: 'invalid_row' };
    }
  } else {
    if (typeof row.response_bytes_digest !== 'string' || !HEX64.test(row.response_bytes_digest)) {
      return { ok: false, error: 'invalid_row' };
    }
    if (!Number.isInteger(row.response_bytes_len) || row.response_bytes_len < 0 || row.response_bytes_len > 100_000_000) {
      return { ok: false, error: 'invalid_row' };
    }
    if (row.response_digest_salted !== true) return { ok: false, error: 'invalid_row' };
  }
  if (!Number.isInteger(row.http_status) || row.http_status < 0 || row.http_status > 599) return { ok: false, error: 'invalid_row' };
  if (row.http_status !== 0 && row.http_status < 100) return { ok: false, error: 'invalid_row' };
  if (row.finish_reason != null && (typeof row.finish_reason !== 'string' || row.finish_reason.length > 128)) {
    return { ok: false, error: 'invalid_row' };
  }
  if (!isPlainObject(row.usage_reported)) return { ok: false, error: 'invalid_row' };
  for (const key of Object.keys(row.usage_reported)) {
    if (!USAGE_KEYS.has(key)) return { ok: false, error: 'unknown_field' };
  }
  for (const key of USAGE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(row.usage_reported, key)) return { ok: false, error: 'invalid_row' };
  }
  if (row.usage_reported.source !== 'upstream_reported') return { ok: false, error: 'invalid_row' };
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    const n = row.usage_reported[key];
    if (n == null) continue;
    if (!Number.isInteger(n) || n < 0 || n > 10_000_000) return { ok: false, error: 'invalid_row' };
  }
  if (Object.prototype.hasOwnProperty.call(row, 'cost_reported') && row.cost_reported != null) {
    const cost = row.cost_reported;
    if (!isPlainObject(cost)) return { ok: false, error: 'invalid_row' };
    for (const key of Object.keys(cost)) {
      if (!COST_KEYS.has(key)) return { ok: false, error: 'unknown_field' };
    }
    if (typeof cost.amount !== 'string' || cost.amount.length > 32 || !DECIMAL.test(cost.amount)) {
      return { ok: false, error: 'invalid_row' };
    }
    if (typeof cost.currency !== 'string' || !CURRENCY.test(cost.currency)) return { ok: false, error: 'invalid_row' };
  }
  if (row.upstream_gen_id != null && (typeof row.upstream_gen_id !== 'string' || row.upstream_gen_id.length < 1 || row.upstream_gen_id.length > 256)) {
    return { ok: false, error: 'invalid_row' };
  }
  const started = parseTime(row.started_at);
  const finished = parseTime(row.finished_at);
  if (!started || !finished) return { ok: false, error: 'invalid_row' };
  if (finished.ms < started.ms) return { ok: false, error: 'invalid_row' };
  if (Object.prototype.hasOwnProperty.call(row, 'content_encoding')) {
    if (row.content_encoding != null && (typeof row.content_encoding !== 'string' || row.content_encoding.length < 1 || row.content_encoding.length > 64)) {
      return { ok: false, error: 'invalid_row' };
    }
  }
  return { ok: true };
}

export function rowContainsSecret(row, secrets) {
  const needles = secrets.filter((item) => typeof item === 'string' && item.length > 0);
  const walk = (value) => {
    if (typeof value === 'string') return needles.some((secret) => value.includes(secret));
    if (Array.isArray(value)) return value.some(walk);
    if (value && typeof value === 'object') return Object.values(value).some(walk);
    return false;
  };
  return walk(row);
}

export function buildUploadRow(fields) {
  const row = {
    schema: SCHEMA,
    sidecar_id: fields.sidecar_id,
    call_id: fields.call_id,
    attempt_index: fields.attempt_index,
    upstream_origin: fields.upstream_origin,
    path: fields.path,
    request_digest: fields.request_digest,
    request_digest_salted: true,
    requested_model: fields.requested_model,
    response_model_reported: fields.response_model_reported ?? null,
    stream: fields.stream === true,
    terminal: fields.terminal,
    http_status: fields.http_status,
    finish_reason: fields.finish_reason ?? null,
    usage_reported: fields.usage_reported || emptyUsage(),
    upstream_gen_id: fields.upstream_gen_id ?? null,
    started_at: fields.started_at,
    finished_at: fields.finished_at,
  };
  if (fields.idempotency_key) row.idempotency_key = fields.idempotency_key;
  if (fields.terminal === 'metadata_unavailable') {
    row.response_digest_salted = false;
  } else {
    row.response_bytes_digest = fields.response_bytes_digest;
    row.response_bytes_len = fields.response_bytes_len;
    row.response_digest_salted = true;
  }
  if (fields.cost_reported) row.cost_reported = fields.cost_reported;
  if (fields.content_encoding) row.content_encoding = fields.content_encoding;
  return row;
}

export function readRequestMeta(bytes, encodingKind) {
  let body = bytes;
  if (encodingKind && encodingKind !== 'identity') {
    const decoded = decompressBounded(encodingKind, bytes, MAX_REQUEST_CAPTURE);
    if (!decoded.ok) return { ok: false };
    body = decoded.bytes;
  }
  if (body.length > MAX_REQUEST_CAPTURE) return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  const model = validModel(parsed.model);
  if (!model) return { ok: false };
  return { ok: true, model, stream: parsed.stream === true };
}

function firstFinishReason(choices) {
  if (!Array.isArray(choices)) return null;
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      return choice.finish_reason.length > 128 ? null : choice.finish_reason;
    }
  }
  return null;
}

export function extractResponseMeta(parsed) {
  const meta = {
    model: null,
    id: null,
    finish_reason: null,
    usage: null,
    cost: undefined,
  };
  if (!parsed || typeof parsed !== 'object') return meta;
  const model = validModel(parsed.model);
  if (model) meta.model = model;
  if (typeof parsed.id === 'string' && parsed.id.length >= 1 && parsed.id.length <= 256) meta.id = parsed.id;
  const finish = firstFinishReason(parsed.choices);
  if (finish) meta.finish_reason = finish;
  if (parsed.usage && typeof parsed.usage === 'object') {
    meta.usage = parsed.usage;
    meta.cost = costFromUsage(parsed.usage);
  }
  return meta;
}

export function mergeMeta(current, next) {
  return {
    model: next.model || current.model,
    id: next.id || current.id,
    finish_reason: current.finish_reason || next.finish_reason,
    usage: next.usage || current.usage,
    cost: next.cost !== undefined ? next.cost : current.cost,
  };
}

export class SseParser {
  constructor() {
    this.decoder = new TextDecoder('utf-8', { fatal: false });
    this.buf = Buffer.alloc(0);
    this.dataLines = [];
    this.lineOverflow = false;
    this.done = false;
    this.meta = { model: null, id: null, finish_reason: null, usage: null, cost: undefined };
    this.bytesSeen = 0;
    this.consumed = 0;
    this.doneAt = null;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.bytesSeen += buf.length;
    if (this.doneAt != null) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, buf]) : buf;
    this.consumeLines(false);
  }

  end() {
    this.consumeLines(true);
    if (this.dataLines.length) this.dispatch();
  }

  consumeLines(flush) {
    while (true) {
      let idx = -1;
      let sep = 1;
      for (let i = 0; i < this.buf.length; i += 1) {
        const b = this.buf[i];
        if (b === 0x0a) {
          idx = i;
          sep = 1;
          break;
        }
        if (b === 0x0d) {
          idx = i;
          sep = this.buf[i + 1] === 0x0a ? 2 : 1;
          if (sep === 1 && i === this.buf.length - 1 && !flush) return;
          break;
        }
      }
      if (idx < 0) {
        if (this.buf.length > MAX_SSE_LINE) {
          this.lineOverflow = true;
          this.consumed += this.buf.length;
          this.buf = Buffer.alloc(0);
        }
        if (flush && this.buf.length) {
          const line = this.lineOverflow ? '' : this.decoder.decode(this.buf);
          this.consumed += this.buf.length;
          this.buf = Buffer.alloc(0);
          this.lineOverflow = false;
          this.handleLine(line);
        }
        return;
      }
      const lineBuf = this.buf.subarray(0, idx);
      const lineLen = idx + sep;
      this.buf = this.buf.subarray(lineLen);
      this.consumed += lineLen;
      if (this.lineOverflow || lineBuf.length > MAX_SSE_LINE) {
        this.lineOverflow = false;
        continue;
      }
      this.handleLine(this.decoder.decode(lineBuf));
    }
  }

  handleLine(line) {
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      this.dataLines.push(value);
    }
  }

  dispatch() {
    if (!this.dataLines.length) return;
    const data = this.dataLines.join('\n');
    this.dataLines = [];
    if (data === '[DONE]') {
      this.done = true;
      this.doneAt = this.consumed;
      return;
    }
    try {
      const parsed = JSON.parse(data);
      this.meta = mergeMeta(this.meta, extractResponseMeta(parsed));
    } catch {
      /* ignore non-json events */
    }
  }
}

export class ResponseObserver {
  constructor({ encoding, streamHint, reserve }) {
    this.encoding = encoding;
    this.streamHint = streamHint;
    this.unavailable = false;
    this.reason = null;
    this.compressedQueue = 0;
    this.decompressedLen = 0;
    this.hash = null;
    this.salt = null;
    this.copy = [];
    this.copyLen = 0;
    this.sse = new SseParser();
    this.contentType = '';
    this.decoder = null;
    this.ended = false;
    this.reserved = 0;
    this.reserve = reserve;
    this.digestEnd = null;
    this.hasherSnapshot = null;
    this.prefixHash = null;
    this.prefixLen = 0;
  }

  start(salt) {
    this.salt = salt;
    this.hash = createDigest(RESPONSE_DOMAIN, salt);
    this.prefixHash = createDigest(RESPONSE_DOMAIN, salt);
    this.prefixLen = 0;
    if (this.encoding.kind === 'identity') {
      this.decoder = null;
    } else if (this.encoding.kind === 'unknown') {
      this.fail('unknown_encoding');
    } else {
      this.decoder = createDecompressor(this.encoding.kind);
      if (!this.decoder) this.fail('unknown_encoding');
      else {
        this.decoder.on('data', (chunk) => this.onDecoded(chunk));
        this.decoder.on('error', () => this.fail('corrupt'));
      }
    }
  }

  fail(reason) {
    if (this.unavailable) return;
    this.unavailable = true;
    this.reason = reason;
    this.copy = [];
    this.copyLen = 0;
    if (this.decoder) {
      try { this.decoder.destroy(); } catch { /* ignore */ }
    }
  }

  setContentType(value) {
    this.contentType = String(value || '');
  }

  pushCompressed(chunk) {
    if (this.unavailable || this.ended) return;
    this.compressedQueue += chunk.length;
    if (this.compressedQueue > MAX_OBSERVE_LAG) {
      this.fail('lag');
      return;
    }
    if (!this.reserve(chunk.length)) {
      this.fail('memory');
      return;
    }
    this.reserved += chunk.length;
    try {
      if (this.encoding.kind === 'identity') this.onDecoded(chunk);
      else if (this.decoder) this.decoder.write(chunk);
    } catch {
      this.fail('corrupt');
    } finally {
      this.compressedQueue = Math.max(0, this.compressedQueue - chunk.length);
    }
  }

  onDecoded(chunk) {
    if (this.unavailable) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.decompressedLen + buf.length > MAX_DECOMPRESSED) {
      this.fail('bound');
      return;
    }
    this.hash.update(buf);
    this.decompressedLen += buf.length;
    const sse = this.contentType.toLowerCase().includes('text/event-stream');
    if (sse) {
      this.sse.push(buf);
      if (this.digestEnd == null) {
        if (!this.sse.done) {
          this.prefixHash.update(buf);
          this.prefixLen += buf.length;
        } else {
          const endAt = this.sse.doneAt != null ? this.sse.doneAt : this.decompressedLen;
          const need = Math.max(0, endAt - this.prefixLen);
          if (need > 0) this.prefixHash.update(buf.subarray(0, Math.min(need, buf.length)));
          this.prefixLen = endAt;
          this.digestEnd = endAt;
          this.hasherSnapshot = this.prefixHash;
        }
      }
    } else if (this.copyLen + buf.length <= MAX_DECOMPRESSED) {
      this.copy.push(buf);
      this.copyLen += buf.length;
    }
  }

  async finish() {
    if (this.ended) return this.result();
    this.ended = true;
    if (this.decoder && !this.unavailable) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        this.decoder.on('end', done);
        this.decoder.on('close', done);
        this.decoder.on('error', () => {
          this.fail('corrupt');
          done();
        });
        if (this.unavailable) {
          done();
          return;
        }
        this.decoder.end();
      });
    } else if (this.decoder && this.unavailable) {
      try { this.decoder.destroy(); } catch { /* ignore */ }
    }
    if (!this.unavailable) {
      const sse = this.contentType.toLowerCase().includes('text/event-stream');
      if (sse) {
        this.sse.end();
        if (this.sse.done && this.digestEnd == null && this.prefixHash) {
          this.digestEnd = this.sse.doneAt != null ? this.sse.doneAt : this.decompressedLen;
          this.hasherSnapshot = this.prefixHash;
        }
      }
    }
    this.release();
    return this.result();
  }

  release() {
    if (this.reserved) {
      observeMemory = Math.max(0, observeMemory - this.reserved);
      this.reserved = 0;
    }
  }

  result() {
    const sse = this.contentType.toLowerCase().includes('text/event-stream');
    let digest = null;
    let length = this.decompressedLen;
    if (!this.unavailable && this.hash) {
      if (sse && this.sse.done && this.hasherSnapshot) {
        digest = this.hasherSnapshot.digest('hex');
        length = this.digestEnd != null ? this.digestEnd : this.decompressedLen;
      } else {
        digest = this.hash.digest('hex');
      }
    }
    let meta = { model: null, id: null, finish_reason: null, usage: null, cost: undefined };
    let parsedOk = false;
    if (!this.unavailable) {
      if (sse) {
        meta = this.sse.meta;
        parsedOk = true;
      } else {
        try {
          const parsed = JSON.parse(Buffer.concat(this.copy).toString('utf8') || 'null');
          meta = extractResponseMeta(parsed);
          parsedOk = true;
        } catch {
          parsedOk = false;
        }
      }
    }
    return {
      unavailable: this.unavailable,
      digest,
      length,
      meta,
      parsedOk,
      sse,
      sawDone: this.sse.done,
      finishReason: meta.finish_reason,
    };
  }
}

export function reserveObserve(bytes) {
  if (observeMemory + bytes > MAX_OBSERVE_MEMORY) return false;
  observeMemory += bytes;
  return true;
}
