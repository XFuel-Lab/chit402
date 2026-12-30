export const HOUSE_SELLER_NAME: string;
export const HOUSE_STAMP_ATOMIC: string;
export const HOUSE_PAYEE_ADDRESS: string;
export const REFUND_THROUGH_SELLER: string;
export const REFUND_THROUGH_OPENROUTER: string;
export const DOUBLE_CHARGE_FLAG: string;
export const DOUBLE_CHARGE_WINDOW_MS: number;
export const SELLER_LABEL: string;

export interface SellerView {
  kind: 'house' | 'openrouter' | 'merchant' | 'domain' | 'name' | 'address' | 'unknown';
  name: string;
  display: string;
  full: string;
  copyValue: string;
  isAddress: boolean;
}

export interface SellerLineModel {
  hidden: boolean;
  label: string;
  seller: SellerView;
  refundLine: string;
  sidecarNote?: string;
}

export interface BookCapContext {
  dailyCapAtomic?: string | null;
  hourlyCapAtomic?: string | null;
  bookCapAtomic?: string | null;
  cap?: string | null;
  spendCapAtomic?: string | null;
  daily_cap?: string | { limit?: string } | null;
  hourly_cap?: string | { limit?: string } | null;
  policy?: {
    daily_cap?: { limit?: string } | null;
    hourly_cap?: { limit?: string } | null;
  } | null;
  agentCaps?: Record<string, string> | null;
}

export function isPayeeAddress(value: unknown): boolean;
export function shortenPayeeAddress(value: unknown): string;
export function isOpenRouterBroadcastRow(row: unknown): boolean;
export function isHouseStampFee(row: unknown): boolean;
export function resolveSeller(row: unknown): SellerView;
export function sellerMatchKey(row: unknown): string;
export function sellerLineHidden(row: unknown): boolean;
export function refundOwnerLine(row: unknown): string;
export function sellerLineModel(row: unknown): SellerLineModel;
export function formatCapUsd(atomic: unknown): string;
export function capVsFinalLine(
  row: unknown,
  caps?: BookCapContext | null,
  options?: { publicPage?: boolean },
): string;
export function publicReceiptOmitsPrivateMoney(markup: unknown): boolean;
export function serializeBookMoneyView(
  row: unknown,
  caps?: BookCapContext | null,
  options?: { publicPage?: boolean },
): string;
export function doubleChargeIds(
  rows: unknown,
  windowMs?: number,
  options?: { maxSteps?: number; clock?: (row: unknown) => number },
): Set<string>;
export function rowHasDoubleChargeFlag(row: unknown, rows: unknown, windowMs?: number): boolean;
export function doubleChargeAlerts(rows: unknown, windowMs?: number): string[];
