/**
 * Foreign x402 Book Ingest — record an agent's arbitrary x402 spend.
 *
 * An agent paid someone else's 402 endpoint (not XFuel's). We verify the
 * USDC transfer on-chain (read the Transfer event, match payer/payTo/amount),
 * then write a possession-gated book row: hub=host, model=path, amount.
 *
 * Per whitepaper §2: HMAC on a foreign row means "we recorded this," not
 * merchant attestation — unless they later send an offer-receipt.
 *
 * FAIL CLOSED: No row appends unless the USDC transfer on that `tx` matches
 * `payer`, `payTo`, `amount`, and `asset`. If we cannot read the transfer, 503.
 *
 * XFuel does NOT settle foreign payments. CDP/PayAI stay verify+settle.
 * AgentCash stays the signer/wallet. We do NOT become a wallet or Agent402.
 */

import crypto from 'crypto';
import { ethers } from 'ethers';
import logger from './logger.js';
import config from './config.js';
import { STAMP_FEE_UNITS } from './pricing.js';
import { collectedStampHold, presentedStampHold } from './hold-handle.js';
import { parseNanoIngest, verifyNanoSend } from './nano-rail.js';
import { buildVerifyUrl, canonicalSignedClaims, networkFromPaymentRef, safeExplorerUrl } from './receipt.js';
import { claimIdOf } from './claim-id.js';
import { getIssuerPublicKeyJwk, signJwsAsync } from './issuer-key.js';
import { assertIssuanceOpen, bindIssuerRoot, issuerRootActive, ISSUER_ROOT_PAYLOAD_VERSION } from './issuer-root.js';
import { FOREIGN_CANONICAL_FIELDS, sealCanonicalObject } from './canonical-preimage.js';
import { jcsRfc8785 } from './offer-receipt.js';
import { fromCaip2Network } from './x402-facilitator.js';
import { normalizePaymentRef } from './payment-ref.js';
import { payerBoundToAgent, verifyOwnerProof } from './owner-proof.js';
import { sameEvmAddress } from './x402-flags.js';
import { canonicalAuthNonce, pairedTransferIndex } from './x402-chain.js';
import { buildSolanaForeignVerify } from './foreign-solana-verify.js';
import {
  buildFulfillmentEnvelope,
  OutputCommitmentError,
  fulfillmentFieldsFromIngestBody,
} from './fulfillment-receipt.js';

export function instructionSpendKey(instructionIndex, innerInstructionIndex = null) {
  if (typeof instructionIndex !== 'number' || !Number.isSafeInteger(instructionIndex) || instructionIndex < 0) {
    return null;
  }
  if (innerInstructionIndex == null || innerInstructionIndex === '') return `ix:${instructionIndex}`;
  if (typeof innerInstructionIndex !== 'number' || !Number.isSafeInteger(innerInstructionIndex) || innerInstructionIndex < 0) {
    return null;
  }
  return `ix:${instructionIndex}:${innerInstructionIndex}`;
}

/** ERC-20 Transfer event topic (keccak256 of Transfer(address,address,uint256)) */
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** Known USDC contract addresses by network. */
const USDC_ADDRESSES = {
  base: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'base-sepolia': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  'eip155:8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'eip155:84532': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
};

/** Base mainnet USDC. The per-tx Transfer check uses this contract. */
export const BASE_MAINNET_USDC = USDC_ADDRESSES.base;

export const FOREIGN_PAYOUT_SCHEMA = 'chit402.foreign_payout.v1';
export const ISSUER_JWKS_URI = 'https://api.chit402.com/.well-known/jwks.json';

/**
 * Claims the issuer JWS binds for a foreign payout. Old rows omit this object.
 * `fingerprint` is included only when the caller supplies a 1F916 entry hash.
 * @param {object} p
 */
export function foreignPayoutClaims({
  taskId, paymentRequired, paymentResponse, fingerprint = null,
}) {
  const chain = bookNetwork(paymentResponse.network || paymentRequired.network || 'base');
  const tx = String(paymentResponse.tx);
  const asset = USDC_ADDRESSES[chain] || paymentRequired.asset || null;
  const amount = String(paymentRequired.amount);
  const payer = String(paymentResponse.payer);
  const payee = String(paymentRequired.payTo);
  const claims = {
    iss: 'chit402',
    schema: FOREIGN_PAYOUT_SCHEMA,
    task_id: String(taskId),
    chain,
    tx,
    payment_ref: `${chain}:${tx}`,
    payer,
    payee,
    amount,
    asset,
    payment: {
      rail: 'usdc',
      ref: `${chain}:${tx}`,
      asset,
      payee,
      gross_amount: amount,
    },
    caller_binding: {
      payer_wallet: payer,
      agent_pubkey: null,
      api_key_hash: null,
    },
  };
  if (typeof fingerprint === 'string' && /^[0-9a-fA-F]{64}$/.test(fingerprint)) {
    claims.agent_record_entry = {
      schema: 'chit402.agent_record_entry.v0',
      signed: false,
      registry: '1f916',
      fingerprint: fingerprint.toLowerCase(),
      fingerprint_alg: '1f916-entry-hash',
    };
  }
  return claims;
}


/** Networks that use Solana rail (not EVM). */
const SOLANA_NETWORKS = new Set(['solana', 'solana-devnet', 'solana-mainnet']);

/**
 * Determine the rail from the network.
 * @param {string} network
 * @returns {'usdc'|'solana'}
 */
export function railFromNetwork(network) {
  const n = String(network || '').toLowerCase();
  if (n === 'nano' || n === 'xno') return 'nano';
  if (SOLANA_NETWORKS.has(n) || n.startsWith('solana')) return 'solana';
  return 'usdc';
}

/**
 * True if network is EVM-based (can verify via getTransactionReceipt).
 */
export function isEvmNetwork(network) {
  const n = String(network || '').toLowerCase();
  if (n === 'nano' || n === 'xno') return false;
  return !SOLANA_NETWORKS.has(n) && !n.startsWith('solana');
}

/** Cached Base provider for on-chain verification. Lazily created. */
let baseProvider = null;

/** @type {Function|null} Test-only override for HTTP integration tests (NODE_ENV=test). */
let foreignIngestVerifyOverride = null;

export function setForeignIngestVerifyForTests(fn) {
  foreignIngestVerifyOverride = typeof fn === 'function' ? fn : null;
}

export function resolveForeignIngestVerify(provider = null) {
  if (foreignIngestVerifyOverride) return foreignIngestVerifyOverride;
  const evm = buildOnChainVerify(provider);
  const solana = buildSolanaForeignVerify();
  if (!evm && !solana) return null;
  return async function verifyForeignPayment(args) {
    if (railFromNetwork(args?.network) === 'solana') {
      if (!solana) throw new Error('Solana transfer verification not yet supported');
      return solana(args);
    }
    if (!evm) throw new Error('EVM transfer verification unavailable');
    return evm(args);
  };
}

const FOREIGN_AUTH_NONCE_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Canonical foreign EIP-3009 nonce, or a fail-closed parse result.
 * Absent / empty stays on the un-nonced path.
 */
export function parseForeignAuthNonce(value) {
  if (value == null || value === '') return { ok: true, nonce: null };
  if (typeof value !== 'string' || !FOREIGN_AUTH_NONCE_RE.test(value)) {
    return { ok: false, reason: 'malformed auth_nonce' };
  }
  return { ok: true, nonce: value.toLowerCase() };
}

/**
 * Non-negative safe integer index, or a fail-closed parse result.
 * Absent / empty is allowed unless `required` is set.
 */
