/**
 * Offline unsettled-row closure evaluator (`chit402.unsettled_closure.v1`).
 *
 * Pure functions only: no file I/O, no RPC, no routes. Callers supply already
 * finalized chain reads. Classification never infers `close_method`.
 *
 * Feature flag `CHIT_UNSETTLED_CLOSURE_ENABLED` is default-OFF (on only for
 * `"true"` or `"1"` after trim). This module does not read the flag itself
 * except through `unsettledClosureEnabled`.
 */

export const SCHEMA_ID = 'chit402.unsettled_closure.v1';

export const CLOSURE_STATES = Object.freeze([
  'settled',
  'expired_unsettled',
  'cancelled',
  'open',
  'could_not_be_checked',
]);

export const TERMINAL_CLOSURE_STATES = Object.freeze([
  'settled',
  'expired_unsettled',
  'cancelled',
]);

export const CLOSE_METHODS = Object.freeze([
  'eip3009',
  'permit2_signature_transfer',
  'solana_recent_blockhash',
  'solana_durable_nonce',
]);

const STATE_SET = new Set(CLOSURE_STATES);
const TERMINAL_SET = new Set(TERMINAL_CLOSURE_STATES);
const METHOD_SET = new Set(CLOSE_METHODS);

const AUTH_NONCE_RE = /^0x[0-9a-f]{64}$/;
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const PERMIT2_NONCE_RE = /^(0|[1-9][0-9]*)$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const UINT256_MAX = (1n << 256n) - 1n;
const BOOK_STRIP_KEYS = new Set([
  'payer',
  'payer_wallet',
  'owner',
  'from',
  'authorizer',
  'session',
  'session_id',
]);

const EIP3009_BOUNDARY = 'finalized_block_timestamp >= validBefore';
const PERMIT2_BOUNDARY = 'finalized_block_timestamp > deadline';
const SOLANA_HASH_BOUNDARY = 'finalized_block_height > lastValidBlockHeight || !isBlockhashValid';
const SOLANA_NONCE_BOUNDARY = 'nonce_account_value == signed_nonce';

