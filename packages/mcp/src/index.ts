#!/usr/bin/env node
/**
 * chit402-mcp: Model Context Protocol server for Chit402.
 *
 * Tools: chat_completions, list_models, quote_task, verify_receipt,
 * register_agent, get_agent_book, get_weekly_book, get_book_export, get_health.
 * stdio for local clients, streamable HTTP for remote use.
 *
 * IMPORTANT: on stdio, stdout is the JSON-RPC channel. All logging must go to
 * stderr (console.error). Do not console.log on stdio. Never log API keys
 * or book sessions.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  isAllowedHttpHost,
  isAllowedOrigin,
  parseArgs,
  helpText,
  publicApiUrl,
  redactSecrets,
  resolveBookToken,
  SERVER_NAME,
  SERVER_VERSION,
  type McpConfig,
} from './config.js';
import { buildServer } from './server.js';
import { buildServerCard } from './server-card.js';

/**
 * Constant-time bearer compare. Both sides are hashed to sha256 first, so a
 * length mismatch does not return early and the compare is not case-folded.
 */
export function bearerMatches(presented: string, expected: string): boolean {
  const left = createHash('sha256').update(presented).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

function logError(config: McpConfig, label: string, err: unknown): void {
  const raw = err instanceof Error ? err.message : String(err);
  const text = redactSecrets(raw, [config.apiKey, config.httpAuthToken, resolveBookToken()]).slice(0, 500);
  console.error(`[${SERVER_NAME}] ${label}: ${text}`);
}

/** Local, process-spawned integration (Claude Desktop, Cursor, etc.). */
async function runStdio(config: McpConfig): Promise<void> {
  const server = buildServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_NAME}] stdio transport ready -> ${publicApiUrl(config.apiUrl)}`);
}

/** Remote / shared integration over streamable HTTP (stateless per request). */
export async function runHttp(config: McpConfig): Promise<Server> {
  const app = express();

  const requireAuth = (req: Request, res: Response): boolean => {
    if (!config.httpAuthToken) return true;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!bearerMatches(token, config.httpAuthToken)) {
      jsonRpcError(res, 401, -32001, 'Unauthorized: missing or invalid bearer token');
      return false;
    }
    return true;
  };

  // Host and Origin before any body parsing, so a rebinding probe never
  // reaches the JSON parser or the bearer compare's error path with a body.
  app.use((req: Request, res: Response, next) => {
    const host = headerString(req.headers.host);
    const origin = headerString(req.headers.origin);
    if (!isAllowedHttpHost(host, config.host) || !isAllowedOrigin(origin, config.host)) {
      jsonRpcError(res, 403, -32003, 'Forbidden host');
      return;
    }
    next();
  });

  const parseJsonBody = (req: Request, res: Response, next: () => void): void => {
    express.json({ limit: '1mb' })(req, res, (err: unknown) => {
      if (err) {
        jsonRpcError(res, 400, -32700, 'Invalid JSON');
        return;
      }
      next();
    });
  };

  app.get(['/', '/health'], (_req, res) => {
    res.json({
      name: SERVER_NAME,
      version: SERVER_VERSION,
      transport: 'streamable-http',
      mcp_endpoint: '/mcp',
      server_card: '/.well-known/mcp/server-card.json',
      chit402_api: publicApiUrl(config.apiUrl),
    });
  });

  // Static MCP server card. Public, no auth, no secrets.
  app.get('/.well-known/mcp/server-card.json', (req: Request, res: Response) => {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol;
    const forwarded = headerString(req.headers['x-forwarded-host']);
    const host = forwarded && isAllowedHttpHost(forwarded, config.host)
      ? forwarded
      : req.headers.host;
    const mcpEndpoint = host ? `${proto}://${host}/mcp` : '/mcp';
    res.json(buildServerCard(config, mcpEndpoint));
  });

  app.post('/mcp', (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
    parseJsonBody(req, res, () => {
      void handleMcp(req, res);
    });
  });

  async function handleMcp(req: Request, res: Response): Promise<void> {
    const server = buildServer(config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logError(config, 'request error', err);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal server error');
    }
  }

  app.get('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, 'Method not allowed (stateless server; use POST /mcp)'));
  app.delete('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, 'Method not allowed'));

  return await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(config.port, config.host, () => {
      console.error(
        `[${SERVER_NAME}] streamable HTTP ready on http://${config.host}:${config.port}/mcp -> ${publicApiUrl(config.apiUrl)}` +
          (config.httpAuthToken ? ' (bearer auth ON)' : ''),
      );
      resolve(listener);
    });
    listener.on('error', reject);
  });
}

async function main(): Promise<void> {
  let secrets: Array<string | undefined> = [];
  try {
    const { config, action } = parseArgs(process.argv.slice(2));
    secrets = [config.apiKey, config.httpAuthToken, resolveBookToken()];

    if (action === 'help') {
      process.stdout.write(helpText());
      return;
    }
    if (action === 'version') {
      process.stdout.write(`${SERVER_VERSION}\n`);
      return;
    }

    if (config.transport === 'http') {
      await runHttp(config);
    } else {
      await runStdio(config);
    }
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    console.error(`[${SERVER_NAME}] fatal: ${redactSecrets(raw, secrets).slice(0, 500)}`);
    process.exit(1);
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // import.meta.url is realpath'd. argv[1] through an npm bin symlink is not.
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  void main();
}
