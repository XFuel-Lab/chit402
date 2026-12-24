/**
 * Offline Solana payer verification for Chit402 receipts.
 *
 * When payment.ref starts with `solana:`, fetch the settled transaction and
 * confirm a USDC transfer of payment.gross_amount involving caller_binding.payer_wallet
 * as authority (x402 exact-svm) without trusting Chit logs.
 */

import { assertOnline } from './offline.js';
import { jsonRpc, openRpcDeadline, rpcFailureReason, SOLANA_RPC_TIMEOUT_MS } from './rpc-deadline.js';

/** Solana mainnet USDC mint (SPL, 6 decimals). */
export const SOLANA_USDC_MINT_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** Solana devnet USDC mint (SPL, 6 decimals). */
export const SOLANA_USDC_MINT_DEVNET = 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr';

/** Default public Solana mainnet RPC (override with SOLANA_RPC_URL). */
export const SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';

/** SPL Token program id. */
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** Base58 alphabet (no 0, O, I, l). */
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface SolanaPayerVerification {
  checked: boolean;
  valid: boolean;
  signature?: string;
  payerWallet?: string;
  expectedAmount?: string;
  transferredAmount?: string;
  mint?: string;
  reason?: string;
}

export interface SolanaRpcGetTransactionResult {
  meta?: {
    err?: unknown;
    preTokenBalances?: Array<{
      accountIndex: number;
      mint: string;
      owner?: string;
      uiTokenAmount?: { amount: string };
    }>;
    postTokenBalances?: Array<{
      accountIndex: number;
      mint: string;
      owner?: string;
      uiTokenAmount?: { amount: string };
    }>;
    innerInstructions?: Array<{
      index: number;
      instructions: Array<{
        program?: string;
        programId?: string;
        programIdIndex?: number;
        accounts?: Array<string | number>;
        data?: string;
        parsed?: {
          type?: string;
          info?: Record<string, unknown>;
        };
      }>;
    }> | null;
    loadedAddresses?: {
      writable?: string[];
      readonly?: string[];
    } | null;
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<{ pubkey: string; signer?: boolean } | string>;
      instructions?: Array<{
        program?: string;
        programId?: string;
        programIdIndex?: number;
        accounts?: Array<string | number>;
        data?: string;
        parsed?: {
          type?: string;
          info?: Record<string, unknown>;
        };
      }>;
    };
    signatures?: string[];
  };
}

export type SolanaRpcFetcher = (
  signature: string,
  rpcUrl: string,
) => Promise<SolanaRpcGetTransactionResult | null>;

function resolveRpcUrl(override?: string): string {
  return override || process.env.SOLANA_RPC_URL || SOLANA_RPC_URL;
}

/**
 * True for a plausible Solana base58 pubkey (32–44 chars).
 */
export function isSolanaBase58Pubkey(value: unknown): boolean {
  return typeof value === 'string' && BASE58_RE.test(value);
}

/**
 * Extract the tx signature from `solana:<sig>` payment.ref.
 */
export function parseSolanaPaymentRef(paymentRef: string | null | undefined): string | null {
  if (!paymentRef || typeof paymentRef !== 'string') return null;
  const trimmed = paymentRef.trim();
  if (!trimmed.toLowerCase().startsWith('solana:')) return null;
  const sig = trimmed.slice('solana:'.length).trim();
  return sig.length > 0 ? sig : null;
}

function accountPubkey(key: { pubkey: string } | string): string {
  return typeof key === 'string' ? key : key.pubkey;
}

function isSigner(key: { pubkey: string; signer?: boolean } | string): boolean {
  return typeof key !== 'string' && key.signer === true;
}

/**
 * Mint of the token account `address`, from the transaction's pre or post
 * token balances. Null when the account is not listed or the rows disagree.
 */
function tokenAccountMint(tx: SolanaRpcGetTransactionResult, address: string): string | null {
  if (!address) return null;
  const keys = tx.transaction?.message?.accountKeys || [];
  const index = keys.findIndex((k) => accountPubkey(k) === address);
  if (index < 0) return null;
  const rows = [...(tx.meta?.preTokenBalances || []), ...(tx.meta?.postTokenBalances || [])]
    .filter((row) => row.accountIndex === index);
  if (rows.length === 0) return null;
  const mints = new Set(rows.map((row) => row.mint));
  return mints.size === 1 ? rows[0].mint : null;
}

/**
 * Parse USDC transfer instructions from a jsonParsed getTransaction result.
 */
