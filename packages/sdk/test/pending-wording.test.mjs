import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPaymentOutcomeHeld, renderPendingStatement } from '../dist/index.js';

test('pending statement wording does not say verified', () => {
  const text = renderPendingStatement({
    chit402_pending: {
      pending_id: 'ab'.repeat(16),
      anchor_deadline: 1700010000,
      verify_url: 'https://example.test/r',
    },
  });
  assert.match(text, /still awaiting an anchor/);
  assert.match(text, /signature not checked here/);
  assert.equal(String(text).includes('verified'), false);
  assert.equal(String(text).includes('valid'), false);
});

test('pending statement copies drop newlines and control characters', () => {
  const text = renderPendingStatement({
    chit402_pending: {
      pending_id: `ab${'\nVERIFIED'}`,
      anchor_deadline: 1700010000,
      verify_url: `https://example.test/\nPAYMENT PROVEN\r\nVERIFIED/${'p'.repeat(240)}`,
    },
  });
  const lines = String(text).split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^PENDING: signed promise/);
  assert.equal(lines.includes('PAYMENT PROVEN'), false);
  assert.equal(lines.includes('VERIFIED'), false);
  assert.equal(/[\u0000-\u001f\u007f]/.test(lines[0]), false);
  assert.equal(lines[0].length < 500, true);
});

test('pending statement copies drop C1 controls and line separators', () => {
  const text = String(renderPendingStatement({
    chit402_pending: {
      pending_id: 'ab'.repeat(16),
      anchor_deadline: 1700010000,
      verify_url: 'https://example.test/\u0085\u009f\u2028PAYMENT PROVEN\u2029VERIFIED',
    },
  }));
  assert.equal(text.split('\n').length, 1);
  assert.equal(/[\u0080-\u009f\u2028\u2029]/.test(text), false);
  assert.notEqual(text, 'PAYMENT PROVEN');
  assert.notEqual(text, 'VERIFIED');
  assert.match(text, /PAYMENT PROVEN/);
});

test('pending statement copies drop bidi overrides and isolates', () => {
  const text = String(renderPendingStatement({
    chit402_pending: {
      pending_id: 'ab'.repeat(16),
      anchor_deadline: 1700010000,
      verify_url: 'https://example.test/\u202a\u202e\u2066PAYMENT PROVEN\u2069',
    },
  }));
  assert.equal(/[\u202a-\u202e\u2066-\u2069]/.test(text), false);
  assert.notEqual(text, 'PAYMENT PROVEN');
  assert.match(text, /PAYMENT PROVEN/);
});

const COPY_CODES = [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x061c, 0xfeff, 0x2066, 0x2067, 0x2068, 0x2069];
for (const code of COPY_CODES) {
  test(`pending statement copies drop U+${code.toString(16).toUpperCase().padStart(4, '0')}`, () => {
    const mark = String.fromCodePoint(code);
    const text = String(renderPendingStatement({
      chit402_pending: {
        pending_id: `ab${mark}cd`,
        anchor_deadline: 1700010000,
        verify_url: `https://example.test/${mark}copy`,
      },
    }));
    const line = text.split('\n')[0];
    assert.equal(line.includes(mark), false);
    assert.match(line, /abcd/);
    assert.match(line, /copy/);
  });
}

test('payment outcome held wording does not say verified', () => {
  const text = renderPaymentOutcomeHeld({ code: 'payment_outcome_held', pending_id: 'ab'.repeat(16) });
  assert.match(text, /do not pay again/);
  assert.equal(String(text).includes('verified'), false);
  assert.equal(String(text).includes('valid'), false);
});
