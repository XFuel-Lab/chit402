/**
 * Human receipt targets for chit402-verify.
 *
 * Known Chit402 share, check, and receipt URLs collapse to a receipt id and
 * the trusted API JSON endpoint. Untrusted hosts and schemes stay on the
 * existing fetch and allowlist path. This file does not verify a receipt.
 */

export const RECEIPT_FULL_ID_RE = /^(chit|xfuel)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RECEIPT_SHORT_ID_RE = /^(chit|xfuel)-[0-9a-f]{8}$/i;

export const CHIT402_API_ORIGIN = 'https://api.chit402.com';
export const CHIT402_RECEIPT_HOSTS = ['api.chit402.com', 'www.chit402.com', 'chit402.com'] as const;

export type ReceiptTargetKind = 'json' | 'url' | 'id' | 'stdin' | 'other';

export type NormalizedReceiptTarget = {
  kind: ReceiptTargetKind;
  /** Trimmed original text. File paths keep the trimmed path. */
  text: string;
  /** Full or short receipt id when the input names one. */
  id: string | null;
  shortId: boolean;
  /**
   * Fetch this URL for the receipt JSON. Null when the caller should keep
   * the existing URL or file path.
   */
  fetchUrl: string | null;
  /** Origin used to resolve a short id. Null when no rewrite applies. */
  resolveOrigin: string | null;
  rewritten: boolean;
};

export function trimReceiptTarget(raw: unknown): string {
  return String(raw ?? '').trim();
}

export function isFullReceiptId(value: unknown): boolean {
  return typeof value === 'string' && RECEIPT_FULL_ID_RE.test(value.trim());
}

export function isShortReceiptId(value: unknown): boolean {
  return typeof value === 'string' && RECEIPT_SHORT_ID_RE.test(value.trim());
}

export function isReceiptIdInput(value: unknown): boolean {
  return isFullReceiptId(value) || isShortReceiptId(value);
}

export function canonicalReceiptId(value: string): string {
  return value.trim();
}

/** URL.pathname and searchParams already decode once. Do not decode again. */
function idFromUrlPart(raw: string): string | null {
  const id = raw.trim();
  return isReceiptIdInput(id) ? id : null;
}

function receiptIdPrefix(value: string): string | null {
  const match = /^(?:chit|xfuel)-([0-9a-f]{8})/i.exec(value.trim());
  return match ? match[1].toLowerCase() : null;
}

/** A short id and a full id name the same receipt when the 8-hex prefixes match. */
export function shortIdMatchesFullId(shortId: string, fullId: string): boolean {
  if (!isShortReceiptId(shortId) || !isFullReceiptId(fullId)) return false;
  const left = receiptIdPrefix(shortId);
  const right = receiptIdPrefix(fullId);
  return left != null && left === right;
}

function hostAllowedForRewrite(url: URL): boolean {
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'https:') {
    if (url.port && url.port !== '443') return false;
    return (CHIT402_RECEIPT_HOSTS as readonly string[]).includes(host);
  }
  if (url.protocol === 'http:') {
    if (url.port && url.port !== '80' && !/^[0-9]+$/.test(url.port)) return false;
    return host === '127.0.0.1' || host === 'localhost';
  }
  return false;
}

function rewriteOrigin(url: URL): string | null {
  if (!hostAllowedForRewrite(url)) return null;
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'https:' && (CHIT402_RECEIPT_HOSTS as readonly string[]).includes(host)) {
    return CHIT402_API_ORIGIN;
  }
  if (url.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return url.origin;
  }
  return null;
}

function pathReceiptId(pathname: string): { id: string; share: boolean } | null {
  const trimmed = pathname.replace(/\/+$/, '') || '/';
  const share = /^\/r\/([^/]+)$/i.exec(trimmed);
  if (share) {
    const id = idFromUrlPart(share[1] || '');
    return id ? { id, share: true } : null;
  }
  const receipt = /^\/receipt\/([^/]+)$/i.exec(trimmed);
  if (receipt) {
    const id = idFromUrlPart(receipt[1] || '');
    return id ? { id, share: false } : null;
  }
  return null;
}

function checkQueryId(url: URL): string | null {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path.toLowerCase() !== '/check') return null;
  const ids = url.searchParams.getAll('id');
  if (ids.length !== 1) return null;
  const raw = ids[0];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return idFromUrlPart(raw);
}

export function receiptJsonUrlForId(origin: string, id: string): string {
  return `${origin.replace(/\/+$/, '')}/receipt/${encodeURIComponent(id)}?format=json`;
}

