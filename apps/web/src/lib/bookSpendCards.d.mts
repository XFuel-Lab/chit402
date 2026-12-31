export const SPEND_CARD_MOBILE_MAX_PX: number;
export const SPEND_CARD_DESKTOP_MIN_PX: number;
export const SPEND_CARD_TAP_MIN_PX: number;

export function formatSpendCardUsd(atomic: unknown): string;
export function spendCardRewriteUsd(text: unknown): string;
export function applySpendCardCapLine(
  rawCapLine: string,
  rewriteCapLine?: ((line: string) => string) | null,
): string;

export function isSpendCardMobileWidth(width: unknown): boolean;
export function nextSpendCardExpandedId(currentId: unknown, taskId: unknown): string | null;
export function spendCardIsExpanded(expandedId: unknown, taskId: unknown): boolean;
export function spendCardAgentName(row: unknown): string;
export function spendCardWhatBought(row: unknown): string;
export function spendCardAmountText(
  row: unknown,
  hideAmount: boolean,
  formatAmount?: (amount: string | null | undefined) => string,
): string;
export function spendCardIsSample(
  row: { task_id?: string } | null | undefined,
  canVerify?: ((taskId: string) => boolean) | null,
): boolean;
export function spendCardPanelId(taskId: unknown): string;
export function spendCardToggleLabel(
  row: unknown,
  expanded: boolean,
  detail?: {
    amount?: string;
    status?: string;
    when?: string;
    rail?: string;
    sample?: boolean;
  },
): string;
export function spendCardWhen(iso: unknown, now?: number): string;
