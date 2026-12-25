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
  bookReadContainsForbiddenWording,
  projectBookExport,
  projectTrust,
  projectWeeklyBook,
  projectWeeklyEntry,
  totalsByTrust,
  validateBookExportInput,
  validateWeeklyBookInput,
} from '../book-read-shared.js';
import {
  projectBookExport as projectBookExportMjs,
  projectWeeklyBook as projectWeeklyBookMjs,
} from '../../shared/book-read.mjs';
import { HttpBookSource } from '../book-source.js';
import {
  BOOK_EXPORT_DESCRIPTION,
  BOOK_READ_ANNOTATIONS,
  WEEKLY_BOOK_DESCRIPTION,
  installBookReadValidation,
  runWeeklyBook,
} from '../book-read-tools.js';

const REFUSAL = 'book_access_refused: possession required or not valid for this agent_id';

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
  assert.deepEqual(projectTrust({ evidence: 'voucher_channel_unsettled' }), {
    trust_tier: 'voucher_unsettled',
    label: 'Voucher channel unsettled',
  });
  assert.deepEqual(projectTrust({ evidence: 'voucher_channel_swept' }), {
    trust_tier: 'voucher_swept',
    label: 'Voucher channel swept',
  });
});

test('voucher pending total stays separate from signed_x402_total and voucher rows do not qualify as signed spend', () => {
  const totals = totalsByTrust([
    { evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } },
    { evidence: 'voucher_channel_unsettled', collected: true, payment: { rail: 'usdc', amount: '6000' } },
    { evidence: 'voucher_channel_swept', collected: true, payment: { rail: 'usdc', amount: '6000' } },
  ], false);
  assert.deepEqual(totals.signed_x402_total, { usdc_atomic: '2000', count: 1 });
  const projected = projectWeeklyBook({
    entries: [{ evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } }],
    voucher_pending_total: '6000',
    voucher_rows: [{
      evidence: 'voucher_channel_unsettled',
      kind: 'voucher_claim',
      network: 'eip155:8453',
      channel_id: '0xabc',
      signed_max_claimable: '6000',
      charged_cumulative_amount: '1500',
      payer: '0xdead',
      session: 'sess-secret',
    }],
    unsettled_summary: { open: 1, expired_unsettled: 0, cancelled: 0, could_not_be_checked: 0, settled_after_open: 0 },
    unsettled_rows: [{ closure_id: 'c1', state: 'open', payer: '0xdead', authorization: { payer: '0xdead', nonce: '1' } }],
  }, {
    agent_id: 7,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-08T00:00:00.000Z',
    limit: 20,
  });
  assert.equal(projected.voucher_pending_total, '6000');
  assert.equal((projected.totals_by_trust as { signed_x402_total: { usdc_atomic: string } }).signed_x402_total.usdc_atomic, '2000');
  assert.ok(Array.isArray(projected.voucher_rows));
  assert.strictEqual((projected.voucher_rows as unknown[]).length, 1);
  const voucher = (projected.voucher_rows as Array<Record<string, unknown>>)[0];
  assert.ok(voucher && typeof voucher === 'object');
  assert.equal(voucher.kind, 'voucher_claim');
  assert.equal(voucher.network, 'eip155:8453');
  assert.equal(voucher.channel_id, '0xabc');
  assert.equal(voucher.signed_max_claimable, '6000');
  assert.equal(voucher.charged_cumulative_amount, '1500');
  assert.equal(voucher.evidence, 'voucher_channel_unsettled');
  assert.equal(voucher.trust_tier, 'voucher_unsettled');
  assert.equal(voucher.payer, undefined);
  assert.equal(voucher.session, undefined);
  assert.equal(voucher.amount, undefined);
  assert.ok(projected.unsettled_summary && typeof projected.unsettled_summary === 'object');
  assert.strictEqual((projected.unsettled_summary as { open: number }).open, 1);
  assert.ok(Array.isArray(projected.unsettled_rows));
  assert.strictEqual((projected.unsettled_rows as unknown[]).length, 1);
  const closure = (projected.unsettled_rows as Array<Record<string, unknown>>)[0];
  assert.ok(closure && typeof closure === 'object');
  assert.equal(closure.closure_id, 'c1');
  assert.equal(closure.payer, undefined);
  assert.equal((closure.authorization as { payer?: string }).payer, undefined);
  assert.equal((closure.authorization as { nonce: string }).nonce, '1');

  const exported = projectBookExport({
    rows: [{ evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } }],
    voucher_pending_total: '6000',
    voucher_rows: [{
      evidence: 'voucher_channel_swept',
      kind: 'channel_sweep',
      network: 'eip155:8453',
      channel_id: '0xabc',
      settled_delta: '6000',
      payout_tx: '0x11',
      claimed_watermark_before: '0',
      claimed_watermark_after: '6000',
      payer: '0xdead',
    }],
    unsettled_summary: { open: 0, expired_unsettled: 1, cancelled: 0, could_not_be_checked: 0, settled_after_open: 0 },
    unsettled_rows: [{ closure_id: 'c2', state: 'expired_unsettled', payer: '0xdead' }],
  }, {
    agent_id: 7,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-08T00:00:00.000Z',
    limit: 50,
  });
  assert.ok(Array.isArray(exported.voucher_rows));
  assert.strictEqual((exported.voucher_rows as unknown[]).length, 1);
  const swept = (exported.voucher_rows as Array<Record<string, unknown>>)[0];
  assert.ok(swept && typeof swept === 'object');
  assert.equal(swept.kind, 'channel_sweep');
  assert.equal(swept.network, 'eip155:8453');
  assert.equal(swept.channel_id, '0xabc');
  assert.equal(swept.settled_delta, '6000');
  assert.equal(swept.claimed_watermark_before, '0');
  assert.equal(swept.claimed_watermark_after, '6000');
  assert.equal(swept.payout_tx, '0x11');
  assert.equal(swept.evidence, 'voucher_channel_swept');
  assert.equal(swept.trust_tier, 'voucher_swept');
  assert.equal(swept.payer, undefined);
  assert.equal(swept.amount, undefined);
  assert.equal(exported.voucher_pending_total, '6000');
  assert.ok(exported.unsettled_summary && typeof exported.unsettled_summary === 'object');
  assert.strictEqual((exported.unsettled_summary as { expired_unsettled: number }).expired_unsettled, 1);
  assert.ok(Array.isArray(exported.unsettled_rows));
  assert.strictEqual((exported.unsettled_rows as unknown[]).length, 1);
  const exportedClosure = (exported.unsettled_rows as Array<Record<string, unknown>>)[0];
  assert.ok(exportedClosure && typeof exportedClosure === 'object');
  assert.equal(exportedClosure.payer, undefined);
  assert.equal(exportedClosure.closure_id, 'c2');
  assert.equal((exported.totals_by_trust as { signed_x402_total: { usdc_atomic: string } }).signed_x402_total.usdc_atomic, '2000');
});

