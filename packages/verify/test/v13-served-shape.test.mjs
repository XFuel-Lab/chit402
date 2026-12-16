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

const HOUR = 1_796_302_800;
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

test('SS-1 served body verifies', async () => {
  const served = servedFrom(built, headA);
  const verifier = verifierFrom(built, headA);
  const left = await run(signer, doc, sceneA, verifier);
  const right = await run(signer, doc, sceneA, served);
  assert.equal(left.verdict.exit_code, 0, left.verdict.reason);
  assert.equal(right.verdict.exit_code, 0, right.verdict.reason);
  assert.equal(right.verdict.message, 'PAYMENT PROVEN');
  assert.equal(right.verdict.reason, left.verdict.reason);
  assert.deepEqual(right.verdict.checks, left.verdict.checks);
  assert.deepEqual(right.verdict.prints, left.verdict.prints);
  assert.deepEqual(right.verdict.notes, [...left.verdict.notes, SERVED_UNCHECKED_NOTE]);
  assertNote(right.verdict);
  assertHidden(right.verdict, right.lines, [served.id, served.bookId, served.epochProof]);
});

test('SS-2 injected contract that differs from the ceremony address', async () => {
  const body = { ...servedFrom(built, headA), contract: OTHER };
  const out = await run(signer, doc, sceneA, body);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.seen, 0);
});

test('SS-2b injected contract equal to the ceremony address', async () => {
  const body = { ...servedFrom(built, headA), contract: CONTRACT };
  const out = await run(signer, doc, sceneA, body);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.seen, 0);
});

test('SS-3 no ceremony contract configured for the chain', async () => {
  const empty = bundleFor(signer, []);
  const served = servedFrom(built, headA);
  const verifier = verifierFrom(built, headA);
  const left = await run(signer, empty, sceneA, verifier);
  const right = await run(signer, empty, sceneA, served);
  for (const out of [left, right]) {
    assert.equal(out.verdict.exit_code, 2, out.verdict.reason);
    assert.equal(out.verdict.reason, 'contract_not_pinned');
    assert.equal(out.seen, 0);
    assert.deepEqual(out.verdict.checks, { ...UNCHECKED, shape: 'pass' });
  }
});

test('SS-3b two contracts for one chain', async () => {
  const two = bundleFor(signer, [pinOf(), pinOf({ address: OTHER })]);
  const out = await run(signer, two, sceneA, servedFrom(built, headA));
  assert.equal(out.verdict.exit_code, 2, out.verdict.reason);
  assert.equal(out.verdict.reason, 'contract_not_pinned');
  assert.equal(out.seen, 0);
});

test('SS-3c ceremony contract only on another chain id', async () => {
  const other = bundleFor(signer, [pinOf({ chainId: 1 })]);
  const out = await run(signer, other, sceneA, servedFrom(built, headA));
  assert.equal(out.verdict.exit_code, 2, out.verdict.reason);
  assert.equal(out.verdict.reason, 'contract_not_pinned');
  assert.equal(out.seen, 0);
});

test('SS-3 verifier contract differs from the ceremony address', async () => {
  const out = await run(signer, doc, sceneA, verifierFrom(built, headA, { contract: OTHER }));
  assert.equal(out.verdict.exit_code, 2, out.verdict.reason);
  assert.equal(out.verdict.reason, 'contract_not_pinned');
  assert.equal(out.seen, 0);
  assert.deepEqual(out.verdict.checks, { ...UNCHECKED, shape: 'pass' });
});

