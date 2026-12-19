/**
 * Base EVM mandate contract reader. Off the money path.
 *
 * Resolves the settlement block from the payment transaction, verifies the
 * block hash, and pins eth_call to that hash. Revoked, inactive, expired,
 * over-spend, or payer mismatch yields fails. RPC timeout, abort, HTTP error,
 * malformed payload, missing receipt, hash mismatch, missing timestamp, or
 * multi-RPC disagreement yields unverified. Never throws to the caller and
 * never reuses a previous read.
 */
import { Interface } from 'ethers';
import {
  BASE_CHAIN_ID,
  ZERO_EVM_ADDRESS,
  buildAndSealIdentityRow,
  defaultFreshness,
  evmAddr,
  evmHash,
  evmStatePosition,
  evidenceDigest,
  paymentKeyFromReceipt,
  receiptJoinHash,
  sourceIdFor,
} from './identity-row-builder.js';
import {
  decodeBoolWord,
  decodeUintWord,
  ethCallAtHash,
  resolveSettlementBlock,
} from './identity-rpc.js';

export const MANDATE_SOURCE_KIND = 'mandate_contract';
export const MANDATE_PAYER_METHOD = 'mandate:getMandate';
const UINT64_MAX = 0xffffffffffffffffn;

const MANDATE_IFACE = new Interface([
  'function getMandate(bytes32 mandateId) view returns (address payer, address agent, uint64 expiresAt, uint256 spendCap, uint256 spent, bool active, bool revoked)',
]);

function observation(partial) {
  return {
    verdict: partial.verdict,
    reason: partial.reason,
    resolved_payer: partial.resolved_payer,
    read_position: partial.read_position,
    evidence: partial.evidence,
  };
}

function mandateIdOf(value) {
  if (typeof value !== 'string') return null;
  const hex = value.toLowerCase();
  if (/^0x[0-9a-f]{64}$/.test(hex)) return hex;
  if (/^[0-9a-f]{64}$/.test(hex)) return `0x${hex}`;
  return null;
}

function txRefOf(input) {
  return evmHash(input?.tx_ref || input?.payment_key?.tx_ref || '');
}

export function decodeMandate(data) {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]{448}$/.test(data)) return null;
  const hex = data.toLowerCase();
  const word = (i) => hex.slice(2 + i * 64, 2 + i * 64 + 64);
  if (!/^0{24}[0-9a-f]{40}$/.test(word(0)) || !/^0{24}[0-9a-f]{40}$/.test(word(1))) return null;
  const payer = evmAddr(`0x${word(0).slice(-40)}`);
  const agent = evmAddr(`0x${word(1).slice(-40)}`);
  const expiresAt = decodeUintWord(hex, 2);
  const spendCap = decodeUintWord(hex, 3);
  const spent = decodeUintWord(hex, 4);
  const active = decodeBoolWord(hex, 5);
  const revoked = decodeBoolWord(hex, 6);
  if (!payer || !agent || expiresAt == null || spendCap == null || spent == null || active == null || revoked == null) {
    return null;
  }
  if (expiresAt > UINT64_MAX) return null;
  return { payer, agent, expiresAt, spendCap, spent, active, revoked };
}

