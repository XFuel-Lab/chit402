/**
 * Shared read-only book projection, validation, and totals.
 *
 * This module has zero runtime imports so the committed ESM build
 * (`shared/book-read.mjs`) can be imported by the gateway without the MCP
 * SDK or zod. Validation errors name only the field and the rule. They never
 * echo a raw input value.
 */

export const BOOK_ACCESS_REFUSED =
  'book_access_refused: possession required or not valid for this agent_id';

export const WEEKLY_MAX_RANGE_MS = 90 * 24 * 60 * 60 * 1000;
export const WEEKLY_DEFAULT_LIMIT = 20;
export const WEEKLY_MAX_LIMIT = 50;
export const EXPORT_DEFAULT_LIMIT = 50;
export const EXPORT_MAX_LIMIT = 100;
export const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const WEEKLY_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const UNMETERED_RAILS = new Set(['unmetered', 'demo', 'free']);

export const ALLOWED_EVIDENCE = Object.freeze([
  'collected',
  'foreign_ingest',
  'RECORDED_BY_SETTLE',
  'ARRIVAL_UNVERIFIED',
  'inflow_claimed',
  'inflow_correction',
  'UNVERIFIED',
  'policy_blocked',
  'a2a_escrow',
  'board_stamp',
  'board_post',
  'board_comment',
  'board_ops',
  'board_bid',
  'board_pick',
  'board_close',
  'refund_owed',
  'ingest_stamp',
  'openrouter_reported',
  'voucher_channel_unsettled',
  'voucher_channel_swept',
]);

const ALLOWED_EVIDENCE_SET = new Set(ALLOWED_EVIDENCE);

const WEEKLY_KEYS = Object.freeze(['agent_id', 'from', 'to', 'limit']);
const EXPORT_KEYS = Object.freeze(['agent_id', 'from', 'to', 'limit', 'evidence']);

const FORBIDDEN_KEYS = Object.freeze(['session', 'budget', 'cap', 'Y']);

export const WEEKLY_BOOK_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['agent_id'],
  properties: {
    agent_id: {
      type: 'integer',
      minimum: 1,
      description: 'Positive integer agent_id from register_agent',
    },
    from: {
      type: 'string',
      description: 'Optional RFC 3339 UTC instant ending in Z',
    },
    to: {
      type: 'string',
      description: 'Optional RFC 3339 UTC instant ending in Z. Range with from is at most 90 days.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 20,
      description: 'Last-N rows. Default 20, hard max 50.',
    },
  },
});

export const BOOK_EXPORT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['agent_id'],
  properties: {
    agent_id: {
      type: 'integer',
      minimum: 1,
      description: 'Positive integer agent_id from register_agent',
    },
    from: {
      type: 'string',
      description: 'Optional RFC 3339 UTC instant ending in Z',
    },
    to: {
      type: 'string',
      description: 'Optional RFC 3339 UTC instant ending in Z. Range with from is at most 90 days.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 50,
      description: 'Last-N rows. Default 50, hard max 100.',
    },
    evidence: {
      type: 'string',
      enum: [...ALLOWED_EVIDENCE],
      description: 'Optional evidence filter. Must be an allowed book evidence value.',
    },
  },
});

export type ValidationOk<T> = { ok: true; value: T };
export type ValidationErr = { ok: false; message: string };
export type ValidationResult<T> = ValidationOk<T> | ValidationErr;

export interface WeeklyBookInput {
  agent_id: number;
  from: string;
  to: string;
  limit: number;
}

export interface BookExportInput {
  agent_id: number;
  from: string;
  to: string;
  limit: number;
  evidence?: string;
}

export interface TrustProjection {
  trust_tier: 'issuer_signed' | 'reported_unverified' | 'not_spend' | 'voucher_unsettled' | 'voucher_swept';
  label: string;
  provider_match?: 'openrouter_generation_api';
}

