/**
 * KMS secp256k1 checkpoint signer for Chit Simple v13.
 *
 * Sign path: KMS Sign (MessageType DIGEST), then strict DER, then low-S on
 * the secp256k1 order, then y-parity by trial recovery, then the EIP-1559
 * transaction. The client is injected. This module never builds an AWS
 * client and never reads a private key.
 *
 * The anchor intent is appended and fsynced before the signature is
 * requested, and the signed raw transaction is appended and fsynced before
 * broadcast. Fee bumps keep the same nonce and the same calldata, and they
 * stop at the configured max fee. The checkpoint address pin is required.
 *
 * The domain is SHA-256("chit402-checkpoint-v1" || chainId || contract).
 * Calldata is the ABI encoding of anchor(...). The selector must be
 * anchor, and the head words are domain, epoch, hourStart, size, root
 * and stateRoot. Any other selector is refused.
 */

import { createHash, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SECP256K1,
  bytesToHex,
  checkpointDomain,
  derToRaw,
  eip1559Decode,
  eip1559Digest,
  eip1559Serialize,
  eip1559TxHash,
  ethereumAddress,
  hexToBytes,
  lowS,
  yParityByTrial,
} from '../../packages/cs2-core/ecdsa/index.js';
import { ANCHOR_SELECTOR } from './calldata.js';
import { sendCheckpointKms } from '../gateway/src/checkpoint-kms.js';

const CURVE = SECP256K1;
const MESSAGE_TYPE = 'DIGEST';
const SIGNING_ALGORITHM = 'ECDSA_SHA_256';

function coded(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function kmsKindOf(err) {
  const name = err && typeof err === 'object' && typeof err.name === 'string' ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  if (
    name === 'AccessDeniedException'
    || name === 'UnrecognizedClientException'
    || name === 'InvalidSignatureException'
    || name === 'IncompleteSignatureException'
    || name === 'ExpiredTokenException'
    || name === 'CredentialsProviderError'
  ) return 'denied';
  const kind = err && err.kmsKind;
  if (kind === 'timeout' || kind === 'denied' || kind === 'other') return kind;
  return 'other';
}

function unavailable(err) {
  const wrapped = coded('checkpoint sign unavailable', 'checkpoint_sign_unavailable');
  wrapped.kmsKind = kmsKindOf(err);
  return wrapped;
}

const CHECKPOINT_KMS_TIMEOUT_DEFAULT_MS = 10000;
const CHECKPOINT_KMS_TIMEOUT_MIN_MS = 1000;
const CHECKPOINT_KMS_TIMEOUT_MAX_MS = 30000;

let refusalLog = null;

/** Test sink. Unset uses the gateway logger and still logs only `{ code }`. */
export function setCheckpointRefusalLog(fn) {
  refusalLog = typeof fn === 'function' ? fn : null;
}

function logCheckpointRefusal(code) {
  const fields = { code };
  const msg = 'checkpoint sign refused';
  try {
    if (refusalLog) {
      refusalLog(fields, msg);
      return;
    }
  } catch {
    return;
  }
  import('../gateway/src/logger.js').then((mod) => {
    try { mod.default.error(fields, msg); } catch { /* the refusal still rejects */ }
  }, () => {});
}

/**
 * Finite milliseconds in [1000, 30000]. Blank, null, and non-finite
 * values use fallback. The result is never NaN.
 * @param {unknown} raw
 * @param {number} fallback
 */
export function clampBoundedTimeout(raw, fallback) {
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  if (raw == null) return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return fallback;
  const ms = Math.floor(n);
  if (ms < CHECKPOINT_KMS_TIMEOUT_MIN_MS) return CHECKPOINT_KMS_TIMEOUT_MIN_MS;
  if (ms > CHECKPOINT_KMS_TIMEOUT_MAX_MS) return CHECKPOINT_KMS_TIMEOUT_MAX_MS;
  return ms;
}

/** `CHIT_CHECKPOINT_KMS_TIMEOUT_MS`. Default 10000. Clamped to 1000–30000. */
export function checkpointKmsTimeoutMs(env) {
  const raw = env == null ? undefined : env.CHIT_CHECKPOINT_KMS_TIMEOUT_MS;
  return clampBoundedTimeout(raw, CHECKPOINT_KMS_TIMEOUT_DEFAULT_MS);
}

/**
 * Bound the whole Sign or GetPublicKey attempt. The AbortSignal on the
 * send is not enough when the client never settles. A late result is dropped.
 * @param {number} ms
 * @param {() => Promise<unknown>} fn
 */
/** Timeout plus an optional caller signal. A missing external signal stays the timeout alone. */
export function attemptSignal(timeoutMs, external) {
  const timed = AbortSignal.timeout(timeoutMs);
  if (external && typeof AbortSignal.any === 'function') return AbortSignal.any([timed, external]);
  return timed;
}

export function boundCheckpointAttempt(ms, fn) {
  let timer;
  let settled = false;
  const work = Promise.resolve().then(fn);
  return new Promise((resolve, reject) => {
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(value);
      else reject(value);
    };
    timer = setTimeout(() => {
      logCheckpointRefusal('checkpoint_sign_unavailable');
      const timed = unavailable();
      timed.kmsKind = 'timeout';
      finish(false, timed);
    }, ms);
    work.then((value) => finish(true, value), (err) => finish(false, err));
  });
}

