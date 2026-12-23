/**
 * Chit402 MCP tools (chit402-mcp).
 *
 * Paid door: chat_completions (POST /v1/chat/completions, x402 USDC, $0.002 floor).
 * Book path: register_agent, then get_agent_book (read-only, possession-gated).
 * get_weekly_book and get_book_export are additional read-only book views.
 * Receipt path: verify_receipt (chit402-verify verdict). SP1 settlement proofs are not offered.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { XFuelClient } from 'xfuel-sdk';
import type { TaskQuoteParams } from 'xfuel-sdk';
import type { McpConfig } from './config.js';
import { withCredentialRedirect } from './config.js';
import { fetchAgentBook } from './agent-book.js';
import { registerBookReadTools } from './book-read-tools.js';
import { verifyUrlOf, withReceiptFields } from './receipt-fields.js';
import { runVerifyReceipt } from './verify-receipt.js';
import { ok, fail, describeError, describeHold } from './format.js';

export function registerToolResult(status: number, okStatus: boolean, data: Record<string, unknown>) {
  const held = describeHold(data);
  if (held) return fail(held);
  if (!okStatus) {
    return fail(`register_agent HTTP ${status}: ${String(data.message || data.error || 'request failed')}`);
  }
  return ok(
    data,
    `Registered agent_id=${String(data.agent_id)} wallet=${String(data.agentWallet)}` +
      (data.validate_score != null ? ` score=${String(data.validate_score)}` : ''),
  );
}

export interface ToolContext {
  client: XFuelClient;
  config: McpConfig;
}

const AMOUNT_RE = /^\d+$/;
const REQUEST_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

const chatMessageSchema = z.object({
  role: z.string().describe('system | user | assistant | tool'),
  content: z.string().nullable().describe('Message text'),
});

type ToolAnnotations = {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

function annotations(
  title: string,
  readOnlyHint: boolean,
  idempotentHint: boolean,
): ToolAnnotations {
  return {
    title,
    readOnlyHint,
    destructiveHint: false,
    idempotentHint,
    openWorldHint: true,
  };
}

/** Echo a payment rail. The paid door is never described as unmetered. */
function paidRail(rail: string | undefined): string {
  if (!rail || rail === 'unmetered') return 'x402';
  return rail;
}

const agentBookInputSchema = {
  agent_id: z.number().int().positive().describe('Integer agent_id from register_agent'),
  session: z
    .string()
    .min(1)
    .describe('Possession secret issued at register. Not an API key and not a wallet.'),
  limit: z
    .number()
    .int()
    .positive()
    .max(200)
    .optional()
    .describe('Last-N rows. Default 50, hard max 200.'),
};

const agentBookDescription = `GET|POST /v1/agents/:agent_id/book. Read-only. Possession-gated last-N collected
UsageSettled rows for that agent_id (task_id, payment.ref, rail, amount,
collected_at, route). Default N=50, max 200.
Totals: count, USDC sum, by rail. The response may include caps (budget, spent, remaining)
when a cap was set outside this tool. This tool does not set or clear a budget.
Not a public index. API key is not possession.
Does not accept a human private key.

Pass the session issued by register_agent (or an HMAC over agent_id + window
using that session). Unauth or wrong proof returns 401/403 with an empty body.`;

