/**
 * /book receipt webhook helpers. Session stays in the request header.
 * The signing secret is never written to storage, a URL, or a log.
 */

export const BOOK_WEBHOOK_EVENTS = Object.freeze(['collected']);

export function bookWebhookErrorCopy(status, message) {
  if (status === 401 || status === 403) {
    return 'Open your book with the book key, then try again.';
  }
  if (status === 400) {
    const text = String(message || '').trim();
    if (/https/i.test(text)) return 'Use an https URL.';
    if (/credential/i.test(text)) return 'That URL cannot include a username or password.';
    if (/localhost|not allowed|blocked/i.test(text)) return 'That URL cannot be used. Use a public https address.';
    return text || 'Could not save that webhook URL.';
  }
  if (status === 404 || status === 503) {
    return 'Receipt sending is not available on this book yet.';
  }
  return 'Could not reach the gateway. Try again when online.';
}

export function lastDeliveryCopy(webhook) {
  if (!webhook || typeof webhook !== 'object') return 'No receipt has been sent yet.';
  const deliveries = Number(webhook.deliveries) || 0;
  const failures = Number(webhook.failures) || 0;
  if (deliveries === 0 && failures === 0 && webhook.lastStatus == null && !webhook.lastError) {
    return 'No receipt has been sent yet.';
  }
  if (webhook.lastError) {
    return 'The last receipt did not send.';
  }
  const status = Number(webhook.lastStatus);
  if (Number.isInteger(status) && status >= 200 && status < 300) {
    return 'The last receipt was sent.';
  }
  if (Number.isInteger(status) && status > 0) {
    return 'The last receipt did not send.';
  }
  if (failures > 0 && deliveries === 0) return 'The last receipt did not send.';
  if (deliveries > 0) return 'The last receipt was sent.';
  return 'No receipt has been sent yet.';
}

export function webhookHostCopy(webhook) {
  const host = webhook && typeof webhook.url_host === 'string' ? webhook.url_host.trim() : '';
  return host;
}

export function bookWebhookRequest(apiV1, { agentId, session, method = 'GET', url = null } = {}) {
  const base = String(apiV1 || '').replace(/\/$/, '');
  const headers = { 'X-XFuel-Session': session };
  const init = { method, headers };
  if (method === 'PUT' || method === 'POST') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify({
      url,
      events: [...BOOK_WEBHOOK_EVENTS],
      session,
    });
  } else if (method === 'DELETE') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify({ session });
  }
  return {
    url: `${base}/agents/${agentId}/book/webhook`,
    init,
  };
}

export function secretMustStayOffStorage(source) {
  const text = String(source || '');
  if (/localStorage/.test(text) && /secret/.test(text)) return false;
  if (/sessionStorage/.test(text) && /secret/.test(text)) return false;
  return true;
}