export function parseSafeIndex(value, { required = false, field = 'instruction_index' } = {}) {
  if (value == null || value === '') {
    return required
      ? { ok: false, reason: `${field} is required` }
      : { ok: true, index: null };
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false, reason: `malformed ${field}` };
  }
  return { ok: true, index: value };
}

function firstDefined(...values) {
  for (const value of values) {
    if (value != null && value !== '') return value;
  }
  return null;
}

/**
 * Spend disambiguators from the ingest body / payment_response.
 * Fail closed on malformed nonce or indices, and on inner without outer.
 */
export function parseForeignSpend(body = {}, paymentResponse = {}) {
  const responseBody = body.payment_response || body.paymentResponse || {};
  const nonceRaw = firstDefined(
    paymentResponse.auth_nonce,
    paymentResponse.authNonce,
    responseBody.auth_nonce,
    responseBody.authNonce,
    body.auth_nonce,
    body.authNonce,
    body.payment?.auth_nonce,
  );
  const nonceParsed = parseForeignAuthNonce(nonceRaw);
  if (!nonceParsed.ok) return nonceParsed;

  const ixRaw = firstDefined(
    paymentResponse.instruction_index,
    paymentResponse.instructionIndex,
    responseBody.instruction_index,
    responseBody.instructionIndex,
    body.instruction_index,
    body.instructionIndex,
  );
  const innerRaw = firstDefined(
    paymentResponse.inner_instruction_index,
    paymentResponse.innerInstructionIndex,
    responseBody.inner_instruction_index,
    responseBody.innerInstructionIndex,
    body.inner_instruction_index,
    body.innerInstructionIndex,
  );
  const ixParsed = parseSafeIndex(ixRaw, { field: 'instruction_index' });
  if (!ixParsed.ok) return ixParsed;
  const innerParsed = parseSafeIndex(innerRaw, { field: 'inner_instruction_index' });
  if (!innerParsed.ok) return innerParsed;
  if (innerParsed.index != null && ixParsed.index == null) {
    return { ok: false, reason: 'inner_instruction_index requires instruction_index' };
  }
  if (nonceParsed.nonce && (ixParsed.index != null || innerParsed.index != null)) {
    return { ok: false, reason: 'auth_nonce and instruction_index cannot be combined' };
  }
  return {
    ok: true,
    authNonce: nonceParsed.nonce,
    instructionIndex: ixParsed.index,
    innerInstructionIndex: innerParsed.index,
    spendKey: nonceParsed.nonce || instructionSpendKey(ixParsed.index, innerParsed.index),
  };
}

function feePayerFromVerification(verification, claimedPayer) {
  const raw = verification?.feePayer || verification?.fee_payer || null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim();
}

function sameParty(a, b) {
  if (a == null || b == null) return false;
  if (sameEvmAddress(a, b)) return true;
  return String(a) === String(b);
}

/**
 * Get or create the Base provider for on-chain USDC verification.
 * Uses config.settlement.rpcUrl (BASE_RPC_URL env var).
 * Returns null if no RPC URL is configured.
 */
export function getBaseProvider() {
  if (baseProvider) return baseProvider;

  const rpcUrl = config.settlement?.rpcUrl;
  if (!rpcUrl) {
    logger.warn('foreign-x402: BASE_RPC_URL not configured — on-chain verification unavailable');
    return null;
  }

  try {
    baseProvider = new ethers.JsonRpcProvider(rpcUrl, undefined, {
      staticNetwork: true,
      batchMaxCount: 1,
    });
    logger.info({ rpcUrl: rpcUrl.replace(/\/\/[^@]+@/, '//***@') }, 'foreign-x402: Base provider initialized');
    return baseProvider;
  } catch (err) {
    logger.error({ err: err.message }, 'foreign-x402: failed to create Base provider');
    return null;
  }
}

/**
 * Build a verify function that reads the actual USDC Transfer event on-chain.
 * Verifies: tx succeeded, Transfer from payer → payTo for >= amount on USDC contract.
 *
 * If no provider is passed, uses the Base provider from config.settlement.rpcUrl.
 *
 * @param {{ getTransactionReceipt: Function }|null} [provider] - EVM provider (optional)
 * @returns {Function|null} verify function for ingestForeignX402, or null if unavailable
 */
export function buildOnChainVerify(provider = null) {
  // Use provided provider or fall back to Base provider from config
  const p = provider || getBaseProvider();
  if (!p || typeof p.getTransactionReceipt !== 'function') {
    return null;
  }

  return async function verifyUsdcTransfer({
    paymentRef, payer, amount, payTo, network, authNonce = null,
    instructionIndex = null, innerInstructionIndex = null,
  }) {
    if (!paymentRef) {
      return { valid: false, reason: 'paymentRef required' };
    }
    if (!payer || !payTo || amount == null) {
      return { valid: false, reason: 'payer, payTo, and amount are required' };
    }
    if (instructionIndex != null || innerInstructionIndex != null) {
      return { valid: false, reason: 'instruction_index_not_evm' };
    }

    if (!isEvmNetwork(network)) {
      throw new Error('Solana transfer verification not yet supported');
    }

    // "base:0x…" or "eip155:8453:0x…" — the hash is the 0x word, not the CAIP prefix.
    const txHash = txHashFromPaymentRef(paymentRef);

    if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return { valid: false, reason: 'invalid tx hash format' };
    }

    // Resolve expected USDC contract for this network
    const netKey = String(network || 'base').toLowerCase();
    const usdcAddress = USDC_ADDRESSES[netKey];
    if (!usdcAddress) {
      throw new Error(`unknown USDC address for network: ${network}`);
    }

    let receipt;
    try {
      receipt = await p.getTransactionReceipt(txHash);
    } catch {
      throw new Error('failed to fetch tx receipt');
    }

    if (!receipt) {
      return { valid: false, reason: 'transaction not found on-chain' };
    }
    if (receipt.status === 0) {
      return { valid: false, reason: 'transaction reverted' };
    }

    // Parse logs for ERC-20 Transfer events from the USDC contract
    const expectedAmount = BigInt(String(amount));
    const expectedFrom = String(payer).toLowerCase();
    const expectedTo = String(payTo).toLowerCase();
    const usdcLower = usdcAddress.toLowerCase();

    let feePayer = null;
    if (typeof p.getTransaction === 'function') {
      try {
        const tx = await p.getTransaction(txHash);
        if (tx?.from) feePayer = String(tx.from).toLowerCase();
      } catch {
        feePayer = null;
      }
    }

    if (authNonce != null && authNonce !== '') {
      const nonce = canonicalAuthNonce(
        typeof authNonce === 'string' && /^[0-9a-fA-F]{64}$/.test(authNonce)
          ? `0x${authNonce}`
          : authNonce,
      );
      if (!nonce) return { valid: false, reason: 'malformed_auth_nonce' };
      const paired = pairedTransferIndex(receipt.logs || [], {
        authNonce: nonce,
        token: usdcAddress,
        from: payer,
        to: payTo,
      });
      if (paired == null) return { valid: false, reason: 'no_matching_transfer' };
      const log = (receipt.logs || [])[paired];
      if (!log || log.topics?.length < 3) return { valid: false, reason: 'no_matching_transfer' };
      let value;
      try { value = BigInt(log.data || '0'); } catch { return { valid: false, reason: 'no_matching_transfer' }; }
      if (value < expectedAmount) return { valid: false, reason: 'underpaid' };
      const from = '0x' + log.topics[1].slice(26).toLowerCase();
      const to = '0x' + log.topics[2].slice(26).toLowerCase();
      return {
        valid: true,
        txHash,
        blockNumber: receipt.blockNumber,
        verifiedAmount: value.toString(),
        payer: from,
        payTo: to,
        logIndex: log.logIndex != null ? Number(log.logIndex) : paired,
        authNonce: nonce,
        feePayer,
      };
    }

    const matches = [];
    let logIndex = 0;
    for (const log of receipt.logs || []) {
      const index = log.logIndex != null ? Number(log.logIndex) : logIndex;
      logIndex += 1;
      if (log.address?.toLowerCase() !== usdcLower) continue;
      if (log.topics?.[0] !== ERC20_TRANSFER_TOPIC) continue;
      if (log.topics.length < 3) continue;
      const from = '0x' + log.topics[1].slice(26).toLowerCase();
      const to = '0x' + log.topics[2].slice(26).toLowerCase();
      const value = BigInt(log.data || '0');
      if (from === expectedFrom && to === expectedTo) {
        matches.push({ from, to, value, logIndex: index });
      }
    }

    if (matches.length !== 1) {
      return {
        valid: false,
        reason: matches.length === 0 ? 'no_matching_transfer' : 'ambiguous_transfers',
      };
    }

    if (matches[0].value < expectedAmount) {
      return { valid: false, reason: 'underpaid' };
    }

    return {
      valid: true,
      txHash,
      blockNumber: receipt.blockNumber,
      verifiedAmount: matches[0].value.toString(),
      payer: matches[0].from,
      payTo: matches[0].to,
      logIndex: matches[0].logIndex,
      feePayer,
    };
  };
}

