/**
 * On-chain check for a public attestation (Base and Solana).
 *
 * Reads the Base transaction receipt and requires: chain 8453, status 1,
 * at least BASE_ANCHOR_MIN_CONFIRMATIONS blocks of depth, and a matching
 * USDC settlement. Without a signed auth nonce, that is exactly one
 * Transfer log from the signed asset contract to the signed payee, with an
 * amount equal to the signed settled_amount. Zero or two such logs is a
 * mismatch; other Transfers in the same tx (fee splits) are ignored.
 *
 * When `authNonce` is present, the receipt is bound to that EIP-3009
 * authorization: exactly one AuthorizationUsed(authorizer, nonce) on the
 * asset, and the immediately following log on that asset must be
 * Transfer(from = authorizer, to = payee, value = settledAmount).
 * Non-asset router logs are ignored; a later fee-split Transfer is not
 * the paired settlement. Sibling settlements in a batched tx are ignored.
 * The sender is the token sender, not tx.from, reported as a chain fact;
 * it is not signed and is not a payer claim. A receipt with a removed
 * log is could_not_check.
 *
 * Solana public shells fetch the finalized jsonParsed transaction and
 * require exactly one SPL Token / Token-2022 transfer of the signed mint
 * and settled_amount whose destination token account is owned by the
 * signed payee in this transaction's pre/post token balances. Owner is
 * taken from those balances, never from current account state, so a
 * same-tx SetAuthority cannot spoof the credit. The sender is the source
 * token account's owner, never accountKeys[0] (the fee payer).
 *
 * An RPC that does not answer, errors, or returns null is could_not_check.
 */

import { assertOnline } from './offline.js';
import { jsonRpc } from './rpc-deadline.js';
import { BASE_RPC_URL, ERC20_TRANSFER_TOPIC } from './base-payer.js';
import { BASE_ANCHOR_MIN_CONFIRMATIONS } from './anchor-witness.js';
import { SOLANA_RPC_URL } from './solana-payer.js';

/** keccak256("AuthorizationUsed(address,bytes32)") */
export const EIP3009_AUTHORIZATION_USED_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';

const AUTH_NONCE = /^0x[0-9a-f]{64}$/;

export interface PublicPaymentInput {
  ref: string;
  asset: string;
  payee: string;
  settledAmount: string;
  rpcUrl?: string;
  authNonce?: string | null;
}

export interface PublicPaymentOutcome {
  state: 'pass' | 'fail' | 'could_not_check';
  reason: string | null;
  from: string | null;
}

type RpcLog = { address?: string; topics?: string[]; data?: string; removed?: boolean };
type RpcReceipt = { transactionHash?: string; status?: string; blockNumber?: string; logs?: RpcLog[] };

function hexToBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function topicAddress(topic: unknown): string | null {
  if (typeof topic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return `0x${topic.slice(26).toLowerCase()}`;
}

export function truncateAddress(address: string | null): string | null {
  if (!address || address.length < 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export async function verifyPublicBasePayment(input: PublicPaymentInput): Promise<PublicPaymentOutcome> {
  const match = /^base:(0x[0-9a-f]{64})$/.exec(input.ref || '');
  if (!match) return { state: 'could_not_check', reason: 'public_rail_unsupported', from: null };
  const txHash = match[1];
  const url = input.rpcUrl || process.env.BASE_RPC_URL || BASE_RPC_URL;
  let receipt: RpcReceipt | null;
  let chainId: unknown;
  let tip: unknown;
  try {
    assertOnline('public-payment');
    receipt = await jsonRpc(url, 'eth_getTransactionReceipt', [txHash]) as RpcReceipt | null;
    chainId = await jsonRpc(url, 'eth_chainId', []);
    tip = await jsonRpc(url, 'eth_blockNumber', []);
  } catch {
    return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  }
  if (!receipt || typeof receipt !== 'object') return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  const chain = hexToBigInt(chainId);
  if (chain == null) return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  if (chain !== 8453n) return { state: 'fail', reason: 'transfer_mismatch', from: null };
  if (typeof receipt.transactionHash === 'string' && receipt.transactionHash.toLowerCase() !== txHash) {
    return { state: 'fail', reason: 'transfer_mismatch', from: null };
  }
  const status = hexToBigInt(receipt.status);
  if (status == null) return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  if (status !== 1n) return { state: 'fail', reason: 'transfer_mismatch', from: null };
  const block = hexToBigInt(receipt.blockNumber);
  const head = hexToBigInt(tip);
  if (block == null || head == null) return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  if (head < block || head - block < BigInt(BASE_ANCHOR_MIN_CONFIRMATIONS)) {
    return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  }
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  // A removed log is a reorg in flight: the chain cannot confirm the transfer
  // right now. Could-not-check (exit 2), never a pass.
  if (logs.some((log) => log?.removed === true)) {
    return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
  }
  const asset = input.asset.toLowerCase();
  const payee = input.payee.toLowerCase();
  if (input.authNonce != null) {
    return matchNoncedAuthorization(logs, asset, payee, input.settledAmount, input.authNonce);
  }
  const transfers = logs.filter((log) => (
    typeof log?.address === 'string'
    && log.address.toLowerCase() === asset
    && Array.isArray(log.topics)
    && log.topics.length === 3
    && String(log.topics[0]).toLowerCase() === ERC20_TRANSFER_TOPIC
    && topicAddress(log.topics[2]) === payee
  ));
  if (transfers.length !== 1) return { state: 'fail', reason: 'transfer_mismatch', from: null };
  const amount = hexToBigInt(transfers[0].data);
  if (amount == null || amount.toString() !== input.settledAmount) {
    return { state: 'fail', reason: 'transfer_mismatch', from: null };
  }
  return { state: 'pass', reason: null, from: topicAddress(transfers[0].topics?.[1]) };
}

function mismatch(): PublicPaymentOutcome {
  return { state: 'fail', reason: 'transfer_mismatch', from: null };
}

function isAssetLog(log: RpcLog | undefined, asset: string): log is RpcLog {
  return typeof log?.address === 'string' && log.address.toLowerCase() === asset;
}

function isAuthorizationUsed(log: RpcLog | undefined, asset: string): boolean {
  return isAssetLog(log, asset)
    && Array.isArray(log.topics)
    && log.topics.length >= 1
    && String(log.topics[0]).toLowerCase() === EIP3009_AUTHORIZATION_USED_TOPIC;
}

function matchNoncedAuthorization(
  logs: RpcLog[],
  asset: string,
  payee: string,
  settledAmount: string,
  authNonce: string,
): PublicPaymentOutcome {
  if (typeof authNonce !== 'string' || !AUTH_NONCE.test(authNonce)) return mismatch();
  const assetLogs = logs.filter((log) => isAssetLog(log, asset));
  const hits: number[] = [];
  for (let k = 0; k < assetLogs.length; k += 1) {
    const log = assetLogs[k];
    const topics = log.topics;
    if (
      isAuthorizationUsed(log, asset)
      && topics
      && topics.length === 3
      && String(topics[2]).toLowerCase() === authNonce
    ) {
      hits.push(k);
    }
  }
  if (hits.length !== 1) return mismatch();
  const authorizer = topicAddress(assetLogs[hits[0]].topics?.[1]);
  if (authorizer == null) return mismatch();
  const paired = assetLogs[hits[0] + 1];
  if (
    !paired
    || !Array.isArray(paired.topics)
    || paired.topics.length !== 3
    || String(paired.topics[0]).toLowerCase() !== ERC20_TRANSFER_TOPIC
    || topicAddress(paired.topics[1]) !== authorizer
    || topicAddress(paired.topics[2]) !== payee
  ) {
    return mismatch();
  }
  const amount = hexToBigInt(paired.data);
  if (amount == null || amount.toString() !== settledAmount) return mismatch();
  return { state: 'pass', reason: null, from: authorizer };
}

const SOLANA_PUBLIC_REF = /^solana:([1-9A-HJ-NP-Za-km-z]{64,88})$/;
const SOLANA_PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

type SolanaAccountKey = { pubkey?: unknown } | string;
type SolanaTokenBalance = {
  accountIndex?: unknown;
  mint?: unknown;
  owner?: unknown;
  uiTokenAmount?: { amount?: unknown };
};
type SolanaParsedIx = {
  program?: unknown;
  programId?: unknown;
  accounts?: unknown;
  parsed?: { type?: unknown; info?: Record<string, unknown> } | string;
};
type SolanaTx = {
  meta?: {
    err?: unknown;
    preTokenBalances?: SolanaTokenBalance[];
    postTokenBalances?: SolanaTokenBalance[];
    innerInstructions?: Array<{ instructions?: SolanaParsedIx[] }>;
    loadedAddresses?: { writable?: unknown; readonly?: unknown };
  } | null;
  transaction?: {
    signatures?: unknown;
    message?: {
      accountKeys?: SolanaAccountKey[];
      instructions?: SolanaParsedIx[];
    };
  };
};

function uncheckedPayment(): PublicPaymentOutcome {
  return { state: 'could_not_check', reason: 'payer_unchecked', from: null };
}

function unsupportedRail(): PublicPaymentOutcome {
  return { state: 'could_not_check', reason: 'public_rail_unsupported', from: null };
}

function isSolanaPubkey(value: unknown): value is string {
  return typeof value === 'string' && SOLANA_PUBKEY.test(value);
}

function parsePositiveAmount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
  try {
    const amount = BigInt(value);
    return amount > 0n ? amount : null;
  } catch {
    return null;
  }
}

function parseTokenAmount(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function accountPubkey(key: SolanaAccountKey | undefined): string | null {
  if (typeof key === 'string' && key.length > 0) return key;
  if (key && typeof key === 'object' && typeof key.pubkey === 'string' && key.pubkey.length > 0) return key.pubkey;
  return null;
}

function loadedKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  // Keep holes so v0 address-lookup indices stay aligned with token balances.
  return value.map((item) => (typeof item === 'string' ? item : ''));
}

/** Static keys, then v0 loaded writable, then loaded readonly. */
function solanaAccountKeys(tx: SolanaTx): string[] {
  const raw = tx.transaction?.message?.accountKeys;
  const keys = Array.isArray(raw) ? raw.map((key) => accountPubkey(key) || '') : [];
  const loaded = tx.meta?.loadedAddresses;
  keys.push(...loadedKeys(loaded?.writable), ...loadedKeys(loaded?.readonly));
  return keys;
}

function isTokenProgram(ix: SolanaParsedIx | undefined): boolean {
  if (!ix || typeof ix !== 'object') return false;
  const program = typeof ix.program === 'string' ? ix.program : '';
  const programId = typeof ix.programId === 'string' ? ix.programId : '';
  // A present program id is authoritative: a spoofed non-token id is not a
  // token instruction even when `program` claims spl-token.
  if (programId) {
    return programId === SPL_TOKEN_PROGRAM_ID || programId === SPL_TOKEN_2022_PROGRAM_ID;
  }
  return program === 'spl-token' || program === 'spl-token-2022';
}

function parsedInfo(ix: SolanaParsedIx): { type: string; info: Record<string, unknown> } | null {
  const parsed = ix.parsed;
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.type !== 'string') return null;
  const info = parsed.info && typeof parsed.info === 'object' ? parsed.info : {};
  return { type: parsed.type, info };
}

function allInstructions(tx: SolanaTx): SolanaParsedIx[] {
  const top = Array.isArray(tx.transaction?.message?.instructions) ? tx.transaction!.message!.instructions! : [];
  const innerGroups = Array.isArray(tx.meta?.innerInstructions) ? tx.meta!.innerInstructions! : [];
  const inner = innerGroups.flatMap((group) => (Array.isArray(group?.instructions) ? group.instructions : []));
  return [...top, ...inner];
}

function tokenRows(rows: SolanaTokenBalance[] | undefined): SolanaTokenBalance[] {
  return Array.isArray(rows) ? rows : [];
}

function rowIndex(row: SolanaTokenBalance): number | null {
  return typeof row.accountIndex === 'number' && Number.isInteger(row.accountIndex) && row.accountIndex >= 0
    ? row.accountIndex
    : null;
}

function rowAmount(row: SolanaTokenBalance | undefined | null): bigint | null {
  if (row == null) return 0n;
  return parseTokenAmount(row.uiTokenAmount?.amount);
}

function findBalance(
  rows: SolanaTokenBalance[],
  accountIndex: number,
  mint: string,
): SolanaTokenBalance | undefined {
  return rows.find((row) => rowIndex(row) === accountIndex && row.mint === mint);
}

function ownersForAccount(rows: SolanaTokenBalance[], accountIndex: number): string[] {
  return rows
    .filter((row) => rowIndex(row) === accountIndex && typeof row.owner === 'string')
    .map((row) => String(row.owner));
}

/**
 * Token accounts whose owner is not a stable fact of this transaction:
 * pre/post owners disagree, or a same-tx SetAuthority targets the account.
 */
function spoofedTokenAccounts(tx: SolanaTx, keys: string[]): Set<string> {
  const spoofed = new Set<string>();
  const pre = tokenRows(tx.meta?.preTokenBalances);
  const post = tokenRows(tx.meta?.postTokenBalances);
  const indexes = new Set<number>();
  for (const row of [...pre, ...post]) {
    const index = rowIndex(row);
    if (index != null) indexes.add(index);
  }
  for (const index of indexes) {
    const preOwners = new Set(ownersForAccount(pre, index));
    const postOwners = new Set(ownersForAccount(post, index));
    if (preOwners.size > 0 && postOwners.size > 0) {
      const same = preOwners.size === 1 && postOwners.size === 1 && [...preOwners][0] === [...postOwners][0];
      if (!same) {
        const pubkey = keys[index];
        if (pubkey) spoofed.add(pubkey);
      }
    }
  }
  for (const ix of allInstructions(tx)) {
    if (!isTokenProgram(ix)) continue;
    const parsed = parsedInfo(ix);
    if (!parsed) {
      // Unparsed Token / Token-2022 bytes can hide SetAuthority. Treat every
      // named account as spoofed rather than trusting a later parsed transfer.
      markInstructionAccounts(ix, keys, spoofed);
      continue;
    }
    if (parsed.type !== 'setAuthority') continue;
    const account = parsed.info.account;
    if (typeof account === 'string' && account.length > 0) spoofed.add(account);
  }
  return spoofed;
}

function markInstructionAccounts(ix: SolanaParsedIx, keys: string[], spoofed: Set<string>): void {
  if (!Array.isArray(ix.accounts)) return;
  for (const item of ix.accounts) {
    if (typeof item === 'string' && item.length > 0) {
      spoofed.add(item);
      continue;
    }
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && keys[item]) {
      spoofed.add(keys[item]);
    }
  }
}

