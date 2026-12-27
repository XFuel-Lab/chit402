/**
 * On-chain check for a holder-declared Tempo mainnet OUSD payment.
 *
 * Requires chain 4217, a status 1 receipt in a finalized block, no removed
 * log, and one OUSD Transfer to the declared payee. A second Transfer to
 * that payee is ambiguous unless the holder names the log index.
 *
 * TIP-20 emits TransferWithMemo beside Transfer for the same movement. The
 * Transfer log is the movement; the memo log only annotates it. The payer is
 * the Transfer `from`, never tx.from or feePayer.
 *
 * An RPC that does not answer, errors, or cannot name a finalized block is
 * could_not_check. Reasons are fixed codes, so an RPC URL or a provider
 * message never reaches the report.
 */

import { getAddress } from 'ethers';
import { ERC20_TRANSFER_TOPIC, isEvmAddress } from './base-payer.js';
import { fetchNoRedirect } from './fetch-guard.js';
import { assertOnline, isOffline, withOffline } from './offline.js';
import { assertHermeticRpc, openRpcDeadline, RPC_TIMEOUT_MS } from './rpc-deadline.js';

export const TEMPO_NETWORK = 'eip155:4217';
export const TEMPO_CHAIN_ID = 4217;
export const TEMPO_RPC_URL = 'https://rpc.tempo.xyz';
export const TEMPO_OUSD_ADDRESS = '0x20c0000000000000000000006a37da5c996874be';
export const TEMPO_OUSD_DECIMALS = 6;
/** Fee transfers go to this precompile. They are never a payment to the payee. */
export const TEMPO_FEE_MANAGER = '0xfeec000000000000000000000000000000000000';
/** keccak256("TransferWithMemo(address,address,uint256,bytes32)") */
export const TIP20_TRANSFER_WITH_MEMO_TOPIC = '0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0';

const TX_HASH = /^0x[0-9a-f]{64}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_WORD = /^0x0{24}[0-9a-fA-F]{40}$/;
const AMOUNT = /^[1-9][0-9]{0,77}$/;

export type TempoPaymentState = 'chain_checked' | 'mismatch' | 'ambiguous_transfer' | 'malformed' | 'could_not_check';

export interface TempoPaymentInput {
  txHash: string;
  payTo: string;
  /** Atomic OUSD units (6 decimals), as a decimal string. */
  amount?: string | null;
  payer?: string | null;
  asset?: string | null;
  logIndex?: number | null;
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  offline?: boolean;
}

export interface TempoTransfer {
  log_index: number;
  from: string;
  to: string;
  amount: string;
  asset: string;
  decimals: number;
  memo: string | null;
}

export interface TempoPaymentOutcome {
  state: TempoPaymentState;
  exit_code: 0 | 1 | 2;
  reason: string | null;
  /** Input field a malformed result names. Never the submitted value. */
  field: string | null;
  transfer: TempoTransfer | null;
  /** The receipt's feePayer when it is not the payer. It paid gas, not the payment. */
  sponsor: { fee_payer: string } | null;
  block_number: string | null;
  finalized_block: string | null;
}

interface OusdLog {
  kind: 'transfer' | 'memo';
  index: number;
  from: string;
  to: string;
  amount: bigint;
  memo: string | null;
}

interface RpcLog {
  address: string;
  topics: string[];
  data: unknown;
  index: number;
}

class RpcFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const EXIT: Record<TempoPaymentState, 0 | 1 | 2> = {
  chain_checked: 0,
  mismatch: 1,
  ambiguous_transfer: 1,
  malformed: 1,
  could_not_check: 2,
};

function outcome(
  state: TempoPaymentState,
  reason: string | null,
  extra: Partial<TempoPaymentOutcome> = {},
): TempoPaymentOutcome {
  return {
    state,
    exit_code: EXIT[state],
    reason,
    field: null,
    transfer: null,
    sponsor: null,
    block_number: null,
    finalized_block: null,
    ...extra,
  };
}

/** A 20-byte address, or null. A mixed-case address must carry a valid checksum. */
function addressOf(value: unknown): string | null {
  if (!isEvmAddress(value)) return null;
  try {
    return getAddress(value as string).toLowerCase();
  } catch {
    return null;
  }
}

function quantity(value: unknown): bigint | null {
  return typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value) ? BigInt(value) : null;
}

/** First declared field that is not in its canonical form, or null. */
export function tempoDeclaredFieldError(input: {
  payTo?: unknown;
  amount?: unknown;
  payer?: unknown;
  asset?: unknown;
  logIndex?: unknown;
}): string | null {
  if (!addressOf(input.payTo)) return 'payTo';
  if (input.amount != null && (typeof input.amount !== 'string' || !AMOUNT.test(input.amount))) return 'amount';
  if (input.payer != null && !addressOf(input.payer)) return 'payer';
  if (input.asset != null && !addressOf(input.asset)) return 'asset';
  if (input.logIndex != null && (!Number.isSafeInteger(input.logIndex) || (input.logIndex as number) < 0)) return 'log_index';
  return null;
}

