/**
 * Possession-gated buyer acceptance writes and reads.
 *
 * Routes stay in server.js. This module verifies receipts, binds the live
 * finalized payment, signs issuer receive-time JWTs, and appends side rows.
 * Writes are $0. Caller chain snapshots are ignored.
 */
import { decodeReceiptClaims } from './receipt.js';
import { getIssuerPublicKeyJwk, signJwsAsync, verifyJws } from './issuer-key.js';
import {
  ACCEPTANCE_DOMAIN,
  ACCEPTANCE_SCHEMA,
  ACCEPTANCE_TYPES,
  DISPUTE_DOMAIN,
  DISPUTE_SCHEMA,
  DISPUTE_TYPES,
  RESOLUTION_DOMAIN,
  RESOLUTION_SCHEMA,
  RESOLUTION_TYPES,
  REVERSAL_SCHEMA,
  acceptanceTypedMessage,
  bindBuyerSignature,
  canonicalHex32,
  decideNonceAppend,
  decidePointsTo,
  disputeTypedMessage,
  evaluateAcceptanceState,
  findRowByDigest,
  offerWindowFromReceipt,
  projectAcceptanceBookFields,
  projectAcceptanceRow,
  receiptRefFromJws,
  resolutionTypedMessage,
  rowDigestOf,
  signedDigestOf,
  summarizeAcceptanceRows,
  validateAcceptanceInput,
  validateDisputeInput,
  validateResolutionInput,
  validateReversalInput,
} from './buyer-acceptance.js';
import {
  readFinalizedHead,
  readFinalizedPayment,
  readFinalizedSettlement,
} from './buyer-acceptance-chain.js';
import {
  appendBuyerAcceptanceRow,
  readAllBuyerAcceptanceRows,
  readBuyerAcceptanceRows,
} from './buyer-acceptance-store.js';

const ISSUER_TYP = 'chit402-buyer-acceptance+jwt';
const writeTails = new Map();

function fail(status, error, extra = {}) {
  return { ok: false, status, error, ...extra };
}

export function acceptanceFailureStatus(written) {
  const status = Number(written && written.status);
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
  return 400;
}

async function withAgentWriteLock(agentId, fn) {
  const key = String(agentId);
  const prev = writeTails.get(key) || Promise.resolve();
  let unlock;
  const gate = new Promise((resolve) => {
    unlock = resolve;
  });
  writeTails.set(key, prev.then(() => gate));
  await prev;
  try {
    return await fn();
  } finally {
    unlock();
  }
}

function txHashFromReceiptRef(ref) {
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  const text = ref.trim().toLowerCase();
  if (/^0x[0-9a-f]{64}$/.test(text)) return text;
  if (text.startsWith('base:') && /^0x[0-9a-f]{64}$/.test(text.slice(5))) return text.slice(5);
  if (text.startsWith('eip155:8453:') && /^0x[0-9a-f]{64}$/.test(text.slice('eip155:8453:'.length))) {
    return text.slice('eip155:8453:'.length);
  }
  return null;
}

function samePaymentRef(a, b) {
  if (!a || !b) return false;
  const chainA = a.chain_id == null ? 8453 : Number(a.chain_id);
  const chainB = b.chain_id == null ? 8453 : Number(b.chain_id);
  return chainA === chainB
    && String(a.tx_hash || '').toLowerCase() === String(b.tx_hash || '').toLowerCase()
    && Number(a.log_index) === Number(b.log_index);
}

function findAcceptanceDuplicate(rows, parsed) {
  return (Array.isArray(rows) ? rows : []).find((row) => (
    row?.schema === ACCEPTANCE_SCHEMA
    && (
      canonicalHex32(row.receipt_ref) === parsed.value.receipt_ref
      || samePaymentRef(row.payment_ref, parsed.value.payment_ref)
    )
  )) || null;
}

function acceptanceImmutable(duplicate, agentId, parsed) {
  if (!duplicate) return null;
  const sameAgent = String(duplicate.agent_id) === String(agentId);
  const sameNonce = canonicalHex32(duplicate.row_nonce) === parsed.value.row_nonce;
  if (!sameAgent || !sameNonce) return fail(409, 'acceptance_immutable');
  return null;
}

function settlementKey(txHash, logIndex) {
  return `${String(txHash || '').toLowerCase()}:${Number(logIndex)}`;
}

