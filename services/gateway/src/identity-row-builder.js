/**
 * Canonical x402.identity_row.v1 builder and ES256 signer.
 *
 * Field names, reason codes, JCS bytes, row_hash, and the identity-row JWS
 * match packages/verify/src/identity-rows.ts. Payment key fields come only
 * from the signed receipt. This module does not read chain state.
 */
import crypto from 'node:crypto';
import { jcsCanonicalize } from './offer-receipt.js';
import { leafHashOf } from './public-attestation.js';
import { signJwsAsync, verifyJws } from './issuer-key.js';

export const IDENTITY_ROW_SCHEMA = 'x402.identity_row.v1';
export const IDENTITY_ROW_CANON = 'chit402-jcs-v1';
export const IDENTITY_ROW_JWS_TYP = 'chit402-identity-row+jwt';
export const BASE_CHAIN_ID = 'eip155:8453';
export const ZERO_EVM_ADDRESS = `0x${'00'.repeat(20)}`;
export const ZERO_EVM_HASH = `0x${'00'.repeat(32)}`;

export const FAIL_REASONS = Object.freeze([
  'revoked_before_settlement',
  'subject_mismatch',
  'scope_exceeded',
  'mandate_expired',
  'registration_absent',
  'invalid_provider_signature',
]);
export const UNVERIFIED_REASONS = Object.freeze([
  'source_down',
  'source_timeout',
  'position_unreadable',
  'rpc_disagreement',
  'stale_read',
  'unbound_subject',
  'missing_required_source',
  'clock_order_disallowed',
  'unsupported_source_kind',
  'offline_not_checked',
  'payment_key_not_checkable',
  'receipt_hash_unavailable',
  'policy_hash_mismatch',
  'sidecar_corrupt',
]);

