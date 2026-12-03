/**
 * Duplicate keys in raw JSON. `JSON.parse` keeps the last value, so two
 * verifiers can disagree. A library caller that passes an already-parsed
 * object has already lost the earlier values; this scan only runs when the
 * verifier still has the text (file, stdin, or a JSON string).
 *
 * Nesting deeper than the cap is refused. A v13 body is at most a few
 * objects deep. A throw, including a stack overflow, is the same refusal.
 */
const JSON_DEPTH_CAP = 64;

export function jsonHasDuplicateKeys(text: string): boolean {
  try {
    return scanJsonKeys(text);
  } catch {
    return true;
  }
}

function scanJsonKeys(text: string): boolean {
  let i = 0;
  let duplicate = false;
  let depth = 0;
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
        const start = i;
        if (!parseString()) return false;
        let key: string;
        try {
          key = JSON.parse(text.slice(start, i)) as string;
        } catch {
          return false;
        }
        if (seen.has(key)) duplicate = true;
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

  if (!parseValue()) return true;
  skip();
  if (i !== n) return true;
  return duplicate;
}
