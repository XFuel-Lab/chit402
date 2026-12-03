/**
 * Chit Simple v13 decisions. No Node imports: the same functions run in a
 * browser. Hashing, the line codec, and RPC stay outside and are passed in.
 *
 * Tree size uses safe integers and stops at 2^53-1. That cap is an
 * implementation limit, not a wire field.
 *
 * A v0 checkpoint-key rotation is not a trust event. The anchor sender is
 * the checkpoint address in the bundled pin. An on-chain rotation does not
 * add a trusted sender. A retired checkpoint version is untrusted after
 * its cutoff epoch. An anchor that names that version after the cutoff is
 * invalid. An anchor after a freeze is invalid. A failed read of either
 * state is could_not_check. A revert of frozen() or keyRetired() is "not
 * frozen" only for an allowlisted pre-hardening runtime. Every other
 * runtime, including one whose hash matches the pin but is not on that
 * list, fails closed. The code-hash pin is checked before that decision.
 */

export const V13_SCHEMA = 'chit402.cs2.receipt.v1';

/** Printed on every v13 --json verdict until Stage C. */
export const UNAUDITED_NOTE = 'anchor contract unaudited';

/** Implementation limit. Not a wire field. */
export const MAX_TREE_SIZE = Number.MAX_SAFE_INTEGER;

/**
 * Runtime image of the example post-hardening deploy (chain 84532,
 * deployer 0x1111… nonce 0, checkpoint 0x2222…, MAX_GROWTH 1000000).
 * Filled after the bytecode is pinned. A matching hash must decode
 * frozen() and keyRetired(); a revert is not "not frozen".
 */
export const POST_HARDENING_RUNTIME_HASHES: readonly string[] = Object.freeze([
  '0x6006ad8cd474ca5093ce41d2cc0f99e4c6a036563712ecf301ab6d37f02091ed',
  // Base mainnet (8453) ChitAnchor runtime. A getter revert on this image
  // is could_not_check, not "not frozen". Not a pre-hardening hash.
  '0xbaad531853ab89c65eeddee489d0290f41a623f785ded9855e80aefee9fb087f',
]);

/**
 * Runtime images from before freeze() and keyRetired() existed.
 * A revert of those getters is the pre-hardening contract, not a spoof.
 * Example preview on 7770a893, same deployer, nonce, and checkpoint.
 */
export const PRE_HARDENING_RUNTIME_HASHES: readonly string[] = Object.freeze([
  '0xb7ad0c729af141a19695bc89d09bd0a04a8d9ab9668373a066cba94f13aee45c',
]);

export type RuntimeClass = 'post' | 'pre' | 'unknown';

export function runtimeClass(codeHash: string | null | undefined): RuntimeClass {
  const hash = String(codeHash || '').toLowerCase();
  if (POST_HARDENING_RUNTIME_HASHES.some((item) => item.toLowerCase() === hash)) return 'post';
  if (PRE_HARDENING_RUNTIME_HASHES.some((item) => item.toLowerCase() === hash)) return 'pre';
  return 'unknown';
}

/** True when frozen() and keyRetired() both returned a decoded value. */
export function anchorStateDecoded(world: Pick<V13World, 'frozen' | 'frozenEpoch' | 'keyCutoff'>): boolean {
  if (world.frozen !== 'yes' && world.frozen !== 'no') return false;
  if (world.frozen === 'yes' && (!isJsonInteger(world.frozenEpoch) || (world.frozenEpoch as number) < 0)) return false;
  const cut = world.keyCutoff;
  if (!cut || typeof cut === 'string') return false;
  if (typeof cut.retired !== 'boolean' || !isJsonInteger(cut.epoch) || cut.epoch < 0) return false;
  return true;
}

export const ANCHORED_EVENT = 'Anchored(uint64 indexed epoch, uint64 indexed hourStart, uint64 size, bytes32 root, bytes32 stateRoot, uint8 kind)';
export const ANCHORED_SIGNATURE = 'Anchored(uint64,uint64,uint64,bytes32,bytes32,uint8)';
export const ANCHORED_TOPIC0 = '0xbc37f50aefd1f20e30781db115c88ea4bb3263e504eb6e61653fb9e4f1b7b75e';

export const KIND_HOURLY = 0;

/** Same bound as ChitAnchor.MAX_ANCHOR_LAG. An anchor after hour end plus this is late. */
export const MAX_ANCHOR_LAG = 5400;
export const TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const AUTHORIZATION_USED_TOPIC0 = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
export const METHOD_3009 = 1;
export const METHOD_PERMIT2 = 2;
export const PERMIT2_SELECTOR = '0x30f28b7a';
export const PERMIT2_ADDRESS = '0x000000000022d473030f116ddee9f6b43ac78ba3';
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Corpus rows that change verdict because this path exists.
 * `version-v13-unknown` stays `unsupported_version`: it is a legacy JWS
 * with payload_version 13, not this exact type.
 */
export const CORPUS_FLIP_LIST: readonly string[] = Object.freeze([]);

const RECEIPT_KEYS = new Set(['v', 'schema', 'line', 'index', 'epoch', 'contract', 'proof', 'slotKey', 'slotValue', 'slotProof', 'keySlotProof', 'keySlotValue', 'admissionBlock', 'priorSlotProof', 'priorKeyProof', 'signedDomain', 'paymentProof', 'saltedBook']);
const LEAF_KEYS = new Set(['leaf', 'leafHash', 'leaf_hash']);
const SIZE_KEYS = new Set(['treeSize', 'tree_size', 'size']);
/**
 * Markers of the holder body. `size` is not one of them: on the verifier
 * shape it stays `caller_supplied_tree_size`.
 */
const SERVED_MARKERS = ['id', 'bookId', 'hourStart', 'root', 'stateRoot', 'epochProof'] as const;
export const SERVED_RECEIPT_KEYS: readonly string[] = Object.freeze([
  'v', 'schema', 'id', 'bookId', 'epoch', 'hourStart', 'size', 'root', 'stateRoot',
  'index', 'line', 'proof', 'epochProof', 'paymentProof', 'saltedBook', 'slotKey', 'slotValue', 'slotProof',
]);
const SERVED_KEY_SET = new Set<string>(SERVED_RECEIPT_KEYS);
/** Hex length of a 32-byte bitmap plus 256 siblings of 32 bytes. Checked before any decode. */
export const EPOCH_PROOF_MAX_CHARS = 16448;
export const SERVED_UNCHECKED_NOTE = 'served id, bookId and epochProof are not checked';
const PIN_KEYS = ['chainId', 'address', 'codeHash', 'predecessor', 'checkpoint', 'genesisHourStart', 'retireHourStart'];
const NARROW_KEYS = new Set(['chainId', 'address', 'revokeAfterEpoch', 'retireHourStart']);

const USDC: Readonly<Record<number, string>> = Object.freeze({
  8453: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  84532: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
});

export type CheckState = 'pass' | 'fail' | 'could_not_check';

export interface V13Checks {
  signature: CheckState;
  key_window: CheckState;
  payment_binding: CheckState;
  log_inclusion: CheckState;
  anchor: CheckState;
  shape: CheckState;
}

export interface ContractPin {
  chainId: number;
  address: string;
  codeHash: string;
  predecessor: string;
  checkpoint: string;
  genesisHourStart: number;
  retireHourStart: number | null;
  /** Absent means [1]. Present means this list only. */
  checkpointVersions?: readonly number[];
}

export interface NarrowRow {
  chainId: number;
  address: string;
  revokeAfterEpoch: number | null;
  retireHourStart: number | null;
}

export interface AnchoredEvent {
  epoch: bigint;
  hourStart: bigint;
  size: bigint;
  root: string;
  stateRoot: string;
  kind: number;
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  address: string;
}

export interface LineView {
  chainId: number;
  blockHash: string;
  blockNumber: number;
  blockTime?: number;
  txIndex: number;
  localLogIndex: number;
  txHash: string;
  token: string;
  from: string;
  to: string;
  value: bigint;
  method: number;
  authorizer: string;
  nonce: string;
  bytes: Uint8Array;
}

