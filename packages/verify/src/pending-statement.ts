/**
 * Signed pending statement (chit402.cs2.pending.v1).
 *
 * The statement is a promise that an anchor is still to come. It is not a
 * receipt. Exit 0 is only the released receipt, when one is presented and
 * it verifies on its own. A statement by itself is exit 2.
 *
 * Chain reads use the caller's RPC. This module does not call the Chit402 API
 * and does not fetch verify_url.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  historyRowMatchesKid,
  resolveIssuerHistory,
  issuerKeyWindow,
  type IssuerHistoryDocument,
} from './issuer-history.js';
import { DEFAULT_TRUSTED_ISSUER_KIDS, isEs256PublicJwk, type Es256Jwk } from './jws.js';
import { jsonRpc } from './rpc-deadline.js';
import { carryTestSnapshot, readTestSnapshot } from './internal/test-seam.js';
import type { VerifyVerdict } from './verdict.js';
import { jsonHasDuplicateKeys } from './v13/json-keys.js';
import { V13_RPC_DEFAULTS } from './v13/rpc-defaults.js';
import { isExactV13Receipt, isServedShape, verifyV13Document } from './v13/verify.js';

export const PENDING_SCHEMA = 'chit402.cs2.pending.v1';
export const PENDING_TYP = 'chit402-pending-anchor+jwt';

const PAYLOAD_KEYS = [
  'schema',
  'state',
  'pending_id',
  'payment',
  'finality',
  'cs2_leaf_hash',
  'hour_start',
  'anchor_deadline',
  'iat',
] as const;

const PAYMENT_KEYS = ['chain_id', 'tx_hash', 'local_log_index', 'amount', 'pay_to'] as const;

const FORBIDDEN_PAYLOAD_KEYS = [
  'v',
  'payload_version',
  'task_id',
  'receipt_id',
  'epoch',
  'root',
  'anchor_status',
  'payment_finality',
  'from',
  'log_head',
] as const;

const ENVELOPE_KEYS = ['schema', 'pending_id', 'state', 'anchor_deadline', 'verify_url', 'jws'] as const;

const HEADER_KEYS = ['alg', 'typ', 'kid'] as const;

/** Statement alone is exit 2. A clock does not move this to exit 1 or 0. */
const ALONE_EXIT: 0 | 1 | 2 = 2;
/** Past the deadline, still exit 2. The clock only changes the reason. */
const OVERDUE_EXIT: 0 | 1 | 2 = 2;
/** A late anchor on a verifying receipt stays exit 0. */
const LATE_EXIT: 0 | 1 | 2 = 0;
/** A stripped signature is a definite failure. */
const STRIPPED_EXIT: 0 | 1 | 2 = 1;
/** A bare compact JWS is not a statement file. */
const BARE_EXIT: 0 | 1 | 2 = 2;

const PENDING_ID = /^[0-9a-f]{32}$/;
const LEAF_HEX = /^[0-9a-f]{64}$/;
const TX_HASH = /^0x[0-9a-f]{64}$/;
const PAY_TO = /^0x[0-9a-f]{40}$/;
const AMOUNT = /^(0|[1-9][0-9]*)$/;

type LeafResult = { ok: true; hash: Uint8Array } | { ok: false; reason: string };

let coreLeaf: ((data: Uint8Array) => LeafResult) | null = null;

async function coreLeafHash(line: Uint8Array): Promise<LeafResult> {
  if (!coreLeaf) {
    const href = pathToFileURL(join(dirname(__filename), '../vendor/cs2-core/merkle/index.js')).href;
    const mod = await import(href) as { leafHash: (data: Uint8Array) => LeafResult };
    coreLeaf = mod.leafHash;
  }
  return coreLeaf(line);
}

const leafOf = coreLeafHash;

const UNSIGNED_CAP = 200;

/** Drop controls and newlines so a copy cannot forge a verdict line. */
function safeUnsigned(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f) || code === 0x2028 || code === 0x2029) continue;
    out += ch;
    if (out.length >= UNSIGNED_CAP) break;
  }
  return out;
}

