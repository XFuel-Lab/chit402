/**
 * Client-side Accountant Pack. Builds a ZIP with store-only entries.
 * Never writes a session token, bearer token, or other secret.
 */
import { resolveSeller } from './bookSeller.mjs';
import { withoutLiveSample } from './sampleTreasury.mjs';

export const ACCOUNTANT_PACK_FILES = [
  'weekly-spend.csv',
  'quickbooks.csv',
  'xero.csv',
  'manifest.json',
  'book-audit.json',
  'weekly-report.html',
  'README.txt',
];

const USDC_RAILS = new Set(['usdc', 'base', 'solana', 'sol', 'eip155:8453']);
const ATOMIC_INT = /^(0|[1-9][0-9]*)$/;
const CHECKED_PAID_EVIDENCE = new Set(['collected', 'foreign_ingest']);

const SECRET_KEY_RE = /^(session|session_token|sessionToken|bearer|authorization|token|secret|password|api[_-]?key)$/i;
const SHARE_ORIGIN = 'https://www.chit402.com';
const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function canonicalShortReceiptId(taskId) {
  if (typeof taskId !== 'string' || taskId === '') return null;
  const display = taskId.startsWith('xfuel-') ? `chit-${taskId.slice(6)}` : taskId;
  const match = display.match(/^chit-(.+)$/i);
  if (!match || !FULL_UUID_RE.test(match[1])) return null;
  return `chit-${match[1].slice(0, 8).toLowerCase()}`;
}

export function receiptShareUrl(taskId, apiHost) {
  const shortId = canonicalShortReceiptId(taskId);
  if (shortId) return `${SHARE_ORIGIN}/r/${shortId}`;
  const base = String(apiHost || 'https://api.chit402.com').replace(/\/$/, '');
  return `${base}/receipt/${encodeURIComponent(String(taskId || ''))}`;
}

export function csvSafeCell(value) {
  let s = String(value ?? '');
  const trimmed = s.replace(/^[ \t\r\n]+/, '');
  if (/^[=+\-@\t\r]/.test(s) || /^[=+\-@]/.test(trimmed)) s = `'${s}`;
  if (/[",\n\r]/.test(s) || s.startsWith("'")) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Amount cells stay numeric. Formula escaping is for text only. */
export function csvAmountCell(value) {
  const s = String(value ?? '');
  if (/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(s)) return s;
  return csvSafeCell(s);
}

function evidenceOf(row) {
  if (row?.evidence) return String(row.evidence);
  if (row?.event === 'policy_blocked') return 'policy_blocked';
  if (row?.inflow_claim) return 'inflow_claimed';
  if (row?.collected === false && row?.payment?.amount == null) return 'UNVERIFIED';
  return 'collected';
}

export function humanTrustLabel(evidence) {
  switch (String(evidence || '')) {
    case 'collected':
    case 'foreign_ingest':
      return 'Checked';
    case 'inflow_claimed':
      return 'Self-reported';
    case 'policy_blocked':
      return 'Policy blocked';
    case 'RECORDED_BY_SETTLE':
      return 'Recorded';
    default:
      return 'Could not check';
  }
}

export function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = stripSecrets(item);
  }
  return out;
}

const SUMMARY_KEYS = [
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
];
const TOP_PAYEE_KEYS = ['payee', 'spend_atomic', 'payments', 'nano_payments'];
const COVERAGE_KEYS = [
  'schema',
  'payload_version',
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
];
const COVERAGE_SCOPE_KEYS = ['from', 'to', 'limit'];
const COVERAGE_FILTER_KEYS = ['evidence', 'intent_id'];
const ISSUER_SIGNATURE_KEYS = ['alg', 'jws', 'kid', 'payload_version'];

function secretString(value) {
  return typeof value === 'string' && (value.includes('token=') || value.includes('session=') || value.includes('Bearer '));
}

function safeScalar(value) {
  if (value == null) return value;
  if (typeof value === 'string') return secretString(value) ? null : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return null;
}

function pickAllowed(source, keys) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const out = {};
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const item = source[key];
    if (Array.isArray(item) || (item && typeof item === 'object')) continue;
    const safe = safeScalar(item);
    if (safe !== null || item == null) out[key] = safe;
  }
  return out;
}

function allowSummary(summary) {
  const out = pickAllowed(summary, SUMMARY_KEYS);
  if (!out) return null;
  if (Array.isArray(summary.top_payees)) {
    out.top_payees = summary.top_payees.map((row) => pickAllowed(row, TOP_PAYEE_KEYS)).filter(Boolean);
  }
  return out;
}

function allowCoverage(coverage) {
  const out = pickAllowed(coverage, COVERAGE_KEYS);
  if (!out) return null;
  if (coverage.scope && typeof coverage.scope === 'object' && !Array.isArray(coverage.scope)) {
    const scope = pickAllowed(coverage.scope, COVERAGE_SCOPE_KEYS) || {};
    if (coverage.scope.filters && typeof coverage.scope.filters === 'object') {
      scope.filters = pickAllowed(coverage.scope.filters, COVERAGE_FILTER_KEYS);
    }
    out.scope = scope;
  }
  if (coverage.issuer_signature && typeof coverage.issuer_signature === 'object') {
    out.issuer_signature = pickAllowed(coverage.issuer_signature, ISSUER_SIGNATURE_KEYS);
  }
  return out;
}

function rowAmount(row) {
  const amount = row?.payment?.amount ?? row?.amount ?? null;
  if (amount == null || String(amount).trim() === '') return '';
  return String(amount);
}

function rowRail(row) {
  return String(row?.payment?.rail || row?.rail || 'usdc');
}

const REPORT_USD_RAILS = new Set(['usdc', 'base', 'solana', 'sol', 'eip155:8453', 'stripe', 'card', 'cards', 'reported']);
const REPORT_CARD_RAILS = new Set(['stripe', 'card', 'cards']);
const REPORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatReportUsd(atomic) {
  const raw = String(atomic ?? '').trim();
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return '';
  const n = BigInt(raw);
  const whole = n / 1_000_000n;
  const frac = n % 1_000_000n;
  let fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '');
  if (fracStr.length < 2) fracStr = fracStr.padEnd(2, '0');
  return `$${whole.toString()}.${fracStr}`;
}

function reportRailLabel(row) {
  const key = rowRail(row).toLowerCase();
  if (key === 'base' || key === 'usdc' || key === 'eip155:8453') return 'Base';
  if (key === 'solana' || key === 'sol') return 'Solana';
  if (key === 'stripe' || key === 'card' || key === 'cards') return 'Card';
  if (key === 'reported') return 'Reported';
  if (key === 'nano') return 'Nano';
  return key ? key.replace(/^\w/, (ch) => ch.toUpperCase()) : 'Unknown';
}

