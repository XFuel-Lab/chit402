/**
 * Signed portable lineage (`x402.lineage_row.v1` / `x402.lineage_bundle.v1`).
 *
 * A lineage bundle is checked only when the caller passes it in. A receipt
 * verified without a bundle keeps the verdict it had before. Trusted keys
 * come from issuer history or an explicit pin, never from the bundle.
 *
 * Checks run in five stages so a definite failure (exit 1) is never lowered
 * to an incomplete result (exit 2).
 */
import { createHash } from 'node:crypto';
import { verifyMerkleInclusion, type InclusionStep } from './anchor-witness.js';
import {
  deriveJoin,
  utcSecond,
} from './identity-rows.js';
import { historyRowMatchesKid, issuerKeyWindow, type IssuerHistoryDocument } from './issuer-history.js';
import { jcsCanonicalize } from './jcs.js';
import {
  ISSUER_JWS_TYP,
  isCanonicalCompactEs256,
  isEs256PublicJwk,
  jwkThumbprint,
  verifyIssuerJws,
  type Es256Jwk,
} from './jws.js';
import { withOffline } from './offline.js';
import { parsePublicAttestation, verifyPublicAttestationTrust } from './public-attestation.js';
import { isReceiptShell } from './shell.js';
import { hasLoneSurrogate, prepareExternalText, strictTextRefuse } from './v13/json-keys.js';
import {
  deriveSolTransferNullifier,
  inspectReceiptTransferIx,
  transferIxFromPayment,
} from './solana-transfer-ix.js';
import { isSolanaSignature } from './solana-signature.js';

const ROW_SCHEMA = 'x402.lineage_row.v1';
const BUNDLE_SCHEMA = 'x402.lineage_bundle.v1';
const CANON = 'chit402-jcs-v1';
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const MAX_LIST = 256;
const MAX_EDGE_BYTES = 32 * 1024;
const MAX_DEPTH = 64;
const EDGE_ID = /^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const AUTH_NONCE = /^0x[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const EVM_HASH = /^0x[0-9a-fA-F]{64}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

const ROW_KEYS = [
  'anchor_ref', 'canon', 'child', 'cross_book', 'edge_id', 'issued_at',
  'parent', 'parent_consent', 'relation', 'row_hash', 'row_version', 'schema',
  'signature', 'timing',
];
const BUNDLE_KEYS = [
  'bundle_version', 'edges', 'exported_at', 'opaque_nodes', 'receipts',
  'root_receipt_hash', 'schema',
];
const PARENT_KEYS = ['book_ref', 'payment_key', 'receipt_hash', 'task_id'];
const CHILD_KEYS = ['book_ref', 'payment_key', 'receipt_hash', 'task_id'];
const PAYMENT_KEYS = ['asset', 'auth_nonce', 'chain_id', 'payer', 'tx_ref'];
const SIG_KEYS = ['alg', 'jws', 'kid'];
const RECEIPT_WRAP_KEYS = ['receipt', 'receipt_hash'];
const OPAQUE_KEYS = ['book_ref', 'node_status', 'receipt_hash'];
const RELATIONS = new Set(['delegated_spend', 'subtask_payment', 'a2a_handoff']);
const TIMINGS = new Set(['settlement_adjacent', 'bound_later']);
const CONSENTS = new Set(['same_book', 'dual_possession', 'unconfirmed']);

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

export interface LineagePaymentKey {
  chain_id: string;
  tx_ref: string;
  asset: string;
  payer: string;
  auth_nonce: string | null;
}

export interface LineageReport {
  mode: 'enforced';
  result: 'verified' | 'invalid' | 'incomplete';
  reason: string | null;
  root_receipt_hash: string | null;
  completeness: 'holder_assembled_partial';
  time_basis: 'issuer_issued_at_unanchored' | 'chain_anchored';
  node_count: number;
  verified_receipt_count: number;
  opaque_node_count: number;
  missing_receipt_count: number;
  edge_count: number;
  bound_later_edge_count: number;
  cross_book_edge_count: number;
  unconfirmed_parent_edge_count: number;
  unconfirmed_edge_ids: string[];
  order_anomaly_count: number;
  order_anomalies: Array<{ edge_id: string; parent_time: string; child_time: string }>;
  warnings: string[];
  max_depth: number;
  spend_rollup_label: 'sum of payment-deduplicated verified receipt gross amounts; receipt_count is unique payments';
  spend_by_asset: Array<{
    chain_id: string;
    asset: string;
    total_gross_atomic: string;
    receipt_count: number;
  }>;
}

const SPEND_ROLLUP_LABEL: LineageReport['spend_rollup_label'] =
  'sum of payment-deduplicated verified receipt gross amounts; receipt_count is unique payments';

export interface LineageEvaluationInput {
  bundleText?: string | null;
  bundle?: unknown | null;
  signedHeadText?: string | null;
  signedHead?: unknown | null;
  receipt?: unknown | null;
  history?: IssuerHistoryDocument | null;
  jwks?: { keys?: Es256Jwk[] } | null;
  trustedKids?: readonly string[] | null;
  offline?: boolean;
}

interface Trust {
  history: IssuerHistoryDocument | null;
  jwks: { keys?: Es256Jwk[] } | null;
}

interface PaymentKey {
  chain_id: string;
  tx_ref: string;
  asset: string;
  payer: string;
  auth_nonce: string | null;
}

interface Endpoint {
  receipt_hash: string;
  task_id: string | null;
  book_ref: string | null;
  payment_key: PaymentKey | null;
}

interface LineageRow {
  schema: string;
  row_version: number;
  edge_id: string;
  canon: string;
  issued_at: string;
  relation: string;
  timing: string;
  parent: Endpoint;
  child: Endpoint & { task_id: string; book_ref: string };
  cross_book: boolean;
  parent_consent: string;
  anchor_ref: null;
  row_hash: string;
  signature: { alg: string; kid: string; jws: string };
}

interface OpaqueNode {
  receipt_hash: string;
  book_ref: string | null;
  node_status: 'cross_book_opaque';
}

interface ReceiptWrap {
  receipt_hash: string;
  receipt: Record<string, unknown>;
}

interface VerifiedHead {
  root: string;
  tree_size: number;
  epoch: unknown;
  prev_root: unknown;
  prev_epoch_root: unknown;
  prev_epoch_size: unknown;
}

interface NodeView {
  hash: string;
  receipt: Record<string, unknown> | null;
  opaque: OpaqueNode | null;
  present: boolean;
  verified: boolean;
  exit: 0 | 1 | 2;
  leaf: string | null;
  taskId: string | null;
  payment: {
    chainId: string | null;
    txRef: string | null;
    asset: string | null;
    payer: string | null;
    gross: string | null;
    solana: boolean;
    authNonce: string | null;
    authNonceBad: boolean;
    transferNullifier: string | null;
    transferAmount: string | null;
    transferIxBad: boolean;
  } | null;
  holderTime: string | null;
  shellTime: string | null;
  holder: boolean;
  shell: boolean;
}

type Fail = { exit: 1; reason: string };
type Gap = { exit: 2; reason: string };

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

function nestDepth(value: unknown, depth = 1): number {
  if (depth > MAX_DEPTH) return depth;
  if (Array.isArray(value)) {
    let max = depth;
    for (const item of value) max = Math.max(max, nestDepth(item, depth + 1));
    return max;
  }
  if (plain(value)) {
    let max = depth;
    for (const key of Object.keys(value)) max = Math.max(max, nestDepth(value[key], depth + 1));
    return max;
  }
  return depth;
}

function safeInt(value: unknown, exact?: number): value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return false;
  return exact === undefined ? value >= 0 : value === exact;
}

function hex64(value: unknown): string | null {
  return typeof value === 'string' && HEX64.test(value) ? value : null;
}

