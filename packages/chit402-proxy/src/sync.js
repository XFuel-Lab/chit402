import http from 'node:http';
import https from 'node:https';
import { tupleKey } from './store.js';
import { tlsServername } from './forward.js';

const MAX_BATCH_ROWS = 100;
const MAX_BATCH_BYTES = 900_000;
const UPLOAD_TIMEOUT_MS = 10_000;
const MAX_GATEWAY_BODY = 1 * 1024 * 1024;
const FLUSH_MS = 5_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_TIMER = 2_147_483_647;
const RETRY_AFTER_MAX_MS = 60 * 60 * 1000;

export function parseRetryAfter(value, nowMs) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  let ms = null;
  if (/^[0-9]+$/.test(text)) {
    const sec = Number(text);
    if (!Number.isFinite(sec) || sec < 0) return null;
    ms = sec * 1000;
  } else {
    const parsed = Date.parse(text);
    if (!Number.isFinite(parsed)) return null;
    ms = Math.max(0, parsed - nowMs);
  }
  return Math.min(RETRY_AFTER_MAX_MS, ms);
}

export function nextBackoffMs(attempt, random = Math.random) {
  const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * (2 ** Math.max(0, attempt)));
  const jitter = 0.5 + (random() * 0.5);
  return Math.max(1, Math.floor(exp * jitter));
}

function schedule(timers, fn, ms) {
  const wait = Math.max(0, ms);
  if (wait <= MAX_TIMER) {
    const id = timers.setTimeout(fn, wait);
    if (id && typeof id.unref === 'function') id.unref();
    return id;
  }
  const id = timers.setTimeout(() => schedule(timers, fn, wait - MAX_TIMER), MAX_TIMER);
  if (id && typeof id.unref === 'function') id.unref();
  return id;
}

function serializeBatch(rows) {
  return JSON.stringify({ rows });
}

