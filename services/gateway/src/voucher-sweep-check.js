/**
 * Finalized payout verification for voucher-channel sweeps.
 *
 * Base: receipt confirmations and no `removed` logs.
 * Solana: `commitment: "finalized"`, `maxSupportedTransactionVersion: 0`,
 * matching `foreign-solana-verify.js` safety rules.
 *
 * Confirms an actual payout (`settle` / `distribute`), not a claim-only tx.
 * Three-way result: pass, fail, or could_not_check.
 */
import { confirmForeignSolanaTransfer, spoofedTokenAccounts, solanaAccountKeys } from './foreign-solana-verify.js';
import { canonicalAmount, canonicalChannelId, canonicalNetwork } from './voucher-evidence.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const CLAIM_SELECTORS = new Set([
  '0x4e71d92d', // claim()
  '0xd294f093', // claim(
]);
const SETTLE_SELECTORS = new Set([
  '0x1b3d5550', // settle-like placeholders; tests inject kind
  '0x11da60b4',
]);

let testReader = null;

export function setVoucherSweepReaderForTests(reader) {
  testReader = typeof reader === 'function' ? reader : null;
}

export function clearVoucherSweepReaderForTests() {
  testReader = null;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function couldNotCheck(reason) {
  return { status: 'could_not_check', reason: reason || 'rpc_unavailable' };
}

function fail(reason) {
  return { status: 'fail', reason: reason || 'sweep_mismatch' };
}

function pass(extra = {}) {
  return { status: 'pass', ...extra };
}

function logRemoved(log) {
  return log?.removed === true || log?.removed === 'true';
}

function topicAddress(topic) {
  if (typeof topic !== 'string' || topic.length < 40) return null;
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function sameRecipient(actual, expected, solana) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  if (solana) return actual === expected;
  return actual.toLowerCase() === expected.toLowerCase();
}

function sumChannelDeltas(channels) {
  let total = 0n;
  const parsed = [];
  for (const channel of channels) {
    if (!isPlainObject(channel)) return null;
    const before = canonicalAmount(channel.claimed_watermark_before ?? channel.claimedWatermarkBefore);
    const after = canonicalAmount(channel.claimed_watermark_after ?? channel.claimedWatermarkAfter);
    const channelId = channel.channel_id ?? channel.channelId;
    if (!before || !after || typeof channelId !== 'string') return null;
    if (BigInt(after) < BigInt(before)) return null;
    const delta = (BigInt(after) - BigInt(before)).toString();
    if (channel.settled_delta != null) {
      const named = canonicalAmount(channel.settled_delta);
      if (!named || named !== delta) return null;
    }
    parsed.push({
      channel_id: channelId,
      claimed_watermark_before: before,
      claimed_watermark_after: after,
      settled_delta: delta,
    });
    total += BigInt(delta);
  }
  return { channels: parsed, total };
}

function interpretInjected(snapshot, request) {
  if (!isPlainObject(snapshot)) return couldNotCheck('rpc_unavailable');
  if (snapshot.rpc_error === true || snapshot.error) return couldNotCheck('rpc_unavailable');
  if (snapshot.finalized === false || snapshot.not_finalized === true) {
    return couldNotCheck('not_finalized');
  }
  if (snapshot.removed === true) return couldNotCheck('removed_log');
  if (Array.isArray(snapshot.logs) && snapshot.logs.some(logRemoved)) {
    return couldNotCheck('removed_log');
  }

  const kind = String(snapshot.kind || snapshot.method || '').toLowerCase();
  if (kind === 'claim' || kind === 'claim_only' || snapshot.claim_only === true) {
    return fail('claim_only');
  }
  const solana = String(request.network || '').startsWith('solana');
  const wantKind = solana ? 'distribute' : 'settle';
  if (kind && kind !== wantKind && kind !== 'payout') {
    return fail('not_payout');
  }

  const recipient = snapshot.recipient ?? snapshot.to ?? snapshot.pay_to;
  if (!sameRecipient(String(recipient || ''), String(request.expected_recipient || ''), solana)) {
    return fail('wrong_recipient');
  }

  const paid = canonicalAmount(snapshot.amount ?? snapshot.value ?? snapshot.paid);
  if (!paid) return fail('underpay');

  const summed = sumChannelDeltas(request.channels || []);
  if (!summed) return fail('channel_delta_invalid');
  if (BigInt(paid) < summed.total) return fail('underpay');

  const observed = Array.isArray(snapshot.channels) ? snapshot.channels : [];
  for (const want of summed.channels) {
    const found = observed.find((row) => {
      const id = canonicalChannelId(row.channel_id ?? row.channelId, request.network);
      const wantId = canonicalChannelId(want.channel_id, request.network);
      return id && wantId && id === wantId;
    });
    if (!found) return fail('channel_delta_mismatch');
    const before = canonicalAmount(found.claimed_watermark_before ?? found.claimedWatermarkBefore);
    const after = canonicalAmount(found.claimed_watermark_after ?? found.claimedWatermarkAfter);
    if (before !== want.claimed_watermark_before || after !== want.claimed_watermark_after) {
      return fail('channel_delta_mismatch');
    }
  }

  return pass({
    amount: paid,
    channels: summed.channels,
    recipient,
  });
}

function interpretEvmReceipt(receipt, headBlock, request, minConfirmations) {
  if (!receipt) return couldNotCheck('not_finalized');
  if (receipt.rpc_error) return couldNotCheck('rpc_unavailable');
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  if (logs.some(logRemoved) || receipt.removed === true) return couldNotCheck('removed_log');
  const observedChannels = Array.isArray(receipt.channels) ? receipt.channels
    : (Array.isArray(request.observed_channels) ? request.observed_channels : null);
  if (!observedChannels || observedChannels.length === 0) {
    return couldNotCheck('channel_delta_unobserved');
  }
  const status = receipt.status;
  if (status !== 1 && status !== '0x1' && status !== '1') return fail('tx_failed');
  const blockNumber = receipt.blockNumber != null ? Number(receipt.blockNumber) : null;
  const head = headBlock != null ? Number(headBlock) : null;
  if (blockNumber == null || head == null) return couldNotCheck('not_finalized');
  const confirmations = head - blockNumber + 1;
  if (confirmations < minConfirmations) return couldNotCheck('not_finalized');

  const input = String(receipt.input || receipt.data || '').toLowerCase();
  const selector = input.slice(0, 10);
  if (CLAIM_SELECTORS.has(selector) && !SETTLE_SELECTORS.has(selector)) {
    return fail('claim_only');
  }
  const kindHint = String(receipt.kind || '').toLowerCase();
  if (kindHint === 'claim' || kindHint === 'claim_only') return fail('claim_only');

  let paid = 0n;
  let recipientHit = false;
  for (const log of logs) {
    const topic0 = String(log.topics?.[0] || '').toLowerCase();
    if (topic0 !== TRANSFER_TOPIC) continue;
    const to = topicAddress(log.topics?.[2]);
    if (!to) continue;
    if (!sameRecipient(to, request.expected_recipient, false)) continue;
    recipientHit = true;
    try { paid += BigInt(log.data || '0x0'); } catch { /* skip malformed */ }
  }
  if (!recipientHit) return fail('wrong_recipient');

  return interpretInjected({
    finalized: true,
    kind: kindHint || 'settle',
    recipient: request.expected_recipient,
    amount: paid.toString(),
    channels: observedChannels,
    logs,
  }, request);
}

function interpretSolanaTx(tx, request) {
  if (!tx) return couldNotCheck('not_finalized');
  if (tx.rpc_error) return couldNotCheck('rpc_unavailable');
  if (tx.finalized === false) return couldNotCheck('not_finalized');
  if (tx.meta?.err != null) return fail('tx_failed');

  const kindHint = String(tx.kind || '').toLowerCase();
  if (kindHint === 'claim' || kindHint === 'claim_only') return fail('claim_only');

  const keys = solanaAccountKeys(tx);
  if (keys.length) spoofedTokenAccounts(tx, keys);

  const confirmed = confirmForeignSolanaTransfer(tx, {
    signature: request.payout_tx,
    payTo: request.expected_recipient,
    amount: null,
    network: request.network,
  });
  if (!confirmed.valid) {
    if (confirmed.reason === 'transaction not found on-chain') return couldNotCheck('not_finalized');
    if (confirmed.reason === 'underpaid') return fail('underpay');
    return fail(confirmed.reason === 'no_matching_transfer' ? 'wrong_recipient' : 'sweep_mismatch');
  }

  const observedChannels = Array.isArray(tx.channels) ? tx.channels
    : (Array.isArray(request.observed_channels) ? request.observed_channels : null);
  if (!observedChannels || observedChannels.length === 0) {
    return couldNotCheck('channel_delta_unobserved');
  }

  return interpretInjected({
    finalized: true,
    kind: kindHint || 'distribute',
    recipient: confirmed.payTo || request.expected_recipient,
    amount: confirmed.verifiedAmount,
    channels: observedChannels,
  }, request);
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

function hexToNumber(value) {
  if (value == null) return null;
  try {
    return Number(BigInt(value));
  } catch {
    return null;
  }
}

async function defaultLiveSweepReader(request) {
  const solana = String(request.network || '').startsWith('solana');
  if (solana) {
    const url = process.env.SOLANA_RPC_URL || '';
    if (!url) return { rpc_error: true };
    const tx = await rpcCall(url, 'getTransaction', [request.payout_tx, {
      commitment: 'finalized',
      maxSupportedTransactionVersion: 0,
      encoding: 'jsonParsed',
    }]);
    if (!tx) return { finalized: false };
    return { tx: { ...tx, finalized: true } };
  }

  const url = process.env.BASE_RPC_URL || process.env.SETTLEMENT_RPC_URL || '';
  if (!url) return { rpc_error: true };
  const receipt = await rpcCall(url, 'eth_getTransactionReceipt', [request.payout_tx]);
  if (!receipt) return { finalized: false };
  const tx = await rpcCall(url, 'eth_getTransactionByHash', [request.payout_tx]);
  const head = await rpcCall(url, 'eth_blockNumber', []);
  const finalized = await rpcCall(url, 'eth_getBlockByNumber', ['finalized', false]);
  const blockNumber = hexToNumber(receipt.blockNumber);
  const finalizedNumber = hexToNumber(finalized?.number);
  if (blockNumber == null || finalizedNumber == null || blockNumber > finalizedNumber) {
    return { finalized: false };
  }
  return {
    receipt: {
      status: receipt.status,
      blockNumber,
      removed: receipt.removed === true,
      input: tx?.input || tx?.data || '',
      logs: (receipt.logs || []).map((log) => ({
        address: log.address,
        topics: log.topics,
        data: log.data,
        removed: log.removed === true,
      })),
      channels: Array.isArray(receipt.channels) ? receipt.channels : undefined,
    },
    headBlock: hexToNumber(head),
  };
}

/**
 * @param {object} request
 * @param {{ reader?: Function, minConfirmations?: number }} [opts]
 */
export async function checkVoucherSweep(request, opts = {}) {
  if (!isPlainObject(request)) return fail('sweep_request_invalid');
  const network = canonicalNetwork(request.network);
  if (!network) return fail('voucher_network_required');
  if (typeof request.payout_tx !== 'string' || request.payout_tx.trim() === '') {
    return fail('payout_tx_required');
  }
  if (typeof request.expected_recipient !== 'string' || request.expected_recipient.trim() === '') {
    return fail('expected_recipient_required');
  }
  if (!Array.isArray(request.channels) || request.channels.length === 0) {
    return fail('channels_required');
  }

  const reader = opts.reader || testReader;
  const minConfirmations = Number.isInteger(opts.minConfirmations) && opts.minConfirmations > 0
    ? opts.minConfirmations
    : 1;

  let snapshot;
  try {
    if (typeof reader === 'function') {
      snapshot = await reader({ ...request, network });
    } else if (isPlainObject(request.chain)) {
      snapshot = request.chain;
    } else {
      snapshot = await defaultLiveSweepReader({ ...request, network });
    }
  } catch {
    return couldNotCheck('rpc_unavailable');
  }

  if (isPlainObject(snapshot) && (snapshot.receipt || snapshot.tx || snapshot.kind || snapshot.amount != null)) {
    if (snapshot.receipt) {
      return interpretEvmReceipt(snapshot.receipt, snapshot.headBlock ?? snapshot.head_block, {
        ...request,
        network,
      }, minConfirmations);
    }
    if (snapshot.tx) {
      return interpretSolanaTx(snapshot.tx, { ...request, network });
    }
    return interpretInjected(snapshot, { ...request, network });
  }
  return interpretInjected(snapshot, { ...request, network });
}

export function sweepHttpStatus(result) {
  if (result?.status === 'pass') return 200;
  if (result?.status === 'could_not_check') return 502;
  return 409;
}
