/**
 * Close-path sealer: high-S is normalised, and a failed tick logs one
 * bounded sub-reason. Offline. Dummy keys only. No production host.
 */
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { SECP256K1, derToRaw, eip1559Decode, ethereumAddress, recoverPublicKey } from '../../../packages/cs2-core/ecdsa/index.js';
import { bigToBytes, bytesToBig, concat, hexToBytes } from '../../../packages/cs2-core/ecdsa/bytes.js';
import { pointMultiply } from '../../../packages/cs2-core/ecdsa/recover.js';
import { highSDer, publicPoint, signRawDigest } from '../../../packages/cs2-core/ecdsa/sign.js';
import { guardKmsClient, signMainnetCheckpoint } from '../../chit-sealer/anchor-mainnet.js';
import { classifyCloseFailure, resetSealerGuardForTest, sealerGuardLogged, withSealerGuard } from '../../chit-sealer/guard.js';
import { createCheckpointSigner } from '../../chit-sealer/kms-secp256k1.js';
import { MAINNET_CHECKPOINT, mainnetPin } from '../../chit-sealer/mainnet-pin.js';
import { DOMAIN_CALL, LATEST_CALL, encodeLatestHead } from '../../chit-sealer/rpc-base.js';
import { LAYOUT, encodeLine } from '../../../packages/cs2-core/line/index.mjs';
import { SAMPLE } from '../../../packages/cs2-core/line/sample.mjs';
import { deriveKeyPair } from '../../../packages/cs2-core/seal/hpke.js';
import { bookAdmits, bindBooks, sealCandidates } from '../../chit-sealer/close.js';
import { bookLeaf, openIntake, readIntakeLeaves, updateLeaf } from '../../chit-store/intake.js';
import { openStore } from '../../chit-store/store.js';
import logger from '../src/logger.js';
import { publicHealthBody } from '../src/public-metrics.js';
import { admitPaidHouseRoute } from '../src/openai-gateway.js';
import { setV13Runtime } from '../src/v13-issue.js';
import { anchorStallStatus, intakeStall, loadSigner, retireTrace, startV13AnchorScheduler, stopV13AnchorScheduler } from '../src/v13-anchor-scheduler.js';

process.env.NODE_ENV = 'test';

const ORDER = SECP256K1.order;
const HALF = ORDER >> 1n;
const D = 0xA11CEn;
const PUB = publicPoint(D, SECP256K1);
const ADDRESS = ethereumAddress(PUB);
const CAP = (10n ** 11n).toString();
const PRIMARY = 'http://primary.example.test/rpc';
const SECONDARY = 'http://secondary.example.org/rpc';
const PAYER = `0x${'33'.repeat(20)}`;
const HEALTH_EMPTY = '{"status":"ok","last_anchored_root":null,"last_anchored_tx":null,"free_tier":"available","anchor_lag_s":0,"unanchored_leaves":0,"receipt_failures":0,"issuance":{"cap":{"hour_used":0,"day_used":0,"state":"off"}}}';
const HEALTH_CONFLICT = `${HEALTH_EMPTY.slice(0, -1)},"anchor_stall":"anchor_nonce_conflict"}`;
const CLOSE_NAMES = [
  'unknown_wallet',
  'backlog_too_large',
  'bad_epoch',
  'bad_line',
  'bad_random',
  'bad_type',
  'duplicate_payment',
  'epoch_house_conflict',
  'epoch_not_next',
  'intake_conflict',
  'intake_not_booked',
  'size_cap',
  'store_conflict',
  'tier_exceeded',
  'unknown_book',
];
const SUB = [
  'kms_sign_denied',
  'kms_timeout',
  'sign_invalid',
  'store_throw',
  'close_timeout',
  'close_refused',
  'other',
];
const DENIED = [
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'IncompleteSignatureException',
  'ExpiredTokenException',
  'CredentialsProviderError',
];

function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function derInt(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0x00) i += 1;
  let body = bytes.subarray(i);
  if (body[0] & 0x80) body = concat([Uint8Array.of(0x00), body]);
  return concat([Uint8Array.of(0x02, body.length), body]);
}

function strictDer(r, s) {
  const body = concat([derInt(r), derInt(s)]);
  return Buffer.from(concat([Uint8Array.of(0x30, body.length), body]));
}

function craft(sLow, k = 7n) {
  const R = pointMultiply(SECP256K1.G, k, SECP256K1);
  const r = R.x;
  const z = mod(k * sLow - r * D, ORDER);
  return { digest: bigToBytes(z, 32), r, sLow, yParity: Number(R.y & 1n) };
}

function derFor(made, s) {
  return strictDer(bigToBytes(made.r, 32), bigToBytes(s, 32));
}

async function sendSign(signature, message, opts = {}) {
  const extra = { SigningAlgorithm: 'ECDSA_SHA_256', kept: 'field', n: 7 };
  let called = 0;
  const client = {
    async send(command) {
      called += 1;
      if (command?.name !== 'Sign') return { same: true, command };
      return { ...extra, Signature: signature };
    },
  };
  const guarded = guardKmsClient(client, opts.pin === false ? undefined : { address: opts.address || ADDRESS });
  let out = null;
  let err = null;
  try {
    out = await guarded.send({ name: 'Sign', input: { Message: message } });
  } catch (caught) {
    err = caught;
  }
  return { out, err, called };
}

function sOf(signature) {
  return bytesToBig(derToRaw(signature, SECP256K1).subarray(32));
}

function rOf(signature) {
  return bytesToBig(derToRaw(signature, SECP256K1).subarray(0, 32));
}

function spkiOf(pub) {
  const jwk = {
    kty: 'EC',
    crv: 'secp256k1',
    x: Buffer.from(pub.subarray(1, 33)).toString('base64url'),
    y: Buffer.from(pub.subarray(33)).toString('base64url'),
  };
  return {
    KeySpec: 'ECC_SECG_P256K1',
    KeyUsage: 'SIGN_VERIFY',
    SigningAlgorithms: ['ECDSA_SHA_256'],
    PublicKey: createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' }),
  };
}

function signUntil(digest, d, k0 = 3n) {
  let k = k0;
  for (let i = 0; i < 12; i += 1) {
    try {
      return signRawDigest(digest, d, k, SECP256K1);
    } catch (err) {
      if (err.code !== 'bad_nonce') throw err;
      k += 1n;
    }
  }
  throw new Error('no nonce');
}

function runtimeDigits(n) {
  let out = '';
  for (let i = 0; i < n; i += 1) out += String((i + 1) % 10);
  return out;
}

function fakeArn() {
  const head = ['arn', 'aws', 'kms', 'us-east-1'].join(':');
  return [head, runtimeDigits(12), 'key', runtimeDigits(8)].join(':');
}

function tagged(n, fill) {
  const out = new Uint8Array(32);
  out.fill(fill);
  out[0] = n & 0xff;
  out[1] = (n >> 8) & 0xff;
  return Buffer.from(out).toString('hex');
}

function coreLine(n) {
  const encoded = encodeLine({
    payment: {
      ...SAMPLE.payment,
      blockNumber: 1,
      value: '1000000',
      localLogIndex: n,
      saltP: tagged(n, 0x51),
      txHash: tagged(n, 0x71),
    },
    content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32), saltC: tagged(n, 0x63) },
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  if (!encoded.ok) throw new Error(encoded.reason);
  const line = new Uint8Array(encoded.line);
  line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
  return line;
}

function freshWorld() {
  const root = mkdtempSync(join(tmpdir(), 'close-path-'));
  const storeDir = join(root, 'store');
  const sealerDir = join(root, 'sealer');
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  mkdirSync(sealerDir, { recursive: true, mode: 0o700 });
  chmodSync(storeDir, 0o700);
  chmodSync(sealerDir, 0o700);
  const bookPk = deriveKeyPair(Uint8Array.of(7, 7, 7, 7));
  if (!bookPk.ok) throw new Error(bookPk.reason);
  bookPk.sk.fill(0);
  const book = { id: 'aa'.repeat(32), token: 'book-token-anchor', bookPk: bookPk.pk, wallets: [PAYER] };
  const store = openStore(storeDir, { books: [book] });
  return { root, storeDir, sealerDir, store, book, clock: { now: 3600 } };
}

function bookPending(world, n) {
  const intake = openIntake(world.store.dir);
  const booked = bookLeaf(intake, {
    paymentRef: tagged(n, 0x91).padEnd(160, 'a').slice(0, 160),
    line: coreLine(n),
    caller: { bookId: world.book.id, token: world.book.token },
    hourStart: 0,
    txHash: tagged(n, 0x71),
  });
  if (!booked.ok) throw new Error(booked.reason);
  return booked;
}

