/**
 * Unknown carried-slot encoding on the v13 path.
 * A book or wallet history, including a cap row, is not on a v13 receipt, so
 * this file does not feed one to slotValue. The fixture is an unknown payTo
 * encoding. Bytes that are not an L3 shape would also exit 2, and that is
 * not a production receipt.
 */
import { createServer } from 'node:http';
import { setDefaultResultOrder } from 'node:dns';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReceiptInput } from '../dist/check-input.js';
import { jwkThumbprint } from '../dist/jws.js';
import { TEST_SNAPSHOT } from '../dist/internal/test-seam.js';
import {
  ANCHORED_TOPIC0,
  PRE_HARDENING_RUNTIME_HASHES,
  topicUint,
} from '../dist/v13/core/decide.js';
import {
  DOMAIN_NAME,
  DOMAIN_VERSION,
  keySlotKey,
  parsePayToSlot,
  parseSlotValue,
} from '../dist/v13/key-record.js';

setDefaultResultOrder('ipv4first');

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'unknown-payto-slot.json');
const CLI = join(HERE, '../dist/cli.js');
const CORE = new URL('../../cs2-core/', import.meta.url);
const { leafHash } = await import(new URL('merkle/index.js', CORE));
const { commitments, slotKey, canonicalPaymentId, LAYOUT, encodeLine } = await import(new URL('line/index.mjs', CORE));
const { sha256 } = await import(new URL('sha256.js', CORE));
const { P256, SECP256K1 } = await import(new URL('ecdsa/curves.js', CORE));
const { signRawDigest, publicPoint } = await import(new URL('ecdsa/sign.js', CORE));
const { ethereumAddress } = await import(new URL('ecdsa/address.js', CORE));
const { hashChit } = await import(new URL('../../chit-seller/eip712.mjs', import.meta.url));
const { createTree, putLeaf, prove, rootBytes } = await import(new URL('../vendor/cs2-core/smt/tree.mjs', import.meta.url));
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');

const HOUR = 1_699_999_200;
const CONTRACT = `0x${'11'.repeat(20)}`;
const CHECKPOINT = `0x${'22'.repeat(20)}`;
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const PRE_HASH = PRE_HARDENING_RUNTIME_HASHES[0];
const CODE = readFileSync(new URL('./fixtures/pre-hardening-runtime.hex', import.meta.url), 'utf8').trim();
const CHAIN = '0x14a34';
const HEADS_FOR = '0x828a1095';
const FIN = 110;
const PAY_SCALAR = 7n;
const HARNESS_JS = join(tmpdir(), 'chit402-slot-harness.cjs');

writeFileSync(HARNESS_JS, `'use strict';
require('dns').setDefaultResultOrder('ipv4first');
const Module = require('module');
const fs = require('fs');
const path = require('path');
const orig = Module.prototype.require;
let wrapped = false;
Module.prototype.require = function (id) {
  const exp = orig.apply(this, arguments);
  if (!wrapped && exp && typeof exp.checkReceiptInput === 'function' && typeof id === 'string' && id.indexOf('check-input') !== -1) {
    wrapped = true;
    const resolved = Module._resolveFilename(id, this);
    const seam = orig.call(this, path.join(path.dirname(resolved), 'internal', 'test-seam.js'));
    const real = exp.checkReceiptInput;
    exp.checkReceiptInput = async function (raw, options) {
      if (process.env.CHIT402_SLOT_HARNESS !== '1') return real(raw, options || {});
      const extra = JSON.parse(fs.readFileSync(process.env.CHIT402_HARNESS_FILE, 'utf8'));
      const next = Object.assign({}, options, { rpcUrls: extra.rpcUrls, trustedKids: extra.trustedKids });
      next[seam.TEST_SNAPSHOT] = { issuerHistory: { document: extra.snapshot, bytes: extra.snapshotBytes } };
      return real(raw, next);
    };
  }
  return exp;
};
`);

function loadFixture() {
  const parsed = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.equal(typeof parsed.body, 'string');
  assert.equal(typeof parsed.payTo, 'string');
  assert.equal(typeof parsed.wallet, 'string');
  assert.equal(typeof parsed.book, 'string');
  return parsed;
}

function hexOf(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function u16(value) {
  return Buffer.from([(value >> 8) & 0xff, value & 0xff]);
}

function expiryBytes(expiry) {
  const body = Buffer.alloc(8);
  let exp = expiry;
  for (let i = 7; i >= 0; i -= 1) {
    body[i] = Number(exp & 0xffn);
    exp >>= 8n;
  }
  return body;
}

function makeKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const jwk = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, alg: 'ES256', use: 'sig' };
  const kid = jwkThumbprint(jwk);
  jwk.kid = kid;
  return { privateKey, publicJwk: jwk, kid };
}

