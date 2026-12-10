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
  assert.equal(String(text).includes('verified'), false);
  assert.equal(String(text).includes('valid'), false);
});

test('payment outcome held wording does not say verified', () => {
  const text = renderPaymentOutcomeHeld({ code: 'payment_outcome_held', pending_id: 'ab'.repeat(16) });
  assert.match(text, /do not pay again/);
  assert.equal(String(text).includes('verified'), false);
  assert.equal(String(text).includes('valid'), false);
});