function invalid() {
  return coded('checkpoint sign invalid', 'checkpoint_sign_invalid');
}

function kmsConfig(env) {
  const source = env || {};
  const keyId = String(source.CHIT_CHECKPOINT_KMS_KEY_ID || '').trim();
  const region = String(source.CHIT_CHECKPOINT_KMS_REGION || '').trim();
  const pinned = String(source.CHIT_CHECKPOINT_ADDRESS || '').trim();
  const ceilingRaw = String(source.CHIT_CHECKPOINT_MAX_FEE_PER_GAS || '').trim();
  if (!keyId || !region) throw coded('checkpoint kms config is incomplete', 'checkpoint_kms_config');
  if (!pinned) throw coded('checkpoint address pin is required', 'checkpoint_address_mismatch');
  if (!ceilingRaw) throw coded('checkpoint max fee is not configured', 'fee_ceiling');
  let ceiling;
  try {
    ceiling = BigInt(ceilingRaw);
  } catch {
    throw coded('checkpoint max fee is not configured', 'fee_ceiling');
  }
  if (ceiling <= 0n) throw coded('checkpoint max fee is not configured', 'fee_ceiling');
  const timeoutMs = checkpointKmsTimeoutMs(source);
  return { keyId, region, pinned, timeoutMs, ceiling };
}

function publicKeyFromSpki(out, pinned) {
  if (out?.KeySpec !== 'ECC_SECG_P256K1') throw coded('checkpoint kms key spec', 'checkpoint_key_type');
  if (out?.KeyUsage !== 'SIGN_VERIFY') throw coded('checkpoint kms key usage', 'checkpoint_key_type');
  const algs = out?.SigningAlgorithms || [];
  const list = Array.isArray(algs) ? algs : [...algs];
  if (!list.includes(SIGNING_ALGORITHM)) throw coded('checkpoint kms signing algorithm', 'checkpoint_key_type');
  let jwk;
  try {
    const key = createPublicKey({ key: Buffer.from(out.PublicKey || []), format: 'der', type: 'spki' });
    jwk = key.export({ format: 'jwk' });
  } catch {
    throw coded('checkpoint kms key is not secp256k1', 'checkpoint_key_type');
  }
  if (jwk.kty !== 'EC' || jwk.crv !== 'secp256k1' || !jwk.x || !jwk.y) {
    throw coded('checkpoint kms key is not secp256k1', 'checkpoint_key_type');
  }
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  if (x.length !== 32 || y.length !== 32) throw coded('checkpoint kms key is not secp256k1', 'checkpoint_key_type');
  const publicKey = Buffer.concat([Buffer.from([0x04]), x, y]);
  const address = ethereumAddress(publicKey);
  if (pinned.toLowerCase() !== address) {
    throw coded('checkpoint address does not match the configured address', 'checkpoint_address_mismatch');
  }
  return { publicKey, address };
}

/**
 * @param {{ client: { send: Function }, env?: NodeJS.ProcessEnv }} opts
 */
