/**
 * PayAI / x402 `batch-settlement` voucher-channel evidence.
 *
 * Canonical spend key: `(network, "voucher", channel_id, signed_max_claimable)`.
 * Offline checks never report `VERIFIED_PUBLIC`. An unswept voucher is
 * `VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED`.
 */

import { keccak256, toUtf8Bytes } from 'ethers';
import { jsonRpc } from './rpc-deadline.js';
import { assertOnline, isOffline } from './offline.js';
import { ERC20_TRANSFER_TOPIC, BASE_RPC_URL } from './base-payer.js';
import { SOLANA_RPC_URL, fetchSolanaTransactionFinalized, type SolanaRpcGetTransactionResult } from './solana-payer.js';
import { solanaTransferAccountKeys } from './solana-transfer-ix.js';
import { prepareExternalText } from './v13/json-keys.js';
import { isSolanaSignature } from './solana-signature.js';

export const VOUCHER_EVIDENCE_SCHEMA = 'chit402.voucher_evidence.v1';
export const VOUCHER_OFFLINE_LABEL = 'VOUCHER_UNSWEPT_NOT_CHAIN_CHECKED';

const CANONICAL_AMOUNT = /^(0|[1-9][0-9]*)$/;
const EVM_CHANNEL = /^0x[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX = /^0x[0-9a-fA-F]{64}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_BYTES = 2 * 1024 * 1024;

export interface CanonicalVoucherKey {
  network: string;
  kind: 'voucher';
  channel_id: string;
  signed_max_claimable: string;
}

export interface NormalizedVoucher {
  ok: true;
  key: CanonicalVoucherKey;
  charged_cumulative_amount: string | null;
  payer: string | null;
  recipient: string | null;
  asset: string | null;
}

export interface NormalizeFailure {
  ok: false;
  reason: string;
}

export type NormalizeResult = NormalizedVoucher | NormalizeFailure;

export interface VoucherEvidenceReport {
  result: 'verified' | 'invalid' | 'could_not_check';
  exit_code: 0 | 1 | 2;
  reason: string | null;
  label: string | null;
  voucher_pending_total: string | null;
  channels: Array<{
    network: string;
    channel_id: string;
    latest_cumulative: string;
    settled_delta: string;
    pending: string;
    payer: string;
    recipient: string;
    asset: string;
  }>;
}

function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalAmount(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string' || !CANONICAL_AMOUNT.test(value)) return null;
  return value;
}

const EVM_CAIP2 = /^eip155:[1-9][0-9]*$/;
const SVM_CAIP2 = /^solana:[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_TX_CANON = /^0x[0-9a-fA-F]{64}$/;

function isEvmNetwork(network: string): boolean {
  return EVM_CAIP2.test(network);
}

function isSvmNetwork(network: string): boolean {
  return SVM_CAIP2.test(network);
}

function canonicalPayoutTx(network: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return null;
  if (isEvmNetwork(network)) return EVM_TX_CANON.test(value) ? value.toLowerCase() : null;
  if (isSvmNetwork(network)) return isSolanaSignature(value) ? value : null;
  return null;
}

function own(record: Record<string, unknown> | null, key: string): boolean {
  return !!record && Object.prototype.hasOwnProperty.call(record, key);
}

function canonicalChannelId(network: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (isEvmNetwork(network)) {
    const lower = value.toLowerCase();
    return EVM_CHANNEL.test(lower) ? lower : null;
  }
  if (isSvmNetwork(network)) return BASE58.test(value) ? value : null;
  return null;
}

function parseCommitment(value: unknown): { channel_id: string; signed_max_claimable: string } | null {
  if (typeof value !== 'string') return null;
  const split = value.lastIndexOf(':');
  if (split <= 0 || split === value.length - 1) return null;
  const channel_id = value.slice(0, split);
  const signed_max_claimable = canonicalAmount(value.slice(split + 1));
  if (!signed_max_claimable) return null;
  return { channel_id, signed_max_claimable };
}

function readNetwork(input: Record<string, unknown>): string | null {
  if (typeof input.network === 'string' && input.network.length > 0) return input.network;
  return null;
}

function sourceAgrees(
  current: { channel_id: string; signed_max_claimable: string } | null,
  next: { channel_id: string; signed_max_claimable: string },
): { channel_id: string; signed_max_claimable: string } | null {
  if (!current) return next;
  if (current.channel_id !== next.channel_id) return null;
  if (current.signed_max_claimable !== next.signed_max_claimable) return null;
  return current;
}

/**
 * Normalize SVM `extra.commitmentId`, EVM `channelState` + `signedMaxClaimable`,
 * a `voucher_commitment` reference, or a holder-supplied signed voucher.
 * Every supplied source must agree after canonical formatting.
 */
export function normalizeVoucherClaim(input: unknown): NormalizeResult {
  if (!plain(input)) return { ok: false, reason: 'voucher_malformed' };
  if (plain(input.payment) && Object.prototype.hasOwnProperty.call(input.payment, 'ref')) {
    return { ok: false, reason: 'voucher_payment_ref_forbidden' };
  }
  if (plain(input.payment) && Object.prototype.hasOwnProperty.call(input.payment, 'auth_nonce')) {
    return { ok: false, reason: 'voucher_auth_nonce_forbidden' };
  }
  if (Object.prototype.hasOwnProperty.call(input, 'ref')) {
    return { ok: false, reason: 'voucher_payment_ref_forbidden' };
  }
  if (Object.prototype.hasOwnProperty.call(input, 'auth_nonce')) {
    return { ok: false, reason: 'voucher_auth_nonce_forbidden' };
  }

  const extra = plain(input.extra) ? input.extra : null;
  const channelState = plain(input.channelState) ? input.channelState : null;
  const extraChannelState = extra && plain(extra.channelState) ? extra.channelState : null;
  const voucherState = plain(input.voucherState) ? input.voucherState : null;
  const extraVoucherState = extra && plain(extra.voucherState) ? extra.voucherState : null;
  const voucher = plain(input.voucher) ? input.voucher : null;
  const extraVoucher = extra && plain(extra.voucher) ? extra.voucher : null;

  const network = readNetwork(input);
  if (!network || (!isEvmNetwork(network) && !isSvmNetwork(network))) {
    return { ok: false, reason: 'voucher_network_invalid' };
  }

  let agreed: { channel_id: string; signed_max_claimable: string } | null = null;
  const take = (channelRaw: unknown, amountRaw: unknown): NormalizeFailure | null => {
    const channel = canonicalChannelId(network, channelRaw);
    const amount = canonicalAmount(amountRaw);
    if (!channel || !amount) return { ok: false, reason: 'voucher_channel_invalid' };
    const next = sourceAgrees(agreed, { channel_id: channel, signed_max_claimable: amount });
    if (!next) return { ok: false, reason: 'voucher_source_disagreement' };
    agreed = next;
    return null;
  };

  const commitments = [
    own(extra, 'commitmentId') ? extra!.commitmentId : undefined,
    own(input, 'commitmentId') ? input.commitmentId : undefined,
    own(input, 'extra_commitmentId') ? input.extra_commitmentId : undefined,
  ].filter((value) => value !== undefined);
  for (const commitmentRaw of commitments) {
    const parsed = parseCommitment(commitmentRaw);
    if (!parsed) return { ok: false, reason: 'voucher_commitment_malformed' };
    const failed = take(parsed.channel_id, parsed.signed_max_claimable);
    if (failed) return failed;
  }

  const channelIds = [
    own(input, 'channel_id') ? input.channel_id : undefined,
    own(input, 'channelId') ? input.channelId : undefined,
    own(channelState, 'channelId') ? channelState!.channelId : undefined,
    own(extraChannelState, 'channelId') ? extraChannelState!.channelId : undefined,
  ].filter((value) => value !== undefined);
  const signedAmounts = [
    own(input, 'signedMaxClaimable') ? input.signedMaxClaimable : undefined,
    own(input, 'signed_max_claimable') ? input.signed_max_claimable : undefined,
    own(channelState, 'signedMaxClaimable') ? channelState!.signedMaxClaimable : undefined,
    own(extraChannelState, 'signedMaxClaimable') ? extraChannelState!.signedMaxClaimable : undefined,
    own(voucherState, 'signedMaxClaimable') ? voucherState!.signedMaxClaimable : undefined,
    own(extraVoucherState, 'signedMaxClaimable') ? extraVoucherState!.signedMaxClaimable : undefined,
    own(voucher, 'maxClaimableAmount') ? voucher!.maxClaimableAmount : undefined,
    own(voucher, 'signedMaxClaimable') ? voucher!.signedMaxClaimable : undefined,
    own(extraVoucher, 'maxClaimableAmount') ? extraVoucher!.maxClaimableAmount : undefined,
    own(extraVoucher, 'signedMaxClaimable') ? extraVoucher!.signedMaxClaimable : undefined,
  ].filter((value) => value !== undefined);

  if (channelIds.length > 0 || signedAmounts.length > 0) {
    if (channelIds.length === 0 || signedAmounts.length === 0) {
      const chargedPresent = own(input, 'chargedCumulativeAmount') || own(input, 'charged_cumulative_amount');
      if (chargedPresent && signedAmounts.length === 0) return { ok: false, reason: 'voucher_charged_without_signed_max' };
      return { ok: false, reason: 'voucher_incomplete' };
    }
    for (const channelRaw of channelIds) {
      for (const amountRaw of signedAmounts) {
        const failed = take(channelRaw, amountRaw);
        if (failed) return failed;
      }
    }
  }

  if (input.reference != null) {
    if (!plain(input.reference)) return { ok: false, reason: 'voucher_reference_malformed' };
    if (input.reference.type !== 'voucher_commitment') return { ok: false, reason: 'voucher_reference_malformed' };
    if (input.reference.scheme != null && input.reference.scheme !== 'batch-settlement') {
      return { ok: false, reason: 'voucher_reference_malformed' };
    }
    const parsed = parseCommitment(input.reference.value);
    if (!parsed) return { ok: false, reason: 'voucher_commitment_malformed' };
    const failed = take(parsed.channel_id, parsed.signed_max_claimable);
    if (failed) return failed;
  }

  const chargedValues = [
    own(input, 'chargedCumulativeAmount') ? input.chargedCumulativeAmount : undefined,
    own(input, 'charged_cumulative_amount') ? input.charged_cumulative_amount : undefined,
    own(channelState, 'chargedCumulativeAmount') ? channelState!.chargedCumulativeAmount : undefined,
    own(extraChannelState, 'chargedCumulativeAmount') ? extraChannelState!.chargedCumulativeAmount : undefined,
    own(extra, 'chargedCumulativeAmount') ? extra!.chargedCumulativeAmount : undefined,
  ].filter((value) => value !== undefined);
  let charged: string | null = null;
  for (const value of chargedValues) {
    if (typeof value !== 'string' || !CANONICAL_AMOUNT.test(value)) {
      return { ok: false, reason: 'voucher_charged_malformed' };
    }
    if (charged != null && charged !== value) return { ok: false, reason: 'voucher_source_disagreement' };
    charged = value;
  }

  if (!agreed) {
    if (charged != null) return { ok: false, reason: 'voucher_charged_without_signed_max' };
    return { ok: false, reason: 'voucher_incomplete' };
  }
  const canonical = agreed as { channel_id: string; signed_max_claimable: string };
  if (charged != null && BigInt(charged) > BigInt(canonical.signed_max_claimable)) {
    return { ok: false, reason: 'voucher_charged_exceeds_signed_max' };
  }

  if (Object.prototype.hasOwnProperty.call(input, 'transaction')) {
    const tx = input.transaction;
    if (tx === '') {
      // Empty transaction is the voucher-acceptance form; the commitment is required.
    } else if (typeof tx === 'string' && tx.length > 0) {
      return { ok: false, reason: 'voucher_transaction_forbidden' };
    } else if (tx != null) {
      return { ok: false, reason: 'voucher_transaction_forbidden' };
    }
  }

  const payer = typeof input.payer === 'string' ? input.payer : null;
  const recipient = typeof input.recipient === 'string'
    ? input.recipient
    : (typeof input.payee === 'string' ? input.payee : null);
  const asset = typeof input.asset === 'string' ? input.asset : null;

  return {
    ok: true,
    key: {
      network,
      kind: 'voucher',
      channel_id: canonical.channel_id,
      signed_max_claimable: canonical.signed_max_claimable,
    },
    charged_cumulative_amount: charged,
    payer,
    recipient,
    asset,
  };
}

function rowKind(row: Record<string, unknown>): string | null {
  if (typeof row.kind === 'string') return row.kind;
  if (typeof row.type === 'string') return row.type;
  return null;
}

function party(value: unknown, network: string): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (isEvmNetwork(network)) return EVM_ADDR.test(value) ? value.toLowerCase() : null;
  return BASE58.test(value) ? value : null;
}

interface ChannelState {
  network: string;
  channel_id: string;
  latest: bigint;
  charged: bigint | null;
  settled: bigint;
  payer: string;
  recipient: string;
  asset: string;
  lastWatermark: bigint;
}

export function evaluateVoucherEvidenceOffline(document: unknown): VoucherEvidenceReport {
  const fail = (reason: string): VoucherEvidenceReport => ({
    result: 'invalid',
    exit_code: 1,
    reason,
    label: null,
    voucher_pending_total: null,
    channels: [],
  });
  if (!plain(document) || document.schema !== VOUCHER_EVIDENCE_SCHEMA) return fail('voucher_schema_invalid');
  if (!Array.isArray(document.rows)) return fail('voucher_schema_invalid');

  const channels = new Map<string, ChannelState>();
  const seenClaims = new Map<string, string>();
  const seenSweeps = new Map<string, string>();

  for (const raw of document.rows) {
    if (!plain(raw)) return fail('voucher_row_malformed');
    const kind = rowKind(raw);
    if (kind === 'voucher_claim') {
      if (typeof raw.transaction === 'string' && raw.transaction.length > 0) {
        return fail('voucher_transaction_forbidden');
      }
      const normalized = normalizeVoucherClaim(raw);
      if (!normalized.ok) return fail(normalized.reason);
      const network = normalized.key.network;
      const payer = party(normalized.payer ?? raw.payer, network);
      const recipient = party(normalized.recipient ?? raw.recipient ?? raw.payee, network);
      const asset = party(normalized.asset ?? raw.asset, network);
      if (!payer || !recipient || !asset) return fail('voucher_party_invalid');
      const channelKey = `${network}\n${normalized.key.channel_id}`;
      const claimKey = `${network}\nvoucher\n${normalized.key.channel_id}\n${normalized.key.signed_max_claimable}`;
      const fingerprint = JSON.stringify({
        payer,
        recipient,
        asset,
        signed_max_claimable: normalized.key.signed_max_claimable,
        charged: normalized.charged_cumulative_amount,
      });
      const priorClaim = seenClaims.get(claimKey);
      if (priorClaim != null) {
        if (priorClaim !== fingerprint) return fail('voucher_duplicate_conflict');
        continue;
      }
      seenClaims.set(claimKey, fingerprint);

      const ceiling = BigInt(normalized.key.signed_max_claimable);
      const charged = normalized.charged_cumulative_amount != null
        ? BigInt(normalized.charged_cumulative_amount)
        : null;
      const existing = channels.get(channelKey);
      if (!existing) {
        channels.set(channelKey, {
          network,
          channel_id: normalized.key.channel_id,
          latest: ceiling,
          charged,
          settled: 0n,
          payer,
          recipient,
          asset,
          lastWatermark: 0n,
        });
        continue;
      }
      if (existing.payer !== payer || existing.recipient !== recipient || existing.asset !== asset) {
        return fail('voucher_channel_party_conflict');
      }
      if (ceiling < existing.latest) return fail('voucher_cumulative_decreased');
      if (charged != null && existing.charged != null && charged < existing.charged) {
        return fail('voucher_cumulative_decreased');
      }
      existing.latest = ceiling;
      if (charged != null) existing.charged = charged;
      continue;
    }

    if (kind === 'channel_sweep') {
      const network = typeof raw.network === 'string' ? raw.network : '';
      const channel = canonicalChannelId(network, raw.channel_id ?? raw.channelId);
      if (!network || !channel) return fail('voucher_sweep_malformed');
      const delta = canonicalAmount(raw.settled_delta ?? raw.settledDelta);
      const before = canonicalAmount(raw.claimed_watermark_before ?? raw.claimedWatermarkBefore);
      const after = canonicalAmount(raw.claimed_watermark_after ?? raw.claimedWatermarkAfter);
      if (delta == null || before == null || after == null) return fail('voucher_sweep_malformed');
      if (BigInt(after) - BigInt(before) !== BigInt(delta)) return fail('voucher_sweep_watermark_mismatch');
      const channelKey = `${network}\n${channel}`;
      const existing = channels.get(channelKey);
      if (!existing) return fail('voucher_sweep_unknown_channel');
      const payer = raw.payer != null ? party(raw.payer, network) : existing.payer;
      const recipient = raw.recipient != null || raw.payee != null
        ? party(raw.recipient ?? raw.payee, network)
        : existing.recipient;
      const asset = raw.asset != null ? party(raw.asset, network) : existing.asset;
      if (!payer || !recipient || !asset) return fail('voucher_party_invalid');
      if (existing.payer !== payer || existing.recipient !== recipient || existing.asset !== asset) {
        return fail('voucher_channel_party_conflict');
      }
      const payoutRaw = raw.payout_tx ?? raw.transaction;
      if (payoutRaw != null && payoutRaw !== '') {
        const payout = canonicalPayoutTx(network, payoutRaw);
        if (!payout) return fail('voucher_sweep_tx_invalid');
        const sweepKey = `${network}\n${channel}\n${payout}`;
        const fingerprint = JSON.stringify({
          delta,
          before,
          after,
          payer,
          recipient,
          asset,
        });
        const priorSweep = seenSweeps.get(sweepKey);
        if (priorSweep != null) {
          if (priorSweep !== fingerprint) return fail('voucher_duplicate_conflict');
          continue;
        }
        seenSweeps.set(sweepKey, fingerprint);
      }
      if (BigInt(before) !== existing.lastWatermark && existing.settled !== 0n) {
        return fail('voucher_sweep_watermark_mismatch');
      }
      if (BigInt(before) < existing.lastWatermark) return fail('voucher_sweep_watermark_mismatch');
      existing.settled += BigInt(delta);
      existing.lastWatermark = BigInt(after);
      if (existing.settled > existing.latest) return fail('voucher_sweep_exceeds_claim');
      continue;
    }

    return fail('voucher_row_kind_invalid');
  }

  let pendingTotal = 0n;
  const out = [...channels.values()]
    .sort((a, b) => a.network.localeCompare(b.network) || a.channel_id.localeCompare(b.channel_id))
    .map((channel) => {
      const accounted = channel.charged ?? channel.latest;
      const pending = accounted > channel.settled ? accounted - channel.settled : 0n;
      pendingTotal += pending;
      return {
        network: channel.network,
        channel_id: channel.channel_id,
        latest_cumulative: channel.latest.toString(),
        settled_delta: channel.settled.toString(),
        pending: pending.toString(),
        payer: channel.payer,
        recipient: channel.recipient,
        asset: channel.asset,
      };
    });

  return {
    result: 'verified',
    exit_code: 0,
    reason: null,
    label: VOUCHER_OFFLINE_LABEL,
    voucher_pending_total: pendingTotal.toString(),
    channels: out,
  };
}

export function parseVoucherEvidenceText(text: string): { ok: true; document: unknown } | { ok: false; reason: string } {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return { ok: false, reason: 'voucher_input_limit_exceeded' };
  const prepared = prepareExternalText(text);
  if (prepared.scan.duplicate || prepared.scan.loneSurrogate || prepared.scan.unscannable) {
    return { ok: false, reason: 'voucher_unreadable' };
  }
  try {
    return { ok: true, document: JSON.parse(prepared.text) as unknown };
  } catch {
    return { ok: false, reason: 'voucher_unreadable' };
  }
}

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

/** `settle(address,address)` — sweeps claimed funds. Claim-only calls are refused. */
const EVM_SETTLE_SELECTOR = '0x9db32a8f';
/** `claimWithSignature((bytes32,uint256)[],bytes)` — accounting only, no payout. */
const EVM_CLAIM_SELECTOR = '0xeeb9dbea';

function calldataAddress(input: string, index: number): string | null {
  const start = 10 + index * 64;
  if (input.length < start + 64) return null;
  const word = input.slice(start, start + 64);
  if (!/^[0-9a-fA-F]{64}$/.test(word)) return null;
  return `0x${word.slice(24).toLowerCase()}`;
}

function evmCallKind(input: unknown): 'settle' | 'claim' | 'other' | 'missing' {
  if (typeof input !== 'string' || input.length < 10) return 'missing';
  const selector = input.slice(0, 10).toLowerCase();
  if (selector === EVM_SETTLE_SELECTOR) return 'settle';
  if (selector === EVM_CLAIM_SELECTOR) return 'claim';
  return 'other';
}

/** `Claimed(bytes32,address,uint128,uint128)` — indexed channel id is topic 1. */
const EVM_CLAIMED_TOPIC = keccak256(toUtf8Bytes('Claimed(bytes32,address,uint128,uint128)')).toLowerCase();

function claimedTotal(data: unknown): bigint | null {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]{128}$/.test(data)) return null;
  return BigInt(`0x${data.slice(66)}`);
}

