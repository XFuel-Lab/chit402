/**
 * Legacy receipt text defects: lone surrogates and invalid UTF-8.
 * A duplicate name is decided earlier. These labels never raise an exit 1
 * to exit 0, and they never lower an exit 1 to exit 2.
 */
import { createRequire } from 'node:module';
import { unsignedOuterFields } from './index.js';
import { verifyIssuerJws, type Es256Jwk } from './jws.js';
import { type CheckState, type VerifyVerdict } from './verdict.js';
import {
  LONE_SURROGATE_LABEL,
  UTF8_REPLACEMENT_LABEL,
  hasLoneSurrogate,
  type JsonScan,
} from './v13/json-keys.js';

function packageVersion(): string {
  const require = createRequire(__filename);
  const pkg = require('../package.json') as { version?: string };
  return pkg.version || '0.0.0';
}

export interface LegacyReceipt {
  issuer_signature?: {
    jws?: string;
    issuer_jwk?: unknown;
    payload_version?: unknown;
  };
}

export function textVerdict(exit: 1 | 2, reason: string, message: string): VerifyVerdict {
  const could: CheckState = 'could_not_check';
  return {
    result: exit === 1 ? 'invalid' : 'could_not_check',
    exit_code: exit,
    reason,
    message,
    next_step: null,
    receipt_id: null,
    display_id: null,
    payload_version: null,
    checks: {
      signature: exit === 1 ? 'fail' : could,
      key_window: could,
      payment_binding: could,
      log_inclusion: could,
      anchor: could,
      shape: exit === 1 ? 'fail' : could,
    },
    history: { source: null, head_hash: null, entry_count: null, as_of: null },
    log: null,
    verifier: { name: 'chit402-verify', version: packageVersion() },
  };
}

export function withPrint(verdict: VerifyVerdict, line: string): VerifyVerdict {
  const prints = verdict.prints ?? [];
  if (prints.includes(line)) return verdict;
  return { ...verdict, prints: [...prints, line] };
}

export function jwsSegment(part: string): { text: string; bytes: Buffer } | null {
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) return null;
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) return null;
  return { text: bytes.toString('utf8'), bytes };
}

export function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function badText(value: string, utf8: boolean): boolean {
  return hasLoneSurrogate(value) || (utf8 && value.includes('\uFFFD'));
}

function collectIssues(
  value: unknown,
  path: string,
  utf8: boolean,
  keys: string[],
  values: string[],
): void {
  if (typeof value === 'string') {
    if (badText(value, utf8)) values.push(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectIssues(item, path ? `${path}.${index}` : String(index), utf8, keys, values));
    return;
  }
  if (!value || typeof value !== 'object') return;
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (badText(key, utf8)) keys.push(path ? `${path}.${key}` : key);
    collectIssues(rec[key], path ? `${path}.${key}` : key, utf8, keys, values);
  }
}

function payloadContains(payload: unknown, value: string): boolean {
  if (typeof payload === 'string') return payload.includes(value);
  if (Array.isArray(payload)) return payload.some((item) => payloadContains(item, value));
  if (!payload || typeof payload !== 'object') return false;
  return Object.entries(payload as Record<string, unknown>).some(([key, child]) => (
    key.includes(value) || payloadContains(child, value)
  ));
}

function pathValue(root: unknown, path: string): unknown {
  let cur = root;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function outerIssuePaths(receipt: unknown, utf8: boolean): { keys: string[]; values: string[] } {
  const keys: string[] = [];
  const values: string[] = [];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return { keys, values };
  const rec = receipt as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (badText(key, utf8)) keys.push(key);
    if (key === 'issuer_signature') continue;
    collectIssues(rec[key], key, utf8, keys, values);
  }
  return { keys, values };
}

function onlyUnsigned(paths: string[], unsigned: readonly string[]): boolean {
  if (paths.length === 0) return false;
  return paths.every((path) => unsigned.some((row) => row === path || path.startsWith(`${row}.`) || row.startsWith(`${path}.`)));
}