function historyEntry(key, prev, extra = {}) {
  const body = {
    kid: key.kid,
    jwk: key.publicJwk,
    alg: 'ES256',
    not_before: '2020-01-01T00:00:00.000Z',
    not_after: null,
    status: 'active',
    revoked_at: null,
    reason: null,
    custody: 'test custody',
    prev_hash: prev,
    ...extra,
  };
  return { ...body, entry_hash: issuerHistoryEntryHash(body) };
}

function signDoc(key, entries, payloadExtra = {}) {
  const head = entries[entries.length - 1].entry_hash;
  const claims = {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    entry_count: entries.length,
    head_hash: head,
    version: entries.length,
    seq: entries.length,
    narrowing: [],
    ...payloadExtra,
  };
  const header = { alg: 'ES256', typ: 'chit402-issuer-history+jwt', kid: key.kid };
  const input = `${b64(header)}.${b64(claims)}`;
  const signature = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    version: entries.length,
    seq: entries.length,
    narrowing: [],
    entries,
    head_hash: head,
    issuer_signature: {
      alg: 'ES256',
      typ: 'chit402-issuer-history+jwt',
      payload_version: 1,
      jws: `${input}.${signature.toString('base64url')}`,
      kid: key.kid,
      issuer_jwk: key.publicJwk,
    },
  };
}

function pinOf() {
  return {
    chainId: 84532,
    address: CONTRACT,
    codeHash: PRE_HASH,
    predecessor: `0x${'00'.repeat(20)}`,
    checkpoint: CHECKPOINT,
    genesisHourStart: HOUR,
    retireHourStart: null,
  };
}

function bundleFor(key) {
  return signDoc(key, [historyEntry(key, null)], { contracts: [pinOf()], narrowing: [] });
}

function extOf(key, doc) {
  return signDoc(key, [
    ...doc.entries,
    historyEntry(key, doc.head_hash, { not_after: '2026-01-01T00:00:00.000Z' }),
  ], { narrowing: [] });
}

const SAMPLE_CONTENT = {
  uuid: '66'.repeat(16),
  sellerIdHash: '77'.repeat(32),
  sellerKeyId: '88'.repeat(32),
  requestMethod: 2,
  uriDigest: '99'.repeat(32),
  uriPrefix: 'https://example.test/v1',
  contentDigest: 'aa'.repeat(32),
  responseDigest: 'bb'.repeat(32),
  saltC: 'cc'.repeat(32),
};

function paymentParts(over = {}) {
  return {
    chainId: 84532,
    blockHash: 'ab'.repeat(32),
    blockNumber: 100,
    blockTime: 1_700_000_000,
    txIndex: 0,
    localLogIndex: 1,
    txHash: 'cd'.repeat(32),
    token: USDC.slice(2),
    from: '33'.repeat(20),
    to: '11'.repeat(20),
    value: '1000000',
    method: 1,
    authorizer: '3a'.repeat(20),
    nonce: '44'.repeat(32),
    saltP: '55'.repeat(32),
    ...over,
  };
}

