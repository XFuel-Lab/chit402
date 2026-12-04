/**
 * Already-served paid copies put a possession session on the outer receipt
 * after the issuer signed `session: null`. One exact path is labeled instead
 * of failed. Nothing else is. The label is not a signature check and does
 * not change the exit code.
 *
 * Post-quantum notes (`pq: not_checked`) are a separate advisory. This label
 * does not read or replace them, and it never turns exit 1 or 2 into 0.
 */

/** Allowlist of one exact top-level path. Not a prefix and not folded. */
export const SESSION_TOLERANCE_PATH = 'session';

export const SESSION_NOT_COVERED_LABEL = 'not covered by signature' as const;

export const SESSION_ADVISORY_LINE =
  'session: not covered by signature (unsigned possession field; ignored for this verdict)';

export interface NotCoveredBySignature {
  path: 'session';
  /** Kind only. Never the session value or a prefix of it. */
  outer_kind: string;
  signed: null;
  label: typeof SESSION_NOT_COVERED_LABEL;
}

const SESSION_HEX64 = /^[0-9a-f]{64}$/;

/** One leading U+FEFF. A second BOM, or a BOM after any other character, stays. */
export function stripOneLeadingBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Path compare. Exact bytes. A patch that folds case or NFKC is a mutant. */
export function canonicalTolerancePath(path: string): string {
  return path;
}

export function sessionPathMatches(path: string): boolean {
  return canonicalTolerancePath(path) === SESSION_TOLERANCE_PATH;
}

/** The signed claim must be JSON null. A missing key is not null. */
export function signedSessionIsNull(signed: unknown): boolean {
  return signed === null;
}

/**
 * Outer possession value. Objects and arrays are not hex.
 * A patch that returns true for them, or that accepts A-F, is a mutant.
 */
export function outerHex64(outer: unknown): boolean {
  if (Array.isArray(outer) || (outer !== null && typeof outer === 'object')) return false;
  return typeof outer === 'string' && SESSION_HEX64.test(outer);
}

export function sessionQualifies(path: string, signed: unknown, outer: unknown): boolean {
  if (!sessionPathMatches(path)) return false;
  if (!signedSessionIsNull(signed)) return false;
  if (!outerHex64(outer)) return false;
  return true;
}

/** JSON `outer_kind`. The value itself is not returned. */
export function outerKindLabel(outer: string): string {
  void outer;
  return 'hex64';
}

/**
 * Shown for a session path that did not qualify. Kinds only, so a 64-hex
 * possession value and any prefix of it stay out of mismatches and errors.
 */
export function sessionMismatchText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    if (value.length === 0) return 'string:empty';
    if (/^0x/i.test(value)) return 'string:prefixed';
    if (/^[0-9a-fA-F]+$/.test(value)) return `string:hex:${value.length}`;
    return 'string';
  }
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  return 'other';
}

export function sessionAdvisoryLine(): string {
  return SESSION_ADVISORY_LINE;
}

/**
 * Outer-only fields stay in `unsigned_fields`. They are not this tolerance.
 * Returning true would label every unsigned path.
 */
export function coverOuterOnlyField(_path: string): boolean {
  return false; // outer-only fields are not tolerated
}

/**
 * Exit stays the exit of the other checks. The label does not promote it.
 */
export function exitWithSessionLabel(exit: 0 | 1 | 2, labeled: boolean): 0 | 1 | 2 {
  void labeled;
  return exit;
}

export function stampSessionCoverage<T extends { exit_code: 0 | 1 | 2; not_covered_by_signature?: NotCoveredBySignature[] }>(
  verdict: T,
  covered: readonly NotCoveredBySignature[] | undefined,
): T {
  const rows = covered && covered.length > 0 ? covered.slice() : undefined;
  if (rows) verdict.not_covered_by_signature = rows;
  verdict.exit_code = exitWithSessionLabel(verdict.exit_code, !!rows);
  return verdict;
}

export function valueAtPath(root: unknown, path: string): unknown {
  if (!path) return root;
  let cur: unknown = root;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    const rec = cur as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, part)) return undefined;
    cur = rec[part];
  }
  return cur;
}

const JSON_DEPTH_CAP = 64;

/**
 * Duplicate object keys. `JSON.parse` keeps the last, so two readers can
 * disagree. `top` is the root object only. `deep` is every object.
 * Null means the text could not be scanned (fail closed).
 */
export function duplicateKeyNames(text: string, scope: 'top' | 'deep'): string[] | null {
  try {
    return scanDuplicateKeys(text, scope);
  } catch {
    return null;
  }
}

