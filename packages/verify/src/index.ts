/**
 * @xfuel/verify — Offline verification for Chit402 receipts.
 *
 * Verify payment binding and output commitment WITHOUT calling the Chit402 API.
 * Third parties use this to confirm:
 *   1. The receipt's payment binding matches on-chain settlement
 *   2. The output hash commitment is correct
 *   3. The issuer signature is valid (ES256/JWKS)
 *   4. (Optional) The SP1 nullifier is anchored on-chain
 *
 * See docs/specs/RECEIPT_V2_SEMANTICS.md for the verification algorithm.
 */

import { jcsCanonicalize } from './jcs.js';
import { assertOnline, withOffline } from './offline.js';
import { prepareExternalText, scanJson, suppliedJsonRejected } from './v13/json-keys.js';
import { JsonRpcProvider, Contract, keccak256, toUtf8Bytes } from 'ethers';
import { leafHash, verifyMerkleInclusion, type InclusionStep } from './anchor-witness.js';
import { boundRowHash } from './row-hash.js';
import {
  verifyCarryForward,
  type CarryForwardView,
  type CarryHead,
  type CarryInclusion,
} from './carry-forward.js';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  computePaymentCommitment,
  computeInferenceBinding,
  type PaymentCommitmentInput,
  type InferenceBindingInput,
} from './binding.js';
import {
  verifyBasePayer,
  parseBasePaymentRef,
  isEvmAddress,
  sumUsdcTransfersFromPayer,
  fetchBaseTransactionReceipt,
  USDC_ADDRESSES,
  ERC20_TRANSFER_TOPIC,
  BASE_RPC_URL,
  type BasePayerVerification,
  type BaseReceiptFetcher,
} from './base-payer.js';
import {
  verifySolanaPayer,
  parseSolanaPaymentRef,
  isSolanaBase58Pubkey,
  extractUsdcTransfersFromTx,
  inferUsdcOutflowFromBalances,
  fetchSolanaTransaction,
  SOLANA_RPC_URL,
  SOLANA_USDC_MINT_MAINNET,
  SOLANA_USDC_MINT_DEVNET,
  type SolanaPayerVerification,
  type SolanaRpcFetcher,
  type SolanaRpcGetTransactionResult,
} from './solana-payer.js';
import {
  verifyPayerBinding,
  receiptPayerClaimsFromEnvelope,
  decodeJwsPayload,
  payerCheckOutcome,
  type PayerBindingVerification,
  type ReceiptPayerClaims,
  type PayerRail,
} from './payer.js';
import { inspectReceiptTransferIx, TRANSFER_IX_OFFLINE_LABEL } from './solana-transfer-ix.js';
import { verifyV11Receipt, verifyReceiptUpToV10 as verifyReceiptUpToV10Impl, rejectReceiptVersion } from './v11-receipt.js';
import { isExactV13Receipt, isServedShape, verifyV13Document } from './v13/verify.js';
import { classifyReceiptDocument, classifySignedClaims, legacyIdentityErrors, unversionedOuterVersion } from './receipt-version.js';
import {
  resolvePinnedIssuerJwk,
  verifyIssuerJws,
  ISSUER_JWS_TYP,
  DEFAULT_TRUSTED_ISSUER_KIDS,
  DEFAULT_TRUSTED_JWKS_HOSTS,
  KEY_UNTRUSTED,
  jwkThumbprint,
  isEs256PublicJwk,
  isPinnedTrustedJwk,
  readJwsHeader,
  jwksHostAllowed,
  isCanonicalEs256Signature,
} from './jws.js';
import {
  headBindingVerdict,
  outerHeadDisagrees,
  signedHeadBinding,
} from './head-binding.js';
import {
  receiptLaneFromVerification,
  type ReceiptLane,
  type ReceiptTreeHead,
} from './receipt-lane.js';
import { isRefusalDocument, REFUSAL_SCHEMA } from './refusal.js';
import { verifyPublishedPreimages, type PreimageCheck } from './preimage.js';
import { fetchNoRedirect } from './fetch-guard.js';
import {
  checkReceiptIssuerHistory,
  extensionNarrowsBundle,
  historyPrefixExtends,
  historySignerJwks,
  laterThanBundled,
  loadBundledIssuerHistory,
  readIssuerHistoryPin,
  verifyIssuerHistoryDocument,
  type IssuerHistoryCheck,
  type IssuerHistoryDocument,
} from './issuer-history.js';
import { verifyCanonicalPreimageBytes, CANONICAL_PAYLOAD_VERSION } from './canonical-preimage.js';
import { versionHasFeature } from './version-registry.js';
import {
  legacyFingerprint,
  loadBundledLegacyAllowlistInternal,
  onLegacyAllowlistInternal,
  type LegacyFingerprint,
} from './legacy-allowlist.js';
import {
  checkSignedTime,
  activeVersionWindows,
  windowIdForPayloadVersion,
  type VersionWindows,
} from './version-windows.js';
import { carryTestSnapshot, readTestSnapshot } from './internal/test-seam.js';
import { keyForKid, verifyReceiptBindingEip712, type PayerBindingCheck } from './eip712.js';
import { headTrustedFromInclusion, verifyTreeHeadTrust, type TreeHeadDocument } from './anchor-trust.js';
import {
  unsignedDocumentVerdict,
  verdictFromVerification,
  type VerifyVerdict,
} from './verdict.js';
import {
  applySidecarVerdict,
  checkSidecarDigests,
  signedClaimsAreSidecar,
  type SidecarDigestInput,
  type SidecarDigestReport,
} from './sidecar-receipt.js';
import {
  blockingDuplicateKeys,
  coverOuterOnlyField,
  jwsPayloadText,
  notCoveredEntry,
  sessionMismatchText,
  sessionQualifies,
  stampSessionCoverage,
  stripOneLeadingBom,
  valueAtPath,
  type NotCoveredBySignature,
} from './session-coverage.js';

export {
  computePaymentCommitment,
  computeInferenceBinding,
  type PaymentCommitmentInput,
  type InferenceBindingInput,
  verifyBasePayer,
  parseBasePaymentRef,
  isEvmAddress,
  sumUsdcTransfersFromPayer,
  fetchBaseTransactionReceipt,
  USDC_ADDRESSES,
  ERC20_TRANSFER_TOPIC,
  BASE_RPC_URL,
  type BasePayerVerification,
  type BaseReceiptFetcher,
  verifySolanaPayer,
  parseSolanaPaymentRef,
  isSolanaBase58Pubkey,
  extractUsdcTransfersFromTx,
  inferUsdcOutflowFromBalances,
  fetchSolanaTransaction,
  SOLANA_RPC_URL,
  SOLANA_USDC_MINT_MAINNET,
  SOLANA_USDC_MINT_DEVNET,
  type SolanaPayerVerification,
  type SolanaRpcFetcher,
  type SolanaRpcGetTransactionResult,
  verifyPayerBinding,
  receiptPayerClaimsFromEnvelope,
  decodeJwsPayload,
  type PayerBindingVerification,
  type ReceiptPayerClaims,
  type PayerRail,
};

/** ZKVerifierSP1 contract on Base mainnet. */
export const ZK_VERIFIER_ADDRESS = '0x9373499645292715a2275A78eD65B14215C41c06';

/** Base Sepolia testnet RPC. */
export const BASE_SEPOLIA_RPC_URL = 'https://sepolia.base.org';

/** Minimal ABI for nullifier check. */
const ZK_VERIFIER_ABI = [
  'function usedNullifiers(bytes32) view returns (bool)',
];

/** Chit402 receipt (v2/v3 compatible). */
export interface XFuelReceipt {
  schema?: string;
  task_id: string;
  created_at?: number | string;
  status: string;
  proof_outcome?: string;
  verify_url?: string;
  route?: {
    model?: string;
    provider?: string;
    model_commitment?: {
      commitment?: string;
    } | null;
  };
  payment?: {
    rail?: string;
    ref?: string | null;
    gross_amount?: string | null;
    settled_amount?: string | null;
    net_amount?: string | null;
    fee_amount?: string | null;
    fee_bps?: number | null;
    protocol_fee_bps?: number | null;
    platform_fee?: string | null;
    platform_fee_bps?: number | null;
    asset?: string | null;
    payee?: string | null;
    accounting?: {
      kind?: string;
      scope?: string;
      note?: string;
      internal_breakdown?: {
        route_margin_bps?: number | null;
        route_margin_amount?: string | null;
        receipt_floor_amount?: string | null;
        provider_cogs_amount?: string | null;
        tier2_proof_amount?: string | null;
      };
    } | null;
  };
  payment_meta?: {
    network?: string;
  } | null;
  provider_cogs?: {
    actual?: string;
  };
  output?: {
    hash?: string;
    kind?: string;
  } | null;
  proof?: {
    tier?: string;
    has_proof?: boolean;
    nullifier?: string | null;
  };
  binding?: {
    expected_commitment?: string;
    recomputed_commitment?: string;
    matches?: boolean;
    covers?: string[];
    model_commitment?: string | null;
    output_hash?: string | null;
    amount?: string;
    rail?: string;
  } | null;
  signature?: {
    alg?: string;
    value?: string;
    payload_version?: number;
  };
  hmac_attestation?: {
    payload_version?: number;
  };
  issuer_signature?: {
    alg?: string;
    value?: string;
    kid?: string;
    jws?: string;
    payload_version?: number;
    payload_hash?: string;
    canonical_preimage?: string;
    issuer_jwk?: Es256Jwk;
  };
  verification?: {
    source_of_truth?: string;
    jwks_uri?: string;
    issuer_jwk_pin?: string;
    offline_key_source?: string;
  };
  caller_binding?: {
    payer_wallet?: string | null;
    agent_pubkey?: string | null;
    api_key_hash?: string | null;
    agent_id?: string | number | null;
  } | null;
  /** Book agent_id. Present on claim_id-era JWS payloads. Absent on older v8 receipts. */
  claim_id?: string | null;
  /**
   * v9. Transparency-log head hash inside the issuer JWS. The outer copy is
   * display only. Absent on v8 and earlier.
   */
  tree_head_hash?: string | null;
  /** v9. Clock tolerance bound inside the issuer JWS. Absent on v8 and earlier. */
  tolerance?: { base?: number; solana?: number } | null;
  /** Append position. Unsigned relative to the payment JWS; signed inside book_chain. */
  book_seq?: number | null;
  /** Log leaf hash. Same field verifyAnchoredRoot reads before book_chain.row_hash. */
  row_hash?: string | null;
  book_chain?: { seq?: number | null; row_hash?: string | null } | null;
  /** Unsigned derived refusal section. Ignored by signature verification. */
  receipt_lane?: {
    anchor_at_binding?: {
      root: string | null;
      tree_size: number | null;
      anchor_tx: string | null;
      solana_signature: string | null;
    } | null;
    anchor_current?: {
      root: string | null;
      tree_size: number | null;
      anchor_tx: string | null;
      solana_signature: string | null;
    } | null;
    freeze?: boolean;
    anchor_changed_since_binding?: boolean | null;
  } | null;
  tree_head?: ReceiptTreeHead | null;
  head?: ReceiptTreeHead | null;
}

/** JWK public key for ES256 verification. */
export interface Es256Jwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid?: string;
  alg?: string;
  use?: string;
}

/** JWKS (JSON Web Key Set) structure. */
export interface Jwks {
  keys: Es256Jwk[];
}

/** Result of ECDSA signature verification. */
export interface IssuerSignatureVerification {
  /** Whether an issuer signature was present to check. */
  checked: boolean;
  /** True only when the signature verifies under a trusted key. */
  valid: boolean;
  /** Key ID from the signature. */
  kid?: string;
  /** Reason for failure when valid=false. `key untrusted` means the verifying key is not in the trust set. */
  reason?: string;
  /** True when the key used (or the only candidate key) is in the trust set. */
  key_trusted?: boolean;
  /** How the verifying key was trusted, when valid. */
  trust?: 'jwks' | 'pinned_kid';
  /** Verified JWS claims. Present only when valid is true. */
  payload?: Record<string, unknown>;
}

/** Outer unsigned field disagrees with the JWS payload. */
export interface ClaimMismatch {
  field: string;
  outer: string | null;
  signed: string | null;
}

export interface BindingVerification {
  verified: boolean;
  expected: string | null;
  recomputed: string | null;
  matches: boolean;
  covers: string[];
  reason?: string;
}

export interface NullifierVerification {
  verified: boolean;
  nullifier: string | null;
  anchored: boolean | null;
  reason?: string;
}

export interface PayerVerification {
  checked: boolean;
  valid: boolean;
  /** Set when checkPayer ran. `unchecked` is not a pass and not a mismatch. */
  outcome?: 'pass' | 'fail' | 'unchecked';
  rail?: PayerRail;
  reason?: string;
  payer_wallet?: string | null;
  payee?: string | null;
  asset?: string | null;
  amount?: string | null;
}

export type LibraryVerdict = Pick<VerifyVerdict, 'result' | 'exit_code' | 'reason' | 'checks'> & {
  not_covered_by_signature?: NotCoveredBySignature[];
};

export interface ReceiptVerification {
  /**
   * Verified signed `task_id`, or signed `receipt_id` when that payload has
   * no task id. Null when the signature is not trusted. Never the outer copy.
   */
  receipt_id: string | null;
  binding: BindingVerification;
  issuer_signature: IssuerSignatureVerification;
  payer: PayerVerification;
  nullifier: NullifierVerification;
  output_hash: string | null;
  hub: string | null;
  model: string | null;
  /** Gross amount from verified signed claims, in atomic USDC. Null when the signature is not trusted. */
  amount_usdc: string | null;
  /** Settlement ref from verified signed claims. Null when the signature is not trusted. */
  tx: string | null;
  /** Signed claim paths whose outer copy disagrees. */
  claim_mismatches: ClaimMismatch[];
  /**
   * Outer paths the payment JWS does not cover. Overall does not verify them.
   * `issuer_signature` is omitted: those bytes are the signature that was checked.
   */
  unsigned_fields: string[];
  /**
   * Top-level `session` only: outer 64-lowercase-hex, signed claim JSON null.
   * Omitted when nothing qualifies. Not a signature check. Does not change exit.
   */
  not_covered_by_signature?: NotCoveredBySignature[];
  /** Present when a local sidecar digest check ran. */
  sidecar_digests?: SidecarDigestReport;
  /** Overall covers signed claims and the checks named in `errors`. */
  verified_scope: 'signed_claims';
  /**
   * `not_present_legacy` — v8 (or older) payload with no claim_id key. Still verifies.
   * `ok` — claim_id-era payload, and a payment.ref is paired with a seat.
   * `refused` — claim_id-era payload, payment.ref set, claim_id null.
   */
  claim_id: 'not_present_legacy' | 'ok' | 'refused';
  /**
   * v9 head binding from verified claims only. Null when the signature is not
   * trusted, when the payload is v8 or earlier, or when the pair is missing.
   * Never copied from the unsigned outer fields.
   */
  head_binding: {
    tree_head_hash: string | null;
    tolerance: unknown;
  } | null;
  /**
   * Unsigned refusal decision beside book_seq. Not part of the payment JWS.
   * freeze is true only for an unsettled receipt-lane row whose anchor changed
   * after binding. It does not change `overall`.
   */
  receipt_lane: ReceiptLane;
  /** Recompute of published preimages. Absent block is skipped unless requirePreimages. */
  preimages: PreimageCheck;
  /** Kid window against the signed issuer history. Unreachable is a warning unless strict. */
  issuer_history: IssuerHistoryCheck;
  warnings: string[];
  /**
   * Set only when the leaf is included under an earlier signed epoch head
   * and under the current signed epoch head. Dates are those head claims.
   * Absent for a receipt in the current epoch.
   */
  carry_forward?: CarryForwardView | null;
  overall: 'verified' | 'partial' | 'failed' | 'verified_carried_forward';
  /**
   * The shared CLI mapping for the checks this call ran: exit 0 VERIFIED,
   * 1 INVALID, 2 COULD_NOT_CHECK. Set by `verifyReceipt`. The library does
   * not fetch the log or the anchors, so those are could_not_check here.
   */
  verdict?: LibraryVerdict;
  errors: string[];
  /**
   * EIP-712 payer binding next to the receipt (`payer_binding` with status
   * `signed`, from the owner view). Absent when the receipt has none. A
   * binding that does not match the signed receipt makes `overall` failed
   * (`payer_binding_invalid`). One that cannot be linked or opened (no row
   * hash, no payer_salt, no key) is `checked: false` and changes nothing.
   */
  payer_binding?: PayerBindingCheck;
  /** Signed version, or the outer 4/5 used when the JWS itself has no version. */
  receipt_version?: number | null;
  /** `inferred` is the Sep 4–5 unversioned rule. Otherwise the JWS payload. */
  version_source?: 'signed' | 'inferred' | null;
}

