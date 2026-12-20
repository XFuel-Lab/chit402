/**
 * Post-settlement identity reader scheduler. Off the money path.
 *
 * scheduleIdentityReads returns immediately. Work runs later on a bounded
 * queue. The flag CHIT_IDENTITY_ROWS_ENABLED must be exactly "true" or "1",
 * and at least one Base EVM source must be configured. Reader or sidecar
 * errors are caught here. Logs carry a code and a task id only.
 *
 * ERC-8004 and mandate subjects come only from signed receipt claims.
 * Process env vars never override the receipt subject.
 */
import logger from './logger.js';
import { identityRowsEnabled, appendIdentityRow, canonicalAgentId } from './identity-sidecar.js';
import { readErc8004Identity } from './erc8004-reader.js';
import { readMandateIdentity } from './mandate-reader.js';
import {
  evmAddr,
  hex64,
  paymentKeyFromReceipt,
  receiptJoinHash,
  signedReceiptClaims,
} from './identity-row-builder.js';
import { identityRpcTimeoutMs, parseRpcUrls } from './identity-rpc.js';

export const DEFAULT_IDENTITY_CONCURRENCY = 2;
export const DEFAULT_IDENTITY_QUEUE_CAP = 32;

const state = {
  active: 0,
  queued: [],
  dropped: 0,
  rpcCalls: 0,
  scheduled: 0,
};

function envOf(opts) {
  return opts?.env || process.env;
}

function logSafe(code, taskId) {
  try {
    logger.warn({ code, taskId: taskId || null }, 'identity reader');
  } catch {
    /* logging must not throw onto the money path */
  }
}

function safeTaskId(receipt, entry) {
  try {
    if (entry && typeof entry.task_id === 'string' && entry.task_id) return entry.task_id;
  } catch {
    /* throwing getter */
  }
  try {
    if (receipt && typeof receipt.task_id === 'string' && receipt.task_id) return receipt.task_id;
  } catch {
    /* throwing getter */
  }
  return null;
}

export function identitySourcesConfigured(env = process.env) {
  const registry = evmAddr(String(env.CHIT_IDENTITY_ERC8004_REGISTRY || '').trim());
  const mandate = evmAddr(String(env.CHIT_IDENTITY_MANDATE_CONTRACT || '').trim());
  return !!(registry || mandate);
}

export function identityRunnerArmed(env = process.env) {
  return identityRowsEnabled(env) && identitySourcesConfigured(env);
}

export function rpcUrlsOf(env) {
  const listed = parseRpcUrls(env.CHIT_IDENTITY_RPC_URLS);
  if (listed.length > 0) return listed;
  const one = String(env.CHIT_IDENTITY_RPC_URL || env.BASE_RPC_URL || env.SETTLEMENT_RPC_URL || '').trim();
  return one ? [one] : [];
}

export function concurrencyOf(env) {
  const n = Number(env.CHIT_IDENTITY_CONCURRENCY);
  if (!Number.isSafeInteger(n) || n < 1) return DEFAULT_IDENTITY_CONCURRENCY;
  return Math.min(n, 8);
}

export function queueCapOf(env) {
  const n = Number(env.CHIT_IDENTITY_QUEUE_CAP);
  if (!Number.isSafeInteger(n) || n < 1) return DEFAULT_IDENTITY_QUEUE_CAP;
  return Math.min(n, 256);
}

function policyHashOf(env) {
  return hex64(String(env.CHIT_IDENTITY_POLICY_HASH || '').trim());
}

function bookAgentId(receipt, entry) {
  try {
    const raw = entry?.agent_id ?? receipt?.agent_id ?? receipt?.claim_id ?? null;
    if (raw == null) return null;
    return canonicalAgentId(String(raw));
  } catch {
    return null;
  }
}

function tokenIdOf(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  return null;
}

export function signedErc8004AgentId(receipt) {
  const claims = signedReceiptClaims(receipt);
  if (!claims) return null;
  // PR 3 emits 0 rows until a receipt carries a signed erc8004_agent_id claim.
  return tokenIdOf(claims.erc8004_agent_id);
}

export function signedMandateId(receipt) {
  const claims = signedReceiptClaims(receipt);
  if (!claims) return null;
  // PR 3 emits 0 rows until a receipt carries a signed mandate_id claim.
  const candidate = claims.mandate_id;
  if (typeof candidate === 'string' && /^0x[0-9a-fA-F]{64}$/.test(candidate)) return candidate.toLowerCase();
  return null;
}

function wrapRpc(opts) {
  const inner = opts.rpcCall;
  if (typeof inner !== 'function') return null;
  return async (method, params, ctx) => {
    state.rpcCalls += 1;
    return inner(method, params, ctx);
  };
}

