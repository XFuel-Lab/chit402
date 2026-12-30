import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const AGENT_ID = /^[1-9][0-9]{0,15}$/;
export const ID_TEXT = /^[A-Za-z0-9._:-]{1,128}$/;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8402;
export const DEFAULT_GATEWAY = 'https://api.chit402.com';
export const DEFAULT_QUEUE_MAX_MB = 50;
export const QUEUE_MAX_BYTES_DEFAULT = 50 * 1024 * 1024;
export const KEY_MAX_LEN = 512;
export const VERSION = '0.1.0';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function defaultDataDir() {
  return path.join(os.homedir(), '.chit402', 'proxy');
}

export function bareHostname(host) {
  const text = String(host || '').trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) return text.slice(1, -1);
  return text;
}

export function isLoopbackHost(host) {
  const text = bareHostname(host);
  return LOOPBACK_HOSTS.has(text) || text === '::1';
}

function ipv4Octets(host) {
  if (net.isIP(host) !== 4) return null;
  return host.split('.').map((part) => Number(part));
}

export function isPrivateLanHost(host) {
  const text = bareHostname(host);
  const v4 = ipv4Octets(text);
  if (v4) {
    if (v4[0] === 10) return true;
    if (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) return true;
    if (v4[0] === 192 && v4[1] === 168) return true;
    if (v4[0] === 169 && v4[1] === 254) return true;
    return false;
  }
  if (net.isIP(text) !== 6) return false;
  if (text === '::1') return true;
  const first = text.startsWith(':') ? '' : text.split(':')[0];
  if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
  const hextet = `${first.padStart(4, '0')}:`;
  if (/^f[cd][0-9a-f]{2}:/.test(hextet)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(hextet)) return true;
  return false;
}

export function allowsHttpUpstream(host) {
  return isLoopbackHost(host) || isPrivateLanHost(host);
}

export function isWildcardHost(host) {
  const text = String(host || '');
  return text === '0.0.0.0' || text === '::' || text === '[::]';
}

function fail(message) {
  const err = new Error(message);
  err.code = 'config_error';
  return err;
}

export function parseArgs(argv) {
  const out = {
    help: false,
    version: false,
    upstream: null,
    agentId: null,
    host: null,
    port: null,
    dataDir: null,
    gateway: null,
    queueMaxMb: null,
    allowedHosts: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) throw fail(`missing_value:${arg}`);
      i += 1;
      return value;
    };
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else if (arg === '--upstream') out.upstream = next();
    else if (arg === '--agent-id') out.agentId = next();
    else if (arg === '--host') out.host = next();
    else if (arg === '--port') out.port = next();
    else if (arg === '--data-dir') out.dataDir = next();
    else if (arg === '--gateway') out.gateway = next();
    else if (arg === '--queue-max-mb') out.queueMaxMb = next();
    else if (arg === '--allowed-host') out.allowedHosts.push(next());
    else throw fail(`unknown_option:${arg}`);
  }
  return out;
}

export function helpText() {
  return [
    'chit402-proxy --upstream <url> [options]',
    '',
    'Local drop-in proxy for any OpenAI-compatible provider.',
    '',
    'Options:',
    '  --upstream <url>       Required. HTTP is allowed for localhost, loopback and private LAN IP addresses; every other hostname needs https.',
    '  --agent-id <id>        Book to upload to. Also CHIT402_AGENT_ID.',
    '  --host <address>       Listen address. Default 127.0.0.1.',
    '  --port <port>          Listen port. Default 8402. 0 picks a free port.',
    '  --data-dir <path>      Local state. Default ~/.chit402/proxy.',
    '  --gateway <url>        Chit402 gateway. Default https://api.chit402.com.',
    '  --queue-max-mb <n>     Pending queue cap in MiB. Default 50.',
    '  --allowed-host <host>  Required Host value when listening on a wildcard address.',
    '  --help                 Show this help.',
    '  --version              Show the version.',
    '',
    'Sidecar key: set CHIT402_SIDECAR_KEY, or paste it when prompted.',
    '',
  ].join('\n');
}

export function parseHttpUrl(raw, { allowHttp = false, allowHttpHost = null, label = 'url' } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) throw fail(`${label}_required`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw fail(`${label}_invalid`);
  }
  if (url.username || url.password) throw fail(`${label}_userinfo`);
  if (url.search) throw fail(`${label}_query`);
  if (url.hash) throw fail(`${label}_fragment`);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:') {
    if (allowHttp && (!allowHttpHost || allowHttpHost(url.hostname))) return url;
    throw fail(`${label}_https_required`);
  }
  throw fail(`${label}_protocol`);
}

export function parseUpstream(raw) {
  const url = parseHttpUrl(raw, {
    allowHttp: true,
    allowHttpHost: allowsHttpUpstream,
    label: 'upstream',
  });
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw fail('upstream_protocol');
  return url;
}

export function parseGateway(raw) {
  return parseHttpUrl(raw, {
    allowHttp: true,
    allowHttpHost: isLoopbackHost,
    label: 'gateway',
  });
}

export function parseAgentId(raw) {
  const text = String(raw ?? '').trim();
  if (!AGENT_ID.test(text)) throw fail('invalid_agent_id');
  return text;
}

export function parseSidecarKey(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw fail('sidecar_key_empty');
  if (text.length > KEY_MAX_LEN) throw fail('sidecar_key_too_long');
  return text;
}

export function parsePort(raw, fallback = DEFAULT_PORT) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw fail('invalid_port');
  return n;
}

export function parseQueueMaxMb(raw, fallback = DEFAULT_QUEUE_MAX_MB) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw fail('invalid_queue_max_mb');
  return n;
}

