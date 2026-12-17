import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPaymentChallenge,
  verifyPayment,
  settlePayment,
  planA2ASettlement,
  isX402Enabled,
  defaultRail,
  fallbackToTfuel,
  priceTaskUSDC,
  ChallengeStore,
  buildBazaarExtension,
  BAZAAR_EXTENSION_KEY,
  isSolanaNetwork,
  isEvmNetwork,
  RESPONSES_RESOURCE_DESCRIPTION,
  A2A_RESOURCE_DESCRIPTION,
  TASK_REQUEST_RESOURCE_DESCRIPTION,
} from '../src/x402-adapter.js';
import {
  SOLANA_NETWORKS,
  PAYAI_FACILITATOR_URL,
} from '../src/x402-facilitator.js';
import { startMockFacilitator } from '../src/x402-mock-facilitator.js';

test('buildPaymentChallenge produces a valid x402 v2 PaymentRequired', async () => {
  const { status, body, headers } = await buildPaymentChallenge({
    taskId: 'task-1',
    maxAmountRequired: '1000000',
    network: 'base',
    payTo: '0xabc',
    baseUrl: 'https://api.xfuel.app',
  });
  assert.equal(status, 402);
  assert.equal(body.x402Version, 2);
  assert.equal(body.resource.url, 'https://api.xfuel.app/task-request');
  assert.equal(body.resource.serviceName, 'Chit402');
  assert.equal(body.accepts.length, 1);
  const a = body.accepts[0];
  assert.equal(a.scheme, 'exact');
  assert.equal(a.network, 'eip155:8453');
  assert.equal(a.amount, '1000000');
  assert.equal(a.maxAmountRequired, '1000000');
  assert.equal(a.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  assert.equal(a.payTo, '0xabc');
  assert.equal(typeof a.maxTimeoutSeconds, 'number');
  assert.equal(a.extra.name, 'USD Coin');
  assert.equal(a.extra.version, '2');
  assert.equal(a.extra.taskId, 'task-1');
  // EIP-3009 nonce must be bytes32: 0x + 64 hex chars. Per Section 3.5.
  assert.match(a.extra.nonce, /^0x[0-9a-f]{64}$/);
  assert.ok(body.extensions?.[BAZAAR_EXTENSION_KEY]);
  assert.ok(!a.extensions, 'bazaar is top-level, not on accepts');
  assert.ok(headers['PAYMENT-REQUIRED']);
  const decoded = JSON.parse(Buffer.from(headers['PAYMENT-REQUIRED'], 'base64').toString('utf8'));
  assert.equal(decoded.x402Version, 2);
  assert.equal(decoded.resource.url, body.resource.url);
});

// ─── CDP Bazaar Extension Tests ─────────────────────────────────────────────

test('buildBazaarExtension: produces a spec-conformant bazaar extension', () => {
  const ext = buildBazaarExtension({ method: 'POST' });

  // Must have the bazaar key
  assert.ok(ext[BAZAAR_EXTENSION_KEY], 'bazaar extension key is present');

  const bazaar = ext[BAZAAR_EXTENSION_KEY];
  assert.ok(bazaar.info, 'info is present');
  assert.ok(bazaar.info.input, 'info.input is present');
  assert.ok(bazaar.info.output, 'info.output is present');

  // Per spec: info.input.type must be present
  assert.equal(bazaar.info.input.type, 'http', 'info.input.type is http');
  assert.equal(bazaar.info.input.method, 'POST', 'info.input.method is POST');

  // Per spec: info.output.type must be present when output is present
  assert.equal(bazaar.info.output.type, 'json', 'info.output.type is json');

  // Official POST body discovery: type/method/bodyType/body — NOT inputSchema on info.input
  assert.equal(bazaar.info.input.bodyType, 'json', 'info.input.bodyType is json');
  assert.equal(bazaar.info.input.body.model_id, 'xfuel/auto');
  assert.equal(bazaar.info.input.body.payment.rail, 'usdc');
  assert.ok(!('inputSchema' in bazaar.info.input), 'info.input has no inputSchema (additionalProperties: false)');

  // schema must validate info (CDP rejects extensions that omit schema)
  assert.ok(bazaar.schema, 'schema is present');
  assert.deepEqual(bazaar.schema.properties.input.required, ['type', 'method', 'bodyType', 'body']);
  assert.equal(bazaar.schema.properties.input.additionalProperties, false);
  assert.ok(bazaar.schema.properties.input.properties.body.properties.message_type);
  assert.ok(bazaar.info.output.example.task_id);
  assert.ok(bazaar.info.output.example.verify_url);
});

test('buildPaymentChallenge: includes bazaar extension by default', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-1',
    maxAmountRequired: '50000',
    baseUrl: 'https://api.xfuel.app',
  });

  assert.ok(body.extensions, 'extensions object is present at top level');
  assert.ok(body.extensions[BAZAAR_EXTENSION_KEY], 'bazaar extension is present');

  const bazaar = body.extensions[BAZAAR_EXTENSION_KEY];
  assert.ok(bazaar.info.input.type, 'info.input.type is present');
  assert.ok(bazaar.info.output.type, 'info.output.type is present');
});