async function tempoRpc(input: TempoPaymentInput, method: string, params: unknown[]): Promise<unknown> {
  assertOnline('tempo-payment');
  const url = input.rpcUrl || TEMPO_RPC_URL;
  if (!input.fetchImpl) assertHermeticRpc(url);
  const deadline = openRpcDeadline(input.timeoutMs ?? RPC_TIMEOUT_MS);
  // The race covers a fetch or a body read that ignores the abort signal.
  const expired = new Promise<never>((_, reject) => {
    deadline.signal.addEventListener('abort', () => reject(new RpcFailure('rpc_timeout')), { once: true });
  });
  const call = async (): Promise<unknown> => {
    const res = await fetchNoRedirect(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: deadline.signal,
    }, input.fetchImpl ?? globalThis.fetch);
    if (res.status === 429) throw new RpcFailure('rpc_rate_limited');
    if (!res.ok) throw new RpcFailure('rpc_error');
    const body = await res.json() as { result?: unknown; error?: unknown } | null;
    if (!body || typeof body !== 'object' || body.error) throw new RpcFailure('rpc_error');
    return body.result ?? null;
  };
  try {
    return await Promise.race([call(), expired]);
  } catch (err) {
    if (err instanceof RpcFailure) throw err;
    throw new RpcFailure(deadline.signal.aborted ? 'rpc_timeout' : 'rpc_error');
  } finally {
    deadline.cancel();
  }
}

function readLogs(value: unknown): { logs: RpcLog[]; removed: boolean } | null {
  if (!Array.isArray(value)) return null;
  const logs: RpcLog[] = [];
  const seen = new Set<bigint>();
  let removed = false;
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const row = item as { address?: unknown; topics?: unknown; data?: unknown; logIndex?: unknown; removed?: unknown };
    const index = quantity(row.logIndex);
    if (typeof row.address !== 'string' || !Array.isArray(row.topics) || index == null) return null;
    if (!row.topics.every((topic): topic is string => typeof topic === 'string')) return null;
    // Beyond a safe integer, two indexes can round to one number.
    if (index > BigInt(Number.MAX_SAFE_INTEGER) || seen.has(index)) return null;
    seen.add(index);
    if (row.removed === true) removed = true;
    logs.push({
      address: row.address.toLowerCase(),
      topics: row.topics.map((topic) => topic.toLowerCase()),
      data: row.data,
      index: Number(index),
    });
  }
  return { logs: logs.sort((a, b) => a.index - b.index), removed };
}

function isTransfer(log: RpcLog): boolean {
  return log.topics[0] === ERC20_TRANSFER_TOPIC && log.topics.length === 3;
}

function topicAddress(topic: string): string | null {
  return ADDRESS_WORD.test(topic) ? `0x${topic.slice(26)}` : null;
}

/** OUSD Transfer and TransferWithMemo logs in order. Null when one cannot be decoded. */
function readOusdLogs(logs: RpcLog[]): OusdLog[] | null {
  const out: OusdLog[] = [];
  for (const log of logs) {
    if (log.address !== TEMPO_OUSD_ADDRESS) continue;
    const memo = log.topics[0] === TIP20_TRANSFER_WITH_MEMO_TOPIC;
    if (!memo && log.topics[0] !== ERC20_TRANSFER_TOPIC) continue;
    const from = topicAddress(log.topics[1] ?? '');
    const to = topicAddress(log.topics[2] ?? '');
    if (log.topics.length !== (memo ? 4 : 3) || !from || !to) return null;
    if (memo && !WORD.test(log.topics[3])) return null;
    if (typeof log.data !== 'string' || !WORD.test(log.data)) return null;
    out.push({
      kind: memo ? 'memo' : 'transfer',
      index: log.index,
      from,
      to,
      amount: BigInt(log.data),
      memo: memo ? log.topics[3] : null,
    });
  }
  return out;
}

function sameMovement(a: OusdLog, b: OusdLog): boolean {
  return a.from === b.from && a.to === b.to && a.amount === b.amount;
}

/** The memo log that follows this Transfer, before any identical Transfer. */
function memoFor(transfer: OusdLog, logs: OusdLog[]): string | null {
  for (const log of logs) {
    if (log.index <= transfer.index || !sameMovement(log, transfer)) continue;
    return log.kind === 'memo' ? log.memo : null;
  }
  return null;
}

function isFeeTransfer(log: { from: string; to: string }): boolean {
  return log.to === TEMPO_FEE_MANAGER || log.from === TEMPO_FEE_MANAGER;
}

