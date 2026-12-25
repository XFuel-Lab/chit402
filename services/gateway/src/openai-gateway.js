import crypto from 'crypto';
import { ethers } from 'ethers';
import config from './config.js';
import logger from './logger.js';
import { applyRequestSaltHeader, bindRequestSalt, clientRequestForRefusal, isRequestBindingError } from './request-binding.js';
import { buildServedRecord, houseBindingId, SERVED_HEADER, SERVED_NOT_BUILT } from './served-record.js';
import { getAIListener } from './ai-listener.js';
import { getSP1Prover } from './sp1-prover-client.js';
import { settlementProofAllowed } from './prove-gate.js';
import { settlementProofEnabled } from './settlement-proof-flag.js';
import {
  buildVerifyUrl, baseUrlFromReq, buildReceipt as buildSignedReceipt, mergeReceiptView, privacyOf,
  loadServedLegacyFlag, servedLegacyEnabled, settleAuthNonceHex,
} from './receipt.js';
import { mintReceiptTaskId } from './receipt-task-id.js';
import { issuanceEnabled, mainnetSealerEnabled, storeEnabled } from './v13-flags.js';
import { testSwitchesOn } from './test-switch.js';
import { houseAuthorizationKey, issueHouseReceipt, readV13Runtime } from './v13-issue.js';
import { bookAdmits } from '../../chit-sealer/close.js';
import {
  resolvePrivateSpendContext,
  bodyForPrivacyPricing,
  attestPreflightError,
  attestProofGateError,
  PRIVACY_PRODUCT_ATTEST,
} from './private-desk-attest.js';
import {
  bindSessionFromRequest,
  sessionMatchesSettledPayer,
  extractSessionDelegation,
  acceptDelegationProof,
} from './session-delegation.js';
import { apiKeyHashFromReq, cacheNamespace } from './buyer-attr.js';
import {
  getHubCatalog, resolveCatalogModel, requestShape, toOpenAIList, modelSubstitution,
  isAutoModelRequest, autoPreferenceFor, pickAutoPreference, isRoutable,
} from './hub-catalog.js';
import { recordSuccess, recordFailure } from './provider-health.js';
import {
  inferEdgeCloud,
  chatInputFromMessages,
  imageInputFromPrompt,
  audioInputFromUrl,
  extractTextOutput,
  extractImageUrl,
} from './edgecloud-infer.js';
import { inferAkashML, akashmlApiKey } from './akashml-infer.js';
import {
  inferOpenRouter,
  openrouterEndUser,
  openrouterHouseResaleEnabled,
  resolveOpenRouterAccess,
  scheduleOpenRouterCostReconcile,
} from './openrouter-infer.js';
import { capOpenRouterOutputTokens, OPENROUTER_CALLER_PAID_LABEL } from './openrouter-pricing.js';
import { preflightBeforeSettle } from './route-preflight.js';
import { markRefundOwed } from './refund-owed.js';
import { normalizeUsage, messagesToText } from './usage.js';
import { runX402Handshake, extractPaymentHeader, extractPaymentNonce, priceUSDCResolved, quoteResolved } from './x402-server.js';
import {
  abortServedReceipt,
  commitServedReceipt,
  notePaidFulfillment,
  takeServedReceipt,
} from './paid-response-replay.js';
import { batchTxSettlementEnabled, clientPaymentCode, paymentFailureBody, paymentFailureStatus, setHoldRetryAfter } from './x402-flags.js';
import { abortUnfinishedPaidIdempotency, forgetPaidHandle, guardPaidFailure, GUARDED_PAID_CODES, malformedIdempotencyKey, paidHandleStored, paidIdempotencyArmed, rememberPaidHandle, storesPaidOutcome } from './paid-idempotency.js';
import { loadPendingStatementFlag, pendingStatementEnabled, prepareHousePendingCompletion, replaceStatementDroppingServed } from './pending-statement.js';
import { openPostSettleHandle, paymentHeaderDigest, settleHoldKey } from './hold-handle.js';
import { lateVerifyUrl } from './late-issue.js';
import { getActiveChallengeStore } from './x402-durable-store.js';
import { challengeStore, setX402PaymentResponseHeaders } from './x402-adapter.js';
import { measureCogs, rateForModel } from './provider-rates.js';
import { publishedPrice, DEFAULT_FLOOR_UNITS } from './pricing.js';
import { getFloatManager } from './provider-float.js';
import { freeTierBucket, checkFreeAllowance, recordFreeSpend, usd as cogsUsd } from './free-tier.js';
import { recordCollectedSpend, recordSettleBookRow, markRefundOwed as markUsageRefundOwed, applyRefundOwedMemory, alignRowModel, bookStateTextOk, noteRefundPersistFailure } from './usage-settled.js';
import { receiptLaneForEntry } from './receipt-lane.js';
import { getReceiptMerkleTree } from './receipt-merkle.js';
import {
  resolveBookableAgent,
  remainingBlocksDoor,
  capViewOf,
} from './agent-book.js';
import {
  ceilingLegsFromContext,
  ceilingErrorBody,
  reservationAmount,
} from './spend-hold.js';
import { enforcePolicy } from './book-policy.js';
import { extractIntentMeta, resolveIntentFields } from './intent-meta.js';
import { withRefusal } from './refusal-receipt.js';
import { resolvePaidClaimAgent } from './claim-id.js';

/**
 * XFuel OpenAI-compatible gateway.
 *
 *   GET  /v1/models              → live hub catalog (Theta + AkashML + …)
 *   GET  /v1/models/:id          → retrieve one model
 *   POST /v1/chat/completions    → chat (+ receipt)
 *   POST /v1/images/generations  → image (+ receipt)
 *   POST /v1/audio/transcriptions → STT (+ receipt)
 *
 * Model ids are hub-prefixed (theta/qwen3, akash/zai-org/GLM-5.3). Typed aliases
 * (deepseek, llama-3.3, …) map onto live hub rows only — never silent vendor remap.
 * OPENAI_GATEWAY_ALLOW_FALLBACK=false → hard-fail when preferred hub fails.
 */

/** When false, preferred hub miss returns 503 instead of mock / other tiers. */
function allowFallback(req) {
  if (req?.body?.xfuel?.allow_fallback === false) return false;
  if (req?.body?.allow_fallback === false) return false;
  return process.env.OPENAI_GATEWAY_ALLOW_FALLBACK !== 'false';
}

// ─── Fee math (mirrors calculateTaskFee in server.js / main.rs) ───────────────

const GATEWAY_FEE_BPS = parseInt(process.env.AI_TASK_FEE_BPS, 10) || 50; // 0.5%
const FEE_DENOMINATOR = 10000n;
/** Accounting amount for the proof/fee record when the OpenAI call is unmetered. */
const GATEWAY_TASK_AMOUNT = process.env.OPENAI_GATEWAY_TASK_AMOUNT || '2000';

/** Hard cap on max_tokens (0 = uncapped). Set on the hosted demo to gate spend. */
const MAX_TOKENS_CAP = parseInt(process.env.OPENAI_GATEWAY_MAX_TOKENS_CAP, 10) || 0;

/** Clamp a requested max_tokens to the configured cap (if any). */
function clampMaxTokens(requested) {
  if (MAX_TOKENS_CAP <= 0) return requested;
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return MAX_TOKENS_CAP;
  return Math.min(n, MAX_TOKENS_CAP);
}

// ─── Demo key helper ─────────────────────────────────────────────────────────

const DEMO_API_KEY = process.env.M2M_DEMO_API_KEY || 'chit402-demo';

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

// ─── x402 metering for /v1 ───────────────────────────────────────────────────

/**
 * Partner / ops keys listed in X402_METER_V1_EXEMPT_KEYS skip /v1 metering.
 * Public demo keys (chit402-demo, xfuel-demo, prefixes) do not — they must pay
 * like an unauthenticated caller or present a real partner key.
 */
function meteringExempt(req) {
  const key = req.headers['x-api-key']
    || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!key) return false;
  if (isDemoKey(key)) return false;
  return (config.x402?.meterV1ExemptKeys || []).includes(key);
}

/**
 * True if the request has a valid possession session (registered agent).
 * Private Spend is the default for registered/possession sessions — providers
 * see gateway-pooled credentials, not end-customer topology.
 *
 * Demo keys never qualify (they should not silently get privacy they did not pay for).
 *
 * @param {object} req - Express request
 * @param {{ getBySession?: Function }|null} registry - AgentRegistry instance
 * @returns {boolean}
 */
function privacyFromReq(req, registry) {
  return resolvePrivateSpendContext(req, {
    privateSpendCfg: config.privateSpend,
    isPrivateSpendSession: (r) => isPrivateSpendSession(r, registry),
  });
}

function openRouterQuoteOpts(req, isAuthorised) {
  const requested = req?.body?.model || req?.body?.model_id || '';
  const access = resolveOpenRouterAccess(req, requested, {
    authorizationIsChitCredential: authorizationIsChitCredential(req, isAuthorised),
  });
  return { byok: access.mode === 'byok', access };
}

function authorizationIsChitCredential(req, isAuthorised) {
  const xApiKey = req?.headers?.['x-api-key'];
  if (xApiKey && String(Array.isArray(xApiKey) ? xApiKey[0] : xApiKey).trim()) return false;
  if (typeof isAuthorised !== 'function') return false;
  try {
    return !!isAuthorised(req);
  } catch {
    return false;
  }
}

function openRouterForRequest(req, requestedModel, isAuthorised) {
  return resolveOpenRouterAccess(req, requestedModel, {
    authorizationIsChitCredential: authorizationIsChitCredential(req, isAuthorised),
  });
}

/**
 * Body the exact scheme quotes: the caller's body, clamped `max_tokens`, then
 * the Attest premium fields. Retry affordability uses this same body and only
 * swaps `model` / `model_id`.
 */
function pricedRequestBody(req, privacyCtx) {
  const body = { ...(req.body || {}) };
  if (body.max_tokens != null || MAX_TOKENS_CAP > 0) body.max_tokens = clampMaxTokens(body.max_tokens);
  return bodyForPrivacyPricing(body, privacyCtx);
}

async function attachQuotedPricing(task, req, privacyCtx, quoteOpts = null) {
  if (!task) return;
  try {
    const quote = await quoteResolved(pricedRequestBody(req, privacyCtx), config.x402, quoteOpts || {});
    task.meta = task.meta || {};
    task.meta.pricing = {
      platform_fee: quote.platform_fee,
      fee_bps: quote.fee_bps,
      tier2_proof: quote.tier2_proof,
      floor_applied: quote.floor_applied,
      basis: quote.basis,
    };
  } catch (err) {
    logger.warn({ err: err.message, taskId: task.taskId }, 'openai-gateway: quote snapshot for receipt failed');
  }
}

function isPrivateSpendSession(req, registry) {
  if (!registry || typeof registry.getBySession !== 'function') return false;
  const key = req.headers['x-api-key']
    || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!key) return false;
  if (isDemoKey(key)) return false;
  const session = req.body?.session || req.headers['x-xfuel-session'] || null;
  if (!session) return false;
  const identity = registry.getBySession(String(session));
  return !!identity;
}

/**
 * Send a 402 with PAYMENT-REQUIRED header (CDP Bazaar / validate require this).
 * Shapes the body for both x402 clients (reads `accepts`) and OpenAI clients
 * (reads `error.message`).
 */
function requestBindingHttpError(err) {
  if (!isRequestBindingError(err)) {
    return null;
  }
  const status = err.code === 'idempotency_conflict' ? 409 : 400;
  return {
    status,
    body: {
      error: {
        message: err.message,
        type: err.code,
        code: err.code,
      },
    },
  };
}

async function recordSpendRefusal(ledger, fields) {
  if (!ledger || typeof ledger.recordPolicyBlocked !== 'function') return null;
  let anchor = null;
  try {
    const { observeBaseAnchor } = await import('./refusal-anchor.js');
    anchor = await observeBaseAnchor();
  } catch {
    anchor = null;
  }
  try {
    const recorded = await ledger.recordPolicyBlocked({ ...fields, anchor });
    if (!recorded?.ok && isRequestBindingError({ code: recorded?.code })) {
      const err = new Error(recorded.reason || recorded.code);
      err.code = recorded.code;
      throw err;
    }
    return recorded?.ok ? recorded.entry : null;
  } catch (err) {
    if (isRequestBindingError(err)) {
      throw err;
    }
    logger.warn({ err: err.message }, 'refusal receipt not issued');
    return null;
  }
}

function sendV1PaymentRequired(res, body, headers = {}) {
  const pr = headers['PAYMENT-REQUIRED']
    || Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
  res.set('PAYMENT-REQUIRED', pr);
  const exposed = res.get('Access-Control-Expose-Headers') || '';
  if (!/PAYMENT-REQUIRED/i.test(exposed)) {
    res.set('Access-Control-Expose-Headers',
      exposed ? `${exposed}, PAYMENT-REQUIRED` : 'PAYMENT-REQUIRED');
  }
  return res.status(402).json({
    ...body,
    error: {
      message: 'Payment required. Retry with an X-PAYMENT or PAYMENT-SIGNATURE header for the amount in `accepts[0]`.',
      type: 'payment_required',
      code: 'payment_required',
    },
  });
}

/**
 * Charge for a `/v1` call over x402 before running it.
 *
 * `/v1` is the busiest surface and has been free, so metering `/task-request`
 * alone earns nothing — the traffic goes through the unmetered door. Priced by
 * the same rate card as the M2M path: `quoteTask` reads `model`/`messages`/
 * `max_tokens`, which the OpenAI body already carries, and `xfuel/auto` is
 * resolved to a concrete model first so the alias is not billed at the cheap
 * default row.
 *
 * `max_tokens` is quoted at the **capped** value, not the requested one. Output is
 * priced at its ceiling under the `exact` scheme, and the hosted demo caps the
 * ceiling — quoting uncapped would charge for output the caller cannot receive.
 *
 * A plain OpenAI SDK cannot satisfy a 402, which is why this is opt-in. Callers
 * that speak x402 (the XFuel SDK, x402-fetch wrappers) retry with `X-PAYMENT`.
 *
 * When the request already names a bookable agent_id (session) and remaining
 * is below the $0.002 hop floor, fail closed BEFORE runX402Handshake — never take
 * payment then refuse.
 *
 * @returns {Promise<{halted:boolean, payment?:{ref:string, amount:string}|null}>}
 *   `halted` → a 402/403 has already been written; the handler must return.
 */
/**
 * Session whose max_cumulative_spend shares the prepaid ceiling.
 * The payment path passes the session already bound (revocation included).
 * A probe with no bound session is read from the request, and an invalid
 * proof is ignored here — the binder still rejects it before settle.
 */
function sessionForHold(explicit, req) {
  if (explicit && (explicit.delegation_hash || explicit.max_cumulative_spend != null)) {
    return explicit;
  }
  if (!req) return null;
  try {
    const proof = extractSessionDelegation(req);
    if (!proof) return null;
    const accepted = acceptDelegationProof(proof, {
      verifyingContract: config.sessionDelegation?.verifyingContract,
    });
    return accepted.ok ? accepted.session : null;
  } catch {
    return null;
  }
}

/**
 * Worst-case USDC for a hold: the same quote the exact scheme will charge
 * (output at capped max_tokens), raised to the hop floor when the quote is
 * missing or lower. Streaming buffers the completion, so this is known
 * before upstream.
 */
async function worstCaseForRequest(req, registry, quoteOpts) {
  const floorRaw = config.x402?.usdcFloor || config.x402?.usdcPriceDefault || String(DEFAULT_FLOOR_UNITS);
  let quoted = null;
  try {
    const privacyCtx = resolvePrivateSpendContext(req, {
      privateSpendCfg: config.privateSpend,
      isPrivateSpendSession: (r) => isPrivateSpendSession(r, registry),
    });
    quoted = await priceUSDCResolved(pricedRequestBody(req, privacyCtx), config.x402, quoteOpts);
  } catch {
    quoted = null;
  }
  return reservationAmount(quoted, floorRaw);
}

async function refuseCeiling(req, res, ledger, decision, { taskId, bookable, resourcePath = '/v1/chat/completions' }) {
  const extra = {};
  if (bookable?.agent_id != null) extra.agent_id = bookable.agent_id;
  let entry = null;
  if (bookable?.agent_id != null) {
    try {
      entry = await recordSpendRefusal(ledger, {
        agentId: bookable.agent_id,
        taskId,
        policyCode: 'CEILING_EXCEEDED',
        reason: 'Prepaid spend ceiling would be exceeded by this call',
        model: req.body?.model || null,
        hub: req.body?.model?.includes('/') ? String(req.body.model).split('/')[0] : null,
        spentAtomic: decision.spent ?? null,
        capAtomic: decision.cap ?? null,
        amountRequested: decision.requested ?? null,
        request: clientRequestForRefusal(req, resourcePath),
      });
    } catch (err) {
      const httpErr = requestBindingHttpError(err);
      if (httpErr) {
        res.status(httpErr.status).json(httpErr.body);
        return;
      }
      throw err;
    }
  }
  const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
  applyRequestSaltHeader(res, entry);
  res.status(403).json(withRefusal(ceilingErrorBody(decision, extra), entry, baseUrl));
}

/**
 * Consume a hold when the response succeeds, release it otherwise.
 * `close` before the body finishes (client gone, timeout) releases too.
 * A request that dies without either event is left for the hold TTL.
 */
function armSpendHold(res, spendHolds, hold, actualAmount) {
  if (!spendHolds || !hold?.request_id) return;
  let done = false;
  const finish = (consume) => {
    if (done) return;
    done = true;
    const op = consume
      ? spendHolds.consume(hold.request_id, actualAmount ?? hold.reserved)
      : spendHolds.release(hold.request_id);
    Promise.resolve(op).catch((err) => {
      logger.warn({ err: err.message, requestId: hold.request_id }, 'spend-hold: could not settle hold');
    });
  };
  res.once('finish', () => {
    finish(res.statusCode >= 200 && res.statusCode < 300);
  });
  res.once('close', () => {
    if (res.writableEnded) return;
    finish(false);
  });
}

