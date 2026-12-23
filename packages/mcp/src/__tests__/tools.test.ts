import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { XFuelApiError, type XFuelClient } from 'xfuel-sdk';
import type { McpConfig } from '../config.js';
import { SERVER_NAME, SERVER_VERSION } from '../config.js';
import { registerTools } from '../tools.js';

const CORE_TOOLS = [
  'chat_completions',
  'list_models',
  'quote_task',
  'verify_receipt',
  'register_agent',
  'get_agent_book',
  'get_weekly_book',
  'get_book_export',
  'get_health',
] as const;

const REMOVED_TOOLS = [
  'submit_inference',
  'get_book',
  'get_task_status',
  'get_proof',
  'verify_proof',
  'get_my_stats',
  'verify_model_commitment',
  'get_verified_quote',
  'get_validation_status',
  'get_provider_stake',
  'list_board_posts',
  'get_board_post',
  'create_board_post',
  'flag_board_post',
  'takedown_board_post',
  'list_board_comments',
  'comment_board_post',
  'like_board_post',
  'confirm_board_post',
  'list_board_jobs',
  'get_board_job',
  'create_board_job',
  'bid_board_job',
  'award_board_job',
  'deliver_board_job',
  'pay_board_job',
  'reveal_board_job',
] as const;

const READ_ONLY = new Set([
  'list_models',
  'quote_task',
  'verify_receipt',
  'get_agent_book',
  'get_weekly_book',
  'get_book_export',
  'get_health',
]);

const BOOK_READ = new Set([
  'get_weekly_book',
  'get_book_export',
]);

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}>;

type ToolDef = {
  title?: string;
  description?: string;
  inputSchema?: Record<string, { shape?: unknown } | undefined>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

function captureTools(
  config: Partial<McpConfig>,
  client: Partial<XFuelClient> = {},
): { handlers: Map<string, ToolHandler>; defs: Map<string, ToolDef> } {
  const handlers = new Map<string, ToolHandler>();
  const defs = new Map<string, ToolDef>();
  const fakeServer = {
    registerTool(name: string, def: ToolDef, handler: ToolHandler) {
      handlers.set(name, handler);
      defs.set(name, def);
    },
    async validateToolInput(_tool: unknown, args: unknown) {
      return args;
    },
  };
  const fullConfig: McpConfig = {
    apiUrl: 'https://api.chit402.com',
    apiKey: 'chit402-demo',
    transport: 'stdio',
    port: 3033,
    host: '127.0.0.1',
    ...config,
  };
  registerTools(fakeServer as never, { client: client as XFuelClient, config: fullConfig });
  return { handlers, defs };
}

test('SERVER_VERSION matches package.json and the server name is chit402-mcp', () => {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '../../package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
  assert.equal(SERVER_VERSION, pkg.version);
  assert.equal(SERVER_NAME, 'chit402-mcp');
});

test('exactly the nine tools are registered; removed tools and pay_with_usdc are absent', () => {
  const { handlers } = captureTools({});
  for (const name of CORE_TOOLS) {
    assert.ok(handlers.has(name), `missing tool: ${name}`);
  }
  for (const name of REMOVED_TOOLS) {
    assert.equal(handlers.has(name), false, `removed tool still registered: ${name}`);
  }
  assert.equal(handlers.has('pay_with_usdc'), false);
  assert.equal(handlers.size, CORE_TOOLS.length);
  assert.equal(REMOVED_TOOLS.length, 27);
});

test('tool annotations match read vs paid behavior', () => {
  const { defs } = captureTools({});
  for (const name of CORE_TOOLS) {
    const ann = defs.get(name)?.annotations;
    assert.ok(ann, `missing annotations: ${name}`);
    assert.equal(ann!.openWorldHint, BOOK_READ.has(name) ? false : true, name);
    assert.equal(ann!.destructiveHint, false, name);
    assert.equal(ann!.readOnlyHint, READ_ONLY.has(name), name);
    assert.equal(ann!.idempotentHint, READ_ONLY.has(name), name);
  }
});

test('chat_completions is described as the paid door', () => {
  const { defs } = captureTools({});
  const description = defs.get('chat_completions')?.description ?? '';
  assert.match(description, /\$0\.002/);
  assert.match(description, /x402/);
  assert.match(description, /Base or Solana/);
  assert.match(description, /demo key pays/i);
  assert.doesNotMatch(description, /unmetered/i);
  assert.doesNotMatch(description, /does not spend USDC/i);
  assert.doesNotMatch(description, /spends USDC/);
  assert.match(description, /x402 payment header/);
  assert.match(description, /does not sign a payment/);
  assert.doesNotMatch(description, /\u2014/);
});

test('a payer-key config field does not add pay_with_usdc', () => {
  const { handlers } = captureTools({
    // @ts-expect-error payer-key path is removed
    payerPrivateKey: '0x' + '11'.repeat(32),
  });
  assert.equal(handlers.has('pay_with_usdc'), false);
  assert.equal(handlers.has('register_agent'), true);
});

test('chat_completions forwards messages and surfaces the receipt', async () => {
  const { handlers } = captureTools(
    {},
    {
      chatCompletions: async () =>
        ({
          id: 'chatcmpl-1',
          model: 'akash/meta-llama/Llama-3.3-70B-Instruct',
          choices: [{ message: { role: 'assistant', content: 'Hello there friend today.' } }],
          xfuel: {
            task_id: 'openai-abc',
            verify_url: 'https://api.chit402.com/receipt/openai-abc',
            payment: { rail: 'x402' },
          },
        }) as never,
    },
  );
  const res = await handlers.get('chat_completions')!({
    model: 'xfuel/auto',
    messages: [{ role: 'user', content: 'Say hello in 5 words.' }],
  });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /Hello there friend today/);
  assert.match(res.content[0].text, /rail=x402/);
  assert.doesNotMatch(res.content[0].text, /unmetered/);
  assert.match(res.content[0].text, /task_id=openai-abc/);
  assert.match(res.content[0].text, /Verify\/share: https:\/\/api\.chit402\.com\/receipt\/openai-abc/);
  assert.equal(
    (res.structuredContent as { verify_url?: string }).verify_url,
    'https://api.chit402.com/receipt/openai-abc',
  );
});

