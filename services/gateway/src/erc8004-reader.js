/**
 * Base EVM ERC-8004 registry reader. Off the money path.
 *
 * Reads getAgentWallet(agentId) and ownerOf(agentId) at a pinned block and
 * checks the block hash. Any RPC timeout, abort, HTTP error, malformed
 * payload, missing block, hash mismatch, or multi-RPC disagreement yields a
 * signed unverified row. This module never throws to the caller and never
 * reuses a previous read.
 */
import { Interface } from 'ethers';
import {
  BASE_CHAIN_ID,
  ZERO_EVM_ADDRESS,
  buildAndSealIdentityRow,
  defaultFreshness,
  evmAddr,
  evmStatePosition,
  evidenceDigest,
  paymentKeyFromReceipt,
  receiptJoinHash,
  settlementFromReceipt,
  sourceIdFor,
} from './identity-row-builder.js';
import {
  decodeAddressWord,
  hexBlockTag,
  identityRpcCallAll,
  parseBlock,
  parseRpcUrls,
} from './identity-rpc.js';

export const ERC8004_SOURCE_KIND = 'erc8004_registry';
export const ERC8004_PAYER_METHOD = 'erc8004:getAgentWallet';

const REGISTRY_IFACE = new Interface([
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);

function rpcOpts(opts) {
  return {
    timeoutMs: opts.timeoutMs,
    rpcCall: opts.rpcCall || null,
    fetchImpl: opts.fetch || opts.fetchImpl || null,
  };
}

function observation(partial) {
  return {
    verdict: partial.verdict,
    reason: partial.reason,
    resolved_payer: partial.resolved_payer,
    read_position: partial.read_position,
    evidence: partial.evidence,
  };
}

async function pinBlock(opts, settlement) {
  const urls = parseRpcUrls(opts.rpcUrls);
  const transport = rpcOpts(opts);
  let blockNumber = settlement?.block_number;
  let wantHash = settlement?.block_hash || null;
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    const tip = await identityRpcCallAll(urls, 'eth_getBlockByNumber', ['finalized', false], transport);
    if (!tip.ok) {
      return { ok: false, reason: tip.reason, block: null };
    }
    const parsed = parseBlock(tip.result);
    if (!parsed) return { ok: false, reason: 'position_unreadable', block: null };
    blockNumber = parsed.number;
    wantHash = parsed.hash;
  }
  const tag = hexBlockTag(blockNumber);
  if (!tag) return { ok: false, reason: 'position_unreadable', block: null };
  const got = await identityRpcCallAll(urls, 'eth_getBlockByNumber', [tag, false], transport);
  if (!got.ok) return { ok: false, reason: got.reason, block: null };
  const block = parseBlock(got.result);
  if (!block) return { ok: false, reason: 'position_unreadable', block: null };
  if (block.number !== blockNumber) return { ok: false, reason: 'position_unreadable', block };
  if (wantHash && block.hash !== wantHash) return { ok: false, reason: 'rpc_disagreement', block };
  return { ok: true, block };
}

async function ethCall(opts, to, data, blockNumber) {
  const tag = hexBlockTag(blockNumber);
  return identityRpcCallAll(parseRpcUrls(opts.rpcUrls), 'eth_call', [{ to, data }, tag], rpcOpts(opts));
}

function agentIdOf(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  return null;
}

/**
 * Observe one ERC-8004 registration at a pinned Base block.
 * Returns a verdict object. Does not sign.
 */