/** Register the Chit402 tools on `server`. */
export function registerTools(server: McpServer, ctx: ToolContext): void {
  const { client, config } = ctx;

  server.registerTool(
    'chat_completions',
    {
      title: 'Chat completions (paid $0.002)',
      description: `Generate text via Chit402 POST /v1/chat/completions.
This is the paid door. Every call is x402 USDC on Base or Solana, with a $0.002 floor.
The demo key pays the same way as a caller with no API key.
The MCP does not sign a payment. The caller supplies the x402 payment header.

Args:
  - messages (required): OpenAI chat messages, e.g. [{role:"user", content:"Say hello"}]
  - model (optional): catalog id from list_models (default xfuel/auto)
  - max_tokens, temperature (optional)

Returns the completion plus top-level task_id and verify_url (signed ES256 receipt, also under xfuel).
Use verify_receipt for the receipt verdict. Do not wait in this tool.`,
      inputSchema: {
        messages: z
          .array(chatMessageSchema)
          .min(1)
          .describe('OpenAI chat messages (required)'),
        model: z.string().min(1).default('xfuel/auto').describe('Catalog id from list_models'),
        max_tokens: z.number().int().positive().optional().describe('Output budget'),
        temperature: z.number().optional().describe('Sampling temperature'),
      },
      annotations: annotations('Chat completions (paid $0.002)', false, false),
    },
    async (args) => {
      try {
        const res = await client.chatCompletions({
          model: args.model,
          messages: args.messages,
          max_tokens: args.max_tokens,
          temperature: args.temperature,
        });
        const xf = res.xfuel;
        const text = res.choices?.[0]?.message?.content ?? '';
        const structured = withReceiptFields(res as unknown as Record<string, unknown>, config.apiUrl);
        const link = verifyUrlOf(structured, config.apiUrl);
        return ok(
          structured,
          `chat_completions model=${res.model} rail=${paidRail(xf?.payment?.rail)}` +
            (structured.task_id ? ` task_id=${String(structured.task_id)}` : '') +
            `\n${text}` +
            (link ? `\nVerify/share: ${link}` : ''),
        );
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  server.registerTool(
    'list_models',
    {
      title: 'List routable models',
      description: `List models Chit402 can route (GET /v1/models). Call this first, then pass an id to
chat_completions, the paid $0.002 door (x402 USDC on Base or Solana).

Rows include hub, modality, pricing, availability. No side effects.

Returns OpenAI {object,data} plus Chit402 extras on each row.`,
      inputSchema: {},
      annotations: annotations('List routable models', true, true),
    },
    async () => {
      try {
        const res = await client.listModels();
        const ids = res.data?.map((m) => m.id) ?? [];
        return ok(
          res as unknown as Record<string, unknown>,
          `${ids.length} model(s): ${ids.join(', ') || 'none'}.`,
        );
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  server.registerTool(
    'quote_task',
    {
      title: 'Quote / price a task',
      description: `Preview per-rail pricing without creating a task or spending USDC.
Unknown model ids are not a real quote: the summary says so when priced_model is null.

Args:
  - model (preferred) or model_id: catalog id to price
  - amount (optional): USDC 6 decimals (2000 = $0.002)
  - messages / max_tokens / tools: forecast the request you will submit

The paid door is POST /v1/chat/completions (x402 USDC on Base or Solana, $0.002 floor).`,
      inputSchema: {
        model: z.string().optional().describe('Preferred: catalog id to price'),
        model_id: z.string().optional().describe('Deprecated alias for model'),
        amount: z
          .string()
          .regex(AMOUNT_RE, 'amount must be an integer string (USDC 6 decimals)')
          .optional()
          .describe('USDC 6 decimals (2000 = $0.002).'),
        messages: z.array(z.unknown()).optional().describe('Chat messages to forecast (same as the request you will submit)'),
        max_tokens: z.number().int().positive().optional().describe('Output budget to forecast'),
        tools: z.array(z.unknown()).optional().describe('Tool definitions (counted as prompt tokens)'),
      },
      annotations: annotations('Quote / price a task', true, true),
    },
    async (args) => {
      try {
        const modelId = args.model ?? args.model_id;
        const res = await client.quoteTask({
          model_id: modelId,
          amount: args.amount,
          messages: args.messages as TaskQuoteParams['messages'],
          max_tokens: args.max_tokens,
          tools: args.tools as TaskQuoteParams['tools'],
        });
        const priced = (res as { priced_model?: string | null }).priced_model;
        const unknown =
          modelId && (priced == null || priced === '')
            ? ` priced_model=null: "${modelId}" is not in the catalog; this is not a real quote.`
            : '';
        return ok(
          res as unknown as Record<string, unknown>,
          `Quote: recommended=${res.recommended}, default_rail=${res.default_rail}.${unknown}`,
        );
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  server.registerTool(
    'verify_receipt',
    {
      title: 'Verify receipt',
      description: `Check one receipt with chit402-verify, the same check the CLI runs
(signature, key window, payment and payer, public log, anchor). The receipt is
fetched only from the issuer host (api.chit402.com; api.xfuel.app URLs are read
from api.chit402.com). Any other host, a redirect, credentials, an IP address,
a port or a non-https URL is refused before any request.

Args:
  - task_id (preferred) or verify_url: one required. verify_url must be
    https://api.chit402.com/receipt/<id> or https://api.xfuel.app/receipt/<id>.

Returns { result, exit_code, reason, message, scope, receipt_id, checks, verify_url }.
result is VERIFIED (exit 0), INVALID (exit 1) or COULD_NOT_CHECK (exit 2).
scope "public" means the public attestation verified: amount, payee, tx and log
position; the payer is not claimed. SP1 settlement proofs are not offered.`,
      inputSchema: {
        task_id: z.string().min(1).optional().describe('Receipt id from chat_completions or another paid call'),
        verify_url: z.string().url().optional().describe('Issuer receipt URL (alternative to task_id)'),
      },
      annotations: annotations('Verify receipt', true, true),
    },
    async (args) => runVerifyReceipt(client, config, args),
  );

  server.registerTool(
    'register_agent',
    {
      title: 'Register agent identity',
      description: `POST /v1/agents/register. Start from a wallet with USDC.
Omit task_id to pay the $0.002 stamp on this route (402 on Base only, then PAYMENT-SIGNATURE from that wallet). Solana is not accepted on this route. The paying wallet is the agent.
Or pass task_id of a collected receipt whose on-chain payer is this wallet.
A plain EOA personal_signs chit.register.pay|<checksum address>|<unix seconds> for the stamp path,
or chit.register.recover|<task_id>|<checksum address>|<unix seconds> for an existing receipt.
Smart accounts prove ERC-1271. No payer proof, no registration. Demo receipts do not qualify.
API key is not a wallet. Does not accept a human private key.

Returns agent_id and validate_score.`,
      inputSchema: {
        agent_wallet: z
          .string()
          .regex(ADDRESS_RE, 'agent_wallet must be a 0x address')
          .describe('Plain EOA, AAWP official, or smart-account address. Not an API key.'),
        task_id: z.string().min(1).optional().describe('Collected receipt task_id. Omit to pay the $0.002 register stamp.'),
        wallet_signature: z.string().min(1).optional().describe('personal_sign for a plain EOA'),
        signature_timestamp: z.number().int().optional().describe('Unix seconds inside the EOA signature'),
        request_hash: z
          .string()
          .regex(REQUEST_HASH_RE, 'request_hash must be a 0x-prefixed 32-byte hex string')
          .optional()
          .describe('Optional ERC-8004 request hash'),
      },
      annotations: annotations('Register agent identity', false, false),
    },
    async (args) => {
      try {
        const url = `${config.apiUrl.replace(/\/$/, '')}/v1/agents/register`;
        const res = await fetch(url, withCredentialRedirect(config, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(config.apiKey ? { 'X-API-Key': config.apiKey } : {}),
          },
          body: JSON.stringify({
            agentWallet: args.agent_wallet,
            task_id: args.task_id,
            request_hash: args.request_hash,
            wallet_signature: args.wallet_signature,
            signature_timestamp: args.signature_timestamp,
          }),
        }));
        const data = (await res.json()) as Record<string, unknown>;
        return registerToolResult(res.status, res.ok, data);
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  server.registerTool(
    'get_agent_book',
    {
      title: 'Get agent spend book',
      description: agentBookDescription,
      inputSchema: agentBookInputSchema,
      annotations: annotations('Get agent spend book', true, true),
    },
    async (args) => {
      try {
        return await fetchAgentBook(config, {
          agent_id: args.agent_id,
          session: args.session,
          limit: args.limit,
        });
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  server.registerTool(
    'get_health',
    {
      title: 'Get Chit402 API health',
      description: `Check the connected Chit402 API health and configuration (fee config, supported
chains, message types, demo limits). Read-only. Does not spend USDC.

Args: none.

Returns JSON: the /health payload (status, server, version, fee_config, chains, message_types).`,
      inputSchema: {},
      annotations: annotations('Get Chit402 API health', true, true),
    },
    async () => {
      try {
        const res = await client.getHealth();
        return ok(
          res as unknown as Record<string, unknown>,
          `API ${config.apiUrl}: ${res.status} (v${res.version}).`,
        );
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  registerBookReadTools(server, config);
}
