/**
 * CDP listing copy, defined once.
 *
 * Variant A is the service-level well-known description and OpenAPI
 * info.description. Variant B is the POST /v1/chat/completions 402
 * resource.description and that door's well-known resource description.
 * Shared default covers register, the board stamp, and any other paid
 * surface that does not set its own line. Chain wording comes from the
 * enabled payment networks, not from a hardcoded Base or Solana branch.
 */

/** Friendly names for known payment networks. Unknown ids stay CAIP-2. */
export const NETWORK_FRIENDLY_NAMES = Object.freeze({
  base: 'Base',
  'eip155:8453': 'Base',
  'base-sepolia': 'Base Sepolia',
  'eip155:84532': 'Base Sepolia',
  solana: 'Solana',
  'solana-mainnet': 'Solana',
  'mainnet-beta': 'Solana',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'Solana',
  'solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp': 'Solana',
  'solana-devnet': 'Solana Devnet',
  devnet: 'Solana Devnet',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'Solana Devnet',
  'solana:etwtrabzayq6imfeykouru166vu2xqa1': 'Solana Devnet',
  'arc-testnet': 'Arc Testnet',
  'eip155:5042002': 'Arc Testnet',
  arc: 'Arc',
  'eip155:5042': 'Arc',
});

const SHORT_TO_CAIP2 = Object.freeze({
  base: 'eip155:8453',
  'base-sepolia': 'eip155:84532',
  solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana-mainnet': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'mainnet-beta': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana-devnet': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  'arc-testnet': 'eip155:5042002',
  arc: 'eip155:5042',
});

/**
 * Friendly network name, or the CAIP-2 id when the network is unknown.
 * @param {string} network
 * @returns {string}
 */
export function friendlyNetworkName(network) {
  if (network == null || network === '') return '';
  const raw = String(network).trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (Object.hasOwn(NETWORK_FRIENDLY_NAMES, raw)) return NETWORK_FRIENDLY_NAMES[raw];
  if (Object.hasOwn(NETWORK_FRIENDLY_NAMES, lower)) return NETWORK_FRIENDLY_NAMES[lower];
  if (raw.includes(':')) return raw;
  if (Object.hasOwn(SHORT_TO_CAIP2, lower)) return SHORT_TO_CAIP2[lower];
  return raw;
}

/**
 * Join friendly names: "Base", "Base and Solana", "Base, Solana and Arc".
 * @param {string[]} names
 * @returns {string}
 */
export function joinNetworkNames(names) {
  const list = (names || []).filter(Boolean);
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/**
 * Payment-network phrase built from the enabled accepts list.
 * One network: "USDC on Base".
 * Two: "Multi-chain USDC (Base and Solana)".
 * Three or more: "Multi-chain USDC (Base, Solana and Arc Testnet)".
 * @param {string[]} networks
 * @returns {string}
 */
export function chainPhrase(networks) {
  const names = [];
  const seen = new Set();
  for (const network of networks || []) {
    const name = friendlyNetworkName(network);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  if (names.length === 0) return 'USDC';
  if (names.length === 1) return `USDC on ${names[0]}`;
  return `Multi-chain USDC (${joinNetworkNames(names)})`;
}

/**
 * Enabled payment networks in accepts order: primary rail, then Solana
 * when that rail is on and has a payTo. Does not change accepts.
 * @param {{ network?: string, solana?: { enabled?: boolean, payTo?: string, network?: string } }} [opts]
 * @returns {string[]}
 */
export function enabledPaymentNetworks(opts = {}) {
  const primary = opts.network || 'base';
  const networks = [primary];
  if (opts.solana?.enabled && opts.solana?.payTo) {
    networks.push(opts.solana.network || 'solana');
  }
  return networks;
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingVariantA(networks) {
  return 'A signed receipt for every paid agent call. Anyone can check who paid, to whom, how much and when. '
    + `$0.002 per receipt in ${chainPhrase(networks)}. No account required. Receipts are anchored on Base. `
    + 'Chit402 does not rate the API or the agent.';
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingVariantB(networks) {
  return 'OpenAI-compatible chat completions. Pay $0.002 per call in '
    + `${chainPhrase(networks)} and get the answer plus a signed receipt with a public verify_url: `
    + 'who paid, to whom, how much and when. Chit402 does not rate the API or the agent.';
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingSharedDefault(networks) {
  return `Pay per call in ${chainPhrase(networks)} and get a signed receipt anyone can check: `
    + 'who paid, to whom, how much and when. Open your book to see what every agent spent. '
    + 'Paying this host is real mainnet USDC.';
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingResponsesDescription(networks) {
  return 'Signed receipt for who paid which call. Responses API format: send model and input, '
    + `get the answer plus the same signed receipt with a public verify_url. ${chainPhrase(networks)}.`;
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingChatSummary(networks) {
  return `OpenAI-compatible chat completions. ${chainPhrase(networks)}.`;
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingResponsesSummary(networks) {
  return `Responses API format with a signed receipt. ${chainPhrase(networks)}.`;
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingA2aSummary(networks) {
  return `A2A agent card address with a signed receipt. ${chainPhrase(networks)}.`;
}

/**
 * @param {string[]} networks
 * @returns {string}
 */
export function listingTaskSummary(networks) {
  return `Task route with a signed receipt and status check. ${chainPhrase(networks)}.`;
}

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
