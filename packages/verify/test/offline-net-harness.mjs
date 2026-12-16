/**
 * Child preload for the offline CLI tests. Counts every network primitive
 * and never calls the real one, so a run cannot reach a production host.
 *
 * CHIT402_NET_TRACE is a file. Each call appends one JSON line.
 * CHIT402_STUB_HISTORY=1 answers /.well-known/issuer-history.json with the
 * bytes of issuer-history.v2.snapshot.json. Every other read fails closed.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const trace = process.env.CHIT402_NET_TRACE || '';

function record(kind, detail) {
  if (!trace) return;
  appendFileSync(trace, `${JSON.stringify({ kind, detail: String(detail) })}\n`);
}

function historyBody() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return readFileSync(path.join(here, '..', 'issuer-history.v2.snapshot.json'));
}

function describe(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof URL !== 'undefined' && value instanceof URL) return value.href;
  if (typeof value === 'object') {
    return value.href || value.host || value.hostname || value.path || '';
  }
  return String(value);
}

globalThis.fetch = async (input) => {
  const href = describe(input);
  record('fetch', href);
  if (process.env.CHIT402_STUB_HISTORY === '1' && href.includes('/.well-known/issuer-history.json')) {
    return new Response(historyBody(), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return new Response('offline-stub', { status: 599 });
};

function fakeRequest(kind, target) {
  record(kind, target);
  const req = new EventEmitter();
  req.end = () => {
    queueMicrotask(() => {
      req.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    });
    return req;
  };
  req.write = () => true;
  req.abort = () => {};
  req.destroy = () => req;
  req.setHeader = () => {};
  req.getHeader = () => undefined;
  req.removeHeader = () => {};
  req.setTimeout = () => req;
  req.setNoDelay = () => req;
  req.flushHeaders = () => {};
  return req;
}

function requestTarget(url, options) {
  if (typeof url === 'string' || (typeof URL !== 'undefined' && url instanceof URL)) return describe(url);
  if (url && typeof url === 'object' && (url.host || url.hostname || url.href || url.path)) {
    return describe(url);
  }
  return describe(options);
}

http.request = function request(url, options) {
  return fakeRequest('http.request', requestTarget(url, options));
};
http.get = function get(url, options, callback) {
  const req = http.request(url, options, callback);
  req.end();
  return req;
};
https.request = function request(url, options) {
  return fakeRequest('https.request', requestTarget(url, options));
};
https.get = function get(url, options, callback) {
  const req = https.request(url, options, callback);
  req.end();
  return req;
};

net.Socket.prototype.connect = function connect(...args) {
  record('net.Socket.connect', args.map((part) => describe(part)).join(' '));
  queueMicrotask(() => {
    this.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  });
  return this;
};

tls.connect = function connect(...args) {
  record('tls.connect', args.map((part) => describe(part)).join(' '));
  const sock = new EventEmitter();
  sock.destroy = () => sock;
  sock.end = () => sock;
  sock.write = () => true;
  sock.setTimeout = () => sock;
  sock.setNoDelay = () => sock;
  queueMicrotask(() => {
    sock.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  });
  return sock;
};

function refuseLookup(hostname, options, callback) {
  record('dns.lookup', hostname);
  const done = typeof options === 'function' ? options : callback;
  const err = Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' });
  if (typeof done === 'function') queueMicrotask(() => done(err));
}

dns.lookup = refuseLookup;
if (dns.promises) {
  dns.promises.lookup = async (hostname) => {
    record('dns.lookup', hostname);
    throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' });
  };
}
