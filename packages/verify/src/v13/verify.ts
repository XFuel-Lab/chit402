/**
 * Node entry for the v13 path. The decisions live in core/decide.ts.
 * Pins are read only from the bundled snapshot's signed payload.
 * A checkpoint rotation does not add a trusted sender. The verifier does
 * read freeze() and keyRetired(version). A revert is a pre-hardening
 * deployment. A failed read is could_not_check.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchNoRedirect } from '../fetch-guard.js';
import { assertOnline, enterOffline } from '../offline.js';
import {
  extensionNarrowsBundle,
  historyPrefixExtends,
  laterThanBundled,
  loadBundledIssuerHistory,
  verifyIssuerHistoryDocument,
  type IssuerHistoryDocument,
} from '../issuer-history.js';
import { jsonRpc } from '../rpc-deadline.js';
import { readTestSnapshot } from '../internal/test-seam.js';
import { DEFAULT_TRUSTED_ISSUER_KIDS } from '../jws.js';
import { activeVersionWindows, checkSignedTime, type VersionWindows } from '../version-windows.js';
import type { VerifyVerdict } from '../verdict.js';
import { scanJson, strictTextRefuse, suppliedJsonRejected } from './json-keys.js';
import { keySlotKey, parsePayToSlot, parseSlotValue } from './key-record.js';
import { V13_RPC_DEFAULTS } from './rpc-defaults.js';
import {
  EPOCH_PROOF_MAX_CHARS,
  SERVED_UNCHECKED_NOTE,
  UNAUDITED_NOTE,
  ZERO_ADDRESS,
  bytesToHex,
  classifyCanonical,
  contractsFromPayload,
  applyNarrowing,
  hexToBytes,
  isExactV13Receipt,
  isServedShape,
  parseV13Receipt,
  readNarrowing,
  runV13,
  runtimeClass,
  servedContract,
  type AnchoredEvent,
  type LineView,
  type PaymentView,
  type ParsedReceipt,
  type V13History,
  type V13Result,
  type V13World,
} from './core/decide.js';

const LIVE_HISTORY_URL = 'https://api.chit402.com/.well-known/issuer-history.json';

export interface V13Options {
  issuerHistoryBytes?: string | null;
  trustedKids?: readonly string[];
  fetchImpl?: typeof fetch;
  /** Do not open a socket. A check that needs the network is not checked. */
  offline?: boolean;
  rpcUrl?: string | null;
  rpcUrls?: readonly string[] | null;
  env?: NodeJS.ProcessEnv;
  /**
   * Raw JSON the caller still has (file, stdin, or a string). Duplicate keys
   * are invisible once the value is a parsed object, which is what a library
   * caller passes to verifyReceipt.
   */
  rawText?: string | null;
  /** The receipt bytes were not valid UTF-8. Same refusal as a duplicate name. */
  utf8Replaced?: boolean;
  /**
   * When set, the v13 result's anchor block number is written here.
   * Omitted callers keep the same verdict bytes.
   */
  anchorBlockOut?: { block: number | null };
  /**
   * When set, the public RPC URLs the anchor chain was read from are written
   * here. Omitted callers keep the same verdict bytes.
   */
  anchorRpcOut?: { urls: string[] };
}

type MerkleModule = {
  leafHash: (data: Uint8Array) => { ok: true; hash: Uint8Array } | { ok: false; reason: string };
  verifyInclusion: (
    leaf: string,
    index: number,
    treeSize: number,
    root: string,
    proof: string[],
  ) => { ok: boolean; reason?: string };
};

type LineModule = {
  decodeLine: (value: Uint8Array) => { ok: true; payment: Record<string, unknown>; sigma: { sigma: Uint8Array } } | { ok: false; reason: string };
  commitments: (input: Uint8Array) => { ok: true; sigmaDigest: Uint8Array } | { ok: false; reason: string };
  slotKey: (input: { kind: number; chainId: number | bigint; id: string | Uint8Array }) => { ok: true; bytes: Uint8Array } | { ok: false; reason: string };
  canonicalPaymentId: (input: Record<string, unknown>) => { ok: true; bytes: Uint8Array } | { ok: false; reason: string };
  stateLeaf: (key: Uint8Array, value: Uint8Array) => { ok: true; bytes: Uint8Array } | { ok: false; reason: string };
  stateNode: (left: Uint8Array, right: Uint8Array) => { ok: true; bytes: Uint8Array } | { ok: false; reason: string };
  emptyHash: (depth: number) => { ok: true; bytes: Uint8Array } | { ok: false; reason: string };
  isAllowedAlg: (alg: number) => boolean;
  LAYOUT: { sigma: number; sigmaBytes: number };
};

type SmtModule = {
  verifyProof: (
    key: Uint8Array,
    value: Uint8Array | null,
    proof: Uint8Array,
    root: Uint8Array,
  ) => { ok: boolean; reason?: string };
  blankHash: (height: number) => { ok: true; bytes: Uint8Array } | { ok: false; reason: string };
};

type EipModule = {
  canonicalKey: (alg: number, key: Uint8Array) => { ok: true; uncompressed: Uint8Array } | { ok: false; reason: string };
  keyHash: (alg: number, key: Uint8Array) => { ok: true; bytes: Uint8Array; hex: string } | { ok: false; reason: string };
  checkSigma: (sigma64: Uint8Array) => { ok: boolean; reason?: string };
  verifyPossession: (digest: Uint8Array, uncompressedKey: Uint8Array, signature: Uint8Array) => { ok: boolean; reason?: string };
};

type EcdsaModule = {
  P256: { p: bigint; a: bigint; b: bigint; order: bigint };
  SECP256K1: { p: bigint; a: bigint; b: bigint; order: bigint; G: { x: bigint; y: bigint } };
  yParityByTrial: (digest: Uint8Array, sig64: Uint8Array, publicKey: Uint8Array, curve: unknown) => number;
  recoverPublicKey: (digest: Uint8Array, r: Uint8Array, s: Uint8Array, yParity: 0 | 1, curve: unknown) => Uint8Array | null;
  ethereumAddress: (publicKey: Uint8Array) => string;
  bytesToBig: (bytes: Uint8Array) => bigint;
  bigToBytes: (value: bigint, length: number) => Uint8Array;
};

let cores: {
  merkle: MerkleModule;
  line: LineModule;
  ecdsa: EcdsaModule;
  keccak: (message: Uint8Array) => Uint8Array;
  sha256: (message: Uint8Array) => Uint8Array;
  eip: EipModule;
  smt: SmtModule;
} | null = null;