/**
 * Default-OFF. On only when the trimmed env value is exactly `"true"` or `"1"`.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export { unsettledClosureEnabled } from './x402-flags.js';

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function asBigInt(value) {
  if (typeof value === 'bigint') return value < 0n ? null : value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    try {
      const n = BigInt(value.trim());
      return n < 0n ? null : n;
    } catch {
      return null;
    }
  }
  return null;
}

function asBool(value) {
  if (value === true || value === false) return value;
  return null;
}

function lowerHex(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function isEvmAddress(value) {
  return typeof value === 'string' && EVM_ADDRESS_RE.test(value);
}

function sameEvmAddress(a, b) {
  return isEvmAddress(a) && isEvmAddress(b) && lowerHex(a) === lowerHex(b);
}

function canonicalAuthNonce(nonce) {
  return typeof nonce === 'string' && AUTH_NONCE_RE.test(nonce) ? nonce : null;
}

function canonicalPermit2Nonce(nonce) {
  if (typeof nonce !== 'string' || !PERMIT2_NONCE_RE.test(nonce)) return null;
  try {
    const n = BigInt(nonce);
    if (n < 0n || n > UINT256_MAX) return null;
    return nonce;
  } catch {
    return null;
  }
}

function pick(obj, keys) {
  if (!isPlainObject(obj)) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function authorizationOf(input) {
  return isPlainObject(input?.authorization) ? input.authorization : {};
}

function domainOf(input, which) {
  const key = which === 'signed' ? 'signed_domain' : 'read_domain';
  if (isPlainObject(input?.[key])) return input[key];
  if (which === 'signed' && isPlainObject(input?.domain)) return input.domain;
  return null;
}

function closedFor(state) {
  return TERMINAL_SET.has(state);
}

function result(fields) {
  const state = fields.state;
  return {
    schema: SCHEMA_ID,
    close_method: fields.close_method ?? null,
    state,
    closed: fields.closed ?? closedFor(state),
    expiry_applies: fields.expiry_applies ?? null,
    boundary: fields.boundary ?? null,
    reason: fields.reason ?? null,
    consuming_evidence: fields.consuming_evidence ?? null,
    ...(fields.nonce_account_value !== undefined
      ? { nonce_account_value: fields.nonce_account_value }
      : {}),
  };
}

function unchecked(closeMethod, reason, extra = {}) {
  return result({
    close_method: closeMethod ?? null,
    state: 'could_not_be_checked',
    closed: false,
    expiry_applies: extra.expiry_applies ?? null,
    boundary: extra.boundary ?? null,
    reason,
    consuming_evidence: extra.consuming_evidence ?? null,
    nonce_account_value: extra.nonce_account_value,
  });
}

function evmDomainMismatch(signed, read, { requireToken }) {
  if (!isPlainObject(signed) || !isPlainObject(read)) return true;
  if (!isEvmAddress(signed.verifying_contract) || !isEvmAddress(read.verifying_contract)) return true;
  if (lowerHex(signed.verifying_contract) !== lowerHex(read.verifying_contract)) return true;
  const signedChain = asBigInt(signed.chain_id);
  const readChain = asBigInt(read.chain_id);
  if (signedChain == null || readChain == null || signedChain !== readChain) return true;
  if (requireToken) {
    if (!isEvmAddress(signed.token_contract) || !isEvmAddress(read.token_contract)) return true;
    if (lowerHex(signed.token_contract) !== lowerHex(read.token_contract)) return true;
  } else if (signed.token_contract != null || read.token_contract != null) {
    if (!isEvmAddress(signed.token_contract) || !isEvmAddress(read.token_contract)) return true;
    if (lowerHex(signed.token_contract) !== lowerHex(read.token_contract)) return true;
  }
  return false;
}

function solanaDomainMismatch(signed, read) {
  if (!isPlainObject(signed) || !isPlainObject(read)) return true;
  if (typeof signed.program_id !== 'string' || signed.program_id === '') return true;
  if (typeof read.program_id !== 'string' || read.program_id === '') return true;
  if (typeof signed.cluster !== 'string' || signed.cluster === '') return true;
  if (typeof read.cluster !== 'string' || read.cluster === '') return true;
  return signed.program_id !== read.program_id || signed.cluster !== read.cluster;
}

function applyGuards(input, closeMethod) {
  const evm = closeMethod === 'eip3009' || closeMethod === 'permit2_signature_transfer';
  const signed = domainOf(input, 'signed');
  const read = domainOf(input, 'read');
  const mismatch = evm
    ? evmDomainMismatch(signed, read, { requireToken: closeMethod === 'permit2_signature_transfer' })
    : solanaDomainMismatch(signed, read);
  if (mismatch) return unchecked(closeMethod, 'domain_mismatch');

  if (input?.range_complete !== true) return unchecked(closeMethod, 'range_incomplete');

  const readFromRaw = pick(input, evm
    ? ['read_from_block', 'readFromBlock']
    : ['read_from_slot', 'readFromSlot', 'read_from_block', 'readFromBlock']);
  const earliestRaw = pick(input, [
    'earliest_required_block',
    'earliestRequiredBlock',
    'signing_block',
    'signingBlock',
    'valid_after_block',
    'validAfterBlock',
    'earliest_required_slot',
    'signing_slot',
  ]);
  const readFrom = asBigInt(readFromRaw);
  const earliest = asBigInt(earliestRaw);
  if (readFromRaw !== undefined || earliestRaw !== undefined) {
    if (readFromRaw !== undefined && readFrom == null) {
      return unchecked(closeMethod, 'range_incomplete');
    }
    if (earliestRaw !== undefined && earliest == null) {
      return unchecked(closeMethod, 'range_incomplete');
    }
  }
  if (readFrom != null && earliest != null && readFrom > earliest) {
    return unchecked(closeMethod, 'range_starts_after_signing');
  }

  const hashMatches = pick(input, ['finalized_block_hash_matches', 'finalizedBlockHashMatches']);
  if (input?.finality_established === false || input?.finalized === false) {
    return unchecked(closeMethod, 'finality_not_established');
  }
  if (input?.finality === false) {
    return unchecked(closeMethod, 'finality_not_established');
  }
  if (typeof input?.finality === 'string' && input.finality !== 'finalized') {
    return unchecked(closeMethod, 'finality_not_established');
  }
  const finality = pick(input, ['finality', 'finality_established', 'finalized']);
  const established = hashMatches === true
    || finality === true
    || finality === 'finalized'
    || input?.finality_established === true;
  if (hashMatches === false || !established) {
    return unchecked(closeMethod, 'finality_not_established');
  }
  return null;
}

function eip3009Boundary(validBefore) {
  return {
    field: 'validBefore',
    comparison: EIP3009_BOUNDARY,
    value: String(validBefore),
  };
}

function permit2Boundary(deadline) {
  return {
    field: 'deadline',
    comparison: PERMIT2_BOUNDARY,
    value: String(deadline),
  };
}

function recentHashBoundary(lastValid) {
  return {
    field: 'lastValidBlockHeight',
    comparison: SOLANA_HASH_BOUNDARY,
    value: String(lastValid),
  };
}

function durableNonceBoundary(signedNonce) {
  return {
    field: 'nonce_account_value',
    comparison: SOLANA_NONCE_BOUNDARY,
    value: String(signedNonce),
  };
}

function matchingTransferPresent(input) {
  const transfer = pick(input, ['matching_transfer', 'matchingTransfer']);
  if (transfer === true) return true;
  if (!isPlainObject(transfer)) return false;
  if (transfer.success === false || transfer.matched === false) return false;
  return true;
}

function cancelLogOf(input) {
  const log = pick(input, ['authorization_canceled_log', 'authorizationCanceledLog']);
  if (log === true) return {};
  if (!isPlainObject(log)) return null;
  return log;
}

function classifyEip3009(input) {
  const auth = authorizationOf(input);
  if (auth.permit2_nonce != null || input?.permit2_nonce != null) {
    return unchecked('eip3009', 'eip3009_must_not_have_permit2_nonce', { expiry_applies: true });
  }
  const nonce = auth.auth_nonce ?? input?.auth_nonce;
  if (!canonicalAuthNonce(nonce)) {
    return unchecked('eip3009', 'invalid_auth_nonce', { expiry_applies: true });
  }

  const validBefore = asBigInt(pick(auth, ['valid_before', 'validBefore'])
    ?? pick(input, ['valid_before', 'validBefore']));
  const ts = asBigInt(pick(input, ['finalized_block_timestamp', 'finalizedBlockTimestamp']));
  if (validBefore == null || ts == null) {
    return unchecked('eip3009', 'missing_expiry_fields', { expiry_applies: true });
  }

  const boundary = eip3009Boundary(validBefore);
  const expired = ts >= validBefore;
  const authState = asBool(pick(input, ['authorizationState', 'authorization_state']));
  const transfer = matchingTransferPresent(input);
  const cancelLog = cancelLogOf(input);
  const cancelTs = cancelLog
    ? asBigInt(pick(cancelLog, ['timestamp', 'block_timestamp', 'blockTimestamp']))
    : null;
  const cancelPriorToExpiry = cancelLog != null && (cancelTs != null ? cancelTs < validBefore : !expired);
  const cancelTimeUnknown = cancelLog != null && cancelTs == null;

  if (transfer) {
    return result({
      close_method: 'eip3009',
      state: 'settled',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  if (cancelPriorToExpiry) {
    return result({
      close_method: 'eip3009',
      state: 'cancelled',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  if (expired) {
    if (authState !== true && authState !== false) {
      return unchecked('eip3009', 'authorization_state_unreadable', {
        expiry_applies: true,
        boundary,
      });
    }
    if (authState === true && cancelTimeUnknown) {
      return unchecked('eip3009', 'authorization_canceled_timestamp_unreadable', {
        expiry_applies: true,
        boundary,
      });
    }
    if (authState === true && cancelLog == null) {
      return result({
        close_method: 'eip3009',
        state: 'could_not_be_checked',
        closed: false,
        expiry_applies: true,
        boundary,
        reason: 'eip3009_state_used_without_evidence',
      });
    }
    return result({
      close_method: 'eip3009',
      state: 'expired_unsettled',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  if (authState === true) {
    return result({
      close_method: 'eip3009',
      state: 'could_not_be_checked',
      closed: false,
      expiry_applies: true,
      boundary,
      reason: 'eip3009_state_used_without_evidence',
    });
  }
  if (authState === false) {
    return result({
      close_method: 'eip3009',
      state: 'open',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  return unchecked('eip3009', 'authorization_state_unreadable', {
    expiry_applies: true,
    boundary,
  });
}

function permit2TransferFieldsComplete(transfer, input) {
  if (!isPlainObject(transfer)) return false;
  const auth = authorizationOf(input);
  const token = transfer.token_contract ?? transfer.token;
  const recipient = transfer.to;
  const value = asBigInt(transfer.value ?? transfer.amount_atomic ?? transfer.amount);
  const payer = auth.payer ?? auth.from ?? input?.payer;
  const fromKnown = transfer.from_owner === true
    || transfer.from_owner === false
    || transfer.from != null;
  return isEvmAddress(token)
    && isEvmAddress(recipient)
    && value != null
    && fromKnown
    && (transfer.from_owner === true || payer != null);
}

function permit2ExpectedRecipient(input) {
  const auth = authorizationOf(input);
  return auth.expected_recipient ?? auth.recipient ?? auth.to
    ?? input?.expected_recipient ?? input?.recipient;
}

function permit2ExpectedAmount(input) {
  const auth = authorizationOf(input);
  return asBigInt(auth.amount_atomic ?? auth.amount ?? auth.value ?? input?.amount_atomic);
}

function permit2MatchContextComplete(input) {
  const signed = domainOf(input, 'signed') || {};
  const auth = authorizationOf(input);
  const token = signed.token_contract
    ?? pick(input, ['token_contract'])
    ?? auth.token_contract;
  const need = permit2ExpectedAmount(input);
  return isEvmAddress(token)
    && isEvmAddress(permit2ExpectedRecipient(input))
    && need != null
    && need >= 0n;
}

function transferMatchesPermit2(transfer, input) {
  if (!permit2TransferFieldsComplete(transfer, input) || !permit2MatchContextComplete(input)) {
    return false;
  }
  const auth = authorizationOf(input);
  const signed = domainOf(input, 'signed') || {};
  const token = signed.token_contract
    ?? pick(input, ['token_contract'])
    ?? auth.token_contract;
  if (!sameEvmAddress(transfer.token_contract ?? transfer.token, token)) return false;

  const payer = auth.payer ?? auth.from ?? input?.payer;
  const fromOwner = transfer.from_owner === true
    || (payer != null && sameEvmAddress(transfer.from, payer));
  if (!fromOwner) return false;

  if (!sameEvmAddress(transfer.to, permit2ExpectedRecipient(input))) return false;

  const value = asBigInt(transfer.value ?? transfer.amount_atomic ?? transfer.amount);
  const need = permit2ExpectedAmount(input);
  if (value == null || need == null || value < 0n || need < 0n || value < need) return false;
  return true;
}

function invalidationLogOf(input) {
  const log = pick(input, [
    'unordered_nonce_invalidation_log',
    'unorderedNonceInvalidationLog',
  ]);
  if (!isPlainObject(log)) return null;
  if (typeof log.tx_hash !== 'string' || !TX_HASH_RE.test(log.tx_hash)) return null;
  if (!Number.isSafeInteger(log.log_index) || log.log_index < 0) return null;
  if (!isEvmAddress(log.owner)) return null;
  const auth = authorizationOf(input);
  const payer = auth.payer ?? input?.payer;
  if (payer != null && !sameEvmAddress(log.owner, payer)) return null;
  const nonce = asBigInt(auth.permit2_nonce ?? input?.permit2_nonce);
  const word = asBigInt(log.word_pos);
  const mask = asBigInt(log.mask);
  if (nonce == null || word == null || mask == null || mask === 0n) return null;
  if (word !== (nonce >> 8n)) return null;
  const bit = nonce & 255n;
  if (((mask >> bit) & 1n) !== 1n) return null;
  return log;
}

function consumingTxFailed(tx) {
  if (tx.success === false || tx.reverted === true) return true;
  const status = tx.status ?? tx.receipt_status;
  if (status === 0 || status === '0' || status === '0x0' || status === false) return true;
  return false;
}

function consumingTxOf(input) {
  const tx = pick(input, ['consuming_tx', 'consumingTx']);
  if (!isPlainObject(tx) || typeof tx.tx_hash !== 'string' || tx.tx_hash === '') return null;
  if (!Array.isArray(tx.transfers)) return null;
  if (consumingTxFailed(tx)) return null;
  return tx;
}

function classifyPermit2(input) {
  const auth = authorizationOf(input);
  if (auth.auth_nonce != null || input?.auth_nonce != null) {
    return unchecked('permit2_signature_transfer', 'permit2_must_not_have_auth_nonce', {
      expiry_applies: true,
    });
  }
  const nonce = auth.permit2_nonce ?? input?.permit2_nonce;
  if (!canonicalPermit2Nonce(nonce)) {
    return unchecked('permit2_signature_transfer', 'invalid_permit2_nonce', { expiry_applies: true });
  }
  const signed = domainOf(input, 'signed');
  if (!isEvmAddress(signed?.token_contract)) {
    return unchecked('permit2_signature_transfer', 'missing_token_contract', { expiry_applies: true });
  }

  const deadline = asBigInt(pick(auth, ['deadline']) ?? pick(input, ['deadline']));
  const ts = asBigInt(pick(input, ['finalized_block_timestamp', 'finalizedBlockTimestamp']));
  if (deadline == null || ts == null) {
    return unchecked('permit2_signature_transfer', 'missing_expiry_fields', { expiry_applies: true });
  }
  const boundary = permit2Boundary(deadline);
  const nonceBit = asBigInt(pick(input, ['nonce_bit', 'nonceBit']));

  if (nonceBit === 1n) {
    const invalidation = invalidationLogOf(input);
    if (invalidation) {
      return result({
        close_method: 'permit2_signature_transfer',
        state: 'cancelled',
        expiry_applies: true,
        boundary,
        reason: 'permit2_nonce_invalidated',
        consuming_evidence: {
          kind: 'unordered_nonce_invalidation',
          tx_hash: invalidation.tx_hash,
          log_index: invalidation.log_index,
          owner: invalidation.owner,
          word_pos: invalidation.word_pos,
          mask: invalidation.mask,
        },
      });
    }
    const consuming = consumingTxOf(input);
    if (consuming) {
      const matched = consuming.transfers.some((transfer) => transferMatchesPermit2(transfer, input));
      if (matched) {
        return result({
          close_method: 'permit2_signature_transfer',
          state: 'settled',
          expiry_applies: true,
          boundary,
          reason: null,
          consuming_evidence: { kind: 'consuming_tx', tx_hash: consuming.tx_hash },
        });
      }
      const demonstratedMismatch = permit2MatchContextComplete(input)
        && consuming.transfers.length > 0
        && consuming.transfers.every((transfer) => permit2TransferFieldsComplete(transfer, input));
      if (!demonstratedMismatch) {
        return result({
          close_method: 'permit2_signature_transfer',
          state: 'could_not_be_checked',
          closed: false,
          expiry_applies: true,
          boundary,
          reason: 'permit2_consuming_tx_not_found',
          consuming_evidence: null,
        });
      }
      return result({
        close_method: 'permit2_signature_transfer',
        state: 'cancelled',
        expiry_applies: true,
        boundary,
        reason: 'permit2_nonce_consumed_by_other_transfer',
        consuming_evidence: { kind: 'consuming_tx', tx_hash: consuming.tx_hash },
      });
    }
    return result({
      close_method: 'permit2_signature_transfer',
      state: 'could_not_be_checked',
      closed: false,
      expiry_applies: true,
      boundary,
      reason: 'permit2_consuming_tx_not_found',
      consuming_evidence: null,
    });
  }

  if (nonceBit !== 0n) {
    return unchecked('permit2_signature_transfer', 'nonce_bit_unreadable', {
      expiry_applies: true,
      boundary,
    });
  }

  if (matchingTransferPresent(input)) {
    return unchecked('permit2_signature_transfer', 'permit2_contradictory_transfer_with_unset_bit', {
      expiry_applies: true,
      boundary,
    });
  }
  if (ts > deadline) {
    return result({
      close_method: 'permit2_signature_transfer',
      state: 'expired_unsettled',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  return result({
    close_method: 'permit2_signature_transfer',
    state: 'open',
    expiry_applies: true,
    boundary,
    reason: null,
  });
}

function classifyRecentBlockhash(input) {
  const auth = authorizationOf(input);
  if (auth.auth_nonce != null || auth.permit2_nonce != null
    || input?.auth_nonce != null || input?.permit2_nonce != null) {
    return unchecked('solana_recent_blockhash', 'solana_must_not_have_evm_nonce', {
      expiry_applies: true,
    });
  }
  const lastValid = asBigInt(pick(input, [
    'last_valid_block_height',
    'lastValidBlockHeight',
  ]) ?? pick(auth, ['last_valid_block_height', 'lastValidBlockHeight']));
  const height = asBigInt(pick(input, ['finalized_block_height', 'finalizedBlockHeight']));
  const hashValid = asBool(pick(input, ['blockhash_valid', 'blockhashValid', 'isBlockhashValid']));
  if (lastValid == null) {
    return unchecked('solana_recent_blockhash', 'missing_last_valid_block_height', {
      expiry_applies: true,
    });
  }
  const boundary = recentHashBoundary(lastValid);

  if (matchingTransferPresent(input)) {
    return result({
      close_method: 'solana_recent_blockhash',
      state: 'settled',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  if (hashValid === false || (height != null && height > lastValid)) {
    return result({
      close_method: 'solana_recent_blockhash',
      state: 'expired_unsettled',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  if (hashValid === true && height != null && height <= lastValid) {
    return result({
      close_method: 'solana_recent_blockhash',
      state: 'open',
      expiry_applies: true,
      boundary,
      reason: null,
    });
  }
  return unchecked('solana_recent_blockhash', 'blockhash_status_unreadable', {
    expiry_applies: true,
    boundary,
  });
}

function classifyDurableNonce(input) {
  const auth = authorizationOf(input);
  if (auth.auth_nonce != null || auth.permit2_nonce != null
    || input?.auth_nonce != null || input?.permit2_nonce != null) {
    return unchecked('solana_durable_nonce', 'solana_must_not_have_evm_nonce', {
      expiry_applies: false,
    });
  }
  const signedNonce = pick(input, ['signed_nonce', 'signedNonce'])
    ?? pick(auth, ['signed_nonce', 'signedNonce', 'nonce']);
  const nonceValue = pick(input, [
    'nonce_account_value_at_finalized',
    'nonce_account_value',
    'nonceAccountValue',
  ]);
  const boundary = signedNonce != null ? durableNonceBoundary(signedNonce) : null;
  if (signedNonce == null || signedNonce === '' || nonceValue == null || nonceValue === '') {
    return unchecked('solana_durable_nonce', 'durable_nonce_unreadable', {
      expiry_applies: false,
      boundary,
    });
  }
  if (String(nonceValue) === String(signedNonce)) {
    return result({
      close_method: 'solana_durable_nonce',
      state: 'open',
      expiry_applies: false,
      boundary,
      reason: null,
      nonce_account_value: String(nonceValue),
    });
  }
  if (matchingTransferPresent(input)) {
    return result({
      close_method: 'solana_durable_nonce',
      state: 'settled',
      expiry_applies: false,
      boundary,
      reason: null,
      nonce_account_value: String(nonceValue),
    });
  }
  return result({
    close_method: 'solana_durable_nonce',
    state: 'cancelled',
    expiry_applies: false,
    boundary,
    reason: 'durable_nonce_advanced_without_transfer',
    nonce_account_value: String(nonceValue),
  });
}

/**
 * Classify one unsettled authorization from finalized reads.
 * Domain, range, and finality guards run before method-specific classification.
 * @param {object} input
 */