async function meterV1Request(req, res, {
  taskId,
  isAuthorised = null,
  resourcePath = '/v1/chat/completions',
  ledger = null,
  registry = null,
  bookPolicy = null,
  spendHolds = null,
  session = null,
  serveStoredResponse = false,
} = {}) {
  // When isAuthorised is passed, we use it to determine if the request is exempt.
  // Otherwise, fall back to the config-gated behavior for backward compat.
  const useIsAuth = typeof isAuthorised === 'function';
  if (!useIsAuth) {
    // Legacy config-gated path
    if (!config.x402?.meterV1 || !config.x402?.enabled) return { halted: false, payment: null };
  } else {
    // x402 must be enabled for paid requests
    if (!config.x402?.enabled) return { halted: false, payment: null };
  }
  // Explicitly exempt partner keys skip metering; demo keys do not.
  if (meteringExempt(req)) return { halted: false, payment: null };
  // A request with an explicit key that passes authorization is free.
  // Open mode (no M2M_API_KEYS configured) does NOT bypass payment - the caller
  // must present a valid key. This separates dev convenience from production billing.
  if (useIsAuth) {
    const key = req.headers['x-api-key']
      || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (key && !isDemoKey(key) && isAuthorised(req)) return { halted: false, payment: null };
  }
  // No valid auth and not exempt → must pay

  // Per-agent prepaid ceiling. Flag off: settled spend only, no hold.
  // Flag on: the reservation below counts settled spend plus open holds.
  const holdOn = config.spendHold?.enabled === true && !!spendHolds;
  const bookable = resolveBookableAgent(req, registry);
  if (!holdOn && bookable && ledger && typeof ledger.sumCollectedByAgent === 'function') {
    const spent = ledger.sumCollectedByAgent(bookable.agent_id);
    const caps = capViewOf(bookable, spent);
    if (remainingBlocksDoor(caps.remaining)) {
      let entry = null;
      try {
        entry = await recordSpendRefusal(ledger, {
          agentId: bookable.agent_id,
          taskId,
          policyCode: 'budget_exhausted',
          reason: 'Agent budget remaining is below the hop floor',
          model: req.body?.model || null,
          hub: req.body?.model?.includes('/') ? String(req.body.model).split('/')[0] : null,
          spentAtomic: caps.spent ?? null,
          capAtomic: caps.cap ?? null,
          request: clientRequestForRefusal(req, resourcePath),
        });
      } catch (err) {
        const httpErr = requestBindingHttpError(err);
        if (httpErr) {
          res.status(httpErr.status).json(httpErr.body);
          return { halted: true };
        }
        throw err;
      }
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      applyRequestSaltHeader(res, entry);
      res.status(403).json(withRefusal({
        error: {
          message: 'Agent budget remaining is below the hop floor',
          type: 'budget_exhausted',
          code: 'budget_exhausted',
          agent_id: bookable.agent_id,
          window: caps.window,
          cap: caps.cap,
          spent: caps.spent,
          remaining: caps.remaining,
        },
      }, entry, baseUrl));
      return { halted: true };
    }
  }

  // Server-side: a caller key prices OpenRouter at the receipt, even if resale is on.
  const quoteOpts = openRouterQuoteOpts(req, isAuthorised);

  // Caps are limits set with the book session, enforced on spends under that
  // session, not signed, and changeable by the session holder. Beside the book, not the router.
  if (bookable && bookPolicy) {
    let quotedAmount = '0';
    try {
      quotedAmount = await priceUSDCResolved(req.body || {}, config.x402, quoteOpts);
    } catch {
      quotedAmount = String(config.x402?.usdcFloor ?? config.x402?.usdcPriceDefault ?? '2000');
    }
    const proofTier = req.body?.proof_tier ?? req.body?.xfuel?.proof_tier ?? null;
    const policyCheck = enforcePolicy(
      bookable.agent_id,
      {
        model: req.body?.model,
        amount: quotedAmount,
        proof_tier: proofTier,
      },
      { policy: bookPolicy, ledger },
    );
    if (!policyCheck.allowed) {
      const intentMeta = extractIntentMeta(req);
      const intentFields = resolveIntentFields(intentMeta, ledger, bookable.agent_id);
      let entry = null;
      try {
        entry = await recordSpendRefusal(ledger, {
          agentId: bookable.agent_id,
          taskId,
          policyCode: policyCheck.code || 'policy_blocked',
          reason: policyCheck.reason || 'policy blocked',
          model: req.body?.model || null,
          hub: req.body?.model?.includes('/') ? String(req.body.model).split('/')[0] : null,
          intentId: intentFields.intent_id,
          attemptIndex: intentFields.attempt_index,
          policyKey: policyCheck.policy_key || null,
          spentAtomic: policyCheck.spent_atomic ?? null,
          capAtomic: policyCheck.cap_atomic ?? null,
          periodStart: policyCheck.period_start || null,
          amountRequested: quotedAmount,
          request: clientRequestForRefusal(req, resourcePath),
        });
      } catch (err) {
        const httpErr = requestBindingHttpError(err);
        if (httpErr) {
          res.status(httpErr.status).json(httpErr.body);
          return { halted: true };
        }
        throw err;
      }
      const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
      applyRequestSaltHeader(res, entry);
      res.status(403).json(withRefusal({
        error: {
          message: policyCheck.reason,
          type: 'policy_blocked',
          code: policyCheck.code,
          agent_id: bookable.agent_id,
          intent_id: intentFields.intent_id,
          ...policyCheck,
        },
      }, entry, baseUrl));
      return { halted: true };
    }
  }

  // Hold-then-settle. A probe (no payment yet) only previews, so a 402 does
  // not strand a reservation. The paid retry reserves before the handshake.
  // A store failure refuses the call: proceeding without a hold is the race.
  let activeHold = null;
  if (holdOn) {
    try {
      const legs = ceilingLegsFromContext({
        agentId: bookable?.agent_id,
        budget: bookable?.budget,
        settledByAgent: () => (
          typeof ledger?.sumCollectedByAgent === 'function'
            ? ledger.sumCollectedByAgent(bookable.agent_id)
            : 0n
        ),
        session: sessionForHold(session, req),
      });
      if (legs.length > 0) {
        const requested = await worstCaseForRequest(req, registry, quoteOpts);
        if (requested == null) {
          await refuseCeiling(req, res, ledger, {
            ceiling: legs[0].scope,
            scope_key: legs[0].key,
            cap: legs[0].cap.toString(),
            remaining: null,
            requested: null,
            spent: null,
            held: null,
          }, { taskId, bookable, resourcePath });
          return { halted: true };
        }
        const { header: payHeader } = extractPaymentHeader(req);
        const decision = payHeader
          ? await spendHolds.reserve({ requestId: taskId, amount: requested, ceilings: legs })
          : await spendHolds.preview({ amount: requested, ceilings: legs });
        if (!decision.ok) {
          await refuseCeiling(req, res, ledger, decision, { taskId, bookable, resourcePath });
          return { halted: true };
        }
        activeHold = decision.hold || null;
      }
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'spend-hold: reservation failed closed');
      if (!res.headersSent) {
        await refuseCeiling(req, res, ledger, {
          ceiling: bookable ? 'agent' : 'session',
          remaining: null,
          requested: null,
          spent: null,
          held: null,
          cap: null,
        }, { taskId, bookable, resourcePath });
      }
      return { halted: true };
    }
  }

  try {
    const privacyCtx = resolvePrivateSpendContext(req, {
      privateSpendCfg: config.privateSpend,
      isPrivateSpendSession: (r) => isPrivateSpendSession(r, registry),
    });
    const pricedBody = pricedRequestBody(req, privacyCtx);

    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const path = resourcePath.startsWith('/') ? resourcePath : `/${resourcePath}`;
    const resource = `${baseUrl.replace(/\/$/, '')}${path}`;
    const decision = await runX402Handshake(req, {
      taskId, body: pricedBody, baseUrl, resource, quoteOpts, serveStoredResponse,
    });

    if (decision.kind === 'issuance_paused') {
      if (activeHold) await spendHolds.release(activeHold.request_id);
      res.status(503).json({ error: 'issuance_paused' });
      return { halted: true };
    }

    if (decision.kind === 'house_answer') {
      if (decision.booked === true) {
        const task = v13TaskForPayment(decision.paymentRef);
        rememberV13Target(task, decision.payment, baseUrl, { status: decision.status, body: decision.body });
      }
      if (activeHold) await spendHolds.release(activeHold.request_id);
      guardPaidFailure(req, res, {
        status: decision.status,
        body: decision.body,
        retryAfter: decision.retryAfter,
      });
      if (decision.retryAfter != null) res.set('Retry-After', String(decision.retryAfter));
      res.status(decision.status || 202).json(decision.body || {});
      return { halted: true };
    }

    if (decision.kind === 'paid_idempotent') {
      if (activeHold) await spendHolds.release(activeHold.request_id);
      res.set('x-should-retry', 'false');
      if (decision.retryAfter != null) res.set('Retry-After', String(decision.retryAfter));
      res.status(decision.status || 409).json(decision.body || {});
      return { halted: true };
    }

    if (decision.kind === 'settled') {
      return {
        halted: false,
        payment: meteringPaymentFromDecision(decision),
        hold: activeHold,
      };
    }

    if (activeHold) await spendHolds.release(activeHold.request_id);

    if (decision.kind === 'challenge') {
      sendV1PaymentRequired(res, decision.body);
      return { halted: true };
    }

    const code = clientPaymentCode(decision.code || decision.reason);
    logger.warn({ reqId: req.id, code }, 'openai-gateway: x402 payment failed');
    const shaped = { ...decision, code, reason: code };
    if (shaped.holdClass !== 'resolvable' && shaped.holdClass !== 'terminal') delete shaped.holdClass;
    guardPaidFailure(req, res, openAiFailurePayload(shaped));
    sendOpenAiPaymentResult(res, shaped);
    return { halted: true };
  } catch (err) {
    if (activeHold && spendHolds) {
      try { await spendHolds.release(activeHold.request_id); } catch { /* TTL sweeps a hold this release missed */ }
    }
    logger.error({ err, reqId: req.id }, 'openai-gateway: x402 metering error');
    return { halted: true, payment: null, meteringError: err };
  }
}

const EMPTY_OUTPUT_HASH = ethers.keccak256(ethers.toUtf8Bytes(''));

function namedModel(model) {
  if (model == null) return '';
  return String(model).trim();
}

/** Header `X-Chit-Strict-Model: true` or body `chit_strict_model: true`. */
function strictModelRequested(req) {
  const header = req?.headers?.['x-chit-strict-model'];
  if (header != null && String(header).trim().toLowerCase() === 'true') return true;
  const flag = req?.body?.chit_strict_model;
  if (flag === true) return true;
  if (typeof flag === 'string' && flag.trim().toLowerCase() === 'true') return true;
  return false;
}

function headerSafe(value) {
  return String(value ?? '').replace(/[\r\n]/g, '').slice(0, 512);
}

/** Set disclosure headers only when an alias table hit served a different id. */
function applySubstitutionHeaders(res, sub) {
  if (!sub?.substituted) return;
  res.set('X-Chit-Requested-Model', headerSafe(sub.requested_model));
  res.set('X-Chit-Served-Model', headerSafe(sub.served_model));
  res.set('X-Chit-Model-Substituted', 'true');
}

/**
 * Paid failure after a retry: the early stamp names the first route. Replace it
 * with the model that last failed. When that id is not a substitution, drop the
 * served-model header so the first route does not stay on the response.
 */
function stampPaidFailureModel(res, requested, served) {
  if (served == null || served === '') return;
  const sub = modelSubstitution(requested, served);
  if (sub.substituted) {
    applySubstitutionHeaders(res, sub);
    return;
  }
  res.removeHeader('X-Chit-Requested-Model');
  res.removeHeader('X-Chit-Served-Model');
  res.removeHeader('X-Chit-Model-Substituted');
}

/** Output budget the caller sent. Responses name it `max_output_tokens`. */
function outputBudgetOf(body) {
  if (!body || typeof body !== 'object') return null;
  if (body.max_tokens != null && body.max_tokens !== '') return body.max_tokens;
  if (body.max_output_tokens != null && body.max_output_tokens !== '') return body.max_output_tokens;
  return null;
}

function chitDisclosure(requested, served) {
  const requestedName = namedModel(requested) || 'xfuel/auto';
  const sub = modelSubstitution(requestedName, served);
  return {
    requested_model: sub.requested_model,
    served_model: sub.served_model,
    substituted: sub.substituted,
  };
}

/** Body errors that must surface before model_not_routable. */
function syntacticRejectBeforeRoute(body) {
  const tools = body?.tools;
  return body?.stream === true && Array.isArray(tools) && tools.length > 0;
}

/**
 * Resolve a chat model before any x402 verify/settle. Unknown names fail closed.
 * @returns {Promise<{ ok: true, model: object, requested: string } | { ok: false, requested: string, available: string[], message: string, reason: string }>}
 */
async function lookupChatRoute(body = {}, { strict = false } = {}) {
  const { models } = await getHubCatalog();
  const resolved = resolveCatalogModel(body?.model, models, {
    modality: 'chat',
    shape: requestShape(body || {}),
    strict,
  });
  if (!resolved.ok) {
    const available = Array.isArray(resolved.available) ? resolved.available : [];
    const requested = resolved.requested || namedModel(body?.model) || 'xfuel/auto';
    return {
      ok: false,
      requested,
      available,
      reason: resolved.reason || 'model_not_found',
      message: resolved.hint
        || `No provider can serve '${requested}'.`,
    };
  }
  return { ok: true, model: resolved.model, requested: resolved.requested };
}

function sendModelNotRoutable(res, route) {
  const available = route.available || [];
  const listed = available.length ? ` Available models: ${available.join(', ')}.` : '';
  return res.status(400).json({
    error: {
      message: `${route.message} No charge was made.${listed}`,
      type: 'invalid_request_error',
      code: route.reason === 'model_retired' ? 'model_retired' : 'model_not_routable',
      param: 'model',
    },
    requested: route.requested || null,
    available_models: available,
    charged: false,
  });
}

/**
 * OpenRouter BYOK with no caller key, and house resale off (or no house key).
 * A familiar name that did not resolve to OpenRouter never reaches this.
 */
function openRouterCallerKeyMissing(req, requestedModel, isAuthorised) {
  const access = openRouterForRequest(req, requestedModel, isAuthorised);
  if (access.mode === 'byok' && access.apiKey) return false;
  if (access.mode === 'house' && access.apiKey && openrouterHouseResaleEnabled()) return false;
  return true;
}

function sendOpenRouterKeyRequired(res) {
  return res.status(400).json({
    error: {
      message: 'Bring your OpenRouter key on X-OpenRouter-Key (or Authorization on an openrouter/ route). '
        + 'Chit charges the $0.002 receipt. Inference is paid by you to OpenRouter. No charge was made.',
      type: 'invalid_request_error',
      code: 'openrouter_key_required',
      param: null,
    },
    charged: false,
  });
}

/**
 * Named models are resolved before any 402 or settle.
 * Strict mode turns an alias-table name into the existing unroutable 400.
 * An OpenRouter row the caller cannot pay for is 400 openrouter_key_required.
 * A successful alias hit stamps disclosure headers so the challenge shows
 * what would be served. Exact openrouter/* ids are not substitutions.
 * Streaming+tools still skips the route check unless strict is on — that
 * error is reported before settle, and an unpaid probe still 402s.
 * @returns {Promise<{ strict: boolean, halted: boolean }>}
 */
async function gateNamedModel(req, res, isAuthorised) {
  const strict = strictModelRequested(req);
  const named = namedModel(req.body?.model);
  if (!named) return { strict, halted: false };
  const syntactic = syntacticRejectBeforeRoute(req.body);
  if (syntactic && !strict) return { strict, halted: false };
  const namedRoute = await lookupChatRoute(req.body || {}, { strict });
  if (!namedRoute.ok) {
    sendModelNotRoutable(res, namedRoute);
    return { strict, halted: true };
  }
  if (!syntactic) {
    if (
      namedRoute.model?.hub === 'openrouter'
      && openRouterCallerKeyMissing(req, namedRoute.requested || req.body.model, isAuthorised)
    ) {
      sendOpenRouterKeyRequired(res);
      return { strict, halted: true };
    }
    applySubstitutionHeaders(res, modelSubstitution(namedRoute.requested, namedRoute.model.id));
  }
  return { strict, halted: false };
}

function sendToolsUnsupported(res, modelId) {
  return res.status(400).json({
    error: {
      message: `${modelId} does not support the tools parameter. `
        + 'Use xfuel/auto or GET /v1/models to find a model that supports tool calling. No charge was made.',
      type: 'invalid_request_error',
      code: 'tools_unsupported_on_hub',
      param: 'tools',
    },
    charged: false,
  });
}

/** True when the task has no assistant output to stand behind a collected payment. */
function servedNothing(task) {
  if (!task) return true;
  if (Array.isArray(task.result?.tool_calls) && task.result.tool_calls.length) return false;
  const hash = task.outputHash || task.result?.outputHash || task.result?.content_hash || null;
  if (hash && hash !== EMPTY_OUTPUT_HASH) return false;
  return true;
}

function calcFee(grossAmount, feeBps = GATEWAY_FEE_BPS) {
  const gross = BigInt(grossAmount);
  const bps = BigInt(Math.min(Math.max(feeBps, 50), 100));
  const fee = (gross * bps) / FEE_DENOMINATOR;
  return { feeAmount: fee.toString(), netAmount: (gross - fee).toString(), feeBps: Number(bps) };
}

// Token accounting lives in usage.js so `/v1` and the metered `/task-request`
// path report the same numbers.

// ─── Inference runner (lazy 6-tier router singleton) ──────────────────────────

let _handler = null;
let _handlerReady = null;

async function getRouterHandler() {
  if (_handler) return _handler;
  if (!_handlerReady) {
    _handlerReady = (async () => {
      const { ThetaInferenceHandler } = await import(
        '../../../packages/circuit-runtime/theta-inference/theta-inference-handler.js'
      );
      const h = new ThetaInferenceHandler({});
      if (typeof h.resolveApiKeys === 'function') {
        await h.resolveApiKeys().catch(() => {});
      }
      _handler = h;
      return h;
    })();
  }
  return _handlerReady;
}

let chatInferenceForTests = null;
let akashInferForTests = null;

/** Test-only. Production refuses the override. */
export function setChatInferenceForTests(fn) {
  if (!testSwitchesOn()) {
    throw new Error('chat inference override is test-only');
  }
  chatInferenceForTests = typeof fn === 'function' ? fn : null;
}

/** Test-only stand-in for inferAkashML. Production refuses the override. */
export function setAkashInferForTests(fn) {
  if (!testSwitchesOn()) {
    throw new Error('akash infer override is test-only');
  }
  akashInferForTests = typeof fn === 'function' ? fn : null;
}

/**
 * Paid AkashML budget. Free calls omit timeoutMs so inferAkashML keeps its default.
 * OPENAI_GATEWAY_PAID_AKASH_TIMEOUT_MS overrides; unset uses 20000.
 */
