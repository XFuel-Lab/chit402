/**
 * /book receipt webhook panel stays off until the hardened gateway is
 * deployed. The switch is a single boolean and defaults to off.
 */
export const BOOK_WEBHOOK_PANEL = false;

export function bookWebhookPanelEnabled(flag = BOOK_WEBHOOK_PANEL) {
  return flag === true;
}

export function bookWebhookPanelSurface({
  enabled = BOOK_WEBHOOK_PANEL,
  sampleOnly = false,
  live = false,
} = {}) {
  const on = bookWebhookPanelEnabled(enabled);
  return {
    showPanel: on && live === true && sampleOnly !== true,
    fetchWebhook: on && live === true && sampleOnly !== true,
  };
}
