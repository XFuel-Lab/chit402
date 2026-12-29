/**
 * Identity rows (`x402.identity_row.v1`) and principal policies
 * (`chit402.identity_policy.v1`).
 *
 * A row is one source's check of one receipt. The receipt file is not
 * rewritten. The join key is the log leaf `receiptLeafHash(task_id, row_hash)`,
 * recomputed from a verified signature. An unsigned `row_hash` or an unsigned
 * served leaf is only a cross-check. Rows are checked only when the caller
 * passes them in. A receipt with no rows keeps the verdict it had before.
 */
import { createHash } from 'node:crypto';
import { verifyMerkleInclusion, type InclusionStep } from './anchor-witness.js';
import { receiptLeafHash } from './eip712.js';
import { historyRowMatchesKid, issuerKeyWindow, type IssuerHistoryDocument } from './issuer-history.js';
import { jcsCanonicalize } from './jcs.js';
import {
  ISSUER_JWS_TYP,
  isEs256PublicJwk,
  jwkThumbprint,
  verifyIssuerJws,
  type Es256Jwk,
} from './jws.js';
import {
  parsePublicAttestation,
  verifyPublicAttestationTrust,
  type PublicReceiptClaims,
} from './public-attestation.js';
import { hasLoneSurrogate, prepareExternalText } from './v13/json-keys.js';
import { isSolanaSignature } from './solana-signature.js';

