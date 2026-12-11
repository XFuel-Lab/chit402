/**
 * Shared response + error formatting for MCP tools.
 *
 * Every tool returns BOTH a human-readable `text` block and machine-readable
 * `structuredContent` (the raw JSON), so MCP clients can render either.
 */
import { XFuelApiError } from 'xfuel-sdk';
import { pendingStatementCopies } from './receipt-fields.js';

const COPY_CAP = 200;

function safeCopy(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f) || code === 0x2028 || code === 0x2029) continue;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    if ((code >= 0x200b && code <= 0x200f) || code === 0x061c || code === 0xfeff) continue;
    out += ch;
    if (out.length >= COPY_CAP) break;
  }
  return out;
}

const PENDING_LINE = 'PENDING: signed promise, still awaiting an anchor. signature not checked here.';
const HELD_LINE = 'payment received; the completion cannot be resent; do not pay again; fetch the statement from verify_url with the original payment header';

function pendingStatementText(structured: Record<string, unknown>): string | null {
  const copies = pendingStatementCopies(structured);
  if (!copies) return null;
  const parts = [
    copies.pending_id ? `pending_id ${safeCopy(copies.pending_id)} (not checked, unsigned copy)` : '',
    copies.deadline ? `deadline ${safeCopy(copies.deadline)} (not checked, unsigned copy)` : '',
    copies.verify_url ? `verify_url ${safeCopy(copies.verify_url)} (not checked, unsigned copy)` : '',
  ].filter(Boolean);
  return `${PENDING_LINE} ${parts.join('; ')}. Check it with chit402-verify.`;
}

/** Cap response size so a huge payload never blows out the client context. */
export const CHARACTER_LIMIT = 20_000;

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** MCP CallToolResult carries an open index signature. */
  [x: string]: unknown;
}

/** Success result: pretty JSON text + structured payload. */
export function ok(structured: Record<string, unknown>, summary?: string): ToolResult {
  let json = JSON.stringify(structured, null, 2);
  if (json.length > CHARACTER_LIMIT) {
    json = json.slice(0, CHARACTER_LIMIT) + '\n… (truncated)';
  }
  const pendingText = pendingStatementText(structured);
  const text = pendingText ? `${pendingText}\n\n${json}` : (summary ? `${summary}\n\n${json}` : json);
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
  };
}

/** Error result: a clear, actionable message. Never throws. */
export function fail(message: string): ToolResult {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

/** Shared hold sentence for describeError and the stamp/pay tools. */
export function describeHold(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const body = data as { pending_id?: unknown; verify_url?: unknown; status?: unknown; message?: unknown; code?: unknown };
  if (body.code === 'payment_outcome_held') return HELD_LINE;
  const pendingId = typeof body.pending_id === 'string' ? safeCopy(body.pending_id) : '';
  if (!pendingId) {
    return body.message === 'Do not pay again.' ? 'Do not pay again.' : null;
  }
  const refund = body.status === 'refund_owed';
  const url = typeof body.verify_url === 'string' ? body.verify_url : '';
  const urlPart = url ? ` verify_url: ${safeCopy(url)}.` : '';
  return refund
    ? `Refund owed. Do not pay again. pending_id: ${pendingId}.${urlPart}`
    : `Payment is pending. Do not pay again. pending_id: ${pendingId}.${urlPart}`;
}

function pendingIdOf(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const id = (raw as { pending_id?: unknown }).pending_id;
  return typeof id === 'string' ? id : '';
}

function verifyUrlOf(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const url = (raw as { verify_url?: unknown }).verify_url;
  return typeof url === 'string' ? url : '';
}

/** Turn any thrown value into a concise, actionable message. */
export function describeError(err: unknown): string {
  if (err instanceof XFuelApiError) {
    const base = `Chit402 API ${err.status || ''} ${err.code}: ${err.message}`.replace(/\s+/g, ' ').trim();
    const details = err.details?.length ? ` (${err.details.join('; ')})` : '';
    // Code-specific checks first. Several of these carry status 0, so they must
    // precede the generic status-0 (network) branch below.
    if (err.code === 'polling_timeout') {
      return `${base}${details}. The task has not settled yet; check the receipt again in a moment.`;
    }
    const raw = err.body;
    const named = err as { pendingId?: unknown; verifyUrl?: unknown };
    const held = describeHold(raw) || describeHold({
      pending_id: typeof named.pendingId === 'string' ? named.pendingId : undefined,
      verify_url: typeof named.verifyUrl === 'string' ? named.verifyUrl : undefined,
      status: err.code === 'refund_owed' ? 'refund_owed' : undefined,
    });
    if (held) return `${base}${details}. ${held}`;
    if (err.status === 402 || err.code === 'payment_rejected') {
      return `${base}${details}. No payment was accepted; check the quote and your caps before paying.`;
    }
    // Transport-level failures surface as status 0 / network_error in the SDK.
    if (err.status === 0 || err.code === 'network_error') {
      return `${base}${details}. could not reach the Chit402 API (network/timeout). Check CHIT402_API_URL or XFUEL_API_URL and connectivity.`;
    }
    if (err.status === 400 || err.code === 'validation_error') {
      return `${base}${details}. invalid request; fix the flagged fields and retry.`;
    }
    if (err.status === 401) return `${base}${details}. Check CHIT402_API_KEY or XFUEL_API_KEY.`;
    if (err.status === 429) return `${base}${details}. rate limited; slow down or use a private API key.`;
    if (err.status === 404) return `${base}${details}. Resource not found (check the id).`;
    if (err.status >= 500) return `${base}${details}. The Chit402 API had a server error; retry shortly.`;
    return `${base}${details}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
