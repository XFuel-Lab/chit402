/**
 * Base EVM JSON-RPC helper for identity readers.
 *
 * Each call has a hard deadline. Results are never cached. A timeout, abort,
 * HTTP error, oversized body, redirect, or malformed payload is returned as a
 * structured failure. This module does not throw to the caller.
 */
import { jcsCanonicalize } from './offer-receipt.js';

export const DEFAULT_IDENTITY_RPC_TIMEOUT_MS = 3000;
export const MIN_IDENTITY_RPC_TIMEOUT_MS = 1;
export const MAX_IDENTITY_RPC_TIMEOUT_MS = 8000;
export const MAX_IDENTITY_RPC_BODY_BYTES = 262144;
export const BASE_CHAIN_ID_HEX = '0x2105';

let nextRequestId = 1;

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

function isExecutionRevert(error) {
  const message = String(error && error.message ? error.message : error || '');
  if (/out of gas|invalid opcode/i.test(message)) return false;
  return /execution reverted/i.test(message);
}

async function readCappedBody(res, cap) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      size += chunk.byteLength;
      if (size > cap) {
        try { await reader.cancel(); } catch { /* already closed */ }
        return null;
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > cap) return null;
  return text;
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
  const requestId = nextRequestId;
  nextRequestId += 1;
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
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
        signal: controller.signal,
        redirect: 'error',
      });
      if (controller.signal.aborted) return fail('source_timeout');
      if (!res || typeof res.ok !== 'boolean') return fail('source_down');
      if (!res.ok) return fail('source_down');
      let text;
      try {
        text = await readCappedBody(res, MAX_IDENTITY_RPC_BODY_BYTES);
      } catch (err) {
        if (isAbort(err) || controller.signal.aborted) return fail('source_timeout');
        return fail('source_down');
      }
      if (text == null) return fail('source_down');
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return fail('source_down');
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('source_down');
      if (data.jsonrpc !== '2.0' || data.id !== requestId) return fail('source_down');
      if (data.error) {
        if (isExecutionRevert(data.error)) {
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

function canonical(value) {
  try {
    return jcsCanonicalize(value);
  } catch {
    return null;
  }
}

export async function identityRpcCallAll(urls, method, params, opts = {}) {
  const list = parseRpcUrls(urls);
  if (list.length === 0 && typeof opts.rpcCall !== 'function') return fail('source_down');
  const targets = list.length > 0 ? list : [null];
  const outcomes = [];
  for (const url of targets) {
    outcomes.push(await identityRpcCall({ ...opts, url, method, params }));
  }
  const failed = outcomes.filter((one) => !one.ok);
  const succeeded = outcomes.filter((one) => one.ok);
  if (failed.length > 0 && succeeded.length > 0) return fail('rpc_disagreement');
  if (failed.length > 0) {
    const reverted = failed.every((one) => one.reverted === true);
    const plain = failed.every((one) => one.reverted !== true);
    if (!reverted && !plain) return fail('rpc_disagreement');
    if (reverted) {
      const firstFail = failed[0];
      return { ok: false, reason: firstFail.reason, reverted: true, error: firstFail.error };
    }
    const reasons = new Set(failed.map((one) => one.reason));
    if (reasons.size > 1) return fail('rpc_disagreement');
    return failed[0];
  }
  const results = succeeded.map((one) => one.result);
  const first = canonical(results[0]);
  if (first == null) return fail('source_down');
  for (let i = 1; i < results.length; i += 1) {
    const next = canonical(results[i]);
    if (next == null) return fail('source_down');
    if (next !== first) return fail('rpc_disagreement');
  }
  return { ok: true, result: results[0], results };
}

export function parseHexInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value)) {
    const n = Number.parseInt(value, 16);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

export function parseBlock(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const hash = typeof result.hash === 'string' ? result.hash.toLowerCase() : null;
  if (!hash || !/^0x[0-9a-f]{64}$/.test(hash)) return null;
  const number = parseHexInt(result.number);
  if (number == null) return null;
  const timestamp = parseHexInt(result.timestamp);
  if (timestamp == null) return null;
  return { number, hash, timestamp };
}

export function parseTxReceipt(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const blockHash = typeof result.blockHash === 'string' ? result.blockHash.toLowerCase() : null;
  if (!blockHash || !/^0x[0-9a-f]{64}$/.test(blockHash)) return null;
  const blockNumber = parseHexInt(result.blockNumber);
  if (blockNumber == null) return null;
  if (result.status != null && result.status !== '0x1' && result.status !== 1 && result.status !== '0x01') {
    return null;
  }
  return { blockNumber, blockHash };
}

export function decodeAddressWord(data) {
  if (typeof data !== 'string' || !/^0x0{24}[0-9a-fA-F]{40}$/.test(data)) return null;
  return `0x${data.slice(-40).toLowerCase()}`;
}

export function decodeUintWord(data, index = 0) {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(data)) return null;
  const hex = data.slice(2).toLowerCase();
  const start = index * 64;
  if (hex.length < start + 64) return null;
  try {
    return BigInt(`0x${hex.slice(start, start + 64)}`);
  } catch {
    return null;
  }
}