function claimPrecedesSettle(log: Record<string, unknown>, settleBlock: bigint, settleIndex: bigint): boolean {
  const block = hexToBigInt(log.blockNumber);
  const index = hexToBigInt(log.transactionIndex);
  if (block == null || index == null) return false;
  if (block < settleBlock) return true;
  return block === settleBlock && index < settleIndex;
}

/** Public Base RPC rejects `eth_getLogs` spans wider than this. */
const EVM_LOG_SPAN = 500n;
/** Claim search stops this many blocks before the settle block. */
const EVM_CLAIM_LOOKBACK = 50_000n;
/** One channel's claim search cannot run longer than this. */
const EVM_CLAIM_SCAN_MS = 30_000;

function hexBlock(value: bigint): string {
  return `0x${value.toString(16)}`;
}

/** `claim` records `Claimed`; `settle` pays the receiver and does not name the channel. */
function channelClaimedBeforeSettle(
  logs: unknown[],
  settlement: string,
  channelId: string,
  watermarkAfter: bigint,
  settleBlock: bigint,
  settleIndex: bigint,
): boolean {
  const want = channelId.toLowerCase();
  for (const log of logs) {
    if (!plain(log) || typeof log.address !== 'string') continue;
    if (log.address.toLowerCase() !== settlement) continue;
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (String(topics[0] || '').toLowerCase() !== EVM_CLAIMED_TOPIC) continue;
    if (typeof topics[1] !== 'string' || topics[1].toLowerCase() !== want) continue;
    if (!claimPrecedesSettle(log, settleBlock, settleIndex)) continue;
    const total = claimedTotal(log.data);
    if (total != null && total >= watermarkAfter) return true;
  }
  return false;
}