async function loadCores() {
  if (cores) return cores;
  const root = pathToFileURL(join(dirname(__filename), '../../vendor/cs2-core/')).href;
  const [merkle, line, smt, curves, recover, bytes, keccakMod, shaMod, eip, address] = await Promise.all([
    import(new URL('merkle/index.js', root).href),
    import(new URL('line/index.mjs', root).href),
    import(new URL('smt/tree.mjs', root).href),
    import(new URL('ecdsa/curves.js', root).href),
    import(new URL('ecdsa/recover.js', root).href),
    import(new URL('ecdsa/bytes.js', root).href),
    import(new URL('ecdsa/keccak.js', root).href),
    import(new URL('sha256.js', root).href),
    import(new URL('eip712/index.mjs', root).href),
    import(new URL('ecdsa/address.js', root).href),
  ]);
  cores = {
    merkle: merkle as MerkleModule,
    line: line as LineModule,
    ecdsa: {
      P256: (curves as { P256: EcdsaModule['P256'] }).P256,
      SECP256K1: (curves as { SECP256K1: EcdsaModule['SECP256K1'] }).SECP256K1,
      yParityByTrial: (recover as { yParityByTrial: EcdsaModule['yParityByTrial'] }).yParityByTrial,
      recoverPublicKey: (recover as { recoverPublicKey: EcdsaModule['recoverPublicKey'] }).recoverPublicKey,
      ethereumAddress: (address as { ethereumAddress: EcdsaModule['ethereumAddress'] }).ethereumAddress,
      bytesToBig: (bytes as { bytesToBig: EcdsaModule['bytesToBig'] }).bytesToBig,
      bigToBytes: (bytes as { bigToBytes: EcdsaModule['bigToBytes'] }).bigToBytes,
    },
    keccak: (keccakMod as { keccak256: (message: Uint8Array) => Uint8Array }).keccak256,
    sha256: (shaMod as { sha256: (message: Uint8Array) => Uint8Array }).sha256,
    eip: eip as EipModule,
    smt: smt as SmtModule,
  };
  return cores;
}

function packageVersion(): string {
  try {
    const require = createRequire(__filename);
    const pkg = require('../../package.json') as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function signedPayload(doc: IssuerHistoryDocument | null | undefined): Record<string, unknown> | null {
  const jws = doc?.issuer_signature?.jws;
  if (typeof jws !== 'string') return null;
  const part = jws.split('.')[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function emptyHistory(reason: string | null, ok: boolean): V13History {
  return { ok, reason, source: null, headHash: null, entryCount: null, asOf: null };
}

function historyOf(doc: IssuerHistoryDocument, source: V13History['source'], ok: boolean, reason: string | null): V13History {
  return {
    ok,
    reason,
    source,
    headHash: doc.head_hash ?? null,
    entryCount: doc.entries?.length ?? 0,
    asOf: null,
  };
}

function hermetic(): boolean {
  return process.env.CHIT402_HERMETIC === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
}

function canonRpc(url: string): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    let host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1') host = '127.0.0.1';
    parsed.hostname = host;
    parsed.hash = '';
    if ((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80')) {
      parsed.port = '';
    }
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

interface RpcPlan {
  publicUrls: string[];
  keyed: string | null;
}

function hostOnly(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return 'invalid-url';
  }
}

function keyedUrl(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env.BASE_RPC_URL;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  const home = typeof env.HOME === 'string' && env.HOME.trim() !== '' ? env.HOME : homedir();
  const file = join(home, '.config', 'chit402', 'base-rpc-url');
  try {
    const st = statSync(file);
    if ((st.mode & 0o777) !== 0o600) return null;
    const text = readFileSync(file, 'utf8').replace(/\r/g, '').trim();
    if (text === '' || text.includes('\n')) return null;
    return text;
  } catch {
    return null;
  }
}

function rpcPlan(chainId: number, options: V13Options): RpcPlan {
  const env = options.env ?? process.env;
  let publicRaw: string[] = [];
  let keyed: string | null = null;
  if (options.rpcUrls && options.rpcUrls.length > 0) {
    publicRaw = options.rpcUrls.map((item) => item.trim()).filter((item) => item !== '');
    if (options.env) keyed = keyedUrl(options.env);
  } else if (typeof options.rpcUrl === 'string' && options.rpcUrl.trim() !== '') {
    publicRaw = [options.rpcUrl.trim()];
  } else {
    publicRaw = [...(V13_RPC_DEFAULTS[chainId] ?? [])];
    keyed = keyedUrl(env);
  }
  const publicUrls = [...new Set(publicRaw.map(canonRpc))];
  const keyedCanon = keyed ? canonRpc(keyed) : null;
  return { publicUrls, keyed: keyedCanon && !publicUrls.includes(keyedCanon) ? keyedCanon : null };
}

function rpcSlots(plan: RpcPlan): { url: string; keyed: boolean }[] {
  return [
    ...plan.publicUrls.map((url) => ({ url, keyed: false })),
    ...(plan.keyed ? [{ url: plan.keyed, keyed: true }] : []),
  ];
}

function rpcError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Same bytes as JSON.stringify once object keys are sorted at every level. */
function canonicalRpcJson(value: unknown): string {
  return JSON.stringify(canonicalRpcValue(value));
}

function canonicalRpcValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalRpcValue(item)));
  }
  if (!value || typeof value !== 'object') return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  // `__proto__` is not an own enumerable key after JSON.parse, so Object.keys
  // drops it and two answers that differ only there still match. Any other key does not.
  for (const key of Object.keys(value as object).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) out[key] = canonicalRpcValue(child);
  }
  return out;
}

type RpcSlot = { url: string; keyed: boolean };

async function rpc(slots: RpcSlot[], method: string, params: unknown[]): Promise<unknown> {
  const publics = slots.filter((slot) => !slot.keyed);
  if (publics.length < 2) throw rpcError('rpc_unconfigured');
  const settled = await Promise.all(slots.map(async (slot) => {
    try {
      return { slot, ok: true as const, value: await jsonRpc(slot.url, method, params) };
    } catch (err) {
      return { slot, ok: false as const, err };
    }
  }));
  if (settled.some((item) => !item.slot.keyed && !item.ok)) throw rpcError('rpc_unreachable');
  const answers = settled.filter((item) => item.ok).map((item) => item.value);
  if (answers.length < 2) {
    throw rpcError('rpc_unreachable');
  }
  const first = canonicalRpcJson(answers[0]);
  for (const answer of answers.slice(1)) {
    if (canonicalRpcJson(answer) !== first) throw rpcError('rpc_disagreement');
  }
  return answers[0];
}

function hexQty(n: number): string {
  return `0x${n.toString(16)}`;
}

