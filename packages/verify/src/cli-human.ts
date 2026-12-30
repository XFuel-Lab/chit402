/**
 * Human-first CLI lines for chit402-verify.
 * `--json` does not use this file. The headline stays the canonical verdict token.
 */

import { decodeJwsPayload } from './payer.js';
import { parsePublicAttestation } from './public-attestation.js';
import { sidecarDigestLines } from './sidecar-receipt.js';
import { humanVerdictLines, overallLine, type VerifyVerdict } from './verdict.js';

const EM_DASH = '\u2014';

/** Base USDC contracts. Hex addresses compare without regard to case. */
const BASE_USDC_ASSETS = new Set([
  'usdc',
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
]);

/** Solana USDC mints. Base58 is case-sensitive. */
const SOLANA_USDC_ASSETS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr',
]);

export type HumanReceiptFacts = {
  receiptId: string | null;
  amount: string | null;
  asset: string | null;
  rail: string | null;
  payee: string | null;
  issued: string | null;
};

/**
 * Strip terminal escape sequences, control characters, and Unicode bidi
 * overrides from a value before it is printed.
 */
export function sanitizePrinted(value: string): string {
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b./g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function printedText(value: unknown): string | null {
  const text = textOrNull(value);
  if (!text) return null;
  const clean = sanitizePrinted(text).trim();
  return clean === '' ? null : clean;
}

function atomicUsdc(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) return value.trim();
  return null;
}

