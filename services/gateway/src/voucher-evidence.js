/**
 * PayAI / x402 `batch-settlement` voucher-channel evidence.
 *
 * Pure functions only: no file I/O, no RPC, no routes. Feature flag
 * `CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED` is default-OFF and turns on only
 * for exact `"true"` or `"1"`. Silent on `/health`.
 *
 * Canonical commitment key: `(network, "voucher", channel_id, signed_max_claimable)`.
 * Error messages never echo `session`, `payer`, or `channel_id` values.
 */

export const VOUCHER_EVIDENCE_SCHEMA = 'chit402.voucher_evidence.v1';
export const VOUCHER_CLAIM_EVIDENCE = 'voucher_channel_unsettled';
export const VOUCHER_SWEEP_EVIDENCE = 'voucher_channel_swept';
export const VOUCHER_CLAIM_TIER = 'voucher_unsettled';
export const VOUCHER_SWEEP_TIER = 'voucher_swept';

const CANONICAL_AMOUNT = /^(0|[1-9][0-9]*)$/;
const EVM_CHANNEL = /^0x[0-9a-fA-F]{64}$/;
const SVM_COMMITMENT = /^([1-9A-HJ-NP-Za-km-z]{32,44}):(0|[1-9][0-9]*)$/;
const STRIP_KEYS = new Set([
  'payer',
  'payer_wallet',
  'session',
  'session_id',
  'owner',
  'from',
  'authorizer',
]);

const NETWORK_CANON = Object.freeze({
  base: 'eip155:8453',
  'eip155:8453': 'eip155:8453',
  'base-sepolia': 'eip155:84532',
  'eip155:84532': 'eip155:84532',
  solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana-mainnet': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana-devnet': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  'solana:etwtrabzayq6imfeykouru166vu2xqa1': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
});