function hex32(value: unknown): string | null {
  return typeof value === 'string' && HEX32.test(value) ? value : null;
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

function forbiddenHeader(header: Record<string, unknown>): boolean {
  return header.jku !== undefined || header.x5u !== undefined || header.jwk !== undefined
    || header.crit !== undefined || header.b64 !== undefined;
}

function emptyReport(result: LineageReport['result'], reason: string | null, extra: Partial<LineageReport> = {}): LineageReport {
  return {
    mode: 'enforced',
    result,
    reason,
    root_receipt_hash: extra.root_receipt_hash ?? null,
    completeness: 'holder_assembled_partial',
    time_basis: 'issuer_issued_at_unanchored',
    node_count: extra.node_count ?? 0,
    verified_receipt_count: extra.verified_receipt_count ?? 0,
    opaque_node_count: extra.opaque_node_count ?? 0,
    missing_receipt_count: extra.missing_receipt_count ?? 0,
    edge_count: extra.edge_count ?? 0,
    bound_later_edge_count: extra.bound_later_edge_count ?? 0,
    cross_book_edge_count: extra.cross_book_edge_count ?? 0,
    unconfirmed_parent_edge_count: extra.unconfirmed_parent_edge_count ?? 0,
    unconfirmed_edge_ids: extra.unconfirmed_edge_ids ?? [],
    order_anomaly_count: extra.order_anomaly_count ?? 0,
    order_anomalies: extra.order_anomalies ?? [],
    warnings: extra.warnings ?? [],
    max_depth: extra.max_depth ?? 0,
    spend_rollup_label: SPEND_ROLLUP_LABEL,
    spend_by_asset: extra.spend_by_asset ?? [],
  };
}

function textReason(text: string, schemaReason: string): string | null {
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) return 'lineage_input_limit_exceeded';
  const prepared = prepareExternalText(text);
  if (strictTextRefuse(prepared.scan, prepared.utf8Replaced)) {
    if (prepared.scan.unscannable) return 'lineage_input_limit_exceeded';
    if (prepared.scan.duplicate) return schemaReason;
    if (prepared.scan.loneSurrogate) return schemaReason;
    return schemaReason;
  }
  return null;
}

function parseJson(text: string, schemaReason: string): { ok: true; value: unknown } | Fail {
  const defect = textReason(text, schemaReason);
  if (defect) return { exit: 1, reason: defect };
  const prepared = prepareExternalText(text);
  try {
    return { ok: true, value: JSON.parse(prepared.text) as unknown };
  } catch {
    return { exit: 1, reason: schemaReason };
  }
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

function retiredOpenEnded(history: IssuerHistoryDocument, kid: string): boolean {
  const matches = (history.entries || []).filter((row) => historyRowMatchesKid(row, kid));
  if (!matches.some((row) => row.status === 'retired')) return false;
  return !matches.some((row) => row.not_after != null && row.not_after !== '');
}

function trustKid(
  kid: string,
  at: unknown,
  trust: Trust,
  allow: readonly string[] | null,
): { ok: true; jwk: Es256Jwk } | Fail {
  const jwk = findJwk(kid, trust);
  if (trust.history) {
    const window = issuerKeyWindow(trust.history, kid, at);
    if (window.reason !== 'kid_not_in_history') {
      if (!window.ok) return { exit: 1, reason: window.reason || 'kid_not_in_history' };
      if (!jwk) return { exit: 1, reason: 'kid_not_in_history' };
      if (retiredOpenEnded(trust.history, kid)) return { exit: 1, reason: 'issued_after_not_after' };
      if (allow && !allow.includes(kid)) return { exit: 1, reason: 'kid_not_in_history' };
      return { ok: true, jwk };
    }
  }
  if (allow && allow.includes(kid) && jwk) return { ok: true, jwk };
  if (!allow && jwk && !trust.history) return { ok: true, jwk };
  return { exit: 1, reason: 'kid_not_in_history' };
}

function verifyEs256(
  jws: string,
  jwk: Es256Jwk,
  typ: readonly string[],
  canonical: string | null,
): { ok: true } | Fail {
  if (!isCanonicalCompactEs256(jws)) return { exit: 1, reason: 'signature_invalid' };
  const header = headerObject(jws);
  if (!header) return { exit: 1, reason: 'signature_invalid' };
  if (forbiddenHeader(header)) return { exit: 1, reason: 'unsupported_header' };
  if (header.alg !== 'ES256') return { exit: 1, reason: 'unsupported_alg' };
  const verified = verifyIssuerJws(jws, jwk, { expectTyp: typ });
  if (!verified.valid) return { exit: 1, reason: verified.reason || 'signature_invalid' };
  if (canonical != null) {
    const payload = payloadBuffer(jws);
    if (!payload || !payload.equals(Buffer.from(canonical, 'utf8'))) {
      return { exit: 1, reason: 'payload_not_canonical' };
    }
  }
  return { ok: true };
}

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

function normalizePaymentKey(value: unknown): PaymentKey | null | Fail {
  if (value === null) return null;
  if (!plain(value) || !sameKeys(value, PAYMENT_KEYS)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.chain_id !== 'string' || value.chain_id.length === 0) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.tx_ref !== 'string' || value.tx_ref.length === 0) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.asset !== 'string' || value.asset.length === 0) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.payer !== 'string' || value.payer.length === 0) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (value.auth_nonce !== null && (typeof value.auth_nonce !== 'string' || !AUTH_NONCE.test(value.auth_nonce))) {
    return { exit: 1, reason: 'invalid_lineage_schema' };
  }
  const solana = value.chain_id.startsWith('solana:');
  const chain_id = value.chain_id;
  let tx_ref = value.tx_ref;
  let asset = value.asset;
  let payer = value.payer;
  if (!solana) {
    const hash = evmHash(tx_ref.startsWith('0x') || tx_ref.startsWith('0X') ? tx_ref : `0x${tx_ref}`);
    const assetNorm = evmAddr(asset);
    const payerNorm = evmAddr(payer);
    if (hash) tx_ref = hash;
    if (assetNorm) asset = assetNorm;
    if (payerNorm) payer = payerNorm;
  }
  const auth_nonce = value.auth_nonce as string | null;
  return { chain_id, tx_ref, asset, payer, auth_nonce };
}

function readReceiptAuthNonce(
  payment: Record<string, unknown>,
  solana: boolean,
): { authNonce: string | null; authNonceBad: boolean } {
  if (!Object.prototype.hasOwnProperty.call(payment, 'auth_nonce') || payment.auth_nonce === null) {
    return { authNonce: null, authNonceBad: false };
  }
  if (solana || typeof payment.auth_nonce !== 'string' || !AUTH_NONCE.test(payment.auth_nonce)) {
    return { authNonce: null, authNonceBad: true };
  }
  return { authNonce: payment.auth_nonce, authNonceBad: false };
}

function parseEndpoint(value: unknown, child: boolean): Endpoint | Fail {
  if (!plain(value) || !sameKeys(value, child ? CHILD_KEYS : PARENT_KEYS)) {
    return { exit: 1, reason: 'invalid_lineage_schema' };
  }
  const receipt_hash = hex64(value.receipt_hash);
  if (!receipt_hash) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (child) {
    if (typeof value.task_id !== 'string' || value.task_id.length === 0) return { exit: 1, reason: 'invalid_lineage_schema' };
    if (!hex32(value.book_ref)) return { exit: 1, reason: 'invalid_lineage_schema' };
  } else {
    if (value.task_id !== null && (typeof value.task_id !== 'string' || value.task_id.length === 0)) {
      return { exit: 1, reason: 'invalid_lineage_schema' };
    }
    if (value.book_ref !== null && !hex32(value.book_ref)) return { exit: 1, reason: 'invalid_lineage_schema' };
  }
  const payment = normalizePaymentKey(value.payment_key);
  if (payment && typeof payment === 'object' && 'exit' in payment) return payment;
  return {
    receipt_hash,
    task_id: value.task_id as string | null,
    book_ref: value.book_ref as string | null,
    payment_key: payment as PaymentKey | null,
  };
}

