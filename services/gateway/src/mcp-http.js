/**
 * Hosted read-only MCP endpoint: POST /mcp.
 *
 * Mounted only when CHIT_MCP_HTTP_ENABLED is 'true' or '1'. Session comes
 * from Authorization: Bearer or X-XFuel-Session. Tool arguments never carry
 * a session. Book reads stay in-process. Receipt checks load the gateway's
 * own public JSON and never loop back over HTTP.
 */
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  BOOK_ACCESS_REFUSED,
  BOOK_EXPORT_JSON_SCHEMA,
  WEEKLY_BOOK_JSON_SCHEMA,
  formatBookExportText,
  formatWeeklyBookText,
  projectBookExport,
  projectWeeklyBook,
  totalsByTrust,
  validateBookExportInput,
  validateWeeklyBookInput,
} from '../../../packages/mcp/shared/book-read.mjs';
import { checkReceiptInput } from '../../../packages/verify/dist/check-input.js';
import { privateNoStore } from './private-read.js';
import { selectBookWindow } from './export-coverage.js';
import logger from './logger.js';

export const MCP_HTTP_PATH = '/mcp';
export const MCP_JSON_LIMIT = '64kb';
export const MCP_RATE_MAX = 60;
export const MCP_VERIFY_RATE_MAX = 15;
export const MCP_VERIFY_DEADLINE_MS = 10_000;
export const MCP_METHOD_NOT_ALLOWED =
  'Method not allowed (stateless server; use POST /mcp)';
export const MCP_FORBIDDEN_HOST = 'Forbidden host';
export const CANONICAL_ISSUER_ORIGIN = 'https://api.chit402.com';
export const ISSUER_RECEIPT_HOSTS = Object.freeze(['api.chit402.com', 'api.xfuel.app']);

const RECEIPT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BOOK_READ_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const VERIFY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const SESSION_RULE =
  'Session goes in the Authorization Bearer header or the X-XFuel-Session header. Never put the session in tool arguments, the query string, or chat.';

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

export const VERIFY_RECEIPT_DESCRIPTION = `Check one receipt with chit402-verify, the same check the CLI runs
(signature, key window, payment and payer, public log, anchor). The receipt is
loaded from this gateway's public receipt store. verify_url must name an issuer
host (api.chit402.com; api.xfuel.app URLs are read as api.chit402.com). Any other
host, a redirect, credentials, an IP address, a port or a non-https URL is
refused before any lookup.

Args:
  - task_id (preferred) or verify_url: one required. verify_url must be
    https://api.chit402.com/receipt/<id> or https://api.xfuel.app/receipt/<id>.

Returns { result, exit_code, reason, message, scope, receipt_id, task_id, verify_url, checks, verifier }.
result is VERIFIED (exit 0), INVALID (exit 1) or COULD_NOT_CHECK (exit 2).
scope "public" means the public attestation verified: amount, payee, tx and log
position; the payer is not claimed.`;

let liveMcpInstances = 0;

export function mcpHttpLiveCount() {
  return liveMcpInstances;
}

export function mcpHttpEnabled(env = process.env) {
  return env.CHIT_MCP_HTTP_ENABLED === 'true' || env.CHIT_MCP_HTTP_ENABLED === '1';
}

export function isMcpHttpPath(req) {
  return req?.path === MCP_HTTP_PATH;
}

