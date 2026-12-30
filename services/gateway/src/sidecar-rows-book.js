/**
 * Possession-gated book projection for reported sidecar rows.
 *
 * Owner book reads only. Exports, MCP, receipts, and public surfaces do not
 * call this. Flag OFF returns the body unchanged and never opens the store.
 * A corrupt or unreadable store fails soft: paid book fields stay, sidecar
 * rows are omitted, and one log line records the error code only.
 */
import { sidecarRowsEnabled } from './x402-flags.js';
import { readSidecarRecords } from './sidecar-rows-store.js';
import { projectBookExport, projectWeeklyBook } from '../../../packages/mcp/shared/book-read.mjs';
import logger from './logger.js';

export const SIDECAR_TRUST_TIER = 'reported_unverified';
export const SIDECAR_ROW_LABEL = 'Recorded by your sidecar (reported)';

const ALLOWED_KEYS = Object.freeze([
  'receipt_id',
  'stored_at',
  'call_id',
  'requested_model',
  'response_model_reported',
  'terminal',
  'http_status',
  'finish_reason',
  'usage_reported',
  'cost_reported',
  'upstream_origin',
  'upstream_gen_id',
  'started_at',
  'finished_at',
  'trust_tier',
  'label',
  'evidence',
]);

const DECIMAL = /^(0|[1-9]\d*)(?:\.(\d{1,18}))?$/;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function tokenOrNull(value) {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return null;
}

function usageProjection(usage) {
  const src = isPlainObject(usage) ? usage : {};
  return {
    prompt_tokens: Object.prototype.hasOwnProperty.call(src, 'prompt_tokens')
      ? tokenOrNull(src.prompt_tokens)
      : null,
    completion_tokens: Object.prototype.hasOwnProperty.call(src, 'completion_tokens')
      ? tokenOrNull(src.completion_tokens)
      : null,
    total_tokens: Object.prototype.hasOwnProperty.call(src, 'total_tokens')
      ? tokenOrNull(src.total_tokens)
      : null,
    source: src.source === 'upstream_reported' ? 'upstream_reported' : null,
  };
}

function costProjection(cost) {
  if (!isPlainObject(cost)) return null;
  if (typeof cost.amount !== 'string' || !DECIMAL.test(cost.amount)) return null;
  if (typeof cost.currency !== 'string' || !/^[A-Z]{3,8}$/.test(cost.currency)) return null;
  return { amount: cost.amount, currency: cost.currency };
}

