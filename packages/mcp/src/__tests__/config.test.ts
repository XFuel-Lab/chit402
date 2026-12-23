import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { XFuelClient } from 'xfuel-sdk';
import { buildServer } from '../server.js';
import {
  DEFAULT_API_URL,
  isAllowedHttpHost,
  isAllowedOrigin,
  isLoopbackHost,
  parseArgs,
  redactSecrets,
  refuseCredentialedRedirects,
  resolveBookToken,
  withCredentialRedirect,
  type RedirectLockableClient,
} from '../config.js';

/**
 * parseArgs reads process.env, so each test isolates the env vars it cares
 * about. Save/restore the full surface to keep tests order-independent.
 */
const ENV_KEYS = [
  'XFUEL_API_URL',
  'XFUEL_API_KEY',
  'CHIT402_API_URL',
  'CHIT402_API_KEY',
  'CHIT_API_URL',
  'CHIT_API_KEY',
  'CHIT402_BOOK_TOKEN',
  'CHIT_BOOK_TOKEN',
  'XFUEL_MCP_TRANSPORT',
  'XFUEL_MCP_PORT',
  'XFUEL_MCP_HOST',
  'XFUEL_MCP_AUTH_TOKEN',
  'CHIT402_MCP_TRANSPORT',
  'CHIT402_MCP_PORT',
  'CHIT402_MCP_HOST',
  'CHIT402_MCP_AUTH_TOKEN',
  'XFUEL_RPC_URL',
  'ZK_VERIFIER_ADDRESS',
  'MODEL_REGISTRY_ADDRESS',
  'ERC8004_VALIDATION_REGISTRY',
  'PROVIDER_STAKING_ADDRESS',
];

function withCleanEnv<T>(fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function httpOf(client: XFuelClient): { defaults: { maxRedirects?: number } } {
  return (client as unknown as RedirectLockableClient).http as { defaults: { maxRedirects?: number } };
}

/** Successful parses must fail by assertion when a mutant throws. */
function parseOk(argv: string[]): { parsed: ReturnType<typeof parseArgs>; stderr: string } {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (msg?: unknown, ...rest: unknown[]) => {
    lines.push([msg, ...rest].map((part) => String(part)).join(' '));
  };
  let parsed: ReturnType<typeof parseArgs> | undefined;
  try {
    assert.doesNotThrow(() => {
      parsed = parseArgs(argv);
    });
  } finally {
    console.error = orig;
  }
  assert.ok(parsed);
  assert.equal(typeof parsed.config.apiUrl, 'string');
  assert.equal(parsed.config.apiUrl.length > 0, true);
  return { parsed, stderr: lines.join('\n') };
}

test('defaults to stdio, loopback, and the hosted gateway when nothing is set', () => {
  withCleanEnv(() => {
    const { parsed, stderr } = parseOk([]);
    const { config, action } = parsed;
    assert.equal(stderr, '');
    assert.equal(action, undefined);
    assert.equal(config.transport, 'stdio');
    assert.equal(config.port, 3033);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.apiUrl, DEFAULT_API_URL);
    assert.equal(config.apiUrl, 'https://api.chit402.com');
    assert.equal(config.apiKey, '');
    assert.equal(config.httpAuthToken, undefined);
    assert.equal('rpcUrl' in config, false);
    assert.equal('zkVerifierAddress' in config, false);
    assert.equal('payerPrivateKey' in config, false);
  });
});

test('does not read a human payer-key path from env or flags', () => {
  withCleanEnv(() => {
    const { parsed } = parseOk(['--payer-private-key', '0x1234']);
    assert.equal('payerPrivateKey' in parsed.config, false);
    const json = JSON.stringify(parsed.config);
    assert.doesNotMatch(json, /payerPrivateKey/);
    assert.doesNotMatch(json, /0x1234/);
  });
});

