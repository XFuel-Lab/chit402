#!/usr/bin/env python3
"""Check the RFC 8785 / RFC 7493 column of vectors.json. Python 3 stdlib only.

This is not a chit402-jcs-v1 checker, and it is not a claim that
chit402-jcs-v1 implements RFC 8785. It re-derives `expect` from `input_text`.

Rules applied, each from the cited text:
- Duplicate object names, compared after JSON unescaping, are a refusal
  (RFC 7493; RFC 8785 section 3.1).
- A lone UTF-16 surrogate is a refusal (RFC 8785 section 3.2.2, item 2).
- A non-finite number is a refusal (RFC 8785 section 3.2.2, item 3). JSON text
  such as 1e999 parses to Infinity.
- Every JSON number is an IEEE 754 binary64, the way JSON.parse behaves,
  then ECMA-262 Number::toString notation (RFC 8785 section 3.2.2, item 3):
  -0 is 0; exponent -6..20 is plain decimal; otherwise scientific.
- Strings use \\b \\t \\n \\f \\r for U+0008, U+0009, U+000A, U+000C, U+000D
  and lowercase \\u00xx for the other C0 controls. U+0022 and U+005C are
  escaped. Every other code point, including U+2028, U+2029, and solidus,
  is written as itself (RFC 8785 section 3.2.2, item 2).
- Object names sort by UTF-16 code unit, on the unescaped name
  (RFC 8785 section 3.2.3). No whitespace is emitted.
"""
import hashlib, json, math, pathlib, sys

ESC = {'"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t'}

def num(x):
    if math.isnan(x) or math.isinf(x):
        raise ValueError('non-finite')
    if x == 0:
        return '0'
    sign, x = ('-', -x) if x < 0 else ('', x)
    mant, _, exp = repr(x).partition('e')
    whole, _, frac = mant.partition('.')
    digits, point = whole + frac, len(whole) + (int(exp) if exp else 0)
    drop = len(digits) - len(digits.lstrip('0'))
    digits, point = (digits.lstrip('0') or '0'), point - drop
    digits = digits.rstrip('0') or '0'
    k, n = len(digits), point
    if k <= n <= 21:
        return sign + digits + '0' * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + '.' + digits[n:]
    if -6 < n <= 0:
        return sign + '0.' + '0' * (-n) + digits
    e = n - 1
    body = digits if k == 1 else digits[0] + '.' + digits[1:]
    return sign + body + 'e' + ('+' if e >= 0 else '-') + str(abs(e))

def jstr(s):
    out = ['"']
    for ch in s:
        o = ord(ch)
        if 0xD800 <= o <= 0xDFFF:
            raise ValueError('lone surrogate')
        out.append(ESC[ch] if ch in ESC else '\\u%04x' % o if o < 32 else ch)
    return ''.join(out) + '"'

def canon(v):
    if v is None:
        return 'null'
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, str):
        return jstr(v)
    if isinstance(v, float):
        return num(v)
    if isinstance(v, list):
        return '[' + ','.join(canon(x) for x in v) + ']'
    keys = sorted(v, key=lambda k: k.encode('utf-16-be'))
    return '{' + ','.join(jstr(k) + ':' + canon(v[k]) for k in keys) + '}'

class Dup(Exception):
    pass

def pairs(items):
    seen, obj = set(), {}
    for key, val in items:
        if key in seen:
            raise Dup()
        seen.add(key)
        obj[key] = val
    return obj

def rfc_expect(text):
    try:
        body = canon(json.loads(text, object_pairs_hook=pairs, parse_int=float)).encode('utf-8')
    except (Dup, ValueError, UnicodeError, json.JSONDecodeError):
        return {'kind': 'refuse'}
    return {'kind': 'canonical', 'canonical_text': body.decode('utf-8'), 'sha256': hashlib.sha256(body).hexdigest()}

def main():
    path = pathlib.Path(__file__).resolve().parent / 'vectors.json'
    vectors = json.loads(path.read_text(encoding='utf-8'))
    failed = []
    for vector in vectors:
        got, exp = rfc_expect(vector['input_text']), vector['expect']
        ok = got['kind'] == exp['kind'] and (
            got['kind'] == 'refuse' or (
                got['canonical_text'] == exp['canonical_text'] and got['sha256'] == exp['sha256']))
        print(('pass ' if ok else 'FAIL ') + vector['id'])
        if not ok:
            failed.append(vector['id'])
            print('  expected', json.dumps(exp, ensure_ascii=False))
            print('  got     ', json.dumps(got, ensure_ascii=False))
    print('pass %d fail %d' % (len(vectors) - len(failed), len(failed)))
    return 1 if failed else 0

if __name__ == '__main__':
    sys.exit(main())
