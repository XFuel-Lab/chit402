export const BOOK_WEBHOOK_EVENTS: readonly string[];

export function bookWebhookErrorCopy(status: number | null | undefined, message?: string | null): string;
export function lastDeliveryCopy(webhook: unknown): string;
export function webhookHostCopy(webhook: unknown): string;
export function bookWebhookRequest(
  apiV1: string,
  params?: {
    agentId?: number;
    session?: string;
    method?: string;
    url?: string | null;
  },
): { url: string; init: { method: string; headers: Record<string, string>; body?: string } };
export function secretMustStayOffStorage(source: unknown): boolean;