function chainOpts(opts) {
  return {
    reader: opts.reader,
    env: opts.env || process.env,
  };
}

export function verifyCarriedReceipt(jws) {
  if (typeof jws !== 'string' || jws.length === 0) return fail(400, 'receipt_jws_required');
  const jwk = getIssuerPublicKeyJwk();
  const verified = verifyJws(jws, jwk);
  if (!verified.valid) return fail(400, 'receipt_jws_invalid');
  const claims = verified.payload || decodeReceiptClaims({ issuer_signature: { jws } });
  if (!claims || typeof claims !== 'object') return fail(400, 'receipt_jws_invalid');
  return {
    ok: true,
    claims,
    receipt_ref: receiptRefFromJws(jws),
    offer_window_s: offerWindowFromReceipt(claims),
    payment_tx: txHashFromReceiptRef(claims?.payment?.ref),
  };
}

function receiptPaymentMatches(receipt, paymentRef) {
  if (!receipt?.payment_tx) return false;
  return receipt.payment_tx === paymentRef.tx_hash;
}

async function issuerAttest(row, receivedAt) {
  const claims = {
    schema: row.schema,
    agent_id: row.agent_id,
    row_digest: row.row_digest,
    received_at: receivedAt,
    attests: 'issuer_receive_time',
  };
  const { jws } = await signJwsAsync(claims, { typ: ISSUER_TYP });
  return jws;
}

function storeOpts(opts) {
  return {
    env: opts.env || process.env,
    ledgerDir: opts.ledgerDir || null,
    dir: opts.dir,
  };
}

function existingRows(agentId, opts) {
  return readBuyerAcceptanceRows(agentId, storeOpts(opts));
}

function allRows(opts) {
  return readAllBuyerAcceptanceRows(storeOpts(opts));
}

async function bindPayment(paymentRef, opts) {
  return readFinalizedPayment(paymentRef, chainOpts(opts));
}

export async function writeAcceptance(agentId, body, opts = {}) {
  return withAgentWriteLock(agentId, () => writeAcceptanceLocked(agentId, body, opts));
}

async function writeAcceptanceLocked(agentId, body, opts = {}) {
  const parsed = validateAcceptanceInput(body);
  if (!parsed.ok) return parsed;
  const receipt = verifyCarriedReceipt(parsed.value.receipt_jws);
  if (!receipt.ok) return receipt;
  if (receipt.receipt_ref !== parsed.value.receipt_ref) return fail(400, 'receipt_ref_mismatch');
  if (!receiptPaymentMatches(receipt, parsed.value.payment_ref)) {
    return fail(400, 'payment_ref_mismatch');
  }
  const live = await bindPayment(parsed.value.payment_ref, opts);
  if (!live.ok) return live;
  const typed = acceptanceTypedMessage(parsed.value);
  const bound = bindBuyerSignature({
    domain: ACCEPTANCE_DOMAIN,
    types: ACCEPTANCE_TYPES,
    message: typed,
    buyerSig: parsed.value.buyer_sig,
    claimedSigner: parsed.value.signer,
    authorizer: live.authorizationKey.authorizer,
  });
  if (!bound.ok) return bound;

  const offerWindow = receipt.offer_window_s;
  const windowMismatch = parsed.value.window_s != null
    && offerWindow != null
    && parsed.value.window_s !== offerWindow;
  const row = {
    schema: ACCEPTANCE_SCHEMA,
    agent_id: Number(agentId),
    receipt_ref: parsed.value.receipt_ref,
    payment_ref: live.payment_ref,
    authorizationKey: live.authorizationKey,
    finalized_block: { number: live.finalized_block.number, hash: live.finalized_block.hash },
    payment_block: live.payment_block,
    outcome: 'accept',
    received_digest: parsed.value.received_digest,
    signed_at: parsed.value.signed_at,
    row_nonce: parsed.value.row_nonce,
    signer: bound.signer,
    buyer_sig: parsed.value.buyer_sig,
    amount: live.amount,
    offer_window_s: offerWindow,
  };
  if (live.payee) row.payee = live.payee;
  if (parsed.value.window_s != null) row.window_s = parsed.value.window_s;
  if (offerWindow != null) row.window_s = offerWindow;
  if (windowMismatch) {
    row.window_mismatch = true;
    row.buyer_window_s = parsed.value.window_s;
  }
  row.signed_digest = signedDigestOf({ ...row, buyer_sig: parsed.value.buyer_sig });
  return withAgentWriteLock('*', async () => {
    const immutable = acceptanceImmutable(findAcceptanceDuplicate(allRows(opts), parsed), agentId, parsed);
    if (immutable) return immutable;
    const decision = decideNonceAppend(existingRows(agentId, opts), {
      rowNonce: row.row_nonce,
      signedDigest: row.signed_digest,
    });
    if (!decision.ok) return decision;
    if (decision.idempotent) {
      return { ok: true, idempotent: true, row: projectAcceptanceRow(decision.row) };
    }
    const receivedAt = new Date().toISOString();
    row.received_at = receivedAt;
    row.row_digest = signedDigestOf(row);
    row.issuer_jws = await issuerAttest(row, receivedAt);
    const againImmutable = acceptanceImmutable(findAcceptanceDuplicate(allRows(opts), parsed), agentId, parsed);
    if (againImmutable) return againImmutable;
    const again = decideNonceAppend(existingRows(agentId, opts), {
      rowNonce: row.row_nonce,
      signedDigest: row.signed_digest,
    });
    if (!again.ok) return again;
    if (again.idempotent) {
      return { ok: true, idempotent: true, row: projectAcceptanceRow(again.row) };
    }
    const appended = appendBuyerAcceptanceRow(agentId, row, storeOpts(opts));
    if (!appended.ok) return appended;
    return { ok: true, idempotent: false, row: projectAcceptanceRow(row) };
  });
}

