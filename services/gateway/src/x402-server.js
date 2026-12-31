import config from './config.js';
import logger from './logger.js';
import {
  buildPaymentChallenge,
  verifyPayment,
  settlePayment,
  challengeStore,
} from './x402-adapter.js';
import {
  parseIssuanceBindFromBody,
  issuanceBindForChallenge,
  verifyIssuanceBindAtSettle,
  buildIssuanceCommitmentPublic,
  buildDisputeWindow,
  fetchBaseL1Anchor,
} from './issuance-commitment.js';
import { quoteTask, quoteFromCogs, costPlusEnabled, promptTokensFor, quotedMaxOutputTokens } from './pricing.js';
import { capOpenRouterOutputTokens, isOpenRouterCatalogId, quoteOpenRouterByok, quoteOpenRouterFromCogs } from './openrouter-pricing.js';
import { openrouterHouseResaleEnabled } from './openrouter-infer.js';
import { estimateCogsFromRequest } from './provider-rates.js';
import { normalizeRequestedTier } from './tier-policy.js';
import { getHubCatalog, resolveCatalogModel, requestShape } from './hub-catalog.js';
import { getAddress } from 'ethers';
import {
  isSolanaNetwork,
  payerFromPaymentHeader,
  paymentHeaderNetwork,
  decodePaymentHeader,
  fromCaip2Network,
} from './x402-facilitator.js';
import { parsePrivacyProduct, PRIVACY_PRODUCT_ATTEST } from './private-desk-attest.js';
import { bindingEnforced, noteUnboundUse } from './x402-flags.js';
import { getActiveChallengeStore } from './x402-durable-store.js';
import { houseSettlementIdentity, quoteBodyHash, settleBoundPayment, settledReplayDecision } from './x402-settle.js';
import { canonicalPaidRoute } from './paid-route.js';
import { readHeadBlock } from './x402-chain.js';
import { arcAssetAllowed, arcRefused, evmRpcUrlFor, isArcId } from './arc-rail.js';
import { capGate } from './issuance-cap.js';
import { settlementProofEnabled } from './settlement-proof-flag.js';
import { enabledPaymentNetworks, isChatCompletionsResource, listingVariantB } from './listing-copy.js';

/**
 * Server-side x402 handshake glue for POST /task-request.
 *
 * Kept in its own module so the 402 wiring in server.js is a small, cleanly
 * REVERSIBLE block (one import + one gate). All behavior is gated by
 * config.x402.enabled at the call site; TFUEL remains the fallback.
 *
 * The `cfg` param defaults to config.x402 but can be injected for tests (so the
 * full loop can run against the mock facilitator without env/import ordering).
 */

/** Resolve the payment rail for a request: "usdc" | "tfuel". */
export function resolveRail(body = {}, cfg = config.x402) {
  // Default rail is USDC (ADR 0002). TFUEL only when explicitly requested or X402_DEFAULT_RAIL=tfuel.
  const r = (body?.payment?.rail || cfg.defaultRail || 'usdc').toLowerCase();
  return r === 'usdc' ? 'usdc' : 'tfuel';
}