async function evmSweepPaid(input: {
  tx: string;
  asset: string;
  recipient: string;
  needed: bigint;
  channels: Array<{ channelId: string; watermarkAfter: bigint }>;
  rpcUrl?: string;
  fetchReceipt?: (tx: string, rpcUrl: string) => Promise<unknown>;
  fetchTransaction?: (tx: string, rpcUrl: string) => Promise<unknown>;
  fetchFinalizedBlock?: (rpcUrl: string) => Promise<unknown>;
  fetchLogs?: (filter: Record<string, unknown>, rpcUrl: string) => Promise<unknown>;
}): Promise<{ ok: true } | { ok: false; exit: 1 | 2; reason: string }> {
  const url = input.rpcUrl || process.env.BASE_RPC_URL || BASE_RPC_URL;
  let receipt: unknown;
  let transaction: unknown;
  let finalized: unknown;
  try {
    assertOnline('voucher-sweep');
    const receiptFetch = input.fetchReceipt || ((tx, rpcUrl) => jsonRpc(rpcUrl, 'eth_getTransactionReceipt', [tx]));
    const txFetch = input.fetchTransaction || ((tx, rpcUrl) => jsonRpc(rpcUrl, 'eth_getTransactionByHash', [tx]));
    const blockFetch = input.fetchFinalizedBlock || ((rpcUrl) => jsonRpc(rpcUrl, 'eth_getBlockByNumber', ['finalized', false]));
    receipt = await receiptFetch(input.tx, url);
    transaction = await txFetch(input.tx, url);
    finalized = await blockFetch(url);
  } catch {
    return { ok: false, exit: 2, reason: 'voucher_sweep_rpc_unavailable' };
  }
  if (receipt == null || typeof receipt !== 'object' || transaction == null || typeof transaction !== 'object') {
    return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  }
  if (finalized == null || typeof finalized !== 'object') {
    return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  }
  const row = receipt as { status?: unknown; logs?: unknown; blockNumber?: unknown; transactionIndex?: unknown };
  const txRow = transaction as { input?: unknown; to?: unknown };
  const finalizedNumber = hexToBigInt((finalized as { number?: unknown }).number);
  const receiptNumber = hexToBigInt(row.blockNumber);
  if (finalizedNumber == null || receiptNumber == null) {
    return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  }
  if (receiptNumber > finalizedNumber) {
    return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  }
  if (row.status !== '0x1' && row.status !== 1 && row.status !== '1') {
    return { ok: false, exit: 1, reason: 'voucher_sweep_tx_failed' };
  }
  const kind = evmCallKind(txRow.input);
  if (kind === 'missing') return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  if (kind === 'claim') return { ok: false, exit: 1, reason: 'voucher_sweep_claim_only' };
  if (kind !== 'settle') return { ok: false, exit: 1, reason: 'voucher_sweep_not_settle' };
  const settleInput = String(txRow.input);
  const settleRecipient = calldataAddress(settleInput, 0);
  const settleAsset = calldataAddress(settleInput, 1);
  if (settleRecipient !== input.recipient.toLowerCase() || settleAsset !== input.asset.toLowerCase()) {
    return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
  }
  if (!Array.isArray(row.logs)) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  if (row.logs.some((log) => plain(log) && log.removed === true)) {
    return { ok: false, exit: 2, reason: 'voucher_sweep_log_removed' };
  }
  if (typeof txRow.to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(txRow.to)) {
    return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  }
  const settlement = txRow.to.toLowerCase();
  const settleIndex = hexToBigInt(row.transactionIndex);
  if (receiptNumber == null || settleIndex == null || typeof row.blockNumber !== 'string') {
    return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  }
  const logFetch = input.fetchLogs || ((filter, rpcUrl) => jsonRpc(rpcUrl, 'eth_getLogs', [filter]));
  for (const channel of input.channels) {
    let bound = false;
    let windowEnd = receiptNumber;
    const earliest = receiptNumber > EVM_CLAIM_LOOKBACK ? receiptNumber - EVM_CLAIM_LOOKBACK : 0n;
    const scanStarted = Date.now();
    while (windowEnd >= earliest) {
      if (Date.now() - scanStarted > EVM_CLAIM_SCAN_MS) {
        return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
      }
      const windowStart = windowEnd >= earliest + EVM_LOG_SPAN - 1n
        ? windowEnd - (EVM_LOG_SPAN - 1n)
        : earliest;
      let page: unknown;
      try {
        page = await logFetch({
          address: settlement,
          fromBlock: hexBlock(windowStart),
          toBlock: hexBlock(windowEnd),
          topics: [EVM_CLAIMED_TOPIC, channel.channelId],
        }, url);
      } catch {
        return { ok: false, exit: 2, reason: 'voucher_sweep_rpc_unavailable' };
      }
      if (!Array.isArray(page)) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
      if (page.some((log) => plain(log) && log.removed === true)) {
        return { ok: false, exit: 2, reason: 'voucher_sweep_log_removed' };
      }
      if (channelClaimedBeforeSettle(
        page,
        settlement,
        channel.channelId,
        channel.watermarkAfter,
        receiptNumber,
        settleIndex,
      )) {
        bound = true;
        break;
      }
      if (windowStart === earliest) break;
      windowEnd = windowStart - 1n;
    }
    if (!bound && earliest > 0n) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
    if (!bound) return { ok: false, exit: 1, reason: 'voucher_sweep_channel_mismatch' };
  }
  let paid = 0n;
  const asset = input.asset.toLowerCase();
  const recipient = input.recipient.toLowerCase();
  for (const log of row.logs) {
    if (!plain(log) || typeof log.address !== 'string') continue;
    if (log.address.toLowerCase() !== asset) continue;
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (String(topics[0] || '').toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    if (topicAddress(topics[1]) !== settlement) continue;
    if (topicAddress(topics[2]) !== recipient) continue;
    const amount = hexToBigInt(log.data);
    if (amount == null) return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
    paid += amount;
  }
  if (paid < input.needed) return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
  return { ok: true };
}

function svmAccountCredit(
  tx: SolanaRpcGetTransactionResult,
  account: string,
  mint: string,
  recipient: string,
): bigint | null {
  if (tx.meta == null) return null;
  const keys = solanaTransferAccountKeys(tx);
  const index = keys.indexOf(account);
  if (index < 0) return null;
  const pre = tx.meta.preTokenBalances;
  const post = tx.meta.postTokenBalances;
  if (!Array.isArray(pre) || !Array.isArray(post)) return null;
  const beforeRow = pre.find((row) => row && row.accountIndex === index && row.mint === mint);
  const afterRow = post.find((row) => row && row.accountIndex === index && row.mint === mint);
  if (!afterRow || typeof afterRow.uiTokenAmount?.amount !== 'string' || !CANONICAL_AMOUNT.test(afterRow.uiTokenAmount.amount)) {
    return null;
  }
  if (typeof afterRow.owner === 'string' && afterRow.owner !== recipient && account !== recipient) return -1n;
  let was = 0n;
  if (beforeRow) {
    if (typeof beforeRow.uiTokenAmount?.amount !== 'string' || !CANONICAL_AMOUNT.test(beforeRow.uiTokenAmount.amount)) return null;
    was = BigInt(beforeRow.uiTokenAmount.amount);
  }
  const now = BigInt(afterRow.uiTokenAmount.amount);
  return now > was ? now - was : 0n;
}

const PAYMENT_CHANNELS_PROGRAM = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const SETTLE_DISCRIMINATOR = 2;
const SETTLE_AND_SEAL_DISCRIMINATOR = 4;
const DISTRIBUTE_DISCRIMINATOR = 7;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function decodeBase58(value: string): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  const digits: number[] = [0];
  for (let i = zeros; i < value.length; i += 1) {
    const idx = BASE58_ALPHABET.indexOf(value[i]);
    if (idx < 0) return null;
    let carry = idx;
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] * 58;
      digits[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = Buffer.alloc(zeros + digits.length);
  for (let i = 0; i < digits.length; i += 1) out[out.length - 1 - i] = digits[i];
  return out;
}

function instructionProgramId(ix: { programId?: string; programIdIndex?: number }, keys: string[]): string {
  if (typeof ix.programId === 'string' && ix.programId.length > 0) return ix.programId;
  if (typeof ix.programIdIndex === 'number' && Number.isInteger(ix.programIdIndex) && ix.programIdIndex >= 0 && ix.programIdIndex < keys.length) {
    return keys[ix.programIdIndex] || '';
  }
  return '';
}

function instructionAccount(ix: { accounts?: Array<string | number> }, keys: string[], position: number): string | null {
  const item = Array.isArray(ix.accounts) ? ix.accounts[position] : undefined;
  if (typeof item === 'string' && item.length > 0) return item;
  if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && keys[item]) return keys[item];
  return null;
}