export async function writeDispute(agentId, body, opts = {}) {
  return withAgentWriteLock(agentId, () => writeDisputeLocked(agentId, body, opts));
}

async function writeDisputeLocked(agentId, body, opts = {}) {
  const parsed = validateDisputeInput(body);
  if (!parsed.ok) return parsed;
  const rows = existingRows(agentId, opts);
  const acceptance = findRowByDigest(rows, parsed.value.points_to);
  if (acceptance && acceptance.schema !== 'chit402.buyer_acceptance.v1') {
    return fail(409, 'points_to_unknown');
  }
  if (!acceptance) {
    if (parsed.value.points_to !== parsed.value.receipt_ref) {
      const foreign = findRowByDigest(allRows(opts), parsed.value.points_to);
      if (foreign && String(foreign.agent_id) !== String(agentId)) {
        return fail(409, 'points_to_cross_agent');
      }
      return fail(409, 'points_to_unknown');
    }
    if (!parsed.value.receipt_jws) return fail(400, 'receipt_jws_required');
  } else if (String(acceptance.agent_id) !== String(agentId)) {
    return fail(409, 'points_to_cross_agent');
  }

  let authorizer = acceptance?.authorizationKey?.authorizer || null;
  let live = null;
  if (parsed.value.receipt_jws) {
    const receipt = verifyCarriedReceipt(parsed.value.receipt_jws);
    if (!receipt.ok) return receipt;
    if (receipt.receipt_ref !== parsed.value.receipt_ref) return fail(400, 'receipt_ref_mismatch');
    if (!receiptPaymentMatches(receipt, parsed.value.payment_ref)) {
      return fail(400, 'payment_ref_mismatch');
    }
  }
  if (acceptance) {
    if (canonicalHex32(acceptance.receipt_ref) !== parsed.value.receipt_ref) {
      return fail(400, 'receipt_ref_mismatch');
    }
    if (!samePaymentRef(acceptance.payment_ref, parsed.value.payment_ref)) {
      return fail(400, 'payment_ref_mismatch');
    }
  }
  live = await bindPayment(parsed.value.payment_ref, opts);
  if (!live.ok) return live;
  if (!authorizer) authorizer = live.authorizationKey.authorizer;
  if (acceptance && acceptance.authorizationKey?.authorizer
    && acceptance.authorizationKey.authorizer !== live.authorizationKey.authorizer) {
    return fail(400, 'signer_mismatch');
  }
  const typed = disputeTypedMessage(parsed.value);
  const bound = bindBuyerSignature({
    domain: DISPUTE_DOMAIN,
    types: DISPUTE_TYPES,
    message: typed,
    buyerSig: parsed.value.buyer_sig,
    claimedSigner: parsed.value.signer,
    authorizer,
  });
  if (!bound.ok) return bound;

  const row = {
    schema: DISPUTE_SCHEMA,
    agent_id: Number(agentId),
    receipt_ref: parsed.value.receipt_ref,
    payment_ref: live.payment_ref,
    authorizationKey: live.authorizationKey,
    finalized_block: { number: live.finalized_block.number, hash: live.finalized_block.hash },
    payment_block: live.payment_block,
    points_to: parsed.value.points_to,
    reason: parsed.value.reason,
    row_nonce: parsed.value.row_nonce,
    signer: bound.signer,
    buyer_sig: parsed.value.buyer_sig,
  };
  if (parsed.value.evidence_digest) row.evidence_digest = parsed.value.evidence_digest;
  row.signed_digest = signedDigestOf({ ...row, buyer_sig: parsed.value.buyer_sig });
  const decision = decideNonceAppend(existingRows(agentId, opts), {
    rowNonce: row.row_nonce,
    signedDigest: row.signed_digest,
  });
  if (!decision.ok) return decision;
  if (decision.idempotent) {
    return { ok: true, idempotent: true, row: projectAcceptanceRow(decision.row) };
  }
  const receivedAt = new Date().toISOString();
  row.received_at = receivedAt;
  row.row_digest = signedDigestOf(row);
  row.issuer_jws = await issuerAttest(row, receivedAt);
  const again = decideNonceAppend(existingRows(agentId, opts), {
    rowNonce: row.row_nonce,
    signedDigest: row.signed_digest,
  });
  if (!again.ok) return again;
  if (again.idempotent) {
    return { ok: true, idempotent: true, row: projectAcceptanceRow(again.row) };
  }
  const appended = appendBuyerAcceptanceRow(agentId, row, storeOpts(opts));
  if (!appended.ok) return appended;
  return { ok: true, idempotent: false, row: projectAcceptanceRow(row) };
}

