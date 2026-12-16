/**
 * Check a receipt leaf against a signed tree head, then against the two
 * anchors that publish that root: an SPL Memo on Solana and calldata on Base.
 *
 * Inclusion is local. The chain checks use the RPC you pass. A matching memo
 * and matching calldata show the issuer published this root. They do not show
 * the payment.
 */
import { createHash } from 'node:crypto';
import {
  compileAnchorWallets,
  headOmitsPinnedSigner,
  LEGACY_HEAD_UNPINNED_SIGNER,
  sameBaseAddress,
  verifyAnchorWalletDocument,
  verifyTreeHeadTrust,
  walletListed,
  type AnchorWalletList,
} from './anchor-trust.js';
import { BASE_RPC_URL } from './base-payer.js';
import { unloggedReasonForTask, verifyEpochLink, verifyEpochRecord, type EpochRecord } from './epoch.js';
import { assessIssuerPin, type AssessIssuerPinInput, type IssuerPinAssessment } from './issuer-pin.js';
import type { IssuerHistoryDocument } from './issuer-history.js';
import type { Es256Jwk } from './jws.js';
import { boundRowHash } from './row-hash.js';
import { SOLANA_RPC_URL } from './solana-payer.js';
import { assertOnline, isOfflineError } from './offline.js';
import { jsonRpc, rpcFailureReason } from './rpc-deadline.js';

export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const MEMO_PROGRAM_ID_V1 = 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo';

/**
 * Full `getGenesisHash` values. CAIP-2 references keep only the first 32
 * characters, and `getGenesisHash` returns the whole base58 hash. A prefix
 * compare never matches mainnet-beta.
 */
export const SOLANA_GENESIS: Record<string, string> = {
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
};

export const BASE_MAINNET_CHAIN_ID = 8453;

/**
 * Blocks the Base anchor must sit behind the tip before it counts.
 * Base block time is about 2 seconds, so 12 blocks is about 24 seconds.
 * Twelve confirmations means the receipt is mined and successful.
 * It is not finality. A requirement that the block be at or below `safe`
 * is a follow-up.
 */
export const BASE_ANCHOR_MIN_CONFIRMATIONS = 12;

/** Solana `getTransaction` commitment for an anchor. Confirmed is not enough. */
export const SOLANA_ANCHOR_COMMITMENT = 'finalized' as const;

/** JSON-RPC budget for one Base anchor call. A hung node is not a pass. */
export const ANCHOR_RPC_TIMEOUT_MS = 8_000;

/**
 * JSON-RPC budget for one Solana anchor call. The public mainnet-beta RPC
 * takes 11-15 s for a historical `getTransaction` at `finalized`, so the Base
 * budget would turn every older anchor into `solana_rpc_timeout`. Still bounded.
 */
export const SOLANA_ANCHOR_RPC_TIMEOUT_MS = 30_000;

const ANCHOR_PROVES_LEAF = 'This receipt leaf is inside the tree of the stated size, under the stated root.';
const ANCHOR_PROVES_HEAD = 'The tree head carries a valid ES256 issuer signature. The kid is trusted by the production pin, issuer history, or JWKS, and the signed root, size, epoch, and anchors match the head.';
const ANCHOR_PROVES_SOLANA = 'The Solana transaction memo contains that root, its fee payer is the signed fee payer, the transaction is finalized, and the RPC genesis hash is the cluster named on the head.';
const ANCHOR_PROVES_BASE = `The Base transaction receipt succeeded, its block is at least ${BASE_ANCHOR_MIN_CONFIRMATIONS} blocks below the tip, its calldata is that same root, on chain id 8453, and its sender is the signed anchor wallet.`;
const ANCHOR_PROVES_WALLETS = 'Those wallets are on the issuer anchor-wallet list: the package pin, or a signed well-known or issuer-history list.';

/**
 * Every statement a fully anchored (Solana and Base) head can support.
 * Reference text only: it is not what any particular result proves. A
 * consumer that shows what a check proved must use the result's own
 * `proves` array (built by {@link anchorProves}), which names only the
 * chains that were checked and passed. Showing this list for a Base-only
 * or partial result overstates it.
 */
export const ANCHOR_PROVES = [
  ANCHOR_PROVES_LEAF,
  ANCHOR_PROVES_HEAD,
  ANCHOR_PROVES_SOLANA,
  ANCHOR_PROVES_BASE,
  ANCHOR_PROVES_WALLETS,
];

/**
 * `proves` for a verified or partial anchor result. A chain line appears only
 * when that chain was checked and its transaction passed, so a Base-only head
 * never claims a Solana memo, and the reverse. With no chain verified, only
 * the leaf and head statements remain.
 */
export function anchorProves(chains: { solana: boolean; base: boolean }): string[] {
  const out = [ANCHOR_PROVES_LEAF, ANCHOR_PROVES_HEAD];
  if (chains.solana) out.push(ANCHOR_PROVES_SOLANA);
  if (chains.base) out.push(ANCHOR_PROVES_BASE);
  if (chains.solana || chains.base) out.push(ANCHOR_PROVES_WALLETS);
  return out;
}

export const ANCHOR_DOES_NOT_PROVE = [
  'It does not prove the payment, the payer, the payee, or the model output.',
  'It does not prove a receipt appended after this tree size is inside the root.',
  'It does not prove the issuer included only honest rows. It proves this leaf hashes into the published root.',
  'It does not prove the RPC itself is honest. It checks the transaction and genesis hash that RPC returned.',
  'It does not read the on-chain issuer-root registry or the DNS anchor. Those sources are reserved and are not consulted.',
];

export interface InclusionStep {
  hash: string;
  /** Ignored. RFC 9162 uses the leaf index and the tree size to pick the side. */
  position?: string;
}

export interface AnchorReceipt {
  task_id?: string;
  row_hash?: string | null;
  book_chain?: { row_hash?: string | null } | null;
}

export interface AnchorInclusion {
  task_id?: string;
  status?: string;
  anchor_status?: string;
  leaf_index: number;
  tree_size: number;
  live_tree_size?: number | null;
  anchored_tree_size?: number | null;
  root: string;
  leaf?: string;
  row_hash?: string | null;
  proof?: InclusionStep[] | null;
}

export interface AnchorHead {
  root: string;
  tree_size?: number;
  epoch?: number | null;
  prev_epoch_root?: string | null;
  prev_epoch_size?: number | null;
  anchor_tx?: string | null;
  anchor?: { tx?: string | null; calldata?: string | null; chain_id?: number | null } | null;
  anchors?: {
    base?: {
      tx?: string | null;
      calldata?: string | null;
      chain_id?: number | null;
      status?: string;
      from?: string | null;
    } | null;
    solana?: {
      signature?: string | null;
      slot?: number | null;
      cluster?: string | null;
      memo?: string | null;
      status?: string | null;
      fee_payer?: string | null;
    } | null;
  } | null;
  issuer_signature?: {
    jws?: string;
    kid?: string;
    issuer_jwk?: Es256Jwk;
  };
  schema?: string;
  payload_version?: number;
  published_at?: string | null;
}

interface SolanaIx {
  program?: string;
  programId?: string;
  parsed?: string | { memo?: string; info?: string };
}

export interface SolanaAnchorTx {
  slot?: number;
  /** Set by some RPCs. Anything other than `finalized` is not an anchor. */
  confirmationStatus?: string | null;
  /** Set when the fetcher recorded the commitment it requested. */
  commitment?: string | null;
  meta?: {
    err?: unknown;
    logMessages?: string[];
    innerInstructions?: Array<{ instructions?: SolanaIx[] }>;
  } | null;
  transaction?: {
    signatures?: string[];
    message?: {
      instructions?: SolanaIx[];
      accountKeys?: Array<{ pubkey?: string; signer?: boolean } | string>;
    };
  };
}

export interface BaseAnchorTx {
  hash?: string;
  input?: string;
  /**
   * Chain id from `eth_chainId`. Null means the RPC did not name a chain.
   * A missing id is not skipped.
   */
  chainId?: number | string | null;
  from?: string;
  /** Receipt status. `0x1` / `1` succeeded. `0x0` / `0` reverted. Null means no receipt. */
  status?: number | string | null;
  blockNumber?: number | string | null;
  /** Tip from `eth_blockNumber`. Depth is tip minus the anchor block. */
  tipBlockNumber?: number | string | null;
  /**
   * Chain id carried on the transaction itself, when the node sent one.
   * A value that disagrees with `chainId` is not an anchor.
   */
  txChainId?: number | string | null;
  /** Set when the fetcher already classified an RPC failure. */
  rpcCode?: string | null;
}

