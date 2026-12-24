/**
 * On-chain USDC verification for foreign Solana x402 ingest.
 *
 * Single-transfer signatures without instruction indices stay on the
 * existing "exactly one matching transfer" path. Batched signatures name
 * the outer instruction (and optional inner instruction). Owner is taken
 * from this transaction's pre/post token balances. Same-tx SetAuthority,
 * unparsed Token programs, and owner disagreement spoof the account.
 * The fee payer is accountKeys[0] and is never treated as the USDC payer.
 */

import config from './config.js';

export const SOLANA_MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOLANA_DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SOLANA_PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const USDC_BY_NETWORK = {
  solana: SOLANA_MAINNET_USDC,
  'solana-mainnet': SOLANA_MAINNET_USDC,
  'solana-devnet': SOLANA_DEVNET_USDC,
};

export function solanaUsdcMint(network) {
  const n = String(network || 'solana').toLowerCase();
  if (n.startsWith('solana:') && n.includes('etwtrab')) return SOLANA_DEVNET_USDC;
  return USDC_BY_NETWORK[n] || SOLANA_MAINNET_USDC;
}

export function isSafeIndex(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSolanaPubkey(value) {
  return typeof value === 'string' && SOLANA_PUBKEY.test(value);
}

function parseTokenAmount(value) {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function accountPubkey(key) {
  if (typeof key === 'string' && key.length > 0) return key;
  if (key && typeof key === 'object' && typeof key.pubkey === 'string' && key.pubkey.length > 0) {
    return key.pubkey;
  }
  return null;
}

function loadedKeys(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (typeof item === 'string' ? item : ''));
}

export function solanaAccountKeys(tx) {
  const raw = tx?.transaction?.message?.accountKeys;
  const keys = Array.isArray(raw) ? raw.map((key) => accountPubkey(key) || '') : [];
  const loaded = tx?.meta?.loadedAddresses;
  keys.push(...loadedKeys(loaded?.writable), ...loadedKeys(loaded?.readonly));
  return keys;
}

export function solanaFeePayer(tx) {
  const keys = solanaAccountKeys(tx);
  return keys[0] || null;
}

function isTokenProgram(ix) {
  if (!ix || typeof ix !== 'object') return false;
  const program = typeof ix.program === 'string' ? ix.program : '';
  const programId = typeof ix.programId === 'string' ? ix.programId : '';
  if (programId) {
    return programId === SPL_TOKEN_PROGRAM_ID || programId === SPL_TOKEN_2022_PROGRAM_ID;
  }
  return program === 'spl-token' || program === 'spl-token-2022';
}

function parsedInfo(ix) {
  const parsed = ix?.parsed;
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.type !== 'string') return null;
  const info = parsed.info && typeof parsed.info === 'object' ? parsed.info : {};
  return { type: parsed.type, info };
}

function tokenRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => row != null && typeof row === 'object');
}

function rowIndex(row) {
  return typeof row.accountIndex === 'number' && Number.isInteger(row.accountIndex) && row.accountIndex >= 0
    ? row.accountIndex
    : null;
}

function findBalance(rows, accountIndex, mint) {
  return rows.find((row) => rowIndex(row) === accountIndex && row.mint === mint);
}

function ownersForAccount(rows, accountIndex) {
  return rows
    .filter((row) => rowIndex(row) === accountIndex && typeof row.owner === 'string')
    .map((row) => String(row.owner));
}

function markInstructionAccounts(ix, keys, spoofed) {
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

function allInstructions(tx) {
  const top = Array.isArray(tx?.transaction?.message?.instructions)
    ? tx.transaction.message.instructions
    : [];
  const innerGroups = Array.isArray(tx?.meta?.innerInstructions) ? tx.meta.innerInstructions : [];
  const inner = innerGroups.flatMap((group) => (Array.isArray(group?.instructions) ? group.instructions : []));
  return [...top, ...inner];
}

/**
 * Token accounts whose owner is not a stable fact of this transaction.
 */
export function spoofedTokenAccounts(tx, keys) {
  const spoofed = new Set();
  const pre = tokenRows(tx?.meta?.preTokenBalances);
  const post = tokenRows(tx?.meta?.postTokenBalances);
  const indexes = new Set();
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
      markInstructionAccounts(ix, keys, spoofed);
      continue;
    }
    if (parsed.type !== 'setAuthority') continue;
    const account = parsed.info.account;
    if (typeof account === 'string' && account.length > 0) spoofed.add(account);
  }
  return spoofed;
}

function instructionAmount(info) {
  const tokenAmount = info?.tokenAmount;
  if (tokenAmount && typeof tokenAmount === 'object' && 'amount' in tokenAmount) {
    return parseTokenAmount(tokenAmount.amount);
  }
  return parseTokenAmount(info?.amount);
}