export async function writeResolution(agentId, body, opts = {}) {
  return withAgentWriteLock(agentId, () => writeResolutionLocked(agentId, body, opts));
}

async function writeResolutionLocked(agentId, body, opts = {}) {
  const parsed = validateResolutionInput(body);
  if (!parsed.ok) return parsed;
  const rows = existingRows(agentId, opts);
  const pointed = decidePointsTo(allRows(opts), parsed.value.points_to, {
    agentId,
    schemas: [DISPUTE_SCHEMA],
  });
  if (!pointed.ok) return pointed;
  const dispute = pointed.row;
  const liveHead = await readFinalizedHead(chainOpts(opts));
  if (!liveHead.ok) return liveHead;
  if (parsed.value.buyer_sig) {
    const typed = resolutionTypedMessage(parsed.value);
    const bound = bindBuyerSignature({
      domain: RESOLUTION_DOMAIN,
      types: RESOLUTION_TYPES,
      message: typed,
      buyerSig: parsed.value.buyer_sig,
      claimedSigner: null,
      authorizer: dispute.authorizationKey?.authorizer || dispute.signer,
    });
    if (!bound.ok) return bound;
  }
  const row = {
    schema: RESOLUTION_SCHEMA,
    agent_id: Number(agentId),
    receipt_ref: dispute.receipt_ref,
    payment_ref: dispute.payment_ref,
    points_to: parsed.value.points_to,
    resolution: parsed.value.resolution,
    evidence_digest: parsed.value.evidence_digest,
    row_nonce: parsed.value.row_nonce,
    finalized_block: liveHead.finalized_block,
  };
  if (parsed.value.buyer_sig) row.buyer_sig = parsed.value.buyer_sig;
  row.signed_digest = signedDigestOf(row);
  const decision = decideNonceAppend(existingRows(agentId, opts), {
    rowNonce: row.row_nonce,
    signedDigest: row.signed_digest,
  });
  if (!decision.ok) return decision;
  if (decision.idempotent) {
    return { ok: true, idempotent: true, row: projectAcceptanceRow(decision.row) };
  }
  const receivedAt = new Date().toISOString();
  row.received_at = receivedAt;
  row.row_digest = signedDigestOf(row);
  row.issuer_jws = await issuerAttest(row, receivedAt);
  const again = decideNonceAppend(existingRows(agentId, opts), {
    rowNonce: row.row_nonce,
    signedDigest: row.signed_digest,
  });
  if (!again.ok) return again;
  if (again.idempotent) {
    return { ok: true, idempotent: true, row: projectAcceptanceRow(again.row) };
  }
  const appended = appendBuyerAcceptanceRow(agentId, row, storeOpts(opts));
  if (!appended.ok) return appended;
  return { ok: true, idempotent: false, row: projectAcceptanceRow(row) };
}