async function runJob(job) {
  const env = envOf(job.opts);
  if (!identityRunnerArmed(env)) return { ok: true, skipped: true, rows: [] };
  const receipt = job.receipt;
  const entry = job.entry;
  const agentId = bookAgentId(receipt, entry);
  const paymentKey = paymentKeyFromReceipt(receipt);
  const receiptHash = receiptJoinHash(receipt);
  const policyHash = job.opts.policyHash || policyHashOf(env);
  if (!agentId || !paymentKey || !receiptHash || !policyHash) {
    return { ok: true, skipped: true, rows: [] };
  }
  if (paymentKey.chain_id !== 'eip155:8453') {
    return { ok: true, skipped: true, rows: [] };
  }
  const timeoutMs = identityRpcTimeoutMs(job.opts.timeoutMs ?? env.CHIT_IDENTITY_RPC_TIMEOUT_MS);
  const rpcUrls = job.opts.rpcUrls || rpcUrlsOf(env);
  const countedFetch = typeof job.opts.fetch === 'function'
    ? async (...args) => {
      state.rpcCalls += 1;
      return job.opts.fetch(...args);
    }
    : (typeof job.opts.rpcCall === 'function' ? null : async (...args) => {
      state.rpcCalls += 1;
      return fetch(...args);
    });
  const readerOpts = {
    timeoutMs,
    rpcUrls,
    rpcCall: wrapRpc(job.opts),
    fetch: countedFetch,
    sign: job.opts.sign || null,
    nowMs: job.opts.nowMs,
    maxLagBlocks: job.opts.maxLagBlocks ?? null,
  };
  if (!readerOpts.rpcCall && rpcUrls.length === 0) {
    return { ok: true, skipped: true, rows: [] };
  }
  const rows = [];
  const registry = evmAddr(String(env.CHIT_IDENTITY_ERC8004_REGISTRY || job.opts.registry || '').trim());
  const agentSubject = signedErc8004AgentId(receipt);
  if (registry && agentSubject) {
    const row = await readErc8004Identity({
      receipt,
      payment_key: paymentKey,
      receipt_hash: receiptHash,
      registry,
      agent_id: agentSubject,
      policy_hash: policyHash,
      impl: evmAddr(String(env.CHIT_IDENTITY_ERC8004_IMPL || '').trim()),
    }, { ...readerOpts, registry });
    if (row) rows.push(row);
  }
  const mandate = evmAddr(String(env.CHIT_IDENTITY_MANDATE_CONTRACT || job.opts.mandate || '').trim());
  const mandateSubject = signedMandateId(receipt);
  if (mandate && mandateSubject) {
    const row = await readMandateIdentity({
      receipt,
      payment_key: paymentKey,
      receipt_hash: receiptHash,
      contract: mandate,
      mandate_id: mandateSubject,
      policy_hash: policyHash,
      impl: evmAddr(String(env.CHIT_IDENTITY_MANDATE_IMPL || '').trim()),
    }, { ...readerOpts, contract: mandate });
    if (row) rows.push(row);
  }
  const written = [];
  for (const row of rows) {
    try {
      const stored = await appendIdentityRow(agentId, row, {
        env,
        dir: job.opts.dir,
        fs: job.opts.fs,
      });
      written.push({ row, stored });
    } catch {
      logSafe('identity_sidecar_append_failed', safeTaskId(receipt, entry));
    }
  }
  return { ok: true, skipped: false, rows, written };
}

function pump(opts) {
  const env = envOf(opts);
  const limit = concurrencyOf(env);
  while (state.active < limit && state.queued.length > 0) {
    const job = state.queued.shift();
    state.active += 1;
    Promise.resolve()
      .then(() => runJob(job))
      .catch(() => {
        logSafe('identity_reader_failed', safeTaskId(job.receipt, job.entry));
      })
      .finally(() => {
        state.active -= 1;
        pump(opts);
      });
  }
}

/**
 * Queue identity reads for one settled receipt. Never throws. Never awaits
 * RPC. Flag off or missing sources: no queue entry and no RPC.
 */
export function scheduleIdentityReads(receipt, entry = null, opts = {}) {
  try {
    const env = envOf(opts);
    if (!identityRowsEnabled(env)) return { scheduled: false, reason: 'flag_off' };
    if (!identitySourcesConfigured(env)) {
      return { scheduled: false, reason: 'sources_unconfigured' };
    }
    const cap = queueCapOf(env);
    if (state.queued.length + state.active >= cap) {
      state.dropped += 1;
      logSafe('identity_queue_dropped', safeTaskId(receipt, entry));
      return { scheduled: false, reason: 'queue_full' };
    }
    const job = { receipt, entry, opts };
    state.queued.push(job);
    state.scheduled += 1;
    setImmediate(() => {
      try {
        pump(opts);
      } catch {
        logSafe('identity_pump_failed', safeTaskId(receipt, entry));
      }
    });
    return { scheduled: true };
  } catch {
    logSafe('identity_schedule_failed', safeTaskId(receipt, entry));
    return { scheduled: false, reason: 'schedule_failed' };
  }
}

/** Run one job to completion. Tests use this. Production uses the scheduler. */
export async function runIdentityReads(receipt, entry = null, opts = {}) {
  try {
    return await runJob({ receipt, entry, opts });
  } catch {
    logSafe('identity_reader_failed', safeTaskId(receipt, entry));
    return { ok: false, skipped: false, rows: [] };
  }
}

export function identityRunnerStats() {
  return {
    active: state.active,
    queued: state.queued.length,
    dropped: state.dropped,
    rpcCalls: state.rpcCalls,
    scheduled: state.scheduled,
  };
}

export function _resetIdentityRunnerForTest() {
  state.active = 0;
  state.queued = [];
  state.dropped = 0;
  state.rpcCalls = 0;
  state.scheduled = 0;
}

export async function _drainIdentityRunnerForTest(timeoutMs = 5000) {
  const start = Date.now();
  while (state.active > 0 || state.queued.length > 0) {
    if (Date.now() - start > timeoutMs) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