export function evaluateUnsettledClosure(input) {
  const closeMethod = input?.close_method;
  if (!METHOD_SET.has(closeMethod)) {
    return unchecked(closeMethod ?? null, 'unknown_close_method');
  }
  const blocked = applyGuards(input, closeMethod);
  if (blocked) {
    if (closeMethod === 'solana_durable_nonce') blocked.expiry_applies = false;
    else if (blocked.expiry_applies == null) blocked.expiry_applies = true;
    return blocked;
  }
  if (closeMethod === 'eip3009') return classifyEip3009(input);
  if (closeMethod === 'permit2_signature_transfer') return classifyPermit2(input);
  if (closeMethod === 'solana_recent_blockhash') return classifyRecentBlockhash(input);
  return classifyDurableNonce(input);
}

function pushError(errors, message) {
  errors.push(message);
}

/**
 * Strict `chit402.unsettled_closure.v1` row validator.
 * @param {object} row
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
export function validateClosureRow(row) {
  const errors = [];
  if (!isPlainObject(row)) return { ok: false, errors: ['row_not_object'] };

  if (row.schema !== SCHEMA_ID) pushError(errors, 'schema_mismatch');
  if (typeof row.closure_id !== 'string' || row.closure_id.trim() === '') {
    pushError(errors, 'closure_id_required');
  }
  if (!METHOD_SET.has(row.close_method)) pushError(errors, 'unknown_close_method');
  if (!STATE_SET.has(row.state)) pushError(errors, 'unknown_state');

  if (row.close_method === 'solana_durable_nonce') {
    if (row.state === 'expired_unsettled') pushError(errors, 'durable_nonce_cannot_expire');
    if (row.expiry_applies !== false) pushError(errors, 'durable_nonce_expiry_applies_must_be_false');
  } else if (METHOD_SET.has(row.close_method) && row.expiry_applies !== true) {
    pushError(errors, 'expiry_applies_must_be_true');
  }

  if (typeof row.closed !== 'boolean') pushError(errors, 'closed_required');
  else if (STATE_SET.has(row.state) && row.closed !== closedFor(row.state)) {
    pushError(errors, 'closed_inconsistent_with_state');
  }

  if (!isPlainObject(row.boundary)
    || typeof row.boundary.field !== 'string'
    || typeof row.boundary.comparison !== 'string'
    || row.boundary.value == null) {
    pushError(errors, 'boundary_required');
  }

  if (!(row.reason === null || typeof row.reason === 'string')) {
    pushError(errors, 'reason_must_be_string_or_null');
  }

  const auth = isPlainObject(row.authorization) ? row.authorization : {};
  const authNonce = auth.auth_nonce ?? row.auth_nonce;
  const permit2Nonce = auth.permit2_nonce ?? row.permit2_nonce;

  if (row.close_method === 'eip3009') {
    if (!canonicalAuthNonce(authNonce)) pushError(errors, 'non_canonical_auth_nonce');
    if (permit2Nonce != null) pushError(errors, 'eip3009_must_not_have_permit2_nonce');
  } else if (row.close_method === 'permit2_signature_transfer') {
    if (authNonce != null) pushError(errors, 'permit2_must_not_have_auth_nonce');
    if (!canonicalPermit2Nonce(permit2Nonce)) pushError(errors, 'non_canonical_permit2_nonce');
    const token = row.domain?.token_contract
      ?? row.signed_domain?.token_contract
      ?? auth.token_contract;
    if (!isEvmAddress(token)) pushError(errors, 'permit2_token_contract_required');
    const nonceBit = asBigInt(row.nonce_bit);
    if (nonceBit === 1n && (row.state === 'settled' || row.state === 'cancelled')) {
      if (!isPlainObject(row.consuming_evidence) || typeof row.consuming_evidence.kind !== 'string') {
        pushError(errors, 'permit2_nonce_bit_requires_consuming_evidence');
      }
    }
  } else if (row.close_method === 'solana_recent_blockhash'
    || row.close_method === 'solana_durable_nonce') {
    if (authNonce != null) pushError(errors, 'solana_must_not_have_auth_nonce');
    if (permit2Nonce != null) pushError(errors, 'solana_must_not_have_permit2_nonce');
  }

  if (row.supersedes != null && (typeof row.supersedes !== 'string' || row.supersedes.trim() === '')) {
    pushError(errors, 'supersedes_must_be_non_empty_string');
  }
  if (typeof row.supersedes === 'string' && row.supersedes.trim() !== '') {
    if (typeof row.reason !== 'string' || row.reason.trim() === '') {
      pushError(errors, 'correction_reason_required');
    }
  }
  if (row.receipt_ref != null && (typeof row.receipt_ref !== 'string' || row.receipt_ref.trim() === '')) {
    pushError(errors, 'bad_receipt_ref');
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/**
 * Terminal rows are never rewritten in place. Non-terminal rows may move to
 * any state. A later row for a terminal row is valid only as an append-only
 * correction (`supersedes` + non-empty `reason`).
 * @param {object} prevRow
 * @param {object} nextRow
 */