export async function writeReversal(agentId, body, opts = {}) {
  return withAgentWriteLock(agentId, () => writeReversalLocked(agentId, body, opts));
}

async function writeReversalLocked(agentId, body, opts = {}) {
  const parsed = validateReversalInput(body);
  if (!parsed.ok) return parsed;
  const rows = existingRows(agentId, opts);
  const pointed = decidePointsTo(allRows(opts), parsed.value.points_to, {
    agentId,
    schemas: [ACCEPTANCE_SCHEMA],
  });
  if (!pointed.ok) return pointed;
  if (parsed.value.continues_from) {
    const prior = decidePointsTo(allRows(opts), parsed.value.continues_from, {
      agentId,
      schemas: [REVERSAL_SCHEMA],
    });
    if (!prior.ok) {
      return fail(prior.status, prior.error === 'points_to_cross_agent' ? 'continues_from_cross_agent' : 'continues_from_unknown');
    }
    if (canonicalHex32(prior.row.points_to) !== parsed.value.points_to) {
      return fail(409, 'continues_from_mismatch');
    }
  }
  const live = await readFinalizedSettlement({
    chain_id: 8453,
    tx_hash: parsed.value.tx_hash,
    log_index: parsed.value.log_index,
    block_number: parsed.value.block_number,
    block_hash: parsed.value.block_hash,
  }, chainOpts(opts));
  if (!live.ok) return live;
  const acceptance = pointed.row;
  if (samePaymentRef(acceptance.payment_ref, live.payment_ref)) {
    return fail(400, 'reversal_reuses_payment');
  }
  const payer = String(acceptance.authorizationKey?.authorizer || acceptance.signer || '').toLowerCase();
  const payee = String(acceptance.payee || '').toLowerCase();
  if (!payer || live.transfer?.to !== payer) {
    return fail(400, 'reversal_not_bound');
  }
  if (!payee || live.transfer?.from !== payee) {
    return fail(400, 'reversal_not_bound');
  }
  const paidBlock = Number(acceptance.payment_block?.number);
  const paidIndex = Number(acceptance.payment_ref?.log_index);
  const settledBlock = Number(live.payment_block?.number);
  const settledIndex = Number(live.payment_ref?.log_index);
  if (!Number.isSafeInteger(paidBlock) || !Number.isSafeInteger(paidIndex)
    || !Number.isSafeInteger(settledBlock) || !Number.isSafeInteger(settledIndex)
    || settledBlock < paidBlock
    || (settledBlock === paidBlock && settledIndex <= paidIndex)) {
    return fail(400, 'reversal_before_payment');
  }
  const verifiedAmount = live.amount;
  if (verifiedAmount === '0' || parsed.value.amount === '0'
    || BigInt(verifiedAmount) <= 0n || BigInt(parsed.value.amount) <= 0n) {
    return fail(400, 'invalid_amount');
  }
  if (parsed.value.amount !== verifiedAmount) {
    return fail(400, 'amount_mismatch');
  }
  const row = {
    schema: REVERSAL_SCHEMA,
    agent_id: Number(agentId),
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
    points_to: parsed.value.points_to,
    kind: parsed.value.kind,
    amount: verifiedAmount,
    block_number: live.payment_block.number,
    log_index: live.payment_ref.log_index,
    block_hash: live.payment_block.hash,
    tx_hash: live.payment_ref.tx_hash,
    finalized_block: { number: live.finalized_block.number, hash: live.finalized_block.hash },
    transfer_from: live.transfer.from,
    transfer_to: live.transfer.to,
  };
  if (parsed.value.continues_from) row.continues_from = parsed.value.continues_from;
  if (parsed.value.remaining_owed != null) row.remaining_owed = parsed.value.remaining_owed;
  row.row_nonce = canonicalHex32(body?.row_nonce) || signedDigestOf(row);
  row.signed_digest = signedDigestOf(row);
  const decision = decideNonceAppend(existingRows(agentId, opts), {
    rowNonce: row.row_nonce,
    signedDigest: row.signed_digest,
  });
  if (!decision.ok) return decision;
  if (decision.idempotent) {
    return { ok: true, idempotent: true, row: projectAcceptanceRow(decision.row) };
  }
  const already = existingRows(agentId, opts).find((item) => (
    item?.schema === REVERSAL_SCHEMA
    && settlementKey(item.tx_hash, item.log_index) === settlementKey(live.payment_ref.tx_hash, live.payment_ref.log_index)
  ));
  if (already) {
    return fail(409, 'settlement_already_recorded');
  }
  const receivedAt = new Date().toISOString();
  row.received_at = receivedAt;
  row.row_digest = signedDigestOf(row);
  row.issuer_jws = await issuerAttest(row, receivedAt);
  const again = decideNonceAppend(existingRows(agentId, opts), {
    rowNonce: row.row_nonce,
    signedDigest: row.signed_digest,
  });
  if (!again.ok) return again;
  if (again.idempotent) {
    return { ok: true, idempotent: true, row: projectAcceptanceRow(again.row) };
  }
  const appended = appendBuyerAcceptanceRow(agentId, row, storeOpts(opts));
  if (!appended.ok) return appended;
  return { ok: true, idempotent: false, row: projectAcceptanceRow(row) };
}