export async function createCheckpointSigner({ client, env = {} } = {}) {
  if (!client || typeof client.send !== 'function') {
    throw coded('checkpoint kms client is missing', 'checkpoint_kms_config');
  }
  const { keyId, pinned, timeoutMs, ceiling } = kmsConfig(env);
  let pub;
  try {
    pub = await boundCheckpointAttempt(timeoutMs, () => sendCheckpointKms(client, {
      name: 'GetPublicKey',
      input: { KeyId: keyId },
    }, { abortSignal: AbortSignal.timeout(timeoutMs) }));
  } catch (err) {
    if (err?.code === 'checkpoint_key_type' || err?.code === 'checkpoint_address_mismatch' || err?.code === 'checkpoint_kms_config') {
      throw err;
    }
    throw unavailable(err);
  }
  const material = publicKeyFromSpki(pub, pinned);
  return {
    kind: 'kms-secp256k1',
    keyId,
    address: material.address,
    publicKey: material.publicKey,
    feeCeiling: ceiling.toString(),
    async signDigest(digest, opts) {
      const message = Buffer.isBuffer(digest) ? digest : Buffer.from(digest || []);
      if (message.length !== 32) throw invalid();
      const abortSignal = attemptSignal(timeoutMs, opts && opts.signal);
      let out;
      try {
        out = await boundCheckpointAttempt(timeoutMs, () => sendCheckpointKms(client, {
          name: 'Sign',
          input: {
            KeyId: keyId,
            Message: message,
            MessageType: MESSAGE_TYPE,
            SigningAlgorithm: SIGNING_ALGORITHM,
          },
        }, { abortSignal }));
      } catch (err) {
        if (err?.code === 'checkpoint_sign_invalid' || err?.code === 'checkpoint_address_mismatch') throw err;
        throw unavailable(err);
      }
      let raw;
      try {
        raw = lowS(derToRaw(Buffer.from(out?.Signature || []), CURVE), CURVE);
      } catch {
        throw invalid();
      }
      let yParity;
      try {
        yParity = yParityByTrial(message, raw, material.publicKey, CURVE);
      } catch {
        throw invalid();
      }
      return { raw, r: raw.subarray(0, 32), s: raw.subarray(32), yParity };
    },
    async signEip1559(tx, opts) {
      const digest = eip1559Digest(tx);
      const sig = await this.signDigest(digest, opts);
      const raw = eip1559Serialize(tx, sig);
      return { raw, hash: eip1559TxHash(raw), yParity: sig.yParity, from: material.address };
    },
  };
}

function hex32(value, label) {
  let bytes;
  try {
    bytes = hexToBytes(value);
  } catch {
    throw coded(`${label} must be 32 bytes`, 'bad_anchor');
  }
  if (bytes.length !== 32) throw coded(`${label} must be 32 bytes`, 'bad_anchor');
  return bytesToHex(bytes);
}

function addressHex(value) {
  let bytes;
  try {
    bytes = hexToBytes(value);
  } catch {
    throw coded('contract must be 20 bytes', 'bad_anchor');
  }
  if (bytes.length !== 20) throw coded('contract must be 20 bytes', 'bad_anchor');
  return bytesToHex(bytes);
}

function readWord(word) {
  let value = 0n;
  for (let i = 0; i < word.length; i += 1) value = (value << 8n) | BigInt(word[i]);
  if (value > 0xffffffffffffffffn) throw coded('anchor field does not fit', 'intent_payload_mismatch');
  return value;
}

/**
 * ABI head of anchor(bytes32,uint64,uint64,uint64,bytes32,bytes32,bytes32[]).
 * Selector, then six head words. The dynamic proof tail is not a field check.
 * Any other selector, including rotateCheckpointKey, is refused.
 */
function calldataFields(hex) {
  let bytes;
  try {
    bytes = hexToBytes(hex);
  } catch {
    throw coded('calldata is not hex', 'intent_payload_mismatch');
  }
  if (bytes.length < 4 + (7 * 32)) throw coded('calldata is shorter than the anchor head', 'intent_payload_mismatch');
  if (bytesToHex(bytes.subarray(0, 4)) !== ANCHOR_SELECTOR) {
    throw coded('calldata selector is not anchor', 'intent_payload_mismatch');
  }
  const word = (index) => bytes.subarray(4 + (index * 32), 4 + ((index + 1) * 32));
  return {
    domain: bytesToHex(word(0)),
    epoch: readWord(word(1)),
    hourStart: readWord(word(2)),
    size: readWord(word(3)),
    root: bytesToHex(word(4)),
    stateRoot: bytesToHex(word(5)),
  };
}

