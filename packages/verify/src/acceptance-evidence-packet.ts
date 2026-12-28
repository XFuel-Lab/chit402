/**
 * Read-only verifier for chit402.acceptance_evidence_packet.v1.
 *
 * The packet carries a receipt JWS and the Phase 1 buyer-acceptance rows
 * for that receipt. Row signatures, payer binding, and receipt_ref checks
 * reuse evaluateBuyerAcceptance. The reader re-derives state from those
 * rows and the named clock; a claimed derived_state is never trusted.
 * An issuer-signed resolution is a record only: it never moves release_hint.
 */

import {
  ACCEPTANCE_SCHEMA,
  DISPUTE_SCHEMA,
  RESOLUTION_SCHEMA,
  REVERSAL_SCHEMA,
  TIMEOUT_LABEL,
  canonicalHex32,
  canonicalJson,
  canonicalLogIndex,
  canonicalPaymentRef,
  canonicalTxHash,
  evaluateBuyerAcceptance,
  offerWindowFromReceipt,
  receiptRefFromJws,
  rowDigestOf,
  sha256Hex,
  type AcceptancePaymentRef,
  type BuyerAcceptanceReport,
} from './buyer-acceptance.js';
import { issuerKeyWindow, type IssuerHistoryDocument } from './issuer-history.js';
import {
  DEFAULT_TRUSTED_ISSUER_KIDS,
  isCanonicalCompactEs256,
  isEs256PublicJwk,
  jwkThumbprint,
  readJwsHeader,
  verifyIssuerJws,
  type Es256Jwk,
} from './jws.js';
import { isOffline, withOffline } from './offline.js';
import { parseBasePaymentRef } from './base-payer.js';
import { decodeJwsPayload } from './payer.js';
import { prepareExternalText } from './v13/json-keys.js';
import {
  readFinalizedHead,
  readFinalizedPayment,
  type BuyerAcceptanceChainReader,
} from './buyer-acceptance-chain.js';

export const ACCEPTANCE_EVIDENCE_PACKET_SCHEMA = 'chit402.acceptance_evidence_packet.v1';
export const ISSUER_ACCEPTANCE_PACKET_TYP = 'chit402-acceptance-evidence-packet+jwt';
export const PACKET_ISSUER_ATTESTS = 'these are the rows in the book for this receipt at this time';
export const PACKET_TIMEOUT_LABEL = 'silence: the seller window passed with no answer';
export const PACKET_OFFLINE_LABEL = 'ACCEPTANCE_PACKET_SIGNED_NOT_CHAIN_CHECKED';

export const PACKET_DERIVED_STATES = Object.freeze([
  'accepted',
  'timed_out_released',
  'unaccepted',
  'disputed',
  'reversed',
] as const);
export const PACKET_RELEASE_HINTS = Object.freeze([
  'release_to_seller',
  'refund_to_buyer',
  'frozen',
  'none',
] as const);
export const PACKET_TRIGGERS = Object.freeze([
  'acceptance',
  'timeout',
  'dispute_resolution',
  'reversal',
  'none',
] as const);

const ROW_SCHEMAS = new Set([ACCEPTANCE_SCHEMA, DISPUTE_SCHEMA, RESOLUTION_SCHEMA, REVERSAL_SCHEMA]);
const DERIVED_SET = new Set<string>(PACKET_DERIVED_STATES);
const HINT_SET = new Set<string>(PACKET_RELEASE_HINTS);
const TRIGGER_SET = new Set<string>(PACKET_TRIGGERS);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 4096;

export type PacketDerivedState = typeof PACKET_DERIVED_STATES[number];
export type PacketReleaseHint = typeof PACKET_RELEASE_HINTS[number];
export type PacketTrigger = typeof PACKET_TRIGGERS[number];

export interface PacketClock {
  source: string;
  timestamp: number | null;
  block_number: number | null;
  block_hash: string | null;
}

export interface PacketTriggerRef {
  kind: PacketTrigger;
  row_digest: string | null;
  block_number: number | null;
  block_hash: string | null;
}

export interface PacketResolutionRecord {
  row_digest: string;
  resolution: string;
  buyer_cosigned: boolean;
  points_to: string | null;
}

export interface AcceptanceEvidencePacketReport {
  result: 'verified' | 'invalid' | 'could_not_check';
  exit_code: 0 | 1 | 2;
  reason: string | null;
  label: string | null;
  schema: string | null;
  receipt_ref: string | null;
  derived_state: PacketDerivedState | null;
  derived_label: string | null;
  release_hint: PacketReleaseHint;
  trigger: PacketTriggerRef;
  clock: PacketClock | null;
  terms_digest: string | null;
  row_count: number;
  resolutions: PacketResolutionRecord[];
  acceptance_bytes_sha256: string | null;
  packet_digest: string | null;
  issuer_attests: string | null;
  rows_report: BuyerAcceptanceReport | null;
}