export async function observeErc8004(input, opts = {}) {
  const settledPayer = evmAddr(input?.settled_payer || input?.payment_key?.payer || '');
  const registry = evmAddr(input?.registry || opts.registry || '');
  const agentId = agentIdOf(input?.agent_id ?? input?.subject_id);
  const settlement = input?.settlement || {};
  const fallbackPosition = evmStatePosition(settlement.block_number, settlement.block_hash);
  const fallbackEvidence = {
    class: 'onchain_state',
    digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, status: 'unread' }),
    raw_ref: null,
  };
  if (!registry || !agentId || !settledPayer) {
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

  const pinned = await pinBlock(opts, settlement);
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
        digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, reason: pinned.reason }),
        raw_ref: null,
      },
    });
  }

  const position = evmStatePosition(pinned.block.number, pinned.block.hash);
  let ownerData;
  try {
    ownerData = REGISTRY_IFACE.encodeFunctionData('ownerOf', [agentId]);
  } catch {
    return observation({
      verdict: 'unverified',
      reason: 'unbound_subject',
      resolved_payer: settledPayer,
      read_position: position,
      evidence: fallbackEvidence,
    });
  }
  const ownerCall = await ethCall(opts, registry, ownerData, pinned.block.number);
  if (!ownerCall.ok) {
    if (ownerCall.reverted) {
      return observation({
        verdict: 'fails',
        reason: 'registration_absent',
        resolved_payer: settledPayer,
        read_position: position,
        evidence: {
          class: 'onchain_state',
          digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, call: 'ownerOf', reverted: true }),
          raw_ref: null,
        },
      });
    }
    return observation({
      verdict: 'unverified',
      reason: ownerCall.reason,
      resolved_payer: settledPayer,
      read_position: position,
      evidence: {
        class: 'onchain_state',
        digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, call: 'ownerOf', reason: ownerCall.reason }),
        raw_ref: null,
      },
    });
  }
  const owner = evmAddr(decodeAddressWord(ownerCall.result) || '');
  if (!owner || owner === ZERO_EVM_ADDRESS) {
    return observation({
      verdict: 'fails',
      reason: 'registration_absent',
      resolved_payer: settledPayer,
      read_position: position,
      evidence: {
        class: 'onchain_state',
        digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, owner: owner || null }),
        raw_ref: null,
      },
    });
  }

  let walletData;
  try {
    walletData = REGISTRY_IFACE.encodeFunctionData('getAgentWallet', [agentId]);
  } catch {
    return observation({
      verdict: 'unverified',
      reason: 'source_down',
      resolved_payer: settledPayer,
      read_position: position,
      evidence: fallbackEvidence,
    });
  }
  const walletCall = await ethCall(opts, registry, walletData, pinned.block.number);
  if (!walletCall.ok) {
    if (walletCall.reverted) {
      return observation({
        verdict: 'fails',
        reason: 'registration_absent',
        resolved_payer: settledPayer,
        read_position: position,
        evidence: {
          class: 'onchain_state',
          digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, call: 'getAgentWallet', reverted: true }),
          raw_ref: null,
        },
      });
    }
    return observation({
      verdict: 'unverified',
      reason: walletCall.reason,
      resolved_payer: settledPayer,
      read_position: position,
      evidence: {
        class: 'onchain_state',
        digest: evidenceDigest({ kind: ERC8004_SOURCE_KIND, call: 'getAgentWallet', reason: walletCall.reason }),
        raw_ref: null,
      },
    });
  }
  const wallet = evmAddr(decodeAddressWord(walletCall.result) || '');
  const digest = evidenceDigest({
    kind: ERC8004_SOURCE_KIND,
    block_number: pinned.block.number,
    block_hash: pinned.block.hash,
    owner,
    wallet: wallet || null,
  });
  if (!wallet || wallet === ZERO_EVM_ADDRESS) {
    return observation({
      verdict: 'fails',
      reason: 'registration_absent',
      resolved_payer: settledPayer,
      read_position: position,
      evidence: { class: 'onchain_state', digest, raw_ref: null },
    });
  }
  if (wallet !== settledPayer) {
    return observation({
      verdict: 'fails',
      reason: 'subject_mismatch',
      resolved_payer: wallet,
      read_position: position,
      evidence: { class: 'onchain_state', digest, raw_ref: null },
    });
  }
  return observation({
    verdict: 'holds',
    reason: null,
    resolved_payer: wallet,
    read_position: position,
    evidence: { class: 'onchain_state', digest, raw_ref: null },
  });
}

export async function readErc8004Identity(input, opts = {}) {
  try {
    const receipt = input?.receipt || null;
    const paymentKey = input?.payment_key || paymentKeyFromReceipt(receipt);
    const receiptHash = input?.receipt_hash || receiptJoinHash(receipt, input?.entry || null);
    const settlement = input?.settlement || settlementFromReceipt(receipt, input?.entry || null);
    const registry = evmAddr(input?.registry || opts.registry || '');
    const impl = input?.impl === undefined ? (opts.impl ?? null) : input.impl;
    const sourceId = input?.source_id || sourceIdFor(BASE_CHAIN_ID, registry);
    const agentId = agentIdOf(input?.agent_id ?? input?.subject_id);
    const observed = await observeErc8004({
      ...input,
      payment_key: paymentKey,
      settled_payer: paymentKey?.payer || input?.settled_payer,
      registry,
      agent_id: agentId,
      settlement,
      chain_id: paymentKey?.chain_id || BASE_CHAIN_ID,
    }, opts);
    if (!paymentKey || !receiptHash || !sourceId || !agentId || typeof input?.policy_hash !== 'string') return null;
    return buildAndSealIdentityRow({
      receipt_hash: receiptHash,
      payment_key: paymentKey,
      source: { kind: ERC8004_SOURCE_KIND, id: sourceId, impl: impl == null ? null : String(impl).toLowerCase() },
      subject: {
        kind: 'agent_id',
        id: agentId,
        payer_link: { method: ERC8004_PAYER_METHOD, resolved_payer: observed.resolved_payer },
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