function headerString(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

function jsonRpcError(res, status, code, message, extraHeaders = {}) {
  for (const [name, value] of Object.entries(extraHeaders)) {
    res.set(name, value);
  }
  return res.status(status).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

function hostnameOf(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return '';
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon !== -1 && trimmed.indexOf(':') === colon) return trimmed.slice(0, colon);
  return trimmed;
}

function isLoopbackHost(name) {
  return name === 'localhost' || name === '127.0.0.1' || name === '::1';
}

export function allowedMcpHosts({ publicHosts = [], publicBaseUrl = null } = {}) {
  const hosts = new Set(['api.chit402.com', 'api.xfuel.app']);
  for (const host of publicHosts) {
    const name = hostnameOf(String(host || ''));
    if (name) hosts.add(name);
  }
  if (publicBaseUrl) {
    try {
      const name = hostnameOf(new URL(publicBaseUrl).host);
      if (name) hosts.add(name);
    } catch {
      // ignore a malformed PUBLIC_BASE_URL
    }
  }
  return hosts;
}

export function isAllowedMcpHost(hostHeader, allowedHosts) {
  const name = hostnameOf(hostHeader);
  if (!name) return false;
  if (isLoopbackHost(name)) return true;
  return allowedHosts.has(name);
}

export function originForbidden(originHeader) {
  if (originHeader == null) return false;
  const origin = String(originHeader).trim();
  if (origin === '') return false;
  return true;
}

export function readBookSession(req) {
  const headers = req?.headers || {};
  const auth = headerString(headers.authorization);
  const xf = headerString(headers['x-xfuel-session']);
  let bearer = null;
  if (typeof auth === 'string' && auth !== '') {
    const match = /^Bearer\s+(\S(?:.*\S)?)\s*$/i.exec(auth);
    if (!match) return { ok: false, session: '', conflict: true };
    bearer = match[1];
  }
  const sessionHeader = typeof xf === 'string' && xf !== '' ? xf : null;
  if (bearer && sessionHeader && bearer !== sessionHeader) {
    return { ok: false, session: '', conflict: true };
  }
  const session = bearer || sessionHeader || '';
  return { ok: session !== '', session, conflict: false };
}

export function bookSessionPresent(session) {
  return typeof session === 'string' && session.trim() !== '';
}

export function bookTokenHeaderSafe(session) {
  if (typeof session !== 'string' || session === '') return false;
  for (let i = 0; i < session.length; i++) {
    const code = session.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
    if (code >= 0x80 && code <= 0x9f) return false;
    if (code > 0xff) return false;
  }
  return true;
}

function refuseBook() {
  return {
    content: [{ type: 'text', text: BOOK_ACCESS_REFUSED }],
    isError: true,
  };
}

function failTool(message) {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

function okTool(structured, summary) {
  const json = JSON.stringify(structured, null, 2);
  const text = summary ? `${summary}\n\n${json}` : json;
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
  };
}

function isRefusalStatus(status) {
  return status === 401 || status === 403 || status === 404;
}

function applyWindowTotals(projected, universe, truncated) {
  if (!Array.isArray(universe)) return projected;
  projected.totals_by_trust = totalsByTrust(universe, truncated === true);
  return projected;
}

export class InProcessBookSource {
  constructor(deps) {
    this.deps = deps;
  }

  session() {
    return typeof this.deps.getSession === 'function' ? this.deps.getSession() : '';
  }

  markRefusal() {
    if (typeof this.deps.onPossessionFailure === 'function') this.deps.onPossessionFailure();
  }

  async readWeekly(params) {
    const session = this.session();
    const claim = {
      session,
      limit: params.limit,
      from: params.from,
      to: params.to,
    };
    const gate = this.deps.gateBookRead(params.agent_id, claim, {
      ledger: this.deps.ledger,
      verify: this.deps.verify,
    });
    if (gate.status !== 200) {
      this.markRefusal();
      return { status: gate.status, body: null };
    }
    const result = await this.deps.readAgentBook(params.agent_id, claim, this.deps.bookReadDeps(true));
    if (result.body == null) {
      if (isRefusalStatus(result.status)) this.markRefusal();
      return { status: result.status, body: null, universe: null };
    }
    let universe = null;
    try {
      const selected = await selectBookWindow(this.deps.ledger, Number(params.agent_id), {
        limit: params.limit,
        from: params.from,
        to: params.to,
      });
      universe = Array.isArray(selected?.universe) ? selected.universe : null;
    } catch {
      universe = null;
    }
    return { status: 200, body: result.body, universe };
  }

  async exportJson(params) {
    const session = this.session();
    const claim = {
      session,
      limit: params.limit,
      format: 'json',
      from: params.from,
      to: params.to,
      evidence: params.evidence,
    };
    const gate = this.deps.gateBookRead(params.agent_id, claim, {
      ledger: this.deps.ledger,
      verify: this.deps.verify,
    });
    if (gate.status !== 200) {
      this.markRefusal();
      return { status: gate.status, body: null };
    }
    const result = await this.deps.exportAgentBook(params.agent_id, claim, this.deps.exportDeps());
    if (result.body == null || typeof result.body !== 'object') {
      if (isRefusalStatus(result.status)) this.markRefusal();
      return { status: result.status, body: null, universe: null };
    }
    let universe = null;
    try {
      const selected = await selectBookWindow(this.deps.ledger, Number(params.agent_id), {
        limit: params.limit,
        from: params.from,
        to: params.to,
        evidence: params.evidence || null,
      });
      universe = Array.isArray(selected?.universe) ? selected.universe : null;
    } catch {
      universe = null;
    }
    return { status: 200, body: result.body, universe };
  }
}

function finishBookRead(tool, result, project, format) {
  if (isRefusalStatus(result.status)) return refuseBook();
  if (result.status !== 200) return failTool(`${tool} HTTP ${result.status}`);
  if (result.body == null) return failTool(`${tool} returned an unreadable response`);
  const projected = project(result.body);
  return okTool(projected, format(projected));
}

export async function runWeeklyBook(source, args, session) {
  const parsed = validateWeeklyBookInput(args ?? {});
  if (!parsed.ok) {
    if (String(parsed.message).startsWith('agent_id ')) {
      source.markRefusal?.();
      return refuseBook();
    }
    return failTool(parsed.message);
  }
  if (!bookSessionPresent(session) || !bookTokenHeaderSafe(session)) {
    source.markRefusal?.();
    return refuseBook();
  }
  try {
    const result = await source.readWeekly(parsed.value);
    return finishBookRead(
      'get_weekly_book',
      result,
      (body) => {
        const projected = projectWeeklyBook(body, parsed.value);
        return applyWindowTotals(projected, result.universe, projected.entries_truncated);
      },
      formatWeeklyBookText,
    );
  } catch {
    return failTool('get_weekly_book request failed');
  }
}

export async function runBookExport(source, args, session) {
  const parsed = validateBookExportInput(args ?? {});
  if (!parsed.ok) {
    if (String(parsed.message).startsWith('agent_id ')) {
      source.markRefusal?.();
      return refuseBook();
    }
    return failTool(parsed.message);
  }
  if (!bookSessionPresent(session) || !bookTokenHeaderSafe(session)) {
    source.markRefusal?.();
    return refuseBook();
  }
  try {
    const result = await source.exportJson(parsed.value);
    return finishBookRead(
      'get_book_export',
      result,
      (body) => {
        const projected = projectBookExport(body, parsed.value);
        return applyWindowTotals(projected, result.universe, projected.rows_truncated);
      },
      formatBookExportText,
    );
  } catch {
    return failTool('get_book_export request failed');
  }
}

export function receiptTarget(args = {}) {
  if (args.task_id != null && args.task_id !== '') {
    const id = String(args.task_id);
    if (!RECEIPT_ID.test(id)) return { ok: false, reason: 'task_id is not a receipt id' };
    return { ok: true, id, url: `${CANONICAL_ISSUER_ORIGIN}/receipt/${id}` };
  }
  if (args.verify_url == null || args.verify_url === '') {
    return { ok: false, reason: 'verify_receipt requires task_id or verify_url' };
  }
  const raw = String(args.verify_url);
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'verify_url is not a URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'verify_url must be https' };
  if (url.username || url.password) return { ok: false, reason: 'verify_url must not carry credentials' };
  if (url.port !== '') return { ok: false, reason: 'verify_url must not name a port' };
  const host = url.hostname.toLowerCase();
  if (!ISSUER_RECEIPT_HOSTS.includes(host)) {
    return { ok: false, reason: 'verify_url host is not an issuer host' };
  }
  const match = /^\/receipt\/([^/]+?)(?:\.json)?\/?$/.exec(url.pathname);
  if (!match || !RECEIPT_ID.test(match[1])) {
    return { ok: false, reason: 'verify_url is not a receipt URL' };
  }
  const id = match[1];
  return { ok: true, id, url: `${CANONICAL_ISSUER_ORIGIN}/receipt/${id}` };
}

function verifyLabel(exitCode) {
  if (exitCode === 0) return 'VERIFIED';
  if (exitCode === 1) return 'INVALID';
  return 'COULD_NOT_CHECK';
}

function couldNotCheck(target, reason, message) {
  return {
    result: 'COULD_NOT_CHECK',
    exit_code: 2,
    reason,
    message,
    scope: null,
    receipt_id: null,
    task_id: target?.id ?? null,
    verify_url: target?.id ? `${CANONICAL_ISSUER_ORIGIN}/receipt/${target.id}` : null,
    checks: null,
    verifier: null,
  };
}

function mapVerifyOutcome(outcome, target) {
  const verdict = outcome.verdict;
  const exit_code = outcome.report === 'stderr' ? 1 : verdict.exit_code;
  const reason = outcome.report === 'stderr' ? (outcome.reason || 'unreadable') : verdict.reason;
  const result = verifyLabel(exit_code);
  return {
    result,
    exit_code,
    reason,
    message: outcome.report === 'stderr' ? (outcome.message || verdict.message) : verdict.message,
    scope: verdict.result === 'verified_public' ? 'public' : (exit_code === 0 ? 'full' : null),
    receipt_id: verdict.receipt_id,
    task_id: target.id,
    verify_url: `${CANONICAL_ISSUER_ORIGIN}/receipt/${target.id}`,
    checks: verdict.checks,
    verifier: verdict.verifier,
  };
}

export function withDeadline(promise, ms, signal) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('verify deadline');
      err.code = 'DEADLINE';
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) {
      const err = new Error('aborted');
      err.code = 'ABORTED';
      reject(err);
      return;
    }
    signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.code = 'ABORTED';
      reject(err);
    }, { once: true });
  });
  return Promise.race([promise, timeout, aborted]).finally(() => clearTimeout(timer));
}

