export const ACCEPTANCE_PACKET_SCHEMA: string;
export const REVIEW_UNAVAILABLE: string;
export const PACK_UNAVAILABLE: string;
export const REVIEW_SAVE_FAILED: string;
export const REVIEW_LOAD_FAILED: string;
export const REVIEW_IMMUTABLE: string;
export const REVIEW_NEEDS_WALLET: string;
export const REVIEW_NEEDS_DETAILS: string;
export const REVIEW_SAMPLE: string;
export const FLAG_NOTE_HASH_HINT: string;
export const FLAG_REASONS: ReadonlyArray<{ id: string; label: string }>;

export function txHashFromPaymentRef(ref: string | null | undefined): string | null;
export function sanitizeReceiptId(receiptId: string | number | null | undefined): string;
export function sanitizeDisputePackFilename(receiptId: string | number | null | undefined): string;
export function disputePackFilename(receiptId: string | number | null | undefined): string;
export function checkHrefForReceipt(receiptId: string | null | undefined): string;

export interface ProofCheck {
  key: string;
  label: string;
}

export function paidOnceState(row: unknown): ProofCheck;
export function verifiedOfflineState(row: unknown): ProofCheck;
export function paymentTxOf(row: unknown): string | null;
export function paymentLogIndexOf(row: unknown): number | null;
export function hasSharedTxSiblings(receiptRow: unknown, siblingRows?: unknown): boolean;
export function acceptanceRowsForReceipt(acceptanceRows: unknown, receiptRow: unknown, siblingRows?: unknown): unknown[];
export function acceptedState(receiptRow: unknown, acceptanceView: unknown, siblingRows?: unknown): ProofCheck;
export function proofStripState(receiptRow: unknown, acceptanceView: unknown, siblingRows?: unknown): {
  paidOnce: ProofCheck;
  verifiedOffline: ProofCheck;
  accepted: ProofCheck;
  checkHref: string;
};
export function proofStrip(receiptRow: unknown, acceptanceView: unknown, siblingRows?: unknown): ReturnType<typeof proofStripState>;
export function buildProofStrip(receiptRow: unknown, acceptanceView: unknown, siblingRows?: unknown): ReturnType<typeof proofStripState>;

export function isRefundRecord(row: unknown): boolean;
export function isRefundRow(row: unknown): boolean;
export function linkedRefundInfo(row: unknown, rows: unknown): {
  kind: 'none' | 'charge' | 'refund';
  originalId: string | null;
  refundId: string | null;
  label: string;
};

export function flagOffStatus(status: number): boolean;
export function reviewErrorMessage(status: number, fallback?: string): string;
export function packErrorMessage(status: number): string;

export function acceptanceReadRequest(apiV1: string, params: { agentId: number; session: string }): {
  url: string;
  method: 'GET';
  headers: { 'X-XFuel-Session': string };
};
export function acceptanceWriteRequest(apiV1: string, params: {
  agentId: number;
  session: string;
  kind: 'approve' | 'flag';
  body: Record<string, unknown>;
}): {
  url: string;
  method: 'POST';
  headers: { 'Content-Type': string; 'X-XFuel-Session': string };
  body: Record<string, unknown>;
};
export function disputePackRequest(apiV1: string, params: {
  agentId: number;
  session: string;
  receiptId: string;
}): {
  url: string;
  method: 'GET';
  headers: { 'X-XFuel-Session': string };
};

export function fetchAcceptanceView(
  apiV1: string,
  params: { agentId: number; session: string },
  fetchImpl?: typeof fetch,
): Promise<
  | { ok: true; data: { available: true; acceptance_summary: unknown; acceptance_rows: unknown[]; finalized_block: unknown } }
  | { ok: false; unavailable: boolean; status: number; message: string }
>;
export function saveAcceptanceReview(
  apiV1: string,
  params: { agentId: number; session: string; kind: 'approve' | 'flag'; body: Record<string, unknown> },
  fetchImpl?: typeof fetch,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; unavailable: boolean; status: number; message: string }
>;
export const fetchAcceptances: typeof fetchAcceptanceView;
export const submitAcceptance: typeof saveAcceptanceReview;
export function validateDisputePack(payload: unknown): { ok: true; packet: Record<string, unknown> } | { ok: false; error: string };
export function fetchDisputePack(
  apiV1: string,
  params: { agentId: number; session: string; receiptId: string },
  fetchImpl?: typeof fetch,
): Promise<
  | { ok: true; packet: Record<string, unknown>; filename: string }
  | { ok: false; unavailable: boolean; status: number; message: string }
>;
export const fetchDisputePacket: typeof fetchDisputePack;

export function receiptJwsFromPacket(packet: unknown): string | null;
export function paymentRefFromPacket(packet: unknown): { chain_id: number; tx_hash: string; log_index: number } | null;
export function sha256HexUtf8(value: string): Promise<string>;
export function isNonceHex(value: unknown): boolean;
export function randomNonceHex(): string;
export function acceptanceTypedData(input: Record<string, unknown>): Record<string, unknown>;
export function disputeTypedData(input: Record<string, unknown>): Record<string, unknown>;
export function approveBody(input: Record<string, unknown>): Record<string, unknown>;
export function flagBody(input: Record<string, unknown>): Record<string, unknown>;
export function pointsToForFlag(receiptRow: unknown, acceptanceView: unknown, receiptRef: string, siblingRows?: unknown): string;
export function downloadJsonFile(payload: unknown, filename: string): void;