test('RPC and contract env vars are not copied onto config', () => {
  withCleanEnv(() => {
    process.env.XFUEL_RPC_URL = 'https://rpc.example';
    process.env.ZK_VERIFIER_ADDRESS = '0xVerifier';
    process.env.MODEL_REGISTRY_ADDRESS = '0xRegistry';
    process.env.ERC8004_VALIDATION_REGISTRY = '0xErc';
    process.env.PROVIDER_STAKING_ADDRESS = '0xStake';
    const { parsed } = parseOk([]);
    const json = JSON.stringify(parsed.config);
    assert.doesNotMatch(json, /rpc\.example|0xVerifier|0xRegistry|0xErc|0xStake/);
  });
});

test('CLI flags override defaults', () => {
  withCleanEnv(() => {
    const { parsed, stderr } = parseOk([
      '--http',
      '--port', '4100',
      '--host', 'localhost',
      '--api-url', 'http://localhost:3002',
      '--api-key', 'sk_test_123',
    ]);
    const { config } = parsed;
    assert.equal(stderr, '');
    assert.equal(config.transport, 'http');
    assert.equal(config.port, 4100);
    assert.equal(config.host, 'localhost');
    assert.equal(config.apiUrl, 'http://localhost:3002');
    assert.equal(config.apiKey, 'sk_test_123');
  });
});

test('CLI flags take precedence over environment variables', () => {
  withCleanEnv(() => {
    process.env.XFUEL_MCP_TRANSPORT = 'http';
    process.env.XFUEL_MCP_PORT = '5000';
    process.env.XFUEL_API_URL = 'https://env-host.example';
    const { parsed, stderr } = parseOk(['--stdio', '--port', '6000', '--api-url', 'https://cli-host.example']);
    const { config } = parsed;
    assert.equal(config.transport, 'stdio');
    assert.equal(config.port, 6000);
    assert.equal(config.apiUrl, 'https://cli-host.example');
    assert.equal(config.apiKey, '');
    assert.equal(stderr, '');
  });
});

test('environment variables are used when no CLI flag is given', () => {
  withCleanEnv(() => {
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.XFUEL_API_KEY = 'sk_env_key';
    process.env.XFUEL_MCP_AUTH_TOKEN = 'bearer-token';
    process.env.XFUEL_MCP_HOST = '127.0.0.1';
    const { parsed, stderr } = parseOk([]);
    const { config } = parsed;
    assert.equal(config.apiUrl, 'https://api.xfuel.app');
    assert.equal(config.apiKey, '');
    assert.match(stderr, /not sending the API key to api\.xfuel\.app/);
    assert.doesNotMatch(stderr, /sk_env_key/);
    assert.equal(config.httpAuthToken, 'bearer-token');
    assert.equal(config.host, '127.0.0.1');
  });
});

test('--help and --version short-circuit with an action', () => {
  withCleanEnv(() => {
    assert.equal(parseOk(['--help']).parsed.action, 'help');
    assert.equal(parseOk(['-h']).parsed.action, 'help');
    assert.equal(parseOk(['--version']).parsed.action, 'version');
    assert.equal(parseOk(['-v']).parsed.action, 'version');
  });
});

test('CHIT402 env names take precedence over CHIT and XFUEL aliases', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = 'https://api.chit402.com';
    process.env.CHIT_API_URL = 'https://chit.example';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.CHIT402_API_KEY = 'chit402-key';
    process.env.CHIT_API_KEY = 'chit-alias-key';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    process.env.CHIT402_MCP_AUTH_TOKEN = 'chit-token';
    process.env.XFUEL_MCP_AUTH_TOKEN = 'xfuel-token';
    process.env.CHIT402_MCP_HOST = '127.0.0.1';
    process.env.XFUEL_MCP_HOST = '0.0.0.0';
    process.env.CHIT402_MCP_TRANSPORT = 'stdio';
    process.env.XFUEL_MCP_TRANSPORT = 'http';
    process.env.CHIT402_MCP_PORT = '4040';
    process.env.XFUEL_MCP_PORT = '5050';
    const { parsed, stderr } = parseOk([]);
    const { config } = parsed;
    assert.equal(stderr, '');
    assert.equal(config.apiUrl, 'https://api.chit402.com');
    assert.equal(config.apiKey, 'chit402-key');
    assert.notEqual(config.apiKey, 'chit-alias-key');
    assert.equal(config.httpAuthToken, 'chit-token');
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.transport, 'stdio');
    assert.equal(config.port, 4040);
  });
});