export async function runVerifyReceipt(args, deps) {
  const target = receiptTarget(args);
  if (!target.ok) return failTool(target.reason);
  const deadlineMs = Number(deps.deadlineMs) > 0 ? Number(deps.deadlineMs) : MCP_VERIFY_DEADLINE_MS;
  try {
    const outcome = await withDeadline((async () => {
      const loaded = await deps.loadPublicReceiptJson(target.id);
      if (loaded == null) return { unavailable: true };
      const json = typeof loaded === 'string' ? loaded : JSON.stringify(loaded);
      const check = deps.checkReceiptInput || checkReceiptInput;
      return { unavailable: false, outcome: await check(json, { publicInput: true }) };
    })(), deadlineMs, deps.signal);
    if (outcome.unavailable) {
      const structured = couldNotCheck(target, 'receipt_unavailable', 'The receipt could not be loaded.');
      return okTool(structured, `verify_receipt(${target.id}): COULD_NOT_CHECK (exit 2), reason receipt_unavailable`);
    }
    const structured = mapVerifyOutcome(outcome.outcome, target);
    const summary =
      `verify_receipt(${target.id}): ${structured.result} (exit ${structured.exit_code})` +
      (structured.reason ? `, reason ${structured.reason}` : '') +
      (structured.scope === 'public' ? ', public scope: amount, payee, tx, log position; payer not claimed' : '');
    return okTool(structured, summary);
  } catch (err) {
    if (err && (err.code === 'DEADLINE' || err.code === 'ABORTED')) {
      const structured = couldNotCheck(target, 'timeout', 'The receipt check did not finish before the deadline.');
      return okTool(structured, `verify_receipt(${target.id}): COULD_NOT_CHECK (exit 2), reason timeout`);
    }
    return failTool('verify_receipt request failed');
  }
}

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
  evidence: z.string().optional().describe('Optional evidence filter. Must be an allowed evidence value.'),
}).strict();