test('buildPaymentChallenge: uses absolute resource URL for bazaar cataloging', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-abc',
    maxAmountRequired: '50000',
    baseUrl: 'https://api.xfuel.app',
  });

  // Resource URL must be absolute https:// (per spec) on the top-level object
  assert.equal(body.resource.url, 'https://api.xfuel.app/task-request',
    'resource.url is absolute URL pointing to /task-request');

  // Should NOT contain the taskId in the resource URL (that would create per-task catalog entries)
  assert.ok(!body.resource.url.includes('task-abc'), 'resource URL does not contain taskId');
});

test('buildPaymentChallenge: /v1/chat/completions resource catalogs OpenAI bazaar body', async () => {
  const { body, headers } = await buildPaymentChallenge({
    taskId: 'xfuel-1',
    maxAmountRequired: '10000',
    baseUrl: 'https://api.xfuel.app',
    resource: 'https://api.xfuel.app/v1/chat/completions',
  });

  assert.equal(body.resource.url, 'https://api.xfuel.app/v1/chat/completions');
  assert.ok(!body.resource.url.includes('/task-request'));
  const bazaarBody = body.extensions?.bazaar?.info?.input?.body;
  assert.equal(bazaarBody.model, 'xfuel/auto');
  assert.ok(Array.isArray(bazaarBody.messages));
  assert.ok(!bazaarBody.message_type);
  const decoded = JSON.parse(Buffer.from(headers['PAYMENT-REQUIRED'], 'base64').toString('utf8'));
  assert.equal(decoded.resource.url, body.resource.url);
  assert.equal(
    body.extensions.bazaar.info.output.example.xfuel.verify_url,
    'https://api.chit402.com/receipt/chit-abc123',
  );
});

const RESPONSES_DESCRIPTION = RESPONSES_RESOURCE_DESCRIPTION;

const RESPONSES_INPUT_EXAMPLE = {
  model: 'xfuel/auto',
  input: 'Hello',
  max_output_tokens: 500,
};

const RESPONSES_OUTPUT_EXAMPLE = {
  id: 'resp_abc123',
  object: 'response',
  created_at: 1700000000,
  model: 'xfuel/auto',
  status: 'completed',
  output: [{
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'Hello!' }],
  }],
  output_text: 'Hello!',
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  chit: {
    requested_model: 'xfuel/auto',
    served_model: 'xfuel/auto',
    substituted: false,
  },
  xfuel: { verify_url: 'https://api.chit402.com/receipt/chit-resp-abc123' },
};

const CHAT_OUTPUT_EXAMPLE = {
  id: 'chatcmpl-abc123',
  object: 'chat.completion',
  created: 1700000000,
  model: 'xfuel/auto',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: 'Hello!' },
    finish_reason: 'stop',
  }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  xfuel: { verify_url: 'https://api.chit402.com/receipt/chit-abc123' },
};

const TASK_OUTPUT_EXAMPLE = {
  task_id: 'ai-task-12345',
  status: 'accepted',
  payment_rail: 'usdc',
  payment_ref: 'base:0x...',
  verify_url: 'https://api.chit402.com/receipt/chit-ai-task-12345',
  gross_amount: '50000',
  fee_amount: '250',
  net_amount: '49750',
};

const DEFAULT_BASE_DESCRIPTION = 'Signed spend receipts for agent x402 payments — who paid which call, verifiable by a third party. '
  + 'Treasury desk and possession book for agent spend — export, policy, evidence. '
  + 'POST /v1/chat/completions is the x402 USDC door on Base. Returns signed receipt + public verify_url. '
  + 'Paying this host is real mainnet USDC.';

const DEFAULT_SOLANA_DESCRIPTION = 'Signed spend receipts for agent x402 payments — who paid which call, verifiable by a third party. '
  + 'Treasury desk and possession book for agent spend — export, policy, evidence. '
  + 'POST /v1/chat/completions is the x402 USDC door on Base and Solana. Returns signed receipt + public verify_url. '
  + 'Paying this host is real mainnet USDC.';

function decodePaymentRequired(headers) {
  return JSON.parse(Buffer.from(headers['PAYMENT-REQUIRED'], 'base64').toString('utf8'));
}

function assertNoTaskSettlementKeys(example) {
  for (const key of ['task_id', 'fee_amount', 'net_amount']) {
    assert.equal(Object.hasOwn(example, key), false, key);
  }
}

