/**
 * Holder-only Solana signed transfer locator (`payment.transfer_ix`).
 *
 * The locator names one SPL Token / Token-2022 transfer inside a signature:
 * cluster genesis, top-level index, optional inner CPI index, mint, dest, and
 * the instruction amount. Transfer identity is that instruction, so a
 * Token-2022 fee that lowers the credited delta does not change the locator.
 *
 * The derived nullifier is never a public receipt field and never uses a memo:
 *
 *   SHA-256(
 *     u16be(|domain|) || domain
 *     || u16be(|genesis|) || genesis
 *     || u16be(|signature|) || signature
 *     || u16be(top)
 *     || u16be(inner === null ? 0xFFFF : inner)
 *     || u16be(|mint|) || mint
 *     || u16be(|dest|) || dest
 *   )
 *
 * `domain` is the UTF-8 bytes of `chit402/sol-transfer/v1`. Length prefixes
 * keep two distinct tuples from sharing a preimage. `inner: null` is encoded
 * as 0xFFFF so it cannot collide with a CPI index in 0..65534.
 */

import { createHash } from 'node:crypto';
import { SOLANA_GENESIS } from './anchor-witness.js';
import { isOffline } from './offline.js';
import {
  fetchSolanaTransactionFinalized,
  isSolanaBase58Pubkey,
  type SolanaRpcGetTransactionResult,
} from './solana-payer.js';

export const SOL_TRANSFER_NULLIFIER_DOMAIN = 'chit402/sol-transfer/v1';
export const TRANSFER_IX_OFFLINE_LABEL = 'transfer_ix_signed_not_chain_checked';
export const TRANSFER_IX_INNER_NULL = 0xffff;

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const CANONICAL_AMOUNT = /^(0|[1-9][0-9]*)$/;
const SOLANA_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export interface SolanaTransferIx {
  genesis: string;
  top: number;
  inner: number | null;
  mint: string;
  dest: string;
  amount: string;
}

export interface TransferIxInspect {
  present: boolean;
  ok: boolean;
  exit: 0 | 1;
  reason: string | null;
  locator: SolanaTransferIx | null;
  signature: string | null;
  cluster: 'mainnet-beta' | 'devnet' | null;
}

export interface TransferIxChainResult {
  checked: boolean;
  valid: boolean;
  exit: 0 | 1 | 2;
  reason: string | null;
  credited?: string;
  instructionAmount?: string;
}

export type SolanaFinalizedFetcher = (
  signature: string,
  rpcUrl: string,
) => Promise<SolanaRpcGetTransactionResult | null>;

type ParsedIx = {
  program?: string;
  programId?: string;
  programIdIndex?: number;
  accounts?: Array<string | number>;
  data?: string;
  parsed?: { type?: string; info?: Record<string, unknown> } | string;
};

type TokenBalance = {
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
};

function u16be(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error('u16be out of range');
  }
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(value, 0);
  return buf;
}

function framedUtf8(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > 0xffff) throw new Error('framed field too long');
  return Buffer.concat([u16be(bytes.length), bytes]);
}

function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value;
}

export function paymentRefCluster(ref: string | null | undefined): {
  cluster: 'mainnet-beta' | 'devnet';
  signature: string;
  genesis: string;
} | null {
  if (typeof ref !== 'string' || ref.length === 0 || ref !== ref.trim() || /\s/.test(ref)) return null;
  if (ref.startsWith('solana-devnet:')) {
    const signature = ref.slice('solana-devnet:'.length);
    if (!SOLANA_SIGNATURE.test(signature)) return null;
    return { cluster: 'devnet', signature, genesis: SOLANA_GENESIS.devnet };
  }
  if (ref.startsWith('solana:')) {
    const signature = ref.slice('solana:'.length);
    if (!SOLANA_SIGNATURE.test(signature)) return null;
    return { cluster: 'mainnet-beta', signature, genesis: SOLANA_GENESIS['mainnet-beta'] };
  }
  return null;
}