function normalizeAnchor(anchor) {
  const chainId = BigInt(anchor?.chainId);
  const nonce = BigInt(anchor?.nonce);
  const epoch = BigInt(anchor?.epoch);
  const hourStart = BigInt(anchor?.hourStart);
  const size = BigInt(anchor?.size);
  if (chainId < 0n || nonce < 0n || epoch < 0n || hourStart < 0n || size < 0n) {
    throw coded('negative anchor field', 'bad_anchor');
  }
  const to = addressHex(anchor.to);
  const root = hex32(anchor.root, 'root');
  const stateRoot = hex32(anchor.stateRoot, 'stateRoot');
  const calldata = bytesToHex(hexToBytes(anchor.calldata ?? anchor.data ?? ''));
  const domain = bytesToHex(checkpointDomain(chainId, to));
  const fields = calldataFields(calldata);
  if (
    fields.domain !== domain
    || fields.epoch !== epoch
    || fields.hourStart !== hourStart
    || fields.size !== size
    || fields.root !== root
    || fields.stateRoot !== stateRoot
  ) {
    throw coded('calldata does not match the committed anchor', 'intent_payload_mismatch');
  }
  const body = [
    `chainId=${chainId}`,
    `to=${to}`,
    `epoch=${epoch}`,
    `hourStart=${hourStart}`,
    `size=${size}`,
    `root=${root}`,
    `stateRoot=${stateRoot}`,
    `domain=${domain}`,
    `calldata=${calldata}`,
  ].join('|');
  const fingerprint = createHash('sha256').update(body).digest('hex');
  return {
    chainId: chainId.toString(),
    to,
    nonce: nonce.toString(),
    epoch: epoch.toString(),
    hourStart: hourStart.toString(),
    size: size.toString(),
    root,
    stateRoot,
    domain,
    calldata,
    fingerprint,
  };
}

function normalizeFees(fees) {
  let gasLimit;
  let maxFeePerGas;
  let maxPriorityFeePerGas;
  try {
    gasLimit = BigInt(fees?.gasLimit);
    maxFeePerGas = BigInt(fees?.maxFeePerGas);
    maxPriorityFeePerGas = BigInt(fees?.maxPriorityFeePerGas);
  } catch {
    throw coded('bad fees', 'bad_fees');
  }
  if (gasLimit <= 0n || maxFeePerGas <= 0n || maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas) {
    throw coded('bad fees', 'bad_fees');
  }
  return {
    gasLimit: gasLimit.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
  };
}

function feesMatch(a, b) {
  return a && b
    && a.gasLimit === b.gasLimit
    && a.maxFeePerGas === b.maxFeePerGas
    && a.maxPriorityFeePerGas === b.maxPriorityFeePerGas;
}

function intentBody(row) {
  return {
    chain: 'base',
    chainId: row.chainId,
    to: row.to,
    nonce: row.nonce,
    epoch: row.epoch,
    hourStart: row.hourStart,
    size: row.size,
    root: row.root,
    stateRoot: row.stateRoot,
    domain: row.domain,
    calldata: row.calldata,
    fingerprint: row.fingerprint,
    from: row.from,
  };
}

function writeAll(io, fd, text) {
  const buf = Buffer.from(text);
  let offset = 0;
  while (offset < buf.length) {
    const n = io.writeSync(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(n) || n <= 0 || offset + n > buf.length) {
      throw coded('intent log write was short', 'intent_log_short');
    }
    offset += n;
  }
}

function fsyncDirectory(io, dir) {
  const dfd = io.openSync(dir, 'r');
  try {
    io.fsyncSync(dfd);
  } finally {
    io.closeSync(dfd);
  }
}

function readIntentLog(text) {
  if (!text) return [];
  if (!text.endsWith('\n')) throw coded('intent log ends with a torn line', 'intent_log_torn');
  const records = [];
  for (const line of text.slice(0, -1).split('\n')) {
    if (line === '') continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      throw coded('intent log line is not json', 'intent_log_torn');
    }
  }
  return records;
}