interface SvmChannelIx {
  channel: string;
  channelToken: string | null;
  payouts: Array<{ account: string; recipient: string }>;
  mint: string | null;
  kind: 'distribute' | 'settle';
  topIndex: number;
  innerIndex: number | null;
}

interface DistributeEntry {
  recipient: string;
  bps: number;
}

const DISTRIBUTE_FIXED_ACCOUNTS = 11;

/** Bind payment-channels instructions by program id and discriminator, never by log text. */
function encodeBase58(bytes: Buffer): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits: number[] = [0];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return `${'1'.repeat(zeros)}${digits.reverse().map((digit) => BASE58_ALPHABET[digit]).join('')}`;
}

function decodeDistribute(data: Buffer): DistributeEntry[] | null {
  if (data.length < 5 || data[0] !== DISTRIBUTE_DISCRIMINATOR) return null;
  const count = data.readUInt32LE(1);
  if (count < 1 || count > 16 || data.length !== 5 + count * 34) return null;
  const entries: DistributeEntry[] = [];
  let bpsSum = 0;
  for (let index = 0; index < count; index += 1) {
    const offset = 5 + index * 34;
    const bps = data.readUInt16LE(offset + 32);
    if (bps === 0) return null;
    bpsSum += bps;
    entries.push({ recipient: encodeBase58(data.subarray(offset, offset + 32)), bps });
  }
  if (bpsSum > 10_000) return null;
  return entries;
}