export interface TotalsByTrust {
  signed_x402_total: { usdc_atomic: string; count: number };
  reported_openrouter_total: { usd_micro: string; count: number; provider_matched_count: number };
  other_rows_count: number;
  scope: 'returned_entries' | 'window';
}

function failField(field: string, rule: string): ValidationErr {
  return { ok: false, message: `${field} ${rule}` };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeyMessage(key: string): string {
  if (key === 'session') return 'session is not allowed in tool arguments';
  if (key === 'budget') return 'budget is not allowed in tool arguments';
  if (key === 'cap') return 'cap is not allowed in tool arguments';
  if (key === 'Y') return 'Y is not allowed in tool arguments';
  return 'unknown key is not an allowed input';
}

function rejectUnknownKeys(args: Record<string, unknown>, allowed: readonly string[]): ValidationErr | null {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) return { ok: false, message: unknownKeyMessage(key) };
  }
  for (const key of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) {
      return { ok: false, message: unknownKeyMessage(key) };
    }
  }
  return null;
}

export function parseWeeklyInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = WEEKLY_INSTANT.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const frac = m[7] || '';
  if (hour > 23 || minute > 59 || second > 59) return null;
  const ms = frac === '' ? 0 : Number(frac.padEnd(3, '0'));
  if (!Number.isInteger(ms) || ms > 999) return null;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (!Number.isFinite(utc)) return null;
  const d = new Date(utc);
  if (
    d.getUTCFullYear() !== year
    || d.getUTCMonth() !== month - 1
    || d.getUTCDate() !== day
    || d.getUTCHours() !== hour
    || d.getUTCMinutes() !== minute
    || d.getUTCSeconds() !== second
    || d.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  return utc;
}

export function formatWeeklyInstant(ms: number): string {
  return new Date(ms).toISOString();
}

function parseAgentId(value: unknown): ValidationResult<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return failField('agent_id', 'must be a positive integer');
  }
  return { ok: true, value };
}

function parseLimit(value: unknown, fallback: number, max: number): ValidationResult<number> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    return failField('limit', `must be an integer from 1 to ${max}`);
  }
  return { ok: true, value };
}

function parseOptionalInstant(value: unknown, field: 'from' | 'to'): ValidationResult<string | null> {
  if (value === undefined) return { ok: true, value: null };
  if (parseWeeklyInstant(value) == null) {
    return failField(field, 'must be an RFC 3339 UTC instant ending in Z');
  }
  return { ok: true, value: value as string };
}

export function resolveWindow(
  fromRaw: string | null,
  toRaw: string | null,
  nowMs: number,
): ValidationResult<{ from: string; to: string; fromMs: number; toMs: number }> {
  let fromMs: number;
  let toMs: number;
  let from: string;
  let to: string;

  if (fromRaw == null && toRaw == null) {
    toMs = nowMs;
    fromMs = nowMs - DEFAULT_WINDOW_MS;
    from = formatWeeklyInstant(fromMs);
    to = formatWeeklyInstant(toMs);
  } else if (fromRaw != null && toRaw == null) {
    from = fromRaw;
    fromMs = parseWeeklyInstant(fromRaw) as number;
    toMs = nowMs;
    to = formatWeeklyInstant(toMs);
  } else if (fromRaw == null && toRaw != null) {
    to = toRaw;
    toMs = parseWeeklyInstant(toRaw) as number;
    fromMs = toMs - DEFAULT_WINDOW_MS;
    from = formatWeeklyInstant(fromMs);
  } else {
    from = fromRaw as string;
    to = toRaw as string;
    fromMs = parseWeeklyInstant(from) as number;
    toMs = parseWeeklyInstant(to) as number;
  }

  if (fromMs > toMs) return failField('from', 'must be less than or equal to to');
  if (toMs - fromMs > WEEKLY_MAX_RANGE_MS) {
    return failField('to', 'must be within 90 days of from');
  }
  return { ok: true, value: { from, to, fromMs, toMs } };
}

