/**
 * Finalized payout verification for voucher-channel sweeps.
 *
 * Base: receipt confirmations and no `removed` logs.
 * Solana: `commitment: "finalized"`, `maxSupportedTransactionVersion: 0`,
 * matching `foreign-solana-verify.js` safety rules.
 *
 * Confirms an actual payout (`settle` / `distribute`), not a claim-only tx.
 * Channel watermarks are read from chain state. Caller-supplied chain
 * snapshots are ignored.
 * Three-way result: pass, fail, or could_not_check.
 */
import { confirmForeignSolanaTransfer, solanaAccountKeys } from './foreign-solana-verify.js';
import {
  canonicalAmount,
  canonicalAsset,
  canonicalChannelId,
  canonicalNetwork,
  canonicalPayoutTx,
  canonicalRecipient,
} from './voucher-evidence.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SETTLED_TOPIC = '0x7337b4386b690fdb8ba66905b92b9d45d33bc6626ee2620c905fb150ec0cc47d';
export const X402_BATCH_SETTLEMENT = '0x4020074e9df2ce1dee5a9c1b5c3f541d02a10003';
export const SOLANA_PAYMENT_CHANNELS_PROGRAM = 'CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX';
const SETTLE_SELECTOR = '0x9db32a8f'; // settle(address,address)
const CHANNELS_SELECTOR = '0x7a7ebd7b'; // channels(bytes32)
const CLAIM_SELECTORS = new Set([
  '0xf05efd2c', // claim(bytes32,uint128)
  '0xc0489e72', // claimWithSignature(...)
  '0x68cfcefc', // claim(ChannelConfig,...)
]);
const SOLANA_SETTLE_DISCRIMINATOR = 2;
const SOLANA_DISTRIBUTE_DISCRIMINATOR = 7;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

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

function observedWatermark(found) {
  return canonicalAmount(
    found.total_claimed
      ?? found.totalClaimed
      ?? found.payout_watermark
      ?? found.payoutWatermark
      ?? found.claimed_watermark_after
      ?? found.claimedWatermarkAfter,
  );
}

function channelObservationMatches(found, want, request) {
  const id = canonicalChannelId(found.channel_id ?? found.channelId, request.network);
  const wantId = canonicalChannelId(want.channel_id, request.network);
  if (!id || !wantId || id !== wantId) return false;
  const live = found.total_claimed != null || found.totalClaimed != null
    || found.payout_watermark != null || found.payoutWatermark != null;
  if (live) {
    const watermark = observedWatermark(found);
    return Boolean(watermark) && BigInt(watermark) >= BigInt(want.claimed_watermark_after);
  }
  const before = canonicalAmount(found.claimed_watermark_before ?? found.claimedWatermarkBefore);
  const after = canonicalAmount(found.claimed_watermark_after ?? found.claimedWatermarkAfter);
  return before === want.claimed_watermark_before && after === want.claimed_watermark_after;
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
  const expectedRecipient = canonicalRecipient(request.expected_recipient, request.network) || request.expected_recipient;
  if (!sameRecipient(String(recipient || ''), String(expectedRecipient || ''), solana)) {
    return fail('wrong_recipient');
  }
  if (request.asset && snapshot.asset) {
    const wantAsset = canonicalAsset(request.asset, request.network);
    const gotAsset = canonicalAsset(snapshot.asset, request.network);
    if (!wantAsset || !gotAsset || wantAsset !== gotAsset) return fail('wrong_asset');
  }

  const paid = canonicalAmount(snapshot.amount ?? snapshot.value ?? snapshot.paid);
  if (!paid) return fail('underpay');

  const summed = sumChannelDeltas(request.channels || []);
  if (!summed) return fail('channel_delta_invalid');
  if (BigInt(paid) < summed.total) return fail('underpay');

  const observed = Array.isArray(snapshot.channels) ? snapshot.channels : [];
  if (observed.length === 0) return couldNotCheck('channel_delta_unobserved');
  for (const want of summed.channels) {
    const found = observed.find((row) => channelObservationMatches(row, want, request));
    if (!found) return fail('channel_delta_mismatch');
  }

  return pass({
    amount: paid,
    channels: summed.channels,
    recipient,
  });
}

