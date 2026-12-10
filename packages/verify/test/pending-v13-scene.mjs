/**
 * Served v13 holder body. Scenes use a runtime signer and a loopback chain.
 * The producer file is read, never written.
 */
import { createServer } from 'node:http';
import { setDefaultResultOrder } from 'node:dns';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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
  parseV13Receipt,
  SERVED_RECEIPT_KEYS,
  SERVED_UNCHECKED_NOTE,
  topicUint,
  UNAUDITED_NOTE,
} from '../dist/v13/core/decide.js';
import { DOMAIN_NAME, DOMAIN_VERSION, keySlotKey } from '../dist/v13/key-record.js';
const loopbackGuardImport = new URL('./loopback-guard.mjs', import.meta.url).href;

setDefaultResultOrder('ipv4first');

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = new URL('../../cs2-core/', import.meta.url);
const { leafHash, nodeHash } = await import(new URL('merkle/index.js', CORE));
const { encodeLine, commitments, slotKey, LAYOUT } = await import(new URL('line/index.mjs', CORE));
const { sha256 } = await import(new URL('sha256.js', CORE));
const { P256, SECP256K1 } = await import(new URL('ecdsa/curves.js', CORE));
const { signRawDigest, publicPoint } = await import(new URL('ecdsa/sign.js', CORE));
const { ethereumAddress } = await import(new URL('ecdsa/address.js', CORE));
const { hashChit } = await import(new URL('../../chit-seller/eip712.mjs', import.meta.url));
const { createTree, putLeaf, prove, rootBytes, blankHash: smtBlank } = await import(new URL('../vendor/cs2-core/smt/tree.mjs', import.meta.url));
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');

const HOUR = 1_699_999_200;
const CONTRACT = `0x${'11'.repeat(20)}`;
const CHECKPOINT = `0x${'22'.repeat(20)}`;
const OTHER = `0x${'33'.repeat(20)}`;
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const PRE_HASH = PRE_HARDENING_RUNTIME_HASHES[0];
const CODE = readFileSync(new URL('./fixtures/pre-hardening-runtime.hex', import.meta.url), 'utf8').trim();
const CHAIN = '0x14a34';
const HEADS_FOR = '0x828a1095';
const PAY_SCALAR = 7n;
const CLI = join(HERE, '../dist/cli.js');
const SNAPSHOT = join(HERE, '../issuer-history.snapshot.json');
const PRODUCER = join(HERE, '../../../services/gateway/src/v13-issue.js');

const UNCHECKED = {
  signature: 'could_not_check',
  key_window: 'could_not_check',
  payment_binding: 'could_not_check',
  log_inclusion: 'could_not_check',
  anchor: 'could_not_check',
  shape: 'could_not_check',
};