const verifyReceiptInputSchema = z.object({
  task_id: z.string().min(1).optional().describe('Receipt id from chat_completions or another paid call'),
  verify_url: z.string().url().optional().describe('Issuer receipt URL (alternative to task_id)'),
}).strict();

function unknownKeyMessage(key) {
  if (key === 'session') return 'session is not allowed in tool arguments';
  if (key === 'budget') return 'budget is not allowed in tool arguments';
  if (key === 'cap') return 'cap is not allowed in tool arguments';
  if (key === 'Y') return 'Y is not allowed in tool arguments';
  return 'unknown key is not an allowed input';
}

export function validateVerifyReceiptInput(args) {
  if (args == null) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, message: 'input must be an object' };
  }
  const allowed = new Set(['task_id', 'verify_url']);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return { ok: false, message: unknownKeyMessage(key) };
  }
  if (args.task_id !== undefined && (typeof args.task_id !== 'string' || args.task_id === '')) {
    return { ok: false, message: 'task_id must be a receipt id' };
  }
  if (args.verify_url !== undefined && (typeof args.verify_url !== 'string' || args.verify_url === '')) {
    return { ok: false, message: 'verify_url must be a URL' };
  }
  if ((args.task_id == null || args.task_id === '') && (args.verify_url == null || args.verify_url === '')) {
    return { ok: false, message: 'verify_receipt requires task_id or verify_url' };
  }
  return { ok: true, value: { task_id: args.task_id, verify_url: args.verify_url } };
}