test('CHIT aliases win over XFUEL when CHIT402 is unset', () => {
  withCleanEnv(() => {
    process.env.CHIT_API_URL = 'https://chit.example';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.CHIT_API_KEY = 'chit-key';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    const { parsed, stderr } = parseOk([]);
    const { config } = parsed;
    assert.equal(config.apiUrl, 'https://chit.example');
    assert.equal(config.apiKey, '');
    assert.match(stderr, /not sending the API key to chit\.example/);
    assert.doesNotMatch(stderr, /chit-key/);
  });
});

test('XFUEL aliases still resolve when CHIT402 names are unset', () => {
  withCleanEnv(() => {
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    const { parsed, stderr } = parseOk([]);
    const { config } = parsed;
    assert.equal(config.apiUrl, 'https://api.xfuel.app');
    assert.equal(config.apiKey, '');
    assert.match(stderr, /not sending the API key to api\.xfuel\.app/);
    assert.doesNotMatch(stderr, /xfuel-key/);
  });
});

test('http API URLs are limited to loopback', () => {
  withCleanEnv(() => {
    const ipv4 = parseOk(['--api-url', 'http://127.0.0.1:3002']);
    assert.equal(ipv4.parsed.config.apiUrl, 'http://127.0.0.1:3002');
    assert.equal(ipv4.stderr, '');
    const local = parseOk(['--api-url', 'http://localhost:3002']);
    assert.equal(local.parsed.config.apiUrl, 'http://localhost:3002');
    assert.equal(local.stderr, '');
    const ipv6 = parseOk(['--api-url', 'http://[::1]:3002']);
    assert.equal(ipv6.parsed.config.apiUrl, 'http://[::1]:3002');
    assert.equal(ipv6.stderr, '');
    const https = parseOk(['--api-url', 'https://api.chit402.com']);
    assert.equal(https.parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(https.stderr, '');
    assert.throws(() => parseArgs(['--api-url', 'http://evil.example']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'http://10.0.0.8:3002']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'not a url']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'https://user:secret@api.chit402.com']), /credentials/);
  });
});

test('--help does not throw on an unsafe API URL', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = 'http://evil.example';
    assert.equal(parseOk(['--help']).parsed.action, 'help');
    assert.equal(parseOk(['--help']).parsed.config.apiUrl.length > 0, true);
  });
});

test('non-loopback HTTP bind requires an auth token', () => {
  withCleanEnv(() => {
    assert.throws(() => parseArgs(['--http', '--host', '0.0.0.0']), /CHIT402_MCP_AUTH_TOKEN/);
    assert.throws(() => parseArgs(['--http', '--host', '192.168.1.9']), /XFUEL_MCP_AUTH_TOKEN/);
    process.env.CHIT402_MCP_AUTH_TOKEN = 'dummy-bind-token';
    const locked = parseOk(['--http', '--host', '0.0.0.0']);
    assert.equal(locked.parsed.config.httpAuthToken, 'dummy-bind-token');
    assert.equal(locked.parsed.config.host, '0.0.0.0');
    delete process.env.CHIT402_MCP_AUTH_TOKEN;
    process.env.XFUEL_MCP_AUTH_TOKEN = 'legacy-bind-token';
    const legacy = parseOk(['--http', '--host', '0.0.0.0']);
    assert.equal(legacy.parsed.config.httpAuthToken, 'legacy-bind-token');
    const loopback = parseOk(['--http']);
    assert.equal(loopback.parsed.config.host, '127.0.0.1');
    assert.equal(loopback.parsed.config.httpAuthToken, 'legacy-bind-token');
    assert.equal(loopback.stderr, '');
  });
});

