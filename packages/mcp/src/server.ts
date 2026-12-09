/**
 * Builds a fully-configured McpServer instance with the Chit402 tools registered.
 *
 * A factory (not a singleton) so the HTTP transport can create a fresh server
 * per request. That avoids request-id collisions and cross-request state bleed.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { XFuelClient } from 'xfuel-sdk';
import {
  refuseCredentialedRedirects,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SERVER_VERSION,
  type McpConfig,
  type RedirectLockableClient,
} from './config.js';
import { registerTools } from './tools.js';

export function buildServer(config: McpConfig): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const client = new XFuelClient({
    baseUrl: config.apiUrl,
    apiKey: config.apiKey,
  });
  refuseCredentialedRedirects(client as unknown as RedirectLockableClient, config.apiKey);

  registerTools(server, { client, config });
  return server;
}
