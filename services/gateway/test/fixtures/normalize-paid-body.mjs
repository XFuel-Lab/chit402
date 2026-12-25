/**
 * Stable comparison for flag-off bodies. Ids, hashes, hosts, signatures,
 * and timestamps vary per run. Status, headers, messages, and key shape do not.
 */

const VOLATILE_KEYS = new Set(['kid', 'x', 'y', 'issuer_jwk_pin']);

function normString(value) {
  if (value.startsWith('chatcmpl-') || value.startsWith('xfuel-') || value.startsWith('chit-') || value.startsWith('resp_')) return '<id>';
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value) && value.length > 40) return '<jws>';
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return '<time>';
  return value
    .replace(/https?:\/\/127\.0\.0\.1:\d+/g, 'http://<host>')
    .replace(/xfuel-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'xfuel-<id>')
    .replace(/chit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'chit-<id>')
    .replace(/chatcmpl-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'chatcmpl-<id>')
    .replace(/"iat":\d+/g, '"iat":0')
    .replace(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, '0x<hex64>')
    .replace(/(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, '<hex64>')
    .replace(/(?<![0-9a-fA-F])[0-9a-fA-F]{32}(?![0-9a-fA-F])/g, '<hex32>');
}

export function normalizePaid(value, key = '') {
  if (typeof value === 'string') {
    if (VOLATILE_KEYS.has(key)) return '<b64>';
    return normString(value);
  }
  if (typeof value === 'number') {
    if (key === 'iat' || key === 'created' || key === 'created_at' || key === 'updated_at') return 0;
    if (Number.isFinite(value) && value > 1_000_000_000) return 0;
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalizePaid(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const name of Object.keys(value)) out[name] = normalizePaid(value[name], name);
    return out;
  }
  return value;
}

export function relevantHeaders(headers) {
  const out = {};
  for (const name of ['content-type', 'retry-after', 'x-should-retry']) {
    const value = typeof headers.get === 'function' ? headers.get(name) : headers[name];
    if (value != null && value !== '') out[name] = String(value);
  }
  return out;
}
