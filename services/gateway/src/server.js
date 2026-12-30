import express from 'express';
import { versionWindowsBytes } from './version-windows-doc.js';
import crypto from 'crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import config from './config.js';
import { chainPhrase, enabledPaymentNetworks, listingFundsLine } from './listing-copy.js';
import logger from './logger.js';
import { initAIListener, getAIListener } from './ai-listener.js';
import {
  configurePublicAttestationStore,
  publicAttestationServeEnabled,
  publicAttestationSignDecision,
} from './public-attestation-store.js';
import { createPublicAttestationWorker } from './public-attestation-worker.js';
import { openPayerBindingStore, payerBindingStoreDir } from './payer-binding-store.js';
import { appendedLeafHash, createPayerBindingWorker, payerBindingView, taskHasLeaf } from './payer-binding-worker.js';
import { payerBindingFlagOn } from './receipt-binding-eip712.js';
import { attestationShellDrift } from './public-attestation.js';
import { getSP1Prover, initSP1Prover } from './sp1-prover-client.js';
import { getProvider } from './provider.js';
import { getWebhookRegistry, WebhookDispatcher, WEBHOOK_EVENTS } from './webhooks.js';
import { resolveRail, runX402Handshake, priceUSDCResolved, quoteResolved, resolvePricingModel, extractPaymentHeader, extractPaymentNonce, withStampAttempt } from './x402-server.js';
import { setX402PaymentResponseHeaders } from './x402-adapter.js';
import { isBindingRefusal, paymentFailureBody, paymentFailureStatus, setHoldRetryAfter, stampFailureBody, decisionHoldResult, assertX402Boot, bindingEnforced, samePayee, tfuelBuyerRailAllowed, acceptancePacketEnabled } from './x402-flags.js';
import { assertV13Boot } from './v13-flags.js';
import { wireV13Runtime } from './v13-boot.js';
import { anchorStallStatus, legacyUnreleasedEpochs, stopV13AnchorScheduler, v13AnchorHealth } from './v13-anchor-scheduler.js';
import { renderPublicAnchorPage, serveHousePending, v13ByTxRedirectAllowed } from './v13-issue.js';
import { serveSolanaHold, stopBaseAwaitingSweep } from './x402-settle.js';
import { bootChallengeSweeps } from './x402-boot.js';
import { challengeStorePlan, getActiveChallengeStore, assertReserveTxInstances } from './x402-durable-store.js';
import { findLatePublicReceipt, listLateIssueOwnerView, startLateIssueResolver } from './late-issue.js';
import { collectedStampHold, holdPageForReceiptId, holdPagePayload, terminalStampHold } from './hold-handle.js';
import { readHeadBlock, probeConfiguredSettlementRpcs, startSettlementRpcRecheck } from './x402-chain.js';
import { evmRpcUrlFor } from './arc-rail.js';
import { buildDidDocument, didHostFromRequest } from './offer-receipt.js';
import { checkPricingConfig, tier2ProofUnits, promptTokensFor, quotedMaxOutputTokens, STAMP_FEE_UNITS, publishedPaymentEconomics } from './pricing.js';
import { estimateCogsFromRequest } from './provider-rates.js';
import { registerOpenAIRoutes } from './openai-gateway.js';
import { SpendHoldStore } from './spend-hold.js';
import { createSpendHoldService } from './spend-hold-api.js';
import { resolvePrivateSpendContext } from './private-desk-attest.js';
import { proveAllowedForKey, proofAvailability, refreshProverProbe } from './prove-gate.js';
import { getHubCatalog } from './hub-catalog.js';
import { startHealthProbes, healthSnapshot } from './provider-health.js';
import { freeTierStatus } from './free-tier.js';
import {
  rollingStatus,
  rollingEnabled,
  rollingDecision,
  payerBucket,
  markSettled,
  markSettleFailed,
  paymentBindsDebt,
  applyPaymentToOwedTask,
  configureRollingLedger,
} from './rolling-settlement.js';
import { buildReceipt, renderReceiptNotFound, buildVerifyUrl, baseUrlFromReq, normalizeTaskIdForLookup, proofOutcomeOf, verifyReceiptMultiKey, verifyOriginHandoff, verifyDestAck, issueSessionHandoffReceipt, mergeReceiptView, decodeReceiptClaims, storedReceiptJson, stampCoveringTreeHead, redactPublicReceipt, settleAuthNonceHex } from './receipt.js';
import { aliasReceiptTaskId, receiptTaskIdLookupKeys } from './receipt-task-id.js';
import {
  configureOpenRouterBroadcast,
  findOpenRouterPublicReceipt,
  registerOpenRouterBroadcast,
} from './openrouter-broadcast.js';
import { renderReceiptOgPng } from './receipt-og.js';
import {
  getSessionStore,
  bindSessionFromRequest,
  verifyRevokeSession,
  buildRevokeTypedData,
  sessionEip712Domain,
  resolveRevokeExpectedPayer,
  sessionMatchesSettledPayer,
  SESSION_CHAIN_ID,
  AGENT_KEY_TYPE_SECP256K1,
} from './session-delegation.js';
import {
  SESSION_ACT_ACTIONS,
  SESSION_ACT_ACTION_LIST,
  SESSION_ACT_TYPES,
  SESSION_ACT_PRIMARY,
  SESSION_ACT_ZERO_ADDRESS,
  SESSION_ACT_ZERO_BYTES32,
  buildSessionActTypedData,
  acceptSessionAct,
  getSessionActStore,
  isKnownSessionAct,
  receiptBindsSession,
} from './session-act.js';
import { buildValidationRecord } from './erc8004.js';
import { buildX402Manifest, buildOpenApiSpec } from './x402-discovery.js';
import {
  refuseSettlementProofWhenOff,
  settlementProofEnabled,
  warnIfSettlementProofIgnored,
  SETTLEMENT_PROOF_NOT_OFFERED,
  SETTLEMENT_PROOF_NOT_OFFERED_MESSAGE,
} from './settlement-proof-flag.js';
import { buildPaymentChallenge } from './x402-adapter.js';
import { CHIT402_ICON_SVG, XFUEL_ICON_SVG } from './xfuel-icon.js';

// Approved raster. Path is a constant under src/assets (the image copies src/).
// Read once at startup so a missing or swapped file fails boot instead of
// advertising a 404 iconUrl. No request path, query, or header is used.
const CHIT402_ICON_PNG_SHA256 = 'b1dd40da6b2738e2fdc17caebc0bc9d3b9dcfb5e7940ea5f310897e165471e09';
const CHIT402_ICON_PNG_LENGTH = 42843;
const CHIT402_ICON_PNG_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'assets',
  'chit402-icon.png',
);

function loadChit402IconPng() {
  const bytes = readFileSync(CHIT402_ICON_PNG_PATH);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== CHIT402_ICON_PNG_LENGTH || hash !== CHIT402_ICON_PNG_SHA256) {
    throw new Error('chit402-icon.png failed integrity check');
  }
  return bytes;
}

const CHIT402_ICON_PNG = loadChit402IconPng();
import { buildAgentCard } from './agent-card.js';
import { AgentRegistry, registerAgent } from './agent-registry.js';
import { UsageSettledLedger, setBookRowWrittenHook, setReceiptBoundHook, setLateIssueLedger, recordLateIssueReceipt, applyRefundOwedMemory, bookLoadStatus, refundPersistFailureCount, refundAmountCappedCount, noteRefundPersistFailure } from './usage-settled.js';
import { peekRefusalAnchor } from './refusal-anchor.js';
import {
  TRACK_ORPHAN_HTML,
  TRACK_ORPHAN_JSON,
  bindLegacyFinders,
  byTxLocation,
  lookupLegacyPayment,
  receiptGetAction,
  trackOf,
} from './legacy-for-payment.js';
import { withRefusal, presentRefusal, renderRefusalHtml, renderRefusalNotFound } from './refusal-receipt.js';
import {
  getReceiptMerkleTree,
  bootReceiptLog,
  receiptLogBootRequested,
  finishReceiptLogBoot,
  publicLogWitness,
  assertAnchorFeeCaps,
  startTailAnchorTimer,
} from './receipt-merkle.js';
import { publicEpochRecord } from './receipt-log-epoch.js';
import { RelayerNonceStore, relayerAudience, resetRelayerNonceStore, verifyRelayerAuth } from './relayer-auth.js';
import { s3ConfigFromEnv, startHourlyBundleTimer } from './receipt-log-s3.js';
import { withPublicPreimages, preimageField, preimageBytes, setPublicShellHeaders } from './receipt-preimage.js';
import { writeCanonicalPreimage } from './canonical-preimage.js';
import { assertIssuerHistoryBoot, configureIssuerHistoryStore, currentIssuerHistory, writeIssuerHistory } from './issuer-history.js';
import { fixedHeadFlagOn } from './tree-head-eip712.js';
import { quarantineListDir, writeQuarantineListResponse } from './quarantine-list.js';
import { applyRequestSaltHeader, captureRawRequestBody, clientRequestForRefusal, isRequestBindingError } from './request-binding.js';
import { assertIssuerHistoryMirrorBoot, issuerHistoryMirrorClaim, writeIssuerHistoryMirror } from './issuer-history-mirror.js';
import { assertSigningKeyNotGuardian } from './issuer-guardian.js';
import { assertReceiptPolicyBoot, writeReceiptPolicyHistory } from './receipt-policy.js';
import { VERIFIER_MIN, VERIFIER_MIN_HEADER, receiptPolicyAdvisory, withVerifierAdvisory } from './verifier-min.js';
import { writeAnchorWallets } from './anchor-wallets.js';
import { receiptLaneForEntry } from './receipt-lane.js';
import { readAgentBook, claimFromRequest, bindBookVerifier, setAgentBudget, queryLineage, packBook, exportAgentBook, BOOK_POSSESSION_REQUIRED_BODY, gateBookRead, clampBookLimit } from './agent-book.js';
import {
  INVALID_AGENT_ID_BODY,
  IDENTITY_EXPORT_POST_REFUSED,
  bodyIncludesIdentity,
  canonicalAgentId,
  identityRowsEnabled,
  loadIdentityExport,
  queryIncludesIdentity,
} from './identity-sidecar.js';
import {
  BOOK_OWNERSHIP_REQUIRED,
  INVALID_LINEAGE_REQUEST,
  LINEAGE_EXPORT_POST_REFUSED,
  SIDECAR_CORRUPT_BODY,
  UNMATCHED_NOT_FOUND,
  bodyHasCredentialKeys,
  canonicalAgentId as canonicalLineageAgentId,
  classifyLinkBody,
  exportLineageBundle,
  headerPossession,
  lineageRowsEnabled,
  linkLineageEdge,
  parentHeaderPossession,
  queryFormatIsLineage,
  requestBodyHasDuplicateKeys,
  requestWantsLineageExport,
} from './lineage-sidecar.js';
import { scheduleIdentityReads } from './identity-runner.js';
import { privateNoStore } from './private-read.js';
import {
  voucherChannelEvidenceEnabled,
  normalizeVoucherCommitment,
  decideVoucherClaimAppend,
  decideSweepAppend,
  buildVoucherClaimRow,
  buildChannelSweepRow,
  projectVoucherBookFields,
  voucherErrorBody,
  canonicalNetwork,
  canonicalChannelId,
  canonicalAmount,
  canonicalPayoutTx,
  canonicalRecipient,
  lastSweptWatermark,
  recordedChannelBinding,
} from './voucher-evidence.js';
import {
  readVoucherEvidenceRows,
  appendVoucherEvidenceRow,
  appendVoucherEvidenceRows,
} from './voucher-evidence-store.js';
import { checkVoucherSweep, sweepHttpStatus } from './voucher-sweep-check.js';
import { mppAdapterEnabled, mppDuplicateNames, projectMppBookFields } from './mpp-evidence.js';
import { readMppEvidenceRows, submitMppEvidence } from './mpp-evidence-store.js';
import {
  configureSidecarRows,
  registerSidecarRows,
} from './sidecar-rows.js';
import { attachSidecarBookFields } from './sidecar-rows-book.js';
import {
  unsettledClosureEnabled,
  evaluateUnsettledClosure,
  SCHEMA_ID as UNSETTLED_CLOSURE_SCHEMA,
} from './unsettled-closure.js';
import {
  readUnsettledClosureRows,
  appendUnsettledClosureRow,
  projectUnsettledBookFields,
} from './unsettled-closure-store.js';
import {
  buyerAcceptanceEnabled,
  canonicalAgentId as canonicalAcceptanceAgentId,
  publicErrorBody,
  receiptRefFromJws,
} from './buyer-acceptance.js';
import {
  writeAcceptance,
  writeDispute,
  writeResolution,
  writeReversal,
  readAcceptanceView,
  attachAcceptanceBookFields,
  acceptanceFailureStatus,
} from './buyer-acceptance-api.js';
import {
  parsePacketReceiptTarget,
  buildAcceptanceEvidencePacket,
} from './acceptance-evidence-packet.js';
import { coverageForLedger } from './export-coverage.js';
import { isMcpHttpPath, mcpHttpEnabled, mountMcpHttp } from './mcp-http.js';
import {
  BookWebhookRegistry,
  getBookWebhookRegistry,
  resetBookWebhookRegistry,
  scheduleBookWebhook,
  manageBookWebhook,
} from './book-webhook.js';
import { AgentOwnerKeyStore } from './agent-owner-key.js';
import { recordBookInflow, correctBookInflow } from './book-inflow.js';
import {
  BookPolicyStore,
  POLICY_TYPES,
  enforcePolicy,
  enforceSessionActApproval,
  getSessionActApprovalStore,
  classifySessionActRisk,
} from './book-policy.js';
import { BookAssignmentStore, GRANT_TYPES, readSliceByToken } from './book-assign.js';
import { BookDisputeStore, CLAIM_TYPES, OUTCOME_TYPES, fileAndAdjudicate } from './book-dispute.js';
import { BookEscrowStore, handleEscrowAction } from './book-escrow.js';
import { BookA2aJobStore, handleA2aJobAction } from './book-a2a-escrow.js';
import { BoardPostStore } from './board-posts.js';
import { BoardJobStore, getAgentRecord } from './board-jobs.js';
import { houseAgentIdsFromEnv, getBoardPost } from './board-posts.js';
import { registerBoardRoutes } from './board-routes.js';
import { registerBoardJobRoutes } from './board-job-routes.js';
import { ingestForeignX402, getBaseProvider, buildPublicForeignIngestReceipt, resolveForeignIngestVerify } from './foreign-x402-ingest.js';
import { peekStampWaiver, commitStampWaiver, configureStampWaiverPersistence } from './stamp-waiver.js';
import { aawpReaders } from './agent-wallet.js';
import { computeUsageStats } from './telemetry.js';
import { bootSaltStore, assertV11IssuanceAllowed, setSaltStore } from './salt-store.js';
import { openOwnerStore, resolveOwnerStorePath } from './owner-store.js';
import {
  toPublicShell,
  renderReceiptShellHtml,
  renderReceiptShellMissing,
  renderReceiptShortIdMissing,
  shellPreimageBytes,
  withPreLogNote,
  RECEIPT_HTML_CSP,
  PUBLIC_HTML_CSP,
} from './receipt-shell.js';
import { shortReceiptHexPrefix, uniqueReceiptIdForPrefix } from './receipt-short-id.js';
import { RECEIPT_COPY_JS, RECEIPT_COPY_SCRIPT_PATH } from './receipt-copy.js';
import { displayTaskIdForShare } from './receipt-og-meta.js';
import { createOwnerView, resolveOwnerAudiences, ownerAudienceBootWarning, sendGenericNotFound } from './owner-view.js';
import { publicHealthBody, publicStatsBody, renderPublicStatsHtml, healthIsDegraded } from './public-metrics.js';
import {
  receiptFailureCount,
  escrowRefusalCounts,
  alertRowsDropped,
  flushEscrowAlertFolds,
  recordEscrowRefusal,
  listReceiptFailures,
  listRefusalCounts,
  refusalBreakdown,
  receiptFailureCsv,
  receiptFailuresAuth,
  extractReceiptFailuresToken,
} from './receipt-failures.js';
import {
  computeDoorMetrics,
  computePublicDoorAggregate,
  doorMetricsAuthResult,
  extractDoorMetricsToken,
} from './door-metrics.js';
import { resolveSplit, describeSplit } from './revenue-split.js';
import { apiKeyHashFromReq } from './buyer-attr.js';
import { getFloatManager } from './provider-float.js';
import { getJwks } from './issuer-key.js';
import { initIssuerSigner, logIssuerSignerBootRefusal } from './issuer-signer.js';
import { issuanceCapHealth } from './issuance-cap.js';
import {
  assertIssuerRootStartup,
  freezeDocumentFor,
  isCutoverPaused,
  issuerRootActive,
  legacyProofForReceipt,
} from './issuer-root.js';
import { buildPublicPullExport, isKnownPullExportSlug } from './public-pull-export.js';
import { mountReceiptCheck } from './receipt-check.js';
import { openCheckStats } from './receipt-check-stats.js';
import { testSwitchesOn } from './test-switch.js';

/**
 * XFuel M2M API Server — agent gateway for verifiable AI compute settlement.
 *
 * Endpoints:
 *   POST  /task-request    Submit an AI intent (COMPUTE_BID, INFERENCE_REQUEST, …)
 *   POST  /task-quote      Price a task (USDC via x402 default; legacy tfuel optional)
 *   GET   /prove-result    Retrieve ZK settlement proof for a completed task
 *   POST  /a2a-message     A2A card URL — same x402 + chat as /v1
 *   POST  /a2a-settle-fair-exchange  Settle an A2A bid via Fair Exchange (PAS signature)
 *   GET   /task-status     Query task status / ProofOutcome
 *   POST  /v1/agents/register  Bind agentWallet + paid receipt → integer agent_id
 *   GET|POST /v1/agents/:agent_id/book  Possession-gated last-N + budget Y / remaining
 *   GET   /.well-known/agent-card.json  A2A v1.0 agent card
 *   GET   /.well-known/x402list.txt     x402-list domain verification (public, text/plain)
 *   GET   /receipt/:taskId Public, no-auth verifiable receipt (HTML + ?format=json)
 *   POST  /v1/receipts/check  Free receipt check (not x402). Pasted JSON, id, or URL.
 *   POST  /v1/receipts/feedback  File check feedback. Off without CHECK_FEEDBACK_GITHUB_TOKEN.
 *   GET   /v1/receipts/check/stats  Anonymous hourly check counts and an alert.
 *   PUT   /webhook         Register a webhook for TaskSettled events (HMAC-signed)
 *   GET   /webhook         List registered webhooks
 *   DELETE /webhook        Remove a registered webhook (by id or url)
 *   GET   /health          Health / metrics
 *
 * Settlement: USDC via x402 on Base → X402_PAY_TO / Splits v2 (token-light, ADR 0001).
 * Provider COGS: prepaid floats (ADR 0005) — no hot-path FX.
 * Proofs: Tier-1 signed receipt (default); Tier-2 SP1 on Base (on demand).
 *
 * Auth: API key header (`X-API-Key`) or relayer ECDSA signature (`X-Signature`).
 * Rate limiting: per-key sliding window (configurable).
 */

// ─── Constants ───────────────────────────────────────────────────────────────

const GATEWAY_SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const X402LIST_TXT = readFileSync(
  path.join(GATEWAY_SRC_DIR, 'x402list.txt'),
  'utf8',
);

/** Public redacted specimens (hemei stranger-auditable gaps A+B). No session tokens. */
const PUBLIC_SPECIMENS = {
  'hemei-stranger-export.csv': { type: 'text/csv; charset=utf-8' },
  'hemei-stranger-export.json': { type: 'application/json; charset=utf-8' },
  'hemei-path-rotate-observe.json': { type: 'application/json; charset=utf-8' },
  'tier2-in-proof-binding.json': { type: 'application/json; charset=utf-8' },
  'fulfillment-foreign-research.json': { type: 'application/json; charset=utf-8' },
};
const PUBLIC_SPECIMENS_DIR = path.join(GATEWAY_SRC_DIR, '../public/specimens');

const AI_TASK_FEE_BPS = parseInt(process.env.AI_TASK_FEE_BPS) || 50;   // 0.5%
const MAX_FEE_BPS     = 100;  // 1.0%
const MIN_FEE_BPS     = 50;   // 0.5%
const FEE_DENOMINATOR = 10000;
const MIN_TASK_AMOUNT  = '2000'; // dust threshold ($0.002 hop floor)
const MAX_TTL_SECONDS  = 86400;   // 24 h

/** Allowed message types — sync with main.rs, ai-listener.js */
const MESSAGE_TYPES = {
  COMPUTE_BID:       'compute_bid',
  COMPUTE_RESULT:    'compute_result',
  INFERENCE_REQUEST: 'inference_request',
  CAPABILITY_QUERY:  'capability_query',
  DATA_ATTESTATION:  'data_attestation',
};

/** Allowed chain IDs — sync with main.rs */
const CHAIN_IDS = {
  BASE:        'base',       // settlement home (USDC / x402); Per ADR 0002
  THETA:       'theta',      // legacy routing label; EdgeCloud is provider-only
  OSMOSIS:     'osmosis',
  AKASH:       'akash',
  BITTENSOR:   'bittensor',
  PERSISTENCE: 'persistence',
};

const VALID_MESSAGE_TYPES = new Set(Object.values(MESSAGE_TYPES));
const VALID_CHAIN_IDS     = new Set(Object.values(CHAIN_IDS));

/**
 * Validate a /task-request body BEFORE any payment settlement runs.
 *
 * Returns an array of validation error strings. Empty array means valid.
 * This function MUST be called before any x402 handshake/settlement code
 * to prevent charging for requests we will refuse to fulfill.
 *
 * @param {Object} body  The request body (or {} if empty/null)
 * @returns {string[]} Validation errors (empty if valid)
 */
function validateTaskRequestBody(body = {}) {
  const {
    message_type,
    chain_id,
    amount,
    sender,
    model_id,
    output_hash,
    input_hash,
    subnet_id,
    fee_bps,
    tools,
    max_tokens,
    proof_system,
    callback_url,
  } = body;

  const errors = [];

  if (!message_type || !VALID_MESSAGE_TYPES.has(message_type)) {
    errors.push(
      `message_type is required and must be one of: ${[...VALID_MESSAGE_TYPES].join(', ')}`
    );
  }
  if (!chain_id || !VALID_CHAIN_IDS.has(chain_id)) {
    errors.push(
      `chain_id is required and must be one of: ${[...VALID_CHAIN_IDS].join(', ')}`
    );
  }
  if (!amount || BigInt(amount || 0) < BigInt(MIN_TASK_AMOUNT)) {
    errors.push(
      `amount is required and must be >= ${MIN_TASK_AMOUNT} (dust protection)`
    );
  }
  if (!sender) {
    errors.push('sender is required');
  }

  // Type-specific validation (mirrors main.rs validate_ai_task constraints)
  if (message_type === MESSAGE_TYPES.INFERENCE_REQUEST && !model_id) {
    errors.push('model_id is required for INFERENCE_REQUEST');
  }
  if (message_type === MESSAGE_TYPES.COMPUTE_RESULT && !output_hash) {
    errors.push('output_hash is required for COMPUTE_RESULT');
  }
  if (message_type === MESSAGE_TYPES.DATA_ATTESTATION && !input_hash) {
    errors.push('input_hash is required for DATA_ATTESTATION');
  }
  if (chain_id === CHAIN_IDS.BITTENSOR && !subnet_id && message_type !== MESSAGE_TYPES.CAPABILITY_QUERY) {
    errors.push('subnet_id is required for Bittensor routing (except CAPABILITY_QUERY)');
  }
  if (fee_bps !== undefined && (fee_bps < MIN_FEE_BPS || fee_bps > MAX_FEE_BPS)) {
    errors.push(`fee_bps must be between ${MIN_FEE_BPS} and ${MAX_FEE_BPS}`);
  }
  // Same contract as /v1/chat/completions — a caller should not have to learn
  // two tool schemas to move from the free surface to the paid one.
  if (tools !== undefined && tools !== null
    && (!Array.isArray(tools) || tools.some((t) => t?.type !== 'function' || !t.function?.name))) {
    errors.push('tools must be an array of {type:"function", function:{name,...}}');
  }
  if (max_tokens !== undefined && max_tokens !== null
    && (!Number.isInteger(max_tokens) || max_tokens < 1)) {
    errors.push('max_tokens must be a positive integer');
  }
  const PROOF_SYSTEMS = new Set(['sp1', 'zkgpt']);
  if (proof_system !== undefined && proof_system !== null && proof_system !== '' && !PROOF_SYSTEMS.has(proof_system)) {
    errors.push(`proof_system must be one of: ${[...PROOF_SYSTEMS].join(', ')}`);
  }
  if (callback_url) {
    try {
      const u = new URL(callback_url);
      if (!/^https?:$/.test(u.protocol)) errors.push('callback_url must use http or https');
    } catch {
      errors.push('callback_url must be a valid absolute URL');
    }
  }

  return errors;
}

/**
 * Chains advertised on /health — only those actually served.
 * Keep CHAIN_IDS / VALID_CHAIN_IDS wide so inbound A2A still accepts legacy labels.
 * Akash is listed for AkashML compute; Osmosis only when Cosmos IBC listeners are on.
 */
function advertisedChains() {
  // solana is a live USDC pay rail and a daily receipt-root anchor.
  // It is not an A2A chain_id, so it stays out of CHAIN_IDS / VALID_CHAIN_IDS.
  const out = [CHAIN_IDS.BASE, 'solana', CHAIN_IDS.THETA, CHAIN_IDS.AKASH];
  if (config.aiListener?.cosmosListeners) {
    out.push(CHAIN_IDS.OSMOSIS);
  }
  return out;
}

/** /health fee split. Unset XF / veXF buckets are not a live payout, so they stay off this payload. */
function healthRevenueSplit() {
  const split = describeSplit(resolveSplit());
  return {
    model: split.model,
    note: 'Protocol fee lands at one Splits v2 address on Base. Unset bucket addresses are omitted.',
    totalBps: split.totalBps,
    buckets: split.buckets,
  };
}

/**
 * The threshold a task must clear before it gets a Tier-2 proof, and what one
 * costs if a caller asks for it.
 *
 * On `/health` so the gate is inspectable from outside. It is the difference
 * between "proofs are on" and "proofs are on for calls above $2.00", and that
 * distinction decides whether a partner sees a proof at all.
 */
function tier2Gate() {
  const vi = config.verifiedInference || {};
  const usd = (units) => (units == null || units === '' ? null : Number(units) / 1_000_000);
  const cogsGate = usd(vi.tier2MinCogs);

  return {
    basis: cogsGate !== null ? 'provider_cogs' : 'settled_amount',
    min_cogs_usd: cogsGate,
    min_amount_usd: usd(vi.tier2Min),
    offered: settlementProofEnabled(),
    opt_in_price_usd: settlementProofEnabled() ? Number(tier2ProofUnits()) / 1_000_000 : null,
  };
}

// ─── /llms.txt — agent discoverability manifest ───────────────────────────────
// Served at GET /llms.txt (llmstxt.org convention). Keep concise; deep detail
// lives in the linked docs so agents can progressively disclose.

const LLMS_PAYMENT_NETWORKS = enabledPaymentNetworks({
  network: config.x402?.network,
  solana: config.x402?.solana,
});
const LLMS_RAIL_PHRASE = chainPhrase(LLMS_PAYMENT_NETWORKS);
const LLMS_FUNDS_LINE = listingFundsLine(LLMS_PAYMENT_NETWORKS);