export function installHostedValidation(server) {
  const host = server;
  if (typeof host.validateToolInput !== 'function') {
    throw new Error('book-read validation hook missing: validateToolInput');
  }
  const original = host.validateToolInput.bind(server);
  host.validateToolInput = async (tool, args, toolName) => {
    if (toolName === 'get_weekly_book') {
      const parsed = validateWeeklyBookInput(args ?? {});
      if (!parsed.ok) {
        if (String(parsed.message).startsWith('agent_id ')) return args ?? {};
        throw new Error(parsed.message);
      }
      return parsed.value;
    }
    if (toolName === 'get_book_export') {
      const parsed = validateBookExportInput(args ?? {});
      if (!parsed.ok) {
        if (String(parsed.message).startsWith('agent_id ')) return args ?? {};
        throw new Error(parsed.message);
      }
      return parsed.value;
    }
    if (toolName === 'verify_receipt') {
      const parsed = validateVerifyReceiptInput(args ?? {});
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.value;
    }
    return original(tool, args, toolName);
  };
}

export function buildHostedServer(ctx) {
  const server = new McpServer(
    { name: 'chit402-mcp', version: '0.6.0' },
    { instructions: 'Chit402 hosted MCP. Read-only tools: get_weekly_book, get_book_export, verify_receipt.' },
  );
  const getSession = () => ctx.getSession();
  const source = new InProcessBookSource({
    ...ctx.book,
    getSession,
    onPossessionFailure: ctx.onPossessionFailure,
  });

  server.registerTool(
    'get_weekly_book',
    {
      title: 'Get weekly book',
      description: WEEKLY_BOOK_DESCRIPTION,
      inputSchema: weeklyBookInputSchema,
      annotations: { title: 'Get weekly book', ...BOOK_READ_ANNOTATIONS },
    },
    async (args) => runWeeklyBook(source, args, getSession()),
  );
  server.registerTool(
    'get_book_export',
    {
      title: 'Get book export',
      description: BOOK_EXPORT_DESCRIPTION,
      inputSchema: bookExportInputSchema,
      annotations: { title: 'Get book export', ...BOOK_READ_ANNOTATIONS },
    },
    async (args) => runBookExport(source, args, getSession()),
  );
  server.registerTool(
    'verify_receipt',
    {
      title: 'Verify receipt',
      description: VERIFY_RECEIPT_DESCRIPTION,
      inputSchema: verifyReceiptInputSchema,
      annotations: { title: 'Verify receipt', ...VERIFY_ANNOTATIONS },
    },
    async (args) => runVerifyReceipt(args, {
      loadPublicReceiptJson: ctx.loadPublicReceiptJson,
      checkReceiptInput: ctx.checkReceiptInput,
      deadlineMs: ctx.deadlineMs,
      signal: ctx.signal,
    }),
  );
  installHostedValidation(server);
  void WEEKLY_BOOK_JSON_SCHEMA;
  void BOOK_EXPORT_JSON_SCHEMA;
  return server;
}