export function isSolanaPaymentRef(ref: unknown): boolean {
  return typeof ref === 'string' && (ref.startsWith('solana:') || ref.startsWith('solana-devnet:'));
}

export function parseTransferIx(value: unknown): { ok: true; locator: SolanaTransferIx } | { ok: false; reason: string } {
  if (!plain(value)) return { ok: false, reason: 'transfer_ix_malformed' };
  const keys = Object.keys(value).sort();
  const expected = ['amount', 'dest', 'genesis', 'inner', 'mint', 'top'];
  if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i])) {
    return { ok: false, reason: 'transfer_ix_malformed' };
  }
  if (typeof value.genesis !== 'string' || !isSolanaBase58Pubkey(value.genesis)) {
    return { ok: false, reason: 'transfer_ix_malformed' };
  }
  const top = asInt(value.top);
  if (top == null || top < 0 || top > 65535) return { ok: false, reason: 'transfer_ix_malformed' };
  let inner: number | null;
  if (value.inner === null) inner = null;
  else {
    const parsedInner = asInt(value.inner);
    if (parsedInner == null || parsedInner < 0 || parsedInner > 65534) {
      return { ok: false, reason: 'transfer_ix_malformed' };
    }
    inner = parsedInner;
  }
  if (typeof value.mint !== 'string' || !isSolanaBase58Pubkey(value.mint)) {
    return { ok: false, reason: 'transfer_ix_malformed' };
  }
  if (typeof value.dest !== 'string' || !isSolanaBase58Pubkey(value.dest)) {
    return { ok: false, reason: 'transfer_ix_malformed' };
  }
  if (typeof value.amount !== 'string' || !CANONICAL_AMOUNT.test(value.amount)) {
    return { ok: false, reason: 'transfer_ix_malformed' };
  }
  return {
    ok: true,
    locator: {
      genesis: value.genesis,
      top,
      inner,
      mint: value.mint,
      dest: value.dest,
      amount: value.amount,
    },
  };
}

/**
 * Derived, non-public nullifier for one signed Solana transfer locator.
 * Amount is excluded: the same locator with a conflicting amount is a
 * separate lineage failure, not a second identity.
 */
export function deriveSolTransferNullifier(input: {
  genesis: string;
  signature: string;
  top: number;
  inner: number | null;
  mint: string;
  dest: string;
}): string {
  const innerWord = input.inner === null ? TRANSFER_IX_INNER_NULL : input.inner;
  const preimage = Buffer.concat([
    framedUtf8(SOL_TRANSFER_NULLIFIER_DOMAIN),
    framedUtf8(input.genesis),
    framedUtf8(input.signature),
    u16be(input.top),
    u16be(innerWord),
    framedUtf8(input.mint),
    framedUtf8(input.dest),
  ]);
  return createHash('sha256').update(preimage).digest('hex');
}

