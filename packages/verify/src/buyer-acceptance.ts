/**
 * Independent verification of Tier 4 Phase 1 buyer-acceptance rows.
 *
 * Schemas, EIP-712 domains, and the head-to-tail state machine match the
 * gateway writer in services/gateway/src/buyer-acceptance.js. Offline checks
 * never open a socket. Online checks bind the live finalized Base payment.
 */

import { createHash } from 'node:crypto';
import { getAddress, verifyTypedData } from 'ethers';
import {
  DEFAULT_TRUSTED_ISSUER_KIDS,
  isCanonicalCompactEs256,
  isEs256PublicJwk,
  jwkThumbprint,
  readJwsHeader,
  verifyIssuerJws,
  type Es256Jwk,
} from './jws.js';
import { issuerKeyWindow, type IssuerHistoryDocument } from './issuer-history.js';
import { isOffline, withOffline } from './offline.js';
import { prepareExternalText } from './v13/json-keys.js';
import {
  BASE_CHAIN_ID,
  BASE_USDC,
  authorizationFromReceipt,
  readFinalizedHead,
  readFinalizedPayment,
  readFinalizedSettlement,
  transferFromReceipt,
  type BuyerAcceptanceChainReader,
  type ChainBlock,
} from './buyer-acceptance-chain.js';

export { BASE_CHAIN_ID, BASE_USDC, authorizationFromReceipt, transferFromReceipt };

export const ACCEPTANCE_SCHEMA = 'chit402.buyer_acceptance.v1';
export const DISPUTE_SCHEMA = 'chit402.buyer_dispute.v1';
export const RESOLUTION_SCHEMA = 'chit402.buyer_dispute_resolution.v1';
export const REVERSAL_SCHEMA = 'chit402.buyer_reversal_shortfall.v1';
export const ACCEPTANCE_BUNDLE_SCHEMA = 'chit402.buyer_acceptance_bundle.v1';
export const ISSUER_ACCEPTANCE_TYP = 'chit402-buyer-acceptance+jwt';
export const TIMEOUT_LABEL = 'no buyer statement in the book by T; released by timeout';
export const ACCEPTANCE_OFFLINE_LABEL = 'ACCEPTANCE_SIGNED_NOT_CHAIN_CHECKED';

export const ACCEPTANCE_DOMAIN = Object.freeze({
  name: 'Chit402 Acceptance',
  version: '1',
  chainId: BASE_CHAIN_ID,
});

export const DISPUTE_DOMAIN = Object.freeze({
  name: 'Chit402 Dispute',
  version: '1',
  chainId: BASE_CHAIN_ID,
});

export const RESOLUTION_DOMAIN = Object.freeze({
  name: 'Chit402 Dispute Resolution',
  version: '1',
  chainId: BASE_CHAIN_ID,
});

export const ACCEPTANCE_TYPES = Object.freeze({
  BuyerAcceptance: [
    { name: 'schema', type: 'string' },
    { name: 'receipt_ref', type: 'bytes32' },
    { name: 'chain_id', type: 'uint256' },
    { name: 'tx_hash', type: 'bytes32' },
    { name: 'log_index', type: 'uint256' },
    { name: 'received_digest', type: 'bytes32' },
    { name: 'outcome', type: 'string' },
    { name: 'window_s', type: 'uint256' },
    { name: 'signed_at', type: 'uint256' },
    { name: 'row_nonce', type: 'bytes32' },
  ],
});

export const DISPUTE_TYPES = Object.freeze({
  BuyerDispute: [
    { name: 'schema', type: 'string' },
    { name: 'receipt_ref', type: 'bytes32' },
    { name: 'chain_id', type: 'uint256' },
    { name: 'tx_hash', type: 'bytes32' },
    { name: 'log_index', type: 'uint256' },
    { name: 'points_to', type: 'bytes32' },
    { name: 'reason', type: 'string' },
    { name: 'evidence_digest', type: 'bytes32' },
    { name: 'row_nonce', type: 'bytes32' },
  ],
});

export const RESOLUTION_TYPES = Object.freeze({
  BuyerDisputeResolution: [
    { name: 'schema', type: 'string' },
    { name: 'points_to', type: 'bytes32' },
    { name: 'resolution', type: 'string' },
    { name: 'evidence_digest', type: 'bytes32' },
    { name: 'row_nonce', type: 'bytes32' },
  ],
});

export const DISPUTE_REASONS = Object.freeze(['output_missing', 'wrong_model', 'double_charge'] as const);
export const RESOLUTION_OUTCOMES = Object.freeze(['upheld', 'rejected'] as const);
export const REVERSAL_KINDS = Object.freeze(['reversal', 'shortfall'] as const);

const HEX32 = /^(0x)?[0-9a-fA-F]{64}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO32 = `0x${'00'.repeat(32)}`;
const ZERO32_BARE = '00'.repeat(32);
const SIG_RE = /^0x[0-9a-fA-F]{130}$/;
const AMOUNT_RE = /^(0|[1-9][0-9]*)$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const REASON_SET = new Set<string>(DISPUTE_REASONS);
const RESOLUTION_SET = new Set<string>(RESOLUTION_OUTCOMES);
const KIND_SET = new Set<string>(REVERSAL_KINDS);
const SCHEMAS = new Set([ACCEPTANCE_SCHEMA, DISPUTE_SCHEMA, RESOLUTION_SCHEMA, REVERSAL_SCHEMA]);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 4096;

export interface AcceptancePaymentRef {
  chain_id: number;
  tx_hash: string;
  log_index: number;
}

export interface AcceptanceEvaluation {
  state: string;
  label: string;
  accepted: boolean;
  timed_out_released: boolean;
  disputed: boolean;
  reversed: boolean;
  unaccepted: boolean;
  release_stopped: boolean;
  offer_window_s: number | null;
  window_mismatch: boolean;
  timeout_at: number | null;
  counted_row_digests: string[];
  payment: { tx_hash: string; log_index: number } | null;
  finality_block: { number: number; hash: string } | null;
  remaining_owed: string;
  remaining_owed_mismatch: boolean;
  remaining_owed_flags: Array<{ row_digest: string; stored_remaining_owed: string; resum_remaining_owed: string }>;
  verified_reversal_sum: string;
}

export interface BuyerAcceptanceReport {
  result: 'verified' | 'invalid' | 'could_not_check';
  exit_code: 0 | 1 | 2;
  reason: string | null;
  label: string | null;
  row_count: number;
  evaluations: AcceptanceEvaluation[];
  remaining_owed: string | null;
  remaining_owed_mismatch: boolean;
  verified_reversal_sum: string | null;
}