function parseWindowFields(
  args: Record<string, unknown>,
  nowMs: number,
): ValidationResult<{ from: string; to: string }> {
  const fromParsed = parseOptionalInstant(args.from, 'from');
  if (!fromParsed.ok) return fromParsed;
  const toParsed = parseOptionalInstant(args.to, 'to');
  if (!toParsed.ok) return toParsed;
  const window = resolveWindow(fromParsed.value, toParsed.value, nowMs);
  if (!window.ok) return window;
  return { ok: true, value: { from: window.value.from, to: window.value.to } };
}

export function validateWeeklyBookInput(
  args: unknown,
  nowMs: number = Date.now(),
): ValidationResult<WeeklyBookInput> {
  if (args == null) args = {};
  if (!isPlainObject(args)) return failField('input', 'must be an object');
  const unknown = rejectUnknownKeys(args, WEEKLY_KEYS);
  if (unknown) return unknown;
  const agent = parseAgentId(args.agent_id);
  if (!agent.ok) return agent;
  const window = parseWindowFields(args, nowMs);
  if (!window.ok) return window;
  const limit = parseLimit(args.limit, WEEKLY_DEFAULT_LIMIT, WEEKLY_MAX_LIMIT);
  if (!limit.ok) return limit;
  return {
    ok: true,
    value: {
      agent_id: agent.value,
      from: window.value.from,
      to: window.value.to,
      limit: limit.value,
    },
  };
}

export function validateBookExportInput(
  args: unknown,
  nowMs: number = Date.now(),
): ValidationResult<BookExportInput> {
  if (args == null) args = {};
  if (!isPlainObject(args)) return failField('input', 'must be an object');
  const unknown = rejectUnknownKeys(args, EXPORT_KEYS);
  if (unknown) return unknown;
  const agent = parseAgentId(args.agent_id);
  if (!agent.ok) return agent;
  const window = parseWindowFields(args, nowMs);
  if (!window.ok) return window;
  const limit = parseLimit(args.limit, EXPORT_DEFAULT_LIMIT, EXPORT_MAX_LIMIT);
  if (!limit.ok) return limit;
  let evidence: string | undefined;
  if (args.evidence !== undefined) {
    if (typeof args.evidence !== 'string' || !ALLOWED_EVIDENCE_SET.has(args.evidence)) {
      return failField('evidence', 'must be an allowed evidence value');
    }
    evidence = args.evidence;
  }
  return {
    ok: true,
    value: {
      agent_id: agent.value,
      from: window.value.from,
      to: window.value.to,
      limit: limit.value,
      ...(evidence ? { evidence } : {}),
    },
  };
}

function evidenceOf(row: Record<string, unknown>): string {
  if (typeof row.evidence === 'string' && row.evidence) return row.evidence;
  return 'UNVERIFIED';
}

function verifiedWithOf(row: Record<string, unknown>): string | null {
  if (row.verified_with === 'openrouter_generation_api') return 'openrouter_generation_api';
  const receipt = row.receipt;
  if (isPlainObject(receipt) && receipt.verified_with === 'openrouter_generation_api') {
    return 'openrouter_generation_api';
  }
  const reported = row.reported;
  if (isPlainObject(reported) && reported.verified_with === 'openrouter_generation_api') {
    return 'openrouter_generation_api';
  }
  return null;
}

export function projectTrust(row: Record<string, unknown> | null | undefined): TrustProjection {
  const evidence = evidenceOf(row && isPlainObject(row) ? row : {});
  if (evidence === 'collected') {
    return { trust_tier: 'issuer_signed', label: 'Chit402 gateway receipt, issuer-signed' };
  }
  if (evidence === 'foreign_ingest') {
    return { trust_tier: 'issuer_signed', label: 'Foreign x402 payment, issuer-signed book row' };
  }
  if (evidence === 'openrouter_reported') {
    const projected: TrustProjection = {
      trust_tier: 'reported_unverified',
      label: 'Reported via OpenRouter Broadcast (unverified)',
    };
    if (row && verifiedWithOf(row) === 'openrouter_generation_api') {
      projected.provider_match = 'openrouter_generation_api';
    }
    return projected;
  }
  if (evidence === 'voucher_channel_unsettled') {
    return { trust_tier: 'voucher_unsettled', label: 'Voucher channel unsettled' };
  }
  if (evidence === 'voucher_channel_swept') {
    return { trust_tier: 'voucher_swept', label: 'Voucher channel swept' };
  }
  return { trust_tier: 'not_spend', label: evidence };
}

