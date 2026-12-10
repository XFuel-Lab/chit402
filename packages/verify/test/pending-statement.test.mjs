/**
 * Pending statement reader. Throwaway keys and loopback RPC only.
 * Statements are built to the gateway envelope shape and signed here.
 */
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReceiptInput } from '../dist/check-input.js';
import { jwkThumbprint, ISSUER_JWS_TYP, verifyIssuerJws } from '../dist/jws.js';
import { parsePublicAttestation } from '../dist/public-attestation.js';
import { issuerHistoryEntryHash } from '../dist/issuer-history.js';
import { TEST_SNAPSHOT } from '../dist/internal/test-seam.js';
import { openPairRpc, pairAuthority, pairFacts, releasedText, runReleasedPair } from './pending-v13-scene.mjs';

const { leafHash } = await import(new URL('../../cs2-core/merkle/index.js', import.meta.url));

// The mutant runner uses a fresh network namespace where only 127.0.0.1 is
// configured. The second RPC address has to exist or both URLs cannot agree.
spawnSync('ip', ['addr', 'add', '127.0.0.2/8', 'dev', 'lo'], { stdio: 'ignore' });

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const HOUR = 1_699_999_200;
const BLOCK_TIME = 1_700_000_000;
const DEADLINE = HOUR + 10800;
const IAT = HOUR + 60;
const TX = `0x${'cd'.repeat(32)}`;
const PAY_TO = `0x${'11'.repeat(20)}`;
const BLOCK_HASH = `0x${'ab'.repeat(32)}`;

