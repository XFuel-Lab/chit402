#!/usr/bin/env node
/**
 * chit402-mcp: Model Context Protocol server for Chit402.
 *
 * Tools: chat_completions, list_models, quote_task, verify_receipt,
 * register_agent, get_agent_book, get_health.
 * stdio for local clients, streamable HTTP for remote use.
 *
 * IMPORTANT: on stdio, stdout is the JSON-RPC channel. All logging must go to
 * stderr (console.error). Do not console.log on stdio. Never log API keys
 * or book sessions.
 */
import express, { type Request, type Response } from 'express';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  parseArgs,
  helpText,
  publicApiUrl,
  redactSecrets,
  SERVER_NAME,
  SERVER_VERSION,
  type McpConfig,
} from './config.js';
import { buildServer } from './server.js';
import { buildServerCard } from './server-card.js';

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

function logError(config: McpConfig, label: string, err: unknown): void {
  const raw = err instanceof Error ? err.message : String(err);
  const text = redactSecrets(raw, [config.apiKey, config.httpAuthToken]).slice(0, 500);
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
async function runHttp(config: McpConfig): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const requireAuth = (req: Request, res: Response): boolean => {
    if (!config.httpAuthToken) return true;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (token !== config.httpAuthToken) {
      jsonRpcError(res, 401, -32001, 'Unauthorized: missing or invalid bearer token');
      return false;
    }
    return true;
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
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const mcpEndpoint = host ? `${proto}://${host}/mcp` : '/mcp';
    res.json(buildServerCard(config, mcpEndpoint));
  });

  app.post('/mcp', async (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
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
  });

  app.get('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, 'Method not allowed (stateless server; use POST /mcp)'));
  app.delete('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, 'Method not allowed'));

  await new Promise<void>((resolve, reject) => {
    const listener = app.listen(config.port, config.host, () => {
      console.error(
        `[${SERVER_NAME}] streamable HTTP ready on http://${config.host}:${config.port}/mcp -> ${publicApiUrl(config.apiUrl)}` +
          (config.httpAuthToken ? ' (bearer auth ON)' : ''),
      );
      resolve();
    });
    listener.on('error', reject);
  });
}

async function main(): Promise<void> {
  let secrets: Array<string | undefined> = [];
  try {
    const { config, action } = parseArgs(process.argv.slice(2));
    secrets = [config.apiKey, config.httpAuthToken];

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

main();