function intentReadFlags() {
  return fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (fs.constants.O_CLOEXEC || 0);
}

function intentAppendFlags() {
  return fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (fs.constants.O_CLOEXEC || 0);
}

function assertIntentRegular(io, fd) {
  const st = io.fstatSync(fd);
  if (!st || typeof st.isFile !== 'function' || st.isFile() !== true) {
    throw coded('intent log is not a regular file', 'intent_log_refused');
  }
}

/**
 * Append-only intent log. Each record is one JSON line. The write is checked
 * to the last byte, the file is fsynced, and the directory is fsynced when
 * the file is created. A torn final line is a coded error, not a parse throw.
 * The file is opened O_NONBLOCK and must be a regular file on that fd.
 * @param {string} dir
 * @param {object} [io]
 */
export function openAnchorIntentLog(dir, io = fs) {
  io.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'anchor-intents.jsonl');
  return {
    file,
    append(record) {
      const line = `${JSON.stringify(record)}\n`;
      const existed = io.existsSync(file);
      const fd = io.openSync(file, intentAppendFlags(), 0o600);
      try {
        assertIntentRegular(io, fd);
        writeAll(io, fd, line);
        io.fsyncSync(fd);
      } finally {
        io.closeSync(fd);
      }
      if (!existed) {
        if (typeof io.chmodSync === 'function') io.chmodSync(file, 0o600);
        fsyncDirectory(io, dir);
      }
    },
    read() {
      if (!io.existsSync(file)) return [];
      const fd = io.openSync(file, intentReadFlags());
      try {
        assertIntentRegular(io, fd);
        return readIntentLog(io.readFileSync(fd, 'utf8'));
      } finally {
        io.closeSync(fd);
      }
    },
  };
}

/**
 * Write the intent before any signature. The same nonce cannot later carry
 * a different epoch, hour, root, or calldata.
 */
export function commitAnchorIntent(log, anchor, from) {
  const body = normalizeAnchor(anchor);
  const sender = String(from || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(sender)) throw coded('checkpoint address missing', 'bad_anchor');
  const rows = log.read();
  const live = rows.filter((row) => row.status === 'intent' || row.status === 'signed' || row.status === 'broadcast');
  const otherNonce = live.find((row) => (
    row.chainId === body.chainId && row.to === body.to && row.epoch === body.epoch && row.nonce !== body.nonce
  ));
  if (otherNonce) throw coded('epoch already has a live intent', 'epoch_already_open');
  const sameNonce = rows.filter((row) => row.nonce === body.nonce);
  const conflict = sameNonce.find((row) => row.fingerprint !== body.fingerprint || row.from !== sender);
  if (conflict) throw coded('nonce already bound to a different epoch', 'nonce_payload_conflict');
  const existing = sameNonce.find((row) => row.status === 'intent');
  if (existing) return existing;
  const record = {
    v: 1,
    op: 'anchor_intent',
    status: 'intent',
    ...intentBody({ ...body, from: sender }),
    fees: null,
    raw: null,
    tx: null,
    at: new Date().toISOString(),
  };
  log.append(record);
  return record;
}

