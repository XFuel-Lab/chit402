/**
 * Review regressions for buyer-acceptance verification.
 * Throws become assertions so a crash is not a silent pass.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';

await import('./dist-built.mjs');

function wrapModule(mod) {
  const out = {};
  for (const [key, value] of Object.entries(mod)) {
    if (typeof value !== 'function') {
      out[key] = value;
      continue;
    }
    out[key] = (...args) => {
      try {
        const result = value(...args);
        if (result && typeof result.then === 'function') {
          return result.catch((err) => {
            assert.fail(err instanceof Error ? err.stack || err.message : String(err));
          });
        }
        return result;
      } catch (err) {
        assert.fail(err instanceof Error ? err.stack || err.message : String(err));
      }
    };
  }
  return out;
}

const engine = wrapModule(await import('../dist/buyer-acceptance.js'));
const chain = wrapModule(await import('../dist/buyer-acceptance-chain.js'));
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
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const issuer = syntheticIssuerKey('buyer-acceptance review');
const otherIssuer = syntheticIssuerKey('buyer-acceptance review other');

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
  next.received_at = '2026-12-25T00:00:00.000Z';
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

async function acceptanceRow(patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: patch.payment_ref || paymentRef(),
    received_digest: RECEIVED,
    window_s: patch.window_s ?? 0,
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
    window_s: patch.stored_window_s ?? fields.window_s,
    ...(patch.buyer_window_s != null ? { buyer_window_s: patch.buyer_window_s } : {}),
  });
}

async function disputeRow(pointsTo, patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: patch.payment_ref || paymentRef(),
    points_to: pointsTo,
    reason: 'wrong_model',
    row_nonce: patch.row_nonce || '12'.repeat(32),
  };
  const typed = engine.disputeTypedMessage(fields);
  const buyer_sig = await buyer.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, typed);
  return seal({
    schema: engine.DISPUTE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    points_to: fields.points_to,
    reason: fields.reason,
    row_nonce: fields.row_nonce,
    signer: buyer.address.toLowerCase(),
    buyer_sig,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
  });
}

function reversalRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: 7,
    points_to: pointsTo,
    kind: 'reversal',
    amount: '500',
    tx_hash: `0x${'cd'.repeat(32)}`,
    log_index: 1,
    block_number: patch.block_number === undefined ? 110 : patch.block_number,
    row_nonce: '14'.repeat(32),
  });
}

function livePayment(overrides = {}) {
  return {
    found: true,
    extracted: {
      authorizationKey: {
        chainId: 8453,
        token: USDC,
        authorizer: buyer.address.toLowerCase(),
        nonce: overrides.nonce || AUTH_NONCE,
      },
      amount: overrides.amount || '2000',
      payee: overrides.payee || PAYEE,
      transfer: { token: USDC, from: buyer.address.toLowerCase(), to: overrides.payee || PAYEE, amount: overrides.amount || '2000', log_index: 3 },
    },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
  };
}

function reader(payment = {}) {
  return async (req) => {
    if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 } };
    return livePayment(payment);
  };
}

async function verify(rows, extra = {}) {
  return engine.evaluateBuyerAcceptance({ rows, offline: extra.offline !== false, ...trust(), ...extra });
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-review-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

function parseCliJson(run) {
  try {
    return JSON.parse(run.stdout);
  } catch (err) {
    assert.fail(`CLI stdout was not JSON: ${run.stdout}\n${err instanceof Error ? err.message : err}`);
  }
}

test('numeric block zero stays a readable chain height', async () => {
  const got = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      extracted: {
        authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
        amount: '2000',
        payee: PAYEE,
      },
      code: '0x',
      status: 1,
      receipt: { status: 1, blockHash: BLOCK_HASH },
      payment_block: { number: 0, hash: BLOCK_HASH, timestamp: 1 },
      finalized: { number: 4, hash: FINAL_HASH, timestamp: 2 },
    }),
  });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.payment_block.number, 0);
});

test('signed_digest must match the row content', async () => {
  const row = await acceptanceRow();
  const ok = await verify([row]);
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));

  const forged = { ...row, signed_digest: 'ab'.repeat(32) };
  forged.row_digest = engine.signedDigestOf(forged);
  forged.issuer_jws = signIssuer({
    schema: forged.schema,
    agent_id: forged.agent_id,
    row_digest: forged.row_digest,
    received_at: forged.received_at,
    attests: 'issuer_receive_time',
  });
  const bad = await verify([forged]);
  assert.equal(bad.exit_code, 1);
  assert.equal(bad.reason, 'signed_digest_mismatch');
});

test('a dispute must cite the acceptance payment', async () => {
  const accepted = await acceptanceRow();
  const dispute = await disputeRow(accepted.row_digest, { payment_ref: paymentRef(TX2, 8) });
  const got = await verify([accepted, dispute]);
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'payment_ref_mismatch');
});

test('reversal rows need a usable block number', async () => {
  const accepted = await acceptanceRow();
  const missing = reversalRow(accepted.row_digest, { block_number: null });
  const got = await verify([accepted, missing]);
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'invalid_chain_evidence');
});

test('online payment binding checks amount, payee, and authorization nonce', async () => {
  const row = await acceptanceRow();
  const ok = await verify([row], { offline: false, reader: reader() });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));

  const amount = await verify([row], { offline: false, reader: reader({ amount: '1999' }) });
  assert.equal(amount.exit_code, 1);
  assert.equal(amount.reason, 'amount_mismatch');

  const payee = await verify([row], { offline: false, reader: reader({ payee: `0x${'99'.repeat(20)}` }) });
  assert.equal(payee.exit_code, 1);
  assert.equal(payee.reason, 'payment_ref_mismatch');

  const nonce = await verify([row], { offline: false, reader: reader({ nonce: `0x${'33'.repeat(32)}` }) });
  assert.equal(nonce.exit_code, 1);
  assert.equal(nonce.reason, 'payment_ref_mismatch');
});

test('a JWKS kid label does not replace the key thumbprint', async () => {
  const row = await acceptanceRow();
  const labeled = { ...otherIssuer.publicJwk, kid: issuer.kid };
  const got = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    jwks: { keys: [labeled] },
    trustedKids: [issuer.kid],
  });
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'kid_not_in_history');
});

test('window recovery accepts the window the buyer signed', async () => {
  const signedOffer = await acceptanceRow({ window_s: 90, stored_window_s: 90 });
  const offer = await verify([signedOffer]);
  assert.equal(offer.exit_code, 0, JSON.stringify(offer));

  const overwritten = await acceptanceRow({ window_s: 0, stored_window_s: 90 });
  const recovered = await verify([overwritten]);
  assert.equal(recovered.exit_code, 0, JSON.stringify(recovered));

  const mismatched = await acceptanceRow({ window_s: 45, stored_window_s: 90, buyer_window_s: 45 });
  const buyerWindow = await verify([mismatched]);
  assert.equal(buyerWindow.exit_code, 0, JSON.stringify(buyerWindow));
});

test('standalone acceptance rejects an unreadable issuer history', () => {
  const empty = writeTemp('empty.json', []);
  const history = writeTemp('history.json', '{"entries":[],"entries":[]}');
  const run = runCli(['--offline', '--json', '--acceptance-rows', empty, '--issuer-history', history]);
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const body = parseCliJson(run);
  assert.equal(body.exit_code, 1);
  assert.equal(body.result, 'invalid');
  assert.equal(body.acceptance.reason, 'issuer_history_invalid');
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(body.acceptance.remaining_owed_mismatch, false);

  const human = runCli(['--offline', '--acceptance-rows', empty, '--issuer-history', history]);
  assert.equal(human.status, 1, human.stderr + human.stdout);
  assert.equal(human.stdout.trim().startsWith('{'), false);
  assert.match(human.stdout, /INVALID/);
  assert.match(human.stdout, /issuer_history_invalid/);

  const unsigned = writeTemp('unsigned-history.json', { entries: [] });
  const unsignedRun = runCli(['--offline', '--json', '--acceptance-rows', empty, '--issuer-history', unsigned]);
  assert.equal(unsignedRun.status, 1, unsignedRun.stderr + unsignedRun.stdout);
  assert.equal(parseCliJson(unsignedRun).acceptance.reason, 'issuer_history_invalid');

  const snapshot = JSON.parse(readFileSync(fileURLToPath(new URL('../issuer-history.snapshot.json', import.meta.url)), 'utf8'));
  const bundled = writeTemp('bundled-history.json', snapshot);
  const bundledRun = runCli(['--offline', '--json', '--acceptance-rows', empty, '--issuer-history', bundled]);
  assert.equal(bundledRun.status, 0, bundledRun.stderr + bundledRun.stdout);
  assert.equal(parseCliJson(bundledRun).exit_code, 0);

  const broken = structuredClone(snapshot);
  broken.issuer_signature.jws = `${broken.issuer_signature.jws.slice(0, -4)}AAAA`;
  const brokenFile = writeTemp('broken-history.json', broken);
  const brokenRun = runCli(['--offline', '--json', '--acceptance-rows', empty, '--issuer-history', brokenFile]);
  assert.equal(brokenRun.status, 1, brokenRun.stderr + brokenRun.stdout);
  assert.equal(parseCliJson(brokenRun).acceptance.reason, 'issuer_history_invalid');
});

test('lineage plus acceptance rows still checks the acceptance file', () => {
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
  const lineageOnly = runCli(['--offline', '--json', '--lineage', lineage]);
  assert.equal(lineageOnly.status, 0, lineageOnly.stderr + lineageOnly.stdout);

  const bad = writeTemp('bad.json', '{');
  const skipped = runCli(['--offline', '--json', '--lineage', lineage, '--acceptance-rows', bad]);
  assert.equal(skipped.status, 1, skipped.stderr + skipped.stdout);
  const body = parseCliJson(skipped);
  assert.equal(body.exit_code, 1);
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(body.reason, body.acceptance.reason);

  const empty = writeTemp('empty.json', []);
  const both = runCli(['--offline', '--json', '--lineage', lineage, '--acceptance-rows', empty]);
  assert.equal(both.status, 0, both.stderr + both.stdout);
  const bothBody = parseCliJson(both);
  assert.equal(bothBody.acceptance.exit_code, 0);
  assert.equal(bothBody.reason, null);
  assert.equal(both.stdout.trim().startsWith('{'), true);

  const human = runCli(['--offline', '--lineage', lineage, '--acceptance-rows', empty]);
  assert.equal(human.status, 0, human.stderr + human.stdout);
  assert.equal(human.stdout.trim().startsWith('{'), false);
  assert.match(human.stdout, /VERIFIED/);

  const badVoucher = writeTemp('voucher.json', '{');
  const voucherSkip = runCli(['--offline', '--json', '--lineage', lineage, '--voucher-evidence', badVoucher, '--acceptance-rows', bad]);
  assert.equal(voucherSkip.status, 1, voucherSkip.stderr + voucherSkip.stdout);
  const voucherBody = parseCliJson(voucherSkip);
  assert.equal(voucherBody.acceptance.exit_code, 1);

  const voucherOkAcceptance = runCli(['--offline', '--json', '--lineage', lineage, '--voucher-evidence', badVoucher, '--acceptance-rows', empty]);
  assert.equal(voucherOkAcceptance.status, 1, voucherOkAcceptance.stderr + voucherOkAcceptance.stdout);
  assert.equal(parseCliJson(voucherOkAcceptance).acceptance.exit_code, 0);
});