export interface PendingReadOptions {
  version: string;
  now?: number;
  releasedPath?: string | null;
  releasedText?: string | null;
  issuerHistoryBytes?: string | null;
  trustedKids?: readonly string[];
  rpcUrl?: string | null;
  rpcUrls?: readonly string[] | null;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  snapshotOptions?: unknown;
}

interface StatementPayload {
  schema: string;
  state: string;
  pending_id: string;
  payment: {
    chain_id: number;
    tx_hash: string;
    local_log_index: number;
    amount: string;
    pay_to: string;
  };
  finality: string;
  cs2_leaf_hash: string;
  hour_start: number;
  anchor_deadline: number;
  iat: number;
}

function safeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function checks(over: Partial<VerifyVerdict['checks']> = {}): VerifyVerdict['checks'] {
  return {
    signature: 'could_not_check',
    key_window: 'could_not_check',
    payment_binding: 'could_not_check',
    log_inclusion: 'could_not_check',
    anchor: 'could_not_check',
    shape: 'could_not_check',
    ...over,
  };
}

function historyOf(resolved: {
  source: VerifyVerdict['history']['source'];
  headHash: string | null;
  entryCount: number;
  asOf: string | null;
} | null): VerifyVerdict['history'] {
  if (!resolved || !resolved.source) {
    return { source: null, head_hash: null, entry_count: null, as_of: null };
  }
  return {
    source: resolved.source,
    head_hash: resolved.headHash,
    entry_count: resolved.entryCount,
    as_of: resolved.asOf,
  };
}

function statementVerdict(input: {
  version: string;
  result: VerifyVerdict['result'];
  exit: 0 | 1 | 2;
  reason: string;
  message: string;
  next_step?: string | null;
  check?: Partial<VerifyVerdict['checks']>;
  history?: VerifyVerdict['history'];
  prints?: string[];
  deadline_passed?: true;
  anchored_late?: true;
}): VerifyVerdict {
  const verdict: VerifyVerdict = {
    result: input.result,
    exit_code: input.exit,
    reason: input.reason,
    message: input.message,
    next_step: input.next_step ?? null,
    receipt_id: null,
    display_id: null,
    payload_version: null,
    checks: checks(input.check),
    history: input.history ?? { source: null, head_hash: null, entry_count: null, as_of: null },
    log: null,
    prints: input.prints ?? [],
    verifier: { name: 'chit402-verify', version: input.version },
  };
  if (input.deadline_passed) verdict.deadline_passed = true;
  if (input.anchored_late) verdict.anchored_late = true;
  return verdict;
}

export function envelopeOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.schema === PENDING_SCHEMA) return obj;
  // A v13 receipt keeps its own check. An extra chit402_pending key is unsigned.
  if (isExactV13Receipt(obj)) return null;
  const nested = obj.chit402_pending;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const row = nested as Record<string, unknown>;
    if (row.schema === PENDING_SCHEMA) return row;
  }
  return null;
}

export function pendingSchemaOf(value: unknown): string | null {
  return envelopeOf(value) ? PENDING_SCHEMA : null;
}

export function isBarePendingJws(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('{') || /\s/.test(trimmed)) return false;
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0 || !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { typ?: unknown; alg?: unknown };
    if (!header || typeof header !== 'object') return false;
    if (header.typ === PENDING_TYP) return true;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { schema?: unknown };
    return !!payload && payload.schema === PENDING_SCHEMA;
  } catch {
    return false;
  }
}

export function barePendingVerdict(version: string): VerifyVerdict {
  return statementVerdict({
    version,
    result: 'could_not_check',
    exit: BARE_EXIT,
    reason: 'could_not_check',
    message: 'Wrap it in the pending-statement envelope. A bare signature is not a statement file.',
    next_step: 'Save the pending-statement envelope and pass that file.',
    check: { shape: 'fail' },
  });
}