export function decodeEvmChannelState(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex) || hex.length < 130) return null;
  try {
    const totalClaimed = BigInt(`0x${hex.slice(66, 130)}`);
    return { total_claimed: totalClaimed.toString() };
  } catch {
    return null;
  }
}

export function evmChannelsCallData(channelId) {
  if (typeof channelId !== 'string') return null;
  const id = channelId.startsWith('0x') ? channelId.slice(2) : channelId;
  if (!/^[0-9a-fA-F]{64}$/.test(id)) return null;
  return `${CHANNELS_SELECTOR}${id.toLowerCase()}`;
}

export function decodeSolanaChannelAccount(dataBase64, owner) {
  if (owner !== SOLANA_PAYMENT_CHANNELS_PROGRAM) return null;
  if (typeof dataBase64 !== 'string' || dataBase64 === '') return null;
  let buf;
  try {
    buf = Buffer.from(dataBase64, 'base64');
  } catch {
    return null;
  }
  if (buf.length !== 256 || buf[0] !== 1 || buf[1] !== 1) return null;
  return {
    settled: buf.readBigUInt64LE(20).toString(),
    payout_watermark: buf.readBigUInt64LE(28).toString(),
    total_claimed: buf.readBigUInt64LE(28).toString(),
  };
}

function base58Decode(str) {
  if (typeof str !== 'string' || str.length === 0) return null;
  const bytes = [0];
  for (let i = 0; i < str.length; i += 1) {
    const value = BASE58_ALPHABET.indexOf(str[i]);
    if (value < 0) return null;
    let carry = value;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let k = 0; str[k] === '1' && k < str.length - 1; k += 1) bytes.push(0);
  return Buffer.from(bytes.reverse());
}

function instructionProgramId(ix, keys) {
  if (typeof ix?.programId === 'string') return ix.programId;
  if (Number.isInteger(ix?.programIdIndex) && keys[ix.programIdIndex]) return keys[ix.programIdIndex];
  return null;
}

function solanaPayoutKind(tx) {
  const keys = solanaAccountKeys(tx);
  const groups = [
    tx?.transaction?.message?.instructions,
    ...(Array.isArray(tx?.meta?.innerInstructions)
      ? tx.meta.innerInstructions.map((row) => row?.instructions)
      : []),
  ];
  let sawSettle = false;
  let sawDistribute = false;
  for (const instructions of groups) {
    if (!Array.isArray(instructions)) continue;
    for (const ix of instructions) {
      if (instructionProgramId(ix, keys) !== SOLANA_PAYMENT_CHANNELS_PROGRAM) continue;
      const data = typeof ix.data === 'string' ? base58Decode(ix.data) : null;
      if (!data || data.length === 0) continue;
      if (data[0] === SOLANA_DISTRIBUTE_DISCRIMINATOR) sawDistribute = true;
      if (data[0] === SOLANA_SETTLE_DISCRIMINATOR) sawSettle = true;
    }
  }
  if (sawDistribute) return 'distribute';
  if (sawSettle) return 'claim';
  return null;
}

