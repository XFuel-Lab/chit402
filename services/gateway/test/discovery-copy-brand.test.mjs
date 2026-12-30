// Discovery copy for x402 indexes: outcome first, no em dash, no cap wording.
// Chat completions may name the OpenAI-compatible wire. Other paid routes
// still lead with the signed receipt. Chain names follow enabled networks.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_NETWORK = 'base';
process.env.X402_SOLANA_ENABLED = 'true';
process.env.X402_SOLANA_PAY_TO = 'SolanaATAaddress123456789012345678901234';
process.env.X402_SOLANA_NETWORK = 'solana';

const {
  A2A_RESOURCE_DESCRIPTION,
  TASK_REQUEST_RESOURCE_DESCRIPTION,
} = await import('../src/x402-adapter.js');
const { buildX402Manifest, buildOpenApiSpec } = await import('../src/x402-discovery.js');

const LEAD = 'Signed receipts for agent x402 payments. Anyone can check who paid which call.';
const PAID_LEAD = /^Signed receipt for who paid which call/;
const EM = /[\u2014\u2013]/;
const PHRASE = 'USDC on Base or Solana';
const LISTING_VARIANT_A = 'A signed receipt for every paid agent call. Anyone can check who paid, to whom, how much and when. $0.002 per receipt in USDC on Base or Solana (multi-chain). No account required. Receipts are anchored on Base. Chit402 does not rate the API or the agent.';
const LISTING_VARIANT_B = 'OpenAI-compatible chat completions. Pay $0.002 per call in USDC on Base or Solana and get the answer plus a signed receipt with a public verify_url: who paid, to whom, how much and when. Chit402 does not rate the API or the agent.';
const ROUTE_COPY = {
  '/v1/responses': 'Signed receipt for who paid which call. Responses API format: send model and input, get the answer plus the same signed receipt with a public verify_url. USDC on Base or Solana.',
  '/a2a-message': A2A_RESOURCE_DESCRIPTION,
  '/task-request': TASK_REQUEST_RESOURCE_DESCRIPTION,
};

test('manifest: service description is listing Variant A', () => {
  const m = buildX402Manifest('https://api.example.test');
  assert.equal(m.description, LISTING_VARIANT_A);
  assert.equal(EM.test(m.description), false);
  assert.equal(m.description.includes("agent's cap"), false);
});

test('manifest: chat resource is Variant B; other paid resources keep the receipt lead', () => {
  const m = buildX402Manifest('https://api.example.test');
  assert.ok(m.resources.length >= 4);
  for (const r of m.resources) {
    if (r.resource.endsWith('/v1/chat/completions')) {
      assert.equal(r.description, LISTING_VARIANT_B, r.resource);
      assert.equal(r.description.includes(PHRASE), true, r.resource);
      continue;
    }
    const pathname = new URL(r.resource, 'http://listing.invalid').pathname;
    assert.equal(r.description, ROUTE_COPY[pathname], r.resource);
    assert.match(r.description, PAID_LEAD, r.resource);
    assert.equal(EM.test(r.description), false, r.resource);
  }
});

test('openapi: info.description is Variant A; paid ops name the enabled rails', () => {
  const spec = buildOpenApiSpec('https://api.example.test');
  assert.equal(spec.info.description, LISTING_VARIANT_A);
  assert.ok(spec.info['x-guidance'].startsWith(LEAD));
  let paid = 0;
  for (const ops of Object.values(spec.paths)) {
    for (const op of Object.values(ops)) {
      if (!op || typeof op !== 'object' || !op['x-payment-info']) continue;
      paid++;
      assert.equal(op.summary.includes(PHRASE), true, op.operationId);
      assert.equal(EM.test(op.summary), false, op.operationId);
      assert.equal(EM.test(op.description), false, op.operationId);
      assert.equal(op.summary.includes("agent's cap"), false, op.operationId);
      assert.equal(op.description.includes("agent's cap"), false, op.operationId);
      if (op.operationId === 'chatCompletions') {
        assert.equal(op.description, LISTING_VARIANT_B, op.operationId);
      } else {
        assert.match(op.description, PAID_LEAD, op.operationId);
      }
      assert.equal(op['x-payment-info'].price.amount, '0.002', op.operationId);
    }
  }
  assert.ok(paid >= 4, `paid ops: ${paid}`);
});
