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
import { scanJson, strictTextRefuse, suppliedJsonRejected, utf8WasReplaced } from './v13/json-keys.js';
import { stripOneLeadingBom } from './session-coverage.js';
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
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    if ((code >= 0x200b && code <= 0x200f) || code === 0x061c || code === 0xfeff) continue;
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
  /** Buyer's saved response JSON. Absent means the served digest is not checked. */
  servedResponseText?: string | null;
  /** 64 lowercase hex. Absent means the served digest is not checked. */
  servedSalt?: string | null;
  /** The statement file bytes were not valid UTF-8. */
  utf8Replaced?: boolean;
  /** A chain member skips its own link check. The parent checks the whole chain. */
  chainCheck?: boolean;
}

/** Passed inside the statement list. Not part of the exported read options. */
interface StatementChainOptions extends PendingReadOptions {
  priorStatements?: readonly unknown[] | null;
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
  served?: ServedRecord;
  supersedes?: string;
}

interface ServedRecord {
  form: string;
  digest: string;
  served_at: number;
  route: string;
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

const SERVED_FORM = 'chit402-served-body-v1';
const SERVED_PROFILE = 'openai-chat-v1';
const SERVED_DOMAIN = 'chit402-served/v1';
const SERVED_CONTENT_MAX = 1048576;

function servedRecordShape(value: unknown): value is ServedRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.length !== 4) return false;
  if (keys[0] !== 'form' || keys[1] !== 'digest' || keys[2] !== 'served_at' || keys[3] !== 'route') return false;
  if (row.form !== SERVED_FORM) return false;
  if (typeof row.digest !== 'string' || !LEAF_HEX.test(row.digest)) return false;
  if (!safeInt(row.served_at)) return false;
  if (typeof row.route !== 'string' || row.route.length === 0 || row.route.length > 300) return false;
  return true;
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
  if (keys.length < PAYLOAD_KEYS.length || PAYLOAD_KEYS.some((key, index) => keys[index] !== key)) {
    return 'The statement fields are not the signed set, in order.';
  }
  let rest = keys.slice(PAYLOAD_KEYS.length);
  if (rest[0] === 'served') {
    if (!servedRecordShape(row.served)) {
      return 'The pending statement does not match the signed statement rules.';
    }
    rest = rest.slice(1);
  }
  if (rest[0] === 'supersedes') {
    if (typeof row.supersedes !== 'string' || !LEAF_HEX.test(row.supersedes)) {
      return 'The pending statement does not match the signed statement rules.';
    }
    rest = rest.slice(1);
  }
  if (rest.length !== 0) {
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

async function contentDigestOf(line: Uint8Array): Promise<string | null> {
  const href = pathToFileURL(join(dirname(__filename), '../vendor/cs2-core/line/index.mjs')).href;
  const mod = await import(href) as {
    contentOffsets: () => Array<[string, number, number]>;
    LAYOUT: { content: number };
  };
  const row = mod.contentOffsets().find((item) => item[0] === 'contentDigest');
  if (!row) return null;
  const start = mod.LAYOUT.content + row[1];
  const size = row[2];
  if (line.length < start + size) return null;
  return Buffer.from(line.subarray(start, start + size)).toString('hex');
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

function readReleased(options: PendingReadOptions): { text: string; utf8Replaced?: boolean } | { error: true } {
  if (typeof options.releasedText === 'string') return { text: stripOneLeadingBom(options.releasedText) };
  if (typeof options.releasedPath === 'string' && options.releasedPath !== '') {
    try {
      const bytes = readFileSync(options.releasedPath);
      const text = stripOneLeadingBom(bytes.toString('utf8'));
      return { text, utf8Replaced: utf8WasReplaced(bytes) };
    } catch {
      return { error: true };
    }
  }
  return { text: '' };
}

function textRefused(text: string, utf8Replaced = false): boolean {
  return strictTextRefuse(scanJson(text), utf8Replaced);
}

function wellFormed(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

function utf16Compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function rfcValue(value: unknown): string | null {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) return null;
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (!wellFormed(value)) return null;
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const child = value[i] === undefined ? 'null' : rfcValue(value[i]);
      if (typeof child !== 'string') return null;
      parts.push(child);
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort(utf16Compare);
    const parts: string[] = [];
    const row = value as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key == null || row[key] === undefined) continue;
      if (!wellFormed(key)) return null;
      const child = rfcValue(row[key]);
      if (typeof child !== 'string') return null;
      parts.push(`${JSON.stringify(key)}:${child}`);
    }
    return `{${parts.join(',')}}`;
  }
  return null;
}

