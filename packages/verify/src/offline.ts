import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Offline switch for chit402-verify.
 *
 * The CLI sets a process pin from `--offline`. A public library call with
 * `offline: true` sets the flag on that call's async context. A verifier
 * call nested inside that context, including one the caller starts from a
 * fetch implementation or another callback, runs offline. A timer or a
 * detached task started inside the call stays offline after the call
 * returns, and fails closed: it does not open a socket. A concurrent call
 * that did not pass `offline: true`, and was not started inside that
 * context, does not see the flag. While the flag is on, every network entry
 * throws OfflineError before it opens a socket. Callers report the same
 * not-checked reason a failed read already used.
 *
 * When the flag is off, assertOnline returns immediately.
 */

export class OfflineError extends Error {
  readonly code = 'offline';
  readonly site: string;

  constructor(site: string) {
    super(`offline:${site}`);
    this.name = 'OfflineError';
    this.site = site;
  }
}

const callScope = new AsyncLocalStorage<true>();
let pinned = false;
const seen: string[] = [];

export function isOffline(): boolean {
  return pinned || callScope.getStore() === true;
}

/** CLI: on for the rest of the process. Does not change a library scope. */
export function setOffline(on: boolean): void {
  pinned = on;
}

/**
 * Library: on for this async context when `enabled` is true. Nested verifier
 * calls, and timers or detached tasks started here, stay offline and fail
 * closed. Does not clear the CLI pin, and does not affect another concurrent
 * call.
 */
export function withOffline<T>(enabled: boolean | undefined, run: () => Promise<T>): Promise<T> {
  if (enabled !== true) return run();
  return callScope.run(true, run);
}

/** Sites that threw while the switch was on. Tests read this; production does not. */
export function offlineSites(): readonly string[] {
  return seen;
}

export function clearOfflineSites(): void {
  seen.length = 0;
}

export function assertOnline(site: string): void {
  if (!isOffline()) return;
  seen.push(site);
  throw new OfflineError(site);
}

export function isOfflineError(err: unknown): err is OfflineError {
  return err instanceof OfflineError
    || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'offline');
}