test('acceptance summary and rows project while payer session proof and payer_wallet are stripped', () => {
  const projected = projectWeeklyBook({
    entries: [{ evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } }],
    acceptance_summary: {
      row_count: 1,
      accepted: 1,
      payer: '0xdead',
      session: 'sess-secret',
      proof: 'proof-secret',
      payer_wallet: '0xdead',
    },
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      receipt_ref: 'aa'.repeat(32),
      outcome: 'accept',
      payer: '0xdead',
      session: 'sess-secret',
      proof: 'proof-secret',
      payer_wallet: '0xdead',
      nested: { payer: '0xdead', session: 'sess-secret', proof: 'x', payer_wallet: '0xdead', keep: 'yes' },
    }],
  }, {
    agent_id: 7,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-08T00:00:00.000Z',
    limit: 20,
  });
  assert.ok(projected.acceptance_summary && typeof projected.acceptance_summary === 'object');
  const summary = projected.acceptance_summary as Record<string, unknown>;
  assert.strictEqual(summary.row_count, 1);
  assert.strictEqual(summary.accepted, 1);
  assert.strictEqual(summary.payer, undefined);
  assert.strictEqual(summary.session, undefined);
  assert.strictEqual(summary.proof, undefined);
  assert.strictEqual(summary.payer_wallet, undefined);
  assert.ok(Array.isArray(projected.acceptance_rows));
  assert.strictEqual((projected.acceptance_rows as unknown[]).length, 1);
  const row = (projected.acceptance_rows as Array<Record<string, unknown>>)[0];
  assert.ok(row && typeof row === 'object');
  assert.strictEqual(row.schema, 'chit402.buyer_acceptance.v1');
  assert.strictEqual(row.outcome, 'accept');
  assert.strictEqual(row.payer, undefined);
  assert.strictEqual(row.session, undefined);
  assert.strictEqual(row.proof, undefined);
  assert.strictEqual(row.payer_wallet, undefined);
  assert.ok(row.nested && typeof row.nested === 'object');
  const nested = row.nested as Record<string, unknown>;
  assert.strictEqual(nested.payer, undefined);
  assert.strictEqual(nested.session, undefined);
  assert.strictEqual(nested.proof, undefined);
  assert.strictEqual(nested.payer_wallet, undefined);
  assert.strictEqual(nested.keep, 'yes');

  const exported = projectBookExport({
    rows: [{ evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } }],
    acceptance_summary: { row_count: 1, disputed: 1, payer: '0xdead', session: 's', proof: 'p', payer_wallet: '0xdead' },
    acceptance_rows: [{ schema: 'chit402.buyer_dispute.v1', reason: 'wrong_model', payer: '0xdead', session: 's', proof: 'p', payer_wallet: '0xdead' }],
  }, {
    agent_id: 7,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-08T00:00:00.000Z',
    limit: 50,
  });
  assert.ok(exported.acceptance_summary && typeof exported.acceptance_summary === 'object');
  const exportedSummary = exported.acceptance_summary as Record<string, unknown>;
  assert.strictEqual(exportedSummary.disputed, 1);
  assert.strictEqual(exportedSummary.payer, undefined);
  assert.strictEqual(exportedSummary.session, undefined);
  assert.strictEqual(exportedSummary.proof, undefined);
  assert.strictEqual(exportedSummary.payer_wallet, undefined);
  assert.ok(Array.isArray(exported.acceptance_rows));
  const exportedRow = (exported.acceptance_rows as Array<Record<string, unknown>>)[0];
  assert.ok(exportedRow && typeof exportedRow === 'object');
  assert.strictEqual(exportedRow.reason, 'wrong_model');
  assert.strictEqual(exportedRow.payer, undefined);
  assert.strictEqual(exportedRow.session, undefined);
  assert.strictEqual(exportedRow.proof, undefined);
  assert.strictEqual(exportedRow.payer_wallet, undefined);
});

