import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { XFuelClient } from 'xfuel-sdk';
import type { McpConfig } from '../config.js';
import { resolveBookToken } from '../config.js';
import { registerTools } from '../tools.js';
import { buildServer } from '../server.js';
import {
  BOOK_ACCESS_REFUSED,
  projectTrust,
  totalsByTrust,
  validateBookExportInput,
  validateWeeklyBookInput,
} from '../book-read-shared.js';
import { HttpBookSource } from '../book-source.js';
import {
  BOOK_EXPORT_DESCRIPTION,
  BOOK_READ_ANNOTATIONS,
  WEEKLY_BOOK_DESCRIPTION,
} from '../book-read-tools.js';

const TOKEN = 'book-session-token-value';
const NOW = Date.parse('2026-06-15T12:00:00.000Z');

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}>;

type ToolDef = {
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

function captureTools(config: Partial<McpConfig> = {}): {
  handlers: Map<string, ToolHandler>;
  defs: Map<string, ToolDef>;
} {
  const handlers = new Map<string, ToolHandler>();
  const defs = new Map<string, ToolDef>();
  const fakeServer = {
    registerTool(name: string, def: ToolDef, handler: ToolHandler) {
      handlers.set(name, handler);
      defs.set(name, def);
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
  registerTools(fakeServer as never, { client: {} as XFuelClient, config: fullConfig });
  return { handlers, defs };
}

function withToken<T>(fn: () => T | Promise<T>): Promise<T> {
  const saved402 = process.env.CHIT402_BOOK_TOKEN;
  const saved = process.env.CHIT_BOOK_TOKEN;
  process.env.CHIT402_BOOK_TOKEN = TOKEN;
  delete process.env.CHIT_BOOK_TOKEN;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (saved402 === undefined) delete process.env.CHIT402_BOOK_TOKEN;
      else process.env.CHIT402_BOOK_TOKEN = saved402;
      if (saved === undefined) delete process.env.CHIT_BOOK_TOKEN;
      else process.env.CHIT_BOOK_TOKEN = saved;
    });
}

function weeklyBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent_id: 7,
    limit: 20,
    entries: [
      {
        task_id: 'paid-1',
        evidence: 'collected',
        collected: true,
        collected_at: '2026-06-14T12:00:00.000Z',
        payment: { ref: '0xabc', rail: 'usdc', amount: '2000', chain: 'base' },
        route: { hub: 'akash', model: 'xfuel/auto' },
        payee: 'akash',
        verify_url: 'https://api.chit402.com/receipt/paid-1',
        payer_wallet: '0x' + '11'.repeat(20),
        attested_by: 'issuer',
        attestation_note: 'secret note',
        book_chain: 'hidden',
      },
    ],
    totals: { count: 1, usdc_sum: '2000', by_rail: { usdc: { count: 1, amount: '2000' } } },
    summary: {
      from: '2026-06-08T12:00:00.000Z',
      to: '2026-06-15T12:00:00.000Z',
      spend_atomic: '2000',
      payments: 1,
      vendors_paid: 1,
      receipts: 1,
      receipts_verified: 1,
      verified_percent: 100,
    },
    window: 'prepaid_ceiling',
    cap: null,
    spent: '2000',
    remaining: null,
    allowance: { remaining: '1' },
    private_spend: { enabled: true },
    intents: { a: 1 },
    policy: { kill_switch: false },
    coverage: { truncated: false, universe_count: 1 },
    ...overrides,
  };
}

function exportBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'chit402.book_audit.v1',
    agent_id: 7,
    exported_at: '2026-06-15T12:00:00.000Z',
    row_count: 1,
    coverage: { truncated: false, universe_count: 1 },
    totals: { count: 1, usdc_sum: '2000', by_rail: {} },
    policy: { daily_cap: '1' },
    attestation_note: 'On-chain attestation is payment.ref',
    rows: [
      {
        task_id: 'paid-1',
        seq: 1,
        prev_hash: 'aa',
        row_hash: 'bb',
        evidence: 'collected',
        collected_at: '2026-06-14T12:00:00.000Z',
        hub: 'akash',
        model: 'xfuel/auto',
        amount: '2000',
        payment_ref: '0xabc',
        rail: 'usdc',
        verify_url: 'https://api.chit402.com/receipt/paid-1',
        explorer_url: 'https://basescan.org/tx/0xabc',
        receipt_lane: { settled_by: 'receipt' },
        payer_wallet: '0x' + '11'.repeat(20),
        attested_by: 'issuer',
      },
    ],
    ...overrides,
  };
}

