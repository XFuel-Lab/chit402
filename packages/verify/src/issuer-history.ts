/**
 * Public issuer key history.
 * The document is signed by the current issuer key. Entries chain by
 * SHA-256(JCS(entry without entry_hash)).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { jcsCanonicalize } from './jcs.js';
import { prepareExternalText, strictTextRefuse } from './v13/json-keys.js';
import { fetchNoRedirect } from './fetch-guard.js';
import { assertOnline } from './offline.js';
import {
  verifyIssuerJws,
  ISSUER_JWS_TYP,
  jwkThumbprint,
  isEs256PublicJwk,
  isPinnedTrustedJwk,
  DEFAULT_TRUSTED_ISSUER_KIDS,
  type Es256Jwk,
} from './jws.js';

interface HistoryJwks {
  keys: Es256Jwk[];
}

export const ISSUER_HISTORY_SCHEMA = 'chit402.issuer_history.v1';

export interface IssuerHistoryEntry {
  kid: string;
  jwk: Es256Jwk;
  alg: string;
  not_before: string;
  not_after?: string | null;
  status: 'active' | 'retired' | 'revoked' | string;
  revoked_at?: string | null;
  reason?: string | null;
  custody?: string;
  prev_hash?: string | null;
  entry_hash?: string;
}

export interface IssuerHistoryPin {
  hash: string;
  version: number;
  seq: number;
}

export interface IssuerHistoryDocument {
  schema?: string;
  version?: number;
  seq?: number;
  entries?: IssuerHistoryEntry[];
  head_hash?: string;
  issuer_signature?: { jws?: string; kid?: string; issuer_jwk?: Es256Jwk };
}

export interface IssuerHistoryCheck {
  checked: boolean;
  ok: boolean;
  unreachable: boolean;
  warning: string | null;
  reason: string | null;
  kid: string | null;
  /**
   * History body that verified (signature and pin). Offline head trust uses
   * this document. Null when nothing loaded, or when the body was rejected.
   */
  document: IssuerHistoryDocument | null;
  /**
   * A body was supplied or fetched. Offline head trust must use `document`
   * or fail closed. Unreachable is not loaded.
   */
  loaded: boolean;
}