test('committed book-read.mjs strips private acceptance fields the same way as the TypeScript source', () => {
  const weekly = projectWeeklyBookMjs({
    entries: [{ evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } }],
    acceptance_summary: {
      row_count: 2,
      accepted: 1,
      payer: '0xdead',
      session: 'sess-secret',
      proof: 'proof-secret',
      payer_wallet: '0xdead',
    },
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payer: '0xdead',
      session: 'sess-secret',
      proof: 'proof-secret',
      payer_wallet: '0xdead',
    }],
  }, {
    agent_id: 7,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-08T00:00:00.000Z',
    limit: 20,
  }) as Record<string, unknown>;
  assert.ok(weekly.acceptance_summary && typeof weekly.acceptance_summary === 'object');
  const weeklySummary = weekly.acceptance_summary as Record<string, unknown>;
  assert.strictEqual(weeklySummary.row_count, 2);
  assert.strictEqual(weeklySummary.payer, undefined);
  assert.strictEqual(weeklySummary.session, undefined);
  assert.strictEqual(weeklySummary.proof, undefined);
  assert.strictEqual(weeklySummary.payer_wallet, undefined);
  assert.ok(Array.isArray(weekly.acceptance_rows));
  assert.strictEqual((weekly.acceptance_rows as unknown[]).length, 1);
  const weeklyRow = (weekly.acceptance_rows as Array<Record<string, unknown>>)[0];
  assert.ok(weeklyRow && typeof weeklyRow === 'object');
  assert.strictEqual(weeklyRow.outcome, 'accept');
  assert.strictEqual(weeklyRow.payer, undefined);
  assert.strictEqual(weeklyRow.session, undefined);
  assert.strictEqual(weeklyRow.proof, undefined);
  assert.strictEqual(weeklyRow.payer_wallet, undefined);

  const exported = projectBookExportMjs({
    rows: [{ evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } }],
    acceptance_summary: { row_count: 1, disputed: 1, payer: '0xdead', session: 's', proof: 'p', payer_wallet: '0xdead' },
    acceptance_rows: [{ schema: 'chit402.buyer_dispute.v1', reason: 'wrong_model', payer: '0xdead', session: 's', proof: 'p', payer_wallet: '0xdead' }],
  }, {
    agent_id: 7,
    from: '2026-06-01T00:00:00.000Z',
    to: '2026-06-08T00:00:00.000Z',
    limit: 50,
  }) as Record<string, unknown>;
  assert.ok(exported.acceptance_summary && typeof exported.acceptance_summary === 'object');
  const exportedSummary = exported.acceptance_summary as Record<string, unknown>;
  assert.strictEqual(exportedSummary.disputed, 1);
  assert.strictEqual(exportedSummary.payer, undefined);
  assert.strictEqual(exportedSummary.session, undefined);
  assert.strictEqual(exportedSummary.proof, undefined);
  assert.strictEqual(exportedSummary.payer_wallet, undefined);
  assert.ok(Array.isArray(exported.acceptance_rows));
  const exportedRow = (exported.acceptance_rows as Array<Record<string, unknown>>)[0];
  assert.ok(exportedRow && typeof exportedRow === 'object');
  assert.strictEqual(exportedRow.reason, 'wrong_model');
  assert.strictEqual(exportedRow.payer, undefined);
  assert.strictEqual(exportedRow.session, undefined);
  assert.strictEqual(exportedRow.proof, undefined);
  assert.strictEqual(exportedRow.payer_wallet, undefined);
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
    [{ agent_id: 7, extra: leaked }, 'unknown key'],
  ];
  for (const [args, field] of cases) {
    const weekly = validateWeeklyBookInput(args, NOW);
    assert.equal(weekly.ok, false);
    if (!weekly.ok) {
      assert.match(weekly.message, new RegExp(field));
      assert.doesNotMatch(weekly.message, new RegExp(leaked));
      if (field === 'unknown key') {
        assert.equal(weekly.message, 'unknown key is not an allowed input');
        assert.doesNotMatch(weekly.message, /extra/);
      }
      if (field === 'session') {
        assert.equal(weekly.message, 'session is not allowed in tool arguments');
      }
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
    assert.equal(bookReadContainsForbiddenWording(description), false);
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
      assert.match(seen!.url, /limit=20/);
      assert.doesNotMatch(seen!.url, /limit=50/);
      const query = new URL(seen!.url).searchParams;
      const fromMs = Date.parse(query.get('from') || '');
      const toMs = Date.parse(query.get('to') || '');
      assert.equal(toMs - fromMs, 7 * 24 * 60 * 60 * 1000);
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
      assert.equal(bookReadContainsForbiddenWording(blob), false);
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
      assert.equal(bookReadContainsForbiddenWording(res), false);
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
    assert.equal(missing.content[0].text, REFUSAL);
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
          assert.equal(res.content[0].text, REFUSAL);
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
        assert.equal(res.content[0].text, REFUSAL);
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
        const sessionResult = await client.callTool({
          name,
          arguments: { agent_id: 7, session: secret },
        });
        const sessionText = JSON.stringify(sessionResult);
        assert.equal(sessionResult.isError, true);
        assert.match(sessionText, /session is not allowed in tool arguments/);
        assert.doesNotMatch(sessionText, new RegExp(secret));

        const unknown = 'SEKRIT_abc123XYZ';
        const unknownResult = await client.callTool({
          name,
          arguments: { agent_id: 7, [unknown]: secret },
        });
        const unknownText = JSON.stringify(unknownResult);
        assert.equal(unknownResult.isError, true);
        assert.match(unknownText, /unknown key is not an allowed input/);
        assert.doesNotMatch(unknownText, new RegExp(unknown));
        assert.doesNotMatch(unknownText, new RegExp(secret));

        const badAgent = await client.callTool({
          name,
          arguments: { agent_id: secret, session: secret, budget: secret },
        });
        const badText = JSON.stringify(badAgent);
        assert.equal(badAgent.isError, true);
        assert.doesNotMatch(badText, new RegExp(secret));
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

test('installBookReadValidation fails when the SDK hook is missing', () => {
  assert.throws(
    () => installBookReadValidation({} as never),
    /book-read validation hook missing: validateToolInput/,
  );
});

test('validators reject non-positive agent_id, out-of-range limits, and bad windows', () => {
  for (const agent_id of [0, -1, 7.5]) {
    const weekly = validateWeeklyBookInput({ agent_id }, NOW);
    assert.equal(weekly.ok, false);
    if (!weekly.ok) assert.equal(weekly.message, 'agent_id must be a positive integer');
    const exported = validateBookExportInput({ agent_id }, NOW);
    assert.equal(exported.ok, false);
  }
  for (const limit of [0, 51]) {
    const weekly = validateWeeklyBookInput({ agent_id: 7, limit }, NOW);
    assert.equal(weekly.ok, false);
    if (!weekly.ok) assert.equal(weekly.message, 'limit must be an integer from 1 to 50');
  }
  for (const limit of [0, 101]) {
    const exported = validateBookExportInput({ agent_id: 7, limit }, NOW);
    assert.equal(exported.ok, false);
    if (!exported.ok) assert.equal(exported.message, 'limit must be an integer from 1 to 100');
  }
  const inverted = validateWeeklyBookInput({
    agent_id: 7,
    from: '2026-06-15T12:00:00Z',
    to: '2026-06-14T12:00:00Z',
  }, NOW);
  assert.equal(inverted.ok, false);
  if (!inverted.ok) assert.equal(inverted.message, 'from must be less than or equal to to');

  const tooLong = validateWeeklyBookInput({
    agent_id: 7,
    from: '2026-01-01T00:00:00Z',
    to: '2026-04-02T00:00:00Z',
  }, NOW);
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.equal(tooLong.message, 'to must be within 90 days of from');

  const badDate = validateWeeklyBookInput({
    agent_id: 7,
    from: '2026-02-30T00:00:00Z',
  }, NOW);
  assert.equal(badDate.ok, false);
  if (!badDate.ok) assert.equal(badDate.message, 'from must be an RFC 3339 UTC instant ending in Z');

  const defaults = validateWeeklyBookInput({ agent_id: 7 }, NOW);
  assert.equal(defaults.ok, true);
  if (defaults.ok) {
    assert.equal(defaults.value.limit, 20);
    assert.equal(Date.parse(defaults.value.to) - Date.parse(defaults.value.from), 7 * 24 * 60 * 60 * 1000);
  }
  const exportDefaults = validateBookExportInput({ agent_id: 7 }, NOW);
  assert.equal(exportDefaults.ok, true);
  if (exportDefaults.ok) assert.equal(exportDefaults.value.limit, 50);
});

test('provider_match is read from nested receipt.verified_with', () => {
  assert.deepEqual(
    projectTrust({
      evidence: 'openrouter_reported',
      receipt: { verified_with: 'openrouter_generation_api' },
    }),
    {
      trust_tier: 'reported_unverified',
      label: 'Reported via OpenRouter Broadcast (unverified)',
      provider_match: 'openrouter_generation_api',
    },
  );
});

test('collected false rows stay uncollected and stay out of signed_x402_total', () => {
  const row = {
    evidence: 'collected',
    collected: false,
    payment: { rail: 'usdc', amount: '2000' },
  };
  const projected = projectWeeklyEntry(row);
  assert.equal(projected.collected, false);
  const totals = totalsByTrust([row], false);
  assert.deepEqual(totals.signed_x402_total, { usdc_atomic: '0', count: 0 });
  assert.equal(totals.other_rows_count, 1);
});

test('non-integer amount strings are not added to signed totals', () => {
  const totals = totalsByTrust([
    { evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '12.5' } },
    { evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: 'abc' } },
    { evidence: 'collected', collected: true, payment: { rail: 'usdc', amount: '2000' } },
  ], false);
  assert.deepEqual(totals.signed_x402_total, { usdc_atomic: '2000', count: 3 });
});

