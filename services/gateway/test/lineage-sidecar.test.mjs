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
process.env.M2M_RATE_MAX_HITS = '10000';
process.env.CHIT_LINEAGE_ROWS_DIR = sidecarDir;
process.env.CHIT_IDENTITY_ROWS_ENABLED = 'false';
fs.mkdirSync(process.env.TASK_STORE_DIR, { recursive: true });
fs.mkdirSync(process.env.AGENTS_DIR, { recursive: true });

const {
  FLOCK_BIN,
  LINEAGE_EDGE_CAP,
  LINEAGE_FILE_CAP_BYTES,
  LINEAGE_OPAQUE_CAP,
  LINEAGE_SIDECAR_DIR_MODE,
  LINEAGE_SIDECAR_FILE_MODE,
  LINEAGE_SIDECAR_RETENTION_DAYS_FLOOR,
  LINEAGE_WALK_CAP,
  bodyHasCredentialKeys,
  canonicalAgentId,
  classifyLinkBody,
  defaultLineageSidecarDir,
  gatewayTiming,
  isStoredLineageRow,
  lineageRowsEnabled,
  lineageSidecarRetention,
  linkLineageEdge,
  parseLineageSidecar,
  paymentKeyFromReceipt,
  queryFormatIsLineage,
  readLineageSidecar,
  receiptLeafHash,
  requestBodyHasDuplicateKeys,
  requestWantsLineageExport,
  resolveLineageSidecarDir,
  _resetLineageSidecarQueuesForTest,
  _disableLineageSidecarOpenLogForTest,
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
const { computeJwkThumbprint, getIssuerKid, getIssuerPublicKeyJwk, jwsSigningInput, signJws } = await import('../src/issuer-key.js');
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
    etag: res.headers.get('etag'),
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

function snapshotTree(dir) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const st = fs.lstatSync(full);
      out.set(full, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        mode: st.mode,
        ino: st.ino,
        bytes: st.isFile() ? Buffer.from(fs.readFileSync(full)) : null,
      });
      if (st.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

function assertTreeUnchanged(before, after, label) {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), label);
  for (const [file, st] of before) {
    const next = after.get(file);
    assert.ok(next, `${label} ${file}`);
    assert.equal(next.mtimeMs, st.mtimeMs, `${label} mtime ${file}`);
    assert.equal(next.size, st.size, `${label} size ${file}`);
    assert.equal(next.ino, st.ino, `${label} inode ${file}`);
    if (st.bytes) assert.deepEqual(next.bytes, st.bytes, `${label} bytes ${file}`);
  }
}