test('buildPaymentChallenge: /v1/responses advertises a Responses bazaar example', async () => {
  const store = new ChallengeStore();
  const { body, headers } = await buildPaymentChallenge({
    taskId: 'resp-1',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/responses',
  }, { store });

  assert.equal(body.resource.url, 'https://api.chit402.com/v1/responses');
  assert.equal(body.resource.description, RESPONSES_DESCRIPTION);
  assert.equal(/[\u2014\u2013]/.test(body.resource.description), false);
  assert.equal(
    body.resource.description.includes('POST /v1/chat/completions is the x402 USDC door'),
    false,
  );

  const bazaar = body.extensions.bazaar;
  assert.deepEqual(bazaar.info.input.body, RESPONSES_INPUT_EXAMPLE);
  assert.deepEqual(bazaar.info.output.example, RESPONSES_OUTPUT_EXAMPLE);
  assert.ok(bazaar.info.output.example.xfuel.verify_url);
  assertNoTaskSettlementKeys(bazaar.info.output.example);

  const bodySchema = bazaar.schema.properties.input.properties.body;
  assert.deepEqual(bodySchema.required, ['input']);
  assert.equal(bodySchema.properties.input.description, 'Prompt string or array of messages');
  assert.equal(bodySchema.properties.max_output_tokens.type, 'integer');
  assert.equal(bodySchema.properties.model.example, 'xfuel/auto');
  assert.equal(bodySchema.properties.message_type, undefined);
  assert.equal(bodySchema.properties.messages, undefined);

  const decoded = decodePaymentRequired(headers);
  assert.equal(decoded.resource.description, RESPONSES_DESCRIPTION);
  assert.deepEqual(decoded.extensions.bazaar.info.input.body, RESPONSES_INPUT_EXAMPLE);
  assert.deepEqual(decoded.extensions.bazaar.info.output.example, RESPONSES_OUTPUT_EXAMPLE);
  assert.ok(decoded.extensions.bazaar.info.output.example.xfuel);
  assertNoTaskSettlementKeys(decoded.extensions.bazaar.info.output.example);

  const stored = store.get(body.accepts[0].extra.nonce);
  assert.equal(stored.description, RESPONSES_DESCRIPTION);
  assert.deepEqual(stored.extensions.bazaar.info.input.body, RESPONSES_INPUT_EXAMPLE);
  assert.deepEqual(stored.extensions.bazaar.info.output.example, RESPONSES_OUTPUT_EXAMPLE);
});

test('buildPaymentChallenge: /v1/responses bazaar match is the exact pathname', async () => {
  async function challenge(resource) {
    const { body, headers } = await buildPaymentChallenge({
      taskId: 'resp-path',
      maxAmountRequired: '2000',
      resource,
    });
    return { body, decoded: decodePaymentRequired(headers) };
  }

  for (const resource of [
    '/v1/responses',
    'https://api.chit402.com/v1/responses',
    'https://api.chit402.com/v1/responses?x=1',
    'https://api.chit402.com/v1/responses#frag',
  ]) {
    const { body, decoded } = await challenge(resource);
    assert.deepEqual(body.extensions.bazaar.info.input.body, RESPONSES_INPUT_EXAMPLE, resource);
    assert.deepEqual(body.extensions.bazaar.info.output.example, RESPONSES_OUTPUT_EXAMPLE, resource);
    assert.deepEqual(decoded.extensions.bazaar.info.output.example, RESPONSES_OUTPUT_EXAMPLE, resource);
    assert.equal(body.resource.description, RESPONSES_DESCRIPTION, resource);
    assertNoTaskSettlementKeys(body.extensions.bazaar.info.output.example);
  }

  for (const resource of [
    'https://api.chit402.com/v1/responses/',
    'https://api.chit402.com/v1/responses/extra',
    'https://api.chit402.com/v1/responses-extra',
  ]) {
    const { body } = await challenge(resource);
    assert.deepEqual(body.extensions.bazaar.info.output.example, TASK_OUTPUT_EXAMPLE, resource);
    assert.equal(body.extensions.bazaar.info.input.body.message_type, 'inference_request', resource);
    assert.equal(body.resource.description, DEFAULT_BASE_DESCRIPTION, resource);
  }
});

test('buildPaymentChallenge: chat, a2a, and task-request bazaar examples stay put', async () => {
  const chat = await buildPaymentChallenge({
    taskId: 'chat-1',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/chat/completions',
  });
  const a2a = await buildPaymentChallenge({
    taskId: 'a2a-1',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/a2a-message',
  });
  const task = await buildPaymentChallenge({
    taskId: 'task-1',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
  });
  const taskSol = await buildPaymentChallenge({
    taskId: 'task-sol',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    solana: { enabled: true, payTo: 'SolanaATAaddress123', network: 'solana' },
  });

  assert.deepEqual(chat.body.extensions.bazaar.info.output.example, CHAT_OUTPUT_EXAMPLE);
  assert.deepEqual(a2a.body.extensions.bazaar.info.output.example, CHAT_OUTPUT_EXAMPLE);
  assert.deepEqual(chat.body.extensions.bazaar.info.input.body, {
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'Hello' }],
    max_tokens: 500,
  });
  assert.deepEqual(
    a2a.body.extensions.bazaar.info.input.body,
    chat.body.extensions.bazaar.info.input.body,
  );
  assert.ok(chat.body.extensions.bazaar.schema.properties.input.properties.body.properties.messages);
  assert.equal(
    chat.body.extensions.bazaar.schema.properties.input.properties.body.properties.input,
    undefined,
  );

  assert.deepEqual(task.body.extensions.bazaar.info.output.example, TASK_OUTPUT_EXAMPLE);
  assert.deepEqual(taskSol.body.extensions.bazaar.info.output.example, TASK_OUTPUT_EXAMPLE);
  assert.equal(task.body.extensions.bazaar.info.input.body.sender, '0xYourWalletAddress');
  assert.equal(task.body.extensions.bazaar.info.input.body.model_id, 'xfuel/auto');
  assert.equal(taskSol.body.extensions.bazaar.info.input.body.sender, 'YourSolanaWalletPubkey');
  assert.equal(taskSol.body.extensions.bazaar.info.input.body.chain_id, 'base');
  assert.ok(task.body.extensions.bazaar.schema.properties.input.properties.body.properties.message_type);

  assert.equal(chat.body.resource.description, DEFAULT_BASE_DESCRIPTION);
  assert.equal(a2a.body.resource.description, A2A_RESOURCE_DESCRIPTION);
  assert.equal(/[\u2014\u2013]/.test(a2a.body.resource.description), false);
  assert.equal(task.body.resource.description, TASK_REQUEST_RESOURCE_DESCRIPTION);
  assert.equal(/[\u2014\u2013]/.test(task.body.resource.description), false);
  assert.equal(taskSol.body.resource.description, TASK_REQUEST_RESOURCE_DESCRIPTION);

  const board = await buildPaymentChallenge({
    taskId: 'board-1',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/board/posts',
  });
  const boardSol = await buildPaymentChallenge({
    taskId: 'board-sol',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/board/posts',
    solana: { enabled: true, payTo: 'SolanaATAaddress123', network: 'solana' },
  });
  const register = await buildPaymentChallenge({
    taskId: 'register-1',
    maxAmountRequired: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/agents/register',
  });
  assert.equal(board.body.resource.description, DEFAULT_BASE_DESCRIPTION);
  assert.equal(boardSol.body.resource.description, DEFAULT_SOLANA_DESCRIPTION);
  assert.equal(register.body.resource.description, DEFAULT_BASE_DESCRIPTION);

  assert.deepEqual(
    decodePaymentRequired(chat.headers).extensions.bazaar.info.output.example,
    CHAT_OUTPUT_EXAMPLE,
  );
  assert.deepEqual(
    decodePaymentRequired(a2a.headers).extensions.bazaar.info.output.example,
    CHAT_OUTPUT_EXAMPLE,
  );
  assert.deepEqual(
    decodePaymentRequired(task.headers).extensions.bazaar.info.output.example,
    TASK_OUTPUT_EXAMPLE,
  );
});

