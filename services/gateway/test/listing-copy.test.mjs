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
  LISTING_VARIANT_A,
  LISTING_VARIANT_B,
  isChatCompletionsResource,
} = await import('../src/listing-copy.js');
const { buildPaymentChallenge } = await import('../src/x402-adapter.js');
const { buildX402Manifest, buildOpenApiSpec } = await import('../src/x402-discovery.js');
const { runX402Handshake } = await import('../src/x402-server.js');
const { createApp } = await import('../src/server.js');

const EM = /[\u2014\u2013]/;
const OFFER_FIELDS = ['amount', 'asset', 'network', 'payTo', 'resourceUrl', 'scheme', 'version', 'validUntil'];
const PAY_TO = '0x1111111111111111111111111111111111111111';
const SOL_PAY_TO = 'SolanaATAaddress123456789012345678901234';
const BASE_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SOL_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const RESPONSES_BLURB = 'Signed spend receipt / x402 payment receipt on every call — hub, model, amount, verify_url — '
  + 'same treasury desk as /v1/chat/completions. '
  + 'Responses API shape. Accepts input (string or message array), max_output_tokens. '
  + 'x402 USDC on Base or Solana. Stateless one-shot.';
const A2A_BLURB = 'Signed spend receipt / x402 payment receipt on every call — hub, model, amount, verify_url. '
  + 'A2A card URL; same receipt floor as /v1/chat/completions. x402 USDC. Collected rows land on the possession book. Unauthenticated POST {} returns HTTP 402.';
const TASK_BLURB = 'Signed spend receipt / x402 payment receipt for an M2M paid task — public verify_url (who paid which job). '
  + '$0.002 per signed receipt — pay USDC on Base or Solana (x402 exact scheme). '
  + 'Returns task_id + verify_url; poll /task-status. The on-chain settlement proof add-on is coming soon.';
const BASE_ACCEPT_DESC = '$0.002 per signed receipt. House-routed inference is quoted at provider cost + 1% when that is '
  + 'higher. Fetch a live 402 first — see `pricing` on this manifest and POST /task-quote for an exact figure.';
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
  assert.equal(LISTING_VARIANT_A.length, 302);
  assert.equal(LISTING_VARIANT_B.length, 314);
  assert.ok(LISTING_VARIANT_A.length <= 500);
  assert.ok(LISTING_VARIANT_B.length <= 500);
  assert.equal(EM.test(LISTING_VARIANT_A), false);
  assert.equal(EM.test(LISTING_VARIANT_B), false);
  assert.equal(LISTING_VARIANT_A.includes('billion'), false);
  assert.equal(LISTING_VARIANT_B.includes('billion'), false);
  const src = readFileSync(new URL('../src/listing-copy.js', import.meta.url), 'utf8');
  assert.equal(src.includes('\u2014'), false);
  assert.equal(src.includes('\u2013'), false);
  assert.equal(src.includes('billion'), false);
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
    'Signed spend receipts for agent x402 payments — who paid which call, verifiable by a third party.',
  ));
  assert.match(spec.info['x-guidance'], /https:\/\/www\.chit402\.com\/trust/);
  assert.match(spec.info['x-guidance'], /fail-closed/);
  assert.notEqual(spec.info['x-guidance'], LISTING_VARIANT_A);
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
  assert.equal(body.resource.description.includes('Solana'), false);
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
  const description = 'POST /v1/responses. Pay USDC over x402 and get a Responses API result plus a signed receipt with a public verify_url. The body takes model, input, and max_output_tokens. Paying this host is real mainnet USDC.';
  assert.equal(body.resource.description, description);
  assert.notEqual(body.resource.description, LISTING_VARIANT_B);
  assert.equal(EM.test(body.resource.description), false);
  assert.equal(body.resource.description.includes('POST /v1/chat/completions is the x402 USDC door'), false);
  assert.equal(body.extensions.bazaar.info.output.example.object, 'response');
  assert.equal(Object.hasOwn(body.extensions.bazaar.info.output.example, 'task_id'), false);
  assert.ok(body.resource.iconUrl.endsWith('/chit402-icon.png'));
  assert.equal(body.accepts[0].amount, '2000');
  assert.deepEqual(stableAccepts(body.accepts), [baseAccept(), solAccept()]);
});

test('other paid doors keep the default description', async () => {
  const posts = [
    ['/a2a-message', 'POST'],
    ['/task-request', 'GET'],
  ];
  for (const [urlPath, method] of posts) {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : '{}',
    });
    assert.equal(res.status, 402, urlPath);
    const body = await res.json();
    assert.notEqual(body.resource.description, LISTING_VARIANT_B, urlPath);
    assert.match(body.resource.description, /Treasury desk/, urlPath);
    assert.match(body.resource.description, /\u2014/, urlPath);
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
  assert.match(register.body.resource.description, /Treasury desk/);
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
  assert.match(board.body.resource.description, /Treasury desk/);
  assert.deepEqual(stableAccepts(board.body.accepts), [baseAccept(), solAccept()]);
});