/**
 * Reset the Base provider (for testing).
 */
export function resetBaseProvider() {
  baseProvider = null;
}

/**
 * Extract hub (host) and model (path) from a resource URL.
 * Per design: hub=host, model=path (no query string).
 *
 * @param {string} resource - The 402 resource URL (e.g. https://api.grokbot.app/v1/chat/completions)
 * @returns {{ hub: string|null, model: string|null }}
 */
export function extractRouteFromResource(resource) {
  if (!resource || typeof resource !== 'string') {
    return { hub: null, model: null };
  }
  try {
    const url = new URL(resource);
    return {
      hub: url.host || null,
      model: url.pathname || null,
    };
  } catch {
    return { hub: null, model: null };
  }
}

/**
 * Validate the payment_required envelope from a foreign 402.
 * Must have resource, amount, payTo — otherwise it's not a job.
 *
 * @param {object} paymentRequired - { resource, amount, payTo, network?, asset? }
 * @returns {{ ok: boolean, reason?: string }}
 */
export function validatePaymentRequired(paymentRequired) {
  if (!paymentRequired || typeof paymentRequired !== 'object') {
    return { ok: false, reason: 'payment_required is required' };
  }
  if (!paymentRequired.resource) {
    return { ok: false, reason: 'payment_required.resource is required' };
  }
  if (paymentRequired.amount == null || paymentRequired.amount === '') {
    return { ok: false, reason: 'payment_required.amount is required' };
  }
  if (!paymentRequired.payTo) {
    return { ok: false, reason: 'payment_required.payTo is required' };
  }
  return { ok: true };
}

/**
 * Validate the payment_response from the payment.
 * Must have tx (the settlement ref) and payer — naked tx is rejected.
 *
 * @param {object} paymentResponse - { tx, payer, network }
 * @returns {{ ok: boolean, reason?: string }}
 */
export function validatePaymentResponse(paymentResponse) {
  if (!paymentResponse || typeof paymentResponse !== 'object') {
    return { ok: false, reason: 'payment_response is required' };
  }
  if (!paymentResponse.tx) {
    return { ok: false, reason: 'payment_response.tx is required (naked tx hash rejected)' };
  }
  if (!paymentResponse.payer) {
    return { ok: false, reason: 'payment_response.payer is required (naked tx hash rejected)' };
  }
  return { ok: true };
}

/**
 * Pull the settlement hash out of a book ref.
 * `base:0x<64>` and `eip155:8453:0x<64>` both yield the 0x word.
 * Non-EVM refs keep the legacy "everything after the first colon" split.
 *
 * @param {string} paymentRef
 * @returns {string}
 */
export function txHashFromPaymentRef(paymentRef) {
  const raw = String(paymentRef || '');
  const evm = raw.match(/0x[0-9a-fA-F]{64}/);
  if (evm) return evm[0];
  const parts = raw.split(':');
  return parts.length > 1 ? parts.slice(1).join(':') : raw;
}

/**
 * Book network stored on the receipt. x402 v2 sends CAIP-2 (`eip155:8453`).
 * A colon in `payment.ref` would hide the tx hash from on-chain verify,
 * so known CAIP-2 ids become the short name (`base`).
 *
 * @param {string} [network]
 * @returns {string}
 */
export function bookNetwork(network) {
  return fromCaip2Network(network || 'base');
}

/**
 * Parse an x402 v2 PAYMENT-RESPONSE into the foreign-ingest payment_response.
 * Accepts the header value (standard or url-safe base64 JSON), a JSON string,
 * or the decoded object `{ success, transaction, network, payer, amount? }`.
 * `tx` is an alias for `transaction`. `success: false` is rejected.
 * A positive `amount` is the settled figure and is kept. It is not the
 * `upto` authorization ceiling.
 * Legacy `{ tx, payer, network? }` is unchanged aside from CAIP-2 → short network.
 *
 * @param {string|object} input
 * @returns {{ ok: true, paymentResponse: { tx: string, payer: string, network?: string, amount?: string } } | { ok: false, reason: string }}
 */
export function parseX402V2PaymentResponse(input) {
  const decoded = decodePaymentResponseInput(input);
  if (!decoded.ok) return decoded;

  const obj = decoded.value;
  if (obj.success === false) {
    const detail = stringField(obj.errorReason) || stringField(obj.error) || 'settlement failed';
    return { ok: false, reason: `PAYMENT-RESPONSE settlement failed: ${detail}` };
  }

  const tx = stringField(obj.transaction) || stringField(obj.tx);
  const payer = stringField(obj.payer);
  const networkRaw = stringField(obj.network);
  if (!tx) {
    return { ok: false, reason: 'payment_response.tx is required (naked tx hash rejected)' };
  }
  if (!payer) {
    return { ok: false, reason: 'payment_response.payer is required (naked tx hash rejected)' };
  }
  const v2 = obj.transaction != null && !stringField(obj.tx);
  if (v2 && !networkRaw) {
    return { ok: false, reason: 'PAYMENT-RESPONSE network is required' };
  }

  const paymentResponse = { tx, payer };
  if (networkRaw) paymentResponse.network = bookNetwork(networkRaw);
  const settled = atomicAmountField(obj.amount);
  if (settled) paymentResponse.amount = settled;
  return { ok: true, paymentResponse };
}

function atomicAmountField(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value.trim())) return value.trim();
  return '';
}

/**
 * Flatten an x402 v2 PAYMENT-REQUIRED object into `{ resource, amount, payTo }`.
 * `exact` uses the challenge amount: that figure is what settles.
 * `upto` stores the authorization as `max_amount` and does not copy it into
 * `amount`. Spend is `settledAmount` from PAYMENT-RESPONSE, or it is left
 * empty so ingest can read the USDC Transfer.
 *
 * A challenge that is already `{ resource, amount, payTo }` with no accepts
 * array is returned as-is.
 *
 * @param {object} input
 * @param {{ settledAmount?: string }} [opts]
 * @returns {object}
 */