export function receiptProbeUrlForId(origin: string, id: string): string {
  return `${origin.replace(/\/+$/, '')}/receipt/${encodeURIComponent(id)}`;
}

/**
 * Read a receipt id from a bare id or a known Chit402 URL.
 * Unknown hosts return null so a caller cannot treat them as ids.
 */
export function receiptIdFromKnownTarget(raw: string): string | null {
  const text = trimReceiptTarget(raw);
  if (isReceiptIdInput(text)) return text;
  if (!/^https?:\/\//i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!rewriteOrigin(url)) return null;
  const fromPath = pathReceiptId(url.pathname);
  if (fromPath) return fromPath.id;
  return checkQueryId(url);
}

export function classifyNormalizedReceiptInput(raw: string): ReceiptTargetKind {
  const input = trimReceiptTarget(raw);
  if (input === '-') return 'stdin';
  if (input.startsWith('{') || input.startsWith('[')) return 'json';
  if (/^https?:\/\//i.test(input)) return 'url';
  if (isReceiptIdInput(input)) return 'id';
  return 'other';
}

/**
 * Normalize one CLI or library target.
 * Known Chit402 web URLs rewrite to the API receipt JSON URL.
 * A loopback `/r/` or `/check?id=` URL rewrites to that origin's `/receipt/`.
 * Any other http(s) URL is left unchanged.
 */
export function normalizeReceiptTarget(raw: string): NormalizedReceiptTarget {
  const text = trimReceiptTarget(raw);
  const kind = classifyNormalizedReceiptInput(text);
  const empty: NormalizedReceiptTarget = {
    kind,
    text,
    id: null,
    shortId: false,
    fetchUrl: null,
    resolveOrigin: null,
    rewritten: false,
  };
  if (kind === 'id') {
    const shortId = isShortReceiptId(text);
    return {
      ...empty,
      id: text,
      shortId,
      fetchUrl: shortId ? null : receiptJsonUrlForId(CHIT402_API_ORIGIN, text),
      resolveOrigin: shortId ? CHIT402_API_ORIGIN : null,
    };
  }
  if (kind !== 'url') return empty;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return empty;
  }
  const origin = rewriteOrigin(url);
  if (!origin) return empty;
  const fromPath = pathReceiptId(url.pathname);
  const checkId = fromPath ? null : checkQueryId(url);
  const id = fromPath?.id ?? checkId;
  if (!id) return empty;
  const host = url.hostname.toLowerCase();
  const apiReceipt = url.protocol === 'https:'
    && host === 'api.chit402.com'
    && fromPath != null
    && fromPath.share === false;
  const loopbackReceipt = url.protocol === 'http:'
    && (host === '127.0.0.1' || host === 'localhost')
    && fromPath != null
    && fromPath.share === false;
  // Keep the caller's API or loopback /receipt/ URL, including query and slash.
  if ((apiReceipt || loopbackReceipt) && isFullReceiptId(id)) {
    return {
      ...empty,
      id,
      shortId: false,
      fetchUrl: null,
      resolveOrigin: null,
      rewritten: false,
    };
  }
  const shortId = isShortReceiptId(id);
  return {
    ...empty,
    id,
    shortId,
    fetchUrl: shortId ? null : receiptJsonUrlForId(origin, id),
    resolveOrigin: shortId ? origin : null,
    rewritten: true,
  };
}

/** Location of a short-id redirect, accepted only on the same origin, a full receipt path, and a matching 8-hex prefix. */
export function fullReceiptIdFromRedirect(requestUrl: string, location: string | null): string | null {
  if (typeof location !== 'string' || location.trim() === '') return null;
  let next: URL;
  let from: URL;
  try {
    from = new URL(requestUrl);
    next = new URL(location, requestUrl);
  } catch {
    return null;
  }
  if (next.username || next.password) return null;
  if (next.protocol !== from.protocol) return null;
  if (next.hostname.toLowerCase() !== from.hostname.toLowerCase()) return null;
  if ((next.port || '') !== (from.port || '')) return null;
  const requested = pathReceiptId(from.pathname);
  if (!requested || requested.share || !isShortReceiptId(requested.id)) return null;
  const resolved = pathReceiptId(next.pathname);
  if (!resolved || resolved.share || !isFullReceiptId(resolved.id)) return null;
  if (!shortIdMatchesFullId(requested.id, resolved.id)) return null;
  return resolved.id;
}