function b64(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return Buffer.from(raw).toString('base64url');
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

function signDoc(key, entries) {
  const head = entries[entries.length - 1].entry_hash;
  const claims = {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    entry_count: entries.length,
    head_hash: head,
    version: entries.length,
    seq: entries.length,
    narrowing: [],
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

const key = makeKey();
const other = makeKey();
const history = signDoc(key, [historyEntry(key, null)]);

function basePayload(over = {}) {
  const payment = {
    chain_id: 84532,
    tx_hash: TX,
    local_log_index: 1,
    amount: '1000000',
    pay_to: PAY_TO,
    ...(over.payment || {}),
  };
  const { payment: _pay, ...rest } = over;
  return {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment,
    finality: 'pending',
    cs2_leaf_hash: 'ee'.repeat(32),
    hour_start: HOUR,
    anchor_deadline: DEADLINE,
    iat: IAT,
    ...rest,
  };
}

function signStatement(signer, payload, headerOver = {}) {
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: signer.kid, ...headerOver };
  const input = `${b64(header)}.${b64(payload)}`;
  const signature = sign('sha256', Buffer.from(input), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

function envelopeFrom(payload, jws, over = {}) {
  return {
    schema: payload.schema,
    pending_id: payload.pending_id,
    state: payload.state,
    anchor_deadline: payload.anchor_deadline,
    verify_url: `https://example.test/receipt/${payload.pending_id}`,
    jws,
    ...over,
  };
}

function signedEnvelope(payloadOver = {}, headerOver = {}, envOver = {}) {
  const payload = basePayload(payloadOver);
  return envelopeFrom(payload, signStatement(key, payload, headerOver), envOver);
}

function options(extra = {}) {
  return {
    publicInput: true,
    trustedKids: [key.kid, other.kid],
    now: IAT,
    [TEST_SNAPSHOT]: { issuerHistory: { document: history, bytes: JSON.stringify(history) } },
    ...extra,
  };
}

async function runJson(doc, extra = {}) {
  return checkReceiptInput(typeof doc === 'string' ? doc : JSON.stringify(doc), options(extra));
}

function forbid(text) {
  assert.equal(/\bVALID\b/.test(text), false);
  assert.equal(text.includes('verified'), false);
}

test('statement alone before the deadline is exit 2 pending_anchor', async () => {
  const out = await runJson(signedEnvelope());
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'pending_anchor');
  assert.equal(out.lines[0], 'PENDING');
  assert.equal(out.verdict.deadline_passed, undefined);
  forbid(out.lines.join('\n'));
  assert.match(out.lines.join('\n'), /not checked, unsigned copy/);
});

test('statement alone after the deadline is exit 2 anchor_overdue', async () => {
  const out = await runJson(signedEnvelope(), { now: DEADLINE + 1 });
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'anchor_overdue');
  assert.equal(out.verdict.deadline_passed, true);
  assert.equal(out.lines[0], 'PENDING');
  forbid(out.lines.join('\n'));
  assert.doesNotMatch(out.lines.join('\n'), /invalid/i);
});

test('statement alone never returns exit 0 across the clock', async () => {
  const doc = signedEnvelope();
  const nows = [0, DEADLINE - 1, DEADLINE, DEADLINE + 1, 4_000_000_000];
  const reasons = [];
  for (const now of nows) {
    const out = await runJson(doc, { now });
    assert.equal(out.verdict.exit_code, 2);
    assert.notEqual(out.verdict.exit_code, 0);
    assert.notEqual(out.verdict.exit_code, 1);
    reasons.push(out.verdict.reason);
  }
  assert.deepEqual(reasons, [
    'pending_anchor',
    'pending_anchor',
    'pending_anchor',
    'anchor_overdue',
    'anchor_overdue',
  ]);
});

test('200 body and holder GET body carrying chit402_pending are the same statement', async () => {
  const pending = signedEnvelope();
  const paid = { id: 'chatcmpl-test', choices: [], chit402_pending: pending };
  const holder = {
    state: 'pending_anchor',
    finality: 'pending',
    pending_id: pending.pending_id,
    stage: 'awaiting_finality',
    chit402_pending: pending,
  };
  const paidOut = await runJson(paid);
  assert.equal(paidOut.verdict.exit_code, 2);
  assert.equal(paidOut.verdict.reason, 'pending_anchor');
  assert.match(paidOut.lines.join('\n'), /not checked \(unsigned\): id, choices/);
  const holderOut = await runJson(holder);
  assert.equal(holderOut.verdict.exit_code, 2);
  assert.equal(holderOut.verdict.reason, 'pending_anchor');
  assert.equal(holderOut.lines[0], 'PENDING');
  assert.match(holderOut.lines.join('\n'), /not checked \(unsigned\): state, finality, pending_id, stage/);
});

test('flipping a signed field breaks the signature', async () => {
  const payload = basePayload();
  const jws = signStatement(key, payload);
  for (const field of ['state', 'anchor_deadline', 'cs2_leaf_hash', 'hour_start', 'pending_id']) {
    const next = basePayload();
    if (field === 'state') next.state = 'released';
    if (field === 'anchor_deadline') next.anchor_deadline = DEADLINE + 5;
    if (field === 'cs2_leaf_hash') next.cs2_leaf_hash = 'ff'.repeat(32);
    if (field === 'hour_start') next.hour_start = HOUR + 3600;
    if (field === 'pending_id') next.pending_id = 'cd'.repeat(16);
    const [h, , s] = jws.split('.');
    const broken = `${h}.${b64(next)}.${s}`;
    const env = envelopeFrom(next, broken);
    const out = await runJson(env);
    assert.equal(out.verdict.exit_code, 1, field);
    assert.equal(out.verdict.reason, 'signature_invalid', field);
  }
});

test('flipping an envelope copy while leaving the jws is exit 1', async () => {
  for (const [field, value] of [['state', 'released'], ['anchor_deadline', DEADLINE + 9], ['pending_id', 'cd'.repeat(16)]]) {
    const env = signedEnvelope();
    env[field] = value;
    const out = await runJson(env);
    assert.equal(out.verdict.exit_code, 1, field);
    assert.equal(out.verdict.reason, 'pending_statement_invalid', field);
    assert.match(out.verdict.message, /envelope copy/);
  }
});

test('a stripped signature is exit 1', async () => {
  const env = signedEnvelope();
  const [h, p] = env.jws.split('.');
  env.jws = `${h}.${p}.${Buffer.from('short').toString('base64url')}`;
  const out = await runJson(env);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'signature_invalid');
});

test('an algorithm other than ES256 is exit 2 and never 0', async () => {
  for (const alg of ['none', 'RS256', 'ES384']) {
    const env = signedEnvelope({}, { alg });
    const out = await runJson(env);
    assert.equal(out.verdict.exit_code, 2, alg);
    assert.equal(out.verdict.reason, 'unsupported_alg', alg);
    assert.notEqual(out.verdict.exit_code, 0);
    assert.doesNotMatch(out.lines.join('\n'), /invalid/i);
  }
});

test('the pending slot refuses JWT, receipt typ, public typ, and a missing typ', async () => {
  for (const typ of ['JWT', 'chit402-receipt+jwt', 'chit402-public-receipt+jwt']) {
    const payload = basePayload();
    const header = { alg: 'ES256', typ, kid: key.kid };
    const input = `${b64(header)}.${b64(payload)}`;
    const signature = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
    const env = envelopeFrom(payload, `${input}.${signature.toString('base64url')}`);
    const out = await runJson(env);
    assert.equal(out.verdict.exit_code, 1, typ);
    assert.equal(out.verdict.reason, 'typ_mismatch', typ);
  }
  const payload = basePayload();
  const header = { alg: 'ES256', kid: key.kid };
  const input = `${b64(header)}.${b64(payload)}`;
  const signature = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  const missing = await runJson(envelopeFrom(payload, `${input}.${signature.toString('base64url')}`));
  assert.equal(missing.verdict.exit_code, 1);
  assert.notEqual(missing.verdict.exit_code, 0);
});

test('a forbidden, missing, reordered, or extra payload key is a schema violation', async () => {
  const forbidden = ['v', 'payload_version', 'task_id', 'receipt_id', 'epoch', 'root', 'anchor_status', 'payment_finality', 'from', 'log_head'];
  for (const field of forbidden) {
    const payload = basePayload({ [field]: field === 'v' ? 1 : 'no' });
    const out = await runJson(envelopeFrom(payload, signStatement(key, payload)));
    assert.equal(out.verdict.exit_code, 1, field);
    assert.equal(out.verdict.reason, 'pending_statement_invalid', field);
    assert.match(out.verdict.message, /must not carry/, field);
  }
  const missing = basePayload();
  delete missing.iat;
  const missingOut = await runJson(envelopeFrom(missing, signStatement(key, missing)));
  assert.equal(missingOut.verdict.exit_code, 1);
  assert.match(missingOut.verdict.message, /not the signed set/);
  const reordered = {
    iat: IAT,
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: basePayload().payment,
    finality: 'pending',
    cs2_leaf_hash: 'ee'.repeat(32),
    hour_start: HOUR,
    anchor_deadline: DEADLINE,
  };
  const orderOut = await runJson(envelopeFrom(reordered, signStatement(key, reordered)));
  assert.equal(orderOut.verdict.exit_code, 1);
  assert.match(orderOut.verdict.message, /not the signed set/);
  const extra = basePayload({ note: 'x' });
  const extraOut = await runJson(envelopeFrom(extra, signStatement(key, extra)));
  assert.equal(extraOut.verdict.exit_code, 1);
  assert.match(extraOut.verdict.message, /not the signed set/);
});

test('a kid that is not in history is exit 2', async () => {
  const stranger = makeKey();
  const payload = basePayload();
  const env = envelopeFrom(payload, signStatement(stranger, payload));
  const out = await runJson(env);
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'kid_not_in_history');
});

test('a kid outside its window at iat is exit 1 and does not inherit another window', async () => {
  const late = historyEntry(other, history.entries[0].entry_hash, { not_before: '2099-01-01T00:00:00.000Z' });
  const doc = signDoc(key, [history.entries[0], late]);
  const payload = basePayload();
  const env = envelopeFrom(payload, signStatement(other, payload));
  const out = await checkReceiptInput(JSON.stringify(env), {
    publicInput: true,
    trustedKids: [key.kid, other.kid],
    now: IAT,
    [TEST_SNAPSHOT]: { issuerHistory: { document: doc, bytes: JSON.stringify(doc) } },
  });
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'issued_before_not_before');
});

test('receipt, tree head, public attestation, and x402 slots refuse the pending typ', () => {
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: 'a'.repeat(43) };
  const jws = `${b64(header)}.${b64({ schema: 'chit402.cs2.pending.v1' })}.${Buffer.alloc(64, 7).toString('base64url')}`;
  for (const slot of ['receipt', 'treeHead', 'x402Receipt']) {
    const result = verifyIssuerJws(jws, key.publicJwk, { expectTyp: ISSUER_JWS_TYP[slot] });
    assert.equal(result.valid, false, slot);
    assert.equal(result.reason, 'typ_mismatch', slot);
  }
  const parsed = parsePublicAttestation(jws);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'typ_mismatch');
});

