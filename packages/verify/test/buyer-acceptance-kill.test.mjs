/**
 * Assertions that pin remaining buyer-acceptance branches: related-row
 * filters, fail-closed exit codes, duplicate JSON, and CLI output shape.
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
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holder = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
const publicReceipt = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));

const TX = `0x${'ab'.repeat(32)}`;
const TX2 = `0x${'ba'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const issuer = syntheticIssuerKey('buyer-acceptance kill');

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
    jwks: { keys: [issuer.publicJwk] },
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
    window_s: 0,
    signed_at: 1_700_000_010,
    row_nonce: patch.row_nonce || '11'.repeat(32),
  };
  const typed = engine.acceptanceTypedMessage(fields);
  const buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  const row = {
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    finalized_block: { number: 120, hash: FINAL_HASH },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: buyer.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: PAYEE,
    offer_window_s: 90,
    window_s: 0,
  };
  if (patch.authorizationKey !== null) {
    row.authorizationKey = {
      chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE,
    };
  }
  return seal(row);
}

function reversalRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: patch.receipt_ref,
    payment_ref: patch.payment_ref,
    points_to: pointsTo,
    kind: 'reversal',
    amount: '500',
    block_number: 110,
    log_index: 1,
    tx_hash: TX_REV,
    transfer_from: patch.transfer_from || PAYEE,
    transfer_to: patch.transfer_to || buyer.address.toLowerCase(),
    continues_from: patch.continues_from,
    row_nonce: patch.row_nonce || '14'.repeat(32),
  });
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-kill-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

function parseJson(run) {
  assert.equal(run.stdout.trim().startsWith('{'), true, run.stdout);
  try {
    return JSON.parse(run.stdout);
  } catch (err) {
    assert.fail(err instanceof Error ? err.message : String(err));
  }
}

test('related rows follow points_to when the later row has no receipt or payment', async () => {
  const accepted = await acceptanceRow();
  const other = await acceptanceRow({
    receipt_ref: 'bb'.repeat(32),
    payment_ref: paymentRef(TX2, 8),
    row_nonce: '81'.repeat(32),
  });
  const reversal = {
    schema: engine.REVERSAL_SCHEMA,
    points_to: accepted.row_digest,
    row_digest: 'e1'.repeat(32),
    amount: '500',
    block_number: 110,
    log_index: 1,
    tx_hash: TX_REV,
  };
  const foreign = {
    schema: engine.REVERSAL_SCHEMA,
    points_to: other.row_digest,
    row_digest: 'e2'.repeat(32),
    amount: '100',
    block_number: 111,
    log_index: 2,
    tx_hash: `0x${'ef'.repeat(32)}`,
  };
  const cited = engine.evaluateAcceptanceState([accepted, other, reversal, foreign], {
    receipt_ref: accepted.receipt_ref,
  });
  assert.equal(cited.counted_row_digests.includes(reversal.row_digest), true);
  assert.equal(cited.counted_row_digests.includes(foreign.row_digest), false);
  assert.equal(cited.state, 'reversed');

  const byPayment = engine.evaluateAcceptanceState([accepted, other, reversal, foreign], {
    payment_ref: paymentRef(),
  });
  assert.equal(byPayment.counted_row_digests.includes(reversal.row_digest), true);
  assert.equal(byPayment.counted_row_digests.includes(other.row_digest), false);
  assert.ok(byPayment.payment);
  assert.equal(byPayment.payment.tx_hash, TX);

  const paymentOnly = engine.evaluateAcceptanceState([], { payment_ref: paymentRef() });
  assert.ok(paymentOnly.payment);
  assert.equal(paymentOnly.payment.tx_hash, TX);
});

test('duplicate acceptance text, empty books, and continues_from failures stay exit 1', async () => {
  const dup = await engine.evaluateBuyerAcceptance({
    rowsText: '{"rows":[],"rows":[]}',
    offline: true,
    ...trust(),
  });
  assert.equal(dup.exit_code, 1);
  assert.equal(dup.reason, 'acceptance_unreadable');

  const empty = await engine.evaluateBuyerAcceptance({ rows: [], offline: true, ...trust() });
  assert.equal(empty.exit_code, 0, JSON.stringify(empty));
  assert.equal(Array.isArray(empty.evaluations), true);
  assert.equal(empty.evaluations.length, 1);
  assert.equal(empty.evaluations[0].state, 'unaccepted');
  assert.equal(empty.evaluations[0].accepted, false);

  const accepted = await acceptanceRow();
  const first = reversalRow(accepted.row_digest);
  const cross = reversalRow(accepted.row_digest, {
    agent_id: 8,
    continues_from: first.row_digest,
    row_nonce: '52'.repeat(32),
  });
  const crossed = await engine.evaluateBuyerAcceptance({ rows: [accepted, first, cross], offline: true, ...trust() });
  assert.equal(crossed.exit_code, 1);
  assert.equal(crossed.result, 'invalid');
  assert.equal(crossed.reason, 'points_to_cross_agent');

  const otherPay = await acceptanceRow({
    receipt_ref: 'bb'.repeat(32),
    payment_ref: paymentRef(TX2, 8),
    row_nonce: '82'.repeat(32),
  });
  const mismatch = reversalRow(otherPay.row_digest, {
    continues_from: first.row_digest,
    row_nonce: '53'.repeat(32),
  });
  const mismatched = await engine.evaluateBuyerAcceptance({
    rows: [accepted, otherPay, first, mismatch],
    offline: true,
    ...trust(),
  });
  assert.equal(mismatched.exit_code, 1);
  assert.equal(mismatched.result, 'invalid');
  assert.equal(mismatched.reason, 'continues_from_mismatch');

  const replacement = await acceptanceRow({
    payment_ref: paymentRef(TX2, 8),
    row_nonce: '83'.repeat(32),
  });
  const immutable = await engine.evaluateBuyerAcceptance({
    rows: [accepted, replacement],
    offline: true,
    ...trust(),
  });
  assert.equal(immutable.exit_code, 1);
  assert.equal(immutable.reason, 'acceptance_immutable');
});

test('signer fallback binds a reversal and unbound rows stay exit 1', async () => {
  const accepted = await acceptanceRow({ authorizationKey: null });
  const rev = reversalRow(accepted.row_digest);
  const offline = await engine.evaluateBuyerAcceptance({ rows: [accepted, rev], offline: true, ...trust() });
  assert.equal(offline.exit_code, 0, JSON.stringify(offline));
  assert.equal(offline.evaluations[0].state, 'reversed');

  const badFrom = reversalRow(accepted.row_digest, {
    transfer_from: `0x${'99'.repeat(20)}`,
    row_nonce: '15'.repeat(32),
  });
  const unbound = await engine.evaluateBuyerAcceptance({ rows: [accepted, badFrom], offline: true, ...trust() });
  assert.equal(unbound.exit_code, 1);
  assert.equal(unbound.reason, 'reversal_not_bound');

  const badTo = reversalRow(accepted.row_digest, {
    transfer_to: `0x${'99'.repeat(20)}`,
    row_nonce: '16'.repeat(32),
  });
  const unboundTo = await engine.evaluateBuyerAcceptance({ rows: [accepted, badTo], offline: true, ...trust() });
  assert.equal(unboundTo.exit_code, 1);
  assert.equal(unboundTo.result, 'invalid');
  assert.equal(unboundTo.reason, 'reversal_not_bound');

  const onlineBound = await engine.evaluateBuyerAcceptance({
    rows: [accepted, rev],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 110, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return {
        found: true,
        extracted: {
          authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
          amount: '2000',
          payee: PAYEE,
          transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
        },
        code: '0x',
        status: 1,
        receipt: { status: '0x1', blockHash: BLOCK_HASH },
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
      };
    },
    ...trust(),
  });
  assert.equal(onlineBound.exit_code, 0, JSON.stringify(onlineBound));

  const online = await engine.evaluateBuyerAcceptance({
    rows: [accepted, rev],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: `0x${'99'.repeat(20)}`, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 110, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return {
        found: true,
        extracted: {
          authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
          amount: '2000',
          payee: PAYEE,
          transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
        },
        code: '0x',
        status: 1,
        receipt: { status: '0x1', blockHash: BLOCK_HASH },
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
      };
    },
    ...trust(),
  });
  assert.equal(online.exit_code, 1);
  assert.equal(online.reason, 'reversal_not_bound');

  const keyed = await acceptanceRow();
  const missingPay = await engine.evaluateBuyerAcceptance({
    rows: [keyed],
    offline: false,
    reader: async (req) => (req?.head_only
      ? { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }
      : { found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
    ...trust(),
  });
  assert.equal(missingPay.exit_code, 1);
  assert.equal(missingPay.reason, 'payment_not_found');

  const timed = await engine.evaluateBuyerAcceptance({
    rows: [],
    offline: true,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    offer_window_s: 10,
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1_700_000_020 },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    ...trust(),
  });
  assert.equal(timed.exit_code, 0, JSON.stringify(timed));
  assert.equal(timed.evaluations[0].state, 'timed_out_released');
  assert.equal(timed.evaluations[0].accepted, false);

  const dispute = await acceptanceRow();
  const rowTimed = await engine.evaluateBuyerAcceptance({
    rows: [dispute],
    offline: true,
    ...trust(),
  });
  assert.equal(rowTimed.evaluations[0].timeout_at, 1_700_000_090);
});

test('CLI JSON and human paths keep a single document and combined exit codes', async () => {
  const empty = writeTemp('empty.json', []);
  const voucher = writeTemp('voucher.json', { schema: 'chit402.voucher_evidence.v1', rows: [] });
  const badVoucher = writeTemp('bad-voucher.json', { schema: 'nope', rows: [] });

  const voucherHuman = runCli(['--offline', '--voucher-evidence', voucher, '--acceptance-rows', empty]);
  assert.equal(voucherHuman.status, 0, voucherHuman.stderr + voucherHuman.stdout);
  assert.equal(voucherHuman.stdout.includes('{"'), false);
  assert.match(voucherHuman.stdout, /VERIFIED/);

  const voucherJson = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--acceptance-rows', empty]);
  const voucherBody = parseJson(voucherJson);
  assert.equal(voucherJson.status, 0);
  assert.equal(voucherBody.exit_code, 0);
  assert.equal(voucherBody.acceptance.exit_code, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(voucherBody, 'voucher_evidence'), true);

  const receiptVoucherJson = runCli([holder, '--offline', '--json', '--voucher-evidence', voucher]);
  const receiptVoucherBody = parseJson(receiptVoucherJson);
  assert.equal(receiptVoucherJson.status, 1);
  assert.equal(receiptVoucherBody.exit_code, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(receiptVoucherBody, 'voucher_evidence'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(receiptVoucherBody, 'acceptance'), false);

  const receiptVoucherHuman = runCli([holder, '--offline', '--voucher-evidence', badVoucher]);
  assert.equal(receiptVoucherHuman.status, 1);
  assert.equal(receiptVoucherHuman.stdout.trim().startsWith('{'), false);
  assert.match(receiptVoucherHuman.stdout, /INVALID/);

  const receiptCould = runCli([publicReceipt, '--offline', '--json', '--voucher-evidence', voucher]);
  const couldBody = parseJson(receiptCould);
  assert.equal(receiptCould.status, 2);
  assert.equal(couldBody.exit_code, 2);

  const receiptCouldHuman = runCli([publicReceipt, '--offline', '--voucher-evidence', voucher]);
  assert.equal(receiptCouldHuman.status, 2);
  assert.equal(receiptCouldHuman.stdout.trim().startsWith('{'), false);

  const receiptAcceptHuman = runCli([holder, '--offline', '--acceptance-rows', empty]);
  assert.equal(receiptAcceptHuman.status, 1);
  assert.equal(receiptAcceptHuman.stdout.trim().startsWith('{'), false);
  assert.match(receiptAcceptHuman.stdout, /INVALID/);
  assert.equal(receiptAcceptHuman.stdout.includes('COULD_NOT_CHECK'), false);

  const receiptAcceptJson = runCli([holder, '--offline', '--json', '--acceptance-rows', empty]);
  const acceptBody = parseJson(receiptAcceptJson);
  assert.equal(acceptBody.exit_code, 1);
  assert.equal(acceptBody.acceptance.exit_code, 0);

  const plain = runCli([publicReceipt, '--offline', '--json']);
  const again = runCli([publicReceipt, '--offline', '--json']);
  assert.equal(plain.status, 2);
  assert.equal(plain.stdout, again.stdout);
  assert.equal(Object.prototype.hasOwnProperty.call(parseJson(plain), 'acceptance'), false);

  const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
  const saved = JSON.parse(tape.entries['GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json'].body);
  const savedFile = writeTemp('saved.json', saved);
  const savedPlain = runCli([savedFile, '--offline', '--json']);
  const savedBody = parseJson(savedPlain);
  assert.equal(savedPlain.status, 0, savedPlain.stderr + savedPlain.stdout);
  assert.equal(savedBody.exit_code, 0);
  assert.equal(savedBody.result, 'verified_public');
  assert.equal(Object.prototype.hasOwnProperty.call(savedBody, 'acceptance'), false);

  const savedAccept = runCli([savedFile, '--offline', '--json', '--acceptance-rows', empty]);
  const savedAcceptBody = parseJson(savedAccept);
  assert.equal(savedAccept.status, 0, savedAccept.stderr + savedAccept.stdout);
  assert.equal(savedAcceptBody.exit_code, 0);
  assert.equal(savedAcceptBody.result, 'verified_public');
  assert.equal(savedAcceptBody.acceptance.exit_code, 0);

  const savedHuman = runCli([savedFile, '--offline', '--acceptance-rows', empty]);
  assert.equal(savedHuman.status, 0, savedHuman.stderr + savedHuman.stdout);
  assert.match(savedHuman.stdout, /VERIFIED_PUBLIC/);
  assert.equal(savedHuman.stdout.includes('could_not_check'), false);

  const savedVoucherHuman = runCli([savedFile, '--offline', '--voucher-evidence', voucher]);
  assert.equal(savedVoucherHuman.status, 0, savedVoucherHuman.stderr + savedVoucherHuman.stdout);

  const holderVoucherHuman = runCli([holder, '--offline', '--voucher-evidence', voucher]);
  assert.equal(holderVoucherHuman.status, 1);
  assert.match(holderVoucherHuman.stdout, /INVALID/);
});