function decodeBase64Json(s) {
  try { return JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch { return null; }
}

/**
 * Read the payment header from a request. Supports both:
 *   - v1: X-PAYMENT header (XFuel SDK, legacy)
 *   - v2: PAYMENT-SIGNATURE header (CDP-native clients like Bankr)
 *
 * @returns {{ header: string|null, version: 1|2|null }}
 */
export function extractPaymentHeader(req) {
  // v1 (XFuel SDK): X-PAYMENT
  const v1 = req.headers?.['x-payment'];
  if (v1 && typeof v1 === 'string') return { header: v1, version: 1 };

  // v2 (CDP-native): PAYMENT-SIGNATURE
  const v2 = req.headers?.['payment-signature'];
  if (v2 && typeof v2 === 'string') return { header: v2, version: 2 };

  return { header: null, version: null };
}

/**
 * Recover the challenge nonce the client is paying against. Supports both:
 *   - v1: X-Payment-Nonce header, or `nonce` field inside X-Payment blob
 *   - v2: PAYMENT-NONCE header, or nonce in the PAYMENT-SIGNATURE blob
 *
 * CDP-native v2 clients may echo the challenge nonce in `accepted.extra.nonce`
 * (the same location we put it in the 402 challenge) instead of a separate header.
 * Per Section 3.5: binding preserves nonce from issued 402.
 */
export function extractPaymentNonce(req) {
  // v1: explicit X-Payment-Nonce header
  const explicitV1 = req.headers?.['x-payment-nonce'];
  if (explicitV1 && typeof explicitV1 === 'string') return explicitV1.trim();

  // v2: explicit PAYMENT-NONCE header
  const explicitV2 = req.headers?.['payment-nonce'];
  if (explicitV2 && typeof explicitV2 === 'string') return explicitV2.trim();

  // Try to extract nonce from the payment header blob (either v1 or v2)
  const { header } = extractPaymentHeader(req);
  if (header && typeof header === 'string') {
    // Try raw JSON
    try {
      const j = JSON.parse(header);
      // Top-level nonce (v1 XFuel SDK)
      if (j?.nonce) return String(j.nonce);
      // CDP-native v2: nonce echoed in accepted.extra.nonce
      if (j?.accepted?.extra?.nonce) return String(j.accepted.extra.nonce);
    } catch { /* not raw json — try base64 */ }

    // Try base64-JSON
    const b = decodeBase64Json(header);
    if (b?.nonce) return String(b.nonce);
    // CDP-native v2: nonce echoed in accepted.extra.nonce
    if (b?.accepted?.extra?.nonce) return String(b.accepted.extra.nonce);
  }
  return null;
}

/**
 * What the stamp catch needs if the handshake throws. Set on the function
 * collectStamp actually calls, before that call. Register passes the same
 * facts as arguments; ingest and the boards hang them on the function.
 */
export function withStampAttempt(fn, req, baseUrl = '') {
  const { header } = extractPaymentHeader(req);
  const paymentHeader = typeof header === 'string' ? header : '';
  const nonce = extractPaymentNonce(req) || '';
  const resource = `${String(baseUrl || '').replace(/\/$/, '')}${req?.path || '/v1/board/jobs'}`;
  const replay = settledReplayDecision({ nonce, paymentHeader, resource });
  fn.stampAttempt = {
    presented: paymentHeader.length > 0,
    network: config.x402?.network || 'base',
    nonce,
    baseUrl: baseUrl || '',
    paymentHeader,
    ...(replay ? {
      paymentRef: replay.paymentRef,
      settledAmount: replay.amount,
      payer: replay.payer,
    } : {}),
  };
  return fn;
}

/**
 * Price a task in USDC smallest units.
 *
 * The price is ours to set: it comes from the rate card in pricing.js, metered
 * against the request's own size with a floor. `payment.maxAmount` is the
 * buyer's ceiling, NOT a price — it used to be returned verbatim, which let a
 * buyer name any figure and settle a real 68k-token job for one base unit. A
 * buyer whose ceiling is below the quote simply declines the 402.
 *
 * Metering needs no facilitator change: prompt size and `max_tokens` are both
 * known before the work runs. Quoting output at the ceiling is what the `exact`
 * scheme requires; `upto` would let us settle actual output instead.
 */
export function priceUSDC(body = {}, cfg = config.x402) {
  const quote = quoteTask(body, {
    usdcPrices: cfg.usdcPrices,
    usdcFloor: cfg.usdcFloor ?? cfg.usdcPriceDefault,
    rateCard: cfg.rateCard,
  });
  return quote.amount;
}

/**
 * Price a task against the model that will actually serve it.
 *
 * `priceUSDC` reads `model_id` verbatim, and `xfuel/auto` matches no rate-card
 * row — so an alias request was quoted at the default rate whatever it resolved
 * to. That reopened the exact hole the per-model rows were added to close: an
 * agent-shaped `xfuel/auto` call routes to GLM-5.2, whose measured COGS on a
 * median agent call is ~$0.096, and was being quoted $0.021.
 *
 * Resolution has to happen here rather than in `pricing.js` because it needs the
 * live catalog, and `quoteTask` is deliberately sync and pure. A catalog outage
 * falls back to the requested id, which is the pre-existing behaviour.
 *
 * This is also where the pricing model is chosen. Under `X402_COST_PLUS` the
 * price is measured provider cost plus the platform fee; otherwise, and whenever
 * cost-plus cannot price a request, it is the rate card.
 *
 * @returns {Promise<string>} amount in USDC base units
 */
export async function priceUSDCResolved(body = {}, cfg = config.x402, opts = {}) {
  return (await quoteResolved(body, cfg, opts)).amount;
}

/**
 * The same price as `priceUSDCResolved`, with the working shown.
 *
 * One engine behind both the 402 challenge and the `/task-quote` preview. They
 * used to be two calls into `pricing.js` that happened to agree, which held only
 * while there was a single pricing model — the moment cost-plus landed on the
 * challenge path, the preview kept quoting the rate card and a buyer could be
 * shown $0.195 and charged $0.103. A preview that disagrees with the challenge
 * is worse than no preview, so there is now nothing to keep in sync.
 *
 * @returns {Promise<object>} a `quoteTask`/`quoteFromCogs` result, plus
 *   `requested_model` / `priced_model`
 */
export async function quoteResolved(body = {}, cfg = config.x402, opts = {}) {
  const { body: priced, model, requested } = await resolvePricingModel(body);

  // A hand-negotiated flat price wins even under cost-plus — otherwise
  // X402_USDC_PRICES is silently ignored the moment the flag is on.
  const prices = cfg.usdcPrices;
  const explicit = (model && prices && prices[model] != null)
    ? prices[model]
    : (priced?.model_id && prices && prices[priced.model_id] != null ? prices[priced.model_id] : null);
  if (explicit != null) {
    return {
      ...quoteTask(priced, {
        usdcPrices: cfg.usdcPrices,
        usdcFloor: cfg.usdcFloor ?? cfg.usdcPriceDefault,
        rateCard: cfg.rateCard,
      }),
      requested_model: requested,
      priced_model: model,
    };
  }

  // OpenRouter default is BYOK: the $0.002 receipt, not a resale of tokens.
  // House resale (cost-plus, never a rate card that could undercut upstream)
  // applies only when the flag is on and this request did not bring a key.
  if (isOpenRouterCatalogId(model)) {
    const houseResale = openrouterHouseResaleEnabled() && opts.byok !== true;
    if (!houseResale) {
      return { ...quoteOpenRouterByok(), requested_model: requested, priced_model: model };
    }
    const orQuote = await costPlusQuote(priced, model, cfg);
    if (!orQuote || orQuote.basis !== 'cost_plus') {
      const err = new Error('openrouter_unpriced');
      err.code = 'openrouter_unpriced';
      throw err;
    }
    return { ...orQuote, requested_model: requested, priced_model: model };
  }

  const quote = (costPlusEnabled() ? await costPlusQuote(priced, model, cfg) : null)
    ?? quoteTask(priced, {
      usdcPrices: cfg.usdcPrices,
      usdcFloor: cfg.usdcFloor ?? cfg.usdcPriceDefault,
      rateCard: cfg.rateCard,
    });

  return { ...quote, requested_model: requested, priced_model: model };
}

/**
 * True only for an SP1 settlement proof — TEE / spot-check / zk-full are not Succinct.
 *
 * Reads the same field `selectTier` ends up reading. `/task-request` destructures
 * `proof_tier` off the body and stores it as `intent.proofTier`, so quoting on
 * the body and deciding the tier on the task look at one value — if these ever
 * diverge we either charge for a proof we do not produce, or produce one we did
 * not charge for.
 *
 * A requested settlement tier can raise the floor past `tier2MinCogs`, which is
 * exactly the case the threshold does not cover: without this, an opt-in proof
 * on a cheap call is a $0.050 cost against a few cents of fee.
 */
export function wantsSettlementProof(body = {}) {
  // Add-on off: never priced (+$0.10), even if a body slipped past the refusal.
  if (!settlementProofEnabled()) return false;
  if (parsePrivacyProduct(body) === PRIVACY_PRODUCT_ATTEST) return true;
  const requested = normalizeRequestedTier(
    body?.proof_tier ?? body?.proofTier ?? body?.intent?.proofTier ?? body?.intent?.proof_tier ?? null,
  );
  return requested?.tier === 'settlement';
}

/**
 * Price a request at measured provider cost plus the platform fee.
 *
 * This is the seam cost-plus was missing. `quoteFromCogs` shipped with ADR 0009
 * and was reachable only from its own tests, so `X402_COST_PLUS=true` changed
 * what the discovery surfaces advertised and nothing about what was charged —
 * the gateway published $1.54/$4.84 per million while billing the rate card's
 * $3.00/$9.00.
 *
 * It lives here rather than in `pricing.js` because COGS is async: the provider's
 * real per-token rate comes from the live catalogue, and `quoteTask`/`quoteUsage`
 * are deliberately sync and pure. `priceUSDCResolved` already awaits the
 * catalogue to resolve the model, so the rate is one lookup away.
 *
 * Output is estimated at `max_tokens` for the same reason the rate card quotes
 * it there — the `exact` scheme needs a price before the work runs. Rolling
 * settlement (ADR 0008) is what replaces the estimate with measured usage.
 *
 * @returns {Promise<object|null>} a quote, or null when cost-plus cannot price
 *   this request and the caller should fall back to the rate card
 */
async function costPlusQuote(body, resolvedModel, cfg) {
  const modelId = resolvedModel || body?.model_id || body?.model || null;
  if (!modelId) return null;

  const promptTokens = promptTokensFor(body);
  const openrouter = isOpenRouterCatalogId(modelId);
  const maxOutputTokens = openrouter
    ? capOpenRouterOutputTokens(quotedMaxOutputTokens(body))
    : quotedMaxOutputTokens(body);
  const { amount: cogs, basis, rate } = await estimateCogsFromRequest({
    modelId,
    promptTokens,
    maxOutputTokens,
  });

  // No published rate for this model, or the catalogue is down. Falling through
  // to the rate card is the only safe move: pricing an unknown cost at cost-plus
  // would quote every such call at the floor, which is how a $0.20 job bills at
  // $0.01. Better to overcharge against a card we own than to give work away.
  if (basis !== 'estimated') return null;

  const priced = openrouter
    ? quoteOpenRouterFromCogs(cogs, { tier2: wantsSettlementProof(body) })
    : quoteFromCogs(cogs, {
      usdcFloor: cfg.usdcFloor ?? cfg.usdcPriceDefault,
      tier2: wantsSettlementProof(body),
    });

  return {
    ...priced,
    prompt_tokens: promptTokens,
    max_output_tokens: maxOutputTokens,
    // The provider's own rate, not ours — under cost-plus this is the input to
    // the price rather than the price itself, and it is the figure the receipt's
    // `provider_cogs.actual` can be checked against.
    rate: perMillion(rate),
  };
}

/** A per-token provider rate as whole USDC base units per million tokens. */
function perMillion(rate) {
  if (!rate) return null;
  const scale = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1e6 * 1e6) : null);
  return { in: scale(rate.input), out: scale(rate.output) };
}