export function normalizePaymentRequired(input, { settledAmount } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const accepts = Array.isArray(input.accepts) ? input.accepts : [];
  const exact = accepts.find((entry) => entry && entry.scheme === 'exact') || null;
  const upto = accepts.find((entry) => entry && entry.scheme === 'upto') || null;
  const resourceIsObject = input.resource && typeof input.resource === 'object';
  const scheme = (upto && !exact) || input.scheme === 'upto'
    ? 'upto'
    : (exact || input.scheme === 'exact' ? 'exact' : undefined);

  if (!resourceIsObject && !exact && !upto && scheme !== 'upto') return input;

  const accept = scheme === 'upto' ? (upto || accepts[0]) : (exact || accepts[0] || null);
  let resource = input.resource;
  if (resourceIsObject) resource = typeof input.resource.url === 'string' ? input.resource.url : '';
  const payTo = input.payTo || accept?.payTo;
  const network = input.network || accept?.network;
  const asset = input.asset || accept?.asset || 'USDC';
  const ceiling = atomicAmountField(accept?.maxAmountRequired)
    || atomicAmountField(accept?.amount)
    || atomicAmountField(input.max_amount)
    || atomicAmountField(input.maxAmountRequired);
  const settled = atomicAmountField(settledAmount);
  const base = {
    resource,
    payTo,
    ...(network ? { network: bookNetwork(String(network)) } : {}),
    asset,
    ...(scheme ? { scheme } : {}),
  };

  if (scheme === 'upto') {
    return {
      ...base,
      ...(ceiling ? { max_amount: ceiling } : {}),
      ...(settled ? { amount: settled } : {}),
    };
  }

  const exactAmount = settled
    || atomicAmountField(input.amount)
    || atomicAmountField(accept?.amount)
    || atomicAmountField(accept?.maxAmountRequired);
  return {
    ...base,
    amount: exactAmount || (input.amount == null ? undefined : String(input.amount)),
  };
}

function decodePaymentResponseInput(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return { ok: true, value: input };
  }
  if (typeof input !== 'string' || input.trim() === '') {
    return { ok: false, reason: 'payment_response is required' };
  }
  const raw = input.trim();
  if (raw.startsWith('{')) {
    try {
      const value = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, reason: 'PAYMENT-RESPONSE is not a settlement object' };
      }
      return { ok: true, value };
    } catch {
      return { ok: false, reason: 'PAYMENT-RESPONSE is not valid JSON' };
    }
  }
  try {
    const pad = raw.replace(/-/g, '+').replace(/_/g, '/');
    const padded = pad + '='.repeat((4 - (pad.length % 4)) % 4);
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const value = JSON.parse(json);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, reason: 'PAYMENT-RESPONSE is not a settlement object' };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, reason: 'PAYMENT-RESPONSE is not valid base64 JSON' };
  }
}