/**
 * HMAC payload version.
 * Versions <= 7 keep the historical net/fee field list.
 * Version 8 signs settled_amount plus the internal accounting breakdown.
 * Lockstep with `canonicalPayloadVersion` in services/gateway/src/receipt.js
 * for the v8 list (the v7 list here is the historical 15-field public formula).
 */
export function canonicalPayloadVersion(receipt: XFuelReceipt): number {
  const stamped = receipt.hmac_attestation?.payload_version
    ?? receipt.signature?.payload_version;
  if (stamped != null) return Number(stamped);
  const issuerV = receipt.issuer_signature?.payload_version;
  if (issuerV != null) return Number(issuerV);
  const payment = receipt.payment;
  if (payment?.accounting || (payment && Object.prototype.hasOwnProperty.call(payment, 'settled_amount'))) {
    return 8;
  }
  return 7;
}

function canonicalFieldsV7(receipt: XFuelReceipt): unknown[] {
  return [
    receipt.task_id ?? null,
    receipt.payment?.rail ?? null,
    receipt.payment?.ref ?? null,
    receipt.payment?.gross_amount ?? null,
    receipt.payment?.net_amount ?? null,
    receipt.payment?.fee_amount ?? null,
    receipt.payment?.protocol_fee_bps ?? receipt.payment?.fee_bps ?? null,
    receipt.payment?.platform_fee ?? null,
    receipt.payment?.platform_fee_bps ?? null,
    receipt.provider_cogs?.actual ?? null,
    receipt.route?.model ?? null,
    receipt.route?.model_commitment?.commitment ?? null,
    receipt.route?.provider ?? null,
    receipt.output?.hash ?? null,
    receipt.binding?.expected_commitment ?? null,
  ];
}

function canonicalFieldsV8(receipt: XFuelReceipt): unknown[] {
  const breakdown = receipt.payment?.accounting?.internal_breakdown;
  const caller = receipt.caller_binding;
  return [
    receipt.task_id ?? null,
    receipt.payment?.rail ?? null,
    receipt.payment?.ref ?? null,
    receipt.payment?.gross_amount ?? null,
    receipt.payment?.settled_amount ?? null,
    breakdown?.route_margin_bps ?? null,
    breakdown?.route_margin_amount ?? null,
    breakdown?.receipt_floor_amount ?? null,
    breakdown?.provider_cogs_amount ?? null,
    breakdown?.tier2_proof_amount ?? null,
    receipt.provider_cogs?.actual ?? null,
    receipt.route?.model ?? null,
    receipt.route?.model_commitment?.commitment ?? null,
    receipt.route?.provider ?? null,
    receipt.output?.hash ?? null,
    receipt.binding?.expected_commitment ?? null,
    caller?.payer_wallet ?? null,
    caller?.agent_pubkey ?? null,
    caller?.api_key_hash ?? null,
  ];
}

/**
 * Canonical, order-stable payload an HMAC issuer signature covers.
 * v8 matches `canonicalSignedPayload` in services/gateway/src/receipt.js.
 * v7 and earlier stay on the historical 15-field list so old signatures verify.
 */
export function canonicalIssuerPayload(receipt: XFuelReceipt): string {
  const fields = versionHasFeature(canonicalPayloadVersion(receipt), 'v8_fields')
    ? canonicalFieldsV8(receipt)
    : canonicalFieldsV7(receipt);
  return JSON.stringify(fields);
}

export interface TransferLog {
  address?: string;
  topics?: string[];
  data?: string;
}

export interface SettledAmountReconciliation {
  checked: boolean;
  /** True when the signed settled/net amount equals the USDC Transfer to payee. */
  matches: boolean;
  payload_version: number;
  signed_field: 'settled_amount' | 'gross_amount' | 'net_amount' | null;
  signed_amount: string | null;
  transfer_amount: string | null;
  payee: string | null;
  reason?: string;
}

function topicAddress(topic: string): string {
  const hex = topic.toLowerCase().replace(/^0x/, '');
  return `0x${hex.slice(-40)}`;
}

/**
 * Sum USDC Transfer values to `payee` in a transaction's logs.
 * Non-Transfer logs are ignored. When `usdcAddress` is set, other contracts are ignored.
 */
export function sumUsdcTransfersToPayee(
  logs: TransferLog[] | null | undefined,
  payee: string,
  usdcAddress?: string,
): bigint | null {
  if (!payee || !isEvmAddress(payee)) return null;
  const payeeLower = payee.toLowerCase();
  const usdcLower = usdcAddress?.toLowerCase();
  let total = 0n;
  let found = false;
  for (const log of logs || []) {
    if (usdcLower && log.address?.toLowerCase() !== usdcLower) continue;
    const topics = log.topics || [];
    if (topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    if (topics.length < 3 || !topics[2]) continue;
    if (topicAddress(topics[2]) !== payeeLower) continue;
    found = true;
    total += BigInt(log.data || '0x0');
  }
  return found ? total : null;
}

export interface ReconcileSettledTransferOptions {
  usdcAddress?: string;
  /** JWKS treated as a trust root. Keys are matched by `kid`. */
  jwks?: Jwks;
  /**
   * RFC 7638 thumbprints allowed as an offline pin.
   * Omit to use the default production pin. Pass `[]` to disable the pin.
   */
  trustedKids?: readonly string[];
}

/**
 * Payment facts for on-chain reconciliation.
 * A JWS is used only after `verifyIssuerSignatureWithJwks` accepts the key.
 * An untrusted or invalid JWS is not decoded into the comparison, and the
 * unsigned outer `payment` copy is not a fallback for those claims.
 * Receipts with no JWS still use the outer payment (legacy envelopes).
 */
function trustedPaymentForReconcile(
  receipt: XFuelReceipt,
  options: ReconcileSettledTransferOptions,
): { ok: true; version: number; payment: NonNullable<XFuelReceipt['payment']> }
  | { ok: false; version: number; reason: string } {
  const outerVersion = Number(
    receipt.issuer_signature?.payload_version ?? canonicalPayloadVersion(receipt),
  );
  const jws = receipt.issuer_signature?.jws;
  if (!jws) {
    return { ok: true, version: outerVersion, payment: receipt.payment || {} };
  }

  const verification = verifyIssuerSignatureWithJwks(receipt, options.jwks, {
    trustedKids: options.trustedKids,
  });
  if (!verification.valid || verification.key_trusted === false) {
    return {
      ok: false,
      version: 0,
      reason: verification.reason || KEY_UNTRUSTED,
    };
  }

  const claims = verification.payload;
  const claimPayment = (claims?.payment && typeof claims.payment === 'object')
    ? claims.payment as NonNullable<XFuelReceipt['payment']>
    : null;
  if (!claimPayment) {
    return { ok: false, version: 0, reason: 'no_signed_amount' };
  }
  // The signed payload is the version. The outer copy is not a fallback.
  const signed = classifySignedClaims(
    claims && typeof claims === 'object' ? claims as Record<string, unknown> : null,
    null,
  );
  if (!signed.ok || signed.family !== 'legacy') {
    return { ok: false, version: 0, reason: 'unsupported_version' };
  }
  return { ok: true, version: signed.version, payment: claimPayment };
}

/**
 * Optional on-chain reconciliation. Given a tx receipt's logs, the signed
 * amount the payee was supposed to receive must equal the USDC Transfer to payee.
 *
 * The amount and payee come from JWS claims only after a key-trust check
 * (JWKS by kid, or an embedded key whose thumbprint is a pinned kid). An
 * untrusted signature does not contribute those facts.
 *
 * v8 compares `settled_amount` (falling back to `gross_amount`): that is the
 * on-chain transfer. v7 and earlier compare `net_amount`, which those receipts
 * defined as "amount after fees". A single direct transfer of gross will not
 * match a net that subtracts a fee that never moved on chain.
 */
export function reconcileSettledTransfer(
  receipt: XFuelReceipt,
  logs: TransferLog[] | null | undefined,
  options: ReconcileSettledTransferOptions = {},
): SettledAmountReconciliation {
  const trusted = trustedPaymentForReconcile(receipt, options);
  if (!trusted.ok) {
    return {
      checked: false,
      matches: false,
      payload_version: trusted.version,
      signed_field: null,
      signed_amount: null,
      transfer_amount: null,
      payee: null,
      reason: trusted.reason,
    };
  }
  const { version, payment } = trusted;
  const payee = payment.payee ?? null;
  let signed_field: SettledAmountReconciliation['signed_field'] = null;
  let signed_amount: string | null = null;
  if (versionHasFeature(version, 'v8_fields')) {
    if (payment.settled_amount != null && payment.settled_amount !== '') {
      signed_field = 'settled_amount';
      signed_amount = String(payment.settled_amount);
    } else if (payment.gross_amount != null && payment.gross_amount !== '') {
      signed_field = 'gross_amount';
      signed_amount = String(payment.gross_amount);
    }
  } else {
    signed_field = 'net_amount';
    signed_amount = payment.net_amount != null ? String(payment.net_amount) : null;
  }

  if (!payee || !isEvmAddress(payee)) {
    return {
      checked: false,
      matches: false,
      payload_version: version,
      signed_field,
      signed_amount,
      transfer_amount: null,
      payee,
      reason: 'no_payee',
    };
  }
  if (signed_amount == null) {
    return {
      checked: false,
      matches: false,
      payload_version: version,
      signed_field,
      signed_amount,
      transfer_amount: null,
      payee,
      reason: 'no_signed_amount',
    };
  }

  const transfer = sumUsdcTransfersToPayee(logs, payee, options.usdcAddress);
  if (transfer == null) {
    return {
      checked: true,
      matches: false,
      payload_version: version,
      signed_field,
      signed_amount,
      transfer_amount: null,
      payee,
      reason: 'no_transfer_to_payee',
    };
  }

  const matches = BigInt(signed_amount) === transfer;
  return {
    checked: true,
    matches,
    payload_version: version,
    signed_field,
    signed_amount,
    transfer_amount: transfer.toString(),
    payee,
    reason: matches
      ? undefined
      : `amount_mismatch: signed ${signed_field} ${signed_amount} !== transfer ${transfer.toString()}`,
  };
}

/**
 * Verify a receipt's ES256 issuer signature against a JWK (public key).
 * This is the public-key verification path — no shared secret required.
 *
 * Verification steps:
 *   1. GET /receipt/:taskId?format=json → receipt.issuer_signature
 *   2. GET /.well-known/jwks.json → find key matching issuer_signature.kid
 *   3. ES256 verify canonicalIssuerPayload(receipt) against the signature
 *
 * @param receipt - Receipt JSON with issuer_signature
 * @param jwk - JWK public key { kty: 'EC', crv: 'P-256', x, y }
 */
export function verifyIssuerSignature(
  receipt: XFuelReceipt,
  jwk: Es256Jwk,
): IssuerSignatureVerification {
  const sig = receipt.issuer_signature;
  if (!sig || !sig.value) {
    return { checked: false, valid: false, reason: 'no_issuer_signature' };
  }
  if (sig.alg !== 'ES256') {
    return { checked: false, valid: false, reason: `unsupported_alg: ${sig.alg}` };
  }
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    return { checked: false, valid: false, reason: 'invalid_jwk' };
  }
  if (sig.kid && jwk.kid && sig.kid !== jwk.kid) {
    return { checked: false, valid: false, reason: 'kid_mismatch' };
  }

  try {
    const jwkInput = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } as const;
    const publicKey: KeyObject = createPublicKey({ key: jwkInput, format: 'jwk' });
    if (!isCanonicalEs256Signature(sig.value)) {
      return { checked: true, valid: false, kid: sig.kid, reason: 'malformed_signature' };
    }
    const signature = Buffer.from(sig.value, 'base64url');
    const payload = canonicalIssuerPayload(receipt);
    const valid = verify('sha256', Buffer.from(payload, 'utf8'), {
      key: publicKey,
      dsaEncoding: 'ieee-p1363',
    }, signature);
    return { checked: true, valid, kid: sig.kid };
  } catch (err) {
    return { checked: true, valid: false, kid: sig.kid, reason: `verify_error: ${(err as Error).message}` };
  }
}

/**
 * Verify a receipt's ES256 issuer signature against a JWKS (key set).
 * Finds the matching key by kid and verifies.
 *
 * @param receipt - Receipt JSON with issuer_signature
 * @param jwks - JWKS with keys array
 */
function jwksCandidates(jwks: Jwks | undefined, kid: string | undefined): Es256Jwk[] {
  const keys = jwks?.keys || [];
  const es256 = keys.filter((k) => isEs256PublicJwk(k) && (k.alg == null || k.alg === 'ES256'));
  if (!kid) return es256;
  return es256.filter((k) => k.kid === kid);
}

/**
 * Verify an issuer signature against trusted keys only.
 *
 * Trust, in order:
 *   1. A JWKS entry matched by `kid` (supplied file or fetched issuer JWKS).
 *   2. An embedded `issuer_jwk` whose RFC 7638 thumbprint equals a pinned trusted kid.
 *
 * An embedded key that merely verifies the bytes is `key untrusted`.
 */
function receiptTypAccepted(jws: string): boolean {
  const header = readJwsHeader(jws) as { typ?: unknown } | null;
  const typ = header?.typ === undefined ? null : header.typ;
  return (ISSUER_JWS_TYP.receipt as readonly unknown[]).includes(typ);
}

/**
 * The issuer history a detached legacy `issuer_signature.value` is checked
 * against: a supplied history that verifies under the pinned kids alone and
 * extends the bundled snapshot (the `--issuer-history` rule), else the
 * bundled signed snapshot. Caller JWKS keys never sign this history.
 */
export function pinnedLegacyHistory(options: {
  issuerHistory?: IssuerHistoryDocument | null;
  issuerHistoryBytes?: string | null;
  trustedKids?: readonly string[];
} = {}): IssuerHistoryDocument | null {
  const pins = options.trustedKids ?? DEFAULT_TRUSTED_ISSUER_KIDS;
  let bundled: IssuerHistoryDocument | null = readTestSnapshot(options)?.issuerHistory?.document ?? null;
  if (!bundled) {
    try {
      bundled = loadBundledIssuerHistory().document;
    } catch {
      bundled = null;
    }
  }
  let supplied = options.issuerHistory ?? null;
  let suppliedRejected = false;
  if (!supplied && typeof options.issuerHistoryBytes === 'string') {
    const prepared = prepareExternalText(options.issuerHistoryBytes);
    if (suppliedJsonRejected(prepared.text)) {
      suppliedRejected = true;
    } else {
      try {
        supplied = JSON.parse(prepared.text) as IssuerHistoryDocument;
      } catch {
        supplied = null;
      }
    }
  }
  if (suppliedRejected) return null;
  if (
    supplied
    && bundled
    && verifyIssuerHistoryDocument(supplied, { trustedKids: pins }).valid
    && historyPrefixExtends(bundled, supplied)
    && laterThanBundled(bundled, supplied)
  ) {
    const legacyNarrow = extensionNarrowsBundle(bundled, supplied);
    if (legacyNarrow.ok) return supplied;
  }
  if (bundled && verifyIssuerHistoryDocument(bundled, { trustedKids: pins }).valid) return bundled;
  return null;
}

/**
 * A detached legacy `value` signature is trusted only under a key whose kid
 * is pinned in issuer history. The key material comes from the history
 * entry. A caller JWKS key that verifies the bytes but is not that entry is
 * `key untrusted`.
 */
