/**
 * Served-record goldens captured from unmodified main.
 * Byte compares are un-normalized.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeLine, LAYOUT } from '../../../packages/cs2-core/line/index.mjs';
import { SAMPLE } from '../../../packages/cs2-core/line/sample.mjs';
import { acceptCoreLine } from '../../chit-sealer/lines.js';
import { bookLeaf, noteServedFields, openIntake, readIntakeLeaves, setHouseIntakeDir, updateLeaf } from '../../chit-store/intake.js';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';
delete process.env.PENDING_STATEMENT_ENABLED;
delete process.env.SERVED_LEGACY_ENABLED;
delete process.env.ISSUER_ROOT_ENABLED;

const FIX = new URL('./fixtures/served-record/', import.meta.url);

function golden(name) {
  return readFileSync(new URL(name, FIX));
}

function fixedTask() {
  const hash = `0x${'cd'.repeat(32)}`;
  return {
    taskId: 'xfuel-served-golden-0001',
    status: 'completed',
    createdAt: '2026-01-15T00:00:00.000Z',
    updatedAt: '2026-01-15T00:00:00.000Z',
    intent: {
      type: 'inference_request',
      paymentRail: 'usdc',
      paymentRef: `base:0x${'ab'.repeat(32)}`,
      amount: '2000',
      modelId: 'theta/qwen3',
    },
    meta: {
      payerWallet: '0x1111111111111111111111111111111111111111',
      payTo: '0x2222222222222222222222222222222222222222',
      provider: 'theta-edgecloud',
      chain: 'base',
    },
    outputHash: hash,
    result: {
      provider: 'theta-edgecloud',
      model: 'theta/qwen3',
      outputHash: hash,
      content_hash: hash,
    },
  };
}

const { splitCompletionPieces, streamContentPieces, applyServedSaltHeader } = await import('../src/openai-gateway.js');
const {
  rfc8785Bytes, canonicalServedBody, digestServed, buildServedRecord, houseBindingId, servedRecordShape,
  SERVED_FORM, SERVED_HEADER,
} = await import('../src/served-record.js');

function independentDigest(salt, bindingId, canonical, domain = 'chit402-served/v1') {
  const id = Buffer.from(bindingId, 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(canonical.length));
  return createHash('sha256')
    .update(Buffer.from(domain, 'ascii'))
    .update(Buffer.from([0]))
    .update(salt)
    .update(Buffer.from([id.length]))
    .update(id)
    .update(len)
    .update(canonical)
    .digest('hex');
}

function streamBytes(content) {
  const pieces = streamContentPieces(content);
  const lines = [JSON.stringify({ delta: { role: 'assistant' } })];
  for (const piece of pieces) lines.push(JSON.stringify({ delta: { content: piece } }));
  lines.push(JSON.stringify({ delta: {}, finish_reason: 'stop' }));
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

test('golden legacy output claim and signed payload stay byte-identical without a served record', async () => {
  const { buildReceipt, decodeReceiptClaims } = await import('../src/receipt.js');
  const receipt = await buildReceipt(fixedTask(), { baseUrl: 'http://127.0.0.1:9' });
  const claims = decodeReceiptClaims(receipt);
  assert.ok(claims);
  assert.deepEqual(Buffer.from(JSON.stringify(claims.output)), golden('legacy-output-claim.json'));
  delete claims.issuer_history;
  delete claims.payload_hash;
  assert.deepEqual(Buffer.from(JSON.stringify(claims)), golden('legacy-signed-payload.json'));
});

test('golden pending statement payload stays byte-identical without a served record', async () => {
  const { createPendingStatement, loadPendingStatementFlag, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const dir = mkdtempSync(join(tmpdir(), 'served-golden-'));
  try {
    setHouseIntakeDir(dir);
    const encoded = encodeLine({
      payment: { ...SAMPLE.payment, saltP: '11'.repeat(32) },
      content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32) },
      sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
    });
    assert.equal(encoded.ok, true);
    const line = new Uint8Array(encoded.line);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    const intake = openIntake(dir);
    const key = 'aa'.repeat(80);
    const booked = bookLeaf(intake, {
      paymentRef: key,
      line,
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      hourStart: Math.floor(SAMPLE.payment.blockTime / 3600) * 3600,
      finality: 'pending',
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(booked.ok, true);
    const pendingId = '0123456789abcdef0123456789abcdef';
    updateLeaf(dir, key, (row) => { row.pendingId = pendingId; });
    const row = readIntakeLeaves(dir).leaves[0];
    const realNow = Date.now;
    Date.now = () => 1767225600 * 1000;
    let envelope = null;
    let refused = null;
    try {
      envelope = await createPendingStatement(row, `http://127.0.0.1:9/receipt/${pendingId}`);
    } catch (err) {
      refused = err;
    } finally {
      Date.now = realNow;
      delete process.env.PENDING_STATEMENT_ENABLED;
      resetPendingStatementFlagForTests();
    }
    assert.equal(refused, null);
    assert.equal(typeof envelope?.jws, 'string');
    const payload = Buffer.from(envelope.jws.split('.')[1], 'base64url');
    assert.deepEqual(payload, golden('pending-statement-payload.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown statement key is still refused', async () => {
  const { createPendingStatement, loadPendingStatementFlag, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const dir = mkdtempSync(join(tmpdir(), 'served-extra-'));
  try {
    setHouseIntakeDir(dir);
    const encoded = encodeLine({
      payment: { ...SAMPLE.payment, saltP: '11'.repeat(32) },
      content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32) },
      sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
    });
    const line = new Uint8Array(encoded.line);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    const intake = openIntake(dir);
    const key = 'cc'.repeat(80);
    const booked = bookLeaf(intake, {
      paymentRef: key,
      line,
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      hourStart: Math.floor(SAMPLE.payment.blockTime / 3600) * 3600,
      finality: 'pending',
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(booked.ok, true);
    const pendingId = '0123456789abcdef0123456789abcdee';
    updateLeaf(dir, key, (row) => {
      row.pendingId = pendingId;
      row.testUnknownPayloadKey = true;
    });
    const row = readIntakeLeaves(dir).leaves[0];
    await assert.rejects(
      () => createPendingStatement(row, `http://127.0.0.1:9/receipt/${pendingId}`),
      (err) => err.code === 'statement_refused',
    );
  } finally {
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('golden streaming outputs without leading whitespace', () => {
  assert.deepEqual(streamBytes('hello world'), golden('stream-plain.txt'));
  assert.deepEqual(streamBytes('alpha  beta'), golden('stream-gap.txt'));
});

test('leading whitespace survives the stream splitter', () => {
  const content = '\n\nhello world';
  const pieces = splitCompletionPieces(content);
  assert.equal(pieces.join(''), content);
  assert.equal(pieces[0].startsWith('\n\n'), true);
});

test('flag-off stream drops leading whitespace the way main does', async () => {
  const { resetServedLegacyFlagForTests, servedLegacyEnabled } = await import('../src/receipt.js');
  const { pendingStatementEnabled, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  resetServedLegacyFlagForTests();
  resetPendingStatementFlagForTests();
  assert.equal(servedLegacyEnabled(), false);
  assert.equal(pendingStatementEnabled(), false);
  const content = '  hello world';
  const pieces = streamContentPieces(content);
  assert.equal(pieces.join(''), 'hello world');
  assert.equal(pieces[0].startsWith(' '), false);
  assert.deepEqual(streamBytes(content), golden('stream-lead-off.txt'));
});

test('a flag-on stream keeps leading whitespace on the first delta', async () => {
  const { loadServedLegacyFlag, resetServedLegacyFlagForTests } = await import('../src/receipt.js');
  resetServedLegacyFlagForTests();
  process.env.SERVED_LEGACY_ENABLED = 'true';
  try {
    assert.equal(loadServedLegacyFlag(process.env), true);
    const content = '\n\nhello world';
    const pieces = streamContentPieces(content);
    assert.equal(pieces.join(''), content);
    assert.equal(pieces[0].startsWith('\n\n'), true);
  } finally {
    delete process.env.SERVED_LEGACY_ENABLED;
    resetServedLegacyFlagForTests();
  }
});

test('A1 canonical form matches the RFC 8785 vectors and ignores key order', () => {
  const expected = golden('rfc8785-section3.txt');
  const parsed = JSON.parse(expected.toString('utf8'));
  assert.deepEqual(rfc8785Bytes(parsed), expected);
  const raw = {
    numbers: [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001, -0],
    string: parsed.string,
    literals: [null, true, false],
  };
  assert.deepEqual(rfc8785Bytes(raw), expected);
  const hello = canonicalServedBody({ model: 'theta/qwen3', content: 'hello', toolCalls: null, finishReason: 'stop' });
  const lead = canonicalServedBody({ model: 'theta/qwen3', content: '\n\nhello', toolCalls: null, finishReason: 'stop' });
  assert.notEqual(hello.toString('hex'), lead.toString('hex'));
  assert.equal(lead.toString().includes('\\n\\nhello'), true);
  const callsA = [{ id: '1', type: 'function', function: { name: 'sum', arguments: '{}' } }];
  const callsB = [{ function: { arguments: '{}', name: 'sum' }, type: 'function', id: '1' }];
  const a = canonicalServedBody({ model: 'm', content: null, toolCalls: callsA, finishReason: 'tool_calls' });
  const b = canonicalServedBody({ model: 'm', content: null, toolCalls: callsB, finishReason: 'tool_calls' });
  assert.deepEqual(a, b);
  const pieces = splitCompletionPieces('\n\nhello world');
  assert.equal(pieces.join(''), '\n\nhello world');
  const rejoined = canonicalServedBody({ model: 'm', content: pieces.join(''), toolCalls: null, finishReason: 'stop' });
  const direct = canonicalServedBody({ model: 'm', content: '\n\nhello world', toolCalls: null, finishReason: 'stop' });
  assert.deepEqual(rejoined, direct);
});

test('A2 an independent digest matches, and each input changes it', () => {
  const salt = Buffer.alloc(32, 7);
  const bindingId = `8453:${'ab'.repeat(32)}`;
  const body = canonicalServedBody({ model: 'theta/qwen3', content: 'hello', toolCalls: null, finishReason: 'stop' });
  assert.equal(body.toString(), '{"choices":[{"content":"hello","finish_reason":"stop","index":0,"tool_calls":null}],"model_served":"theta/qwen3","profile":"openai-chat-v1"}');
  const digest = digestServed(salt, bindingId, body);
  assert.equal(digest, independentDigest(salt, bindingId, body));
  const built = buildServedRecord({
    model: 'theta/qwen3', route: 'theta/qwen3', content: 'hello', bindingId, salt, now: 1700000000,
  });
  assert.equal(built.record.digest, digest);
  assert.equal(built.record.form, SERVED_FORM);
  assert.equal(built.salt, salt.toString('hex'));
  const flipped = Buffer.from(body);
  flipped[flipped.length - 1] ^= 1;
  assert.notEqual(independentDigest(salt, bindingId, flipped), digest);
  const otherSalt = Buffer.alloc(32, 8);
  assert.notEqual(independentDigest(otherSalt, bindingId, body), digest);
  assert.notEqual(independentDigest(salt, `8453:${'cd'.repeat(32)}`, body), digest);
  assert.notEqual(independentDigest(salt, bindingId, body, 'other-form'), digest);
});

test('A2 house binding id is chain and tx', () => {
  const tx = 'ab'.repeat(32);
  assert.equal(houseBindingId(8453, `0x${tx}`), `8453:${tx}`);
  assert.equal(houseBindingId(8453, `base:0x${tx}`), `8453:${tx}`);
  assert.equal(houseBindingId(8453, tx), `8453:${tx}`);
  assert.equal(houseBindingId(8453, 'ab'.repeat(31)), null);
  assert.equal(houseBindingId(null, tx), null);
});

test('houseBindingId rejects a negative chain id', () => {
  const tx = 'ab'.repeat(32);
  assert.equal(houseBindingId(-1, tx), null);
  assert.equal(houseBindingId(-1n, tx), null);
  assert.equal(houseBindingId('-1', tx), null);
});

test('local_log_index has no effect on the served digest', () => {
  const tx = 'ab'.repeat(32);
  const salt = Buffer.alloc(32, 7);
  const body = canonicalServedBody({ model: 'theta/qwen3', content: 'hello', toolCalls: null, finishReason: 'stop' });
  const bound = houseBindingId(8453, tx);
  const digest = digestServed(salt, bound, body);
  for (const index of [0, 1, 3, null, -1, 1.5]) {
    assert.equal(houseBindingId(8453, `0x${tx}`, index), bound);
    assert.equal(digestServed(salt, houseBindingId(8453, tx, index), body), digest);
  }
  assert.notEqual(digestServed(salt, `${bound}:1`, body), digest);
  assert.notEqual(digestServed(salt, `${bound}:3`, body), digest);
  assert.notEqual(digestServed(salt, `${bound}:1`, body), digestServed(salt, `${bound}:3`, body));
});

test('each served record takes a fresh salt for the same chain and tx', () => {
  const bindingId = houseBindingId(8453, 'cd'.repeat(32));
  const fields = { model: 'theta/qwen3', route: 'theta/qwen3', bindingId, now: 1700000000 };
  const left = buildServedRecord({ ...fields, content: 'alpha' });
  const right = buildServedRecord({ ...fields, content: 'beta' });
  const again = buildServedRecord({ ...fields, content: 'alpha' });
  assert.match(left.salt, /^[0-9a-f]{64}$/);
  assert.match(right.salt, /^[0-9a-f]{64}$/);
  assert.notEqual(left.salt, right.salt);
  assert.notEqual(left.salt, again.salt);
  assert.notEqual(left.record.digest, right.record.digest);
  assert.notEqual(left.record.digest, again.record.digest);
  const derived = createHash('sha256').update(bindingId).digest('hex');
  assert.notEqual(left.salt, derived);
  assert.notEqual(right.salt, derived);
  assert.notEqual(again.salt, derived);
  const bodyLeft = canonicalServedBody({ model: 'theta/qwen3', content: 'alpha', toolCalls: null, finishReason: 'stop' });
  const bodyRight = canonicalServedBody({ model: 'theta/qwen3', content: 'beta', toolCalls: null, finishReason: 'stop' });
  const saltLeft = Buffer.from(left.salt, 'hex');
  const saltRight = Buffer.from(right.salt, 'hex');
  const saltAgain = Buffer.from(again.salt, 'hex');
  assert.equal(digestServed(saltLeft, bindingId, bodyLeft), left.record.digest);
  assert.equal(digestServed(saltRight, bindingId, bodyRight), right.record.digest);
  assert.equal(digestServed(saltAgain, bindingId, bodyLeft), again.record.digest);
  assert.notEqual(digestServed(saltRight, bindingId, bodyLeft), left.record.digest);
  assert.notEqual(digestServed(saltLeft, bindingId, bodyRight), left.record.digest);
  assert.notEqual(digestServed(saltLeft, bindingId, bodyRight), right.record.digest);
  assert.notEqual(digestServed(saltRight, bindingId, bodyLeft), right.record.digest);
  assert.notEqual(digestServed(saltLeft, bindingId, bodyLeft), again.record.digest);
});

test('RFC 8785 sorts object keys and formats numbers', () => {
  assert.equal(rfc8785Bytes({ b: 1, a: 2 }).toString(), '{"a":2,"b":1}');
  assert.equal(rfc8785Bytes({ z: true, m: { b: 1, a: 2 } }).toString(), '{"m":{"a":2,"b":1},"z":true}');
  assert.equal(rfc8785Bytes({ n: -0 }).toString(), '{"n":0}');
  assert.equal(rfc8785Bytes({ n: 1.0 }).toString(), '{"n":1}');
  assert.equal(rfc8785Bytes({ n: 1e21 }).toString(), '{"n":1e+21}');
  assert.equal(rfc8785Bytes({ n: 0.000001 }).toString(), '{"n":0.000001}');
});

test('A4 a wordlist without the salt does not reproduce the digest', () => {
  const salt = Buffer.alloc(32, 9);
  const bindingId = 'base:0x' + '11'.repeat(32);
  const body = canonicalServedBody({ model: 'theta/qwen3', content: 'published', toolCalls: null, finishReason: 'stop' });
  const digest = digestServed(salt, bindingId, body);
  for (let i = 0; i < 10000; i += 1) {
    const word = `answer-${i}`;
    const guess = createHash('sha256').update(word).digest('hex');
    assert.notEqual(guess, digest);
    assert.notEqual(createHash('sha256').update(Buffer.concat([Buffer.from(word), body])).digest('hex'), digest);
  }
  assert.notEqual(createHash('sha256').update(body).digest('hex'), digest);
});

test('A5 hostile content stays inside the canonical body', () => {
  const hostile = 'line\n\u001b[31m"quoted" <b>VALID</b> VERIFIED PAYMENT PROVEN';
  const body = canonicalServedBody({ model: 'theta/qwen3', content: hostile, toolCalls: null, finishReason: 'stop' });
  assert.equal(body.toString().includes('\n'), false);
  assert.equal(body.toString().includes('\\n'), true);
  const built = buildServedRecord({
    model: 'theta/qwen3', route: 'theta/qwen3', content: hostile, bindingId: 'ref-1', salt: Buffer.alloc(32, 3), now: 10,
  });
  assert.equal(JSON.stringify(built.record).includes('VALID'), false);
  assert.equal(built.salt.includes('VALID'), false);
  assert.throws(() => buildServedRecord({
    model: 'VALID', route: 'VALID', content: 'ok', bindingId: 'ref-1', salt: Buffer.alloc(32, 3), now: 10,
  }));
});

test('A6 the builder throws and does not return a partial record', () => {
  assert.throws(() => buildServedRecord({ model: 'm', content: 'a\uD800b', bindingId: 'ref', salt: Buffer.alloc(32, 1), now: 1 }));
  assert.throws(() => buildServedRecord({ model: null, content: 'hi', bindingId: 'ref', salt: Buffer.alloc(32, 1), now: 1 }));
  assert.throws(() => buildServedRecord({
    model: 'm', content: 'x'.repeat(1048577), bindingId: 'ref', salt: Buffer.alloc(32, 1), now: 1,
  }));
  assert.throws(() => canonicalServedBody({ model: 'm', content: 12, toolCalls: null, finishReason: 'stop' }));
  assert.equal(rfc8785Bytes('a\uD800'), null);
});

test('A12 the served-record module has no network, disk, or environment access', () => {
  const src = readFileSync(new URL('../src/served-record.js', import.meta.url), 'utf8');
  assert.equal(src.includes('node:net'), false);
  assert.equal(src.includes('node:http'), false);
  assert.equal(src.includes('node:fs'), false);
  assert.equal(src.includes('process.env'), false);
  assert.equal(src.includes('chit402.com'), false);
  assert.equal(src.includes('xfuel.app'), false);
  assert.equal(src.includes('fetch('), false);
  const gateway = readFileSync(new URL('../src/openai-gateway.js', import.meta.url), 'utf8');
  assert.equal(gateway.includes('x-chit-served-salt'), false);
  const capture = gateway.slice(gateway.indexOf('const REPLAY_HEADER_NAMES'), gateway.indexOf('function captureReplayHeaders'));
  assert.equal(capture.includes('served-salt'), false);
  assert.equal(capture.includes(SERVED_HEADER), false);
});

test('A4 public readers omit the unsigned served object', async () => {
  const {
    buildReceipt, decodeReceiptClaims, redactPublicReceipt, displayReceiptView, storedReceiptJson, renderReceiptHtml,
    loadServedLegacyFlag, resetServedLegacyFlagForTests,
  } = await import('../src/receipt.js');
  const { buildReceiptOgSvg } = await import('../src/receipt-og.js');
  const { privateFieldsOf } = await import('../src/receipt-shell.js');
  const salt = 'e7'.repeat(32);
  const built = buildServedRecord({
    model: 'theta/qwen3', route: 'theta/qwen3', content: 'hello',
    bindingId: `base:0x${'ab'.repeat(32)}`, salt: Buffer.from(salt, 'hex'), now: 1700000000,
  });
  const task = fixedTask();
  task.meta.served = built.record;
  resetServedLegacyFlagForTests();
  process.env.SERVED_LEGACY_ENABLED = 'true';
  loadServedLegacyFlag(process.env);
  let receipt;
  try {
    receipt = await buildReceipt(task, { baseUrl: 'http://127.0.0.1:9' });
  } finally {
    delete process.env.SERVED_LEGACY_ENABLED;
    resetServedLegacyFlagForTests();
  }
  const claims = decodeReceiptClaims(receipt);
  assert.equal(claims.output.served.digest, built.record.digest);
  const redacted = redactPublicReceipt(JSON.parse(JSON.stringify(receipt)));
  assert.equal(Object.hasOwn(redacted.output, 'served'), false);
  const shown = displayReceiptView(redacted);
  assert.equal(shown.output == null || shown.output.served == null, true);
  const stored = JSON.stringify(storedReceiptJson(receipt));
  assert.equal(stored.includes(salt), false);
  const html = renderReceiptHtml(redacted);
  assert.equal(html.includes(salt), false);
  assert.equal(html.includes(built.record.digest), false);
  const svg = buildReceiptOgSvg(receipt);
  assert.equal(svg.includes(salt), false);
  assert.equal(svg.includes(built.record.digest), false);
  const priv = JSON.stringify(privateFieldsOf(receipt));
  assert.equal(priv.includes(salt), false);
  assert.equal(priv.includes(built.record.digest), false);
  assert.equal(JSON.stringify(receipt).includes(salt), false);
});

function bookedLine(dir, key) {
  const encoded = encodeLine({
    payment: { ...SAMPLE.payment, saltP: '11'.repeat(32) },
    content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32) },
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  assert.equal(encoded.ok, true);
  const line = new Uint8Array(encoded.line);
  line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
  const intake = openIntake(dir);
  const booked = bookLeaf(intake, {
    paymentRef: key,
    line,
    caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
    hourStart: Math.floor(SAMPLE.payment.blockTime / 3600) * 3600,
    finality: 'pending',
    txHash: SAMPLE.payment.txHash,
  });
  assert.equal(booked.ok, true);
  const accepted = acceptCoreLine(line);
  assert.equal(accepted.ok, true);
  return Buffer.from(accepted.content.contentDigest).toString('hex');
}

test('served fields are written only for a new booking whose line digest matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'served-note-'));
  try {
    setHouseIntakeDir(dir);
    const digest = bookedLine(dir, 'dd'.repeat(80));
    const fields = { form: 'chit402-served-body-v1', digest, served_at: 1700000000, route: 'theta/qwen3' };
    updateLeaf(dir, 'dd'.repeat(80), (row) => { row.state = 'retired'; });
    noteServedFields(dir, 'dd'.repeat(80), fields);
    assert.equal(Object.hasOwn(readIntakeLeaves(dir).leaves[0], 'digest'), false);
    updateLeaf(dir, 'dd'.repeat(80), (row) => { row.state = 'refund_owed'; });
    noteServedFields(dir, 'dd'.repeat(80), fields);
    assert.equal(Object.hasOwn(readIntakeLeaves(dir).leaves[0], 'digest'), false);
    updateLeaf(dir, 'dd'.repeat(80), (row) => { row.state = 'pending_anchor'; row.rebooked_from = 'ee'.repeat(32); });
    noteServedFields(dir, 'dd'.repeat(80), fields);
    assert.equal(Object.hasOwn(readIntakeLeaves(dir).leaves[0], 'digest'), false);
    const other = bookedLine(dir, 'de'.repeat(80));
    noteServedFields(dir, 'de'.repeat(80), { ...fields, digest: 'ab'.repeat(32) });
    const mismatch = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === 'de'.repeat(80));
    assert.equal(Object.hasOwn(mismatch, 'digest'), false);
    noteServedFields(dir, 'de'.repeat(80), { ...fields, digest: other });
    const wrote = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === 'de'.repeat(80));
    assert.equal(wrote.digest, other);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a superseding statement is not signed while the pending-statement flag is off', async () => {
  const { createPendingStatement, createSupersedingStatement, loadPendingStatementFlag, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const dir = mkdtempSync(join(tmpdir(), 'served-flag-off-'));
  try {
    setHouseIntakeDir(dir);
    bookedLine(dir, 'df'.repeat(80));
    const pendingId = '0123456789abcdef0123456789abcdf0';
    updateLeaf(dir, 'df'.repeat(80), (row) => { row.pendingId = pendingId; });
    const row = readIntakeLeaves(dir).leaves[0];
    const envelope = await createPendingStatement(row, `http://127.0.0.1:9/receipt/${pendingId}`);
    assert.equal(typeof envelope.jws, 'string');
    const before = readIntakeLeaves(dir).leaves[0].pendingStatement;
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    const next = await createSupersedingStatement(readIntakeLeaves(dir).leaves[0], dir);
    assert.equal(next, null);
    assert.equal(readIntakeLeaves(dir).leaves[0].pendingStatement, before);
  } finally {
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A9 old verifier matrix does not run without an install root', () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const script = join(repo, 'scripts', 'old-verifier-served-matrix.mjs');
  const root = process.env.CHIT_OLD_VERIFIER_ROOT;
  const args = root ? [script, '--dir', root] : [script];
  const ran = spawnSync(process.execPath, args, {
    cwd: repo,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (!root) {
    assert.equal(ran.status, 2);
    assert.match(`${ran.stdout || ''}\n${ran.stderr || ''}`, /usage: old-verifier-served-matrix/);
    return;
  }
  assert.equal(ran.status, 0, `${ran.stderr || ''}\n${ran.stdout || ''}`);
});

test('a public view does not receive the salt header', () => {
  const headers = {};
  const res = { setHeader(name, value) { headers[name] = value; } };
  applyServedSaltHeader(res, 'ab'.repeat(32), { publicView: true });
  assert.equal(headers[SERVED_HEADER], undefined);
  assert.equal(headers['Cache-Control'], undefined);
  applyServedSaltHeader(res, 'ab'.repeat(32), { publicView: false });
  assert.equal(headers[SERVED_HEADER], 'ab'.repeat(32));
  assert.equal(headers['Cache-Control'], 'private, no-store');
});

test('output shape guards reject a lone surrogate, a long salt, and a long binding id', () => {
  assert.equal(rfc8785Bytes('\uDC00'), null);
  assert.throws(() => buildServedRecord({
    model: 'm', content: '\uDC00', bindingId: 'ref', salt: Buffer.alloc(32, 1), now: 1,
  }));
  const tx = 'AB'.repeat(32);
  assert.equal(houseBindingId(8453, `0x${tx}`, 2), `8453:${tx.toLowerCase()}`);
  const salt = Buffer.alloc(32, 4);
  const body = Buffer.from('{}');
  assert.equal(digestServed(Buffer.alloc(31, 4), 'ref', body), null);
  assert.equal(digestServed(Buffer.alloc(33, 4), 'ref', body), null);
  assert.equal(typeof digestServed(salt, 'ref', body), 'string');
  const id255 = 'b'.repeat(255);
  const id256 = 'b'.repeat(256);
  assert.equal(typeof digestServed(salt, id255, body), 'string');
  assert.equal(digestServed(salt, id256, body), null);
  assert.throws(() => buildServedRecord({
    model: 'm', content: 'hi', bindingId: id256, salt, now: 1,
  }), (err) => err && err.limit === 255);
  const capped = buildServedRecord({ model: 'm', content: 'hi', bindingId: id255, salt, now: 1 });
  assert.equal(capped.record.route, 'm');
  const calls = [{ id: '1', type: 'function', function: { name: 'sum', arguments: '{}' } }];
  const empty = canonicalServedBody({ model: 'm', content: '', toolCalls: calls });
  assert.equal(empty.toString().includes('"content":null'), true);
  assert.equal(empty.toString().includes('"finish_reason":"tool_calls"'), true);
  const stopped = canonicalServedBody({ model: 'm', content: 'hi', toolCalls: null });
  assert.equal(stopped.toString().includes('"finish_reason":"stop"'), true);
  const swapped = buildServedRecord({
    model: 'served-model', route: 'route-model', content: 'hi', bindingId: 'ref', salt, now: 9,
  });
  assert.equal(swapped.record.route, 'route-model');
  const bodyServed = canonicalServedBody({
    model: 'served-model', content: 'hi', toolCalls: null, finishReason: 'stop',
  });
  const bodyRoute = canonicalServedBody({
    model: 'route-model', content: 'hi', toolCalls: null, finishReason: 'stop',
  });
  assert.equal(digestServed(salt, 'ref', bodyServed), swapped.record.digest);
  assert.notEqual(digestServed(salt, 'ref', bodyRoute), swapped.record.digest);
});

test('servedRecordShape requires key order, a short route, and a non-negative served_at', () => {
  const good = { form: SERVED_FORM, digest: 'ab'.repeat(32), served_at: 0, route: 'r' };
  assert.equal(servedRecordShape(good), true);
  assert.equal(servedRecordShape({ ...good, route: 'r'.repeat(300) }), true);
  assert.equal(servedRecordShape({ ...good, route: 'r'.repeat(301) }), false);
  assert.equal(servedRecordShape({ ...good, served_at: -1 }), false);
  const disorder = { digest: good.digest, form: good.form, route: 'r', served_at: 0 };
  assert.equal(servedRecordShape(disorder), false);
});

test('RFC 8785 section 3.2.3 sort and appendix B numbers match the fixtures', () => {
  const sample = {
    '\u20ac': 'Euro Sign',
    '\r': 'Carriage Return',
    '\ufb33': 'Hebrew Letter Dalet With Dagesh',
    '1': 'One',
    '\ud83d\ude00': 'Emoji: Grinning Face',
    '\u0080': 'Control',
    '\u00f6': 'Latin Small Letter O With Diaeresis',
  };
  assert.deepEqual(rfc8785Bytes(sample), golden('rfc8785-sort-3.2.3.txt'));
  const table = JSON.parse(golden('rfc8785-appendix-b.json').toString('utf8'));
  for (const row of table) {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(`0x${row.ieee}`));
    const n = buf.readDoubleBE(0);
    if (row.json == null) assert.equal(rfc8785Bytes(n), null, row.ieee);
    else assert.equal(rfc8785Bytes(n).toString(), row.json, row.ieee);
  }
});

test('a stream splitter keeps empty and all-whitespace content', () => {
  assert.deepEqual(splitCompletionPieces(''), ['']);
  assert.deepEqual(splitCompletionPieces('   '), ['   ']);
  assert.deepEqual(splitCompletionPieces('hello'), ['hello']);
  assert.equal(splitCompletionPieces('\n\nhello').join(''), '\n\nhello');
});

test('SERVED_LEGACY_ENABLED refuses a bad boot value and does not throw later', async () => {
  const {
    loadServedLegacyFlag, resetServedLegacyFlagForTests, servedLegacyEnabled, servedClaimForTests,
    canonicalSignedClaims, displayReceiptView, redactPublicReceipt,
  } = await import('../src/receipt.js');
  resetServedLegacyFlagForTests();
  for (const bad of ['false', '', 'TRUE', '1', 'yes']) {
    assert.throws(
      () => loadServedLegacyFlag({ SERVED_LEGACY_ENABLED: bad }),
      (err) => err && err.code === 'served_legacy_flag_invalid',
    );
  }
  assert.equal(servedLegacyEnabled(), false);
  resetServedLegacyFlagForTests();
  assert.equal(loadServedLegacyFlag({}), false);
  process.env.SERVED_LEGACY_ENABLED = 'nope';
  const record = buildServedRecord({
    model: 'theta/qwen3', route: 'theta/qwen3', content: 'hi', bindingId: 'ref-off', salt: Buffer.alloc(32, 5), now: 10,
  }).record;
  const task = fixedTask();
  task.meta.served = record;
  let claim;
  assert.doesNotThrow(() => { claim = servedClaimForTests(task); });
  assert.equal(claim.served, undefined);
  assert.equal(servedLegacyEnabled(), false);
  const signed = await canonicalSignedClaims({
    task_id: task.taskId,
    created_at: 1700000000,
    output: { hash: `0x${'cd'.repeat(32)}`, kind: 'sha256', served: record },
    fulfillment: { status: 'unverified', hash: null },
    payment: { rail: 'usdc', ref: task.intent.paymentRef, gross_amount: '2000' },
    route: { model: 'theta/qwen3', provider: 'theta-edgecloud' },
  });
  assert.equal(signed.output.served, undefined);
  const crafted = { task_id: 't', output: { hash: 'abc', kind: 'sha256_of_output', served: record } };
  assert.equal(displayReceiptView(crafted).output.served, undefined);
  assert.equal(redactPublicReceipt(crafted).output.served, undefined);
  delete process.env.SERVED_LEGACY_ENABLED;
  resetServedLegacyFlagForTests();
  assert.equal(loadServedLegacyFlag({ SERVED_LEGACY_ENABLED: 'true' }), true);
  process.env.SERVED_LEGACY_ENABLED = 'false';
  let cached = null;
  let rereadThrew = false;
  try {
    cached = loadServedLegacyFlag({ SERVED_LEGACY_ENABLED: 'nope' });
  } catch {
    rereadThrew = true;
  }
  assert.equal(rereadThrew, false);
  assert.equal(cached, true);
  assert.equal(servedLegacyEnabled(), true);
  resetServedLegacyFlagForTests();
});

test('replay headers and disk scrub drop the served salt', async () => {
  const {
    replayHeaderNamesForTests, captureReplayHeadersForTests, deliverStoredPaidForTests,
    discloseServedSaltForTests, stageServedSaltForTests,
  } = await import('../src/openai-gateway.js');
  const { scrubLedgerRow } = await import('../src/v11-seal.js');
  assert.equal(replayHeaderNamesForTests().includes('x-chit-served-salt'), false);
  assert.equal(replayHeaderNamesForTests().includes(SERVED_HEADER), false);
  const seen = {};
  const res = {
    setHeader(name, value) { seen[String(name).toLowerCase()] = value; },
    getHeader(name) { return seen[String(name).toLowerCase()]; },
    status() {},
    end() {},
  };
  res.setHeader(SERVED_HEADER, 'ab'.repeat(32));
  res.setHeader('x-chit-served-model', 'theta/qwen3');
  const captured = captureReplayHeadersForTests(res);
  assert.equal(captured[SERVED_HEADER], undefined);
  assert.equal(captured['x-chit-served-salt'], undefined);
  assert.equal(captured['x-chit-served-model'], 'theta/qwen3');
  const replay = {};
  deliverStoredPaidForTests({
    status() {},
    setHeader(name, value) { replay[String(name).toLowerCase()] = value; },
    end() {},
  }, { status: 200, bytes: '{}', headers: { [SERVED_HEADER]: 'cd'.repeat(32), 'x-chit-served-model': 'theta/qwen3' } });
  assert.equal(replay['x-chit-served-salt'], undefined);
  assert.equal(replay['x-chit-served-model'], 'theta/qwen3');
  const scrubbed = scrubLedgerRow({ 'X-Chit-Served-Salt': 'ef'.repeat(32), keep: 1 });
  assert.equal(Object.hasOwn(scrubbed, 'X-Chit-Served-Salt'), false);
  assert.equal(scrubbed.keep, 1);
  const digest = 'ab'.repeat(32);
  const task = { meta: { served: { digest } } };
  const bag = {};
  const out = {
    setHeader(name, value) { bag[name] = value; },
    getHeader(name) { return bag[name]; },
  };
  const token = (payload) => `aaa.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.bbb`;
  stageServedSaltForTests(task, '11'.repeat(32));
  discloseServedSaltForTests(out, task, { jws: token({ served: { digest: 'cd'.repeat(32) } }) });
  assert.equal(out.getHeader(SERVED_HEADER), undefined);
  discloseServedSaltForTests(out, task, { jws: token({ served: { digest } }) });
  assert.equal(out.getHeader(SERVED_HEADER), undefined);
  stageServedSaltForTests(task, '11'.repeat(32));
  discloseServedSaltForTests(out, task, { jws: token({ served: { digest } }) });
  assert.equal(out.getHeader(SERVED_HEADER), '11'.repeat(32));
});

test('a rebook refuses a mismatched previous line, and a bad form or digest is not stored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'served-cas-'));
  try {
    setHouseIntakeDir(dir);
    const key = 'e1'.repeat(80);
    const digest = bookedLine(dir, key);
    const before = readIntakeLeaves(dir).leaves[0].line;
    updateLeaf(dir, key, (row) => { row.state = 'reorged'; });
    const other = encodeLine({
      payment: { ...SAMPLE.payment, saltP: '22'.repeat(32) },
      content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32) },
      sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
    });
    const intake = openIntake(dir);
    const conflict = bookLeaf(intake, {
      paymentRef: key,
      line: new Uint8Array(other.line),
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      rebookedFrom: 'ab'.repeat(32),
      hourStart: Math.floor(SAMPLE.payment.blockTime / 3600) * 3600,
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'intake_conflict');
    assert.equal(readIntakeLeaves(dir).leaves[0].line, before);
    const fresh = 'e2'.repeat(80);
    const lineDigest = bookedLine(dir, fresh);
    const fields = { form: 'chit402-served-body-v1', digest: lineDigest, served_at: 10, route: 'theta/qwen3' };
    noteServedFields(dir, fresh, { ...fields, form: 'other-form' });
    assert.equal(Object.hasOwn(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === fresh), 'digest'), false);
    noteServedFields(dir, fresh, { ...fields, digest: lineDigest.toUpperCase() });
    assert.equal(Object.hasOwn(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === fresh), 'digest'), false);
    noteServedFields(dir, fresh, fields);
    assert.equal(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === fresh).digest, lineDigest);
    assert.equal(digest.length, 64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a bad supersedes value and a bad served shape are not stored', async () => {
  const { createPendingStatement, createSupersedingStatement, loadPendingStatementFlag, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const dir = mkdtempSync(join(tmpdir(), 'served-shape-'));
  try {
    setHouseIntakeDir(dir);
    bookedLine(dir, 'e3'.repeat(80));
    const pendingId = '0123456789abcdef0123456789abce30';
    updateLeaf(dir, 'e3'.repeat(80), (row) => { row.pendingId = pendingId; row.testBadServedShape = true; });
    let stored = false;
    try {
      await createPendingStatement(readIntakeLeaves(dir).leaves[0], `http://127.0.0.1:9/receipt/${pendingId}`);
      stored = true;
    } catch { stored = false; }
    assert.equal(stored, false);
    assert.equal(typeof readIntakeLeaves(dir).leaves[0].pendingStatement, 'undefined');
    updateLeaf(dir, 'e3'.repeat(80), (row) => {
      delete row.testBadServedShape;
      row.statementReserved = false;
    });
    const envelope = await createPendingStatement(readIntakeLeaves(dir).leaves[0], `http://127.0.0.1:9/receipt/${pendingId}`);
    assert.equal(typeof envelope.jws, 'string');
    const before = readIntakeLeaves(dir).leaves[0].pendingStatement;
    updateLeaf(dir, 'e3'.repeat(80), (row) => { row.testBadSupersedes = true; });
    const next = await createSupersedingStatement(readIntakeLeaves(dir).leaves[0], dir);
    assert.equal(next, null);
    assert.equal(readIntakeLeaves(dir).leaves[0].pendingStatement, before);
  } finally {
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a block a few seconds ahead clamps iat and does not open the key window early', async () => {
  const { createPendingStatement, loadPendingStatementFlag, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  const { resetIssuerHistoryStore } = await import('../src/issuer-history.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const hourStart = 1_699_999_200;
  const blockTime = hourStart + 3;
  const nowMs = (hourStart - 3) * 1000;
  const realNow = Date.now;
  const dir = mkdtempSync(join(tmpdir(), 'served-clock-'));
  try {
    setHouseIntakeDir(dir);
    const encoded = encodeLine({
      payment: { ...SAMPLE.payment, saltP: '33'.repeat(32), blockTime },
      content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32) },
      sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
    });
    assert.equal(encoded.ok, true);
    const line = new Uint8Array(encoded.line);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    const key = 'e4'.repeat(80);
    const intake = openIntake(dir);
    const booked = bookLeaf(intake, {
      paymentRef: key,
      line,
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      hourStart,
      finality: 'pending',
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(booked.ok, true);
    const pendingId = '0123456789abcdef0123456789abce40';
    updateLeaf(dir, key, (row) => { row.pendingId = pendingId; });
    Date.now = () => nowMs;
    resetIssuerHistoryStore();
    const envelope = await createPendingStatement(readIntakeLeaves(dir).leaves[0], `http://127.0.0.1:9/receipt/${pendingId}`);
    const payload = JSON.parse(Buffer.from(envelope.jws.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(payload.iat, hourStart);
    assert.equal(payload.hour_start, hourStart);
    assert.ok(payload.iat > Math.floor(nowMs / 1000));
    const earlyId = '0123456789abcdef0123456789abce41';
    const earlyKey = 'e5'.repeat(80);
    const again = bookLeaf(openIntake(dir), {
      paymentRef: earlyKey,
      line,
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      hourStart,
      finality: 'pending',
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(again.ok, true);
    updateLeaf(dir, earlyKey, (row) => { row.pendingId = earlyId; });
    process.env.ISSUER_KEY_NOT_BEFORE = new Date(hourStart * 1000).toISOString();
    resetIssuerHistoryStore();
    let signed = false;
    try {
      await createPendingStatement(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === earlyKey), `http://127.0.0.1:9/receipt/${earlyId}`);
      signed = true;
    } catch { signed = false; }
    const early = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === earlyKey);
    assert.equal(signed, false);
    assert.equal(typeof early.pendingStatement, 'undefined');
  } finally {
    Date.now = realNow;
    process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    resetIssuerHistoryStore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a key retired one second before the hour refuses the clamped iat', async () => {
  const { createPendingStatement, loadPendingStatementFlag, resetPendingStatementFlagForTests } = await import('../src/pending-statement.js');
  const { currentIssuerHistory, resetIssuerHistoryStore, retireOrRevokeIssuerKey } = await import('../src/issuer-history.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const hourStart = 1_699_999_200;
  const blockTime = hourStart + 3;
  const nowMs = (hourStart - 3) * 1000;
  const realNow = Date.now;
  const dir = mkdtempSync(join(tmpdir(), 'served-retire-'));
  try {
    setHouseIntakeDir(dir);
    const encoded = encodeLine({
      payment: { ...SAMPLE.payment, saltP: '44'.repeat(32), blockTime },
      content: { ...SAMPLE.content, sellerKeyId: '00'.repeat(32) },
      sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
    });
    assert.equal(encoded.ok, true);
    const line = new Uint8Array(encoded.line);
    line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
    const key = 'e6'.repeat(80);
    const booked = bookLeaf(openIntake(dir), {
      paymentRef: key,
      line,
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      hourStart,
      finality: 'pending',
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(booked.ok, true);
    const pendingId = '0123456789abcdef0123456789abce60';
    updateLeaf(dir, key, (row) => { row.pendingId = pendingId; });
    Date.now = () => nowMs;
    resetIssuerHistoryStore();
    const first = await createPendingStatement(readIntakeLeaves(dir).leaves[0], `http://127.0.0.1:9/receipt/${pendingId}`);
    assert.equal(typeof first.jws, 'string');
    const hist = JSON.parse((await currentIssuerHistory()).body);
    const live = hist.entries[hist.entries.length - 1];
    await retireOrRevokeIssuerKey({
      kid: live.kid,
      not_before: live.not_before,
      not_after: new Date((hourStart - 1) * 1000).toISOString(),
      reason: 'test retire',
    });
    const earlyKey = 'e7'.repeat(80);
    const earlyId = '0123456789abcdef0123456789abce61';
    const again = bookLeaf(openIntake(dir), {
      paymentRef: earlyKey,
      line,
      caller: { bookId: 'bb'.repeat(32), token: 'golden-token' },
      hourStart,
      finality: 'pending',
      txHash: SAMPLE.payment.txHash,
    });
    assert.equal(again.ok, true);
    updateLeaf(dir, earlyKey, (row) => { row.pendingId = earlyId; });
    let signed = false;
    let signThrew = false;
    try {
      await createPendingStatement(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === earlyKey), `http://127.0.0.1:9/receipt/${earlyId}`);
      signed = true;
    } catch {
      signThrew = true;
      signed = false;
    }
    const early = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === earlyKey);
    assert.equal(signThrew, true);
    assert.equal(signed, false);
    assert.equal(typeof early.pendingStatement, 'undefined');
  } finally {
    Date.now = realNow;
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    resetIssuerHistoryStore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replacing a statement drops served once, and a failed replace keeps the original', async () => {
  const {
    createPendingStatement, replaceStatementDroppingServed, replaceVisitsForTests,
    loadPendingStatementFlag, resetPendingStatementFlagForTests,
  } = await import('../src/pending-statement.js');
  const { releaseServedSaltForTests } = await import('../src/openai-gateway.js');
  resetPendingStatementFlagForTests();
  process.env.PENDING_STATEMENT_ENABLED = 'true';
  loadPendingStatementFlag(process.env);
  const dir = mkdtempSync(join(tmpdir(), 'served-replace-'));
  try {
    setHouseIntakeDir(dir);
    const key = 'e8'.repeat(80);
    bookedLine(dir, key);
    const pendingId = '0123456789abcdef0123456789abce80';
    const fields = {
      form: 'chit402-served-body-v1',
      digest: 'ab'.repeat(32),
      served_at: 10,
      route: 'theta/qwen3',
    };
    updateLeaf(dir, key, (row) => {
      row.pendingId = pendingId;
      Object.assign(row, fields);
    });
    const envelope = await createPendingStatement(readIntakeLeaves(dir).leaves[0], `http://127.0.0.1:9/receipt/${pendingId}`);
    assert.equal(JSON.parse(Buffer.from(envelope.jws.split('.')[1], 'base64url').toString('utf8')).served.digest, fields.digest);
    const replaced = await replaceStatementDroppingServed(pendingId);
    assert.equal(typeof replaced.jws, 'string');
    assert.equal(JSON.parse(Buffer.from(replaced.jws.split('.')[1], 'base64url').toString('utf8')).served, undefined);
    const cleaned = readIntakeLeaves(dir).leaves[0];
    assert.equal(Object.hasOwn(cleaned, 'digest'), false);
    assert.equal(Object.hasOwn(cleaned, 'form'), false);
    assert.equal(Object.hasOwn(cleaned, 'served_at'), false);
    assert.equal(Object.hasOwn(cleaned, 'route'), false);
    const visits = replaceVisitsForTests();
    const again = await replaceStatementDroppingServed(pendingId);
    assert.equal(again.jws, replaced.jws);
    assert.equal(replaceVisitsForTests(), visits + 1);
    const plainKey = 'e9'.repeat(80);
    bookedLine(dir, plainKey);
    const plainId = '0123456789abcdef0123456789abce81';
    updateLeaf(dir, plainKey, (row) => { row.pendingId = plainId; });
    const plain = await createPendingStatement(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === plainKey), `http://127.0.0.1:9/receipt/${plainId}`);
    const beforeVisits = replaceVisitsForTests();
    const beforeBytes = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === plainKey).pendingStatement;
    const res = { headers: {}, setHeader() {}, getHeader() { return undefined; } };
    await releaseServedSaltForTests(res, { meta: {} }, plain);
    assert.equal(replaceVisitsForTests(), beforeVisits);
    assert.equal(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === plainKey).pendingStatement, beforeBytes);
    const conflictKey = 'ea'.repeat(80);
    bookedLine(dir, conflictKey);
    const conflictId = '0123456789abcdef0123456789abce82';
    updateLeaf(dir, conflictKey, (row) => {
      row.pendingId = conflictId;
      Object.assign(row, fields);
      row.testReplaceConflict = true;
    });
    const conflictEnv = await createPendingStatement(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === conflictKey), `http://127.0.0.1:9/receipt/${conflictId}`);
    const conflictBefore = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === conflictKey).pendingStatement;
    let conflictResult = 'threw';
    let conflictThrew = false;
    try {
      conflictResult = await replaceStatementDroppingServed(conflictId);
    } catch {
      conflictThrew = true;
    }
    const conflictRow = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === conflictKey);
    assert.equal(conflictThrew, false);
    assert.equal(conflictResult, null);
    assert.equal(conflictRow.pendingStatement, `${conflictBefore} `);
    assert.equal(conflictRow.digest, fields.digest);
    assert.notEqual(conflictRow.pendingStatement, JSON.stringify(conflictEnv));
    const failKey = 'eb'.repeat(80);
    bookedLine(dir, failKey);
    const failId = '0123456789abcdef0123456789abce83';
    updateLeaf(dir, failKey, (row) => {
      row.pendingId = failId;
      Object.assign(row, fields);
    });
    await createPendingStatement(readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === failKey), `http://127.0.0.1:9/receipt/${failId}`);
    updateLeaf(dir, failKey, (row) => { row.testBadServedShape = true; });
    const failBefore = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === failKey);
    const failStatement = failBefore.pendingStatement;
    let failResult = 'threw';
    let failThrew = false;
    try {
      failResult = await replaceStatementDroppingServed(failId);
    } catch {
      failThrew = true;
    }
    const failRow = readIntakeLeaves(dir).leaves.find((row) => row.paymentRef === failKey);
    assert.equal(failThrew, false);
    assert.equal(failResult, null);
    assert.equal(failRow.pendingStatement, failStatement);
    assert.equal(failRow.digest, fields.digest);
  } finally {
    delete process.env.PENDING_STATEMENT_ENABLED;
    resetPendingStatementFlagForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