function jwsHeaderKid(jws: string): string | null {
  const part = jws.split('.')[0];
  if (!part) return null;
  try {
    const header = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { kid?: unknown };
    return typeof header.kid === 'string' && header.kid ? header.kid : null;
  } catch {
    return null;
  }
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function issuerHistoryEntryBody(entry: IssuerHistoryEntry): Record<string, unknown> {
  return {
    kid: entry.kid,
    jwk: entry.jwk ? {
      kty: entry.jwk.kty,
      crv: entry.jwk.crv,
      x: entry.jwk.x,
      y: entry.jwk.y,
      kid: entry.jwk.kid,
      alg: entry.jwk.alg || 'ES256',
      use: entry.jwk.use || 'sig',
    } : null,
    alg: entry.alg || 'ES256',
    not_before: entry.not_before,
    not_after: entry.not_after ?? null,
    status: entry.status,
    revoked_at: entry.revoked_at ?? null,
    reason: entry.reason ?? null,
    custody: entry.custody,
    prev_hash: entry.prev_hash ?? null,
  };
}

export function issuerHistoryEntryHash(entry: IssuerHistoryEntry): string {
  return sha256Hex(jcsCanonicalize(issuerHistoryEntryBody(entry)));
}

function parseTime(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

export function verifyIssuerHistoryDocument(
  doc: IssuerHistoryDocument,
  { jwks, trustedKids }: { jwks?: HistoryJwks; trustedKids?: readonly string[] } = {},
): { valid: boolean; reason?: string } {
  if (!doc || doc.schema !== ISSUER_HISTORY_SCHEMA || !Array.isArray(doc.entries) || !doc.entries.length) {
    return { valid: false, reason: 'not_issuer_history' };
  }
  let prev: string | null = null;
  for (const entry of doc.entries) {
    if ((entry.prev_hash ?? null) !== prev) return { valid: false, reason: 'prev_hash_mismatch' };
    if (issuerHistoryEntryHash(entry) !== entry.entry_hash) return { valid: false, reason: 'entry_hash_mismatch' };
    if (!['active', 'retired', 'revoked'].includes(entry.status)) return { valid: false, reason: 'bad_status' };
    prev = entry.entry_hash || null;
  }
  if (kidStatusRegression(doc.entries)) return { valid: false, reason: 'kid_status_regression' };
  const head = doc.entries[doc.entries.length - 1].entry_hash;
  if (doc.head_hash !== head) return { valid: false, reason: 'head_hash_mismatch' };
  const jws = doc.issuer_signature?.jws;
  if (!jws) return { valid: false, reason: 'no_signature' };
  const headerKid = doc.issuer_signature?.kid || null;
  // Undefined matches verifyReceipt / verifyRefusal: the production pin.
  // An explicit empty list (--no-trusted-kid) does not.
  const pins = trustedKids ?? DEFAULT_TRUSTED_ISSUER_KIDS;
  const candidates: Es256Jwk[] = [];
  if (jwks?.keys) {
    for (const key of jwks.keys) {
      if (!headerKid || key.kid === headerKid) candidates.push(key);
    }
  }
  const embedded = doc.issuer_signature?.issuer_jwk;
  if (embedded && isPinnedTrustedJwk(embedded, pins)) candidates.push(embedded);
  if (!candidates.length && embedded && headerKid && pins.includes(headerKid)) {
    if (jwkThumbprint(embedded) === headerKid) candidates.push(embedded);
  }
  if (!candidates.length) return { valid: false, reason: 'key untrusted' };
  for (const jwk of candidates) {
    const result = verifyIssuerJws(jws, jwk, { expectTyp: ISSUER_JWS_TYP.issuerHistory });
    if (!result.valid) continue;
    const payload = result.payload || {};
    if (payload.schema !== ISSUER_HISTORY_SCHEMA) return { valid: false, reason: 'schema_mismatch' };
    if (Number(payload.entry_count) !== doc.entries.length) return { valid: false, reason: 'entry_count_mismatch' };
    if (payload.head_hash !== head) return { valid: false, reason: 'signed_head_mismatch' };
    if (payload.version != null && Number(payload.version) !== Number(doc.version)) {
      return { valid: false, reason: 'version_mismatch' };
    }
    if (payload.seq != null && Number(payload.seq) !== Number(doc.seq)) {
      return { valid: false, reason: 'seq_mismatch' };
    }
    if (inheritedKeyWindow(doc.entries)) return { valid: false, reason: 'inherited_key_window' };
    const signerKid = jwsHeaderKid(jws) || headerKid;
    if (signedOnlyByIntroducedKey(doc.entries, signerKid)) {
      return { valid: false, reason: 'introduced_key_signature' };
    }
    return { valid: true };
  }
  return { valid: false, reason: 'signature_invalid' };
}

/**
 * A new kid must not start at or before an earlier kid's not_before.
 * That copy would accept receipts from the old window under the new key.
 */
function inheritedKeyWindow(entries: IssuerHistoryEntry[]): boolean {
  const seen = new Set<string>();
  let maxPrior: number | null = null;
  for (const entry of entries) {
    const start = parseTime(entry?.not_before);
    if (!seen.has(entry?.kid)) {
      if (seen.size > 0 && start != null && maxPrior != null && start <= maxPrior) return true;
      seen.add(entry.kid);
    }
    if (start != null && (maxPrior == null || start > maxPrior)) maxPrior = start;
  }
  return false;
}

/** Same instant is not a change. A missing stamp against a real one is. */
function notBeforeMoved(previous: string | null | undefined, next: string | null | undefined): boolean {
  const left = parseTime(previous);
  const right = parseTime(next);
  if (left == null || right == null) return String(previous ?? '') !== String(next ?? '');
  return left !== right;
}

/**
 * Revocation sticks. A later entry cannot move a kid off `revoked`, a
 * retired kid cannot become active again, and `not_before` cannot move.
 * Moving it earlier would widen the window backwards.
 */
function kidStatusRegression(entries: IssuerHistoryEntry[]): boolean {
  const prior = new Map<string, { status: string; notBefore: string | null | undefined }>();
  for (const entry of entries) {
    const prev = prior.get(entry.kid);
    if (prev) {
      if (prev.status === 'revoked') return true;
      if (prev.status === 'retired' && entry.status === 'active') return true;
      if (notBeforeMoved(prev.notBefore, entry.not_before)) return true;
    }
    prior.set(entry.kid, { status: entry.status, notBefore: entry.not_before });
  }
  return false;
}

/** The signer must already be the genesis key. A key introduced later cannot sign the document that adds it. */
function signedOnlyByIntroducedKey(entries: IssuerHistoryEntry[], signerKid: string | null): boolean {
  if (!signerKid || entries.length < 2) return false;
  const first = entries.findIndex((entry) => entry.kid === signerKid);
  return first > 0;
}

export function issuerEntryWindow(
  entry: {
    not_before?: string | null;
    not_after?: string | null;
    status?: string | null;
    revoked_at?: string | null;
  } | null | undefined,
  issuedAt: unknown,
): { ok: boolean; reason: string | null } {
  if (!entry) return { ok: false, reason: 'kid_not_in_history' };
  const issued = parseTime(issuedAt);
  if (issued == null) return { ok: false, reason: 'issued_at_missing' };
  const notBefore = parseTime(entry.not_before);
  if (notBefore == null) return { ok: false, reason: 'not_before_missing' };
  if (issued < notBefore) return { ok: false, reason: 'issued_before_not_before' };
  const notAfter = parseTime(entry.not_after);
  if (entry.not_after != null && notAfter == null) return { ok: false, reason: 'not_after_invalid' };
  if (notAfter != null && issued > notAfter) return { ok: false, reason: 'issued_after_not_after' };
  if (entry.status === 'revoked') {
    const revoked = parseTime(entry.revoked_at);
    if (revoked == null) return { ok: false, reason: 'revoked_at_missing' };
    if (issued >= revoked) return { ok: false, reason: 'kid_revoked_before_issuance' };
  }
  return { ok: true, reason: null };
}

/**
 * A history row belongs to `kid` when its label is that kid, or when the
 * RFC 7638 thumbprint of its ES256 public JWK is that kid.
 */
export function historyRowMatchesKid(
  row: { kid?: string | null; jwk?: Es256Jwk | null } | null | undefined,
  kid: string,
): boolean {
  if (!row) return false;
  if (row.kid === kid) return true;
  return Boolean(row.jwk && isEs256PublicJwk(row.jwk) && jwkThumbprint(row.jwk) === kid);
}

/**
 * Ambiguity is about key identity, not about how many lifecycle rows a key has.
 * True when the rows do not all share one JWK thumbprint, or do not all carry one kid label.
 */
export function kidRowsAmbiguous(
  matches: ReadonlyArray<{ kid?: string | null; jwk?: Es256Jwk | null }>,
): boolean {
  const labels = new Set<string>();
  const prints = new Set<string>();
  for (const row of matches) {
    if (!row || typeof row.kid !== 'string' || row.kid === '') return true;
    labels.add(row.kid);
    if (!row.jwk || !isEs256PublicJwk(row.jwk)) return true;
    const print = jwkThumbprint(row.jwk);
    if (!print) return true;
    prints.add(print);
  }
  return labels.size !== 1 || prints.size !== 1;
}

export function issuerKeyWindow(
  doc: IssuerHistoryDocument,
  kid: string,
  issuedAt: unknown,
  { allowUntimedOpen = false }: { allowUntimedOpen?: boolean } = {},
): { ok: boolean; reason: string | null } {
  // The end of the window is sticky. The earliest revoked_at and the earliest
  // not_after across every entry for this kid still apply after a later row.
  // not_before uses the latest stamp, so a later row cannot widen it backwards.
  const matches = (doc.entries || []).filter((row) => historyRowMatchesKid(row, kid));
  if (!matches.length) return { ok: false, reason: 'kid_not_in_history' };
  if (kidRowsAmbiguous(matches)) return { ok: false, reason: 'kid_ambiguous' };
  const last = matches[matches.length - 1];
  let notBefore: string | null = null;
  let notBeforeMs: number | null = null;
  for (const row of matches) {
    const parsed = parseTime(row.not_before);
    if (parsed == null) return { ok: false, reason: 'not_before_missing' };
    if (notBeforeMs == null || parsed > notBeforeMs) {
      notBeforeMs = parsed;
      notBefore = row.not_before;
    }
  }
  let notAfter: string | null = null;
  let notAfterMs: number | null = null;
  for (const row of matches) {
    if (row.not_after == null || row.not_after === '') continue;
    const parsed = parseTime(row.not_after);
    if (parsed == null) return { ok: false, reason: 'not_after_invalid' };
    if (notAfterMs == null || parsed < notAfterMs) {
      notAfterMs = parsed;
      notAfter = row.not_after;
    }
  }
  let revoked = false;
  let revokedAt: string | null = null;
  let revokedMs: number | null = null;
  for (const row of matches) {
    const stamp = row.revoked_at;
    const hasStamp = stamp != null && stamp !== '';
    if (row.status === 'revoked' || hasStamp) revoked = true;
    if (!hasStamp) continue;
    const parsed = parseTime(stamp);
    if (parsed == null) return { ok: false, reason: 'revoked_at_missing' };
    if (revokedMs == null || parsed < revokedMs) {
      revokedMs = parsed;
      revokedAt = stamp;
    }
  }
  if (revoked && revokedAt == null) return { ok: false, reason: 'revoked_at_missing' };
  // Untimed heads see the folded window. A receipt never takes this branch.
  if ((issuedAt == null || issuedAt === '') && allowUntimedOpen) {
    if (notBeforeMs == null) return { ok: false, reason: 'not_before_missing' };
    if (notBeforeMs > Date.now()) return { ok: false, reason: 'issued_before_not_before' };
    if (revoked || notAfter != null) {
      return { ok: false, reason: 'published_at_missing' };
    }
    return { ok: true, reason: null };
  }
  return issuerEntryWindow({
    not_before: notBefore,
    not_after: notAfter,
    status: revoked ? 'revoked' : last.status,
    revoked_at: revoked ? revokedAt : null,
  }, issuedAt);
}

/**
 * True when a retired row leaves the folded window open.
 * The fold's not_after is null when every matched row has no not_after.
 * Receipts and tree heads do not use this. An epoch record does.
 */
function openEndedRetired(
  rows: ReadonlyArray<{ status?: string | null; not_after?: string | null }>,
): boolean {
  const retired = rows.some((row) => row.status === 'retired');
  const foldedNotAfter = rows.some((row) => row.not_after != null && row.not_after !== '');
  return retired && !foldedNotAfter;
}

/**
 * Epoch records share the receipt and tree-head window.
 * A revoked row, or any revoked_at stamp, refuses every time, including a
 * time before revoked_at. A missing time refuses. Rows still match on
 * `row.kid` or `row.jwk.kid`. Rows that disagree on key identity refuse.
 * A retired row with a not_after uses that window. A retired row that leaves
 * the folded not_after open refuses every time.
 */
export function epochHistoryKeyAllowed(
  doc: IssuerHistoryDocument | null | undefined,
  kid: string | null,
  at: unknown,
): boolean {
  if (!doc || !kid) return false;
  const matches = (doc.entries || []).filter((row) => row.kid === kid || row.jwk?.kid === kid);
  if (!matches.length) return false;
  for (const row of matches) {
    if (row.status === 'revoked') return false;
    if (row.revoked_at != null && row.revoked_at !== '') return false;
  }
  if (kidRowsAmbiguous(matches)) return false;
  if (parseTime(at) == null) return false;
  if (openEndedRetired(matches)) return false;
  // The epoch matcher is the label or jwk.kid. The shared resolver matches
  // the label or the thumbprint, so align the label after the identity check.
  const aligned: IssuerHistoryDocument = {
    entries: matches.map((row) => ({ ...row, kid })),
  };
  return issuerKeyWindow(aligned, kid, at).ok;
}

export function issuerHistoryDocumentHash(doc: unknown): string {
  return sha256Hex(jcsCanonicalize(doc));
}

/** Pin from verified JWS claims. An unsigned outer copy is not a pin. */
export function readIssuerHistoryPin(claims: Record<string, unknown> | null | undefined): IssuerHistoryPin | null {
  const pin = claims?.issuer_history;
  if (!pin || typeof pin !== 'object') return null;
  const row = pin as { hash?: unknown; version?: unknown; seq?: unknown };
  if (typeof row.hash !== 'string' || !/^[0-9a-f]{64}$/.test(row.hash)) return null;
  const version = Number(row.version);
  const seq = Number(row.seq);
  if (!Number.isInteger(version) || version < 1) return null;
  if (!Number.isInteger(seq) || seq < 1) return null;
  return { hash: row.hash, version, seq };
}

function historyUrlWithPin(url: string, pin: IssuerHistoryPin | null): string {
  if (!pin) return url;
  const parsed = new URL(url);
  parsed.searchParams.set('version', String(pin.version));
  return parsed.toString();
}

function historyPinMatches(
  doc: IssuerHistoryDocument,
  raw: string | null,
  pin: IssuerHistoryPin,
): boolean {
  if (raw != null && sha256Hex(raw) !== pin.hash) return false;
  if (issuerHistoryDocumentHash(doc) !== pin.hash) return false;
  if (Number(doc.version) !== pin.version) return false;
  if (Number(doc.seq) !== pin.seq) return false;
  return true;
}

/**
 * Fetch or accept the issuer-history body. A rejected body is still returned
 * so the caller can fail closed instead of ignoring it.
 */
async function loadIssuerHistoryBody({
  document = null,
  documentBytes = null,
  fetchHistory = false,
  strict = false,
  historyUrl = null,
  fetchImpl = globalThis.fetch,
  trustedHosts = ['api.chit402.com'],
  pin = null,
  receipt,
}: {
  document?: IssuerHistoryDocument | null;
  documentBytes?: string | null;
  fetchHistory?: boolean;
  strict?: boolean;
  historyUrl?: string | null;
  fetchImpl?: typeof fetch;
  trustedHosts?: readonly string[];
  pin?: IssuerHistoryPin | null;
  receipt: { verification?: { jwks_uri?: string }; verify_url?: string };
}): Promise<{
  doc: IssuerHistoryDocument | null;
  raw: string | null;
  unreachable: boolean;
  warning: string | null;
}> {
  let doc = document;
  let raw = documentBytes;
  if (doc || !(fetchHistory || historyUrl || strict || (pin && pin.hash))) {
    return { doc: doc ?? null, raw, unreachable: false, warning: null };
  }
  const baseUrl = historyUrl || historyUrlFromReceipt(receipt);
  if (!baseUrl) {
    return {
      doc: null,
      raw: null,
      unreachable: true,
      warning: 'issuer history unreachable: no history url on the receipt',
    };
  }
  let url = baseUrl;
  try {
    url = historyUrlWithPin(baseUrl, pin);
  } catch {
    return { doc: null, raw: null, unreachable: true, warning: 'issuer history unreachable: bad history url' };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { doc: null, raw: null, unreachable: true, warning: 'issuer history unreachable: bad history url' };
  }
  const explicit = !!historyUrl;
  const hostOk = explicit
    ? parsed.protocol === 'https:'
    : parsed.protocol === 'https:' && trustedHosts.some((host) => host.toLowerCase() === parsed.hostname.toLowerCase());
  if (!hostOk) {
    return {
      doc: null,
      raw: null,
      unreachable: true,
      warning: 'issuer history unreachable: history host is not allowed',
    };
  }
  try {
    assertOnline('issuer-history');
    const res = await fetchNoRedirect(url, { signal: AbortSignal.timeout(4000) }, fetchImpl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    raw = await res.text();
    doc = JSON.parse(raw) as IssuerHistoryDocument;
    return { doc, raw, unreachable: false, warning: null };
  } catch (err) {
    const warning = `issuer history unreachable: ${err instanceof Error ? err.message : String(err)}`;
    return { doc: null, raw: null, unreachable: true, warning };
  }
}

export async function checkReceiptIssuerHistory(
  receipt: { verification?: { jwks_uri?: string }; verify_url?: string; created_at?: unknown },
  {
    document = null,
    fetchHistory = false,
    strict = false,
    historyUrl = null,
    jwks,
    trustedKids,
    fetchImpl = globalThis.fetch,
    trustedHosts = ['api.chit402.com'],
    issuedAt = null,
    kid = null,
    pin = null,
    requirePin = false,
    documentBytes = null,
    bundleDocument = null,
  }: {
    document?: IssuerHistoryDocument | null;
    fetchHistory?: boolean;
    strict?: boolean;
    historyUrl?: string | null;
    jwks?: HistoryJwks;
    trustedKids?: readonly string[];
    fetchImpl?: typeof fetch;
    trustedHosts?: readonly string[];
    issuedAt?: unknown;
    kid?: string | null;
    /** From verified claims. When set, the fetched snapshot must match. */
    pin?: IssuerHistoryPin | null;
    /** Payload versions that sign a pin fail when the pin is absent. */
    requirePin?: boolean;
    /** Exact response or file bytes. SHA-256 of these must equal the pin. */
    documentBytes?: string | null;
    /** Active bundle for this call. Tests pass the snapshot; the CLI omits it. */
    bundleDocument?: IssuerHistoryDocument | null;
  } = {},
): Promise<IssuerHistoryCheck> {
  const base: IssuerHistoryCheck = {
    checked: false,
    ok: true,
    unreachable: false,
    warning: null,
    reason: null,
    kid,
    document: null,
    loaded: false,
  };
  const pinned = !!(pin && pin.hash);
  const failClosed = strict || pinned || requirePin;
  if (requirePin && !pinned) {
    return { ...base, checked: true, ok: false, reason: 'issuer_history_pin_missing' };
  }
  const loadedBody = await loadIssuerHistoryBody({
    document,
    documentBytes,
    fetchHistory,
    strict,
    historyUrl,
    fetchImpl,
    trustedHosts,
    pin,
    receipt,
  });
  const doc = loadedBody.doc;
  // A body that fails the pin or the signature must not become a trust root.
  // `loaded` stays true so offline head trust fails closed instead of
  // falling through to the production pin alone.
  const exactPin = !doc || !pinned || !pin || historyPinMatches(doc, loadedBody.raw, pin);
  // A receipt that pins an earlier sealed snapshot still checks when that
  // snapshot ships in this package and the supplied body extends it. The
  // key window is then checked against both, so a later revoke still holds.
  const sealed = doc && !exactPin && pin
    ? sealedSnapshotForPin(pin, doc, { jwks, trustedKids })
    : null;
  const pinOk = exactPin || sealed != null;
  // Caller-configured pin only: kid listed in trustedKids and present in the
  // caller's own JWKS. Fetched keys are not passed in.
  const signed = doc && pinOk
    ? verifyIssuerHistoryDocument(doc, { jwks: historySignerJwks(trustedKids, jwks), trustedKids })
    : null;
  const usable = doc && pinOk && signed?.valid ? doc : null;
  const loaded = doc != null;

  if (!kid) {
    const warning = 'issuer history not checked: receipt has no kid';
    if (failClosed) {
      return { ...base, checked: true, ok: false, reason: warning, document: usable, loaded };
    }
    return { ...base, warning, document: usable, loaded };
  }
  if (loadedBody.unreachable) {
    const warning = loadedBody.warning;
    if (failClosed) {
      return { ...base, checked: true, ok: false, unreachable: true, reason: warning, warning };
    }
    return { ...base, unreachable: true, warning };
  }
  if (!doc) {
    const warning = 'issuer history not checked';
    if (failClosed) return { ...base, checked: true, ok: false, unreachable: true, reason: warning, warning };
    return { ...base, warning };
  }
  if (!pinOk && pin) {
    const reason = rawPinReason(doc, loadedBody.raw, pin);
    return { ...base, checked: true, ok: false, reason, loaded: true };
  }
  if (!signed?.valid) {
    return {
      ...base,
      checked: true,
      ok: false,
      reason: signed?.reason || 'issuer_history_invalid',
      loaded: true,
    };
  }
  {
    // A fork that rewrites a bundled kid keeps that kid's bundled window.
    const doc = callerHistoryForTrust(usable, bundleDocument ?? loadBundledIssuerHistory().document, trustedKids);
    const window = issuerKeyWindow(doc, kid, issuedAt);
    if (!window.ok) {
      return { ...base, checked: true, ok: false, reason: window.reason, document: doc, loaded: true };
    }
    if (sealed) {
      const pinnedWindow = issuerKeyWindow(sealed, kid, issuedAt);
      if (!pinnedWindow.ok) {
        return { ...base, checked: true, ok: false, reason: pinnedWindow.reason, document: usable, loaded: true };
      }
    }
    return { ...base, checked: true, ok: true, document: doc, loaded: true };
  }
}

/**
 * Sealed issuer-history snapshots that receipts were issued against. Each
 * ships in this package as the exact bytes the receipt pin hashes. Only a
 * release adds a row; a caller cannot supply one.
 */
const SEALED_HISTORY_SNAPSHOTS = [
  { file: '../issuer-history.v1.snapshot.json', hash: 'e20d606904df1fe71ab96d8f71100d50ce1a3686fa099b3af3d92b8d8b79f1e8', version: 1, seq: 1 },
  { file: '../issuer-history.v2.snapshot.json', hash: 'b5ecff74a0c5a493268c100ab164b641a5cb2bed8792d0526a997d9d5aa7b07d', version: 2, seq: 2 },
] as const;

function loadSealedSnapshot(file: string): { document: IssuerHistoryDocument; bytes: string } | null {
  try {
    const require = createRequire(__filename);
    const bytes = readFileSync(require.resolve(file), 'utf8');
    return { document: JSON.parse(bytes) as IssuerHistoryDocument, bytes };
  } catch {
    return null;
  }
}

/**
 * The pinned snapshot, when it is a sealed snapshot in this package that
 * matches the pin exactly (bytes, JCS hash, version and seq), verifies under
 * the issuer key, and is extended by `current`, a later sealed version.
 * Otherwise null, and the pin mismatch stands.
 */
export function sealedSnapshotForPin(
  pin: IssuerHistoryPin,
  current: IssuerHistoryDocument,
  { jwks, trustedKids }: { jwks?: HistoryJwks; trustedKids?: readonly string[] } = {},
): IssuerHistoryDocument | null {
  const row = SEALED_HISTORY_SNAPSHOTS.find((item) => item.hash === pin.hash);
  if (!row || row.version !== pin.version || row.seq !== pin.seq) return null;
  const loaded = loadSealedSnapshot(row.file);
  if (!loaded || !historyPinMatches(loaded.document, loaded.bytes, pin)) return null;
  if (!verifyIssuerHistoryDocument(loaded.document, pinnedHistoryTrust(trustedKids, jwks)).valid) return null;
  // Only a later sealed version may stand in. An edited copy of the pinned
  // version is still a mismatch.
  if (!(Number(current?.version) > pin.version) || !(Number(current?.seq) > pin.seq)) return null;
  if (!verifyIssuerHistoryDocument(current, pinnedHistoryTrust(trustedKids, jwks)).valid) return null;
  if (!sealedSuccessorExtends(loaded.document, current, { jwks, trustedKids })) return null;
  return loaded.document;
}

/**
 * Does `current` continue the sealed snapshot `pinned`?
 *
 * When a rewrite from `pinned` to the bundled snapshot is recorded, the
 * bundled snapshot is the only continuation: `current` must be it, or must
 * extend it by appended entries, and the bundled snapshot must verify. A
 * history that extends `pinned` directly but forks away from the bundled
 * snapshot is refused, the same rule the CLI applies. With no recorded
 * rewrite, `current` must extend `pinned` entry by entry. `current`'s own
 * signature is checked by the caller, not here. Exported for tests.
 */
export function sealedSuccessorExtends(
  pinned: IssuerHistoryDocument,
  current: IssuerHistoryDocument,
  trust: { jwks?: HistoryJwks; trustedKids?: readonly string[] },
): boolean {
  const rewritten = GRANDFATHERED_HISTORY_REWRITES.some((row) => row.from === pinned.head_hash);
  if (!rewritten) return historyPrefixExtends(pinned, current);
  let bundled: IssuerHistoryDocument;
  try {
    bundled = loadBundledIssuerHistory().document;
  } catch {
    return false;
  }
  if (!grandfatheredRewrite(pinned, bundled)) return false;
  if (!verifyIssuerHistoryDocument(bundled, pinnedHistoryTrust(trust?.trustedKids, trust?.jwks)).valid) return false;
  if (current.head_hash === bundled.head_hash) return notBelowBundled(bundled, current);
  if (!laterThanBundled(bundled, current)) return false;
  return entryPrefixExtends(bundled, current);
}

/**
 * The bundled entries under another label: version and seq must be at least
 * the bundled values. A lower label would present the same chain as an
 * older document.
 */
function notBelowBundled(bundled: IssuerHistoryDocument, current: IssuerHistoryDocument): boolean {
  return Number(current?.version) >= Number(bundled?.version) && Number(current?.seq) >= Number(bundled?.seq);
}

/**
 * A history that is not the bundled snapshot must carry a strictly higher
 * version and seq. Two different documents with the bundled label would be
 * two different histories under one version number.
 */
export function laterThanBundled(bundled: IssuerHistoryDocument, current: IssuerHistoryDocument): boolean {
  if (current?.head_hash === bundled?.head_hash) return notBelowBundled(bundled, current);
  return Number(current?.version) > Number(bundled?.version) && Number(current?.seq) > Number(bundled?.seq);
}

/** Entry-by-entry prefix only. No recorded rewrite applies. */
function entryPrefixExtends(base: IssuerHistoryDocument, next: IssuerHistoryDocument): boolean {
  const left = base?.entries || [];
  const right = next?.entries || [];
  if (!left.length || right.length < left.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!left[i]?.entry_hash || right[i]?.entry_hash !== left[i]?.entry_hash) return false;
  }
  return true;
}

function rawPinReason(
  doc: IssuerHistoryDocument,
  raw: string | null,
  pin: IssuerHistoryPin,
): string {
  if (raw != null && sha256Hex(raw) !== pin.hash) return 'issuer_history_pin_mismatch';
  if (issuerHistoryDocumentHash(doc) !== pin.hash) return 'issuer_history_pin_mismatch';
  if (Number(doc.version) !== pin.version) return 'issuer_history_version_mismatch';
  return 'issuer_history_seq_mismatch';
}

/**
 * The snapshot shipped in this package. A live body is accepted only when
 * it prefix-extends this chain. Used alone, the verifier reports this date.
 */
/** Day the bundled v2 snapshot was sealed into this package. */
export const BUNDLED_HISTORY_AS_OF = '2026-10-14';

/**
 * The one recorded rewrite. v1 genesis (custody field) may be followed by v2
 * (that field dropped). The reverse is not an extension: an old file must
 * not hide a later revoke.
 */
const GRANDFATHERED_HISTORY_REWRITES = [
  {
    from: '3d8259fb043f8ac80c924ea89d508f0a898f70bd0335658ef47370d5757e27a6',
    to: '349d7bb495bad55aaa25d05ee91134575e6e7d300795b37b41f4bcf29af80f0e',
  },
] as const;

export type IssuerHistorySource = 'file' | 'live' | 'bundled';

export interface ResolvedIssuerHistory {
  source: IssuerHistorySource;
  document: IssuerHistoryDocument | null;
  bytes: string | null;
  asOf: string | null;
  headHash: string | null;
  entryCount: number;
  /** A supplied file failed to parse or to verify. Do not fall back. */
  invalid: boolean;
  reason: string | null;
}

function grandfatheredRewrite(
  base: IssuerHistoryDocument | null | undefined,
  next: IssuerHistoryDocument | null | undefined,
): boolean {
  const from = base?.head_hash;
  const to = next?.head_hash;
  if (!from || !to) return false;
  return GRANDFATHERED_HISTORY_REWRITES.some((row) => row.from === from && row.to === to);
}

/** Later entries may be appended. The bundled entry_hash prefix must be unchanged. */
export function historyPrefixExtends(
  base: IssuerHistoryDocument | null | undefined,
  next: IssuerHistoryDocument | null | undefined,
): boolean {
  if (grandfatheredRewrite(base, next)) return true;
  const left = base?.entries || [];
  const right = next?.entries || [];
  if (!left.length || right.length < left.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!left[i]?.entry_hash || right[i]?.entry_hash !== left[i]?.entry_hash) return false;
  }
  return true;
}

export function loadBundledIssuerHistory(): { document: IssuerHistoryDocument; bytes: string } {
  const require = createRequire(__filename);
  const bytes = readFileSync(require.resolve('../issuer-history.snapshot.json'), 'utf8');
  return { document: JSON.parse(bytes) as IssuerHistoryDocument, bytes };
}

function resolvedFrom(
  source: IssuerHistorySource,
  document: IssuerHistoryDocument | null,
  bytes: string | null,
  asOf: string | null,
  invalid = false,
  reason: string | null = null,
): ResolvedIssuerHistory {
  return {
    source,
    document,
    bytes,
    asOf,
    headHash: document?.head_hash ?? null,
    entryCount: document?.entries?.length ?? 0,
    invalid,
    reason,
  };
}

/**
 * File, live, and tree-head history stay on pinned keys. `callerJwks` is
 * accepted and ignored here. The receipt key window uses `historySignerJwks`.
 */
function pinnedHistoryTrust(
  trustedKids?: readonly string[],
  callerJwks?: HistoryJwks,
): { jwks?: HistoryJwks; trustedKids?: readonly string[] } {
  void callerJwks;
  return { trustedKids, jwks: undefined };
}

/**
 * A caller-configured pin: the kid is in the explicit `trustedKids` list and
 * the key is in the caller's own JWKS. Fetched JWKS and a missing list do
 * not qualify. The CLI never sets either argument.
 */
/** RFC 7638 SHA-256 thumbprints are 43 unpadded base64url characters. */
const THUMBPRINT_KID = /^[A-Za-z0-9_-]{43}$/;

function callerPinKey(key: Es256Jwk | undefined, allow: Set<string>): boolean {
  if (!key || typeof key.kid !== 'string' || !allow.has(key.kid) || !isEs256PublicJwk(key)) return false;
  // A thumbprint pin is that key. A shorter label the caller listed is not one.
  if (jwkThumbprint(key) === key.kid) return true;
  return !THUMBPRINT_KID.test(key.kid);
}

export function historySignerJwks(
  trustedKids: readonly string[] | undefined,
  callerJwks: { keys?: Es256Jwk[] } | undefined,
): HistoryJwks | undefined {
  if (!trustedKids?.length || !callerJwks?.keys?.length) return undefined;
  const allow = new Set(trustedKids);
  const keys = callerJwks.keys.filter((key) => callerPinKey(key, allow));
  return keys.length ? { keys } : undefined;
}

function sameHistoryDocument(left: IssuerHistoryDocument, right: IssuerHistoryDocument): boolean {
  try {
    return issuerHistoryDocumentHash(left) === issuerHistoryDocumentHash(right);
  } catch {
    return false;
  }
}

function sealedHistoryDocument(doc: IssuerHistoryDocument): boolean {
  for (const row of SEALED_HISTORY_SNAPSHOTS) {
    const loaded = loadSealedSnapshot(row.file);
    if (loaded && sameHistoryDocument(doc, loaded.document)) return true;
  }
  const bundled = loadBundledIssuerHistory();
  return sameHistoryDocument(doc, bundled.document);
}

function bundledKeyIds(bundle: IssuerHistoryDocument): Set<string> {
  const ids = new Set<string>();
  for (const entry of bundle.entries || []) {
    if (entry?.kid) ids.add(entry.kid);
    if (entry?.jwk && isEs256PublicJwk(entry.jwk)) ids.add(jwkThumbprint(entry.jwk));
  }
  return ids;
}

function touchesBundledKid(supplied: IssuerHistoryDocument, bundle: IssuerHistoryDocument): boolean {
  const ids = bundledKeyIds(bundle);
  for (const entry of supplied.entries || []) {
    if (entry?.kid && ids.has(entry.kid)) return true;
    if (entry?.jwk && isEs256PublicJwk(entry.jwk) && ids.has(jwkThumbprint(entry.jwk))) return true;
  }
  return false;
}

/** The signing kid, or the embedded key's thumbprint, is a bundled kid. */
function signerTouchesBundle(supplied: IssuerHistoryDocument, bundle: IssuerHistoryDocument): boolean {
  const ids = bundledKeyIds(bundle);
  const kid = signerKidOf(supplied);
  if (kid && ids.has(kid)) return true;
  const embedded = supplied.issuer_signature?.issuer_jwk;
  return !!(embedded && isEs256PublicJwk(embedded) && ids.has(jwkThumbprint(embedded)));
}

/**
 * A signed fork may supply rows only when its signer is an explicit caller
 * pin and that kid is not in the bundle. An unsigned document is a fixture,
 * not that fork.
 */
function ownHistoryAllowed(
  supplied: IssuerHistoryDocument,
  bundle: IssuerHistoryDocument,
  trustedKids: readonly string[] | undefined,
): boolean {
  const kid = signerKidOf(supplied);
  if (!kid) return true;
  if (trustedKids && !trustedKids.includes(kid)) return false;
  return !signerTouchesBundle(supplied, bundle);
}

/**
 * Rows a caller history may contribute. A document that is the bundled
 * snapshot, a sealed snapshot, or a strict narrowing of the bundle is used.
 * A bundled signer, including a revoked one, cannot author any other fork:
 * that document goes through the narrowing rules and `signerInactiveReason`.
 * Anything else is the caller's own history only when its signer is a caller
 * pin outside the bundle.
 */
export function callerHistoryForTrust(
  supplied: IssuerHistoryDocument | null | undefined,
  bundle: IssuerHistoryDocument,
  trustedKids?: readonly string[],
): IssuerHistoryDocument {
  if (!supplied) return bundle;
  if (sameHistoryDocument(supplied, bundle) || sealedHistoryDocument(supplied)) return supplied;
  const extendsBundle = historyPrefixExtends(bundle, supplied);
  if (extendsBundle && extensionNarrowsBundle(bundle, supplied).ok) return supplied;
  if (touchesBundledKid(supplied, bundle) || signerTouchesBundle(supplied, bundle)) {
    if (signerInactiveReason(bundle, supplied)) return bundle;
    if (!(extendsBundle && extensionNarrowsBundle(bundle, supplied).ok)) return bundle;
    return supplied;
  }
  if (!ownHistoryAllowed(supplied, bundle, trustedKids)) return bundle;
  return supplied;
}

function signedHistoryPayload(doc: IssuerHistoryDocument): Record<string, unknown> | null {
  const jws = doc?.issuer_signature?.jws;
  if (typeof jws !== 'string') return null;
  const part = jws.split('.')[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function plainKeys(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value as object);
}

function contractsOf(doc: IssuerHistoryDocument): unknown {
  return (doc as { contracts?: unknown }).contracts ?? null;
}

function canonicalMember(value: unknown): string {
  return JSON.stringify(sortedMember(value));
}

function contractsAdded(bundled: unknown, supplied: unknown): boolean {
  if (supplied == null) return false;
  if (bundled == null) return true;
  return canonicalMember(bundled) !== canonicalMember(supplied);
}

function sortedMember(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortedMember(item));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as object).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) out[key] = sortedMember(child);
  }
  return out;
}