test('a duplicate key in the envelope or the signed payload fails closed', async () => {
  const env = signedEnvelope();
  const text = JSON.stringify(env).replace('"schema":', '"schema":"chit402.cs2.pending.v1","schema":');
  const outer = await runJson(text);
  assert.equal(outer.verdict.exit_code, 1);
  assert.equal(outer.verdict.reason, 'pending_statement_invalid');
  const payload = basePayload();
  const payloadJson = JSON.stringify(payload).replace('"state":', '"state":"pending_anchor","state":');
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: key.kid };
  const input = `${b64(header)}.${Buffer.from(payloadJson).toString('base64url')}`;
  const signature = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  const dup = envelopeFrom(payload, `${input}.${signature.toString('base64url')}`);
  const inner = await runJson(dup);
  assert.equal(inner.verdict.exit_code, 1);
  assert.equal(inner.verdict.reason, 'pending_statement_invalid');
});

test('unknown envelope keys do not change the verdict and are labeled not checked', async () => {
  const env = signedEnvelope({}, {}, { extra_note: 'left alone' });
  const out = await runJson(env);
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'pending_anchor');
  assert.match(out.lines.join('\n'), /not checked \(unsigned\): extra_note/);
});

test('statement alone does not fetch verify_url when the network is blocked', async () => {
  let hits = 0;
  let called = false;
  const server = createServer((_req, res) => {
    hits += 1;
    res.end('no');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const env = signedEnvelope();
  const originalUrl = `http://127.0.0.1:${port}/statement`;
  env.verify_url = originalUrl;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    called = true;
    return { url: 'https://example.test/fetched-copy' };
  };
  try {
    const out = await runJson(env);
    const text = out.lines.join('\n');
    assert.equal(out.verdict.exit_code, 2);
    assert.equal(out.verdict.reason, 'pending_anchor');
    assert.equal(hits, 0);
    assert.equal(called, false);
    assert.equal(text.includes(originalUrl), true);
    assert.equal(text.includes('fetched-copy'), false);
  } finally {
    globalThis.fetch = original;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the pending module does not import an HTTP client or name a Chit402 host', () => {
  const src = readFileSync(new URL('../src/pending-statement.ts', import.meta.url), 'utf8');
  assert.equal(src.includes("from 'node:http'"), false);
  assert.equal(src.includes('from "node:http"'), false);
  assert.equal(src.includes("from 'undici'"), false);
  assert.equal(src.includes('fetch('), false);
  assert.equal(src.includes('api.chit402.com'), false);
  assert.equal(src.includes('chit402.com'), false);
  assert.equal(src.includes('xfuel.app'), false);
});

test('a bare compact JWS is exit 2 with no stack trace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-'));
  const file = join(dir, 'statement.jws');
  writeFileSync(file, readFileSync(new URL('./fixtures/pending-goldens/bare-jws.txt', import.meta.url)));
  const proc = spawnSync(process.execPath, [CLI, file], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, BASE_RPC_URL: 'http://127.0.0.1:9/', SOLANA_RPC_URL: 'http://127.0.0.1:9/' },
  });
  assert.equal(proc.status, 2);
  assert.equal(proc.stderr, '');
  assert.match(proc.stdout, /Wrap it in the pending-statement envelope/);
  assert.doesNotMatch(proc.stderr, /at /);
  assert.doesNotMatch(proc.stdout, /Unexpected error/);
  assert.notEqual(proc.status, 0);
});

test('flag-off 202 hold stays could-not-check', () => {
  const file = fileURLToPath(new URL('./fixtures/pending-goldens/hold-202.json', import.meta.url));
  const proc = spawnSync(process.execPath, [CLI, file, '--json'], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, BASE_RPC_URL: 'http://127.0.0.1:9/', SOLANA_RPC_URL: 'http://127.0.0.1:9/' },
  });
  assert.equal(proc.status, 2);
  const body = JSON.parse(proc.stdout);
  assert.equal(body.reason, 'signed_receipt_unavailable');
  assert.equal(body.exit_code, 2);
});

function listen(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* throw path */ }
      const result = handler(body.method, body.params, req);
      if (result === 'throw') {
        res.end('not-json');
        return;
      }
      res.setHeader('content-type', 'application/json');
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

function chain(over = {}) {
  const time = over.timestamp ?? BLOCK_TIME;
  const canon = over.canonHash ?? BLOCK_HASH;
  const payBlock = over.payBlock ?? '0x64';
  const finalized = over.finalized ?? '0x6e';
  return (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (over.nullReceipt && method === 'eth_getTransactionReceipt') return null;
    if (over.throw && method === 'eth_getTransactionReceipt') return 'throw';
    // A swallowed throw must not fall through to a null later call. These
    // answers match only the object a throw-to-success mutant would invent.
    if (over.throw && method === 'eth_getBlockByHash') {
      return { number: '0x1', timestamp: `0x${BLOCK_TIME.toString(16)}`, hash: `0x${'11'.repeat(32)}` };
    }
    if (over.throw && method === 'eth_getBlockByNumber' && params[0] === '0x1') {
      return { number: '0x1', hash: `0x${'11'.repeat(32)}`, timestamp: `0x${BLOCK_TIME.toString(16)}` };
    }
    if (over.throw && method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
      return { number: '0x6e', hash: `0x${'ab'.repeat(32)}` };
    }
    if (over.throw) return null;
    if (method === 'eth_getTransactionReceipt' && params[0] === TX) {
      const row = { blockHash: over.receiptHash ?? BLOCK_HASH, blockNumber: payBlock, status: '0x1' };
      if (over.extra) row.extra = over.extra;
      return row;
    }
    if (method === 'eth_getBlockByHash') {
      const row = { number: payBlock, hash: BLOCK_HASH };
      if (!over.noTimestamp) row.timestamp = `0x${time.toString(16)}`;
      if (over.extra) row.extra = over.extra;
      return row;
    }
    if (method === 'eth_getBlockByNumber' && params[0] === payBlock) {
      return { number: payBlock, hash: canon, timestamp: `0x${time.toString(16)}` };
    }
    if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') {
      return { number: finalized, hash: `0x${'ab'.repeat(32)}` };
    }
    if (method === 'eth_getBlockByNumber' && String(params[0]).toLowerCase() === '0x6e') {
      return { number: '0x6e', hash: over.finalHash ?? `0x${'ab'.repeat(32)}` };
    }
    return null;
  };
}