function paidAkashTimeoutMs(env = process.env) {
  const n = parseInt(env.OPENAI_GATEWAY_PAID_AKASH_TIMEOUT_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : 20_000;
}

/** Akash GLM rows return no answer below this output budget. */
const REASONING_MIN_OUTPUT_TOKENS = 256;

function akashReasoningBudgetTooSmall(cat, maxTokens) {
  if (!cat || cat.hub !== 'akash') return false;
  const hay = `${cat.id} ${cat.alias || ''}`;
  if (!/(?:zai-org\/)?GLM-\d|glm_\d/i.test(hay)) return false;
  const n = Number(maxTokens);
  return Number.isFinite(n) && n > 0 && n < REASONING_MIN_OUTPUT_TOKENS;
}

function sendMaxTokensTooSmall(res, cat, maxTokens) {
  return res.status(400).json({
    error: {
      message: `akash/${cat.alias} is a reasoning model: max_tokens=${maxTokens} was consumed by `
        + 'internal reasoning before any answer was emitted. Raise max_tokens and retry.',
      type: 'invalid_request_error',
      code: 'max_tokens_too_small',
    },
  });
}

/** True when a paid caller mistake is the GLM output budget. Sends the 400 and returns true. */
function rejectPaidReasoningBudget(res, cat, maxTokens, paymentHeader) {
  if (!paymentHeader || !akashReasoningBudgetTooSmall(cat, maxTokens)) return false;
  sendMaxTokensTooSmall(res, cat, maxTokens);
  return true;
}

function upstreamRetryable(reason) {
  const code = String(reason || '');
  if (code === 'timeout' || code === 'network_error') return true;
  const http = /^http_(\d{3})$/.exec(code);
  if (!http) return false;
  const status = Number(http[1]);
  return status >= 500 && status <= 599;
}

function quoteWithinSettled(quote, settled) {
  try {
    return BigInt(quote) <= BigInt(settled);
  } catch {
    return false;
  }
}

/**
 * Next auto-route Akash row after `failedId` whose quote fits the settled amount.
 * One candidate. Null when none qualifies.
 */
async function nextAffordableAuto(models, failedId, shape, settledAmount, priceBody, quoteOpts = {}) {
  const routable = (models || []).filter(isRoutable);
  const live = routable.length ? routable : (models || []);
  const picks = [];
  for (const pref of autoPreferenceFor(shape)) {
    const cand = pickAutoPreference(pref, live);
    if (!cand || picks.some((row) => row.id === cand.id)) continue;
    picks.push(cand);
  }
  const at = picks.findIndex((row) => row.id === failedId);
  const rest = at >= 0 ? picks.slice(at + 1) : picks.filter((row) => row.id !== failedId);
  const budget = outputBudgetOf(priceBody);
  for (const cand of rest) {
    if (cand.hub !== 'akash') continue;
    // GLM returns nothing below 256 output tokens. Do not retry onto a row the
    // pre-settle budget check would have refused.
    if (akashReasoningBudgetTooSmall(cand, budget)) continue;
    let quote;
    try {
      quote = await priceUSDCResolved({
        ...priceBody,
        model: cand.id,
        model_id: cand.id,
      }, config.x402, quoteOpts || {});
    } catch {
      continue;
    }
    if (quoteWithinSettled(quote, settledAmount)) return cand;
  }
  return null;
}

/**
 * Chat inference: resolve catalog model → Theta EdgeCloud / AkashML by hub;
 * optional ComputeRouter fallthrough when allowFallback.
 *
 * @returns {Promise<{ content: string, provider: string, mock: boolean, resolvedModel: string, raw: any, error?: object }>}
 */
async function runChatInference({
  model, messages, max_tokens, temperature, allowFallback: fb, cacheNs = null,
  tools = null, tool_choice = null, strict = false,
  openrouterKey = '', openrouterMode = 'missing', openrouterUser = null,
  paid = false, settledAmount = null,
  priceBody = null, quoteOpts = null,
}) {
  if (chatInferenceForTests) return chatInferenceForTests();
  const { models } = await getHubCatalog();
  const resolved = resolveCatalogModel(model, models, {
    modality: 'chat',
    shape: requestShape({ tools, messages }),
    strict,
  });
  if (!resolved.ok) {
    const detail = resolved.hint
      || `Model '${resolved.requested}' is not available. Use xfuel/auto for automatic routing, or GET /v1/models for available ids.`;
    return {
      content: '',
      provider: 'none',
      mock: true,
      resolvedModel: resolved.requested,
      raw: resolved,
      error: {
        status: 400,
        code: resolved.reason,
        message: detail,
      },
    };
  }

  const cat = resolved.model;
  const resolvedModel = cat.id;
  const wantsTools = Array.isArray(tools) && tools.length > 0;

  // Theta's on-demand completions accept only
  // {messages, max_tokens, temperature, top_p, stream, enable_thinking} — there is
  // no tools parameter, so forwarding would drop them and return prose where the
  // caller expects a structured call. Say so instead of guessing.
  if (wantsTools && cat.hub === 'theta') {
    return {
      content: '',
      provider: 'theta-edgecloud',
      mock: true,
      resolvedModel,
      raw: null,
      error: {
        status: 400,
        code: 'tools_unsupported_on_hub',
        message: `${resolvedModel} does not support the tools parameter. `
          + 'Use xfuel/auto or GET /v1/models to find a model that supports tool calling.',
      },
    };
  }

  // Prefer direct EdgeCloud for theta hub (honest alias).
  if (cat.hub === 'theta' && process.env.THETA_EDGECLOUD_API_KEY) {
    const result = await inferEdgeCloud({
      alias: cat.alias,
      prediction: cat.default_prediction,
      input: chatInputFromMessages({ messages, max_tokens, temperature }),
    });
    if (result.ok) {
      recordSuccess(cat.id);
      return {
        content: extractTextOutput(result.output),
        provider: 'theta-edgecloud',
        mock: false,
        resolvedModel,
        raw: result,
      };
    }
    recordFailure(cat.id, { reason: result.reason });
    logger.warn(
      { hub: 'theta', model: cat.alias, reason: result.reason, fallback: fb },
      'openai-gateway: preferred hub miss',
    );
    if (!fb || paid) {
      return {
        content: '',
        provider: 'theta-edgecloud',
        mock: true,
        resolvedModel,
        raw: result,
        error: {
          status: 503,
          code: 'provider_unavailable',
          message: thetaFailureMessage(cat, result.reason),
        },
      };
    }
  }

  // AkashML hub — OpenAI-compatible chat only.
  if (cat.hub === 'akash' && akashmlApiKey()) {
    const runAkash = (entry) => {
      const opts = {
        model: entry.alias,
        messages,
        max_tokens,
        temperature,
        tools,
        tool_choice,
        cacheNamespace: cacheNs,
      };
      if (paid) opts.timeoutMs = paidAkashTimeoutMs();
      const infer = akashInferForTests || inferAkashML;
      return infer(opts);
    };
    const akashAnswer = (modelId, result) => {
      recordSuccess(modelId);
      return {
        content: result.output,
        toolCalls: result.toolCalls || null,
        provider: 'akash-network',
        mock: false,
        resolvedModel: modelId,
        raw: result,
      };
    };
    const akashTruncated = (entry, modelId, result) => {
      logger.warn(
        { hub: 'akash', model: entry.alias, finish_reason: result.finish_reason, usage: result.usage },
        'openai-gateway: max_tokens too small for a reasoning model — not failing over',
      );
      return {
        content: '',
        provider: 'akash-network',
        mock: true,
        resolvedModel: modelId,
        raw: result,
        error: {
          status: 400,
          code: 'max_tokens_too_small',
          message: `akash/${entry.alias} is a reasoning model: max_tokens=${max_tokens} was consumed by `
            + 'internal reasoning before any answer was emitted. Raise max_tokens and retry.',
        },
      };
    };

    let active = cat;
    let activeModel = resolvedModel;
    let result = await runAkash(active);
    if (result.ok) return akashAnswer(activeModel, result);
    // Truncation means the provider worked and the request was under-budgeted.
    // Failing over would bill a second provider for the same mistake, and a mock
    // blaming "transient capacity" hides the real cause — so answer honestly
    // whether or not fallback is allowed.
    if (result.reason === 'truncated') return akashTruncated(active, activeModel, result);

    // One retry, only for an auto route that is not in strict mode, and only
    // onto a later preference whose quote fits the amount already settled.
    const autoRoute = paid && !strict && settledAmount != null && settledAmount !== ''
      && isAutoModelRequest(model, { strict: false })
      && upstreamRetryable(result.reason);
    if (autoRoute) {
      const retry = await nextAffordableAuto(
        models,
        active.id,
        requestShape({ tools, messages }),
        settledAmount,
        priceBody || { messages, max_tokens, tools },
        quoteOpts || {},
      );
      if (retry) {
        recordFailure(active.id, { reason: result.reason });
        active = retry;
        activeModel = retry.id;
        result = await runAkash(active);
        if (result.ok) return akashAnswer(activeModel, result);
        if (result.reason === 'truncated') return akashTruncated(active, activeModel, result);
      }
    }

    // A truncation is the caller's budget, not the provider's health, and is
    // returned above — so anything reaching here is the provider failing us.
    recordFailure(active.id, { reason: result.reason });
    logger.warn(
      { hub: 'akash', model: active.alias, reason: result.reason, fallback: fb },
      'openai-gateway: preferred hub miss',
    );
    if (!fb || paid) {
      return {
        content: '',
        provider: 'akash-network',
        mock: true,
        resolvedModel: activeModel,
        raw: result,
        error: {
          status: 503,
          code: 'provider_unavailable',
          message: `akash/${active.alias} failed (${result.reason}). Set allow_fallback or retry.`,
        },
      };
    }
  }

  // OpenRouter — no mock fallthrough. An upstream error is the answer.
  // The key is the caller's, unless house resale is on and they did not bring one.
  if (cat.hub === 'openrouter') {
    const byok = openrouterMode === 'byok' && openrouterKey;
    const house = openrouterMode === 'house' && openrouterKey && openrouterHouseResaleEnabled();
    if (!byok && !house) {
      return {
        content: '',
        provider: 'openrouter',
        mock: true,
        resolvedModel,
        raw: null,
        error: {
          status: 400,
          code: 'openrouter_key_required',
          message: 'Bring your OpenRouter key on X-OpenRouter-Key (or Authorization on an openrouter/ route). '
            + 'Chit charges the $0.002 receipt. Inference is paid by you to OpenRouter.',
          refundOwed: false,
        },
      };
    }
    const result = await inferOpenRouter({
      model: cat.alias,
      messages,
      max_tokens: capOpenRouterOutputTokens(max_tokens),
      temperature,
      tools,
      tool_choice,
      apiKey: openrouterKey,
      user: openrouterUser,
    });
    if (result.ok) {
      recordSuccess(cat.id);
      return {
        content: result.output,
        toolCalls: result.toolCalls || null,
        provider: 'openrouter',
        mock: false,
        resolvedModel,
        generationId: result.generationId,
        reportedCost: result.reportedCost,
        openrouterBilling: byok ? 'byok' : 'house',
        raw: result.raw,
      };
    }
    recordFailure(cat.id, { reason: result.reason });
    const clientError = result.reason === 'http_400' || result.reason === 'http_404';
    logger.warn(
      { hub: 'openrouter', model: cat.alias, reason: result.reason },
      'openai-gateway: OpenRouter upstream failed',
    );
    return {
      content: '',
      provider: 'openrouter',
      mock: true,
      resolvedModel,
      raw: result,
      error: {
        status: clientError ? 400 : 502,
        code: clientError ? 'model_not_found' : 'provider_unavailable',
        message: `openrouter/${cat.alias} failed (${result.reason}).`,
        refundOwed: true,
      },
    };
  }

  // Optional multi-tier fallthrough (Web2 / other DePIN) when allowed.
  // Paid calls never take the mock echo below.
  if (fb && !paid) {
    let providerConfigured = false;
    try {
      const handler = await getRouterHandler();
      providerConfigured = !!(handler && (
        handler.edgeCloudApiKey || handler.rapidApiKey || handler.mcpEndpoint ||
        handler.akashMnemonic || handler.renderApiKey || handler.awsAccessKeyId ||
        handler.openaiCompatKey || handler.anthropicApiKey || akashmlApiKey()
      ));
      const { ComputeRouter } = await import(
        '../../../packages/circuit-runtime/theta-inference/compute-router.js'
      );
      const router = ComputeRouter.fromHandler(handler);
      const routed = await router.route({
        serviceType: 0,
        requestBody: { model: cat.alias, messages, max_tokens, temperature },
        modelName: cat.id,
        gpuName: 'default',
      });
      if (routed.result) {
        return {
          content: extractContent(routed.result),
          provider: routed.result?._source || routed.source,
          mock: false,
          resolvedModel,
          raw: routed.result,
        };
      }
    } catch (err) {
      logger.warn({ err: err.message, model: resolvedModel }, 'OpenAI gateway: router error');
    }

    const reason = providerConfigured
      ? 'Provider(s) configured but returned no result (likely transient capacity). Retry shortly.'
      : 'No DePIN provider is configured (set THETA_EDGECLOUD_API_KEY, AKASHML_API_KEY, or a fallback tier).';
    const content = `[Chit mock] ${reason} Echoing prompt: ${messagesToText(messages).slice(0, 200)}`;
    return { content, provider: 'mock', mock: true, resolvedModel, raw: { mock: true, providerConfigured, reason } };
  }

  if (paid) {
    return {
      content: '',
      provider: 'mock',
      mock: true,
      resolvedModel,
      raw: { mock: true },
      error: {
        status: 503,
        code: 'provider_unavailable',
        message: 'Preferred hub unavailable.',
      },
    };
  }

  return {
    content: '',
    provider: 'none',
    mock: true,
    resolvedModel,
    raw: {},
    error: {
      status: 503,
      code: 'provider_unavailable',
      message: 'Preferred hub unavailable and allow_fallback=false',
    },
  };
}

async function runImageInference({ model, prompt, allowFallback: fb }) {
  const { models } = await getHubCatalog();
  let modelId = model || 'xfuel/auto';
  if (modelId === 'xfuel/auto' || modelId === 'chit/auto' || modelId === 'auto' || modelId === 'xfuel-auto' || modelId === 'chit-auto') {
    const img = models.find((m) => m.modality === 'image');
    if (!img) {
      return { error: { status: 404, code: 'model_not_found', message: 'No image models in catalog' } };
    }
    modelId = img.id;
  }
  const resolved = resolveCatalogModel(modelId, models);
  if (!resolved.ok) {
    return {
      error: {
        status: 404,
        code: resolved.reason,
        message: resolved.hint || `Model '${resolved.requested}' not found`,
      },
    };
  }
  if (resolved.model.modality !== 'image') {
    return {
      error: {
        status: 400,
        code: 'modality_mismatch',
        message: `${resolved.model.id} is modality=${resolved.model.modality}, expected image`,
      },
    };
  }
  const cat = resolved.model;
  // This model/hub is chat-only — cannot generate images.
  if (cat.hub === 'akash') {
    return {
      error: {
        status: 400,
        code: 'modality_unsupported',
        message: `${cat.id} is chat-only and cannot generate images. GET /v1/models?modality=image for image models.`,
      },
      resolvedModel: cat.id,
    };
  }
  if (!process.env.THETA_EDGECLOUD_API_KEY) {
    if (!fb) {
      return { error: { status: 503, code: 'provider_unavailable', message: 'THETA_EDGECLOUD_API_KEY not set' } };
    }
    return {
      mock: true,
      provider: 'mock',
      resolvedModel: cat.id,
      url: null,
      raw: { reason: 'missing_api_key' },
    };
  }
  const result = await inferEdgeCloud({
    alias: cat.alias,
    prediction: cat.default_prediction,
    input: imageInputFromPrompt({ prompt }),
  });
  if (!result.ok) {
    if (!fb) {
      return {
        error: {
          status: 503,
          code: 'provider_unavailable',
          message: `${cat.id} failed (${result.reason})`,
        },
        resolvedModel: cat.id,
      };
    }
    return { mock: true, provider: 'mock', resolvedModel: cat.id, url: null, raw: result };
  }
  return {
    mock: false,
    provider: 'theta-edgecloud',
    resolvedModel: cat.id,
    url: extractImageUrl(result.output),
    raw: result,
  };
}

async function runTranscriptionInference({ model, audioUrl, allowFallback: fb }) {
  const { models } = await getHubCatalog();
  let modelId = model || 'theta/whisper';
  if (modelId === 'xfuel/auto' || modelId === 'chit/auto' || modelId === 'auto' || modelId === 'xfuel-auto' || modelId === 'chit-auto') {
    const w = models.find((m) => m.modality === 'audio') || models.find((m) => m.alias === 'whisper');
    if (!w) return { error: { status: 404, code: 'model_not_found', message: 'No audio models in catalog' } };
    modelId = w.id;
  }
  const resolved = resolveCatalogModel(modelId, models);
  if (!resolved.ok) {
    return {
      error: {
        status: 404,
        code: resolved.reason,
        message: resolved.hint || `Model '${resolved.requested}' not found`,
      },
    };
  }
  const cat = resolved.model;
  if (cat.modality !== 'audio') {
    return {
      error: {
        status: 400,
        code: 'modality_mismatch',
        message: `${cat.id} is modality=${cat.modality}, expected audio`,
      },
    };
  }
  if (!audioUrl) {
    return { error: { status: 400, code: 'invalid_request', message: 'audio_url (or file URL) is required' } };
  }
  // This model/hub is chat-only — cannot transcribe audio.
  if (cat.hub === 'akash') {
    return {
      error: {
        status: 400,
        code: 'modality_unsupported',
        message: `${cat.id} is chat-only and cannot transcribe audio. GET /v1/models?modality=audio for audio models.`,
      },
    };
  }
  if (!process.env.THETA_EDGECLOUD_API_KEY) {
    if (!fb) {
      return { error: { status: 503, code: 'provider_unavailable', message: 'THETA_EDGECLOUD_API_KEY not set' } };
    }
    return {
      mock: true,
      provider: 'mock',
      resolvedModel: cat.id,
      text: '[Chit mock] transcription — set THETA_EDGECLOUD_API_KEY',
      raw: {},
    };
  }
  const result = await inferEdgeCloud({
    alias: cat.alias,
    prediction: cat.default_prediction,
    input: audioInputFromUrl(audioUrl),
  });
  if (!result.ok) {
    if (!fb) {
      return {
        error: {
          status: 503,
          code: 'provider_unavailable',
          message: `${cat.id} failed (${result.reason})`,
        },
      };
    }
    return { mock: true, provider: 'mock', resolvedModel: cat.id, text: `[mock] ${result.reason}`, raw: result };
  }
  return {
    mock: false,
    provider: 'theta-edgecloud',
    resolvedModel: cat.id,
    text: extractTextOutput(result.output),
    raw: result,
  };
}

/**
 * Say what actually happened, and what would actually help.
 *
 * "Retry" was the wrong advice for the common case: EdgeCloud returns 409 when a
 * service has no worker, and retrying a model with zero published capacity fails
 * the same way every time. When the catalogue already told us there is nothing
 * running, say so and point at a model that is up.
 */
function thetaFailureMessage(cat, reason) {
  if (reason === 'http_409' && typeof cat?.capacity === 'number' && cat.capacity <= 0) {
    return `theta/${cat.alias} has no workers running on Theta EdgeCloud, so it cannot serve `
      + 'this request. This is provider capacity, not an error in your call — retrying will not '
      + 'help. Use xfuel/auto to route to a model that is up, set allow_fallback, or check '
      + '`availability` on GET /v1/models.';
  }
  if (reason === 'http_409') {
    return `theta/${cat.alias} returned 409 after retries — the service is warming or has no `
      + 'worker free. Set allow_fallback to route elsewhere, or retry shortly.';
  }
  return `theta/${cat.alias} failed (${reason}). Set allow_fallback or retry.`;
}

/** Pull assistant text out of the router's OpenAI-shaped result. */
function extractContent(result) {
  if (!result) return '';
  const choice = result.choices?.[0];
  const msg = choice?.message?.content ?? choice?.delta?.content ?? choice?.text;
  if (typeof msg === 'string') return msg;
  // Non-OpenAI tiers use provider-specific envelopes; share the EdgeCloud unwrapper
  // so a partner never sees a JSON blob as assistant content.
  return extractTextOutput(result.output ?? result);
}

// ─── Task registration + async proof (reuses AIListener machinery) ────────────

/**
 * Register a completed inference task so `/task-status`, `/prove-result` and the
 * webhook dispatcher work, then kick off the SP1 settlement proof (async,
 * non-fatal — identical to the M2M `/task-request` path).
 *
 * @returns {{ taskId: string, proverConfigured: boolean }}
 */
async function startTaskProof(task, proveAllowed) {
  if (!task) return;
  task.intent = task.intent || {};
  task.intent.proveAllowed = !!proveAllowed;
  if (!proveAllowed) return;
  let aiListener;
  try {
    aiListener = getAIListener();
  } catch {
    return;
  }
  if (!getSP1Prover() || typeof aiListener._generateTaskProof !== 'function') return;
  await aiListener._generateTaskProof(task).catch((err) => {
    logger.warn({ err: err.message, taskId: task.taskId }, 'OpenAI gateway: async proof failed (non-fatal)');
  });
}

/** Private + Attest: prove synchronously and fail closed without in_proof. */
async function ensureAttestProof(task, privacyCtx) {
  if (!privacyCtx?.privateAttest || !task) return null;
  // Add-on off: never start an Attest proof; the gate below fails closed.
  if (!settlementProofEnabled()) return attestProofGateError(task, privacyCtx);
  task.intent = task.intent || {};
  task.intent.proveAllowed = true;
  task.intent.proofTier = 'settlement';
  task.meta = task.meta || {};
  task.meta.privacyProduct = PRIVACY_PRODUCT_ATTEST;
  task.meta.privacyAttest = 'tier2';
  let aiListener;
  try {
    aiListener = getAIListener();
  } catch {
    return attestProofGateError(task, privacyCtx);
  }
  if (!getSP1Prover() || typeof aiListener._generateTaskProof !== 'function') {
    return attestProofGateError(task, privacyCtx);
  }
  try {
    await aiListener._generateTaskProof(task);
  } catch (err) {
    logger.warn({ err: err.message, taskId: task.taskId }, 'OpenAI gateway: attest proof failed');
    task.sp1Proof = {
      ...(task.sp1Proof || {}),
      error: err.message,
      timestamp: Date.now(),
    };
  }
  return attestProofGateError(task, privacyCtx);
}

async function registerTaskAndProve({
  taskId: providedTaskId,
  model, requestedModel = null, messages, content, provider, toolCalls = null,
  proveAllowed = true, apiKeyHash = null, privateSpend = false,
  privacyProduct = null, privacyAttest = null,
  usage = null, payment = null, deferProve = false,
  status = 'completed', failureReason = null,
  session = null,
  request = null,
  receiptTrack = null,
}) {
  noteHouseRoute('register');
  const taskId = providedTaskId || mintReceiptTaskId();
  let aiListener = null;
  try {
    aiListener = getAIListener();
  } catch {
    // Listener not initialised (e.g. isolated tests). Still build the task — the
    // receipt is signed from it, and a receipt that silently loses its signature
    // when a subsystem is absent is the failure mode this path already had.
  }

  const modelSubstituted = requestedModel
    ? modelSubstitution(requestedModel, model).substituted
    : false;
  const inputHash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(messages)));
  // On a tool call the answer *is* the tool call and `content` is empty, so
  // hashing content alone would attest an empty output for the response the
  // caller actually acts on.
  const outputHash = ethers.keccak256(ethers.toUtf8Bytes(
    toolCalls ? JSON.stringify({ content: content || null, tool_calls: toolCalls }) : (content ?? ''),
  ));
  // Gross is what x402 actually settled when the call was paid. Never the
  // notional accounting amount — a receipt may only report money that moved.
  const grossAmount = payment?.amount || GATEWAY_TASK_AMOUNT;
  const { feeAmount, netAmount, feeBps } = calcFee(grossAmount);

  const task = {
    taskId,
    intent: {
      type: 'inference_request',
      sender: 'openai-gateway',
      amount: grossAmount,
      modelId: model,
      inputHash,
      chain: 'base',
      proofSystem: 'sp1',
      paymentRail: payment ? 'usdc' : 'unmetered',
      paymentRef: payment?.ref || null,
      proveAllowed, // cost gate: false → settle + signed receipt, skip SP1 proof
      ...(requestedModel ? { requestedModel, modelSubstituted } : {}),
    },
    meta: {
      chain: 'base',
      txHash: `gateway-${taskId}`,
      height: 0,
      source: 'openai-gateway',
      provider,
      requestedModel: requestedModel || null,
      apiKeyHash: apiKeyHash || null,
      payerWallet: payment?.payer || session?.payer_wallet || null,
      quotedAmount: payment?.quotedAmount != null ? String(payment.quotedAmount) : null,
      boundSettledAmount: payment?.settledAmount != null
        ? String(payment.settledAmount)
        : (payment?.amount != null ? String(payment.amount) : null),
      payTo: payment?.payTo || null,
      paymentAsset: payment?.asset || null,
      ...(settleAuthNonceHex(payment?.nonce) ? { settleAuthNonce: settleAuthNonceHex(payment.nonce) } : {}),
      issuanceCommitment: payment?.issuance_commitment || null,
      disputeWindow: payment?.dispute_window || null,
      session: session || null,
      agentPubkey: session?.agent_pubkey || null,
      privateSpend: !!privateSpend,
      privacyMode: privateSpend ? 'vendor_blind' : null,
      privacyProduct: privacyProduct || (privateSpend ? 'private_desk' : null),
      privacyAttest: privacyAttest || null,
      ...(receiptTrack === 'v13' || receiptTrack === 'legacy' ? { receiptTrack } : {}),
      ...(requestedModel ? { requestedModel, modelSubstituted } : {}),
      ...(failureReason ? { failureReason } : {}),
    },
    status,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: request && typeof request === 'object' ? request : null,
    feeAmount,
    netAmount,
    feeBps,
    sp1Proof: null,
    // Token counts belong on the task, not only in the HTTP response — /stats
    // aggregates from the durable snapshots, and /v1 is the busiest surface.
    usage,
    outputHash,
    result: { provider, model, outputHash, content_hash: outputHash, usage },
    callbackUrl: null,
    callbackSecret: null,
  };

  noteHouseRoute(task.meta && task.meta.receiptTrack === 'v13' ? 'visible-v13' : 'visible');
  if (!aiListener) return { taskId, proverConfigured: false, proveAllowed, task };

  aiListener.activeTasks.set(taskId, task);

  const proverConfigured = !!getSP1Prover();
  if (!deferProve) await startTaskProof(task, proveAllowed);

  return { taskId, proverConfigured, proveAllowed, task };
}