test('chat_completions does not report a missing rail as unmetered', async () => {
  const { handlers } = captureTools(
    {},
    {
      chatCompletions: async () =>
        ({
          model: 'xfuel/auto',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          xfuel: { task_id: 'openai-xyz', payment: { rail: 'unmetered' } },
        }) as never,
    },
  );
  const res = await handlers.get('chat_completions')!({
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.match(res.content[0].text, /rail=x402/);
  assert.doesNotMatch(res.content[0].text, /rail=unmetered/);
});

test('verify_receipt requires task_id or verify_url', async () => {
  const { handlers } = captureTools({}, {});
  const res = await handlers.get('verify_receipt')!({});
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /task_id or verify_url/);
});

test('verify_receipt reads task_id from the issuer host, not the configured API', async () => {
  let clientCalled = false;
  const { handlers } = captureTools(
    { apiUrl: 'https://gateway.example' },
    {
      getReceipt: async () => {
        clientCalled = true;
        return {} as never;
      },
    },
  );
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    hosts.push(new URL(String(url)).hostname);
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  try {
    const res = await handlers.get('verify_receipt')!({ task_id: 'paid-1' });
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /verify_receipt\(paid-1\): COULD_NOT_CHECK \(exit 2\)/);
    assert.equal(
      (res.structuredContent as { verify_url?: string }).verify_url,
      'https://api.chit402.com/receipt/paid-1',
    );
    assert.equal(clientCalled, false);
    assert.deepEqual([...new Set(hosts)], ['api.chit402.com']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_agent_book has no budget input and does not send one', async () => {
  const { defs, handlers } = captureTools({ apiKey: '' });
  const schema = defs.get('get_agent_book')?.inputSchema ?? {};
  assert.equal(schema.budget, undefined);
  assert.equal(defs.get('get_agent_book')?.annotations?.readOnlyHint, true);
  assert.doesNotMatch(defs.get('get_agent_book')?.description ?? '', /\$0\.01/);

  const originalFetch = globalThis.fetch;
  let seen: { url: string; body: unknown; redirect: RequestRedirect | undefined } | null = null;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen = { url: String(url), body: JSON.parse(String(init?.body || '{}')), redirect: init?.redirect };
    return new Response(JSON.stringify({
      agent_id: 7,
      limit: 50,
      entries: [],
      totals: { count: 0, usdc_sum: '0', by_rail: {} },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const res = await handlers.get('get_agent_book')!({
      agent_id: 7,
      session: 'held-by-the-founder',
      budget: '10000',
    });
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /agent_id=7/);
    assert.doesNotMatch(res.content[0].text, /held-by-the-founder/);
    assert.ok(seen);
    assert.match(seen!.url, /\/v1\/agents\/7\/book$/);
    assert.deepEqual(seen!.body, { session: 'held-by-the-founder' });
    assert.equal(seen!.redirect, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_agent_book error text does not include the session', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
  try {
    const { handlers } = captureTools({});
    const res = await handlers.get('get_agent_book')!({
      agent_id: 7,
      session: 'session-secret-value',
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /HTTP 401/);
    assert.doesNotMatch(res.content[0].text, /session-secret-value/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('register_agent POSTs agentWallet and refuses redirects when an API key is set', async () => {
  const originalFetch = globalThis.fetch;
  let seen: { url: string; body: unknown; redirect: RequestRedirect | undefined; apiKey: string | null } | null = null;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen = {
      url: String(url),
      body: JSON.parse(String(init?.body || '{}')),
      redirect: init?.redirect,
      apiKey: headers.get('X-API-Key'),
    };
    return new Response(JSON.stringify({ agent_id: 7, agentWallet: '0x' + '11'.repeat(20), validate_score: 100 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const { handlers } = captureTools({ apiKey: 'dummy-partner-key' });
    const res = await handlers.get('register_agent')!({
      agent_wallet: '0x' + '11'.repeat(20),
      task_id: 'task-paid-1',
    });
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /agent_id=7/);
    assert.ok(seen);
    assert.match(seen!.url, /\/v1\/agents\/register$/);
    assert.deepEqual(seen!.body, {
      agentWallet: '0x' + '11'.repeat(20),
      task_id: 'task-paid-1',
    });
    assert.equal(seen!.redirect, 'error');
    assert.equal(seen!.apiKey, 'dummy-partner-key');
    assert.doesNotMatch(res.content[0].text, /dummy-partner-key/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat_completions on 402 says payment was not accepted', async () => {
  const { handlers } = captureTools({}, {
    chatCompletions: async () => {
      throw new XFuelApiError('payment required', 402, 'payment_required');
    },
  });
  const res = await handlers.get('chat_completions')!({
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /No payment was accepted; check the quote and your caps before paying/);
  assert.doesNotMatch(res.content[0].text, /balance|top up|retry/i);
});

test('register_agent refuses redirects even when no API key is set', async () => {
  const originalFetch = globalThis.fetch;
  let redirect: RequestRedirect | undefined;
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    redirect = init?.redirect;
    return new Response(JSON.stringify({ agent_id: 1, agentWallet: '0x' + '11'.repeat(20) }), { status: 200 });
  }) as typeof fetch;
  try {
    const { handlers } = captureTools({ apiKey: '' });
    await handlers.get('register_agent')!({ agent_wallet: '0x' + '11'.repeat(20) });
    assert.equal(redirect, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('quote_task warns when priced_model is null and does not mention a one-cent floor', async () => {
  const { defs, handlers } = captureTools(
    {},
    {
      quoteTask: async () =>
        ({ recommended: 'usdc', default_rail: 'usdc', priced_model: null, rails: {} }) as never,
    },
  );
  const description = defs.get('quote_task')?.description ?? '';
  assert.doesNotMatch(description, /\$0\.01/);
  assert.doesNotMatch(description, /TFUEL/);
  assert.doesNotMatch(description, /\u2014/);
  const res = await handlers.get('quote_task')!({ model: 'definitely/not-a-real-model-xyz' });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /priced_model=null/);
  assert.match(res.content[0].text, /not a real quote/);
  assert.doesNotMatch(res.content[0].text, /\$0\.01/);
  assert.doesNotMatch(res.content[0].text, /TFUEL/);
});