test('SS-4 root', async () => {
  const body = servedFrom(built, headA, { root: flipHex(headA.root) });
  const out = await run(signer, doc, sceneA, body);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-4 stateRoot', async () => {
  const body = servedFrom(built, headA, { stateRoot: flipHex(headA.stateRoot) });
  const out = await run(signer, doc, sceneA, body);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-4 size plus one', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { size: headA.size + 1 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-4 size minus one', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { size: headA.size - 1 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-4 hourStart plus 3600', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { hourStart: headA.hour + 3600 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-4 hourStart minus 3600', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { hourStart: headA.hour - 3600 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-4 hourStart not a multiple of 3600', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { hourStart: headA.hour + 1 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.seen, 0);
});

test('SS-4 epoch', async () => {
  const served = servedFrom(built, headA, { epoch: 2 });
  const verifier = { ...verifierFrom(built, headA), epoch: 2 };
  const left = await run(signer, doc, sceneA, verifier);
  const right = await run(signer, doc, sceneA, served);
  assert.notEqual(left.verdict.exit_code, 0);
  assert.equal(right.verdict.exit_code, left.verdict.exit_code);
  assert.equal(right.verdict.reason, left.verdict.reason);
});

test('SS-4 index', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { index: 1 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'not_in_log');
});

test('SS-4 id', async () => {
  const honest = servedFrom(built, headA);
  const other = servedFrom(built, headA, { id: freshHex(16, honest.id) });
  const left = await run(signer, doc, sceneA, honest);
  const right = await run(signer, doc, sceneA, other);
  assert.equal(left.verdict.exit_code, 0, left.verdict.reason);
  assert.deepEqual(right.verdict, left.verdict);
  assertNote(right.verdict);
  assertHidden(right.verdict, right.lines, [other.id, other.bookId, other.epochProof]);
});

test('SS-4 bookId', async () => {
  const honest = servedFrom(built, headA);
  const other = servedFrom(built, headA, { bookId: freshHex(32, honest.bookId) });
  const left = await run(signer, doc, sceneA, honest);
  const right = await run(signer, doc, sceneA, other);
  assert.deepEqual(right.verdict, left.verdict);
  assertNote(right.verdict);
  assertHidden(right.verdict, right.lines, [other.id, other.bookId, other.epochProof]);
});

test('SS-4 epochProof sibling', async () => {
  assert.ok(headA.epochProof.length > 64);
  const honest = servedFrom(built, headA);
  const flipped = servedFrom(built, headA, { epochProof: flipHex(headA.epochProof) });
  const left = await run(signer, doc, sceneA, honest);
  const right = await run(signer, doc, sceneA, flipped);
  assert.equal(left.verdict.exit_code, 0, left.verdict.reason);
  assert.deepEqual(right.verdict, left.verdict);
  assertNote(right.verdict);
  assertHidden(right.verdict, right.lines, [flipped.id, flipped.bookId, flipped.epochProof]);
});

test('SS-4 epochProof bitmap popcount', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { epochProof: popcountMismatchProof() }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.seen, 0);
});

test('SS-4 epochProof blank sibling', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { epochProof: blankSiblingProof() }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.seen, 0);
});

test('SS-5 root', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { root: headB.root }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-5 stateRoot', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { stateRoot: headB.stateRoot }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-5 size', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { size: headB.size }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-5 hourStart', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { hourStart: headB.hour }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'served_field_mismatch');
});

test('SS-5 proof', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { proof: headB.proof }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'not_in_log');
});

test('SS-5 line', async () => {
  assert.notEqual(hexOf(built.line), hexOf(builtB.line));
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { line: hexOf(builtB.line) }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'not_in_log');
});

test('SS-5 paymentProof', async () => {
  assert.notEqual(built.paymentProof, builtB.paymentProof);
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { paymentProof: builtB.paymentProof }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'payment_mismatch');
});

test('SS-5 saltedBook', async () => {
  assert.notEqual(built.saltedBook, builtB.saltedBook);
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { saltedBook: builtB.saltedBook }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'payment_mismatch');
});

