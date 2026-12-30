import crypto from 'crypto';
import { isCanonicalCompactEs256 } from './jws-canonical.js';
import { servedRecordShape } from './served-record.js';
import { testSwitchesOn } from './test-switch.js';
import { verifyMessage, getAddress, keccak256, toUtf8Bytes } from 'ethers';
import { decodeBase58, encodeBase58, isSolanaSignature } from './payment-ref.js';
import { computePaymentCommitment, computeInferenceBinding } from './payment-binding.js';
import { resolveModelCommitment } from './model-commitment.js';
import { selectTier } from './tier-policy.js';
import { OPENROUTER_CALLER_PAID_LABEL } from './openrouter-pricing.js';
import { formatPlainDecimal } from './openrouter-infer.js';
import { verifyAttestation, attestationNonce } from './tee-attestation.js';
import { buildSpotCheckRecord } from './spotcheck.js';
import { signJwsAsync, verifyJws, verifyJwsWithJwks, getIssuerPublicKeyJwk, getIssuerKid, getJwks, computeJwkThumbprint } from './issuer-key.js';
import { recordReceiptFailure } from './receipt-failures.js';
import {
  assertIssuanceOpen,
  bindIssuerRoot,
  isCutoverPaused,
  issuerRootActive,
  issuerRootClaim,
  ISSUER_ROOT_PAYLOAD_VERSION,
} from './issuer-root.js';
import {
  sessionOf,
  publicSessionBlock,
  outerSessionPointer,
  verifySessionWindow,
  AGENT_KEY_TYPE_SECP256K1,
  USDC_ATOMIC_DECIMALS as SESSION_USDC_DECIMALS,
  USDC_ATOMIC_UNIT as SESSION_USDC_UNIT,
} from './session-delegation.js';
import {
  SESSION_ACT_ACTIONS,
  sessionActClaimOf,
  resolveSessionActTarget,
} from './session-act.js';
import { buildFulfillmentEnvelope, OUTPUT_COMMITMENT_STATUS } from './fulfillment-receipt.js';
import { claimIdFromView } from './claim-id.js';
import { buildReceiptOgMeta, buildReceiptOgImageUrl, isKnownUsdcAsset } from './receipt-og-meta.js';
import { mintReceiptTaskId } from './receipt-task-id.js';
import { tier2ProofUnits, internalSettlementAccounting } from './pricing.js';
import { renderCoverageSection } from './export-coverage.js';
import { renderBookSeqSection } from './book-seq.js';
import { renderSupersessionSection } from './supersession-fork.js';
import { renderInclusionSection, getReceiptMerkleTree } from './receipt-merkle.js';
import { checkReceiptLog, receiptOutcome, LOG_CHECKED, LOG_FAILED } from './receipt-log-check.js';
import {
  headBindingClaims,
  headBindingVerdict,
  outerHeadDisagrees,
} from './receipt-head-binding.js';
import {
  CANONICAL_PAYLOAD_VERSION,
  RECEIPT_CANONICAL_FIELDS,
  V11_CANONICALIZATION,
  sealCanonicalObject,
  resealSignedClaims,
} from './canonical-preimage.js';
import {
  currentHistoryPin,
  currentIssuerHistory,
  issuerHistorySnapshotClaim,
  publishedHistoryEntries,
  verifyHistorySnapshotClaims,
} from './issuer-history.js';
import { issuerHistoryMirrorClaim } from './issuer-history-mirror.js';
import { signedReceiptPolicy, verifyReceiptPolicyClaim } from './receipt-policy.js';
import { isIssuerRootClaims } from './receipt-version-allowlist.js';
import { VERIFIER_MIN_NOTE } from './verifier-min.js';
import { bindRequestSalt, claimIdempotency, rebindRequestSalt, requestDigest, requestDigestCanonical, requestSalt, saltReceiptId, saltRecoverable } from './request-binding.js';
import { jcsRfc8785 } from './offer-receipt.js';
import { getSaltStore } from './salt-store.js';
import {
  buildV11SignedClaims,
  isV11Document,
  minuteIssuedAt,
  outputBytesOf,
  publicV11Receipt,
  renderV11ReceiptHtml,
} from './v11-seal.js';
import { settlementProofEnabled } from './settlement-proof-flag.js';
import { canonicalAuthNonce } from './x402-chain.js';
import { isSolanaNetwork } from './x402-facilitator.js';

/** Legacy site-wide OG asset (marketing pages only — receipt HTML uses per-receipt /og.png). */
export const CHIT402_OG_IMAGE_URL = 'https://www.chit402.com/og-image.png';

export const SETTLEMENT_KIND_INHERITED = 'inherited';
export const SETTLEMENT_KIND_SETTLED = 'settled';
export const SETTLEMENT_KIND_UNSETTLED = 'unsettled';
/** Spend a book holder reported via OpenRouter Broadcast. Chit did not verify or settle it. */
export const SETTLEMENT_KIND_REPORTED = 'reported';
/** Who filed the report. OpenRouter does not sign Broadcast payloads. */
export const REPORTED_ATTESTED_BY = 'book_holder_report';
export const REPORTED_BADGE = 'Reported via OpenRouter Broadcast (unverified)';
export const REPORTED_ATTESTATION_NOTE =
  'Reported to this book via OpenRouter Broadcast. Chit did not verify this payload with OpenRouter and did not settle the payment. The reference is the OpenRouter generation id.';
/** Set only after model, native tokens, and total cost match OpenRouter's generation API. */
export const OPENROUTER_VERIFIED_WITH = 'openrouter_generation_api';
export const VERIFIED_OPENROUTER_BADGE = 'Verified with OpenRouter';
export const VERIFIED_OPENROUTER_NOTE =
  "Chit checked this generation against OpenRouter's own record. Chit did not settle the payment.";
export const RECEIPT_KIND_SESSION_HANDOFF = 'session_handoff';

export function isInheritedSettlement(view) {
  if (!view || typeof view !== 'object') return false;
  if (view.settlement?.kind === SETTLEMENT_KIND_INHERITED) return true;
  if (view.kind === RECEIPT_KIND_SESSION_HANDOFF) return true;
  if (view.parent_receipt_id) return true;
  return false;
}

export function settlementOf(view) {
  const parentId = view?.parent_receipt_id ?? view?.settlement?.parent_receipt_id ?? null;
  if (isInheritedSettlement(view) || parentId) {
    return {
      kind: SETTLEMENT_KIND_INHERITED,
      parent_receipt_id: parentId,
    };
  }
  if (String(view?.payment?.rail || '').toLowerCase() === 'reported') {
    return {
      kind: SETTLEMENT_KIND_REPORTED,
      parent_receipt_id: null,
      attested_by: REPORTED_ATTESTED_BY,
    };
  }
  if (view?.payment?.ref) {
    return { kind: SETTLEMENT_KIND_SETTLED, parent_receipt_id: null };
  }
  return { kind: SETTLEMENT_KIND_UNSETTLED, parent_receipt_id: null };
}

export function actionOf(view) {
  if (view?.action) return String(view.action);
  if (view?.kind === RECEIPT_KIND_SESSION_HANDOFF || view?.parent_receipt_id) {
    return SESSION_ACT_ACTIONS.HANDOFF;
  }
  return null;
}

export function kindOf(view) {
  if (view?.kind) return view.kind;
  if (view?.parent_receipt_id) return RECEIPT_KIND_SESSION_HANDOFF;
  return null;
}

/**
 * Public verifiable-receipt builder + renderer.
 *
 * Turns a settled (or in-flight) listener task into a shareable, no-auth receipt:
 *   - a machine-readable JSON object (`buildReceipt`)
 *   - a clean standalone HTML page (`renderReceiptHtml`)
 *
 * PUBLIC-SAFE by design: it never exposes the raw proof bytes, private keys, or the
 * raw model output — only a hash commitment of the output, proof presence/nullifier,
 * payment rail/ref, and an INDEPENDENT re-derivation of the x402 payment-binding
 * commitment (so anyone can confirm "paid + proven" without trusting the server).
 *
 * Honest proof scope: the SP1 proof attests settlement metadata + a commitment to the
 * output hash — NOT that a black-box provider computed the model correctly. That is
 * stated on the receipt so we never overclaim (see docs/POSITIONING.md §2).
 */

/** USDC atomic scale — payment.gross_amount and provider_cogs.actual share this unit. */
export const USDC_ATOMIC_DECIMALS = 6;

const PROOF_SCOPE_NOTE =
  'The SP1 proof attests settlement metadata (correct fee split, payment binding) ' +
  'and a commitment to the output hash. It has not been verified on-chain. ' +
  'It does NOT attest that the provider computed the model correctly ' +
  '(that is Tier-2 proof-of-inference, roadmap).';

const PROOF_SCOPE_NOTE_NO_BINDING =
  'The SP1 proof attests settlement metadata and a commitment to the output hash. ' +
  'It has not been verified on-chain. It does not include a payment-binding ' +
  'commitment. It does NOT attest that the provider computed the model correctly.';

/** Normalize task timestamps to Unix seconds (JSON + JWS `iat`). */
export function toUnixSeconds(ts) {
  if (ts == null || ts === '') return null;
  if (typeof ts === 'string' && Number.isNaN(Number(ts))) {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  }
  const n = Number(ts);
  if (!Number.isFinite(n)) return null;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

/** Absolute JWKS URL for isolated sandboxes; relative only when base is unknown. */
export function buildJwksUri(baseUrl = '') {
  const path = '/.well-known/jwks.json';
  const base = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
  return base ? `${base}${path}` : path;
}

/**
 * Current JWS payload version for newly issued receipts.
 * v8 signs the on-chain settled amount and an internal accounting block.
 * v9 adds `tree_head_hash` and `tolerance` inside the same JWS.
 * `tree_head_hash` is the log prefix that ends at this receipt's leaf, so that
 * root proves inclusion. It is not the published head from before the append.
 * The HMAC array stays the v8 field list. Payload versions <= 7 keep the historical
 * net/fee split and still verify. v8 receipts that omit the head pair still
 * verify. v9 receipts keep the head pair they were signed with. A read never
 * re-signs or upgrades them. A receipt issued while the issuer root is off
 * is v10. v11 is the same claims plus issuer_root, and only when that flag
 * is on. This constant stays 10.
 */
export const RECEIPT_PAYLOAD_VERSION = CANONICAL_PAYLOAD_VERSION;

/** Payload version written into a newly signed receipt. */
export function activeReceiptPayloadVersion() {
  return issuerRootActive() ? ISSUER_ROOT_PAYLOAD_VERSION : RECEIPT_PAYLOAD_VERSION;
}

/** v8 canonical HMAC field order. Lockstep with packages/sdk and packages/verify. */
const CANONICAL_V8_FIELDS = [
  'task_id', 'payment.rail', 'payment.ref', 'payment.gross_amount', 'payment.settled_amount',
  'payment.accounting.internal_breakdown.route_margin_bps',
  'payment.accounting.internal_breakdown.route_margin_amount',
  'payment.accounting.internal_breakdown.receipt_floor_amount',
  'payment.accounting.internal_breakdown.provider_cogs_amount',
  'payment.accounting.internal_breakdown.tier2_proof_amount',
  'provider_cogs.actual',
  'route.model', 'route.model_commitment.commitment', 'route.provider',
  'output.hash', 'binding.expected_commitment',
  'caller_binding.payer_wallet', 'caller_binding.agent_pubkey', 'caller_binding.api_key_hash',
];

/**
 * Public verifying key pinned at sign time (RFC 7638 kid + ES256 JWK).
 * Offline verify uses this instead of fetching live JWKS when present.
 * @param {object} receipt
 * @returns {object|null}
 */
export function resolvePinnedIssuerJwk(receipt) {
  const jwk = receipt?.issuer_signature?.issuer_jwk;
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    return null;
  }
  const kid = receipt?.issuer_signature?.kid;
  if (kid && jwk.kid && kid !== jwk.kid) return null;
  return jwk;
}

/** Decode signed claims from issuer_signature.jws (no signature check). */
export function decodeReceiptClaims(receipt) {
  const jws = receipt?.issuer_signature?.jws;
  if (!jws || typeof jws !== 'string') return null;
  if (!isCanonicalCompactEs256(jws)) return null;
  const parts = jws.split('.');
  if (parts.length !== 3) return null;
  // Receipt slot only: another issuer document's JWS is not receipt claims.
  if (receiptSlotRefusal(jws)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return receiptClaimsRefusal(claims) ? null : claims;
  } catch {
    return null;
  }
}

/**
 * Merge envelope metadata with JWS claims for display, HMAC verify, and legacy callers.
 * Signed fields are taken from the JWS payload — never trust top-level copies on slim receipts.
 */
export function mergeReceiptView(receipt) {
  return mergeReceiptViewInner(receipt);
}

const SIGNED_AMOUNT_KEYS = ['gross_amount', 'settled_amount', 'net_amount', 'fee_amount', 'asset'];
/** Payment keys rendered only as signed (null when the claims do not carry them). */
const SIGNED_DISPLAY_KEYS = [
  ...SIGNED_AMOUNT_KEYS,
  'rail', 'ref', 'protocol_fee_bps', 'fee_bps', 'platform_fee', 'platform_fee_bps', 'accounting',
];

/** Display label for a signed asset: known USDC contract -> 'USDC', null -> 'unsigned', addresses keep their case. */
export function signedAssetLabel(asset, network) {
  if (asset == null || asset === '') return 'unsigned';
  const raw = String(asset);
  if (isKnownUsdcAsset(network, raw)) return 'USDC';
  if (/^0x[0-9a-fA-F]{40}$/.test(raw) || raw.length > 12) return raw;
  return raw.toUpperCase();
}

/**
 * Parties and amounts as signed by the issuer. Values absent from the signed
 * claims are null; outer receipt copies are never used.
 */
export function signedParties(claims) {
  const c = claims && typeof claims === 'object' ? claims : {};
  const pay = c.payment && typeof c.payment === 'object' ? c.payment : {};
  const binding = c.caller_binding && typeof c.caller_binding === 'object' ? c.caller_binding : {};
  const out = {
    payee: pay.payee ?? c.payee ?? null,
    payer: c.payer ?? binding.payer_wallet ?? null,
  };
  for (const k of SIGNED_AMOUNT_KEYS) out[k] = pay[k] ?? null;
  return out;
}

/**
 * View used by rendered pages: parties and amounts come only from the signed
 * claims (null when unsigned).
 */
export function displayReceiptView(receipt) {
  const view = mergeReceiptViewInner(receipt);
  if (!view || typeof view !== 'object') return view;
  const claims = decodeReceiptClaims(receipt);
  const sp = signedParties(claims);
  const signedPay = claims?.payment && typeof claims.payment === 'object' ? claims.payment : {};
  const payment = view.payment && typeof view.payment === 'object' ? { ...view.payment } : null;
  if (payment) {
    for (const k of SIGNED_DISPLAY_KEYS) payment[k] = k in sp ? sp[k] : (signedPay[k] ?? null);
    const network = signedPay.network ?? networkFromPaymentRef(payment.ref) ?? null;
    payment.network = network;
    payment.chain = signedPay.chain ?? null;
    payment.explorer_url = safeExplorerUrl(null, payment.ref);
    payment.payee = sp.payee;
    payment.payTo = sp.payee;
    payment.payer = sp.payer;
  }
  const binding = view.caller_binding && typeof view.caller_binding === 'object'
    ? { ...view.caller_binding, payer_wallet: sp.payer }
    : view.caller_binding;
  const next = { ...view, payment, caller_binding: binding };
  if (next.output && typeof next.output === 'object' && !Array.isArray(next.output)
    && Object.prototype.hasOwnProperty.call(next.output, 'served')) {
    const output = { ...next.output };
    delete output.served;
    next.output = output;
  }
  return next;
}

const FOREIGN_PAYOUT_SCHEMA = 'chit402.foreign_payout.v1';
const PUBLIC_RECEIPT_BASE = 'https://api.chit402.com';

/**
 * The receipt as rendered: only what the issuer signed. Every outer field of the
 * holder document is dropped; links are rebuilt from the signed task id.
 * A document with no decodable issuer JWS keeps only its task id.
 */
// Public production issuer key (matches PRODUCTION_TRUSTED_ISSUER_KID by RFC 7638 thumbprint).
const PRODUCTION_ISSUER_PUBLIC_JWK = Object.freeze({
  kty: 'EC',
  crv: 'P-256',
  x: '_H7J9niXF2tez_MnF25pnrDN7iJ_VC9gBzYYW9gzSPk',
  y: 'jiorfRc9wtNaRmaFHsQaXNzcWteUA0RnpvD4SWdVl34',
  kid: 'IvFpmC-vPhkY_v0vidsrWVT9uzlE5XWKZgAEOeJTq1Q',
  alg: 'ES256',
  use: 'sig',
});

