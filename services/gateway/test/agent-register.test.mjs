/**
 * P0 agent register + A2A agent-card.
 *
 * Unit: register issues agent_id; demo/unmetered does not ledger; duplicate
 * payment.ref rejected; HMAC fail rejected; agent-card 200; MCP has no
 * human payer-key path.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'false';
process.env.TASK_STORE_PERSIST = 'false';

const { createApp } = await import('../src/server.js');
const { buildReceipt, canonicalSignedPayload, mergeReceiptView, verifyReceiptHmac } = await import('../src/receipt.js');
const { AgentRegistry, registerAgent, canonicalRegisterRecoverMessage, canonicalRegisterPayMessage } = await import('../src/agent-registry.js');
const { Wallet, getAddress, Interface } = await import('ethers');
const { UsageSettledLedger, receiptQualifiesForLedger } = await import('../src/usage-settled.js');
const { buildAgentCard } = await import('../src/agent-card.js');
const { inspectWalletShape, bindAgentWallet } = await import('../src/agent-wallet.js');

const VERIFY_KEY = 'unit-test-hmac';
const WALLET = '0x1111111111111111111111111111111111111111';

function sign(receipt, secret = VERIFY_KEY) {
  const value = crypto.createHmac('sha256', secret).update(canonicalSignedPayload(receipt)).digest('hex');
  receipt.hmac_attestation = { alg: 'HMAC-SHA256', payload_version: 5, value: `sha256=${value}`, role: 'attestor' };
  return receipt;
}

function collectedReceipt(over = {}) {
  const payer = over.payer || WALLET;
  const { payer: _payer, ...rest } = over;
  return sign({
    schema: 'xfuel.receipt.v4',
    task_id: rest.task_id || 'task-paid-1',
    status: 'completed',
    proof_outcome: 'valid',
    proof: { tier: 'signed' },
    payment: {
      rail: 'usdc',
      ref: rest.ref || 'base:0xabc123',
      collected: true,
      net_amount: '9950',
      fee_amount: '50',
      gross_amount: '2000',
      payer,
    },
    caller_binding: { payer_wallet: payer },
    route: { model: 'xfuel/auto', provider: 'mock' },
    output: { hash: '0x' + 'ab'.repeat(32) },
    verify_url: 'https://api.xfuel.app/receipt/task-paid-1',
    ...rest,
  });
}

function demoReceipt() {
  return sign({
    schema: 'xfuel.receipt.v4',
    task_id: 'task-demo-1',
    status: 'completed',
    proof_outcome: 'valid',
    proof: { tier: 'signed' },
    payment: { rail: 'unmetered', ref: null, collected: false, gross_amount: '0' },
    route: { model: 'xfuel/auto', provider: 'mock' },
    output: { hash: '0x' + 'cd'.repeat(32) },
  });
}

function deps(receipts, extra = {}) {
  const store = new Map(Object.entries(receipts));
  return {
    registry: new AgentRegistry(),
    ledger: new UsageSettledLedger(),
    loadReceipt: async (id) => store.get(id) || null,
    verify: (r) => verifyReceiptHmac(r, VERIFY_KEY, { sigField: 'hmac_attestation' }),
    bindWallet: async (w) => ({ ok: true, address: w, kind: 'aawp', official: true }),
    proveSmartControl: async ({ bound, payer }) => (
      getAddress(bound.address) === getAddress(payer)
        ? { ok: true }
        : { ok: false, status: 403, error: 'payer_mismatch', message: 'agentWallet must be the receipt on-chain payer' }
    ),
    postA2A: async (fields) => ({ message_id: 'a2a-test', status: 'accepted', ...fields }),
    ...extra,
  };
}

test('register issues an integer agent_id', async () => {
  const receipt = collectedReceipt();
  const result = await registerAgent(
    { agentWallet: WALLET, task_id: receipt.task_id },
    deps({ [receipt.task_id]: receipt }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(typeof result.body.agent_id, 'number');
  assert.equal(Number.isInteger(result.body.agent_id), true);
  assert.ok(result.body.agent_id >= 1);
  assert.equal(result.body.agentWallet, WALLET);
  assert.equal(typeof result.body.validate_score, 'number');
  assert.equal(result.body.a2a.status, 'accepted');
  assert.equal(result.body.usage_settled.collected, true);
  assert.equal(result.body.usage_settled.agent_id, result.body.agent_id);
  assert.equal(typeof result.body.session, 'string');
  assert.ok(result.body.session.length >= 32);
});

function slimCollectedTask(over = {}) {
  const taskId = over.taskId || 'task-slim-paid';
  const paymentRef = over.paymentRef || 'base:0x' + 'ab'.repeat(32);
  return {
    taskId,
    status: 'completed',
    createdAt: '2026-07-11T00:00:00.000Z',
    updatedAt: '2026-07-11T00:00:05.000Z',
    intent: {
      type: 'inference_request',
      model: 'llama-3-70b',
      chainId: 'base',
      amount: '1000000',
      paymentRail: 'usdc',
      paymentRef,
      proofSystem: 'sp1',
    },
    feeAmount: '5000',
    netAmount: '995000',
    feeBps: 50,
    result: { provider: 'theta-edgecloud', outputHash: '0x' + 'ab'.repeat(32) },
    meta: { chain: 'base', provider: 'theta-edgecloud' },
    ...over,
  };
}

test('mergeReceiptView hydrates slim buildReceipt for ledger qualification', async () => {
  const slim = await buildReceipt(slimCollectedTask(), {
    baseUrl: 'https://api.xfuel.app',
    signingSecret: VERIFY_KEY,
    persistSignature: true,
  });
  assert.equal(!slim.payment, true, 'slim envelope omits top-level payment');
  assert.equal(slim.payment_meta?.collected, true);

  const hydrated = mergeReceiptView(slim);
  assert.equal(hydrated.payment.collected, true);
  assert.equal(hydrated.payment.ref, 'base:0x' + 'ab'.repeat(32));
  assert.equal(receiptQualifiesForLedger(hydrated).ok, true);

  const hmac = verifyReceiptHmac(hydrated, VERIFY_KEY, { sigField: 'hmac_attestation' });
  assert.equal(hmac.checked, true);
  assert.equal(hmac.valid, true, 'HMAC verify works on merged view');
});

test('register accepts loadReceipt-shaped slim envelope after mergeReceiptView', async () => {
  const task = slimCollectedTask({
    taskId: 'task-slim-register',
    meta: { chain: 'base', provider: 'theta-edgecloud', payerWallet: WALLET },
  });
  const slim = await buildReceipt(task, {
    baseUrl: 'https://api.xfuel.app',
    signingSecret: VERIFY_KEY,
    persistSignature: true,
  });
  const hydrated = mergeReceiptView(slim);
  const d = deps({ [task.taskId]: hydrated });
  const result = await registerAgent(
    { agentWallet: WALLET, task_id: task.taskId },
    d,
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(d.ledger.entries.length, 1);
});

test('demo/unmetered receipt does not ledger-credit and does not register', async () => {
  const receipt = demoReceipt();
  const d = deps({ [receipt.task_id]: receipt });
  const result = await registerAgent(
    { agentWallet: WALLET, task_id: receipt.task_id },
    d,
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.error, 'not_qualifying');
  assert.equal(d.ledger.entries.length, 0);
  assert.equal(d.registry.byId.size, 0);
  assert.equal(receiptQualifiesForLedger(receipt).ok, false);
});

test('collected:false USDC receipt does not ledger-credit', async () => {
  const receipt = collectedReceipt();
  receipt.payment.collected = false;
  sign(receipt);
  const d = deps({ [receipt.task_id]: receipt });
  const result = await registerAgent(
    { agentWallet: WALLET, task_id: receipt.task_id },
    d,
  );
  assert.equal(result.ok, false);
  assert.equal(d.ledger.entries.length, 0);
});

test('duplicate payment.ref is rejected', async () => {
  const a = collectedReceipt({ task_id: 'task-a', ref: 'base:0xsame' });
  const b = collectedReceipt({ task_id: 'task-b', ref: 'base:0xsame' });
  const d = deps({ 'task-a': a, 'task-b': b });
  const first = await registerAgent({ agentWallet: WALLET, task_id: 'task-a' }, d);
  assert.equal(first.ok, true);
  const second = await registerAgent({
    agentWallet: '0x2222222222222222222222222222222222222222',
    task_id: 'task-b',
  }, d);
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
  assert.equal(second.error, 'duplicate_ref');
  assert.equal(d.ledger.entries.length, 1);
});

test('HMAC fail is rejected', async () => {
  const receipt = collectedReceipt();
  receipt.hmac_attestation.value = 'sha256=' + '00'.repeat(32);
  const d = deps({ [receipt.task_id]: receipt });
  const result = await registerAgent(
    { agentWallet: WALLET, task_id: receipt.task_id },
    d,
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.error, 'hmac_invalid');
  assert.equal(d.ledger.entries.length, 0);
  assert.equal(d.registry.byId.size, 0);
});

test('inspectWalletShape rejects a pasteable secret and API key', () => {
  assert.equal(inspectWalletShape('0x' + 'ab'.repeat(32)).ok, false);
  assert.equal(inspectWalletShape('xfuel-demo').ok, false);
  assert.equal(inspectWalletShape(WALLET, { apiKey: WALLET }).ok, false);
  assert.equal(inspectWalletShape(WALLET).ok, true);
});

test('bindAgentWallet accepts a detectable EOA and still accepts smart accounts', async () => {
  const eoa = await bindAgentWallet(WALLET, {
    inspect: async () => ({ kind: 'eoa', official: false, eoa: true, code: '0x' }),
  });
  assert.equal(eoa.ok, true);
  assert.equal(eoa.kind, 'eoa');
  assert.equal(eoa.address, WALLET);

  const smart = await bindAgentWallet(WALLET, {
    inspect: async () => ({ kind: 'smart_account', official: false, eoa: false, code: '0x60016000' }),
  });
  assert.equal(smart.ok, true);
  assert.equal(smart.kind, 'smart_account');

  const official = await bindAgentWallet(WALLET, {
    inspect: async () => ({ kind: 'aawp', official: true, eoa: false, code: '0x60016000' }),
  });
  assert.equal(official.ok, true);
  assert.equal(official.kind, 'aawp');
  assert.equal(official.official, true);
});

test('plain EOA register requires a wallet signature; smart accounts do not', async () => {
  const signer = Wallet.createRandom();
  const receipt = collectedReceipt({ task_id: 'task-eoa-1', ref: 'base:0xeoa1', payer: signer.address });
  const eoaBind = async (w) => await bindAgentWallet(w, {
    inspect: async () => ({ kind: 'eoa', official: false, eoa: true, code: '0x' }),
  });
  const bare = deps({ [receipt.task_id]: receipt }, { bindWallet: eoaBind });
  const missing = await registerAgent(
    { agentWallet: signer.address, task_id: receipt.task_id },
    bare,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 401);
  assert.equal(missing.error, 'wallet_signature_required');
  assert.equal(bare.registry.byId.size, 0);
  assert.equal(bare.ledger.entries.length, 0);

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signer.signMessage(
    canonicalRegisterRecoverMessage(receipt.task_id, signer.address, timestamp),
  );
  const signed = await registerAgent({
    agentWallet: signer.address,
    task_id: receipt.task_id,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, bare);
  assert.equal(signed.ok, true);
  assert.equal(signed.body.wallet_kind, 'eoa');
  assert.equal(signed.body.agentWallet, signer.address);
  assert.equal(typeof signed.body.session, 'string');

  const again = await registerAgent({
    agentWallet: signer.address,
    task_id: receipt.task_id,
    session: signed.body.session,
  }, bare);
  assert.equal(again.ok, true);
  assert.equal(again.body.session, signed.body.session);

  const smartReceipt = collectedReceipt({ task_id: 'task-smart-1', ref: 'base:0xsmart1' });
  const smart = deps({ [smartReceipt.task_id]: smartReceipt }, {
    bindWallet: async (w) => await bindAgentWallet(w, {
      inspect: async () => ({ kind: 'smart_account', official: false, eoa: false, code: '0x60016000' }),
    }),
  });
  const smartReg = await registerAgent(
    { agentWallet: WALLET, task_id: smartReceipt.task_id },
    smart,
  );
  assert.equal(smartReg.ok, true);
  assert.equal(smartReg.body.wallet_kind, 'smart_account');
  assert.equal(typeof smartReg.body.session, 'string');
});

test('register claims an already-ledgered settle without re-append', async () => {
  const receipt = collectedReceipt({ task_id: 'task-pre', ref: 'base:0xpre' });
  const d = deps({ [receipt.task_id]: receipt });
  const pre = d.registry.allocate({ taskId: receipt.task_id, paymentRef: receipt.payment.ref });
  const appended = await d.ledger.append(receipt, { agentId: pre.agent_id });
  assert.equal(appended.ok, true);
  assert.equal(d.ledger.entries.length, 1);

  const result = await registerAgent(
    { agentWallet: WALLET, task_id: receipt.task_id },
    d,
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.body.agent_id, pre.agent_id);
  assert.equal(result.body.session, pre.session);
  assert.equal(d.ledger.entries.length, 1, 'register must not double-append');
  assert.equal(result.body.usage_settled.amount, '2000');
});

test('buildAgentCard is A2A v1.0', () => {
  const card = buildAgentCard('https://api.xfuel.app');
  assert.equal(card.name, 'Chit402', 'agent-card name is Chit402 (public/searchable name)');
  assert.equal(card.provider.organization, 'Chit402', 'provider organization is Chit402');
  assert.ok(!card.iconUrl.includes('xfuel-icon'), 'iconUrl does not contain legacy xfuel-icon');
  assert.ok(card.iconUrl.includes('chit402-icon'), 'iconUrl uses chit402-icon');
  assert.match(card.description, /treasury desk/i);
  assert.match(card.description, /who paid which call/i);
  assert.match(card.description, /fail-closed/);
  assert.doesNotMatch(card.description, /crypto control plane/i);
  assert.doesNotMatch(card.description, /Not a smart router/);
  assert.doesNotMatch(card.description, /Not a model shop/);
  assert.equal(card.version, '1.0.0');
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'HTTP+JSON');
  assert.ok(card.skills.length >= 1);
  assert.ok(card.skills.every((s) => Array.isArray(s.tags) && s.tags.length));
  assert.ok(card.skills.some((s) => s.id === 'register-agent'));
  assert.ok(card.skills.some((s) => s.id === 'agent-book'));
  assert.ok(card.skills.some((s) => s.id === 'foreign-ingest'));
  const ingestSkill = card.skills.find((s) => s.id === 'foreign-ingest');
  assert.match(ingestSkill.description, /spent elsewhere, stamp here/i);
  assert.doesNotMatch(ingestSkill.description, /possession book/i);
  assert.ok(ingestSkill.tags.includes('possession'));
  assert.doesNotMatch(JSON.stringify(card), /free path/i);
});

test('a stranger cannot register onto someone else\'s receipt', async () => {
  const victim = Wallet.createRandom();
  const attacker = Wallet.createRandom();
  const receipt = collectedReceipt({ task_id: 'task-takeover', ref: 'base:0xtakeover', payer: victim.address });
  const eoaBind = async (w) => await bindAgentWallet(w, {
    inspect: async () => ({ kind: 'eoa', official: false, eoa: true, code: '0x' }),
  });
  const d = deps({ [receipt.task_id]: receipt }, { bindWallet: eoaBind, proveSmartControl: null });
  const timestamp = Math.floor(Date.now() / 1000);
  const attackerSig = await attacker.signMessage(
    canonicalRegisterRecoverMessage(receipt.task_id, attacker.address, timestamp),
  );
  const stolen = await registerAgent({
    agentWallet: attacker.address,
    task_id: receipt.task_id,
    wallet_signature: attackerSig,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(stolen.ok, false);
  assert.equal(stolen.status, 403);
  assert.equal(stolen.error, 'payer_mismatch');
  assert.equal(d.registry.byId.size, 0);
  assert.equal(d.ledger.entries.length, 0);

  const unsigned = await registerAgent({ agentWallet: victim.address, task_id: receipt.task_id }, d);
  assert.equal(unsigned.error, 'wallet_signature_required');
  assert.equal(d.registry.byId.size, 0);

  const victimSig = await victim.signMessage(
    canonicalRegisterRecoverMessage(receipt.task_id, victim.address, timestamp),
  );
  const ok = await registerAgent({
    agentWallet: victim.address,
    task_id: receipt.task_id,
    wallet_signature: victimSig,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(ok.ok, true);
  assert.equal(ok.body.agentWallet, victim.address);
  assert.equal(d.ledger.entries[0].payer, victim.address);
});

test('smart-account register requires ERC-1271 from the payer contract', async () => {
  const payer = Wallet.createRandom().address;
  const receipt = collectedReceipt({ task_id: 'task-1271', ref: 'base:0x1271', payer });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `0x${'ab'.repeat(65)}`;
  const iface = new Interface(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
  let magic = '0xffffffff';
  const provider = {
    async call() {
      return iface.encodeFunctionResult('isValidSignature', [magic]);
    },
  };
  const d = deps({ [receipt.task_id]: receipt }, {
    bindWallet: async (w) => ({ ok: true, address: getAddress(w), kind: 'smart_account', official: false }),
    proveSmartControl: null,
    provider,
  });
  const rejected = await registerAgent({
    agentWallet: payer,
    task_id: receipt.task_id,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'wallet_signature_invalid');
  assert.equal(d.registry.byId.size, 0);

  magic = '0x1626ba7e';
  const ok = await registerAgent({
    agentWallet: payer,
    task_id: receipt.task_id,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(ok.ok, true);
  assert.equal(ok.body.wallet_kind, 'smart_account');
});

test('paid register is a $0.002 stamp from the signing wallet', async () => {
  const signer = Wallet.createRandom();
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signer.signMessage(canonicalRegisterPayMessage(signer.address, timestamp));
  const eoaBind = async (w) => await bindAgentWallet(w, {
    inspect: async () => ({ kind: 'eoa', official: false, eoa: true, code: '0x' }),
  });
  let calls = 0;
  const stored = [];
  const d = deps({}, {
    bindWallet: eoaBind,
    proveSmartControl: null,
    persistTask: (task) => stored.push(task),
    ensureRegisterStamp: async () => {
      calls += 1;
      return {
        ok: true,
        waived: false,
        settlement: { paymentRef: 'base:0xregstamp', amount: '2000', payerWallet: signer.address },
      };
    },
  });
  const unsigned = await registerAgent({ agentWallet: signer.address }, d);
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.error, 'wallet_signature_required');
  assert.equal(calls, 0);
  assert.equal(d.ledger.entries.length, 0);

  const waived = await registerAgent({
    agentWallet: signer.address,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, {
    ...d,
    ensureRegisterStamp: async () => ({ ok: true, waived: true }),
  });
  assert.equal(waived.status, 402);
  assert.equal(waived.error, 'stamp_payment_required');
  assert.equal(d.registry.byId.size, 0);

  const otherPayer = Wallet.createRandom().address;
  const mismatchDeps = deps({}, {
    bindWallet: eoaBind,
    proveSmartControl: null,
    ensureRegisterStamp: async () => ({
      ok: true,
      waived: false,
      settlement: { paymentRef: 'base:0xnotme', amount: '2000', payerWallet: otherPayer },
    }),
  });
  const mismatch = await registerAgent({
    agentWallet: signer.address,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, mismatchDeps);
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.error, 'payer_mismatch');
  assert.match(mismatch.pending_id, /^[0-9a-f]{32}$/);
  assert.match(mismatch.message, /Do not pay again/);
  assert.equal(mismatch.body, undefined);
  assert.equal(d.ledger.entries.length, 0);
  assert.equal(mismatchDeps.ledger.entries.length, 1);
  const owed = mismatchDeps.ledger.entries[0];
  assert.equal(owed.evidence, 'refund_owed');
  assert.equal(owed.collected, false);
  assert.equal(owed.refund_status, 'owed');
  assert.equal(owed.payment_ref, 'base:0xnotme');
  assert.equal(owed.payer, otherPayer);
  assert.equal(mismatchDeps.registry.get(owed.agent_id).agentWallet, null);

  const challenge = await registerAgent({
    agentWallet: signer.address,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, {
    ...d,
    ensureRegisterStamp: async () => ({
      ok: false,
      status: 402,
      error: 'stamp_payment_required',
      message: 'Register stamp is $0.002 USDC (2000 atomic), paid by this wallet',
      challenge: { accepts: [] },
    }),
  });
  assert.equal(challenge.status, 402);
  assert.ok(challenge.challenge);

  const result = await registerAgent({
    agentWallet: signer.address,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(result.ok, true);
  assert.equal(result.body.agentWallet, signer.address);
  assert.equal(result.body.usage_settled.evidence, 'collected');
  assert.equal(result.body.usage_settled.amount, '2000');
  assert.equal(calls, 1);
  assert.equal(d.ledger.entries.length, 1);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].taskId, result.body.task_id);
  assert.equal(stored[0].intent.paymentRef, 'base:0xregstamp');
  assert.equal(stored[0].intent.amount, '2000');
  assert.equal(stored[0].meta.payerWallet, signer.address);
  const built = mergeReceiptView(await buildReceipt(stored[0], { baseUrl: 'https://api.chit402.com' }));
  assert.equal(built.task_id, result.body.task_id);
  assert.equal(built.payment.collected, true);
  assert.equal(built.payment.ref, 'base:0xregstamp');
  assert.equal(built.payment.gross_amount, '2000');
  assert.match(built.verify_url, /\/receipt\//);
});

test('a rejected bind does not write a replay onto another agent row', async () => {
  const victim = Wallet.createRandom();
  const attacker = Wallet.createRandom();
  const receipt = collectedReceipt({
    task_id: 'task-replay-victim',
    ref: 'base:0xreplayvictim',
    payer: victim.address,
  });
  const eoaBind = async (w) => await bindAgentWallet(w, {
    inspect: async () => ({ kind: 'eoa', official: false, eoa: true, code: '0x' }),
  });
  const d = deps({ [receipt.task_id]: receipt }, { bindWallet: eoaBind, proveSmartControl: null });
  const identity = d.registry.allocate({ taskId: receipt.task_id, paymentRef: receipt.payment.ref });
  const appended = await d.ledger.append(receipt, { payer: victim.address, agentId: identity.agent_id });
  assert.equal(appended.ok, true);
  const timestamp = Math.floor(Date.now() / 1000);
  const attackerSig = await attacker.signMessage(
    canonicalRegisterRecoverMessage(receipt.task_id, attacker.address, timestamp),
  );
  const stolen = await registerAgent({
    agentWallet: attacker.address,
    task_id: receipt.task_id,
    wallet_signature: attackerSig,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(stolen.ok, false);
  assert.equal(stolen.status, 403);
  assert.equal(stolen.error, 'payer_mismatch');
  const row = d.ledger.findByTask(receipt.task_id);
  assert.equal(row.replay_events, undefined);
  assert.equal(d.registry.get(identity.agent_id).agentWallet, null);
});

let server;
let base;

before(async () => {
  const app = await createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      const { port } = server.address();
      base = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

after(async () => {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('GET /.well-known/agent-card.json returns A2A v1.0 card (200)', async () => {
  const res = await fetch(`${base}/.well-known/agent-card.json`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/(a2a\+)?json/);
  const card = await res.json();
  assert.equal(card.name, 'Chit402', 'agent-card name is Chit402');
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.ok(Array.isArray(card.skills));
  assert.ok(card.skills.some((s) => s.id === 'register-agent'));
  assert.ok(card.skills.some((s) => s.id === 'agent-book'));
  assert.ok(card.skills.some((s) => s.id === 'foreign-ingest'));
});

test('POST /v1/agents/register without task_id / wallet is 400', async () => {
  const res = await fetch(`${base}/v1/agents/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, 'validation_error');
});

test('GET /llms.txt and /openapi.json mention register honestly', async () => {
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  assert.match(llms, /# Chit402/);
  assert.match(llms, /treasury desk for agent spend/i);
  assert.match(llms, /Who paid which call/i);
  assert.match(llms, /the book/i);
  assert.doesNotMatch(llms, /possession book/i);
  assert.match(llms, /hub, model/);
  assert.match(llms, /\/v1\/agents\/register/);
  assert.match(llms, /fail-closed/);
  assert.match(llms, /\/v1\/agents\/:agent_id\/book/);
  assert.match(llms, /possession-gated/);
  assert.match(llms, /x402list\.txt/);
  assert.match(llms, /agent-card\.json/);
  assert.doesNotMatch(llms, /unmetered/i);
  assert.doesNotMatch(llms, /XFUEL_PAYER_PRIVATE_KEY/);
  assert.doesNotMatch(llms, /Swap one baseURL/);
  assert.doesNotMatch(llms, /crypto control plane/i);
  assert.doesNotMatch(llms, /Not a smart router/);
  assert.doesNotMatch(llms, /Not a model shop/);

  const spec = await (await fetch(`${base}/openapi.json`)).json();
  assert.doesNotMatch(spec.info.description, /Not a smart router/);
  assert.doesNotMatch(spec.info.description, /Not a model shop/);
  assert.ok(spec.paths['/v1/agents/register']);
  assert.ok(spec.paths['/v1/agents/{agent_id}/book']);
  assert.match(spec.paths['/v1/agents/{agent_id}/book'].post.description, /possession-gated/i);
  assert.equal(spec.paths['/v1/agents/{agent_id}/book'].post['x-payment-info'], undefined);
  assert.equal(spec.paths['/v1/chat/completions'].post['x-payment-info'].price.amount, '0.002');
});

test('packages/mcp has no XFUEL_PAYER_PRIVATE_KEY', () => {
  const mcpRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/mcp');
  const hits = [];

  function walk(dir) {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === 'package-lock.json') continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(ts|js|md|json|example)$/.test(name) || name === '.env.example') {
        const text = readFileSync(p, 'utf8');
        if (text.includes('XFUEL_PAYER_PRIVATE_KEY')) hits.push(p);
      }
    }
  }

  walk(mcpRoot);
  assert.deepEqual(hits, [], `human payer-key path still present:\n${hits.join('\n')}`);
});

test('re-register of a bound task_id does not return the existing session', async () => {
  const receipt = collectedReceipt({ task_id: 'task-rereg', ref: 'base:0xrereg' });
  const d = deps({ [receipt.task_id]: receipt });
  const first = await registerAgent({ agentWallet: WALLET, task_id: receipt.task_id }, d);
  assert.equal(first.ok, true);
  const secret = first.body.session;
  assert.equal(typeof secret, 'string');

  const second = await registerAgent({ agentWallet: WALLET, task_id: receipt.task_id }, d);
  assert.equal(second.ok, true);
  assert.equal(second.body.idempotent_replay, true);
  assert.equal(second.body.agent_id, first.body.agent_id);
  assert.equal(second.body.session, null);
  assert.equal(second.body.session_withheld, true);
  assert.equal(JSON.stringify(second.body).includes(secret), false);
  assert.equal(d.ledger.entries.length, 1);
});

test('re-register returns the session when the caller already holds it', async () => {
  const receipt = collectedReceipt({ task_id: 'task-rereg-key', ref: 'base:0xreregkey' });
  const d = deps({ [receipt.task_id]: receipt });
  const first = await registerAgent({ agentWallet: WALLET, task_id: receipt.task_id }, d);
  const second = await registerAgent({
    agentWallet: WALLET,
    task_id: receipt.task_id,
    session: first.body.session,
  }, d);
  assert.equal(second.ok, true);
  assert.equal(second.body.session, first.body.session);
  assert.equal(second.body.session_withheld, undefined);
});

test('re-register returns the session for a fresh wallet signature', async () => {
  const signer = Wallet.createRandom();
  const receipt = collectedReceipt({ task_id: 'task-rereg-sig', ref: 'base:0xreregsig', payer: signer.address });
  const d = deps({ [receipt.task_id]: receipt });
  const first = await registerAgent({ agentWallet: signer.address, task_id: receipt.task_id }, d);
  assert.equal(first.ok, true);

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signer.signMessage(
    canonicalRegisterRecoverMessage(receipt.task_id, signer.address, timestamp),
  );
  const second = await registerAgent({
    agentWallet: signer.address,
    task_id: receipt.task_id,
    wallet_signature: signature,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(second.ok, true);
  assert.equal(second.body.session, first.body.session);

  const wrong = Wallet.createRandom();
  const badSig = await wrong.signMessage(
    canonicalRegisterRecoverMessage(receipt.task_id, signer.address, timestamp),
  );
  const rejected = await registerAgent({
    agentWallet: signer.address,
    task_id: receipt.task_id,
    wallet_signature: badSig,
    signature_timestamp: timestamp,
  }, d);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.error, 'wallet_signature_invalid');
  assert.equal(rejected.body, undefined);
});

test('re-register with a wrong session does not return the real one', async () => {
  const receipt = collectedReceipt({ task_id: 'task-rereg-bad', ref: 'base:0xreregbad' });
  const d = deps({ [receipt.task_id]: receipt });
  const first = await registerAgent({ agentWallet: WALLET, task_id: receipt.task_id }, d);
  const rejected = await registerAgent({
    agentWallet: WALLET,
    task_id: receipt.task_id,
    session: '0'.repeat(first.body.session.length),
  }, d);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.error, 'session_mismatch');
  assert.equal(JSON.stringify(rejected).includes(first.body.session), false);
});