async function unsignedPrints(envelope: Record<string, unknown>, holder: unknown): Promise<string[]> {
  const lines: string[] = [];
  const shownUrl = safeUnsigned(typeof envelope.verify_url === 'string' ? envelope.verify_url : '');
  if (shownUrl) lines.push(`verify_url (not checked, unsigned copy): ${shownUrl}`);
  const names: string[] = [];
  if (holder && holder !== envelope && typeof holder === 'object' && !Array.isArray(holder)) {
    for (const key of Object.keys(holder as Record<string, unknown>)) {
      if (key !== 'chit402_pending') names.push(key);
    }
  }
  for (const key of Object.keys(envelope)) {
    if (!(ENVELOPE_KEYS as readonly string[]).includes(key)) names.push(key);
  }
  const extras = names.map((key) => safeUnsigned(key)).filter((key) => key !== '');
  if (extras.length > 0) lines.push(`not checked (unsigned): ${extras.join(', ')}`);
  return lines;
}

function copiesDiffer(envelope: Record<string, unknown>, payload: StatementPayload): boolean {
  return envelope.state !== payload.state
    || envelope.anchor_deadline !== payload.anchor_deadline
    || envelope.pending_id !== payload.pending_id;
}

function schemaProblem(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  const row = payload as Record<string, unknown>;
  if (FORBIDDEN_PAYLOAD_KEYS.some((key) => Object.prototype.hasOwnProperty.call(row, key))) {
    return 'The statement carries a field it must not carry.';
  }
  const keys = Object.keys(row);
  if (keys.length !== PAYLOAD_KEYS.length || PAYLOAD_KEYS.some((key, index) => keys[index] !== key)) {
    return 'The statement fields are not the signed set, in order.';
  }
  if (row.schema !== PENDING_SCHEMA || row.state !== 'pending_anchor') {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (typeof row.pending_id !== 'string' || !PENDING_ID.test(row.pending_id)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (row.finality !== 'pending' && row.finality !== 'final') {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (typeof row.cs2_leaf_hash !== 'string' || !LEAF_HEX.test(row.cs2_leaf_hash)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (!safeInt(row.hour_start) || !safeInt(row.anchor_deadline) || !safeInt(row.iat)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (row.anchor_deadline < row.iat) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (row.hour_start > row.iat) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (row.anchor_deadline - row.hour_start < 7200) {
    return 'The pending statement does not match the signed statement rules.';
  }
  const payment = row.payment;
  if (!payment || typeof payment !== 'object' || Array.isArray(payment)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  const pay = payment as Record<string, unknown>;
  const payKeys = Object.keys(pay);
  if (payKeys.length !== PAYMENT_KEYS.length || PAYMENT_KEYS.some((key, index) => payKeys[index] !== key)) {
    return 'The statement fields are not the signed set, in order.';
  }
  if (Object.prototype.hasOwnProperty.call(pay, 'from')) {
    return 'The statement carries a field it must not carry.';
  }
  if (!safeInt(pay.chain_id) || pay.chain_id <= 0) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (typeof pay.tx_hash !== 'string' || !TX_HASH.test(pay.tx_hash)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (!safeInt(pay.local_log_index)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (typeof pay.amount !== 'string' || !AMOUNT.test(pay.amount)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  if (typeof pay.pay_to !== 'string' || !PAY_TO.test(pay.pay_to)) {
    return 'The pending statement does not match the signed statement rules.';
  }
  return null;
}

function asPayload(value: unknown): StatementPayload | null {
  if (schemaProblem(value)) return null;
  return value as StatementPayload;
}

function hexQty(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function urlsFor(chainId: number, options: PendingReadOptions): string[] {
  if (options.rpcUrls && options.rpcUrls.length > 0) {
    return options.rpcUrls.map((item) => item.trim()).filter((item) => item !== '');
  }
  if (typeof options.rpcUrl === 'string' && options.rpcUrl.trim() !== '') return [options.rpcUrl.trim()];
  return [...(V13_RPC_DEFAULTS[chainId] ?? [])];
}

const RPC_MESSAGE: Record<string, string> = {
  rpc_unconfigured: 'No RPC is configured for this payment chain. The payment block was not checked.',
  rpc_unreachable: 'The RPC did not answer. The receipt could not be checked.',
  rpc_disagreement: 'The RPCs did not agree. The receipt could not be checked.',
  block_not_final: 'The payment block is not final.',
  finality_unavailable: 'The finalized head could not be read.',
};

type RpcAnswer = { ok: true; value: unknown } | { ok: false; value: null };

async function callRpc(url: string, method: string, params: unknown[]): Promise<RpcAnswer> {
  try {
    const value = await jsonRpc(url, method, params);
    return { ok: true, value };
  } catch {
    return { ok: false, value: null };
  }
}

function hexText(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/** Fields the decision reads. Extra provider fields are ignored. */
function needed(method: string, value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (method === 'eth_getTransactionReceipt') {
    return `receipt:${hexText(row.blockHash)}:${hexText(row.blockNumber)}`;
  }
  return `block:${hexText(row.hash)}:${hexText(row.number)}:${hexText(row.timestamp)}`;
}

async function agreed(
  urls: readonly string[],
  method: string,
  params: unknown[],
  chainId: number,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: string; value: null }> {
  const list = [...new Set(urls.map((item) => item.trim()).filter((item) => item !== ''))];
  if (list.length < 2) return { ok: false, reason: 'rpc_unconfigured', value: null };
  const ids = await Promise.all(list.map((url) => callRpc(url, 'eth_chainId', [])));
  if (ids.some((item) => !item.ok)) return { ok: false, reason: 'rpc_unreachable', value: null };
  if (ids.some((item) => hexQty(item.value) !== chainId)) {
    return { ok: false, reason: 'rpc_disagreement', value: null };
  }
  if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
    return agreedFinalized(list);
  }
  let settled: RpcAnswer[];
  try {
    settled = await Promise.all(list.map((url) => callRpc(url, method, params)));
  } catch {
    return { ok: false, reason: 'rpc_unreachable', value: null };
  }
  if (method === 'eth_getTransactionReceipt' && settled.every((item) => item.ok && item.value == null)) {
    return { ok: true, value: null };
  }
  if (settled.some((item) => !item.ok || item.value == null)) {
    return { ok: false, reason: 'rpc_unreachable', value: null };
  }
  const projected = settled.map((item) => needed(method, item.value));
  if (projected.some((item) => item == null || item.endsWith('::') || item === 'receipt::')) {
    return { ok: false, reason: 'finality_unavailable', value: null };
  }
  const first = projected[0];
  if (projected.some((item) => item !== first)) return { ok: false, reason: 'rpc_disagreement', value: null };
  return { ok: true, value: settled[0].value };
}

/** Two honest heads one block apart use the lower finalized number. */
async function agreedFinalized(
  list: string[],
): Promise<{ ok: true; value: unknown } | { ok: false; reason: string; value: null }> {
  const heads = await Promise.all(list.map((url) => callRpc(url, 'eth_getBlockByNumber', ['finalized', false])));
  if (heads.some((item) => !item.ok || item.value == null || typeof item.value !== 'object')) {
    return { ok: false, reason: 'rpc_unreachable', value: null };
  }
  const numbers = heads.map((item) => hexQty((item.value as { number?: unknown }).number));
  if (numbers.some((item) => item == null)) return { ok: false, reason: 'finality_unavailable', value: null };
  const min = Math.min(...(numbers as number[]));
  const tag = `0x${min.toString(16)}`;
  const blocks = await Promise.all(list.map((url) => callRpc(url, 'eth_getBlockByNumber', [tag, false])));
  if (blocks.some((item) => !item.ok || item.value == null)) {
    return { ok: false, reason: 'rpc_unreachable', value: null };
  }
  const hashes = blocks.map((item) => hexText((item.value as { hash?: unknown }).hash));
  if (hashes.some((item) => item === '' || item !== hashes[0])) {
    return { ok: false, reason: 'rpc_disagreement', value: null };
  }
  return { ok: true, value: { number: tag, hash: hashes[0] } };
}

function rpcFail(reason: string, version: string, history: VerifyVerdict['history'], prints: string[]): VerifyVerdict {
  return statementVerdict({
    version,
    result: 'could_not_check',
    exit: 2,
    reason,
    message: RPC_MESSAGE[reason] || 'The RPC did not answer. The receipt could not be checked.',
    next_step: 'Re-run when the anchor and the chain can be read.',
    history,
    prints,
    check: { signature: 'pass', key_window: 'pass', shape: 'pass' },
  });
}

function jwkForKid(doc: IssuerHistoryDocument, kid: string): Es256Jwk | null {
  const matches = (doc.entries || []).filter((row) => historyRowMatchesKid(row, kid));
  if (!matches.length) return null;
  const jwk = matches[matches.length - 1]?.jwk;
  if (!isEs256PublicJwk(jwk)) return null;
  return jwk;
}

function lineBytes(receipt: unknown): Uint8Array | null {
  if (!receipt || typeof receipt !== 'object') return null;
  const line = (receipt as { line?: unknown }).line;
  if (typeof line !== 'string') return null;
  const lineBody = line.startsWith('0x') ? line.slice(2) : line;
  if (!/^[0-9a-f]{2048}$/.test(lineBody)) return null;
  return new Uint8Array(Buffer.from(lineBody, 'hex'));
}

function bytesHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

async function paymentOf(line: Uint8Array): Promise<Record<string, unknown> | null> {
  const href = pathToFileURL(join(dirname(__filename), '../vendor/cs2-core/line/index.mjs')).href;
  const mod = await import(href) as {
    decodeLine: (value: Uint8Array) => { ok: boolean; payment?: Record<string, unknown> };
    paymentOffsets: () => Array<[string, number, number]>;
    LAYOUT: { payment: number };
  };
  const decoded = mod.decodeLine(line);
  if (decoded.ok && decoded.payment) return decoded.payment;
  // A v13 receipt stores algorithm 0 and a zero sigma. decodeLine rejects that
  // sigma. The payment half is earlier in the line, so the same field map
  // still yields the signed payment.
  const base = mod.LAYOUT.payment;
  if (!Number.isInteger(base) || line.length < base) return null;
  const out: Record<string, unknown> = {};
  for (const [name, at, size] of mod.paymentOffsets()) {
    const start = base + at;
    const slice = line.subarray(start, start + size);
    if (slice.length !== size) return null;
    if (size <= 4) {
      let n = 0;
      for (const b of slice) n = n * 256 + b;
      out[name] = n;
    } else if (name === 'chainId' || name === 'blockNumber' || name === 'blockTime' || name === 'value') {
      let n = 0n;
      for (const b of slice) n = (n << 8n) + BigInt(b);
      out[name] = n;
    } else {
      out[name] = new Uint8Array(slice);
    }
  }
  return out;
}

function paymentMatches(payload: StatementPayload, payment: Record<string, unknown>): boolean {
  const chain = typeof payment.chainId === 'bigint' ? Number(payment.chainId) : payment.chainId;
  if (chain !== payload.payment.chain_id) return false;
  if (!(payment.txHash instanceof Uint8Array)) return false;
  if (`0x${bytesHex(payment.txHash)}` !== payload.payment.tx_hash.toLowerCase()) return false;
  const index = typeof payment.localLogIndex === 'bigint' ? Number(payment.localLogIndex) : payment.localLogIndex;
  if (index !== payload.payment.local_log_index) return false;
  if (typeof payment.value !== 'bigint' || payment.value.toString() !== payload.payment.amount) return false;
  if (!(payment.to instanceof Uint8Array)) return false;
  if (`0x${bytesHex(payment.to)}` !== payload.payment.pay_to.toLowerCase()) return false;
  return true;
}


function nowSeconds(options: PendingReadOptions): number | null {
  if (options.now == null) return Math.floor(Date.now() / 1000);
  if (!safeInt(options.now)) return null;
  return options.now;
}

function readReleased(options: PendingReadOptions): { text: string } | { error: true } {
  if (typeof options.releasedText === 'string') return { text: options.releasedText };
  if (typeof options.releasedPath === 'string' && options.releasedPath !== '') {
    try {
      return { text: readFileSync(options.releasedPath, 'utf8') };
    } catch {
      return { error: true };
    }
  }
  return { text: '' };
}

export async function verifyPendingDocument(
  value: unknown,
  rawText: string | null,
  options: PendingReadOptions,
): Promise<VerifyVerdict> {
  const version = options.version;
  const envelope = envelopeOf(value);
  if (!envelope) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      check: { shape: 'fail' },
    });
  }
  const prints = await unsignedPrints(envelope, value);
  if (typeof rawText === 'string' && jsonHasDuplicateKeys(rawText)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The statement has a duplicate field.',
      prints,
      check: { shape: 'fail' },
    });
  }
  const jws = envelope.jws;
  if (typeof jws !== 'string' || jws.length === 0) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      check: { shape: 'fail' },
    });
  }
  const parts = jws.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: STRIPPED_EXIT,
      reason: 'signature_invalid',
      message: 'The statement signature does not check.',
      prints,
      check: { signature: 'fail', shape: 'fail' },
    });
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(headerB64) || Buffer.from(headerB64, 'base64url').toString('base64url') !== headerB64) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      check: { shape: 'fail' },
    });
  }
  let headerText = '';
  let header: Record<string, unknown>;
  try {
    headerText = Buffer.from(headerB64, 'base64url').toString('utf8');
    header = JSON.parse(headerText) as Record<string, unknown>;
  } catch {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      check: { shape: 'fail' },
    });
  }
  if (jsonHasDuplicateKeys(headerText)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The statement has a duplicate field.',
      prints,
      check: { shape: 'fail' },
    });
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      check: { shape: 'fail' },
    });
  }
  const headerKeys = Object.keys(header);
  if (headerKeys.length !== HEADER_KEYS.length || HEADER_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(header, key))) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      check: { shape: 'fail' },
    });
  }
  if (header.alg !== 'ES256') {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'unsupported_alg',
      message: 'The statement signature algorithm is not ES256, so it was not checked.',
      prints,
      check: { signature: 'could_not_check', shape: 'fail' },
    });
  }
  if (header.typ !== PENDING_TYP) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'typ_mismatch',
      message: 'The statement type is not a pending anchor statement.',
      prints,
      check: { signature: 'fail', shape: 'fail' },
    });
  }
  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'kid_not_in_history',
      message: 'No issuer history covers this key.',
      prints,
      check: { key_window: 'could_not_check', shape: 'pass' },
    });
  }
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureB64, 'base64url');
  } catch {
    signature = Buffer.alloc(0);
  }
  if (signature.length !== 64 || signature.toString('base64url') !== signatureB64) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: STRIPPED_EXIT,
      reason: 'signature_invalid',
      message: 'The statement signature does not check.',
      prints,
      check: { signature: 'fail', shape: 'pass' },
    });
  }

  const trustedKids = options.trustedKids ? [...options.trustedKids] : [...DEFAULT_TRUSTED_ISSUER_KIDS];
  const snap = readTestSnapshot(options.snapshotOptions)?.issuerHistory ?? null;
  const resolved = await resolveIssuerHistory({
    bundledOverride: snap,
    fileBytes: options.issuerHistoryBytes ?? null,
    receipt: {},
    trustedKids,
    fetchImpl: options.fetchImpl,
  });
  const history = historyOf(resolved.document ? resolved : null);
  if (!resolved.document || resolved.invalid) {
    const reason = resolved.reason === 'kid_not_in_history' ? 'kid_not_in_history' : 'issuer_history_unavailable';
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason,
      message: reason === 'kid_not_in_history'
        ? 'No issuer history covers this key.'
        : 'Issuer history could not be read.',
      prints,
      history,
      check: { signature: 'could_not_check', key_window: 'could_not_check', shape: 'pass' },
    });
  }
  const jwk = jwkForKid(resolved.document, header.kid);
  if (!jwk) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'kid_not_in_history',
      message: 'No issuer history covers this key.',
      prints,
      history,
      check: { key_window: 'could_not_check', shape: 'pass' },
    });
  }
  let verified = false;
  try {
    const publicKey = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, format: 'jwk' });
    verified = cryptoVerify('sha256', Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), {
      key: publicKey,
      dsaEncoding: 'ieee-p1363',
    }, signature);
  } catch {
    verified = false;
  }
  if (verified !== true) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'signature_invalid',
      message: 'The statement signature does not check.',
      prints,
      history,
      check: { signature: 'fail', shape: 'pass' },
    });
  }

  let payloadText = '';
  let payloadValue: unknown;
  try {
    payloadText = Buffer.from(payloadB64, 'base64url').toString('utf8');
    if (Buffer.from(payloadText).toString('base64url') !== payloadB64) {
      throw new Error('encoding');
    }
    payloadValue = JSON.parse(payloadText);
  } catch {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      history,
      check: { signature: 'pass', shape: 'fail' },
    });
  }
  if (jsonHasDuplicateKeys(payloadText)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The statement has a duplicate field.',
      prints,
      history,
      check: { signature: 'pass', shape: 'fail' },
    });
  }
  const problem = schemaProblem(payloadValue);
  if (problem) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: problem,
      prints,
      history,
      check: { signature: 'pass', shape: 'fail' },
    });
  }
  const payload = asPayload(payloadValue);
  if (!payload) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      prints,
      history,
      check: { signature: 'pass', shape: 'fail' },
    });
  }
  if (copiesDiffer(envelope, payload)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The envelope copy does not match the signed statement.',
      prints,
      history,
      check: { signature: 'pass', shape: 'fail' },
    });
  }
  const window = issuerKeyWindow(resolved.document, header.kid, payload.iat);
  if (!window.ok) {
    const exit2 = window.reason === 'kid_not_in_history';
    return statementVerdict({
      version,
      result: exit2 ? 'could_not_check' : 'invalid',
      exit: exit2 ? 2 : 1,
      reason: window.reason || 'kid_not_in_history',
      message: exit2 ? 'No issuer history covers this key.' : 'The statement key was outside its window.',
      prints,
      history,
      check: { signature: 'pass', key_window: exit2 ? 'could_not_check' : 'fail', shape: 'pass' },
    });
  }

  const released = readReleased(options);
  if ('error' in released) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'could_not_check',
      message: 'The released file could not be read.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass' },
    });
  }
  if (released.text === '') {
    const now = nowSeconds(options);
    if (now == null) {
      return statementVerdict({
        version,
        result: 'could_not_check',
        exit: 2,
        reason: 'could_not_check',
        message: 'The clock for this statement could not be read.',
        prints,
        history,
        check: { signature: 'pass', key_window: 'pass', shape: 'pass', anchor: 'could_not_check' },
      });
    }
    if (now > payload.anchor_deadline) {
      return statementVerdict({
        version,
        result: 'could_not_check',
        exit: OVERDUE_EXIT,
        reason: 'anchor_overdue',
        message: 'The signed deadline has passed and no anchor was given with this statement.',
        prints,
        history,
        deadline_passed: true,
        check: { signature: 'pass', key_window: 'pass', shape: 'pass', anchor: 'could_not_check' },
      });
    }
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: ALONE_EXIT,
      reason: 'pending_anchor',
      message: 'No anchor was given with this signed statement. It is a promise that an anchor is still to come.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass', anchor: 'could_not_check' },
    });
  }

  let receipt: unknown;
  try {
    receipt = JSON.parse(released.text);
  } catch {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'could_not_check',
      message: 'The released file is not a v13 receipt.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'fail' },
    });
  }
  if (jsonHasDuplicateKeys(released.text)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The released file has a duplicate field.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'fail' },
    });
  }
  if (!isExactV13Receipt(receipt) && !isServedShape(receipt)) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'could_not_check',
      message: 'The released file is not a v13 receipt.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'fail' },
    });
  }
  const line = lineBytes(receipt);
  if (!line) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'bad_receipt',
      message: 'The v13 receipt fields are not the exact type.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'fail' },
    });
  }
  const hashed = await leafOf(line);
  if (!hashed.ok) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'could_not_check',
      message: 'The released line could not be hashed.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'could_not_check' },
    });
  }
  const want = payload.cs2_leaf_hash;
  const got = Buffer.from(hashed.hash).toString('hex');
  if (got !== want) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'leaf_mismatch',
      message: 'The statement leaf hash is not the leaf hash of the released line.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'fail' },
    });
  }

  const payment = await paymentOf(line);
  if (!payment || !paymentMatches(payload, payment)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The statement payment does not match the released receipt.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass', payment_binding: 'fail' },
    });
  }

  const urls = urlsFor(payload.payment.chain_id, options);
  const txRead = await agreed(urls, 'eth_getTransactionReceipt', [payload.payment.tx_hash], payload.payment.chain_id);
  if (!txRead.ok) return rpcFail(txRead.reason, version, history, prints);
  if (txRead.value == null) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'tx_not_found',
      message: 'The payment transaction was not found.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass', payment_binding: 'fail' },
    });
  }
  const tx = txRead.value as { blockHash?: unknown; blockNumber?: unknown };
  if (typeof tx?.blockHash !== 'string') return rpcFail('finality_unavailable', version, history, prints);
  const byHash = await agreed(urls, 'eth_getBlockByHash', [tx.blockHash, false], payload.payment.chain_id);
  if (!byHash.ok) return rpcFail(byHash.reason, version, history, prints);
  const block = byHash.value as { timestamp?: unknown; number?: unknown };
  const blockTime = block && typeof block === 'object' ? hexQty(block.timestamp) : null;
  if (blockTime == null) return rpcFail('finality_unavailable', version, history, prints);
  const blockNumber = typeof tx.blockNumber === 'string'
    ? tx.blockNumber
    : (block && typeof block.number === 'string' ? block.number : null);
  if (blockNumber == null) return rpcFail('finality_unavailable', version, history, prints);
  const byNumber = await agreed(urls, 'eth_getBlockByNumber', [blockNumber, false], payload.payment.chain_id);
  if (!byNumber.ok) return rpcFail(byNumber.reason, version, history, prints);
  const canon = byNumber.value as { hash?: unknown };
  if (typeof canon?.hash !== 'string' || canon.hash.toLowerCase() !== tx.blockHash.toLowerCase()) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'reorged',
      message: 'REORGED',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass', payment_binding: 'fail' },
    });
  }
  const fin = await agreed(urls, 'eth_getBlockByNumber', ['finalized', false], payload.payment.chain_id);
  if (!fin.ok) return rpcFail(fin.reason, version, history, prints);
  const finNum = fin.value && typeof fin.value === 'object' ? hexQty((fin.value as { number?: unknown }).number) : null;
  const payNum = hexQty(blockNumber);
  if (finNum == null || payNum == null) return rpcFail('finality_unavailable', version, history, prints);
  if (payNum > finNum) return rpcFail('block_not_final', version, history, prints);
  const floorHour = Math.floor(blockTime / 3600) * 3600;
  const hourStart = payload.hour_start;
  if (floorHour !== hourStart) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'hour_start_mismatch',
      message: 'The statement hour_start is not the hour of the payment block.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass', payment_binding: 'fail' },
    });
  }

  const anchorBlockOut: { block: number | null } = { block: null };
  const anchorRpcOut: { urls: string[] } = { urls: [] };
  const receiptVerdict = await verifyV13Document(receipt, carryTestSnapshot(options.snapshotOptions, {
    issuerHistoryBytes: options.issuerHistoryBytes ?? null,
    trustedKids,
    fetchImpl: options.fetchImpl,
    rpcUrl: options.rpcUrl,
    rpcUrls: urls,
    env: options.env,
    rawText: released.text,
    anchorBlockOut,
    anchorRpcOut,
  }));
  if (receiptVerdict.exit_code !== 0) return receiptVerdict;
  if (anchorBlockOut.block == null) return rpcFail('finality_unavailable', version, history, prints);
  const anchorHex = `0x${anchorBlockOut.block.toString(16)}`;
  const anchorUrls = anchorRpcOut.urls.length >= 2 ? anchorRpcOut.urls : urls;
  const anchorRead = await agreed(anchorUrls, 'eth_getBlockByNumber', [anchorHex, false], payload.payment.chain_id);
  if (!anchorRead.ok) return rpcFail(anchorRead.reason, version, history, prints);
  const anchorRow = anchorRead.value as { timestamp?: unknown } | null;
  const anchorTime = anchorRow && typeof anchorRow === 'object' ? hexQty(anchorRow.timestamp) : null;
  if (anchorTime == null) return rpcFail('finality_unavailable', version, history, prints);
  const late = anchorTime > payload.anchor_deadline;
  const pair: VerifyVerdict = {
    ...receiptVerdict,
    prints: [...(receiptVerdict.prints ?? []), ...prints],
    exit_code: late ? LATE_EXIT : 0,
  };
  if (late) pair.anchored_late = true;
  if (late) pair.prints = [...(pair.prints ?? []), 'The anchor block time is after the signed deadline.'];
  return pair;
}