function strictlyLaterDocument(bundled: IssuerHistoryDocument, current: IssuerHistoryDocument): boolean {
  return Number(current?.version) > Number(bundled?.version) && Number(current?.seq) > Number(bundled?.seq);
}

function unknownKey(actual: string[], allowed: Set<string>): string | null {
  for (const key of actual) {
    if (!allowed.has(key)) return 'extension_unknown_field';
  }
  return null;
}

/**
 * Fail closed when contracts differ from the bundle, or when a field the
 * bundled document does not already use appears. Checked before row meaning,
 * so a new shape is not read as a key.
 */
function extensionShapeReason(
  bundled: IssuerHistoryDocument,
  supplied: IssuerHistoryDocument,
): string | null {
  const bundledPayload = signedHistoryPayload(bundled);
  const suppliedPayload = signedHistoryPayload(supplied);
  // Repeating the bundled contracts is not adding one. A new list, or a
  // different list, is. A missing or null member is not a new list: v13
  // reads pins from the bundled signed payload, so the omission leaves them.
  if (contractsAdded(contractsOf(bundled), contractsOf(supplied))) return 'extension_adds_contract';
  if (contractsAdded(bundledPayload?.contracts ?? null, suppliedPayload?.contracts ?? null)) return 'extension_adds_contract';
  const badDoc = unknownKey(plainKeys(supplied), new Set(plainKeys(bundled)));
  if (badDoc) return badDoc;
  const entryKeys = new Set<string>();
  const jwkKeys = new Set<string>();
  for (const entry of bundled.entries || []) {
    for (const key of plainKeys(entry)) entryKeys.add(key);
    for (const key of plainKeys(entry?.jwk)) jwkKeys.add(key);
  }
  for (const key of plainKeys(bundled.issuer_signature?.issuer_jwk)) jwkKeys.add(key);
  for (const entry of supplied.entries || []) {
    const badEntry = unknownKey(plainKeys(entry), entryKeys);
    if (badEntry) return badEntry;
    const badJwk = unknownKey(plainKeys(entry?.jwk), jwkKeys);
    if (badJwk) return badJwk;
  }
  const badSig = unknownKey(plainKeys(supplied.issuer_signature), new Set(plainKeys(bundled.issuer_signature)));
  if (badSig) return badSig;
  const badSigJwk = unknownKey(plainKeys(supplied.issuer_signature?.issuer_jwk), jwkKeys);
  if (badSigJwk) return badSigJwk;
  if (!bundledPayload || !suppliedPayload) return 'extension_unknown_field';
  return unknownKey(plainKeys(suppliedPayload), new Set(plainKeys(bundledPayload)));
}