export interface AcceptanceEvidencePacketInput {
  document?: unknown;
  packetText?: string | null;
  history?: IssuerHistoryDocument | null;
  jwks?: { keys?: Es256Jwk[] } | null;
  trustedKids?: readonly string[] | null;
  offline?: boolean;
  rpcUrl?: string | null;
  reader?: BuyerAcceptanceChainReader;
  receipt_jws?: string | null;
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

interface DerivedPacket {
  derived_state: PacketDerivedState;
  derived_label: string;
  release_hint: PacketReleaseHint;
  trigger: PacketTriggerRef;
  clock: PacketClock;
  resolutions: PacketResolutionRecord[];
  acceptance_bytes_sha256: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function failReport(
  exit: 1 | 2,
  reason: string,
  extra: Partial<AcceptanceEvidencePacketReport> = {},
): AcceptanceEvidencePacketReport {
  return {
    result: exit === 1 ? 'invalid' : 'could_not_check',
    exit_code: exit,
    reason,
    label: extra.label ?? null,
    schema: extra.schema ?? null,
    receipt_ref: extra.receipt_ref ?? null,
    derived_state: extra.derived_state ?? null,
    derived_label: extra.derived_label ?? null,
    release_hint: 'none',
    trigger: extra.trigger ?? { kind: 'none', row_digest: null, block_number: null, block_hash: null },
    clock: extra.clock ?? null,
    terms_digest: extra.terms_digest ?? null,
    row_count: extra.row_count ?? 0,
    resolutions: extra.resolutions ?? [],
    acceptance_bytes_sha256: extra.acceptance_bytes_sha256 ?? null,
    packet_digest: extra.packet_digest ?? null,
    issuer_attests: extra.issuer_attests ?? null,
    rows_report: extra.rows_report ?? null,
  };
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

function safeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function packetBody(packet: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(packet)) {
    if (key === 'issuer_jws') continue;
    copy[key] = packet[key];
  }
  return copy;
}

/** Canonical SHA-256 hex of the packet body with issuer_jws omitted. */
export function canonicalAcceptancePacketDigest(packet: unknown): string | null {
  if (!isPlainObject(packet)) return null;
  try {
    return sha256Hex(Buffer.from(canonicalJson(packetBody(packet)), 'utf8'));
  } catch {
    return null;
  }
}

export function parseAcceptanceEvidencePacketText(
  text: string,
): { ok: true; document: unknown } | { ok: false; reason: string } {
  if (typeof text !== 'string') return { ok: false, reason: 'packet_unreadable' };
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return { ok: false, reason: 'packet_input_limit_exceeded' };
  const prepared = prepareExternalText(text);
  if (prepared.utf8Replaced || prepared.scan.duplicate || prepared.scan.loneSurrogate || prepared.scan.unscannable) {
    return { ok: false, reason: 'packet_unreadable' };
  }
  try {
    return { ok: true, document: JSON.parse(prepared.text) as unknown };
  } catch {
    return { ok: false, reason: 'packet_unreadable' };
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

/** Strip terminal escapes, ASCII controls, and Unicode bidi overrides. */
export function sanitizePacketText(value: string): string {
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b./g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
}

function receivedAtMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function packetIssuedAt(packet: Record<string, unknown>): string | null {
  if (typeof packet.issued_at === 'string' && packet.issued_at.trim() !== '') return packet.issued_at;
  if (isPlainObject(packet.clock) && typeof packet.clock.issued_at === 'string' && packet.clock.issued_at.trim() !== '') {
    return packet.clock.issued_at;
  }
  return null;
}

function verifyPacketIssuer(
  packet: Record<string, unknown>,
  digest: string,
  trust: Trust,
): { ok: true; attests: string } | { ok: false; reason: string } {
  if (typeof packet.issuer_jws !== 'string' || packet.issuer_jws.length === 0) {
    return { ok: false, reason: 'issuer_jws_required' };
  }
  if (!isCanonicalCompactEs256(packet.issuer_jws)) return { ok: false, reason: 'issuer_jws_invalid' };
  const header = readJwsHeader(packet.issuer_jws);
  const kid = typeof header?.kid === 'string' ? header.kid : '';
  if (!kid) return { ok: false, reason: 'issuer_jws_invalid' };
  const at = packetIssuedAt(packet);
  if (!at) return { ok: false, reason: 'issued_at_required' };
  const trusted = trustKid(kid, at, trust);
  if (!trusted.ok) return trusted;
  const verified = verifyIssuerJws(packet.issuer_jws, trusted.jwk, { expectTyp: [ISSUER_ACCEPTANCE_PACKET_TYP] });
  if (!verified.valid || !verified.payload) return { ok: false, reason: verified.reason || 'issuer_jws_invalid' };
  const claims = verified.payload;
  if (claims.schema !== ACCEPTANCE_EVIDENCE_PACKET_SCHEMA) return { ok: false, reason: 'issuer_claim_mismatch' };
  if (canonicalHex32(claims.packet_digest) !== digest) return { ok: false, reason: 'issuer_claim_mismatch' };
  if (canonicalHex32(claims.receipt_ref) !== canonicalHex32(packet.receipt_ref)) {
    return { ok: false, reason: 'issuer_claim_mismatch' };
  }
  if (claims.attests !== PACKET_ISSUER_ATTESTS) return { ok: false, reason: 'issuer_claim_mismatch' };
  return { ok: true, attests: PACKET_ISSUER_ATTESTS };
}

function namedClock(
  packet: Record<string, unknown>,
  input: AcceptanceEvidencePacketInput,
  rows: Record<string, unknown>[],
): { clock: PacketClock; finalized: { number?: number; hash?: string; timestamp?: number } | null } {
  const fromInput = input.finalized_block;
  const fromPacket = isPlainObject(packet.clock) ? packet.clock : isPlainObject(packet.finalized_block) ? packet.finalized_block : null;
  const fromRow = rows.map((row) => row.finalized_block).find(isPlainObject) || null;
  const sourceBlock = (fromInput || fromPacket || fromRow) as Record<string, unknown> | null;
  const timestamp = safeInt(sourceBlock?.timestamp ?? (isPlainObject(packet.clock) ? packet.clock.timestamp : null));
  const blockNumber = safeInt(sourceBlock?.number ?? sourceBlock?.block_number);
  const blockHash = typeof (sourceBlock?.hash ?? sourceBlock?.block_hash) === 'string'
    ? String(sourceBlock?.hash ?? sourceBlock?.block_hash)
    : null;
  const rawSource = fromInput
    ? 'caller_finalized_block'
    : fromPacket
      ? (typeof (fromPacket as { source?: unknown }).source === 'string'
        ? String((fromPacket as { source?: unknown }).source)
        : 'packet_clock')
      : fromRow
        ? 'row_finalized_block'
        : 'unnamed';
  const source = sanitizePacketText(rawSource) || 'unnamed';
  return {
    clock: {
      source,
      timestamp,
      block_number: blockNumber,
      block_hash: blockHash,
    },
    finalized: sourceBlock
      ? { number: blockNumber ?? undefined, hash: blockHash ?? undefined, timestamp: timestamp ?? undefined }
      : null,
  };
}

function paymentBlockOf(
  packet: Record<string, unknown>,
  input: AcceptanceEvidencePacketInput,
  rows: Record<string, unknown>[],
): { number?: number; hash?: string; timestamp?: number } | null {
  if (input.payment_block) return input.payment_block;
  if (isPlainObject(packet.payment_block)) return packet.payment_block as { number?: number; hash?: string; timestamp?: number };
  const fromRow = rows.map((row) => row.payment_block).find(isPlainObject);
  return fromRow ? fromRow as { number?: number; hash?: string; timestamp?: number } : null;
}

function packetWindowPresent(packet: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(packet, 'offer_window_s')
    && packet.offer_window_s != null
    && packet.offer_window_s !== '';
}

function offerWindowOf(
  input: AcceptanceEvidencePacketInput,
  receiptClaims: Record<string, unknown> | null,
): number | null {
  const fromInput = windowSeconds(input.offer_window_s);
  if (fromInput != null) return fromInput;
  return offerWindowFromReceipt(receiptClaims);
}

function offerWindowMismatch(
  packet: Record<string, unknown>,
  receiptClaims: Record<string, unknown> | null,
): boolean {
  if (!packetWindowPresent(packet)) return false;
  const fromPacket = windowSeconds(packet.offer_window_s);
  const fromReceipt = offerWindowFromReceipt(receiptClaims);
  if (fromPacket == null) return true;
  return fromPacket !== fromReceipt;
}

function journalOrdered(rows: Record<string, unknown>[]): boolean {
  let previous: number | null = null;
  for (const row of rows) {
    const at = receivedAtMs(row.received_at);
    if (at == null) return false;
    if (previous != null && at < previous) return false;
    previous = at;
  }
  return true;
}

function buyerCosigned(row: Record<string, unknown>): boolean {
  return typeof row.buyer_sig === 'string' && row.buyer_sig.length > 0;
}

function resolutionsFor(rows: Record<string, unknown>[], disputeDigest: string): Record<string, unknown>[] {
  return rows.filter((row) => row.schema === RESOLUTION_SCHEMA && canonicalHex32(row.points_to) === disputeDigest);
}

function latestBuyerResolution(rows: Record<string, unknown>[], disputeDigest: string): Record<string, unknown> | null {
  const signed = resolutionsFor(rows, disputeDigest).filter(buyerCosigned);
  return signed.length ? signed[signed.length - 1] : null;
}

function acceptanceBytesSha256(rows: Record<string, unknown>[]): string | null {
  const acceptance = rows.find((row) => row.schema === ACCEPTANCE_SCHEMA);
  if (!acceptance) return null;
  return sha256Hex(Buffer.from(canonicalJson(acceptance), 'utf8'));
}

function triggerOf(
  kind: PacketTrigger,
  row: Record<string, unknown> | null,
  clock: PacketClock,
): PacketTriggerRef {
  return {
    kind,
    row_digest: row ? rowDigestOf(row) : null,
    block_number: kind === 'timeout' ? clock.block_number : (row && isPlainObject(row.finalized_block) ? safeInt(row.finalized_block.number) : clock.block_number),
    block_hash: kind === 'timeout' ? clock.block_hash : (row && isPlainObject(row.finalized_block) && typeof row.finalized_block.hash === 'string' ? row.finalized_block.hash : clock.block_hash),
  };
}

export function deriveAcceptancePacketState(
  rows: unknown,
  ctx: {
    receipt_ref?: string | null;
    offer_window_s?: number | null;
    payment_block?: { number?: number; hash?: string; timestamp?: number } | null;
    clock: PacketClock;
  },
): DerivedPacket {
  const list = (Array.isArray(rows) ? rows : []).filter(isPlainObject);
  const receiptRef = ctx.receipt_ref ? canonicalHex32(ctx.receipt_ref) : null;
  const related = receiptRef
    ? list.filter((row) => {
      if (canonicalHex32(row.receipt_ref) === receiptRef) return true;
      if (row.schema === RESOLUTION_SCHEMA || row.schema === REVERSAL_SCHEMA) {
        const target = list.find((item) => rowDigestOf(item) === canonicalHex32(row.points_to));
        return !!target && (!receiptRef || canonicalHex32(target.receipt_ref) === receiptRef || target.schema === DISPUTE_SCHEMA || target.schema === ACCEPTANCE_SCHEMA);
      }
      return false;
    })
    : list;

  const resolutions: PacketResolutionRecord[] = related
    .filter((row) => row.schema === RESOLUTION_SCHEMA)
    .map((row) => ({
      row_digest: rowDigestOf(row),
      resolution: String(row.resolution || ''),
      buyer_cosigned: buyerCosigned(row),
      points_to: canonicalHex32(row.points_to),
    }));

  const acceptances = related.filter((row) => row.schema === ACCEPTANCE_SCHEMA);
  const disputes = related.filter((row) => row.schema === DISPUTE_SCHEMA);
  const reversals = related.filter((row) => row.schema === REVERSAL_SCHEMA);
  const acceptance = acceptances.length ? acceptances[0] : null;
  const reversal = reversals.length ? reversals[reversals.length - 1] : null;
  const acceptanceHash = acceptanceBytesSha256(related);

  const openDispute = disputes.find((dispute) => !latestBuyerResolution(related, rowDigestOf(dispute)));
  if (openDispute) {
    return {
      derived_state: 'disputed',
      derived_label: 'disputed',
      release_hint: 'frozen',
      trigger: triggerOf('none', openDispute, ctx.clock),
      clock: ctx.clock,
      resolutions,
      acceptance_bytes_sha256: acceptanceHash,
    };
  }

  const buyerResolved = disputes
    .map((dispute) => latestBuyerResolution(related, rowDigestOf(dispute)))
    .filter((row): row is Record<string, unknown> => !!row);
  const lastBuyerResolution = buyerResolved.length ? buyerResolved[buyerResolved.length - 1] : null;
  const upheldResolution = [...buyerResolved].reverse().find((row) => row.resolution === 'upheld') || null;
  if (upheldResolution) {
    return {
      derived_state: 'reversed',
      derived_label: 'reversed',
      release_hint: 'refund_to_buyer',
      trigger: triggerOf('dispute_resolution', upheldResolution, ctx.clock),
      clock: ctx.clock,
      resolutions,
      acceptance_bytes_sha256: acceptanceHash,
    };
  }

  if (acceptance && reversal) {
    return {
      derived_state: 'reversed',
      derived_label: 'reversed',
      release_hint: 'refund_to_buyer',
      trigger: triggerOf('reversal', reversal, ctx.clock),
      clock: ctx.clock,
      resolutions,
      acceptance_bytes_sha256: acceptanceHash,
    };
  }

  if (acceptance) {
    return {
      derived_state: 'accepted',
      derived_label: 'accepted',
      release_hint: 'release_to_seller',
      trigger: triggerOf('acceptance', acceptance, ctx.clock),
      clock: ctx.clock,
      resolutions,
      acceptance_bytes_sha256: acceptanceHash,
    };
  }

  if (lastBuyerResolution && lastBuyerResolution.resolution === 'rejected') {
    // The buyer answered. Silence timeout wording does not apply.
    return {
      derived_state: 'unaccepted',
      derived_label: 'unaccepted',
      release_hint: 'release_to_seller',
      trigger: triggerOf('dispute_resolution', lastBuyerResolution, ctx.clock),
      clock: ctx.clock,
      resolutions,
      acceptance_bytes_sha256: acceptanceHash,
    };
  }

  const window = windowSeconds(ctx.offer_window_s);
  const paymentTs = ctx.payment_block?.timestamp;
  const chainTs = ctx.clock.timestamp;
  if (
    window != null
    && Number.isSafeInteger(paymentTs)
    && Number.isSafeInteger(chainTs)
    && chainTs! >= paymentTs! + window
  ) {
    return {
      derived_state: 'timed_out_released',
      derived_label: PACKET_TIMEOUT_LABEL,
      release_hint: 'release_to_seller',
      trigger: {
        kind: 'timeout',
        row_digest: null,
        block_number: ctx.clock.block_number,
        block_hash: ctx.clock.block_hash,
      },
      clock: ctx.clock,
      resolutions,
      acceptance_bytes_sha256: acceptanceHash,
    };
  }

  return {
    derived_state: 'unaccepted',
    derived_label: 'unaccepted',
    release_hint: 'none',
    trigger: { kind: 'none', row_digest: null, block_number: ctx.clock.block_number, block_hash: ctx.clock.block_hash },
    clock: ctx.clock,
    resolutions,
    acceptance_bytes_sha256: acceptanceHash,
  };
}

function hashText(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function clockBoundTrigger(kind: string | null | undefined): boolean {
  return kind === 'timeout' || kind === 'none';
}

function claimedMismatch(
  packet: Record<string, unknown>,
  derived: DerivedPacket,
  online?: { issuance: PacketClock; live: { number: number; hash: string; timestamp: number } } | null,
): string | null {
  if (packet.derived_state != null && packet.derived_state !== derived.derived_state) return 'claimed_state_mismatch';
  if (packet.release_hint != null && packet.release_hint !== derived.release_hint) return 'claimed_state_mismatch';
  if (packet.trigger != null) {
    const claimed = typeof packet.trigger === 'string'
      ? packet.trigger
      : isPlainObject(packet.trigger) ? packet.trigger.kind : null;
    if (claimed != null && claimed !== derived.trigger.kind) return 'claimed_state_mismatch';
    if (isPlainObject(packet.trigger)) {
      if (packet.trigger.row_digest != null) {
        const claimedDigest = canonicalHex32(packet.trigger.row_digest);
        if (claimedDigest !== derived.trigger.row_digest) return 'claimed_state_mismatch';
      }
      if (packet.trigger.block_number != null) {
        const claimedNumber = safeInt(packet.trigger.block_number);
        if (online) {
          if (claimedNumber == null || claimedNumber > online.live.number) return 'claimed_state_mismatch';
          const expectedNumber = clockBoundTrigger(derived.trigger.kind)
            ? online.issuance.block_number
            : derived.trigger.block_number;
          if (claimedNumber !== expectedNumber) return 'claimed_state_mismatch';
        } else if (claimedNumber !== derived.trigger.block_number) {
          return 'claimed_state_mismatch';
        }
      }
      if (packet.trigger.block_hash != null) {
        const claimedHash = hashText(packet.trigger.block_hash);
        if (online) {
          const expectedHash = hashText(
            clockBoundTrigger(derived.trigger.kind)
              ? online.issuance.block_hash
              : derived.trigger.block_hash,
          );
          if (!claimedHash || claimedHash !== expectedHash) return 'claimed_state_mismatch';
        } else {
          const derivedHash = hashText(derived.trigger.block_hash);
          if (!claimedHash || claimedHash !== derivedHash) return 'claimed_state_mismatch';
        }
      }
    }
  }
  return null;
}

function paymentRefOf(rows: Record<string, unknown>[]): AcceptancePaymentRef | null {
  const found = rows.map((row) => row.payment_ref).find(isPlainObject);
  return found ? canonicalPaymentRef(found) : null;
}

function receiptPaymentTxHash(receiptClaims: Record<string, unknown> | null): string | null {
  if (!receiptClaims) return null;
  const fromClaims = canonicalPaymentRef(receiptClaims.payment_ref);
  if (fromClaims) return fromClaims.tx_hash;
  const fromTx = canonicalTxHash(receiptClaims.payment_tx_hash);
  if (fromTx) return fromTx;
  const payment = isPlainObject(receiptClaims.payment) ? receiptClaims.payment : null;
  if (payment && typeof payment.ref === 'string') {
    const parsed = parseBasePaymentRef(payment.ref);
    if (parsed) return canonicalTxHash(parsed.txHash);
  }
  return null;
}

function paymentRefFromReceipt(receiptClaims: Record<string, unknown> | null): AcceptancePaymentRef | null {
  if (!receiptClaims) return null;
  const fromClaims = canonicalPaymentRef(receiptClaims.payment_ref);
  if (fromClaims) return fromClaims;
  const payment = isPlainObject(receiptClaims.payment) ? receiptClaims.payment : null;
  const txHash = receiptPaymentTxHash(receiptClaims);
  const logIndex = canonicalLogIndex(
    receiptClaims.payment_log_index
      ?? receiptClaims.log_index
      ?? payment?.log_index,
  );
  if (txHash && logIndex != null) {
    return canonicalPaymentRef({
      chain_id: receiptClaims.chain_id ?? payment?.chain_id ?? 8453,
      tx_hash: txHash,
      log_index: logIndex,
    });
  }
  return null;
}

function resolvePaymentRef(
  rows: Record<string, unknown>[],
  packet: Record<string, unknown>,
  receiptClaims: Record<string, unknown> | null,
): { ref: AcceptancePaymentRef | null; mismatch: boolean } {
  const fromRows = paymentRefOf(rows);
  const fromPacket = canonicalPaymentRef(packet.payment_ref);
  const fromReceipt = paymentRefFromReceipt(receiptClaims);
  const receiptTx = receiptPaymentTxHash(receiptClaims);
  if (receiptTx) {
    if (fromRows && fromRows.tx_hash !== receiptTx) return { ref: null, mismatch: true };
    if (fromPacket && fromPacket.tx_hash !== receiptTx) return { ref: null, mismatch: true };
    if (fromReceipt && fromReceipt.tx_hash !== receiptTx) return { ref: null, mismatch: true };
  }
  if (fromRows && fromPacket
    && (fromRows.tx_hash !== fromPacket.tx_hash || fromRows.log_index !== fromPacket.log_index)) {
    return { ref: null, mismatch: true };
  }
  if (fromRows && fromReceipt
    && (fromRows.tx_hash !== fromReceipt.tx_hash || fromRows.log_index !== fromReceipt.log_index)) {
    return { ref: null, mismatch: true };
  }
  return { ref: fromRows || fromReceipt || fromPacket, mismatch: false };
}

function packetClockPastHead(
  packet: Record<string, unknown>,
  live: { number: number; hash: string; timestamp: number },
): boolean {
  const clock = isPlainObject(packet.clock) ? packet.clock : null;
  if (clock) {
    const timestamp = safeInt(clock.timestamp);
    const number = safeInt(clock.number ?? clock.block_number);
    if (timestamp != null && timestamp > live.timestamp) return true;
    if (number != null && number > live.number) return true;
  }
  if (isPlainObject(packet.trigger)) {
    const triggerNumber = safeInt(packet.trigger.block_number);
    if (triggerNumber != null && triggerNumber > live.number) return true;
  }
  return false;
}

async function evaluateNow(input: AcceptanceEvidencePacketInput): Promise<AcceptanceEvidencePacketReport> {
  let document: unknown = input.document ?? null;
  if (input.packetText != null) {
    const parsed = parseAcceptanceEvidencePacketText(input.packetText);
    if (!parsed.ok) {
      return failReport(1, parsed.reason);
    }
    document = parsed.document;
  }
  if (!isPlainObject(document)) return failReport(1, 'packet_unreadable');

  const schema = typeof document.schema === 'string' ? document.schema : '';
  if (schema !== ACCEPTANCE_EVIDENCE_PACKET_SCHEMA) {
    return failReport(2, 'unknown_packet_schema', { schema: schema || null });
  }

  const rowsUnknown = Array.isArray(document.rows) ? document.rows : null;
  if (!rowsUnknown) return failReport(1, 'packet_rows_required', { schema });
  if (rowsUnknown.length > MAX_ROWS) return failReport(1, 'packet_input_limit_exceeded', { schema, row_count: rowsUnknown.length });
  if (!rowsUnknown.every(isPlainObject)) return failReport(1, 'invalid_row_schema', { schema, row_count: rowsUnknown.length });
  const rows = rowsUnknown as Record<string, unknown>[];
  for (const row of rows) {
    if (!ROW_SCHEMAS.has(String(row.schema))) {
      return failReport(2, 'unknown_row_type', { schema, row_count: rows.length });
    }
  }

  const receiptJws = typeof document.receipt_jws === 'string' ? document.receipt_jws : '';
  if (!isCanonicalCompactEs256(receiptJws)) {
    return failReport(1, 'receipt_jws_invalid', { schema, row_count: rows.length });
  }
  const computedRef = receiptRefFromJws(receiptJws);
  const claimedRef = canonicalHex32(document.receipt_ref);
  if (!computedRef || !claimedRef || computedRef !== claimedRef) {
    return failReport(1, 'receipt_ref_mismatch', { schema, receipt_ref: claimedRef, row_count: rows.length });
  }
  if (input.receipt_jws) {
    if (!isCanonicalCompactEs256(input.receipt_jws) || receiptRefFromJws(input.receipt_jws) !== computedRef) {
      return failReport(1, 'receipt_ref_mismatch', { schema, receipt_ref: claimedRef, row_count: rows.length });
    }
  }

  if (!journalOrdered(rows)) {
    return failReport(1, 'journal_order_invalid', { schema, receipt_ref: claimedRef, row_count: rows.length });
  }

  const digest = canonicalAcceptancePacketDigest(document);
  if (!digest) return failReport(1, 'packet_unreadable', { schema, receipt_ref: claimedRef, row_count: rows.length });

  let clockNamed = namedClock(document, input, rows);
  const trust: Trust = {
    history: input.history ?? null,
    jwks: input.jwks ?? null,
    trustedKids: input.trustedKids ?? null,
  };
  const issuer = verifyPacketIssuer(document, digest, trust);
  if (!issuer.ok) {
    return failReport(1, issuer.reason, {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      clock: clockNamed.clock,
    });
  }

  const receiptClaims = decodeJwsPayload(receiptJws);
  if (offerWindowMismatch(document, receiptClaims)) {
    return failReport(1, 'offer_window_mismatch', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      clock: clockNamed.clock,
    });
  }

  const offline = input.offline === true || isOffline();
  let paymentBlock = paymentBlockOf(document, input, rows);
  const offerWindow = offerWindowOf(input, receiptClaims);
  const paymentBind = resolvePaymentRef(rows, document, receiptClaims);
  if (paymentBind.mismatch) {
    return failReport(1, 'payment_ref_mismatch', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      clock: clockNamed.clock,
    });
  }
  const paymentRef = paymentBind.ref;
  const issuanceClock = clockNamed.clock;
  let liveHead: { number: number; hash: string; timestamp: number } | null = null;

  if (!offline) {
    const head = await readFinalizedHead({ reader: input.reader, rpcUrl: input.rpcUrl });
    if (!head.ok) {
      return failReport(2, head.reason || 'rpc_unavailable', {
        schema,
        receipt_ref: claimedRef,
        row_count: rows.length,
        packet_digest: digest,
        clock: clockNamed.clock,
      });
    }
    const live = head.finalized_block;
    liveHead = live;
    if (packetClockPastHead(document, live)) {
      return failReport(1, 'clock_not_finalized', {
        schema,
        receipt_ref: claimedRef,
        row_count: rows.length,
        packet_digest: digest,
        clock: {
          source: 'live_finalized_head',
          timestamp: live.timestamp,
          block_number: live.number,
          block_hash: live.hash,
        },
      });
    }
    clockNamed = {
      clock: {
        source: 'live_finalized_head',
        timestamp: live.timestamp,
        block_number: live.number,
        block_hash: live.hash,
      },
      finalized: live,
    };
    if (paymentRef) {
      const livePay = await readFinalizedPayment(paymentRef, { reader: input.reader, rpcUrl: input.rpcUrl });
      if (!livePay.ok) {
        return failReport(livePay.status === 502 ? 2 : 1, livePay.error === 'COULD_NOT_CHECK' ? (livePay.reason || 'rpc_unavailable') : livePay.error, {
          schema,
          receipt_ref: claimedRef,
          row_count: rows.length,
          packet_digest: digest,
          clock: clockNamed.clock,
        });
      }
      paymentBlock = livePay.payment_block;
    } else if (input.payment_block) {
      paymentBlock = input.payment_block;
    } else {
      paymentBlock = null;
    }
  }

  const rowsReport = await evaluateBuyerAcceptance({
    rows,
    history: input.history,
    jwks: input.jwks,
    trustedKids: input.trustedKids,
    offline,
    rpcUrl: input.rpcUrl,
    reader: input.reader,
    receipt_ref: claimedRef,
    payment_ref: paymentRef ?? null,
    offer_window_s: offerWindow,
    payment_block: paymentBlock,
    finalized_block: clockNamed.finalized,
    original_amount: input.original_amount ?? (typeof document.original_amount === 'string' ? document.original_amount : null),
  });

  if (rowsReport.exit_code === 2) {
    return failReport(2, rowsReport.reason || 'could_not_check', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      rows_report: rowsReport,
      clock: clockNamed.clock,
    });
  }
  if (rowsReport.exit_code !== 0) {
    return failReport(1, rowsReport.reason || 'row_invalid', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      rows_report: rowsReport,
      clock: clockNamed.clock,
    });
  }