/** alg/kid come from the JWS protected header; the key comes from the pin, never the holder copy. */
function signedIssuerSignature(jws, claims) {
  let header = {};
  if (!isCanonicalCompactEs256(jws)) jws = '';
  try {
    header = JSON.parse(Buffer.from(String(jws).split('.')[0], 'base64url').toString('utf8')) || {};
  } catch {
    header = {};
  }
  const sig = { jws, payload_version: claims.payload_version ?? null };
  if (typeof header.alg === 'string') sig.alg = header.alg;
  if (typeof header.kid === 'string') sig.kid = header.kid;
  if (sig.kid === PRODUCTION_ISSUER_PUBLIC_JWK.kid) {
    sig.issuer_jwk = { ...PRODUCTION_ISSUER_PUBLIC_JWK };
  } else if (sig.kid) {
    try {
      const published = (getJwks()?.keys || []).find((k) => k && k.kid === sig.kid);
      if (published?.kty === 'EC' && published.crv === 'P-256') {
        sig.issuer_jwk = { kty: 'EC', crv: 'P-256', x: published.x, y: published.y, kid: published.kid, alg: 'ES256', use: 'sig' };
      }
    } catch {
      // No published key here; the page reports the signature as not verified.
    }
  }
  if (typeof header.jku === 'string' && /^https:\/\//.test(header.jku)) sig.jku = header.jku;
  return sig;
}

/** Provider cost from the signed claims; a signed OpenRouter block supplies the reported cost and label. */
function signedProviderCogs(claims) {
  const base = claims.provider_cogs && typeof claims.provider_cogs === 'object' ? claims.provider_cogs : null;
  const or = claims.openrouter && typeof claims.openrouter === 'object' ? claims.openrouter : null;
  if (!or) return base && base.actual != null ? base : null;
  const out = { ...(base || {}) };
  if (out.provider == null && claims.route?.provider) out.provider = claims.route.provider;
  if (or.label != null) out.label = or.label;
  if (or.reported_cost_usd != null) out.reported_cost_usd = or.reported_cost_usd;
  return out;
}

/** Protected typ values the receipt slot accepts (library ISSUER_JWS_TYP.receipt). */
export const RECEIPT_SLOT_TYPS = Object.freeze(['chit402-receipt+jwt', 'JWT']);

/**
 * Why a JWS may not sit in the receipt slot, or null. Another issuer document
 * (book-seq, tree head, x402, refusal...) is signed by the same key, so the
 * protected typ is what separates them. crit and b64 are never set by the
 * issuer and are refused, as in the library.
 */
export function receiptSlotRefusal(jws) {
  if (!isCanonicalCompactEs256(jws)) return 'malformed_jws';
  let header;
  try {
    header = JSON.parse(Buffer.from(jws.split('.')[0], 'base64url').toString('utf8'));
  } catch {
    return 'malformed_jws';
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) return 'malformed_jws';
  if (header.crit !== undefined || header.b64 !== undefined) return 'unsupported_header';
  if (!RECEIPT_SLOT_TYPS.includes(header.typ)) return 'typ_mismatch';
  return null;
}

function rawJwsClaims(jws) {
  if (!isCanonicalCompactEs256(jws)) return null;
  try {
    return JSON.parse(Buffer.from(String(jws).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Claims that name another document schema are not a receipt. */
export function receiptClaimsRefusal(claims) {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return 'claims_malformed';
  if (claims.schema != null && claims.schema !== FOREIGN_PAYOUT_SCHEMA) return 'claims_schema_mismatch';
  return null;
}

export function signedReceiptProjection(receipt) {
  if (!receipt || typeof receipt !== 'object') return receipt;
  const slotJws = receipt.issuer_signature?.jws;
  if (typeof slotJws === 'string' && slotJws
    && (receiptSlotRefusal(slotJws) || receiptClaimsRefusal(rawJwsClaims(slotJws)))) {
    // Not a receipt JWS: nothing from it, or from the holder copy, is shown.
    return { task_id: null, issuer_signature: { jws: slotJws } };
  }
  const claims = decodeReceiptClaims(receipt);
  if (!claims || typeof claims !== 'object') {
    const jws = receipt.issuer_signature?.jws;
    return {
      task_id: typeof receipt.task_id === 'string' ? receipt.task_id : null,
      // An unreadable signature still renders as "not verified", never as unsigned.
      ...(typeof jws === 'string' && jws ? { issuer_signature: { jws } } : {}),
    };
  }
  const taskId = typeof claims.task_id === 'string' ? claims.task_id : null;
  const displayId = taskId && taskId.startsWith('xfuel-') ? `chit-${taskId.slice(6)}` : taskId;
  const self = displayId ? `${PUBLIC_RECEIPT_BASE}/receipt/${encodeURIComponent(displayId)}` : null;
  const foreign = claims.schema === FOREIGN_PAYOUT_SCHEMA;
  const issuerSig = signedIssuerSignature(receipt.issuer_signature.jws, claims);
  const out = {
    task_id: taskId,
    issuer_signature: issuerSig,
    ...(issuerSig.jku ? { verification: { jwks_uri: issuerSig.jku } } : {}),
    provider_cogs: signedProviderCogs(claims),
    ...(claims.openrouter && typeof claims.openrouter === 'object' ? { openrouter: claims.openrouter } : {}),
    binding: claims.binding?.expected_commitment ? claims.binding : null,
    verify_url: self,
    links: self
      ? (foreign
        ? { self }
        : {
            self,
            json: `${self}?format=json`,
            status: `${PUBLIC_RECEIPT_BASE}/task-status?task_id=${encodeURIComponent(taskId)}`,
            proof: `${PUBLIC_RECEIPT_BASE}/prove-result?task_id=${encodeURIComponent(taskId)}`,
          })
      : {},
  };
  if (foreign) Object.assign(out, { foreign_x402: true, source: 'foreign_ingest', evidence: 'foreign_ingest' });
  if (claims.kind != null) out.kind = claims.kind;
  if (claims.stamp && typeof claims.stamp === 'object' && !Array.isArray(claims.stamp)) out.stamp = claims.stamp;
  return out;
}

function mergeReceiptViewInner(receipt) {
  if (receipt?.payment) {
    // OpenAI /v1 surface adds payment presentation fields. Signed session fields
    // always come from the JWS — never trust a mirrored outer session block.
    const sealed = sealReceiptExplorer(receipt);
    if (sealed.session?.agent_pubkey || sealed.agent_pubkey) return sealed;
    const claims = decodeReceiptClaims(sealed);
    if (!claims?.session && !claims?.agent_pubkey && !claims?.parent_receipt_id) return sealed;
    return {
      ...sealed,
      session: claims.session ?? receipt.session ?? null,
      agent_pubkey: claims.agent_pubkey ?? claims.session?.agent_pubkey ?? receipt.agent_pubkey ?? null,
      delegation_hash: claims.delegation_hash ?? claims.session?.delegation_hash ?? null,
      session_expiry: claims.session_expiry ?? claims.session?.session_expiry ?? null,
      parent_receipt_id: claims.parent_receipt_id ?? receipt.parent_receipt_id ?? null,
      kind: claims.kind ?? receipt.kind ?? null,
      action: claims.action ?? receipt.action ?? null,
      settlement: claims.settlement ?? receipt.settlement ?? null,
      target_agent: claims.target_agent ?? receipt.target_agent ?? null,
      session_act: claims.session_act ?? receipt.session_act ?? null,
      caller_binding: claims.caller_binding ?? receipt.caller_binding ?? null,
      ...(Object.prototype.hasOwnProperty.call(claims, 'claim_id')
        ? { claim_id: claims.claim_id ?? null }
        : {}),
      fulfillment: claims.fulfillment ?? receipt.fulfillment ?? null,
    };
  }

  const claims = decodeReceiptClaims(receipt);
  if (!claims) {
    const paymentMeta = receipt.payment_meta || {};
    const routeMeta = receipt.route_meta || {};
    return {
      ...receipt,
      payment: {
        rail: 'usdc',
        ref: null,
        network: paymentMeta.network ?? null,
        gross_amount: '0',
        settled_amount: null,
        accounting: null,
        explorer_url: safeExplorerUrl(paymentMeta.explorer_url, null),
        tier2_proof: paymentMeta.tier2_proof ?? null,
        floor_applied: paymentMeta.floor_applied ?? null,
        basis: paymentMeta.basis ?? null,
        collected: paymentMeta.collected ?? false,
        collects_on: paymentMeta.collects_on ?? 'this_request',
      },
      route: {
        message_type: routeMeta.message_type ?? null,
        chain_id: routeMeta.chain_id ?? null,
        model: null,
        ...routeRequestedFields(routeMeta.requested_model, routeMeta.substituted),
        provider: null,
        model_commitment: routeMeta.model_commitment ?? null,
        ...(routeMeta.requested_model ? { requested_model: routeMeta.requested_model } : {}),
      },
      output: receipt.output?.hash ? receipt.output : null,
      caller_binding: receipt.caller_binding ?? null,
      session: receipt.session ?? null,
      agent_pubkey: receipt.agent_pubkey ?? receipt.session?.agent_pubkey ?? null,
      delegation_hash: receipt.delegation_hash ?? receipt.session?.delegation_hash ?? null,
      session_expiry: receipt.session_expiry ?? receipt.session?.session_expiry ?? null,
      parent_receipt_id: receipt.parent_receipt_id ?? null,
      kind: receipt.kind ?? null,
      action: receipt.action ?? null,
      settlement: receipt.settlement ?? null,
      target_agent: receipt.target_agent ?? null,
      session_act: receipt.session_act ?? null,
      proof: receipt.proof || {},
    };
  }

  const paymentMeta = receipt.payment_meta || {};
  const routeMeta = receipt.route_meta || {};

  return {
    ...receipt,
    payment: {
      rail: claims.payment?.rail ?? null,
      ref: claims.payment?.ref ?? null,
      network: paymentMeta.network ?? claims.payment?.network ?? networkFromPaymentRef(claims.payment?.ref),
      gross_amount: claims.payment?.gross_amount ?? null,
      settled_amount: claims.payment?.settled_amount ?? null,
      accounting: claims.payment?.accounting ?? null,
      net_amount: claims.payment?.net_amount ?? null,
      fee_amount: claims.payment?.fee_amount ?? null,
      fee_bps: claims.payment?.fee_bps ?? claims.payment?.protocol_fee_bps ?? null,
      protocol_fee_bps: claims.payment?.protocol_fee_bps ?? null,
      platform_fee: claims.payment?.platform_fee ?? null,
      platform_fee_bps: claims.payment?.platform_fee_bps ?? null,
      asset: claims.payment?.asset ?? null,
      payee: claims.payment?.payee ?? null,
      ...(signedPaymentAuthNonce(claims.payment?.auth_nonce)
        ? { auth_nonce: signedPaymentAuthNonce(claims.payment.auth_nonce) }
        : {}),
      explorer_url: safeExplorerUrl(paymentMeta.explorer_url, claims.payment?.ref),
      tier2_proof: paymentMeta.tier2_proof ?? null,
      floor_applied: paymentMeta.floor_applied ?? null,
      basis: paymentMeta.basis ?? null,
      collected: paymentMeta.collected ?? !!claims.payment?.ref,
      collects_on: paymentMeta.collects_on ?? 'this_request',
    },
    route: {
      message_type: routeMeta.message_type ?? null,
      chain_id: routeMeta.chain_id ?? null,
      model: claims.route?.model ?? null,
      ...routeRequestedFields(routeMeta.requested_model, routeMeta.substituted),
      provider: claims.route?.provider ?? null,
      model_commitment: routeMeta.model_commitment ?? (
        claims.route?.model_commitment
          ? { commitment: claims.route.model_commitment }
          : null
      ),
      ...(routeMeta.requested_model ? { requested_model: routeMeta.requested_model } : {}),
    },
    output: claims.output?.hash
      ? { hash: claims.output.hash, kind: receipt.output?.kind ?? 'committed' }
      : null,
    caller_binding: claims.caller_binding ?? null,
    ...(Object.prototype.hasOwnProperty.call(claims, 'claim_id')
      ? { claim_id: claims.claim_id ?? null }
      : {}),
    session: claims.session ?? receipt.session ?? null,
    agent_pubkey: claims.agent_pubkey ?? claims.session?.agent_pubkey ?? receipt.agent_pubkey ?? null,
    delegation_hash: claims.delegation_hash ?? claims.session?.delegation_hash ?? null,
    session_expiry: claims.session_expiry ?? claims.session?.session_expiry ?? null,
    parent_receipt_id: claims.parent_receipt_id ?? receipt.parent_receipt_id ?? null,
    kind: claims.kind ?? receipt.kind ?? null,
    action: claims.action ?? receipt.action ?? null,
    settlement: claims.settlement ?? receipt.settlement ?? null,
    target_agent: claims.target_agent ?? receipt.target_agent ?? null,
    session_act: claims.session_act ?? receipt.session_act ?? null,
    provider_cogs: claims.provider_cogs?.actual != null && receipt.provider_cogs
      ? {
          ...receipt.provider_cogs,
          actual: claims.provider_cogs.actual,
          decimals: claims.provider_cogs.decimals ?? USDC_ATOMIC_DECIMALS,
          unit: claims.provider_cogs.unit ?? 'atomic_usdc',
        }
      : receipt.provider_cogs ?? null,
    fulfillment: claims.fulfillment ?? receipt.fulfillment ?? null,
  };
}

/**
 * Unsigned "what the caller asked for" fields. Signed route.model stays the row that served.
 * `substituted` is true when a MODEL_ALIAS_TABLE name was served as a different id.
 */
function routeRequestedFields(requestedModel, substituted) {
  if (!requestedModel) return {};
  return {
    requested: requestedModel,
    requested_model: requestedModel,
    substituted: substituted === true,
  };
}

/**
 * True only when this task carries a payment-binding commitment.
 * A paid USDC receipt with `binding.expected_commitment: null` is not in scope.
 */
function paymentBindingInScope(task) {
  const binding = task?.sp1Proof?.paymentBinding;
  if (!binding || typeof binding !== 'object') return false;
  const commitment = binding.commitment || binding.expected_commitment || null;
  return typeof commitment === 'string' && /^0x[0-9a-fA-F]{64}$/.test(commitment);
}

/** Machine-readable proof scope flags (JSON). Prose lives on HTML only. Unsigned. */
export function proofScopeOf(task, vi, outcome) {
  const tier = settlementTierGate(vi?.tier || proofTierOf(task), task);
  const hasProof = !!task.sp1Proof?.proof;
  const nullifier = task.sp1Proof?.nullifier || null;
  return {
    system: task.intent?.proofSystem || 'sp1',
    tier,
    zkp_tier: tier,
    outcome,
    has_proof: hasProof,
    nullifier,
    nullifier_enforced: !!(nullifier && verifiedSettlementProof(task)),
    proving_time_ms: task.sp1Proof?.provingTimeMs || null,
    attestation_scope: {
      settlement_metadata: hasProof || tier === 'settlement',
      output_hash_commitment: true,
      payment_binding: paymentBindingInScope(task),
      model_computation: tier === 'inference',
      on_chain_nullifier: !!(nullifier && verifiedSettlementProof(task)),
    },
  };
}

/** Block-explorer base per network used in `payment_ref` ("<network>:<txHash>"). */
const EXPLORERS = {
  'base-sepolia': 'https://sepolia.basescan.org/tx/',
  base: 'https://basescan.org/tx/',
  solana: 'https://solscan.io/tx/',
  'solana-devnet': 'https://solscan.io/tx/',
  nano: 'https://nanexplorer.com/nano/block/',
};

/**
 * Query suffix appended AFTER the tx id. The cluster must follow the signature:
 * `https://solscan.io/tx/<sig>?cluster=devnet`. Mainnet takes no cluster.
 */
const EXPLORER_SUFFIX = {
  'solana-devnet': '?cluster=devnet',
};

/** Base58 alphabet (no 0, O, I, l) — Solana pubkeys/signatures. */
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * Normalize a task ID from a URL path for storage/lookup.
 * Converts `chit-<uuid>` to `xfuel-<uuid>` so a public `/receipt/chit-<uuid>`
 * path still names a legacy row stored as `xfuel-<uuid>`. Callers that read
 * a store must also try the requested id (and the alias), because newly
 * minted rows are stored as `chit-<uuid>`.
 *
 * @param {string} taskId - task ID from URL path (may have chit- or xfuel- prefix)
 * @returns {string} normalized task ID with xfuel- prefix (or unchanged if no recognized prefix)
 */
export function normalizeTaskIdForLookup(taskId) {
  if (!taskId || typeof taskId !== 'string') return taskId;
  if (taskId.startsWith('chit-')) {
    return 'xfuel-' + taskId.slice(5);
  }
  return taskId;
}

/**
 * Determine the preferred task ID path prefix based on the request hostname.
 * When Host is api.chit402.com, prefer 'chit-' prefix in URLs; otherwise 'xfuel-'.
 *
 * @param {string|null} reqHost - request Host header (may include port)
 * @returns {'chit-'|'xfuel-'} preferred prefix for receipt URLs
 */
export function preferredPathPrefix(reqHost) {
  if (!reqHost || typeof reqHost !== 'string') return 'xfuel-';
  const host = reqHost.toLowerCase().split(':')[0];
  if (host === 'api.chit402.com') return 'chit-';
  return 'xfuel-';
}

/**
 * Convert a stored task ID to display form with the preferred prefix.
 * Legacy stored IDs use xfuel-<uuid>; newly minted IDs use chit-<uuid>.
 * Display may use chit-<uuid> on chit402.com.
 *
 * @param {string} storedTaskId - stored task ID (xfuel-<uuid> or legacy format)
 * @param {'chit-'|'xfuel-'} preferredPrefix - preferred prefix for display
 * @returns {string} task ID with preferred prefix (or unchanged if not xfuel- prefixed)
 */
export function taskIdWithPreferredPrefix(storedTaskId, preferredPrefix) {
  if (!storedTaskId || typeof storedTaskId !== 'string') return storedTaskId;
  if (preferredPrefix === 'chit-' && storedTaskId.startsWith('xfuel-')) {
    return 'chit-' + storedTaskId.slice(6);
  }
  return storedTaskId;
}

/**
 * Canonical, shareable proof link for a task: the public `/receipt/:taskId` page.
 * Absolute when a base URL is known, otherwise a root-relative path. This is the
 * single `verify_url` threaded consistently across every surface (M2M API,
 * OpenAI gateway, SDK, MCP) so an agent always gets one link it can share.
 *
 * @param {string} baseUrl - base URL for absolute links (e.g. 'https://api.chit402.com')
 * @param {string} taskId - stored task ID (xfuel-<uuid>)
 * @param {{ reqHost?: string }} [opts] - options for host-aware prefix selection
 * @returns {string} verify URL with appropriate prefix based on host
 */
export function buildVerifyUrl(baseUrl, taskId, { reqHost = null } = {}) {
  const base = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
  const prefix = preferredPathPrefix(reqHost);
  const displayId = taskIdWithPreferredPrefix(taskId, prefix);
  return `${base}/receipt/${displayId}`;
}

/**
 * Resolve the public base URL for building absolute links.
 *
 * Priority:
 *   1. If the request Host matches an allowed public host, use that host
 *      (enables serving receipts from multiple domains with correct URLs)
 *   2. Else use the explicitly configured canonical URL (PUBLIC_BASE_URL)
 *   3. Else derive from the request's protocol + host
 *   4. Else return '' (relative URLs)
 *
 * @param {object} req - Express request object
 * @param {string|null} configuredBase - PUBLIC_BASE_URL fallback
 * @param {string[]} [allowedHosts] - PUBLIC_HOSTS list (lowercase hostnames)
 */
export function baseUrlFromReq(req, configuredBase, allowedHosts = []) {
  const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
  const reqHostLower = reqHost ? reqHost.toLowerCase().split(':')[0] : null;

  if (reqHostLower && Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    if (allowedHosts.includes(reqHostLower)) {
      const proto = req.protocol || 'https';
      return `${proto}://${reqHost}`;
    }
  }

  if (configuredBase) return String(configuredBase).replace(/\/$/, '');
  return reqHost ? `${req.protocol}://${reqHost}` : '';
}

/** Settlement network prefix from `payment_ref` ("<network>:<txHash>"), or null. */
export function networkFromPaymentRef(paymentRef) {
  if (!paymentRef || typeof paymentRef !== 'string') return null;
  const idx = paymentRef.indexOf(':');
  return idx > 0 ? paymentRef.slice(0, idx) : null;
}

const EXPLORER_HOSTS = new Set([
  'basescan.org',
  'sepolia.basescan.org',
  'solscan.io',
  'nanexplorer.com',
]);

/** Unsigned stored URLs may only use these characters. Blocks quotes, whitespace, and schemes. */
const SAFE_EXPLORER_CHARS = /^[A-Za-z0-9/?=&._:-]+$/;

function explorerBase(network) {
  if (typeof network !== 'string' || !Object.hasOwn(EXPLORERS, network)) return null;
  return EXPLORERS[network];
}

function explorerSuffix(network) {
  if (typeof network !== 'string' || !Object.hasOwn(EXPLORER_SUFFIX, network)) return '';
  return EXPLORER_SUFFIX[network];
}

/**
 * Solana tx link: ASCII base58, 64–88 chars, decodes to exactly 64 bytes, and
 * re-encodes to the same string. A 32-byte address never passes.
 * @param {unknown} tx
 * @returns {boolean}
 */
function isStrictSolanaSignature(tx) {
  if (!isSolanaSignature(tx)) return false;
  const raw = decodeBase58(tx);
  return !!raw && raw.length === 64 && encodeBase58(raw) === tx;
}

/** Build an explorer URL from a `payment_ref` like "base-sepolia:0xabc…", or null. */
export function explorerUrlForRef(paymentRef) {
  if (!paymentRef || typeof paymentRef !== 'string') return null;
  const idx = paymentRef.indexOf(':');
  if (idx < 0) return null;
  const network = paymentRef.slice(0, idx);
  const tx = paymentRef.slice(idx + 1);
  const base = explorerBase(network);
  if (!base || !tx) return null;
  if (network === 'base' || network === 'base-sepolia') {
    if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return null;
    return base + tx;
  }
  if (network === 'solana' || network === 'solana-devnet') {
    if (!isStrictSolanaSignature(tx)) return null;
    return base + tx + explorerSuffix(network);
  }
  if (network === 'nano') {
    if (!/^[0-9a-fA-F]{64}$/.test(tx)) return null;
    return base + tx.toUpperCase();
  }
  return null;
}

/**
 * A stored explorer URL is presentation only. Accept it when the signed ref
 * does not already determine the link, and only if it is https on an
 * allowlisted host. The pre-fix devnet shape (`/tx/?cluster=devnet<sig>`) is
 * not a link — the signature has to sit in the path.
 * @param {unknown} stored
 * @returns {boolean}
 */
function storedExplorerUrlAllowed(stored) {
  if (typeof stored !== 'string' || stored.length === 0) return false;
  if (!SAFE_EXPLORER_CHARS.test(stored)) return false;
  let url;
  try {
    url = new URL(stored);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!EXPLORER_HOSTS.has(host)) return false;
  if (url.port) return false;
  if (url.hash) return false;
  const parts = url.pathname.split('/').filter(Boolean);
  if (host === 'solscan.io') {
    if (parts.length !== 2 || parts[0] !== 'tx') return false;
    if (!isStrictSolanaSignature(parts[1])) return false;
    if (url.search !== '' && url.search !== '?cluster=devnet') return false;
    return true;
  }
  if (host === 'basescan.org' || host === 'sepolia.basescan.org') {
    if (url.search) return false;
    if (parts.length !== 2 || parts[0] !== 'tx') return false;
    return /^0x[0-9a-fA-F]{64}$/.test(parts[1]);
  }
  if (host === 'nanexplorer.com') {
    if (url.search) return false;
    if (parts.length !== 3 || parts[0] !== 'nano' || parts[1] !== 'block') return false;
    return /^[0-9a-fA-F]{64}$/.test(parts[2]);
  }
  return false;
}

/**
 * View link. The signed `payment.ref` wins. Stored `payment_meta.explorer_url`
 * is a fallback only when it passes `storedExplorerUrlAllowed`.
 * @param {unknown} stored
 * @param {unknown} paymentRef
 * @returns {string|null}
 */
export function safeExplorerUrl(stored, paymentRef) {
  const derived = explorerUrlForRef(paymentRef);
  if (derived) return derived;
  if (storedExplorerUrlAllowed(stored)) return stored;
  return null;
}

/**
 * Same rule as `safeExplorerUrl`. Kept so callers of the devnet repair
 * keep one name: a swallowed signature is rebuilt from the signed ref,
 * and a hostile stored string is not passed through.
 * @param {unknown} stored
 * @param {unknown} paymentRef
 * @returns {string|null}
 */
export function repairExplorerUrl(stored, paymentRef) {
  return safeExplorerUrl(stored, paymentRef);
}

/**
 * Copy a receipt whose payment block is already present and replace every
 * explorer field from the signed ref (or a safe stored fallback).
 * @param {object} receipt
 */
function sealReceiptExplorer(receipt) {
  if (!receipt?.payment || typeof receipt.payment !== 'object') return receipt;
  const ref = receipt.payment.ref;
  const payment = {
    ...receipt.payment,
    explorer_url: safeExplorerUrl(receipt.payment.explorer_url, ref),
  };
  let links = receipt.links;
  if (links && typeof links === 'object' && Object.prototype.hasOwnProperty.call(links, 'explorer')) {
    links = { ...links, explorer: safeExplorerUrl(links.explorer, ref) };
  }
  return { ...receipt, payment, links };
}

/**
 * Coarse assurance tier for a task (RECEIPT_SCHEMA_V2 §5). Honest by construction:
 *   - 'signed'     : Tier-1 signed receipt, no on-chain proof
 *   - 'settlement' : Tier-2 SP1 settlement proof present
 *   - 'inference'  : Tier-3 verified inference (TEE/ZK) — reserved for Phase 4/5
 * PBR model-binding does NOT upgrade the tier (that needs a real inference check); it is
 * reported separately via `binding.covers`.
 */
export function proofTierOf(task) {
  if (task.verifiedInference?.tier) return settlementTierGate(task.verifiedInference.tier, task);
  if (task.verifiedInference?.mechanism) return 'inference';
  if (verifiedSettlementProof(task)) return 'settlement';
  return 'signed';
}

/**
 * 'settlement' is reported only for a verified settlement proof. Whatever picked
 * it (the tier engine's value floor, its Tier-3 fallback, a stored tier), without
 * `verifiedSettlementProof` the tier degrades to 'signed'. Other tiers pass through.
 */
export function settlementTierGate(tier, task) {
  if (tier === 'settlement' && !verifiedSettlementProof(task)) return 'signed';
  return tier;
}

/**
 * Resolve the Verified Inference (Tier-3) block for a task under a policy (Phase 4).
 * Returns null when the tier engine is disabled. Additive: when present, it drives `proof.tier`
 * and adds a `verified_inference` block (mechanism + honest attestation/spot-check summaries).
 * @param {object} task
 * @param {object} viPolicy  config.verifiedInference (see config.js)
 * @param {object} [ctx]     { modelCommitment, outputHash }
 */
export function verifiedInferenceOf(task, viPolicy, ctx = {}) {
  if (!viPolicy || !viPolicy.enabled) return null;

  const sel = selectTier(task, viPolicy);
  // The engine may pick 'settlement' from the value floor or as the Tier-3
  // fallback without any proof. Only a verified settlement proof keeps it.
  const unproven = sel.tier === 'settlement' && !verifiedSettlementProof(task);
  const block = {
    tier: unproven ? 'signed' : sel.tier,
    mechanism: sel.mechanism,
    reason: unproven ? 'settlement proof not verified — signed' : sel.reason,
    degraded: unproven ? true : sel.degraded,
    attestation: null,
    spot_check: null,
  };

  // T3a — verify a provider-supplied attestation envelope (honest trust label).
  const envelope = task.attestation || task.meta?.attestation || null;
  if (sel.mechanism === 'tee' && envelope) {
    const modelRoot = ctx.modelCommitment || null;
    const res = verifyAttestation(envelope, {
      policy: viPolicy.tee || {},
      expectedModelRoot: modelRoot,
      expectedNonce: modelRoot ? attestationNonce(task.taskId, modelRoot) : undefined,
    });
    block.attestation = {
      verified: res.verified,
      vendor: res.vendor,
      method: res.method,
      trust: res.trust,
      measurement: res.measurement,
      model_root: res.model_root,
      reasons: res.reasons,
    };
  }

  // T3b — verifiable spot-check decision (deep check is orchestrated off the hot path).
  if (sel.mechanism === 'zk-spotcheck' && viPolicy.spotcheck?.rateBps) {
    block.spot_check = buildSpotCheckRecord({
      taskId: task.taskId,
      seed: viPolicy.spotcheck.seed,
      rateBps: viPolicy.spotcheck.rateBps,
      method: 'reexec-compare',
      observedOutputHash: task.spotCheckObservedHash || null,
      expectedOutputHash: ctx.outputHash || null,
    });
  }

  return block;
}

/** Map task/proof state to a coarse ProofOutcome (mirrors /task-status). */
/** True only when settlement proof bytes are present — a placeholder or skip is not "valid". */
export function hasSettlementProof(task) {
  const p = task?.sp1Proof;
  return !!(p && p.proof && !p.error && !p.skipped);
}

/**
 * A settlement proof counts only when it is verified: the add-on is on
 * (SETTLEMENT_PROOF_ENABLED), proof bytes are present without error or skip,
 * and the payment binding came back in_proof (commitment matched, fail closed).
 * Proof bytes alone are not enough for tier 'settlement' or nullifier_enforced.
 */
export function verifiedSettlementProof(task) {
  if (!settlementProofEnabled()) return false;
  if (!hasSettlementProof(task)) return false;
  return task.sp1Proof?.paymentBinding?.in_proof === true;
}

/** True when this task inherits settlement from a parent (child handoff). No SP1 run. */
function isInheritedSettlementTask(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.meta?.settlement?.kind === SETTLEMENT_KIND_INHERITED) return true;
  if (task.kind === RECEIPT_KIND_SESSION_HANDOFF || task.meta?.kind === RECEIPT_KIND_SESSION_HANDOFF) return true;
  if (task.parentReceiptId || task.meta?.parentReceiptId || task.meta?.parent_receipt_id) return true;
  return false;
}

/** True when no Tier-2 SP1 proof was scheduled for this task (signed receipt only). */
export function proofNotExpected(task) {
  if (task?.intent?.proveAllowed === false) return true;
  if (task?.sp1Proof?.skipped) return true;
  if (isInheritedSettlementTask(task)) return true;
  return false;
}

export function proofOutcomeOf(task) {
  if (task?.sp1Proof?.error) return 'regenerable';
  if (hasSettlementProof(task)) return 'valid';
  if (task?.status === 'failed') return 'invalid';
  if (proofNotExpected(task)) return 'not_applicable';
  return 'pending';
}

/**
 * Independently re-derive the x402 payment-binding commitment and compare it with
 * the one stored on the proof. This is the "binding verification" a third party can
 * trust: it recomputes keccak256(paymentRefHash, taskIdHash, rail, amount) locally.
 */
function verifyBinding(task) {
  const binding = task.sp1Proof?.paymentBinding;
  if (!binding) return null;

  const rail = task.intent?.paymentRail || binding.rail;
  const paymentRef = task.intent?.paymentRef || null;
  const amount = binding.amount ?? task.netAmount ?? task.intent?.amount ?? '0';

  // PBR: when the binding covers model + inference, re-derive the superset commitment
  // (payment + model authenticity + output); otherwise the payment-only commitment.
  const covers = Array.isArray(binding.covers) ? binding.covers : ['payment', 'settlement'];
  const bindsInference =
    covers.includes('inference') || !!(binding.model_commitment && binding.output_hash);

  let recomputed = null;
  try {
    if (bindsInference) {
      ({ commitment: recomputed } = computeInferenceBinding({
        paymentRef, taskId: task.taskId, rail, amount,
        modelCommitment: binding.model_commitment,
        outputHash: binding.output_hash,
      }));
    } else {
      ({ commitment: recomputed } = computePaymentCommitment({
        paymentRef, taskId: task.taskId, rail, amount,
      }));
    }
  } catch {
    recomputed = null;
  }

  const expected = binding.commitment || null;
  return {
    present: true,
    in_proof: !!binding.in_proof,
    rail: binding.rail || rail || null,
    amount: String(amount),
    covers,
    model_commitment: binding.model_commitment || null,
    output_hash: binding.output_hash || null,
    expected_commitment: expected,
    recomputed_commitment: recomputed,
    matches: !!(expected && recomputed && expected.toLowerCase() === recomputed.toLowerCase()),
  };
}

/**
 * Resolve the PoMA model-authenticity commitment for a task (Phase 1). Prefers a value
 * stamped by the serving path (`task.meta.modelCommitment`), else resolves the served model
 * slug against the local registry config. Returns null when PoMA is not configured — the
 * receipt then simply omits the commitment (backward-compatible).
 */
function modelCommitmentOf(task) {
  const stamped = task.meta?.modelCommitment || task.modelCommitment;
  if (stamped) {
    return {
      commitment: stamped.commitment || stamped,
      model_id: stamped.modelId || null,
      version: stamped.version ?? null,
      scheme: stamped.scheme ?? 0,
    };
  }
  const model = task.intent?.model || task.intent?.modelId || null;
  const resolved = model ? resolveModelCommitment(model) : null;
  if (!resolved) return null;
  return {
    commitment: resolved.commitment,
    model_id: resolved.modelId,
    version: resolved.version,
    scheme: resolved.scheme,
  };
}

const HASH32 = /^0x[0-9a-fA-F]{64}$/;

function committedHash(value) {
  return typeof value === 'string' && HASH32.test(value) ? value : null;
}

/**
 * One output commitment, same bytes the /v1 path and /task-status already store
 * (`keccak256` of the acting output). Do not SHA-256 the whole `result` object
 * when `result.outputHash` is present — that was two hashes for one task.
 */
export function outputHashOf(task) {
  const explicit = committedHash(
    task.outputHash
    || task.meta?.outputHash
    || task.sp1Proof?.outputHash
    || task.result?.outputHash
    || task.result?.content_hash,
  );
  if (explicit) return { value: explicit, kind: 'committed' };
  if (task.result == null) return null;

  // Fallback only when the pipeline did not store a 32-byte commitment.
  // Hash the acting output, not the `{ provider, outputHash, usage }` envelope.
  const result = task.result;
  const acting = typeof result === 'string'
    ? result
    : (result.tool_calls
      ? JSON.stringify({ content: result.content || null, tool_calls: result.tool_calls })
      : (result.content != null ? String(result.content) : null));
  const serialized = acting != null ? acting : JSON.stringify(result);
  const digest = '0x' + crypto.createHash('sha256').update(serialized).digest('hex');
  return { value: digest, kind: 'sha256_of_output' };
}

/**
 * Kind for a hash this gateway produced. `committed` is the listener's
 * keccak256 (`ethers.keccak256`). `sha256_of_output` is the fallback hasher
 * above. This is not a prefix guess.
 * @param {{ kind?: string }|null|undefined} output
 */
function explicitOutputKind(output) {
  if (output?.kind === 'sha256_of_output') return 'sha256';
  if (output?.kind === 'committed') return 'keccak256';
  return null;
}

/**
 * Fulfillment v1 envelope for a listener task or receipt snapshot.
 * @param {object} task
 * @param {{ payerWallet?: string|null, paymentRef?: string|null, jobKind?: string|null, resource?: string|null }} [opts]
 */
export function fulfillmentEnvelopeOf(task, {
  payerWallet = null,
  paymentRef = null,
  jobKind = null,
  resource = null,
} = {}) {
  const output = outputHashOf(task);
  const routeResource = resource
    ?? task?.route?.resource
    ?? task?.meta?.resource
    ?? null;
  const session = sessionOf(task);
  let resolvedPayer = payerWallet ?? session?.payer_wallet ?? null;
  if (!resolvedPayer) resolvedPayer = extractPayerWallet(task);
  const storedCommitment = task?.fulfillment?.output_commitment ?? null;
  return buildFulfillmentEnvelope({
    jobKind: jobKind ?? task?.meta?.job_kind ?? task?.job_kind ?? null,
    resource: routeResource,
    intentId: task?.meta?.intent_id ?? task?.meta?.intentId ?? task?.intent_id ?? null,
    attemptIndex: task?.meta?.attempt_index ?? task?.meta?.attemptIndex ?? task?.attempt_index ?? null,
    payerWallet: resolvedPayer,
    delegationHash: session?.delegation_hash ?? task?.meta?.delegation_hash ?? null,
    paymentRef: paymentRef ?? task?.intent?.paymentRef ?? task?.payment?.ref ?? null,
    outputHash: output?.value ?? task?.output?.hash ?? null,
    hashKind: storedCommitment?.kind ? null : explicitOutputKind(output),
    outputCommitment: storedCommitment,
    issuanceCommitment: task?.meta?.issuanceCommitment ?? task?.issuance_commitment ?? null,
    defaultJobKind: 'completions',
  });
}

/**
 * Canonical signed claims as a self-describing object.
 * 
 * Payload version 5: Object-based claims (not array). All standard JWT libraries
 * (jose, pyjwt, jsonwebtoken) can parse and verify these claims without external
 * field-order metadata. The signed_fields list is embedded in the payload itself
 * for self-containment.
 * 
 * @param {object} receipt
 * @param {{ iat?: number|null }} [opts]
 * @returns {object} JWT claims object
 */
/**
 * Payment object that goes into the JWS.
 * v8: settled amount + internal accounting. No protocol_fee_bps / net / fee split.
 * A hydrated payload <= 7 keeps the historical fee fields so a re-sign is not
 * invented here; buildReceipt only constructs the v8 shape for new receipts.
 */
/** Lowercase `0x` + 64 hex, or null. Settle-path nonces may arrive with or without `0x`. */
export function signedPaymentAuthNonce(value) {
  if (typeof value !== 'string') return null;
  const prefixed = /^[0-9a-fA-F]{64}$/.test(value) ? `0x${value}` : value;
  const canonical = canonicalAuthNonce(prefixed);
  return canonical && /^0x[0-9a-f]{64}$/.test(canonical) ? canonical : null;
}

/** Persistable settle-path nonce: lowercase 64 hex without `0x`, or null. */
export function settleAuthNonceHex(value) {
  const signed = signedPaymentAuthNonce(value);
  return signed ? signed.slice(2) : null;
}

function evmPaymentRef(ref) {
  const network = networkFromPaymentRef(ref);
  if (!network) return false;
  if (isSolanaNetwork(network) || String(network).toLowerCase().startsWith('solana')) return false;
  return true;
}

/**
 * auth_nonce for a newly issued holder receipt. Reads only the settle-path
 * nonce stored on the task. Client task.meta copies are ignored.
 */
function receiptAuthNonceOf(task, { paymentRef, inheritedTask, reportedRail, v13Receipt }) {
  if (inheritedTask || reportedRail || v13Receipt || issuerRootActive()) return null;
  if (!paymentRef || !evmPaymentRef(paymentRef)) return null;
  const rail = String(task?.intent?.paymentRail || 'usdc').toLowerCase();
  if (rail !== 'usdc') return null;
  const method = String(task?.meta?.assetTransferMethod || task?.meta?.asset_transfer_method || '').toLowerCase();
  if (method && method !== 'eip3009') return null;
  return signedPaymentAuthNonce(task?.meta?.settleAuthNonce ?? null);
}

function paymentClaimsOf(view) {
  if (isInheritedSettlement(view)) {
    return {
      rail: view.payment?.rail ?? null,
      ref: null,
      gross_amount: null,
      settled_amount: null,
      accounting: null,
    };
  }
  const p = view.payment || {};
  const authNonce = typeof p.auth_nonce === 'string' && /^0x[0-9a-f]{64}$/.test(p.auth_nonce)
    ? p.auth_nonce
    : null;
  const withAuthNonce = (claims) => (authNonce ? { ...claims, auth_nonce: authNonce } : claims);
  const legacy = !Object.prototype.hasOwnProperty.call(p, 'settled_amount')
    && !p.accounting
    && (p.net_amount != null || p.fee_amount != null || p.protocol_fee_bps != null || p.fee_bps != null);
  if (legacy) {
    return withAuthNonce({
      rail: p.rail ?? null,
      ref: p.ref ?? null,
      asset: p.asset ?? null,
      payee: p.payee ?? null,
      gross_amount: p.gross_amount ?? null,
      net_amount: p.net_amount ?? null,
      fee_amount: p.fee_amount ?? null,
      protocol_fee_bps: p.protocol_fee_bps ?? p.fee_bps ?? null,
      platform_fee: p.platform_fee ?? null,
      platform_fee_bps: p.platform_fee_bps ?? null,
    });
  }
  return withAuthNonce({
    rail: p.rail ?? null,
    ref: p.ref ?? null,
    asset: p.asset ?? null,
    payee: p.payee ?? null,
    gross_amount: p.gross_amount ?? null,
    settled_amount: Object.prototype.hasOwnProperty.call(p, 'settled_amount')
      ? (p.settled_amount ?? null)
      : (p.gross_amount ?? null),
    accounting: p.accounting ?? null,
  });
}

function clientRequestBinding(view) {
  const request = view?.request || view?.meta?.request || null;
  if (!request || !issuerRootActive()) return null;
  const request_preimage = requestDigestCanonical(request);
  const request_digest = requestDigest(request);
  if (request.idempotency_key) {
    claimIdempotency(request.idempotency_key, request_digest, {
      principal: view?.caller_binding?.payer_wallet || '',
      receiptId: saltReceiptId(request),
    });
  }
  return { request_preimage, request_digest };
}

/** Legacy mirror under the signed output claim. Read once at boot. Default off. */
const SERVED_LEGACY_FLAG = 'SERVED_LEGACY_ENABLED';
let servedLegacyBooted = false;
let servedLegacyOn = false;

export function resetServedLegacyFlagForTests() {
  if (!testSwitchesOn()) return;
  servedLegacyBooted = false;
  servedLegacyOn = false;
}

/**
 * Unset is off. Exactly `true` is on. Any other value refuses boot.
 * A later call returns the cached value and does not read the environment.
 */
export function loadServedLegacyFlag(env = process.env) {
  if (servedLegacyBooted) return servedLegacyOn;
  const source = env && typeof env === 'object' ? env : {};
  let on = false;
  if (Object.prototype.hasOwnProperty.call(source, SERVED_LEGACY_FLAG)) {
    const raw = source[SERVED_LEGACY_FLAG];
    if (raw === 'true' || raw === true) on = true;
    else {
      const refused = new Error(`${SERVED_LEGACY_FLAG} is invalid`);
      refused.code = 'served_legacy_flag_invalid';
      throw refused;
    }
  }
  servedLegacyOn = on === true;
  servedLegacyBooted = true;
  return servedLegacyOn;
}

/** Cached boot value. Does not read the environment and does not throw. */
export function servedLegacyEnabled() {
  return servedLegacyOn === true;
}

let outputDraftThrows = false;
let signedOutputThrows = false;

export function failNextOutputDraftForTests() {
  if (!testSwitchesOn()) return;
  outputDraftThrows = true;
}

export function failNextSignedOutputForTests() {
  if (!testSwitchesOn()) return;
  signedOutputThrows = true;
}

function noteServedFault(receipt) {
  const task = receipt && receipt._v11Task;
  if (!task || typeof task !== 'object') return;
  task.meta = task.meta || {};
  task.meta.servedFault = true;
}

function signedOutput(view, receipt) {
  const output = { hash: view.output?.hash ?? null };
  try {
    if (signedOutputThrows) {
      signedOutputThrows = false;
      const err = new Error('served_not_built');
      err.code = 'served_not_built';
      throw err;
    }
    if (!issuerRootActive() && servedLegacyEnabled() && servedRecordShape(view.output?.served)) {
      output.served = view.output.served;
    }
  } catch {
    delete output.served;
    noteServedFault(receipt);
  }
  return output;
}

export async function canonicalSignedClaims(receipt, { iat = null } = {}) {
  const view = mergeReceiptView(receipt);
  const issuedAt = iat ?? toUnixSeconds(receipt.created_at) ?? Math.floor(Date.now() / 1000);
  const inherited = isInheritedSettlement(view);
  const kind = kindOf(view);
  const action = actionOf(view);
  const settlement = settlementOf(view);
  const sessionAct = sessionActClaimOf(view.session_act);
  const rawTarget = view.target_agent
    || sessionAct?.message?.targetAgent
    || (kind === RECEIPT_KIND_SESSION_HANDOFF
      ? (view.agent_pubkey || view.caller_binding?.agent_pubkey || view.session?.agent_pubkey)
      : null);
  const resolvedTarget = rawTarget
    ? resolveSessionActTarget(rawTarget, view.session?.agent_pubkey || view.agent_pubkey)
    : null;
  const targetAgent = resolvedTarget && resolvedTarget !== '0x0000000000000000000000000000000000000000'
    ? resolvedTarget
    : null;
  const fulfillment = view.fulfillment ?? buildFulfillmentEnvelope({
    jobKind: view.intent?.job_kind ?? view.route?.job_kind ?? null,
    resource: view.intent?.resource ?? view.route?.resource ?? null,
    intentId: view.intent?.intent_id ?? null,
    attemptIndex: view.intent?.attempt_index ?? null,
    payerWallet: view.caller_binding?.payer_wallet ?? view.authorization?.payer_wallet ?? null,
    delegationHash: view.delegation_hash ?? view.session?.delegation_hash ?? null,
    paymentRef: view.payment?.ref ?? null,
    outputHash: view.output?.hash ?? null,
    hashKind: view.output_commitment?.kind ? null : explicitOutputKind(view.output),
    outputCommitment: view.output_commitment ?? null,
    defaultJobKind: view.foreign_x402 ? 'other' : 'completions',
  });
  const requestBinding = clientRequestBinding(view);
  const historyMirror = issuerRootActive() ? issuerHistoryMirrorClaim(await currentIssuerHistory()) : null;
  const payloadVersion = activeReceiptPayloadVersion();
  return {
    task_id: view.task_id,
    iss: 'chit402',
    iat: issuedAt,
    payment: paymentClaimsOf(view),
    provider_cogs: {
      actual: inherited ? null : (view.provider_cogs?.actual ?? null),
      decimals: USDC_ATOMIC_DECIMALS,
      unit: 'atomic_usdc',
    },
    route: {
      model: view.route?.model ?? null,
      model_commitment: view.route?.model_commitment?.commitment ?? null,
      provider: view.route?.provider ?? null,
    },
    output: signedOutput(view, receipt),
    binding: {
      expected_commitment: view.binding?.expected_commitment ?? null,
    },
    caller_binding: {
      payer_wallet: view.caller_binding?.payer_wallet ?? null,
      agent_pubkey: targetAgent
        || view.caller_binding?.agent_pubkey
        || view.agent_pubkey
        || view.session?.agent_pubkey
        || null,
      api_key_hash: view.caller_binding?.api_key_hash ?? null,
    },
    // Book seat. The key is always present on a newly signed receipt.
    // HMAC v8 does not cover it. A missing key is a legacy v8 payload.
    claim_id: claimIdFromView(view),
    agent_pubkey: targetAgent
      || view.agent_pubkey
      || view.session?.agent_pubkey
      || view.caller_binding?.agent_pubkey
      || null,
    target_agent: targetAgent,
    delegation_hash: view.session?.delegation_hash ?? view.delegation_hash ?? null,
    session_expiry: view.session?.session_expiry ?? view.session_expiry ?? null,
    session: view.session ? publicSessionBlock(view.session) : null,
    parent_receipt_id: view.parent_receipt_id ?? null,
    kind,
    action,
    settlement,
    session_act: sessionAct,
    fulfillment,
    issuance_commitment: view.issuance_commitment ?? view.meta?.issuanceCommitment ?? null,
    dispute_window: view.dispute_window ?? view.meta?.disputeWindow ?? null,
    ...headBindingClaims(treeHeadHashForClaims(view)),
    issuer_history: await currentHistoryPin(payloadVersion),
    ...(issuerRootActive() ? {
      canonicalization: V11_CANONICALIZATION,
      issuer_history_snapshot: await issuerHistorySnapshotClaim(),
      issuer_root: issuerRootClaim(getIssuerKid()),
      policy: signedReceiptPolicy(),
      ...(historyMirror ? { issuer_history_mirror: historyMirror } : {}),
      ...(requestBinding ? { request_digest: requestBinding.request_digest } : {}),
    } : {}),
    payload_version: payloadVersion,
    ...(openRouterSignedClaim(view) ? { openrouter: openRouterSignedClaim(view) } : {}),
    ...sidecarSignedClaims(view),
  };
}

/**
 * Sidecar receipts sign the reported call fields and top-level usage.
 * Other receipts omit these keys, so their canonical bytes stay unchanged.
 */
function sidecarReceiptView(view) {
  return view?.kind === 'sidecar' || view?.source === 'sidecar';
}

function sidecarVerificationClaim(view) {
  const value = view?.verification;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return { status: 'unverified', reason: 'sidecar_reported' };
}

function sidecarUsageClaim(view) {
  const usage = view?.usage && typeof view.usage === 'object' && !Array.isArray(view.usage)
    ? view.usage
    : {};
  return {
    prompt_tokens: sidecarTokenCount(
      Object.prototype.hasOwnProperty.call(usage, 'prompt_tokens') ? usage.prompt_tokens : null,
    ),
    completion_tokens: sidecarTokenCount(
      Object.prototype.hasOwnProperty.call(usage, 'completion_tokens') ? usage.completion_tokens : null,
    ),
    total_tokens: sidecarTokenCount(
      Object.prototype.hasOwnProperty.call(usage, 'total_tokens') ? usage.total_tokens : null,
    ),
    source: typeof usage.source === 'string' ? usage.source : null,
  };
}

function sidecarSignedClaims(view) {
  if (!sidecarReceiptView(view)) return {};
  const payment = paymentClaimsOf(view);
  return {
    evidence: view.evidence ?? 'sidecar_reported',
    source: view.source ?? 'sidecar',
    reported: view.reported ?? null,
    verification: sidecarVerificationClaim(view),
    usage: sidecarUsageClaim(view),
    payment: {
      ...payment,
      collected: view.payment?.collected === true,
      gross_amount: '0',
      net_amount: '0',
      fee_amount: '0',
    },
  };
}

/** Public payment block for ?format=json. No session secrets. */
function publicPaymentBlock(payment) {
  if (!payment || typeof payment !== 'object') return null;
  const block = {
    rail: payment.rail ?? null,
    ref: payment.ref ?? null,
    network: payment.network ?? null,
    gross_amount: payment.gross_amount ?? null,
    asset: payment.asset ?? null,
    payee: payment.payee ?? null,
    explorer_url: safeExplorerUrl(payment.explorer_url, payment.ref),
    tier2_proof: payment.tier2_proof ?? null,
    floor_applied: payment.floor_applied ?? null,
    basis: payment.basis ?? null,
    collected: payment.collected ?? false,
    collects_on: payment.collects_on ?? null,
  };
  if (Object.prototype.hasOwnProperty.call(payment, 'settled_amount') || payment.accounting) {
    block.settled_amount = payment.settled_amount ?? null;
  }
  if (payment.accounting) block.accounting = payment.accounting;
  // Payload <= 7 fee split. Absent on v8 so the unsigned JSON matches the JWS.
  if (payment.net_amount != null) block.net_amount = payment.net_amount;
  if (payment.fee_amount != null) block.fee_amount = payment.fee_amount;
  if (payment.fee_bps != null && !payment.accounting) block.fee_bps = payment.fee_bps;
  if (payment.protocol_fee_bps != null) block.protocol_fee_bps = payment.protocol_fee_bps;
  if (payment.platform_fee != null && !payment.accounting) block.platform_fee = payment.platform_fee;
  if (payment.platform_fee_bps != null && !payment.accounting) block.platform_fee_bps = payment.platform_fee_bps;
  if (typeof payment.auth_nonce === 'string' && /^0x[0-9a-f]{64}$/.test(payment.auth_nonce)) {
    block.auth_nonce = payment.auth_nonce;
  }
  return block;
}

function publicRouteBlock(route) {
  if (!route || typeof route !== 'object') return null;
  return {
    message_type: route.message_type ?? null,
    chain_id: route.chain_id ?? null,
    model: route.model ?? null,
    ...(route.requested ? {
      requested: route.requested,
      requested_model: route.requested_model || route.requested,
      substituted: route.substituted === true,
    } : {}),
    provider: route.provider ?? null,
    model_commitment: route.model_commitment ?? null,
    ...(route.resolved ? { resolved: route.resolved } : {}),
  };
}

/**
 * GET /receipt/:id?format=json.
 * The stored envelope stays slim (payment and route live in the JWS) so HMAC
 * and ES256 claim checks keep hydrating them. This view copies the public
 * blocks a paid /v1 response already returns, plus book settlement. Session
 * possession is not included.
 */
export function storedReceiptJson(receipt) {
  if (!receipt || typeof receipt !== 'object') return receipt;
  if (isV11Document(receipt)) return receipt;
  const view = mergeReceiptView(receipt);
  const payment = publicPaymentBlock(view.payment);
  const route = publicRouteBlock(view.route);
  const out = { ...receipt };
  if (payment) out.payment = payment;
  if (route) {
    out.route = {
      ...route,
      resolved: route.resolved || route.model || null,
    };
  }
  if (view.caller_binding) out.caller_binding = view.caller_binding;
  if (view.output?.hash) {
    out.output = {
      ...(typeof out.output === 'object' && out.output ? out.output : {}),
      hash: view.output.hash,
      kind: out.output?.kind || view.output.kind || 'committed',
    };
  }
  if (view.binding && !out.binding) out.binding = view.binding;
  if (view.settlement && !out.settlement) out.settlement = view.settlement;
  if (view.kind && !out.kind) out.kind = view.kind;
  if (view.action && !out.action) out.action = view.action;
  if (view.fulfillment && !out.fulfillment) out.fulfillment = view.fulfillment;
  delete out.session;
  delete out.agent_pubkey;
  delete out.session_act;
  return redactPublicReceipt(out);
}

/**
 * Copy for a public receipt view. Drops unsigned fields only.
 * Token counts, the resolved model, the router choice (`requested`,
 * `requested_model`, `substituted`), the stamp-fee payment ref, and the
 * float low-water flag. Signed fields, `payload_hash`, and the JWS are copied
 * through unchanged. The stamp-fee ref is not signed.
 * @param {object|null|undefined} receipt
 */
export function redactPublicReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return receipt;
  const out = { ...receipt };
  if (out.usage && typeof out.usage === 'object' && !Array.isArray(out.usage)) {
    const usage = { ...out.usage };
    delete usage.prompt_tokens;
    delete usage.completion_tokens;
    delete usage.total_tokens;
    if (Object.keys(usage).length === 0) delete out.usage;
    else out.usage = usage;
  }
  if (out.route && typeof out.route === 'object' && !Array.isArray(out.route)) {
    const route = { ...out.route };
    delete route.resolved;
    delete route.requested;
    delete route.requested_model;
    delete route.substituted;
    out.route = route;
  }
  if (out.route_meta && typeof out.route_meta === 'object' && !Array.isArray(out.route_meta)) {
    const meta = { ...out.route_meta };
    delete meta.resolved;
    delete meta.requested;
    delete meta.requested_model;
    delete meta.substituted;
    out.route_meta = meta;
  }
  if (out.stamp && typeof out.stamp === 'object' && !Array.isArray(out.stamp)) {
    if (Object.prototype.hasOwnProperty.call(out.stamp, 'payment_ref')) {
      const stamp = { ...out.stamp };
      delete stamp.payment_ref;
      out.stamp = stamp;
    }
  }
  if (out.provider_cogs && typeof out.provider_cogs === 'object' && !Array.isArray(out.provider_cogs)) {
    if (Object.prototype.hasOwnProperty.call(out.provider_cogs, 'below_low_water')) {
      const cogs = { ...out.provider_cogs };
      delete cogs.below_low_water;
      out.provider_cogs = cogs;
    }
  }
  if (out.output && typeof out.output === 'object' && !Array.isArray(out.output)
    && Object.prototype.hasOwnProperty.call(out.output, 'served')) {
    const output = { ...out.output };
    delete output.served;
    out.output = output;
  }
  return out;
}

function openRouterPublicBlock({ task, providerCogs, usage, routeModel, routeProvider }) {
  const meta = task?.meta?.openrouter && typeof task.meta.openrouter === 'object'
    ? task.meta.openrouter
    : null;
  const generationId = meta?.generation_id || providerCogs?.openrouter_generation?.id || null;
  const label = providerCogs?.label || meta?.label || null;
  const provider = routeProvider || providerCogs?.provider || null;
  const isOpenRouter = provider === 'openrouter'
    || label === OPENROUTER_CALLER_PAID_LABEL
    || providerCogs?.paid_by === 'caller-to-openrouter'
    || !!generationId;
  if (!isOpenRouter) return null;
  const reported = providerCogs?.reported_cost_usd ?? null;
  return {
    generation_id: generationId || null,
    served_model: meta?.served_model || routeModel || null,
    prompt_tokens: usage?.prompt_tokens ?? null,
    completion_tokens: usage?.completion_tokens ?? null,
    reported_cost_usd: formatPlainDecimal(reported),
    label: label || null,
  };
}

function openRouterSignedClaim(view) {
  const cogs = view?.provider_cogs;
  const block = view?.openrouter;
  const label = cogs?.label || block?.label || null;
  const generationId = block?.generation_id || cogs?.openrouter_generation?.id || null;
  const provider = view?.route?.provider || cogs?.provider || null;
  const isOpenRouter = provider === 'openrouter'
    || label === OPENROUTER_CALLER_PAID_LABEL
    || cogs?.paid_by === 'caller-to-openrouter'
    || !!generationId;
  if (!isOpenRouter) return null;
  const reported = cogs?.reported_cost_usd ?? block?.reported_cost_usd ?? null;
  return {
    generation_id: generationId || null,
    served_model: block?.served_model || view?.route?.model || null,
    prompt_tokens: view?.usage?.prompt_tokens ?? block?.prompt_tokens ?? null,
    completion_tokens: view?.usage?.completion_tokens ?? block?.completion_tokens ?? null,
    reported_cost_usd: formatPlainDecimal(reported),
    label: label || null,
  };
}

/**
 * Canonical, order-stable serialization of the tamper-critical fields a receipt signature
 * covers (PBR — the "signed receipt", Tier-1). Anyone can recompute this from the public
 * receipt and verify the HMAC. Keep this list + order in lockstep with the SDK verifier.
 *
 * @deprecated Use canonicalSignedClaims() for standard JWT verification.
 * This legacy array format is kept only for HMAC backward compatibility.
 */
function firstStampedVersion(...values) {
  for (const value of values) {
    if (value != null && value !== '') return Number(value);
  }
  return null;
}

/**
 * HMAC payload version. Stamped signatures win so a v5/v7 receipt still
 * hashes the historical field list. New drafts carry `settled_amount`.
 */
export function canonicalPayloadVersion(receipt, view = null) {
  const stamped = firstStampedVersion(
    receipt?.hmac_attestation?.payload_version,
    receipt?.signature?.payload_version,
    receipt?.co_attestation?.payload_version,
    receipt?.co_signature?.payload_version,
    view?.hmac_attestation?.payload_version,
    view?.signature?.payload_version,
  );
  if (stamped != null) return stamped;
  const issuerV = receipt?.issuer_signature?.payload_version ?? view?.issuer_signature?.payload_version;
  if (issuerV != null && issuerV !== '') return Number(issuerV);
  const own = receipt?.payment;
  if (own?.accounting || (own && Object.prototype.hasOwnProperty.call(own, 'settled_amount'))) {
    return RECEIPT_PAYLOAD_VERSION;
  }
  const viewed = view?.payment;
  if (viewed?.accounting) return RECEIPT_PAYLOAD_VERSION;
  if (viewed?.settled_amount != null && viewed.settled_amount !== '') return RECEIPT_PAYLOAD_VERSION;
  return 7;
}

/**
 * Root of the log prefix that ends at this receipt's leaf. That root includes
 * the leaf, so an inclusion proof of size leaf_index+1 verifies against it.
 * A later published head has a different root and still proves inclusion when
 * its own proof checks. Null when this task is not a leaf yet. Never the
 * published head from before the append: that root cannot include this receipt.
 */
function treeHeadHashForClaims(view) {
  const taskId = view?.task_id;
  if (taskId) {
    const covering = getReceiptMerkleTree().prefixRoot(taskId);
    if (covering) return covering;
  }
  if (view && Object.prototype.hasOwnProperty.call(view, 'tree_head_hash')) {
    return view.tree_head_hash ?? null;
  }
  return null;
}

/**
 * Current-version signature whose tree_head_hash is not the prefix that
 * includes this leaf. v9 and older are never stale: a read must not discard
 * them and sign a new payload.
 */
function coveringHeadStale(cachedClaims, taskId) {
  if (!cachedClaims || Number(cachedClaims.payload_version) < CANONICAL_PAYLOAD_VERSION) return false;
  if (!Object.prototype.hasOwnProperty.call(cachedClaims, 'tree_head_hash')) return false;
  const root = taskId ? getReceiptMerkleTree().prefixRoot(taskId) : null;
  if (!root) return false;
  return (cachedClaims.tree_head_hash ?? null) !== root;
}

/**
 * After the leaf is appended, put that prefix root into an already signed
 * v10 JWS. The claim set stays the one that was signed; only tree_head_hash
 * changes, and the canonical object is resealed so payload_hash still matches.
 * v9 and older are returned unchanged. A read must not upgrade them.
 * @param {object} receipt
 */
/** Unsigned later covering root. Never a replacement for issuer_signature. */
export const COVERING_HEAD_SCHEMA = 'chit402.covering_head.v1';

/**
 * v11, and any receipt served while the issuer root is on, keeps the JWS
 * that was stored. A flag-off v10 receipt may still be restamped the way
 * main does, except during the cutover pause.
 */
export function storedJwsImmutable(receipt) {
  if (issuerRootActive()) return true;
  const claims = decodeReceiptClaims(receipt);
  const version = Number(claims?.payload_version ?? receipt?.issuer_signature?.payload_version);
  return Number.isFinite(version) && version >= ISSUER_ROOT_PAYLOAD_VERSION;
}

/**
 * A tree-head restamp re-signs the stored claims. That path is only the
 * flag-off v10 refresh. It does not run for v11, and it does not run while
 * the issuer root is on or issuance is paused.
 */
export function treeHeadRestampAllowed(receipt) {
  if (storedJwsImmutable(receipt)) return false;
  if (isCutoverPaused()) return false;
  return true;
}

function attachCoveringHeadSidecar(receipt, claims) {
  const taskId = receipt?.task_id || receipt?.receipt_id;
  if (!taskId) return;
  const root = getReceiptMerkleTree().prefixRoot(taskId);
  if (!root) return;
  const signed = claims && Object.prototype.hasOwnProperty.call(claims, 'tree_head_hash')
    ? (claims.tree_head_hash ?? null)
    : null;
  if (signed === root) return;
  receipt.covering_head = {
    schema: COVERING_HEAD_SCHEMA,
    signed: false,
    task_id: taskId,
    tree_head_hash: root,
    signed_tree_head_hash: signed,
  };
}

/**
 * Later covering root for a stored receipt.
 * v11 leaves issuer_signature.jws byte-for-byte and records the new root on
 * covering_head, which is unsigned. Flag-off v10 may still reseal that one
 * claim inside the JWS. v9 and older are returned unchanged.
 * @param {object} receipt
 */
export async function stampCoveringTreeHead(receipt) {
  if (!receipt || typeof receipt !== 'object' || !receipt.issuer_signature?.jws) return receipt;
  if (storedJwsImmutable(receipt) || !treeHeadRestampAllowed(receipt)) {
    const original = receipt.issuer_signature;
    const jws = original.jws;
    const kid = original.kid;
    const preimage = original.canonical_preimage;
    const payloadHash = original.payload_hash;
    if (storedJwsImmutable(receipt)) attachCoveringHeadSidecar(receipt, decodeReceiptClaims(receipt));
    original.jws = jws;
    if (kid) original.kid = kid;
    if (preimage !== undefined) original.canonical_preimage = preimage;
    if (payloadHash !== undefined) original.payload_hash = payloadHash;
    return receipt;
  }
  const claims = decodeReceiptClaims(receipt);
  if (!claims || Number(claims.payload_version) < CANONICAL_PAYLOAD_VERSION) return receipt;
  if (!Object.prototype.hasOwnProperty.call(claims, 'tree_head_hash')) return receipt;
  const root = getReceiptMerkleTree().prefixRoot(receipt.task_id);
  if (!root || claims.tree_head_hash === root) return receipt;
  const next = { ...claims, tree_head_hash: root };
  let toSign = next;
  if (Number(claims.payload_version) >= CANONICAL_PAYLOAD_VERSION && claims.payload_hash) {
    const sealed = resealSignedClaims(next);
    toSign = sealed.claims;
    receipt.issuer_signature.canonical_preimage = sealed.preimage;
    receipt.issuer_signature.payload_hash = sealed.payload_hash;
    receipt.issuer_signature.hash_alg = sealed.hash_alg;
  }
  const { jws, kid } = await signJwsAsync(toSign, { capKind: 'receipt', receiptId: receipt.task_id || null });
  receipt.issuer_signature.jws = jws;
  if (kid) receipt.issuer_signature.kid = kid;
  receipt.tree_head_hash = root;
  if (claims.tolerance != null) receipt.tolerance = claims.tolerance;
  return receipt;
}

function canonicalFieldsV7(view) {
  return [
    view.task_id,
    view.payment?.rail ?? null,
    view.payment?.ref ?? null,
    view.payment?.gross_amount ?? null,
    view.payment?.net_amount ?? null,
    view.payment?.fee_amount ?? null,
    view.payment?.protocol_fee_bps ?? view.payment?.fee_bps ?? null,
    view.payment?.platform_fee ?? null,
    view.payment?.platform_fee_bps ?? null,
    view.provider_cogs?.actual ?? null,
    view.route?.model ?? null,
    view.route?.model_commitment?.commitment ?? null,
    view.route?.provider ?? null,
    view.output?.hash ?? null,
    view.binding?.expected_commitment ?? null,
    view.caller_binding?.payer_wallet ?? null,
    view.caller_binding?.agent_pubkey ?? null,
    view.caller_binding?.api_key_hash ?? null,
  ];
}

function canonicalFieldsV8(view) {
  const breakdown = view.payment?.accounting?.internal_breakdown;
  return [
    view.task_id ?? null,
    view.payment?.rail ?? null,
    view.payment?.ref ?? null,
    view.payment?.gross_amount ?? null,
    view.payment?.settled_amount ?? null,
    breakdown?.route_margin_bps ?? null,
    breakdown?.route_margin_amount ?? null,
    breakdown?.receipt_floor_amount ?? null,
    breakdown?.provider_cogs_amount ?? null,
    breakdown?.tier2_proof_amount ?? null,
    view.provider_cogs?.actual ?? null,
    view.route?.model ?? null,
    view.route?.model_commitment?.commitment ?? null,
    view.route?.provider ?? null,
    view.output?.hash ?? null,
    view.binding?.expected_commitment ?? null,
    view.caller_binding?.payer_wallet ?? null,
    view.caller_binding?.agent_pubkey ?? null,
    view.caller_binding?.api_key_hash ?? null,
  ];
}

export function canonicalSignedPayload(receipt) {
  const view = mergeReceiptView(receipt);
  const version = canonicalPayloadVersion(receipt, view);
  const fields = version >= 8 ? canonicalFieldsV8(view) : canonicalFieldsV7(view);
  return JSON.stringify(fields);
}

/**
 * HMAC-SHA256 signature over the canonical signed payload.
 * 
 * NOTE: HMAC signatures are retained for internal/compat use only. The primary
 * public verification path is the ES256 issuer_signature with JWKS.
 * 
 * @param {object} receipt
 * @param {string} secret
 * @param {{ role?: string }} [opts] - role defaults to 'attestor' (not 'primary' — ES256 is primary)
 */
function signReceiptPayload(receipt, secret, { role = 'attestor' } = {}) {
  const version = canonicalPayloadVersion(receipt);
  const value = crypto.createHmac('sha256', secret).update(canonicalSignedPayload(receipt)).digest('hex');
  const legacyFields = [
    'task_id', 'payment.rail', 'payment.ref', 'payment.gross_amount',
    'payment.net_amount', 'payment.fee_amount', 'payment.protocol_fee_bps',
    'payment.platform_fee', 'payment.platform_fee_bps', 'provider_cogs.actual',
    'route.model', 'route.model_commitment.commitment', 'route.provider',
    'output.hash', 'binding.expected_commitment',
    'caller_binding.payer_wallet', 'caller_binding.agent_pubkey', 'caller_binding.api_key_hash',
  ];
  return {
    alg: 'HMAC-SHA256',
    // JWS payload version can be 10. The HMAC array is still the v8 list.
    payload_version: version >= 8 ? 8 : 5,
    value: `sha256=${value}`,
    role,
    signed_fields: version >= 8 ? CANONICAL_V8_FIELDS : legacyFields,
  };
}

/** Public HMAC block — omits internal signed_fields list (verify uses canonical payload). */
function publicHmacAttestation(attestation) {
  if (!attestation) return null;
  const { signed_fields: _omit, ...rest } = attestation;
  return rest;
}

/**
 * ES256 issuer signature as a compact JWS.
 * 
 * This is the PRIMARY public verification path. Any agent can verify this signature
 * against the JWKS at /.well-known/jwks.json without needing a shared secret.
 * 
 * The JWS payload is a self-describing object (not an array), so standard JWT
 * libraries (jose, pyjwt, jsonwebtoken) can parse and verify it directly.
 * 
 * Header: { alg: 'ES256', typ: 'chit402-receipt+jwt', kid }
 * Payload: Object with named claims (task_id, payment, route, etc.)
 * 
 * @param {object} receipt
 * @param {{ baseUrl?: string, iat?: number|null }} [opts]
 * @returns {{ alg: string, payload_version: number, jws: string, kid: string }}
 */
function sessionIdentity(claims) {
  return JSON.stringify([
    claims?.agent_pubkey ?? claims?.session?.agent_pubkey ?? claims?.caller_binding?.agent_pubkey ?? null,
    claims?.delegation_hash ?? claims?.session?.delegation_hash ?? null,
    claims?.session_expiry ?? claims?.session?.session_expiry ?? null,
    claims?.parent_receipt_id ?? null,
    claims?.kind ?? null,
    claims?.action ?? null,
    claims?.target_agent ?? null,
    claims?.session_act?.signature ?? null,
    claims?.session_act?.nonce ?? null,
  ]);
}

function claimIdKeyPresent(claims) {
  return !!claims && Object.prototype.hasOwnProperty.call(claims, 'claim_id');
}

/** Seat on a JWS payload or on a draft that has not been signed yet. */
function claimIdSlot(claims) {
  if (claimIdKeyPresent(claims)) return claims.claim_id ?? null;
  return claimIdFromView(claims);
}

function settlementIdentity(claims, { claimEra = false, claimId = undefined } = {}) {
  const fields = [
    claims?.payment?.ref ?? null,
    claims?.payment?.gross_amount ?? claims?.payment?.settled_amount ?? null,
    claims?.payment?.asset ?? null,
    claims?.payment?.payee ?? null,
    claims?.provider_cogs?.actual ?? null,
    claims?.route?.model ?? null,
    claims?.route?.provider ?? null,
    claims?.openrouter?.generation_id ?? null,
    claims?.openrouter?.served_model ?? null,
    claims?.openrouter?.reported_cost_usd ?? null,
    claims?.openrouter?.label ?? null,
    claims?.output?.hash ?? null,
    claims?.caller_binding?.payer_wallet ?? null,
  ];
  // Only claim_id-era payloads. A legacy JWS that omits the key stays comparable
  // without it, so a later book id does not rewrite that signature.
  if (claimEra) fields.push(claimId !== undefined ? claimId : claimIdSlot(claims));
  return JSON.stringify(fields);
}

/**
 * Paid receipt whose cached claim_id is null, and whose draft now has a book seat.
 * Session-frozen genesis receipts (no seat, or a claim_id already set) are not this case.
 */
function paidNullClaimCanBind(cachedClaims, draft) {
  if (!claimIdKeyPresent(cachedClaims)) return false;
  if (cachedClaims.claim_id != null && cachedClaims.claim_id !== '') return false;
  const ref = cachedClaims.payment?.ref;
  if (ref == null || ref === '') return false;
  return claimIdSlot(draft) != null;
}

/** Keep genesis JWS when session fields would change; allow re-sign for rolling payment. */
function sessionClaimsFrozen(cachedClaims, draft) {
  // A session act or handoff must not rewrite a genesis JWS, with or without a seat.
  if (sessionIdentity(cachedClaims) !== sessionIdentity(draft)) return true;
  // Only a paid null claim_id is unbound, and only once a book seat exists.
  if (paidNullClaimCanBind(cachedClaims, draft)) return false;
  if (!claimIdKeyPresent(cachedClaims)) {
    return settlementIdentity(cachedClaims) === settlementIdentity(draft);
  }
  const cachedSeat = cachedClaims.claim_id ?? null;
  const draftSeat = claimIdSlot(draft);
  // No book seat on this build: keep the cached signature, including a null claim_id.
  // A seated signature is not replaced by a build that has no seat.
  const comparedDraftSeat = cachedSeat && !draftSeat ? cachedSeat : draftSeat;
  return settlementIdentity(cachedClaims, { claimEra: true, claimId: cachedSeat })
    === settlementIdentity(draft, { claimEra: true, claimId: comparedDraftSeat });
}

async function signV11Receipt(receipt, { baseUrl = '', iat = null, skipIssuanceCap = false } = {}) {
  assertIssuanceOpen();
  // Stale mirror pin still refuses issuance. The pin is not a v11 field.
  issuerHistoryMirrorClaim(await currentIssuerHistory());
  const receiptId = String(receipt.task_id || receipt.receipt_id);
  const request = receipt.request || receipt.meta?.request || null;
  let digest;
  if (request && (request.body != null || request.rawBody != null) && request.method && request.path) {
    if (!saltRecoverable(request)) {
      const err = new Error('request salt is gone');
      err.code = 'request_unbound';
      throw err;
    }
    digest = requestDigest(request);
    rebindRequestSalt(request, receiptId);
  } else {
    const holder = {
      method: 'POST',
      path: '/v1/chat/completions',
      body: Buffer.alloc(0),
      idempotency_key: null,
      nonce: null,
    };
    digest = requestDigest(holder);
    rebindRequestSalt(holder, receiptId);
  }
  const stored = getSaltStore().get(receiptId);
  const saltHex = (request && requestSalt(request)) || (stored ? stored.toString('hex') : null);
  if (!saltHex) {
    const err = new Error('request salt is gone');
    err.code = 'request_unbound';
    throw err;
  }
  const kid = getIssuerKid();
  const issuedAt = iat != null ? minuteIssuedAt(new Date(Number(iat) * 1000)) : undefined;
  const task = receipt._v11Task || null;
  const claims = buildV11SignedClaims(receipt, {
    kid,
    salt: Buffer.from(saltHex, 'hex'),
    outputBytes: outputBytesOf(task || receipt),
    receiptId,
    requestDigest: digest,
    issuedAt,
    agentId: task?.meta?.agentId ?? task?.meta?.agent_id ?? null,
    bookRef: task?.meta?.v11BookRef ?? null,
  });
  const payloadUtf8 = jcsRfc8785(claims);
  const jwksUri = buildJwksUri(baseUrl);
  const { jws, kid: signedKid } = await signJwsAsync(claims, {
    jku: jwksUri.startsWith('http') ? jwksUri : null,
    payloadUtf8,
    capKind: skipIssuanceCap ? null : 'receipt',
    receiptId,
  });
  bindIssuerRoot(claims, signedKid, getIssuerPublicKeyJwk());
  const payload_hash = crypto.createHash('sha256').update(payloadUtf8, 'utf8').digest('hex');
  return {
    alg: 'ES256',
    payload_version: 11,
    jws,
    kid: signedKid,
    issuer_jwk: getIssuerPublicKeyJwk(),
    hash_alg: 'sha256',
    payload_hash,
    canonical_preimage: payloadUtf8,
    _v11Claims: claims,
  };
}

async function signReceiptEcdsa(receipt, { baseUrl = '', iat = null, skipIssuanceCap = false } = {}) {
  try {
    return await signReceiptEcdsaUnlocked(receipt, { baseUrl, iat, skipIssuanceCap });
  } catch (err) {
    recordReceiptFailure({
      stage: 'sign',
      reason: err?.code || 'sign_failed',
      outcome: 'refused',
      network: receipt?.payment?.network || receipt?.chain || null,
      tx: receipt?.payment?.tx || receipt?.paymentRef || null,
    });
    throw err;
  }
}

async function signReceiptEcdsaUnlocked(receipt, { baseUrl = '', iat = null, skipIssuanceCap = false } = {}) {
  if (sidecarReceiptView(receipt) && issuerRootActive()) {
    const err = new Error('sidecar receipts cannot be signed while the issuer root is active');
    err.code = 'sidecar_v11_unsupported';
    throw err;
  }
  assertIssuanceOpen();
  if (issuerRootActive()) return await signV11Receipt(receipt, { baseUrl, iat, skipIssuanceCap });
  const draft = await canonicalSignedClaims(receipt, { iat });
  const canonicalize = draft.payload_version === ISSUER_ROOT_PAYLOAD_VERSION ? jcsRfc8785 : undefined;
  const sealed = sealCanonicalObject(draft, RECEIPT_CANONICAL_FIELDS, canonicalize);
  const jwksUri = buildJwksUri(baseUrl);
  const { jws, kid } = await signJwsAsync(sealed.claims, {
    jku: jwksUri.startsWith('http') ? jwksUri : null,
    capKind: skipIssuanceCap ? null : 'receipt',
    receiptId: receipt.task_id || receipt.receipt_id || null,
  });
  const issuer_jwk = getIssuerPublicKeyJwk();
  bindIssuerRoot(sealed.claims, kid, issuer_jwk);
  return {
    alg: 'ES256',
    payload_version: sealed.claims.payload_version,
    jws,
    kid,
    issuer_jwk,
    hash_alg: sealed.hash_alg,
    payload_hash: sealed.payload_hash,
    canonical_preimage: sealed.preimage,
  };
}

/**
 * Verify a receipt HMAC against a single secret.
 * @param {object} receipt
 * @param {string} secret
 * @param {{ sigField?: string }} [opts] - which signature field to check ('signature' or 'co_signature')
 * @returns {{ checked: boolean, valid: boolean|null, expected?: string, recomputed?: string, reason?: string }}
 */
export function verifyReceiptHmac(receipt, secret, { sigField = 'signature' } = {}) {
  if (!secret || typeof secret !== 'string') {
    return { checked: false, valid: null, reason: 'no_verify_key' };
  }
  const sigObj = receipt?.[sigField];
  const sig = sigObj?.value;
  if (!sig) return { checked: false, valid: null, reason: 'no_signature' };
  const digest = crypto.createHmac('sha256', secret).update(canonicalSignedPayload(receipt)).digest('hex');
  const recomputed = `sha256=${digest}`;
  const a = Buffer.from(String(sig).toLowerCase());
  const b = Buffer.from(recomputed.toLowerCase());
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { checked: true, valid, expected: String(sig), recomputed, role: sigObj?.role || null };
}

/**
 * Verify a receipt against multiple secrets (replaceable signer).
 * Returns valid if ANY secret verifies EITHER the hmac_attestation or co_attestation.
 * This is the offline verify path for when XFuel disappears — the co-signer's
 * key still works. See docs/VERIFY_ALGORITHM.md.
 *
 * @param {object} receipt
 * @param {string[]} secrets - array of secrets to try (primary, co-signer, etc.)
 * @returns {{ checked: boolean, valid: boolean, validatedBy?: string, reason?: string }}
 */
export function verifyReceiptMultiKey(receipt, secrets) {
  if (!Array.isArray(secrets) || secrets.length === 0) {
    return { checked: false, valid: false, reason: 'no_verify_keys' };
  }
  const sigFields = ['hmac_attestation', 'co_attestation'].filter(f => receipt?.[f]?.value);
  if (sigFields.length === 0) {
    return { checked: false, valid: false, reason: 'no_signature' };
  }
  for (const secret of secrets) {
    if (!secret || typeof secret !== 'string') continue;
    for (const field of sigFields) {
      const result = verifyReceiptHmac(receipt, secret, { sigField: field });
      if (result.valid) {
        return { checked: true, valid: true, validatedBy: field };
      }
    }
  }
  return { checked: true, valid: false, reason: 'all_keys_failed' };
}

/**
 * Verify a receipt's ES256 issuer signature (compact JWS) against a JWK.
 * This is the public-key verification path — no shared secret required.
 *
 * Verification steps:
 *   1. GET /receipt/:taskId?format=json → receipt.issuer_signature.jws
 *   2. GET /.well-known/jwks.json → find key matching issuer_signature.kid
 *   3. Verify the compact JWS against the JWKS public key
 *   4. Optionally validate that the JWS claims match the receipt
 *
 * @param {object} receipt - Receipt JSON with issuer_signature.jws
 * @param {object} jwk - JWK public key { kty: 'EC', crv: 'P-256', x, y }
 * @param {{ validateClaims?: boolean }} [opts] - Whether to validate claims match receipt
 * @returns {{ checked: boolean, valid: boolean, kid?: string, payload?: object, reason?: string }}
 */
export async function verifyReceiptEcdsa(receipt, jwk, { validateClaims = true } = {}) {
  const sig = receipt?.issuer_signature;
  if (!sig || !sig.jws) {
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

  const result = verifyJws(sig.jws, jwk);
  if (!result.valid) {
    return { checked: true, valid: false, reason: result.reason };
  }

  if (result.payload?.v === 11) {
    return { checked: true, valid: true, kid: sig.kid, payload: result.payload };
  }

  if (validateClaims && result.payload) {
    const view = mergeReceiptView(receipt);
    if (result.payload.task_id !== view.task_id) {
      return { checked: true, valid: false, reason: 'task_id_mismatch' };
    }
    const signedPayment = result.payload.payment || {};
    const receiptPayment = view.payment || {};
    if ((signedPayment.payee ?? null) !== (receiptPayment.payee ?? null)
      || (signedPayment.asset ?? null) !== (receiptPayment.asset ?? null)) {
      return { checked: true, valid: false, reason: 'settlement_bind_mismatch' };
    }
    const signedBinding = result.payload.caller_binding || {};
    const receiptBinding = view.caller_binding || {};
    if ((signedBinding.payer_wallet ?? null) !== (receiptBinding.payer_wallet ?? null)
      || (signedBinding.agent_pubkey ?? null) !== (receiptBinding.agent_pubkey ?? null)
      || (signedBinding.api_key_hash ?? null) !== (receiptBinding.api_key_hash ?? null)) {
      return { checked: true, valid: false, reason: 'caller_binding_mismatch' };
    }
    const window = verifySessionWindow(result.payload);
    if (window.checked && !window.valid) {
      return { checked: true, valid: false, reason: window.reason, payload: result.payload };
    }
    const snapshot = verifyHistorySnapshotClaims(result.payload, {
      publishedEntries: await publishedHistoryEntries(result.payload.issuer_history) ?? undefined,
    });
    if (snapshot.checked && !snapshot.ok) {
      return { checked: true, valid: false, reason: snapshot.reason, payload: result.payload };
    }
    if (isIssuerRootClaims(result.payload)) {
      const policy = verifyReceiptPolicyClaim(result.payload.policy);
      if (!policy.ok) {
        return { checked: true, valid: false, reason: policy.reason, payload: result.payload };
      }
    }
  }

  return { checked: true, valid: true, kid: sig.kid, payload: result.payload };
}

/**
 * Verify a receipt's ES256 issuer signature against a JWKS (key set).
 * Finds the matching key by kid and verifies.
 *
 * @param {object} receipt - Receipt JSON with issuer_signature.jws
 * @param {{ keys: object[] }} jwks - JWKS with keys array
 * @param {{ validateClaims?: boolean }} [opts] - Whether to validate claims match receipt
 * @returns {{ checked: boolean, valid: boolean, kid?: string, payload?: object, reason?: string }}
 */
export async function verifyReceiptEcdsaWithJwks(receipt, jwks, { validateClaims = true } = {}) {
  const sig = receipt?.issuer_signature;
  if (!sig || !sig.jws) {
    return { checked: false, valid: false, reason: 'no_issuer_signature' };
  }

  const pinned = resolvePinnedIssuerJwk(receipt);
  if (pinned) {
    return await verifyReceiptEcdsa(receipt, pinned, { validateClaims });
  }

  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    return { checked: false, valid: false, reason: 'empty_jwks' };
  }

  const jwsResult = verifyJwsWithJwks(sig.jws, jwks);
  if (!jwsResult.valid) {
    return { checked: jwsResult.reason === 'signature_invalid', valid: false, reason: jwsResult.reason };
  }

  if (jwsResult.payload?.v === 11) {
    return { checked: true, valid: true, kid: jwsResult.kid || sig.kid, payload: jwsResult.payload };
  }

  if (validateClaims && jwsResult.payload) {
    const view = mergeReceiptView(receipt);
    if (jwsResult.payload.task_id !== view.task_id) {
      return { checked: true, valid: false, reason: 'task_id_mismatch' };
    }
    const signedPayment = jwsResult.payload.payment || {};
    const receiptPayment = view.payment || {};
    if ((signedPayment.payee ?? null) !== (receiptPayment.payee ?? null)
      || (signedPayment.asset ?? null) !== (receiptPayment.asset ?? null)) {
      return { checked: true, valid: false, reason: 'settlement_bind_mismatch' };
    }
    const signedBinding = jwsResult.payload.caller_binding || {};
    const receiptBinding = view.caller_binding || {};
    if ((signedBinding.payer_wallet ?? null) !== (receiptBinding.payer_wallet ?? null)
      || (signedBinding.agent_pubkey ?? null) !== (receiptBinding.agent_pubkey ?? null)
      || (signedBinding.api_key_hash ?? null) !== (receiptBinding.api_key_hash ?? null)) {
      return { checked: true, valid: false, reason: 'caller_binding_mismatch' };
    }
    const window = verifySessionWindow(jwsResult.payload);
    if (window.checked && !window.valid) {
      return { checked: true, valid: false, reason: window.reason, payload: jwsResult.payload };
    }
    const snapshot = verifyHistorySnapshotClaims(jwsResult.payload, {
      publishedEntries: await publishedHistoryEntries(jwsResult.payload.issuer_history) ?? undefined,
    });
    if (snapshot.checked && !snapshot.ok) {
      return { checked: true, valid: false, reason: snapshot.reason, payload: jwsResult.payload };
    }
    if (isIssuerRootClaims(jwsResult.payload)) {
      const policy = verifyReceiptPolicyClaim(jwsResult.payload.policy);
      if (!policy.ok) {
        return { checked: true, valid: false, reason: policy.reason, payload: jwsResult.payload };
      }
    }
  }

  return { checked: true, valid: true, kid: jwsResult.kid, payload: jwsResult.payload };
}

/**
 * Private Spend privacy block on the public receipt.
 * @returns {{ mode: string, trust: string, notes: string } | null}
 */
export function privacyOf(task) {
  const mode = task?.meta?.privacyMode
    || (task?.meta?.privateSpend ? 'vendor_blind' : null)
    || (task?.meta?.provider === 'confidential' || task?.meta?.provider === 'phala'
      ? 'content_tee'
      : null);
  if (!mode) return null;
  const product = task?.meta?.privacyProduct
    || (task?.meta?.privacyAttest === 'tier2' ? 'private_attest' : null)
    || (mode === 'vendor_blind' ? 'private_desk' : null);
  const attest = task?.meta?.privacyAttest
    || (product === 'private_attest' ? 'tier2' : null);
  const label = product === 'private_attest'
    ? 'Private + Attest'
    : product === 'private_desk'
      ? 'Private Desk'
      : null;
  const notes =
    mode === 'vendor_blind'
      ? (attest === 'tier2'
        ? (settlementProofEnabled()
          ? 'Private + Attest: vendor-blind routing plus mandatory Tier-2 SP1 settlement proof (payment_binding.in_proof when live). '
            + 'Third parties can verify spend facts without prompts or org topology. Not prompt-confidential; not trustless ZK for content.'
          : 'Private + Attest: vendor-blind routing. The Tier-2 settlement proof add-on is not currently offered. '
            + 'Not prompt-confidential; not trustless ZK for content.')
        : 'Private Desk: buyer paid Chit; provider saw gateway-pooled credentials, not the end-customer identity. '
          + 'Tier-1 signed receipt only — gateway-trusted, not trustless. Does not encrypt prompts.')
      : mode === 'content_tee'
        ? 'Routed via a confidential/TEE-class provider tier (attested content path when configured). Settlement privacy is separate — see Private Spend.'
        : 'Privacy mode recorded on task.';
  return {
    mode,
    product,
    attest: attest === 'tier2' ? 'tier2' : undefined,
    label,
    trust: mode === 'content_tee' ? 'tee_provider' : 'gateway',
    notes,
  };
}

/** Multi-hop / A2A receipt lineage (Sprint 3). */
export function lineageOf(task) {
  const parent = task?.meta?.parentTaskId || task?.intent?.parentTaskId || null;
  const a2a = task?.meta?.a2aMessageId || task?.intent?.a2aMessageId || null;
  const correlation = task?.meta?.correlationId || task?.intent?.correlationId || null;
  if (!parent && !a2a && !correlation) return null;
  const chain = [];
  if (parent) chain.push(parent);
  if (task?.taskId) chain.push(task.taskId);
  return {
    parent_task_id: parent,
    a2a_message_id: a2a,
    correlation_id: correlation,
    receipt_chain: chain.length > 1 ? chain : (parent ? [parent, task.taskId] : null),
  };
}

/**
 * Provider COGS from prepaid float (ADR 0005). Separate from buyer payment.rail.
 * @returns {object|null}
 */
export function providerCogsOf(task) {
  const c = task?.meta?.providerCogs || task?.providerCogs || null;
  if (!c || typeof c !== 'object') return null;
  const generation = openRouterGenerationOf(c);
  return {
    provider: c.provider || null,
    float_id: c.float_id || c.floatId || null,
    currency: c.currency || 'USDC',
    // Atomic USDC integers — same scale as payment.gross_amount (6 decimals; 2000 = $0.002).
    decimals: USDC_ATOMIC_DECIMALS,
    unit: 'atomic_usdc',
    estimated: c.estimated != null ? String(c.estimated) : null,
    actual: c.actual != null ? String(c.actual) : null,
    // Whether `actual` is real tokens at the provider's published rate
    // ('measured') or the bps fallback ('estimated'), which is a share of our own
    // price rather than of the work. Dropping this made the two indistinguishable
    // on the receipt, which is the one place the difference is load-bearing.
    basis: c.basis || null,
    usd_mark: c.usd_mark != null ? String(c.usd_mark) : (c.usdMark != null ? String(c.usdMark) : null),
    below_low_water: !!c.below_low_water || !!c.belowLowWater,
    ...(c.paid_by ? { paid_by: String(c.paid_by) } : {}),
    ...(c.label ? { label: String(c.label) } : {}),
    ...(formatPlainDecimal(c.reported_cost_usd) != null
      ? { reported_cost_usd: formatPlainDecimal(c.reported_cost_usd) }
      : {}),
    ...(generation ? { openrouter_generation: generation } : {}),
  };
}

/**
 * OpenRouter's own bill for this completion (USD), filled in after the response
 * when GET /generation answers. Not part of the signed `actual` figure.
 */
function openRouterGenerationOf(cogs) {
  const gen = cogs?.openrouter_generation || cogs?.openrouterGeneration || null;
  if (!gen || typeof gen !== 'object') return null;
  const total = formatPlainDecimal(gen.total_cost);
  const upstream = formatPlainDecimal(gen.upstream_inference_cost);
  if (total == null && upstream == null) return null;
  const callerPaid = gen.label === OPENROUTER_CALLER_PAID_LABEL || gen.paid_by === 'caller-to-openrouter';
  return {
    id: gen.id != null ? String(gen.id) : null,
    total_cost: total,
    upstream_inference_cost: upstream,
    currency: 'USD',
    ...(callerPaid ? { label: OPENROUTER_CALLER_PAID_LABEL, paid_by: 'caller-to-openrouter' } : {}),
  };
}

/**
 * Caller identity binding (who paid).
 * 
 * Returns the actual wallet address that sent the USDC payment, the agent's public key
 * if registered, and a hash of the API key used (for attribution without exposure).
 * 
 * IMPORTANT: This MUST return real identities (wallet addresses, pubkeys) or null.
 * Never return symbolic labels like "openai-gateway" — those are not verifiable identities.
 * Use null when the identity is unknown or not settled on-chain.
 * 
 * @param {object} task
 * @returns {{ payer_wallet: string|null, agent_pubkey: string|null, api_key_hash: string|null }}
 */
export function callerBindingOf(task, opts = {}) {
  // Extract actual payer wallet from x402 settlement data or explicit opts.
  // opts.payerWallet is wired from the settlement/payment-binding path in buildReceipt.
  let payerWallet = normalizePayerWallet(opts.payerWallet);
  if (!payerWallet) payerWallet = extractPayerWallet(task);

  // Agent public key from registration (if task was from a registered agent)
  // MUST be a valid address/pubkey — never a symbolic label like "openai-gateway"
  const rawAgentPubkey = task?.meta?.agentPubkey
    || task?.meta?.agent_pubkey
    || task?.intent?.agentPubkey
    || task?.meta?.session?.agent_pubkey
    || opts.agentPubkey
    || null;
  const agentPubkey = (rawAgentPubkey && !isSymbolicLabel(rawAgentPubkey)) ? rawAgentPubkey : null;

  const agentIdRaw = task?.meta?.agentId
    || task?.meta?.agent_id
    || opts.agentId
    || null;
  const agentId = agentIdRaw != null && Number.isFinite(Number(agentIdRaw)) ? Number(agentIdRaw) : null;

  // API key hash for attribution (never the raw key)
  const apiKeyHash = task?.meta?.apiKeyHash
    || task?.meta?.api_key_hash
    || opts.apiKeyHash
    || null;

  return {
    payer_wallet: payerWallet,
    agent_pubkey: agentPubkey,
    agent_id: agentId,
    api_key_hash: apiKeyHash,
  };
}

/**
 * Extract the actual payer wallet address from task settlement data.
 * Returns a valid EVM (0x…) or Solana (base58) address, or null.
 * Never returns symbolic labels.
 *
 * @param {object} task
 * @returns {string|null}
 */
function extractPayerWallet(task) {
  // Priority: explicit sender from x402 settlement > agent wallet > null
  const candidates = [
    task?.meta?.payerAddress,
    task?.meta?.payer_address,
    task?.meta?.payerWallet,
    task?.meta?.payer,
    task?.meta?.senderAddress,
    task?.meta?.sender_address,
    task?.intent?.payerAddress,
    task?.intent?.payerWallet,
    task?.intent?.senderAddress,
    task?.intent?.payer,
    task?.x402?.sender,
    task?.x402?.payer,
    task?.meta?.agentWallet,
    task?.meta?.agent_wallet,
  ];

  for (const candidate of candidates) {
    const normalized = normalizePayerWallet(candidate);
    if (normalized) return normalized;
  }

  return null;
}

/**
 * Normalize a payer wallet from x402 verify/settle (EVM checksum or Solana base58).
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizePayerWallet(value) {
  if (!value || typeof value !== 'string' || isSymbolicLabel(value)) return null;
  if (isValidEvmAddress(value)) {
    try { return getAddress(value); } catch { return null; }
  }
  if (isValidSolanaAddress(value)) return value;
  return null;
}

/** Normalize payee (payTo) — same rules as payer wallet addresses. */
function normalizePayee(value) {
  return normalizePayerWallet(value);
}

/**
 * Settlement asset label for collected USDC rails (e.g. USDC).
 * @param {object} task
 * @returns {string|null}
 */
export function paymentAssetOf(task) {
  const explicit = task?.meta?.paymentAsset
    || task?.meta?.payment_asset
    || task?.meta?.asset
    || task?.x402?.asset
    || null;
  if (explicit && typeof explicit === 'string') return explicit;
  const rail = task?.intent?.paymentRail || 'usdc';
  if (rail === 'usdc' || String(rail).startsWith('solana')) return 'USDC';
  return null;
}

/**
 * Settlement payee (x402 payTo / treasury recipient).
 * @param {object} task
 * @param {{ payTo?: string|null }} [opts]
 * @returns {string|null}
 */
export function payeeOf(task, opts = {}) {
  const candidates = [
    opts.payTo,
    task?.meta?.payTo,
    task?.meta?.pay_to,
    task?.x402?.payTo,
    task?.intent?.payTo,
  ];
  for (const candidate of candidates) {
    const normalized = normalizePayee(candidate);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Check if a string looks like a valid EVM address.
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidEvmAddress(value) {
  if (!value || typeof value !== 'string') return false;
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * Check if a string looks like a valid Solana wallet pubkey (base58, 32–44 chars).
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidSolanaAddress(value) {
  if (!value || typeof value !== 'string') return false;
  if (value.startsWith('0x')) return false;
  if (value.length < 32 || value.length > 44) return false;
  for (const ch of value) {
    if (!BASE58_ALPHABET.includes(ch)) return false;
  }
  return true;
}

/**
 * Check if a value is a symbolic/internal label that must NOT appear in public receipts.
 * These are internal identifiers, vendor names, or gateway labels — never verifiable identities.
 * @param {unknown} value
 * @returns {boolean}
 */
function isSymbolicLabel(value) {
  if (!value || typeof value !== 'string') return false;
  const lower = value.toLowerCase();
  const blocklist = [
    'openai-gateway', 'openai', 'anthropic', 'openrouter', 'together',
    'fireworks', 'groq', 'mistral', 'cohere', 'perplexity', 'deepseek',
    'gateway', 'xfuel-gateway', 'chit402-gateway', 'internal', 'system',
  ];
  return blocklist.some(label => lower === label || lower.includes(label + '-') || lower.startsWith(label));
}

function sidecarUsageTask(task) {
  return task?.meta?.sidecarReceipt === true
    || task?.kind === 'sidecar';
}

function sidecarTokenCount(value) {
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return null;
}

/** Token counts from the served call — never prompts or raw output. */
export function usageOf(task) {
  const u = task?.usage || task?.result?.usage || null;
  if (!u || typeof u !== 'object') return null;
  if (sidecarUsageTask(task)) {
    return {
      prompt_tokens: sidecarTokenCount(
        Object.prototype.hasOwnProperty.call(u, 'prompt_tokens') ? u.prompt_tokens : null,
      ),
      completion_tokens: sidecarTokenCount(
        Object.prototype.hasOwnProperty.call(u, 'completion_tokens') ? u.completion_tokens : null,
      ),
      total_tokens: sidecarTokenCount(
        Object.prototype.hasOwnProperty.call(u, 'total_tokens') ? u.total_tokens : null,
      ),
      source: u.source || u.xfuel_source || null,
    };
  }
  const prompt = Number(u.prompt_tokens);
  const completion = Number(u.completion_tokens);
  const total = Number(u.total_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : null,
    completion_tokens: Number.isFinite(completion) ? completion : null,
    total_tokens: Number.isFinite(total)
      ? total
      : (Number.isFinite(prompt) && Number.isFinite(completion) ? prompt + completion : null),
    source: u.source || u.xfuel_source || null,
  };
}

/**
 * Build the public receipt JSON for a task.
 * @param {object} task     Listener task (from aiListener.activeTasks).
 * @param {object} [opts]   { baseUrl, signingSecret, coSignerSecret, reqHost, apiKeyHash, agentId, agentPubkey, payerWallet, payTo }
 *                          signingSecret enables the Tier-1 signed receipt (HMAC over the payment-bound tuple).
 *                          coSignerSecret adds a second attestor (replaceable signer) so
 *                          treasuries can verify even if XFuel disappears.
 *                          reqHost enables host-aware URL prefix selection (chit- on api.chit402.com).
 *                          apiKeyHash, agentId, agentPubkey, payerWallet enable caller binding for
 *                          entitlement verification (who is entitled to this receipt).
 */
function outputDraft(output, task) {
  const claim = { hash: output.value, kind: output.kind };
  try {
    if (outputDraftThrows) {
      outputDraftThrows = false;
      const err = new Error('served_not_built');
      err.code = 'served_not_built';
      throw err;
    }
    // An issuer root signs a v11 payload. That payload has no served object,
    // and the response then carries no salt.
    if (!issuerRootActive() && servedLegacyEnabled() && servedRecordShape(task?.meta?.served)) {
      claim.served = task.meta.served;
    }
  } catch {
    delete claim.served;
    if (task && typeof task === 'object') {
      task.meta = task.meta || {};
      task.meta.servedFault = true;
    }
  }
  return claim;
}

/** The output claim outputDraft would sign. Test-only. */
export function servedClaimForTests(task) {
  if (!testSwitchesOn()) return null;
  return outputDraft({ value: 'abc', kind: 'sha256_of_output' }, task);
}

export async function buildReceipt(task, { baseUrl = '', signingSecret = null, coSignerSecret = null, viPolicy = null, reqHost = null, apiKeyHash = null, agentId = null, agentPubkey = null, payerWallet = null, payTo = null, persistSignature = false, readOnly = false, skipIssuanceCap = false } = {}) {
  if (agentId != null && task && typeof task === 'object') {
    task.meta = task.meta || {};
    if (task.meta.agentId == null && task.meta.agent_id == null) {
      task.meta.agentId = agentId;
    }
  }
  const outcome = proofOutcomeOf(task);
  // Buyer default is USDC (ADR 0002). Legacy tfuel rail only when explicitly set.
  const paymentRail = task.intent?.paymentRail || 'usdc';
  const paymentRef = task.intent?.paymentRef || null;
  const output = outputHashOf(task);
  const modelCommitment = modelCommitmentOf(task);
  const vi = verifiedInferenceOf(task, viPolicy, {
    modelCommitment: modelCommitment?.commitment || null,
    outputHash: output?.value || null,
  });
  const base = baseUrl ? baseUrl.replace(/\/$/, '') : '';
  const providerCogs = providerCogsOf(task);
  const pricing = task.meta?.pricing || null;
  const usage = usageOf(task);
  const rollingFronted = !!(task.meta?.rolling?.fronted && !paymentRef && paymentRail === 'usdc');
  const fulfillment = fulfillmentEnvelopeOf(task, {
    payerWallet: payerWallet || sessionOf(task)?.payer_wallet || null,
    paymentRef,
    resource: task.meta?.resource || null,
  });

  const prefix = preferredPathPrefix(reqHost);
  const displayTaskId = taskIdWithPreferredPrefix(task.taskId, prefix);
  const createdAt = toUnixSeconds(task.createdAt);
  const updatedAt = toUnixSeconds(task.updatedAt);

  const refund = task?.meta?.refund?.refund_status === 'owed'
    ? {
        refund_status: 'owed',
        amount: task.meta.refund.amount != null
          ? String(task.meta.refund.amount)
          : (task.intent?.amount || null),
        payer: task.meta.refund.payer ?? task.meta?.payerWallet ?? null,
        payment_ref: task.meta.refund.payment_ref || paymentRef || null,
      }
    : null;
  // Broadcast stamps the generation's reported model as the exact row.
  // It is not an alias rewrite, so it never carries requested_model or substituted.
  const broadcastReceipt = paymentRail === 'reported'
    || task?.kind === 'openrouter_broadcast'
    || task?.intent?.type === 'openrouter_broadcast';
  const requestedModel = broadcastReceipt
    ? null
    : (task?.meta?.requestedModel || task?.intent?.requestedModel || null);
  const modelSubstituted = broadcastReceipt
    ? false
    : (task?.meta?.modelSubstituted === true || task?.intent?.modelSubstituted === true);

  const reportedRail = paymentRail === 'reported';
  const inheritedTask = isInheritedSettlementTask(task);
  const chargedAmount = task.intent?.amount || '0';
  const quotedAmount = task.meta?.quotedAmount != null
    ? String(task.meta.quotedAmount)
    : (task.intent?.quotedAmount != null ? String(task.intent.quotedAmount) : null);
  const boundSettled = task.meta?.boundSettledAmount != null
    ? String(task.meta.boundSettledAmount)
    : (task.intent?.boundSettledAmount != null ? String(task.intent.boundSettledAmount) : null);
  const onChainSettlement = !inheritedTask && !reportedRail && paymentRail === 'usdc' && !!paymentRef;
  const accounting = (inheritedTask || reportedRail || paymentRail === 'unmetered')
    ? null
    : internalSettlementAccounting({
      settledAmount: chargedAmount,
      cogs: providerCogs?.actual ?? pricing?.provider_cogs ?? null,
      pricing,
      onChain: onChainSettlement,
    });

  const routeProvider = (() => {
    const fromResult = task.result?.provider || task.result?.routedTo || task.routedTo || null;
    if (task.result?.mock) return fromResult || 'mock';
    if (fromResult) return fromResult;
    if (task.status !== 'completed' && !providerCogs) return null;
    return providerCogs?.provider || task.meta?.provider || null;
  })();

  const routeModel = task.meta?.openrouter?.served_model
    || task.result?.model
    || task.intent?.model
    || task.intent?.modelId
    || null;

  const openrouter = openRouterPublicBlock({
    task, providerCogs, usage, routeModel, routeProvider,
  });

  // Full draft used for signing — signed fields are stripped from the public JSON envelope.
  const draft = {
    schema: 'xfuel.receipt.v4',
    task_id: task.taskId,
    request: task.request || task.meta?.request || null,
    status: task.status,
    proof_outcome: outcome,
    verify_url: buildVerifyUrl(base, task.taskId, { reqHost }),
    created_at: createdAt,
    updated_at: updatedAt,
    route: {
      message_type: task.intent?.type || null,
      model: routeModel,
      ...routeRequestedFields(requestedModel, modelSubstituted),
      model_commitment: modelCommitment,
      provider: routeProvider,
      // Unsigned presentation field. A collected payment reports the settlement
      // network (same prefix as payment.ref / payment_meta.network) so a Solana
      // receipt is not labelled chain_id "base". The JWS does not cover chain_id
      // and payment.ref stays "<network>:<tx>".
      chain_id: reportedRail ? null : (networkFromPaymentRef(paymentRef) || task.meta?.chain || task.intent?.chainId || null),
    },
    payment: inheritedTask
      ? {
          rail: paymentRail,
          ref: null,
          network: null,
          explorer_url: null,
          asset: null,
          payee: null,
          gross_amount: null,
          settled_amount: null,
          accounting: null,
          tier2_proof: null,
          floor_applied: null,
          basis: null,
          collected: false,
          collects_on: 'this_request',
        }
      : {
          rail: paymentRail,
          ref: paymentRef,
          network: reportedRail ? null : networkFromPaymentRef(paymentRef),
          explorer_url: reportedRail ? null : explorerUrlForRef(paymentRef),
          asset: paymentRef ? paymentAssetOf(task) : null,
          payee: reportedRail ? null : (paymentRef ? payeeOf(task, { payTo }) : null),
          gross_amount: chargedAmount,
          settled_amount: onChainSettlement ? String(chargedAmount) : null,
          quoted_amount: quotedAmount,
          bound_settled: boundSettled,
          accounting,
          tier2_proof: pricing?.tier2_proof && pricing.tier2_proof !== '0' ? String(pricing.tier2_proof) : null,
          floor_applied: pricing?.floor_applied ?? (accounting
            ? accounting.internal_breakdown.receipt_floor_amount !== '0'
            : null),
          basis: pricing?.basis ?? null,
          collected: reportedRail ? false : (!!paymentRef && !refund),
          collects_on: reportedRail ? 'reported' : (rollingFronted ? 'next_request' : 'this_request'),
        },
    provider_cogs: providerCogs,
    usage,
    openrouter,
    proof: proofScopeOf(task, vi, outcome),
    verified_inference: vi,
    binding: verifyBinding(task),
    privacy: privacyOf(task),
    lineage: lineageOf(task),
    handoff: handoffOf(task),
    output: output ? outputDraft(output, task) : null,
    fulfillment,
    caller_binding: callerBindingOf(task, {
      apiKeyHash,
      agentId,
      agentPubkey: agentPubkey || sessionOf(task)?.agent_pubkey || null,
      payerWallet: payerWallet || sessionOf(task)?.payer_wallet || null,
      payTo,
    }),
    session: sessionOf(task),
    refund,
    parent_receipt_id: task.parentReceiptId || task.meta?.parentReceiptId || task.meta?.parent_receipt_id || null,
    kind: task.kind || task.meta?.kind || (task.parentReceiptId || task.meta?.parentReceiptId ? RECEIPT_KIND_SESSION_HANDOFF : null),
    action: task.action || task.meta?.action || ((task.kind || task.meta?.kind) === RECEIPT_KIND_SESSION_HANDOFF || task.parentReceiptId ? SESSION_ACT_ACTIONS.HANDOFF : null),
    settlement: task.meta?.settlement || ((task.parentReceiptId || task.meta?.parentReceiptId)
      ? { kind: SETTLEMENT_KIND_INHERITED, parent_receipt_id: task.parentReceiptId || task.meta?.parentReceiptId || task.meta?.parent_receipt_id }
      : null),
    target_agent: task.meta?.targetAgent || task.meta?.target_agent || task.targetAgent || null,
    session_act: task.meta?.sessionAct || task.meta?.session_act || task.sessionAct || null,
    issuance_commitment: task.meta?.issuanceCommitment || null,
    dispute_window: task.meta?.disputeWindow || null,
    links: base
      ? {
          self: `${base}/receipt/${displayTaskId}`,
          json: `${base}/receipt/${displayTaskId}?format=json`,
          status: `${base}/task-status?task_id=${task.taskId}`,
          proof: `${base}/prove-result?task_id=${task.taskId}`,
        }
      : {
          self: `/receipt/${displayTaskId}`,
          json: `/receipt/${displayTaskId}?format=json`,
          status: `/task-status?task_id=${task.taskId}`,
          proof: `/prove-result?task_id=${task.taskId}`,
        },
  };
  Object.defineProperty(draft, '_v11Task', { value: task, enumerable: false });

  const jwks_uri = buildJwksUri(base);
  // Session/parent fields are frozen on the first JWS for this task_id.
  // Payment/route may still re-sign (rolling settlement attaches the ref later).
  // Late session assign is a child receipt — never mutate genesis session claims.
  // A paid null claim_id stays cached until a book seat exists. Session
  // changes do not rewrite it. A legacy JWS that omits claim_id is not rewritten.
  let coveringHead = null;
  // A stored JWS is reused. Assigning a new one (first seal, or a settlement
  // update the cache does not already cover) must hit disk immediately when
  // this task is a rehydrated snapshot: flushAll only walks the hot map.
  const v13Receipt = task?.meta?.receiptTrack === 'v13';
  const settleAuthNonce = receiptAuthNonceOf(task, {
    paymentRef,
    inheritedTask,
    reportedRail,
    v13Receipt,
  });
  if (settleAuthNonce && draft.payment && typeof draft.payment === 'object') {
    draft.payment.auth_nonce = settleAuthNonce;
  }
  const rememberIssuerSignature = (signature) => {
    if (v13Receipt) return;
    if (!persistSignature || !task || typeof task !== 'object' || !signature?.jws) return;
    // A read may seal the first JWS. It must not replace one that is already stored.
    if (readOnly && (task.issuerSignature?.jws || task.issuer_signature?.jws)) return;
    task.issuerSignature = signature;
    if (typeof task.persistSignatureSnapshot === 'function') {
      task.persistSignatureSnapshot();
    }
  };

  let issuer_signature = task.issuerSignature || task.issuer_signature || null;
  // ES256 is non-deterministic. A read that signs again publishes a second
  // valid signature, and a tree-head restamp changes the preimage under it.
  // GET returns the stored bytes. The first seal still runs when nothing is stored.
  const storedJws = typeof issuer_signature?.jws === 'string' ? issuer_signature.jws : '';
  const keepStoredSignature = readOnly && storedJws.length > 0;
  const immutableStored = !!(issuer_signature?.jws && storedJwsImmutable({ issuer_signature, task_id: draft.task_id }));
  // Same idempotency key with a different request must not reuse this JWS.
  // A restart has no salt: do not recompute the digest and do not conflict.
  let receiptRequest = null;
  if (draft.request && !(immutableStored && !saltRecoverable(draft.request))) {
    receiptRequest = clientRequestBinding(draft);
  }
  if (receiptRequest && issuer_signature?.jws) {
    const cachedDigest = decodeReceiptClaims({ issuer_signature })?.request_digest || null;
    if (cachedDigest && cachedDigest !== receiptRequest.request_digest) {
      const err = new Error('idempotency key was already used for a different request');
      err.code = 'idempotency_conflict';
      throw err;
    }
  }
  if (issuer_signature?.jws && !keepStoredSignature) {
    const cachedClaims = decodeReceiptClaims({ issuer_signature });
    if (cachedClaims?.v === 11) {
      if (cachedClaims.receipt_id && cachedClaims.receipt_id !== draft.task_id) issuer_signature = null;
    } else if (cachedClaims?.task_id && cachedClaims.task_id !== draft.task_id) {
      issuer_signature = null;
    } else if (cachedClaims && !sessionClaimsFrozen(cachedClaims, draft) && !immutableStored) {
      issuer_signature = null;
    } else if (cachedClaims && coveringHeadStale(cachedClaims, draft.task_id)) {
      // A stored JWS is not replaced when it is immutable (v11, or the issuer
      // root is on). The later root is an unsigned sidecar. Flag-off v10 may
      // still reseal tree_head_hash inside the same claim set. Do not drop
      // the JWS and call signReceiptEcdsa: that would issue a new payload.
      const before = issuer_signature.jws;
      const refreshed = await stampCoveringTreeHead({
        task_id: draft.task_id,
        issuer_signature,
      });
      issuer_signature = refreshed.issuer_signature;
      if (storedJwsImmutable({ issuer_signature, task_id: draft.task_id }) && issuer_signature.jws !== before) {
        issuer_signature.jws = before;
      }
      coveringHead = refreshed.covering_head || null;
      if (coveringHead && task && typeof task === 'object') task.coveringHead = coveringHead;
      rememberIssuerSignature(issuer_signature);
    }
  }
  if (v13Receipt) {
    return {
      schema: draft.schema,
      task_id: draft.task_id,
      status: draft.status,
      proof_outcome: 'pending',
      verify_url: draft.verify_url,
      issuer_signature: null,
    };
  }
  if (task?.meta?.sidecarReceipt === true) {
    draft.reported = task.meta.sidecarReported || null;
    draft.evidence = task.meta.sidecarEvidence || 'sidecar_reported';
    draft.source = task.meta.sidecarSource || 'sidecar';
    draft.verification = Object.prototype.hasOwnProperty.call(task.meta, 'sidecarVerification')
      ? task.meta.sidecarVerification
      : null;
    draft.verify_url = null;
    if (draft.payment && typeof draft.payment === 'object') {
      draft.payment.collected = false;
      draft.payment.gross_amount = '0';
      draft.payment.net_amount = '0';
      draft.payment.fee_amount = '0';
    }
  }
  if (!keepStoredSignature && !issuer_signature?.jws) {
    try {
      issuer_signature = await signReceiptEcdsa(draft, { baseUrl: base, iat: createdAt, skipIssuanceCap });
      rememberIssuerSignature(issuer_signature);
    } catch (err) {
      if (err?.code === 'sidecar_v11_unsupported') throw err;
      if (err?.code !== 'payment_unbound') throw err;
      return {
        schema: draft.schema,
        task_id: draft.task_id,
        status: draft.status,
        proof_outcome: 'pending',
        verify_url: draft.verify_url,
        issuer_signature: null,
      };
    }
  }
  if (keepStoredSignature) {
    const kept = task.issuerSignature || task.issuer_signature || issuer_signature;
    issuer_signature = { ...kept, jws: storedJws };
  }
  const hmacRaw = signingSecret
    ? signReceiptPayload(draft, signingSecret, { role: 'attestor' })
    : null;
  const coRaw = coSignerSecret
    ? signReceiptPayload(draft, coSignerSecret, { role: 'co_attestor' })
    : null;

  // Slim envelope: signed payment/route/output/caller fields live only in issuer_signature.jws.
  // Inactive extension blocks are omitted entirely (not null).
  const envelope = {
    schema: draft.schema,
    task_id: draft.task_id,
    status: draft.status,
    proof_outcome: draft.proof_outcome,
    verify_url: draft.verify_url,
    created_at: draft.created_at,
    updated_at: draft.updated_at,
    verification: {
      source_of_truth: 'issuer_signature.jws',
      jwks_uri,
      issuer_jwk_pin: issuer_signature.kid,
      offline_key_source: 'issuer_signature.issuer_jwk',
    },
    ...(receiptRequest ? {
      request_digest: receiptRequest.request_digest,
      request_preimage: receiptRequest.request_preimage,
    } : {}),
    route_meta: {
      message_type: draft.route.message_type,
      chain_id: draft.route.chain_id,
      model_commitment: draft.route.model_commitment,
      ...(draft.route.requested ? {
        requested_model: draft.route.requested,
        substituted: draft.route.substituted === true,
      } : {}),
    },
    payment_meta: {
      network: draft.payment.network,
      explorer_url: draft.payment.explorer_url,
      tier2_proof: draft.payment.tier2_proof,
      floor_applied: draft.payment.floor_applied,
      basis: draft.payment.basis,
      collected: draft.payment.collected,
      collects_on: draft.payment.collects_on,
    },
    proof: draft.proof,
    links: draft.links,
    issuer_signature,
    ...(coveringHead ? { covering_head: coveringHead } : {}),
  };

  if (task.meta?.refund?.status === 'refund_owed') {
    envelope.refund = {
      status: 'refund_owed',
      reason: task.meta.refund.reason || 'upstream_failed',
    };
  }
  if (draft.provider_cogs) envelope.provider_cogs = draft.provider_cogs;
  if (draft.usage) envelope.usage = draft.usage;
  if (draft.openrouter) envelope.openrouter = draft.openrouter;
  // Book settlement is unsigned display. Payment and route stay in the JWS
  // on this envelope; GET ?format=json copies them via storedReceiptJson.
  const book = task.meta?.bookView;
  if (book && typeof book === 'object') {
    envelope.settlement_status = book.settlement_status || null;
    envelope.idempotent_replay = book.idempotent_replay === true;
    envelope.replay_of = book.replay_of || null;
    if (book.usage_settled && typeof book.usage_settled === 'object') {
      envelope.usage_settled = {
        agent_id: book.usage_settled.agent_id ?? null,
        hub: book.usage_settled.hub ?? null,
        model: book.usage_settled.model ?? null,
        amount: book.usage_settled.amount != null ? String(book.usage_settled.amount) : null,
        settlement_status: book.usage_settled.settlement_status || book.settlement_status || null,
        idempotent_replay: book.usage_settled.idempotent_replay === true,
        replay_of: book.usage_settled.replay_of || null,
      };
    }
  }
  if (draft.verified_inference) envelope.verified_inference = draft.verified_inference;
  if (draft.binding) envelope.binding = draft.binding;
  if (draft.privacy) envelope.privacy = draft.privacy;
  if (draft.lineage) envelope.lineage = draft.lineage;
  if (draft.handoff) envelope.handoff = draft.handoff;
  if (draft.output) envelope.output = { kind: draft.output.kind };
  if (draft.fulfillment) envelope.fulfillment = draft.fulfillment;
  if (draft.issuance_commitment) envelope.issuance_commitment = draft.issuance_commitment;
  if (draft.dispute_window) envelope.dispute_window = draft.dispute_window;
  if (draft.refund) envelope.refund = { ...(envelope.refund || {}), ...draft.refund };
  const sessionPointer = outerSessionPointer(draft.session, base);
  if (sessionPointer) {
    envelope.delegation_hash = sessionPointer.delegation_hash;
    envelope.links = { ...envelope.links, session_status: sessionPointer.status_uri };
  }
  if (draft.parent_receipt_id) envelope.parent_receipt_id = draft.parent_receipt_id;
  if (draft.kind === RECEIPT_KIND_SESSION_HANDOFF) envelope.kind = RECEIPT_KIND_SESSION_HANDOFF;
  if (draft.kind === RECEIPT_KIND_SESSION_HANDOFF && isInheritedSettlement(draft) && envelope.provider_cogs) {
    delete envelope.provider_cogs;
  }
  if (hmacRaw) envelope.hmac_attestation = publicHmacAttestation(hmacRaw);
  if (coRaw) envelope.co_attestation = publicHmacAttestation(coRaw);
  const signedClaims = decodeReceiptClaims({ issuer_signature });
  if (signedClaims && Object.prototype.hasOwnProperty.call(signedClaims, 'claim_id')) {
    envelope.claim_id = signedClaims.claim_id ?? null;
  }
  // Display copies of the v9 head binding. Verifiers read the JWS, not these.
  if (signedClaims && Object.prototype.hasOwnProperty.call(signedClaims, 'tree_head_hash')) {
    envelope.tree_head_hash = signedClaims.tree_head_hash ?? null;
  }
  if (signedClaims && Object.prototype.hasOwnProperty.call(signedClaims, 'tolerance')) {
    envelope.tolerance = signedClaims.tolerance ?? null;
  }

  // Salt stays off the envelope. The response header is the principal's copy.
  bindRequestSalt(envelope, draft.request);
  const v11Claims = issuer_signature?._v11Claims || null;
  const decodedV11 = v11Claims || (decodeReceiptClaims({ issuer_signature })?.v === 11
    ? decodeReceiptClaims({ issuer_signature })
    : null);
  if (decodedV11) {
    return publicV11Receipt({
      claims: decodedV11,
      jws: issuer_signature.jws,
      kid: issuer_signature.kid,
      verifyUrl: draft.verify_url,
      canonicalPreimage: issuer_signature.canonical_preimage || null,
      payloadHash: issuer_signature.payload_hash || null,
    });
  }
  return envelope;
}

// ─── HTML rendering ──────────────────────────────────────────────────────────

function esc(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortHash(h, head = 10, tail = 8) {
  if (!h || typeof h !== 'string') return '—';
  if (h.length <= head + tail + 1) return h;
  return `${h.slice(0, head)}…${h.slice(-tail)}`;
}

function row(label, valueHtml) {
  return `<div class="row"><span class="k">${esc(label)}</span><span class="v">${valueHtml}</span></div>`;
}

/** v8 margin/floor/COGS are inside the settled amount, not a second on-chain fee. */
function internalAccountingRows(p) {
  const b = p?.accounting?.internal_breakdown;
  if (!b || p?.rail === 'unmetered') return '';
  const tier2 = b.tier2_proof_amount && b.tier2_proof_amount !== '0'
    ? row('Tier-2 proof (inside settled)', usdcCell(b.tier2_proof_amount))
    : '';
  return [
    row('Route margin', `${usdcCell(b.route_margin_amount)} <span class="muted">(${esc(b.route_margin_bps)} bps · inside settled amount, not an on-chain deduction)</span>`),
    row('Receipt floor', `${usdcCell(b.receipt_floor_amount)} <span class="muted">inside settled amount</span>`),
    row('Provider COGS', `${usdcCell(b.provider_cogs_amount)} <span class="muted">inside settled amount</span>`),
    tier2,
  ].join('');
}

/**
 * Rewrite the internal `xfuel-` prefix to `chit-` for human-readable display.
 * The underlying id and URL path remain unchanged; this is display-only.
 */
function displayTaskId(taskId) {
  if (!taskId || typeof taskId !== 'string') return taskId || '';
  return taskId.startsWith('xfuel-') ? 'chit-' + taskId.slice(6) : taskId;
}

/** Wire-compat auto-route ids that must not appear in public receipt chrome. */
export function isAutoRouteAlias(model) {
  if (model == null || model === '') return false;
  const lower = String(model).trim().toLowerCase();
  return (
    lower === 'xfuel/auto'
    || lower === 'chit/auto'
    || lower === 'auto'
    || lower === 'xfuel-auto'
    || lower === 'chit-auto'
    || lower === 'default'
  );
}

/**
 * Human-facing model label for receipt HTML (signed JSON keeps wire ids).
 * Served hub models pass through; unresolved auto aliases become `chit/auto`.
 */
export function displayRouteModel(model) {
  if (model == null || model === '') return model;
  if (isAutoRouteAlias(model)) return 'chit/auto';
  return String(model);
}

/** Human-facing provider label for receipt HTML (no internal gateway names). */
export function displayRouteProvider(provider) {
  if (provider == null || provider === '') return provider;
  const s = String(provider);
  // Hub id on the route is the provider that served. The same string is blocked
  // as a payer identity (isSymbolicLabel) and must still show on the receipt.
  if (s.toLowerCase() === 'openrouter') return 'openrouter';
  if (isSymbolicLabel(s)) return null;
  const lower = s.toLowerCase();
  if (lower === 'xfuel' || lower === 'xfuel-gateway') return null;
  return s;
}

/** USDC 6dp integer string → partner-readable dollars. Tiny COGS keeps extra decimals. */
function formatUsdc(units) {
  if (units == null || units === '') return null;
  const n = Number(units);
  if (!Number.isFinite(n)) return String(units);
  const usd = n / 1e6;
  if (usd === 0) return '$0';
  if (Math.abs(usd) >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
}

function usdcCell(units) {
  const pretty = formatUsdc(units);
  if (pretty == null) return '<span class="muted">—</span>';
  return `${esc(pretty)} <span class="muted">${esc(units)}</span>`;
}

export const UNSIGNED_DETAILS_NOTE = "Some details aren't part of the signed receipt and aren't shown.";

const LOG_STATE_LABEL = {
  checked: 'checked',
  couldnt_check: "couldn't check",
  failed: 'failed',
  issuer_record: 'matches issuer record, not checked on-chain',
};

function logStateBadge(partName, p) {
  const st = p?.state || 'couldnt_check';
  const cls = st === LOG_CHECKED ? 'ok' : (st === LOG_FAILED ? 'bad' : 'pending');
  return `<span class="badge ${cls}" data-log-part="${partName}" data-log-state="${st}">${LOG_STATE_LABEL[st] || "couldn't check"}</span>`
    + (st === LOG_CHECKED || st === 'issuer_record' ? '' : ` <span class="muted"><code>${escHtml(p?.reason || 'not_checked')}</code></span>`);
}

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Outside witness, as this page checked it. Never shows a value it did not check. */
function renderLogCheckSection(log) {
  const inc = log?.inclusion;
  const head = log?.head;
  const anc = log?.anchor;
  const r = (k, v) => `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`;
  return `<section class="card">
      <h2>Outside witness <span class="scope">checked by this page</span></h2>
      ${r('Tree head', logStateBadge('head', head))}
      ${head?.state === LOG_CHECKED ? r('Root', `<code>${escHtml(head.root)}</code> <span class="muted">size ${escHtml(head.tree_size)}</span>`) : ''}
      ${r('Inclusion', logStateBadge('inclusion', inc))}
      ${inc?.state === LOG_CHECKED ? r('Leaf', `<code>${escHtml(inc.leaf_index)}</code> of <code>${escHtml(inc.tree_size)}</code>`) : ''}
      ${r('Anchor', logStateBadge('anchor', anc))}
      ${anc?.state === 'issuer_record' ? r('Anchor tx', `<span class="muted">Base, named by the signed head</span> <code>${escHtml(anc.tx)}</code>`) : ''}
      <p class="muted" style="margin:8px 0 0;font-size:12px">The leaf is rebuilt from the signed task id and checked against an issuer-signed tree head. The anchor is not checked on-chain here; it can only match the issuer's own record. It does not prove the payment.</p>
    </section>`;
}

const OUTCOME_LABEL = { verified: 'Verified', invalid: 'Invalid', couldnt_check: "Couldn't check" };

function outcomeBadge(outcome) {
  const cls = outcome === 'verified' ? 'ok' : (outcome === 'invalid' ? 'bad' : 'pending');
  return `<span class="badge ${cls}" data-outcome="${outcome}">${OUTCOME_LABEL[outcome] || "Couldn't check"}</span>`;
}

function badge(outcome, bindingMatches) {
  if (outcome === 'valid') {
    const bind = bindingMatches === false ? ' · binding mismatch' : bindingMatches ? ' · binding verified' : '';
    return `<span class="badge ok">Proven${esc(bind)}</span>`;
  }
  if (outcome === 'pending') return '<span class="badge pending">Proof pending</span>';
  if (outcome === 'not_applicable') return '<span class="badge ok">Signed</span>';
  if (outcome === 'regenerable') return '<span class="badge pending">Signed</span>';
  return '<span class="badge bad">Invalid</span>';
}

function settlementNetworkLabel(paymentRef) {
  const network = networkFromPaymentRef(paymentRef);
  if (network === 'solana') return 'Solana';
  if (network === 'solana-devnet') return 'Solana Devnet';
  if (network === 'base') return 'Base';
  if (network === 'base-sepolia') return 'Base Sepolia';
  return 'Base';
}

function bindingCopy(view) {
  const p = view.payment;
  const payerWallet = view.caller_binding?.payer_wallet ?? null;
  if (payerWallet) {
    const chain = settlementNetworkLabel(p?.ref);
    return `Payer wallet ${payerWallet} is bound in the issuer-signed receipt (caller_binding.payer_wallet). Buyer settlement is USDC on ${chain}.`;
  }
  if (p?.rail === 'unmetered') {
    return 'Nothing settled — this was the free path. The receipt attests which model and provider ran, not a dollar.';
  }
  if (p?.collects_on === 'next_request' || (p?.rail === 'usdc' && !p?.ref && p?.collected === false)) {
    return 'No payment to bind yet. Rolling settlement collects this call’s measured bill on the next request; the settlement ref and explorer link appear on the receipt that pays it.';
  }
  if (p?.rail === 'tfuel') {
    return 'No x402 payment binding on this task (legacy TFUEL rail).';
  }
  return 'Payment binding was not recorded on this task. Buyer settlement is still USDC on Base.';
}

function isForeignIngestReceipt(receipt) {
  return !!(
    receipt
    && (
      receipt.evidence === 'foreign_ingest'
      || receipt.foreign_x402 === true
      || receipt.source === 'foreign_ingest'
    )
  );
}

function formatUsdEstimateLabel(estimate) {
  if (estimate == null || estimate === '') return null;
  if (typeof estimate === 'string' || typeof estimate === 'number') {
    const text = String(estimate);
    return text.startsWith('$') ? text : `$${text}`;
  }
  if (estimate.available === false) return null;
  if (estimate.amount_usd == null || estimate.amount_usd === '') return null;
  const text = String(estimate.amount_usd);
  return text.startsWith('$') ? text : `$${text}`;
}

function openRouterVerified(receipt) {
  return receipt?.verified_with === OPENROUTER_VERIFIED_WITH;
}

function openRouterStatusBadge(receipt) {
  if (openRouterVerified(receipt)) {
    return `<span class="badge ok">${esc(VERIFIED_OPENROUTER_BADGE)}</span>`;
  }
  return `<span class="badge pending">${esc(REPORTED_BADGE)}</span>`;
}

function reportedOpenRouterSection(receipt, view) {
  const p = view.payment || {};
  const reported = receipt.reported && typeof receipt.reported === 'object' ? receipt.reported : {};
  const stamp = receipt.stamp && typeof receipt.stamp === 'object' ? receipt.stamp : {};
  const verified = openRouterVerified(receipt);
  const usd = (label, value) => (value != null && value !== ''
    ? row(label, `$${esc(value)} <span class="muted">USD reported</span>`)
    : '');
  const provider = reported.provider_name || reported.provider_slug || view.route?.provider || null;
  const generation = reported.generation_id || null;
  const mismatchFields = receipt.verification?.status === 'mismatch' && Array.isArray(receipt.verification.fields)
    ? receipt.verification.fields.map((field) => String(field)).join(', ')
    : '';
  const stampFee = stamp.fee_usd != null && stamp.fee_usd !== '' ? `$${stamp.fee_usd}` : formatUsdc(stamp.fee_units);
  const stampHtml = stampFee && typeof stamp.waived === 'boolean'
    ? `${esc(stampFee)} <span class="muted">USDC recorded</span> <span class="badge pending">${stamp.waived ? 'pilot, not charged' : 'not charged'}</span>`
    : null;
  const note = receipt.attestation_note || (verified ? VERIFIED_OPENROUTER_NOTE : REPORTED_ATTESTATION_NOTE);
  return `<section class="card">
      <h2>Reported spend <span class="scope">${verified
        ? 'checked with OpenRouter, not a Chit settlement'
        : 'unverified book-holder report, not a Chit settlement'}</span></h2>
      ${row('Rail', '<span class="badge pending">REPORTED</span>')}
      ${row('Status', openRouterStatusBadge(receipt))}
      ${mismatchFields ? row('Verification', `<span class="badge bad">mismatch</span> ${esc(mismatchFields)}`) : ''}
      ${generation ? row('Generation', `<code>${esc(generation)}</code>`) : ''}
      ${p.ref ? row('Reference', `<code>${esc(p.ref)}</code>`) : ''}
      ${usd('Input cost', reported.input_cost_usd)}
      ${usd('Output cost', reported.output_cost_usd)}
      ${usd('Total cost', reported.total_cost_usd)}
      ${row('Model', esc(view.route?.model || '—'))}
      ${provider ? row('Provider', esc(provider)) : ''}
      ${stampHtml ? row('Stamp fee', stampHtml) : ''}
      <p class="muted" style="margin:8px 0 0;font-size:12px">${esc(note)}</p>
    </section>`;
}

/** Signed raw Nano amount (10^30 raw per XNO) as a plain decimal, or null. */
function xnoFromRaw(raw) {
  if (raw == null || !/^[0-9]+$/.test(String(raw))) return null;
  const s = String(raw).replace(/^0+(?=\d)/, '').padStart(31, '0');
  const int = s.slice(0, -30).replace(/^0+(?=\d)/, '');
  const frac = s.slice(-30).replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

function foreignIngestPaymentSection(receipt, view) {
  const p = view.payment || {};
  const rail = String(p.rail || '').toLowerCase();
  // p comes from displayReceiptView: rail, ref and network are signed or null.
  const isNano = rail === 'nano' || p.network === 'nano';
  // Asset label is shown only as signed; no hard-coded default.
  const asset = signedAssetLabel(p.asset, p.network);
  const network = p.network || '';
  const railLabel = isNano
    ? (asset === 'unsigned' ? 'Nano (asset not signed)' : `Nano / ${asset}`)
    : (asset === 'unsigned'
      ? (network ? `${network} (asset not signed)` : 'asset not signed')
      : (network ? `${network} / ${asset}` : asset));
  const amountHtml = isNano
    ? `${esc(xnoFromRaw(p.gross_amount) ?? 'unsigned')} <span class="muted">XNO</span>`
    : usdcCell(p.gross_amount);
  const usd = formatUsdEstimateLabel(p.usd_estimate);
  const sender = p.payer ?? null;
  const recipient = p.payee ?? null;
  const explorer = safeExplorerUrl(null, p.ref);
  // The foreign stamp fee is not shown on the page.

  return `<section class="card">
      <h2>Foreign payment <span class="scope">recorded, not executed here</span></h2>
      ${row('Rail', `<span class="badge ok">${esc(railLabel)}</span>`)}
      ${row('Amount', amountHtml)}
      ${usd != null ? row('USD estimate', `${esc(usd)} <span class="muted">estimate</span>`) : ''}
      ${sender ? row('Sender', `<code>${esc(sender)}</code>`) : ''}
      ${recipient ? row('Recipient', `<code>${esc(recipient)}</code>`) : ''}
      ${p.ref ? row('Payment ref', `<code>${esc(p.ref)}</code>`) : ''}
      ${explorer ? row('Explorer', `<a href="${esc(explorer)}" target="_blank" rel="noopener">${esc(explorer)} ↗</a>`) : ''}
      <p class="muted" style="margin:8px 0 0;font-size:12px">${esc(receipt.attestation_note || 'Chit402 verified and recorded this payment. It did not execute the spend.')}</p>
    </section>`;
}

function proofWhyMissing(receipt) {
  const pr = receipt.proof;
  if (pr?.has_proof) return '';
  const cogs = formatUsdc(receipt.provider_cogs?.actual);
  const bits = [
    settlementProofEnabled()
      ? `On-chain SP1 proofs are opt-in ($${(Number(tier2ProofUnits()) / 1_000_000).toFixed(2)}) or automatic above $2.00 of provider cost.`
      : 'The on-chain settlement proof add-on is coming soon.',
    cogs ? `This call cost ${cogs} to serve.` : null,
    'The signed receipt above does not depend on the prover.',
  ].filter(Boolean);
  return bits.join(' ');
}

/**
 * Production api.chit402.com issuer kid (RFC 7638 thumbprint).
 * An embedded `issuer_jwk` is a trust root for HTML only when its thumbprint
 * equals this kid or the process's published JWKS kid — not merely because
 * the receipt carries a key.
 */
const PRODUCTION_TRUSTED_ISSUER_KID = 'IvFpmC-vPhkY_v0vidsrWVT9uzlE5XWKZgAEOeJTq1Q';

function trustedHtmlIssuerKids() {
  const kids = new Set([PRODUCTION_TRUSTED_ISSUER_KID]);
  try {
    const kid = getIssuerKid();
    if (kid) kids.add(kid);
  } catch {
    // Published key unavailable; the production pin still applies.
  }
  return kids;
}

/**
 * True only when the embedded key's RFC 7638 thumbprint is a pinned kid.
 * Presence of `issuer_jwk` is not itself a pin.
 */
export function embeddedIssuerKeyIsPinned(receipt) {
  const jwk = resolvePinnedIssuerJwk(receipt);
  if (!jwk?.x || !jwk?.y || !jwk?.kty || !jwk?.crv) return false;
  try {
    return trustedHtmlIssuerKids().has(computeJwkThumbprint(jwk));
  } catch {
    return false;
  }
}

function htmlTaskIdMatches(receipt, payload) {
  return payload?.task_id === mergeReceiptView(receipt).task_id;
}

/**
 * Server-side verification of the issuer signature for honest HTML display.
 * Trust order: the process JWKS (matched by kid), then an embedded key whose
 * thumbprint is pinned. An embedded key that merely verifies the bytes is
 * `key untrusted`. Never throws.
 */
/** v9 payloads must carry the head pair, and the outer copy must match. */
function headBindingRefusal(receipt, payload) {
  const verdict = headBindingVerdict(payload);
  if (verdict === 'missing') return 'head_binding_missing';
  if (verdict === 'ok' && outerHeadDisagrees(receipt, payload)) return 'head_binding_mismatch';
  return null;
}

/** claim_id-era payloads with a tx and no seat fail. A missing key is legacy. */
function claimIdRefusal(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(payload, 'claim_id')) return null;
  const ref = payload.payment?.ref;
  if (ref == null || ref === '') return null;
  if (payload.claim_id == null || payload.claim_id === '') return 'claim_id_missing';
  return null;
}

export function verifyIssuerForHtml(receipt) {
  const sig = receipt?.issuer_signature;
  const pinned = embeddedIssuerKeyIsPinned(receipt);
  if (sig?.jws) {
    const refused = receiptSlotRefusal(sig.jws) || receiptClaimsRefusal(rawJwsClaims(sig.jws));
    if (refused) return { verified: false, reason: refused, pinned: false };
  }
  if (!sig || !sig.jws || sig.alg !== 'ES256') {
    return { verified: false, reason: 'no_issuer_signature', pinned };
  }
  try {
    const jwksResult = verifyJwsWithJwks(sig.jws, getJwks());
    if (jwksResult.valid) {
      if (!htmlTaskIdMatches(receipt, jwksResult.payload)) {
        return { verified: false, reason: 'task_id_mismatch', pinned, trust: 'jwks' };
      }
      const refused = claimIdRefusal(jwksResult.payload);
      if (refused) return { verified: false, reason: refused, pinned, trust: 'jwks' };
      const unbound = headBindingRefusal(receipt, jwksResult.payload);
      if (unbound) return { verified: false, reason: unbound, pinned, trust: 'jwks' };
      return { verified: true, reason: 'verified', pinned, trust: 'jwks' };
    }

    if (pinned) {
      const jwk = resolvePinnedIssuerJwk(receipt);
      const pinResult = verifyJws(sig.jws, jwk);
      if (!pinResult.valid) {
        return { verified: false, reason: pinResult.reason || 'signature_invalid', pinned: true };
      }
      if (!htmlTaskIdMatches(receipt, pinResult.payload)) {
        return { verified: false, reason: 'task_id_mismatch', pinned: true, trust: 'pinned_kid' };
      }
      const refused = claimIdRefusal(pinResult.payload);
      if (refused) return { verified: false, reason: refused, pinned: true, trust: 'pinned_kid' };
      const unbound = headBindingRefusal(receipt, pinResult.payload);
      if (unbound) return { verified: false, reason: unbound, pinned: true, trust: 'pinned_kid' };
      return { verified: true, reason: 'verified', pinned: true, trust: 'pinned_kid' };
    }

    const embedded = resolvePinnedIssuerJwk(receipt);
    if (embedded && verifyJws(sig.jws, embedded).valid) {
      return { verified: false, reason: 'key untrusted', pinned: false };
    }
    return {
      verified: false,
      reason: jwksResult.reason === 'signature_invalid' ? 'signature_invalid' : 'key untrusted',
      pinned: false,
    };
  } catch {
    return { verified: false, reason: 'verification_error', pinned: false };
  }
}

/** Render a clean, standalone, shareable HTML receipt page. */
export function renderReceiptHtml(receipt, opts = {}) {
  if (isV11Document(receipt)) return renderV11ReceiptHtml(receipt);
  // Render only what the issuer signed; outer holder fields never reach the page.
  // Inclusion, tree head and anchor are shown only as this page checks them.
  const served = redactPublicReceipt(receipt);
  receipt = signedReceiptProjection(served);
  const logCheck = checkReceiptLog(served, decodeReceiptClaims(receipt), { extraKeys: [PRODUCTION_ISSUER_PUBLIC_JWK], ...opts });
  const view = displayReceiptView(receipt);
  const p = view.payment || {};
  const pr = view.proof || {};
  const route = view.route || {};
  const refund = receipt.refund || null;
  const b = view.binding;
  const foreign = isForeignIngestReceipt(receipt);
  const reported = view.payment?.rail === 'reported' || receipt.source === 'openrouter_broadcast';
  const og = buildReceiptOgMeta(receipt, view);
  const title = og.title;
  const desc = og.description;
  const ogImage = og.imageUrl || buildReceiptOgImageUrl(receipt) || CHIT402_OG_IMAGE_URL;
  const pageUrl = receipt.links?.self || receipt.verify_url || null;

  const explorerHref = safeExplorerUrl(p.explorer_url, p.ref);
  const refHtml = p.ref
    ? (explorerHref
        ? `<a href="${esc(explorerHref)}" target="_blank" rel="noopener">${esc(shortHash(p.ref, 16, 8))} ↗</a>`
        : `<code>${esc(shortHash(p.ref, 16, 8))}</code>`)
    : (p.collects_on === 'next_request'
        ? '<span class="badge pending">pending — next request</span>'
        : '<span class="muted">—</span>');

  const usage = receipt.usage;
  const hasTokenCounts = usage
    && (usage.prompt_tokens != null || usage.completion_tokens != null || usage.total_tokens != null);
  const usageRows = hasTokenCounts
    ? `${row('Tokens', `${esc(usage.total_tokens ?? '—')} <span class="muted">(${esc(usage.prompt_tokens ?? 0)}→${esc(usage.completion_tokens ?? 0)})</span>`)}`
    : '';

  const issuerSig = receipt.issuer_signature;
  const issuerVerified = verifyIssuerForHtml(receipt);
  const outcome = receiptOutcome({ ...issuerVerified, hasJws: !!receipt.issuer_signature?.jws }, logCheck);
  const jwksUri = receipt.verification?.jwks_uri || null;
  const jwksUrl = jwksUri?.startsWith('http')
    ? jwksUri
    : (() => {
      if (!jwksUri) return null;
      const selfUrl = receipt.links?.self;
      if (selfUrl && selfUrl.startsWith('http')) {
        try {
          return new URL(jwksUri, selfUrl.replace(/\/receipt\/.*$/, '')).href;
        } catch {
          return jwksUri;
        }
      }
      return jwksUri;
    })();

  const bindingBlock = foreign
    ? ''
    : b
    ? `<section class="card">
        <h2>Payment binding <span class="scope">signed expected commitment</span></h2>
        ${typeof b.in_proof === 'boolean' ? row('In proof', b.in_proof ? '<span class="badge ok">yes</span>' : '<span class="badge pending">server-attested</span>') : ''}
        ${b.rail || b.amount ? row('Rail / amount', `${esc((b.rail || '').toUpperCase())} · ${esc(b.amount)}`) : ''}
        ${row('Expected commitment', `<code>${esc(shortHash(b.expected_commitment, 12, 10))}</code>`)}
        ${b.recomputed_commitment ? row('Recomputed commitment', `<code>${esc(shortHash(b.recomputed_commitment, 12, 10))}</code>`) : ''}
        ${typeof b.matches === 'boolean'
          ? row('Match', b.matches ? '<span class="badge ok">✓ matches</span>' : '<span class="badge bad">✗ mismatch</span>')
          : row('Match', "<span class=\"badge pending\">couldn't check</span>")}
      </section>`
    : (view.caller_binding?.payer_wallet
        ? `<section class="card">
            <h2>Payment binding <span class="scope">signed caller binding</span></h2>
            ${row('Payer wallet', `<code>${esc(view.caller_binding.payer_wallet)}</code>`)}
            <p class="muted" style="margin:8px 0 0;font-size:12px">${esc(bindingCopy(view))}</p>
          </section>`
        : `<section class="card">
            <h2>Payment binding</h2>
            <p class="muted">${esc(bindingCopy(view))}</p>
          </section>`);

  const cogs = view.provider_cogs;
  const cogsProvider = displayRouteProvider(cogs?.provider || route.provider);
  const routeModelLabel = displayRouteModel(route.model);
  const routeProviderLabel = displayRouteProvider(route.provider);
  const callerPaidOpenRouter = cogs?.label === OPENROUTER_CALLER_PAID_LABEL
    || cogs?.paid_by === 'caller-to-openrouter';
  const cogsBlock = cogs
    ? `<section class="card">
        <h2>${callerPaidOpenRouter
          ? `OpenRouter cost <span class="scope">${esc(OPENROUTER_CALLER_PAID_LABEL)}</span>`
          : 'Provider cost <span class="scope">what we paid to serve this</span>'}</h2>
        ${row('Provider', esc(cogsProvider) || '<span class="muted">—</span>')}
        ${cogs.float_id ? row('Float', esc(cogs.float_id)) : ''}
        ${callerPaidOpenRouter && cogs.reported_cost_usd != null
          ? row('Reported cost', esc(`$${formatPlainDecimal(cogs.reported_cost_usd) || cogs.reported_cost_usd}`))
          : ''}
        ${receipt.openrouter?.generation_id
          ? row('Generation', `<code>${esc(receipt.openrouter.generation_id)}</code>`)
          : ''}
        ${cogs.actual != null ? row('Measured cost', usdcCell(cogs.actual)) : ''}
        ${cogs.openrouter_generation?.total_cost != null
          ? row('OpenRouter total', esc(`$${cogs.openrouter_generation.total_cost}`))
          : ''}
        ${cogs.openrouter_generation?.upstream_inference_cost != null
          ? row('Upstream inference', esc(`$${cogs.openrouter_generation.upstream_inference_cost}`))
          : ''}
        ${callerPaidOpenRouter ? row('Paid by', esc(OPENROUTER_CALLER_PAID_LABEL)) : ''}
        ${cogs.basis ? row('Basis', esc(cogs.basis)) : ''}
        ${cogs.below_low_water ? row('Float', '<span class="badge pending">at/below low water — refill</span>') : ''}
        <p class="muted" style="margin:8px 0 0;font-size:12px">${callerPaidOpenRouter
          ? 'Inference was paid by the caller to OpenRouter. Chit charged the receipt.'
          : 'You pay USDC on Base. We burn a prepaid provider float — not a second buyer rail.'}</p>
      </section>`
    : '';

  const privacy = receipt.privacy;
  const privacyBlock = privacy
    ? `<section class="card">
        <h2>${privacy.label ? esc(privacy.label) : 'Privacy'} <span class="scope">${esc(privacy.mode)}</span></h2>
        ${privacy.label ? row('Product', esc(privacy.label)) : ''}
        ${row('Mode', esc(privacy.mode))}
        ${privacy.attest ? row('Attest', esc(privacy.attest)) : ''}
        ${row('Trust', esc(privacy.trust || 'gateway'))}
        <p class="scopebox">${esc(privacy.notes || '')}</p>
        <p class="muted" style="margin:8px 0 0;font-size:12px">Machine-readable: <a href="?format=json">?format=json</a></p>
      </section>`
    : '';

  const lin = receipt.lineage;
  const lineageBlock = lin
    ? `<section class="card">
        <h2>Lineage <span class="scope">multi-hop / A2A</span></h2>
        ${row('Parent task', lin.parent_task_id ? `<code>${esc(shortHash(lin.parent_task_id, 12, 8))}</code>` : '<span class="muted">—</span>')}
        ${row('A2A message', lin.a2a_message_id ? `<code>${esc(shortHash(lin.a2a_message_id, 12, 8))}</code>` : '<span class="muted">—</span>')}
        ${row('Correlation', lin.correlation_id ? `<code>${esc(lin.correlation_id)}</code>` : '<span class="muted">—</span>')}
        ${row('Chain', lin.receipt_chain ? `<code>${esc(lin.receipt_chain.join(' → '))}</code>` : '<span class="muted">—</span>')}
      </section>`
    : '';

  const sess = view.session;
  const sessionBlock = sess
    ? `<section class="card">
        <h2>Session <span class="scope">agent_pubkey delegation</span></h2>
        ${row('Agent pubkey', sess.agent_pubkey ? `<code>${esc(shortHash(sess.agent_pubkey, 10, 8))}</code>` : '<span class="muted">—</span>')}
        ${row('Key type', `<code>${esc(sess.agent_key_type || AGENT_KEY_TYPE_SECP256K1)}</code>`)}
        ${row('Delegation', sess.delegation_hash ? `<code>${esc(shortHash(sess.delegation_hash, 12, 10))}</code>` : '<span class="muted">—</span>')}
        ${row('Session expiry', sess.session_expiry != null ? esc(new Date(Number(sess.session_expiry) * 1000).toISOString()) : '<span class="muted">—</span>')}
        ${sess.valid_after != null ? row('Valid after', esc(new Date(Number(sess.valid_after) * 1000).toISOString())) : ''}
        ${sess.max_cumulative_spend != null ? row('Max spend', `${usdcCell(sess.max_cumulative_spend)} <span class="muted">${esc(sess.unit || SESSION_USDC_UNIT)} · ${esc(String(sess.decimals ?? SESSION_USDC_DECIMALS))}dp</span>`) : ''}
        ${sess.allowed_routes ? row('Routes', `<code>${esc(sess.allowed_routes)}</code>`) : ''}
        ${sess.proof?.lookup_uri ? row('Proof lookup', `<a href="${esc(sess.proof.lookup_uri)}">${esc(sess.proof.lookup_uri)}</a>`) : ''}
        ${view.parent_receipt_id ? row('Parent receipt', `<code>${esc(view.parent_receipt_id)}</code>`) : ''}
        ${view.kind ? row('Kind', `<code>${esc(view.kind)}</code>`) : ''}
        ${view.action ? row('Action', `<code>${esc(view.action)}</code>`) : ''}
        ${view.target_agent ? row('Target agent', `<code>${esc(shortHash(view.target_agent, 10, 8))}</code>`) : ''}
        ${view.session_act?.nonce ? row('SessionAct nonce', `<code>${esc(shortHash(view.session_act.nonce, 12, 10))}</code>`) : ''}
        ${view.settlement?.kind === SETTLEMENT_KIND_INHERITED
          ? row('Settlement', `<span class="badge pending">inherited</span> from <code>${esc(view.settlement.parent_receipt_id || view.parent_receipt_id || '')}</code>`)
          : ''}
        <p class="muted" style="margin:8px 0 0;font-size:12px">JWS is the source of truth. Verify iat inside the session window; recover SessionAct from signed claims (types + signature + nonce) without trusting Chit logs.</p>
      </section>`
    : '';

  const ho = receipt.handoff;
  const handoffBlock = ho
    ? `<section class="card">
        <h2>Handoff <span class="scope">wallet-move delegation</span></h2>
        ${row('Status', ho.status === 'complete'
          ? '<span class="badge ok">complete</span>'
          : '<span class="badge pending">pending destination ack</span>')}
        ${row('Origin', ho.origin?.address ? `<code>${esc(shortHash(ho.origin.address, 10, 8))}</code>` : '<span class="muted">—</span>')}
        ${row('Destination', ho.origin?.dest_address ? `<code>${esc(shortHash(ho.origin.dest_address, 10, 8))}</code>` : '<span class="muted">—</span>')}
        ${row('Delegated at', ho.origin?.created_at ? esc(new Date(ho.origin.created_at).toISOString()) : '<span class="muted">—</span>')}
        ${ho.dest?.address ? row('Acknowledged by', `<code>${esc(shortHash(ho.dest.address, 10, 8))}</code>`) : ''}
        ${ho.dest?.created_at ? row('Acknowledged at', esc(new Date(ho.dest.created_at).toISOString())) : ''}
        <p class="muted" style="margin:8px 0 0;font-size:12px">Origin signature delegates receipt possession to destination. Verify against JSON.</p>
      </section>`
    : '';

  const fulfillment = view.fulfillment;
  const fulfillmentBlock = fulfillment
    ? `<section class="card">
        <h2>Fulfillment <span class="scope">paid job</span></h2>
        ${row('Job kind', esc(fulfillment.intent?.job_kind || '—'))}
        ${fulfillment.intent?.resource ? row('Resource', `<code>${esc(fulfillment.intent.resource)}</code>`) : ''}
        ${fulfillment.intent?.intent_id ? row('Intent', `<code>${esc(fulfillment.intent.intent_id)}</code>${fulfillment.intent.attempt_index != null ? ` · attempt ${esc(fulfillment.intent.attempt_index)}` : ''}`) : ''}
        ${fulfillment.authorization?.payer_wallet ? row('Payer', `<code>${esc(shortHash(fulfillment.authorization.payer_wallet, 10, 8))}</code>`) : ''}
        ${fulfillment.output_commitment?.status === OUTPUT_COMMITMENT_STATUS.COMMITTED && fulfillment.output_commitment.hash
          ? row('Deliverable', `<code>${esc(shortHash(fulfillment.output_commitment.hash, 12, 10))}</code>`)
          : row('Deliverable', `<span class="badge pending">${esc(fulfillment.output_commitment?.omission_rule || 'UNVERIFIED')}</span>`)}
      </section>`
    : '';

  const outputRow = view.output
    ? row(view.output.kind === 'committed' ? 'Output commitment' : 'Output hash (SHA-256)', `<code>${esc(shortHash(view.output.hash, 12, 10))}</code>`)
    : '';

  const mc = route.model_commitment;
  const modelCommitmentRow = mc && mc.commitment
    ? row('Model commitment <span class="scope">PoMA</span>',
        `<code>${esc(shortHash(mc.commitment, 12, 10))}</code>${mc.version != null ? ` <span class="muted">v${esc(mc.version)}</span>` : ''}`)
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(desc)}" />
<meta property="og:type" content="website" />
${pageUrl ? `<meta property="og:url" content="${esc(pageUrl)}" />\n` : ''}<meta property="og:image" content="${esc(ogImage)}" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:image" content="${esc(ogImage)}" />
<meta name="robots" content="noindex" />
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0e14; color: #e6e9ef; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  .wrap { max-width: 720px; margin: 0 auto; padding: 32px 20px 64px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 24px; flex-wrap: wrap; }
  .brand { font-weight: 700; letter-spacing: .3px; font-size: 18px; }
  .brand span { color: #6ea8fe; }
  h1 { font-size: 15px; font-weight: 600; margin: 0 0 4px; color: #aab2c0; }
  .taskid { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #cfd6e4; word-break: break-all; }
  .card { background: #131824; border: 1px solid #222a3a; border-radius: 12px; padding: 18px 20px; margin: 14px 0; }
  .card h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .6px; color: #8b95a7; margin: 0 0 12px; font-weight: 600; }
  .card.secondary { background: #0f1318; border-color: #1a2028; }
  .card.secondary h2 { font-size: 11px; color: #5b6370; }
  .scope { text-transform: none; letter-spacing: 0; font-weight: 400; color: #6b7488; font-size: 11px; margin-left: 6px; }
  .row { display: flex; justify-content: space-between; gap: 16px; padding: 6px 0; border-top: 1px solid #1b2231; }
  .row:first-of-type { border-top: 0; }
  .row.compact { padding: 4px 0; font-size: 13px; }
  .k { color: #8b95a7; }
  .v { text-align: right; word-break: break-word; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; background: #0e1420; padding: 2px 6px; border-radius: 6px; color: #cbd3e1; }
  a { color: #6ea8fe; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .muted { color: #6b7488; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .badge.ok { background: #10331f; color: #6ee7a8; border: 1px solid #1d5a37; }
  .badge.pending { background: #2a2410; color: #f3d27a; border: 1px solid #5a4d1d; }
  .badge.warn { background: #33260f; color: #f0b866; border: 1px solid #5a411d; }
  .badge.bad { background: #331414; color: #f08c8c; border: 1px solid #5a1d1d; }
  .scopebox { font-size: 12.5px; color: #8b95a7; border-left: 2px solid #2a3346; padding: 4px 0 4px 12px; margin-top: 6px; }
  .share-row { display: flex; align-items: center; gap: 10px; margin: 16px 0 8px; }
  .copy-btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; background: #1a2332; border: 1px solid #2a3346; border-radius: 8px; color: #aab2c0; font-size: 13px; font-weight: 500; cursor: pointer; transition: all 0.15s; }
  .copy-btn:hover { background: #222d3f; border-color: #3a4a5f; color: #cfd6e4; }
  .copy-btn:active { transform: scale(0.98); }
  .copy-btn.copied { background: #10331f; border-color: #1d5a37; color: #6ee7a8; }
  .copy-btn svg { width: 16px; height: 16px; flex-shrink: 0; }
  footer { margin-top: 28px; font-size: 12px; color: #6b7488; text-align: center; }
  footer a { color: #7a869c; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">Chit402</div>
      <div>${reported
        ? openRouterStatusBadge(receipt)
        : (foreign
          ? `<span class="badge ok">Recorded</span> ${outcomeBadge(outcome)}`
          : outcomeBadge(outcome))}</div>
    </header>

    <div class="share-row">
      <button class="copy-btn" id="copyLink" type="button" title="Copy receipt link">
        <svg id="copyIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>
        <svg id="checkIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none"><polyline points="20 6 9 17 4 12"/></svg>
        <span id="copyText">Copy link</span>
      </button>
    </div>

    <h1>${privacy?.label ? esc(privacy.label) : 'Task'}</h1>
    <div class="taskid">${esc(displayTaskId(receipt.task_id))}</div>

    ${reported ? reportedOpenRouterSection(receipt, view) : (foreign ? foreignIngestPaymentSection(receipt, view) : `<section class="card">
      <h2>Payment</h2>
      ${row('Rail', `<span class="badge ${p.rail === 'usdc' ? 'ok' : 'pending'}">${esc(p.rail ? String(p.rail).toUpperCase() : 'unsigned')}</span>`)}
      ${row('Settlement', refund?.refund_status === 'owed'
        ? '<span class="badge bad">refund owed</span>'
        : (view.settlement?.kind === SETTLEMENT_KIND_INHERITED
          ? `<span class="badge pending">inherited</span> from <code>${esc(view.settlement.parent_receipt_id || view.parent_receipt_id || '')}</code>`
          : (p.collected ? '<span class="badge ok">collected</span>' : (p.collects_on === 'next_request' ? '<span class="badge pending">bill pending</span>' : '<span class="muted">not collected</span>'))))}
      ${refund?.refund_status === 'owed' ? row('Refund', `<span class="badge bad">owed</span> ${usdcCell(refund.amount)}`) : ''}
      ${refund?.payer ? row('Refund payer', `<code>${esc(shortHash(refund.payer, 10, 8))}</code>`) : ''}
      ${refund?.payment_ref ? row('Refund payment ref', `<code>${esc(shortHash(refund.payment_ref, 16, 8))}</code>`) : ''}
      ${row('Settlement ref', refHtml)}
      ${p.asset ? row('Asset', `<code>${esc(p.asset)}</code>`) : ''}
      ${p.payee ? row('Payee', `<code>${esc(shortHash(p.payee, 10, 8))}</code>`) : ''}
      ${view.caller_binding?.payer_wallet ? row('Payer', `<code>${esc(shortHash(view.caller_binding.payer_wallet, 10, 8))}</code>`) : ''}
      ${Object.prototype.hasOwnProperty.call(view, 'claim_id') ? row('Claim', view.claim_id ? `<code>${esc(view.claim_id)}</code>` : '<span class="badge bad">missing</span>') : ''}
      ${p.rail === 'unmetered'
        ? row('Price', '<span class="muted">not charged</span> <span class="muted">unmetered /v1</span>')
        : row('Price', usdcCell(p.gross_amount))}
      ${p.settled_amount != null ? row('Settled on chain', usdcCell(p.settled_amount)) : ''}
      ${p.basis ? row('Basis', `${esc(p.basis)}${p.floor_applied ? ' · floor applied' : ''}`) : ''}
      ${internalAccountingRows(p)}
      ${!p.accounting && p.platform_fee != null ? row(`Platform fee (${esc((p.platform_fee_bps ?? 0) / 100)}%)`, usdcCell(p.platform_fee)) : ''}
      ${!p.accounting && p.tier2_proof ? row('Tier-2 proof (SP1)', usdcCell(p.tier2_proof)) : ''}
      ${!p.accounting && (p.fee_amount != null || p.protocol_fee_bps != null || p.fee_bps != null)
        ? row('Protocol fee', `${usdcCell(p.fee_amount)} <span class="muted">(${esc(p.protocol_fee_bps ?? p.fee_bps)} bps)</span>`)
        : ''}
    </section>`) }

    ${renderLogCheckSection(logCheck)}
    ${renderBookSeqSection(receipt.book_chain, receipt.receipt_lane)}
    ${renderSupersessionSection(receipt.supersession)}
    ${renderCoverageSection(receipt.coverage)}

    <section class="card">
      <h2>Verification</h2>
      ${row('Issuer signature', issuerVerified.verified
        ? '<span class="badge ok">verified</span>'
        : (issuerSig?.jws ? '<span class="badge bad">not verified</span>' : '<span class="muted">unsigned</span>'))}
      ${issuerSig?.alg ? row('Algorithm', `<code>${esc(issuerSig.alg)}</code>`) : ''}
      ${issuerSig?.kid ? row('Key ID', `<code>${esc(shortHash(issuerSig.kid, 8, 6))}</code>`) : ''}
      ${issuerVerified.verified && embeddedIssuerKeyIsPinned(receipt) ? row('Offline key', '<span class="badge ok">pinned in receipt</span>') : ''}
      ${jwksUrl ? row('JWKS', `<a href="${esc(jwksUrl)}" target="_blank" rel="noopener">${esc(jwksUri)} ↗</a> <span class="muted">live convenience</span>`) : ''}
      ${row('On-chain SP1', pr.has_proof ? '<span class="badge ok">yes</span>' : '<span class="muted">not on this call</span>')}
      ${pr.nullifier ? row('Nullifier', `<code>${esc(shortHash(pr.nullifier, 12, 10))}</code>`) : ''}
      ${pr.proving_time_ms != null ? row('Proving time', `${esc(pr.proving_time_ms)} ms`) : ''}
      ${foreign
        ? '<p class="muted" style="margin:8px 0 0;font-size:12px">Foreign ingest has no on-chain SP1 proof. The recorded payment is the evidence.</p>'
        : (pr.has_proof ? `<div class="scopebox">${esc(pr.attestation_scope?.payment_binding ? PROOF_SCOPE_NOTE : PROOF_SCOPE_NOTE_NO_BINDING)}</div>` : `<p class="muted" style="margin:8px 0 0;font-size:12px">${esc(proofWhyMissing(view))}</p>`)}
      <p class="muted" style="margin:8px 0 0;font-size:12px">${esc(UNSIGNED_DETAILS_NOTE)}</p>
    </section>

    <section class="card secondary">
      <h2>Route details</h2>
      ${view.status ? row('Status', esc(view.status)) : ''}
      ${row('Model', esc(routeModelLabel) || '<span class="muted">—</span>')}
      ${route.requested && route.requested !== route.model ? row('Requested', `<code>${esc(route.requested)}</code>`) : ''}
      ${row('Provider', esc(routeProviderLabel) || '<span class="muted">—</span>')}
      ${usageRows}
      ${outputRow}
      ${modelCommitmentRow}
      ${route.chain_id ? row('Chain', esc(route.chain_id)) : ''}
      ${route.message_type ? row('Type', esc(route.message_type)) : ''}
    </section>

    ${bindingBlock}
    ${cogsBlock}
    ${privacyBlock}
    ${lineageBlock}
    ${sessionBlock}
    ${handoffBlock}
    ${fulfillmentBlock}

    <footer>
      Machine-readable: <a href="${esc(receipt.links?.json || '?format=json')}">JSON</a> ·
      <a href="${esc(receipt.links?.proof || '')}">proof</a> ·
      <a href="${esc(receipt.links?.status || '')}">status</a><br />
      ES256 signed receipt · payload v${esc(receipt.issuer_signature?.payload_version || RECEIPT_PAYLOAD_VERSION)} · verify against the published <a href="${esc(jwksUrl || '/.well-known/jwks.json')}">JWKS</a> or a pinned issuer kid<br />
      ${esc(VERIFIER_MIN_NOTE)}<br />
      Chit402
    </footer>
  </div>
  <script>
    (function() {
      var btn = document.getElementById('copyLink');
      var copyIcon = document.getElementById('copyIcon');
      var checkIcon = document.getElementById('checkIcon');
      var copyText = document.getElementById('copyText');
      if (!btn) return;
      btn.addEventListener('click', function() {
        var url = window.location.href;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(showCopied, fallbackCopy);
        } else {
          fallbackCopy();
        }
        function fallbackCopy() {
          var ta = document.createElement('textarea');
          ta.value = url;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); showCopied(); } catch(e) {}
          document.body.removeChild(ta);
        }
        function showCopied() {
          btn.classList.add('copied');
          copyIcon.style.display = 'none';
          checkIcon.style.display = 'block';
          copyText.textContent = 'Copied!';
          setTimeout(function() {
            btn.classList.remove('copied');
            copyIcon.style.display = 'block';
            checkIcon.style.display = 'none';
            copyText.textContent = 'Copy link';
          }, 2000);
        }
      });
    })();
  </script>
</body>
</html>`;
}

/** Fixed HTML for an unknown receipt. The requested id is not included. */
export function renderReceiptNotFound() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Chit402 · not found</title>
<meta name="robots" content="noindex" />
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0e14; color: #e6e9ef; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  .wrap { max-width: 560px; margin: 0 auto; padding: 80px 20px; text-align: center; }
  .brand { font-weight: 700; font-size: 18px; margin-bottom: 24px; }
  .brand span { color: #6ea8fe; }
  .muted { color: #8b95a7; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="brand">Chit402</div>
    <h1>Receipt not found</h1>
    <p class="muted">No receipt is known for this request.</p>
  </div>
</body>
</html>`;
}

/** Check value when that rule does not apply to this receipt. Not a failure. */
export const AUDITOR_NO_POLICY = 'no_policy';

/**
 * Roll up auditor checks. `false` is a real failure. `null` and `no_policy`
 * mean there was nothing to evaluate. No applicable checks → `no_policy`.
 * @param {Array<boolean|string|null>} values
 * @returns {boolean|string}
 */
export const AUDITOR_UNSIGNED = 'unsigned';

export function rollupInPolicy(values) {
  const applicable = values.filter((v) => v != null && v !== AUDITOR_NO_POLICY);
  if (applicable.length === 0) return AUDITOR_NO_POLICY;
  if (applicable.some((v) => v === false)) return false;
  if (applicable.some((v) => v === AUDITOR_UNSIGNED)) return AUDITOR_UNSIGNED;
  return applicable.every((v) => v === true);
}

/**
 * Vendor-blind is a constraint only when the policy requires or forbids it,
 * or when this receipt actually used vendor-blind routing.
 * A normal paid receipt has no privacy policy to fail.
 */
function privacyVendorBlindCheck(view, pol) {
  const mode = view.privacy?.mode || null;
  if (pol.require_vendor_blind === true) return mode === 'vendor_blind';
  if (pol.private_spend_ok === false) {
    if (!mode) return AUDITOR_NO_POLICY;
    return mode !== 'vendor_blind';
  }
  if (mode === 'vendor_blind') return true;
  return AUDITOR_NO_POLICY;
}

/**
 * Selective disclosure for auditors (Sprint 4).
 * Policy + totals + binding + privacy/lineage — never prompts, raw outputs, or proof bytes.
 *
 * `in_policy` is `true` when every applicable check passed, `false` when one
 * failed, and `"no_policy"` when nothing applied. A missing principal binding
 * is `checks.binding_ok: "no_policy"`, not a failed receipt.
 *
 * @param {object} receipt  full public receipt from buildReceipt
 * @param {{ policy?: object }} [opts]
 */
function exportLogPart(p) {
  if (!p) return { state: 'couldnt_check', reason: 'not_checked' };
  const out = { state: p.state, reason: p.reason };
  if (p.state === LOG_CHECKED || p.state === 'issuer_record') {
    for (const k of ['root', 'tree_size', 'leaf_index', 'chain', 'tx']) if (p[k] != null) out[k] = p[k];
  }
  return out;
}

export function buildAuditorExport(receipt, { policy = null, ...logOpts } = {}) {
  if (isV11Document(receipt)) return receipt;
  if (!receipt || !receipt.task_id) {
    throw new Error('buildAuditorExport: receipt with task_id required');
  }
  // Export only what the issuer signed; outer holder fields are dropped.
  const served = redactPublicReceipt(receipt);
  const source = signedReceiptProjection(served);
  const logCheck = checkReceiptLog(served, decodeReceiptClaims(source), { extraKeys: [PRODUCTION_ISSUER_PUBLIC_JWK], ...logOpts });
  const issuerCheck = verifyIssuerForHtml(source);
  const outcome = receiptOutcome({ ...issuerCheck, hasJws: !!source.issuer_signature?.jws }, logCheck);
  // Money-flow fields come from the signed view only (null when unsigned).
  const view = displayReceiptView(source);
  const signed = signedParties(decodeReceiptClaims(source));
  const defaultPolicy = {
    max_fee_bps: 100,
    allowed_rails: ['usdc', 'tfuel', 'unmetered'],
    private_spend_ok: true,
    notes: 'Default XFuel audit policy — override via AUDITOR_POLICY_JSON on gateway',
  };
  const pol = policy || defaultPolicy;
  const breakdown = view.payment?.accounting?.internal_breakdown || null;
  const feeRaw = breakdown?.route_margin_bps
    ?? view.payment?.protocol_fee_bps
    ?? view.payment?.fee_bps
    ?? null;
  const rail = view.payment?.rail == null ? null : String(view.payment.rail).toLowerCase();
  const checks = {
    fee_bps_within_cap: feeRaw == null ? AUDITOR_UNSIGNED : Number(feeRaw) <= Number(pol.max_fee_bps ?? 100),
    rail_allowed: rail == null
      ? AUDITOR_UNSIGNED
      : (Array.isArray(pol.allowed_rails)
        ? pol.allowed_rails.map((r) => String(r).toLowerCase()).includes(rail)
        : true),
    binding_ok: view.binding == null
      ? AUDITOR_NO_POLICY
      : (typeof view.binding.matches === 'boolean' ? view.binding.matches : AUDITOR_UNSIGNED),
    privacy_vendor_blind: privacyVendorBlindCheck(view, pol),
  };
  const in_policy = rollupInPolicy(Object.values(checks));

  return {
    schema: 'xfuel.auditor_export.v1',
    generated_at: new Date().toISOString(),
    task_id: source.task_id,
    status: source.status,
    proof_outcome: outcome,
    log_check: {
      head: exportLogPart(logCheck.head),
      inclusion: exportLogPart(logCheck.inclusion),
      anchor: exportLogPart(logCheck.anchor),
    },
    verify_url: source.verify_url,
    policy: pol,
    checks,
    in_policy,
    totals: {
      rail: view.payment?.rail || null,
      gross_amount: signed.gross_amount,
      settled_amount: signed.settled_amount,
      fee_amount: signed.fee_amount,
      net_amount: signed.net_amount,
      fee_bps: breakdown?.route_margin_bps ?? view.payment?.fee_bps ?? view.payment?.protocol_fee_bps ?? null,
      route_margin_bps: breakdown?.route_margin_bps ?? null,
      route_margin_amount: breakdown?.route_margin_amount ?? null,
      receipt_floor_amount: breakdown?.receipt_floor_amount ?? null,
      provider_cogs_amount: breakdown?.provider_cogs_amount ?? null,
      payment_ref: view.payment?.ref || null,
      explorer_url: safeExplorerUrl(null, view.payment?.ref),
    },
    route_summary: {
      message_type: view.route?.message_type || null,
      model: view.route?.model || null,
      provider: view.route?.provider || null,
      chain_id: view.route?.chain_id || null,
      model_commitment: view.route?.model_commitment?.commitment || null,
    },
    proof_summary: {
      tier: view.proof?.tier || null,
      zkp_tier: view.proof?.zkp_tier || null,
      has_proof: !!view.proof?.has_proof,
      nullifier: view.proof?.nullifier || null,
      nullifier_enforced: !!view.proof?.nullifier_enforced,
      attestation_scope: view.proof?.attestation_scope || null,
    },
    binding: view.binding
      ? {
          matches: source.binding.matches,
          in_proof: source.binding.in_proof,
          expected_commitment: source.binding.expected_commitment,
          recomputed_commitment: source.binding.recomputed_commitment,
        }
      : null,
    privacy: source.privacy || null,
    lineage: source.lineage || null,
    output_hash: view.output?.hash || null,
    redacted: [
      'prompts',
      'messages',
      'raw_model_output',
      'proof_bytes',
      'api_keys',
      'provider_credentials',
    ],
    links: {
      full_json: source.links?.json || null,
      self: source.links?.self || null,
    },
  };
}

function auditorPolicyBadge(inPolicy) {
  if (inPolicy === true) return { cls: 'ok', label: 'in policy' };
  if (inPolicy === false) return { cls: 'bad', label: 'policy check failed' };
  return { cls: 'na', label: 'no policy to check' };
}

/** Minimal HTML for auditor export (no prompt/content surfaces). */
export function renderAuditorHtml(exportDoc) {
  const e = exportDoc;
  const badge = auditorPolicyBadge(e.in_policy);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Chit402 auditor export</title>
<meta name="robots" content="noindex" />
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0e14; color: #e6e9ef; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .wrap { max-width: 720px; margin: 0 auto; padding: 32px 20px 64px; }
  .brand { font-weight: 700; } .brand span { color: #6ea8fe; }
  .card { background: #131824; border: 1px solid #222a3a; border-radius: 12px; padding: 18px 20px; margin: 14px 0; }
  .card h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .6px; color: #8b95a7; margin: 0 0 12px; }
  .row { display: flex; justify-content: space-between; gap: 16px; padding: 6px 0; border-top: 1px solid #1b2231; }
  .row:first-of-type { border-top: 0; }
  .k { color: #8b95a7; } .v { text-align: right; word-break: break-word; }
  code { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; background: #0e1420; padding: 2px 6px; border-radius: 6px; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .ok { background: #10331f; color: #6ee7a8; } .bad { background: #331414; color: #f08c8c; }
  .na { background: #1c2433; color: #c5d0e0; }
  .muted { color: #6b7488; font-size: 13px; }
  a { color: #6ea8fe; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="brand">Chit402<span>·</span>auditor export</div>
    <p class="muted">Selective disclosure — policy + totals only. No prompts or raw outputs.</p>
    <p><span class="badge ${badge.cls}">${esc(badge.label)}</span></p>
    <section class="card">
      <h2>Task</h2>
      ${row('Task id', `<code>${esc(displayTaskId(e.task_id))}</code>`)}
      ${row('Status', esc(e.status ?? 'not signed'))}
      ${row('Proof outcome', esc(e.proof_outcome ?? 'couldnt_check'))}
      ${e.log_check ? row('Inclusion', esc(e.log_check.inclusion?.state)) + row('Tree head', esc(e.log_check.head?.state)) + row('Anchor', esc(e.log_check.anchor?.state)) : ''}
    </section>
    <section class="card">
      <h2>Totals</h2>
      ${row('Rail', esc(e.totals?.rail))}
      ${row('Gross', esc(e.totals?.gross_amount))}
      ${row('Fee', `${esc(e.totals?.fee_amount)} (${esc(e.totals?.fee_bps)} bps)`)}
      ${row('Net', esc(e.totals?.net_amount))}
      ${row('Payment ref', e.totals?.payment_ref ? `<code>${esc(shortHash(e.totals.payment_ref, 16, 8))}</code>` : '—')}
    </section>
    <section class="card">
      <h2>Checks</h2>
      ${row('Fee within cap', String(e.checks?.fee_bps_within_cap))}
      ${row('Rail allowed', String(e.checks?.rail_allowed))}
      ${row('Binding ok', String(e.checks?.binding_ok))}
      ${row('Vendor-blind', String(e.checks?.privacy_vendor_blind))}
    </section>
    <p class="muted">Redacted: ${(e.redacted || []).join(', ')}. Full machine JSON: <a href="?format=auditor">?format=auditor</a> · full receipt <a href="?format=json">?format=json</a></p>
  </div>
</body>
</html>`;
}

// ─── Receipt Handoff (wallet-move delegation) ───────────────────────────────
// Enables proving possession transfer: origin holder delegates to a dest wallet,
// dest wallet acknowledges. Both signatures are stored on the receipt and verifiable
// by any agent from the JSON against the two public keys.

/**
 * Build the canonical message the ORIGIN holder signs to delegate possession.
 * EIP-191 personal_sign over: "chit.handoff.origin|<taskId>|<destAddress>|<timestamp>"
 * @param {string} taskId
 * @param {string} destAddress - checksummed destination wallet address
 * @param {number} timestamp - Unix timestamp (seconds)
 */
export function canonicalOriginHandoffMessage(taskId, destAddress, timestamp) {
  return `chit.handoff.origin|${taskId}|${getAddress(destAddress)}|${timestamp}`;
}

/**
 * Build the canonical message the DESTINATION wallet signs to acknowledge.
 * EIP-191 personal_sign over: "chit.handoff.dest.ack|<taskId>|<originAddress>|<timestamp>"
 * @param {string} taskId
 * @param {string} originAddress - checksummed origin wallet address
 * @param {number} timestamp - Unix timestamp (seconds)
 */
export function canonicalDestAckMessage(taskId, originAddress, timestamp) {
  return `chit.handoff.dest.ack|${taskId}|${getAddress(originAddress)}|${timestamp}`;
}

/**
 * Verify an origin delegation signature.
 * @param {object} params
 * @param {string} params.taskId
 * @param {string} params.originAddress - claimed origin address
 * @param {string} params.destAddress - destination address in the delegation
 * @param {number} params.timestamp - Unix timestamp
 * @param {string} params.signature - EIP-191 personal_sign signature
 * @returns {{ valid: boolean, recoveredAddress?: string, reason?: string }}
 */
export function verifyOriginHandoff({ taskId, originAddress, destAddress, timestamp, signature }) {
  if (!taskId || !originAddress || !destAddress || !timestamp || !signature) {
    return { valid: false, reason: 'missing_required_fields' };
  }
  try {
    const message = canonicalOriginHandoffMessage(taskId, destAddress, timestamp);
    const recovered = verifyMessage(message, signature);
    const normalizedOrigin = getAddress(originAddress);
    const normalizedRecovered = getAddress(recovered);
    if (normalizedRecovered.toLowerCase() !== normalizedOrigin.toLowerCase()) {
      return { valid: false, recoveredAddress: normalizedRecovered, reason: 'signer_mismatch' };
    }
    return { valid: true, recoveredAddress: normalizedRecovered };
  } catch (err) {
    return { valid: false, reason: `verification_error: ${err.message}` };
  }
}

/**
 * Verify a destination acknowledgment signature.
 * @param {object} params
 * @param {string} params.taskId
 * @param {string} params.originAddress - origin address from the delegation
 * @param {string} params.destAddress - claimed destination address
 * @param {number} params.timestamp - Unix timestamp
 * @param {string} params.signature - EIP-191 personal_sign signature
 * @returns {{ valid: boolean, recoveredAddress?: string, reason?: string }}
 */
export function verifyDestAck({ taskId, originAddress, destAddress, timestamp, signature }) {
  if (!taskId || !originAddress || !destAddress || !timestamp || !signature) {
    return { valid: false, reason: 'missing_required_fields' };
  }
  try {
    const message = canonicalDestAckMessage(taskId, originAddress, timestamp);
    const recovered = verifyMessage(message, signature);
    const normalizedDest = getAddress(destAddress);
    const normalizedRecovered = getAddress(recovered);
    if (normalizedRecovered.toLowerCase() !== normalizedDest.toLowerCase()) {
      return { valid: false, recoveredAddress: normalizedRecovered, reason: 'signer_mismatch' };
    }
    return { valid: true, recoveredAddress: normalizedRecovered };
  } catch (err) {
    return { valid: false, reason: `verification_error: ${err.message}` };
  }
}

/**
 * Extract handoff block from task metadata (if present).
 * Returns null if no handoff, or a structured block with origin/dest info.
 * @param {object} task
 */
export function handoffOf(task) {
  const h = task?.handoff || task?.meta?.handoff;
  if (!h || typeof h !== 'object') return null;
  if (!h.origin) return null;

  const result = {
    origin: {
      address: h.origin.address || null,
      dest_address: h.origin.destAddress || h.origin.dest_address || null,
      timestamp: h.origin.timestamp || null,
      signature: h.origin.signature || null,
      created_at: h.origin.createdAt || h.origin.created_at || null,
    },
    dest: null,
    status: 'pending_dest_ack',
  };

  if (h.dest && h.dest.address) {
    result.dest = {
      address: h.dest.address || null,
      timestamp: h.dest.timestamp || null,
      signature: h.dest.signature || null,
      created_at: h.dest.createdAt || h.dest.created_at || null,
    };
    result.status = 'complete';
  }

  return result;
}

/**
 * Verify a receipt's compact JWS token against a JWK (public key).
 * Primary agent verification path — decode the JWS and verify.
 *
 * @param {object} receipt - Receipt JSON with issuer_signature.jws
 * @param {object} jwk - JWK public key { kty: 'EC', crv: 'P-256', x, y }
 * @returns {{ checked: boolean, valid: boolean, payload?: object, kid?: string, reason?: string }}
 */
export function verifyReceiptJws(receipt, jwk) {
  const sig = receipt?.issuer_signature;
  if (!sig || !sig.jws) {
    return { checked: false, valid: false, reason: 'no_jws' };
  }
  const result = verifyJws(sig.jws, jwk);
  return { checked: true, ...result };
}

/**
 * Issue a child session-handoff receipt. Genesis task + JWS are left untouched.
 *
 * Child JWS does not re-claim parent settlement (payment.ref / gross_amount /
 * provider_cogs). Those stay on the parent; child flags settlement.kind=inherited.
 * When SessionAct is supplied, its signature + nonce + types live in signed claims.
 *
 * @param {object} parentTask
 * @param {object} session - verified session record from acceptDelegationProof
 * @param {{
 *   baseUrl?: string,
 *   signingSecret?: string,
 *   coSignerSecret?: string,
 *   reqHost?: string,
 *   childTaskId?: string,
 *   sessionAct?: object|null,
 *   targetAgent?: string|null,
 * }} [opts]
 * @returns {{ childTask: object, receipt: object }}
 */
export async function issueSessionHandoffReceipt(parentTask, session, {
  baseUrl = '',
  signingSecret = null,
  coSignerSecret = null,
  reqHost = null,
  childTaskId = null,
  sessionAct = null,
  targetAgent = null,
} = {}) {
  if (!parentTask?.taskId) {
    throw new Error('parent task is required');
  }
  if (!session?.delegation_hash || !session?.agent_pubkey) {
    throw new Error('verified session delegation is required');
  }
  const actClaim = sessionActClaimOf(sessionAct);
  const entitled = resolveSessionActTarget(
    targetAgent
      || actClaim?.message?.targetAgent
      || sessionAct?.target_agent
      || sessionAct?.message?.targetAgent,
    session.agent_pubkey,
  );
  const childId = childTaskId || mintReceiptTaskId();
  const now = Date.now();
  const parentIntent = parentTask.intent || {};
  const childTask = {
    taskId: childId,
    kind: RECEIPT_KIND_SESSION_HANDOFF,
    action: SESSION_ACT_ACTIONS.HANDOFF,
    parentReceiptId: parentTask.taskId,
    status: parentTask.status || 'completed',
    createdAt: now,
    updatedAt: now,
    intent: {
      type: parentIntent.type || null,
      model: parentIntent.model || parentIntent.modelId || null,
      paymentRail: parentIntent.paymentRail || 'usdc',
      chainId: parentIntent.chainId || null,
      // Settlement amounts stay on the genesis receipt — do not re-claim.
    },
    meta: {
      parentReceiptId: parentTask.taskId,
      parent_receipt_id: parentTask.taskId,
      kind: RECEIPT_KIND_SESSION_HANDOFF,
      action: SESSION_ACT_ACTIONS.HANDOFF,
      settlement: {
        kind: SETTLEMENT_KIND_INHERITED,
        parent_receipt_id: parentTask.taskId,
      },
      session,
      sessionAct: actClaim,
      targetAgent: entitled,
      agentPubkey: entitled,
      payerWallet: session.payer_wallet || parentTask.meta?.payerWallet || null,
      chain: parentTask.meta?.chain || null,
      provider: parentTask.meta?.provider || null,
    },
    feeAmount: null,
    netAmount: null,
    feeBps: parentTask.feeBps,
    result: parentTask.result || null,
    usage: null,
    outputHash: parentTask.outputHash || parentTask.result?.outputHash || null,
    sp1Proof: null,
    issuerSignature: null,
  };
  const receipt = await buildReceipt(childTask, {
    baseUrl,
    signingSecret,
    coSignerSecret,
    reqHost,
    agentPubkey: entitled,
    payerWallet: session.payer_wallet || null,
    persistSignature: true,
  });
  return { childTask, receipt };
}

export function verifyReceiptJwsWithJwks(receipt, jwks) {
  const sig = receipt?.issuer_signature;
  if (!sig || !sig.jws) {
    return { checked: false, valid: false, reason: 'no_jws' };
  }
  const pinned = resolvePinnedIssuerJwk(receipt);
  if (pinned) {
    const result = verifyJws(sig.jws, pinned);
    return { checked: true, ...result, kid: pinned.kid };
  }
  const result = verifyJwsWithJwks(sig.jws, jwks);
  return { checked: true, ...result };
}

export default {
  buildReceipt,
  buildAuditorExport,
  renderReceiptHtml,
  renderAuditorHtml,
  renderReceiptNotFound,
  explorerUrlForRef,
  buildVerifyUrl,
  baseUrlFromReq,
  normalizeTaskIdForLookup,
  preferredPathPrefix,
  taskIdWithPreferredPrefix,
  networkFromPaymentRef,
  privacyOf,
  lineageOf,
  decodeReceiptClaims,
  mergeReceiptView,
  toUnixSeconds,
  buildJwksUri,
  RECEIPT_PAYLOAD_VERSION,
  resolvePinnedIssuerJwk,
  paymentAssetOf,
  payeeOf,
  signedPaymentAuthNonce,
  settleAuthNonceHex,
  proofScopeOf,
  callerBindingOf,
  issueSessionHandoffReceipt,
  isInheritedSettlement,
  settlementOf,
  SETTLEMENT_KIND_INHERITED,
  RECEIPT_KIND_SESSION_HANDOFF,
  verifyReceiptHmac,
  verifyReceiptMultiKey,
  verifyReceiptEcdsa,
  verifyReceiptEcdsaWithJwks,
  verifyReceiptJws,
  verifyReceiptJwsWithJwks,
  canonicalSignedPayload,
  canonicalSignedClaims,
  canonicalOriginHandoffMessage,
  canonicalDestAckMessage,
  verifyOriginHandoff,
  verifyDestAck,
  handoffOf,
};
