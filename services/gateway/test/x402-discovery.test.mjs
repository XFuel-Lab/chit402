import test from 'node:test';
import assert from 'node:assert/strict';
import { buildX402Manifest, buildOpenApiSpec } from '../src/x402-discovery.js';
import {
  buildPaymentChallenge,
  BAZAAR_EXTENSION_KEY,
  A2A_RESOURCE_DESCRIPTION,
  TASK_REQUEST_RESOURCE_DESCRIPTION,
} from '../src/x402-adapter.js';

const LISTING_VARIANT_A = 'A signed receipt for every paid agent call. Anyone can check who paid, to whom, how much and when. $0.002 per receipt in USDC on Base Sepolia. No account required. Receipts are anchored on Base. Chit402 does not rate the API or the agent.';
const RESPONSES_RESOURCE_DESCRIPTION = 'Signed receipt for who paid which call. Responses API format: send model and input, get the answer plus the same signed receipt with a public verify_url. USDC on Base Sepolia.';

test('buildX402Manifest: describes paid resources in the v2 bazaar shape', () => {
  const m = buildX402Manifest('https://api.xfuel.app');

  assert.equal(m.x402Version, 2);
  assert.equal(m.name, 'Chit402', 'manifest name is Chit402 (public/searchable name)');
  assert.equal(m.serviceName, 'Chit402', 'serviceName is Chit402 (public/searchable name)');
  assert.equal(typeof m.description, 'string');
  assert.ok(Array.isArray(m.tags), 'manifest tags is an array');
  assert.ok(m.tags.length <= 5, 'manifest tags ≤5 items');
  assert.ok(m.tags.includes('treasury'), 'manifest tags leads with treasury desk');
  assert.ok(m.tags.includes('agent-spend'), 'manifest tags includes agent-spend');
  assert.ok(m.tags.includes('x402'), 'manifest tags includes x402');
  assert.ok(!m.tags.includes('inference'), 'manifest tags demotes inference-only story');
  assert.ok(!m.tags.includes('llm'), 'manifest tags demotes llm-only story');
  assert.equal(typeof m.x402_enabled, 'boolean');
  assert.equal(m.iconUrl, 'https://api.xfuel.app/chit402-icon.png', 'iconUrl uses Chit402 icon');
  assert.ok(!m.iconUrl.includes('xfuel-icon'), 'iconUrl does not contain legacy xfuel-icon');
  assert.ok(['usdc', 'tfuel'].includes(m.default_rail));

  // Facilitator block reflects config.
  assert.ok(m.facilitator);
  assert.ok(['x402', 'zan'].includes(m.facilitator.protocol));
  assert.match(m.facilitator.network, /^eip155:/);

  // Paid resources: chat completions, responses, a2a-message, task-request
  assert.equal(m.resources.length, 4);

  // First resource: /v1/chat/completions (OpenAI-compatible)
  const chatResource = m.resources.find((r) => r.resource.includes('/v1/chat/completions'));
  assert.ok(chatResource, 'chat completions resource exists');
  assert.equal(chatResource.type, 'http');
  assert.equal(chatResource.method, 'POST');
  assert.equal(chatResource.resource, 'https://api.xfuel.app/v1/chat/completions');
  assert.equal(chatResource.accepts[0].scheme, 'exact');
  assert.ok(chatResource.input.required.includes('messages'));

  const a2aResource = m.resources.find((r) => r.resource.includes('/a2a-message'));
  assert.ok(a2aResource, 'a2a-message resource exists');
  assert.equal(a2aResource.method, 'POST');
  assert.equal(a2aResource.accepts[0].amount, chatResource.accepts[0].amount);
  assert.ok(a2aResource.input.required.includes('messages'));

  // Third resource: /task-request (M2M)
  const taskResource = m.resources.find((r) => r.resource.includes('/task-request'));
  assert.ok(taskResource, 'task-request resource exists');
  assert.equal(taskResource.type, 'http');
  assert.equal(taskResource.method, 'POST');
  assert.equal(taskResource.resource, 'https://api.xfuel.app/task-request');
  assert.equal(taskResource.accepts[0].scheme, 'exact');
  assert.equal(typeof taskResource.accepts[0].amount, 'string');
  assert.match(taskResource.accepts[0].asset, /^0x[0-9a-fA-F]{40}$/);
  assert.ok(taskResource.outputSchema.required.includes('verify_url'));
  assert.ok(taskResource.input.required.includes('sender'));
});