test('SS-5 slotProof', async () => {
  const out = await run(signer, doc, sceneA, servedFrom(built, headA, { slotProof: builtB.slotProof }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'not_in_state');
});

test('SS-5 claimed epoch head not the earliest covering head', async () => {
  const earlyRoot = '12'.repeat(32);
  const claimedRoot = '34'.repeat(32);
  const scene = {
    payment: built.payment,
    logs: [
      anchoredLog({ epoch: 1, hour: HOUR, size: 2, root: earlyRoot, stateRoot: built.stateRoot, block: 104, prior: null }),
      anchoredLog({ epoch: 2, hour: HOUR + 3600, size: 2, root: claimedRoot, stateRoot: built.stateRoot, block: 106, prior: null }),
    ],
  };
  const body = servedFrom(built, {
    ...headA,
    epoch: 2,
    hour: HOUR + 3600,
    size: 2,
    root: claimedRoot,
  });
  const out = await run(signer, doc, scene, body);
  assert.equal(out.verdict.exit_code, 1, out.verdict.reason);
  assert.equal(out.verdict.reason, 'not_first_anchor');
});

test('SS-6 type confusion', async () => {
  const cases = [
    ['size string', { size: '128' }],
    ['hourStart string', { hourStart: String(HOUR) }],
    ['epoch string', { epoch: '1' }],
    ['size float', { size: 1.5 }],
    ['size negative', { size: -1 }],
    ['size above safe integer', { size: Number.MAX_SAFE_INTEGER + 1 }],
    ['root uppercase', { root: headA.root.toUpperCase() }],
    ['stateRoot uppercase', { stateRoot: headA.stateRoot.toUpperCase() }],
    ['root 0x', { root: `0x${headA.root}` }],
    ['stateRoot 0x', { stateRoot: `0x${headA.stateRoot}` }],
    ['id uppercase', { id: 'A'.repeat(32) }],
    ['bookId uppercase', { bookId: 'B'.repeat(64) }],
    ['id 0x', { id: `0x${'a'.repeat(32)}` }],
    ['bookId 0x', { bookId: `0x${'b'.repeat(64)}` }],
    ['epochProof uppercase', { epochProof: headA.epochProof.toUpperCase() }],
    ['epochProof 0x', { epochProof: `0x${headA.epochProof}` }],
    ['epochProof odd length', { epochProof: `${headA.epochProof}a` }],
    ['bookId 63', { bookId: 'a'.repeat(63) }],
    ['bookId 65', { bookId: 'a'.repeat(65) }],
    ['size equal to index', { size: 1, index: 1 }],
  ];
  for (const [name, patch] of cases) {
    const out = await run(signer, doc, sceneA, servedFrom(built, headA, patch));
    assert.equal(out.verdict.exit_code, 1, name);
    assert.equal(out.verdict.reason, 'bad_receipt', name);
    assert.equal(out.seen, 0, name);
  }
});

test('SS-7 extra unknown key', async () => {
  for (const key of ['contract', 'keySlotProof', 'stage', 'finality', 'foo']) {
    const body = { ...servedFrom(built, headA), [key]: key === 'contract' ? OTHER : 'extra' };
    const out = await run(signer, doc, sceneA, body);
    assert.equal(out.verdict.exit_code, 1, key);
    assert.equal(out.verdict.reason, 'bad_receipt', key);
    assert.equal(out.seen, 0, key);
  }
});

test('SS-8 missing required key', async () => {
  const body = servedFrom(built, headA);
  for (const key of SERVED_RECEIPT_KEYS) {
    const next = { ...body };
    delete next[key];
    const out = await run(signer, doc, sceneA, next);
    assert.notEqual(out.verdict.exit_code, 0, key);
    assert.equal(out.seen, 0, key);
    if (key !== 'v' && key !== 'schema') {
      assert.equal(out.verdict.exit_code, 1, `${key} ${out.verdict.reason}`);
      assert.equal(out.verdict.reason, 'bad_receipt', key);
    } else {
      assert.equal(out.verdict.exit_code, 2, `${key} ${out.verdict.reason}`);
      assert.equal(out.verdict.reason, 'signed_receipt_unavailable', key);
    }
  }
  const stripped = { ...body };
  for (const key of ['id', 'bookId', 'hourStart', 'size', 'root', 'stateRoot', 'epochProof']) delete stripped[key];
  const plain = await run(signer, doc, sceneA, stripped);
  assert.equal(plain.verdict.exit_code, 1);
  assert.equal(plain.verdict.reason, 'bad_receipt');
  assert.equal((plain.verdict.notes || []).includes(SERVED_UNCHECKED_NOTE), false);
});

test('SS-9 duplicate JSON keys', async () => {
  const good = servedFrom(built, headA);
  const badRoot = 'ab'.repeat(32);
  assert.notEqual(badRoot, good.root);
  const text = JSON.stringify(good);
  const goodThenBad = text.replace(`"root":"${good.root}"`, `"root":"${good.root}","root":"${badRoot}"`);
  const badThenGood = text.replace(`"root":"${good.root}"`, `"root":"${badRoot}","root":"${good.root}"`);
  const escaped = text.replace(
    `"root":"${good.root}"`,
    `"root":"${good.root}","r\\u006fot":"${good.root}"`,
  );
  assert.notEqual(escaped, text);
  for (const raw of [goodThenBad, badThenGood, escaped]) {
    const fromString = await run(signer, doc, sceneA, null, { text: raw });
    assert.equal(fromString.verdict.exit_code, 1, fromString.verdict.reason);
    assert.equal(fromString.verdict.reason, 'bad_receipt');
    assert.equal(fromString.seen, 0);
    assert.equal(fromString.verdict.notes.includes(SERVED_UNCHECKED_NOTE), true);
    const fromFile = await run(signer, doc, sceneA, null, { file: true, text: raw });
    assert.equal(fromFile.verdict.exit_code, 1, fromFile.verdict.reason);
    assert.equal(fromFile.verdict.reason, 'bad_receipt');
    assert.equal(fromFile.seen, 0);
    const fromStdin = cliStdin(raw);
    assert.equal(fromStdin.status, 1, fromStdin.stderr);
    assert.equal(fromStdin.stderr, '');
    assert.equal(fromStdin.verdict.reason, 'bad_receipt');
    assert.equal(fromStdin.verdict.notes.includes(SERVED_UNCHECKED_NOTE), true);
  }
  const verifier = verifierFrom(built, headA);
  const nested = JSON.stringify(verifier).replace(
    `"name":"${DOMAIN_NAME}"`,
    `"name":"${DOMAIN_NAME}","name":"${DOMAIN_NAME}"`,
  );
  assert.notEqual(nested, JSON.stringify(verifier));
  const out = await run(signer, doc, sceneA, null, { text: nested });
  assert.equal(out.verdict.exit_code, 1, out.verdict.reason);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.seen, 0);
});