function schedulerEnv(sealerDir, extra = {}) {
  return {
    NODE_ENV: 'test',
    CHIT_V13_STORE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_ANCHOR_SCHEDULER: 'true',
    CHIT_V13_SEALER_DIR: sealerDir,
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: CAP,
    CHIT_SEALER_RPC_URL: PRIMARY,
    CHIT_SEALER_RPC_URL_2: SECONDARY,
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_SEALER_STUCK_MS: '600000',
    CHIT_SEALER_CLOSE_MARGIN_SEC: '0',
    ...extra,
  };
}

function chainState() {
  return {
    chainId: '0x2105',
    code: '0x6001600055',
    domain: '0x20f93e4243618b814c019ba52bbe3412019a48a22a9a21180ac5155af06ca3cd',
    base: '0x3b9aca00',
    tip: '0x5f5e100',
    finalized: '0x5',
    logs: [],
    receipt: null,
    sends: [],
    latest: encodeLatestHead(0, 0),
    nonceLow: false,
  };
}

function listen(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
      const out = await Promise.resolve(handler(body.method, body.params || []));
      if (out && out.rpcError) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, error: { code: -32000, message: out.rpcError } }));
        return;
      }
      if (out && out.httpStatus) {
        res.writeHead(out.httpStatus, { 'content-type': 'application/json' });
        res.end('');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: out }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(done);
        }),
      });
    });
  });
}

function handlerFor(state) {
  return async (method, params) => {
    if (method === 'eth_chainId') return state.chainId;
    if (method === 'eth_getCode') return state.code;
    if (method === 'eth_call') {
      const data = String((params[0] && params[0].data) || '');
      if (data === LATEST_CALL) return state.latest;
      if (data.length > 10 && data !== DOMAIN_CALL) return '0x';
      return state.domain;
    }
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'finalized') return { number: state.finalized, hash: `0x${'ff'.repeat(32)}` };
      if (params[0] === 'latest') return { number: '0x10', hash: `0x${'11'.repeat(32)}`, baseFeePerGas: state.base };
      return { number: params[0], hash: `0x${'ab'.repeat(32)}`, baseFeePerGas: state.base };
    }
    if (method === 'eth_maxPriorityFeePerGas') return state.tip;
    if (method === 'eth_sendRawTransaction') {
      if (state.failSend) return { httpStatus: 500 };
      if (state.nonceLow) return { rpcError: 'nonce too low' };
      state.sends.push(params[0]);
      return `0x${String(state.sends.length).padStart(64, '0')}`;
    }
    if (method === 'eth_getLogs') return state.logs;
    if (method === 'eth_getTransactionCount') return '0x0';
    if (method === 'eth_getTransactionByHash') return state.rejectLookups ? null : { from: MAINNET_CHECKPOINT, hash: params[0] };
    if (method === 'eth_getTransactionReceipt') return state.receipt;
    return null;
  };
}

async function rpcPair(state) {
  const primary = await listen(handlerFor(state));
  const secondary = await listen(handlerFor(state));
  const ports = { 'primary.example.test': primary.port, 'secondary.example.org': secondary.port };
  return {
    fetchImpl(url, opts) {
      const parsed = new URL(url);
      const port = ports[parsed.hostname];
      if (!port) return Promise.reject(new Error('unrouted'));
      const next = new URL(url);
      next.protocol = 'http:';
      next.hostname = '127.0.0.1';
      next.port = String(port);
      return fetch(next, opts);
    },
    async close() {
      await primary.close();
      await secondary.close();
    },
  };
}

async function injectedSigner() {
  const calls = [];
  const client = {
    async send(command) {
      calls.push(command?.name);
      if (command?.name === 'GetPublicKey') return spkiOf(PUB);
      const sig = signUntil(new Uint8Array(command.input.Message), D);
      return { Signature: sig.der };
    },
  };
  const real = await createCheckpointSigner({
    client: guardKmsClient(client, { address: ADDRESS }),
    env: {
      CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
      CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
      CHIT_CHECKPOINT_ADDRESS: ADDRESS,
      CHIT_CHECKPOINT_MAX_FEE_PER_GAS: CAP,
    },
  });
  return {
    calls,
    client,
    signer: {
      kind: real.kind,
      address: MAINNET_CHECKPOINT.toLowerCase(),
      feeCeiling: CAP,
      signDigest: (digest, opts) => real.signDigest(digest, opts),
      signEip1559: (tx, opts) => real.signEip1559(tx, opts),
    },
  };
}

function captureLogger() {
  const lines = [];
  const orig = logger.error;
  logger.error = (fields, msg) => {
    lines.push({ fields: fields && typeof fields === 'object' ? { ...fields } : fields, msg });
  };
  return { lines, restore() { logger.error = orig; } };
}

function keysOf(fields) {
  return Object.keys(fields || {}).sort();
}

function failureLines(logs) {
  return logs.filter((row) => row && row.fields && (row.msg === 'v13 anchor tick' || row.msg === 'sealer close refused'));
}

async function openTick(opts = {}) {
  const world = freshWorld();
  if (opts.book !== false) bookPending(world, 1);
  const injected = opts.client ? null : await injectedSigner();
  if (opts.sign && injected) {
    const real = injected.signer.signEip1559.bind(injected.signer);
    injected.signer.signEip1559 = (tx, signOpts) => opts.sign(tx, signOpts, real);
  }
  if (opts.patch) opts.patch(world, injected);
  const state = chainState();
  Object.assign(state, opts.state || {});
  const pair = await rpcPair(state);
  const logs = [];
  const deps = { fetch: pair.fetchImpl, timeoutMs: 1000 };
  if (opts.signer) {
    deps.testInjection = true;
    deps.signer = opts.signer;
  } else if (opts.inject !== false) {
    deps.testInjection = true;
    deps.signer = injected.signer;
  }
  if (opts.log !== false) deps.log = (fields, msg) => logs.push({ fields, msg });
  if (opts.lookup === null) deps.legacyLookup = null;
  else if (opts.lookup === 'module') { /* the app bind supplies the lookup */ }
  else if (typeof opts.lookup === 'function') deps.legacyLookup = opts.lookup;
  else {
    deps.legacyLookup = async () => ({ task: { meta: { receiptTrack: 'v13' } }, ledgerRow: { receipt_track: 'v13' } });
    deps.legacyLookup.testStub = true;
  }
  const env = schedulerEnv(world.sealerDir, opts.env);
  const handle = await startV13AnchorScheduler({
    env,
    clock: opts.clock || (() => world.clock.now),
    runtime: { store: world.store, client: opts.client || injected.client },
    deps,
  });
  return {
    world,
    env,
    state,
    logs,
    handle,
    injected,
    async close() {
      try { await handle.stop(); } catch { /* already stopped */ }
      await pair.close();
      rmSync(world.root, { recursive: true, force: true });
      resetSealerGuardForTest();
    },
  };
}

