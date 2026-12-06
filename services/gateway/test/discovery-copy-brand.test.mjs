// Locked brand rule for discovery copy (x402 indexes such as Agent402 and the
// CDP Bazaar show these strings verbatim): lead with the signed spend receipt,
// never lead with OpenAI. "OpenAI-compatible wire" may appear later as a how.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LISTING_VARIANT_A, LISTING_VARIANT_B } from '../src/listing-copy.js';

const { buildX402Manifest, buildOpenApiSpec } = await import('../src/x402-discovery.js');

const LEAD = 'Signed spend receipts for agent x402 payments — who paid which call, verifiable by a third party.';
const PAID_LEAD = /^Signed spend receipt \/ x402 payment receipt/;
const firstSentence = (s) => String(s).split(/(?<=\.)\s/)[0];

test('manifest: service description is listing Variant A', () => {
  const m = buildX402Manifest('https://api.example.test');
  assert.equal(m.description, LISTING_VARIANT_A);
});

test('manifest: chat resource is Variant B; other paid resources keep the receipt lead', () => {
  const m = buildX402Manifest('https://api.example.test');
  assert.ok(m.resources.length >= 4);
  for (const r of m.resources) {
    assert.doesNotMatch(firstSentence(r.description), /openai/i, r.resource);
    if (r.resource.endsWith('/v1/chat/completions')) {
      assert.equal(r.description, LISTING_VARIANT_B, r.resource);
      continue;
    }
    assert.match(r.description, PAID_LEAD, r.resource);
  }
});

test('openapi: info.description is Variant A; x-guidance and paid ops keep the receipt lead', () => {
  const spec = buildOpenApiSpec('https://api.example.test');
  assert.equal(spec.info.description, LISTING_VARIANT_A);
  assert.ok(spec.info['x-guidance'].startsWith(LEAD));
  let paid = 0;
  for (const ops of Object.values(spec.paths)) {
    for (const op of Object.values(ops)) {
      if (!op || typeof op !== 'object' || !op['x-payment-info']) continue;
      paid++;
      assert.match(op.summary, PAID_LEAD, op.operationId);
      assert.match(op.description, PAID_LEAD, op.operationId);
      assert.doesNotMatch(op.summary, /openai/i, op.operationId);
      assert.doesNotMatch(firstSentence(op.description), /openai/i, op.operationId);
      assert.equal(op['x-payment-info'].price.amount, '0.002', op.operationId);
    }
  }
  assert.ok(paid >= 4, `paid ops: ${paid}`);
});