function tracingFs(onOpen) {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'openSync') {
        return (file, flags, mode) => {
          onOpen(String(file), flags);
          return target.openSync(file, flags, mode);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function firstLockOrder(opens) {
  const order = [];
  for (const file of opens) {
    if (!file.endsWith('.lock')) continue;
    const name = path.basename(file);
    if (order.at(-1) !== name) order.push(name);
  }
  return order;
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
      assert.equal(linked.vary, unmatched.vary);
      assert.equal(linked.etag, unmatched.etag);
      assert.equal(linked.type, unmatched.type);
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
    _disableLineageSidecarOpenLogForTest();
    readLineageSidecar(bookA.agentId, { dir: sidecarDir, env: ENABLED });
    assert.deepEqual(_lineageSidecarOpenLogForTest(), []);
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
    const statuses = [left.status, right.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409], `${left.text} ${right.text}`);
    const rejected = left.status === 409 ? left : right;
    assert.equal(JSON.parse(rejected.text).error, 'lineage_cycle');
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

  test('link shape, sidecar fail-closed, timing, loader, and canonical ids stay pinned', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const headers = { 'x-xfuel-session': bookA.session };
    const url = `${base}/v1/agents/${bookA.agentId}/book/lineage/link`;

    const suppliedRef = await postJson(url, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
      parent_book_ref: 'ab'.repeat(16),
    }, headers);
    assert.equal(suppliedRef.status, 400);
    assert.equal(suppliedRef.text, BAD_REQ);

    const walletGap = Wallet.createRandom();
    const parentGap = await mintTask(walletGap, 'xfuel-lineage-gap-parent');
    const bookGap = await registerWallet(walletGap, parentGap);
    await reseal(parentGap, bookGap.agentId);
    const childGap = await mintTask(walletGap, 'xfuel-lineage-gap-child');
    await credit(bookGap.agentId, walletGap, childGap);
    await reseal(childGap, bookGap.agentId);
    const parentHeadersOnUnconfirmed = await postJson(`${base}/v1/agents/${bookGap.agentId}/book/lineage/link`, {
      child_task_id: childGap.taskId,
      parent_receipt_hash: 'ab'.repeat(32),
      relation: 'delegated_spend',
    }, {
      'x-xfuel-session': bookGap.session,
      'x-xfuel-parent-session': bookA.session,
    });
    assert.equal(parentHeadersOnUnconfirmed.status, 400);
    assert.equal(parentHeadersOnUnconfirmed.text, BAD_REQ);

    const selfLoop = await postJson(`${base}/v1/agents/${bookGap.agentId}/book/lineage/link`, {
      child_task_id: childGap.taskId,
      parent_task_id: childGap.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookGap.session });
    assert.equal(selfLoop.status, 400);
    assert.equal(selfLoop.text, BAD_REQ);

    const tmp = fileOf(sidecarDir, bookGap.agentId, 'bookref.tmp');
    fs.mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, 'stale-regular-temp\n', { mode: 0o600 });
    const replaced = await postJson(`${base}/v1/agents/${bookGap.agentId}/book/lineage/link`, {
      child_task_id: childGap.taskId,
      parent_receipt_hash: 'cd'.repeat(32),
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookGap.session });
    assert.equal(replaced.status, 201, replaced.text);
    assert.equal(fs.existsSync(tmp), false);
    assert.match(fs.readFileSync(fileOf(sidecarDir, bookGap.agentId, 'bookref'), 'utf8'), /^[0-9a-f]{32}\n$/);

    const bookrefPath = fileOf(sidecarDir, bookA.agentId, 'bookref');
    const storedRef = fs.readFileSync(bookrefPath, 'utf8');
    const hex = storedRef.trim();
    for (const bad of [hex, `${hex} \n`, `${hex.toUpperCase()}\n`]) {
      fs.writeFileSync(bookrefPath, bad, { mode: 0o600 });
      const refused = await grab(
        `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
        headers,
      );
      assert.equal(refused.status, 500, bad);
      assert.equal(refused.text, CORRUPT);
    }
    fs.writeFileSync(bookrefPath, storedRef, { mode: 0o600 });

    const journal = fileOf(sidecarDir, bookA.agentId, 'jsonl');
    const journalBytes = fs.readFileSync(journal);
    const validLine = journalBytes.toString('utf8').trim().split('\n')[0];
    const row = JSON.parse(validLine);
    const dup = { ...row, row_hash: '11'.repeat(32) };
    fs.writeFileSync(journal, `${validLine}\n${JSON.stringify(dup)}\n`, { mode: 0o600 });
    const dupRead = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      headers,
    );
    assert.equal(dupRead.status, 500);
    assert.equal(dupRead.text, CORRUPT);
    fs.writeFileSync(journal, `${validLine}\n\n`, { mode: 0o600 });
    const emptyLine = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=lineage&task_id=${childA.taskId}`,
      headers,
    );
    assert.equal(emptyLine.status, 500);
    assert.equal(emptyLine.text, CORRUPT);
    fs.writeFileSync(journal, journalBytes, { mode: 0o600 });

    const now = Date.parse('2026-06-01T00:00:00.000Z');
    assert.equal(gatewayTiming({ recorded_at: new Date(now + 1).toISOString() }, now), 'bound_later');
    assert.equal(gatewayTiming({ recorded_at: new Date(now - 300_000).toISOString() }, now), 'settlement_adjacent');
    assert.equal(gatewayTiming({ recorded_at: new Date(now - 300_001).toISOString() }, now), 'bound_later');
    const futureChild = await mintTask(bookA.wallet, 'xfuel-lineage-a-future');
    await credit(bookA.agentId, bookA.wallet, futureChild);
    await reseal(futureChild, bookA.agentId);
    const futureRow = lateIssueLedger().findByTask(futureChild.taskId);
    const originalFuture = futureRow.recorded_at;
    futureRow.recorded_at = new Date(Date.now() + 60_000).toISOString();
    const futureLink = await postJson(url, {
      child_task_id: futureChild.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, headers);
    futureRow.recorded_at = originalFuture;
    assert.equal(futureLink.status, 201, futureLink.text);
    assert.equal(JSON.parse(futureLink.text).timing, 'bound_later');

    const task = getAIListener().activeTasks.get(childA.taskId);
    const storedJws = task.issuerSignature?.jws || task.issuer_signature?.jws;
    assert.equal(typeof storedJws, 'string');
    const storeBefore = mtimesUnder(process.env.TASK_STORE_DIR);
    const rebuilt = await loadStoredHolderReceipt(childA.taskId, {
      findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      ledger: { findByTask: () => null },
    });
    assert.equal(rebuilt.issuer_signature.jws, storedJws);
    assert.equal(task.issuerSignature?.jws || task.issuer_signature?.jws, storedJws);
    const storeAfter = mtimesUnder(process.env.TASK_STORE_DIR);
    assert.deepEqual([...storeAfter.entries()], [...storeBefore.entries()]);
    const loaderSrc = fs.readFileSync(new URL('../src/lineage-sidecar.js', import.meta.url), 'utf8');
    assert.match(loaderSrc, /persistSignature: false/);
    assert.match(loaderSrc, /readOnly: true/);
    assert.equal(loaderSrc.includes('persistSignature: true'), false);

    const unsignedTask = { taskId: 'xfuel-lineage-unsigned' };
    const missing = await loadStoredHolderReceipt(unsignedTask.taskId, {
      findTask: () => unsignedTask,
      ledger: { findByTask: () => null },
    });
    assert.equal(missing, null);
    assert.equal(unsignedTask.issuerSignature, undefined);
    assert.equal(unsignedTask.issuer_signature, undefined);

    const forged = {
      ...task,
      issuerSignature: { jws: '' },
      issuer_signature: { jws: storedJws },
    };
    const mismatched = await loadStoredHolderReceipt(childA.taskId, {
      findTask: () => forged,
      ledger: { findByTask: () => null },
    });
    assert.equal(mismatched, null);

    const asset = `0x${'11'.repeat(20)}`;
    const payer = `0x${'22'.repeat(20)}`;
    const txRef = `0x${'33'.repeat(32)}`;
    const signedPay = signJws({
      payment: { ref: `base:${txRef}`, asset },
      caller_binding: { payer_wallet: payer },
    }).jws;
    assert.deepEqual(paymentKeyFromReceipt({ issuer_signature: { jws: signedPay } }), {
      chain_id: 'eip155:8453',
      tx_ref: txRef,
      asset,
      payer,
      auth_nonce: null,
    });
    const tamperedPay = `${signedPay.slice(0, -4)}abcd`;
    assert.equal(paymentKeyFromReceipt({ issuer_signature: { jws: tamperedPay } }), null);

    const padded = `0${bookA.agentId}`;
    const paddedExport = await grab(
      `${base}/v1/agents/${padded}/book/export?format=lineage&task_id=${childA.taskId}`,
      headers,
    );
    const paddedLink = await postJson(`${base}/v1/agents/${padded}/book/lineage/link`, {
      child_task_id: childA.taskId,
      parent_task_id: parentA.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(paddedExport.status, 400, paddedExport.text);
    assert.equal(JSON.parse(paddedExport.text).error, 'invalid_agent_id');
    assert.equal(paddedLink.status, 400, paddedLink.text);
    assert.equal(JSON.parse(paddedLink.text).error, 'invalid_agent_id');

    const upper = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=LINEAGE&task_id=${childA.taskId}`,
      headers,
    );
    assert.equal(upper.status, 200, upper.text);
    assert.equal(JSON.parse(upper.text).schema, 'x402.lineage_bundle.v1');
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'false';
    const mixedOff = await grab(
      `${base}/v1/agents/${bookA.agentId}/book/export?format=Lineage&task_id=${childA.taskId}`,
      headers,
    );
    const plainOff = await grab(`${base}/v1/agents/${bookA.agentId}/book/export`, headers);
    assert.equal(mixedOff.status, plainOff.status);
    assert.equal(mixedOff.text.includes('x402.lineage_bundle'), false);
  });

  test('link rejects cycles, depth overflow, non-string parent ids, and duplicate JSON keys', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const wallet = Wallet.createRandom();
    const root = await mintTask(wallet, 'xfuel-lineage-cycle-p');
    const book = await registerWallet(wallet, root);
    await reseal(root, book.agentId);
    const c1 = await mintTask(wallet, 'xfuel-lineage-cycle-c1');
    await credit(book.agentId, wallet, c1);
    await reseal(c1, book.agentId);
    const c2 = await mintTask(wallet, 'xfuel-lineage-cycle-c2');
    await credit(book.agentId, wallet, c2);
    await reseal(c2, book.agentId);
    const headers = { 'x-xfuel-session': book.session };
    const url = `${base}/v1/agents/${book.agentId}/book/lineage/link`;

    const first = await postJson(url, {
      child_task_id: c1.taskId,
      parent_task_id: root.taskId,
      relation: 'delegated_spend',
    }, headers);
    const second = await postJson(url, {
      child_task_id: c2.taskId,
      parent_task_id: c1.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(first.status, 201, first.text);
    assert.equal(second.status, 201, second.text);
    const cycle = await postJson(url, {
      child_task_id: root.taskId,
      parent_task_id: c2.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(cycle.status, 409, cycle.text);
    assert.equal(JSON.parse(cycle.text).error, 'lineage_cycle');
    const exported = await grab(
      `${base}/v1/agents/${book.agentId}/book/export?format=lineage&task_id=${c2.taskId}`,
      headers,
    );
    assert.equal(exported.status, 200, exported.text);
    assert.equal((await verifyBundle(JSON.parse(exported.text))).exit_code, 0);

    const arrayParent = await postJson(url, {
      child_task_id: c2.taskId,
      parent_task_id: root.taskId,
      parent_agent_id: [bookA.agentId],
      relation: 'delegated_spend',
    }, {
      ...headers,
      'x-xfuel-parent-session': bookA.session,
    });
    assert.equal(arrayParent.status, 400, arrayParent.text);
    assert.equal(arrayParent.text, BAD_REQ);
    assert.equal(classifyLinkBody({
      child_task_id: c2.taskId,
      parent_task_id: root.taskId,
      parent_agent_id: [bookA.agentId],
      relation: 'delegated_spend',
    }, book.agentId, true).ok, false);

    const dup = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xfuel-session': book.session },
      body: `{"child_task_id":"${c2.taskId}","child_task_id":"${c1.taskId}","parent_task_id":"${root.taskId}","relation":"delegated_spend"}`,
    });
    assert.equal(dup.status, 400);
    assert.equal(await dup.text(), BAD_REQ);
    const spacedDuplicates = [
      `{\n  "child_task_id": "${c2.taskId}",\n  "parent_task_id" : "${root.taskId}" ,\t"parent_task_id" : "${c1.taskId}",\n  "relation": "delegated_spend"\n}`,
      `{\t"child_task_id"\t:\t"${c2.taskId}"\t,\t"parent_task_id"\t:\t"${root.taskId}"\t,\t"parent_task_id"\t:\t"${c1.taskId}"\t,\t"relation"\t:\t"delegated_spend"\t}`,
      `{\n\t"child_task_id"\n\t:\n\t"${c2.taskId}"\n\t,\n\t"relation"\n\t:\n\t"delegated_spend"\n\t,\n\t"relation"\n\t:\n\t"subtask_payment"\n}`,
      `{ "child_task_id" : "${c2.taskId}" , "parent_task_id" : "${root.taskId}" , "parent_task_id" : "${c1.taskId}" , "relation" : "delegated_spend" }`,
    ];
    for (const body of spacedDuplicates) {
      assert.equal(requestBodyHasDuplicateKeys(body), true, body);
      const spaced = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-xfuel-session': book.session },
        body,
      });
      assert.equal(spaced.status, 400, body);
      assert.equal(await spaced.text(), BAD_REQ);
    }
    assert.equal(requestBodyHasDuplicateKeys('{"a":1,"a":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"a":1,"b":2}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{\n  "parent_task_id" : "a" ,\t"parent_task_id" : "b"\n}'), true);
    const unknown = await postJson(url, {
      child_task_id: c2.taskId,
      parent_task_id: root.taskId,
      relation: 'delegated_spend',
      note: 'extra',
    }, headers);
    assert.equal(unknown.status, 400, unknown.text);
    assert.equal(unknown.text, BAD_REQ);
    assert.equal(classifyLinkBody({
      child_task_id: c2.taskId,
      parent_task_id: root.taskId,
      relation: 'delegated_spend',
      note: 'extra',
    }, book.agentId, false).ok, false);

    const depthWallet = Wallet.createRandom();
    const nodes = [];
    const depthRoot = await mintTask(depthWallet, 'xfuel-lineage-depth-0');
    const depthBook = await registerWallet(depthWallet, depthRoot);
    await reseal(depthRoot, depthBook.agentId);
    nodes.push(depthRoot);
    for (let i = 1; i <= LINEAGE_WALK_CAP + 1; i += 1) {
      const node = await mintTask(depthWallet, `xfuel-lineage-depth-${i}`);
      await credit(depthBook.agentId, depthWallet, node);
      await reseal(node, depthBook.agentId);
      nodes.push(node);
    }
    const depthHeaders = { 'x-xfuel-session': depthBook.session };
    const depthUrl = `${base}/v1/agents/${depthBook.agentId}/book/lineage/link`;
    for (let i = 1; i <= LINEAGE_WALK_CAP; i += 1) {
      const linked = await postJson(depthUrl, {
        child_task_id: nodes[i].taskId,
        parent_task_id: nodes[i - 1].taskId,
        relation: 'delegated_spend',
      }, depthHeaders);
      assert.equal(linked.status, 201, `${i} ${linked.text}`);
    }
    const atCap = await grab(
      `${base}/v1/agents/${depthBook.agentId}/book/export?format=lineage&task_id=${nodes[LINEAGE_WALK_CAP].taskId}`,
      depthHeaders,
    );
    assert.equal(atCap.status, 200, atCap.text);
    const atCapBundle = JSON.parse(atCap.text);
    assert.equal(atCapBundle.edges.length, LINEAGE_WALK_CAP);
    assert.equal(atCapBundle.root_receipt_hash, receiptLeafHash(
      nodes[0].taskId,
      lateIssueLedger().findByTask(nodes[0].taskId).row_hash,
    ));
    const atCapRoot = await grab(
      `${base}/v1/agents/${depthBook.agentId}/book/export?format=lineage&task_id=${nodes[0].taskId}`,
      depthHeaders,
    );
    assert.equal(atCapRoot.status, 200, atCapRoot.text);
    const atCapRootBundle = JSON.parse(atCapRoot.text);
    assert.equal(atCapRootBundle.edges.length, LINEAGE_WALK_CAP);
    assert.equal((await verifyBundle(atCapRootBundle)).exit_code, 0);
    const over = await postJson(depthUrl, {
      child_task_id: nodes[LINEAGE_WALK_CAP + 1].taskId,
      parent_task_id: nodes[LINEAGE_WALK_CAP].taskId,
      relation: 'delegated_spend',
    }, depthHeaders);
    assert.equal(over.status, 409, over.text);
    assert.equal(JSON.parse(over.text).error, 'lineage_depth_exceeded');
  });

  test('same-book link rejects a cross-book three-cycle', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const walletA = Wallet.createRandom();
    const a0 = await mintTask(walletA, 'xfuel-lineage-cycle-a0');
    const bookA3 = await registerWallet(walletA, a0);
    await reseal(a0, bookA3.agentId);
    const a1 = await mintTask(walletA, 'xfuel-lineage-cycle-a1');
    await credit(bookA3.agentId, walletA, a1);
    await reseal(a1, bookA3.agentId);
    const walletB = Wallet.createRandom();
    const b1 = await mintTask(walletB, 'xfuel-lineage-cycle-b1');
    const bookB3 = await registerWallet(walletB, b1);
    await reseal(b1, bookB3.agentId);

    const bToA = await postJson(`${base}/v1/agents/${bookB3.agentId}/book/lineage/link`, {
      child_task_id: b1.taskId,
      parent_task_id: a0.taskId,
      parent_agent_id: bookA3.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookB3.session,
      'x-xfuel-parent-session': bookA3.session,
    });
    assert.equal(bToA.status, 201, bToA.text);
    const aToB = await postJson(`${base}/v1/agents/${bookA3.agentId}/book/lineage/link`, {
      child_task_id: a1.taskId,
      parent_task_id: b1.taskId,
      parent_agent_id: bookB3.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookA3.session,
      'x-xfuel-parent-session': bookB3.session,
    });
    assert.equal(aToB.status, 201, aToB.text);
    const close = await postJson(`${base}/v1/agents/${bookA3.agentId}/book/lineage/link`, {
      child_task_id: a0.taskId,
      parent_task_id: a1.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookA3.session });
    assert.equal(close.status, 409, close.text);
    assert.equal(JSON.parse(close.text).error, 'lineage_cycle');
  });

  test('on-disk cycles, interior depth, prepend, and read-only export stay closed', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const { jcsCanonicalize } = await import('../src/offer-receipt.js');
    const ledger = lateIssueLedger();
    const seal = (unsigned) => {
      const canonical = jcsCanonicalize(unsigned);
      const row_hash = crypto.createHash('sha256').update(canonical).digest('hex');
      const signed = signJws(unsigned, { typ: 'chit402-lineage-row+jwt', payloadUtf8: canonical });
      return {
        ...unsigned,
        row_hash,
        signature: { alg: 'ES256', kid: signed.kid, jws: signed.jws },
      };
    };
    const leafOf = (taskId) => receiptLeafHash(taskId, ledger.findByTask(taskId).row_hash);

    const cycleWallet = Wallet.createRandom();
    const cycleParent = await mintTask(cycleWallet, 'xfuel-lineage-disk-parent');
    const cycleBook = await registerWallet(cycleWallet, cycleParent);
    await reseal(cycleParent, cycleBook.agentId);
    const cycleChild = await mintTask(cycleWallet, 'xfuel-lineage-disk-child');
    await credit(cycleBook.agentId, cycleWallet, cycleChild);
    await reseal(cycleChild, cycleBook.agentId);
    const cycleHeaders = { 'x-xfuel-session': cycleBook.session };
    const linked = await postJson(`${base}/v1/agents/${cycleBook.agentId}/book/lineage/link`, {
      child_task_id: cycleChild.taskId,
      parent_task_id: cycleParent.taskId,
      relation: 'delegated_spend',
    }, cycleHeaders);
    assert.equal(linked.status, 201, linked.text);
    const forward = JSON.parse(linked.text);
    const reverse = seal({
      schema: forward.schema,
      row_version: forward.row_version,
      edge_id: crypto.randomBytes(16).toString('hex'),
      canon: forward.canon,
      issued_at: forward.issued_at,
      relation: forward.relation,
      timing: forward.timing,
      parent: { ...forward.child },
      child: { ...forward.parent, task_id: cycleParent.taskId, book_ref: forward.child.book_ref },
      cross_book: false,
      parent_consent: 'same_book',
      anchor_ref: null,
    });
    assert.equal(isStoredLineageRow(reverse), true);
    fs.appendFileSync(fileOf(sidecarDir, cycleBook.agentId, 'jsonl'), `${JSON.stringify(reverse)}\n`);
    const cycleExport = await grab(
      `${base}/v1/agents/${cycleBook.agentId}/book/export?format=lineage&task_id=${cycleChild.taskId}`,
      cycleHeaders,
    );
    assert.equal(cycleExport.status, 409, cycleExport.text);
    assert.equal(JSON.parse(cycleExport.text).error, 'lineage_cycle');
    const cycleGrand = await mintTask(cycleWallet, 'xfuel-lineage-disk-grand');
    await credit(cycleBook.agentId, cycleWallet, cycleGrand);
    await reseal(cycleGrand, cycleBook.agentId);
    const cycleLink = await postJson(`${base}/v1/agents/${cycleBook.agentId}/book/lineage/link`, {
      child_task_id: cycleGrand.taskId,
      parent_task_id: cycleChild.taskId,
      relation: 'delegated_spend',
    }, cycleHeaders);
    assert.equal(cycleLink.status, 409, cycleLink.text);
    assert.equal(JSON.parse(cycleLink.text).error, 'lineage_cycle');

    const depthWallet = Wallet.createRandom();
    const depthNodes = [];
    const depthRoot = await mintTask(depthWallet, 'xfuel-lineage-disk-depth-0');
    const depthBook = await registerWallet(depthWallet, depthRoot);
    await reseal(depthRoot, depthBook.agentId);
    depthNodes.push(depthRoot);
    for (let i = 1; i <= LINEAGE_WALK_CAP + 1; i += 1) {
      const node = await mintTask(depthWallet, `xfuel-lineage-disk-depth-${i}`);
      await credit(depthBook.agentId, depthWallet, node);
      await reseal(node, depthBook.agentId);
      depthNodes.push(node);
    }
    const depthHeaders = { 'x-xfuel-session': depthBook.session };
    const depthUrl = `${base}/v1/agents/${depthBook.agentId}/book/lineage/link`;
    for (let i = 1; i <= LINEAGE_WALK_CAP; i += 1) {
      const edge = await postJson(depthUrl, {
        child_task_id: depthNodes[i].taskId,
        parent_task_id: depthNodes[i - 1].taskId,
        relation: 'delegated_spend',
      }, depthHeaders);
      assert.equal(edge.status, 201, `${i} ${edge.text}`);
    }
    const template = JSON.parse(fs.readFileSync(fileOf(sidecarDir, depthBook.agentId, 'jsonl'), 'utf8').trim().split('\n').at(-1));
    const extra = seal({
      schema: template.schema,
      row_version: template.row_version,
      edge_id: crypto.randomBytes(16).toString('hex'),
      canon: template.canon,
      issued_at: template.issued_at,
      relation: template.relation,
      timing: template.timing,
      parent: {
        ...template.child,
        receipt_hash: leafOf(depthNodes[LINEAGE_WALK_CAP].taskId),
        task_id: depthNodes[LINEAGE_WALK_CAP].taskId,
      },
      child: {
        ...template.child,
        receipt_hash: leafOf(depthNodes[LINEAGE_WALK_CAP + 1].taskId),
        task_id: depthNodes[LINEAGE_WALK_CAP + 1].taskId,
      },
      cross_book: false,
      parent_consent: 'same_book',
      anchor_ref: null,
    });
    assert.equal(isStoredLineageRow(extra), true);
    fs.appendFileSync(fileOf(sidecarDir, depthBook.agentId, 'jsonl'), `${JSON.stringify(extra)}\n`);
    for (const taskId of [
      depthNodes[LINEAGE_WALK_CAP + 1].taskId,
      depthNodes[0].taskId,
      depthNodes[32].taskId,
    ]) {
      const exported = await grab(
        `${base}/v1/agents/${depthBook.agentId}/book/export?format=lineage&task_id=${taskId}`,
        depthHeaders,
      );
      assert.equal(exported.status, 409, `${taskId} ${exported.text}`);
      assert.equal(JSON.parse(exported.text).error, 'lineage_depth_exceeded');
    }

    const prependWallet = Wallet.createRandom();
    const prependParent = await mintTask(prependWallet, 'xfuel-lineage-prepend-parent');
    const prependBook = await registerWallet(prependWallet, prependParent);
    await reseal(prependParent, prependBook.agentId);
    const prependChild = await mintTask(prependWallet, 'xfuel-lineage-prepend-child');
    await credit(prependBook.agentId, prependWallet, prependChild);
    await reseal(prependChild, prependBook.agentId);
    const prependGrand = await mintTask(prependWallet, 'xfuel-lineage-prepend-grand');
    await credit(prependBook.agentId, prependWallet, prependGrand);
    await reseal(prependGrand, prependBook.agentId);
    const prependHeaders = { 'x-xfuel-session': prependBook.session };
    const prependUrl = `${base}/v1/agents/${prependBook.agentId}/book/lineage/link`;
    const down = await postJson(prependUrl, {
      child_task_id: prependGrand.taskId,
      parent_task_id: prependChild.taskId,
      relation: 'delegated_spend',
    }, prependHeaders);
    assert.equal(down.status, 201, down.text);
    const up = await postJson(prependUrl, {
      child_task_id: prependChild.taskId,
      parent_task_id: prependParent.taskId,
      relation: 'delegated_spend',
    }, prependHeaders);
    assert.equal(up.status, 201, up.text);

    const deepWallet = Wallet.createRandom();
    const deepNodes = [];
    const deepRoot = await mintTask(deepWallet, 'xfuel-lineage-prepend-deep-0');
    const deepBook = await registerWallet(deepWallet, deepRoot);
    await reseal(deepRoot, deepBook.agentId);
    deepNodes.push(deepRoot);
    for (let i = 1; i <= LINEAGE_WALK_CAP; i += 1) {
      const node = await mintTask(deepWallet, `xfuel-lineage-prepend-deep-${i}`);
      await credit(deepBook.agentId, deepWallet, node);
      await reseal(node, deepBook.agentId);
      deepNodes.push(node);
    }
    const deepHeaders = { 'x-xfuel-session': deepBook.session };
    const deepUrl = `${base}/v1/agents/${deepBook.agentId}/book/lineage/link`;
    for (let i = 1; i <= LINEAGE_WALK_CAP; i += 1) {
      const edge = await postJson(deepUrl, {
        child_task_id: deepNodes[i].taskId,
        parent_task_id: deepNodes[i - 1].taskId,
        relation: 'delegated_spend',
      }, deepHeaders);
      assert.equal(edge.status, 201, `${i} ${edge.text}`);
    }
    const above = await mintTask(deepWallet, 'xfuel-lineage-prepend-deep-above');
    await credit(deepBook.agentId, deepWallet, above);
    await reseal(above, deepBook.agentId);
    const tooDeep = await postJson(deepUrl, {
      child_task_id: deepNodes[0].taskId,
      parent_task_id: above.taskId,
      relation: 'delegated_spend',
    }, deepHeaders);
    assert.equal(tooDeep.status, 409, tooDeep.text);
    assert.equal(JSON.parse(tooDeep.text).error, 'lineage_depth_exceeded');

    const padded = `0${bookA.agentId}`;
    const unauth = await grab(
      `${base}/v1/agents/${padded}/book/export?format=lineage&task_id=${childA.taskId}`,
    );
    assert.equal(unauth.status, 401, unauth.text);
    assert.equal(unauth.text, HINT);

    const bare = { taskId: 'xfuel-lineage-no-jws' };
    const loaded = await loadStoredHolderReceipt(bare.taskId, {
      findTask: () => bare,
      ledger: { findByTask: () => null },
    });
    assert.equal(loaded, null);
    assert.equal(bare.issuerSignature, undefined);
    assert.equal(bare.issuer_signature, undefined);

    const before = mtimesUnder(sidecarDir);
    fs.chmodSync(sidecarDir, 0o500);
    const readonlyExport = await grab(
      `${base}/v1/agents/${prependBook.agentId}/book/export?format=lineage&task_id=${prependGrand.taskId}`,
      prependHeaders,
    );
    fs.chmodSync(sidecarDir, LINEAGE_SIDECAR_DIR_MODE);
    assert.equal(readonlyExport.status, 200, readonlyExport.text);
    const after = mtimesUnder(sidecarDir);
    for (const [file, st] of before) {
      const next = after.get(file);
      assert.ok(next, file);
      assert.equal(next.mtimeMs, st.mtimeMs, file);
      assert.equal(next.size, st.size, file);
    }

    const walletA = Wallet.createRandom();
    const a0 = await mintTask(walletA, 'xfuel-lineage-dual-cycle-a0');
    const bookDualA = await registerWallet(walletA, a0);
    await reseal(a0, bookDualA.agentId);
    const a1 = await mintTask(walletA, 'xfuel-lineage-dual-cycle-a1');
    await credit(bookDualA.agentId, walletA, a1);
    await reseal(a1, bookDualA.agentId);
    const walletB = Wallet.createRandom();
    const b0 = await mintTask(walletB, 'xfuel-lineage-dual-cycle-b0');
    const bookDualB = await registerWallet(walletB, b0);
    await reseal(b0, bookDualB.agentId);
    const first = await postJson(`${base}/v1/agents/${bookDualA.agentId}/book/lineage/link`, {
      child_task_id: a0.taskId,
      parent_task_id: a1.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': bookDualA.session });
    assert.equal(first.status, 201, first.text);
    const second = await postJson(`${base}/v1/agents/${bookDualA.agentId}/book/lineage/link`, {
      child_task_id: a1.taskId,
      parent_task_id: b0.taskId,
      parent_agent_id: bookDualB.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookDualA.session,
      'x-xfuel-parent-session': bookDualB.session,
    });
    assert.equal(second.status, 201, second.text);
    const third = await postJson(`${base}/v1/agents/${bookDualB.agentId}/book/lineage/link`, {
      child_task_id: b0.taskId,
      parent_task_id: a0.taskId,
      parent_agent_id: bookDualA.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': bookDualB.session,
      'x-xfuel-parent-session': bookDualA.session,
    });
    assert.equal(third.status, 409, third.text);
    assert.equal(JSON.parse(third.text).error, 'lineage_cycle');

    const lockWalletC = Wallet.createRandom();
    const lockC = await mintTask(lockWalletC, 'xfuel-lineage-lock-c');
    const bookLockC = await registerWallet(lockWalletC, lockC);
    await reseal(lockC, bookLockC.agentId);
    const lockWalletD = Wallet.createRandom();
    const lockD = await mintTask(lockWalletD, 'xfuel-lineage-lock-d');
    const bookLockD = await registerWallet(lockWalletD, lockD);
    await reseal(lockD, bookLockD.agentId);
    const started = Date.now();
    const [left, right] = await Promise.all([
      postJson(`${base}/v1/agents/${bookLockC.agentId}/book/lineage/link`, {
        child_task_id: lockC.taskId,
        parent_task_id: lockD.taskId,
        parent_agent_id: bookLockD.agentId,
        relation: 'a2a_handoff',
      }, {
        'x-xfuel-session': bookLockC.session,
        'x-xfuel-parent-session': bookLockD.session,
      }),
      postJson(`${base}/v1/agents/${bookLockD.agentId}/book/lineage/link`, {
        child_task_id: lockD.taskId,
        parent_task_id: lockC.taskId,
        parent_agent_id: bookLockC.agentId,
        relation: 'a2a_handoff',
      }, {
        'x-xfuel-session': bookLockD.session,
        'x-xfuel-parent-session': bookLockC.session,
      }),
    ]);
    assert.ok(Date.now() - started < 15000);
    assert.deepEqual([left.status, right.status].sort((a, b) => a - b), [201, 409], `${left.text} ${right.text}`);
    const rejected = left.status === 409 ? left : right;
    assert.equal(JSON.parse(rejected.text).error, 'lineage_cycle');
  });

  test('local unconfirmed edges count toward depth and historical receipt keys keep payment identity', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const { jcsCanonicalize } = await import('../src/offer-receipt.js');
    const ledger = lateIssueLedger();
    const seal = (unsigned) => {
      const canonical = jcsCanonicalize(unsigned);
      const row_hash = crypto.createHash('sha256').update(canonical).digest('hex');
      const signed = signJws(unsigned, { typ: 'chit402-lineage-row+jwt', payloadUtf8: canonical });
      return {
        ...unsigned,
        row_hash,
        signature: { alg: 'ES256', kid: signed.kid, jws: signed.jws },
      };
    };
    const leafOf = (taskId) => receiptLeafHash(taskId, ledger.findByTask(taskId).row_hash);

    const cycleWallet = Wallet.createRandom();
    const cycleRoot = await mintTask(cycleWallet, 'xfuel-lineage-unconfirmed-root');
    const cycleBook = await registerWallet(cycleWallet, cycleRoot);
    await reseal(cycleRoot, cycleBook.agentId);
    const cycleMid = await mintTask(cycleWallet, 'xfuel-lineage-unconfirmed-mid');
    await credit(cycleBook.agentId, cycleWallet, cycleMid);
    await reseal(cycleMid, cycleBook.agentId);
    const cycleLeaf = await mintTask(cycleWallet, 'xfuel-lineage-unconfirmed-leaf');
    await credit(cycleBook.agentId, cycleWallet, cycleLeaf);
    await reseal(cycleLeaf, cycleBook.agentId);
    const cycleHeaders = { 'x-xfuel-session': cycleBook.session };
    const cycleUrl = `${base}/v1/agents/${cycleBook.agentId}/book/lineage/link`;
    const same = await postJson(cycleUrl, {
      child_task_id: cycleMid.taskId,
      parent_task_id: cycleRoot.taskId,
      relation: 'delegated_spend',
    }, cycleHeaders);
    assert.equal(same.status, 201, same.text);
    const unconfirmed = await postJson(cycleUrl, {
      child_task_id: cycleLeaf.taskId,
      parent_receipt_hash: leafOf(cycleMid.taskId),
      relation: 'delegated_spend',
    }, cycleHeaders);
    assert.equal(unconfirmed.status, 201, unconfirmed.text);
    const close = await postJson(cycleUrl, {
      child_task_id: cycleRoot.taskId,
      parent_task_id: cycleLeaf.taskId,
      relation: 'delegated_spend',
    }, cycleHeaders);
    assert.equal(close.status, 409, close.text);
    assert.equal(JSON.parse(close.text).error, 'lineage_cycle');

    const depthWallet = Wallet.createRandom();
    const depthNodes = [];
    const depthRoot = await mintTask(depthWallet, 'xfuel-lineage-unconfirmed-depth-0');
    const depthBook = await registerWallet(depthWallet, depthRoot);
    await reseal(depthRoot, depthBook.agentId);
    depthNodes.push(depthRoot);
    for (let i = 1; i <= LINEAGE_WALK_CAP + 1; i += 1) {
      const node = await mintTask(depthWallet, `xfuel-lineage-unconfirmed-depth-${i}`);
      await credit(depthBook.agentId, depthWallet, node);
      await reseal(node, depthBook.agentId);
      depthNodes.push(node);
    }
    const depthHeaders = { 'x-xfuel-session': depthBook.session };
    const depthUrl = `${base}/v1/agents/${depthBook.agentId}/book/lineage/link`;
    const first = await postJson(depthUrl, {
      child_task_id: depthNodes[1].taskId,
      parent_task_id: depthNodes[0].taskId,
      relation: 'delegated_spend',
    }, depthHeaders);
    assert.equal(first.status, 201, first.text);
    const template = JSON.parse(first.text);
    const bookRef = template.child.book_ref;
    for (let i = 2; i <= LINEAGE_WALK_CAP; i += 1) {
      const row = seal({
        schema: template.schema,
        row_version: template.row_version,
        edge_id: crypto.randomBytes(16).toString('hex'),
        canon: template.canon,
        issued_at: template.issued_at,
        relation: template.relation,
        timing: template.timing,
        parent: {
          receipt_hash: leafOf(depthNodes[i - 1].taskId),
          task_id: depthNodes[i - 1].taskId,
          book_ref: bookRef,
          payment_key: template.parent.payment_key,
        },
        child: {
          receipt_hash: leafOf(depthNodes[i].taskId),
          task_id: depthNodes[i].taskId,
          book_ref: bookRef,
          payment_key: template.child.payment_key,
        },
        cross_book: false,
        parent_consent: 'same_book',
        anchor_ref: null,
      });
      assert.equal(isStoredLineageRow(row), true);
      fs.appendFileSync(fileOf(sidecarDir, depthBook.agentId, 'jsonl'), `${JSON.stringify(row)}\n`);
    }
    const localUnconfirmed = await postJson(depthUrl, {
      child_task_id: depthNodes[LINEAGE_WALK_CAP + 1].taskId,
      parent_receipt_hash: leafOf(depthNodes[LINEAGE_WALK_CAP].taskId),
      relation: 'delegated_spend',
    }, depthHeaders);
    assert.equal(localUnconfirmed.status, 409, localUnconfirmed.text);
    assert.equal(JSON.parse(localUnconfirmed.text).error, 'lineage_depth_exceeded');

    const withinWallet = Wallet.createRandom();
    const withinNodes = [];
    const withinRoot = await mintTask(withinWallet, 'xfuel-lineage-unconfirmed-within-0');
    const withinBook = await registerWallet(withinWallet, withinRoot);
    await reseal(withinRoot, withinBook.agentId);
    withinNodes.push(withinRoot);
    for (let i = 1; i <= LINEAGE_WALK_CAP + 1; i += 1) {
      const node = await mintTask(withinWallet, `xfuel-lineage-unconfirmed-within-${i}`);
      await credit(withinBook.agentId, withinWallet, node);
      await reseal(node, withinBook.agentId);
      withinNodes.push(node);
    }
    const withinHeaders = { 'x-xfuel-session': withinBook.session };
    const withinUrl = `${base}/v1/agents/${withinBook.agentId}/book/lineage/link`;
    const withinFirst = await postJson(withinUrl, {
      child_task_id: withinNodes[1].taskId,
      parent_task_id: withinNodes[0].taskId,
      relation: 'delegated_spend',
    }, withinHeaders);
    assert.equal(withinFirst.status, 201, withinFirst.text);
    const withinTemplate = JSON.parse(withinFirst.text);
    for (let i = 2; i <= LINEAGE_WALK_CAP; i += 1) {
      const row = seal({
        schema: withinTemplate.schema,
        row_version: withinTemplate.row_version,
        edge_id: crypto.randomBytes(16).toString('hex'),
        canon: withinTemplate.canon,
        issued_at: withinTemplate.issued_at,
        relation: withinTemplate.relation,
        timing: withinTemplate.timing,
        parent: {
          receipt_hash: leafOf(withinNodes[i - 1].taskId),
          task_id: withinNodes[i - 1].taskId,
          book_ref: withinTemplate.child.book_ref,
          payment_key: withinTemplate.parent.payment_key,
        },
        child: {
          receipt_hash: leafOf(withinNodes[i].taskId),
          task_id: withinNodes[i].taskId,
          book_ref: withinTemplate.child.book_ref,
          payment_key: withinTemplate.child.payment_key,
        },
        cross_book: false,
        parent_consent: 'same_book',
        anchor_ref: null,
      });
      fs.appendFileSync(fileOf(sidecarDir, withinBook.agentId, 'jsonl'), `${JSON.stringify(row)}\n`);
    }
    const withinLeaf = seal({
      schema: withinTemplate.schema,
      row_version: withinTemplate.row_version,
      edge_id: crypto.randomBytes(16).toString('hex'),
      canon: withinTemplate.canon,
      issued_at: withinTemplate.issued_at,
      relation: withinTemplate.relation,
      timing: withinTemplate.timing,
      parent: {
        receipt_hash: leafOf(withinNodes[LINEAGE_WALK_CAP].taskId),
        task_id: null,
        book_ref: null,
        payment_key: null,
      },
      child: {
        receipt_hash: leafOf(withinNodes[LINEAGE_WALK_CAP + 1].taskId),
        task_id: withinNodes[LINEAGE_WALK_CAP + 1].taskId,
        book_ref: withinTemplate.child.book_ref,
        payment_key: withinTemplate.child.payment_key,
      },
      cross_book: true,
      parent_consent: 'unconfirmed',
      anchor_ref: null,
    });
    assert.equal(isStoredLineageRow(withinLeaf), true);
    fs.appendFileSync(fileOf(sidecarDir, withinBook.agentId, 'jsonl'), `${JSON.stringify(withinLeaf)}\n`);
    for (const taskId of [
      withinNodes[LINEAGE_WALK_CAP + 1].taskId,
      withinNodes[0].taskId,
      withinNodes[32].taskId,
    ]) {
      const exported = await grab(
        `${base}/v1/agents/${withinBook.agentId}/book/export?format=lineage&task_id=${taskId}`,
        withinHeaders,
      );
      assert.equal(exported.status, 409, `${taskId} ${exported.text}`);
      assert.equal(JSON.parse(exported.text).error, 'lineage_depth_exceeded');
    }
    const above = await mintTask(withinWallet, 'xfuel-lineage-unconfirmed-within-above');
    await credit(withinBook.agentId, withinWallet, above);
    await reseal(above, withinBook.agentId);
    const prepend = await postJson(withinUrl, {
      child_task_id: withinNodes[0].taskId,
      parent_task_id: above.taskId,
      relation: 'delegated_spend',
    }, withinHeaders);
    assert.equal(prepend.status, 409, prepend.text);
    assert.equal(JSON.parse(prepend.text).error, 'lineage_depth_exceeded');

    const asset = `0x${'77'.repeat(20)}`;
    const payer = `0x${'88'.repeat(20)}`;
    const txRef = `0x${'99'.repeat(32)}`;
    const previous = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const previousJwk = previous.publicKey.export({ format: 'jwk' });
    const previousKid = computeJwkThumbprint(previousJwk);
    const payload = {
      iat: Math.floor(Date.now() / 1000),
      payment: { ref: `base:${txRef}`, asset },
      caller_binding: { payer_wallet: payer },
    };
    const signingInput = jwsSigningInput(payload, { kid: previousKid });
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: previous.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const historicalJws = `${signingInput}.${signature.toString('base64url')}`;
    const historicalReceipt = { issuer_signature: { jws: historicalJws } };
    assert.equal(paymentKeyFromReceipt(historicalReceipt), null);
    const previousExtra = process.env.ISSUER_HISTORY_EXTRA;
    process.env.ISSUER_HISTORY_EXTRA = JSON.stringify([{
      kid: previousKid,
      jwk: { ...previousJwk, kid: previousKid, alg: 'ES256', use: 'sig' },
      status: 'retired',
    }]);
    try {
      assert.deepEqual(paymentKeyFromReceipt(historicalReceipt), {
        chain_id: 'eip155:8453',
        tx_ref: txRef,
        asset,
        payer,
        auth_nonce: null,
      });
    } finally {
      if (previousExtra == null) delete process.env.ISSUER_HISTORY_EXTRA;
      else process.env.ISSUER_HISTORY_EXTRA = previousExtra;
    }
  });

  test('concurrent cross-book links with disjoint locks cannot close a cycle', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const books = [];
    for (const name of ['a', 'b', 'c', 'd']) {
      const wallet = Wallet.createRandom();
      const task = await mintTask(wallet, `xfuel-lineage-lock-race-${name}`);
      const book = await registerWallet(wallet, task);
      await reseal(task, book.agentId);
      books.push({ wallet, task, book });
    }
    const [bookA, bookB, bookC, bookD] = books;
    const linkDual = (child, parent) => postJson(`${base}/v1/agents/${child.book.agentId}/book/lineage/link`, {
      child_task_id: child.task.taskId,
      parent_task_id: parent.task.taskId,
      parent_agent_id: parent.book.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': child.book.session,
      'x-xfuel-parent-session': parent.book.session,
    });
    const bFromA = await linkDual(bookB, bookA);
    assert.equal(bFromA.status, 201, bFromA.text);
    const dFromC = await linkDual(bookD, bookC);
    assert.equal(dFromC.status, 201, dFromC.text);
    const [left, right] = await Promise.all([
      linkDual(bookC, bookB),
      linkDual(bookA, bookD),
    ]);
    assert.deepEqual([left.status, right.status].sort((a, b) => a - b), [201, 409], `${left.text} ${right.text}`);
    const rejected = left.status === 409 ? left : right;
    assert.equal(JSON.parse(rejected.text).error, 'lineage_cycle');
  });

  test('sidecar helpers, duplicate-key parse, read errors, and partial-write rollback', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    assert.equal(parseLineageSidecar('').corrupt, false);
    assert.equal(parseLineageSidecar(null).corrupt, true);
    assert.equal(parseLineageSidecar('{"a":1}').corrupt, true);
    assert.equal(parseLineageSidecar('\n').corrupt, true);
    assert.equal(parseLineageSidecar('{"schema":"x402.lineage_row.v1","schema":"x"}\n').corrupt, true);
    assert.equal(parseLineageSidecar('{not json}\n').corrupt, true);
    assert.equal(requestBodyHasDuplicateKeys('{"outer":{"k":1,"k":2}}'), true);
    assert.equal(requestBodyHasDuplicateKeys('[{"k":1},{"k":1}]'), false);
    assert.equal(requestBodyHasDuplicateKeys(''), false);
    assert.equal(requestBodyHasDuplicateKeys(null), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":"\\""}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a\\u0062":1,"ab":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"n":-1.5e+2,"ok":true,"z":null}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":[1,{"b":2,"c":3}]}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":[1,{"b":2,"b":3}]}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":1,}'), false);
    assert.equal(requestBodyHasDuplicateKeys('  { "a" : 1 , "b" : [ true , false , null ] }  '), false);
    assert.equal(requestBodyHasDuplicateKeys('{"\\"":1,"\\"":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\\\":1,"\\\\":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\/":1,"/":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\b":1,"\\b":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\f":1,"\\f":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\n":1,"\\n":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\r":1,"\\r":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\t":1,"\\t":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\u0061":1,"a":2}'), true);
    assert.equal(requestBodyHasDuplicateKeys('{"\\u00zz":1}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"\\q":1}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":"unterminated}'), false);
    assert.equal(requestBodyHasDuplicateKeys('[]'), false);
    assert.equal(requestBodyHasDuplicateKeys('[1,2]'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":[]}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a" 1}'), false);
    assert.equal(requestBodyHasDuplicateKeys('{"a":}'), false);
    assert.equal(requestBodyHasDuplicateKeys('[1 2]'), false);
    assert.equal(LINEAGE_SIDECAR_DIR_MODE, 0o700);
    assert.equal(LINEAGE_SIDECAR_FILE_MODE, 0o600);
    assert.equal(LINEAGE_EDGE_CAP, 4096);
    assert.equal(LINEAGE_FILE_CAP_BYTES, 16 * 1024 * 1024);
    assert.equal(LINEAGE_OPAQUE_CAP, 256);
    assert.equal(LINEAGE_WALK_CAP, 64);
    assert.equal(FLOCK_BIN, '/usr/bin/flock');
    assert.equal(LINEAGE_SIDECAR_RETENTION_DAYS_FLOOR, RETENTION_DAYS_FLOOR);
    assert.equal(isStoredLineageRow(null), false);
    assert.equal(isStoredLineageRow({}), false);
    assert.equal(isStoredLineageRow([]), false);

    assert.equal(canonicalAgentId('1'), '1');
    assert.equal(canonicalAgentId('0'), null);
    assert.equal(canonicalAgentId('01'), null);
    assert.equal(canonicalAgentId(1), null);
    assert.equal(canonicalAgentId(''), null);
    assert.equal(canonicalAgentId('1e2'), null);
    assert.equal(canonicalAgentId(String(Number.MAX_SAFE_INTEGER)), String(Number.MAX_SAFE_INTEGER));
    assert.equal(canonicalAgentId(String(Number.MAX_SAFE_INTEGER + 1)), null);
    assert.equal(resolveLineageSidecarDir({ dir: '/tmp/lineage-explicit', env: { CHIT_LINEAGE_ROWS_DIR: '/tmp/lineage-env' } }), path.resolve('/tmp/lineage-explicit'));
    assert.equal(resolveLineageSidecarDir({ dir: '  ', env: { CHIT_LINEAGE_ROWS_DIR: ' /tmp/lineage-env ' } }), path.resolve('/tmp/lineage-env'));
    assert.equal(resolveLineageSidecarDir({ env: {} }), defaultLineageSidecarDir());
    assert.equal(bodyHasCredentialKeys({ session: 'x' }), true);
    assert.equal(bodyHasCredentialKeys({ child_task_id: 't' }), false);
    assert.equal(bodyHasCredentialKeys(null), false);
    assert.equal(queryFormatIsLineage({ query: { format: 'LINEAGE' } }), true);
    assert.equal(queryFormatIsLineage({ query: { format: ['lineage'] } }), true);
    assert.equal(queryFormatIsLineage({ query: { format: 'csv' } }), false);
    assert.equal(requestWantsLineageExport({ query: {}, body: { format: 'Lineage' } }), true);
    assert.equal(requestWantsLineageExport({ query: {}, body: ['lineage'] }), false);
    assert.equal(gatewayTiming({}, Date.now()), 'bound_later');
    assert.equal(gatewayTiming({ recorded_at: 'not-a-date' }, Date.now()), 'bound_later');
    assert.equal(classifyLinkBody(null, '1', false).ok, false);
    assert.equal(classifyLinkBody({ child_task_id: 1, parent_task_id: 'p', relation: 'delegated_spend' }, '1', false).ok, false);
    assert.equal(classifyLinkBody({ child_task_id: 'c', parent_task_id: 2, relation: 'delegated_spend' }, '1', false).ok, false);
    assert.equal(classifyLinkBody({ child_task_id: 'c', parent_task_id: 'p', relation: 'nope' }, '1', false).ok, false);
    assert.equal(classifyLinkBody({ child_task_id: 'c', parent_task_id: 'p', relation: 'delegated_spend', timing: 'bound_later' }, '1', false).ok, false);
    assert.equal(readLineageSidecar(bookA.agentId, { dir: sidecarDir, env: { CHIT_LINEAGE_ROWS_ENABLED: 'false' } }).served, false);
    assert.equal(readLineageSidecar('01', { dir: sidecarDir, env: ENABLED }).status, 400);

    const journal = fileOf(sidecarDir, bookA.agentId, 'jsonl');
    const sample = JSON.parse(fs.readFileSync(journal, 'utf8').trim().split('\n')[0]);
    assert.equal(isStoredLineageRow(sample), true);
    assert.equal(isStoredLineageRow({ ...sample, relation: 'nope' }), false);
    assert.equal(isStoredLineageRow({ ...sample, row_version: 2 }), false);
    assert.equal(isStoredLineageRow({ ...sample, anchor_ref: 'x' }), false);
    assert.equal(isStoredLineageRow({ ...sample, extra: true }), false);
    assert.equal(isStoredLineageRow({ ...sample, edge_id: 'zz' }), false);
    assert.equal(isStoredLineageRow({ ...sample, issued_at: '2026-06-01T00:00:00.000Z' }), false);
    assert.equal(isStoredLineageRow({ ...sample, cross_book: 'false' }), false);
    assert.equal(isStoredLineageRow({ ...sample, parent_consent: 'maybe' }), false);
    assert.equal(isStoredLineageRow({ ...sample, row_hash: sample.row_hash.toUpperCase() }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, book_ref: 'ab' } }), false);
    assert.equal(isStoredLineageRow({ ...sample, parent: { ...sample.parent, receipt_hash: sample.child.receipt_hash } }), false);
    assert.equal(isStoredLineageRow({ ...sample, signature: { ...sample.signature, alg: 'ES384' } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { asset: 'USDC' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: null } }), true);
    const pay = {
      asset: `0x${'11'.repeat(20)}`,
      auth_nonce: null,
      chain_id: 'eip155:8453',
      payer: `0x${'22'.repeat(20)}`,
      tx_ref: `0x${'33'.repeat(32)}`,
    };
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: pay } }), true);
    assert.equal(isStoredLineageRow({
      ...sample,
      child: { ...sample.child, payment_key: { ...pay, auth_nonce: 'nonce-1' } },
    }), true);
    for (const key of ['asset', 'auth_nonce', 'chain_id', 'payer', 'tx_ref']) {
      const missing = { ...pay };
      delete missing[key];
      assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: missing } }), false, key);
    }
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, extra: 'x' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, asset: '' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, chain_id: '' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, payer: '' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, tx_ref: '' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, auth_nonce: '' } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, payment_key: { ...pay, asset: 1 } } }), false);
    assert.equal(isStoredLineageRow({ ...sample, parent: { ...sample.parent, task_id: '' } }), false);
    assert.equal(isStoredLineageRow({ ...sample, parent: { ...sample.parent, book_ref: 'zz' } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, task_id: '' } }), false);
    assert.equal(isStoredLineageRow({ ...sample, child: { ...sample.child, receipt_hash: 'AB'.repeat(32) } }), false);
    assert.equal(isStoredLineageRow({ ...sample, signature: { ...sample.signature, kid: '' } }), false);
    assert.equal(isStoredLineageRow({ ...sample, signature: { ...sample.signature, jws: '' } }), false);

    const evmTx = `0x${'44'.repeat(32)}`;
    const evmAsset = `0x${'55'.repeat(20)}`;
    const evmPayer = `0x${'66'.repeat(20)}`;
    const solTx = '1'.repeat(64);
    const solAsset = '2'.repeat(32);
    const solPayer = '3'.repeat(32);
    const prefixes = [
      ['eip155:84532:', 'eip155:84532', false],
      ['eip155:8453:', 'eip155:8453', false],
      ['eip155:5042002:', 'eip155:5042002', false],
      ['eip155:5042:', 'eip155:5042', false],
      ['base-sepolia:', 'eip155:84532', false],
      ['base:', 'eip155:8453', false],
      ['solana-devnet:', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', true],
      ['solana:', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', true],
      ['arc-testnet:', 'eip155:5042002', false],
      ['arc:', 'eip155:5042', false],
    ];
    for (const [prefix, chainId, solana] of prefixes) {
      const signed = signJws({
        payment: {
          ref: `${prefix}${solana ? solTx : evmTx}`,
          asset: solana ? solAsset : evmAsset,
        },
        caller_binding: { payer_wallet: solana ? solPayer : evmPayer },
      }).jws;
      assert.deepEqual(paymentKeyFromReceipt({ issuer_signature: { jws: signed } }), {
        chain_id: chainId,
        tx_ref: solana ? solTx : evmTx,
        asset: solana ? solAsset : evmAsset,
        payer: solana ? solPayer : evmPayer,
        auth_nonce: null,
      }, prefix);
    }
    const unknownRef = signJws({
      payment: { ref: `other:${evmTx}`, asset: evmAsset },
      caller_binding: { payer_wallet: evmPayer },
    }).jws;
    assert.equal(paymentKeyFromReceipt({ issuer_signature: { jws: unknownRef } }), null);
    const missingTiming = { ...sample };
    delete missingTiming.timing;
    assert.equal(isStoredLineageRow(missingTiming), false);
    assert.equal(parseLineageSidecar(`${JSON.stringify(sample)}\n`).corrupt, false);
    assert.equal(parseLineageSidecar(`${JSON.stringify({ ...sample, relation: 'nope' })}\n`).corrupt, true);

    const badDir = scratch();
    fs.chmodSync(badDir, 0o700);
    const denied = {
      ...fs,
      constants: fs.constants,
      lstatSync: () => {
        const err = new Error('denied');
        err.code = 'EACCES';
        throw err;
      },
    };
    assert.equal(readLineageSidecar(bookA.agentId, { dir: badDir, env: ENABLED, fs: denied }).corrupt, true);
    const fileDir = scratch();
    const notDir = path.join(fileDir, 'not-a-dir');
    fs.writeFileSync(notDir, 'nope');
    assert.equal(readLineageSidecar('1', { dir: notDir, env: ENABLED }).corrupt, true);

    const wallet = Wallet.createRandom();
    const parent = await mintTask(wallet, 'xfuel-lineage-roll-parent');
    const book = await registerWallet(wallet, parent);
    await reseal(parent, book.agentId);
    const child = await mintTask(wallet, 'xfuel-lineage-roll-child');
    await credit(book.agentId, wallet, child);
    await reseal(child, book.agentId);
    const dir = scratch();
    fs.chmodSync(dir, 0o700);
    let writes = 0;
    const partialFs = {
      ...fs,
      constants: fs.constants,
      writeSync(fd, buf, off, len) {
        writes += 1;
        if (writes === 1) return fs.writeSync(fd, buf, off, Math.min(12, len));
        return 0;
      },
    };
    const ledger = lateIssueLedger();
    const rolled = await linkLineageEdge({
      agentId: book.agentId,
      childTaskId: child.taskId,
      relation: 'delegated_spend',
      form: 'same_book',
      parentTaskId: parent.taskId,
      ledger,
      receiptDeps: {
        ledger,
        findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      },
      opts: { dir, env: ENABLED, fs: partialFs },
    });
    assert.equal(rolled.ok, false);
    const rolledJournal = fileOf(dir, book.agentId, 'jsonl');
    if (fs.existsSync(rolledJournal)) assert.equal(fs.statSync(rolledJournal).size, 0);
    const retry = await linkLineageEdge({
      agentId: book.agentId,
      childTaskId: child.taskId,
      relation: 'delegated_spend',
      form: 'same_book',
      parentTaskId: parent.taskId,
      ledger,
      receiptDeps: {
        ledger,
        findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      },
      opts: { dir, env: ENABLED },
    });
    assert.equal(retry.ok, true, retry.error);
    assert.equal(retry.status, 201);
    assert.equal(fs.readFileSync(rolledJournal, 'utf8').trim().split('\n').length, 1);

    const lockDir = scratch();
    fs.chmodSync(lockDir, 0o700);
    const lockTarget = path.join(scratch(), 'lock-target');
    fs.writeFileSync(lockTarget, '');
    fs.symlinkSync(lockTarget, fileOf(lockDir, book.agentId, 'lock'));
    const locked = await linkLineageEdge({
      agentId: book.agentId,
      childTaskId: child.taskId,
      relation: 'delegated_spend',
      form: 'same_book',
      parentTaskId: parent.taskId,
      ledger,
      receiptDeps: {
        ledger,
        findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      },
      opts: { dir: lockDir, env: ENABLED },
    });
    assert.equal(locked.ok, false);
    assert.equal(locked.error, 'sidecar_refused');
  });

  test('numeric lock order and lock-set retry stay deterministic under contention', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const { jcsCanonicalize } = await import('../src/offer-receipt.js');
    const real = lateIssueLedger();
    const seal = (unsigned) => {
      const canonical = jcsCanonicalize(unsigned);
      const row_hash = crypto.createHash('sha256').update(canonical).digest('hex');
      const signed = signJws(unsigned, { typ: 'chit402-lineage-row+jwt', payloadUtf8: canonical });
      return {
        ...unsigned,
        row_hash,
        signature: { alg: 'ES256', kid: signed.kid, jws: signed.jws },
      };
    };
    const leafOf = (taskId) => receiptLeafHash(taskId, real.findByTask(taskId).row_hash);
    const receiptDepsFor = (ledger) => ({
      ledger,
      findTask: (taskId) => getAIListener().activeTasks.get(taskId),
    });

    const walletLow = Wallet.createRandom();
    const parentLow = await mintTask(walletLow, 'xfuel-lineage-lock-order-parent');
    const bookLow = await registerWallet(walletLow, parentLow);
    await reseal(parentLow, bookLow.agentId);
    const walletHigh = Wallet.createRandom();
    const childHigh = await mintTask(walletHigh, 'xfuel-lineage-lock-order-child');
    const bookHigh = await registerWallet(walletHigh, childHigh);
    await reseal(childHigh, bookHigh.agentId);

    const remap = (taskToAgent) => ({
      entries: real.entries,
      findByTask(taskId) {
        const entry = real.findByTask(taskId);
        if (!entry) return null;
        const mapped = taskToAgent.get(taskId);
        return mapped == null ? entry : { ...entry, agent_id: mapped };
      },
    });

    const orderDir = scratch();
    fs.chmodSync(orderDir, 0o700);
    const highChildLedger = remap(new Map([
      [childHigh.taskId, 10],
      [parentLow.taskId, 2],
    ]));
    const highOpens = [];
    const highLinked = await linkLineageEdge({
      agentId: '10',
      childTaskId: childHigh.taskId,
      parentTaskId: parentLow.taskId,
      parentAgentId: '2',
      relation: 'a2a_handoff',
      form: 'dual_possession',
      ledger: highChildLedger,
      receiptDeps: receiptDepsFor(highChildLedger),
      opts: {
        dir: orderDir,
        env: ENABLED,
        fs: tracingFs((file) => highOpens.push(file)),
      },
    });
    assert.equal(highLinked.ok, true, highLinked.error);
    assert.equal(highLinked.status, 201);
    assert.deepEqual(firstLockOrder(highOpens).slice(0, 2), ['2.lock', '10.lock']);
    assert.equal(firstLockOrder(highOpens).includes('10.lock'), true);
    assert.ok(
      firstLockOrder(highOpens).indexOf('2.lock') < firstLockOrder(highOpens).indexOf('10.lock'),
      firstLockOrder(highOpens).join(','),
    );

    const walletLowChild = Wallet.createRandom();
    const childLow = await mintTask(walletLowChild, 'xfuel-lineage-lock-order-child-low');
    const bookLowChild = await registerWallet(walletLowChild, childLow);
    await reseal(childLow, bookLowChild.agentId);
    const walletHighParent = Wallet.createRandom();
    const parentHigh = await mintTask(walletHighParent, 'xfuel-lineage-lock-order-parent-high');
    const bookHighParent = await registerWallet(walletHighParent, parentHigh);
    await reseal(parentHigh, bookHighParent.agentId);
    const lowChildLedger = remap(new Map([
      [childLow.taskId, 2],
      [parentHigh.taskId, 10],
    ]));
    const lowDir = scratch();
    fs.chmodSync(lowDir, 0o700);
    const lowOpens = [];
    const lowLinked = await linkLineageEdge({
      agentId: '2',
      childTaskId: childLow.taskId,
      parentTaskId: parentHigh.taskId,
      parentAgentId: '10',
      relation: 'a2a_handoff',
      form: 'dual_possession',
      ledger: lowChildLedger,
      receiptDeps: receiptDepsFor(lowChildLedger),
      opts: {
        dir: lowDir,
        env: ENABLED,
        fs: tracingFs((file) => lowOpens.push(file)),
      },
    });
    assert.equal(lowLinked.ok, true, lowLinked.error);
    assert.equal(lowLinked.status, 201);
    assert.deepEqual(firstLockOrder(lowOpens).slice(0, 2), ['2.lock', '10.lock']);

    const ancestorWallet = Wallet.createRandom();
    const ancestorTask = await mintTask(ancestorWallet, 'xfuel-lineage-lock-retry-ancestor');
    const ancestorBook = await registerWallet(ancestorWallet, ancestorTask);
    await reseal(ancestorTask, ancestorBook.agentId);
    const ancestorChild = await mintTask(ancestorWallet, 'xfuel-lineage-lock-retry-ancestor-child');
    await credit(ancestorBook.agentId, ancestorWallet, ancestorChild);
    await reseal(ancestorChild, ancestorBook.agentId);
    const parentWallet = Wallet.createRandom();
    const parentTask = await mintTask(parentWallet, 'xfuel-lineage-lock-retry-parent');
    const parentBook = await registerWallet(parentWallet, parentTask);
    await reseal(parentTask, parentBook.agentId);
    const parentChild = await mintTask(parentWallet, 'xfuel-lineage-lock-retry-parent-child');
    await credit(parentBook.agentId, parentWallet, parentChild);
    await reseal(parentChild, parentBook.agentId);
    const childWallet = Wallet.createRandom();
    const childTask = await mintTask(childWallet, 'xfuel-lineage-lock-retry-child');
    const childBook = await registerWallet(childWallet, childTask);
    await reseal(childTask, childBook.agentId);

    const ancestorSeed = await postJson(`${base}/v1/agents/${ancestorBook.agentId}/book/lineage/link`, {
      child_task_id: ancestorChild.taskId,
      parent_task_id: ancestorTask.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': ancestorBook.session });
    assert.equal(ancestorSeed.status, 201, ancestorSeed.text);
    const parentSeed = await postJson(`${base}/v1/agents/${parentBook.agentId}/book/lineage/link`, {
      child_task_id: parentChild.taskId,
      parent_task_id: parentTask.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': parentBook.session });
    assert.equal(parentSeed.status, 201, parentSeed.text);
    const ancestorRef = fs.readFileSync(fileOf(sidecarDir, ancestorBook.agentId, 'bookref'), 'utf8').trim();
    const parentRef = fs.readFileSync(fileOf(sidecarDir, parentBook.agentId, 'bookref'), 'utf8').trim();
    const parentTemplate = JSON.parse(parentSeed.text);
    const ancestorEdge = seal({
      schema: parentTemplate.schema,
      row_version: parentTemplate.row_version,
      edge_id: crypto.randomBytes(16).toString('hex'),
      canon: parentTemplate.canon,
      issued_at: parentTemplate.issued_at,
      relation: 'a2a_handoff',
      timing: parentTemplate.timing,
      parent: {
        receipt_hash: leafOf(ancestorTask.taskId),
        task_id: ancestorTask.taskId,
        book_ref: ancestorRef,
        payment_key: parentTemplate.parent.payment_key,
      },
      child: {
        receipt_hash: leafOf(parentTask.taskId),
        task_id: parentTask.taskId,
        book_ref: parentRef,
        payment_key: parentTemplate.child.payment_key,
      },
      cross_book: true,
      parent_consent: 'dual_possession',
      anchor_ref: null,
    });
    assert.equal(isStoredLineageRow(ancestorEdge), true);

    let injected = false;
    const retryOpens = [];
    const retryLinked = await linkLineageEdge({
      agentId: childBook.agentId,
      childTaskId: childTask.taskId,
      parentTaskId: parentTask.taskId,
      parentAgentId: parentBook.agentId,
      relation: 'a2a_handoff',
      form: 'dual_possession',
      ledger: real,
      receiptDeps: receiptDepsFor(real),
      opts: {
        dir: sidecarDir,
        env: ENABLED,
        fs: tracingFs((file) => {
          retryOpens.push(file);
          if (!injected && String(file).endsWith('.lock')) {
            injected = true;
            fs.appendFileSync(
              fileOf(sidecarDir, parentBook.agentId, 'jsonl'),
              `${JSON.stringify(ancestorEdge)}\n`,
            );
          }
        }),
      },
    });
    assert.equal(injected, true);
    assert.equal(retryLinked.ok, true, retryLinked.error);
    assert.equal(retryLinked.status, 201);
    const retryLocks = firstLockOrder(retryOpens);
    assert.equal(retryLocks.includes(`${ancestorBook.agentId}.lock`), true, retryLocks.join(','));
    assert.equal(retryLocks.includes(`${parentBook.agentId}.lock`), true, retryLocks.join(','));
    assert.equal(retryLocks.includes(`${childBook.agentId}.lock`), true, retryLocks.join(','));
    const ancestorLockAt = retryOpens.findIndex((file) => file.endsWith(`${ancestorBook.agentId}.lock`));
    const firstLockAt = retryOpens.findIndex((file) => file.endsWith('.lock'));
    assert.ok(ancestorLockAt > firstLockAt, retryLocks.join(','));
  });

  test('cross-book ancestor walk fails closed when the ancestor sidecar is corrupt or unowned', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const ancestorWallet = Wallet.createRandom();
    const ancestorTask = await mintTask(ancestorWallet, 'xfuel-lineage-ancestor-500-a');
    const ancestorBook = await registerWallet(ancestorWallet, ancestorTask);
    await reseal(ancestorTask, ancestorBook.agentId);
    const parentWallet = Wallet.createRandom();
    const parentTask = await mintTask(parentWallet, 'xfuel-lineage-ancestor-500-p');
    const parentBook = await registerWallet(parentWallet, parentTask);
    await reseal(parentTask, parentBook.agentId);
    const childWallet = Wallet.createRandom();
    const childBookTask = await mintTask(childWallet, 'xfuel-lineage-ancestor-500-c0');
    const childBook = await registerWallet(childWallet, childBookTask);
    await reseal(childBookTask, childBook.agentId);

    const ancestorChild = await mintTask(ancestorWallet, 'xfuel-lineage-ancestor-500-a-child');
    await credit(ancestorBook.agentId, ancestorWallet, ancestorChild);
    await reseal(ancestorChild, ancestorBook.agentId);
    const ancestorSeed = await postJson(`${base}/v1/agents/${ancestorBook.agentId}/book/lineage/link`, {
      child_task_id: ancestorChild.taskId,
      parent_task_id: ancestorTask.taskId,
      relation: 'delegated_spend',
    }, { 'x-xfuel-session': ancestorBook.session });
    assert.equal(ancestorSeed.status, 201, ancestorSeed.text);

    const parentToAncestor = await postJson(`${base}/v1/agents/${parentBook.agentId}/book/lineage/link`, {
      child_task_id: parentTask.taskId,
      parent_task_id: ancestorTask.taskId,
      parent_agent_id: ancestorBook.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': parentBook.session,
      'x-xfuel-parent-session': ancestorBook.session,
    });
    assert.equal(parentToAncestor.status, 201, parentToAncestor.text);

    const ancestorJournal = fileOf(sidecarDir, ancestorBook.agentId, 'jsonl');
    const ancestorBytes = fs.readFileSync(ancestorJournal);
    fs.writeFileSync(ancestorJournal, '{"schema":"x402.lineage_row.v1"', { mode: 0o600 });
    const corruptChild = await mintTask(childWallet, 'xfuel-lineage-ancestor-500-c1');
    await credit(childBook.agentId, childWallet, corruptChild);
    await reseal(corruptChild, childBook.agentId);
    const corruptLink = await postJson(`${base}/v1/agents/${childBook.agentId}/book/lineage/link`, {
      child_task_id: corruptChild.taskId,
      parent_task_id: parentTask.taskId,
      parent_agent_id: parentBook.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': childBook.session,
      'x-xfuel-parent-session': parentBook.session,
    });
    assert.equal(corruptLink.status, 500, corruptLink.text);
    assert.equal(corruptLink.text, CORRUPT);
    fs.writeFileSync(ancestorJournal, ancestorBytes, { mode: 0o600 });

    const ancestorRefPath = fileOf(sidecarDir, ancestorBook.agentId, 'bookref');
    const ancestorRef = fs.readFileSync(ancestorRefPath);
    fs.unlinkSync(ancestorRefPath);
    const missingChild = await mintTask(childWallet, 'xfuel-lineage-ancestor-500-c2');
    await credit(childBook.agentId, childWallet, missingChild);
    await reseal(missingChild, childBook.agentId);
    const missingOwner = await postJson(`${base}/v1/agents/${childBook.agentId}/book/lineage/link`, {
      child_task_id: missingChild.taskId,
      parent_task_id: parentTask.taskId,
      parent_agent_id: parentBook.agentId,
      relation: 'a2a_handoff',
    }, {
      'x-xfuel-session': childBook.session,
      'x-xfuel-parent-session': parentBook.session,
    });
    assert.equal(missingOwner.status, 500, missingOwner.text);
    assert.equal(missingOwner.text, CORRUPT);
    fs.writeFileSync(ancestorRefPath, ancestorRef, { mode: 0o600 });
  });

  test('on-disk cycles above and below the child fail closed on link and export', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const { jcsCanonicalize } = await import('../src/offer-receipt.js');
    const ledger = lateIssueLedger();
    const seal = (unsigned) => {
      const canonical = jcsCanonicalize(unsigned);
      const row_hash = crypto.createHash('sha256').update(canonical).digest('hex');
      const signed = signJws(unsigned, { typ: 'chit402-lineage-row+jwt', payloadUtf8: canonical });
      return {
        ...unsigned,
        row_hash,
        signature: { alg: 'ES256', kid: signed.kid, jws: signed.jws },
      };
    };
    const leafOf = (taskId) => receiptLeafHash(taskId, ledger.findByTask(taskId).row_hash);

    const aboveWallet = Wallet.createRandom();
    const aboveRoot = await mintTask(aboveWallet, 'xfuel-lineage-cycle-above-root');
    const aboveBook = await registerWallet(aboveWallet, aboveRoot);
    await reseal(aboveRoot, aboveBook.agentId);
    const aboveMid = await mintTask(aboveWallet, 'xfuel-lineage-cycle-above-mid');
    await credit(aboveBook.agentId, aboveWallet, aboveMid);
    await reseal(aboveMid, aboveBook.agentId);
    const aboveLeaf = await mintTask(aboveWallet, 'xfuel-lineage-cycle-above-leaf');
    await credit(aboveBook.agentId, aboveWallet, aboveLeaf);
    await reseal(aboveLeaf, aboveBook.agentId);
    const aboveExtra = await mintTask(aboveWallet, 'xfuel-lineage-cycle-above-extra');
    await credit(aboveBook.agentId, aboveWallet, aboveExtra);
    await reseal(aboveExtra, aboveBook.agentId);
    const aboveHeaders = { 'x-xfuel-session': aboveBook.session };
    const aboveUrl = `${base}/v1/agents/${aboveBook.agentId}/book/lineage/link`;
    const midLink = await postJson(aboveUrl, {
      child_task_id: aboveMid.taskId,
      parent_task_id: aboveRoot.taskId,
      relation: 'delegated_spend',
    }, aboveHeaders);
    const leafLink = await postJson(aboveUrl, {
      child_task_id: aboveLeaf.taskId,
      parent_task_id: aboveMid.taskId,
      relation: 'delegated_spend',
    }, aboveHeaders);
    assert.equal(midLink.status, 201, midLink.text);
    assert.equal(leafLink.status, 201, leafLink.text);
    const midEdge = JSON.parse(midLink.text);
    const aboveCycle = seal({
      schema: midEdge.schema,
      row_version: midEdge.row_version,
      edge_id: crypto.randomBytes(16).toString('hex'),
      canon: midEdge.canon,
      issued_at: midEdge.issued_at,
      relation: midEdge.relation,
      timing: midEdge.timing,
      parent: {
        ...midEdge.child,
        receipt_hash: leafOf(aboveMid.taskId),
        task_id: aboveMid.taskId,
      },
      child: {
        ...midEdge.parent,
        receipt_hash: leafOf(aboveRoot.taskId),
        task_id: aboveRoot.taskId,
        book_ref: midEdge.child.book_ref,
      },
      cross_book: false,
      parent_consent: 'same_book',
      anchor_ref: null,
    });
    assert.equal(isStoredLineageRow(aboveCycle), true);
    fs.appendFileSync(fileOf(sidecarDir, aboveBook.agentId, 'jsonl'), `${JSON.stringify(aboveCycle)}\n`);
    const aboveLink = await postJson(aboveUrl, {
      child_task_id: aboveExtra.taskId,
      parent_task_id: aboveLeaf.taskId,
      relation: 'delegated_spend',
    }, aboveHeaders);
    assert.equal(aboveLink.status, 409, aboveLink.text);
    assert.equal(JSON.parse(aboveLink.text).error, 'lineage_cycle');
    for (const taskId of [aboveLeaf.taskId, aboveMid.taskId, aboveRoot.taskId]) {
      const exported = await grab(
        `${base}/v1/agents/${aboveBook.agentId}/book/export?format=lineage&task_id=${taskId}`,
        aboveHeaders,
      );
      assert.equal(exported.status, 409, `${taskId} ${exported.text}`);
      assert.equal(JSON.parse(exported.text).error, 'lineage_cycle');
    }

    const belowWallet = Wallet.createRandom();
    const belowParent = await mintTask(belowWallet, 'xfuel-lineage-cycle-below-parent');
    const belowBook = await registerWallet(belowWallet, belowParent);
    await reseal(belowParent, belowBook.agentId);
    const belowChild = await mintTask(belowWallet, 'xfuel-lineage-cycle-below-child');
    await credit(belowBook.agentId, belowWallet, belowChild);
    await reseal(belowChild, belowBook.agentId);
    const belowD1 = await mintTask(belowWallet, 'xfuel-lineage-cycle-below-d1');
    await credit(belowBook.agentId, belowWallet, belowD1);
    await reseal(belowD1, belowBook.agentId);
    const belowD2 = await mintTask(belowWallet, 'xfuel-lineage-cycle-below-d2');
    await credit(belowBook.agentId, belowWallet, belowD2);
    await reseal(belowD2, belowBook.agentId);
    const belowHeaders = { 'x-xfuel-session': belowBook.session };
    const belowUrl = `${base}/v1/agents/${belowBook.agentId}/book/lineage/link`;
    const d1Link = await postJson(belowUrl, {
      child_task_id: belowD1.taskId,
      parent_task_id: belowChild.taskId,
      relation: 'delegated_spend',
    }, belowHeaders);
    const d2Link = await postJson(belowUrl, {
      child_task_id: belowD2.taskId,
      parent_task_id: belowD1.taskId,
      relation: 'delegated_spend',
    }, belowHeaders);
    assert.equal(d1Link.status, 201, d1Link.text);
    assert.equal(d2Link.status, 201, d2Link.text);
    const d2Edge = JSON.parse(d2Link.text);
    const belowCycle = seal({
      schema: d2Edge.schema,
      row_version: d2Edge.row_version,
      edge_id: crypto.randomBytes(16).toString('hex'),
      canon: d2Edge.canon,
      issued_at: d2Edge.issued_at,
      relation: d2Edge.relation,
      timing: d2Edge.timing,
      parent: {
        ...d2Edge.child,
        receipt_hash: leafOf(belowD2.taskId),
        task_id: belowD2.taskId,
      },
      child: {
        ...d2Edge.parent,
        receipt_hash: leafOf(belowD1.taskId),
        task_id: belowD1.taskId,
        book_ref: d2Edge.child.book_ref,
      },
      cross_book: false,
      parent_consent: 'same_book',
      anchor_ref: null,
    });
    assert.equal(isStoredLineageRow(belowCycle), true);
    fs.appendFileSync(fileOf(sidecarDir, belowBook.agentId, 'jsonl'), `${JSON.stringify(belowCycle)}\n`);
    const belowLink = await postJson(belowUrl, {
      child_task_id: belowChild.taskId,
      parent_task_id: belowParent.taskId,
      relation: 'delegated_spend',
    }, belowHeaders);
    assert.equal(belowLink.status, 409, belowLink.text);
    assert.equal(JSON.parse(belowLink.text).error, 'lineage_cycle');
    for (const taskId of [belowChild.taskId, belowD1.taskId, belowD2.taskId]) {
      const exported = await grab(
        `${base}/v1/agents/${belowBook.agentId}/book/export?format=lineage&task_id=${taskId}`,
        belowHeaders,
      );
      assert.equal(exported.status, 409, `${taskId} ${exported.text}`);
      assert.equal(JSON.parse(exported.text).error, 'lineage_cycle');
    }

    const depthWallet = Wallet.createRandom();
    const depthNodes = [];
    const depthRoot = await mintTask(depthWallet, 'xfuel-lineage-upward-depth-0');
    const depthBook = await registerWallet(depthWallet, depthRoot);
    await reseal(depthRoot, depthBook.agentId);
    depthNodes.push(depthRoot);
    for (let i = 1; i <= LINEAGE_WALK_CAP + 1; i += 1) {
      const node = await mintTask(depthWallet, `xfuel-lineage-upward-depth-${i}`);
      await credit(depthBook.agentId, depthWallet, node);
      await reseal(node, depthBook.agentId);
      depthNodes.push(node);
    }
    const depthHeaders = { 'x-xfuel-session': depthBook.session };
    const depthUrl = `${base}/v1/agents/${depthBook.agentId}/book/lineage/link`;
    const first = await postJson(depthUrl, {
      child_task_id: depthNodes[1].taskId,
      parent_task_id: depthNodes[0].taskId,
      relation: 'delegated_spend',
    }, depthHeaders);
    assert.equal(first.status, 201, first.text);
    const template = JSON.parse(first.text);
    for (let i = 2; i <= LINEAGE_WALK_CAP + 1; i += 1) {
      const row = seal({
        schema: template.schema,
        row_version: template.row_version,
        edge_id: crypto.randomBytes(16).toString('hex'),
        canon: template.canon,
        issued_at: template.issued_at,
        relation: template.relation,
        timing: template.timing,
        parent: {
          receipt_hash: leafOf(depthNodes[i - 1].taskId),
          task_id: depthNodes[i - 1].taskId,
          book_ref: template.child.book_ref,
          payment_key: template.parent.payment_key,
        },
        child: {
          receipt_hash: leafOf(depthNodes[i].taskId),
          task_id: depthNodes[i].taskId,
          book_ref: template.child.book_ref,
          payment_key: template.child.payment_key,
        },
        cross_book: false,
        parent_consent: 'same_book',
        anchor_ref: null,
      });
      assert.equal(isStoredLineageRow(row), true);
      fs.appendFileSync(fileOf(sidecarDir, depthBook.agentId, 'jsonl'), `${JSON.stringify(row)}\n`);
    }
    const leafExport = await grab(
      `${base}/v1/agents/${depthBook.agentId}/book/export?format=lineage&task_id=${depthNodes[LINEAGE_WALK_CAP + 1].taskId}`,
      depthHeaders,
    );
    assert.equal(leafExport.status, 409, leafExport.text);
    assert.equal(JSON.parse(leafExport.text).error, 'lineage_depth_exceeded');
  });

  test('local unconfirmed export, missing JWS loader, read-only store, and closed historical keys', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const ledger = lateIssueLedger();
    const leafOf = (taskId) => receiptLeafHash(taskId, ledger.findByTask(taskId).row_hash);

    const wallet = Wallet.createRandom();
    const root = await mintTask(wallet, 'xfuel-lineage-local-unconfirmed-root');
    const book = await registerWallet(wallet, root);
    await reseal(root, book.agentId);
    const mid = await mintTask(wallet, 'xfuel-lineage-local-unconfirmed-mid');
    await credit(book.agentId, wallet, mid);
    await reseal(mid, book.agentId);
    const leaf = await mintTask(wallet, 'xfuel-lineage-local-unconfirmed-leaf');
    await credit(book.agentId, wallet, leaf);
    await reseal(leaf, book.agentId);
    const headers = { 'x-xfuel-session': book.session };
    const url = `${base}/v1/agents/${book.agentId}/book/lineage/link`;
    const same = await postJson(url, {
      child_task_id: mid.taskId,
      parent_task_id: root.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(same.status, 201, same.text);
    const unconfirmed = await postJson(url, {
      child_task_id: leaf.taskId,
      parent_receipt_hash: leafOf(mid.taskId),
      relation: 'delegated_spend',
    }, headers);
    assert.equal(unconfirmed.status, 201, unconfirmed.text);
    const unconfirmedEdge = JSON.parse(unconfirmed.text);
    assert.equal(unconfirmedEdge.parent_consent, 'unconfirmed');
    assert.equal(unconfirmedEdge.parent.book_ref, null);
    const exported = await grab(
      `${base}/v1/agents/${book.agentId}/book/export?format=lineage&task_id=${leaf.taskId}`,
      headers,
    );
    assert.equal(exported.status, 200, exported.text);
    const bundle = JSON.parse(exported.text);
    assert.equal(bundle.edges.some((edge) => edge.edge_id === unconfirmedEdge.edge_id), true);
    assert.equal(bundle.edges.some((edge) => edge.parent_consent === 'unconfirmed'), true);
    assert.equal(bundle.opaque_nodes.length, 0);
    assert.equal(bundle.root_receipt_hash, leafOf(root.taskId));
    const exportedTasks = new Set(bundle.receipts.map((wrap) => wrap.receipt.task_id));
    assert.equal(exportedTasks.has(leaf.taskId), true);
    assert.equal(exportedTasks.has(mid.taskId), true);
    assert.equal(exportedTasks.has(root.taskId), true);

    assert.equal(paymentKeyFromReceipt(null), null);
    assert.equal(paymentKeyFromReceipt({}), null);
    assert.equal(paymentKeyFromReceipt({ issuer_signature: {} }), null);
    assert.equal(paymentKeyFromReceipt({ issuer_signature: { jws: '' } }), null);
    const bare = { taskId: 'xfuel-lineage-no-jws-round3' };
    const loaded = await loadStoredHolderReceipt(bare.taskId, {
      findTask: () => bare,
      ledger: { findByTask: () => null },
    });
    assert.equal(loaded, null);
    assert.equal(paymentKeyFromReceipt(loaded), null);
    assert.equal(bare.issuerSignature, undefined);
    assert.equal(bare.issuer_signature, undefined);
    const unsignedLedger = {
      findByTask: () => ({
        task_id: bare.taskId,
        agent_id: Number(book.agentId),
        receipt_snapshot: { task_id: bare.taskId },
      }),
    };
    const fromSnapshot = await loadStoredHolderReceipt(bare.taskId, {
      findTask: () => bare,
      ledger: unsignedLedger,
    });
    assert.equal(fromSnapshot, null);
    assert.equal(paymentKeyFromReceipt(fromSnapshot), null);

    const beforeSidecar = snapshotTree(sidecarDir);
    const beforeTasks = snapshotTree(process.env.TASK_STORE_DIR);
    const beforeAgents = snapshotTree(process.env.AGENTS_DIR);
    const readonlyExport = await grab(
      `${base}/v1/agents/${book.agentId}/book/export?format=lineage&task_id=${leaf.taskId}`,
      headers,
    );
    assert.equal(readonlyExport.status, 200, readonlyExport.text);
    assertTreeUnchanged(beforeSidecar, snapshotTree(sidecarDir), 'sidecar');
    assertTreeUnchanged(beforeTasks, snapshotTree(process.env.TASK_STORE_DIR), 'tasks');
    assertTreeUnchanged(beforeAgents, snapshotTree(process.env.AGENTS_DIR), 'agents');

    const asset = `0x${'aa'.repeat(20)}`;
    const payer = `0x${'bb'.repeat(20)}`;
    const txRef = `0x${'cc'.repeat(32)}`;
    const previous = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const previousJwk = previous.publicKey.export({ format: 'jwk' });
    const previousKid = computeJwkThumbprint(previousJwk);
    const payload = {
      iat: Math.floor(Date.now() / 1000),
      payment: { ref: `base:${txRef}`, asset },
      caller_binding: { payer_wallet: payer },
    };
    const signingInput = jwsSigningInput(payload, { kid: previousKid });
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: previous.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const historicalJws = `${signingInput}.${signature.toString('base64url')}`;
    const historicalReceipt = { issuer_signature: { jws: historicalJws } };
    const previousExtra = process.env.ISSUER_HISTORY_EXTRA;
    process.env.ISSUER_HISTORY_EXTRA = JSON.stringify([{
      kid: previousKid,
      jwk: { ...previousJwk, kid: previousKid, alg: 'ES256', use: 'sig' },
      status: 'revoked',
      revoked_at: '2026-01-01T00:00:00Z',
      not_before: '2020-01-01T00:00:00Z',
    }]);
    try {
      assert.equal(paymentKeyFromReceipt(historicalReceipt), null);
    } finally {
      if (previousExtra == null) delete process.env.ISSUER_HISTORY_EXTRA;
      else process.env.ISSUER_HISTORY_EXTRA = previousExtra;
    }

    process.env.ISSUER_HISTORY_EXTRA = JSON.stringify([{
      kid: previousKid,
      jwk: { ...previousJwk, kid: previousKid, alg: 'ES256', use: 'sig' },
      status: 'retired',
      not_before: '2020-01-01T00:00:00Z',
      not_after: '2021-01-01T00:00:00Z',
    }]);
    try {
      assert.equal(paymentKeyFromReceipt(historicalReceipt), null);
    } finally {
      if (previousExtra == null) delete process.env.ISSUER_HISTORY_EXTRA;
      else process.env.ISSUER_HISTORY_EXTRA = previousExtra;
    }
  });

  test('historical extra key with only an expired not_after returns no payment key', () => {
    const asset = `0x${'d1'.repeat(20)}`;
    const payer = `0x${'d2'.repeat(20)}`;
    const txRef = `0x${'d3'.repeat(32)}`;
    const previous = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const previousJwk = previous.publicKey.export({ format: 'jwk' });
    const previousKid = computeJwkThumbprint(previousJwk);
    const payload = {
      iat: Math.floor(Date.now() / 1000),
      payment: { ref: `base:${txRef}`, asset },
      caller_binding: { payer_wallet: payer },
    };
    const signingInput = jwsSigningInput(payload, { kid: previousKid });
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: previous.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const historicalReceipt = { issuer_signature: { jws: `${signingInput}.${signature.toString('base64url')}` } };
    const previousExtra = process.env.ISSUER_HISTORY_EXTRA;
    process.env.ISSUER_HISTORY_EXTRA = JSON.stringify([{
      kid: previousKid,
      jwk: { ...previousJwk, kid: previousKid, alg: 'ES256', use: 'sig' },
      status: 'retired',
      not_after: '2021-01-01T00:00:00Z',
    }]);
    try {
      assert.equal(paymentKeyFromReceipt(historicalReceipt), null);
    } finally {
      if (previousExtra == null) delete process.env.ISSUER_HISTORY_EXTRA;
      else process.env.ISSUER_HISTORY_EXTRA = previousExtra;
    }
  });

  test('historical extra key with only a future not_before returns no payment key', () => {
    const asset = `0x${'e1'.repeat(20)}`;
    const payer = `0x${'e2'.repeat(20)}`;
    const txRef = `0x${'e3'.repeat(32)}`;
    const previous = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const previousJwk = previous.publicKey.export({ format: 'jwk' });
    const previousKid = computeJwkThumbprint(previousJwk);
    const payload = {
      iat: Math.floor(Date.now() / 1000),
      payment: { ref: `base:${txRef}`, asset },
      caller_binding: { payer_wallet: payer },
    };
    const signingInput = jwsSigningInput(payload, { kid: previousKid });
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: previous.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const historicalReceipt = { issuer_signature: { jws: `${signingInput}.${signature.toString('base64url')}` } };
    const previousExtra = process.env.ISSUER_HISTORY_EXTRA;
    process.env.ISSUER_HISTORY_EXTRA = JSON.stringify([{
      kid: previousKid,
      jwk: { ...previousJwk, kid: previousKid, alg: 'ES256', use: 'sig' },
      status: 'retired',
      not_before: '2030-01-01T00:00:00Z',
    }]);
    try {
      assert.equal(paymentKeyFromReceipt(historicalReceipt), null);
    } finally {
      if (previousExtra == null) delete process.env.ISSUER_HISTORY_EXTRA;
      else process.env.ISSUER_HISTORY_EXTRA = previousExtra;
    }
  });

  test('historical extra key with an empty not_before still returns the payment key', () => {
    const asset = `0x${'f1'.repeat(20)}`;
    const payer = `0x${'f2'.repeat(20)}`;
    const txRef = `0x${'f3'.repeat(32)}`;
    const previous = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const previousJwk = previous.publicKey.export({ format: 'jwk' });
    const previousKid = computeJwkThumbprint(previousJwk);
    const payload = {
      iat: Math.floor(Date.now() / 1000),
      payment: { ref: `base:${txRef}`, asset },
      caller_binding: { payer_wallet: payer },
    };
    const signingInput = jwsSigningInput(payload, { kid: previousKid });
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: previous.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const historicalReceipt = { issuer_signature: { jws: `${signingInput}.${signature.toString('base64url')}` } };
    const previousExtra = process.env.ISSUER_HISTORY_EXTRA;
    process.env.ISSUER_HISTORY_EXTRA = JSON.stringify([{
      kid: previousKid,
      jwk: { ...previousJwk, kid: previousKid, alg: 'ES256', use: 'sig' },
      status: 'retired',
      not_before: '',
    }]);
    try {
      assert.deepEqual(paymentKeyFromReceipt(historicalReceipt), {
        chain_id: 'eip155:8453',
        tx_ref: txRef,
        asset,
        payer,
        auth_nonce: null,
      });
    } finally {
      if (previousExtra == null) delete process.env.ISSUER_HISTORY_EXTRA;
      else process.env.ISSUER_HISTORY_EXTRA = previousExtra;
    }
  });

  test('sidecar loader and export leave receipt store files byte-identical', async () => {
    process.env.CHIT_LINEAGE_ROWS_ENABLED = 'true';
    const wallet = Wallet.createRandom();
    const parent = await mintTask(wallet, 'xfuel-lineage-store-bytes-parent');
    const book = await registerWallet(wallet, parent);
    await reseal(parent, book.agentId);
    const child = await mintTask(wallet, 'xfuel-lineage-store-bytes-child');
    await credit(book.agentId, wallet, child);
    await reseal(child, book.agentId);
    const headers = { 'x-xfuel-session': book.session };
    const linked = await postJson(`${base}/v1/agents/${book.agentId}/book/lineage/link`, {
      child_task_id: child.taskId,
      parent_task_id: parent.taskId,
      relation: 'delegated_spend',
    }, headers);
    assert.equal(linked.status, 201, linked.text);

    const storeFile = (taskId) => path.join(process.env.TASK_STORE_DIR, `${encodeURIComponent(taskId)}.json`);
    const signedFile = storeFile(child.taskId);
    const signedBefore = fs.readFileSync(signedFile);
    const signedTask = getAIListener().activeTasks.get(child.taskId);
    const storedJws = signedTask.issuerSignature?.jws || signedTask.issuer_signature?.jws;
    assert.equal(typeof storedJws, 'string');
    const loadedSigned = await loadStoredHolderReceipt(child.taskId, {
      findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      ledger: lateIssueLedger(),
    });
    assert.equal(loadedSigned.issuer_signature.jws, storedJws);
    const signedExport = await grab(
      `${base}/v1/agents/${book.agentId}/book/export?format=lineage&task_id=${child.taskId}`,
      headers,
    );
    assert.equal(signedExport.status, 200, signedExport.text);
    assert.deepEqual(fs.readFileSync(signedFile), signedBefore);

    const unsigned = await mintTask(wallet, 'xfuel-lineage-store-bytes-unsigned');
    await credit(book.agentId, wallet, unsigned);
    await reseal(unsigned, book.agentId);
    const unsignedTask = getAIListener().activeTasks.get(unsigned.taskId);
    delete unsignedTask.issuerSignature;
    delete unsignedTask.issuer_signature;
    getAIListener().activeTasks.flushAll();
    const unsignedFile = storeFile(unsigned.taskId);
    const unsignedBefore = fs.readFileSync(unsignedFile);
    const unsignedSnap = JSON.parse(unsignedBefore.toString('utf8'));
    assert.equal(unsignedSnap.issuerSignature, undefined);
    assert.equal(unsignedSnap.issuer_signature, undefined);
    const loadedUnsigned = await loadStoredHolderReceipt(unsigned.taskId, {
      findTask: (taskId) => getAIListener().activeTasks.get(taskId),
      ledger: lateIssueLedger(),
    });
    assert.equal(loadedUnsigned, null);
    const unsignedExport = await grab(
      `${base}/v1/agents/${book.agentId}/book/export?format=lineage&task_id=${unsigned.taskId}`,
      headers,
    );
    assert.equal(unsignedExport.status, 200, unsignedExport.text);
    assert.deepEqual(fs.readFileSync(unsignedFile), unsignedBefore);
    assert.deepEqual(fs.readFileSync(signedFile), signedBefore);
    const unsignedAfter = JSON.parse(fs.readFileSync(unsignedFile, 'utf8'));
    assert.equal(unsignedAfter.issuerSignature, undefined);
    assert.equal(unsignedAfter.issuer_signature, undefined);
  });
});