function parseQty(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const n = Number(BigInt(value));
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function fitBig(value: bigint): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function lineView(decoded: { payment: Record<string, unknown> }, bytes: Uint8Array): LineView | null {
  const p = decoded.payment;
  const chain = p.chainId;
  const blockNumber = p.blockNumber;
  const blockTime = p.blockTime;
  if (typeof chain !== 'bigint' || typeof blockNumber !== 'bigint' || typeof blockTime !== 'bigint') return null;
  const chainId = fitBig(chain);
  const number = fitBig(blockNumber);
  const time = fitBig(blockTime);
  if (chainId == null || number == null || time == null) return null;
  if (!(p.blockHash instanceof Uint8Array) || !(p.txHash instanceof Uint8Array)) return null;
  if (!(p.token instanceof Uint8Array) || !(p.from instanceof Uint8Array) || !(p.to instanceof Uint8Array)) return null;
  if (!(p.authorizer instanceof Uint8Array) || !(p.nonce instanceof Uint8Array)) return null;
  if (typeof p.value !== 'bigint' || typeof p.method !== 'number' || typeof p.txIndex !== 'number' || typeof p.localLogIndex !== 'number') {
    return null;
  }
  return {
    chainId,
    blockHash: `0x${bytesToHex(p.blockHash)}`,
    blockNumber: number,
    blockTime: time,
    txIndex: p.txIndex,
    localLogIndex: p.localLogIndex,
    txHash: `0x${bytesToHex(p.txHash)}`,
    token: `0x${bytesToHex(p.token)}`,
    from: `0x${bytesToHex(p.from)}`,
    to: `0x${bytesToHex(p.to)}`,
    value: p.value,
    method: p.method,
    authorizer: `0x${bytesToHex(p.authorizer)}`,
    nonce: `0x${bytesToHex(p.nonce)}`,
    bytes,
  };
}

const LOW_SIGMA = (() => {
  const bytes = new Uint8Array(64);
  bytes[31] = 1;
  bytes[63] = 1;
  return bytes;
})();

function coreSigma(line: LineModule, bytes: Uint8Array): boolean {
  const at = line.LAYOUT.sigma;
  const n = line.LAYOUT.sigmaBytes;
  if (bytes.length < at + n) return false;
  if (bytes[at] !== 0) return false;
  for (let i = 1; i < n; i += 1) {
    if (bytes[at + i] !== 0) return false;
  }
  return true;
}

function patchedSigma(line: LineModule, bytes: Uint8Array): Uint8Array {
  const patched = new Uint8Array(bytes);
  patched[line.LAYOUT.sigma] = 1;
  patched.set(LOW_SIGMA, line.LAYOUT.sigma + 1);
  return patched;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

function proofBit(bitmap: Uint8Array, depth: number): boolean {
  const byteIndex = Math.floor(depth / 8);
  const bitInByte = depth % 8;
  const mask = Math.floor(128 / (2 ** bitInByte));
  return Math.floor(bitmap[byteIndex] / mask) % 2 === 1;
}

/**
 * Structural rules of the vendored SMT verifyProof: bitmap popcount equals
 * the sibling count, at most 256 siblings, and no sibling is blankHash at
 * that depth. A string longer than the parser cap fails closed here too.
 */
function epochProofStructure(hex: string, smt: SmtModule): boolean {
  if (hex.length > EPOCH_PROOF_MAX_CHARS) return false;
  if (hex.length % 2 !== 0) return false;
  const proof = hexToBytes(hex);
  if (!proof || proof.length < 32) return false;
  const rest = proof.length - 32;
  if (rest % 32 !== 0) return false;
  const listed = rest / 32;
  const bitmap = proof.subarray(0, 32);
  let count = 0;
  for (let depth = 0; depth < 256; depth += 1) {
    if (proofBit(bitmap, depth)) count += 1;
  }
  if (count !== listed || listed > 256) return false;
  let cursor = 0;
  for (let depth = 0; depth < 256; depth += 1) {
    if (!proofBit(bitmap, depth)) continue;
    const blank = smt.blankHash(255 - depth);
    if (!blank.ok) return false;
    const start = 32 + cursor * 32;
    const sibling = proof.subarray(start, start + 32);
    cursor += 1;
    if (sibling.length !== 32 || bytesEqual(sibling, blank.bytes)) return false;
  }
  return true;
}

function pinnedAddress(
  receipt: ParsedReceipt,
  line: LineView | null,
  payload: unknown,
  narrowing: unknown,
): string | null {
  if (!line) return null;
  const listed = contractsFromPayload(payload);
  if (!listed.ok) return null;
  const rows = readNarrowing(narrowing);
  if (!rows.ok) return null;
  const applied = applyNarrowing(listed.pins, rows.rows);
  if (!applied.ok) return null;
  if (receipt.served) return servedContract(applied.pins, line.chainId);
  const pin = applied.pins.find((item) => item.chainId === line.chainId && item.address === receipt.contract);
  return pin ? pin.address : null;
}

function addressBytes(hex: string): Uint8Array {
  const body = hex.startsWith('0x') ? hex.slice(2) : hex;
  return hexToBytes(body) ?? new Uint8Array();
}

function payToKey(line: LineModule, view: LineView): Uint8Array | null {
  const id = view.to.startsWith('0x') ? view.to.slice(2) : view.to;
  const derived = line.slotKey({ kind: 1, chainId: view.chainId, id });
  if (!derived.ok || derived.bytes.length !== 32) return null;
  return derived.bytes;
}

function foldProof(
  smt: SmtModule,
  derived: Uint8Array,
  slotValue: Uint8Array | null,
  slotProof: Uint8Array,
  root: Uint8Array,
): boolean {
  return smt.verifyProof(derived, slotValue, slotProof, root).ok;
}

function paymentSlotValue(salted: Uint8Array, leaf: Uint8Array): Uint8Array {
  const hash = createHash('sha256');
  hash.update(new TextEncoder().encode('cs2-pay-slot'));
  hash.update(salted);
  hash.update(leaf);
  return new Uint8Array(hash.digest());
}

function paymentSlotOk(line: LineModule, smt: SmtModule, view: LineView) {
  return (leaf: Uint8Array, saltedBook: Uint8Array | null, proof: Uint8Array, stateRoot: string) => {
    if (!(saltedBook instanceof Uint8Array) || saltedBook.length !== 32) {
      return { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    }
    if (!(proof instanceof Uint8Array) || proof.length < 32) {
      return { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    }
    const decoded = line.decodeLine(patchedSigma(line, view.bytes));
    if (!decoded.ok) return { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    const id = line.canonicalPaymentId(decoded.payment);
    if (!id.ok) return { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    const chain = decoded.payment.chainId;
    const key = line.slotKey({
      kind: 7,
      chainId: typeof chain === 'bigint' || typeof chain === 'number' ? chain : view.chainId,
      id: id.bytes,
    });
    if (!key.ok) return { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    const root = hexToBytes(stateRoot.startsWith('0x') ? stateRoot.slice(2) : stateRoot);
    if (!root || root.length !== 32) return { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    const value = paymentSlotValue(saltedBook, leaf);
    if (!smt.verifyProof(key.bytes, value, proof, root).ok) {
      return { ok: false, exit: 1 as const, reason: 'payment_mismatch' };
    }
    return { ok: true, exit: 0 as const, reason: null };
  };
}

const ISSUER_PAYTO_TAG = 'cs2-payto-slot';
const ISSUER_PAYTO_LEN = 32;

/** sha256(utf8("cs2-payto-slot") || payTo), the leaf placePayTo writes. */
function issuerPayToValue(payTo: Uint8Array): Uint8Array {
  const hash = createHash('sha256');
  hash.update(new TextEncoder().encode(ISSUER_PAYTO_TAG));
  hash.update(payTo);
  return new Uint8Array(hash.digest());
}

function knownPayToEncoding(bytes: Uint8Array, payTo: Uint8Array): boolean {
  if (parsePayToSlot(bytes).ok || parseSlotValue(bytes).ok) return true;
  if (bytes.length !== ISSUER_PAYTO_LEN || payTo.length !== 20) return false;
  return bytesEqual(bytes, issuerPayToValue(payTo));
}

function knownKeySlotEncoding(bytes: Uint8Array): boolean {
  return parseSlotValue(bytes).ok;
}

function payToKeyMaterial(slotValue: Uint8Array): Uint8Array | null {
  const registered = parsePayToSlot(slotValue);
  if (registered.ok) return registered.key;
  const bare = parseSlotValue(slotValue);
  return bare.ok ? bare.key : null;
}

function keySlotProved(
  smt: SmtModule,
  chainId: number,
  slotValue: Uint8Array,
  keySlotValue: Uint8Array,
  keySlotProof: Uint8Array,
  root: Uint8Array,
): boolean {
  const material = payToKeyMaterial(slotValue);
  if (!material || keySlotProof.length < 32) return false;
  const hash = createHash('sha256');
  hash.update(Uint8Array.of(1));
  hash.update(material);
  const key = keySlotKey(chainId, new Uint8Array(hash.digest()));
  if (!key) return false;
  return smt.verifyProof(key, keySlotValue, keySlotProof, root).ok;
}

function stateOk(
  smt: SmtModule,
  derived: Uint8Array | null,
  callerKey: Uint8Array,
  slotValue: Uint8Array | null,
  slotProof: Uint8Array,
) {
  return (stateRoot: string): { ok: boolean; reason: string | null; exit?: 1 | 2 } => {
    if (!derived || derived.length !== 32) return { ok: false, reason: 'state_unproven', exit: 2 };
    if (callerKey.length === 32 && !bytesEqual(callerKey, derived)) {
      return { ok: false, reason: 'not_in_state', exit: 1 };
    }
    if (slotValue == null) return { ok: false, reason: 'not_in_state', exit: 1 };
    if (slotValue.length === 0) return { ok: false, reason: 'not_in_state', exit: 1 };
    if (slotProof.length < 32) return { ok: false, reason: 'state_unproven', exit: 2 };
    const root = hexToBytes(stateRoot);
    if (!root || root.length !== 32) return { ok: false, reason: 'state_unproven', exit: 2 };
    if (!foldProof(smt, derived, slotValue, slotProof, root)) return { ok: false, reason: 'not_in_state', exit: 1 };
    return { ok: true, reason: null };
  };
}

function slotShape(
  smt: SmtModule,
  chainId: number,
  payTo: Uint8Array,
  slotValue: Uint8Array | null,
  keySlotValue: Uint8Array | null,
  keySlotProof: Uint8Array,
) {
  return (stateRoot: string): { ok: boolean; reason: string | null } => {
    if (slotValue == null || slotValue.length === 0) return { ok: true, reason: null };
    // Inclusion already passed. A carried slot this build cannot parse is exit 2.
    if (!knownPayToEncoding(slotValue, payTo)) return { ok: false, reason: 'newer_rules' };
    const root = hexToBytes(stateRoot);
    if (keySlotValue != null && keySlotValue.length > 0 && root && root.length === 32 && keySlotProved(smt, chainId, slotValue, keySlotValue, keySlotProof, root) && !knownKeySlotEncoding(keySlotValue)) {
      return { ok: false, reason: 'newer_rules' };
    }
    return { ok: true, reason: null };
  };
}


async function readExtension(
  bundle: IssuerHistoryDocument,
  bytes: string,
  trustedKids: readonly string[],
): Promise<{ ok: true; doc: IssuerHistoryDocument } | { ok: false; reason: string }> {
  if (suppliedJsonRejected(bytes)) return { ok: false, reason: 'issuer_history_invalid' };
  let doc: IssuerHistoryDocument;
  try {
    doc = JSON.parse(bytes) as IssuerHistoryDocument;
  } catch {
    return { ok: false, reason: 'issuer_history_unreadable' };
  }
  const signed = verifyIssuerHistoryDocument(doc, { trustedKids });
  if (!signed.valid) return { ok: false, reason: signed.reason || 'issuer_history_invalid' };
  if (!historyPrefixExtends(bundle, doc) || !laterThanBundled(bundle, doc)) {
    return { ok: false, reason: 'issuer_history_not_extension' };
  }
  const narrow = extensionNarrowsBundle(bundle, doc);
  if (!narrow.ok) return { ok: false, reason: narrow.reason };
  return { ok: true, doc };
}

async function fetchLive(
  bundle: IssuerHistoryDocument,
  trustedKids: readonly string[],
  fetchImpl: typeof fetch | undefined,
): Promise<{ doc: IssuerHistoryDocument | null; refused: string | null }> {
  if (hermetic() && !fetchImpl) return { doc: null, refused: null };
  try {
    assertOnline('fetchLive');
    const res = await fetchNoRedirect(LIVE_HISTORY_URL, { signal: AbortSignal.timeout(800) }, fetchImpl);
    if (!res.ok) return { doc: null, refused: null };
    const text = await res.text();
    const read = await readExtension(bundle, text, trustedKids);
    if (!read.ok) return { doc: null, refused: read.reason };
    return { doc: read.doc, refused: null };
  } catch {
    return { doc: null, refused: null };
  }
}

function combineNarrowing(base: Record<string, unknown> | null, extra: Record<string, unknown> | null): unknown {
  const left = base && Array.isArray(base.narrowing) ? base.narrowing : [];
  const right = extra && Array.isArray(extra.narrowing) ? extra.narrowing : [];
  return [...left, ...right];
}

function blankWorld(history: V13History, extra: Partial<V13World> = {}): V13World {
  return {
    history,
    snapshotSigned: true,
    bundledPayload: null,
    narrowing: null,
    liveExtension: null,
    rpcConfigured: false,
    finalizedNumber: null,
    events: [],
    codeHash: null,
    anchorFrom: null,
    anchorTo: null,
    successor: 'not_required',
    chainGenesis: null,
    line: null,
    lineReason: null,
    rotatedTo: null,
    payment: null,
    canonical: 'unreachable',
    ...extra,
  };
}

const HEADS_FOR = '0x828a1095';
const FROZEN_SELECTOR = '0x054f7d9c';
const FROZEN_EPOCH_SELECTOR = '0x585db72a';
const KEY_RETIRED_SELECTOR = '0x4979046b';

function blockTag(hash: string): { blockHash: string; requireCanonical: true } {
  return { blockHash: hash, requireCanonical: true };
}

interface StoredHead {
  hourStart: bigint;
  size: bigint;
  version: number;
  anchorBlock: bigint;
  anchorTime: bigint;
  root: string;
  stateRoot: string;
}

function wordAt(body: string, index: number): bigint {
  return BigInt(`0x${body.slice(index * 64, (index + 1) * 64)}`);
}

function hexWord(value: bigint): string {
  return value.toString(16).padStart(64, '0');
}

function decodeHead(body: string, at: number): StoredHead | null {
  const version = wordAt(body, at + 2);
  const anchorBlock = wordAt(body, at + 3);
  const anchorTime = wordAt(body, at + 4);
  if (version > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  if (anchorBlock > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  if (anchorTime > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return {
    hourStart: wordAt(body, at),
    size: wordAt(body, at + 1),
    version: Number(version),
    anchorBlock,
    anchorTime,
    root: hexWord(wordAt(body, at + 5)),
    stateRoot: hexWord(wordAt(body, at + 6)),
  };
}

function decodeHeadsFor(value: unknown): { current: StoredHead; prior: StoredHead } | null {
  if (typeof value !== 'string' || !value.startsWith('0x')) return null;
  const body = value.slice(2).toLowerCase();
  if (!/^[0-9a-f]{960}$/.test(body)) return null;
  const current = decodeHead(body, 0);
  const prior = decodeHead(body, 7);
  if (!current || !prior) return null;
  return { current, prior };
}

function headEvent(head: StoredHead, epoch: number, address: string): AnchoredEvent {
  return {
    epoch: BigInt(epoch),
    hourStart: head.hourStart,
    size: head.size,
    root: head.root,
    stateRoot: head.stateRoot,
    kind: 0,
    blockNumber: Number(head.anchorBlock),
    blockHash: `0x${'00'.repeat(32)}`,
    txHash: `0x${'11'.repeat(32)}`,
    logIndex: 0,
    address,
  };
}

async function agreedHeader(slots: RpcSlot[], chainId: number): Promise<{ number: number; hash: string }> {
  const ids = await Promise.all(slots.map(async (slot) => {
    try {
      return { slot, ok: true as const, value: await jsonRpc(slot.url, 'eth_chainId', []) };
    } catch (err) {
      return { slot, ok: false as const, err };
    }
  }));
  if (ids.some((item) => !item.slot.keyed && !item.ok)) throw rpcError('rpc_unreachable');
  const idAnswers = ids.filter((item) => item.ok);
  if (idAnswers.filter((item) => !item.slot.keyed).length < 2) throw rpcError('rpc_unreachable');
  for (const item of idAnswers) {
    if (parseQty(item.value) !== chainId) throw rpcError('rpc_disagreement');
  }
  const live = new Set(idAnswers.map((item) => item.slot));
  const fins = await Promise.all(slots.map(async (slot) => {
    if (!live.has(slot)) return { slot, ok: false as const, number: null as number | null };
    try {
      const value = asRecord(await jsonRpc(slot.url, 'eth_getBlockByNumber', ['finalized', false]));
      const number = value ? parseQty(value.number) : null;
      if (number == null) return { slot, ok: false as const, number: null };
      return { slot, ok: true as const, number };
    } catch {
      return { slot, ok: false as const, number: null };
    }
  }));
  if (fins.some((item) => !item.slot.keyed && !item.ok)) throw rpcError('rpc_unreachable');
  const numbered = fins.filter((item) => item.ok && item.number != null);
  if (numbered.filter((item) => !item.slot.keyed).length < 2) throw rpcError('rpc_unreachable');
  const min = Math.min(...numbered.map((item) => item.number as number));
  const headers = await Promise.all(numbered.map(async (item) => {
    try {
      const value = asRecord(await jsonRpc(item.slot.url, 'eth_getBlockByNumber', [hexQty(min), false]));
      const hash = value && typeof value.hash === 'string' ? value.hash : '';
      const number = value ? parseQty(value.number) : null;
      if (!hash || number !== min) return { slot: item.slot, ok: false as const, hash: '' };
      return { slot: item.slot, ok: true as const, hash };
    } catch {
      return { slot: item.slot, ok: false as const, hash: '' };
    }
  }));
  if (headers.some((item) => !item.slot.keyed && !item.ok)) throw rpcError('rpc_unreachable');
  const hashes = headers.filter((item) => item.ok);
  if (hashes.filter((item) => !item.slot.keyed).length < 2) throw rpcError('rpc_unreachable');
  const want = hashes[0].hash.toLowerCase();
  if (hashes.some((item) => item.hash.toLowerCase() !== want)) throw rpcError('rpc_disagreement');
  return { number: min, hash: hashes[0].hash };
}

function addressFromWord(word: string): string | null {
  const body = word.startsWith('0x') ? word.slice(2) : word;
  if (!/^[0-9a-fA-F]{64}$/.test(body)) return null;
  return `0x${body.slice(24).toLowerCase()}`;
}

/**
 * pv13 opens at the anchored hour, not at a receipt clock. Test-signed
 * windows are not enforceable, so this is a no-op until the ceremony.
 */
export function applyPv13Window(result: V13Result, windows: VersionWindows | null): V13Result {
  if (!windows || result.exit !== 0 || result.hourStart == null) return result;
  const timed = checkSignedTime('pv13', result.hourStart * 1000, windows);
  if (timed.ok) return result;
  const message = timed.reason === 'version_window_not_open'
    ? 'The anchored hour is before this version opened.'
    : 'This version has no signed validity window.';
  return {
    ...result,
    exit: 1,
    reason: timed.reason,
    message,
    checks: { ...result.checks, anchor: 'fail' },
  };
}

export function verdictOf(result: V13Result, version: string): VerifyVerdict {
  const resultName = result.exit === 0 ? 'verified' : result.exit === 1 ? 'invalid' : 'could_not_check';
  return {
    result: resultName,
    exit_code: result.exit,
    reason: result.reason,
    message: result.message,
    next_step: result.exit === 2 ? 'Re-run when the anchor and the chain can be read.' : null,
    receipt_id: null,
    display_id: null,
    payload_version: null,
    checks: result.checks,
    history: {
      source: result.history.source,
      head_hash: result.history.headHash,
      entry_count: result.history.entryCount,
      as_of: result.history.asOf,
    },
    log: null,
    notes: result.servedNote ? [UNAUDITED_NOTE, result.servedNote] : [UNAUDITED_NOTE],
    prints: result.prints,
    live_extension: result.liveExtension,
    verifier: { name: 'chit402-verify', version },
  };
}

export async function verifyV13Document(receipt: unknown, options: V13Options = {}): Promise<VerifyVerdict> {
  if (options.offline !== true) return verifyV13DocumentNow(receipt, options);
  const leave = enterOffline();
  try {
    return await verifyV13DocumentNow(receipt, options);
  } finally {
    leave();
  }
}

async function verifyV13DocumentNow(receipt: unknown, options: V13Options = {}): Promise<VerifyVerdict> {
  const version = packageVersion();
  const publish = (result: V13Result): VerifyVerdict => {
    if (options.anchorBlockOut) options.anchorBlockOut.block = result.anchorBlock;
    return verdictOf(result, version);
  };
  const trustedKids = options.trustedKids ?? DEFAULT_TRUSTED_ISSUER_KIDS;
  const bundled = readTestSnapshot(options)?.issuerHistory ?? loadBundledIssuerHistory();
  const bundleDoc = bundled.document;
  const signedBundle = verifyIssuerHistoryDocument(bundleDoc, { trustedKids });
  const payload = signedPayload(bundleDoc);
  let history = historyOf(bundleDoc, 'bundled', true, null);
  let narrowing: unknown = payload?.narrowing ?? null;
  let liveExtension: string | null = null;
  let sourceDoc = bundleDoc;

  if (!signedBundle.valid) {
    history = emptyHistory(null, true);
    const result = runV13(receipt, blankWorld(history, {
      snapshotSigned: false,
      bundledPayload: payload,
    }), idleHooks());
    return publish(result);
  }

  if (options.issuerHistoryBytes != null) {
    const ext = await readExtension(bundleDoc, options.issuerHistoryBytes, trustedKids);
    if (!ext.ok) {
      history = historyOf(bundleDoc, 'file', false, ext.reason);
      const result = runV13(receipt, blankWorld(history, { bundledPayload: payload }), idleHooks());
      return publish(result);
    }
    sourceDoc = ext.doc;
    history = historyOf(ext.doc, 'file', true, null);
    narrowing = combineNarrowing(payload, signedPayload(ext.doc));
  } else {
    const live = await fetchLive(bundleDoc, trustedKids, options.fetchImpl);
    if (live.refused) liveExtension = live.refused;
    if (live.doc) {
      sourceDoc = live.doc;
      history = historyOf(live.doc, 'live', true, null);
      narrowing = combineNarrowing(payload, signedPayload(live.doc));
    }
  }
  void sourceDoc;

  if (
    (typeof options.rawText === 'string' && strictTextRefuse(scanJson(options.rawText)))
    || options.utf8Replaced === true
  ) {
    const result = runV13(null, blankWorld(history, {
      snapshotSigned: true,
      bundledPayload: payload,
      narrowing,
      liveExtension,
    }), idleHooks());
    if (isServedShape(receipt)) result.servedNote = SERVED_UNCHECKED_NOTE;
    return publish(result);
  }

  const parsed = parseV13Receipt(receipt);
  let loaded: Awaited<ReturnType<typeof loadCores>> | null = null;
  if (parsed.ok) {
    try {
      loaded = await loadCores();
    } catch {
      return publish(runV13(receipt, blankWorld(history, {
        snapshotSigned: true,
        bundledPayload: payload,
        narrowing,
        liveExtension,
        line: null,
        lineReason: 'verifier_runtime_missing',
      }), idleHooks()));
    }
  }
  let line: LineView | null = null;
  let lineReason: string | null = null;
  if (parsed.ok && loaded) {
    const bytes = hexToBytes(parsed.receipt.lineHex);
    if (!bytes) lineReason = 'bad_line';
    else if (!coreSigma(loaded.line, bytes)) lineReason = 'sigma_not_core';
    else {
      const decoded = loaded.line.decodeLine(patchedSigma(loaded.line, bytes));
      if (!decoded.ok) lineReason = 'bad_line';
      else {
        line = lineView(decoded, bytes);
        if (!line) lineReason = 'bad_line';
      }
    }
  }

  const chainId = line?.chainId ?? null;
  const plan = chainId == null ? { publicUrls: [], keyed: null } : rpcPlan(chainId, options);
  const slots = rpcSlots(plan);
  if (options.anchorRpcOut) options.anchorRpcOut.urls = [...plan.publicUrls];
  const base: Partial<V13World> = {
    history,
    snapshotSigned: true,
    bundledPayload: payload,
    narrowing,
    liveExtension,
    line,
    lineReason,
    rotatedTo: null,
    rpcConfigured: plan.publicUrls.length >= 2,
    rpcHosts: slots.map((slot) => hostOnly(slot.url)),
  };

  const servedHooks = () => {
    if (!loaded || !parsed.ok || !parsed.receipt.served) return idleHooks();
    const smt = loaded.smt;
    return {
      ...idleHooks(),
      epochProof: (proof: string) => epochProofStructure(proof, smt),
    };
  };
  if (parsed.ok && parsed.receipt.served && loaded) {
    if (!epochProofStructure(parsed.receipt.served.epochProof, loaded.smt)) {
      return publish(runV13(receipt, blankWorld(history, base), servedHooks()));
    }
    const address = pinnedAddress(parsed.receipt, line, payload, narrowing);
    if (!line || !address) {
      return publish(runV13(receipt, blankWorld(history, base), servedHooks()));
    }
    // The return above is the only path that leaves the contract unknown.
    parsed.receipt.contract = address ?? '';
  } else if (parsed.ok && line && loaded) {
    const address = pinnedAddress(parsed.receipt, line, payload, narrowing);
    if (!address) {
      return publish(runV13(receipt, blankWorld(history, base), idleHooks()));
    }
    parsed.receipt.contract = address;
  }

  if (!parsed.ok || !line || !loaded || plan.publicUrls.length < 2) {
    return publish(runV13(receipt, blankWorld(history, base), servedHooks()));
  }

  let finalizedNumber: number | null = null;
  let events: AnchoredEvent[] = [];
  let priorStatus: V13World['priorStatus'] = 'absent';
  let codeHash: string | null = null;
  let anchorFrom: string | null = null;
  let anchorTo: string | null = null;
  let successor: V13World['successor'] = 'not_required';
  let chainGenesis: number | null = null;
  let canonical: V13World['canonical'] = 'unreachable';
  let payment: PaymentView | null = null;
  let rotationExplains = false;
  let ownRetired: V13World['ownRetired'] = 'no';
  let rpcReason: string | null = null;
  let getterReason: string | null = null;
  let rotationUnreadable = false;
  let headAbsent = false;
  let checkpointVersion: number | null = null;
  let anchorTime: number | null = null;
  let frozen: V13World['frozen'] = 'no';
  let frozenEpoch: number | null = null;
  let keyCutoff: V13World['keyCutoff'] = null;

  try {
    const agreed = await agreedHeader(slots, line.chainId);
    finalizedNumber = agreed.number;
    const tag = blockTag(agreed.hash);
    const heads = await rpc(slots, 'eth_call', [{
      to: parsed.receipt.contract,
      data: `${HEADS_FOR}${BigInt(parsed.receipt.epoch).toString(16).padStart(64, '0')}`,
    }, tag]);
    const decoded = decodeHeadsFor(heads);
    if (!decoded) throw rpcError('rpc_unreachable');
    headAbsent = decoded.current.anchorBlock === 0n;
    if (!headAbsent) {
      checkpointVersion = decoded.current.version;
      anchorTime = Number(decoded.current.anchorTime);
      events = [headEvent(decoded.current, parsed.receipt.epoch, parsed.receipt.contract)];
      if (parsed.receipt.epoch > 0 && decoded.prior.anchorBlock !== 0n) {
        events.push(headEvent(decoded.prior, parsed.receipt.epoch - 1, parsed.receipt.contract));
        priorStatus = 'present';
      }
      const code = await rpc(slots, 'eth_getCode', [parsed.receipt.contract, tag]);
      if (typeof code === 'string' && code.startsWith('0x')) {
        const raw = hexToBytes(code) ?? new Uint8Array();
        codeHash = `0x${bytesToHex(loaded.keccak(raw))}`;
      }
      const genesis = await callWord(slots, parsed.receipt.contract, '0x014af0c4', tag);
      if (genesis.status === 'word') chainGenesis = Number(genesis.word);
      else if (genesis.status !== 'revert') getterReason = genesis.status === 'rpc_disagreement' ? 'rpc_disagreement' : 'rpc_unreachable';
      const retired = await callWord(slots, parsed.receipt.contract, '0x2eb38ae0', tag);
      if (retired.status === 'word' && retired.word === 1n) {
        const next = await callWord(slots, parsed.receipt.contract, '0x6ff968c3', tag);
        if (next.status !== 'word') ownRetired = 'successor_unreadable';
      } else if (retired.status !== 'revert' && retired.status !== 'word') {
        getterReason = retired.status === 'rpc_disagreement' ? 'rpc_disagreement' : 'rpc_unreachable';
      }
      // Code is already hashed. Freeze and retirement are read only after that.
      // The legacy revert fallback is the pre-hardening allowlist only.
      const legacy = runtimeClass(codeHash) === 'pre';
      if (codeHash != null) {
        const freezeWord = await callWord(slots, parsed.receipt.contract, FROZEN_SELECTOR, tag);
        const epochWord = freezeWord.status === 'word' && freezeWord.word === 1n
          ? await callWord(slots, parsed.receipt.contract, FROZEN_EPOCH_SELECTOR, tag)
          : null;
        const read = interpretFreezeRead(legacy, freezeWord, epochWord);
        frozen = read.frozen;
        frozenEpoch = read.frozenEpoch;
      }
      if (checkpointVersion != null && codeHash != null) {
        const cut = await callWords(
          slots,
          parsed.receipt.contract,
          `${KEY_RETIRED_SELECTOR}${BigInt(checkpointVersion).toString(16).padStart(64, '0')}`,
          tag,
          2,
        );
        keyCutoff = interpretCutoffRead(legacy, cut);
      } else if (codeHash != null && !legacy) {
        keyCutoff = 'unreadable';
      }
    }
    const pinPredecessor = predecessorOf(payload, line.chainId, parsed.receipt.contract);
    if (pinPredecessor && pinPredecessor !== ZERO_ADDRESS) {
      const word = await callWord(slots, pinPredecessor, '0x6ff968c3', blockTag(agreed.hash));
      if (word.status !== 'word') successor = 'unreadable';
      else {
        const got = addressFromWord(word.word.toString(16).padStart(64, '0'));
        successor = got === parsed.receipt.contract ? 'match' : 'mismatch';
      }
    }
    const byHash = asRecord(await rpc(slots, 'eth_getBlockByHash', [line.blockHash, false]));
    if (!byHash) {
      canonical = 'unknown_block';
    } else {
      // Block number and time come from this chain-checked view, never from the raw line.
      const number = parseQty(byHash.number);
      const timestamp = parseQty(byHash.timestamp);
      const hash = typeof byHash.hash === 'string' ? byHash.hash : '';
      if (!hash) {
        canonical = 'unreachable';
      } else if (number == null) {
        canonical = 'ok';
        payment = {
          blockHash: hash,
          txIndexMatch: false,
          txTo: null,
          input: '',
          logs: [],
          chainNumber: null,
          chainTime: null,
        };
      } else {
        const byNumber = asRecord(await rpc(slots, 'eth_getBlockByNumber', [hexQty(number), false]));
        const canonicalHash = byNumber && typeof byNumber.hash === 'string' && byNumber.hash.length > 0 ? byNumber.hash : null;
        const judged = classifyCanonical({
          rpcError: false,
          block: { number, hash },
          finalizedNumber,
          canonicalHash,
          wantHash: line.blockHash,
        });
        canonical = judged === 'finality_unavailable' ? 'unreachable' : judged;
        const txs = Array.isArray(byHash.transactions) ? byHash.transactions : [];
        const at = txs[line.txIndex];
        const txIndexMatch = typeof at === 'string' && at.toLowerCase() === line.txHash.toLowerCase();
        const rec = asRecord(await rpc(slots, 'eth_getTransactionReceipt', [line.txHash]));
        const tx = asRecord(await rpc(slots, 'eth_getTransactionByHash', [line.txHash]));
        if (rec) {
          const logs = Array.isArray(rec.logs) ? rec.logs : [];
          payment = {
            blockHash: typeof rec.blockHash === 'string' ? rec.blockHash : '',
            txIndexMatch,
            txTo: tx && typeof tx.to === 'string' ? tx.to : null,
            input: tx && typeof tx.input === 'string' ? tx.input : '',
            logs: receiptLogs(logs),
            chainNumber: number,
            chainTime: timestamp,
          };
        } else if (timestamp == null) {
          payment = {
            blockHash: hash,
            txIndexMatch,
            txTo: null,
            input: '',
            logs: [],
            chainNumber: number,
            chainTime: null,
          };
        }
      }
    }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
    if (code === 'rpc_disagreement') rpcReason = 'rpc_disagreement';
    canonical = 'unreachable';
  }

  const hooks = {
    leafHash: loaded.merkle.leafHash,
    verifyInclusion: loaded.merkle.verifyInclusion,
    stateOk: stateOk(
      loaded.smt,
      payToKey(loaded.line, line),
      parsed.receipt.slotKey,
      parsed.receipt.slotValue,
      parsed.receipt.slotProof,
    ),
    slotShape: slotShape(
      loaded.smt,
      line.chainId,
      addressBytes(line.to),
      parsed.receipt.slotValue,
      parsed.receipt.keySlotValue,
      parsed.receipt.keySlotProof,
    ),
    paymentOk: paymentSlotOk(loaded.line, loaded.smt, line),
    epochProof: parsed.receipt.served
      ? (proof: string) => epochProofStructure(proof, loaded.smt)
      : undefined,
  };
  const pv13Windows = activeVersionWindows(readTestSnapshot(options)?.versionWindows);
  return publish(applyPv13Window(runV13(receipt, blankWorld(history, {
    ...base,
    finalizedNumber,
    events,
    priorStatus,
    codeHash,
    anchorFrom,
    anchorTo,
    successor,
    chainGenesis,
    canonical,
    payment,
    rotationExplains,
    ownRetired,
    rpcReason,
    getterReason,
    rotationUnreadable,
    headAbsent,
    checkpointVersion,
    anchorTime,
    frozen,
    frozenEpoch,
    keyCutoff,
    rpcConfigured: true,
  }), hooks), pv13Windows));
}

function idleHooks() {
  return {
    leafHash: () => ({ ok: false as const, reason: 'bad_leaf' }),
    verifyInclusion: () => ({ ok: false }),
    stateOk: () => ({ ok: false, reason: 'state_unproven', exit: 2 as const }),
  };
}

function receiptLogs(raw: unknown[]): PaymentView['logs'] {
  const rows: { logIndex: number; row: Record<string, unknown> }[] = [];
  for (const item of raw) {
    const row = asRecord(item);
    if (!row || typeof row.address !== 'string' || !Array.isArray(row.topics)) continue;
    const logIndex = parseQty(row.logIndex);
    if (logIndex == null) continue;
    rows.push({ logIndex, row });
  }
  rows.sort((a, b) => a.logIndex - b.logIndex);
  if (rows.length === 0) return [];
  const blockOf = (row: Record<string, unknown>) => (typeof row.blockHash === 'string' ? row.blockHash.toLowerCase() : '');
  const txOf = (row: Record<string, unknown>) => (typeof row.transactionHash === 'string' ? row.transactionHash.toLowerCase() : '');
  const block0 = blockOf(rows[0].row);
  const tx0 = txOf(rows[0].row);
  for (let i = 0; i < rows.length; i += 1) {
    if (i > 0 && rows[i].logIndex !== rows[i - 1].logIndex + 1) return [];
    const block = blockOf(rows[i].row);
    const tx = txOf(rows[i].row);
    if (block0 && block && block !== block0) return [];
    if (tx0 && tx && tx !== tx0) return [];
  }
  return rows.map((item, index) => ({
    index,
    address: String(item.row.address),
    topics: (item.row.topics as unknown[]).filter((topic): topic is string => typeof topic === 'string'),
    data: typeof item.row.data === 'string' ? item.row.data : '0x',
  }));
}

function predecessorOf(payload: Record<string, unknown> | null, chainId: number, address: string): string | null {
  const list = payload?.contracts;
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    const row = asRecord(item);
    if (!row) continue;
    if (row.chainId !== chainId) continue;
    if (typeof row.address !== 'string' || row.address.toLowerCase() !== address.toLowerCase()) continue;
    return typeof row.predecessor === 'string' ? row.predecessor.toLowerCase() : null;
  }
  return null;
}

type CallWords = { status: 'words'; words: bigint[] } | { status: 'revert' | 'empty' | 'rpc_disagreement' | 'rpc_unreachable' };
type CallWord = { status: 'word'; word: bigint } | { status: 'revert' | 'empty' | 'rpc_disagreement' | 'rpc_unreachable' };

/**
 * Legacy is true only for an allowlisted pre-hardening runtime. Every other
 * image treats a revert or a bad word as unreadable.
 */
export function interpretFreezeRead(
  legacy: boolean,
  freezeWord: CallWord,
  epochWord: CallWord | null,
): { frozen: 'no' | 'yes' | 'unreadable'; frozenEpoch: number | null } {
  if (freezeWord.status === 'word') {
    if (freezeWord.word === 1n) {
      if (epochWord && epochWord.status === 'word' && epochWord.word <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return { frozen: 'yes', frozenEpoch: Number(epochWord.word) };
      }
      return { frozen: 'unreadable', frozenEpoch: null };
    }
    if (freezeWord.word !== 0n) return { frozen: 'unreadable', frozenEpoch: null };
    return { frozen: 'no', frozenEpoch: null };
  }
  if (legacy && freezeWord.status === 'revert') return { frozen: 'no', frozenEpoch: null };
  return { frozen: 'unreadable', frozenEpoch: null };
}

/** A pre-hardening revert is "not retired". Any other failure is unreadable. */
export function interpretCutoffRead(
  legacy: boolean,
  cut: CallWords,
): { retired: boolean; epoch: number } | 'unreadable' | null {
  if (cut.status === 'words') {
    const flag = cut.words[0];
    const epoch = cut.words[1];
    if ((flag !== 0n && flag !== 1n) || epoch > BigInt(Number.MAX_SAFE_INTEGER)) return 'unreadable';
    return { retired: flag === 1n, epoch: Number(epoch) };
  }
  if (legacy && cut.status === 'revert') return null;
  return 'unreadable';
}

function callKind(value: { ok: true; value: unknown } | { ok: false; err: unknown }, words: number): CallWords {
  if (!value.ok) {
    const message = value.err && typeof value.err === 'object' && 'message' in value.err ? String((value.err as { message?: string }).message) : '';
    if (/execution reverted/i.test(message)) return { status: 'revert' };
    return { status: 'rpc_unreachable' };
  }
  const width = words * 64;
  if (typeof value.value !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${width}}$`).test(value.value)) return { status: 'empty' };
  const body = value.value.slice(2);
  const out: bigint[] = [];
  for (let i = 0; i < words; i += 1) out.push(BigInt(`0x${body.slice(i * 64, (i + 1) * 64)}`));
  return { status: 'words', words: out };
}

async function callWords(
  slots: RpcSlot[],
  to: string,
  data: string,
  block: { blockHash: string; requireCanonical: true },
  words: number,
): Promise<CallWords> {
  const publics = slots.filter((slot) => !slot.keyed);
  if (publics.length < 2) return { status: 'rpc_unreachable' };
  const settled = await Promise.all(slots.map(async (slot) => {
    try {
      return { slot, ok: true as const, value: await jsonRpc(slot.url, 'eth_call', [{ to, data }, block]) };
    } catch (err) {
      return { slot, ok: false as const, err };
    }
  }));
  const kinds = settled.map((item) => ({ slot: item.slot, kind: callKind(item.ok ? { ok: true, value: item.value } : { ok: false, err: item.err }, words) }));
  const relevant = kinds.filter((item) => !(item.slot.keyed && item.kind.status === 'rpc_unreachable'));
  if (relevant.some((item) => !item.slot.keyed && item.kind.status === 'rpc_unreachable')) return { status: 'rpc_unreachable' };
  if (relevant.filter((item) => !item.slot.keyed).length < 2) return { status: 'rpc_unreachable' };
  const kindKey = (kind: CallWords) => (kind.status === 'words' ? `words:${kind.words.map((word) => word.toString()).join(',')}` : kind.status);
  const first = kindKey(relevant[0].kind);
  for (const item of relevant.slice(1)) {
    const kind = item.kind;
    if (kindKey(kind) !== first) return { status: 'rpc_disagreement' };
  }
  return relevant[0].kind;
}

async function callWord(
  slots: RpcSlot[],
  to: string,
  data: string,
  block: { blockHash: string; requireCanonical: true },
): Promise<CallWord> {
  const got = await callWords(slots, to, data, block, 1);
  if (got.status === 'words') return { status: 'word', word: got.words[0] };
  return got;
}

export { isExactV13Receipt, isServedShape };
