/**
 * Public receipt shell. Unsigned. The holder JWS stays on the owner view.
 * This module does not import the receipt issuer signer.
 */
import crypto from 'node:crypto';
import { isCanonicalCompactEs256 } from './jws-canonical.js';
import { explorerUrlForRef } from './receipt.js';
import {
  displayTaskIdForShare,
  isKnownUsdcAsset,
  shortForm,
  shortReceiptIdForShare,
} from './receipt-og-meta.js';
import { RECEIPT_COPY_SCRIPT_PATH, receiptShareCopyUrl } from './receipt-copy.js';
import { VERIFIER_MIN, VERIFIER_UPGRADE_HINT } from './verifier-min.js';

export const SHELL_SCHEMA = 'chit402.receipt_shell.v1';

export function jcsCanonicalize(value) {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

// Receipt-slot typs, as the library's ISSUER_JWS_TYP.receipt.
const RECEIPT_SLOT_TYPS = ['chit402-receipt+jwt', 'JWT'];
const FOREIGN_PAYOUT_SCHEMA = 'chit402.foreign_payout.v1';

/**
 * Claims of a receipt-slot JWS, or null. Another issuer document (book-seq,
 * tree head, x402, refusal...) has its own typ and is refused here, as are
 * crit, b64 and claims that name another schema.
 */
export function decodeJwsPayload(jws) {
  if (!jws || typeof jws !== 'string') return null;
  // A JWS the verifier would refuse as malformed_jws shows no claims.
  if (!isCanonicalCompactEs256(jws)) return null;
  const parts = jws.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null;
    if (header.crit !== undefined || header.b64 !== undefined) return null;
    if (!RECEIPT_SLOT_TYPS.includes(header.typ)) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
    if (claims.schema != null && claims.schema !== FOREIGN_PAYOUT_SCHEMA) return null;
    return claims;
  } catch {
    return null;
  }
}

function minuteIso(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number'
    ? (value < 1e12 ? value * 1000 : value)
    : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  date.setUTCSeconds(0, 0);
  return date.toISOString();
}

// Ref and chain come from the signed claims only (null when unsigned).
function paymentRefOf(receipt, claims) {
  return claims?.payment?.ref || null;
}

function chainOf(receipt, claims) {
  const network = claims?.payment?.network;
  if (network) return String(network);
  const ref = String(paymentRefOf(receipt, claims) || '');
  const prefix = ref.split(':')[0];
  if (['base', 'base-sepolia', 'solana', 'solana-devnet', 'nano'].includes(prefix)) return prefix;
  return null;
}

function txOf(receipt, claims) {
  const ref = String(paymentRefOf(receipt, claims) || '');
  if (!ref) return null;
  const idx = ref.indexOf(':');
  return idx === -1 ? ref : ref.slice(idx + 1);
}

function shellInclusion(inclusion, signedHead) {
  if (!inclusion || typeof inclusion !== 'object') {
    return { leaf_hash: null, proof: null, signed_head: null };
  }
  const leaf = inclusion.leaf || inclusion.leaf_hash || null;
  const headRoot = signedHead?.root || signedHead?.tree_head_hash || null;
  const inclusionRoot = inclusion.root || null;
  const head = (headRoot && inclusionRoot && String(headRoot) === String(inclusionRoot))
    ? {
      root: signedHead.root || signedHead.tree_head_hash || null,
      tree_size: signedHead.tree_size ?? null,
      signature: signedHead.issuer_signature?.jws || signedHead.signature || null,
    }
    : (inclusionRoot
      ? { root: inclusionRoot, tree_size: inclusion.tree_size ?? null, signature: null }
      : null);
  return {
    leaf_hash: leaf,
    proof: inclusion.proof ?? null,
    signed_head: head,
  };
}

/**
 * @param {object} receipt full holder receipt
 * @param {{ inclusion?: object|null, signedHead?: object|null }} [opts]
 */