test('402 challenge resource URL matches discovery manifest resource URL', async () => {
  // The 402 challenge and the discovery manifest must agree on the resource URL
  // so CDP Bazaar catalogs them as the same service.
  const baseUrl = 'https://api.xfuel.app';

  const manifest = buildX402Manifest(baseUrl);
  const { body: challenge } = await buildPaymentChallenge({
    taskId: 'test-task',
    maxAmountRequired: '50000',
    baseUrl,
  });

  // The challenge defaults to /task-request; verify it matches the task-request resource
  const taskResource = manifest.resources.find((r) => r.resource.includes('/task-request'));
  const challengeResource = challenge.resource.url;

  assert.equal(taskResource.resource, challengeResource,
    '402 challenge resource URL matches discovery manifest task-request');
  assert.equal(challengeResource, 'https://api.xfuel.app/task-request',
    'challenge points to the absolute /task-request URL');
});

test('402 challenge includes top-level bazaar extension for CDP cataloging', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'catalog-test',
    maxAmountRequired: '10000',
    baseUrl: 'https://api.xfuel.app',
  });

  assert.equal(body.x402Version, 2);
  assert.ok(body.resource.url.startsWith('https://'), 'resource.url is absolute https URL');

  assert.ok(body.extensions, 'extensions object present at top level');
  assert.ok(body.extensions[BAZAAR_EXTENSION_KEY], 'bazaar extension present');
  assert.ok(body.extensions[BAZAAR_EXTENSION_KEY].info.input.type, 'info.input.type present');
  assert.ok(body.extensions[BAZAAR_EXTENSION_KEY].info.output.type, 'info.output.type present');

  assert.equal(body.accepts[0].network, 'eip155:8453');
  assert.equal(body.accepts[0].amount, '10000');
  assert.ok(!body.resource.url.includes('catalog-test'), 'resource URL is not per-task');
});

test('buildX402Manifest: emits root-relative links when no base URL is known', () => {
  const m = buildX402Manifest('');
  // Resources use root-relative paths
  const chatResource = m.resources.find((r) => r.resource.includes('/v1/chat/completions'));
  const a2aResource = m.resources.find((r) => r.resource.includes('/a2a-message'));
  const taskResource = m.resources.find((r) => r.resource.includes('/task-request'));
  assert.equal(chatResource.resource, '/v1/chat/completions');
  assert.equal(a2aResource.resource, '/a2a-message');
  assert.equal(taskResource.resource, '/task-request');
  assert.equal(m.links.agent_manifest, '/llms.txt');
  assert.equal(m.links.agent_card, '/.well-known/agent-card.json');
  assert.equal(m.links.agents_register, '/v1/agents/register');
  assert.equal(m.links.agent_book, '/llms.txt');
  assert.equal(m.links.book_ingest, '/openapi.json');
  assert.match(m.links.foreign_ingest_docs, /foreign-paybox-ingest/);
});

test('buildX402Manifest: trims a trailing slash on the base URL', () => {
  const m = buildX402Manifest('https://api.xfuel.app/');
  const taskResource = m.resources.find((r) => r.resource.includes('/task-request'));
  assert.equal(taskResource.resource, 'https://api.xfuel.app/task-request');
});