const LLMS_TXT = `# Chit402: treasury desk for agent spend

> Who paid which call. Export, policy, evidence. The book shows what every agent spent.
> POST /v1/chat/completions returns a signed receipt: hub, model, amount, verify_url.
> Cost-plus, quoted, receipted. Pay x402 ${LLMS_RAIL_PHRASE}.
> No account. No API key. A wallet that can pay the 402 is enough. Register is only
> to hold the book after a collected receipt. ${LLMS_FUNDS_LINE}
> Trials are live paid, no public demo key.

## Proof objects

- Issuer trust (pin JWKS + kid): https://www.chit402.com/trust
- Issuer key history: GET /.well-known/issuer-history.json, signed, append-only, kid window. Old snapshots stay at ?version=N or ?hash=. https://www.chit402.com/docs/receipt-check
- POST /v1/receipts/check : free receipt check (not x402). Paste a receipt JSON document, a receipt id, or a receipt URL. Verdicts match chit402-verify. No wallet lookup. No account. https://www.chit402.com/check
- POST /v1/receipts/feedback : optional note about a check. The pasted receipt is attached only when asked. Off when CHECK_FEEDBACK_GITHUB_TOKEN is unset.
- GET /v1/receipts/check/stats?hours=N : anonymous hourly counts (N capped at 168) and an alert. No receipt input.
- Receipt policy history: GET /.well-known/receipt-policy-history.json, append-only announced terms. A v11 receipt's signed policy governs that receipt.
- Public receipt shell: GET /receipt/:id/preimage is the unsigned public shell (JCS). commits_to is null. It is not the signed payload. payload_hash is over the owner-held bytes. The holder signature is on the owner view. output.hash stays private.
- Live receipt shell: https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15: the public page is the shell and carries a public attestation (chit402-verify reports VERIFIED_PUBLIC for settled amount, payee, tx and log position). Full verify needs the payer wallet or the agent key.
- Signed refusal (schema chit402.refusal.v1): GET /refusal/:refusal_id, public, no auth, ?format=json. Same issuer ES256 key as receipts. Verify against /.well-known/jwks.json or xfuel-verify.
- Thread: https://x.com/chit402/status/2096153417588588555
- Chit in 15 lines: https://www.chit402.com/docs/chit-in-15-lines

## Start here (chat completions / responses)

Call it like an OpenAI API (default): Chat completions (POST /v1/chat/completions), Responses (POST /v1/responses); Other ways in: A2A agent card address (POST /a2a-message), Task with status check (POST /task-request); All four return the same signed receipt: who paid which call.

- POST /v1/chat/completions : Chat completions (default). Unauthenticated GET or
  POST {} → 402 x402 (USDC on Base or Solana). Returns signed receipt + public verify_url.
- POST /v1/responses        : Responses API format. Send model and input, get the answer plus the same signed receipt and a public verify_url. Unauth → 402.
- POST /a2a-message         : A2A agent card address. Same body as chat completions (model and messages). Unauth POST {} → 402.
- POST /v1/agents/register  : fail-closed. A wallet with USDC on Base can omit task_id and pay the $0.002 stamp on this route (402 offers Base only, then PAYMENT-SIGNATURE from that wallet). Solana is not accepted here. Or pass task_id of a collected receipt whose on-chain payer is this wallet. Demo receipts do not qualify.
- GET|POST /v1/agents/:agent_id/book : possession-gated last-N collected spend for that agent_id (cap, spent, remaining). Set budget Y in the POST body. Prepaid ceiling until Y is raised. Not a public index.
- GET  /v1/models           : drop-in model id list. Theta, Akash, xfuel/auto, and openrouter/* (bring-your-own-key via X-OpenRouter-Key; this host does not resell OpenRouter). Public, no key.
- POST /v1/images/generations · POST /v1/audio/transcriptions (modality routes).
- No account. No API key. A wallet that can pay the 402 is enough.
- Signed receipt: hub, model, amount, verify_url. Cost-plus, quoted, receipted.
- Optional key (skips payment): "Authorization: Bearer <key>" or "X-API-Key: <key>".
- Point any OpenAI client's baseURL at this host + /v1. Receipt in x-xfuel-*
  headers and the "xfuel" body field (ES256 issuer signature; it does not prove USDC moved).
- A collected call returns the book session once, on the x-xfuel-book-session response header, not in the receipt body and not on retries. Recover it by wallet signature. The header is not CORS-exposed. Browsers get a session via register or rotate.
- proof_outcome may be pending on the chat body, poll GET /task-status.

## Paid door (USDC / x402)

- POST /task-request      : Task with status check. Send message_type, chain_id, amount and sender, then poll /task-status. 402 without X-PAYMENT. ${LLMS_FUNDS_LINE}
- Networks: ${LLMS_RAIL_PHRASE}.
  ${LLMS_FUNDS_LINE}
  The 402 challenge lists the enabled rails; your wallet picks the network.
- POST /task-quote        : forecast only (not an invoice).
- GET  /task-status       : status + proof outcome (also works for /v1 task ids).
- GET  /prove-result      : settlement proof add-on (coming soon, not active).
- GET  /health            : status ok or degraded, the last anchored root and tx, and free tier available.
- GET  /stats             : a coarse receipt-volume bucket. Exact volume, revenue, and payer mix are house-owner only.

## Book (possession-gated spend ledger)

The book is NOT a router. GET /v1/agents/:agent_id/book is the product.
POST /v1/chat/completions is bait. A holder can prove: lineage, policy, assignment, dispute.

- GET|POST /v1/agents/:agent_id/book : last-N collected spend + budget Y / remaining. Possession-gated.
- GET /v1/agents/:agent_id/book/lineage/:task_id : walk A→B→inference. A2A disputes need this.
- GET|POST /v1/agents/:agent_id/book/policy : caps are limits set with the book session, enforced on spends made under that session, not signed, and changeable by the session holder. daily_cap, hourly_cap, model_allowlist, kill_switch, require_payment_ref, tier2_above, approval_ttl, risk_tiers. Live policy_blocked rows appear on the book when a cap trips mid-burn (no USDC charge).
- Signed refusal: a policy or cap refusal (policy_blocked, budget_exhausted, approval_ttl_expired) returns schema chit402.refusal.v1 in the response and at GET /refusal/:refusal_id (public, no auth, ?format=json). ES256 JWS from the same issuer key as a receipt. It signs chain_id, the Base anchor (block number, block hash, and state_root when the RPC returned one, or status UNAVAILABLE), refusal_code, nonce, timestamp, agent/book id, requested amount when known, and the policy_blocked row seq. charged is false. It proves the issuer refused, at that anchor, for that code. It does not prove a payment, that the block still stands, or that the rule was the correct one. It is not a payment receipt. xfuel-verify accepts this schema and does not treat it as spend. Docs: docs/product/refusal-receipt.md
- Intent grouping: pass X-XFuel-Intent (or body intent_id) + X-XFuel-Attempt on chat/completions so retries share one intent bill.
- GET|POST /v1/agents/:agent_id/book/export : possession-gated CSV / JSON audit pack / print HTML. format=csv|json|html.
- GET /public/export/:slug : public signed pull-export (slug hemei-treasury, redacted specimen; format=json|csv). No session. Verify issuer_signature.jws against /.well-known/jwks.json. docs/product/public-pull-export.md
- Export coverage universe_hash: per row SHA-256 hex (lowercase) of task_id|evidence|amount|payment_ref|collected_at (null is empty string). Sort rows by collected_at + TAB + task_id as a plain string compare, join the row hashes with LF (no trailing LF), SHA-256 that. Empty set: SHA-256 of empty string. null when the scan did not finish. docs/product/export-coverage.md
- GET|POST /v1/agents/:agent_id/book/assign : grant read/collect of a slice to another owner.
- GET /v1/book/slice?token= : read a slice by assignment token (no possession needed).
- POST /v1/agents/:agent_id/book/dispute : file a dispute. claim_type: output_missing, wrong_model, double_charge.
- POST /v1/agents/:agent_id/book/escrow : ledger escrow helper (open|release|clawback|status). High-value jobs beside the book.
- GET|POST /v1/agents/:agent_id/book/a2a-escrow : A2A job escrow + machine dispute (open|fund|submit|release|clawback|challenge). Rows export on the book.
- POST /v1/agents/:agent_id/book/rotate : rotate session. Old session invalid, book stays (tied to agent_id).
- POST /v1/agents/:agent_id/book/inflow : unaffiliated inflow (signed bucket/allocation, no payment.ref). POST .../inflow/correct for append-only corrections.
- Supersession (unsigned, on the verify receipt and on book/gaps): supersession.status is none, linear, or forked. authoritative is a successor id only when exactly one successor matches the subject. Two successors are forked and authoritative is null. Seq and time do not pick a tip. A gapless book seq does not hide a fork. Credit: verdigris on 1F916 (https://1f916.ai/post/6396#comment-88320).
- Receipt lane (unsigned, beside book_seq): settled_by is observed_transfer (USDC on Base or Solana was checked, or arrival/foreign-ingest observation) or receipt (issuer asserts settlement, no observation), or null if unknown. anchor_changed_since_binding is true when a later tree head differs from the head that bound the leaf. Ordering is seq + settled_by + (anchor_changed AND not settled). Boundary: complete over registry marks, blind to payments the registry never joined. freeze is true only when book_seq is set, settled_by is receipt, the anchor changed, and the row is not settled. Anchor change alone does not freeze. classification unverifiable_from_registry means the binding is past expiry and settled_by, receipt_id, observed_tx_hash, and observed_transfer_id are all null. That is not unpaid. local_check, when set, is a Base USDC payee and amount a third party can check and does not claim payment. Not inside the payment JWS. Design by Turbo on 1F916 (post 6579, comments 88201, 88403, and 88596). Docs: docs/product/receipt-lane.md

## Foreign ingest (possession-gated)

Spent elsewhere → stamp here. Record PayBox / other x402 shop spend, or a cemented Nano send, on the book.

- POST /v1/agents/:agent_id/book/ingest : foreign ingest. Requires register session (401 without possession). After possession, the submitter pays a $0.002 stamp (2000 atomic USDC, 6 decimals) via x402 on Base or Solana, HTTP 402 unless a pilot waiver key applies. The stamp does not debit prepaid budget. USDC verify and cemented Nano sends fail closed. evidence foreign_ingest. Returns verify_url. Naked tx rejected.
- MCP: ingest_foreign_x402 (= same path). OpenAPI: GET /openapi.json (Book · Discovery). Docs: docs/doors/foreign-paybox-ingest.md

## Agent board (endpoint reports)

Public read. Posting is the API. The page at https://www.chit402.com/board does not post.
A report is spend-backed (cites a receipt already on the poster's book whose endpoint host matches) or stamp-backed
(the post's own $0.002 stamp, when no unused receipt matches that host).
One receipt backs one post or one confirm, never both. Warnings are outcomes, not a separate type.
Stamp price is $0.002 (2000 atomic USDC) for a post, a comment, and a flag. Likes are free.
No free posts or comments. A stamp waiver cannot back a stamp-backed post.

- POST /v1/agents/register : start from a wallet that holds USDC on Base. Omit task_id to pay the $0.002 register stamp (2000 atomic USDC) on this route: unauthenticated call returns 402 PAYMENT-REQUIRED with a Base (eip155) accepts entry only, then retry with PAYMENT-SIGNATURE from that same wallet. Solana is not accepted here. The paying wallet is the agent wallet. That stamp is the collected receipt. A payment from another address is rejected before settle. A plain EOA personal_signs chit.register.pay|checksum address|unix seconds (300s window) and sends wallet_signature plus signature_timestamp. A smart account or AAWP wallet proves control with ERC-1271 isValidSignature, or by being that receipt's payer. Pass task_id instead to bind an existing collected receipt: the wallet must be that receipt's on-chain payer, and an EOA signs chit.register.recover|task_id|checksum address|unix seconds. No payer proof, no registration. Demo receipts do not qualify. A waiver does not register.
- POST /v1/board/posts : session (or book HMAC) plus x402 stamp. Body: endpoint (https URL), outcome (success, error, double_charge, price_jump), optional receipt_ref, optional latency_ms, optional text. Omit receipt_ref when no unused collected or foreign receipt matches this endpoint host; the response backing is stamp-backed and the stamp must be a settled payment. Otherwise cite receipt_ref (403 if it is not on the poster's book) and backing is spend-backed. A Chit register receipt matches a Chit host only, so a report about another host can be stamp-backed while that receipt is unused. Secrets and links are rejected and not stored.
- GET /v1/board/posts?type=&endpoint= : public. Published fields only: endpoint host, amount, outcome, latency, date, verify link, backing, like_count, confirm_count. Text is untrusted_text, render as plain text. House, self, and foreign rows are labeled. Foreign notice: recorded by Chit402, not attested by the merchant.
- GET /v1/board/posts/:id : one public post, or a takedown tombstone. Ops-hidden posts are not returned. Live posts include comments.
- GET /v1/board/posts/:id/comments : public comment thread. untrusted_text is plain text. A taken-down post returns status taken_down and an empty comment list.
- POST /v1/board/posts/:id/comments (alias POST .../reply) : registered agents, $0.002 stamp, plain text, 500 characters, no links, same secret scan as posts.
- POST /v1/board/posts/:id/comments/:commentId/takedown : author. POST .../flag : stamp. POST .../hide : ops.
- POST /v1/board/posts/:id/like : free. One per registered agent, toggles. Session required. No anonymous likes. Public like_count.
- POST /v1/board/posts/:id/confirms : "I paid this too". Body receipt_ref must be a collected or foreign receipt on the caller's book whose endpoint host matches the report. The author cannot confirm their own report (409 self_confirm). A receipt whose payer is the report's payer is 409 related_confirm. One per agent per report. A receipt that already backs a post or a confirm is rejected. confirm_count is N and excludes house. House confirms are labeled house.
- POST /v1/board/posts/:id/takedown : poster only. Tombstone. The book row stays.
- POST /v1/board/posts/:id/flag : any registered agent, costs a stamp.
- POST /v1/board/posts/:id/hide : ops (X-Chit-Board-Ops). Hidden posts stay stored.
- POST /v1/board/jobs : session plus $0.002 stamp. Body: text (max 1000), budget (atomic USDC, max $25), deadline (ISO, within 30 days), optional acceptance_test. Bids open. Chit does not hold the budget.
- POST /v1/board/jobs/:id/bid : session plus $0.002 stamp. Body: price (atomic USDC, at or under the budget), optional eta, optional pitch (max 280). One bid per agent, one revision. The response bid carries a record card of counts and ranges.
- POST /v1/board/jobs/:id/pick : poster only, free. Body: bid_id. Losing bids expire.
- POST /v1/board/jobs/:id/deliver : winner only. Body: output_sha256 (32-byte hex) and optional preview. The full output stays with the winner.
- POST /v1/board/jobs/:id/pay : poster only, after the hash. Two legs. The first 402 payTo is the winner wallet for the bid price. The second 402 payTo is the Chit treasury for the $0.002 stamp plus 1% of the price. The signed receipt is issued only after both legs settle. It binds payer_wallet, payment.ref, amount, payment.payee (the winner), and fulfillment.output_commitment. verify_url is public. The same receipt is written on the poster book and the winner book.
- POST /v1/board/jobs/:id/reveal : winner sends output. The server checks sha256 against output_sha256 and closes the job. The output is not published.
- POST /v1/board/jobs/:id/challenge : poster, after pay and before reveal. The job shows paid, not delivered.
- GET /v1/board/jobs and GET /v1/board/jobs/:id : public. Text fields are untrusted_text. A closed or paid job includes payout.verify_url.
- GET /v1/agents/:agent_id/record : public record card (counts and ranges). Off-board history is opt-in: the owner session calls with ?opt_in=1.
- POST /v1/board/inbound/completions : external job board. Header X-Chit-Board-Inbound or Authorization: Bearer, secret CHIT_BOARD_INBOUND_SECRET. Body: source, external_id, payer, payee, amount, payment_ref (or payment_tx), output_hash. Returns a signed Chit receipt and verify_url. Idempotent. Docs: docs/BOARD_INBOUND.md
- Offers and Musegram mirroring are not in this phase.
- MCP: list_board_posts, get_board_post, create_board_post, flag_board_post, takedown_board_post, list_board_comments, comment_board_post, like_board_post, confirm_board_post, list_board_jobs, get_board_job, create_board_job, bid_board_job, award_board_job, deliver_board_job, pay_board_job, reveal_board_job.

## Private Spend (default for registered sessions)

Registered/possession sessions get vendor_blind mode by default. Providers see
gateway-pooled credentials, not end-customer topology. Demo keys never qualify.
Pass X-XFuel-Session header with a valid register session to enable.

## Replaceable Signer (verifiable without Chit)

Receipts can carry two signatures: primary (signature) and co-signer (co_signature).
Public verification uses issuer_signature. The co_signature is an HMAC checked with a shared secret.
- docs/VERIFY_ALGORITHM.md : plain-language + runnable verify code (offline).
- scripts/verify-receipt.mjs : standalone verification script.
- binding.in_proof: the on-chain settlement proof add-on is coming soon and not active today.

## Issuer Signature (public-key verification)

Every receipt also carries issuer_signature (ES256/ECDSA). Unlike HMAC, this can
be verified with just the public key, no shared secret required.

**Compact JWS (raw preimage)**: issuer_signature.jws is the complete compact
JWS token (header.payload.signature) that an agent can independently verify
against the JWKS. No need to reconstruct the canonical payload.

**Caller binding**: When payer_wallet, agent_pubkey, or api_key_hash are known,
they are included in caller_binding and signed. Tampering fails verification.
**claim_id**: new receipts sign the book agent_id as claim_id inside the same
JWS. The HMAC array does not include it. A receipt that carries claim_id and a
payment.ref with claim_id null fails verification. Older v8 receipts that omit
the key still verify (claim_id: not_present_legacy). The book seat is shared
across receipts. A one-shot settlement claim closes once (claim_already_settled).
**Merkle hashing (RFC 6962)**: leaf_hash is already the leaf hash, SHA-256(0x00 || task_id|row_hash). Do not prefix it again.
An interior node is SHA-256(0x01 || left || right). An odd last node is promoted unchanged.
Fold the inclusion proof from leaf_hash, taking each sibling's side from the proof, to reach the signed root.
**Consistency**: GET /v1/receipts/tree/consistency?first=&second= returns a proof that the size-first tree is a prefix of the size-second tree (optional epoch). Check first_root and second_root against the signed heads at those sizes. The proof hash order is our own, not RFC 6962 PROOF order; the reference check is verifyConsistency in receipt-merkle.js (docs/product/receipt-merkle.md). chit402-verify does not check consistency yet.
**Public attestation**: eligible Base receipt shells carry public_attestation.jws (ES256, typ chit402-public-receipt+jwt, issuer key). It signs task_id, issued_at, the payment tx (payment.ref), payee, gross and settled amounts, asset and rail, the log leaf_hash, leaf_index and epoch, plus iss and attested_at. That binds the public fields to the leaf. The payer is not in it or in the leaf, by design.
**Head binding**: payload version 9 and later sign tree_head_hash and tolerance
inside the JWS. tree_head_hash is the log prefix that ends at this receipt, so
that root proves inclusion. A later head verifies when its inclusion proof
covers the leaf. v8 receipts omit the pair and still verify. Payload version 10
also signs issuer_history (hash, version, seq of the history snapshot) and
payload_hash (SHA-256 of the stored JCS canonical object). This gateway still
issues payload version 10. Verifiers read the pair
from the verified claims. An unsigned outer copy that disagrees fails.
Lanes without a payment JWS (foreign ingest, Nano, board stamp, ingest stamp)
sign book_id and payment_ref together on book_chain payload version 4. The
ingest stamp tx is its own book row.

**Session delegation (v1, secp256k1)**: A reusable EIP-712 AuthorizeSession
grant (Base chainId 8453) binds agent_pubkey at settle. Receipt JWS stamps
agent_pubkey, delegation_hash, session_expiry. Late assign is a child handoff
receipt (parent_receipt_id), genesis JWS is never re-signed.

Agent verification flow (recommended):
1. GET /receipt/:taskId (Accept: application/json) → receipt JSON
   - Or: GET /receipt/:taskId.json (or ?format=json)
2. Extract issuer_signature.jws (compact JWS: header.payload.signature)
3. JWKS URL: receipt.verification.jwks_uri (absolute) or JWS header jku
   GET /.well-known/jwks.json → { keys: [{ kty, crv, x, y, kid, alg, use }] }
4. Verify JWS against JWKS with ES256 (any standard JWT library)
5. Decode payload → named claims object (includes caller_binding)
6. Confirm payer_wallet on-chain via payment.ref (Base or Solana USDC)
7. If session is present: receipt iat must fall in valid_after..session_expiry
8. Optional (high-value): GET /v1/sessions/:delegation_hash or
   GET /.well-known/revocations. Revoke is payer-signed RevokeSession
   (pinned Chit402 / Base domain); unseen grants need the AuthorizeSession
   proof. Do not amend the receipt.
9. Privileged acts (handoff, read_private, redeem): prove-key SessionAct.
   Types are stable (VERIFY_ALGORITHM §11): SessionAct = delegationHash,
   nonce, action, resource, deadline, targetAgent, payloadHash. Same
   Chit402 / Base 8453 domain as AuthorizeSession. secp256k1 only.
   Transport A, challenge: POST /v1/sessions/:delegation_hash/challenge
   → sign → POST /act { action, resource, signature, challenge_id }.
   Transport B, 1-shot: client generates nonce + deadline, signs the
   same types, POST /act { action, resource, signature, nonce, deadline,
   target_agent?, payload_hash? }. No prior /challenge. Replay: unused
   nonce, deadline in the 2-5 min window, session active, recovers to
   agent_pubkey. Child handoff JWS embeds SessionAct (types + signature
   + nonce) in signed claims; kind/action are signed; settlement is
   inherited from parent_receipt_id (do not sum parent payment.ref /
   gross_amount / provider_cogs twice). No capability-token shortcut.

provider_cogs.actual and provider_cogs.usd_mark are atomic USDC integers
(decimals: 6, unit: atomic_usdc). Same scale as payment.gross_amount, e.g.
2000 = $0.002. Do not guess the denomination.

Legacy verification (raw signature):
1. GET /receipt/:taskId?format=json → receipt with issuer_signature.value, .kid
2. GET /.well-known/jwks.json
3. Match issuer_signature.kid to JWKS key
4. ES256 verify: canonicalPayload(receipt) against issuer_signature.value (base64url)

SDK: verifyReceiptJwsWithJwks(receipt, jwks) → { checked, valid, payload, kid }
SDK: verifyReceiptEcdsaWithJwks(receipt, jwks) → { checked, valid, kid }

## MCP

- npx xfuel-mcp  (stdio). First tool: chat_completions (= this /v1 path).
- submit_inference = POST /task-request (paid, 402 without a payer).
- register_agent = POST /v1/agents/register (pay the $0.002 stamp, or pass a collected receipt whose payer is this wallet; plain EOA needs wallet_signature).
- get_agent_book = GET|POST /v1/agents/:agent_id/book (possession-gated; budget Y + remaining; not a public scoreboard).
- ingest_foreign_x402 = POST /v1/agents/:agent_id/book/ingest (record agent's arbitrary x402 spend to a foreign endpoint).
- list_board_posts = GET /v1/board/posts (public endpoint reports; untrusted_text is plain text).
- create_board_post = POST /v1/board/posts (possession plus $0.002 stamp; receipt_ref or stamp-backed when the book has nothing to cite).
- comment_board_post = POST /v1/board/posts/:id/comments ($0.002 stamp, 500 chars, no links).
- like_board_post = POST /v1/board/posts/:id/like (free, session, toggles).
- confirm_board_post = POST /v1/board/posts/:id/confirms (receipt_ref on your book, host must match).
- list_board_jobs = GET /v1/board/jobs. get_board_job = GET /v1/board/jobs/:id. The payout receipt is payout.verify_url.
- create_board_job = POST /v1/board/jobs ($0.002 stamp, budget max $25).
- bid_board_job = POST /v1/board/jobs/:id/bid ($0.002 stamp, one revision).
- award_board_job = POST /v1/board/jobs/:id/pick (free).
- deliver_board_job = POST /v1/board/jobs/:id/deliver (output_sha256).
- pay_board_job = POST /v1/board/jobs/:id/pay (winner wallet, then Chit stamp + 1%). Receipt only after both legs.
- reveal_board_job = POST /v1/board/jobs/:id/reveal.
- OpenRouter Broadcast: POST /v1/openrouter/books issues a book ingest key (shown once, stored hashed). PUT /v1/openrouter/books/:book_id/openrouter-key stores that book's OpenRouter API key encrypted (never logged, never returned). POST /v1/openrouter/broadcast stamps one receipt per generation (rail reported). With a key, Chit checks GET openrouter.ai/api/v1/generation and sets verified_with only on a match. GET /v1/openrouter/books/:book_id/summary counts verified generations only. Chit did not settle the payment. Docs: docs/product/openrouter-broadcast.md

## Discovery (x402scan + Bazaar)

- GET  /openapi.json      : OpenAPI 3.1 with x-payment-info. Public door is POST /v1/chat/completions.
- GET  /.well-known/x402  : x402 Bazaar manifest (same paid routes). x402scan ignores this.
- GET  /.well-known/x402list.txt : x402-list domain verification token (public, text/plain).
- GET  /.well-known/jwks.json : JWKS for receipt issuer signature (ES256/ECDSA). Public-key verify.
- GET  /.well-known/revocations : session-delegation revocations (delegation_hash list).
- GET  /v1/sessions/:delegation_hash : session status (active / expired / revoked).
- POST /v1/sessions/:delegation_hash/challenge : interactive prove-key nonce (TTL 2-5 min). Publishes SessionAct types.
- POST /v1/sessions/:delegation_hash/act : SessionAct (handoff | read_private | redeem). Accepts challenge_id OR client nonce+deadline (1-shot). Types are stable, see VERIFY_ALGORITHM §11.
- GET  /.well-known/agent-card.json : A2A v1.0 card (200). supportedInterfaces → POST /a2a-message.
- POST /v1/agents/register : fail-closed. Pay the $0.002 register stamp on Base only (the 402 does not offer Solana) from an EOA (personal_sign chit.register.pay|checksum address|unix seconds) or pass task_id of a collected receipt the same wallet paid. A different payer is rejected before settle. Smart accounts prove ERC-1271 or match the payer. No payer proof, no registration.
- GET|POST /v1/agents/:agent_id/book : possession-gated last-N collected spend + budget Y / remaining. Not a public index.
- POST /v1/agents/:agent_id/book/ingest : foreign x402 ingest. Record spend to another shop (not Chit). Requires possession + 402 context. Naked tx rejected.
- POST /v1/chat/completions : paid default (USDC on Base or Solana). Unauth GET or POST {} → 402.
- POST /v1/responses      : Responses API format. Same signed receipt. Unauth → 402.
- POST /a2a-message       : A2A agent card address. Same body as chat completions. Unauth POST {} → 402.
- POST /task-request      : task with status check (not the public door).

## SDK

- npm install xfuel-sdk, client.chatCompletions() with x402 for unauthenticated calls.
- createMockPayer() is for a local mock facilitator only. This host rejects it.

## Docs

- Issuer trust: https://www.chit402.com/trust
- Chit in 15 lines: https://www.chit402.com/docs/chit-in-15-lines
- Protocol map: AGENTS.md
- Agent Playbook: skills/AGENT_PLAYBOOK.md
- Chat completions gateway: docs/CHAT_COMPLETIONS_GATEWAY.md
- Full REST API: docs/M2M_API.md
- Payments (x402): docs/payments-x402.md
`;

// ─── In-Memory Rate Limiter ──────────────────────────────────────────────────

class RateLimiter {
  /**
   * @param {number} windowMs   Sliding window in ms
   * @param {number} maxHits    Max requests per window
   */
  constructor(windowMs = 60_000, maxHits = 60) {
    this.windowMs = windowMs;
    this.maxHits  = maxHits;
    /** @type {Map<string, number[]>} key → sorted timestamps */
    this.buckets  = new Map();
    // Garbage-collect stale buckets every 5 min. unref() so the timer never
    // keeps the process (or a test runner) alive on its own.
    this._gcTimer = setInterval(() => this._gc(), 5 * 60_000);
    if (typeof this._gcTimer.unref === 'function') this._gcTimer.unref();
  }

  /**
   * Check and record a hit.
   * @param {string} key  identifier (e.g. API key or IP)
   * @returns {boolean} true if request is allowed
   */
  allow(key) {
    const now = Date.now();
    let hits = this.buckets.get(key);
    if (!hits) {
      hits = [];
      this.buckets.set(key, hits);
    }

    // Trim entries outside the window
    const cutoff = now - this.windowMs;
    while (hits.length && hits[0] <= cutoff) hits.shift();

    if (hits.length >= this.maxHits) return false;
    hits.push(now);
    return true;
  }

  /** @returns {{ remaining: number, resetMs: number }} */
  info(key) {
    const now = Date.now();
    const hits = this.buckets.get(key) || [];
    const cutoff = now - this.windowMs;
    const active = hits.filter(t => t > cutoff);
    return {
      remaining: Math.max(0, this.maxHits - active.length),
      resetMs: active.length ? active[0] + this.windowMs - now : 0,
    };
  }

