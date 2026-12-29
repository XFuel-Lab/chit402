export const BOOK_WEBHOOK_PANEL: boolean;

export function bookWebhookPanelEnabled(flag?: boolean): boolean;

export interface BookWebhookPanelSurfaceInput {
  enabled?: boolean;
  sampleOnly?: boolean;
  live?: boolean;
}

export interface BookWebhookPanelSurface {
  showPanel: boolean;
  fetchWebhook: boolean;
}

export function bookWebhookPanelSurface(input?: BookWebhookPanelSurfaceInput): BookWebhookPanelSurface;