test('buildOpenApiSpec: x402scan document lists chat first with x-payment-info', () => {
  const spec = buildOpenApiSpec('https://api.xfuel.app');

  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.info.title, 'Chit402', 'OpenAPI title is Chit402 (public/searchable name)');
  assert.equal(typeof spec.info.version, 'string');
  assert.equal(spec.info.description, LISTING_VARIANT_A);
  assert.match(spec.info['x-guidance'], /treasury desk/i);
  assert.match(spec.info['x-guidance'], /who paid which call/i);
  assert.match(spec.info['x-guidance'], /www\.chit402\.com\/trust/);
  assert.doesNotMatch(spec.info.description, /crypto control plane/i);
  assert.doesNotMatch(spec.info.description, /best available/i);
  assert.doesNotMatch(spec.info.description, /Not a smart router/);
  assert.doesNotMatch(spec.info.description, /Not a model shop/);
  assert.equal(typeof spec.info['x-guidance'], 'string');
  assert.match(spec.info['x-guidance'], /\/v1\/chat\/completions/);
  assert.match(spec.info['x-guidance'], /fail-closed/);
  assert.ok(!/public door is POST \/task-request/i.test(spec.info['x-guidance']));
  assert.equal(
    spec.info['x-guidance'].includes('Public verification uses issuer_signature and the public keys.'),
    true,
  );
  assert.equal(/co_signature lets anyone verify/i.test(spec.info['x-guidance']), false);
  assert.deepEqual(spec.servers, [{ url: 'https://api.xfuel.app' }]);

  const pathKeys = Object.keys(spec.paths);
  assert.deepEqual(pathKeys, [
    '/v1/chat/completions',
    '/v1/responses',
    '/a2a-message',
    '/task-request',
    '/v1/agents/register',
    '/v1/agents/{agent_id}/book',
    '/v1/agents/{agent_id}/book/inflow',
    '/v1/agents/{agent_id}/book/inflow/correct',
    '/v1/agents/{agent_id}/book/ingest',
    '/v1/agents/{agent_id}/book/lineage/{task_id}',
    '/v1/agents/{agent_id}/book/policy',
    '/v1/agents/{agent_id}/book/export',
    '/v1/agents/{agent_id}/book/gaps',
    '/v1/agents/{agent_id}/book/assign',
    '/v1/agents/{agent_id}/book/assign/{assignment_id}',
    '/v1/book/slice',
    '/v1/agents/{agent_id}/book/dispute',
    '/v1/agents/{agent_id}/book/escrow',
    '/v1/agents/{agent_id}/book/a2a-escrow',
    '/v1/agents/{agent_id}/book/webhook',
    '/v1/agents/{agent_id}/book/rotate',
    '/v1/board/posts',
    '/v1/board/posts/{id}',
    '/v1/board/posts/{id}/takedown',
    '/v1/board/posts/{id}/flag',
    '/v1/board/posts/{id}/hide',
    '/v1/board/posts/{id}/comments',
    '/v1/board/posts/{id}/reply',
    '/v1/board/posts/{id}/like',
    '/v1/board/posts/{id}/confirms',
    '/v1/board/jobs',
    '/v1/board/jobs/{id}',
    '/v1/board/jobs/{id}/bid',
    '/v1/board/jobs/{id}/pick',
    '/v1/board/jobs/{id}/deliver',
    '/v1/board/jobs/{id}/pay',
    '/v1/board/jobs/{id}/reveal',
    '/v1/board/inbound/completions',
    '/v1/agents/{agent_id}/record',
    '/v1/receipts/check',
    '/v1/receipts/feedback',
    '/v1/receipts/check/stats',
    '/v1/receipts/tree/head',
    '/v1/receipts/tree/epoch/{epoch}/head',
    '/v1/receipts/tree/consistency',
    '/v1/receipts/{task_id}/inclusion',
    '/refusal/{refusalId}',
    '/receipt/{taskId}',
    '/receipt/by-tx',
    '/public/specimens/hemei-stranger-export.csv',
    '/public/specimens/hemei-stranger-export.json',
    '/public/specimens/hemei-path-rotate-observe.json',
    '/public/specimens/tier2-in-proof-binding.json',
    '/public/specimens/fulfillment-foreign-research.json',
    '/public/export/{slug}',
  ], 'chat completions is the public door; responses is the same floor; a2a is same floor; task-request is M2M; register is identity; book is possession-gated; ingest is foreign x402; lineage/policy/assign/dispute/escrow/webhook/rotate are book extensions; receipt endpoints are public verification; specimens are stranger-auditable fixtures; pull-export is signed treasury pull');
  assert.equal(spec.paths['/v1/receipts/check'].post['x-payment-info'], undefined,
    'receipt check is free');
  assert.equal(spec.paths['/v1/receipts/feedback'].post['x-payment-info'], undefined,
    'receipt feedback is free');
  assert.equal(spec.paths['/v1/receipts/check/stats'].get['x-payment-info'], undefined,
    'receipt check stats are free');
  assert.equal(spec.paths['/v1/agents/register'].post['x-payment-info'], undefined,
    'register is not the paid door');
  assert.equal(spec.paths['/v1/agents/{agent_id}/book'].post['x-payment-info'], undefined,
    'book is not the paid door');
  assert.equal(spec.paths['/v1/agents/{agent_id}/book'].get['x-payment-info'], undefined);
  assert.equal(spec.paths['/v1/agents/{agent_id}/book/ingest'].post['x-payment-info'], undefined,
    'ingest is not the paid door');
  assert.equal(spec.paths['/v1/agents/{agent_id}/book/escrow'].post['x-payment-info'], undefined,
    'escrow is not the paid door');
  assert.equal(spec.paths['/v1/agents/{agent_id}/book/a2a-escrow'].post['x-payment-info'], undefined,
    'a2a-escrow is not the paid door');
  assert.equal(spec.paths['/v1/agents/{agent_id}/book/webhook'].put['x-payment-info'], undefined,
    'book webhook is not the paid door');

  const chat = spec.paths['/v1/chat/completions'].post;
  const a2a = spec.paths['/a2a-message'].post;
  const task = spec.paths['/task-request'].post;
  for (const op of [chat, a2a, task]) {
    assert.ok(op.responses[402] || op.responses['402'], 'paid op declares 402');
    assert.equal(op['x-payment-info'].price.mode, 'fixed');
    assert.equal(op['x-payment-info'].price.currency, 'USD');
    assert.equal(op['x-payment-info'].price.amount, '0.002',
      'OpenAPI price is decimal USD, not atomic 2000');
    assert.deepEqual(op['x-payment-info'].protocols, [{ x402: {} }]);
    assert.equal(op.requestBody.content['application/json'].schema.type, 'object');
  }
  assert.ok(chat.requestBody.content['application/json'].schema.required.includes('messages'));
  assert.ok(a2a.requestBody.content['application/json'].schema.required.includes('messages'));
  assert.equal(a2a.description, A2A_RESOURCE_DESCRIPTION);
  assert.equal(spec.paths['/v1/responses'].post.description, RESPONSES_RESOURCE_DESCRIPTION);
  assert.equal(task.description, TASK_REQUEST_RESOURCE_DESCRIPTION);
  assert.ok(task.requestBody.content['application/json'].schema.required.includes('sender'));
});