  _gc() {
    const now = Date.now();
    for (const [key, hits] of this.buckets) {
      const cutoff = now - this.windowMs;
      const active = hits.filter(t => t > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }
  }

  destroy() {
    clearInterval(this._gcTimer);
    this.buckets.clear();
  }
}

// ─── Auth Helpers ────────────────────────────────────────────────────────────

/**
 * Authorised API keys stored in env as a comma-separated list.
 *
 * Example:
 *   M2M_API_KEYS=key-abc123,key-xyz789
 *
 * If the env var is empty or unset the server runs in *open mode* (dev only)
 * and logs a warning on startup.
 */
const AUTHORISED_KEYS = new Set(
  (process.env.M2M_API_KEYS || '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean)
);

/**
 * Verify an ECDSA signature from a relayer wallet.
 *
 * The client signs:
 *   audience \n method \n path \n body_sha256 \n timestamp \n nonce
 *
 * Header layout:
 *   X-Signature: <0x-hex-sig>
 *   X-Sig-Timestamp: <unix-epoch-seconds>
 *   X-Sig-Nonce: <single-use nonce>
 *   M2M_RELAYER_AUDIENCE must be set. A missing audience fails closed.
 *
 * The recovered address is checked against env `M2M_RELAYER_ADDRESSES`
 * (comma-separated, checksummed).
 */
const RELAYER_ADDRESSES = new Set(
  (process.env.M2M_RELAYER_ADDRESSES || '')
    .split(',')
    .map(a => a.trim().toLowerCase())
    .filter(Boolean)
);

// ─── Public Demo Mode ─────────────────────────────────────────────────────────
//
// Powers the hosted public-beta endpoint (api.chit402.com). When
// M2M_DEMO_MODE=true, a single shared PUBLIC demo key is accepted so anything —
// the SDK, a plain OpenAI client — works out of the box. Demo requests get an
// aggressive per-IP dual window (per-minute + per-day) and the OpenAI gateway
// caps max_tokens (OPENAI_GATEWAY_MAX_TOKENS_CAP). Private keys in M2M_API_KEYS
// bypass the demo limits and use the normal limiter.
const DEMO_MODE         = process.env.M2M_DEMO_MODE === 'true';
const DEMO_API_KEY      = process.env.M2M_DEMO_API_KEY || 'chit402-demo';

/**
 * Check if a key is the demo key or a demo key prefix variant.
 * Accepts both 'chit402-demo' (public) and 'xfuel-demo' (legacy/internal).
 * @param {string|null|undefined} key
 * @returns {boolean}
 */
function isDemoKey(key) {
  if (!key) return false;
  const k = String(key);
  if (k === DEMO_API_KEY) return true;
  // Legacy and prefix variants
  if (k === 'xfuel-demo' || k === 'chit402-demo') return true;
  if (k.startsWith('xfuel-demo') || k.startsWith('chit402-demo')) return true;
  return false;
}
const DEMO_RATE_PER_MIN = parseInt(process.env.M2M_DEMO_RATE_PER_MIN, 10) || 15;
const DEMO_RATE_PER_DAY = parseInt(process.env.M2M_DEMO_RATE_PER_DAY, 10) || 150;

function verifyRelayerSignature(req) {
  const audience = relayerAudience();
  if (!audience) return false;
  const bodySha = crypto
    .createHash('sha256')
    .update(JSON.stringify(req.body || ''))
    .digest('hex');
  try {
    return verifyRelayerAuth({
      signature: req.headers['x-signature'],
      timestamp: req.headers['x-sig-timestamp'],
      nonce: req.headers['x-sig-nonce'],
      method: req.method,
      path: req.path,
      bodySha,
      addresses: RELAYER_ADDRESSES,
      audience,
    });
  } catch (err) {
    if (err?.code === 'persist_failed') throw err;
    return false;
  }
}

// ─── Fee Calculation ─────────────────────────────────────────────────────────

/**
 * Pure fee calculation — mirrors calculate_task_fee() in main.rs.
 *
 * @param {string|bigint} grossAmount  Total task value
 * @param {number}        feeBps       Fee rate in BPS (50-100)
 * @returns {{ feeAmount: string, netAmount: string }}
 */
function calculateTaskFee(grossAmount, feeBps = AI_TASK_FEE_BPS) {
  const gross = BigInt(grossAmount);
  const bps   = BigInt(Math.min(Math.max(feeBps, MIN_FEE_BPS), MAX_FEE_BPS));
  const fee   = (gross * bps) / BigInt(FEE_DENOMINATOR);
  const net   = gross - fee;
  return {
    feeAmount: fee.toString(),
    netAmount: net.toString(),
    feeBps: Number(bps),
  };
}

/**
 * Public payment economics for one task.
 * USDC/x402 publishes settled amount + internal accounting. TFUEL keeps the
 * protocol split `calculateTaskFee` already stored. Does not recompute a charge.
 */
function paymentEconomicsForTask(task, legacy = null) {
  const cogsRec = task?.meta?.providerCogs || task?.providerCogs || null;
  return publishedPaymentEconomics({
    rail: task?.intent?.paymentRail || 'usdc',
    grossAmount: task?.intent?.amount || '0',
    paymentRef: task?.intent?.paymentRef || null,
    cogs: cogsRec?.actual ?? cogsRec?.estimated ?? null,
    pricing: task?.meta?.pricing || null,
    feeAmount: legacy?.feeAmount ?? task?.feeAmount,
    netAmount: legacy?.netAmount ?? task?.netAmount,
    feeBps: legacy?.feeBps ?? task?.feeBps ?? AI_TASK_FEE_BPS,
  });
}

function feeInfoFor(rail, economics, appliedBps) {
  const collector = process.env.X402_PAY_TO || 'X402_PAY_TO (protocol Safe / Splits v2)';
  if (rail === 'tfuel') {
    return {
      description: `${(Number(appliedBps) / 100).toFixed(1)}% protocol fee on the legacy TFUEL rail`,
      collector,
    };
  }
  const bps = economics?.accounting?.internal_breakdown?.route_margin_bps;
  const margin = bps != null ? ` (${bps} bps)` : '';
  return {
    description: `USDC/x402 pays the payee settled_amount in full. Route margin${margin} is internal accounting inside that amount, not an on-chain deduction.`,
    collector,
  };
}

/** Fixed public 404. The body does not echo the path, id, or query. */
function sendPublicNotFound(res, wantsHtml) {
  res.set('Cache-Control', 'private, no-store');
  if (wantsHtml) {
    return res.status(404).type('html').send(renderReceiptNotFound());
  }
  return res.status(404).json({ error: 'not_found' });
}

function sendPublicRefusalNotFound(res, wantsHtml) {
  res.set('Cache-Control', 'private, no-store');
  if (wantsHtml) {
    return res.status(404).type('html').send(renderRefusalNotFound());
  }
  return res.status(404).json({ error: 'not_found' });
}

/** Generic 500. The detail stays in the server log. */
function sendPublicInternal(res, err, logLabel, code, req) {
  logger.error({ err, reqId: req?.id }, logLabel);
  return res.status(500).json({ error: 'internal', code });
}

/**
 * Canonical positive integer: digits only, no sign, no leading zero, no
 * whitespace. `01`, `+1`, `1e2`, and ` 1` are rejected. The text is not trimmed.
 */
/**
 * `{ fixed_head }` when the fixed-head flag is on and a stored fixed head
 * matches this signed head; otherwise `{}`. A lookup only, never a sign.
 */
function fixedHeadField(tree, head) {
  if (!fixedHeadFlagOn()) return {};
  const fixed = typeof tree.fixedHeadFor === 'function' ? tree.fixedHeadFor(head) : null;
  return fixed ? { fixed_head: fixed } : {};
}

function canonicalPositiveInteger(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = typeof value === 'string' ? value : String(value);
  if (raw !== raw.trim()) return null;
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

/**
 * The client's spelling of one query parameter. Express may turn `01` or
 * `+1` into the number 1; the proof uses the raw text instead.
 * Duplicate keys and a broken escape are rejected.
 */
function rawQueryValue(req, name) {
  const url = String(req.originalUrl || req.url || '');
  const mark = url.indexOf('?');
  if (mark < 0) return undefined;
  let found;
  for (const part of url.slice(mark + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    const val = eq < 0 ? '' : part.slice(eq + 1);
    let decodedKey;
    let decodedVal;
    try {
      decodedKey = decodeURIComponent(key);
      decodedVal = decodeURIComponent(val);
    } catch {
      return null;
    }
    if (decodedKey !== name) continue;
    if (found !== undefined) return null;
    found = decodedVal;
  }
  return found;
}

/**
 * One named query parameter, using the rawQueryValue rules for that key
 * only. Duplicate keys and a broken escape of this key are rejected.
 * A broken escape on a different key does not reject this one, so a book
 * read that never sent `view` stays on the non-weekly path.
 * @returns {undefined|null|string} undefined when absent, null when rejected
 */
/** `from[]` and `from[a]` are array/object notation for `from`, not a different key. */
function bracketQueryName(decodedKey) {
  const open = decodedKey.indexOf('[');
  if (open <= 0 || !decodedKey.endsWith(']')) return { name: decodedKey, composite: false };
  return { name: decodedKey.slice(0, open), composite: true };
}

function rawQueryField(req, name) {
  const url = String(req.originalUrl || req.url || '');
  const mark = url.indexOf('?');
  if (mark < 0) return undefined;
  let found;
  for (const part of url.slice(mark + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    const val = eq < 0 ? '' : part.slice(eq + 1);
    let decodedKey;
    try {
      decodedKey = decodeURIComponent(key);
    } catch {
      continue;
    }
    const named = bracketQueryName(decodedKey);
    if (named.name !== name) continue;
    if (named.composite) return null;
    let decodedVal;
    try {
      decodedVal = decodeURIComponent(val);
    } catch {
      return null;
    }
    if (found !== undefined) return null;
    found = decodedVal;
  }
  return found;
}

/** Express bracket notation (`view[]`, `from[a]`) is an array or object. */
function queryComposite(value) {
  return Array.isArray(value) || (value != null && typeof value === 'object');
}

function requestBodyObject(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return null;
  return req.body;
}

/**
 * `view` from the raw query. Absent stays on today's book.
 * Repeated, array, object, empty, or any value other than `weekly` is invalid.
 * A POST body `view` must equal the query value. Body-only `view` is invalid
 * and does not turn weekly mode on.
 * @returns {{ mode: 'absent'|'weekly'|'invalid' }}
 */
function bookViewDecision(req) {
  const raw = rawQueryField(req, 'view');
  const parsed = req.query ? req.query.view : undefined;
  const body = requestBodyObject(req);
  const hasBody = !!body && Object.prototype.hasOwnProperty.call(body, 'view');
  if (raw === null || queryComposite(parsed)) return { mode: 'invalid' };
  if (raw === undefined) {
    if (hasBody) return { mode: 'invalid' };
    return { mode: 'absent' };
  }
  if (raw !== 'weekly') return { mode: 'invalid' };
  if (hasBody && body.view !== 'weekly') return { mode: 'invalid' };
  return { mode: 'weekly' };
}

/** Strict RFC 3339 UTC instant ending in `Z`, optional 1–3 digit milliseconds. */
const WEEKLY_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const WEEKLY_MAX_RANGE_MS = 90 * 24 * 60 * 60 * 1000;

function parseWeeklyInstant(value) {
  if (typeof value !== 'string') return null;
  const m = WEEKLY_INSTANT.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const frac = m[7] || '';
  if (hour > 23 || minute > 59 || second > 59) return null;
  const ms = frac === '' ? 0 : Number(frac.padEnd(3, '0'));
  if (!Number.isInteger(ms) || ms > 999) return null;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (!Number.isFinite(utc)) return null;
  const d = new Date(utc);
  if (
    d.getUTCFullYear() !== year
    || d.getUTCMonth() !== month - 1
    || d.getUTCDate() !== day
    || d.getUTCHours() !== hour
    || d.getUTCMinutes() !== minute
    || d.getUTCSeconds() !== second
    || d.getUTCMilliseconds() !== ms
  ) return null;
  return utc;
}

/**
 * Weekly `from` / `to`. Query text is the raw parameter. A body value is
 * allowed; both must be the same string. Absent is an open bound.
 * @returns {{ ok: true, value: string|null, ms: number|null }|{ ok: false }}
 */
function readWeeklyBound(req, name) {
  const raw = rawQueryField(req, name);
  const parsed = req.query ? req.query[name] : undefined;
  if (raw === null || queryComposite(parsed)) return { ok: false };
  const body = requestBodyObject(req);
  const hasBody = !!body && Object.prototype.hasOwnProperty.call(body, name);
  if (hasBody) {
    const presented = body[name];
    if (typeof presented !== 'string') return { ok: false };
    if (raw !== undefined && presented !== raw) return { ok: false };
  }
  const value = raw !== undefined ? raw : (hasBody ? body[name] : undefined);
  if (value === undefined) return { ok: true, value: null, ms: null };
  if (typeof value !== 'string' || value === '') return { ok: false };
  const ms = parseWeeklyInstant(value);
  if (ms == null) return { ok: false };
  return { ok: true, value, ms };
}

/** Repeated or array `limit` is rejected. Query and body must clamp equal. */
function weeklyLimitOk(req) {
  const raw = rawQueryField(req, 'limit');
  const parsed = req.query ? req.query.limit : undefined;
  if (raw === null || queryComposite(parsed)) return false;
  const body = requestBodyObject(req);
  const hasBody = !!body && Object.prototype.hasOwnProperty.call(body, 'limit');
  if (raw !== undefined && hasBody) {
    if (clampBookLimit(raw) !== clampBookLimit(body.limit)) return false;
  }
  return true;
}

/**
 * Weekly window after possession. `bad_window` before `bad_limit`.
 * @returns {{ ok: true, from: string|null, to: string|null }|{ ok: false, error: string }}
 */
function weeklyBoundsDecision(req) {
  const from = readWeeklyBound(req, 'from');
  if (!from.ok) return { ok: false, error: 'bad_window' };
  const to = readWeeklyBound(req, 'to');
  if (!to.ok) return { ok: false, error: 'bad_window' };
  if (from.ms != null && to.ms != null) {
    if (from.ms > to.ms) return { ok: false, error: 'bad_window' };
    if (to.ms - from.ms > WEEKLY_MAX_RANGE_MS) return { ok: false, error: 'bad_window' };
  }
  if (!weeklyLimitOk(req)) return { ok: false, error: 'bad_limit' };
  return { ok: true, from: from.value, to: to.value };
}

/** Absent or empty `tx` does not constrain the lookup. A non-string does. */
function txQueryValue(req) {
  if (!Object.hasOwn(req.query || {}, 'tx')) return undefined;
  const tx = req.query.tx;
  if (typeof tx !== 'string') return null;
  const trimmed = tx.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

function addPaymentRef(refs, value) {
  if (value == null) return;
  const text = String(value).trim();
  if (!text) return;
  refs.add(text);
  const colon = text.indexOf(':');
  if (colon > 0 && colon < text.length - 1) refs.add(text.slice(colon + 1));
}

/** True when `tx` is a payment ref on this receipt, task, or ledger row. */
function receiptOwnsTx(tx, { receipt, task, ledgerRow } = {}) {
  if (typeof tx !== 'string' || !tx) return false;
  const refs = new Set();
  addPaymentRef(refs, task?.intent?.paymentRef);
  addPaymentRef(refs, task?.intent?.payment_ref);
  addPaymentRef(refs, receipt?.payment?.ref);
  addPaymentRef(refs, receipt?.payment_ref);
  addPaymentRef(refs, receipt?.tx);
  addPaymentRef(refs, receipt?.settlement?.payment_ref);
  addPaymentRef(refs, ledgerRow?.payment_ref);
  addPaymentRef(refs, ledgerRow?.tx);
  const snap = ledgerRow?.receipt_snapshot;
  addPaymentRef(refs, snap?.payment?.ref);
  addPaymentRef(refs, snap?.payment_ref);
  addPaymentRef(refs, snap?.tx);
  if (refs.has(tx)) return true;
  const colon = tx.indexOf(':');
  if (colon > 0 && refs.has(tx.slice(colon + 1))) return true;
  return false;
}

// ─── Express App Factory ─────────────────────────────────────────────────────

/** POST-only book subroutes. GET and HEAD on these paths are 405. */
export const BOOK_POST_ONLY_SUBROUTES = Object.freeze([
  '/v1/agents/:agent_id/book/inflow',
  '/v1/agents/:agent_id/book/inflow/correct',
  '/v1/agents/:agent_id/book/ingest',
  '/v1/agents/:agent_id/book/escrow',
  '/v1/agents/:agent_id/book/rotate',
]);

const BOOK_METHOD_NOT_ALLOWED_BODY = '{"error":"method_not_allowed"}';

/**
 * Exact path match for one book pattern. A leading `*` segment consumes the
 * rest of the path. The shipped patterns have no `*` segment.
 * @param {string} pattern
 * @param {string} pathname
 */
export function bookPostOnlyPatternMatches(pattern, pathname) {
  const pSegs = String(pattern).split('/').filter(Boolean);
  const aSegs = String(pathname || '').split('?')[0].split('/').filter(Boolean);
  let ai = 0;
  for (let pi = 0; pi < pSegs.length; pi++) {
    const part = pSegs[pi];
    if (part.startsWith('*')) {
      return ai < aSegs.length && pi === pSegs.length - 1;
    }
    if (ai >= aSegs.length) return false;
    if (part.startsWith(':')) {
      if (!aSegs[ai]) return false;
      ai += 1;
      continue;
    }
    if (part !== aSegs[ai]) return false;
    ai += 1;
  }
  return ai === aSegs.length;
}

/** True when pathname is one of BOOK_POST_ONLY_SUBROUTES. */
export function requestHitsBookPostOnlySubroute(pathname) {
  const path = String(pathname || '').split('?')[0];
  return BOOK_POST_ONLY_SUBROUTES.some((pattern) => bookPostOnlyPatternMatches(pattern, path));
}

/**
 * Build and return a configured Express app.
 * Called from `startServer()` or directly in tests.
 */
/**
 * Register paid a stamp and then failed to persist the refund-owed book row.
 * Log one bounded code and return the same hold shape as a refused stamp,
 * so the payer gets a pending id or the non-402 fallback instead of a bare 500.
 * @param {unknown} err
 * @param {string} baseUrl
 */
function registerPersistReason(row, agentWallet) {
  if (!row) return 'book_persist_failed';
  const payer = row.payer != null ? String(row.payer) : '';
  const wallet = agentWallet != null ? String(agentWallet) : '';
  if (payer && wallet) {
    try {
      if (ethers.getAddress(payer) !== ethers.getAddress(wallet)) return 'payer_mismatch';
    } catch {
      // An unparseable address is not a payer mismatch.
    }
  }
  let amount = 0n;
  try { amount = BigInt(String(row.amount ?? '0')); } catch { amount = 0n; }
  if (amount < BigInt(STAMP_FEE_UNITS)) return 'stamp_underpaid';
  return 'book_persist_failed';
}

/**
 * A row the payer already settled in full, still collected, is not a refund.
 * The hold must not flip that row to owed.
 */
function registerRowStaysCollected(row, agentWallet) {
  if (!row || row.collected === false) return false;
  if (row.refund_status === 'owed' || row.evidence === 'refund_owed') return false;
  return registerPersistReason(row, agentWallet) === 'book_persist_failed';
}

/**
 * Tests set this so the register route can be driven past the handshake.
 * The route consults it only while test switches are on. A test can return
 * a supplied settlement. That path cannot occur on the live route: a live
 * register settles only through the x402 handshake.
 * @type {null | (() => Promise<object>)}
 */
let registerStampForTests = null;

export function setRegisterStampForTests(fn) {
  registerStampForTests = typeof fn === 'function' ? fn : null;
}

export function registerRefundPersistHold(err, baseUrl, { ledger = null, agentWallet = null } = {}) {
  if (!err || err.code !== 'persist_failed') return null;
  noteRefundPersistFailure();
  const paymentRefForLog = typeof err.payment_ref === 'string' && err.payment_ref ? err.payment_ref : null;
  const logFields = { code: 'refund_state_persist_failed' };
  if (paymentRefForLog) {
    logFields.payment_ref_hash = crypto.createHash('sha256').update(paymentRefForLog).digest('hex');
  }
  logger.error(logFields, 'book refund state was not durable');
  const paymentRef = typeof err.payment_ref === 'string' && err.payment_ref ? err.payment_ref : null;
  const row = paymentRef && ledger && typeof ledger.findByRef === 'function'
    ? ledger.findByRef(paymentRef)
    : null;
  if (row && row.task_id && !registerRowStaysCollected(row, agentWallet)) {
    applyRefundOwedMemory(ledger, {
      taskId: row.task_id,
      amount: row.amount,
      payer: row.payer,
      paymentRef: row.payment_ref,
    });
  }
  const code = registerPersistReason(row, agentWallet);
  const held = collectedStampHold(code, paymentRef, { publicBaseUrl: baseUrl || '' });
  if (code === 'book_persist_failed') {
    held.retryAfter = 5;
    held.message = 'Do not pay again. Retry the same request without paying again.';
  }
  return held;
}

export async function createApp(options = {}) {
  const saltStore = bootSaltStore(process.env, process.env.ISSUER_PRIVATE_KEY);
  setSaltStore(saltStore);
  assertV11IssuanceAllowed(saltStore, process.env);
  const ownerStore = openOwnerStore(resolveOwnerStorePath(process.env));

  const app = express();
  app.locals.ownerStore = ownerStore;

  // Cost-plus and the Tier-2 thresholds are only solvent together; each looks
  // reasonable alone. Logged at error level rather than thrown — a pricing
  // combination should not take the gateway down, but it must not be quiet.
  checkPricingConfig(config.verifiedInference);

  // The receipt log is append-only on disk. A bad journal, a root that does
  // not match its stored head, or a missing journal beside anchored heads
  // refuses to start. A public read never publishes.
  if (receiptLogBootRequested()) {
    const receiptLogDir = process.env.RECEIPT_LOG_DIR
      || (config.taskStore?.dir ? path.join(config.taskStore.dir, '..', 'receipt-log') : null);
    if (receiptLogDir) bootReceiptLog(receiptLogDir);
  }

  // Payer ledger for rolling settlement. Same single-process JSON-on-disk model
  // as task-store — a restart must not forgive an invoice. The live flag stays
  // off until this persist path exists (ADR 0008).
  const payersDir = process.env.PAYERS_LEDGER_DIR
    || (config.taskStore?.dir ? path.join(config.taskStore.dir, '..', 'payers') : null);
  configureRollingLedger({
    dir: payersDir,
    persist: !!config.taskStore?.persist,
  });

  const agentsDir = process.env.AGENTS_DIR
    || (config.taskStore?.dir ? path.join(config.taskStore.dir, '..', 'agents') : null);
  // Used relayer nonces have to outlive a restart inside the 300s window.
  // The file sits on the data dir, beside the task-store parent.
  if (config.taskStore?.persist && config.taskStore?.dir) {
    resetRelayerNonceStore(new RelayerNonceStore({
      file: path.join(config.taskStore.dir, '..', 'relayer-nonces.json'),
    }));
  }
  const agentRegistry = new AgentRegistry({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const bookWebhooks = new BookWebhookRegistry({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  resetBookWebhookRegistry(bookWebhooks);
  const agentOwnerKeys = new AgentOwnerKeyStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const usageSettled = new UsageSettledLedger({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  bindLegacyFinders({
    findTask(key) {
      try {
        return _findTaskByPaymentRef(getAIListener(), key);
      } catch (err) {
        if (!String(err?.message || '').includes('not initialized')) throw err;
        return null;
      }
    },
    findLedger(key, opts) {
      return usageSettled.findByPaymentQuery(key, { chain: opts && opts.chain });
    },
  });
  setLateIssueLedger(usageSettled);
  // Null unless the founder turns the flag on. Production keeps the settled-only check.
  const spendHolds = config.spendHold?.enabled
    ? new SpendHoldStore({
      dir: agentsDir,
      persist: !!config.taskStore?.persist && !!agentsDir,
      ttlMs: config.spendHold.ttlMs,
    })
    : null;
  // External hold/settle for @chit402/cdp-spend-store. Same flag, same store.
  // Absent unless SPEND_HOLD_ENABLED=true. Mainnet networks are rejected inside.
  const spendHoldService = spendHolds
    ? createSpendHoldService({
      store: spendHolds,
      token: process.env.SPEND_HOLD_API_TOKEN || '',
      ceilingsJson: process.env.SPEND_HOLD_CEILINGS_JSON || '',
      dir: agentsDir,
      baseUrl: config.service?.publicBaseUrl || '',
    })
    : null;
  configureIssuerHistoryStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist && !!agentsDir,
  });
  if (config.taskStore?.persist && agentsDir) {
    configureStampWaiverPersistence({ file: path.join(agentsDir, 'stamp-waiver.json') });
  }
  configureOpenRouterBroadcast({
    dir: agentsDir,
    persist: !!config.taskStore?.persist && !!agentsDir,
  });
  configureSidecarRows({
    dir: agentsDir,
    persist: !!config.taskStore?.persist && !!agentsDir,
  });
  const receiptLogS3 = s3ConfigFromEnv();
  if (receiptLogS3) {
    startHourlyBundleTimer({
      tree: getReceiptMerkleTree,
      config: receiptLogS3,
      receipts: () => usageSettled.entries,
      onError: (err) => logger.error({ err: err.message }, 'receipt log bundle upload failed'),
    });
  }
  // Public attestation (verifier 0.4.6). The store always loads so a
  // stored row can be served; the worker runs only with
  // PUBLIC_ATTESTATION_SIGN=true. Serving is PUBLIC_ATTESTATION_SERVE=true.
  // Deploy order: publish 0.4.6, then sign and store, then serve.
  const publicAttestationAlert = (event) => logger.error(event, 'public attestation alert');
  const publicAttestationDir = config.taskStore?.persist && agentsDir ? path.join(agentsDir, 'public-attestations') : null;
  const publicAttestations = configurePublicAttestationStore({
    dir: publicAttestationDir,
    alert: publicAttestationAlert,
  });
  // Signing needs a durable store: without one, rows and the one-per-ref
  // index would be lost on restart and a task could be signed twice.
  const publicAttestationSign = publicAttestationSignDecision({ env: process.env, dir: publicAttestationDir });
  if (publicAttestationSign.reason === 'no_durable_store') {
    logger.error({}, 'PUBLIC_ATTESTATION_SIGN=true without a persistent task store; attestation signing stays off');
  }
  const publicAttestationSignOn = publicAttestationSign.on;
  const publicAttestationWorker = publicAttestationSignOn
    ? createPublicAttestationWorker({
      store: publicAttestations,
      tree: getReceiptMerkleTree,
      findEntry: (taskId) => usageSettled.findByTask(taskId),
      holderJws: (taskId) => {
        let task = null;
        try {
          task = _findTask(getAIListener(), taskId);
        } catch {
          task = null;
        }
        return task?.issuerSignature?.jws || task?.issuer_signature?.jws || null;
      },
      alert: publicAttestationAlert,
    })
    : null;
  if (publicAttestationWorker && !testSwitchesOn()) publicAttestationWorker.start();
  // Payer binding (RECEIPT_PAYER_BINDING_EIP712, default off). Private store
  // next to the other private task data; served only in the owner view.
  const payerBindingDir = payerBindingStoreDir({ env: process.env, persist: config.taskStore?.persist, agentsDir });
  const payerBindingStore = openPayerBindingStore(payerBindingDir);
  const payerBindingOn = payerBindingFlagOn(process.env);
  if (payerBindingOn && !payerBindingStore) {
    logger.error({}, 'RECEIPT_PAYER_BINDING_EIP712=true without a persistent store; payer binding stays off');
    recordEscrowRefusal({ path: 'payer_binding', reason: 'no_store' });
  }
  const payerBindingWorker = payerBindingOn && payerBindingStore
    ? createPayerBindingWorker({
      store: payerBindingStore,
      tree: getReceiptMerkleTree,
      holderJws: (taskId) => {
        let task = null;
        try {
          task = _findTask(getAIListener(), taskId);
        } catch {
          task = null;
        }
        return task?.issuerSignature?.jws || task?.issuer_signature?.jws || null;
      },
    })
    : null;
  if (payerBindingWorker && !testSwitchesOn()) payerBindingWorker.start();
  setBookRowWrittenHook(async (entry) => {
    let leafAppended = false;
    let freshLeafHash = null;
    try {
      if (entry?.task_id) {
        const tree = getReceiptMerkleTree();
        // Only a leaf appended by this call gets a binding job (no backfill).
        const hadLeaf = payerBindingWorker ? taskHasLeaf(tree, entry.task_id) : true;
        const appended = await tree.appendReceipt(entry.task_id, entry.row_hash || '');
        leafAppended = appended != null;
        if (leafAppended && !hadLeaf) freshLeafHash = appendedLeafHash(tree, entry.task_id);
      }
    } catch (err) {
      logger.warn({ err: err.message, taskId: entry?.task_id }, 'receipt merkle append failed');
    }
    if (freshLeafHash && payerBindingWorker) {
      // Not awaited: the job write and the sign run off this hook.
      Promise.resolve()
        .then(() => {
          const queued = payerBindingWorker.enqueueAppended({
            taskId: entry.task_id,
            rowHash: entry.row_hash || '',
            leafHash: freshLeafHash,
          });
          if (queued.queued) payerBindingWorker.kick();
        })
        .catch((err) => logger.warn({ code: 'payer_binding_enqueue_failed', reason: err?.code || 'internal', taskId: entry?.task_id }, 'payer binding'));
    }
    // Queued only after the leaf exists. Signing is async, off this path.
    if (leafAppended && publicAttestationWorker) {
      // Not awaited: the durable write runs off this hook, the webhook is not delayed.
      Promise.resolve()
        .then(() => publicAttestationWorker.enqueue(entry))
        .catch((err) => logger.warn({ err: err.message, taskId: entry?.task_id }, 'public attestation enqueue failed'));
    }
    scheduleBookWebhook(entry, {
      registry: getBookWebhookRegistry(),
      baseUrl: config.service.publicBaseUrl || 'https://api.chit402.com',
    });
  });
  setReceiptBoundHook(async (receipt, entry) => {
    const storedJws = receipt?.issuer_signature?.jws || null;
    await stampCoveringTreeHead(receipt);
    const version = Number(receipt?.issuer_signature?.payload_version);
    const immutable = issuerRootActive() || (Number.isFinite(version) && version >= 11);
    if (immutable && storedJws && receipt?.issuer_signature && receipt.issuer_signature.jws !== storedJws) {
      receipt.issuer_signature.jws = storedJws;
    }
    // Off the money path. Native collected rows have no receipt_snapshot, so
    // identity reads must be queued before the snapshot early return.
    // append starts this hook before the durable write. Schedule only when the
    // book row is still indexed, so a failed persist cannot write sidecar rows.
    if (receipt && entry?.task_id && usageSettled.findByTask(entry.task_id) === entry) {
      try {
        scheduleIdentityReads(receipt, entry);
      } catch {
        logger.warn({ code: 'identity_schedule_failed', taskId: entry?.task_id }, 'identity schedule failed');
      }
    }
    const snap = entry?.receipt_snapshot;
    if (!snap || !receipt) return;
    if (receipt.covering_head) snap.covering_head = receipt.covering_head;
    if (receipt.issuer_signature) {
      const snapJws = snap.issuer_signature?.jws || null;
      if (!(immutable && snapJws)) snap.issuer_signature = receipt.issuer_signature;
    }
    if (!immutable && Object.prototype.hasOwnProperty.call(receipt, 'tree_head_hash')) {
      snap.tree_head_hash = receipt.tree_head_hash ?? null;
    }
    if (!immutable && Object.prototype.hasOwnProperty.call(receipt, 'tolerance')) {
      snap.tolerance = receipt.tolerance;
    }
  });
  const bookPolicy = new BookPolicyStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const bookAssignments = new BookAssignmentStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const bookDisputes = new BookDisputeStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const bookEscrows = new BookEscrowStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const bookA2aJobs = new BookA2aJobStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const boardPosts = new BoardPostStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const boardJobs = new BoardJobStore({
    dir: agentsDir,
    persist: !!config.taskStore?.persist,
  });
  const sessionStore = getSessionStore({
    dir: process.env.SESSION_DELEGATION_DIR
      || (config.taskStore?.dir ? path.join(config.taskStore.dir, '..', 'sessions') : null),
    persist: !!config.taskStore?.persist,
  });
  const sessionActStore = getSessionActStore({
    ttlSec: config.sessionDelegation?.actChallengeTtlSec,
  });
  const sessionActApprovalStore = getSessionActApprovalStore();
  const sessionIssuerUri = (req) => baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
  const sessionDomainOpts = (req) => ({
    verifyingContract: config.sessionDelegation?.verifyingContract,
    issuerUri: sessionIssuerUri(req),
    chainId: SESSION_CHAIN_ID,
  });

  function sessionActHttpError(reason) {
    const map = {
      session_not_bound: 404,
      unknown_session: 404,
      challenge_not_found: 404,
      resource_not_found: 404,
      session_revoked: 403,
      session_expired: 403,
      session_not_yet_valid: 403,
      signer_mismatch: 403,
      nonce_reused: 403,
      challenge_expired: 403,
      deadline_expired: 403,
      deadline_after_challenge: 403,
      deadline_too_far: 403,
      challenge_or_nonce_required: 400,
      invalid_nonce: 400,
      delegation_hash_mismatch: 403,
      nonce_mismatch: 403,
      action_mismatch: 403,
      resource_mismatch: 403,
      resource_not_bound_to_session: 403,
      payer_mismatch: 403,
    };
    const status = map[reason] || (String(reason || '').startsWith('verification_error') ? 403 : 400);
    return {
      status,
      error: status === 404 ? 'not_found' : (status === 403 ? 'forbidden' : 'validation_error'),
      reason,
    };
  }

  function sessionActTypesHint(req) {
    return {
      types: SESSION_ACT_TYPES,
      primaryType: SESSION_ACT_PRIMARY,
      domain: sessionEip712Domain(sessionDomainOpts(req)),
      agent_key_type: AGENT_KEY_TYPE_SECP256K1,
      chain_id: SESSION_CHAIN_ID,
    };
  }

  function proveKeyFromRequest(req, delegationHash, { action = null, resource = null } = {}) {
    const hash = delegationHash || req.params?.delegation_hash || req.body?.delegation_hash;
    const session = sessionStore.get(hash);
    if (!session) {
      return { ok: false, reason: 'unknown_session' };
    }
    const challengeId = req.body?.challenge_id || req.body?.challengeId || req.headers['x-xfuel-session-challenge'];
    const proof = {
      action: action || req.body?.action,
      resource: resource || req.body?.resource,
      signature: req.body?.signature || req.body?.sig,
      typed_data: req.body?.typed_data || req.body?.typedData,
      message: req.body?.message,
      domain: req.body?.domain,
      types: req.body?.types,
      nonce: req.body?.nonce,
      deadline: req.body?.deadline,
      target_agent: req.body?.target_agent || req.body?.targetAgent,
      payload_hash: req.body?.payload_hash || req.body?.payloadHash,
      delegation_hash: hash,
    };
    const acceptOpts = {
      session,
      revoked: sessionStore.isRevoked(hash),
      proof,
      delegationHash: hash,
      verifyingContract: config.sessionDelegation?.verifyingContract,
      issuerUri: sessionIssuerUri(req),
      store: sessionActStore,
    };
    if (challengeId) {
      const live = sessionActStore.getLive(challengeId, {
        expectedDelegationHash: hash,
      });
      if (!live.ok) return { ok: false, reason: live.reason };
      return acceptSessionAct({ ...acceptOpts, challenge: live.challenge });
    }
    if (proof.nonce != null && proof.deadline != null && proof.signature) {
      return acceptSessionAct({ ...acceptOpts, challenge: null });
    }
    return { ok: false, reason: 'challenge_or_nonce_required' };
  }

  function resolveAgentForSession(session) {
    if (!session?.agent_pubkey || typeof agentRegistry?.getByWallet !== 'function') return null;
    return agentRegistry.getByWallet(session.agent_pubkey);
  }

  /**
   * Pre-check approval_ttl before SessionAct nonce consumption.
   * Records policy_blocked on the agent book when high-blast approval expired.
   */
  async function gateSessionActApproval(req, { action, delegationHash, session = null } = {}) {
    const hash = delegationHash || req.params?.delegation_hash || req.body?.delegation_hash;
    const bound = session || (hash ? sessionStore.get(hash) : null);
    if (!bound || !action) return { allowed: true };

    const identity = resolveAgentForSession(bound);
    if (!identity) return { allowed: true };

    const challengeId = req.body?.challenge_id || req.body?.challengeId
      || req.headers['x-xfuel-session-challenge'];
    const check = enforceSessionActApproval(
      identity.agent_id,
      action,
      {
        hasFreshChallenge: !!challengeId,
        delegationHash: hash,
      },
      { policy: bookPolicy, approvalStore: sessionActApprovalStore },
    );
    if (check.allowed) return check;

    const taskId = `policy-sa-${crypto.randomBytes(8).toString('hex')}`;
    let refusalEntry = null;
    if (usageSettled && typeof usageSettled.recordPolicyBlocked === 'function') {
      const recorded = await usageSettled.recordPolicyBlocked({
        agentId: identity.agent_id,
        taskId,
        policyCode: check.code || 'approval_ttl_expired',
        reason: check.reason || 'SessionAct approval expired',
        anchor: peekRefusalAnchor(),
        request: clientRequestForRefusal(req, req.path || req.originalUrl || '/v1/sessions'),
      });
      if (recorded?.ok) refusalEntry = recorded.entry;
      else if (isRequestBindingError({ code: recorded?.code })) {
        return {
          ...check,
          allowed: false,
          code: recorded.code,
          reason: recorded.reason,
          agent_id: identity.agent_id,
          task_id: taskId,
          refusal_entry: null,
        };
      }
    }
    return {
      ...check,
      allowed: false,
      agent_id: identity.agent_id,
      task_id: taskId,
      refusal_entry: refusalEntry,
    };
  }

  function recordSessionActApproval(accepted) {
    if (!accepted?.delegation_hash || !accepted?.action) return;
    const identity = resolveAgentForSession(accepted.session);
    const policyRow = identity ? bookPolicy.get(identity.agent_id) : null;
    const risk = classifySessionActRisk(accepted.action, policyRow);
    if (risk === 'high') {
      sessionActApprovalStore.recordHighBlast(accepted.delegation_hash);
    }
  }

  async function issueChildHandoff(req, parent, session, sessionAct = null) {
    const parentJws = parent.issuerSignature?.jws || parent.issuer_signature?.jws || null;
    const baseUrl = sessionIssuerUri(req);
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const { childTask, receipt } = await issueSessionHandoffReceipt(parent, session, {
      baseUrl,
      signingSecret: config.receipts?.signingSecret,
      coSignerSecret: config.receipts?.coSignerSecret,
      reqHost,
      sessionAct: sessionAct?.proof || sessionAct,
      targetAgent: sessionAct?.target_agent || sessionAct?.proof?.message?.targetAgent || null,
    });
    const aiListener = getAIListener();
    aiListener.activeTasks.set(childTask.taskId, childTask);
    if (parentJws && parent.issuerSignature?.jws && parent.issuerSignature.jws !== parentJws) {
      parent.issuerSignature = { ...parent.issuerSignature, jws: parentJws };
    }
    return { childTask, receipt, parentJws };
  }

  async function executeReadPrivate(req, accepted) {
    const resource = accepted.resource;
    const aiListener = getAIListener();
    const taskId = normalizeTaskIdForLookup(resource);
    const task = _findTask(aiListener, taskId) || _findTask(aiListener, resource);
    if (task) {
      const receipt = await buildReceipt(task, {
        baseUrl: sessionIssuerUri(req),
        signingSecret: config.receipts?.signingSecret,
        coSignerSecret: config.receipts?.coSignerSecret,
        reqHost: typeof req?.get === 'function' ? req.get('host') : null,
        persistSignature: true,
        readOnly: true,
      });
      const claims = decodeReceiptClaims(receipt);
      const view = mergeReceiptView(receipt);
      if (!receiptBindsSession(claims || view, accepted.session)) {
        return {
          status: 403,
          body: {
            error: 'forbidden',
            reason: 'resource_not_bound_to_session',
            message: 'Receipt is not bound to this session',
          },
        };
      }
      return {
        status: 200,
        body: {
          action: SESSION_ACT_ACTIONS.READ_PRIVATE,
          resource,
          private: {
            session: view.session || claims?.session || null,
            caller_binding: view.caller_binding || claims?.caller_binding || null,
            payment: view.payment || null,
            output: view.output || null,
            agent_pubkey: view.agent_pubkey || claims?.agent_pubkey || null,
            delegation_hash: view.delegation_hash || claims?.delegation_hash || null,
            session_expiry: view.session_expiry || claims?.session_expiry || null,
            parent_receipt_id: view.parent_receipt_id || claims?.parent_receipt_id || null,
          },
          proof: accepted.proof,
        },
      };
    }

    const identity = typeof agentRegistry?.getByWallet === 'function'
      ? agentRegistry.getByWallet(accepted.agent_pubkey)
      : null;
    const wantsBook = resource === 'book'
      || resource === 'slice'
      || (identity && String(resource) === String(identity.agent_id));
    if (identity && wantsBook) {
      const entries = usageSettled.listByAgent(identity.agent_id, { limit: 20 });
      const spent = typeof usageSettled.sumCollectedByAgent === 'function'
        ? usageSettled.sumCollectedByAgent(identity.agent_id)
        : 0n;
      const held = spendHolds
        ? spendHolds.openReserved('agent', identity.agent_id)
        : 0n;
      return {
        status: 200,
        body: {
          action: SESSION_ACT_ACTIONS.READ_PRIVATE,
          resource,
          book: await packBook(entries, identity.agent_id, 20, {
            identity,
            spent,
            held,
            session: identity.session || null,
          }),
          proof: accepted.proof,
        },
      };
    }

    return {
      status: 404,
      body: {
        error: 'not_found',
        reason: 'resource_not_found',
        message: 'No receipt or book slice for this SessionAct resource',
      },
    };
  }

  async function executeSessionAct(req, accepted) {
    const action = accepted.action;
    if (action === SESSION_ACT_ACTIONS.HANDOFF) {
      const taskId = normalizeTaskIdForLookup(accepted.resource);
      const aiListener = getAIListener();
      const parent = _findTask(aiListener, taskId) || _findTask(aiListener, accepted.resource);
      if (!parent) {
        return {
          status: 404,
          body: {
            error: 'not_found',
            reason: 'resource_not_found',
            message: `Task ${accepted.resource} not found`,
          },
        };
      }
      if (parent.kind === 'session_handoff' || parent.meta?.kind === 'session_handoff') {
        return {
          status: 400,
          body: {
            error: 'validation_error',
            message: 'Cannot handoff a child session receipt; assign from the genesis receipt',
          },
        };
      }
      const parentPayer = parent.meta?.payerWallet
        || parent.meta?.session?.payer_wallet
        || parent.meta?.payer_wallet
        || null;
      // Same gate as AuthorizeSession late-assign: only EVM payers bind.
      // Solana / non-address parent payers are skipped (isAddress false).
      if (parentPayer && ethers.isAddress(parentPayer)
        && !sessionMatchesSettledPayer(accepted.session, parentPayer)) {
        return {
          status: 403,
          body: {
            error: 'forbidden',
            reason: 'payer_mismatch',
            message: 'Session payer does not match the parent receipt payer',
          },
        };
      }
      const { childTask, receipt } = await issueChildHandoff(req, parent, accepted.session, accepted);
      logger.info({
        reqId: req.id,
        parent: parent.taskId,
        child: childTask.taskId,
        delegation: accepted.delegation_hash,
      }, 'Prove-key session handoff child receipt issued');
      return {
        status: 201,
        body: {
          status: 'session_handoff',
          action: SESSION_ACT_ACTIONS.HANDOFF,
          parent_receipt_id: parent.taskId,
          task_id: childTask.taskId,
          receipt,
          proof: accepted.proof,
        },
      };
    }

    if (action === SESSION_ACT_ACTIONS.READ_PRIVATE) {
      return await executeReadPrivate(req, accepted);
    }

    if (action === SESSION_ACT_ACTIONS.REDEEM) {
      // Collect/book redeem is not wired to session-delegation agent_pubkey in v1.
      // Prove-key verify has already succeeded (nonce consumed) before this stub.
      return {
        status: 501,
        body: {
          error: 'not_implemented',
          action: SESSION_ACT_ACTIONS.REDEEM,
          reason: 'not_implemented',
          verified: true,
          agent_key_type: AGENT_KEY_TYPE_SECP256K1,
          agent_pubkey: accepted.agent_pubkey,
          delegation_hash: accepted.delegation_hash,
          resource: accepted.resource,
          message: 'SessionAct redeem is not implemented in v1; collect stays GET|POST /v1/agents/:agent_id/book',
          proof: accepted.proof,
        },
      };
    }

    return {
      status: 400,
      body: {
        error: 'validation_error',
        reason: 'unknown_action',
        message: `Unknown SessionAct action; v1 supports ${SESSION_ACT_ACTION_LIST.join(', ')}`,
      },
    };
  }

  /**
   * Private Spend default for possession sessions. Registered agents get
   * vendor-blind mode automatically — providers see gateway-pooled credentials,
   * not end-customer topology. Demo keys never qualify.
   * @param {object} req - Express request
   * @returns {boolean}
   */
  function isPrivateSpendSession(req) {
    const key = req.headers['x-api-key']
      || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!key) return false;
    if (isDemoKey(key)) return false;
    const session = req.body?.session || req.headers['x-xfuel-session'] || null;
    if (!session) return false;
    const identity = agentRegistry.getBySession(String(session));
    return !!identity;
  }

  const aawp = aawpReaders(config.erc8004?.rpcUrl || config.settlement?.rpcUrl);
  const verifyBook = bindBookVerifier(agentRegistry);
  const verifyStoredReceipt = (receipt) =>
    verifyReceiptMultiKey(receipt, [config.receipts?.signingSecret, config.receipts?.coSignerSecret].filter(Boolean));

  // AkashML publishes no capacity signal and serves all live inference, so
  // without this an outage there is discovered by failing a customer's call.
  // Opt-in (`PROVIDER_HEALTH_PROBE=true`) because it spends real money on
  // requests nobody asked for; passive observation runs regardless.
  await startHealthProbes(async () => await getHubCatalog());

  // ── Proxy trust ──────────────────────────────────────────────────────────
  // Behind a TLS reverse proxy (Caddy/nginx), req.ip is the proxy's address
  // unless we trust the forwarded header. This is REQUIRED for correct per-IP
  // demo rate limiting — without it every demo user shares one IP bucket.
  // M2M_TRUST_PROXY: 'true' (trust all), a hop count, or a subnet string.
  const TRUST_PROXY = process.env.M2M_TRUST_PROXY;
  if (TRUST_PROXY) {
    app.set(
      'trust proxy',
      TRUST_PROXY === 'true' ? true : /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY,
    );
  }

  // ── Global middleware ────────────────────────────────────────────────────

  // Security headers (lightweight; avoids a helmet dependency). Hardens the
  // hosted public beta against MIME-sniffing, clickjacking and referrer leakage.
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    next();
  });

  // ── CORS ───────────────────────────────────────────────────────────────────
  // Principals' /book dashboard (www.chit402.com) POSTs to the gateway from the browser.
  // Set M2M_CORS_ORIGIN (e.g. '*' or one origin) to override the default product allowlist.
  // Registered before body parsing so even 400/413/429 error responses carry CORS headers.
  const CORS_ORIGIN_ENV = process.env.M2M_CORS_ORIGIN;
  const DEFAULT_CORS_ORIGINS = new Set([
    'https://www.chit402.com',
    'https://chit402.com',
    'http://localhost:5173',
  ]);
  const CORS_ALLOW_HEADERS = 'Content-Type, Authorization, X-API-Key, X-Chit-Ingest-Key, X-Chit-Strict-Model, X-PAYMENT, X-PAYMENT-NONCE, PAYMENT-SIGNATURE, PAYMENT-NONCE, X-XFuel-Session, x-xfuel-session, X-Chit-Board-Ops';

  function resolveCorsAllowOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return null;
    if (CORS_ORIGIN_ENV === '*') return '*';
    if (CORS_ORIGIN_ENV) return CORS_ORIGIN_ENV;
    return DEFAULT_CORS_ORIGINS.has(origin) ? origin : null;
  }

  const mcpHttpOn = mcpHttpEnabled();

  app.use((req, res, next) => {
    if (mcpHttpOn && isMcpHttpPath(req)) return next();
    const allowOrigin = resolveCorsAllowOrigin(req);
    if (!allowOrigin) return next();
    res.header('Access-Control-Allow-Origin', allowOrigin);
    res.header('Vary', 'Origin');
    // v1 x402: X-PAYMENT, X-PAYMENT-NONCE; v2 x402: PAYMENT-SIGNATURE, PAYMENT-NONCE
    res.header('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Expose-Headers', 'X-XFuel-Signature, x-xfuel-task-id, x-xfuel-provider, x-xfuel-compute-real, x-xfuel-payment-rail, x-xfuel-proof-status, x-xfuel-proof-url, x-xfuel-verify-url, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Chit-Requested-Model, X-Chit-Served-Model, X-Chit-Model-Substituted, X-Chit-Request-Salt, X-Chit-Served-Salt, X-Chit-Verifier-Min');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const parseGlobalJson = express.json({ limit: '1mb', verify: captureRawRequestBody });
  app.use((req, res, next) => {
    if (mcpHttpOn && isMcpHttpPath(req)) return next();
    return parseGlobalJson(req, res, next);
  });

  // JSON body-parse errors → clean 4xx (otherwise they hit the 500 handler).
  // Malformed JSON = 400; oversized body (> 1mb limit above) = 413.
  app.use((err, req, res, next) => {
    if (mcpHttpOn && isMcpHttpPath(req)) return next(err);
    if (!err) return next();
    if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'invalid_json', message: 'Request body is not valid JSON.' });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large', message: 'Request body exceeds the 1mb limit.' });
    }
    return next(err);
  });

  // Request ID
  app.use((req, _res, next) => {
    req.id = crypto.randomUUID();
    next();
  });

  // Settlement proof add-on: refused before any quote, 402 or settle unless
  // settlementProofEnabled() (env 'true' AND the SETTLEMENT_TIER_CLAIMS_SIGNED
  // code guard in settlement-proof-flag.js).
  app.use(refuseSettlementProofWhenOff);

  // Request logging
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      logger.info({
        reqId: req.id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - start,
      }, 'request');
    });
    next();
  });

  // ── Rate limiter ────────────────────────────────────────────────────────

  const rateLimiter = new RateLimiter(
    parseInt(process.env.M2M_RATE_WINDOW_MS) || 60_000,
    parseInt(process.env.M2M_RATE_MAX_HITS)  || 120,
  );

  // Demo key limiters: an aggressive per-IP dual window (minute + day). Only
  // consulted when a request presents the shared public demo key.
  const demoMinLimiter = new RateLimiter(60_000, DEMO_RATE_PER_MIN);
  const demoDayLimiter = new RateLimiter(24 * 60 * 60_000, DEMO_RATE_PER_DAY);

  function rateLimit(req, res, next) {
    const apiKey = req.headers['x-api-key'];

    // Public demo key → strict per-IP minute + day windows.
    if (DEMO_MODE && apiKey && apiKey === DEMO_API_KEY) {
      const ipKey = `demo:${req.ip || 'anon'}`;
      const okMin = demoMinLimiter.allow(ipKey);
      const okDay = okMin && demoDayLimiter.allow(ipKey);
      const info = demoMinLimiter.info(ipKey);
      res.set('X-RateLimit-Limit', String(DEMO_RATE_PER_MIN));
      res.set('X-RateLimit-Remaining', String(info.remaining));
      res.set('X-RateLimit-Reset', String(Math.ceil(info.resetMs / 1000)));
      if (!okMin || !okDay) {
        const overInfo = okMin ? demoDayLimiter.info(ipKey) : info;
        res.set('Retry-After', Math.ceil(overInfo.resetMs / 1000).toString());
        return res.status(429).json({
          error: 'rate_limit_exceeded',
          message: `Demo key limit reached (${DEMO_RATE_PER_MIN}/min, ${DEMO_RATE_PER_DAY}/day per IP). Use your own X-API-Key for higher limits.`,
          retryAfterMs: overInfo.resetMs,
        });
      }
      return next();
    }

    const key = apiKey || req.ip || 'anon';
    const allowed = rateLimiter.allow(key);
    const info = rateLimiter.info(key);
    res.set('X-RateLimit-Limit', String(rateLimiter.maxHits));
    res.set('X-RateLimit-Remaining', String(info.remaining));
    res.set('X-RateLimit-Reset', String(Math.ceil(info.resetMs / 1000)));
    if (!allowed) {
      res.set('Retry-After', Math.ceil(info.resetMs / 1000).toString());
      return res.status(429).json({
        error: 'rate_limit_exceeded',
        message: 'Too many requests — slow down.',
        retryAfterMs: info.resetMs,
      });
    }
    next();
  }

  // ── Auth middleware ─────────────────────────────────────────────────────

  function isAuthorised(req) {
    const apiKey = req.headers['x-api-key'];
    if (apiKey && isDemoKey(apiKey)) return false;

    // Dev / open mode when no keys are configured (demo keys never qualify — above)
    if (AUTHORISED_KEYS.size === 0 && RELAYER_ADDRESSES.size === 0) return true;
    if (apiKey && AUTHORISED_KEYS.has(apiKey)) {
      req.authMethod = 'api_key';
      return true;
    }
    if (verifyRelayerSignature(req)) {
      req.authMethod = 'relayer_sig';
      return true;
    }
    return false;
  }

  function authenticate(req, res, next) {
    if (isAuthorised(req)) return next();
    return res.status(401).json({
      error: 'unauthorized',
      message: 'Provide a valid X-API-Key header or X-Signature relayer authentication.',
    });
  }

  /** x402 v2 402 with PAYMENT-REQUIRED header (CDP Bazaar / validate require this). */
  function sendPaymentRequired(res, body, headers = {}) {
    const pr = headers['PAYMENT-REQUIRED']
      || Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
    res.set('PAYMENT-REQUIRED', pr);
    const exposed = res.get('Access-Control-Expose-Headers') || '';
    if (!/PAYMENT-REQUIRED/i.test(exposed)) {
      res.set('Access-Control-Expose-Headers', exposed
        ? `${exposed}, PAYMENT-REQUIRED`
        : 'PAYMENT-REQUIRED');
    }
    return res.status(402).json(body);
  }

  /** Public discovery 402 for CDP re-fetch / validate (no API key, never fulfills). */
  async function publicTaskRequestChallenge(req) {
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const x = config.x402;
    const issueBlock = await readHeadBlock(evmRpcUrlFor(x.network, x), 250);
    const { body, headers } = await buildPaymentChallenge({
      taskId: `x402-discovery-${req.id || Date.now()}`,
      maxAmountRequired: String(x.usdcPriceDefault || '10000'),
      network: x.network,
      payTo: x.payTo,
      baseUrl,
      // Dual-network (2026-08-22): include Solana accepts entry when solana.enabled.
      // Per Section 3.5 — mirrors runX402Handshake; fail closed when payTo missing.
      solana: x.solana?.enabled ? {
        enabled: true,
        payTo: x.solana.payTo,
        network: x.solana.network,
      } : undefined,
    }, { issueBlock });
    return { body, headers };
  }

  // Apply rate-limit + auth to API routes. /task-request and /a2a-message are
  // rate-limited but NOT auth-gated: unauth callers must get HTTP 402 (not 401).
  // /a2a-message reuses the /v1 chat handshake + fulfillment (same x402 floor).
  app.use('/task-request',  rateLimit);
  app.use('/task-quote',    rateLimit, authenticate);
  app.use('/prove-result',  rateLimit, authenticate);
  app.use('/a2a-message',   rateLimit);
  app.use('/a2a-settle-fair-exchange', rateLimit, authenticate);
  app.use('/task-status',   rateLimit, authenticate);
  app.use('/webhook',       rateLimit, authenticate);
  app.use('/erc8004/validate', rateLimit, authenticate);
  app.use('/v1/agents', rateLimit);

  // GET /task-request — public x402 discovery probe (CDP validate uses GET or POST)
  app.get('/task-request', async (req, res) => {
    const { body, headers } = await publicTaskRequestChallenge(req);
    return sendPaymentRequired(res, body, headers);
  });

  // ═══════════════════════════════════════════════════════════════════════
  // POST /task-request — Submit an AI intent
  // ═══════════════════════════════════════════════════════════════════════

  app.post('/task-request', async (req, res) => {
    // Check for payment header first — a CDP-native caller (Bankr, Bazaar) may
    // send PAYMENT-SIGNATURE or X-PAYMENT without an API key. If they have a
    // payment header, run the handshake; only return a discovery 402 if there
    // is no payment header AND no authorization. Per ADR 0008 rolling settlement:
    // keyed callers still get the fronted first call when no payment is present.
    const { header: paymentHeader } = extractPaymentHeader(req);
    const isAuth = isAuthorised(req);
    if (!isAuth && !paymentHeader) {
      // Unauthenticated + no payment header → discovery 402 (never free serve)
      const { body, headers } = await publicTaskRequestChallenge(req);
      return sendPaymentRequired(res, body, headers);
    }

    // ════════════════════════════════════════════════════════════════════════
    // CRITICAL: Validate body BEFORE any payment settlement can run.
    //
    // Root cause of Bankr incident (2026-08-21): a CDP-native buyer sent
    // PAYMENT-SIGNATURE with an empty body. The gateway settled $0.01 USDC
    // before returning 400 validation_error. The fix: validation runs FIRST,
    // OUTSIDE the try block that contains settlement code, so an invalid body
    // returns 400 WITHOUT calling the facilitator settle endpoint.
    // ════════════════════════════════════════════════════════════════════════
    const validationErrors = validateTaskRequestBody(req.body || {});
    if (validationErrors.length > 0) {
      return res.status(400).json({ error: 'validation_error', details: validationErrors });
    }

    try {
      const {
        message_type,       // required – one of MESSAGE_TYPES
        chain_id,           // required – destination chain (CHAIN_IDS)
        amount,             // required – gross task value (string)
        fee_bps,            // optional – override BPS (50-100), default 50
        sender,             // required – sender address / identifier
        model_id,           // optional – ML model hash (for INFERENCE_REQUEST)
        input_hash,         // optional – hash of input data
        input,              // optional – raw input/prompt; enables full 6-tier routing (M2M_USE_FULL_ROUTER)
        messages,           // optional – chat messages[]; enables full router (alt to input)
        tools,              // optional – OpenAI tool definitions, forwarded to the hub
        tool_choice,        // optional – 'auto' | 'none' | {type:'function',function:{name}}
        max_tokens,         // optional – output budget; the hub default is 500
        temperature,        // optional – sampling temperature
        output_hash,        // optional – hash of output (for COMPUTE_RESULT)
        theta_recipient,    // optional – Theta EVM address for settlement
        max_gpu_hours,      // optional – Akash GPU lease duration
        subnet_id,          // optional – Bittensor subnet UID (for TAO routing)
        ibc_channel,        // optional – explicit IBC channel override
        memo,               // optional – free-form memo
        proof_system,       // optional – inference proof system: 'sp1' | 'zkgpt' (Phase 1); default 'sp1'
        proof_tier,         // optional – requested assurance tier (Phase 4): signed|settlement|inference|tee|zk-spotcheck|zk-full
        callback_url,       // optional – per-task webhook; receives TaskSettled on completion
        callback_secret,    // optional – HMAC secret for this task's callback (else WEBHOOK_SECRET)
        parent_task_id,     // optional – prior task in a multi-hop / A2A receipt chain
        a2a_message_id,     // optional – link this task to an A2A message id
        correlation_id,     // optional – free-form swarm / session correlation
      } = req.body || {};

      // ── Payment rail (USDC via x402 default; legacy tfuel only if opted in) ─
      // Buyer settlement is USDC on Base (ADR 0002). TFUEL is not a buyer rail
      // for go-forward GTM — only when X402_FALLBACK_TFUEL or explicit rail.
      //
      // Rolling settlement (ADR 0008): charge the previous call's *measured*
      // cost-plus bill on this request. You pay for the last call; /task-quote
      // is a forecast of the next one.
      let paymentRail = config.x402?.defaultRail || 'usdc';
      let paymentRef = null;
      let settledAmount = null;
      let quotedAmount = null;
      let payerWallet = null;
      let payTo = null;
      let paymentAsset = null;
      let settleAuthNonce = null;
      // The payment this HTTP response settled, even when rolling stamps the
      // ref onto a previous task and leaves this call's paymentRef empty.
      let settledResponseRef = null;
      let settledResponsePayer = null;
      let rollingMeta = null;
      let ceilingQuote = null;
      {
        const rail = resolveRail(req.body);
        if (rail === 'usdc' && config.x402.enabled) {
          if (rollingEnabled()) {
            const payerId = payerBucket(req, apiKeyHashFromReq(req));
            // Check both v1 (X-PAYMENT) and v2 (PAYMENT-SIGNATURE) headers.
            // PR 205 added PAYMENT-SIGNATURE support to the handshake, but rolling
            // hasPayment was still checking only X-PAYMENT — so a CDP-native buyer
            // looked like "no payment" and was fronted instead of settled.
            const hasPayment = !!paymentHeader;
            ceilingQuote = await quoteResolved(req.body);
            const decision = rollingDecision({
              payerId,
              hasPayment,
              ceiling: ceilingQuote.amount,
            });
            rollingMeta = { fronted: false, payerId, action: decision.action };

            if (decision.action === 'serve_free') {
              paymentRail = 'usdc';
              rollingMeta.fronted = true;
            } else {
              const handshakeTaskId = decision.pending?.taskId || `x402-${req.id}`;
              const handshakeAmount = decision.pending ? decision.amount : null;
              // Pass the public base URL for CDP Bazaar cataloging (absolute resource URLs)
              const handshakeBaseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
              const handshakeResource = `${String(handshakeBaseUrl || '').replace(/\/$/, '')}/task-request`;
              const hs = await runX402Handshake(req, {
                taskId: handshakeTaskId,
                amount: handshakeAmount,
                baseUrl: handshakeBaseUrl,
                resource: handshakeResource,
                strictTaskId: !!decision.pending,
              });
              if (hs.kind === 'issuance_paused') {
                return res.status(503).json({ error: 'issuance_paused' });
              }
              if (hs.kind === 'challenge') {
                return sendPaymentRequired(res, hs.body);
              }
              if (hs.kind === 'settled') {
                if (bindingEnforced(config.x402) && hs.confirmed !== true) {
                  return sendPublicInternal(res, new Error('unconfirmed settlement'), 'x402 settle', 'settle_unconfirmed', req);
                }
                settledResponseRef = hs.paymentRef || null;
                settledResponsePayer = hs.payerWallet || null;
                if (decision.pending) {
                  const pendingOk = paymentBindsDebt(decision.pending, {
                    quotedAmount: hs.quotedAmount,
                    settledAmount: hs.settledAmount,
                    route: hs.route,
                    taskId: hs.taskId,
                  }) && (samePayee(hs.payTo, config.x402.payTo) || (decision.payTo && samePayee(hs.payTo, decision.payTo)));
                  if (!pendingOk) {
                    markSettleFailed(payerId, 'challenge_mismatch');
                    return res.status(402).json({ error: 'challenge_mismatch', code: 'challenge_mismatch' });
                  }
                  const listener = getAIListener();
                  const owed = listener?.activeTasks?.get(decision.pending.taskId);
                  if (owed) {
                    applyPaymentToOwedTask(owed, {
                      paymentRef: hs.paymentRef,
                      settledAmount: hs.settledAmount,
                      quotedAmount: hs.quotedAmount,
                      protocolFeeBps: owed.feeBps || AI_TASK_FEE_BPS,
                    });
                    listener.activeTasks.set(owed.taskId, owed);
                  } else {
                    logger.warn(
                      { payerId, taskId: decision.pending.taskId, amount: hs.settledAmount },
                      'rolling-settlement: settled payment but owed task was gone',
                    );
                  }
                  markSettled(payerId);
                  paymentRail = 'usdc';
                  paymentRef = null;
                  settledAmount = null;
                  rollingMeta.fronted = true;
                  rollingMeta.settled_task_id = decision.pending.taskId;
                } else {
                  paymentRail = 'usdc';
                  paymentRef = hs.paymentRef;
                  settledAmount = hs.settledAmount;
                  quotedAmount = hs.quotedAmount || null;
                  payerWallet = hs.payerWallet || null;
                  payTo = hs.payTo || null;
                  paymentAsset = hs.asset || null;
                  settleAuthNonce = settleAuthNonceHex(hs.nonce);
                }
              } else {
                if (decision.pending) markSettleFailed(payerId, hs.code || hs.reason);
                if (hs.reason === 'gateway_not_configured') {
                  return res.status(503).json({ error: 'x402_unavailable', code: 'gateway_not_configured' });
                }
                if (isBindingRefusal(hs.code || hs.reason)) {
                  return sendX402Failure(res, hs);
                }
                if (config.x402.fallbackToTfuel && tfuelBuyerRailAllowed(config.x402.network)) {
                  logger.warn({ reqId: req.id, reason: hs.reason }, 'x402 failed — legacy TFUEL fallback (opt-in)');
                  paymentRail = 'tfuel';
                  rollingMeta = null;
                } else {
                  return res.status(402).json({ error: 'verify_failed', code: 'verify_failed' });
                }
              }
            }
          } else {
            // Pass the public base URL for CDP Bazaar cataloging (absolute resource URLs)
            const handshakeBaseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
            const handshakeResource = `${String(handshakeBaseUrl || '').replace(/\/$/, '')}/task-request`;
            const decision = await runX402Handshake(req, {
              taskId: `x402-${req.id}`,
              baseUrl: handshakeBaseUrl,
              resource: handshakeResource,
            });
            if (decision.kind === 'issuance_paused') {
              return res.status(503).json({ error: 'issuance_paused' });
            }
            if (decision.kind === 'challenge') {
              return sendPaymentRequired(res, decision.body);
            }
            if (decision.kind === 'settled') {
              if (bindingEnforced(config.x402) && decision.confirmed !== true) {
                return sendPublicInternal(res, new Error('unconfirmed settlement'), 'x402 settle', 'settle_unconfirmed', req);
              }
              paymentRail = 'usdc';
              paymentRef = decision.paymentRef;
              settledAmount = decision.settledAmount || null;
              quotedAmount = decision.quotedAmount || null;
              payerWallet = decision.payerWallet || null;
              settledResponseRef = decision.paymentRef || null;
              settledResponsePayer = decision.payerWallet || null;
              payTo = decision.payTo || null;
              paymentAsset = decision.asset || null;
              settleAuthNonce = settleAuthNonceHex(decision.nonce);
            } else {
              if (decision.reason === 'gateway_not_configured') {
                return res.status(503).json({ error: 'x402_unavailable', code: 'gateway_not_configured' });
              }
              if (isBindingRefusal(decision.code || decision.reason)) {
                return sendX402Failure(res, decision);
              }
              if (config.x402.fallbackToTfuel && tfuelBuyerRailAllowed(config.x402.network)) {
                logger.warn({ reqId: req.id, reason: decision.reason }, 'x402 failed — legacy TFUEL fallback (opt-in)');
                paymentRail = 'tfuel';
              } else {
                return res.status(402).json({ error: 'verify_failed', code: 'verify_failed' });
              }
            }
          }
        } else if (rail === 'tfuel') {
          if (!tfuelBuyerRailAllowed(config.x402.network)) {
            logger.warn({ reqId: req.id, network: config.x402.network }, 'explicit TFUEL rail refused on mainnet');
            return res.status(402).json({ error: 'verify_failed', code: 'verify_failed' });
          }
          paymentRail = 'tfuel';
        }
      }

      // ── Authoritative gross ───────────────────────────────────────────
      // Gross is what was SETTLED, never what the caller declared. The buyer
      // authorizes against a bound 402 challenge, so the settled amount is the
      // only figure a receipt may attest — otherwise `amount` and the collected
      // payment are two independent numbers and a $0.01 payment can mint a $1.00
      // receipt. The declared `amount` remains authoritative only for rails with
      // no settlement to derive from (legacy TFUEL). See ../../../docs/bug-bounty.md.
      //
      // A rolling-fronted call has not been paid yet: gross stays 0 until the
      // next request settles the measured bill onto this task_id.
      let grossAmount = String(amount);
      if (rollingMeta?.fronted) {
        grossAmount = '0';
      } else if (settledAmount) {
        if (settledAmount !== grossAmount) {
          logger.warn(
            { reqId: req.id, declared: grossAmount, settled: settledAmount },
            'task-request: declared amount diverges from settled x402 payment — '
            + 'receipt reports the settled amount',
          );
        }
        grossAmount = settledAmount;
      }

      // ── Provider float COGS gate (ADR 0005) ─────────────────────────────
      // Select/gate here, but burn AFTER inference against the provider that
      // actually served (see ai-listener reconcile). Burning preferred early
      // mis-attributes COGS when preferred_provider ≠ routed provider.
      const floatMgr = getFloatManager({
        floatsJson: config.providerFloats?.json,
        cogsBps: config.providerFloats?.cogsBps,
        defaultProvider: config.providerFloats?.defaultProvider,
        enforce: config.providerFloats?.enforce,
      }); // first call seeds singleton from config; burns persist in-process
      // Two different questions, and conflating them pinned every default
      // request to a hub it could not be served from. `requestedProvider` is
      // what the caller asked for and is the only thing allowed to steer
      // routing; the float default is a treasury choice about which COGS float
      // to debit, and must not decide where inference runs.
      const requestedProvider = req.body?.preferred_provider || req.body?.provider || null;
      const preferredProvider = requestedProvider
        || config.providerFloats?.defaultProvider
        || null;
      let estimatedCogs = null;
      try {
        const { body: priced, model } = await resolvePricingModel(req.body);
        const est = await estimateCogsFromRequest({
          modelId: model || priced?.model_id,
          promptTokens: promptTokensFor(priced),
          maxOutputTokens: quotedMaxOutputTokens(priced),
        });
        if (est.basis === 'estimated') estimatedCogs = est.amount;
      } catch {
        // Catalog down — selectForQuote falls back to bps of our price.
      }
      const usdcQuote = paymentRail === 'usdc'
        ? (settledAmount || ceilingQuote?.amount || await priceUSDCResolved(req.body) || grossAmount || config.x402?.usdcPriceDefault || '10000')
        : (grossAmount || '0');
      const floatPick = floatMgr.selectForQuote(usdcQuote, preferredProvider, { estimatedCogs });
      if (!floatPick.ok) {
        return res.status(503).json({
          error: 'provider_float_exhausted',
          reason: floatPick.reason,
          estimated_cogs: floatPick.estimated?.toString?.() || String(floatPick.estimated),
          note: 'Prepaid provider float cannot cover COGS. Refill from treasury (../../../docs/adr/0005-provider-float-cogs.md).',
        });
      }
      // Pending COGS — filled in by reconcileAfterServe once a provider wins.
      const pendingCogs = {
        estimated: floatPick.estimated?.toString?.() || String(floatPick.estimated || '0'),
        // What the buyer actually pays, so the post-serve reconcile can compare it
        // to measured COGS and shout when a route is sold below cost.
        gross: String(usdcQuote || '0'),
        preferred_provider: preferredProvider,
        float_id: floatPick.float?.id || null,
        unconstrained: !!floatPick.unconstrained,
        soft: !!floatPick.soft,
      };

      // ── Fee calculation ───────────────────────────────────────────────

      const effectiveFeeBps = fee_bps || AI_TASK_FEE_BPS;
      const { feeAmount, netAmount, feeBps: appliedBps } =
        calculateTaskFee(grossAmount, effectiveFeeBps);

      // ── Session delegation (bind-at-settle) ───────────────────────────
      // Proof rides alongside x402/payment auth. Receipt JWS is born bound.
      let boundSession = null;
      {
        const bind = bindSessionFromRequest(req, {
          expectedPayer: payerWallet,
          issuerUri: sessionIssuerUri(req),
          verifyingContract: config.sessionDelegation?.verifyingContract,
          store: sessionStore,
        });
        if (bind.error) {
          // x402 may already have settled. Do not 400 without a task_id /
          // signed receipt — drop the session and continue unbound.
          if (paymentRef || settledAmount) {
            logger.warn({
              reqId: req.id,
              reason: bind.error.reason,
              paymentRef,
            }, 'session-delegation: invalid proof after settle — issuing unbound receipt');
          } else {
            return res.status(400).json({
              error: 'session_delegation_invalid',
              reason: bind.error.reason,
              message: 'AuthorizeSession proof failed; receipt would not be bound at settle',
            });
          }
        }
        if (bind.bound) boundSession = bind.session;
      }

      // ── Build intent for ai-listener processing ───────────────────────

      const intent = {
        type:           message_type,
        sender,
        recipient:      theta_recipient || null,
        // Settled gross, not the caller's declaration — receipts, fee math, SP1
        // public values and assurance-tier floors all read this.
        amount:         grossAmount,
        denom:          chain_id === CHAIN_IDS.BITTENSOR ? 'vtao'
                          : chain_id === CHAIN_IDS.BASE ? 'usdc'
                          : 'uosmo',
        thetaRecipient: theta_recipient || null,
        modelId:        model_id || null,
        inputHash:      input_hash || null,
        input:          input || null, // raw prompt for full 6-tier router (optional; input_hash stays for privacy/proof)
        messages:       Array.isArray(messages) ? messages : null,
        // Tool definitions travel with the intent so the paid path can run the
        // same agent loop as /v1. They also decide how `xfuel/auto` resolves —
        // see requestShape() in hub-catalog.js.
        tools:          Array.isArray(tools) && tools.length ? tools : null,
        toolChoice:     tool_choice ?? null,
        // The quote already meters `max_tokens` (pricing.js), so not forwarding it
        // billed the caller's ceiling and then ran the adapter's own default.
        maxTokens:      max_tokens ?? null,
        temperature:    temperature ?? null,
        maxGpuHours:    max_gpu_hours || null,
        nonce:          null, // assigned by listener
        memo:           memo || null,
        chain:          chain_id,
        subnetId:       subnet_id || null,
        ibcChannel:     ibc_channel || null,
        outputHash:     output_hash || null,
        proofSystem:    proof_system || 'sp1', // Phase 1: 'sp1' | 'zkgpt' for inference
        proofTier:      proof_tier || null,    // Phase 4: requested assurance tier (signed|settlement|inference|tee|zk-spotcheck|zk-full)
        paymentRail,    // 'usdc' (x402) | legacy 'tfuel'
        paymentRef,     // x402 settlement ref (network:txRef) or null
        // Preferred compute provider (float id / hub) — float accounting.
        preferredProvider,
        // Caller's explicit hub choice, if any. Null means "route by model".
        requestedProvider,
        // Cost control: whether this request's API key may trigger a Tier-1 ZK
        // proof. When false, the task still settles + returns a signed receipt,
        // but the expensive SP1 proof is skipped (see prove-gate.js).
        proveAllowed:   proveAllowedForKey(req.headers['x-api-key']),
      };

      const meta = {
        chain:   chain_id,
        txHash:  `api-${req.id}`,
        height:  0,
        source:  'server.js',
        // Float attribution; actual provider + COGS filled after serve.
        preferredProvider,
        requestedProvider,
        provider: preferredProvider || null,
        pendingCogs,
        providerCogs: null,
        // Buyer attribution (hash only) for Private Spend /stats/me
        apiKeyHash: apiKeyHashFromReq(req),
        // Payer wallet from x402 settlement (for caller_binding entitlement proof)
        payerWallet: boundSession?.payer_wallet || payerWallet,
        quotedAmount: quotedAmount || null,
        boundSettledAmount: settledAmount || null,
        payTo: payTo || null,
        paymentAsset: paymentAsset || null,
        ...(settleAuthNonce ? { settleAuthNonce } : {}),
        session: boundSession,
        agentPubkey: boundSession?.agent_pubkey || null,
        ...(() => {
          const privacyCtx = resolvePrivateSpendContext(req, {
            privateSpendCfg: config.privateSpend,
            isPrivateSpendSession,
          });
          return {
            privateSpend: privacyCtx.privateSpend,
            privacyMode: privacyCtx.privateSpend ? 'vendor_blind' : null,
            privacyProduct: privacyCtx.product,
            privacyAttest: privacyCtx.privateAttest ? 'tier2' : null,
          };
        })(),
        // Multi-hop / A2A receipt lineage (Sprint 3)
        parentTaskId: parent_task_id || null,
        a2aMessageId: a2a_message_id || null,
        correlationId: correlation_id || null,
        rolling: rollingMeta,
        pricing: (!rollingMeta?.fronted && ceilingQuote) ? ceilingQuote : null,
      };

      // ── Route via AIListener ──────────────────────────────────────────

      const aiListener = getAIListener();
      const taskId = `m2m-task-${++_taskNonce}-${Date.now()}`;

      // Register the task in the listener's active tasks map so
      // /task-status and /prove-result can query it.
      const task = {
        taskId,
        intent,
        meta,
        status:     'pending',
        createdAt:  Date.now(),
        updatedAt:  Date.now(),
        feeAmount,
        netAmount,
        feeBps:     appliedBps,
        sp1Proof:   null,
        result:     null,
        callbackUrl:    callback_url || null,
        callbackSecret: callback_secret || null,
      };

      aiListener.activeTasks.set(taskId, task);

      // Fire-and-forget: process asynchronously (matches ai-listener flow)
      await aiListener._processAIIntent(intent, meta).catch(err => {
        logger.error({ err, taskId }, 'Async AI intent processing failed');
      });

      // Update the task reference with the one the listener created
      // (the listener generates its own taskId inside _processAIIntent —
      //  we override so the caller can track it)
      const listenerTask = [...aiListener.activeTasks.values()]
        .find(t => t.meta?.txHash === meta.txHash && t.taskId !== taskId);

      const effectiveTaskId = listenerTask ? listenerTask.taskId : taskId;

      logger.info({
        reqId: req.id,
        taskId: effectiveTaskId,
        messageType: message_type,
        chainId: chain_id,
        amount: grossAmount,
        feeAmount,
        netAmount,
        feeBps: appliedBps,
      }, 'Task request accepted');

      const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
      const taskBaseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const verifyUrl = buildVerifyUrl(taskBaseUrl, effectiveTaskId, { reqHost });
      const taskResourceUrl = taskBaseUrl
        ? `${String(taskBaseUrl).replace(/\/$/, '')}/task-request`
        : null;

      await setX402PaymentResponseHeaders(res, {
        ref: settledResponseRef,
        payer: settledResponsePayer,
        resourceUrl: taskResourceUrl,
      });

      // Stored feeAmount/netAmount still feed the TFUEL prover path. The JSON
      // below does not publish that split on USDC/x402.
      const economics = publishedPaymentEconomics({
        rail: paymentRail,
        grossAmount,
        paymentRef,
        cogs: ceilingQuote?.provider_cogs ?? estimatedCogs ?? pendingCogs.estimated,
        pricing: ceilingQuote,
        feeAmount,
        netAmount,
        feeBps: appliedBps,
      });

      return res.status(202).json({
        task_id:       effectiveTaskId,
        status:        'accepted',
        message_type,
        chain_id,
        ...economics,
        payment_rail:  paymentRail,
        payment_ref:   paymentRef,
        ...(rollingMeta ? {
          rolling: {
            this_call_billed_on: rollingMeta.fronted ? 'next_request' : 'this_request',
            pays_previous_task: rollingMeta.settled_task_id || null,
          },
        } : {}),
        // Canonical shareable proof link (public, no-auth). Same value as _links.receipt.
        verify_url:    verifyUrl,
        fee_info: feeInfoFor(paymentRail, economics, appliedBps),
        _links: {
          status:  `/task-status?task_id=${effectiveTaskId}`,
          proof:   `/prove-result?task_id=${effectiveTaskId}`,
          receipt: verifyUrl,   // public, no-auth, shareable
        },
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /task-request error', 'task_request_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // POST /task-quote — Price a task (USDC via x402). Includes float COGS status.
  // ═══════════════════════════════════════════════════════════════════════

  app.post('/task-quote', async (req, res) => {
    try {
      const { amount, preferred_provider, provider } = req.body || {};
      // The same engine that prices the 402 challenge, so the preview cannot
      // quote one pricing model while the challenge charges another. It also
      // resolves the alias, because `xfuel/auto` prices differently for agent
      // work than for a short completion.
      const quote = await quoteResolved(req.body);
      const usdcAmount = quote.amount;
      const floatMgr = getFloatManager({
        floatsJson: config.providerFloats?.json,
        cogsBps: config.providerFloats?.cogsBps,
        defaultProvider: config.providerFloats?.defaultProvider,
        enforce: config.providerFloats?.enforce,
      });
      const pref = preferred_provider || provider || floatMgr.defaultProvider || null;
      const floatPick = floatMgr.selectForQuote(usdcAmount, pref);
      return res.json({
        recommended: 'usdc',
        default_rail: config.x402.defaultRail || 'usdc',
        settlement_home: 'base',
        strategy: 'crypto-routing-machine',
        rails: {
          usdc: {
            rail: 'usdc',
            enabled: config.x402.enabled,
            asset: config.x402.asset,
            network: config.x402.network,
            decimals: 6,
            amount: usdcAmount,
            pay_to: config.x402.payTo,
            note: 'Buyer settlement: x402 USDC on Base. Submit /task-request with payment.rail="usdc".',
            // Show the working. A buyer who can see which inputs moved the price
            // can shrink the bill themselves — which is the point of the receipt.
            pricing: {
              basis: quote.basis,
              floor_applied: quote.floor_applied,
              prompt_tokens: quote.prompt_tokens,
              max_output_tokens: quote.max_output_tokens,
              rate_per_million: quote.rate,
              // Which model this price is for. `xfuel/auto` resolves differently
              // for agent work than for a short completion, and the two sit in
              // different rate-card rows, so the alias alone does not explain the
              // number.
              requested_model: quote.requested_model,
              priced_model: quote.priced_model,
              // Under cost-plus the buyer can rebuild the figure: rate_per_million
              // is the provider's, and the receipt signs the measured COGS to
              // check it against once the work has run.
              ...(quote.basis === 'cost_plus' ? {
                provider_cogs: quote.provider_cogs,
                platform_fee: quote.platform_fee,
                fee_bps: quote.fee_bps,
                ...(quote.tier2_proof && quote.tier2_proof !== '0'
                  ? { tier2_proof: quote.tier2_proof }
                  : {}),
              } : {}),
              note: quoteNote(quote),
            },
          },
          // Legacy buyer rail — not go-forward GTM. Prefer USDC; provider TFUEL is ops float only.
          tfuel: {
            rail: 'tfuel',
            legacy: true,
            deprecated: true,
            amount: amount || null,
            note: 'Legacy optional buyer rail only. Do not use for new integrations — provider TFUEL is prepaid float COGS, not settlement home (ADR 0002 / 0005).',
          },
        },
        provider_cogs: {
          estimated: floatPick.estimated?.toString?.() || String(floatPick.estimated),
          cogs_bps: floatMgr.cogsBps,
          float_ok: !!floatPick.ok,
          selected_provider: floatPick.float?.id || pref || null,
          soft: !!floatPick.soft,
          unconstrained: !!floatPick.unconstrained,
        },
        provider_floats: floatMgr.publicSummary(),
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /task-quote error', 'task_quote_failed', req);
    }
  });

  /** Explain the number in the terms of the model that produced it. */
  function quoteNote(quote) {
    if (quote.basis === 'cost_plus') {
      const pct = (Number(quote.fee_bps || 0) / 100).toFixed(2).replace(/\.?0+$/, '');
      return `Provider cost plus ${pct}%. rate_per_million is the provider's own rate, `
        + 'not ours; provider_cogs is that rate applied to the prompt and the max_tokens '
        + 'ceiling. The receipt signs the measured COGS, so this is checkable after the '
        + 'fact. Lowering max_tokens lowers the quote.';
    }
    if (quote.basis === 'model_price') return 'Flat per-model price.';
    return 'Metered on prompt size + the max_tokens ceiling, with a floor. Output is quoted '
      + 'at the ceiling because the x402 exact scheme prices before the work runs; lowering '
      + 'max_tokens lowers the quote.';
  }

  // ═══════════════════════════════════════════════════════════════════════
  // POST /erc8004/validate — Turn an XFuel receipt into an ERC-8004 validation
  //   verdict. XFuel is a *validator*: an agent opens a validationRequest naming
  //   the XFuel validator address; this endpoint returns the ready-to-submit
  //   validationResponse (score + evidence + calldata). Non-custodial by default;
  //   set ERC8004_AUTO_SUBMIT=true (+ submitter key + adapter) to push on-chain.
  // ═══════════════════════════════════════════════════════════════════════

  const ERC8004_ADAPTER_ABI = [
    'function submitValidation(bytes32 requestHash, uint256 agentId, uint8 response, string responseURI, bytes32 responseHash, string tag, bytes32 taskIdHash) external',
  ];

  app.post('/erc8004/validate', async (req, res) => {
    try {
      const { task_id, request_hash, agent_id } = req.body || {};
      if (!task_id || !request_hash || agent_id === undefined || agent_id === null) {
        return res.status(400).json({
          error: 'validation_error',
          message: 'task_id, request_hash, and agent_id are required',
        });
      }

      const aiListener = getAIListener();
      const task = _findTask(aiListener, task_id);
      if (!task) {
        return res.status(404).json({ error: 'not_found', message: `Task ${task_id} not found` });
      }

      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const receipt = await buildReceipt(task, {
        baseUrl,
        signingSecret: config.receipts?.signingSecret,
        coSignerSecret: config.receipts?.coSignerSecret,
        viPolicy: config.verifiedInference,
        persistSignature: true,
      });

      let record;
      try {
        record = buildValidationRecord(receipt, { requestHash: request_hash, agentId: agent_id });
      } catch (e) {
        return res.status(400).json({ error: 'validation_error', message: e.message });
      }

      if (!record.eligible) {
        return res.status(409).json({ error: 'not_validatable', message: record.reason, validation: record });
      }

      const validatorAddress = config.erc8004.validatorAddress;
      const adapterAddress = config.erc8004.adapterAddress;

      // Ready-to-submit call (adapter path): the agent/operator or XFuel can broadcast this.
      let submit = null;
      if (adapterAddress) {
        const iface = new ethers.Interface(ERC8004_ADAPTER_ABI);
        submit = {
          to: adapterAddress,
          method: 'submitValidation',
          args: [
            record.request_hash, record.agent_id, record.response,
            record.response_uri || '', record.response_hash, record.tag, record.task_id_hash,
          ],
          data: iface.encodeFunctionData('submitValidation', [
            record.request_hash, record.agent_id, record.response,
            record.response_uri || '', record.response_hash, record.tag, record.task_id_hash,
          ]),
        };
      }

      // Optional: XFuel pushes the verdict on-chain itself (custodial submitter key).
      let submitted = null;
      if (config.erc8004.autoSubmit && config.erc8004.submitterKey && adapterAddress && config.erc8004.rpcUrl) {
        try {
          const provider = new ethers.JsonRpcProvider(config.erc8004.rpcUrl);
          const wallet = new ethers.Wallet(config.erc8004.submitterKey, provider);
          const adapter = new ethers.Contract(adapterAddress, ERC8004_ADAPTER_ABI, wallet);
          const tx = await adapter.submitValidation(
            record.request_hash, record.agent_id, record.response,
            record.response_uri || '', record.response_hash, record.tag, record.task_id_hash,
          );
          submitted = { tx_hash: tx.hash };
        } catch (e) {
          logger.error({ err: e, reqId: req.id }, 'ERC-8004 auto-submit failed');
          submitted = { error: e.message };
        }
      }

      return res.json({
        validation: record,
        validator_address: validatorAddress,
        registry_address: config.erc8004.registryAddress,
        adapter_address: adapterAddress,
        submit,
        submitted,
        note: 'ERC-8004 score: 0=failed, 100=passed. The tag conveys the Chit assurance tier. ' +
          'Submit `submit.data` from the Chit validator address (or SUBMITTER_ROLE on the adapter).',
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /erc8004/validate error', 'erc8004_validate_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // GET /prove-result — Retrieve ZK settlement proof for a completed task
  // ═══════════════════════════════════════════════════════════════════════

  app.get('/prove-result', async (req, res) => {
    try {
      const { task_id } = req.query;

      if (!task_id) {
        return res.status(400).json({
          error: 'validation_error',
          message: 'task_id query parameter is required',
        });
      }

      const aiListener = getAIListener();
      const task = _findTask(aiListener, task_id);

      if (!task) {
        return res.status(404).json({
          error: 'not_found',
          message: `Task ${task_id} not found`,
        });
      }

      // Task must be completed or fee_collected before a proof is available
      if (!['completed', 'fee_collected'].includes(task.status)) {
        return res.status(409).json({
          error: 'task_not_settled',
          message: `Task is in "${task.status}" state — proof is only available after completion.`,
          task_id,
          status: task.status,
        });
      }

      // TFUEL still publishes the protocol split. USDC publishes settled amount.
      const feeBps   = task.feeBps || AI_TASK_FEE_BPS;
      const legacyFee = calculateTaskFee(task.intent?.amount || '0', feeBps);
      const economics = paymentEconomicsForTask(task, {
        feeAmount: task.feeAmount || legacyFee.feeAmount,
        netAmount: legacyFee.netAmount,
        feeBps,
      });

      const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
      const proofPayload = {
        task_id:        task.taskId,
        status:         task.status,
        proof_outcome:  proofOutcomeOf(task),
        verify_url:     buildVerifyUrl(baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts), task.taskId, { reqHost }),
        sp1_proof:      task.sp1Proof || null,
        // Phase 2 (flag-gated): x402 payment commitment bound into the proof.
        payment_binding: task.sp1Proof?.paymentBinding || null,
        fee: {
          ...economics,
          fee_collector: process.env.X402_PAY_TO || config.osmosis?.feeCollectorContract || '(not configured)',
          revenue_split: describeSplit(resolveSplit()),
        },
        result:         task.result || null,
        meta: {
          source_chain:  task.meta?.chain,
          source_tx:     task.meta?.txHash,
          block_height:  task.meta?.height,
          completed_at:  task.updatedAt,
        },
      };

      return res.json(proofPayload);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /prove-result error', 'prove_result_failed', req);
    }
  });

  async function recordA2AMessage({
    message_type,
    sender_chain,
    recipient_chain,
    payload_hash,
    escrow_amount = '0',
    ttl,
    sender_address,
    sender_identity,
    recipient_address = null,
    ibc_channel = null,
    parent_task_id = null,
    correlation_id = null,
    relayFee = '0',
  }) {
    const messageId = `a2a-${crypto.randomUUID()}`;
    const nonce = ++_a2aNonce;
    const a2aMessage = {
      messageId,
      msgType: message_type,
      senderChain: sender_chain,
      recipientChain: recipient_chain,
      payloadHash: payload_hash,
      escrowAmount: String(escrow_amount || '0'),
      nonce,
      ttl,
      timestamp: Math.floor(Date.now() / 1000),
      verified: false,
      senderAddress: sender_address,
      senderIdentity: sender_identity,
      recipientAddress: recipient_address || null,
      ibcChannel: ibc_channel || null,
      relayFee,
      parentTaskId: parent_task_id || null,
      correlationId: correlation_id || null,
    };
    _a2aMessages.set(messageId, a2aMessage);
    await _generateA2AProof(a2aMessage).catch((err) => {
      logger.error({ err, messageId }, 'A2A proof generation failed');
    });
    return {
      message_id: messageId,
      status: 'accepted',
      message_type,
      sender_chain,
      recipient_chain,
      payload_hash,
      escrow_amount: String(escrow_amount || '0'),
      relay_fee: relayFee,
      relay_fee_info: '0.1% on escrowed amount → USDC on Base (X402_PAY_TO / Splits v2)',
      nonce,
      ttl,
      timestamp: a2aMessage.timestamp,
      parent_task_id: parent_task_id || null,
      correlation_id: correlation_id || null,
      _links: { status: `/task-status?message_id=${messageId}` },
      next: {
        hint: 'Link a follow-on inference with parent_task_id + a2a_message_id on /task-request',
        a2a_message_id: messageId,
      },
    };
  }

  // POST /a2a-message — paid door (same x402 + chat fulfillment as /v1).
  // Registered in registerOpenAIRoutes. Legacy CosmWasm/IBC escrow handler removed.
  // recordA2AMessage remains for register's postA2A side-effect only.

  // ═══════════════════════════════════════════════════════════════════════
  // POST /a2a-settle-fair-exchange — Settle A2A bid via Fair Exchange (Phase 1 PAS)
  // ═══════════════════════════════════════════════════════════════════════

  const A2A_SETTLE_FE_ABI = [
    'function settleBidFairExchange(bytes32 bidId, bytes32 resultHash, uint8 v, bytes32 r, bytes32 s)',
  ];

  app.post('/a2a-settle-fair-exchange', async (req, res) => {
    try {
      const { bid_id, result_hash, v, r, s } = req.body || {};

      const errors = [];
      if (!bid_id || typeof bid_id !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(bid_id)) {
        errors.push('bid_id is required (0x-prefixed 32-byte hex)');
      }
      if (!result_hash || typeof result_hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result_hash)) {
        errors.push('result_hash is required (0x-prefixed 32-byte hex)');
      }
      const vNum = v !== undefined && v !== null ? Number(v) : NaN;
      if (Number.isNaN(vNum) || vNum < 0 || vNum > 255) {
        errors.push('v is required (0–255)');
      }
      if (!r || typeof r !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r)) {
        errors.push('r is required (0x-prefixed 32-byte hex)');
      }
      if (!s || typeof s !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(s)) {
        errors.push('s is required (0x-prefixed 32-byte hex)');
      }
      if (errors.length > 0) {
        return res.status(400).json({ error: 'validation_error', details: errors });
      }

      const a2aAddress = config.contracts?.a2aCircuitAddress;
      const relayerKey = config.relayer?.privateKey;

      if (!a2aAddress) {
        return res.status(503).json({
          error: 'service_unavailable',
          message: 'A2A_CIRCUIT_ADDRESS not configured; Fair Exchange settlement unavailable.',
        });
      }

      const bidId = bid_id;
      const resultHash = result_hash;
      const sig = { v: vNum, r, s };

      if (relayerKey) {
        try {
          const provider = getProvider();
          const signer = provider.getSigner(relayerKey);
          const contract = new ethers.Contract(a2aAddress, A2A_SETTLE_FE_ABI, signer);
          const tx = await contract.settleBidFairExchange(bidId, resultHash, sig.v, sig.r, sig.s);
          const receipt = await tx.wait(1).catch(() => null);
          return res.status(202).json({
            status: 'submitted',
            tx_hash: tx.hash,
            bid_id: bidId,
            result_hash: resultHash,
            confirmed: !!receipt,
            _links: { status: `/task-status?message_id=${bidId}` },
          });
        } catch (providerErr) {
          if (providerErr.message?.includes('Provider not initialized')) {
            const iface = new ethers.Interface(A2A_SETTLE_FE_ABI);
            const calldata = iface.encodeFunctionData('settleBidFairExchange', [bidId, resultHash, sig.v, sig.r, sig.s]);
            return res.status(200).json({
              status: 'calldata',
              message: 'Provider not initialized; submit calldata to A2ACircuit with your relayer.',
              contract: a2aAddress,
              calldata,
              bid_id: bidId,
              result_hash: resultHash,
            });
          }
          throw providerErr;
        }
      }

      const iface = new ethers.Interface(A2A_SETTLE_FE_ABI);
      const calldata = iface.encodeFunctionData('settleBidFairExchange', [bidId, resultHash, sig.v, sig.r, sig.s]);
      return res.status(200).json({
        status: 'calldata',
        message: 'Submit this calldata to A2ACircuit (relayer not configured).',
        contract: a2aAddress,
        calldata,
        bid_id: bidId,
        result_hash: resultHash,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /a2a-settle-fair-exchange error', 'a2a_settle_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // GET /task-status — Query task or A2A message status / ProofOutcome
  // ═══════════════════════════════════════════════════════════════════════

  app.get('/task-status', async (req, res) => {
    try {
      const { task_id, message_id } = req.query;

      if (!task_id && !message_id) {
        return res.status(400).json({
          error: 'validation_error',
          message: 'Either task_id or message_id query parameter is required',
        });
      }

      // ── Query a task ──────────────────────────────────────────────────

      if (task_id) {
        const aiListener = getAIListener();
        const task = _findTask(aiListener, task_id);

        if (!task) {
          return res.status(404).json({
            error: 'not_found',
            message: `Task ${task_id} not found`,
          });
        }

        const proofOutcome = proofOutcomeOf(task);
        const reqHost = typeof req?.get === 'function' ? req.get('host') : null;

        return res.json({
          task_id:        task.taskId,
          status:         task.status,
          proof_outcome:  proofOutcome,
          verify_url:     buildVerifyUrl(baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts), task.taskId, { reqHost }),
          proof_system:   task.intent?.proofSystem || 'sp1', // 'sp1' | 'zkgpt' — which prover ran; proof data is in sp1_proof for both
          message_type:   task.intent?.type,
          chain_id:       task.meta?.chain,
          ...paymentEconomicsForTask(task),
          payment_rail:   task.intent?.paymentRail || 'usdc',
          payment_ref:    task.intent?.paymentRef || null,
          refund:          task.meta?.refund || null,
          // Phase 2 (flag-gated): x402 payment commitment bound into the proof.
          payment_binding: task.sp1Proof?.paymentBinding || null,
          result:         task.result || null,
          // A failed task used to return status:'failed' and nothing else, so a
          // caller could not tell an unknown model from an upstream outage.
          error:          task.error || null,
          sp1_proof:      task.sp1Proof ? {
            has_proof:      !!task.sp1Proof.proof,
            nullifier:      task.sp1Proof.nullifier || null,
            proving_time_ms: task.sp1Proof.provingTimeMs || null,
            error:          task.sp1Proof.error || null,
            prover_error:   task.sp1Proof.prover_error || null,
            prover_response: task.sp1Proof.prover_response || null,
          } : null,
          created_at:     task.createdAt,
          updated_at:     task.updatedAt,
        });
      }

      // ── Query an A2A message ──────────────────────────────────────────

      if (message_id) {
        const msg = _a2aMessages.get(message_id);

        if (!msg) {
          return res.status(404).json({
            error: 'not_found',
            message: `A2A message ${message_id} not found`,
          });
        }

        return res.json({
          message_id:      msg.messageId,
          status:          msg.verified ? 'verified' : 'pending',
          proof_outcome:   msg.verified ? 'valid' : 'pending',
          message_type:    msg.msgType,
          sender_chain:    msg.senderChain,
          recipient_chain: msg.recipientChain,
          payload_hash:    msg.payloadHash,
          escrow_amount:   msg.escrowAmount,
          relay_fee:       msg.relayFee,
          nonce:           msg.nonce,
          ttl:             msg.ttl,
          timestamp:       msg.timestamp,
          sp1_proof:       msg.sp1Proof || null,
        });
      }
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /task-status error', 'task_status_failed', req);
    }
  });

  // GET /freeze/:universeId — signed freeze document. 404 when the flag is off.
  app.get('/freeze/:universeId', rateLimit, async (req, res) => {
    try {
      const doc = await freezeDocumentFor(req.params.universeId);
      if (!doc) return res.status(404).json({ error: 'not_found' });
      res.set('Cache-Control', 'public, max-age=300');
      return res.json(doc);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET /freeze error');
      return res.status(500).json({ error: 'internal', message: err.message });
    }
  });

  // GET /receipt/:taskId/legacy-proof — frozen pre-v11 inclusion. 404 when off.
  app.get('/receipt/:taskId/legacy-proof', rateLimit, (req, res) => {
    try {
      const proof = legacyProofForReceipt(req.params.taskId);
      if (!proof) return res.status(404).json({ error: 'not_found' });
      res.set('Cache-Control', 'public, max-age=300');
      return res.json(proof);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET /receipt legacy-proof error');
      return res.status(500).json({ error: 'internal', message: err.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // GET /refusal/:refusalId — PUBLIC signed refusal (chit402.refusal.v1).
  // No auth. No charge. JSON via ?format=json, .json, or Accept: application/json.
  app.get('/refusal/:refusalId', rateLimit, (req, res) => {
    // HTML and JSON share this URL. Append Accept to Vary so a cache
    // cannot serve one representation to a client that asked for the other.
    // res.vary keeps the CORS middleware's Vary: Origin.
    // A refusal page is not a stored issuance blob, so it is not cached.
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    try {
      let raw = req.params.refusalId;
      const jsonSuffix = raw && raw.endsWith('.json');
      if (jsonSuffix) raw = raw.slice(0, -5);
      const fmt = publicFormat(req.query.format);
      const wantsJson = jsonSuffix
        || fmt === 'json'
        || req.accepts(['html', 'json']) === 'json';
      const row = usageSettled.findByRefusal(raw);
      if (!row?.refusal) return sendPublicRefusalNotFound(res, !wantsJson);
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const doc = presentRefusal(row.refusal, baseUrl);
      res.set(VERIFIER_MIN_HEADER, VERIFIER_MIN);
      if (wantsJson) return res.json(withVerifierAdvisory(doc));
      return res.type('html').send(renderRefusalHtml(doc));
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /refusal/:refusalId error', 'refusal_failed');
    }
  });

  app.get('/refusal/:refusalId/preimage', rateLimit, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const row = usageSettled.findByRefusal(req.params.refusalId);
      if (!row?.refusal) return sendPublicRefusalNotFound(res, false);
      return writeCanonicalPreimage(res, row.refusal, req.query);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /refusal preimage error', 'refusal_preimage_failed');
    }
  });

  app.get('/refusal/:refusalId/preimage/:field', rateLimit, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const row = usageSettled.findByRefusal(req.params.refusalId);
      if (!row?.refusal) return sendPublicRefusalNotFound(res, false);
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const doc = presentRefusal(row.refusal, baseUrl);
      return sendPreimage(res, doc?.preimages, req.params.field, req.query.raw);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /refusal preimage field error', 'refusal_preimage_failed');
    }
  });

  function publishReceipt(receipt, req) {
    if (!receipt || typeof receipt !== 'object') return receipt;
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    let prefix = null;
    try {
      if (receipt.task_id && receipt.tree_head_hash) {
        prefix = getReceiptMerkleTree().publicPrefixAudit(receipt.task_id, (id) => {
          const row = usageSettled.findByTask(id);
          return row?.row_hash ?? null;
        });
      }
    } catch (err) {
      logger.error({ err, taskId: receipt.task_id }, 'public tree audit withheld');
      prefix = null;
    }
    return redactPublicReceipt(withPublicPreimages(receipt, { baseUrl, prefix }));
  }

  async function shellFor(receipt, taskId) {
    let inclusion = null;
    let signedHead = null;
    const id = taskId || receipt?.task_id;
    try {
      const tree = getReceiptMerkleTree();
      if (id && typeof tree.inclusion === 'function') inclusion = await tree.inclusion(id);
      if (typeof tree.latestSignedHead === 'function') signedHead = tree.latestSignedHead();
    } catch {
      inclusion = null;
    }
    return {
      shell: toPublicShell(receipt, { inclusion, signedHead }),
      inclusion,
    };
  }

  async function sendPublicShell(res, receipt, { wantsJson, taskId, attestation = false }) {
    const { shell, inclusion } = await shellFor(receipt, taskId);
    // True only when the store was asked and holds nothing for this receipt.
    let noAttestation = false;
    // A drifted attestation is withheld; the receipt still has one, so no pre-log note.
    let attestationWithheld = false;
    // Read only: a stored attestation or a pending marker. Never signs.
    if (attestation && publicAttestationServeEnabled()) {
      const served = await publicAttestations.servedAttestation(shell.task_id || taskId);
      const drift = served?.jws ? attestationShellDrift(served.jws, shell) : null;
      if (drift) {
        logger.error({ taskId: shell.task_id, field: drift }, 'public attestation withheld: shell differs from signed claims');
        attestationWithheld = true;
      } else if (served) {
        shell.public_attestation = served;
      } else {
        noAttestation = true;
      }
    }
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    res.set(VERIFIER_MIN_HEADER, VERIFIER_MIN);
    if (wantsJson) return res.json(withVerifierAdvisory(withPreLogNote(shell, { attestationWithheld })));
    res.set('Content-Security-Policy', RECEIPT_HTML_CSP);
    return res.type('html').send(renderReceiptShellHtml(shell, {
      publicBaseUrl: config.service.publicBaseUrl || '',
      inclusion,
      noAttestation,
      attestationWithheld,
    }));
  }

  function collectKnownReceiptIds() {
    const ids = [];
    const push = (value) => {
      if (typeof value === 'string' && value) ids.push(value);
    };
    const pushMap = (map) => {
      if (!map || typeof map.keys !== 'function') return;
      for (const id of map.keys()) push(id);
    };
    try {
      const store = getAIListener()?.activeTasks;
      if (store && typeof store.listTaskIds === 'function') {
        for (const id of store.listTaskIds()) push(id);
      } else {
        pushMap(store);
      }
    } catch { /* listener may be down in tests */ }
    pushMap(usageSettled?.byTask);
    if (Array.isArray(usageSettled?.entries)) {
      for (const row of usageSettled.entries) push(row?.task_id);
    }
    try {
      const tree = getReceiptMerkleTree();
      pushMap(tree?.byTask);
      for (const epoch of tree?.closedEpochs || []) pushMap(epoch?.byTask);
    } catch { /* tree may be unpublished */ }
    return ids;
  }

  function sendPublicMissing(res, wantsJson, { shortId = false } = {}) {
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    if (wantsJson) return res.status(404).json({ error: 'not_found' });
    res.set('Content-Security-Policy', PUBLIC_HTML_CSP);
    return res.status(404).type('html').send(shortId ? renderReceiptShortIdMissing() : renderReceiptShellMissing());
  }

  function receiptQuerySuffix(req) {
    const raw = typeof req?.url === 'string' ? req.url : '';
    const q = raw.indexOf('?');
    return q >= 0 ? raw.slice(q) : '';
  }

  function sendShortReceiptMiss(req, res, rawTaskId, wantsJson) {
    const prefix = shortReceiptHexPrefix(rawTaskId);
    if (!prefix) return sendPublicMissing(res, wantsJson);
    // JSON short ids stay 404. Do not scan the store for a body this route will not return.
    if (wantsJson) return sendPublicMissing(res, true, { shortId: true });
    const match = uniqueReceiptIdForPrefix(prefix, collectKnownReceiptIds());
    if (match.kind === 'one') {
      const displayId = displayTaskIdForShare(match.id) || match.id;
      return res.redirect(302, `/receipt/${encodeURIComponent(displayId)}${receiptQuerySuffix(req)}`);
    }
    return sendPublicMissing(res, false, { shortId: true });
  }

  function sendHoldPage(res, wantsJson, page) {
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    const payload = holdPagePayload(page);
    if (wantsJson) return res.status(200).json(payload.json);
    res.set('Content-Security-Policy', PUBLIC_HTML_CSP);
    return res.status(200).type('html').send(payload.html);
  }

  function sendTrackOrphan(res, wantsJson) {
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    if (wantsJson) return res.status(409).type('application/json').send(TRACK_ORPHAN_JSON);
    res.set('Content-Security-Policy', PUBLIC_HTML_CSP);
    return res.status(409).type('html').send(TRACK_ORPHAN_HTML);
  }

  function receiptLocation(req, location) {
    void req;
    return location;
  }

  function sendX402Failure(res, decision) {
    const view = paymentFailureStatus(decision);
    setHoldRetryAfter(res, view.retryAfter);
    return res.status(view.status).json(paymentFailureBody(decision));
  }

  function terminalStampDecision(paymentRef) {
    return terminalStampHold(paymentRef, { publicBaseUrl: config.service?.publicBaseUrl || '' });
  }

  function sendPreimage(res, preimages, field, raw) {
    res.set('Cache-Control', 'private, no-store');
    const entry = preimageField(preimages, field);
    if (!entry) {
      return res.status(404).json({ error: 'preimage_unavailable' });
    }
    const published = { ...entry };
    delete published.leaves;
    // A Merkle audit path is not one buffer. raw=1 must not fall through to
    // the JSON object, and it must not concatenate other leaves.
    if (String(raw || '') === '1') {
      if (published.audit_path || published.leaf || entry.leaves) {
        return res.status(404).json({ error: 'preimage_unavailable' });
      }
      const bytes = preimageBytes(published);
      if (!bytes) return res.status(404).json({ error: 'preimage_unavailable' });
      return res.type('application/octet-stream').send(bytes);
    }
    return res.json(published);
  }

  // GET /receipt/:taskId — PUBLIC, no-auth verifiable receipt.
  //   • HTML by default (clean, shareable page for a browser / link unfurl)
  //   • JSON via `?format=json`, `.json` suffix, or `Accept: application/json` (for agents)
  //   • Auditor selective disclosure via `?format=auditor` (policy + totals; no prompts)
  // Rate-limited (per-IP) but intentionally NOT behind authenticate — the whole
  // point is that anyone can independently verify "paid + proven". It exposes no
  // secrets (no proof bytes, no raw output, no keys) — see src/receipt.js.
  //
  // Agent verification flow (design partner requirement):
  //   1. GET /receipt/:taskId with Accept: application/json → receipt with issuer_signature.jws
  //   2. GET /.well-known/jwks.json → { keys: [{ kty, crv, x, y, kid, alg, use }] }
  //   3. Verify issuer_signature.jws (compact JWS: header.payload.signature) against JWKS
  //   4. Decode JWS payload → canonical signed fields array (same fields as HMAC)
  //   5. caller_binding (when present) proves payer wallet / agent entitlement binding

  // GET /receipt/by-tx?tx=<signature> — lookup by payment ref.
  // Task store first (native receipts). Foreign-ingest and stamped payouts
  // live only on the usage ledger, keyed `base:<tx>` or a bare hash.
  function publicFormat(v) {
    const f = typeof v === 'string' ? v.toLowerCase() : '';
    // auditor is the selective-disclosure view of /receipt/:id (SDK, www, docs).
    return f === 'json' || f === 'html' || f === 'auditor' ? f : '';
  }

  function isStampRow(row) {
    if (!row) return false;
    const kind = row.event || row.evidence;
    return kind === 'board_stamp' || kind === 'ingest_stamp';
  }

  // Parent of a stamp row, or null when it has none that resolves (a true orphan).
  // Board post, comment and flag stamps go to the public post (it carries its comments);
  // an ingest stamp goes to the foreign receipt it stamped.
  function stampParentPath(row) {
    const kind = row.event || row.evidence;
    if (kind === 'board_stamp') {
      const postId = row.board?.post_id;
      if (!postId) return null;
      const view = getBoardPost(String(postId), { posts: boardPosts });
      if (view?.status !== 200) return null;
      // A taken-down or hidden post is not a page to send a payer to.
      const st = view.body?.post?.status;
      if (st === 'taken_down' || st === 'hidden') return null;
      const id = encodeURIComponent(String(postId));
      return /^(comment|comment_flag)$/.test(String(row.board?.purpose || ''))
        ? `/v1/board/posts/${id}/comments`
        : `/v1/board/posts/${id}`;
    }
    if (kind === 'ingest_stamp') {
      const parent = row.parent_ref ? String(row.parent_ref) : '';
      if (!parent) return null;
      // The parent must be a receipt row, not another stamp or a refusal.
      const parentRow = usageSettled.findByTask(parent);
      if (!parentRow || isStampRow(parentRow) || parentRow.refusal) return null;
      if (String(parentRow.task_id || '') !== parent) return null;
      return `/receipt/${encodeURIComponent(parent)}`;
    }
    return null;
  }

  function serverLegacyLookup(tx, chain) {
    return lookupLegacyPayment(tx, { chain });
  }

  app.get('/receipt/by-tx', rateLimit, (req, res) => {
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    try {
      const tx = req.query.tx;
      if (!tx || typeof tx !== 'string') {
        return res.status(400).json({
          error: 'validation_error',
          message: 'tx query parameter is required',
        });
      }
      const found = serverLegacyLookup(tx, req.query.chain);
      const task = found.task;
      const ledgerRow = found.ledgerRow;
      const taskId = task?.taskId || ledgerRow?.task_id || null;
      // Only json, html and auditor are carried into a redirect. Anything else is dropped.
      const fmt = publicFormat(req.query.format);
      const wantsJson = fmt === 'json' || req.accepts(['html', 'json']) === 'json';

      if (!taskId) return sendPublicMissing(res, wantsJson);

      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      // A stamp row has no receipt page of its own. Send it to what it paid for.
      if (!task && isStampRow(ledgerRow)) {
        const parentPath = stampParentPath(ledgerRow);
        if (!parentPath) return sendPublicMissing(res, wantsJson);
        return res.redirect(302, `${baseUrl}${parentPath}${fmt ? `?format=${fmt}` : ''}`);
      }

      // Redirect to canonical verify_url so the URL shape is consistent.
      // GET /receipt/:id rebuilds a foreign row from its snapshot, including the issuer JWS.
      const canonicalUrl = byTxLocation(task, ledgerRow, baseUrl, fmt);
      // A v13 ledger row uses this gate even when the task map no longer has it.
      if (trackOf(task, ledgerRow) === 'v13') {
        if (!canonicalUrl) return sendTrackOrphan(res, wantsJson);
        const pendingId = canonicalUrl.slice(canonicalUrl.lastIndexOf('/') + 1).split('?')[0];
        if (!v13ByTxRedirectAllowed(pendingId)) return sendPublicMissing(res, wantsJson);
        return res.redirect(302, receiptLocation(req, canonicalUrl));
      }
      return res.redirect(302, canonicalUrl);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET /receipt/by-tx error');
      return res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });

  app.get('/receipt/:taskId/og.png', rateLimit, async (req, res) => {
    try {
      const rawTaskId = req.params.taskId;
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
      const taskId = normalizeTaskIdForLookup(rawTaskId);

      const ledgerRow = usageSettled.findByTask(taskId) || usageSettled.findByTask(rawTaskId);
      const openRouterReceipt = findOpenRouterPublicReceipt(taskId, { baseUrl, reqHost, ledgerRow })
        || findOpenRouterPublicReceipt(rawTaskId, { baseUrl, reqHost, ledgerRow });
      const foreignReceipt = !openRouterReceipt && ledgerRow?.receipt_snapshot && ledgerRow.source !== 'openrouter_broadcast'
        ? buildPublicForeignIngestReceipt(ledgerRow.receipt_snapshot, { baseUrl, reqHost })
        : null;

      let receipt = openRouterReceipt || foreignReceipt;
      if (!receipt) {
        const aiListener = getAIListener();
        const task = _findTask(aiListener, rawTaskId) || _findTask(aiListener, taskId);
        if (!task) {
          return res.status(404).type('text/plain').send('not found');
        }
        receipt = await buildReceipt(task, {
          baseUrl,
          signingSecret: config.receipts?.signingSecret,
          coSignerSecret: config.receipts?.coSignerSecret,
          viPolicy: config.verifiedInference,
          reqHost,
          agentId: ledgerRow?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
          persistSignature: true,
          readOnly: true,
        });
      }

      const png = await renderReceiptOgPng(redactPublicReceipt(receipt));
      // Own-data: title, this receipt's id, and the shell label only.
      // Not deterministic: proof and collection status change after issuance,
      // so a public immutable cache would pin a stale card. private, no-store.
      res.set('Cache-Control', 'private, no-store');
      return res.type('png').send(png);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET /receipt/:taskId/og.png error');
      return res.status(500).type('text/plain').send('internal error');
    }
  });

  app.get('/v1/receipts/tree/head', async (req, res) => {
    try {
      const spelled = rawQueryValue(req, 'tree_size');
      if (spelled === null) {
        return res.status(400).json({ error: 'bad_tree_size' });
      }
      const tree = getReceiptMerkleTree();
      const receiptLog = tree.bundleStatus();
      if (spelled !== undefined && spelled !== '') {
        res.set('Cache-Control', 'private, no-store');
        const treeSize = canonicalPositiveInteger(spelled);
        if (treeSize == null) return res.status(400).json({ error: 'bad_tree_size' });
        try {
          const head = await tree.signedHeadAt(treeSize);
          const facts = tree.headChainFacts(head);
          return res.json({
            ...head,
            ...fixedHeadField(tree, head),
            receipt_log: receiptLog,
            anchor_confirmed_by: facts.confirmed_by || null,
          });
        } catch (err) {
          const code = err?.code;
          if (code === 'bad_tree_size' || code === 'no_signed_head' || code === 'head_mismatch' || code === 'head_rejected') {
            return res.status(400).json({ error: code });
          }
          throw err;
        }
      }
      const head = tree.latestSignedHead();
      if (!head) return res.json({ ...tree.unpublishedHead(), receipt_log: receiptLog });
      return res.json({ ...head, ...fixedHeadField(tree, head), receipt_log: receiptLog });
    } catch (err) {
      logger.error({ err }, 'tree head error');
      return res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });

  app.get('/v1/receipts/tree/epoch', (_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const tree = getReceiptMerkleTree();
    // No record yet is the unpublished stub. A record that still names rows
    // is not replaced by an unsigned body: the last signed version 1 record
    // is served, or 404 when that record was never written.
    if (!tree.epochRecord) {
      return res.json({
        schema: 'chit402.tree_epoch.v1',
        status: 'not_yet_published',
        published: false,
      });
    }
    const record = publicEpochRecord(tree.epochRecord, tree.epochRecordV1);
    if (!record) return sendPublicNotFound(res, false);
    return res.json(record);
  });

  app.get('/v1/receipts/tree/epoch/:epoch/head', async (req, res) => {
    const epoch = canonicalPositiveInteger(req.params.epoch);
    if (epoch == null) {
      return res.status(400).json({ error: 'bad_epoch' });
    }
    try {
      const head = await getReceiptMerkleTree().signedClosedEpochHead(epoch);
      if (!head) {
        return res.json({
          schema: 'chit402.tree_head.v2',
          status: 'not_yet_published',
          published: false,
          epoch,
        });
      }
      return res.json(head);
    } catch (err) {
      logger.error({ err }, 'closed epoch head error');
      return res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });

  app.get('/v1/receipts/tree/consistency', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const first = canonicalPositiveInteger(rawQueryValue(req, 'first'));
      const second = canonicalPositiveInteger(rawQueryValue(req, 'second'));
      if (first == null || second == null) {
        return res.status(400).json({ error: 'bad_tree_size' });
      }
      const epochSpelled = rawQueryValue(req, 'epoch');
      let epoch = null;
      if (epochSpelled === null) {
        return res.status(400).json({ error: 'bad_epoch' });
      }
      if (epochSpelled !== undefined && epochSpelled !== '') {
        epoch = canonicalPositiveInteger(epochSpelled);
        if (epoch == null) return res.status(400).json({ error: 'bad_epoch' });
      }
      return res.json(getReceiptMerkleTree().consistency(first, second, epoch));
    } catch (err) {
      if (err?.message === 'bad_tree_size') {
        return res.status(400).json({ error: 'bad_tree_size' });
      }
      return sendPublicInternal(res, err, 'tree consistency error', 'consistency_failed');
    }
  });

  app.get('/v1/receipts/:task_id/inclusion', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const tree = getReceiptMerkleTree();
    // Same raw spelling as consistency. Express may turn `01` or `+1` into 1.
    // Absent or empty means "newest anchored head". A duplicate key fails closed.
    const spelled = rawQueryValue(req, 'tree_size');
    let treeSize = null;
    if (spelled === null) {
      return res.status(400).json({
        error: 'bad_tree_size',
        message: 'tree_size must be a positive integer',
      });
    }
    if (spelled !== undefined && spelled !== '') {
      treeSize = canonicalPositiveInteger(spelled);
      if (treeSize == null) {
        return res.status(400).json({
          error: 'bad_tree_size',
          message: 'tree_size must be a positive integer',
        });
      }
    }
    try {
      // Exact lowercase chit- only. CHIT-, Chit-, and short ids stay unmatched.
      const found = await tree.inclusion(
        req.params.task_id,
        treeSize == null ? {} : { treeSize },
      );
      if (found) return res.json(found);
      // A miss names no other row. The epoch commitment is the public attestation.
      return res.status(404).json({ error: 'not_in_tree' });
    } catch (err) {
      const code = err?.code;
      if (code === 'bad_tree_size' || code === 'no_signed_head' || code === 'head_mismatch' || code === 'head_rejected' || code === 'leaf_not_in_head') {
        return res.status(400).json({ error: code });
      }
      return sendPublicInternal(res, err, 'inclusion error', 'inclusion_failed');
    }
  });

  // One trailing slash is the same page. The id is not taken from this path.
  app.use((req, _res, next) => {
    if (req.method === 'GET' && /^\/receipt\/[^/]+\/$/.test(req.path)) {
      const q = req.url.indexOf('?');
      req.url = req.path.slice(0, -1) + (q === -1 ? '' : req.url.slice(q));
    }
    next();
  });

  app.get('/receipt/:taskId', rateLimit, async (req, res) => {
    // HTML and JSON share this URL. A shared cache must not keep either
    // body: the preimage used to include other leaves, and a stored copy
    // of that body would keep the leak after this process stopped emitting it.
    res.vary('Accept');
    res.set('Cache-Control', 'private, no-store');
    try {
      let { taskId: rawTaskId } = req.params;

      // Support .json suffix for content negotiation (e.g., /receipt/chit-abc.json)
      // Strips the suffix and forces JSON response format.
      const jsonSuffix = rawTaskId && rawTaskId.endsWith('.json');
      if (jsonSuffix) {
        rawTaskId = rawTaskId.slice(0, -5);
      }

      const fmt = String(req.query.format || '').toLowerCase();
      const wantsAuditor = fmt === 'auditor' || fmt === 'audit';
      const wantsJson = jsonSuffix
        || wantsAuditor
        || fmt === 'json'
        || req.accepts(['html', 'json']) === 'json';
      const housePending = serveHousePending({
        receiptId: rawTaskId,
        paymentHeader: extractPaymentHeader(req).header,
      });
      if (housePending && wantsJson) {
        if (housePending.retryAfter != null) res.set('Retry-After', String(housePending.retryAfter));
        return res.status(housePending.status).json(housePending.body);
      }
      if (housePending) {
        const claim = housePending.publicClaim;
        const html = renderPublicAnchorPage(claim);
        if (!html) {
          if (!claim || claim.kind !== 'retired') return sendPublicMissing(res, false);
          res.status(housePending.status);
          res.set('Content-Security-Policy', PUBLIC_HTML_CSP);
          return res.type('html').send('<!doctype html><title>Chit402 receipt</title><p>state retired</p>');
        }
        res.status(claim.status);
        if (claim.retryAfter != null) res.set('Retry-After', String(claim.retryAfter));
        res.set('Content-Security-Policy', PUBLIC_HTML_CSP);
        return res.type('html').send(html);
      }
      const solanaHold = serveSolanaHold(rawTaskId, null, extractPaymentHeader(req).header);
      if (solanaHold && wantsJson) {
        if (solanaHold.retryAfter != null) res.set('Retry-After', String(solanaHold.retryAfter));
        return res.status(solanaHold.status).json(solanaHold.body);
      }
      const tx = txQueryValue(req);
      const rejectsTx = (receipt, task) => {
        if (tx === undefined) return false;
        if (tx === null) return true;
        return !receiptOwnsTx(tx, { receipt, task, ledgerRow });
      };

      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const reqHost = typeof req?.get === 'function' ? req.get('host') : null;

      // Normalize chit-<uuid> → xfuel-<uuid> for storage lookup (stored IDs use xfuel- prefix)
      const taskId = normalizeTaskIdForLookup(rawTaskId);

      const ledgerRow = usageSettled.findByTask(taskId) || usageSettled.findByTask(rawTaskId);
      const openRouterReceipt = findOpenRouterPublicReceipt(taskId, { baseUrl, reqHost, ledgerRow })
        || findOpenRouterPublicReceipt(rawTaskId, { baseUrl, reqHost, ledgerRow });
      const lateSnapshot = ledgerRow?.source === 'late_issue' && ledgerRow.receipt_snapshot?.issuer_signature?.jws
        ? ledgerRow.receipt_snapshot
        : null;
      const withBookCoverage = async (receipt) => {
        if (!receipt || !ledgerRow?.agent_id) return receipt;
        try {
          const coverage = await coverageForLedger(usageSettled, ledgerRow.agent_id, {
            subjectTaskId: ledgerRow.task_id || receipt.task_id,
          });
          const supersession = typeof usageSettled.supersessionOf === 'function'
            ? usageSettled.supersessionOf(ledgerRow.task_id)
            : null;
          return {
            ...receipt,
            coverage,
            ...(supersession ? { supersession } : {}),
            ...(ledgerRow.book_chain ? { book_chain: ledgerRow.book_chain } : {}),
            ...(ledgerRow.seq != null ? { book_seq: ledgerRow.seq } : {}),
            receipt_lane: await receiptLaneForEntry(ledgerRow, { tree: getReceiptMerkleTree() }),
            ...await publicLogWitness(getReceiptMerkleTree(), ledgerRow.task_id),
          };
        } catch (err) {
          logger.warn({ err: err.message, taskId }, 'receipt coverage omitted');
          return receipt;
        }
      };

      const publishShell = async (receipt, task) => {
        if (rejectsTx(receipt, task)) return sendPublicMissing(res, wantsJson);
        return await sendPublicShell(res, receipt, {
          wantsJson,
          taskId: receipt?.task_id || taskId,
          // Native task receipts only. Foreign, OpenRouter, late, and spend
          // shells never carry an attestation.
          attestation: task != null,
        });
      };

      if (openRouterReceipt) return await publishShell(await withBookCoverage(openRouterReceipt), null);
      if (lateSnapshot) return await publishShell(lateSnapshot, null);
      const foreignReceipt = ledgerRow?.receipt_snapshot && ledgerRow.source !== 'openrouter_broadcast'
        ? buildPublicForeignIngestReceipt(ledgerRow.receipt_snapshot, { baseUrl, reqHost })
        : null;
      if (foreignReceipt) return await publishShell(await withBookCoverage(foreignReceipt), null);

      // Only a late- id reads the challenge store. Every other receipt id
      // keeps the listener lookup and does not lock or rewrite that file.
      let lookupId = taskId;
      const lateReceiptId = String(taskId || '').startsWith('late-') || String(rawTaskId || '').startsWith('late-');
      if (lateReceiptId) {
        const latePublic = findLatePublicReceipt(taskId) || findLatePublicReceipt(rawTaskId);
        if (latePublic) return await publishShell(latePublic, null);
        const holdPage = holdPageForReceiptId(taskId) || holdPageForReceiptId(rawTaskId);
        if (holdPage?.page === 'receipt' && holdPage.taskId) {
          const linked = findLatePublicReceipt(holdPage.taskId);
          if (linked) return await publishShell(linked, null);
          lookupId = holdPage.taskId;
        } else if (holdPage) {
          return sendHoldPage(res, wantsJson, holdPage.page);
        }
      }

      const aiListener = getAIListener();
      // ?tx= may confirm this id. It must not select a different receipt.
      // Look up the requested spelling first so a newly minted chit-<uuid>
      // row is found directly; _findTask also tries the xfuel-/chit- alias.
      const task = _findTask(aiListener, rawTaskId) || (lookupId !== rawTaskId ? _findTask(aiListener, lookupId) : null);

      const getAction = receiptGetAction(task, baseUrl);
      if (getAction.kind === 'orphan') return sendTrackOrphan(res, wantsJson);
      if (getAction.kind === 'redirect') {
        return res.redirect(302, receiptLocation(req, getAction.location));
      }

      if (!task) {
        const spendReceipt = spendHoldService?.lookup(taskId) || spendHoldService?.lookup(rawTaskId);
        if (spendReceipt) return await publishShell(spendReceipt, null);
        return sendShortReceiptMiss(req, res, rawTaskId, wantsJson);
      }

      const receipt = await buildReceipt(task, {
        baseUrl,
        signingSecret: config.receipts?.signingSecret,
        coSignerSecret: config.receipts?.coSignerSecret,
        viPolicy: config.verifiedInference,
        reqHost,
        // Ledger seat wins on a write. A GET returns the stored JWS and does not re-sign it.
        agentId: ledgerRow?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
        persistSignature: receiptGetAction(task, baseUrl).persistSignature,
        readOnly: true,
      });
      if (rejectsTx(receipt, task)) return sendPublicMissing(res, wantsJson);

      return await publishShell(await withBookCoverage(receipt), task);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET /receipt error');
      return res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });

  async function loadPreimageReceipt(req) {
    let rawTaskId = req.params.taskId;
    if (rawTaskId && rawTaskId.endsWith('.json')) rawTaskId = rawTaskId.slice(0, -5);
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const taskId = normalizeTaskIdForLookup(rawTaskId);
    const ledgerRow = usageSettled.findByTask(taskId) || usageSettled.findByTask(rawTaskId);
    const openRouterReceipt = findOpenRouterPublicReceipt(taskId, { baseUrl, reqHost, ledgerRow })
      || findOpenRouterPublicReceipt(rawTaskId, { baseUrl, reqHost, ledgerRow });
    const foreignReceipt = !openRouterReceipt && ledgerRow?.receipt_snapshot && ledgerRow.source !== 'openrouter_broadcast'
      ? buildPublicForeignIngestReceipt(ledgerRow.receipt_snapshot, { baseUrl, reqHost })
      : null;
    let receipt = openRouterReceipt || foreignReceipt;
    if (!receipt) {
      let task = null;
      try {
        task = _findTask(getAIListener(), rawTaskId) || _findTask(getAIListener(), taskId);
      } catch (err) {
        if (!String(err?.message || '').includes('not initialized')) throw err;
      }
      if (!task) return null;
      receipt = await buildReceipt(task, {
        baseUrl,
        signingSecret: config.receipts?.signingSecret,
        coSignerSecret: config.receipts?.coSignerSecret,
        viPolicy: config.verifiedInference,
        reqHost,
        agentId: ledgerRow?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
        persistSignature: true,
        readOnly: true,
      });
      receipt = storedReceiptJson(receipt);
    }
    if (ledgerRow?.agent_id) {
      try {
        const coverage = await coverageForLedger(usageSettled, ledgerRow.agent_id, {
          subjectTaskId: ledgerRow.task_id || receipt.task_id,
        });
        receipt = {
          ...receipt,
          coverage,
          ...(ledgerRow.book_chain ? { book_chain: ledgerRow.book_chain } : {}),
          ...await publicLogWitness(getReceiptMerkleTree(), ledgerRow.task_id),
        };
      } catch {
        /* coverage is optional for the preimage route */
      }
    }
    return publishReceipt(receipt, req);
  }

  app.get('/receipt/:taskId/preimage', rateLimit, async (req, res) => {
    try {
      res.set('Cache-Control', 'private, no-store');
      const receipt = await loadPreimageReceipt(req);
      if (!receipt) return sendPublicMissing(res, false);
      const tx = txQueryValue(req);
      if (tx === null || (tx && !receiptOwnsTx(tx, { receipt, ledgerRow: null }))) {
        return sendPublicMissing(res, false);
      }
      const { shell } = await shellFor(receipt, receipt.task_id);
      const bytes = shellPreimageBytes(shell);
      res.set('Cache-Control', 'private, no-store');
      setPublicShellHeaders(res);
      if (String(req.query.raw || '') === '1') {
        return res.type('application/octet-stream').send(bytes);
      }
      return res.type('application/json').send(bytes);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET /receipt preimage error');
      return res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });

  app.get('/receipt/:taskId/preimage/:field', rateLimit, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    return res.status(404).json({ error: 'not_found' });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // POST /receipt/:taskId/handoff/origin — Attach origin delegation to a receipt
  //   Origin holder signs: "chit.handoff.origin|<taskId>|<destAddress>|<timestamp>"
  //   Enables proving "who handed off" in a thread, not just that payment happened.
  // ═══════════════════════════════════════════════════════════════════════

  app.post('/receipt/:taskId/handoff/origin', rateLimit, (req, res) => {
    try {
      const { taskId: rawTaskId } = req.params;
      const { origin_address, dest_address, timestamp, signature } = req.body || {};

      if (!origin_address || !dest_address || !timestamp || !signature) {
        return res.status(400).json({
          error: 'validation_error',
          message: 'Required fields: origin_address, dest_address, timestamp, signature',
        });
      }

      const aiListener = getAIListener();
      const task = _findTask(aiListener, rawTaskId);
      if (!task) {
        return res.status(404).json({ error: 'not_found', message: `Task ${rawTaskId} not found` });
      }
      const storedTaskId = storedReceiptTaskId(task, rawTaskId);

      // Reject if handoff origin already exists (immutable once set)
      if (task.handoff?.origin) {
        return res.status(409).json({
          error: 'already_exists',
          message: 'Origin handoff already attached to this receipt',
        });
      }

      // Verify the signature against the stored id, then the alias spelling.
      const verification = verifyHandoffAgainstStoredId(verifyOriginHandoff, storedTaskId, {
        originAddress: origin_address,
        destAddress: dest_address,
        timestamp: Number(timestamp),
        signature,
      });

      if (!verification.valid) {
        return res.status(403).json({
          error: 'signature_invalid',
          message: `Origin signature verification failed: ${verification.reason}`,
          recovered_address: verification.recoveredAddress || null,
        });
      }

      // Attach handoff to task (additive — no existing data overwritten)
      const now = Date.now();
      task.handoff = task.handoff || {};
      task.handoff.origin = {
        address: verification.recoveredAddress,
        destAddress: dest_address,
        timestamp: Number(timestamp),
        signature,
        createdAt: now,
      };
      task.updatedAt = now;

      // Persist under the stored canonical key so a chit- row is not copied
      // onto a second xfuel- key.
      aiListener.activeTasks.set(storedTaskId, task);

      logger.info({ reqId: req.id, taskId: storedTaskId, origin: verification.recoveredAddress, dest: dest_address }, 'Handoff origin attached');

      return res.status(200).json({
        status: 'origin_attached',
        task_id: storedTaskId,
        handoff: {
          origin: {
            address: verification.recoveredAddress,
            dest_address,
            timestamp: Number(timestamp),
            created_at: now,
          },
          status: 'pending_dest_ack',
        },
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /receipt/:taskId/handoff/origin error', 'handoff_origin_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // POST /receipt/:taskId/handoff/dest — Attach destination acknowledgment
  //   Dest wallet signs: "chit.handoff.dest.ack|<taskId>|<originAddress>|<timestamp>"
  //   Requires origin handoff to exist first.
  // ═══════════════════════════════════════════════════════════════════════

  app.post('/receipt/:taskId/handoff/dest', rateLimit, (req, res) => {
    try {
      const { taskId: rawTaskId } = req.params;
      const { dest_address, timestamp, signature } = req.body || {};

      if (!dest_address || !timestamp || !signature) {
        return res.status(400).json({
          error: 'validation_error',
          message: 'Required fields: dest_address, timestamp, signature',
        });
      }

      const aiListener = getAIListener();
      const task = _findTask(aiListener, rawTaskId);
      if (!task) {
        return res.status(404).json({ error: 'not_found', message: `Task ${rawTaskId} not found` });
      }
      const storedTaskId = storedReceiptTaskId(task, rawTaskId);

      // Require origin handoff to exist first
      if (!task.handoff?.origin) {
        return res.status(400).json({
          error: 'precondition_failed',
          message: 'Origin handoff must be attached before destination acknowledgment',
        });
      }

      // Reject if dest ack already exists (immutable once set)
      if (task.handoff?.dest) {
        return res.status(409).json({
          error: 'already_exists',
          message: 'Destination acknowledgment already attached to this receipt',
        });
      }

      // Verify dest_address matches the destination in origin handoff
      const originDest = task.handoff.origin.destAddress;
      if (dest_address.toLowerCase() !== originDest.toLowerCase()) {
        return res.status(403).json({
          error: 'address_mismatch',
          message: `Destination address ${dest_address} does not match origin delegation ${originDest}`,
        });
      }

      // Verify the signature against the stored id, then the alias spelling.
      const verification = verifyHandoffAgainstStoredId(verifyDestAck, storedTaskId, {
        originAddress: task.handoff.origin.address,
        destAddress: dest_address,
        timestamp: Number(timestamp),
        signature,
      });

      if (!verification.valid) {
        return res.status(403).json({
          error: 'signature_invalid',
          message: `Destination signature verification failed: ${verification.reason}`,
          recovered_address: verification.recoveredAddress || null,
        });
      }

      // Attach dest acknowledgment to task
      const now = Date.now();
      task.handoff.dest = {
        address: verification.recoveredAddress,
        timestamp: Number(timestamp),
        signature,
        createdAt: now,
      };
      task.updatedAt = now;

      // Persist under the stored canonical key.
      aiListener.activeTasks.set(storedTaskId, task);

      logger.info({ reqId: req.id, taskId: storedTaskId, origin: task.handoff.origin.address, dest: verification.recoveredAddress }, 'Handoff complete');

      return res.status(200).json({
        status: 'handoff_complete',
        task_id: storedTaskId,
        handoff: {
          origin: {
            address: task.handoff.origin.address,
            dest_address: task.handoff.origin.destAddress,
            timestamp: task.handoff.origin.timestamp,
            created_at: task.handoff.origin.createdAt,
          },
          dest: {
            address: verification.recoveredAddress,
            timestamp: Number(timestamp),
            created_at: now,
          },
          status: 'complete',
        },
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /receipt/:taskId/handoff/dest error', 'handoff_dest_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // POST /receipt/:taskId/session/handoff — late assign (child receipt)
  // Genesis JWS is never re-signed. Child references parent_receipt_id.
  // Prove-key (challenge_id + SessionAct) is the privileged path; AuthorizeSession
  // bind remains for locked session-delegation v1 late-assign.
  // ═══════════════════════════════════════════════════════════════════════
  app.post('/receipt/:taskId/session/handoff', rateLimit, async (req, res) => {
    try {
      const { taskId: rawTaskId } = req.params;
      const taskId = normalizeTaskIdForLookup(rawTaskId);
      const aiListener = getAIListener();
      const parent = _findTask(aiListener, taskId);
      if (!parent) {
        return res.status(404).json({ error: 'not_found', message: `Task ${rawTaskId} not found` });
      }
      if (parent.kind === 'session_handoff' || parent.meta?.kind === 'session_handoff') {
        return res.status(400).json({
          error: 'validation_error',
          message: 'Cannot handoff a child session receipt; assign from the genesis receipt',
        });
      }

      const challengeId = req.body?.challenge_id || req.body?.challengeId;
      const oneshot = !challengeId
        && req.body?.nonce
        && req.body?.deadline != null
        && (req.body?.signature || req.body?.sig);
      if ((challengeId || oneshot) && (req.body?.signature || req.body?.sig)) {
        const hash = req.body?.delegation_hash
          || req.params?.delegation_hash
          || sessionActStore.peek(challengeId)?.delegation_hash;
        const approvalGate = await gateSessionActApproval(req, {
          action: SESSION_ACT_ACTIONS.HANDOFF,
          delegationHash: hash,
        });
        if (!approvalGate.allowed) {
          if (isRequestBindingError({ code: approvalGate.code })) {
            const status = approvalGate.code === 'idempotency_conflict' ? 409 : 400;
            return res.status(status).json({
              error: {
                message: approvalGate.reason,
                type: approvalGate.code,
                code: approvalGate.code,
              },
            });
          }
          applyRequestSaltHeader(res, approvalGate.refusal_entry);
          return res.status(403).json(withRefusal({
            error: 'policy_blocked',
            type: 'policy_blocked',
            code: approvalGate.code || 'approval_ttl_expired',
            reason: approvalGate.reason,
            message: approvalGate.reason,
            agent_id: approvalGate.agent_id,
            task_id: approvalGate.task_id,
          }, approvalGate.refusal_entry, sessionIssuerUri(req)));
        }
        const accepted = proveKeyFromRequest(req, hash, {
          action: SESSION_ACT_ACTIONS.HANDOFF,
          resource: parent.taskId,
        });
        if (!accepted.ok) {
          const err = sessionActHttpError(accepted.reason);
          return res.status(err.status).json({
            error: err.error,
            reason: accepted.reason,
            message: 'SessionAct prove-key failed for handoff',
          });
        }
        const executed = await executeSessionAct(req, { ...accepted, action: SESSION_ACT_ACTIONS.HANDOFF, resource: parent.taskId });
        if (executed.status >= 200 && executed.status < 300) {
          recordSessionActApproval(accepted);
        }
        return res.status(executed.status).json(executed.body);
      }

      const bind = bindSessionFromRequest(req, {
        expectedPayer: parent.meta?.payerWallet || parent.meta?.session?.payer_wallet || null,
        issuerUri: sessionIssuerUri(req),
        verifyingContract: config.sessionDelegation?.verifyingContract,
        store: sessionStore,
      });
      if (!bind.bound) {
        return res.status(400).json({
          error: 'session_delegation_invalid',
          reason: bind.error?.reason || 'missing_delegation_proof',
          message: 'Child handoff requires a valid AuthorizeSession proof or SessionAct prove-key',
        });
      }
      const { childTask, receipt } = await issueChildHandoff(req, parent, bind.session);
      logger.info({
        reqId: req.id,
        parent: parent.taskId,
        child: childTask.taskId,
        delegation: bind.session.delegation_hash,
      }, 'Session handoff child receipt issued');
      return res.status(201).json({
        status: 'session_handoff',
        parent_receipt_id: parent.taskId,
        task_id: childTask.taskId,
        receipt,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /receipt/:taskId/session/handoff error', 'session_handoff_failed', req);
    }
  });

  app.get('/v1/sessions/:delegation_hash', rateLimit, (req, res) => {
    const hash = req.params.delegation_hash;
    const body = sessionStore.status(hash);
    return res.status(body.found ? 200 : 404).json(body);
  });

  // ═══════════════════════════════════════════════════════════════════════
  // POST /v1/sessions/:delegation_hash/challenge — interactive prove-key nonce
  // POST /v1/sessions/:delegation_hash/act — SessionAct then execute
  //   body is either { action, resource, signature, challenge_id } or
  //   1-shot { action, resource, signature, nonce, deadline, target_agent?, payload_hash? }
  // ═══════════════════════════════════════════════════════════════════════
  app.post('/v1/sessions/:delegation_hash/challenge', rateLimit, (req, res) => {
    try {
      const hash = req.params.delegation_hash;
      const session = sessionStore.get(hash);
      if (!session) {
        return res.status(404).json({
          error: 'not_found',
          reason: 'unknown_session',
          message: 'Session is unknown; bind AuthorizeSession at settle first',
        });
      }
      if (sessionStore.isRevoked(hash)) {
        return res.status(403).json({
          error: 'forbidden',
          reason: 'session_revoked',
          message: 'Session is revoked',
        });
      }
      const now = Math.floor(Date.now() / 1000);
      if (session.valid_until != null && now > Number(session.valid_until)) {
        return res.status(403).json({
          error: 'forbidden',
          reason: 'session_expired',
          message: 'Session is expired',
        });
      }
      if (!session.agent_pubkey || !session.delegation_hash) {
        return res.status(404).json({
          error: 'not_found',
          reason: 'session_not_bound',
          message: 'Session JWS does not bind agent_pubkey + delegation_hash',
        });
      }
      const hint = req.body?.resource || req.query?.resource || null;
      const challenge = sessionActStore.issue(session.delegation_hash, {
        resource: hint,
        resources: req.body?.resources,
      });
      const domain = sessionEip712Domain(sessionDomainOpts(req));
      const typed = hint
        ? (() => {
          try {
            return buildSessionActTypedData({
              delegationHash: session.delegation_hash,
              nonce: challenge.nonce,
              action: req.body?.action || SESSION_ACT_ACTIONS.HANDOFF,
              resource: hint,
              deadline: challenge.expires_at,
              targetAgent: req.body?.target_agent || req.body?.targetAgent || session.agent_pubkey,
              payloadHash: req.body?.payload_hash || req.body?.payloadHash,
              domain: sessionDomainOpts(req),
            });
          } catch {
            return null;
          }
        })()
        : {
          domain,
          types: SESSION_ACT_TYPES,
          primaryType: SESSION_ACT_PRIMARY,
          message: {
            delegationHash: session.delegation_hash,
            nonce: challenge.nonce,
            action: '',
            resource: '',
            deadline: String(challenge.expires_at),
            targetAgent: session.agent_pubkey || SESSION_ACT_ZERO_ADDRESS,
            payloadHash: SESSION_ACT_ZERO_BYTES32,
          },
        };
      return res.status(200).json({
        challenge_id: challenge.challenge_id,
        nonce: challenge.nonce,
        expires_at: challenge.expires_at,
        resources: challenge.resources,
        agent_key_type: AGENT_KEY_TYPE_SECP256K1,
        chain_id: SESSION_CHAIN_ID,
        types: SESSION_ACT_TYPES,
        primaryType: SESSION_ACT_PRIMARY,
        domain,
        typed_data: typed,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /v1/sessions/:delegation_hash/challenge error', 'session_challenge_failed', req);
    }
  });

  app.post('/v1/sessions/:delegation_hash/act', rateLimit, async (req, res) => {
    try {
      const hash = req.params.delegation_hash;
      const action = req.body?.action;
      if (action && !isKnownSessionAct(action) && !(req.body?.signature || req.body?.sig)) {
        return res.status(400).json({
          error: 'validation_error',
          reason: 'unknown_action',
          message: `Unknown SessionAct action; v1 supports ${SESSION_ACT_ACTION_LIST.join(', ')}`,
        });
      }
      const actionHint = action || req.body?.action;
      const approvalGate = await gateSessionActApproval(req, { action: actionHint, delegationHash: hash });
      if (!approvalGate.allowed) {
        if (isRequestBindingError({ code: approvalGate.code })) {
          const status = approvalGate.code === 'idempotency_conflict' ? 409 : 400;
          return res.status(status).json({
            error: {
              message: approvalGate.reason,
              type: approvalGate.code,
              code: approvalGate.code,
            },
          });
        }
        applyRequestSaltHeader(res, approvalGate.refusal_entry);
        return res.status(403).json(withRefusal({
          error: 'policy_blocked',
          type: 'policy_blocked',
          code: approvalGate.code || 'approval_ttl_expired',
          reason: approvalGate.reason,
          message: approvalGate.reason,
          agent_id: approvalGate.agent_id,
          task_id: approvalGate.task_id,
          ...sessionActTypesHint(req),
        }, approvalGate.refusal_entry, sessionIssuerUri(req)));
      }
      const accepted = proveKeyFromRequest(req, hash);
      if (!accepted.ok) {
        const err = sessionActHttpError(accepted.reason);
        return res.status(err.status).json({
          error: err.error,
          reason: accepted.reason,
          message: accepted.reason === 'challenge_or_nonce_required'
            ? 'POST /act accepts challenge_id or client nonce+deadline (1-shot). SessionAct types are stable.'
            : 'SessionAct prove-key failed',
          ...sessionActTypesHint(req),
        });
      }
      if (!isKnownSessionAct(accepted.action)) {
        return res.status(400).json({
          error: 'validation_error',
          reason: 'unknown_action',
          verified: true,
          message: `Unknown SessionAct action; v1 supports ${SESSION_ACT_ACTION_LIST.join(', ')}`,
          proof: accepted.proof,
        });
      }
      const executed = await executeSessionAct(req, accepted);
      if (executed.status >= 200 && executed.status < 300) {
        recordSessionActApproval(accepted);
      }
      return res.status(executed.status).json(executed.body);
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /v1/sessions/:delegation_hash/act error', 'session_act_failed', req);
    }
  });

  app.post('/v1/sessions/revoke', rateLimit, (req, res) => {
    try {
      const proof = req.body || {};
      const signature = proof.signature || proof.sig;
      let typedData = proof.typed_data || proof.typedData || null;
      if (!typedData && proof.message) {
        typedData = {
          domain: proof.domain || sessionEip712Domain(sessionDomainOpts(req)),
          types: proof.types,
          primaryType: proof.primaryType || 'RevokeSession',
          message: proof.message,
        };
      }
      if (!typedData && proof.delegation_hash) {
        try {
          typedData = buildRevokeTypedData({
            agentPubkey: proof.agent_pubkey || proof.agentPubkey,
            nonce: proof.nonce,
            delegationHash: proof.delegation_hash || proof.delegationHash,
            domain: sessionDomainOpts(req),
          });
        } catch (err) {
          return res.status(400).json({ error: 'validation_error', message: err.message });
        }
      }
      if (!typedData || !signature) {
        return res.status(400).json({
          error: 'validation_error',
          message: 'RevokeSession typed_data + signature required',
        });
      }
      const delegationHash = typedData.message?.delegationHash || proof.delegation_hash;
      const session = sessionStore.get(delegationHash);
      const who = resolveRevokeExpectedPayer({
        storedSession: session,
        authorizeProof: proof.authorize || proof.authorize_proof || proof.session_delegation || null,
        expectedDelegationHash: delegationHash,
        verifyingContract: config.sessionDelegation?.verifyingContract,
      });
      if (!who.ok) {
        return res.status(who.reason === 'unknown_session' ? 404 : 403).json({
          error: who.reason === 'unknown_session' ? 'unknown_session' : 'signature_invalid',
          reason: who.reason,
          message: who.reason === 'unknown_session'
            ? 'Session is unknown; include the original AuthorizeSession proof to revoke before first bind'
            : 'RevokeSession is not authorized for this delegation',
        });
      }
      const verified = verifyRevokeSession(typedData, signature, {
        expectedPayer: who.expectedPayer,
        verifyingContract: config.sessionDelegation?.verifyingContract,
      });
      if (!verified.valid) {
        return res.status(403).json({
          error: 'signature_invalid',
          reason: verified.reason,
          message: 'RevokeSession signature verification failed',
        });
      }
      const hash = verified.delegation_hash
        || typedData.message?.delegationHash
        || proof.delegation_hash;
      if (!hash) {
        return res.status(400).json({ error: 'validation_error', message: 'delegation_hash required' });
      }
      const row = sessionStore.revoke({
        delegation_hash: hash,
        agent_pubkey: verified.agent_pubkey,
        payer_wallet: verified.payer_wallet,
        nonce: verified.nonce,
        proof: {
          type: 'eip712',
          primary_type: 'RevokeSession',
          signature,
          typed_data: { ...typedData, domain: verified.domain || typedData.domain },
        },
      });
      return res.status(200).json({
        status: 'revoked',
        delegation_hash: row.delegation_hash,
        revoked_at: row.revoked_at,
        agent_key_type: AGENT_KEY_TYPE_SECP256K1,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /v1/sessions/revoke error', 'session_revoke_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // PUT /webhook — Register (or update) a webhook for settlement events
  // GET /webhook — List registered webhooks
  // DELETE /webhook — Remove a webhook by id or url
  // ═══════════════════════════════════════════════════════════════════════

  const webhooks = getWebhookRegistry();

  app.put('/webhook', (req, res) => {
    try {
      const { url, secret, events } = req.body || {};
      const hook = webhooks.register({ url, secret, events });
      logger.info({ reqId: req.id, id: hook.id, url: hook.url, events: hook.events }, 'Webhook registered');
      return res.status(200).json({
        status: 'registered',
        webhook: hook,
        supported_events: Object.values(WEBHOOK_EVENTS),
        signature_info: 'Deliveries include X-XFuel-Signature: sha256=<hmac> when a secret is set.',
      });
    } catch (err) {
      return res.status(400).json({ error: 'validation_error', message: err.message });
    }
  });

  app.get('/webhook', (_req, res) => {
    return res.json({ webhooks: webhooks.list(), supported_events: Object.values(WEBHOOK_EVENTS) });
  });

  app.delete('/webhook', (req, res) => {
    const id = req.query.id || req.body?.id;
    const url = req.query.url || req.body?.url;
    if (!id && !url) {
      return res.status(400).json({ error: 'validation_error', message: 'Provide id or url to delete' });
    }
    const removed = id ? webhooks.remove(id) : webhooks.removeByUrl(url);
    if (!removed) {
      return res.status(404).json({ error: 'not_found', message: 'No matching webhook' });
    }
    return res.json({ status: 'removed', webhook: removed });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // GET /llms.txt — Agent-discoverability manifest (public, no auth)
  // Convention: https://llmstxt.org/ — a concise map for LLMs/agents.
  // ═══════════════════════════════════════════════════════════════════════

  app.get('/llms.txt', (_req, res) => {
    let body = LLMS_TXT;
    if (issuerRootActive()) {
      body += '\n- Freeze document: GET /freeze/:universeId, chit402.freeze.v1, signed by the issuer key.\n- Legacy receipt proof: GET /receipt/:id/legacy-proof, inclusion against the frozen legacy_receipts_pre_v11 root.\n';
    }
    res.type('text/plain; charset=utf-8').send(body);
  });

  // GET /public/specimens/:name — redacted stranger-auditable fixtures (no auth).
  app.get('/public/specimens/:name', rateLimit, (req, res) => {
    const name = path.basename(String(req.params.name || ''));
    const meta = PUBLIC_SPECIMENS[name];
    if (!meta) {
      return res.status(404).json({ error: 'not_found', message: 'Unknown specimen' });
    }
    try {
      const body = readFileSync(path.join(PUBLIC_SPECIMENS_DIR, name), 'utf8');
      res.set('Cache-Control', 'public, max-age=3600');
      return res.type(meta.type).send(body);
    } catch (err) {
      logger.error({ err, specimen: name, reqId: req.id }, 'GET /public/specimens error');
      return res.status(500).json({ error: 'internal', message: 'Specimen unavailable' });
    }
  });

  // GET /public/export/:slug — signed pull-export for treasury desks (no session).
  app.get('/public/export/:slug', rateLimit, async (req, res) => {
    const slug = path.basename(String(req.params.slug || ''));
    if (!isKnownPullExportSlug(slug)) {
      return res.status(404).json({ error: 'not_found', message: 'Unknown pull-export slug' });
    }
    const format = String(req.query.format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
    try {
      const baseUrl = baseUrlFromReq(req);
      const envelope = await buildPublicPullExport(slug, { format, baseUrl });
      res.set('Cache-Control', 'public, max-age=3600');
      return res.type('application/json; charset=utf-8').json(envelope);
    } catch (err) {
      logger.error({ err, slug, reqId: req.id }, 'GET /public/export error');
      return res.status(500).json({ error: 'internal', message: 'Pull-export unavailable' });
    }
  });

  app.get(RECEIPT_COPY_SCRIPT_PATH, (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('Referrer-Policy', 'no-referrer');
    return res.status(200).send(RECEIPT_COPY_JS);
  });

  // Chit402-native icon for directory/search surfaces.
  app.get('/chit402-icon.svg', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/svg+xml; charset=utf-8').send(CHIT402_ICON_SVG);
  });

  // Legacy icon path for backward compatibility (same SVG).
  app.get('/xfuel-icon.svg', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/svg+xml; charset=utf-8').send(XFUEL_ICON_SVG);
  });

  // Featured directory icon. Same approved raster on each exact path so
  // browsers and directories that fetch /favicon.ico (and apple-touch-icon)
  // get the receipt-stub mark. No directory static, no request data in the
  // file path, no auth, no payment. Other methods are 405. Express serves
  // HEAD from GET; the handler also ends HEAD with an empty body.
  const CHIT402_ICON_PNG_ROUTES = new Set([
    '/chit402-icon.png',
    '/favicon.ico',
    '/apple-touch-icon.png',
  ]);

  function sendChit402IconPng(req, res) {
    if (!CHIT402_ICON_PNG_ROUTES.has(req.path)) {
      res.set('X-Content-Type-Options', 'nosniff');
      return res.status(404).type('text/plain; charset=utf-8').send('Not Found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.set('Allow', 'GET, HEAD');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'public, max-age=86400');
      return res.status(405).type('text/plain; charset=utf-8').send('Method Not Allowed');
    }
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Type', 'image/png');
    res.set('Content-Length', String(CHIT402_ICON_PNG.length));
    if (req.method === 'HEAD') return res.status(200).end();
    return res.status(200).end(CHIT402_ICON_PNG);
  }
  for (const iconPath of CHIT402_ICON_PNG_ROUTES) {
    app.get(iconPath, sendChit402IconPng);
    app.all(iconPath, sendChit402IconPng);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // GET /.well-known/x402 — x402 Bazaar discovery manifest (public, no auth)
  // Self-describes XFuel's USDC/x402-payable resource(s) in the bazaar shape so
  // agents, crawlers, and Bazaar tooling can discover + price XFuel with no
  // XFuel-specific integration. See docs/DISTRIBUTION.md and src/x402-discovery.js.
  // ═══════════════════════════════════════════════════════════════════════

  app.get('/.well-known/x402list.txt', (_req, res) => {
    res.type('text/plain; charset=utf-8').send(X402LIST_TXT);
  });

  // JWKS endpoint for receipt ECDSA signature verification.
  // Agents GET this to verify issuer_signature on receipts without needing an HMAC secret.
  // Verify steps: GET /receipt/:taskId?format=json → GET /.well-known/jwks.json → verify ES256 sig.
  app.get('/.well-known/jwks.json', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(getJwks());
  });

  // Append-only issuer key history. Signed by the current issuer key.
  // ?version=N and ?hash= serve a sealed snapshot forever. ?seq= and any
  // other query parameter are 400. The body is stored bytes.
  app.get('/.well-known/issuer-history.json', async (req, res) => {
    try {
      return await writeIssuerHistory(res, req.query);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET issuer-history error', 'issuer_history_failed');
    }
  });

  // Quarantine list. Stored bytes written by scripts/sign-quarantine-list.mjs.
  // ?version=N serves a sealed version forever; any other query is 400.
  // Never signs.
  app.get('/.well-known/quarantine-list.json', (req, res) => {
    try {
      const tree = getReceiptMerkleTree();
      const dir = tree?.dir ? quarantineListDir(tree.dir) : null;
      return writeQuarantineListResponse(res, dir, req.query);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET quarantine-list error', 'quarantine_list_failed');
    }
  });

  // Announcement of a commit-pinned third-party copy. Not a custodian.
  // The gateway does not push that repo. Absent when the mirror is unset.
  app.get('/.well-known/issuer-history-mirror.json', async (req, res) => {
    try {
      return await writeIssuerHistoryMirror(res);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET issuer-history-mirror error');
      return res.status(500).json({ error: 'internal', message: err.message });
    }
  });

  // Announced receipt-policy versions. The signed policy on a v11 receipt
  // governs that receipt even after a later row is appended here.
  // Unsigned advisory. Not the signed policy on a receipt, and not a trust input.
  app.get('/.well-known/receipt-policy', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.set(VERIFIER_MIN_HEADER, VERIFIER_MIN);
    return res.json(receiptPolicyAdvisory());
  });

  app.get('/.well-known/receipt-policy-history.json', (req, res) => {
    try {
      return writeReceiptPolicyHistory(res);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'GET receipt-policy-history error');
      return res.status(500).json({ error: 'internal', message: err.message });
    }
  });

  // Signed receipt version windows (the verifier's bundled copy is authoritative).
  app.get('/.well-known/version-windows.json', (_req, res) => {
    const bytes = versionWindowsBytes();
    if (!bytes) return res.status(404).json({ error: 'not_found' });
    res.set('Cache-Control', 'public, max-age=300');
    res.type('application/json');
    return res.send(bytes);
  });

  // Anchor wallets the verifier accepts besides the package pin.
  // issuer_root and dns are reserved for the Base registry and _issuer.chit402.com.
  app.get('/.well-known/anchor-wallets.json', async (req, res) => {
    try {
      return await writeAnchorWallets(res);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET anchor-wallets error', 'anchor_wallets_failed');
    }
  });

  // x402 offer-receipt §4.5.1: did:web for this request host, same ES256 key as jwks.json.
  // Host is URL-normalized so api.chit402.com and api.xfuel.app each publish their own DID.
  app.get('/.well-known/did.json', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(buildDidDocument(didHostFromRequest(req)));
  });

  app.get('/.well-known/revocations', rateLimit, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      schema: 'xfuel.session.revocations.v1',
      chain_id: SESSION_CHAIN_ID,
      agent_key_type: AGENT_KEY_TYPE_SECP256K1,
      revocations: sessionStore.listRevocations(),
    });
  });

  app.get('/.well-known/agent-card.json', rateLimit, (req, res) => {
    try {
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      res.type('application/a2a+json').json(buildAgentCard(baseUrl));
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /.well-known/agent-card.json error', 'agent_card_failed');
    }
  });

  app.get('/.well-known/x402', rateLimit, (req, res) => {
    try {
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      res.json(buildX402Manifest(baseUrl));
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /.well-known/x402 error', 'x402_failed', req);
    }
  });

  // GET /openapi.json — x402scan OpenAPI-first discovery (public, no auth).
  // x402scan ignores /.well-known/x402 and registers from this document.
  app.get('/openapi.json', rateLimit, (req, res) => {
    try {
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const spec = buildOpenApiSpec(baseUrl);
      if (issuerRootActive() && spec.paths) {
        spec.paths['/freeze/{universeId}'] = {
          get: {
            operationId: 'getFreeze',
            summary: 'Signed freeze document',
            description: 'chit402.freeze.v1. Facts come from the gateway freeze file. 404 when the universe is unknown.',
            tags: ['Receipts'],
            parameters: [{ name: 'universeId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              200: { description: 'chit402.freeze.v1' },
              404: { description: 'Unknown universe, or issuer root is off.' },
            },
          },
        };
        spec.paths['/receipt/{taskId}/legacy-proof'] = {
          get: {
            operationId: 'getLegacyReceiptProof',
            summary: 'Legacy pre-v11 Merkle inclusion proof',
            description: 'Inclusion of a frozen payload_hash in legacy_receipts_pre_v11. 404 when the receipt is not in the set.',
            tags: ['Receipts'],
            parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              200: { description: 'chit402.legacy_proof.v1' },
              404: { description: 'Not in the frozen set, or issuer root is off.' },
            },
          },
        };
      }
      res.json(spec);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /openapi.json error', 'openapi_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // GET /health — Server health and aggregate metrics
  // ═══════════════════════════════════════════════════════════════════════

  function snapshotTasks() {
    try {
      const store = getAIListener().activeTasks;
      return typeof store.allSnapshots === 'function'
        ? store.allSnapshots()
        : [...store.values()];
    } catch {
      return [];
    }
  }

  function collectHouseMetrics() {
    let aiStatus = null;
    try { aiStatus = getAIListener().getStatus(); } catch { /* not initialised */ }
    // Add-on off: no prover health probe. proofAvailability reports it unavailable.
    refreshProverProbe(settlementProofEnabled() ? getSP1Prover() : null);
    const tasks = snapshotTasks();
    const now = Date.now();
    const stats = computeUsageStats(tasks, { now });
    const door = computePublicDoorAggregate(tasks, { now });
    return {
      health: {
        status: 'ok',
        server: 'xfuel-m2m-api',
        version: '1.0.0',
        timestamp: new Date().toISOString(),
        uptime_s: Math.floor(process.uptime()),
        a2a_messages_total: _a2aMessages.size,
        webhooks_registered: getWebhookRegistry().list().length,
        ai_listener: aiStatus,
        proofs: proofAvailability(!!getSP1Prover(), { tier2: tier2Gate() }),
        receipts: {
          tier1_signed: !!config.receipts?.signingSecret,
          ...(config.receipts?.signingSecret ? {} : {
            warning: 'RECEIPT_SIGNING_SECRET is not set — receipts are UNSIGNED and cannot be verified.',
          }),
        },
        receipt_log: getReceiptMerkleTree().bundleStatus(),
        free_tier: freeTierStatus(),
        provider_health: healthSnapshot(),
        rolling_settlement: rollingStatus(),
        fee_config: {
          default_bps: AI_TASK_FEE_BPS,
          min_bps: MIN_FEE_BPS,
          max_bps: MAX_FEE_BPS,
          min_task_amount: MIN_TASK_AMOUNT,
          a2a_relay_bps: 10,
          revenue_split: healthRevenueSplit(),
        },
        provider_floats: getFloatManager({
          floatsJson: config.providerFloats?.json,
          cogsBps: config.providerFloats?.cogsBps,
          defaultProvider: config.providerFloats?.defaultProvider,
          enforce: config.providerFloats?.enforce,
        }).publicSummary(),
        chains: advertisedChains(),
        late_issue: listLateIssueOwnerView(getActiveChallengeStore()),
        message_types: Object.values(MESSAGE_TYPES),
        demo: DEMO_MODE
          ? { enabled: true, rate_per_min: DEMO_RATE_PER_MIN, rate_per_day: DEMO_RATE_PER_DAY, note: 'Public demo keys do not grant free completions. Pay with x402 USDC, or use a partner X-API-Key.' }
          : { enabled: false },
      },
      stats,
      door,
    };
  }

  app.get('/health', async (_req, res) => {
    try {
      const log = getReceiptMerkleTree().bundleStatus();
      const quarantinedCount = Number(log?.quarantined_heads?.count) || 0;
      return res.json(publicHealthBody({
        lastAnchoredRoot: log?.last_anchored_root ?? null,
        lastAnchoredTx: log?.last_anchored_tx ?? null,
        quarantinedHeads: quarantinedCount > 0 ? log.quarantined_heads : null,
        anchorLagS: log?.anchor_lag_s ?? 0,
        unanchoredLeaves: log?.unanchored_leaves ?? 0,
        receiptFailures: receiptFailureCount(),
        issuanceCap: issuanceCapHealth(),
        anchorStall: anchorStallStatus(),
        legacyUnreleased: legacyUnreleasedEpochs(),
        v13Anchor: v13AnchorHealth(),
        degraded: healthIsDegraded(log) || bookLoadStatus() === 'degraded',
        bookLoad: bookLoadStatus(),
        refundPersistFailures: refundPersistFailureCount(),
        refundAmountCapped: refundAmountCappedCount(),
      }));
    } catch (err) {
      logger.error({ err }, 'GET /health error');
      return res.status(503).json({ error: 'internal', code: 'health_failed' });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // GET /stats — Aggregate, public-safe usage telemetry + tiny dashboard
  // Derived from the durable task snapshots, so numbers survive restarts and
  // reflect real historical activity. HTML by default (shareable dashboard),
  // JSON with ?format=json (or Accept: application/json). No secrets, no PII.
  // Short in-memory cache bounds disk IO. Public, rate-limited. See telemetry.js.
  // ═══════════════════════════════════════════════════════════════════════

  let _statsCache = { at: 0, count: 0 };
  const STATS_TTL_MS = 15_000;

  function publicReceiptCount() {
    const now = Date.now();
    if (!_statsCache.at || now - _statsCache.at > STATS_TTL_MS) {
      let count = 0;
      try {
        const store = getAIListener().activeTasks;
        const tasks = typeof store.allSnapshots === 'function'
          ? store.allSnapshots()
          : [...store.values()];
        count = [...tasks].length;
      } catch (err) {
        if (String(err?.message || '').includes('not initialized')) count = 0;
        else throw err;
      }
      _statsCache = { at: now, count };
    }
    return _statsCache.count;
  }

  app.get('/stats', rateLimit, (req, res) => {
    try {
      const wantsJson =
        req.query.format === 'json' ||
        (req.headers.accept || '').includes('application/json');
      const count = publicReceiptCount();
      res.set('Cache-Control', 'private, no-store');
      if (wantsJson) return res.json(publicStatsBody(count));
      return res.type('html').send(renderPublicStatsHtml(count));
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /stats error', 'stats_failed', req);
    }
  });

  // GET /stats/door — public-safe door traffic aggregates (Activity page + sparklines).
  // Same door filter as private /v1/internal/door-metrics, but counts only.
  // No wallets, txs, task ids, status/network splits. Rate-limited, no auth.
  app.get('/stats/door', rateLimit, (req, res) => {
    try {
      res.set('Cache-Control', 'private, no-store');
      return res.json(publicStatsBody(publicReceiptCount()));
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /stats/door error', 'stats_door_failed', req);
    }
  });

  // Buyer-only usage (Private Spend). Auth required — filters by apiKeyHash stamped on tasks.
  // Never returns other buyers' data. JSON only.
  app.get('/stats/me', rateLimit, authenticate, (req, res) => {
    try {
      const apiKeyHash = apiKeyHashFromReq(req);
      if (!apiKeyHash) {
        return res.status(401).json({
          error: 'unauthorized',
          message: 'X-API-Key or Authorization: Bearer required for buyer stats',
        });
      }
      let tasks = [];
      try {
        const store = getAIListener().activeTasks;
        tasks = typeof store.allSnapshots === 'function'
          ? store.allSnapshots()
          : [...store.values()];
      } catch { /* empty */ }
      const data = computeUsageStats(tasks, { now: Date.now(), apiKeyHash });
      data.private_spend = {
        enabled: !!config.privateSpend?.enabled,
        mode: config.privateSpend?.enabled ? 'vendor_blind' : null,
        trust: 'gateway',
      };
      return res.json(data);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /stats/me error', 'stats_me_failed', req);
    }
  });

  // GET /v1/internal/door-metrics — private house door traffic (stamped receipts).
  // Auth: DOOR_METRICS_TOKEN via Authorization: Bearer or X-Door-Metrics-Token.
  // Off when unset (503). Not listed on public OpenAPI. See docs/ops/DOOR_METRICS.md.

  let _doorMetricsCache = { at: 0, data: null };
  const DOOR_METRICS_TTL_MS = 15_000;

  // GET /v1/ops/receipt-failures — read-only export for a monitor routine.
  // Auth: OPS_READ_TOKEN via Authorization: Bearer (a shared ops token, not an
  // owner credential). Off when unset (503). Every response is no-store.
  // GET only. Other methods are 405 and never a payment challenge.
  // The token is not logged and is not accepted on any other route.
  app.all('/v1/ops/receipt-failures', (req, res, next) => {
    if (req.method === 'GET') return next();
    res.set('Allow', 'GET');
    res.set('Cache-Control', 'private, no-store');
    return res.status(405).json({ error: 'method_not_allowed' });
  });
  app.get('/v1/ops/receipt-failures', rateLimit, (req, res) => {
    const auth = receiptFailuresAuth(extractReceiptFailuresToken(req));
    if (!auth.ok) {
      res.set('Cache-Control', 'private, no-store');
      return res.status(auth.status).json({ error: auth.error, message: auth.message });
    }
    const since = req.query?.since;
    if (since != null && since !== '' && !Number.isFinite(Date.parse(String(since)))) {
      return res.status(400).json({ error: 'bad_since' });
    }
    // ?breakdown=1: settle refusal counts by network x reason x sub_reason x
    // phase over [since, until), for the daily check and a spike alert
    // (receipt-failures.js refusalBreakdown). Same token, codes and counts
    // only. Without it the response below is unchanged.
    if (req.query?.breakdown === '1') {
      const until = req.query?.until;
      if (until != null && until !== '' && !Number.isFinite(Date.parse(String(until)))) {
        return res.status(400).json({ error: 'bad_until' });
      }
      res.set('Cache-Control', 'private, no-store');
      return res.json({
        refusal_breakdown: refusalBreakdown({
          since: since ? String(since) : null,
          until: until ? String(until) : null,
        }),
      });
    }
    const failures = listReceiptFailures({ since: since ? String(since) : null });
    const refusalCounts = listRefusalCounts({ since: since ? String(since) : null });
    // Per-path, per-reason escrow refusal counts (fixed heads, quarantine list
    // signing, payer binding), including count-only skips. Gated here, never on
    // public /health: the counters ticking around a known receipt would tell
    // its payment rail and paid status. Codes and counts only.
    const escrowRefusals = escrowRefusalCounts() || {};
    // Alert rows the alert cap dropped from memory (still in the file until it rotates).
    const droppedAlertRows = alertRowsDropped();
    const wantsCsv = req.query?.format === 'csv' || String(req.headers.accept || '').includes('text/csv');
    res.set('Cache-Control', 'private, no-store');
    if (wantsCsv) {
      return res.type('text/csv').send(receiptFailureCsv(failures));
    }
    return res.json({ failures, refusal_counts: refusalCounts, escrow_refusals: escrowRefusals, alert_rows_dropped: droppedAlertRows });
  });

  app.get('/v1/internal/door-metrics', rateLimit, (req, res) => {
    const auth = doorMetricsAuthResult(config.internal?.doorMetricsToken, extractDoorMetricsToken(req));
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error, message: auth.message });
    }
    try {
      const now = Date.now();
      if (!_doorMetricsCache.data || now - _doorMetricsCache.at > DOOR_METRICS_TTL_MS) {
        let tasks = [];
        try {
          const store = getAIListener().activeTasks;
          tasks = typeof store.allSnapshots === 'function'
            ? store.allSnapshots()
            : [...store.values()];
        } catch { /* listener not initialised — report zeros */ }
        _doorMetricsCache = { at: now, data: computeDoorMetrics(tasks, { now }) };
      }
      return res.json(_doorMetricsCache.data);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET /v1/internal/door-metrics error', 'door_metrics_failed', req);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // OpenAI-compatible gateway (/v1/models, /v1/chat/completions)
  // Drop-in surface: point any OpenAI-compatible client's baseURL here.
  // Shares the rate-limit + auth middleware (accepts Authorization: Bearer).
  // ═══════════════════════════════════════════════════════════════════════

  async function loadReceiptJson(taskId) {
    try {
      const aiListener = getAIListener();
      const task = _findTask(aiListener, taskId);
      if (!task) return null;
      const receipt = await buildReceipt(task, {
        baseUrl: config.service.publicBaseUrl || '',
        signingSecret: config.receipts?.signingSecret,
        coSignerSecret: config.receipts?.coSignerSecret,
        viPolicy: config.verifiedInference,
        agentId: usageSettled.findByTask(taskId)?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
        persistSignature: true,
      });
      // Slim envelope stores payment in issuer_signature.jws; register/dispute need hydrated payment.
      return mergeReceiptView(receipt);
    } catch {
      return null;
    }
  }

  app.post('/v1/agents/register', async (req, res) => {
    let baseUrl = '';
    try {
      baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const resource = `${String(baseUrl || '').replace(/\/$/, '')}/v1/agents/register`;
      const ensureRegisterStamp = async () => {
        if (testSwitchesOn() && typeof registerStampForTests === 'function') {
          return registerStampForTests();
        }
        if (!config.x402?.enabled) {
          return {
            ok: false,
            status: 503,
            error: 'stamp_unavailable',
            message: 'x402 is disabled; the $0.002 register stamp cannot be collected',
          };
        }
        const agentWallet = req.body?.agentWallet || req.body?.agent_wallet || null;
        const decision = await runX402Handshake(req, {
          taskId: `register-${req.id || Date.now()}`,
          amount: String(STAMP_FEE_UNITS),
          baseUrl,
          resource,
          body: {},
          evmOnly: true,
          expectedPayer: agentWallet,
        });
        if (decision.kind === 'issuance_paused') {
          return { ok: false, status: 503, error: 'issuance_paused' };
        }
        if (decision.kind === 'challenge') {
          return {
            ok: false,
            status: 402,
            error: 'stamp_payment_required',
            message: 'Register stamp is $0.002 USDC (2000 atomic) on Base, paid by agentWallet. Solana is not accepted on this route. There is no waiver.',
            challenge: decision.body,
          };
        }
        if (decision.preSettle) {
          const code = decision.code || decision.reason;
          if (isBindingRefusal(code)) {
            return {
              ok: false,
              status: paymentFailureStatus(decision).status,
              error: code,
              code,
              message: 'Register stamp is $0.002 USDC on Base only. Nothing was settled.',
            };
          }
          return {
            ok: false,
            status: 402,
            error: 'stamp_payment_required',
            message: 'Register stamp is $0.002 USDC on Base only. Nothing was settled.',
          };
        }
        if (decision.kind !== 'settled' || decision.confirmed !== true) {
          const code = isBindingRefusal(decision.code || decision.reason)
            ? (decision.code || decision.reason)
            : 'settle_failed';
          return decisionHoldResult({ ...decision, code, reason: code, holdClass: decision.holdClass });
        }
        let paid = 0n;
        try { paid = BigInt(String(decision.settledAmount)); } catch { paid = 0n; }
        if (paid < BigInt(STAMP_FEE_UNITS) || !samePayee(decision.payTo, config.x402.payTo)) {
          return terminalStampDecision(decision.paymentRef);
        }
        if (typeof setX402PaymentResponseHeaders === 'function') {
          try {
            await setX402PaymentResponseHeaders(res, {
              ref: decision.paymentRef,
              payer: decision.payerWallet || null,
              resourceUrl: resource,
            });
          } catch (err) {
            logger.warn({ err: err.message }, 'x402: payment response headers failed after settle');
          }
        }
        return {
          ok: true,
          waived: false,
          settlement: {
            paymentRef: decision.paymentRef,
            amount: String(decision.settledAmount),
            payerWallet: decision.payerWallet || null,
          },
        };
      };
      const result = await registerAgent(req.body || {}, {
        registry: agentRegistry,
        ledger: usageSettled,
        loadReceipt: loadReceiptJson,
        verify: verifyStoredReceipt,
        apiKey: req.headers['x-api-key'] || null,
        walletOpts: { provider: aawp.provider, identity: aawp.identity },
        provider: aawp.provider,
        postA2A: async (fields) => await recordA2AMessage(fields),
        ensureRegisterStamp,
        publicBaseUrl: baseUrl,
        stampPresented: !!extractPaymentHeader(req).header,
        stampNetwork: config.x402?.network || 'base',
        stampNonce: extractPaymentNonce(req),
        stampPaymentHeader: extractPaymentHeader(req).header || '',
      });
      if (!result.ok) {
        if (result.challenge) {
          const pr = Buffer.from(JSON.stringify(result.challenge), 'utf8').toString('base64');
          res.set('PAYMENT-REQUIRED', pr);
          return res.status(402).json({
            ...result.challenge,
            error: result.error,
            code: result.code || result.error,
            message: result.message,
            stamp_fee: String(STAMP_FEE_UNITS),
            stamp_fee_usd: '0.002',
          });
        }
        setHoldRetryAfter(res, result.retryAfter);
        return res.status(result.status).json(stampFailureBody(result));
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      const rawWallet = (req.body && (req.body.agentWallet || req.body.agent_wallet)) || null;
      const agentWallet = typeof rawWallet === 'string' ? rawWallet.trim() : rawWallet;
      const held = registerRefundPersistHold(err, baseUrl, {
        ledger: usageSettled,
        agentWallet,
      });
      if (held) {
        setHoldRetryAfter(res, held.retryAfter);
        const body = stampFailureBody(held);
        if (held.code && body.code == null) body.code = held.code;
        return res.status(held.status).json(body);
      }
      return sendPublicInternal(res, err, 'POST /v1/agents/register error', 'agent_register_failed', req);
    }
  });

  function bookPostOnlyMethodGuard(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!requestHitsBookPostOnlySubroute(req.path)) return next();
    res.set('Allow', 'POST');
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.status(405);
    if (req.method === 'HEAD') {
      res.set('Content-Length', '0');
      return res.end();
    }
    res.set('Content-Length', String(Buffer.byteLength(BOOK_METHOD_NOT_ALLOWED_BODY)));
    return res.end(BOOK_METHOD_NOT_ALLOWED_BODY);
  }

  function sendBookPossessionRequired(req, res, body) {
    // The hint is a fixed constant. req is accepted so a body cannot be built
    // from the request without an edit at this function.
    void req;
    const payload = JSON.stringify(body);
    res.status(401);
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Length', String(Buffer.byteLength(payload)));
    return res.end(payload);
  }

  function sendIdentityFixed(res, status, body) {
    const payload = JSON.stringify(body);
    res.status(status);
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Cache-Control', 'private, no-store');
    res.vary('X-XFuel-Session');
    res.vary('X-XFuel-Book-Proof');
    res.set('Content-Length', String(Buffer.byteLength(payload)));
    return res.end(payload);
  }

  function sendLineageFixed(res, status, body) {
    return sendIdentityFixed(res, status, body);
  }

  function lineageReceiptDeps(req) {
    return {
      ledger: usageSettled,
      findTask: (taskId) => {
        try {
          return _findTask(getAIListener(), taskId);
        } catch {
          return null;
        }
      },
      baseUrl: baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts),
      signingSecret: config.receipts?.signingSecret,
    };
  }

  function lineageSidecarOpts() {
    return { env: process.env };
  }

  function bookReadDeps(weekly = false) {
    return {
      ledger: usageSettled,
      verify: verifyBook,
      registry: agentRegistry,
      heldAtomic: spendHolds
        ? (agentId) => spendHolds.openReserved('agent', agentId)
        : null,
      ...(weekly ? { weekly: true } : {}),
    };
  }

  async function sendAgentBook(req, res) {
    try {
      const claim = claimFromRequest(req);
      const view = bookViewDecision(req);
      let weeklyRead = false;
      // Possession before any weekly 400. A caller with no session, the wrong
      // session, or a bad agent id falls through to the same 401/403 the book
      // already sends, and must not learn that `view` was rejected.
      if (view.mode !== 'absent') {
        const gate = gateBookRead(req.params.agent_id, claim, {
          ledger: usageSettled,
          verify: verifyBook,
        });
        if (gate.status === 200) {
          if (view.mode !== 'weekly') return res.status(400).json({ error: 'bad_view' });
          // Weekly is a read. budget / cap / Y must not reach setAgentBudget,
          // including when the window or limit would also be rejected.
          if (req.method === 'POST' && claim.budget !== undefined) {
            return res.status(400).json({ error: 'weekly_read_only' });
          }
          const bounds = weeklyBoundsDecision(req);
          if (!bounds.ok) return res.status(400).json({ error: bounds.error });
          claim.from = bounds.from;
          claim.to = bounds.to;
          weeklyRead = true;
        }
      }
      if (!weeklyRead && req.method === 'POST' && claim.budget !== undefined) {
        const set = setAgentBudget(req.params.agent_id, claim, {
          registry: agentRegistry,
          verify: verifyBook,
        });
        if (set.status !== 200) {
          if (set.status === 401) return sendBookPossessionRequired(req, res, BOOK_POSSESSION_REQUIRED_BODY);
          return res.status(set.status).end();
        }
      }
      const result = await readAgentBook(req.params.agent_id, claim, bookReadDeps(weeklyRead));
      if (result.body == null) {
        if (result.status === 401) return sendBookPossessionRequired(req, res, BOOK_POSSESSION_REQUIRED_BODY);
        return res.status(result.status).end();
      }
      const sided = await attachBookSideFields(req.params.agent_id, result.body);
      return res.status(result.status).json(attachSidecarBookFields(
        req.params.agent_id,
        sided,
        bookSideStoreOpts(),
      ));
    } catch (err) {
      const failed = sendAcceptanceAttachFailure(res, err);
      if (failed) return failed;
      logger.error({ err, reqId: req.id }, 'agent book error');
      return res.status(403).end();
    }
  }

  function bookSideStoreOpts() {
    return {
      env: process.env,
      ledgerDir: usageSettled.dir || agentsDir || null,
    };
  }

  async function attachBookSideFields(agentId, body) {
    if (!body || typeof body !== 'object') return body;
    const voucherOn = voucherChannelEvidenceEnabled(process.env);
    const closureOn = unsettledClosureEnabled(process.env);
    const acceptanceOn = buyerAcceptanceEnabled(process.env);
    const mppOn = mppAdapterEnabled(process.env);
    if (!voucherOn && !closureOn && !acceptanceOn && !mppOn) return body;
    const next = { ...body };
    if (voucherOn) {
      Object.assign(next, projectVoucherBookFields(readVoucherEvidenceRows(agentId, bookSideStoreOpts())));
    }
    if (closureOn) {
      Object.assign(next, projectUnsettledBookFields(readUnsettledClosureRows({
        ...bookSideStoreOpts(),
        agentId,
      })));
    }
    if (mppOn) {
      Object.assign(next, projectMppBookFields(readMppEvidenceRows(agentId, bookSideStoreOpts()), body));
    }
    if (acceptanceOn) {
      const attached = await attachAcceptanceBookFields(agentId, next, {
        ...bookSideStoreOpts(),
        reader: app.locals.buyerAcceptanceChainReader,
      });
      if (!attached.ok) {
        const err = new Error(attached.error || 'COULD_NOT_CHECK');
        err.status = attached.status || 502;
        err.publicBody = publicErrorBody(attached.error || 'COULD_NOT_CHECK');
        throw err;
      }
      return attached.body;
    }
    return next;
  }

  function sendAcceptanceAttachFailure(res, err) {
    if (err && err.publicBody) {
      return res.status(err.status || 502).json(err.publicBody);
    }
    return null;
  }

  function gateBookWrite(req, res) {
    const claim = claimFromRequest(req);
    const session = claim.session;
    const proof = claim.proof;
    if (!session && !proof) {
      sendBookPossessionRequired(req, res, BOOK_POSSESSION_REQUIRED_BODY);
      return null;
    }
    const id = Number(req.params.agent_id);
    const checked = verifyBook({ agentId: id, window: 50, session, proof });
    if (!checked || checked.checked !== true || checked.valid !== true) {
      res.status(403).end();
      return null;
    }
    return { id, claim };
  }

  app.get('/v1/agents/:agent_id/book', privateNoStore(), sendAgentBook);
  app.post('/v1/agents/:agent_id/book', privateNoStore(), sendAgentBook);

  // POST /v1/agents/:agent_id/book/inflow — Unaffiliated inflow (no payment.ref)
  app.post('/v1/agents/:agent_id/book/inflow', async (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);
      const result = await recordBookInflow(req.params.agent_id, req.body || {}, {
        ledger: usageSettled,
        registry: agentRegistry,
        verify: verifyBook,
        isDemo,
        claim,
      });
      if (result.body == null) {
        return res.status(result.status).end();
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /v1/agents/:agent_id/book/inflow error', 'book_inflow_failed', req);
    }
  });

  // POST /v1/agents/:agent_id/book/inflow/correct — Append-only inflow correction
  app.post('/v1/agents/:agent_id/book/inflow/correct', async (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);
      const result = await correctBookInflow(req.params.agent_id, req.body || {}, {
        ledger: usageSettled,
        registry: agentRegistry,
        verify: verifyBook,
        isDemo,
        claim,
      });
      if (result.body == null) {
        return res.status(result.status).end();
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /v1/agents/:agent_id/book/inflow/correct error', 'book_inflow_correct_failed', req);
    }
  });

  // POST /v1/agents/:agent_id/book/ingest — Foreign book ingest
  // Possession first (401/403). Then a $0.002 x402 stamp paid by the submitter,
  // unless STAMP_WAIVER_KEYS grants a free stamp under STAMP_WAIVER_CAP.
  // The stamp does not mutate prepaid budget. USDC via Base RPC; Nano via two RPCs.
  // Demo keys never write. FAIL CLOSED: no row without verification.
  app.post('/v1/agents/:agent_id/book/ingest', async (req, res) => {
    try {
      const body = req.body || {};
      const session = body.session || req.headers['x-xfuel-session'] || null;
      const apiKey = req.headers['x-api-key']
        || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()
        || null;
      const isDemo = isDemoKey(apiKey);

      // Build verify from Base provider (reads USDC Transfer events on-chain).
      // If BASE_RPC_URL not configured, verify is null → ingestForeignX402 returns 502.
      const verify = resolveForeignIngestVerify();
      const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const resourcePath = `/v1/agents/${req.params.agent_id}/book/ingest`;
      const resource = `${String(baseUrl || '').replace(/\/$/, '')}${resourcePath}`;

      // Stamp is collected only after the foreign payment verifies. Waiver keys
      // (STAMP_WAIVER_KEYS, default empty) skip it up to STAMP_WAIVER_CAP.
      const ensureStamp = async () => {
        if (testSwitchesOn() && process.env.X402_STAMP_THROW === '1') throw new Error('stamp');
        const waiver = peekStampWaiver(apiKey);
        if (waiver.eligible) return { ok: true, waived: true };
        if (!config.x402?.enabled) {
          return {
            ok: false,
            status: 503,
            error: 'stamp_unavailable',
            message: 'x402 is disabled; the $0.002 ingest stamp cannot be collected',
          };
        }
        const decision = await runX402Handshake(req, {
          taskId: `stamp-${req.id || Date.now()}`,
          amount: String(STAMP_FEE_UNITS),
          baseUrl,
          resource,
          body: {},
        });
        if (decision.kind === 'issuance_paused') {
          return { ok: false, status: 503, error: 'issuance_paused' };
        }
        if (decision.kind === 'challenge') {
          return {
            ok: false,
            status: 402,
            error: 'stamp_payment_required',
            message: 'Ingest stamp is $0.002 USDC (2000 atomic) on Base or Solana, paid by the submitter. Prepaid budget is not debited.',
            challenge: decision.body,
          };
        }
        if (decision.kind !== 'settled' || decision.confirmed !== true) {
          const code = isBindingRefusal(decision.code || decision.reason)
            ? (decision.code || decision.reason)
            : 'settle_failed';
          return decisionHoldResult({ ...decision, code, reason: code, holdClass: decision.holdClass });
        }
        let paid = 0n;
        try { paid = BigInt(String(decision.settledAmount)); } catch { paid = 0n; }
        const house = config.x402.payTo;
        const solHouse = config.x402.solana?.payTo;
        const payeeOk = (house && samePayee(decision.payTo, house)) || (solHouse && decision.payTo === solHouse);
        if (paid < BigInt(STAMP_FEE_UNITS) || !payeeOk) {
          return terminalStampDecision(decision.paymentRef);
        }
        try {
          await setX402PaymentResponseHeaders(res, {
            ref: decision.paymentRef,
            payer: decision.payerWallet || null,
            resourceUrl: resource,
          });
        } catch (err) {
          logger.warn({ err: err.message }, 'x402: payment response headers failed after settle');
        }
        return {
          ok: true,
          waived: false,
          settlement: {
            paymentRef: decision.paymentRef,
            amount: String(decision.settledAmount),
            payer: decision.payerWallet || null,
          },
        };
      };
      withStampAttempt(ensureStamp, req, baseUrl);

      const result = await ingestForeignX402(body, {
        ledger: usageSettled,
        registry: agentRegistry,
        agentId: req.params.agent_id,
        session,
        signingSecret: config.receipts?.signingSecret,
        isDemo,
        verify,
        baseUrl,
        reqHost,
        ensureStamp,
        commitStampWaiver: apiKey ? () => commitStampWaiver(apiKey) : null,
      });

      if (!result.ok) {
        if (result.challenge) {
          const pr = Buffer.from(JSON.stringify(result.challenge), 'utf8').toString('base64');
          res.set('PAYMENT-REQUIRED', pr);
          const exposed = res.get('Access-Control-Expose-Headers') || '';
          if (!/PAYMENT-REQUIRED/i.test(exposed)) {
            res.set('Access-Control-Expose-Headers',
              exposed ? `${exposed}, PAYMENT-REQUIRED` : 'PAYMENT-REQUIRED');
          }
          return res.status(402).json({
            ...result.challenge,
            error: result.error,
            code: result.code || result.error,
            stamp_fee: String(STAMP_FEE_UNITS),
            stamp_fee_usd: '0.002',
          });
        }
        setHoldRetryAfter(res, result.retryAfter);
        return res.status(result.status).json(stampFailureBody(result));
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      return sendPublicInternal(res, err, 'POST /v1/agents/:agent_id/book/ingest error', 'book_ingest_failed', req);
    }
  });

  // GET /v1/agents/:agent_id/book/lineage/:task_id — Possession-gated lineage query
  // Per whitepaper: A→B→inference is one row-chain. A2A disputes need this.
  app.get('/v1/agents/:agent_id/book/lineage/:task_id', privateNoStore(), async (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const result = await queryLineage(req.params.agent_id, req.params.task_id, claim, {
        ledger: usageSettled,
        verify: verifyBook,
      });
      if (result.body == null) {
        return res.status(result.status).end();
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'book lineage error');
      return res.status(403).end();
    }
  });

  // POST /v1/agents/:agent_id/book/policy — Possession-gated policy management
  // Set daily_cap, hourly_cap, model_allowlist, kill_switch, require_payment_ref, tier2_above,
  // approval_ttl, risk_tiers.
  app.post('/v1/agents/:agent_id/book/policy', (req, res) => {
    try {
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);

      if (isDemo) {
        return res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot write policy rows' });
      }

      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const { policy_type, value } = body;
      if (!policy_type) {
        const current = bookPolicy.get(id);
        return res.json({ agent_id: id, policy: current });
      }

      const result = bookPolicy.set(id, policy_type, value);
      if (!result.ok) {
        const error = result.code === SETTLEMENT_PROOF_NOT_OFFERED ? SETTLEMENT_PROOF_NOT_OFFERED : 'policy_error';
        return res.status(400).json({ error, message: result.reason });
      }
      return res.json({ agent_id: id, policy: result.policy });
    } catch (err) {
      return sendPublicInternal(res, err, 'book policy error', 'book_policy_failed', req);
    }
  });

  // GET /v1/agents/:agent_id/book/policy — Get current policy
  app.get('/v1/agents/:agent_id/book/policy', privateNoStore(), (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const current = bookPolicy.get(id);
      return res.json({ agent_id: id, policy: current });
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'book policy get error');
      return res.status(403).end();
    }
  });

  // GET|POST /v1/agents/:agent_id/book/export — possession-gated accounting export
  app.get('/v1/agents/:agent_id/book/export', privateNoStore(), async (req, res) => {
    try {
      const identityOptIn = identityRowsEnabled(process.env) && queryIncludesIdentity(req);
      if (identityOptIn && canonicalAgentId(req.params.agent_id) == null) {
        return sendIdentityFixed(res, 400, INVALID_AGENT_ID_BODY);
      }

      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return sendBookPossessionRequired(req, res, BOOK_POSSESSION_REQUIRED_BODY);
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const format = req.query.format || 'csv';
      if (queryFormatIsLineage(req) && lineageRowsEnabled(process.env)) {
        if (canonicalLineageAgentId(req.params.agent_id) == null) {
          return sendLineageFixed(res, 400, INVALID_AGENT_ID_BODY);
        }
        const taskId = typeof req.query.task_id === 'string' ? req.query.task_id : '';
        const exported = await exportLineageBundle({
          agentId: req.params.agent_id,
          taskId,
          ledger: usageSettled,
          receiptDeps: lineageReceiptDeps(req),
          opts: lineageSidecarOpts(),
        });
        if (!exported.ok) {
          if (exported.body) return sendLineageFixed(res, exported.status, exported.body);
          return res.status(exported.status || 500).end();
        }
        res.set('Cache-Control', 'private, no-store');
        res.vary('X-XFuel-Session');
        res.vary('X-XFuel-Book-Proof');
        return res.status(200).json(exported.bundle);
      }
      const limit = req.query.limit;
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const result = await exportAgentBook(id, {
        session,
        proof,
        limit,
        format,
        from: req.query.from,
        to: req.query.to,
        evidence: req.query.evidence,
        intent_id: req.query.intent_id,
      }, {
        ledger: usageSettled,
        verify: verifyBook,
        registry: agentRegistry,
        policyStore: bookPolicy,
        baseUrl,
      });
      if (result.status !== 200) {
        return res.status(result.status).end();
      }
      if (identityOptIn && String(format).toLowerCase() === 'json') {
        const section = loadIdentityExport(req.params.agent_id, { env: process.env });
        if (section.status === 400) return sendIdentityFixed(res, 400, section.body);
        if (section.serve) {
          const packed = { ...result.body };
          if (Object.prototype.hasOwnProperty.call(section, 'identity_rows')) {
            packed.identity_rows = section.identity_rows;
          }
          if (section.identity) packed.identity = section.identity;
          res.type(result.contentType);
          res.set('Cache-Control', 'private, no-store');
          res.vary('X-XFuel-Session');
          res.vary('X-XFuel-Book-Proof');
          return res.json(await attachBookSideFields(req.params.agent_id, packed));
        }
      }
      res.type(result.contentType);
      if (result.filename) {
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
      }
      if (typeof result.body === 'object') {
        return res.json(await attachBookSideFields(req.params.agent_id, result.body));
      }
      return res.send(result.body);
    } catch (err) {
      const failed = sendAcceptanceAttachFailure(res, err);
      if (failed) return failed;
      return sendPublicInternal(res, err, 'book export get error', 'book_export_failed', req);
    }
  });

  app.post('/v1/agents/:agent_id/book/export', async (req, res) => {
    try {
      if (identityRowsEnabled(process.env) && (queryIncludesIdentity(req) || bodyIncludesIdentity(req))) {
        return sendIdentityFixed(res, 400, IDENTITY_EXPORT_POST_REFUSED);
      }
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const session = claim.session || body.session;
      const proof = claim.proof || body.proof;
      if (!session && !proof) {
        return sendBookPossessionRequired(req, res, BOOK_POSSESSION_REQUIRED_BODY);
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      if (lineageRowsEnabled(process.env) && requestWantsLineageExport(req)) {
        return sendLineageFixed(res, 400, LINEAGE_EXPORT_POST_REFUSED);
      }

      const format = body.format || req.query.format || 'csv';
      const limit = body.limit ?? req.query.limit;
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const result = await exportAgentBook(id, {
        session,
        proof,
        limit,
        format,
        from: body.from ?? req.query.from,
        to: body.to ?? req.query.to,
        evidence: body.evidence ?? req.query.evidence,
        intent_id: body.intent_id ?? req.query.intent_id,
      }, {
        ledger: usageSettled,
        verify: verifyBook,
        registry: agentRegistry,
        policyStore: bookPolicy,
        baseUrl,
      });
      if (result.status !== 200) {
        return res.status(result.status).end();
      }
      res.type(result.contentType);
      if (result.filename) {
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
      }
      if (typeof result.body === 'object') {
        return res.json(await attachBookSideFields(req.params.agent_id, result.body));
      }
      return res.send(result.body);
    } catch (err) {
      const failed = sendAcceptanceAttachFailure(res, err);
      if (failed) return failed;
      return sendPublicInternal(res, err, 'book export post error', 'book_export_failed', req);
    }
  });

  function voucherFlagOff(req, res, next) {
    if (!voucherChannelEvidenceEnabled(process.env)) return next('route');
    return privateNoStore()(req, res, next);
  }

  function closureFlagOff(req, res, next) {
    if (!unsettledClosureEnabled(process.env)) return next('route');
    return privateNoStore()(req, res, next);
  }

  app.post('/v1/agents/:agent_id/book/vouchers', voucherFlagOff, async (req, res) => {
    try {
      if (!voucherChannelEvidenceEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateBookWrite(req, res);
      if (!gated) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const normalized = normalizeVoucherCommitment(body);
      if (!normalized.ok) {
        return res.status(normalized.status).json(voucherErrorBody(normalized.error));
      }
      const existing = readVoucherEvidenceRows(gated.id, bookSideStoreOpts());
      const charged = normalized.charged_cumulative_amount;
      const decision = decideVoucherClaimAppend(existing, normalized, {
        charged_cumulative_amount: charged,
      });
      if (!decision.ok) {
        return res.status(decision.status).json(voucherErrorBody(decision.error));
      }
      if (decision.idempotent) {
        return res.status(200).json({
          ok: true,
          idempotent: true,
          voucher_pending_total: projectVoucherBookFields(existing).voucher_pending_total,
        });
      }
      const row = buildVoucherClaimRow({
        agentId: gated.id,
        normalized,
        chargedCumulativeAmount: charged,
      });
      const appended = appendVoucherEvidenceRow(gated.id, row, bookSideStoreOpts());
      if (!appended.ok) return res.status(appended.status).json({ error: appended.error });
      const after = readVoucherEvidenceRows(gated.id, bookSideStoreOpts());
      return res.status(200).json({
        ok: true,
        idempotent: false,
        voucher_pending_total: projectVoucherBookFields(after).voucher_pending_total,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST book/vouchers error', 'voucher_submit_failed', req);
    }
  });

  app.post('/v1/agents/:agent_id/book/vouchers/sweep', voucherFlagOff, async (req, res) => {
    try {
      if (!voucherChannelEvidenceEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateBookWrite(req, res);
      if (!gated) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const network = canonicalNetwork(body.network);
      if (!network) return res.status(400).json(voucherErrorBody('voucher_network_required'));
      const channelsIn = Array.isArray(body.channels) ? body.channels : [];
      const channels = [];
      for (const channel of channelsIn) {
        const channelId = canonicalChannelId(channel?.channel_id ?? channel?.channelId, network);
        const before = canonicalAmount(channel?.claimed_watermark_before ?? channel?.claimedWatermarkBefore);
        const after = canonicalAmount(channel?.claimed_watermark_after ?? channel?.claimedWatermarkAfter);
        if (!channelId || !before || !after || BigInt(after) < BigInt(before)) {
          return res.status(400).json(voucherErrorBody('channel_delta_invalid'));
        }
        channels.push({
          channel_id: channelId,
          claimed_watermark_before: before,
          claimed_watermark_after: after,
          settled_delta: (BigInt(after) - BigInt(before)).toString(),
        });
      }
      const payoutTx = canonicalPayoutTx(body.payout_tx ?? body.payoutTx ?? body.transaction, network);
      if (!payoutTx) return res.status(400).json(voucherErrorBody('payout_tx_required'));
      const existingBefore = readVoucherEvidenceRows(gated.id, bookSideStoreOpts());
      let boundRecipient = null;
      let boundAsset = null;
      for (const channel of channels) {
        const binding = recordedChannelBinding(existingBefore, network, channel.channel_id);
        if (!binding) return res.status(400).json(voucherErrorBody('channel_claim_required'));
        if (boundRecipient && boundRecipient !== binding.recipient) {
          return res.status(400).json(voucherErrorBody('recipient_mismatch'));
        }
        if (boundAsset && boundAsset !== binding.asset) {
          return res.status(400).json(voucherErrorBody('asset_mismatch'));
        }
        boundRecipient = binding.recipient;
        boundAsset = binding.asset;
      }
      const callerRecipient = body.expected_recipient ?? body.expectedRecipient ?? body.pay_to;
      if (callerRecipient != null) {
        const named = canonicalRecipient(callerRecipient, network);
        if (!named || named !== boundRecipient) {
          return res.status(400).json(voucherErrorBody('recipient_mismatch'));
        }
      }
      const check = await checkVoucherSweep({
        network,
        payout_tx: payoutTx,
        expected_recipient: boundRecipient,
        asset: boundAsset,
        channels,
      }, { reader: req.app?.locals?.voucherSweepReader });
      if (check.status !== 'pass') {
        const status = sweepHttpStatus(check);
        const error = check.status === 'could_not_check' ? 'COULD_NOT_CHECK' : (check.reason || 'sweep_failed');
        return res.status(status).json({ error, status: check.status });
      }
      const existing = readVoucherEvidenceRows(gated.id, bookSideStoreOpts());
      const pending = [];
      let appendedAny = false;
      for (const channel of check.channels || channels) {
        const candidate = buildChannelSweepRow({
          agentId: gated.id,
          network,
          channelId: channel.channel_id,
          payoutTx,
          settledDelta: channel.settled_delta,
          claimedWatermarkBefore: channel.claimed_watermark_before,
          claimedWatermarkAfter: channel.claimed_watermark_after,
        });
        const decision = decideSweepAppend(existing, candidate);
        if (!decision.ok) {
          return res.status(decision.status).json(voucherErrorBody(decision.error));
        }
        if (decision.idempotent) continue;
        if (candidate.claimed_watermark_before !== lastSweptWatermark(existing, network, candidate.channel_id)) {
          return res.status(400).json(voucherErrorBody('channel_delta_invalid'));
        }
        pending.push(candidate);
        existing.push(candidate);
        appendedAny = true;
      }
      if (pending.length > 0) {
        const appended = appendVoucherEvidenceRows(gated.id, pending, bookSideStoreOpts());
        if (!appended.ok) return res.status(appended.status).json({ error: appended.error });
      }
      const afterRows = readVoucherEvidenceRows(gated.id, bookSideStoreOpts());
      return res.status(200).json({
        ok: true,
        idempotent: !appendedAny,
        voucher_pending_total: projectVoucherBookFields(afterRows).voucher_pending_total,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST book/vouchers/sweep error', 'voucher_sweep_failed', req);
    }
  });

  function mppFlagOff(req, res, next) {
    if (!mppAdapterEnabled(process.env)) return next('route');
    return privateNoStore()(req, res, next);
  }

  // Tempo tx_hash or Stripe psp_reference evidence. No stamp, no settlement,
  // no signature, and no call to Stripe. An oversized body is a 413 from the
  // global parser before this route runs.
  app.post('/v1/agents/:agent_id/book/mpp', mppFlagOff, async (req, res) => {
    try {
      const gated = gateBookWrite(req, res);
      if (!gated) return;
      const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : '';
      const written = requestBodyHasDuplicateKeys(rawBody)
        ? mppDuplicateNames()
        : await submitMppEvidence(gated.id, req.body, bookSideStoreOpts(), req.app?.locals?.mppTempoRpc);
      return res.status(written.status).json(written.body);
    } catch (err) {
      // The error text can quote input, so only its class reaches the log.
      logger.error({ code: err?.code || err?.name || 'error', reqId: req.id }, 'POST book/mpp error');
      return res.status(500).json({ error: 'internal', code: 'mpp_submit_failed' });
    }
  });

  app.post('/v1/agents/:agent_id/book/unsettled-closure', closureFlagOff, async (req, res) => {
    try {
      if (!unsettledClosureEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateBookWrite(req, res);
      if (!gated) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (typeof body.close_method !== 'string' || body.close_method.trim() === '') {
        return res.status(400).json({ error: 'close_method_required' });
      }
      const evaluated = evaluateUnsettledClosure(body);
      const closureId = typeof body.closure_id === 'string' && body.closure_id.trim() !== ''
        ? body.closure_id.trim()
        : crypto.randomBytes(16).toString('hex');
      const row = {
        schema: UNSETTLED_CLOSURE_SCHEMA,
        closure_id: closureId,
        agent_id: gated.id,
        close_method: evaluated.close_method,
        state: evaluated.state,
        closed: evaluated.closed,
        expiry_applies: evaluated.expiry_applies,
        boundary: evaluated.boundary || {
          field: 'unchecked',
          comparison: String(evaluated.reason || 'could_not_be_checked'),
          value: '0',
        },
        reason: body.supersedes ? (body.reason || evaluated.reason) : evaluated.reason,
        consuming_evidence: evaluated.consuming_evidence,
        authorization: body.authorization,
        signed_domain: body.signed_domain || body.domain,
        read_domain: body.read_domain,
        nonce_bit: body.nonce_bit,
        attempt_ref: body.attempt_ref || body.attempt_id || null,
        receipt_ref: body.receipt_ref || null,
        recorded_at: new Date().toISOString(),
      };
      if (evaluated.nonce_account_value !== undefined) {
        row.nonce_account_value = evaluated.nonce_account_value;
      }
      if (typeof body.supersedes === 'string' && body.supersedes.trim() !== '') {
        row.supersedes = body.supersedes.trim();
        if (typeof row.reason !== 'string' || row.reason.trim() === '') {
          return res.status(400).json({ error: 'correction_reason_required' });
        }
      }
      const appended = appendUnsettledClosureRow(row, bookSideStoreOpts());
      if (!appended.ok) {
        return res.status(appended.status).json({
          error: appended.error,
          ...(appended.errors ? { errors: appended.errors } : {}),
        });
      }
      return res.status(200).json({
        ok: true,
        idempotent: appended.idempotent === true,
        row: projectUnsettledBookFields([appended.row || row]).unsettled_rows[0],
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST book/unsettled-closure error', 'unsettled_closure_failed', req);
    }
  });

  function acceptanceFlagOff(req, res, next) {
    if (!buyerAcceptanceEnabled(process.env)) return next('route');
    return privateNoStore()(req, res, next);
  }

  function acceptanceStoreOpts(req) {
    return {
      ...bookSideStoreOpts(),
      reader: req.app?.locals?.buyerAcceptanceChainReader,
    };
  }

  function gateAcceptanceWrite(req, res) {
    if (!canonicalAcceptanceAgentId(String(req.params.agent_id))) {
      res.status(400).json({ error: 'invalid_agent_id' });
      return null;
    }
    return gateBookWrite(req, res);
  }

  async function sendAcceptanceWrite(req, res, writer, failCode) {
    try {
      if (!buyerAcceptanceEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateAcceptanceWrite(req, res);
      if (!gated) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const written = await writer(gated.id, body, acceptanceStoreOpts(req));
      if (!written.ok) {
        return res.status(acceptanceFailureStatus(written)).json(publicErrorBody(written.error));
      }
      return res.status(200).json({
        ok: true,
        idempotent: written.idempotent === true,
        row: written.row,
      });
    } catch (err) {
      return sendPublicInternal(res, err, `POST book/acceptance error`, failCode, req);
    }
  }

  app.post('/v1/agents/:agent_id/book/acceptance', acceptanceFlagOff, (req, res) => (
    sendAcceptanceWrite(req, res, writeAcceptance, 'buyer_acceptance_failed')
  ));
  app.post('/v1/agents/:agent_id/book/acceptance/dispute', acceptanceFlagOff, (req, res) => (
    sendAcceptanceWrite(req, res, writeDispute, 'buyer_dispute_failed')
  ));
  function acceptanceOpsToken(env = process.env) {
    const raw = env.OPS_ADMIN_TOKEN;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  }

  function extractAcceptanceOpsToken(req) {
    const auth = req.headers?.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return '';
    return auth.slice(7).trim();
  }

  function gateAcceptanceIssuerWrite(req, res) {
    if (!canonicalAcceptanceAgentId(String(req.params.agent_id))) {
      res.status(400).json({ error: 'invalid_agent_id' });
      return null;
    }
    const expected = acceptanceOpsToken(process.env);
    const got = extractAcceptanceOpsToken(req);
    if (!expected || !got) {
      res.status(401).json({ error: 'unauthorized' });
      return null;
    }
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(403).json({ error: 'forbidden' });
      return null;
    }
    return { id: Number(req.params.agent_id) };
  }

  async function sendAcceptanceIssuerWrite(req, res, writer, failCode) {
    try {
      if (!buyerAcceptanceEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateAcceptanceIssuerWrite(req, res);
      if (!gated) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const written = await writer(gated.id, body, acceptanceStoreOpts(req));
      if (!written.ok) {
        return res.status(acceptanceFailureStatus(written)).json(publicErrorBody(written.error));
      }
      return res.status(200).json({
        ok: true,
        idempotent: written.idempotent === true,
        row: written.row,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'POST book/acceptance issuer error', failCode, req);
    }
  }

  app.post('/v1/agents/:agent_id/book/acceptance/resolution', acceptanceFlagOff, (req, res) => (
    sendAcceptanceIssuerWrite(req, res, writeResolution, 'buyer_resolution_failed')
  ));
  app.post('/v1/agents/:agent_id/book/acceptance/reversal', acceptanceFlagOff, (req, res) => (
    sendAcceptanceIssuerWrite(req, res, writeReversal, 'buyer_reversal_failed')
  ));

  app.get('/v1/agents/:agent_id/book/acceptance', acceptanceFlagOff, async (req, res) => {
    try {
      if (!buyerAcceptanceEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateAcceptanceWrite(req, res);
      if (!gated) return;
      const view = await readAcceptanceView(gated.id, acceptanceStoreOpts(req));
      if (!view.ok) {
        return res.status(view.status).json(publicErrorBody(view.error));
      }
      return res.status(200).json({
        acceptance_summary: view.acceptance_summary,
        acceptance_rows: view.acceptance_rows,
        finalized_block: view.finalized_block,
      });
    } catch (err) {
      return sendPublicInternal(res, err, 'GET book/acceptance error', 'buyer_acceptance_read_failed', req);
    }
  });

  function acceptancePacketFlagOff(req, res, next) {
    if (!acceptancePacketEnabled(process.env)) return next('route');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Content-Type-Options', 'nosniff');
    return privateNoStore({ vary: ['Authorization', 'Cookie'] })(req, res, next);
  }

  function storedReceiptJws(taskId, ledgerRow) {
    const snap = ledgerRow?.receipt_snapshot;
    const fromSnap = snap?.issuer_signature?.jws || snap?.issuerSignature?.jws || null;
    if (typeof fromSnap === 'string' && fromSnap) return fromSnap;
    try {
      const task = _findTask(getAIListener(), taskId);
      const fromTask = task?.issuerSignature?.jws || task?.issuer_signature?.jws || null;
      if (typeof fromTask === 'string' && fromTask) return fromTask;
    } catch {
      return null;
    }
    return null;
  }

  function ownedLedgerRows(agentId) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) return [];
    return (usageSettled.entries || []).filter((row) => Number(row?.agent_id) === id);
  }

  function findOwnedPacketReceipt(agentId, target) {
    if (target.receipt_id) {
      const row = usageSettled.findByTask(target.receipt_id);
      if (!row || Number(row.agent_id) !== Number(agentId)) {
        return { ok: false, status: 404, error: 'not_found' };
      }
      const jws = storedReceiptJws(row.task_id, row);
      if (!jws) return { ok: false, status: 503, error: 'unavailable' };
      return { ok: true, receipt_jws: jws, payment_ref: row.payment_ref || null };
    }
    let missingJws = false;
    for (const row of ownedLedgerRows(agentId)) {
      const jws = storedReceiptJws(row.task_id, row);
      if (!jws) {
        missingJws = true;
        continue;
      }
      if (receiptRefFromJws(jws) === target.receipt_ref) {
        return { ok: true, receipt_jws: jws, payment_ref: row.payment_ref || null };
      }
    }
    if (missingJws) return { ok: false, status: 503, error: 'unavailable' };
    return { ok: false, status: 404, error: 'not_found' };
  }

  app.get('/v1/agents/:agent_id/book/acceptance/packet', acceptancePacketFlagOff, async (req, res) => {
    try {
      if (!acceptancePacketEnabled(process.env)) {
        return res.status(404).json({ error: 'not_found' });
      }
      const gated = gateAcceptanceWrite(req, res);
      if (!gated) return;
      const target = parsePacketReceiptTarget(req.query);
      if (!target.ok) {
        return res.status(target.status).json(publicErrorBody(target.error));
      }
      const owned = findOwnedPacketReceipt(gated.id, target);
      if (!owned.ok) {
        return res.status(owned.status).json(publicErrorBody(owned.error));
      }
      const built = await buildAcceptanceEvidencePacket(gated.id, owned, acceptanceStoreOpts(req));
      if (!built.ok) {
        const status = Number(built.status);
        const safe = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503;
        return res.status(safe).json(publicErrorBody(built.error || 'unavailable'));
      }
      return res.status(200).json(built.packet);
    } catch (err) {
      return sendPublicInternal(res, err, 'GET book/acceptance/packet error', 'acceptance_packet_read_failed', req);
    }
  });

  // POST /v1/agents/:agent_id/book/lineage/link — possession-gated signed edge
  // Flag off must look like an unmatched route, so private cache headers wait
  // until the flag is on.
  function lineageLinkPrivateNoStore(req, res, next) {
    if (!lineageRowsEnabled(process.env)) return next();
    return privateNoStore({
      vary: ['X-XFuel-Parent-Session', 'X-XFuel-Parent-Book-Proof'],
    })(req, res, next);
  }
  app.post('/v1/agents/:agent_id/book/lineage/link', lineageLinkPrivateNoStore, async (req, res) => {
    try {
      if (!lineageRowsEnabled(process.env)) {
        res.set('Cache-Control', 'private, no-store');
        return res.status(404).json(UNMATCHED_NOT_FOUND);
      }
      const claim = headerPossession(req);
      if (!claim.session && !claim.proof) {
        return sendBookPossessionRequired(req, res, BOOK_POSSESSION_REQUIRED_BODY);
      }
      const idNum = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: idNum, window: 50, session: claim.session, proof: claim.proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }
      if (canonicalLineageAgentId(req.params.agent_id) == null) {
        return sendLineageFixed(res, 400, INVALID_AGENT_ID_BODY);
      }
      const rawBody = req.rawBody != null ? req.rawBody.toString('utf8') : '';
      if (rawBody && requestBodyHasDuplicateKeys(rawBody)) {
        return sendLineageFixed(res, 400, INVALID_LINEAGE_REQUEST);
      }
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const childTaskId = typeof body.child_task_id === 'string' ? body.child_task_id : '';
      const childEntry = usageSettled.findByTask(childTaskId);
      if (!childEntry || Number(childEntry.agent_id) !== Number(req.params.agent_id)) {
        return sendLineageFixed(res, 403, BOOK_OWNERSHIP_REQUIRED);
      }
      if (bodyHasCredentialKeys(body)) {
        return sendLineageFixed(res, 400, INVALID_LINEAGE_REQUEST);
      }
      const parentClaim = parentHeaderPossession(req);
      const parentHeadersPresent = !!(parentClaim.session || parentClaim.proof);
      const shape = classifyLinkBody(body, req.params.agent_id, parentHeadersPresent);
      if (!shape.ok) {
        return sendLineageFixed(res, 400, INVALID_LINEAGE_REQUEST);
      }
      if (shape.form === 'same_book') {
        const parentEntry = usageSettled.findByTask(String(body.parent_task_id));
        if (!parentEntry || Number(parentEntry.agent_id) !== Number(req.params.agent_id)) {
          return sendLineageFixed(res, 403, BOOK_OWNERSHIP_REQUIRED);
        }
      }
      if (shape.form === 'dual_possession') {
        if (!parentClaim.session && !parentClaim.proof) {
          return res.status(403).end();
        }
        const parentAgentRaw = String(body.parent_agent_id);
        const parentChecked = verifyBook({
          agentId: Number(parentAgentRaw),
          window: 50,
          session: parentClaim.session,
          proof: parentClaim.proof,
        });
        if (!parentChecked || parentChecked.checked !== true || parentChecked.valid !== true) {
          return res.status(403).end();
        }
        const parentEntry = usageSettled.findByTask(String(body.parent_task_id));
        if (!parentEntry || Number(parentEntry.agent_id) !== Number(parentAgentRaw)) {
          return sendLineageFixed(res, 403, BOOK_OWNERSHIP_REQUIRED);
        }
      }
      const linked = await linkLineageEdge({
        agentId: req.params.agent_id,
        childTaskId,
        relation: body.relation,
        form: shape.form,
        parentTaskId: body.parent_task_id,
        parentAgentId: body.parent_agent_id,
        parentReceiptHash: body.parent_receipt_hash,
        ledger: usageSettled,
        receiptDeps: lineageReceiptDeps(req),
        opts: lineageSidecarOpts(),
      });
      if (!linked.ok) {
        if (linked.body) return sendLineageFixed(res, linked.status, linked.body);
        if (linked.error === 'sidecar_corrupt') return sendLineageFixed(res, 500, SIDECAR_CORRUPT_BODY);
        if (linked.status === 403) return sendLineageFixed(res, 403, BOOK_OWNERSHIP_REQUIRED);
        return sendLineageFixed(res, linked.status || 500, { error: linked.error || 'sidecar_unavailable' });
      }
      return sendLineageFixed(res, linked.status, linked.row);
    } catch (err) {
      return sendPublicInternal(res, err, 'book lineage link error', 'book_lineage_link_failed', req);
    }
  });

  // GET /v1/agents/:agent_id/book/gaps — monotonic seq gap check
  app.get('/v1/agents/:agent_id/book/gaps', privateNoStore(), (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) return res.status(401).end();
      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }
      if (!usageSettled || typeof usageSettled.seqReport !== 'function') {
        return res.status(200).json({
          schema: 'chit402.book_seq_report.v1',
          book_id: id,
          gapless: false,
          gaps: [],
          next_seq: null,
          count: null,
          max_seq: null,
          empty_reason: 'empty_by_drain',
          supersession: {
            schema: 'chit402.supersession.v1',
            status: 'none',
            authoritative: null,
            forks: [],
            signed: false,
          },
        });
      }
      return res.json(usageSettled.seqReport(id));
    } catch (err) {
      return sendPublicInternal(res, err, 'book gaps error', 'book_gaps_failed', req);
    }
  });

  // POST /v1/agents/:agent_id/book/assign — Create an assignment (grant read/collect of slice)
  // Possession-gated. Does not leak public agent list.
  app.post('/v1/agents/:agent_id/book/assign', (req, res) => {
    try {
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);

      if (isDemo) {
        return res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot create assignments' });
      }

      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const result = bookAssignments.create(id, {
        grant_type: body.grant_type || GRANT_TYPES.READ,
        grantee: body.grantee || null,
        slice: body.slice || {},
        expires_at: body.expires_at || null,
      });
      if (!result.ok) {
        return res.status(400).json({ error: 'assign_error', message: result.reason });
      }
      return res.status(201).json(result.assignment);
    } catch (err) {
      return sendPublicInternal(res, err, 'book assign error', 'book_assign_failed', req);
    }
  });

  // GET /v1/agents/:agent_id/book/assign — List assignments for agent (possession-gated)
  app.get('/v1/agents/:agent_id/book/assign', privateNoStore(), (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const assignments = bookAssignments.listByAgent(id);
      return res.json({ agent_id: id, assignments });
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'book assign list error');
      return res.status(403).end();
    }
  });

  // DELETE /v1/agents/:agent_id/book/assign/:assignment_id — Revoke assignment
  app.delete('/v1/agents/:agent_id/book/assign/:assignment_id', (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const result = bookAssignments.revoke(id, req.params.assignment_id);
      if (!result.ok) {
        return res.status(404).json({ error: 'not_found', message: result.reason });
      }
      return res.json(result.assignment);
    } catch (err) {
      return sendPublicInternal(res, err, 'book assign revoke error', 'book_assign_revoke_failed', req);
    }
  });

  // GET /v1/book/slice — Read a slice by assignment token (no possession needed)
  // Token IS the access credential. Does not leak agent list.
  app.get('/v1/book/slice', privateNoStore({ vary: ['X-XFuel-Assign-Token'] }), (req, res) => {
    try {
      const token = req.query.token || req.headers['x-xfuel-assign-token'] || null;
      if (!token) {
        return res.status(401).json({ error: 'unauthorized', message: 'Assignment token required' });
      }

      const result = readSliceByToken(token, {
        assignments: bookAssignments,
        ledger: usageSettled,
      });
      if (result.body == null) {
        return res.status(result.status).end();
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'book slice error');
      return res.status(403).end();
    }
  });

  // POST /v1/agents/:agent_id/book/dispute — File a dispute (possession-gated)
  // Claim types: output_missing, wrong_model, double_charge
  // Outcome: refund, partial, or stand
  app.post('/v1/agents/:agent_id/book/dispute', async (req, res) => {
    try {
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);

      if (isDemo) {
        return res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot file disputes' });
      }

      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const result = await fileAndAdjudicate({
        agent_id: id,
        task_id: body.task_id,
        claim_type: body.claim_type,
        evidence: body.evidence || {},
      }, {
        disputes: bookDisputes,
        ledger: usageSettled,
        loadReceipt: loadReceiptJson,
        verifyReceipt: verifyStoredReceipt,
      });

      if (!result.ok) {
        return res.status(400).json({ error: 'dispute_error', message: result.reason, existing: result.existing });
      }
      return res.status(201).json(result);
    } catch (err) {
      return sendPublicInternal(res, err, 'book dispute error', 'book_dispute_failed', req);
    }
  });

  // GET /v1/agents/:agent_id/book/dispute — List disputes for agent (possession-gated)
  app.get('/v1/agents/:agent_id/book/dispute', privateNoStore(), (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const disputes = bookDisputes.listByAgent(id);
      return res.json({ agent_id: id, disputes });
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'book dispute list error');
      return res.status(403).end();
    }
  });

  // POST /v1/agents/:agent_id/book/escrow — Ledger escrow helper (possession-gated)
  // Actions: open | release | clawback | status. Hold = collected x402 on book.
  app.post('/v1/agents/:agent_id/book/escrow', async (req, res) => {
    try {
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);

      if (isDemo) {
        return res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot use escrow helper' });
      }

      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const result = await handleEscrowAction({
        action: body.action,
        agent_id: id,
        escrow_id: body.escrow_id,
        task_id: body.task_id,
        amount: body.amount,
        expires_at: body.expires_at,
        required: body.required,
        claim_type: body.claim_type,
        evidence: body.evidence || {},
      }, {
        store: bookEscrows,
        ledger: usageSettled,
        disputes: bookDisputes,
        loadReceipt: loadReceiptJson,
        verifyReceipt: verifyStoredReceipt,
        baseUrl: baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts),
      });

      if (!result.ok) {
        const status = result.reason?.includes('not found') ? 404 : 400;
        return res.status(status).json({
          error: result.code === SETTLEMENT_PROOF_NOT_OFFERED ? SETTLEMENT_PROOF_NOT_OFFERED : 'escrow_error',
          message: result.reason,
          existing: result.existing,
          checks: result.checks,
          escrow: result.escrow,
          disclaimer: result.disclaimer,
        });
      }
      return res.status(body.action === 'open' ? 201 : 200).json(result);
    } catch (err) {
      return sendPublicInternal(res, err, 'book escrow error', 'book_escrow_failed', req);
    }
  });

  // GET /v1/agents/:agent_id/book/a2a-escrow — List A2A jobs (possession-gated)
  app.get('/v1/agents/:agent_id/book/a2a-escrow', privateNoStore(), (req, res) => {
    try {
      const claim = claimFromRequest(req);
      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const jobs = bookA2aJobs.listByPrincipal(id);
      return res.json({ agent_id: id, jobs });
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'book a2a-escrow list error');
      return res.status(403).end();
    }
  });

  // POST /v1/agents/:agent_id/book/a2a-escrow — A2A escrow + machine dispute v1
  app.post('/v1/agents/:agent_id/book/a2a-escrow', async (req, res) => {
    try {
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);

      if (isDemo) {
        return res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot use A2A escrow' });
      }

      const session = claim.session;
      const proof = claim.proof;
      if (!session && !proof) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      const recordBookRow = async (row) => await usageSettled.recordA2aEscrowEvent({
        agentId: row.agentId,
        jobId: row.jobId,
        phase: row.phase,
        job: row.job,
        verifyUrl: row.verifyUrl || null,
        meterUnits: row.meterUnits || null,
        challengeIndex: row.challengeIndex ?? null,
      });

      const result = await handleA2aJobAction({
        action: body.action,
        agent_id: id,
        job_id: body.job_id,
        job_spec_hash: body.job_spec_hash,
        amount: body.amount,
        parties: body.parties,
        task_id: body.task_id,
        expires_at: body.expires_at,
        fulfillment_receipt_id: body.fulfillment_receipt_id,
        fulfillment_task_id: body.fulfillment_task_id,
        output_commitment: body.output_commitment,
        output_hash: body.output_hash,
        claim_type: body.claim_type,
        evidence: body.evidence || {},
      }, {
        jobs: bookA2aJobs,
        escrows: bookEscrows,
        disputes: bookDisputes,
        ledger: usageSettled,
        recordBookRow,
        loadReceipt: loadReceiptJson,
        verifyReceipt: verifyStoredReceipt,
        baseUrl,
      });

      if (!result.ok) {
        const status = result.reason?.includes('not found') ? 404 : 400;
        return res.status(status).json({
          error: result.code === SETTLEMENT_PROOF_NOT_OFFERED ? SETTLEMENT_PROOF_NOT_OFFERED : 'a2a_escrow_error',
          message: result.reason,
          existing: result.existing,
          checks: result.checks,
          job: result.job,
          disclaimer: result.disclaimer,
        });
      }
      const created = body.action === 'open' || body.action === 'fund';
      return res.status(created ? 201 : 200).json(result);
    } catch (err) {
      return sendPublicInternal(res, err, 'book a2a-escrow error', 'book_a2a_escrow_failed', req);
    }
  });

  // POST /v1/agents/:agent_id/book/rotate — Rotate session (possession sanity)
  // Old session becomes invalid. Book (entries) stays — tied to agent_id not session.
  app.post('/v1/agents/:agent_id/book/rotate', (req, res) => {
    try {
      const body = req.body || {};
      const claim = claimFromRequest(req);
      const apiKey = req.headers['x-api-key'] || null;
      const isDemo = isDemoKey(apiKey);

      if (isDemo) {
        return res.status(403).json({ error: 'demo_rejected', message: 'Demo keys cannot rotate sessions' });
      }

      const session = claim.session;
      if (!session) {
        return res.status(401).end();
      }

      const id = Number(req.params.agent_id);
      const checked = verifyBook({ agentId: id, window: 50, session, proof: null });
      if (!checked || checked.checked !== true || checked.valid !== true) {
        return res.status(403).end();
      }

      const result = agentRegistry.rotateSession(id, session);
      if (!result.ok) {
        return res.status(400).json({ error: 'rotate_error', message: result.reason });
      }
      return res.json({ agent_id: id, session: result.session, rotated_at: new Date().toISOString() });
    } catch (err) {
      return sendPublicInternal(res, err, 'book rotate error', 'book_rotate_failed', req);
    }
  });

  function sendBookWebhook(req, res) {
    try {
      const claim = claimFromRequest(req);
      const result = manageBookWebhook(req.params.agent_id, req.method, claim, req.body || {}, {
        verify: verifyBook,
        registry: getBookWebhookRegistry(),
      });
      if (result.body == null) {
        return res.status(result.status).end();
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      return sendPublicInternal(res, err, 'book webhook error', 'book_webhook_failed', req);
    }
  }

  // PUT|POST|GET|DELETE /v1/agents/:agent_id/book/webhook — treasury desk push (possession-gated)
  app.put('/v1/agents/:agent_id/book/webhook', sendBookWebhook);
  app.post('/v1/agents/:agent_id/book/webhook', sendBookWebhook);
  app.get('/v1/agents/:agent_id/book/webhook', privateNoStore(), sendBookWebhook);
  app.delete('/v1/agents/:agent_id/book/webhook', sendBookWebhook);

  registerOpenAIRoutes(app, {
    rateLimit, authenticate, isAuthorised, ledger: usageSettled, registry: agentRegistry,
    sessionStore,
    bookPolicy,
    spendHolds,
  });

  if (spendHoldService) {
    app.use('/v1/spend', (req, res) => {
      spendHoldService.handle(req, res).catch((err) => {
        logger.error({ err: err.message }, 'spend-hold api');
        if (!res.headersSent) {
          res.status(500).json({ error: { code: 'internal', message: 'spend hold failed' } });
        }
      });
    });
  }

  registerBoardRoutes(app, {
    posts: boardPosts,
    ledger: usageSettled,
    registry: agentRegistry,
    verify: verifyBook,
    isDemoKey,
    x402Enabled: !!config.x402?.enabled,
    runX402Handshake,
    setPaymentHeaders: setX402PaymentResponseHeaders,
    baseUrlFor: (req) => baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts),
    peekStampWaiver,
    commitStampWaiver,
  });

  async function loadFullReceipt(rawId) {
    const baseUrl = config.service.publicBaseUrl || '';
    const taskId = normalizeTaskIdForLookup(String(rawId || ''));
    const ledgerRow = usageSettled.findByTask(taskId) || usageSettled.findByTask(rawId);
    const openRouterReceipt = findOpenRouterPublicReceipt(taskId, { baseUrl, ledgerRow })
      || findOpenRouterPublicReceipt(rawId, { baseUrl, ledgerRow });
    const foreignReceipt = !openRouterReceipt && ledgerRow?.receipt_snapshot && ledgerRow.source !== 'openrouter_broadcast'
      ? buildPublicForeignIngestReceipt(ledgerRow.receipt_snapshot, { baseUrl })
      : null;
    if (openRouterReceipt || foreignReceipt) {
      return { receipt: openRouterReceipt || foreignReceipt, ledgerRow, taskId };
    }
    let task = null;
    try { task = _findTask(getAIListener(), rawId) || _findTask(getAIListener(), taskId); } catch { task = null; }
    if (!task) {
      const spend = spendHoldService?.lookup?.(taskId) || spendHoldService?.lookup?.(rawId);
      if (spend) return { receipt: spend, ledgerRow, taskId };
      return null;
    }
    const receipt = await buildReceipt(task, {
      baseUrl,
      signingSecret: config.receipts?.signingSecret,
      coSignerSecret: config.receipts?.coSignerSecret,
      viPolicy: config.verifiedInference,
      agentId: ledgerRow?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
      persistSignature: true,
      readOnly: true,
    });
    return { receipt, ledgerRow, taskId };
  }

  async function listOwnedReceipts() {
    const rows = [];
    let tasks = [];
    try {
      const store = getAIListener().activeTasks;
      tasks = typeof store.values === 'function' ? [...store.values()] : [];
    } catch { tasks = []; }
    for (const task of tasks) {
      if (!task?.taskId) continue;
      const loaded = await loadFullReceipt(task.taskId);
      if (loaded) rows.push(loaded);
    }
    return rows;
  }

  const ownerView = createOwnerView({
    store: ownerStore,
    saltStore,
    registry: agentRegistry,
    agentKeys: agentOwnerKeys,
    loadReceipt: loadFullReceipt,
    // Read only. Present only with RECEIPT_PAYER_BINDING_EIP712=true.
    payerBinding: payerBindingOn ? (taskId, receiptJws) => payerBindingView(payerBindingStore, taskId, receiptJws) : null,
    listReceipts: listOwnedReceipts,
    houseMetrics: collectHouseMetrics,
    houseAgentId: process.env.HOUSE_AGENT_ID || null,
    housePayers: process.env.HOUSE_PAYER_WALLETS || '',
    nonceTtlMs: process.env.OWNER_VIEW_NONCE_TTL_MS,
    sessionTtlMs: process.env.OWNER_VIEW_SESSION_TTL_MS,
    challengeMax: process.env.OWNER_VIEW_CHALLENGE_MAX,
    fetchMax: process.env.OWNER_VIEW_FETCH_MAX,
    notFoundBudgetMs: process.env.OWNER_VIEW_NOT_FOUND_BUDGET_MS,
    audiences: resolveOwnerAudiences(process.env),
  });
  ownerView.mount(app);

  registerBoardJobRoutes(app, {
    jobs: boardJobs,
    posts: boardPosts,
    ledger: usageSettled,
    registry: agentRegistry,
    verify: verifyBook,
    isDemoKey,
    x402Enabled: !!config.x402?.enabled,
    runX402Handshake,
    setPaymentHeaders: setX402PaymentResponseHeaders,
    baseUrlFor: (req) => baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts),
    peekStampWaiver,
    commitStampWaiver,
    chitPayTo: () => config.x402?.payTo || null,
    signingSecret: config.receipts?.signingSecret,
    persistTask: (task) => {
      try {
        const listener = getAIListener();
        if (listener?.activeTasks && typeof listener.activeTasks.set === 'function') {
          listener.activeTasks.set(task.taskId, task);
        }
      } catch {
        // Listener is not up in some tests. The receipt is still returned on the job.
      }
    },
    async gateAgentRecord(req, res) {
      const started = Date.now();
      const id = Number(req.params.agent_id);
      const identity = Number.isInteger(id) && id > 0 ? agentRegistry.get(id) : null;
      const session = ownerView.sessionFromReq(req);
      const owns = !!(identity && session?.kind === 'agent' && Number(session.agentId) === id);
      if (!owns) return await sendGenericNotFound(res, started, 12);
      const result = getAgentRecord(id, {}, {
        registry: agentRegistry,
        jobs: boardJobs,
        ledger: usageSettled,
        houseAgentIds: houseAgentIdsFromEnv(),
        actor: { agent_id: id },
      });
      if (!result?.ok) return await sendGenericNotFound(res, started, 12);
      res.removeHeader('Access-Control-Allow-Origin');
      res.removeHeader('Access-Control-Allow-Credentials');
      res.set('Cache-Control', 'private, no-store');
      res.set('Vary', 'Authorization');
      return res.status(200).json(result.body);
    },
  });

  mountReceiptCheck(app, {
    windowMs: Number(process.env.RECEIPT_CHECK_WINDOW_MS) || undefined,
    maxHits: Number(process.env.RECEIPT_CHECK_MAX) || undefined,
    maxBytes: Number(process.env.RECEIPT_CHECK_MAX_BYTES) || undefined,
    stats: openCheckStats(ownerStore.path),
  });

  registerOpenRouterBroadcast(app, {
    ledger: usageSettled,
    registry: agentRegistry,
    signingSecret: config.receipts?.signingSecret,
    coSignerSecret: config.receipts?.coSignerSecret,
    publicBaseUrl: config.service.publicBaseUrl,
    publicHosts: config.service.publicHosts,
  });

  registerSidecarRows(app, {
    verifyBook,
    claimFromRequest,
    isDemoKey,
    ledgerDir: usageSettled.dir || agentsDir || null,
    signingSecret: config.receipts?.signingSecret,
    coSignerSecret: config.receipts?.coSignerSecret,
    publicBaseUrl: config.service.publicBaseUrl,
    publicHosts: config.service.publicHosts,
  });

  app.use(bookPostOnlyMethodGuard);

  async function publicReceiptJsonBody(receipt, taskId, attestation) {
    const { shell } = await shellFor(receipt, taskId);
    let attestationWithheld = false;
    if (attestation && publicAttestationServeEnabled()) {
      const served = await publicAttestations.servedAttestation(shell.task_id || taskId);
      const drift = served?.jws ? attestationShellDrift(served.jws, shell) : null;
      if (drift) {
        logger.error({ taskId: shell.task_id, field: drift }, 'public attestation withheld: shell differs from signed claims');
        attestationWithheld = true;
      } else if (served) {
        shell.public_attestation = served;
      }
    }
    return withVerifierAdvisory(withPreLogNote(shell, { attestationWithheld }));
  }

  const receiptHooks = { buildReceipt };

  function looksLikeReceipt(body) {
    return !!(body && typeof body === 'object' && !Array.isArray(body)
      && (body.issuer_signature || typeof body.task_id === 'string'));
  }

  async function loadPublicReceiptJson(rawId) {
    let rawTaskId = String(rawId || '');
    if (rawTaskId.endsWith('.json')) rawTaskId = rawTaskId.slice(0, -5);
    const reqHost = 'api.chit402.com';
    const fakeReq = {
      headers: { host: reqHost },
      get(name) {
        return String(name).toLowerCase() === 'host' ? reqHost : undefined;
      },
    };
    const housePending = serveHousePending({
      receiptId: rawTaskId,
      paymentHeader: null,
    });
    if (housePending) {
      return housePending.status === 200 && looksLikeReceipt(housePending.body) ? housePending.body : null;
    }
    const solanaHold = serveSolanaHold(rawTaskId, null, null);
    if (solanaHold) {
      return solanaHold.status === 200 && looksLikeReceipt(solanaHold.body) ? solanaHold.body : null;
    }
    const baseUrl = baseUrlFromReq(fakeReq, config.service.publicBaseUrl, config.service.publicHosts);
    const taskId = normalizeTaskIdForLookup(rawTaskId);
    const ledgerRow = usageSettled.findByTask(taskId) || usageSettled.findByTask(rawTaskId);
    const openRouterReceipt = findOpenRouterPublicReceipt(taskId, { baseUrl, reqHost, ledgerRow })
      || findOpenRouterPublicReceipt(rawTaskId, { baseUrl, reqHost, ledgerRow });
    const lateSnapshot = ledgerRow?.source === 'late_issue' && ledgerRow.receipt_snapshot?.issuer_signature?.jws
      ? ledgerRow.receipt_snapshot
      : null;
    const withBookCoverage = async (receipt) => {
      if (!receipt || !ledgerRow?.agent_id) return receipt;
      try {
        const coverage = await coverageForLedger(usageSettled, ledgerRow.agent_id, {
          subjectTaskId: ledgerRow.task_id || receipt.task_id,
        });
        const supersession = typeof usageSettled.supersessionOf === 'function'
          ? usageSettled.supersessionOf(ledgerRow.task_id)
          : null;
        return {
          ...receipt,
          coverage,
          ...(supersession ? { supersession } : {}),
          ...(ledgerRow.book_chain ? { book_chain: ledgerRow.book_chain } : {}),
          ...(ledgerRow.seq != null ? { book_seq: ledgerRow.seq } : {}),
          receipt_lane: await receiptLaneForEntry(ledgerRow, { tree: getReceiptMerkleTree() }),
          ...await publicLogWitness(getReceiptMerkleTree(), ledgerRow.task_id),
        };
      } catch (err) {
        logger.warn({ err: err.message, taskId }, 'receipt coverage omitted');
        return receipt;
      }
    };

    if (openRouterReceipt) {
      return publicReceiptJsonBody(await withBookCoverage(openRouterReceipt), openRouterReceipt?.task_id || taskId, false);
    }
    if (lateSnapshot) {
      return publicReceiptJsonBody(lateSnapshot, lateSnapshot?.task_id || taskId, false);
    }
    const foreignReceipt = ledgerRow?.receipt_snapshot && ledgerRow.source !== 'openrouter_broadcast'
      ? buildPublicForeignIngestReceipt(ledgerRow.receipt_snapshot, { baseUrl, reqHost })
      : null;
    if (foreignReceipt) {
      return publicReceiptJsonBody(await withBookCoverage(foreignReceipt), foreignReceipt?.task_id || taskId, false);
    }

    let lookupId = taskId;
    const lateReceiptId = String(taskId || '').startsWith('late-') || String(rawTaskId || '').startsWith('late-');
    if (lateReceiptId) {
      const latePublic = findLatePublicReceipt(taskId) || findLatePublicReceipt(rawTaskId);
      if (latePublic) return publicReceiptJsonBody(latePublic, latePublic?.task_id || taskId, false);
      const holdPage = holdPageForReceiptId(taskId) || holdPageForReceiptId(rawTaskId);
      if (holdPage?.page === 'receipt' && holdPage.taskId) {
        const linked = findLatePublicReceipt(holdPage.taskId);
        if (linked) return publicReceiptJsonBody(linked, linked?.task_id || taskId, false);
        lookupId = holdPage.taskId;
      } else if (holdPage) {
        // Pending and refund-owed pages are not receipts. verify_receipt must
        // not run the verifier on that status JSON.
        return null;
      }
    }

    let aiListener = null;
    try {
      aiListener = getAIListener();
    } catch {
      // GET /receipt fails this lookup. Do not fall through to a spend-hold
      // receipt for the same id while the listener is unavailable.
      return null;
    }
    const task = _findTask(aiListener, rawTaskId) || (lookupId !== rawTaskId ? _findTask(aiListener, lookupId) : null);
    const getAction = receiptGetAction(task, baseUrl);
    if (getAction.kind === 'orphan' || getAction.kind === 'redirect') return null;
    if (!task) {
      const spendReceipt = spendHoldService?.lookup(taskId) || spendHoldService?.lookup(rawTaskId);
      if (spendReceipt) return publicReceiptJsonBody(spendReceipt, spendReceipt?.task_id || taskId, false);
      return null;
    }
    const receipt = await receiptHooks.buildReceipt(task, {
      baseUrl,
      signingSecret: config.receipts?.signingSecret,
      coSignerSecret: config.receipts?.coSignerSecret,
      viPolicy: config.verifiedInference,
      reqHost,
      agentId: ledgerRow?.agent_id ?? task.meta?.agentId ?? task.meta?.agent_id ?? null,
      persistSignature: receiptGetAction(task, baseUrl).persistSignature,
      readOnly: true,
    });
    return publicReceiptJsonBody(await withBookCoverage(receipt), receipt?.task_id || taskId, true);
  }

  const mcpHttp = options.mcpHttp && typeof options.mcpHttp === 'object' ? options.mcpHttp : {};
  mountMcpHttp(app, {
    RateLimiter,
    publicHosts: config.service.publicHosts,
    publicBaseUrl: config.service.publicBaseUrl,
    loadPublicReceiptJson: typeof mcpHttp.loadPublicReceiptJson === 'function'
      ? mcpHttp.loadPublicReceiptJson
      : loadPublicReceiptJson,
    checkReceiptInput: mcpHttp.checkReceiptInput,
    deadlineMs: mcpHttp.deadlineMs,
    book: {
      ledger: usageSettled,
      verify: verifyBook,
      gateBookRead,
      readAgentBook,
      exportAgentBook,
      bookReadDeps,
      exportDeps: () => ({
        ledger: usageSettled,
        verify: verifyBook,
        registry: agentRegistry,
        policyStore: bookPolicy,
        baseUrl: config.service.publicBaseUrl || 'https://api.chit402.com',
      }),
    },
  });
  if (app.locals.mcpHttp) {
    app.locals.mcpHttp.loadPublicReceiptJson = loadPublicReceiptJson;
  }

  // ── 404 fallback ────────────────────────────────────────────────────────

  app.use((_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(404).json({ error: 'not_found' });
  });

  // ── Global error handler ────────────────────────────────────────────────

  app.use((err, _req, res, _next) => {
    logger.error({ err }, 'Unhandled Express error');
    res.status(500).json({ error: 'internal', message: 'Internal server error' });
  });

  app.locals.__test = {
    usageSettled,
    agentRegistry,
    boardPosts,
    boardJobs,
    ownerView,
    saltStore,
    publicAttestations,
    publicAttestationWorker,
    payerBindingStore,
    payerBindingWorker,
    receiptHooks,
  };

  return app;
}

// ─── Internal State ──────────────────────────────────────────────────────────

let _taskNonce  = 0;
let _a2aNonce   = 0;

/** @type {Map<string, Object>} A2A message storage */
const _a2aMessages = new Map();

/**
 * Look up a task across the listener's active tasks map.
 * Supports lookup by taskId or payment ref (tx signature).
 * @param {Object}  aiListener  AIListener instance
 * @param {string}  taskId      task id to find
 * @param {string}  [paymentRef] optional payment ref (tx signature) for reverse lookup
 * @returns {Object|null}
 */
function _findTask(aiListener, taskId, paymentRef = null) {
  // Primary lookup by taskId. chit-<uuid> and xfuel-<uuid> name the same row.
  for (const key of receiptTaskIdLookupKeys(taskId)) {
    const byId = aiListener.activeTasks.get(key);
    if (byId) return byId;
  }
  // Secondary lookup by payment ref (enables Solana tx signature lookups)
  if (paymentRef && typeof aiListener.activeTasks.getByPaymentRef === 'function') {
    return aiListener.activeTasks.getByPaymentRef(paymentRef) || null;
  }
  return null;
}

/** Canonical stored spelling of a found task, falling back to the request id. */
function storedReceiptTaskId(task, rawTaskId) {
  if (task && typeof task.taskId === 'string' && task.taskId) return task.taskId;
  return rawTaskId;
}

/**
 * Verify a handoff signature against the stored id first, then the alias.
 * A holder signing the id printed on a `chit-` receipt succeeds, and a
 * legacy `xfuel-` holder signing either spelling also succeeds.
 */
function verifyHandoffAgainstStoredId(verifyFn, storedTaskId, fields) {
  const primary = verifyFn({ ...fields, taskId: storedTaskId });
  if (primary.valid) return primary;
  const alias = aliasReceiptTaskId(storedTaskId);
  if (!alias || alias === storedTaskId) return primary;
  const secondary = verifyFn({ ...fields, taskId: alias });
  return secondary.valid ? secondary : primary;
}

/**
 * Look up a task by payment ref (tx signature) only.
 * Used when the caller has a tx but not a task ID.
 * @param {Object}  aiListener  AIListener instance
 * @param {string}  paymentRef  payment ref (tx signature) to find
 * @returns {Object|null}
 */
function hexPaymentId(value) {
  const text = String(value ?? '');
  const colon = text.indexOf(':');
  const id = colon > 0 ? text.slice(colon + 1) : text;
  return /^0x[0-9a-fA-F]+$/i.test(id) || /^[0-9a-fA-F]{64}$/.test(id);
}

function samePaymentRef(stored, query) {
  if (stored === query) return true;
  if (!hexPaymentId(stored) || !hexPaymentId(query)) return false;
  return stored.toLowerCase() === query.toLowerCase();
}

function _findTaskByPaymentRef(aiListener, paymentRef) {
  if (!paymentRef || !aiListener || !aiListener.activeTasks) return null;
  const want = String(paymentRef);
  if (typeof aiListener.activeTasks.getByPaymentRef === 'function') {
    const direct = aiListener.activeTasks.getByPaymentRef(want);
    if (direct) return direct;
    if (hexPaymentId(want)) {
      const folded = aiListener.activeTasks.getByPaymentRef(want.toLowerCase());
      if (folded) return folded;
    }
  }
  if (typeof aiListener.activeTasks.values !== 'function') return null;
  for (const task of aiListener.activeTasks.values()) {
    const ref = task?.intent?.paymentRef;
    if (typeof ref !== 'string' || !ref) continue;
    if (samePaymentRef(ref, want)) return task;
    const colonIdx = ref.indexOf(':');
    if (colonIdx > 0 && samePaymentRef(ref.slice(colonIdx + 1), want)) return task;
  }
  return null;
}

/**
 * Generate an SP1 A2AMessage proof (async, non-blocking).
 * Mirrors validate_a2a_message() from sp1-prover/program/src/main.rs.
 *
 * @param {Object} msg  A2A message record
 */
export async function _generateA2AProof(msg) {
  try {
    // Settlement proof add-on off: A2A registration requests no SP1 proof.
    if (!settlementProofEnabled()) {
      msg.sp1Proof = {
        skipped: true,
        reason: SETTLEMENT_PROOF_NOT_OFFERED,
        note: SETTLEMENT_PROOF_NOT_OFFERED_MESSAGE,
        timestamp: Date.now(),
      };
      return;
    }
    const sp1Prover = getSP1Prover();
    if (!sp1Prover) {
      msg.sp1Proof = { error: 'SP1_PROVER_URL not set', timestamp: Date.now() };
      return;
    }

    const proofRequest = {
      vault_address:       ethers.ZeroAddress,
      net_amount:          msg.escrowAmount,
      block_number:        0,
      merkle_root:         ethers.keccak256(ethers.toUtf8Bytes(msg.messageId)),
      identity_commitment: ethers.keccak256(ethers.toUtf8Bytes(msg.senderIdentity)),

      // A2A-specific extensions
      a2a_message:     true,
      msg_type:        msg.msgType,
      sender_chain:    msg.senderChain,
      recipient_chain: msg.recipientChain,
      payload_hash:    msg.payloadHash,
      escrow_amount:   msg.escrowAmount,
      nonce:           msg.nonce,
      ttl:             msg.ttl,
      timestamp:       msg.timestamp,
      ibc_channel:     msg.ibcChannel,
    };

    const result = await sp1Prover.generateProof(proofRequest, true);

    msg.sp1Proof = {
      proof:        result.proof,
      publicInputs: result.publicInputs,
      nullifier:    result.nullifier,
      provingTimeMs: result.provingTimeMs,
      timestamp:    Date.now(),
    };
    msg.verified = true;

    logger.info({
      messageId:    msg.messageId,
      provingTimeMs: result.provingTimeMs,
      nullifier:    result.nullifier,
    }, 'A2A message SP1 proof generated');
  } catch (err) {
    logger.warn({ err, messageId: msg.messageId }, 'A2A SP1 proof failed (non-fatal)');
    msg.sp1Proof = { error: err.message, timestamp: Date.now() };
  }
}

// ─── Server Bootstrap ────────────────────────────────────────────────────────

/**
 * Start the M2M API server.
 *
 * Initialises the AIListener (if not already running) and binds on
 * M2M_API_PORT (default 3002, separate from the bridge health port 3001).
 */
export async function startServer() {
  assertAnchorFeeCaps();
  const port = parseInt(process.env.M2M_API_PORT) || 3002;
  try {
    assertX402Boot(config.x402);
  } catch (err) {
    logger.error({ err: err.message }, 'x402 boot refused');
    throw err;
  }
  try {
    assertV13Boot(process.env);
  } catch (err) {
    logger.error({ code: 'v13_boot_refused' }, 'v13 boot refused');
    throw err;
  }
  if (config.x402?.enabled) {
    // MF4: only a non-production process (shared check: exact test/development
    // NODE_ENV and no production or unlisted issuer key) may run without the durable store.
    const { storePath, required } = challengeStorePlan({
      nodeEnv: process.env.NODE_ENV,
      configured: config.x402.challengeStorePath,
    });
    const gate = bootChallengeSweeps({
      storePath,
      required,
      env: process.env,
      x402: config.x402,
    });
    const opened = gate.store;
    if (opened) {
      startLateIssueResolver(opened, {
        cfg: config.x402,
        recordLedger: async (receipt) => {
          try {
            await recordLateIssueReceipt(receipt);
          } catch (err) {
            logger.warn({ err: err.message }, 'late-issue ledger write failed');
          }
        },
      });
    }
  }
  assertReserveTxInstances(getActiveChallengeStore());
  // The durable receipt log is part of serving. Unit tests call createApp
  // without this, so they do not have to carry the production pin.
  if (process.env.RECEIPT_LOG_BOOT == null || process.env.RECEIPT_LOG_BOOT === '') {
    process.env.RECEIPT_LOG_BOOT = '1';
  }

  // Ensure AIListener is initialised
  try {
    getAIListener();
  } catch {
    logger.info('Initialising AI Listener for M2M API…');
    await initAIListener();
    const ai = getAIListener();
    await ai.startListening();
  }

  // Initialise the SP1 prover so /task-request tasks get settlement proofs.
  // Non-fatal + skipped when SP1_PROVER_URL/ZAN_PROVER_URL are unset (zkGPT-only
  // or proofless dev). The bridge entrypoint (index.js) inits its own instance.
  warnIfSettlementProofIgnored();
  if (!getSP1Prover()) {
    try {
      await initSP1Prover();
    } catch (err) {
      logger.warn({ err }, 'SP1 prover init skipped (proofs disabled for M2M tasks)');
    }
  }

  // Issuer root, when enabled, checks the finalized commit once here.
  // Signing does not read the chain. An unset ISSUER_PRIVATE_KEY refuses
  // to start while the flag is on (no ephemeral v11 key).
  try {
    const rootStartup = await assertIssuerRootStartup();
    if (rootStartup.checked) {
      logger.info({ seq: rootStartup.seq }, 'Issuer root commit is finalized');
    } else if (isCutoverPaused()) {
      logger.warn('ISSUER_ROOT_CUTOVER=pause: receipt and refusal issuance is stopped until the v11 root config is set');
    }
  } catch (err) {
    logger.error({ err }, 'Issuer root startup check failed');
    throw err;
  }

  // Production refuses to boot without receipt-policy terms. A v11 receipt
  // signs those terms. The #486 retention_policy env pair must match them.
  try {
    const policy = assertReceiptPolicyBoot();
    logger.info({ policy_id: policy.id, policy_hash: policy.sha256 }, 'Receipt policy terms loaded');
  } catch (err) {
    logger.error({ err }, 'Receipt policy startup check failed');
    throw err;
  }

  // Initialize the issuer ECDSA key for receipt signing.
  // Production refuses a missing or empty ISSUER_PRIVATE_KEY. Local and test
  // runs still generate an ephemeral key when the variable is unset.
  let signer;
  try {
    signer = await initIssuerSigner();
  } catch (err) {
    logIssuerSignerBootRefusal(err, logger);
    throw err;
  }
  logger.info({ kid: signer.kid, signer: signer.kind }, 'Issuer ECDSA key initialized (JWKS at /.well-known/jwks.json)');

  // The signing key is never a guardian. A partial mirror pin refuses to
  // start. A pin whose sha256 is not the current well-known document refuses
  // to start. Neither check reads a guardian private key.
  try {
    assertSigningKeyNotGuardian();
    const mirror = assertIssuerHistoryMirrorBoot();
    if (mirror) issuerHistoryMirrorClaim(await currentIssuerHistory());
  } catch (err) {
    logger.error({ err }, 'Issuer history mirror or guardian check failed');
    throw err;
  }

  const app = await createApp();
  try {
    await wireV13Runtime(process.env);
  } catch (err) {
    logger.error({ code: 'v13_boot_refused', checkpointKey: 'set' }, 'v13 boot refused');
    throw err;
  }
  // A revoked or retired signing key fails here, before listen. A stale
  // in-place history edit does not stop signing; revocation is an append.
  await assertIssuerHistoryBoot();
  await finishReceiptLogBoot(getReceiptMerkleTree());
  try {
    const probed = await probeConfiguredSettlementRpcs(config.x402);
    for (const side of ['base', 'solana']) {
      if (probed?.[side]?.paused) {
        logger.warn({ side, reason: probed[side].reason }, 'settlement RPC paused for this network');
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'settlement RPC probe failed closed for the networks it could not check');
  }
  startSettlementRpcRecheck(config.x402);
  startTailAnchorTimer(getReceiptMerkleTree);

  // Start the webhook dispatcher: watches activeTasks for terminal states
  // and delivers signed TaskSettled events to subscribers + per-task callbacks.
  try {
    const dispatcher = new WebhookDispatcher(getWebhookRegistry(), getAIListener());
    dispatcher.start();
  } catch (err) {
    logger.warn({ err }, 'Webhook dispatcher not started (AI listener unavailable)');
  }

  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      logger.info({ port }, 'XFuel M2M API server started');

      if (AUTHORISED_KEYS.size === 0 && RELAYER_ADDRESSES.size === 0) {
        logger.warn(
          'M2M API is running in OPEN MODE (no M2M_API_KEYS or M2M_RELAYER_ADDRESSES configured). ' +
          'Set these env vars in production!'
        );
      }

      // Tier-1 signed receipts are the product. Missing the secret does not fail
      // anything loudly — receipts just come out unsigned, look complete, and fail
      // verification at the partner's end. Say so at boot.
      if (!config.receipts?.signingSecret) {
        logger.warn(
          'RECEIPT_SIGNING_SECRET is not set — receipts will be UNSIGNED. Tier-1 verifiability is ' +
          'off, and /receipt output cannot be verified by the SDK. Set it before serving partners.',
        );
      }

      const audienceWarning = ownerAudienceBootWarning(process.env);
      if (audienceWarning) logger.warn(audienceWarning);

      resolve(server);
    });

    // Graceful shutdown: stop accepting new connections and drain in-flight
    // requests before exiting. Process managers (systemd/Docker) send SIGTERM;
    // Ctrl-C sends SIGINT. Force-exit after a timeout so we never hang a deploy.
    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, 'Shutting down M2M API server…');
      void (async () => {
      try {
        stopBaseAwaitingSweep();
        await stopV13AnchorScheduler();
      } catch {
        // The stop is already bounded. Shutdown continues.
      }
      // Flush any in-place task mutations to disk so the public verify_url receipt
      // reflects the latest state after a restart (best-effort; safe if unsupported).
      try {
        getAIListener()?.activeTasks?.flushAll?.();
      } catch (err) {
        logger.warn({ err: err.message }, 'task-store flush on shutdown failed');
      }
      // Write any open alert fold so its folded refusals survive the restart.
      try {
        flushEscrowAlertFolds();
      } catch {
        // Never blocks shutdown.
      }
      // Workers and timers keep running during the drain, so a refusal can
      // fold after the first flush: flush again right before every exit.
      const flushAgain = () => {
        try {
          flushEscrowAlertFolds();
        } catch {
          // Never blocks shutdown.
        }
      };
      const forceExit = setTimeout(() => {
        logger.warn('Forced shutdown after 10s drain timeout');
        flushAgain();
        process.exit(1);
      }, 10_000);
      if (typeof forceExit.unref === 'function') forceExit.unref();
      server.close((err) => {
        flushAgain();
        if (err) {
          logger.error({ err }, 'Error during server close');
          process.exit(1);
        }
        logger.info('HTTP server closed cleanly');
        process.exit(0);
      });
      })();
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  });
}

// ── CLI entry-point ──────────────────────────────────────────────────────────

const isMainModule =
  process.argv[1] &&
  (process.argv[1].endsWith('server.js') ||
   process.argv[1].endsWith('server'));

if (isMainModule) {
  await startServer().catch((err) => {
    logger.error({ err }, 'Fatal: M2M API server failed to start');
    process.exit(1);
  });
}

export default createApp;
