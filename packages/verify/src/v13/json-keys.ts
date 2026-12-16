/**
 * Duplicate keys in raw JSON. `JSON.parse` keeps the last value, so two
 * verifiers can disagree. A library caller that passes an already-parsed
 * object has already lost the earlier values; this scan only runs when the
 * verifier still has the text (file, stdin, or a JSON string).
 *
 * Nesting deeper than the cap is refused. A v13 body is at most a few
 * objects deep. A throw, including a stack overflow, is the same refusal.
 *
 * Names are compared after unescaping. A lone surrogate in a key or a value
 * is reported on its own; it does not by itself make `jsonHasDuplicateKeys`
 * true.
 */
import { stripOneLeadingBom } from '../session-coverage.js';

const JSON_DEPTH_CAP = 64;

export interface JsonScan {
  duplicate: boolean;
  loneSurrogate: boolean;
  unscannable: boolean;
}

export const LONE_SURROGATE_LABEL = 'lone_surrogate_present';
export const UTF8_REPLACEMENT_LABEL = 'utf8_replacement_present';

/** A UTF-16 string with a high or low surrogate that is not part of a pair. */
export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function scanJson(text: string): JsonScan {
  const found: JsonScan = { duplicate: false, loneSurrogate: false, unscannable: false };
  try {
    if (!walk(text, found)) found.unscannable = true;
  } catch {
    found.unscannable = true;
  }
  return found;
}

/**
 * True when the text has a duplicate name, or cannot be scanned.
 * A lone surrogate alone stays false: this function's older callers
 * treated only duplicate names and unscannable text as a refusal.
 */
export function jsonHasDuplicateKeys(text: string): boolean {
  try {
    const scan = scanJson(text);
    return scan.duplicate || scan.unscannable;
  } catch {
    return true;
  }
}

/** True when the bytes are not valid UTF-8. A fatal decode, not a length compare. */
export function utf8WasReplaced(source: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(source);
    return false;
  } catch {
    return true;
  }
}

export interface PreparedText {
  text: string;
  scan: JsonScan;
  utf8Replaced: boolean;
}

/**
 * One leading BOM is stripped once. The scanner and `JSON.parse` both
 * receive `text`. The UTF-8 flag is computed on the decoded bytes before
 * that strip: a BOM is valid UTF-8 and does not set it.
 */
export function prepareExternalText(input: string | Buffer): PreparedText {
  const decoded = Buffer.isBuffer(input) ? input.toString('utf8') : input;
  const utf8Replaced = Buffer.isBuffer(input) ? utf8WasReplaced(input) : false;
  const text = stripOneLeadingBom(decoded);
  return { text, scan: scanJson(text), utf8Replaced };
}

/** v13, pending, and other strict documents: any defect is a refusal. */
export function strictTextRefuse(scan: JsonScan, utf8Replaced = false): boolean {
  return scan.duplicate || scan.loneSurrogate || scan.unscannable || utf8Replaced;
}

/**
 * Legacy outer text. A duplicate wins. A surrogate found before the walk
 * stopped is a defect, not an unscannable result. Depth or a throw with
 * nothing found is unscannable.
 */
export function legacyOuterFate(
  scan: JsonScan,
  utf8Replaced = false,
): 'duplicate' | 'defect' | 'unscannable' | 'ok' {
  if (scan.duplicate) return 'duplicate';
  if (scan.loneSurrogate || utf8Replaced) return 'defect';
  if (scan.unscannable) return 'unscannable';
  return 'ok';
}

/** Supplied history and refusal text. A defect is never a silent fallback. */
export function suppliedJsonRejected(input: string | Buffer): boolean {
  const prepared = prepareExternalText(input);
  return strictTextRefuse(prepared.scan, prepared.utf8Replaced);
}

function walk(text: string, found: JsonScan): boolean {
  let i = 0;
  let depth = 0;
  const n = text.length;

  function skip(): void {
    while (i < n) {
      const c = text[i];
      if (c !== ' ' && c !== '\n' && c !== '\r' && c !== '\t') return;
      i += 1;
    }
  }

  function takeString(): string | null {
    if (text[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const c = text[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '"') {
        i += 1;
        let value: string;
        try {
          value = JSON.parse(text.slice(start, i)) as string;
        } catch {
          return null;
        }
        if (hasLoneSurrogate(value)) found.loneSurrogate = true;
        return value;
      }
      i += 1;
    }
    return null;
  }

  function parseValue(): boolean {
    skip();
    const c = text[i];
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === '"') return takeString() != null;
    if (c === '-' || (c >= '0' && c <= '9')) {
      i += 1;
      while (i < n && /[0-9eE+.\-]/.test(text[i])) i += 1;
      return true;
    }
    if (text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return true;
    }
    if (text.startsWith('null', i)) {
      i += 4;
      return true;
    }
    return false;
  }

  function parseObject(): boolean {
    depth += 1;
    try {
      if (depth > JSON_DEPTH_CAP) return false;
      i += 1;
      const seen = new Set<string>();
      skip();
      if (text[i] === '}') {
        i += 1;
        return true;
      }
      while (i < n) {
        skip();
        const key = takeString();
        if (key == null) return false;
        if (seen.has(key)) found.duplicate = true;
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

  if (!parseValue()) return false;
  skip();
  return i === n;
}