test('stdio does not require a token even if host is non-loopback', () => {
  withCleanEnv(() => {
    const { parsed } = parseOk(['--stdio', '--host', '0.0.0.0']);
    const { config } = parsed;
    assert.equal(config.transport, 'stdio');
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.httpAuthToken, undefined);
  });
});

test('outbound calls refuse redirects with or without a key', () => {
  const plain = withCredentialRedirect({ apiKey: '' }, { method: 'GET' });
  assert.equal(plain.redirect, 'error');
  const keyed = withCredentialRedirect({ apiKey: 'dummy-key' }, { method: 'POST' });
  assert.equal(keyed.redirect, 'error');
  const session = withCredentialRedirect({}, { method: 'POST' }, { session: 'book-session' });
  assert.equal(session.redirect, 'error');

  const withKey = new XFuelClient({ baseUrl: 'https://api.chit402.com', apiKey: 'dummy-key' });
  const before = httpOf(withKey).defaults.maxRedirects;
  assert.doesNotThrow(() => refuseCredentialedRedirects(withKey as unknown as RedirectLockableClient, 'dummy-key'));
  assert.equal(httpOf(withKey).defaults.maxRedirects, 0);
  assert.notEqual(before, 0);

  const open = new XFuelClient({ baseUrl: 'https://api.chit402.com' });
  assert.doesNotThrow(() => refuseCredentialedRedirects(open as unknown as RedirectLockableClient, ''));
  assert.equal(httpOf(open).defaults.maxRedirects, 0);
});

test('refuseCredentialedRedirects refuses to run when the SDK http field is missing', () => {
  assert.throws(() => refuseCredentialedRedirects({}, ''), /redirect lock/);
  assert.throws(() => refuseCredentialedRedirects({ http: {} }, 'dummy-key'), /redirect lock/);
  const client = { http: { defaults: { maxRedirects: 5 } } };
  assert.doesNotThrow(() => refuseCredentialedRedirects(client, ''));
  assert.equal(client.http.defaults.maxRedirects, 0);
});

test('buildServer wires refuseCredentialedRedirects onto the SDK client', () => {
  let seen: XFuelClient | undefined;
  buildServer(
    {
      apiUrl: 'https://api.chit402.com',
      apiKey: '',
      transport: 'stdio',
      port: 3033,
      host: '127.0.0.1',
    },
    (cfg) => {
      seen = new XFuelClient({ baseUrl: cfg.apiUrl, apiKey: cfg.apiKey });
      return seen;
    },
  );
  assert.ok(seen);
  assert.doesNotThrow(() => httpOf(seen!));
  assert.equal(httpOf(seen!).defaults.maxRedirects, 0);
  assert.equal(seen!.baseUrl, 'https://api.chit402.com');
});

test('redactSecrets strips keys and sessions from log text', () => {
  const text = redactSecrets(
    'failed key=dummy-partner-key session=book-session-value',
    ['dummy-partner-key', 'book-session-value'],
  );
  assert.equal(text, 'failed key=[redacted] session=[redacted]');
  assert.doesNotMatch(text, /dummy-partner-key/);
  assert.doesNotMatch(text, /book-session-value/);
});