export function collectAcceptancePayments(rows) {
  return uniquePayments(rows);
}

function uniquePayments(rows) {
  const seen = new Map();
  for (const row of rows) {
    const ref = row?.payment_ref;
    if (!ref?.tx_hash) continue;
    const key = `${ref.tx_hash}:${ref.log_index}`;
    if (!seen.has(key)) {
      seen.set(key, {
        receipt_ref: row.receipt_ref,
        payment_ref: ref,
        offer_window_s: row.offer_window_s ?? null,
        payment_block: row.payment_block || null,
        original_amount: row.schema === 'chit402.buyer_acceptance.v1' && row.amount ? row.amount : '0',
      });
    } else {
      const current = seen.get(key);
      if (row.offer_window_s != null) current.offer_window_s = row.offer_window_s;
      if (row.schema === 'chit402.buyer_acceptance.v1' && row.amount) {
        current.original_amount = row.amount;
        if (row.payment_block) current.payment_block = row.payment_block;
        if (row.receipt_ref) current.receipt_ref = row.receipt_ref;
      }
    }
  }
  return [...seen.values()];
}

export async function readAcceptanceView(agentId, opts = {}) {
  const rows = existingRows(agentId, opts);
  if (rows.length === 0) {
    const summary = summarizeAcceptanceRows(rows, []);
    return {
      ok: true,
      ...projectAcceptanceBookFields(rows, summary),
      finalized_block: null,
    };
  }
  const head = await readFinalizedHead(chainOpts(opts));
  if (!head.ok) return head;
  const evaluations = [];
  for (const item of uniquePayments(rows)) {
    let paymentBlock = item.payment_block;
    if (!paymentBlock && item.payment_ref) {
      const live = await readFinalizedPayment(item.payment_ref, chainOpts(opts));
      if (!live.ok) return live;
      paymentBlock = live.payment_block;
    }
    evaluations.push(evaluateAcceptanceState(rows, {
      receipt_ref: item.receipt_ref,
      payment_ref: item.payment_ref,
      offer_window_s: item.offer_window_s,
      payment_block: paymentBlock,
      finalized_block: head.finalized_block,
      original_amount: item.original_amount,
    }));
  }
  const summary = summarizeAcceptanceRows(rows, evaluations);
  return {
    ok: true,
    ...projectAcceptanceBookFields(rows, summary),
    finalized_block: { number: head.finalized_block.number, hash: head.finalized_block.hash },
  };
}

export async function attachAcceptanceBookFields(agentId, body, opts = {}) {
  const view = await readAcceptanceView(agentId, opts);
  if (!view.ok) {
    return { ok: false, status: view.status || 502, error: view.error || 'COULD_NOT_CHECK' };
  }
  return {
    ok: true,
    body: {
      ...body,
      acceptance_summary: view.acceptance_summary,
      acceptance_rows: view.acceptance_rows,
    },
  };
}
