import pino from 'pino';
import config from './config.js';

/**
 * Create a logger instance with appropriate configuration
 */
/** Salt and the disclosure header never reach a log line. */
export const LOG_REDACT = {
  paths: [
    'salt',
    'request.salt',
    'req.headers["x-chit-request-salt"]',
    'headers["x-chit-request-salt"]',
    'res.headers["x-chit-request-salt"]',
    'servedSalt',
    'req.headers["x-chit-served-salt"]',
    'headers["x-chit-served-salt"]',
    'res.headers["x-chit-served-salt"]',
    'authorization',
    'headers.authorization',
    'req.headers.authorization',
    'req.headers["authorization"]',
    'headers["authorization"]',
    'req.body',
    'req.rawBody',
    'body.input',
    'req.body.input',
    'x-xfuel-book-session',
    'headers["x-xfuel-book-session"]',
    'req.headers["x-xfuel-book-session"]',
    'res.headers["x-xfuel-book-session"]',
    'x-xfuel-session',
    'req.headers["x-xfuel-session"]',
    'headers["x-xfuel-session"]',
    'res.headers["x-xfuel-session"]',
    'x-xfuel-book-proof',
    'req.headers["x-xfuel-book-proof"]',
    'headers["x-xfuel-book-proof"]',
    'res.headers["x-xfuel-book-proof"]',
    'x-xfuel-parent-session',
    'req.headers["x-xfuel-parent-session"]',
    'headers["x-xfuel-parent-session"]',
    'res.headers["x-xfuel-parent-session"]',
    'x-xfuel-parent-book-proof',
    'req.headers["x-xfuel-parent-book-proof"]',
    'headers["x-xfuel-parent-book-proof"]',
    'res.headers["x-xfuel-parent-book-proof"]',
    'req.headers["x-payment"]',
    'headers["x-payment"]',
    'res.headers["x-payment"]',
    'req.headers["payment-signature"]',
    'headers["payment-signature"]',
    'res.headers["payment-signature"]',
    'x-chit-ingest-key',
    'req.headers["x-chit-ingest-key"]',
    'headers["x-chit-ingest-key"]',
    'res.headers["x-chit-ingest-key"]',
    'X-Chit-Ingest-Key',
    'req.headers["X-Chit-Ingest-Key"]',
    'headers["X-Chit-Ingest-Key"]',
    'res.headers["X-Chit-Ingest-Key"]',
    'X-CHIT-INGEST-KEY',
    'req.headers["X-CHIT-INGEST-KEY"]',
    'headers["X-CHIT-INGEST-KEY"]',
    'res.headers["X-CHIT-INGEST-KEY"]',
    'x-chit-sidecar-key',
    'req.headers["x-chit-sidecar-key"]',
    'headers["x-chit-sidecar-key"]',
    'res.headers["x-chit-sidecar-key"]',
    'X-Chit-Sidecar-Key',
    'req.headers["X-Chit-Sidecar-Key"]',
    'headers["X-Chit-Sidecar-Key"]',
    'res.headers["X-Chit-Sidecar-Key"]',
    'X-CHIT-SIDECAR-KEY',
    'req.headers["X-CHIT-SIDECAR-KEY"]',
    'headers["X-CHIT-SIDECAR-KEY"]',
    'res.headers["X-CHIT-SIDECAR-KEY"]',
  ],
  censor: '[Redacted]',
};

const SIDECAR_KEY_HEADER = 'x-chit-sidecar-key';

function sidecarKeyPresent(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof Error || value instanceof Date || Buffer.isBuffer(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => sidecarKeyPresent(item, seen));
  for (const key of Object.keys(value)) {
    if (key.toLowerCase() === SIDECAR_KEY_HEADER) return true;
    if (sidecarKeyPresent(value[key], seen)) return true;
  }
  return false;
}

/** Copy a log object and redact x-chit-sidecar-key in any letter case. */
export function redactSidecarKeyFields(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Error || value instanceof Date || Buffer.isBuffer(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactSidecarKeyFields(item, seen));
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = key.toLowerCase() === SIDECAR_KEY_HEADER
      ? '[Redacted]'
      : redactSidecarKeyFields(child, seen);
  }
  return out;
}

/** Direct pino calls can pass these hooks so mixed-case sidecar keys are redacted. */
export const LOG_HOOKS = {
  logMethod(args, method) {
    if (args.length && args[0] && typeof args[0] === 'object' && sidecarKeyPresent(args[0])) {
      args[0] = redactSidecarKeyFields(args[0]);
    }
    return method.apply(this, args);
  },
};

const logger = pino({
  level: config.service.logLevel,
  redact: LOG_REDACT,
  hooks: LOG_HOOKS,
  transport: config.service.nodeEnv === 'development' ? {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'SYS:standard',
      ignore: 'pid,hostname'
    }
  } : undefined,
  formatters: {
    level: (label) => {
      return { level: label };
    }
  },
  timestamp: pino.stdTimeFunctions.isoTime
});

/**
 * Log RPC failover
 * @param {string} failedUrl - URL that failed
 * @param {string} newUrl - New URL being used
 * @param {Error} error - Error that caused failover
 */
export function logRpcFailover(failedUrl, newUrl, error) {
  logger.warn({
    event: 'RpcFailover',
    failedUrl,
    newUrl,
    error: error.message
  }, 'RPC endpoint failed, switching to backup');
}

export default logger;