export function extractUsdcTransfersFromTx(
  tx: SolanaRpcGetTransactionResult,
  mint: string = SOLANA_USDC_MINT_MAINNET,
): Array<{ authority: string; amount: bigint; mint: string }> {
  const transfers: Array<{ authority: string; amount: bigint; mint: string }> = [];
  const instructions = tx.transaction?.message?.instructions || [];

  for (const ix of instructions) {
    const program = ix.program || '';
    const programId = ix.programId || '';
    if (program !== 'spl-token' && programId !== TOKEN_PROGRAM_ID) continue;

    const parsed = ix.parsed;
    if (!parsed || typeof parsed !== 'object') continue;

    const type = parsed.type;
    const info = parsed.info || {};

    if (type === 'transferChecked') {
      const ixMint = String(info.mint || '');
      if (ixMint !== mint) continue;
      const authority = String(info.authority || info.sourceOwner || '');
      const tokenAmount = info.tokenAmount as { amount?: string } | undefined;
      const raw = tokenAmount?.amount ?? info.amount;
      if (!authority || raw == null) continue;
      transfers.push({ authority, amount: BigInt(String(raw)), mint: ixMint });
      continue;
    }

    if (type === 'transfer') {
      // Legacy transfer ix names no mint. Take it from the token balances of
      // the source and destination accounts; both must be the expected mint.
      // An account whose mint cannot be read does not count as a match.
      const source = String(info.source || '');
      const destination = String(info.destination || '');
      const sourceMint = tokenAccountMint(tx, source);
      if (sourceMint !== mint) continue;
      const destinationMint = tokenAccountMint(tx, destination);
      if (destinationMint !== mint) continue;
      const authority = String(info.authority || info.multisigAuthority || '');
      const raw = (info.tokenAmount as { amount?: string } | undefined)?.amount ?? info.amount;
      if (!authority || raw == null) continue;
      transfers.push({ authority, amount: BigInt(String(raw)), mint: sourceMint });
    }
  }

  return transfers;
}

/**
 * Fallback: infer USDC outflow from pre/post token balance deltas for a payer owner.
 */
export function inferUsdcOutflowFromBalances(
  tx: SolanaRpcGetTransactionResult,
  payerWallet: string,
  mint: string = SOLANA_USDC_MINT_MAINNET,
): bigint {
  const pre = tx.meta?.preTokenBalances || [];
  const post = tx.meta?.postTokenBalances || [];
  const byIndex = new Map<number, { pre: bigint; post: bigint; owner: string; mint: string }>();

  for (const row of pre) {
    if (row.mint !== mint || !row.owner) continue;
    const entry = byIndex.get(row.accountIndex) || {
      pre: 0n,
      post: 0n,
      owner: row.owner,
      mint: row.mint,
    };
    entry.pre = BigInt(row.uiTokenAmount?.amount || '0');
    byIndex.set(row.accountIndex, entry);
  }
  for (const row of post) {
    if (row.mint !== mint || !row.owner) continue;
    const entry = byIndex.get(row.accountIndex) || {
      pre: 0n,
      post: 0n,
      owner: row.owner,
      mint: row.mint,
    };
    entry.post = BigInt(row.uiTokenAmount?.amount || '0');
    byIndex.set(row.accountIndex, entry);
  }

  let totalOut = 0n;
  for (const entry of byIndex.values()) {
    if (entry.owner !== payerWallet) continue;
    if (entry.pre > entry.post) {
      totalOut += entry.pre - entry.post;
    }
  }
  return totalOut;
}

/**
 * Net USDC credited to token accounts owned by `owner` in this transaction,
 * from pre/post token balances. Mint-checked, so another token never counts.
 */
export function inferUsdcInflowFromBalances(
  tx: SolanaRpcGetTransactionResult,
  owner: string,
  mint: string = SOLANA_USDC_MINT_MAINNET,
): bigint {
  const pre = tx.meta?.preTokenBalances || [];
  const post = tx.meta?.postTokenBalances || [];
  const before = new Map<number, bigint>();
  for (const row of pre) {
    if (row.mint !== mint || row.owner !== owner) continue;
    before.set(row.accountIndex, BigInt(row.uiTokenAmount?.amount || '0'));
  }
  let totalIn = 0n;
  for (const row of post) {
    if (row.mint !== mint || row.owner !== owner) continue;
    const after = BigInt(row.uiTokenAmount?.amount || '0');
    const was = before.get(row.accountIndex) ?? 0n;
    if (after > was) totalIn += after - was;
  }
  return totalIn;
}

/**
 * Default JSON-RPC fetcher for getTransaction (jsonParsed).
 * One request, 30s, no retry. A caller-supplied signal replaces that clock.
 */
export async function fetchSolanaTransaction(
  signature: string,
  rpcUrl?: string,
  signal?: AbortSignal,
): Promise<SolanaRpcGetTransactionResult | null> {
  assertOnline('solana-payer');
  const url = resolveRpcUrl(rpcUrl);
  const owned = signal ? null : openRpcDeadline(SOLANA_RPC_TIMEOUT_MS);
  try {
    const result = await jsonRpc(url, 'getTransaction', [
      signature,
      { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 },
    ], signal ?? owned?.signal);
    if (result == null) return null;
    if (typeof result !== 'object') throw new Error('rpc_error: solana transaction was not an object');
    return result as SolanaRpcGetTransactionResult;
  } finally {
    owned?.cancel();
  }
}

/**
 * Finalized jsonParsed getTransaction for a holder `payment.transfer_ix` check.
 * Existing payer checks keep `fetchSolanaTransaction` and its RPC options.
 */
