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

test('defaults to stdio, loopback, and the hosted gateway when nothing is set', () => {
  withCleanEnv(() => {
    const { config, action } = parseArgs([]);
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
    const parsed = parseArgs(['--payer-private-key', '0x1234']);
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
    const json = JSON.stringify(parseArgs([]).config);
    assert.doesNotMatch(json, /rpc\.example|0xVerifier|0xRegistry|0xErc|0xStake/);
  });
});

test('CLI flags override defaults', () => {
  withCleanEnv(() => {
    const { config } = parseArgs([
      '--http',
      '--port', '4100',
      '--host', 'localhost',
      '--api-url', 'http://localhost:3002',
      '--api-key', 'sk_test_123',
    ]);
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
    const { config } = parseArgs(['--stdio', '--port', '6000', '--api-url', 'https://cli-host.example']);
    assert.equal(config.transport, 'stdio');
    assert.equal(config.port, 6000);
    assert.equal(config.apiUrl, 'https://cli-host.example');
  });
});

test('environment variables are used when no CLI flag is given', () => {
  withCleanEnv(() => {
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.XFUEL_API_KEY = 'sk_env_key';
    process.env.XFUEL_MCP_AUTH_TOKEN = 'bearer-token';
    process.env.XFUEL_MCP_HOST = '127.0.0.1';
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://api.xfuel.app');
    assert.equal(config.apiKey, 'sk_env_key');
    assert.equal(config.httpAuthToken, 'bearer-token');
    assert.equal(config.host, '127.0.0.1');
  });
});

test('--help and --version short-circuit with an action', () => {
  withCleanEnv(() => {
    assert.equal(parseArgs(['--help']).action, 'help');
    assert.equal(parseArgs(['-h']).action, 'help');
    assert.equal(parseArgs(['--version']).action, 'version');
    assert.equal(parseArgs(['-v']).action, 'version');
  });
});

test('CHIT402 env names take precedence over CHIT and XFUEL aliases', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = 'https://api.chit402.com';
    process.env.CHIT_API_URL = 'https://chit.example';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.CHIT402_API_KEY = 'chit402-key';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    process.env.CHIT402_MCP_AUTH_TOKEN = 'chit-token';
    process.env.XFUEL_MCP_AUTH_TOKEN = 'xfuel-token';
    process.env.CHIT402_MCP_HOST = '127.0.0.1';
    process.env.XFUEL_MCP_HOST = '0.0.0.0';
    process.env.CHIT402_MCP_TRANSPORT = 'stdio';
    process.env.XFUEL_MCP_TRANSPORT = 'http';
    process.env.CHIT402_MCP_PORT = '4040';
    process.env.XFUEL_MCP_PORT = '5050';
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://api.chit402.com');
    assert.equal(config.apiKey, 'chit402-key');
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
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://chit.example');
    assert.equal(config.apiKey, 'chit-key');
  });
});

test('XFUEL aliases still resolve when CHIT402 names are unset', () => {
  withCleanEnv(() => {
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://api.xfuel.app');
    assert.equal(config.apiKey, 'xfuel-key');
  });
});

test('http API URLs are limited to loopback', () => {
  withCleanEnv(() => {
    assert.equal(parseArgs(['--api-url', 'http://127.0.0.1:3002']).config.apiUrl, 'http://127.0.0.1:3002');
    assert.equal(parseArgs(['--api-url', 'http://localhost:3002']).config.apiUrl, 'http://localhost:3002');
    assert.equal(parseArgs(['--api-url', 'http://[::1]:3002']).config.apiUrl, 'http://[::1]:3002');
    assert.equal(parseArgs(['--api-url', 'https://api.chit402.com']).config.apiUrl, 'https://api.chit402.com');
    assert.throws(() => parseArgs(['--api-url', 'http://evil.example']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'http://10.0.0.8:3002']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'not a url']), /https/);
    assert.throws(() => parseArgs(['--api-url', 'https://user:secret@api.chit402.com']), /credentials/);
  });
});

test('--help does not throw on an unsafe API URL', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = 'http://evil.example';
    assert.equal(parseArgs(['--help']).action, 'help');
  });
});

test('non-loopback HTTP bind requires an auth token', () => {
  withCleanEnv(() => {
    assert.throws(() => parseArgs(['--http', '--host', '0.0.0.0']), /CHIT402_MCP_AUTH_TOKEN/);
    assert.throws(() => parseArgs(['--http', '--host', '192.168.1.9']), /XFUEL_MCP_AUTH_TOKEN/);
    process.env.CHIT402_MCP_AUTH_TOKEN = 'dummy-bind-token';
    const locked = parseArgs(['--http', '--host', '0.0.0.0']);
    assert.equal(locked.config.httpAuthToken, 'dummy-bind-token');
    delete process.env.CHIT402_MCP_AUTH_TOKEN;
    process.env.XFUEL_MCP_AUTH_TOKEN = 'legacy-bind-token';
    const legacy = parseArgs(['--http', '--host', '0.0.0.0']);
    assert.equal(legacy.config.httpAuthToken, 'legacy-bind-token');
    const loopback = parseArgs(['--http']);
    assert.equal(loopback.config.host, '127.0.0.1');
    assert.equal(loopback.config.httpAuthToken, 'legacy-bind-token');
  });
});