function verifyLegacyValueSignature(
  receipt: XFuelReceipt,
  jwks: Jwks | undefined,
  history: IssuerHistoryDocument | null,
): IssuerSignatureVerification {
  const sig = receipt.issuer_signature!;
  const entries = (history?.entries || []).filter((entry) => (
    entry?.jwk
    && (entry.alg || 'ES256') === 'ES256'
    && (!sig.kid || entry.kid === sig.kid)
  ));
  for (const entry of entries) {
    const key: Es256Jwk = { ...entry.jwk, kid: entry.kid, alg: 'ES256' };
    const result = verifyIssuerSignature(receipt, key);
    if (result.valid) {
      return { ...result, key_trusted: true, trust: 'pinned_kid', kid: entry.kid };
    }
  }
  const callerKeys = Array.isArray(jwks?.keys)
    ? jwks!.keys.filter((k) => k.alg === 'ES256' && (!sig.kid || k.kid === sig.kid))
    : [];
  for (const jwk of callerKeys) {
    if (verifyIssuerSignature(receipt, jwk).valid) {
      return { checked: true, valid: false, key_trusted: false, kid: jwk.kid || sig.kid, reason: KEY_UNTRUSTED };
    }
  }
  if (entries.length) {
    return { checked: true, valid: false, key_trusted: true, kid: sig.kid, reason: 'signature_invalid' };
  }
  return { checked: false, valid: false, key_trusted: false, kid: sig.kid, reason: 'kid_not_in_history' };
}

export function verifyIssuerSignatureWithJwks(
  receipt: XFuelReceipt,
  jwks?: Jwks,
  options: { trustedKids?: readonly string[] } = {},
): IssuerSignatureVerification {
  return verifyIssuerSignatureTrusted(receipt, jwks, {
    trustedKids: options.trustedKids,
    legacyHistory: receipt.issuer_signature?.value && !receipt.issuer_signature?.jws
      ? pinnedLegacyHistory({ trustedKids: options.trustedKids })
      : null,
  });
}

function verifyIssuerSignatureTrusted(
  receipt: XFuelReceipt,
  jwks: Jwks | undefined,
  options: { trustedKids?: readonly string[]; legacyHistory: IssuerHistoryDocument | null },
): IssuerSignatureVerification {
  const sig = receipt.issuer_signature;
  if (!sig) {
    return { checked: false, valid: false, key_trusted: false, reason: 'no_issuer_signature' };
  }

  const trustedKids = options.trustedKids ?? DEFAULT_TRUSTED_ISSUER_KIDS;
  const header = sig.jws ? readJwsHeader(sig.jws) : null;
  const kid = header?.kid || sig.kid;
  const embedded = resolvePinnedIssuerJwk(receipt);
  const pinned = !!(embedded && isPinnedTrustedJwk(embedded, trustedKids));

  if (sig.jws) {
    // The typ is checked before any key lookup: a JWS of another document
    // type is never a receipt signature, whatever key signed it.
    if (!receiptTypAccepted(sig.jws)) {
      return { checked: true, valid: false, key_trusted: false, kid, reason: 'typ_mismatch' };
    }
    const fromJwks = jwksCandidates(jwks, kid);
    let lastReason = 'signature_invalid';
    for (const jwk of fromJwks) {
      const jwsResult = verifyIssuerJws(sig.jws, jwk, { expectTyp: ISSUER_JWS_TYP.receipt });
      if (!jwsResult.valid && jwsResult.reason) lastReason = jwsResult.reason;
      if (jwsResult.valid) {
        return {
          checked: true,
          valid: true,
          key_trusted: true,
          trust: 'jwks',
          kid: jwk.kid || kid,
          payload: jwsResult.payload,
        };
      }
    }

    if (pinned && embedded) {
      const pinResult = verifyIssuerJws(sig.jws, embedded, { expectTyp: ISSUER_JWS_TYP.receipt });
      if (pinResult.valid) {
        return {
          checked: true,
          valid: true,
          key_trusted: true,
          trust: 'pinned_kid',
          kid: embedded.kid || jwkThumbprint(embedded),
          payload: pinResult.payload,
        };
      }
      return {
        checked: true,
        valid: false,
        key_trusted: true,
        kid: kid || embedded.kid,
        reason: pinResult.reason || 'signature_invalid',
      };
    }

    if (embedded && verifyIssuerJws(sig.jws, embedded, { expectTyp: ISSUER_JWS_TYP.receipt }).valid) {
      return {
        checked: true,
        valid: false,
        key_trusted: false,
        kid: embedded.kid || kid,
        reason: KEY_UNTRUSTED,
      };
    }

    if (fromJwks.length === 0 && !pinned) {
      return {
        checked: true,
        valid: false,
        key_trusted: false,
        kid,
        reason: KEY_UNTRUSTED,
      };
    }

    return {
      checked: true,
      valid: false,
      key_trusted: fromJwks.length > 0 || pinned,
      kid,
      reason: lastReason,
    };
  }

  if (!sig.value) {
    return { checked: false, valid: false, key_trusted: false, reason: 'no_issuer_signature' };
  }
  return verifyLegacyValueSignature(receipt, jwks, options.legacyHistory);
}

/**
 * Verify a receipt's payment binding locally (no network required).
 *
 * This recomputes the commitment from the receipt's fields and compares
 * it to the stored `binding.expected_commitment`.
 */
function noCommitmentReason(rail: string | null | undefined): string {
  if (rail === 'unmetered' || rail === 'tfuel') {
    return 'No binding present on receipt (unmetered or TFUEL rail)';
  }
  if (rail === 'usdc' || rail === 'reported') {
    return 'No payment-binding commitment (expected_commitment is null)';
  }
  return 'No binding present on receipt (may be unmetered or TFUEL rail)';
}

