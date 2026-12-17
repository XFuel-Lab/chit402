export const NO_PUBLIC_RECEIPT: string;
export const ANCHORING_STATUS: string;
export const ANCHORING_NOTE: string;
export const ANCHORING_NOTE_CLEAR: string;
export const BASE_UNRECEIPTED_COLUMN: string;

export type AuditCopyChain = 'base' | 'solana' | 'legacy' | 'unknown';

export interface AuditCopyRow {
  receipt_status?: string;
  explorer_url?: string | null;
  settlement_method?: string | null;
  counts_toward_total?: boolean;
  amount_atomic?: string;
}

export interface AuditCopyReport {
  query?: { kind?: string };
  coverage?: { chain?: string | null };
  transfers?: AuditCopyRow[];
}

export function auditTransferChain(
  row: AuditCopyRow | null | undefined,
  report?: AuditCopyReport | null,
): AuditCopyChain;

export function receiptStatusLabel(row: AuditCopyRow, report?: AuditCopyReport | null): string;

export function receiptMatchNote(note: string, report?: AuditCopyReport | null): string;

export function unreceiptedColumnLabel(report?: AuditCopyReport | null): string;