export interface ParsedReceipt {
  index: number;
  epoch: number;
  contract: string;
  proof: string[];
  slotKey: Uint8Array;
  slotValue: Uint8Array | null;
  slotProof: Uint8Array;
  keySlotProof: Uint8Array;
  keySlotValue: Uint8Array | null;
  admissionBlock: number | null;
  priorSlotProof: Uint8Array;
  priorKeyProof: Uint8Array;
  signedDomain: { name: string; version: string; chainId: number; verifyingContract: string } | null;
  lineHex: string;
  paymentProof: Uint8Array;
  saltedBook: Uint8Array | null;
  /** Null on the verifier shape. Never a proof input. */
  served: ServedClaims | null;
}

export interface ServedClaims {
  root: string;
  stateRoot: string;
  size: number;
  hourStart: number;
  epochProof: string;
  id: string;
  bookId: string;
}

export interface ChainLog {
  index: number;
  address: string;
  topics: string[];
  data: string;
}

export interface PaymentView {
  blockHash: string;
  txIndexMatch: boolean;
  logs: ChainLog[];
  txTo: string | null;
  input: string;
  /** Chain-checked header. Undefined skips the check. Null means the header could not be read. */
  chainNumber?: number | null;
  chainTime?: number | null;
}

export interface V13History {
  ok: boolean;
  reason: string | null;
  source: 'file' | 'live' | 'bundled' | null;
  headHash: string | null;
  entryCount: number | null;
  asOf: string | null;
}

export interface V13World {
  history: V13History;
  snapshotSigned: boolean;
  bundledPayload: unknown;
  narrowing: unknown;
  liveExtension: string | null;
  rpcConfigured: boolean;
  finalizedNumber: number | null;
  events: AnchoredEvent[];
  codeHash: string | null;
  anchorFrom: string | null;
  anchorTo: string | null;
  successor: 'not_required' | 'match' | 'mismatch' | 'unreadable';
  /** null when the v0 bytecode has no getter. A number must equal the pin. */
  chainGenesis: number | null;
  line: LineView | null;
  lineReason: string | null;
  /** Address a rotation log named. Never a trust input. */
  rotatedTo: string | null;
  /** A well-formed rotation chain reaches the anchor sender. Not a pass. */
  rotationExplains?: boolean;
  /**
   * Epoch e-1. `absent` is an empty successful read (genesis at epoch 1).
   * `unreadable` is a null or failed read, including at epoch 1.
   */
  priorStatus?: 'absent' | 'present' | 'unreadable';
  /** v0 reverts retired(); that is not retired. */
  ownRetired?: 'no' | 'successor_unreadable';
  rpcReason?: string | null;
  /** Set when genesisHourStart or retired() could not be read. A revert is not this. */
  getterReason?: string | null;
  /** The rotation log answer was not an array, so a sender change could not be checked. */
  rotationUnreadable?: boolean;
  /** The epoch head's anchorBlock was 0 at the agreed block. */
  headAbsent?: boolean;
  /** checkpointVersion from heads[e]. Absent skips the pin-list check. */
  checkpointVersion?: number | null;
  /**
   * Freeze flag at the agreed block. `unreadable` is a failed read.
   * Omitted, or `no`, means anchor is not halted.
   */
  frozen?: 'no' | 'yes' | 'unreadable';
  /** latestEpoch stored by freeze(). Required when frozen is `yes`. */
  frozenEpoch?: number | null;
  /**
   * Cutoff for the head's checkpoint version. `unreadable` is a failed read.
   * Omitted or null means that version has not been rotated out.
   */
  keyCutoff?: { retired: boolean; epoch: number } | 'unreadable' | null;
  /** heads[e].anchorTime. Absent skips the lateness line. */
  anchorTime?: number | null;
  /** Hostnames of the RPCs that were asked. No path, query, or userinfo. */
  rpcHosts?: readonly string[];
  payment: PaymentView | null;
  canonical: 'ok' | 'unreachable' | 'unknown_block' | 'not_final' | 'reorged' | 'finality_unavailable';
}

export interface V13Hooks {
  leafHash: (line: Uint8Array) => { ok: true; hash: Uint8Array } | { ok: false; reason: string };
  verifyInclusion: (
    leaf: string,
    index: number,
    treeSize: number,
    root: string,
    proof: string[],
  ) => { ok: boolean; reason?: string };
  stateOk: (stateRoot: string) => boolean | { ok: boolean; reason: string | null; exit?: 1 | 2 };
  slotShape?: (stateRoot: string) => { ok: boolean; reason: string | null };
  paymentOk?: (
    leaf: Uint8Array,
    saltedBook: Uint8Array | null,
    proof: Uint8Array,
    stateRoot: string,
  ) => { ok: boolean; reason: string | null; exit: 0 | 1 | 2 };
  /** Served epochProof structure. False is exit 1 bad_receipt. */
  epochProof?: (proof: string) => boolean;
}

export interface V13Result {
  exit: 0 | 1 | 2;
  reason: string | null;
  message: string;
  prints: string[];
  liveExtension: string | null;
  checks: V13Checks;
  history: V13History;
  hourStart: number | null;
  anchorBlock: number | null;
  paymentBlock: number | null;
  /** Set only for a served-shape body. Omitted on the verifier shape. */
  servedNote?: string;
}

const PASS: V13Checks = {
  signature: 'pass',
  key_window: 'pass',
  payment_binding: 'pass',
  log_inclusion: 'pass',
  anchor: 'pass',
  shape: 'pass',
};

const UNCHECKED: V13Checks = {
  signature: 'could_not_check',
  key_window: 'could_not_check',
  payment_binding: 'could_not_check',
  log_inclusion: 'could_not_check',
  anchor: 'could_not_check',
  shape: 'could_not_check',
};

// The all-pass spread. fail() does not use it: a check that did not run is could_not_check.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function checks(patch: Partial<V13Checks>): V13Checks {
  return { ...PASS, ...patch };
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isJsonInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && !Object.is(value, -0);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

export function hexToBytes(value: string): Uint8Array | null {
  const body = value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
  if (body.length % 2 !== 0 || !/^[0-9a-f]*$/.test(body)) return null;
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function normHex(value: string, bytes: number): string | null {
  const raw = hexToBytes(value);
  if (!raw || raw.length !== bytes) return null;
  const text = value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
  if (text !== text.toLowerCase()) return null;
  return `0x${bytesToHex(raw)}`;
}

export function normHash(value: string): string | null {
  if (typeof value !== 'string') return null;
  const body = value.startsWith('0x') ? value.slice(2) : value;
  if (!/^[0-9a-f]{64}$/.test(body)) return null;
  return body;
}

/**
 * Exact type: JSON number 13 and the v13 schema. A legacy JWS, a string
 * "13", or a line-shaped object without this type is not dispatched here.
 */
export function isExactV13Receipt(value: unknown): boolean {
  if (!isPlain(value)) return false;
  if (!hasOwn(value, 'v') || !isJsonInteger(value.v) || value.v !== 13) return false;
  if (value.schema !== V13_SCHEMA) return false;
  if (hasOwn(value, 'payload_version')) return false;
  if (hasOwn(value, 'issuer_signature')) return false;
  return true;
}

/**
 * Served holder body. A legacy envelope and the verifier shape stay out.
 * `size` alone does not select this shape.
 */
export function isServedShape(value: unknown): boolean {
  if (!isPlain(value)) return false;
  if (hasOwn(value, 'issuer_signature')) return false;
  if (!isExactV13Receipt(value)) return false;
  return SERVED_MARKERS.some((key) => hasOwn(value, key));
}

/** The one ceremony pin for a chain. None, or more than one, is not a contract. */
export function servedContract(pins: readonly ContractPin[], chainId: number): string | null {
  const matches = pins.filter((item) => item.chainId === chainId);
  if (matches.length !== 1) return null;
  return matches[0].address;
}

function lowerHash64(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) return null;
  return value;
}

function anchorHex(value: string): string {
  const body = value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
  return body.toLowerCase();
}