function svmChannelInstructions(tx: SolanaRpcGetTransactionResult): SvmChannelIx[] | 'malformed' | null {
  const keys = solanaTransferAccountKeys(tx);
  const tops = tx.transaction?.message?.instructions;
  const groups = tx.meta?.innerInstructions;
  if (!Array.isArray(tops) && !Array.isArray(groups)) return null;
  const found: SvmChannelIx[] = [];
  let sawInstruction = false;
  const visit = (raw: unknown, topIndex: number, innerIndex: number | null): 'malformed' | null => {
    if (!raw || typeof raw !== 'object') return null;
    sawInstruction = true;
    const ix = raw as { programId?: string; programIdIndex?: number; accounts?: Array<string | number>; data?: string };
    if (instructionProgramId(ix, keys) !== PAYMENT_CHANNELS_PROGRAM) return null;
    if (typeof ix.data !== 'string') return null;
    const data = decodeBase58(ix.data);
    if (!data || data.length < 1) return null;
    const channel = instructionAccount(ix, keys, 0);
    if (!channel) return null;
    if (data[0] === DISTRIBUTE_DISCRIMINATOR) {
      const entries = decodeDistribute(data);
      const accounts = Array.isArray(ix.accounts) ? ix.accounts : [];
      if (!entries || accounts.length !== DISTRIBUTE_FIXED_ACCOUNTS + entries.length) return 'malformed';
      const payouts: Array<{ account: string; recipient: string }> = [];
      for (let position = 0; position < entries.length; position += 1) {
        const account = instructionAccount(ix, keys, DISTRIBUTE_FIXED_ACCOUNTS + position);
        if (!account) return 'malformed';
        payouts.push({ account, recipient: entries[position].recipient });
      }
      found.push({
        channel,
        channelToken: instructionAccount(ix, keys, 3),
        payouts,
        mint: instructionAccount(ix, keys, 7),
        kind: 'distribute',
        topIndex,
        innerIndex,
      });
    } else if (data[0] === SETTLE_DISCRIMINATOR || data[0] === SETTLE_AND_SEAL_DISCRIMINATOR) {
      found.push({
        channel,
        channelToken: null,
        payouts: [],
        mint: null,
        kind: 'settle',
        topIndex,
        innerIndex,
      });
    }
    return null;
  };
  if (Array.isArray(tops)) {
    for (let topIndex = 0; topIndex < tops.length; topIndex += 1) {
      if (visit(tops[topIndex], topIndex, null) === 'malformed') return 'malformed';
    }
  }
  if (Array.isArray(groups)) {
    for (const group of groups) {
      if (!group || !Array.isArray(group.instructions) || !Number.isInteger(group.index)) continue;
      for (let innerIndex = 0; innerIndex < group.instructions.length; innerIndex += 1) {
        if (visit(group.instructions[innerIndex], group.index, innerIndex) === 'malformed') return 'malformed';
      }
    }
  }
  if (!sawInstruction) return null;
  return found;
}

