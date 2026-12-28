/**
 * Read-only chit402.acceptance_evidence_packet.v1 builder.
 *
 * Collects the stored receipt JWS and this agent's buyer-acceptance rows,
 * re-derives state from those rows and the live finalized clock, then signs
 * issuer_jws with the existing ES256 issuer key. Never writes a store.
 */
import { decodeReceiptClaims } from './receipt.js';
import { getIssuerPublicKeyJwk, initIssuerKey, signJwsAsync, verifyJws } from './issuer-key.js';
import { isCanonicalCompactEs256 } from './jws-canonical.js';
import {
  ACCEPTANCE_SCHEMA,
  DISPUTE_SCHEMA,
  RESOLUTION_SCHEMA,
  REVERSAL_SCHEMA,
  canonicalHex32,
  canonicalJson,
  canonicalLogIndex,
  canonicalPaymentRef,
  canonicalTxHash,
  offerWindowFromReceipt,
  receiptRefFromJws,
  rowDigestOf,
  sha256Hex,
} from './buyer-acceptance.js';
import { readFinalizedHead, readFinalizedPayment } from './buyer-acceptance-chain.js';
import { readBuyerAcceptanceJournal } from './buyer-acceptance-store.js';

export const ACCEPTANCE_EVIDENCE_PACKET_SCHEMA = 'chit402.acceptance_evidence_packet.v1';
export const ISSUER_ACCEPTANCE_PACKET_TYP = 'chit402-acceptance-evidence-packet+jwt';
export const PACKET_ISSUER_ATTESTS = 'these are the rows in the book for this receipt at this time';

const ROW_SCHEMAS = new Set([ACCEPTANCE_SCHEMA, DISPUTE_SCHEMA, RESOLUTION_SCHEMA, REVERSAL_SCHEMA]);
const RECEIPT_ID_MAX = 200;