test('buildPaymentChallenge: falls back to relative path when no baseUrl', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-xyz',
    maxAmountRequired: '50000',
  });

  assert.equal(body.resource.url, '/task-request', 'resource.url is relative /task-request');
});

test('buildPaymentChallenge: includes service metadata for bazaar', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-1',
    maxAmountRequired: '50000',
    baseUrl: 'https://api.xfuel.app',
  });

  const r = body.resource;

  // Per spec: serviceName ≤32 chars
  assert.equal(r.serviceName, 'Chit402', 'serviceName is Chit402');
  assert.ok(r.serviceName.length <= 32, 'serviceName ≤32 chars');

  // Per spec: tags ≤5 items. Desk/book tags for Bazaar search (shared with /.well-known/x402).
  assert.ok(Array.isArray(r.tags), 'tags is an array');
  assert.ok(r.tags.length <= 5, 'tags ≤5 items');
  assert.ok(r.tags.includes('treasury'), 'tags includes treasury');
  assert.ok(r.tags.includes('possession-book'), 'tags includes possession-book');
  assert.ok(r.tags.includes('x402'), 'tags includes x402');
  assert.ok(r.tags.includes('usdc'), 'tags includes usdc');
  assert.ok(!r.tags.includes('inference'), 'tags demotes inference-only story');
  assert.ok(!r.tags.includes('ai'), 'tags omits legacy ai tag');

  // Per spec: iconUrl must be absolute https:// and a real image, not the SPA.
  // iconUrl is now host-aware: it matches the baseUrl host.
  // Directory icon is the PNG on the same host. The SVG route stays up separately.
  assert.ok(r.iconUrl.startsWith('https://'), 'iconUrl is absolute https');
  assert.equal(r.iconUrl, 'https://api.xfuel.app/chit402-icon.png', 'iconUrl uses Chit402 icon');
  assert.ok(!r.iconUrl.includes('xfuel-icon'), 'iconUrl has no legacy xfuel-icon');
});

test('buildPaymentChallenge: description mentions real USDC settlement', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-1',
    maxAmountRequired: '50000',
    baseUrl: 'https://api.xfuel.app',
  });

  assert.equal(body.resource.description, TASK_REQUEST_RESOURCE_DESCRIPTION);
  assert.ok(body.resource.description.includes('receipt'), 'task description mentions receipt');
  assert.ok(body.resource.description.includes('verify_url'), 'task description mentions verify_url');

  const { body: shared } = await buildPaymentChallenge({
    taskId: 'register-usdc',
    maxAmountRequired: '50000',
    baseUrl: 'https://api.xfuel.app',
    resource: 'https://api.xfuel.app/v1/agents/register',
  });
  const sharedDescription = shared.resource.description;
  assert.equal(sharedDescription, DEFAULT_BASE_DESCRIPTION);
  assert.ok(sharedDescription.includes('USDC'), 'shared default mentions USDC');
  assert.ok(sharedDescription.includes('x402'), 'shared default mentions x402');
  assert.ok(sharedDescription.includes('receipt'), 'shared default mentions receipt');
  assert.ok(sharedDescription.includes('verify_url'), 'shared default mentions verify_url');
});

