/**
 * Paid chat: short Akash timeout, one affordable auto retry, served-model stamp,
 * no mock echo after payment, and caller mistakes rejected before settle.
 */
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const retryStore = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-book-'));
fs.chmodSync(retryStore, 0o700);
process.env.TASK_STORE_DIR = path.join(retryStore, 'tasks');

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_PAY_TO = '0x7000000000000000000000000000000000000001';
process.env.X402_NETWORK = 'base-sepolia';
process.env.X402_USDC_PRICE_DEFAULT = '999999';
process.env.X402_USDC_PRICES = JSON.stringify({
  'akash/meta-llama/Llama-3.3-70B-Instruct': '10000',
  'akash/deepseek-ai/DeepSeek-V4-Flash-0731': '10000',
  'akash/openai/gpt-oss-120b': '999999',
  'akash/Qwen/Qwen3.8-27B': '999999',
  'akash/Qwen/Qwen3.6-35B-A3B': '999999',
  'akash/zai-org/GLM-5.3': '5000',
  'theta/glm_5_3': '999999',
  'theta/qwen3': '999999',
});
process.env.X402_FACILITATOR_PROVIDER = 'zan';
process.env.X402_FACILITATOR_API_KEY = 'testkey';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret';
process.env.OPENAI_GATEWAY_ALLOW_FALLBACK = 'false';
process.env.AKASHML_API_KEY = 'akml-test-key';
process.env.TASK_STORE_PERSIST = 'true';
delete process.env.OPENAI_GATEWAY_PAID_AKASH_TIMEOUT_MS;
delete process.env.THETA_EDGECLOUD_API_KEY;
delete process.env.THETA_EDGE_URL;
delete process.env.M2M_API_KEYS;

const { startMockFacilitator } = await import('../src/x402-mock-facilitator.js');
const { evmAuthHeader } = await import('./helpers/evm-auth-header.mjs');

const { url: facUrl, server: facServer, close: closeFac } = await startMockFacilitator();
process.env.ZAN_X402_GATEWAY_URL = facUrl;

const { createApp } = await import('../src/server.js');
const { initAIListener } = await import('../src/ai-listener.js');
const { resetHubCatalogCache } = await import('../src/hub-catalog.js');
const { mergeReceiptView } = await import('../src/receipt.js');
const { resetHealth } = await import('../src/provider-health.js');
const {
  setAkashInferForTests,
  setChatInferenceForTests,
  PAID_REFUND_MESSAGE,
} = await import('../src/openai-gateway.js');
const { inferAkashML } = await import('../src/akashml-infer.js');
const { UsageSettledLedger } = await import('../src/usage-settled.js');
const logger = (await import('../src/logger.js')).default;

const LLAMA = 'akash/meta-llama/Llama-3.3-70B-Instruct';
const DEEPSEEK = 'akash/deepseek-ai/DeepSeek-V4-Flash-0731';
const GLM = 'akash/zai-org/GLM-5.3';
const LLAMA_ALIAS = 'meta-llama/Llama-3.3-70B-Instruct';
const DEEPSEEK_ALIAS = 'deepseek-ai/DeepSeek-V4-Flash-0731';
const GLM_ALIAS = 'zai-org/GLM-5.3';
const TOOLS = [{
  type: 'function',
  function: { name: 'lookup', parameters: { type: 'object', properties: {} } },
}];

const calls = [];

function okInfer(model) {
  return {
    ok: true,
    output: 'served-by-second',
    model,
    usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
    finish_reason: 'stop',
    raw: {},
  };
}

let server;
let base;
let app;

before(async () => {
  resetHubCatalogCache();
  await initAIListener();
  app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  setAkashInferForTests(null);
  setChatInferenceForTests(null);
  await closeFac();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(retryStore, { recursive: true, force: true });
});

beforeEach(() => {
  resetHealth();
  setChatInferenceForTests(null);
  calls.length = 0;
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model, timeoutMs: opts.timeoutMs });
    return { ok: false, reason: 'timeout', model: opts.model };
  });
});