function makeLine(payment) {
  const encoded = encodeLine({
    payment,
    content: SAMPLE_CONTENT,
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  if (!encoded.ok) throw new Error(encoded.reason);
  return encoded.line;
}

function signLow(digest, scalar, curve) {
  for (let k = 3n; k < 80n; k += 2n) {
    try { return signRawDigest(digest, scalar, k, curve); } catch { /* next nonce */ }
  }
  return null;
}

function compressedP256(scalar) {
  const pub = publicPoint(scalar, P256);
  const y = pub.subarray(33);
  return { uncompressed: pub, compressed: Buffer.concat([Buffer.from([y[31] & 1 ? 3 : 2]), pub.subarray(1, 33)]) };
}

function registrationValue(compressed, paySig, pop, expiry = 4_000_000_000n) {
  return Buffer.concat([
    Buffer.from(compressed),
    expiryBytes(expiry),
    u16(65),
    Buffer.from(paySig),
    u16(64),
    Buffer.from(pop),
  ]);
}

function treeOf(leaves) {
  let tree = createTree();
  for (const leaf of leaves) {
    const key = leaf.key instanceof Uint8Array ? leaf.key : new Uint8Array(leaf.key);
    const value = leaf.value instanceof Uint8Array ? leaf.value : new Uint8Array(leaf.value);
    const put = putLeaf(tree, key, value);
    if (!put.ok) throw new Error(put.reason);
    tree = put.tree;
  }
  return {
    root: rootBytes(tree),
    proof(key) {
      const raw = key instanceof Uint8Array ? key : new Uint8Array(key);
      const proved = prove(tree, raw);
      if (!proved.ok) throw new Error(proved.reason);
      return proved.proof;
    },
  };
}

function paymentLeaf(line, payment) {
  const id = canonicalPaymentId(payment);
  if (!id.ok) throw new Error(id.reason);
  const key = slotKey({ kind: 0x07, chainId: payment.chainId, id: id.bytes });
  if (!key.ok) throw new Error(key.reason);
  const salted = createHash('sha256').update('v13-fixture-book').digest();
  const leaf = leafHash(line).hash;
  const value = createHash('sha256');
  value.update(Buffer.from('cs2-pay-slot'));
  value.update(salted);
  value.update(leaf);
  return { key: key.bytes, value: new Uint8Array(value.digest()), salted: new Uint8Array(salted) };
}

function signedLine() {
  const expiry = 4_000_000_000n;
  const payPoint = publicPoint(PAY_SCALAR, SECP256K1);
  const payTo = ethereumAddress(payPoint).slice(2);
  const payment = paymentParts({ to: payTo });
  const payKey = slotKey({ kind: 1, chainId: 84532, id: payment.to });
  let built = null;
  for (let attempt = 0; attempt < 24 && !built; attempt += 1) {
    const keyScalar = 11n + BigInt(attempt) * 2n;
    if (keyScalar === PAY_SCALAR) continue;
    const sellerKey = compressedP256(keyScalar);
    const draft = makeLine(payment);
    const openedDraft = commitments(draft);
    if (!openedDraft.ok) continue;
    const sigma = signLow(openedDraft.sigmaDigest, keyScalar, P256);
    if (!sigma) continue;
    const signedBytes = makeLine(payment);
    const opened = commitments(signedBytes);
    const line = Buffer.from(signedBytes);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    if (!opened.ok) continue;
    const control = hashChit('PayToControl', {
      payTo,
      keyAlg: 1,
      key: sellerKey.compressed,
      expiry,
    }, 84532n, CONTRACT.slice(2));
    if (!control.ok) continue;
    const paySig = signLow(control.bytes, PAY_SCALAR, SECP256K1);
    const pop = signLow(sha256(control.bytes), keyScalar, P256);
    if (!paySig || !pop) continue;
    const payBytes = Buffer.concat([Buffer.from(paySig.raw), Buffer.from([paySig.yParity])]);
    const slotValue = registrationValue(sellerKey.compressed, payBytes, pop.raw, expiry);
    const hash = sha256(Buffer.concat([Buffer.from([1]), sellerKey.compressed]));
    const keySlot = keySlotKey(84532, hash, sha256);
    if (!payKey.ok || !keySlot) continue;
    const leaves = [{ key: payKey.bytes, value: slotValue }];
    const paySlot = paymentLeaf(line, payment);
    leaves.push({ key: paySlot.key, value: paySlot.value });
    const tree = treeOf(leaves);
    const prior = treeOf([]);
    built = {
      line,
      leaf: hexOf(leafHash(line).hash),
      stateRoot: hexOf(tree.root),
      priorStateRoot: hexOf(prior.root),
      slotKey: hexOf(payKey.bytes),
      slotValue: hexOf(slotValue),
      slotProof: hexOf(tree.proof(payKey.bytes)),
      keySlotProof: hexOf(tree.proof(keySlot)),
      priorSlotProof: hexOf(prior.proof(payKey.bytes)),
      priorKeyProof: hexOf(prior.proof(keySlot)),
      paymentProof: hexOf(tree.proof(paySlot.key)),
      saltedBook: Buffer.from(paySlot.salted).toString('hex'),
      paySlotKey: hexOf(paySlot.key),
      paySlotValue: hexOf(paySlot.value),
      admissionBlock: 80,
      signedDomain: {
        name: DOMAIN_NAME,
        version: DOMAIN_VERSION,
        chainId: 84532,
        verifyingContract: CONTRACT,
      },
      prior: {
        epoch: 0,
        hour: HOUR,
        size: 0,
        root: '00'.repeat(32),
        stateRoot: hexOf(prior.root),
        kind: 1,
        block: 50,
        tx: `0x${'dd'.repeat(32)}`,
      },
      payment,
      sellerKey: sellerKey.compressed,
    };
  }
  if (!built) throw new Error('seller key');
  return built;
}

function withSlot(built, slotValue, extraLeaves = []) {
  const pay = slotKey({ kind: 1, chainId: 84532, id: built.payment.to });
  if (!pay.ok) throw new Error(pay.reason);
  const paySlotKey = Buffer.from(built.paySlotKey, 'hex');
  const leaves = [
    { key: pay.bytes, value: slotValue },
    { key: paySlotKey, value: Buffer.from(built.paySlotValue, 'hex') },
    ...extraLeaves,
  ];
  const tree = treeOf(leaves);
  const keyProof = extraLeaves.length === 1 ? hexOf(tree.proof(extraLeaves[0].key)) : built.keySlotProof;
  return {
    ...built,
    slotValue: hexOf(slotValue),
    stateRoot: hexOf(tree.root),
    slotProof: hexOf(tree.proof(pay.bytes)),
    paymentProof: hexOf(tree.proof(paySlotKey)),
    keySlotProof: keyProof,
  };
}

function issuerPayToValue(payToHex) {
  // placePayTo in services/chit-sealer/close.js:
  // sha256(utf8("cs2-payto-slot") || payment.to).
  return createHash('sha256').update(Buffer.from('cs2-payto-slot')).update(Buffer.from(payToHex, 'hex')).digest();
}

function sellerKeySlot(built) {
  const slot = Buffer.from(built.slotValue, 'hex');
  const digest = sha256(Buffer.concat([Buffer.from([1]), slot.subarray(0, 33)]));
  const key = keySlotKey(84532, digest, sha256);
  if (!key) throw new Error('key slot');
  return key;
}

function longSlot(key) {
  return Buffer.concat([
    Buffer.from(key),
    Buffer.from([1]),
    expiryBytes(4_000_000_000n),
    Buffer.alloc(32, 4),
    Buffer.from([0]),
  ]);
}

function v13Receipt(built, fields = {}) {
  return {
    v: 13,
    schema: 'chit402.cs2.receipt.v1',
    line: hexOf(built.line),
    index: 0,
    epoch: 1,
    contract: CONTRACT,
    proof: [],
    slotKey: built.slotKey,
    slotValue: built.slotValue,
    slotProof: built.slotProof,
    keySlotProof: built.keySlotProof,
    admissionBlock: built.admissionBlock,
    priorSlotProof: built.priorSlotProof,
    priorKeyProof: built.priorKeyProof,
    signedDomain: built.signedDomain,
    paymentProof: built.paymentProof,
    saltedBook: built.saltedBook,
    ...fields,
  };
}

function encodeHead(h) {
  const root = String(h.root || '00'.repeat(32)).replace(/^0x/, '').padStart(64, '0');
  const state = String(h.state || '00'.repeat(32)).replace(/^0x/, '').padStart(64, '0');
  return word(h.hour || 0) + word(h.size || 0) + word(h.version ?? 1) + word(h.block || 0) + word(h.time ?? ((h.hour || 0) + 3600)) + root + state;
}

function zeroHeadWords() {
  return encodeHead({ hour: 0, size: 0, version: 0, block: 0, time: 0, root: '00'.repeat(32), state: '00'.repeat(32) });
}

function anchoredLog(built) {
  return {
    address: CONTRACT,
    topics: [ANCHORED_TOPIC0, topicUint(1n), topicUint(BigInt(HOUR))],
    data: `0x${word(1)}${built.leaf}${built.stateRoot}${word(0)}`,
    blockNumber: '0x69',
    blockHash: `0x${'ef'.repeat(32)}`,
    transactionHash: `0x${'ee'.repeat(32)}`,
    logIndex: '0x0',
    prior: built.prior,
  };
}

function headsReturn(scene, epoch) {
  const fin = FIN;
  const map = new Map();
  for (const log of scene.logs) {
    const ep = Number(BigInt(log.topics[1]));
    const hour = Number(BigInt(log.topics[2]));
    const data = log.data.slice(2);
    map.set(ep, {
      hour,
      size: BigInt(`0x${data.slice(0, 64)}`),
      version: 1,
      block: Number(BigInt(log.blockNumber)),
      time: hour + 3600,
      root: data.slice(64, 128),
      state: data.slice(128, 192),
    });
    if (log.prior) {
      map.set(log.prior.epoch, {
        hour: log.prior.hour,
        size: log.prior.size,
        version: 1,
        block: log.prior.block,
        time: (log.prior.hour || 0) + 3600,
        root: log.prior.root,
        state: log.prior.stateRoot,
      });
    }
  }
  const current = map.get(epoch);
  const prior = epoch > 0 ? map.get(epoch - 1) : null;
  const seen = (head) => head && head.block <= fin;
  return `0x${seen(current) ? encodeHead(current) : zeroHeadWords()}${seen(prior) ? encodeHead(prior) : zeroHeadWords()}${word(epoch)}`;
}

function listen(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = handler(body.method, body.params);
      res.setHeader('content-type', 'application/json');
      if (result && result.error) {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: result.error } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: result ?? null }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '0.0.0.0', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function chain(built) {
  const payHash = `0x${built.payment.blockHash}`;
  const txHash = `0x${built.payment.txHash}`;
  const header = `0x${'ab'.repeat(32)}`;
  const scene = { logs: [anchoredLog(built)], payment: built.payment };
  return (method, params) => {
    if (method === 'eth_chainId') return CHAIN;
    if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
      return { number: `0x${FIN.toString(16)}`, hash: header };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === `0x${FIN.toString(16)}`) {
      return { number: params[0], hash: header };
    }
    if (method === 'eth_getCode') return CODE;
    if (method === 'eth_call' && typeof params[0]?.data === 'string' && params[0].data.startsWith(HEADS_FOR)) {
      return headsReturn(scene, Number(BigInt(`0x${params[0].data.slice(10)}`)));
    }
    if (method === 'eth_call') return { error: 'execution reverted' };
    if (method === 'eth_getBlockByHash' && String(params[0]).toLowerCase() === payHash) {
      return { number: '0x64', timestamp: '0x6553f100', hash: payHash, transactions: [txHash] };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === '0x64') {
      return { number: '0x64', hash: payHash };
    }
    if (method === 'eth_getTransactionReceipt' && String(params[0]).toLowerCase() === txHash) {
      return {
        blockHash: payHash,
        logs: [
          {
            logIndex: '0x0',
            address: USDC,
            topics: [
              '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5',
              `0x${'0'.repeat(24)}${built.payment.authorizer}`,
              `0x${built.payment.nonce}`,
            ],
            data: '0x',
          },
          {
            logIndex: '0x1',
            address: USDC,
            topics: [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              `0x${'0'.repeat(24)}${built.payment.from}`,
              `0x${'0'.repeat(24)}${built.payment.to}`,
            ],
            data: `0x${word(built.payment.value)}`,
          },
        ],
      };
    }
    if (method === 'eth_getTransactionByHash') return { to: USDC, input: '0x' };
    return null;
  };
}

function rpcPair(url) {
  return [url, url.replaceAll('127.0.0.1', '127.0.0.2')];
}

function optionsFor(key, doc, url, file) {
  return {
    publicInput: true,
    trustedKids: [key.kid],
    rpcUrls: rpcPair(url),
    issuerHistoryBytes: file ?? null,
    [TEST_SNAPSHOT]: { issuerHistory: { document: doc, bytes: JSON.stringify(doc) } },
  };
}

function runCli(receipt, key, doc, url, extDoc) {
  const dir = mkdtempSync(join(tmpdir(), 'slot-guard-'));
  const receiptPath = join(dir, 'receipt.json');
  writeFileSync(receiptPath, JSON.stringify(receipt));
  const harnessFile = join(dir, 'harness.json');
  writeFileSync(harnessFile, JSON.stringify({
    rpcUrls: rpcPair(url),
    trustedKids: [key.kid],
    snapshot: doc,
    snapshotBytes: JSON.stringify(doc),
  }));
  const args = ['--require', HARNESS_JS, CLI, receiptPath, '--json'];
  if (extDoc) {
    const extPath = join(dir, 'extension.json');
    writeFileSync(extPath, JSON.stringify(extDoc));
    args.push('--issuer-history', extPath);
  }
  // spawnSync would freeze this process, and the loopback RPC lives on it.
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        CHIT402_SLOT_HARNESS: '1',
        CHIT402_HARNESS_FILE: harnessFile,
        CHIT402_HERMETIC: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), 20000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ error, stdout, stderr, status: null });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, status });
    });
  });
}