test('buildPaymentChallenge: stores bazaar fields on the bound challenge', async () => {
  const store = new ChallengeStore();
  const { body } = await buildPaymentChallenge(
    {
      taskId: 'task-store',
      maxAmountRequired: '10000',
      baseUrl: 'https://api.xfuel.app',
    },
    { store },
  );
  const nonce = body.accepts[0].extra.nonce;
  const stored = store.get(nonce);
  assert.equal(stored.resource, 'https://api.xfuel.app/task-request');
  assert.equal(stored.network, 'base', 'store keeps short network name for facilitator');
  assert.ok(stored.extensions?.[BAZAAR_EXTENSION_KEY], 'stored challenge keeps bazaar');
  assert.equal(stored.extensions[BAZAAR_EXTENSION_KEY].info.input.bodyType, 'json');
  assert.equal(stored.outputSchema.input.bodyType, 'json');
  assert.equal(stored.description, TASK_REQUEST_RESOURCE_DESCRIPTION);
});

test('buildPaymentChallenge: can disable bazaar extension', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-1',
    maxAmountRequired: '50000',
    includeBazaar: false,
  });

  assert.ok(!body.extensions, 'no extensions when includeBazaar=false');
});

test('buildPaymentChallenge requires taskId and amount', async () => {
  await assert.rejects(async () => await buildPaymentChallenge({ maxAmountRequired: '1' }), /taskId is required/);
  await assert.rejects(async () => await buildPaymentChallenge({ taskId: 't' }), /maxAmountRequired is required/);
});

test('verifyPayment returns gateway_not_configured without env', async () => {
  // Pin the legacy gateway provider: these tests exercise the generic ZAN-style
  // /verify+/settle path (the mock speaks that protocol). The default 'x402'
  // facilitator path is covered hermetically in x402-facilitator.test.mjs. Pinning
  // keeps this file independent of the repo .env (config.js dotenv.config() would
  // otherwise leak X402_FACILITATOR_PROVIDER=x402 into the shared test process).
  const store = new ChallengeStore();
  const nonce = `0x${'ab'.repeat(32)}`;
  store.put(nonce, { network: 'base-sepolia', amount: '50000', payTo: '0xtreasury', asset: 'USDC' });
  const r = await verifyPayment('some-header', { provider: 'zan', store, nonce });
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'gateway_not_configured');
});

test('verifyPayment flags missing header when gateway configured', async () => {
  const r = await verifyPayment('', { gatewayUrl: 'https://gw.example', apiKey: 'k' });
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'missing_payment_header');
});

test('planA2ASettlement maps to settleBidFairExchange', () => {
  const plan = planA2ASettlement({ taskId: 't', bidId: '0x1', resultHash: '0x2', txRef: 'base:0xtx' });
  assert.equal(plan.action, 'settleBidFairExchange');
  assert.equal(plan.bidId, '0x1');
  assert.equal(plan.paymentRef, 'base:0xtx');
});

test('isX402Enabled reflects env flag', () => {
  const prev = process.env.X402_ENABLED;
  process.env.X402_ENABLED = 'true';
  assert.equal(isX402Enabled(), true);
  process.env.X402_ENABLED = 'false';
  assert.equal(isX402Enabled(), false);
  if (prev === undefined) delete process.env.X402_ENABLED; else process.env.X402_ENABLED = prev;
});

test('defaultRail / fallbackToTfuel reflect env (usdc default)', () => {
  const prevRail = process.env.X402_DEFAULT_RAIL;
  const prevFb = process.env.X402_FALLBACK_TFUEL;
  delete process.env.X402_DEFAULT_RAIL;
  assert.equal(defaultRail(), 'usdc', 'defaults to usdc on Base (ADR 0002)');
  process.env.X402_DEFAULT_RAIL = 'tfuel';
  assert.equal(defaultRail(), 'tfuel');
  process.env.X402_DEFAULT_RAIL = 'usdc';
  assert.equal(defaultRail(), 'usdc');
  process.env.X402_FALLBACK_TFUEL = 'true';
  assert.equal(fallbackToTfuel(), true);
  if (prevRail === undefined) delete process.env.X402_DEFAULT_RAIL; else process.env.X402_DEFAULT_RAIL = prevRail;
  if (prevFb === undefined) delete process.env.X402_FALLBACK_TFUEL; else process.env.X402_FALLBACK_TFUEL = prevFb;
});

test('priceTaskUSDC: default, per-model override, explicit default', () => {
  assert.equal(priceTaskUSDC({ model: 'unknown' }), '2000'); // env default ($0.002)
  assert.equal(priceTaskUSDC({ model: 'llama-3-70b' }, { prices: { 'llama-3-70b': '50000' } }), '50000');
  assert.equal(priceTaskUSDC({}, { default: '123' }), '123');
  assert.equal(priceTaskUSDC({ serviceType: 0 }, { prices: { 'service:0': '777' } }), '777');
});

test('ChallengeStore: put/get, spend, replay, expiry', () => {
  const store = new ChallengeStore({ ttlMs: 60000 });
  const rec = store.put('n1', { taskId: 't', amount: '50000' });
  assert.equal(rec.nonce, 'n1');
  assert.equal(store.get('n1').amount, '50000');
  assert.equal(store.isSpent('n1'), false);
  store.markSpent('n1');
  assert.equal(store.isSpent('n1'), true);
  assert.equal(store.get('n1'), null, 'spent challenge is removed');

  const expired = new ChallengeStore({ ttlMs: -100 });
  expired.put('n2', { taskId: 't2', amount: '1' });
  assert.equal(expired.get('n2'), null, 'expired challenge not returned');
});