export function inspectReceiptTransferIx(input: {
  paymentRef: string | null | undefined;
  asset: string | null | undefined;
  signedTransferIx: unknown;
  outerTransferIx: unknown;
  publicShell?: boolean;
}): TransferIxInspect {
  const signedPresent = input.signedTransferIx !== undefined;
  const outerPresent = input.outerTransferIx !== undefined;
  if (!signedPresent && !outerPresent) {
    return { present: false, ok: true, exit: 0, reason: null, locator: null, signature: null, cluster: null };
  }
  if (input.publicShell) {
    return { present: true, ok: false, exit: 1, reason: 'transfer_ix_holder_only', locator: null, signature: null, cluster: null };
  }
  if (outerPresent && !signedPresent) {
    return { present: true, ok: false, exit: 1, reason: 'transfer_ix_unsigned', locator: null, signature: null, cluster: null };
  }
  if (signedPresent && outerPresent) {
    const signedParsed = parseTransferIx(input.signedTransferIx);
    const outerParsed = parseTransferIx(input.outerTransferIx);
    if (!signedParsed.ok || !outerParsed.ok) {
      return { present: true, ok: false, exit: 1, reason: 'transfer_ix_malformed', locator: null, signature: null, cluster: null };
    }
    if (JSON.stringify(signedParsed.locator) !== JSON.stringify(outerParsed.locator)) {
      return { present: true, ok: false, exit: 1, reason: 'transfer_ix_mismatch', locator: null, signature: null, cluster: null };
    }
  }
  const parsed = parseTransferIx(input.signedTransferIx);
  if (!parsed.ok) {
    return { present: true, ok: false, exit: 1, reason: parsed.reason, locator: null, signature: null, cluster: null };
  }
  const cluster = paymentRefCluster(input.paymentRef);
  if (!cluster) {
    return { present: true, ok: false, exit: 1, reason: 'transfer_ix_not_solana', locator: parsed.locator, signature: null, cluster: null };
  }
  if (parsed.locator.genesis !== cluster.genesis) {
    return {
      present: true,
      ok: false,
      exit: 1,
      reason: 'transfer_ix_genesis_mismatch',
      locator: parsed.locator,
      signature: cluster.signature,
      cluster: cluster.cluster,
    };
  }
  if (typeof input.asset !== 'string' || parsed.locator.mint !== input.asset) {
    return {
      present: true,
      ok: false,
      exit: 1,
      reason: 'transfer_ix_mint_mismatch',
      locator: parsed.locator,
      signature: cluster.signature,
      cluster: cluster.cluster,
    };
  }
  return {
    present: true,
    ok: true,
    exit: 0,
    reason: TRANSFER_IX_OFFLINE_LABEL,
    locator: parsed.locator,
    signature: cluster.signature,
    cluster: cluster.cluster,
  };
}

function accountPubkey(key: unknown): string {
  if (typeof key === 'string') return key;
  if (plain(key) && typeof key.pubkey === 'string') return key.pubkey;
  return '';
}

function loadedKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (typeof item === 'string' ? item : ''));
}

/** Static keys, then v0 loaded writable, then loaded readonly. */
export function solanaTransferAccountKeys(tx: SolanaRpcGetTransactionResult): string[] {
  const raw = tx.transaction?.message?.accountKeys;
  const keys = Array.isArray(raw) ? raw.map((key) => accountPubkey(key)) : [];
  const loaded = (tx.meta as { loadedAddresses?: { writable?: unknown; readonly?: unknown } } | null | undefined)?.loadedAddresses;
  keys.push(...loadedKeys(loaded?.writable), ...loadedKeys(loaded?.readonly));
  return keys;
}

function decodeBase58(value: string): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros += 1;
  const digits: number[] = [0];
  for (let i = zeros; i < value.length; i += 1) {
    const idx = BASE58_ALPHABET.indexOf(value[i]);
    if (idx < 0) return null;
    let carry = idx;
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] * 58;
      digits[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = Buffer.alloc(zeros + digits.length);
  for (let i = 0; i < digits.length; i += 1) out[out.length - 1 - i] = digits[i];
  return out;
}

function readU64le(buf: Buffer, offset: number): bigint | null {
  if (buf.length < offset + 8) return null;
  return buf.readBigUInt64LE(offset);
}

function tokenProgram(ix: ParsedIx, keys: string[]): boolean {
  if (typeof ix.programId === 'string' && ix.programId.length > 0) {
    return ix.programId === TOKEN_PROGRAM_ID || ix.programId === TOKEN_2022_PROGRAM_ID;
  }
  if (typeof ix.programIdIndex === 'number') {
    if (!Number.isInteger(ix.programIdIndex) || ix.programIdIndex < 0 || ix.programIdIndex >= keys.length) return false;
    const programId = keys[ix.programIdIndex];
    return programId === TOKEN_PROGRAM_ID || programId === TOKEN_2022_PROGRAM_ID;
  }
  return ix.program === 'spl-token' || ix.program === 'spl-token-2022';
}