function releasedWith(lineHex) {
  return {
    v: 13,
    schema: 'chit402.cs2.receipt.v1',
    id: '12'.repeat(16),
    line: lineHex,
  };
}

function realLine() {
  return pairFacts().line;
}

test('leaf mismatch and a plain sha256 line hash are exit 1', async () => {
  const line = Buffer.from(realLine(), 'hex');
  const hashed = leafHash(line);
  assert.equal(hashed.ok, true);
  const leaf = Buffer.from(hashed.hash).toString('hex');
  const flipped = `${leaf.slice(0, -1)}${leaf.endsWith('a') ? 'b' : 'a'}`;
  const plain = createHash('sha256').update(line).digest('hex');
  assert.notEqual(plain, leaf);
  const server = await listen(chain());
  try {
    const urls = [server.url, server.url.replace('127.0.0.1', '127.0.0.2')];
    for (const cs2_leaf_hash of [flipped, plain]) {
      const env = signedEnvelope({ cs2_leaf_hash });
      const out = await runJson(env, {
        releasedText: JSON.stringify(releasedWith(line.toString('hex'))),
        rpcUrls: urls,
      });
      assert.equal(out.verdict.exit_code, 1);
      assert.equal(out.verdict.reason, 'leaf_mismatch');
    }
    const prefixed = await runJson(matchingStatement({ hour_start: HOUR + 3600, iat: HOUR + 3660 }), {
      releasedText: JSON.stringify(releasedWith(`0x${line.toString('hex')}`)),
      rpcUrls: urls,
    });
    assert.equal(prefixed.verdict.exit_code, 1);
    assert.equal(prefixed.verdict.reason, 'hour_start_mismatch');
  } finally {
    await server.close();
  }
});

test('hour_start off by an hour and within the hour but not the floor are exit 1', async () => {
  const line = realLine();
  const server = await listen(chain());
  try {
    const urls = [server.url, server.url.replace('127.0.0.1', '127.0.0.2')];
    for (const hour_start of [HOUR + 3600, BLOCK_TIME]) {
      const env = matchingStatement({ hour_start, iat: hour_start });
      const out = await runJson(env, {
        releasedText: JSON.stringify(releasedWith(line)),
        rpcUrls: urls,
      });
      assert.equal(out.verdict.exit_code, 1, String(hour_start));
      assert.equal(out.verdict.reason, 'hour_start_mismatch', String(hour_start));
    }
  } finally {
    await server.close();
  }
});

test('a reorged payment is exit 1', async () => {
  const line = realLine();
  const server = await listen(chain({ canonHash: `0x${'ff'.repeat(32)}` }));
  try {
    const urls = [server.url, server.url.replace('127.0.0.1', '127.0.0.2')];
    const env = matchingStatement();
    const out = await runJson(env, {
      releasedText: JSON.stringify(releasedWith(line)),
      rpcUrls: urls,
    });
    assert.equal(out.verdict.exit_code, 1);
    assert.equal(out.verdict.reason, 'reorged');
    assert.match(out.verdict.message, /lost or moved/);
    assert.doesNotMatch(out.verdict.message, /not found/);
  } finally {
    await server.close();
  }
});

test('a released pair is exit 0 and a late anchor stays exit 0 with anchored_late', async () => {
  const facts = pairFacts();
  const payload = {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: {
      chain_id: 84532,
      tx_hash: facts.tx,
      local_log_index: 1,
      amount: facts.amount,
      pay_to: facts.payTo,
    },
    finality: 'pending',
    cs2_leaf_hash: facts.leaf,
    hour_start: facts.hour,
    anchor_deadline: facts.deadline,
    iat: facts.hour + 60,
  };
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: facts.signer.kid };
  const input = `${b64(header)}.${b64(payload)}`;
  const signature = sign('sha256', Buffer.from(input), { key: facts.signer.privateKey, dsaEncoding: 'ieee-p1363' });
  const env = {
    schema: payload.schema,
    pending_id: payload.pending_id,
    state: payload.state,
    anchor_deadline: payload.anchor_deadline,
    verify_url: `https://example.test/receipt/${payload.pending_id}`,
    jws: `${input}.${signature.toString('base64url')}`,
  };
  const onTime = await runReleasedPair(JSON.stringify(env), facts.hour + 3600, facts.hour);
  assert.equal(onTime.verdict.exit_code, 0);
  assert.equal(onTime.lines[0], 'PAYMENT PROVEN');
  assert.equal(onTime.verdict.anchored_late, undefined);
  const late = await runReleasedPair(JSON.stringify(env), facts.deadline + 1, facts.hour);
  assert.equal(late.verdict.exit_code, 0);
  assert.equal(late.verdict.anchored_late, true);
  assert.match(late.lines.join('\n'), /after the signed deadline/);
  assert.equal(late.lines[0], 'PAYMENT PROVEN');
  const onDeadline = await runReleasedPair(JSON.stringify(env), facts.deadline, facts.hour);
  assert.equal(onDeadline.verdict.exit_code, 0);
  assert.equal(onDeadline.verdict.anchored_late, undefined);
});

test('an RPC null or throw does not pass', async () => {
  const line = realLine();
  const env = matchingStatement();
  const released = JSON.stringify(releasedWith(line));
  const silent = await listen(chain({ nullReceipt: true }));
  const seen = [];
  const broken = await listen((method, params) => {
    seen.push(method);
    return chain({ throw: true })(method, params);
  });
  try {
    const nullUrls = [silent.url, silent.url.replace('127.0.0.1', '127.0.0.2')];
    const dropped = await runJson(env, { releasedText: released, rpcUrls: nullUrls });
    assert.equal(dropped.verdict.exit_code, 1);
    assert.equal(dropped.verdict.reason, 'tx_not_found');
    assert.match(dropped.verdict.message, /not found/);
    assert.doesNotMatch(dropped.verdict.message, /lost or moved/);
    assert.notEqual(dropped.verdict.reason, 'reorged');
    const throwUrls = [broken.url, broken.url.replace('127.0.0.1', '127.0.0.2')];
    const thrown = await runJson(env, { releasedText: released, rpcUrls: throwUrls });
    assert.equal(thrown.verdict.exit_code, 2);
    assert.equal(thrown.verdict.reason, 'rpc_unreachable');
    assert.equal(seen.includes('eth_getBlockByHash'), false);
    assert.notEqual(thrown.verdict.exit_code, 0);
  } finally {
    await silent.close();
    await broken.close();
  }
});