test('the default API URL is owned by config.ts, not the SDK', () => {
  assert.equal(DEFAULT_API_URL, 'https://api.chit402.com');
  withCleanEnv(() => {
    const { parsed, stderr } = parseOk([]);
    assert.equal(parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(parsed.config.apiKey, '');
    assert.equal(stderr, '');
  });
});

test('localhost.evil.com is not loopback and http to it is refused', () => {
  assert.equal(isLoopbackHost('localhost.evil.com'), false);
  assert.equal(isLoopbackHost('localhost.evil.com.'), false);
  assert.equal(isAllowedHttpHost('localhost.evil.com', '127.0.0.1'), false);
  withCleanEnv(() => {
    assert.throws(() => parseArgs(['--api-url', 'http://localhost.evil.com']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'http://localhost.evil.com.']), /https/);
  });
});

test('userinfo in the API URL is refused, including a password with an empty username', () => {
  withCleanEnv(() => {
    assert.throws(() => parseArgs(['--api-url', 'https://:pw@api.chit402.com']), /credentials/);
    assert.throws(() => parseArgs(['--api-url', 'https://user@api.chit402.com']), /credentials/);
    assert.throws(() => parseArgs(['--api-url', 'https://user:pw@api.chit402.com']), /credentials/);
  });
});

test('a whitespace-only env value is unset', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = '   ';
    process.env.CHIT402_API_KEY = '\n\t';
    process.env.XFUEL_API_URL = '   ';
    process.env.XFUEL_API_KEY = '   ';
    process.env.CHIT402_MCP_HOST = '  ';
    const { parsed, stderr } = parseOk([]);
    assert.equal(parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(parsed.config.apiKey, '');
    assert.equal(parsed.config.host, '127.0.0.1');
    assert.equal(stderr, '');
  });
});

test('whitespace-only CHIT402 URL falls through, and the key stays paired with that URL', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = '   ';
    process.env.CHIT402_API_KEY = 'chit-key-should-not-send';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.XFUEL_API_KEY = 'xfuel-key-ok';
    const { parsed, stderr } = parseOk([]);
    assert.equal(parsed.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(parsed.config.apiKey, '');
    assert.doesNotMatch(parsed.config.apiKey, /chit-key/);
    assert.match(stderr, /not sending the API key to api\.xfuel\.app/);
    assert.doesNotMatch(stderr, /chit-key-should-not-send/);
    assert.doesNotMatch(stderr, /xfuel-key-ok/);
  });
});