/** Test hook: mint path used when a `/v1` call has no provided task id. */
export async function registerTaskAndProveForTests(opts) {
  return registerTaskAndProve(opts);
}

/**
 * Measure what a `/v1` call actually cost us, and burn it against the float.
 *
 * `/task-request` has always done this (`_reconcileProviderCogs` in ai-listener);
 * `/v1` never did. So the busiest surface spent real provider money with no
 * record of it anywhere — the float balance overstated by however much unmetered
 * traffic had served, and "what does the free tier cost us" was unanswerable.
 *
 * Mutates `task.meta` before the receipt is built, so `provider_cogs` appears on
 * the `/v1` receipt exactly as on the M2M one. `/v1` stays free (ADR 0006), so
 * the signed cost-plus fields on the paid path (`provider_cogs.actual`,
 * `payment.platform_fee`) are not the product here — `route.provider` still
 * resolves from `task.result.provider` before the COGS record is consulted.
 *
 * @returns {Promise<bigint>} measured COGS in USDC base units; `0n` when the
 *   model has no published rate, in which case nothing is burned and the free
 *   allowance is not charged — under-counting rather than inventing a number.
 */
async function accountForCogs({ task, modelId, usage, provider }) {
  let measured = null;
  try {
    const m = await measureCogs({ modelId, usage });
    if (m.basis === 'measured') measured = m.amount;
  } catch (err) {
    logger.warn({ err: err.message, taskId: task?.taskId }, 'openai-gateway: COGS measurement failed');
  }

  try {
    const { provider: providerId, record } = getFloatManager().reconcileAfterServe({
      actualProvider: provider,
      // `/v1` does not quote, so there is no pre-serve estimate to reconcile
      // against. Measured tokens are the only honest basis here.
      estimated: 0n,
      measured,
    });
    if (task?.meta && record) {
      task.meta.providerCogs = record;
      task.meta.provider = providerId || record.provider;
    }
  } catch (err) {
    logger.error({ err: err.message, taskId: task?.taskId }, 'openai-gateway: COGS burn failed');
  }

  return measured ?? 0n;
}

/**
 * OpenRouter's generation bill arrives after the completion. Start the lookup
 * and return. The chat response is not held for it. A later GET /receipt
 * reads the task once the figures land.
 */
/** OpenRouter's generation id (`gen-…`). Never our `chatcmpl-` id — that 404s at /generation. */
function openRouterGenerationIdOf(inference) {
  const candidates = [inference?.generationId, inference?.raw?.id];
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (!id || id.startsWith('chatcmpl-')) continue;
    return id;
  }
  return null;
}

/** Model string OpenRouter says it served. Distinct from the id the caller sent. */
function openRouterServedModelOf(inference) {
  if (inference?.provider !== 'openrouter') return null;
  const model = inference?.raw?.model;
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  return trimmed || null;
}

function stampOpenRouterServe(task, inference) {
  if (!task || inference?.provider !== 'openrouter') return;
  const generationId = openRouterGenerationIdOf(inference);
  const servedModel = openRouterServedModelOf(inference);
  task.meta = task.meta || {};
  task.meta.openrouter = {
    ...(task.meta.openrouter || {}),
    generation_id: generationId,
    served_model: servedModel,
  };
  if (servedModel) {
    task.result = { ...(task.result || {}), model: servedModel };
    task.intent = task.intent || {};
    task.intent.modelId = servedModel;
  }
}

function stampReportedOpenRouterCost(task, inference) {
  if (!task) return;
  task.meta = task.meta || {};
  const reported = inference?.reportedCost ?? null;
  task.meta.openrouterBilling = 'byok';
  const generationId = openRouterGenerationIdOf(inference);
  task.meta.providerCogs = {
    provider: 'openrouter',
    currency: 'USD',
    basis: 'reported',
    paid_by: 'caller-to-openrouter',
    label: OPENROUTER_CALLER_PAID_LABEL,
    ...(reported != null ? { reported_cost_usd: reported } : {}),
    ...(generationId ? { openrouter_generation: { id: generationId } } : {}),
  };
  task.meta.openrouter = {
    ...(task.meta.openrouter || {}),
    label: OPENROUTER_CALLER_PAID_LABEL,
  };
}

function noteOpenRouterGeneration(task, inference, apiKey) {
  const id = openRouterGenerationIdOf(inference);
  if (!id || inference?.provider !== 'openrouter' || !task || !apiKey) return;
  scheduleOpenRouterCostReconcile({ id, task, apiKey });
}

async function chargeServedInference({
  task, mock, modelId, usage, provider, inference, openrouterApiKey,
}) {
  stampOpenRouterServe(task, inference);
  if (!mock && inference?.openrouterBilling === 'byok') {
    stampReportedOpenRouterCost(task, inference);
    noteOpenRouterGeneration(task, inference, openrouterApiKey);
    return 0n;
  }
  const cogs = mock ? 0n : await accountForCogs({ task, modelId, usage, provider });
  noteOpenRouterGeneration(task, inference, openrouterApiKey);
  return cogs;
}

// ─── Verification receipt ─────────────────────────────────────────────────────

/**
 * The `/v1` receipt.
 *
 * This used to be a hand-rolled object with **no signature field at all**, so the
 * tamper-evident receipt that is the entire product did not exist on the busiest
 * surface — while an inline `xfuel` block that looked authoritative was returned
 * on every call. It is now the canonical receipt from `receipt.js`, signed with
 * the same key over the same canonical payload, with the `/v1` presentation
 * fields layered on top.
 *
 * One signature per task, not two: the object returned here and the one at
 * `/receipt/:task_id` are built from the same task and verify identically, so an
 * SDK verifier does not need to know which surface a receipt came from. Only
 * unsigned presentation fields are added after signing — never a field in
 * `canonicalSignedPayload`.
 */
function lineHex(value, width) {
  if (value == null) return null;
  const raw = String(value).trim().toLowerCase().replace(/^0x/, '');
  if (raw.length !== width * 2 || !/^[0-9a-f]+$/.test(raw)) return null;
  return raw;
}

/** Settle-path payment. Client task.meta is not a source for these fields. */
export function meteringPaymentFromDecision(decision) {
  return {
    ref: decision?.paymentRef,
    amount: decision?.settledAmount,
    quotedAmount: decision?.quotedAmount ?? null,
    settledAmount: decision?.settledAmount,
    payer: decision?.payerWallet,
    payTo: decision?.payTo,
    asset: decision?.asset,
    issuance_commitment: decision?.issuance_commitment || null,
    dispute_window: decision?.dispute_window || null,
    idempotentReplay: decision?.idempotentReplay === true,
    chainId: decision.chainId ?? null,
    nonce: settleAuthNonceHex(decision?.nonce),
    token: decision.token ?? null,
    authorizer: decision.authorizer ?? null,
    observation: decision.observation || null,
    paymentHash: decision.paymentHash || null,
    network: decision.network || null,
    payTo: decision.payTo || null,
  };
}

/** Base house issuance only. Other rails keep the legacy receipt. */
export function isBaseHousePayment(payment) {
  if (!payment || typeof payment !== 'object') return false;
  if (Number(payment.chainId) !== 8453) return false;
  return true;
}

export const houseRouteTrace = [];

export function resetHouseRouteTrace() {
  houseRouteTrace.length = 0;
}

function noteHouseRoute(step) {
  if (testSwitchesOn()) houseRouteTrace.push(step);
}

/** Decide the house route, then register the task. The marker is on the task before it is visible. */
export async function openPaidHouseTask(shell) {
  const houseV13 = admitPaidHouseRoute(process.env, shell.payment);
  const registered = await registerPaidV1Shell({
    ...shell,
    receiptTrack: houseV13 ? 'v13' : 'legacy',
  });
  return { houseV13, registered };
}

/** v13 only when the flags, the rail, the runtime, and W_x all agree. */
export function admitPaidHouseRoute(env, payment) {
  noteHouseRoute('admit');
  const source = env || process.env;
  if (!(issuanceEnabled(source) && mainnetSealerEnabled(source) && storeEnabled(source) && isBaseHousePayment(payment))) {
    return false;
  }
  const runtime = readV13Runtime();
  if (!runtime || !runtime.store || !runtime.caller || !runtime.caller.bookId) return false;
  const payer = payment.payer || payment.from || payment.authorizer;
  return bookAdmits(runtime.store, runtime.caller.bookId, payer).ok === true;
}

export function stampLegacySolana(res, payment) {
  if (!res || typeof res.set !== 'function') return;
  if (!(issuanceEnabled(process.env) && mainnetSealerEnabled(process.env) && storeEnabled(process.env))) return;
  if (isBaseHousePayment(payment)) return;
  const network = String(payment?.network || '');
  const solana = network === 'solana' || network.startsWith('solana:');
  if (!solana) return;
  res.set('x-chit402-receipt-track', 'legacy-solana');
}

function settleHousePayment(payment) {
  if (!payment || typeof payment !== 'object') return null;
  return {
    chainId: payment.chainId,
    token: lineHex(payment.token, 20),
    authorizer: lineHex(payment.authorizer, 20),
    nonce: lineHex(payment.nonce, 32),
    from: lineHex(payment.from, 20) || lineHex(payment.authorizer, 20),
    to: lineHex(payment.to, 20) || lineHex(payment.payTo, 20),
    value: payment.value != null ? payment.value : (payment.settledAmount || payment.amount),
    method: payment.method == null ? 1 : payment.method,
    saltP: lineHex(payment.saltP, 32),
  };
}

function settleHouseObservation(payment) {
  const obs = payment?.observation;
  if (!obs || typeof obs !== 'object') return null;
  return {
    blockNumber: obs.blockNumber,
    finalizedNumber: obs.finalizedNumber,
    blockHash: obs.blockHash,
    blockTime: obs.blockTime,
    txIndex: obs.txIndex,
    localLogIndex: obs.localLogIndex,
    txHash: obs.txHash,
    hourStart: obs.hourStart,
  };
}

function v13TaskForPayment(paymentRef) {
  if (!paymentRef) return null;
  let listener;
  try { listener = getAIListener(); } catch { return null; }
  const tasks = listener && listener.activeTasks;
  if (!tasks || typeof tasks.values !== 'function') return null;
  let found = null;
  for (const task of tasks.values()) {
    if (!task || task.meta?.receiptTrack !== 'v13') continue;
    if (task.intent?.paymentRef !== paymentRef) continue;
    found = task;
  }
  return found;
}

export function rememberV13Target(task, payment, baseUrl, issued) {
  if (!task || typeof task !== 'object') return;
  const settled = settleHousePayment(payment);
  const key = houseAuthorizationKey(settled);
  if (!key || key.ok !== true || typeof key.hex !== 'string' || !/^[0-9a-f]{160}$/.test(key.hex)) return;
  const pendingId = issued && issued.body && typeof issued.body.pending_id === 'string' && /^[0-9a-f]{32}$/.test(issued.body.pending_id)
    ? issued.body.pending_id
    : '';
  if (!/^[0-9a-f]{32}$/.test(pendingId)) return;
  const root = baseUrl ? String(baseUrl).replace(/\/$/, '') : 'http://127.0.0.1';
  const verifyUrl = `${root}/receipt/${pendingId}`;
  task.meta = task.meta || {};
  task.meta.pendingId = pendingId;
  task.meta.v13VerifyUrl = verifyUrl;
  if (typeof task.persistSignatureSnapshot === 'function') task.persistSignatureSnapshot();
}

export async function buildReceipt({
  task, taskId, provider, mock, proverConfigured, proveAllowed = true, mockReason,
  baseUrl = '', privateSpend = false, payment = null, requestedModel = null, resolvedModel = null,
  reqHost = null,
}) {
  const markedV13 = task?.meta?.receiptTrack === 'v13';
  const unmarkedHouse = task?.meta?.receiptTrack == null
    && issuanceEnabled(process.env) && mainnetSealerEnabled(process.env) && storeEnabled(process.env)
    && isBaseHousePayment(payment);
  if (markedV13 || unmarkedHouse) {
    const runtime = readV13Runtime();
    const issued = await issueHouseReceipt({
      env: process.env,
      task,
      receiptOpts: { baseUrl, reqHost },
      baseUrl,
      payment: settleHousePayment(payment),
      observation: settleHouseObservation(payment),
      paymentHash: payment?.paymentHash || null,
      servedDigest: task?.meta?.servedForLine === true && typeof task?.meta?.served?.digest === 'string'
        ? task.meta.served.digest
        : undefined,
      store: runtime?.store,
      dir: runtime?.dir,
      caller: runtime?.caller || null,
      client: runtime?.client,
      send: runtime?.send,
    });
    if (issued?.body?.code === 'house_wallet_refused') {
      // The allowlist refused the payer. One signed legacy receipt is the answer.
      if (task && typeof task === 'object') {
        task.meta = task.meta || {};
        task.meta.receiptTrack = 'legacy';
        if (typeof task.persistSignatureSnapshot === 'function') task.persistSignatureSnapshot();
      }
    } else {
    rememberV13Target(task, payment, baseUrl, issued);
    if (issued?.body?.v === 13) return issued.body;
    const err = new Error('v13 house receipt was not issued');
    err.code = issued?.body?.code || issued?.body?.state || 'verify_failed';
    err.state = issued?.body?.state || null;
    err.finality = issued?.body?.finality || null;
    err.replay = issued?.replay === true;
    if (issued?.body?.pending_id) {
      err.pending_id = issued.body.pending_id;
      err.verify_url = issued.body.verify_url;
    }
    throw err;
    }
  }
  const requestedForSub = requestedModel
    || task?.meta?.requestedModel
    || task?.intent?.requestedModel
    || 'xfuel/auto';
  const sub = modelSubstitution(requestedForSub, resolvedModel);
  if (task) {
    task.meta = { ...(task.meta || {}), modelSubstituted: sub.substituted };
    if (task.intent) task.intent.modelSubstituted = sub.substituted;
  }
  // pending  → proof generating; unavailable → no prover; gated → cost-gated for
  // this key (signed receipt only); skipped → mock response (nothing to prove).
  const proofStatus = mock
    ? 'skipped'
    : !proverConfigured
      ? 'unavailable'
      : !proveAllowed
        ? 'gated'
        : 'pending';
  const verifyUrl = buildVerifyUrl(baseUrl, taskId, { reqHost });

  const signed = task
    ? await buildSignedReceipt(task, {
        baseUrl,
        signingSecret: config.receipts?.signingSecret,
        coSignerSecret: config.receipts?.coSignerSecret,
        viPolicy: config.verifiedInference,
        reqHost,
        agentId: task?.meta?.agentId ?? task?.meta?.agent_id ?? null,
        persistSignature: true,
      })
    : { task_id: taskId, verify_url: verifyUrl, proof: {} };

  const view = mergeReceiptView(signed);
  // The signed session claim is a delegation object or null. Copy only the
  // object. A null claim stays inside the JWS and is not added on the outside.
  // The book possession secret is not this field.
  const signedSession = view.session ?? signed.session ?? null;
  const signedSessionCopy = signedSession && typeof signedSession === 'object' && !Array.isArray(signedSession)
    ? signedSession
    : null;

  return {
    ...signed,
    surface: 'openai-v1',
    compute: {
      provider,
      real: !mock,
      note: mock
        ? `Response is a mock (compute.real=false). ${mockReason || 'No DePIN provider configured — set a provider key to route real compute.'}`
        : `Routed to ${provider} via the Chit provider-agnostic router.`,
    },
    payment: {
      ...view.payment,
      note: task?.meta?.refund?.refund_status === 'owed'
        ? 'USDC moved, but nothing was served. refund_status is owed — this is not a collected receipt.'
        : payment
        ? 'Settled over x402 before the request was served.'
        : 'This call was not charged. /v1 is metered only when X402_METER_V1 is on, and '
          + 'the demo key and X402_METER_V1_EXEMPT_KEYS stay exempt. Unpaid calls draw on a '
          + 'daily provider-cost allowance (FREE_TIER_DAILY_COGS_USD); see provider_cogs for '
          + 'what this one cost to serve.',
    },
    route: {
      ...view.route,
      // What the caller asked for vs what served. Signed model is in issuer_signature.jws.
      // substituted is unsigned, beside requested_model.
      requested: requestedModel || view.route?.requested_model || 'xfuel/auto',
      requested_model: requestedModel || view.route?.requested_model || 'xfuel/auto',
      substituted: modelSubstitution(
        requestedModel || view.route?.requested_model || 'xfuel/auto',
        resolvedModel || view.route?.model,
      ).substituted,
      resolved: resolvedModel || view.route?.model || null,
      model: resolvedModel || view.route?.model || null,
      provider: provider || view.route?.provider || null,
    },
    output: view.output,
    caller_binding: view.caller_binding,
    ...(signedSessionCopy ? { session: signedSessionCopy } : {}),
    agent_pubkey: view.agent_pubkey ?? view.session?.agent_pubkey ?? null,
    delegation_hash: view.delegation_hash ?? view.session?.delegation_hash ?? null,
    session_expiry: view.session_expiry ?? view.session?.session_expiry ?? null,
    parent_receipt_id: view.parent_receipt_id ?? signed.parent_receipt_id ?? null,
    privacy: task
      ? (privacyOf(task) ?? (privateSpend
        ? {
          mode: 'vendor_blind',
          product: 'private_desk',
          label: 'Private Desk',
          trust: 'gateway',
          notes: 'Provider saw gateway-pooled credentials, not end-customer identity. Not prompt-confidential.',
        }
        : null))
      : (privateSpend
        ? {
          mode: 'vendor_blind',
          product: 'private_desk',
          label: 'Private Desk',
          trust: 'gateway',
          notes: 'Provider saw gateway-pooled credentials, not end-customer identity. Not prompt-confidential.',
        }
        : signed.privacy ?? null),
    proof: {
      ...signed.proof,
      status: proofStatus, // pending | unavailable | gated | skipped
      ...(proofStatus === 'gated'
        ? { note: settlementProofEnabled()
          ? 'On-chain proof is cost-gated for this key. Signed receipt above stands; request proving access to generate an SP1 settlement proof.'
          : 'Signed receipt above stands. The on-chain settlement proof add-on is coming soon.' }
        : {}),
      links: {
        status: `/task-status?task_id=${taskId}`,
        proof: `/prove-result?task_id=${taskId}`,
        receipt: verifyUrl,
      },
    },
  };
}

function paidResourceUrl(baseUrl, resourcePath) {
  if (!baseUrl || !resourcePath) return null;
  const path = String(resourcePath).split('?')[0];
  const absPath = path.startsWith('/') ? path : `/${path}`;
  return `${String(baseUrl).replace(/\/$/, '')}${absPath}`;
}

/** Book possession secret. Paid response only. Not a receipt field. */
export const BOOK_SESSION_HEADER = 'x-xfuel-book-session';

const BOOK_SESSION = Symbol('chit402.bookSession');