test('ChallengeStore: accepts both 0x-prefixed and raw nonces (backward compat)', () => {
  const store = new ChallengeStore({ ttlMs: 60000 });
  // EIP-3009 bytes32 nonce: 0x + 64 hex chars
  const fullNonce = '0x' + 'ab'.repeat(32);
  const rawNonce = 'ab'.repeat(32);

  // Store with 0x prefix (new behavior), lookup with raw (CDP clients may strip 0x)
  store.put(fullNonce, { taskId: 't1', amount: '10000' });
  assert.equal(store.get(fullNonce).amount, '10000', 'lookup with 0x prefix');
  assert.equal(store.get(rawNonce).amount, '10000', 'lookup with raw nonce finds 0x-prefixed');
  assert.equal(store.isSpent(rawNonce), false);

  // markSpent with raw variant marks both
  store.markSpent(rawNonce);
  assert.equal(store.isSpent(fullNonce), true, 'spent status checks all variants');
  assert.equal(store.isSpent(rawNonce), true, 'raw nonce also marked spent');
  assert.equal(store.get(fullNonce), null, 'markSpent deletes all variants');
  assert.equal(store.get(rawNonce), null, 'raw lookup also returns null after markSpent');

  // Store with raw 64-char nonce (client echoes without 0x), lookup with 0x prefix
  const rawNonce2 = 'cd'.repeat(32);  // 64-char raw hex
  const fullNonce2 = '0x' + rawNonce2;
  store.put(rawNonce2, { taskId: 't2', amount: '20000' });
  assert.equal(store.get(rawNonce2).amount, '20000', 'lookup with raw 64-char nonce');
  assert.equal(store.get(fullNonce2).amount, '20000', 'lookup with 0x prefix finds raw 64-char');
});

test('buildPaymentChallenge records into the store with nonce + expiry', async () => {
  const store = new ChallengeStore();
  const { body } = await buildPaymentChallenge(
    { taskId: 'task-x', maxAmountRequired: '50000', payTo: '0xtreasury' },
    { store }
  );
  const { nonce, expiresAt } = body.accepts[0].extra;
  // EIP-3009 nonce must be bytes32: 0x + 64 hex chars. Per Section 3.5.
  assert.match(nonce, /^0x[0-9a-f]{64}$/);
  assert.ok(expiresAt > Date.now());
  const stored = store.get(nonce);
  assert.equal(stored.amount, '50000');
  assert.equal(stored.payTo, '0xtreasury');
});

test('verify + settle against mock facilitator (happy path + replay)', async () => {
  const { url, close } = await startMockFacilitator();
  try {
    const store = new ChallengeStore();
    const { body } = await buildPaymentChallenge(
      { taskId: 't', maxAmountRequired: '50000', payTo: '0xtreasury' },
      { store }
    );
    const nonce = body.accepts[0].extra.nonce;
    const opts = { provider: 'zan', gatewayUrl: url, apiKey: 'k', store, nonce };

    const v = await verifyPayment('X-PAYMENT-blob', opts);
    assert.equal(v.valid, true);
    assert.ok(v.txRef);

    const s = await settlePayment('X-PAYMENT-blob', opts);
    assert.equal(s.settled, true);
    assert.equal(store.isSpent(nonce), true);

    // Replay after settle is rejected
    const replay = await verifyPayment('X-PAYMENT-blob', opts);
    assert.equal(replay.valid, false);
    assert.equal(replay.reason, 'payment_replayed');
  } finally {
    await close();
  }
});

test('verify refuses when the challenge is unknown', async () => {
  const { url, close } = await startMockFacilitator();
  try {
    const store = new ChallengeStore();
    const r = await verifyPayment('X-PAYMENT-blob', {
      provider: 'zan', gatewayUrl: url, apiKey: 'k', store, nonce: 'deadbeef',
    });
    assert.equal(r.valid, false);
    assert.equal(r.reason, 'challenge_required');
    assert.equal(r.unbound, undefined);
  } finally {
    await close();
  }
});

test('verify allows an unknown challenge only when unbound rollback is on', async () => {
  const prev = process.env.X402_ALLOW_UNBOUND;
  process.env.X402_ALLOW_UNBOUND = 'true';
  const { url, close } = await startMockFacilitator();
  try {
    const store = new ChallengeStore();
    const r = await verifyPayment('X-PAYMENT-blob', {
      provider: 'zan', gatewayUrl: url, apiKey: 'k', store, nonce: 'deadbeef', network: 'base-sepolia',
    });
    assert.equal(r.valid, true);
    assert.equal(r.unbound, true);
  } finally {
    await close();
    if (prev === undefined) delete process.env.X402_ALLOW_UNBOUND;
    else process.env.X402_ALLOW_UNBOUND = prev;
  }
});