test('SS-9b deeply nested JSON', async () => {
  const nest = `${'['.repeat(200000)}0${']'.repeat(200000)}`;
  const raw = JSON.stringify(servedFrom(built, headA)).replace(/}$/, `,"nest":${nest}}`);
  const fromString = await run(signer, doc, sceneA, null, { text: raw });
  assert.equal(fromString.verdict.exit_code, 1, fromString.verdict.reason);
  assert.equal(fromString.verdict.reason, 'bad_receipt');
  assert.equal(fromString.seen, 0);
  const fromFile = await run(signer, doc, sceneA, null, { file: true, text: raw });
  assert.equal(fromFile.verdict.exit_code, 1, fromFile.verdict.reason);
  assert.equal(fromFile.verdict.reason, 'bad_receipt');
  assert.equal(fromFile.seen, 0);
  const fromStdin = cliStdin(raw);
  assert.equal(fromStdin.status, 1, fromStdin.stderr);
  assert.equal(fromStdin.stderr, '');
  assert.equal(fromStdin.verdict && fromStdin.verdict.reason, 'bad_receipt');
});

test('SS-10 oversized epochProof', async () => {
  const siblings = Buffer.concat([Buffer.alloc(32), Buffer.alloc(257 * 32, 0x11)]).toString('hex');
  assert.ok(siblings.length > 16448);
  const cases = [siblings, 'ab'.repeat(8225), 'aa'.repeat(2 * 1024 * 1024)];
  assert.equal(cases[1].length, 16450);
  assert.equal(cases[2].length, 4 * 1024 * 1024);
  for (const epochProof of cases) {
    const body = servedFrom(built, headA, { epochProof });
    const parsed = parseV13Receipt(body);
    assert.equal(parsed.ok, false, String(epochProof.length));
    assert.equal(parsed.reason, 'bad_receipt');
    const out = await run(signer, doc, sceneA, body);
    assert.equal(out.verdict.exit_code, 1, String(epochProof.length));
    assert.equal(out.verdict.reason, 'bad_receipt');
    assert.equal(out.seen, 0);
  }
});