function stashBookSession(receipt, session) {
  if (!receipt || typeof receipt !== 'object') return;
  if (typeof session !== 'string' || session.length === 0) return;
  Object.defineProperty(receipt, BOOK_SESSION, {
    value: session,
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

function bookSessionOf(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const value = receipt[BOOK_SESSION];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Test-only. Stashes the possession secret the way a paid response does. */
export function stashBookSessionForTests(receipt, session) {
  if (!testSwitchesOn()) {
    throw new Error('book session stash inspection is test-only');
  }
  stashBookSession(receipt, session);
  return receipt;
}

/** SSE `event: xfuel.receipt` data. The receipt object only. */
function xfuelReceiptEventData(receipt) {
  return JSON.stringify(receipt);
}

/** Possession headers. Never copied into the in-memory paid response. */
const POSSESSION_REPLAY_DENY = new Set([
  BOOK_SESSION_HEADER,
  SERVED_HEADER.toLowerCase(),
]);

function possessionReplayHeader(name) {
  return POSSESSION_REPLAY_DENY.has(String(name || '').trim().toLowerCase());
}

const REPLAY_HEADER_NAMES = [
  'payment-response',
  'x-payment-response',
  'x-xfuel-task-id',
  'x-xfuel-provider',
  'x-xfuel-compute-real',
  'x-xfuel-payment-rail',
  'x-xfuel-proof-status',
  'x-xfuel-proof-url',
  'x-xfuel-verify-url',
  'x-xfuel-agent-id',
  'x-chit-requested-model',
  'x-chit-served-model',
  'x-chit-model-substituted',
];

/** Replay tells the caller the session was issued once. Not the secret, and not CORS-exposed. */
const BOOK_SESSION_STATUS_HEADER = 'x-xfuel-book-session-status';
const BOOK_SESSION_ISSUED_ONCE = 'issued_once';

function captureReplayHeaders(res) {
  const headers = {};
  for (const name of REPLAY_HEADER_NAMES) {
    if (possessionReplayHeader(name)) continue;
    const value = res.getHeader(name);
    if (value != null && value !== '') headers[name] = String(value);
  }
  for (const name of Object.keys(headers)) {
    if (possessionReplayHeader(name)) delete headers[name];
  }
  return headers;
}

export function replayHeaderNamesForTests() {
  if (!testSwitchesOn()) return [];
  return REPLAY_HEADER_NAMES.slice();
}

export function captureReplayHeadersForTests(res) {
  if (!testSwitchesOn()) return {};
  return captureReplayHeaders(res);
}

export function deliverStoredPaidForTests(res, stored) {
  if (!testSwitchesOn()) return;
  sendStoredPaidResponse(res, stored);
}

function sendStoredPaidResponse(res, stored) {
  res.status(stored.status || 200);
  res.setHeader('content-type', 'application/json; charset=utf-8');
  for (const [name, value] of Object.entries(stored.headers || {})) {
    if (value == null || possessionReplayHeader(name)) continue;
    res.setHeader(name, value);
  }
  res.setHeader(BOOK_SESSION_STATUS_HEADER, BOOK_SESSION_ISSUED_ONCE);
  return res.end(Buffer.from(stored.bytes, 'utf8'));
}

function heldOpenAiMessage(failure) {
  if (failure.status === 'refund_owed') return 'Refund owed. Do not pay again.';
  if (failure.pending_id) return 'Payment is pending. Do not pay again.';
  return 'Do not pay again.';
}

function unheldOpenAiMessage() {
  return 'Payment could not be settled';
}

function withGuardedRetryable(payload) {
  const code = payload?.body?.code || payload?.body?.error?.code;
  if (!GUARDED_PAID_CODES.has(code) || !payload?.body) return payload;
  payload.body.retryable = false;
  if (!payload.body.code) payload.body.code = code;
  return payload;
}

export function openAiFailurePayload(decision) {
  if (decision?.code === 'not_settled' || decision?.reason === 'not_settled') {
    const pending = decision.pendingId || decision.pending_id || null;
    return withGuardedRetryable({
      status: 409,
      retryAfter: null,
      body: {
        error: {
          message: 'Funds did not move.',
          type: 'server_error',
          code: 'not_settled',
          ...(pending ? { pending_id: pending } : {}),
        },
        code: 'not_settled',
        retryable: false,
        ...(pending ? { pending_id: pending } : {}),
      },
    });
  }
  const view = paymentFailureStatus(decision);
  const failure = paymentFailureBody(decision);
  const held = decision?.holdClass === 'resolvable'
    || decision?.holdClass === 'terminal'
    || typeof decision?.pendingId === 'string' && decision.pendingId.length > 0;
  const message = held ? heldOpenAiMessage(failure) : unheldOpenAiMessage();
  return withGuardedRetryable({
    status: view.status,
    retryAfter: view.retryAfter,
    body: {
      error: {
        message,
        type: 'payment_required',
        code: failure.code,
        ...(failure.pending_id ? { pending_id: failure.pending_id } : {}),
        ...(failure.verify_url ? { verify_url: failure.verify_url } : {}),
        ...(failure.receipt_jws ? { receipt_jws: failure.receipt_jws } : {}),
        ...(failure.status ? { status: failure.status } : {}),
      },
    },
  });
}

function sendOpenAiPaymentResult(res, decision) {
  const payload = openAiFailurePayload(decision);
  setHoldRetryAfter(res, payload.retryAfter);
  res.status(payload.status).json(payload.body);
}

/**
 * The in-flight replay uses the same handle as hold(): the late row for this
 * nonce when one exists, otherwise settle:<network>:<nonce>. It does not
 * mint an inflight-only id.
 */
export function inflightHoldDecision(nonce, network = '', paymentHeader = '') {
  const cfg = { publicBaseUrl: config.service?.publicBaseUrl || '' };
  const store = getActiveChallengeStore() || challengeStore;
  const late = nonce && typeof store?.findLate === 'function' ? store.findLate({ nonce }) : null;
  if (late?.pending_id) {
    const terminal = late.hold_class === 'terminal'
      || late.state === 'mismatch_hold'
      || late.state === 'expired_unresolved';
    return {
      code: 'payment_in_flight',
      reason: 'payment_in_flight',
      holdClass: terminal ? 'terminal' : 'resolvable',
      pendingId: late.pending_id,
      verifyUrl: lateVerifyUrl(cfg, late.pending_id),
      ...(terminal ? {} : { retryAfter: 2 }),
    };
  }
  const net = store?.get?.(nonce)?.network || network || '';
  const opened = openPostSettleHandle(store, {
    key: settleHoldKey(net, nonce),
    holdClass: 'resolvable',
    cfg,
    paymentHash: paymentHeaderDigest(paymentHeader),
  });
  return {
    code: 'payment_in_flight',
    reason: 'payment_in_flight',
    holdClass: 'resolvable',
    pendingId: opened?.pendingId || null,
    verifyUrl: opened?.verifyUrl || null,
    retryAfter: 2,
  };
}

/** Exact bytes from the first fulfillment. Does not run the handler. */
async function maybeServePaidReplay(req, res, metering) {
  if (!metering?.payment?.idempotentReplay) return false;
  const stored = await takeServedReceipt(extractPaymentNonce(req));
  if (stored?.timedOut) {
    sendOpenAiPaymentResult(res, inflightHoldDecision(extractPaymentNonce(req), '', extractPaymentHeader(req).header || ''));
    return true;
  }
  if (!stored?.bytes) {
    res.status(409).json({
      error: {
        message: 'Payment could not be settled',
        type: 'payment_required',
        code: 'payment_replayed',
      },
    });
    return true;
  }
  sendStoredPaidResponse(res, stored);
  return true;
}

export const PAID_REFUND_MESSAGE = 'Payment collected; refund owed. Do not pay again.';

/** Public text for a paid mock result. Never the provider's raw reason. */
const PAID_MOCK_FAILURE_MESSAGE = 'Inference failed after payment was collected.';

/** Remember a non-200 paid body, or drop the slot. A 200 is never stored. */
export function applyPaidBodyIdempotency(req, res, status, body) {
  const code = body?.code || body?.error?.code;
  const moved = typeof body?.payment_ref === 'string' && body.payment_ref.length > 0;
  if (status !== 200 && moved && body?.error
    && !GUARDED_PAID_CODES.has(code) && code !== 'pending_anchor' && code !== 'reorged') {
    body.retryable = false;
    body.error.message = PAID_REFUND_MESSAGE;
  }
  const owed = status !== 200 && storesPaidOutcome(body);
  if (owed) guardPaidFailure(req, res, { status, body, retryAfter: null });
  else if (req) {
    if (!abortUnfinishedPaidIdempotency(req)) forgetPaidHandle(req);
  }
  return owed;
}

function finishPaidBody(res, req, status, body, receipt, opts = null) {
  const keepSlot = opts != null && opts.keepSlot === true;
  if (!keepSlot) applyPaidBodyIdempotency(req, res, status, body);
  const bytes = Buffer.from(JSON.stringify(body));
  const nonce = req ? extractPaymentNonce(req) : null;
  if (nonce) {
    commitServedReceipt(nonce, {
      bytes: bytes.toString('utf8'),
      signature: receipt?.issuer_signature?.jws || null,
      taskId: receipt?.task_id || body?.xfuel?.task_id || body?.task_id || null,
      status,
      headers: captureReplayHeaders(res),
    });
  }
  res.status(status);
  res.setHeader('content-type', 'application/json; charset=utf-8');
  return res.end(bytes);
}

async function sendPendingCompletion(res, req, metering, envelope, task, completion) {
  const handle = {
    pending_id: envelope?.pending_id,
    verify_url: envelope?.verify_url,
    payment_ref: metering?.payment?.ref,
  };
  try {
    rememberPaidHandle(req, handle);
  } catch { /* the keyed call falls back to the 202 hold below */ }
  // A handle-write failure on a keyed call falls back to the 202 hold, which is money-safe.
  if (paidIdempotencyArmed(req) && paidHandleStored(req) !== true) {
    clearServedSalt(task);
    return false;
  }
  await releaseServedSalt(res, task, envelope);
  try {
    if (metering?.payment?.ref) {
      await setX402PaymentResponseHeaders(res, {
        ref: metering.payment.ref,
        network: metering.payment.network,
        payer: null,
      });
    }
  } catch { /* the body still goes out; no receipt headers are set */ }
  return finishPaidBody(res, req, 200, { ...completion, chit402_pending: envelope }, null, { keepSlot: true });
}

async function setReceiptHeaders(res, receipt, resourceUrl = null) {
  const view = mergeReceiptView(receipt);
  res.setHeader('x-xfuel-task-id', receipt.task_id);
  if (receipt.compute?.provider) res.setHeader('x-xfuel-provider', receipt.compute.provider);
  if (receipt.compute) res.setHeader('x-xfuel-compute-real', String(receipt.compute.real));
  res.setHeader('x-xfuel-payment-rail', view.payment?.rail || 'usdc');
  res.setHeader('x-xfuel-proof-status', receipt.proof.status);
  res.setHeader('x-xfuel-proof-url', receipt.proof.links.proof);
  if (receipt.verify_url) res.setHeader('x-xfuel-verify-url', receipt.verify_url);
  applyRequestSaltHeader(res, receipt);
  if (receipt.agent_id != null) res.setHeader('x-xfuel-agent-id', String(receipt.agent_id));
  const bookSession = bookSessionOf(receipt);
  if (bookSession) res.setHeader(BOOK_SESSION_HEADER, bookSession);
  if (receipt.openrouter?.generation_id) {
    res.setHeader('X-OpenRouter-Generation-Id', receipt.openrouter.generation_id);
  }
  // x402 clients (and Agent402 seller-payability) treat a paid response as
  // unsettled unless it carries the settlement receipt header. Both names:
  // v2 PAYMENT-RESPONSE, v1 X-PAYMENT-RESPONSE.
  const refundOwed = receipt.refund?.refund_status === 'owed';
  // A refund-owed receipt is not collected spend, but the client must still see
  // the settlement header or it will retry and charge the payer again.
  if (view.payment?.ref && (view.payment.collected !== false || refundOwed)) {
    await setX402PaymentResponseHeaders(res, {
      ref: view.payment.ref,
      network: view.payment.network,
      payer: view.caller_binding?.payer_wallet || null,
      resourceUrl,
    });
  }
}

/**
 * On collected settle: append hub/model/amount under a bookable agent_id.
 * The possession session is returned once on `x-xfuel-book-session`, not on
 * a payment replay, not on the receipt object, and not on public GET /receipt.
 * A lost first response is recovered by wallet signature. agent_id stays on
 * `x-xfuel-agent-id`. Do not wait for POST /v1/agents/register.
 */
async function withBookSpend(receipt, {
  ledger, registry, agentId = null, intentId = null, attemptIndex = null, payer = null,
  settleRecord = null,
} = {}) {
  if (!ledger || !registry || !receipt?.payment?.collected || !receipt?.payment?.ref) {
    return receipt;
  }
  const settledPayer = payer
    || receipt?.caller_binding?.payer_wallet
    || receipt?.payment?.payer
    || null;
  try {
    const recorded = await recordCollectedSpend(receipt, {
      ledger,
      registry,
      agentId,
      intentId,
      attemptIndex,
      payer: settledPayer,
      // Settle already appended this task. Closing that row is the first
      // collect. A replay event was already noted when settleRecord says so.
      closeSettle: true,
      noteReplay: settleRecord?.idempotent_replay !== true,
    });
    if (!recorded.ok) {
      logger.warn(
        { reason: recorded.reason, code: recorded.code, taskId: receipt.task_id },
        'openai-gateway: UsageSettled append failed',
      );
      return receipt;
    }
    const next = {
      ...receipt,
      agent_id: recorded.agent_id,
      book_seq: recorded.entry?.seq ?? null,
      prev_row_hash: recorded.entry?.prev_hash ?? null,
      row_hash: recorded.entry?.row_hash ?? null,
      book_chain: recorded.entry?.book_chain || null,
      receipt_lane: recorded.entry
        ? await receiptLaneForEntry(recorded.entry, { tree: getReceiptMerkleTree() })
        : null,
      settlement_status: recorded.settlement_status || 'settled',
      idempotent_replay: recorded.idempotent_replay === true,
      replay_of: recorded.replay_of || null,
      usage_settled: {
        agent_id: recorded.agent_id,
        hub: recorded.entry.hub,
        model: recorded.entry.model,
        amount: recorded.entry.amount,
        settlement_status: recorded.settlement_status || 'settled',
        idempotent_replay: recorded.idempotent_replay === true,
        replay_of: recorded.replay_of || null,
      },
    };
    stashBookSession(next, recorded.session);
    bindRequestSalt(next, receipt);
    return next;
  } catch (err) {
    if (err?.code === 'persist_failed') throw err;
    logger.warn({ err: err.message, taskId: receipt.task_id }, 'openai-gateway: UsageSettled append threw');
    return receipt;
  }
}

/**
 * Write UsageSettled at x402 settle time so a book row exists even if inference fails later.
 * Export reads ledger rows only — not live wallet scrape.
 */
export async function writeSettleBookRow({
  taskId, payment, model, req, ledger, registry, boundSession, agentId = null,
  issuanceCommitment = null,
  disputeWindow = null,
  receiptTrack = null,
}) {
  if (!ledger || !registry || !payment?.ref) return null;
  const bookable = agentId != null && typeof registry.get === 'function'
    ? registry.get(agentId)
    : resolveBookableAgent(req, registry);
  const resolvedAgentId = bookable?.agent_id ?? agentId ?? null;
  const intentMeta = req ? extractIntentMeta(req) : {};
  const intentFields = resolveIntentFields(intentMeta, ledger, resolvedAgentId);
  const echoModel = model || 'xfuel/auto';
  try {
    const recorded = await recordSettleBookRow({
      taskId,
      paymentRef: payment.ref,
      amount: payment.amount,
      payer: payment.payer || boundSession?.payer_wallet || null,
      model: echoModel,
      hub: echoModel.includes('/') ? echoModel.split('/')[0] : null,
      ledger,
      registry,
      agentId: resolvedAgentId,
      intentId: intentFields.intent_id,
      attemptIndex: intentFields.attempt_index,
      issuanceCommitment: issuanceCommitment ?? payment?.issuance_commitment ?? null,
      disputeWindow: disputeWindow ?? payment?.dispute_window ?? null,
      receiptTrack,
      authNonce: batchTxSettlementEnabled() ? (payment?.nonce || null) : null,
    });
    if (!recorded.ok) {
      logger.warn(
        { reason: recorded.reason, code: recorded.code, taskId, paymentRef: payment.ref },
        'openai-gateway: settle-time UsageSettled append failed',
      );
      return null;
    }
    return recorded;
  } catch (err) {
    if (err?.code === 'persist_failed') throw err;
    logger.warn({ err: err.message, taskId }, 'openai-gateway: settle-time UsageSettled append threw');
    return null;
  }
}

/**
 * Register a paid /v1 task immediately after x402 settlement so a downstream
 * failure never leaves money moved with no durable task or public receipt.
 */
export async function registerPaidV1Shell({
  taskId, payment, model, messages, apiKeyHash, privateSpend, privacyProduct = null,
  privacyAttest = null, session = null, requestedModel = null,
  req = null, resourcePath = '/v1/chat/completions',
  receiptTrack = null,
}) {
  const request = req ? clientRequestForRefusal(req, resourcePath) : null;
  if (request) {
    delete request.payer;
    if (payment?.payer) request.payer = String(payment.payer);
  }
  return await registerTaskAndProve({
    taskId,
    model: model || 'xfuel/auto',
    requestedModel,
    messages,
    content: '',
    provider: null,
    proveAllowed: false,
    deferProve: true,
    apiKeyHash,
    privateSpend,
    privacyProduct,
    privacyAttest,
    payment,
    session,
    request,
    status: 'processing',
    receiptTrack,
  });
}

/**
 * When inference or receipt assembly fails after USDC settled, still return a
 * signed receipt and a non-500 status. Never swallow collected payment as
 * a generic server_error without task_id / payment.ref.
 */
/**
 * Unknown model, or an OpenRouter preflight error, before x402 settle.
 * @returns {Promise<object|null>} resolved preflight, or null if the response was sent
 */
async function rejectIfUnroutable(res, body, access, { strict = false } = {}) {
  const pre = await preflightBeforeSettle(body, { access, strict });
  if (pre.ok) return pre;
  res.status(pre.status).json({
    error: {
      message: pre.message,
      type: pre.status >= 500 ? 'server_error' : 'invalid_request_error',
      code: pre.code,
    },
  });
  return null;
}

function stampServedRoute(task, { requested, served, provider }) {
  if (!task) return;
  task.meta = task.meta || {};
  if (requested) task.meta.requestedModel = requested;
  if (served) {
    task.intent = task.intent || {};
    task.intent.modelId = served;
  }
  task.result = {
    ...(task.result || {}),
    ...(provider ? { provider } : {}),
    ...(served ? { model: served } : {}),
  };
  if (provider) task.meta.provider = provider;
}

/**
 * The settle-time book row names the model routed before inference. After a
 * retry the receipt names the model that served (or last failed). Point the
 * row at that same id so GET book and the receipt agree.
 */
function alignBookedModel(settleRecord, servedModel, ledger) {
  const entry = settleRecord?.entry;
  const served = servedModel != null ? String(servedModel) : '';
  if (!entry || !served) return;
  // A model replay would drop stays on the booked id in this process too.
  if (!bookStateTextOk(served)) return;
  const taskId = entry.task_id;
  if (ledger && taskId) {
    try {
      const aligned = alignRowModel(ledger, taskId, served);
      if (aligned) return;
    } catch (err) {
      if (err?.code !== 'persist_failed') throw err;
      logger.error({ code: 'model_state_persist_failed' }, 'book model state was not durable');
    }
  }
  entry.model = served;
  if (served.includes('/')) entry.hub = served.split('/')[0] || entry.hub;
}

async function respondPaidV1Failure(res, {
  task, taskId, payment, baseUrl, privateSpend = false,
  statusCode = 503, message, code = 'inference_failed',
  requestedModel = null, resolvedModel = null, provider = null,
  refundOwed = false,
  ledger = null, registry = null, agentId = null, req = null,
  settleRecord = null,
}) {
  stampPaidFailureModel(res, requestedModel, resolvedModel);
  alignBookedModel(settleRecord, resolvedModel, ledger);
  if (task) {
    task.status = 'failed';
    task.updatedAt = Date.now();
    if (resolvedModel) {
      task.intent = task.intent || {};
      task.intent.modelId = resolvedModel;
    }
    if (requestedModel) {
      task.meta = { ...(task.meta || {}), requestedModel: task.meta?.requestedModel || requestedModel };
      task.intent = task.intent || {};
      task.intent.requestedModel = task.intent.requestedModel || requestedModel;
    }
    if (message) task.meta = { ...(task.meta || {}), failureReason: message };
    if (requestedModel) task.meta = { ...(task.meta || {}), requestedModel };
    if (resolvedModel || provider) {
      task.result = {
        ...(task.result || {}),
        ...(provider ? { provider } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
      };
      if (provider) task.meta.provider = provider;
    }
    if (refundOwed) markRefundOwed(task, { reason: code, provider });
  }
  let refund = null;
  if (payment?.ref && servedNothing(task)) {
    refund = {
      refund_status: 'owed',
      amount: String(payment.amount || task?.intent?.amount || '0'),
      payer: payment.payer || task?.meta?.payerWallet || null,
      payment_ref: payment.ref,
    };
    if (task) {
      const prev = task.meta?.refund && typeof task.meta.refund === 'object' ? task.meta.refund : {};
      task.meta = { ...(task.meta || {}), refund: { ...prev, ...refund } };
    }
    let refundSaved = false;
    for (let attempt = 0; attempt < 2 && !refundSaved; attempt += 1) {
      try {
        markUsageRefundOwed(ledger, {
          taskId,
          amount: refund.amount,
          payer: refund.payer,
          paymentRef: refund.payment_ref,
        });
        refundSaved = true;
      } catch (err) {
        if (err?.code !== 'persist_failed') throw err;
        noteRefundPersistFailure();
        if (attempt === 0) continue;
        // The append did not land. Keep the in-memory mark so this response
        // still carries the failure receipt. A restart will not see it.
        logger.error({ code: 'refund_state_persist_failed' }, 'book refund state was not durable');
        applyRefundOwedMemory(ledger, {
          taskId,
          amount: refund.amount,
          payer: refund.payer,
          paymentRef: refund.payment_ref,
        });
      }
    }
  }
  const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
  const reuseId = resolvePaidClaimAgent({
    settleAgentId: settleRecord?.agent_id ?? agentId,
    sessionAgentId: resolveBookableAgent(req, registry)?.agent_id ?? null,
    taskAgentId: task?.meta?.agentId ?? null,
    paymentRef: payment?.ref || task?.intent?.paymentRef || null,
    taskId,
    ledger,
    registry,
  });
  if (reuseId != null && task) {
    task.meta = task.meta || {};
    task.meta.agentId = reuseId;
  }
  let receipt = await buildReceipt({
    task,
    taskId,
    provider: provider || task?.meta?.provider || 'none',
    mock: true,
    proverConfigured: !!getSP1Prover(),
    proveAllowed: false,
    mockReason: message,
    baseUrl,
    privateSpend,
    payment,
    requestedModel,
    resolvedModel,
    reqHost,
  });
  const intentMeta = req ? extractIntentMeta(req) : {};
  const intentFields = resolveIntentFields(intentMeta, ledger, reuseId);
  receipt = await withBookSpend(receipt, {
    ledger,
    registry,
    agentId: reuseId,
    intentId: intentFields.intent_id,
    attemptIndex: intentFields.attempt_index,
    settleRecord,
  });
  // A refund-owed receipt is not collected, so the book write above no-ops.
  // The settle row already issued the possession session. Return that once,
  // still outside the receipt object.
  if (!bookSessionOf(receipt) && typeof settleRecord?.session === 'string') {
    stashBookSession(receipt, settleRecord.session);
  }
  await setReceiptHeaders(res, receipt, paidResourceUrl(baseUrl, req?.path));
  return finishPaidBody(res, req, statusCode, {
    error: {
      message: message || 'Inference could not be completed after payment was collected.',
      type: statusCode >= 500 ? 'server_error' : 'invalid_request_error',
      code,
    },
    task_id: taskId,
    payment_ref: payment?.ref || null,
    xfuel: receipt,
  }, receipt);
}

/**
 * Metering threw after handshake — respond without a bare 500 when we already
 * know payment moved (should be rare; settlement path is defensive).
 */
async function respondMeteringFailure(res, { taskId, payment, task, baseUrl, privateSpend = false, ledger = null, registry = null, req = null }) {
  if (payment?.ref) {
    return await respondPaidV1Failure(res, {
      task, taskId, payment, baseUrl, privateSpend,
      statusCode: 503,
      message: 'Payment was collected but the gateway could not finish processing this request.',
      code: 'post_settle_processing_failed',
      ledger,
      registry,
      req,
    });
  }
  return res.status(503).json({
    error: {
      message: 'Payment processing could not be completed. Retry with a fresh 402 challenge.',
      type: 'server_error',
      code: 'payment_processing_failed',
    },
    task_id: taskId,
  });
}

// ─── Bearer → X-API-Key shim ──────────────────────────────────────────────────

/**
 * OpenAI clients send `Authorization: Bearer <key>`; XFuel auth expects
 * `X-API-Key`. Map the bearer token onto x-api-key when the latter is absent so
 * a plain OpenAI client authenticates unchanged.
 */
function bearerToApiKey(req, _res, next) {
  if (!req.headers['x-api-key']) {
    const auth = req.headers['authorization'];
    if (auth && /^Bearer\s+/i.test(auth)) {
      req.headers['x-api-key'] = auth.replace(/^Bearer\s+/i, '').trim();
    }
  }
  next();
}

// ─── Error-shape normalizer ───────────────────────────────────────────────────

/** Map an HTTP status onto the OpenAI `error.type` vocabulary. */
function openAiErrorType(status) {
  if (status === 429) return 'rate_limit_error';
  if (status === 401 || status === 403) return 'authentication_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

/**
 * Shared M2M middleware (auth, rate limit, 404) answers with XFuel's flat shape
 * `{ error: "code", message }`. OpenAI client libraries expect the nested
 * `{ error: { message, type, code } }` and throw opaquely on anything else, so
 * rewrite flat error bodies for /v1 responses only.
 */
export function openAiErrorShape(_req, res, next) {
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 && body && typeof body.error === 'string') {
      return sendJson({
        error: {
          message: body.message || body.error,
          type: openAiErrorType(res.statusCode),
          code: body.error,
          param: null,
        },
      });
    }
    return sendJson(body);
  };
  next();
}

// ─── Route registration ───────────────────────────────────────────────────────

/**
 * Register the OpenAI-compatible routes on an Express app.
 *
 * @param {import('express').Express} app
 * @param {{ rateLimit: Function, authenticate: Function }} mw  shared middleware
 */
/**
 * Buyer-facing price for one catalogue row.
 *
 * `xfuel/auto` is quoted as unpriceable on purpose. It is an alias that resolves
 * per request — agent-shaped work goes to GLM-5.2, short completions to Llama —
 * and those differ by more than 10x. Publishing either number would be wrong for
 * roughly half of all traffic, and the rate card's own default row is the one
 * `xfuel/auto` never actually gets priced at (see `DEFAULT_RATE_CARD`).
 */
function priceForCatalogModel(m) {
  if (!m) return null;
  if (m.hub === 'openrouter' && m.access !== 'house') {
    return {
      basis: 'byok_receipt',
      currency: 'USDC',
      min_charge_usd: 0.002,
      fee_bps: 0,
      price_per_million: null,
      access: 'byok',
      note: 'Bring your OpenRouter key, get a Chit receipt for every call. '
        + 'Chit charges the $0.002 receipt. Inference is paid by the caller to OpenRouter.',
    };
  }
  if (m.hub === 'xfuel') {
    const { provider_cost_per_million: _cost, ...base } = publishedPrice(null, null) || {};
    return {
      ...base,
      price_per_million: null,
      note: 'Alias — resolved to a concrete model per request on request shape, so the rate '
        + 'is whichever model serves. Call POST /task-quote, or name a hub model to see its '
        + 'price here.',
    };
  }
  return publishedPrice(m.id, rateForModel(m));
}

export const PENDING_ANCHOR_HOLD_MESSAGE = 'Payment accepted. Receipt pending anchor. Do not pay again.';

const V13_HOOK_CODES = new Set([
  'v13_boot_refused',
  'v13_flag_invalid',
  'settle_unconfirmed',
  'verify_failed',
  'settle_pending',
  'gateway_not_configured',
  'pending_anchor',
  'refund_owed',
  'house_wallet_refused',
  'intake_not_booked',
  'intake_unavailable',
]);

/**
 * Retryable JSON after a paid buildReceipt throw.
 * Does not call buildReceipt again and does not open a hold.
 */
export function v13PaidHookFailure(err, payment) {
  const raw = err?.code;
  if (raw === 'house_wallet_refused') return { legacy: true, status: 200, body: { code: 'house_wallet_refused' }, retryAfter: null };
  const pendingId = typeof err?.pending_id === 'string' && err.pending_id ? err.pending_id : null;
  if (raw === 'refund_owed' || err?.state === 'refund_owed') {
    const body = {
      error: { code: 'refund_owed', type: 'server_error' },
      code: 'refund_owed',
      state: 'refund_owed',
      status: 'refund_owed',
      retryable: false,
    };
    if (payment?.ref) body.payment_ref = payment.ref;
    if (pendingId) {
      body.pending_id = pendingId;
      body.verify_url = err.verify_url || null;
    }
    return { status: 409, body, retryAfter: null };
  }
  if (raw === 'not_settled' || err?.state === 'not_settled') {
    const body = {
      error: { code: 'not_settled', type: 'server_error' },
      code: 'not_settled',
      state: 'not_settled',
      retryable: false,
      finality: err?.finality === 'final' ? 'final' : 'pending',
    };
    if (payment?.ref) body.payment_ref = payment.ref;
    if (pendingId) {
      body.pending_id = pendingId;
      body.verify_url = err.verify_url || null;
    }
    return { status: 409, body, retryAfter: null };
  }
  if (raw === 'pending_anchor' || err?.state === 'pending_anchor' || raw === 'reorged' || err?.state === 'reorged') {
    const body = {
      error: {
        code: 'pending_anchor',
        type: 'pending_anchor',
        message: PENDING_ANCHOR_HOLD_MESSAGE,
      },
      code: 'pending_anchor',
      message: PENDING_ANCHOR_HOLD_MESSAGE,
      state: err?.state === 'reorged' ? 'reorged' : 'pending_anchor',
      retryable: false,
      finality: err?.finality === 'final' ? 'final' : 'pending',
    };
    if (payment?.ref) body.payment_ref = payment.ref;
    if (pendingId) {
      body.pending_id = pendingId;
      body.verify_url = err.verify_url || null;
    }
    return { status: 202, body, retryAfter: 30 };
  }
  if (raw === 'intake_not_booked') {
    const collect = 'Payment collected; the receipt is not ready yet. Resending the same payment header may return it for a short time and never charges again. Do not pay again.';
    const body = {
      error: { code: 'intake_not_booked', type: 'server_error', message: collect },
      code: 'intake_not_booked',
      message: collect,
      retryable: false,
      paid: true,
    };
    if (payment?.ref) body.payment_ref = payment.ref;
    return { status: 503, body, retryAfter: 1 };
  }
  if (raw === 'intake_unavailable') {
    const body = {
      error: { code: 'intake_unavailable', type: 'server_error' },
      code: 'intake_unavailable',
      retryable: false,
      paid: true,
    };
    if (payment?.ref) body.payment_ref = payment.ref;
    return { status: 503, body, retryAfter: null };
  }
  const code = V13_HOOK_CODES.has(raw) ? raw : 'verify_failed';
  const body = {
    error: { code, type: 'server_error' },
    code,
    retryable: pendingId ? false : true,
  };
  if (payment?.ref) body.payment_ref = payment.ref;
  if (pendingId) {
    body.pending_id = pendingId;
    body.verify_url = err.verify_url || null;
    body.state = 'refund_owed';
    body.status = 'refund_owed';
    body.code = 'refund_owed';
    body.error = { code: 'refund_owed', type: 'server_error' };
    return { status: 409, body, retryAfter: null };
  }
  return { status: 503, body, retryAfter: null };
}

export function registerOpenAIRoutes(app, {
  rateLimit, authenticate, isAuthorised, ledger = null, registry = null,
  sessionStore = null, bookPolicy = null, spendHolds = null,
} = {}) {
  loadPendingStatementFlag(process.env);
  loadServedLegacyFlag(process.env);
  // Base middleware chain for all /v1 routes (no auth — that's route-specific)
  const baseChain = [openAiErrorShape, bearerToApiKey, rateLimit].filter(Boolean);
  // Routes that require authentication use the full chain
  const authChain = [...baseChain, authenticate].filter(Boolean);

  // /v1/models is the seat catalog — public, no key. Images/audio stay keyed.
  // /v1/chat/completions + /a2a-message: NO auth middleware — 402 without x402 payment
  app.use('/v1/models', ...baseChain);
  app.use('/v1/images', ...authChain);
  app.use('/v1/audio', ...authChain);
  app.use('/v1/chat', ...baseChain);

  const bookSpend = async (req, settleRecord, task, build) => {
    const sessionAgent = resolveBookableAgent(req, registry);
    const agentId = resolvePaidClaimAgent({
      settleAgentId: settleRecord?.agent_id ?? null,
      sessionAgentId: sessionAgent?.agent_id ?? null,
      taskAgentId: task?.meta?.agentId ?? task?.meta?.agent_id ?? null,
      paymentRef: task?.intent?.paymentRef || null,
      taskId: task?.taskId || null,
      ledger,
      registry,
    });
    if (agentId != null && task) {
      task.meta = task.meta || {};
      task.meta.agentId = agentId;
    }
    const receipt = typeof build === 'function' ? await build() : await build;
    const intentMeta = req ? extractIntentMeta(req) : {};
    const intentFields = resolveIntentFields(intentMeta, ledger, agentId);
    const recorded = await withBookSpend(receipt, {
      ledger,
      registry,
      agentId,
      intentId: intentFields.intent_id,
      attemptIndex: intentFields.attempt_index,
      settleRecord,
    });
    if (task && recorded?.settlement_status) {
      task.meta = task.meta || {};
      task.meta.bookView = {
        settlement_status: recorded.settlement_status,
        idempotent_replay: recorded.idempotent_replay === true,
        replay_of: recorded.replay_of || null,
        usage_settled: recorded.usage_settled || null,
      };
    }
    return recorded;
  };

  // A hook throw after payment. respondPaidV1Failure calls buildReceipt again.
  function setPaidRetryAfter(res, failure) {
    if (failure.retryAfter != null) res.set('Retry-After', String(failure.retryAfter));
  }

  async function paidReceipt(req, res, metering, settleRecord, task, build) {
    try {
      return await bookSpend(req, settleRecord, task, build);
    } catch (err) {
      const failure = v13PaidHookFailure(err, metering?.payment || null);
      if (failure.legacy === true && task) {
        task.meta = task.meta || {};
        task.meta.receiptTrack = 'legacy';
        try {
          return await bookSpend(req, settleRecord, task, build);
        } catch (again) {
          const second = v13PaidHookFailure(again, metering?.payment || null);
          setPaidRetryAfter(res, second);
          guardPaidFailure(req, res, second);
          res.status(second.status).json(second.body);
          return null;
        }
      }
      const pending = await prepareHousePendingCompletion({ req, err, failure });
      if (pending && pending.envelope) return { chit402Pending: pending.envelope, pendingHold: failure };
      return sendHouseHold(res, req, failure);
    }
  }

  function sendHouseHold(res, req, failure) {
    const code = failure.body && failure.body.code;
    if (
      code === 'pending_anchor'
      || code === 'not_settled'
      || code === 'refund_owed'
      || code === 'intake_not_booked'
      || code === 'intake_unavailable'
      || failure.status === 202
      || failure.status === 409
    ) {
      abortServedReceipt(extractPaymentNonce(req));
    }
    setPaidRetryAfter(res, failure);
    guardPaidFailure(req, res, failure);
    res.status(failure.status).json(failure.body);
    return null;
  }

  async function plainReceipt(res, build) {
    try {
      return await build();
    } catch (err) {
      const failure = v13PaidHookFailure(err, null);
      setPaidRetryAfter(res, failure);
      guardPaidFailure(null, res, failure);
      res.status(failure.status).json(failure.body);
      return null;
    }
  }

  // ── GET /v1/models ───────────────────────────────────────────────────────
  app.get('/v1/models', async (req, res) => {
    try {
      const modality = typeof req.query.modality === 'string' ? req.query.modality : null;
      const { models, source } = await getHubCatalog();
      const body = toOpenAIList(models, { modality, priceFor: priceForCatalogModel });
      res.setHeader('x-xfuel-catalog-source', source);
      res.json(body);
    } catch (err) {
      logger.error({ err: err.message }, 'GET /v1/models failed');
      res.status(500).json({
        error: { message: 'catalog unavailable', type: 'server_error', code: null },
      });
    }
  });

  // ── GET /v1/models/:id (supports hub/alias via two path segments) ───────────
  async function getModelById(req, res, id) {
    const { models } = await getHubCatalog();
    const resolved = resolveCatalogModel(id, models);
    if (!resolved.ok) {
      return res.status(400).json({
        error: {
          message: resolved.hint || `The model '${id}' does not exist`,
          type: 'invalid_request_error',
          code: resolved.reason || 'model_not_found',
          ...(resolved.available ? { available: resolved.available } : {}),
        },
      });
    }
    const m = resolved.model;
    const pricing = priceForCatalogModel(m);
    return res.json({
      id: m.id,
      object: 'model',
      created: m.created,
      owned_by: m.owned_by,
      hub: m.hub,
      alias: m.alias,
      name: m.name,
      modality: m.modality,
      default_prediction: m.default_prediction,
      ...(pricing ? { pricing } : {}),
    });
  }
  app.get('/v1/models/:hub/:alias', async (req, res) => await getModelById(req, res, `${req.params.hub}/${req.params.alias}`));
  app.get('/v1/models/:id', async (req, res) => await getModelById(req, res, req.params.id));

  async function maybeMeterUnauthChat(req, res, resourcePath = '/v1/chat/completions') {
    const badKey = malformedIdempotencyKey(req);
    if (badKey) {
      res.status(badKey.status).json(badKey.body);
      return { halted: true };
    }
    const { header: paymentHeader } = extractPaymentHeader(req);
    const taskId = mintReceiptTaskId();
    let metering = { halted: false, payment: null };
    if (!paymentHeader) {
      metering = await meterV1Request(req, res, {
        taskId, isAuthorised, resourcePath, ledger, registry, bookPolicy, spendHolds,
      });
      if (metering.meteringError) {
        return await respondMeteringFailure(res, {
          taskId,
          payment: metering.payment,
          task: null,
          baseUrl: baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts),
          ledger,
          registry,
          req,
        });
      }
    }
    return { halted: metering.halted, taskId, metering, paymentHeader };
  }

  /**
   * Shared paid-chat handler for POST /v1/chat/completions and POST /a2a-message.
   * Same floor, rails, receipt, and UsageSettled row — only the 402 resource URL differs.
   */
  async function handlePaidChatPost(req, res, resourcePath = '/v1/chat/completions') {
    // Unauth probes (no payment) must 402 before body validation so x402scan
    // can list this route. A payment header still waits until after validation
    // so we never settle then 400 (Bankr 2026-08-21). GET uses the same helper
    // so probes match POST {}.
    // A named model with no route, strict alias refusal, and an OpenRouter row
    // with no key while house resale is off, fail closed before that 402.
    // Syntactic rejects (streaming tools) still win so the caller sees that error first.
    const gated = await gateNamedModel(req, res, isAuthorised);
    if (gated.halted) return undefined;
    const strict = gated.strict;
    let { halted, taskId, metering, paymentHeader } = await maybeMeterUnauthChat(req, res, resourcePath);
    if (halted) return undefined;

    const { model, messages, max_tokens, temperature, stream, tools, tool_choice } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: { message: '`messages` must be a non-empty array', type: 'invalid_request_error', param: 'messages', code: null },
      });
    }
    // A tool-calling conversation carries two shapes this used to reject outright:
    // an assistant turn with `content: null` and `tool_calls`, and a `role: "tool"`
    // turn carrying the result. Requiring a string `content` everywhere made a
    // multi-turn agent loop impossible to express.
    const badMsg = messages.find((m) => {
      if (!m || typeof m.role !== 'string') return true;
      if (typeof m.content === 'string') return false;
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) return false;
      return true;
    });
    if (badMsg) {
      return res.status(400).json({
        error: {
          message: 'each message requires a string `role` and string `content` — except an '
            + 'assistant turn carrying `tool_calls`, whose content may be null',
          type: 'invalid_request_error',
          param: 'messages',
          code: null,
        },
      });
    }
    if (tools !== undefined && (!Array.isArray(tools) || tools.some((t) => t?.type !== 'function' || !t.function?.name))) {
      return res.status(400).json({
        error: { message: '`tools` must be an array of {type:"function", function:{name,...}}', type: 'invalid_request_error', param: 'tools', code: null },
      });
    }
    const wantsTools = Array.isArray(tools) && tools.length > 0;
    // Streaming a tool call means assembling `tool_calls` deltas across chunks, and
    // streamCompletion re-chunks a finished string. Emitting the prose path here
    // would hand back a plausible-looking answer with the tool call missing.
    if (wantsTools && stream) {
      return res.status(400).json({
        error: {
          message: 'streaming with `tools` is not supported yet — retry with stream:false',
          type: 'invalid_request_error',
          param: 'stream',
          code: 'stream_tools_unsupported',
        },
      });
    }

    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const fb = allowFallback(req);
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const privacyCtx = privacyFromReq(req, registry);
    const privateSpend = privacyCtx.privateSpend;
    const apiKeyHash = apiKeyHashFromReq(req);
    const apiKey = req.headers['x-api-key']
      || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()
      || null;
    let paidTask = null;
    let settleRecord = null;

    const attestPreflight = attestPreflightError(privacyCtx, {
      proverConfigured: !!getSP1Prover(),
      apiKey,
    });
    if (attestPreflight) {
      return res.status(attestPreflight.status).json({
        error: {
          message: attestPreflight.message,
          type: attestPreflight.status >= 500 ? 'server_error' : 'invalid_request_error',
          code: attestPreflight.code,
        },
      });
    }

    // Bind-at-settle: verify AuthorizeSession before money moves. Payer match
    // is checked after settle when x402 returns the wallet.
    const sessionBind = bindSessionFromRequest(req, {
      issuerUri: baseUrl,
      verifyingContract: config.sessionDelegation?.verifyingContract,
      store: sessionStore,
    });
    if (sessionBind.error) {
      return res.status(400).json({
        error: {
          message: `session delegation invalid: ${sessionBind.error.reason}`,
          type: 'invalid_request_error',
          code: 'session_delegation_invalid',
        },
      });
    }
    let boundSession = sessionBind.session || null;
    let preflightModel = null;
    const orAccess = openRouterForRequest(req, model || 'xfuel/auto', isAuthorised);

    // Resolve the route before verify/settle. An unroutable model — including
    // the xfuel/auto default when the catalog has no chat row — must not collect.
    const chatRoute = await lookupChatRoute({
      ...(req.body || {}),
      model: model || 'xfuel/auto',
      messages,
    }, { strict });
    if (!chatRoute.ok) return sendModelNotRoutable(res, chatRoute);
    if (wantsTools && chatRoute.model.hub === 'theta') {
      return sendToolsUnsupported(res, chatRoute.model.id);
    }
    if (rejectPaidReasoningBudget(res, chatRoute.model, clampMaxTokens(max_tokens), paymentHeader)) {
      return undefined;
    }
    const servedModel = chatRoute.model.id;
    const requestedModel = namedModel(model) || 'xfuel/auto';
    applySubstitutionHeaders(res, modelSubstitution(requestedModel, servedModel));

    // Payment present: settle only after the body is valid (Bankr: don't settle then 400).
    // Unknown models and an OpenRouter preflight error stop here, before settle.
    if (paymentHeader) {
      const pre = await rejectIfUnroutable(res, req.body || {}, orAccess, { strict });
      if (!pre) return undefined;
      preflightModel = pre.model;
      metering = await meterV1Request(req, res, {
        taskId, isAuthorised, resourcePath, ledger, registry, bookPolicy,
        spendHolds, session: boundSession, serveStoredResponse: true,
      });
      if (metering.meteringError) {
        return await respondMeteringFailure(res, {
          taskId,
          payment: metering.payment,
          task: paidTask,
          baseUrl,
          privateSpend,
          ledger,
          registry,
          req,
        });
      }
      if (metering.halted) return undefined;
      if (await maybeServePaidReplay(req, res, metering)) return undefined;
      let dropSessionHold = false;
      if (metering.payment) {
        if (boundSession && metering.payment.payer
          && !sessionMatchesSettledPayer(boundSession, metering.payment.payer)) {
          logger.warn({
            reqId: req.id,
            sessionPayer: boundSession.payer_wallet,
            settledPayer: metering.payment.payer,
          }, 'session-delegation: dropping session — payer mismatch after settle');
          boundSession = null;
          // The book row (written next) is what the agent ceiling counts.
          // The session cap must not keep a hold for a payer that is not the session.
          dropSessionHold = true;
        }
        const opened = await openPaidHouseTask({
          taskId,
          payment: metering.payment,
          model: servedModel,
          requestedModel,
          messages,
          apiKeyHash,
          privateSpend,
          privacyProduct: privacyCtx.product,
          privacyAttest: privacyCtx.privateAttest ? 'tier2' : null,
          session: boundSession,
          req,
          resourcePath,
        });
        const houseV13 = opened.houseV13;
        ({ task: paidTask } = opened.registered);
        await attachQuotedPricing(paidTask, req, privacyCtx, { byok: orAccess.mode === 'byok' });
        settleRecord = await writeSettleBookRow({
          taskId,
          payment: metering.payment,
          model: servedModel,
          req,
          ledger,
          registry,
          boundSession,
          agentId: resolveBookableAgent(req, registry)?.agent_id ?? null,
          receiptTrack: houseV13 ? 'v13' : null,
        });
        if (dropSessionHold && metering.hold && spendHolds && settleRecord) {
          await spendHolds.release(metering.hold.request_id);
          metering.hold = null;
        }
      }
      if (metering.hold) armSpendHold(res, spendHolds, metering.hold, metering.payment?.amount);
    }

    // A call that settled pays its own COGS; only unmetered traffic draws on the
    // free allowance (ADR 0006 — receipts are free, compute is not). Checked
    // before serving and charged after, so a caller can cross the line by at
    // most one call.
    const freeBucket = metering.payment ? null : freeTierBucket(req, apiKeyHashFromReq(req));
    if (freeBucket) {
      const allowance = checkFreeAllowance(freeBucket);
      if (!allowance.allowed) {
        const global = allowance.scope === 'global';
        logger.warn(
          {
            reqId: req.id,
            scope: allowance.scope,
            spentUsd: cogsUsd(allowance.spent),
            limitUsd: cogsUsd(allowance.limit),
            globalSpentUsd: cogsUsd(allowance.globalSpent),
            globalLimitUsd: cogsUsd(allowance.globalLimit),
          },
          'openai-gateway: free allowance exhausted',
        );
        // 402 rather than 429: retrying does not help before the reset, and the
        // resolution we actually want is a metered key. A plain OpenAI SDK treats
        // this as fatal and surfaces the message, which is the intent — this is a
        // deliberate wall, not backpressure.
        res.set('Retry-After', String(allowance.retryAfterSec));
        return res.status(402).json({
          error: {
            // Say which ceiling was hit. Telling a caller who has spent nothing
            // that they are over their own limit sends them looking for a fault
            // on their side that does not exist.
            message: global
              ? `The shared free tier is exhausted for today: $${cogsUsd(allowance.globalLimit)} of provider cost `
                + `across all free callers. It resets at ${allowance.resetAt}. A metered key is not subject to `
                + 'this ceiling — receipts are free either way.'
              : `Free allowance exhausted: $${cogsUsd(allowance.limit)} of provider cost today. `
                + `It resets at ${allowance.resetAt}. For uninterrupted access, use a metered key — `
                + 'receipts are free either way.',
            type: 'payment_required',
            code: global ? 'free_tier_capacity' : 'free_tier_exhausted',
          },
        });
      }
    }

    let inference;
    try {
      if (metering.payment && !metering.payment.idempotentReplay) notePaidFulfillment();
      const orUser = openrouterEndUser({
        payerWallet: metering.payment?.payer,
        apiKeyHash,
        byokKey: orAccess.mode === 'byok' ? orAccess.apiKey : null,
      });
      inference = await runChatInference({
        model: model || 'xfuel/auto',
        messages,
        max_tokens: clampMaxTokens(max_tokens),
        temperature,
        allowFallback: fb,
        cacheNs: cacheNamespace(apiKeyHash),
        tools: wantsTools ? tools : null,
        tool_choice: wantsTools ? tool_choice : null,
        strict,
        openrouterKey: orAccess.apiKey,
        openrouterMode: orAccess.mode,
        openrouterUser: orUser,
        paid: !!metering.payment,
        settledAmount: metering.payment?.settledAmount ?? metering.payment?.amount ?? null,
        priceBody: pricedRequestBody(req, privacyCtx),
        quoteOpts: openRouterQuoteOpts(req, isAuthorised),
      });
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'POST /v1/chat/completions inference error');
      if (metering.payment) {
        return await respondPaidV1Failure(res, {
          task: paidTask,
          taskId,
          payment: metering.payment,
          baseUrl,
          privateSpend,
          requestedModel: model,
          resolvedModel: preflightModel?.id || null,
          provider: preflightModel?.hub === 'openrouter' ? 'openrouter' : null,
          refundOwed: preflightModel?.hub === 'openrouter',
          message: 'Inference failed after payment was collected.',
          code: 'inference_failed',
          ledger,
          registry,
          req,
          settleRecord,
        });
      }
      return res.status(500).json({
        error: { message: 'inference failed', type: 'server_error', code: null },
      });
    }

    if (inference.error) {
      if (metering.payment) {
        return await respondPaidV1Failure(res, {
          task: paidTask,
          taskId,
          payment: metering.payment,
          baseUrl,
          privateSpend,
          statusCode: inference.error.status || 503,
          message: inference.error.message,
          code: inference.error.code || 'inference_failed',
          requestedModel: model,
          resolvedModel: inference.resolvedModel,
          provider: inference.provider,
          refundOwed: !!inference.error.refundOwed,
          ledger,
          registry,
          req,
          settleRecord,
        });
      }
      return res.status(inference.error.status || 400).json({
        error: {
          message: inference.error.message,
          type: 'invalid_request_error',
          code: inference.error.code,
        },
      });
    }

    if (metering.payment && inference.provider === 'mock') {
      return await respondPaidV1Failure(res, {
        task: paidTask,
        taskId,
        payment: metering.payment,
        baseUrl,
        privateSpend,
        statusCode: 503,
        message: PAID_MOCK_FAILURE_MESSAGE,
        code: 'provider_unavailable',
        requestedModel: model,
        resolvedModel: inference.resolvedModel,
        provider: 'mock',
        ledger,
        registry,
        req,
        settleRecord,
      });
    }

    const catalogModel = inference.resolvedModel || model || 'xfuel/auto';
    const echoModel = openRouterServedModelOf(inference) || catalogModel;
    const { content, provider, mock, toolCalls } = inference;

    // Prefer the provider's own usage. Estimating from visible text understates
    // reasoning models badly — they bill hidden reasoning tokens, so a 2-word answer
    // can cost 130+ completion tokens. Clients meter spend off this block, and the
    // float should reconcile against the same numbers the provider billed.
    const { source, ...counts } = normalizeUsage(inference.raw, { messages, output: content });
    const usage = { ...counts, xfuel_source: source };

    let task;
    let proverConfigured;
    if (paidTask) {
      task = paidTask;
      task.status = 'completed';
      task.updatedAt = Date.now();
      stampServedRoute(task, { requested: model || 'xfuel/auto', served: echoModel, provider });
      if (boundSession) {
        task.meta.session = boundSession;
        task.meta.agentPubkey = boundSession.agent_pubkey;
        if (boundSession.payer_wallet) task.meta.payerWallet = boundSession.payer_wallet;
      }
      task.outputHash = ethers.keccak256(ethers.toUtf8Bytes(
        toolCalls ? JSON.stringify({ content: content || null, tool_calls: toolCalls }) : (content ?? ''),
      ));
      task.result = {
        ...task.result,
        provider,
        model: echoModel,
        outputHash: task.outputHash,
        content_hash: task.outputHash,
        usage,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      };
      task.usage = { ...counts, source };
      proverConfigured = !!getSP1Prover();
      attachServedRecord(task, req, metering.payment, {
        content,
        toolCalls,
        model: catalogModel,
        route: catalogModel,
      });
    } else {
      ({ proverConfigured, task } = await registerTaskAndProve({
        taskId,
        model: echoModel,
        requestedModel,
        messages,
        content,
        toolCalls,
        provider,
        proveAllowed: false,
        deferProve: true,
        apiKeyHash,
        privateSpend,
        privacyProduct: privacyCtx.product,
        privacyAttest: privacyCtx.privateAttest ? 'tier2' : null,
        usage: { ...counts, source },
        payment: metering.payment,
        session: boundSession,
        request: clientRequestForRefusal(req, resourcePath),
      }));
    }

    // Must precede buildReceipt — the receipt reads provider_cogs off task.meta.
    // BYOK does not burn the float: the caller paid OpenRouter.
    const cogs = await chargeServedInference({
      task,
      mock,
      modelId: echoModel,
      usage: counts,
      provider,
      inference,
      openrouterApiKey: orAccess.apiKey,
    });
    if (freeBucket) recordFreeSpend(freeBucket, cogs);
    const proveAllowed = (privacyCtx.privateAttest && settlementProofEnabled()) || settlementProofAllowed({
      apiKey,
      cogs,
      proofTier: req.body?.proof_tier ?? req.body?.xfuel?.proof_tier ?? (privacyCtx.privateAttest ? 'settlement' : null),
      minCogs: config.verifiedInference?.tier2MinCogs,
    });
    if (privacyCtx.privateAttest) {
      const attestErr = await ensureAttestProof(task, privacyCtx);
      if (attestErr) {
        if (metering.payment) {
          return await respondPaidV1Failure(res, {
            task,
            taskId,
            payment: metering.payment,
            baseUrl,
            privateSpend,
            statusCode: attestErr.status,
            message: attestErr.message,
            code: attestErr.code,
            requestedModel: model,
            resolvedModel: echoModel,
            ledger,
            registry,
            req,
            settleRecord,
          });
        }
        return res.status(attestErr.status).json({
          error: {
            message: attestErr.message,
            type: 'server_error',
            code: attestErr.code,
          },
        });
      }
    } else {
      await startTaskProof(task, proveAllowed);
    }

    alignBookedModel(settleRecord, echoModel, ledger);
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const receipt = await paidReceipt(req, res, metering, settleRecord, task, async () => await buildReceipt({
      task, taskId, provider, mock, proverConfigured, proveAllowed,
      mockReason: inference.raw?.reason, baseUrl, privateSpend,
      payment: metering.payment,
      requestedModel: model, resolvedModel: echoModel,
      reqHost,
    }));
    if (!receipt) {
      clearServedSalt(task);
      return undefined;
    }
    if (receipt.chit402Pending) {
      applySubstitutionHeaders(res, modelSubstitution(requestedModel, echoModel));
      const sent = await sendPendingCompletion(res, req, metering, receipt.chit402Pending, task, {
        id,
        object: 'chat.completion',
        created,
        model: catalogModel,
        choices: [
          {
            index: 0,
            message: toolCalls
              ? { role: 'assistant', content: content || null, tool_calls: toolCalls }
              : { role: 'assistant', content },
            finish_reason: toolCalls ? 'tool_calls' : 'stop',
          },
        ],
        usage,
        chit: chitDisclosure(requestedModel, echoModel),
      });
      if (sent === false) return sendHouseHold(res, req, receipt.pendingHold);
      return sent;
    }
    stampLegacySolana(res, metering.payment);

    await setReceiptHeaders(res, receipt, paidResourceUrl(baseUrl, resourcePath));
    applySubstitutionHeaders(res, modelSubstitution(requestedModel, echoModel));

    if (stream) {
      const shown = await releaseServedSalt(res, task, receipt);
      abortUnfinishedPaidIdempotency(req);
      abortServedReceipt(extractPaymentNonce(req));
      return streamCompletion(res, { id, created, model: catalogModel, content, receipt: shown || receipt });
    }

    const shown = await releaseServedSalt(res, task, receipt);
    return finishPaidBody(res, req, 200, {
      id,
      object: 'chat.completion',
      created,
      model: catalogModel,
      choices: [
        {
          index: 0,
          // OpenAI sends `content: null` alongside tool_calls, and clients branch
          // on it to decide whether to execute a tool or render text.
          message: toolCalls
            ? { role: 'assistant', content: content || null, tool_calls: toolCalls }
            : { role: 'assistant', content },
          finish_reason: toolCalls ? 'tool_calls' : 'stop',
        },
      ],
      usage,
      chit: chitDisclosure(requestedModel, echoModel),
      xfuel: shown || receipt,
    }, shown || receipt);
  }

  // GET /v1/chat/completions — same unauth 402 as POST {}. Not a second receipt.
  app.get('/v1/chat/completions', async (req, res) => {
    const { halted } = await maybeMeterUnauthChat(req, res, '/v1/chat/completions');
    if (halted) return undefined;
    res.set('Allow', 'POST');
    return res.status(405).json({
      error: {
        message: 'Method not allowed. POST /v1/chat/completions with a JSON body.',
        type: 'invalid_request_error',
        code: 'method_not_allowed',
      },
    });
  });

  // Same handshake + fulfillment: /v1 door and A2A card URL. Same $0.01. No second door.
  app.post('/v1/chat/completions', async (req, res) => await handlePaidChatPost(req, res, '/v1/chat/completions'));
  app.post('/a2a-message', ...baseChain, async (req, res) => await handlePaidChatPost(req, res, '/a2a-message'));

  // ── POST /v1/responses ─────────────────────────────────────────────────────
  // Responses API drop-in: same x402 + signed receipt as /v1/chat/completions.
  // Accepts: { model, input (string | message[]), max_output_tokens }.
  // Returns: Responses-shaped output + XFuel receipt (hub, model, amount, verify_url).
  // Stateless one-shot — no store, previous_response_id, or server memory.

  /**
   * Convert Responses API `input` to chat-completions `messages`.
   * @param {string | Array} input - string prompt or array of message objects
   * @returns {Array} messages array for chat completions
   */
  function responsesInputToMessages(input) {
    if (typeof input === 'string') {
      return [{ role: 'user', content: input }];
    }
    if (!Array.isArray(input)) return [];
    return input.map((m) => {
      if (typeof m === 'string') return { role: 'user', content: m };
      return { role: m.role || 'user', content: m.content || '' };
    });
  }

  /**
   * Convert chat completion content to Responses API output format.
   * @param {string} content - assistant response text
   * @param {Array|null} toolCalls - tool calls if any
   * @returns {{ output: Array, output_text: string }}
   */
  function toResponsesOutput(content, toolCalls = null) {
    const outputItems = [];
    if (toolCalls && toolCalls.length > 0) {
      for (const tc of toolCalls) {
        outputItems.push({
          type: 'function_call',
          id: tc.id,
          call_id: tc.id,
          name: tc.function?.name,
          arguments: tc.function?.arguments || '{}',
        });
      }
    }
    outputItems.push({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: content || '' }],
    });
    return {
      output: outputItems,
      output_text: content || '',
    };
  }

  app.use('/v1/responses', ...baseChain);

  // GET /v1/responses — same unauth 402 as POST {}
  app.get('/v1/responses', async (req, res) => {
    const { halted } = await maybeMeterUnauthChat(req, res, '/v1/responses');
    if (halted) return undefined;
    res.set('Allow', 'POST');
    return res.status(405).json({
      error: {
        message: 'Method not allowed. POST /v1/responses with a JSON body.',
        type: 'invalid_request_error',
        code: 'method_not_allowed',
      },
    });
  });

  // POST /v1/responses — Responses API drop-in with x402 + signed receipt
  app.post('/v1/responses', async (req, res) => {
    // Named unroutable models, strict alias refusal, and OpenRouter without a key
    // fail closed before the 402.
    const gated = await gateNamedModel(req, res, isAuthorised);
    if (gated.halted) return undefined;
    const strict = gated.strict;
    // Unauth probes (no payment) must 402 before body validation
    let { halted, taskId, metering, paymentHeader } = await maybeMeterUnauthChat(req, res, '/v1/responses');
    if (halted) return undefined;

    const { model, input, max_output_tokens, temperature, tools, tool_choice } = req.body || {};

    // Convert input to messages
    const messages = responsesInputToMessages(input);
    if (!messages || messages.length === 0) {
      return res.status(400).json({
        error: {
          message: '`input` is required and must be a non-empty string or array of messages',
          type: 'invalid_request_error',
          param: 'input',
          code: null,
        },
      });
    }

    // Validate message structure
    const badMsg = messages.find((m) => {
      if (!m || typeof m.role !== 'string') return true;
      if (typeof m.content === 'string') return false;
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) return false;
      return true;
    });
    if (badMsg) {
      return res.status(400).json({
        error: {
          message: 'each message requires a string `role` and string `content`',
          type: 'invalid_request_error',
          param: 'input',
          code: null,
        },
      });
    }

    // Validate tools if provided
    if (tools !== undefined && (!Array.isArray(tools) || tools.some((t) => t?.type !== 'function' || !t.function?.name))) {
      return res.status(400).json({
        error: { message: '`tools` must be an array of {type:"function", function:{name,...}}', type: 'invalid_request_error', param: 'tools', code: null },
      });
    }
    const wantsTools = Array.isArray(tools) && tools.length > 0;

    const id = `resp_${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const fb = allowFallback(req);
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const privacyCtx = privacyFromReq(req, registry);
    const privateSpend = privacyCtx.privateSpend;
    const apiKeyHash = apiKeyHashFromReq(req);
    let paidTask = null;
    let settleRecord = null;

    const sessionBind = bindSessionFromRequest(req, {
      issuerUri: baseUrl,
      verifyingContract: config.sessionDelegation?.verifyingContract,
      store: sessionStore,
    });
    if (sessionBind.error) {
      return res.status(400).json({
        error: {
          message: `session delegation invalid: ${sessionBind.error.reason}`,
          type: 'invalid_request_error',
          code: 'session_delegation_invalid',
        },
      });
    }
    let boundSession = sessionBind.session || null;
    let preflightModel = null;
    const orAccess = openRouterForRequest(req, model || 'xfuel/auto', isAuthorised);

    const chatRoute = await lookupChatRoute({
      ...(req.body || {}),
      model: model || 'xfuel/auto',
      messages,
    }, { strict });
    if (!chatRoute.ok) return sendModelNotRoutable(res, chatRoute);
    if (wantsTools && chatRoute.model.hub === 'theta') {
      return sendToolsUnsupported(res, chatRoute.model.id);
    }
    if (rejectPaidReasoningBudget(res, chatRoute.model, clampMaxTokens(max_output_tokens), paymentHeader)) {
      return undefined;
    }
    const servedModel = chatRoute.model.id;
    const requestedModel = namedModel(model) || 'xfuel/auto';
    applySubstitutionHeaders(res, modelSubstitution(requestedModel, servedModel));

    // Payment present: settle only after the body is valid.
    // Unknown models and an OpenRouter preflight error stop here, before settle.
    if (paymentHeader) {
      const pre = await rejectIfUnroutable(res, {
        ...(req.body || {}),
        model: model || 'xfuel/auto',
        messages,
        max_tokens: max_output_tokens,
      }, orAccess, { strict });
      if (!pre) return undefined;
      preflightModel = pre.model;
      metering = await meterV1Request(req, res, {
        taskId, isAuthorised, resourcePath: '/v1/responses', ledger, registry, bookPolicy,
        spendHolds, session: boundSession, serveStoredResponse: true,
      });
      if (metering.meteringError) {
        return await respondMeteringFailure(res, {
          taskId,
          payment: metering.payment,
          task: paidTask,
          baseUrl,
          privateSpend,
          ledger,
          registry,
          req,
        });
      }
      if (metering.halted) return undefined;
      if (await maybeServePaidReplay(req, res, metering)) return undefined;
      let dropSessionHold = false;
      if (metering.payment) {
        if (boundSession && metering.payment.payer
          && !sessionMatchesSettledPayer(boundSession, metering.payment.payer)) {
          logger.warn({
            reqId: req.id,
            sessionPayer: boundSession.payer_wallet,
            settledPayer: metering.payment.payer,
          }, 'session-delegation: dropping session — payer mismatch after settle');
          boundSession = null;
          dropSessionHold = true;
        }
        const opened = await openPaidHouseTask({
          taskId,
          payment: metering.payment,
          model: servedModel,
          requestedModel,
          messages,
          apiKeyHash,
          privateSpend,
          privacyProduct: privacyCtx.product,
          privacyAttest: privacyCtx.privateAttest ? 'tier2' : null,
          session: boundSession,
          req,
          resourcePath: '/v1/responses',
        });
        const houseV13 = opened.houseV13;
        ({ task: paidTask } = opened.registered);
        settleRecord = await writeSettleBookRow({
          taskId,
          payment: metering.payment,
          model: servedModel,
          req,
          ledger,
          registry,
          boundSession,
          agentId: resolveBookableAgent(req, registry)?.agent_id ?? null,
          receiptTrack: houseV13 ? 'v13' : null,
        });
        if (dropSessionHold && metering.hold && spendHolds && settleRecord) {
          await spendHolds.release(metering.hold.request_id);
          metering.hold = null;
        }
      }
      if (metering.hold) armSpendHold(res, spendHolds, metering.hold, metering.payment?.amount);
    }

    // Free tier check for unmetered requests
    const freeBucket = metering.payment ? null : freeTierBucket(req, apiKeyHashFromReq(req));
    if (freeBucket) {
      const allowance = checkFreeAllowance(freeBucket);
      if (!allowance.allowed) {
        const global = allowance.scope === 'global';
        logger.warn(
          {
            reqId: req.id,
            scope: allowance.scope,
            spentUsd: cogsUsd(allowance.spent),
            limitUsd: cogsUsd(allowance.limit),
          },
          'openai-gateway: free allowance exhausted (responses)',
        );
        res.set('Retry-After', String(allowance.retryAfterSec));
        return res.status(402).json({
          error: {
            message: global
              ? `The shared free tier is exhausted for today. It resets at ${allowance.resetAt}. Use a metered key.`
              : `Free allowance exhausted. It resets at ${allowance.resetAt}. Use a metered key.`,
            type: 'payment_required',
            code: global ? 'free_tier_capacity' : 'free_tier_exhausted',
          },
        });
      }
    }

    let inference;
    try {
      if (metering.payment && !metering.payment.idempotentReplay) notePaidFulfillment();
      const orUser = openrouterEndUser({
        payerWallet: metering.payment?.payer,
        apiKeyHash,
        byokKey: orAccess.mode === 'byok' ? orAccess.apiKey : null,
      });
      inference = await runChatInference({
        model: model || 'xfuel/auto',
        messages,
        max_tokens: clampMaxTokens(max_output_tokens),
        temperature,
        allowFallback: fb,
        cacheNs: cacheNamespace(apiKeyHash),
        tools: wantsTools ? tools : null,
        tool_choice: wantsTools ? tool_choice : null,
        strict,
        openrouterKey: orAccess.apiKey,
        openrouterMode: orAccess.mode,
        openrouterUser: orUser,
        paid: !!metering.payment,
        settledAmount: metering.payment?.settledAmount ?? metering.payment?.amount ?? null,
        priceBody: pricedRequestBody(req, privacyCtx),
        quoteOpts: openRouterQuoteOpts(req, isAuthorised),
      });
    } catch (err) {
      logger.error({ err, reqId: req.id }, 'POST /v1/responses inference error');
      if (metering.payment) {
        return await respondPaidV1Failure(res, {
          task: paidTask,
          taskId,
          payment: metering.payment,
          baseUrl,
          privateSpend,
          requestedModel: model,
          resolvedModel: preflightModel?.id || null,
          provider: preflightModel?.hub === 'openrouter' ? 'openrouter' : null,
          refundOwed: preflightModel?.hub === 'openrouter',
          message: 'Inference failed after payment was collected.',
          code: 'inference_failed',
          ledger,
          registry,
          req,
          settleRecord,
        });
      }
      return res.status(500).json({
        error: { message: 'inference failed', type: 'server_error', code: null },
      });
    }

    if (inference.error) {
      if (metering.payment) {
        return await respondPaidV1Failure(res, {
          task: paidTask,
          taskId,
          payment: metering.payment,
          baseUrl,
          privateSpend,
          statusCode: inference.error.status || 503,
          message: inference.error.message,
          code: inference.error.code || 'inference_failed',
          requestedModel: model,
          resolvedModel: inference.resolvedModel,
          provider: inference.provider,
          refundOwed: !!inference.error.refundOwed,
          ledger,
          registry,
          req,
          settleRecord,
        });
      }
      return res.status(inference.error.status || 400).json({
        error: {
          message: inference.error.message,
          type: 'invalid_request_error',
          code: inference.error.code,
        },
      });
    }

    if (metering.payment && inference.provider === 'mock') {
      return await respondPaidV1Failure(res, {
        task: paidTask,
        taskId,
        payment: metering.payment,
        baseUrl,
        privateSpend,
        statusCode: 503,
        message: PAID_MOCK_FAILURE_MESSAGE,
        code: 'provider_unavailable',
        requestedModel: model,
        resolvedModel: inference.resolvedModel,
        provider: 'mock',
        ledger,
        registry,
        req,
        settleRecord,
      });
    }

    const catalogModel = inference.resolvedModel || model || 'xfuel/auto';
    const echoModel = openRouterServedModelOf(inference) || catalogModel;
    const { content, provider, mock, toolCalls } = inference;

    // Usage from provider
    const { source, ...counts } = normalizeUsage(inference.raw, { messages, output: content });
    const usage = { ...counts, xfuel_source: source };

    let task;
    let proverConfigured;
    if (paidTask) {
      task = paidTask;
      task.status = 'completed';
      task.updatedAt = Date.now();
      stampServedRoute(task, { requested: model || 'xfuel/auto', served: echoModel, provider });
      if (boundSession) {
        task.meta.session = boundSession;
        task.meta.agentPubkey = boundSession.agent_pubkey;
        if (boundSession.payer_wallet) task.meta.payerWallet = boundSession.payer_wallet;
      }
      task.outputHash = ethers.keccak256(ethers.toUtf8Bytes(
        toolCalls ? JSON.stringify({ content: content || null, tool_calls: toolCalls }) : (content ?? ''),
      ));
      task.result = {
        ...task.result,
        provider,
        model: echoModel,
        outputHash: task.outputHash,
        content_hash: task.outputHash,
        usage,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      };
      task.usage = { ...counts, source };
      proverConfigured = !!getSP1Prover();
      attachServedRecord(task, req, metering.payment, {
        content,
        toolCalls,
        model: catalogModel,
        route: catalogModel,
        responses: true,
      });
    } else {
      ({ proverConfigured, task } = await registerTaskAndProve({
        taskId,
        model: echoModel,
        requestedModel,
        messages,
        content,
        toolCalls,
        provider,
        proveAllowed: false,
        deferProve: true,
        apiKeyHash,
        privateSpend,
        usage: { ...counts, source },
        payment: metering.payment,
        session: boundSession,
        request: clientRequestForRefusal(req, '/v1/responses'),
      }));
    }

    const cogs = await chargeServedInference({
      task,
      mock,
      modelId: echoModel,
      usage: counts,
      provider,
      inference,
      openrouterApiKey: orAccess.apiKey,
    });
    if (freeBucket) recordFreeSpend(freeBucket, cogs);
    const proveAllowed = settlementProofAllowed({
      apiKey: req.headers['x-api-key'],
      cogs,
      proofTier: req.body?.proof_tier ?? req.body?.xfuel?.proof_tier,
      minCogs: config.verifiedInference?.tier2MinCogs,
    });
    await startTaskProof(task, proveAllowed);

    alignBookedModel(settleRecord, echoModel, ledger);
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const receipt = await paidReceipt(req, res, metering, settleRecord, task, async () => await buildReceipt({
      task, taskId, provider, mock, proverConfigured, proveAllowed,
      mockReason: inference.raw?.reason, baseUrl, privateSpend,
      payment: metering.payment,
      requestedModel: model, resolvedModel: echoModel,
      reqHost,
    }));
    if (!receipt) {
      clearServedSalt(task);
      return undefined;
    }
    if (receipt.chit402Pending) {
      applySubstitutionHeaders(res, modelSubstitution(requestedModel, echoModel));
      const shaped = toResponsesOutput(content, toolCalls);
      const sent = await sendPendingCompletion(res, req, metering, receipt.chit402Pending, task, {
        id,
        object: 'response',
        created_at: created,
        model: echoModel,
        status: 'completed',
        output: shaped.output,
        output_text: shaped.output_text,
        usage,
        chit: chitDisclosure(requestedModel, echoModel),
      });
      if (sent === false) return sendHouseHold(res, req, receipt.pendingHold);
      return sent;
    }
    stampLegacySolana(res, metering.payment);

    await setReceiptHeaders(res, receipt, paidResourceUrl(baseUrl, '/v1/responses'));
    applySubstitutionHeaders(res, modelSubstitution(requestedModel, echoModel));

    // Build Responses-shaped output
    const { output, output_text } = toResponsesOutput(content, toolCalls);

    const shown = await releaseServedSalt(res, task, receipt);
    return finishPaidBody(res, req, 200, {
      id,
      object: 'response',
      created_at: created,
      model: echoModel,
      status: 'completed',
      output,
      output_text,
      usage,
      chit: chitDisclosure(requestedModel, echoModel),
      xfuel: shown || receipt,
    }, shown || receipt);
  });

  // ── POST /v1/images/generations ────────────────────────────────────────────
  app.post('/v1/images/generations', async (req, res) => {
    const { model, prompt, n } = req.body || {};
    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({
        error: { message: '`prompt` is required', type: 'invalid_request_error', param: 'prompt', code: null },
      });
    }
    const fb = allowFallback(req);
    const inference = await runImageInference({ model, prompt, allowFallback: fb });
    if (inference.error) {
      return res.status(inference.error.status || 400).json({
        error: {
          message: inference.error.message,
          type: 'invalid_request_error',
          code: inference.error.code,
        },
      });
    }
    const proveAllowed = settlementProofAllowed({
      apiKey: req.headers['x-api-key'],
      proofTier: req.body?.proof_tier ?? req.body?.xfuel?.proof_tier,
      minCogs: config.verifiedInference?.tier2MinCogs,
    });
    const privacyCtx = privacyFromReq(req, registry);
    const privateSpend = privacyCtx.privateSpend;
    const content = inference.url || JSON.stringify(inference.raw?.output || {});
    const { taskId, proverConfigured, task } = await registerTaskAndProve({
      model: inference.resolvedModel,
      messages: [{ role: 'user', content: prompt }],
      content,
      provider: inference.provider,
      proveAllowed,
      apiKeyHash: apiKeyHashFromReq(req),
      privateSpend,
      request: clientRequestForRefusal(req, '/v1/images/generations'),
    });
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const receipt = await plainReceipt(res, async () => await buildReceipt({
      task,
      taskId,
      provider: inference.provider,
      mock: !!inference.mock,
      proverConfigured,
      proveAllowed,
      baseUrl,
      privateSpend,
      requestedModel: model,
      resolvedModel: inference.resolvedModel,
      reqHost,
    }));
    if (!receipt) return undefined;
    await setReceiptHeaders(res, receipt, paidResourceUrl(baseUrl, '/v1/images/generations'));

    const count = Math.min(Math.max(Number(n) || 1, 1), 4);
    const data = [];
    for (let i = 0; i < count; i++) {
      data.push(inference.url
        ? { url: inference.url, revised_prompt: prompt }
        : { url: '', b64_json: null, revised_prompt: prompt });
    }
    return res.json({
      created: Math.floor(Date.now() / 1000),
      data,
      model: inference.resolvedModel,
      xfuel: receipt,
    });
  });

  // ── POST /v1/audio/transcriptions ──────────────────────────────────────────
  // JSON body (v0): { model, audio_url } — multipart file upload can follow.
  app.post('/v1/audio/transcriptions', async (req, res) => {
    const body = req.body || {};
    const model = body.model;
    const audioUrl = body.audio_url || body.file || body.audio_filename;
    const fb = allowFallback(req);
    const inference = await runTranscriptionInference({ model, audioUrl, allowFallback: fb });
    if (inference.error) {
      return res.status(inference.error.status || 400).json({
        error: {
          message: inference.error.message,
          type: 'invalid_request_error',
          code: inference.error.code,
        },
      });
    }
    const proveAllowed = settlementProofAllowed({
      apiKey: req.headers['x-api-key'],
      proofTier: req.body?.proof_tier ?? req.body?.xfuel?.proof_tier,
      minCogs: config.verifiedInference?.tier2MinCogs,
    });
    const privacyCtx = privacyFromReq(req, registry);
    const privateSpend = privacyCtx.privateSpend;
    const { taskId, proverConfigured, task } = await registerTaskAndProve({
      model: inference.resolvedModel,
      messages: [{ role: 'user', content: String(audioUrl) }],
      content: inference.text || '',
      provider: inference.provider,
      proveAllowed,
      apiKeyHash: apiKeyHashFromReq(req),
      privateSpend,
      request: clientRequestForRefusal(req, '/v1/audio/transcriptions'),
    });
    const baseUrl = baseUrlFromReq(req, config.service.publicBaseUrl, config.service.publicHosts);
    const reqHost = typeof req?.get === 'function' ? req.get('host') : null;
    const receipt = await plainReceipt(res, async () => await buildReceipt({
      task,
      taskId,
      provider: inference.provider,
      mock: !!inference.mock,
      proverConfigured,
      proveAllowed,
      baseUrl,
      privateSpend,
      requestedModel: model || 'theta/whisper',
      resolvedModel: inference.resolvedModel,
      reqHost,
    }));
    if (!receipt) return undefined;
    await setReceiptHeaders(res, receipt, paidResourceUrl(baseUrl, '/v1/audio/transcriptions'));
    return res.json({
      text: inference.text || '',
      model: inference.resolvedModel,
      xfuel: receipt,
    });
  });
}

/**
 * Chunk assembled text on whitespace. Leading whitespace stays on the first piece.
 * Content with no leading whitespace keeps the same pieces as before.
 * @param {string} content
 */
export function splitCompletionPieces(content) {
  const text = typeof content === 'string' ? content : String(content ?? '');
  const pieces = text.match(/\S+\s*/g);
  if (!pieces || pieces.length === 0) return [text];
  const lead = /^\s*/.exec(text);
  if (lead && lead[0].length > 0) pieces[0] = lead[0] + pieces[0];
  return pieces;
}

/**
 * Flag off uses main's splitter: a leading run of whitespace is not in the
 * first delta. Either served flag keeps that run on the first piece, so the
 * chunks rebuild the committed content.
 */
export function streamContentPieces(content) {
  if (pendingStatementEnabled() === true || servedLegacyEnabled() === true) {
    return splitCompletionPieces(content);
  }
  return content.match(/\S+\s*/g) || [content];
}

const servedSalts = new WeakMap();
let servedBuildThrows = false;
let saltDiscloseThrows = false;
let servedBuilds = 0;
let servedAttachCalls = 0;

export function failNextServedBuildForTests() {
  if (!testSwitchesOn()) return;
  servedBuildThrows = true;
}

export function failNextSaltDiscloseForTests() {
  if (!testSwitchesOn()) return;
  saltDiscloseThrows = true;
}

export function servedBuildsForTests() {
  if (!testSwitchesOn()) return 0;
  return servedBuilds;
}

export function resetServedBuildsForTests() {
  if (!testSwitchesOn()) return;
  servedBuilds = 0;
  servedAttachCalls = 0;
}

export function servedAttachCallsForTests() {
  if (!testSwitchesOn()) return 0;
  return servedAttachCalls;
}

function clearServedSalt(task) {
  if (task) servedSalts.delete(task);
}

/** Salt header for the response that carries the served body. A public view sets nothing. */
export function applyServedSaltHeader(res, salt, { publicView = false } = {}) {
  if (publicView === true) return;
  if (!res || typeof res.setHeader !== 'function') return;
  if (typeof salt !== 'string' || !/^[0-9a-f]{64}$/.test(salt)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader(SERVED_HEADER, salt);
}

function servedCommitted(artifact, task) {
  const want = task?.meta?.served?.digest;
  if (typeof want !== 'string') return false;
  const jws = artifact?.jws
    || artifact?.issuer_signature?.jws
    || artifact?.xfuel?.issuer_signature?.jws;
  if (typeof jws !== 'string' || jws.split('.').length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
    const served = payload.served || payload.output?.served;
    return !!served && served.digest === want;
  } catch {
    return false;
  }
}

function artifactHasServed(artifact) {
  const jws = artifact?.jws
    || artifact?.issuer_signature?.jws
    || artifact?.xfuel?.issuer_signature?.jws;
  if (typeof jws !== 'string' || jws.split('.').length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
    return !!(payload && (payload.served || payload.output?.served));
  } catch {
    return false;
  }
}

/**
 * Set the salt header only when the artifact already carries the digest.
 * A house statement whose header was not set is replaced with one that has
 * no served object. A legacy receipt is not re-signed: buildReceipt reuses
 * the stored JWS, so that signature can keep a served digest with no salt.
 */
async function releaseServedSalt(res, task, artifact) {
  discloseServedSalt(res, task, artifact);
  const header = res && typeof res.getHeader === 'function' ? res.getHeader(SERVED_HEADER) : null;
  if (header != null && header !== '') return artifact;
  if (!artifactHasServed(artifact)) return artifact;
  if (artifact && typeof artifact.pending_id === 'string' && typeof artifact.jws === 'string') {
    try {
      const plain = await replaceStatementDroppingServed(artifact.pending_id);
      if (plain && typeof plain.jws === 'string') {
        artifact.jws = plain.jws;
        if (plain.anchor_deadline != null) artifact.anchor_deadline = plain.anchor_deadline;
      }
    } catch { /* the stored statement stays if the replacement did not land */ }
  }
  return artifact;
}

export async function releaseServedSaltForTests(res, task, artifact) {
  if (!testSwitchesOn()) return artifact;
  return releaseServedSalt(res, task, artifact);
}

export function discloseServedSaltForTests(res, task, artifact) {
  if (!testSwitchesOn()) return;
  discloseServedSalt(res, task, artifact);
}

export function stageServedSaltForTests(task, salt) {
  if (!testSwitchesOn()) return;
  servedSalts.set(task, salt);
}

function discloseServedSalt(res, task, artifact) {
  try {
    if (saltDiscloseThrows) {
      saltDiscloseThrows = false;
      const err = new Error(SERVED_NOT_BUILT);
      err.code = SERVED_NOT_BUILT;
      throw err;
    }
    if (task?.meta?.servedFault === true) {
      task.meta.servedFault = false;
      clearServedSalt(task);
      logger.warn({ code: SERVED_NOT_BUILT }, 'served record was not built');
      return;
    }
    if (!task || !servedCommitted(artifact, task)) {
      clearServedSalt(task);
      return;
    }
    const salt = servedSalts.get(task);
    clearServedSalt(task);
    if (!salt) return;
    applyServedSaltHeader(res, salt, { publicView: task?.publicView === true });
  } catch {
    clearServedSalt(task);
    logger.warn({ code: SERVED_NOT_BUILT }, 'served record was not built');
  }
}

function attachServedRecord(task, req, payment, parts) {
  if (!task || !payment) return;
  servedAttachCalls += 1;
  const v13 = task.meta?.receiptTrack === 'v13';
  const stream = req?.body?.stream === true;
  const toolStream = stream && Array.isArray(parts?.toolCalls) && parts.toolCalls.length > 0;
  if (parts?.responses === true) return;
  if (toolStream) return;
  if (v13 && stream) return;
  if (v13 && pendingStatementEnabled() !== true) return;
  if (!v13 && servedLegacyEnabled() !== true) return;
  let content = parts.content;
  if (stream && content == null && !(Array.isArray(parts.toolCalls) && parts.toolCalls.length > 0)) content = '';
  try {
    if (servedBuildThrows) {
      servedBuildThrows = false;
      const err = new Error(SERVED_NOT_BUILT);
      err.code = SERVED_NOT_BUILT;
      throw err;
    }
    const bindingId = v13
      ? houseBindingId(payment.chainId, payment.observation?.txHash || payment.txHash)
      : (typeof payment.ref === 'string' && payment.ref.length > 0 ? payment.ref : null);
    const built = buildServedRecord({
      model: parts.model,
      route: parts.route || parts.model,
      content,
      toolCalls: parts.toolCalls || null,
      finishReason: parts.toolCalls ? 'tool_calls' : 'stop',
      bindingId,
    });
    task.meta = task.meta || {};
    task.meta.served = built.record;
    servedSalts.set(task, built.salt);
    servedBuilds += 1;
    if (v13 && stream !== true && pendingStatementEnabled() === true) task.meta.servedForLine = true;
  } catch {
    logger.warn({ code: SERVED_NOT_BUILT }, 'served record was not built');
  }
}

// ─── SSE streaming ─────────────────────────────────────────────────────────────

/**
 * Stream a (already-computed) completion as OpenAI-style SSE chunks. Phase 1
 * chunks the full text for compatibility; true provider-token streaming is a
 * follow-up. The verification receipt is emitted as a trailing `xfuel.receipt`
 * event (and in the response headers) before `[DONE]`.
 */
function streamCompletion(res, { id, created, model, content, receipt }) {
  res.setHeader('Content-Type', 'text/event-stream');
  if (res.getHeader('Cache-Control') == null) res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const base = { id, object: 'chat.completion.chunk', created, model };
  const send = (choices) => res.write(`data: ${JSON.stringify({ ...base, choices })}\n\n`);

  // 1) role delta
  send([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);

  // 2) content deltas (chunk on whitespace for a natural cadence)
  const pieces = streamContentPieces(content);
  for (const piece of pieces) {
    send([{ index: 0, delta: { content: piece }, finish_reason: null }]);
  }

  // 3) finish
  send([{ index: 0, delta: {}, finish_reason: 'stop' }]);

  // 4) XFuel receipt (custom event; ignored by strict OpenAI clients, headers still carry it)
  res.write(`event: xfuel.receipt\ndata: ${xfuelReceiptEventData(receipt)}\n\n`);

  res.write('data: [DONE]\n\n');
  res.end();
}

export default registerOpenAIRoutes;
