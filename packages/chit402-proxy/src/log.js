const HEADER_NAMES = [
  'authorization',
  'api-key',
  'x-api-key',
  'x-goog-api-key',
  'x-chit-sidecar-key',
];

const HEADER_RE = new RegExp(
  `\\b(${HEADER_NAMES.join('|')})\\b(\\s*[:=]\\s*)([^\\s,;]+(?:\\s+[^\\s,;]+)?)`,
  'gi',
);

const MAX_RECENT_SECRETS = 64;

export function createLogger({ stdout = process.stdout, stderr = process.stderr, secrets = [] } = {}) {
  const pinned = new Set();
  const providerPinned = new Set();
  const recent = [];

  function remember(setOrList, value) {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (!text) return;
    if (setOrList instanceof Set) setOrList.add(text);
    else if (!setOrList.includes(text)) setOrList.push(text);
    const space = text.indexOf(' ');
    if (space > 0 && space < text.length - 1) {
      const token = text.slice(space + 1).trim();
      if (!token) return;
      if (setOrList instanceof Set) setOrList.add(token);
      else if (!setOrList.includes(token)) setOrList.push(token);
    }
  }

  function addSecret(value, { pin = false, provider = false } = {}) {
    if (pin) {
      remember(pinned, value);
      return;
    }
    if (provider) {
      remember(providerPinned, value);
      return;
    }
    remember(recent, value);
    while (recent.length > MAX_RECENT_SECRETS) recent.shift();
  }

  function setProviderSecrets(values) {
    providerPinned.clear();
    for (const value of values || []) addSecret(value, { provider: true });
  }

  for (const value of secrets) addSecret(value, { pin: true });

  function knownSecrets() {
    return [...pinned, ...providerPinned, ...recent];
  }

  function redactString(input) {
    let text = String(input);
    text = text.replace(HEADER_RE, (_, name, sep) => `${name}${sep}[redacted]`);
    for (const secret of knownSecrets()) {
      if (!secret) continue;
      if (text.includes(secret)) text = text.split(secret).join('[redacted]');
    }
    return text;
  }

  function redact(value, depth = 0) {
    if (depth > 8) return '[redacted]';
    if (value == null) return value;
    if (typeof value === 'string') return redactString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const [key, child] of Object.entries(value)) {
        if (HEADER_NAMES.includes(String(key).toLowerCase())) {
          out[key] = '[redacted]';
        } else {
          out[key] = redact(child, depth + 1);
        }
      }
      return out;
    }
    return redactString(String(value));
  }

  function write(stream, code, extra) {
    const payload = extra == null ? { code } : { code, ...redact(extra) };
    stream.write(`${JSON.stringify(payload)}\n`);
  }

  return {
    addSecret,
    setProviderSecrets,
    redact,
    redactString,
    info(code, extra) {
      write(stdout, code, extra);
    },
    error(code, extra) {
      write(stderr, code, extra);
    },
  };
}