function hexOf(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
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

function pinOf(extra = {}) {
  return {
    chainId: 84532,
    address: CONTRACT,
    codeHash: PRE_HASH,
    predecessor: `0x${'00'.repeat(20)}`,
    checkpoint: CHECKPOINT,
    genesisHourStart: HOUR,
    retireHourStart: null,
    ...extra,
  };
}

function bundleFor(key, pins = [pinOf()]) {
  return signDoc(key, [historyEntry(key, null)], { contracts: pins, narrowing: [] });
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

function buildLine(payment, sigmaHex = `${'00'.repeat(31)}01${'00'.repeat(31)}01`) {
  const encoded = encodeLine({ payment, content: SAMPLE_CONTENT, sigma: { alg: 1, sigma: sigmaHex } });
  if (!encoded.ok) throw new Error(encoded.reason);
  return encoded.line;
}

function listen(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push(body);
      const result = handler(body.method, body.params);
      if (result === 'throw') {
        res.end('not-json');
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (result && result.error) {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: result.code ?? -32000, message: result.error } }));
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
        seen,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function anchoredLog({ epoch = 1, hour = HOUR, size = 1, root, stateRoot, kind = 0, block = 105, prior = null }) {
  const log = {
    address: CONTRACT,
    topics: [ANCHORED_TOPIC0, topicUint(BigInt(epoch)), topicUint(BigInt(hour))],
    data: `0x${word(size)}${root}${stateRoot}${word(kind)}`,
    blockNumber: `0x${block.toString(16)}`,
    blockHash: `0x${'ef'.repeat(32)}`,
    transactionHash: `0x${'ee'.repeat(32)}`,
    logIndex: '0x0',
  };
  if (prior) log.prior = prior;
  return log;
}

function encodeHead(h) {
  const root = String(h.root || '00'.repeat(32)).replace(/^0x/, '').padStart(64, '0');
  const state = String(h.state || '00'.repeat(32)).replace(/^0x/, '').padStart(64, '0');
  return word(h.hour || 0) + word(h.size || 0) + word(h.version ?? 1) + word(h.block || 0) + word(h.time ?? ((h.hour || 0) + 3600)) + root + state;
}

function zeroHeadWords() {
  return encodeHead({ hour: 0, size: 0, version: 0, block: 0, time: 0, root: '00'.repeat(32), state: '00'.repeat(32) });
}

function headsReturn(scene, epoch) {
  const fin = 110;
  const map = new Map();
  for (const log of scene.logs ?? []) {
    if (!log.topics || log.topics[0] !== ANCHORED_TOPIC0) continue;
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
      const prior = log.prior;
      map.set(prior.epoch, {
        hour: prior.hour,
        size: prior.size,
        version: 1,
        block: prior.block ?? 1,
        time: (prior.hour || 0) + 3600,
        root: prior.root,
        state: prior.stateRoot,
      });
    }
  }
  const seen = (head) => head && head.block <= fin;
  let latest = 0;
  for (const [ep, head] of map) if (seen(head) && ep > latest) latest = ep;
  const current = seen(map.get(epoch)) ? map.get(epoch) : null;
  const prior = epoch > 0 && seen(map.get(epoch - 1)) ? map.get(epoch - 1) : null;
  return `0x${current ? encodeHead(current) : zeroHeadWords()}${prior ? encodeHead(prior) : zeroHeadWords()}${word(latest)}`;
}