function interpretEvmReceipt(receipt, headBlock, request, minConfirmations) {
  if (!receipt) return couldNotCheck('not_finalized');
  if (receipt.rpc_error) return couldNotCheck('rpc_unavailable');
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  if (logs.some(logRemoved) || receipt.removed === true) return couldNotCheck('removed_log');
  const observedChannels = Array.isArray(receipt.channels) ? receipt.channels : null;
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

  const to = String(receipt.to || '').toLowerCase();
  if (to && to !== X402_BATCH_SETTLEMENT) return fail('not_payout');
  const input = String(receipt.input || receipt.data || '').toLowerCase();
  if (!input) return couldNotCheck('payout_method_unobserved');
  const selector = input.slice(0, 10);
  if (CLAIM_SELECTORS.has(selector)) return fail('claim_only');
  if (selector !== SETTLE_SELECTOR) return fail('not_payout');

  const asset = canonicalAsset(request.asset, request.network);
  if (!asset) return fail('voucher_asset_required');
  const expectedRecipient = canonicalRecipient(request.expected_recipient, request.network);
  if (!expectedRecipient) return fail('expected_recipient_required');

  let paid = 0n;
  let recipientHit = false;
  let sawTransfer = false;
  for (const log of logs) {
    if (!Array.isArray(log.topics) || log.topics.length !== 3) continue;
    const topic0 = String(log.topics[0] || '').toLowerCase();
    if (topic0 !== TRANSFER_TOPIC) continue;
    if (String(log.address || '').toLowerCase() !== asset) continue;
    sawTransfer = true;
    const dest = topicAddress(log.topics[2]);
    if (!dest) continue;
    if (!sameRecipient(dest, expectedRecipient, false)) continue;
    recipientHit = true;
    try { paid += BigInt(log.data || '0x0'); } catch { /* skip malformed */ }
  }
  if (!sawTransfer || !recipientHit) return fail(sawTransfer ? 'wrong_recipient' : 'claim_only');

  let settledAmount = null;
  for (const log of logs) {
    if (String(log.address || '').toLowerCase() !== X402_BATCH_SETTLEMENT) continue;
    if (!Array.isArray(log.topics) || log.topics.length !== 4) continue;
    if (String(log.topics[0] || '').toLowerCase() !== SETTLED_TOPIC) continue;
    const receiver = topicAddress(log.topics[1]);
    const token = topicAddress(log.topics[2]);
    if (!receiver || !token) continue;
    if (!sameRecipient(receiver, expectedRecipient, false) || token !== asset) continue;
    try {
      const amount = BigInt(log.data || '0x0');
      settledAmount = (settledAmount || 0n) + amount;
    } catch { /* skip malformed */ }
  }
  if (settledAmount != null && settledAmount < paid) paid = settledAmount;

  return interpretInjected({
    finalized: true,
    kind: 'settle',
    recipient: expectedRecipient,
    amount: paid.toString(),
    asset,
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
  const observedKind = kindHint || solanaPayoutKind(tx);
  if (observedKind === 'claim' || observedKind === 'claim_only') return fail('claim_only');
  if (observedKind && observedKind !== 'distribute' && observedKind !== 'payout') {
    return fail('not_payout');
  }
  if (!observedKind) return couldNotCheck('payout_method_unobserved');

  const keys = solanaAccountKeys(tx);
  for (const channel of request.channels || []) {
    const channelId = canonicalChannelId(channel.channel_id ?? channel.channelId, request.network);
    if (channelId && keys.length && !keys.includes(channelId)) return fail('channel_delta_mismatch');
  }

  const asset = canonicalAsset(request.asset, request.network);
  const networkMint = canonicalAsset(null, request.network);
  if (!asset) return fail('voucher_asset_required');
  if (networkMint && asset !== networkMint) return fail('wrong_asset');

  const confirmed = confirmForeignSolanaTransfer(tx, {
    signature: request.payout_tx,
    payTo: request.expected_recipient,
    amount: null,
    network: request.network,
  });
  if (!confirmed.valid) {
    if (confirmed.reason === 'transaction not found on-chain') return couldNotCheck('not_finalized');
    if (confirmed.reason === 'underpaid') return fail('underpay');
    if (confirmed.reason === 'no_matching_transfer') return fail('claim_only');
    return fail(confirmed.reason === 'wrong_recipient' ? 'wrong_recipient' : 'sweep_mismatch');
  }

  const observedChannels = Array.isArray(tx.channels) ? tx.channels : null;
  if (!observedChannels || observedChannels.length === 0) {
    return couldNotCheck('channel_delta_unobserved');
  }

  return interpretInjected({
    finalized: true,
    kind: 'distribute',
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

function hexBlock(value) {
  if (value == null) return null;
  try {
    return `0x${BigInt(value).toString(16)}`;
  } catch {
    return null;
  }
}

async function observeEvmChannels(url, request, blockNumber) {
  const block = hexBlock(blockNumber);
  if (!block) return null;
  const channels = [];
  for (const channel of request.channels || []) {
    const channelId = canonicalChannelId(channel.channel_id ?? channel.channelId, request.network);
    const data = evmChannelsCallData(channelId);
    if (!data) return null;
    const raw = await rpcCall(url, 'eth_call', [{
      to: X402_BATCH_SETTLEMENT,
      data,
    }, block]);
    const decoded = decodeEvmChannelState(raw);
    if (!decoded) return null;
    channels.push({ channel_id: channelId, total_claimed: decoded.total_claimed });
  }
  return channels;
}

async function observeSolanaChannels(url, request) {
  const channels = [];
  for (const channel of request.channels || []) {
    const channelId = canonicalChannelId(channel.channel_id ?? channel.channelId, request.network);
    if (!channelId) return null;
    const account = await rpcCall(url, 'getAccountInfo', [channelId, {
      encoding: 'base64',
      commitment: 'finalized',
    }]);
    const value = account?.value;
    if (!value) return null;
    const data = Array.isArray(value.data) ? value.data[0] : null;
    const decoded = decodeSolanaChannelAccount(data, value.owner);
    if (!decoded) return null;
    channels.push({
      channel_id: channelId,
      payout_watermark: decoded.payout_watermark,
      total_claimed: decoded.payout_watermark,
    });
  }
  return channels;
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
    const channels = await observeSolanaChannels(url, request);
    if (!channels) return { rpc_error: true };
    return { tx: { ...tx, finalized: true, channels } };
  }

  const url = process.env.BASE_RPC_URL || process.env.SETTLEMENT_RPC_URL || '';
  if (!url) return { rpc_error: true };
  const payoutTx = canonicalPayoutTx(request.payout_tx, request.network) || request.payout_tx;
  const receipt = await rpcCall(url, 'eth_getTransactionReceipt', [payoutTx]);
  if (!receipt) return { finalized: false };
  const tx = await rpcCall(url, 'eth_getTransactionByHash', [payoutTx]);
  const head = await rpcCall(url, 'eth_blockNumber', []);
  const finalized = await rpcCall(url, 'eth_getBlockByNumber', ['finalized', false]);
  const blockNumber = hexToNumber(receipt.blockNumber);
  const finalizedNumber = hexToNumber(finalized?.number);
  if (blockNumber == null || finalizedNumber == null || blockNumber > finalizedNumber) {
    return { finalized: false };
  }
  const channels = await observeEvmChannels(url, request, receipt.blockNumber);
  if (!channels) return { rpc_error: true };
  return {
    receipt: {
      status: receipt.status,
      blockNumber,
      to: tx?.to || receipt.to || '',
      removed: receipt.removed === true,
      input: tx?.input || tx?.data || '',
      logs: (receipt.logs || []).map((log) => ({
        address: log.address,
        topics: log.topics,
        data: log.data,
        removed: log.removed === true,
      })),
      channels,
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
  const payoutTx = canonicalPayoutTx(request.payout_tx, network);
  if (!payoutTx) return fail('payout_tx_required');
  const expectedRecipient = canonicalRecipient(request.expected_recipient, network);
  if (!expectedRecipient) return fail('expected_recipient_required');
  const asset = canonicalAsset(request.asset, network);
  if (!asset) return fail('voucher_asset_required');
  if (!Array.isArray(request.channels) || request.channels.length === 0) {
    return fail('channels_required');
  }

  const reader = opts.reader || testReader;
  const minConfirmations = Number.isInteger(opts.minConfirmations) && opts.minConfirmations > 0
    ? opts.minConfirmations
    : 1;
  const checked = {
    ...request,
    network,
    payout_tx: payoutTx,
    expected_recipient: expectedRecipient,
    asset,
  };

  let snapshot;
  try {
    if (typeof reader === 'function') {
      snapshot = await reader(checked);
    } else {
      snapshot = await defaultLiveSweepReader(checked);
    }
  } catch {
    return couldNotCheck('rpc_unavailable');
  }

  if (isPlainObject(snapshot) && (snapshot.receipt || snapshot.tx || snapshot.kind || snapshot.amount != null)) {
    if (snapshot.receipt) {
      return interpretEvmReceipt(snapshot.receipt, snapshot.headBlock ?? snapshot.head_block, checked, minConfirmations);
    }
    if (snapshot.tx) {
      return interpretSolanaTx(snapshot.tx, checked);
    }
    return interpretInjected(snapshot, checked);
  }
  return interpretInjected(snapshot, checked);
}

export function sweepHttpStatus(result) {
  if (result?.status === 'pass') return 200;
  if (result?.status === 'could_not_check') return 502;
  return 409;
}
