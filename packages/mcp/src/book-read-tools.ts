/**
 * Read-only MCP tools for the weekly book view and JSON audit export.
 *
 * Session is never a tool argument. Stdio reads CHIT402_BOOK_TOKEN
 * (fallback CHIT_BOOK_TOKEN). Hosted MCP (PR 2) sends the session header.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpConfig } from './config.js';
import { resolveBookToken } from './config.js';
import { ok, fail } from './format.js';
import {
  BOOK_ACCESS_REFUSED,
  formatBookExportText,
  formatWeeklyBookText,
  projectBookExport,
  projectWeeklyBook,
  validateBookExportInput,
  validateWeeklyBookInput,
  type BookExportInput,
  type WeeklyBookInput,
} from './book-read-shared.js';
import {
  BOOK_TOKEN_INVALID,
  HttpBookSource,
  bookSessionPresent,
  bookTokenHeaderSafe,
  type BookSource,
} from './book-source.js';

export const BOOK_READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const SESSION_RULE =
  'Session goes in the X-XFuel-Session header (hosted) or the CHIT402_BOOK_TOKEN env var (stdio). Never put the session in tool arguments or chat.';

export const WEEKLY_BOOK_DESCRIPTION = `POST /v1/agents/:agent_id/book?view=weekly. Read-only weekly spend book for one agent_id.
${SESSION_RULE}
Reported OpenRouter rows appear only when the OpenRouter book was bound to the agent_id at creation. Unbound orb_ books are not reachable by agent_id session in v1.
Does not set or clear a budget. Not a public index.

Args:
  - agent_id (required): positive integer
  - from / to (optional): RFC 3339 UTC ending in Z. Range at most 90 days. When both are absent, the window is the rolling last 7 days ending now.
  - limit (optional): integer 1..50, default 20.

Returns projected entries with trust_tier and label, totals_by_trust (USDC atomic and USD micro stay in separate fields), and caps.`;

export const BOOK_EXPORT_DESCRIPTION = `GET /v1/agents/:agent_id/book/export?format=json. Read-only JSON audit pack for one agent_id.
${SESSION_RULE}
Reported OpenRouter rows appear only when the OpenRouter book was bound to the agent_id at creation. Unbound orb_ books are not reachable by agent_id session in v1.
Does not set or clear a budget. Not a public index.

Args:
  - agent_id (required): positive integer
  - from / to (optional): RFC 3339 UTC ending in Z. Range at most 90 days. When both are absent, the window is the rolling last 7 days ending now.
  - limit (optional): integer 1..100, default 50.
  - evidence (optional): allowed book evidence filter.

Returns schema chit402.book_audit.v1 with projected rows, coverage, totals, and totals_by_trust.`;

const weeklyBookInputSchema = z.object({
  agent_id: z.number().int().positive().describe('Positive integer agent_id from register_agent'),
  from: z.string().optional().describe('Optional RFC 3339 UTC instant ending in Z'),
  to: z.string().optional().describe('Optional RFC 3339 UTC instant ending in Z. Range with from is at most 90 days.'),
  limit: z.number().int().min(1).max(50).optional().describe('Last-N rows. Default 20, hard max 50.'),
}).strict();

const bookExportInputSchema = z.object({
  agent_id: z.number().int().positive().describe('Positive integer agent_id from register_agent'),
  from: z.string().optional().describe('Optional RFC 3339 UTC instant ending in Z'),
  to: z.string().optional().describe('Optional RFC 3339 UTC instant ending in Z. Range with from is at most 90 days.'),
  limit: z.number().int().min(1).max(100).optional().describe('Last-N rows. Default 50, hard max 100.'),
  evidence: z.string().optional().describe('Optional evidence filter. Must be an allowed book evidence value.'),
}).strict();

function refuse() {
  return {
    content: [{ type: 'text' as const, text: BOOK_ACCESS_REFUSED }],
    isError: true as const,
  };
}

function isRefusalStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

/** Stdio reads the process book token. HTTP callers must not inherit it. */
export function bookSessionForTransport(config: McpConfig): string {
  if (config.transport !== 'stdio') return '';
  return resolveBookToken();
}