test('a CHIT402 key is not sent to an XFUEL_API_URL host', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = 'https://api.chit402.com';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.CHIT402_API_KEY = 'chit-key';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    const paired = parseOk([]);
    assert.equal(paired.parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(paired.parsed.config.apiKey, 'chit-key');
    assert.equal(paired.stderr, '');

    delete process.env.CHIT402_API_URL;
    delete process.env.CHIT_API_URL;
    const xfuelOnly = parseOk([]);
    assert.equal(xfuelOnly.parsed.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(xfuelOnly.parsed.config.apiKey, '');
    assert.doesNotMatch(xfuelOnly.parsed.config.apiKey, /chit-key/);
    assert.match(xfuelOnly.stderr, /not sending the API key to api\.xfuel\.app/);
    assert.doesNotMatch(xfuelOnly.stderr, /chit-key/);

    process.env.CHIT402_API_URL = 'https://api.chit402.com';
    const cliXfuel = parseOk(['--api-url', 'https://api.xfuel.app']);
    assert.equal(cliXfuel.parsed.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(cliXfuel.parsed.config.apiKey, '');
    assert.match(cliXfuel.stderr, /not sending the API key to api\.xfuel\.app/);
    assert.doesNotMatch(cliXfuel.stderr, /chit-key/);

    delete process.env.XFUEL_API_URL;
    process.env.CHIT402_API_URL = 'https://api.xfuel.app';
    const chitNameOnXfuelHost = parseOk([]);
    assert.equal(chitNameOnXfuelHost.parsed.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(chitNameOnXfuelHost.parsed.config.apiKey, '');
    assert.doesNotMatch(chitNameOnXfuelHost.parsed.config.apiKey, /chit-key/);
    assert.match(chitNameOnXfuelHost.stderr, /not sending the API key/);

    process.env.XFUEL_API_URL = 'https://gateway.example';
    delete process.env.CHIT402_API_URL;
    const other = parseOk([]);
    assert.equal(other.parsed.config.apiUrl, 'https://gateway.example');
    assert.equal(other.parsed.config.apiKey, '');
    assert.doesNotMatch(other.parsed.config.apiKey, /chit-key/);
    assert.match(other.stderr, /not sending the API key to gateway\.example/);

    delete process.env.CHIT402_API_URL;
    delete process.env.XFUEL_API_URL;
    delete process.env.CHIT402_API_KEY;
    const bare = parseOk([]);
    assert.equal(bare.parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(bare.parsed.config.apiKey, '');
    assert.equal(bare.stderr, '');
  });
});

test('CHIT keys are sent only to Chit402 hosts and loopback', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_KEY = 'chit-key';
    process.env.CHIT_API_KEY = 'alias-key';
    const edge = parseOk(['--api-url', 'https://edge.chit402.com']);
    assert.equal(edge.parsed.config.apiUrl, 'https://edge.chit402.com');
    assert.equal(edge.parsed.config.apiKey, 'chit-key');
    assert.notEqual(edge.parsed.config.apiKey, 'alias-key');
    assert.equal(edge.stderr, '');

    const loop = parseOk(['--api-url', 'http://127.0.0.1:9', '--api-key', 'cli-key']);
    assert.equal(loop.parsed.config.apiUrl, 'http://127.0.0.1:9');
    assert.equal(loop.parsed.config.apiKey, 'cli-key');
    assert.equal(loop.stderr, '');

    const other = parseOk(['--api-url', 'https://example.com']);
    assert.equal(other.parsed.config.apiUrl, 'https://example.com');
    assert.equal(other.parsed.config.apiKey, '');
    assert.match(other.stderr, /not sending the API key to example\.com/);
    assert.doesNotMatch(other.stderr, /chit-key/);
    assert.equal(other.stderr.split('\n').length, 1);

    const cliOther = parseOk(['--api-url', 'https://example.com', '--api-key', 'cli-key']);
    assert.equal(cliOther.parsed.config.apiKey, '');
    assert.match(cliOther.stderr, /not sending the API key to example\.com/);
    assert.doesNotMatch(cliOther.stderr, /cli-key/);
  });
});

test('CHIT402_API_KEY is not sent to a host that only shares the chit402.com suffix', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_KEY = 'chit402-key';
    const evil = parseOk(['--api-url', 'https://evilchit402.com']);
    assert.equal(evil.parsed.config.apiUrl, 'https://evilchit402.com');
    assert.equal(evil.parsed.config.apiKey, '');
    assert.notEqual(evil.parsed.config.apiKey, 'chit402-key');
    assert.doesNotMatch(evil.stderr, /chit402-key/);

    const nested = parseOk(['--api-url', 'https://chit402.com.evil.com']);
    assert.equal(nested.parsed.config.apiUrl, 'https://chit402.com.evil.com');
    assert.equal(nested.parsed.config.apiKey, '');
    assert.notEqual(nested.parsed.config.apiKey, 'chit402-key');

    const prefixed = parseOk(['--api-url', 'https://xchit402.com']);
    assert.equal(prefixed.parsed.config.apiUrl, 'https://xchit402.com');
    assert.equal(prefixed.parsed.config.apiKey, '');
    assert.notEqual(prefixed.parsed.config.apiKey, 'chit402-key');

    const real = parseOk(['--api-url', 'https://api.chit402.com']);
    assert.equal(real.parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(real.parsed.config.apiKey, 'chit402-key');
    assert.equal(real.stderr, '');
  });
});