function stringField(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

/**
 * Fulfillment fields, or a 400-shaped rejection when a hash has no allowlisted kind.
 * @param {object} body
 */
function fulfillmentFromBody(body) {
  const fields = fulfillmentFieldsFromIngestBody(body);
  if (fields.commitmentError) {
    return {
      ok: false,
      error: 'invalid_output_commitment',
      reason: fields.commitmentError,
    };
  }
  return { ok: true, fulfillmentMeta: fields };
}

/**
 * Coalesce x402-shaped or minimal foreign-invoice bodies into payment_required + payment_response.
 * Minimal invoice: amount, payer, tx or payment_ref, payTo, plus resource | service_url | hub (+ optional model).
 *
 * @param {object} body
 * @returns {{ ok: boolean, paymentRequired?: object, paymentResponse?: object, reason?: string, error?: string }}
 */
export function normalizeIngestInput(body = {}) {
  if (!body || typeof body !== 'object') {
    return { ok: false, reason: 'body required' };
  }

  const nano = parseNanoIngest(body);
  if (nano) {
    if (!nano.ok) return { ok: false, reason: nano.reason };
    const fulfillment = fulfillmentFromBody(body);
    if (!fulfillment.ok) return fulfillment;
    return {
      ok: true,
      rail: 'nano',
      nano: nano.value,
      fulfillmentMeta: fulfillment.fulfillmentMeta,
    };
  }

  const existingRequired = body.payment_required || body.paymentRequired;
  const existingResponse = body.payment_response
    || body.paymentResponse
    || body.payment_response_header
    || body['PAYMENT-RESPONSE'];
  if (existingRequired && existingResponse) {
    const parsed = parseX402V2PaymentResponse(existingResponse);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, error: 'invalid_payment_response' };
    const paymentRequired = normalizePaymentRequired(existingRequired, {
      settledAmount: parsed.paymentResponse.amount,
    });
    if (
      paymentRequired
      && paymentRequired.scheme === 'upto'
      && paymentRequired.max_amount
      && parsed.paymentResponse.amount
      && BigInt(parsed.paymentResponse.amount) > BigInt(paymentRequired.max_amount)
    ) {
      return {
        ok: false,
        reason: `payment_response.amount ${parsed.paymentResponse.amount} exceeds upto max_amount ${paymentRequired.max_amount}`,
        error: 'invalid_payment_response',
      };
    }
    const fulfillment = fulfillmentFromBody(body);
    if (!fulfillment.ok) return fulfillment;
    return {
      ok: true,
      paymentRequired,
      paymentResponse: parsed.paymentResponse,
      fulfillmentMeta: fulfillment.fulfillmentMeta,
    };
  }

  const inv = body.fulfillment_invoice || body.foreign_invoice || body.foreign_settle || body.invoice;
  const flat = inv && typeof inv === 'object' ? inv : body;

  const amount = flat.amount;
  const payer = flat.payer;
  const payTo = flat.payTo || flat.pay_to;
  let tx = flat.tx || flat.payment_ref || flat.transaction;
  let network = bookNetwork(flat.network || 'base');

  if (amount == null || amount === '' || !payer || !payTo || !tx) {
    return {
      ok: false,
      reason: 'foreign invoice requires amount, payer, payTo, and tx or payment_ref',
    };
  }

  if (String(tx).includes(':') && !String(tx).startsWith('0x')) {
    const raw = String(tx);
    const hashMatch = raw.match(/0x[0-9a-fA-F]{64}$/);
    if (hashMatch) {
      const prefix = raw.slice(0, raw.length - hashMatch[0].length - 1);
      network = bookNetwork(prefix || network);
      tx = hashMatch[0];
    } else {
      const idx = raw.indexOf(':');
      network = bookNetwork(raw.slice(0, idx) || network);
      tx = raw.slice(idx + 1);
    }
  }

  let resource = flat.resource || flat.service_url || flat.serviceUrl;
  const hub = flat.hub;
  const model = flat.model;
  if (!resource && hub) {
    const host = String(hub).replace(/^https?:\/\//, '').replace(/\/$/, '');
    const path = model
      ? (String(model).startsWith('/') ? String(model) : `/${model}`)
      : '/';
    resource = `https://${host}${path}`;
  }
  if (!resource) {
    return {
      ok: false,
      reason: 'foreign invoice requires resource, service_url, or hub (route context)',
    };
  }

  const fulfillment = fulfillmentFromBody(body);
  if (!fulfillment.ok) return fulfillment;
  return {
    ok: true,
    paymentRequired: {
      resource,
      amount: String(amount),
      payTo,
      network,
      asset: flat.asset || 'USDC',
    },
    paymentResponse: {
      tx: String(tx),
      payer: String(payer),
      network,
    },
    fulfillmentMeta: fulfillment.fulfillmentMeta,
  };
}

/**
 * Public receipt view for GET /receipt/:taskId on foreign-ingest rows (ledger snapshot).
 */
export function buildPublicForeignIngestReceipt(snapshot, { baseUrl = '', reqHost = null } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const taskId = snapshot.task_id;
  if (!taskId) return null;
  const verifyUrl = buildVerifyUrl(baseUrl, taskId, { reqHost });
  const payment = snapshot.payment || {};
  const ref = payment.ref || null;
  const network = payment.network || networkFromPaymentRef(ref);
  const explorer = safeExplorerUrl(payment.explorer_url, ref);
  return {
    ...snapshot,
    verify_url: verifyUrl,
    links: {
      self: verifyUrl,
      explorer,
    },
    payment: {
      ...payment,
      network,
      chain: payment.chain || (network === 'nano' ? 'nano' : undefined),
      explorer_url: explorer,
    },
    attestation_note:
      'Foreign ingest: Chit402 verified and recorded this payment — we did not execute the inference hop.',
    evidence: 'foreign_ingest',
  };
}

/**
 * Build a synthetic receipt for a foreign x402 payment.
 * This is NOT a merchant-attested receipt — HMAC means "XFuel recorded this."
 *
 * @param {object} params
 * @param {string} params.taskId - Synthetic task id for this ingest
 * @param {object} params.paymentRequired - { resource, amount, payTo, network?, asset? }
 * @param {object} params.paymentResponse - { tx, payer, network }
 * @param {string} params.rail - 'usdc' or 'solana'
 * @param {string} [params.signingSecret] - HMAC signing secret
 * @param {object} [params.paymentExtra] - rail-specific payment fields (applied before HMAC)
 * @param {object} [params.routeOverride] - replaces hub/model after resource parsing
 * @returns {object} Receipt-like object for ledger append
 */
export async function buildForeignReceipt({
  taskId,
  paymentRequired,
  paymentResponse,
  rail,
  signingSecret = null,
  fulfillmentMeta = null,
  paymentExtra = null,
  routeOverride = null,
  fingerprint = null,
  agentId = null,
}) {
  if (issuerRootActive()) {
    const err = new Error('foreign x402 ingest cannot sign a v11 receipt');
    err.code = 'v11_foreign_unsupported';
    throw err;
  }
  const route = extractRouteFromResource(paymentRequired.resource);
  const amount = String(paymentRequired.amount);
  const network = bookNetwork(paymentResponse.network || paymentRequired.network || 'base');
  const paymentRef = `${network}:${paymentResponse.tx}`;
  const meta = fulfillmentMeta && typeof fulfillmentMeta === 'object' ? fulfillmentMeta : {};
  if (meta.commitmentError) throw new OutputCommitmentError(meta.commitmentError);
  const fulfillment = buildFulfillmentEnvelope({
    jobKind: meta.jobKind,
    resource: paymentRequired.resource,
    intentId: meta.intentId,
    attemptIndex: meta.attemptIndex,
    payerWallet: paymentResponse.payer,
    paymentRef,
    outputCommitment: meta.outputCommitment,
    deliverableHash: meta.deliverableHash,
    hashKind: meta.hashKind,
    omitDeliverable: meta.omitDeliverable,
    defaultJobKind: 'other',
  });

  const receipt = {
    schema: 'xfuel.receipt.v3',
    task_id: taskId,
    status: 'completed',
    proof_outcome: 'signed',
    foreign_x402: true,
    source: 'foreign_ingest',
    payment: {
      rail: rail || railFromNetwork(network),
      ref: paymentRef,
      collected: true,
      gross_amount: amount,
      net_amount: amount,
      fee_amount: '0',
      payer: paymentResponse.payer,
      payTo: paymentRequired.payTo,
      payee: paymentRequired.payTo,
      asset: USDC_ADDRESSES[network] || paymentRequired.asset || null,
      ...(paymentRequired.max_amount ? { max_amount: String(paymentRequired.max_amount) } : {}),
      collected_at: new Date().toISOString(),
    },
    caller_binding: {
      payer_wallet: paymentResponse.payer,
      agent_pubkey: null,
      api_key_hash: null,
    },
    route: {
      model: route.model,
      hub: route.hub,
      provider: route.hub,
      resource: paymentRequired.resource,
      job_kind: fulfillment.intent.job_kind,
    },
    fulfillment,
  };

  if (paymentExtra && typeof paymentExtra === 'object') {
    Object.assign(receipt.payment, paymentExtra);
  }
  if (routeOverride && typeof routeOverride === 'object') {
    Object.assign(receipt.route, routeOverride);
  }

  if (signingSecret) {
    const payload = JSON.stringify([
      receipt.task_id,
      receipt.payment.rail,
      receipt.payment.ref,
      receipt.payment.gross_amount,
      receipt.foreign_x402,
    ]);
    const value = crypto.createHmac('sha256', signingSecret).update(payload).digest('hex');
    receipt.signature = {
      alg: 'HMAC-SHA256',
      scope: 'recorded',
      value: `sha256=${value}`,
    };
  }

  // The book seat is the ingest agent. Sign it now: append uses the same id,
  // and a paid JWS with claim_id null is refused by xfuel-verify.
  const seat = claimIdOf(agentId);
  if (seat) receipt.claim_id = seat;

  assertIssuanceOpen();
  const payout = foreignPayoutClaims({
    taskId, paymentRequired, paymentResponse, fingerprint,
  });
  const claims = {
    ...await canonicalSignedClaims(receipt),
    schema: payout.schema,
    chain: payout.chain,
    tx: payout.tx,
    payment_ref: payout.payment_ref,
    payer: payout.payer,
    payee: payout.payee,
    amount: payout.amount,
    ...(payout.agent_record_entry ? { agent_record_entry: payout.agent_record_entry } : {}),
  };
  const canonicalize = claims.payload_version === ISSUER_ROOT_PAYLOAD_VERSION ? jcsRfc8785 : undefined;
  const sealed = sealCanonicalObject(claims, FOREIGN_CANONICAL_FIELDS, canonicalize);
  const { jws, kid } = await signJwsAsync(sealed.claims, {
    jku: ISSUER_JWKS_URI,
    capKind: 'receipt',
    receiptId: taskId,
  });
  bindIssuerRoot(sealed.claims, kid, getIssuerPublicKeyJwk());
  receipt.issuer_signature = {
    alg: 'ES256',
    payload_version: sealed.claims.payload_version,
    kid,
    jws,
    issuer_jwk: getIssuerPublicKeyJwk(),
    hash_alg: sealed.hash_alg,
    payload_hash: sealed.payload_hash,
    canonical_preimage: sealed.preimage,
  };
  receipt.verification = {
    source_of_truth: 'issuer_signature.jws',
    jwks_uri: ISSUER_JWKS_URI,
  };

  return receipt;
}

/**
 * Generate a synthetic task id for a foreign x402 ingest.
 * Format: foreign-x402-<timestamp>-<random>
 */
export function generateForeignTaskId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(6).toString('hex');
  return `foreign-x402-${ts}-${rand}`;
}

/**
 * Ingest a foreign x402 payment into the possession-gated book.
 *
 * @param {object} body - { payment_required, payment_response }
 * @param {object} deps - { ledger, registry, verify?, agentId, session, signingSecret? }
 * @returns {Promise<{ ok: boolean, status: number, body?: object, error?: string, message?: string }>}
 */
/**
 * Refusal after a stamp was collected. A waiver keeps today's status.
 * A settled stamp with no ref is the 409 fallback. Otherwise a terminal handle.
 * `detail` keeps the specific reason beside "Do not pay again."
 */