function scanDuplicateKeys(text: string, scope: 'top' | 'deep'): string[] | null {
  let i = 0;
  let depth = 0;
  const found = new Set<string>();
  const n = text.length;

  function skip(): void {
    while (i < n) {
      const c = text[i];
      if (c !== ' ' && c !== '\n' && c !== '\r' && c !== '\t') return;
      i += 1;
    }
  }

  function parseString(): boolean {
    if (text[i] !== '"') return false;
    i += 1;
    while (i < n) {
      const c = text[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '"') {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  }

  function parseValue(): boolean {
    skip();
    const c = text[i];
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === '"') return parseString();
    if (c === '-' || (c >= '0' && c <= '9')) {
      i += 1;
      while (i < n && /[0-9eE+.\-]/.test(text[i])) i += 1;
      return true;
    }
    if (text.startsWith('true', i) || text.startsWith('null', i)) {
      i += 4;
      return true;
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return true;
    }
    return false;
  }

  function parseObject(): boolean {
    depth += 1;
    try {
      if (depth > JSON_DEPTH_CAP) return false;
      const record = scope === 'deep' || depth === 1;
      i += 1;
      const seen = new Set<string>();
      skip();
      if (text[i] === '}') {
        i += 1;
        return true;
      }
      while (i < n) {
        skip();
        const start = i;
        if (!parseString()) return false;
        let key: string;
        try {
          key = JSON.parse(text.slice(start, i)) as string;
        } catch {
          return false;
        }
        if (record && seen.has(key)) found.add(key);
        seen.add(key);
        skip();
        if (text[i] !== ':') return false;
        i += 1;
        if (!parseValue()) return false;
        skip();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === '}') {
          i += 1;
          return true;
        }
        return false;
      }
      return false;
    } finally {
      depth -= 1;
    }
  }

  function parseArray(): boolean {
    depth += 1;
    try {
      if (depth > JSON_DEPTH_CAP) return false;
      i += 1;
      skip();
      if (text[i] === ']') {
        i += 1;
        return true;
      }
      while (i < n) {
        if (!parseValue()) return false;
        skip();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === ']') {
          i += 1;
          return true;
        }
        return false;
      }
      return false;
    } finally {
      depth -= 1;
    }
  }

  if (!parseValue()) return null;
  skip();
  if (i !== n) return null;
  return [...found];
}

export interface DuplicateKeyScan {
  /** Compared keys that appear twice. Empty when the scan cannot finish. */
  keys: string[];
  /**
   * The text could not be scanned. The session label stays off and no
   * mismatch is added. The other checks are the ones the receipt already had.
   */
  unscannable: boolean;
}

/**
 * Duplicate `session`, or a duplicate of any compared key, blocks the
 * tolerance. A scan that cannot finish withholds the label and adds nothing.
 */
export function blockingDuplicateKeys(
  outerText: string | null,
  signedText: string | null,
  signedTopKeys: readonly string[],
): DuplicateKeyScan {
  return scanBlockingDuplicateKeys(outerText, signedText, signedTopKeys);
}

function withholdUnscannable(dups: string[] | null): boolean {
  if (dups == null) return true; // unscannable text withholds the label
  return false;
}

function scanBlockingDuplicateKeys(
  outerText: string | null,
  signedText: string | null,
  signedTopKeys: readonly string[],
): DuplicateKeyScan {
  const found = new Set<string>();
  let unscannable = false;
  if (signedText != null) {
    const dups = duplicateKeyNames(signedText, 'deep');
    if (withholdUnscannable(dups)) unscannable = true;
    else for (const key of dups ?? []) found.add(key);
  }
  if (outerText != null) {
    const dups = duplicateKeyNames(outerText, 'top');
    if (withholdUnscannable(dups)) unscannable = true;
    else {
      const compared = new Set<string>(signedTopKeys);
      compared.add(SESSION_TOLERANCE_PATH);
      for (const key of dups ?? []) if (compared.has(key)) found.add(key);
    }
  }
  if (unscannable) return { keys: [], unscannable: true };
  return { keys: [...found], unscannable: false };
}

export function jwsPayloadText(receipt: unknown): string | null {
  if (!receipt || typeof receipt !== 'object') return null;
  const sig = (receipt as { issuer_signature?: { jws?: unknown } }).issuer_signature;
  const jws = sig?.jws;
  if (typeof jws !== 'string') return null;
  const part = jws.split('.')[1];
  if (!part) return null;
  try {
    return Buffer.from(part, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

export function notCoveredEntry(outer: unknown): NotCoveredBySignature {
  const kind = typeof outer === 'string' ? outerKindLabel(outer) : 'hex64';
  return {
    path: 'session',
    outer_kind: kind,
    signed: null,
    label: SESSION_NOT_COVERED_LABEL,
  };
}
