export const SIDECAR_CHIP: string;
export const SIDECAR_DRAWER_NOTE: string;
export const SIDECAR_SELLER_NOTE: string;
export const SIDECAR_OPENROUTER_NOTE: string;
export const SIDECAR_LABEL: string;
export const SIDECAR_UNAVAILABLE: string;

export function isSidecarReportedRow(row: unknown): boolean;
export function sidecarHostOf(row: unknown): string;
export function sidecarTokenLabel(value: unknown): string;
export function sidecarCostLabel(cost: unknown): string;
export function sidecarStatusPresentation(row: unknown): { label: string; className: string } | null;
export function sidecarUsageUnknown(usage: unknown): boolean;
export function generationIdOfOpenRouterRow(row: unknown): string;
export function sidecarAlsoReportedViaOpenRouter(row: unknown, rows: unknown): boolean;
export function sidecarRowsToTreasuryRows(rows: unknown, agentId: unknown): Array<Record<string, unknown> & { task_id: string; payment: { rail: string; ref: string; amount: string | null } }>;
export function mergeLiveBookRows(entries: unknown, sidecarRows: unknown, agentId: unknown): Array<Record<string, unknown> & { task_id?: string; payment?: { rail: string; ref: string; amount: string | null } }>;
export function reportedSidecarTotalLabel(total: unknown, rows?: unknown): string;
