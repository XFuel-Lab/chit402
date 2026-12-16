import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Offline switch for chit402-verify.
 *
 * The CLI sets a process pin from `--offline`. A public library call with
 * `offline: true` sets the flag for that async call and the helpers it
 * awaits. A concurrent call that did not pass `offline: true` does not see
 * it. While the flag is on, every network entry throws OfflineError before
 * it opens a socket. Callers report the same not-checked reason a failed
 * read already used.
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
 * Library: on for this async call when `enabled` is true, including helpers
 * it awaits. Does not clear the CLI pin, and does not affect another
 * concurrent call.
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
