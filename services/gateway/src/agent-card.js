/**
 * A2A v1.0 Agent Card for GET /.well-known/agent-card.json
 *
 * Shape: name, description, supportedInterfaces, version, capabilities,
 * defaultInputModes, defaultOutputModes, skills (tags required).
 */

import { buildIconUrl } from './xfuel-icon.js';
import config from './config.js';
import { chainPhrase, enabledPaymentNetworks } from './listing-copy.js';

/**
 * @param {string} [baseUrl]
 */
export function buildAgentCard(baseUrl = '') {
  const base = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
  const abs = (p) => (base ? `${base}${p}` : p);
  const paymentNetworks = enabledPaymentNetworks({
    network: config.x402.network,
    solana: config.x402.solana?.enabled && config.x402.solana?.payTo ? config.x402.solana : undefined,
  });

  return {
    name: 'Chit402',
    description:
      'Treasury desk for agent spend. Signed receipt for who paid which call. '
      + 'Call it like an OpenAI API (default): Chat completions (POST /v1/chat/completions), Responses (POST /v1/responses); '
      + 'Other ways in: A2A agent card address (POST /a2a-message), Task with status check (POST /task-request); '
      + 'All four return the same signed receipt: who paid which call. '
      + 'Export, policy, evidence. A book for principals: see what every agent spent. '
      + `Cost-plus, quoted, receipted. ${chainPhrase(paymentNetworks)}. `
      + 'GET|POST /v1/agents/:agent_id/book is possession-gated last-N collected spend '
      + 'with budget Y and remaining (prepaid ceiling). POST /v1/agents/register is fail-closed: '
      + 'a wallet with USDC (pay the $0.002 register stamp) or a collected receipt whose payer is that wallet. Plain EOA personal_sign, AAWP, or smart account. '
      + 'Returns integer agent_id for POST /erc8004/validate.',
    supportedInterfaces: [
      {
        url: abs('/a2a-message'),
        protocolBinding: 'HTTP+JSON',
        protocolVersion: '1.0',
      },
    ],
    provider: {
      organization: 'Chit402',
      url: 'https://chit402.com',
    },
    version: '1.0.0',
    documentationUrl: abs('/llms.txt'),
    iconUrl: buildIconUrl(base),
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [
      {
        id: 'chat-completions',
        name: 'Paid chat completions',
        description:
          'POST /v1/chat/completions is the default. Returns a signed receipt: hub, model, '
          + 'amount, verify_url. Cost-plus, quoted, receipted. USDC on Base or Solana. '
          + 'No account. No API key. A wallet that can pay the 402 is enough. '
          + 'Unauthenticated GET or POST {} returns HTTP 402. You hold hub, model, and amount.',
        tags: ['llm', 'openai-compatible', 'x402', 'usdc'],
        examples: ['POST /v1/chat/completions with { model, messages }'],
      },
      {
        id: 'responses',
        name: 'Paid responses API',
        description:
          'POST /v1/responses. Same signed receipt as /v1/chat/completions. '
          + 'Responses API format: send model and input, get the answer plus a public verify_url. '
          + 'Stateless one-shot. Unauthenticated calls return HTTP 402.',
        tags: ['llm', 'responses-api', 'x402', 'usdc'],
        examples: ['POST /v1/responses with { model, input: "Hello" }'],
      },
      {
        id: 'a2a-message',
        name: 'A2A paid door',
        description:
          'POST /a2a-message is the address on the A2A agent card. Send the same body as chat completions '
          + '(model and messages). Returns a signed receipt: hub, model, amount, verify_url. '
          + 'No account. No API key. A wallet that can pay the 402 is enough. '
          + 'You hold hub, model, and amount. Unauthenticated POST {} returns HTTP 402. '
          + 'Collected rows are bookable via GET|POST /v1/agents/:agent_id/book.',
        tags: ['a2a', 'x402', 'usdc', 'llm'],
        examples: ['POST /a2a-message with { model, messages }. Same body as /v1/chat/completions'],
      },
      {
        id: 'register-agent',
        name: 'Register agent identity',
        description:
          'POST /v1/agents/register is fail-closed: pay the $0.002 stamp from a wallet with USDC, '
          + 'or bind that wallet to a collected receipt it paid. '
          + 'A detectable EOA must personal_sign. A smart account proves ERC-1271. Demo receipts do not qualify.',
        tags: ['identity', 'erc8004', 'a2a'],
        examples: ['POST /v1/agents/register with { agentWallet, wallet_signature, signature_timestamp }'],
      },
      {
        id: 'agent-book',
        name: 'Agent spend book',
        description:
          'GET|POST /v1/agents/:agent_id/book returns last-N collected spend for that agent_id, '
          + 'plus budget Y (cap), spent, and remaining under a prepaid ceiling. '
          + 'Possession-gated (register session or HMAC). Set budget with POST { session, budget }. '
          + 'Not a public index. You hold hub, model, and amount.',
        tags: ['possession', 'treasury', 'spend'],
        examples: [
          'POST /v1/agents/1/book with { session }',
          'POST /v1/agents/1/book with { session, budget: "10000" }',
        ],
      },
      {
        id: 'foreign-ingest',
        name: 'Foreign x402 book stamp',
        description:
          'POST /v1/agents/:agent_id/book/ingest — spent elsewhere → stamp here. '
          + 'Record x402 spend at another shop, or a cemented Nano send, on the possession book. '
          + 'Possession-gated (401 without session). Submitter pays a $0.002 x402 stamp on Base or Solana '
          + '(not debited from prepaid budget) unless a pilot waiver key applies. '
          + 'evidence foreign_ingest. Returns verify_url like native completions. '
          + 'See GET /openapi.json and llms.txt Foreign ingest.',
        tags: ['possession', 'ingest', 'treasury'],
        examples: [
          'POST /v1/agents/1/book/ingest with { session, foreign_invoice: { amount, payer, payTo, tx, hub } }',
        ],
      },
      {
        id: 'erc8004-validate',
        name: 'ERC-8004 validate',
        description:
          'POST /erc8004/validate turns a settled receipt into a score (0–100) for a registered agent_id.',
        tags: ['erc8004', 'validation'],
        examples: ['POST /erc8004/validate with { task_id, request_hash, agent_id }'],
      },
      {
        id: 'models',
        name: 'Live model ids',
        description:
          'GET /v1/models lists OpenAI-shaped model ids for the drop-in /v1 door (install path, not the product). Public, no key.',
        tags: ['openai-compatible', 'drop-in'],
        examples: ['GET /v1/models'],
      },
    ],
    securitySchemes: {
      apiKey: {
        apiKeySecurityScheme: {
          location: 'header',
          name: 'X-API-Key',
          description: 'Optional partner API key. Not a wallet. Public demo keys do not skip payment; they do not qualify register.',
        },
      },
    },
    security: [{ apiKey: [] }],
  };
}
