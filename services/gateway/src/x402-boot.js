/**
 * Opens the durable challenge store and starts the hold sweeps.
 * The existing refusal lines stay as they are. A failed gate adds one
 * bounded line and does not start the Base sweep.
 */
import logger from './logger.js';
import { openDurableChallengeStore, markChallengeStoreFailed } from './x402-durable-store.js';
import { startBaseAwaitingSweep, startSolanaHoldSweep } from './x402-settle.js';

function sweepRefused(log, detail) {
  const sink = typeof log === 'function' ? log : (fields, msg) => logger.error(fields, msg);
  sink({ code: 'base_sweep_not_started', reason: 'challenge_store_unavailable' }, 'base sweep not started');
  void detail;
}

/**
 * @param {{ storePath?: string|null, required?: boolean, env?: object, x402?: object, openStore?: Function, markFailed?: Function, log?: Function }} input
 */
export function bootChallengeSweeps(input = {}) {
  const storePath = input.storePath;
  const required = input.required === true;
  const env = input.env || process.env;
  const x402 = input.x402 || {};
  const openStore = typeof input.openStore === 'function' ? input.openStore : openDurableChallengeStore;
  const markFailed = typeof input.markFailed === 'function' ? input.markFailed : markChallengeStoreFailed;
  const log = input.log;
  const error = typeof log === 'function'
    ? (fields, msg) => (msg === undefined ? log(fields) : log(fields, msg))
    : (fields, msg) => logger.error(fields, msg);
  if (required && !storePath) {
    markFailed();
    error('x402 challenge store path missing; x402 will refuse');
    sweepRefused(log, null);
    return { store: null, started: false };
  }
  if (!storePath) return { store: null, started: false };
  try {
    const opened = openStore(storePath, { createIfMissing: false });
    startSolanaHoldSweep(opened, { ...x402, intervalMs: 15000 });
    const sweepCfg = { env, intervalMs: 15000 };
    if (input.urls) sweepCfg.urls = input.urls;
    if (typeof input.fetchImpl === 'function') sweepCfg.fetchImpl = input.fetchImpl;
    const base = startBaseAwaitingSweep(opened, sweepCfg);
    return { store: opened, started: base.started === true };
  } catch (err) {
    markFailed();
    error(
      { err: err.message, storePath },
      'x402 challenge store failed to load; refusing a fresh spent-set',
    );
    sweepRefused(log, err);
    return { store: null, started: false };
  }
}