export function splitBatches(records) {
  const batches = [];
  let current = [];
  for (const record of records) {
    const trial = current.concat(record);
    const body = serializeBatch(trial.map((item) => item.row));
    if (trial.length > MAX_BATCH_ROWS || Buffer.byteLength(body) > MAX_BATCH_BYTES) {
      if (current.length) batches.push(current);
      current = [record];
      const single = serializeBatch([record.row]);
      if (Buffer.byteLength(single) > MAX_BATCH_BYTES) {
        batches.push(current);
        current = [];
      }
    } else {
      current = trial;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

function gatewayRequest(gateway, { path, key, body, timeoutMs }) {
  const url = new URL(path, gateway);
  const lib = url.protocol === 'https:' ? https : http;
  const payload = Buffer.from(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'x-chit-sidecar-key': key,
      },
      timeout: timeoutMs,
      servername: tlsServername(url.hostname),
    }, (res) => {
      const chunks = [];
      let size = 0;
      let ended = false;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_GATEWAY_BODY) {
          try { req.destroy(); } catch { /* ignore */ }
          try { res.destroy(); } catch { /* ignore */ }
          settle(new Error('gateway_body_overflow'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        ended = true;
        settle(null, {
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      const drop = () => {
        if (ended) return;
        settle(new Error('gateway_response_disconnect'));
      };
      res.on('aborted', drop);
      res.on('error', drop);
      res.on('close', drop);
    });
    timer = setTimeout(() => {
      try { req.destroy(); } catch { /* ignore */ }
      settle(new Error('gateway_timeout'));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      settle(new Error('gateway_timeout'));
    });
    req.on('error', () => {
      settle(new Error('gateway_network'));
    });
    req.end(payload);
  });
}

function recognizedError(body) {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.error === 'string') return parsed.error;
  } catch {
    return null;
  }
  return null;
}

function receiptsMatch(sent, parsed) {
  if (!parsed || parsed.ok !== true || !Array.isArray(parsed.receipts)) return null;
  if (parsed.receipts.length !== sent.length) return null;
  const ids = [];
  for (const record of sent) {
    const match = parsed.receipts.find((item) => item
      && item.sidecar_id === record.row.sidecar_id
      && item.call_id === record.row.call_id
      && item.attempt_index === record.row.attempt_index
      && typeof item.receipt_id === 'string'
      && item.receipt_id.length > 0);
    if (!match) return null;
    ids.push(match.receipt_id);
  }
  return ids;
}

export function createSync({
  store,
  gateway,
  agentId,
  sidecarKey,
  log,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  now = () => Date.now(),
  random = Math.random,
  uploadTimeoutMs = UPLOAD_TIMEOUT_MS,
  flushMs = FLUSH_MS,
}) {
  const gatewayHref = typeof gateway === 'string' ? gateway : gateway.href.replace(/\/$/, '');
  const gatewayUrl = new URL(gatewayHref);
  let paused = false;
  let inFlight = false;
  let inFlightDone = Promise.resolve();
  let releaseInFlight = () => {};
  let flushChain = Promise.resolve();
  let stopped = false;
  let backoffAttempt = 0;
  let waitUntil = 0;
  let flushTimer = null;
  let waitTimer = null;

  function beginInFlight() {
    inFlight = true;
    inFlightDone = new Promise((resolve) => {
      releaseInFlight = resolve;
    });
  }

  function endInFlight() {
    inFlight = false;
    releaseInFlight();
  }

  function serializedFlush(fn) {
    const run = flushChain.then(fn, fn);
    flushChain = run.then(() => undefined, () => undefined);
    return run;
  }

  let logged404 = 0;
  let logged401 = false;
  let loggedPause = false;
  let loggedDest = false;

  function clearWait() {
    if (waitTimer != null) {
      timers.clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  function armWait(ms) {
    waitUntil = now() + ms;
    clearWait();
    waitTimer = schedule(timers, () => {
      waitTimer = null;
      tick().catch(() => {});
    }, ms);
    if (waitTimer && typeof waitTimer.unref === 'function') waitTimer.unref();
  }

  function waiting() {
    return now() < waitUntil;
  }

  async function uploadBatch(records) {
    const body = serializeBatch(records.map((item) => item.row));
    const base = gatewayUrl.pathname.replace(/\/$/, '');
    const path = `${base}/v1/agents/${agentId}/book/sidecar`;
    return gatewayRequest(gatewayUrl, {
      path,
      key: sidecarKey,
      body,
      timeoutMs: uploadTimeoutMs,
    });
  }

  function applyBackoff(retryAfterHeader) {
    const delay = nextBackoffMs(backoffAttempt, random);
    backoffAttempt += 1;
    const retryMs = parseRetryAfter(retryAfterHeader, now());
    const wait = retryMs == null ? delay : Math.max(delay, retryMs);
    armWait(wait);
  }

  async function handleResult(records, result) {
    const tuples = records.map((item) => tupleKey(item.row));
    if (result.status === 200) {
      let parsed = null;
      try { parsed = JSON.parse(result.body); } catch { parsed = null; }
      const ids = receiptsMatch(records, parsed);
      if (!ids) {
        applyBackoff(null);
        return;
      }
      store.markSynced(tuples, ids);
      const dropped = store.noteSyncSuccess();
      if (dropped) log.info('queue_dropped_since_sync', { dropped });
      backoffAttempt = 0;
      waitUntil = 0;
      return;
    }
    if (result.status === 401) {
      paused = true;
      if (!logged401) {
        logged401 = true;
        log.error('sidecar_key_rejected');
        log.error('Set a new CHIT402_SIDECAR_KEY and restart');
      }
      return;
    }
    if (result.status === 429 || result.status === 503 || result.status === 404 || result.status === 408
      || result.status === 0 || (result.status >= 500 && result.status <= 599)) {
      if (result.status === 404) {
        logged404 += 1;
        if (logged404 === 1 || logged404 % 5 === 0) log.error('gateway_route_missing');
      }
      const retry = result.headers ? result.headers['retry-after'] : null;
      applyBackoff(retry);
      return;
    }
    if (result.status === 413) {
      if (records.length === 1) {
        store.markRejected(tuples);
        log.error('upload_rejected', { status: 413, error: recognizedError(result.body) || 'payload_too_large' });
        return;
      }
      const mid = Math.ceil(records.length / 2);
      await handleResult(records.slice(0, mid), await uploadBatch(records.slice(0, mid)));
      if (paused || stopped) return;
      await handleResult(records.slice(mid), await uploadBatch(records.slice(mid)));
      return;
    }
    if (result.status === 400) {
      store.markRejected(tuples);
      log.error('upload_rejected', { status: 400, error: recognizedError(result.body) || 'invalid_payload' });
      return;
    }
    paused = true;
    if (!loggedPause) {
      loggedPause = true;
      log.error('upload_paused', { status: result.status });
    }
  }

  async function tick({ force = false, wait = false } = {}) {
    if (inFlight) {
      if (!wait) return;
      await inFlightDone;
    }
    if (force) {
      waitUntil = 0;
      clearWait();
    }
    if (stopped || paused || inFlight) return;
    if (!force && waiting()) return;
    if (force && waiting()) return;
    const others = store.otherDestinationCount(gatewayHref, agentId);
    if (others && !loggedDest) {
      loggedDest = true;
      log.info('queue_other_destination');
    }
    const pending = store.matching(gatewayHref, agentId);
    if (!pending.length) return;
    const batches = splitBatches(pending);
    if (!batches.length) return;
    beginInFlight();
    try {
      const batch = batches[0];
      const result = await uploadBatch(batch);
      await handleResult(batch, result);
    } catch {
      applyBackoff(null);
    } finally {
      endInFlight();
    }
    if (!paused && !stopped && !waiting()) {
      const left = store.matching(gatewayHref, agentId);
      if (left.length >= MAX_BATCH_ROWS) {
        tick().catch(() => {});
      }
    }
  }

  flushTimer = timers.setInterval(() => {
    tick().catch(() => {});
  }, flushMs);
  if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();

  return {
    notify() {
      const pending = store.matching(gatewayHref, agentId);
      if (pending.length >= MAX_BATCH_ROWS) tick().catch(() => {});
    },
    flush() {
      return serializedFlush(() => tick({ force: false, wait: true }));
    },
    forceFlush() {
      waitUntil = 0;
      clearWait();
      return serializedFlush(() => tick({ force: true, wait: true }));
    },
    pause() { paused = true; },
    get paused() { return paused; },
    stop() {
      stopped = true;
      if (flushTimer != null) timers.clearInterval(flushTimer);
      clearWait();
    },
    _state() {
      return { paused, inFlight, backoffAttempt, waitUntil };
    },
  };
}