export function holdAfterStamp(stamp, baseUrl, status, error, code, message) {
  if (stamp?.waived === true || stamp?.uncollected === true) {
    return { ok: false, status, error, ...(code ? { code } : {}), ...(message ? { message } : {}) };
  }
  const stampRef = stamp?.settlement?.paymentRef ? String(stamp.settlement.paymentRef) : '';
  const cfg = { publicBaseUrl: baseUrl || '' };
  if (!stampRef) {
    const held = collectedStampHold(code || error, null, cfg);
    return { ...held, ...(message ? { detail: message } : {}) };
  }
  const held = collectedStampHold(code || error, stampRef, cfg);
  return {
    ok: false,
    status: held.status,
    error,
    code: code || held.code,
    message: 'Do not pay again.',
    ...(message ? { detail: message } : {}),
    ...(held.pending_id ? { pending_id: held.pending_id } : {}),
    ...(held.verify_url ? { verify_url: held.verify_url } : {}),
    ...(held.outcome === 'refund_owed' ? { outcome: 'refund_owed' } : {}),
  };
}

export async function ingestForeignX402(body = {}, {
  ledger,
  registry,
  verify = null,
  agentId,
  session = null,
  signingSecret = null,
  isDemo = false,
  baseUrl = '',
  reqHost = null,
  ensureStamp = null,
  commitStampWaiver = null,
  fetchImpl = null,
  rpcUrls = null,
  fingerprint = null,
} = {}) {
  if (issuerRootActive()) {
    return {
      ok: false,
      status: 400,
      error: 'v11_foreign_unsupported',
      message: 'Foreign x402 ingest cannot sign a receipt while v11 issuance is on',
    };
  }

  // Demo keys never write to the book
  if (isDemo) {
    return {
      ok: false,
      status: 403,
      error: 'demo_rejected',
      message: 'Demo keys cannot write to the book',
    };
  }

  // Validate agent_id
  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_agent_id',
      message: 'Valid agent_id is required',
    };
  }

  // Verify possession (session must match the agent)
  if (!session) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Possession proof (session) is required',
    };
  }

  if (!registry || typeof registry.getBySession !== 'function') {
    return {
      ok: false,
      status: 503,
      error: 'service_unavailable',
      message: 'Registry not configured',
    };
  }

  const identity = registry.getBySession(session);
  if (!identity || identity.agent_id !== id) {
    return {
      ok: false,
      status: 403,
      error: 'forbidden',
      message: 'Session does not match agent_id',
    };
  }

  const normalized = normalizeIngestInput(body);
  if (!normalized.ok) {
    return {
      ok: false,
      status: 400,
      error: normalized.error || 'invalid_ingest_payload',
      message: normalized.reason,
    };
  }

  if (normalized.rail === 'nano') {
    return await ingestNanoPayment({
      nano: normalized.nano,
      fulfillmentMeta: normalized.fulfillmentMeta || fulfillmentFieldsFromIngestBody(body),
      ledger,
      agentId: id,
      signingSecret,
      baseUrl,
      reqHost,
      ensureStamp,
      commitStampWaiver,
      fetchImpl,
      rpcUrls,
    });
  }

  const paymentRequired = normalized.paymentRequired;
  const fulfillmentMeta = normalized.fulfillmentMeta || fulfillmentFieldsFromIngestBody(body);
  const needsChainAmount = paymentRequired?.scheme === 'upto'
    && (paymentRequired.amount == null || paymentRequired.amount === '');
  if (!needsChainAmount) {
    const reqValid = validatePaymentRequired(paymentRequired);
    if (!reqValid.ok) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_payment_required',
        message: reqValid.reason,
      };
    }
  } else if (!paymentRequired.resource || !paymentRequired.payTo) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_payment_required',
      message: 'upto settlement still requires resource and payTo',
    };
  }

  const paymentResponse = normalized.paymentResponse;
  const respValid = validatePaymentResponse(paymentResponse);
  if (!respValid.ok) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_payment_response',
      message: respValid.reason,
    };
  }

  const spend = parseForeignSpend(body, paymentResponse);
  if (!spend.ok) {
    return {
      ok: false,
      status: 400,
      error: spend.reason?.includes('auth_nonce') ? 'invalid_auth_nonce' : 'invalid_instruction_index',
      message: spend.reason,
    };
  }

  // Build payment ref and determine rail. v2 CAIP-2 (`eip155:8453`) becomes `base`
  // so the ref stays `base:0x…` and on-chain verify can read the hash.
  const network = bookNetwork(paymentResponse.network || paymentRequired.network || 'base');
  const norm = normalizePaymentRef(network, paymentResponse.tx);
  if (!norm.ok) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_payment_ref',
      code: 'invalid_payment_ref',
      message: 'invalid_payment_ref',
    };
  }
  const paymentRef = `${network}:${paymentResponse.tx}`;
  const rail = railFromNetwork(network);

  // Spend keys are rail-specific. A Solana nonce or a Base instruction index
  // would otherwise book the same transfer again under a distinct key.
  if (rail === 'solana' && spend.authNonce) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_auth_nonce',
      message: 'auth_nonce is not a Solana spend key',
    };
  }
  if (rail !== 'solana' && (spend.instructionIndex != null || spend.innerInstructionIndex != null)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_instruction_index',
      message: 'instruction_index is not a Base spend key',
    };
  }

  // The stamp challenge is the unpaid probe. Verify and payer binding run
  // after it, and nothing is written until the on-chain payer is this agent.
  const stamp = await collectIngestStamp(ensureStamp);
  if (!stamp.ok) return stamp;

  const afterStamp = (status, error, code, message) => holdAfterStamp(stamp, baseUrl, status, error, code, message);

  // Verify the payment on-chain — FAIL CLOSED. Dedupe runs only after the
  // on-chain payer is bound to this agent, so a stranger cannot squat the ref.
  if (!verify || typeof verify !== 'function') {
    return afterStamp(502, 'verify_unavailable', 'verify_unavailable', 'Payment verification is not configured — cannot ingest without on-chain verify');
  }

  let verification;
  try {
    verification = await verify({
      paymentHeader: null,
      paymentRef,
      payer: paymentResponse.payer,
      amount: needsChainAmount ? '1' : paymentRequired.amount,
      payTo: paymentRequired.payTo,
      network,
      authNonce: spend.authNonce,
      instructionIndex: spend.instructionIndex,
      innerInstructionIndex: spend.innerInstructionIndex,
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'foreign-x402: verification threw — rejecting (fail closed)');
    return afterStamp(502, 'verify_failed', 'verify_failed', 'Payment verification failed');
  }

  if (!verification || verification.valid !== true) {
    return afterStamp(400, 'payment_invalid', 'verify_failed', 'Payment verification did not confirm');
  }
  if (spend.authNonce) {
    const echoed = verification.authNonce ?? verification.auth_nonce ?? null;
    if (echoed != null) {
      const confirmed = parseForeignAuthNonce(echoed);
      if (!confirmed.ok || confirmed.nonce !== spend.authNonce) {
        return afterStamp(400, 'payment_invalid', 'verify_failed', 'Payment verification did not confirm');
      }
    }
  }
  if (spend.instructionIndex != null && verification.instructionIndex != null
    && verification.instructionIndex !== spend.instructionIndex) {
    return afterStamp(400, 'payment_invalid', 'verify_failed', 'Payment verification did not confirm');
  }
  if (spend.innerInstructionIndex != null && verification.innerInstructionIndex != null
    && verification.innerInstructionIndex !== spend.innerInstructionIndex) {
    return afterStamp(400, 'payment_invalid', 'verify_failed', 'Payment verification did not confirm');
  }

  const onChainPayer = verification.payer || verification.from || null;
  if (!onChainPayer) {
    return afterStamp(403, 'payer_not_bound', 'payer_not_bound', 'payer_not_bound');
  }
  if (paymentResponse.payer && !sameEvmAddress(paymentResponse.payer, onChainPayer) && paymentResponse.payer !== onChainPayer) {
    return afterStamp(403, 'payer_mismatch', 'payer_mismatch', 'payer_mismatch');
  }
  if (!payerBoundToAgent(registry, id, onChainPayer)) {
    const proof = body?.owner_proof || body?.ownerProof || null;
    if (!proof) {
      return afterStamp(403, 'payer_not_bound', 'payer_not_bound', 'payer_not_bound');
    }
    const proved = await verifyOwnerProof({
      agentId: id,
      paymentRef: norm.key,
      payer: onChainPayer,
      proof,
    });
    if (!proved.ok) {
      return afterStamp(403, proved.code, proved.code, proved.code);
    }
  }

  const logKey = !spend.spendKey && verification.logIndex != null ? `${norm.key}#${verification.logIndex}` : null;
  if (ledger && typeof ledger.findByRef === 'function') {
    const existing = spend.spendKey
      ? (ledger.findByRef(paymentRef, spend.spendKey) || ledger.findByRef(norm.key, spend.spendKey))
      : (ledger.findByRef(paymentRef)
        || ledger.findByRef(norm.key)
        || (logKey ? ledger.findByRef(logKey) : null));
    if (existing) {
      return afterStamp(409, 'duplicate_ref', 'duplicate_ref', 'This payment reference is already in the book');
    }
  }

  if (needsChainAmount) {
    const derived = atomicAmountField(verification.verifiedAmount);
    if (!derived) {
      return afterStamp(400, 'payment_invalid', 'payment_invalid', 'upto settlement had no amount on PAYMENT-RESPONSE and the USDC Transfer amount was not read');
    }
    if (paymentRequired.max_amount && BigInt(derived) > BigInt(paymentRequired.max_amount)) {
      return afterStamp(400, 'payment_invalid', 'payment_invalid', `transferred ${derived} exceeds upto max_amount ${paymentRequired.max_amount}`);
    }
    paymentRequired.amount = derived;
  }

  // Generate synthetic task id
  const taskId = generateForeignTaskId();

  // Build the foreign receipt with correct rail for network
  const feePayer = feePayerFromVerification(verification, onChainPayer);
  const paymentExtra = {};
  if (spend.authNonce) paymentExtra.auth_nonce = spend.authNonce;
  if (spend.instructionIndex != null) paymentExtra.instruction_index = spend.instructionIndex;
  if (spend.innerInstructionIndex != null) paymentExtra.inner_instruction_index = spend.innerInstructionIndex;
  if (feePayer) paymentExtra.fee_payer = feePayer;

  const receipt = await buildForeignReceipt({
    taskId,
    paymentRequired,
    paymentResponse,
    rail,
    signingSecret,
    fulfillmentMeta,
    fingerprint,
    agentId: id,
    paymentExtra: Object.keys(paymentExtra).length > 0 ? paymentExtra : null,
  });
  if (spend.authNonce) receipt.auth_nonce = spend.authNonce;
  receipt.stamp = stampFields(stamp);

  // Append to ledger — this is the nullification; ledger dedupes by payment.ref
  if (!ledger || typeof ledger.append !== 'function') {
    return afterStamp(503, 'service_unavailable', 'service_unavailable', 'Ledger not configured');
  }

  const appended = await ledger.append(receipt, {
    payer: onChainPayer,
    agentId: id,
    intentId: fulfillmentMeta.intentId || null,
    attemptIndex: fulfillmentMeta.attemptIndex ?? null,
  });

  if (!appended.ok) {
    return afterStamp(409, appended.code || 'append_failed', appended.code || 'append_failed', appended.reason);
  }
  if (logKey && typeof ledger.aliasRef === 'function') ledger.aliasRef(logKey, paymentRef);

  if (stamp.waived && typeof commitStampWaiver === 'function') {
    try { commitStampWaiver(); } catch { /* cap file must not fail a written row */ }
  }

  logger.info({
    taskId,
    agentId: id,
    paymentRef,
    rail,
    amount: paymentRequired.amount,
    hub: receipt.route.hub,
    model: receipt.route.model,
  }, 'foreign-x402: ingested');

  const verifyUrl = buildVerifyUrl(baseUrl, taskId, { reqHost });
  const stampBook = await bookIngestStamp(ledger, { agentId: id, foreignTaskId: taskId, stamp });

  return {
    ok: true,
    status: 201,
    body: {
      task_id: taskId,
      agent_id: id,
      verify_url: verifyUrl,
      payment: {
        ref: paymentRef,
        rail,
        amount: paymentRequired.amount,
        ...(paymentRequired.max_amount ? { max_amount: String(paymentRequired.max_amount) } : {}),
        ...(spend.authNonce ? { auth_nonce: spend.authNonce } : {}),
        ...(spend.instructionIndex != null ? { instruction_index: spend.instructionIndex } : {}),
        ...(spend.innerInstructionIndex != null ? { inner_instruction_index: spend.innerInstructionIndex } : {}),
        ...(feePayer && !sameParty(feePayer, onChainPayer) ? { fee_payer: feePayer } : {}),
        collected: true,
      },
      route: {
        hub: receipt.route.hub,
        model: receipt.route.model,
        resource: paymentRequired.resource,
        job_kind: receipt.fulfillment?.intent?.job_kind ?? null,
      },
      foreign_x402: true,
      source: 'foreign_ingest',
      evidence: 'foreign_ingest',
      fulfillment: receipt.fulfillment || null,
      recorded_at: appended.entry.recorded_at,
      signature: receipt.signature || null,
      stamp_fee: String(STAMP_FEE_UNITS),
      stamp_fee_usd: '0.002',
      stamp_waived: stamp.waived === true,
      stamp_payment_ref: stamp.settlement?.paymentRef || null,
      stamp_task_id: stampBook.task_id,
    },
  };
}