function servedHeadAgrees(served: ServedClaims, head: AnchoredEvent): boolean {
  if (served.root !== anchorHex(head.root)) return false;
  if (served.stateRoot !== anchorHex(head.stateRoot)) return false;
  if (BigInt(served.size) !== head.size) return false;
  if (BigInt(served.hourStart) !== head.hourStart) return false;
  return true;
}

function fail(exit: 0 | 1 | 2, reason: string, world: V13World, patch: Partial<V13Checks>, message: string): V13Result {
  return {
    exit,
    reason,
    message,
    prints: [],
    liveExtension: world.liveExtension,
    checks: { ...UNCHECKED, ...patch },
    history: world.history,
    hourStart: null,
    anchorBlock: null,
    paymentBlock: world.line ? world.line.blockNumber : null,
  };
}

const MESSAGES: Record<string, string> = {
  caller_supplied_leaf: 'The leaf is computed from the line. A caller-supplied leaf hash is refused.',
  caller_supplied_tree_size: 'The tree size comes from the anchored head. A caller-supplied size is refused.',
  bad_receipt: 'The v13 receipt fields are not the exact type.',
  bad_line: 'The line is not a 1,024-byte v13 line.',
  snapshot_signature_invalid: 'The bundled issuer-history snapshot signature is invalid.',
  snapshot_contracts_invalid: 'The bundled contract list is not the pinned shape.',
  contract_not_pinned: 'contract not pinned: update chit402-verify',
  rpc_unconfigured: 'No RPC is configured for this chain. The v13 anchor could not be checked.',
  rpc_unreachable: 'The RPC did not answer. The receipt could not be checked.',
  pre_anchor: 'pre-anchor',
  not_anchored: 'The epoch is not anchored at the agreed block.',
  bad_epoch: 'Epoch 0 is the genesis head.',
  checkpoint_version: 'The anchor checkpoint version is not in the pin.',
  tree_size_above_cap: 'The anchored tree size is above the verifier cap.',
  anchor_sender_mismatch: 'anchor sender mismatch',
  anchor_frozen: 'The anchor epoch is after the contract was frozen.',
  key_retired: 'The checkpoint key was retired before this epoch.',
  anchor_state_unreadable: 'The freeze and key-cutoff state could not be read.',
  code_hash_mismatch: 'The contract code hash does not match the pin.',
  code_unreadable: 'The contract code could not be read.',
  hour_outside_coverage: 'The receipt hour is outside the contract coverage.',
  revoked_after_epoch: 'The contract is revoked after this epoch.',
  lineage_successor_mismatch: 'The predecessor successor() is not the pinned contract.',
  successor_unreadable: 'The predecessor successor() could not be read.',
  not_first_anchor: 'This epoch is not the first anchored head over the line.',
  not_in_log: 'NOT_IN_LOG',
  pending_hourly_close: 'pending hourly close',
  key_status_unproven: 'key status unproven',
  unregistered: 'The payTo has no registered key.',
  expired: 'The seller key is expired.',
  unadmitted: 'The seller key is not admitted at this block.',
  domain_mismatch: 'The slot signature domain does not match the admitting contract.',
  domain_unsigned: 'The slot record has no signed domain.',
  possession_invalid: 'The payTo possession signature does not verify.',
  admission_unproven: 'The key was not shown absent before this epoch and present after it.',
  revoked: 'The seller key is revoked.',
  bare_key: 'The payTo slot has no registration.',
  sigma_invalid: 'The seller signature does not verify under the payTo slot.',
  unknown_block: 'The block hash is not known to the RPC.',
  block_not_final: 'The payment block is not final.',
  finality_unavailable: 'The finalized head could not be read.',
  reorged: 'REORGED',
  wrong_block_hash: 'The payment is not in the block the line names.',
  payment_mismatch: 'The chain payment does not match the line.',
  extension_widens_pin: 'An issuer-history extension may only narrow a bundled pin.',
  extension_adds_contract: 'An issuer-history extension may not add a v13 contract pin.',
  issuer_history_signer_inactive: 'The issuer-history signer is not active in the bundled snapshot.',
  issuer_history_not_extension: 'The issuer-history file is not a narrowing extension of the bundled snapshot.',
  issuer_history_invalid: 'The issuer-history document is invalid.',
  signature_invalid: 'The issuer-history signature is invalid.',
  unknown_anchor_kind: 'The anchor kind is not recognised.',
  checkpoint_rotated: 'update chit402-verify',
  prior_epoch_missing: 'The previous epoch anchor could not be read.',
  rpc_disagreement: 'The RPCs did not agree. The receipt could not be checked.',
  verifier_runtime_missing: 'The verifier could not load its line codec.',
  above_safe_integer: 'The receipt index or epoch is above the verifier cap.',
  sigma_not_core: 'The core line has no seller signature. The sigma slot must be algorithm 0 and zeros.',
  not_in_state: 'The slot is not in the anchored state tree.',
  newer_rules: 'needs a newer verifier',
  state_unproven: 'The state inclusion could not be checked.',
  payment_after_anchor: 'The payment block is after the anchor that covers the line.',
  payment_unchecked: 'The payment header could not be checked.',
  served_field_mismatch: 'A served field does not match the anchored epoch.',
};

export const PAYMENT_SLOT_MISSING = 'The payment slot proof is missing.';

function messageOf(reason: string): string {
  return MESSAGES[reason] || reason;
}