function namedError(name, code, extra) {
  const err = new Error('checkpoint sign unavailable');
  if (name) err.name = name;
  if (code) err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

describe('close-path sealer', { concurrency: false }, () => {
  afterEach(() => {
    stopV13AnchorScheduler();
    resetSealerGuardForTest();
  });

  test('KS-1 high-S vector is returned low-S: same r, s\' = n - s, canonical DER', async () => {
    const made = craft(1n);
    const high = derFor(made, ORDER - 1n);
    const { out, err } = await sendSign(high, made.digest);
    assert.equal(err, null);
    assert.equal(rOf(out.Signature), made.r);
    assert.equal(sOf(out.Signature), 1n);
    assert.equal(sOf(out.Signature), ORDER - (ORDER - 1n));
    const again = derToRaw(strictDer(bigToBytes(made.r, 32), bigToBytes(1n, 32)), SECP256K1);
    assert.deepEqual(Buffer.from(derToRaw(out.Signature, SECP256K1)), Buffer.from(again));
  });

  test('KS-2 low-S vector is returned byte-identical', async () => {
    const made = craft(1n);
    const low = derFor(made, 1n);
    const { out, err } = await sendSign(low, made.digest);
    assert.equal(err, null);
    assert.equal(Buffer.compare(Buffer.from(out.Signature), low), 0);
  });

  test('KS-3 s = floor(n/2) is unchanged', async () => {
    const made = craft(HALF);
    const der = derFor(made, HALF);
    const { out, err } = await sendSign(der, made.digest);
    assert.equal(err, null);
    assert.equal(Buffer.compare(Buffer.from(out.Signature), der), 0);
    assert.equal(sOf(out.Signature), HALF);
  });

  test('KS-4 s = floor(n/2)+1 becomes floor(n/2)', async () => {
    const made = craft(HALF);
    const der = derFor(made, HALF + 1n);
    const { out, err } = await sendSign(der, made.digest);
    assert.equal(err, null);
    assert.equal(sOf(out.Signature), HALF);
    assert.notEqual(sOf(out.Signature), HALF + 1n);
  });

  test('KS-5 s = n-1 becomes 1', async () => {
    const made = craft(1n);
    const { out, err } = await sendSign(derFor(made, ORDER - 1n), made.digest);
    assert.equal(err, null);
    assert.equal(sOf(out.Signature), 1n);
  });

  test('KS-6 s = 0 is refused checkpoint_sign_invalid', async () => {
    const made = craft(1n);
    const der = strictDer(bigToBytes(made.r, 32), Uint8Array.of(0));
    const { out, err } = await sendSign(der, made.digest);
    assert.equal(out, null);
    assert.equal(err && err.code, 'checkpoint_sign_invalid');
  });

  test('KS-7 s = n, n+1 and 2^256-1 are refused', async () => {
    const made = craft(1n);
    const r = bigToBytes(made.r, 32);
    const wide = concat([Uint8Array.of(0x00), bigToBytes((1n << 256n) - 1n, 32)]);
    const vectors = [bigToBytes(ORDER, 32), bigToBytes(ORDER + 1n, 32), wide];
    for (const s of vectors) {
      const { out, err } = await sendSign(strictDer(r, s), made.digest);
      assert.equal(out, null);
      assert.equal(err && err.code, 'checkpoint_sign_invalid');
    }
  });

  test('KS-8 r = 0 and r >= n are refused', async () => {
    const s = bigToBytes(1n, 32);
    const vectors = [Uint8Array.of(0), bigToBytes(ORDER, 32), bigToBytes(ORDER + 1n, 32)];
    for (const r of vectors) {
      const made = craft(1n);
      const { out, err } = await sendSign(strictDer(r, s), made.digest);
      assert.equal(out, null, made.sLow);
      assert.equal(err && err.code, 'checkpoint_sign_invalid');
    }
  });

  test('KS-9 non-strict DER (trailing bytes, bad length, padded or negative integers) is refused', async () => {
    const made = craft(1n);
    const good = derFor(made, 1n);
    const trailing = Buffer.concat([good, Buffer.from([0x00])]);
    const badLen = Buffer.from(good);
    badLen[1] = good[1] - 1;
    const rBody = bigToBytes(made.r, 32);
    function rawSeq(sBody) {
      const r = concat([Uint8Array.of(0x02, rBody.length), rBody]);
      const s = concat([Uint8Array.of(0x02, sBody.length), sBody]);
      const body = concat([r, s]);
      return Buffer.from(concat([Uint8Array.of(0x30, body.length), body]));
    }
    const padded = rawSeq(Uint8Array.of(0x00, 0x01));
    const negative = rawSeq(Uint8Array.of(0xff));
    for (const der of [trailing, badLen, padded, negative]) {
      const { out, err } = await sendSign(der, made.digest);
      assert.equal(out, null);
      assert.equal(err && err.code, 'checkpoint_sign_invalid');
    }
  });

  test('KS-10 wrong key (dummy key B signing for pinned dummy key A) is refused checkpoint_address_mismatch, nothing returned', async () => {
    const other = craft(1n, 9n);
    const sig = signRawDigest(other.digest, 4n, 8n, SECP256K1);
    const { out, err } = await sendSign(sig.der, other.digest, { address: ADDRESS });
    assert.equal(out, null);
    assert.equal(err && err.code, 'checkpoint_address_mismatch');
  });

  test('KS-11 no pinned address: Sign refused; GetPublicKey passes through the same object', async () => {
    const made = craft(1n);
    const { out, err, called } = await sendSign(derFor(made, 1n), made.digest, { pin: false });
    assert.equal(out, null);
    assert.equal(called, 0);
    assert.equal(err && err.code, 'checkpoint_address_mismatch');
    const body = { KeySpec: 'ECC_SECG_P256K1', token: 'same' };
    const client = { async send() { return body; } };
    const guarded = guardKmsClient(client);
    const got = await guarded.send({ name: 'GetPublicKey', input: {} });
    assert.equal(got, body);
  });

  test('KS-12 message not 32 bytes is refused', async () => {
    const made = craft(1n);
    const { out, err, called } = await sendSign(derFor(made, 1n), new Uint8Array(31));
    assert.equal(out, null);
    assert.equal(called, 0);
    assert.equal(err && err.code, 'checkpoint_sign_invalid');
  });

  test('KS-13 flipping s flips the matching parity; the guard picks the parity that recovers the pin', async () => {
    let both = 0;
    for (let i = 0; i < 24; i += 1) {
      const digest = new Uint8Array(32);
      digest[31] = i + 1;
      const sig = signUntil(digest, D, 5n + BigInt(i));
      const high = i % 2 === 1;
      const der = high ? highSDer(sig.raw, SECP256K1) : sig.der;
      const { out, err } = await sendSign(der, digest);
      assert.equal(err, null);
      const raw = derToRaw(out.Signature, SECP256K1);
      const hits = [];
      for (const bit of [0, 1]) {
        const point = recoverPublicKey(digest, raw.subarray(0, 32), raw.subarray(32), bit, SECP256K1);
        if (point && ethereumAddress(point) === ADDRESS) hits.push(bit);
      }
      const flipped = [];
      for (const bit of [1, 0]) {
        const point = recoverPublicKey(digest, raw.subarray(0, 32), raw.subarray(32), bit, SECP256K1);
        if (point && ethereumAddress(point) === ADDRESS) flipped.push(bit);
      }
      assert.deepEqual(hits, flipped);
      assert.equal(hits.length, 1);
      if (high) {
        const pre = derToRaw(highSDer(sig.raw, SECP256K1), SECP256K1);
        const preHits = [0, 1].filter((bit) => {
          const point = recoverPublicKey(digest, pre.subarray(0, 32), pre.subarray(32), bit, SECP256K1);
          return point && ethereumAddress(point) === ADDRESS;
        });
        assert.equal(preHits.length, 1);
        assert.equal(preHits[0] ^ 1, hits[0]);
        both += 1;
      }
      assert.ok(sOf(out.Signature) <= HALF);
    }
    assert.ok(both >= 12);
  });

  test('KS-14 other fields of the KMS output are preserved; only Signature changes', async () => {
    const made = craft(1n);
    const high = derFor(made, ORDER - 1n);
    const { out, err } = await sendSign(high, made.digest);
    assert.equal(err, null);
    assert.equal(out.kept, 'field');
    assert.equal(out.n, 7);
    assert.equal(out.SigningAlgorithm, 'ECDSA_SHA_256');
    assert.notEqual(Buffer.compare(Buffer.from(out.Signature), high), 0);
    assert.equal(Object.prototype.hasOwnProperty.call(out, 'kept'), true);
  });

  test('KS-15 end to end: createCheckpointSigner over the guard, high-S in, signEip1559 raw tx byte-equal to the low-S path', async () => {
    const tx = {
      chainId: 8453n,
      nonce: 0n,
      maxPriorityFeePerGas: 1n,
      maxFeePerGas: 2n,
      gasLimit: 21000n,
      to: '11'.repeat(20),
      value: 0n,
      data: '0x',
    };
    async function signerFor(high) {
      const client = {
        async send(command) {
          if (command?.name === 'GetPublicKey') return spkiOf(PUB);
          const digest = new Uint8Array(command.input.Message);
          const sig = signUntil(digest, D);
          return { Signature: high ? highSDer(sig.raw, SECP256K1) : sig.der, kept: high ? 'high' : 'low' };
        },
      };
      return createCheckpointSigner({
        client: guardKmsClient(client, { address: ADDRESS }),
        env: {
          CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
          CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
          CHIT_CHECKPOINT_ADDRESS: ADDRESS,
          CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '10',
        },
      });
    }
    const low = await (await signerFor(false)).signEip1559(tx);
    const high = await (await signerFor(true)).signEip1559(tx);
    assert.equal(Buffer.compare(Buffer.from(low.raw), Buffer.from(high.raw)), 0);
    assert.equal(high.from, ADDRESS);
    const decoded = eip1559Decode(high.raw);
    const point = recoverPublicKey(
      (await import('../../../packages/cs2-core/ecdsa/eip1559.js')).eip1559Digest(tx),
      hexToBytes(decoded.r),
      hexToBytes(decoded.s),
      decoded.yParity,
      SECP256K1,
    );
    assert.equal(ethereumAddress(point), ADDRESS);
    assert.ok(BigInt(`0x${decoded.s}`) <= HALF);
  });

  test('KS-EQ parity trial order is equivalent, and pre-flip recovery matches the low-S key', async () => {
    const digest = new Uint8Array(32);
    digest[0] = 9;
    const sig = signUntil(digest, D, 11n);
    const raw = sig.raw;
    const pre = derToRaw(highSDer(raw, SECP256K1), SECP256K1);
    const lowHits = [0, 1].filter((bit) => {
      const point = recoverPublicKey(digest, raw.subarray(0, 32), raw.subarray(32), bit, SECP256K1);
      return point && ethereumAddress(point) === ADDRESS;
    });
    const preHits = [0, 1].filter((bit) => {
      const point = recoverPublicKey(digest, pre.subarray(0, 32), pre.subarray(32), bit, SECP256K1);
      return point && ethereumAddress(point) === ADDRESS;
    });
    assert.equal(lowHits.length, 1);
    assert.equal(preHits.length, 1);
    assert.equal(lowHits[0] ^ 1, preHits[0]);
    const forward = [0, 1].find((bit) => lowHits.includes(bit));
    const reverse = [1, 0].find((bit) => lowHits.includes(bit));
    assert.equal(forward, reverse);
  });

  test('KS-16 runAnchorTick with a fake KMS returning high-S first: the hour closes and the anchor broadcasts', async () => {
    let signs = 0;
    const client = {
      async send(command) {
        if (command?.name === 'GetPublicKey') return spkiOf(PUB);
        signs += 1;
        const digest = new Uint8Array(command.input.Message);
        const sig = signUntil(digest, D);
        const der = signs === 1 ? highSDer(sig.raw, SECP256K1) : sig.der;
        return { Signature: der };
      },
    };
    const real = await createCheckpointSigner({
      client: guardKmsClient(client, { address: ADDRESS }),
      env: {
        CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
        CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
        CHIT_CHECKPOINT_ADDRESS: ADDRESS,
        CHIT_CHECKPOINT_MAX_FEE_PER_GAS: CAP,
      },
    });
    const ctx = await openTick({
      client,
      signer: {
        kind: real.kind,
        address: MAINNET_CHECKPOINT.toLowerCase(),
        feeCeiling: CAP,
        signDigest: (digest, signOpts) => real.signDigest(digest, signOpts),
        signEip1559: (tx, signOpts) => real.signEip1559(tx, signOpts),
      },
    });
    try {
      const closed = await ctx.handle.tick();
      assert.equal(closed.ok, true, closed.reason);
      assert.equal(ctx.state.sends.length, 1);
      assert.ok(signs >= 1);
      const decoded = eip1559Decode(ctx.state.sends[0]);
      assert.ok(BigInt(`0x${decoded.s}`) <= HALF);
    } finally {
      await ctx.close();
    }
  });

  test('KS-17 loadSigner and signMainnetCheckpoint pass the pin: removing it from either refuses Sign', async () => {
    const made = craft(1n);
    const bare = await sendSign(derFor(made, 1n), made.digest, { pin: false });
    assert.equal(bare.called, 0);
    assert.equal(bare.err && bare.err.code, 'checkpoint_address_mismatch');
    const calls = [];
    const client = {
      async send(command) {
        calls.push(command?.name);
        if (command?.name === 'GetPublicKey') return spkiOf(PUB);
        return { Signature: derFor(made, 1n) };
      },
    };
    await assert.rejects(
      () => signMainnetCheckpoint({
        env: {
          CHIT_V13_MAINNET_SEALER: 'true',
          CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
          CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
          CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
          CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '10',
        },
        pin: mainnetPin(),
        client,
        addressOf: () => MAINNET_CHECKPOINT,
        digest: made.digest,
      }),
      (err) => err.code === 'checkpoint_address_mismatch',
    );
    assert.equal(calls.includes('Sign'), true);
  });

  test('KS-18 loadSigner without testInjection sends one checkpoint Sign and refuses a signature that does not recover to MAINNET_CHECKPOINT', async () => {
    const calls = [];
    let signed = null;
    const digest = new Uint8Array(32);
    digest[0] = 4;
    const client = {
      async send(command) {
        calls.push(command?.name);
        if (command?.name === 'GetPublicKey') return spkiOf(PUB);
        const message = new Uint8Array(command.input.Message);
        const sig = signUntil(message, D);
        signed = { message, der: sig.der, yParity: sig.yParity };
        return { Signature: sig.der };
      },
    };
    const deps = {};
    const signer = await loadSigner({
      CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
      CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
      CHIT_CHECKPOINT_ADDRESS: ADDRESS,
      CHIT_CHECKPOINT_MAX_FEE_PER_GAS: CAP,
    }, client, deps);
    assert.equal(deps.testInjection, undefined);
    assert.equal(signer.address, ADDRESS);
    await assert.rejects(
      () => signer.signDigest(digest),
      (err) => err && err.code === 'checkpoint_address_mismatch',
    );
    assert.equal(calls.filter((name) => name === 'Sign').length, 1);
    assert.ok(signed);
    const raw = derToRaw(signed.der, SECP256K1);
    const point = recoverPublicKey(signed.message, raw.subarray(0, 32), raw.subarray(32), signed.yParity, SECP256K1);
    assert.equal(ethereumAddress(point), ADDRESS);
  });

  test('SR-1 kms_sign_denied: AccessDeniedException name and the wrapped kmsKind denied', async () => {
    const direct = namedError('AccessDeniedException');
    const client = {
      async send(command) {
        if (command?.name === 'GetPublicKey') return spkiOf(PUB);
        const err = new Error('denied');
        err.name = 'AccessDeniedException';
        throw err;
      },
    };
    const signer = await createCheckpointSigner({
      client,
      env: {
        CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
        CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
        CHIT_CHECKPOINT_ADDRESS: ADDRESS,
        CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '10',
      },
    });
    let wrapped = null;
    try { await signer.signDigest(new Uint8Array(32).fill(4)); } catch (err) { wrapped = err; }
    assert.equal(wrapped && wrapped.kmsKind, 'denied');
    for (const name of DENIED) {
      const ctx = await openTick({
        patch(world) {
          world.store.bookRecord = () => { throw namedError(name); };
        },
      });
      try {
        await ctx.handle.tick();
        const lines = failureLines(ctx.logs);
        assert.equal(lines.length, 1, name);
        assert.equal(lines[0].msg, 'sealer close refused');
        assert.deepEqual(lines[0].fields, { code: 'sealer_unavailable', reason: 'kms_sign_denied' });
      } finally {
        await ctx.close();
      }
    }
    const ctx = await openTick({
      patch(world) { world.store.bookRecord = () => { throw wrapped; }; },
    });
    try {
      await ctx.handle.tick();
      assert.deepEqual(failureLines(ctx.logs)[0].fields, { code: 'sealer_unavailable', reason: 'kms_sign_denied' });
    } finally {
      await ctx.close();
    }
  });

  test('SR-2 kms_timeout: a client that never settles maps to kms_timeout before the guard timer', async () => {
    const client = {
      async send(command) {
        if (command?.name === 'GetPublicKey') return spkiOf(PUB);
        await new Promise(() => {});
        return null;
      },
    };
    const signer = await createCheckpointSigner({
      client: guardKmsClient(client, { address: ADDRESS }),
      env: {
        CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
        CHIT_CHECKPOINT_KMS_REGION: 'us-east-1',
        CHIT_CHECKPOINT_ADDRESS: ADDRESS,
        CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '10',
        CHIT_CHECKPOINT_KMS_TIMEOUT_MS: '1000',
      },
    });
    const started = Date.now();
    let timed = null;
    try { await signer.signDigest(new Uint8Array(32).fill(5)); } catch (err) { timed = err; }
    assert.ok(Date.now() - started < 3000);
    assert.equal(timed && timed.kmsKind, 'timeout');
    assert.equal(timed.code, 'checkpoint_sign_unavailable');
    const ctx = await openTick({
      env: { CHIT_SEALER_CLOSE_TIMEOUT_MS: '20000' },
      patch(world) { world.store.bookRecord = () => { throw timed; }; },
    });
    try {
      const began = Date.now();
      await ctx.handle.tick();
      assert.ok(Date.now() - began < 3000);
      assert.deepEqual(failureLines(ctx.logs)[0].fields, { code: 'sealer_unavailable', reason: 'kms_timeout' });
    } finally {
      await ctx.close();
    }
    const byName = await openTick({
      patch(world) { world.store.bookRecord = () => { throw namedError('TimeoutError'); }; },
    });
    try {
      await byName.handle.tick();
      assert.equal(failureLines(byName.logs)[0].fields.reason, 'kms_timeout');
    } finally {
      await byName.close();
    }
  });

  test('SR-3 sign_invalid: checkpoint_sign_invalid and checkpoint_address_mismatch map to sign_invalid', async () => {
    for (const code of ['checkpoint_sign_invalid', 'checkpoint_address_mismatch', 'y_parity_unmatched']) {
      const ctx = await openTick({
        patch(world) { world.store.bookRecord = () => { throw namedError('Error', code); }; },
      });
      try {
        await ctx.handle.tick();
        assert.deepEqual(failureLines(ctx.logs)[0].fields, { code: 'sealer_unavailable', reason: 'sign_invalid' });
      } finally {
        await ctx.close();
      }
    }
  });

  test('SR-4 store_throw: store codes and Node fs errors map to store_throw', async () => {
    const codes = ['store_unreadable', 'bad_book', 'intent_log_short', 'intent_log_torn', 'intent_log_refused'];
    for (const code of codes) {
      const ctx = await openTick({
        patch(world) { world.store.bookRecord = () => { throw namedError('Error', code); }; },
      });
      try {
        await ctx.handle.tick();
        assert.equal(failureLines(ctx.logs)[0].fields.reason, 'store_throw', code);
      } finally {
        await ctx.close();
      }
    }
    for (const code of ['EACCES', 'ENOSPC', 'EIO']) {
      const ctx = await openTick({
        patch(world) {
          world.store.bookRecord = () => { throw namedError('Error', code, { syscall: 'open' }); };
        },
      });
      try {
        await ctx.handle.tick();
        assert.equal(failureLines(ctx.logs)[0].fields.reason, 'store_throw', code);
      } finally {
        await ctx.close();
      }
    }
  });

  test('SR-5 close_timeout: the guard timer and a stale close map to close_timeout', async () => {
    let release = null;
    const ctx = await openTick({
      env: { CHIT_SEALER_CLOSE_TIMEOUT_MS: '200' },
      sign: () => new Promise((resolve) => { release = resolve; }),
    });
    try {
      const started = Date.now();
      const result = await ctx.handle.tick();
      assert.equal(result.reason, 'sealer_unavailable');
      assert.ok(Date.now() - started < 4000);
      assert.deepEqual(failureLines(ctx.logs)[0].fields, { code: 'sealer_unavailable', reason: 'close_timeout' });
      assert.equal(failureLines(ctx.logs).length, 1);
    } finally {
      if (release) release();
      await ctx.close();
    }
    const stale = await openTick({
      patch(world) {
        const orig = world.store.bookRecord.bind(world.store);
        world.store.bookRecord = (id) => {
          resetSealerGuardForTest();
          return orig(id);
        };
      },
    });
    try {
      await stale.handle.tick();
      const lines = failureLines(stale.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].fields.reason, 'close_timeout');
    } finally {
      await stale.close();
    }
  });

  test('SR-6 other: an unknown error, a non-Error throw, null and a string map to other', async () => {
    const throws = [
      () => { throw namedError('Error', 'not_a_known_code'); },
      () => { throw 'plain-string'; },
      () => { throw null; },
      () => { throw 1; },
    ];
    for (const boom of throws) {
      const ctx = await openTick({
        patch(world) { world.store.bookRecord = boom; },
      });
      try {
        await ctx.handle.tick();
        assert.deepEqual(failureLines(ctx.logs)[0].fields, { code: 'sealer_unavailable', reason: 'other' });
      } finally {
        await ctx.close();
      }
    }
  });

  test('SR-7 precedence: an error that matches two classes gets the first in order', async () => {
    const rows = [
      { err: namedError('TimeoutError', 'checkpoint_sign_invalid', { guardTimer: true, kmsKind: 'timeout' }), reason: 'close_timeout' },
      { err: namedError('AccessDeniedException', 'checkpoint_sign_invalid', { kmsKind: 'timeout' }), reason: 'kms_timeout' },
      { err: namedError('AccessDeniedException', 'checkpoint_sign_invalid', { kmsKind: 'denied' }), reason: 'kms_sign_denied' },
      { err: namedError('Error', 'checkpoint_sign_invalid', { syscall: 'open' }), reason: 'sign_invalid' },
      { err: namedError('AccessDeniedException', 'EACCES', { syscall: 'open' }), reason: 'kms_sign_denied' },
      { err: namedError('Error', 'store_unreadable', { syscall: 'open' }), reason: 'store_throw' },
    ];
    for (const row of rows) {
      const ctx = await openTick({
        patch(world) { world.store.bookRecord = () => { throw row.err; }; },
      });
      try {
        await ctx.handle.tick();
        assert.equal(failureLines(ctx.logs)[0].fields.reason, row.reason);
      } finally {
        await ctx.close();
      }
    }
  });

  test('SR-8 leak: injected sink and the default logger contain none of the fake secret material', async () => {
    const arn = fakeArn();
    const account = runtimeDigits(12);
    const keyId = ['key', runtimeDigits(8)].join('/');
    const err = namedError(arn, 'not_a_known_code');
    err.message = `${arn} ${account} ${keyId}`;
    err.stack = `${arn}\n${account}\n${keyId}`;
    err.cause = new Error(`${account} ${keyId}`);
    err.$metadata = { keyId, account, arn };
    const ctx = await openTick({
      patch(world) { world.store.bookRecord = () => { throw err; }; },
    });
    const spy = captureLogger();
    const quiet = await openTick({
      log: false,
      patch(world) { world.store.bookRecord = () => { throw err; }; },
    });
    try {
      await ctx.handle.tick();
      await quiet.handle.tick();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const blob = JSON.stringify(ctx.logs) + JSON.stringify(spy.lines);
      assert.equal(blob.includes(arn), false);
      assert.equal(blob.includes(account), false);
      assert.equal(blob.includes(keyId), false);
      assert.equal(blob.includes('checkpoint sign unavailable'), false);
      for (const row of failureLines(ctx.logs)) {
        assert.deepEqual(keysOf(row.fields), ['code', 'reason']);
        assert.equal(row.fields.reason, 'other');
      }
      const heal = spy.lines.filter((row) => row.msg === 'v13 heal');
      const rest = spy.lines.filter((row) => row.msg !== 'v13 heal');
      assert.equal(rest.length, 1);
      assert.deepEqual(keysOf(rest[0].fields), ['code', 'reason']);
      assert.equal(heal.length, 1);
      assert.equal(typeof heal[0].fields.booked, 'number');
      assert.equal(typeof heal[0].fields.skipped, 'number');
    } finally {
      spy.restore();
      await ctx.close();
      await quiet.close();
    }
  });

  test('SR-8b wallet/book leak: a refusal carrying a wallet and a book id logs only the enum', async () => {
    const wallet = `0x${'ab'.repeat(20)}`;
    const bookId = 'cd'.repeat(32);
    const refusal = { ok: false, reason: 'unknown_wallet', wallet, bookId, message: wallet };
    const ctx = await openTick({
      patch(world) { world.store.bookRecord = () => { throw refusal; }; },
    });
    const spy = captureLogger();
    const quiet = await openTick({
      log: false,
      patch(world) { world.store.bookRecord = () => { throw refusal; }; },
    });
    try {
      await ctx.handle.tick();
      await quiet.handle.tick();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const blob = JSON.stringify(ctx.logs) + JSON.stringify(spy.lines);
      assert.equal(blob.includes(wallet), false);
      assert.equal(blob.includes(bookId), false);
      assert.deepEqual(failureLines(ctx.logs)[0].fields, {
        code: 'sealer_unavailable',
        reason: 'close_refused',
        closeReason: 'unknown_wallet',
      });
      const failure = spy.lines.filter((row) => row.msg !== 'v13 heal');
      assert.equal(failure.length, 1);
      assert.deepEqual(keysOf(failure[0].fields), ['closeReason', 'code', 'reason']);
      assert.equal(spy.lines.filter((row) => row.msg === 'v13 heal').length, 1);
    } finally {
      spy.restore();
      await ctx.close();
      await quiet.close();
    }
    const live = await openTick({
      patch(world) {
        const row = world.store.books.get(world.book.id);
        row.wallets = new Set();
      },
    });
    try {
      await live.handle.tick();
      const blob = JSON.stringify(live.logs);
      assert.equal(blob.includes(PAYER), false);
      assert.equal(blob.includes(live.world.book.id), false);
      assert.equal(failureLines(live.logs)[0].fields.closeReason, 'unknown_wallet');
    } finally {
      await live.close();
    }
  });

  test('SR-9 enum is closed', async () => {
    const samples = [
      namedError('AccessDeniedException'),
      namedError('TimeoutError'),
      namedError('Error', 'checkpoint_sign_invalid'),
      namedError('Error', 'EIO', { syscall: 'read' }),
      { guardTimer: true },
      { ok: false, reason: 'unknown_book' },
      { ok: false, reason: 'not_listed' },
      'text',
      null,
    ];
    for (const sample of samples) {
      const fields = classifyCloseFailure(sample, new Set(['fee_ceiling', 'sealer_unavailable']));
      if (fields.code === 'sealer_unavailable') {
        assert.equal(SUB.includes(fields.reason), true);
        if (fields.reason === 'close_refused') assert.equal(CLOSE_NAMES.includes(fields.closeReason), true);
        else assert.equal(Object.prototype.hasOwnProperty.call(fields, 'closeReason'), false);
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(fields, 'reason'), false);
      }
    }
    const thrown = namedError('Error', 'unknown_wallet');
    const asThrow = classifyCloseFailure(thrown, new Set());
    assert.equal(asThrow.reason, 'other');
    assert.notEqual(asThrow.reason, 'close_refused');
  });

  test('SR-9b an unlisted returned reason is logged as other with no closeReason', async () => {
    let calls = 0;
    const ctx = await openTick({
      env: { CHIT_SEALER_STUCK_MS: '0' },
      sign: (tx, opts, real) => {
        calls += 1;
        if (calls > 1) {
          const err = new Error('forwarded');
          err.code = 'helper_forwarded';
          throw err;
        }
        return real(tx, opts);
      },
    });
    try {
      assert.equal((await ctx.handle.tick()).ok, true);
      ctx.logs.length = 0;
      await ctx.handle.tick();
      const lines = failureLines(ctx.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'v13 anchor tick');
      assert.deepEqual(lines[0].fields, { code: 'sealer_unavailable', reason: 'other' });
      assert.equal(Object.prototype.hasOwnProperty.call(lines[0].fields, 'closeReason'), false);
    } finally {
      await ctx.close();
    }
  });

  test('SR-10 one line per failed tick for each class', async () => {
    const cases = [
      { reason: 'kms_sign_denied', patch: (world) => { world.store.bookRecord = () => { throw namedError('AccessDeniedException'); }; } },
      { reason: 'kms_timeout', patch: (world) => { world.store.bookRecord = () => { throw namedError('TimeoutError'); }; } },
      { reason: 'sign_invalid', patch: (world) => { world.store.bookRecord = () => { throw namedError('Error', 'checkpoint_sign_invalid'); }; } },
      { reason: 'store_throw', patch: (world) => { world.store.bookRecord = () => { throw namedError('Error', 'EIO', { syscall: 'read' }); }; } },
      { reason: 'other', patch: (world) => { world.store.bookRecord = () => { throw namedError('Error', 'nope'); }; } },
      { reason: 'close_refused', patch: (world) => { world.store.books.delete(world.book.id); }, msg: 'v13 anchor tick' },
    ];
    for (const row of cases) {
      const ctx = await openTick({ patch: row.patch });
      try {
        await ctx.handle.tick();
        const lines = failureLines(ctx.logs);
        assert.equal(lines.length, 1, row.reason);
        assert.equal(lines[0].fields.reason, row.reason);
        if (row.msg) assert.equal(lines[0].msg, row.msg);
      } finally {
        await ctx.close();
      }
    }
    let release = null;
    const timed = await openTick({
      env: { CHIT_SEALER_CLOSE_TIMEOUT_MS: '200' },
      sign: () => new Promise((resolve) => { release = resolve; }),
    });
    try {
      await timed.handle.tick();
      const lines = failureLines(timed.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].fields.reason, 'close_timeout');
    } finally {
      if (release) release();
      await timed.close();
    }
  });

  test('SR-11 other codes unchanged: fee_ceiling, hour_not_finished and anchor_head_mismatch', async () => {
    const low = (10n ** 6n).toString();
    const ceiling = await openTick({ env: { CHIT_CHECKPOINT_MAX_FEE_PER_GAS: low } });
    ceiling.injected.signer.feeCeiling = low;
    try {
      const result = await ceiling.handle.tick();
      assert.equal(JSON.stringify(result), '{"ok":false,"reason":"fee_ceiling"}');
      const lines = failureLines(ceiling.logs).filter((row) => row.fields.code === 'fee_ceiling');
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'v13 anchor tick');
      assert.deepEqual(lines[0].fields, { code: 'fee_ceiling' });
    } finally {
      await ceiling.close();
    }
    const early = await openTick({ clock: () => 10 });
    try {
      const result = await early.handle.tick();
      assert.equal(JSON.stringify(result), '{"ok":true,"reason":"hour_not_finished"}');
      assert.equal(failureLines(early.logs).some((row) => row.fields.reason), false);
    } finally {
      await early.close();
    }
    const head = await openTick({ state: { latest: encodeLatestHead(9, 9) } });
    try {
      const again = await head.handle.tick();
      assert.equal(JSON.stringify(again), '{"ok":false,"reason":"anchor_head_mismatch"}');
      const lines = failureLines(head.logs).filter((row) => row.fields.code === 'anchor_head_mismatch');
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'v13 anchor tick');
      assert.deepEqual(lines[0].fields, { code: 'anchor_head_mismatch' });
    } finally {
      await head.close();
    }
  });

  test('SR-12 /health, anchor_stall and HTTP bodies are byte-identical', async () => {
    assert.equal(JSON.stringify(publicHealthBody({})), HEALTH_EMPTY);
    assert.equal(JSON.stringify(publicHealthBody({ anchorStall: 'anchor_nonce_conflict' })), HEALTH_CONFLICT);
    const ctx = await openTick({ state: { nonceLow: true, rejectLookups: true } });
    try {
      const result = await ctx.handle.tick();
      assert.equal(JSON.stringify(result), '{"ok":false,"reason":"anchor_nonce_conflict"}');
      assert.equal(anchorStallStatus(), 'anchor_nonce_conflict');
      assert.equal(JSON.stringify(publicHealthBody({ anchorStall: anchorStallStatus() })), HEALTH_CONFLICT);
      const blob = JSON.stringify(result) + JSON.stringify(publicHealthBody({ anchorStall: anchorStallStatus() }));
      for (const name of SUB) assert.equal(blob.includes(name), false, name);
    } finally {
      await ctx.close();
    }
  });

  test('SR-13 guard refusal through the scheduler callback keeps sealer close refused', async () => {
    const close = await openTick({
      patch(world) { world.store.bookRecord = () => { throw namedError('AccessDeniedException'); }; },
    });
    try {
      await close.handle.tick();
      const lines = failureLines(close.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'sealer close refused');
      assert.equal(lines[0].fields.reason, 'kms_sign_denied');
    } finally {
      await close.close();
    }
    const refused = await openTick({
      patch(world) {
        world.store.bookRecord = () => { throw { ok: false, reason: 'unknown_book', wallet: `0x${'ab'.repeat(20)}` }; };
      },
    });
    try {
      await refused.handle.tick();
      const line = failureLines(refused.logs)[0];
      assert.equal(line.msg, 'sealer close refused');
      assert.deepEqual(line.fields, { code: 'sealer_unavailable', reason: 'close_refused', closeReason: 'unknown_book' });
    } finally {
      await refused.close();
    }
    let seen = 0;
    const recover = await openTick({
      state: { failSend: true },
      patch(world) {
        const orig = world.store.hasCommitted.bind(world.store);
        world.store.hasCommitted = (record) => {
          seen += 1;
          if (seen > 1) throw namedError('ExpiredTokenException');
          return orig(record);
        };
      },
    });
    try {
      await recover.handle.tick();
      recover.state.failSend = false;
      recover.logs.length = 0;
      await recover.handle.tick();
      const lines = failureLines(recover.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'sealer close refused');
      assert.equal(lines[0].fields.reason, 'kms_sign_denied');
    } finally {
      await recover.close();
    }
    let releaseBump = null;
    let hang = false;
    const bump = await openTick({
      env: { CHIT_SEALER_STUCK_MS: '0', CHIT_SEALER_CLOSE_TIMEOUT_MS: '20000' },
      sign: (tx, opts, real) => {
        if (hang) return new Promise((resolve) => { releaseBump = resolve; });
        return real(tx, opts);
      },
    });
    try {
      assert.equal((await bump.handle.tick()).ok, true);
      hang = true;
      bump.env.CHIT_SEALER_CLOSE_TIMEOUT_MS = '200';
      bump.logs.length = 0;
      await bump.handle.tick();
      const lines = failureLines(bump.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'sealer close refused');
      assert.equal(lines[0].fields.reason, 'close_timeout');
    } finally {
      if (releaseBump) releaseBump();
      await bump.close();
    }
  });

  test('SR-14 never logged twice', async () => {
    const paths = [];
    const thrown = await openTick({
      patch(world) { world.store.bookRecord = () => { throw namedError('Error', 'checkpoint_sign_invalid'); }; },
    });
    paths.push(thrown);
    let release = null;
    const timer = await openTick({
      env: { CHIT_SEALER_CLOSE_TIMEOUT_MS: '200' },
      sign: () => new Promise((resolve) => { release = resolve; }),
    });
    paths.push(timer);
    const returned = await openTick({
      patch(world) { world.store.books.delete(world.book.id); },
    });
    paths.push(returned);
    try {
      await thrown.handle.tick();
      await timer.handle.tick();
      await returned.handle.tick();
      for (const ctx of paths) assert.equal(failureLines(ctx.logs).length, 1);
      assert.equal(thrown.logs.some((row) => row.msg === 'v13 anchor tick' && row.fields.reason === 'sign_invalid'), false);
    } finally {
      if (release) release();
      for (const ctx of paths) await ctx.close();
    }
    const recover = await openTick({ state: { failSend: true } });
    try {
      await recover.handle.tick();
      recover.logs.length = 0;
      await recover.handle.tick();
      const lines = failureLines(recover.logs);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].msg, 'v13 anchor tick');
      assert.deepEqual(lines[0].fields, { code: 'broadcast_failed' });
    } finally {
      await recover.close();
    }
    const spy = captureLogger();
    let clocks = 0;
    const before = await openTick({
      log: false,
      clock: () => {
        clocks += 1;
        if (clocks === 1) throw namedError('Error', 'not_a_known_code');
        return 3600;
      },
    });
    try {
      const result = await before.handle.tick();
      assert.equal(result.reason, 'sealer_unavailable');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const rest = spy.lines.filter((row) => row.msg !== 'v13 heal');
      assert.equal(rest.length, 1);
      assert.equal(rest[0].msg, 'v13 anchor tick');
      assert.equal(rest[0].fields.reason, 'other');
    } finally {
      spy.restore();
      await before.close();
    }
  });

  for (const name of CLOSE_NAMES) {
    test(`SR-9a-${name}`, async () => {
      const ctx = await openTick({
        patch(world) {
          world.store.bookRecord = () => { throw { ok: false, reason: name }; };
        },
      });
      try {
        await ctx.handle.tick();
        const lines = failureLines(ctx.logs);
        assert.equal(lines.length, 1, name);
        assert.deepEqual(lines[0].fields, {
          code: 'sealer_unavailable',
          reason: 'close_refused',
          closeReason: name,
        });
      } finally {
        await ctx.close();
      }
    });
  }

  test('SR-15 default sink parity: no callback keeps the msg, the fields and one line', async () => {
    const spy = captureLogger();
    try {
      const result = await withSealerGuard(() => {
        throw namedError('AccessDeniedException');
      }, { env: { CHIT_SEALER_CLOSE_TIMEOUT_MS: '5000' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(result.reason, 'sealer_unavailable');
      assert.equal(result[sealerGuardLogged], true);
      assert.equal(spy.lines.length, 1);
      assert.equal(spy.lines[0].msg, 'sealer close refused');
      assert.deepEqual(spy.lines[0].fields, { code: 'sealer_unavailable', reason: 'kms_sign_denied' });
    } finally {
      spy.restore();
      resetSealerGuardForTest();
    }
  });

  test('HG-7 an outside payer is not booked and the house row still closes', async () => {
    const ctx = await openTick();
    const saved = {
      CHIT_V13_ISSUANCE: process.env.CHIT_V13_ISSUANCE,
      CHIT_V13_MAINNET_SEALER: process.env.CHIT_V13_MAINNET_SEALER,
      CHIT_V13_STORE: process.env.CHIT_V13_STORE,
    };
    try {
      process.env.CHIT_V13_ISSUANCE = 'true';
      process.env.CHIT_V13_MAINNET_SEALER = 'true';
      process.env.CHIT_V13_STORE = 'true';
      setV13Runtime({
        store: ctx.world.store,
        caller: { bookId: ctx.world.book.id, token: ctx.world.book.token },
      });
      const outside = admitPaidHouseRoute(process.env, { chainId: 8453, payer: `0x${'44'.repeat(20)}` });
      assert.equal(outside, false);
      assert.equal(bookAdmits(ctx.world.store, ctx.world.book.id, `0x${'44'.repeat(20)}`).reason, 'unknown_wallet');
      const refused = bindBooks({ store: ctx.world.store, state: {} }, [{
        bookId: ctx.world.book.id,
        payment: { from: '44'.repeat(20), chainId: 8453 },
      }]);
      assert.equal(refused.reason, 'unknown_wallet');
      const closed = await ctx.handle.tick();
      assert.equal(closed.ok, true, closed.reason);
      assert.notEqual(closed.reason, 'unknown_wallet');
      assert.equal(ctx.state.sends.length, 1);
      const blob = JSON.stringify(ctx.logs);
      assert.equal(blob.includes('unknown_wallet'), false);
    } finally {
      for (const key of Object.keys(saved)) {
        if (saved[key] == null) delete process.env[key];
        else process.env[key] = saved[key];
      }
      await ctx.close();
    }
  });

  function stampTx(world) {
    const loaded = readIntakeLeaves(world.store.dir);
    const row = loaded.leaves && loaded.leaves[0];
    if (!row) return;
    updateLeaf(world.store.dir, row.paymentRef, (target) => { target.txHash = 'ee'.repeat(32); });
  }

  test('RT-8 a store of only retired rows takes the nothing-pending path', async () => {
    const legacy = async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null });
    const ctx = await openTick({ lookup: legacy, patch: stampTx });
    try {
      const row = readIntakeLeaves(ctx.world.store.dir).leaves[0];
      assert.ok(row, 'the retired row is still stored');
      assert.equal(row.state, 'retired');
      const signsBefore = ctx.injected.calls.filter((name) => name === 'Sign').length;
      const closed = await ctx.handle.tick();
      assert.equal(closed.ok, true, closed.reason);
      assert.notEqual(closed.reason, 'unknown_wallet');
      assert.notEqual(closed.reason, 'sealer_unavailable');
      assert.equal(ctx.state.sends.length, 0);
      assert.equal(ctx.injected.calls.filter((name) => name === 'Sign').length, signsBefore);
      const kept = readIntakeLeaves(ctx.world.store.dir).leaves[0];
      assert.ok(kept, 'the retired row is still stored');
      assert.equal(kept.receiptId, null);
      const sealed = sealCandidates([{
        state: 'retired',
        receiptId: null,
        line: Buffer.from(coreLine(4)).toString('hex'),
        bookId: ctx.world.book.id,
        paymentRef: 'ab'.repeat(80),
      }], { ok: true, F: 10n, blocks: new Map([['1', ['ab'.repeat(32)]]]) });
      assert.equal(sealed.length, 0);
    } finally {
      await ctx.close();
    }
  });

  test('RT-9 a retired row stays retired after the payer joins W_x', async () => {
    const legacy = async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null });
    const before = await openTick({ lookup: legacy, patch: stampTx });
    try {
      const row = readIntakeLeaves(before.world.store.dir).leaves[0];
      assert.ok(row, 'the retired row is still stored');
      assert.equal(row.state, 'retired');
      const closed = await before.handle.tick();
      assert.equal(closed.ok, true, closed.reason);
      assert.equal(before.state.sends.length, 0);
      const kept = readIntakeLeaves(before.world.store.dir).leaves[0];
      assert.ok(kept, 'the retired row is still stored');
      assert.equal(kept.state, 'retired');
    } finally {
      await before.close();
    }
    const after = await openTick({
      lookup: legacy,
      patch(world) {
        stampTx(world);
        world.store.bookRecord(world.book.id).wallets.delete(PAYER.toLowerCase());
      },
    });
    try {
      const row = readIntakeLeaves(after.world.store.dir).leaves[0];
      assert.ok(row, 'the retired row is still stored');
      assert.equal(row.state, 'retired');
      after.world.store.bookRecord(after.world.book.id).wallets.add(PAYER.toLowerCase());
      const closed = await after.handle.tick();
      assert.equal(closed.ok, true, closed.reason);
      assert.equal(after.state.sends.length, 0);
      const kept = readIntakeLeaves(after.world.store.dir).leaves[0];
      assert.ok(kept, 'the retired row is still stored');
      assert.equal(kept.state, 'retired');
      assert.equal(after.injected.calls.includes('Sign'), false);
    } finally {
      await after.close();
    }
  });

  test('RT-14 a tick refuses an unresolved intake row', async () => {
    const ctx = await openTick({ lookup: async () => { throw new Error('down'); } });
    try {
      const closed = await ctx.handle.tick();
      assert.equal(closed.ok, false);
      assert.equal(closed.reason, 'intake_track_unresolved');
      assert.equal(ctx.state.sends.length, 0);
      assert.equal(readIntakeLeaves(ctx.world.store.dir).leaves[0].state, 'pending_anchor');
    } finally {
      await ctx.close();
    }
  });

  test('RT-15 the retire pass runs at boot and before the tick reads leaves', async () => {
    retireTrace.length = 0;
    const legacy = async () => ({ task: { taskId: 'leg', issuerSignature: { jws: 'eyJ' } }, ledgerRow: null });
    const ctx = await openTick({ lookup: legacy, book: false });
    try {
      assert.equal(retireTrace[0], 'boot');
      assert.equal(retireTrace.includes('tick'), false);
      retireTrace.length = 0;
      await ctx.handle.tick();
      const tickAt = retireTrace.indexOf('tick');
      const leavesAt = retireTrace.indexOf('leaves');
      assert.ok(tickAt >= 0 && leavesAt > tickAt);
    } finally {
      await ctx.close();
    }
  });

  test('RT-10 retired rows do not move health, stall, or metrics', async () => {
    const ctx = await openTick({ book: false });
    try {
      const emptyStall = intakeStall(ctx.handle && ctx.world ? {
        dir: ctx.world.sealerDir,
        env: {},
        sealer: { clock: () => 20000, store: ctx.world.store, state: { commits: [] }, intentLog: { read() { return []; } } },
      } : null);
      const emptyHealth = publicHealthBody({ anchorStall: anchorStallStatus(), unanchoredLeaves: 0 });
      const intake = openIntake(ctx.world.store.dir);
      intake.leaves.push({
        paymentRef: 'ab'.repeat(80),
        pendingId: 'cd'.repeat(16),
        bookId: ctx.world.book.id,
        line: Buffer.from(coreLine(3)).toString('hex'),
        hourStart: 0,
        state: 'retired',
        retiredReason: 'legacy_track',
        retiredFrom: 'pending_anchor',
        receiptId: null,
        epoch: null,
      });
      intake.io.writeFileSync(intake.file, `${JSON.stringify({ v: 1, leaves: intake.leaves })}\n`);
      const retiredStall = intakeStall({
        dir: ctx.world.sealerDir,
        env: {},
        sealer: { clock: () => 20000, store: ctx.world.store, state: { commits: [] }, intentLog: { read() { return []; } } },
      });
      const retiredHealth = publicHealthBody({ anchorStall: anchorStallStatus(), unanchoredLeaves: 0 });
      assert.equal(emptyStall, '');
      assert.equal(retiredStall, '');
      assert.equal(JSON.stringify(emptyHealth), JSON.stringify(retiredHealth));
    } finally {
      await ctx.close();
    }
  });

  test('W1 a missing lookup refuses the tick and does not report zero', async () => {
    const ctx = await openTick({ lookup: null });
    try {
      const closed = await ctx.handle.tick();
      assert.equal(closed.ok, false);
      assert.equal(closed.reason, 'intake_track_unresolved');
      assert.equal(ctx.state.sends.length, 0);
      const line = ctx.logs.find((row) => row.msg === 'v13 retire pass');
      assert.ok(line);
      assert.equal(line.fields.unresolved > 0, true);
      assert.equal(anchorStallStatus(), 'intake_track_unresolved');
    } finally {
      await ctx.close();
    }
  });

  test('W3 a payment with no legacy row is unresolved and the stall counts it', async () => {
    const ctx = await openTick({
      lookup: async () => ({ task: null, ledgerRow: null }),
      patch: stampTx,
    });
    try {
      const closed = await ctx.handle.tick();
      assert.equal(closed.reason, 'intake_track_unresolved');
      assert.equal(readIntakeLeaves(ctx.world.store.dir).leaves[0].state, 'pending_anchor');
      assert.equal(ctx.state.sends.length, 0);
      assert.equal(anchorStallStatus(), 'intake_track_unresolved');
    } finally {
      await ctx.close();
    }
  });

  test('W2 the app lookup retires a bare tx hash with no injected lookup', async () => {
    const { createApp } = await import('../src/server.js');
    const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
    try { getAIListener(); } catch { await initAIListener(); }
    await createApp();
    const bare = 'cd'.repeat(32);
    getAIListener().activeTasks.set('task-bare-wire', {
      taskId: 'task-bare-wire',
      intent: { paymentRef: `base:0x${bare}`, paymentRail: 'usdc' },
      issuerSignature: { jws: 'eyJhbGciOiJFUzI1NiJ9.e30.sig' },
      meta: { source: 'openai-gateway' },
    });
    const ctx = await openTick({
      lookup: 'module',
      patch(world) {
        const loaded = readIntakeLeaves(world.store.dir);
        updateLeaf(world.store.dir, loaded.leaves[0].paymentRef, (row) => { row.txHash = bare; });
      },
    });
    try {
      const row = readIntakeLeaves(ctx.world.store.dir).leaves[0];
      assert.equal(row.state, 'retired');
      assert.equal(row.retiredReason, 'legacy_receipt_exists');
    } finally {
      await ctx.close();
      try { getAIListener().activeTasks.destroy(); } catch { /* listener was not started */ }
    }
  });

  test('W4 a v13 task is not signed by the public receipt readers', async () => {
    const { createApp } = await import('../src/server.js');
    const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
    const { buildReceipt } = await import('../src/receipt.js');
    const { registerPaidV1Shell } = await import('../src/openai-gateway.js');
    try { getAIListener(); } catch { await initAIListener(); }
    const app = await createApp();
    const registered = await registerPaidV1Shell({
      taskId: 'task-v13-readers',
      receiptTrack: 'v13',
      payment: { amount: '1', ref: `base:0x${'ab'.repeat(32)}`, payer: PAYER },
      model: 'example/model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const task = registered.task;
    delete task.issuerSignature;
    delete task.issuer_signature;
    getAIListener().activeTasks.set(task.taskId, task);
    const server = await new Promise((resolve) => {
      const httpServer = app.listen(0, '127.0.0.1', () => {
        resolve({
          base: `http://127.0.0.1:${httpServer.address().port}`,
          close: () => new Promise((done) => httpServer.close(done)),
        });
      });
    });
    try {
      const reads = await Promise.all([
        fetch(`${server.base}/receipt/${task.taskId}/og.png`),
        fetch(`${server.base}/receipt/${task.taskId}/preimage`),
        fetch(`${server.base}/erc8004/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ task_id: task.taskId, request_hash: 'ab'.repeat(32), agent_id: 1 }),
        }),
      ]);
      const bodies = await Promise.all(reads.map((res) => res.text()));
      let built = null;
      let readerError = null;
      try {
        built = await buildReceipt(task, {
          persistSignature: true,
          signingSecret: 'reader-secret',
          baseUrl: server.base,
          readOnly: true,
        });
      } catch (err) {
        readerError = err;
      }
      const signed = (text) => String(text).includes('eyJ');
      assert.equal(readerError, null);
      assert.equal(built && built.issuer_signature, null);
      assert.equal(signed(JSON.stringify(built)), false);
      for (const body of bodies) assert.equal(signed(body), false);
      assert.equal(task.issuerSignature, undefined);
      assert.equal(task.issuer_signature, undefined);
    } finally {
      await server.close();
    }
  });

  test('W5 a mixed-case base58 signature resolves through by-tx', async () => {
    const { createApp } = await import('../src/server.js');
    const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
    const { lateIssueLedger } = await import('../src/usage-settled.js');
    try { getAIListener(); } catch { await initAIListener(); }
    const app = await createApp();
    const sig = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnb';
    const other = '4tNXr7LMuYaILDjW7wmQjDzRy8BpXoJ9HtCfVgSeUaKm';
    getAIListener().activeTasks.set('task-sol-saved', {
      taskId: 'task-sol-saved',
      status: 'completed',
      intent: { paymentRef: `solana:${sig}`, paymentRail: 'solana' },
      meta: { source: 'openai-gateway' },
    });
    const recorded = await lateIssueLedger().append({
      task_id: 'task-sol-ledger',
      payment: { rail: 'solana', collected: true, ref: other, amount: '1' },
    }, { agentId: 1 });
    assert.equal(recorded.ok === true || recorded.code === 'duplicate_ref', true, recorded.reason);
    const server = await new Promise((resolve) => {
      const httpServer = app.listen(0, '127.0.0.1', () => {
        resolve({
          base: `http://127.0.0.1:${httpServer.address().port}`,
          close: () => new Promise((done) => httpServer.close(done)),
        });
      });
    });
    try {
      const saved = await fetch(`${server.base}/receipt/by-tx?tx=${encodeURIComponent(sig)}`, { redirect: 'manual' });
      const booked = await fetch(`${server.base}/receipt/by-tx?tx=${encodeURIComponent(other)}`, { redirect: 'manual' });
      assert.equal(saved.status, 302);
      assert.equal(saved.headers.get('location').endsWith('/receipt/task-sol-saved'), true);
      assert.equal(booked.status, 302);
      assert.equal(booked.headers.get('location').endsWith('/receipt/task-sol-ledger'), true);
    } finally {
      await server.close();
    }
  });

  test('S5 an unresolved row at boot still runs recovery', async () => {
    const { anchorSchedulerTimerForTest } = await import('../src/v13-anchor-scheduler.js');
    const world = freshWorld();
    bookPending(world, 7);
    const injected = await injectedSigner();
    const state = chainState();
    state.failSend = true;
    const pair = await rpcPair(state);
    let missing = false;
    const lookup = async () => (missing
      ? { task: null, ledgerRow: null }
      : { task: { meta: { receiptTrack: 'v13' } }, ledgerRow: { receipt_track: 'v13' } });
    const start = () => startV13AnchorScheduler({
      env: schedulerEnv(world.sealerDir),
      clock: () => world.clock.now,
      runtime: { store: world.store, client: injected.client },
      deps: {
        testInjection: true,
        signer: injected.signer,
        fetch: pair.fetchImpl,
        timeoutMs: 1000,
        legacyLookup: lookup,
      },
    });
    try {
      const first = await start();
      const failed = await first.tick();
      assert.equal(failed.reason, 'broadcast_failed');
      await first.stop();
      missing = true;
      const second = await start();
      assert.equal(second.started, true);
      assert.ok(anchorSchedulerTimerForTest());
      state.failSend = false;
      const recovered = await second.tick();
      assert.notEqual(recovered.reason, 'intake_track_unresolved');
      assert.equal(state.sends.length, 1);
      await second.stop();
    } finally {
      await pair.close();
      rmSync(world.root, { recursive: true, force: true });
      stopV13AnchorScheduler();
    }
  });
});
