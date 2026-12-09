/**
 * Configuration resolution for chit402-mcp (npm package xfuel-mcp).
 *
 * Precedence (highest first): CLI flags, then CHIT402_* environment variables,
 * then CHIT_* aliases, then XFUEL_* aliases, then defaults.
 * Default API is the hosted gateway. There is no default API key.
 */
import { DEFAULT_BASE_URL } from 'xfuel-sdk';

export const SERVER_NAME = 'chit402-mcp';
// Keep in lockstep with package.json / server.json so the version reported
// over MCP, on /health, and in the static server card matches the package.
export const SERVER_VERSION = '0.6.0';

/** Handshake text so a client does not need GitHub to learn the door. */
export const SERVER_INSTRUCTIONS = `Chit402 MCP (chit402-mcp). Call list_models, then chat_completions (POST /v1/chat/completions). Default model xfuel/auto. This is the paid door: x402 USDC on Base or Solana, $0.002 floor. The demo key pays the same as a caller with no API key. Each call returns a signed ES256 receipt with verify_url. SP1 settlement proofs are not offered.

register_agent is POST /v1/agents/register. A wallet with USDC can pay the $0.002 stamp on that route, or pass a collected receipt whose payer is that wallet. A detectable EOA must personal_sign. Demo receipts do not qualify. Do not paste a human private key.

get_agent_book is read-only. It is GET|POST /v1/agents/:agent_id/book, possession-gated last-N collected spend for that agent_id. It does not set or clear a budget. Not a public index. Do not paste a human private key.

verify_receipt returns the chit402-verify verdict for one receipt: VERIFIED (exit 0), INVALID (exit 1) or COULD_NOT_CHECK (exit 2), with a reason. It fetches only from the issuer host.

quote_task previews a price. get_health reads API health.

Amounts are USDC 6 decimals (2000 = $0.002), not wei. https://api.chit402.com is the public gateway. Paying it moves USDC on Base or Solana.`;

export type TransportKind = 'stdio' | 'http';

export interface McpConfig {
  /** Chit402 API base URL the tools call. https, or http on loopback only. */
  apiUrl: string;
  /** API key sent as X-API-Key. Empty when the caller pays with x402. */
  apiKey: string;
  /** Transport to serve. */
  transport: TransportKind;
  /** HTTP port (http transport only). */
  port: number;
  /** HTTP bind address. Defaults to 127.0.0.1. */
  host: string;
  /** Bearer token required on the HTTP endpoint when bound beyond loopback. */
  httpAuthToken?: string;
}

/** Axios instance shape we lock down. The SDK keeps this field private. */
export interface RedirectLockableClient {
  http?: { defaults?: { maxRedirects?: number } };
}

export interface ParsedArgs {
  config: McpConfig;
  /** Set when --help / --version short-circuited normal startup. */
  action?: 'help' | 'version';
}

const HELP = `chit402-mcp: Model Context Protocol server for Chit402

USAGE
  chit402-mcp [options]
  xfuel-mcp [options]

TRANSPORT
  --stdio                 Serve over stdio (default; for Claude Desktop / Cursor)
  --http                  Serve over streamable HTTP (binds 127.0.0.1 unless --host is set)
  --host <addr>           HTTP bind address (default 127.0.0.1). Non-loopback requires an auth token.
  --port <n>              HTTP port (default 3033; http only)

CHIT402 API
  --api-url <url>         API base URL (default: https://api.chit402.com). https required; http only for localhost, 127.0.0.1, or ::1.
  --api-key <key>         Partner API key / X-API-Key (optional; omit to pay with x402)

MISC
  -h, --help              Show this help
  -v, --version           Print version

ENVIRONMENT (CLI flags take precedence; CHIT402_* wins over XFUEL_* aliases)
  CHIT402_API_URL, CHIT_API_URL, XFUEL_API_URL
  CHIT402_API_KEY, CHIT_API_KEY, XFUEL_API_KEY
  CHIT402_MCP_TRANSPORT, XFUEL_MCP_TRANSPORT
  CHIT402_MCP_HOST, XFUEL_MCP_HOST
  CHIT402_MCP_PORT, XFUEL_MCP_PORT
  CHIT402_MCP_AUTH_TOKEN, XFUEL_MCP_AUTH_TOKEN

EXAMPLES
  npx chit402-mcp
  npx chit402-mcp --http --port 3033
  CHIT402_API_KEY=your-key npx chit402-mcp
`;

export function helpText(): string {
  return HELP;
}

/** localhost, 127.0.0.1, and ::1. Bracketed IPv6 is normalized. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

/**
 * https is required. http is allowed only for localhost, 127.0.0.1, or ::1.
 * Credentials in the URL are refused so they cannot leak into logs.
 */
