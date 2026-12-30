import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { URL } from 'node:url';
import { stripTrailingSlashPath } from './config.js';

export const FOLLOW_UPSTREAM_REDIRECTS = false;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const ENCODED_TRICKS = /%(?:2e|2f|5c|40|25|00)/i;

export function headerPairs(rawHeaders) {
  const pairs = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    pairs.push([rawHeaders[i], rawHeaders[i + 1]]);
  }
  return pairs;
}

export function countHeader(pairs, name) {
  const want = name.toLowerCase();
  return pairs.filter(([key]) => String(key).toLowerCase() === want).length;
}

export function headerValues(pairs, name) {
  const want = name.toLowerCase();
  return pairs.filter(([key]) => String(key).toLowerCase() === want).map(([, value]) => value);
}

export function connectionTokens(pairs) {
  const tokens = new Set();
  for (const value of headerValues(pairs, 'connection')) {
    for (const part of String(value).split(',')) {
      const token = part.trim().toLowerCase();
      if (token) tokens.add(token);
    }
  }
  return tokens;
}

export function stripHeaders(pairs, { replaceHost = null } = {}) {
  const named = connectionTokens(pairs);
  const out = [];
  for (const [name, value] of pairs) {
    const lower = String(name).toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (named.has(lower)) continue;
    if (lower === 'x-chit-sidecar-key') continue;
    if (replaceHost && lower === 'host') continue;
    out.push([name, value]);
  }
  if (replaceHost) out.push(['Host', replaceHost]);
  return out;
}

export function pairsToOutgoing(pairs) {
  const headers = Object.create(null);
  for (const [name, value] of pairs) {
    if (Object.prototype.hasOwnProperty.call(headers, name)) {
      const prev = headers[name];
      headers[name] = Array.isArray(prev) ? prev.concat(value) : [prev, value];
    } else {
      headers[name] = value;
    }
  }
  return headers;
}

export function tlsServername(hostname) {
  const host = String(hostname || '');
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bare)) return undefined;
  return host;
}

function hasControl(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function invalidPercent(path) {
  for (let i = 0; i < path.length; i += 1) {
    if (path[i] !== '%') continue;
    const hex = path.slice(i + 1, i + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return true;
  }
  return false;
}

export function pathUnsafe(rawPath) {
  if (typeof rawPath !== 'string') return true;
  if (rawPath.startsWith('//')) return true;
  if (rawPath.includes('@')) return true;
  if (rawPath.includes('\\')) return true;
  if (rawPath.includes('#')) return true;
  if (hasControl(rawPath)) return true;
  if (invalidPercent(rawPath)) return true;
  if (ENCODED_TRICKS.test(rawPath)) return true;
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

export function requestTargetUnsafe(target) {
  if (typeof target !== 'string' || !target) return true;
  if (target === '*') return true;
  if (target.startsWith('//')) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return true;
  if (!target.startsWith('/')) return true;
  return false;
}

export function splitTarget(target) {
  const q = target.indexOf('?');
  if (q < 0) return { path: target, query: '' };
  return { path: target.slice(0, q), query: target.slice(q) };
}

export function hostHeaderUnsafe(value) {
  if (typeof value !== 'string' || !value) return true;
  if (value.includes('@')) return true;
  return false;
}

export function acceptedHosts({ host, port, allowedHosts }) {
  const hosts = new Set();
  const add = (name) => {
    hosts.add(`${name}:${port}`.toLowerCase());
    hosts.add(`${name}:${port}`);
    if ((port === 80 || port === 443) && !String(name).includes(':')) {
      hosts.add(String(name));
      hosts.add(String(name).toLowerCase());
    }
    if (name.includes(':') && !name.startsWith('[')) {
      hosts.add(`[${name}]:${port}`);
      hosts.add(`[${name}]:${port}`.toLowerCase());
    }
  };
  add(host);
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (loopback) {
    add('127.0.0.1');
    add('localhost');
    add('::1');
    add('[::1]');
  }
  for (const extra of allowedHosts || []) {
    if (extra.includes(':')) hosts.add(extra);
    else add(extra);
  }
  return hosts;
}

export function hostAllowed(value, accepted) {
  if (hostHeaderUnsafe(value)) return false;
  return accepted.has(String(value).toLowerCase()) || accepted.has(String(value));
}

export function mapUpstreamUrl(upstream, localPath, query) {
  const basePath = stripTrailingSlashPath(upstream.pathname);
  let upstreamPath;
  if (localPath === '/v1' || localPath.startsWith('/v1/')) {
    const rest = localPath === '/v1' ? '' : localPath.slice(3);
    upstreamPath = `${basePath}${rest}` || '/';
  } else {
    upstreamPath = localPath;
  }
  const path = upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`;
  const href = `${upstream.origin}${path}${query || ''}`;
  const url = new URL(href);
  url.hrefExact = href;
  url.pathExact = `${path}${query || ''}`;
  return url;
}

export function isRecordedPath(method, localPath) {
  return method === 'POST' && localPath === '/v1/chat/completions';
}

export function framingUnsafe(pairs) {
  const lengths = headerValues(pairs, 'content-length');
  const encodings = headerValues(pairs, 'transfer-encoding');
  if (lengths.length && encodings.length) return true;
  if (lengths.length > 1) {
    const first = String(lengths[0]).trim();
    if (lengths.some((value) => String(value).trim() !== first)) return true;
    if (lengths.length > 1) return true;
  }
  if (encodings.length) {
    if (encodings.length > 1) return true;
    if (String(encodings[0]).trim().toLowerCase() !== 'chunked') return true;
  }
  if (lengths.length === 1) {
    const text = String(lengths[0]).trim();
    if (!/^[0-9]+$/.test(text)) return true;
  }
  return false;
}

export function sendLocal(res, status, message, { close = false } = {}) {
  const body = `${message}\n`;
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    Connection: close ? 'close' : 'keep-alive',
  });
  res.end(body);
}

export function writeResponseHeaders(res, status, pairs) {
  const headers = pairsToOutgoing(pairs);
  res.writeHead(status, headers);
}

export function upstreamRequest(url, { method, headers, timeoutMs = 60_000 }) {
  const lib = url.protocol === 'https:' ? https : http;
  const req = lib.request({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathExact || `${url.pathname}${url.search}`,
    method,
    headers,
    timeout: timeoutMs,
    servername: tlsServername(url.hostname),
  });
  req.setTimeout(timeoutMs);
  return req;
}

export function collectSecrets(pairs) {
  const secrets = [];
  for (const name of ['authorization', 'api-key', 'x-api-key', 'x-goog-api-key']) {
    for (const value of headerValues(pairs, name)) {
      secrets.push(String(value));
      if (name === 'authorization') {
        const text = String(value);
        const space = text.indexOf(' ');
        if (space > 0) secrets.push(text.slice(space + 1).trim());
      }
    }
  }
  return secrets.filter(Boolean);
}
