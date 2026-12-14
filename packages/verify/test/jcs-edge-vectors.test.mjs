/**
 * Regression lock for chit402-jcs-v1 against test-vectors/jcs-edge/vectors.json.
 * Asserts the recorded chit402_jcs_v1 column. Does not assert RFC 8785.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { jcsCanonicalize } = await import('../dist/jcs.js');

const vectors = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../test-vectors/jcs-edge/vectors.json', import.meta.url)),
  'utf8',
));

function wellFormed(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

test('chit402-jcs-v1 matches the recorded column of test-vectors/jcs-edge', () => {
  assert.equal(Array.isArray(vectors), true);
  assert.equal(vectors.length > 0, true);
  const seen = new Set();
  for (const vector of vectors) {
    assert.equal(seen.has(vector.id), false, vector.id);
    seen.add(vector.id);
    const value = JSON.parse(vector.input_text);
    const recorded = vector.chit402_jcs_v1;
    let got;
    try {
      const canonicalText = jcsCanonicalize(value);
      got = { kind: 'canonical', canonical_text: canonicalText };
      if (wellFormed(canonicalText)) {
        got.sha256 = crypto.createHash('sha256').update(canonicalText, 'utf8').digest('hex');
      }
    } catch {
      got = { kind: 'refuse' };
    }
    assert.equal(got.kind, recorded.kind, vector.id);
    if (recorded.kind === 'canonical') {
      assert.equal(got.canonical_text, recorded.canonical_text, vector.id);
      if (wellFormed(recorded.canonical_text)) {
        assert.equal(typeof recorded.sha256, 'string', vector.id);
        assert.equal(got.sha256, recorded.sha256, vector.id);
      } else {
        assert.equal(Object.hasOwn(recorded, 'sha256'), false, vector.id);
      }
    } else {
      assert.equal(Object.hasOwn(recorded, 'canonical_text'), false, vector.id);
      assert.equal(Object.hasOwn(recorded, 'sha256'), false, vector.id);
    }
    const same = vector.expect.kind === recorded.kind
      && (vector.expect.kind === 'refuse' || vector.expect.canonical_text === recorded.canonical_text);
    assert.equal(recorded.matches_rfc8785, same, vector.id);
  }
});