test('trust-tier projection covers collected, foreign, openrouter, provider_match, and other rows', () => {
  assert.deepEqual(projectTrust({ evidence: 'collected' }), {
    trust_tier: 'issuer_signed',
    label: 'Chit402 gateway receipt, issuer-signed',
  });
  assert.deepEqual(projectTrust({ evidence: 'foreign_ingest' }), {
    trust_tier: 'issuer_signed',
    label: 'Foreign x402 payment, issuer-signed book row',
  });
  assert.deepEqual(projectTrust({ evidence: 'openrouter_reported' }), {
    trust_tier: 'reported_unverified',
    label: 'Reported via OpenRouter Broadcast (unverified)',
  });
  assert.deepEqual(
    projectTrust({ evidence: 'openrouter_reported', verified_with: 'openrouter_generation_api' }),
    {
      trust_tier: 'reported_unverified',
      label: 'Reported via OpenRouter Broadcast (unverified)',
      provider_match: 'openrouter_generation_api',
    },
  );
  for (const evidence of ['UNVERIFIED', 'policy_blocked', 'refund_owed', 'board_stamp', 'inflow_claimed']) {
    assert.deepEqual(projectTrust({ evidence }), { trust_tier: 'not_spend', label: evidence });
  }
});

test('totals_by_trust never blends USDC atomic with USD micro and matches signed spend', () => {
  const totals = totalsByTrust([
    { evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } },
    { evidence: 'foreign_ingest', collected: true, payment: { rail: 'nano', amount: '9' } },
    { evidence: 'collected', collected: true, payment: { rail: 'unmetered', amount: '50' } },
    { evidence: 'openrouter_reported', payment: { rail: 'reported', amount: '1500' }, verified_with: 'openrouter_generation_api' },
    { evidence: 'openrouter_reported', payment: { rail: 'reported', amount: '500' } },
    { evidence: 'policy_blocked', collected: false },
  ], false);
  assert.deepEqual(totals.signed_x402_total, { usdc_atomic: '2000', count: 2 });
  assert.deepEqual(totals.reported_openrouter_total, {
    usd_micro: '2000',
    count: 2,
    provider_matched_count: 1,
  });
  assert.equal(totals.other_rows_count, 2);
  assert.equal(totals.scope, 'window');
  assert.equal('combined_total' in totals, false);
});

test('validation errors name the field and never echo the raw value', () => {
  const leaked = 'super-secret-session-value';
  const cases: Array<[unknown, string]> = [
    [{ agent_id: leaked }, 'agent_id'],
    [{ agent_id: 7, session: leaked }, 'session'],
    [{ agent_id: 7, budget: leaked }, 'budget'],
    [{ agent_id: 7, cap: leaked }, 'cap'],
    [{ agent_id: 7, Y: leaked }, 'Y'],
    [{ agent_id: 7, limit: leaked }, 'limit'],
    [{ agent_id: 7, from: leaked }, 'from'],
    [{ agent_id: 7, to: leaked }, 'to'],
    [{ agent_id: 7, extra: leaked }, 'extra'],
  ];
  for (const [args, field] of cases) {
    const weekly = validateWeeklyBookInput(args, NOW);
    assert.equal(weekly.ok, false);
    if (!weekly.ok) {
      assert.match(weekly.message, new RegExp(field));
      assert.doesNotMatch(weekly.message, new RegExp(leaked));
    }
    const exported = validateBookExportInput(
      field === 'extra' ? args : { ...(args as object), ...(field === 'limit' ? {} : {}) },
      NOW,
    );
    assert.equal(exported.ok, false);
    if (!exported.ok) {
      assert.doesNotMatch(exported.message, new RegExp(leaked));
    }
  }
  const badEvidence = validateBookExportInput({ agent_id: 7, evidence: leaked }, NOW);
  assert.equal(badEvidence.ok, false);
  if (!badEvidence.ok) {
    assert.match(badEvidence.message, /evidence/);
    assert.doesNotMatch(badEvidence.message, new RegExp(leaked));
  }
});

