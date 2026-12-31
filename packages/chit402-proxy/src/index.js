import http from 'node:http';
import { resolveConfig } from './config.js';
import { createLogger } from './log.js';
import { openStore, encodeSalt, randomId } from './store.js';
import { createSync } from './sync.js';
import {
  createDigest,
  REQUEST_DOMAIN,
  RESPONSE_DOMAIN,
  newSalt,
  requestDigest,
  responseDigest,
  parseContentEncodingHeaders,
  readRequestMeta,
  buildUploadRow,
  validateRow,
  rowContainsSecret,
  emptyUsage,
  usageFrom,
  ResponseObserver,
  reserveObserve,
  MAX_REQUEST_CAPTURE,
} from './observe.js';
import {
  headerPairs,
  countHeader,
  headerValues,
  stripHeaders,
  pairsToOutgoing,
  pathUnsafe,
  requestTargetUnsafe,
  splitTarget,
  hostAllowed,
  acceptedHosts,
  mapUpstreamUrl,
  isRecordedPath,
  framingUnsafe,
  sendLocal,
  writeResponseHeaders,
  upstreamRequest,
  collectSecrets,
  FOLLOW_UPSTREAM_REDIRECTS,
} from './forward.js';

const GROUP_MAX = 10_000;
const SHUTDOWN_MS = 2_000;

function nowIso(now) {
  return new Date(now()).toISOString();
}

function finishIso(started, now) {
  const finished = nowIso(now);
  if (Date.parse(finished) < Date.parse(started)) return started;
  return finished;
}

export async function create(options = {}) {
  return start({ ...options, listen: false });
}

