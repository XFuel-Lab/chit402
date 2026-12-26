/**
 * Strict assertions for buyer-acceptance branches that mutation can flip
 * without changing a coarser exit code.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';

await import('./dist-built.mjs');

const engine = await import('../dist/buyer-acceptance.js');
const chain = await import('../dist/buyer-acceptance-chain.js');
const { setOffline } = await import('../dist/offline.js');
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const TX = `0x${'ab'.repeat(32)}`;
const TX2 = `0x${'ba'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const AUTH_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const other = new Wallet(`0x${'88'.repeat(32)}`);
const issuer = syntheticIssuerKey('buyer-acceptance branch kills');

function signIssuer(payload) {
  const header = { alg: 'ES256', typ: 'chit402-buyer-acceptance+jwt', kid: issuer.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function trust() {
  return {
    history: {
      entries: [{
        kid: issuer.kid,
        jwk: issuer.publicJwk,
        alg: 'ES256',
        not_before: '2020-01-01T00:00:00Z',
        not_after: null,
        status: 'active',
        revoked_at: null,
      }],
    },
    trustedKids: [issuer.kid],
  };
}

function paymentRef(tx = TX, log = 3) {
  return { chain_id: 8453, tx_hash: tx, log_index: log };
}

function seal(row) {
  const next = { ...row };
  delete next.signed_digest;
  next.signed_digest = engine.signedDigestOf(next);
  if (!next.received_at) next.received_at = '2026-12-25T00:00:00.000Z';
  next.row_digest = engine.signedDigestOf(next);
  next.issuer_jws = signIssuer({
    schema: next.schema,
    agent_id: next.agent_id,
    row_digest: next.row_digest,
    received_at: next.received_at,
    attests: 'issuer_receive_time',
  });
  return next;
}

function restamp(row, receivedAt) {
  const next = { ...row, received_at: receivedAt };
  delete next.row_digest;
  delete next.issuer_jws;
  return seal(next);
}

async function acceptanceRow(patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: patch.payment_ref || paymentRef(),
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: 1_700_000_010,
    row_nonce: patch.row_nonce || '11'.repeat(32),
  };
  const typed = engine.acceptanceTypedMessage(fields);
  const buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return seal({
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: buyer.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: PAYEE,
    window_s: 0,
  });
}

async function disputeRow(pointsTo, patch = {}) {
  const wallet = patch.wallet || buyer;
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: patch.payment_ref || paymentRef(),
    points_to: pointsTo,
    reason: 'wrong_model',
    row_nonce: patch.row_nonce || '12'.repeat(32),
  };
  const typed = engine.disputeTypedMessage(fields);
  const buyer_sig = await wallet.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, typed);
  return seal({
    schema: engine.DISPUTE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    points_to: fields.points_to,
    reason: fields.reason,
    row_nonce: fields.row_nonce,
    signer: wallet.address.toLowerCase(),
    buyer_sig,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: wallet.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
  });
}

async function resolutionRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    resolution: patch.resolution || 'rejected',
    evidence_digest: '44'.repeat(32),
    row_nonce: patch.row_nonce || '13'.repeat(32),
    received_at: patch.received_at,
  });
}

function reversalRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    points_to: pointsTo,
    kind: 'reversal',
    amount: patch.amount || '500',
    tx_hash: patch.tx_hash || `0x${'cd'.repeat(32)}`,
    log_index: patch.log_index ?? 1,
    block_number: patch.block_number ?? 110,
    continues_from: patch.continues_from,
    row_nonce: patch.row_nonce || '14'.repeat(32),
  });
}

async function verify(rows, extra = {}) {
  return engine.evaluateBuyerAcceptance({ rows, offline: true, ...trust(), ...extra });
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-kills-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args, envPatch = {}) {
  const env = { ...process.env, ...envPatch };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

function parseCliJson(run) {
  try {
    return JSON.parse(run.stdout);
  } catch (err) {
    assert.fail(`CLI stdout was not one JSON document: ${run.stdout}\n${err instanceof Error ? err.message : err}`);
  }
}

function pad(addr) {
  return `0x${String(addr).replace(/^0x/, '').padStart(64, '0')}`;
}

function startRpc(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = handler(body.method, body.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('missing original amount leaves remaining owed at zero', () => {
  const got = engine.evaluateAcceptanceState([], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
  });
  assert.equal(got.remaining_owed, '0');
  assert.equal(got.verified_reversal_sum, '0');
  assert.equal(got.state, 'unaccepted');
  assert.equal(got.accepted, false);
});

test('a payment key needs both the transaction hash and the log index', () => {
  const row = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: 'bb'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX },
    row_digest: 'd1'.repeat(32),
  };
  const got = engine.evaluateAcceptanceState([row], {
    payment_ref: paymentRef(),
  });
  assert.equal(got.dispute_count ?? got.state, got.state);
  assert.equal(got.state, 'unaccepted');
  assert.equal(got.accepted, false);
});

test('later resolution time wins and equal times break ties by digest', () => {
  const dispute = 'd2'.repeat(32);
  const earlyUpheld = {
    schema: engine.RESOLUTION_SCHEMA,
    points_to: dispute,
    resolution: 'upheld',
    received_at: '2026-12-25T00:00:00.000Z',
    row_digest: 'aa'.repeat(32),
  };
  const lateRejected = {
    schema: engine.RESOLUTION_SCHEMA,
    points_to: dispute,
    resolution: 'rejected',
    received_at: '2026-12-25T00:00:01.000Z',
    row_digest: 'bb'.repeat(32),
  };
  const disputeRowStub = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    row_digest: dispute,
  };
  const forward = engine.evaluateAcceptanceState([disputeRowStub, earlyUpheld, lateRejected], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
  });
  const reverse = engine.evaluateAcceptanceState([disputeRowStub, lateRejected, earlyUpheld], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
  });
  assert.equal(forward.state, 'unaccepted');
  assert.equal(reverse.state, 'unaccepted');
  assert.equal(forward.accepted, false);

  const tieLow = { ...earlyUpheld, received_at: '2026-12-25T00:00:02.000Z', resolution: 'upheld', row_digest: '11'.repeat(32) };
  const tieHigh = { ...lateRejected, received_at: '2026-12-25T00:00:02.000Z', resolution: 'rejected', row_digest: 'ff'.repeat(32) };
  const tied = engine.evaluateAcceptanceState([disputeRowStub, tieHigh, tieLow], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
  });
  const tiedReverse = engine.evaluateAcceptanceState([disputeRowStub, tieLow, tieHigh], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
  });
  assert.equal(tied.state, 'unaccepted');
  assert.equal(tied.disputed, false);
  assert.equal(tiedReverse.state, 'unaccepted');
  assert.equal(tiedReverse.disputed, false);
});

test('a rejected resolution closes the dispute it points at', async () => {
  const accepted = await acceptanceRow();
  const dispute = await disputeRow(accepted.row_digest);
  const rejected = await resolutionRow(dispute.row_digest, { resolution: 'rejected' });
  const got = await verify([accepted, dispute, rejected]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].state, 'accepted');
  assert.equal(got.evaluations[0].accepted, true);

  const state = engine.evaluateAcceptanceState([accepted, dispute, rejected], {
    receipt_ref: accepted.receipt_ref,
  });
  assert.equal(state.state, 'accepted');
  assert.equal(state.accepted, true);
});

test('dispute before acceptance still binds the acceptance payment', async () => {
  const accepted = await acceptanceRow();
  const wrongPay = await disputeRow('aa'.repeat(32), {
    payment_ref: paymentRef(TX2, 3),
    row_nonce: '72'.repeat(32),
  });
  const got = await verify([wrongPay, accepted]);
  assert.equal(got.exit_code, 1);
  assert.equal(got.result, 'invalid');
  assert.equal(got.reason, 'payment_ref_mismatch');
});

test('a dispute that points at the acceptance rejects a foreign payer with exit 1', async () => {
  const accepted = await acceptanceRow();
  const foreign = await disputeRow(accepted.row_digest, { wallet: other, row_nonce: '74'.repeat(32) });
  const got = await verify([accepted, foreign]);
  assert.equal(got.exit_code, 1);
  assert.equal(got.result, 'invalid');
  assert.equal(got.reason, 'signer_mismatch');
});

test('an invalid receipt ref is exit 1', async () => {
  const row = await acceptanceRow();
  const got = await verify([row], { receipt_ref: 'not-a-digest' });
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'invalid_receipt_ref');
});

test('library offline true stays offline and keeps the signed-not-checked label', async () => {
  const row = await acceptanceRow();
  const got = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    ...trust(),
    reader: async () => {
      throw new Error('rpc must not run');
    },
  });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.label, engine.ACCEPTANCE_OFFLINE_LABEL);
  assert.equal(got.result, 'verified');
});

test('dispute-only payment does not invent an acceptance amount', async () => {
  const dispute = await disputeRow('aa'.repeat(32));
  const got = await verify([dispute]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].state, 'disputed');
  assert.equal(got.evaluations[0].accepted, false);
  assert.equal(got.remaining_owed, '0');
});

test('continues_from cross-agent is exit 1', async () => {
  const accepted = await acceptanceRow();
  const prior = reversalRow(accepted.row_digest, { agent_id: 8 });
  const crossed = reversalRow(accepted.row_digest, {
    continues_from: prior.row_digest,
    tx_hash: `0x${'ce'.repeat(32)}`,
    log_index: 2,
    block_number: 111,
    row_nonce: '52'.repeat(32),
  });
  const got = await verify([accepted, crossed, prior]);
  assert.equal(got.exit_code, 1);
  assert.equal(got.result, 'invalid');
  assert.equal(got.reason, 'continues_from_cross_agent');
});

test('online payment status 400 stays exit 1', async () => {
  const row = await acceptanceRow();
  const got = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: false,
    ...trust(),
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 } };
      return {
        found: true,
        extracted: {
          authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
          amount: '2000',
          payee: PAYEE,
        },
        code: '0x',
        status: 0,
        receipt: { status: 0, blockHash: BLOCK_HASH },
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
      };
    },
  });
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'payment_reverted');
});

test('authorization pairing requires USDC on both the auth log and the transfer', () => {
  const auth = {
    address: USDC,
    topics: [AUTH_TOPIC, pad(buyer.address), AUTH_NONCE],
    data: '0x',
    logIndex: '0x2',
  };
  const foreignTransfer = {
    address: PAYEE,
    topics: [TRANSFER_TOPIC, pad(buyer.address), pad(PAYEE)],
    data: '0x7d0',
    logIndex: '0x3',
  };
  assert.equal(chain.authorizationFromReceipt({ logs: [auth, foreignTransfer] }, { log_index: 3 }), null);

  const foreignAuth = { ...auth, address: PAYEE };
  const transfer = { ...foreignTransfer, address: USDC };
  assert.equal(chain.authorizationFromReceipt({ logs: [foreignAuth, transfer] }, { log_index: 3 }), null);
});

test('live reader refuses offline mode, a missing URL, and a bad hash', async () => {
  const previous = process.env.BASE_RPC_URL;
  const previousSettlement = process.env.SETTLEMENT_RPC_URL;
  delete process.env.BASE_RPC_URL;
  delete process.env.SETTLEMENT_RPC_URL;
  try {
    const missing = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: '' });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 502);
    assert.equal(missing.reason, 'rpc_unavailable');

    const bad = await chain.readFinalizedPayment({ tx_hash: '0x1234', log_index: 3 }, { rpcUrl: 'http://127.0.0.1:9' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid_payment_ref');
  } finally {
    if (previous == null) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = previous;
    if (previousSettlement == null) delete process.env.SETTLEMENT_RPC_URL;
    else process.env.SETTLEMENT_RPC_URL = previousSettlement;
  }

  setOffline(true);
  try {
    const blocked = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, { rpcUrl: 'http://127.0.0.1:9' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 502);
    assert.equal(blocked.error, 'COULD_NOT_CHECK');
    assert.equal(blocked.reason, 'rpc_unavailable');
  } finally {
    setOffline(false);
  }
});

test('default reader returns the finalized head and rejects a zero settlement amount', async () => {
  const rpc = await startRpc((method, params) => {
    if (method === 'eth_getBlockByNumber' && params?.[0] === 'finalized') {
      return { number: '0x78', hash: FINAL_HASH, timestamp: '0x10' };
    }
    if (method === 'eth_getBlockByNumber') {
      return { number: '0x64', hash: BLOCK_HASH, timestamp: '0x9' };
    }
    if (method === 'eth_getTransactionReceipt') {
      return {
        status: '0x1',
        blockHash: BLOCK_HASH,
        blockNumber: '0x64',
        logs: [{
          address: USDC,
          topics: [TRANSFER_TOPIC, pad(PAYEE), pad(buyer.address)],
          data: '0x0',
          logIndex: '0x1',
        }],
      };
    }
    if (method === 'eth_getCode') return '0x';
    return null;
  });
  try {
    const head = await chain.readFinalizedHead({ rpcUrl: rpc.url });
    assert.equal(head.ok, true, JSON.stringify(head));
    assert.equal(head.finalized_block.number, 120);
    assert.equal(head.finalized_block.hash, FINAL_HASH);

    const settled = await chain.readFinalizedSettlement({
      chain_id: 8453,
      tx_hash: TX,
      log_index: 1,
      block_number: 100,
      block_hash: BLOCK_HASH,
    }, { rpcUrl: rpc.url });
    assert.equal(settled.ok, false);
    assert.equal(settled.error, 'authorization_unreadable');
  } finally {
    await rpc.close();
  }
});

test('combined human lineage output stays one report and JSON stays one document', () => {
  const tape = JSON.parse(readFileSync(fileURLToPath(new URL('./corpus/tapes/public.json', import.meta.url)), 'utf8'));
  const shell = JSON.parse(tape.entries['GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json'].body);
  const lineage = writeTemp('lineage.json', {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: shell.inclusion.leaf_hash,
    exported_at: '2024-06-02T00:00:00Z',
    receipts: [{ receipt_hash: shell.inclusion.leaf_hash, receipt: shell }],
    edges: [],
    opaque_nodes: [],
  });
  const empty = writeTemp('empty.json', []);
  const json = runCli(['--offline', '--json', '--lineage', lineage, '--acceptance-rows', empty]);
  assert.equal(json.status, 0, json.stderr + json.stdout);
  const body = parseCliJson(json);
  assert.equal(body.exit_code, 0);
  assert.equal(body.acceptance.exit_code, 0);
  assert.equal(json.stdout.trim().startsWith('{'), true);
  assert.equal(json.stdout.trim().endsWith('}'), true);

  const human = runCli(['--offline', '--lineage', lineage, '--acceptance-rows', empty]);
  assert.equal(human.status, 0, human.stderr + human.stdout);
  assert.equal(human.stdout.trim().startsWith('{'), false);
  assert.equal(human.stdout.includes('Acceptance: VERIFIED'), true);
});

test('voucher failure outranks a later acceptance could-not-check reason', async () => {
  const accepted = await acceptanceRow();
  const bare = { ...accepted };
  delete bare.payment_block;
  const resealed = seal(bare);
  const rev = reversalRow(resealed.row_digest);
  const rows = writeTemp('rows.json', [resealed, rev]);
  const checked = await verify([resealed, rev]);
  assert.equal(checked.exit_code, 2, JSON.stringify(checked));
  assert.equal(checked.reason, 'paid_block_unknown');
  const badVoucher = writeTemp('voucher.json', '{');
  const run = runCli(['--offline', '--json', '--voucher-evidence', badVoucher, '--acceptance-rows', rows]);
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const body = parseCliJson(run);
  assert.equal(body.exit_code, 1);
  assert.equal(typeof body.reason, 'string');
  assert.equal(body.reason.length > 0, true);
  assert.equal(body.voucher_evidence.exit_code, 1);
  assert.equal(body.acceptance.exit_code, 1);
});

test('receipt could-not-check stays could-not-check when acceptance rows are empty', () => {
  const receiptPath = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const alone = runCli([receiptPath, '--offline', '--json']);
  const aloneBody = parseCliJson(alone);
  assert.equal(alone.status, 2, alone.stderr + alone.stdout);
  assert.equal(aloneBody.exit_code, 2);

  const empty = writeTemp('empty.json', []);
  const combined = runCli([receiptPath, '--offline', '--json', '--acceptance-rows', empty]);
  assert.equal(combined.status, 2, combined.stderr + combined.stdout);
  const body = parseCliJson(combined);
  assert.equal(body.exit_code, 2);
  assert.equal(body.result, aloneBody.result);
  assert.equal(body.reason, aloneBody.reason);
  assert.equal(body.acceptance.exit_code, 0);
  assert.deepEqual(body.checks, aloneBody.checks);
});

test('receipt rows wrapped in an object still require the carried JWS', async () => {
  const holder = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
  const row = await acceptanceRow();
  const wrapped = writeTemp('wrapped.json', { rows: [row] });
  const run = runCli([holder, '--offline', '--json', '--acceptance-rows', wrapped]);
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const body = parseCliJson(run);
  assert.equal(body.acceptance.reason, 'receipt_jws_required');
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(body.acceptance.remaining_owed_mismatch, false);
  assert.equal(body.exit_code, 1);
  assert.equal(body.result, 'invalid');
});

test('missing receipt JWS fails closed even when the receipt itself is only partial', async () => {
  const receiptPath = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  delete receipt.issuer_signature;
  const stripped = writeTemp('stripped.json', receipt);
  const alone = runCli([stripped, '--offline', '--json']);
  const aloneBody = parseCliJson(alone);
  assert.equal(aloneBody.exit_code === 0, false);

  const rows = writeTemp('rows.json', [await acceptanceRow()]);
  const run = runCli([stripped, '--offline', '--json', '--acceptance-rows', rows]);
  const body = parseCliJson(run);
  assert.equal(body.acceptance.reason, 'receipt_jws_required');
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(run.status, 1);
  assert.equal(body.exit_code, 1);
  assert.equal(body.result, 'invalid');
});

test('standalone acceptance JSON is not printed ahead of a voucher report', () => {
  const empty = writeTemp('empty.json', []);
  const voucher = writeTemp('voucher.json', { schema: 'chit402.voucher_evidence.v1', rows: [] });
  const human = runCli(['--offline', '--voucher-evidence', voucher, '--acceptance-rows', empty]);
  assert.equal(human.status, 0, human.stderr + human.stdout);
  assert.equal(human.stdout.trim().startsWith('{'), false);
  assert.match(human.stdout, /Acceptance: VERIFIED/);

  const json = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--acceptance-rows', empty]);
  assert.equal(json.status, 0, json.stderr + json.stdout);
  const body = parseCliJson(json);
  assert.equal(body.exit_code, 0);
  assert.equal(body.voucher_evidence.exit_code, 0);
  assert.equal(body.acceptance.exit_code, 0);
});
