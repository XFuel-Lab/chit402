/**
 * CDP listing copy, defined once.
 *
 * Variant A is the service-level well-known description and OpenAPI
 * info.description. Variant B is the POST /v1/chat/completions 402
 * resource.description and that door's well-known resource description.
 * Other paid doors keep the shared default. Neither string uses an em dash.
 */

export const LISTING_VARIANT_A = 'A signed receipt for an agent\'s x402 payment. Anyone can check who paid, to whom, how much, and when, and that the payment stayed under the agent\'s cap. $0.002 per receipt, paid in USDC on Base. No account required. Once sealed, the receipt is anchored on Base. Chit does not rate the API or the agent.';

export const LISTING_VARIANT_B = 'POST /v1/chat/completions on api.chit402.com. Pay $0.002 USDC on Base and get a signed receipt plus a public verify_url for that payment. The receipt shows who paid, to whom, how much, and when, and that it stayed under the agent\'s cap. Once sealed, it is anchored on Base. Chit does not rate the API or the agent.';

/** Exact chat door. /a2a-message is a different resource. */
export const CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

/**
 * True only when the resource URL pathname is exactly /v1/chat/completions.
 * Query and hash are ignored. A trailing slash is not a match.
 * @param {string} resourceUrl
 * @returns {boolean}
 */
export function isChatCompletionsResource(resourceUrl) {
  if (resourceUrl == null || resourceUrl === '') return false;
  const raw = String(resourceUrl).trim();
  try {
    const url = raw.includes('://')
      ? new URL(raw)
      : new URL(raw, 'http://listing.invalid');
    return url.pathname === CHAT_COMPLETIONS_PATH;
  } catch {
    return false;
  }
}