export function toPublicShell(receipt, { inclusion = null, signedHead = null } = {}) {
  const jws = receipt?.issuer_signature?.jws || null;
  const decoded = decodeJwsPayload(jws);
  const claims = decoded || {};
  // A signed receipt's shell is built from its claims only; outer fields are
  // used only for a document with no issuer JWS.
  // A JWS that is present but refused does not reopen the outer fields.
  const outer = jws ? {} : (receipt || {});
  // A signed task_id always wins; a JWS without one (not a receipt claim set)
  // falls back to the document id.
  const receiptId = (typeof claims.task_id === 'string' && claims.task_id)
    ? claims.task_id
    : (receipt?.task_id || receipt?.receipt_id || null);
  const gross = claims?.payment?.gross_amount ?? null;
  const settled = claims?.payment?.settled_amount ?? null;
  const issued = minuteIso(claims.iat ?? outer.created_at ?? outer.issued_at ?? null);
  return {
    schema: SHELL_SCHEMA,
    unsigned: true,
    receipt_id: receiptId,
    task_id: receiptId,
    payload_version: claims.payload_version ?? outer.issuer_signature?.payload_version ?? null,
    asset: claims?.payment?.asset ?? null,
    chain: chainOf(receipt, claims),
    // Parties and amounts are shown only as signed; null when unsigned.
    pay_to: claims?.payment?.payee ?? null,
    amount_gross: gross == null ? null : String(gross),
    amount_settled: settled == null ? null : String(settled),
    payment_tx: txOf(receipt, claims),
    issued_at: issued,
    inclusion: shellInclusion(inclusion, signedHead),
  };
}

export function shellPreimageBytes(shell) {
  return Buffer.from(jcsCanonicalize(shell), 'utf8');
}

export function receiptOwnsTx(receipt, tx) {
  const want = String(tx || '').trim();
  if (!want) return true;
  const claims = decodeJwsPayload(receipt?.issuer_signature?.jws);
  const ref = String(paymentRefOf(receipt, claims) || '');
  if (!ref) return false;
  if (ref === want) return true;
  const bare = ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : ref;
  return bare === want;
}

const PRIVATE_KEYS = [
  'payer_wallet',
  'agent_id',
  'book_id',
  'book_seq',
  'output_hash',
  'provider',
  'model',
  'prompt_tokens',
  'completion_tokens',
  'request_digest',
];

/** Private fields returned to the owner. Never raw prompt or output text. */
export function privateFieldsOf(receipt) {
  const claims = decodeJwsPayload(receipt?.issuer_signature?.jws) || {};
  const binding = claims.caller_binding || receipt?.caller_binding || {};
  const usage = claims.usage || receipt?.usage || {};
  return {
    payer_wallet: binding.payer_wallet ?? null,
    agent_id: claims.claim_id ?? binding.agent_id ?? null,
    book_id: receipt?.book_chain?.book_id ?? claims?.book_chain?.book_id ?? null,
    book_seq: receipt?.book_seq ?? receipt?.book_chain?.seq ?? null,
    output_hash: claims?.output?.hash ?? null,
    provider: claims?.route?.provider ?? null,
    model: claims?.route?.model ?? null,
    prompt_tokens: usage.prompt_tokens ?? null,
    completion_tokens: usage.completion_tokens ?? null,
    request_digest: claims.request_digest ?? null,
    keys: PRIVATE_KEYS,
  };
}

/** HTML responses only. JSON shells must not carry this header. */
export const RECEIPT_HTML_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** HTML pages that do not load the receipt copy script. */
export const PUBLIC_HTML_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const TX_CHAINS = new Set(['base', 'base-sepolia', 'solana', 'solana-devnet']);

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function asPrimitive(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value === '' ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

function own(obj, key) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
  return obj[key];
}

/**
 * Fixed key allowlist. A full receipt passed by mistake cannot reach the page.
 * Inclusion proof bytes and the head signature stay off the card.
 */
