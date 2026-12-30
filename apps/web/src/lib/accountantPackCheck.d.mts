export const PACK_CHECK_FILES: string[];
export const COMPLETENESS_NOTE: string;
export const STATUS_CHECKED: string;
export const STATUS_COULD_NOT: string;
export const STATUS_NO_RECEIPT: string;

export function stripBom(text: unknown): string;
export function parseCsv(text: unknown): { ok: boolean; error: string; rows: string[][] };
export function parsePackRef(value: unknown): {
  ref: string;
  shortId: string;
  leaf: string;
  missingHash: boolean;
} | null;
export function refFromQuickbooksDescription(description: unknown): ReturnType<typeof parsePackRef>;
export function receiptIdFromUrl(url: unknown): string;
export function parseWeeklySpendCsv(text: unknown): { ok: boolean; error: string; rows: unknown[] };
export function parseQuickbooksCsv(text: unknown): { ok: boolean; error: string; rows: unknown[] };
export function parseXeroCsv(text: unknown): { ok: boolean; error: string; rows: unknown[] };
export function parseManifest(text: unknown): { ok: boolean; error: string; manifest: Record<string, unknown> | null };
export function decimalToAtomic(value: unknown): string;
export function readPackFiles(files: unknown): {
  ok: boolean;
  error: string;
  files: Record<string, string>;
  errors: string[];
};
export function checkedTotals(rows: unknown): {
  spend: { USDC: string; USD: string };
  refunds: { USDC: string; USD: string };
};
export function reconcilePack(files: Record<string, string>): {
  ok: boolean;
  match: boolean;
  notes: string[];
  manifest: Record<string, unknown> | null;
};
export function collectCheckRows(files: Record<string, string>): unknown[];
export function receiptAmountAtomic(receipt: unknown): string;
export function receiptMatchesRow(receipt: unknown, row: unknown): boolean;
export function publicReceiptUrl(shortId: unknown, apiHost?: string | null): string;
export function fetchPublicReceipt(
  row: unknown,
  opts?: { fetchImpl?: typeof fetch; apiHost?: string },
): Promise<{ kind: string; receipt: unknown }>;
export function classifyRow(
  row: unknown,
  fetchResult: unknown,
  opts?: { sample?: boolean },
): { status: string; note: string };
export function checkPackFiles(
  files: unknown,
  opts?: { fetchImpl?: typeof fetch; apiHost?: string },
): Promise<{
  ok: boolean;
  error: string;
  summary: string;
  rows: Array<{
    ref: string;
    payee: string;
    amount: string;
    asset: string;
    status: string;
    note: string;
  }>;
  reconciliation: { match: boolean; notes: string[] };
  completeness: string;
  totals: {
    spend: { USDC: string; USD: string };
    refunds: { USDC: string; USD: string };
  };
  sample?: boolean;
}>;
export function packCheckView(result: unknown): {
  summary: string;
  spend: string;
  refunds: string;
  completeness: string;
  reconciliation: string[];
  rows: Array<{ ref: string; payee: string; amount: string; asset: string; status: string; note: string }>;
  error: string;
};