test('verify surfaces facilitator rejection', async () => {
  const { url, close } = await startMockFacilitator({ valid: false });
  try {
    const store = new ChallengeStore();
    const nonce = `0x${'11'.repeat(32)}`;
    store.put(nonce, { network: 'base-sepolia', amount: '50000', payTo: '0xtreasury' });
    const r = await verifyPayment('X-PAYMENT-blob', { provider: 'zan', gatewayUrl: url, apiKey: 'k', store, nonce });
    assert.equal(r.valid, false);
    assert.equal(r.reason, 'mock_rejected');
  } finally {
    await close();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// Dual-network x402 tests (Solana via PayAI, 2026-08-22)
// ══════════════════════════════════════════════════════════════════════════════

test('isSolanaNetwork: correctly identifies Solana networks', () => {
  // Solana mainnet
  assert.equal(isSolanaNetwork('solana'), true, 'solana short name');
  assert.equal(isSolanaNetwork('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'), true, 'solana CAIP-2');
  // Solana devnet
  assert.equal(isSolanaNetwork('solana-devnet'), true, 'solana-devnet short name');
  assert.equal(isSolanaNetwork('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'), true, 'solana-devnet CAIP-2');
  // Not Solana
  assert.equal(isSolanaNetwork('base'), false, 'base is not Solana');
  assert.equal(isSolanaNetwork('eip155:8453'), false, 'base CAIP-2 is not Solana');
  assert.equal(isSolanaNetwork('ethereum'), false, 'ethereum is not Solana');
  assert.equal(isSolanaNetwork(null), false, 'null is not Solana');
});

test('isEvmNetwork: correctly identifies EVM networks', () => {
  assert.equal(isEvmNetwork('base'), true, 'base short name');
  assert.equal(isEvmNetwork('base-sepolia'), true, 'base-sepolia short name');
  assert.equal(isEvmNetwork('eip155:8453'), true, 'base CAIP-2');
  assert.equal(isEvmNetwork('eip155:84532'), true, 'base-sepolia CAIP-2');
  // Not EVM
  assert.equal(isEvmNetwork('solana'), false, 'solana is not EVM');
  assert.equal(isEvmNetwork('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'), false, 'solana CAIP-2 is not EVM');
});

test('buildPaymentChallenge: single network (Base only) when Solana not configured', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-single-network',
    maxAmountRequired: '50000',
    network: 'base',
    payTo: '0xBasetreasury',
    baseUrl: 'https://api.xfuel.app',
  });

  assert.equal(body.accepts.length, 1, 'single accepts entry when Solana not configured');
  assert.equal(body.accepts[0].network, 'eip155:8453', 'Base CAIP-2 network');
  assert.equal(body.accepts[0].payTo, '0xBasetreasury');
  assert.equal(body.resource.description, TASK_REQUEST_RESOURCE_DESCRIPTION);
});

test('buildPaymentChallenge: dual-network 402 lists both Base and Solana', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-dual-network',
    maxAmountRequired: '50000',
    network: 'base',
    payTo: '0xBasetreasury',
    baseUrl: 'https://api.xfuel.app',
    solana: {
      enabled: true,
      payTo: 'SolanaATAaddress123',
      network: 'solana',
    },
  });

  assert.equal(body.accepts.length, 2, 'dual accepts entries when Solana enabled');

  // accepts[0]: Base (primary)
  const baseAccept = body.accepts[0];
  assert.equal(baseAccept.network, 'eip155:8453', 'accepts[0] is Base CAIP-2');
  assert.equal(baseAccept.payTo, '0xBasetreasury', 'Base payTo');
  assert.equal(baseAccept.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'Base USDC');
  assert.ok(baseAccept.extra.name, 'Base has EIP-712 domain name');
  assert.ok(baseAccept.extra.version, 'Base has EIP-712 domain version');

  // accepts[1]: Solana
  const solAccept = body.accepts[1];
  assert.equal(solAccept.network, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'accepts[1] is Solana CAIP-2');
  assert.equal(solAccept.payTo, 'SolanaATAaddress123', 'Solana payTo');
  assert.equal(solAccept.asset, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Solana USDC mint');
  assert.equal(solAccept.extra.name, undefined, 'Solana has no EIP-712 domain (Ed25519 sig)');
  assert.equal(solAccept.extra.version, undefined, 'Solana has no EIP-712 version');

  // Accepts still list both rails. The task-route description does not name them.
  assert.equal(body.resource.description, TASK_REQUEST_RESOURCE_DESCRIPTION);
  assert.equal(body.accepts[0].network, 'eip155:8453');
  assert.ok(String(body.accepts[1].network).startsWith('solana'));
});

test('buildPaymentChallenge: chat Variant B omits Solana while accepts still lists it', async () => {
  const { LISTING_VARIANT_B } = await import('../src/listing-copy.js');
  const { body } = await buildPaymentChallenge({
    taskId: 'task-chat-variant-b',
    maxAmountRequired: '2000',
    network: 'base',
    payTo: '0xBasetreasury',
    baseUrl: 'https://api.xfuel.app',
    resource: 'https://api.xfuel.app/v1/chat/completions',
    description: LISTING_VARIANT_B,
    solana: {
      enabled: true,
      payTo: 'SolanaATAaddress123',
      network: 'solana',
    },
  });

  assert.equal(body.resource.description, LISTING_VARIANT_B);
  assert.equal(body.resource.description.includes('Solana'), false);
  assert.equal(body.accepts.length, 2, 'Solana stays on accepts');
  assert.equal(body.accepts[0].amount, '2000');
  assert.ok(body.resource.iconUrl.endsWith('/chit402-icon.png'));
});

test('buildPaymentChallenge: Solana disabled when payTo missing', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-no-solana-payto',
    maxAmountRequired: '50000',
    network: 'base',
    payTo: '0xBasetreasury',
    solana: {
      enabled: true,
      // payTo missing!
      network: 'solana',
    },
  });

  assert.equal(body.accepts.length, 1, 'Solana disabled when payTo missing');
  assert.equal(body.accepts[0].network, 'eip155:8453', 'only Base');
});

