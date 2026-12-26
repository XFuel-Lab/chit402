/**
 * Review regressions for buyer-acceptance verification.
 * Throws become assertions so a crash is not a silent pass.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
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

async function resolutionRow(pointsTo, patch = {}) {
  const fields = {
    points_to: pointsTo,
    resolution: patch.resolution || 'rejected',
    evidence_digest: '44'.repeat(32),
    row_nonce: patch.row_nonce || '13'.repeat(32),
  };
  return seal({
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: fields.points_to,
    resolution: fields.resolution,
    evidence_digest: fields.evidence_digest,
    row_nonce: fields.row_nonce,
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

test('combined lineage and acceptance output keeps the failing reason and headline', () => {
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
  const badLineage = writeTemp('bad-lineage.json', '{');

  const lineageFail = runCli(['--offline', '--json', '--lineage', badLineage, '--acceptance-rows', empty]);
  assert.equal(lineageFail.status, 1, lineageFail.stderr + lineageFail.stdout);
  const lineageBody = parseCliJson(lineageFail);
  assert.equal(lineageBody.exit_code, 1);
  assert.equal(lineageBody.acceptance.exit_code, 0);
  assert.equal(typeof lineageBody.reason, 'string');
  assert.equal(lineageBody.reason.length > 0, true);
  assert.equal(lineageBody.reason, lineageBody.lineage.reason);
  assert.equal(lineageBody.lineage.result, 'invalid');

  const lineageHuman = runCli(['--offline', '--lineage', badLineage, '--acceptance-rows', empty]);
  assert.equal(lineageHuman.status, 1, lineageHuman.stderr + lineageHuman.stdout);
  assert.equal(lineageHuman.stdout.trim().startsWith('VERIFIED'), false);
  assert.equal(lineageHuman.stdout.trim().startsWith('INVALID'), true);
  assert.match(lineageHuman.stdout, /Lineage: invalid/);
  assert.match(lineageHuman.stdout, /Acceptance: VERIFIED/);

  const badVoucher = writeTemp('voucher.json', '{');
  const voucherFail = runCli(['--offline', '--json', '--lineage', lineage, '--voucher-evidence', badVoucher, '--acceptance-rows', empty]);
  assert.equal(voucherFail.status, 1, voucherFail.stderr + voucherFail.stdout);
  const voucherBody = parseCliJson(voucherFail);
  assert.equal(voucherBody.exit_code, 1);
  assert.equal(voucherBody.acceptance.exit_code, 0);
  assert.equal(voucherBody.reason, voucherBody.voucher_evidence.reason);
  assert.equal(typeof voucherBody.reason, 'string');
  assert.equal(voucherBody.voucher_evidence.exit_code, 1);

  const voucherHuman = runCli(['--offline', '--lineage', lineage, '--voucher-evidence', badVoucher, '--acceptance-rows', empty]);
  assert.equal(voucherHuman.status, 1, voucherHuman.stderr + voucherHuman.stdout);
  assert.equal(voucherHuman.stdout.trim().startsWith('VERIFIED'), false);
  assert.equal(voucherHuman.stdout.trim().startsWith('INVALID'), true);
  assert.match(voucherHuman.stdout, /Acceptance: VERIFIED/);

  const voucherOnlyFail = runCli(['--offline', '--json', '--voucher-evidence', badVoucher, '--acceptance-rows', empty]);
  assert.equal(voucherOnlyFail.status, 1, voucherOnlyFail.stderr + voucherOnlyFail.stdout);
  const voucherOnlyBody = parseCliJson(voucherOnlyFail);
  assert.equal(voucherOnlyBody.reason, voucherOnlyBody.voucher_evidence.reason);
  assert.equal(voucherOnlyBody.acceptance.exit_code, 0);

  const voucherOnlyHuman = runCli(['--offline', '--voucher-evidence', badVoucher, '--acceptance-rows', empty]);
  assert.equal(voucherOnlyHuman.status, 1, voucherOnlyHuman.stderr + voucherOnlyHuman.stdout);
  assert.equal(voucherOnlyHuman.stdout.trim().startsWith('INVALID'), true);
  assert.match(voucherOnlyHuman.stdout, /Acceptance: VERIFIED/);
});

test('acceptance rows bind to the carried receipt and reject a foreign receipt ref', async () => {
  const receiptPath = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const receiptRef = engine.receiptRefFromJws(receipt.issuer_signature.jws);
  assert.equal(typeof receiptRef, 'string');
  assert.equal(receiptRef.length, 64);

  const foreign = await acceptanceRow({ receipt_ref: 'bb'.repeat(32) });
  const mismatched = await verify([foreign], { receipt_ref: receiptRef });
  assert.equal(mismatched.exit_code, 1);
  assert.equal(mismatched.reason, 'receipt_ref_mismatch');

  const matched = await acceptanceRow({ receipt_ref: receiptRef });
  const bound = await verify([matched], { receipt_ref: receiptRef });
  assert.equal(bound.exit_code, 0, JSON.stringify(bound));

  const foreignFile = writeTemp('foreign.json', [foreign]);
  const cliMismatch = runCli([receiptPath, '--offline', '--json', '--acceptance-rows', foreignFile]);
  assert.equal(cliMismatch.status, 1, cliMismatch.stderr + cliMismatch.stdout);
  const mismatchBody = parseCliJson(cliMismatch);
  assert.equal(mismatchBody.acceptance.reason, 'receipt_ref_mismatch');
  assert.equal(mismatchBody.exit_code, 1);
  assert.equal(mismatchBody.result, 'invalid');

  const holder = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
  const rowFile = writeTemp('row.json', [await acceptanceRow()]);
  const missingJws = runCli([holder, '--offline', '--json', '--acceptance-rows', rowFile]);
  assert.equal(missingJws.status, 1, missingJws.stderr + missingJws.stdout);
  assert.equal(parseCliJson(missingJws).acceptance.reason, 'receipt_jws_required');

  const empty = writeTemp('empty.json', []);
  const emptyOk = runCli([holder, '--offline', '--json', '--acceptance-rows', empty]);
  assert.equal(parseCliJson(emptyOk).acceptance.exit_code, 0);
  assert.equal(parseCliJson(emptyOk).acceptance.reason, null);
});

test('a dispute aimed at the receipt still binds payment and payer', async () => {
  const accepted = await acceptanceRow();
  const other = new Wallet(`0x${'88'.repeat(32)}`);
  const foreignFields = {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: 'aa'.repeat(32),
    reason: 'wrong_model',
    row_nonce: '71'.repeat(32),
  };
  const foreignSig = await other.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, engine.disputeTypedMessage(foreignFields));
  const foreign = seal({
    schema: engine.DISPUTE_SCHEMA,
    agent_id: 7,
    receipt_ref: foreignFields.receipt_ref,
    payment_ref: foreignFields.payment_ref,
    points_to: foreignFields.points_to,
    reason: foreignFields.reason,
    row_nonce: foreignFields.row_nonce,
    signer: other.address.toLowerCase(),
    buyer_sig: foreignSig,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: other.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
  });
  const stolen = await verify([accepted, foreign]);
  assert.equal(stolen.exit_code, 1);
  assert.equal(stolen.reason, 'signer_mismatch');

  const otherPay = await disputeRow('aa'.repeat(32), {
    payment_ref: paymentRef(TX2, 3),
    row_nonce: '72'.repeat(32),
  });
  const wrongPay = await verify([accepted, otherPay]);
  assert.equal(wrongPay.exit_code, 1);
  assert.equal(wrongPay.reason, 'payment_ref_mismatch');

  const honest = await disputeRow('aa'.repeat(32), { row_nonce: '73'.repeat(32) });
  const disputed = await verify([accepted, honest]);
  assert.equal(disputed.exit_code, 0, JSON.stringify(disputed));
  assert.equal(disputed.evaluations[0].state, 'disputed');
});

test('conflicting resolutions are rejected in either file order', async () => {
  const accepted = await acceptanceRow();
  const dispute = await disputeRow(accepted.row_digest);
  const rejected = await resolutionRow(dispute.row_digest, { resolution: 'rejected', row_nonce: '81'.repeat(32) });
  const upheld = await resolutionRow(dispute.row_digest, { resolution: 'upheld', row_nonce: '82'.repeat(32) });
  const first = await verify([accepted, dispute, upheld, rejected]);
  const second = await verify([accepted, dispute, rejected, upheld]);
  assert.equal(first.exit_code, 1);
  assert.equal(second.exit_code, 1);
  assert.equal(first.reason, 'resolution_conflict');
  assert.equal(second.reason, first.reason);
  assert.deepEqual(first.evaluations, second.evaluations);
});

test('offline reversal without a paid block is could not check', async () => {
  const accepted = await acceptanceRow();
  const bare = { ...accepted };
  delete bare.payment_block;
  const resealed = seal(bare);
  const rev = reversalRow(resealed.row_digest);
  const got = await verify([resealed, rev]);
  assert.equal(got.exit_code, 2);
  assert.equal(got.result, 'could_not_check');
  assert.equal(got.reason, 'paid_block_unknown');
});

test('timeout matches the gateway boundary at T and stays false before T', () => {
  const atT = engine.evaluateAcceptanceState([], {
    offer_window_s: 60,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1060 },
  });
  assert.equal(atT.timeout_at, 1060);
  assert.equal(atT.timed_out_released, true);
  assert.equal(atT.accepted, false);
  assert.equal(atT.state, 'timed_out_released');

  const beforeT = engine.evaluateAcceptanceState([], {
    offer_window_s: 60,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1059 },
  });
  assert.equal(beforeT.timed_out_released, false);
  assert.equal(beforeT.accepted, false);
  assert.equal(beforeT.state, 'unaccepted');
});

test('a bad acceptance file leaves the receipt checks intact and aligns result with exit code', () => {
  const receiptPath = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const alone = runCli([receiptPath, '--offline', '--json']);
  const aloneBody = parseCliJson(alone);
  assert.equal(alone.status, aloneBody.exit_code);
  assert.equal(typeof aloneBody.result, 'string');
  assert.equal(aloneBody.checks && typeof aloneBody.checks, 'object');

  const bad = writeTemp('bad-acceptance.json', '{');
  const combined = runCli([receiptPath, '--offline', '--json', '--acceptance-rows', bad]);
  assert.equal(combined.status, 1, combined.stderr + combined.stdout);
  const body = parseCliJson(combined);
  assert.equal(body.exit_code, 1);
  assert.equal(body.result, 'invalid');
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(body.acceptance.result, 'invalid');
  assert.equal(body.reason, body.acceptance.reason);
  assert.deepEqual(body.checks, aloneBody.checks);
  assert.equal(body.signature_valid, aloneBody.signature_valid);

  const human = runCli([receiptPath, '--offline', '--acceptance-rows', bad]);
  assert.equal(human.status, 1, human.stderr + human.stdout);
  assert.equal(human.stdout.trim().startsWith('VERIFIED'), false);
  assert.equal(human.stdout.includes('INVALID'), true);

  const empty = writeTemp('empty-acceptance.json', []);
  const kept = runCli([receiptPath, '--offline', '--json', '--acceptance-rows', empty]);
  const keptBody = parseCliJson(kept);
  assert.equal(kept.status, alone.status);
  assert.equal(keptBody.exit_code, aloneBody.exit_code);
  assert.equal(keptBody.result, aloneBody.result);
  assert.equal(keptBody.acceptance.exit_code, 0);
  assert.deepEqual(keptBody.checks, aloneBody.checks);
});

test('online reversal order uses the finalized payment block from chain', async () => {
  const revHash = `0x${'cd'.repeat(32)}`;
  const readerAt = (settledBlock, settledLog) => async (req) => {
    if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 } };
    if (String(req?.tx_hash || '').toLowerCase() === revHash) {
      return {
        found: true,
        transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: settledLog },
        status: 1,
        receipt: { status: '0x1', blockHash: BLOCK_HASH },
        payment_block: { number: settledBlock, hash: BLOCK_HASH, timestamp: 1_700_000_100 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
      };
    }
    return livePayment();
  };

  const accepted = await acceptanceRow();
  const bare = { ...accepted };
  delete bare.payment_block;
  const resealed = seal(bare);
  const early = reversalRow(resealed.row_digest, { block_number: 90 });
  const missing = await engine.evaluateBuyerAcceptance({
    rows: [resealed, early],
    offline: false,
    reader: readerAt(90, 1),
    ...trust(),
  });
  assert.equal(missing.exit_code, 1, JSON.stringify(missing));
  assert.equal(missing.reason, 'reversal_before_payment');

  const claimed = await acceptanceRow();
  const shifted = seal({ ...claimed, payment_block: { number: 80, hash: BLOCK_HASH, timestamp: 1 } });
  const between = reversalRow(shifted.row_digest, { block_number: 90 });
  const claimedEarly = await engine.evaluateBuyerAcceptance({
    rows: [shifted, between],
    offline: false,
    reader: readerAt(90, 1),
    ...trust(),
  });
  assert.equal(claimedEarly.exit_code, 1, JSON.stringify(claimedEarly));
  assert.equal(claimedEarly.reason, 'reversal_before_payment');

  const later = reversalRow(resealed.row_digest, { block_number: 110, log_index: 1 });
  const ok = await engine.evaluateBuyerAcceptance({
    rows: [resealed, later],
    offline: false,
    reader: readerAt(110, 1),
    ...trust(),
  });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));
  assert.equal(ok.evaluations[0].state, 'reversed');
});

test('a receipt URL binds acceptance rows to the fetched issuer JWS', async () => {
  const receiptPath = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const receiptText = readFileSync(receiptPath);
  const receipt = JSON.parse(receiptText.toString('utf8'));
  const receiptRef = engine.receiptRefFromJws(receipt.issuer_signature.jws);
  assert.equal(typeof receiptRef, 'string');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(receiptText);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/receipt/chit-1ebc5616-0000-4000-8000-000000000000`;
  try {
    const foreign = await acceptanceRow({ receipt_ref: 'bb'.repeat(32) });
    const foreignFile = writeTemp('url-foreign.json', [foreign]);
    const run = await runCliAsync([url, '--json', '--acceptance-rows', foreignFile]);
    assert.equal(run.status, 1, run.stderr + run.stdout);
    const body = parseCliJson(run);
    assert.equal(body.acceptance.reason, 'receipt_ref_mismatch');
    assert.notEqual(body.acceptance.reason, 'receipt_jws_required');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

function runCliAsync(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