function readCli(proc) {
  assert.equal(proc.error, undefined, proc.error && proc.error.message);
  const verdict = JSON.parse(proc.stdout);
  assert.equal(proc.status, verdict.exit_code, proc.stderr || proc.stdout);
  return { verdict, text: `${proc.stdout}\n${proc.stderr || ''}` };
}

function assertNoLeak(text, fixture) {
  assert.equal(text.includes(fixture.body), false);
  assert.equal(text.includes(fixture.payTo), false);
  assert.equal(text.includes(fixture.wallet), false);
  assert.equal(text.includes(fixture.book), false);
}

function assertNewer(verdict) {
  assert.equal(verdict.exit_code, 2, verdict.reason);
  assert.notEqual(verdict.exit_code, 0);
  assert.notEqual(verdict.exit_code, 1);
  assert.equal(verdict.reason, 'newer_rules');
  assert.equal(verdict.message, 'needs a newer verifier');
  assert.equal(/\d/.test(verdict.message), false);
  assert.equal(verdict.result, 'could_not_check');
}

async function runCase(built, fields = {}, { cli = false, cliTwice = false, extension = false } = {}) {
  const key = makeKey();
  const doc = bundleFor(key);
  const extDoc = extension ? extOf(key, doc) : null;
  const receipt = v13Receipt(built, fields);
  const server = await listen(chain(built));
  try {
    const lib = await checkReceiptInput(
      JSON.stringify(receipt),
      optionsFor(key, doc, server.url, extDoc ? JSON.stringify(extDoc) : null),
    );
    let first = null;
    let second = null;
    if (cli) {
      first = readCli(await runCli(receipt, key, doc, server.url, extDoc));
      if (cliTwice) second = readCli(await runCli(receipt, key, doc, server.url, extDoc));
    }
    return { verdict: lib.verdict, cli: first, cli2: second, receipt };
  } finally {
    await server.close();
  }
}