test('SS-11 cs2 receipt replayed under the wrong bookId', async () => {
  const honest = servedFrom(built, headA);
  const replay = servedFrom(built, headA, { bookId: freshHex(32, honest.bookId) });
  const left = await run(signer, doc, sceneA, honest);
  const right = await run(signer, doc, sceneA, replay);
  assert.equal(left.verdict.exit_code, 0, left.verdict.reason);
  assert.deepEqual(right.verdict, left.verdict);
  assertNote(right.verdict);
  assertHidden(right.verdict, right.lines, [replay.id, replay.bookId, replay.epochProof]);
  const paid = await run(signer, doc, sceneA, servedFrom(built, headA, { saltedBook: builtB.saltedBook }));
  assert.equal(paid.verdict.exit_code, 1);
  assert.equal(paid.verdict.reason, 'payment_mismatch');
});

test('SS-12 legacy receipts unchanged', () => {
  const expected = {
    10: { status: 1, reason: 'key untrusted' },
    11: { status: 2, reason: 'unsupported_version' },
    12: { status: 2, reason: 'unsupported_version' },
  };
  for (const version of [10, 11, 12]) {
    const receipt = join(HERE, `fixtures/issuer-history-050/cli-v${version}.json`);
    const proc = spawnSync(process.execPath, [
      '--import', loopbackGuardImport,
      CLI,
      receipt,
      '--issuer-history', SNAPSHOT,
      '--json',
    ], { encoding: 'utf8', timeout: 20000 });
    const body = JSON.parse(proc.stdout);
    assert.equal(proc.status, expected[version].status, proc.stderr);
    assert.equal(body.reason, expected[version].reason);
    assert.equal(body.exit_code, expected[version].status);
  }
});

test('SS-12-pin legacy stdout', () => {
  for (const version of [10, 11, 12]) {
    const receipt = join(HERE, `fixtures/issuer-history-050/cli-v${version}.json`);
    const pinned = readFileSync(join(HERE, `fixtures/issuer-history-050/cli-v${version}.stdout`), 'utf8');
    const proc = spawnSync(process.execPath, [
      '--import', loopbackGuardImport,
      CLI,
      receipt,
      '--issuer-history', SNAPSHOT,
      '--json',
    ], { encoding: 'utf8', timeout: 20000 });
    const dropVersion = (text) => text.replace(
      /("verifier"\s*:\s*\{[^}]*"version"\s*:\s*)"0\.5\.[^"]*"/,
      '$1"0.0.0"',
    );
    assert.equal(dropVersion(proc.stdout.replace(/\r\n/g, '\n')), dropVersion(pinned.replace(/\r\n/g, '\n')));
    assert.equal(proc.stderr, '');
  }
});

function withSlot(source, slotValue) {
  const pay = slotKey({ kind: 1, chainId: 84532, id: source.payment.to });
  if (!pay.ok) throw new Error(pay.reason);
  const paySlotKey = Buffer.from(source.paySlotKey, 'hex');
  const leaves = [
    { key: pay.bytes, value: slotValue },
    { key: paySlotKey, value: Buffer.from(source.paySlotValue, 'hex') },
  ];
  const tree = treeOf(leaves);
  return {
    ...source,
    slotValue: hexOf(slotValue),
    stateRoot: hexOf(tree.root),
    slotProof: hexOf(tree.proof(pay.bytes)),
    paymentProof: hexOf(tree.proof(paySlotKey)),
    treeLeaves: leaves,
  };
}