function reportAssetLabel(rail) {
  const key = String(rail || '').toLowerCase();
  if (REPORT_CARD_RAILS.has(key)) return 'USD';
  if (REPORT_USD_RAILS.has(key)) return 'USDC';
  return '';
}

function reportAmountHtml(row) {
  const amount = rowAmount(row);
  const rail = rowRail(row).toLowerCase();
  if (rail === 'nano' && amount) return `${esc(amount)} nano`;
  const asset = reportAssetLabel(rail);
  if (!amount || !asset || !formatReportUsd(amount)) {
    return '<span class="amount-unknown">Amount not checked</span>';
  }
  return `${esc(formatReportUsd(amount))} ${asset}`;
}

function reportTimeLabel(iso) {
  const utc = utcCollectedAt(iso);
  if (!utc) return '';
  const date = new Date(utc);
  let hours = date.getUTCHours();
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${REPORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${hours}:${minutes} ${suffix} UTC`;
}

function reportPeriodLabel(book, entries) {
  const bounds = packPeriodBounds(book);
  const stamps = (Array.isArray(entries) ? entries : [])
    .map((row) => utcCollectedAt(row?.collected_at))
    .filter(Boolean)
    .sort();
  const start = bounds.from || stamps[0] || '';
  const end = bounds.to || stamps[stamps.length - 1] || '';
  const startLabel = reportTimeLabel(start);
  const endLabel = reportTimeLabel(end);
  if (startLabel && endLabel && startLabel !== endLabel) return `${startLabel} – ${endLabel}`;
  return startLabel || endLabel || 'This week';
}

function reportCheckedTotals(entries) {
  const spend = { USDC: 0n, USD: 0n };
  const refunds = { USDC: 0n, USD: 0n };
  for (const row of Array.isArray(entries) ? entries : []) {
    if (!rowShowsVerifiedCheck(row)) continue;
    const amount = integerAtomicAmount(row);
    const asset = reportAssetLabel(rowRail(row));
    if (amount == null || !asset) continue;
    if (isReturnedRefundRow(row)) refunds[asset] += BigInt(amount);
    else spend[asset] += BigInt(amount);
  }
  const parts = [];
  if (spend.USDC !== 0n || refunds.USDC !== 0n || (spend.USD === 0n && refunds.USD === 0n)) {
    parts.push(`${formatReportUsd(spend.USDC.toString()) || '$0.00'} USDC`);
  }
  if (spend.USD !== 0n || refunds.USD !== 0n) {
    parts.push(`${formatReportUsd(spend.USD.toString()) || '$0.00'} USD`);
  }
  let label = parts.join(' · ');
  const refundParts = [];
  if (refunds.USDC !== 0n) refundParts.push(`${formatReportUsd(refunds.USDC.toString())} USDC`);
  if (refunds.USD !== 0n) refundParts.push(`${formatReportUsd(refunds.USD.toString())} USD`);
  if (refundParts.length) label += ` · Refunds ${refundParts.join(' · ')}`;
  return label;
}

function receiptPathLabel(url) {
  try {
    const parsed = new URL(String(url));
    return `${parsed.pathname}${parsed.search}` || String(url);
  } catch {
    return String(url || '');
  }
}

const REPORT_LOGO_SVG = `<svg class="brand-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 -23 662 662" width="44" height="44" role="img" aria-label="Chit402"><title>Chit402</title><rect width="662" height="616" rx="130" fill="#202026"/><path fill="#ffffff" d="M67 93H83A14 14 0 0 0 111 93H135A14 14 0 0 0 163 93H187A14 14 0 0 0 215 93H239A14 14 0 0 0 267 93H291A14 14 0 0 0 319 93H343A14 14 0 0 0 371 93H395A14 14 0 0 0 423 93H447A14 14 0 0 0 475 93H499A14 14 0 0 0 527 93H551A14 14 0 0 0 579 93H595V512A12 12 0 0 1 583 524H79A12 12 0 0 1 67 512Z"/><path fill="#dfe3ea" d="M541 101H595V157Z"/><path fill="#16161c" fill-opacity=".18" d="M539.5 107V153A9 9 0 0 0 548.5 162H592.5Z"/><path fill="#ffffff" d="M541 103V149A9 9 0 0 0 550 158H594Z"/><path fill="#0095b8" d="M119 313.17V285.01L196.63 174.84H219.47V209.63H206.8L154.15 284.66V284.89H264.32V313.17ZM207.04 351.16V304.65V291.99V174.84H241.24V351.16ZM339.22 354Q317.1 354 301.12 342.94Q285.14 331.87 276.51 311.52Q267.87 291.16 267.87 263.12Q267.87 234.95 276.45 214.6Q285.03 194.25 301 183.12Q316.98 172 339.22 172Q361.35 172 377.39 183.06Q393.42 194.13 402 214.54Q410.58 234.95 410.58 263.12Q410.58 291.16 402 311.52Q393.42 331.87 377.39 342.94Q361.35 354 339.22 354ZM339.22 324.89Q350.7 324.89 358.99 317.43Q367.27 309.98 371.77 296.13Q376.26 282.29 376.26 263.12Q376.26 243.83 371.77 229.98Q367.27 216.14 358.99 208.62Q350.7 201.11 339.22 201.11Q327.75 201.11 319.4 208.62Q311.06 216.14 306.62 229.98Q302.19 243.83 302.19 263.12Q302.19 282.29 306.62 296.13Q311.06 309.98 319.4 317.43Q327.75 324.89 339.22 324.89ZM416.62 351.16V324.42L481.23 269.15Q489.04 262.29 495.19 256.25Q501.35 250.22 504.84 243.59Q508.33 236.97 508.33 228.8Q508.33 220.4 504.84 214.19Q501.35 207.97 494.96 204.54Q488.57 201.11 479.93 201.11Q470.46 201.11 463.66 205.25Q456.85 209.39 453.12 217.03Q449.4 224.66 449.4 235.43H415.91Q415.91 216.26 423.78 202Q431.65 187.74 445.96 179.87Q460.28 172 479.93 172Q498.03 172 512.11 178.75Q526.2 185.49 534.18 197.86Q542.17 210.22 542.17 226.91Q542.17 239.21 537.56 249.39Q532.94 259.57 524.24 269.09Q515.55 278.62 503.24 289.15L465.85 321.69V321.93H543V351.16Z"/><path fill="#5a5f6b" d="M101 388h460v9h-460zM101 445h460v9h-460z"/><path fill="#16161c" d="M124 412h104v13h-104zM489 412h72v13h-72zM124 469h104v13h-104zM489 469h72v13h-72z"/></svg>`;

/**
 * A listed page is not the full week when the scan was cut short, the
 * count is unknown, or coverage says the document is only a window.
 * An unfinished scan sets complete false, truncated false, and
 * universe_count null.
 */
export function bookWeekIsPartial(book) {
  const entries = Array.isArray(book?.entries) ? book.entries : [];
  const coverage = book?.coverage;
  if (!coverage || typeof coverage !== 'object') return false;
  if (coverage.truncated === true) return true;
  if (coverage.complete === false) return true;
  if (Object.prototype.hasOwnProperty.call(coverage, 'universe_count') && coverage.universe_count == null) {
    return true;
  }
  const universe = coverage.universe_count;
  return typeof universe === 'number' && Number.isInteger(universe) && universe > entries.length;
}

function packCoverageNote(book) {
  if (!bookWeekIsPartial(book)) return '';
  const entries = Array.isArray(book?.entries) ? book.entries : [];
  const coverage = book?.coverage;
  const universe = coverage && typeof coverage === 'object' ? coverage.universe_count : null;
  const listed = entries.length;
  const rowWord = listed === 1 ? 'row' : 'rows';
  if (typeof universe === 'number' && Number.isInteger(universe)) {
    const totalWord = universe === 1 ? 'row' : 'rows';
    return `This pack lists ${listed} of ${universe} ${totalWord}. It is not the full week.`;
  }
  return `This pack lists ${listed} ${rowWord}. The week count is unavailable, so this is not the full week.`;
}

function rowPayee(row) {
  if (row?.payee != null && String(row.payee).trim() !== '') return String(row.payee);
  if (row?.route?.hub) return String(row.route.hub);
  return '';
}

function packReceiptUrl(row, apiHost, receiptUrlFor) {
  if (!row?.task_id) return '';
  if (typeof receiptUrlFor === 'function') return receiptUrlFor(row.task_id, apiHost) || '';
  return receiptShareUrl(row.task_id, apiHost);
}

const LEAF_HEX_RE = /^(?:0x)?([0-9a-f]{16,})$/i;
const DECIMAL_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const XERO_REFERENCE_MAX = 255;
const QB_DESCRIPTION_MAX = 255;
const SHORT_ID_MAX = 240;
const PACK_TIMEZONE = 'UTC';
const PACK_TIMESTAMP = 'collected_at';
const GAS_OUTSIDE_BOOK_NOTE = 'Gas is outside the book.';
const MISSING_ROW_HASH_NOTE = 'Rows with no row_hash use chit:<short_id>:none.';
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NAIVE_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;

function normalizePackTimestamp(iso) {
  const raw = String(iso || '').trim();
  if (!raw) return '';
  if (DATE_ONLY_RE.test(raw)) return `${raw}T00:00:00.000Z`;
  if (NAIVE_DATETIME_RE.test(raw)) return `${raw}Z`;
  return raw;
}

function collectedAtMs(row) {
  const ts = Date.parse(normalizePackTimestamp(row?.collected_at || ''));
  return Number.isFinite(ts) ? ts : null;
}

export function utcCollectedAt(iso) {
  const normalized = normalizePackTimestamp(iso);
  if (!normalized) return '';
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

function normalizePeriodBound(value) {
  if (value == null || value === '') return null;
  return utcCollectedAt(value) || String(value);
}

export function packPeriodBounds(book) {
  const from = book?.summary?.from ?? book?.coverage?.scope?.from ?? null;
  const to = book?.summary?.to ?? book?.coverage?.scope?.to ?? null;
  return {
    from: normalizePeriodBound(from),
    to: normalizePeriodBound(to),
    timezone: PACK_TIMEZONE,
    timestamp: PACK_TIMESTAMP,
  };
}

export function rowInPackPeriod(row, book, { keepUndated = false } = {}) {
  const { from, to } = packPeriodBounds(book);
  if (!from && !to) return true;
  const ts = collectedAtMs(row);
  if (ts == null) return keepUndated;
  const fromMs = from ? Date.parse(normalizePackTimestamp(from)) : null;
  const toMs = to ? Date.parse(normalizePackTimestamp(to)) : null;
  if (fromMs != null && Number.isFinite(fromMs) && ts < fromMs) return false;
  if (toMs != null && Number.isFinite(toMs) && ts > toMs) return false;
  return true;
}

function packPeriodRows(entries, book, opts = {}) {
  const rows = Array.isArray(entries) ? entries : [];
  return rows.filter((row) => rowInPackPeriod(row, book, opts));
}

function splitDecimal(value) {
  let raw = String(value ?? '0').trim();
  if (raw === '' || raw === '-' || raw === '+') raw = '0';
  let neg = false;
  if (raw.startsWith('-')) {
    neg = true;
    raw = raw.slice(1);
  } else if (raw.startsWith('+')) {
    raw = raw.slice(1);
  }
  if (!DECIMAL_RE.test(raw) && !DECIMAL_RE.test(`-${raw}`)) {
    return { units: 0n, scale: 0 };
  }
  const [whole, frac = ''] = raw.split('.');
  const digits = BigInt(`${whole}${frac}` || '0');
  return { units: neg ? -digits : digits, scale: frac.length };
}

function formatDecimalUnits(units, scale) {
  const neg = units < 0n;
  let abs = neg ? -units : units;
  let fracScale = scale;
  while (fracScale > 0 && abs % 10n === 0n) {
    abs /= 10n;
    fracScale -= 1;
  }
  const digits = abs.toString();
  if (fracScale === 0) return neg ? `-${digits}` : digits;
  const padded = digits.padStart(fracScale + 1, '0');
  const whole = padded.slice(0, padded.length - fracScale);
  const frac = padded.slice(padded.length - fracScale);
  const body = `${whole}.${frac}`;
  return neg ? `-${body}` : body;
}

/** Add two decimal strings with integer math. Never uses floating point. */
export function addDecimalStrings(left, right) {
  const a = splitDecimal(left);
  const b = splitDecimal(right);
  const scale = a.scale > b.scale ? a.scale : b.scale;
  const au = a.units * (10n ** BigInt(scale - a.scale));
  const bu = b.units * (10n ** BigInt(scale - b.scale));
  return formatDecimalUnits(au + bu, scale);
}

function sumDecimalStrings(values) {
  let total = '0';
  for (const value of values) total = addDecimalStrings(total, value || '0');
  return total;
}

export function packRowHash(row) {
  const candidates = [
    row?.row_hash,
    row?.book_chain?.row_hash,
  ];
  for (const value of candidates) {
    const match = String(value || '').trim().match(LEAF_HEX_RE);
    if (match) return match[1].toLowerCase();
  }
  return '';
}

export function passRowHashThrough(row) {
  if (!row || typeof row !== 'object') return row;
  const hash = packRowHash(row);
  if (!hash) return row;
  if (row.row_hash === hash) return row;
  return { ...row, row_hash: hash };
}

function packBookForExport(book) {
  const clean = stripSecrets(book && typeof book === 'object' ? book : {});
  const entries = Array.isArray(clean.entries) ? clean.entries.map(passRowHashThrough) : [];
  return { ...clean, entries };
}

function shortenUuidToken(value) {
  const text = String(value || '').trim();
  if (FULL_UUID_RE.test(text)) return text.slice(0, 8).toLowerCase();
  const prefixed = text.match(/^chit-([0-9a-f-]{36})$/i);
  if (prefixed && FULL_UUID_RE.test(prefixed[1])) return prefixed[1].slice(0, 8).toLowerCase();
  return '';
}

function cleanShortToken(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const uuid = shortenUuidToken(raw);
  if (uuid) return uuid;
  const canonical = canonicalShortReceiptId(raw);
  if (canonical) return canonical.replace(/^chit-/i, '');
  const cleaned = raw.replace(/^chit[:-]/i, '').replace(/[^A-Za-z0-9._-]/g, '');
  const nestedUuid = shortenUuidToken(cleaned);
  if (nestedUuid) return nestedUuid;
  return cleaned.slice(0, SHORT_ID_MAX);
}

export function financeShortId(row) {
  const explicit = row?.short_id != null ? String(row.short_id).trim() : '';
  if (explicit) {
    const cleaned = cleanShortToken(explicit);
    if (cleaned) return cleaned;
  }
  const task = cleanShortToken(row?.task_id);
  return task || 'unknown';
}

export function financeRowRef(row) {
  const hash = packRowHash(row);
  const tail = hash ? hash.slice(0, 16) : 'none';
  const overhead = 'chit:'.length + 1 + tail.length;
  const maxShort = Math.max(1, XERO_REFERENCE_MAX - overhead);
  let short = financeShortId(row);
  if (short.length > maxShort) short = short.slice(0, maxShort);
  return `chit:${short}:${tail}`;
}

function rowDecimalAmount(row) {
  const atomic = integerAtomicAmount(row);
  if (atomic == null) return '0';
  return atomicToUsdcDecimal(atomic) || '0';
}

function rowOutflowDecimal(row) {
  const amount = rowDecimalAmount(row);
  if (amount === '0') return '0';
  return isReturnedRefundRow(row) ? addDecimalStrings('0', `-${amount}`) : amount;
}

function isFinanceIncludedRow(row, book) {
  if (!isFinanceExportRow(row)) return false;
  if (!rowInPackPeriod(row, book)) return false;
  if (!bankStatementDate(row?.collected_at)) return false;
  if (!financeAmountDecimal(row)) return false;
  return true;
}

export function financeSkipClass(row, book = null) {
  if (isFinanceIncludedRow(row, book)) return null;
  if (!rowInPackPeriod(row, book, { keepUndated: true }) && collectedAtMs(row) != null) {
    return 'out_of_period';
  }
  const evidence = evidenceOf(row);
  if (evidence === 'refund_owed' || row?.refund_status === 'owed') return 'refund_owed';
  if (evidence === 'policy_blocked' || row?.event === 'policy_blocked') return 'blocked';
  if (
    evidence === 'openrouter_reported'
    || evidence === 'reported'
    || rowRail(row).toLowerCase() === 'reported'
  ) return 'reported';
  if (evidence === 'UNVERIFIED' || evidence === 'ARRIVAL_UNVERIFIED') return 'unverified';
  if (!isUsdcRail(row)) return 'other_rail';
  if (evidence === 'inflow_claimed' || row?.inflow_claim) return 'inflow';
  if (evidence === 'RECORDED_BY_SETTLE') return 'recorded';
  if (!bankStatementDate(row?.collected_at)) return 'invalid_date';
  if (row?.collected === false) return 'unverified';
  if (!integerAtomicAmount(row) || integerAtomicAmount(row) === '0') return 'invalid_amount';
  return evidence ? String(evidence) : 'other';
}

function emptyExcludedBucket() {
  return { count: 0, sum: '0' };
}

export function financeExportManifest(book) {
  const clean = packBookForExport(book);
  const entries = packPeriodRows(clean.entries, clean, { keepUndated: true });
  const bounds = packPeriodBounds(clean);
  const included = [];
  const excluded = {};
  const includedOutflows = [];
  const excludedOutflows = [];
  let missingRowHashCount = 0;
  let start = bounds.from;
  let end = bounds.to;
  for (const row of entries) {
    const utc = utcCollectedAt(row?.collected_at);
    if (utc) {
      if (!start || utc < start) start = utc;
      if (!end || utc > end) end = utc;
    }
    if (isFinanceIncludedRow(row, clean)) {
      const ref = financeRowRef(row);
      const missing = ref.endsWith(':none');
      if (missing) missingRowHashCount += 1;
      included.push({
        ref,
        ...(missing ? { missing_row_hash: true } : {}),
      });
      includedOutflows.push(rowOutflowDecimal(row));
      continue;
    }
    const skip = financeSkipClass(row, clean) || 'other';
    if (!excluded[skip]) excluded[skip] = emptyExcludedBucket();
    excluded[skip].count += 1;
    const outflow = excludedOutflowDecimal(row, skip);
    excluded[skip].sum = addDecimalStrings(excluded[skip].sum, outflow);
    excludedOutflows.push(outflow);
  }
  for (const required of ['reported', 'unverified', 'blocked', 'other_rail', 'refund_owed']) {
    if (!excluded[required]) excluded[required] = emptyExcludedBucket();
  }
  const includedSum = sumDecimalStrings(includedOutflows);
  const excludedSum = sumDecimalStrings(excludedOutflows);
  const total = addDecimalStrings(includedSum, excludedSum);
  const manifest = {
    schema: 'chit402.finance_export.v1',
    signed: false,
    ...(clean.sample === true ? { sample: true } : {}),
    period: {
      start: start ? (utcCollectedAt(start) || start) : null,
      end: end ? (utcCollectedAt(end) || end) : null,
      timezone: PACK_TIMEZONE,
      timestamp: PACK_TIMESTAMP,
    },
    row_count: included.length,
    sum: includedSum,
    rows: included,
    excluded,
    reconciliation: {
      included_sum: includedSum,
      excluded_sum: excludedSum,
      total_book_outflow: total,
      note: GAS_OUTSIDE_BOOK_NOTE,
    },
  };
  manifest.missing_row_hash_count = missingRowHashCount;
  if (missingRowHashCount > 0) {
    manifest.missing_row_hash_note = MISSING_ROW_HASH_NOTE;
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function fullBookIds(book) {
  const ids = [];
  for (const value of [book?.book_id, book?.coverage?.book_id, book?.coverage?.scope?.book_id]) {
    if (value == null || value === '') continue;
    const text = String(value);
    if (FULL_UUID_RE.test(text)) ids.push(text);
  }
  return ids;
}

export function assertPackPublicSafe(files, book, forbiddenSecrets = []) {
  const blob = (Array.isArray(files) ? files : []).map((file) => String(file?.data ?? '')).join('\n');
  for (const secret of forbiddenSecrets) {
    if (secret && blob.includes(String(secret))) {
      throw new Error('accountant pack refused: a secret would leak');
    }
  }
  if (secretString(blob)) {
    throw new Error('accountant pack refused: a secret would leak');
  }
  for (const bookId of fullBookIds(book)) {
    if (blob.includes(bookId)) {
      throw new Error('accountant pack refused: a full book id would leak');
    }
  }
}

export function weeklySpendCsv(entries, apiHost, book = null, receiptUrlFor = null) {
  const header = ['time', 'trust', 'payee', 'call', 'amount', 'rail', 'receipt_url'];
  const lines = [];
  if (book?.sample) lines.push('# Sample treasury. Not live money.');
  if (book && bookWeekIsPartial(book)) lines.push(`# ${packCoverageNote(book)}`);
  lines.push(header.join(','));
  for (const row of packPeriodRows(entries, book, { keepUndated: true })) {
    const evidence = evidenceOf(row);
    const cells = [
      utcCollectedAt(row?.collected_at) || row?.collected_at || '',
      humanTrustLabel(evidence),
      rowPayee(row),
      row?.route?.model || '',
      rowAmount(row),
      rowRail(row),
      packReceiptUrl(row, apiHost, receiptUrlFor),
    ].map(csvSafeCell);
    lines.push(cells.join(','));
  }
  return `${lines.join('\n')}\n`;
}

function isReturnedRefundRow(row) {
  if (row?.act !== 'refund') return false;
  if (row?.evidence === 'refund_owed' || row?.refund_status === 'owed' || row?.event === 'refund_owed') {
    return false;
  }
  return true;
}

function excludedOutflowDecimal(row, skip) {
  const outflow = rowOutflowDecimal(row);
  if (skip === 'refund_owed' && String(outflow).startsWith('-')) return String(outflow).slice(1);
  return outflow;
}

function rowShowsVerifiedCheck(row) {
  if (humanTrustLabel(evidenceOf(row)) !== 'Checked') return false;
  if (row?.collected === false) return false;
  const amount = integerAtomicAmount(row);
  return amount != null && amount !== '0';
}

function isUsdcRail(row) {
  return USDC_RAILS.has(rowRail(row).toLowerCase());
}

function integerAtomicAmount(row) {
  const amount = rowAmount(row);
  if (!amount || !ATOMIC_INT.test(amount)) return null;
  return amount;
}

/**
 * Checked paid USDC spend: collected or foreign_ingest, collected not false,
 * USDC rail, valid integer atomic amount. Reported, unverified, blocked,
 * inflow, and other rails stay out.
 */
export function isFinanceExportRow(row) {
  if (!row || typeof row !== 'object') return false;
  const evidence = evidenceOf(row);
  if (!CHECKED_PAID_EVIDENCE.has(evidence)) return false;
  if (row.collected === false) return false;
  if (!isUsdcRail(row)) return false;
  const amount = integerAtomicAmount(row);
  if (amount == null || amount === '0') return false;
  return true;
}

export function atomicToUsdcDecimal(atomic) {
  const raw = String(atomic ?? '').trim();
  if (!ATOMIC_INT.test(raw) && !/^-[1-9][0-9]*$/.test(raw)) return '';
  const n = BigInt(raw);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 1_000_000n;
  const frac = abs % 1_000_000n;
  const fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '');
  const body = fracStr ? `${whole.toString()}.${fracStr}` : whole.toString();
  return neg ? `-${body}` : body;
}