function sceneStatement(over = {}) {
  const facts = pairFacts();
  const { payment: paymentOver, ...rest } = over;
  const payload = {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: {
      chain_id: 84532,
      tx_hash: facts.tx,
      local_log_index: 1,
      amount: facts.amount,
      pay_to: facts.payTo,
      ...(paymentOver || {}),
    },
    finality: 'pending',
    cs2_leaf_hash: facts.leaf,
    hour_start: facts.hour,
    anchor_deadline: facts.deadline,
    iat: facts.hour + 60,
    ...rest,
  };
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: facts.signer.kid };
  const input = `${b64(header)}.${b64(payload)}`;
  const signature = sign('sha256', Buffer.from(input), { key: facts.signer.privateKey, dsaEncoding: 'ieee-p1363' });
  return {
    schema: payload.schema,
    pending_id: payload.pending_id,
    state: payload.state,
    anchor_deadline: payload.anchor_deadline,
    verify_url: `https://example.test/receipt/${payload.pending_id}`,
    jws: `${input}.${signature.toString('base64url')}`,
  };
}

function matchingStatement(over = {}) {
  const facts = pairFacts();
  const { payment: paymentOver, ...rest } = over;
  return signedEnvelope({
    cs2_leaf_hash: facts.leaf,
    hour_start: facts.hour,
    anchor_deadline: facts.deadline,
    payment: {
      tx_hash: facts.tx,
      pay_to: facts.payTo,
      amount: facts.amount,
      ...(paymentOver || {}),
    },
    ...rest,
  });
}

test('payment RPC urls are injected by the test and not read from a comma BASE_RPC_URL', async () => {
  const server = await listen(chain({ canonHash: `0x${'ff'.repeat(32)}` }));
  try {
    const urls = [server.url, server.url.replace('127.0.0.1', '127.0.0.2')];
    const released = JSON.stringify(releasedWith(realLine()));
    const injected = await runJson(matchingStatement(), { releasedText: released, rpcUrls: urls });
    assert.equal(injected.verdict.exit_code, 1);
    assert.equal(injected.verdict.reason, 'reorged');
    const fromEnv = await runJson(matchingStatement(), {
      releasedText: released,
      env: { BASE_RPC_URL: urls.join(',') },
    });
    assert.equal(fromEnv.verdict.exit_code, 2);
    assert.notEqual(fromEnv.verdict.reason, 'reorged');
  } finally {
    await server.close();
  }
});

test('one RPC URL is exit 2 and two servers that disagree do not pass', async () => {
  const line = realLine();
  const env = matchingStatement();
  const released = JSON.stringify(releasedWith(line));
  const one = await listen(chain());
  const other = await listen((method, params) => (method === 'eth_chainId' ? '0x1' : chain()(method, params)));
  try {
    const single = await runJson(env, { releasedText: released, rpcUrls: [one.url] });
    assert.equal(single.verdict.exit_code, 2);
    assert.equal(single.verdict.reason, 'rpc_unconfigured');
    assert.match(single.verdict.message, /payment chain/);
    const split = await runJson(env, { releasedText: released, rpcUrls: [one.url, other.url] });
    assert.equal(split.verdict.exit_code, 2);
    assert.equal(split.verdict.reason, 'rpc_disagreement');
    assert.notEqual(split.verdict.exit_code, 0);
  } finally {
    await one.close();
    await other.close();
  }
});

test('extra fields and finalized heads one block apart are not an RPC disagreement', async () => {
  const line = realLine();
  const env = matchingStatement();
  const released = JSON.stringify(releasedWith(line));
  const low = await listen(chain({ extra: 'a', finalized: '0x6e' }));
  const high = await listen(chain({ extra: 'b', finalized: '0x6f' }));
  try {
    const out = await runJson(env, { releasedText: released, rpcUrls: [low.url, high.url] });
    assert.equal(out.verdict.exit_code, 1);
    assert.equal(out.verdict.reason, 'bad_receipt');
    assert.notEqual(out.verdict.reason, 'rpc_disagreement');
  } finally {
    await low.close();
    await high.close();
  }
});

test('a payment block above the finalized head is exit 2', async () => {
  const env = matchingStatement();
  const released = JSON.stringify(releasedWith(realLine()));
  const server = await listen(chain({ payBlock: '0x70' }));
  try {
    const urls = [server.url, server.url.replace('127.0.0.1', '127.0.0.2')];
    const out = await runJson(env, { releasedText: released, rpcUrls: urls });
    assert.equal(out.verdict.exit_code, 2);
    assert.equal(out.verdict.reason, 'block_not_final');
  } finally {
    await server.close();
  }
});

test('a missing payment block timestamp is exit 2', async () => {
  const env = matchingStatement();
  const released = JSON.stringify(releasedWith(realLine()));
  const server = await listen(chain({ noTimestamp: true }));
  try {
    const urls = [server.url, server.url.replace('127.0.0.1', '127.0.0.2')];
    const out = await runJson(env, { releasedText: released, rpcUrls: urls });
    assert.equal(out.verdict.exit_code, 2);
    assert.notEqual(out.verdict.exit_code, 0);
    assert.notEqual(out.verdict.reason, 'reorged');
  } finally {
    await server.close();
  }
});

test('one null receipt and one real receipt is exit 2', async () => {
  const env = matchingStatement();
  const released = JSON.stringify(releasedWith(realLine()));
  const good = await listen(chain());
  const silent = await listen(chain({ nullReceipt: true }));
  try {
    const out = await runJson(env, { releasedText: released, rpcUrls: [good.url, silent.url] });
    assert.equal(out.verdict.exit_code, 2);
    assert.equal(out.verdict.reason, 'rpc_unreachable');
  } finally {
    await good.close();
    await silent.close();
  }
});

