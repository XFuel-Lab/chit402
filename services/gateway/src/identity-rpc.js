/**
 * Base EVM JSON-RPC helper for identity readers.
 *
 * Each call has a hard deadline. Results are never cached. A timeout, abort,
 * HTTP 5xx, or malformed payload is returned as a structured failure. This
 * module does not throw to the caller.
 */
export const DEFAULT_IDENTITY_RPC_TIMEOUT_MS = 3000;
export const MIN_IDENTITY_RPC_TIMEOUT_MS = 1;
export const MAX_IDENTITY_RPC_TIMEOUT_MS = 8000;

export function identityRpcTimeoutMs(raw, fallback = DEFAULT_IDENTITY_RPC_TIMEOUT_MS) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_IDENTITY_RPC_TIMEOUT_MS, Math.max(MIN_IDENTITY_RPC_TIMEOUT_MS, Math.ceil(n)));
}

export function parseRpcUrls(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean);
  }
  if (typeof value !== 'string' || value.trim() === '') return [];
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function fail(reason) {
  return { ok: false, reason };
}

function isAbort(err) {
  const name = err && err.name;
  const code = err && err.code;
  return name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR' || code === 'rpc_timeout';
}

/**
 * One JSON-RPC call. `rpcCall`, when given, is the transport. Otherwise
 * `fetch` posts to `url`. Neither path stores the result.
 */
export async function identityRpcCall({
  url = null,
  method,
  params = [],
  timeoutMs = DEFAULT_IDENTITY_RPC_TIMEOUT_MS,
  rpcCall = null,
  fetchImpl = null,
} = {}) {
  const budget = identityRpcTimeoutMs(timeoutMs);
  const controller = new AbortController();
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* already aborted */ }
      resolve(fail('source_timeout'));
    }, budget);
  });
  const work = Promise.resolve().then(async () => {
    try {
      if (typeof rpcCall === 'function') {
        const result = await rpcCall(method, params, {
          url,
          timeoutMs: budget,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return fail('source_timeout');
        return { ok: true, result };
      }
      if (!url) return fail('source_down');
      const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return fail('source_timeout');
      if (!res || typeof res.ok !== 'boolean') return fail('source_down');
      if (!res.ok) return fail('source_down');
      let data;
      try {
        data = await res.json();
      } catch {
        return fail('source_down');
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('source_down');
      if (data.error) {
        const message = String(data.error.message || data.error || '');
        if (/revert|invalid opcode|out of gas/i.test(message)) {
          return { ok: false, reason: 'source_down', reverted: true, error: data.error };
        }
        return fail('source_down');
      }
      if (!Object.prototype.hasOwnProperty.call(data, 'result')) return fail('source_down');
      return { ok: true, result: data.result };
    } catch (err) {
      if (isAbort(err) || controller.signal.aborted) return fail('source_timeout');
      return fail('source_down');
    }
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function identityRpcCallAll(urls, method, params, opts = {}) {
  const list = parseRpcUrls(urls);
  if (list.length === 0 && typeof opts.rpcCall !== 'function') return fail('source_down');
  const targets = list.length > 0 ? list : [null];
  const results = [];
  for (const url of targets) {
    const one = await identityRpcCall({ ...opts, url, method, params });
    if (!one.ok) return one;
    results.push(one.result);
  }
  const first = stable(results[0]);
  for (let i = 1; i < results.length; i += 1) {
    if (stable(results[i]) !== first) return fail('rpc_disagreement');
  }
  return { ok: true, result: results[0], results };
}

function stable(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function hexBlockTag(blockNumber) {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
  return `0x${blockNumber.toString(16)}`;
}

export function parseBlock(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const hash = typeof result.hash === 'string' ? result.hash.toLowerCase() : null;
  if (!hash || !/^0x[0-9a-f]{64}$/.test(hash)) return null;
  let number = null;
  if (typeof result.number === 'string' && /^0x[0-9a-fA-F]+$/.test(result.number)) {
    number = Number.parseInt(result.number, 16);
  } else if (typeof result.number === 'number' && Number.isSafeInteger(result.number)) {
    number = result.number;
  }
  if (!Number.isSafeInteger(number) || number < 0) return null;
  let timestamp = null;
  if (typeof result.timestamp === 'string' && /^0x[0-9a-fA-F]+$/.test(result.timestamp)) {
    timestamp = Number.parseInt(result.timestamp, 16);
  } else if (typeof result.timestamp === 'number' && Number.isSafeInteger(result.timestamp)) {
    timestamp = result.timestamp;
  }
  return { number, hash, timestamp };
}

export function decodeAddressWord(data) {
  if (typeof data !== 'string') return null;
  const hex = data.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]*$/.test(hex) || hex.length < 64) return null;
  const word = hex.slice(-40);
  return `0x${word}`;
}

export function decodeUintWord(data, index = 0) {
  if (typeof data !== 'string') return null;
  const hex = data.toLowerCase().replace(/^0x/, '');
  const start = index * 64;
  if (!/^[0-9a-f]*$/.test(hex) || hex.length < start + 64) return null;
  try {
    return BigInt(`0x${hex.slice(start, start + 64)}`);
  } catch {
    return null;
  }
}

export function decodeBoolWord(data, index = 0) {
  const n = decodeUintWord(data, index);
  if (n == null) return null;
  if (n === 0n) return false;
  if (n === 1n) return true;
  return null;
}