function tokenTransfer(ix: unknown, keys: string[]): { source: string; destination: string; mint: string | null; amount: bigint } | null {
  if (!ix || typeof ix !== 'object') return null;
  const row = ix as {
    programId?: string;
    programIdIndex?: number;
    accounts?: Array<string | number>;
    data?: string;
    parsed?: { type?: string; info?: Record<string, unknown> };
  };
  const program = instructionProgramId(row, keys);
  if (program !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' && program !== 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') {
    return null;
  }
  const parsed = row.parsed;
  if (parsed && (parsed.type === 'transfer' || parsed.type === 'transferChecked') && parsed.info) {
    const source = typeof parsed.info.source === 'string' ? parsed.info.source : null;
    const destination = typeof parsed.info.destination === 'string' ? parsed.info.destination : null;
    const mint = typeof parsed.info.mint === 'string' ? parsed.info.mint : null;
    const tokenAmount = parsed.info.tokenAmount && typeof parsed.info.tokenAmount === 'object'
      ? (parsed.info.tokenAmount as { amount?: unknown }).amount
      : parsed.info.amount;
    if (!source || !destination || typeof tokenAmount !== 'string' || !CANONICAL_AMOUNT.test(tokenAmount)) return null;
    return { source, destination, mint, amount: BigInt(tokenAmount) };
  }
  if (typeof row.data !== 'string') return null;
  const data = decodeBase58(row.data);
  if (!data || data.length < 9) return null;
  if (data[0] === 3 && data.length >= 9) {
    const source = instructionAccount(row, keys, 0);
    const destination = instructionAccount(row, keys, 1);
    if (!source || !destination) return null;
    return { source, destination, mint: null, amount: data.readBigUInt64LE(1) };
  }
  if (data[0] === 12 && data.length >= 10) {
    const source = instructionAccount(row, keys, 0);
    const mint = instructionAccount(row, keys, 1);
    const destination = instructionAccount(row, keys, 2);
    if (!source || !destination) return null;
    return { source, destination, mint, amount: data.readBigUInt64LE(1) };
  }
  return null;
}