function readProof(value: Record<string, unknown>, key: string): { ok: true; proof: Uint8Array } | { ok: false; exit: 1; reason: 'bad_receipt' } {
  if (!hasOwn(value, key)) return { ok: true, proof: new Uint8Array() };
  const raw = value[key];
  if (typeof raw !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
  const body = raw.startsWith('0x') ? raw.slice(2) : raw;
  if (body.length % 2 !== 0 || body !== body.toLowerCase() || !/^[0-9a-f]*$/.test(body)) {
    return { ok: false, exit: 1, reason: 'bad_receipt' };
  }
  const proof = hexToBytes(body);
  if (!proof) return { ok: false, exit: 1, reason: 'bad_receipt' };
  return { ok: true, proof };
}

export function parseV13Receipt(value: unknown): { ok: true; receipt: ParsedReceipt } | { ok: false; exit: 1; reason: string } {
  if (!isPlain(value)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (isServedShape(value)) return parseServedReceipt(value);
  for (const key of Object.keys(value)) {
    if (LEAF_KEYS.has(key)) return { ok: false, exit: 1, reason: 'caller_supplied_leaf' };
    if (SIZE_KEYS.has(key)) return { ok: false, exit: 1, reason: 'caller_supplied_tree_size' };
    if (!RECEIPT_KEYS.has(key)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  }
  if (!isExactV13Receipt(value)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (typeof value.line !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
  const lineBody = value.line.startsWith('0x') ? value.line.slice(2) : value.line;
  if (!/^[0-9a-f]{2048}$/.test(lineBody)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (!isJsonInteger(value.index) || value.index < 0) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (!Number.isSafeInteger(value.index)) return { ok: false, exit: 1, reason: 'above_safe_integer' };
  if (!isJsonInteger(value.epoch) || value.epoch < 0) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (!Number.isSafeInteger(value.epoch)) return { ok: false, exit: 1, reason: 'above_safe_integer' };
  if (typeof value.contract !== 'string' || !normHex(value.contract, 20)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (!Array.isArray(value.proof) || value.proof.length > 64) return { ok: false, exit: 1, reason: 'bad_receipt' };
  const proof: string[] = [];
  for (const item of value.proof) {
    if (typeof item !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    const hash = normHash(item);
    if (!hash) return { ok: false, exit: 1, reason: 'bad_receipt' };
    proof.push(hash);
  }
  let slotKey: Uint8Array = new Uint8Array();
  if (hasOwn(value, 'slotKey')) {
    if (typeof value.slotKey !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    const body = value.slotKey.startsWith('0x') ? value.slotKey.slice(2) : value.slotKey;
    const raw = hexToBytes(body);
    if (!raw || body.length !== 64 || body !== body.toLowerCase() || !/^[0-9a-f]{64}$/.test(body)) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    slotKey = new Uint8Array(raw);
  }
  let slotValue: Uint8Array | null = null;
  if (hasOwn(value, 'slotValue')) {
    if (typeof value.slotValue !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    const raw = hexToBytes(value.slotValue);
    if (!raw || (value.slotValue.startsWith('0x') ? value.slotValue.slice(2) : value.slotValue) !== (value.slotValue.startsWith('0x') ? value.slotValue.slice(2).toLowerCase() : value.slotValue.toLowerCase())) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    if (!/^[0-9a-f]*$/.test(value.slotValue.startsWith('0x') ? value.slotValue.slice(2) : value.slotValue)) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    slotValue = raw;
  }
  const slotRead = readProof(value, 'slotProof');
  if (!slotRead.ok) return slotRead;
  const keyRead = readProof(value, 'keySlotProof');
  if (!keyRead.ok) return keyRead;
  const priorRead = readProof(value, 'priorSlotProof');
  if (!priorRead.ok) return priorRead;
  const priorKeyRead = readProof(value, 'priorKeyProof');
  if (!priorKeyRead.ok) return priorKeyRead;
  let keySlotValue: Uint8Array | null = null;
  if (hasOwn(value, 'keySlotValue')) {
    if (typeof value.keySlotValue !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    const raw = hexToBytes(value.keySlotValue);
    const body = value.keySlotValue.startsWith('0x') ? value.keySlotValue.slice(2) : value.keySlotValue;
    if (!raw || !/^[0-9a-f]*$/.test(body) || body !== body.toLowerCase()) return { ok: false, exit: 1, reason: 'bad_receipt' };
    keySlotValue = raw;
  }
  let admissionBlock: number | null = null;
  if (hasOwn(value, 'admissionBlock')) {
    if (!isJsonInteger(value.admissionBlock) || value.admissionBlock < 0 || !Number.isSafeInteger(value.admissionBlock)) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    admissionBlock = value.admissionBlock;
  }
  const paymentRead = readProof(value, 'paymentProof');
  if (!paymentRead.ok) return paymentRead;
  let saltedBook: Uint8Array | null = null;
  if (hasOwn(value, 'saltedBook')) {
    if (typeof value.saltedBook !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    const body = value.saltedBook.startsWith('0x') ? value.saltedBook.slice(2) : value.saltedBook;
    if (!/^[0-9a-f]{64}$/.test(body)) return { ok: false, exit: 1, reason: 'bad_receipt' };
    saltedBook = hexToBytes(body);
  }
  let signedDomain: ParsedReceipt['signedDomain'] = null;
  if (hasOwn(value, 'signedDomain')) {
    const domain = value.signedDomain;
    if (!isPlain(domain)) return { ok: false, exit: 1, reason: 'bad_receipt' };
    if (typeof domain.name !== 'string' || typeof domain.version !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    if (!isJsonInteger(domain.chainId) || typeof domain.verifyingContract !== 'string') return { ok: false, exit: 1, reason: 'bad_receipt' };
    signedDomain = {
      name: domain.name,
      version: domain.version,
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    };
  }
  return {
    ok: true,
    receipt: {
      index: value.index,
      epoch: value.epoch,
      contract: normHex(value.contract, 20) as string,
      proof,
      slotKey,
      slotValue,
      slotProof: slotRead.proof,
      keySlotProof: keyRead.proof,
      keySlotValue,
      admissionBlock,
      priorSlotProof: priorRead.proof,
      priorKeyProof: priorKeyRead.proof,
      signedDomain,
      lineHex: lineBody,
      paymentProof: paymentRead.proof,
      saltedBook,
      served: null,
    },
  };
}

function parseServedReceipt(value: Record<string, unknown>): { ok: true; receipt: ParsedReceipt } | { ok: false; exit: 1; reason: string } {
  // Sole gate for a contract key. It is not part of the served key set.
  if (hasOwn(value, 'contract')) return { ok: false, exit: 1, reason: 'bad_receipt' };
  for (const key of Object.keys(value)) {
    if (key === 'contract') continue;
    if (!SERVED_KEY_SET.has(key)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  }
  for (const key of SERVED_KEY_SET) {
    if (!hasOwn(value, key)) return { ok: false, exit: 1, reason: 'bad_receipt' };
  }
  let id = '';
  if (hasOwn(value, 'id')) {
    if (typeof value.id !== 'string' || !/^[0-9a-f]{32}$/.test(value.id)) return { ok: false, exit: 1, reason: 'bad_receipt' };
    id = value.id;
  }
  let bookId = '';
  if (hasOwn(value, 'bookId')) {
    if (typeof value.bookId !== 'string' || !/^[0-9a-f]{64}$/.test(value.bookId)) return { ok: false, exit: 1, reason: 'bad_receipt' };
    bookId = value.bookId;
  }
  const root = hasOwn(value, 'root') ? lowerHash64(value.root) : '';
  const stateRoot = hasOwn(value, 'stateRoot') ? lowerHash64(value.stateRoot) : '';
  if (hasOwn(value, 'root') && !root) return { ok: false, exit: 1, reason: 'bad_receipt' };
  if (hasOwn(value, 'stateRoot') && !stateRoot) return { ok: false, exit: 1, reason: 'bad_receipt' };
  let hourStart = 0;
  if (hasOwn(value, 'hourStart')) {
    if (!isJsonInteger(value.hourStart) || value.hourStart < 0 || !Number.isSafeInteger(value.hourStart) || value.hourStart % 3600 !== 0) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    hourStart = value.hourStart;
  }
  let size = 0;
  if (hasOwn(value, 'size')) {
    const sizeOk = isJsonInteger(value.size) && Number.isSafeInteger(value.size) && value.size >= 1;
    if (!sizeOk) return { ok: false, exit: 1, reason: 'bad_receipt' };
    const sizeNum = value.size as number;
    if (!isJsonInteger(value.index) || sizeNum <= value.index) return { ok: false, exit: 1, reason: 'bad_receipt' };
    size = sizeNum;
  }
  let epochProof = '';
  if (hasOwn(value, 'epochProof')) {
    if (typeof value.epochProof !== 'string' || value.epochProof.length > EPOCH_PROOF_MAX_CHARS) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    if (value.epochProof.length % 2 !== 0 || !/^[0-9a-f]+$/.test(value.epochProof)) {
      return { ok: false, exit: 1, reason: 'bad_receipt' };
    }
    epochProof = value.epochProof;
  }
  const shared: Record<string, unknown> = {
    v: value.v,
    schema: value.schema,
    line: value.line,
    index: value.index,
    epoch: value.epoch,
    contract: ZERO_ADDRESS,
    proof: value.proof,
    slotKey: value.slotKey,
    slotValue: value.slotValue,
    slotProof: value.slotProof,
    paymentProof: value.paymentProof,
    saltedBook: value.saltedBook,
  };
  const parsed = parseV13Receipt(shared);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    receipt: {
      ...parsed.receipt,
      contract: '',
      served: {
        root: root || '',
        stateRoot: stateRoot || '',
        size,
        hourStart,
        epochProof,
        id,
        bookId,
      },
    },
  };
}

export function treeSizeFromHead(size: bigint): { ok: true; size: number } | { ok: false; reason: 'tree_size_above_cap' } {
  if (size < 0n || size > BigInt(MAX_TREE_SIZE)) return { ok: false, reason: 'tree_size_above_cap' };
  return { ok: true, size: Number(size) };
}

/**
 * The trusted anchor sender. `rotatedTo` is the address a checkpoint
 * rotation would name. It is ignored: v0 rotation does not raise trust.
 */
export function trustedSender(pin: { checkpoint: string }, rotatedTo: string | null): string {
  void rotatedTo;
  return pin.checkpoint;
}

function safeUint(value: unknown): number | null {
  if (!isJsonInteger(value) || value < 0) return null;
  return value;
}

export function contractsFromPayload(payload: unknown): { ok: true; pins: ContractPin[] } | { ok: false; reason: 'snapshot_contracts_invalid' } {
  if (!isPlain(payload) || !hasOwn(payload, 'contracts')) return { ok: true, pins: [] };
  const list = payload.contracts;
  if (!Array.isArray(list)) return { ok: false, reason: 'snapshot_contracts_invalid' };
  const pins: ContractPin[] = [];
  for (const item of list) {
    if (!isPlain(item)) return { ok: false, reason: 'snapshot_contracts_invalid' };
    const keys = Object.keys(item);
    if (keys.some((key) => key !== 'checkpointVersions' && !PIN_KEYS.includes(key))) {
      return { ok: false, reason: 'snapshot_contracts_invalid' };
    }
    if (keys.length !== PIN_KEYS.length || PIN_KEYS.some((key) => !hasOwn(item, key))) {
      if (!hasOwn(item, 'checkpointVersions') || keys.length !== PIN_KEYS.length + 1) {
        return { ok: false, reason: 'snapshot_contracts_invalid' };
      }
    }
    const chainId = safeUint(item.chainId);
    const address = typeof item.address === 'string' ? normHex(item.address, 20) : null;
    const codeHash = typeof item.codeHash === 'string' ? normHex(item.codeHash, 32) : null;
    const predecessor = typeof item.predecessor === 'string' ? normHex(item.predecessor, 20) : null;
    const checkpoint = typeof item.checkpoint === 'string' ? normHex(item.checkpoint, 20) : null;
    const genesis = safeUint(item.genesisHourStart);
    let retire: number | null = null;
    if (item.retireHourStart !== null) {
      retire = safeUint(item.retireHourStart);
      if (retire == null) return { ok: false, reason: 'snapshot_contracts_invalid' };
    }
    if (chainId == null || !address || !codeHash || !predecessor || !checkpoint || genesis == null) {
      return { ok: false, reason: 'snapshot_contracts_invalid' };
    }
    if (retire != null && retire < genesis) return { ok: false, reason: 'snapshot_contracts_invalid' };
    let checkpointVersions: number[] | undefined;
    if (hasOwn(item, 'checkpointVersions')) {
      if (!Array.isArray(item.checkpointVersions)) return { ok: false, reason: 'snapshot_contracts_invalid' };
      checkpointVersions = [];
      for (const version of item.checkpointVersions) {
        const n = safeUint(version);
        if (n == null) return { ok: false, reason: 'snapshot_contracts_invalid' };
        checkpointVersions.push(n);
      }
    }
    pins.push({
      chainId, address, codeHash, predecessor, checkpoint, genesisHourStart: genesis, retireHourStart: retire, checkpointVersions,
    });
  }
  return { ok: true, pins };
}

function pinKey(chainId: number, address: string): string {
  return `${chainId}:${address}`;
}

export function readNarrowing(value: unknown): { ok: true; rows: NarrowRow[] } | { ok: false; reason: 'extension_widens_pin' } {
  if (value == null) return { ok: true, rows: [] };
  if (!Array.isArray(value)) return { ok: false, reason: 'extension_widens_pin' };
  const rows: NarrowRow[] = [];
  for (const item of value) {
    if (!isPlain(item)) return { ok: false, reason: 'extension_widens_pin' };
    for (const key of Object.keys(item)) {
      if (!NARROW_KEYS.has(key)) return { ok: false, reason: 'extension_widens_pin' };
    }
    if (!hasOwn(item, 'chainId') || !hasOwn(item, 'address')) return { ok: false, reason: 'extension_widens_pin' };
    const chainId = safeUint(item.chainId);
    const address = typeof item.address === 'string' ? normHex(item.address, 20) : null;
    if (chainId == null || !address) return { ok: false, reason: 'extension_widens_pin' };
    let revoke: number | null = null;
    let retire: number | null = null;
    if (hasOwn(item, 'revokeAfterEpoch')) {
      revoke = safeUint(item.revokeAfterEpoch);
      if (revoke == null) return { ok: false, reason: 'extension_widens_pin' };
    }
    if (hasOwn(item, 'retireHourStart')) {
      retire = safeUint(item.retireHourStart);
      if (retire == null) return { ok: false, reason: 'extension_widens_pin' };
    }
    if (revoke == null && retire == null) return { ok: false, reason: 'extension_widens_pin' };
    rows.push({ chainId, address, revokeAfterEpoch: revoke, retireHourStart: retire });
  }
  return { ok: true, rows };
}

export function applyNarrowing(
  pins: ContractPin[],
  rows: NarrowRow[],
): { ok: true; pins: ContractPin[]; revokeAfter: Map<string, number> } | { ok: false; reason: 'extension_widens_pin' } {
  const next = pins.map((pin) => ({ ...pin }));
  const byKey = new Map(next.map((pin) => [pinKey(pin.chainId, pin.address), pin]));
  const revokeAfter = new Map<string, number>();
  for (const row of rows) {
    const pin = byKey.get(pinKey(row.chainId, row.address));
    if (!pin) return { ok: false, reason: 'extension_widens_pin' };
    if (row.retireHourStart != null) {
      if (pin.retireHourStart != null && row.retireHourStart > pin.retireHourStart) {
        return { ok: false, reason: 'extension_widens_pin' };
      }
      pin.retireHourStart = pin.retireHourStart == null
        ? row.retireHourStart
        : Math.min(pin.retireHourStart, row.retireHourStart);
    }
    if (row.revokeAfterEpoch != null) {
      const key = pinKey(row.chainId, row.address);
      const prior = revokeAfter.get(key);
      revokeAfter.set(key, prior == null ? row.revokeAfterEpoch : Math.min(prior, row.revokeAfterEpoch));
    }
  }
  return { ok: true, pins: next, revokeAfter };
}

export function usdcFor(chainId: number): string | null {
  return USDC[chainId] ?? null;
}

function wordBig(hex: string): bigint | null {
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  return BigInt(`0x${hex}`);
}

export function decodeAnchoredData(data: string): { size: bigint; root: string; stateRoot: string; kind: number } | null {
  const body = data.startsWith('0x') ? data.slice(2) : data;
  if (!/^[0-9a-f]{256}$/.test(body)) return null;
  const size = wordBig(body.slice(0, 64));
  const root = body.slice(64, 128);
  const stateRoot = body.slice(128, 192);
  const kindWord = wordBig(body.slice(192, 256));
  if (size == null || kindWord == null || kindWord > 255n) return null;
  return { size, root, stateRoot, kind: Number(kindWord) };
}

export function topicUint(value: bigint): string | null {
  if (value < 0n || value > 0xffffffffffffffffn) return null;
  return `0x${value.toString(16).padStart(64, '0')}`;
}

function sameTopic(got: string, want: string): boolean {
  return got.toLowerCase() === want.toLowerCase();
}

export function anchoredFromLog(log: {
  address?: string;
  topics?: string[];
  data?: string;
  blockNumber?: number;
  blockHash?: string;
  transactionHash?: string;
  logIndex?: number;
}): AnchoredEvent | null {
  if (!log.topics || log.topics.length < 3 || !log.address || !log.data) return null;
  if (!sameTopic(log.topics[0], ANCHORED_TOPIC0)) return null;
  const epochBody = normHash(log.topics[1]);
  const hourBody = normHash(log.topics[2]);
  const decoded = decodeAnchoredData(log.data);
  const address = normHex(log.address, 20);
  const blockHash = typeof log.blockHash === 'string' ? normHex(log.blockHash, 32) : null;
  const txHash = typeof log.transactionHash === 'string' ? normHex(log.transactionHash, 32) : null;
  if (!epochBody || !hourBody || !decoded || !address || !blockHash || !txHash) return null;
  if (!isJsonInteger(log.blockNumber) || log.blockNumber < 0) return null;
  if (!isJsonInteger(log.logIndex) || log.logIndex < 0) return null;
  return {
    epoch: BigInt(`0x${epochBody}`),
    hourStart: BigInt(`0x${hourBody}`),
    size: decoded.size,
    root: decoded.root,
    stateRoot: decoded.stateRoot,
    kind: decoded.kind,
    blockNumber: log.blockNumber,
    blockHash,
    txHash,
    logIndex: log.logIndex,
    address,
  };
}

function covers(event: AnchoredEvent, index: number, finalizedNumber: number): boolean {
  return event.blockNumber <= finalizedNumber && event.size > BigInt(index);
}

export function firstCovering(events: AnchoredEvent[], index: number, finalizedNumber: number): AnchoredEvent | null {
  const found = events.filter((event) => covers(event, index, finalizedNumber));
  found.sort((a, b) => {
    if (a.epoch < b.epoch) return -1;
    if (a.epoch > b.epoch) return 1;
    return a.logIndex - b.logIndex;
  });
  return found[0] ?? null;
}

export function firstHourly(events: AnchoredEvent[], index: number, finalizedNumber: number): AnchoredEvent | null {
  const found = events.filter((event) => covers(event, index, finalizedNumber) && event.kind === KIND_HOURLY);
  found.sort((a, b) => {
    if (a.epoch < b.epoch) return -1;
    if (a.epoch > b.epoch) return 1;
    return a.logIndex - b.logIndex;
  });
  return found[0] ?? null;
}

function hourInCoverage(pin: ContractPin, hourStart: number): boolean {
  if (hourStart < pin.genesisHourStart) return false;
  if (pin.retireHourStart != null && hourStart >= pin.retireHourStart) return false;
  return true;
}

export function classifyCanonical(input: {
  rpcError: boolean;
  block: { number: number; hash: string } | null;
  finalizedNumber: number | null;
  canonicalHash: string | null;
  wantHash: string;
}): 'unreachable' | 'unknown_block' | 'not_final' | 'reorged' | 'finality_unavailable' | 'ok' {
  if (input.rpcError) return 'unreachable';
  if (!input.block) return 'unknown_block';
  if (input.finalizedNumber == null) return 'finality_unavailable';
  if (input.block.number > input.finalizedNumber) return 'not_final';
  if (!input.canonicalHash) return 'unreachable';
  if (input.canonicalHash.toLowerCase() !== input.block.hash.toLowerCase()) return 'reorged';
  if (input.block.hash.toLowerCase() !== input.wantHash.toLowerCase()) return 'reorged';
  return 'ok';
}

function padAddress(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
}

function padWord(value: bigint): string {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

export function paymentStatus(line: LineView, payment: PaymentView): 'wrong_block_hash' | 'payment_mismatch' | 'payment_unchecked' | 'header_unchecked' | 'ok' {
  if (payment.blockHash.toLowerCase() !== line.blockHash.toLowerCase()) return 'wrong_block_hash';
  if (payment.chainNumber !== undefined || payment.chainTime !== undefined) {
    if (payment.chainNumber == null || payment.chainTime == null) return 'header_unchecked';
    if (line.blockNumber !== payment.chainNumber) return 'payment_mismatch';
    if (line.blockTime !== payment.chainTime) return 'payment_mismatch';
  }
  if (!payment.txIndexMatch) return 'payment_mismatch';
  const usdc = usdcFor(line.chainId);
  if (!usdc) return 'payment_mismatch';
  const transfer = payment.logs.find((log) => log.index === line.localLogIndex);
  if (!transfer) return 'payment_mismatch';
  if (transfer.address.toLowerCase() !== usdc) return 'payment_mismatch';
  if (transfer.topics.length < 3) return 'payment_mismatch';
  if (transfer.topics[0].toLowerCase() !== TRANSFER_TOPIC0) return 'payment_mismatch';
  if (transfer.topics[1].toLowerCase() !== padAddress(line.from)) return 'payment_mismatch';
  if (transfer.topics[2].toLowerCase() !== padAddress(line.to)) return 'payment_mismatch';
  const data = normHash(transfer.data.startsWith('0x') ? transfer.data : `0x${transfer.data}`);
  if (!data || BigInt(`0x${data}`) !== line.value) return 'payment_mismatch';
  if (line.token.toLowerCase() !== usdc) return 'payment_mismatch';
  if (line.method === METHOD_3009) {
    if (line.localLogIndex < 1) return 'payment_mismatch';
    const auth = payment.logs.find((log) => log.index === line.localLogIndex - 1);
    if (!auth || auth.address.toLowerCase() !== usdc || auth.topics.length < 3) return 'payment_mismatch';
    if (auth.topics[0].toLowerCase() !== AUTHORIZATION_USED_TOPIC0) return 'payment_mismatch';
    if (auth.topics[1].toLowerCase() !== padAddress(line.authorizer)) return 'payment_mismatch';
    if (auth.topics[2].toLowerCase() !== line.nonce.toLowerCase()) return 'payment_mismatch';
    return 'ok';
  }
  if (line.method === METHOD_PERMIT2) {
    if (!payment.txTo) return 'payment_unchecked';
    if (payment.txTo.toLowerCase() !== PERMIT2_ADDRESS) return 'payment_mismatch';
    const body = (payment.input.startsWith('0x') ? payment.input.slice(2) : payment.input).toLowerCase();
    if (!body.startsWith(PERMIT2_SELECTOR.slice(2))) return 'payment_mismatch';
    if (body.length < 8 + 64 * 7) return 'payment_mismatch';
    const wordAt = (n: number) => body.slice(8 + n * 64, 8 + (n + 1) * 64);
    const token = `0x${wordAt(0).slice(24)}`;
    const nonce = `0x${wordAt(2)}`;
    const owner = `0x${wordAt(6).slice(24)}`;
    let amount: bigint;
    try {
      amount = BigInt(`0x${wordAt(1)}`);
    } catch {
      return 'payment_mismatch';
    }
    if (token !== usdc) return 'payment_mismatch';
    if (amount !== line.value) return 'payment_mismatch';
    if (nonce !== line.nonce.toLowerCase()) return 'payment_mismatch';
    if (owner !== line.from.toLowerCase()) return 'payment_mismatch';
    return 'ok';
  }
  return 'payment_mismatch';
}

function safeHour(value: bigint): number | null {
  if (value < 0n || value > BigInt(MAX_TREE_SIZE)) return null;
  return Number(value);
}

/**
 * Freeze and key-retirement gate. A missing field is not a halt: the
 * pre-hardening bytecode has no getter, and the chain reader leaves the
 * field unset when that getter reverts. `unreadable` is a failed read.
 */
export function anchorHalt(
  world: Pick<V13World, 'frozen' | 'frozenEpoch' | 'keyCutoff'>,
  epoch: number,
): { ok: true } | { ok: false; exit: 1 | 2; reason: 'anchor_frozen' | 'key_retired' | 'anchor_state_unreadable' } {
  if (world.frozen === 'unreadable' || world.keyCutoff === 'unreadable') {
    return { ok: false, exit: 2, reason: 'anchor_state_unreadable' };
  }
  if (world.frozen === 'yes') {
    const at = world.frozenEpoch;
    if (!isJsonInteger(at) || at < 0) return { ok: false, exit: 2, reason: 'anchor_state_unreadable' };
    if (epoch > at) return { ok: false, exit: 1, reason: 'anchor_frozen' };
  }
  const cut = world.keyCutoff;
  if (cut && cut.retired) {
    if (!isJsonInteger(cut.epoch) || cut.epoch < 0) return { ok: false, exit: 2, reason: 'anchor_state_unreadable' };
    if (epoch > cut.epoch) return { ok: false, exit: 1, reason: 'key_retired' };
  }
  return { ok: true };
}

function anchorTiming(hourStart: number, anchorTime: number): string {
  const deadline = hourStart + 3600 + MAX_ANCHOR_LAG;
  if (anchorTime <= deadline) return 'anchored on time';
  const mins = Math.ceil((anchorTime - deadline) / 60);
  return `anchored late (+${mins} min)`;
}

export function runV13(receipt: unknown, world: V13World, hooks: V13Hooks): V13Result {
  const servedUnchecked = isServedShape(receipt);
  const done: Partial<V13Checks> = {};
  const finish = (result: V13Result): V13Result => {
    if (servedUnchecked) result.servedNote = SERVED_UNCHECKED_NOTE;
    return result;
  };
  const stop = (
    exit: 0 | 1 | 2,
    reason: string,
    scope: V13World,
    patch: Partial<V13Checks>,
    message: string,
  ): V13Result => finish(fail(exit, reason, scope, { ...done, ...patch }, message));
  const parsed = parseV13Receipt(receipt);
  if (!parsed.ok) {
    const reason = parsed.reason;
    const shape = reason === 'caller_supplied_leaf' || reason === 'caller_supplied_tree_size' || reason === 'bad_receipt';
    return stop(1, reason, world, { shape: shape ? 'fail' : 'pass' }, messageOf(reason));
  }
  done.shape = 'pass';
  if (parsed.receipt.served && hooks.epochProof && !hooks.epochProof(parsed.receipt.served.epochProof)) {
    return stop(1, 'bad_receipt', world, { shape: 'fail' }, messageOf('bad_receipt'));
  }
  if (!world.snapshotSigned) {
    return stop(1, 'snapshot_signature_invalid', world, { key_window: 'fail' }, messageOf('snapshot_signature_invalid'));
  }
  if (!world.history.ok) {
    const reason = world.history.reason || 'issuer_history_invalid';
    return stop(1, reason, world, { key_window: 'fail' }, messageOf(reason));
  }
  const listed = contractsFromPayload(world.bundledPayload);
  if (!listed.ok) return stop(1, listed.reason, world, { key_window: 'fail' }, messageOf(listed.reason));
  const narrowing = readNarrowing(world.narrowing);
  if (!narrowing.ok) return stop(1, narrowing.reason, world, { key_window: 'fail' }, messageOf(narrowing.reason));
  const applied = applyNarrowing(listed.pins, narrowing.rows);
  if (!applied.ok) return stop(1, applied.reason, world, { key_window: 'fail' }, messageOf(applied.reason));
  if (!world.line) {
    if (world.lineReason === 'verifier_runtime_missing') {
      return stop(2, 'verifier_runtime_missing', world, { anchor: 'could_not_check' }, messageOf('verifier_runtime_missing'));
    }
    if (world.lineReason === 'sigma_not_core') {
      return stop(1, 'sigma_not_core', world, { shape: 'fail' }, messageOf('sigma_not_core'));
    }
    return stop(1, 'bad_line', world, { shape: 'fail' }, world.lineReason || messageOf('bad_line'));
  }
  let pin: ContractPin | null = null;
  if (parsed.receipt.served) {
    const address = servedContract(applied.pins, world.line.chainId);
    pin = address == null ? null : applied.pins.find((item) => item.chainId === world.line?.chainId && item.address === address) ?? null;
    if (pin) parsed.receipt.contract = pin.address;
  } else {
    pin = applied.pins.find((item) => item.chainId === world.line?.chainId && item.address === parsed.receipt.contract) ?? null;
  }
  if (!pin) return stop(2, 'contract_not_pinned', world, { anchor: 'could_not_check' }, messageOf('contract_not_pinned'));
  done.key_window = 'pass';
  if (!world.rpcConfigured) return stop(2, 'rpc_unconfigured', world, { anchor: 'could_not_check' }, messageOf('rpc_unconfigured'));
  if (world.rpcReason === 'rpc_disagreement') return stop(2, 'rpc_disagreement', world, { anchor: 'could_not_check' }, messageOf('rpc_disagreement'));
  if (world.getterReason === 'rpc_disagreement') return stop(2, world.getterReason, world, { anchor: 'could_not_check' }, messageOf(world.getterReason));
  if (world.getterReason) return stop(2, 'rpc_unreachable', world, { anchor: 'could_not_check' }, messageOf('rpc_unreachable'));
  if (world.canonical === 'unreachable') return stop(2, 'rpc_unreachable', world, { anchor: 'could_not_check' }, messageOf('rpc_unreachable'));
  if (world.finalizedNumber == null) return stop(2, 'finality_unavailable', world, { anchor: 'could_not_check' }, messageOf('finality_unavailable'));
  if (parsed.receipt.epoch === 0) return stop(1, 'bad_epoch', world, { anchor: 'fail' }, messageOf('bad_epoch'));
  if (world.headAbsent) return stop(2, 'not_anchored', world, { anchor: 'could_not_check' }, messageOf('not_anchored'));
  const mine = world.events.filter((event) => event.address.toLowerCase() === parsed.receipt.contract);
  const stored = mine.filter((event) => event.epoch === BigInt(parsed.receipt.epoch) && event.blockNumber <= (world.finalizedNumber as number));
  stored.sort((a, b) => a.logIndex - b.logIndex);
  // An anchored head whose tree does not contain the index is invalid.
  // The epoch was written once; a later leaf is a later epoch, not this one.
  if (stored[0] && BigInt(parsed.receipt.index) >= stored[0].size) {
    return stop(1, 'not_first_anchor', world, { anchor: 'fail', log_inclusion: 'fail' }, messageOf('not_first_anchor'));
  }
  const earliest = firstCovering(mine, parsed.receipt.index, world.finalizedNumber);
  const claimed = firstCovering(
    mine.filter((event) => event.epoch === BigInt(parsed.receipt.epoch)),
    parsed.receipt.index,
    world.finalizedNumber,
  );
  const head = claimed ?? earliest;
  if (!head) return stop(2, 'pre_anchor', world, { anchor: 'could_not_check', log_inclusion: 'could_not_check' }, messageOf('pre_anchor'));
  const sized = treeSizeFromHead(head.size);
  if (!sized.ok) return stop(1, 'tree_size_above_cap', world, { log_inclusion: 'fail' }, messageOf('tree_size_above_cap'));
  if (head.kind !== 0 && head.kind !== 1) {
    return stop(1, 'unknown_anchor_kind', world, { anchor: 'fail' }, messageOf('unknown_anchor_kind'));
  }
  if (head.epoch !== BigInt(parsed.receipt.epoch)) {
    return stop(1, 'not_first_anchor', world, { anchor: 'fail' }, messageOf('not_first_anchor'));
  }
  // Claimed-epoch head only. firstHourly below still feeds proof math.
  // On a body that can exit 0 the two state roots are the same: the RPC
  // world marks every head kind 0, and a prior epoch that covers the index
  // is not_first_anchor before this comparison can succeed.
  if (parsed.receipt.served && !servedHeadAgrees(parsed.receipt.served, head)) {
    return stop(1, 'served_field_mismatch', world, { anchor: 'fail' }, messageOf('served_field_mismatch'));
  }
  if (head.epoch > 0n && world.priorStatus === 'unreadable') {
    return stop(2, 'prior_epoch_missing', world, { anchor: 'could_not_check' }, messageOf('prior_epoch_missing'));
  }
  const priors = mine.filter((event) => event.epoch === head.epoch - 1n && event.blockNumber <= (world.finalizedNumber as number));
  priors.sort((a, b) => b.logIndex - a.logIndex);
  const prior = priors[0];
  if (head.epoch > 1n && !prior) {
    return stop(2, 'prior_epoch_missing', world, { anchor: 'could_not_check' }, messageOf('prior_epoch_missing'));
  }
  if (earliest && head.epoch > earliest.epoch + 1n) {
    return stop(1, 'not_first_anchor', world, { anchor: 'fail' }, messageOf('not_first_anchor'));
  }
  if (head.epoch > 0n && prior && prior.size > BigInt(parsed.receipt.index)) {
    return stop(1, 'not_first_anchor', world, { anchor: 'fail' }, messageOf('not_first_anchor'));
  }
  const allowedVersions = pin.checkpointVersions ?? [1];
  if (world.checkpointVersion == null || !allowedVersions.includes(world.checkpointVersion)) {
    return stop(2, 'checkpoint_version', world, { anchor: 'could_not_check' }, messageOf('checkpoint_version'));
  }
  // Code hash before freeze or retirement. A spoofed revert must not pass
  // as "not frozen" and then reach a later pin check.
  if (!world.codeHash) return stop(2, 'code_unreadable', world, { anchor: 'could_not_check' }, messageOf('code_unreadable'));
  if (world.codeHash.toLowerCase() !== pin.codeHash.toLowerCase()) {
    return stop(2, 'code_hash_mismatch', world, { anchor: 'could_not_check' }, messageOf('code_hash_mismatch'));
  }
  if (runtimeClass(world.codeHash) !== 'pre' && !anchorStateDecoded(world)) {
    return stop(2, 'anchor_state_unreadable', world, { anchor: 'could_not_check' }, messageOf('anchor_state_unreadable'));
  }
  const halted = anchorHalt(world, parsed.receipt.epoch);
  if (!halted.ok) {
    return stop(halted.exit, halted.reason, world, {
      anchor: halted.exit === 1 ? 'fail' : 'could_not_check',
    }, messageOf(halted.reason));
  }
  // A genesisHourStart() revert is v0 (no getter). The pin's bounds stand.
  if (world.chainGenesis != null && world.chainGenesis !== pin.genesisHourStart) {
    return stop(1, 'hour_outside_coverage', world, { anchor: 'fail' }, messageOf('hour_outside_coverage'));
  }
  const hour = safeHour(head.hourStart);
  if (hour == null || !hourInCoverage(pin, hour)) {
    return stop(1, 'hour_outside_coverage', world, { anchor: 'fail' }, messageOf('hour_outside_coverage'));
  }
  const revoke = applied.revokeAfter.get(pinKey(pin.chainId, pin.address));
  if (revoke != null && parsed.receipt.epoch > revoke) {
    return stop(1, 'revoked_after_epoch', world, { anchor: 'fail' }, messageOf('revoked_after_epoch'));
  }
  if (pin.predecessor !== ZERO_ADDRESS) {
    if (world.successor === 'unreadable') return stop(2, 'successor_unreadable', world, { anchor: 'could_not_check' }, messageOf('successor_unreadable'));
    if (world.successor !== 'match') return stop(1, 'lineage_successor_mismatch', world, { anchor: 'fail' }, messageOf('lineage_successor_mismatch'));
  }
  if (world.ownRetired === 'successor_unreadable') {
    return stop(2, 'successor_unreadable', world, { anchor: 'could_not_check' }, messageOf('successor_unreadable'));
  }
  done.anchor = 'pass';
  const leaf = hooks.leafHash(world.line.bytes);
  if (!leaf.ok) return stop(1, 'bad_line', world, { shape: 'fail' }, messageOf('bad_line'));
  const included = hooks.verifyInclusion(bytesToHex(leaf.hash), parsed.receipt.index, sized.size, head.root, parsed.receipt.proof);
  if (!included.ok) return stop(1, 'not_in_log', world, { log_inclusion: 'fail' }, messageOf('not_in_log'));
  const hourly = firstHourly(mine, parsed.receipt.index, world.finalizedNumber);
  const stateRoot = hourly ? hourly.stateRoot : head.stateRoot;
  const proved = hooks.stateOk(stateRoot);
  const proof = proved === true
    ? { ok: true, reason: null, exit: 0 as 0 | 1 | 2 }
    : proved === false
      ? { ok: false, reason: 'state_unproven', exit: 2 as 0 | 1 | 2 }
      : { ok: proved.ok, reason: proved.reason, exit: proved.exit ?? (proved.ok ? 0 : 2) };
  if (!proof.ok && !hourly && proof.exit === 1) {
    return stop(2, 'pending_hourly_close', world, { log_inclusion: 'could_not_check' }, messageOf('pending_hourly_close'));
  }
  if (!proof.ok && proof.exit === 1) {
    return stop(1, proof.reason || 'not_in_state', world, { log_inclusion: 'fail' }, messageOf(proof.reason || 'not_in_state'));
  }
  if (!proof.ok) {
    return stop(2, proof.reason || 'state_unproven', world, { log_inclusion: 'could_not_check' }, messageOf(proof.reason || 'state_unproven'));
  }
  // Both fields are required on a v13 receipt. Older shapes never reach this path.
  const requirePaymentSlot = true;
  if (requirePaymentSlot && (parsed.receipt.saltedBook == null || parsed.receipt.paymentProof.length < 32)) {
    return stop(2, 'payment_unchecked', world, { payment_binding: 'could_not_check' }, PAYMENT_SLOT_MISSING);
  }
  if (requirePaymentSlot) {
    const bound = hooks.paymentOk
      ? hooks.paymentOk(leaf.hash, parsed.receipt.saltedBook, parsed.receipt.paymentProof, stateRoot)
      : { ok: false, exit: 2 as const, reason: 'payment_unchecked' };
    if (!bound.ok) {
      const exit = bound.exit === 1 ? 1 : 2;
      return stop(exit, bound.reason || 'payment_unchecked', world, {
        payment_binding: exit === 1 ? 'fail' : 'could_not_check',
      }, messageOf(bound.reason || 'payment_unchecked'));
    }
  }
  // After payment, so a payment mismatch stays exit 1.
  if (hooks.slotShape) {
    const shape = hooks.slotShape(stateRoot);
    if (!shape.ok) {
      return stop(2, shape.reason || 'newer_rules', world, { log_inclusion: 'could_not_check' }, messageOf(shape.reason || 'newer_rules'));
    }
  }
  done.log_inclusion = 'pass';
  if (world.line.blockNumber > head.blockNumber) {
    return stop(1, 'payment_after_anchor', world, { payment_binding: 'fail' }, messageOf('payment_after_anchor'));
  }
  if (world.canonical === 'unknown_block') return stop(2, 'unknown_block', world, { payment_binding: 'could_not_check' }, messageOf('unknown_block'));
  if (world.canonical === 'not_final') return stop(2, 'block_not_final', world, { payment_binding: 'could_not_check' }, messageOf('block_not_final'));
  if (world.canonical === 'finality_unavailable') return stop(2, 'finality_unavailable', world, { payment_binding: 'could_not_check' }, messageOf('finality_unavailable'));
  if (world.canonical === 'reorged') return stop(1, 'reorged', world, { payment_binding: 'fail' }, messageOf('reorged'));
  if (!world.payment) return stop(2, 'rpc_unreachable', world, { payment_binding: 'could_not_check' }, messageOf('rpc_unreachable'));
  const paid = paymentStatus(world.line, world.payment);
  if (paid === 'wrong_block_hash') return stop(1, 'wrong_block_hash', world, { payment_binding: 'fail' }, messageOf('wrong_block_hash'));
  if (paid === 'header_unchecked') return stop(2, 'payment_unchecked', world, { payment_binding: 'could_not_check' }, messageOf('payment_unchecked'));
  if (paid === 'payment_unchecked') return stop(2, 'rpc_unreachable', world, { payment_binding: 'could_not_check' }, messageOf('rpc_unreachable'));
  if (paid !== 'ok') return stop(1, 'payment_mismatch', world, { payment_binding: 'fail' }, messageOf('payment_mismatch'));
  return finish({
    exit: 0,
    reason: null,
    message: 'PAYMENT PROVEN',
    prints: [
      'payment: chain-proven',
      'committed by payer, not attested by seller',
      'request binding: not checked (bind-v1 not implemented)',
      'content: UNVERIFIED',
      'uniqueness: see statement',
      `hour: ${hour}`,
      `window: [${world.line.blockNumber}, ${head.blockNumber}]`,
      ...(world.anchorTime == null ? [] : [anchorTiming(hour, world.anchorTime)]),
      ...((world.rpcHosts ?? []).map((host) => `rpc: ${host}`)),
    ],
    liveExtension: world.liveExtension,
    checks: {
      signature: 'could_not_check',
      key_window: 'pass',
      payment_binding: 'pass',
      log_inclusion: 'pass',
      anchor: 'pass',
      shape: 'pass',
    },
    history: world.history,
    hourStart: hour,
    anchorBlock: head.blockNumber,
    paymentBlock: world.line.blockNumber,
  });
}

export { padAddress, padWord };