function selectTransfer(
  input: TempoPaymentInput,
  payTo: string,
  logs: RpcLog[],
  ousd: OusdLog[],
): { transfer: OusdLog } | { state: 'mismatch' | 'ambiguous_transfer'; reason: string } {
  if (input.logIndex != null) {
    const named = logs.find((log) => log.index === input.logIndex);
    if (!named || !isTransfer(named)) return { state: 'mismatch', reason: 'log_index_mismatch' };
    if (named.address !== TEMPO_OUSD_ADDRESS) return { state: 'mismatch', reason: 'token_mismatch' };
    const transfer = ousd.find((log) => log.index === input.logIndex) as OusdLog;
    if (transfer.to !== payTo || isFeeTransfer(transfer)) return { state: 'mismatch', reason: 'pay_to_mismatch' };
    return { transfer };
  }
  const matches = ousd.filter((log) => log.kind === 'transfer' && log.to === payTo && !isFeeTransfer(log));
  if (matches.length > 1) return { state: 'ambiguous_transfer', reason: 'ambiguous_transfer' };
  if (matches.length === 1) return { transfer: matches[0] };
  const otherToken = logs.some((log) => (
    log.address !== TEMPO_OUSD_ADDRESS && isTransfer(log) && topicAddress(log.topics[2]) === payTo
  ));
  return { state: 'mismatch', reason: otherToken ? 'token_mismatch' : 'pay_to_mismatch' };
}

/** Check one declared OUSD payment against the finalized Tempo transaction. */
export function verifyTempoPayment(input: TempoPaymentInput): Promise<TempoPaymentOutcome> {
  return withOffline(input.offline, () => checkTempoPayment(input));
}

async function checkTempoPayment(input: TempoPaymentInput): Promise<TempoPaymentOutcome> {
  if (typeof input.txHash !== 'string' || !TX_HASH.test(input.txHash)) {
    return outcome('malformed', 'field_malformed', { field: 'txHash' });
  }
  const field = tempoDeclaredFieldError(input);
  if (field) return outcome('malformed', 'field_malformed', { field });
  if (input.asset != null && addressOf(input.asset) !== TEMPO_OUSD_ADDRESS) {
    return outcome('mismatch', 'token_mismatch');
  }
  if (isOffline()) return outcome('could_not_check', 'offline');

  let receipt: Record<string, unknown>;
  let finalized: bigint | null;
  try {
    const chain = quantity(await tempoRpc(input, 'eth_chainId', []));
    if (chain == null) return outcome('could_not_check', 'rpc_error');
    if (chain !== BigInt(TEMPO_CHAIN_ID)) return outcome('mismatch', 'chain_id_mismatch');
    const raw = await tempoRpc(input, 'eth_getTransactionReceipt', [input.txHash]);
    if (raw == null) return outcome('could_not_check', 'transaction_not_found');
    if (typeof raw !== 'object') return outcome('could_not_check', 'rpc_error');
    receipt = raw as Record<string, unknown>;
  } catch (err) {
    return outcome('could_not_check', err instanceof RpcFailure ? err.code : 'rpc_error');
  }
  const status = quantity(receipt.status);
  const block = quantity(receipt.blockNumber);
  // A receipt for another transaction is a broken RPC, not evidence of a mismatch.
  if (String(receipt.transactionHash).toLowerCase() !== input.txHash || status == null || block == null) {
    return outcome('could_not_check', 'rpc_error');
  }
  if (status !== 1n) return outcome('mismatch', 'transaction_reverted', { block_number: block.toString() });

  try {
    const head = await tempoRpc(input, 'eth_getBlockByNumber', ['finalized', false]) as { number?: unknown } | null;
    finalized = quantity(head?.number);
  } catch {
    finalized = null;
  }
  if (finalized == null) {
    return outcome('could_not_check', 'finalized_unavailable', { block_number: block.toString() });
  }
  const seen = { block_number: block.toString(), finalized_block: finalized.toString() };
  if (block > finalized) return outcome('could_not_check', 'not_finalized', seen);

  const read = readLogs(receipt.logs);
  if (!read) return outcome('could_not_check', 'rpc_error', seen);
  if (read.removed) return outcome('could_not_check', 'log_removed', seen);
  const ousd = readOusdLogs(read.logs);
  if (!ousd) return outcome('could_not_check', 'rpc_error', seen);

  const picked = selectTransfer(input, addressOf(input.payTo) as string, read.logs, ousd);
  if ('state' in picked) return outcome(picked.state, picked.reason, seen);
  const { transfer } = picked;
  if (transfer.amount === 0n || (input.amount != null && transfer.amount !== BigInt(input.amount))) {
    return outcome('mismatch', 'amount_mismatch', seen);
  }
  if (input.payer != null && transfer.from !== addressOf(input.payer)) {
    return outcome('mismatch', 'payer_mismatch', seen);
  }
  const feePayer = addressOf(receipt.feePayer);
  return outcome('chain_checked', null, {
    ...seen,
    transfer: {
      log_index: transfer.index,
      from: transfer.from,
      to: transfer.to,
      amount: transfer.amount.toString(),
      asset: TEMPO_OUSD_ADDRESS,
      decimals: TEMPO_OUSD_DECIMALS,
      memo: memoFor(transfer, ousd),
    },
    sponsor: feePayer && feePayer !== transfer.from ? { fee_payer: feePayer } : null,
  });
}