function rfc8785Bytes(value: unknown): Buffer | null {
  const text = rfcValue(value);
  if (typeof text !== 'string') return null;
  return Buffer.from(text, 'utf8');
}

export function houseBindingId(
  chainId: number | string | bigint | null | undefined,
  txHash: string | null | undefined,
): string | null {
  let chain: number | null = null;
  if (typeof chainId === 'bigint') {
    if (chainId < 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    chain = Number(chainId);
  } else if (typeof chainId === 'number') {
    if (!Number.isSafeInteger(chainId) || chainId < 0) return null;
    chain = chainId;
  } else if (typeof chainId === 'string' && /^[0-9]+$/.test(chainId)) {
    const n = Number(chainId);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    chain = n;
  }
  if (chain == null) return null;
  const raw = String(txHash || '').toLowerCase().split(':').pop()?.replace(/^0x/, '') ?? '';
  if (!LEAF_HEX.test(raw)) return null;
  return `${chain}:${raw}`;
}

function digestServed(salt: Buffer, bindingId: string, canonical: Buffer): string | null {
  if (!Buffer.isBuffer(salt) || salt.length !== 32) return null;
  if (typeof bindingId !== 'string' || bindingId.length === 0) return null;
  const id = Buffer.from(bindingId, 'utf8');
  if (id.length === 0 || id.length > 255) return null;
  if (!Buffer.isBuffer(canonical)) return null;
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(canonical.length));
  const hash = createHash('sha256');
  hash.update(Buffer.from(SERVED_DOMAIN, 'ascii'));
  hash.update(Buffer.from([0]));
  hash.update(salt);
  hash.update(Buffer.from([id.length]));
  hash.update(id);
  hash.update(len);
  hash.update(canonical);
  return hash.digest('hex');
}

function canonicalServedBody(input: {
  model: string;
  content: string | null;
  toolCalls: unknown;
  finishReason: string;
}): Buffer | null {
  const model = input.model;
  if (typeof model !== 'string' || model.length === 0) return null;
  const toolCalls = input.toolCalls == null ? null : input.toolCalls;
  if (toolCalls != null && !Array.isArray(toolCalls)) return null;
  let content: string | null;
  if (toolCalls) content = input.content == null || input.content === '' ? null : input.content;
  else content = input.content == null ? null : input.content;
  if (content != null && typeof content !== 'string') return null;
  if (typeof content === 'string' && content.length > SERVED_CONTENT_MAX) return null;
  const finish = typeof input.finishReason === 'string' && input.finishReason.length > 0
    ? input.finishReason
    : (toolCalls ? 'tool_calls' : 'stop');
  const body = {
    profile: SERVED_PROFILE,
    model_served: model,
    choices: [{
      index: 0,
      content,
      tool_calls: toolCalls,
      finish_reason: finish,
    }],
  };
  return rfc8785Bytes(body);
}

function fromChoices(model: string, choices: unknown[]): {
  model: string;
  content: string | null;
  toolCalls: unknown;
  finishReason: string;
} | null {
  let content: string | null = null;
  let saw = false;
  let toolCalls: unknown = null;
  let finish = '';
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return null;
    const row = choice as Record<string, unknown>;
    const message = row.message && typeof row.message === 'object' && !Array.isArray(row.message)
      ? row.message as Record<string, unknown>
      : null;
    const delta = row.delta && typeof row.delta === 'object' && !Array.isArray(row.delta)
      ? row.delta as Record<string, unknown>
      : null;
    const src = message || delta;
    if (src && Object.prototype.hasOwnProperty.call(src, 'content')) {
      const raw = src.content;
      if (raw == null) {
        if (!saw) content = null;
      } else if (typeof raw === 'string') {
        content = saw && content != null ? content + raw : raw;
        saw = true;
      } else {
        return null;
      }
    }
    if (src && src.tool_calls != null) {
      if (!Array.isArray(src.tool_calls)) return null;
      toolCalls = src.tool_calls;
    }
    if (typeof row.finish_reason === 'string' && row.finish_reason.length > 0) finish = row.finish_reason;
  }
  return { model, content, toolCalls, finishReason: finish };
}