function paymentOf(row: Record<string, unknown>): Record<string, unknown> {
  return isPlainObject(row.payment) ? row.payment : {};
}

function routeOf(row: Record<string, unknown>): Record<string, unknown> {
  return isPlainObject(row.route) ? row.route : {};
}

function railOf(row: Record<string, unknown>): string {
  const payment = paymentOf(row);
  const rail = payment.rail ?? row.rail ?? '';
  return String(rail || '').toLowerCase();
}

function amountOf(row: Record<string, unknown>): string {
  const payment = paymentOf(row);
  const amount = payment.amount ?? row.amount ?? '0';
  if (amount == null || String(amount).trim() === '') return '0';
  return String(amount).trim();
}

function collectedFlag(row: Record<string, unknown>, evidence: string): boolean {
  if (row.collected === true) return true;
  if (row.collected === false) return false;
  return evidence === 'collected' || evidence === 'foreign_ingest';
}

function addAtomic(acc: bigint, value: string): bigint {
  try {
    return acc + BigInt(value || '0');
  } catch {
    return acc;
  }
}

function qualifiesSigned(row: Record<string, unknown>): boolean {
  const evidence = evidenceOf(row);
  if (evidence !== 'collected' && evidence !== 'foreign_ingest') return false;
  if (!collectedFlag(row, evidence)) return false;
  const rail = railOf(row);
  if (UNMETERED_RAILS.has(rail)) return false;
  return true;
}

export function totalsByTrust(
  rows: Array<Record<string, unknown>>,
  truncated: boolean,
): TotalsByTrust {
  let usdc = 0n;
  let signedCount = 0;
  let usdMicro = 0n;
  let reportedCount = 0;
  let providerMatched = 0;
  let other = 0;

  for (const row of rows) {
    const evidence = evidenceOf(row);
    if (qualifiesSigned(row)) {
      signedCount += 1;
      if (railOf(row) !== 'nano') usdc = addAtomic(usdc, amountOf(row));
      continue;
    }
    if (evidence === 'openrouter_reported') {
      reportedCount += 1;
      usdMicro = addAtomic(usdMicro, amountOf(row));
      if (verifiedWithOf(row) === 'openrouter_generation_api') providerMatched += 1;
      continue;
    }
    other += 1;
  }

  return {
    signed_x402_total: { usdc_atomic: usdc.toString(), count: signedCount },
    reported_openrouter_total: {
      usd_micro: usdMicro.toString(),
      count: reportedCount,
      provider_matched_count: providerMatched,
    },
    other_rows_count: other,
    scope: truncated ? 'returned_entries' : 'window',
  };
}

const VOUCHER_ROW_KEYS = [
  'schema',
  'kind',
  'evidence',
  'network',
  'channel_id',
  'signed_max_claimable',
  'charged_cumulative_amount',
  'settled_delta',
  'claimed_watermark_before',
  'claimed_watermark_after',
  'payout_tx',
  'scheme',
  'recorded_at',
  'agent_id',
] as const;

function stripPrivateFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPrivateFields);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'payer' || key === 'session' || key === 'proof' || key === 'payer_wallet') continue;
    out[key] = stripPrivateFields(child);
  }
  return out;
}

export function projectVoucherEvidenceRow(row: Record<string, unknown>): Record<string, unknown> {
  const trust = projectTrust(row);
  const projected: Record<string, unknown> = {
    trust_tier: trust.trust_tier,
    label: trust.label,
  };
  for (const key of VOUCHER_ROW_KEYS) {
    if (row[key] !== undefined) projected[key] = row[key];
  }
  if (projected.evidence == null) projected.evidence = evidenceOf(row);
  return stripPrivateFields(projected) as Record<string, unknown>;
}

