/**
 * Client-side Accountant Pack. Builds a ZIP with store-only entries.
 * Never writes a session token, bearer token, or other secret.
 */
import { formatUsd } from './agentBookCore.mjs';
import { resolveSeller } from './bookSeller.mjs';
import { withoutLiveSample } from './sampleTreasury.mjs';

export const ACCOUNTANT_PACK_FILES = [
  'weekly-spend.csv',
  'quickbooks.csv',
  'xero.csv',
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

function stripSecrets(value) {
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
];
const COVERAGE_SCOPE_KEYS = ['book_id', 'from', 'to', 'limit'];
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

function reportAmount(row) {
  const amount = rowAmount(row);
  if (!amount) return '';
  const rail = rowRail(row).toLowerCase();
  if (rail === 'nano') return `${amount} nano`;
  if (rail && rail !== 'usdc') return `${amount} ${rail}`;
  return formatUsd(amount);
}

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

export function weeklySpendCsv(entries, apiHost, book = null, receiptUrlFor = null) {
  const header = ['time', 'trust', 'payee', 'call', 'amount', 'rail', 'receipt_url'];
  const lines = [];
  if (book?.sample) lines.push('# Sample treasury. Not live money.');
  if (book && bookWeekIsPartial(book)) lines.push(`# ${packCoverageNote(book)}`);
  lines.push(header.join(','));
  for (const row of Array.isArray(entries) ? entries : []) {
    const evidence = evidenceOf(row);
    const cells = [
      row?.collected_at || '',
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
  return row?.act === 'refund';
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
  const raw = String(iso || '').trim();
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}/${month}/${day}`;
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

function financeMemo(row, book, apiHost, receiptUrlFor) {
  const seller = financeSellerName(row);
  const costCenter = financeCostCenter(row, book);
  const url = packReceiptUrl(row, apiHost, receiptUrlFor);
  const kind = isReturnedRefundRow(row) ? 'Refund' : 'Paid';
  const parts = [kind, seller];
  if (costCenter) parts.push(`cost center ${costCenter}`);
  if (url) parts.push(url);
  return parts.join(' ');
}

function financeExportRows(entries, book, apiHost, receiptUrlFor) {
  const rows = [];
  for (const row of Array.isArray(entries) ? entries : []) {
    if (!isFinanceExportRow(row)) continue;
    const date = bankStatementDate(row?.collected_at);
    if (!date) continue;
    const amount = financeAmountDecimal(row);
    if (!amount) continue;
    rows.push({
      date,
      amount,
      payee: financeSellerName(row),
      description: financeMemo(row, book, apiHost, receiptUrlFor),
      reference: financeCostCenter(row, book),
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
      csvSafeCell(row.description),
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
      csvSafeCell(row.description),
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

export function weeklyReportHtml(book, { summaryLine, apiHost, receiptUrlFor } = {}) {
  const entries = Array.isArray(book?.entries) ? book.entries : [];
  const rows = entries.map((row) => {
    const evidence = evidenceOf(row);
    const url = packReceiptUrl(row, apiHost, receiptUrlFor);
    const receiptCell = url
      ? `<a href="${esc(url)}">${esc(url)}</a>`
      : (book?.sample ? 'Sample row. No public receipt.' : '');
    return `<tr><td>${esc(row?.collected_at || '')}</td><td>${esc(humanTrustLabel(evidence))}</td><td>${esc(rowPayee(row))}</td><td>${esc(row?.route?.model || '')}</td><td>${esc(reportAmount(row))}</td><td>${esc(rowRail(row))}</td><td>${receiptCell}</td></tr>`;
  }).join('');
  const coverageNote = packCoverageNote(book);
  const sampleBanner = book?.sample ? '<p>Sample treasury. Not live money.</p>' : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Chit402 weekly spend</title>
<style>
  body { font: 15px/1.45 system-ui, sans-serif; color: #111; max-width: 860px; margin: 2rem auto; padding: 0 1rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { border-bottom: 1px solid #ddd; padding: 0.4rem 0.35rem; text-align: left; }
  th { font-size: 0.75rem; text-transform: uppercase; color: #555; }
</style>
</head>
<body>
<h1>Weekly spend</h1>
${sampleBanner}
<p>${esc(summaryLine || 'This week.')}</p>
${coverageNote ? `<p>${esc(coverageNote)}</p>` : ''}
<table>
<thead><tr><th>Time</th><th>Trust</th><th>Payee</th><th>Call</th><th>Amount</th><th>Rail</th><th>Receipt</th></tr></thead>
<tbody>${rows}</tbody>
</table>
<p>Checked means a collected payment. Self-reported means a signed claim with no collected payment. Could not check means the row is not proven. These totals are never mixed.</p>
</body>
</html>
`;
}

export function accountantReadme(book) {
  const coverageNote = packCoverageNote(book);
  const sampleNote = book?.sample
    ? 'Sample Accountant Pack. Not live money. Sample-only rows have no public receipt URL. quickbooks.csv and xero.csv contain sample data.\n\n'
    : '';
  return `Chit402 Accountant Pack

${sampleNote}This ZIP is a weekly spend pack for an accountant. It does not contain a session token or any other secret.
${coverageNote ? `\n${coverageNote}\n` : ''}

Files
- weekly-spend.csv: one row per call. Amounts stay in the original units. Trust is Checked, Self-reported, or Could not check.
- quickbooks.csv: QuickBooks Online 3-column bank statement. Columns are Date, Description, Amount. Amounts are USDC. Spend is negative. A returned refund is positive. Only checked paid USDC rows are included.
- xero.csv: Xero bank statement. Columns are *Date, *Amount, Payee, Description, Reference. Amounts are USDC. Spend is negative. A returned refund is positive. Only checked paid USDC rows are included.
- book-audit.json: the same period as structured JSON.
- weekly-report.html: a printable summary. Open it in a browser.
- README.txt: this note.

Amounts are USDC. Dates in quickbooks.csv and xero.csv are UTC in YYYY/MM/DD form. quickbooks.csv and xero.csv convert 6-decimal atomic units to exact decimal USDC. There is no cost center field on the book today, so the agent name or agent id is used as the cost center in the description or reference. The receipt share URL is in the description. Rows left out of those two files, including reported, unverified, blocked, inflow, other rails, and rows with no valid date, are still in weekly-spend.csv. Owed refunds are not in these files and remain in weekly-spend.csv.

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
  const files = [
    { name: 'weekly-spend.csv', data: weeklySpendCsv(book?.entries, apiHost, book, receiptUrlFor) },
    { name: 'quickbooks.csv', data: quickbooksCsv(book?.entries, apiHost, book, receiptUrlFor) },
    { name: 'xero.csv', data: xeroCsv(book?.entries, apiHost, book, receiptUrlFor) },
    { name: 'book-audit.json', data: bookAuditJson(book, { apiHost, receiptUrlFor }) },
    { name: 'weekly-report.html', data: weeklyReportHtml(book, { summaryLine, apiHost, receiptUrlFor }) },
    { name: 'README.txt', data: accountantReadme(book) },
  ];
  const zip = buildZipStore(files);
  const blobText = new TextDecoder().decode(zip);
  for (const secret of forbiddenSecrets) {
    if (secret && blobText.includes(String(secret))) {
      throw new Error('accountant pack refused: a secret would leak');
    }
  }
  return zip;
}