test('truncation uses coverage.truncated alone, receipts vs returned, and equal counts stay window', () => {
  const input = {
    agent_id: 7,
    from: '2026-06-08T12:00:00.000Z',
    to: '2026-06-15T12:00:00.000Z',
    limit: 20,
  };
  const coverageOnly = projectWeeklyBook(weeklyBody({
    coverage: { truncated: true },
    summary: {
      from: input.from,
      to: input.to,
      spend_atomic: '2000',
    },
  }), input);
  assert.equal(coverageOnly.entries_truncated, true);
  assert.equal((coverageOnly.totals_by_trust as { scope: string }).scope, 'returned_entries');

  const receiptsAhead = projectWeeklyBook(weeklyBody({
    coverage: { truncated: false },
    summary: {
      ...(weeklyBody().summary as object),
      receipts: 4,
    },
  }), input);
  assert.equal(receiptsAhead.entries_truncated, true);
  assert.equal((receiptsAhead.totals_by_trust as { scope: string }).scope, 'returned_entries');

  const equal = projectWeeklyBook(weeklyBody({
    coverage: { truncated: false },
    summary: {
      ...(weeklyBody().summary as object),
      receipts: 1,
    },
  }), input);
  assert.equal(equal.entries_truncated, false);
  assert.equal((equal.totals_by_trust as { scope: string }).scope, 'window');

  const exportCoverageOnly = projectBookExport(exportBody({
    coverage: { truncated: true },
  }), { ...input, limit: 50 });
  assert.equal(exportCoverageOnly.rows_truncated, true);
  assert.equal((exportCoverageOnly.totals_by_trust as { scope: string }).scope, 'returned_entries');

  const exportUniverseAhead = projectBookExport(exportBody({
    coverage: { truncated: false, universe_count: 4 },
  }), { ...input, limit: 50 });
  assert.equal(exportUniverseAhead.rows_truncated, true);

  const exportEqual = projectBookExport(exportBody({
    coverage: { truncated: false, universe_count: 1 },
  }), { ...input, limit: 50 });
  assert.equal(exportEqual.rows_truncated, false);
  assert.equal((exportEqual.totals_by_trust as { scope: string }).scope, 'window');
});