function noFollow() {
  return fs.constants.O_NOFOLLOW ?? 0;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* Windows may ignore mode bits */
  }
}

export function assertNotSymlink(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) {
      const err = new Error('symlink_refused');
      err.code = 'ELOOP';
      throw err;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
}

export function atomicWriteFile(file, body, mode = 0o600) {
  const dir = path.dirname(file);
  ensureDir(dir);
  assertNotSymlink(file);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow();
  const fd = fs.openSync(tmp, flags, mode);
  try {
    fs.writeSync(fd, body, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    /* ignore */
  }
  try {
    const dfd = fs.openSync(dir, fs.constants.O_RDONLY | noFollow());
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    /* directory fsync is best effort */
  }
}

export function readJsonFile(file) {
  assertNotSymlink(file);
  const flags = fs.constants.O_RDONLY | noFollow();
  const fd = fs.openSync(file, flags);
  try {
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

export function loadSavedConfig(dataDir) {
  const file = path.join(dataDir, 'config.json');
  try {
    return readJsonFile(file);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ELOOP')) return {};
    if (err instanceof SyntaxError) return {};
    throw err;
  }
}

export function saveConfig(dataDir, config) {
  ensureDir(dataDir);
  const body = `${JSON.stringify(config, null, 2)}\n`;
  atomicWriteFile(path.join(dataDir, 'config.json'), body, 0o600);
}

export function newSidecarId(randomBytes = crypto.randomBytes) {
  return `sc_${randomBytes(16).toString('hex')}`;
}

export async function promptHidden(stdin, stderr, prompt) {
  stderr.write(prompt);
  if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  stdin.resume();
  let text = '';
  return await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      const s = String(chunk);
      for (const ch of s) {
        if (ch === '\n' || ch === '\r') {
          cleanup();
          stderr.write('\n');
          resolve(text);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          reject(fail('interrupted'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          text = text.slice(0, -1);
          continue;
        }
        text += ch;
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      if (typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    };
    stdin.on('data', onData);
  });
}

export async function resolveConfig({
  argv = [],
  env = process.env,
  stdin = process.stdin,
  stderr = process.stderr,
  randomBytes = crypto.randomBytes,
} = {}) {
  const args = parseArgs(argv);
  if (args.help) return { help: true, helpText: helpText() };
  if (args.version) return { version: true, versionText: `${VERSION}\n` };
  if (!args.upstream) throw fail('upstream_required');

  const dataDir = path.resolve(args.dataDir || defaultDataDir());
  ensureDir(dataDir);
  const saved = loadSavedConfig(dataDir);

  const upstreamUrl = parseUpstream(args.upstream);
  const gatewayUrl = parseGateway(args.gateway || saved.gateway || DEFAULT_GATEWAY);
  const host = args.host || DEFAULT_HOST;
  const port = parsePort(args.port, DEFAULT_PORT);
  const queueMaxMb = parseQueueMaxMb(args.queueMaxMb, DEFAULT_QUEUE_MAX_MB);
  const queueMaxBytes = Math.floor(queueMaxMb * 1024 * 1024);

  if (isWildcardHost(host) && args.allowedHosts.length === 0 && !(saved.allowed_hosts || []).length) {
    throw fail('allowed_host_required');
  }

  let agentId = null;
  if (args.agentId) agentId = parseAgentId(args.agentId);
  else if (env.CHIT402_AGENT_ID) agentId = parseAgentId(env.CHIT402_AGENT_ID);
  else if (saved.agent_id) agentId = parseAgentId(saved.agent_id);
  else throw fail('agent_id_required');

  let sidecarKey = null;
  if (env.CHIT402_SIDECAR_KEY) {
    sidecarKey = parseSidecarKey(env.CHIT402_SIDECAR_KEY);
  } else if (saved.sidecar_key) {
    sidecarKey = parseSidecarKey(saved.sidecar_key);
  } else if (stdin && stdin.isTTY) {
    const pasted = await promptHidden(stdin, stderr, 'Sidecar key: ');
    sidecarKey = parseSidecarKey(pasted);
  } else {
    throw fail('Set CHIT402_SIDECAR_KEY');
  }

  let sidecarId = typeof saved.sidecar_id === 'string' && ID_TEXT.test(saved.sidecar_id)
    ? saved.sidecar_id
    : newSidecarId(randomBytes);

  const allowedHosts = args.allowedHosts.length ? args.allowedHosts : (saved.allowed_hosts || []);

  const persisted = {
    sidecar_id: sidecarId,
    agent_id: agentId,
    sidecar_key: sidecarKey,
    gateway: gatewayUrl.href.replace(/\/$/, '') === gatewayUrl.origin ? gatewayUrl.origin : gatewayUrl.href.replace(/\/$/, ''),
    allowed_hosts: allowedHosts,
  };
  if (gatewayUrl.pathname && gatewayUrl.pathname !== '/') {
    persisted.gateway = `${gatewayUrl.origin}${gatewayUrl.pathname.replace(/\/$/, '')}`;
  } else {
    persisted.gateway = gatewayUrl.origin;
  }
  saveConfig(dataDir, persisted);

  return {
    help: false,
    version: false,
    upstream: upstreamUrl,
    gateway: new URL(persisted.gateway),
    host,
    port,
    dataDir,
    agentId,
    sidecarKey,
    sidecarId,
    queueMaxBytes,
    queueMaxMb,
    allowedHosts,
  };
}

export function stripTrailingSlashPath(pathname) {
  if (!pathname || pathname === '/') return '';
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}