export async function signCommittedAnchor(signer, log, { nonce, fees, signal }) {
  const key = BigInt(nonce).toString();
  const rows = log.read().filter((row) => row.nonce === key);
  const intent = rows.find((row) => row.status === 'intent');
  if (!intent) throw coded('anchor intent is not committed', 'intent_missing');
  if (intent.from !== signer.address) {
    throw coded('checkpoint address does not match the committed intent', 'checkpoint_address_mismatch');
  }
  const quote = normalizeFees(fees);
  assertFeeCeiling(quote, signer.feeCeiling);
  const prior = [...rows].reverse().find((row) => row.status === 'signed' && row.raw && feesMatch(row.fees, quote));
  if (prior) return prior;
  const tx = {
    chainId: BigInt(intent.chainId),
    nonce: BigInt(intent.nonce),
    maxPriorityFeePerGas: BigInt(quote.maxPriorityFeePerGas),
    maxFeePerGas: BigInt(quote.maxFeePerGas),
    gasLimit: BigInt(quote.gasLimit),
    to: intent.to,
    value: 0n,
    data: hexToBytes(intent.calldata),
  };
  const signed = await signer.signEip1559(tx, signal ? { signal } : undefined);
  const decoded = eip1559Decode(signed.raw);
  if (
    decoded.data !== intent.calldata
    || decoded.nonce !== BigInt(intent.nonce)
    || decoded.chainId !== BigInt(intent.chainId)
    || decoded.to !== intent.to
    || decoded.value !== 0n
  ) {
    throw coded('signed transaction does not match the committed intent', 'intent_payload_mismatch');
  }
  const record = {
    v: 1,
    op: 'anchor_intent',
    status: 'signed',
    ...intentBody(intent),
    fees: quote,
    raw: bytesToHex(signed.raw),
    hash: bytesToHex(signed.hash),
    yParity: signed.yParity,
    tx: null,
    at: new Date().toISOString(),
  };
  log.append(record);
  return record;
}

export async function broadcastCommittedAnchor(log, { nonce, fees }, send) {
  if (typeof send !== 'function') throw coded('broadcast function missing', 'bad_broadcast');
  const quote = normalizeFees(fees);
  const key = BigInt(nonce).toString();
  const rows = log.read().filter((row) => row.nonce === key);
  const signed = [...rows].reverse().find((row) => (
    (row.status === 'signed' || row.status === 'broadcast') && row.raw && feesMatch(row.fees, quote)
  ));
  if (!signed) throw coded('signed anchor is not committed', 'intent_missing');
  if (!rows.some((row) => row.status === 'intent' && row.fingerprint === signed.fingerprint)) {
    throw coded('broadcast without a committed intent', 'intent_missing');
  }
  const wire = `0x${signed.raw}`;
  const txHash = await send(wire);
  const record = {
    v: 1,
    op: 'anchor_intent',
    status: 'broadcast',
    ...intentBody(signed),
    fees: quote,
    raw: signed.raw,
    hash: signed.hash,
    yParity: signed.yParity,
    tx: String(txHash),
    at: new Date().toISOString(),
  };
  log.append(record);
  return record;
}

/**
 * Commit, sign, then broadcast. send is not called unless both records are
 * already on the log.
 */
export async function broadcastAnchor({ signer, log, anchor, fees, send, signal }) {
  commitAnchorIntent(log, anchor, signer.address);
  await signCommittedAnchor(signer, log, { nonce: anchor.nonce, fees, signal });
  return broadcastCommittedAnchor(log, { nonce: anchor.nonce, fees }, send);
}

/** Refuse a quote whose per-gas fields sit above the configured ceiling. */
export function assertFeeCeiling(fees, ceiling) {
  if (ceiling == null || ceiling === '') return;
  const cap = BigInt(ceiling);
  const maxFee = BigInt(fees.maxFeePerGas);
  const tip = BigInt(fees.maxPriorityFeePerGas);
  if (maxFee > cap || tip > cap) throw coded('fee bump exceeds the ceiling', 'fee_ceiling');
}

/** Per-gas quotes move to 110% + 1. The gas limit stays. A ceiling refuses the result. */
export function bumpFeeQuote(fees, ceiling = null) {
  const bump = (value) => (BigInt(value) * 110n) / 100n + 1n;
  const next = {
    gasLimit: BigInt(fees.gasLimit),
    maxFeePerGas: bump(fees.maxFeePerGas),
    maxPriorityFeePerGas: bump(fees.maxPriorityFeePerGas),
  };
  assertFeeCeiling(next, ceiling);
  return next;
}

/**
 * Re-sign the committed payload at the same nonce with new fees, then broadcast.
 * A different epoch at that nonce is refused by the commit already on the log.
 */
export async function bumpAnchorFees({ signer, log, nonce, fees, send, signal }) {
  const key = BigInt(nonce).toString();
  const intent = log.read().find((row) => row.nonce === key && row.status === 'intent');
  if (!intent) throw coded('anchor intent is not committed', 'intent_missing');
  await signCommittedAnchor(signer, log, { nonce: key, fees, signal });
  return broadcastCommittedAnchor(log, { nonce: key, fees }, send);
}