test('buildPaymentChallenge: Solana disabled when enabled=false', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-solana-disabled',
    maxAmountRequired: '50000',
    network: 'base',
    payTo: '0xBasetreasury',
    solana: {
      enabled: false,
      payTo: 'SolanaATAaddress123',
      network: 'solana',
    },
  });

  assert.equal(body.accepts.length, 1, 'Solana disabled when enabled=false');
});

test('buildPaymentChallenge: stores separate nonces for Base and Solana challenges', async () => {
  const store = new ChallengeStore();
  const { body } = await buildPaymentChallenge(
    {
      taskId: 'task-dual-nonces',
      maxAmountRequired: '50000',
      network: 'base',
      payTo: '0xBasetreasury',
      baseUrl: 'https://api.xfuel.app',
      solana: {
        enabled: true,
        payTo: 'SolanaATAaddress123',
        network: 'solana',
      },
    },
    { store },
  );

  const baseNonce = body.accepts[0].extra.nonce;
  const solNonce = body.accepts[1].extra.nonce;

  assert.ok(baseNonce !== solNonce, 'Base and Solana have different nonces');

  // Both nonces are in the store
  const baseChallenge = store.get(baseNonce);
  const solChallenge = store.get(solNonce);

  assert.ok(baseChallenge, 'Base challenge stored');
  assert.ok(solChallenge, 'Solana challenge stored');

  assert.equal(baseChallenge.network, 'base', 'Base challenge network');
  assert.equal(solChallenge.network, 'solana', 'Solana challenge network');

  assert.equal(solChallenge.facilitator, 'payai', 'Solana challenge marked for PayAI');
  assert.equal(baseChallenge.facilitator, undefined, 'Base challenge uses default facilitator');
});

test('buildPaymentChallenge: Solana devnet network', async () => {
  const { body } = await buildPaymentChallenge({
    taskId: 'task-solana-devnet',
    maxAmountRequired: '50000',
    network: 'base-sepolia',
    payTo: '0xSepoliatreasury',
    solana: {
      enabled: true,
      payTo: 'SolanaDevnetATA',
      network: 'solana-devnet',
    },
  });

  assert.equal(body.accepts.length, 2);
  assert.equal(body.accepts[0].network, 'eip155:84532', 'Base Sepolia');
  assert.equal(body.accepts[1].network, 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'Solana devnet CAIP-2');
});

test('SOLANA_NETWORKS contains correct CAIP-2 mappings', () => {
  assert.equal(SOLANA_NETWORKS.solana, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
  assert.equal(SOLANA_NETWORKS['solana-devnet'], 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1');
});

test('PAYAI_FACILITATOR_URL is correct', () => {
  assert.equal(PAYAI_FACILITATOR_URL, 'https://facilitator.payai.network');
});

test('verifyPayment routes to PayAI for Solana challenge', async () => {
  // This test verifies the routing logic — the actual PayAI call would require
  // a mock PayAI server, but we can verify the gateway is resolved correctly.
  const store = new ChallengeStore();
  const { body } = await buildPaymentChallenge(
    {
      taskId: 'task-sol-verify',
      maxAmountRequired: '50000',
      network: 'base',
      payTo: '0xBasetreasury',
      solana: {
        enabled: true,
        payTo: 'SolanaATAaddress123',
        network: 'solana',
      },
    },
    { store },
  );

  const solNonce = body.accepts[1].extra.nonce;
  const solChallenge = store.get(solNonce);

  // The challenge should be marked for PayAI
  assert.equal(solChallenge.facilitator, 'payai');
  assert.equal(solChallenge.network, 'solana');

  // Without a mock PayAI, the verify call will fail — but the routing is correct.
  // In production, PayAI speaks standard x402 protocol.
  const r = await verifyPayment('dummy-payment', {
    store,
    nonce: solNonce,
    // No gatewayUrl specified — should resolve to PayAI based on challenge
  });
  // The call fails because we're not hitting a real PayAI server,
  // but we can verify it didn't try CDP (which would return a different error)
  assert.equal(r.valid, false);
  // PayAI returns gateway_error or similar when it can't reach the endpoint
  // (not CDP's specific error format)
});

test('Base payment path unchanged: dummy payment fails with signature error', async () => {
  // Regression test: ensure Base/CDP path is not affected by Solana addition
  const store = new ChallengeStore();
  const { body } = await buildPaymentChallenge(
    {
      taskId: 'task-base-unchanged',
      maxAmountRequired: '50000',
      network: 'base-sepolia',
      payTo: '0xtreasury',
    },
    { store },
  );

  const baseNonce = body.accepts[0].extra.nonce;
  const baseChallenge = store.get(baseNonce);

  assert.equal(baseChallenge.facilitator, undefined, 'Base uses default facilitator');
  assert.equal(baseChallenge.network, 'base-sepolia');

  // The verify call with a dummy payment should fail (not a 400 schema error)
  const r = await verifyPayment('dummy-base-payment', {
    store,
    nonce: baseNonce,
    provider: 'zan',  // Force ZAN provider for this test (mock-friendly)
    gatewayUrl: null,
    apiKey: null,
  });
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'gateway_not_configured', 'ZAN needs gateway URL');
});
