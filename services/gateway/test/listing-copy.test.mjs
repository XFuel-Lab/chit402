/**
 * Listing copy and icon. Local only. Variant B is the chat door.
 * Offer payloads are the pre-change JCS bytes (store omitted, so no validUntil).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = mkdtempSync(path.join(tmpdir(), 'xfuel-listing-copy-'));
process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_METER_V1 = 'true';
process.env.X402_PAY_TO = '0x1111111111111111111111111111111111111111';
process.env.X402_NETWORK = 'base';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.X402_SOLANA_ENABLED = 'true';
process.env.X402_SOLANA_PAY_TO = 'SolanaATAaddress123456789012345678901234';
process.env.X402_SOLANA_NETWORK = 'solana';
process.env.X402_FACILITATOR_PROVIDER = 'zan';
process.env.X402_FACILITATOR_API_KEY = 'testkey';
process.env.ZAN_X402_GATEWAY_URL = 'http://127.0.0.1:9';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-listing';
process.env.TASK_STORE_PERSIST = 'false';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.M2M_API_KEYS = '';

const {
  chainPhrase,
  enabledPaymentNetworks,
  friendlyNetworkName,
  isChatCompletionsResource,
  listingA2aSummary,
  listingChatSummary,
  listingResponsesDescription,
  listingResponsesSummary,
  listingFundsLine,
  listingSharedDefault,
  listingTaskSummary,
  listingVariantA,
  listingVariantB,
} = await import('../src/listing-copy.js');
const {
  buildPaymentChallenge,
  A2A_RESOURCE_DESCRIPTION,
  TASK_REQUEST_RESOURCE_DESCRIPTION,
} = await import('../src/x402-adapter.js');
const { buildX402Manifest, buildOpenApiSpec } = await import('../src/x402-discovery.js');
const { runX402Handshake } = await import('../src/x402-server.js');
const { createApp } = await import('../src/server.js');

const EM = /[\u2014\u2013]/;
const OFFER_FIELDS = ['amount', 'asset', 'network', 'payTo', 'resourceUrl', 'scheme', 'version', 'validUntil'];
const PAY_TO = '0x1111111111111111111111111111111111111111';
const SOL_PAY_TO = 'SolanaATAaddress123456789012345678901234';
const BASE_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SOL_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const LISTING_VARIANT_A = 'A signed receipt for every paid agent call. Anyone can check who paid, to whom, how much and when. $0.002 per receipt in USDC on Base or Solana. No account required. Receipts are anchored on Base. Chit402 does not rate the API or the agent.';
const LISTING_VARIANT_B = 'OpenAI-compatible chat completions. Pay $0.002 per call in USDC on Base or Solana and get the answer plus a signed receipt with a public verify_url: who paid, to whom, how much and when. Chit402 does not rate the API or the agent.';
const SHARED_DEFAULT = 'Pay per call in USDC on Base or Solana and get a signed receipt anyone can check: who paid, to whom, how much and when. Open your book to see what every agent spent. Paying this host is real mainnet USDC.';
const REGISTER_DEFAULT = 'Pay per call in USDC on Base and get a signed receipt anyone can check: who paid, to whom, how much and when. Open your book to see what every agent spent. Paying this host is real mainnet USDC.';
const RESPONSES_BLURB = 'Signed receipt for who paid which call. Responses API format: send model and input, get the answer plus the same signed receipt with a public verify_url. USDC on Base or Solana.';
const CHAT_SUMMARY = 'OpenAI-compatible chat completions. Multi-chain USDC on Base or Solana.';
const RESPONSES_SUMMARY = 'Responses API format with a signed receipt. Multi-chain USDC on Base or Solana.';
const A2A_SUMMARY = 'A2A agent card address with a signed receipt. Multi-chain USDC on Base or Solana.';
const TASK_SUMMARY = 'Task route with a signed receipt and status check. Multi-chain USDC on Base or Solana.';
const A2A_BLURB = A2A_RESOURCE_DESCRIPTION;
const TASK_BLURB = TASK_REQUEST_RESOURCE_DESCRIPTION;
const BASE_ACCEPT_DESC = '$0.002 per signed receipt. House-routed inference is quoted at provider cost + 1% when that is '
  + 'higher. Fetch a live 402 first, see `pricing` on this manifest and POST /task-quote for an exact figure.';
const SOL_ACCEPT_DESC = 'Solana USDC payment via PayAI facilitator. Fetch a live 402 first. Same pricing as Base.';

function offerJcs(body) {
  const offers = body.extensions?.['offer-receipt']?.info?.offers || [];
  return offers.map((offer) => Buffer.from(offer.signature.split('.')[1], 'base64url').toString('utf8'));
}

function stableAccepts(accepts) {
  return accepts.map((a) => ({
    scheme: a.scheme,
    network: a.network,
    amount: a.amount,
    maxAmountRequired: a.maxAmountRequired,
    asset: a.asset,
    payTo: a.payTo,
    maxTimeoutSeconds: a.maxTimeoutSeconds,
  }));
}

function baseAccept() {
  return {
    scheme: 'exact',
    network: 'eip155:8453',
    amount: '2000',
    maxAmountRequired: '2000',
    asset: BASE_ASSET,
    payTo: PAY_TO,
    maxTimeoutSeconds: 120,
  };
}

function solAccept() {
  return {
    scheme: 'exact',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    amount: '2000',
    maxAmountRequired: '2000',
    asset: SOL_ASSET,
    payTo: SOL_PAY_TO,
    maxTimeoutSeconds: 120,
  };
}

function offerFixture(resourceUrl) {
  const base = `{"amount":"2000","asset":"${BASE_ASSET}","network":"eip155:8453","payTo":"${PAY_TO}","resourceUrl":"${resourceUrl}","scheme":"exact","version":1}`;
  const sol = `{"amount":"2000","asset":"${SOL_ASSET}","network":"solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp","payTo":"${SOL_PAY_TO}","resourceUrl":"${resourceUrl}","scheme":"exact","version":1}`;
  return [base, sol];
}

const DOORS = [
  ['https://api.chit402.com/task-request', false],
  ['https://api.chit402.com/v1/chat/completions', true],
  ['https://api.chit402.com/v1/responses', false],
  ['https://api.chit402.com/a2a-message', false],
  ['https://api.chit402.com/v1/agents/register', false],
  ['https://api.chit402.com/v1/board/posts', false],
];

async function challengeFor(resourceUrl, chat) {
  return buildPaymentChallenge({
    taskId: 'fixture-task',
    maxAmountRequired: '2000',
    network: 'base',
    payTo: PAY_TO,
    baseUrl: 'https://api.chit402.com',
    resource: resourceUrl,
    ...(chat ? { description: LISTING_VARIANT_B } : {}),
    solana: { enabled: true, payTo: SOL_PAY_TO, network: 'solana' },
  }, { store: null });
}

let server;
let base;

before(async () => {
  const app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('locked listing strings have the approved length and no em dash', () => {
  assert.ok(LISTING_VARIANT_A.length <= 300);
  assert.ok(LISTING_VARIANT_B.length <= 300);
  assert.ok(SHARED_DEFAULT.length <= 300);
  assert.equal(EM.test(LISTING_VARIANT_A), false);
  assert.equal(EM.test(LISTING_VARIANT_B), false);
  assert.equal(EM.test(SHARED_DEFAULT), false);
  assert.equal(LISTING_VARIANT_A.includes('billion'), false);
  assert.equal(LISTING_VARIANT_B.includes('billion'), false);
  assert.equal(LISTING_VARIANT_A.includes("agent's cap"), false);
  assert.equal(LISTING_VARIANT_B.includes("agent's cap"), false);
  assert.match(LISTING_VARIANT_A, /USDC on Base or Solana/);
  assert.match(LISTING_VARIANT_B, /USDC on Base or Solana/);
  assert.equal(SHARED_DEFAULT.startsWith('Pay per call in USDC on Base or Solana'), true);
  assert.equal(LISTING_VARIANT_A.includes('multi-chain'), false);
  assert.equal(SHARED_DEFAULT.includes('Multi-chain'), false);
  const src = readFileSync(new URL('../src/listing-copy.js', import.meta.url), 'utf8');
  assert.equal(src.includes('\u2014'), false);
  assert.equal(src.includes('\u2013'), false);
  assert.equal(src.includes('billion'), false);
  assert.equal(isChatCompletionsResource(null), false);
  assert.equal(isChatCompletionsResource(undefined), false);
  assert.equal(isChatCompletionsResource(''), false);
  assert.equal(isChatCompletionsResource('https://api.chit402.com/v1/chat/completions'), true);
  assert.equal(isChatCompletionsResource('https://api.chit402.com/v1/chat/completions?x=1'), true);
  assert.equal(isChatCompletionsResource('/v1/chat/completions'), true);
  assert.equal(isChatCompletionsResource('https://api.chit402.com/v1/chat/completions/'), false);
  assert.equal(isChatCompletionsResource('https://api.chit402.com/a2a-message'), false);
  assert.equal(isChatCompletionsResource('https://api.chit402.com/v1/responses'), false);
  assert.equal(isChatCompletionsResource('https://api.chit402.com/task-request'), false);
});

test('offer JWS payloads stay the pre-change bytes when description and icon change', async () => {
  for (const [resourceUrl, chat] of DOORS) {
    const { body } = await challengeFor(resourceUrl, chat);
    const payloads = offerJcs(body);
    assert.deepEqual(payloads, offerFixture(resourceUrl), resourceUrl);
    for (const payload of payloads) {
      const fields = Object.keys(JSON.parse(payload)).sort();
      for (const field of fields) assert.ok(OFFER_FIELDS.includes(field), `${resourceUrl} ${field}`);
      assert.equal(payload.includes('description'), false, resourceUrl);
      assert.equal(payload.includes('iconUrl'), false, resourceUrl);
    }
    if (chat) assert.equal(body.resource.description, LISTING_VARIANT_B);
  }
});

test('accepts rails match the pre-change fixture on every listed door', async () => {
  const expected = [baseAccept(), solAccept()];
  for (const [resourceUrl, chat] of DOORS) {
    const { body } = await challengeFor(resourceUrl, chat);
    assert.deepEqual(stableAccepts(body.accepts), expected, resourceUrl);
    assert.equal(body.accepts[0].amount, '2000', resourceUrl);
  }
});

test('manifest and OpenAPI use Variant A and B only on the named fields', () => {
  const m = buildX402Manifest('https://api.chit402.com');
  assert.equal(m.description, LISTING_VARIANT_A);
  assert.equal(m.serviceName, 'Chit402');
  assert.ok(m.iconUrl.endsWith('/chit402-icon.png'));
  assert.equal(m.iconUrl.includes('xfuel-icon'), false);
  const byPath = Object.fromEntries(m.resources.map((r) => [new URL(r.resource).pathname, r]));
  assert.equal(byPath['/v1/chat/completions'].description, LISTING_VARIANT_B);
  assert.equal(byPath['/v1/responses'].description, RESPONSES_BLURB);
  assert.equal(byPath['/a2a-message'].description, A2A_BLURB);
  assert.equal(byPath['/task-request'].description, TASK_BLURB);
  assert.equal(EM.test(byPath['/a2a-message'].description), false);
  assert.equal(EM.test(byPath['/task-request'].description), false);
  assert.equal(EM.test(byPath['/v1/responses'].description), false);
  for (const r of m.resources) {
    assert.ok(r.iconUrl.endsWith('/chit402-icon.png'), r.resource);
    assert.equal(r.iconUrl.includes('xfuel-icon'), false, r.resource);
    assert.equal(r.accepts[0].description, BASE_ACCEPT_DESC, r.resource);
    assert.equal(r.accepts[1].description, SOL_ACCEPT_DESC, r.resource);
    assert.equal(r.accepts[0].amount, '2000');
  }
  const spec = buildOpenApiSpec('https://api.chit402.com');
  assert.equal(spec.info.title, 'Chit402');
  assert.equal(spec.info.description, LISTING_VARIANT_A);
  assert.ok(spec.info['x-guidance'].startsWith(
    'Signed receipts for agent x402 payments. Anyone can check who paid which call.',
  ));
  assert.match(spec.info['x-guidance'], /https:\/\/www\.chit402\.com\/trust/);
  assert.match(spec.info['x-guidance'], /fail-closed/);
  assert.equal(spec.info['x-guidance'].includes('possession book'), false);
  assert.equal(EM.test(spec.info['x-guidance']), false);
  assert.equal(
    spec.info['x-guidance'].includes('Public verification uses issuer_signature and the public keys.'),
    true,
  );
  assert.equal(
    spec.info['x-guidance'].includes('The co_signature is an HMAC checked with a shared secret.'),
    true,
  );
  assert.equal(/co_signature lets anyone verify/i.test(spec.info['x-guidance']), false);
  assert.equal(/co_signature.{0,80}public keys/i.test(spec.info['x-guidance']), false);
  assert.notEqual(spec.info['x-guidance'], LISTING_VARIANT_A);
  assert.equal(spec.paths['/v1/chat/completions'].post.description, LISTING_VARIANT_B);
  assert.equal(spec.paths['/v1/responses'].post.description, RESPONSES_BLURB);
  assert.equal(spec.paths['/v1/chat/completions'].post.summary, CHAT_SUMMARY);
  assert.equal(spec.paths['/v1/responses'].post.summary, RESPONSES_SUMMARY);
  assert.equal(spec.paths['/a2a-message'].post.summary, A2A_SUMMARY);
  assert.equal(spec.paths['/task-request'].post.summary, TASK_SUMMARY);
  const src = readFileSync(new URL('../src/x402-discovery.js', import.meta.url), 'utf8');
  assert.match(src, /Issuer trust \(pin JWKS \+ kid OOB\): https:\/\/www\.chit402\.com\/trust/);
});

test('unpaid POST /v1/chat/completions 402 is Variant B with the PNG icon', async () => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.resource.description, LISTING_VARIANT_B);
  assert.equal(EM.test(body.resource.description), false);
  assert.equal(body.resource.serviceName, 'Chit402');
  assert.ok(body.resource.iconUrl.endsWith('/chit402-icon.png'));
  assert.equal(body.accepts[0].amount, '2000');
  assert.equal(body.accepts[0].scheme, 'exact');
  assert.equal(body.accepts[0].network, 'eip155:8453');
  assert.equal(body.resource.description.includes('Solana'), true);
  assert.ok(body.accepts.some((a) => String(a.network).startsWith('solana')));
});

test('unpaid POST /v1/responses 402 describes the Responses route', async () => {
  const res = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.resource.description, RESPONSES_BLURB);
  assert.notEqual(body.resource.description, LISTING_VARIANT_B);
  assert.equal(EM.test(body.resource.description), false);
  assert.equal(body.resource.description.includes('POST /v1/chat/completions is the x402 USDC door'), false);
  assert.equal(body.extensions.bazaar.info.output.example.object, 'response');
  assert.equal(Object.hasOwn(body.extensions.bazaar.info.output.example, 'task_id'), false);
  assert.ok(body.resource.iconUrl.endsWith('/chit402-icon.png'));
  assert.equal(body.accepts[0].amount, '2000');
  assert.deepEqual(stableAccepts(body.accepts), [baseAccept(), solAccept()]);
});

test('a2a and task-request 402 use their own descriptions', async () => {
  const posts = [
    ['/a2a-message', 'POST', A2A_RESOURCE_DESCRIPTION],
    ['/task-request', 'GET', TASK_REQUEST_RESOURCE_DESCRIPTION],
  ];
  for (const [urlPath, method, description] of posts) {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : '{}',
    });
    assert.equal(res.status, 402, urlPath);
    const body = await res.json();
    assert.equal(body.resource.description, description, urlPath);
    assert.notEqual(body.resource.description, LISTING_VARIANT_B, urlPath);
    assert.equal(EM.test(body.resource.description), false, urlPath);
    assert.equal(/Treasury desk/.test(body.resource.description), false, urlPath);
    assert.ok(body.resource.iconUrl.endsWith('/chit402-icon.png'), urlPath);
    assert.equal(body.accepts[0].amount, '2000', urlPath);
    assert.deepEqual(stableAccepts(body.accepts), [baseAccept(), solAccept()], urlPath);
  }
});

test('register is Base-only and the board stamp keeps the default description', async () => {
  const req = { headers: {}, body: {}, id: 'listing-fixture' };
  const register = await runX402Handshake(req, {
    taskId: 'register-listing',
    amount: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/agents/register',
    body: {},
    evmOnly: true,
  });
  assert.equal(register.kind, 'challenge');
  assert.notEqual(register.body.resource.description, LISTING_VARIANT_B);
  assert.equal(register.body.resource.description, REGISTER_DEFAULT);
  assert.deepEqual(stableAccepts(register.body.accepts), [baseAccept()]);
  assert.equal(register.body.accepts.some((a) => String(a.network).startsWith('solana')), false);

  const board = await runX402Handshake(req, {
    taskId: 'board-listing',
    amount: '2000',
    baseUrl: 'https://api.chit402.com',
    resource: 'https://api.chit402.com/v1/board/posts',
    body: {},
  });
  assert.equal(board.kind, 'challenge');
  assert.notEqual(board.body.resource.description, LISTING_VARIANT_B);
  assert.equal(board.body.resource.description, SHARED_DEFAULT);
  assert.deepEqual(stableAccepts(board.body.accepts), [baseAccept(), solAccept()]);
});

test('chain phrase lists only enabled networks for 1, 2 and 3 rails', () => {
  assert.equal(friendlyNetworkName(null), '');
  assert.equal(friendlyNetworkName(''), '');
  assert.equal(friendlyNetworkName('   '), '');
  assert.equal(friendlyNetworkName('BASE'), 'Base');
  assert.equal(friendlyNetworkName('Solana-Devnet'), 'Solana Devnet');
  assert.equal(friendlyNetworkName('eip155:8453'), 'Base');
  assert.equal(friendlyNetworkName('eip155:1'), 'eip155:1');

  assert.deepEqual(enabledPaymentNetworks(), ['base']);
  assert.deepEqual(enabledPaymentNetworks({}), ['base']);
  assert.deepEqual(enabledPaymentNetworks({ network: 'base' }), ['base']);
  assert.deepEqual(
    enabledPaymentNetworks({ network: 'base', solana: { enabled: true } }),
    ['base'],
  );
  assert.deepEqual(
    enabledPaymentNetworks({ network: 'base', solana: { enabled: false, payTo: SOL_PAY_TO } }),
    ['base'],
  );
  assert.deepEqual(
    enabledPaymentNetworks({ network: 'base', solana: { payTo: SOL_PAY_TO } }),
    ['base'],
  );
  assert.deepEqual(
    enabledPaymentNetworks({ network: 'base', solana: { enabled: true, payTo: SOL_PAY_TO } }),
    ['base', 'solana'],
  );
  assert.deepEqual(
    enabledPaymentNetworks({
      network: 'base',
      solana: { enabled: true, payTo: SOL_PAY_TO, network: 'solana-devnet' },
    }),
    ['base', 'solana-devnet'],
  );
  assert.deepEqual(enabledPaymentNetworks({ network: 'arc-testnet' }), ['arc-testnet']);

  assert.equal(chainPhrase(null), 'USDC');
  assert.equal(chainPhrase(undefined), 'USDC');
  assert.equal(chainPhrase([]), 'USDC');
  assert.equal(chainPhrase(['base']), 'USDC on Base');
  assert.equal(chainPhrase(['base', 'solana']), 'USDC on Base or Solana');
  assert.equal(chainPhrase(['base', 'base', 'eip155:8453']), 'USDC on Base');
  assert.equal(
    chainPhrase(['base', 'solana', 'arc-testnet']),
    'USDC on Base, Solana or Arc Testnet',
  );
  assert.equal(chainPhrase(['eip155:8453']), 'USDC on Base');
  assert.equal(chainPhrase(['eip155:1']), 'USDC on eip155:1');
  assert.equal(
    chainPhrase(['base', 'solana', 'eip155:1']),
    'USDC on Base, Solana or eip155:1',
  );
  assert.equal(chainPhrase(['arc-testnet']), 'USDC on Arc Testnet');
  assert.equal(chainPhrase(['base-sepolia', 'solana-devnet']), 'USDC on Base Sepolia or Solana Devnet');
  assert.equal(chainPhrase(['BASE', 'SOLANA']), 'USDC on Base or Solana');

  assert.equal(listingVariantA(['base']), 'A signed receipt for every paid agent call. Anyone can check who paid, to whom, how much and when. $0.002 per receipt in USDC on Base. No account required. Receipts are anchored on Base. Chit402 does not rate the API or the agent.');
  assert.equal(listingVariantA(['base', 'solana']), LISTING_VARIANT_A);
  assert.equal(listingVariantB(['base']), 'OpenAI-compatible chat completions. Pay $0.002 per call in USDC on Base and get the answer plus a signed receipt with a public verify_url: who paid, to whom, how much and when. Chit402 does not rate the API or the agent.');
  assert.equal(listingVariantB(['base', 'solana']), LISTING_VARIANT_B);
  assert.equal(listingSharedDefault(['base']), REGISTER_DEFAULT);
  assert.equal(listingSharedDefault(['base', 'solana']), SHARED_DEFAULT);
  assert.equal(
    listingSharedDefault(['base-sepolia']),
    'Pay per call in USDC on Base Sepolia and get a signed receipt anyone can check: who paid, to whom, how much and when. Open your book to see what every agent spent. Test network: no real funds.',
  );
  assert.equal(
    listingSharedDefault(['base-sepolia', 'solana-devnet']),
    'Pay per call in USDC on Base Sepolia or Solana Devnet and get a signed receipt anyone can check: who paid, to whom, how much and when. Open your book to see what every agent spent. Test network: no real funds.',
  );
  assert.equal(
    listingSharedDefault(['base', 'solana-devnet']),
    'Pay per call in USDC on Base or Solana Devnet and get a signed receipt anyone can check: who paid, to whom, how much and when. Open your book to see what every agent spent. Base is mainnet USDC. Solana Devnet is a test network.',
  );
  assert.equal(listingResponsesDescription(['base', 'solana']), RESPONSES_BLURB);
  assert.equal(listingChatSummary(['base']), 'OpenAI-compatible chat completions. USDC on Base.');
  assert.equal(listingChatSummary(['base', 'solana']), CHAT_SUMMARY);
  assert.equal(listingResponsesSummary(['base', 'solana']), RESPONSES_SUMMARY);
  assert.equal(listingA2aSummary(['base', 'solana']), A2A_SUMMARY);
  assert.equal(listingTaskSummary(['base', 'solana']), TASK_SUMMARY);
  assert.equal(listingChatSummary(['base', 'solana', 'arc-testnet']), 'OpenAI-compatible chat completions. Multi-chain USDC on Base, Solana or Arc Testnet.');

  for (const text of [
    LISTING_VARIANT_A,
    LISTING_VARIANT_B,
    SHARED_DEFAULT,
    REGISTER_DEFAULT,
    listingSharedDefault(['base-sepolia']),
    listingChatSummary(['base', 'solana', 'eip155:1']),
  ]) {
    assert.equal(EM.test(text), false, text);
    assert.equal(text.includes("agent's cap"), false, text);
  }
});

test('chat handshake names a non-Base primary from config', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    process.env.NODE_ENV = 'test';
    process.env.HUB_CATALOG_OFFLINE = 'true';
    process.env.X402_ENABLED = 'true';
    process.env.X402_METER_V1 = 'true';
    process.env.X402_PAY_TO = '0x1111111111111111111111111111111111111111';
    process.env.X402_NETWORK = 'base-sepolia';
    process.env.X402_USDC_PRICE_DEFAULT = '2000';
    process.env.X402_SOLANA_ENABLED = 'false';
    process.env.X402_FACILITATOR_PROVIDER = 'zan';
    process.env.X402_FACILITATOR_API_KEY = 'testkey';
    process.env.ZAN_X402_GATEWAY_URL = 'http://127.0.0.1:9';
    process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-listing-sepolia';
    process.env.TASK_STORE_PERSIST = 'false';
    process.env.ISSUER_TEST_KEY = '1';
    const { createApp } = await import(${JSON.stringify(new URL('../src/server.js', import.meta.url).href)});
    const app = await createApp();
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const body = await res.json();
    process.stdout.write(JSON.stringify({
      status: res.status,
      description: body.resource?.description,
      network: body.accepts?.[0]?.network,
    }));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  `], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', ISSUER_TEST_KEY: '1' },
    timeout: 30000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const got = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(got.status, 402);
  assert.equal(
    got.description,
    'OpenAI-compatible chat completions. Pay $0.002 per call in USDC on Base Sepolia and get the answer plus a signed receipt with a public verify_url: who paid, to whom, how much and when. Chit402 does not rate the API or the agent.',
  );
  assert.equal(got.network, 'eip155:84532');
});

test('public verification copy names issuer_signature and never claims co_signature is public', () => {
  const spec = buildOpenApiSpec('https://api.chit402.com');
  const guidance = spec.info['x-guidance'];
  assert.equal(guidance.includes('issuer_signature'), true);
  assert.equal(
    guidance.includes('Public verification uses issuer_signature and the public keys.'),
    true,
  );
  assert.equal(
    guidance.includes('The co_signature is an HMAC checked with a shared secret.'),
    true,
  );
  assert.equal(/co_signature lets anyone verify/i.test(guidance), false);
  assert.equal(/co_signature.{0,80}public keys/i.test(guidance), false);
  assert.equal(/anyone can verify co_signature/i.test(guidance), false);
  assert.equal(/co_signature.{0,40}publicly verifiable/i.test(guidance), false);

  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = src.indexOf('const LLMS_TXT = `');
  const end = src.indexOf('`;', start);
  const llms = src.slice(start, end);
  assert.equal(llms.includes('Public verification uses issuer_signature.'), true);
  assert.equal(llms.includes('The co_signature is an HMAC checked with a shared secret.'), true);
  assert.equal(/co_signature lets anyone verify/i.test(llms), false);
  assert.equal(/anyone can verify co_signature/i.test(llms), false);
  assert.equal(/co_signature.{0,40}publicly verifiable/i.test(llms), false);
});

test('funds line is mainnet, testnet, or per-rail for mixed configs', () => {
  assert.equal(listingFundsLine(['base']), 'Paying this host is real mainnet USDC.');
  assert.equal(listingFundsLine(['base', 'solana']), 'Paying this host is real mainnet USDC.');
  assert.equal(listingFundsLine(['arc']), 'Paying this host is real mainnet USDC.');
  assert.equal(listingFundsLine(['base-sepolia']), 'Test network: no real funds.');
  assert.equal(listingFundsLine(['base-sepolia', 'solana-devnet']), 'Test network: no real funds.');
  assert.equal(listingFundsLine(['arc-testnet']), 'Test network: no real funds.');
  assert.equal(listingFundsLine([]), 'Test network: no real funds.');
  assert.equal(
    listingFundsLine(['base', 'solana-devnet']),
    'Base is mainnet USDC. Solana Devnet is a test network.',
  );
  assert.equal(
    listingFundsLine(['base-sepolia', 'solana']),
    'Base Sepolia is a test network. Solana is mainnet USDC.',
  );
  assert.equal(
    listingSharedDefault(['base', 'solana-devnet']).includes('Test network: no real funds.'),
    false,
  );
  assert.equal(
    listingSharedDefault(['base', 'solana']).endsWith('Paying this host is real mainnet USDC.'),
    true,
  );
  assert.equal(
    listingSharedDefault(['base-sepolia', 'solana-devnet']).endsWith('Test network: no real funds.'),
    true,
  );
});

test('unknown networks are described as not recognized and claim neither funds nor no funds', () => {
  assert.equal(listingFundsLine(['eip155:1']), 'eip155:1: network not recognized.');
  assert.equal(
    listingFundsLine(['eip155:1', 'cosmos:unknown']),
    'eip155:1: network not recognized. cosmos:unknown: network not recognized.',
  );
  assert.equal(
    listingFundsLine(['base', 'eip155:1']),
    'Base is mainnet USDC. eip155:1: network not recognized.',
  );
  assert.equal(
    listingFundsLine(['base-sepolia', 'eip155:1']),
    'Base Sepolia is a test network. eip155:1: network not recognized.',
  );
  for (const line of [
    listingFundsLine(['eip155:1']),
    listingFundsLine(['eip155:1', 'cosmos:unknown']),
    listingSharedDefault(['eip155:1']),
  ]) {
    assert.equal(line.includes('network not recognized'), true, line);
    assert.equal(line.includes('real mainnet USDC'), false, line);
    assert.equal(line.includes('no real funds'), false, line);
    assert.equal(line.includes('is a test network'), false, line);
    assert.equal(line.includes('Test network:'), false, line);
  }
  for (const line of [
    listingFundsLine(['base', 'eip155:1']),
    listingFundsLine(['base-sepolia', 'eip155:1']),
  ]) {
    assert.equal(line.includes('eip155:1: network not recognized.'), true, line);
    assert.equal(line.includes('eip155:1 is a test network'), false, line);
    assert.equal(line.includes('eip155:1 is mainnet USDC'), false, line);
    assert.equal(line.includes('Paying this host is real mainnet USDC.'), false, line);
    assert.equal(line.includes('Test network: no real funds.'), false, line);
  }
  assert.equal(
    listingSharedDefault(['eip155:1']).endsWith('eip155:1: network not recognized.'),
    true,
  );
});

test('agent card chain text follows enabled rails and the Solana gate', () => {
  const cases = [
    {
      env: {
        X402_NETWORK: 'base',
        X402_SOLANA_ENABLED: 'true',
        X402_SOLANA_PAY_TO: 'SolanaATAaddress123456789012345678901234',
        X402_SOLANA_NETWORK: 'solana',
      },
      phrase: 'USDC on Base or Solana.',
      absent: 'USDC on Base.',
    },
    {
      env: {
        X402_NETWORK: 'base',
        X402_SOLANA_ENABLED: 'false',
        X402_SOLANA_PAY_TO: 'SolanaATAaddress123456789012345678901234',
        X402_SOLANA_NETWORK: 'solana',
      },
      phrase: 'USDC on Base.',
      absent: 'Solana',
    },
    {
      env: {
        X402_NETWORK: 'base',
        X402_SOLANA_ENABLED: 'true',
        X402_SOLANA_PAY_TO: '',
        X402_SOLANA_NETWORK: 'solana',
      },
      phrase: 'USDC on Base.',
      absent: 'Solana',
    },
    {
      env: {
        X402_NETWORK: 'base-sepolia',
        X402_SOLANA_ENABLED: 'false',
        X402_SOLANA_PAY_TO: '',
        X402_SOLANA_NETWORK: 'solana',
      },
      phrase: 'USDC on Base Sepolia.',
      absent: 'Solana',
    },
    {
      env: {
        X402_NETWORK: 'base',
        X402_SOLANA_ENABLED: 'true',
        X402_SOLANA_PAY_TO: 'SolanaATAaddress123456789012345678901234',
        X402_SOLANA_NETWORK: 'solana-devnet',
      },
      phrase: 'USDC on Base or Solana Devnet.',
      absent: 'USDC on Base.',
    },
  ];
  for (const row of cases) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      process.env.NODE_ENV = 'test';
      process.env.X402_PAY_TO = '0x1111111111111111111111111111111111111111';
      process.env.X402_NETWORK = ${JSON.stringify(row.env.X402_NETWORK)};
      process.env.X402_SOLANA_ENABLED = ${JSON.stringify(row.env.X402_SOLANA_ENABLED)};
      process.env.X402_SOLANA_PAY_TO = ${JSON.stringify(row.env.X402_SOLANA_PAY_TO)};
      process.env.X402_SOLANA_NETWORK = ${JSON.stringify(row.env.X402_SOLANA_NETWORK)};
      const { buildAgentCard } = await import(${JSON.stringify(new URL('../src/agent-card.js', import.meta.url).href)});
      const { buildX402Manifest, buildOpenApiSpec } = await import(${JSON.stringify(new URL('../src/x402-discovery.js', import.meta.url).href)});
      const card = buildAgentCard('https://api.chit402.com');
      const manifest = buildX402Manifest('https://api.chit402.com');
      const spec = buildOpenApiSpec('https://api.chit402.com');
      const ingest = card.skills.find((skill) => skill.id === 'foreign-ingest');
      process.stdout.write(JSON.stringify({
        description: card.description,
        ingest: ingest?.description || '',
        manifest: manifest.description,
        openapi: spec.info.description,
        accepts: (manifest.resources[0]?.accepts || []).map((a) => a.network),
        proofs: spec['x-discovery']?.ownershipProofs || [],
      }));
    `], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', ISSUER_TEST_KEY: '1' },
      timeout: 20000,
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const got = JSON.parse(child.stdout.trim().split('\n').at(-1));
    assert.equal(got.description.includes(`Cost-plus, quoted, receipted. ${row.phrase}`), true, row.phrase);
    if (row.absent === 'USDC on Base.') {
      assert.equal(got.description.includes('Cost-plus, quoted, receipted. USDC on Base.'), false);
    } else {
      assert.equal(got.description.includes(row.absent), false, row.absent);
    }
    assert.equal(got.description.includes('A book for principals: see what every agent spent.'), true);
    assert.equal(/possession book/i.test(got.ingest), false);
    assert.equal(got.ingest.includes('on the book.'), true);
    assert.equal(got.manifest.includes(row.phrase.replace(/\.$/, '')), true, got.manifest);
    assert.equal(got.openapi.includes(row.phrase.replace(/\.$/, '')), true, got.openapi);
    const solanaOn = row.env.X402_SOLANA_ENABLED === 'true' && row.env.X402_SOLANA_PAY_TO !== '';
    assert.equal(got.accepts.some((network) => String(network).startsWith('solana')), solanaOn, row.phrase);
    assert.equal(got.proofs.includes('SolanaATAaddress123456789012345678901234'), solanaOn, row.phrase);
    if (row.env.X402_SOLANA_NETWORK === 'solana-devnet' && solanaOn) {
      assert.equal(got.manifest.includes('Solana Devnet'), true, got.manifest);
      assert.equal(got.accepts.some((network) => String(network).includes('EtWTRABZaYq6iMfeYKouRu166VU2xqa1') || String(network).includes('devnet')), true, String(got.accepts));
    }
  }
});

function fetchLlmsWithEnv(env) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    process.env.NODE_ENV = 'test';
    process.env.HUB_CATALOG_OFFLINE = 'true';
    process.env.X402_ENABLED = 'true';
    process.env.X402_METER_V1 = 'true';
    process.env.X402_PAY_TO = '0x1111111111111111111111111111111111111111';
    process.env.X402_NETWORK = ${JSON.stringify(env.X402_NETWORK)};
    process.env.X402_USDC_PRICE_DEFAULT = '2000';
    process.env.X402_SOLANA_ENABLED = ${JSON.stringify(env.X402_SOLANA_ENABLED)};
    process.env.X402_SOLANA_PAY_TO = ${JSON.stringify(env.X402_SOLANA_PAY_TO)};
    process.env.X402_SOLANA_NETWORK = ${JSON.stringify(env.X402_SOLANA_NETWORK)};
    process.env.X402_FACILITATOR_PROVIDER = 'zan';
    process.env.X402_FACILITATOR_API_KEY = 'testkey';
    process.env.ZAN_X402_GATEWAY_URL = 'http://127.0.0.1:9';
    process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-listing-llms';
    process.env.TASK_STORE_PERSIST = 'false';
    process.env.ISSUER_TEST_KEY = '1';
    const { createApp } = await import(${JSON.stringify(new URL('../src/server.js', import.meta.url).href)});
    const app = await createApp();
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/llms.txt');
    const body = await res.text();
    process.stdout.write('\\n' + JSON.stringify({ status: res.status, body }));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  `], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', ISSUER_TEST_KEY: '1' },
    timeout: 30000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

test('static doc copy keeps the approved literal strings', async () => {
  const llmsRes = await fetch(`${base}/llms.txt`);
  assert.equal(llmsRes.status, 200);
  const llms = await llmsRes.text();
  assert.equal(llms.includes('# Chit402: treasury desk for agent spend'), true);
  assert.equal(llms.includes('Trials are live paid, no public demo key.'), true);
  assert.equal(
    llms.includes('Foreign notice: recorded by Chit402, not attested by the merchant.'),
    true,
  );
  assert.equal(
    llms.includes('Public verification uses issuer_signature. The co_signature is an HMAC checked with a shared secret.'),
    true,
  );
  assert.equal(llms.includes('- Networks: USDC on Base or Solana.'), true);
  assert.equal(llms.includes('Paying this host is real mainnet USDC.'), true);
  assert.equal(
    llms.includes('- POST /task-request      : Task with status check. Send message_type, chain_id, amount and sender, then poll /task-status. 402 without X-PAYMENT. Paying this host is real mainnet USDC.'),
    true,
  );
  assert.equal(llms.includes('Real USDC.'), false);
  assert.equal(
    llms.includes('The 402 challenge lists the enabled rails; your wallet picks the network.'),
    true,
  );
  assert.equal(llms.includes('amount a third party can check'), true);
  assert.equal(llms.includes('a stranger can check'), false);
  assert.equal(EM.test(llms), false);

  const spec = buildOpenApiSpec('https://api.chit402.com');
  assert.equal(
    spec.paths['/v1/agents/{agent_id}/book/ingest'].post.description.startsWith(
      'Spent elsewhere, stamp here. Record PayBox, MoonPay, or other x402 shop spend, or a cemented Nano (XNO) send, on the book. ',
    ),
    true,
  );
  assert.equal(
    spec.paths['/v1/board/posts/{id}/confirms'].post.description.includes(
      'recorded-by-Chit402 notice only.',
    ),
    true,
  );
  assert.equal(
    spec.paths['/v1/board/posts/{id}/comments'].get.description.includes(
      'plain text from third parties.',
    ),
    true,
  );
  assert.equal(
    spec.paths['/public/export/{slug}'].get.description.startsWith(
      'Third-party GET signed envelope for next-wake treasury pull (hemei test3). ',
    ),
    true,
  );

  const cardRes = await fetch(`${base}/.well-known/agent-card.json`);
  assert.equal(cardRes.status, 200);
  const card = await cardRes.json();
  const skill = (card.skills || []).find((row) => row.id === 'erc8004-validate');
  assert.equal(
    skill.description,
    'POST /erc8004/validate turns a settled receipt into a score (0 to 100) for a registered agent_id.',
  );
});

test('gateway llms.txt follows an all-testnet rail config', () => {
  const got = fetchLlmsWithEnv({
    X402_NETWORK: 'base-sepolia',
    X402_SOLANA_ENABLED: 'true',
    X402_SOLANA_PAY_TO: SOL_PAY_TO,
    X402_SOLANA_NETWORK: 'solana-devnet',
  });
  assert.equal(got.status, 200);
  assert.equal(got.body.includes('- Networks: USDC on Base Sepolia or Solana Devnet.'), true);
  assert.equal(got.body.includes('Test network: no real funds.'), true);
  assert.equal(
    got.body.includes('- POST /task-request      : Task with status check. Send message_type, chain_id, amount and sender, then poll /task-status. 402 without X-PAYMENT. Test network: no real funds.'),
    true,
  );
  assert.equal(got.body.includes('Real USDC.'), false);
  assert.equal(got.body.includes('Paying this host is real mainnet USDC.'), false);
  assert.equal(got.body.includes('Base mainnet'), false);
  assert.equal(got.body.includes('Solana mainnet'), false);
  assert.equal(got.body.includes('USDC on Base or Solana.'), false);
});

test('gateway llms.txt labels a mixed rail config per network', () => {
  const got = fetchLlmsWithEnv({
    X402_NETWORK: 'base',
    X402_SOLANA_ENABLED: 'true',
    X402_SOLANA_PAY_TO: SOL_PAY_TO,
    X402_SOLANA_NETWORK: 'solana-devnet',
  });
  assert.equal(got.status, 200);
  assert.equal(got.body.includes('- Networks: USDC on Base or Solana Devnet.'), true);
  assert.equal(got.body.includes('Base is mainnet USDC. Solana Devnet is a test network.'), true);
  assert.equal(got.body.includes('Paying this host is real mainnet USDC.'), false);
  assert.equal(got.body.includes('Test network: no real funds.'), false);
  assert.equal(got.body.includes('Base mainnet'), false);
});

test('gateway llms.txt task-request funds line follows all-mainnet, all-testnet, and unknown configs', async () => {
  const mainnetRes = await fetch(`${base}/llms.txt`);
  assert.equal(mainnetRes.status, 200);
  const mainnet = await mainnetRes.text();
  assert.equal(
    mainnet.includes('- POST /task-request      : Task with status check. Send message_type, chain_id, amount and sender, then poll /task-status. 402 without X-PAYMENT. Paying this host is real mainnet USDC.'),
    true,
  );
  assert.equal(mainnet.includes('Real USDC.'), false);

  const testnet = fetchLlmsWithEnv({
    X402_NETWORK: 'base-sepolia',
    X402_SOLANA_ENABLED: 'true',
    X402_SOLANA_PAY_TO: SOL_PAY_TO,
    X402_SOLANA_NETWORK: 'solana-devnet',
  });
  assert.equal(testnet.status, 200);
  assert.equal(
    testnet.body.includes('- POST /task-request      : Task with status check. Send message_type, chain_id, amount and sender, then poll /task-status. 402 without X-PAYMENT. Test network: no real funds.'),
    true,
  );
  assert.equal(testnet.body.includes('Real USDC.'), false);
  assert.equal(testnet.body.includes('Paying this host is real mainnet USDC.'), false);

  const unknown = fetchLlmsWithEnv({
    X402_NETWORK: 'eip155:1',
    X402_SOLANA_ENABLED: 'false',
    X402_SOLANA_PAY_TO: '',
    X402_SOLANA_NETWORK: 'solana',
  });
  assert.equal(unknown.status, 200);
  assert.equal(
    unknown.body.includes('- POST /task-request      : Task with status check. Send message_type, chain_id, amount and sender, then poll /task-status. 402 without X-PAYMENT. eip155:1: network not recognized.'),
    true,
  );
  assert.equal(unknown.body.includes('eip155:1: network not recognized.'), true);
  assert.equal(unknown.body.includes('Real USDC.'), false);
  assert.equal(unknown.body.includes('Paying this host is real mainnet USDC.'), false);
  assert.equal(unknown.body.includes('Test network: no real funds.'), false);
});