test('a statement payment that differs from the released line is exit 1', async () => {
  const facts = pairFacts();
  const released = JSON.stringify(releasedWith(facts.line));
  const flipped = `${facts.tx.slice(0, -1)}${facts.tx.endsWith('a') ? 'b' : 'a'}`;
  const payTo = `${facts.payTo.slice(0, -1)}${facts.payTo.endsWith('a') ? 'b' : 'a'}`;
  const cases = [
    { payment: { tx_hash: flipped } },
    { payment: { chain_id: 8453 } },
    { payment: { amount: '1000001' } },
    { payment: { pay_to: payTo } },
    { payment: { local_log_index: 7 } },
  ];
  for (const over of cases) {
    const out = await runJson(matchingStatement(over), { releasedText: released });
    assert.equal(out.verdict.exit_code, 1, JSON.stringify(over));
    assert.equal(out.verdict.reason, 'pending_statement_invalid', JSON.stringify(over));
    assert.match(out.verdict.message, /payment does not match/);
  }
  const { paymentOffsets, LAYOUT } = await import(new URL('../../cs2-core/line/index.mjs', import.meta.url));
  const fields = paymentOffsets();
  const valueField = fields.find((field) => field[0] === 'value');
  const bytes = Buffer.from(facts.line, 'hex');
  const wide = 9007199254740993n;
  const encoded = Buffer.alloc(valueField[2]);
  let rest = wide;
  for (let i = encoded.length - 1; i >= 0; i -= 1) {
    encoded[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  encoded.copy(bytes, LAYOUT.payment + valueField[1]);
  const hashed = leafHash(bytes);
  assert.equal(hashed.ok, true);
  const edge = await runJson(matchingStatement({
    cs2_leaf_hash: Buffer.from(hashed.hash).toString('hex'),
    payment: { amount: '9007199254740992' },
  }), { releasedText: JSON.stringify(releasedWith(bytes.toString('hex'))) });
  assert.equal(edge.verdict.exit_code, 1);
  assert.equal(edge.verdict.reason, 'pending_statement_invalid');
  assert.match(edge.verdict.message, /payment does not match/);
});

test('a released receipt that fails on its own keeps that exit', async () => {
  const facts = pairFacts();
  const env = sceneStatement();
  const broken = await openPairRpc(facts.deadline, { breakCall: true });
  try {
    const kept2 = await runJson(env, { ...pairAuthority(), releasedText: broken.receiptText, rpcUrls: broken.urls, now: facts.hour });
    assert.equal(kept2.verdict.exit_code, 2);
    assert.notEqual(kept2.verdict.exit_code, 0);
  } finally {
    await broken.close();
  }
  const rpc = await openPairRpc(facts.deadline);
  try {
    const doc = JSON.parse(rpc.receiptText);
    doc.root = `${doc.root.slice(0, -1)}${doc.root.endsWith('a') ? 'b' : 'a'}`;
    const kept1 = await runJson(env, { ...pairAuthority(), releasedText: JSON.stringify(doc), rpcUrls: rpc.urls, now: facts.hour });
    assert.equal(kept1.verdict.exit_code, 1);
    assert.notEqual(kept1.verdict.exit_code, 0);
  } finally {
    await rpc.close();
  }
});

test('an anchor deadline earlier than iat is exit 1', async () => {
  const out = await runJson(signedEnvelope({ anchor_deadline: IAT - 1 }));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'pending_statement_invalid');
  assert.notEqual(out.verdict.exit_code, 0);
  assert.notEqual(out.verdict.exit_code, 2);
});

test('signed fields that break the statement rules are exit 1', async () => {
  const cases = [
    { state: 'released' },
    { pending_id: 'zz' },
    { finality: 'soft' },
    { payment: { tx_hash: '0xzz' } },
    { payment: { amount: '1.5' } },
    { payment: { chain_id: '84532' } },
    { hour_start: 1.5 },
    { hour_start: -1 },
    { iat: -5 },
    { anchor_deadline: IAT - 1 },
    { hour_start: IAT + 1 },
    { anchor_deadline: HOUR + 7199 },
  ];
  for (const over of cases) {
    const out = await runJson(signedEnvelope(over));
    assert.equal(out.verdict.exit_code, 1, JSON.stringify(over));
    assert.equal(out.verdict.reason, 'pending_statement_invalid', JSON.stringify(over));
    assert.match(out.verdict.message, /signed statement rules|must not carry|signed set/);
  }
});

test('an extra JOSE header key, a bad header encoding, and a duplicate header key are exit 1', async () => {
  const extra = await runJson(signedEnvelope({}, { x: 1 }));
  assert.equal(extra.verdict.exit_code, 1);
  assert.equal(extra.verdict.reason, 'pending_statement_invalid');
  const padded = signedEnvelope();
  const parts = padded.jws.split('.');
  parts[0] = `${parts[0]}=`;
  padded.jws = parts.join('.');
  const bad = await runJson(padded);
  assert.equal(bad.verdict.exit_code, 1);
  assert.equal(bad.verdict.reason, 'pending_statement_invalid');
  const payload = basePayload();
  const headerJson = `{"alg":"ES256","typ":"chit402-pending-anchor+jwt","kid":${JSON.stringify(key.kid)},"alg":"none"}`;
  const dup = envelopeFrom(payload, `${Buffer.from(headerJson).toString('base64url')}.${b64(payload)}.${'A'.repeat(86)}`);
  const dupOut = await runJson(dup);
  assert.equal(dupOut.verdict.exit_code, 1);
  assert.match(dupOut.verdict.message, /duplicate field/);
});

test('an altered signature string is exit 1', async () => {
  const env = signedEnvelope();
  const parts = env.jws.split('.');
  parts[2] = `${parts[2].slice(0, -1)}${parts[2].endsWith('A') ? 'B' : 'A'}`;
  env.jws = parts.join('.');
  const out = await runJson(env);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'signature_invalid');
  assert.match(out.verdict.message, /does not check/);
});

test('a bare JWS is exit 2 from the library and from stdin', async () => {
  const jws = signStatement(key, basePayload());
  const lib = await checkReceiptInput(jws, options());
  assert.equal(lib.verdict.exit_code, 2);
  assert.match(lib.verdict.message, /bare signature/);
  assert.notEqual(lib.verdict.exit_code, 0);
  const cli = spawnSync(process.execPath, [CLI, '-', '--json'], { input: `${jws}\n`, encoding: 'utf8' });
  assert.equal(cli.status, 2);
  const body = JSON.parse(cli.stdout);
  assert.equal(body.exit_code, 2);
  assert.match(body.message, /bare signature/);
  assert.equal(String(cli.stderr).includes('Unexpected error'), false);
});

