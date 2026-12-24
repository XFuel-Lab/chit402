/**
 * Unified offline payer binding verification (Base + Solana).
 */

import { verifyBasePayer, type BasePayerVerification, type BaseReceiptFetcher } from './base-payer.js';
import { isCanonicalCompactEs256 } from './jws.js';
import {
  verifySolanaPayer,
  type SolanaPayerVerification,
  type SolanaRpcFetcher,
} from './solana-payer.js';
import {
  inspectReceiptTransferIx,
  transferIxFromPayment,
  verifySolanaTransferIxOnline,
  TRANSFER_IX_OFFLINE_LABEL,
  type SolanaFinalizedFetcher,
  type SolanaTransferIx,
} from './solana-transfer-ix.js';
import { isOffline } from './offline.js';

export type PayerRail = 'base' | 'solana' | 'unknown';

export interface PayerBindingVerification {
  checked: boolean;
  valid: boolean;
  rail: PayerRail;
  payerWallet?: string | null;
  paymentRef?: string | null;
  expectedAmount?: string | null;
  base?: BasePayerVerification;
  solana?: SolanaPayerVerification;
  reason?: string;
}

export interface ReceiptPayerClaims {
  payment?: {
    ref?: string | null;
    gross_amount?: string | null;
    settled_amount?: string | null;
    payee?: string | null;
    asset?: string | null;
    rail?: string | null;
    transfer_ix?: unknown;
  } | null;
  caller_binding?: {
    payer_wallet?: string | null;
  } | null;
}

export interface VerifyPayerBindingOptions {
  rpcUrl?: string;
  solanaRpcUrl?: string;
  fetchSolanaTransaction?: SolanaRpcFetcher;
  fetchSolanaTransactionFinalized?: SolanaFinalizedFetcher;
  fetchBaseReceipt?: BaseReceiptFetcher;
}