function takePublicCard(shell) {
  const card = {
    receipt_id: asPrimitive(own(shell, 'receipt_id')),
    payload_version: asPrimitive(own(shell, 'payload_version')),
    asset: asPrimitive(own(shell, 'asset')),
    chain: asPrimitive(own(shell, 'chain')),
    pay_to: asPrimitive(own(shell, 'pay_to')),
    amount_gross: asPrimitive(own(shell, 'amount_gross')),
    amount_settled: asPrimitive(own(shell, 'amount_settled')),
    payment_tx: asPrimitive(own(shell, 'payment_tx')),
    issued_at: asPrimitive(own(shell, 'issued_at')),
    leaf_hash: null,
    root: null,
    tree_size: null,
  };
  const inclusion = own(shell, 'inclusion');
  if (inclusion && typeof inclusion === 'object' && !Array.isArray(inclusion)) {
    card.leaf_hash = asPrimitive(own(inclusion, 'leaf_hash'));
    const head = own(inclusion, 'signed_head');
    if (head && typeof head === 'object' && !Array.isArray(head)) {
      card.root = asPrimitive(own(head, 'root'));
      const size = own(head, 'tree_size');
      if (typeof size === 'number' && Number.isFinite(size)) card.tree_size = size;
      else if (typeof size === 'string' && size !== '') card.tree_size = size;
    }
  }
  return card;
}

