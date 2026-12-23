/**
 * On-chain check for a public attestation (0.4.6, Base only).
 *
 * Reads the Base transaction receipt and requires: chain 8453, status 1,
 * at least BASE_ANCHOR_MIN_CONFIRMATIONS blocks of depth, and a matching
 * USDC settlement. Without a signed auth nonce, that is exactly one
 * Transfer log from the signed asset contract to the signed payee, with an
 * amount equal to the signed settled_amount. Zero or two such logs is a
 * mismatch; other Transfers in the same tx (fee splits) are ignored.
 *
 * When `authNonce` is present, the receipt is bound to that EIP-3009
 * authorization: exactly one AuthorizationUsed(authorizer, nonce) on the
 * asset, and the immediately following log on that asset must be
 * Transfer(from = authorizer, to = payee, value = settledAmount).
 * Non-asset router logs are ignored; a later fee-split Transfer is not
 * the paired settlement. Sibling settlements in a batched tx are ignored.
 * The sender is the token sender, not tx.from, reported as a chain fact;
 * it is not signed and is not a payer claim. A receipt with a removed
 * log is could_not_check.
 *
 * An RPC that does not answer, errors, or returns null is could_not_check.
 */

import { assertOnline } from './offline.js';
import { jsonRpc } from './rpc-deadline.js';
import { BASE_RPC_URL, ERC20_TRANSFER_TOPIC } from './base-payer.js';
import { BASE_ANCHOR_MIN_CONFIRMATIONS } from './anchor-witness.js';

/** keccak256("AuthorizationUsed(address,bytes32)") */
export const EIP3009_AUTHORIZATION_USED_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';

const AUTH_NONCE = /^0x[0-9a-f]{64}$/;

export interface PublicPaymentInput {
  ref: string;
  asset: string;
  payee: string;
  settledAmount: string;
  rpcUrl?: string;
  authNonce?: string | null;
}

export interface PublicPaymentOutcome {
  state: 'pass' | 'fail' | 'could_not_check';
  reason: string | null;
  from: string | null;
}

type RpcLog = { address?: string; topics?: string[]; data?: string; removed?: boolean };
type RpcReceipt = { transactionHash?: string; status?: string; blockNumber?: string; logs?: RpcLog[] };

function hexToBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function topicAddress(topic: unknown): string | null {
  if (typeof topic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return `0x${topic.slice(26).toLowerCase()}`;
}

export function truncateAddress(address: string | null): string | null {
  if (!address || address.length < 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export async function verifyPublicBasePayment(input: PublicPaymentInput): Promise<PublicPaymentOutcome> {
  const match = /^base:(0x[0-9a-f]{64})$/.exec(input.ref || '');
  if (!match) return { state: 'could_not_check', reason: 'public_rail_unsupported', from: null };
  const txHash = match[1];
  const url = input.rpcUrl || process.env.BASE_RPC_URL || BASE_RPC_URL;
  let receipt: RpcReceipt | null;
  let chainId: unknown;
  let tip: unknown;
  try {
    assertOnline('public-payment');
    receipt = await jsonRpc(url, 'eth_getTransactionReceipt', [txHash]) as RpcReceipt | null;
    chainId = await jsonRpc(url, 'eth_chainId', []);
    tip = await jsonRpc(url, 'eth_blockNumber', []);
  } catch {
    return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  }
  if (!receipt || typeof receipt !== 'object') return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  const chain = hexToBigInt(chainId);
  if (chain == null) return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  if (chain !== 8453n) return { state: 'fail', reason: 'transfer_mismatch', from: null };
  if (typeof receipt.transactionHash === 'string' && receipt.transactionHash.toLowerCase() !== txHash) {
    return { state: 'fail', reason: 'transfer_mismatch', from: null };
  }
  const status = hexToBigInt(receipt.status);
  if (status == null) return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  if (status !== 1n) return { state: 'fail', reason: 'transfer_mismatch', from: null };
  const block = hexToBigInt(receipt.blockNumber);
  const head = hexToBigInt(tip);
  if (block == null || head == null) return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  if (head < block || head - block < BigInt(BASE_ANCHOR_MIN_CONFIRMATIONS)) {
    return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  }
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  // A removed log is a reorg in flight: the chain cannot confirm the transfer
  // right now. Could-not-check (exit 2), never a pass.
  if (logs.some((log) => log?.removed === true)) {
    return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  }
  const asset = input.asset.toLowerCase();
  const payee = input.payee.toLowerCase();
  if (input.authNonce != null) {
    return matchNoncedAuthorization(logs, asset, payee, input.settledAmount, input.authNonce);
  }
  const transfers = logs.filter((log) => (
    typeof log?.address === 'string'
    && log.address.toLowerCase() === asset
    && Array.isArray(log.topics)
    && log.topics.length === 3
    && String(log.topics[0]).toLowerCase() === ERC20_TRANSFER_TOPIC
    && topicAddress(log.topics[2]) === payee
  ));
  if (transfers.length !== 1) return { state: 'fail', reason: 'transfer_mismatch', from: null };
  const amount = hexToBigInt(transfers[0].data);
  if (amount == null || amount.toString() !== input.settledAmount) {
    return { state: 'fail', reason: 'transfer_mismatch', from: null };
  }
  return { state: 'pass', reason: null, from: topicAddress(transfers[0].topics?.[1]) };
}

function mismatch(): PublicPaymentOutcome {
  return { state: 'fail', reason: 'transfer_mismatch', from: null };
}

function isAssetLog(log: RpcLog | undefined, asset: string): log is RpcLog {
  return typeof log?.address === 'string' && log.address.toLowerCase() === asset;
}

function isAuthorizationUsed(log: RpcLog | undefined, asset: string): boolean {
  return isAssetLog(log, asset)
    && Array.isArray(log.topics)
    && log.topics.length >= 1
    && String(log.topics[0]).toLowerCase() === EIP3009_AUTHORIZATION_USED_TOPIC;
}

function matchNoncedAuthorization(
  logs: RpcLog[],
  asset: string,
  payee: string,
  settledAmount: string,
  authNonce: string,
): PublicPaymentOutcome {
  if (typeof authNonce !== 'string' || !AUTH_NONCE.test(authNonce)) return mismatch();
  const assetLogs = logs.filter((log) => isAssetLog(log, asset));
  const hits: number[] = [];
  for (let k = 0; k < assetLogs.length; k += 1) {
    const log = assetLogs[k];
    const topics = log.topics;
    if (
      isAuthorizationUsed(log, asset)
      && topics
      && topics.length === 3
      && String(topics[2]).toLowerCase() === authNonce
    ) {
      hits.push(k);
    }
  }
  if (hits.length !== 1) return mismatch();
  const authorizer = topicAddress(assetLogs[hits[0]].topics?.[1]);
  if (authorizer == null) return mismatch();
  const paired = assetLogs[hits[0] + 1];
  if (
    !paired
    || !Array.isArray(paired.topics)
    || paired.topics.length !== 3
    || String(paired.topics[0]).toLowerCase() !== ERC20_TRANSFER_TOPIC
    || topicAddress(paired.topics[1]) !== authorizer
    || topicAddress(paired.topics[2]) !== payee
  ) {
    return mismatch();
  }
  const amount = hexToBigInt(paired.data);
  if (amount == null || amount.toString() !== settledAmount) return mismatch();
  return { state: 'pass', reason: null, from: authorizer };
}