function resolveOwner(account, keys, pre, post, mint) {
  const index = keys.indexOf(account);
  if (index < 0) return null;
  const preOwner = findBalance(pre, index, mint)?.owner;
  if (isSolanaPubkey(preOwner)) return preOwner;
  const postOwner = findBalance(post, index, mint)?.owner;
  if (isSolanaPubkey(postOwner)) return postOwner;
  return null;
}

function targetedInstruction(tx, instructionIndex, innerInstructionIndex) {
  const top = Array.isArray(tx?.transaction?.message?.instructions)
    ? tx.transaction.message.instructions
    : [];
  if (instructionIndex >= top.length) return { ok: false, reason: 'instruction_index_out_of_range' };
  if (innerInstructionIndex == null) {
    return { ok: true, ix: top[instructionIndex] };
  }
  const groups = Array.isArray(tx?.meta?.innerInstructions) ? tx.meta.innerInstructions : [];
  const group = groups.find((entry) => entry && entry.index === instructionIndex);
  const inner = Array.isArray(group?.instructions) ? group.instructions : [];
  if (innerInstructionIndex >= inner.length) {
    return { ok: false, reason: 'inner_instruction_index_out_of_range' };
  }
  return { ok: true, ix: inner[innerInstructionIndex] };
}

function transferMatch(ix, {
  keys, pre, post, mint, payer, payTo, amount, spoofed, requireNetDelta = true,
}) {
  if (!isTokenProgram(ix)) return null;
  const parsed = parsedInfo(ix);
  if (!parsed) return null;
  if (parsed.type !== 'transfer' && parsed.type !== 'transferChecked') return null;
  const info = parsed.info;
  const source = typeof info.source === 'string' ? info.source : '';
  const destination = typeof info.destination === 'string' ? info.destination : '';
  if (!source || !destination) return null;
  if (spoofed.has(source) || spoofed.has(destination)) return { spoofed: true };

  if (parsed.type === 'transferChecked') {
    if (info.mint !== mint) return null;
  } else {
    const sourceIndex = keys.indexOf(source);
    const destIndex = keys.indexOf(destination);
    if (sourceIndex < 0 || destIndex < 0) return null;
    const sourceMint = findBalance(pre, sourceIndex, mint) || findBalance(post, sourceIndex, mint);
    const destMint = findBalance(pre, destIndex, mint) || findBalance(post, destIndex, mint);
    if (!sourceMint || !destMint) return null;
  }

  const destIndex = keys.indexOf(destination);
  if (destIndex < 0) return null;
  const destPost = findBalance(post, destIndex, mint);
  const destOwner = destPost?.owner || resolveOwner(destination, keys, pre, post, mint);
  const destIsPayee = destOwner === payTo || destination === payTo;
  if (!destIsPayee) return null;
  const destPre = findBalance(pre, destIndex, mint);
  if (destPre && destPre.owner && destPre.owner !== destOwner && destPre.owner !== payTo) return null;

  const sourceOwner = resolveOwner(source, keys, pre, post, mint);
  const payerOk = !payer || sourceOwner === payer || source === payer;
  if (!payerOk) return null;

  const moved = instructionAmount(info);
  if (moved == null) return null;
  if (amount != null && moved < amount) return { underpaid: true, amount: moved, source, destination, sourceOwner, destOwner };

  const preAmt = parseTokenAmount(destPre?.uiTokenAmount?.amount) ?? 0n;
  const postAmt = parseTokenAmount(destPost?.uiTokenAmount?.amount);
  if (postAmt == null) return null;
  // Bare lookups still require the payee's whole-tx credit. An indexed lookup
  // already matched one successful instruction, so a later debit in the same
  // signature must not hide that credit.
  if (requireNetDelta && postAmt - preAmt < moved) return null;

  return {
    source,
    destination,
    sourceOwner,
    destOwner,
    amount: moved,
  };
}

/**
 * Confirm one foreign Solana USDC transfer.
 * @returns {{ valid: boolean, reason?: string, payer?: string, payTo?: string, verifiedAmount?: string, feePayer?: string|null, instructionIndex?: number|null, innerInstructionIndex?: number|null }}
 */
