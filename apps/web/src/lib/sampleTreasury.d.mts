export const SAMPLE_TREASURY_BANNER: string;
export const SAMPLE_TREASURY_NOTE: string;
export const SAMPLE_PACK_NOTE: string;
export const LIVE_RECEIPT_TASK_ID: string;
export const LIVE_RECEIPT_LEAF_HASH: string;
export const SHIPPED_SAMPLE_ROWS: Array<{ id: string; packId: string; taskId: string; seller: string; amountAtomic: string }>;
export const SHIPPED_SAMPLE_LIVE_ROW: { id: string; packId: string; taskId: string; seller: string; amountAtomic: string; leaf: string };
export const SAMPLE_ROOT_CAP_ATOMIC: string;

export interface SampleAgent {
  id: string;
  name: string;
  agentId: string;
  rail: string;
  capAtomic: string;
  paused: boolean;
  parentId: string | null;
  role: string;
}

export interface SampleLineageHop {
  agent_id: string;
  name: string;
  amount: string;
  rail: string;
  verified: boolean;
}

export interface TreasuryRow {
  task_id: string;
  agent_id?: string;
  agent_name?: string;
  parent_agent_id?: string | null;
  what_bought?: string;
  evidence?: string;
  collected?: boolean;
  collected_at?: string | null;
  route?: { hub?: string; model?: string; resource?: string };
  payment: {
    rail: string;
    ref: string;
    amount: string | null;
    payee?: string;
    payTo?: string;
    pay_to?: string;
    max_amount?: string;
    nonce?: string;
    auth_nonce?: string;
  };
  payee?: string;
  pay_to?: string;
  source?: string;
  kind?: string;
  job_kind?: string;
  merchant_name?: string;
  merchant?: string;
  merchant_domain?: string;
  endpoint?: string;
  max_amount?: string;
  authorized_max?: string;
  intent_id?: string;
  nonce?: string;
  auth_nonce?: string;
  cap_atomic?: string;
  lineage?: SampleLineageHop[];
  parent_ref?: string;
  authority?: { subject_handle?: string | null };
  act?: string;
  refund_status?: string;
  linked_refund_id?: string;
  refund?: { refund_status?: string; amount?: string | null; payment_ref?: string | null };
  trust_tier?: string;
  label?: string;
  requested_model?: string | null;
  response_model_reported?: string | null;
  terminal?: string | null;
  http_status?: number | null;
  finish_reason?: string | null;
  usage_reported?: {
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    total_tokens?: number | null;
    source?: string | null;
  };
  cost_reported?: { amount?: string; currency?: string } | null;
  upstream_origin?: string | null;
  upstream_gen_id?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  stored_at?: string | null;
  receipt_id?: string | null;
  call_id?: string | null;
}

export const SAMPLE_AGENTS: SampleAgent[];

export function sampleTreasuryEntries(now?: number): TreasuryRow[];
export function railLabel(rail: string | null | undefined): string;
export function periodPresetFromLabel(label: string | null | undefined): '24h' | '7d' | '30d' | 'all';
export function periodWindow(
  preset: string,
  now?: number,
): { from: string | null; to: string | null; label: string };
export function filterEntriesByPeriod<T extends { collected_at?: string | null }>(
  entries: T[],
  preset: string,
  now?: number,
  options?: { keepUndated?: boolean },
): T[];
export function payableAmount(row: TreasuryRow | null | undefined): bigint;
export function rowEvidence(row: TreasuryRow | null | undefined): string;
export function isVerifiedRow(row: TreasuryRow | null | undefined): boolean;
export function isPendingRow(row: TreasuryRow | null | undefined): boolean;
export function spendStatusLabel(row: TreasuryRow | null | undefined): string;
export function rowHidesAmount(row: TreasuryRow | null | undefined): boolean;
export function rowHidesReceipt(row: TreasuryRow | null | undefined): boolean;
export function proofDetailsForRow(row: TreasuryRow | null | undefined): TreasuryRow | null;
export function sumSpendAtomic(entries: TreasuryRow[]): string;
export function verifiedCoverage(entries: TreasuryRow[]): {
  receipts: number;
  verified: number;
  percent: number;
};
export function agentStatus(input: {
  spentAtomic: string;
  capAtomic: string;
  paused: boolean;
}): 'Active' | 'Near cap' | 'Paused';
export function spendPct(spentAtomic: string, capAtomic: string | null): number;
export function remainingAtomic(spentAtomic: string, capAtomic: string): string;
export function formatSpendUsd(atomic: string | null | undefined): string;
export function compactWhen(iso: string | null | undefined): string;
export function compactCopyLabel(copied: boolean): string;
export function sparklineBuckets(
  entries: TreasuryRow[],
  preset: string,
  now?: number,
  buckets?: number,
): Array<{ atomic: string; height: number }>;
export function applySampleAgentState(
  agents: SampleAgent[],
  patch: { id: string; paused?: boolean; capAtomic?: string },
): SampleAgent[];
export function sampleAgentRollup(
  agents: SampleAgent[],
  entries: TreasuryRow[],
): Array<SampleAgent & { spentAtomic: string; status: string; pct: number }>;
export function railsInEntries(entries: TreasuryRow[]): string[];
export function exceptionAlerts(input?: {
  agents?: Array<{ name: string; status?: string; paused?: boolean }>;
  entries?: TreasuryRow[];
}): string[];
export function withoutLiveSample(row: unknown): unknown;
export function liveEntriesToTreasuryRows(entries: unknown[], agentId?: string | number | null): TreasuryRow[];
export function sampleReceiptUrl(taskId: string, apiHost?: string): string;
export function sampleAccountantBook(entries: TreasuryRow[], now?: number): Record<string, unknown>;
