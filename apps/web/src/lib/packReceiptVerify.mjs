/**
 * Offline public-receipt check for the Accountant Pack checker.
 * Same public path as chit402-verify: attestation JWS, leaf hash,
 * inclusion proof, and signed head. No network calls.
 */

const ISSUER_KID = 'IvFpmC-vPhkY_v0vidsrWVT9uzlE5XWKZgAEOeJTq1Q';
const ISSUER_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: '_H7J9niXF2tez_MnF25pnrDN7iJ_VC9gBzYYW9gzSPk',
  y: 'jiorfRc9wtNaRmaFHsQaXNzcWteUA0RnpvD4SWdVl34',
};
const ISSUER_NOT_BEFORE = Date.parse('2026-09-04T08:52:05Z');
const PUBLIC_TYP = 'chit402-public-receipt+jwt';
const HEAD_TYP = 'chit402-tree-head+jwt';
const PUBLIC_PREFIX = 'chit402.public_receipt.v1\n';
const CLAIM_KEYS = ['attested_at', 'iss', 'issued_at', 'log', 'payment', 'task_id'];
const PAYMENT_KEYS = ['asset', 'gross_amount', 'payee', 'rail', 'ref', 'settled_amount'];
const LOG_KEYS = ['epoch', 'leaf_hash', 'leaf_index'];
const HEADER_KEYS = ['alg', 'kid', 'typ'];
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

function plain(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  const got = Object.keys(value).sort();
  return got.length === keys.length && got.every((key, index) => key === keys[index]);
}

function b64urlToBytes(value) {
  const raw = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
  const bin = atob(raw + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function canonicalB64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    return bytesToB64url(b64urlToBytes(value)) === value;
  } catch {
    return false;
  }
}