export function createMcpCleanup({ abort, transport, server, onClosed } = {}) {
  let closed = false;
  const cleanup = async () => {
    if (closed) return false;
    closed = true;
    try { abort?.abort(); } catch { /* already aborted */ }
    try { await transport?.close(); } catch { /* already closed */ }
    try { await server?.close(); } catch { /* already closed */ }
    if (typeof onClosed === 'function') onClosed();
    return true;
  };
  cleanup.closed = () => closed;
  return cleanup;
}

export function bindMcpTeardown(req, res, cleanup) {
  const abortIfOpen = () => {
    if (req?.aborted) void cleanup();
  };
  req?.on?.('aborted', abortIfOpen);
  req?.on?.('close', abortIfOpen);
  res?.on?.('close', () => { void cleanup(); });
}

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'anon';
}

function retryAfterSeconds(limiter, key) {
  const info = limiter.info(key);
  return Math.max(1, Math.ceil((info.resetMs || 1000) / 1000));
}

function recordHit(limiter, key) {
  if (limiter.allow(key)) return;
  const hits = limiter.buckets.get(key) || [];
  hits.push(Date.now());
  limiter.buckets.set(key, hits);
}

function isVerifyCall(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (body.method !== 'tools/call') return false;
  return body.params && body.params.name === 'verify_receipt';
}

function stripCors(res) {
  res.removeHeader('Access-Control-Allow-Origin');
  res.removeHeader('Access-Control-Allow-Headers');
  res.removeHeader('Access-Control-Allow-Methods');
  res.removeHeader('Access-Control-Expose-Headers');
  res.removeHeader('Access-Control-Allow-Credentials');
  res.removeHeader('Access-Control-Max-Age');
}

/**
 * Mount POST /mcp when the feature flag is on. Flag off installs nothing.
 */