/**
 * Default-OFF. On only when the env value is exactly `"true"` or `"1"`.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function voucherChannelEvidenceEnabled(env = process.env) {
  const value = env?.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
  return value === 'true' || value === '1';
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function fail(status, error, extra = {}) {
  return { ok: false, status, error, ...extra };
}

export function canonicalNetwork(network) {
  if (typeof network !== 'string' || network.trim() === '') return null;
  const raw = network.trim();
  return NETWORK_CANON[raw] || NETWORK_CANON[raw.toLowerCase()] || null;
}

export function canonicalAmount(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return String(value);
  }
  if (typeof value === 'bigint') {
    if (value < 0n) return null;
    return value.toString();
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!CANONICAL_AMOUNT.test(text)) return null;
  return text;
}

export function canonicalChannelId(channelId, network) {
  if (typeof channelId !== 'string' || channelId.trim() === '') return null;
  const text = channelId.trim();
  const net = canonicalNetwork(network);
  if (net && net.startsWith('eip155:')) {
    if (!EVM_CHANNEL.test(text) && !/^0x[0-9a-fA-F]{40}$/.test(text)) {
      if (!/^0x[0-9a-fA-F]+$/.test(text)) return null;
    }
    return text.toLowerCase();
  }
  if (net && net.startsWith('solana:')) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return null;
    return text;
  }
  if (EVM_CHANNEL.test(text) || /^0x[0-9a-fA-F]{40}$/.test(text)) return text.toLowerCase();
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return text;
  return text;
}

function parseSvmCommitment(value) {
  if (typeof value !== 'string') return null;
  const match = SVM_COMMITMENT.exec(value.trim());
  if (!match) return null;
  return { channel_id: match[1], signed_max_claimable: match[2] };
}

function parseReferenceValue(value) {
  if (isPlainObject(value)) {
    const channel = value.channel_id ?? value.channelId;
    const amount = canonicalAmount(value.signed_max_claimable ?? value.signedMaxClaimable);
    if (typeof channel === 'string' && amount) {
      return { channel_id: channel, signed_max_claimable: amount };
    }
    return null;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const svm = parseSvmCommitment(value);
  if (svm) return svm;
  const text = value.trim();
  const colon = text.lastIndexOf(':');
  if (colon <= 0) return null;
  const channel = text.slice(0, colon);
  const amount = canonicalAmount(text.slice(colon + 1));
  if (!channel || !amount) return null;
  return { channel_id: channel, signed_max_claimable: amount };
}

function pickNetwork(input) {
  const nested = isPlainObject(input?.payload) ? input.payload : null;
  const accepted = isPlainObject(input?.accepted) ? input.accepted : null;
  return input?.network
    ?? nested?.network
    ?? accepted?.network
    ?? input?.payment?.network
    ?? null;
}

function collectSources(input) {
  const sources = [];
  const bags = [input];
  if (isPlainObject(input?.payload)) bags.push(input.payload);
  if (isPlainObject(input?.payment)) bags.push(input.payment);
  if (isPlainObject(input?.accepted)) bags.push(input.accepted);
  if (isPlainObject(input?.extra)) bags.push({ extra: input.extra });
  if (isPlainObject(input?.payload?.extra)) bags.push({ extra: input.payload.extra });
  if (isPlainObject(input?.payload?.payload)) bags.push(input.payload.payload);

  for (const bag of bags) {
    if (!isPlainObject(bag)) continue;
    const extra = isPlainObject(bag.extra) ? bag.extra : null;
    if (extra && extra.commitmentId != null) {
      const parsed = parseSvmCommitment(extra.commitmentId);
      if (parsed) sources.push({ source: 'svm_commitment', ...parsed });
      else sources.push({ source: 'svm_commitment', invalid: true });
    }
    const state = isPlainObject(bag.channelState) ? bag.channelState
      : (isPlainObject(bag.channel_state) ? bag.channel_state : null);
    if (state && (state.channelId != null || state.channel_id != null || state.signedMaxClaimable != null || state.signed_max_claimable != null)) {
      const channel = state.channelId ?? state.channel_id;
      const rawAmount = state.signedMaxClaimable ?? state.signed_max_claimable;
      const amount = canonicalAmount(rawAmount);
      if (typeof channel === 'string' && amount) {
        sources.push({ source: 'evm_channel_state', channel_id: channel, signed_max_claimable: amount });
      } else if (rawAmount != null && !amount) {
        sources.push({ source: 'evm_channel_state', invalid: true, non_canonical: true });
      } else {
        sources.push({ source: 'evm_channel_state', invalid: true });
      }
    }
    const voucher = isPlainObject(bag.voucher) ? bag.voucher
      : (isPlainObject(bag.signed_voucher) ? bag.signed_voucher : null);
    if (voucher && (voucher.channelId != null || voucher.channel_id != null)) {
      const channel = voucher.channelId ?? voucher.channel_id;
      const rawAmount = voucher.signedMaxClaimable ?? voucher.signed_max_claimable ?? voucher.maxClaimableAmount;
      const amount = canonicalAmount(rawAmount);
      if (typeof channel === 'string' && amount) {
        sources.push({ source: 'holder_voucher', channel_id: channel, signed_max_claimable: amount });
      } else if (rawAmount != null && !amount) {
        sources.push({ source: 'holder_voucher', invalid: true, non_canonical: true });
      } else {
        sources.push({ source: 'holder_voucher', invalid: true });
      }
    }
    const reference = isPlainObject(bag.reference) ? bag.reference : null;
    if (reference && reference.type === 'voucher_commitment') {
      if (reference.scheme != null && reference.scheme !== 'batch-settlement') {
        sources.push({ source: 'reference', invalid: true });
      } else {
        const parsed = parseReferenceValue(reference.value);
        if (parsed) sources.push({ source: 'reference', ...parsed });
        else sources.push({ source: 'reference', invalid: true });
      }
    }
  }
  return sources;
}

function chargedCumulativeOf(input) {
  const bags = [input, input?.payload, input?.payment, input?.channelState, input?.payload?.channelState];
  for (const bag of bags) {
    if (!isPlainObject(bag)) continue;
    if (bag.chargedCumulativeAmount != null) return bag.chargedCumulativeAmount;
    if (bag.charged_cumulative_amount != null) return bag.charged_cumulative_amount;
  }
  return undefined;
}

function transactionOf(input) {
  if (Object.prototype.hasOwnProperty.call(input || {}, 'transaction')) return input.transaction;
  if (isPlainObject(input?.payload) && Object.prototype.hasOwnProperty.call(input.payload, 'transaction')) {
    return input.payload.transaction;
  }
  if (isPlainObject(input?.payment) && Object.prototype.hasOwnProperty.call(input.payment, 'transaction')) {
    return input.payment.transaction;
  }
  return undefined;
}

/**
 * Normalize a voucher submission into the canonical commitment key.
 * Multiple sources must agree after canonical formatting.
 * @param {object} input
 */