function bookMatrix(row: {
  cross_book: boolean;
  parent_consent: string;
  parent: Endpoint;
  child: Endpoint;
}): Fail | null {
  const parentBook = row.parent.book_ref;
  const childBook = row.child.book_ref;
  if (row.cross_book === false && row.parent_consent === 'same_book') {
    if (!parentBook || parentBook !== childBook || row.parent.task_id == null) {
      return { exit: 1, reason: 'lineage_book_ref_contradiction' };
    }
    return null;
  }
  if (row.cross_book === true && row.parent_consent === 'dual_possession') {
    if (!parentBook || parentBook === childBook || row.parent.task_id == null) {
      return { exit: 1, reason: 'lineage_book_ref_contradiction' };
    }
    return null;
  }
  if (row.cross_book === true && row.parent_consent === 'unconfirmed') {
    if (parentBook !== null || row.parent.task_id !== null || row.parent.payment_key !== null) {
      return { exit: 1, reason: 'lineage_book_ref_contradiction' };
    }
    return null;
  }
  return { exit: 1, reason: 'lineage_book_ref_contradiction' };
}

function parseRow(value: unknown): { ok: true; row: LineageRow } | Fail {
  if (!plain(value)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (hasSurrogate(value)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (nestDepth(value) > MAX_DEPTH) return { exit: 1, reason: 'lineage_input_limit_exceeded' };
  if (!sameKeys(value, ROW_KEYS)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (value.schema !== ROW_SCHEMA || value.canon !== CANON) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (!safeInt(value.row_version, 1)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.edge_id !== 'string' || !EDGE_ID.test(value.edge_id)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (!utcSecond(value.issued_at)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.relation !== 'string' || !RELATIONS.has(value.relation)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.timing !== 'string' || !TIMINGS.has(value.timing)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.cross_book !== 'boolean') return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.parent_consent !== 'string' || !CONSENTS.has(value.parent_consent)) {
    return { exit: 1, reason: 'invalid_lineage_schema' };
  }
  if (value.anchor_ref !== null) return { exit: 1, reason: 'lineage_anchor_ref_unsupported' };
  if (typeof value.row_hash !== 'string' || !HEX64.test(value.row_hash)) return { exit: 1, reason: 'invalid_lineage_schema' };
  const parent = parseEndpoint(value.parent, false);
  if ('exit' in parent) return parent;
  const child = parseEndpoint(value.child, true);
  if ('exit' in child) return child;
  if (parent.receipt_hash === child.receipt_hash) return { exit: 1, reason: 'lineage_cycle_detected' };
  const matrix = bookMatrix({
    cross_book: value.cross_book,
    parent_consent: value.parent_consent,
    parent,
    child,
  });
  if (matrix) return matrix;
  if (!plain(value.signature) || !sameKeys(value.signature, SIG_KEYS)) return { exit: 1, reason: 'invalid_lineage_schema' };
  if (value.signature.alg !== 'ES256') return { exit: 1, reason: 'invalid_lineage_schema' };
  if (typeof value.signature.kid !== 'string' || value.signature.kid.length === 0) {
    return { exit: 1, reason: 'invalid_lineage_schema' };
  }
  if (typeof value.signature.jws !== 'string' || value.signature.jws.length === 0) {
    return { exit: 1, reason: 'signature_invalid' };
  }
  return {
    ok: true,
    row: {
      schema: ROW_SCHEMA,
      row_version: 1,
      edge_id: value.edge_id,
      canon: CANON,
      issued_at: value.issued_at as string,
      relation: value.relation,
      timing: value.timing,
      parent,
      child: child as LineageRow['child'],
      cross_book: value.cross_book,
      parent_consent: value.parent_consent,
      anchor_ref: null,
      row_hash: value.row_hash,
      signature: {
        alg: 'ES256',
        kid: value.signature.kid,
        jws: value.signature.jws,
      },
    },
  };
}

function semanticKey(row: LineageRow): string {
  return jcsCanonicalize({
    child: row.child,
    cross_book: row.cross_book,
    parent: row.parent,
    parent_consent: row.parent_consent,
    relation: row.relation,
    timing: row.timing,
  });
}

function headJws(head: unknown): string | null {
  if (!plain(head)) return null;
  if (plain(head.issuer_signature) && typeof head.issuer_signature.jws === 'string') return head.issuer_signature.jws;
  if (typeof head.signature === 'string') return head.signature;
  if (typeof head.jws === 'string') return head.jws;
  return null;
}

function headPublishedAt(payload: Record<string, unknown>): string | number | null {
  if (typeof payload.published_at === 'string' && payload.published_at.length > 0) return payload.published_at;
  if (typeof payload.issued_at === 'string' && payload.issued_at.length > 0) return payload.issued_at;
  if (typeof payload.iat === 'number' && Number.isFinite(payload.iat)) return payload.iat;
  return null;
}

function verifySignedHead(head: unknown, trust: Trust, allow: readonly string[] | null): { ok: true; head: VerifiedHead } | Fail {
  const jws = headJws(head);
  if (!jws) return { exit: 1, reason: 'signature_invalid' };
  if (!isCanonicalCompactEs256(jws)) return { exit: 1, reason: 'signature_invalid' };
  const header = headerObject(jws);
  if (!header || header.alg !== 'ES256') return { exit: 1, reason: 'signature_invalid' };
  if (forbiddenHeader(header)) return { exit: 1, reason: 'unsupported_header' };
  const kid = typeof header.kid === 'string' ? header.kid : '';
  const payloadGuess = payloadBuffer(jws);
  let at: unknown = null;
  if (payloadGuess) {
    try {
      const parsed = JSON.parse(payloadGuess.toString('utf8')) as unknown;
      if (plain(parsed)) at = headPublishedAt(parsed);
    } catch {
      at = null;
    }
  }
  const trusted = trustKid(kid, at, trust, allow);
  if (!('ok' in trusted)) return trusted;
  const verified = verifyIssuerJws(jws, trusted.jwk, { expectTyp: ISSUER_JWS_TYP.treeHead });
  if (!verified.valid || !verified.payload) {
    return { exit: 1, reason: verified.reason === 'typ_mismatch' ? 'typ_mismatch' : (verified.reason || 'signature_invalid') };
  }
  const headAt = headPublishedAt(verified.payload);
  if (headAt == null) return { exit: 1, reason: 'issued_at_missing' };
  if (trust.history) {
    const window = issuerKeyWindow(trust.history, kid, headAt);
    if (!window.ok) return { exit: 1, reason: window.reason || 'signature_invalid' };
    if (retiredOpenEnded(trust.history, kid)) return { exit: 1, reason: 'issued_after_not_after' };
  }
  const root = hex64(verified.payload.root);
  const size = safeInt(verified.payload.tree_size) ? verified.payload.tree_size as number
    : (safeInt(verified.payload.size) ? verified.payload.size as number : null);
  if (!root || size == null) return { exit: 1, reason: 'signature_invalid' };
  return {
    ok: true,
    head: {
      root,
      tree_size: size,
      epoch: verified.payload.epoch,
      prev_root: verified.payload.prev_root,
      prev_epoch_root: verified.payload.prev_epoch_root,
      prev_epoch_size: verified.payload.prev_epoch_size,
    },
  };
}

function headsAgree(left: VerifiedHead, right: VerifiedHead): boolean {
  return left.root === right.root
    && left.tree_size === right.tree_size
    && left.epoch === right.epoch
    && left.prev_root === right.prev_root
    && left.prev_epoch_root === right.prev_epoch_root
    && left.prev_epoch_size === right.prev_epoch_size;
}

function attestedIndex(receipt: Record<string, unknown>, trust: Trust): number | null {
  if (!plain(receipt.public_attestation) || typeof receipt.public_attestation.jws !== 'string') return null;
  const parsed = parsePublicAttestation(receipt.public_attestation.jws);
  if (!parsed.ok || !parsed.claims || !trust.history) return null;
  const trustResult = verifyPublicAttestationTrust(parsed, trust.history);
  if (!trustResult.ok) return null;
  return safeInt(parsed.claims.log.leaf_index) ? parsed.claims.log.leaf_index : null;
}

function leafAgainstHead(
  receipt: Record<string, unknown>,
  head: VerifiedHead,
  index: number | null,
): string | null | Fail {
  const inclusion = plain(receipt.inclusion) ? receipt.inclusion : null;
  if (!inclusion) return null;
  const leaf = hex64(inclusion.leaf) || hex64(inclusion.leaf_hash);
  if (!leaf || !Array.isArray(inclusion.proof) || index == null) return null;
  const included = verifyMerkleInclusion(Buffer.from(leaf, 'hex'), index, head.tree_size, head.root, inclusion.proof as InclusionStep[]);
  if (!included) return null;
  return leaf;
}

function listedIndex(receipt: Record<string, unknown>, attested: number | null): number | null | Fail {
  const inclusion = plain(receipt.inclusion) ? receipt.inclusion : null;
  if (!inclusion) return attested;
  let listed: number | null = null;
  if (Object.prototype.hasOwnProperty.call(inclusion, 'leaf_index') && inclusion.leaf_index != null) {
    if (!safeInt(inclusion.leaf_index)) return { exit: 1, reason: 'lineage_receipt_binding_mismatch' };
    listed = inclusion.leaf_index;
  }
  if (listed != null && attested != null && listed !== attested) {
    return { exit: 1, reason: 'lineage_receipt_binding_mismatch' };
  }
  return listed ?? attested;
}

function grossAmount(value: unknown): string | null {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function readSignedPayment(receipt: Record<string, unknown>, trust: Trust): NodeView['payment'] {
  const sig = plain(receipt.issuer_signature) ? receipt.issuer_signature : null;
  const jws = typeof sig?.jws === 'string' ? sig.jws : null;
  if (jws) {
    const header = headerObject(jws);
    const kid = typeof header?.kid === 'string' ? header.kid : '';
    const jwk = findJwk(kid, trust);
    if (jwk) {
      const verified = verifyIssuerJws(jws, jwk, { expectTyp: ISSUER_JWS_TYP.receipt });
      if (verified.valid && verified.payload && plain(verified.payload.payment)) {
        const payment = verified.payload.payment;
        const ref = typeof payment.ref === 'string' ? payment.ref : '';
        const split = splitRef(ref);
        const rawAsset = typeof payment.asset === 'string' ? payment.asset : null;
        let asset: string | null = null;
        let txRef: string | null = null;
        if (split && !split.solana) {
          txRef = evmHash(split.tx.startsWith('0x') || split.tx.startsWith('0X') ? split.tx : `0x${split.tx}`);
          asset = rawAsset ? evmAddr(rawAsset) : null;
        } else if (split && split.solana) {
          txRef = isSolanaSignature(split.tx) ? split.tx : null;
          asset = rawAsset && solanaWord(rawAsset, 32, 44) ? rawAsset : null;
        }
        const caller = plain(verified.payload.caller_binding) ? verified.payload.caller_binding : null;
        const payerRaw = typeof caller?.payer_wallet === 'string' ? caller.payer_wallet : null;
        let payer: string | null = null;
        if (payerRaw && split && !split.solana) payer = evmAddr(payerRaw);
        else if (payerRaw && split?.solana && solanaWord(payerRaw, 32, 44)) payer = payerRaw;
        const nonce = readReceiptAuthNonce(payment, split?.solana ?? false);
        const ix = readTransferIx(payment, receipt, split?.solana ?? false, txRef, asset);
        return {
          chainId: split?.chainId ?? null,
          txRef,
          asset,
          payer,
          gross: grossAmount(payment.gross_amount),
          solana: split?.solana ?? false,
          authNonce: nonce.authNonce,
          authNonceBad: nonce.authNonceBad,
          transferNullifier: ix.transferNullifier,
          transferAmount: ix.transferAmount,
          transferIxBad: ix.transferIxBad,
        };
      }
    }
  }
  if (plain(receipt.public_attestation) && typeof receipt.public_attestation.jws === 'string') {
    const parsed = parsePublicAttestation(receipt.public_attestation.jws);
    if (parsed.ok && parsed.claims && trust.history && verifyPublicAttestationTrust(parsed, trust.history).ok) {
      const ref = parsed.claims.payment.ref;
      const split = splitRef(ref);
      return {
        chainId: split?.chainId ?? null,
        txRef: split && !split.solana ? evmHash(split.tx.startsWith('0x') || split.tx.startsWith('0X') ? split.tx : `0x${split.tx}`) : (split?.tx ?? null),
        asset: split && !split.solana ? evmAddr(parsed.claims.payment.asset) : parsed.claims.payment.asset,
        payer: null,
        gross: grossAmount(parsed.claims.payment.gross_amount),
        solana: split?.solana ?? false,
        authNonce: null,
        authNonceBad: false,
        transferNullifier: null,
        transferAmount: null,
        transferIxBad: Object.prototype.hasOwnProperty.call(
          plain(receipt.payment) ? receipt.payment : {},
          'transfer_ix',
        ),
      };
    }
  }
  return null;
}

function readTransferIx(
  payment: Record<string, unknown>,
  receipt: Record<string, unknown>,
  solana: boolean,
  txRef: string | null,
  asset: string | null,
): { transferNullifier: string | null; transferAmount: string | null; transferIxBad: boolean } {
  const signedIx = transferIxFromPayment(payment);
  const outerPayment = plain(receipt.payment) ? receipt.payment : null;
  const outerIx = outerPayment ? transferIxFromPayment(outerPayment) : undefined;
  if (signedIx === undefined && outerIx === undefined) {
    return { transferNullifier: null, transferAmount: null, transferIxBad: false };
  }
  const inspected = inspectReceiptTransferIx({
    paymentRef: typeof payment.ref === 'string' ? payment.ref : null,
    asset: typeof payment.asset === 'string' ? payment.asset : asset,
    signedTransferIx: signedIx,
    outerTransferIx: outerIx,
  });
  if (!inspected.ok || !inspected.locator || !inspected.signature || !solana || !txRef) {
    return { transferNullifier: null, transferAmount: null, transferIxBad: true };
  }
  return {
    transferNullifier: deriveSolTransferNullifier({
      genesis: inspected.locator.genesis,
      signature: inspected.signature,
      top: inspected.locator.top,
      inner: inspected.locator.inner,
      mint: inspected.locator.mint,
      dest: inspected.locator.dest,
    }),
    transferAmount: inspected.locator.amount,
    transferIxBad: false,
  };
}

function holderIssuedAt(receipt: Record<string, unknown>, trust: Trust): string | null {
  const sig = plain(receipt.issuer_signature) ? receipt.issuer_signature : null;
  const jws = typeof sig?.jws === 'string' ? sig.jws : null;
  if (!jws) return null;
  const header = headerObject(jws);
  const kid = typeof header?.kid === 'string' ? header.kid : '';
  const jwk = findJwk(kid, trust);
  if (!jwk) return null;
  const verified = verifyIssuerJws(jws, jwk, { expectTyp: ISSUER_JWS_TYP.receipt });
  if (!verified.valid || !verified.payload) return null;
  const iat = verified.payload.iat;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return null;
  const ms = iat > 1e12 ? iat : iat * 1000;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function shellIssuedAt(receipt: Record<string, unknown>, trust: Trust): string | null {
  if (!plain(receipt.public_attestation) || typeof receipt.public_attestation.jws !== 'string') return null;
  const parsed = parsePublicAttestation(receipt.public_attestation.jws);
  if (!parsed.ok || !parsed.claims || !trust.history) return null;
  if (!verifyPublicAttestationTrust(parsed, trust.history).ok) return null;
  return parsed.claims.issued_at;
}

function paymentCheck(
  key: PaymentKey | null,
  derived: NodeView['payment'],
  shell: boolean,
): Fail | Gap | null {
  if (!key) return null;
  if (!derived) return { exit: 2, reason: 'lineage_payment_key_not_checkable' };
  const fold = !derived.solana;
  const cmp = (got: string, want: string | null): 'match' | 'miss' | 'gap' => {
    if (want == null) return 'gap';
    const left = fold ? got.toLowerCase() : got;
    const right = fold ? want.toLowerCase() : want;
    return left === right ? 'match' : 'miss';
  };
  const chain = derived.chainId == null ? 'gap' : (key.chain_id === derived.chainId ? 'match' : 'miss');
  const tx = cmp(key.tx_ref, derived.txRef);
  const asset = cmp(key.asset, derived.asset);
  const payer = cmp(key.payer, derived.payer);
  if (chain === 'miss' || tx === 'miss' || asset === 'miss' || payer === 'miss') {
    return { exit: 1, reason: 'lineage_payment_key_mismatch' };
  }
  if (key.auth_nonce != null && derived.authNonce != null && key.auth_nonce !== derived.authNonce) {
    return { exit: 1, reason: 'lineage_payment_key_mismatch' };
  }
  if (key.auth_nonce != null && derived.authNonce == null) {
    return { exit: 2, reason: 'lineage_payment_key_not_checkable' };
  }
  if (chain === 'gap' || tx === 'gap' || asset === 'gap' || payer === 'gap' || (shell && derived.payer == null)) {
    return { exit: 2, reason: 'lineage_payment_key_not_checkable' };
  }
  return null;
}

type SpendPayment = NonNullable<NodeView['payment']>;

function addSpend(
  spendMap: Map<string, { chain_id: string; asset: string; total: bigint; count: number }>,
  payment: SpendPayment,
): void {
  const key = `${payment.chainId}\n${payment.asset}`;
  const prior = spendMap.get(key) || { chain_id: payment.chainId!, asset: payment.asset!, total: 0n, count: 0 };
  prior.total += BigInt(payment.gross!);
  prior.count += 1;
  spendMap.set(key, prior);
}

function inspectSpendMembers(members: SpendPayment[]): { conflict: boolean; payerGap: boolean } {
  if (members.length === 0) return { conflict: false, payerGap: false };
  const first = members[0];
  const payers = new Set<string>();
  let hasNullPayer = first.payer == null;
  if (first.payer != null) payers.add(first.payer);
  let conflict = false;
  for (let i = 1; i < members.length; i += 1) {
    const payment = members[i];
    if (first.asset !== payment.asset || BigInt(first.gross!) !== BigInt(payment.gross!)) conflict = true;
    if (first.transferAmount != null && payment.transferAmount != null && first.transferAmount !== payment.transferAmount) {
      conflict = true;
    }
    if (payment.payer != null) payers.add(payment.payer);
    else hasNullPayer = true;
  }
  if (payers.size > 1) conflict = true;
  return { conflict, payerGap: !conflict && members.length > 1 && hasNullPayer };
}

function unsignedParentWarning(receipt: Record<string, unknown>, edges: LineageRow[], hash: string): boolean {
  const named: string[] = [];
  if (typeof receipt.parent_ref === 'string') named.push(receipt.parent_ref);
  if (plain(receipt.parent_ref) && typeof receipt.parent_ref.receipt_hash === 'string') named.push(receipt.parent_ref.receipt_hash);
  if (plain(receipt.lineage) && typeof receipt.lineage.parent_receipt_hash === 'string') {
    named.push(receipt.lineage.parent_receipt_hash);
  }
  if (Array.isArray(receipt.lineage)) {
    for (const item of receipt.lineage) {
      if (plain(item) && typeof item.parent_receipt_hash === 'string') named.push(item.parent_receipt_hash);
    }
  }
  if (named.length === 0) return false;
  const signed = edges.filter((edge) => edge.child.receipt_hash === hash).map((edge) => edge.parent.receipt_hash);
  return named.some((parent) => !signed.includes(parent.replace(/^0x/, '').toLowerCase()));
}

/**
 * The unsigned outer fields against the signed attestation, by the same
 * comparison a shell passed on its own gets. It runs offline because it needs
 * only the document. Other results of that check are not a lineage result.
 */
async function shellClaimsMismatch(receipt: Record<string, unknown>, history: IssuerHistoryDocument): Promise<boolean> {
  const { verifyPublicShell } = await import('./check-input.js');
  // A `payment` block is refused before the comparison. Lineage reports it itself.
  const { payment: _payment, ...shell } = receipt;
  const verdict = await withOffline(true, () => verifyPublicShell(shell, { history }));
  return verdict?.reason === 'claim_mismatch';
}

async function verifyCarriedReceipt(
  receipt: Record<string, unknown>,
  trust: Trust,
  allow: readonly string[] | null,
  offline: boolean,
): Promise<{ exit: 0 | 1 | 2; reason?: string }> {
  const issuer = plain(receipt.issuer_signature) ? receipt.issuer_signature : null;
  if (isReceiptShell(receipt)) {
    if (!plain(receipt.public_attestation) || typeof receipt.public_attestation.jws !== 'string') {
      return { exit: 2 };
    }
    const parsed = parsePublicAttestation(receipt.public_attestation.jws);
    if (!parsed.ok || !parsed.claims) return { exit: 1 };
    if (!trust.history) return { exit: 2 };
    const kid = typeof parsed.header?.kid === 'string' ? parsed.header.kid : '';
    if (allow && (!kid || !allow.includes(kid))) return { exit: 1 };
    const trusted = verifyPublicAttestationTrust(parsed, trust.history);
    if (!trusted.ok) return { exit: 1 };
    if (await shellClaimsMismatch(receipt, trust.history)) return { exit: 1, reason: 'claim_mismatch' };
    return { exit: 0 };
  }
  if (typeof issuer?.jws !== 'string') return { exit: 2 };
  const { verifyReceipt } = await import('./index.js');
  const historyKeys = (trust.history?.entries || []).map((entry) => entry.jwk).filter((jwk): jwk is Es256Jwk => isEs256PublicJwk(jwk));
  const jwkKeys = [...(trust.jwks?.keys || []), ...historyKeys];
  const historyKids = (trust.history?.entries || []).map((entry) => entry.kid).filter((kid): kid is string => typeof kid === 'string' && kid.length > 0);
  const trustedKids = allow ?? (historyKids.length ? historyKids : undefined);
  const result = await verifyReceipt(receipt as never, {
    offline,
    jwks: jwkKeys.length ? { keys: jwkKeys } : undefined,
    trustedKids,
    fetchJwks: false,
  });
  if (result.verdict?.exit_code === 1 || result.overall === 'failed') return { exit: 1 };
  const checks = result.verdict?.checks;
  if (checks && (checks.signature === 'fail' || checks.payment_binding === 'fail' || checks.shape === 'fail' || checks.key_window === 'fail')) {
    return { exit: 1 };
  }
  if (result.issuer_signature?.valid === false) return { exit: 1 };
  const kid = typeof result.issuer_signature?.kid === 'string'
    ? result.issuer_signature.kid
    : (typeof issuer?.kid === 'string' ? issuer.kid : '');
  const payload = result.issuer_signature?.payload;
  const issuedAt = payload && typeof payload === 'object' && 'iat' in payload
    ? (payload as { iat?: unknown }).iat
    : null;
  if (trust.history && kid) {
    const window = issuerKeyWindow(trust.history, kid, issuedAt);
    if (!window.ok) return { exit: 1 };
    if (retiredOpenEnded(trust.history, kid)) return { exit: 1 };
  }
  if (result.issuer_signature?.valid === true && result.issuer_signature.key_trusted !== false) return { exit: 0 };
  if (checks?.signature === 'pass' && checks.key_window !== 'fail') return { exit: 0 };
  return { exit: 2 };
}

function cycleOrDepth(
  root: string,
  edges: LineageRow[],
): Fail | { maxDepth: number } {
  const children = new Map<string, string[]>();
  const nodes = new Set<string>([root]);
  for (const edge of edges) {
    nodes.add(edge.parent.receipt_hash);
    nodes.add(edge.child.receipt_hash);
    const list = children.get(edge.parent.receipt_hash) || [];
    list.push(edge.child.receipt_hash);
    children.set(edge.parent.receipt_hash, list);
  }
  const color = new Map<string, 0 | 1 | 2>();
  for (const node of nodes) color.set(node, 0);
  const stack: Array<{ node: string; i: number }> = [];
  for (const start of nodes) {
    if (color.get(start) !== 0) continue;
    stack.push({ node: start, i: 0 });
    color.set(start, 1);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const kids = children.get(frame.node) || [];
      if (frame.i >= kids.length) {
        color.set(frame.node, 2);
        stack.pop();
        continue;
      }
      const next = kids[frame.i];
      frame.i += 1;
      const seen = color.get(next) ?? 0;
      if (seen === 1) return { exit: 1, reason: 'lineage_cycle_detected' };
      if (seen === 0) {
        color.set(next, 1);
        stack.push({ node: next, i: 0 });
      }
    }
  }
  const indegree = new Map<string, number>();
  for (const node of nodes) indegree.set(node, 0);
  for (const edge of edges) {
    indegree.set(edge.child.receipt_hash, (indegree.get(edge.child.receipt_hash) || 0) + 1);
  }
  const starts = new Set<string>([root]);
  for (const node of nodes) {
    if ((indegree.get(node) || 0) === 0) starts.add(node);
  }
  let maxDepth = 0;
  for (const start of starts) {
    const depthStack: Array<{ node: string; depth: number }> = [{ node: start, depth: 0 }];
    const walked = new Set<string>();
    while (depthStack.length) {
      const frame = depthStack.pop()!;
      if (start === root && frame.depth > maxDepth) maxDepth = frame.depth;
      if (frame.depth > MAX_DEPTH) return { exit: 1, reason: 'lineage_depth_exceeded' };
      if (walked.has(`${frame.node}:${frame.depth}`)) continue;
      walked.add(`${frame.node}:${frame.depth}`);
      for (const child of children.get(frame.node) || []) {
        depthStack.push({ node: child, depth: frame.depth + 1 });
      }
    }
  }
  return { maxDepth };
}

function reachable(root: string, edges: LineageRow[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const edge of edges) {
    const list = children.get(edge.parent.receipt_hash) || [];
    list.push(edge.child.receipt_hash);
    children.set(edge.parent.receipt_hash, list);
  }
  const seen = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const child of children.get(node) || []) stack.push(child);
  }
  return seen;
}

export function lineageExitCode(report: LineageReport): 0 | 1 | 2 {
  if (report.result === 'invalid') return 1;
  if (report.result === 'incomplete') return 2;
  return 0;
}

export async function evaluateLineage(input: LineageEvaluationInput): Promise<LineageReport> {
  const trust: Trust = { history: input.history ?? null, jwks: input.jwks ?? null };
  const allow = input.trustedKids ?? null;
  const offline = input.offline === true;
  const warnings: string[] = [];

  let bundleValue: unknown = input.bundle ?? null;
  if (input.bundleText != null) {
    const parsed = parseJson(input.bundleText, 'invalid_lineage_bundle_schema');
    if ('exit' in parsed) return emptyReport('invalid', parsed.reason);
    bundleValue = parsed.value;
  }
  if (!plain(bundleValue)) return emptyReport('invalid', 'invalid_lineage_bundle_schema');
  if (hasSurrogate(bundleValue) || nestDepth(bundleValue) > MAX_DEPTH) {
    return emptyReport('invalid', nestDepth(bundleValue) > MAX_DEPTH ? 'lineage_input_limit_exceeded' : 'invalid_lineage_bundle_schema');
  }
  if (!sameKeys(bundleValue, BUNDLE_KEYS)) return emptyReport('invalid', 'invalid_lineage_bundle_schema');
  if (bundleValue.schema !== BUNDLE_SCHEMA || !safeInt(bundleValue.bundle_version, 1)) {
    return emptyReport('invalid', 'invalid_lineage_bundle_schema');
  }
  const root = hex64(bundleValue.root_receipt_hash);
  if (!root || !utcSecond(bundleValue.exported_at)) return emptyReport('invalid', 'invalid_lineage_bundle_schema');
  if (!Array.isArray(bundleValue.receipts) || !Array.isArray(bundleValue.edges) || !Array.isArray(bundleValue.opaque_nodes)) {
    return emptyReport('invalid', 'invalid_lineage_bundle_schema');
  }
  if (bundleValue.receipts.length > MAX_LIST || bundleValue.edges.length > MAX_LIST || bundleValue.opaque_nodes.length > MAX_LIST) {
    return emptyReport('invalid', 'lineage_input_limit_exceeded', { root_receipt_hash: root });
  }

  const receipts = new Map<string, ReceiptWrap>();
  for (const item of bundleValue.receipts) {
    if (!plain(item) || !sameKeys(item, RECEIPT_WRAP_KEYS) || !plain(item.receipt)) {
      return emptyReport('invalid', 'invalid_lineage_bundle_schema', { root_receipt_hash: root });
    }
    const hash = hex64(item.receipt_hash);
    if (!hash) return emptyReport('invalid', 'invalid_lineage_bundle_schema', { root_receipt_hash: root });
    const prior = receipts.get(hash);
    if (prior) {
      if (jcsCanonicalize(prior.receipt) !== jcsCanonicalize(item.receipt)) {
        return emptyReport('invalid', 'lineage_conflicting_receipt', { root_receipt_hash: root });
      }
      continue;
    }
    receipts.set(hash, { receipt_hash: hash, receipt: item.receipt });
  }

  const opaque = new Map<string, OpaqueNode>();
  for (const item of bundleValue.opaque_nodes) {
    if (!plain(item) || !sameKeys(item, OPAQUE_KEYS)) {
      return emptyReport('invalid', 'invalid_lineage_bundle_schema', { root_receipt_hash: root });
    }
    const hash = hex64(item.receipt_hash);
    if (!hash || item.node_status !== 'cross_book_opaque') {
      return emptyReport('invalid', 'invalid_lineage_bundle_schema', { root_receipt_hash: root });
    }
    if (item.book_ref !== null && !hex32(item.book_ref)) {
      return emptyReport('invalid', 'invalid_lineage_bundle_schema', { root_receipt_hash: root });
    }
    const node: OpaqueNode = { receipt_hash: hash, book_ref: item.book_ref as string | null, node_status: 'cross_book_opaque' };
    const prior = opaque.get(hash);
    if (!prior) {
      opaque.set(hash, node);
      continue;
    }
    if (prior.book_ref === node.book_ref) continue;
    if (prior.book_ref == null && node.book_ref != null) {
      opaque.set(hash, node);
      continue;
    }
    if (prior.book_ref != null && node.book_ref == null) continue;
    return emptyReport('invalid', 'invalid_lineage_bundle_schema', { root_receipt_hash: root });
  }

  const parsedRows: LineageRow[] = [];
  const originalRows: Record<string, unknown>[] = [];
  for (const item of bundleValue.edges) {
    const parsed = parseRow(item);
    if (!('ok' in parsed)) return emptyReport('invalid', parsed.reason, { root_receipt_hash: root });
    try {
      if (Buffer.byteLength(jcsCanonicalize(item)) > MAX_EDGE_BYTES) {
        return emptyReport('invalid', 'lineage_input_limit_exceeded', { root_receipt_hash: root });
      }
    } catch {
      return emptyReport('invalid', 'invalid_lineage_schema', { root_receipt_hash: root });
    }
    parsedRows.push(parsed.row);
    originalRows.push(item as Record<string, unknown>);
  }

  for (let i = 0; i < parsedRows.length; i += 1) {
    const row = parsedRows[i];
    let canonical = '';
    try {
      canonical = signingBytes(originalRows[i], ['row_hash', 'signature']);
    } catch {
      return emptyReport('invalid', 'invalid_lineage_schema', { root_receipt_hash: root });
    }
    if (sha256Hex(canonical) !== row.row_hash) {
      return emptyReport('invalid', 'row_hash_mismatch', { root_receipt_hash: root });
    }
    const header = headerObject(row.signature.jws);
    if (!header || header.alg !== row.signature.alg || header.kid !== row.signature.kid) {
      return emptyReport('invalid', 'signature_invalid', { root_receipt_hash: root });
    }
    const trusted = trustKid(row.signature.kid, row.issued_at, trust, allow);
    if (!('ok' in trusted)) return emptyReport('invalid', trusted.reason, { root_receipt_hash: root });
    const verified = verifyEs256(row.signature.jws, trusted.jwk, ISSUER_JWS_TYP.lineageRow, canonical);
    if (!('ok' in verified)) {
      const reason = verified.reason === 'unsupported_alg' ? 'signature_invalid' : verified.reason;
      return emptyReport('invalid', reason, { root_receipt_hash: root });
    }
  }

  let fileHead: VerifiedHead | null = null;
  let headValue: unknown = input.signedHead ?? null;
  if (input.signedHeadText != null) {
    const parsed = parseJson(input.signedHeadText, 'signature_invalid');
    if ('exit' in parsed) return emptyReport('invalid', parsed.reason, { root_receipt_hash: root });
    headValue = parsed.value;
  }
  if (headValue != null) {
    if (hasSurrogate(headValue) || nestDepth(headValue) > MAX_DEPTH) {
      return emptyReport('invalid', nestDepth(headValue) > MAX_DEPTH ? 'lineage_input_limit_exceeded' : 'signature_invalid', { root_receipt_hash: root });
    }
    const checked = verifySignedHead(headValue, trust, allow);
    if (!('ok' in checked)) return emptyReport('invalid', checked.reason, { root_receipt_hash: root });
    fileHead = checked.head;
  }

  const byId = new Map<string, LineageRow>();
  for (const row of parsedRows) {
    const prior = byId.get(row.edge_id);
    if (!prior) {
      byId.set(row.edge_id, row);
      continue;
    }
    if (prior.row_hash !== row.row_hash) {
      return emptyReport('invalid', 'lineage_equivocating_edge_id', { root_receipt_hash: root });
    }
  }
  const uniqueById = [...byId.values()];
  const byPair = new Map<string, LineageRow>();
  for (const row of uniqueById) {
    const pair = `${row.parent.receipt_hash}\n${row.child.receipt_hash}`;
    const prior = byPair.get(pair);
    if (!prior) {
      byPair.set(pair, row);
      continue;
    }
    if (semanticKey(prior) !== semanticKey(row)) {
      return emptyReport('invalid', 'lineage_equivocating_edge', { root_receipt_hash: root });
    }
  }
  const edges = [...byPair.values()];
  const parentOf = new Map<string, string>();
  for (const edge of edges) {
    const prior = parentOf.get(edge.child.receipt_hash);
    if (prior && prior !== edge.parent.receipt_hash) {
      return emptyReport('invalid', 'lineage_conflicting_parent', { root_receipt_hash: root });
    }
    parentOf.set(edge.child.receipt_hash, edge.parent.receipt_hash);
  }

  const graph = cycleOrDepth(root, edges);
  if ('exit' in graph) return emptyReport('invalid', graph.reason, { root_receipt_hash: root });

  if (input.receipt != null) {
    const join = deriveJoin(input.receipt, trust, null, offline);
    if (join.hard) return emptyReport('invalid', 'lineage_receipt_binding_mismatch', { root_receipt_hash: root });
    let leaf = join.leaf;
    if (fileHead && plain(input.receipt)) {
      const embedded = plain(input.receipt.inclusion) ? input.receipt.inclusion.signed_head : null;
      if (embedded == null) {
        const attested = attestedIndex(input.receipt, trust);
        const index = listedIndex(input.receipt, attested);
        if (index && typeof index === 'object' && 'exit' in index) {
          return emptyReport('invalid', index.reason, { root_receipt_hash: root });
        }
        if (!leaf) {
          const derived = leafAgainstHead(input.receipt, fileHead, index as number | null);
          if (derived && typeof derived === 'object' && 'exit' in derived) {
            return emptyReport('invalid', derived.reason, { root_receipt_hash: root });
          }
          if (typeof derived === 'string') leaf = derived;
        }
      }
    }
    let matched = leaf ? receipts.get(leaf) : undefined;
    if (!matched && plain(input.receipt)) {
      const canon = jcsCanonicalize(input.receipt);
      for (const wrap of receipts.values()) {
        if (jcsCanonicalize(wrap.receipt) === canon) {
          matched = wrap;
          break;
        }
      }
    }
    if (!matched || (leaf && matched.receipt_hash !== leaf)) {
      return emptyReport('invalid', 'lineage_receipt_binding_mismatch', { root_receipt_hash: root });
    }
  }

  let fail: Fail | null = null;
  let gap: Gap | null = null;
  const nodes = new Map<string, NodeView>();
  const hashes = new Set<string>([root, ...receipts.keys(), ...opaque.keys()]);
  for (const edge of edges) {
    hashes.add(edge.parent.receipt_hash);
    hashes.add(edge.child.receipt_hash);
  }

  for (const hash of hashes) {
    const wrap = receipts.get(hash) || null;
    const opac = opaque.get(hash) || null;
    const view: NodeView = {
      hash,
      receipt: wrap?.receipt ?? null,
      opaque: opac,
      present: !!wrap,
      verified: false,
      exit: 2,
      leaf: null,
      taskId: null,
      payment: null,
      holderTime: null,
      shellTime: null,
      holder: false,
      shell: false,
    };
    if (!wrap) {
      nodes.set(hash, view);
      continue;
    }
    const receipt = wrap.receipt;
    const checked = await verifyCarriedReceipt(receipt, trust, allow, offline);
    view.exit = checked.exit;
    if (checked.exit === 1 && !fail) fail = { exit: 1, reason: checked.reason ?? 'signature_invalid' };
    if (checked.exit === 2 && !gap) gap = { exit: 2, reason: 'receipt_hash_unavailable' };

    const embedded = plain(receipt.inclusion) ? receipt.inclusion.signed_head : null;
    if (fileHead && embedded != null) {
      const embeddedHead = verifySignedHead(embedded, trust, allow);
      if (!('ok' in embeddedHead)) {
        if (!fail) fail = embeddedHead;
      } else if (!headsAgree(fileHead, embeddedHead.head) && !fail) {
        fail = { exit: 1, reason: 'lineage_signed_head_mismatch' };
      }
    }

    const join = deriveJoin(receipt, trust, null, offline);
    if (join.hard) {
      if (!fail) fail = { exit: 1, reason: join.reason === 'identity_row_binding_mismatch' ? 'lineage_receipt_binding_mismatch' : join.reason };
    } else {
      view.leaf = join.leaf;
      view.taskId = join.taskId;
    }

    if (fileHead && embedded == null) {
      const attested = attestedIndex(receipt, trust);
      const index = listedIndex(receipt, attested);
      if (index && typeof index === 'object' && 'exit' in index) {
        if (!fail) fail = index;
      } else if (!view.leaf) {
        const leaf = leafAgainstHead(receipt, fileHead, index as number | null);
        if (leaf && typeof leaf === 'object' && 'exit' in leaf) {
          if (!fail) fail = leaf;
        } else if (typeof leaf === 'string') {
          view.leaf = leaf;
        }
      }
    }

    if (view.leaf && wrap.receipt_hash !== view.leaf && !fail) {
      fail = { exit: 1, reason: 'lineage_receipt_binding_mismatch' };
    }
    if (!view.leaf && wrap) {
      if (!gap) gap = { exit: 2, reason: 'receipt_hash_unavailable' };
    } else if (view.leaf && checked.exit === 0 && !fail) {
      view.verified = true;
    }

    view.payment = readSignedPayment(receipt, trust);
    view.holder = typeof (receipt.issuer_signature as { jws?: unknown } | undefined)?.jws === 'string';
    view.shell = plain(receipt.public_attestation);
    view.holderTime = view.holder ? holderIssuedAt(receipt, trust) : null;
    view.shellTime = view.shell ? shellIssuedAt(receipt, trust) : null;
    if (unsignedParentWarning(receipt, edges, hash) && !warnings.includes('lineage_unsigned_parent_ignored')) {
      warnings.push('lineage_unsigned_parent_ignored');
    }
    nodes.set(hash, view);
  }

  for (const edge of edges) {
    for (const end of [edge.parent, edge.child]) {
      const opac = opaque.get(end.receipt_hash);
      if (opac && end.book_ref && opac.book_ref && end.book_ref !== opac.book_ref && !fail) {
        fail = { exit: 1, reason: 'lineage_book_ref_contradiction' };
      }
      const node = nodes.get(end.receipt_hash);
      if (!node?.present || !node.verified) continue;
      if (end.task_id != null && node.taskId && end.task_id !== node.taskId && !fail) {
        fail = { exit: 1, reason: 'lineage_receipt_binding_mismatch' };
      }
      const pay = paymentCheck(end.payment_key, node.payment, node.shell && !node.holder);
      if (pay && pay.exit === 1 && !fail) fail = pay;
      if (pay && pay.exit === 2 && !gap) gap = pay;
    }
  }

  const referencedOpaque = new Set<string>();
  for (const edge of edges) {
    referencedOpaque.add(edge.parent.receipt_hash);
    referencedOpaque.add(edge.child.receipt_hash);
  }
  for (const hash of opaque.keys()) {
    if (!referencedOpaque.has(hash) && !gap) gap = { exit: 2, reason: 'lineage_disconnected_subgraph' };
  }

  const reach = reachable(root, edges);
  for (const hash of hashes) {
    if (hash !== root && !reach.has(hash) && !gap) gap = { exit: 2, reason: 'lineage_disconnected_subgraph' };
  }

  const rootPresent = receipts.has(root);
  if (!rootPresent && !gap) gap = { exit: 2, reason: 'lineage_incomplete' };

  let missing = 0;
  let verifiedCount = 0;
  let opaqueCount = 0;
  for (const hash of hashes) {
    const node = nodes.get(hash)!;
    if (node.verified) verifiedCount += 1;
    if (!node.present && node.opaque) opaqueCount += 1;
    if (!node.present) missing += 1;
    if (!node.present && !node.opaque && !gap) gap = { exit: 2, reason: 'lineage_incomplete' };
    if (!node.present && node.opaque && !gap) gap = { exit: 2, reason: 'lineage_cross_book_unverified' };
  }

  const unconfirmedIds: string[] = [];
  let boundLater = 0;
  let crossBook = 0;
  const anomalies: LineageReport['order_anomalies'] = [];
  for (const edge of edges) {
    if (edge.timing === 'bound_later') boundLater += 1;
    if (edge.cross_book) crossBook += 1;
    if (edge.parent_consent === 'unconfirmed') {
      unconfirmedIds.push(edge.edge_id);
      if (!gap) gap = { exit: 2, reason: 'lineage_cross_book_unverified' };
    }
    const parent = nodes.get(edge.parent.receipt_hash);
    const child = nodes.get(edge.child.receipt_hash);
    if (!parent?.present || !child?.present) {
      if (!gap) gap = { exit: 2, reason: 'lineage_incomplete' };
      continue;
    }
    let parentTime: string | null = null;
    let childTime: string | null = null;
    if (parent.holder && child.holder && parent.holderTime && child.holderTime) {
      parentTime = parent.holderTime;
      childTime = child.holderTime;
    } else if (!parent.holder && !child.holder && parent.shellTime && child.shellTime) {
      parentTime = parent.shellTime;
      childTime = child.shellTime;
    } else if (!warnings.includes('lineage_order_not_checkable')) {
      warnings.push('lineage_order_not_checkable');
    }
    if (parentTime && childTime && Date.parse(parentTime) > Date.parse(childTime)) {
      anomalies.push({ edge_id: edge.edge_id, parent_time: parentTime, child_time: childTime });
    }
  }
  if (anomalies.length && !gap) gap = { exit: 2, reason: 'lineage_order_anomaly' };

  const spendMap = new Map<string, { chain_id: string; asset: string; total: bigint; count: number }>();
  const spendGroups = new Map<string, SpendPayment[]>();
  for (const hash of reach) {
    const node = nodes.get(hash);
    if (node?.verified && node.payment?.authNonceBad && !fail) {
      fail = { exit: 1, reason: 'lineage_payment_nonce_malformed' };
    }
    if (node?.verified && node.payment?.transferIxBad && !fail) {
      fail = { exit: 1, reason: 'lineage_transfer_ix_invalid' };
    }
    if (!node?.verified || !node.payment?.chainId || !node.payment.asset || node.payment.gross == null) continue;
    if (node.payment.txRef) {
      const spendId = node.payment.transferNullifier
        ? `sol-ix\n${node.payment.transferNullifier}`
        : `${node.payment.chainId}\n${node.payment.txRef}`;
      const group = spendGroups.get(spendId) || [];
      group.push(node.payment);
      spendGroups.set(spendId, group);
      continue;
    }
    addSpend(spendMap, node.payment);
  }
  const locatorTx = new Set<string>();
  const bareTx = new Set<string>();
  for (const members of spendGroups.values()) {
    for (const payment of members) {
      if (!payment.chainId || !payment.txRef) continue;
      const txId = `${payment.chainId}\n${payment.txRef}`;
      if (payment.transferNullifier) locatorTx.add(txId);
      else bareTx.add(txId);
    }
  }
  for (const txId of locatorTx) {
    if (bareTx.has(txId) && !fail) fail = { exit: 1, reason: 'lineage_payment_conflict' };
  }
  for (const members of spendGroups.values()) {
    const nonced = members.filter((payment) => payment.authNonce != null);
    const plain = members.filter((payment) => payment.authNonce == null);
    if (plain.length === 0) {
      const buckets = new Map<string, SpendPayment[]>();
      for (const payment of nonced) {
        const bucket = buckets.get(payment.authNonce!) || [];
        bucket.push(payment);
        buckets.set(payment.authNonce!, bucket);
      }
      for (const bucket of buckets.values()) {
        const seen = inspectSpendMembers(bucket);
        if (seen.conflict && !fail) fail = { exit: 1, reason: 'lineage_payment_conflict' };
        if (seen.payerGap && !gap) gap = { exit: 2, reason: 'lineage_payment_payer_not_checkable' };
        addSpend(spendMap, bucket[0]);
      }
      continue;
    }
    if (nonced.length === 0) {
      const seen = inspectSpendMembers(plain);
      if (seen.conflict && !fail) fail = { exit: 1, reason: 'lineage_payment_conflict' };
      if (seen.payerGap && !gap) gap = { exit: 2, reason: 'lineage_payment_payer_not_checkable' };
      addSpend(spendMap, plain[0]);
      continue;
    }
    const buckets = new Map<string, SpendPayment[]>();
    for (const payment of nonced) {
      const bucket = buckets.get(payment.authNonce!) || [];
      bucket.push(payment);
      buckets.set(payment.authNonce!, bucket);
    }
    for (const bucket of buckets.values()) {
      const seen = inspectSpendMembers(bucket);
      if (seen.conflict && !fail) fail = { exit: 1, reason: 'lineage_payment_conflict' };
    }
    const plainSeen = inspectSpendMembers(plain);
    if (plainSeen.conflict && !fail) fail = { exit: 1, reason: 'lineage_payment_conflict' };
    addSpend(spendMap, members[0]);
    if (!gap) gap = { exit: 2, reason: 'lineage_payment_nonce_mixed' };
  }
  const spend_by_asset = [...spendMap.values()]
    .sort((a, b) => a.chain_id.localeCompare(b.chain_id) || a.asset.localeCompare(b.asset))
    .map((row) => ({
      chain_id: row.chain_id,
      asset: row.asset,
      total_gross_atomic: row.total.toString(),
      receipt_count: row.count,
    }));

  const extra: Partial<LineageReport> = {
    root_receipt_hash: root,
    node_count: hashes.size,
    verified_receipt_count: verifiedCount,
    opaque_node_count: opaqueCount,
    missing_receipt_count: missing,
    edge_count: edges.length,
    bound_later_edge_count: boundLater,
    cross_book_edge_count: crossBook,
    unconfirmed_parent_edge_count: unconfirmedIds.length,
    unconfirmed_edge_ids: unconfirmedIds,
    order_anomaly_count: anomalies.length,
    order_anomalies: anomalies,
    warnings,
    max_depth: graph.maxDepth,
    spend_by_asset,
  };

  if (fail) return emptyReport('invalid', fail.reason, extra);
  if (!rootPresent) return emptyReport('incomplete', 'lineage_incomplete', extra);
  if (gap) return emptyReport('incomplete', gap.reason, extra);
  return emptyReport('verified', null, extra);
}