test('allowlisted summary, coverage, totals, and payee drop injected secrets', () => {
  const input = {
    agent_id: 7,
    from: '2026-06-08T12:00:00.000Z',
    to: '2026-06-15T12:00:00.000Z',
    limit: 20,
  };
  const weekly = projectWeeklyBook(weeklyBody({
    summary: {
      ...(weeklyBody().summary as object),
      payer_wallet: '0xdead',
      allowance: { remaining: '1' },
      policy: { kill_switch: true },
      top_payees: [{ payee: { payer_wallet: '0xdead' }, spend_atomic: '1', payments: 1, nano_payments: 0 }],
    },
    entries: [
      {
        ...(weeklyBody().entries as Array<Record<string, unknown>>)[0],
        payee: { payer_wallet: '0xdead', allowance: '1', policy: 'x' },
      },
    ],
  }), input);
  const weeklyBlob = JSON.stringify(weekly);
  assert.doesNotMatch(weeklyBlob, /payer_wallet|allowance|policy/);
  assert.equal((weekly.entries as Array<{ payee: unknown }>)[0].payee, null);
  assert.equal((weekly.summary as { spend_atomic: string }).spend_atomic, '2000');

  const exported = projectBookExport(exportBody({
    coverage: {
      truncated: false,
      universe_count: 1,
      payer_wallet: '0xdead',
      allowance: '1',
      policy: { kill_switch: true },
      issuer_signature: {
        alg: 'ES256',
        typ: 'chit402-coverage+jws',
        payload_version: 1,
        jws: 'header.payload.sig',
        kid: 'issuer-1',
        issuer_jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'issuer-1', payer_wallet: '0xdead' },
        payer_wallet: '0xdead',
        allowance: '1',
        policy: { kill_switch: true },
      },
    },
    totals: {
      count: 1,
      usdc_sum: '2000',
      by_rail: { usdc: { count: 1, amount: '2000', payer_wallet: '0xdead' } },
      payer_wallet: '0xdead',
      allowance: '1',
      policy: { kill_switch: true },
    },
  }), { ...input, limit: 50 });
  const exportBlob = JSON.stringify(exported);
  assert.doesNotMatch(exportBlob, /payer_wallet|allowance|policy/);
  assert.equal((exported.totals as { usdc_sum: string }).usdc_sum, '2000');
  const signature = (exported.coverage as { issuer_signature: { jws: string; kid: string } }).issuer_signature;
  assert.equal(signature.jws, 'header.payload.sig');
  assert.equal(signature.kid, 'issuer-1');
});