function attachBookSideProjection(
  projected: Record<string, unknown>,
  body: Record<string, unknown>,
): void {
  const pending = voucherPendingOf(body);
  if (pending !== undefined) projected.voucher_pending_total = pending;
  if (Array.isArray(body.voucher_rows)) {
    projected.voucher_rows = asRows(body.voucher_rows).map(projectVoucherEvidenceRow);
  }
  if (isPlainObject(body.unsettled_summary)) {
    projected.unsettled_summary = stripPrivateFields(body.unsettled_summary);
  }
  if (Array.isArray(body.unsettled_rows)) {
    projected.unsettled_rows = asRows(body.unsettled_rows).map((row) => stripPrivateFields(row));
  }
  if (isPlainObject(body.acceptance_summary)) {
    projected.acceptance_summary = stripPrivateFields(body.acceptance_summary);
  }
  if (Array.isArray(body.acceptance_rows)) {
    projected.acceptance_rows = asRows(body.acceptance_rows).map((row) => stripPrivateFields(row));
  }
}

function voucherPendingOf(body: Record<string, unknown>): string | undefined {
  if (typeof body.voucher_pending_total === 'string' && body.voucher_pending_total !== '') {
    return body.voucher_pending_total;
  }
  if (typeof body.voucher_pending_total === 'number' && Number.isFinite(body.voucher_pending_total)) {
    return String(body.voucher_pending_total);
  }
  return undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function payeeOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const SUMMARY_KEYS = Object.freeze([
  'from',
  'to',
  'spend_atomic',
  'payments',
  'vendors_paid',
  'receipts',
  'receipts_verified',
  'verified_percent',
  'payees_distinct',
  'payees_unlabeled',
  'payees_new',
  'payees_repeat',
  'owed_count',
  'owed_atomic',
  'owed_amount_unavailable_count',
  'blocked_count',
]);

const TOP_PAYEE_KEYS = Object.freeze(['spend_atomic', 'payments', 'nano_payments']);

const COVERAGE_KEYS = Object.freeze([
  'schema',
  'payload_version',
  'book_id',
  'order',
  'row_commitment',
  'enumerated_count',
  'universe_count',
  'enumerated_hash',
  'universe_hash',
  'hash_covers',
  'complete',
  'truncated',
  'empty_reason',
  'omitted_by_policy_count',
  'filtered_out_count',
  'subject_task_id',
  'subject_in_universe',
  'proves',
  'does_not_prove',
]);

const COVERAGE_SCOPE_KEYS = Object.freeze(['book_id', 'from', 'to', 'limit']);
const COVERAGE_FILTER_KEYS = Object.freeze(['evidence', 'intent_id']);
const ISSUER_SIGNATURE_KEYS = Object.freeze(['alg', 'typ', 'payload_version', 'jws', 'kid']);
const ISSUER_JWK_KEYS = Object.freeze(['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use']);
const TOTALS_KEYS = Object.freeze(['count', 'usdc_sum']);
const RAIL_TOTAL_KEYS = Object.freeze(['count', 'amount']);

function pickKeys(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

function projectTopPayees(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const row = pickKeys(item, TOP_PAYEE_KEYS);
    row.payee = payeeOf(item.payee);
    out.push(row);
  }
  return out;
}

function projectIssuerSignature(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  const signature = pickKeys(value, ISSUER_SIGNATURE_KEYS);
  if (isPlainObject(value.issuer_jwk)) {
    signature.issuer_jwk = pickKeys(value.issuer_jwk, ISSUER_JWK_KEYS);
  }
  return signature;
}

function projectCoverage(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  const coverage = pickKeys(value, COVERAGE_KEYS);
  if (isPlainObject(value.scope)) {
    const scope = pickKeys(value.scope, COVERAGE_SCOPE_KEYS);
    if (isPlainObject(value.scope.filters)) {
      scope.filters = pickKeys(value.scope.filters, COVERAGE_FILTER_KEYS);
    }
    coverage.scope = scope;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'issuer_signature')) {
    coverage.issuer_signature = projectIssuerSignature(value.issuer_signature);
  }
  return coverage;
}