test('the default host does not pick up an XFUEL key', () => {
  withCleanEnv(() => {
    process.env.XFUEL_API_KEY = 'xfuel-key-only';
    const { parsed, stderr } = parseOk([]);
    assert.equal(parsed.config.apiUrl, 'https://api.chit402.com');
    assert.equal(parsed.config.apiKey, '');
    assert.equal(stderr, '');
    assert.doesNotMatch(parsed.config.apiKey, /xfuel-key-only/);
  });
});

test('HTTP allowlist rejects lookalike hosts and accepts loopback plus the bind host', () => {
  assert.equal(isAllowedHttpHost('127.0.0.1:3033', '127.0.0.1'), true);
  assert.equal(isAllowedHttpHost('[::1]:3033', '127.0.0.1'), true);
  assert.equal(isAllowedHttpHost('localhost', '0.0.0.0'), true);
  assert.equal(isAllowedHttpHost('evil.example', '127.0.0.1'), false);
  assert.equal(isAllowedHttpHost('localhost.evil.com', '127.0.0.1'), false);
  assert.equal(isAllowedHttpHost(undefined, '127.0.0.1'), false);
  assert.equal(isAllowedOrigin(undefined, '127.0.0.1'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:3033', '127.0.0.1'), true);
  assert.equal(isAllowedOrigin('http://evil.example', '127.0.0.1'), false);
  assert.equal(isAllowedOrigin('http://localhost.evil.com', '127.0.0.1'), false);
  assert.equal(isAllowedOrigin('not a url', '127.0.0.1'), false);
  assert.equal(isAllowedOrigin('null', '127.0.0.1'), false);
  assert.equal(isAllowedOrigin('NULL', '127.0.0.1'), false);
  assert.equal(isAllowedOrigin(undefined, '127.0.0.1'), true);
});

test('redactSecrets replaces every match and ignores secrets shorter than 4 characters', () => {
  const secret = 'dummy-secret-value';
  const text = redactSecrets(`${secret} and ${secret} again`, [secret, 'abc', '']);
  assert.equal(text, '[redacted] and [redacted] again');
  assert.equal(redactSecrets('abc abc', ['abc']), 'abc abc');
});

test('server.json description stays within the registry limit', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const card = JSON.parse(readFileSync(join(here, '../../server.json'), 'utf8')) as { description: string };
  assert.equal(card.description.length <= 100, true);
  assert.ok(card.description.length >= 1);
});

test('unknown flags are ignored rather than crashing', () => {
  withCleanEnv(() => {
    const { parsed } = parseOk(['--not-a-real-flag', '--http']);
    const { config, action } = parsed;
    assert.equal(action, undefined);
    assert.equal(config.transport, 'http');
    assert.equal(config.host, '127.0.0.1');
  });
});

test('invalid --port falls back to the default', () => {
  withCleanEnv(() => {
    const { parsed } = parseOk(['--port', 'not-a-number']);
    const { config } = parsed;
    assert.equal(config.port, 3033);
  });
});

test('CHIT402_BOOK_TOKEN wins over CHIT_BOOK_TOKEN and redactSecrets strips it', () => {
  withCleanEnv(() => {
    process.env.CHIT_BOOK_TOKEN = 'chit-book-token-alias';
    process.env.CHIT402_BOOK_TOKEN = 'chit402-book-token-primary';
    assert.equal(resolveBookToken(), 'chit402-book-token-primary');
    delete process.env.CHIT402_BOOK_TOKEN;
    assert.equal(resolveBookToken(), 'chit-book-token-alias');
    const redacted = redactSecrets(
      'session=chit-book-token-alias leaked',
      [resolveBookToken()],
    );
    assert.equal(redacted, 'session=[redacted] leaked');
    assert.doesNotMatch(redacted, /chit-book-token-alias/);
    process.env.CHIT402_BOOK_TOKEN = '   ';
    process.env.CHIT_BOOK_TOKEN = 'chit-book-token-alias';
    assert.equal(resolveBookToken(), 'chit-book-token-alias');
  });
});