const fixture = loadFixture();
const base = signedLine();
const unknownBody = Buffer.from(fixture.body, 'hex');
const unknownBuilt = withSlot(base, unknownBody);
const bare = Buffer.from(base.slotValue, 'hex').subarray(0, 33);
const bareBuilt = withSlot(base, bare);
const registered = longSlot(bare);
const registeredBuilt = withSlot(base, registered);

test('unknown payTo slot encoding that still proves inclusion exits 2 with --json reason newer_rules', async () => {
  assert.equal(unknownBuilt.slotValue, fixture.body);
  assert.equal(parsePayToSlot(unknownBody).ok, false);
  assert.equal(parseSlotValue(unknownBody).ok, false);
  const seen = await runCase(unknownBuilt, {}, { cli: true });
  assertNewer(seen.verdict);
  assertNewer(seen.cli.verdict);
  assert.equal(seen.cli.verdict.message.includes(fixture.body), false);
  assert.equal(seen.cli.verdict.message.includes(fixture.payTo), false);
  assert.equal(seen.cli.verdict.message.includes(fixture.wallet), false);
  assert.equal(seen.cli.verdict.message.includes(fixture.book), false);
  assert.deepEqual(seen.verdict, seen.cli.verdict);
});

test('unknown encoding mixed with a valid payment slot still exits 2', async () => {
  const seen = await runCase(unknownBuilt);
  assertNewer(seen.verdict);
  assert.equal(JSON.stringify(seen.verdict).includes('payment_mismatch'), false);
  assert.equal(JSON.stringify(seen.verdict).includes('payment_unchecked'), false);
});