function post(path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function assertServedAgrees(out, modelId) {
  const view = mergeReceiptView(out.json.xfuel);
  assert.equal(view.route.model, modelId);
  assert.notEqual(view.route.model, LLAMA);
  assert.equal(out.json.xfuel.usage_settled.model, modelId);
  assert.equal(out.json.xfuel.usage_settled.hub, 'akash');
  const agentId = out.json.xfuel.agent_id ?? out.json.xfuel.usage_settled.agent_id;
  const session = out.res.headers.get('x-xfuel-book-session');
  assert.equal(typeof session, 'string');
  const bookRes = await fetch(`${base}/v1/agents/${agentId}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session }),
  });
  const bookText = await bookRes.text();
  assert.equal(bookRes.status, 200, bookText);
  const book = JSON.parse(bookText);
  const row = (book.entries || []).find((entry) => entry.task_id === view.task_id) || book.entries?.[0];
  assert.ok(row, bookText);
  assert.equal(row.route.model, modelId);
  assert.equal(row.route.hub, 'akash');
}

async function paid(path, body) {
  const probe = await post(path, body);
  const probeText = await probe.text();
  assert.equal(probe.status, 402, probeText);
  const challenge = JSON.parse(probeText);
  const nonce = challenge.accepts[0].extra.nonce;
  const settlesBefore = facServer.settleCount;
  const verifiesBefore = facServer.verifyCount;
  const res = await post(path, body, {
    'x-payment': evmAuthHeader(),
    'x-payment-nonce': nonce,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { res, text, json, settlesBefore, verifiesBefore };
}

test('paid auto retries once onto an affordable model and stamps that model', async () => {
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model, timeoutMs: opts.timeoutMs });
    if (calls.length === 1) return { ok: false, reason: 'timeout', model: opts.model };
    return okInfer(opts.model);
  });
  const body = {
    model: 'gpt',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 32,
  };
  const out = await paid('/v1/chat/completions', body);
  assert.equal(out.res.status, 200, out.text);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, LLAMA_ALIAS);
  assert.equal(calls[1].model, DEEPSEEK_ALIAS);
  assert.equal(calls[0].timeoutMs, 20_000);
  assert.equal(calls[1].timeoutMs, 20_000);
  assert.equal(facServer.settleCount, out.settlesBefore + 1);
  assert.equal(out.json.model, DEEPSEEK);
  assert.equal(out.json.choices[0].message.content, 'served-by-second');
  assert.equal(out.json.chit.served_model, DEEPSEEK);
  assert.equal(out.json.chit.requested_model, 'gpt');
  assert.equal(out.json.chit.substituted, true);
  await assertServedAgrees(out, DEEPSEEK);
  assert.equal(out.res.headers.get('x-chit-requested-model'), 'gpt');
  assert.equal(out.res.headers.get('x-chit-served-model'), DEEPSEEK);
  assert.equal(out.res.headers.get('x-chit-model-substituted'), 'true');
});

test('paid auto does not retry when the next model costs more than settled', async () => {
  const body = {
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'use a tool' }],
    max_tokens: 256,
    tools: TOOLS,
  };
  const out = await paid('/v1/chat/completions', body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, GLM_ALIAS);
  assert.equal(calls[0].timeoutMs, 20_000);
  assert.equal(facServer.settleCount, out.settlesBefore + 1);
  assert.equal(out.res.status, 503, out.text);
  assert.equal(out.json.error.code, 'provider_unavailable');
  assert.equal(out.json.error.message, PAID_REFUND_MESSAGE);
  assert.equal(out.json.xfuel.status, 'failed');
  assert.equal(out.json.xfuel.refund.refund_status, 'owed');
  assert.equal(out.text.includes('served-by-second'), false);
});

test('paid /v1/responses auto retries once and the book matches the receipt', async () => {
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model, timeoutMs: opts.timeoutMs });
    if (calls.length === 1) return { ok: false, reason: 'timeout', model: opts.model };
    return okInfer(opts.model);
  });
  const out = await paid('/v1/responses', {
    model: 'gpt',
    input: 'hello',
    max_output_tokens: 32,
  });
  assert.equal(out.res.status, 200, out.text);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, LLAMA_ALIAS);
  assert.equal(calls[1].model, DEEPSEEK_ALIAS);
  assert.equal(calls[0].timeoutMs, 20_000);
  assert.equal(out.json.model, DEEPSEEK);
  assert.equal(out.json.output_text, 'served-by-second');
  assert.equal(facServer.settleCount, out.settlesBefore + 1);
  await assertServedAgrees(out, DEEPSEEK);
  assert.equal(out.res.headers.get('x-chit-served-model'), DEEPSEEK);
});

test('paid failure after a retry names the model that last failed', async () => {
  const out = await paid('/v1/chat/completions', {
    model: 'gpt',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 32,
  });
  assert.equal(calls.length, 2, out.text);
  assert.equal(calls[0].model, LLAMA_ALIAS);
  assert.equal(calls[1].model, DEEPSEEK_ALIAS);
  assert.equal(out.res.status, 503, out.text);
  assert.equal(out.json.xfuel.refund.refund_status, 'owed');
  assert.equal(out.res.headers.get('x-chit-requested-model'), 'gpt');
  assert.equal(out.res.headers.get('x-chit-served-model'), DEEPSEEK);
  assert.equal(out.res.headers.get('x-chit-model-substituted'), 'true');
  const view = mergeReceiptView(out.json.xfuel);
  assert.equal(view.route.model, DEEPSEEK);
});

test('paid auto skips a GLM candidate when the output budget is below 256', async () => {
  const { default: config } = await import('../src/config.js');
  const prices = config.x402.usdcPrices;
  const saved = { ...prices };
  prices[DEEPSEEK] = '999999';
  prices['akash/openai/gpt-oss-120b'] = '999999';
  prices['akash/Qwen/Qwen3.8-27B'] = '999999';
  prices['akash/Qwen/Qwen3.6-35B-A3B'] = '999999';
  prices[GLM] = '5000';
  try {
    const chat = await paid('/v1/chat/completions', {
      model: 'gpt',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 32,
    });
    assert.equal(calls.length, 1, chat.text);
    assert.equal(calls[0].model, LLAMA_ALIAS);
    assert.equal(chat.res.status, 503, chat.text);
    assert.equal(chat.json.xfuel.refund.refund_status, 'owed');
    assert.equal(facServer.settleCount, chat.settlesBefore + 1);

    calls.length = 0;
    const responses = await paid('/v1/responses', {
      model: 'gpt',
      input: 'hello',
      max_output_tokens: 32,
    });
    assert.equal(calls.length, 1, responses.text);
    assert.equal(calls[0].model, LLAMA_ALIAS);
    assert.equal(responses.res.status, 503, responses.text);
    assert.equal(responses.json.xfuel.refund.refund_status, 'owed');
  } finally {
    for (const key of Object.keys(prices)) {
      if (Object.prototype.hasOwnProperty.call(saved, key)) prices[key] = saved[key];
      else delete prices[key];
    }
  }
});

test('a named model timeout does not retry', async () => {
  const body = {
    model: LLAMA,
    messages: [{ role: 'user', content: 'named' }],
    max_tokens: 32,
  };
  const out = await paid('/v1/chat/completions', body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, LLAMA_ALIAS);
  assert.equal(facServer.settleCount, out.settlesBefore + 1);
  assert.equal(out.res.status, 503, out.text);
  assert.equal(out.json.error.code, 'provider_unavailable');
  assert.equal(out.json.error.message, PAID_REFUND_MESSAGE);
  assert.equal(out.json.xfuel.status, 'failed');
  assert.equal(out.json.xfuel.refund.refund_status, 'owed');
});

test('a paid result with provider mock is a failure, never a 200 echo', async () => {
  setChatInferenceForTests(() => ({
    content: '[Chit mock] Echoing prompt: hello',
    provider: 'mock',
    mock: true,
    resolvedModel: LLAMA,
    raw: { reason: 'upstream-debug-detail' },
  }));
  const body = {
    model: LLAMA,
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 32,
  };
  const out = await paid('/v1/chat/completions', body);
  assert.notEqual(out.res.status, 200);
  assert.equal(out.res.status, 503, out.text);
  assert.equal(out.text.includes('[Chit mock]'), false);
  assert.equal(out.text.includes('upstream-debug-detail'), false);
  assert.equal(out.json.choices, undefined);
  assert.equal(out.json.xfuel.status, 'failed');
  assert.equal(out.json.xfuel.refund.refund_status, 'owed');
  assert.equal(calls.length, 0);
});

test('max_tokens too small on a paid route is 400 before settle', async () => {
  const message = `${GLM} is a reasoning model: max_tokens=16 was consumed by `
    + 'internal reasoning before any answer was emitted. Raise max_tokens and retry.';
  const cases = [
    {
      path: '/v1/chat/completions',
      body: {
        model: GLM,
        messages: [{ role: 'user', content: 'short' }],
        max_tokens: 16,
      },
    },
    {
      path: '/v1/responses',
      body: { model: GLM, input: 'short', max_output_tokens: 16 },
    },
    {
      path: '/a2a-message',
      body: {
        model: GLM,
        messages: [{ role: 'user', content: 'short' }],
        max_tokens: 16,
      },
    },
  ];
  for (const c of cases) {
    const settlesBefore = facServer.settleCount;
    const verifiesBefore = facServer.verifyCount;
    const res = await post(c.path, c.body, {
      'x-payment': evmAuthHeader('PAYMENT-BLOB'),
      'x-payment-nonce': `0x${'ab'.repeat(32)}`,
    });
    const text = await res.text();
    assert.equal(res.status, 400, `${c.path} ${text}`);
    const body = JSON.parse(text);
    assert.equal(body.error.code, 'max_tokens_too_small', c.path);
    assert.equal(body.error.type, 'invalid_request_error', c.path);
    assert.equal(body.error.message, message, c.path);
    assert.equal(body.xfuel, undefined, c.path);
    assert.equal(facServer.settleCount, settlesBefore, c.path);
    assert.equal(facServer.verifyCount, verifiesBefore, c.path);
    assert.equal(calls.length, 0, c.path);
  }
});

test('theta tools refusal on a paid route is 400 before settle', async () => {
  const cases = [
    {
      path: '/v1/chat/completions',
      body: {
        model: 'theta/qwen3',
        messages: [{ role: 'user', content: 'tool' }],
        max_tokens: 32,
        tools: TOOLS,
      },
    },
    {
      path: '/v1/responses',
      body: {
        model: 'theta/qwen3',
        input: 'tool',
        max_output_tokens: 32,
        tools: TOOLS,
      },
    },
    {
      path: '/a2a-message',
      body: {
        model: 'theta/qwen3',
        messages: [{ role: 'user', content: 'tool' }],
        max_tokens: 32,
        tools: TOOLS,
      },
    },
  ];
  for (const c of cases) {
    const settlesBefore = facServer.settleCount;
    const verifiesBefore = facServer.verifyCount;
    const res = await post(c.path, c.body, {
      'x-payment': evmAuthHeader('PAYMENT-BLOB'),
      'x-payment-nonce': `0x${'cd'.repeat(32)}`,
    });
    const text = await res.text();
    assert.equal(res.status, 400, `${c.path} ${text}`);
    const body = JSON.parse(text);
    assert.equal(body.error.code, 'tools_unsupported_on_hub', c.path);
    assert.equal(body.error.param, 'tools', c.path);
    assert.equal(body.charged, false, c.path);
    assert.match(body.error.message, /No charge was made/, c.path);
    assert.match(body.error.message, /theta\/qwen3 does not support the tools parameter/, c.path);
    assert.equal(body.xfuel, undefined, c.path);
    assert.equal(facServer.settleCount, settlesBefore, c.path);
    assert.equal(facServer.verifyCount, verifiesBefore, c.path);
    assert.equal(calls.length, 0, c.path);
  }
});

test('free path omits timeoutMs so Akash keeps the 60000 default', async () => {
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model, timeoutMs: opts.timeoutMs });
    return okInfer(opts.model);
  });
  const res = await post('/v1/chat/completions', {
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'free' }],
    max_tokens: 32,
  }, { 'x-api-key': 'free-path-dummy' });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutMs, undefined);
  assert.equal(calls[0].model, LLAMA_ALIAS);
  const settlesBefore = facServer.settleCount;

  setAkashInferForTests(null);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let abortedAt = null;
    const pending = inferAkashML({
      model: LLAMA_ALIAS,
      messages: [{ role: 'user', content: 'timer' }],
      apiKey: 'akml-test-key',
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => {
          abortedAt = abortedAt ?? 'aborted';
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) return fail();
        signal?.addEventListener('abort', fail);
      }),
    });
    mock.timers.tick(59_999);
    await Promise.resolve();
    assert.equal(abortedAt, null);
    mock.timers.tick(1);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
  } finally {
    mock.timers.reset();
  }
  assert.equal(facServer.settleCount, settlesBefore);
});

test('T9 real-path-align', async () => {
  const gw = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../src/openai-gateway.js'), 'utf8');
  const chatStart = gw.indexOf('async function handlePaidChatPost');
  const responsesStart = gw.indexOf("resourcePath: '/v1/responses'");
  const chat = gw.slice(chatStart, responsesStart);
  const responses = gw.slice(responsesStart);
  assert.ok(/alignBookedModel\(settleRecord, resolvedModel, ledger\)/.test(gw), 'failure align passes ledger');
  assert.ok(/alignBookedModel\(settleRecord, echoModel, ledger\)/.test(chat), 'chat align passes ledger');
  assert.ok(/alignBookedModel\(settleRecord, echoModel, ledger\)/.test(responses), 'responses align passes ledger');
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model, timeoutMs: opts.timeoutMs });
    if (calls.length === 1) return { ok: false, reason: 'timeout', model: opts.model };
    return okInfer(opts.model);
  });
  const out = await paid('/v1/chat/completions', {
    model: 'gpt',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 32,
  });
  assert.equal(out.res.status, 200, out.text);
  const view = mergeReceiptView(out.json.xfuel);
  assert.equal(view.route.model, DEEPSEEK);
  const again = new UsageSettledLedger({ dir: path.join(retryStore, 'agents'), persist: true });
  await again.ready;
  const row = again.findByTask(view.task_id);
  assert.ok(row);
  assert.equal(row.model, view.route.model);
  assert.equal(row.hub, 'akash');
});

test('a model persist failure stays on the paid response', async () => {
  setAkashInferForTests(async (opts) => {
    calls.push({ model: opts.model, timeoutMs: opts.timeoutMs });
    if (calls.length === 1) return { ok: false, reason: 'timeout', model: opts.model };
    return okInfer(opts.model);
  });
  const original = fs.appendFileSync;
  const originalError = logger.error;
  const logs = [];
  mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    const text = String(data);
    if (text.includes('"record_kind":"state_update"') && text.includes(DEEPSEEK)) {
      const err = new Error('disk');
      err.code = 'EIO';
      throw err;
    }
    return original.call(fs, file, data, ...rest);
  });
  mock.method(logger, 'error', (obj, msg) => {
    logs.push({ obj, msg });
    return originalError.call(logger, obj, msg);
  });
  try {
    const out = await paid('/v1/chat/completions', {
      model: 'gpt',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 32,
    });
    assert.notEqual(out.res.status, 500, out.text);
    assert.equal(out.res.status, 200, out.text);
    assert.ok(out.json && out.json.xfuel);
    const taskId = out.json.task_id || out.json.xfuel.task_id;
    const live = app.locals.__test.usageSettled.findByTask(taskId);
    assert.ok(live);
    assert.equal(live.model, DEEPSEEK);
    const modelLogs = logs.filter((line) => line.obj && line.obj.code === 'model_state_persist_failed');
    assert.equal(modelLogs.length, 1);
    assert.equal(JSON.stringify(modelLogs).includes(taskId), false);
  } finally {
    fs.appendFileSync.mock.restore();
    logger.error.mock.restore();
    setAkashInferForTests(null);
  }
});
