/**
 * Live Base finalized reader for buyer-acceptance rows.
 *
 * Offline callers never enter this module. Online checks fail closed when
 * the RPC cannot prove finality, USDC authorization, or an EOA authorizer.
 */

import { keccak256, toUtf8Bytes } from 'ethers';
import { jsonRpc } from './rpc-deadline.js';
import { assertOnline, isOffline } from './offline.js';
import { BASE_RPC_URL } from './base-payer.js';

export const BASE_CHAIN_ID = 8453;
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const TRANSFER_TOPIC = keccak256(toUtf8Bytes('Transfer(address,address,uint256)')).toLowerCase();
const AUTH_USED_TOPIC = keccak256(toUtf8Bytes('AuthorizationUsed(address,bytes32)')).toLowerCase();
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export interface ChainBlock {
  number: number;
  hash: string;
  timestamp: number;
}

export interface PaymentRef {
  chain_id: number;
  tx_hash: string;
  log_index: number;
}

export interface AuthorizationExtract {
  authorizationKey: {
    chainId: number;
    token: string;
    authorizer: string;
    nonce: string;
  };
  amount: string;
  log_index: number;
  payer: string;
  payee: string;
  transfer: TransferExtract;
}

export interface TransferExtract {
  token: string;
  from: string;
  to: string;
  amount: string;
  log_index: number;
}

export interface ChainReadOk {
  ok: true;
  payment_ref: PaymentRef;
  authorizationKey?: AuthorizationExtract['authorizationKey'];
  amount: string;
  payee?: string | null;
  transfer?: TransferExtract;
  payment_block: ChainBlock;
  finalized_block: ChainBlock;
}

export interface ChainReadFail {
  ok: false;
  status: 400 | 502;
  error: string;
  reason?: string;
}

export type ChainReadResult = ChainReadOk | ChainReadFail;

export type BuyerAcceptanceChainReader = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function couldNotCheck(reason: string): ChainReadFail {
  return { ok: false, status: 502, error: 'COULD_NOT_CHECK', reason };
}