function resolveAccount(ix: ParsedIx, keys: string[], position: number, named?: unknown): string | null {
  if (typeof named === 'string' && named.length > 0) return named;
  const accounts = Array.isArray(ix.accounts) ? ix.accounts : [];
  const item = accounts[position];
  if (typeof item === 'string' && item.length > 0) return item;
  if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && keys[item]) return keys[item];
  return null;
}

function instructionAmount(info: Record<string, unknown>): string | null {
  const tokenAmount = info.tokenAmount;
  if (tokenAmount && typeof tokenAmount === 'object' && 'amount' in tokenAmount) {
    const amount = (tokenAmount as { amount?: unknown }).amount;
    if (typeof amount === 'string' && CANONICAL_AMOUNT.test(amount)) return amount;
    if (typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0) return String(amount);
  }
  const raw = info.amount;
  if (typeof raw === 'string' && CANONICAL_AMOUNT.test(raw)) return raw;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  return null;
}

function balanceMint(tx: SolanaRpcGetTransactionResult, keys: string[], account: string, expectedMint: string): boolean {
  const index = keys.indexOf(account);
  if (index < 0) return false;
  const rows = [
    ...(((tx.meta as { preTokenBalances?: TokenBalance[] } | null)?.preTokenBalances) || []),
    ...(((tx.meta as { postTokenBalances?: TokenBalance[] } | null)?.postTokenBalances) || []),
  ].filter((row) => row && row.accountIndex === index);
  if (rows.length === 0) return false;
  return rows.every((row) => row.mint === expectedMint);
}

function preAccountOwner(tx: SolanaRpcGetTransactionResult, keys: string[], account: string, mint: string): string | null {
  const index = keys.indexOf(account);
  if (index < 0 || tx.meta == null) return null;
  const rows = (tx.meta.preTokenBalances || []).filter((row) => (
    row && row.accountIndex === index && row.mint === mint && typeof row.owner === 'string' && row.owner.length > 0
  ));
  const owners = new Set(rows.map((row) => String(row.owner)));
  return owners.size === 1 ? [...owners][0] : null;
}

function accountOwner(tx: SolanaRpcGetTransactionResult, keys: string[], account: string, mint: string): string | null {
  return preAccountOwner(tx, keys, account, mint);
}

function tokenAccountOwnerChanged(tx: SolanaRpcGetTransactionResult, keys: string[], account: string, mint: string): boolean {
  const index = keys.indexOf(account);
  if (index < 0 || tx.meta == null) return false;
  const pre = (tx.meta.preTokenBalances || []).find((row) => row && row.accountIndex === index && row.mint === mint);
  const post = (tx.meta.postTokenBalances || []).find((row) => row && row.accountIndex === index && row.mint === mint);
  if (!pre || !post || typeof pre.owner !== 'string' || typeof post.owner !== 'string') return false;
  return pre.owner !== post.owner;
}

function instructionLists(tx: SolanaRpcGetTransactionResult): ParsedIx[] {
  const tops = Array.isArray(tx.transaction?.message?.instructions) ? tx.transaction!.message!.instructions as ParsedIx[] : [];
  const groups = tx.meta?.innerInstructions;
  const inner = Array.isArray(groups) ? groups.flatMap((group) => Array.isArray(group.instructions) ? group.instructions as ParsedIx[] : []) : [];
  return [...tops, ...inner];
}

function setsAuthority(ix: ParsedIx, keys: string[], account: string): boolean {
  const parsed = ix.parsed && typeof ix.parsed === 'object' ? ix.parsed : null;
  if (parsed && parsed.type === 'setAuthority') {
    const info = parsed.info && typeof parsed.info === 'object' ? parsed.info : {};
    return info.account === account || info.source === account;
  }
  if (typeof ix.data !== 'string') return false;
  const data = decodeBase58(ix.data);
  if (!data || data[0] !== 6) return false;
  return resolveAccount(ix, keys, 0) === account;
}

function sameTxAuthorityChange(tx: SolanaRpcGetTransactionResult, keys: string[], accounts: string[]): boolean {
  return instructionLists(tx).some((ix) => accounts.some((account) => setsAuthority(ix, keys, account)));
}