test('gateway 404 returns the literal uniform refusal', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
    try {
      const { handlers } = captureTools();
      for (const name of ['get_weekly_book', 'get_book_export'] as const) {
        const res = await handlers.get(name)!({ agent_id: 7 });
        assert.equal(res.isError, true);
        assert.equal(res.content[0].text, 'book_access_refused: possession required or not valid for this agent_id');
        assert.equal(res.structuredContent, undefined);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('unreadable JSON and array JSON bodies are tool errors, not refusals', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    const { handlers } = captureTools();
    try {
      globalThis.fetch = (async () => new Response('{', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
      const badJson = await handlers.get('get_weekly_book')!({ agent_id: 7 });
      assert.equal(badJson.isError, true);
      assert.match(badJson.content[0].text, /unreadable response/);
      assert.doesNotMatch(badJson.content[0].text, /book_access_refused/);
      assert.equal(badJson.structuredContent, undefined);

      globalThis.fetch = (async () => new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
      const arrayBody = await handlers.get('get_book_export')!({ agent_id: 7 });
      assert.equal(arrayBody.isError, true);
      assert.match(arrayBody.content[0].text, /unreadable response/);
      assert.doesNotMatch(arrayBody.content[0].text, /book_access_refused/);
      assert.equal(arrayBody.structuredContent, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('runWeeklyBook rejects invalid input without fetching', async () => {
  let called = false;
  const source = {
    async readWeekly() {
      called = true;
      return { status: 200, body: weeklyBody() };
    },
    async exportJson() {
      called = true;
      return { status: 200, body: exportBody() };
    },
  };
  const res = await runWeeklyBook(source, { agent_id: 'nope' }, TOKEN);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /agent_id must be a positive integer/);
  assert.doesNotMatch(res.content[0].text, /nope/);
  assert.equal(called, false);
});

test('network failure is a tool error and never a possession refusal', async () => {
  await withToken(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof fetch;
    try {
      const { handlers } = captureTools();
      for (const name of ['get_weekly_book', 'get_book_export'] as const) {
        const res = await handlers.get(name)!({ agent_id: 7 });
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /request failed/);
        assert.doesNotMatch(res.content[0].text, /book_access_refused/);
        assert.doesNotMatch(res.content[0].text, /ECONNREFUSED/);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('whitespace-only book token is a uniform refusal with zero fetches', async () => {
  const saved402 = process.env.CHIT402_BOOK_TOKEN;
  const saved = process.env.CHIT_BOOK_TOKEN;
  process.env.CHIT402_BOOK_TOKEN = '   ';
  delete process.env.CHIT_BOOK_TOKEN;
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const { handlers } = captureTools();
    for (const name of ['get_weekly_book', 'get_book_export'] as const) {
      const res = await handlers.get(name)!({ agent_id: 7 });
      assert.equal(res.isError, true);
      assert.equal(res.content[0].text, 'book_access_refused: possession required or not valid for this agent_id');
      assert.equal(res.structuredContent, undefined);
    }
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (saved402 === undefined) delete process.env.CHIT402_BOOK_TOKEN;
    else process.env.CHIT402_BOOK_TOKEN = saved402;
    if (saved === undefined) delete process.env.CHIT_BOOK_TOKEN;
    else process.env.CHIT_BOOK_TOKEN = saved;
  }
});

test('internal CR or LF in the book token never appears in tool output', async () => {
  const tokens = ['tokLINE1_secret\nLINE2', 'tokLINE1_secret\rLINE2'];
  const saved402 = process.env.CHIT402_BOOK_TOKEN;
  const saved = process.env.CHIT_BOOK_TOKEN;
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    throw new Error('Headers.append: "tokLINE1_secret" is an invalid header value.');
  }) as typeof fetch;
  try {
    const { handlers } = captureTools();
    for (const token of tokens) {
      process.env.CHIT402_BOOK_TOKEN = token;
      delete process.env.CHIT_BOOK_TOKEN;
      for (const name of ['get_weekly_book', 'get_book_export'] as const) {
        const res = await handlers.get(name)!({ agent_id: 7 });
        const blob = JSON.stringify(res);
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /book_token_invalid: CHIT402_BOOK_TOKEN is not a valid header value/);
        assert.doesNotMatch(blob, /tokLINE1_secret/);
        assert.doesNotMatch(blob, /LINE2/);
        assert.equal(res.structuredContent, undefined);
      }
    }
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (saved402 === undefined) delete process.env.CHIT402_BOOK_TOKEN;
    else process.env.CHIT402_BOOK_TOKEN = saved402;
    if (saved === undefined) delete process.env.CHIT_BOOK_TOKEN;
    else process.env.CHIT_BOOK_TOKEN = saved;
  }
});