function hexToNumber(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  try {
    const n = Number(BigInt(value as string | number | bigint));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function lowerHex(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function topicAddress(topic: unknown): string | null {
  if (typeof topic !== 'string' || topic.length < 40) return null;
  return `0x${topic.slice(-40)}`.toLowerCase();
}

export function canonicalTxHash(value: unknown): string | null {
  if (typeof value !== 'string' || !TX_HASH_RE.test(value.trim())) return null;
  return value.trim().toLowerCase();
}

export function canonicalLogIndex(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function rpcUrl(override?: string | null): string {
  const fromEnv = String(process.env.BASE_RPC_URL || process.env.SETTLEMENT_RPC_URL || '').trim();
  return String(override || fromEnv || BASE_RPC_URL).trim();
}

function logIndexOf(log: Record<string, unknown>, fallback: number): number {
  const n = hexToNumber(log.logIndex);
  return n == null ? fallback : n;
}

function usdcLogs(receipt: Record<string, unknown>): Array<{ log: Record<string, unknown>; index: number }> {
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  const out: Array<{ log: Record<string, unknown>; index: number }> = [];
  for (let i = 0; i < logs.length; i += 1) {
    const log = logs[i];
    if (!isPlainObject(log) || log.removed === true) continue;
    if (lowerHex(log.address) !== BASE_USDC) continue;
    out.push({ log, index: logIndexOf(log, i) });
  }
  return out;
}

function parseAuthLog(entry: { log: Record<string, unknown>; index: number }): { authorizer: string; nonce: string; log_index: number; token: string } | null {
  const topics = Array.isArray(entry.log.topics) ? entry.log.topics : [];
  if (lowerHex(topics[0]) !== AUTH_USED_TOPIC || topics.length < 3) return null;
  const authorizer = topicAddress(topics[1]);
  const nonce = topics[2] ? lowerHex(topics[2]) : null;
  if (!authorizer || !nonce || !/^0x[0-9a-f]{64}$/.test(nonce)) return null;
  return { authorizer, nonce, log_index: entry.index, token: BASE_USDC };
}

function parseTransferLog(entry: { log: Record<string, unknown>; index: number }): TransferExtract | null {
  const topics = Array.isArray(entry.log.topics) ? entry.log.topics : [];
  if (lowerHex(topics[0]) !== TRANSFER_TOPIC || topics.length < 3) return null;
  const from = topicAddress(topics[1]);
  const to = topicAddress(topics[2]);
  if (!from || !to) return null;
  let amount = 0n;
  try { amount = BigInt(String(entry.log.data || '0x0')); } catch { amount = 0n; }
  return {
    token: BASE_USDC,
    from,
    to,
    amount: amount.toString(),
    log_index: entry.index,
  };
}

export function transferFromReceipt(receipt: unknown, paymentRef: { log_index?: unknown } = {}): TransferExtract | null {
  if (!isPlainObject(receipt)) return null;
  const wantIndex = canonicalLogIndex(paymentRef.log_index);
  if (wantIndex == null) return null;
  for (const entry of usdcLogs(receipt)) {
    if (entry.index !== wantIndex) continue;
    return parseTransferLog(entry);
  }
  return null;
}

export function authorizationFromReceipt(receipt: unknown, paymentRef: { log_index?: unknown } = {}): AuthorizationExtract | null {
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
    if (wantIndex != null && transfer.log_index !== wantIndex) continue;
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

async function defaultLiveReader(request: Record<string, unknown>, rpc?: string | null): Promise<Record<string, unknown>> {
  if (isOffline()) {
    assertOnline('buyer-acceptance-chain');
  }
  const url = rpcUrl(rpc);
  if (!url) return { rpc_error: true };
  if (request.head_only === true) {
    try {
      const finalized = await jsonRpc(url, 'eth_getBlockByNumber', ['finalized', false]) as Record<string, unknown> | null;
      if (!finalized) return { rpc_error: true };
      return { finalized, head_only: true };
    } catch {
      return { rpc_error: true };
    }
  }
  const txHash = canonicalTxHash(request.tx_hash);
  if (!txHash) return { rpc_error: true, reason: 'invalid_tx_hash' };
  let receipt: Record<string, unknown> | null;
  let finalized: Record<string, unknown> | null;
  let paymentBlock: Record<string, unknown> | null;
  try {
    receipt = await jsonRpc(url, 'eth_getTransactionReceipt', [txHash]) as Record<string, unknown> | null;
    finalized = await jsonRpc(url, 'eth_getBlockByNumber', ['finalized', false]) as Record<string, unknown> | null;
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
    paymentBlock = await jsonRpc(url, 'eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false]) as Record<string, unknown> | null;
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
  const transfer = transferFromReceipt(receipt, request);
  let code: unknown = null;
  if (extracted?.authorizationKey?.authorizer) {
    try {
      code = await jsonRpc(url, 'eth_getCode', [extracted.authorizationKey.authorizer, 'finalized']);
    } catch {
      return { rpc_error: true };
    }
  }
  return {
    found: true,
    receipt,
    extracted,
    transfer,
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

function readerOf(opts: { reader?: BuyerAcceptanceChainReader; rpcUrl?: string | null }): BuyerAcceptanceChainReader {
  if (typeof opts.reader === 'function') return opts.reader;
  return (request) => defaultLiveReader(request, opts.rpcUrl);
}

export async function readFinalizedPayment(
  paymentRef: { chain_id?: unknown; tx_hash?: unknown; log_index?: unknown },
  opts: { reader?: BuyerAcceptanceChainReader; rpcUrl?: string | null } = {},
): Promise<ChainReadResult> {
  const txHash = canonicalTxHash(paymentRef?.tx_hash);
  const logIndex = canonicalLogIndex(paymentRef?.log_index);
  if (!txHash || logIndex == null) {
    return { ok: false, status: 400, error: 'invalid_payment_ref' };
  }
  const chainId = paymentRef?.chain_id == null ? BASE_CHAIN_ID : Number(paymentRef.chain_id);
  if (chainId !== BASE_CHAIN_ID) {
    return { ok: false, status: 400, error: 'chain_not_supported' };
  }
  let snapshot: Record<string, unknown>;
  try {
    snapshot = await readerOf(opts)({
      chain_id: BASE_CHAIN_ID,
      tx_hash: txHash,
      log_index: logIndex,
    });
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
  if (!snapshot || snapshot.rpc_error === true) return couldNotCheck(typeof snapshot?.reason === 'string' ? snapshot.reason : 'rpc_unavailable');
  const finalizedNumber = hexToNumber((snapshot.finalized as ChainBlock | undefined)?.number);
  const finalizedHash = lowerHex((snapshot.finalized as ChainBlock | undefined)?.hash);
  const finalizedTimestamp = hexToNumber((snapshot.finalized as ChainBlock | undefined)?.timestamp);
  if (finalizedNumber == null || !/^0x[0-9a-f]{64}$/.test(finalizedHash) || finalizedTimestamp == null) {
    return couldNotCheck('finalized_unreadable');
  }
  if (snapshot.found === false) {
    return { ok: false, status: 400, error: 'payment_not_found' };
  }
  const paymentNumber = hexToNumber((snapshot.payment_block as ChainBlock | undefined)?.number);
  const paymentHash = lowerHex((snapshot.payment_block as ChainBlock | undefined)?.hash);
  const paymentTimestamp = hexToNumber((snapshot.payment_block as ChainBlock | undefined)?.timestamp);
  if (paymentNumber == null || !/^0x[0-9a-f]{64}$/.test(paymentHash) || paymentTimestamp == null) {
    return couldNotCheck('payment_block_unreadable');
  }
  if (paymentNumber > finalizedNumber) {
    return { ok: false, status: 400, error: 'payment_not_finalized' };
  }
  const receiptStatus = hexToNumber(snapshot.status ?? (snapshot.receipt as Record<string, unknown> | undefined)?.status);
  if (receiptStatus !== 1) {
    return { ok: false, status: 400, error: 'payment_reverted' };
  }
  const receiptHash = lowerHex((snapshot.receipt as Record<string, unknown> | undefined)?.blockHash);
  if (receiptHash && receiptHash !== paymentHash) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  const extracted = (snapshot.extracted as AuthorizationExtract | undefined) || authorizationFromReceipt(snapshot.receipt, {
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

export async function readFinalizedHead(
  opts: { reader?: BuyerAcceptanceChainReader; rpcUrl?: string | null } = {},
): Promise<{ ok: true; finalized_block: ChainBlock } | ChainReadFail> {
  let snapshot: Record<string, unknown>;
  try {
    snapshot = await readerOf(opts)({ head_only: true });
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
  const finalized = snapshot?.finalized as Record<string, unknown> | undefined;
  if (finalized) {
    const number = hexToNumber(finalized.number);
    const hash = lowerHex(finalized.hash);
    const timestamp = hexToNumber(finalized.timestamp);
    if (number != null && /^0x[0-9a-f]{64}$/.test(hash) && timestamp != null) {
      return { ok: true, finalized_block: { number, hash, timestamp } };
    }
  }
  return couldNotCheck(snapshot?.rpc_error === true ? 'rpc_unavailable' : 'finalized_unreadable');
}

export async function readFinalizedSettlement(
  evidence: { chain_id?: unknown; tx_hash?: unknown; log_index?: unknown; block_number?: unknown; block_hash?: unknown },
  opts: { reader?: BuyerAcceptanceChainReader; rpcUrl?: string | null } = {},
): Promise<ChainReadResult> {
  const txHash = canonicalTxHash(evidence?.tx_hash);
  const logIndex = canonicalLogIndex(evidence?.log_index);
  if (!txHash || logIndex == null) {
    return { ok: false, status: 400, error: 'invalid_payment_ref' };
  }
  const chainId = evidence?.chain_id == null ? BASE_CHAIN_ID : Number(evidence.chain_id);
  if (chainId !== BASE_CHAIN_ID) {
    return { ok: false, status: 400, error: 'chain_not_supported' };
  }
  let snapshot: Record<string, unknown>;
  try {
    snapshot = await readerOf(opts)({
      chain_id: BASE_CHAIN_ID,
      tx_hash: txHash,
      log_index: logIndex,
    });
  } catch {
    return couldNotCheck('rpc_unavailable');
  }
  if (!snapshot || snapshot.rpc_error === true) return couldNotCheck(typeof snapshot?.reason === 'string' ? snapshot.reason : 'rpc_unavailable');
  const finalizedNumber = hexToNumber((snapshot.finalized as ChainBlock | undefined)?.number);
  const finalizedHash = lowerHex((snapshot.finalized as ChainBlock | undefined)?.hash);
  const finalizedTimestamp = hexToNumber((snapshot.finalized as ChainBlock | undefined)?.timestamp);
  if (finalizedNumber == null || !/^0x[0-9a-f]{64}$/.test(finalizedHash) || finalizedTimestamp == null) {
    return couldNotCheck('finalized_unreadable');
  }
  if (snapshot.found === false) {
    return { ok: false, status: 400, error: 'payment_not_found' };
  }
  const paymentNumber = hexToNumber((snapshot.payment_block as ChainBlock | undefined)?.number);
  const paymentHash = lowerHex((snapshot.payment_block as ChainBlock | undefined)?.hash);
  const paymentTimestamp = hexToNumber((snapshot.payment_block as ChainBlock | undefined)?.timestamp);
  if (paymentNumber == null || !/^0x[0-9a-f]{64}$/.test(paymentHash) || paymentTimestamp == null) {
    return couldNotCheck('payment_block_unreadable');
  }
  if (paymentNumber > finalizedNumber) {
    return { ok: false, status: 400, error: 'payment_not_finalized' };
  }
  const receiptStatus = hexToNumber(snapshot.status ?? (snapshot.receipt as Record<string, unknown> | undefined)?.status);
  if (receiptStatus !== 1) {
    return { ok: false, status: 400, error: 'payment_reverted' };
  }
  const receiptHash = lowerHex((snapshot.receipt as Record<string, unknown> | undefined)?.blockHash);
  if (receiptHash && receiptHash !== paymentHash) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  if (evidence?.block_number != null && Number(evidence.block_number) !== paymentNumber) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  if (evidence?.block_hash != null && lowerHex(evidence.block_hash) !== paymentHash) {
    return { ok: false, status: 400, error: 'block_mismatch' };
  }
  const transfer = (snapshot.transfer as TransferExtract | undefined) || transferFromReceipt(snapshot.receipt, { log_index: logIndex });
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
