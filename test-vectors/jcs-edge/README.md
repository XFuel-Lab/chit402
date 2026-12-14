# JSON canonicalization edge vectors

A small, self-contained set of edge cases for JSON canonicalization. An outside implementer can rerun the RFC 8785 / RFC 7493 column with the Python 3 standard library and nothing else.

`chit402-jcs-v1` is the canonicalizer in `packages/verify/src/jcs.ts`. The same rules are implemented by `jcsCanonicalize` in `services/gateway/src/offer-receipt.js`. It is not RFC 8785. Each vector records both results. `matches_rfc8785` is true only when the two results are the same canonical text, or both refuse. `matches_rfc8785` records whether the expected output matches RFC 8785 for that one vector and is not a claim that chit402-jcs-v1 conforms.

## vectors.json

An array of objects:

- `id` — stable name. The prefix is the group.
- `description` — what the case is for.
- `input_text` — raw JSON text, UTF-8, the exact bytes to parse.
- `expect` — the RFC 8785 result. Duplicate names are judged by RFC 7493 (I-JSON). `kind` is `refuse` or `canonical`. A canonical result includes `canonical_text` and `sha256`.
- `chit402_jcs_v1` — what our canonicalizer returns for `JSON.parse(input_text)`. Same fields, plus `matches_rfc8785` (`true` or `false`).

`sha256` is the hexadecimal SHA-256 of the UTF-8 bytes of `canonical_text`. It is omitted when that text is not well-formed Unicode. The only such row is `str-lone-surrogate`: chit402-jcs-v1 copies the unpaired surrogate into the output. A UTF-8 hash of that string is not well-defined without a replacement policy, and Node's UTF-8 replacement (U+FFFD) collides across different surrogates, so no digest is recorded.

The `num-` rows are bare JSON numbers. RFC 7493 requires an I-JSON text to be an object or an array at the top level. These rows are still recorded as canonical number tokens, because the case under test is the number notation. They are not refused for being bare numbers.

## Groups

### `dup-` (3) — duplicate member names

RFC 7493 forbids duplicate member names. The comparison is on the name after JSON unescaping, so `a` and `\u0061` are one name, and a nested object is checked as well as the top level. `expect.kind` is `refuse` for `dup-top`, `dup-nested`, and `dup-escape-u0061`.

chit402-jcs-v1 does not see the duplicate. `JSON.parse` keeps the last value, and the recorded result is the canonical form of that object. `matches_rfc8785` is false on all three.

### `num-` (15) — number notation

RFC 8785 section 3.2.2, item 3 serializes the IEEE 754 binary64 value with ECMA-262 `Number::toString` notation. Minus zero is `0`. Exponent 21 and above, and exponent -7 and below, are scientific; exponent -6 through 20 is plain decimal. Uppercase `E` and an explicit plus are normalized. `1e999` parses to Infinity and both sides refuse (`num-overflow-1e999`); the result is not the literal `null`.

Integers that are not exact binary64 values are the rounded double, not a refusal. `9007199254740993` (2^53+1) becomes `9007199254740992`. `1.0000000000000002` is kept. `1.0000000000000001` rounds to `1`. `295147905179352825856` (2^68, RFC 8785 Appendix B note (2)) is an exact binary64 whose shortest decimal is `295147905179352830000`.

All 15 `num-` rows have `matches_rfc8785: true`.

### `order-` (2) — key order by UTF-16 code units

RFC 8785 section 3.2.3 sorts object names as arrays of UTF-16 code units, on the unescaped name.

`order-nonbmp-vs-pua` places U+1F600 (code units D83D DE00) before U+E000 and U+FFFF. The scalar value U+1F600 is greater than U+E000; the UTF-16 order is the other way.

`order-9-vs-10` is the string names `"9"` and `"10"`. UTF-16 order is `"10"` then `"9"`, because U+0031 is less than U+0039. A serializer that emits canonical numeric indexes first, as `JSON.stringify` enumerates array indexes, writes `"9"` first.

Credit: zambodotdev, for the "9" / "10" vector.

Both rows match.

### `str-` (9) — string escaping

RFC 8785 section 3.2.2, item 2 writes U+0008, U+0009, U+000A, U+000C, and U+000D as `\b`, `\t`, `\n`, `\f`, and `\r`, and every other C0 control as lowercase `\u00xx`. Quotation mark and reverse solidus are escaped. Solidus, non-ASCII characters, U+2028, and U+2029 are written as themselves.

chit402-jcs-v1 writes every code unit U+0000 through U+001F as lowercase `\u00xx`, including the five short escapes. That is why `str-controls-short` and `str-rfc8785-3-2-2` (the worked example from RFC 8785 section 3.2.2, which contains a newline) differ. `str-controls-other`, `str-u2028`, `str-u2029`, `str-solidus`, `str-non-ascii`, and `str-quote-backslash` match.

`str-lone-surrogate` is a refusal under RFC 8785 section 3.2.2, item 2. chit402-jcs-v1 does not refuse: it emits the raw surrogate. `matches_rfc8785` is false. Current ECMAScript `JSON.stringify` re-escapes a lone surrogate as `\uXXXX` instead of stopping. That behavior is not the `expect` value.

## Run

From this directory:

```
python3 runner.py
```

`runner.py` uses the Python 3 standard library only. It reads `vectors.json` and checks `expect`. It prints one `pass` or `FAIL` line per id, then `pass N fail N`. It does not check `chit402_jcs_v1`.

The in-repo lock is `packages/verify/test/jcs-edge-vectors.test.mjs`. It loads this file, runs `jcsCanonicalize` from `packages/verify`, and asserts the recorded `chit402_jcs_v1` fields. That test locks our current behavior. It is not an RFC 8785 test.

`SHA256SUMS` covers `vectors.json`, `runner.py`, and `README.md`.