export function validateClosureTransition(prevRow, nextRow) {
  if (!isPlainObject(prevRow) || !isPlainObject(nextRow)) {
    return { ok: false, reason: 'rows_required' };
  }
  if (!STATE_SET.has(prevRow.state) || !STATE_SET.has(nextRow.state)) {
    return { ok: false, reason: 'unknown_state' };
  }
  if (typeof prevRow.closure_id !== 'string' || prevRow.closure_id.trim() === '') {
    return { ok: false, reason: 'closure_id_required' };
  }
  if (typeof nextRow.closure_id !== 'string' || nextRow.closure_id.trim() === '') {
    return { ok: false, reason: 'closure_id_required' };
  }
  if (nextRow.closure_id === prevRow.closure_id) {
    return { ok: false, reason: TERMINAL_SET.has(prevRow.state) ? 'terminal_row_immutable' : 'closure_id_must_advance' };
  }
  if (!TERMINAL_SET.has(prevRow.state)) {
    return { ok: true };
  }
  if (typeof nextRow.supersedes !== 'string' || nextRow.supersedes !== prevRow.closure_id) {
    return { ok: false, reason: 'terminal_requires_supersedes' };
  }
  if (typeof nextRow.reason !== 'string' || nextRow.reason.trim() === '') {
    return { ok: false, reason: 'correction_reason_required' };
  }
  return { ok: true };
}