export interface AnchorWitnessResult {
  overall: 'verified' | 'partial' | 'pending' | 'failed' | 'not_in_log' | 'could_not_check';
  root: string | null;
  inclusion: {
    valid: boolean;
    leaf: string | null;
    leaf_source: string;
    reason?: string;
    unlogged_reason?: string;
    anchored_tree_size?: number | null;
    live_tree_size?: number | null;
  };
  solana: {
    checked: boolean;
    valid: boolean;
    signature: string | null;
    slot: number | null;
    cluster: string | null;
    memo: string | null;
    fee_payer: string | null;
    reason?: string;
    /** RPC attempts made for this side, across the fallback list. */
    attempts?: number;
    /** Endpoint that gave the last answer. */
    rpc?: string;
  };
  base: {
    checked: boolean;
    valid: boolean;
    tx: string | null;
    chain_id: number | null;
    from: string | null;
    reason?: string;
    attempts?: number;
    rpc?: string;
  };
  /**
   * 0.4.10: a chain whose RPC lookup failed (error, timeout, null) while the
   * other claimed chain confirmed the root. The result stays verified and the
   * failed lookup is reported here, as `solana:solana_rpc_error` and similar.
   */
  anchor_warnings?: string[];
  head_signature: {
    checked: boolean;
    valid: boolean;
    kid: string | null;
    trust: string | null;
    reason?: string;
    message?: string;
  };
  anchor_wallets: {
    base_from: string | null;
    solana_fee_payer: string | null;
    sources: AnchorWalletList['sources'];
    not_consulted: AnchorWalletList['not_consulted'];
  };
  proves: string[];
  does_not_prove: string[];
  errors: string[];
  issuer_pin: IssuerPinAssessment;
}

function sha256(buf: Uint8Array): Buffer {
  return createHash('sha256').update(buf).digest();
}

export function leafHash(bytes: Uint8Array): Buffer {
  return sha256(Buffer.concat([Buffer.from([0x00]), Buffer.from(bytes)]));
}

function nodeHash(left: Uint8Array, right: Uint8Array): Buffer {
  return sha256(Buffer.concat([Buffer.from([0x01]), left, right]));
}

