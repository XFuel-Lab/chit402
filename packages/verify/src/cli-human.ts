/**
 * Human-first CLI lines for chit402-verify.
 * `--json` does not use this file. The headline stays the canonical verdict token.
 */

import { humanVerdictLines, overallLine, type VerifyVerdict } from './verdict.js';

const EM_DASH = '\u2014';

export type HumanReceiptFacts = {
  receiptId: string | null;
  amount: string | null;
  asset: string | null;
  rail: string | null;
  payee: string | null;
  issued: string | null;
};

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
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

function railFromRef(ref: unknown, network: unknown, chain: unknown): string | null {
  const refText = textOrNull(ref);
  if (refText) {
    if (refText.toLowerCase().startsWith('solana:')) return 'Solana';
    if (refText.toLowerCase().startsWith('base:')) return 'Base';
  }
  const named = textOrNull(network) || textOrNull(chain);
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
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }
  return null;
}

function paymentOf(receipt: Record<string, unknown>): Record<string, unknown> | null {
  const payment = receipt.payment;
  if (payment && typeof payment === 'object' && !Array.isArray(payment)) {
    return payment as Record<string, unknown>;
  }
  return null;
}

/** Display facts from a loaded receipt. Printed only after a passing verdict. */
export function receiptFactsFromDocument(receipt: unknown, verdict: VerifyVerdict): HumanReceiptFacts {
  const empty: HumanReceiptFacts = {
    receiptId: verdict.receipt_id,
    amount: null,
    asset: null,
    rail: null,
    payee: null,
    issued: null,
  };
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return empty;
  const row = receipt as Record<string, unknown>;
  const payment = paymentOf(row);
  const amount = formatUsdcAmount(
    row.amount_settled ?? payment?.settled_amount ?? row.amount_gross ?? payment?.gross_amount ?? row.amount,
  );
  const asset = textOrNull(row.asset) || textOrNull(payment?.asset) || (amount ? 'USDC' : null);
  const rail = railFromRef(payment?.ref ?? row.payment_tx, payment?.network ?? row.network, row.chain);
  const payee = textOrNull(row.pay_to) || textOrNull(payment?.payee) || textOrNull(row.payee);
  const issued = issuedFrom(row.issued_at ?? row.created_at ?? row.iat);
  return {
    receiptId: verdict.receipt_id || textOrNull(row.task_id) || textOrNull(row.receipt_id),
    amount,
    asset: asset && asset.toUpperCase() === 'USDC' ? 'USDC' : asset,
    rail,
    payee,
    issued,
  };
}

function checkWord(state: string | undefined): string {
  if (state === 'pass') return 'checked';
  if (state === 'fail') return 'failed';
  return 'not checked';
}

export function checkedSummaryLines(verdict: VerifyVerdict): string[] {
  const checks = verdict.checks;
  const checked: string[] = [];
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
    else skipped.push(`${label} ${checkWord(state)}`);
  }
  if (checks.payer === 'not_claimed') skipped.push('payer not claimed on this public receipt');
  const lines: string[] = [];
  if (checked.length) lines.push(`Checked: ${checked.join(', ')}.`);
  if (skipped.length) lines.push(`Not checked: ${skipped.join(', ')}.`);
  return lines;
}

function passingFacts(verdict: VerifyVerdict): boolean {
  return verdict.result === 'verified' || verdict.result === 'verified_public';
}

export function humanSummaryLines(verdict: VerifyVerdict, receipt?: unknown): string[] {
  const facts = receiptFactsFromDocument(receipt, verdict);
  const lines: string[] = [];
  if (facts.receiptId) lines.push(`Receipt: ${facts.receiptId}`);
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
  return lines;
}

function withoutEmDash(line: string): string {
  return line.split(EM_DASH).join('. ');
}

/**
 * CLI default output. The first line is the same token `humanVerdictLines`
 * prints. `--json` stays on the verdict object.
 */
export function humanCliLines(verdict: VerifyVerdict, receipt?: unknown): string[] {
  const base = humanVerdictLines(verdict);
  const headline = overallLine(verdict);
  const lines = [headline];
  for (const line of humanSummaryLines(verdict, receipt)) lines.push(withoutEmDash(line));
  for (const line of base.slice(1)) lines.push(withoutEmDash(line));
  if (verdict.result === 'could_not_check' && !lines.some((line) => /try again|re-run|pass the signed/i.test(line))) {
    lines.push('Try the check again after the missing piece is available.');
  }
  return lines;
}

export function humanCliError(message: string, nextStep: string | null): string[] {
  const lines = [withoutEmDash(message)];
  if (nextStep) lines.push(withoutEmDash(nextStep));
  return lines;
}