const STAMP_DUE_MESSAGE = 'Ingest stamp is $0.002 USDC (2000 atomic, 6 decimals) on Base or Solana, paid by the submitter. Prepaid budget is not debited.';

/**
 * Collect the stamp without touching prepaid budget.
 * When `ensureStamp` is omitted (direct unit calls), the row still records
 * the fee amount and does not debit budget. The HTTP door always passes
 * `ensureStamp`, which 402s unless x402 settlement or a pilot waiver applies.
 */
async function collectIngestStamp(ensureStamp) {
  if (typeof ensureStamp !== 'function') {
    return { ok: true, waived: false, settlement: null, uncollected: true };
  }
  let stamp;
  try {
    stamp = await ensureStamp();
  } catch (err) {
    logger.warn({ err: err.message }, 'ingest stamp failed');
    const attempt = ensureStamp?.stampAttempt;
    if (!attempt?.presented) {
      return { ok: false, status: 402, error: 'stamp_payment_required', code: 'stamp_payment_required', message: STAMP_DUE_MESSAGE };
    }
    const opened = presentedStampHold(attempt.network, attempt.nonce, {
      publicBaseUrl: attempt.baseUrl || '',
      paymentHeader: attempt.paymentHeader || '',
    });
    if (opened) return opened;
    return collectedStampHold('stamp_payment_required', null, {});
  }
  if (!stamp || stamp.ok !== true) {
    const message = stamp?.message || (stamp?.code ? undefined : STAMP_DUE_MESSAGE);
    return {
      ok: false,
      status: stamp?.status || 402,
      error: stamp?.error || 'stamp_payment_required',
      ...(message ? { message } : {}),
      challenge: stamp?.challenge || null,
      ...(stamp?.code ? { code: stamp.code } : {}),
      ...(stamp?.pending_id ? { pending_id: stamp.pending_id } : {}),
      ...(stamp?.verify_url ? { verify_url: stamp.verify_url } : {}),
      ...(stamp?.outcome === 'refund_owed' ? { outcome: 'refund_owed' } : {}),
      ...(stamp?.retryAfter != null ? { retryAfter: stamp.retryAfter } : {}),
    };
  }
  return {
    ok: true,
    waived: stamp.waived === true,
    settlement: stamp.settlement || null,
  };
}