export function openTrustedJws(receipt: LegacyReceipt, trustedKids: readonly string[]): Record<string, unknown> | null {
  const jws = receipt.issuer_signature?.jws;
  if (typeof jws !== 'string' || jws.length === 0) return null;
  const embedded = receipt.issuer_signature?.issuer_jwk;
  if (!embedded || typeof embedded !== 'object') return null;
  const kid = typeof (embedded as { kid?: unknown }).kid === 'string' ? (embedded as { kid: string }).kid : '';
  if (!kid || !trustedKids.includes(kid)) return null;
  const checked = verifyIssuerJws(jws, embedded as Es256Jwk);
  if (!checked.valid || !checked.payload) return null;
  return checked.payload;
}

function versionClass(
  payload: Record<string, unknown> | null | undefined,
  verified: boolean,
): 'l1' | 'v11' | 'unknown' {
  if (!verified || !payload) return 'unknown';
  const version = payload.payload_version;
  if (typeof version !== 'number' || !Number.isInteger(version)) return 'unknown';
  if (version >= 1 && version <= 10) return 'l1';
  if (version >= 11) return 'v11';
  return 'unknown';
}

export function applyLegacyDefects(
  verdict: VerifyVerdict,
  input: {
    receipt: LegacyReceipt;
    outerScan: JsonScan;
    outerUtf8: boolean;
    headerScan: JsonScan | null;
    payloadScan: JsonScan | null;
    payloadUtf8: boolean;
    verified: boolean;
    payload: Record<string, unknown> | null;
    claims: Record<string, unknown> | null;
  },
): VerifyVerdict {
  const payloadDefect = input.payloadScan?.loneSurrogate === true || input.payloadUtf8;
  const headerDefect = input.headerScan?.loneSurrogate === true;
  const found = (input.outerScan.loneSurrogate || input.outerUtf8)
    ? outerIssuePaths(input.receipt, input.outerUtf8)
    : { keys: [], values: [] };
  const outerPaths = found.values;
  const unsigned = input.claims ? unsignedOuterFields(input.receipt, input.claims) : [];
  const outerUnsigned = outerPaths.length > 0 && input.verified && onlyUnsigned(outerPaths, unsigned);
  const outerOther = outerPaths.length > 0 && !outerUnsigned;
  let labelSurrogate = false;
  let labelUtf8 = false;
  let force: 1 | 2 | null = null;
  if (payloadDefect) {
    const kind = versionClass(input.payload, input.verified);
    if (kind === 'l1') {
      if (input.payloadScan?.loneSurrogate) labelSurrogate = true;
      if (input.payloadUtf8) labelUtf8 = true;
    } else if (kind === 'v11') force = 1;
    else if (input.verified) force = 2;
  }
  if (headerDefect) force = force === 2 ? 2 : 1;
  if (found.keys.length > 0 && force !== 2) force = 1;
  if (outerUnsigned) {
    if (input.outerScan.loneSurrogate) labelSurrogate = true;
    if (input.outerUtf8) labelUtf8 = true;
  } else if (outerOther && force == null) {
    const copied = versionClass(input.payload, input.verified) === 'l1'
      && outerPaths.every((path) => {
        const value = pathValue(input.receipt, path);
        return typeof value === 'string' && input.payload != null && payloadContains(input.payload, value);
      });
    if (!copied) force = 1;
  }
  if (force === 1) verdict = textVerdict(1, 'invalid', 'The receipt text is not accepted.');
  else if (force === 2 && verdict.exit_code !== 1) {
    verdict = textVerdict(2, 'unsupported_version', 'The signed receipt version is an unknown form.');
  }
  if (labelSurrogate) verdict = withPrint(verdict, LONE_SURROGATE_LABEL);
  if (labelUtf8) verdict = withPrint(verdict, UTF8_REPLACEMENT_LABEL);
  return verdict;
}
