/**
 * Holder-private signed lineage sidecar: flag-off parity, link API,
 * opt-in export, file safety, and public-surface isolation.
 * Local dummy keys and temp directories only.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sidecarDir = mkdtempSync(path.join(tmpdir(), 'lineage-sidecar-'));
const storeRoot = mkdtempSync(path.join(tmpdir(), 'lineage-store-'));
const repoDataDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../data/lineage-rows',
);
const repoDataExisted = fs.existsSync(repoDataDir);
const verifyRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/verify');

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(storeRoot, 'tasks');
process.env.AGENTS_DIR = path.join(storeRoot, 'agents');
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-lineage-sidecar';
process.env.X402_ENABLED = 'false';
process.env.CHIT_LINEAGE_ROWS_ENABLED = 'false';
process.env.CHIT_LINEAGE_ROWS_DIR = sidecarDir;
process.env.CHIT_IDENTITY_ROWS_ENABLED = 'false';
fs.mkdirSync(process.env.TASK_STORE_DIR, { recursive: true });
fs.mkdirSync(process.env.AGENTS_DIR, { recursive: true });

const {
  LINEAGE_EDGE_CAP,
  LINEAGE_SIDECAR_DIR_MODE,
  LINEAGE_SIDECAR_FILE_MODE,
  LINEAGE_SIDECAR_RETENTION_DAYS_FLOOR,
  canonicalAgentId,
  defaultLineageSidecarDir,
  lineageRowsEnabled,
  lineageSidecarRetention,
  parseLineageSidecar,
  readLineageSidecar,
  receiptLeafHash,
  _resetLineageSidecarQueuesForTest,
  _lineageSidecarOpenLogForTest,
  _resetLineageSidecarOpenLogForTest,
} = await import('../src/lineage-sidecar.js');
const { RETENTION_DAYS_FLOOR } = await import('../src/receipt-policy.js');
const { LOG_REDACT } = await import('../src/logger.js');
const { bookHmacPayload } = await import('../src/agent-book.js');
const { createApp } = await import('../src/server.js');
const { getAIListener, initAIListener } = await import('../src/ai-listener.js');
const { buildReceipt, mergeReceiptView } = await import('../src/receipt.js');
const { loadStoredHolderReceipt } = await import('../src/lineage-sidecar.js');
const { canonicalRegisterRecoverMessage } = await import('../src/agent-registry.js');
const { lateIssueLedger } = await import('../src/usage-settled.js');
const { getIssuerKid, getIssuerPublicKeyJwk } = await import('../src/issuer-key.js');
const { Wallet } = await import('ethers');
const { evaluateLineage, lineageExitCode } = await import(path.join(verifyRoot, 'dist/lineage-rows.js'));
const { verifyReceipt } = await import(path.join(verifyRoot, 'dist/index.js'));

const ENABLED = { CHIT_LINEAGE_ROWS_ENABLED: 'true' };
const children = new Set();
const HINT = '{"error":"possession_required","message":"Send your Chit402 book session from POST /v1/agents/register","docs":"https://www.chit402.com/docs/private-spend"}';
const NOT_FOUND = '{"error":"not_found"}';
const OWNERSHIP = '{"error":"book_ownership_required"}';
const BAD_REQ = '{"error":"invalid_lineage_request"}';
const CORRUPT = '{"error":"sidecar_corrupt"}';

function scratch() {
  return mkdtempSync(path.join(tmpdir(), 'lineage-row-'));
}

function proofFor(agentId, session) {
  const digest = crypto.createHmac('sha256', session).update(bookHmacPayload(agentId, 50)).digest('hex');
  return `sha256=${digest}`;
}

function hexTx() {
  return `0x${crypto.randomBytes(32).toString('hex')}`;
}

let server;
let base;
let issuerHistory;

async function listenApp() {
  const app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

async function closeApp() {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  server = null;
}

async function grab(url, headers = {}, init = {}) {
  const res = await fetch(url, { headers, redirect: 'manual', ...init });
  const body = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    type: res.headers.get('content-type'),
    vary: res.headers.get('vary'),
    cache: res.headers.get('cache-control'),
    allow: res.headers.get('allow'),
    body,
    text: body.toString('utf8'),
  };
}

async function postJson(url, body, headers = {}) {
  return grab(url, { 'content-type': 'application/json', ...headers }, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

async function mintTask(wallet, taskId) {
  const tx = hexTx();
  const listener = getAIListener();
  const task = {
    taskId,
    status: 'completed',
    createdAt: '2026-09-26T17:27:32Z',
    updatedAt: '2026-09-26T17:27:32Z',
    intent: {
      type: 'inference_request',
      model: 'theta/qwen3',
      paymentRail: 'usdc',
      paymentRef: `base:${tx}`,
      amount: '100000',
    },
    feeAmount: '500',
    netAmount: '99500',
    feeBps: 50,
    meta: {
      chain: 'base',
      provider: 'theta-edgecloud',
      payerWallet: wallet.address,
    },
    result: { provider: 'theta-edgecloud', model: 'theta/qwen3' },
  };
  listener.activeTasks.set(task.taskId, task);
  const built = await buildReceipt(task, { persistSignature: true, payerWallet: wallet.address });
  const receipt = mergeReceiptView(built);
  return { task, receipt, tx, taskId, wallet };
}

async function reseal(minted, agentId) {
  minted.task.meta = minted.task.meta || {};
  minted.task.meta.agentId = Number(agentId);
  const built = await buildReceipt(minted.task, {
    persistSignature: true,
    payerWallet: minted.wallet.address,
    agentId: Number(agentId),
  });
  minted.receipt = mergeReceiptView(built);
  return minted;
}

async function registerWallet(wallet, minted) {
  const signatureTimestamp = Math.floor(Date.now() / 1000);
  const walletSignature = await wallet.signMessage(
    canonicalRegisterRecoverMessage(minted.taskId, wallet.address, signatureTimestamp),
  );
  const regRes = await fetch(`${base}/v1/agents/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      task_id: minted.taskId,
      agent_wallet: wallet.address,
      wallet_signature: walletSignature,
      signature_timestamp: signatureTimestamp,
    }),
  });
  const regText = await regRes.text();
  assert.equal(regRes.status, 200, regText);
  const regBody = JSON.parse(regText);
  return { agentId: String(regBody.agent_id), session: regBody.session };
}

async function credit(agentId, wallet, minted) {
  const ledger = lateIssueLedger();
  const credited = await ledger.append(minted.receipt, {
    agentId: Number(agentId),
    payer: wallet.address,
  });
  assert.equal(credited.ok, true, credited.reason || credited.code);
  return credited.entry;
}

function historyForIssuer() {
  const jwk = getIssuerPublicKeyJwk();
  const kid = getIssuerKid();
  return {
    entries: [{
      kid,
      jwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
}

async function verifyBundle(bundle) {
  const report = await evaluateLineage({
    bundle,
    history: issuerHistory,
    offline: true,
  });
  return { ...report, exit_code: lineageExitCode(report) };
}

function fileOf(dir, id, ext) {
  return path.join(dir, `${id}.${ext}`);
}

function mtimesUnder(dir) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const st = fs.lstatSync(full);
      out.set(full, { mtimeMs: st.mtimeMs, size: st.size, mode: st.mode });
      if (st.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

after(async () => {
  for (const child of children) {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
  }
  _resetLineageSidecarQueuesForTest();
  await closeApp();
});

describe('lineage sidecar storage and routes', { concurrency: false }, () => {
  let bookA;
  let bookB;
  let parentA;
  let childA;
  let parentB;
  let childB;

  before(async () => {
    await initAIListener();
    await listenApp();
    issuerHistory = historyForIssuer();

    const walletA = Wallet.createRandom();
    const walletB = Wallet.createRandom();
    parentA = await mintTask(walletA, 'xfuel-lineage-a-parent');
    bookA = await registerWallet(walletA, parentA);
    await reseal(parentA, bookA.agentId);
    childA = await mintTask(walletA, 'xfuel-lineage-a-child');
    await credit(bookA.agentId, walletA, childA);
    await reseal(childA, bookA.agentId);

    parentB = await mintTask(walletB, 'xfuel-lineage-b-parent');
    bookB = await registerWallet(walletB, parentB);
    await reseal(parentB, bookB.agentId);
    childB = await mintTask(walletB, 'xfuel-lineage-b-child');
    await credit(bookB.agentId, walletB, childB);
    await reseal(childB, bookB.agentId);
    bookA.wallet = walletA;
    bookB.wallet = walletB;
  });

  test('the flag is off unless it is exactly true or 1, and health stays silent', async () => {
    assert.equal(lineageRowsEnabled({}), false);
    assert.equal(lineageRowsEnabled({ CHIT_LINEAGE_ROWS_ENABLED: 'false' }), false);
    assert.equal(lineageRowsEnabled({ CHIT_LINEAGE_ROWS_ENABLED: 'TRUE' }), false);
    assert.equal(lineageRowsEnabled({ CHIT_LINEAGE_ROWS_ENABLED: 'true' }), true);
    assert.equal(lineageRowsEnabled({ CHIT_LINEAGE_ROWS_ENABLED: '1' }), true);
    assert.equal(LINEAGE_SIDECAR_RETENTION_DAYS_FLOOR, RETENTION_DAYS_FLOOR);
    assert.deepEqual(lineageSidecarRetention().prune, false);
    const health = await grab(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.text.includes('CHIT_LINEAGE_ROWS_ENABLED'), false);
    assert.equal(health.text.includes('lineage'), false);
  });

  test('T13 flag off export and link stay byte-identical to unmatched and current export', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'false';
    const unmatched = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/does-not-exist`, {});
    assert.equal(unmatched.status, 404);
    assert.equal(unmatched.text, NOT_FOUND);

    for (const headers of [{}, { 'x-xfuel-session': 'wrong-session' }, { 'x-xfuel-session': bookA.session }]) {
      const linked = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
        child_task_id: childA.taskId,
        parent_task_id: parentA.taskId,
        relation: 'delegated_spend',
      }, headers);
      assert.equal(linked.status, unmatched.status);
      assert.equal(linked.text, unmatched.text);
      assert.equal(linked.cache, unmatched.cache);
    }

    const cases = [
      [{}, `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`],
      [{ 'x-xfuel-session': 'wrong-session' }, `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`],
      [{ 'x-xfuel-session': bookA.session }, `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`],
    ];
    const plains = [
      `${base}/v1/agents/${bookA.agentId}/book/export`,
      `${base}/v1/agents/${bookA.agentId}/book/export`,
      `${base}/v1/agents/${bookA.agentId}/book/export`,
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const [headers, url] = cases[i];
      const lineage = await grab(url, headers);
      const plain = await grab(plains[i], headers);
      assert.equal(lineage.status, plain.status);
      assert.equal(lineage.type, plain.type);
      assert.equal(lineage.cache, plain.cache);
      if (lineage.status === 200) {
        const left = lineage.text.replace(/exported_at,[^,]*,/, 'exported_at,TIME,');
        const right = plain.text.replace(/exported_at,[^,]*,/, 'exported_at,TIME,');
        assert.equal(left, right);
      } else {
        assert.equal(lineage.text, plain.text);
      }
    }

    const postCases = [
      [{}, { format: 'lineage', task_id: childA.taskId }],
      [{ 'x-xfuel-session': 'wrong-session' }, { format: 'lineage', task_id: childA.taskId, session: 'wrong-session' }],
      [{ 'x-xfuel-session': bookA.session }, { format: 'lineage', task_id: childA.taskId }],
    ];
    for (const [headers, body] of postCases) {
      const lineage = await postJson(`${base}/v1/agents/${bookA.agentId}/book/export`, body, headers);
      const plainBody = { ...body };
      delete plainBody.format;
      const plain = await postJson(`${base}/v1/agents/${bookA.agentId}/book/export`, plainBody, headers);
      assert.equal(lineage.status, plain.status);
      if (lineage.status === 200) {
        assert.equal(lineage.text.includes('x402.lineage_bundle'), false);
      } else {
        assert.equal(lineage.text, plain.text);
      }
    }
    assert.equal(fs.existsSync(sidecarDir) && fs.readdirSync(sidecarDir).some((name) => name.endsWith('.jsonl')), false);
  });

  test('T13b flag on unauthenticated lineage export matches unauthenticated plain export', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    for (const id of [bookA.agentId, '01', 'abc']) {
      const lineage = await grab(`${base}/v1/agents/${id}/book/export?format=lineage&task_id=${childA.taskId}`);
      const plain = await grab(`${base}/v1/agents/${id}/book/export`);
      assert.equal(lineage.status, 401, id);
      assert.equal(lineage.text, HINT);
      assert.equal(lineage.text, plain.text);
      assert.equal(lineage.status, plain.status);
    }
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'false';
  });

  test('T14 ownership isolation, dual-possession refusal, correction rows, and gateway timing', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const headers = { 'x-xfuel-session': bookA.session };
    _resetLineageSidecarOpenLogForTest();
    const foreignChild = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: parentB.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.deepEqual(_lineageSidecarOpenLogForTest(), []);
    const missingChild = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: 'xfuel-lineage-missing',
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(foreignChild.status, 403);
    assert.equal(foreignChild.text, OWNERSHIP);
    assert.equal(missingChild.status, 403);
    assert.equal(missingChild.text, OWNERSHIP);

    _resetLineageSidecarOpenLogForTest();
    const foreignParent = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentB.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(foreignParent.status, 403);
    assert.equal(foreignParent.text, OWNERSHIP);
    assert.deepEqual(_lineageSidecarOpenLogForTest(), []);

    const exportForeign = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${parentB.taskId}`,
      headers,
    );
    const exportMissing = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=xfuel-lineage-missing`,
      headers,
    );
    assert.equal(exportForeign.status, 403);
    assert.equal(exportForeign.text, OWNERSHIP);
    assert.equal(exportMissing.text, OWNERSHIP);

    const badParent = await postJson(`${base}/v1/agents/${bookB.agentId}/book/lineage/link`, {
      child_task_id: childB.taskId,
      parent_task_id: parentA.taskId,
      parent_agent_id: bookA.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookB.session,
      'x-xfuel-parent-session': 'not-the-parent-session',
    });
    assert.equal(badParent.status, 403);
    assert.equal(fs.existsSync(fileOf(sidecarDir, bookB.agentId, 'jsonl')), false);

    const ledger = lateIssueLedger();
    const inflow = await ledger.appendInflow({
      agentId: bookA.agentId,
      taskId: 'xfuel-lineage-inflow',
      bucket: 'patron',
      allocation: '1000',
      inflowClaim: { as_of: '2026-01-01T00:00:00Z' },
    });
    if (inflow?.ok) {
      const corrected = await ledger.appendInflowCorrection('xfuel-lineage-inflow', Number(bookA.agentId), {
        allocation: '900',
        reason: 'adjust',
      });
      if (corrected?.ok) {
        const refused = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
          child_task_id: corrected.correction_row.task_id,
          parent_task_id: parentA.taskId,
          relation: 'delegated_spend',
        }, headers);
        assert.equal(refused.status, 409);
        assert.equal(JSON.parse(refused.text).error, 'lineage_correction_row_not_linkable');
      }
    }

    const callerTiming = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
      timing: 'settlement_adjacent',
    }, headers);
    assert.equal(callerTiming.status, 400);
    assert.equal(callerTiming.text, BAD_REQ);

    const childRow = ledger.findByTask(childA.taskId);
    const originalRecorded = childRow.recorded_at;
    childRow.recorded_at = 'not-a-time';
    const late = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'subtask_payment',
    }, headers);
    childRow.recorded_at = originalRecorded;
    assert.equal(late.status, 201, late.text);
    assert.equal(JSON.parse(late.text).timing, 'bound_later');

    const aged = await mintTask(bookA.wallet, 'xfuel-lineage-a-aged');
    await credit(bookA.agentId, bookA.wallet, aged);
    await reseal(aged, bookA.agentId);
    const agedRow = ledger.findByTask(aged.taskId);
    agedRow.recorded_at = new Date(Date.now() - 301_000).toISOString();
    const agedLink = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: aged.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(agedLink.status, 201, agedLink.text);
    assert.equal(JSON.parse(agedLink.text).timing, 'bound_later');
  });

  test('T14b body credentials and request-shape matrix are refused', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const url = `${base}/v1/agents/${bookA.agentId}/book/lineage/link`;
    for (const key of ['session', 'proof', 'hmac', 'parent_session', 'parent_book_proof', 'parent_proof', 'parent_hmac']) {
      const res = await postJson(url, {
        child_task_id: childA.taskId,
        parent_task_id: parentA.taskId,
        relation: 'delegated_spend',
        [key]: 'secret',
      }, { 'x-xfuel-session': bookA.session });
      assert.equal(res.status, 400, key);
      assert.equal(res.text, BAD_REQ);
    }
    const bodyOnly = await postJson(url, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
      session: bookA.session,
    });
    assert.equal(bodyOnly.status, 401);
    assert.equal(bodyOnly.text, HINT);

    const shapes = [
      { child_task_id: childA.taskId, parent_task_id: parentA.taskId, parent_receipt_hash: 'ab'.repeat(32), relation: 'delegated_spend' },
      { child_task_id: childA.taskId, relation: 'delegated_spend' },
      { child_task_id: childA.taskId, parent_agent_id: bookA.agentId, parent_task_id: parentA.taskId, relation: 'delegated_spend' },
      { child_task_id: childA.taskId, parent_task_id: parentA.taskId, relation: 'delegated_spend' },
    ];
    const headerSets = [
      { 'x-xfuel-session': bookA.session },
      { 'x-xfuel-session': bookA.session },
      { 'x-xfuel-session': bookA.session },
      { 'x-xfuel-session': bookA.session, 'x-xfuel-parent-session': bookB.session },
    ];
    for (let i = 0; i < shapes.length; i += 1) {
      const res = await postJson(url, shapes[i], headerSets[i]);
      assert.equal(res.status, 400, JSON.stringify(shapes[i]));
      assert.equal(res.text, BAD_REQ);
    }
  });

  test('T15 unconfirmed cross-book export stays incomplete and parent export stays isolated', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    _resetLineageSidecarOpenLogForTest();
    const linked = await postJson(`${base}/v1/agents/${bookB.agentId}/book/lineage/link`, {
      child_task_id: childB.taskId,
      parent_receipt_hash: receiptLeafHash(
        parentA.taskId,
        lateIssueLedger().findByTask(parentA.taskId).row_hash,
      ),
      relation: 'a2a_handoff',
    }, { 'x-xfuel-session': bookB.session });
    assert.equal(linked.status, 201, linked.text);
    const edge = JSON.parse(linked.text);
    assert.equal(edge.parent_consent, 'unconfirmed');
    assert.equal(edge.parent.book_ref, null);
    assert.equal(edge.parent.task_id, null);
    assert.equal(JSON.stringify(edge).includes(parentA.taskId), false);
    assert.equal(Object.prototype.hasOwnProperty.call(edge.parent, 'agent_id'), false);

    _resetLineageSidecarOpenLogForTest();
    const childExport = await grab(
      `${base}/v1/agents/${bookB.agentId}/book/export?format=lineage&task_id=${childB.taskId}`,
      { 'x-xfuel-session': bookB.session },
    );
    assert.equal(childExport.status, 200, childExport.text);
    const childOpens = _lineageSidecarOpenLogForTest().join('\n');
    assert.equal(childOpens.includes(`${bookA.agentId}.jsonl`), false);
    assert.equal(childOpens.includes(`${bookA.agentId}.bookref`), false);
    const bundle = JSON.parse(childExport.text);
    assert.equal(bundle.schema, 'x402.lineage_bundle.v1');
    assert.equal(bundle.opaque_nodes.length, 1);
    assert.equal(bundle.opaque_nodes[0].book_ref, null);
    assert.equal(bundle.root_receipt_hash, bundle.opaque_nodes[0].receipt_hash);
    const alone = await verifyBundle(bundle);
    assert.equal(alone.exit_code, 2, JSON.stringify(alone));

    const parentExport = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${parentA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(parentExport.status, 200, parentExport.text);
    const parentBundle = JSON.parse(parentExport.text);
    assert.equal(parentBundle.edges.some((edge) => edge.child.task_id === childB.taskId), false);
    assert.equal(JSON.stringify(parentBundle).includes(childB.taskId), false);
    _resetLineageSidecarOpenLogForTest();
    const parentExportAgain = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${parentA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(parentExportAgain.status, 200, parentExportAgain.text);
    const opens = _lineageSidecarOpenLogForTest().join('\n');
    assert.equal(opens.includes(`${bookB.agentId}.jsonl`), false);
    assert.equal(opens.includes(`${bookB.agentId}.bookref`), false);

    const parentReceipt = bundle.receipts.length
      ? null
      : null;
    const parentStored = parentBundle.receipts.find((wrap) => wrap.receipt.task_id === parentA.taskId);
    assert.ok(parentStored);
    const merged = {
      ...bundle,
      receipts: [...bundle.receipts, parentStored],
      opaque_nodes: [],
      root_receipt_hash: parentStored.receipt_hash,
    };
    const mergedGot = await verifyBundle(merged);
    assert.equal(mergedGot.exit_code, 2, JSON.stringify(mergedGot));
    assert.equal(mergedGot.reason, 'lineage_cross_book_unverified');
    void parentReceipt;
  });

  test('T15b dual-possession merge verifies', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const walletC = Wallet.createRandom();
    const parentC = await mintTask(walletC, 'xfuel-lineage-c-parent');
    const bookC = await registerWallet(walletC, parentC);
    await reseal(parentC, bookC.agentId);
    const walletD = Wallet.createRandom();
    const childD = await mintTask(walletD, 'xfuel-lineage-d-child');
    const bookD = await registerWallet(walletD, childD);
    await reseal(childD, bookD.agentId);

    const linked = await postJson(`${base}/v1/agents/${bookD.agentId}/book/lineage/link`, {
      child_task_id: childD.taskId,
      parent_task_id: parentC.taskId,
      parent_agent_id: bookC.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookD.session,
      'x-xfuel-parent-session': bookC.session,
    });
    assert.equal(linked.status, 201, linked.text);
    const edge = JSON.parse(linked.text);
    assert.equal(edge.parent_consent, 'dual_possession');
    assert.equal(edge.cross_book, true);
    assert.equal(typeof edge.parent.book_ref, 'string');
    assert.equal(edge.parent.book_ref.length, 32);

    const childExport = await grab(
      `${base}/v1/agents/${bookD.agentId}/book/export?format=lineage&task_id=${childD.taskId}`,
      { 'x-xfuel-session': bookD.session },
    );
    const parentExport = await grab(
      `${base}/v1/agents/${bookC.agentId}/book/export?format=lineage&task_id=${parentC.taskId}`,
      { 'x-xfuel-session': bookC.session },
    );
    const childBundle = JSON.parse(childExport.text);
    const parentBundle = JSON.parse(parentExport.text);
    const merged = {
      ...childBundle,
      receipts: [...childBundle.receipts, ...parentBundle.receipts],
      opaque_nodes: [],
      root_receipt_hash: parentBundle.receipts[0].receipt_hash,
    };
    const got = await verifyBundle(merged);
    assert.equal(got.exit_code, 0, JSON.stringify(got));
  });

  test('T15c durable book ref survives restart and corrupt refs fail closed', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const first = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(first.status, 200, first.text);
    const before = JSON.parse(first.text);
    const refs = new Set(before.edges.map((edge) => edge.child.book_ref));
    assert.equal(refs.size, 1);
    const bookrefPath = fileOf(sidecarDir, bookA.agentId, 'bookref');
    const storedRef = fs.readFileSync(bookrefPath, 'utf8');
    assert.match(storedRef, /^[0-9a-f]{32}\n$/);

    await closeApp();
    await listenApp();
    issuerHistory = historyForIssuer();
    const again = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'subtask_payment',
    }, { 'x-xfuel-session': bookA.session });
    assert.equal(again.status, 200, again.text);
    const exported = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    const after = JSON.parse(exported.text);
    for (const edge of after.edges) {
      assert.equal(edge.child.book_ref, storedRef.trim());
    }

    const journal = fileOf(sidecarDir, bookA.agentId, 'jsonl');
    const journalBytes = fs.readFileSync(journal);
    fs.unlinkSync(bookrefPath);
    const missingLink = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookA.session });
    const missingExport = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(missingLink.status, 500);
    assert.equal(missingLink.text, CORRUPT);
    assert.equal(missingExport.status, 500);
    assert.equal(missingExport.text, CORRUPT);
    assert.equal(fs.existsSync(bookrefPath), false);
    fs.writeFileSync(bookrefPath, storedRef, { mode: 0o600 });

    fs.writeFileSync(bookrefPath, 'zzzz\n');
    const malformed = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(malformed.status, 500);
    assert.equal(malformed.text, CORRUPT);
    fs.writeFileSync(bookrefPath, storedRef, { mode: 0o600 });

    fs.writeFileSync(bookrefPath, storedRef.slice(0, 10));
    const truncated = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(truncated.status, 500);
    fs.writeFileSync(bookrefPath, storedRef, { mode: 0o600 });

    const target = path.join(scratch(), 'ref-target');
    fs.writeFileSync(target, storedRef);
    fs.unlinkSync(bookrefPath);
    fs.symlinkSync(target, bookrefPath);
    const linked = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(linked.status, 500);
    fs.unlinkSync(bookrefPath);
    fs.writeFileSync(bookrefPath, storedRef, { mode: 0o600 });
    assert.deepEqual(fs.readFileSync(journal), journalBytes);
  });

  test('T15d parent book ref is created once after dual possession and not on failure', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const walletE = Wallet.createRandom();
    const parentE = await mintTask(walletE, 'xfuel-lineage-e-parent');
    const bookE = await registerWallet(walletE, parentE);
    await reseal(parentE, bookE.agentId);
    const walletF = Wallet.createRandom();
    const childF = await mintTask(walletF, 'xfuel-lineage-f-child');
    const bookF = await registerWallet(walletF, childF);
    await reseal(childF, bookF.agentId);
    const walletG = Wallet.createRandom();
    const childG = await mintTask(walletG, 'xfuel-lineage-g-child');
    const bookG = await registerWallet(walletG, childG);
    await reseal(childG, bookG.agentId);

    assert.equal(fs.existsSync(fileOf(sidecarDir, bookE.agentId, 'bookref')), false);
    const failed = await postJson(`${base}/v1/agents/${bookF.agentId}/book/lineage/link`, {
      child_task_id: childF.taskId,
      parent_task_id: parentE.taskId,
      parent_agent_id: bookE.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookF.session,
      'x-xfuel-parent-session': 'bad-parent',
    });
    assert.equal(failed.status, 403);
    assert.equal(fs.existsSync(fileOf(sidecarDir, bookE.agentId, 'bookref')), false);

    const [one, two] = await Promise.all([
      postJson(`${base}/v1/agents/${bookF.agentId}/book/lineage/link`, {
        child_task_id: childF.taskId,
        parent_task_id: parentE.taskId,
        parent_agent_id: bookE.agentId,
        relation: 'a2a_handoff',
      }, {
        'x-xfuel-session': bookF.session,
        'x-xfuel-parent-session': bookE.session,
      }),
      postJson(`${base}/v1/agents/${bookG.agentId}/book/lineage/link`, {
        child_task_id: childG.taskId,
        parent_task_id: parentE.taskId,
        parent_agent_id: bookE.agentId,
        relation: 'a2a_handoff',
      }, {
        'x-xfuel-session': bookG.session,
        'x-xfuel-parent-session': bookE.session,
      }),
    ]);
    assert.equal(one.status, 201, one.text);
    assert.equal(two.status, 201, two.text);
    const refOne = JSON.parse(one.text).parent.book_ref;
    const refTwo = JSON.parse(two.text).parent.book_ref;
    assert.equal(refOne, refTwo);
    assert.equal(fs.readFileSync(fileOf(sidecarDir, bookE.agentId, 'bookref'), 'utf8'), `${refOne}\n`);

    await closeApp();
    await listenApp();
    issuerHistory = historyForIssuer();
    const again = await postJson(`${base}/v1/agents/${bookF.agentId}/book/lineage/link`, {
      child_task_id: childF.taskId,
      parent_task_id: parentE.taskId,
      parent_agent_id: bookE.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookF.session,
      'x-xfuel-parent-session': bookE.session,
    });
    assert.equal(again.status, 200, again.text);
    assert.equal(JSON.parse(again.text).parent.book_ref, refOne);
  });

  test('T16 POST lineage export is refused, retries are idempotent, and consent is not upgraded', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const posted = await postJson(`${base}/v1/agents/${bookA.agentId}/book/export`, {
      format: 'lineage',
      task_id: childA.taskId,
    }, { 'x-xfuel-session': bookA.session });
    assert.equal(posted.status, 400);
    assert.equal(JSON.parse(posted.text).error, 'lineage_export_post_refused');

    const journal = fileOf(sidecarDir, bookA.agentId, 'jsonl');
    const before = fs.readFileSync(journal, 'utf8');
    const linesBefore = before.trim().split('\n').length;
    const retry = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'subtask_payment',
    }, { 'x-xfuel-session': bookA.session });
    assert.equal(retry.status, 200, retry.text);
    const stored = JSON.parse(retry.text);
    const after = fs.readFileSync(journal, 'utf8');
    assert.equal(after.trim().split('\n').length, linesBefore);
    const line = after.trim().split('\n').find((row) => row.includes(stored.edge_id));
    assert.equal(line, JSON.stringify(stored));
    const childRow = lateIssueLedger().findByTask(childA.taskId);
    const originalRecorded = childRow.recorded_at;
    childRow.recorded_at = new Date(Date.now() - 301_000).toISOString();
    const agedRetry = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'subtask_payment',
    }, { 'x-xfuel-session': bookA.session });
    childRow.recorded_at = originalRecorded;
    assert.equal(agedRetry.status, 200, agedRetry.text);
    assert.equal(agedRetry.text, retry.text);
    assert.equal(JSON.parse(agedRetry.text).timing, stored.timing);

    const otherParent = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_receipt_hash: '11'.repeat(32),
      relation: 'subtask_payment',
    }, { 'x-xfuel-session': bookA.session });
    assert.equal(otherParent.status, 409);
    assert.equal(JSON.parse(otherParent.text).error, 'conflicting_parent');

    const otherRelation = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookA.session });
    assert.equal(otherRelation.status, 409);
    assert.equal(JSON.parse(otherRelation.text).error, 'lineage_conflicting_relation');

    const unconfirmed = JSON.parse((await grab(
      `${base}/v1/agents/${bookB.agentId}/book/export?format=lineage&task_id=${childB.taskId}`,
      { 'x-xfuel-session': bookB.session },
    )).text).edges[0];
    const upgrade = await postJson(`${base}/v1/agents/${bookB.agentId}/book/lineage/link`, {
      child_task_id: childB.taskId,
      parent_task_id: parentA.taskId,
      parent_agent_id: bookA.agentId,
      relation: unconfirmed.relation,
    }, {
      'x-xfuel-session': bookB.session,
      'x-xfuel-parent-session': bookA.session,
    });
    assert.equal(upgrade.status, 200, upgrade.text);
    assert.equal(JSON.parse(upgrade.text).parent_consent, 'unconfirmed');
    assert.equal(JSON.parse(upgrade.text).edge_id, unconfirmed.edge_id);
  });

  test('T17 file safety, read-only export, gitignore, and bookref crash durability', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const src = fs.readFileSync(new URL('../src/lineage-sidecar.js', import.meta.url), 'utf8');
    assert.match(src, /O_NOFOLLOW/);
    assert.match(src, /fsyncSync/);
    assert.match(src, /ftruncateSync/);
    assert.equal(src.includes('lineageOf'), false);

    const emptyDir = mkdtempSync(path.join(tmpdir(), 'lineage-empty-'));
    const missingDir = path.join(emptyDir, 'missing-lineage');
    const prev = process.env.CHIT_LINEAGE_ROWS_DIR;
    process.env.CHIT_LINEAGE_ROWS_DIR = missingDir;
    const read = readLineageSidecar(bookA.agentId, { dir: missingDir, env: ENABLED });
    assert.equal(read.ok, true);
    assert.deepEqual(read.rows, []);
    assert.equal(fs.existsSync(missingDir), false);
    const exported = await grab(
      `${base}/v1/agents/${bookB.agentId}/book/export?format=lineage&task_id=${parentB.taskId}`,
      { 'x-xfuel-session': bookB.session },
    );
    const created = fs.existsSync(missingDir);
    process.env.CHIT_LINEAGE_ROWS_DIR = prev;
    assert.equal(exported.status, 200, exported.text);
    assert.equal(created, false);

    const ignore = spawnSync('git', ['check-ignore', '-q', 'data/lineage-rows/1.jsonl'], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    });
    assert.equal(ignore.status, 0);
    const tmpIgnore = spawnSync('git', ['check-ignore', '-q', 'data/lineage-rows/1.bookref.tmp'], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    });
    assert.equal(tmpIgnore.status, 0);

    const realDir = scratch();
    fs.chmodSync(realDir, 0o700);
    const linkParent = scratch();
    const symlinkDir = path.join(linkParent, 'via');
    fs.symlinkSync(realDir, symlinkDir);
    assert.equal(readLineageSidecar('1', { dir: symlinkDir, env: ENABLED }).corrupt, true);

    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    const target = path.join(scratch(), 'jsonl-target');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, fileOf(dir, '1', 'jsonl'));
    const linkedRead = readLineageSidecar('1', { dir, env: ENABLED });
    assert.equal(linkedRead.corrupt, true);

    const tornDir = scratch();
    fs.chmodSync(tornDir, 0o700);
    fs.writeFileSync(fileOf(tornDir, '2', 'jsonl'), '{"schema":"x402.lineage_row.v1"', { mode: 0o600 });
    assert.equal(readLineageSidecar('2', { dir: tornDir, env: ENABLED }).corrupt, true);
    const validLine = fs.readFileSync(fileOf(sidecarDir, bookA.agentId, 'jsonl'), 'utf8').trim().split('\n')[0];
    fs.writeFileSync(fileOf(tornDir, bookA.agentId, 'jsonl'), validLine, { mode: 0o600 });
    assert.equal(readLineageSidecar(bookA.agentId, { dir: tornDir, env: ENABLED }).corrupt, true);
    fs.writeFileSync(fileOf(tornDir, '2', 'jsonl'), '{}\n');
    assert.equal(readLineageSidecar('2', { dir: tornDir, env: ENABLED }).corrupt, true);
    fs.writeFileSync(fileOf(tornDir, '2', 'jsonl'), Buffer.from([0xff, 0x0a]));
    assert.equal(readLineageSidecar('2', { dir: tornDir, env: ENABLED }).corrupt, true);
    const utfRow = JSON.parse(validLine);
    const utfText = `${JSON.stringify(utfRow).replace(utfRow.child.task_id, `${utfRow.child.task_id}`)}\n`;
    const utfBuf = Buffer.from(utfText, 'utf8');
    const taskAt = utfBuf.indexOf(Buffer.from(utfRow.child.task_id, 'utf8'));
    utfBuf[taskAt] = 0xff;
    fs.writeFileSync(fileOf(tornDir, bookA.agentId, 'jsonl'), utfBuf, { mode: 0o600 });
    assert.equal(readLineageSidecar(bookA.agentId, { dir: tornDir, env: ENABLED }).corrupt, true);
    fs.writeFileSync(fileOf(tornDir, '2', 'jsonl'), '{"schema":"x402.lineage_row.v1","schema":"x"}\n');
    assert.equal(readLineageSidecar('2', { dir: tornDir, env: ENABLED }).corrupt, true);
    const dupLine = validLine.replace('"schema":"x402.lineage_row.v1"', '"schema":"x402.lineage_row.v1","schema":"x402.lineage_row.v1"');
    fs.writeFileSync(fileOf(tornDir, bookA.agentId, 'jsonl'), `${dupLine}\n`, { mode: 0o600 });
    assert.equal(readLineageSidecar(bookA.agentId, { dir: tornDir, env: ENABLED }).corrupt, true);
    const shortFs = {
      ...fs,
      constants: fs.constants,
      lstatSync: (...args) => fs.lstatSync(...args),
      openSync: (...args) => fs.openSync(...args),
      fstatSync: (...args) => fs.fstatSync(...args),
      closeSync: (...args) => fs.closeSync(...args),
      readSync: (fd, buf, off, len, pos) => {
        const first = Buffer.from(`${validLine}\n`, 'utf8');
        if (off >= first.length) return 0;
        const n = Math.min(len, first.length - off);
        first.copy(buf, off, off, off + n);
        return n;
      },
    };
    fs.writeFileSync(fileOf(tornDir, bookA.agentId, 'jsonl'), `${validLine}\n${validLine}\n`, { mode: 0o600 });
    assert.equal(readLineageSidecar(bookA.agentId, { dir: tornDir, env: ENABLED, fs: shortFs }).corrupt, true);

    const journal = fileOf(sidecarDir, bookA.agentId, 'jsonl');
    assert.equal(fs.statSync(sidecarDir).mode & 0o777, LINEAGE_SIDECAR_DIR_MODE);
    assert.equal(fs.statSync(journal).mode & 0o777, LINEAGE_SIDECAR_FILE_MODE);
    assert.equal(fs.statSync(fileOf(sidecarDir, bookA.agentId, 'bookref')).mode & 0o777, LINEAGE_SIDECAR_FILE_MODE);

    const capChild = await mintTask(bookA.wallet, 'xfuel-lineage-a-cap');
    await credit(bookA.agentId, bookA.wallet, capChild);
    await reseal(capChild, bookA.agentId);
    const capDir = scratch();
    fs.chmodSync(capDir, 0o700);
    const sample = JSON.parse(fs.readFileSync(journal, 'utf8').trim().split('\n')[0]);
    const lines = [];
    for (let i = 0; i < LINEAGE_EDGE_CAP; i += 1) {
      const row = {
        ...sample,
        edge_id: i.toString(16).padStart(32, '0'),
        child: { ...sample.child, receipt_hash: crypto.createHash('sha256').update(`c${i}`).digest('hex') },
        parent: { ...sample.parent, receipt_hash: crypto.createHash('sha256').update(`p${i}`).digest('hex') },
      };
      lines.push(JSON.stringify(row));
    }
    fs.writeFileSync(fileOf(capDir, bookA.agentId, 'jsonl'), `${lines.join('\n')}\n`, { mode: 0o600 });
    fs.writeFileSync(fileOf(capDir, bookA.agentId, 'bookref'), fs.readFileSync(fileOf(sidecarDir, bookA.agentId, 'bookref')), { mode: 0o600 });
    process.env.CHIT_LINEAGE_ROWS_DIR = capDir;
    const capped = await postJson(`${base}/v1/agents/${bookA.agentId}/book/lineage/link`, {
      child_task_id: capChild.taskId,
      parent_receipt_hash: '22'.repeat(32),
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookA.session });
    process.env.CHIT_LINEAGE_ROWS_DIR = sidecarDir;
    assert.equal(capped.status, 409, capped.text);
    assert.equal(JSON.parse(capped.text).error, 'lineage_sidecar_cap');

    const crashDir = scratch();
    fs.chmodSync(crashDir, 0o700);
    fs.writeFileSync(fileOf(crashDir, '9', 'bookref'), 'abcd\n', { mode: 0o600 });
    const partial = readLineageSidecar('9', { dir: crashDir, env: ENABLED });
    assert.equal(partial.corrupt, false);
    const { resolveBookref } = await import('../src/lineage-sidecar.js');
    const refused = resolveBookref('9', { create: false, opts: { dir: crashDir, env: ENABLED } });
    assert.equal(refused.ok, false);

    const status = spawnSync('git', ['status', '--porcelain', '--', 'data/lineage-rows'], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      encoding: 'utf8',
    });
    assert.equal(status.stdout.trim(), '');
    assert.equal(fs.existsSync(repoDataDir), repoDataExisted);
    assert.equal(defaultLineageSidecarDir().endsWith(`${path.sep}data${path.sep}lineage-rows`), true);
    assert.equal(canonicalAgentId('01'), null);
  });

  test('T17 stale bookref temp symlink is refused and opposite-direction locks finish', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const walletH = Wallet.createRandom();
    const parentH = await mintTask(walletH, 'xfuel-lineage-h-parent');
    const bookH = await registerWallet(walletH, parentH);
    await reseal(parentH, bookH.agentId);
    const tmp = fileOf(sidecarDir, bookH.agentId, 'bookref.tmp');
    const target = path.join(scratch(), 'tmp-target');
    fs.writeFileSync(target, `${'ab'.repeat(16)}\n`);
    fs.mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(target, tmp);
    const walletI = Wallet.createRandom();
    const childI = await mintTask(walletI, 'xfuel-lineage-i-child');
    const bookI = await registerWallet(walletI, childI);
    await reseal(childI, bookI.agentId);
    const refused = await postJson(`${base}/v1/agents/${bookI.agentId}/book/lineage/link`, {
      child_task_id: childI.taskId,
      parent_task_id: parentH.taskId,
      parent_agent_id: bookH.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookI.session,
      'x-xfuel-parent-session': bookH.session,
    });
    assert.equal(refused.status, 500, refused.text);
    assert.equal(fs.readFileSync(target, 'utf8'), `${'ab'.repeat(16)}\n`);
    fs.unlinkSync(tmp);

    const started = Date.now();
    const [left, right] = await Promise.all([
      postJson(`${base}/v1/agents/${bookI.agentId}/book/lineage/link`, {
        child_task_id: childI.taskId,
        parent_task_id: parentH.taskId,
        parent_agent_id: bookH.agentId,
        relation: 'a2a_handoff',
      }, {
        'x-xfuel-session': bookI.session,
        'x-xfuel-parent-session': bookH.session,
      }),
      postJson(`${base}/v1/agents/${bookH.agentId}/book/lineage/link`, {
        child_task_id: parentH.taskId,
        parent_task_id: childI.taskId,
        parent_agent_id: bookI.agentId,
        relation: 'a2a_handoff',
      }, {
        'x-xfuel-session': bookH.session,
        'x-xfuel-parent-session': bookI.session,
      }),
    ]);
    assert.ok(Date.now() - started < 15000);
    assert.equal(left.status, 201, left.text);
    assert.equal(right.status, 201, right.text);
  });

  test('T18 export writes nothing extra, strips unsigned parent fields, and public surfaces stay clean', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    parentA.task.parent_ref = parentA.taskId;
    parentA.task.lineage = { unsigned: true };
    const before = mtimesUnder(sidecarDir);
    const ledger = lateIssueLedger();
    const snapBefore = JSON.stringify(ledger.findByTask(childA.taskId));
    const exported = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      { 'x-xfuel-session': bookA.session },
    );
    assert.equal(exported.status, 200, exported.text);
    const after = mtimesUnder(sidecarDir);
    for (const [file, st] of before) {
      const next = after.get(file);
      assert.ok(next, file);
      assert.equal(next.mtimeMs, st.mtimeMs, file);
      assert.equal(next.size, st.size, file);
    }
    assert.equal(JSON.stringify(ledger.findByTask(childA.taskId)), snapBefore);

    const bundle = JSON.parse(exported.text);
    for (const wrap of bundle.receipts) {
      assert.equal(Object.prototype.hasOwnProperty.call(wrap.receipt, 'parent_ref'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(wrap.receipt, 'lineage'), false);
      const source = await loadStoredHolderReceipt(wrap.receipt.task_id, {
        ledger,
        findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      });
      assert.ok(source, wrap.receipt.task_id);
      assert.equal(wrap.receipt.issuer_signature.jws, source.issuer_signature.jws);
      const bundledExit = await verifyReceipt(wrap.receipt, {
        offline: true,
        jwks: { keys: [getIssuerPublicKeyJwk()] },
        trustedKids: [getIssuerKid()],
        fetchJwks: false,
      });
      const sourceExit = await verifyReceipt(source, {
        offline: true,
        jwks: { keys: [getIssuerPublicKeyJwk()] },
        trustedKids: [getIssuerKid()],
        fetchJwks: false,
      });
      assert.equal(bundledExit.verdict?.exit_code, sourceExit.verdict?.exit_code);
    }

    const surfaces = [
      `${base}/receipt/${parentA.taskId}`,
      `${base}/receipt/${parentA.taskId}?format=json`,
      `${base}/receipt/${parentA.taskId}.json`,
      `${base}/receipt/${parentA.taskId}?format=auditor`,
      `${base}/receipt/${parentA.taskId}/preimage`,
      `${base}/receipt/chit-lineage-missing-404`,
      `${base}/v1/agents/${bookA.agentId}/book`,
      `${base}/.well-known/jwks.json`,
      `${base}/v1/agents/${bookA.agentId}/book/export`,
      `${base}/health`,
    ];
    for (const url of surfaces) {
      const res = await grab(url, { 'x-xfuel-session': bookA.session });
      assert.equal(res.text.includes('x402.lineage_row'), false, url);
      assert.equal(res.text.includes('x402.lineage_bundle'), false, url);
      if (bundle.edges[0]) {
        assert.equal(res.text.includes(bundle.edges[0].edge_id), false, url);
        assert.equal(res.text.includes(bundle.edges[0].child.book_ref), false, url);
      }
    }

    for (const pathName of [
      'x-xfuel-parent-session',
      'req.headers["x-xfuel-parent-session"]',
      'headers["x-xfuel-parent-session"]',
      'res.headers["x-xfuel-parent-session"]',
      'x-xfuel-parent-book-proof',
      'req.headers["x-xfuel-parent-book-proof"]',
      'headers["x-xfuel-parent-book-proof"]',
      'res.headers["x-xfuel-parent-book-proof"]',
    ]) {
      assert.equal(LOG_REDACT.paths.includes(pathName), true, pathName);
    }
    const sidecarSrc = fs.readFileSync(new URL('../src/lineage-sidecar.js', import.meta.url), 'utf8');
    assert.equal(sidecarSrc.includes('console.'), false);
    assert.equal(sidecarSrc.includes("from './logger.js'"), false);
  });

  test('T18b lineageOf stops on cycles and stays unchanged on an acyclic chain', async () => {
    const { UsageSettledLedger } = await import('../src/usage-settled.js');
    const ledger = new UsageSettledLedger({ persist: false });
    const row = (taskId, parentRef) => ({
      task_id: taskId,
      payment_ref: `base:${taskId}`,
      parent_ref: parentRef,
      agent_id: 1,
    });
    ledger.entries.push(row('leaf', 'mid'), row('mid', 'root'), row('root', null));
    for (const entry of ledger.entries) {
      ledger.byTask.set(entry.task_id, entry);
      ledger.byRef.set(entry.payment_ref, entry);
    }
    const acyclic = ledger.lineageOf('leaf');
    assert.deepEqual(acyclic.ancestors.map((entry) => entry.task_id), ['mid', 'root']);
    assert.equal(acyclic.root.task_id, 'root');
    assert.equal(acyclic.depth, 2);

    const loop = new UsageSettledLedger({ persist: false });
    const a = row('cycle-a', 'cycle-b');
    const b = row('cycle-b', 'cycle-a');
    const self = row('cycle-self', 'cycle-self');
    loop.entries.push(a, b, self);
    for (const entry of loop.entries) {
      loop.byTask.set(entry.task_id, entry);
      loop.byRef.set(entry.payment_ref, entry);
    }
    const started = Date.now();
    const two = loop.lineageOf('cycle-a');
    const one = loop.lineageOf('cycle-self');
    assert.ok(Date.now() - started < 1000);
    assert.equal(two.ancestors.length, 1);
    assert.equal(two.ancestors[0].task_id, 'cycle-b');
    assert.equal(one.ancestors.length, 0);

    const deep = new UsageSettledLedger({ persist: false });
    for (let i = 0; i < 70; i += 1) {
      const entry = row(`hop-${i}`, i === 69 ? null : `hop-${i + 1}`);
      deep.entries.push(entry);
      deep.byTask.set(entry.task_id, entry);
      deep.byRef.set(entry.payment_ref, entry);
    }
    const capped = deep.lineageOf('hop-0');
    assert.equal(capped.ancestors.length, 64);
  });
});
