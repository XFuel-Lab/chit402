/**
 * Static MCP server card (Smithery convention: `/.well-known/mcp/server-card.json`).
 *
 * Aggregators index MCP servers by scanning them for tool metadata. When a server
 * sits behind auth or needs configuration, a scan can fail. A static server card
 * publishes the tool list directly. The HTTP transport serves it so a listing
 * matches the real tools.
 *
 * The canonical listing is the official MCP Registry entry (server.json).
 */
import { SERVER_VERSION, type McpConfig } from './config.js';

/** The tool surface, kept in lockstep with registerTools() in tools.ts. */
const TOOLS: Array<{ name: string; description: string }> = [
  {
    name: 'chat_completions',
    description: 'Paid POST /v1/chat/completions. x402 USDC on Base or Solana, $0.002 floor. The demo key pays the same as a caller with no API key. Returns a signed ES256 receipt and verify_url.',
  },
  { name: 'list_models', description: 'List routable inference models (hub, pricing, availability).' },
  {
    name: 'quote_task',
    description: 'Preview a price before chat_completions. Unknown model ids are not a real quote. Does not spend USDC.',
  },
  {
    name: 'verify_receipt',
    description: 'chit402-verify verdict for one receipt (VERIFIED, INVALID, COULD_NOT_CHECK). Issuer host only.',
  },
  {
    name: 'register_agent',
    description: 'POST /v1/agents/register. Pay the $0.002 stamp from a wallet with USDC, or cite a collected receipt that wallet paid. EOA personal_sign.',
  },
  {
    name: 'get_agent_book',
    description: 'Read-only possession-gated last-N collected spend for one agent_id. Does not set or clear a budget. Not a public index.',
  },
  {
    name: 'get_weekly_book',
    description: 'Read-only weekly book for one agent_id. Session is CHIT402_BOOK_TOKEN on stdio, never a tool argument.',
  },
  {
    name: 'get_book_export',
    description: 'Read-only JSON book export for one agent_id. Session is CHIT402_BOOK_TOKEN on stdio, never a tool argument.',
  },
  { name: 'get_health', description: 'Server health, fee config, and demo limits. Read-only.' },
];

/**
 * Build the static server card. `mcpEndpoint` is the absolute URL of the POST /mcp
 * endpoint (streamable HTTP), derived from the request when served.
 */
export function buildServerCard(config: McpConfig, mcpEndpoint: string) {
  return {
    name: 'io.github.XFuel-Lab/chit402-mcp',
    title: 'Chit402',
    description:
      'Paid chat completions ($0.002 floor, x402 USDC on Base or Solana) with signed ES256 receipts and verify_url. SP1 settlement proofs are not offered.',
    version: SERVER_VERSION,
    websiteUrl: 'https://github.com/XFuel-Lab/chit402/tree/main/packages/mcp#readme',
    repository: {
      url: 'https://github.com/XFuel-Lab/chit402',
      source: 'github',
      subfolder: 'packages/mcp',
    },
    transport: { type: 'streamable-http', url: mcpEndpoint },
    capabilities: { tools: true, resources: false, prompts: false },
    tools: TOOLS,
    metadata: {
      chit402_api: config.apiUrl,
      registry: 'https://registry.modelcontextprotocol.io',
      npm: 'https://www.npmjs.com/package/chit402-mcp',
      tags: ['ai', 'inference', 'x402', 'usdc', 'payments', 'receipts'],
    },
  };
}

export default { buildServerCard };