export function normalizeRoot(root: string | null | undefined): string | null {
  const hex = String(root || '').replace(/^0x/, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

function half(n: number): number {
  return Math.floor(n / 2);
}

/**
 * RFC 9162 fold. Returns the recomputed root, or null when the proof is the
 * wrong length for `(index, treeSize)` or a sibling is not 32 bytes.
 * Index and tree size choose the side. A `position` label is not read here.
 */
export function inclusionRoot(
  leaf: Buffer,
  index: number,
  treeSize: number,
  proof: InclusionStep[],
): string | null {
  if (!Array.isArray(proof)) return null;
  const leafIndex = Number(index);
  const size = Number(treeSize);
  if (!Number.isSafeInteger(leafIndex) || !Number.isSafeInteger(size)) return null;
  if (leafIndex < 0 || leafIndex >= size) return null;
  let fn = leafIndex;
  let sn = size - 1;
  let hash: Buffer = Buffer.from(leaf);
  for (const step of proof) {
    if (sn === 0) return null;
    if (!step || !/^[0-9a-fA-F]{64}$/.test(step.hash)) return null;
    const sib = Buffer.from(step.hash, 'hex');
    const siblingOnLeft = (fn % 2) === 1 || fn === sn;
    if (siblingOnLeft) {
      hash = nodeHash(sib, hash);
      if ((fn % 2) === 0) {
        while ((fn % 2) === 0 && fn !== 0) {
          fn = half(fn);
          sn = half(sn);
        }
      }
    } else {
      hash = nodeHash(hash, sib);
    }
    fn = half(fn);
    sn = half(sn);
  }
  if (sn !== 0) return null;
  return hash.toString('hex');
}

/**
 * A present `position` label must name the side `index` and `treeSize` already
 * chose. An omitted label does not. This is the inclusion-proof check. The
 * public audit path folds with `inclusionRoot` and does not read the label.
 */
function positionAgrees(index: number, treeSize: number, proof: InclusionStep[]): boolean {
  if (!Array.isArray(proof)) return false;
  const leafIndex = Number(index);
  const size = Number(treeSize);
  if (!Number.isSafeInteger(leafIndex) || !Number.isSafeInteger(size)) return false;
  if (leafIndex < 0 || leafIndex >= size) return false;
  let fn = leafIndex;
  let sn = size - 1;
  for (const step of proof) {
    if (sn === 0) return false;
    const siblingOnLeft = (fn % 2) === 1 || fn === sn;
    if (typeof step?.position === 'string' && step.position !== '' && step.position !== (siblingOnLeft ? 'left' : 'right')) {
      return false;
    }
    if (siblingOnLeft && (fn % 2) === 0) {
      while ((fn % 2) === 0 && fn !== 0) {
        fn = half(fn);
        sn = half(sn);
      }
    }
    fn = half(fn);
    sn = half(sn);
  }
  return true;
}

/**
 * RFC 9162 §2.1.3.2 inclusion. `index` and `treeSize` choose left or right
 * at each step. A `position` label is not the source of that side. When a
 * label is present it must name the side the index already chose, so a
 * swapped label fails. An omitted label does not. A proof whose length is
 * not the length that pair requires is rejected, as is `index >= treeSize`.
 * Leaf and node bytes stay SHA-256(0x00 || leaf) and SHA-256(0x01 || left ||
 * right). Consistency proofs and the empty root are not this function.
 */
export function verifyMerkleInclusion(
  leaf: Buffer,
  index: number,
  treeSize: number,
  rootHex: string,
  proof: InclusionStep[],
): boolean {
  const root = String(rootHex || '').replace(/^0x/, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(root)) return false;
  if (!positionAgrees(index, treeSize, proof)) return false;
  return inclusionRoot(leaf, index, treeSize, proof) === root;
}

export interface ParsedAnchorMemo {
  version?: 1 | 2;
  scope: string;
  day: string;
  root: string;
  prev: string;
  epoch?: number;
  prev_epoch_root?: string;
  prev_epoch_size?: number;
  bundle_index_hash?: string;
}

function memoIdentity(scope: string, day: string, root: string, prev: string): ParsedAnchorMemo | null {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(scope)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  if (!/^[0-9a-f]{64}$/.test(root) || !/^[0-9a-f]{64}$/.test(prev)) return null;
  return { scope, day, root, prev };
}

/** v1 memos stay valid. v2 adds epoch, prev_epoch_root, prev_epoch_size, and the bundle index hash. */
export function parseAnchorMemo(memo: string): ParsedAnchorMemo | null {
  const parts = String(memo || '').split(':');
  if (parts[0] !== 'chit402' || parts[1] !== 'root') return null;
  if (parts.length === 7 && parts[2] === 'v1') {
    const base = memoIdentity(parts[3], parts[4], parts[5], parts[6]);
    return base ? { version: 1, ...base } : null;
  }
  if (parts.length === 11 && parts[2] === 'v2') {
    const base = memoIdentity(parts[3], parts[4], parts[5], parts[6]);
    if (!base) return null;
    const epoch = Number(parts[7]);
    const prevEpoch = parts[8];
    const size = Number(parts[9]);
    const bundle = parts[10];
    if (!Number.isInteger(epoch) || epoch < 1) return null;
    if (!/^[0-9a-f]{64}$/.test(prevEpoch) || !/^[0-9a-f]{64}$/.test(bundle)) return null;
    if (!Number.isInteger(size) || size < 0) return null;
    return {
      version: 2,
      ...base,
      epoch,
      prev_epoch_root: prevEpoch,
      prev_epoch_size: size,
      bundle_index_hash: bundle,
    };
  }
  return null;
}

function isMemoIx(ix: SolanaIx): boolean {
  const program = ix.program || '';
  const programId = ix.programId || '';
  return program === 'spl-memo'
    || programId === MEMO_PROGRAM_ID
    || programId === MEMO_PROGRAM_ID_V1;
}

export function extractMemos(tx: SolanaAnchorTx | null | undefined): string[] {
  if (!tx) return [];
  const found: string[] = [];
  const push = (value: string) => {
    if (value && !found.includes(value)) found.push(value);
  };
  const visit = (ix: SolanaIx | undefined) => {
    if (!ix || !isMemoIx(ix)) return;
    if (typeof ix.parsed === 'string') push(ix.parsed);
    else if (ix.parsed && typeof ix.parsed.memo === 'string') push(ix.parsed.memo);
    else if (ix.parsed && typeof ix.parsed.info === 'string') push(ix.parsed.info);
  };
  for (const ix of tx.transaction?.message?.instructions || []) visit(ix);
  for (const inner of tx.meta?.innerInstructions || []) {
    for (const ix of inner.instructions || []) visit(ix);
  }
  for (const line of tx.meta?.logMessages || []) {
    const match = /Memo \(len \d+\): "(.*)"/.exec(line);
    if (match) push(match[1]);
  }
  return found;
}

/**
 * Anchor RPC error classes (0.4.10):
 * - `rpc_timeout` and `rpc_transport` (network failure, HTTP status) are the
 *   only failures the other chain may cover.
 * - `rpc_invalid_params` (JSON-RPC -32602 / -32600): that endpoint refused
 *   a well-formed ref. Treated as the endpoint rejecting the call; the next
 *   endpoint is asked. Only the format check yields `anchor_ref_invalid`.
 * - `rpc_rejected` is everything else (JSON-RPC error object, a body that is
 *   not JSON, a refused redirect, a bad URL, a code exception). Not covered.
 */
export type AnchorRpcClass = 'rpc_timeout' | 'rpc_transport' | 'rpc_invalid_params' | 'rpc_rejected';

const TRANSPORT_MESSAGE = /^(rpc_http_\d{3}|rpc_network(:.*)?|HTTP \d{3})$|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|connection reset/i;

export function classifyAnchorRpcError(err: unknown): AnchorRpcClass {
  if (isOfflineError(err)) return 'rpc_transport';
  const message = err instanceof Error ? err.message : String(err);
  if (message === 'rpc_timeout' || /^(base|solana)_rpc_timeout$/.test(message)) return 'rpc_timeout';
  if (message === 'rpc_transport' || /^(base|solana)_rpc_error$/.test(message)) return 'rpc_transport';
  if (message === 'rpc_invalid_params' || message === 'anchor_ref_invalid') return 'rpc_invalid_params';
  if (message === 'rpc_rejected' || /^(base|solana)_rpc_rejected$/.test(message)) return 'rpc_rejected';
  const code = (err as { rpcCode?: unknown } | null)?.rpcCode;
  if (code === -32602 || code === -32600) return 'rpc_invalid_params';
  if (code !== undefined) return 'rpc_rejected';
  if (rpcFailureReason(err) === 'rpc_timeout') return 'rpc_timeout';
  if (TRANSPORT_MESSAGE.test(message)) return 'rpc_transport';
  return 'rpc_rejected';
}

function anchorRpcError(err: unknown): Error {
  return new Error(classifyAnchorRpcError(err));
}

/**
 * One JSON-RPC call through the shared helper. The timeout is this anchor's
 * budget: 8s on Base (`ANCHOR_RPC_TIMEOUT_MS`), 30s on Solana
 * (`SOLANA_ANCHOR_RPC_TIMEOUT_MS`). The payer check passes its own budgets.
 */
async function defaultRpc(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs = ANCHOR_RPC_TIMEOUT_MS,
): Promise<unknown> {
  try {
    assertOnline('anchor-rpc');
    return await jsonRpc(url, method, params, undefined, timeoutMs);
  } catch (err) {
    throw anchorRpcError(err);
  }
}

function parseQuantity(value: unknown): number | null {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return value;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  try {
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      const n = BigInt(trimmed);
      if (n > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      return Number(n);
    }
  } catch {
    return null;
  }
  if (/^(0|[1-9]\d*)$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function parseReceiptStatus(value: unknown): 0 | 1 | null {
  const n = parseQuantity(value);
  if (n === 0 || n === 1) return n;
  return null;
}

/**
 * Reasons that mean the anchor was not observed, not that it was a bad anchor.
 * The verdict is COULD_NOT_CHECK. A reverted receipt and a wrong chain are not
 * in this set.
 */
export const ANCHOR_UNCHECKED_REASONS: readonly string[] = Object.freeze([
  'tx_not_found',
  'receipt_missing',
  'block_number_missing',
  'confirmation_shallow',
  'chain_id_missing',
  'receipt_status_missing',
  'not_finalized',
  'base_rpc_null',
  'base_rpc_error',
  'base_rpc_timeout',
  'solana_rpc_null',
  'solana_rpc_error',
  'solana_rpc_timeout',
  'base_rpc_rejected',
  'solana_rpc_rejected',
  'anchor_inconsistent',
]);

const UNCHECKED_ANCHOR = new Set<string>(ANCHOR_UNCHECKED_REASONS);

export function isUncheckedAnchorReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && UNCHECKED_ANCHOR.has(reason);
}

export interface BaseAnchorAssessment {
  ok: boolean;
  reason?: string;
  chainId: number | null;
}

/**
 * A Base anchor counts only when the receipt succeeded, the chain id is the
 * one the head named, and the block is at least `BASE_ANCHOR_MIN_CONFIRMATIONS`
 * behind the tip. A null chain id is not treated as a match.
 */
export function assessBaseAnchor(tx: BaseAnchorTx | null, expectedChain: number): BaseAnchorAssessment {
  if (!tx) return { ok: false, reason: 'tx_not_found', chainId: null };
  if (tx.rpcCode) return { ok: false, reason: tx.rpcCode, chainId: null };
  if (tx.chainId == null || tx.chainId === '') {
    return { ok: false, reason: 'chain_id_missing', chainId: null };
  }
  const chainId = parseQuantity(tx.chainId);
  if (chainId == null) return { ok: false, reason: 'chain_id_missing', chainId: null };
  if (chainId !== Number(expectedChain)) return { ok: false, reason: 'chain_mismatch', chainId };
  if (tx.txChainId != null && tx.txChainId !== '') {
    const embedded = parseQuantity(tx.txChainId);
    if (embedded == null || embedded !== chainId) {
      return { ok: false, reason: 'chain_mismatch', chainId: embedded };
    }
  }
  if (tx.status == null || tx.status === '') {
    return { ok: false, reason: 'receipt_missing', chainId };
  }
  const status = parseReceiptStatus(tx.status);
  if (status == null) return { ok: false, reason: 'receipt_status_missing', chainId };
  if (status === 0) return { ok: false, reason: 'tx_reverted', chainId };
  if (tx.blockNumber == null || tx.blockNumber === '') {
    return { ok: false, reason: 'block_number_missing', chainId };
  }
  const blockNumber = parseQuantity(tx.blockNumber);
  if (blockNumber == null) return { ok: false, reason: 'block_number_missing', chainId };
  if (tx.tipBlockNumber == null || tx.tipBlockNumber === '') {
    return { ok: false, reason: 'base_rpc_null', chainId };
  }
  const tip = parseQuantity(tx.tipBlockNumber);
  if (tip == null) return { ok: false, reason: 'base_rpc_null', chainId };
  if (tip - blockNumber < BASE_ANCHOR_MIN_CONFIRMATIONS) {
    return { ok: false, reason: 'confirmation_shallow', chainId };
  }
  return { ok: true, chainId };
}

function mapAnchorRpcError(err: unknown, side: 'base' | 'solana'): string {
  const message = err instanceof Error ? err.message : '';
  if (message === `${side}_rpc_null`) return message;
  if (side === 'solana' && (message === 'no_genesis' || message === 'not_finalized')) return message;
  const kind = classifyAnchorRpcError(err);
  if (kind === 'rpc_timeout') return `${side}_rpc_timeout`;
  if (kind === 'rpc_transport') return `${side}_rpc_error`;
  // A node refusing a well-formed ref (-32602/-32600) is that endpoint
  // rejecting the call, not proof the ref is bad: only the format check
  // before any call yields anchor_ref_invalid.
  return `${side}_rpc_rejected`;
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Decoded byte length of a base58 string, or null when it is not base58. */
function base58Length(value: string): number | null {
  if (value.length === 0 || value.length > 100) return null;
  let n = 0n;
  for (const ch of value) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    n = n * 58n + BigInt(digit);
  }
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  let bytes = 0;
  while (n > 0n) { n >>= 8n; bytes += 1; }
  return zeros + bytes;
}

/** A Solana transaction signature: base58 of exactly 64 bytes. */
export function isSolanaSignatureRef(value: unknown): boolean {
  return typeof value === 'string' && base58Length(value) === 64;
}

/** A Base transaction hash: 0x and 64 hex digits. */
export function isBaseTxHashRef(value: unknown): boolean {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

/** Public fallback lists. The first entry is the 0.4.9 default. */
export const BASE_ANCHOR_RPC_FALLBACKS: readonly string[] = Object.freeze([
  BASE_RPC_URL,
  'https://base-rpc.publicnode.com',
  'https://1rpc.io/base',
]);
export const SOLANA_ANCHOR_RPC_FALLBACKS: readonly string[] = Object.freeze([
  SOLANA_RPC_URL,
  'https://solana-rpc.publicnode.com',
]);
/** Attempts per endpoint before moving to the next one. */
export const ANCHOR_RPC_ATTEMPTS_PER_URL = 2;
/** Backoff before retry n (0-based) is `base * 2^n`. No jitter, so tests are exact. */
export const ANCHOR_RPC_BACKOFF_MS = 400;
/** Upper bound for `CHIT402_RPC_BACKOFF_MS` and for any backoff step. */
export const ANCHOR_RPC_BACKOFF_MAX_MS = 5_000;
/** No new attempt starts after this much time on one chain. */
export const ANCHOR_RPC_BUDGET_MS: Record<'base' | 'solana', number> = { base: 30_000, solana: 45_000 };

export interface AnchorRetryPolicy {
  attemptsPerUrl?: number;
  backoffMs?: number;
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * The anchor RPC list. `BASE_RPC_URL` / `SOLANA_RPC_URL` set by the caller
 * replace the public list with that one endpoint (still retried). Unset is
 * the public list.
 */
export function anchorRpcUrls(side: 'base' | 'solana', env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = side === 'base' ? env.BASE_RPC_URL : env.SOLANA_RPC_URL;
  if (typeof raw === 'string' && raw.trim() !== '') return [raw.trim()];
  return [...(side === 'base' ? BASE_ANCHOR_RPC_FALLBACKS : SOLANA_ANCHOR_RPC_FALLBACKS)];
}

/** Only an RPC that did not answer is retried, or covered by the other chain. */
export function isRpcLookupFailure(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && /^(base|solana)_rpc_(error|timeout|null)$/.test(reason);
}

function defaultBackoffMs(): number {
  const raw = process.env.CHIT402_RPC_BACKOFF_MS;
  if (raw != null && /^\d{1,6}$/.test(raw)) return Math.min(Number(raw), ANCHOR_RPC_BACKOFF_MAX_MS);
  return ANCHOR_RPC_BACKOFF_MS;
}

/**
 * Run one chain's anchor check against each endpoint in order, with bounded
 * retries. Stops at the first answer that is not an RPC failure (a confirm,
 * a mismatch, or any other reason). The last reason stands when all fail.
 */
export async function runAnchorSide(
  side: 'base' | 'solana',
  urls: readonly string[],
  policy: AnchorRetryPolicy,
  run: (url: string) => Promise<string | undefined>,
): Promise<{ attempts: number; url: string | undefined; reason: string | undefined }> {
  const perUrl = Math.max(1, Math.min(5, policy.attemptsPerUrl ?? ANCHOR_RPC_ATTEMPTS_PER_URL));
  const backoff = Math.min(ANCHOR_RPC_BACKOFF_MAX_MS, Math.max(0, policy.backoffMs ?? defaultBackoffMs()));
  const budget = policy.budgetMs ?? ANCHOR_RPC_BUDGET_MS[side];
  const sleep = policy.sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = policy.now || Date.now;
  const started = now();
  let attempts = 0;
  let reason: string | undefined;
  let used: string | undefined;
  // An endpoint that rejected the call (JSON-RPC error, odd body) is not
  // retried; the next endpoint is asked. The rejection stays the result
  // unless a later endpoint gives a definite answer, so a transport failure
  // on a later endpoint never turns it into something the other chain covers.
  let rejected: string | undefined;
  const done = () => ({ attempts, url: used, reason: rejected && isRpcLookupFailure(reason) ? rejected : reason });
  for (const url of urls.slice(0, 4)) {
    for (let i = 0; i < perUrl; i += 1) {
      if (attempts > 0 && now() - started >= budget) return done();
      if (i > 0 && backoff > 0) await sleep(Math.min(ANCHOR_RPC_BACKOFF_MAX_MS, backoff * 2 ** (i - 1)));
      attempts += 1;
      used = url;
      reason = await run(url);
      if (reason === `${side}_rpc_rejected`) {
        rejected = reason;
        break;
      }
      if (!isRpcLookupFailure(reason)) return { attempts, url: used, reason };
    }
  }
  return done();
}

export async function fetchSolanaGenesisHash(rpcUrl: string): Promise<string> {
  const result = await defaultRpc(rpcUrl, 'getGenesisHash', [], SOLANA_ANCHOR_RPC_TIMEOUT_MS);
  if (typeof result !== 'string' || result.length === 0) throw new Error('no_genesis');
  return result;
}

const BASE_FAILURE_RANK = ['anchor_ref_invalid', 'base_rpc_rejected', 'base_rpc_null', 'base_rpc_timeout', 'base_rpc_error'];
function worstBaseFailure(codes: string[]): string {
  for (const code of BASE_FAILURE_RANK) if (codes.includes(code)) return code;
  return codes[0];
}

/**
 * Load the named Base anchor. The receipt, the chain id, and the tip are
 * required. A null answer is not filled in from an older anchor hash.
 */
export async function fetchBaseAnchorTransaction(
  txHash: string,
  rpcUrl: string,
  timeoutMs = ANCHOR_RPC_TIMEOUT_MS,
): Promise<BaseAnchorTx | null> {
  let tx: {
    hash?: string;
    input?: string;
    from?: string;
    blockNumber?: string | null;
    chainId?: string | number | null;
  } | null;
  let receipt: {
    status?: string | number | null;
    blockNumber?: string | null;
    from?: string;
    transactionHash?: string;
  } | null;
  let chainHex: string | null;
  let tipHex: string | null;
  // All four reads run together. A failed side read (chain id, tip) keeps the
  // transaction already in hand, so its calldata, sender, and status are still
  // compared. The failure is carried as `rpcCode`.
  const settled = await Promise.allSettled([
    defaultRpc(rpcUrl, 'eth_getTransactionByHash', [txHash], timeoutMs),
    defaultRpc(rpcUrl, 'eth_getTransactionReceipt', [txHash], timeoutMs),
    defaultRpc(rpcUrl, 'eth_chainId', [], timeoutMs),
    defaultRpc(rpcUrl, 'eth_blockNumber', [], timeoutMs),
  ]);
  const failures = settled
    .filter((row): row is PromiseRejectedResult => row.status === 'rejected')
    .map((row) => mapAnchorRpcError(row.reason, 'base'));
  const worst = failures.length === 0 ? null : worstBaseFailure(failures);
  if (settled[0].status === 'rejected' && settled[1].status === 'rejected') throw new Error(worst as string);
  const value = (i: number) => (settled[i].status === 'fulfilled' ? (settled[i] as PromiseFulfilledResult<unknown>).value : null);
  tx = value(0) as typeof tx;
  receipt = value(1) as typeof receipt;
  chainHex = value(2) as string | null;
  tipHex = value(3) as string | null;
  if (tx != null && typeof tx !== 'object') throw new Error('base_rpc_rejected');
  if (receipt != null && typeof receipt !== 'object') throw new Error('base_rpc_rejected');
  if (worst) {
    return {
      hash: tx?.hash || receipt?.transactionHash || txHash,
      input: tx?.input,
      from: receipt?.from || tx?.from,
      chainId: chainHex == null || chainHex === '' ? null : chainHex,
      txChainId: tx?.chainId ?? null,
      status: receipt == null ? null : (receipt.status ?? null),
      blockNumber: receipt == null ? null : (receipt.blockNumber ?? null),
      tipBlockNumber: tipHex == null || tipHex === '' ? null : tipHex,
      rpcCode: worst,
    };
  }
  const chainMissing = chainHex == null || chainHex === '';
  const tipMissing = tipHex == null || tipHex === '';
  if (tx == null && receipt == null && chainMissing && tipMissing) {
    throw new Error('base_rpc_null');
  }
  if (tx == null && receipt == null) return null;
  // A receipt with no transaction body (or the reverse after mining) is one
  // node out of step with itself. There is no calldata to compare, so this is
  // not a calldata mismatch: it is an observation we could not make.
  if (tx == null && receipt != null) {
    return {
      hash: receipt.transactionHash || txHash,
      chainId: chainMissing ? null : chainHex,
      status: receipt.status ?? null,
      blockNumber: receipt.blockNumber ?? null,
      tipBlockNumber: tipMissing ? null : tipHex,
      rpcCode: 'anchor_inconsistent',
    };
  }
  const want = txHash.toLowerCase();
  const hashes = [tx?.hash, receipt?.transactionHash]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) => value.toLowerCase());
  const hashDisagrees = hashes.some((value) => value !== want);
  const fromDisagrees = Boolean(
    tx?.from && receipt?.from && tx.from.toLowerCase() !== receipt.from.toLowerCase(),
  );
  const txBlock = tx?.blockNumber == null || tx.blockNumber === '' ? null : parseQuantity(tx.blockNumber);
  const receiptBlock = receipt?.blockNumber == null || receipt.blockNumber === ''
    ? null
    : parseQuantity(receipt.blockNumber);
  const blockDisagrees = txBlock != null && receiptBlock != null && txBlock !== receiptBlock;
  if (hashDisagrees || fromDisagrees || blockDisagrees) {
    return {
      hash: tx?.hash || receipt?.transactionHash || txHash,
      input: tx?.input,
      from: receipt?.from || tx?.from,
      chainId: chainMissing ? null : chainHex,
      txChainId: tx?.chainId ?? null,
      status: receipt == null ? null : (receipt.status ?? null),
      blockNumber: receipt == null ? null : (receipt.blockNumber ?? null),
      tipBlockNumber: tipMissing ? null : tipHex,
      rpcCode: 'anchor_inconsistent',
    };
  }
  return {
    hash: tx?.hash || receipt?.transactionHash || txHash,
    input: tx?.input,
    from: receipt?.from || tx?.from,
    chainId: chainMissing ? null : chainHex,
    txChainId: tx?.chainId ?? null,
    status: receipt == null ? null : (receipt.status ?? null),
    blockNumber: receipt == null ? null : (receipt.blockNumber ?? null),
    tipBlockNumber: tipMissing ? null : tipHex,
  };
}

/**
 * Solana anchor read. `commitment` is `finalized`. A processed or confirmed
 * transaction is not returned by a node that honors that commitment.
 */
export async function fetchSolanaAnchorTransaction(
  signature: string,
  rpcUrl: string,
  timeoutMs = SOLANA_ANCHOR_RPC_TIMEOUT_MS,
): Promise<SolanaAnchorTx | null> {
  let result: unknown;
  try {
    result = await defaultRpc(rpcUrl, 'getTransaction', [signature, {
      encoding: 'jsonParsed',
      maxSupportedTransactionVersion: 0,
      commitment: SOLANA_ANCHOR_COMMITMENT,
    }], timeoutMs);
  } catch (err) {
    throw new Error(mapAnchorRpcError(err, 'solana'));
  }
  if (result == null) return null;
  if (typeof result !== 'object') throw new Error('solana_rpc_rejected');
  return result as SolanaAnchorTx;
}

export interface NewestAnchor {
  root: string;
  signature: string;
  slot?: number | null;
  blockTime?: number | null;
}

/** Newest-first page size for `getSignaturesForAddress`. */
export const NEWEST_ANCHOR_PAGE_LIMIT = 25;
/** Full pages walked before a missing memo is `newest_anchor_unavailable`. */
export const NEWEST_ANCHOR_PAGE_CAP = 8;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asSafeInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Pending is a leaf past the anchored head. An index inside that head is
 * `pending_leaf_in_head`. Any other broken bound is `pending_bounds`.
 * `live_tree_size` is checked only when the inclusion names it.
 */
function pendingGeometryReason(inclusion: AnchorInclusion | null | undefined): string | null {
  const size = asSafeInt(inclusion?.tree_size);
  const index = asSafeInt(inclusion?.leaf_index);
  if (size == null || index == null || size < 1) return 'pending_bounds';
  if (index < size) return 'pending_leaf_in_head';
  const liveRaw = inclusion?.live_tree_size;
  if (liveRaw != null) {
    const live = asSafeInt(liveRaw);
    if (live == null || size >= live || index >= live) return 'pending_bounds';
  }
  return null;
}

/**
 * Newest chit402 root memo paid by this fee payer. `getSignaturesForAddress`
 * is newest-first and includes transactions that only mention the address.
 * A memo whose fee payer is anyone else is ignored and is not newer.
 * Pages use `before` until the first memo this payer actually paid. A listed
 * signature whose transaction is null or whose fetch throws fails the scan.
 * Walking `NEWEST_ANCHOR_PAGE_CAP` full pages without such a memo fails the scan.
 * A short page with no memo from this payer means this payer has no anchor.
 */
export async function fetchNewestSolanaAnchorRoot(
  feePayer: string,
  rpcUrl: string,
  fetchTx?: (signature: string, rpcUrl: string) => Promise<SolanaAnchorTx | null>,
): Promise<NewestAnchor | null> {
  const load = fetchTx || ((signature, url) => fetchSolanaAnchorTransaction(signature, url));
  let before: string | undefined;
  for (let page = 0; page < NEWEST_ANCHOR_PAGE_CAP; page += 1) {
    const query: { limit: number; before?: string } = { limit: NEWEST_ANCHOR_PAGE_LIMIT };
    if (before) query.before = before;
    const listed = await defaultRpc(rpcUrl, 'getSignaturesForAddress', [feePayer, query], SOLANA_ANCHOR_RPC_TIMEOUT_MS);
    if (!Array.isArray(listed)) throw new Error('newest_anchor_unavailable');
    if (listed.length === 0) return null;
    for (const row of listed) {
      if (!row || typeof row !== 'object') continue;
      const record = row as { signature?: unknown; err?: unknown; slot?: unknown; blockTime?: unknown };
      if (record.err) continue;
      if (typeof record.signature !== 'string' || record.signature.length === 0) continue;
      let tx: SolanaAnchorTx | null;
      try {
        tx = await load(record.signature, rpcUrl);
      } catch {
        throw new Error('newest_anchor_unavailable');
      }
      if (!tx) throw new Error('newest_anchor_unavailable');
      if (solanaFeePayer(tx) !== feePayer) continue;
      for (const memo of extractMemos(tx)) {
        const parsed = parseAnchorMemo(memo);
        if (!parsed?.root) continue;
        const rowSlot = finiteNumber(record.slot);
        return {
          root: parsed.root,
          signature: record.signature,
          slot: rowSlot != null ? rowSlot : finiteNumber(tx.slot),
          blockTime: finiteNumber(record.blockTime),
        };
      }
    }
    if (listed.length < NEWEST_ANCHOR_PAGE_LIMIT) return null;
    const tail = listed[listed.length - 1] as { signature?: unknown };
    if (typeof tail?.signature !== 'string' || tail.signature.length === 0) {
      throw new Error('newest_anchor_unavailable');
    }
    if (page + 1 === NEWEST_ANCHOR_PAGE_CAP) throw new Error('newest_anchor_unavailable');
    before = tail.signature;
  }
  throw new Error('newest_anchor_unavailable');
}

/** Fee payer is the first account. A parsed key that is explicitly not a signer does not count. */
export function solanaFeePayer(tx: SolanaAnchorTx | null | undefined): string | null {
  const keys = tx?.transaction?.message?.accountKeys || [];
  if (!keys.length) return null;
  const first = keys[0];
  if (typeof first === 'string') return first;
  if (first?.signer === false) return null;
  return first?.pubkey || null;
}

function rowHashFrom(
  receipt: AnchorReceipt,
  inclusion: AnchorInclusion,
): { rowHash: string; source: 'receipt' | 'inclusion' } | { reason: 'row_hash_mismatch' } | null {
  const bound = boundRowHash(receipt, inclusion);
  if (!bound.ok) return { reason: 'row_hash_mismatch' };
  if (bound.row == null || bound.row === '') return null;
  const fromReceipt = typeof receipt.row_hash === 'string' || typeof receipt.book_chain?.row_hash === 'string';
  return { rowHash: bound.row, source: fromReceipt ? 'receipt' : 'inclusion' };
}

/**
 * A signed head verifies when every chain it claims is valid, and it claims
 * at least one. One claimed chain (Base-only or Solana-only) is enough.
 * A side is claimed only when it is not `pending` and it names a tx or
 * signature. A side the issuer signed as anything else with no tx or
 * signature is malformed and stays partial. Both sides pending stays partial.
 */
function anchoredChainsVerified(head: AnchorHead, solanaValid: boolean, baseValid: boolean): boolean {
  const solanaOn = Boolean(solanaSignature(head));
  const baseOn = Boolean(baseTxHash(head));
  if (!solanaOn && !baseOn) return false;
  // Only an explicit `pending` (or an absent side) is "not claimed". A side
  // the issuer signed as anything else with no tx or signature is malformed.
  const sol = head.anchors?.solana;
  const base = head.anchors?.base;
  if (sol && sol.status !== 'pending' && !solanaOn) return false;
  if (base && base.status !== 'pending' && !baseOn) return false;
  if (solanaOn && !solanaValid) return false;
  if (baseOn && !baseValid) return false;
  return true;
}

/** Content mismatch on a Base tx in hand, or null. Never reads the network. */
function baseContentMismatch(
  tx: BaseAnchorTx,
  txHash: string,
  root: string,
  signedFrom: string,
  expectedChain: number,
): string | null {
  if (tx.hash && tx.hash.toLowerCase() !== txHash.toLowerCase()) return 'tx_hash_mismatch';
  if (tx.status != null && tx.status !== '' && parseReceiptStatus(tx.status) === 0) return 'tx_reverted';
  if (tx.txChainId != null && tx.txChainId !== '') {
    const embedded = parseQuantity(tx.txChainId);
    if (embedded == null || embedded !== Number(expectedChain)) return 'chain_mismatch';
  }
  if (typeof tx.input === 'string') {
    if (tx.input.toLowerCase().replace(/^0x/, '') !== root) return 'calldata_mismatch';
  }
  if (tx.from && !sameBaseAddress(tx.from, signedFrom)) return 'sender_mismatch';
  return null;
}

function solanaSignature(head: AnchorHead): string | null {
  const sol = head.anchors?.solana;
  if (!sol || sol.status === 'pending') return null;
  return sol.signature || null;
}

function baseTxHash(head: AnchorHead): string | null {
  const base = head.anchors?.base;
  if (base?.status === 'pending') return null;
  return base?.tx || head.anchor?.tx || head.anchor_tx || null;
}

export interface VerifyAnchoredRootInput {
  receipt: AnchorReceipt;
  inclusion: AnchorInclusion;
  head: AnchorHead;
  baseRpcUrl?: string;
  solanaRpcUrl?: string;
  /** Ordered fallback list. Wins over `baseRpcUrl`. */
  baseRpcUrls?: readonly string[];
  /** Ordered fallback list. Wins over `solanaRpcUrl`. */
  solanaRpcUrls?: readonly string[];
  /** Retry policy for anchor lookups. Tests pass a fake sleep and clock. */
  rpcRetry?: AnchorRetryPolicy;
  fetchSolanaTx?: (signature: string, rpcUrl: string) => Promise<SolanaAnchorTx | null>;
  fetchGenesis?: (rpcUrl: string) => Promise<string>;
  fetchBaseTx?: (txHash: string, rpcUrl: string) => Promise<BaseAnchorTx | null>;
  /**
   * When set, and the head claims an anchor, the served root must equal the
   * newest Solana memo paid by `anchors.solana.fee_payer`, and that payer
   * must be on the signed anchor-wallet list. A memo from any other payer
   * is ignored. A missing or unlisted fee payer is `newest_anchor_unavailable`.
   * The CLI sets this for `--rpc`.
   */
  checkNewestAnchor?: boolean;
  fetchNewestAnchor?: (feePayer: string, rpcUrl: string) => Promise<NewestAnchor | null>;
  epochRecord?: EpochRecord | null;
  verifyEpochSignature?: (jws: string) => boolean;
  /**
   * Local pin bytes. Anchor mode does not fetch them. A receipt or head
   * that carries `issuer_key_pin` fails closed when this is omitted.
   */
  issuerPin?: AssessIssuerPinInput | null;
  jwks?: { keys: Es256Jwk[] };
  trustedKids?: readonly string[];
  issuerHistory?: IssuerHistoryDocument | null;
  strictIssuerHistory?: boolean;
  /** Parsed `chit402.anchor_wallets.v1`. Verified here. A bad document fails closed. */
  anchorWalletDocument?: {
    schema?: string;
    base?: unknown;
    solana?: unknown;
    issuer_signature?: { jws?: string; issuer_jwk?: Es256Jwk };
  } | null;
  /**
   * Public attestation (0.4.6): the leaf the issuer signed. The proof is
   * checked for this leaf hash at this index. The leaf is not recomputed
   * from a row hash. A served leaf, index, or epoch that differs fails.
   */
  signedLeaf?: { leaf_hash: string; leaf_index: number; epoch: number } | null;
}

function signedLeafReason(
  signed: { leaf_hash: string; leaf_index: number; epoch: number },
  inclusion: AnchorInclusion,
  head: AnchorHead,
): string | null {
  const servedEpoch = (inclusion as { epoch?: unknown }).epoch;
  const headEpoch = (head as { epoch?: unknown } | null)?.epoch;
  // The signed epoch is proven or the result is could-not-check: a log that
  // serves no epoch at all cannot confirm it (exit 2, never a pass).
  if (servedEpoch == null && headEpoch == null) return 'log_epoch_mismatch';
  if (servedEpoch != null && Number(servedEpoch) !== signed.epoch) return 'log_epoch_mismatch';
  if (headEpoch != null && Number(headEpoch) !== signed.epoch) return 'log_epoch_mismatch';
  if (typeof inclusion.leaf === 'string' && inclusion.leaf.toLowerCase() !== signed.leaf_hash) return 'leaf_not_bound';
  if (inclusion.leaf_index != null && Number(inclusion.leaf_index) !== signed.leaf_index) return 'leaf_index_mismatch';
  return null;
}

/**
 * Verify inclusion, then the Solana memo and the Base calldata for that root.
 */
export async function verifyAnchoredRoot(input: VerifyAnchoredRootInput): Promise<AnchorWitnessResult> {
  const errors: string[] = [];
  const doesNotProve = [...ANCHOR_DOES_NOT_PROVE];
  const root = normalizeRoot(input.head?.root);
  const inclusionRoot = normalizeRoot(input.inclusion?.root);
  let leafHex: string | null = null;
  let leafSource = 'none';
  let inclusionValid = false;
  let inclusionReason: string | undefined;

  const taskId = input.receipt?.task_id ? String(input.receipt.task_id) : '';
  const inclusionError = (input.inclusion as { error?: string } | null | undefined)?.error;
  const pendingLeaf = input.inclusion?.status === 'pending_anchor';
  if (pendingLeaf) {
    if (!taskId) inclusionReason = 'missing_task_id';
    else if (input.inclusion?.task_id && String(input.inclusion.task_id) !== taskId) inclusionReason = 'task_mismatch';
    else if (!root) inclusionReason = 'bad_root';
    else if (inclusionRoot && inclusionRoot !== root) inclusionReason = 'root_mismatch';
    else if (input.head.tree_size != null && input.inclusion.tree_size != null
      && Number(input.head.tree_size) !== Number(input.inclusion.tree_size)) {
      inclusionReason = 'tree_size_mismatch';
    } else if (input.signedLeaf && typeof input.inclusion.leaf === 'string'
      && input.inclusion.leaf.toLowerCase() !== input.signedLeaf.leaf_hash) {
      inclusionReason = 'leaf_not_bound';
    } else inclusionReason = pendingGeometryReason(input.inclusion) || 'pending_anchor';
  } else if (inclusionError === 'not_in_tree') {
    inclusionReason = 'not_in_tree';
  } else if (!taskId) {
    inclusionReason = 'missing_task_id';
  } else if (input.inclusion?.task_id && String(input.inclusion.task_id) !== taskId) {
    inclusionReason = 'task_mismatch';
  } else if (!root || !inclusionRoot) {
    inclusionReason = 'bad_root';
  } else if (root !== inclusionRoot) {
    inclusionReason = 'root_mismatch';
  } else if (input.head.tree_size != null && Number(input.head.tree_size) !== Number(input.inclusion.tree_size)) {
    inclusionReason = 'tree_size_mismatch';
  } else if (input.signedLeaf) {
    const bound = signedLeafReason(input.signedLeaf, input.inclusion, input.head);
    if (bound) {
      inclusionReason = bound;
    } else {
      const leaf = Buffer.from(input.signedLeaf.leaf_hash, 'hex');
      leafSource = 'public_attestation';
      leafHex = leaf.toString('hex');
      inclusionValid = verifyMerkleInclusion(
        leaf,
        input.signedLeaf.leaf_index,
        Number(input.inclusion.tree_size),
        root,
        input.inclusion.proof || [],
      );
      if (!inclusionValid) inclusionReason = 'inclusion_failed';
    }
  } else {
    const row = rowHashFrom(input.receipt, input.inclusion);
    let leaf: Buffer | null = null;
    if (row && 'reason' in row) {
      inclusionReason = row.reason;
    } else if (row) {
      leaf = leafHash(Buffer.from(`${taskId}|${row.rowHash}`));
      leafSource = row.source;
      if (input.inclusion.leaf && input.inclusion.leaf.toLowerCase() !== leaf.toString('hex')) {
        inclusionReason = 'leaf_mismatch';
        leaf = null;
      }
    } else {
      inclusionReason = 'no_leaf';
    }
    if (leaf) {
      leafHex = leaf.toString('hex');
      inclusionValid = verifyMerkleInclusion(
        leaf,
        Number(input.inclusion.leaf_index),
        Number(input.inclusion.tree_size),
        root,
        input.inclusion.proof || [],
      );
      if (!inclusionValid) inclusionReason = 'inclusion_failed';
    }
  }
  if (!(pendingLeaf && inclusionReason === 'pending_anchor') && !inclusionValid && inclusionReason) {
    errors.push(inclusionReason);
  }

  let epochReason: string | undefined;
  if (input.head?.epoch == null) {
    const link = verifyEpochLink(input.head, null);
    if (!link.ok) epochReason = link.reason || 'epoch_missing';
  }
  const needsEpoch = input.head?.epoch != null || input.epochRecord != null;
  if (!epochReason && needsEpoch) {
    if (!input.epochRecord) epochReason = 'epoch_record_missing';
    else {
      const checked = verifyEpochRecord(input.epochRecord, { verifySignature: input.verifyEpochSignature });
      if (!checked.ok) epochReason = checked.reason || 'epoch_record';
      else if (input.head?.epoch != null && Number(input.head.epoch) > 1) {
        const prev = (input.epochRecord.epochs || []).find((row) => Number(row.epoch) === Number(input.head.epoch) - 1);
        const link = verifyEpochLink(input.head, prev ? {
          root: prev.final_root || prev.opening_root || null,
          tree_size: prev.final_size ?? prev.opening_size ?? null,
        } : null);
        if (!link.ok) epochReason = link.reason || 'epoch_link';
      } else if (input.head) {
        const link = verifyEpochLink(input.head, null);
        if (!link.ok) epochReason = link.reason || 'epoch_link';
      }
    }
  }
  if (epochReason) errors.push(epochReason);

  const headTrust = verifyTreeHeadTrust(input.head, {
    jwks: input.jwks,
    trustedKids: input.trustedKids,
    issuerHistory: input.issuerHistory ?? null,
    strictIssuerHistory: input.strictIssuerHistory === true,
  });
  if (!headTrust.ok && headTrust.reason) errors.push(headTrust.reason);
  const legacyHead = headTrust.ok && headOmitsPinnedSigner(headTrust.payload);
  if (legacyHead) errors.push(LEGACY_HEAD_UNPINNED_SIGNER);

  let publishedWallets: { base: string[]; solana: string[] } | null = null;
  if (input.anchorWalletDocument) {
    const listed = verifyAnchorWalletDocument(input.anchorWalletDocument, {
      jwks: input.jwks,
      trustedKids: input.trustedKids,
    });
    if (!listed.ok) errors.push(listed.reason);
    else publishedWallets = { base: listed.base, solana: listed.solana };
  }
  const walletList = compileAnchorWallets({
    jwks: input.jwks,
    trustedKids: input.trustedKids,
    issuerHistory: headTrust.ok ? (input.issuerHistory ?? null) : null,
    published: publishedWallets,
  });
  const anchorWalletsInvalid = errors.includes('anchor_wallets_invalid');

  const solanaRpcs = input.solanaRpcUrls && input.solanaRpcUrls.length > 0
    ? [...input.solanaRpcUrls]
    : input.solanaRpcUrl ? [input.solanaRpcUrl] : anchorRpcUrls('solana');
  const baseRpcs = input.baseRpcUrls && input.baseRpcUrls.length > 0
    ? [...input.baseRpcUrls]
    : input.baseRpcUrl ? [input.baseRpcUrl] : anchorRpcUrls('base');
  const solanaRpc = solanaRpcs[0];
  const retry = input.rpcRetry || {};
  const signature = root && inclusionValid ? solanaSignature(input.head) : null;
  const txHash = root && inclusionValid ? baseTxHash(input.head) : null;

  const solana = {
    checked: false,
    valid: false,
    signature: input.head?.anchors?.solana?.signature ?? null,
    slot: input.head?.anchors?.solana?.slot ?? null,
    cluster: input.head?.anchors?.solana?.cluster ?? null,
    memo: input.head?.anchors?.solana?.memo ?? null,
    fee_payer: input.head?.anchors?.solana?.fee_payer ?? null,
    reason: undefined as string | undefined,
    attempts: undefined as number | undefined,
    rpc: undefined as string | undefined,
  };
  const base = {
    checked: false,
    valid: false,
    tx: input.head?.anchors?.base?.tx || input.head?.anchor?.tx || input.head?.anchor_tx || null,
    chain_id: input.head?.anchors?.base?.chain_id ?? input.head?.anchor?.chain_id ?? null,
    from: input.head?.anchors?.base?.from ?? null,
    reason: undefined as string | undefined,
    attempts: undefined as number | undefined,
    rpc: undefined as string | undefined,
  };

  const signedFrom = input.head?.anchors?.base?.from || null;
  const signedPayer = input.head?.anchors?.solana?.fee_payer || null;
  let walletFailed = anchorWalletsInvalid;
  if (signedFrom && !walletListed(walletList.base, signedFrom, 'base')) {
    walletFailed = true;
    errors.push('anchor_sender_unlisted');
  }
  if (signedPayer && !walletListed(walletList.solana, signedPayer, 'solana')) {
    walletFailed = true;
    errors.push('fee_payer_unlisted');
  }

  const claimsAnchored = input.inclusion?.status === 'anchored' || input.inclusion?.anchor_status === 'anchored';
  const headHasAnchor = Boolean(solanaSignature(input.head) || baseTxHash(input.head));
  if (!headHasAnchor && (claimsAnchored || (pendingLeaf && inclusionReason === 'pending_anchor'))) {
    errors.push('head_not_anchored');
  }

  if (pendingLeaf && inclusionReason === 'pending_anchor') {
    solana.reason = 'pending_anchor';
    base.reason = 'pending_anchor';
  } else if (!inclusionValid) {
    solana.reason = 'inclusion_failed';
    base.reason = 'inclusion_failed';
  } else if (!headTrust.ok || walletFailed) {
    const reason = !headTrust.ok
      ? (headTrust.reason || 'head_signature_invalid')
      : (errors.find((code) => code.startsWith('anchor_') || code.startsWith('fee_payer')) || 'anchor_wallets_invalid');
    solana.reason = solana.fee_payer && errors.includes('fee_payer_unlisted') ? 'fee_payer_unlisted' : reason;
    base.reason = base.from && errors.includes('anchor_sender_unlisted') ? 'anchor_sender_unlisted' : reason;
  } else if (legacyHead) {
    solana.reason = LEGACY_HEAD_UNPINNED_SIGNER;
    base.reason = LEGACY_HEAD_UNPINNED_SIGNER;
  } else {
    if (!signature) {
      solana.reason = 'pending';
      errors.push('solana_pending');
    } else if (!signedPayer) {
      solana.reason = 'fee_payer_missing';
      errors.push('fee_payer_missing');
    } else if (!isSolanaSignatureRef(signature)) {
      solana.checked = true;
      solana.reason = 'anchor_ref_invalid';
      errors.push('solana:anchor_ref_invalid');
    } else {
      solana.checked = true;
      const solanaRun = await runAnchorSide('solana', solanaRpcs, retry, async (solanaRpc) => {
      solana.reason = undefined;
      try {
        const fetchTx = input.fetchSolanaTx || ((sig, url) => fetchSolanaAnchorTransaction(sig, url));
        const fetchGenesis = input.fetchGenesis || fetchSolanaGenesisHash;
        const tx = await fetchTx(signature, solanaRpc);
        const reportedCommitment = tx?.confirmationStatus ?? tx?.commitment ?? null;
        if (!tx) {
          solana.reason = 'tx_not_found';
        } else if (reportedCommitment != null && reportedCommitment !== SOLANA_ANCHOR_COMMITMENT) {
          solana.reason = 'not_finalized';
        } else if (tx.meta?.err) {
          solana.reason = 'tx_failed';
        } else if (
          Array.isArray(tx.transaction?.signatures)
          && tx.transaction.signatures.length > 0
          && tx.transaction.signatures[0] !== signature
        ) {
          solana.reason = 'signature_mismatch';
        } else {
          const memos = extractMemos(tx);
          const recorded = input.head.anchors?.solana?.memo || null;
          const matched = memos.filter((memo) => {
            const parsed = parseAnchorMemo(memo);
            return Boolean(parsed && parsed.root === root && memo.includes(root) && (!recorded || memo === recorded));
          });
          const cluster = input.head.anchors?.solana?.cluster || null;
          const expectedGenesis = cluster ? SOLANA_GENESIS[cluster] : null;
          // Every check on the transaction itself runs before the genesis
          // read, so a failed genesis call cannot hide a mismatch.
          if (matched.length === 0) solana.reason = 'memo_mismatch';
          else if (!cluster) solana.reason = 'no_cluster';
          else if (!expectedGenesis) solana.reason = 'unknown_cluster';
          const headSlot = input.head.anchors?.solana?.slot;
          if (!solana.reason && headSlot != null && tx.slot != null && Number(tx.slot) !== Number(headSlot)) {
            solana.reason = 'slot_mismatch';
          }
          const payer = solanaFeePayer(tx);
          if (!solana.reason && payer !== signedPayer) {
            solana.reason = 'fee_payer_mismatch';
          }
          if (!solana.reason && expectedGenesis) {
            const genesis = await fetchGenesis(solanaRpc);
            if (genesis !== expectedGenesis) solana.reason = 'cluster_mismatch';
          }
          if (!solana.reason) {
            solana.valid = true;
            solana.memo = matched[0];
            if (tx.slot != null) solana.slot = tx.slot;
          }
        }
      } catch (err) {
        solana.reason = mapAnchorRpcError(err, 'solana');
      }
      return solana.valid ? undefined : solana.reason;
      });
      solana.attempts = solanaRun.attempts;
      solana.rpc = solanaRun.url;
      if (!solana.valid && solana.reason) errors.push(`solana:${solana.reason}`);
    }

    if (!txHash) {
      base.reason = 'pending';
      errors.push('base_pending');
    } else if (!signedFrom) {
      base.reason = 'anchor_sender_missing';
      errors.push('anchor_sender_missing');
    } else if (!isBaseTxHashRef(txHash)) {
      base.checked = true;
      base.reason = 'anchor_ref_invalid';
      errors.push('base:anchor_ref_invalid');
    } else {
      base.checked = true;
      const baseRun = await runAnchorSide('base', baseRpcs, retry, async (baseRpc) => {
      base.reason = undefined;
      try {
        const fetchBase = input.fetchBaseTx || fetchBaseAnchorTransaction;
        const tx = await fetchBase(txHash, baseRpc);
        const expectedChain = Number(
          input.head.anchors?.base?.chain_id || input.head.anchor?.chain_id || BASE_MAINNET_CHAIN_ID,
        );
        const assessed = assessBaseAnchor(tx, expectedChain);
        // A mismatch seen on the transaction outranks a side read (chain id,
        // tip) that failed or came back short.
        const content = tx && tx.rpcCode !== 'anchor_inconsistent'
          ? baseContentMismatch(tx, txHash, root as string, signedFrom, expectedChain)
          : null;
        if (!assessed.ok && content && isUncheckedAnchorReason(assessed.reason)) {
          base.reason = content;
        } else if (!assessed.ok) {
          base.reason = assessed.reason;
          if (assessed.chainId != null) base.chain_id = assessed.chainId;
        } else if (tx?.hash && tx.hash.toLowerCase() !== txHash.toLowerCase()) {
          base.reason = 'tx_hash_mismatch';
          base.chain_id = assessed.chainId;
        } else {
          const inputData = String(tx?.input || '').toLowerCase().replace(/^0x/, '');
          if (inputData !== root) base.reason = 'calldata_mismatch';
          else if (!tx?.from || !sameBaseAddress(tx.from, signedFrom)) base.reason = 'sender_mismatch';
          else {
            base.valid = true;
            base.tx = tx.hash || txHash;
            base.chain_id = assessed.chainId;
          }
        }
      } catch (err) {
        base.reason = mapAnchorRpcError(err, 'base');
      }
      return base.valid ? undefined : base.reason;
      });
      base.attempts = baseRun.attempts;
      base.rpc = baseRun.url;
      if (!base.valid && base.reason) errors.push(`base:${base.reason}`);
    }
  }

  const pinInput = input.issuerPin || {};
  const issuerPin = assessIssuerPin({
    ...pinInput,
    receipt: pinInput.receipt ?? input.receipt,
    head: pinInput.head ?? input.head,
    required: pinInput.required === true || input.issuerPin != null,
  });
  if (issuerPin.checked && !issuerPin.ok && issuerPin.code) errors.push(issuerPin.code);
  const pinFailed = issuerPin.checked && !issuerPin.ok;

  let staleReason: string | undefined;
  const claimsAnchor = Boolean(solanaSignature(input.head) || baseTxHash(input.head));
  if (input.checkNewestAnchor === true && claimsAnchor) {
    const payerOnList = Boolean(
      signedPayer && walletListed(walletList.solana, signedPayer, 'solana'),
    );
    if (!signedPayer || !root || !payerOnList) {
      staleReason = 'newest_anchor_unavailable';
    } else {
      try {
        const found = input.fetchNewestAnchor
          ? await input.fetchNewestAnchor(signedPayer, solanaRpc)
          : await fetchNewestSolanaAnchorRoot(signedPayer, solanaRpc, input.fetchSolanaTx);
        if (!found?.root) staleReason = 'newest_anchor_unavailable';
        else if (found.root !== root) staleReason = 'stale_head';
      } catch {
        staleReason = 'newest_anchor_unavailable';
      }
    }
    if (staleReason) errors.push(staleReason);
  }

  let overall: AnchorWitnessResult['overall'];
  const anchorSideFailed = [solana.reason, base.reason].some((reason) => (
    Boolean(reason)
    && reason !== 'pending'
    && reason !== 'pending_anchor'
    && !isUncheckedAnchorReason(reason)
  ));
  // 0.4.10: one confirmed chain is enough when the other chain's lookup only
  // failed at the RPC (error, timeout, null). A positive mismatch on either
  // chain is still failed above, and is never outvoted by the other chain.
  const solanaLookupFailed = solana.checked && !solana.valid && isRpcLookupFailure(solana.reason);
  const baseLookupFailed = base.checked && !base.valid && isRpcLookupFailure(base.reason);
  const solanaCovered = solana.valid || (solanaLookupFailed && base.checked && base.valid);
  const baseCovered = base.valid || (baseLookupFailed && solana.checked && solana.valid);
  const anchorWarnings: string[] = [];
  if (solanaLookupFailed && solanaCovered) anchorWarnings.push(`solana:${solana.reason}`);
  if (baseLookupFailed && baseCovered) anchorWarnings.push(`base:${base.reason}`);
  const anchorUnchecked = (isUncheckedAnchorReason(solana.reason) && !solanaCovered)
    || (isUncheckedAnchorReason(base.reason) && !baseCovered);
  const pendingOk = pendingLeaf
    && inclusionReason === 'pending_anchor'
    && headTrust.ok
    && !walletFailed
    && !legacyHead
    && !epochReason
    && !staleReason
    && !pinFailed
    && headHasAnchor
    && !errors.includes('head_not_anchored');
  // A receipt that is not a leaf, and has no other anchor failure, is
  // NOT_IN_LOG. Pre-log payments such as chit-1ebc5616 are this case.
  // A pin downgrade or a bad head stays failed. The book row is not rewritten.
  const chainAsideFromInclusion = (reason: string | undefined) => Boolean(
    reason && reason !== 'pending' && reason !== 'pending_anchor' && reason !== 'inclusion_failed',
  );
  const otherAnchorFailure = Boolean(epochReason)
    || !headTrust.ok
    || walletFailed
    || legacyHead
    || chainAsideFromInclusion(solana.reason)
    || chainAsideFromInclusion(base.reason)
    || Boolean(staleReason)
    || errors.includes('head_not_anchored')
    || pinFailed;
  if (inclusionReason === 'not_in_tree' && !otherAnchorFailure) overall = 'not_in_log';
  else if (pendingOk) overall = 'pending';
  else if (
    !inclusionValid
    || epochReason
    || !headTrust.ok
    || walletFailed
    || legacyHead
    || anchorSideFailed
    || staleReason
    || errors.includes('head_not_anchored')
    || (solana.checked && !solana.valid && !isUncheckedAnchorReason(solana.reason))
    || (base.checked && !base.valid && !isUncheckedAnchorReason(base.reason))
    || pinFailed
  ) overall = 'failed';
  else if (anchorUnchecked) overall = 'could_not_check';
  else if (anchoredChainsVerified(input.head, solanaCovered, baseCovered)) overall = 'verified';
  else overall = 'partial';

  let unloggedReason: string | undefined;
  if (!inclusionValid && !epochReason) {
    const listed = unloggedReasonForTask(input.epochRecord, taskId);
    if (listed) unloggedReason = listed.reason;
  }

  return {
    overall,
    root,
    inclusion: {
      valid: inclusionValid,
      leaf: leafHex,
      leaf_source: leafSource,
      reason: inclusionReason,
      ...(unloggedReason ? { unlogged_reason: unloggedReason } : {}),
      ...(input.inclusion?.anchored_tree_size != null ? { anchored_tree_size: input.inclusion.anchored_tree_size } : {}),
      ...(input.inclusion?.live_tree_size != null ? { live_tree_size: input.inclusion.live_tree_size } : {}),
    },
    solana,
    base,
    head_signature: {
      checked: Boolean(input.head?.issuer_signature?.jws) || !headTrust.ok,
      valid: headTrust.ok,
      kid: headTrust.kid,
      trust: headTrust.trust,
      reason: headTrust.reason || undefined,
      message: headTrust.message || undefined,
    },
    anchor_wallets: {
      base_from: signedFrom,
      solana_fee_payer: signedPayer,
      sources: walletList.sources,
      not_consulted: walletList.not_consulted,
    },
    proves: overall === 'pending'
      ? ['This leaf is past the anchored tree size. It waits for the next anchor.']
      : overall === 'verified' || overall === 'partial'
        ? anchorProves({
          solana: solana.checked && solana.valid,
          base: base.checked && base.valid,
        })
        : [],
    does_not_prove: doesNotProve,
    errors,
    ...(overall === 'verified' && anchorWarnings.length > 0 ? { anchor_warnings: anchorWarnings } : {}),
    issuer_pin: issuerPin,
  };
}