function bankStatementDate(iso) {
  const utc = utcCollectedAt(iso);
  if (!utc) return '';
  return `${utc.slice(0, 4)}/${utc.slice(5, 7)}/${utc.slice(8, 10)}`;
}

export function sellerRowForPack(row) {
  if (row?.sample === true) return row;
  return withoutLiveSample(row);
}

export function financeSellerName(row) {
  const seller = resolveSeller(sellerRowForPack(row));
  const name = seller?.display || '';
  return name || 'Unknown seller';
}

export function financeCostCenter(row, book = null) {
  const name = row?.agent_name != null ? String(row.agent_name).trim() : '';
  if (name) return name;
  if (row?.agent_id != null && String(row.agent_id).trim() !== '') return String(row.agent_id).trim();
  if (book?.agent_id != null && String(book.agent_id).trim() !== '') return String(book.agent_id).trim();
  return '';
}

function financeAmountDecimal(row) {
  const atomic = integerAtomicAmount(row);
  if (atomic == null) return '';
  const signed = isReturnedRefundRow(row) ? atomic : `-${atomic}`;
  return atomicToUsdcDecimal(signed);
}

function clipMemoField(text, max) {
  const value = String(text || '');
  if (max <= 0) return '';
  if (value.length <= max) return value;
  if (max === 1) return '…';
  return `${value.slice(0, max - 1)}…`;
}

