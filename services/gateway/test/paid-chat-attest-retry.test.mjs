/**
 * Private Attest adds the Tier-2 flat to the settled quote. The retry quote
 * must include that same flat, so a dearer next model is not treated as
 * affordable just because the settled amount carries the premium.
 */
import http from 'node:http';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'false';
process.env.X402_ENABLED = 'true';
process.env.X402_COST_PLUS = 'true';
process.env.X402_PLATFORM_FEE_BPS = '0';
process.env.X402_USDC_FLOOR = '2000';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
delete process.env.X402_USDC_PRICES;
process.env.X402_PAY_TO = '0x7000000000000000000000000000000000000001';
process.env.X402_NETWORK = 'base-sepolia';
process.env.X402_FACILITATOR_PROVIDER = 'zan';
process.env.X402_FACILITATOR_API_KEY = 'testkey';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.OPENAI_GATEWAY_ALLOW_FALLBACK = 'false';
process.env.AKASHML_API_KEY = 'akml-test-key';
process.env.TASK_STORE_PERSIST = 'false';
process.env.SETTLEMENT_PROOF_ENABLED = 'false';
process.env.SP1_PROVER_URL = 'http://127.0.0.1:9';
delete process.env.PROVER_ALLOW_KEYS;
delete process.env.PROVER_ENABLED;
delete process.env.THETA_EDGECLOUD_API_KEY;
delete process.env.THETA_EDGE_URL;
delete process.env.M2M_API_KEYS;

const LLAMA = {
  id: 'meta-llama/Llama-3.3-70B-Instruct',
  object: 'model',
  pricing: { input: '0.00000001', output: '0.00000001' },
};
const DEEPSEEK = {
  id: 'deepseek-ai/DeepSeek-V4-Flash-0731',
  object: 'model',
  pricing: { input: '0.001', output: '0.001' },
};

const catalog = http.createServer((req, res) => {
  const url = req.url || '';
  if (url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [LLAMA, DEEPSEEK] }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});

await new Promise((resolve) => catalog.listen(0, '127.0.0.1', resolve));
const catalogPort = catalog.address().port;
const catalogOrigin = `http://127.0.0.1:${catalogPort}`;
process.env.AKASHML_BASE_URL = `${catalogOrigin}/v1`;
process.env.THETA_EDGECLOUD_BASE = catalogOrigin;
process.env.OPENROUTER_BASE_URL = `${catalogOrigin}/openrouter`;

const { startMockFacilitator } = await import('../src/x402-mock-facilitator.js');
const { evmAuthHeader } = await import('./helpers/evm-auth-header.mjs');
const { url: facUrl, server: facServer, close: closeFac } = await startMockFacilitator();
process.env.ZAN_X402_GATEWAY_URL = facUrl;

const { createApp } = await import('../src/server.js');
const { initAIListener } = await import('../src/ai-listener.js');
const { resetHubCatalogCache } = await import('../src/hub-catalog.js');
const { resetHealth } = await import('../src/provider-health.js');
const { setAkashInferForTests, PAID_REFUND_MESSAGE } = await import('../src/openai-gateway.js');
const { _allowSettlementProofForTests } = await import('../src/settlement-proof-flag.js');
const { getSP1Prover, initSP1Prover } = await import('../src/sp1-prover-client.js');

const LLAMA_ALIAS = LLAMA.id;
const calls = [];
let server;
let base;

before(async () => {
  resetHubCatalogCache();
  await initAIListener();
  const app = await createApp();
  if (!getSP1Prover()) await initSP1Prover();
  _allowSettlementProofForTests(true);
  process.env.SETTLEMENT_PROOF_ENABLED = 'true';
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  setAkashInferForTests(null);
  _allowSettlementProofForTests(false);
  await closeFac();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => catalog.close(resolve));
});

beforeEach(() => {
  resetHealth();
  resetHubCatalogCache();
  calls.length = 0;
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model });
    if (calls.length === 1) return { ok: false, reason: 'timeout', model: opts.model };
    return {
      ok: true,
      output: 'should-not-run',
      model: opts.model,
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      finish_reason: 'stop',
      raw: {},
    };
  });
});

test('private Attest premium makes the next model unaffordable', async () => {
  const body = {
    model: 'gpt',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 32,
    xfuel: { privacy_product: 'private_attest' },
  };
  const probe = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const probeText = await probe.text();
  assert.equal(probe.status, 402, probeText);
  const challenge = JSON.parse(probeText);
  assert.equal(challenge.accepts[0].amount, '102000', probeText);
  const nonce = challenge.accepts[0].extra.nonce;
  const settlesBefore = facServer.settleCount;
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': evmAuthHeader(),
      'x-payment-nonce': nonce,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(calls.length, 1, text);
  assert.equal(calls[0].model, LLAMA_ALIAS);
  assert.equal(facServer.settleCount, settlesBefore + 1);
  assert.equal(res.status, 503, text);
  const json = JSON.parse(text);
  assert.equal(json.error.message, PAID_REFUND_MESSAGE);
  assert.equal(json.xfuel.status, 'failed');
  assert.equal(json.xfuel.refund.refund_status, 'owed');
  assert.equal(text.includes('should-not-run'), false);
});
