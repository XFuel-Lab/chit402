/**
 * Identity reads are scheduled from the real createApp receipt-bound hook.
 * A successful register append schedules reads. A failed book persist does not.
 * Local dummy keys and temp directories only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Wallet } from 'ethers';
import './synthetic-issuer-key-env.mjs';

const tmp = mkdtempSync(path.join(tmpdir(), 'identity-schedule-guard-'));
const agentsDir = path.join(tmp, 'agents');
const sidecarDir = path.join(tmp, 'identity-rows');
fs.mkdirSync(agentsDir, { recursive: true });
fs.mkdirSync(sidecarDir, { recursive: true });

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.AGENTS_DIR = agentsDir;
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-receipt-secret-identity-schedule-guard';
process.env.X402_ENABLED = 'false';
process.env.RECEIPT_LOG_BOOT = '0';
process.env.CHIT_IDENTITY_ROWS_ENABLED = 'true';
process.env.CHIT_IDENTITY_ROWS_DIR = sidecarDir;
process.env.CHIT_IDENTITY_ERC8004_REGISTRY = '0x1111111111111111111111111111111111111111';
process.env.CHIT_IDENTITY_RPC_URL = 'http://127.0.0.1:9';
process.env.CHIT_IDENTITY_RPC_TIMEOUT_MS = '40';

const { createApp } = await import('../src/server.js');
const { initAIListener, getAIListener } = await import('../src/ai-listener.js');
const { canonicalRegisterRecoverMessage } = await import('../src/agent-registry.js');
const { buildReceipt } = await import('../src/receipt.js');
const {
  identityRunnerStats,
  _drainIdentityRunnerForTest,
  _resetIdentityRunnerForTest,
} = await import('../src/identity-runner.js');

const ISSUED = '2026-06-01T00:00:00Z';
let server;
let base;

before(async () => {
  await initAIListener();
  const app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  await _drainIdentityRunnerForTest(2000);
  _resetIdentityRunnerForTest();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function registerCollected({ taskId, tx }) {
  const agent = Wallet.createRandom();
  const listener = getAIListener();
  const regTask = {
    taskId,
    status: 'completed',
    createdAt: ISSUED,
    updatedAt: ISSUED,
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
    meta: { chain: 'base', provider: 'theta-edgecloud', payerWallet: agent.address },
    result: { provider: 'theta-edgecloud', model: 'theta/qwen3' },
  };
  listener.activeTasks.set(regTask.taskId, regTask);
  await buildReceipt(regTask, { persistSignature: true, payerWallet: agent.address });
  const signatureTimestamp = Math.floor(Date.now() / 1000);
  const walletSignature = await agent.signMessage(
    canonicalRegisterRecoverMessage(taskId, agent.address, signatureTimestamp),
  );
  const res = await fetch(`${base}/v1/agents/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      task_id: taskId,
      agent_wallet: agent.address,
      wallet_signature: walletSignature,
      signature_timestamp: signatureTimestamp,
    }),
  });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

test('createApp register schedules identity reads after a durable book append', async () => {
  _resetIdentityRunnerForTest();
  const registered = await registerCollected({
    taskId: 'xfuel-identity-schedule-ok',
    tx: `0x${'ab'.repeat(32)}`,
  });
  assert.equal(registered.status, 200, registered.text);
  await new Promise((resolve) => setImmediate(resolve));
  await _drainIdentityRunnerForTest(3000);
  assert.equal(identityRunnerStats().scheduled >= 1, true, JSON.stringify(identityRunnerStats()));
});

test('createApp register does not schedule identity reads when book persist fails', async () => {
  _resetIdentityRunnerForTest();
  const ledgerFile = path.join(agentsDir, 'usage-settled.jsonl');
  if (fs.existsSync(ledgerFile)) fs.unlinkSync(ledgerFile);
  fs.mkdirSync(ledgerFile);
  const registered = await registerCollected({
    taskId: 'xfuel-identity-schedule-persist-fail',
    tx: `0x${'cd'.repeat(32)}`,
  });
  assert.notEqual(registered.status, 200, registered.text);
  assert.equal(registered.body?.code, 'book_persist_failed', registered.text);
  await new Promise((resolve) => setImmediate(resolve));
  await _drainIdentityRunnerForTest(1500);
  assert.equal(identityRunnerStats().scheduled, 0, JSON.stringify(identityRunnerStats()));
  assert.equal(identityRunnerStats().rpcCalls, 0, JSON.stringify(identityRunnerStats()));
});