/** Decode the payload segment of a compact JWS (no signature check). */
export function decodeJwsPayload(jws: string): Record<string, unknown> | null {
  // A JWS the verifier would refuse as malformed_jws yields no claims.
  if (!isCanonicalCompactEs256(jws)) return null;
  const parts = jws.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface PaymentClaim {
  ref?: string | null;
  gross_amount?: string | null;
  settled_amount?: string | null;
  payee?: string | null;
  asset?: string | null;
  rail?: string | null;
  transfer_ix?: unknown;
}

function paymentClaims(payment: PaymentClaim | null | undefined): ReceiptPayerClaims['payment'] {
  const claims: NonNullable<ReceiptPayerClaims['payment']> = {
    ref: payment?.ref ?? null,
    gross_amount: payment?.gross_amount != null ? String(payment.gross_amount) : null,
    settled_amount: payment?.settled_amount != null ? String(payment.settled_amount) : null,
    payee: payment?.payee ?? null,
    asset: payment?.asset ?? null,
    rail: payment?.rail ?? null,
  };
  if (payment && Object.prototype.hasOwnProperty.call(payment, 'transfer_ix')) {
    claims.transfer_ix = payment.transfer_ix;
  }
  return claims;
}

/**
 * Payer facts from the JWS payload when one is present.
 * The outer `payment` / `caller_binding` copies are unsigned and are used only
 * when the receipt has no JWS. Callers that need verified facts must check the
 * issuer signature first; this decode does not itself prove the signature.
 */
export function receiptPayerClaimsFromEnvelope(receipt: {
  payment?: PaymentClaim | null;
  caller_binding?: { payer_wallet?: string | null } | null;
  issuer_signature?: { jws?: string } | null;
}): ReceiptPayerClaims {
  const jws = receipt.issuer_signature?.jws;
  if (jws) {
    const claims = decodeJwsPayload(jws);
    if (claims) {
      const payment = claims.payment as PaymentClaim | undefined;
      const callerBinding = claims.caller_binding as { payer_wallet?: string } | undefined;
      return {
        payment: paymentClaims(payment),
        caller_binding: callerBinding ?? null,
      };
    }
  }

  if (receipt.payment?.ref || receipt.caller_binding?.payer_wallet) {
    return {
      payment: paymentClaims(receipt.payment),
      caller_binding: receipt.caller_binding ?? null,
    };
  }

  return {
    payment: { ref: null, gross_amount: null, settled_amount: null, payee: null, asset: null, rail: null },
    caller_binding: null,
  };
}

function detectRail(paymentRef: string | null | undefined): PayerRail {
  if (!paymentRef) return 'unknown';
  const lower = paymentRef.toLowerCase();
  if (lower.startsWith('solana:')) return 'solana';
  if (lower.startsWith('base:') || lower.startsWith('base-sepolia:') || lower.startsWith('eip155:')) {
    return 'base';
  }
  return 'unknown';
}

/**
 * Verify caller_binding.payer_wallet against on-chain settlement in payment.ref.
 */
export async function verifyPayerBinding(
  claims: ReceiptPayerClaims,
  options: VerifyPayerBindingOptions = {},
): Promise<PayerBindingVerification> {
  const paymentRef = claims.payment?.ref ?? null;
  const payerWallet = claims.caller_binding?.payer_wallet ?? null;
  const grossAmount = claims.payment?.gross_amount ?? null;
  const payee = claims.payment?.payee ?? null;
  const asset = claims.payment?.asset ?? null;
  const rail = detectRail(paymentRef);

  if (!paymentRef) {
    return { checked: false, valid: false, rail, reason: 'no_payment_ref' };
  }
  if (!payerWallet) {
    return { checked: false, valid: false, rail, paymentRef, reason: 'no_payer_wallet' };
  }
  if (grossAmount == null || grossAmount === '') {
    return { checked: false, valid: false, rail, paymentRef, payerWallet, reason: 'no_gross_amount' };
  }

  const transferIx = transferIxFromPayment(claims.payment);
  if (transferIx !== undefined) {
    const inspected = inspectReceiptTransferIx({
      paymentRef,
      asset,
      signedTransferIx: transferIx,
      outerTransferIx: undefined,
    });
    if (!inspected.ok || !inspected.locator) {
      return {
        checked: true,
        valid: false,
        rail: rail === 'unknown' && typeof paymentRef === 'string' && paymentRef.startsWith('solana-devnet:') ? 'solana' : rail,
        payerWallet,
        paymentRef,
        expectedAmount: grossAmount,
        reason: inspected.reason || 'transfer_ix_malformed',
      };
    }
    if (isOffline()) {
      return {
        checked: false,
        valid: false,
        rail: 'solana',
        payerWallet,
        paymentRef,
        expectedAmount: grossAmount,
        reason: TRANSFER_IX_OFFLINE_LABEL,
      };
    }
    if (!payee) {
      return { checked: false, valid: false, rail: 'solana', paymentRef, payerWallet, expectedAmount: grossAmount, reason: 'no_payee' };
    }
    const chain = await verifySolanaTransferIxOnline({
      paymentRef: paymentRef!,
      locator: inspected.locator as SolanaTransferIx,
      settledAmount: claims.payment?.settled_amount ?? grossAmount,
      payerWallet,
      payee,
      rpcUrl: options.solanaRpcUrl || options.rpcUrl,
      fetchTransaction: options.fetchSolanaTransactionFinalized,
    });
    return {
      checked: chain.checked,
      valid: chain.valid,
      rail: 'solana',
      payerWallet,
      paymentRef,
      expectedAmount: claims.payment?.settled_amount ?? grossAmount,
      reason: chain.reason ?? undefined,
    };
  }

  if (rail === 'solana') {
    const solana = await verifySolanaPayer({
      paymentRef,
      payerWallet,
      grossAmount,
      payee,
      rpcUrl: options.solanaRpcUrl || options.rpcUrl,
      fetchTransaction: options.fetchSolanaTransaction,
    });
    return {
      checked: solana.checked,
      valid: solana.valid,
      rail: 'solana',
      payerWallet,
      paymentRef,
      expectedAmount: grossAmount,
      solana,
      reason: solana.reason,
    };
  }

  if (rail === 'base') {
    if (!payee) {
      return { checked: false, valid: false, rail, paymentRef, payerWallet, expectedAmount: grossAmount, reason: 'no_payee' };
    }
    if (!asset) {
      return { checked: false, valid: false, rail, paymentRef, payerWallet, expectedAmount: grossAmount, reason: 'no_asset' };
    }
    const base = await verifyBasePayer({
      paymentRef,
      payerWallet,
      grossAmount,
      payee,
      asset,
      rpcUrl: options.rpcUrl,
      fetchReceipt: options.fetchBaseReceipt,
    });
    return {
      checked: base.checked,
      valid: base.valid,
      rail: 'base',
      payerWallet,
      paymentRef,
      expectedAmount: grossAmount,
      base,
      reason: base.reason,
    };
  }

  return {
    checked: false,
    valid: false,
    rail: 'unknown',
    payerWallet,
    paymentRef,
    expectedAmount: grossAmount,
    reason: `unsupported_payment_ref: ${paymentRef}`,
  };
}

export type PayerCheckOutcome = 'pass' | 'fail' | 'unchecked';

/**
 * A decisive mismatch is `fail` (the chain answered and disagreed).
 * Anything else that is not a pass was not checked: timeout, null, throw,
 * a missing field, or a rail this verifier cannot read.
 */
const PAYER_MISMATCH = [
  /^transferred_\d+_lt_expected_\d+$/,
  /^payee_mismatch:/,
  /^no_usdc_transfer_from_/,
  /^no_usdc_transfer_of_/,
  /^asset_mismatch:/,
  /^payer_mismatch:/,
  /^transaction_reverted$/,
  /^transaction_failed$/,
  /^transfer_ix_/,
];

export function payerCheckOutcome(input: {
  valid?: boolean;
  reason?: string | null;
}): PayerCheckOutcome {
  if (input.valid === true) return 'pass';
  const reason = input.reason || '';
  if (reason === 'transfer_ix_signed_not_chain_checked' || reason === 'transfer_ix_inner_instructions_missing') {
    return 'unchecked';
  }
  if (PAYER_MISMATCH.some((pattern) => pattern.test(reason))) return 'fail';
  return 'unchecked';
}