function clipMemoBody(seller, costCenter, room) {
  if (!costCenter) return clipMemoField(seller, room);
  const body = `${seller} cost center ${costCenter}`;
  if (body.length <= room) return body;
  if (seller.length + ' cost center '.length < room) {
    const centerRoom = room - seller.length - ' cost center '.length;
    return `${seller} cost center ${clipMemoField(costCenter, centerRoom)}`;
  }
  return clipMemoField(seller, room);
}

function fitQuickbooksDescription(head, seller, costCenter, tail) {
  const body = `${seller}${costCenter ? ` cost center ${costCenter}` : ''}`;
  const full = `${head}${body}${tail}`;
  if (full.length <= QB_DESCRIPTION_MAX) return full;
  const room = QB_DESCRIPTION_MAX - head.length - tail.length;
  if (room < 0) return null;
  const clipped = `${head}${clipMemoBody(seller, costCenter, room)}${tail}`;
  return clipped.length <= QB_DESCRIPTION_MAX ? clipped : null;
}

function financeMemo(row, book, apiHost, receiptUrlFor, { includeRef = false } = {}) {
  const seller = financeSellerName(row);
  const costCenter = financeCostCenter(row, book);
  const url = packReceiptUrl(row, apiHost, receiptUrlFor);
  const kind = isReturnedRefundRow(row) ? 'Refund' : 'Paid';
  const parts = [kind, seller];
  if (costCenter) parts.push(`cost center ${costCenter}`);
  if (url) parts.push(url);
  const memo = parts.join(' ');
  if (!includeRef) return memo;
  const ref = financeRowRef(row);
  const wrapped = ` (Chit receipt ${ref})`;
  const head = `${kind} `;
  const withUrl = fitQuickbooksDescription(head, seller, costCenter, `${url ? ` ${url}` : ''}${wrapped}`);
  if (withUrl) return withUrl;
  if (url) {
    const withoutUrl = fitQuickbooksDescription(head, seller, costCenter, wrapped);
    if (withoutUrl) return withoutUrl;
  }
  const refTail = ref.length + 1 <= QB_DESCRIPTION_MAX ? ` ${ref}` : ref;
  const keptRef = fitQuickbooksDescription(head, seller, costCenter, refTail);
  if (keptRef && keptRef.includes(ref)) return keptRef;
  return ref.slice(0, QB_DESCRIPTION_MAX);
}