function finishBookRead(
  tool: 'get_weekly_book' | 'get_book_export',
  result: { status: number; body: Record<string, unknown> | null },
  project: (body: Record<string, unknown>) => Record<string, unknown>,
  format: (projected: Record<string, unknown>) => string,
): ReturnType<typeof ok> | ReturnType<typeof fail> | ReturnType<typeof refuse> {
  if (isRefusalStatus(result.status)) return refuse();
  if (result.status !== 200) return fail(`${tool} HTTP ${result.status}`);
  if (result.body == null) return fail(`${tool} returned an unreadable response`);
  const projected = project(result.body);
  return ok(projected, format(projected));
}

type ValidateToolInput = (
  tool: { inputSchema?: unknown },
  args: unknown,
  toolName: string,
) => Promise<unknown>;

/**
 * Replace the SDK Zod validator for the two book-read tools. The default
 * handler can put Zod issue payloads on the error path; those payloads may
 * include the raw input. Shared validators return a fixed field+rule message.
 */
export function installBookReadValidation(server: McpServer): void {
  const host = server as unknown as { validateToolInput?: ValidateToolInput };
  if (typeof host.validateToolInput !== 'function') {
    throw new Error('book-read validation hook missing: validateToolInput');
  }
  const original = host.validateToolInput.bind(server);
  host.validateToolInput = async (tool, args, toolName) => {
    if (toolName === 'get_weekly_book') {
      const parsed = validateWeeklyBookInput(args ?? {});
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.value;
    }
    if (toolName === 'get_book_export') {
      const parsed = validateBookExportInput(args ?? {});
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.value;
    }
    return original(tool, args, toolName);
  };
}

export async function runWeeklyBook(
  source: BookSource,
  args: unknown,
  session: string = resolveBookToken(),
): Promise<ReturnType<typeof ok> | ReturnType<typeof fail> | ReturnType<typeof refuse>> {
  const parsed = validateWeeklyBookInput(args ?? {});
  if (!parsed.ok) return fail(parsed.message);
  if (!bookSessionPresent(session)) return refuse();
  if (!bookTokenHeaderSafe(session)) return fail(BOOK_TOKEN_INVALID);
  try {
    const result = await source.readWeekly(parsed.value);
    return finishBookRead(
      'get_weekly_book',
      result,
      (body) => projectWeeklyBook(body, parsed.value),
      formatWeeklyBookText,
    );
  } catch {
    return fail('get_weekly_book request failed');
  }
}

export async function runBookExport(
  source: BookSource,
  args: unknown,
  session: string = resolveBookToken(),
): Promise<ReturnType<typeof ok> | ReturnType<typeof fail> | ReturnType<typeof refuse>> {
  const parsed = validateBookExportInput(args ?? {});
  if (!parsed.ok) return fail(parsed.message);
  if (!bookSessionPresent(session)) return refuse();
  if (!bookTokenHeaderSafe(session)) return fail(BOOK_TOKEN_INVALID);
  try {
    const result = await source.exportJson(parsed.value);
    return finishBookRead(
      'get_book_export',
      result,
      (body) => projectBookExport(body, parsed.value),
      formatBookExportText,
    );
  } catch {
    return fail('get_book_export request failed');
  }
}

export function registerBookReadTools(
  server: McpServer,
  config: McpConfig,
  source?: BookSource,
): void {
  const getSession = () => bookSessionForTransport(config);
  const bookSource = source ?? new HttpBookSource(config, getSession);

  server.registerTool(
    'get_weekly_book',
    {
      title: 'Get weekly book',
      description: WEEKLY_BOOK_DESCRIPTION,
      inputSchema: weeklyBookInputSchema,
      annotations: { title: 'Get weekly book', ...BOOK_READ_ANNOTATIONS },
    },
    async (args) => runWeeklyBook(bookSource, args, getSession()),
  );

  server.registerTool(
    'get_book_export',
    {
      title: 'Get book export',
      description: BOOK_EXPORT_DESCRIPTION,
      inputSchema: bookExportInputSchema,
      annotations: { title: 'Get book export', ...BOOK_READ_ANNOTATIONS },
    },
    async (args) => runBookExport(bookSource, args, getSession()),
  );

  installBookReadValidation(server);
}

export type { WeeklyBookInput, BookExportInput };