test('every known payTo shape is unchanged', async () => {
  assert.equal(parseSlotValue(bare).ok, true);
  assert.equal(parsePayToSlot(Buffer.from(base.slotValue, 'hex')).ok, true);
  assert.equal(parseSlotValue(registered).ok, true);
  assert.equal(parsePayToSlot(registered).ok, false);
  const shapes = [base, bareBuilt, registeredBuilt];
  for (const built of shapes) {
    const seen = await runCase(built, {}, { cli: true, cliTwice: true });
    assert.equal(seen.verdict.exit_code, 0, seen.verdict.reason);
    assert.equal(seen.verdict.reason, null);
    assert.equal(seen.verdict.message, 'PAYMENT PROVEN');
    assert.equal(JSON.stringify(seen.verdict).includes('newer_rules'), false);
    assert.deepEqual(seen.verdict, seen.cli.verdict);
    assert.equal(seen.cli.text, seen.cli2.text);
  }
});

test('the unknown-encoding fixture is loaded from disk', async () => {
  const again = loadFixture();
  assert.equal(again.body, fixture.body);
  assert.equal(unknownBuilt.slotValue, again.body);
  const seen = await runCase(unknownBuilt);
  assertNewer(seen.verdict);
  assert.equal(seen.receipt.slotValue, again.body);
});