function financeExportRows(entries, book, apiHost, receiptUrlFor) {
  const rows = [];
  for (const raw of packPeriodRows(entries, book)) {
    const row = passRowHashThrough(raw);
    if (!isFinanceIncludedRow(row, book)) continue;
    const date = bankStatementDate(row?.collected_at);
    const amount = financeAmountDecimal(row);
    rows.push({
      date,
      amount,
      payee: financeSellerName(row),
      qbDescription: financeMemo(row, book, apiHost, receiptUrlFor, { includeRef: true }),
      xeroDescription: financeMemo(row, book, apiHost, receiptUrlFor, { includeRef: false }),
      reference: financeRowRef(row),
    });
  }
  return rows;
}

/**
 * QuickBooks Online 3-column bank CSV: Date, Description, Amount.
 * Spend is negative. A returned refund row is positive.
 */
export function quickbooksCsv(entries, apiHost, book = null, receiptUrlFor = null) {
  const lines = ['Date,Description,Amount'];
  for (const row of financeExportRows(entries, book, apiHost, receiptUrlFor)) {
    lines.push([
      csvSafeCell(row.date),
      csvSafeCell(row.qbDescription),
      csvAmountCell(row.amount),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Xero bank statement CSV: *Date, *Amount, Payee, Description, Reference.
 * Spend is negative. A returned refund row is positive.
 */
export function xeroCsv(entries, apiHost, book = null, receiptUrlFor = null) {
  const lines = ['*Date,*Amount,Payee,Description,Reference'];
  for (const row of financeExportRows(entries, book, apiHost, receiptUrlFor)) {
    lines.push([
      csvSafeCell(row.date),
      csvAmountCell(row.amount),
      csvSafeCell(row.payee),
      csvSafeCell(row.xeroDescription),
      csvSafeCell(row.reference),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function bookAuditJson(book, { apiHost, receiptUrlFor } = {}) {
  const clean = stripSecrets(book && typeof book === 'object' ? book : {});
  const entries = Array.isArray(clean.entries) ? clean.entries : [];
  return `${JSON.stringify({
    schema: 'chit402.accountant_pack.v1',
    ...(clean.sample === true ? { sample: true, note: 'Sample treasury. Not live money.' } : {}),
    agent_id: clean.agent_id ?? null,
    summary: allowSummary(clean.summary),
    coverage: allowCoverage(clean.coverage),
    rows: entries.map((row) => ({
      task_id: row?.task_id ?? null,
      collected_at: row?.collected_at ?? null,
      evidence: evidenceOf(row),
      trust: humanTrustLabel(evidenceOf(row)),
      payee: rowPayee(row) || null,
      hub: row?.route?.hub ?? null,
      model: row?.route?.model ?? null,
      amount: rowAmount(row) || null,
      rail: rowRail(row),
      receipt_url: packReceiptUrl(row, apiHost, receiptUrlFor) || null,
    })),
  }, null, 2)}\n`;
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function verifiedCheckHtml(row, url) {
  const ref = financeRowRef(row);
  const checked = rowShowsVerifiedCheck(row);
  const mark = checked
    ? `<span class="verified-check" aria-hidden="true">&#10003;</span>`
    : `<span class="unchecked-mark" aria-hidden="true">–</span>`;
  const missingHash = ref.endsWith(':none');
  const shownRef = missingHash ? ref.slice(0, -':none'.length) : ref;
  const hashNote = missingHash ? '<span class="hash-note">no log hash</span>' : '';
  const body = `<span class="mark-col">${mark}</span><small class="short-code">${esc(shownRef)}</small>${hashNote}`;
  if (url) {
    return `<a class="verified-link" href="${esc(url)}" title="${esc(shownRef)}">${body}</a>`;
  }
  return `<span class="verified-link" title="${esc(shownRef)}">${body}</span>`;
}

function receiptLinkHtml(url) {
  if (!url) return '';
  return `<a class="receipt-link" href="${esc(url)}" title="${esc(url)}">${esc(receiptPathLabel(url))}</a>`;
}

export function weeklyReportHtml(book, { summaryLine, apiHost, receiptUrlFor } = {}) {
  const entries = packPeriodRows(book?.entries, book, { keepUndated: true }).map(passRowHashThrough);
  const rows = entries.map((row) => {
    const evidence = evidenceOf(row);
    const url = packReceiptUrl(row, apiHost, receiptUrlFor);
    const check = verifiedCheckHtml(row, url);
    const receiptCell = url
      ? `${check}${receiptLinkHtml(url)}`
      : `${check}${book?.sample ? '<span class="sample-note">Sample row. No public receipt.</span>' : ''}`;
    const iso = utcCollectedAt(row?.collected_at) || row?.collected_at || '';
    const timeLabel = reportTimeLabel(row?.collected_at) || iso || 'Time unknown';
    return `<tr class="spend-row"><td data-label="Time" title="${esc(iso)}">${esc(timeLabel)}</td><td data-label="Trust">${esc(humanTrustLabel(evidence))}</td><td data-label="Payee">${esc(rowPayee(row))}</td><td data-label="Call">${esc(row?.route?.model || '')}</td><td data-label="Amount">${reportAmountHtml(row)}</td><td data-label="Rail">${esc(reportRailLabel(row))}</td><td data-label="Receipt" class="receipt-cell">${receiptCell}</td></tr>`;
  }).join('');
  const coverageNote = packCoverageNote(book);
  const sampleBanner = book?.sample ? '<p class="sample-banner">Sample treasury. Not live money.</p>' : '';
  const periodLabel = reportPeriodLabel(book, entries);
  const checkedTotal = reportCheckedTotals(entries);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>Chit402 weekly spend</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { max-width: 100%; }
  body { margin: 0 auto; padding: 1.5rem 1rem 2rem; max-width: 1100px; width: 100%; color: #16161c; background: #fff; font: 15px/1.5 Outfit, ui-sans-serif, system-ui, sans-serif; }
  .report-header { display: flex; gap: 0.85rem; align-items: center; margin-bottom: 1rem; }
  .brand-mark { flex: 0 0 auto; width: 44px; height: 44px; }
  .brand-copy { flex: 1 1 auto; min-width: 0; }
  .brand-copy h1 { margin: 0; font-size: 1.45rem; font-weight: 600; letter-spacing: -0.02em; }
  .period, .totals, .summary-line, .coverage-note, .sample-banner { margin: 0.15rem 0 0; color: #5a5f6b; }
  .totals { color: #16161c; font-weight: 500; }
  table { width: 100%; max-width: 100%; border-collapse: collapse; margin-top: 1.1rem; }
  th, td { border-bottom: 1px solid #e6e8ee; padding: 0.7rem 0.55rem; text-align: left; vertical-align: top; overflow-wrap: break-word; word-break: normal; }
  th { font-size: 0.72rem; font-weight: 500; letter-spacing: 0.04em; text-transform: uppercase; color: #6b7280; }
  td[data-label="Time"], td[data-label="Rail"] { white-space: nowrap; }
  td[data-label="Amount"] { white-space: nowrap; font-variant-numeric: tabular-nums; }
  td.receipt-cell { min-width: 16rem; }
  .short-code, .receipt-link { display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; overflow-wrap: normal; word-break: normal; vertical-align: bottom; }
  .sample-note { overflow-wrap: normal; word-break: normal; }
  .amount-unknown, .sample-note, .hash-note { color: #6b7280; }
  .hash-note { margin-left: 0.35rem; font-size: 12px; white-space: nowrap; }
  .mark-col { display: inline-flex; width: 1.1rem; justify-content: center; margin-right: 0.3rem; }
  .verified-check { color: #0a7a32; font-weight: 700; }
  .unchecked-mark { color: #8a8a8a; }
  .short-code { color: #333; font-family: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  a { color: #007a96; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .verified-link { display: inline-block; max-width: 100%; margin-right: 0.4rem; overflow: hidden; vertical-align: bottom; }
  .receipt-cell { max-width: 22rem; }
  .receipt-link { display: inline-block; max-width: 100%; }
  .legend { margin-top: 1rem; color: #6b7280; font-size: 0.82rem; }
  @media (max-width: 768px) {
    body { padding: 1rem 0.75rem 1.5rem; }
    table, thead, tbody, th, td, tr { display: block; width: 100%; max-width: 100%; }
    thead { display: none; }
    tr.spend-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "time amount" "payee payee" "trust trust" "receipt receipt"; gap: 0.2rem 0.6rem; width: 100%; max-width: 100%; border: 1px solid #e6e8ee; border-radius: 10px; margin: 0 0 0.75rem; padding: 0.7rem 0.75rem; }
    td { display: block; border: none; padding: 0; min-width: 0; max-width: 100%; }
    td::before { content: attr(data-label); display: block; font-size: 0.68rem; letter-spacing: 0.04em; text-transform: uppercase; color: #6b7280; }
    td[data-label="Time"] { grid-area: time; white-space: normal; }
    td[data-label="Amount"] { grid-area: amount; text-align: right; white-space: normal; }
    td[data-label="Payee"] { grid-area: payee; }
    td[data-label="Trust"] { grid-area: trust; }
    td[data-label="Receipt"] { grid-area: receipt; }
    td[data-label="Call"], td[data-label="Rail"] { display: none; }
    .receipt-cell { max-width: 100%; }
    .short-code, .receipt-link, .verified-link { max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  }
  @media print {
    html, body { overflow: visible; background: #fff; color: #000; width: auto; max-width: none; }
    body { margin: 0; padding: 0; }
    a, td, th, .period, .totals, .summary-line, .coverage-note, .sample-banner, .legend, .short-code, .amount-unknown, .sample-note, .hash-note, .verified-check, .unchecked-mark { color: #000; background: transparent; }
    table, thead, tbody, th, td, tr { display: block; width: 100%; max-width: 100%; }
    thead { display: none; }
    tr.spend-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "time amount" "payee payee" "trust trust" "call call" "rail rail" "receipt receipt"; gap: 0.15rem 0.6rem; width: 100%; max-width: 100%; border: 1px solid #ccc; margin: 0 0 0.55rem; padding: 0.45rem 0.55rem; break-inside: avoid; }
    td { display: block; border: none; padding: 0; min-width: 0; max-width: 100%; }
    td::before { content: attr(data-label); display: block; font-size: 0.68rem; letter-spacing: 0.04em; text-transform: uppercase; color: #444; }
    td[data-label="Time"] { grid-area: time; white-space: normal; }
    td[data-label="Amount"] { grid-area: amount; text-align: right; white-space: normal; }
    td[data-label="Payee"] { grid-area: payee; }
    td[data-label="Trust"] { grid-area: trust; }
    td[data-label="Call"] { grid-area: call; }
    td[data-label="Rail"] { grid-area: rail; }
    td[data-label="Receipt"] { grid-area: receipt; }
    td.receipt-cell { min-width: 0; }
    .receipt-cell, .receipt-link, .short-code { max-width: none; white-space: normal; overflow: visible; text-overflow: clip; }
  }
</style>
</head>
<body>
<header class="report-header">
${REPORT_LOGO_SVG}
<div class="brand-copy">
<h1>Weekly spend</h1>
<p class="period">${esc(periodLabel)}</p>
<p class="totals">${entries.length} ${entries.length === 1 ? 'row' : 'rows'} · Checked spend ${esc(checkedTotal)}</p>
</div>
</header>
${sampleBanner}
<p class="summary-line">${esc(summaryLine || 'This week.')}</p>
${coverageNote ? `<p class="coverage-note">${esc(coverageNote)}</p>` : ''}
<table>
<thead><tr><th>Time</th><th>Trust</th><th>Payee</th><th>Call</th><th>Amount</th><th>Rail</th><th>Receipt</th></tr></thead>
<tbody>${rows}</tbody>
</table>
<p class="legend">Checked means a collected payment. Self-reported means a signed claim with no collected payment. Could not check means the row is not proven. These totals are never mixed.</p>
</body>
</html>
`;
}

export function accountantReadme(book) {
  const coverageNote = packCoverageNote(book);
  const sampleNote = book?.sample
    ? 'Sample Accountant Pack. Not live money. Sample-only rows have no public receipt URL. quickbooks.csv and xero.csv contain sample data.\n\n'
    : '';
  const humanLine = 'Each bank row carries a reference anyone can look up. The CSV files do not prove that no rows were removed. A completeness check comes later.';
  return `Chit402 Accountant Pack

${sampleNote}This ZIP is a weekly spend pack for an accountant. It does not contain a session token or any other secret.
${coverageNote ? `\n${coverageNote}\n` : ''}
${humanLine}

Files
- weekly-spend.csv: one row per call. Amounts stay in the original units. Trust is Checked, Self-reported, or Could not check.
- quickbooks.csv: QuickBooks Online 3-column bank statement. Columns are Date, Description, Amount. Amounts are USDC. Spend is negative. A returned refund is positive. Only checked paid USDC rows are included.
- xero.csv: Xero bank statement. Columns are *Date, *Amount, Payee, Description, Reference. Amounts are USDC. Spend is negative. A returned refund is positive. Only checked paid USDC rows are included.
- manifest.json: unsigned export counts, sums, and row references. This file is not signed yet.
- book-audit.json: the same period as structured JSON.
- weekly-report.html: a printable summary. Open it in a browser.
- README.txt: this note.

Amounts are USDC. Dates in quickbooks.csv and xero.csv are UTC in YYYY/MM/DD form. The period uses collected_at in UTC. weekly-spend.csv, quickbooks.csv, and xero.csv use that same timestamp and timezone, so a row near the week boundary lands in the same period in each file. quickbooks.csv and xero.csv convert 6-decimal atomic units to exact decimal USDC. There is no cost center field on the book today, so the agent name or agent id is used as the cost center in the description. The receipt share URL is in the description. QuickBooks ends the description with the Chit receipt reference in parentheses. Xero keeps that reference in the Reference column. The CSV files do not prove that no rows were removed. A completeness check comes later. Rows left out of those two files, including reported, unverified, blocked, inflow, other rails, and rows with no valid date, are still in weekly-spend.csv. Owed refunds are not in these files and remain in weekly-spend.csv.

Check a receipt
  npx chit402-verify@latest <receipt-url>

Check a saved receipt file with no network
  npx chit402-verify@latest <receipt-file> --offline

Do not add the book session to email or to this pack.
`;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  const data = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes ?? ''));
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u16(n) {
  return Uint8Array.of(n & 0xff, (n >>> 8) & 0xff);
}
function u32(n) {
  return Uint8Array.of(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
}

function concat(parts) {
  const size = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function dosDateTime(date = new Date('2026-01-01T00:00:00.000Z')) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime = ((date.getUTCHours() & 0x1f) << 11) | ((date.getUTCMinutes() & 0x3f) << 5) | ((Math.floor(date.getUTCSeconds() / 2)) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getUTCMonth() + 1) & 0xf) << 5) | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

/** Store-only ZIP. Returns a Uint8Array. */
export function buildZipStore(files) {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = dosDateTime();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(String(file.name));
    const data = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
    const crc = crc32(data);
    const local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(dosTime),
      u16(dosDate),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      name,
      data,
    ]);
    const central = concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(dosTime),
      u16(dosDate),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralDir = concat(centrals);
  const eocd = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ]);
  return concat([...locals, centralDir, eocd]);
}

export function listZipNames(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const names = [];
  let i = 0;
  while (i + 30 <= bytes.length) {
    const sig = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    if (sig !== 0x04034b50) break;
    const nameLen = bytes[i + 26] | (bytes[i + 27] << 8);
    const extraLen = bytes[i + 28] | (bytes[i + 29] << 8);
    const size = bytes[i + 18] | (bytes[i + 19] << 8) | (bytes[i + 20] << 16) | (bytes[i + 21] << 24);
    const name = new TextDecoder().decode(bytes.slice(i + 30, i + 30 + nameLen));
    names.push(name);
    i += 30 + nameLen + extraLen + size;
  }
  return names;
}

export function readZipEntries(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const entries = [];
  let i = 0;
  while (i + 30 <= bytes.length) {
    const sig = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | ((bytes[i + 3] << 24) >>> 0);
    if (sig !== 0x04034b50) break;
    const nameLen = bytes[i + 26] | (bytes[i + 27] << 8);
    const extraLen = bytes[i + 28] | (bytes[i + 29] << 8);
    const size = (bytes[i + 18] | (bytes[i + 19] << 8) | (bytes[i + 20] << 16) | (bytes[i + 21] << 24)) >>> 0;
    const name = new TextDecoder().decode(bytes.slice(i + 30, i + 30 + nameLen));
    const data = bytes.slice(i + 30 + nameLen + extraLen, i + 30 + nameLen + extraLen + size);
    entries.push({ name, text: new TextDecoder().decode(data), data });
    i += 30 + nameLen + extraLen + size;
  }
  return entries;
}

export function buildAccountantPack(book, { apiHost, summaryLine, forbiddenSecrets = [], receiptUrlFor = null } = {}) {
  const clean = packBookForExport(book);
  const files = [
    { name: 'weekly-spend.csv', data: weeklySpendCsv(clean?.entries, apiHost, clean, receiptUrlFor) },
    { name: 'quickbooks.csv', data: quickbooksCsv(clean?.entries, apiHost, clean, receiptUrlFor) },
    { name: 'xero.csv', data: xeroCsv(clean?.entries, apiHost, clean, receiptUrlFor) },
    { name: 'manifest.json', data: financeExportManifest(clean) },
    { name: 'book-audit.json', data: bookAuditJson(clean, { apiHost, receiptUrlFor }) },
    { name: 'weekly-report.html', data: weeklyReportHtml(clean, { summaryLine, apiHost, receiptUrlFor }) },
    { name: 'README.txt', data: accountantReadme(clean) },
  ];
  assertPackPublicSafe(files, book, forbiddenSecrets);
  const zip = buildZipStore(files);
  const blobText = new TextDecoder().decode(zip);
  for (const secret of forbiddenSecrets) {
    if (secret && blobText.includes(String(secret))) {
      throw new Error('accountant pack refused: a secret would leak');
    }
  }
  return zip;
}