export function normalizeVoucherCommitment(input) {
  if (!isPlainObject(input)) return fail(400, 'voucher_commitment_required');

  const network = canonicalNetwork(pickNetwork(input));
  if (!network) return fail(400, 'voucher_network_required');

  const tx = transactionOf(input);
  if (typeof tx === 'string' && tx.trim() !== '') {
    return fail(400, 'transaction_not_allowed_on_voucher');
  }

  const sources = collectSources(input);
  if (sources.some((row) => row.non_canonical)) {
    return fail(400, 'non_canonical_cumulative_amount');
  }
  if (sources.some((row) => row.invalid)) {
    return fail(400, 'voucher_commitment_invalid');
  }

  const charged = chargedCumulativeOf(input);
  if (sources.length === 0) {
    if (charged !== undefined) return fail(400, 'charged_cumulative_without_signed_ceiling');
    if (tx === '') return fail(400, 'empty_transaction_without_commitment');
    return fail(400, 'voucher_commitment_required');
  }

  const canonical = [];
  for (const source of sources) {
    const channel = canonicalChannelId(source.channel_id, network);
    const amount = canonicalAmount(source.signed_max_claimable);
    if (!channel || !amount) return fail(400, 'non_canonical_cumulative_amount');
    canonical.push({ channel_id: channel, signed_max_claimable: amount });
  }

  const first = canonical[0];
  for (let i = 1; i < canonical.length; i += 1) {
    if (canonical[i].channel_id !== first.channel_id
      || canonical[i].signed_max_claimable !== first.signed_max_claimable) {
      return fail(400, 'voucher_commitment_disagreement');
    }
  }

  if (charged !== undefined) {
    const chargedCanon = canonicalAmount(charged);
    if (!chargedCanon) return fail(400, 'non_canonical_cumulative_amount');
  }

  return {
    ok: true,
    network,
    scheme: 'voucher',
    channel_id: first.channel_id,
    signed_max_claimable: first.signed_max_claimable,
    key: `${network}|voucher|${first.channel_id}|${first.signed_max_claimable}`,
  };
}

function fingerprintClaim(row) {
  return JSON.stringify({
    network: row.network,
    channel_id: row.channel_id,
    signed_max_claimable: row.signed_max_claimable,
    charged_cumulative_amount: row.charged_cumulative_amount ?? null,
    scheme: row.scheme ?? 'batch-settlement',
  });
}

function fingerprintSweep(row) {
  return JSON.stringify({
    network: row.network,
    channel_id: row.channel_id,
    payout_tx: row.payout_tx,
    settled_delta: row.settled_delta,
    claimed_watermark_before: row.claimed_watermark_before,
    claimed_watermark_after: row.claimed_watermark_after,
  });
}

export function latestCumulativeByChannel(rows) {
  const latest = new Map();
  if (!Array.isArray(rows)) return latest;
  for (const row of rows) {
    if (!isPlainObject(row) || row.kind !== 'voucher_claim') continue;
    const key = `${row.network}|${row.channel_id}`;
    const amount = canonicalAmount(row.signed_max_claimable);
    if (!amount) continue;
    const prev = latest.get(key);
    if (prev == null || BigInt(amount) > BigInt(prev)) latest.set(key, amount);
  }
  return latest;
}

/**
 * Decide whether a normalized claim may append.
 * @param {object[]} existing
 * @param {object} normalized
 * @param {object} [fields]
 */
export function decideVoucherClaimAppend(existing, normalized, fields = {}) {
  const rows = Array.isArray(existing) ? existing : [];
  const charged = fields.charged_cumulative_amount != null
    ? canonicalAmount(fields.charged_cumulative_amount)
    : null;
  const candidate = {
    network: normalized.network,
    channel_id: normalized.channel_id,
    signed_max_claimable: normalized.signed_max_claimable,
    charged_cumulative_amount: charged,
    scheme: 'batch-settlement',
  };

  const latest = latestCumulativeByChannel(rows).get(`${candidate.network}|${candidate.channel_id}`);
  if (latest != null && BigInt(candidate.signed_max_claimable) < BigInt(latest)) {
    return fail(400, 'decreasing_cumulative_amount');
  }

  for (const row of rows) {
    if (row?.kind !== 'voucher_claim') continue;
    if (row.network !== candidate.network) continue;
    if (row.channel_id !== candidate.channel_id) continue;
    if (row.signed_max_claimable !== candidate.signed_max_claimable) continue;
    if (fingerprintClaim(row) === fingerprintClaim(candidate)) {
      return { ok: true, idempotent: true, row };
    }
    return fail(409, 'voucher_channel_conflict');
  }
  return { ok: true, idempotent: false };
}