function stripPayerDeep(value) {
  if (Array.isArray(value)) return value.map(stripPayerDeep);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (BOOK_STRIP_KEYS.has(key)) continue;
    out[key] = stripPayerDeep(child);
  }
  return out;
}

/**
 * Safe `/book` projection: deep copy with payer / wallet mapping removed.
 * Does not mutate `row`.
 * @param {object} row
 */
export function projectClosureRowForBook(row) {
  if (!isPlainObject(row)) return row;
  return stripPayerDeep(row);
}

function namedAttempt(row) {
  const ref = row?.attempt_ref;
  if (typeof ref === 'string' && ref.trim() !== '') return `s:${ref.trim()}`;
  if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
    const kind = typeof ref.kind === 'string' ? ref.kind.trim() : '';
    const pending = typeof ref.pending_id === 'string' ? ref.pending_id.trim() : '';
    if (kind && pending) return `o:${JSON.stringify({ kind, pending_id: pending })}`;
  }
  if (typeof row?.attempt_id === 'string' && row.attempt_id.trim() !== '') return `s:${row.attempt_id.trim()}`;
  return null;
}

function closureIdOf(row) {
  return typeof row?.closure_id === 'string' && row.closure_id !== '' ? row.closure_id : null;
}

/**
 * Fold append-only closure rows. Superseded rows do not double-count.
 * `settled_after_open` counts attempts whose history contains `open` and whose
 * current tip is `settled`.
 * @param {object[]} rows
 */