function distributeInnerTransfers(
  tx: SolanaRpcGetTransactionResult,
  bound: SvmChannelIx,
): Array<{ source: string; destination: string; mint: string | null; amount: bigint }> | null {
  const groups = tx.meta?.innerInstructions;
  if (!Array.isArray(groups)) return null;
  const group = groups.find((row) => row && row.index === bound.topIndex);
  if (!group || !Array.isArray(group.instructions)) return [];
  const keys = solanaTransferAccountKeys(tx);
  const start = bound.innerIndex == null ? 0 : bound.innerIndex + 1;
  const found: Array<{ source: string; destination: string; mint: string | null; amount: bigint }> = [];
  for (let index = start; index < group.instructions.length; index += 1) {
    const ix = group.instructions[index] as { stackHeight?: number };
    if (bound.innerIndex != null) {
      const parent = group.instructions[bound.innerIndex] as { stackHeight?: number };
      if (typeof parent.stackHeight !== 'number' || typeof ix.stackHeight !== 'number') return null;
      if (ix.stackHeight <= parent.stackHeight) break;
    }
    const transfer = tokenTransfer(group.instructions[index], keys);
    if (transfer) found.push(transfer);
  }
  return found;
}

async function svmSweepPaid(input: {
  tx: string;
  asset: string;
  recipient: string;
  needed: bigint;
  channels: Array<{ channelId: string; watermarkAfter: bigint; delta: bigint }>;
  rpcUrl?: string;
  fetchTransaction?: (signature: string, rpcUrl: string) => Promise<SolanaRpcGetTransactionResult | null>;
}): Promise<{ ok: true } | { ok: false; exit: 1 | 2; reason: string }> {
  const url = input.rpcUrl || process.env.SOLANA_RPC_URL || SOLANA_RPC_URL;
  let tx: SolanaRpcGetTransactionResult | null;
  try {
    const fetcher = input.fetchTransaction || ((signature, rpcUrl) => fetchSolanaTransactionFinalized(signature, rpcUrl));
    tx = await fetcher(input.tx, url);
  } catch {
    return { ok: false, exit: 2, reason: 'voucher_sweep_rpc_unavailable' };
  }
  if (!tx) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  if (tx.meta == null) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  const signatures = tx.transaction?.signatures;
  if (!Array.isArray(signatures) || signatures[0] !== input.tx) {
    return { ok: false, exit: 1, reason: 'voucher_sweep_signature_mismatch' };
  }
  if (tx.meta.err != null) return { ok: false, exit: 1, reason: 'voucher_sweep_tx_failed' };
  const instructions = svmChannelInstructions(tx);
  if (instructions == null) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
  if (instructions === 'malformed') return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
  const distributes = instructions.filter((row) => row.kind === 'distribute');
  const settles = instructions.filter((row) => row.kind === 'settle');
  if (settles.length > 0 && distributes.length === 0) {
    return { ok: false, exit: 1, reason: 'voucher_sweep_claim_only' };
  }
  if (distributes.length === 0) {
    return { ok: false, exit: 1, reason: 'voucher_sweep_not_settle' };
  }
  let paid = 0n;
  for (const channel of input.channels) {
    const bound = distributes.find((row) => row.channel === channel.channelId);
    if (!bound || bound.payouts.length === 0 || !bound.channelToken) {
      return { ok: false, exit: 1, reason: 'voucher_sweep_channel_mismatch' };
    }
    if (bound.mint && bound.mint !== input.asset) {
      return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
    }
    const destinations = bound.payouts.filter((row) => row.recipient === input.recipient).map((row) => row.account);
    if (destinations.length === 0) return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
    const transfers = distributeInnerTransfers(tx, bound);
    if (transfers == null) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
    let channelCredit = 0n;
    for (const transfer of transfers) {
      if (transfer.source !== bound.channelToken || !destinations.includes(transfer.destination)) continue;
      if (transfer.mint && transfer.mint !== input.asset) continue;
      const owner = svmAccountCredit(tx, transfer.destination, input.asset, input.recipient);
      if (owner === -1n) return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
      if (owner == null) return { ok: false, exit: 2, reason: 'voucher_sweep_not_finalized' };
      channelCredit += transfer.amount;
    }
    if (channelCredit < channel.delta) return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
    paid += channelCredit;
  }
  if (paid < input.needed) return { ok: false, exit: 1, reason: 'voucher_sweep_mismatch' };
  return { ok: true };
}