function choiceFromResponse(value: unknown): {
  model: string;
  content: string | null;
  toolCalls: unknown;
  finishReason: string;
} | null {
  if (Array.isArray(value)) {
    let model = '';
    let content: string | null = null;
    let saw = false;
    let toolCalls: unknown = null;
    let finish = '';
    for (const chunk of value) {
      if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return null;
      const row = chunk as Record<string, unknown>;
      if (typeof row.model === 'string' && row.model.length > 0) model = row.model;
      if (Array.isArray(row.choices)) {
        const part = fromChoices(model || 'pending', row.choices);
        if (!part) return null;
        if (typeof part.content === 'string') {
          content = saw && content != null ? content + part.content : part.content;
          saw = true;
        }
        if (part.toolCalls) toolCalls = part.toolCalls;
        if (part.finishReason) finish = part.finishReason;
      } else if (row.delta && typeof row.delta === 'object' && !Array.isArray(row.delta)) {
        const delta = row.delta as Record<string, unknown>;
        if (typeof delta.content === 'string') {
          content = saw && content != null ? content + delta.content : delta.content;
          saw = true;
        } else if (delta.content != null) {
          return null;
        }
        if (typeof row.finish_reason === 'string' && row.finish_reason.length > 0) finish = row.finish_reason;
      } else if (typeof row.finish_reason === 'string') {
        if (row.finish_reason.length > 0) finish = row.finish_reason;
      } else {
        return null;
      }
    }
    if (model.length === 0) return null;
    return { model, content, toolCalls, finishReason: finish };
  }
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.model !== 'string' || row.model.length === 0) return null;
  if (!Array.isArray(row.choices) || row.choices.length === 0) return null;
  return fromChoices(row.model, row.choices);
}

export function servedResponseKnown(text: string): boolean {
  try {
    return choiceFromResponse(JSON.parse(text)) != null;
  } catch {
    return false;
  }
}

function rebuiltDigest(bindingId: string, salt: string, responseText: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return null;
  }
  const choice = choiceFromResponse(parsed);
  if (!choice) return null;
  const canonical = canonicalServedBody(choice);
  if (!canonical) return null;
  return digestServed(Buffer.from(salt, 'hex'), bindingId, canonical);
}

const MATCHED_LINE = 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)';
const MISMATCH_LINE = 'served: does not match what you supplied';
const RECEIVED_LINE = 'received: not_signed';
const VERDICT_INVALID_LINE = 'served: not_checked (verdict_invalid)';
const SALT_AND_RESPONSE_LINE = 'served: not_checked (salt_and_response_not_supplied)';
const CHAIN_LINK = 'A superseding statement does not name the hash of the previous statement.';
const CHAIN_BODY = 'The superseding statements do not share the copied statement fields.';
const STATEMENT_LIST_CAP = 32;

function withPrints(verdict: VerifyVerdict, lines: string[]): VerifyVerdict {
  if (lines.length === 0) return verdict;
  return { ...verdict, prints: [...(verdict.prints ?? []), ...lines] };
}

const carriedPayload = new WeakMap<VerifyVerdict, StatementPayload>();

function carry(verdict: VerifyVerdict, payload: StatementPayload): VerifyVerdict {
  carriedPayload.set(verdict, payload);
  return verdict;
}

function payloadFromTrusted(value: unknown, verdict: VerifyVerdict): StatementPayload | null {
  if (verdict.checks.signature !== 'pass' || verdict.checks.shape !== 'pass') return null;
  const envelope = envelopeOf(value);
  if (!envelope || typeof envelope.jws !== 'string') return null;
  const parts = envelope.jws.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    if (schemaProblem(payload)) return null;
    return payload as StatementPayload;
  } catch {
    return null;
  }
}

function statementBinding(payload: StatementPayload): string | null {
  return houseBindingId(payload.payment.chain_id, payload.payment.tx_hash);
}