function signerKidOf(doc: IssuerHistoryDocument): string | null {
  const jws = doc.issuer_signature?.jws;
  const fromHeader = typeof jws === 'string' ? jwsHeaderKid(jws) : null;
  return fromHeader || doc.issuer_signature?.kid || null;
}

/**
 * The signer must be `active` on the last bundled row for that kid. The
 * supplied document's own retire or revoke of that kid is not consulted:
 * that row is how a still-active signer narrows itself.
 */
function signerInactiveReason(bundled: IssuerHistoryDocument, supplied: IssuerHistoryDocument): string | null {
  const kid = signerKidOf(supplied);
  const signerRows = (bundled.entries || []).filter((entry) => (
    entry?.kid === kid || (!!entry?.jwk && !!kid && jwkThumbprint(entry.jwk) === kid)
  ));
  const signerRow = signerRows[signerRows.length - 1];
  if (!signerRow || signerRow.status !== 'active') return 'issuer_history_signer_inactive';
  return null;
}

function appendedRowNarrows(prior: IssuerHistoryEntry[], row: IssuerHistoryEntry): boolean {
  if (row.status === 'revoked' || row.status === 'retired') return true;
  if (row.revoked_at != null && row.revoked_at !== '') return true;
  if (row.not_after != null && row.not_after !== '') {
    const next = parseTime(row.not_after);
    if (next == null) return false;
    let earliest: number | null = null;
    for (const item of prior) {
      if (item.not_after == null || item.not_after === '') continue;
      const parsed = parseTime(item.not_after);
      if (parsed == null) continue;
      if (earliest == null || parsed < earliest) earliest = parsed;
    }
    if (earliest == null || next < earliest) return true;
  }
  return false;
}

