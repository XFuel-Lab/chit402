export const ACCOUNTANT_PACK_FILES: string[];

export function canonicalShortReceiptId(taskId: string | null | undefined): string | null;
export function receiptShareUrl(taskId: string | null | undefined, apiHost?: string | null): string;
export function csvSafeCell(value: unknown): string;
export function csvAmountCell(value: unknown): string;
export function stripSecrets(value: unknown): unknown;
export function utcCollectedAt(iso: unknown): string;
export function packPeriodBounds(book: unknown): {
  from: string | null;
  to: string | null;
  timezone: string;
  timestamp: string;
};
export function rowInPackPeriod(
  row: unknown,
  book: unknown,
  opts?: { keepUndated?: boolean },
): boolean;
export function addDecimalStrings(left: unknown, right: unknown): string;
export function financeShortId(row: unknown): string;
export function packRowHash(row: unknown): string;
export function passRowHashThrough(row: unknown): unknown;
export function financeRowRef(row: unknown): string;
export function financeSkipClass(row: unknown, book?: unknown): string | null;
export function financeExportManifest(book: unknown): string;
export function assertPackPublicSafe(
  files: Array<{ name?: string; data?: unknown }>,
  book: unknown,
  forbiddenSecrets?: string[],
): void;
export function isFinanceExportRow(row: unknown): boolean;
export function atomicToUsdcDecimal(atomic: unknown): string;
export function sellerRowForPack(row: unknown): unknown;
export function financeSellerName(row: unknown): string;
export function financeCostCenter(row: unknown, book?: unknown): string;
export function quickbooksCsv(
  entries: unknown,
  apiHost?: string | null,
  book?: unknown,
  receiptUrlFor?: ((taskId: string, apiHost?: string | null) => string) | null,
): string;
export function xeroCsv(
  entries: unknown,
  apiHost?: string | null,
  book?: unknown,
  receiptUrlFor?: ((taskId: string, apiHost?: string | null) => string) | null,
): string;
export function humanTrustLabel(evidence: string | null | undefined): string;
export function bookWeekIsPartial(book: unknown): boolean;
export function weeklySpendCsv(
  entries: unknown,
  apiHost?: string | null,
  book?: unknown,
  receiptUrlFor?: ((taskId: string, apiHost?: string | null) => string) | null,
): string;
export function bookAuditJson(
  book: unknown,
  opts?: { apiHost?: string | null; receiptUrlFor?: ((taskId: string, apiHost?: string | null) => string) | null },
): string;
export function weeklyReportHtml(
  book: unknown,
  opts?: {
    summaryLine?: string;
    apiHost?: string | null;
    receiptUrlFor?: ((taskId: string, apiHost?: string | null) => string) | null;
  },
): string;
export function accountantReadme(book?: unknown): string;
export function crc32(bytes: Uint8Array | string): number;
export function buildZipStore(files: Array<{ name: string; data: string | Uint8Array }>): Uint8Array;
export function listZipNames(zipBytes: Uint8Array | ArrayBuffer): string[];
export function readZipEntries(
  zipBytes: Uint8Array | ArrayBuffer,
): Array<{ name: string; text: string; data: Uint8Array }>;
export function buildAccountantPack(
  book: unknown,
  opts?: {
    apiHost?: string | null;
    summaryLine?: string;
    forbiddenSecrets?: string[];
    receiptUrlFor?: ((taskId: string, apiHost?: string | null) => string) | null;
  },
): Uint8Array;