function instructionAmount(info: Record<string, unknown>): bigint | null {
  const tokenAmount = info.tokenAmount;
  if (tokenAmount && typeof tokenAmount === 'object' && 'amount' in tokenAmount) {
    return parseTokenAmount((tokenAmount as { amount?: unknown }).amount);
  }
  return parseTokenAmount(info.amount);
}

function resolveSender(
  source: string,
  keys: string[],
  pre: SolanaTokenBalance[],
  post: SolanaTokenBalance[],
  mint: string,
): string | null {
  const index = keys.indexOf(source);
  if (index < 0) return null;
  const preOwner = findBalance(pre, index, mint)?.owner;
  if (typeof preOwner === 'string' && isSolanaPubkey(preOwner)) return preOwner;
  const postOwner = findBalance(post, index, mint)?.owner;
  if (typeof postOwner === 'string' && isSolanaPubkey(postOwner)) return postOwner;
  return null;
}

export async function verifyPublicSolanaPayment(input: PublicPaymentInput): Promise<PublicPaymentOutcome> {
  const match = SOLANA_PUBLIC_REF.exec(input.ref || '');
  if (!match) return unsupportedRail();
  const signature = match[1];
  if (!isSolanaPubkey(input.asset) || !isSolanaPubkey(input.payee)) return mismatch();
  const expectedAmount = parsePositiveAmount(input.settledAmount);
  if (expectedAmount == null) return mismatch();

  const url = input.rpcUrl || process.env.SOLANA_RPC_URL || SOLANA_RPC_URL;
  let tx: SolanaTx | null;
  try {
    assertOnline('public-payment');
    tx = await jsonRpc(url, 'getTransaction', [
      signature,
      { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized' },
    ]) as SolanaTx | null;
  } catch {
    return uncheckedPayment();
  }
  if (!tx || typeof tx !== 'object' || tx.meta == null || typeof tx.meta !== 'object' || tx.transaction == null || typeof tx.transaction !== 'object') {
    return uncheckedPayment();
  }
  if (tx.meta.err != null) return mismatch();
  const signatures = tx.transaction.signatures;
  if (!Array.isArray(signatures) || typeof signatures[0] !== 'string' || signatures[0].length === 0) {
    return uncheckedPayment();
  }
  if (signatures[0] !== signature) return mismatch();

  const keys = solanaAccountKeys(tx);
  const pre = tokenRows(tx.meta.preTokenBalances);
  const post = tokenRows(tx.meta.postTokenBalances);
  const spoofed = spoofedTokenAccounts(tx, keys);
  const matches: Array<{ source: string; destination: string }> = [];

  for (const ix of allInstructions(tx)) {
    if (!isTokenProgram(ix)) continue;
    const parsed = parsedInfo(ix);
    if (!parsed) continue;
    if (parsed.type !== 'transfer' && parsed.type !== 'transferChecked') continue;
    const info = parsed.info;
    const source = typeof info.source === 'string' ? info.source : '';
    const destination = typeof info.destination === 'string' ? info.destination : '';
    if (!source || !destination) continue;
    if (spoofed.has(source) || spoofed.has(destination)) continue;

    if (parsed.type === 'transferChecked') {
      if (info.mint !== input.asset) continue;
    } else {
      const sourceIndex = keys.indexOf(source);
      const destIndex = keys.indexOf(destination);
      if (sourceIndex < 0 || destIndex < 0) continue;
      const sourceMint = findBalance(pre, sourceIndex, input.asset) || findBalance(post, sourceIndex, input.asset);
      const destMint = findBalance(pre, destIndex, input.asset) || findBalance(post, destIndex, input.asset);
      if (!sourceMint || !destMint) continue;
    }

    const destIndex = keys.indexOf(destination);
    if (destIndex < 0) continue;
    const destPost = findBalance(post, destIndex, input.asset);
    if (!destPost || destPost.owner !== input.payee) continue;
    const destPre = findBalance(pre, destIndex, input.asset);
    if (destPre && destPre.owner !== input.payee) continue;

    const amount = instructionAmount(info);
    if (amount == null || amount !== expectedAmount) continue;
    matches.push({ source, destination });
  }

  if (matches.length !== 1) return mismatch();
  const matched = matches[0];
  const destIndex = keys.indexOf(matched.destination);
  if (destIndex < 0) return mismatch();
  const destPreAmount = rowAmount(findBalance(pre, destIndex, input.asset));
  const destPostAmount = rowAmount(findBalance(post, destIndex, input.asset));
  if (destPreAmount == null || destPostAmount == null) return mismatch();
  if (destPostAmount - destPreAmount < expectedAmount) return mismatch();

  const from = resolveSender(matched.source, keys, pre, post, input.asset);
  if (!from) return mismatch();
  return { state: 'pass', reason: null, from };
}

export async function verifyPublicPayment(input: PublicPaymentInput): Promise<PublicPaymentOutcome> {
  const ref = input.ref || '';
  if (/^base:0x[0-9a-f]{64}$/.test(ref)) return verifyPublicBasePayment(input);
  if (SOLANA_PUBLIC_REF.test(ref)) return verifyPublicSolanaPayment(input);
  return unsupportedRail();
}