export function annotateServed(
  verdict: VerifyVerdict,
  input: {
    record: unknown;
    bindingId: string | null;
    responseText?: string | null;
    salt?: string | null;
    legacy?: boolean;
  },
): VerifyVerdict {
  const salt = typeof input.salt === 'string' && input.salt.length > 0 ? input.salt : null;
  const response = typeof input.responseText === 'string' ? input.responseText : null;
  const asked = salt != null || response != null;
  const record = input.record;
  if (verdict.exit_code === 1 && record != null) {
    if (servedRecordShape(record) && salt != null && response != null) {
      const bindingId = input.bindingId;
      const digest = bindingId ? rebuiltDigest(bindingId, salt, response) : null;
      if (digest == null || digest !== record.digest) {
        return withPrints(verdict, [MISMATCH_LINE, RECEIVED_LINE]);
      }
    }
    return withPrints(verdict, [VERDICT_INVALID_LINE, RECEIVED_LINE]);
  }
  if (!servedRecordShape(record)) {
    if (!asked && (record == null)) return verdict;
    if (record != null) return withPrints(verdict, [`served: not_checked (unknown_form)`, RECEIVED_LINE]);
    const reason = input.legacy ? 'old_receipt' : 'missing_record';
    if (!asked) return verdict;
    return withPrints(verdict, [`served: not_checked (${reason})`]);
  }
  if (salt == null || response == null) {
    const reason = salt == null ? 'missing_salt' : 'missing_response';
    return withPrints(verdict, [`served: not_checked (${reason})`, RECEIVED_LINE]);
  }
  const bindingId = input.bindingId;
  if (bindingId == null || bindingId.length === 0) {
    return withPrints(verdict, ['served: not_checked (missing_record)', RECEIVED_LINE]);
  }
  const digest = rebuiltDigest(bindingId, salt, response);
  if (digest == null || digest !== record.digest) {
    return withPrints(verdict, [MISMATCH_LINE, RECEIVED_LINE]);
  }
  return withPrints(verdict, [MATCHED_LINE, RECEIVED_LINE]);
}

function jwsHash(jws: string): string {
  return createHash('sha256').update(Buffer.from(jws, 'utf8')).digest('hex');
}

export function chainBody(payload: StatementPayload): Record<string, unknown> {
  return {
    schema: payload.schema,
    state: payload.state,
    pending_id: payload.pending_id,
    payment: {
      chain_id: payload.payment.chain_id,
      tx_hash: payload.payment.tx_hash,
      amount: payload.payment.amount,
      pay_to: payload.payment.pay_to,
    },
  };
}

function chainMessage(
  members: { payload: StatementPayload; jws: string }[],
  topJws: string,
): string | null {
  const hashes = new Map<string, { payload: StatementPayload; jws: string }>();
  for (const item of members) {
    const hash = jwsHash(item.jws);
    if (hashes.has(hash)) return CHAIN_LINK;
    hashes.set(hash, item);
  }
  const referenced = new Set<string>();
  for (const item of members) {
    if (typeof item.payload.supersedes !== 'string') continue;
    if (!hashes.has(item.payload.supersedes)) {
      return CHAIN_LINK;
    }
    if (item.payload.supersedes === jwsHash(item.jws)) {
      return CHAIN_LINK;
    }
    referenced.add(item.payload.supersedes);
  }
  const unique = [...hashes.values()];
  const newest = unique.filter((item) => !referenced.has(jwsHash(item.jws)));
  const top = newest[0];
  if (newest.length !== 1 || !top || top.jws !== topJws) {
    return CHAIN_LINK;
  }
  const digest = unique[0]?.payload.served?.digest ?? null;
  const servedAt = unique[0]?.payload.served?.served_at ?? null;
  const binding = unique[0] ? statementBinding(unique[0].payload) : null;
  for (const item of unique) {
    if ((item.payload.served?.digest ?? null) !== digest) {
      return 'The superseding statements do not share one served digest.';
    }
    if ((item.payload.served?.served_at ?? null) !== servedAt) {
      return 'The superseding statements do not share one served time.';
    }
    if (statementBinding(item.payload) !== binding) {
      return 'The superseding statements do not name the same payment transaction (chain and tx hash).';
    }
  }
  const oldest = unique.filter((item) => {
    const prev = item.payload.supersedes;
    return typeof prev !== 'string' || !hashes.has(prev);
  });
  if (oldest.length !== 1) return CHAIN_LINK;
  const root = oldest[0];
  if (!root) return CHAIN_LINK;
  const ordered = [root];
  const seen = new Set<string>([jwsHash(root.jws)]);
  while (ordered.length < unique.length) {
    const prev = ordered[ordered.length - 1];
    if (!prev) return CHAIN_LINK;
    const prevHash = jwsHash(prev.jws);
    const next = unique.filter((item) => item.payload.supersedes === prevHash);
    if (next.length !== 1) return CHAIN_LINK;
    const step = next[0];
    if (!step) return CHAIN_LINK;
    const nextHash = jwsHash(step.jws);
    if (seen.has(nextHash)) return CHAIN_LINK;
    ordered.push(step);
    seen.add(nextHash);
  }
  const firstText = rfcValue(chainBody(ordered[0].payload));
  if (firstText == null) return CHAIN_LINK;
  for (let i = 1; i < ordered.length; i += 1) {
    const current = ordered[i];
    const earlier = ordered[i - 1];
    if (!current || !earlier) return CHAIN_LINK;
    const text = rfcValue(chainBody(current.payload));
    if (text == null || text !== firstText) return CHAIN_BODY;
    if (current.payload.iat < earlier.payload.iat) return CHAIN_LINK;
  }
  return null;
}