function postAccountOwner(tx: SolanaRpcGetTransactionResult, keys: string[], account: string, mint: string): string | null {
  const index = keys.indexOf(account);
  if (index < 0 || tx.meta == null) return null;
  const rows = (tx.meta.postTokenBalances || []).filter((row) => (
    row && row.accountIndex === index && row.mint === mint && typeof row.owner === 'string' && row.owner.length > 0
  ));
  const owners = new Set(rows.map((row) => String(row.owner)));
  return owners.size === 1 ? [...owners][0] : null;
}

function destOwner(tx: SolanaRpcGetTransactionResult, keys: string[], destAccount: string, mint: string): string | null {
  const pre = preAccountOwner(tx, keys, destAccount, mint);
  if (pre) return pre;
  const index = keys.indexOf(destAccount);
  if (index < 0 || tx.meta == null) return null;
  const existed = (tx.meta.preTokenBalances || []).some((row) => row && row.accountIndex === index && row.mint === mint);
  if (existed) return null;
  return postAccountOwner(tx, keys, destAccount, mint);
}

/** Credit only the located instruction's destination token account. */
function creditedDelta(tx: SolanaRpcGetTransactionResult, keys: string[], destAccount: string, mint: string): bigint | null {
  if (tx.meta == null) return null;
  const index = keys.indexOf(destAccount);
  if (index < 0) return null;
  const pre = tx.meta.preTokenBalances;
  const post = tx.meta.postTokenBalances;
  if (!Array.isArray(pre) || !Array.isArray(post)) return null;
  const beforeRow = pre.find((row) => row && row.accountIndex === index && row.mint === mint);
  const afterRow = post.find((row) => row && row.accountIndex === index && row.mint === mint);
  if (!afterRow) return null;
  const after = afterRow.uiTokenAmount?.amount;
  if (typeof after !== 'string' || !CANONICAL_AMOUNT.test(after)) return null;
  let was = 0n;
  if (beforeRow) {
    const before = beforeRow.uiTokenAmount?.amount;
    if (typeof before !== 'string' || !CANONICAL_AMOUNT.test(before)) return null;
    was = BigInt(before);
  }
  const now = BigInt(after);
  return now > was ? now - was : 0n;
}

export interface LocatedTransfer {
  mint: string;
  dest: string;
  amount: string;
  source: string | null;
  authority: string | null;
}

