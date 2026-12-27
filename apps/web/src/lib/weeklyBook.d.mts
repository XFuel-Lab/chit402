export const WEEKLY_LIMIT: number;
export const PAYEE_LABEL_CAP: number;
export const WEEKLY_EMPTY_COPY: string;
export const WEEKLY_STAMPS_CAPTION: string;
export const WEEKLY_EXPORT_LIMIT_COPY: string;

export function isWeeklyBookView(view: string | null | undefined): boolean;
export function retainBookSearch(current: URLSearchParams | string | null | undefined): URLSearchParams;
export const BOOK_OPEN_COPY: string;
export const EXAMPLE_WEEK_LABEL: string;
export function weeklyHumanSummary(book: WeeklyBookBody | null | undefined): string;

export function pinWeeklyWindow(now?: number | string): { from: string; to: string };

export interface WeeklyRequestParams {
  agentId: number;
  session: string;
  from: string;
  to: string;
  format?: 'csv' | 'json' | 'html';
}

export interface WeeklyReadRequest {
  url: string;
  method: 'POST';
  headers: { 'Content-Type': string; 'X-XFuel-Session': string };
  body: {
    session: string;
    view: 'weekly';
    limit: number;
    from: string;
    to: string;
  };
}

export interface WeeklyExportRequest {
  url: string;
  method: 'GET';
  headers: { 'X-XFuel-Session': string };
}

export function weeklyBookReadRequest(apiV1: string, params: WeeklyRequestParams): WeeklyReadRequest;
export function weeklyBookExportRequest(apiV1: string, params: WeeklyRequestParams): WeeklyExportRequest;

export type WeeklyFetchError = 'unauth' | 'forbidden' | 'network' | 'parse';

export function bookErrorCopy(error: WeeklyFetchError | null | undefined): { title: string; body: string };

export interface WeeklySummary {
  from?: string | null;
  to?: string | null;
  spend_atomic?: string;
  payments?: number;
  vendors_paid?: number;
  receipts?: number;
  receipts_verified?: number;
  verified_percent?: number;
  top_payees?: Array<{
    payee?: string | null;
    spend_atomic?: string;
    payments?: number;
    nano_payments?: number;
  }>;
  payees_distinct?: number;
  payees_unlabeled?: number;
  payees_new?: number | null;
  payees_repeat?: number | null;
  owed_count?: number;
  owed_atomic?: string;
  owed_amount_unavailable_count?: number;
  blocked_count?: number;
}

export interface WeeklyCoverage {
  universe_count?: number | null;
  complete?: boolean;
  truncated?: boolean;
  enumerated_count?: number;
}

export interface WeeklyBookEntry {
  task_id?: string;
  payee?: string | null;
  collected_at?: string | null;
  route?: { hub?: string; model?: string };
  payment?: { ref?: string | null; rail?: string | null; amount?: string | null };
}

export interface WeeklyBookBody {
  agent_id?: number;
  entries?: WeeklyBookEntry[] | null;
  summary?: WeeklySummary | null;
  coverage?: WeeklyCoverage | null;
  totals?: { by_rail?: Record<string, { count?: number; amount?: string }> };
}

export function hasWeeklySummary(summary: WeeklySummary | null | undefined): boolean;

export interface PayeeLabel {
  display: string;
  title: string;
}

export function capPayeeLabel(value: string): PayeeLabel;
export function weeklyPayeeCell(entry: WeeklyBookEntry | null | undefined, weekly: boolean): PayeeLabel;
export function weeklyCallLabel(entry: WeeklyBookEntry | null | undefined): string;
export function weeklyAmountLabel(entry: WeeklyBookEntry | null | undefined): string;
export function weeklyTimeLabel(iso: string | null | undefined): string;
export function weeklySpendLabel(summary: WeeklySummary | null | undefined): string;
export function weeklyPaidCallsLabel(summary: WeeklySummary | null | undefined): string;

export interface PayeesTile {
  value: string;
  detail: string;
  caption: string;
}

export function weeklyPayeesTile(summary: WeeklySummary | null | undefined): PayeesTile;
export function weeklyReceiptsLabel(summary: WeeklySummary | null | undefined): string;
export function weeklyOwedLine(summary: WeeklySummary | null | undefined): string;

export interface TopPayeeRow {
  display: string;
  title: string;
  spend: string;
  payments: string;
}

export interface TopPayeesModel {
  unavailable: boolean;
  rows: TopPayeeRow[];
  more: string | null;
}

export function weeklyTopPayees(summary: WeeklySummary | null | undefined): TopPayeesModel;
export function weeklyNanoCount(book: WeeklyBookBody | null | undefined): number;
export function weeklyNanoCaption(book: WeeklyBookBody | null | undefined): string | null;
export function weeklyCoverageCopy(
  coverage: WeeklyCoverage | null | undefined,
  shownCount: number,
): string;
export function weeklyBoundsLabel(summary: WeeklySummary | null | undefined): { from: string; to: string };

export interface WeeklyScreenRow {
  key: string;
  taskId: string;
  time: string;
  payee: PayeeLabel;
  call: string;
  amount: string;
  trust: string;
}

export interface WeeklyScreenModel {
  weekly: boolean;
  column: 'PAYEE' | 'HUB';
  spend: string;
  paidCalls: string;
  payees: PayeesTile;
  receipts: string;
  owed: string;
  topPayees: TopPayeesModel;
  coverage: string;
  nano: string | null;
  stamps: string;
  bounds: { from: string; to: string };
  humanSummary: string;
  empty: boolean;
  rows: WeeklyScreenRow[];
}

export function weeklyScreenModel(book: WeeklyBookBody | null | undefined): WeeklyScreenModel;

export type WeeklyFetchResult =
  | { ok: true; data: WeeklyBookBody }
  | { ok: false; error: WeeklyFetchError; status?: number };

export function fetchWeeklyBook(
  apiV1: string,
  params: WeeklyRequestParams,
  fetchImpl?: typeof fetch,
): Promise<WeeklyFetchResult>;

export function fetchWeeklyExport(
  apiV1: string,
  params: WeeklyRequestParams,
  fetchImpl?: typeof fetch,
): Promise<
  | { ok: true; blob: Blob; filename?: string }
  | { ok: false; error: WeeklyFetchError; status?: number }
>;