/**
 * A document past the bundled head may only narrow a kid already in the
 * bundle. Precedence is fixed: contracts, unknown field, inactive signer,
 * new kid, changed key, then a row that does not narrow.
 */
export function extensionNarrowsBundle(
  bundled: IssuerHistoryDocument,
  supplied: IssuerHistoryDocument,
): { ok: true } | { ok: false; reason: string } {
  const shape = extensionShapeReason(bundled, supplied);
  if (shape) return { ok: false, reason: shape };
  const inactive = signerInactiveReason(bundled, supplied);
  if (inactive) return { ok: false, reason: inactive };
  const base = bundled.entries || [];
  const next = supplied.entries || [];
  for (let i = base.length; i < next.length; i++) {
    const row = next[i];
    const prior = base.filter((entry) => entry?.kid === row?.kid);
    if (prior.length === 0) return { ok: false, reason: 'extension_adds_key' };
    const bundledJwk = prior[prior.length - 1]?.jwk;
    if (!row?.jwk || !bundledJwk || jwkThumbprint(row.jwk) !== jwkThumbprint(bundledJwk)) {
      return { ok: false, reason: 'extension_changes_key' };
    }
    if (!appendedRowNarrows(prior, row)) return { ok: false, reason: 'extension_not_narrowing' };
  }
  return { ok: true };
}

