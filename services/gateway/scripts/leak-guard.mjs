/**
 * Preload for the gateway suite (`node --import scripts/leak-guard.mjs`).
 *
 * A test that leaves a timer or a listening server behind used to fail only
 * when that timer later fired, which depended on how long the file kept
 * running. This registers one hook per test and, after the test's own
 * afterEach and t.after callbacks, fails the test if it still has a gateway
 * timer, interval, or open server. The handle is then cleared so the file
 * can move on to the next test.
 *
 * Only handles created while the test is the current one count. A server
 * opened in before() and closed in after() is shared by the file and is not
 * a leak of any single test. A handle is classified by its immediate caller,
 * the first frame outside this file and node itself. A gateway frame is
 * tracked even when express or ws sits further down the stack. A timer whose
 * immediate caller is node_modules is not.
 *
 * An unref'd interval longer than the per-file limit (180s) cannot fire
 * before that limit kills the file, so it is not a leak. PersistentTaskStore
 * with autoFlushMs: 0 keeps only the hourly gc interval, which is the
 * accepted way to turn the 10s flush off. destroy() clears both. A ref'd
 * timer is always a leak, because it holds the worker open. If reading the
 * ref state throws, the timer is treated as ref'd and fails closed.
 *
 * A-T10 freezes v13-anchor-scheduler.js and v13-anchor-scheduler.test.mjs.
 * A timeout is cleared and not reported only when the owning test file is
 * v13-anchor-scheduler.test.mjs, the immediate caller is that test file or
 * src/v13-anchor-scheduler.js, and the delay is at most 5s (the 400ms probe,
 * the 4s sign race, and STOP_WAIT_MS). A 1h timeout, or the same short
 * timeout from any other file, fails as a leak.
 *
 * No production code imports this. run-tests.mjs passes it to node --test.
 */

import { beforeEach } from 'node:test';
import net from 'node:net';

const PATCHED = Symbol.for('chit402.leakGuard.patched');
const HOOKED = Symbol.for('chit402.leakGuard.hooked');
const ON = Symbol.for('chit402.leakGuard.on');

const timers = new Map();
const servers = new Set();
const serverInfo = new WeakMap();
/** @type {object[]} innermost test context last */
const stack = [];

const origSetTimeout = globalThis.setTimeout;
const origSetInterval = globalThis.setInterval;
const origSetImmediate = globalThis.setImmediate;
const origClearTimeout = globalThis.clearTimeout;
const origClearInterval = globalThis.clearInterval;
const origClearImmediate = globalThis.clearImmediate;
const origListen = net.Server.prototype.listen;

function callerStack() {
  const kept = [];
  for (const line of new Error().stack.split('\n').slice(1)) {
    if (line.includes('leak-guard.mjs')) continue;
    if (line.includes('node:internal') || line.includes('node:timers') || line.includes('node:net')) continue;
    kept.push(line);
    if (kept.length >= 8) break;
  }
  return kept.join('\n');
}

/** First caller frame. Later frames (express, ws) do not decide. */
export function immediateFrame(stackText) {
  const line = String(stackText || '').split('\n').find((entry) => entry.trim().length > 0);
  return line || '';
}

/** True when the immediate caller is gateway code, not a dependency. */
export function tracksGatewayCaller(stackText) {
  const frame = immediateFrame(stackText);
  return frame.includes('/services/gateway/') && !frame.includes('/node_modules/');
}