const ROW_SCHEMA = 'x402.identity_row.v1';
const POLICY_SCHEMA = 'chit402.identity_policy.v1';
const BUNDLE_SCHEMA = 'x402.identity_bundle.v1';
const CANON = 'chit402-jcs-v1';
const MAX_ROWS = 64;
const MAX_ROW_BYTES = 32 * 1024;
const MAX_ROWS_FILE = 2 * 1024 * 1024;
const MAX_POLICY_FILE = 128 * 1024;
const MAX_CHAIN = 16;
const ROW_ID = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const HEX64 = /^[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const EVM_HASH = /^0x[0-9a-fA-F]{64}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const SOURCE_KIND = /^[a-z][a-z0-9_]*$/;
const UTC_SECOND = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

const FAIL_REASONS = new Set([
  'revoked_before_settlement',
  'subject_mismatch',
  'scope_exceeded',
  'mandate_expired',
  'registration_absent',
  'invalid_provider_signature',
]);
const UNVERIFIED_REASONS = new Set([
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

const ROW_KEYS = [
  'canon', 'evidence', 'freshness', 'issued_at', 'payment_key', 'policy_hash',
  'read_position', 'reason', 'receipt_hash', 'row_hash', 'row_id', 'row_version',
  'schema', 'signature', 'source', 'subject', 'supersedes_row_id', 'verdict',
];
const POLICY_KEYS = [
  'canon', 'combination_rule', 'effective_position', 'issued_at', 'optional_sources',
  'policy_hash', 'policy_version', 'principal_signature', 'reject_unknown_rows',
  'require_chain_recompute', 'required_sources', 'schema', 'trusted_row_kids',
];

const COMBINERS = new Set(['all_required', 'strictest_stands', 'any_holds_no_fail']);

export interface IdentitySourceReport {
  kind: string;
  id: string;
  effective: 'holds' | 'fails' | 'unverified';
  reason: string | null;
}

export interface IdentityReport {
  mode: 'informational' | 'enforced';
  assurance: 'issuer_observed' | 'chain_recomputed' | 'not_checked';
  not_checked_rows: number;
  receipt_join: 'recomputed' | 'unavailable';
  result: 'holds' | 'fails' | 'unverified' | 'invalid' | 'not_checked';
  reason: string | null;
  exit_code: 0 | 1 | 2;
  policy_signed?: boolean;
  sources?: IdentitySourceReport[];
  /** Payment verdict before identity changed the exit code. */
  payment_result?: 'verified' | 'verified_public' | 'invalid' | 'could_not_check';
}

export interface SettlementPosition {
  chain_id?: string;
  block_number: number;
  block_hash: string;
  tx_index: number | null;
  log_index: number | null;
  slot?: number | null;
  instruction_index?: number | null;
  /**
   * UTC time of the settlement. `max_age_seconds` compares this with
   * `read_position.observed_at`. It is not the row `issued_at`.
   */
  observed_at?: string | null;
}

export type SettledPayer =
  | { status: 'ok'; payer: string }
  | { status: 'mismatch'; payer: string }
  | { status: 'timeout' }
  | { status: 'down' }
  | { status: 'disagreement' }
  | { status: 'unavailable' };

export interface IdentityEvaluationInput {
  rowsText?: string | null;
  policyText?: string | null;
  /** Already-parsed rows. Ignored when `rowsText` is set. */
  rows?: unknown[] | null;
  policy?: unknown | null;
  receipt?: unknown | null;
  history?: IssuerHistoryDocument | null;
  jwks?: { keys?: Es256Jwk[] } | null;
  offline?: boolean;
  settlement?: SettlementPosition | null;
  settledPayer?: SettledPayer | null;
  /** Carried EIP-3009 nonce, when a signed proof supplied it. */
  authNonce?: string | null;
}

interface Trust {
  history: IssuerHistoryDocument | null;
  jwks: { keys?: Es256Jwk[] } | null;
}

interface RowObject {
  [key: string]: unknown;
  schema: string;
  row_version: number;
  row_id: string;
  canon: string;
  issued_at: string;
  receipt_hash: string;
  payment_key: Record<string, unknown>;
  source: Record<string, unknown>;
  subject: Record<string, unknown>;
  read_position: Record<string, unknown>;
  verdict: 'holds' | 'fails' | 'unverified';
  reason: string | null;
  freshness: Record<string, unknown>;
  policy_hash: string;
  evidence: Record<string, unknown>;
  supersedes_row_id: string | null;
  row_hash: string;
  signature: { alg: string; kid: string; jws: string };
}

interface LiveRow {
  row: RowObject;
  kid: string;
  verdict: 'holds' | 'fails' | 'unverified';
  reason: string | null;
}

interface PolicyObject {
  combination_rule: string;
  reject_unknown_rows: boolean;
  require_chain_recompute: boolean;
  trusted_row_kids: string[];
  required_sources: SourceSpec[];
  optional_sources: SourceSpec[];
  policy_hash: string;
  issued_at: string;
}

interface SourceSpec {
  kind: string;
  id: string;
  max_lag_blocks: number | null;
  max_lag_slots: number | null;
  max_age_seconds: number | null;
}

interface DerivedPayment {
  chainId: string | null;
  txRef: string | null;
  asset: string | null;
  payer: string | null;
  solana: boolean;
  /** Why payer could not be read. Null when payer is checkable or simply absent. */
  payerGap: 'payment_key_not_checkable' | 'source_timeout' | 'source_down' | 'rpc_disagreement' | null;
}

type Hard = { hard: true; reason: string };
type Join =
  | { hard: true; reason: string }
  | {
    hard: false;
    leaf: string | null;
    taskId: string | null;
    payment: DerivedPayment | null;
    issuedAtMs: number | null;
  };

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function sameKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const got = Object.keys(value).sort();
  const want = [...keys].sort();
  return got.length === want.length && got.every((key, i) => key === want[i]);
}

function subsetKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const keys = Object.keys(value);
  if (required.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) return false;
  return keys.every((key) => required.includes(key) || optional.includes(key));
}

function walkStrings(value: unknown, visit: (text: string) => void): void {
  if (typeof value === 'string') {
    visit(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkStrings(item, visit);
    return;
  }
  if (plain(value)) {
    for (const key of Object.keys(value)) {
      visit(key);
      walkStrings(value[key], visit);
    }
  }
}

function hasSurrogate(value: unknown): boolean {
  let found = false;
  walkStrings(value, (text) => {
    if (hasLoneSurrogate(text)) found = true;
  });
  return found;
}

/** RFC 3339 UTC to the second, with the same instant when parsed back. */
export function utcSecond(value: unknown): boolean {
  if (typeof value !== 'string' || !UTC_SECOND.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const back = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`;
  return back === value;
}

function safeInt(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function hex64(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const hex = value.replace(/^0x/i, '').toLowerCase();
  return HEX64.test(hex) ? hex : null;
}

function signingBytes(value: Record<string, unknown>, drop: readonly string[]): string {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!drop.includes(key)) copy[key] = value[key];
  }
  return jcsCanonicalize(copy);
}

function headerObject(jws: string): Record<string, unknown> | null {
  const part = jws.split('.')[0];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    return plain(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function payloadBuffer(jws: string): Buffer | null {
  const part = jws.split('.')[1];
  if (!part) return null;
  const buf = Buffer.from(part, 'base64url');
  if (buf.toString('base64url') !== part) return null;
  return buf;
}

/** Identity row and policy headers refuse URL and embedded key hints. */
function forbiddenIdentityHeader(header: Record<string, unknown>): boolean {
  return header.jku !== undefined || header.x5u !== undefined || header.jwk !== undefined
    || header.crit !== undefined || header.b64 !== undefined;
}

function report(
  mode: IdentityReport['mode'],
  result: IdentityReport['result'],
  reason: string | null,
  extra: Partial<IdentityReport> = {},
): IdentityReport {
  let exit_code: 0 | 1 | 2 = 0;
  if (result === 'invalid') exit_code = 1;
  else if (mode === 'enforced' && result === 'fails') exit_code = 1;
  else if (mode === 'enforced' && result === 'unverified') exit_code = 2;
  return {
    ...extra,
    mode,
    result,
    reason,
    exit_code,
    assurance: extra.assurance ?? (result === 'not_checked' ? 'not_checked' : 'issuer_observed'),
    not_checked_rows: extra.not_checked_rows ?? 0,
    receipt_join: extra.receipt_join ?? 'unavailable',
  };
}

function textDefect(text: string): string | null {
  const prepared = prepareExternalText(text);
  if (prepared.utf8Replaced) return 'invalid_row_schema';
  if (prepared.scan.duplicate) return 'duplicate_json_key';
  if (prepared.scan.loneSurrogate) return 'lone_surrogate';
  if (prepared.scan.unscannable) return 'identity_input_limit_exceeded';
  return null;
}

function findJwk(kid: string, trust: Trust): Es256Jwk | null {
  const entries = trust.history?.entries || [];
  for (const entry of entries) {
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

/**
 * A retired key stays valid inside its not_before..not_after window.
 * Exit 1 only when the key is unknown, outside that window, or already revoked.
 */
function trustKid(
  kid: string,
  at: unknown,
  trust: Trust,
  allow: readonly string[] | null,
): { ok: true; jwk: Es256Jwk } | { ok: false; reason: string } {
  const jwk = findJwk(kid, trust);
  if (trust.history) {
    const window = issuerKeyWindow(trust.history, kid, at);
    if (window.reason !== 'kid_not_in_history') {
      if (!window.ok) return { ok: false, reason: window.reason || 'kid_not_in_history' };
      if (!jwk) return { ok: false, reason: 'kid_not_in_history' };
      if (retiredOpenEnded(trust.history, kid)) return { ok: false, reason: 'issued_after_not_after' };
      if (allow && !allow.includes(kid)) return { ok: false, reason: 'kid_not_in_history' };
      return { ok: true, jwk };
    }
  }
  if (allow && allow.includes(kid) && jwk) return { ok: true, jwk };
  return { ok: false, reason: 'kid_not_in_history' };
}

/** A retired key with no not_after is not trusted. An active key may leave not_after open. */
function retiredOpenEnded(history: IssuerHistoryDocument, kid: string): boolean {
  const matches = (history.entries || []).filter((row) => historyRowMatchesKid(row, kid));
  if (!matches.some((row) => row.status === 'retired')) return false;
  return !matches.some((row) => row.not_after != null && row.not_after !== '');
}

function verifyEs256(
  jws: string,
  jwk: Es256Jwk,
  typ: readonly string[],
  canonical: string | null,
): { ok: true } | { ok: false; reason: string } {
  const header = headerObject(jws);
  if (!header) return { ok: false, reason: 'signature_invalid' };
  if (forbiddenIdentityHeader(header)) return { ok: false, reason: 'unsupported_header' };
  if (header.alg !== 'ES256') return { ok: false, reason: 'unsupported_alg' };
  const verified = verifyIssuerJws(jws, jwk, { expectTyp: typ });
  if (!verified.valid) return { ok: false, reason: verified.reason || 'signature_invalid' };
  if (canonical != null) {
    const payload = payloadBuffer(jws);
    if (!payload || !payload.equals(Buffer.from(canonical, 'utf8'))) return { ok: false, reason: 'payload_not_canonical' };
    const defect = textDefect(payload.toString('utf8'));
    if (defect) return { ok: false, reason: defect };
  }
  return { ok: true };
}

const CHAIN_PREFIXES: ReadonlyArray<readonly [string, string, boolean]> = [
  ['eip155:84532:', 'eip155:84532', false],
  ['eip155:8453:', 'eip155:8453', false],
  ['eip155:5042002:', 'eip155:5042002', false],
  ['eip155:5042:', 'eip155:5042', false],
  ['base-sepolia:', 'eip155:84532', false],
  ['base:', 'eip155:8453', false],
  ['solana-devnet:', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', true],
  ['solana:', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', true],
  ['arc-testnet:', 'eip155:5042002', false],
  ['arc:', 'eip155:5042', false],
];

function splitRef(ref: string): { chainId: string; tx: string; solana: boolean } | null {
  for (const [prefix, chainId, solana] of CHAIN_PREFIXES) {
    if (ref.startsWith(prefix)) return { chainId, tx: ref.slice(prefix.length), solana };
  }
  return null;
}

function evmAddr(value: string): string | null {
  return EVM_ADDR.test(value) ? value.toLowerCase() : null;
}

function evmHash(value: string): string | null {
  return EVM_HASH.test(value) ? value.toLowerCase() : null;
}

function solanaWord(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && BASE58.test(value);
}

function paymentFromClaims(claims: Record<string, unknown>, payer: string | null): DerivedPayment {
  const payment = plain(claims.payment) ? claims.payment : null;
  const ref = typeof payment?.ref === 'string' ? payment.ref : null;
  const split = ref ? splitRef(ref) : null;
  const rawAsset = typeof payment?.asset === 'string' ? payment.asset : null;
  let asset: string | null = null;
  let txRef: string | null = null;
  if (split && !split.solana) {
    txRef = evmHash(split.tx.startsWith('0x') || split.tx.startsWith('0X') ? split.tx : `0x${split.tx}`);
    asset = rawAsset ? evmAddr(rawAsset) : null;
  } else if (split && split.solana) {
    txRef = isSolanaSignature(split.tx) ? split.tx : null;
    asset = rawAsset && solanaWord(rawAsset, 32, 44) ? rawAsset : null;
  }
  let payerNorm: string | null = null;
  if (payer && split && !split.solana) payerNorm = evmAddr(payer);
  else if (payer && split?.solana && solanaWord(payer, 32, 44)) payerNorm = payer;
  return {
    chainId: split?.chainId ?? null,
    txRef,
    asset,
    payer: payerNorm,
    solana: split?.solana ?? false,
    payerGap: payerNorm ? null : 'payment_key_not_checkable',
  };
}

function readPaymentJws(receipt: Record<string, unknown>, trust: Trust): Join | { claims: Record<string, unknown>; issuedAtMs: number | null } {
  const sig = plain(receipt.issuer_signature) ? receipt.issuer_signature : null;
  const jws = typeof sig?.jws === 'string' ? sig.jws : null;
  if (!jws) return { hard: false, leaf: null, taskId: null, payment: null, issuedAtMs: null };
  const header = headerObject(jws);
  if (!header) return { hard: true, reason: 'signature_invalid' };
  if (header.alg !== 'ES256') return { hard: true, reason: 'signature_invalid' };
  const kid = typeof header.kid === 'string' ? header.kid : '';
  const jwk = findJwk(kid, trust);
  if (!jwk) return { hard: true, reason: 'kid_not_in_history' };
  const verified = verifyIssuerJws(jws, jwk, { expectTyp: ISSUER_JWS_TYP.receipt });
  if (!verified.valid || !verified.payload) {
    if (verified.reason === 'typ_mismatch') return { hard: true, reason: 'typ_mismatch' };
    return { hard: true, reason: verified.reason || 'signature_invalid' };
  }
  const claims = verified.payload;
  const iat = typeof claims.iat === 'number' && Number.isFinite(claims.iat) ? claims.iat : null;
  const issuedAt = typeof claims.issued_at === 'string' ? claims.issued_at : iat;
  const window = trustKid(kid, issuedAt, trust, null);
  if (!window.ok) return { hard: true, reason: window.reason || 'signature_invalid' };
  if (typeof claims.task_id !== 'string' || claims.task_id === '') {
    return { hard: false, leaf: null, taskId: null, payment: null, issuedAtMs: null };
  }
  return { claims, issuedAtMs: iat == null ? null : (iat > 1e12 ? iat : iat * 1000) };
}

function attestationLeaf(receipt: Record<string, unknown>, trust: Trust): { leaf: string; claims: PublicReceiptClaims } | Hard | null {
  if (!Object.prototype.hasOwnProperty.call(receipt, 'public_attestation') || receipt.public_attestation == null) return null;
  const att = receipt.public_attestation;
  if (!plain(att) || typeof att.jws !== 'string') return { hard: true, reason: 'signature_invalid' };
  const header = headerObject(att.jws);
  if (!header || header.alg !== 'ES256') return { hard: true, reason: 'signature_invalid' };
  const parsed = parsePublicAttestation(att.jws);
  if (!parsed.ok || !parsed.claims) return { hard: true, reason: parsed.reason || 'invalid_jws' };
  if (!trust.history) return { hard: true, reason: 'kid_not_in_history' };
  const trustResult = verifyPublicAttestationTrust(parsed, trust.history);
  if (!trustResult.ok) return { hard: true, reason: trustResult.reason || 'signature_invalid' };
  return { leaf: parsed.claims.log.leaf_hash.toLowerCase(), claims: parsed.claims };
}

function bookChain(receipt: Record<string, unknown>, trust: Trust, issuedAt: number | null):
  | { status: 'absent' }
  | { status: 'verified'; taskId: string; rowHash: string }
  | Hard {
  if (!Object.prototype.hasOwnProperty.call(receipt, 'book_chain') || receipt.book_chain == null) {
    return { status: 'absent' };
  }
  const book = receipt.book_chain;
  if (!plain(book) || !plain(book.issuer_signature)) return { hard: true, reason: 'signature_invalid' };
  const sig = book.issuer_signature;
  const alg = typeof sig.alg === 'string' ? sig.alg : null;
  if (alg && alg !== 'ES256') return { hard: true, reason: 'signature_invalid' };
  const jws = typeof sig.jws === 'string' ? sig.jws : '';
  if (!jws) return { hard: true, reason: 'signature_invalid' };
  const header = headerObject(jws);
  if (!header || header.alg !== 'ES256') return { hard: true, reason: 'signature_invalid' };
  const kid = typeof header.kid === 'string' ? header.kid : '';
  const jwk = findJwk(kid, trust);
  if (!jwk) return { hard: true, reason: 'kid_not_in_history' };
  const verified = verifyIssuerJws(jws, jwk, { expectTyp: ISSUER_JWS_TYP.bookSeq });
  if (!verified.valid || !verified.payload) {
    return { hard: true, reason: verified.reason === 'typ_mismatch' ? 'typ_mismatch' : (verified.reason || 'signature_invalid') };
  }
  if (trust.history) {
    if (issuedAt == null) return { hard: true, reason: 'issued_at_missing' };
    const window = issuerKeyWindow(trust.history, kid, issuedAt);
    if (!window.ok) return { hard: true, reason: window.reason || 'signature_invalid' };
  }
  const taskId = verified.payload.task_id;
  const rowHash = verified.payload.row_hash;
  if (typeof taskId !== 'string' || typeof rowHash !== 'string' || !HEX64.test(rowHash)) {
    return { hard: true, reason: 'identity_row_binding_mismatch' };
  }
  const outer = book.row_hash;
  if (typeof outer === 'string' && outer !== rowHash) return { hard: true, reason: 'identity_row_binding_mismatch' };
  return { status: 'verified', taskId, rowHash };
}

export function inclusionLeaf(receipt: Record<string, unknown>, trust: Trust, attestedIndex: number | null): string | null | Hard {
  const inclusion = plain(receipt.inclusion) ? receipt.inclusion : null;
  if (!inclusion) return null;
  const head = inclusion.signed_head;
  if (head == null) return null;
  if (!plain(head)) return { hard: true, reason: 'signature_invalid' };
  const jws = typeof head.issuer_signature === 'object' && head.issuer_signature && typeof (head.issuer_signature as { jws?: unknown }).jws === 'string'
    ? (head.issuer_signature as { jws: string }).jws
    : (typeof head.signature === 'string' ? head.signature : null);
  if (!jws) return { hard: true, reason: 'signature_invalid' };
  const header = headerObject(jws);
  if (!header || header.alg !== 'ES256') return { hard: true, reason: 'signature_invalid' };
  const kid = typeof header.kid === 'string' ? header.kid : '';
  const jwk = findJwk(kid, trust);
  if (!jwk) return { hard: true, reason: 'kid_not_in_history' };
  const verified = verifyIssuerJws(jws, jwk, { expectTyp: ISSUER_JWS_TYP.treeHead });
  if (!verified.valid || !verified.payload) {
    return { hard: true, reason: verified.reason === 'typ_mismatch' ? 'typ_mismatch' : (verified.reason || 'signature_invalid') };
  }
  const headAt = headPublishedAt(verified.payload);
  if (headAt == null) return { hard: true, reason: 'issued_at_missing' };
  if (trust.history) {
    const window = issuerKeyWindow(trust.history, kid, headAt);
    if (!window.ok) return { hard: true, reason: window.reason || 'signature_invalid' };
  }
  const root = hex64(verified.payload.root);
  const size = safeInt(verified.payload.tree_size) ? verified.payload.tree_size as number
    : (safeInt(verified.payload.size) ? verified.payload.size as number : null);
  // A public shell omits `inclusion.leaf_index`. The signed index is
  // `public_attestation` `log.leaf_index`. A listed index that is not an
  // integer, or that disagrees with the attestation, is a binding failure.
  // A verified head with no index from either place is not a leaf source.
  let listed: number | null = null;
  if (Object.prototype.hasOwnProperty.call(inclusion, 'leaf_index') && inclusion.leaf_index != null) {
    if (!safeInt(inclusion.leaf_index)) return { hard: true, reason: 'identity_row_binding_mismatch' };
    listed = inclusion.leaf_index;
  }
  if (listed != null && attestedIndex != null && listed !== attestedIndex) {
    return { hard: true, reason: 'identity_row_binding_mismatch' };
  }
  const index = listed ?? attestedIndex;
  const leaf = hex64(inclusion.leaf) || hex64(inclusion.leaf_hash);
  if (!root || size == null || !leaf || !Array.isArray(inclusion.proof)) {
    return { hard: true, reason: 'identity_row_binding_mismatch' };
  }
  if (index == null) return null;
  const included = verifyMerkleInclusion(Buffer.from(leaf, 'hex'), index, size, root, inclusion.proof as InclusionStep[]);
  if (!included) return { hard: true, reason: 'identity_row_binding_mismatch' };
  return leaf;
}

/** Real tree heads carry `published_at`. `issued_at` and `iat` are accepted too. */
function headPublishedAt(payload: Record<string, unknown>): string | number | null {
  if (typeof payload.published_at === 'string' && payload.published_at.length > 0) return payload.published_at;
  if (typeof payload.issued_at === 'string' && payload.issued_at.length > 0) return payload.issued_at;
  if (typeof payload.iat === 'number' && Number.isFinite(payload.iat)) return payload.iat;
  return null;
}

function presentHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value;
}

export function deriveJoin(receipt: unknown, trust: Trust, settled: SettledPayer | null, offline: boolean): Join {
  if (!plain(receipt)) return { hard: false, leaf: null, taskId: null, payment: null, issuedAtMs: null };
  const payment = readPaymentJws(receipt, trust);
  if ('hard' in payment && payment.hard) return payment;
  const attested = attestationLeaf(receipt, trust);
  if (attested && 'hard' in attested) return attested;

  let taskId: string | null = null;
  let issuedAtMs: number | null = null;
  let derived: DerivedPayment | null = null;
  if ('claims' in payment) {
    taskId = String(payment.claims.task_id);
    issuedAtMs = payment.issuedAtMs;
    const caller = plain(payment.claims.caller_binding) ? payment.claims.caller_binding : null;
    const payer = typeof caller?.payer_wallet === 'string' ? caller.payer_wallet : null;
    derived = paymentFromClaims(payment.claims, payer);
  }
  if (attested && !('hard' in attested)) {
    if (taskId && taskId !== attested.claims.task_id) return { hard: true, reason: 'identity_row_binding_mismatch' };
    taskId = taskId || attested.claims.task_id;
    if (!derived) {
      derived = paymentFromClaims(attested.claims as unknown as Record<string, unknown>, null);
      derived.payer = null;
      derived.payerGap = 'payment_key_not_checkable';
    }
    if (issuedAtMs == null) {
      const parsed = Date.parse(attested.claims.issued_at);
      issuedAtMs = Number.isFinite(parsed) ? parsed : null;
    }
  }
  if (typeof receipt.task_id === 'string' && taskId && receipt.task_id !== taskId) {
    return { hard: true, reason: 'identity_row_binding_mismatch' };
  }
  if (derived && settled) {
    if (!derived.payer && (settled.status === 'timeout' || settled.status === 'down' || settled.status === 'disagreement' || settled.status === 'unavailable')) {
      derived.payerGap = settled.status === 'timeout' ? 'source_timeout'
        : settled.status === 'down' ? 'source_down'
          : settled.status === 'disagreement' ? 'rpc_disagreement'
            : 'payment_key_not_checkable';
    } else if (derived.payer && settled.status === 'mismatch') {
      const left = derived.solana ? derived.payer : derived.payer.toLowerCase();
      const right = derived.solana ? settled.payer : settled.payer.toLowerCase();
      if (left !== right) return { hard: true, reason: 'identity_row_binding_mismatch' };
    } else if (!derived.payer && settled.status === 'ok') {
      const norm = derived.solana
        ? (solanaWord(settled.payer, 32, 44) ? settled.payer : null)
        : evmAddr(settled.payer);
      derived.payer = norm;
      derived.payerGap = norm ? null : 'payment_key_not_checkable';
    } else if (!derived.payer && offline) {
      derived.payerGap = 'payment_key_not_checkable';
    }
  } else if (derived && !derived.payer) {
    derived.payerGap = offline ? 'payment_key_not_checkable' : (derived.payerGap || 'payment_key_not_checkable');
  }

  const book = bookChain(receipt, trust, issuedAtMs);
  if ('hard' in book) return book;
  const attestedIndex = attested && !('hard' in attested) && safeInt(attested.claims.log.leaf_index)
    ? attested.claims.log.leaf_index
    : null;
  const included = inclusionLeaf(receipt, trust, attestedIndex);
  if (included && typeof included === 'object' && 'hard' in included) return included;

  const leaves: string[] = [];
  let bookRow: string | null = null;
  if (book.status === 'verified') {
    if (taskId && book.taskId !== taskId) return { hard: true, reason: 'identity_row_binding_mismatch' };
    if (!taskId && typeof receipt.task_id === 'string' && receipt.task_id !== book.taskId) {
      return { hard: true, reason: 'identity_row_binding_mismatch' };
    }
    taskId = taskId || book.taskId;
    bookRow = book.rowHash;
    leaves.push(receiptLeafHash(taskId, book.rowHash));
  }
  if (typeof included === 'string') leaves.push(included);
  if (attested && !('hard' in attested)) leaves.push(attested.leaf);

  const unsignedLeaves: string[] = [];
  const inclusion = plain(receipt.inclusion) ? receipt.inclusion : null;
  if (inclusion) {
    const consider = (value: unknown): Hard | null => {
      if (presentHex(value) === undefined) return null;
      const leaf = hex64(value);
      if (!leaf) return { hard: true, reason: 'identity_row_binding_mismatch' };
      if (typeof included === 'string' && leaf === included) return null;
      unsignedLeaves.push(leaf);
      return null;
    };
    const leafCopy = consider(inclusion.leaf);
    if (leafCopy) return leafCopy;
    const hashCopy = consider(inclusion.leaf_hash);
    if (hashCopy) return hashCopy;
  }
  const unsignedRows: string[] = [];
  if (typeof receipt.row_hash === 'string') unsignedRows.push(receipt.row_hash);
  if (book.status !== 'verified' && plain(receipt.book_chain) && typeof receipt.book_chain.row_hash === 'string') {
    unsignedRows.push(receipt.book_chain.row_hash);
  }

  if (leaves.length === 0) {
    if (unsignedLeaves.length > 1 && unsignedLeaves.some((leaf) => leaf !== unsignedLeaves[0])) {
      return { hard: true, reason: 'identity_row_binding_mismatch' };
    }
    if (taskId) {
      const rowLeaves = unsignedRows.map((row) => receiptLeafHash(taskId, row));
      const all = [...unsignedLeaves, ...rowLeaves];
      if (all.length > 1 && all.some((leaf) => leaf !== all[0])) return { hard: true, reason: 'identity_row_binding_mismatch' };
    }
    return { hard: false, leaf: null, taskId, payment: derived, issuedAtMs };
  }
  const expected = bookRow && taskId ? receiptLeafHash(taskId, bookRow) : leaves[0];
  if (leaves.some((leaf) => leaf !== expected)) return { hard: true, reason: 'identity_row_binding_mismatch' };
  if (unsignedLeaves.some((leaf) => leaf !== expected)) return { hard: true, reason: 'identity_row_binding_mismatch' };
  if (taskId && unsignedRows.some((row) => receiptLeafHash(taskId, row) !== expected)) {
    return { hard: true, reason: 'identity_row_binding_mismatch' };
  }
  return { hard: false, leaf: expected, taskId, payment: derived, issuedAtMs };
}

function readPosition(value: unknown): boolean {
  if (!plain(value) || typeof value.form !== 'string') return false;
  const hash0x = (v: unknown) => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v);
  const hex = (v: unknown) => typeof v === 'string' && HEX64.test(v);
  if (value.form === 'evm_event') {
    return sameKeys(value, ['form', 'chain_id', 'block_number', 'block_hash', 'tx_index', 'log_index', 'tx_hash'])
      && typeof value.chain_id === 'string' && /^eip155:[0-9]+$/.test(value.chain_id)
      && safeInt(value.block_number) && hash0x(value.block_hash)
      && safeInt(value.tx_index) && safeInt(value.log_index) && hash0x(value.tx_hash);
  }
  if (value.form === 'evm_state') {
    return sameKeys(value, ['form', 'chain_id', 'block_number', 'block_hash'])
      && typeof value.chain_id === 'string' && /^eip155:[0-9]+$/.test(value.chain_id)
      && safeInt(value.block_number) && hash0x(value.block_hash);
  }
  if (value.form === 'solana') {
    return sameKeys(value, ['form', 'cluster', 'slot', 'signature', 'block_hash', 'tx_index', 'instruction_index'])
      && typeof value.cluster === 'string' && value.cluster.startsWith('solana:')
      && safeInt(value.slot)
      && typeof value.signature === 'string' && isSolanaSignature(value.signature)
      && typeof value.block_hash === 'string' && solanaWord(value.block_hash, 32, 44)
      && (value.tx_index === null || safeInt(value.tx_index))
      && (value.instruction_index === null || safeInt(value.instruction_index));
  }
  if (value.form === 'anchored_offchain') {
    return sameKeys(value, ['form', 'anchor_chain_id', 'anchor_block_number', 'anchor_block_hash', 'anchor_tx_hash', 'log_root', 'leaf_hash', 'statement_hash'])
      && typeof value.anchor_chain_id === 'string'
      && safeInt(value.anchor_block_number) && hash0x(value.anchor_block_hash) && hash0x(value.anchor_tx_hash)
      && hex(value.log_root) && hex(value.leaf_hash) && hex(value.statement_hash);
  }
  if (value.form === 'observed_offchain') {
    return sameKeys(value, ['form', 'observer_id', 'observed_at', 'statement_hash'])
      && typeof value.observer_id === 'string' && value.observer_id.length > 0
      && utcSecond(value.observed_at) && hex(value.statement_hash);
  }
  return false;
}

function nullableInt(value: unknown): boolean {
  return value === null || safeInt(value);
}

function parseRow(value: unknown): { ok: true; row: RowObject } | { ok: false; reason: string } {
  if (!plain(value)) return { ok: false, reason: 'invalid_row_schema' };
  if (hasSurrogate(value)) return { ok: false, reason: 'lone_surrogate' };
  if (!sameKeys(value, ROW_KEYS)) return { ok: false, reason: 'invalid_row_schema' };
  if (value.schema !== ROW_SCHEMA || value.row_version !== 1 || value.canon !== CANON) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (typeof value.row_id !== 'string' || !ROW_ID.test(value.row_id)) return { ok: false, reason: 'invalid_row_schema' };
  if (!utcSecond(value.issued_at)) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.receipt_hash !== 'string' || !HEX64.test(value.receipt_hash)) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.row_hash !== 'string' || !HEX64.test(value.row_hash)) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.policy_hash !== 'string' || !HEX64.test(value.policy_hash)) return { ok: false, reason: 'invalid_row_schema' };
  if (!plain(value.payment_key) || !sameKeys(value.payment_key, ['chain_id', 'tx_ref', 'asset', 'payer', 'auth_nonce'])) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  for (const key of ['chain_id', 'tx_ref', 'asset', 'payer'] as const) {
    if (typeof value.payment_key[key] !== 'string' || (value.payment_key[key] as string).length === 0) {
      return { ok: false, reason: 'invalid_row_schema' };
    }
  }
  if (value.payment_key.auth_nonce !== null && (typeof value.payment_key.auth_nonce !== 'string' || !/^0x[0-9a-f]{64}$/.test(value.payment_key.auth_nonce))) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (!plain(value.source) || !sameKeys(value.source, ['kind', 'id', 'impl'])) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.source.kind !== 'string' || !SOURCE_KIND.test(value.source.kind)) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.source.id !== 'string' || value.source.id.length === 0) return { ok: false, reason: 'invalid_row_schema' };
  if (value.source.impl !== null && (typeof value.source.impl !== 'string' || !/^0x[0-9a-f]{40}$/.test(value.source.impl))) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (!plain(value.subject) || !sameKeys(value.subject, ['kind', 'id', 'payer_link'])) return { ok: false, reason: 'invalid_row_schema' };
  if (value.subject.kind !== 'wallet' && value.subject.kind !== 'agent_id' && value.subject.kind !== 'registration') {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (typeof value.subject.id !== 'string' || value.subject.id.length === 0) return { ok: false, reason: 'invalid_row_schema' };
  const link = value.subject.payer_link;
  if (!plain(link) || !sameKeys(link, ['method', 'resolved_payer'])) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof link.method !== 'string' || link.method.length === 0) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof link.resolved_payer !== 'string' || link.resolved_payer.length === 0) return { ok: false, reason: 'invalid_row_schema' };
  if (!readPosition(value.read_position)) return { ok: false, reason: 'invalid_row_schema' };
  if (value.verdict !== 'holds' && value.verdict !== 'fails' && value.verdict !== 'unverified') {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (value.verdict === 'holds') {
    if (value.reason !== null) return { ok: false, reason: 'invalid_row_schema' };
  } else if (typeof value.reason !== 'string' || value.reason.length === 0) {
    return { ok: false, reason: 'invalid_row_schema' };
  } else if (value.verdict === 'fails' && !FAIL_REASONS.has(value.reason)) {
    return { ok: false, reason: 'invalid_row_schema' };
  } else if (value.verdict === 'unverified' && !UNVERIFIED_REASONS.has(value.reason)) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (!plain(value.freshness) || !sameKeys(value.freshness, ['reference', 'max_lag_blocks', 'max_lag_slots', 'max_age_seconds'])) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (value.freshness.reference !== 'settlement_position') return { ok: false, reason: 'invalid_row_schema' };
  if (!nullableInt(value.freshness.max_lag_blocks) || !nullableInt(value.freshness.max_lag_slots) || !nullableInt(value.freshness.max_age_seconds)) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (!plain(value.evidence) || !sameKeys(value.evidence, ['class', 'digest', 'raw_ref'])) return { ok: false, reason: 'invalid_row_schema' };
  if (!['onchain_event', 'onchain_state', 'provider_signed', 'issuer_observed'].includes(String(value.evidence.class))) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (typeof value.evidence.digest !== 'string' || value.evidence.digest.length === 0) return { ok: false, reason: 'invalid_row_schema' };
  if (value.evidence.raw_ref !== null && typeof value.evidence.raw_ref !== 'string') return { ok: false, reason: 'invalid_row_schema' };
  if (value.supersedes_row_id !== null && (typeof value.supersedes_row_id !== 'string' || !ROW_ID.test(value.supersedes_row_id))) {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (!plain(value.signature) || !sameKeys(value.signature, ['alg', 'kid', 'jws'])) return { ok: false, reason: 'invalid_row_schema' };
  if (value.signature.alg !== 'ES256') return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.signature.kid !== 'string' || value.signature.kid.length === 0) return { ok: false, reason: 'invalid_row_schema' };
  if (typeof value.signature.jws !== 'string' || value.signature.jws.length === 0) return { ok: false, reason: 'signature_invalid' };
  return { ok: true, row: value as unknown as RowObject };
}

function sourceSpec(value: unknown): SourceSpec | null {
  if (!plain(value) || !subsetKeys(value, ['kind', 'id'], ['max_lag_blocks', 'max_lag_slots', 'max_age_seconds'])) return null;
  if (typeof value.kind !== 'string' || !SOURCE_KIND.test(value.kind)) return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  const lag = (key: string): number | null | undefined => {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return null;
    return nullableInt(value[key]) ? value[key] as number | null : undefined;
  };
  const blocks = lag('max_lag_blocks');
  const slots = lag('max_lag_slots');
  const age = lag('max_age_seconds');
  if (blocks === undefined || slots === undefined || age === undefined) return null;
  return { kind: value.kind, id: value.id, max_lag_blocks: blocks, max_lag_slots: slots, max_age_seconds: age };
}

function parsePolicy(value: unknown, trust: Trust): { ok: true; policy: PolicyObject; signed: boolean } | { ok: false; reason: string; exit: 1 | 2 } {
  if (!plain(value)) return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (hasSurrogate(value)) return { ok: false, reason: 'lone_surrogate', exit: 1 };
  if (!sameKeys(value, POLICY_KEYS)) return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (value.schema !== POLICY_SCHEMA || value.policy_version !== 1 || value.canon !== CANON) {
    return { ok: false, reason: 'invalid_policy', exit: 1 };
  }
  if (!utcSecond(value.issued_at)) return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (!readPosition(value.effective_position)) return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (typeof value.combination_rule !== 'string') return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (!COMBINERS.has(value.combination_rule)) return { ok: false, reason: 'unknown_policy_rule', exit: 2 };
  if (typeof value.reject_unknown_rows !== 'boolean' || typeof value.require_chain_recompute !== 'boolean') {
    return { ok: false, reason: 'invalid_policy', exit: 1 };
  }
  if (!Array.isArray(value.trusted_row_kids) || value.trusted_row_kids.some((kid) => typeof kid !== 'string' || kid.length === 0)) {
    return { ok: false, reason: 'invalid_policy', exit: 1 };
  }
  if (!Array.isArray(value.required_sources) || !Array.isArray(value.optional_sources)) {
    return { ok: false, reason: 'invalid_policy', exit: 1 };
  }
  const required = value.required_sources.map(sourceSpec);
  const optional = value.optional_sources.map(sourceSpec);
  if (required.some((item) => !item) || optional.some((item) => !item)) return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (typeof value.policy_hash !== 'string' || !HEX64.test(value.policy_hash)) return { ok: false, reason: 'invalid_policy', exit: 1 };
  let canonical = '';
  try {
    canonical = signingBytes(value, ['policy_hash', 'principal_signature']);
  } catch {
    return { ok: false, reason: 'invalid_policy', exit: 1 };
  }
  if (sha256Hex(canonical) !== value.policy_hash) return { ok: false, reason: 'invalid_policy', exit: 1 };
  const sig = value.principal_signature;
  if (sig === null) {
    return {
      ok: true,
      signed: false,
      policy: {
        combination_rule: value.combination_rule,
        reject_unknown_rows: value.reject_unknown_rows,
        require_chain_recompute: value.require_chain_recompute,
        trusted_row_kids: value.trusted_row_kids as string[],
        required_sources: required as SourceSpec[],
        optional_sources: optional as SourceSpec[],
        policy_hash: value.policy_hash,
        issued_at: value.issued_at as string,
      },
    };
  }
  if (!plain(sig) || !subsetKeys(sig, ['alg', 'kid', 'jws'], [])) return { ok: false, reason: 'invalid_policy', exit: 1 };
  if (sig.alg !== 'ES256') return { ok: false, reason: 'signature_invalid', exit: 1 };
  if (typeof sig.jws !== 'string' || sig.jws.length === 0 || typeof sig.kid !== 'string') {
    return { ok: false, reason: 'signature_invalid', exit: 1 };
  }
  const header = headerObject(sig.jws);
  if (!header || header.alg !== sig.alg || header.kid !== sig.kid) return { ok: false, reason: 'signature_invalid', exit: 1 };
  // trusted_row_kids allowlists identity-row signers. It does not allowlist the principal key.
  const trusted = trustKid(sig.kid, value.issued_at, trust, null);
  if (!trusted.ok) return { ok: false, reason: trusted.reason, exit: 1 };
  const verified = verifyEs256(sig.jws, trusted.jwk, ISSUER_JWS_TYP.identityPolicy, canonical);
  if (!verified.ok) return { ok: false, reason: verified.reason === 'unsupported_alg' ? 'signature_invalid' : verified.reason, exit: 1 };
  return {
    ok: true,
    signed: true,
    policy: {
      combination_rule: value.combination_rule,
      reject_unknown_rows: value.reject_unknown_rows,
      require_chain_recompute: value.require_chain_recompute,
      trusted_row_kids: value.trusted_row_kids as string[],
      required_sources: required as SourceSpec[],
      optional_sources: optional as SourceSpec[],
      policy_hash: value.policy_hash,
      issued_at: value.issued_at as string,
    },
  };
}

function chainForm(form: unknown): boolean {
  return form === 'evm_event' || form === 'evm_state' || form === 'solana' || form === 'anchored_offchain';
}

function tighter(row: number | null, policy: number | null): number | null {
  if (row == null) return policy;
  if (policy == null) return row;
  return Math.min(row, policy);
}

/** Block-level order of a revocation event against a settlement position. */
export function evmEventOrder(
  event: { block_number: number; block_hash: string; tx_index: number | null; log_index: number | null },
  pay: { block_number: number; block_hash: string; tx_index: number | null; log_index: number | null },
): { verdict: 'holds' | 'fails' | 'unverified'; reason: string | null } {
  if (event.block_number === pay.block_number && event.block_hash !== pay.block_hash) {
    return { verdict: 'unverified', reason: 'rpc_disagreement' };
  }
  if (event.tx_index == null || event.log_index == null || pay.tx_index == null || pay.log_index == null) {
    return { verdict: 'unverified', reason: 'position_unreadable' };
  }
  const cmp = (left: number, right: number) => (left < right ? -1 : left > right ? 1 : 0);
  const order = cmp(event.block_number, pay.block_number)
    || cmp(event.tx_index, pay.tx_index)
    || cmp(event.log_index, pay.log_index);
  if (order < 0) return { verdict: 'fails', reason: 'revoked_before_settlement' };
  if (order > 0) return { verdict: 'holds', reason: null };
  return { verdict: 'unverified', reason: 'position_unreadable' };
}

/**
 * `max_age_seconds` is how far `read_position.observed_at` sits after
 * `settlement.observed_at`, in seconds. Row `issued_at` is the key window
 * only. The cap applies when the row or its source spec sets it. Both
 * clocks must parse. A missing or unreadable clock is `position_unreadable`
 * for a `holds` row. A `fails` row keeps its signed reason.
 */
function observationAgeSeconds(row: LiveRow, settlement: SettlementPosition): number | null {
  const observation = Date.parse(String(row.row.read_position.observed_at ?? ''));
  const settled = Date.parse(String(settlement.observed_at ?? ''));
  if (!Number.isFinite(observation) || !Number.isFinite(settled)) return null;
  return (observation - settled) / 1000;
}

function ageProblem(row: LiveRow, spec: SourceSpec | null, settlement: SettlementPosition | null): 'stale_read' | 'position_unreadable' | null {
  const age = tighter(row.row.freshness.max_age_seconds as number | null, spec?.max_age_seconds ?? null);
  if (age == null) return null;
  if (!settlement) return 'position_unreadable';
  const elapsed = observationAgeSeconds(row, settlement);
  if (elapsed == null) return 'position_unreadable';
  return elapsed > age ? 'stale_read' : null;
}

function applyPosition(
  row: LiveRow,
  policy: PolicyObject,
  spec: SourceSpec | null,
  settlement: SettlementPosition | null,
  offline: boolean,
): void {
  const form = row.row.read_position.form;
  const chain = chainForm(form);
  const ordering = row.verdict === 'holds' || row.reason === 'revoked_before_settlement';
  if (policy.require_chain_recompute && chain && !settlement) {
    if (ordering) {
      row.verdict = 'unverified';
      row.reason = offline ? 'offline_not_checked' : 'position_unreadable';
    }
    return;
  }
  if (!settlement || !policy.require_chain_recompute) return;
  if (form === 'observed_offchain') {
    const clock = row.verdict === 'holds' ? ageProblem(row, spec, settlement) : null;
    if (clock) {
      row.verdict = 'unverified';
      row.reason = clock;
      return;
    }
    if (row.verdict !== 'fails') {
      row.verdict = 'unverified';
      row.reason = 'clock_order_disallowed';
    }
    return;
  }
  if (form === 'evm_event') {
    if (ordering) {
      const pos = row.row.read_position;
      const order = evmEventOrder(
        {
          block_number: pos.block_number as number,
          block_hash: pos.block_hash as string,
          tx_index: pos.tx_index as number,
          log_index: pos.log_index as number,
        },
        settlement,
      );
      row.verdict = order.verdict;
      row.reason = order.reason;
    }
  } else if (form === 'evm_state') {
    const pos = row.row.read_position;
    const block = pos.block_number as number;
    const hash = String(pos.block_hash);
    if (block === settlement.block_number && hash !== settlement.block_hash) {
      if (row.verdict !== 'fails') {
        row.verdict = 'unverified';
        row.reason = 'rpc_disagreement';
      }
    } else if (block >= settlement.block_number && ordering) {
      row.verdict = 'unverified';
      row.reason = 'position_unreadable';
    }
  } else if (form === 'solana') {
    const pos = row.row.read_position;
    if (ordering && (settlement.slot == null || pos.tx_index == null || pos.instruction_index == null || settlement.tx_index == null)) {
      row.verdict = 'unverified';
      row.reason = 'position_unreadable';
    }
  }
  if (!spec || row.verdict !== 'holds') return;
  const blocks = tighter(row.row.freshness.max_lag_blocks as number | null, spec.max_lag_blocks);
  const slots = tighter(row.row.freshness.max_lag_slots as number | null, spec.max_lag_slots);
  const readBlock = form === 'anchored_offchain'
    ? row.row.read_position.anchor_block_number as number
    : row.row.read_position.block_number as number;
  if (blocks != null && form !== 'solana' && typeof readBlock === 'number' && settlement.block_number - readBlock > blocks) {
    row.verdict = 'unverified';
    row.reason = 'stale_read';
    return;
  }
  if (slots != null && form === 'solana' && settlement.slot != null) {
    const slot = row.row.read_position.slot as number;
    if (typeof slot === 'number' && settlement.slot - slot > slots) {
      row.verdict = 'unverified';
      row.reason = 'stale_read';
      return;
    }
  }
  const clock = ageProblem(row, spec, settlement);
  if (clock && row.verdict === 'holds') {
    row.verdict = 'unverified';
    row.reason = clock;
  }
}

function paymentAgrees(row: RowObject, derived: DerivedPayment, authNonce: string | null): { ok: true; gap: string | null } | Hard {
  const key = row.payment_key;
  const solana = derived.solana;
  const cmp = (got: string, want: string | null, fold: boolean): 'match' | 'miss' | 'gap' => {
    if (want == null) return 'gap';
    const left = fold ? got.toLowerCase() : got;
    const right = fold ? want.toLowerCase() : want;
    return left === right ? 'match' : 'miss';
  };
  const chain = key.chain_id === derived.chainId ? 'match' : (derived.chainId == null ? 'gap' : 'miss');
  const tx = cmp(String(key.tx_ref), derived.txRef, !solana);
  const asset = cmp(String(key.asset), derived.asset, !solana);
  const payer = cmp(String(key.payer), derived.payer, !solana);
  if (chain === 'miss' || tx === 'miss' || asset === 'miss' || payer === 'miss') {
    return { hard: true, reason: 'identity_row_binding_mismatch' };
  }
  const nonce = key.auth_nonce;
  if (typeof nonce === 'string') {
    if (authNonce == null) return { ok: true, gap: 'payment_key_not_checkable' };
    const fold = nonce.startsWith('0x') || nonce.startsWith('0X');
    if ((fold ? nonce.toLowerCase() : nonce) !== (fold ? authNonce.toLowerCase() : authNonce)) {
      return { hard: true, reason: 'identity_row_binding_mismatch' };
    }
  }
  if (chain === 'gap' || tx === 'gap' || asset === 'gap' || payer === 'gap') {
    return { ok: true, gap: derived.payerGap || 'payment_key_not_checkable' };
  }
  return { ok: true, gap: null };
}

function subjectAgrees(row: RowObject, payer: string | null, solana: boolean): boolean {
  if (!payer) return true;
  const resolved = String((row.subject.payer_link as Record<string, unknown>).resolved_payer);
  if (solana) return resolved === payer;
  return evmAddr(resolved) === evmAddr(payer) && evmAddr(resolved) !== null;
}

function resolveChains(rows: LiveRow[]): { ok: true; groups: Map<string, LiveRow[]> } | Hard {
  const byId = new Map<string, LiveRow[]>();
  for (const row of rows) {
    const list = byId.get(row.row.row_id) || [];
    list.push(row);
    byId.set(row.row.row_id, list);
  }
  const unique: LiveRow[] = [];
  for (const list of byId.values()) {
    if (list.some((row) => row.row.row_hash !== list[0].row.row_hash)) return { hard: true, reason: 'equivocating_row_id' };
    unique.push(list[0]);
  }
  const byRow = new Map(unique.map((row) => [row.row.row_id, row]));
  for (const row of unique) {
    const prev = row.row.supersedes_row_id;
    if (prev == null) continue;
    const target = byRow.get(prev);
    if (!target) return { hard: true, reason: 'malformed_row_chain' };
    if (target.row.receipt_hash !== row.row.receipt_hash) return { hard: true, reason: 'malformed_row_chain' };
    if (target.row.source.kind !== row.row.source.kind || target.row.source.id !== row.row.source.id) {
      return { hard: true, reason: 'malformed_row_chain' };
    }
    if (jcsCanonicalize(target.row.payment_key) !== jcsCanonicalize(row.row.payment_key)) {
      return { hard: true, reason: 'malformed_row_chain' };
    }
    if (target.kid !== row.kid) return { hard: true, reason: 'malformed_row_chain' };
    if (target.row.verdict !== 'unverified') return { hard: true, reason: 'malformed_row_chain' };
    let depth = 0;
    const seen = new Set<string>();
    let cursor: LiveRow | undefined = row;
    while (cursor && cursor.row.supersedes_row_id) {
      if (seen.has(cursor.row.row_id)) return { hard: true, reason: 'malformed_row_chain' };
      seen.add(cursor.row.row_id);
      depth += 1;
      if (depth > MAX_CHAIN) return { hard: true, reason: 'identity_input_limit_exceeded' };
      cursor = byRow.get(cursor.row.supersedes_row_id);
    }
  }
  const groups = new Map<string, LiveRow[]>();
  for (const row of unique) {
    const key = `${row.row.receipt_hash}\n${row.row.source.kind}\n${row.row.source.id}`;
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }
  return { ok: true, groups };
}

function effectiveOf(rows: LiveRow[]): IdentitySourceReport {
  const sample = rows[0];
  if (rows.some((row) => row.verdict === 'fails')) {
    const fail = rows.find((row) => row.verdict === 'fails')!;
    return {
      kind: String(sample.row.source.kind),
      id: String(sample.row.source.id),
      effective: 'fails',
      reason: fail.reason,
    };
  }
  const targeted = new Set(rows.map((row) => row.row.supersedes_row_id).filter((id): id is string => !!id));
  const heads = rows.filter((row) => !targeted.has(row.row.row_id));
  const use = heads.length > 0 ? heads : rows;
  const verdicts = new Set(use.map((row) => row.verdict));
  if (verdicts.size > 1) {
    return {
      kind: String(sample.row.source.kind),
      id: String(sample.row.source.id),
      effective: 'unverified',
      reason: 'rpc_disagreement',
    };
  }
  return {
    kind: String(sample.row.source.kind),
    id: String(sample.row.source.id),
    effective: use[0].verdict,
    reason: use[0].reason,
  };
}

function combine(rule: string, required: IdentitySourceReport[], all: IdentitySourceReport[]): { result: 'holds' | 'fails' | 'unverified'; reason: string | null } {
  const fails = (list: IdentitySourceReport[]) => list.find((item) => item.effective === 'fails');
  const unverified = (list: IdentitySourceReport[]) => list.find((item) => item.effective === 'unverified');
  if (rule === 'strictest_stands') {
    const fail = fails(all);
    if (fail) return { result: 'fails', reason: fail.reason };
    const gap = unverified(required);
    if (gap) return { result: 'unverified', reason: gap.reason };
    return { result: 'holds', reason: null };
  }
  if (rule === 'any_holds_no_fail') {
    const fail = fails(all);
    if (fail) return { result: 'fails', reason: fail.reason };
    if (required.some((item) => item.effective === 'holds')) return { result: 'holds', reason: null };
    return { result: 'unverified', reason: unverified(required)?.reason || 'missing_required_source' };
  }
  const fail = fails(required);
  if (fail) return { result: 'fails', reason: fail.reason };
  const gap = unverified(required);
  if (gap) return { result: 'unverified', reason: gap.reason };
  return { result: 'holds', reason: null };
}

function parseRowsPayload(text: string): { ok: true; rows: unknown[] } | { ok: false; reason: string } {
  if (Buffer.byteLength(text) > MAX_ROWS_FILE) return { ok: false, reason: 'identity_input_limit_exceeded' };
  const prepared = prepareExternalText(text);
  if (prepared.utf8Replaced) return { ok: false, reason: 'invalid_row_schema' };
  if (prepared.scan.duplicate) return { ok: false, reason: 'duplicate_json_key' };
  if (prepared.scan.loneSurrogate) return { ok: false, reason: 'lone_surrogate' };
  if (prepared.scan.unscannable) return { ok: false, reason: 'identity_input_limit_exceeded' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(prepared.text);
  } catch {
    return { ok: false, reason: 'invalid_row_schema' };
  }
  if (Array.isArray(parsed)) return { ok: true, rows: parsed };
  if (plain(parsed) && parsed.schema === BUNDLE_SCHEMA && Array.isArray(parsed.rows)) return { ok: true, rows: parsed.rows };
  return { ok: false, reason: 'invalid_row_schema' };
}

/**
 * Keys from a caller-supplied history are added only when that kid is not
 * already in the bundled document. The bundled window is left as it was.
 */
export function identityTrustHistory(
  bundled: IssuerHistoryDocument | null,
  supplied: IssuerHistoryDocument | null,
): IssuerHistoryDocument | null {
  if (!bundled) return supplied;
  if (!supplied?.entries) return bundled;
  const known = new Set((bundled.entries || []).map((entry) => entry.kid));
  const extra = supplied.entries.filter((entry) => entry && typeof entry.kid === 'string' && !known.has(entry.kid));
  if (extra.length === 0) return bundled;
  return { ...bundled, entries: [...(bundled.entries || []), ...extra] };
}

export function evaluateIdentity(input: IdentityEvaluationInput): IdentityReport {
  const mode: IdentityReport['mode'] = input.policyText != null || input.policy != null ? 'enforced' : 'informational';
  const trust: Trust = { history: input.history ?? null, jwks: input.jwks ?? null };
  const offline = input.offline === true;

  let policy: PolicyObject | null = null;
  let policySigned = false;
  if (input.policyText != null) {
    if (Buffer.byteLength(input.policyText) > MAX_POLICY_FILE) {
      return report(mode, 'invalid', 'identity_input_limit_exceeded', { policy_signed: false });
    }
    const preparedPolicy = prepareExternalText(input.policyText);
    if (preparedPolicy.utf8Replaced || preparedPolicy.scan.duplicate || preparedPolicy.scan.loneSurrogate || preparedPolicy.scan.unscannable) {
      const reason = preparedPolicy.utf8Replaced ? 'invalid_row_schema'
        : preparedPolicy.scan.duplicate ? 'duplicate_json_key'
          : preparedPolicy.scan.loneSurrogate ? 'lone_surrogate'
            : 'identity_input_limit_exceeded';
      return report(mode, 'invalid', reason, { policy_signed: false });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(preparedPolicy.text);
    } catch {
      return report(mode, 'invalid', 'invalid_policy', { policy_signed: false });
    }
    const checked = parsePolicy(parsed, trust);
    if (!checked.ok) return report(mode, checked.exit === 2 ? 'unverified' : 'invalid', checked.reason, { policy_signed: false });
    policy = checked.policy;
    policySigned = checked.signed;
  } else if (input.policy != null) {
    const checked = parsePolicy(input.policy, trust);
    if (!checked.ok) return report(mode, checked.exit === 2 ? 'unverified' : 'invalid', checked.reason, { policy_signed: false });
    policy = checked.policy;
    policySigned = checked.signed;
  }

  let rawRows: unknown[] = [];
  if (input.rowsText != null) {
    const parsed = parseRowsPayload(input.rowsText);
    if (!parsed.ok) return report(mode, 'invalid', parsed.reason, { policy_signed: mode === 'enforced' ? policySigned : undefined });
    rawRows = parsed.rows;
  } else if (input.rows) {
    rawRows = input.rows;
  }
  if (rawRows.length > MAX_ROWS) {
    return report(mode, 'invalid', 'identity_input_limit_exceeded', { policy_signed: mode === 'enforced' ? policySigned : undefined });
  }

  let notChecked = 0;
  const known: unknown[] = [];
  for (const item of rawRows) {
    if (plain(item) && item.schema === ROW_SCHEMA) {
      if (Buffer.byteLength(JSON.stringify(item)) > MAX_ROW_BYTES) {
        return report(mode, 'invalid', 'identity_input_limit_exceeded', { not_checked_rows: notChecked, policy_signed: mode === 'enforced' ? policySigned : undefined });
      }
      known.push(item);
    } else if (mode === 'enforced' && policy && policy.reject_unknown_rows) {
      return report(mode, 'invalid', 'unknown_row_schema_rejected', { not_checked_rows: notChecked + 1, policy_signed: policySigned });
    } else {
      notChecked += 1;
    }
  }

  if (mode === 'enforced' && known.length === 0 && notChecked === 0) {
    return report(mode, 'unverified', 'missing_required_source', {
      not_checked_rows: 0,
      policy_signed: policySigned,
      assurance: 'issuer_observed',
      receipt_join: 'unavailable',
    });
  }

  const allow = policy ? policy.trusted_row_kids : null;
  const live: LiveRow[] = [];
  for (const item of known) {
    const parsed = parseRow(item);
    if (!parsed.ok) {
      return report(mode, 'invalid', parsed.reason, { not_checked_rows: notChecked, policy_signed: mode === 'enforced' ? policySigned : undefined });
    }
    const row = parsed.row;
    let canonical = '';
    try {
      canonical = signingBytes(row, ['row_hash', 'signature']);
    } catch {
      return report(mode, 'invalid', 'invalid_row_schema', { not_checked_rows: notChecked });
    }
    if (sha256Hex(canonical) !== row.row_hash) {
      return report(mode, 'invalid', 'row_hash_mismatch', { not_checked_rows: notChecked, policy_signed: mode === 'enforced' ? policySigned : undefined });
    }
    const header = headerObject(row.signature.jws);
    if (!header || header.alg !== row.signature.alg || header.kid !== row.signature.kid) {
      return report(mode, 'invalid', 'signature_invalid', { not_checked_rows: notChecked, policy_signed: mode === 'enforced' ? policySigned : undefined });
    }
    const trusted = trustKid(row.signature.kid, row.issued_at, trust, allow);
    if (!trusted.ok) {
      return report(mode, 'invalid', trusted.reason, { not_checked_rows: notChecked, policy_signed: mode === 'enforced' ? policySigned : undefined });
    }
    const verified = verifyEs256(row.signature.jws, trusted.jwk, ISSUER_JWS_TYP.identityRow, canonical);
    if (!verified.ok) {
      const reason = verified.reason === 'unsupported_alg' ? 'signature_invalid' : verified.reason;
      return report(mode, 'invalid', reason, { not_checked_rows: notChecked, policy_signed: mode === 'enforced' ? policySigned : undefined });
    }
    live.push({ row, kid: row.signature.kid, verdict: row.verdict, reason: row.reason });
  }

  const join = deriveJoin(input.receipt ?? null, trust, input.settledPayer ?? null, offline);
  if (join.hard) {
    return report(mode, 'invalid', join.reason, {
      not_checked_rows: notChecked,
      receipt_join: 'recomputed',
      policy_signed: mode === 'enforced' ? policySigned : undefined,
    });
  }
  if (!join.leaf) {
    const result = mode === 'enforced' ? 'unverified' : 'not_checked';
    return report(mode, result, 'receipt_hash_unavailable', {
      not_checked_rows: notChecked,
      receipt_join: 'unavailable',
      assurance: 'not_checked',
      policy_signed: mode === 'enforced' ? policySigned : undefined,
    });
  }

  for (const row of live) {
    if (row.row.receipt_hash !== join.leaf) {
      return report(mode, 'invalid', 'identity_row_binding_mismatch', {
        not_checked_rows: notChecked,
        receipt_join: 'recomputed',
        policy_signed: mode === 'enforced' ? policySigned : undefined,
      });
    }
    if (join.payment) {
      const agreed = paymentAgrees(row.row, join.payment, input.authNonce ?? null);
      if ('hard' in agreed) {
        return report(mode, 'invalid', agreed.reason, {
          not_checked_rows: notChecked,
          receipt_join: 'recomputed',
          policy_signed: mode === 'enforced' ? policySigned : undefined,
        });
      }
      if (agreed.gap && row.verdict !== 'fails') {
        row.verdict = 'unverified';
        row.reason = agreed.gap;
      }
    }
  }

  if (!policy) {
    const chains = resolveChains(live);
    if ('hard' in chains) {
      return report(mode, 'invalid', chains.reason, { not_checked_rows: notChecked, receipt_join: 'recomputed' });
    }
    const sources = [...chains.groups.values()].map(effectiveOf);
    const fail = sources.find((item) => item.effective === 'fails');
    const gap = sources.find((item) => item.effective === 'unverified');
    const result = fail ? 'fails' : gap ? 'unverified' : (sources.length ? 'holds' : 'not_checked');
    return report(mode, result, fail ? fail.reason : (gap ? gap.reason : null), {
      not_checked_rows: notChecked,
      receipt_join: 'recomputed',
      assurance: 'issuer_observed',
      sources,
    });
  }

  const chains = resolveChains(live);
  if ('hard' in chains) {
    return report(mode, 'invalid', chains.reason, {
      not_checked_rows: notChecked,
      receipt_join: 'recomputed',
      policy_signed: policySigned,
    });
  }

  let chainRan = false;
  for (const group of chains.groups.values()) {
    const kind = String(group[0].row.source.kind);
    const id = String(group[0].row.source.id);
    const spec = policy.required_sources.find((item) => item.kind === kind && item.id === id)
      || policy.optional_sources.find((item) => item.kind === kind && item.id === id)
      || null;
    if (input.settlement && policy.require_chain_recompute && group.some((row) => chainForm(row.row.read_position.form))) {
      chainRan = true;
    }
    for (const row of group) {
      applyPosition(row, policy, spec, input.settlement ?? null, offline);
      if (row.row.policy_hash !== policy.policy_hash && row.verdict !== 'fails') {
        row.verdict = 'unverified';
        row.reason = 'policy_hash_mismatch';
      }
      if (join.payment && !subjectAgrees(row.row, join.payment.payer, join.payment.solana)) {
        row.verdict = 'fails';
        row.reason = 'subject_mismatch';
      }
    }
  }

  const sources: IdentitySourceReport[] = [];
  const consumed = new Set<string>();
  const pushSpec = (spec: SourceSpec) => {
    const match = [...chains.groups.entries()].find(([, group]) => group[0].row.source.kind === spec.kind && group[0].row.source.id === spec.id);
    if (!match) {
      sources.push({ kind: spec.kind, id: spec.id, effective: 'unverified', reason: 'missing_required_source' });
      return;
    }
    consumed.add(match[0]);
    sources.push(effectiveOf(match[1]));
  };
  for (const spec of policy.required_sources) pushSpec(spec);
  const optionalReports: IdentitySourceReport[] = [];
  for (const spec of policy.optional_sources) {
    const match = [...chains.groups.entries()].find(([, group]) => group[0].row.source.kind === spec.kind && group[0].row.source.id === spec.id);
    if (!match) continue;
    consumed.add(match[0]);
    optionalReports.push(effectiveOf(match[1]));
  }
  const extras: IdentitySourceReport[] = [];
  for (const [key, group] of chains.groups) {
    if (!consumed.has(key)) extras.push(effectiveOf(group));
  }
  const requiredReports = sources.filter((item) => policy.required_sources.some((spec) => spec.kind === item.kind && spec.id === item.id));
  const allReports = [...requiredReports, ...optionalReports, ...extras];
  const combined = combine(policy.combination_rule, requiredReports, policy.combination_rule === 'all_required' ? requiredReports : allReports);
  const assurance = policy.require_chain_recompute && chainRan && combined.result === 'holds'
    ? 'chain_recomputed'
    : 'issuer_observed';
  return report(mode, combined.result, combined.reason, {
    not_checked_rows: notChecked,
    receipt_join: 'recomputed',
    assurance,
    policy_signed: policySigned,
    sources: [...requiredReports, ...optionalReports, ...extras],
  });
}