  for (const row of rows) {
    if ((row.schema === ACCEPTANCE_SCHEMA || row.schema === DISPUTE_SCHEMA)
      && canonicalHex32(row.receipt_ref) !== claimedRef) {
      return failReport(1, 'receipt_ref_mismatch', {
        schema,
        receipt_ref: claimedRef,
        row_count: rows.length,
        packet_digest: digest,
        rows_report: rowsReport,
        clock: clockNamed.clock,
      });
    }
  }

  const derived = deriveAcceptancePacketState(rows, {
    receipt_ref: claimedRef,
    offer_window_s: offerWindow,
    payment_block: paymentBlock,
    clock: clockNamed.clock,
  });

  if (typeof document.derived_state !== 'string' || !DERIVED_SET.has(document.derived_state)) {
    return failReport(1, 'claimed_state_mismatch', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      rows_report: rowsReport,
      clock: clockNamed.clock,
      derived_state: derived.derived_state,
      derived_label: derived.derived_label,
    });
  }
  if (typeof document.release_hint !== 'string' || !HINT_SET.has(document.release_hint)) {
    return failReport(1, 'claimed_state_mismatch', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      rows_report: rowsReport,
    });
  }
  {
    const claimed = typeof document.trigger === 'string'
      ? document.trigger
      : isPlainObject(document.trigger) ? document.trigger.kind : null;
    if (typeof claimed !== 'string' || !TRIGGER_SET.has(claimed)) {
      return failReport(1, 'claimed_state_mismatch', {
        schema,
        receipt_ref: claimedRef,
        row_count: rows.length,
        packet_digest: digest,
        rows_report: rowsReport,
      });
    }
  }

  const mismatch = claimedMismatch(
    document,
    derived,
    !offline && liveHead ? { issuance: issuanceClock, live: liveHead } : null,
  );
  if (mismatch) {
    return failReport(1, mismatch, {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      rows_report: rowsReport,
      clock: derived.clock,
      derived_state: derived.derived_state,
      derived_label: derived.derived_label,
      resolutions: derived.resolutions,
      acceptance_bytes_sha256: derived.acceptance_bytes_sha256,
    });
  }

  const terms = document.terms_digest == null || document.terms_digest === ''
    ? null
    : canonicalHex32(document.terms_digest);
  if (document.terms_digest != null && document.terms_digest !== '' && !terms) {
    return failReport(1, 'invalid_terms_digest', {
      schema,
      receipt_ref: claimedRef,
      row_count: rows.length,
      packet_digest: digest,
      rows_report: rowsReport,
    });
  }

  return {
    result: 'verified',
    exit_code: 0,
    reason: null,
    label: offline ? PACKET_OFFLINE_LABEL : null,
    schema,
    receipt_ref: claimedRef,
    derived_state: derived.derived_state,
    derived_label: derived.derived_label,
    release_hint: derived.release_hint,
    trigger: derived.trigger,
    clock: derived.clock,
    terms_digest: terms,
    row_count: rows.length,
    resolutions: derived.resolutions,
    acceptance_bytes_sha256: derived.acceptance_bytes_sha256,
    packet_digest: digest,
    issuer_attests: issuer.attests,
    rows_report: rowsReport,
  };
}

export async function evaluateAcceptanceEvidencePacket(
  input: AcceptanceEvidencePacketInput = {},
): Promise<AcceptanceEvidencePacketReport> {
  return withOffline(input.offline, () => evaluateNow(input));
}

export function evaluateAcceptanceEvidencePacketOffline(
  input: AcceptanceEvidencePacketInput = {},
): Promise<AcceptanceEvidencePacketReport> {
  return evaluateAcceptanceEvidencePacket({ ...input, offline: true });
}

export function acceptanceEvidencePacketExitCode(report: AcceptanceEvidencePacketReport): 0 | 1 | 2 {
  return report.exit_code;
}

export { TIMEOUT_LABEL };