function recordTimeMs(record) {
  const row = isPlainObject(record?.row) ? record.row : {};
  for (const raw of [row.finished_at, row.started_at, record?.stored_at]) {
    const ms = Date.parse(raw || '');
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function parseBound(raw) {
  if (raw == null || raw === '') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function inTimeWindow(record, scope) {
  const from = parseBound(scope?.from);
  const to = parseBound(scope?.to);
  if (from == null && to == null) return true;
  const ms = recordTimeMs(record);
  if (ms == null) return false;
  if (from != null && ms < from) return false;
  if (to != null && ms > to) return false;
  return true;
}

function matchesFilters(record, scope) {
  if (scope?.evidence && String(scope.evidence) !== 'sidecar_reported') return false;
  if (scope?.intent_id || scope?.intentId) return false;
  return inTimeWindow(record, scope);
}

function projectUsage(usage) {
  return usageProjection(usage);
}

/** Allowlisted owner-book row. Digests, salts, keys, prompts, and answers stay out. */
export function projectSidecarBookRow(record) {
  if (!isPlainObject(record) || !isPlainObject(record.row)) return null;
  const row = record.row;
  const projected = {
    receipt_id: textOrNull(record.receipt_id),
    stored_at: textOrNull(record.stored_at),
    call_id: textOrNull(row.call_id),
    requested_model: textOrNull(row.requested_model),
    response_model_reported: row.response_model_reported == null
      ? null
      : textOrNull(row.response_model_reported),
    terminal: textOrNull(row.terminal),
    http_status: Number.isInteger(row.http_status) ? row.http_status : null,
    finish_reason: row.finish_reason == null ? null : textOrNull(row.finish_reason),
    usage_reported: projectUsage(row.usage_reported),
    cost_reported: costProjection(row.cost_reported),
    upstream_origin: textOrNull(row.upstream_origin),
    upstream_gen_id: row.upstream_gen_id == null ? null : textOrNull(row.upstream_gen_id),
    started_at: textOrNull(row.started_at),
    finished_at: textOrNull(row.finished_at),
    trust_tier: SIDECAR_TRUST_TIER,
    label: SIDECAR_ROW_LABEL,
    evidence: 'sidecar_reported',
  };
  const out = {};
  for (const key of ALLOWED_KEYS) out[key] = projected[key];
  return out;
}

function scaleOf(amount) {
  const match = DECIMAL.exec(amount);
  if (!match) return null;
  return match[2] ? match[2].length : 0;
}

function toScaled(amount, scale) {
  const match = DECIMAL.exec(amount);
  if (!match) return null;
  const whole = match[1];
  const frac = (match[2] || '').padEnd(scale, '0');
  return BigInt(`${whole}${frac}` || '0');
}

function fromScaled(value, scale) {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const raw = abs.toString().padStart(scale + 1, '0');
  if (scale === 0) return `${neg ? '-' : ''}${raw}`;
  const whole = raw.slice(0, -scale);
  const frac = raw.slice(-scale).replace(/0+$/, '');
  const body = frac ? `${whole}.${frac}` : whole;
  return neg ? `-${body}` : body;
}

/** Add two decimal cost strings without floating-point rounding. */
export function addDecimalStrings(left, right) {
  const a = String(left ?? '');
  const b = String(right ?? '');
  const scaleA = scaleOf(a);
  const scaleB = scaleOf(b);
  if (scaleA == null || scaleB == null) return null;
  const scale = Math.max(scaleA, scaleB);
  const sum = toScaled(a, scale) + toScaled(b, scale);
  return fromScaled(sum, scale);
}

function addTokenField(state, key, value) {
  if (value === null || value === undefined) {
    state.unknown[key] = true;
    return;
  }
  if (!Number.isInteger(value) || value < 0) {
    state.unknown[key] = true;
    return;
  }
  state.sum[key] += value;
}

/**
 * Reported sidecar totals for the rows in this read.
 * A null token count is unknown, not zero. An incomplete token total stays
 * incomplete. Currencies stay in separate decimal strings.
 */
export function sidecarTrustTotals(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const tokenState = {
    sum: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    unknown: { prompt_tokens: false, completion_tokens: false, total_tokens: false },
  };
  const costs = {};
  let costComplete = true;
  for (const row of list) {
    const usage = isPlainObject(row?.usage_reported) ? row.usage_reported : {};
    addTokenField(tokenState, 'prompt_tokens', usage.prompt_tokens);
    addTokenField(tokenState, 'completion_tokens', usage.completion_tokens);
    addTokenField(tokenState, 'total_tokens', usage.total_tokens);
    const cost = costProjection(row?.cost_reported);
    if (!cost) {
      costComplete = false;
      continue;
    }
    const prev = costs[cost.currency] || '0';
    const next = addDecimalStrings(prev, cost.amount);
    if (next == null) {
      costComplete = false;
      continue;
    }
    costs[cost.currency] = next;
  }
  const complete = list.length === 0
    ? true
    : !(tokenState.unknown.prompt_tokens
      || tokenState.unknown.completion_tokens
      || tokenState.unknown.total_tokens);
  return {
    count: list.length,
    tokens_reported: {
      prompt_tokens: tokenState.unknown.prompt_tokens ? null : tokenState.sum.prompt_tokens,
      completion_tokens: tokenState.unknown.completion_tokens ? null : tokenState.sum.completion_tokens,
      total_tokens: tokenState.unknown.total_tokens ? null : tokenState.sum.total_tokens,
      complete,
    },
    cost_reported_by_currency: costs,
    cost_complete: list.length === 0 ? true : costComplete,
  };
}

function bookScope(body) {
  const scope = body?.coverage?.scope && typeof body.coverage.scope === 'object'
    ? body.coverage.scope
    : {};
  return {
    from: scope.from ?? null,
    to: scope.to ?? null,
    evidence: scope.filters?.evidence ?? null,
    intent_id: scope.filters?.intent_id ?? null,
    limit: Number.isInteger(scope.limit) ? scope.limit : (Number.isInteger(body?.limit) ? body.limit : null),
  };
}

function projectedTimeMs(row) {
  for (const raw of [row?.finished_at, row?.started_at, row?.stored_at]) {
    const ms = Date.parse(raw || '');
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function sortByRecordTime(rows) {
  return rows
    .map((row, index) => ({ row, index, ms: projectedTimeMs(row) }))
    .sort((left, right) => {
      const leftMissing = left.ms == null;
      const rightMissing = right.ms == null;
      if (leftMissing !== rightMissing) return leftMissing ? -1 : 1;
      if (!leftMissing && left.ms !== right.ms) return left.ms - right.ms;
      return left.index - right.index;
    })
    .map((item) => item.row);
}

function boundRows(rows, scope) {
  const ordered = sortByRecordTime(rows);
  if (Number.isInteger(scope.limit) && scope.limit > 0 && ordered.length > scope.limit) {
    return ordered.slice(ordered.length - scope.limit);
  }
  return ordered;
}

function errorCode(err) {
  if (err && typeof err.code === 'string' && err.code) return err.code;
  return 'sidecar_unavailable';
}

function logUnavailable(opts, code) {
  const log = opts && opts.log ? opts.log : logger;
  try {
    log.warn({ code }, 'sidecar rows unavailable');
  } catch {
    // A log failure must not hide the paid book.
  }
}

function unavailableBody(body) {
  const next = { ...body };
  delete next.sidecar_rows;
  next.sidecar_status = 'unavailable';
  return next;
}

function baseTrustTotals(body) {
  if (isPlainObject(body?.totals_by_trust)) return body.totals_by_trust;
  const project = Array.isArray(body?.rows) ? projectBookExport : projectWeeklyBook;
  return project(body, {}).totals_by_trust;
}

/**
 * Attach sidecar_rows to an owner book body. Flag OFF leaves the body
 * unchanged and does not open the store. Read failures never throw.
 */
export function attachSidecarBookFields(agentId, body, opts = {}) {
  try {
    const env = opts.env || process.env;
    if (!sidecarRowsEnabled(env)) return body;
    if (!body || typeof body !== 'object') return body;
    let records;
    try {
      records = readSidecarRecords(agentId, {
        env,
        ledgerDir: opts.ledgerDir,
      });
    } catch (err) {
      logUnavailable(opts, errorCode(err));
      return unavailableBody(body);
    }
    const scope = bookScope(body);
    const matched = [];
    for (const record of records) {
      if (!matchesFilters(record, scope)) continue;
      const projected = projectSidecarBookRow(record);
      if (projected) matched.push(projected);
    }
    const rows = boundRows(matched, scope);
    const next = { ...body, sidecar_rows: rows };
    next.totals_by_trust = {
      ...baseTrustTotals(body),
      reported_sidecar_total: sidecarTrustTotals(rows),
    };
    return next;
  } catch (err) {
    logUnavailable(opts, errorCode(err));
    if (body && typeof body === 'object') return unavailableBody(body);
    return body;
  }
}
