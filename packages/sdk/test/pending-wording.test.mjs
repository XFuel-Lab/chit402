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

test('payment outcome held wording does not say verified', () => {
  const text = renderPaymentOutcomeHeld({ code: 'payment_outcome_held', pending_id: 'ab'.repeat(16) });
  assert.match(text, /do not pay again/);
  assert.equal(String(text).includes('verified'), false);
  assert.equal(String(text).includes('valid'), false);
});