export function assertHttpsApiUrl(apiUrl: string): void {
  const message =
    'API base URL must be https (http is allowed only for localhost, 127.0.0.1, or ::1).';
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error(message);
  }
  if (url.username || url.password) {
    throw new Error('API base URL must not include credentials.');
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return;
  throw new Error(message);
}

/**
 * --http binds loopback with no token. Any other host requires
 * CHIT402_MCP_AUTH_TOKEN or XFUEL_MCP_AUTH_TOKEN.
 */
export function assertHttpBind(config: McpConfig): void {
  if (config.transport !== 'http') return;
  if (isLoopbackHost(config.host)) return;
  if (config.httpAuthToken) return;
  throw new Error(
    'Refusing to bind MCP HTTP beyond loopback without CHIT402_MCP_AUTH_TOKEN or XFUEL_MCP_AUTH_TOKEN.',
  );
}

/**
 * fetch() init for a call that may carry an API key or a book session.
 * Those calls use redirect: 'error' so a redirect cannot forward the secret.
 */
export function withCredentialRedirect(
  config: { apiKey?: string },
  init: RequestInit,
  extra?: { session?: string },
): RequestInit {
  if (config.apiKey || extra?.session) {
    return { ...init, redirect: 'error' };
  }
  return init;
}

/**
 * The SDK uses axios. When the client was constructed with an API key,
 * refuse redirects (maxRedirects 0) so the key is not forwarded.
 */
export function refuseCredentialedRedirects(client: RedirectLockableClient, apiKey: string): void {
  if (!apiKey) return;
  if (client.http?.defaults) client.http.defaults.maxRedirects = 0;
}

/** Replace known secrets before anything is written to stderr. */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.trim().length < 4) continue;
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

/** API URL safe to print: userinfo stripped. */
export function publicApiUrl(apiUrl: string): string {
  try {
    const url = new URL(apiUrl);
    url.username = '';
    url.password = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '[invalid-url]';
  }
}

/** First set, non-blank env var. Earlier names win. */
function firstEnv(names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function envTransport(): TransportKind | undefined {
  const t = firstEnv(['CHIT402_MCP_TRANSPORT', 'XFUEL_MCP_TRANSPORT'])?.trim().toLowerCase();
  return t === 'http' || t === 'stdio' ? t : undefined;
}

function envApiUrl(): string | undefined {
  return firstEnv(['CHIT402_API_URL', 'CHIT_API_URL', 'XFUEL_API_URL']);
}

function envApiKey(): string | undefined {
  return firstEnv(['CHIT402_API_KEY', 'CHIT_API_KEY', 'XFUEL_API_KEY']);
}

function envHost(): string | undefined {
  return firstEnv(['CHIT402_MCP_HOST', 'XFUEL_MCP_HOST']);
}

function envPort(): number | undefined {
  const raw = firstEnv(['CHIT402_MCP_PORT', 'XFUEL_MCP_PORT']);
  if (raw == null) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function envAuthToken(): string | undefined {
  return firstEnv(['CHIT402_MCP_AUTH_TOKEN', 'XFUEL_MCP_AUTH_TOKEN']);
}

/**
 * Parse argv + env into a resolved config. Pure (except reading process.env),
 * so it is unit-testable. `argv` should exclude the node/script prefix.
 * Throws when the API URL or HTTP bind is unsafe, unless --help or --version.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  let transport: TransportKind = envTransport() ?? 'stdio';
  let port = envPort() ?? 3033;
  let host = (envHost() ?? '127.0.0.1').trim();
  let apiUrl = (envApiUrl() || DEFAULT_BASE_URL).trim();
  let apiKey = envApiKey() || '';
  let action: 'help' | 'version' | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--stdio':
        transport = 'stdio';
        break;
      case '--http':
        transport = 'http';
        break;
      case '--port':
        port = Number(argv[++i]) || port;
        break;
      case '--host':
        host = (argv[++i] ?? host).trim();
        break;
      case '--api-url':
        apiUrl = (argv[++i] ?? apiUrl).trim();
        break;
      case '--api-key':
        apiKey = argv[++i] ?? apiKey;
        break;
      case '-h':
      case '--help':
        action = 'help';
        break;
      case '-v':
      case '--version':
        action = 'version';
        break;
      default:
        // Ignore unknown flags rather than crash a long-lived server.
        break;
    }
  }

  const config: McpConfig = {
    apiUrl,
    apiKey,
    transport,
    port,
    host: host || '127.0.0.1',
    httpAuthToken: envAuthToken() || undefined,
  };

  if (!action) {
    assertHttpsApiUrl(config.apiUrl);
    assertHttpBind(config);
  }

  return { action, config };
}