export async function fetchSolanaTransactionFinalized(
  signature: string,
  rpcUrl?: string,
  signal?: AbortSignal,
): Promise<SolanaRpcGetTransactionResult | null> {
  assertOnline('solana-payer');
  const url = resolveRpcUrl(rpcUrl);
  const owned = signal ? null : openRpcDeadline(SOLANA_RPC_TIMEOUT_MS);
  try {
    const result = await jsonRpc(url, 'getTransaction', [
      signature,
      { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
    ], signal ?? owned?.signal);
    if (result == null) return null;
    if (typeof result !== 'object') throw new Error('rpc_error: solana transaction was not an object');
    return result as SolanaRpcGetTransactionResult;
  } finally {
    owned?.cancel();
  }
}

export interface VerifySolanaPayerInput {
  paymentRef: string;
  payerWallet: string;
  grossAmount: string | number | bigint;
  mint?: string;
  /**
   * Signed payee wallet (owner of the receiving USDC account). Required for a
   * pass: a transfer from the payer to anyone else is not this payment.
   */
  payee?: string | null;
  rpcUrl?: string;
  fetchTransaction?: SolanaRpcFetcher;
}

/**
 * Verify caller_binding.payer_wallet against a Solana USDC settlement tx.
 */
export async function verifySolanaPayer(input: VerifySolanaPayerInput): Promise<SolanaPayerVerification> {
  const signature = parseSolanaPaymentRef(input.paymentRef);
  if (!signature) {
    return { checked: false, valid: false, reason: 'not_solana_payment_ref' };
  }

  const payerWallet = String(input.payerWallet || '').trim();
  if (!isSolanaBase58Pubkey(payerWallet)) {
    return { checked: false, valid: false, reason: 'invalid_solana_payer_wallet' };
  }

  const expectedAmount = BigInt(String(input.grossAmount ?? '0'));
  if (expectedAmount <= 0n) {
    return { checked: false, valid: false, reason: 'invalid_gross_amount' };
  }

  const mint = input.mint || SOLANA_USDC_MINT_MAINNET;
  const fetcher = input.fetchTransaction || fetchSolanaTransaction;
  const rpcUrl = resolveRpcUrl(input.rpcUrl);

  let tx: SolanaRpcGetTransactionResult | null;
  try {
    tx = await fetcher(signature, rpcUrl);
  } catch (err) {
    return {
      checked: false,
      valid: false,
      signature,
      payerWallet,
      expectedAmount: expectedAmount.toString(),
      mint,
      reason: rpcFailureReason(err),
    };
  }

  if (!tx) {
    return {
      checked: false,
      valid: false,
      signature,
      payerWallet,
      expectedAmount: expectedAmount.toString(),
      mint,
      reason: 'transaction_not_found',
    };
  }

  if (tx.meta?.err != null) {
    return {
      checked: true,
      valid: false,
      signature,
      payerWallet,
      expectedAmount: expectedAmount.toString(),
      mint,
      reason: 'transaction_failed',
    };
  }

  const accountKeys = tx.transaction?.message?.accountKeys || [];
  const payerIsSigner = accountKeys.some((k) => accountPubkey(k) === payerWallet && isSigner(k));

  const payee = String(input.payee || '').trim();
  if (!isSolanaBase58Pubkey(payee)) {
    return {
      checked: false,
      valid: false,
      signature,
      payerWallet,
      expectedAmount: expectedAmount.toString(),
      mint,
      reason: 'no_payee',
    };
  }
  const credited = inferUsdcInflowFromBalances(tx, payee, mint);
  const payeeShort = () => ({
    checked: true,
    valid: false,
    signature,
    payerWallet,
    expectedAmount: expectedAmount.toString(),
    mint,
    reason: `payee_mismatch: USDC credited to ${payee} is ${credited}, expected ${expectedAmount}`,
  });

  const transfers = extractUsdcTransfersFromTx(tx, mint);
  const authorityMatch = transfers.find((t) => t.authority === payerWallet && t.amount >= expectedAmount);

  if (authorityMatch) {
    if (credited < expectedAmount) return payeeShort();
    return {
      checked: true,
      valid: true,
      signature,
      payerWallet,
      expectedAmount: expectedAmount.toString(),
      transferredAmount: authorityMatch.amount.toString(),
      mint,
    };
  }

  // x402 exact-svm: payer may co-sign while authority is their ATA owner — accept signer + balance delta.
  const outflow = inferUsdcOutflowFromBalances(tx, payerWallet, mint);
  if (payerIsSigner && outflow >= expectedAmount) {
    if (credited < expectedAmount) return payeeShort();
    return {
      checked: true,
      valid: true,
      signature,
      payerWallet,
      expectedAmount: expectedAmount.toString(),
      transferredAmount: outflow.toString(),
      mint,
      reason: undefined,
    };
  }

  const anyTransfer = transfers.find((t) => t.amount >= expectedAmount);
  return {
    checked: true,
    valid: false,
    signature,
    payerWallet,
    expectedAmount: expectedAmount.toString(),
    transferredAmount: anyTransfer?.amount.toString(),
    mint,
    reason: anyTransfer
      ? `payer_mismatch: authority ${anyTransfer.authority} !== ${payerWallet}`
      : `no_usdc_transfer_of_${expectedAmount.toString()}_from_${payerWallet}`,
  };
}