/**
 * Rewrite a request body so `model_id` names the model that will serve it.
 *
 * @returns {Promise<{body: object, model: string|null, requested: string|null}>}
 *   `model` is null when nothing could be resolved (unknown id, or catalog down),
 *   in which case `body` is returned unchanged.
 */
export async function resolvePricingModel(body = {}) {
  const requested = body?.model_id || body?.model || null;
  if (!requested) return { body, model: null, requested };

  try {
    const { models } = await getHubCatalog();
    const res = resolveCatalogModel(requested, models, {
      modality: 'chat',
      shape: requestShape(body),
    });
    // An unservable model is not repriced — it will fail routing, and quoting it
    // at the default rate is the least surprising thing to do with a request that
    // is about to be rejected anyway.
    if (res.ok) {
      return { body: { ...body, model_id: res.model.id }, model: res.model.id, requested };
    }
  } catch {
    // Never fail a payable request because the catalog poll is down.
  }
  return { body, model: null, requested };
}

/** Base Sepolia USDC. A settlement that names this asset is not Base mainnet. */
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

function preSettleFail(reason) {
  return { kind: 'failed', reason, preSettle: true };
}

function networksMatch(a, b) {
  if (a == null || a === '' || b == null || b === '') return false;
  return fromCaip2Network(a) === fromCaip2Network(b);
}