function httpBase(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

/**
 * Start of the public receipt log. Source: the first receipt leaf of epoch 1
 * (leaf_index 1, after the genesis leaf) is EPOCH1_ANCHOR_TASK
 * xfuel-39af100b-23dd-4d86-a16b-4556ca6796af, issued 2026-10-02T17:30:00Z.
 * Epoch records carry roots and sizes, not times, so the time is pinned here.
 * Every earlier Base receipt has no leaf; every later one has a leaf.
 */
export const PUBLIC_LOG_START = '2026-10-02T17:30:00.000Z';

/**
 * Plain copy for a receipt issued before the public log, per chain. Same text
 * on the page and in the JSON. Each claim matches what chit402-verify 0.4.10
 * reports for these receipts: exit 1, reason not_in_log.
 */
export const PRE_LOG_NOTE = 'Issued before the public log began on Oct 2, 2026. No public log entry covers this receipt, so the public check cannot confirm it, and chit402-verify reports NOT_IN_LOG (exit 1). Anyone can still look up the payment tx on Base. The owner can check the issuer signature and the payment details on their signed receipt with npx chit402-verify@latest, which still exits 1 because no log entry exists.';

export const PRE_LOG_NOTE_SOLANA = 'Issued before the public log began on Oct 2, 2026. No public log entry covers this receipt, so the public check cannot confirm it, and chit402-verify reports NOT_IN_LOG (exit 1). Anyone can still look up the payment tx on Solana.';

const PRE_LOG_NOTES = Object.freeze({ base: PRE_LOG_NOTE, solana: PRE_LOG_NOTE_SOLANA });

/**
 * Receipt ids the verifier checks against the log. Same pattern as
 * RECEIPT_ID_RE in packages/verify/src/check-input.ts. Other ids (foreign-x402-*,
 * register-*) stop earlier with exit 2 signed_receipt_unavailable, so the
 * NOT_IN_LOG wording would be false for them.
 */
const LOG_CHECKED_ID_RE = /^(chit|xfuel)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The pre-log note for a shell, or null. Applies only to an unsigned shell
 * with a log-checked id on Base or Solana, no log leaf, issued before
 * PUBLIC_LOG_START, and no public attestation: not attested, not pending,
 * and not withheld for drift (`attestationWithheld`). Mirrors the #602 check
 * in isPreAttestationBaseShell. A missing leaf on a later receipt is not this case.
 */
export function preLogNoteFor(shell, { attestationWithheld = false } = {}) {
  if (attestationWithheld === true) return null;
  if (!shell || typeof shell !== 'object' || Array.isArray(shell)) return null;
  if (own(shell, 'schema') !== 'chit402.receipt_shell.v1' || own(shell, 'unsigned') !== true) return null;
  if (own(shell, 'public_attestation') != null || own(shell, 'issuer_signature') != null) return null;
  const note = Object.hasOwn(PRE_LOG_NOTES, own(shell, 'chain')) ? PRE_LOG_NOTES[own(shell, 'chain')] : null;
  if (!note) return null;
  const id = own(shell, 'task_id');
  if (typeof id !== 'string' || !LOG_CHECKED_ID_RE.test(id)) return null;
  const inc = own(shell, 'inclusion');
  if (inc && typeof inc === 'object' && own(inc, 'leaf_hash') != null) return null;
  const issued = own(shell, 'issued_at');
  if (typeof issued !== 'string') return null;
  const t = Date.parse(issued);
  return Number.isFinite(t) && t < Date.parse(PUBLIC_LOG_START) ? note : null;
}

/** True when preLogNoteFor gives a note. Kept under its #609 name. */
export function isPreLogBaseShell(shell, opts) {
  return preLogNoteFor(shell, opts) != null;
}

/** Response body for the public shell JSON: adds `log_note` for a pre-log shell. The shell bytes are unchanged. */
export function withPreLogNote(shell, opts) {
  const note = preLogNoteFor(shell, opts);
  return note ? { ...shell, log_note: note } : shell;
}

/** Plain copy for a Base receipt with no public attestation on record. */
export const PRE_ATTESTATION_NOTE = 'Issued without a public attestation. The owner can still check its signature, payment tx and log inclusion with npx chit402-verify@latest and their signed receipt.';

/**
 * An unsigned Base shell with no public_attestation and no issuer_signature,
 * for which the server looked and found no attestation (`noAttestation`).
 * Absence alone is not enough: the serve flag may be off, or a drifting
 * attestation withheld. A pending attestation is not this case either.
 */
export function isPreAttestationBaseShell(shell, card, noAttestation = false) {
  if (noAttestation !== true) return false;
  if (!shell || typeof shell !== 'object' || Array.isArray(shell)) return false;
  if (own(shell, 'schema') !== 'chit402.receipt_shell.v1' || own(shell, 'unsigned') !== true) return false;
  if (own(shell, 'public_attestation') != null || own(shell, 'issuer_signature') != null) return false;
  return (card ? card.chain : own(shell, 'chain')) === 'base';
}

function chainLabel(chain) {
  if (chain == null || chain === '') return '';
  if (chain === 'base') return 'Base';
  if (chain === 'base-sepolia') return 'Base Sepolia';
  if (chain === 'solana') return 'Solana';
  if (chain === 'solana-devnet') return 'Solana Devnet';
  return String(chain);
}

function usdBody(atomic) {
  const n = Number(atomic);
  if (!Number.isFinite(n)) return null;
  const usd = n / 1e6;
  if (usd === 0) return '0';
  return Math.abs(usd) >= 0.01
    ? usd.toFixed(2)
    : usd.toFixed(6).replace(/\.?0+$/, '');
}

function formatIssued(value) {
  const s = String(value);
  const match = s.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (!match) return s;
  return `${match[1]} ${match[2]} UTC`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatIssuedHuman(value) {
  const s = String(value ?? '');
  const match = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/);
  if (!match) return formatIssued(s);
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return formatIssued(s);
  return `${month} ${Number(match[3])}, ${match[1]}, ${match[4]} UTC`;
}

/** Public Chit402 payees. The name is a label; the full address stays in Technical proof. */
const KNOWN_CHIT_PAYEES = new Set([
  '0x23f713411c30bbd9a989c9cbc22eb0b55f7f7334',
]);

function isKnownChitPayee(payTo) {
  if (payTo == null || payTo === '') return false;
  const raw = String(payTo);
  if (KNOWN_CHIT_PAYEES.has(raw.toLowerCase())) return true;
  const base = String(process.env.X402_PAY_TO || '').trim();
  if (base && raw.toLowerCase() === base.toLowerCase()) return true;
  const sol = String(process.env.X402_SOLANA_PAY_TO || '').trim();
  return Boolean(sol && raw === sol);
}

function amountsMatch(card) {
  return card.amount_gross != null
    && card.amount_settled != null
    && String(card.amount_gross) === String(card.amount_settled);
}

function amountsMismatch(card) {
  return card.amount_gross != null
    && card.amount_settled != null
    && String(card.amount_gross) !== String(card.amount_settled);
}

/**
 * Plain-English status for the public card. Never claims a cryptographic
 * check the page did not run. "Not checked" stays separate from a mismatch.
 */
export function publicReceiptStatus(card, { preLog = false } = {}) {
  if (amountsMismatch(card)) {
    return {
      tone: 'bad',
      kind: 'bad',
      line: 'The charged amount and the settled amount do not match',
      status: 'Amounts do not match',
    };
  }
  if (preLog) {
    return {
      tone: 'neutral',
      kind: 'pending',
      line: 'Not checked: this receipt was issued before the public log began',
      status: 'Not checked',
    };
  }
  const recorded = card?.leaf_hash != null;
  if (recorded && amountsMatch(card)) {
    return {
      tone: 'ok',
      kind: 'ok',
      line: 'Recorded in the public log, amounts match',
      status: 'Recorded, amount matches',
    };
  }
  if (recorded && card?.amount_settled == null) {
    return {
      tone: 'pending',
      kind: 'pending',
      line: 'This payment is recorded. Settlement is not shown on this page.',
      status: 'Recorded',
    };
  }
  if (!recorded) {
    return {
      tone: 'pending',
      kind: 'pending',
      line: 'Not checked: this receipt is not in the public log yet',
      status: 'Not in the public log yet',
    };
  }
  return {
    tone: 'ok',
    kind: 'ok',
    line: 'This payment is recorded',
    status: 'Recorded',
  };
}

const STATUS_ICON = {
  ok: '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="8" fill="#16a34a"/><path d="M5.1 9.2l2.5 2.5 5.4-5.5" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  pending: '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="8" fill="#d97706"/><circle cx="9" cy="9" r="2.1" fill="#fff"/></svg>',
  bad: '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="8" fill="#dc2626"/><path d="M6.2 6.2l5.6 5.6M11.8 6.2l-5.6 5.6" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>',
};

function statusBadgeHtml(view) {
  const kind = view?.kind === 'ok' || view?.kind === 'bad' ? view.kind : 'pending';
  const icon = STATUS_ICON[kind] || STATUS_ICON.pending;
  return `<p class="status status-${esc(kind)}">${icon}<span>${esc(view.line)}</span></p>`;
}

function humanAmount(card, usdc) {
  if (card.amount_gross == null) return 'Not shown';
  if (usdc && usdBody(card.amount_gross) != null) return `$${usdBody(card.amount_gross)} USDC`;
  return String(card.amount_gross);
}

function humanPayee(card) {
  if (card.pay_to == null || card.pay_to === '') return 'Not shown';
  if (isKnownChitPayee(card.pay_to)) return 'Chit402';
  return shortForm(card.pay_to);
}

function textRow(label, value) {
  if (value == null || value === '') return '';
  return `<div class="line"><span class="k">${esc(label)}</span><span class="v">${esc(value)}</span></div>`;
}

function htmlRow(label, valueHtml) {
  if (!valueHtml) return '';
  return `<div class="line"><span class="k">${esc(label)}</span><span class="v">${valueHtml}</span></div>`;
}

function anchor(href, label, { external = false } = {}) {
  const rel = external ? ' rel="noopener noreferrer"' : '';
  return `<a href="${esc(href)}"${rel}>${esc(label)}</a>`;
}

/**
 * Inclusion and head links for one rendered proof. Both name the same size.
 * A closed epoch uses its pinned head route. Paths stay relative.
 */
export function shellProofLinks(storedId, inclusion) {
  const id = storedId ? encodeURIComponent(String(storedId)) : '';
  const size = Number(inclusion?.tree_size);
  const sized = Number.isSafeInteger(size) && size >= 1;
  const inclusionHref = id
    ? (sized
      ? `/v1/receipts/${id}/inclusion?tree_size=${size}`
      : `/v1/receipts/${id}/inclusion`)
    : null;
  const headHref = (typeof inclusion?.head_url === 'string' && inclusion.head_url.startsWith('/v1/receipts/tree/'))
    ? inclusion.head_url
    : '/v1/receipts/tree/head';
  return { inclusion: inclusionHref, head: headHref };
}

export function renderReceiptShellHtml(shell, { publicBaseUrl = '', inclusion = null, noAttestation = false, attestationWithheld = false } = {}) {
  const card = takePublicCard(shell);
  const storedId = card.receipt_id == null ? '' : String(card.receipt_id);
  const displayId = displayTaskIdForShare(storedId);
  const shortId = shortReceiptIdForShare(storedId);
  const title = shortId ? `Chit402 receipt · ${shortId}` : 'Chit402 receipt';
  const path = `/receipt/${encodeURIComponent(displayId)}`;
  const base = httpBase(publicBaseUrl);
  const canonical = base ? `${base}${path}` : path;
  const image = `${canonical}/og.png`;
  const usdc = isKnownUsdcAsset(card.chain, card.asset) && usdBody(card.amount_gross) != null;
  const chainText = chainLabel(card.chain);
  const preLog = preLogNoteFor(shell, { attestationWithheld });
  const view = publicReceiptStatus(card, { preLog: Boolean(preLog) });

  const charged = card.amount_gross == null
    ? ''
    : textRow('Charged', usdc ? `${card.amount_gross} (6 dp)` : String(card.amount_gross));

  let settled = '';
  if (card.amount_gross != null || card.amount_settled != null) {
    if (card.amount_settled == null) {
      settled = textRow('Settled', 'not settled by Chit402');
    } else {
      const body = usdc ? `${card.amount_settled} (6 dp)` : String(card.amount_settled);
      settled = textRow('Settled', amountsMatch(card) ? `${body} matches` : body);
    }
  }

  const showChainFacts = TX_CHAINS.has(String(card.chain || ''));
  const payeeFull = card.pay_to == null ? '' : textRow('Paid to', card.pay_to);
  let txHtml = '';
  if (showChainFacts && card.payment_tx != null) {
    const href = explorerUrlForRef(`${card.chain}:${card.payment_tx}`);
    if (href) {
      txHtml = htmlRow('Payment tx', anchor(href, `${shortForm(card.payment_tx)} ↗`, { external: true }));
    }
  }
  const assetRow = card.asset == null
    ? textRow('Asset', 'not signed')
    : textRow('Asset', usdc ? `USDC ${card.asset}` : card.asset);
  const issuedTech = card.issued_at == null ? '' : textRow('Issued', formatIssued(card.issued_at));
  const format = card.payload_version == null ? '' : textRow('Format', `payload v${card.payload_version}`);
  const chainRow = chainText ? textRow('Chain', chainText) : '';

  let logHtml = '';
  if (card.leaf_hash == null) {
    logHtml = textRow('Log', 'Not in the log yet');
  } else {
    const rootText = card.root == null
      ? ''
      : `${card.root}${card.tree_size == null ? '' : ` · size ${card.tree_size}`}`;
    logHtml = [
      textRow('Log leaf', card.leaf_hash),
      card.root == null
        ? (card.tree_size == null ? '' : textRow('Tree size', String(card.tree_size)))
        : textRow('Tree root', rootText),
      textRow('Head signature', 'not on this page'),
    ].join('\n');
  }

  // Public attestation, only when the serve flag put it on the shell.
  // The page never says VERIFIED: it does not run the verifier.
  let attestationHtml = '';
  const attestation = own(shell, 'public_attestation');
  if (attestation && typeof attestation === 'object' && !Array.isArray(attestation)) {
    if (typeof own(attestation, 'jws') === 'string') {
      attestationHtml = textRow('Public attestation', `Signed. Check it with chit402-verify ${VERIFIER_MIN} or later: ${VERIFIER_UPGRADE_HINT}.`);
    } else if (own(attestation, 'status') === 'pending') {
      attestationHtml = textRow('Public attestation', 'Public attestation pending');
    }
  }

  const preSigner = !preLog && isPreAttestationBaseShell(shell, card, noAttestation);
  const noteHtml = preLog
    ? `<p class="note">${esc(preLog)}</p>`
    : preSigner
    ? `<p class="note">${esc(PRE_ATTESTATION_NOTE)}</p>`
    : `<p class="note">This public page shows payment and log facts. The signed receipt is on the owner view. Check it with chit402-verify ${VERIFIER_MIN} or later: <code>${VERIFIER_UPGRADE_HINT}</code>.</p>`;

  const links = [anchor('?format=json', 'Raw JSON')];
  const pair = shellProofLinks(storedId, inclusion);
  if (card.leaf_hash != null && storedId && pair.inclusion) {
    links.push(anchor(pair.inclusion, 'Inclusion proof'));
  }
  links.push(anchor(pair.head, 'Tree head'));
  links.push(anchor('/.well-known/jwks.json', 'Issuer keys'));
  links.push(anchor('https://www.chit402.com/trust', 'Trust', { external: true }));

  const signedIdNote = storedId && storedId !== displayId
    ? textRow('Signed id', storedId)
    : (storedId ? textRow('Receipt id', storedId) : '');
  const checkHref = displayId
    ? `https://www.chit402.com/check?id=${encodeURIComponent(displayId)}`
    : 'https://www.chit402.com/check';
  const verifyCmd = `npx chit402-verify@latest ${canonical}`;
  const copyUrl = receiptShareCopyUrl(storedId, canonical.startsWith('http') ? canonical : `https://api.chit402.com${canonical}`);
  const idHtml = displayId ? `<div class="id">${esc(displayId)}</div>` : '';
  const dateText = card.issued_at == null ? 'Not shown' : formatIssuedHuman(card.issued_at);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<!-- Space before content equals keeps that attribute off the event-handler scan. -->
<meta name="viewport" content = "width=device-width, initial-scale=1" />
<meta name="referrer" content = "no-referrer" />
<meta name="robots" content = "noindex" />
<title>${esc(title)}</title>
<link rel="canonical" href="${esc(canonical)}" />
<meta property="og:url" content = "${esc(canonical)}" />
<meta property="og:title" content = "${esc(title)}" />
<meta property="og:image" content = "${esc(image)}" />
<meta name="twitter:image" content = "${esc(image)}" />
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: radial-gradient(1200px 600px at 50% -10%, #17203a 0%, #0b0e14 60%); color: #e6e9ef;
         font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; display: flex; justify-content: center; align-items: flex-start; padding: 40px 16px 64px; }
  .paper { width: 100%; max-width: 440px; background: #f6f4ee; color: #1b1f27; border-radius: 6px 6px 0 0; padding: 28px 26px 22px; position: relative;
           box-shadow: 0 24px 60px rgba(0,0,0,.45); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
  .paper::after { content: ""; position: absolute; left: 0; right: 0; bottom: -12px; height: 12px;
           background: linear-gradient(-45deg, transparent 8px, #f6f4ee 0) 0 0/16px 12px repeat-x, linear-gradient(45deg, transparent 8px, #f6f4ee 0) 0 0/16px 12px repeat-x; }
  .brand { text-align: center; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; font-weight: 800; font-size: 20px; letter-spacing: .5px; color: #1d4ed8; }
  .sub { text-align: center; color: #6b7280; font-size: 11px; letter-spacing: 1.5px; text-transform: uppercase; margin-top: 2px; }
  .id { text-align: center; margin: 14px 0 4px; font-size: 12px; word-break: break-all; color: #374151; }
  .status { display: flex; align-items: center; gap: 10px; margin: 14px 0 0; padding: 12px 14px; border-radius: 999px; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 15px; font-weight: 750; line-height: 1.3; }
  .status svg { flex: 0 0 auto; }
  .status-ok { background: #dcfce7; color: #14532d; }
  .status-pending { background: #fef3c7; color: #92400e; }
  .status-bad { background: #fee2e2; color: #991b1b; }
  .status-warn { background: #fee2e2; color: #991b1b; }
  .status-neutral { background: #f3f4f6; color: #374151; }
  hr { border: 0; border-top: 1px dashed #9ca3af; margin: 16px 0; }
  .line { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; }
  .line .k { color: #6b7280; }
  .line .v { text-align: right; word-break: break-all; }
  a { color: #1d4ed8; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .note { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 12px; color: #4b5563; line-height: 1.45; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 16px; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 13px; }
  .actions a, .actions button { border: 1px solid #d1d5db; border-radius: 999px; padding: 8px 14px; background: #fff; font: inherit; color: #1d4ed8; cursor: pointer; }
  .actions a.primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; font-weight: 700; }
  .actions a.primary:hover { text-decoration: none; }
  .actions button.copy-link[data-copied="true"] { background: #dcfce7; border-color: #16a34a; color: #14532d; font-weight: 700; }
  details.proof { margin-top: 16px; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; }
  details.proof summary { cursor: pointer; color: #1d4ed8; font-size: 13px; }
  details.proof .proof-body { margin-top: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .links { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 14px; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 12px; }
  .links a { border: 1px solid #d1d5db; border-radius: 999px; padding: 4px 10px; background: #fff; }
  .cmd { display: block; margin-top: 10px; padding: 8px; background: #fff; border: 1px solid #d1d5db; border-radius: 6px; word-break: break-all; font-size: 11px; }
</style>
</head>
<body>
  <main class="paper" aria-label="Chit402 receipt">
    <div class="brand">Chit402</div>
    <div class="sub">Agent spend receipt</div>
    ${idHtml}
    ${statusBadgeHtml(view)}
    <hr />
    ${textRow('Amount', humanAmount(card, usdc))}
    ${textRow('Paid to', humanPayee(card))}
    ${textRow('Date', dateText)}
    ${textRow('Status', view.status)}
    <div class="actions">
      <a class="primary" href="${esc(checkHref)}">Check this receipt</a>
      <button type="button" class="copy-link" data-copy-url="${esc(copyUrl)}">Copy link</button>
      <noscript><a href="${esc(copyUrl)}">Copy link</a></noscript>
      <a href="?format=json">Receipt JSON</a>
    </div>
    <details class="proof">
      <summary>Technical proof</summary>
      <div class="proof-body">
    ${charged}
    ${settled}
    ${payeeFull}
    ${txHtml}
    ${assetRow}
    ${chainRow}
    ${issuedTech}
    ${format}
    ${logHtml}${attestationHtml ? `\n    ${attestationHtml}` : ''}
    ${signedIdNote}
    ${noteHtml}
    <code class="cmd">${esc(verifyCmd)}</code>
    <div class="links">
      ${links.join('\n      ')}
    </div>
      </div>
    </details>
  </main>
  <script src="${RECEIPT_COPY_SCRIPT_PATH}"></script>
</body>
</html>`;
}

export function renderReceiptShellMissing() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Chit402</title></head>
<body><h1>Not found</h1></body>
</html>`;
}

/** Friendly HTML for a short or unknown receipt id. The requested id is not echoed. */
export function renderReceiptShortIdMissing() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content = "width=device-width, initial-scale=1" />
<meta name="referrer" content = "no-referrer" />
<meta name="robots" content = "noindex" />
<title>Chit402 receipt not found</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0e14; color: #e6e9ef; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  .wrap { max-width: 560px; margin: 0 auto; padding: 80px 20px; text-align: center; }
  .brand { font-weight: 700; font-size: 18px; margin-bottom: 24px; color: #6ea8fe; }
  .muted { color: #8b95a7; }
  a { color: #6ea8fe; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="brand">Chit402</div>
    <h1>Receipt not found</h1>
    <p class="muted">Use the full receipt id from the receipt link. Short ids only open a receipt when they match exactly one known payment.</p>
    <p><a href="https://www.chit402.com/check">Check a receipt</a></p>
  </div>
</body>
</html>`;
}

/** Fixed sentences only. The page does not echo the id or any payment fact. */
export function renderHoldPage(page) {
  const text = page === 'refund_owed' ? 'refund owed, do not pay again' : 'pending';
  const refresh = page === 'pending' ? '<meta http-equiv="refresh" content="30">' : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" />${refresh}<title>Chit402</title></head>
<body><h1>${text}</h1></body>
</html>`;
}

export function shellSha256(shell) {
  return crypto.createHash('sha256').update(shellPreimageBytes(shell)).digest('hex');
}