async function bookIngestStamp(ledger, { agentId, foreignTaskId, stamp }) {
  const paymentRef = stamp?.settlement?.paymentRef ? String(stamp.settlement.paymentRef) : null;
  if (!paymentRef || !ledger || typeof ledger.recordIngestStamp !== 'function') {
    return { booked: false, task_id: null };
  }
  const taskId = `ingest-stamp-${foreignTaskId}`;
  const recorded = await ledger.recordIngestStamp({
    agentId,
    taskId,
    paymentRef,
    amount: stamp.settlement?.amount != null ? String(stamp.settlement.amount) : String(STAMP_FEE_UNITS),
    payer: stamp.settlement?.payer || stamp.settlement?.payerWallet || null,
    parentRef: foreignTaskId,
  });
  if (!recorded?.ok) {
    logger.warn({
      taskId,
      agentId,
      paymentRef,
      code: recorded?.code,
      reason: recorded?.reason,
    }, 'foreign-x402: ingest stamp row was not written');
    return { booked: false, task_id: null };
  }
  return { booked: true, task_id: taskId };
}

function stampFields(stamp) {
  return {
    fee_units: String(STAMP_FEE_UNITS),
    fee_usd: '0.002',
    currency: 'USDC',
    decimals: 6,
    paid_by: 'submitter',
    waived: stamp.waived === true,
    payment_ref: stamp.settlement?.paymentRef || null,
    budget_debited: false,
  };
}

function rejectDuplicate(existing) {
  if (!existing) return null;
  return {
    ok: false,
    status: 409,
    error: 'duplicate_ref',
    message: 'This payment reference is already in the book',
  };
}

async function ingestNanoPayment({
  nano,
  fulfillmentMeta,
  ledger,
  agentId,
  signingSecret,
  baseUrl,
  reqHost,
  ensureStamp,
  commitStampWaiver,
  fetchImpl,
  rpcUrls,
}) {
  const paymentRef = `nano:${nano.hash}`;
  if (ledger && typeof ledger.findByRef === 'function') {
    const dup = rejectDuplicate(ledger.findByRef(paymentRef));
    if (dup) return dup;
  }

  const verified = await verifyNanoSend({
    hash: nano.hash,
    recipient: nano.recipient,
    amountRaw: nano.amountRaw,
  }, {
    fetchImpl: fetchImpl || globalThis.fetch,
    ...(rpcUrls ? { rpcUrls } : {}),
  });
  if (!verified.ok) {
    return {
      ok: false,
      status: verified.status || 400,
      error: verified.error || 'payment_invalid',
      message: verified.message || 'Nano verification failed',
    };
  }

  const stamp = await collectIngestStamp(ensureStamp);
  if (!stamp.ok) return stamp;

  const taskId = generateForeignTaskId();
  const receipt = await buildForeignReceipt({
    taskId,
    paymentRequired: {
      resource: verified.explorer_url,
      amount: verified.amountRaw,
      payTo: verified.recipient,
      network: 'nano',
      asset: 'XNO',
    },
    paymentResponse: {
      tx: verified.hash,
      payer: verified.sender,
      network: 'nano',
    },
    rail: 'nano',
    signingSecret,
    fulfillmentMeta,
    paymentExtra: {
      chain: 'nano',
      block_hash: verified.hash,
      amount_raw: verified.amountRaw,
      amount_xno: verified.amountXno,
      usd_estimate: verified.usd_estimate,
      explorer_url: verified.explorer_url,
      height: verified.height,
      confirmed: true,
      subtype: 'send',
    },
    routeOverride: {
      hub: 'nano',
      model: nano.description,
      provider: 'nano',
      resource: verified.explorer_url,
      chain: 'nano',
      description: nano.description,
    },
    agentId,
  });
  receipt.stamp = stampFields(stamp);

  return await commitForeignRow({
    receipt,
    ledger,
    agentId,
    payer: verified.sender,
    fulfillmentMeta,
    paymentRef,
    rail: 'nano',
    amount: verified.amountRaw,
    baseUrl,
    reqHost,
    stamp,
    commitStampWaiver,
    paymentView: {
      ref: paymentRef,
      rail: 'nano',
      chain: 'nano',
      amount: verified.amountRaw,
      amount_raw: verified.amountRaw,
      amount_xno: verified.amountXno,
      block_hash: verified.hash,
      usd_estimate: verified.usd_estimate,
      explorer_url: verified.explorer_url,
      collected: true,
    },
  });
}

async function commitForeignRow({
  receipt,
  ledger,
  agentId,
  payer,
  fulfillmentMeta,
  paymentRef,
  rail,
  amount,
  baseUrl,
  reqHost,
  stamp,
  commitStampWaiver,
  paymentView,
}) {
  if (!ledger || typeof ledger.append !== 'function') {
    return holdAfterStamp(stamp, baseUrl, 503, 'service_unavailable', 'service_unavailable', 'Ledger not configured');
  }

  const appended = await ledger.append(receipt, {
    payer,
    agentId,
    intentId: fulfillmentMeta?.intentId || null,
    attemptIndex: fulfillmentMeta?.attemptIndex ?? null,
  });
  if (!appended.ok) {
    return holdAfterStamp(stamp, baseUrl, 409, appended.code || 'append_failed', appended.code || 'append_failed', appended.reason);
  }

  if (stamp?.waived && typeof commitStampWaiver === 'function') {
    try { commitStampWaiver(); } catch { /* cap file must not fail a written row */ }
  }

  const taskId = receipt.task_id;
  const stampBook = await bookIngestStamp(ledger, { agentId, foreignTaskId: taskId, stamp });
  logger.info({
    taskId,
    agentId,
    paymentRef,
    rail,
    amount,
    hub: receipt.route.hub,
    model: receipt.route.model,
  }, 'foreign-x402: ingested');

  const verifyUrl = buildVerifyUrl(baseUrl, taskId, { reqHost });
  return {
    ok: true,
    status: 201,
    body: {
      task_id: taskId,
      agent_id: agentId,
      verify_url: verifyUrl,
      payment: paymentView || {
        ref: paymentRef,
        rail,
        amount,
        collected: true,
      },
      route: {
        hub: receipt.route.hub,
        model: receipt.route.model,
        resource: receipt.route.resource,
        job_kind: receipt.fulfillment?.intent?.job_kind ?? null,
        description: receipt.route.description || null,
      },
      foreign_x402: true,
      source: 'foreign_ingest',
      evidence: 'foreign_ingest',
      fulfillment: receipt.fulfillment || null,
      recorded_at: appended.entry.recorded_at,
      signature: receipt.signature || null,
      stamp_fee: String(STAMP_FEE_UNITS),
      stamp_fee_usd: '0.002',
      stamp_waived: stamp?.waived === true,
      stamp_payment_ref: stamp?.settlement?.paymentRef || null,
      stamp_task_id: stampBook.task_id,
    },
  };
}

export default {
  ingestForeignX402,
  normalizeIngestInput,
  parseX402V2PaymentResponse,
  normalizePaymentRequired,
  txHashFromPaymentRef,
  bookNetwork,
  validatePaymentRequired,
  validatePaymentResponse,
  extractRouteFromResource,
  buildForeignReceipt,
  buildPublicForeignIngestReceipt,
  generateForeignTaskId,
  buildOnChainVerify,
  getBaseProvider,
  resetBaseProvider,
  railFromNetwork,
  isEvmNetwork,
  parseForeignAuthNonce,
  parseSafeIndex,
  parseForeignSpend,
};
