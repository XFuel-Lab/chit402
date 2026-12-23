/**
 * Configuration resolution for chit402-mcp (npm package xfuel-mcp).
 *
 * Precedence (highest first): CLI flags, then CHIT402_* environment variables,
 * then CHIT_* aliases, then XFUEL_* aliases, then defaults.
 * Default API is the hosted gateway. There is no default API key.
 */
/**
 * Owned here. Do not import the SDK default: the npm package named xfuel-sdk
 * at 0.6.0 is a different, deprecated build whose default host is api.xfuel.app.
 */
export const DEFAULT_API_URL = 'https://api.chit402.com';

export const SERVER_NAME = 'chit402-mcp';
// Keep in lockstep with package.json / server.json so the version reported
// over MCP, on /health, and in the static server card matches the package.
export const SERVER_VERSION = '0.6.0';

/** Handshake text so a client does not need GitHub to learn the door. */
export const SERVER_INSTRUCTIONS = `Chit402 MCP (chit402-mcp). Call list_models, then chat_completions (POST /v1/chat/completions). Default model xfuel/auto. This is the paid door: x402 USDC on Base or Solana, $0.002 floor. The demo key pays the same as a caller with no API key. Each call returns a signed ES256 receipt with verify_url. SP1 settlement proofs are not offered.

register_agent is POST /v1/agents/register. A wallet with USDC can pay the $0.002 stamp on that route, or pass a collected receipt whose payer is that wallet. A detectable EOA must personal_sign. Demo receipts do not qualify. Do not paste a human private key.

get_agent_book is read-only. It is GET|POST /v1/agents/:agent_id/book, possession-gated last-N collected spend for that agent_id. It does not set or clear a budget. Not a public index. Do not paste a human private key.

get_weekly_book and get_book_export are read-only. They read the weekly book view and the JSON audit export. The session goes in CHIT402_BOOK_TOKEN on stdio, never in tool arguments or chat. Reported OpenRouter rows appear only when the OpenRouter book was bound to the agent_id at creation.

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
  --api-key <key>         Partner API key / X-API-Key (optional; omit to pay with x402). Sent only to api.chit402.com, a *.chit402.com host, or loopback.

MISC
  -h, --help              Show this help
  -v, --version           Print version

ENVIRONMENT (CLI flags take precedence; CHIT402_* wins over XFUEL_* aliases)
  CHIT402_API_URL, CHIT_API_URL, XFUEL_API_URL
  CHIT402_API_KEY, CHIT_API_KEY, XFUEL_API_KEY
  CHIT402_BOOK_TOKEN, CHIT_BOOK_TOKEN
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
 * Every outbound API call refuses redirects. A 307 or 308 would forward an
 * API key, a book session, a wallet signature, or message text.
 */
export function withCredentialRedirect(
  _config: { apiKey?: string },
  init: RequestInit,
  _extra?: { session?: string },
): RequestInit {
  return { ...init, redirect: 'error' };
}

/**
 * The SDK uses axios. maxRedirects 0 refuses redirects whether or not an
 * API key is configured.
 */
export function refuseCredentialedRedirects(client: RedirectLockableClient, _apiKey?: string): void {
  if (!client.http?.defaults) {
    throw new Error('Refusing to run: the SDK client has no HTTP redirect lock.');
  }
  client.http.defaults.maxRedirects = 0;
}

/** Hostname from a Host header or URL host, without the port. */
export function hostnameOf(authority: string): string {
  const value = authority.trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(1, end);
  }
  const firstColon = value.indexOf(':');
  const lastColon = value.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) return value.slice(0, firstColon);
  return value;
}

/**
 * DNS-rebinding allowlist: loopback names, plus the host this process bound.
 * `localhost.evil.com` is not loopback.
 */
export function isAllowedHttpHost(hostHeader: string | undefined, configuredHost: string): boolean {
  if (!hostHeader || !hostHeader.trim()) return false;
  const name = hostnameOf(hostHeader);
  if (isLoopbackHost(name)) return true;
  return name !== '' && name === hostnameOf(configuredHost);
}

/**
 * A missing Origin is allowed (curl, agents). The opaque origin "null" is not.
 * Any other present Origin must be on the allowlist.
 */
export function isAllowedOrigin(origin: string | undefined, configuredHost: string): boolean {
  if (origin == null || origin.trim() === '') return true;
  if (origin.trim().toLowerCase() === 'null') return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return isAllowedHttpHost(url.host, configuredHost);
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

/**
 * Book possession token for stdio get_weekly_book / get_book_export.
 * CHIT402_BOOK_TOKEN wins over CHIT_BOOK_TOKEN. Never read from tool arguments.
 */
export function resolveBookToken(): string {
  return firstEnv(['CHIT402_BOOK_TOKEN', 'CHIT_BOOK_TOKEN']) ?? '';
}

/** First set env var. Whitespace-only is unset. Earlier names win. The value is trimmed. */
function firstEnv(names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return undefined;
}

function envTransport(): TransportKind | undefined {
  const t = firstEnv(['CHIT402_MCP_TRANSPORT', 'XFUEL_MCP_TRANSPORT'])?.trim().toLowerCase();
  return t === 'http' || t === 'stdio' ? t : undefined;
}

function hostnameOfUrl(apiUrl: string): string {
  try {
    return new URL(apiUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * CHIT402 and CHIT keys travel only to api.chit402.com, a *.chit402.com host,
 * or loopback. Every other https host gets no key.
 */
export function hostAcceptsApiKey(apiUrl: string): boolean {
  let host = '';
  try {
    host = new URL(apiUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (isLoopbackHost(host)) return true;
  return host === 'api.chit402.com' || host.endsWith('.chit402.com');
}

/**
 * URL and key are chosen together. Whitespace-only env values are unset.
 * CHIT402_API_KEY wins over CHIT_API_KEY. An XFUEL_API_URL does not receive
 * a CHIT key. A key for any other https host is dropped, with one stderr line.
 */
export function resolveApiTarget(cliUrl?: string, cliKey?: string): { apiUrl: string; apiKey: string } {
  const chitUrl = firstEnv(['CHIT402_API_URL', 'CHIT_API_URL']);
  const xfuelUrl = firstEnv(['XFUEL_API_URL']);
  const chitKey = firstEnv(['CHIT402_API_KEY', 'CHIT_API_KEY']) ?? '';
  const xfuelKey = firstEnv(['XFUEL_API_KEY']) ?? '';
  const explicitUrl = cliUrl?.trim() ? cliUrl.trim() : undefined;
  const explicitKey = cliKey != null && cliKey.trim() !== '' ? cliKey.trim() : '';

  let apiUrl: string;
  if (explicitUrl) apiUrl = explicitUrl;
  else if (chitUrl) apiUrl = chitUrl;
  else if (xfuelUrl) apiUrl = xfuelUrl;
  else apiUrl = DEFAULT_API_URL;

  // CHIT402_API_KEY wins over CHIT_API_KEY. An XFUEL key is not sent.
  // A non-Chit402, non-loopback host, including XFUEL_API_URL, gets no key.
  let key = explicitKey;
  if (!key) key = chitKey;

  if (hostAcceptsApiKey(apiUrl)) {
    return { apiUrl, apiKey: key };
  }
  if (explicitKey || chitKey || xfuelKey) {
    const host = hostnameOfUrl(apiUrl) || 'that host';
    console.error(
      `[${SERVER_NAME}] not sending the API key to ${host}. Only api.chit402.com, a *.chit402.com host, or loopback receive one.`,
    );
  }
  return { apiUrl, apiKey: '' };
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
  let cliUrl: string | undefined;
  let cliKey: string | undefined;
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
        cliUrl = argv[++i] ?? cliUrl;
        break;
      case '--api-key':
        cliKey = argv[++i] ?? cliKey;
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

  const target = resolveApiTarget(cliUrl, cliKey);
  const config: McpConfig = {
    apiUrl: target.apiUrl,
    apiKey: target.apiKey,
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