export function mountMcpHttp(app, options = {}) {
  if (!mcpHttpEnabled(options.env || process.env)) return false;

  const RateLimiter = options.RateLimiter;
  if (typeof RateLimiter !== 'function') {
    throw new Error('mountMcpHttp requires RateLimiter');
  }
  const windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : 60_000;
  const maxHits = Number(options.maxHits) > 0 ? Number(options.maxHits) : MCP_RATE_MAX;
  const verifyMax = Number(options.verifyMaxHits) > 0 ? Number(options.verifyMaxHits) : MCP_VERIFY_RATE_MAX;
  const deadlineMs = Number(options.deadlineMs) > 0 ? Number(options.deadlineMs) : MCP_VERIFY_DEADLINE_MS;
  const limiter = new RateLimiter(windowMs, maxHits);
  const verifyLimiter = new RateLimiter(windowMs, verifyMax);
  const allowedHosts = allowedMcpHosts({
    publicHosts: options.publicHosts || [],
    publicBaseUrl: options.publicBaseUrl || null,
  });

  const chain = express.Router();
  chain.use(privateNoStore({ vary: ['Authorization'] }));
  chain.use((_req, res, next) => {
    stripCors(res);
    const originalWriteHead = res.writeHead;
    res.writeHead = function patchedWriteHead(...args) {
      stripCors(this);
      return originalWriteHead.apply(this, args);
    };
    next();
  });
  chain.use((req, res, next) => {
    const host = headerString(req.headers.host);
    const origin = headerString(req.headers.origin);
    if (!isAllowedMcpHost(host, allowedHosts) || originForbidden(origin)) {
      return jsonRpcError(res, 403, -32003, MCP_FORBIDDEN_HOST);
    }
    next();
  });

  chain.options('/mcp', (_req, res) => {
    stripCors(res);
    return res.sendStatus(204);
  });
  chain.options('/', (_req, res) => {
    stripCors(res);
    return res.sendStatus(204);
  });
  chain.get('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, MCP_METHOD_NOT_ALLOWED, { Allow: 'POST' }));
  chain.get('/', (_req, res) => jsonRpcError(res, 405, -32000, MCP_METHOD_NOT_ALLOWED, { Allow: 'POST' }));
  chain.delete('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, MCP_METHOD_NOT_ALLOWED, { Allow: 'POST' }));
  chain.delete('/', (_req, res) => jsonRpcError(res, 405, -32000, MCP_METHOD_NOT_ALLOWED, { Allow: 'POST' }));

  const parseJson = express.json({ limit: MCP_JSON_LIMIT });
  const parseMcpJson = (req, res, next) => {
    parseJson(req, res, (err) => {
      if (err) {
        if (err.type === 'entity.too.large') {
          return jsonRpcError(res, 413, -32000, 'Payload too large');
        }
        return jsonRpcError(res, 400, -32700, 'Parse error');
      }
      next();
    });
  };
  chain.post('/mcp', parseMcpJson);
  chain.post('/', parseMcpJson);
  chain.post('/mcp', (req, res) => {
    void handleMcpPost(req, res);
  });
  chain.post('/', (req, res) => {
    void handleMcpPost(req, res);
  });
  const methodNotAllowed = (_req, res) => jsonRpcError(res, 405, -32000, MCP_METHOD_NOT_ALLOWED, {
    Allow: 'POST, OPTIONS',
  });
  chain.all('/mcp', methodNotAllowed);
  chain.all('/', methodNotAllowed);

  async function handleMcpPost(req, res) {
    if (Array.isArray(req.body)) {
      return jsonRpcError(res, 400, -32600, 'Invalid Request');
    }
    const ip = clientIp(req);
    if (!limiter.allow(ip)) {
      return jsonRpcError(res, 429, -32000, 'Rate limit exceeded', {
        'Retry-After': String(retryAfterSeconds(limiter, ip)),
      });
    }
    if (isVerifyCall(req.body) && !verifyLimiter.allow(ip)) {
      return jsonRpcError(res, 429, -32000, 'Rate limit exceeded', {
        'Retry-After': String(retryAfterSeconds(verifyLimiter, ip)),
      });
    }

    const sessionState = readBookSession(req);
    req.mcpSession = sessionState.conflict ? '' : sessionState.session;
    req.mcpPossessionFailed = sessionState.conflict === true;

    const abort = new AbortController();
    const server = buildHostedServer({
      getSession: () => req.mcpSession || '',
      onPossessionFailure: () => {
        req.mcpPossessionFailed = true;
      },
      book: options.book,
      loadPublicReceiptJson: options.loadPublicReceiptJson,
      checkReceiptInput: options.checkReceiptInput,
      deadlineMs,
      signal: abort.signal,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    liveMcpInstances += 1;
    const cleanup = createMcpCleanup({
      abort,
      transport,
      server,
      onClosed: () => {
        liveMcpInstances = Math.max(0, liveMcpInstances - 1);
      },
    });
    bindMcpTeardown(req, res, cleanup);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : 'mcp error' }, 'MCP request error');
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal server error');
    } finally {
      if (req.mcpPossessionFailed) recordHit(limiter, ip);
      await cleanup();
    }
  }

  app.use((req, res, next) => {
    if (req.path !== MCP_HTTP_PATH) return next();
    return chain(req, res, next);
  });
  app.locals.mcpHttp = {
    liveCount: mcpHttpLiveCount,
    limiter,
    verifyLimiter,
  };
  return true;
}