const FAIL_SET = new Set(FAIL_REASONS);
const UNVERIFIED_SET = new Set(UNVERIFIED_REASONS);
const HEX64 = /^[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const EVM_HASH = /^0x[0-9a-fA-F]{64}$/;
const ROW_ID = /^[0-9a-f]{32}$/;
const SOURCE_KIND = /^[a-z][a-z0-9_]*$/;
const UTC_SECOND = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

const CHAIN_PREFIXES = Object.freeze([
  ['eip155:84532:', 'eip155:84532'],
  ['eip155:8453:', 'eip155:8453'],
  ['eip155:5042002:', 'eip155:5042002'],
  ['eip155:5042:', 'eip155:5042'],
  ['base-sepolia:', 'eip155:84532'],
  ['base:', 'eip155:8453'],
  ['arc-testnet:', 'eip155:5042002'],
  ['arc:', 'eip155:5042'],
]);

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function utcSecondNow(nowMs = Date.now()) {
  const date = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`;
}

export function utcSecond(value) {
  if (typeof value !== 'string' || !UTC_SECOND.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return utcSecondNow(ms) === value;
}

export function newRowId() {
  return crypto.randomBytes(16).toString('hex');
}

export function evmAddr(value) {
  return typeof value === 'string' && EVM_ADDR.test(value) ? value.toLowerCase() : null;
}

export function evmHash(value) {
  if (typeof value !== 'string') return null;
  const hex = value.startsWith('0x') || value.startsWith('0X') ? value : `0x${value}`;
  return EVM_HASH.test(hex) ? hex.toLowerCase() : null;
}

export function hex64(value) {
  if (typeof value !== 'string') return null;
  const hex = value.replace(/^0x/i, '').toLowerCase();
  return HEX64.test(hex) ? hex : null;
}

export function sourceIdFor(chainId, address) {
  const addr = evmAddr(address);
  if (!addr || typeof chainId !== 'string' || !/^eip155:[0-9]+$/.test(chainId)) return null;
  return `${chainId}:${addr}`;
}

function splitRef(ref) {
  if (typeof ref !== 'string') return null;
  for (const [prefix, chainId] of CHAIN_PREFIXES) {
    if (ref.startsWith(prefix)) return { chainId, tx: ref.slice(prefix.length) };
  }
  return null;
}

function headerObject(jws) {
  if (typeof jws !== 'string') return null;
  const part = jws.split('.')[0];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function payloadObject(jws) {
  if (typeof jws !== 'string') return null;
  const part = jws.split('.')[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function signedJwsClaims(jws, expectedTyp, jwk = null) {
  if (typeof jws !== 'string' || jws.split('.').length !== 3) return null;
  const header = headerObject(jws);
  const claims = payloadObject(jws);
  if (!header || header.alg !== 'ES256' || !claims) return null;
  if (typeof expectedTyp === 'string' && header.typ !== expectedTyp) return null;
  if (jwk) {
    try {
      const verified = verifyJws(jws, jwk);
      if (!verified || verified.valid !== true) return null;
    } catch {
      return null;
    }
  }
  return claims;
}

/**
 * Signed receipt claims from the issuer JWS. Unsigned copies on the receipt
 * object are ignored. A missing JWS or a non-ES256 alg returns null.
 */
export function signedReceiptClaims(receipt, opts = {}) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const jws = receipt.issuer_signature && typeof receipt.issuer_signature.jws === 'string'
    ? receipt.issuer_signature.jws
    : null;
  return signedJwsClaims(jws, 'chit402-receipt+jwt', opts.jwk || null);
}

export function signedBookClaims(receipt, opts = {}) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const book = receipt.book_chain && typeof receipt.book_chain === 'object' && !Array.isArray(receipt.book_chain)
    ? receipt.book_chain
    : null;
  const jws = book && book.issuer_signature && typeof book.issuer_signature.jws === 'string'
    ? book.issuer_signature.jws
    : null;
  return signedJwsClaims(jws, 'chit402-book-seq+jwt', opts.jwk || null);
}

export function receiptJoinHash(receipt, opts = {}) {
  try {
    const claims = signedReceiptClaims(receipt, opts);
    const book = signedBookClaims(receipt, opts);
    if (!claims || !book) return null;
    const taskId = typeof claims.task_id === 'string' && claims.task_id ? claims.task_id : null;
    const bookTaskId = typeof book.task_id === 'string' && book.task_id ? book.task_id : null;
    if (!taskId || !bookTaskId || bookTaskId !== taskId) return null;
    const rowHash = hex64(typeof book.row_hash === 'string' ? book.row_hash : '');
    if (!rowHash) return null;
    return leafHashOf(taskId, rowHash);
  } catch {
    return null;
  }
}

export function paymentKeyFromReceipt(receipt) {
  const claims = signedReceiptClaims(receipt);
  if (!claims) return null;
  const payment = claims.payment && typeof claims.payment === 'object' ? claims.payment : null;
  const ref = typeof payment?.ref === 'string' ? payment.ref : null;
  const split = ref ? splitRef(ref) : null;
  if (!split) return null;
  const txRef = evmHash(split.tx);
  const asset = evmAddr(typeof payment?.asset === 'string' ? payment.asset : '');
  const caller = claims.caller_binding && typeof claims.caller_binding === 'object'
    ? claims.caller_binding
    : null;
  const payer = evmAddr(typeof caller?.payer_wallet === 'string' ? caller.payer_wallet : '');
  if (!txRef || !asset || !payer) return null;
  let authNonce = null;
  // Identity rows stay backward-compatible: do not copy payment.auth_nonce
  // from the signed holder receipt. A top-level claims.auth_nonce, when
  // present, is still accepted.
  const rawNonce = claims.auth_nonce ?? null;
  if (typeof rawNonce === 'string' && EVM_HASH.test(rawNonce)) authNonce = rawNonce.toLowerCase();
  return {
    chain_id: split.chainId,
    tx_ref: txRef,
    asset,
    payer,
    auth_nonce: authNonce,
  };
}

export function settlementFromReceipt(receipt) {
  const claims = signedReceiptClaims(receipt);
  if (!claims) {
    return { block_number: null, block_hash: null, tx_index: null, log_index: null };
  }
  const payment = claims.payment && typeof claims.payment === 'object' ? claims.payment : {};
  const settlement = claims.settlement && typeof claims.settlement === 'object' ? claims.settlement : {};
  return {
    block_number: asBlockNumber(settlement.block_number ?? settlement.blockNumber ?? payment.block_number ?? null),
    block_hash: evmHash(settlement.block_hash ?? settlement.blockHash ?? payment.block_hash ?? ''),
    tx_index: asIndex(settlement.tx_index ?? settlement.txIndex ?? payment.tx_index ?? null),
    log_index: asIndex(settlement.log_index ?? settlement.logIndex ?? payment.log_index ?? null),
  };
}

function asBlockNumber(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function asIndex(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return null;
}

function lagBlocksOk(value) {
  return value == null || (Number.isSafeInteger(value) && value >= 0);
}

export function evmStatePosition(blockNumber, blockHash) {
  const hash = evmHash(blockHash) || ZERO_EVM_HASH;
  const block = Number.isSafeInteger(blockNumber) && blockNumber >= 0 ? blockNumber : 0;
  return {
    form: 'evm_state',
    chain_id: BASE_CHAIN_ID,
    block_number: block,
    block_hash: hash,
  };
}

export function defaultFreshness(maxLagBlocks = null) {
  return {
    reference: 'settlement_position',
    max_lag_blocks: maxLagBlocks == null ? null : maxLagBlocks,
    max_lag_slots: null,
    max_age_seconds: null,
  };
}

export function evidenceDigest(parts) {
  return sha256Hex(jcsCanonicalize(parts));
}

function reasonOk(verdict, reason) {
  if (verdict === 'holds') return reason === null;
  if (typeof reason !== 'string' || reason.length === 0) return false;
  if (verdict === 'fails') return FAIL_SET.has(reason);
  if (verdict === 'unverified') return UNVERIFIED_SET.has(reason);
  return false;
}

function paymentKeyOk(key) {
  if (!key || typeof key !== 'object' || Array.isArray(key)) return false;
  const keys = Object.keys(key).sort();
  if (keys.join(',') !== 'asset,auth_nonce,chain_id,payer,tx_ref') return false;
  for (const field of ['chain_id', 'tx_ref', 'asset', 'payer']) {
    if (typeof key[field] !== 'string' || key[field].length === 0) return false;
  }
  if (key.auth_nonce !== null && (typeof key.auth_nonce !== 'string' || !EVM_HASH.test(key.auth_nonce))) {
    return false;
  }
  return true;
}

function sourceOk(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  if (Object.keys(source).sort().join(',') !== 'id,impl,kind') return false;
  if (typeof source.kind !== 'string' || !SOURCE_KIND.test(source.kind)) return false;
  if (typeof source.id !== 'string' || source.id.length === 0) return false;
  if (source.impl !== null && (typeof source.impl !== 'string' || !/^0x[0-9a-f]{40}$/.test(source.impl))) {
    return false;
  }
  return true;
}

function subjectOk(subject) {
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) return false;
  if (Object.keys(subject).sort().join(',') !== 'id,kind,payer_link') return false;
  if (subject.kind !== 'wallet' && subject.kind !== 'agent_id' && subject.kind !== 'registration') return false;
  if (typeof subject.id !== 'string' || subject.id.length === 0) return false;
  const link = subject.payer_link;
  if (!link || typeof link !== 'object' || Array.isArray(link)) return false;
  if (Object.keys(link).sort().join(',') !== 'method,resolved_payer') return false;
  if (typeof link.method !== 'string' || link.method.length === 0) return false;
  if (typeof link.resolved_payer !== 'string' || link.resolved_payer.length === 0) return false;
  return true;
}

function readPositionOk(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.form === 'evm_state') {
    return Object.keys(value).sort().join(',') === 'block_hash,block_number,chain_id,form'
      && value.chain_id === BASE_CHAIN_ID
      && Number.isSafeInteger(value.block_number) && value.block_number >= 0
      && typeof value.block_hash === 'string' && /^0x[0-9a-f]{64}$/.test(value.block_hash);
  }
  if (value.form === 'evm_event') {
    return Object.keys(value).sort().join(',') === 'block_hash,block_number,chain_id,form,log_index,tx_hash,tx_index'
      && value.chain_id === BASE_CHAIN_ID
      && Number.isSafeInteger(value.block_number) && value.block_number >= 0
      && typeof value.block_hash === 'string' && /^0x[0-9a-f]{64}$/.test(value.block_hash)
      && Number.isSafeInteger(value.tx_index) && value.tx_index >= 0
      && Number.isSafeInteger(value.log_index) && value.log_index >= 0
      && typeof value.tx_hash === 'string' && /^0x[0-9a-f]{64}$/.test(value.tx_hash);
  }
  return false;
}

/**
 * Unsigned row body. `row_hash` and `signature` are added by sealIdentityRow.
 */
export function buildIdentityRowBody(input) {
  if (!input || typeof input !== 'object') return null;
  const rowId = typeof input.row_id === 'string' && ROW_ID.test(input.row_id) ? input.row_id : newRowId();
  const issuedAt = utcSecond(input.issued_at) ? input.issued_at : utcSecondNow(input.nowMs);
  const receiptHash = hex64(input.receipt_hash);
  const policyHash = hex64(input.policy_hash);
  if (!receiptHash || !policyHash) return null;
  if (!paymentKeyOk(input.payment_key)) return null;
  if (!sourceOk(input.source)) return null;
  if (!subjectOk(input.subject)) return null;
  if (!readPositionOk(input.read_position)) return null;
  if (input.verdict !== 'holds' && input.verdict !== 'fails' && input.verdict !== 'unverified') return null;
  if (input.verdict === 'holds' && input.reason != null) return null;
  if (!reasonOk(input.verdict, input.reason ?? null)) return null;
  const freshness = input.freshness && typeof input.freshness === 'object'
    ? input.freshness
    : defaultFreshness();
  if (freshness.reference !== 'settlement_position') return null;
  if (!lagBlocksOk(freshness.max_lag_blocks)) return null;
  const authNonce = input.payment_key.auth_nonce == null
    ? null
    : String(input.payment_key.auth_nonce).toLowerCase();
  const evidence = input.evidence;
  if (!evidence || typeof evidence !== 'object') return null;
  if (!['onchain_event', 'onchain_state', 'issuer_observed'].includes(evidence.class)) return null;
  if (typeof evidence.digest !== 'string' || !HEX64.test(evidence.digest)) return null;
  if (evidence.raw_ref !== null && typeof evidence.raw_ref !== 'string') return null;
  const supersedes = input.supersedes_row_id == null ? null : input.supersedes_row_id;
  if (supersedes !== null && (typeof supersedes !== 'string' || !ROW_ID.test(supersedes))) return null;
  return {
    schema: IDENTITY_ROW_SCHEMA,
    row_version: 1,
    row_id: rowId,
    canon: IDENTITY_ROW_CANON,
    issued_at: issuedAt,
    receipt_hash: receiptHash,
    payment_key: {
      chain_id: input.payment_key.chain_id,
      tx_ref: input.payment_key.tx_ref,
      asset: input.payment_key.asset,
      payer: input.payment_key.payer,
      auth_nonce: authNonce,
    },
    source: {
      kind: input.source.kind,
      id: input.source.id,
      impl: input.source.impl,
    },
    subject: {
      kind: input.subject.kind,
      id: input.subject.id,
      payer_link: {
        method: input.subject.payer_link.method,
        resolved_payer: input.subject.payer_link.resolved_payer,
      },
    },
    read_position: { ...input.read_position },
    verdict: input.verdict,
    reason: input.verdict === 'holds' ? null : input.reason,
    freshness: {
      reference: 'settlement_position',
      max_lag_blocks: freshness.max_lag_blocks == null ? null : freshness.max_lag_blocks,
      max_lag_slots: null,
      max_age_seconds: null,
    },
    policy_hash: policyHash,
    evidence: {
      class: evidence.class,
      digest: evidence.digest,
      raw_ref: evidence.raw_ref,
    },
    supersedes_row_id: supersedes,
  };
}

export function identityRowSigningBytes(body) {
  const copy = {};
  for (const key of Object.keys(body)) {
    if (key !== 'row_hash' && key !== 'signature') copy[key] = body[key];
  }
  return jcsCanonicalize(copy);
}

export async function sealIdentityRow(body, opts = {}) {
  if (!body || typeof body !== 'object') return null;
  let canonical;
  try {
    canonical = identityRowSigningBytes(body);
  } catch {
    return null;
  }
  const rowHash = sha256Hex(canonical);
  const sign = typeof opts.sign === 'function' ? opts.sign : defaultSign;
  let signed;
  try {
    signed = await sign(canonical, { typ: IDENTITY_ROW_JWS_TYP });
  } catch {
    return null;
  }
  if (!signed || typeof signed.jws !== 'string' || typeof signed.kid !== 'string') return null;
  return {
    ...body,
    row_hash: rowHash,
    signature: { alg: 'ES256', kid: signed.kid, jws: signed.jws },
  };
}

async function defaultSign(canonical) {
  return signJwsAsync({}, {
    typ: IDENTITY_ROW_JWS_TYP,
    payloadUtf8: canonical,
  });
}

export async function buildAndSealIdentityRow(input, opts = {}) {
  const body = buildIdentityRowBody(input);
  if (!body) return null;
  return sealIdentityRow(body, opts);
}