function projectTotals(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) return { count: 0, usdc_sum: '0', by_rail: {} };
  const totals = pickKeys(value, TOTALS_KEYS);
  const byRail: Record<string, unknown> = {};
  if (isPlainObject(value.by_rail)) {
    for (const [rail, entry] of Object.entries(value.by_rail)) {
      if (!isPlainObject(entry)) continue;
      byRail[rail] = pickKeys(entry, RAIL_TOTAL_KEYS);
    }
  }
  totals.by_rail = byRail;
  return totals;
}

export function projectWeeklyEntry(row: Record<string, unknown>): Record<string, unknown> {
  const trust = projectTrust(row);
  const payment = paymentOf(row);
  const route = routeOf(row);
  const projected: Record<string, unknown> = {
    task_id: row.task_id ?? null,
    evidence: evidenceOf(row),
    trust_tier: trust.trust_tier,
    label: trust.label,
    collected: row.collected === true,
    collected_at: row.collected_at ?? null,
    payment: {
      ref: payment.ref ?? row.payment_ref ?? null,
      rail: payment.rail ?? row.rail ?? null,
      amount: payment.amount ?? row.amount ?? null,
      ...(payment.chain != null || row.chain != null
        ? { chain: payment.chain ?? row.chain }
        : {}),
    },
    route: {
      ...(optionalString(route.hub) || optionalString(row.hub)
        ? { hub: optionalString(route.hub) || optionalString(row.hub) }
        : {}),
      ...(optionalString(route.model) || optionalString(row.model)
        ? { model: optionalString(route.model) || optionalString(row.model) }
        : {}),
    },
    payee: payeeOf(row.payee),
    verify_url: row.verify_url ?? null,
  };
  if (trust.provider_match) projected.provider_match = trust.provider_match;
  return projected;
}

export function projectExportRow(row: Record<string, unknown>): Record<string, unknown> {
  const trust = projectTrust(row);
  const payment = paymentOf(row);
  const route = routeOf(row);
  const projected: Record<string, unknown> = {
    task_id: row.task_id ?? null,
    seq: row.seq ?? null,
    prev_hash: row.prev_hash ?? null,
    row_hash: row.row_hash ?? null,
    evidence: evidenceOf(row),
    trust_tier: trust.trust_tier,
    label: trust.label,
    collected_at: row.collected_at ?? null,
    hub: row.hub ?? route.hub ?? null,
    model: row.model ?? route.model ?? null,
    amount: row.amount ?? payment.amount ?? null,
    payment_ref: row.payment_ref ?? payment.ref ?? null,
    rail: row.rail ?? payment.rail ?? null,
    verify_url: row.verify_url ?? null,
    explorer_url: row.explorer_url ?? payment.explorer_url ?? null,
    receipt_lane: row.receipt_lane ?? null,
  };
  if (trust.provider_match) projected.provider_match = trust.provider_match;
  return projected;
}

function coverageTruncated(coverage: unknown, returned: number, universeHint: number | null): boolean {
  if (isPlainObject(coverage) && coverage.truncated === true) return true;
  if (universeHint != null && universeHint > returned) return true;
  return false;
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is Record<string, unknown> => isPlainObject(row));
}

function capsOf(body: Record<string, unknown>): Record<string, unknown> {
  return {
    window: body.window ?? null,
    cap: body.cap ?? null,
    spent: body.spent ?? null,
    remaining: body.remaining ?? null,
  };
}