export function decodeBoolWord(data, index = 0) {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(data)) return null;
  const hex = data.slice(2);
  const start = index * 64;
  if (hex.length !== start + 64 && hex.length < start + 64) return null;
  const word = hex.slice(start, start + 64);
  if (word.length !== 64) return null;
  if (/^0{64}$/.test(word)) return false;
  if (/^0{63}1$/.test(word)) return true;
  return null;
}

function transportOf(opts) {
  return {
    timeoutMs: opts.timeoutMs,
    rpcCall: opts.rpcCall || null,
    fetchImpl: opts.fetch || opts.fetchImpl || null,
  };
}

export async function verifyBaseChainId(opts = {}) {
  const chain = await identityRpcCallAll(parseRpcUrls(opts.rpcUrls), 'eth_chainId', [], transportOf(opts));
  if (!chain.ok) return chain;
  const id = typeof chain.result === 'string' ? chain.result.toLowerCase() : null;
  if (id !== BASE_CHAIN_ID_HEX) return fail('source_down');
  return { ok: true, result: id };
}

/**
 * Resolve the settlement block from the payment transaction. Never reads the
 * latest or finalized tip. eth_call later pins to the returned block hash.
 */
export async function resolveSettlementBlock(opts, txRef) {
  if (typeof txRef !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txRef)) {
    return { ok: false, reason: 'position_unreadable', block: null };
  }
  const chain = await verifyBaseChainId(opts);
  if (!chain.ok) return { ok: false, reason: chain.reason, block: null };
  const receiptCall = await identityRpcCallAll(
    parseRpcUrls(opts.rpcUrls),
    'eth_getTransactionReceipt',
    [txRef.toLowerCase()],
    transportOf(opts),
  );
  if (!receiptCall.ok) return { ok: false, reason: receiptCall.reason, block: null };
  const receipt = parseTxReceipt(receiptCall.result);
  if (!receipt) return { ok: false, reason: 'position_unreadable', block: null };
  const blockCall = await identityRpcCallAll(
    parseRpcUrls(opts.rpcUrls),
    'eth_getBlockByHash',
    [receipt.blockHash, false],
    transportOf(opts),
  );
  if (!blockCall.ok) return { ok: false, reason: blockCall.reason, block: null };
  const block = parseBlock(blockCall.result);
  if (!block) return { ok: false, reason: 'position_unreadable', block: null };
  if (block.hash !== receipt.blockHash || block.number !== receipt.blockNumber) {
    return { ok: false, reason: 'rpc_disagreement', block };
  }
  return { ok: true, block };
}

export async function ethCallAtHash(opts, to, data, blockHash) {
  return identityRpcCallAll(
    parseRpcUrls(opts.rpcUrls),
    'eth_call',
    [{ to, data }, { blockHash }],
    transportOf(opts),
  );
}