/** EVM addresses compare checksummed. Solana compares exact base58, never lowercased. */
function payeesEqual(a, b, solana) {
  // A number or object in a payee field fails closed. It is not skipped and not stringified into a match.
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === '' || b === '') return false;
  const left = a;
  const right = b;
  if (solana) return left === right;
  try {
    return getAddress(left) === getAddress(right);
  } catch {
    return left === right;
  }
}

function evmAssetAddress(raw) {
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(raw)) return null;
  try { return getAddress(raw); } catch { return null; }
}

/** Every recipient the client named. One matching field must not hide another. */
function declaredPayees(decoded) {
  if (!decoded) return [];
  const found = [];
  // Any non-empty value counts, not only strings: a number or object in a
  // payee field must fail the match, not be skipped.
  const push = (value) => {
    if (value != null && value !== '') found.push(value);
  };
  push(decoded.payTo);
  push(decoded.accepted?.payTo);
  push(decoded.payload?.authorization?.to);
  const auth = decoded.authorization;
  if (auth && typeof auth === 'object') {
    push(auth.to);
    if (auth.message && typeof auth.message === 'object') push(auth.message.to);
  }
  return found;
}

function declaredEvmAsset(decoded) {
  if (!decoded) return null;
  const candidates = [
    decoded.accepted?.asset,
    decoded.asset,
    decoded.authorization?.domain?.verifyingContract,
    decoded.payload?.authorization?.domain?.verifyingContract,
  ];
  for (const candidate of candidates) {
    const addr = evmAssetAddress(candidate);
    if (addr) return addr;
  }
  return null;
}