function currentOwner() {
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

function rememberTimer(timer, kind, delay, stackText) {
  if (!timer || typeof timer !== 'object') return timer;
  timers.set(timer, {
    kind,
    delay: typeof delay === 'number' && Number.isFinite(delay) ? delay : null,
    stack: stackText,
    owner: currentOwner(),
    timer,
  });
  return timer;
}

function forget(timer) {
  if (timer && typeof timer === 'object') timers.delete(timer);
}

function serverOpen(server) {
  return !!(server && (server.listening || server._handle));
}

function patch() {
  globalThis.setTimeout = function setTimeout(fn, ms, ...rest) {
    const stackText = callerStack();
    if (!tracksGatewayCaller(stackText) || typeof fn !== 'function') return origSetTimeout(fn, ms, ...rest);
    let timer;
    function wrapped(...args) {
      forget(timer);
      return fn.apply(this, args);
    }
    timer = origSetTimeout(wrapped, ms, ...rest);
    return rememberTimer(timer, 'timeout', ms, stackText);
  };
  globalThis.setInterval = function setInterval(fn, ms, ...rest) {
    const stackText = callerStack();
    if (!tracksGatewayCaller(stackText) || typeof fn !== 'function') return origSetInterval(fn, ms, ...rest);
    const timer = origSetInterval(fn, ms, ...rest);
    return rememberTimer(timer, 'interval', ms, stackText);
  };
  globalThis.setImmediate = function setImmediate(fn, ...rest) {
    const stackText = callerStack();
    if (!tracksGatewayCaller(stackText) || typeof fn !== 'function') return origSetImmediate(fn, ...rest);
    let timer;
    function wrapped(...args) {
      forget(timer);
      return fn.apply(this, args);
    }
    timer = origSetImmediate(wrapped, ...rest);
    return rememberTimer(timer, 'immediate', null, stackText);
  };
  globalThis.clearTimeout = function clearTimeout(timer) {
    forget(timer);
    return origClearTimeout(timer);
  };
  globalThis.clearInterval = function clearInterval(timer) {
    forget(timer);
    return origClearInterval(timer);
  };
  globalThis.clearImmediate = function clearImmediate(timer) {
    forget(timer);
    return origClearImmediate(timer);
  };

  net.Server.prototype.listen = function listen(...args) {
    const stackText = callerStack();
    if (tracksGatewayCaller(stackText) && !serverInfo.has(this)) {
      const info = { kind: 'server', delay: null, stack: stackText, owner: currentOwner(), server: this };
      serverInfo.set(this, info);
      servers.add(this);
    }
    return origListen.apply(this, args);
  };
}

function label(info) {
  const store = info.stack.includes('task-store.js') ? 'PersistentTaskStore ' : '';
  if (info.kind === 'interval') return `${store}interval every ${info.delay === null ? '?' : info.delay}ms`;
  if (info.kind === 'timeout') return `${store}timeout in ${info.delay === null ? '?' : info.delay}ms`;
  if (info.kind === 'immediate') return `${store}immediate`;
  if (info.kind === 'server') {
    let where = '';
    try {
      const addr = info.server && typeof info.server.address === 'function' ? info.server.address() : null;
      if (addr && typeof addr === 'object') where = ` ${addr.address}:${addr.port}`;
    } catch {
      where = '';
    }
    return `open server${where}`;
  }
  return info.kind;
}

/** Unref'd intervals longer than the per-file timeout cannot fire in a run. */
const INTERVAL_LIMIT_MS = 180_000;

/** True when the timer is ref'd. An unreadable ref state fails closed. */
export function timerIsReferenced(timer) {
  try {
    if (typeof timer?.hasRef !== 'function') return false;
    return !!timer.hasRef();
  } catch {
    return true;
  }
}

function actionable(info) {
  if (info.kind !== 'interval') return true;
  if (timerIsReferenced(info.timer)) return true;
  return info.delay !== null && info.delay <= INTERVAL_LIMIT_MS;
}

const SCHEDULER_TEST = '/test/v13-anchor-scheduler.test.mjs';
const SCHEDULER_SRC = '/src/v13-anchor-scheduler.js';
/** 400ms probe, 4s sign race, and STOP_WAIT_MS (5s). Longer than this is a parked timer. */
const SCHEDULER_TIMEOUT_MS = 5_000;

/**
 * A-T10 freezes the scheduler and its test, so those short timeouts cannot
 * be cleared at the source. Exempted only when the owning test file is the
 * scheduler test, the immediate caller is that file or the scheduler source,
 * and the delay is at most 5s.
 */
export function pinnedSchedulerTimeout(info) {
  if (!info || info.kind !== 'timeout') return false;
  if (typeof info.delay !== 'number' || info.delay > SCHEDULER_TIMEOUT_MS) return false;
  const stackText = String(info.stack || '');
  if (!stackText.includes(SCHEDULER_TEST)) return false;
  const frame = immediateFrame(stackText);
  return frame.includes(SCHEDULER_SRC) || frame.includes(SCHEDULER_TEST);
}

function leaksOf(owner, baseTimers, baseServers) {
  const found = [];
  for (const [timer, info] of timers) {
    if (info.owner !== owner || baseTimers.has(timer) || !actionable(info)) continue;
    if (pinnedSchedulerTimeout(info)) {
      dispose([info]);
      continue;
    }
    found.push(info);
  }
  for (const server of servers) {
    const info = serverInfo.get(server);
    if (!info || info.owner !== owner || baseServers.has(server)) continue;
    if (!serverOpen(server)) {
      servers.delete(server);
      continue;
    }
    found.push(info);
  }
  return found;
}

function dispose(found) {
  for (const info of found) {
    try {
      if (info.kind === 'server') info.server.close();
      else {
        origClearInterval(info.timer);
        origClearTimeout(info.timer);
        origClearImmediate(info.timer);
        forget(info.timer);
      }
    } catch {
      // Already closed or already cleared.
    }
  }
}

function formatLeaks(name, found) {
  const shown = found.slice(0, 8);
  const lines = shown.map((info) => {
    const stackText = info.stack ? info.stack : '    (no stack)';
    return `  ${label(info)}\n${stackText}`;
  });
  const more = found.length > shown.length ? `\n  and ${found.length - shown.length} more` : '';
  const noun = found.length === 1 ? 'resource' : 'resources';
  return `leak-guard: ${JSON.stringify(name)} left ${found.length} ${noun} running after the test ended:\n${lines.join('\n')}${more}`;
}

function installHook() {
  beforeEach(function leakGuardBeforeEach() {
    const me = this;
    if (!me || typeof me.after !== 'function' || me[ON]) return;
    me[ON] = true;
    stack.push(me);
    const baseTimers = new Set(timers.keys());
    const baseServers = new Set([...servers].filter(serverOpen));
    const queued = [];
    const origAfter = me.after.bind(me);
    me.after = function leakGuardAfter(fn) {
      queued.push(fn);
    };
    origAfter(async () => {
      const at = stack.lastIndexOf(me);
      if (at >= 0) stack.splice(at, 1);
      for (const fn of queued) await fn();
      // A timeout or a cancelled subtest already failed this test. Checking
      // again would replace that failure with a hook error.
      const found = leaksOf(me, baseTimers, baseServers);
      if (found.length === 0) return;
      dispose(found);
      // A timeout or a cancelled subtest already failed this test. Clearing
      // the handle lets the worker exit; replacing the failure would hide it.
      if (me.signal?.aborted) return;
      throw new Error(formatLeaks(me.name, found));
    });
  });
}

if (!globalThis[PATCHED]) {
  globalThis[PATCHED] = true;
  patch();
}
if (!globalThis[HOOKED]) {
  globalThis[HOOKED] = true;
  installHook();
}
