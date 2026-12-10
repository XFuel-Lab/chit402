/**
 * Served-record goldens captured from unmodified main.
 * Byte compares are un-normalized.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeLine, LAYOUT } from '../../../packages/cs2-core/line/index.mjs';
import { SAMPLE } from '../../../packages/cs2-core/line/sample.mjs';
import { bookLeaf, openIntake, readIntakeLeaves, setHouseIntakeDir, updateLeaf } from '../../chit-store/intake.js';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';
process.env.ISSUER_TEST_KEY = '1';
process.env.ISSUER_HISTORY_TEST_ROTATION = 'true';
process.env.ISSUER_KEY_NOT_BEFORE = '2020-01-01T00:00:00.000Z';
delete process.env.PENDING_STATEMENT_ENABLED;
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

const { splitCompletionPieces } = await import('../src/openai-gateway.js');

function streamBytes(content) {
  const pieces = splitCompletionPieces(content);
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
    let envelope;
    try {
      envelope = await createPendingStatement(row, `http://127.0.0.1:9/receipt/${pendingId}`);
    } finally {
      Date.now = realNow;
      delete process.env.PENDING_STATEMENT_ENABLED;
      resetPendingStatementFlagForTests();
    }
    const payload = Buffer.from(envelope.jws.split('.')[1], 'base64url');
    assert.deepEqual(payload, golden('pending-statement-payload.json'));
  } finally {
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