test('weekly and export descriptions state the session rule and OpenRouter bind requirement', () => {
  const { defs } = captureTools();
  for (const name of ['get_weekly_book', 'get_book_export'] as const) {
    const def = defs.get(name);
    assert.ok(def);
    assert.deepEqual(
      {
        readOnlyHint: def!.annotations?.readOnlyHint,
        destructiveHint: def!.annotations?.destructiveHint,
        idempotentHint: def!.annotations?.idempotentHint,
        openWorldHint: def!.annotations?.openWorldHint,
      },
      BOOK_READ_ANNOTATIONS,
    );
    const description = def!.description ?? '';
    assert.match(description, /X-XFuel-Session/);
    assert.match(description, /CHIT402_BOOK_TOKEN/);
    assert.match(description, /Never put the session in tool arguments or chat/);
    assert.match(description, /bound to the agent_id at creation/);
    assert.match(description, /orb_/);
    assert.doesNotMatch(description, /witnessed|attested/i);
  }
  assert.equal(WEEKLY_BOOK_DESCRIPTION.includes('session'), true);
  assert.equal(BOOK_EXPORT_DESCRIPTION.includes('session'), true);
});

test('get_weekly_book sends X-XFuel-Session and never puts session, budget, cap, or Y on the wire', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    let seen: {
      url: string;
      method: string | undefined;
      body: unknown;
      session: string | null;
      redirect: RequestRedirect | undefined;
    } | null = null;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen = {
        url: String(url),
        method: init?.method,
        body: JSON.parse(String(init?.body || '{}')),
        session: headers.get('X-XFuel-Session'),
        redirect: init?.redirect,
      };
      return new Response(JSON.stringify(weeklyBody()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { handlers } = captureTools({ apiKey: '' });
      const res = await handlers.get('get_weekly_book')!({ agent_id: 7 });
      assert.equal(res.isError, undefined);
      assert.ok(seen);
      assert.equal(seen!.method, 'POST');
      assert.match(seen!.url, /\/v1\/agents\/7\/book\?/);
      assert.match(seen!.url, /view=weekly/);
      assert.doesNotMatch(seen!.url, /session=/);
      assert.doesNotMatch(seen!.url, /budget=/);
      assert.deepEqual(seen!.body, { view: 'weekly' });
      assert.equal(seen!.session, TOKEN);
      assert.equal(seen!.redirect, 'error');
      const structured = res.structuredContent!;
      assert.equal(structured.view, 'weekly');
      assert.equal((structured.summary as { spend_atomic: string }).spend_atomic, '2000');
      assert.equal(
        (structured.totals_by_trust as { signed_x402_total: { usdc_atomic: string } }).signed_x402_total.usdc_atomic,
        '2000',
      );
      const blob = JSON.stringify(res);
      assert.doesNotMatch(blob, /payer_wallet|allowance|private_spend|intents|policy|attested_by|attestation_note|book_chain/);
      assert.doesNotMatch(blob, /witnessed|attested/i);
      assert.doesNotMatch(res.content[0].text, /usd_micro=.*usdc_atomic=.*\+|combined/i);
      assert.doesNotMatch(blob, new RegExp(TOKEN));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('get_book_export GETs format=json with the session header', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    let seen: { url: string; method: string | undefined; session: string | null; body: unknown } | null = null;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen = {
        url: String(url),
        method: init?.method,
        session: headers.get('X-XFuel-Session'),
        body: init?.body ?? null,
      };
      return new Response(JSON.stringify(exportBody()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { handlers } = captureTools({ apiKey: '' });
      const res = await handlers.get('get_book_export')!({ agent_id: 7, evidence: 'collected' });
      assert.equal(res.isError, undefined);
      assert.ok(seen);
      assert.equal(seen!.method, 'GET');
      assert.match(seen!.url, /\/v1\/agents\/7\/book\/export\?/);
      assert.match(seen!.url, /format=json/);
      assert.match(seen!.url, /evidence=collected/);
      assert.doesNotMatch(seen!.url, /session=/);
      assert.equal(seen!.session, TOKEN);
      assert.equal(seen!.body, null);
      assert.equal(res.structuredContent?.schema, 'chit402.book_audit.v1');
      const blob = JSON.stringify(res.structuredContent);
      assert.doesNotMatch(blob, /payer_wallet|policy|attested_by|attestation_note/);
      assert.doesNotMatch(JSON.stringify(res), /witnessed|attested/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('missing session, 401, 403, and malformed gateway agent refusal are uniform', async () => {
  const { handlers } = captureTools();
  const saved402 = process.env.CHIT402_BOOK_TOKEN;
  const saved = process.env.CHIT_BOOK_TOKEN;
  delete process.env.CHIT402_BOOK_TOKEN;
  delete process.env.CHIT_BOOK_TOKEN;
  try {
    const missing = await handlers.get('get_weekly_book')!({ agent_id: 7 });
    assert.equal(missing.isError, true);
    assert.equal(missing.content[0].text, BOOK_ACCESS_REFUSED);
    assert.equal(missing.structuredContent, undefined);
  } finally {
    if (saved402 === undefined) delete process.env.CHIT402_BOOK_TOKEN;
    else process.env.CHIT402_BOOK_TOKEN = saved402;
    if (saved === undefined) delete process.env.CHIT_BOOK_TOKEN;
    else process.env.CHIT_BOOK_TOKEN = saved;
  }

  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const status of [401, 403]) {
        globalThis.fetch = (async () => new Response('', { status })) as typeof fetch;
        for (const name of ['get_weekly_book', 'get_book_export'] as const) {
          const res = await handlers.get(name)!({ agent_id: 99 });
          assert.equal(res.isError, true);
          assert.equal(res.content[0].text, BOOK_ACCESS_REFUSED);
          assert.equal(res.structuredContent, undefined);
          assert.doesNotMatch(res.content[0].text, /99|exist|unknown|HTTP/i);
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('handler validation errors do not echo secrets for either book-read tool', async () => {
  await withToken(async () => {
    const { handlers } = captureTools();
    const secret = 'do-not-echo-this-secret';
    for (const name of ['get_weekly_book', 'get_book_export'] as const) {
      for (const args of [
        { agent_id: secret },
        { agent_id: 7, session: secret },
        { agent_id: 7, budget: secret },
        { agent_id: 7, cap: secret },
        { agent_id: 7, Y: secret },
        { agent_id: 7, limit: secret },
        { agent_id: 7, from: secret },
        { agent_id: 7, to: secret },
      ]) {
        const res = await handlers.get(name)!(args as Record<string, unknown>);
        assert.equal(res.isError, true);
        assert.doesNotMatch(res.content[0].text, new RegExp(secret));
        assert.equal(res.structuredContent, undefined);
      }
    }
  });
});

test('truncation sets totals_by_trust.scope to returned_entries for both tools', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes('/book/export')) {
        return new Response(JSON.stringify(exportBody({
          coverage: { truncated: true, universe_count: 9 },
          rows: exportBody().rows,
        })), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify(weeklyBody({
        coverage: { truncated: true, universe_count: 9 },
        summary: {
          ...(weeklyBody().summary as object),
          receipts: 9,
          spend_atomic: '9000',
        },
      })), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const { handlers } = captureTools();
      const weekly = await handlers.get('get_weekly_book')!({ agent_id: 7 });
      assert.equal(weekly.structuredContent?.entries_truncated, true);
      assert.equal(
        (weekly.structuredContent?.totals_by_trust as { scope: string }).scope,
        'returned_entries',
      );
      const exported = await handlers.get('get_book_export')!({ agent_id: 7 });
      assert.equal(exported.structuredContent?.rows_truncated, true);
      assert.equal(
        (exported.structuredContent?.totals_by_trust as { scope: string }).scope,
        'returned_entries',
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('openrouter provider_match is projected and omitted sensitive fields stay off export rows', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify(weeklyBody({
      entries: [
        {
          task_id: 'or-1',
          evidence: 'openrouter_reported',
          collected: false,
          collected_at: '2026-06-14T12:00:00.000Z',
          payment: { ref: 'openrouter:x', rail: 'reported', amount: '1500' },
          verified_with: 'openrouter_generation_api',
          attested_by: 'book_holder_report',
          payee: 'openrouter',
          verify_url: 'https://api.chit402.com/receipt/or-1',
        },
      ],
      summary: {
        ...(weeklyBody().summary as object),
        spend_atomic: '0',
        receipts: 1,
      },
    })), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    try {
      const { handlers } = captureTools();
      const res = await handlers.get('get_weekly_book')!({ agent_id: 7 });
      const entry = (res.structuredContent?.entries as Array<Record<string, unknown>>)[0];
      assert.equal(entry.trust_tier, 'reported_unverified');
      assert.equal(entry.provider_match, 'openrouter_generation_api');
      assert.equal(entry.label, 'Reported via OpenRouter Broadcast (unverified)');
      assert.equal('attested_by' in entry, false);
      const totals = res.structuredContent?.totals_by_trust as {
        reported_openrouter_total: { usd_micro: string; provider_matched_count: number };
        signed_x402_total: { usdc_atomic: string };
      };
      assert.equal(totals.reported_openrouter_total.usd_micro, '1500');
      assert.equal(totals.reported_openrouter_total.provider_matched_count, 1);
      assert.equal(totals.signed_x402_total.usdc_atomic, '0');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('HttpBookSource is the stdio book source and resolveBookToken is used', () => {
  assert.equal(typeof HttpBookSource, 'function');
  assert.equal(typeof resolveBookToken, 'function');
});

test('unreadable gateway bodies are not reported as possession refusal', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    const { handlers } = captureTools();
    try {
      globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch;
      const emptyOk = await handlers.get('get_weekly_book')!({ agent_id: 7 });
      assert.equal(emptyOk.isError, true);
      assert.match(emptyOk.content[0].text, /unreadable response/);
      assert.doesNotMatch(emptyOk.content[0].text, /book_access_refused/);

      globalThis.fetch = (async () => new Response('<html>nope</html>', { status: 502 })) as typeof fetch;
      const htmlErr = await handlers.get('get_book_export')!({ agent_id: 7 });
      assert.equal(htmlErr.isError, true);
      assert.match(htmlErr.content[0].text, /HTTP 502/);
      assert.doesNotMatch(htmlErr.content[0].text, /book_access_refused/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('HTTP transport does not reuse the stdio book token', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const { handlers } = captureTools({ transport: 'http' });
      for (const name of ['get_weekly_book', 'get_book_export'] as const) {
        const res = await handlers.get(name)!({ agent_id: 7 });
        assert.equal(res.isError, true);
        assert.equal(res.content[0].text, BOOK_ACCESS_REFUSED);
        assert.equal(res.structuredContent, undefined);
      }
      assert.equal(called, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('SDK tool calls for book-read validation never echo the raw input', async () => {
  await withToken(async () => {
    const server = buildServer({
      apiUrl: 'https://api.chit402.com',
      apiKey: '',
      transport: 'stdio',
      port: 3033,
      host: '127.0.0.1',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'book-read-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const secret = 'sdk-leak-secret-value';
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name).sort();
      assert.equal(names.includes('get_weekly_book'), true);
      assert.equal(names.includes('get_book_export'), true);
      assert.equal(listed.tools.length, 9);

      for (const name of ['get_weekly_book', 'get_book_export']) {
        const result = await client.callTool({
          name,
          arguments: { agent_id: secret, session: secret, budget: secret },
        });
        const text = JSON.stringify(result);
        assert.doesNotMatch(text, new RegExp(secret));
        assert.equal(result.isError, true);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