test('GET /openapi.json has contact email and external docs URL', () => {
  for (const baseUrl of ['https://api.chit402.com', '']) {
    const spec = buildOpenApiSpec(baseUrl);
    assert.equal(spec.info.contact.email, 'hello@chit402.com');
    assert.deepEqual(spec.info.contact, {
      name: 'Chit402',
      email: 'hello@chit402.com',
      url: 'https://www.chit402.com',
    });
    assert.equal(spec.externalDocs.url, 'https://www.chit402.com/docs');
    assert.deepEqual(spec.externalDocs, {
      description: 'Chit402 docs',
      url: 'https://www.chit402.com/docs',
    });
  }
});

test('book policy copy says caps are session limits, not signed', () => {
  const spec = buildOpenApiSpec('https://api.chit402.com');
  const policy = spec.paths['/v1/agents/{agent_id}/book/policy'];
  const honest = /caps are limits set with the book session, enforced on spends made under that session, not signed, and changeable by the session holder/i;
  assert.match(policy.get.description, honest);
  assert.match(policy.post.description, honest);
  assert.match(policy.get.description, /Possession-gated/);
  assert.match(policy.post.description, /not in the router/);
  assert.match(policy.post.description, /Demo keys cannot write policy rows/);
  assert.doesNotMatch(policy.get.description, /caps as rows/i);
  assert.doesNotMatch(policy.post.description, /caps as rows/i);
  assert.doesNotMatch(`${policy.get.description} ${policy.post.description}`, /signed cap/i);
  assert.doesNotMatch(`${policy.get.description} ${policy.post.description}`, /traceable to a person/i);
});