function expectedPayee(pinned, cfg, payTo) {
  if (isSolanaNetwork(pinned.network)) return cfg.solana?.payTo || null;
  return payTo || cfg.payTo || null;
}

function configuredShortNetworks(cfg) {
  const out = [];
  if (cfg.network) out.push(fromCaip2Network(cfg.network));
  if (cfg.solana?.enabled && cfg.solana.network) out.push(fromCaip2Network(cfg.solana.network));
  return out;
}

/**
 * Challenge, payee, and network checks that do not call the facilitator.
 * @returns {object|null} a pre-settle failure, or null when the challenge may proceed
 */
function challengeBindingRefusal(pinned, paymentHeader, cfg, { evmOnly = false, payTo = null } = {}) {
  if (evmOnly && isSolanaNetwork(pinned.network)) {
    return preSettleFail('register_base_only');
  }
  if (arcRefused(pinned.network)) return preSettleFail('network_not_accepted');
  const allowed = configuredShortNetworks(cfg);
  if (!allowed.includes(fromCaip2Network(pinned.network))) {
    return preSettleFail('network_not_accepted');
  }
  const headerNet = paymentHeaderNetwork(paymentHeader);
  if (headerNet && !networksMatch(headerNet, pinned.network)) {
    return preSettleFail('network_not_accepted');
  }
  const decoded = decodePaymentHeader(paymentHeader);
  const asset = declaredEvmAsset(decoded);
  const pinnedShort = fromCaip2Network(pinned.network);
  if (asset && pinnedShort === 'base' && asset === getAddress(BASE_SEPOLIA_USDC)) {
    return preSettleFail('network_not_accepted');
  }
  const pinnedAsset = evmAssetAddress(pinned.asset);
  if (asset && pinnedAsset && asset !== pinnedAsset) {
    return preSettleFail('network_not_accepted');
  }
  if (isArcId(pinned.network)
    && (!arcAssetAllowed(pinned.network, pinnedAsset) || (asset && !arcAssetAllowed(pinned.network, asset)))) {
    return preSettleFail('network_not_accepted');
  }
  const solana = isSolanaNetwork(pinned.network);
  const wantPayee = expectedPayee(pinned, cfg, payTo);
  if (!payeesEqual(pinned.payTo, wantPayee, solana)) {
    return preSettleFail('challenge_mismatch');
  }
  for (const payee of declaredPayees(decoded)) {
    if (!payeesEqual(payee, wantPayee, solana)) {
      return preSettleFail('challenge_mismatch');
    }
  }
  return null;
}

/**
 * Run the x402 handshake for a task request. Returns a decision the caller acts on:
 *   { kind:'challenge', body }     → no X-PAYMENT present; reply 402 with this body
 *   { kind:'settled', paymentRef, quotedAmount, settledAmount }
 *                                  → payment verified + settled (paymentRef = network:txRef).
 *                                    `quotedAmount` is the server quote (`challenge.amount`).
 *                                    It is not copied from the settled transfer.
 *                                    With the payment-binding guard on, `settledAmount` is
 *                                    `signedPaid` (the EIP-3009 value on the authorization
 *                                    sent to the facilitator), not `challenge.amount`.
 *                                    Solana has no EIP-3009 value, so that path uses the
 *                                    server quote. An unsigned copy or a client amount
 *                                    label cannot raise it. A signed overpay of quote+1
 *                                    settles as quote+1. Callers keep the two figures
 *                                    separate and must NOT trust `body.amount`.
 *   { kind:'failed', reason }      → verify/settle failed; caller decides fallback vs error
 *
 * @param {Object} req  Express-like request ({ headers, body })
 * @param {{ taskId:string, cfg?:Object, body?:Object, baseUrl?:string, resource?:string }} opts
 *   `body` prices something other than `req.body` verbatim — `/v1` caps `max_tokens`
 *   before serving, and quoting the uncapped figure would bill for output the
 *   caller cannot receive.
 *   `baseUrl` is the public base URL for building absolute resource links (required
 *   for CDP Bazaar cataloging). Example: https://api.chit402.com
 *   `resource` is the absolute catalog URL for this challenge (default: /task-request).
 */