function namedAuthority(info: Record<string, unknown>): string | null {
  for (const key of ['authority', 'multisigAuthority', 'sourceOwner']) {
    const value = info[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export function locateTransferInstruction(
  tx: SolanaRpcGetTransactionResult,
  locator: SolanaTransferIx,
): { ok: true; transfer: LocatedTransfer } | { ok: false; exit: 1 | 2; reason: string } {
  const message = tx.transaction?.message;
  const tops = Array.isArray(message?.instructions) ? message!.instructions as ParsedIx[] : [];
  if (locator.top >= tops.length) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
  const keys = solanaTransferAccountKeys(tx);
  let ix: ParsedIx;
  if (locator.inner === null) {
    ix = tops[locator.top];
  } else {
    const groups = (tx.meta as { innerInstructions?: unknown } | null | undefined)?.innerInstructions;
    if (groups == null) return { ok: false, exit: 2, reason: 'transfer_ix_inner_instructions_missing' };
    if (!Array.isArray(groups)) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    const group = groups.find((item) => plain(item) && item.index === locator.top) as { instructions?: ParsedIx[] } | undefined;
    if (!group || !Array.isArray(group.instructions) || locator.inner >= group.instructions.length) {
      return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    }
    ix = group.instructions[locator.inner];
  }
  if (!ix || typeof ix !== 'object') return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
  if (!tokenProgram(ix, keys)) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };

  const parsed = ix.parsed && typeof ix.parsed === 'object' ? ix.parsed : null;
  if (parsed && (parsed.type === 'transfer' || parsed.type === 'transferChecked')) {
    const info = parsed.info && typeof parsed.info === 'object' ? parsed.info : {};
    const dest = typeof info.destination === 'string' ? info.destination : '';
    const amount = instructionAmount(info);
    let mint = parsed.type === 'transferChecked' && typeof info.mint === 'string' ? info.mint : '';
    if (!mint) {
      const source = typeof info.source === 'string' ? info.source : '';
      if (balanceMint(tx, keys, source, locator.mint) && balanceMint(tx, keys, dest, locator.mint)) mint = locator.mint;
    }
    if (!dest || !amount || !mint) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    const source = typeof info.source === 'string' && info.source.length > 0 ? info.source : null;
    return { ok: true, transfer: { mint, dest, amount, source, authority: namedAuthority(info) } };
  }

  if (typeof ix.data !== 'string') return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
  const data = decodeBase58(ix.data);
  if (!data || data.length < 1) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
  if (data[0] === 3) {
    const amount = readU64le(data, 1);
    const dest = resolveAccount(ix, keys, 1);
    const source = resolveAccount(ix, keys, 0);
    if (amount == null || !dest || !source) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    if (!balanceMint(tx, keys, source, locator.mint) || !balanceMint(tx, keys, dest, locator.mint)) {
      return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    }
    const authority = resolveAccount(ix, keys, 2);
    return { ok: true, transfer: { mint: locator.mint, dest, amount: amount.toString(), source, authority } };
  }
  if (data[0] === 12) {
    if (data.length < 10) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    const amount = readU64le(data, 1);
    const mint = resolveAccount(ix, keys, 1);
    const dest = resolveAccount(ix, keys, 2);
    const source = resolveAccount(ix, keys, 0);
    const authority = resolveAccount(ix, keys, 3);
    if (amount == null || !mint || !dest) return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
    return { ok: true, transfer: { mint, dest, amount: amount.toString(), source, authority } };
  }
  return { ok: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
}

function destMatches(tx: SolanaRpcGetTransactionResult, locator: SolanaTransferIx, instructionDest: string): boolean {
  if (instructionDest === locator.dest) return true;
  const keys = solanaTransferAccountKeys(tx);
  return destOwner(tx, keys, instructionDest, locator.mint) === locator.dest;
}

function payerControlsTransfer(
  tx: SolanaRpcGetTransactionResult,
  transfer: LocatedTransfer,
  payerWallet: string,
): 'match' | 'mismatch' | 'unknown' {
  if (transfer.authority) return transfer.authority === payerWallet ? 'match' : 'mismatch';
  if (!transfer.source) return 'unknown';
  const owner = accountOwner(tx, solanaTransferAccountKeys(tx), transfer.source, transfer.mint);
  if (!owner) return 'unknown';
  return owner === payerWallet ? 'match' : 'mismatch';
}

function payeeOwnsDestination(
  tx: SolanaRpcGetTransactionResult,
  locator: SolanaTransferIx,
  instructionDest: string,
  payee: string,
): 'match' | 'mismatch' | 'unknown' {
  if (instructionDest === payee || locator.dest === payee) return 'match';
  const keys = solanaTransferAccountKeys(tx);
  const owner = destOwner(tx, keys, instructionDest, locator.mint)
    ?? destOwner(tx, keys, locator.dest, locator.mint);
  if (!owner) return 'unknown';
  return owner === payee ? 'match' : 'mismatch';
}

export async function verifySolanaTransferIxOnline(input: {
  paymentRef: string;
  locator: SolanaTransferIx;
  settledAmount?: string | null;
  payerWallet?: string | null;
  payee?: string | null;
  rpcUrl?: string;
  fetchTransaction?: SolanaFinalizedFetcher;
}): Promise<TransferIxChainResult> {
  const cluster = paymentRefCluster(input.paymentRef);
  if (!cluster) return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_not_solana' };
  if (isOffline()) {
    return { checked: false, valid: false, exit: 2, reason: TRANSFER_IX_OFFLINE_LABEL };
  }
  const fetcher = input.fetchTransaction || ((signature, rpcUrl) => fetchSolanaTransactionFinalized(signature, rpcUrl));
  const rpcUrl = input.rpcUrl || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  let tx: SolanaRpcGetTransactionResult | null;
  try {
    tx = await fetcher(cluster.signature, rpcUrl);
  } catch {
    return { checked: false, valid: false, exit: 2, reason: 'payer_unchecked' };
  }
  if (!tx) return { checked: false, valid: false, exit: 2, reason: 'transaction_not_found' };
  if (tx.meta == null) return { checked: false, valid: false, exit: 2, reason: 'payer_unchecked' };
  const signatures = tx.transaction?.signatures;
  if (!Array.isArray(signatures) || signatures[0] !== cluster.signature) {
    return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_signature_mismatch' };
  }
  if (tx.meta.err != null) return { checked: true, valid: false, exit: 1, reason: 'transaction_failed' };

  const located = locateTransferInstruction(tx, input.locator);
  if (!located.ok) {
    return { checked: located.exit === 1, valid: false, exit: located.exit, reason: located.reason };
  }
  if (located.transfer.mint !== input.locator.mint) {
    return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_mint_mismatch' };
  }
  if (located.transfer.amount !== input.locator.amount) {
    return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
  }
  if (!destMatches(tx, input.locator, located.transfer.dest)) {
    return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_instruction_mismatch' };
  }
  const guardKeys = solanaTransferAccountKeys(tx);
  const guarded = [located.transfer.dest, located.transfer.source].filter((account): account is string => typeof account === 'string');
  if (guarded.some((account) => tokenAccountOwnerChanged(tx, guardKeys, account, input.locator.mint))
    || sameTxAuthorityChange(tx, guardKeys, guarded)) {
    return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_owner_changed' };
  }
  if (input.payerWallet) {
    const payer = payerControlsTransfer(tx, located.transfer, input.payerWallet);
    if (payer === 'unknown') return { checked: false, valid: false, exit: 2, reason: 'payer_unchecked' };
    if (payer === 'mismatch') {
      return { checked: true, valid: false, exit: 1, reason: `payer_mismatch: authority !== ${input.payerWallet}` };
    }
  }
  if (input.payee) {
    const payee = payeeOwnsDestination(tx, input.locator, located.transfer.dest, input.payee);
    if (payee === 'unknown') return { checked: false, valid: false, exit: 2, reason: 'payer_unchecked' };
    if (payee === 'mismatch') {
      return { checked: true, valid: false, exit: 1, reason: `payee_mismatch: destination owner !== ${input.payee}` };
    }
  }

  const keys = solanaTransferAccountKeys(tx);
  const credited = creditedDelta(tx, keys, located.transfer.dest, input.locator.mint);
  if (input.settledAmount != null && input.settledAmount !== '' && !CANONICAL_AMOUNT.test(input.settledAmount)) {
    return { checked: true, valid: false, exit: 1, reason: 'transfer_ix_settled_amount_malformed' };
  }
  const claimed = input.settledAmount != null && input.settledAmount !== ''
    ? input.settledAmount
    : input.locator.amount;
  if (credited == null) {
    return { checked: false, valid: false, exit: 2, reason: 'payer_unchecked' };
  }
  if (credited < BigInt(claimed)) {
    return {
      checked: true,
      valid: false,
      exit: 1,
      reason: 'transfer_ix_credit_short',
      credited: credited.toString(),
      instructionAmount: located.transfer.amount,
    };
  }
  return {
    checked: true,
    valid: true,
    exit: 0,
    reason: null,
    credited: credited.toString(),
    instructionAmount: located.transfer.amount,
  };
}

export function transferIxFromPayment(payment: unknown): unknown {
  if (!plain(payment) || !Object.prototype.hasOwnProperty.call(payment, 'transfer_ix')) return undefined;
  return payment.transfer_ix;
}