export function confirmForeignSolanaTransfer(tx, {
  signature,
  payer,
  payTo,
  amount,
  network,
  instructionIndex = null,
  innerInstructionIndex = null,
  authNonce = null,
} = {}) {
  if (authNonce != null && authNonce !== '') {
    return { valid: false, reason: 'auth_nonce_not_solana' };
  }
  if (!tx || typeof tx !== 'object') return { valid: false, reason: 'transaction not found on-chain' };
  if (tx.meta == null || typeof tx.meta !== 'object') return { valid: false, reason: 'transaction not found on-chain' };
  if (tx.meta.err != null) return { valid: false, reason: 'transaction reverted' };
  const signatures = tx.transaction?.signatures;
  if (!Array.isArray(signatures) || typeof signatures[0] !== 'string' || signatures[0].length === 0) {
    return { valid: false, reason: 'transaction not found on-chain' };
  }
  if (signature && signatures[0] !== signature) return { valid: false, reason: 'signature_mismatch' };

  const mint = solanaUsdcMint(network);
  const keys = solanaAccountKeys(tx);
  if (keys.length === 0) return { valid: false, reason: 'transaction not found on-chain' };
  const feePayer = keys[0] || null;
  const pre = tokenRows(tx.meta.preTokenBalances);
  const post = tokenRows(tx.meta.postTokenBalances);
  const spoofed = spoofedTokenAccounts(tx, keys);

  let expected = null;
  if (amount != null && amount !== '') {
    try { expected = BigInt(String(amount)); } catch { return { valid: false, reason: 'invalid_amount' }; }
  }

  const want = {
    keys, pre, post, mint, payer, payTo, amount: expected, spoofed,
  };

  if (instructionIndex != null) {
    if (!isSafeIndex(instructionIndex)) return { valid: false, reason: 'malformed_instruction_index' };
    if (innerInstructionIndex != null && !isSafeIndex(innerInstructionIndex)) {
      return { valid: false, reason: 'malformed_inner_instruction_index' };
    }
    const targeted = targetedInstruction(tx, instructionIndex, innerInstructionIndex);
    if (!targeted.ok) return { valid: false, reason: targeted.reason };
    const matched = transferMatch(targeted.ix, { ...want, requireNetDelta: false });
    if (matched?.spoofed) return { valid: false, reason: 'spoofed_token_account' };
    if (!matched) return { valid: false, reason: 'no_matching_transfer' };
    if (matched.underpaid) return { valid: false, reason: 'underpaid' };
    return {
      valid: true,
      payer: matched.sourceOwner || payer,
      payTo: matched.destOwner || payTo,
      verifiedAmount: matched.amount.toString(),
      feePayer,
      instructionIndex,
      innerInstructionIndex: innerInstructionIndex ?? null,
    };
  }

  if (innerInstructionIndex != null) {
    return { valid: false, reason: 'inner_instruction_index_requires_instruction_index' };
  }

  const matches = [];
  for (const ix of allInstructions(tx)) {
    const matched = transferMatch(ix, want);
    if (!matched || matched.spoofed || matched.underpaid) continue;
    matches.push(matched);
  }
  if (matches.length !== 1) {
    return {
      valid: false,
      reason: matches.length === 0 ? 'no_matching_transfer' : 'ambiguous_transfers',
    };
  }
  return {
    valid: true,
    payer: matches[0].sourceOwner || payer,
    payTo: matches[0].destOwner || payTo,
    verifiedAmount: matches[0].amount.toString(),
    feePayer,
    instructionIndex: null,
    innerInstructionIndex: null,
  };
}

async function defaultSolanaRpc(rpcUrl, signature, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [signature, {
        encoding: 'jsonParsed',
        maxSupportedTransactionVersion: 0,
        commitment: 'finalized',
      }],
    }),
  });
  if (!res.ok) throw new Error('failed to fetch solana transaction');
  const json = await res.json();
  if (json.error) throw new Error('failed to fetch solana transaction');
  return json.result;
}

/**
 * @param {{ rpcUrl?: string|null, rpcCall?: Function, fetchImpl?: Function }} [opts]
 * @returns {Function|null}
 */
export function buildSolanaForeignVerify({
  rpcUrl = null,
  rpcCall = null,
  fetchImpl = null,
} = {}) {
  const url = rpcUrl || config.x402?.solanaRpcUrl || process.env.SOLANA_RPC_URL || null;
  if (!url && typeof rpcCall !== 'function') return null;

  return async function verifySolanaForeignTransfer({
    paymentRef,
    payer,
    amount,
    payTo,
    network,
    instructionIndex = null,
    innerInstructionIndex = null,
    authNonce = null,
  }) {
    const raw = String(paymentRef || '');
    const signature = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
    if (!signature) return { valid: false, reason: 'paymentRef required' };
    if (!payer || !payTo || amount == null) {
      return { valid: false, reason: 'payer, payTo, and amount are required' };
    }
    if (authNonce != null && authNonce !== '') {
      return { valid: false, reason: 'auth_nonce_not_solana' };
    }
    let tx;
    try {
      tx = typeof rpcCall === 'function'
        ? await rpcCall(signature)
        : await defaultSolanaRpc(url, signature, fetchImpl || globalThis.fetch);
    } catch {
      throw new Error('failed to fetch solana transaction');
    }
    const confirmed = confirmForeignSolanaTransfer(tx, {
      signature,
      payer,
      payTo,
      amount,
      network,
      instructionIndex,
      innerInstructionIndex,
    });
    if (!confirmed.valid) return confirmed;
    return {
      ...confirmed,
      txHash: signature,
    };
  };
}