export function decideSweepAppend(existing, candidate) {
  const rows = Array.isArray(existing) ? existing : [];
  for (const row of rows) {
    if (row?.kind !== 'channel_sweep') continue;
    if (row.network !== candidate.network) continue;
    if (row.channel_id !== candidate.channel_id) continue;
    if (row.payout_tx !== candidate.payout_tx) continue;
    if (fingerprintSweep(row) === fingerprintSweep(candidate)) {
      return { ok: true, idempotent: true, row };
    }
    return fail(409, 'voucher_channel_conflict');
  }
  return { ok: true, idempotent: false };
}

export function buildVoucherClaimRow({
  agentId,
  normalized,
  chargedCumulativeAmount = null,
  recordedAt = new Date().toISOString(),
} = {}) {
  const row = {
    schema: VOUCHER_EVIDENCE_SCHEMA,
    kind: 'voucher_claim',
    evidence: VOUCHER_CLAIM_EVIDENCE,
    trust_tier: VOUCHER_CLAIM_TIER,
    agent_id: Number(agentId),
    network: normalized.network,
    channel_id: normalized.channel_id,
    signed_max_claimable: normalized.signed_max_claimable,
    scheme: 'batch-settlement',
    recorded_at: recordedAt,
  };
  if (chargedCumulativeAmount != null) {
    const charged = canonicalAmount(chargedCumulativeAmount);
    if (charged) row.charged_cumulative_amount = charged;
  }
  return row;
}

export function buildChannelSweepRow({
  agentId,
  network,
  channelId,
  payoutTx,
  settledDelta,
  claimedWatermarkBefore,
  claimedWatermarkAfter,
  recordedAt = new Date().toISOString(),
} = {}) {
  return {
    schema: VOUCHER_EVIDENCE_SCHEMA,
    kind: 'channel_sweep',
    evidence: VOUCHER_SWEEP_EVIDENCE,
    trust_tier: VOUCHER_SWEEP_TIER,
    agent_id: Number(agentId),
    network: canonicalNetwork(network) || network,
    channel_id: channelId,
    payout_tx: payoutTx,
    settled_delta: canonicalAmount(settledDelta),
    claimed_watermark_before: canonicalAmount(claimedWatermarkBefore),
    claimed_watermark_after: canonicalAmount(claimedWatermarkAfter),
    recorded_at: recordedAt,
  };
}

function settledDeltaOnce(rows) {
  const seen = new Set();
  const byChannel = new Map();
  for (const row of rows) {
    if (row?.kind !== 'channel_sweep') continue;
    const once = `${row.network}|${row.channel_id}|${row.payout_tx}`;
    if (seen.has(once)) continue;
    seen.add(once);
    const delta = canonicalAmount(row.settled_delta);
    if (!delta) continue;
    const key = `${row.network}|${row.channel_id}`;
    byChannel.set(key, (byChannel.get(key) || 0n) + BigInt(delta));
  }
  return byChannel;
}

/**
 * Latest cumulative per channel minus reconciled settled_delta.
 * Never blended into signed totals.
 * @param {object[]} rows
 */
export function voucherPendingTotal(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const latest = latestCumulativeByChannel(list);
  const settled = settledDeltaOnce(list);
  let pending = 0n;
  for (const [key, cumulative] of latest.entries()) {
    const swept = settled.get(key) || 0n;
    const left = BigInt(cumulative) - swept;
    if (left > 0n) pending += left;
  }
  return pending.toString();
}

export function reconciledSettledDelta(rows) {
  let total = 0n;
  for (const value of settledDeltaOnce(Array.isArray(rows) ? rows : []).values()) {
    total += value;
  }
  return total.toString();
}

function stripDeep(value) {
  if (Array.isArray(value)) return value.map(stripDeep);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (STRIP_KEYS.has(key)) continue;
    if (key === 'payment' && isPlainObject(child)) {
      const payment = { ...child };
      delete payment.ref;
      delete payment.auth_nonce;
      delete payment.payer;
      out[key] = stripDeep(payment);
      continue;
    }
    out[key] = stripDeep(child);
  }
  return out;
}

export function projectVoucherRowForBook(row) {
  if (!isPlainObject(row)) return row;
  const projected = stripDeep(row);
  delete projected.payment;
  return projected;
}

export function projectVoucherBookFields(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return {
    voucher_rows: list.map(projectVoucherRowForBook),
    voucher_pending_total: voucherPendingTotal(list),
  };
}

export function voucherErrorBody(error) {
  return { error: String(error || 'voucher_commitment_required') };
}

export function publicErrorMentionsSecret(body, secrets) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  for (const secret of secrets || []) {
    if (secret && text.includes(String(secret))) return true;
  }
  return false;
}