export async function runX402Handshake(req, {
  taskId,
  cfg = config.x402,
  body = null,
  amount = null,
  baseUrl = null,
  resource = null,
  l1Anchor = null,
  quoteOpts = null,
  evmOnly = false,
  expectedPayer = null,
  payTo = null,
  strictTaskId = false,
  store = null,
  serveStoredResponse = false,
} = {}) {
  const gate = capGate();
  if (gate.paused) {
    return { kind: 'issuance_paused', status: 503, reason: 'issuance_paused' };
  }
  const priceBody = body || req.body;
  const bindParse = parseIssuanceBindFromBody(priceBody);
  if (bindParse.requested && !bindParse.ok) {
    return { kind: 'failed', reason: bindParse.reason };
  }
  // Facilitator URL is server config only. Base mainnet does not fill in a CDP
  // default: a null facilitatorUrl stays null and settle returns
  // gateway_not_configured. Base Sepolia may still use the public reference.
  const provider = (cfg.facilitatorProvider || 'zan').toLowerCase() === 'x402' ? 'x402' : 'zan';
  // x402: only facilitatorUrl. Do NOT fall back to ZAN_X402_GATEWAY_URL —
  // that silently routes live demos through the local mock.
  const gatewayUrl = provider === 'x402' ? (cfg.facilitatorUrl || null) : cfg.gatewayUrl;
  const gwOpts = {
    provider,
    gatewayUrl,
    apiKey: cfg.apiKey,
    store: challengeStore,
    network: cfg.network,
  };
  // Accept both v1 (X-PAYMENT) and v2 (PAYMENT-SIGNATURE) headers.
  // CDP-native buyers like Bankr send PAYMENT-SIGNATURE; the XFuel SDK sends X-PAYMENT.
  const { header: paymentHeader, version: clientVersion } = extractPaymentHeader(req);

  // Step 1 — no payment yet: issue a bound 402 challenge.
  // The challenge includes the CDP Bazaar extension for discovery cataloging.
  // Dual-network (2026-08-22): include Solana accepts entry when cfg.solana.enabled.
  if (!paymentHeader) {
    // A spent challenge without the original proof is a replay refusal.
    // An unconfirmed challenge stays unconfirmed until reconcile; a new 402
    // would invite a second payment for the same attempt.
    const earlyNonce = extractPaymentNonce(req);
    if (earlyNonce && bindingEnforced(cfg)) {
      const activeStore = store || getActiveChallengeStore() || challengeStore;
      if (typeof activeStore?.isSpent === 'function' && activeStore.isSpent(earlyNonce)) {
        return { kind: 'failed', reason: 'payment_replayed', code: 'payment_replayed', preSettle: true };
      }
      const pendingChallenge = typeof activeStore?.get === 'function' ? activeStore.get(earlyNonce) : null;
      if (pendingChallenge?.state === 'unknown') {
        return { kind: 'failed', reason: 'settle_unconfirmed', code: 'settle_unconfirmed', preSettle: true };
      }
    }
    const charge = amount != null ? String(amount) : await priceUSDCResolved(priceBody, cfg, quoteOpts || {});
    let issuance_bind = null;
    if (bindParse.requested && bindParse.ok) {
      issuance_bind = {
        required: true,
        ...bindParse.bind,
      };
    }
    const activeStore = store || getActiveChallengeStore() || challengeStore;
    const issueBlock = await readHeadBlock(evmRpcUrlFor(cfg.network, cfg), 250);
    // Variant B is the chat door only. Exact pathname, not isV1Chat
    // (that helper also matches /a2a-message). /v1/responses, /a2a-message,
    // and /task-request set their own descriptions inside buildPaymentChallenge.
    // Register and the board stamp keep the shared default.
    const challengeFields = {
      taskId,
      maxAmountRequired: charge,
      network: cfg.network,
      asset: cfg.asset,
      payTo: payTo || cfg.payTo,
      baseUrl,  // Required for absolute resource URL (CDP Bazaar cataloging)
      resource,
      issuance_bind,
      // Solana as second payment network (optional). Register is Base-only.
      solana: evmOnly || !cfg.solana?.enabled ? undefined : {
        enabled: true,
        payTo: cfg.solana.payTo,
        network: cfg.solana.network,
      },
    };
    if (isChatCompletionsResource(resource)) {
      challengeFields.description = listingVariantB(enabledPaymentNetworks({
        network: cfg.network,
        solana: challengeFields.solana,
      }));
    }
    const { body: challengeBody } = await buildPaymentChallenge(
      challengeFields,
      { store: activeStore, issueBlock },
    );
    const qHash = quoteBodyHash(priceBody);
    for (const entry of challengeBody?.accepts || []) {
      const issuedNonce = entry?.extra?.nonce;
      if (!issuedNonce) continue;
      const rec = activeStore.get(issuedNonce);
      if (!rec) continue;
      rec.quoteBodyHash = qHash;
      rec.routeQuote = charge;
      rec.quotePrice = charge;
      rec.quoteRoute = canonicalPaidRoute(rec.resource);
      if (bindParse.requested && bindParse.ok && entry === challengeBody.accepts[0]) {
        const stored = issuanceBindForChallenge(bindParse.bind, {
          challengeNonce: issuedNonce,
          settlementContract: entry.asset,
        });
        if (!stored.ok) return { kind: 'failed', reason: stored.reason };
        rec.issuance_bind = { required: true, ...stored.bind };
      }
      activeStore.put(issuedNonce, rec);
    }
    return { kind: 'challenge', body: challengeBody };
  }

  // Step 2 — payment present. A route that names expectedPayer (register) must
  // match EIP-3009 authorization.from before verify or settle. A Solana
  // payload on an EVM-only route is refused the same way. Neither path
  // calls the facilitator.
  if (evmOnly || expectedPayer) {
    const claimedNetwork = paymentHeaderNetwork(paymentHeader);
    if (evmOnly && isSolanaNetwork(claimedNetwork)) {
      return { kind: 'failed', reason: 'register_base_only', preSettle: true };
    }
    if (expectedPayer) {
      const declared = payerFromPaymentHeader(paymentHeader);
      let want = null;
      try { want = getAddress(expectedPayer); } catch { want = null; }
      if (!declared || declared !== want) {
        return { kind: 'failed', reason: 'payer_mismatch', preSettle: true };
      }
    }
  }

  // Payment-binding guard. Off only when cfg.allowUnboundPayments is exactly
  // true (X402_ALLOW_UNBOUND), which is the emergency rollback.
  // The challenge network determines the facilitator route (CDP for Base, PayAI for Solana).
  const nonce = extractPaymentNonce(req);
  if (bindingEnforced(cfg)) {
    return await settleBoundPayment({
      req,
      taskId,
      cfg,
      priceBody,
      amount,
      baseUrl,
      resource,
      l1Anchor,
      quoteOpts,
      expectedPayer,
      payTo,
      strictTaskId,
      store,
      paymentHeader,
      clientVersion,
      nonce,
      serveStoredResponse,
      resolveQuote: async () => await priceUSDCResolved(priceBody, cfg, quoteOpts || {}),
    });
  }
  noteUnboundUse('runX402Handshake', { taskId });
  // Rollback only. The enforced path returned above.
  const allowUnbound = true;
  const releaseClaim = () => {};
  const signedPaid = null;
  // Pass the client x402 version so the facilitator client sends the right protocol.
  const bound = {
    ...gwOpts,
    store: store || getActiveChallengeStore() || challengeStore,
    nonce,
    x402Version: clientVersion,
    allowUnbound: true,
    solanaFacilitatorUrl: cfg.solana?.facilitatorUrl || null,
    cfg,
  };

  const v = await verifyPayment(paymentHeader, bound);
  if (!v.valid) {
    releaseClaim();
    return { kind: 'failed', reason: v.reason || 'verify_failed' };
  }

  // Read the challenge BEFORE settling — settle marks the nonce spent and drops the record.
  // Verify is idempotent and does not.
  const challenge = nonce ? bound.store.get(nonce) : null;
  let boundAmount;
  if (!allowUnbound && signedPaid != null) {
    // Guard on: the settled transfer is the facilitator-bound authorization.
    // quotedAmount stays challenge.amount and is not this value.
    boundAmount = signedPaid;
  } else {
    try {
      boundAmount = challenge?.amount
        ?? (amount != null ? String(amount) : await priceUSDCResolved(priceBody, cfg, quoteOpts || {}));
    } catch (err) {
      // Legacy path only: a verified payment whose price lookup throws uses the floor.
      boundAmount = String(cfg.usdcFloor ?? cfg.usdcPriceDefault ?? '2000');
      logger.warn({ err: err.message, taskId }, 'x402: priceUSDCResolved failed after verify; using floor');
    }
  }
  // The receipt network is the server challenge's network. Never relabel a
  // client-chosen chain as cfg.network.
  const settledNetwork = challenge?.network || (allowUnbound ? cfg.network : null);
  if (!settledNetwork) {
    releaseClaim();
    return preSettleFail('challenge_required');
  }

  let bindCheck = null;
  if (challenge?.issuance_bind?.required) {
    bindCheck = verifyIssuanceBindAtSettle({
      storedBind: challenge.issuance_bind,
      paymentHeader,
      challengeNonce: nonce,
      settlementContract: challenge.asset,
    });
    if (!bindCheck.ok) {
      releaseClaim();
      return { kind: 'failed', reason: bindCheck.reason };
    }
  }

  const s = await settlePayment(paymentHeader, bound);
  if (!s.settled) {
    releaseClaim();
    return { kind: 'failed', reason: s.reason || 'settle_failed' };
  }

  let issuance_commitment = null;
  let dispute_window = null;
  if (bindCheck?.ok) {
    issuance_commitment = buildIssuanceCommitmentPublic(bindCheck.bind, bindCheck.commitment);
    issuance_commitment.authorization = bindCheck.authorization;
  }

  if (issuance_commitment) {
    let anchor;
    try {
      anchor = await fetchBaseL1Anchor(l1Anchor);
    } catch (err) {
      logger.warn({ err: err.message, taskId }, 'x402: dispute window anchor failed');
      releaseClaim();
      return { kind: 'failed', reason: 'dispute_window_anchor_failed' };
    }
    try {
      dispute_window = buildDisputeWindow({
        chainId: anchor.chain_id,
        anchorBlock: anchor.block_number,
        anchorTimestamp: anchor.timestamp,
        durationSec: cfg.issuanceDisputeWindowSec,
        anchorSource: anchor.anchor_source || null,
      });
    } catch (err) {
      logger.warn({ err: err.message, taskId }, 'x402: dispute window build failed');
      releaseClaim();
      return { kind: 'failed', reason: 'dispute_window_anchor_failed' };
    }
  }

  if (!allowUnbound) {
    if (!s.txRef || s.txRef === 'unknown') {
      logger.error({ taskId }, 'x402: settle returned no transaction; refusing receipt');
      releaseClaim();
      return { kind: 'failed', reason: 'settle_unconfirmed' };
    }
    if (s.network && !networksMatch(s.network, settledNetwork)) {
      logger.error(
        { taskId, network: s.network },
        'x402: settle network does not match the server challenge',
      );
      releaseClaim();
      return { kind: 'failed', reason: 'network_not_accepted' };
    }
  }

  const txRef = allowUnbound ? (s.txRef || 'unknown') : s.txRef;
  const payerWallet = s.payer || v.payer || payerFromPaymentHeader(paymentHeader) || null;
  const quotedAmount = challenge?.amount != null ? String(challenge.amount) : null;
  const house = await houseSettlementIdentity({
    paymentHeader,
    challenge,
    chain: null,
    txRef,
    cfg,
  });
  return {
    kind: 'settled',
    paymentRef: `${settledNetwork}:${txRef}`,
    quotedAmount,
    settledAmount: String(boundAmount),
    payerWallet,
    payTo: challenge?.payTo || null,
    asset: challenge?.asset || 'USDC',
    issuance_commitment,
    dispute_window,
    chainId: house.chainId,
    nonce: house.nonce,
    token: house.token,
    authorizer: house.authorizer,
    observation: house.observation,
  };
}