test('SS-13 unknown payTo served shape', async () => {
  const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures/unknown-payto-slot.json'), 'utf8'));
  const next = withSlot(built, Buffer.from(fixture.body, 'hex'));
  const head = {
    ...headA,
    size: 1,
    root: next.leaf,
    stateRoot: next.stateRoot,
    proof: [],
    epochProof: epochProofOf(next),
  };
  const out = await run(signer, doc, sceneOf(next, head), servedFrom(next, head));
  assert.equal(out.verdict.exit_code, 2, out.verdict.reason);
  assert.equal(out.verdict.reason, 'newer_rules');
});

test('SS-13 flipped payment proof', async () => {
  const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures/unknown-payto-slot.json'), 'utf8'));
  const next = withSlot(built, Buffer.from(fixture.body, 'hex'));
  const head = {
    ...headA,
    size: 1,
    root: next.leaf,
    stateRoot: next.stateRoot,
    proof: [],
    epochProof: epochProofOf(next),
  };
  const body = servedFrom(next, head, { paymentProof: flipHex(next.paymentProof) });
  const out = await run(signer, doc, sceneOf(next, head), body);
  assert.equal(out.verdict.exit_code, 1, out.verdict.reason);
  assert.equal(out.verdict.reason, 'payment_mismatch');
});

test('SS-13 issuer payTo formula', async () => {
  const value = createHash('sha256').update(Buffer.from('cs2-payto-slot')).update(Buffer.from(built.payment.to, 'hex')).digest();
  const next = withSlot(built, value);
  const head = {
    ...headA,
    size: 1,
    root: next.leaf,
    stateRoot: next.stateRoot,
    proof: [],
    epochProof: epochProofOf(next),
  };
  const out = await run(signer, doc, sceneOf(next, head), servedFrom(next, head));
  assert.equal(out.verdict.exit_code, 0, out.verdict.reason);
  assert.equal(out.verdict.message, 'PAYMENT PROVEN');
});

test('SS-14 no network before the contract is known', async () => {
  const samples = [
    { ...servedFrom(built, headA), contract: OTHER },
    servedFrom(built, headA, { size: '128' }),
    { ...servedFrom(built, headA), foo: 1 },
  ];
  const empty = bundleFor(signer, []);
  const runs = [
    await run(signer, doc, sceneA, samples[0]),
    await run(signer, empty, sceneA, servedFrom(built, headA)),
    await run(signer, doc, sceneA, samples[1]),
    await run(signer, doc, sceneA, samples[2]),
    await run(signer, doc, sceneA, (() => { const b = servedFrom(built, headA); delete b.id; return b; })()),
  ];
  const text = JSON.stringify(servedFrom(built, headA)).replace('"v":13', '"v":13,"v":13');
  runs.push(await run(signer, doc, sceneA, null, { text }));
  runs.push(await run(signer, doc, sceneA, servedFrom(built, headA, { epochProof: 'ab'.repeat(8225) })));
  for (const out of runs) assert.equal(out.seen, 0, out.verdict.reason);
});

test('SS-15 leak', async () => {
  const ok = servedFrom(built, headA);
  const bad = servedFrom(built, headA, { root: flipHex(headA.root) });
  const empty = bundleFor(signer, []);
  const missed = servedFrom(built, headA);
  const cases = [
    await run(signer, doc, sceneA, ok),
    await run(signer, doc, sceneA, bad),
    await run(signer, empty, sceneA, missed),
  ];
  assert.equal(cases[0].verdict.exit_code, 0);
  assert.equal(cases[1].verdict.exit_code, 1);
  assert.equal(cases[2].verdict.exit_code, 2);
  assertHidden(cases[0].verdict, cases[0].lines, [ok.id, ok.bookId, ok.epochProof]);
  assertHidden(cases[1].verdict, cases[1].lines, [bad.id, bad.bookId, bad.epochProof]);
  assertHidden(cases[2].verdict, cases[2].lines, [missed.id, missed.bookId, missed.epochProof]);
});