export async function observeMandate(input, opts = {}) {
  const settledPayer = evmAddr(input?.settled_payer || input?.payment_key?.payer || '');
  const contract = evmAddr(input?.contract || opts.contract || '');
  const mandateId = mandateIdOf(input?.mandate_id ?? input?.subject_id);
  const txRef = txRefOf(input);
  const fallbackPosition = evmStatePosition(null, null);
  const fallbackEvidence = {
    class: 'onchain_state',
    digest: evidenceDigest({ kind: MANDATE_SOURCE_KIND, status: 'unread' }),
    raw_ref: null,
  };
  if (!contract || !mandateId || !settledPayer) {
    return observation({
      verdict: 'unverified',
      reason: !settledPayer ? 'payment_key_not_checkable' : 'unbound_subject',
      resolved_payer: settledPayer || ZERO_EVM_ADDRESS,
      read_position: fallbackPosition,
      evidence: fallbackEvidence,
    });
  }
  if (input?.chain_id && input.chain_id !== BASE_CHAIN_ID) {
    return observation({
      verdict: 'unverified',
      reason: 'unsupported_source_kind',
      resolved_payer: settledPayer,
      read_position: fallbackPosition,
      evidence: fallbackEvidence,
    });
  }
  if (!txRef) {
    return observation({
      verdict: 'unverified',
      reason: 'position_unreadable',
      resolved_payer: settledPayer,
      read_position: fallbackPosition,
      evidence: fallbackEvidence,
    });
  }

  const pinned = await resolveSettlementBlock(opts, txRef);
  if (!pinned.ok) {
    return observation({
      verdict: 'unverified',
      reason: pinned.reason,
      resolved_payer: settledPayer,
      read_position: pinned.block
        ? evmStatePosition(pinned.block.number, pinned.block.hash)
        : fallbackPosition,
      evidence: {
        class: 'onchain_state',
        digest: evidenceDigest({ kind: MANDATE_SOURCE_KIND, reason: pinned.reason }),
        raw_ref: null,
      },
    });
  }

  const position = evmStatePosition(pinned.block.number, pinned.block.hash);
  let data;
  try {
    data = MANDATE_IFACE.encodeFunctionData('getMandate', [mandateId]);
  } catch {
    return observation({
      verdict: 'unverified',
      reason: 'unbound_subject',
      resolved_payer: settledPayer,
      read_position: position,
      evidence: fallbackEvidence,
    });
  }
  const call = await ethCallAtHash(opts, contract, data, pinned.block.hash);
  if (!call.ok) {
    if (call.reverted) {
      return observation({
        verdict: 'fails',
        reason: 'registration_absent',
        resolved_payer: settledPayer,
        read_position: position,
        evidence: {
          class: 'onchain_state',
          digest: evidenceDigest({ kind: MANDATE_SOURCE_KIND, reverted: true }),
          raw_ref: null,
        },
      });
    }
    return observation({
      verdict: 'unverified',
      reason: call.reason,
      resolved_payer: settledPayer,
      read_position: position,
      evidence: {
        class: 'onchain_state',
        digest: evidenceDigest({ kind: MANDATE_SOURCE_KIND, reason: call.reason }),
        raw_ref: null,
      },
    });
  }
  const decoded = decodeMandate(call.result);
  if (!decoded) {
    return observation({
      verdict: 'unverified',
      reason: 'source_down',
      resolved_payer: settledPayer,
      read_position: position,
      evidence: {
        class: 'onchain_state',
        digest: evidenceDigest({ kind: MANDATE_SOURCE_KIND, malformed: true }),
        raw_ref: null,
      },
    });
  }
  const digest = evidenceDigest({
    kind: MANDATE_SOURCE_KIND,
    block_number: pinned.block.number,
    block_hash: pinned.block.hash,
    payer: decoded.payer,
    active: decoded.active,
    revoked: decoded.revoked,
    expires_at: decoded.expiresAt.toString(),
    spend_cap: decoded.spendCap.toString(),
    spent: decoded.spent.toString(),
  });
  const evidence = { class: 'onchain_state', digest, raw_ref: null };
  if (decoded.payer === ZERO_EVM_ADDRESS) {
    return observation({
      verdict: 'fails',
      reason: 'registration_absent',
      resolved_payer: settledPayer,
      read_position: position,
      evidence,
    });
  }
  if (decoded.revoked || !decoded.active) {
    return observation({
      verdict: 'fails',
      reason: 'revoked_before_settlement',
      resolved_payer: decoded.payer,
      read_position: position,
      evidence,
    });
  }
  const blockTime = pinned.block.timestamp;
  if (decoded.expiresAt !== 0n && !Number.isSafeInteger(blockTime)) {
    return observation({
      verdict: 'unverified',
      reason: 'position_unreadable',
      resolved_payer: settledPayer,
      read_position: position,
      evidence,
    });
  }
  if (decoded.expiresAt !== 0n && BigInt(blockTime) > decoded.expiresAt) {
    return observation({
      verdict: 'fails',
      reason: 'mandate_expired',
      resolved_payer: decoded.payer,
      read_position: position,
      evidence,
    });
  }
  if (decoded.spendCap !== 0n && decoded.spent > decoded.spendCap) {
    return observation({
      verdict: 'fails',
      reason: 'scope_exceeded',
      resolved_payer: decoded.payer,
      read_position: position,
      evidence,
    });
  }
  if (decoded.payer !== settledPayer) {
    return observation({
      verdict: 'fails',
      reason: 'subject_mismatch',
      resolved_payer: decoded.payer,
      read_position: position,
      evidence,
    });
  }
  return observation({
    verdict: 'holds',
    reason: null,
    resolved_payer: decoded.payer,
    read_position: position,
    evidence,
  });
}

export async function readMandateIdentity(input, opts = {}) {
  try {
    const receipt = input?.receipt || null;
    const paymentKey = input?.payment_key || paymentKeyFromReceipt(receipt);
    const receiptHash = input?.receipt_hash || receiptJoinHash(receipt);
    const contract = evmAddr(input?.contract || opts.contract || '');
    const impl = input?.impl === undefined ? (opts.impl ?? null) : input.impl;
    const sourceId = input?.source_id || sourceIdFor(BASE_CHAIN_ID, contract);
    const mandateId = mandateIdOf(input?.mandate_id ?? input?.subject_id);
    const observed = await observeMandate({
      ...input,
      payment_key: paymentKey,
      settled_payer: paymentKey?.payer || input?.settled_payer,
      tx_ref: paymentKey?.tx_ref || input?.tx_ref,
      contract,
      mandate_id: mandateId,
      chain_id: paymentKey?.chain_id || BASE_CHAIN_ID,
    }, opts);
    if (!paymentKey || !receiptHash || !sourceId || !mandateId || typeof input?.policy_hash !== 'string') {
      return null;
    }
    return buildAndSealIdentityRow({
      receipt_hash: receiptHash,
      payment_key: paymentKey,
      source: { kind: MANDATE_SOURCE_KIND, id: sourceId, impl: impl == null ? null : String(impl).toLowerCase() },
      subject: {
        kind: 'registration',
        id: mandateId,
        payer_link: { method: MANDATE_PAYER_METHOD, resolved_payer: observed.resolved_payer },
      },
      read_position: observed.read_position,
      verdict: observed.verdict,
      reason: observed.reason,
      freshness: defaultFreshness(opts.maxLagBlocks ?? input?.max_lag_blocks ?? null),
      policy_hash: input.policy_hash,
      evidence: observed.evidence,
      supersedes_row_id: null,
      issued_at: input.issued_at,
      nowMs: opts.nowMs,
      row_id: input.row_id,
    }, opts);
  } catch {
    return null;
  }
}