/** Format an atomic USDC integer as a decimal USDC amount. */
export function formatUsdcAmount(atomic: unknown): string | null {
  const raw = atomicUsdc(atomic);
  if (raw == null) return null;
  const value = BigInt(raw);
  const whole = value / 1_000_000n;
  const frac = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole.toString()}.${frac} USDC` : `${whole.toString()} USDC`;
}

function isUsdcAsset(asset: string | null): boolean {
  if (asset == null || asset === '') return true;
  if (SOLANA_USDC_ASSETS.has(asset)) return true;
  return BASE_USDC_ASSETS.has(asset.toLowerCase());
}

/** Print a settled amount. USDC uses six decimals. Any other asset keeps its own label. */
export function formatReceiptAmount(atomic: unknown, asset: unknown): string | null {
  const label = printedText(asset);
  if (isUsdcAsset(label)) return formatUsdcAmount(atomic);
  const raw = atomicUsdc(atomic);
  if (raw == null) return label;
  return `${raw} ${label}`;
}

function railFromRef(ref: unknown, network: unknown, chain: unknown): string | null {
  const refText = printedText(ref);
  if (refText) {
    if (refText.toLowerCase().startsWith('solana:')) return 'Solana';
    if (refText.toLowerCase().startsWith('base:')) return 'Base';
  }
  const named = printedText(network) || printedText(chain);
  if (!named) return null;
  const lower = named.toLowerCase();
  if (lower === 'solana' || lower.startsWith('solana:')) return 'Solana';
  if (lower === 'base' || lower === 'eip155:8453') return 'Base';
  return named;
}

function issuedFrom(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
    return printedText(value);
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function paymentOf(claims: Record<string, unknown>): Record<string, unknown> | null {
  return asRecord(claims.payment);
}

/**
 * Signed claims from the document the passing verdict actually checked.
 * A public verdict reads the public attestation. A holder verdict reads
 * the issuer JWS. Outer JSON copies are ignored.
 */
function signedClaimsFromReceipt(receipt: Record<string, unknown>, verdict: VerifyVerdict): Record<string, unknown> | null {
  if (verdict.result === 'verified_public') {
    const attestation = asRecord(receipt.public_attestation);
    if (!attestation || typeof attestation.jws !== 'string') return null;
    const parsed = parsePublicAttestation(attestation.jws);
    if (parsed.ok && parsed.claims) return parsed.claims as unknown as Record<string, unknown>;
    return null;
  }
  if (verdict.result === 'verified') {
    const issuer = asRecord(receipt.issuer_signature);
    if (issuer && typeof issuer.jws === 'string') return decodeJwsPayload(issuer.jws);
  }
  return null;
}

function passingFacts(verdict: VerifyVerdict): boolean {
  return verdict.result === 'verified' || verdict.result === 'verified_public';
}

/** Display facts from verified signed claims. Printed only after a passing verdict. */
export function receiptFactsFromDocument(receipt: unknown, verdict: VerifyVerdict): HumanReceiptFacts {
  const empty: HumanReceiptFacts = {
    receiptId: printedText(verdict.receipt_id),
    amount: null,
    asset: null,
    rail: null,
    payee: null,
    issued: null,
  };
  if (!passingFacts(verdict)) return empty;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return empty;
  const claims = signedClaimsFromReceipt(receipt as Record<string, unknown>, verdict);
  if (!claims) return empty;
  const payment = paymentOf(claims);
  const assetRaw = printedText(payment?.asset) || printedText(claims.asset);
  const amount = formatReceiptAmount(
    payment?.settled_amount ?? claims.amount_settled ?? payment?.gross_amount ?? claims.amount_gross,
    assetRaw,
  );
  const asset = isUsdcAsset(assetRaw) ? (amount ? 'USDC' : assetRaw) : assetRaw;
  const rail = railFromRef(payment?.ref ?? claims.payment_tx, payment?.network, claims.chain);
  const payee = printedText(payment?.payee) || printedText(claims.pay_to);
  const issued = issuedFrom(claims.issued_at ?? claims.iat);
  return {
    receiptId: printedText(verdict.receipt_id),
    amount,
    asset: asset && asset.toUpperCase() === 'USDC' ? 'USDC' : asset,
    rail,
    payee,
    issued,
  };
}

export function checkedSummaryLines(verdict: VerifyVerdict): string[] {
  const checks = verdict.checks;
  const checked: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  const rows: Array<[string, string | undefined]> = [
    ['issuer signature', checks.signature],
    ['signing key window', checks.key_window],
    ['payment', checks.payment_binding],
    ['public log', checks.log_inclusion],
    ['on-chain anchor', checks.anchor],
    ['receipt shape', checks.shape],
  ];
  for (const [label, state] of rows) {
    if (state === 'pass') checked.push(label);
    else if (state === 'fail') failed.push(label);
    else skipped.push(label);
  }
  if (checks.payer === 'not_claimed') skipped.push('payer not claimed on this public receipt');
  const lines: string[] = [];
  if (checked.length) lines.push(`Checked: ${checked.join(', ')}.`);
  if (failed.length) lines.push(`Failed: ${failed.join(', ')}.`);
  if (skipped.length) lines.push(`Not checked: ${skipped.join(', ')}.`);
  return lines;
}

export function humanSummaryLines(verdict: VerifyVerdict, receipt?: unknown): string[] {
  const facts = receiptFactsFromDocument(receipt, verdict);
  const lines: string[] = [];
  if (passingFacts(verdict) && facts.receiptId) lines.push(`Receipt: ${facts.receiptId}`);
  if (passingFacts(verdict)) {
    if (facts.amount || facts.rail) {
      const rail = facts.rail ? ` on ${facts.rail}` : '';
      if (facts.amount) lines.push(`Amount: ${facts.amount}${rail}`);
      else if (facts.rail) lines.push(`Rail: ${facts.rail}`);
    }
    if (facts.payee) lines.push(`Payee: ${facts.payee}`);
    if (facts.issued) lines.push(`Issued: ${facts.issued}`);
  }
  lines.push(...checkedSummaryLines(verdict));
  return lines.map((line) => sanitizePrinted(line));
}

function withoutEmDash(line: string): string {
  return line.split(EM_DASH).join('. ');
}

function printedLine(line: string): string {
  return sanitizePrinted(withoutEmDash(line));
}

/**
 * CLI default output. The first line is the same token `humanVerdictLines`
 * prints. `--json` stays on the verdict object.
 */
export function humanCliLines(verdict: VerifyVerdict, receipt?: unknown): string[] {
  const base = humanVerdictLines(verdict);
  const headline = overallLine(verdict);
  const lines = [headline];
  for (const line of humanSummaryLines(verdict, receipt)) lines.push(printedLine(line));
  for (const line of base.slice(1)) lines.push(printedLine(line));
  for (const line of sidecarDigestLines(verdict.sidecar_digests)) lines.push(printedLine(line));
  if (verdict.result === 'could_not_check' && verdict.reason !== 'sidecar_reported' && !lines.some((line) => /try again|re-run|pass the signed/i.test(line))) {
    lines.push('Try the check again after the missing piece is available.');
  }
  return lines.map((line) => sanitizePrinted(line));
}

export function humanCliError(message: string, nextStep: string | null): string[] {
  const lines = [printedLine(message)];
  if (nextStep) lines.push(printedLine(nextStep));
  return lines;
}