test('existing-vector regression run', async () => {
  const seen = await runCase(base, {}, { cli: true, cliTwice: true });
  assert.equal(seen.verdict.exit_code, 0, seen.verdict.reason);
  assert.equal(seen.verdict.reason, null);
  assert.equal(seen.verdict.message, 'PAYMENT PROVEN');
  assert.equal(JSON.stringify(seen.verdict).includes('newer_rules'), false);
  assert.deepEqual(seen.verdict, seen.cli.verdict);
  assert.equal(seen.cli.text, seen.cli2.text);
});

test('non-empty unknown keySlotValue exits 2 newer_rules', async () => {
  const junk = Buffer.alloc(7, 7);
  assert.equal(parseSlotValue(junk).ok, false);
  const proved = withSlot(base, Buffer.from(base.slotValue, 'hex'), [{ key: sellerKeySlot(base), value: junk }]);
  const unknown = await runCase(proved, { keySlotValue: hexOf(junk) });
  assertNewer(unknown.verdict);
  const known = await runCase(base, { keySlotValue: hexOf(bare) });
  assert.equal(known.verdict.exit_code, 0, known.verdict.reason);
  assert.equal(known.verdict.reason, null);
  assert.equal(JSON.stringify(known.verdict).includes('newer_rules'), false);
});

test('issuer payTo hash from the sealer formula exits 0', async () => {
  const value = issuerPayToValue(base.payment.to);
  assert.equal(value.length, 32);
  assert.equal(parsePayToSlot(value).ok, false);
  assert.equal(parseSlotValue(value).ok, false);
  const built = withSlot(base, value);
  const seen = await runCase(built, {}, { cli: true });
  assert.equal(seen.verdict.exit_code, 0, seen.verdict.reason);
  assert.equal(seen.verdict.reason, null);
  assert.equal(seen.verdict.message, 'PAYMENT PROVEN');
  assert.equal(JSON.stringify(seen.verdict).includes('newer_rules'), false);
  assert.deepEqual(seen.verdict, seen.cli.verdict);
});

test('unknown payTo with a bad payment proof stays payment_mismatch', async () => {
  const proof = unknownBuilt.paymentProof;
  const flipped = `${proof.slice(0, -1)}${proof.endsWith('0') ? '1' : '0'}`;
  const seen = await runCase(unknownBuilt, { paymentProof: flipped });
  assert.equal(seen.verdict.exit_code, 1, seen.verdict.reason);
  assert.equal(seen.verdict.reason, 'payment_mismatch');
  assert.notEqual(seen.verdict.reason, 'newer_rules');
});

test('appended unproved keySlotValue is unchanged', async () => {
  const plain = await runCase(base);
  const appended = await runCase(base, { keySlotValue: hexOf(Buffer.alloc(7, 7)) });
  assert.equal(plain.verdict.exit_code, 0, plain.verdict.reason);
  assert.equal(appended.verdict.exit_code, plain.verdict.exit_code);
  assert.equal(appended.verdict.reason, plain.verdict.reason);
  assert.equal(appended.verdict.message, plain.verdict.message);
  assert.deepEqual(appended.verdict.checks, plain.verdict.checks);
  assert.equal(JSON.stringify(appended.verdict).includes('newer_rules'), false);
});

test('unknown payTo that does not prove inclusion stays not_in_state', async () => {
  const seen = await runCase(base, { slotValue: fixture.body });
  assert.equal(seen.verdict.exit_code, 1, seen.verdict.reason);
  assert.equal(seen.verdict.reason, 'not_in_state');
  assert.notEqual(seen.verdict.reason, 'newer_rules');
});

test('a proved key slot in the payTo hash shape exits 2', async () => {
  const hash = Buffer.from(issuerPayToValue(base.payment.to));
  assert.equal(parseSlotValue(hash).ok, false);
  const proved = withSlot(base, Buffer.from(base.slotValue, 'hex'), [{ key: sellerKeySlot(base), value: hash }]);
  const seen = await runCase(proved, { keySlotValue: hexOf(hash) });
  assertNewer(seen.verdict);
});

test('a payTo body of 41 or more bytes is not known from its length', async () => {
  const body = Buffer.alloc(41, 0xa5);
  assert.equal(parsePayToSlot(body).ok, false);
  assert.equal(parseSlotValue(body).ok, false);
  const seen = await runCase(withSlot(base, body));
  assertNewer(seen.verdict);
});

test('a length-32 payTo that is not the issuer hash exits 2', async () => {
  const body = Buffer.alloc(32, 0x11);
  const hashed = issuerPayToValue(base.payment.to);
  assert.equal(body.equals(hashed), false);
  assert.equal(parsePayToSlot(body).ok, false);
  assert.equal(parseSlotValue(body).ok, false);
  const seen = await runCase(withSlot(base, body));
  assertNewer(seen.verdict);
});

