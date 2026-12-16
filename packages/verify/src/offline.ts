/**
 * Process-wide offline switch for chit402-verify.
 *
 * The CLI sets it from `--offline`. A public library call sets it for that
 * call when the caller passes `offline: true`. While it is on, every network
 * entry throws OfflineError before it opens a socket. Callers report the
 * same not-checked reason a failed read already used.
 *
 * When the switch is off, assertOnline returns immediately.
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

let pinned = false;
let depth = 0;
const seen: string[] = [];

export function isOffline(): boolean {
  return pinned || depth > 0;
}

/** CLI: on for the rest of the process. Does not change a library scope. */
export function setOffline(on: boolean): void {
  pinned = on;
}

/** Library: on for one call, then restored. Does not clear the CLI pin. */
export function enterOffline(): () => void {
  depth += 1;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    if (depth > 0) depth -= 1;
  };
}

export async function withOffline<T>(enabled: boolean | undefined, run: () => Promise<T>): Promise<T> {
  if (enabled !== true) return run();
  const leave = enterOffline();
  try {
    return await run();
  } finally {
    leave();
  }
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