test('SS-16 check presentation', async () => {
  const empty = bundleFor(signer, []);
  const pinned = await run(signer, empty, sceneA, servedFrom(built, headA));
  assert.equal(pinned.verdict.reason, 'contract_not_pinned');
  assert.deepEqual(pinned.verdict.checks, { ...UNCHECKED, shape: 'pass' });
  const broken = await run(signer, doc, sceneA, { ...servedFrom(built, headA), foo: 1 });
  assert.equal(broken.verdict.reason, 'bad_receipt');
  assert.deepEqual(broken.verdict.checks, { ...UNCHECKED, shape: 'fail' });
  const served = await run(signer, doc, sceneA, servedFrom(built, headA));
  const verifier = await run(signer, doc, sceneA, verifierFrom(built, headA));
  assert.equal(served.verdict.exit_code, 0, served.verdict.reason);
  assert.deepEqual(served.verdict.checks, verifier.verdict.checks);
  assert.deepEqual(served.verdict.checks, {
    signature: 'could_not_check',
    key_window: 'pass',
    payment_binding: 'pass',
    log_inclusion: 'pass',
    anchor: 'pass',
    shape: 'pass',
  });
});

test('SS-16 head size above the cap', async () => {
  const huge = 2 ** 53;
  const scene = sceneOf(built, { ...headA, size: huge });
  const out = await run(signer, doc, scene, servedFrom(built, headA));
  assert.equal(out.verdict.exit_code, 1, out.verdict.reason);
  assert.equal(out.verdict.reason, 'tree_size_above_cap');
  assert.equal(out.verdict.checks.anchor, 'could_not_check');
});

test('SS-16b index and epoch above the safe integer', async () => {
  const above = 2 ** 53;
  const cases = [
    ['served epoch', servedFrom(built, headA, { epoch: above }), 'above_safe_integer'],
    ['verifier epoch', { ...verifierFrom(built, headA), epoch: above }, 'above_safe_integer'],
    ['verifier index', { ...verifierFrom(built, headA), index: above }, 'above_safe_integer'],
    // A served index above the cap is also above every safe size, so the size rule refuses first.
    ['served index', servedFrom(built, headA, { index: above }), 'bad_receipt'],
  ];
  for (const [label, body, reason] of cases) {
    const out = await run(signer, doc, sceneA, body);
    assert.equal(out.verdict.exit_code, 1, `${label} ${out.verdict.reason}`);
    assert.equal(out.verdict.reason, reason, label);
    assert.equal(out.seen, 0, label);
    assert.deepEqual(out.verdict.checks, { ...UNCHECKED, shape: 'fail' }, label);
  }
});

test('SS-17-scan served key set matches the producer', () => {
  const source = readFileSync(PRODUCER, 'utf8');
  const start = source.indexOf('function releasedReceipt');
  const end = source.indexOf('function houseRowRetired');
  assert.ok(start > 0 && end > start);
  const keys = [];
  for (const line of source.slice(start, end).split('\n')) {
    const found = /^    ([A-Za-z0-9]+):/.exec(line);
    if (found) keys.push(found[1]);
  }
  for (const key of SERVED_RECEIPT_KEYS) assert.equal(keys.includes(key), true, key);
  for (const key of keys) assert.equal(SERVED_RECEIPT_KEYS.includes(key), true, key);
  assert.equal(keys.length, SERVED_RECEIPT_KEYS.length);
});

test('SS-5 other epoch receipt verifies', async () => {
  const out = await run(signer, doc, sceneB, servedFrom(builtB, headB));
  assert.equal(out.verdict.exit_code, 0, `${out.verdict.reason} ${out.verdict.message}`);
});