/**
 * File, else a live body that prefix-extends the bundled snapshot, else the
 * bundled snapshot. A file that does not verify is invalid and is not replaced.
 * A live body that does not verify, or that does not narrow the bundle, falls
 * through to the bundled snapshot.
 */
export async function resolveIssuerHistory({
  bundledOverride = null,
  fileBytes = null,
  receipt = {},
  fetchImpl = globalThis.fetch,
  jwks,
  trustedKids,
  timeoutMs = 800,
}: {
  /** Test seam only (internal/test-seam.ts): replaces the bundled snapshot. */
  bundledOverride?: { document: IssuerHistoryDocument; bytes: string } | null;
  fileBytes?: string | null;
  receipt?: { verification?: { jwks_uri?: string }; verify_url?: string };
  fetchImpl?: typeof fetch;
  jwks?: HistoryJwks;
  trustedKids?: readonly string[];
  timeoutMs?: number;
} = {}): Promise<ResolvedIssuerHistory> {
  const bundled = bundledOverride ?? loadBundledIssuerHistory();
  if (fileBytes != null) {
    const prepared = prepareExternalText(fileBytes);
    if (strictTextRefuse(prepared.scan, prepared.utf8Replaced)) {
      return resolvedFrom('file', null, prepared.text, null, true, 'issuer_history_invalid');
    }
    let doc: IssuerHistoryDocument;
    try {
      doc = JSON.parse(prepared.text) as IssuerHistoryDocument;
    } catch {
      return resolvedFrom('file', null, prepared.text, null, true, 'issuer_history_unreadable');
    }
    const signed = verifyIssuerHistoryDocument(doc, pinnedHistoryTrust(trustedKids, jwks));
    if (!signed.valid) {
      return resolvedFrom('file', doc, fileBytes, null, true, signed.reason || 'issuer_history_invalid');
    }
    // A supplied file must extend the bundled chain. An older or forked file
    // could hide a later revocation (truncation rollback).
    if (!historyPrefixExtends(bundled.document, doc) || !laterThanBundled(bundled.document, doc)) {
      return resolvedFrom('file', doc, fileBytes, null, true, 'issuer_history_not_extension');
    }
    const fileNarrow = extensionNarrowsBundle(bundled.document, doc);
    if (!fileNarrow.ok) {
      return resolvedFrom('file', doc, fileBytes, null, true, fileNarrow.reason);
    }
    return resolvedFrom('file', doc, fileBytes, null, false, null);
  }

  const liveUrl = historyUrlFromReceipt(receipt);
  if (liveUrl) {
    let hostOk = false;
    try {
      const parsed = new URL(liveUrl);
      hostOk = parsed.protocol === 'https:'
        && ['api.chit402.com'].some((host) => host === parsed.hostname.toLowerCase());
    } catch {
      hostOk = false;
    }
    if (hostOk) {
      try {
        assertOnline('issuer-history-live');
        const res = await fetchNoRedirect(liveUrl, { signal: AbortSignal.timeout(timeoutMs) }, fetchImpl);
        if (res.ok) {
          const bytes = await res.text();
          const doc = JSON.parse(bytes) as IssuerHistoryDocument;
          const signed = verifyIssuerHistoryDocument(doc, pinnedHistoryTrust(trustedKids, jwks));
          // An identical live body is the snapshot we already have, not a
          // successor. Only a higher version and seq can replace it.
          if (signed.valid && historyPrefixExtends(bundled.document, doc) && strictlyLaterDocument(bundled.document, doc)) {
            const liveNarrow = extensionNarrowsBundle(bundled.document, doc);
            if (liveNarrow.ok) {
              return resolvedFrom('live', doc, bytes, null, false, null);
            }
          }
        }
      } catch {
        // A live miss falls through to the bundled snapshot.
      }
    }
  }

  const signedBundle = verifyIssuerHistoryDocument(bundled.document, pinnedHistoryTrust(trustedKids, jwks));
  if (!signedBundle.valid) {
    return resolvedFrom('bundled', null, null, BUNDLED_HISTORY_AS_OF, false, 'kid_not_in_history');
  }
  return resolvedFrom('bundled', bundled.document, bundled.bytes, BUNDLED_HISTORY_AS_OF, false, null);
}

export function historyUrlFromReceipt(receipt: { verification?: { jwks_uri?: string }; verify_url?: string }): string | null {
  const jwks = receipt.verification?.jwks_uri;
  if (jwks && jwks.includes('/.well-known/jwks.json')) {
    return jwks.replace('/.well-known/jwks.json', '/.well-known/issuer-history.json');
  }
  if (receipt.verify_url) {
    try {
      const url = new URL(receipt.verify_url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      return `${url.origin}/.well-known/issuer-history.json`;
    } catch {
      return null;
    }
  }
  return null;
}