test('unsigned copies cannot forge a verdict line', async () => {
  const env = signedEnvelope({}, {}, {
    verify_url: `https://example.test/\nPAYMENT PROVEN\r\nVERIFIED/${'p'.repeat(240)}`,
    '\nVERIFIED': '1',
  });
  const out = await runJson(env);
  assert.equal(out.lines[0], 'PENDING');
  assert.equal(out.verdict.exit_code, 2);
  for (const line of out.lines) {
    assert.equal(/[\u0000-\u001f\u007f]/.test(line), false);
    assert.notEqual(line, 'PAYMENT PROVEN');
    assert.notEqual(line, 'VERIFIED');
  }
  const shown = out.lines.find((line) => line.startsWith('verify_url'));
  assert.equal(typeof shown, 'string');
  assert.equal(shown.includes('PAYMENT PROVEN'), true);
  assert.equal(shown.length < 280, true);
});

test('unsigned copies drop C1 controls and Unicode line separators', async () => {
  const env = signedEnvelope({}, {}, {
    verify_url: 'https://example.test/\u0085\u009f\u2028PAYMENT PROVEN\u2029VERIFIED',
  });
  const out = await runJson(env);
  assert.equal(out.lines[0], 'PENDING');
  const text = out.lines.join('\n');
  assert.equal(/[\u0080-\u009f\u2028\u2029]/.test(text), false);
  assert.equal(out.lines.includes('PAYMENT PROVEN'), false);
  assert.equal(out.lines.includes('VERIFIED'), false);
  assert.match(text, /PAYMENT PROVEN/);
});

test('a missing or unreadable released file is exit 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pending-released-'));
  const missing = await runJson(signedEnvelope(), { releasedPath: join(dir, 'missing.json') });
  assert.equal(missing.verdict.exit_code, 2);
  assert.equal(missing.verdict.reason, 'could_not_check');
  assert.match(missing.verdict.message, /could not be read/);
  assert.doesNotMatch(missing.verdict.message, /invalid/i);
  const unreadable = await runJson(signedEnvelope(), { releasedPath: dir });
  assert.equal(unreadable.verdict.exit_code, 2);
  assert.match(unreadable.verdict.message, /could not be read/);
  const notJson = await runJson(signedEnvelope(), { releasedText: '{' });
  assert.equal(notJson.verdict.exit_code, 2);
  assert.match(notJson.verdict.message, /not a v13 receipt/);
});

test('RPC providers that disagree on one decision field are exit 2', async () => {
  const released = JSON.stringify(releasedWith(realLine()));
  const env = matchingStatement();
  const otherHash = `0x${'ff'.repeat(32)}`;
  const canonA = await listen(chain());
  const canonB = await listen(chain({ canonHash: otherHash }));
  const receiptA = await listen(chain());
  const receiptB = await listen(chain({ receiptHash: otherHash }));
  const finA = await listen(chain());
  const finB = await listen(chain({ finalHash: otherHash }));
  try {
    const canon = await runJson(env, { releasedText: released, rpcUrls: [canonA.url, canonB.url] });
    assert.equal(canon.verdict.exit_code, 2);
    assert.equal(canon.verdict.reason, 'rpc_disagreement');
    const receipt = await runJson(env, { releasedText: released, rpcUrls: [receiptA.url, receiptB.url] });
    assert.equal(receipt.verdict.exit_code, 2);
    assert.equal(receipt.verdict.reason, 'rpc_disagreement');
    const fin = await runJson(env, { releasedText: released, rpcUrls: [finA.url, finB.url] });
    assert.equal(fin.verdict.exit_code, 2);
    assert.equal(fin.verdict.reason, 'rpc_disagreement');
  } finally {
    await canonA.close();
    await canonB.close();
    await receiptA.close();
    await receiptB.close();
    await finA.close();
    await finB.close();
  }
});

test('an unreachable eth_chainId is exit 2 before the receipt is read', async () => {
  const seen = [];
  const good = await listen((method, params) => {
    seen.push(method);
    return chain()(method, params);
  });
  const dead = await listen((method) => (method === 'eth_chainId' ? 'throw' : chain()(method, [])));
  try {
    const out = await runJson(matchingStatement(), {
      releasedText: JSON.stringify(releasedWith(realLine())),
      rpcUrls: [good.url, dead.url],
    });
    assert.equal(out.verdict.exit_code, 2);
    assert.equal(out.verdict.reason, 'rpc_unreachable');
    assert.equal(seen.includes('eth_getTransactionReceipt'), false);
  } finally {
    await good.close();
    await dead.close();
  }
});

test('the anchor block is read from the receipt RPC plan', async () => {
  const facts = pairFacts();
  let decoyHits = 0;
  const decoy = await listen(() => {
    decoyHits += 1;
    return 'throw';
  });
  const rpc = await openPairRpc(facts.hour + 3600);
  try {
    const out = await runJson(sceneStatement(), {
      ...pairAuthority(),
      releasedText: rpc.receiptText,
      rpcUrl: decoy.url,
      rpcUrls: rpc.urls,
      now: facts.hour,
    });
    assert.equal(out.verdict.exit_code, 0);
    assert.equal(out.lines[0], 'PAYMENT PROVEN');
    const asked = rpc.seen.some((call) => call.method === 'eth_getBlockByNumber' && String(call.params[0]).toLowerCase() === '0x69');
    assert.equal(asked, true);
    assert.equal(decoyHits, 0);
  } finally {
    await rpc.close();
    await decoy.close();
  }
});

test('a JWS that differs only in base64url padding bits is rejected', async () => {
  const env = signedEnvelope();
  const parts = env.jws.split('.');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const index = parts.findIndex((part) => part.length % 4 === 2 || part.length % 4 === 3);
  assert.equal(index >= 0, true);
  const part = parts[index];
  const last = part[part.length - 1];
  const flipped = alphabet[alphabet.indexOf(last) ^ 1];
  assert.notEqual(flipped, last);
  parts[index] = `${part.slice(0, -1)}${flipped}`;
  const sameBytes = Buffer.from(parts[index], 'base64url').equals(Buffer.from(part, 'base64url'));
  assert.equal(sameBytes, true);
  env.jws = parts.join('.');
  const out = await runJson(env);
  assert.equal(out.verdict.exit_code, 1);
  assert.notEqual(out.verdict.exit_code, 2);
  assert.notEqual(out.verdict.exit_code, 0);
});