function summaryOf(body: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
  const source = isPlainObject(body.summary) ? body.summary : {};
  const summary = pickKeys(source, SUMMARY_KEYS);
  if (Object.prototype.hasOwnProperty.call(source, 'top_payees')) {
    summary.top_payees = projectTopPayees(source.top_payees);
  }
  if (summary.from == null) summary.from = from;
  if (summary.to == null) summary.to = to;
  return summary;
}

export function projectWeeklyBook(
  body: Record<string, unknown>,
  input: WeeklyBookInput,
): Record<string, unknown> {
  const sourceRows = asRows(body.entries);
  const entries = sourceRows.map(projectWeeklyEntry);
  const summary = summaryOf(body, input.from, input.to);
  const receipts = typeof summary.receipts === 'number' ? summary.receipts : null;
  const truncated = coverageTruncated(body.coverage, entries.length, receipts);
  const projected: Record<string, unknown> = {
    agent_id: input.agent_id,
    view: 'weekly',
    window: { from: input.from, to: input.to },
    summary,
    totals_by_trust: totalsByTrust(sourceRows, truncated),
    entries,
    entries_returned: entries.length,
    entries_truncated: truncated,
    caps: capsOf(body),
  };
  attachBookSideProjection(projected, body);
  return projected;
}

export function projectBookExport(
  body: Record<string, unknown>,
  input: BookExportInput,
): Record<string, unknown> {
  const sourceRows = asRows(body.rows);
  const rows = sourceRows.map(projectExportRow);
  const coverage = body.coverage ?? null;
  const universe = isPlainObject(coverage) && typeof coverage.universe_count === 'number'
    ? coverage.universe_count
    : null;
  const truncated = coverageTruncated(coverage, rows.length, universe);
  const projected: Record<string, unknown> = {
    schema: 'chit402.book_audit.v1',
    agent_id: input.agent_id,
    exported_at: body.exported_at ?? null,
    row_count: rows.length,
    coverage: projectCoverage(coverage),
    totals: projectTotals(body.totals),
    totals_by_trust: totalsByTrust(sourceRows, truncated),
    rows,
    rows_truncated: truncated,
  };
  attachBookSideProjection(projected, body);
  return projected;
}

export function formatWeeklyBookText(projected: Record<string, unknown>): string {
  const totals = projected.totals_by_trust as TotalsByTrust;
  const window = projected.window as { from?: string; to?: string } | undefined;
  return [
    `get_weekly_book agent_id=${String(projected.agent_id)}`,
    `window=${String(window?.from ?? '')}..${String(window?.to ?? '')}`,
    `signed_x402_total usdc_atomic=${totals.signed_x402_total.usdc_atomic} count=${totals.signed_x402_total.count}`,
    `reported_openrouter_total usd_micro=${totals.reported_openrouter_total.usd_micro} count=${totals.reported_openrouter_total.count} provider_matched_count=${totals.reported_openrouter_total.provider_matched_count}`,
    `other_rows_count=${totals.other_rows_count}`,
    `scope=${totals.scope}`,
    `entries_returned=${String(projected.entries_returned)}`,
    `entries_truncated=${String(projected.entries_truncated)}`,
  ].join(' ');
}

export function formatBookExportText(projected: Record<string, unknown>): string {
  const totals = projected.totals_by_trust as TotalsByTrust;
  return [
    `get_book_export agent_id=${String(projected.agent_id)}`,
    `schema=${String(projected.schema)}`,
    `signed_x402_total usdc_atomic=${totals.signed_x402_total.usdc_atomic} count=${totals.signed_x402_total.count}`,
    `reported_openrouter_total usd_micro=${totals.reported_openrouter_total.usd_micro} count=${totals.reported_openrouter_total.count} provider_matched_count=${totals.reported_openrouter_total.provider_matched_count}`,
    `other_rows_count=${totals.other_rows_count}`,
    `scope=${totals.scope}`,
    `row_count=${String(projected.row_count)}`,
    `rows_truncated=${String(projected.rows_truncated)}`,
  ].join(' ');
}

export function bookReadContainsForbiddenWording(value: unknown): boolean {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return /witnessed|attested/i.test(text);
}