function jcs(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => jcs(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(',')}}`;
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(digest);
}

function concat(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function hexBytes(hex) {
  const raw = String(hex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(raw)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function nodeHash(left, right) {
  return sha256(concat([Uint8Array.of(1), left, right]));
}

function half(n) {
  return Math.floor(n / 2);
}

async function inclusionRoot(leaf, index, treeSize, proof) {
  if (!Array.isArray(proof)) return null;
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(treeSize)) return null;
  if (index < 0 || index >= treeSize) return null;
  let fn = index;
  let sn = treeSize - 1;
  let hash = leaf;
  for (const step of proof) {
    if (sn === 0) return null;
    const sib = hexBytes(step?.hash);
    if (!sib) return null;
    const siblingOnLeft = (fn % 2) === 1 || fn === sn;
    if (typeof step?.position === 'string' && step.position !== '' && step.position !== (siblingOnLeft ? 'left' : 'right')) {
      return null;
    }
    hash = siblingOnLeft ? await nodeHash(sib, hash) : await nodeHash(hash, sib);
    if (siblingOnLeft && (fn % 2) === 0) {
      while ((fn % 2) === 0 && fn !== 0) {
        fn = half(fn);
        sn = half(sn);
      }
    }
    fn = half(fn);
    sn = half(sn);
  }
  if (sn !== 0) return null;
  return bytesHex(hash);
}

let importedKey = null;
async function issuerKey() {
  if (!importedKey) {
    importedKey = await crypto.subtle.importKey(
      'jwk',
      ISSUER_JWK,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
  }
  return importedKey;
}

async function verifyEs256(signingInput, signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
  const key = await issuerKey();
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    signature,
    new TextEncoder().encode(signingInput),
  );
}

function readHeader(jws) {
  const parts = String(jws || '').split('.');
  if (parts.length !== 3 || !parts.every(canonicalB64url)) return null;
  if (b64urlToBytes(parts[2]).length !== 64) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    return plain(header) ? { header, parts } : null;
  } catch {
    return null;
  }
}

function minuteMs(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
}

function claimsOk(claims) {
  if (!plain(claims) || !exactKeys(claims, CLAIM_KEYS)) return false;
  if (claims.iss !== 'chit402') return false;
  if (typeof claims.task_id !== 'string' || !/^(chit|xfuel)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(claims.task_id)) return false;
  const issued = minuteMs(claims.issued_at);
  const attested = minuteMs(claims.attested_at);
  if (issued == null || attested == null || issued > attested) return false;
  const payment = claims.payment;
  if (!plain(payment) || !exactKeys(payment, PAYMENT_KEYS)) return false;
  if (payment.rail !== 'usdc') return false;
  const solana = typeof payment.ref === 'string' && payment.ref.startsWith('solana:');
  if (solana) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payment.ref.slice('solana:'.length))) return false;
    if (typeof payment.asset !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payment.asset)) return false;
    if (typeof payment.payee !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payment.payee)) return false;
  } else {
    if (typeof payment.ref !== 'string' || !/^base:0x[0-9a-f]{64}$/.test(payment.ref)) return false;
    if (typeof payment.asset !== 'string' || payment.asset.toLowerCase() !== USDC_BASE) return false;
    if (typeof payment.payee !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(payment.payee)) return false;
  }
  if (typeof payment.gross_amount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(payment.gross_amount)) return false;
  if (typeof payment.settled_amount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(payment.settled_amount)) return false;
  const log = claims.log;
  if (!plain(log) || !exactKeys(log, LOG_KEYS)) return false;
  if (typeof log.leaf_hash !== 'string' || !/^[0-9a-f]{64}$/.test(log.leaf_hash)) return false;
  if (!Number.isSafeInteger(log.leaf_index) || log.leaf_index < 0) return false;
  if (!Number.isSafeInteger(log.epoch) || log.epoch < 1) return false;
  return attested >= ISSUER_NOT_BEFORE;
}

function sameId(left, right) {
  const a = String(left || '').toLowerCase().replace(/^xfuel-/, 'chit-');
  const b = String(right || '').toLowerCase().replace(/^xfuel-/, 'chit-');
  return a !== '' && a === b;
}

function shellMismatch(shell, claims) {
  if (shell.task_id != null && !sameId(shell.task_id, claims.task_id)) return true;
  if (shell.receipt_id != null && !sameId(shell.receipt_id, claims.task_id)) return true;
  const pay = claims.payment;
  if (shell.amount_settled != null && String(shell.amount_settled) !== pay.settled_amount) return true;
  if (shell.amount_gross != null && String(shell.amount_gross) !== pay.gross_amount) return true;
  if (shell.pay_to != null) {
    const payTo = String(shell.pay_to);
    const same = pay.ref.startsWith('solana:') ? payTo === pay.payee : payTo.toLowerCase() === pay.payee.toLowerCase();
    if (!same) return true;
  }
  if (shell.issued_at != null && shell.issued_at !== claims.issued_at) return true;
  return false;
}

function fail(reason) {
  return { ok: false, verdict: 'INVALID', reason };
}

/**
 * Verify a fetched public receipt. Returns VERIFIED_PUBLIC only when the
 * attestation, leaf, inclusion proof, and signed head all check out.
 */
export async function verifyPublicPackReceipt(receipt) {
  if (!plain(receipt)) return fail('unreadable');
  const attestation = receipt.public_attestation;
  if (!plain(attestation) || typeof attestation.jws !== 'string' || attestation.jws === '') {
    return fail('missing_attestation');
  }
  const parsed = readHeader(attestation.jws);
  if (!parsed || !exactKeys(parsed.header, HEADER_KEYS)) return fail('bad_jws');
  if (parsed.header.alg !== 'ES256' || parsed.header.typ !== PUBLIC_TYP || parsed.header.kid !== ISSUER_KID) {
    return fail('bad_jws');
  }
  let payload = '';
  try {
    payload = new TextDecoder().decode(b64urlToBytes(parsed.parts[1]));
  } catch {
    return fail('bad_jws');
  }
  if (!payload.startsWith(PUBLIC_PREFIX)) return fail('bad_jws');
  let claims;
  try {
    claims = JSON.parse(payload.slice(PUBLIC_PREFIX.length));
  } catch {
    return fail('bad_jws');
  }
  if (!claimsOk(claims) || jcs(claims) !== payload.slice(PUBLIC_PREFIX.length)) return fail('bad_jws');
  const signed = await verifyEs256(`${parsed.parts[0]}.${parsed.parts[1]}`, b64urlToBytes(parsed.parts[2]));
  if (!signed) return fail('bad_jws');
  if (shellMismatch(receipt, claims)) return fail('claim_mismatch');

  const inclusion = receipt.inclusion;
  if (!plain(inclusion) || inclusion.proof == null || inclusion.signed_head == null) return fail('missing_proof');
  const leaf = String(inclusion.leaf_hash || inclusion.leaf || '').toLowerCase();
  if (leaf !== claims.log.leaf_hash) return fail('leaf_not_bound');
  if (inclusion.leaf_index != null && Number(inclusion.leaf_index) !== claims.log.leaf_index) return fail('leaf_index_mismatch');

  const head = inclusion.signed_head;
  if (!plain(head)) return fail('missing_proof');
  const headJws = typeof head.signature === 'string' ? head.signature : '';
  const headParsed = readHeader(headJws);
  if (!headParsed || headParsed.header.alg !== 'ES256' || headParsed.header.typ !== HEAD_TYP || headParsed.header.kid !== ISSUER_KID) {
    return fail('head_signature_invalid');
  }
  const headOk = await verifyEs256(`${headParsed.parts[0]}.${headParsed.parts[1]}`, b64urlToBytes(headParsed.parts[2]));
  if (!headOk) return fail('head_signature_invalid');
  let headPayload;
  try {
    headPayload = JSON.parse(new TextDecoder().decode(b64urlToBytes(headParsed.parts[1])));
  } catch {
    return fail('head_signature_invalid');
  }
  if (!plain(headPayload)) return fail('head_signature_invalid');
  const root = String(headPayload.root || '').toLowerCase();
  const size = Number(headPayload.tree_size ?? headPayload.size);
  if (!/^[0-9a-f]{64}$/.test(root) || !Number.isSafeInteger(size)) return fail('head_signature_invalid');
  if (head.root != null && String(head.root).toLowerCase() !== root) return fail('root_mismatch');
  if (head.tree_size != null && Number(head.tree_size) !== size) return fail('tree_size_mismatch');
  if (headPayload.epoch != null && Number(headPayload.epoch) !== claims.log.epoch) return fail('log_epoch_mismatch');

  const leafBytes = hexBytes(claims.log.leaf_hash);
  if (!leafBytes || !hexBytes(leaf)) return fail('leaf_not_bound');
  const folded = await inclusionRoot(leafBytes, claims.log.leaf_index, size, inclusion.proof);
  if (folded !== root) return fail('inclusion_failed');
  return { ok: true, verdict: 'VERIFIED_PUBLIC', reason: null, claims };
}

export function receiptSeller(receipt) {
  if (!plain(receipt)) return '';
  for (const key of ['seller', 'payee_name', 'merchant']) {
    if (typeof receipt[key] === 'string' && receipt[key].trim()) return receipt[key];
  }
  return '';
}