test('a bare JWS with the pending typ and a different schema is exit 2', async () => {
  const payload = { schema: 'chit402.cs2.receipt.v1', state: 'pending_anchor' };
  const jws = signStatement(key, payload);
  const out = await checkReceiptInput(jws, options());
  assert.equal(out.verdict.exit_code, 2);
  assert.match(out.verdict.message, /bare signature/);
  assert.notEqual(out.verdict.exit_code, 0);
  assert.notEqual(out.verdict.exit_code, 1);
});

test('a non-integer now is exit 2', async () => {
  const out = await runJson(signedEnvelope(), { now: 1.5 });
  assert.equal(out.verdict.exit_code, 2);
  assert.match(out.verdict.message, /clock/);
  assert.notEqual(out.verdict.reason, 'pending_anchor');
  assert.notEqual(out.verdict.exit_code, 0);
});

test('a malformed released line is bad_receipt', async () => {
  const receipt = releasedWith('abcd');
  const out = await runJson(matchingStatement(), { releasedText: JSON.stringify(receipt) });
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.notEqual(out.verdict.reason, 'leaf_mismatch');
});

test('the CLI reads --released on a pair and rejects a missing value', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.deadline);
  const dir = mkdtempSync(join(tmpdir(), 'pending-cli-'));
  const statement = join(dir, 'statement.json');
  const receipt = join(dir, 'receipt.json');
  writeFileSync(statement, JSON.stringify(sceneStatement()));
  writeFileSync(receipt, rpc.receiptText);
  try {
    const linked = await runJson(readFileSync(statement, 'utf8'), {
      ...pairAuthority(),
      releasedPath: receipt,
      rpcUrls: rpc.urls,
      now: facts.hour,
    });
    assert.equal(linked.verdict.exit_code, 0);
    assert.equal(linked.lines[0], 'PAYMENT PROVEN');
    const none = spawnSync(process.execPath, [CLI, statement, '--released', '--json'], { encoding: 'utf8' });
    assert.equal(none.status, 2);
    assert.match(`${none.stdout}${none.stderr}`, /--released needs a file/);
    const gone = spawnSync(process.execPath, [CLI, statement, '--released', join(dir, 'missing.json'), '--json'], { encoding: 'utf8' });
    assert.equal(gone.status, 2);
    assert.equal(String(gone.stderr).includes('Unexpected error'), false);
    const history = join(dir, 'history.json');
    writeFileSync(history, JSON.stringify(pairFacts().doc));
    const preload = fileURLToPath(new URL('./pending-cli-preload.cjs', import.meta.url));
    const cliEnv = {
      ...process.env,
      NODE_ENV: 'test',
      CHIT402_TEST_HISTORY_FILE: history,
      CHIT402_TEST_KID: pairFacts().signer.kid,
      BASE_RPC_URL: rpc.urls.join(','),
    };
    const badLine = JSON.parse(rpc.receiptText);
    badLine.line = 'abcd';
    const badPath = join(dir, 'bad-line.json');
    writeFileSync(badPath, JSON.stringify(badLine));
    const bad = spawnSync(process.execPath, ['--require', preload, CLI, statement, '--released', badPath, '--json'], {
      encoding: 'utf8',
      env: cliEnv,
    });
    assert.equal(bad.status, 1);
    const badBody = JSON.parse(bad.stdout);
    assert.equal(badBody.exit_code, 1);
    assert.equal(badBody.reason, 'bad_receipt');
    assert.notEqual(badBody.reason, 'kid_not_in_history');
    assert.equal(String(bad.stderr).includes('Unexpected error'), false);
    const probe = spawnSync(process.execPath, ['-e', 'fetch(process.argv[1], { method: "POST", headers: { "content-type": "application/json" }, body: "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"eth_chainId\\",\\"params\\":[]}", signal: AbortSignal.timeout(1500) }).then(() => console.log("up")).catch(() => console.log("down"))', rpc.urls[0]], {
      encoding: 'utf8',
      timeout: 4000,
    });
    let status;
    let stdout;
    let stderr = '';
    if (String(probe.stdout).includes('up')) {
      const pair = spawnSync(process.execPath, ['--require', preload, CLI, statement, '--released', receipt, '--json'], {
        encoding: 'utf8',
        env: cliEnv,
      });
      status = pair.status;
      stdout = pair.stdout;
      stderr = String(pair.stderr);
    } else {
      const worker = new Worker(fileURLToPath(new URL('./pending-cli-worker.mjs', import.meta.url)), {
        workerData: {
          cli: CLI,
          preload,
          args: [statement, '--released', receipt, '--json'],
          env: cliEnv,
        },
      });
      const pair = await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });
      status = pair.code;
      stdout = pair.stdout;
    }
    assert.equal(status, 0);
    const body = JSON.parse(stdout);
    assert.equal(body.exit_code, 0);
    assert.notEqual(body.reason, 'kid_not_in_history');
    assert.notEqual(body.reason, 'bad_receipt');
    assert.equal(stderr.includes('Unexpected error'), false);
  } finally {
    await rpc.close();
  }
});

test('a v13 receipt with an unsigned chit402_pending key keeps its own exit', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.deadline);
  try {
    const receipt = JSON.parse(rpc.receiptText);
    receipt.chit402_pending = {
      schema: 'chit402.cs2.pending.v1',
      pending_id: 'ab'.repeat(16),
      state: 'pending_anchor',
    };
    const out = await runJson(receipt, { ...pairAuthority(), rpcUrls: rpc.urls, now: facts.hour });
    assert.equal(out.verdict.exit_code, 0);
    assert.equal(out.lines[0], 'PAYMENT PROVEN');
    assert.equal(out.lines.includes('not checked (unsigned): chit402_pending'), true);
    const warned = await runJson(receipt, { ...pairAuthority(), rpcUrls: rpc.urls, now: facts.hour, releasedPath: join(tmpdir(), 'unused-released.json') });
    assert.equal(warned.verdict.exit_code, 0);
    assert.match(warned.lines.join('\n'), /--released was ignored/);
  } finally {
    await rpc.close();
  }
});

test('a public shell signed as a pending statement says the type is not a receipt', async () => {
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: 'a'.repeat(43) };
  const jws = `${b64(header)}.${b64({ schema: 'chit402.cs2.pending.v1' })}.${Buffer.alloc(64, 7).toString('base64url')}`;
  const out = await runJson({ public_attestation: { jws } });
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'typ_mismatch');
  assert.match(out.verdict.message, /different document type/);
});
