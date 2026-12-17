/**
 * Display copy for a public spend audit receipt miss.
 *
 * The report stores one status string for every by-tx 404. A Base miss can
 * still be anchoring. Solana rows and legacy rows use the shorter 404 label.
 * This module does not change the report.
 */

export const NO_PUBLIC_RECEIPT = 'No public receipt (HTTP 404)';
export const ANCHORING_STATUS = 'no released receipt yet (may still be anchoring)';
export const ANCHORING_NOTE = 'A 404 is no released receipt yet (may still be anchoring).';
export const ANCHORING_NOTE_CLEAR = 'A 404 means no public receipt for that transfer.';
export const BASE_UNRECEIPTED_COLUMN = 'No released receipt yet';

const MISS_STATUS = new Set([ANCHORING_STATUS, 'unreceipted']);
const BASE_RAILS = new Set(['eip3009', 'erc20_transfer', 'erc20_transfer_from']);
const BASE_EXPLORER = 'https://basescan.org/tx/';
const SOLANA_EXPLORER = 'https://solscan.io/tx/';

function chainFromRow(row) {
  const explorer = typeof row?.explorer_url === 'string' ? row.explorer_url : '';
  const method = typeof row?.settlement_method === 'string' ? row.settlement_method : '';
  const base = explorer.startsWith(BASE_EXPLORER) || BASE_RAILS.has(method);
  const solana = explorer.startsWith(SOLANA_EXPLORER) || method.startsWith('spl_');
  if (base && solana) return 'unknown';
  if (base) return 'base';
  if (solana) return 'solana';
  return null;
}

/**
 * Report-level chain when the row itself has no explorer or settlement rail.
 * `query.kind` and `coverage.chain` are what the Base and Solana builders set.
 * A disagreement, or any other kind, is not called Base.
 * @param {object | null | undefined} report
 * @returns {'base' | 'solana' | 'legacy' | null}
 */
function reportChain(report) {
  const kind = report?.query?.kind;
  const coverage = typeof report?.coverage?.chain === 'string' ? report.coverage.chain : '';
  const fromKind = kind === 'base' ? 'base' : kind === 'solana' ? 'solana' : null;
  const fromCoverage = coverage === 'eip155:8453'
    ? 'base'
    : coverage.startsWith('solana:')
      ? 'solana'
      : null;
  if (fromKind && fromCoverage && fromKind !== fromCoverage) return null;
  if (fromKind || fromCoverage) return fromKind || fromCoverage;
  return 'legacy';
}

/**
 * Base, Solana, or legacy for one transfer.
 * Row explorer and settlement rail win. A row with neither inherits a
 * single-chain report. A mixed report does not guess.
 * @param {object | null | undefined} row
 * @param {object | null | undefined} report
 * @returns {'base' | 'solana' | 'legacy' | 'unknown'}
 */
export function auditTransferChain(row, report) {
  const own = chainFromRow(row);
  if (own) return own;
  const others = new Set();
  for (const transfer of report?.transfers || []) {
    if (transfer === row) continue;
    const chain = chainFromRow(transfer);
    if (chain) others.add(chain);
  }
  if (others.size > 1) return 'unknown';
  if (others.size === 1) return [...others][0];
  return reportChain(report) || 'unknown';
}

function countsAsUnreceipted(row) {
  if (!MISS_STATUS.has(row?.receipt_status)) return false;
  if (row.counts_toward_total === false) return false;
  if (row.counts_toward_total === true) return true;
  if (typeof row.amount_atomic === 'string' && /^[0-9]+$/.test(row.amount_atomic)) {
    return BigInt(row.amount_atomic) > 0n;
  }
  return true;
}

function missKeepsAnchoringCopy(row, report) {
  const chain = auditTransferChain(row, report);
  return chain === 'base' || chain === 'unknown';
}

/**
 * Solana and legacy misses read as no public receipt. Base keeps the report text.
 * @param {object} row
 * @param {object | null | undefined} report
 */
export function receiptStatusLabel(row, report) {
  const status = typeof row?.receipt_status === 'string' ? row.receipt_status : '';
  if (!MISS_STATUS.has(status)) return status;
  if (missKeepsAnchoringCopy(row, report)) return status;
  return NO_PUBLIC_RECEIPT;
}

/**
 * Swap the anchoring sentence only when the unreceipted set has no Base row.
 * @param {string} note
 * @param {object | null | undefined} report
 */
export function receiptMatchNote(note, report) {
  const text = typeof note === 'string' ? note : '';
  const keep = (report?.transfers || []).some((row) => countsAsUnreceipted(row) && missKeepsAnchoringCopy(row, report));
  if (keep) return text;
  return text.split(ANCHORING_NOTE).join(ANCHORING_NOTE_CLEAR);
}

function reportHasBaseRow(report) {
  const transfers = report?.transfers || [];
  if (transfers.some((row) => auditTransferChain(row, report) === 'base')) return true;
  const kind = report?.query?.kind;
  const coverage = report?.coverage?.chain;
  if (kind === 'solana') return false;
  if (typeof coverage === 'string' && coverage.startsWith('solana:') && kind !== 'base') return false;
  return kind === 'base' || coverage === 'eip155:8453';
}

/**
 * The unreceipted column. Base reports, and any unreceipted set that includes
 * a Base row, use a label that does not read as a finished miss.
 * @param {object | null | undefined} report
 */
export function unreceiptedColumnLabel(report) {
  const transfers = report?.transfers || [];
  const misses = transfers.filter(countsAsUnreceipted);
  if (misses.some((row) => missKeepsAnchoringCopy(row, report))) return BASE_UNRECEIPTED_COLUMN;
  const hasNonBase = transfers.some((row) => {
    const chain = auditTransferChain(row, report);
    return chain === 'solana' || chain === 'legacy';
  });
  if (reportHasBaseRow(report) && !hasNonBase) return BASE_UNRECEIPTED_COLUMN;
  if (reportHasBaseRow(report) && misses.length === 0) return BASE_UNRECEIPTED_COLUMN;
  return NO_PUBLIC_RECEIPT;
}