function fail(status, error) {
  return { ok: false, status, error };
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function windowSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function safeInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function receivedAtMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function journalOrdered(rows) {
  let previous = null;
  for (const row of rows) {
    const at = receivedAtMs(row.received_at);
    if (at == null) return false;
    if (previous != null && at < previous) return false;
    previous = at;
  }
  return true;
}

function buyerCosigned(row) {
  return typeof row.buyer_sig === 'string' && row.buyer_sig.length > 0;
}

function latestBuyerResolution(rows, disputeDigest) {
  const signed = rows.filter((row) => (
    row.schema === RESOLUTION_SCHEMA
    && canonicalHex32(row.points_to) === disputeDigest
    && buyerCosigned(row)
  ));
  return signed.length ? signed[signed.length - 1] : null;
}

function triggerOf(kind, row, clock) {
  return {
    kind,
    row_digest: row ? rowDigestOf(row) : null,
    block_number: kind === 'timeout'
      ? clock.block_number
      : (row && isPlainObject(row.finalized_block) ? safeInt(row.finalized_block.number) : clock.block_number),
    block_hash: kind === 'timeout'
      ? clock.block_hash
      : (row && isPlainObject(row.finalized_block) && typeof row.finalized_block.hash === 'string'
        ? row.finalized_block.hash
        : clock.block_hash),
  };
}

function relatedRows(rows, receiptRef) {
  const list = (Array.isArray(rows) ? rows : []).filter(isPlainObject);
  return list.filter((row) => {
    if (canonicalHex32(row.receipt_ref) === receiptRef) return true;
    if (row.schema === RESOLUTION_SCHEMA || row.schema === REVERSAL_SCHEMA) {
      const target = list.find((item) => rowDigestOf(item) === canonicalHex32(row.points_to));
      if (!target) return false;
      if (canonicalHex32(target.receipt_ref) === receiptRef) return true;
      if (target.schema === RESOLUTION_SCHEMA || target.schema === REVERSAL_SCHEMA) {
        const prior = list.find((item) => rowDigestOf(item) === canonicalHex32(target.points_to));
        return !!prior && canonicalHex32(prior.receipt_ref) === receiptRef;
      }
      return false;
    }
    return false;
  });
}

export function deriveAcceptancePacketState(rows, ctx) {
  const related = relatedRows(rows, ctx.receipt_ref);
  const acceptances = related.filter((row) => row.schema === ACCEPTANCE_SCHEMA);
  const disputes = related.filter((row) => row.schema === DISPUTE_SCHEMA);
  const reversals = related.filter((row) => row.schema === REVERSAL_SCHEMA);
  const acceptance = acceptances.length ? acceptances[0] : null;
  const reversal = reversals.length ? reversals[reversals.length - 1] : null;

  const openDispute = disputes.find((dispute) => !latestBuyerResolution(related, rowDigestOf(dispute)));
  if (openDispute) {
    return {
      derived_state: 'disputed',
      release_hint: 'frozen',
      trigger: triggerOf('none', openDispute, ctx.clock),
    };
  }

  const buyerResolved = disputes
    .map((dispute) => latestBuyerResolution(related, rowDigestOf(dispute)))
    .filter((row) => !!row);
  const lastBuyerResolution = buyerResolved.length ? buyerResolved[buyerResolved.length - 1] : null;
  const upheldResolution = [...buyerResolved].reverse().find((row) => row.resolution === 'upheld') || null;
  if (upheldResolution) {
    return {
      derived_state: 'reversed',
      release_hint: 'refund_to_buyer',
      trigger: triggerOf('dispute_resolution', upheldResolution, ctx.clock),
    };
  }

  if (acceptance && reversal) {
    return {
      derived_state: 'reversed',
      release_hint: 'refund_to_buyer',
      trigger: triggerOf('reversal', reversal, ctx.clock),
    };
  }

  if (acceptance) {
    return {
      derived_state: 'accepted',
      release_hint: 'release_to_seller',
      trigger: triggerOf('acceptance', acceptance, ctx.clock),
    };
  }

  if (lastBuyerResolution && lastBuyerResolution.resolution === 'rejected') {
    return {
      derived_state: 'unaccepted',
      release_hint: 'release_to_seller',
      trigger: triggerOf('dispute_resolution', lastBuyerResolution, ctx.clock),
    };
  }

  const window = windowSeconds(ctx.offer_window_s);
  const paymentTs = ctx.payment_block?.timestamp;
  const chainTs = ctx.clock.timestamp;
  if (
    window != null
    && Number.isSafeInteger(paymentTs)
    && Number.isSafeInteger(chainTs)
    && chainTs >= paymentTs + window
  ) {
    return {
      derived_state: 'timed_out_released',
      release_hint: 'release_to_seller',
      trigger: {
        kind: 'timeout',
        row_digest: null,
        block_number: ctx.clock.block_number,
        block_hash: ctx.clock.block_hash,
      },
    };
  }

  return {
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: {
      kind: 'none',
      row_digest: null,
      block_number: ctx.clock.block_number,
      block_hash: ctx.clock.block_hash,
    },
  };
}

function txHashFromPaymentRef(ref) {
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  const text = ref.trim().toLowerCase();
  if (/^0x[0-9a-f]{64}$/.test(text)) return text;
  if (text.startsWith('base:') && /^0x[0-9a-f]{64}$/.test(text.slice(5))) return text.slice(5);
  if (text.startsWith('eip155:8453:') && /^0x[0-9a-f]{64}$/.test(text.slice('eip155:8453:'.length))) {
    return text.slice('eip155:8453:'.length);
  }
  return canonicalTxHash(text);
}

function paymentRefFromReceipt(claims, ledgerPaymentRef) {
  const fromClaims = canonicalPaymentRef(claims?.payment_ref);
  if (fromClaims) return fromClaims;
  const payment = isPlainObject(claims?.payment) ? claims.payment : null;
  const txHash = txHashFromPaymentRef(payment?.ref) || txHashFromPaymentRef(ledgerPaymentRef);
  const logIndex = canonicalLogIndex(
    claims?.payment_log_index ?? claims?.log_index ?? payment?.log_index,
  );
  if (txHash && logIndex != null) {
    return canonicalPaymentRef({
      chain_id: claims?.chain_id ?? payment?.chain_id ?? 8453,
      tx_hash: txHash,
      log_index: logIndex,
    });
  }
  return null;
}

function paymentRefOf(rows) {
  const found = rows.map((row) => row.payment_ref).find(isPlainObject);
  return found ? canonicalPaymentRef(found) : null;
}

function packetBody(packet) {
  const copy = {};
  for (const key of Object.keys(packet)) {
    if (key === 'issuer_jws') continue;
    copy[key] = packet[key];
  }
  return copy;
}

export function canonicalAcceptancePacketDigest(packet) {
  if (!isPlainObject(packet)) return null;
  try {
    return sha256Hex(Buffer.from(canonicalJson(packetBody(packet)), 'utf8'));
  } catch {
    return null;
  }
}

function queryValue(query, name) {
  if (!query || typeof query !== 'object') return { present: false, value: undefined };
  if (!Object.prototype.hasOwnProperty.call(query, name)) return { present: false, value: undefined };
  return { present: true, value: query[name] };
}

export function parsePacketReceiptTarget(query) {
  const ref = queryValue(query, 'receipt_ref');
  const id = queryValue(query, 'receipt_id');
  if (ref.present && id.present) return fail(400, 'receipt_target_required');
  if (!ref.present && !id.present) return fail(400, 'receipt_target_required');
  if (ref.present) {
    if (Array.isArray(ref.value) || typeof ref.value !== 'string') return fail(400, 'invalid_receipt_ref');
    const receiptRef = canonicalHex32(ref.value);
    if (!receiptRef) return fail(400, 'invalid_receipt_ref');
    return { ok: true, receipt_ref: receiptRef };
  }
  if (Array.isArray(id.value) || typeof id.value !== 'string') return fail(400, 'invalid_receipt_id');
  const receiptId = id.value;
  if (
    receiptId.length === 0
    || receiptId.length > RECEIPT_ID_MAX
    || receiptId.trim() !== receiptId
    || /[\u0000-\u001F\u007F]/.test(receiptId)
  ) {
    return fail(400, 'invalid_receipt_id');
  }
  return { ok: true, receipt_id: receiptId };
}

function issuerReady() {
  try {
    initIssuerKey();
    const jwk = getIssuerPublicKeyJwk();
    return !!(jwk && jwk.kty === 'EC' && jwk.crv === 'P-256' && jwk.x && jwk.y);
  } catch {
    return false;
  }
}

function verifyStoredReceiptJws(jws) {
  if (typeof jws !== 'string' || jws.length === 0) return fail(503, 'unavailable');
  if (!isCanonicalCompactEs256(jws)) return fail(503, 'unavailable');
  let jwk;
  try {
    jwk = getIssuerPublicKeyJwk();
  } catch {
    return fail(503, 'unavailable');
  }
  const verified = verifyJws(jws, jwk);
  if (!verified.valid) return fail(503, 'unavailable');
  const claims = verified.payload || decodeReceiptClaims({ issuer_signature: { jws } });
  if (!claims || typeof claims !== 'object') return fail(503, 'unavailable');
  const receiptRef = receiptRefFromJws(jws);
  if (!receiptRef) return fail(503, 'unavailable');
  return { ok: true, claims, receipt_ref: receiptRef, receipt_jws: jws };
}

function storeOpts(opts) {
  return {
    env: opts.env || process.env,
    ledgerDir: opts.ledgerDir || null,
    dir: opts.dir,
  };
}

function chainOpts(opts) {
  return {
    reader: opts.reader,
    env: opts.env || process.env,
  };
}

/**
 * Build and sign one packet for an owned receipt. Read-only.
 * @param {number|string} agentId
 * @param {{ receipt_jws: string, payment_ref?: string|null }} receipt
 * @param {object} [opts]
 */
export async function buildAcceptanceEvidencePacket(agentId, receipt, opts = {}) {
  if (!issuerReady()) return fail(503, 'unavailable');
  const stored = verifyStoredReceiptJws(receipt?.receipt_jws);
  if (!stored.ok) return stored;

  const rows = relatedRows(readBuyerAcceptanceJournal(agentId, storeOpts(opts)), stored.receipt_ref)
    .filter((row) => ROW_SCHEMAS.has(String(row.schema)));
  if (!journalOrdered(rows)) return fail(503, 'unavailable');

  const head = await readFinalizedHead(chainOpts(opts));
  if (!head.ok) return fail(503, 'unavailable');

  const clock = {
    source: 'live_finalized_head',
    timestamp: head.finalized_block.timestamp,
    number: head.finalized_block.number,
    block_number: head.finalized_block.number,
    hash: head.finalized_block.hash,
    block_hash: head.finalized_block.hash,
  };

  const fromRows = paymentRefOf(rows);
  const fromReceipt = paymentRefFromReceipt(stored.claims, receipt?.payment_ref);
  if (fromRows && fromReceipt && (
    fromRows.tx_hash !== fromReceipt.tx_hash || fromRows.log_index !== fromReceipt.log_index
  )) {
    return fail(503, 'unavailable');
  }
  const paymentRef = fromRows || fromReceipt;
  const receiptTx = txHashFromPaymentRef(stored.claims?.payment?.ref) || txHashFromPaymentRef(receipt?.payment_ref);
  if (receiptTx && paymentRef && paymentRef.tx_hash !== receiptTx) return fail(503, 'unavailable');

  let paymentBlock = rows.map((row) => row.payment_block).find(isPlainObject) || null;
  if (paymentRef) {
    const live = await readFinalizedPayment(paymentRef, chainOpts(opts));
    if (!live.ok) return fail(503, 'unavailable');
    paymentBlock = live.payment_block;
  }

  const offerWindow = offerWindowFromReceipt(stored.claims);
  const derived = deriveAcceptancePacketState(rows, {
    receipt_ref: stored.receipt_ref,
    offer_window_s: offerWindow,
    payment_block: paymentBlock,
    clock,
  });

  const issuedAt = new Date().toISOString();
  const packet = {
    schema: ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    receipt_ref: stored.receipt_ref,
    receipt_jws: stored.receipt_jws,
    rows,
    payment_ref: paymentRef,
    clock,
    derived_state: derived.derived_state,
    release_hint: derived.release_hint,
    trigger: derived.trigger,
    issued_at: issuedAt,
  };
  if (paymentBlock) packet.payment_block = paymentBlock;
  if (offerWindow != null) packet.offer_window_s = offerWindow;

  const digest = canonicalAcceptancePacketDigest(packet);
  if (!digest) return fail(503, 'unavailable');

  try {
    const signed = await signJwsAsync({
      schema: ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
      packet_digest: digest,
      receipt_ref: stored.receipt_ref,
      attests: PACKET_ISSUER_ATTESTS,
    }, { typ: ISSUER_ACCEPTANCE_PACKET_TYP });
    if (!signed?.jws) return fail(503, 'unavailable');
    packet.issuer_jws = signed.jws;
  } catch {
    return fail(503, 'unavailable');
  }

  return { ok: true, packet };
}