export async function evaluateVoucherEvidence(input: {
  document: unknown;
  offline?: boolean;
  rpcUrl?: string;
  solanaRpcUrl?: string;
  fetchSolanaTransaction?: (signature: string, rpcUrl: string) => Promise<SolanaRpcGetTransactionResult | null>;
  fetchEvmReceipt?: (tx: string, rpcUrl: string) => Promise<unknown>;
  fetchEvmTransaction?: (tx: string, rpcUrl: string) => Promise<unknown>;
  fetchFinalizedBlock?: (rpcUrl: string) => Promise<unknown>;
  fetchEvmLogs?: (filter: Record<string, unknown>, rpcUrl: string) => Promise<unknown>;
}): Promise<VoucherEvidenceReport> {
  const offline = evaluateVoucherEvidenceOffline(input.document);
  if (offline.exit_code !== 0) return offline;
  if (input.offline || isOffline()) {
    return { ...offline, exit_code: 0, result: 'verified', label: VOUCHER_OFFLINE_LABEL };
  }

  const document = input.document as { rows: Array<Record<string, unknown>> };
  const sweeps = document.rows.filter((row) => plain(row) && rowKind(row) === 'channel_sweep');
  if (sweeps.length === 0) {
    return { ...offline, label: VOUCHER_OFFLINE_LABEL };
  }

  const byTx = new Map<string, {
    network: string;
    recipient: string;
    asset: string;
    needed: bigint;
    channelIds: string[];
    channels: Array<{ channelId: string; watermarkAfter: bigint; delta: bigint }>;
  }>();
  const seenOnline = new Set<string>();
  for (const sweep of sweeps) {
    const network = String(sweep.network || '');
    const rawTx = typeof sweep.payout_tx === 'string' ? sweep.payout_tx : (typeof sweep.transaction === 'string' ? sweep.transaction : '');
    if (!rawTx) {
      return { ...offline, result: 'could_not_check', exit_code: 2, reason: 'voucher_sweep_tx_missing', label: null };
    }
    const tx = canonicalPayoutTx(network, rawTx);
    if (!tx || (isEvmNetwork(network) && !EVM_TX.test(tx)) || (isSvmNetwork(network) && !isSolanaSignature(tx))) {
      return { ...offline, result: 'invalid', exit_code: 1, reason: 'voucher_sweep_tx_invalid', label: null };
    }
    const delta = BigInt(canonicalAmount(sweep.settled_delta ?? sweep.settledDelta) || '0');
    const recipientParty = party(sweep.recipient ?? sweep.payee, network)
      || offline.channels.find((channel) => channel.network === network && channel.channel_id === canonicalChannelId(network, sweep.channel_id ?? sweep.channelId))?.recipient;
    const assetParty = party(sweep.asset, network)
      || offline.channels.find((channel) => channel.network === network && channel.channel_id === canonicalChannelId(network, sweep.channel_id ?? sweep.channelId))?.asset;
    if (!recipientParty || !assetParty) {
      return { ...offline, result: 'invalid', exit_code: 1, reason: 'voucher_party_invalid', label: null };
    }
    const channelId = canonicalChannelId(network, sweep.channel_id ?? sweep.channelId);
    if (!channelId) {
      return { ...offline, result: 'invalid', exit_code: 1, reason: 'voucher_sweep_malformed', label: null };
    }
    const key = `${network}\n${tx}`;
    const prior = byTx.get(key) || {
      network,
      recipient: recipientParty,
      asset: assetParty,
      needed: 0n,
      channelIds: [],
      channels: [],
    };
    if (prior.recipient !== recipientParty || prior.asset !== assetParty) {
      return { ...offline, result: 'invalid', exit_code: 1, reason: 'voucher_sweep_mismatch', label: null };
    }
    const onlineKey = `${network}\n${channelId}\n${tx}`;
    if (seenOnline.has(onlineKey)) {
      byTx.set(key, prior);
      continue;
    }
    seenOnline.add(onlineKey);
    prior.needed += delta;
    if (!prior.channelIds.includes(channelId)) prior.channelIds.push(channelId);
    const watermarkAfter = BigInt(canonicalAmount(sweep.claimed_watermark_after ?? sweep.claimedWatermarkAfter) || '0');
    const seen = prior.channels.find((channel) => channel.channelId === channelId);
    if (seen) {
      if (watermarkAfter > seen.watermarkAfter) seen.watermarkAfter = watermarkAfter;
      seen.delta += delta;
    } else {
      prior.channels.push({ channelId, watermarkAfter, delta });
    }
    byTx.set(key, prior);
  }

  for (const group of byTx.values()) {
    const checked = isEvmNetwork(group.network)
      ? await evmSweepPaid({
        tx: [...byTx.entries()].find(([, value]) => value === group)![0].split('\n')[1],
        asset: group.asset,
        recipient: group.recipient,
        needed: group.needed,
        channels: group.channels,
        rpcUrl: input.rpcUrl,
        fetchReceipt: input.fetchEvmReceipt,
        fetchTransaction: input.fetchEvmTransaction,
        fetchFinalizedBlock: input.fetchFinalizedBlock,
        fetchLogs: input.fetchEvmLogs,
      })
      : await svmSweepPaid({
        tx: [...byTx.entries()].find(([, value]) => value === group)![0].split('\n')[1],
        asset: group.asset,
        recipient: group.recipient,
        needed: group.needed,
        channels: group.channels,
        rpcUrl: input.solanaRpcUrl,
        fetchTransaction: input.fetchSolanaTransaction,
      });
    if (!checked.ok) {
      return {
        ...offline,
        result: checked.exit === 1 ? 'invalid' : 'could_not_check',
        exit_code: checked.exit,
        reason: checked.reason,
        label: null,
      };
    }
  }

  return { ...offline, result: 'verified', exit_code: 0, reason: null, label: null };
}