export function servedUsageVerdict(
  version: string,
  salt: string | null | undefined,
  responseText: string | null | undefined,
): VerifyVerdict | null {
  if (typeof salt === 'string' && salt.length > 0 && !LEAF_HEX.test(salt)) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'could_not_check',
      message: 'The served salt is not 64 hex characters.',
    });
  }
  if (typeof responseText === 'string' && !servedResponseKnown(responseText)) {
    return statementVerdict({
      version,
      result: 'could_not_check',
      exit: 2,
      reason: 'could_not_check',
      message: 'The served response is not a known form.',
    });
  }
  return null;
}

async function readPendingDocument(
  value: unknown,
  rawText: string | null,
  options: StatementChainOptions,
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
  if ((typeof rawText === 'string' && textRefused(rawText)) || options.utf8Replaced === true) {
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
  if (textRefused(headerText)) {
    const headerScan = scanJson(headerText);
    const message = headerScan.loneSurrogate && !headerScan.duplicate
      ? 'The statement header has a lone surrogate.'
      : 'The statement has a duplicate field.';
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message,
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
  if (typeof options.issuerHistoryBytes === 'string' && suppliedJsonRejected(options.issuerHistoryBytes)) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'issuer_history_invalid',
      message: 'The issuer-history document is invalid.',
      prints,
      check: { signature: 'could_not_check', key_window: 'could_not_check', shape: 'pass' },
    });
  }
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
  if (textRefused(payloadText)) {
    const payloadScan = scanJson(payloadText);
    const message = payloadScan.loneSurrogate && !payloadScan.duplicate
      ? 'The statement payload has a lone surrogate.'
      : 'The statement has a duplicate field.';
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message,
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

  const linked = await chainFailure(payload, jws, options);
  if (linked) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: linked,
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'pass' },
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

  if (released.utf8Replaced === true) {
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The released file is not valid UTF-8.',
      prints,
      history,
      check: { signature: 'pass', key_window: 'pass', shape: 'fail' },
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
  if (textRefused(released.text)) {
    const releasedScan = scanJson(released.text);
    let message = 'The released file has a duplicate field.';
    if (!releasedScan.duplicate && releasedScan.loneSurrogate) {
      message = 'The released file has a lone surrogate.';
    } else if (!releasedScan.duplicate && releasedScan.unscannable) {
      message = 'The released file could not be scanned.';
    }
    return statementVerdict({
      version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message,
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

  const servedDigest = payload.served ? payload.served.digest : null;
  if (servedDigest != null) {
    const lineDigest = await contentDigestOf(line);
    if (lineDigest == null || lineDigest !== servedDigest) {
      return statementVerdict({
        version,
        result: 'invalid',
        exit: 1,
        reason: 'pending_statement_invalid',
        message: 'The statement served digest does not equal the released line digest.',
        prints,
        history,
        check: { signature: 'pass', key_window: 'pass', shape: 'pass' },
      });
    }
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
      message: 'The payment transaction was not found on the configured RPCs.',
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
      message: 'The payment transaction was seen, and then it was lost or moved.',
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
  if (receiptVerdict.exit_code !== 0) return carry(receiptVerdict, payload);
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
  return carry(pair, payload);
}

async function chainFailure(
  payload: StatementPayload,
  jws: string,
  options: StatementChainOptions,
): Promise<string | null> {
  if (options.chainCheck === false) return null;
  const priors = options.priorStatements ?? [];
  if (priors.length === 0) return null;
  const members: { payload: StatementPayload; jws: string }[] = [{ payload, jws }];
  for (const prior of priors) {
    const opened = await readPendingDocument(prior, null, {
      ...options,
      chainCheck: false,
      priorStatements: null,
      releasedPath: null,
      releasedText: null,
      servedResponseText: null,
      servedSalt: null,
      // now is 0 so an older statement's deadline is not read as overdue while the chain is linked.
      now: 0,
    });
    if (opened.exit_code !== 2 || opened.reason !== 'pending_anchor') {
      return 'A superseding statement does not name the hash of the previous statement.';
    }
    const parsed = payloadFromTrusted(prior, opened);
    const envelope = envelopeOf(prior);
    if (!parsed || !envelope || typeof envelope.jws !== 'string') {
      return 'A superseding statement does not name the hash of the previous statement.';
    }
    members.push({ payload: parsed, jws: envelope.jws });
  }
  return chainMessage(members, jws);
}

export async function verifyPendingDocument(
  value: unknown,
  rawText: string | null,
  options: PendingReadOptions,
): Promise<VerifyVerdict> {
  return finishPendingDocument(value, rawText, options);
}

async function finishPendingDocument(
  value: unknown,
  rawText: string | null,
  options: StatementChainOptions,
): Promise<VerifyVerdict> {
  const usage = servedUsageVerdict(options.version, options.servedSalt, options.servedResponseText);
  if (usage) return usage;
  const verdict = await readPendingDocument(value, rawText, options);
  const payload = carriedPayload.get(verdict) ?? payloadFromTrusted(value, verdict);
  if (!payload) {
    const asked = (typeof options.servedSalt === 'string' && options.servedSalt.length > 0)
      || typeof options.servedResponseText === 'string';
    if (!asked) return verdict;
    return withPrints(verdict, ['served: not_checked (missing_record)']);
  }
  let noted = annotateServed(verdict, {
    record: payload.served ?? null,
    bindingId: statementBinding(payload),
    responseText: options.servedResponseText,
    salt: options.servedSalt,
    legacy: false,
  });
  const priors = options.priorStatements ?? [];
  const saltGiven = typeof options.servedSalt === 'string' && options.servedSalt.length > 0;
  const responseGiven = typeof options.servedResponseText === 'string';
  if (
    options.chainCheck !== false
    && typeof payload.supersedes === 'string'
    && priors.length === 0
    && !(saltGiven && responseGiven)
  ) {
    const kept = (noted.prints ?? []).filter((line) => !line.startsWith('served:'));
    noted = { ...noted, prints: [...kept, SALT_AND_RESPONSE_LINE] };
  }
  return noted;
}

export async function verifyStatementList(
  items: readonly unknown[],
  rawText: string | null,
  options: PendingReadOptions,
): Promise<VerifyVerdict> {
  if (items.length === 0) {
    return statementVerdict({
      version: options.version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'The pending statement does not match the signed statement rules.',
      check: { shape: 'fail' },
    });
  }
  if (items.length > STATEMENT_LIST_CAP) {
    return statementVerdict({
      version: options.version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: 'A statement array is at most 32 statements.',
      check: { shape: 'fail' },
    });
  }
  const opened: { value: unknown; payload: StatementPayload; jws: string }[] = [];
  for (const item of items) {
    const verdict = await readPendingDocument(item, null, {
      ...options,
      chainCheck: false,
      priorStatements: null,
      releasedPath: null,
      releasedText: null,
      servedResponseText: null,
      servedSalt: null,
      // now is 0 so an older statement's deadline is not read as overdue while the chain is linked.
      now: 0,
    });
    if (verdict.exit_code !== 2 || verdict.reason !== 'pending_anchor') return verdict;
    const parsed = payloadFromTrusted(item, verdict);
    const envelope = envelopeOf(item);
    if (!parsed || !envelope || typeof envelope.jws !== 'string') {
      return statementVerdict({
        version: options.version,
        result: 'invalid',
        exit: 1,
        reason: 'pending_statement_invalid',
        message: 'The pending statement does not match the signed statement rules.',
        check: { shape: 'fail' },
      });
    }
    opened.push({ value: item, payload: parsed, jws: envelope.jws });
  }
  const referenced = new Set<string>();
  for (const item of opened) {
    if (typeof item.payload.supersedes === 'string') referenced.add(item.payload.supersedes);
  }
  const newest = opened.filter((item) => !referenced.has(jwsHash(item.jws)));
  if (newest.length !== 1) {
    return statementVerdict({
      version: options.version,
      result: 'invalid',
      exit: 1,
      reason: 'pending_statement_invalid',
      message: CHAIN_LINK,
      check: { signature: 'pass', shape: 'pass' },
    });
  }
  const head = newest[0];
  const priors = opened.filter((item) => item.jws !== head.jws).map((item) => item.value);
  return finishPendingDocument(head.value, rawText, {
    ...options,
    priorStatements: priors,
    chainCheck: true,
  });
}