export interface BuyerAcceptanceInput {
  rows?: unknown;
  rowsText?: string | null;
  document?: unknown;
  history?: IssuerHistoryDocument | null;
  jwks?: { keys?: Es256Jwk[] } | null;
  trustedKids?: readonly string[] | null;
  offline?: boolean;
  rpcUrl?: string | null;
  reader?: BuyerAcceptanceChainReader;
  receipt_ref?: string | null;
  payment_ref?: AcceptancePaymentRef | null;
  offer_window_s?: number | null;
  payment_block?: { number?: number; hash?: string; timestamp?: number } | null;
  finalized_block?: { number?: number; hash?: string; timestamp?: number } | null;
  original_amount?: string | null;
}

interface Trust {
  history: IssuerHistoryDocument | null;
  jwks: { keys?: Es256Jwk[] } | null;
  trustedKids: readonly string[] | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function failReport(exit: 1 | 2, reason: string, extra: Partial<BuyerAcceptanceReport> = {}): BuyerAcceptanceReport {
  return {
    result: exit === 1 ? 'invalid' : 'could_not_check',
    exit_code: exit,
    reason,
    label: extra.label ?? null,
    row_count: extra.row_count ?? 0,
    evaluations: extra.evaluations ?? [],
    remaining_owed: extra.remaining_owed ?? null,
    remaining_owed_mismatch: extra.remaining_owed_mismatch ?? false,
    verified_reversal_sum: extra.verified_reversal_sum ?? null,
  };
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function receiptRefFromJws(jws: unknown): string | null {
  if (typeof jws !== 'string' || jws.length === 0) return null;
  return sha256Hex(Buffer.from(jws, 'utf8'));
}

export function canonicalHex32(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!HEX32.test(text)) return null;
  return text.toLowerCase().replace(/^0x/, '');
}

export function canonicalBytes32(value: unknown): string | null {
  const bare = canonicalHex32(value);
  return bare ? `0x${bare}` : null;
}

export function isZeroDigest(value: unknown): boolean {
  const bare = canonicalHex32(value);
  return !bare || bare === ZERO32_BARE;
}

export function canonicalTxHash(value: unknown): string | null {
  if (typeof value !== 'string' || !TX_HASH.test(value.trim())) return null;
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

export function canonicalAmount(value: unknown): string | null {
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
  if (!AMOUNT_RE.test(text)) return null;
  return text;
}

export function canonicalPaymentRef(value: unknown): AcceptancePaymentRef | null {
  if (!isPlainObject(value)) return null;
  const chainId = value.chain_id == null ? BASE_CHAIN_ID : Number(value.chain_id);
  const txHash = canonicalTxHash(value.tx_hash);
  const logIndex = canonicalLogIndex(value.log_index);
  if (chainId !== BASE_CHAIN_ID || !txHash || logIndex == null) return null;
  return { chain_id: BASE_CHAIN_ID, tx_hash: txHash, log_index: logIndex };
}

function windowSeconds(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function signedAtSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function sameAddress(a: unknown, b: unknown): boolean {
  try {
    return getAddress(String(a)) === getAddress(String(b));
  } catch {
    return false;
  }
}

function checksumAddress(value: unknown): string | null {
  try {
    return getAddress(String(value)).toLowerCase();
  } catch {
    return null;
  }
}

export function recoverEip712Signer(
  domain: Record<string, unknown>,
  types: Record<string, Array<{ name: string; type: string }>>,
  message: Record<string, unknown>,
  signature: unknown,
): { ok: true; signer: string } | { ok: false; error: string } {
  if (typeof signature !== 'string' || !SIG_RE.test(signature)) {
    return { ok: false, error: 'signer_scheme_unsupported' };
  }
  try {
    const recovered = getAddress(verifyTypedData(domain, types, message, signature));
    return { ok: true, signer: recovered.toLowerCase() };
  } catch {
    return { ok: false, error: 'signer_scheme_unsupported' };
  }
}

export function acceptanceTypedMessage(fields: Record<string, unknown>): Record<string, unknown> {
  const payment = canonicalPaymentRef(fields.payment_ref) || {
    chain_id: BASE_CHAIN_ID,
    tx_hash: String(fields.tx_hash || ''),
    log_index: Number(fields.log_index || 0),
  };
  return {
    schema: ACCEPTANCE_SCHEMA,
    receipt_ref: canonicalBytes32(fields.receipt_ref),
    chain_id: BASE_CHAIN_ID,
    tx_hash: payment.tx_hash,
    log_index: payment.log_index,
    received_digest: canonicalBytes32(fields.received_digest),
    outcome: 'accept',
    window_s: fields.window_s == null ? 0 : fields.window_s,
    signed_at: fields.signed_at,
    row_nonce: canonicalBytes32(fields.row_nonce),
  };
}

export function disputeTypedMessage(fields: Record<string, unknown>): Record<string, unknown> {
  const payment = canonicalPaymentRef(fields.payment_ref) || {
    chain_id: BASE_CHAIN_ID,
    tx_hash: String((fields.payment_ref as AcceptancePaymentRef | undefined)?.tx_hash || ''),
    log_index: Number((fields.payment_ref as AcceptancePaymentRef | undefined)?.log_index || 0),
  };
  return {
    schema: DISPUTE_SCHEMA,
    receipt_ref: canonicalBytes32(fields.receipt_ref),
    chain_id: BASE_CHAIN_ID,
    tx_hash: payment.tx_hash,
    log_index: payment.log_index,
    points_to: canonicalBytes32(fields.points_to),
    reason: fields.reason,
    evidence_digest: fields.evidence_digest ? canonicalBytes32(fields.evidence_digest) : ZERO32,
    row_nonce: canonicalBytes32(fields.row_nonce),
  };
}

export function resolutionTypedMessage(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: RESOLUTION_SCHEMA,
    points_to: canonicalBytes32(fields.points_to),
    resolution: fields.resolution,
    evidence_digest: fields.evidence_digest ? canonicalBytes32(fields.evidence_digest) : ZERO32,
    row_nonce: canonicalBytes32(fields.row_nonce || ZERO32),
  };
}

export function canonicalJson(value: unknown): string {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

export function signedDigestOf(row: Record<string, unknown>): string {
  const copy = { ...row };
  delete copy.issuer_jws;
  delete copy.row_digest;
  delete copy.finalized_block;
  delete copy.received_at;
  return sha256Hex(Buffer.from(canonicalJson(copy), 'utf8'));
}

export function rowDigestOf(row: Record<string, unknown>): string {
  if (typeof row?.row_digest === 'string' && canonicalHex32(row.row_digest)) {
    return canonicalHex32(row.row_digest)!;
  }
  return signedDigestOf(row);
}

export function offerWindowFromReceipt(claims: unknown): number | null {
  if (!isPlainObject(claims)) return null;
  const direct = windowSeconds(claims.offer_window_s ?? claims.acceptance_window_s);
  if (direct != null) return direct;
  const offer = claims.offer;
  if (isPlainObject(offer)) {
    const nested = windowSeconds(offer.window_s ?? offer.offer_window_s);
    if (nested != null) return nested;
  }
  return null;
}

export function bindBuyerSignature(input: {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  message: Record<string, unknown>;
  buyerSig: unknown;
  claimedSigner?: unknown;
  authorizer: unknown;
}): { ok: true; signer: string } | { ok: false; error: string } {
  const recovered = recoverEip712Signer(input.domain, input.types, input.message, input.buyerSig);
  if (!recovered.ok) return recovered;
  if (!sameAddress(recovered.signer, input.authorizer)) {
    return { ok: false, error: 'signer_mismatch' };
  }
  if (input.claimedSigner && !sameAddress(input.claimedSigner, recovered.signer)) {
    return { ok: false, error: 'signer_mismatch' };
  }
  return { ok: true, signer: recovered.signer };
}

export function findRowByDigest(rows: unknown, digest: unknown): Record<string, unknown> | null {
  const want = canonicalHex32(digest);
  if (!want) return null;
  const list = Array.isArray(rows) ? rows : [];
  return (list.find((row) => isPlainObject(row) && rowDigestOf(row) === want) as Record<string, unknown> | undefined) || null;
}

function paymentKey(row: Record<string, unknown>): string | null {
  const ref = row?.payment_ref;
  if (!isPlainObject(ref)) return null;
  const tx = canonicalTxHash(ref.tx_hash);
  const idx = canonicalLogIndex(ref.log_index);
  if (!tx || idx == null) return null;
  return `${tx}:${idx}`;
}

function compareChainOrder(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const blockA = Number(a.block_number);
  const blockB = Number(b.block_number);
  if (blockA !== blockB) return blockA - blockB;
  return Number(a.log_index) - Number(b.log_index);
}

export function resumsReversalChain(rows: unknown, originalAmount: unknown): {
  verified_sum: string;
  remaining_owed: string;
  remaining_owed_mismatch: boolean;
  remaining_owed_flags: Array<{ row_digest: string; stored_remaining_owed: string; resum_remaining_owed: string }>;
  counted_row_digests: string[];
  ordered: Record<string, unknown>[];
} {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((row): row is Record<string, unknown> => isPlainObject(row) && row.schema === REVERSAL_SCHEMA)
    .slice()
    .sort(compareChainOrder);
  let summed = 0n;
  const flags: Array<{ row_digest: string; stored_remaining_owed: string; resum_remaining_owed: string }> = [];
  const counted: string[] = [];
  const seenSettlement = new Set<string>();
  for (const row of list) {
    const amount = canonicalAmount(row.amount);
    if (amount == null || amount === '0') continue;
    const settlementKey = `${canonicalTxHash(row.tx_hash) || ''}:${canonicalLogIndex(row.log_index) ?? ''}`;
    if (seenSettlement.has(settlementKey)) continue;
    seenSettlement.add(settlementKey);
    summed += BigInt(amount);
    counted.push(rowDigestOf(row));
    const original = canonicalAmount(originalAmount) || '0';
    const remaining = BigInt(original) > summed ? (BigInt(original) - summed).toString() : '0';
    if (row.remaining_owed != null && canonicalAmount(row.remaining_owed) !== remaining) {
      flags.push({
        row_digest: rowDigestOf(row),
        stored_remaining_owed: String(row.remaining_owed),
        resum_remaining_owed: remaining,
      });
    }
  }
  const original = canonicalAmount(originalAmount) || '0';
  const remaining = BigInt(original) > summed ? (BigInt(original) - summed).toString() : '0';
  return {
    verified_sum: summed.toString(),
    remaining_owed: remaining,
    remaining_owed_mismatch: flags.length > 0,
    remaining_owed_flags: flags,
    counted_row_digests: counted,
    ordered: list,
  };
}

function resolutionOrder(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const left = typeof a.received_at === 'string' ? a.received_at : '';
  const right = typeof b.received_at === 'string' ? b.received_at : '';
  if (left !== right) return left < right ? -1 : 1;
  return String(rowDigestOf(a) || '').localeCompare(String(rowDigestOf(b) || ''));
}

function resolutionsFor(rows: Record<string, unknown>[], disputeDigest: unknown): Record<string, unknown>[] {
  const want = canonicalHex32(disputeDigest);
  return rows.filter((row) => (
    row?.schema === RESOLUTION_SCHEMA && canonicalHex32(row.points_to) === want
  )).sort(resolutionOrder);
}

function latestResolution(rows: Record<string, unknown>[], disputeDigest: unknown): Record<string, unknown> | null {
  const list = resolutionsFor(rows, disputeDigest);
  return list.length ? list[list.length - 1] : null;
}

function resolutionConflict(rows: Record<string, unknown>[]): boolean {
  const disputes = rows.filter((row) => row.schema === DISPUTE_SCHEMA);
  for (const dispute of disputes) {
    const outcomes = new Set(resolutionsFor(rows, rowDigestOf(dispute)).map((row) => String(row.resolution)));
    if (outcomes.size > 1) return true;
  }
  return false;
}

function acceptanceForReceipt(rows: Record<string, unknown>[], receiptRef: unknown): Record<string, unknown> | null {
  const want = canonicalHex32(receiptRef);
  if (!want) return null;
  return rows.find((row) => row.schema === ACCEPTANCE_SCHEMA && canonicalHex32(row.receipt_ref) === want) || null;
}

function samePayment(a: unknown, b: unknown): boolean {
  const left = canonicalPaymentRef(a);
  const right = canonicalPaymentRef(b);
  return !!left && !!right && left.tx_hash === right.tx_hash && left.log_index === right.log_index;
}

export function evaluateAcceptanceState(
  rows: unknown,
  ctx: {
    receipt_ref?: string | null;
    payment_ref?: AcceptancePaymentRef | null;
    offer_window_s?: number | null;
    payment_block?: { number?: number; hash?: string; timestamp?: number } | null;
    finalized_block?: { number?: number; hash?: string; timestamp?: number } | null;
    original_amount?: string | null;
  } = {},
): AcceptanceEvaluation {
  const list = (Array.isArray(rows) ? rows : []).filter(isPlainObject);
  const receiptRef = ctx.receipt_ref ? canonicalHex32(ctx.receipt_ref) : null;
  const payment = ctx.payment_ref ? canonicalPaymentRef(ctx.payment_ref) : null;
  const related = list.filter((row) => {
    if (receiptRef && canonicalHex32(row.receipt_ref) === receiptRef) return true;
    if (payment && paymentKey(row) === `${payment.tx_hash}:${payment.log_index}`) return true;
    if (row.schema === RESOLUTION_SCHEMA || row.schema === REVERSAL_SCHEMA) {
      const target = findRowByDigest(list, row.points_to);
      if (!target) return false;
      if (receiptRef && canonicalHex32(target.receipt_ref) === receiptRef) return true;
      if (payment && paymentKey(target) === `${payment.tx_hash}:${payment.log_index}`) return true;
      if (target.schema === DISPUTE_SCHEMA || target.schema === ACCEPTANCE_SCHEMA) {
        if (receiptRef && canonicalHex32(target.receipt_ref) === receiptRef) return true;
      }
    }
    return !receiptRef && !payment;
  });

  const acceptances = related.filter((row) => row.schema === ACCEPTANCE_SCHEMA);
  const disputes = related.filter((row) => row.schema === DISPUTE_SCHEMA);
  const reversals = related.filter((row) => row.schema === REVERSAL_SCHEMA);
  const acceptance = acceptances.length ? acceptances[0] : null;
  const dispute = disputes.length ? disputes[0] : null;
  const disputeOpen = disputes.some((item) => {
    const resolution = latestResolution(list, rowDigestOf(item));
    return !resolution || resolution.resolution !== 'rejected';
  });

  const offerWindow = windowSeconds(ctx.offer_window_s);
  const paymentTs = ctx.payment_block?.timestamp;
  const chainTs = ctx.finalized_block?.timestamp;
  let timedOut = false;
  if (
    offerWindow != null
    && Number.isSafeInteger(paymentTs)
    && Number.isSafeInteger(chainTs)
    && !acceptance
    && disputes.length === 0
  ) {
    // Matches the gateway writer: the window is closed once the chain clock
    // reaches T, so chainTs >= paymentTs + offerWindow is timed out.
    const t = paymentTs! + offerWindow;
    if (chainTs! >= t) timedOut = true;
  }

  const citedOriginal = canonicalAmount(ctx.original_amount);
  const resum = resumsReversalChain(
    reversals,
    citedOriginal && citedOriginal !== '0' ? citedOriginal : (acceptance?.amount || citedOriginal || '0'),
  );

  let state = 'unaccepted';
  let label = 'unaccepted';
  if (disputeOpen) {
    state = 'disputed';
    label = 'disputed';
  } else if (acceptance && BigInt(resum.verified_sum || '0') > 0n) {
    state = 'reversed';
    label = 'reversed';
  } else if (acceptance) {
    state = 'accepted';
    label = 'accepted';
  } else if (timedOut) {
    state = 'timed_out_released';
    label = TIMEOUT_LABEL;
  }
  const counted = related.map((row) => rowDigestOf(row));
  const citedPayment = payment || (acceptance?.payment_ref as AcceptancePaymentRef | undefined) || (dispute?.payment_ref as AcceptancePaymentRef | undefined) || null;
  const finality = ctx.finalized_block && ctx.finalized_block.number != null && ctx.finalized_block.hash
    ? { number: ctx.finalized_block.number, hash: ctx.finalized_block.hash }
    : ((acceptance?.finalized_block || dispute?.finalized_block) as { number: number; hash: string } | undefined) || null;

  return {
    state,
    label,
    accepted: state === 'accepted' || state === 'reversed',
    timed_out_released: state === 'timed_out_released',
    disputed: state === 'disputed',
    reversed: state === 'reversed',
    unaccepted: state === 'unaccepted',
    release_stopped: disputeOpen,
    offer_window_s: offerWindow,
    window_mismatch: acceptance?.window_mismatch === true,
    timeout_at: offerWindow != null && Number.isSafeInteger(paymentTs) ? paymentTs! + offerWindow : null,
    counted_row_digests: counted,
    payment: citedPayment
      ? { tx_hash: citedPayment.tx_hash, log_index: citedPayment.log_index }
      : null,
    finality_block: finality,
    remaining_owed: resum.remaining_owed,
    remaining_owed_mismatch: resum.remaining_owed_mismatch,
    remaining_owed_flags: resum.remaining_owed_flags,
    verified_reversal_sum: resum.verified_sum,
  };
}

function findJwk(kid: string, trust: Trust): Es256Jwk | null {
  for (const entry of trust.history?.entries || []) {
    const jwk = entry?.jwk;
    if (!isEs256PublicJwk(jwk)) continue;
    try {
      if (jwkThumbprint(jwk) === kid) return jwk;
    } catch {
      // not a key
    }
  }
  for (const jwk of trust.jwks?.keys || []) {
    if (!isEs256PublicJwk(jwk)) continue;
    try {
      if (jwkThumbprint(jwk) === kid) return jwk;
    } catch {
      // not a key
    }
  }
  return null;
}

function trustKid(kid: string, at: unknown, trust: Trust): { ok: true; jwk: Es256Jwk } | { ok: false; reason: string } {
  const jwk = findJwk(kid, trust);
  if (trust.history) {
    const window = issuerKeyWindow(trust.history, kid, at);
    if (window.reason !== 'kid_not_in_history') {
      if (!window.ok) return { ok: false, reason: window.reason || 'kid_not_in_history' };
      if (!jwk) return { ok: false, reason: 'kid_not_in_history' };
      if (trust.trustedKids && !trust.trustedKids.includes(kid)) return { ok: false, reason: 'kid_not_in_history' };
      return { ok: true, jwk };
    }
  }
  if (trust.trustedKids && trust.trustedKids.includes(kid) && jwk) return { ok: true, jwk };
  if (!trust.trustedKids && jwk && !trust.history) return { ok: true, jwk };
  if (!trust.trustedKids && jwk && DEFAULT_TRUSTED_ISSUER_KIDS.includes(kid as typeof DEFAULT_TRUSTED_ISSUER_KIDS[number])) {
    return { ok: true, jwk };
  }
  return { ok: false, reason: 'kid_not_in_history' };
}

function verifyIssuerAttestation(
  row: Record<string, unknown>,
  trust: Trust,
): { ok: true } | { ok: false; reason: string } {
  if (typeof row.issuer_jws !== 'string' || row.issuer_jws.length === 0) {
    return { ok: false, reason: 'issuer_jws_required' };
  }
  if (!isCanonicalCompactEs256(row.issuer_jws)) return { ok: false, reason: 'issuer_jws_invalid' };
  const header = readJwsHeader(row.issuer_jws);
  const kid = typeof header?.kid === 'string' ? header.kid : '';
  if (!kid) return { ok: false, reason: 'issuer_jws_invalid' };
  const trusted = trustKid(kid, row.received_at, trust);
  if (!trusted.ok) return trusted;
  const verified = verifyIssuerJws(row.issuer_jws, trusted.jwk, { expectTyp: [ISSUER_ACCEPTANCE_TYP] });
  if (!verified.valid || !verified.payload) return { ok: false, reason: verified.reason || 'issuer_jws_invalid' };
  const claims = verified.payload;
  if (claims.schema !== row.schema) return { ok: false, reason: 'issuer_claim_mismatch' };
  if (String(claims.agent_id) !== String(row.agent_id)) return { ok: false, reason: 'issuer_claim_mismatch' };
  if (canonicalHex32(claims.row_digest) !== canonicalHex32(row.row_digest)) return { ok: false, reason: 'issuer_claim_mismatch' };
  if (claims.received_at !== row.received_at) return { ok: false, reason: 'issuer_claim_mismatch' };
  if (claims.attests !== 'issuer_receive_time') return { ok: false, reason: 'issuer_claim_mismatch' };
  return { ok: true };
}

function rowAuthorizer(row: Record<string, unknown>): string | null {
  const key = isPlainObject(row.authorizationKey) ? row.authorizationKey : null;
  const fromKey = key ? checksumAddress(key.authorizer) : null;
  if (fromKey) return fromKey;
  return checksumAddress(row.signer);
}

function signedDigestWithoutField(row: Record<string, unknown>): string {
  const copy = { ...row };
  delete copy.signed_digest;
  return signedDigestOf(copy);
}

function verifyRowDigests(row: Record<string, unknown>): string | null {
  const recomputed = signedDigestOf(row);
  if (canonicalHex32(row.row_digest) !== recomputed) return 'row_digest_mismatch';
  if (row.signed_digest != null && canonicalHex32(row.signed_digest) !== signedDigestWithoutField(row)) {
    return 'signed_digest_mismatch';
  }
  return null;
}

function verifyAcceptanceRow(row: Record<string, unknown>, authorizer: string | null): string | null {
  if (row.outcome !== 'accept') return 'outcome_not_accept';
  if (!canonicalHex32(row.receipt_ref)) return 'invalid_receipt_ref';
  if (!canonicalPaymentRef(row.payment_ref)) return 'invalid_payment_ref';
  if (isZeroDigest(row.received_digest)) return 'received_digest_required';
  if (!canonicalHex32(row.row_nonce)) return 'invalid_row_nonce';
  if (signedAtSeconds(row.signed_at) == null) return 'invalid_signed_at';
  if (row.window_s != null && row.window_s !== '' && windowSeconds(row.window_s) == null) return 'invalid_window_s';
  if (!authorizer) return 'signer_mismatch';
  const typed = acceptanceTypedMessage(row);
  typed.signed_at = signedAtSeconds(row.signed_at);
  // Gateway signs the buyer-supplied window (0 when omitted), then may
  // overwrite row.window_s with the offer window. Recover against every
  // candidate the writer could have signed.
  const candidates = new Set<unknown>([0]);
  if (row.buyer_window_s != null) candidates.add(row.buyer_window_s);
  if (row.window_s != null) candidates.add(row.window_s);
  let lastError = 'signer_scheme_unsupported';
  for (const window of candidates) {
    typed.window_s = window;
    const bound = bindBuyerSignature({
      domain: ACCEPTANCE_DOMAIN as unknown as Record<string, unknown>,
      types: ACCEPTANCE_TYPES as unknown as Record<string, Array<{ name: string; type: string }>>,
      message: typed,
      buyerSig: row.buyer_sig,
      claimedSigner: row.signer,
      authorizer,
    });
    if (bound.ok) return verifyRowDigests(row);
    lastError = bound.error;
  }
  return lastError;
}

function verifyDisputeRow(row: Record<string, unknown>, authorizer: string | null): string | null {
  if (!canonicalHex32(row.receipt_ref)) return 'invalid_receipt_ref';
  if (!canonicalPaymentRef(row.payment_ref)) return 'invalid_payment_ref';
  if (!canonicalHex32(row.points_to)) return 'invalid_points_to';
  if (!REASON_SET.has(String(row.reason))) return 'invalid_dispute_reason';
  if (!canonicalHex32(row.row_nonce)) return 'invalid_row_nonce';
  if (row.evidence_digest != null && row.evidence_digest !== '') {
    if (isZeroDigest(row.evidence_digest) || !canonicalHex32(row.evidence_digest)) return 'invalid_evidence_digest';
  }
  if (!authorizer) return 'signer_mismatch';
  const typed = disputeTypedMessage(row);
  const bound = bindBuyerSignature({
    domain: DISPUTE_DOMAIN as unknown as Record<string, unknown>,
    types: DISPUTE_TYPES as unknown as Record<string, Array<{ name: string; type: string }>>,
    message: typed,
    buyerSig: row.buyer_sig,
    claimedSigner: row.signer,
    authorizer,
  });
  if (!bound.ok) return bound.error;
  return verifyRowDigests(row);
}

function verifyResolutionRow(row: Record<string, unknown>, authorizer: string | null): string | null {
  if (!canonicalHex32(row.points_to)) return 'invalid_points_to';
  if (!RESOLUTION_SET.has(String(row.resolution))) return 'invalid_resolution';
  if (!canonicalHex32(row.evidence_digest) || isZeroDigest(row.evidence_digest)) return 'invalid_evidence_digest';
  if (row.row_nonce != null && !canonicalHex32(row.row_nonce)) return 'invalid_row_nonce';
  if (row.buyer_sig) {
    if (!authorizer) return 'signer_mismatch';
    const typed = resolutionTypedMessage(row);
    const bound = bindBuyerSignature({
      domain: RESOLUTION_DOMAIN as unknown as Record<string, unknown>,
      types: RESOLUTION_TYPES as unknown as Record<string, Array<{ name: string; type: string }>>,
      message: typed,
      buyerSig: row.buyer_sig,
      claimedSigner: null,
      authorizer,
    });
    if (!bound.ok) return bound.error;
  }
  return verifyRowDigests(row);
}

function verifyReversalRow(row: Record<string, unknown>): string | null {
  if (!canonicalHex32(row.points_to)) return 'invalid_points_to';
  if (!KIND_SET.has(String(row.kind))) return 'invalid_kind';
  const amount = canonicalAmount(row.amount);
  if (amount == null || amount === '0' || BigInt(amount) <= 0n) return 'invalid_amount';
  if (!canonicalTxHash(row.tx_hash) || canonicalLogIndex(row.log_index) == null || canonicalLogIndex(row.block_number) == null) {
    return 'invalid_chain_evidence';
  }
  if (row.continues_from != null && row.continues_from !== '' && !canonicalHex32(row.continues_from)) {
    return 'invalid_continues_from';
  }
  if (row.remaining_owed !== undefined && canonicalAmount(row.remaining_owed) == null) return 'invalid_remaining_owed';
  return verifyRowDigests(row);
}

function parseDocument(input: BuyerAcceptanceInput): { ok: true; rows: Record<string, unknown>[]; ctx: BuyerAcceptanceInput } | { ok: false; reason: string } {
  let value: unknown = input.document ?? input.rows ?? null;
  if (input.rowsText != null) {
    if (Buffer.byteLength(input.rowsText, 'utf8') > MAX_BYTES) return { ok: false, reason: 'acceptance_input_limit_exceeded' };
    const prepared = prepareExternalText(input.rowsText);
    if (prepared.utf8Replaced || prepared.scan.duplicate || prepared.scan.loneSurrogate || prepared.scan.unscannable) {
      return { ok: false, reason: 'acceptance_unreadable' };
    }
    try {
      value = JSON.parse(prepared.text) as unknown;
    } catch {
      return { ok: false, reason: 'acceptance_unreadable' };
    }
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ROWS) return { ok: false, reason: 'acceptance_input_limit_exceeded' };
    if (!value.every(isPlainObject)) return { ok: false, reason: 'invalid_row_schema' };
    return { ok: true, rows: value, ctx: input };
  }
  if (!isPlainObject(value)) return { ok: false, reason: 'invalid_row_schema' };
  const rows = Array.isArray(value.rows) ? value.rows : Array.isArray(value.acceptance_rows) ? value.acceptance_rows : null;
  if (!rows) return { ok: false, reason: 'invalid_row_schema' };
  if (rows.length > MAX_ROWS) return { ok: false, reason: 'acceptance_input_limit_exceeded' };
  if (!rows.every(isPlainObject)) return { ok: false, reason: 'invalid_row_schema' };
  return {
    ok: true,
    rows,
    ctx: {
      ...input,
      receipt_ref: input.receipt_ref ?? (typeof value.receipt_ref === 'string' ? value.receipt_ref : null),
      payment_ref: input.payment_ref ?? (isPlainObject(value.payment_ref) ? canonicalPaymentRef(value.payment_ref) : null),
      offer_window_s: input.offer_window_s ?? windowSeconds(value.offer_window_s),
      payment_block: input.payment_block ?? (isPlainObject(value.payment_block) ? value.payment_block as BuyerAcceptanceInput['payment_block'] : null),
      finalized_block: input.finalized_block ?? (isPlainObject(value.finalized_block) ? value.finalized_block as BuyerAcceptanceInput['finalized_block'] : null),
      original_amount: input.original_amount ?? (typeof value.original_amount === 'string' ? value.original_amount : null),
    },
  };
}

function uniquePayments(rows: Record<string, unknown>[]): Array<{
  receipt_ref: unknown;
  payment_ref: AcceptancePaymentRef;
  offer_window_s: number | null;
  payment_block: Record<string, unknown> | null;
  original_amount: string;
  acceptance: Record<string, unknown> | null;
}> {
  const seen = new Map<string, {
    receipt_ref: unknown;
    payment_ref: AcceptancePaymentRef;
    offer_window_s: number | null;
    payment_block: Record<string, unknown> | null;
    original_amount: string;
    acceptance: Record<string, unknown> | null;
  }>();
  for (const row of rows) {
    const ref = canonicalPaymentRef(row.payment_ref);
    if (!ref) continue;
    const key = `${ref.tx_hash}:${ref.log_index}`;
    if (!seen.has(key)) {
      seen.set(key, {
        receipt_ref: row.receipt_ref,
        payment_ref: ref,
        offer_window_s: windowSeconds(row.offer_window_s),
        payment_block: isPlainObject(row.payment_block) ? row.payment_block : null,
        original_amount: row.schema === ACCEPTANCE_SCHEMA && canonicalAmount(row.amount) ? canonicalAmount(row.amount)! : '0',
        acceptance: row.schema === ACCEPTANCE_SCHEMA ? row : null,
      });
    } else {
      const current = seen.get(key)!;
      if (row.offer_window_s != null) current.offer_window_s = windowSeconds(row.offer_window_s);
      if (row.schema === ACCEPTANCE_SCHEMA && canonicalAmount(row.amount)) {
        current.original_amount = canonicalAmount(row.amount)!;
        if (isPlainObject(row.payment_block)) current.payment_block = row.payment_block;
        if (row.receipt_ref) current.receipt_ref = row.receipt_ref;
        current.acceptance = row;
      }
    }
  }
  return [...seen.values()];
}

function settlementAfterPayment(
  paidBlock: number,
  paidIndex: number,
  settledBlock: number,
  settledIndex: number,
): boolean {
  if (!Number.isSafeInteger(paidBlock) || !Number.isSafeInteger(paidIndex)
    || !Number.isSafeInteger(settledBlock) || !Number.isSafeInteger(settledIndex)) {
    return false;
  }
  if (settledBlock < paidBlock) return false;
  if (settledBlock === paidBlock && settledIndex <= paidIndex) return false;
  return true;
}

async function evaluateNow(input: BuyerAcceptanceInput): Promise<BuyerAcceptanceReport> {
  const parsed = parseDocument(input);
  if (!parsed.ok) return failReport(1, parsed.reason);
  const rows = parsed.rows;
  const ctx = parsed.ctx;
  const offline = input.offline === true || isOffline();
  const trust: Trust = {
    history: input.history ?? null,
    jwks: input.jwks ?? null,
    trustedKids: input.trustedKids ?? null,
  };

  const verified: Record<string, unknown>[] = [];
  const seenAcceptance = new Map<string, string>();
  const seenNonce = new Map<string, string>();
  const seenSettlement = new Set<string>();
  const livePayments = new Map<string, Awaited<ReturnType<typeof readFinalizedPayment>>>();

  const boundReceipt = ctx.receipt_ref ? canonicalHex32(ctx.receipt_ref) : null;
  if (ctx.receipt_ref && !boundReceipt) return failReport(1, 'invalid_receipt_ref', { row_count: rows.length });

  for (const row of rows) {
    if (!SCHEMAS.has(String(row.schema))) return failReport(1, 'invalid_row_schema', { row_count: rows.length });
    if (boundReceipt && (row.schema === ACCEPTANCE_SCHEMA || row.schema === DISPUTE_SCHEMA || row.receipt_ref != null)
      && canonicalHex32(row.receipt_ref) !== boundReceipt) {
      return failReport(1, 'receipt_ref_mismatch', { row_count: rows.length });
    }
    const attest = verifyIssuerAttestation(row, trust);
    if (!attest.ok) return failReport(1, attest.reason, { row_count: rows.length });

    let authorizer = rowAuthorizer(row);
    if (!offline && (row.schema === ACCEPTANCE_SCHEMA || row.schema === DISPUTE_SCHEMA)) {
      const payment = canonicalPaymentRef(row.payment_ref);
      if (!payment) return failReport(1, 'invalid_payment_ref', { row_count: rows.length });
      const key = `${payment.tx_hash}:${payment.log_index}`;
      if (!livePayments.has(key)) {
        livePayments.set(key, await readFinalizedPayment(payment, { reader: input.reader, rpcUrl: input.rpcUrl }));
      }
      const live = livePayments.get(key)!;
      if (!live.ok) {
        return failReport(live.status === 502 ? 2 : 1, live.error === 'COULD_NOT_CHECK' ? (live.reason || 'rpc_unavailable') : live.error, { row_count: rows.length });
      }
      authorizer = live.authorizationKey?.authorizer || authorizer;
      if (row.authorizationKey && isPlainObject(row.authorizationKey)
        && checksumAddress(row.authorizationKey.authorizer)
        && checksumAddress(row.authorizationKey.authorizer) !== live.authorizationKey?.authorizer) {
        return failReport(1, 'signer_mismatch', { row_count: rows.length });
      }
      if (row.authorizationKey && isPlainObject(row.authorizationKey) && row.authorizationKey.nonce != null
        && String(row.authorizationKey.nonce).toLowerCase() !== String(live.authorizationKey?.nonce || '').toLowerCase()) {
        return failReport(1, 'payment_ref_mismatch', { row_count: rows.length });
      }
      if (row.amount != null && canonicalAmount(row.amount) !== live.amount) {
        return failReport(1, 'amount_mismatch', { row_count: rows.length });
      }
      if (row.payee != null && String(row.payee).trim() !== ''
        && String(row.payee).toLowerCase() !== String(live.payee || '').toLowerCase()) {
        return failReport(1, 'payment_ref_mismatch', { row_count: rows.length });
      }
    }

    if (row.schema === ACCEPTANCE_SCHEMA) {
      const reason = verifyAcceptanceRow(row, authorizer);
      if (reason) return failReport(1, reason, { row_count: rows.length });
      const receiptKey = canonicalHex32(row.receipt_ref)!;
      const pay = canonicalPaymentRef(row.payment_ref)!;
      const payKey = `${pay.tx_hash}:${pay.log_index}`;
      const digest = signedDigestWithoutField(row);
      const prior = seenAcceptance.get(receiptKey) || seenAcceptance.get(payKey);
      if (prior && prior !== digest) return failReport(1, 'acceptance_immutable', { row_count: rows.length });
      seenAcceptance.set(receiptKey, digest);
      seenAcceptance.set(payKey, digest);
    } else if (row.schema === DISPUTE_SCHEMA) {
      const reason = verifyDisputeRow(row, authorizer);
      if (reason) return failReport(1, reason, { row_count: rows.length });
      const pointed = findRowByDigest(rows, row.points_to);
      if (pointed) {
        if (pointed.schema !== ACCEPTANCE_SCHEMA) return failReport(1, 'points_to_unknown', { row_count: rows.length });
        if (String(pointed.agent_id) !== String(row.agent_id)) return failReport(1, 'points_to_cross_agent', { row_count: rows.length });
        if (canonicalHex32(pointed.receipt_ref) !== canonicalHex32(row.receipt_ref)) return failReport(1, 'receipt_ref_mismatch', { row_count: rows.length });
        if (!samePayment(pointed.payment_ref, row.payment_ref)) {
          return failReport(1, 'payment_ref_mismatch', { row_count: rows.length });
        }
        const pointedPayer = rowAuthorizer(pointed);
        const disputePayer = rowAuthorizer(row);
        if (!pointedPayer || !disputePayer || pointedPayer !== disputePayer) {
          return failReport(1, 'signer_mismatch', { row_count: rows.length });
        }
      } else if (canonicalHex32(row.points_to) !== canonicalHex32(row.receipt_ref)) {
        return failReport(1, 'points_to_unknown', { row_count: rows.length });
      }
      const boundAcceptance = pointed && pointed.schema === ACCEPTANCE_SCHEMA
        ? pointed
        : acceptanceForReceipt(rows, row.receipt_ref);
      if (boundAcceptance) {
        if (!samePayment(boundAcceptance.payment_ref, row.payment_ref)) {
          return failReport(1, 'payment_ref_mismatch', { row_count: rows.length });
        }
        const boundPayer = rowAuthorizer(boundAcceptance);
        const disputePayer = rowAuthorizer(row);
        if (!boundPayer || !disputePayer || boundPayer !== disputePayer) {
          return failReport(1, 'signer_mismatch', { row_count: rows.length });
        }
      } else if (!canonicalPaymentRef(row.payment_ref) || !rowAuthorizer(row)) {
        return failReport(1, !canonicalPaymentRef(row.payment_ref) ? 'invalid_payment_ref' : 'signer_mismatch', { row_count: rows.length });
      }
    } else if (row.schema === RESOLUTION_SCHEMA) {
      const dispute = findRowByDigest(rows, row.points_to);
      const authorizerForResolution = dispute ? rowAuthorizer(dispute) : authorizer;
      const reason = verifyResolutionRow(row, authorizerForResolution);
      if (reason) return failReport(1, reason, { row_count: rows.length });
      if (!dispute || dispute.schema !== DISPUTE_SCHEMA) return failReport(1, 'points_to_unknown', { row_count: rows.length });
      if (String(dispute.agent_id) !== String(row.agent_id)) return failReport(1, 'points_to_cross_agent', { row_count: rows.length });
    } else if (row.schema === REVERSAL_SCHEMA) {
      const reason = verifyReversalRow(row);
      if (reason) return failReport(1, reason, { row_count: rows.length });
      const acceptance = findRowByDigest(rows, row.points_to);
      if (!acceptance || acceptance.schema !== ACCEPTANCE_SCHEMA) return failReport(1, 'points_to_unknown', { row_count: rows.length });
      if (String(acceptance.agent_id) !== String(row.agent_id)) return failReport(1, 'points_to_cross_agent', { row_count: rows.length });
      if (row.continues_from) {
        const prior = findRowByDigest(rows, row.continues_from);
        if (!prior || prior.schema !== REVERSAL_SCHEMA) return failReport(1, 'continues_from_unknown', { row_count: rows.length });
        if (String(prior.agent_id) !== String(row.agent_id)) return failReport(1, 'continues_from_cross_agent', { row_count: rows.length });
        if (canonicalHex32(prior.points_to) !== canonicalHex32(row.points_to)) return failReport(1, 'continues_from_mismatch', { row_count: rows.length });
      }
      const settlementKey = `${canonicalTxHash(row.tx_hash)}:${canonicalLogIndex(row.log_index)}`;
      if (seenSettlement.has(settlementKey)) return failReport(1, 'settlement_already_recorded', { row_count: rows.length });
      seenSettlement.add(settlementKey);
      const paid = canonicalPaymentRef(acceptance.payment_ref);
      if (paid && paid.tx_hash === canonicalTxHash(row.tx_hash) && paid.log_index === canonicalLogIndex(row.log_index)) {
        return failReport(1, 'reversal_reuses_payment', { row_count: rows.length });
      }
      const paidBlock = canonicalLogIndex((acceptance.payment_block as ChainBlock | undefined)?.number ?? row.paid_block);
      const paidIndex = canonicalLogIndex(paid?.log_index);
      const settledBlock = canonicalLogIndex(row.block_number);
      const settledIndex = canonicalLogIndex(row.log_index);
      if (offline && (paidBlock == null || paidIndex == null)) {
        return failReport(2, 'paid_block_unknown', { row_count: rows.length });
      }
      if (paidBlock != null && paidIndex != null && settledBlock != null && settledIndex != null
        && !settlementAfterPayment(paidBlock, paidIndex, settledBlock, settledIndex)) {
        return failReport(1, 'reversal_before_payment', { row_count: rows.length });
      }
      if (!offline) {
        const live = await readFinalizedSettlement({
          chain_id: BASE_CHAIN_ID,
          tx_hash: row.tx_hash,
          log_index: row.log_index,
          block_number: row.block_number,
          block_hash: row.block_hash,
        }, { reader: input.reader, rpcUrl: input.rpcUrl });
        if (!live.ok) {
          return failReport(live.status === 502 ? 2 : 1, live.error === 'COULD_NOT_CHECK' ? (live.reason || 'rpc_unavailable') : live.error, { row_count: rows.length });
        }
        if (live.amount !== canonicalAmount(row.amount)) return failReport(1, 'amount_mismatch', { row_count: rows.length });
        const payer = String((acceptance.authorizationKey as { authorizer?: string } | undefined)?.authorizer || acceptance.signer || '').toLowerCase();
        const payee = String(acceptance.payee || '').toLowerCase();
        if (!payer || live.transfer?.to !== payer) return failReport(1, 'reversal_not_bound', { row_count: rows.length });
        if (!payee || live.transfer?.from !== payee) return failReport(1, 'reversal_not_bound', { row_count: rows.length });
        if (!paid) return failReport(1, 'invalid_payment_ref', { row_count: rows.length });
        const payKey = `${paid.tx_hash}:${paid.log_index}`;
        if (!livePayments.has(payKey)) {
          livePayments.set(payKey, await readFinalizedPayment(paid, { reader: input.reader, rpcUrl: input.rpcUrl }));
        }
        const paidLive = livePayments.get(payKey)!;
        if (!paidLive.ok) {
          return failReport(paidLive.status === 502 ? 2 : 1, paidLive.error === 'COULD_NOT_CHECK' ? (paidLive.reason || 'rpc_unavailable') : paidLive.error, { row_count: rows.length });
        }
        const livePaidBlock = paidLive.payment_block.number;
        const livePaidIndex = paidLive.payment_ref.log_index;
        if (!settlementAfterPayment(livePaidBlock, livePaidIndex, live.payment_block.number, live.payment_ref.log_index)) {
          return failReport(1, 'reversal_before_payment', { row_count: rows.length });
        }
      } else {
        const payer = String((acceptance.authorizationKey as { authorizer?: string } | undefined)?.authorizer || acceptance.signer || '').toLowerCase();
        const payee = String(acceptance.payee || '').toLowerCase();
        if (row.transfer_to && payer && String(row.transfer_to).toLowerCase() !== payer) {
          return failReport(1, 'reversal_not_bound', { row_count: rows.length });
        }
        if (row.transfer_from && payee && String(row.transfer_from).toLowerCase() !== payee) {
          return failReport(1, 'reversal_not_bound', { row_count: rows.length });
        }
      }
    }

    const nonce = canonicalHex32(row.row_nonce);
    const digest = signedDigestWithoutField(row);
    if (nonce) {
      const prior = seenNonce.get(`${row.agent_id}:${nonce}`);
      if (prior && prior !== digest) return failReport(1, 'row_nonce_conflict', { row_count: rows.length });
      seenNonce.set(`${row.agent_id}:${nonce}`, digest);
    }
    verified.push(row);
  }

  if (resolutionConflict(verified)) return failReport(1, 'resolution_conflict', { row_count: rows.length });

  let finalized: { number?: number; hash?: string; timestamp?: number } | null = ctx.finalized_block ?? null;
  if (!offline) {
    const head = await readFinalizedHead({ reader: input.reader, rpcUrl: input.rpcUrl });
    if (!head.ok) return failReport(2, head.reason || 'rpc_unavailable', { row_count: rows.length });
    finalized = head.finalized_block;
  }

  const payments = uniquePayments(verified);
  const evaluations: AcceptanceEvaluation[] = [];
  if (payments.length === 0) {
    evaluations.push(evaluateAcceptanceState(verified, {
      receipt_ref: ctx.receipt_ref,
      payment_ref: ctx.payment_ref,
      offer_window_s: ctx.offer_window_s ?? null,
      payment_block: ctx.payment_block,
      finalized_block: offline ? ctx.finalized_block : finalized,
      original_amount: ctx.original_amount,
    }));
  } else {
    for (const item of payments) {
      let paymentBlock = item.payment_block as { number?: number; hash?: string; timestamp?: number } | null;
      if (!offline && item.payment_ref) {
        const key = `${item.payment_ref.tx_hash}:${item.payment_ref.log_index}`;
        if (!livePayments.has(key)) {
          livePayments.set(key, await readFinalizedPayment(item.payment_ref, { reader: input.reader, rpcUrl: input.rpcUrl }));
        }
        const live = livePayments.get(key)!;
        if (!live.ok) {
          return failReport(live.status === 502 ? 2 : 1, live.error === 'COULD_NOT_CHECK' ? (live.reason || 'rpc_unavailable') : live.error, { row_count: rows.length });
        }
        paymentBlock = live.payment_block;
      }
      evaluations.push(evaluateAcceptanceState(verified, {
        receipt_ref: typeof item.receipt_ref === 'string' ? item.receipt_ref : ctx.receipt_ref,
        payment_ref: item.payment_ref,
        offer_window_s: ctx.offer_window_s ?? item.offer_window_s,
        payment_block: paymentBlock || ctx.payment_block,
        // Offline timeout needs an explicit chain clock. Silence is never accepted.
        finalized_block: offline ? (ctx.finalized_block ?? null) : finalized,
        original_amount: ctx.original_amount ?? item.original_amount,
      }));
    }
  }

  const last = evaluations[evaluations.length - 1];
  return {
    result: 'verified',
    exit_code: 0,
    reason: null,
    label: offline ? ACCEPTANCE_OFFLINE_LABEL : null,
    row_count: verified.length,
    evaluations,
    remaining_owed: last?.remaining_owed ?? null,
    remaining_owed_mismatch: evaluations.some((item) => item.remaining_owed_mismatch),
    verified_reversal_sum: last?.verified_reversal_sum ?? null,
  };
}

export async function evaluateBuyerAcceptance(input: BuyerAcceptanceInput = {}): Promise<BuyerAcceptanceReport> {
  return withOffline(input.offline, () => evaluateNow(input));
}

export function evaluateBuyerAcceptanceOffline(input: BuyerAcceptanceInput = {}): Promise<BuyerAcceptanceReport> {
  return evaluateBuyerAcceptance({ ...input, offline: true });
}

export function parseBuyerAcceptanceText(text: string): { ok: true; document: unknown } | { ok: false; reason: string } {
  if (typeof text !== 'string') return { ok: false, reason: 'acceptance_unreadable' };
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return { ok: false, reason: 'acceptance_input_limit_exceeded' };
  const prepared = prepareExternalText(text);
  if (prepared.utf8Replaced || prepared.scan.duplicate || prepared.scan.loneSurrogate || prepared.scan.unscannable) {
    return { ok: false, reason: 'acceptance_unreadable' };
  }
  try {
    return { ok: true, document: JSON.parse(prepared.text) as unknown };
  } catch {
    return { ok: false, reason: 'acceptance_unreadable' };
  }
}

export function buyerAcceptanceExitCode(report: BuyerAcceptanceReport): 0 | 1 | 2 {
  return report.exit_code;
}
