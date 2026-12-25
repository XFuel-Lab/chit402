/**
 * Live Base finalized reader for buyer acceptance.
 *
 * Caller-supplied chain snapshots are ignored. Tests may inject a reader.
 * Production uses BASE_RPC_URL or SETTLEMENT_RPC_URL. Fail closed when the
 * RPC cannot verify finality.
 */
import { ethers } from 'ethers';

export const BASE_CHAIN_ID = 8453;
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)').toLowerCase();
const AUTH_USED_TOPIC = ethers.id('AuthorizationUsed(address,bytes32)').toLowerCase();
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

let testReader = null;

export function setBuyerAcceptanceChainReaderForTests(reader) {
  testReader = typeof reader === 'function' ? reader : null;
}

export function clearBuyerAcceptanceChainReaderForTests() {
  testReader = null;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function couldNotCheck(reason) {
  return { ok: false, status: 502, error: 'COULD_NOT_CHECK', reason: reason || 'rpc_unavailable' };
}

function hexToNumber(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  try {
    const n = Number(BigInt(value));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function lowerHex(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function topicAddress(topic) {
  if (typeof topic !== 'string' || topic.length < 40) return null;
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function canonicalTxHash(value) {
  if (typeof value !== 'string' || !TX_HASH_RE.test(value.trim())) return null;
  return value.trim().toLowerCase();
}

function canonicalLogIndex(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

async function rpcCall(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error('rpc_http');
  const data = await res.json();
  if (data?.error) throw new Error('rpc_error');
  return data?.result ?? null;
}

function rpcUrl(env = process.env) {
  return String(env.BASE_RPC_URL || env.SETTLEMENT_RPC_URL || '').trim();
}

function logIndexOf(log, fallback) {
  const n = hexToNumber(log?.logIndex);
  return n == null ? fallback : n;
}

function usdcLogs(receipt) {
  const logs = Array.isArray(receipt?.logs) ? receipt.logs : [];
  const out = [];
  for (let i = 0; i < logs.length; i += 1) {
    const log = logs[i];
    if (!isPlainObject(log) || log.removed === true) continue;
    if (lowerHex(log.address) !== BASE_USDC) continue;
    out.push({ log, index: logIndexOf(log, i) });
  }
  return out;
}

function parseAuthLog(entry) {
  const topics = Array.isArray(entry?.log?.topics) ? entry.log.topics : [];
  if (lowerHex(topics[0]) !== AUTH_USED_TOPIC || topics.length < 3) return null;
  const authorizer = topicAddress(topics[1]);
  const nonce = topics[2] ? lowerHex(topics[2]) : null;
  if (!authorizer || !nonce || !/^0x[0-9a-f]{64}$/.test(nonce)) return null;
  return { authorizer, nonce, log_index: entry.index, token: BASE_USDC };
}

function parseTransferLog(entry) {
  const topics = Array.isArray(entry?.log?.topics) ? entry.log.topics : [];
  if (lowerHex(topics[0]) !== TRANSFER_TOPIC || topics.length < 3) return null;
  const from = topicAddress(topics[1]);
  const to = topicAddress(topics[2]);
  if (!from || !to) return null;
  let amount = 0n;
  try { amount = BigInt(entry.log.data || '0x0'); } catch { amount = 0n; }
  return {
    token: BASE_USDC,
    from,
    to,
    amount: amount.toString(),
    log_index: entry.index,
  };
}

/**
 * Pull the USDC Transfer at one log index. Used for reversal and shortfall
 * evidence, which may be a plain refund rather than a new EIP-3009 payment.
 */
export function transferFromReceipt(receipt, paymentRef = {}) {
  if (!isPlainObject(receipt)) return null;
  const wantIndex = canonicalLogIndex(paymentRef.log_index);
  if (wantIndex == null) return null;
  for (const entry of usdcLogs(receipt)) {
    if (entry.index !== wantIndex) continue;
    return parseTransferLog(entry);
  }
  return null;
}

/**
 * Pull EIP-3009 authorization from a finalized transaction receipt.
 * Pairs AuthorizationUsed with the following USDC Transfer and requires
 * the transfer sender to equal the authorizer. Never trusts caller input.
 */
export function authorizationFromReceipt(receipt, paymentRef = {}) {
  if (!isPlainObject(receipt)) return null;
  const wantIndex = canonicalLogIndex(paymentRef.log_index);
  const filtered = usdcLogs(receipt);
  for (let k = 0; k < filtered.length; k += 1) {
    const auth = parseAuthLog(filtered[k]);
    if (!auth) continue;
    const next = filtered[k + 1];
    const transfer = next ? parseTransferLog(next) : null;
    if (!transfer) continue;
    if (transfer.from !== auth.authorizer) continue;
    if (wantIndex != null && transfer.log_index !== wantIndex) {
      continue;
    }
    if (transfer.token !== BASE_USDC || auth.token !== BASE_USDC) continue;
    if (transfer.amount === '0') continue;
    return {
      authorizationKey: {
        chainId: BASE_CHAIN_ID,
        token: BASE_USDC,
        authorizer: auth.authorizer,
        nonce: auth.nonce,
      },
      amount: transfer.amount,
      log_index: transfer.log_index,
      payer: auth.authorizer,
      payee: transfer.to,
      transfer,
    };
  }
  return null;
}

async function defaultLiveReader(request) {
  const url = rpcUrl(request?.env || process.env);
  if (!url) return { rpc_error: true };
  const txHash = canonicalTxHash(request?.tx_hash);
  if (!txHash) return { rpc_error: true, reason: 'invalid_tx_hash' };
  let receipt;
  let finalized;
  let paymentBlock;
  try {
    receipt = await rpcCall(url, 'eth_getTransactionReceipt', [txHash]);
    finalized = await rpcCall(url, 'eth_getBlockByNumber', ['finalized', false]);
  } catch {
    return { rpc_error: true };
  }
  if (!finalized || finalized.number == null || !finalized.hash) return { rpc_error: true };
  const finalizedNumber = hexToNumber(finalized.number);
  const finalizedTimestamp = hexToNumber(finalized.timestamp);
  if (finalizedNumber == null || finalizedTimestamp == null) return { rpc_error: true };
  if (!receipt) {
    return {
      rpc_error: false,
      found: false,
      finalized: { number: finalizedNumber, hash: lowerHex(finalized.hash), timestamp: finalizedTimestamp },
    };
  }
  const blockNumber = hexToNumber(receipt.blockNumber);
  if (blockNumber == null) return { rpc_error: true };
  try {
    paymentBlock = await rpcCall(url, 'eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false]);
  } catch {
    return { rpc_error: true };
  }
  if (!paymentBlock || !paymentBlock.hash) return { rpc_error: true };
  if (receipt.blockHash && lowerHex(receipt.blockHash) !== lowerHex(paymentBlock.hash)) {
    return { rpc_error: true, reason: 'block_hash_mismatch' };
  }
  const paymentTimestamp = hexToNumber(paymentBlock.timestamp);
  if (paymentTimestamp == null) return { rpc_error: true };
  const extracted = authorizationFromReceipt(receipt, request);
  let code = null;
  if (extracted?.authorizationKey?.authorizer) {
    try {
      code = await rpcCall(url, 'eth_getCode', [extracted.authorizationKey.authorizer, 'finalized']);
    } catch {
      return { rpc_error: true };
    }
  }
  return {
    found: true,
    receipt,
    extracted,
    code,
    payment_block: {
      number: blockNumber,
      hash: lowerHex(paymentBlock.hash),
      timestamp: paymentTimestamp,
    },
    finalized: {
      number: finalizedNumber,
      hash: lowerHex(finalized.hash),
      timestamp: finalizedTimestamp,
    },
    status: receipt.status,
  };
}

function readerOf(opts = {}) {
  if (typeof opts.reader === 'function') return opts.reader;
  if (typeof testReader === 'function') return testReader;
  return defaultLiveReader;
}

/**
 * Read one Base payment at finalized depth.
 * @param {{ chain_id?: number, tx_hash: string, log_index: number }} paymentRef
 * @param {{ reader?: Function, env?: NodeJS.ProcessEnv }} [opts]
 */
export async function readFinalizedPayment(paymentRef, opts = {}) {
  const txHash = canonicalTxHash(paymentRef?.tx_hash);
  const logIndex = canonicalLogIndex(paymentRef?.log_index);
  if (!txHash || logIndex == null) {
    return { ok: false, status: 400, error: 'invalid_payment_ref' };
  }
  const chainId = paymentRef?.chain_id == null ? BASE_CHAIN_ID : Number(paymentRef.chain_id);
  if (chainId !== BASE_CHAIN_ID) {
    return { ok: false, status: 400, error: 'chain_not_supported' };
  }
  let snapshot;
  try {
    snapshot = await readerOf(opts)({
      chain_id: BASE_CHAIN_ID,
      tx_hash: txHash,
      log_index: logIndex,
      env: opts.env || process.env,
    });
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
  if (!snapshot || snapshot.rpc_error === true) return couldNotCheck(snapshot?.reason);
  const finalizedNumber = hexToNumber(snapshot.finalized?.number);
  const finalizedHash = lowerHex(snapshot.finalized?.hash);
  const finalizedTimestamp = hexToNumber(snapshot.finalized?.timestamp);
  if (finalizedNumber == null || !/^0x[0-9a-f]{64}$/.test(finalizedHash) || finalizedTimestamp == null) {
    return couldNotCheck('finalized_unreadable');
  }
  if (snapshot.found === false) {
    return { ok: false, status: 400, error: 'payment_not_found' };
  }
  const paymentNumber = hexToNumber(snapshot.payment_block?.number);
  const paymentHash = lowerHex(snapshot.payment_block?.hash);
  const paymentTimestamp = hexToNumber(snapshot.payment_block?.timestamp);
  if (paymentNumber == null || !/^0x[0-9a-f]{64}$/.test(paymentHash) || paymentTimestamp == null) {
    return couldNotCheck('payment_block_unreadable');
  }
  if (paymentNumber > finalizedNumber) {
    return { ok: false, status: 400, error: 'payment_not_finalized' };
  }
  const receiptStatus = hexToNumber(snapshot.status ?? snapshot.receipt?.status);
  if (receiptStatus !== 1) {
    return { ok: false, status: 400, error: 'payment_reverted' };
  }
  const receiptHash = lowerHex(snapshot.receipt?.blockHash);
  if (receiptHash && receiptHash !== paymentHash) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  const extracted = snapshot.extracted || authorizationFromReceipt(snapshot.receipt, {
    tx_hash: txHash,
    log_index: logIndex,
  });
  if (!extracted?.authorizationKey) {
    return { ok: false, status: 400, error: 'authorization_unreadable' };
  }
  const token = lowerHex(extracted.authorizationKey.token);
  if (token !== BASE_USDC) {
    return { ok: false, status: 400, error: 'token_not_usdc' };
  }
  const code = snapshot.code;
  if (code == null) return couldNotCheck('eoa_unreadable');
  const codeText = String(code).toLowerCase();
  const isEoa = codeText === '0x' || codeText === '0x0' || codeText === '';
  if (!isEoa) {
    return { ok: false, status: 400, error: 'signer_scheme_unsupported' };
  }
  const payee = lowerHex(extracted.payee || extracted.transfer?.to || '');
  return {
    ok: true,
    payment_ref: { chain_id: BASE_CHAIN_ID, tx_hash: txHash, log_index: logIndex },
    authorizationKey: {
      chainId: BASE_CHAIN_ID,
      token: BASE_USDC,
      authorizer: lowerHex(extracted.authorizationKey.authorizer),
      nonce: lowerHex(extracted.authorizationKey.nonce),
    },
    amount: String(extracted.amount || '0'),
    payee: /^0x[0-9a-f]{40}$/.test(payee) ? payee : null,
    payment_block: { number: paymentNumber, hash: paymentHash, timestamp: paymentTimestamp },
    finalized_block: { number: finalizedNumber, hash: finalizedHash, timestamp: finalizedTimestamp },
  };
}

/**
 * Live finalized Base head. Used by the evaluator clock.
 */
export async function readFinalizedHead(opts = {}) {
  let snapshot;
  try {
    snapshot = await readerOf(opts)({ head_only: true, env: opts.env || process.env });
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
  if (snapshot?.finalized) {
    const number = hexToNumber(snapshot.finalized.number);
    const hash = lowerHex(snapshot.finalized.hash);
    const timestamp = hexToNumber(snapshot.finalized.timestamp);
    if (number != null && /^0x[0-9a-f]{64}$/.test(hash) && timestamp != null) {
      return { ok: true, finalized_block: { number, hash, timestamp } };
    }
  }
  if (typeof readerOf(opts) === 'function' && snapshot && snapshot.rpc_error !== true && snapshot.head_only) {
    return couldNotCheck('finalized_unreadable');
  }
  const url = rpcUrl(opts.env || process.env);
  if (!url && typeof testReader !== 'function' && typeof opts.reader !== 'function') {
    return couldNotCheck('rpc_unavailable');
  }
  if (typeof testReader === 'function' || typeof opts.reader === 'function') {
    return couldNotCheck('finalized_unreadable');
  }
  try {
    const finalized = await rpcCall(url, 'eth_getBlockByNumber', ['finalized', false]);
    const number = hexToNumber(finalized?.number);
    const hash = lowerHex(finalized?.hash);
    const timestamp = hexToNumber(finalized?.timestamp);
    if (number == null || !/^0x[0-9a-f]{64}$/.test(hash) || timestamp == null) {
      return couldNotCheck('finalized_unreadable');
    }
    return { ok: true, finalized_block: { number, hash, timestamp } };
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
}

/**
 * Read a later reversal or shortfall USDC transfer at finalized depth.
 * Refunds need not be a new EIP-3009 authorization.
 */
export async function readFinalizedSettlement(evidence, opts = {}) {
  const txHash = canonicalTxHash(evidence?.tx_hash);
  const logIndex = canonicalLogIndex(evidence?.log_index);
  if (!txHash || logIndex == null) {
    return { ok: false, status: 400, error: 'invalid_payment_ref' };
  }
  const chainId = evidence?.chain_id == null ? BASE_CHAIN_ID : Number(evidence.chain_id);
  if (chainId !== BASE_CHAIN_ID) {
    return { ok: false, status: 400, error: 'chain_not_supported' };
  }
  let snapshot;
  try {
    snapshot = await readerOf(opts)({
      chain_id: BASE_CHAIN_ID,
      tx_hash: txHash,
      log_index: logIndex,
      env: opts.env || process.env,
    });
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
  if (!snapshot || snapshot.rpc_error === true) return couldNotCheck(snapshot?.reason);
  const finalizedNumber = hexToNumber(snapshot.finalized?.number);
  const finalizedHash = lowerHex(snapshot.finalized?.hash);
  const finalizedTimestamp = hexToNumber(snapshot.finalized?.timestamp);
  if (finalizedNumber == null || !/^0x[0-9a-f]{64}$/.test(finalizedHash) || finalizedTimestamp == null) {
    return couldNotCheck('finalized_unreadable');
  }
  if (snapshot.found === false) {
    return { ok: false, status: 400, error: 'payment_not_found' };
  }
  const paymentNumber = hexToNumber(snapshot.payment_block?.number);
  const paymentHash = lowerHex(snapshot.payment_block?.hash);
  const paymentTimestamp = hexToNumber(snapshot.payment_block?.timestamp);
  if (paymentNumber == null || !/^0x[0-9a-f]{64}$/.test(paymentHash) || paymentTimestamp == null) {
    return couldNotCheck('payment_block_unreadable');
  }
  if (paymentNumber > finalizedNumber) {
    return { ok: false, status: 400, error: 'payment_not_finalized' };
  }
  const receiptStatus = hexToNumber(snapshot.status ?? snapshot.receipt?.status);
  if (receiptStatus !== 1) {
    return { ok: false, status: 400, error: 'payment_reverted' };
  }
  const receiptHash = lowerHex(snapshot.receipt?.blockHash);
  if (receiptHash && receiptHash !== paymentHash) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  if (evidence?.block_number != null && Number(evidence.block_number) !== paymentNumber) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  if (evidence?.block_hash != null && lowerHex(evidence.block_hash) !== paymentHash) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  const transfer = snapshot.transfer || transferFromReceipt(snapshot.receipt, { log_index: logIndex });
  if (!transfer || lowerHex(transfer.token) !== BASE_USDC) {
    return { ok: false, status: 400, error: 'authorization_unreadable' };
  }
  if (canonicalLogIndex(transfer.log_index) !== logIndex) {
    return { ok: false, status: 400, error: 'authorization_unreadable' };
  }
  const settledAmount = String(transfer.amount || '0');
  if (settledAmount === '0' || !/^[0-9]+$/.test(settledAmount) || BigInt(settledAmount) <= 0n) {
    return { ok: false, status: 400, error: 'authorization_unreadable' };
  }
  return {
    ok: true,
    payment_ref: { chain_id: BASE_CHAIN_ID, tx_hash: txHash, log_index: logIndex },
    amount: settledAmount,
    transfer: {
      token: BASE_USDC,
      from: lowerHex(transfer.from),
      to: lowerHex(transfer.to),
      amount: settledAmount,
      log_index: logIndex,
    },
    payment_block: { number: paymentNumber, hash: paymentHash, timestamp: paymentTimestamp },
    finalized_block: { number: finalizedNumber, hash: finalizedHash, timestamp: finalizedTimestamp },
  };
}