export function verifyBinding(receipt: XFuelReceipt): BindingVerification {
  const binding = receipt.binding;
  const railHint = binding?.rail || receipt.payment?.rail || null;
  if (!binding) {
    return {
      verified: false,
      expected: null,
      recomputed: null,
      matches: false,
      covers: [],
      reason: noCommitmentReason(railHint),
    };
  }

  if (binding.expected_commitment == null || binding.expected_commitment === '') {
    return {
      verified: false,
      expected: null,
      recomputed: null,
      matches: false,
      covers: binding.covers || [],
      reason: noCommitmentReason(railHint),
    };
  }

  const paymentRef = receipt.payment?.ref ?? null;
  const taskId = receipt.task_id;
  const rail = (binding.rail || receipt.payment?.rail || 'usdc') as 'usdc' | 'tfuel';
  const amount = binding.amount || receipt.payment?.net_amount || '0';
  const covers = binding.covers || ['payment', 'settlement'];

  // Determine if this is a PBR (includes model + output)
  const bindsInference = covers.includes('inference') ||
    !!(binding.model_commitment && binding.output_hash);

  let recomputed: string;
  try {
    if (bindsInference) {
      const result = computeInferenceBinding({
        paymentRef,
        taskId,
        rail,
        amount,
        modelCommitment: binding.model_commitment,
        outputHash: binding.output_hash,
      });
      recomputed = result.commitment;
    } else {
      const result = computePaymentCommitment({
        paymentRef,
        taskId,
        rail,
        amount,
      });
      recomputed = result.commitment;
    }
  } catch (err) {
    return {
      verified: false,
      expected: binding.expected_commitment || null,
      recomputed: null,
      matches: false,
      covers,
      reason: `Failed to recompute commitment: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const expected = binding.expected_commitment || null;
  const matches = !!(
    expected &&
    recomputed &&
    expected.toLowerCase() === recomputed.toLowerCase()
  );

  return {
    verified: true,
    expected,
    recomputed,
    matches,
    covers,
    reason: matches ? undefined : 'Commitment mismatch — receipt may be tampered',
  };
}

/**
 * Verify a receipt's nullifier is anchored on-chain.
 *
 * Requires network access to the Base RPC.
 */
export async function verifyNullifier(
  receipt: XFuelReceipt,
  options: { rpcUrl?: string; verifierAddress?: string; offline?: boolean } = {},
): Promise<NullifierVerification> {
  return withOffline(options.offline, () => verifyNullifierNow(receipt, options));
}

async function verifyNullifierNow(
  receipt: XFuelReceipt,
  options: { rpcUrl?: string; verifierAddress?: string; offline?: boolean } = {},
): Promise<NullifierVerification> {
  const nullifier = receipt.proof?.nullifier ?? null;

  if (!nullifier) {
    return {
      verified: false,
      nullifier: null,
      anchored: null,
      reason: 'No nullifier present (Tier-1 receipt or proof pending)',
    };
  }

  if (!/^0x[0-9a-fA-F]{64}$/.test(nullifier)) {
    return {
      verified: false,
      nullifier,
      anchored: null,
      reason: 'Invalid nullifier format',
    };
  }

  const rpcUrl = options.rpcUrl || BASE_RPC_URL;
  const verifierAddress = options.verifierAddress || ZK_VERIFIER_ADDRESS;

  try {
    assertOnline('nullifier');
    const provider = new JsonRpcProvider(rpcUrl);
    const contract = new Contract(verifierAddress, ZK_VERIFIER_ABI, provider);
    const isUsed: boolean = await contract.usedNullifiers(nullifier);

    return {
      verified: true,
      nullifier,
      anchored: isUsed,
      reason: isUsed ? undefined : 'Nullifier not found on-chain (proof may not be submitted yet)',
    };
  } catch (err) {
    return {
      verified: false,
      nullifier,
      anchored: null,
      reason: `Chain query failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Canonical signed payload for HMAC verification.
 * Alias of canonicalIssuerPayload — both must produce identical bytes.
 */
export const canonicalSignedPayload = canonicalIssuerPayload;

/**
 * Hash the canonical payload (for ERC-8004 response_hash).
 */
export function hashCanonicalPayload(receipt: XFuelReceipt): string {
  return keccak256(toUtf8Bytes(canonicalSignedPayload(receipt)));
}

/**
 * claim_id-era receipts include the key even when the value is null.
 * Older payloads omit the key and stay valid.
 */
export function claimIdVerdict(
  claims: Record<string, unknown> | null | undefined,
): 'not_present_legacy' | 'ok' | 'refused' {
  if (!claims || !Object.prototype.hasOwnProperty.call(claims, 'claim_id')) {
    return 'not_present_legacy';
  }
  const payment = asRecord(claims.payment);
  const ref = payment?.ref;
  const hasRef = ref != null && String(ref) !== '';
  const id = claims.claim_id;
  const missing = id == null || id === '';
  if (hasRef && missing) return 'refused';
  return 'ok';
}

function claimString(value: unknown): string | null {
  if (value == null || value === '') return null;
  return String(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function formatClaim(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/** 0x hex is compared case-insensitively. Checksum case is not a different claim. */
function sameLeaf(signed: unknown, outer: unknown): boolean {
  if (Array.isArray(signed) || Array.isArray(outer)) {
    return JSON.stringify(signed) === JSON.stringify(outer);
  }
  if (typeof signed === 'string' && typeof outer === 'string') {
    if (/^0x[0-9a-fA-F]+$/.test(signed) && /^0x[0-9a-fA-F]+$/.test(outer)) {
      return signed.toLowerCase() === outer.toLowerCase();
    }
    return signed === outer;
  }
  if (signed == null || outer == null) return signed == null && outer == null;
  return Object.is(signed, outer);
}

/**
 * The outer receipt `schema` (`xfuel.receipt.v3`) is the document type.
 * The JWS `schema` (`chit402.foreign_payout.v1`) is the payload type.
 * They share a name and are not copies of each other.
 */
function schemaIsNotACopy(path: string): boolean {
  return path === 'schema';
}

function sessionLeaf(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot === -1 ? path : path.slice(dot + 1);
}

/** Display only. `Session` and `SESSION` redact; the allowlist stays exact. */
function sessionPathShown(path: string): boolean {
  return sessionLeaf(path).toLowerCase() === 'session';
}

function claimShown(path: string, value: unknown): string | null {
  if (sessionPathShown(path)) return sessionMismatchText(value);
  return formatClaim(value);
}

/** Sidecar receipts publish these signed top-level keys. Omitting one is a mismatch. */
const SIDECAR_TOP_LEVEL = new Set(['usage', 'reported', 'evidence', 'source', 'verification']);

/**
 * Whether a missing outer `output.hash` is allowed is decided only from the
 * signed claims. The outer copy is not consulted.
 *
 * Exempt when the signed claims carry no `output.hash`, when the signed
 * version is missing or at most 5, and when the signed version is 10.
 * A present `payload_version` that is not an integer is not a missing
 * version, so a string such as "8" does not take the exemption.
 * Version 10 issuance copies publish `output.kind` and leave the signed hash
 * off the outer document. Versions 6 through 9 must carry the signed hash.
 * Stripping `output.hash` from one of those receipts is a mismatch, including
 * when `payment` and `route` are stripped with it.
 */
function legacyOutputOmitsHash(
  path: string,
  signedValue: unknown,
  signedVersion: number | null,
  versionMissing: boolean,
): boolean {
  if (path !== 'output.hash') return false;
  if (typeof signedValue !== 'string' || signedValue.length === 0) return true;
  if (signedVersion === null) return versionMissing;
  if (signedVersion <= 5) return true;
  return signedVersion === 10;
}

function signedPayloadVersion(claims: Record<string, unknown>): number | null {
  if (claims.v === 11 && !Object.prototype.hasOwnProperty.call(claims, 'payload_version')) return 11;
  const version = claims.payload_version;
  return typeof version === 'number' && Number.isInteger(version) ? version : null;
}

function compareSignedNode(
  signed: unknown,
  outer: unknown,
  prefix: string,
  mismatches: ClaimMismatch[],
  receipt: Record<string, unknown>,
  sidecar: boolean,
  signedVersion: number | null,
  versionMissing: boolean,
): void {
  if (!isPlain(signed)) return;
  if (!isPlain(outer)) {
    mismatches.push({
      field: prefix || '$',
      outer: formatClaim(outer),
      signed: formatClaim(signed),
    });
    return;
  }
  for (const key of Object.keys(signed)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (schemaIsNotACopy(path)) continue;
    const sv = signed[key];
    if (!Object.prototype.hasOwnProperty.call(outer, key)) {
      // Other top-level omissions stay as they were: a missing outer key is not a copy.
      // A sidecar receipt publishes usage, reported, evidence, source and verification.
      // Once the outer receipt carries a signed object, every signed key on
      // that copy must be present. Sidecar copies keep null token counts, so a
      // deleted null is a mismatch there. Other receipts historically omitted
      // signed nulls on the public copy.
      if (sidecar && prefix === '' && SIDECAR_TOP_LEVEL.has(key)) {
        mismatches.push({ field: path, outer: null, signed: claimShown(path, sv) });
      } else if (prefix !== '' && (sidecar || sv !== null) && !legacyOutputOmitsHash(path, sv, signedVersion, versionMissing)) {
        mismatches.push({ field: path, outer: null, signed: claimShown(path, sv) });
      }
      continue;
    }
    const ov = outer[key];
    if (isPlain(sv) && isPlain(ov)) {
      compareSignedNode(sv, ov, path, mismatches, receipt, sidecar, signedVersion, versionMissing);
      continue;
    }
    if (!sameLeaf(sv, ov)) {
      mismatches.push({ field: path, outer: claimShown(path, ov), signed: claimShown(path, sv) });
    }
  }
}

/** Signed receipt id. `task_id` wins. v11 signs `receipt_id` and has no task id. */
export function signedReceiptId(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload) return null;
  const task = payload.task_id;
  if (typeof task === 'string' && task.length > 0) return task;
  const id = payload.receipt_id;
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

export interface OuterClaimText {
  /** Raw outer JSON. Duplicate keys are invisible after JSON.parse. */
  outerText?: string | null;
  /** Raw signed JWS payload JSON. Defaults to the receipt's JWS payload segment. */
  signedPayloadText?: string | null;
}

export interface OuterClaimReport {
  mismatches: ClaimMismatch[];
  notCovered: NotCoveredBySignature[];
}

/**
 * Signed claims against the outer receipt. A qualifying top-level `session`
 * is removed from the mismatches and reported as not covered. Duplicate
 * compared keys fail closed: the label is not applied.
 */
export function outerClaimReport(
  receipt: XFuelReceipt,
  claims: Record<string, unknown> | null,
  raw: OuterClaimText = {},
): OuterClaimReport {
  if (!claims) return { mismatches: [], notCovered: [] };
  const mismatches: ClaimMismatch[] = [];
  compareSignedNode(claims, receipt, '', mismatches, receipt as unknown as Record<string, unknown>, signedClaimsAreSidecar(claims), signedPayloadVersion(claims), !Object.prototype.hasOwnProperty.call(claims, 'payload_version'));
  // `receipt_id` is not a v10 signed key. When the outer document names one,
  // it has to be the signed task id. A missing outer key is not a copy.
  if (!Object.prototype.hasOwnProperty.call(claims, 'receipt_id')
    && Object.prototype.hasOwnProperty.call(receipt, 'receipt_id')) {
    const signed = signedReceiptId(claims);
    const outer = (receipt as { receipt_id?: unknown }).receipt_id;
    if (signed != null && outer !== signed) {
      mismatches.push({ field: 'receipt_id', outer: formatClaim(outer), signed });
    }
  }
  // No raw text: JSON.parse already dropped earlier keys. The label stays off.
  const outerText = typeof raw.outerText === 'string' ? stripOneLeadingBom(raw.outerText) : null;
  if (outerText == null) return { mismatches, notCovered: [] };
  const signedText = raw.signedPayloadText !== undefined
    ? (raw.signedPayloadText == null ? null : stripOneLeadingBom(raw.signedPayloadText))
    : jwsPayloadText(receipt);
  const blocked = blockingDuplicateKeys(outerText, signedText, Object.keys(claims));
  const kept: ClaimMismatch[] = [];
  const notCovered: NotCoveredBySignature[] = [];
  // A scan that did not finish is not a mismatch. The label stays off.
  if (blocked.unscannable) return { mismatches, notCovered };
  if (blocked.keys.length > 0) {
    kept.push(...mismatches);
    for (const key of blocked.keys) {
      kept.push({ field: key, outer: null, signed: null });
    }
  } else {
    for (const row of mismatches) {
      const signedValue = valueAtPath(claims, row.field);
      const outerValue = valueAtPath(receipt, row.field);
      if (sessionQualifies(row.field, signedValue, outerValue)) {
        notCovered.push(notCoveredEntry(outerValue));
        continue;
      }
      kept.push(row);
    }
  }
  if (coverOuterOnlyField(SESSION_OUTER_ONLY_PROBE)) {
    for (const path of unsignedOuterFields(receipt, claims)) {
      if (coverOuterOnlyField(path)) notCovered.push(notCoveredEntry(''));
    }
  }
  return { mismatches: kept, notCovered };
}

const SESSION_OUTER_ONLY_PROBE = 'session';

export function diffOuterClaims(
  receipt: XFuelReceipt,
  claims: Record<string, unknown> | null,
  raw: OuterClaimText = {},
): ClaimMismatch[] {
  return outerClaimReport(receipt, claims, raw).mismatches;
}

function pushUnsignedLeaves(value: unknown, path: string, paths: string[]): void {
  if (isPlain(value)) {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) {
      paths.push(path);
      return;
    }
    for (const key of keys) pushUnsignedLeaves(value[key], `${path}.${key}`, paths);
    return;
  }
  paths.push(path);
}

function collectUnsigned(
  outer: unknown,
  signed: unknown,
  prefix: string,
  paths: string[],
): void {
  if (!isPlain(outer)) return;
  const signedObj = isPlain(signed) ? signed : null;
  for (const key of Object.keys(outer).sort()) {
    const path = prefix ? `${prefix}.${key}` : key;
    // The signature container is the credential that was checked, not an unsigned claim.
    if (!prefix && key === 'issuer_signature') continue;
    const signedHas = !!signedObj && Object.prototype.hasOwnProperty.call(signedObj, key);
    if (!signedHas || schemaIsNotACopy(path)) {
      pushUnsignedLeaves(outer[key], path, paths);
      continue;
    }
    const sv = signedObj[key];
    if (isPlain(outer[key]) && isPlain(sv)) collectUnsigned(outer[key], sv, path, paths);
  }
}

/** Outer paths the signed claims do not cover. Sorted. Not a failure by themselves. */
export function unsignedOuterFields(receipt: unknown, claims: Record<string, unknown> | null): string[] {
  const paths: string[] = [];
  collectUnsigned(receipt, claims, '', paths);
  return paths;
}

function receiptViewFromClaims(receipt: XFuelReceipt, claims: Record<string, unknown>): XFuelReceipt {
  const payment = asRecord(claims.payment);
  const binding = asRecord(claims.binding);
  const route = asRecord(claims.route);
  const output = asRecord(claims.output);
  const caller = asRecord(claims.caller_binding);
  const modelCommitment = claimString(route?.model_commitment);
  return {
    ...receipt,
    task_id: claimString(claims.task_id) || receipt.task_id,
    payment: {
      rail: claimString(payment?.rail) ?? undefined,
      ref: claimString(payment?.ref),
      gross_amount: claimString(payment?.gross_amount),
      settled_amount: claimString(payment?.settled_amount),
      net_amount: claimString(payment?.net_amount),
      asset: claimString(payment?.asset),
      payee: claimString(payment?.payee),
      fee_amount: claimString(payment?.fee_amount),
      protocol_fee_bps: typeof payment?.protocol_fee_bps === 'number' ? payment.protocol_fee_bps : null,
      platform_fee: claimString(payment?.platform_fee),
      platform_fee_bps: typeof payment?.platform_fee_bps === 'number' ? payment.platform_fee_bps : null,
    },
    route: {
      model: claimString(route?.model) ?? undefined,
      provider: claimString(route?.provider) ?? undefined,
      model_commitment: modelCommitment ? { commitment: modelCommitment } : null,
    },
    output: output?.hash ? { hash: claimString(output.hash) ?? undefined } : null,
    caller_binding: caller
      ? {
          payer_wallet: claimString(caller.payer_wallet),
          agent_pubkey: claimString(caller.agent_pubkey),
          api_key_hash: claimString(caller.api_key_hash),
        }
      : null,
    provider_cogs: asRecord(claims.provider_cogs)?.actual != null
      ? { actual: claimString(asRecord(claims.provider_cogs)?.actual) ?? undefined }
      : receipt.provider_cogs,
    binding: {
      expected_commitment: binding && 'expected_commitment' in binding
        ? (claimString(binding.expected_commitment) ?? undefined)
        : undefined,
      amount: claimString(binding?.amount)
        || claimString(payment?.net_amount)
        || claimString(payment?.gross_amount)
        || '0',
      rail: claimString(binding?.rail) || claimString(payment?.rail) || undefined,
      covers: Array.isArray(binding?.covers) ? binding.covers as string[] : ['payment', 'settlement'],
      model_commitment: claimString(binding?.model_commitment) || modelCommitment,
      output_hash: claimString(binding?.output_hash) || claimString(output?.hash),
    },
  };
}

function payerClaimsFromPayload(payload: Record<string, unknown>): ReceiptPayerClaims {
  const payment = asRecord(payload.payment);
  const caller = asRecord(payload.caller_binding);
  const claims: NonNullable<ReceiptPayerClaims['payment']> = {
    ref: claimString(payment?.ref),
    gross_amount: claimString(payment?.gross_amount),
    settled_amount: claimString(payment?.settled_amount),
    payee: claimString(payment?.payee),
    asset: claimString(payment?.asset),
    rail: claimString(payment?.rail),
  };
  if (payment && Object.prototype.hasOwnProperty.call(payment, 'transfer_ix')) {
    claims.transfer_ix = payment.transfer_ix;
  }
  return {
    payment: claims,
    caller_binding: caller ? { payer_wallet: claimString(caller.payer_wallet) } : null,
  };
}

function factsFromClaims(claims: Record<string, unknown> | undefined): {
  hub: string | null;
  model: string | null;
  amount_usdc: string | null;
  tx: string | null;
  output_hash: string | null;
} {
  if (!claims) {
    return { hub: null, model: null, amount_usdc: null, tx: null, output_hash: null };
  }
  const payment = asRecord(claims.payment);
  const route = asRecord(claims.route);
  const output = asRecord(claims.output);
  return {
    hub: claimString(route?.provider),
    model: claimString(route?.model),
    amount_usdc: claimString(payment?.gross_amount),
    tx: claimString(payment?.ref),
    output_hash: claimString(output?.hash),
  };
}

function issuerJwksUri(receipt: {
  verification?: { jwks_uri?: string | null };
  issuer_signature?: { jws?: string };
} | null | undefined): string | null {
  const fromVerification = receipt?.verification?.jwks_uri;
  if (typeof fromVerification === 'string' && fromVerification.startsWith('https://')) return fromVerification;
  const jws = receipt?.issuer_signature?.jws;
  const header = jws ? readJwsHeader(jws) : null;
  if (header?.jku && header.jku.startsWith('https://')) return header.jku;
  return null;
}

function httpsUrl(uri: string): boolean {
  try {
    return new URL(uri).protocol === 'https:';
  } catch {
    return false;
  }
}

function mergeJwks(primary?: Jwks, extra?: Jwks): Jwks | undefined {
  const keys = [...(primary?.keys || []), ...(extra?.keys || [])];
  if (keys.length === 0) return undefined;
  const seen = new Set<string>();
  const deduped: Es256Jwk[] = [];
  for (const key of keys) {
    const id = `${key.kid || ''}:${key.x || ''}:${key.y || ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(key);
  }
  return { keys: deduped };
}

/**
 * Key sources shared by receipt verification and the epoch-record check:
 * a caller-supplied JWKS, `--jwks-url` (any https URL), and `--fetch-jwks`
 * from an allowlisted host. A failed fetch is an error. It does not add a key.
 */
export async function loadIssuerJwks(
  source: {
    verification?: { jwks_uri?: string | null };
    issuer_signature?: { jws?: string };
  } | null | undefined,
  options: {
    jwks?: Jwks;
    jwksUri?: string;
    fetchJwks?: boolean;
    trustedJwksHosts?: readonly string[];
    fetchImpl?: typeof fetch;
    /** Do not open a socket. A JWKS fetch that would have run is not checked. */
    offline?: boolean;
  } = {},
): Promise<{ jwks?: Jwks; errors: string[] }> {
  return withOffline(options.offline, () => loadIssuerJwksNow(source, options));
}

async function loadIssuerJwksNow(
  source: {
    verification?: { jwks_uri?: string | null };
    issuer_signature?: { jws?: string };
  } | null | undefined,
  options: {
    jwks?: Jwks;
    jwksUri?: string;
    fetchJwks?: boolean;
    trustedJwksHosts?: readonly string[];
    fetchImpl?: typeof fetch;
    offline?: boolean;
  } = {},
): Promise<{ jwks?: Jwks; errors: string[] }> {
  const errors: string[] = [];
  let jwks = options.jwks;
  const trustedHosts = options.trustedJwksHosts ?? DEFAULT_TRUSTED_JWKS_HOSTS;
  if (options.jwksUri || options.fetchJwks) {
    const uri = options.jwksUri || issuerJwksUri(source);
    const allowed = !!uri && (options.jwksUri ? httpsUrl(uri) : jwksHostAllowed(uri, trustedHosts));
    if (uri && allowed) {
      try {
        const fetched = await fetchIssuerJwks(uri, options.fetchImpl);
        jwks = mergeJwks(jwks, fetched);
      } catch (err) {
        errors.push(`JWKS fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (options.jwksUri) {
      errors.push('JWKS URI rejected — only https URLs are fetched');
    } else if (options.fetchJwks && uri) {
      errors.push(`JWKS host untrusted: ${uri}`);
    }
  }
  return { jwks, errors };
}

/** Fetch a JWKS document. Caller decides whether the URL is a trust root. */
export async function fetchIssuerJwks(
  uri: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Jwks> {
  if (!httpsUrl(uri)) throw new Error('jwks_uri must be https');
  assertOnline('jwks');
  const res = await fetchNoRedirect(uri, {}, fetchImpl);
  if (!res.ok) throw new Error(`jwks_fetch_failed: ${res.status}`);
  const body = await res.json() as Jwks;
  if (!body || !Array.isArray(body.keys)) throw new Error('jwks_malformed');
  return body;
}

/**
 * Full receipt verification — trusted issuer signature, signed-claim facts,
 * optional on-chain payer and nullifier checks.
 *
 * Facts (amount, payer, payee, asset, tx, model) are taken only from a JWS
 * that verified under a trusted key. The embedded `issuer_jwk` is not trusted
 * unless its RFC 7638 thumbprint is a pinned kid, or the same key is in a JWKS.
 */
/** Extract JWS claims for payer binding. Prefers the JWS payload over the outer copy. */
export function receiptPayerClaims(receipt: XFuelReceipt): ReceiptPayerClaims {
  return receiptPayerClaimsFromEnvelope(receipt);
}

export interface VerifyReceiptOptions {
  /** Do not open a socket. A check that needs the network is not checked. */
  offline?: boolean;
  /** Caller-supplied JWKS. Every key in it is a trust root, matched by kid. */
  jwks?: Jwks;
  /**
   * Pinned trusted kids (RFC 7638 thumbprints). Defaults to the production
   * api.chit402.com issuer kid. Pass `[]` to disable the offline pin.
   */
  trustedKids?: readonly string[];
  /** Fetch JWKS from the receipt `jwks_uri` when its host is allowlisted. */
  fetchJwks?: boolean;
  /** Explicit JWKS URL. Any https URL is fetched; this is user-supplied trust. */
  jwksUri?: string;
  /** Hosts allowed for `fetchJwks`. Defaults to api.chit402.com. */
  trustedJwksHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  checkNullifier?: boolean;
  checkPayer?: boolean;
  rpcUrl?: string;
  solanaRpcUrl?: string;
  verifierAddress?: string;
  fetchSolanaTransaction?: SolanaRpcFetcher;
  fetchSolanaTransactionFinalized?: import('./solana-transfer-ix.js').SolanaFinalizedFetcher;
  fetchBaseReceipt?: BaseReceiptFetcher;
  /**
   * Tree head to check against the signed `tree_head_hash`. An equal root is
   * the issuance prefix and proves inclusion of this receipt. A different root
   * verifies only when `inclusion` proves the leaf is in that head.
   * A tree-head witness (anything beyond `{ root, tree_size }`) is checked
   * offline. A missing `issuer_signature` fails closed. The signature must
   * cover the outer size, root, and the other signed fields. The issuer-history
   * document fetched for this call is the one that trusts the head's kid.
   * No chain RPC.
   */
  head?: (ReceiptTreeHead & TreeHeadDocument) | null;
  /**
   * Inclusion witness for `head` when its root is not the signed prefix.
   * `leaf` is the 32-byte leaf hash hex. Without it the leaf is
   * SHA-256(0x00 || `${task_id}|${row_hash}`).
   */
  inclusion?: {
    leaf?: string | null;
    leaf_index?: number | null;
    tree_size?: number | null;
    row_hash?: string | null;
    proof?: InclusionStep[] | null;
    /**
     * Named head summary from an inclusion response. Used only when `head`
     * is omitted and the summary JWS verifies under JWKS or a pinned kid.
     */
    head?: unknown;
  } | null;
  /**
   * Fail when a recomputable hash has no preimage. A present `preimages`
   * block is always checked, even when this is false.
   */
  requirePreimages?: boolean;
  /** Signed issuer history document. Skips the network when set. */
  issuerHistory?: IssuerHistoryDocument | null;
  /** Fetch /.well-known/issuer-history.json. Unreachable warns unless strict. */
  fetchIssuerHistory?: boolean;
  /** Fail closed when the history cannot be loaded. */
  strictIssuerHistory?: boolean;
  /** Explicit history URL. Any https URL. */
  issuerHistoryUrl?: string | null;
  /** Exact issuer-history response bytes. SHA-256 must match a signed pin. */
  issuerHistoryBytes?: string | null;
  /**
   * Library seam. The CLI does not set this: 0.4.0 always checks history.
   * A skipped window is not a verified result. Callers that pass a document
   * still run the window.
   */
  skipIssuerHistory?: boolean;
  /** Ignored. `VERIFIED_NO_KEY_WINDOW` is retired. */
  labelSkippedKeyWindow?: boolean;
  /**
   * Earlier-epoch head and current-epoch head for a leaf that was carried
   * into the current log. Omitted for a receipt that is only in the current
   * epoch. Dates are read from the signed heads, not from this object.
   */
  carry?: {
    oldHead: CarryHead;
    oldInclusion: CarryInclusion;
    currentHead: CarryHead;
    currentInclusions: CarryInclusion[];
    row_hash?: string | null;
  } | null;
  /**
   * Stored canonical object (the GET /preimage body). SHA-256 must match
   * the signed payload_hash. Absent bytes are not rebuilt.
   */
  canonicalPreimage?: string | null;
  /** Holder salt. 64 lowercase hex. Malformed values are rejected, not normalized. */
  salt?: string | null;
  /**
   * Raw receipt JSON before `JSON.parse`. Duplicate keys survive only in
   * this text. The CLI passes the file or stdin. Without it the session
   * label is not applied: a library object falls back to `claim_mismatch`.
   * One leading U+FEFF is stripped before the scan.
   */
  rawText?: string | null;
  /**
   * Holder openings. `output` is raw bytes. The others are UTF-8 JSON of the
   * committed object.
   */
  open?: {
    output?: Buffer | null;
    accounting?: string | null;
    routing?: string | null;
    refusal?: string | null;
  } | null;
  /**
   * Optional local sidecar digest inputs. Bytes are hashed as given.
   * Nothing is fetched.
   */
  sidecarDigests?: SidecarDigestInput | null;
}

function normalizeBoundRoot(root: unknown): string | null {
  if (root == null || root === '') return null;
  const hex = String(root).replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

/**
 * Row hash for an offline leaf. Null and `''` are missing: do not hash `task_id|`.
 */
function inclusionRow(
  receipt: XFuelReceipt,
  inclusion: { row_hash?: string | null } | null | undefined,
): { ok: true; row: string } | { ok: false; reason: 'row_hash_mismatch' | 'no_leaf' } {
  const bound = boundRowHash(receipt, inclusion);
  if (!bound.ok) return bound;
  if (bound.row == null || bound.row === '') return { ok: false, reason: 'no_leaf' };
  return { ok: true, row: bound.row };
}

/**
 * Bind a supplied inclusion proof to its leaf index and tree size.
 * The head's size, when present, has to be the inclusion's size.
 */
function offlineInclusionBound(
  receipt: XFuelReceipt,
  head: { root?: string | null; tree_size?: number | null } | null | undefined,
  inclusion: NonNullable<VerifyReceiptOptions['inclusion']>,
): { ok: true } | { ok: false; reason: string } {
  const index = inclusion.leaf_index;
  const size = inclusion.tree_size ?? head?.tree_size;
  if (head?.tree_size != null && inclusion.tree_size != null
    && Number(head.tree_size) !== Number(inclusion.tree_size)) {
    return { ok: false, reason: 'tree_size_mismatch' };
  }
  if (index == null || size == null || !Array.isArray(inclusion.proof)) {
    return { ok: false, reason: 'inclusion_failed' };
  }
  const root = normalizeBoundRoot(head?.root) || normalizeBoundRoot(
    (inclusion as { root?: string | null }).root,
  );
  if (!root) return { ok: false, reason: 'bad_root' };
  if (receipt.task_id == null) return { ok: false, reason: 'missing_task_id' };
  const bound = inclusionRow(receipt, inclusion);
  if (!bound.ok) return bound;
  const leaf = leafHash(Buffer.from(`${receipt.task_id}|${bound.row}`));
  if (typeof inclusion.leaf === 'string' && /^[0-9a-fA-F]{64}$/.test(inclusion.leaf)
    && inclusion.leaf.toLowerCase() !== leaf.toString('hex')) {
    return { ok: false, reason: 'leaf_mismatch' };
  }
  const included = verifyMerkleInclusion(leaf, Number(index), Number(size), root, inclusion.proof);
  return included ? { ok: true } : { ok: false, reason: 'inclusion_failed' };
}

/**
 * `{ root }` and `{ root, tree_size }` only compare a signed tree_head_hash.
 * Any other supplied head is an offline tree-head witness and needs a signature.
 */
function offlineHeadNeedsSignature(head: TreeHeadDocument | null | undefined): boolean {
  if (!head || typeof head !== 'object') return false;
  return Object.keys(head).some((key) => key !== 'root' && key !== 'tree_size');
}

function suppliedHeadCovers(
  receipt: XFuelReceipt,
  signedRoot: string,
  head: ReceiptTreeHead,
  inclusion: VerifyReceiptOptions['inclusion'],
): boolean {
  const signed = normalizeBoundRoot(signedRoot);
  const supplied = normalizeBoundRoot(head?.root);
  if (!signed || !supplied) return false;
  if (signed === supplied) return true;
  if (!inclusion || !Array.isArray(inclusion.proof) || inclusion.leaf_index == null) return true;
  if (receipt.task_id == null) return false;
  const bound = inclusionRow(receipt, inclusion);
  if (!bound.ok) return false;
  const leaf = leafHash(Buffer.from(`${receipt.task_id}|${bound.row}`));
  if (typeof inclusion.leaf === 'string' && /^[0-9a-fA-F]{64}$/.test(inclusion.leaf)
    && inclusion.leaf.toLowerCase() !== leaf.toString('hex')) {
    return false;
  }
  const size = inclusion.tree_size ?? head.tree_size;
  if (size == null || !Number.isInteger(Number(size))) return false;
  return verifyMerkleInclusion(
    leaf,
    Number(inclusion.leaf_index),
    Number(size),
    supplied,
    inclusion.proof,
  );
}

/** v1–v10 verifier. A v11 payload is `unsupported_version` and is not checked as v10. */
export async function verifyReceiptUpToV10(
  receipt: XFuelReceipt,
  options: VerifyReceiptOptions = {},
): Promise<ReceiptVerification> {
  return verifyReceiptUpToV10Impl(receipt, options, verifyReceipt);
}

/** The only `chit402.*` schema a signed receipt payload may name (exact). */
const RECEIPT_SIGNED_SCHEMAS: ReadonlySet<string> = new Set(['chit402.foreign_payout.v1']);

/**
 * Allowlist, not a denylist: any signed schema in the `chit402` namespace
 * that is not exactly a receipt schema is an issuer document (tree head,
 * epoch, history, quarantine list, EIP-712 record, public attestation and
 * the rest), whatever its case, leading space or separators.
 */
function nonReceiptSignedSchema(schema: string): boolean {
  // Issuers write schemas in printable ASCII. Anything else (control or
  // format characters such as a zero-width space, or a lookalike such as
  // U+0130) is refused before the allowlist, so no prefix hides chit402.
  if (/[^\x20-\x7e]/.test(schema)) return true;
  if (RECEIPT_SIGNED_SCHEMAS.has(schema)) return false;
  return /^chit402(?![a-z0-9])/.test(schema.trim().toLowerCase());
}

/**
 * Economic payment fields that, when on the outer receipt, are always in the
 * signed payment of issued receipts. `settled_amount` is not listed: older
 * payload versions show it on the outer receipt without signing it.
 */
const SIGNED_PAYMENT_ECONOMIC = [
  'rail', 'ref', 'asset', 'payee', 'gross_amount', 'net_amount', 'fee_amount',
  'protocol_fee_bps', 'platform_fee', 'platform_fee_bps', 'accounting', 'transfer_ix',
] as const;

const EVM_ADDRESS_EXACT = /^0x[0-9a-fA-F]{40}$/;

/**
 * Exact comparison, except two EVM hex addresses compare without case.
 * No Unicode folding: base58 and other strings are case-sensitive.
 */
function samePartyAddress(outer: unknown, signed: string): boolean {
  if (typeof outer !== 'string') return false;
  if (outer === signed) return true;
  return EVM_ADDRESS_EXACT.test(outer) && EVM_ADDRESS_EXACT.test(signed)
    && outer.toLowerCase() === signed.toLowerCase();
}

function sameCanonical(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  try {
    return jcsCanonicalize(a) === jcsCanonicalize(b);
  } catch {
    return false;
  }
}

function signedReceiptBindingErrors(
  receipt: XFuelReceipt,
  claims: Record<string, unknown> | undefined,
): string[] {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
    return ['signed payload is not a receipt'];
  }
  const schema = typeof claims.schema === 'string' ? claims.schema : null;
  if (schema && nonReceiptSignedSchema(schema)) {
    return [`signed payload is not a receipt (schema ${schema})`];
  }
  const errs: string[] = [];
  const outerTask = (receipt as { task_id?: unknown }).task_id;
  if (typeof claims.task_id !== 'string' || !claims.task_id) {
    errs.push('signed payload has no task_id');
  } else if (claims.task_id !== outerTask) {
    errs.push('signed task_id does not match receipt');
  }
  const outerPayment = (receipt as { payment?: unknown }).payment;
  const hasOuterPayment = !!outerPayment && typeof outerPayment === 'object'
    && Object.keys(outerPayment as object).length > 0;
  if (hasOuterPayment) {
    const signedPayment = claims.payment;
    if (signedPayment == null || typeof signedPayment !== 'object' || Array.isArray(signedPayment)) {
      errs.push('payment is not covered by the issuer signature');
    } else {
      const signed = signedPayment as Record<string, unknown>;
      const outer = outerPayment as Record<string, unknown>;
      if (Object.keys(signed).length === 0) {
        errs.push('payment is not covered by the issuer signature');
      }
      // Economic fields on the outer payment must be signed with an equal value.
      // Display fields (network, explorer_url, collected, ...) were never signed.
      for (const key of SIGNED_PAYMENT_ECONOMIC) {
        if (!Object.prototype.hasOwnProperty.call(outer, key)) continue;
        if (!Object.prototype.hasOwnProperty.call(signed, key)) {
          errs.push(`payment.${key} is not covered by the issuer signature`);
        }
      }
      // Any field present on both sides must be canonically equal.
      for (const [key, value] of Object.entries(outer)) {
        if (Object.prototype.hasOwnProperty.call(signed, key) && !sameCanonical(value, signed[key])) {
          errs.push(`payment.${key} does not match the signed value`);
        }
      }
    }
  }
  // Outer payTo / payer on a payment (foreign payouts) must name the signed
  // payee / payer. Exact, except 0x-hex EVM addresses compare without case.
  if (hasOuterPayment) {
    const outer = outerPayment as Record<string, unknown>;
    const signedPay = (claims.payment && typeof claims.payment === 'object' ? claims.payment : {}) as Record<string, unknown>;
    const binding = (claims.caller_binding && typeof claims.caller_binding === 'object' ? claims.caller_binding : {}) as Record<string, unknown>;
    const parties: Array<[string, unknown[]]> = [
      ['payTo', [signedPay.payee, claims.payee]],
      ['payer', [claims.payer, signedPay.payer, binding.payer_wallet]],
    ];
    for (const [key, candidates] of parties) {
      if (!Object.prototype.hasOwnProperty.call(outer, key)) continue;
      const value = outer[key];
      const signedValue = candidates.find((c) => typeof c === 'string' && c.length > 0) as string | undefined;
      if (signedValue === undefined) {
        errs.push(`payment.${key} is not covered by the issuer signature`);
      } else if (!samePartyAddress(value, signedValue)) {
        errs.push(`payment.${key} does not match the signed value`);
      }
    }
  }
  return errs;
}

/**
 * Verify a receipt. `overall` is never more generous than the CLI:
 * `verified` needs a trusted issuer signature, and a result the shared
 * verdict maps to INVALID (exit 1) is always `failed`. `verdict` carries that
 * mapping (0 / 1 / 2) for the checks this call ran. The library does not
 * fetch the public log or the anchors, so a check that did not run is
 * could_not_check; use `checkReceiptInput` from `chit402-verify/check-input`
 * for the full CLI verdict.
 */
function libraryFromV13(verdict: VerifyVerdict): ReceiptVerification {
  const exit = verdict.exit_code;
  return {
    receipt_id: null,
    binding: { verified: false, expected: null, recomputed: null, matches: false, covers: [] },
    issuer_signature: { checked: false, valid: false, reason: 'bind-v1 not implemented' },
    payer: { checked: exit === 0, valid: exit === 0, outcome: exit === 0 ? 'pass' : exit === 1 ? 'fail' : 'unchecked' },
    nullifier: { verified: false, nullifier: null, anchored: null },
    output_hash: null,
    hub: null,
    model: null,
    amount_usdc: null,
    tx: null,
    claim_mismatches: [],
    unsigned_fields: [],
    verified_scope: 'signed_claims',
    claim_id: 'not_present_legacy',
    head_binding: null,
    receipt_lane: {} as ReceiptVerification['receipt_lane'],
    preimages: { checked: false, ok: true, errors: [], fields: [] },
    issuer_history: {
      checked: verdict.history.source != null,
      ok: exit === 0,
      unreachable: exit === 2,
      warning: null,
      reason: verdict.reason,
      kid: null,
      document: null,
      loaded: verdict.history.source != null,
    },
    warnings: [],
    overall: exit === 0 ? 'verified' : exit === 1 ? 'failed' : 'partial',
    verdict: {
      result: verdict.result,
      exit_code: verdict.exit_code,
      reason: verdict.reason,
      checks: verdict.checks,
    },
    errors: verdict.reason ? [verdict.reason] : [],
    receipt_version: 13,
    version_source: 'signed',
  };
}

export async function verifyReceipt(
  receipt: XFuelReceipt,
  options: VerifyReceiptOptions = {},
): Promise<ReceiptVerification> {
  return withOffline(options.offline, () => verifyReceiptNow(receipt, options));
}

async function verifyReceiptNow(
  receipt: XFuelReceipt,
  options: VerifyReceiptOptions = {},
): Promise<ReceiptVerification> {
  if (isExactV13Receipt(receipt) || isServedShape(receipt)) {
    const verdict = await verifyV13Document(receipt, options);
    return libraryFromV13(verdict);
  }
  const result = await verifyReceiptChecks(receipt, options);
  attachPayerBinding(receipt, result, options);
  return withLibraryVerdict(receipt, result);
}

/**
 * Check a `payer_binding` (status `signed`) beside the receipt against the
 * verified receipt claims, under the key that verified the receipt JWS.
 * Nothing is added when the receipt carries no signed binding.
 */
function attachPayerBinding(receipt: XFuelReceipt, result: ReceiptVerification, options: VerifyReceiptOptions): void {
  const outer = (receipt as { payer_binding?: unknown }).payer_binding;
  if (outer === undefined || outer === null) return;
  const view = (typeof outer === 'object' && !Array.isArray(outer) ? outer : {}) as {
    status?: unknown; binding?: unknown; payer_salt?: unknown;
  };
  if (view.status !== 'signed') {
    // `pending` and `missing` are what the issuer shows before a binding is
    // signed: nothing to check, nothing printed. Anything else is reported
    // as present and not checked, so it is not silently dropped.
    if (view.status === 'pending' || view.status === 'missing') return;
    result.payer_binding = { checked: false, valid: false, reason: 'status_unknown' };
    return;
  }
  const sig = result.issuer_signature;
  // `key_trusted === false` cannot come with `valid === true` today; it is
  // kept as defense in depth if a trust path ever changes.
  if (sig.valid !== true || sig.key_trusted === false || !sig.payload || typeof sig.kid !== 'string') {
    result.payer_binding = { checked: false, valid: false, reason: 'receipt_signature_untrusted' };
    return;
  }
  const candidates: unknown[] = [
    ...(options.jwks?.keys || []),
    ...((options.issuerHistory?.entries || []) as Array<{ jwk?: unknown }>).map((entry) => entry?.jwk),
    receipt.issuer_signature?.issuer_jwk,
  ];
  let jwk = keyForKid(sig.kid, candidates);
  let bindingKid = sig.kid;
  if (!jwk && sig.trust === 'jwks') {
    // A caller JWKS may label the key with a kid that is not its RFC 7638
    // thumbprint. Use the JWKS key that verified the receipt JWS; the
    // binding names that key by its thumbprint.
    const jws = receipt.issuer_signature?.jws;
    const verifying = typeof jws === 'string'
      ? jwksCandidates(options.jwks, sig.kid).find((key) => (
        verifyIssuerJws(jws, key, { expectTyp: ISSUER_JWS_TYP.receipt }).valid
      ))
      : undefined;
    if (verifying) {
      jwk = verifying;
      bindingKid = jwkThumbprint(verifying);
    }
  }
  if (!jwk) {
    result.payer_binding = { checked: false, valid: false, reason: 'key_unavailable' };
    return;
  }
  // Same row source as the log leaf: two row hashes that disagree fail.
  const bound = boundRowHash(receipt);
  const check: PayerBindingCheck = bound.ok
    ? verifyReceiptBindingEip712(view.binding, {
      claims: sig.payload,
      kid: bindingKid,
      jwk,
      rowHash: bound.row,
      payerSalt: view.payer_salt,
    })
    : { checked: true, valid: false, reason: bound.reason };
  result.payer_binding = check;
  if (check.checked && !check.valid) {
    if (!result.errors.includes('payer_binding_invalid')) result.errors.push('payer_binding_invalid');
    result.overall = 'failed';
  }
}

function hasCompactJws(receipt: XFuelReceipt | null | undefined): boolean {
  const jws = receipt?.issuer_signature?.jws;
  return typeof jws === 'string' && jws.length > 0;
}

function withLibraryVerdict(receipt: XFuelReceipt, result: ReceiptVerification): ReceiptVerification {
  const trusted = result.issuer_signature.valid === true && result.issuer_signature.key_trusted !== false;
  const failed = result.overall === 'failed';
  // A failure the library found outside the six named checks (offline
  // inclusion, head trust, preimages, refusal) still maps to exit 1. A
  // version the verifier does not support keeps exit 1 here and names
  // unsupported_version, so the verdict carries the upgrade next step.
  const unsupported = (result.errors || []).includes('unsupported_version');
  const digestMismatch = (result.errors || []).includes('sidecar_digest_mismatch');
  const bindingInvalid = result.payer_binding?.checked === true && result.payer_binding.valid === false;
  // A digest mismatch names the verdict only when it is the failure. Any
  // other library error, including one that is not a named check, stays
  // the reported reason.
  const earlierFailure = (result.errors || []).some((e) => e !== 'sidecar_digest_mismatch');
  const failureReason = failed
    ? (unsupported ? 'unsupported_version' : digestMismatch && !earlierFailure ? 'sidecar_digest_mismatch' : (bindingInvalid ? 'payer_binding_invalid' : 'invalid'))
    : null;
  // A trusted detached legacy signature is still a signature check. A
  // document with neither is the CLI's unsigned path.
  const mapped = hasCompactJws(receipt) || trusted
    ? verdictFromVerification(result, {
      version: verifierPackageVersion(),
      receiptId: result.receipt_id,
      payerRequired: true,
      failureReason,
    })
    : unsignedDocumentVerdict({ version: verifierPackageVersion(), failureReason });
  const signed = result.issuer_signature.valid === true
    ? (result.issuer_signature.payload as Record<string, unknown> | undefined) ?? null
    : null;
  const full = applySidecarVerdict(
    mapped,
    signed,
    result.sidecar_digests ?? null,
    (result.errors || []).includes('sidecar_digest_mismatch'),
  );
  stampSessionCoverage(full, result.not_covered_by_signature);
  // `overall` is read from the shared verdict. Only exit 0 is verified.
  // Exit 1 is failed. Exit 2 is partial: some check did not run.
  if (full.exit_code === 0) {
    if (result.overall !== 'verified' && result.overall !== 'verified_carried_forward') result.overall = 'verified';
  } else if (full.exit_code === 1) {
    result.overall = 'failed';
  } else {
    result.overall = 'partial';
  }
  result.verdict = {
    result: full.result,
    exit_code: full.exit_code,
    reason: full.reason,
    checks: full.checks,
    ...(full.not_covered_by_signature ? { not_covered_by_signature: full.not_covered_by_signature } : {}),
    ...(full.sidecar_digests ? { sidecar_digests: full.sidecar_digests } : {}),
  };
  return result;
}

function verifierPackageVersion(): string {
  try {
    // dist/index.js sits one level below package.json.
    const pkg = createRequire(__filename)('../package.json') as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** L1 closed list refusal reason. */
export const LEGACY_FORM_NOT_ALLOWLISTED = 'legacy_form_not_allowlisted';

/** Mark a result refused by its version window. Same shape as a key-window failure. */
function applyVersionWindowFailure(result: ReceiptVerification, reason: string): void {
  result.issuer_history = {
    ...result.issuer_history,
    checked: true,
    ok: false,
    unreachable: false,
    reason,
  };
  if (!result.errors.includes(`issuer history: ${reason}`)) result.errors.push(`issuer history: ${reason}`);
  result.overall = 'failed';
}

async function verifyReceiptChecks(
  receipt: XFuelReceipt,
  options: VerifyReceiptOptions = {},
): Promise<ReceiptVerification> {
  let gate: ReturnType<typeof classifyReceiptDocument>;
  try {
    gate = classifyReceiptDocument(receipt);
  } catch {
    return rejectReceiptVersion(receipt, ['unsupported_version'], 'unsupported_version');
  }
  const identityErrors = legacyIdentityErrors(receipt);
  if (identityErrors.length) {
    return rejectReceiptVersion(receipt, identityErrors, identityErrors[0]);
  }
  if (!gate.ok) {
    return rejectReceiptVersion(receipt, gate.errors, gate.reason);
  }
  const snapshot = readTestSnapshot(options);
  // L1: a v4/v5 receipt whose version is not signed, or a detached
  // signature, is admitted only by exact fingerprint on the bundled closed
  // list. The list is empty, so these forms have no path. A listed receipt
  // continues to the signature check below; the list never replaces it.
  const detachedForm = gate.family === 'unsigned'
    && !receipt.issuer_signature?.jws
    && typeof receipt.issuer_signature?.value === 'string';
  const inferredForm = gate.family === 'legacy' && gate.version_source === 'inferred';
  if ((detachedForm || inferredForm)
    && !onLegacyAllowlistInternal(legacyReceiptFingerprint(receipt), snapshot?.legacyAllowlist ?? loadBundledLegacyAllowlistInternal())) {
    return rejectReceiptVersion(receipt, [LEGACY_FORM_NOT_ALLOWLISTED], LEGACY_FORM_NOT_ALLOWLISTED);
  }
  // Null when no production-signed windows are bundled: no window check runs.
  const versionWindows = activeVersionWindows(snapshot?.versionWindows);
  if (gate.family === 'v11') {
    const v11 = await verifyV11Receipt(receipt, options);
    if (versionWindows && v11.issuer_signature?.valid === true) {
      const issued = (v11.issuer_signature.payload as Record<string, unknown> | undefined)?.issued_at;
      const window = checkSignedTime('v11', issued, versionWindows);
      if (!window.ok) applyVersionWindowFailure(v11, window.reason);
    }
    const v11Claims = v11.issuer_signature?.valid === true
      ? (v11.issuer_signature.payload || {}) as Record<string, unknown>
      : null;
    if (signedClaimsAreSidecar(v11Claims)) {
      v11.errors = [...(v11.errors || []), 'sidecar_v11_unsupported'];
      v11.overall = 'failed';
    }
    return Object.assign(v11, { receipt_version: 11, version_source: 'signed' as const });
  }
  const versionStamp = gate.family === 'legacy'
    ? { receipt_version: gate.version, version_source: gate.version_source }
    : {};
  const errors: string[] = [];
  const trustedKids = options.trustedKids ?? DEFAULT_TRUSTED_ISSUER_KIDS;
  const trustedHosts = options.trustedJwksHosts ?? DEFAULT_TRUSTED_JWKS_HOSTS;

  const loadedKeys = await loadIssuerJwks(receipt, {
    jwks: options.jwks,
    jwksUri: options.jwksUri,
    fetchJwks: options.fetchJwks,
    trustedJwksHosts: trustedHosts,
    fetchImpl: options.fetchImpl,
  });
  const jwks = loadedKeys.jwks;
  errors.push(...loadedKeys.errors);

  let issuer_signature: IssuerSignatureVerification;
  if (receipt.issuer_signature?.jws || receipt.issuer_signature?.value) {
    issuer_signature = verifyIssuerSignatureTrusted(receipt, jwks, {
      trustedKids,
      legacyHistory: receipt.issuer_signature?.jws
        ? null
        : pinnedLegacyHistory({
          issuerHistory: options.issuerHistory ?? null,
          issuerHistoryBytes: options.issuerHistoryBytes ?? null,
          trustedKids,
        }),
    });
    if (issuer_signature.checked && !issuer_signature.valid) {
      errors.push(issuer_signature.reason === KEY_UNTRUSTED
        ? KEY_UNTRUSTED
        : `Issuer signature invalid: ${issuer_signature.reason}`);
    }
  } else if (receipt.issuer_signature) {
    issuer_signature = {
      checked: false,
      valid: false,
      key_trusted: false,
      kid: receipt.issuer_signature.kid,
      reason: 'JWKS not provided — pass jwks option to verify issuer signature',
    };
  } else {
    issuer_signature = {
      checked: false,
      valid: false,
      key_trusted: false,
      reason: 'No issuer signature present on receipt',
    };
  }

  const decoded = receipt.issuer_signature?.jws
    ? decodeJwsPayload(receipt.issuer_signature.jws)
    : null;
  const compared = outerClaimReport(receipt, decoded, { outerText: options.rawText ?? null });
  const claim_mismatches = compared.mismatches;
  const not_covered_by_signature = compared.notCovered;
  const unsigned_fields = unsignedOuterFields(receipt, decoded);
  for (const mismatch of claim_mismatches) {
    errors.push(`outer/signed mismatch: ${mismatch.field} (outer ${mismatch.outer}, signed ${mismatch.signed})`);
  }

  const verifiedClaims = issuer_signature.valid ? issuer_signature.payload : undefined;
  const claim_id = claimIdVerdict(issuer_signature.valid ? verifiedClaims : decoded);
  if (issuer_signature.valid && claim_id === 'refused') {
    errors.push('payment.ref is set and claim_id is null');
  }

  const signedPayForIx = verifiedClaims ? asRecord(verifiedClaims.payment) : null;
  const outerPayment = asRecord((receipt as { payment?: unknown }).payment);
  // Signed locator claims are readable only after the issuer signature
  // verifies. An unchecked signature is not an unsigned locator.
  const transferIxInspect = issuer_signature.valid
    ? inspectReceiptTransferIx({
      paymentRef: claimString(signedPayForIx?.ref) ?? claimString(outerPayment?.ref),
      asset: claimString(signedPayForIx?.asset) ?? claimString(outerPayment?.asset),
      signedTransferIx: signedPayForIx && Object.prototype.hasOwnProperty.call(signedPayForIx, 'transfer_ix')
        ? signedPayForIx.transfer_ix
        : undefined,
      outerTransferIx: outerPayment && Object.prototype.hasOwnProperty.call(outerPayment, 'transfer_ix')
        ? outerPayment.transfer_ix
        : undefined,
    })
    : { present: false, ok: true, exit: 0 as const, reason: null, locator: null, signature: null, cluster: null };
  if (transferIxInspect.present && !transferIxInspect.ok) {
    errors.push(transferIxInspect.reason || 'transfer_ix_malformed');
  }

  const headVerdict = headBindingVerdict(issuer_signature.valid ? verifiedClaims : null);
  const headMissing = headVerdict === 'missing';
  if (headMissing) {
    errors.push('payload v9 requires tree_head_hash and tolerance inside signed claims');
  }
  const signedBinding = headVerdict === 'ok' ? signedHeadBinding(verifiedClaims) : null;
  // A published head may differ from the signed prefix. That is not a failure.
  // An inclusion proof, when one is supplied, must be for this receipt's leaf
  // (`task_id|row_hash`), not an arbitrary hash already in the tree.
  // A head inside the inclusion is a summary. It counts only when its JWS
  // verifies under JWKS or a pinned kid. A key carried beside that JWS is
  // not a trust root. A caller-supplied head wins.
  const witnessHead = (options.head
    ?? headTrustedFromInclusion(options.inclusion, { jwks, trustedKids })
    ?? null) as (ReceiptTreeHead & TreeHeadDocument) | null;
  let headMismatch = false;
  let sizeMismatch = false;
  if (witnessHead && options.inclusion
    && witnessHead.tree_size != null
    && options.inclusion.tree_size != null
    && Number(witnessHead.tree_size) !== Number(options.inclusion.tree_size)) {
    sizeMismatch = true;
    errors.push('tree_size_mismatch');
  } else if (signedBinding?.tree_head_hash && witnessHead?.root && options.inclusion) {
    if (!suppliedHeadCovers(receipt, signedBinding.tree_head_hash, witnessHead, options.inclusion)) {
      headMismatch = true;
      errors.push('tree_head_mismatch');
    }
  }

  const issuedAt = (verifiedClaims && 'iat' in verifiedClaims ? verifiedClaims.iat : null)
    ?? decoded?.iat
    ?? receipt.created_at
    ?? null;
  const historyPin = readIssuerHistoryPin(verifiedClaims as Record<string, unknown> | null);
  const payloadVersion = Number(verifiedClaims?.payload_version);
  // Payload v10 signs the history pin. A missing pin fails even when the
  // caller did not pass a history file or ask for a fetch.
  const pinRequired = !options.skipIssuerHistory
    && Number.isFinite(payloadVersion)
    && payloadVersion >= CANONICAL_PAYLOAD_VERSION;
  const historyAsked = pinRequired || (!options.skipIssuerHistory && !!(
    options.issuerHistory
    || options.issuerHistoryBytes
    || options.fetchIssuerHistory
    || options.strictIssuerHistory
    || options.issuerHistoryUrl
    || historyPin
  ));
  let issuer_history: IssuerHistoryCheck = historyAsked
    ? await checkReceiptIssuerHistory(receipt, {
      document: options.issuerHistory ?? null,
      documentBytes: options.issuerHistoryBytes ?? null,
      fetchHistory: options.fetchIssuerHistory === true || options.strictIssuerHistory === true,
      strict: options.strictIssuerHistory === true,
      historyUrl: options.issuerHistoryUrl ?? null,
      trustedKids,
      fetchImpl: options.fetchImpl,
      trustedHosts,
      issuedAt,
      kid: issuer_signature.kid ?? receipt.issuer_signature?.kid ?? null,
      pin: historyPin,
      requirePin: pinRequired,
      bundleDocument: readTestSnapshot(options)?.issuerHistory?.document ?? null,
      jwks: historySignerJwks(options.trustedKids, options.jwks),
    })
    : {
      checked: false,
      ok: true,
      unreachable: false,
      warning: null,
      reason: null,
      kid: issuer_signature.kid ?? receipt.issuer_signature?.kid ?? null,
      document: null,
      loaded: false,
    };

  // Signed-time window (rule #1a): the signed iat must be inside the
  // version's window. Checked only on a valid signature, so an unsigned or
  // badly signed receipt keeps its existing reason.
  // L1 forms (admitted above only by exact fingerprint) have no window.
  if (versionWindows && issuer_signature.valid && verifiedClaims && !options.skipIssuerHistory && !inferredForm && !detachedForm) {
    const version = Number((verifiedClaims as Record<string, unknown>).payload_version);
    const root = (verifiedClaims as Record<string, unknown>).issuer_root;
    const id = windowIdForPayloadVersion(version, root != null && typeof root === 'object');
    const window = checkSignedTime(id, (verifiedClaims as Record<string, unknown>).iat, versionWindows);
    if (!window.ok && !(issuer_history.checked && !issuer_history.ok)) {
      issuer_history = { ...issuer_history, checked: true, ok: false, unreachable: false, reason: window.reason };
    }
  }
  // Offline: a tree-head witness is trusted only when its ES256 signature
  // covers the outer size, root, and the other fields anchor mode already
  // compares. A missing signature is head_signature_missing. The history
  // body loaded above is the one this check trusts. Chain RPC is not used.
  let headTrustFailed = false;
  const suppliedHead = witnessHead;
  if (offlineHeadNeedsSignature(suppliedHead)) {
    const trust = verifyTreeHeadTrust(suppliedHead, carryTestSnapshot(options, {
      jwks,
      callerJwks: options.jwks,
      trustedKids,
      issuerHistory: issuer_history.document,
      strictIssuerHistory: options.strictIssuerHistory === true,
    }));
    if (!trust.ok) {
      headTrustFailed = true;
      errors.push(trust.reason || 'head_signature_invalid');
    } else if (issuer_history.loaded && !issuer_history.document) {
      headTrustFailed = true;
      errors.push('issuer_history_invalid');
    }
  }
  let inclusionFailed = false;
  if (!sizeMismatch && options.inclusion && (options.inclusion.proof || options.inclusion.leaf_index != null)) {
    const bound = offlineInclusionBound(receipt, witnessHead, options.inclusion);
    if (!bound.ok) {
      inclusionFailed = true;
      errors.push(bound.reason);
    }
  }

  const trustedSignature = issuer_signature.valid === true && issuer_signature.key_trusted !== false;
  let binding: BindingVerification;
  if (receipt.issuer_signature?.jws) {
    if (verifiedClaims) {
      binding = verifyBinding(receiptViewFromClaims(receipt, verifiedClaims));
    } else {
      binding = {
        verified: false,
        expected: null,
        recomputed: null,
        matches: false,
        covers: [],
        reason: issuer_signature.reason === KEY_UNTRUSTED
          ? 'Binding not checked — issuer key untrusted'
          : 'Binding not checked — issuer signature not verified',
      };
    }
  } else if (trustedSignature) {
    // Detached legacy signature: it signs a payload rebuilt from these outer
    // fields, expected_commitment included, so the binding is covered.
    binding = verifyBinding(receipt);
  } else {
    // No trusted signature: a binding the document computed over its own
    // fields proves only that it agrees with itself.
    binding = {
      verified: false,
      expected: null,
      recomputed: null,
      matches: false,
      covers: [],
      reason: 'Binding not checked: no trusted issuer signature',
    };
  }
  if (!binding.matches && binding.expected) {
    errors.push('Payment binding mismatch');
  }

  const signedPayerClaims = verifiedClaims ? payerClaimsFromPayload(verifiedClaims) : null;

  let payer: PayerVerification;
  if (options.checkPayer) {
    if (!signedPayerClaims) {
      payer = {
        checked: false,
        valid: false,
        outcome: 'unchecked',
        reason: 'Payer facts come from verified signed claims — issuer signature is not trusted',
      };
    } else {
      const payerResult = await verifyPayerBinding(signedPayerClaims, {
        rpcUrl: options.rpcUrl,
        solanaRpcUrl: options.solanaRpcUrl,
        fetchSolanaTransaction: options.fetchSolanaTransaction,
        fetchSolanaTransactionFinalized: options.fetchSolanaTransactionFinalized,
        fetchBaseReceipt: options.fetchBaseReceipt,
      });
      const outcome = payerCheckOutcome(payerResult);
      payer = {
        checked: outcome === 'fail' || outcome === 'pass',
        valid: outcome === 'pass',
        outcome,
        rail: payerResult.rail,
        reason: payerResult.reason,
        payer_wallet: payerResult.payerWallet ?? signedPayerClaims.caller_binding?.payer_wallet ?? null,
        payee: signedPayerClaims.payment?.payee ?? null,
        asset: signedPayerClaims.payment?.asset ?? null,
        amount: payerResult.expectedAmount ?? signedPayerClaims.payment?.gross_amount ?? null,
      };
      if (outcome === 'fail') {
        errors.push(`Payer binding mismatch: ${payerResult.reason}`);
      }
    }
  } else if (signedPayerClaims?.caller_binding?.payer_wallet && signedPayerClaims.payment?.ref) {
    payer = {
      checked: false,
      valid: false,
      payer_wallet: signedPayerClaims.caller_binding.payer_wallet,
      payee: signedPayerClaims.payment.payee ?? null,
      asset: signedPayerClaims.payment.asset ?? null,
      amount: signedPayerClaims.payment.gross_amount ?? null,
      reason: 'On-chain payer check not requested — pass checkPayer: true',
    };
  } else if (!receipt.issuer_signature?.jws && receipt.caller_binding?.payer_wallet && receipt.payment?.ref) {
    payer = {
      checked: false,
      valid: false,
      reason: 'On-chain payer check not requested — pass checkPayer: true',
    };
  } else if (receipt.issuer_signature?.jws && !issuer_signature.valid) {
    payer = {
      checked: false,
      valid: false,
      reason: 'Payer facts come from verified signed claims — issuer signature is not trusted',
    };
  } else {
    payer = {
      checked: false,
      valid: false,
      reason: 'No payer_wallet or payment.ref to verify',
    };
  }

  // The nullifier is read from verified signed claims only. An outer
  // proof.nullifier the signature does not cover is not checked or reported.
  const signedNullifier = claimString(asRecord(verifiedClaims?.proof)?.nullifier);
  const outerNullifier = claimString(receipt.proof?.nullifier);
  const nullifierUnsigned = !!outerNullifier && !signedNullifier;
  let nullifier: NullifierVerification;
  if (options.checkNullifier && signedNullifier) {
    nullifier = await verifyNullifier({ proof: { nullifier: signedNullifier } } as XFuelReceipt, {
      rpcUrl: options.rpcUrl,
      verifierAddress: options.verifierAddress,
    });
    if (nullifier.verified && nullifier.anchored === false) {
      errors.push('Nullifier not anchored on-chain');
    }
  } else {
    nullifier = {
      verified: false,
      nullifier: signedNullifier,
      anchored: null,
      reason: nullifierUnsigned
        ? 'Nullifier is not in the signed claims; not checked'
        : options.checkNullifier
          ? 'No nullifier present'
          : 'On-chain check not requested',
    };
  }

  const facts = factsFromClaims(verifiedClaims);

  const warnings: string[] = [];
  if (transferIxInspect.present && transferIxInspect.ok && payer.outcome !== 'pass' && payer.outcome !== 'fail') {
    warnings.push(TRANSFER_IX_OFFLINE_LABEL);
  }
  const preimages = await verifyPublishedPreimages(receipt as unknown as Record<string, unknown>, {
    requirePreimages: options.requirePreimages === true,
    fetchImpl: options.fetchImpl,
    trustedHosts,
  });
  if (!preimages.ok) errors.push(...preimages.errors);

  const signedPayloadHash = verifiedClaims && 'payload_hash' in verifiedClaims
    ? verifiedClaims.payload_hash
    : null;
  const storedPreimage = typeof receipt.issuer_signature?.canonical_preimage === 'string'
    ? receipt.issuer_signature.canonical_preimage
    : null;
  let canonicalPreimageFailed = false;
  if (storedPreimage != null) {
    const storedCheck = verifyCanonicalPreimageBytes(storedPreimage, signedPayloadHash);
    if (!storedCheck.ok) {
      canonicalPreimageFailed = true;
      if (storedCheck.reason) errors.push(`canonical preimage: ${storedCheck.reason}`);
    }
  }
  if (typeof options.canonicalPreimage === 'string') {
    const fileCheck = verifyCanonicalPreimageBytes(options.canonicalPreimage, signedPayloadHash);
    if (!fileCheck.ok) {
      canonicalPreimageFailed = true;
      if (fileCheck.reason) errors.push(`canonical preimage: ${fileCheck.reason}`);
    }
  }

  if (issuer_history.warning) warnings.push(issuer_history.warning);
  // An unreachable history (including a refused redirect) is could not
  // check, not a failure.
  if (issuer_history.checked && !issuer_history.ok && issuer_history.reason && !issuer_history.unreachable) {
    errors.push(`issuer history: ${issuer_history.reason}`);
  }
  if (preimages.unreachable?.length) {
    warnings.push(`preimage not checked: ${preimages.unreachable.join(', ')}`);
  }

  const hasIssuerSig = !!receipt.issuer_signature;
  const jwksWasSupplied = !!(options.jwks || options.jwksUri || (options.fetchJwks && jwks));
  const claimRefused = issuer_signature.valid && claim_id === 'refused';
  const signatureFailed = hasIssuerSig && !issuer_signature.valid && (
    !!issuer_signature.checked
    || jwksWasSupplied
    || issuer_signature.reason === KEY_UNTRUSTED
    || issuer_signature.reason === 'no_matching_key'
    || issuer_signature.reason === 'empty_jwks'
  );
  const mismatchFailed = claim_mismatches.length > 0;
  const bindingFailed = !!(binding.expected && !binding.matches);
  const payerFailed = options.checkPayer === true && payer.outcome === 'fail';
  const transferIxFailed = transferIxInspect.present && !transferIxInspect.ok;
  const nullifierFailed = !!(
    options.checkNullifier
    && signedNullifier
    && nullifier.anchored === false
  );
  const signatureUnchecked = hasIssuerSig && !issuer_signature.checked;

  // Digest inputs are compared only with claims from a verified signature.
  // An unchecked or invalid JWS stays unchecked.
  const sidecarClaims = (verifiedClaims ?? null) as Record<string, unknown> | null;
  const sidecarDigest = issuer_signature.valid === true && signedClaimsAreSidecar(sidecarClaims)
    ? checkSidecarDigests(sidecarClaims, options.sidecarDigests)
    : { report: { request: null, response: null }, mismatch: false, incomplete: false };
  const sidecarDigestReport = sidecarDigest.report.request || sidecarDigest.report.response
    ? sidecarDigest.report
    : null;
  if (sidecarDigest.mismatch) {
    errors.push('sidecar_digest_mismatch');
  }

  let overall: 'verified' | 'partial' | 'failed' | 'verified_carried_forward';
  const preimageFailed = !preimages.ok;
  const historyFailed = issuer_history.checked && !issuer_history.ok && !issuer_history.unreachable;
  if (signatureFailed || mismatchFailed || bindingFailed || payerFailed || transferIxFailed || nullifierFailed || claimRefused || headMissing || headMismatch || sizeMismatch || headTrustFailed || inclusionFailed || preimageFailed || historyFailed || canonicalPreimageFailed || sidecarDigest.mismatch) {
    overall = 'failed';
  } else if (signatureUnchecked) {
    overall = 'partial';
  } else if (!trustedSignature) {
    // No trusted issuer signature is never verified, whatever the unsigned
    // fields say. The CLI gives the same document exit 2.
    overall = 'partial';
  } else if (signedClaimsAreSidecar(sidecarClaims)) {
    // A sidecar report is not a payment. It is never overall verified.
    overall = 'partial';
  } else if (
    (binding.matches || !binding.expected)
    && (!options.checkPayer || payer.outcome === 'pass')
    && (!options.checkNullifier || (signedNullifier ? nullifier.anchored === true : !nullifierUnsigned))
  ) {
    overall = 'verified';
  } else {
    overall = 'partial';
  }

  // A valid issuer signature counts only when it is over this receipt: the
  // signed payload must be a receipt-shaped object, name the same task_id,
  // and carry the payment block whenever the outer document has one. Other
  // issuer documents (tree heads, epochs, history) share the key and never
  // stand in for a receipt signature.
  // The detached `value` form signs a payload rebuilt from the receipt's own
  // fields, so it is bound by construction.
  if (issuer_signature.valid && receipt.issuer_signature?.jws) {
    const bindingErrors = signedReceiptBindingErrors(receipt, verifiedClaims);
    if (bindingErrors.length) {
      errors.push(...bindingErrors);
      overall = 'failed';
    }
  }

  // A refusal is a different document. Recognition uses the signed JWS
  // schema, not only the unsigned outer schema. A valid issuer signature
  // here must not be reported as a verified payment.
  const verifiedSchema = typeof verifiedClaims?.schema === 'string' ? verifiedClaims.schema : null;
  if (verifiedSchema === REFUSAL_SCHEMA || isRefusalDocument(receipt as unknown)) {
    errors.push('refusal document is not a payment receipt');
    overall = 'failed';
  }

  let carry_forward: CarryForwardView | null | undefined;
  if (options.carry) {
    const bound = boundRowHash(receipt, { row_hash: options.carry.row_hash });
    const leaf = !bound.ok || bound.row == null || bound.row === '' || receipt.task_id == null
      ? null
      : leafHash(Buffer.from(`${receipt.task_id}|${bound.row}`));
    const verdict = !bound.ok
      ? { applicable: true as const, ok: false as const, status: null, reason: bound.reason }
      : (bound.row == null || bound.row === '')
        ? { applicable: true as const, ok: false as const, status: null, reason: 'row_hash_missing' }
        : leaf
          ? verifyCarryForward({
            leaf,
            oldHead: options.carry.oldHead,
            oldInclusion: options.carry.oldInclusion,
            currentHead: options.carry.currentHead,
            currentInclusions: options.carry.currentInclusions,
            trustedKids,
            jwks,
          })
          : { applicable: true as const, ok: false as const, status: null, reason: 'not_in_tree' };
    if (verdict.applicable && !verdict.ok) {
      errors.push(verdict.reason);
      overall = 'failed';
    } else if (verdict.applicable && verdict.ok && overall === 'verified') {
      overall = 'verified_carried_forward';
      carry_forward = {
        status: verdict.status,
        issued_at: verdict.issued_at,
        issued_epoch: verdict.issued_epoch,
        logged_at: verdict.logged_at,
        logged_epoch: verdict.logged_epoch,
        leaf_index: verdict.leaf_index,
      };
    }
  }

  const signedPayment = asRecord(verifiedClaims?.payment);
  const signedSettlement = asRecord(verifiedClaims?.settlement);
  const receipt_lane = receiptLaneFromVerification({
    receipt,
    claims: {
      schema: verifiedSchema,
      payment: signedPayment ? {
        ref: typeof signedPayment.ref === 'string' ? signedPayment.ref : null,
        rail: typeof signedPayment.rail === 'string' ? signedPayment.rail : null,
        collected: typeof signedPayment.collected === 'boolean' ? signedPayment.collected : null,
      } : null,
      settlement: signedSettlement ? {
        kind: typeof signedSettlement.kind === 'string' ? signedSettlement.kind : null,
      } : null,
    },
    issuerValid: issuer_signature.valid === true,
    payer: { checked: payer.checked, valid: payer.valid },
    head: options.head ?? null,
  });

  return {
    receipt_id: issuer_signature.valid === true ? signedReceiptId(issuer_signature.payload) : null,
    binding,
    issuer_signature,
    payer,
    nullifier,
    output_hash: facts.output_hash,
    hub: facts.hub,
    model: facts.model,
    amount_usdc: facts.amount_usdc,
    tx: facts.tx,
    claim_mismatches,
    unsigned_fields,
    ...(not_covered_by_signature.length > 0 ? { not_covered_by_signature } : {}),
    verified_scope: 'signed_claims',
    claim_id,
    head_binding: signedBinding
      ? { tree_head_hash: signedBinding.tree_head_hash, tolerance: signedBinding.tolerance }
      : null,
    receipt_lane,
    preimages,
    issuer_history,
    warnings,
    ...(carry_forward ? { carry_forward } : {}),
    ...versionStamp,
    overall,
    errors,
    ...(sidecarDigestReport ? { sidecar_digests: sidecarDigestReport } : {}),
  };
}

export {
  resolvePinnedIssuerJwk,
  verifyIssuerJws,
  ISSUER_JWS_TYP,
  type IssuerJwsTyp,
  type VerifyIssuerJwsOptions,
  DEFAULT_TRUSTED_ISSUER_KIDS,
  DEFAULT_TRUSTED_JWKS_HOSTS,
  KEY_UNTRUSTED,
  jwkThumbprint,
  isPinnedTrustedJwk,
  jwksHostAllowed,
} from './jws.js';

export {
  evaluateIdentity,
  identityTrustHistory,
  evmEventOrder,
  utcSecond,
} from './identity-rows.js';
export type {
  IdentityReport,
  IdentitySourceReport,
  IdentityEvaluationInput,
  SettlementPosition,
  SettledPayer,
} from './identity-rows.js';

export {
  evaluateLineage,
  lineageExitCode,
} from './lineage-rows.js';
export type {
  LineageReport,
  LineageEvaluationInput,
  LineagePaymentKey,
} from './lineage-rows.js';

export {
  buildReceiptLane,
  receiptLaneFromVerification,
  receiptLaneDecision,
  deriveSettledBy,
  deriveSettled,
  anchorChangedSinceBinding,
  RECEIPT_LANE_SCHEMA,
  RECEIPT_LANE_RULE,
  RECEIPT_LANE_ORDERING,
  RECEIPT_LANE_BOUNDARY,
  type ReceiptLane,
  type SettledBy,
  type RegistryClassification,
  type LocalCheckHint,
  type AnchorIdentity,
  type ReceiptTreeHead,
} from './receipt-lane.js';

export {
  headBindingVerdict,
  signedHeadBinding,
  outerHeadDisagrees,
  HEAD_BINDING_PAYLOAD_VERSION,
  type HeadBindingVerdict,
  type SignedHeadBinding,
} from './head-binding.js';

export {
  isRefusalDocument,
  verifyRefusal,
  REFUSAL_SCHEMA,
  REFUSAL_SCHEMA_V2,
  REFUSAL_PAYLOAD_VERSION,
  REFUSAL_PROVES,
  REFUSAL_DOES_NOT_PROVE,
  type RefusalDocument,
  type RefusalVerification,
  type RefusalJwks,
} from './refusal.js';

export {
  verifyRequestDigest,
  requestDigestOfPreimage,
  type RequestBindingStatus,
} from './request-binding.js';

export {
  acceptTreeHeadSchema,
  verifyEpochLink,
  verifyEpochRecord,
  verifyEpochInclusion,
  verifyUnloggedSection,
  verifyUnloggedCommitment,
  unloggedIdCommitment,
  unloggedReasonForTask,
  canonicalUnloggedRows,
  TREE_HEAD_SCHEMA_V1,
  TREE_HEAD_SCHEMA_V2,
  EPOCH1_FINAL_ROOT,
  EPOCH1_FINAL_SIZE,
  EPOCH1_GENESIS_DIGEST,
  EPOCH1_SIZE1_ROOT,
  EPOCH1_SIZE2_ROOT,
  epoch1PrefixRoot,
  matchEpoch1Prefix,
  EPOCH2_OPENING_ROOT,
  type EpochTreeHead,
  type EpochRecord,
  type EpochRecordEntry,
  type EpochRecordOptions,
  type UnloggedRow,
  type UnloggedSection,
  type UnloggedCommitment,
} from './epoch.js';

export {
  verifyCarryForward,
  PINNED_ANCHOR_EPOCHS,
  CARRY_FORWARD_STATUS,
  type CarryForwardInput,
  type CarryForwardVerdict,
  type CarryForwardView,
  type CarryHead,
  type CarryInclusion,
} from './carry-forward.js';

export {
  verifyAnchoredRoot,
  verifyMerkleInclusion,
  extractMemos,
  parseAnchorMemo,
  leafHash,
  // Reference text for a two-chain head. Show result.proves, not this.
  ANCHOR_PROVES,
  anchorProves,
  ANCHOR_DOES_NOT_PROVE,
  SOLANA_GENESIS,
  BASE_MAINNET_CHAIN_ID,
  BASE_ANCHOR_MIN_CONFIRMATIONS,
  ANCHOR_RPC_TIMEOUT_MS,
  SOLANA_ANCHOR_RPC_TIMEOUT_MS,
  SOLANA_ANCHOR_COMMITMENT,
  ANCHOR_UNCHECKED_REASONS,
  assessBaseAnchor,
  isUncheckedAnchorReason,
  type AnchorWitnessResult,
  type AnchorReceipt,
  type AnchorInclusion,
  type AnchorHead,
  type VerifyAnchoredRootInput,
} from './anchor-witness.js';

export {
  assessIssuerPin,
  issuerPinContentUrl,
  issuerPinFileHash,
  loadIssuerPinBytes,
  readIssuerPinClaim,
  registrationPreimage,
  rotationStatement,
  serializeIssuerPin,
  verifyCitizenRotation,
  verifyRegistrationSignature,
  canonicalPublicKey,
  ISSUER_REGISTRATION_CONTEXT,
  ISSUER_ROTATION_CONTEXT,
  ISSUER_PIN_VERSION,
  ISSUER_PIN_SCHEMA,
  ISSUER_PIN_PATH,
  ISSUER_PIN_CHAIN_ID,
  PUBLISHED_ISSUER_PIN_KID,
  CITIZEN_FREEZE_SCHEMA,
  CITIZEN_FREEZE_PURPOSE,
  ISSUER_PIN_MISMATCH,
  ISSUER_PIN_HASH_MISMATCH,
  ISSUER_SELF_SIG_INVALID,
  ISSUER_PIN_DOWNGRADE,
  ISSUER_PIN_MUTABLE_REF,
  ISSUER_ROTATION_UNCONTROLLED,
  ISSUER_PIN_CHAIN_REFUSED,
  type IssuerPinRef,
  type IssuerPinAssessment,
  type IssuerKeyPin,
  type AssessIssuerPinInput,
} from './issuer-pin.js';

export {
  PINNED_BASE_ANCHOR_WALLET,
  PINNED_SOLANA_ANCHOR_FEE_PAYER,
  PINNED_SOLANA_ANCHOR_FEE_PAYERS,
  ANCHOR_WALLET_SOURCES_NOT_CONSULTED,
  LEGACY_HEAD_UNPINNED_SIGNER,
  HEAD_TRUST_MESSAGES,
  headOmitsPinnedSigner,
  headTrustedFromInclusion,
  verifyTreeHeadTrust,
  verifyAnchorWalletDocument,
  compileAnchorWallets,
} from './anchor-trust.js';

export {
  verifyCanonicalPreimageBytes,
  CANONICAL_PAYLOAD_VERSION,
} from './canonical-preimage.js';

export {
  SUPPORTED_RECEIPT_VERSIONS,
  LEGACY_PAYLOAD_VERSIONS,
  REFUSAL_EXACT_VERSIONS,
  VERIFIER_MIN,
  UNSUPPORTED_VERSION,
  VERSION_MISMATCH,
  classifyReceiptDocument,
  classifySignedClaims,
  legacyIdentityErrors,
  classifyShellDocument,
  signedClaimsOnAllowlist,
  formatSupportedReceiptVersions,
  readSignedClaims,
  refusalPayloadVersion,
  isJsonInteger,
} from './receipt-version.js';

export {
  readIssuerHistoryPin,
  issuerHistoryDocumentHash,
  type IssuerHistoryPin,
} from './issuer-history.js';

export {
  isReceiptShell,
  shellFromHolder,
  compareShellToJws,
  holderDocumentFromOwnerView,
  shellHolderVerdict,
  openV11Commitment,
  decodeJwsPayload as decodeShellJwsPayload,
  SHELL_SCHEMA,
  INCLUDED_SHELL_LINE,
} from './shell.js';

export {
  PUBLIC_RECEIPT_TAG,
  PUBLIC_RECEIPT_TYP,
  PUBLIC_RECEIPT_PREFIX,
  PUBLIC_RECEIPT_CLAIM_KEYS,
  PUBLIC_RECEIPT_PAYMENT_KEYS,
  PUBLIC_RECEIPT_LOG_KEYS,
  checkPublicReceiptClaims,
  parsePublicAttestation,
  publicReceiptPayload,
  verifyPublicAttestationTrust,
  sameReceiptId,
  type PublicReceiptClaims,
} from './public-attestation.js';
export { verifyPublicBasePayment, verifyPublicSolanaPayment, verifyPublicPayment } from './public-payment.js';
export {
  parseTransferIx,
  deriveSolTransferNullifier,
  inspectReceiptTransferIx,
  verifySolanaTransferIxOnline,
  locateTransferInstruction,
  TRANSFER_IX_OFFLINE_LABEL,
  SOL_TRANSFER_NULLIFIER_DOMAIN,
  type SolanaTransferIx,
} from './solana-transfer-ix.js';
export {
  normalizeVoucherClaim,
  evaluateVoucherEvidence,
  evaluateVoucherEvidenceOffline,
  VOUCHER_EVIDENCE_SCHEMA,
  VOUCHER_OFFLINE_LABEL,
} from './voucher-evidence.js';
export {
  parseMppReference,
  parseMppEvidenceText,
  decodePaymentReceipt,
  normalizeMppMovement,
  evaluateMppEvidence,
  mppHoldReport,
  MPP_EVIDENCE_SCHEMA,
  MPP_REFERENCE_TYPES,
  MPP_DECLARED_LABEL,
  type MppReference,
  type MppReferenceType,
  type MppReferenceResult,
  type MppMovement,
  type MppEvidenceInput,
  type MppEvidenceReport,
} from './mpp-reference.js';
export {
  verifyTempoPayment,
  TEMPO_NETWORK,
  TEMPO_CHAIN_ID,
  TEMPO_RPC_URL,
  TEMPO_OUSD_ADDRESS,
  TEMPO_OUSD_DECIMALS,
  TIP20_TRANSFER_WITH_MEMO_TOPIC,
  type TempoPaymentInput,
  type TempoPaymentOutcome,
  type TempoTransfer,
} from './tempo-payment.js';
export {
  evaluateBuyerAcceptance,
  evaluateBuyerAcceptanceOffline,
  evaluateAcceptanceState,
  resumsReversalChain,
  recoverEip712Signer,
  bindBuyerSignature,
  acceptanceTypedMessage,
  disputeTypedMessage,
  resolutionTypedMessage,
  parseBuyerAcceptanceText,
  buyerAcceptanceExitCode,
  ACCEPTANCE_SCHEMA,
  DISPUTE_SCHEMA,
  RESOLUTION_SCHEMA,
  REVERSAL_SCHEMA,
  ACCEPTANCE_DOMAIN,
  DISPUTE_DOMAIN,
  RESOLUTION_DOMAIN,
  ACCEPTANCE_TYPES,
  DISPUTE_TYPES,
  RESOLUTION_TYPES,
  ACCEPTANCE_OFFLINE_LABEL,
  TIMEOUT_LABEL,
  ISSUER_ACCEPTANCE_TYP,
} from './buyer-acceptance.js';
export type {
  BuyerAcceptanceReport,
  BuyerAcceptanceInput,
  AcceptanceEvaluation,
} from './buyer-acceptance.js';
export {
  readFinalizedPayment,
  readFinalizedSettlement,
  readFinalizedHead,
  authorizationFromReceipt,
  transferFromReceipt,
  BASE_CHAIN_ID as BUYER_ACCEPTANCE_BASE_CHAIN_ID,
} from './buyer-acceptance-chain.js';
export {
  evaluateAcceptanceEvidencePacket,
  evaluateAcceptanceEvidencePacketOffline,
  deriveAcceptancePacketState,
  canonicalAcceptancePacketDigest,
  parseAcceptanceEvidencePacketText,
  acceptanceEvidencePacketExitCode,
  ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
  ISSUER_ACCEPTANCE_PACKET_TYP,
  PACKET_ISSUER_ATTESTS,
  PACKET_TIMEOUT_LABEL,
  PACKET_OFFLINE_LABEL,
  PACKET_DERIVED_STATES,
  PACKET_RELEASE_HINTS,
  PACKET_TRIGGERS,
} from './acceptance-evidence-packet.js';
export type {
  AcceptanceEvidencePacketReport,
  AcceptanceEvidencePacketInput,
  PacketClock,
  PacketTriggerRef,
  PacketResolutionRecord,
  PacketDerivedState,
  PacketReleaseHint,
  PacketTrigger,
} from './acceptance-evidence-packet.js';
export { fetchSolanaTransactionFinalized } from './solana-payer.js';
export {
  attachIdentityVerdict,
  buildVerifyVerdict,
  verdictFromVerification,
  unsignedDocumentVerdict,
  type VerifyVerdict,
  type VerdictResult,
  type CheckState,
  type VerificationVerdictSource,
  type VerificationVerdictContext,
} from './verdict.js';

export default {
  verifyBinding,
  verifyIssuerSignature,
  verifyIssuerSignatureWithJwks,
  verifyIssuerJws,
  resolvePinnedIssuerJwk,
  verifyNullifier,
  verifyPayerBinding,
  verifySolanaPayer,
  verifyBasePayer,
  verifyReceipt,
  receiptPayerClaims,
  receiptPayerClaimsFromEnvelope,
  decodeJwsPayload,
  computePaymentCommitment,
  computeInferenceBinding,
  canonicalIssuerPayload,
  canonicalPayloadVersion,
  canonicalSignedPayload,
  reconcileSettledTransfer,
  sumUsdcTransfersToPayee,
  hashCanonicalPayload,
  ZK_VERIFIER_ADDRESS,
  BASE_RPC_URL,
  BASE_SEPOLIA_RPC_URL,
  SOLANA_RPC_URL,
};

export {
  VERSION_REGISTRY,
  FEATURE_FIRST_VERSION,
  registeredPayloadVersion,
  registeredVersion,
  ruleSetDigest,
  versionHasFeature,
} from './version-registry.js';
export type { RegisteredVersion, VersionRule, VersionFeature } from './version-registry.js';

export {
  EIP712_CHAIN_ID,
  EIP712_DOMAIN_TYPE,
  EIP712_DOMAIN_TYPEHASH,
  EXPECTED_LOG_SALT,
  FIXED_HEAD_SCHEMA,
  PAYER_BINDING_SCHEMA,
  TREE_HEAD_TYPE,
  TREE_HEAD_TYPEHASH,
  TREE_HEAD_DOMAIN_NAME,
  RECEIPT_BINDING_TYPE,
  RECEIPT_BINDING_TYPEHASH,
  RECEIPT_BINDING_DOMAIN_NAME,
  PAYER_COMMITMENT_TAG,
  BASE_USDC_ASSET_ID,
  bindingInputsFromClaims,
  domainSeparator as eip712DomainSeparator,
  kidBytes32,
  normalizeBaseRef,
  payerCommitment,
  receiptLeafHash,
  treeHeadMessageFromClaims,
  typedDigest as eip712TypedDigest,
  verifyFixedHeadEip712,
  verifyReceiptBindingEip712,
} from './eip712.js';
export type { PayerBindingCheck, Eip712Check, TreeHeadMessage, ReceiptBindingMessage } from './eip712.js';
export {
  LEGACY_ALLOWLIST_SCHEMA,
  LEGACY_ALLOWLIST_SHA256,
  onLegacyAllowlist,
} from './legacy-allowlist.js';
export type { LegacyFingerprint, LegacyForm } from './legacy-allowlist.js';

/**
 * L1 fingerprint of a receipt in a grandfathered form, or null. The detached
 * form is fingerprinted over the canonical payload its signature covers.
 */
export function legacyReceiptFingerprint(receipt: XFuelReceipt): LegacyFingerprint | null {
  const doc = receipt as unknown as Record<string, unknown>;
  const sig = receipt?.issuer_signature as Record<string, unknown> | undefined;
  if (!sig || typeof sig !== 'object') return null;
  if (typeof sig.jws !== 'string' && typeof sig.value === 'string') {
    return legacyFingerprint(doc, 'detached', canonicalIssuerPayload(receipt));
  }
  if (typeof sig.jws !== 'string') return null;
  let claims: Record<string, unknown>;
  try {
    const text = Buffer.from(sig.jws.split('.')[1] ?? '', 'base64url').toString('utf8');
    const scan = scanJson(text);
    if (scan.duplicate || scan.unscannable) return null;
    claims = JSON.parse(text);
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims) || 'payload_version' in claims || 'v' in claims) return null;
  const outer = unversionedOuterVersion(doc);
  if (outer !== 4 && outer !== 5) return null;
  return legacyFingerprint(doc, outer === 4 ? 'legacy-v4' : 'legacy-v5');
}