test('absent keySlotValue is unchanged', async () => {
  const absent = await runCase(base);
  assert.equal(absent.verdict.exit_code, 0, absent.verdict.reason);
  assert.equal(absent.verdict.reason, null);
  assert.equal(absent.verdict.message, 'PAYMENT PROVEN');
  const empty = await runCase(base, { keySlotValue: '' });
  assert.equal(empty.verdict.exit_code, 0, empty.verdict.reason);
  assert.equal(empty.verdict.reason, null);
  assert.equal(empty.verdict.message, 'PAYMENT PROVEN');
});

test('--issuer-history does not skip the guard', async () => {
  const seen = await runCase(unknownBuilt, {}, { cli: true, extension: true });
  assertNewer(seen.verdict);
  assert.equal(seen.verdict.history.source, 'file');
  assertNewer(seen.cli.verdict);
  assert.equal(seen.cli.verdict.history.source, 'file');
  assert.deepEqual(seen.verdict, seen.cli.verdict);
});

test('a payment-slot failure is not newer_rules', async () => {
  const proof = base.paymentProof;
  const flipped = `${proof.slice(0, -1)}${proof.endsWith('0') ? '1' : '0'}`;
  const badProof = await runCase(base, { paymentProof: flipped });
  assert.equal(badProof.verdict.exit_code, 1, badProof.verdict.reason);
  assert.equal(badProof.verdict.reason, 'payment_mismatch');
  assert.notEqual(badProof.verdict.reason, 'newer_rules');
  const book = base.saltedBook;
  const flippedBook = `${book.slice(0, -1)}${book.endsWith('a') ? 'b' : 'a'}`;
  const badBook = await runCase(base, { saltedBook: flippedBook });
  assert.notEqual(badBook.verdict.reason, 'newer_rules');
  assert.equal(badBook.verdict.reason, 'payment_mismatch');
});

test('leak: dummy payTo, wallet and fixture body do not appear in stdout or --json', async () => {
  const seen = await runCase(unknownBuilt, {}, { cli: true });
  assertNoLeak(JSON.stringify(seen.verdict), fixture);
  assertNoLeak(seen.cli.text, fixture);
  assert.equal(seen.cli.verdict.message, 'needs a newer verifier');
});

test('library and CLI agree on U1', async () => {
  const seen = await runCase(unknownBuilt, {}, { cli: true });
  assertNewer(seen.verdict);
  assertNewer(seen.cli.verdict);
  assert.equal(seen.verdict.exit_code, seen.cli.verdict.exit_code);
  assert.equal(seen.verdict.reason, seen.cli.verdict.reason);
  assert.deepEqual(seen.verdict, seen.cli.verdict);
});

test('extra receipt key still exits 1 bad_receipt', async () => {
  const key = makeKey();
  const doc = bundleFor(key);
  const receipt = { ...v13Receipt(base), surplus: true };
  const out = await checkReceiptInput(JSON.stringify(receipt), optionsFor(key, doc, 'http://127.0.0.1:9'));
  assert.equal(out.verdict.exit_code, 1, out.verdict.reason);
  assert.equal(out.verdict.reason, 'bad_receipt');
});

test('an unknown receipt version still exits 2 unsupported_version', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const kid = 'slot-guard-version';
  const claims = {
    task_id: 'task-slot-guard',
    iss: 'chit402',
    iat: 1,
    payload_version: 99,
    payment: {
      rail: 'usdc',
      ref: `base:0x${'11'.repeat(32)}`,
      gross_amount: '2000',
      net_amount: '1900',
      payee: `0x${'22'.repeat(20)}`,
    },
  };
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const input = `${header}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const receipt = {
    ...claims,
    issuer_signature: {
      alg: 'ES256',
      kid,
      jws: `${input}.${sig.toString('base64url')}`,
      issuer_jwk: { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, alg: 'ES256', use: 'sig', kid },
      payload_version: 99,
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'slot-ver-'));
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(receipt));
  const proc = spawnSync(process.execPath, [CLI, file, '--json'], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, CHIT402_HERMETIC: '1' },
  });
  const verdict = JSON.parse(proc.stdout);
  assert.equal(proc.status, 2, proc.stdout + proc.stderr);
  assert.equal(verdict.exit_code, 2);
  assert.equal(verdict.reason, 'unsupported_version');
});