test('stdio does not require a token even if host is non-loopback', () => {
  withCleanEnv(() => {
    const { config } = parseArgs(['--stdio', '--host', '0.0.0.0']);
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
  refuseCredentialedRedirects(withKey as unknown as RedirectLockableClient, 'dummy-key');
  assert.equal(httpOf(withKey).defaults.maxRedirects, 0);
  assert.notEqual(before, 0);

  const open = new XFuelClient({ baseUrl: 'https://api.chit402.com' });
  refuseCredentialedRedirects(open as unknown as RedirectLockableClient, '');
  assert.equal(httpOf(open).defaults.maxRedirects, 0);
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
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, '../config.ts'), 'utf8');
  assert.equal(DEFAULT_API_URL, 'https://api.chit402.com');
  assert.doesNotMatch(source, /from 'xfuel-sdk'/);
  assert.doesNotMatch(source, /DEFAULT_BASE_URL/);
  withCleanEnv(() => {
    assert.equal(parseArgs([]).config.apiUrl, 'https://api.chit402.com');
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
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://api.chit402.com');
    assert.equal(config.apiKey, '');
    assert.equal(config.host, '127.0.0.1');
  });
});

test('whitespace-only CHIT402 URL falls through, and the key stays paired with that URL', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = '   ';
    process.env.CHIT402_API_KEY = 'chit-key-should-not-send';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.XFUEL_API_KEY = 'xfuel-key-ok';
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://api.xfuel.app');
    assert.equal(config.apiKey, 'xfuel-key-ok');
    assert.doesNotMatch(config.apiKey, /chit-key/);
  });
});

test('a CHIT402 key is not sent to an XFUEL_API_URL host', () => {
  withCleanEnv(() => {
    process.env.CHIT402_API_URL = 'https://api.chit402.com';
    process.env.XFUEL_API_URL = 'https://api.xfuel.app';
    process.env.CHIT402_API_KEY = 'chit-key';
    process.env.XFUEL_API_KEY = 'xfuel-key';
    const paired = parseArgs([]);
    assert.equal(paired.config.apiUrl, 'https://api.chit402.com');
    assert.equal(paired.config.apiKey, 'chit-key');

    delete process.env.CHIT402_API_URL;
    delete process.env.CHIT_API_URL;
    const xfuelOnly = parseArgs([]);
    assert.equal(xfuelOnly.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(xfuelOnly.config.apiKey, 'xfuel-key');

    process.env.CHIT402_API_URL = 'https://api.chit402.com';
    const cliXfuel = parseArgs(['--api-url', 'https://api.xfuel.app']);
    assert.equal(cliXfuel.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(cliXfuel.config.apiKey, 'xfuel-key');

    delete process.env.XFUEL_API_URL;
    process.env.CHIT402_API_URL = 'https://api.xfuel.app';
    const chitNameOnXfuelHost = parseArgs([]);
    assert.equal(chitNameOnXfuelHost.config.apiUrl, 'https://api.xfuel.app');
    assert.equal(chitNameOnXfuelHost.config.apiKey, 'xfuel-key');
    assert.doesNotMatch(chitNameOnXfuelHost.config.apiKey, /chit-key/);

    delete process.env.CHIT402_API_URL;
    delete process.env.XFUEL_API_URL;
    delete process.env.CHIT402_API_KEY;
    const bare = parseArgs([]);
    assert.equal(bare.config.apiUrl, 'https://api.chit402.com');
    assert.equal(bare.config.apiKey, '');
  });
});

test('the default host does not pick up an XFUEL key', () => {
  withCleanEnv(() => {
    process.env.XFUEL_API_KEY = 'xfuel-key-only';
    const { config } = parseArgs([]);
    assert.equal(config.apiUrl, 'https://api.chit402.com');
    assert.equal(config.apiKey, '');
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
    const { config, action } = parseArgs(['--not-a-real-flag', '--http']);
    assert.equal(action, undefined);
    assert.equal(config.transport, 'http');
    assert.equal(config.host, '127.0.0.1');
  });
});

test('invalid --port falls back to the default', () => {
  withCleanEnv(() => {
    const { config } = parseArgs(['--port', 'not-a-number']);
    assert.equal(config.port, 3033);
  });
});