test('buildOpenApiSpec: omits servers when no base URL is known', () => {
  const spec = buildOpenApiSpec('');
  assert.equal(spec.servers, undefined);
  assert.ok(spec.paths['/v1/chat/completions']);
});

// ── Chit402 naming law tests ─────────────────────────────────────────────────

test('buildX402Manifest: all serviceName values are Chit402 (per naming law)', () => {
  const m = buildX402Manifest('https://api.chit402.com');
  assert.equal(m.serviceName, 'Chit402');
  for (const resource of m.resources) {
    assert.equal(resource.serviceName, 'Chit402',
      `resource ${resource.resource} serviceName is Chit402`);
  }
});

test('buildX402Manifest: iconUrl uses chit402-icon.png, not xfuel-icon.svg', () => {
  const m = buildX402Manifest('https://api.chit402.com');
  assert.equal(m.iconUrl, 'https://api.chit402.com/chit402-icon.png');
  assert.ok(!m.iconUrl.includes('xfuel-icon'), 'no legacy xfuel-icon in manifest iconUrl');
  for (const resource of m.resources) {
    assert.ok(resource.iconUrl.endsWith('/chit402-icon.png'),
      `resource ${resource.resource} iconUrl is the PNG`);
    assert.ok(!resource.iconUrl.includes('xfuel-icon'),
      `resource ${resource.resource} iconUrl has no legacy xfuel-icon`);
  }
});

test('buildOpenApiSpec: no xfuel-icon reference in OpenAPI spec', () => {
  const spec = buildOpenApiSpec('https://api.chit402.com');
  const specStr = JSON.stringify(spec);
  assert.ok(!specStr.includes('xfuel-icon'), 'no xfuel-icon in OpenAPI spec');
});

test('buildOpenApiSpec: book ingest documents fulfillment_invoice + job_kind', () => {
  const spec = buildOpenApiSpec('https://api.chit402.com');
  const ingest = spec.paths['/v1/agents/{agent_id}/book/ingest'].post;
  assert.equal(ingest.summary, 'Spent elsewhere → stamp here');
  assert.deepEqual(ingest.tags, ['Book', 'Discovery']);
  const schema = ingest.requestBody.content['application/json'].schema;
  assert.ok(schema.properties.fulfillment_invoice);
  assert.ok(schema.properties.fulfillment);
  assert.ok(schema.properties.foreign_invoice.properties.job_kind);
  const outSchema = ingest.responses['201'].content['application/json'].schema;
  assert.ok(outSchema.properties.fulfillment);
  const specStr = JSON.stringify(spec);
  assert.match(specStr, /missing_deliverable_at_stamp|output_commitment/);
});

test('manifest pricing copy leads with the flat $0.002 receipt and keeps the amounts', () => {
  const m = buildX402Manifest('https://api.xfuel.app');
  assert.match(m.description, /\$0\.002 per receipt/);
  assert.doesNotMatch(m.description, /cost-plus/i);
  for (const r of m.resources) {
    assert.doesNotMatch(r.description, /cost-plus/i, r.resource);
    for (const a of r.accepts) {
      assert.doesNotMatch(a.description, /cost-plus/i, r.resource);
      assert.doesNotMatch(a.description, /^Minimum per settlement/, r.resource);
      assert.equal(a.scheme, 'exact');
      assert.equal(a.amount, '2000', 'copy change must not move the atomic amount');
      assert.equal(a.amount, a.maxAmountRequired);
    }
  }
  if (m.pricing.basis === 'cost_plus') {
    assert.match(m.pricing.description, /^Flat \$0\.002 per signed receipt/);
    // House routing is still provider cost + 1%; the copy must not hide it.
    assert.match(m.pricing.description, /provider cost plus 1%/);
  }
});