export async function start(options = {}) {
  const argv = options.argv ?? [];
  const env = options.env ?? process.env;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const now = options.now ?? (() => Date.now());
  const randomBytes = options.randomBytes;
  const timers = options.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
  const exitProcess = typeof options.exit === 'function' ? options.exit : (code) => process.exit(code);

  const config = options.config || await resolveConfig({ argv, env, stdin, stderr, randomBytes });
  if (config.help) {
    stdout.write(config.helpText);
    return 0;
  }
  if (config.version) {
    stdout.write(config.versionText);
    return 0;
  }

  const log = createLogger({ stdout, stderr, secrets: [config.sidecarKey] });
  const store = openStore({
    dataDir: config.dataDir,
    queueMaxBytes: config.queueMaxBytes,
    log,
  });
  const gatewayHref = config.gateway.origin + (config.gateway.pathname === '/' ? '' : config.gateway.pathname.replace(/\/$/, ''));
  const sync = createSync({
    store,
    gateway: gatewayHref,
    agentId: config.agentId,
    sidecarKey: config.sidecarKey,
    log,
    timers,
    now,
    random: options.random ?? Math.random,
    uploadTimeoutMs: options.uploadTimeoutMs,
    flushMs: options.flushMs,
  });

  const groups = new Map();
  let boundPort = config.port;
  let accepted = acceptedHosts({ host: config.host, port: boundPort || config.port, allowedHosts: config.allowedHosts });
  const active = new Set();
  const pendingRecords = new Set();
  let closing = false;
  let persistAbandoned = false;

  function groupKey(headerValue) {
    return headerValue;
  }

  function assignCall(pairs) {
    const values = headerValues(pairs, 'idempotency-key');
    if (!values.length) {
      return { call_id: randomId('call_', randomBytes), attempt_index: 1, idempotency_key: null };
    }
    const raw = String(values[0]);
    const valid = /^[A-Za-z0-9._:-]{1,128}$/.test(raw);
    const mapKey = valid ? raw : `invalid:${raw}`;
    let entry = groups.get(mapKey);
    if (!entry || entry.attempt_index >= 10_000) {
      entry = { call_id: randomId('call_', randomBytes), attempt_index: 0 };
    }
    entry.attempt_index += 1;
    groups.delete(mapKey);
    groups.set(mapKey, entry);
    if (groups.size > GROUP_MAX) {
      const first = groups.keys().next().value;
      groups.delete(first);
    }
    return {
      call_id: entry.call_id,
      attempt_index: entry.attempt_index,
      idempotency_key: valid ? raw : null,
    };
  }

  function persistRow(record) {
    if (options.failWrite) throw new Error('disk_write_failed');
    if (options.failRecord) throw new Error('record_failed');
    return store.saveRow(record);
  }

  async function handle(req, res) {
    let settleOnThrow = null;
    try {
      await handleRecorded(req, res, (settle) => { settleOnThrow = settle; });
    } catch (err) {
      if (settleOnThrow) settleOnThrow();
      throw err;
    }
  }

  async function handleRecorded(req, res, trackSettle) {
    const pairs = headerPairs(req.rawHeaders);
    if (req.method === 'CONNECT' || req.headers.upgrade) {
      sendLocal(res, 400, 'bad_request', { close: true });
      req.socket.destroy();
      return;
    }
    const target = req.url || '';
    if (requestTargetUnsafe(target)) {
      sendLocal(res, 400, 'bad_request');
      return;
    }
    const { path: localPath, query } = splitTarget(target);
    if (pathUnsafe(localPath)) {
      sendLocal(res, 400, 'bad_request');
      return;
    }
    if (countHeader(pairs, 'host') !== 1) {
      sendLocal(res, 400, 'bad_request');
      return;
    }
    const hostValue = headerValues(pairs, 'host')[0];
    if (!hostAllowed(hostValue, accepted) && !hostAllowed(String(hostValue).toLowerCase(), accepted)) {
      sendLocal(res, 400, 'bad_request');
      return;
    }
    if (framingUnsafe(pairs)) {
      sendLocal(res, 400, 'bad_request', { close: true });
      req.socket.destroy();
      return;
    }

    const upstreamUrl = mapUpstreamUrl(config.upstream, localPath, query);
    if (upstreamUrl.origin !== config.upstream.origin) {
      sendLocal(res, 400, 'bad_request');
      return;
    }

    const recorded = isRecordedPath(req.method, localPath) && store.recording;
    const startedAt = nowIso(now);
    const secrets = collectSecrets(pairs);
    log.setProviderSecrets(secrets);
    for (const secret of secrets) log.addSecret(secret);

    const reqSalt = recorded ? newSalt(randomBytes) : null;
    const resSalt = recorded ? newSalt(randomBytes) : null;
    const reqHash = recorded ? createDigest(REQUEST_DOMAIN, reqSalt) : null;
    const reqCapture = [];
    let reqCaptureLen = 0;
    let reqOverflow = false;
    const ids = recorded ? assignCall(pairs) : null;
    const reqEncoding = parseContentEncodingHeaders(headerValues(pairs, 'content-encoding'));
    let reqEnded = false;
    let reqHashClosed = false;
    let uploadClosed = false;
    const recordTicket = recorded ? { done: false } : null;
    if (recordTicket) pendingRecords.add(recordTicket);
    const settleRecord = () => {
      if (!recordTicket || recordTicket.done) return;
      recordTicket.done = true;
      pendingRecords.delete(recordTicket);
    };
    trackSettle(settleRecord);
    const releaseUpload = () => {
      if (uploadClosed) return;
      uploadClosed = true;
      try { req.resume(); } catch { /* ignore */ }
      if (!reqEnded) {
        try { upstream.destroy(); } catch { /* ignore */ }
      }
    };

    const outHeaders = pairsToOutgoing(stripHeaders(pairs, { replaceHost: config.upstream.host }));
    let upstream;
    try {
      if (options.failUpstreamCreate) throw new Error('upstream_create_failed');
      upstream = upstreamRequest(upstreamUrl, {
        method: req.method,
        headers: outHeaders,
        timeoutMs: options.upstreamTimeoutMs ?? 60_000,
      });
    } catch {
      if (options.failLocalWrite) throw new Error('local_write_failed');
      sendLocal(res, 502, 'upstream_unreachable');
      settleRecord();
      return;
    }

    let headersSent = false;
    let clientAborted = false;
    let completed = false;
    let timedOut = false;
    const observer = recorded ? new ResponseObserver({
      encoding: { kind: 'identity' },
      streamHint: false,
      reserve: reserveObserve,
    }) : null;

    const abortUpstream = () => {
      if (completed) return;
      clientAborted = true;
      try { upstream.destroy(); } catch { /* ignore */ }
      if (pendingInfo) finishRecord(pendingInfo).catch(() => {});
    };
    req.on('aborted', abortUpstream);
    res.on('close', () => {
      if (!res.writableFinished) abortUpstream();
    });

    req.on('data', (chunk) => {
      try {
        if (reqHash && !reqHashClosed) {
          reqHash.update(chunk);
          if (reqCaptureLen < MAX_REQUEST_CAPTURE) {
            const room = MAX_REQUEST_CAPTURE - reqCaptureLen;
            reqCapture.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
            reqCaptureLen += Math.min(chunk.length, room);
            if (chunk.length > room) reqOverflow = true;
          } else {
            reqOverflow = true;
          }
        }
        if (uploadClosed || upstream.destroyed) return;
        if (!upstream.write(chunk)) req.pause();
      } catch {
        log.error('request_stream_failed');
      }
    });
    upstream.on('drain', () => {
      if (!uploadClosed) req.resume();
    });
    req.on('end', () => {
      reqEnded = true;
      try { upstream.end(); } catch { /* ignore */ }
      if (pendingInfo) finishRecord(pendingInfo).catch(() => {});
    });
    req.on('error', () => {
      releaseUpload();
      try { upstream.destroy(); } catch { /* ignore */ }
    });

    let recordedOnce = false;
    let pendingInfo = null;
    const finishRecord = async (info) => {
      if (!recorded || recordedOnce) return;
      if (info) pendingInfo = info;
      if (!pendingInfo) return;
      if (!reqEnded && !clientAborted) return;
      recordedOnce = true;
      const done = pendingInfo;
      try {
        if (persistAbandoned) return;
        const observed = observer ? await observer.finish() : { unavailable: true };
        if (persistAbandoned) return;
        if (!reqEnded || reqOverflow) {
          if (!persistAbandoned) {
            store.incrementUnrecorded();
            log.info('unrecorded_request');
          }
          return;
        }
        const captured = Buffer.concat(reqCapture);
        const meta = readRequestMeta(captured, reqEncoding.kind === 'identity' ? 'identity' : reqEncoding.kind);
        if (!meta.ok) {
          if (!persistAbandoned) {
            store.incrementUnrecorded();
            log.info('unrecorded_request');
          }
          return;
        }
        let terminal = 'done';
        let httpStatus = done.httpStatus;
        if (observed.unavailable) terminal = 'metadata_unavailable';
        else if (clientAborted) terminal = 'client_abort';
        else if (done.noResponse) {
          terminal = 'upstream_error';
          httpStatus = 0;
        } else if (httpStatus < 200 || httpStatus >= 300) terminal = 'upstream_error';
        else if (done.truncated) terminal = 'truncated';
        else if (observed.sse) {
          if (observed.sawDone) terminal = 'done';
          else if (observed.finishReason) terminal = 'done';
          else terminal = 'truncated';
        } else terminal = 'done';

        const usage = observed.meta && observed.meta.usage ? usageFrom(observed.meta.usage) : emptyUsage();
        const fields = {
          sidecar_id: config.sidecarId,
          call_id: ids.call_id,
          attempt_index: ids.attempt_index,
          idempotency_key: ids.idempotency_key,
          upstream_origin: config.upstream.origin,
          path: upstreamUrl.pathname,
          request_digest: (() => {
            reqHashClosed = true;
            return reqHash.digest('hex');
          })(),
          requested_model: meta.model,
          response_model_reported: observed.meta ? observed.meta.model : null,
          stream: meta.stream,
          terminal,
          http_status: httpStatus,
          finish_reason: observed.meta ? observed.meta.finish_reason : null,
          usage_reported: usage,
          upstream_gen_id: observed.meta ? observed.meta.id : null,
          started_at: startedAt,
          finished_at: finishIso(startedAt, now),
          cost_reported: observed.meta ? observed.meta.cost : undefined,
        };
        if (done.contentEncoding && done.contentEncoding.length >= 1 && done.contentEncoding.length <= 64) {
          fields.content_encoding = done.contentEncoding;
        }
        if (terminal !== 'metadata_unavailable') {
          if (done.noResponse || (clientAborted && !done.gotResponse)) {
            fields.response_bytes_digest = responseDigest(resSalt, Buffer.alloc(0));
            fields.response_bytes_len = 0;
          } else {
            fields.response_bytes_digest = observed.digest;
            fields.response_bytes_len = observed.length;
          }
        }
        const row = buildUploadRow(fields);
        const checked = validateRow(row);
        if (!checked.ok) {
          if (!persistAbandoned) {
            store.incrementUnrecorded();
            log.info('unrecorded_invalid_row');
          }
          return;
        }
        if (rowContainsSecret(row, secrets.concat([config.sidecarKey]))) {
          if (!persistAbandoned) {
            store.incrementUnrecorded();
            log.info('unrecorded_secret');
          }
          return;
        }
        if (persistAbandoned) return;
        persistRow({
          row,
          request_salt: encodeSalt(reqSalt),
          response_salt: terminal === 'metadata_unavailable' ? null : encodeSalt(resSalt),
          gateway: gatewayHref,
          agent_id: config.agentId,
        });
        sync.notify();
      } catch {
        log.error('record_failed');
        if (observer) {
          try { observer.release(); } catch { /* ignore */ }
        }
      } finally {
        settleRecord();
      }
    };

    upstream.on('timeout', () => {
      timedOut = true;
      releaseUpload();
      try { upstream.destroy(); } catch { /* ignore */ }
    });
    upstream.on('abort', () => {
      releaseUpload();
    });
    upstream.on('close', () => {
      releaseUpload();
    });

    upstream.on('response', (up) => {
      headersSent = true;
      const upPairs = headerPairs(up.rawHeaders);
      const encodingValues = headerValues(upPairs, 'content-encoding');
      const encoding = parseContentEncodingHeaders(encodingValues);
      const contentEncoding = encoding.value || (encodingValues.length ? encodingValues.join(', ') : null);
      if (observer) {
        observer.encoding = encoding.kind === 'unknown' || (contentEncoding && String(contentEncoding).length > 64)
          ? { kind: 'unknown' }
          : encoding;
        observer.setContentType(headerValues(upPairs, 'content-type')[0] || '');
        observer.start(resSalt);
      }
      if (FOLLOW_UPSTREAM_REDIRECTS && up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
        try { up.resume(); } catch { /* ignore */ }
        const next = new URL(up.headers.location, upstreamUrl);
        const redirected = upstreamRequest(next, { method: 'GET', headers: outHeaders });
        redirected.on('response', (followed) => {
          writeResponseHeaders(res, followed.statusCode || 502, stripHeaders(headerPairs(followed.rawHeaders)));
          followed.pipe(res);
        });
        redirected.end();
        return;
      }
      const clientPairs = stripHeaders(upPairs);
      writeResponseHeaders(res, up.statusCode || 502, clientPairs);
      res.on('finish', () => {
        releaseUpload();
      });
      let truncated = false;
      up.on('data', (chunk) => {
        if (observer) observer.pushCompressed(chunk);
        if (!res.write(chunk)) up.pause();
      });
      res.on('drain', () => up.resume());
      up.on('end', () => {
        completed = true;
        releaseUpload();
        res.end();
        finishRecord({
          httpStatus: up.statusCode || 0,
          truncated: false,
          noResponse: false,
          gotResponse: true,
          contentEncoding,
        }).catch(() => {});
      });
      const drop = () => {
        if (completed) return;
        truncated = true;
        completed = true;
        releaseUpload();
        try { res.destroy(); } catch { /* ignore */ }
        finishRecord({
          httpStatus: up.statusCode || 0,
          truncated: !clientAborted,
          noResponse: false,
          gotResponse: true,
          contentEncoding,
        }).catch(() => {});
      };
      up.on('error', drop);
      up.on('aborted', drop);
      up.on('close', () => {
        releaseUpload();
        if (!completed) drop();
      });
    });

    upstream.on('error', (err) => {
      releaseUpload();
      if (headersSent) return;
      completed = true;
      if (clientAborted) {
        finishRecord({ httpStatus: 0, noResponse: true, gotResponse: false }).catch(() => {});
        return;
      }
      const timeout = timedOut || (err && (err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT'));
      sendLocal(res, timeout ? 504 : 502, timeout ? 'upstream_timeout' : 'upstream_unreachable');
      finishRecord({ httpStatus: 0, noResponse: true, gotResponse: false }).catch(() => {});
    });

    active.add(req);
    req.on('close', () => active.delete(req));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      try {
        if (options.failLocalWrite) throw new Error('local_write_failed');
        sendLocal(res, 502, 'upstream_unreachable');
      } catch {
        try { res.destroy(); } catch { /* ignore */ }
      }
    });
  });
  server.on('upgrade', (req, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.on('connect', (req, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  if (config.upstream.protocol === 'http:') {
    stderr.write('warning: upstream traffic is unencrypted\n');
  }

  const proxy = {
    config,
    server,
    store,
    sync,
    log,
    address() {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return { host: config.host, port: boundPort };
      return { host: config.host, port: addr.port };
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          const addr = server.address();
          boundPort = addr && typeof addr === 'object' ? addr.port : config.port;
          accepted = acceptedHosts({ host: config.host, port: boundPort, allowedHosts: config.allowedHosts });
          resolve();
        });
      });
      const shownHost = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
      stdout.write(`Sidecar listening on http://${shownHost}:${boundPort}/v1\n`);
      return proxy;
    },
    async close() {
      await drain();
      detachSafety();
      detachSignals();
    },
    flush() {
      return sync.forceFlush();
    },
  };

  let fatalStarted = false;
  let signalDrainStarted = false;
  let forceLogged = false;
  let safetyHandlers = null;
  let signalsInstalled = false;

  function sleep(ms) {
    return new Promise((resolve) => {
      timers.setTimeout(resolve, ms);
    });
  }

  async function waitForRecords(deadline) {
    while (pendingRecords.size && Date.now() < deadline) await sleep(10);
  }

  function abandonPendingRecords() {
    if (!pendingRecords.size) return;
    persistAbandoned = true;
    const leftover = pendingRecords.size;
    pendingRecords.clear();
    for (let i = 0; i < leftover; i += 1) store.incrementUnrecorded();
    log.info('shutdown_unrecorded');
  }

  async function drain() {
    if (closing) {
      abandonPendingRecords();
      try { server.close(); } catch { /* ignore */ }
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      store.close();
      return;
    }
    closing = true;
    sync.stop();
    const deadline = Date.now() + SHUTDOWN_MS;
    await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer != null) timers.clearTimeout(timer);
        resolve();
      };
      server.close(() => finish());
      timer = timers.setTimeout(() => {
        // Count unfinished rows before destroying connections. Close events can
        // otherwise persist those rows while drain is still waiting to abandon.
        abandonPendingRecords();
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        finish();
      }, SHUTDOWN_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    await waitForRecords(deadline);
    if (pendingRecords.size) abandonPendingRecords();
    store.close();
  }

  function detachSafety() {
    if (!safetyHandlers) return;
    process.off('uncaughtException', safetyHandlers.onUncaught);
    process.off('unhandledRejection', safetyHandlers.onUnhandled);
    safetyHandlers = null;
  }

  function detachSignals() {
    if (!signalsInstalled) return;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    signalsInstalled = false;
  }

  async function fatalExit(code) {
    if (fatalStarted) {
      exitProcess(1);
      return;
    }
    fatalStarted = true;
    try { log.error(code); } catch { /* ignore */ }
    try { await drain(); } catch { /* ignore */ }
    detachSafety();
    detachSignals();
    exitProcess(1);
  }

  function forceSignalExit() {
    if (!forceLogged) {
      forceLogged = true;
      try { log.error('shutdown_forced'); } catch { /* ignore */ }
    }
    if (pendingRecords.size) abandonPendingRecords();
    try { store.close(); } catch { /* ignore */ }
    detachSafety();
    detachSignals();
    exitProcess(1);
  }

  const onSignal = () => {
    if (signalDrainStarted || closing) {
      forceSignalExit();
      return;
    }
    signalDrainStarted = true;
    proxy.close().then(() => exitProcess(0)).catch(() => exitProcess(0));
  };
  if (options.signals) {
    signalsInstalled = true;
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    safetyHandlers = {
      onUncaught: () => { fatalExit('uncaught_exception').catch(() => exitProcess(1)); },
      onUnhandled: () => { fatalExit('unhandled_rejection').catch(() => exitProcess(1)); },
    };
    process.on('uncaughtException', safetyHandlers.onUncaught);
    process.on('unhandledRejection', safetyHandlers.onUnhandled);
  }
  if (options.listen !== false) {
    await proxy.listen();
  }

  return proxy;
}

export { requestDigest, responseDigest };