export function summarizeClosureRows(rows) {
  const summary = {
    open: 0,
    expired_unsettled: 0,
    cancelled: 0,
    could_not_be_checked: 0,
    settled_after_open: 0,
  };
  if (!Array.isArray(rows) || rows.length === 0) return summary;

  const history = [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    history.push(row);
  }
  if (history.length === 0) return summary;

  const parent = history.map((_, index) => index);
  const find = (index) => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (left, right) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };

  const indexById = new Map();
  const indexByAttempt = new Map();
  const indexByDangling = new Map();
  for (let index = 0; index < history.length; index += 1) {
    const row = history[index];
    const id = closureIdOf(row);
    if (id) {
      if (indexById.has(id)) union(indexById.get(id), index);
      else indexById.set(id, index);
    }
    const named = namedAttempt(row);
    if (named) {
      if (indexByAttempt.has(named)) union(indexByAttempt.get(named), index);
      else indexByAttempt.set(named, index);
    }
  }
  for (let index = 0; index < history.length; index += 1) {
    const supersedes = history[index].supersedes;
    if (typeof supersedes !== 'string' || supersedes === '') continue;
    if (indexById.has(supersedes)) {
      union(indexById.get(supersedes), index);
      continue;
    }
    if (indexByDangling.has(supersedes)) union(indexByDangling.get(supersedes), index);
    else indexByDangling.set(supersedes, index);
  }

  const historyByAttempt = new Map();
  for (let index = 0; index < history.length; index += 1) {
    const key = find(index);
    if (!historyByAttempt.has(key)) historyByAttempt.set(key, []);
    historyByAttempt.get(key).push(history[index]);
  }

  for (const chain of historyByAttempt.values()) {
    const tip = chain[chain.length - 1];
    if (tip.state === 'open') summary.open += 1;
    else if (tip.state === 'expired_unsettled') summary.expired_unsettled += 1;
    else if (tip.state === 'cancelled') summary.cancelled += 1;
    else if (tip.state === 'could_not_be_checked') summary.could_not_be_checked += 1;
    const sawOpen = chain.some((row) => row.state === 'open');
    if (sawOpen && tip.state === 'settled') summary.settled_after_open += 1;
  }

  return summary;
}