function chainHandler(scene) {
  const payHash = `0x${scene.payment.blockHash}`;
  const txHash = `0x${scene.payment.txHash}`;
  return (method, params) => {
    if (method === 'eth_chainId') return CHAIN;
    if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
      return { number: '0x6e', hash: `0x${'ab'.repeat(32)}` };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === '0x6e') {
      return { number: '0x6e', hash: `0x${'ab'.repeat(32)}` };
    }
    if (method === 'eth_call' && typeof params[0]?.data === 'string' && params[0].data.startsWith(HEADS_FOR)) {
      return headsReturn(scene, Number(BigInt(params[0].data.slice(10))));
    }
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getTransactionReceipt' && params[0] === `0x${'ee'.repeat(32)}`) {
      return { from: CHECKPOINT, to: CONTRACT, blockNumber: '0x69', blockHash: `0x${'ef'.repeat(32)}`, transactionIndex: '0x0', logs: [] };
    }
    if (method === 'eth_getCode') return CODE;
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
        from: `0x${scene.payment.from}`,
        to: USDC,
        logs: [
          {
            logIndex: '0x0',
            address: USDC,
            topics: [
              '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5',
              `0x${'0'.repeat(24)}${scene.payment.authorizer}`,
              `0x${scene.payment.nonce}`,
            ],
            data: '0x',
          },
          {
            logIndex: '0x1',
            address: USDC,
            topics: [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              `0x${'0'.repeat(24)}${scene.payment.from}`,
              `0x${'0'.repeat(24)}${scene.payment.to}`,
            ],
            data: `0x${word(scene.payment.value)}`,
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

function optionsFor(key, doc, url) {
  return {
    publicInput: true,
    trustedKids: [key.kid],
    rpcUrls: rpcPair(url),
    issuerHistoryBytes: null,
    [TEST_SNAPSHOT]: { issuerHistory: { document: doc, bytes: JSON.stringify(doc) } },
  };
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

function signLow(digest, scalar, curve) {
  for (let k = 3n; k < 80n; k += 2n) {
    try { return signRawDigest(digest, scalar, k, curve); } catch { /* next */ }
  }
  return null;
}

function compressedP256(scalar) {
  const pub = publicPoint(scalar, P256);
  const y = pub.subarray(33);
  return Buffer.concat([Buffer.from([y[31] & 1 ? 3 : 2]), pub.subarray(1, 33)]);
}

function treeOf(leaves) {
  let tree = createTree();
  for (const leaf of leaves) {
    const put = putLeaf(tree, leaf.key, leaf.value);
    if (!put.ok) throw new Error(put.reason);
    tree = put.tree;
  }
  return {
    root: rootBytes(tree),
    proof(key) {
      const proved = prove(tree, key);
      if (!proved.ok) throw new Error(proved.reason);
      return proved.proof;
    },
  };
}

function signedLine(over = {}) {
  const { bookTag = 'v13-fixture-book', extraLeaf = false, ...paymentOver } = over;
  const expiry = 4_000_000_000n;
  const payPoint = publicPoint(PAY_SCALAR, SECP256K1);
  const payTo = ethereumAddress(payPoint).slice(2);
  const payment = paymentParts({ ...paymentOver, to: payTo });
  const payKey = slotKey({ kind: 1, chainId: 84532, id: payment.to });
  let built = null;
  for (let attempt = 0; attempt < 24 && !built; attempt += 1) {
    const keyScalar = 11n + BigInt(attempt) * 2n;
    if (keyScalar === PAY_SCALAR) continue;
    const sellerKey = compressedP256(keyScalar);
    const draft = buildLine(payment);
    const openedDraft = commitments(draft);
    if (!openedDraft.ok) continue;
    const sigma = signLow(openedDraft.sigmaDigest, keyScalar, P256);
    if (!sigma) continue;
    const signedBytes = buildLine(payment);
    const opened = commitments(signedBytes);
    const line = Buffer.from(signedBytes);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    if (!opened.ok) continue;
    const control = hashChit('PayToControl', { payTo, keyAlg: 1, key: sellerKey, expiry }, 84532n, CONTRACT.slice(2));
    if (!control.ok) continue;
    const paySig = signLow(control.bytes, PAY_SCALAR, SECP256K1);
    const pop = signLow(sha256(control.bytes), keyScalar, P256);
    if (!paySig || !pop) continue;
    const payBytes = Buffer.concat([Buffer.from(paySig.raw), Buffer.from([paySig.yParity])]);
    const slotValue = Buffer.concat([
      Buffer.from(sellerKey),
      expiryBytes(expiry),
      u16(65),
      payBytes,
      u16(64),
      Buffer.from(pop.raw),
    ]);
    const hash = sha256(Buffer.concat([Buffer.from([1]), sellerKey]));
    const keySlot = keySlotKey(84532, hash, sha256);
    if (!payKey.ok || !keySlot) continue;
    const paySlot = paymentSlot(line, payment, bookTag);
    const leaves = [
      { key: payKey.bytes, value: slotValue },
      { key: paySlot.key, value: paySlot.value },
    ];
    if (extraLeaf) {
      leaves.push({ key: sha256(Buffer.from('extra-slot')), value: sha256(Buffer.from(bookTag)) });
    }
    const tree = treeOf(leaves);
    const prior = treeOf([]);
    built = {
      line,
      leaf: hexOf(leafHash(line).hash),
      stateRoot: hexOf(tree.root),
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
      signedDomain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: 84532, verifyingContract: CONTRACT },
      prior: {
        epoch: 0,
        hour: HOUR,
        size: 0,
        root: '00'.repeat(32),
        stateRoot: hexOf(prior.root),
        kind: 1,
        block: 50,
      },
      payment,
      treeLeaves: leaves,
    };
  }
  if (!built) throw new Error('seller key');
  return built;
}

function paymentSlot(line, payment, bookTag) {
  return paymentLeafFixed(line, payment, bookTag);
}

const lineApi = await import(new URL('line/index.mjs', CORE));

function paymentLeafFixed(line, payment, bookTag) {
  const id = lineApi.canonicalPaymentId(payment);
  if (!id.ok) throw new Error(id.reason);
  const key = lineApi.slotKey({ kind: 0x07, chainId: payment.chainId, id: id.bytes });
  if (!key.ok) throw new Error(key.reason);
  const salted = createHash('sha256').update(bookTag).digest();
  const leaf = leafHash(line).hash;
  const value = createHash('sha256');
  value.update(Buffer.from('cs2-pay-slot'));
  value.update(salted);
  value.update(leaf);
  return { key: key.bytes, value: new Uint8Array(value.digest()), salted: new Uint8Array(salted) };
}

function epochProofOf(built) {
  const tree = treeOf(built.treeLeaves.map((leaf) => ({
    key: leaf.key instanceof Uint8Array ? leaf.key : Buffer.from(leaf.key),
    value: leaf.value instanceof Uint8Array ? leaf.value : Buffer.from(leaf.value),
  })));
  if (hexOf(tree.root) !== built.stateRoot) throw new Error('state tree drift');
  const epochKey = lineApi.slotKey({ kind: 0x04, chainId: 84532, id: new Uint8Array(0) });
  if (!epochKey.ok) throw new Error(epochKey.reason);
  return hexOf(tree.proof(epochKey.bytes));
}

function size2(built) {
  const right = leafHash(new Uint8Array(32).fill(7)).hash;
  const root = hexOf(nodeHash(leafHash(built.line).hash, right).hash);
  return { root, proof: [hexOf(right)], size: 2, index: 0 };
}

function freshHex(bytes, avoid) {
  let hex = randomBytes(bytes).toString('hex');
  while (avoid.includes(hex)) hex = randomBytes(bytes).toString('hex');
  return hex;
}

function servedFrom(built, head, extra = {}) {
  const avoid = `${head.root}${head.stateRoot}${built.saltedBook}`;
  return {
    v: 13,
    schema: 'chit402.cs2.receipt.v1',
    id: extra.id ?? freshHex(16, avoid),
    bookId: extra.bookId ?? freshHex(32, avoid),
    epoch: extra.epoch ?? head.epoch,
    hourStart: extra.hourStart ?? head.hour,
    size: extra.size ?? head.size,
    root: extra.root ?? head.root,
    stateRoot: extra.stateRoot ?? head.stateRoot,
    index: extra.index ?? head.index,
    line: extra.line ?? hexOf(built.line),
    proof: extra.proof ?? head.proof,
    epochProof: extra.epochProof ?? head.epochProof,
    paymentProof: extra.paymentProof ?? built.paymentProof,
    saltedBook: extra.saltedBook ?? built.saltedBook,
    slotKey: extra.slotKey ?? built.slotKey,
    slotValue: extra.slotValue ?? built.slotValue,
    slotProof: extra.slotProof ?? built.slotProof,
  };
}

function verifierFrom(built, head, extra = {}) {
  return {
    v: 13,
    schema: 'chit402.cs2.receipt.v1',
    line: hexOf(built.line),
    index: head.index,
    epoch: head.epoch,
    contract: CONTRACT,
    proof: head.proof,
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
    ...extra,
  };
}

function sceneOf(built, head) {
  return {
    payment: built.payment,
    logs: [anchoredLog({
      epoch: head.epoch,
      hour: head.hour,
      size: head.size,
      root: head.root,
      stateRoot: head.stateRoot,
      prior: head.prior === undefined ? built.prior : head.prior,
      block: head.block ?? 105,
    })],
  };
}

function flipHex(hex) {
  const chars = '0123456789abcdef';
  const last = hex[hex.length - 1];
  return hex.slice(0, -1) + chars[(chars.indexOf(last) + 1) % 16];
}

function blobOf(verdict, lines) {
  return `${JSON.stringify(verdict)}\n${(lines || []).join('\n')}`;
}

function assertHidden(verdict, lines, secrets) {
  const blob = blobOf(verdict, lines);
  for (const secret of secrets) {
    assert.equal(blob.includes(secret), false, secret.slice(0, 12));
  }
}

function assertNote(verdict) {
  assert.equal(verdict.notes.includes(SERVED_UNCHECKED_NOTE), true);
  assert.equal(verdict.notes.includes(UNAUDITED_NOTE), true);
}

async function run(key, doc, scene, receipt, { file = false, text = null } = {}) {
  const server = await listen(chainHandler(scene));
  try {
    const opts = optionsFor(key, doc, server.url);
    let out;
    if (file) {
      const dir = mkdtempSync(join(tmpdir(), 'served-'));
      const path = join(dir, 'receipt.json');
      writeFileSync(path, text ?? JSON.stringify(receipt));
      out = await checkReceiptInput(path, { ...opts, publicInput: false });
    } else {
      out = await checkReceiptInput(text ?? JSON.stringify(receipt), opts);
    }
    return { verdict: out.verdict, lines: out.lines, seen: server.seen.length };
  } finally {
    await server.close();
  }
}

function cliStdin(raw) {
  const proc = spawnSync(process.execPath, [
    '--import', loopbackGuardImport,
    CLI,
    '-',
    '--json',
  ], {
    encoding: 'utf8',
    input: raw,
    timeout: 30000,
    env: { ...process.env, CHIT402_HERMETIC: '1' },
  });
  let verdict = null;
  try { verdict = JSON.parse(proc.stdout); } catch { /* a crash has no JSON */ }
  return { status: proc.status, stderr: proc.stderr, verdict };
}

const signer = makeKey();
const doc = bundleFor(signer);
const built = signedLine();
const wide = size2(built);
const headA = {
  epoch: 1,
  hour: HOUR,
  size: wide.size,
  root: wide.root,
  stateRoot: built.stateRoot,
  proof: wide.proof,
  index: 0,
  epochProof: epochProofOf(built),
};
const sceneA = sceneOf(built, headA);

const builtB = signedLine({ bookTag: 'v13-other-book', nonce: '46'.repeat(32), value: '2000000', extraLeaf: true });
const headB = {
  epoch: 2,
  hour: HOUR + 3600,
  size: 1,
  root: builtB.leaf,
  stateRoot: builtB.stateRoot,
  proof: [],
  index: 0,
  epochProof: epochProofOf(builtB),
  prior: { epoch: 1, hour: HOUR, size: 0, root: '00'.repeat(32), stateRoot: '00'.repeat(32), block: 50 },
  block: 106,
};
const sceneB = sceneOf(builtB, headB);

function blankSiblingProof() {
  const blank = smtBlank(255);
  if (!blank.ok) throw new Error('blank');
  const bitmap = Buffer.alloc(32);
  bitmap[0] = 0x80;
  return Buffer.concat([bitmap, Buffer.from(blank.bytes)]).toString('hex');
}

function popcountMismatchProof() {
  return Buffer.concat([Buffer.alloc(32), Buffer.alloc(32, 0x11)]).toString('hex');
}

export function pairAuthority() {
  return {
    trustedKids: [signer.kid],
    [TEST_SNAPSHOT]: { issuerHistory: { document: doc, bytes: JSON.stringify(doc) } },
  };
}

export function pairFacts() {
  return {
    signer,
    doc,
    leaf: built.leaf,
    line: Buffer.from(built.line).toString('hex'),
    hour: HOUR,
    tx: `0x${built.payment.txHash}`,
    payTo: `0x${built.payment.to}`,
    from: `0x${built.payment.from}`,
    amount: String(built.payment.value),
    deadline: HOUR + 10800,
  };
}

export function releasedText() {
  return JSON.stringify(servedFrom(built, headA));
}

export async function openPairRpc(anchorTimestamp, over = {}) {
  const handler = chainHandler(sceneA);
  const wrapped = (method, params) => {
    if (over.breakCall && method === 'eth_call') return 'throw';
    if (method === 'eth_getBlockByNumber' && String(params[0]).toLowerCase() === '0x69') {
      return {
        number: '0x69',
        timestamp: `0x${Number(anchorTimestamp).toString(16)}`,
        hash: `0x${'ef'.repeat(32)}`,
      };
    }
    return handler(method, params);
  };
  const server = await listen(wrapped);
  return {
    urls: rpcPair(server.url),
    receiptText: releasedText(),
    seen: server.seen,
    close: server.close,
  };
}

export async function runReleasedPair(statementJson, anchorTimestamp, now) {
  const handler = chainHandler(sceneA);
  const wrapped = (method, params) => {
    if (method === 'eth_getBlockByNumber' && String(params[0]).toLowerCase() === '0x69') {
      return {
        number: '0x69',
        timestamp: `0x${Number(anchorTimestamp).toString(16)}`,
        hash: `0x${'ef'.repeat(32)}`,
      };
    }
    return handler(method, params);
  };
  const server = await listen(wrapped);
  try {
    const receipt = servedFrom(built, headA);
    return await checkReceiptInput(statementJson, {
      ...optionsFor(signer, doc, server.url),
      now,
      releasedText: JSON.stringify(receipt),
    });
  } finally {
    await server.close();
  }
}
