/**
 * Payment headers are redacted on the log line. Dummy values only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Writable } from 'node:stream';
import pino from 'pino';
import { LOG_REDACT } from '../src/logger.js';

const DUMMY = 'dummy-payment-header-value';

function capture(fields) {
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const log = pino({ redact: LOG_REDACT }, stream);
  log.info(fields, 'paid');
  return lines.join('');
}

test('G10 logs redact x-payment and payment-signature', () => {
  const forms = [
    { req: { headers: { 'x-payment': DUMMY } } },
    { headers: { 'x-payment': DUMMY } },
    { res: { headers: { 'x-payment': DUMMY } } },
    { req: { headers: { 'payment-signature': DUMMY } } },
    { headers: { 'payment-signature': DUMMY } },
    { res: { headers: { 'payment-signature': DUMMY } } },
  ];
  for (const fields of forms) {
    const text = capture(fields);
    assert.equal(text.includes(DUMMY), false);
    assert.match(text, /Redacted/);
  }
  assert.equal(LOG_REDACT.paths.includes('payment-nonce'), false);
  assert.equal(LOG_REDACT.paths.includes('req.headers["payment-nonce"]'), false);
});
