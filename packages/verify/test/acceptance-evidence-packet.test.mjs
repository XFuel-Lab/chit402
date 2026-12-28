/**
 * Tier 4 Phase 2 Option B: read-only acceptance evidence packet verifier.
 * Receipts without --acceptance-packet keep the verdict they had before.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';

await import('./dist-built.mjs');

const engine = await import('../dist/buyer-acceptance.js');
const packetApi = await import('../dist/acceptance-evidence-packet.js');
const exported = await import('../dist/index.js');
const jwsApi = await import('../dist/jws.js');
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holderFixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
const issuedReceiptFixture = fileURLToPath(new URL('./fixtures/chit-4d6e8331.json', import.meta.url));
const publicShellTape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
const publicShell = JSON.parse(publicShellTape.entries['GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json'].body);

const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const other = new Wallet(`0x${'88'.repeat(32)}`);
const issuer = syntheticIssuerKey('acceptance-evidence-packet verify');
const PAYMENT_TS = 1_700_000_000;
const WINDOW_S = 90;

function signIssuer(payload, typ, headerPatch = {}) {
  const header = { alg: 'ES256', typ, kid: issuer.kid, ...headerPatch };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function receiptBundle(claims = { offer_window_s: WINDOW_S }) {
  const jws = signIssuer({ task_id: 'packet-receipt', ...claims }, 'chit402-receipt+jwt');
  return {
    jws,
    ref: createHash('sha256').update(jws).digest('hex'),
    window: Object.prototype.hasOwnProperty.call(claims, 'offer_window_s') ? claims.offer_window_s : null,
  };
}

const DEFAULT_RECEIPT = receiptBundle();
const NO_WINDOW_RECEIPT = receiptBundle({ task_id: 'packet-receipt-no-window' });
const WINDOW_20_RECEIPT = receiptBundle({ offer_window_s: 20 });
const WINDOW_0_RECEIPT = receiptBundle({ offer_window_s: 0 });
const RECEIPT_JWS = DEFAULT_RECEIPT.jws;
const RECEIPT_REF = DEFAULT_RECEIPT.ref;

function history() {
  return {
    entries: [{
      kid: issuer.kid,
      jwk: issuer.publicJwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    }],
  };
}

function trust() {
  return {
    history: history(),
    jwks: { keys: [issuer.publicJwk] },
    trustedKids: [issuer.kid],
  };
}

function paymentRef() {
  return { chain_id: 8453, tx_hash: TX, log_index: 3 };
}

function paymentBlock() {
  return { number: 100, hash: BLOCK_HASH, timestamp: PAYMENT_TS };
}

function clock(timestamp) {
  return { source: 'packet_clock', timestamp, number: 120, hash: FINAL_HASH };
}

function sealRow(row) {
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
  }, 'chit402-buyer-acceptance+jwt');
  return next;
}

async function acceptanceRow(patch = {}) {
  const fields = {
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: patch.receipt_ref || RECEIPT_REF,
    payment_ref: paymentRef(),
    received_digest: RECEIVED,
    outcome: 'accept',
    window_s: 0,
    signed_at: 1_700_000_010,
    row_nonce: patch.row_nonce || '11'.repeat(32),
  };
  const typed = engine.acceptanceTypedMessage(fields);
  const wallet = patch.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return sealRow({
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: (patch.authorizer || buyer.address).toLowerCase(),
      nonce: AUTH_NONCE,
    },
    finalized_block: patch.finalized_block || { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
    payment_block: paymentBlock(),
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: wallet.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: PAYEE,
    offer_window_s: patch.offer_window_s === undefined ? WINDOW_S : patch.offer_window_s,
    window_s: 0,
    received_at: patch.received_at || '2026-12-25T00:00:01.000Z',
  });
}

async function disputeRow(pointsTo, patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || RECEIPT_REF,
    payment_ref: paymentRef(),
    points_to: pointsTo,
    reason: 'wrong_model',
    row_nonce: patch.row_nonce || '12'.repeat(32),
  };
  const typed = engine.disputeTypedMessage(fields);
  const wallet = patch.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, typed);
  return sealRow({
    schema: engine.DISPUTE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    finalized_block: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
    payment_block: paymentBlock(),
    points_to: fields.points_to,
    reason: fields.reason,
    row_nonce: fields.row_nonce,
    signer: wallet.address.toLowerCase(),
    buyer_sig,
    offer_window_s: patch.offer_window_s === undefined ? WINDOW_S : patch.offer_window_s,
    received_at: patch.received_at || '2026-12-25T00:00:02.000Z',
  });
}

async function resolutionRow(pointsTo, patch = {}) {
  const fields = {
    points_to: pointsTo,
    resolution: patch.resolution || 'rejected',
    evidence_digest: '44'.repeat(32),
    row_nonce: patch.row_nonce || '13'.repeat(32),
  };
  const row = {
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: 7,
    receipt_ref: RECEIPT_REF,
    payment_ref: paymentRef(),
    points_to: fields.points_to,
    resolution: fields.resolution,
    evidence_digest: fields.evidence_digest,
    row_nonce: fields.row_nonce,
    finalized_block: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
    received_at: patch.received_at || '2026-12-25T00:00:03.000Z',
  };
  if (patch.buyer_sig !== false) {
    const typed = engine.resolutionTypedMessage(fields);
    row.buyer_sig = await (patch.wallet || buyer).signTypedData(engine.RESOLUTION_DOMAIN, engine.RESOLUTION_TYPES, typed);
  }
  return sealRow(row);
}

function reversalRow(pointsTo) {
  return sealRow({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: 7,
    receipt_ref: RECEIPT_REF,
    payment_ref: paymentRef(),
    points_to: pointsTo,
    kind: 'reversal',
    amount: '500',
    remaining_owed: '1500',
    block_number: 110,
    log_index: 1,
    block_hash: REV_HASH,
    tx_hash: TX_REV,
    finalized_block: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
    payment_block: paymentBlock(),
    transfer_from: PAYEE,
    transfer_to: buyer.address.toLowerCase(),
    row_nonce: '14'.repeat(32),
    received_at: '2026-12-25T00:00:04.000Z',
  });
}

function sealPacket(body, receipt = DEFAULT_RECEIPT) {
  const packet = {
    schema: packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    receipt_ref: receipt.ref,
    receipt_jws: receipt.jws,
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: clock(PAYMENT_TS + 10),
    payment_block: paymentBlock(),
    offer_window_s: receipt.window,
    issued_at: '2026-12-25T00:00:00.000Z',
    ...body,
  };
  const digest = packetApi.canonicalAcceptancePacketDigest(packet);
  packet.issuer_jws = signIssuer({
    schema: packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    packet_digest: digest,
    receipt_ref: packet.receipt_ref,
    attests: packetApi.PACKET_ISSUER_ATTESTS,
  }, packetApi.ISSUER_ACCEPTANCE_PACKET_TYP);
  return packet;
}

async function verifyPacket(document, extra = {}) {
  return packetApi.evaluateAcceptanceEvidencePacket({
    document,
    offline: extra.offline !== false,
    ...trust(),
    ...extra,
  });
}

function runCli(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000 });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-packet-'));
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.isBuffer(value) ? value : (typeof value === 'string' ? value : JSON.stringify(value)));
  return file;
}

function resignPacket(packet, claimsPatch = {}, typ = packetApi.ISSUER_ACCEPTANCE_PACKET_TYP, headerPatch = {}) {
  const digest = packetApi.canonicalAcceptancePacketDigest(packet);
  packet.issuer_jws = signIssuer({
    schema: packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    packet_digest: digest,
    receipt_ref: packet.receipt_ref,
    attests: packetApi.PACKET_ISSUER_ATTESTS,
    ...claimsPatch,
  }, typ, headerPatch);
  return packet;
}

function assertInvalid(got, reason) {
  assert.equal(got.exit_code, 1, JSON.stringify(got));
  assert.equal(got.result, 'invalid');
  if (reason) assert.equal(got.reason, reason);
  assert.equal(got.release_hint, 'none');
}

function flipHex(value) {
  const chars = value.split('');
  chars[0] = chars[0] === 'a' ? 'b' : 'a';
  return chars.join('');
}

test('schema constants and library exports are stable for gateway reuse', () => {
  assert.equal(packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA, 'chit402.acceptance_evidence_packet.v1');
  assert.equal(packetApi.ISSUER_ACCEPTANCE_PACKET_TYP, 'chit402-acceptance-evidence-packet+jwt');
  assert.equal(packetApi.PACKET_ISSUER_ATTESTS, 'these are the rows in the book for this receipt at this time');
  assert.equal(packetApi.PACKET_TIMEOUT_LABEL, 'silence: the seller window passed with no answer');
  assert.equal(exported.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA, packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA);
  assert.equal(typeof exported.evaluateAcceptanceEvidencePacket, 'function');
  assert.equal(typeof exported.canonicalAcceptancePacketDigest, 'function');
  assert.equal(typeof exported.deriveAcceptancePacketState, 'function');
  assert.deepEqual([...packetApi.PACKET_DERIVED_STATES], ['accepted', 'timed_out_released', 'unaccepted', 'disputed', 'reversed']);
  assert.deepEqual([...packetApi.PACKET_RELEASE_HINTS], ['release_to_seller', 'refund_to_buyer', 'frozen', 'none']);
  assert.deepEqual([...packetApi.PACKET_TRIGGERS], ['acceptance', 'timeout', 'dispute_resolution', 'reversal', 'none']);
});

test('1 valid acceptance derives accepted, release_to_seller, trigger acceptance', async () => {
  const row = await acceptanceRow();
  const packet = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.result, 'verified');
  assert.equal(got.derived_state, 'accepted');
  assert.equal(got.derived_label, 'accepted');
  assert.equal(got.release_hint, 'release_to_seller');
  assert.equal(got.trigger.kind, 'acceptance');
  assert.equal(got.trigger.row_digest, engine.rowDigestOf(row));
  assert.equal(got.receipt_ref, RECEIPT_REF);
  assert.equal(got.issuer_attests, packetApi.PACKET_ISSUER_ATTESTS);
  assert.equal(got.clock.source, 'packet_clock');
  assert.equal(got.clock.timestamp, PAYMENT_TS + 10);
  assert.equal(got.label, packetApi.PACKET_OFFLINE_LABEL);
  assert.equal(got.acceptance_bytes_sha256, createHash('sha256').update(engine.canonicalJson(row)).digest('hex'));
});

test('2 seller window passed with no acceptance is timed_out_released and worded as silence', async () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: clock(PAYMENT_TS + WINDOW_S),
    offer_window_s: WINDOW_S,
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'timed_out_released');
  assert.equal(got.derived_label, 'silence: the seller window passed with no answer');
  assert.equal(got.derived_label.includes('accept'), false);
  assert.equal(got.release_hint, 'release_to_seller');
  assert.equal(got.trigger.kind, 'timeout');
  assert.equal(got.trigger.block_number, 120);
  assert.equal(got.clock.timestamp, PAYMENT_TS + WINDOW_S);
});

test('3 no seller window long after payment stays unaccepted with release_hint none', async () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
    clock: clock(PAYMENT_TS + 86_400 * 30),
  }, NO_WINDOW_RECEIPT);
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'unaccepted');
  assert.equal(got.derived_label, 'unaccepted');
  assert.equal(got.release_hint, 'none');
  assert.equal(got.trigger.kind, 'none');
  assert.notEqual(got.derived_state, 'timed_out_released');
  assert.notEqual(got.derived_state, 'accepted');
});

test('4 dispute before window end is disputed and frozen', async () => {
  const dispute = await disputeRow(RECEIPT_REF);
  const packet = sealPacket({
    rows: [dispute],
    derived_state: 'disputed',
    release_hint: 'frozen',
    trigger: 'none',
    clock: clock(PAYMENT_TS + 10),
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'disputed');
  assert.equal(got.release_hint, 'frozen');
  assert.equal(got.trigger.kind, 'none');
  assert.equal(got.resolutions.length, 0);
});

test('5 issuer-only resolution is shown and does not move release_hint', async () => {
  const dispute = await disputeRow(RECEIPT_REF);
  const rejected = await resolutionRow(dispute.row_digest, { buyer_sig: false, resolution: 'rejected' });
  const upheld = await resolutionRow(dispute.row_digest, { buyer_sig: false, resolution: 'upheld', row_nonce: '15'.repeat(32) });
  for (const resolution of [rejected, upheld]) {
    const packet = sealPacket({
      rows: [dispute, resolution],
      derived_state: 'disputed',
      release_hint: 'frozen',
      trigger: 'none',
    });
    const got = await verifyPacket(packet);
    assert.equal(got.exit_code, 0, JSON.stringify(got));
    assert.equal(got.derived_state, 'disputed');
    assert.equal(got.release_hint, 'frozen');
    assert.notEqual(got.release_hint, 'release_to_seller');
    assert.notEqual(got.release_hint, 'refund_to_buyer');
    assert.equal(got.resolutions.length, 1);
    assert.equal(got.resolutions[0].buyer_cosigned, false);
    assert.equal(got.resolutions[0].resolution, resolution.resolution);
    assert.equal(got.resolutions[0].row_digest, engine.rowDigestOf(resolution));
    assert.equal(got.trigger.kind, 'none');
  }
});

test('6 buyer co-signed resolution follows the buyer-signed outcome', async () => {
  const dispute = await disputeRow(RECEIPT_REF);
  const rejected = await resolutionRow(dispute.row_digest, { resolution: 'rejected' });
  const rejectedPacket = sealPacket({
    rows: [dispute, rejected],
    derived_state: 'unaccepted',
    release_hint: 'release_to_seller',
    trigger: 'dispute_resolution',
    clock: clock(PAYMENT_TS + 10),
  });
  const rejectedGot = await verifyPacket(rejectedPacket);
  assert.equal(rejectedGot.exit_code, 0, JSON.stringify(rejectedGot));
  assert.equal(rejectedGot.derived_state, 'unaccepted');
  assert.equal(rejectedGot.release_hint, 'release_to_seller');
  assert.equal(rejectedGot.trigger.kind, 'dispute_resolution');
  assert.equal(rejectedGot.trigger.row_digest, engine.rowDigestOf(rejected));
  assert.equal(rejectedGot.resolutions[0].buyer_cosigned, true);

  const upheld = await resolutionRow(dispute.row_digest, { resolution: 'upheld', row_nonce: '16'.repeat(32) });
  const upheldPacket = sealPacket({
    rows: [dispute, upheld],
    derived_state: 'reversed',
    release_hint: 'refund_to_buyer',
    trigger: 'dispute_resolution',
  });
  const upheldGot = await verifyPacket(upheldPacket);
  assert.equal(upheldGot.exit_code, 0, JSON.stringify(upheldGot));
  assert.equal(upheldGot.derived_state, 'reversed');
  assert.equal(upheldGot.release_hint, 'refund_to_buyer');
  assert.equal(upheldGot.trigger.kind, 'dispute_resolution');
  assert.equal(upheldGot.resolutions[0].resolution, 'upheld');
  assert.equal(upheldGot.resolutions[0].buyer_cosigned, true);
});

test('7 reversal after acceptance is reversed and acceptance bytes stay unchanged', async () => {
  const accepted = await acceptanceRow();
  const before = engine.canonicalJson(accepted);
  const reversal = reversalRow(accepted.row_digest);
  const packet = sealPacket({
    rows: [accepted, reversal],
    derived_state: 'reversed',
    release_hint: 'refund_to_buyer',
    trigger: 'reversal',
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'reversed');
  assert.equal(got.release_hint, 'refund_to_buyer');
  assert.equal(got.trigger.kind, 'reversal');
  assert.equal(got.trigger.row_digest, engine.rowDigestOf(reversal));
  assert.equal(engine.canonicalJson(packet.rows[0]), before);
  assert.equal(got.acceptance_bytes_sha256, createHash('sha256').update(before).digest('hex'));
});

test('8 one flipped byte in a carried row, issuer_jws, or receipt_ref is invalid with release_hint none', async () => {
  const row = await acceptanceRow();
  const good = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });

  const flippedRow = structuredClone(good);
  flippedRow.rows[0].buyer_sig = `${flippedRow.rows[0].buyer_sig.slice(0, -1)}${flippedRow.rows[0].buyer_sig.endsWith('a') ? 'b' : 'a'}`;
  const rowGot = await verifyPacket(flippedRow);
  assert.equal(rowGot.exit_code, 1);
  assert.equal(rowGot.result, 'invalid');
  assert.equal(rowGot.release_hint, 'none');

  const flippedJws = structuredClone(good);
  flippedJws.issuer_jws = `${flippedJws.issuer_jws.slice(0, -1)}${flippedJws.issuer_jws.endsWith('a') ? 'b' : 'a'}`;
  const jwsGot = await verifyPacket(flippedJws);
  assert.equal(jwsGot.exit_code, 1);
  assert.equal(jwsGot.result, 'invalid');
  assert.equal(jwsGot.release_hint, 'none');

  const flippedRef = structuredClone(good);
  flippedRef.receipt_ref = flipHex(flippedRef.receipt_ref);
  const refGot = await verifyPacket(flippedRef);
  assert.equal(refGot.exit_code, 1);
  assert.equal(refGot.reason, 'receipt_ref_mismatch');
  assert.equal(refGot.release_hint, 'none');

  const forgedState = sealPacket({
    rows: [row],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
  });
  const forgedGot = await verifyPacket(forgedState);
  assert.equal(forgedGot.exit_code, 1);
  assert.equal(forgedGot.reason, 'claimed_state_mismatch');
  assert.equal(forgedGot.release_hint, 'none');
  assert.equal(forgedGot.derived_state, 'accepted');
});

test('9 signer that is not the payer of the named transaction is invalid', async () => {
  const row = await acceptanceRow({ wallet: other, authorizer: buyer.address });
  const packet = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 1, JSON.stringify(got));
  assert.equal(got.result, 'invalid');
  assert.equal(got.release_hint, 'none');
  assert.equal(got.reason, 'signer_mismatch');
});

test('10 receipt exit code and headline stay identical with and without --acceptance-packet', () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
  }, NO_WINDOW_RECEIPT);
  const file = writeTemp('packet.json', packet);
  const plain = runCli([holderFixture, '--offline', '--json']);
  const withPacket = runCli([holderFixture, '--offline', '--json', '--acceptance-packet', file]);
  assert.equal(withPacket.status, plain.status);
  const plainBody = JSON.parse(plain.stdout);
  const packetBody = JSON.parse(withPacket.stdout);
  assert.equal(packetBody.exit_code, plainBody.exit_code);
  assert.equal(packetBody.result, plainBody.result);
  assert.equal(packetBody.reason, plainBody.reason);
  assert.equal(Object.prototype.hasOwnProperty.call(plainBody, 'acceptance_packet'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(packetBody, 'acceptance_packet'), true);

  const humanPlain = runCli([holderFixture, '--offline']);
  const humanPacket = runCli([holderFixture, '--offline', '--acceptance-packet', file]);
  assert.equal(humanPacket.status, humanPlain.status);
  assert.equal(humanPacket.stdout.split('\n')[0], humanPlain.stdout.split('\n')[0]);
});

test('11 unknown packet schema or version is exit 2 could not check', async () => {
  const unknown = sealPacket({
    schema: 'chit402.acceptance_evidence_packet.v2',
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });
  const got = await verifyPacket(unknown);
  assert.equal(got.exit_code, 2);
  assert.equal(got.result, 'could_not_check');
  assert.equal(got.reason, 'unknown_packet_schema');
  assert.equal(got.release_hint, 'none');
  assert.notEqual(got.result, 'verified');

  const unknownRow = sealPacket({
    rows: [{ schema: 'chit402.buyer_unknown.v1', receipt_ref: RECEIPT_REF }],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });
  const rowGot = await verifyPacket(unknownRow);
  assert.equal(rowGot.exit_code, 2);
  assert.equal(rowGot.result, 'could_not_check');
  assert.equal(rowGot.reason, 'unknown_row_type');

  const file = writeTemp('unknown.json', unknown);
  const cliUnknown = runCli(['--offline', '--json', '--acceptance-packet', file]);
  assert.equal(cliUnknown.status, 2);
  const body = JSON.parse(cliUnknown.stdout);
  assert.equal(body.exit_code, 2);
  assert.equal(body.result, 'could_not_check');
  assert.equal(body.reason, 'unknown_packet_schema');
});

test('12 existing receipt fixtures stay unchanged without the packet flag', () => {
  const first = runCli([holderFixture, '--offline', '--json']);
  const second = runCli([holderFixture, '--offline', '--json']);
  assert.equal(first.status, second.status);
  assert.equal(first.stdout, second.stdout);
  const body = JSON.parse(first.stdout);
  assert.equal([0, 1, 2].includes(body.exit_code), true);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'acceptance_packet'), false);
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--acceptance-packet <file>/);
  assert.match(help.stdout, /--acceptance-rows <file>/);
});

test('claimed timeout before the named clock is not trusted', async () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: clock(PAYMENT_TS + 10),
    offer_window_s: WINDOW_S,
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 1);
  assert.equal(got.reason, 'claimed_state_mismatch');
  assert.equal(got.derived_state, 'unaccepted');
  assert.equal(got.release_hint, 'none');
});

test('parse, digest, missing issuer, journal order, and terms digest fail closed', async () => {
  assert.equal(packetApi.parseAcceptanceEvidencePacketText('{').ok, false);
  assert.equal(packetApi.parseAcceptanceEvidencePacketText('{').reason, 'packet_unreadable');
  assert.equal(packetApi.canonicalAcceptancePacketDigest(null), null);
  assert.equal(packetApi.acceptanceEvidencePacketExitCode({ exit_code: 2 }), 2);

  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
    terms_digest: 'ab'.repeat(32),
  }, NO_WINDOW_RECEIPT);
  const ok = await verifyPacket(packet);
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));
  assert.equal(ok.terms_digest, 'ab'.repeat(32));

  const missingIssuer = { ...packet };
  delete missingIssuer.issuer_jws;
  const missing = await verifyPacket(missingIssuer);
  assert.equal(missing.exit_code, 1);
  assert.equal(missing.reason, 'issuer_jws_required');
  assert.equal(missing.release_hint, 'none');

  const badTerms = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
    terms_digest: 'zz',
  }, NO_WINDOW_RECEIPT);
  const termsGot = await verifyPacket(badTerms);
  assert.equal(termsGot.exit_code, 1);
  assert.equal(termsGot.reason, 'invalid_terms_digest');

  const later = await acceptanceRow({ received_at: '2026-12-25T00:00:09.000Z' });
  const earlier = await disputeRow(RECEIPT_REF, { received_at: '2026-12-25T00:00:01.000Z' });
  const unordered = sealPacket({
    rows: [later, earlier],
    derived_state: 'disputed',
    release_hint: 'frozen',
    trigger: 'none',
  });
  const orderGot = await verifyPacket(unordered);
  assert.equal(orderGot.exit_code, 1);
  assert.equal(orderGot.reason, 'journal_order_invalid');
  assert.equal(orderGot.release_hint, 'none');

  const offline = await packetApi.evaluateAcceptanceEvidencePacketOffline({
    document: packet,
    ...trust(),
  });
  assert.equal(offline.exit_code, 0);
  assert.equal(offline.label, packetApi.PACKET_OFFLINE_LABEL);

  const text = await packetApi.evaluateAcceptanceEvidencePacket({
    packetText: JSON.stringify(packet),
    offline: true,
    ...trust(),
  });
  assert.equal(text.exit_code, 0);
  assert.equal(text.derived_state, 'unaccepted');
});

test('missing issued_at and clock.issued_at fail closed even when a row time is present', async () => {
  const row = await acceptanceRow();
  const withRow = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
    issued_at: null,
  });
  delete withRow.issued_at;
  resignPacket(withRow);
  const rowGot = await verifyPacket(withRow);
  assertInvalid(rowGot, 'issued_at_required');

  const clockIssued = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
    issued_at: null,
    clock: { ...clock(PAYMENT_TS + 10), issued_at: '2026-12-25T00:00:00.000Z' },
  });
  delete clockIssued.issued_at;
  resignPacket(clockIssued);
  const clockGot = await verifyPacket(clockIssued);
  assert.equal(clockGot.exit_code, 0, JSON.stringify(clockGot));
  assert.equal(clockGot.derived_state, 'accepted');
  assert.equal(clockGot.release_hint, 'release_to_seller');

  const empty = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
    issued_at: null,
  }, NO_WINDOW_RECEIPT);
  delete empty.issued_at;
  resignPacket(empty);
  const emptyGot = await verifyPacket(empty);
  assertInvalid(emptyGot, 'issued_at_required');
});

test('an earlier buyer-upheld dispute is not overwritten by a later rejection', async () => {
  const first = await disputeRow(RECEIPT_REF, { row_nonce: '21'.repeat(32), received_at: '2026-12-25T00:00:02.000Z' });
  const upheld = await resolutionRow(first.row_digest, {
    resolution: 'upheld',
    row_nonce: '22'.repeat(32),
    received_at: '2026-12-25T00:00:03.000Z',
  });
  const second = await disputeRow(RECEIPT_REF, { row_nonce: '23'.repeat(32), received_at: '2026-12-25T00:00:04.000Z' });
  const rejected = await resolutionRow(second.row_digest, {
    resolution: 'rejected',
    row_nonce: '24'.repeat(32),
    received_at: '2026-12-25T00:00:05.000Z',
  });
  const packet = sealPacket({
    rows: [first, upheld, second, rejected],
    derived_state: 'reversed',
    release_hint: 'refund_to_buyer',
    trigger: 'dispute_resolution',
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'reversed');
  assert.equal(got.release_hint, 'refund_to_buyer');
  assert.equal(got.trigger.kind, 'dispute_resolution');
  assert.equal(got.trigger.row_digest, engine.rowDigestOf(upheld));
});

test('a buyer-rejected dispute is not later labeled as silence timeout', async () => {
  const dispute = await disputeRow(RECEIPT_REF);
  const rejected = await resolutionRow(dispute.row_digest, { resolution: 'rejected' });
  const packet = sealPacket({
    rows: [dispute, rejected],
    derived_state: 'unaccepted',
    release_hint: 'release_to_seller',
    trigger: 'dispute_resolution',
    clock: clock(PAYMENT_TS + WINDOW_S + 10),
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'unaccepted');
  assert.equal(got.derived_label, 'unaccepted');
  assert.equal(got.derived_label.includes('silence'), false);
  assert.notEqual(got.derived_state, 'timed_out_released');
  assert.equal(got.release_hint, 'release_to_seller');
  assert.equal(got.trigger.kind, 'dispute_resolution');
});

test('identity bundle beside a packet keeps the identity-updated receipt verdict', () => {
  const holder = JSON.parse(readFileSync(issuedReceiptFixture, 'utf8'));
  const bundle = writeTemp('bundle.json', {
    schema: 'x402.identity_bundle.v1',
    receipt: holder,
    rows: [],
  });
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
  }, NO_WINDOW_RECEIPT);
  const file = writeTemp('packet.json', packet);
  const plain = runCli([bundle, '--offline', '--json']);
  const withPacket = runCli([bundle, '--offline', '--json', '--acceptance-packet', file]);
  assert.equal(withPacket.status, plain.status);
  const plainBody = JSON.parse(plain.stdout);
  const packetBody = JSON.parse(withPacket.stdout);
  assert.equal(packetBody.exit_code, plainBody.exit_code);
  assert.equal(packetBody.result, plainBody.result);
  assert.equal(Object.prototype.hasOwnProperty.call(plainBody, 'identity'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(packetBody, 'identity'), true);
  assert.deepEqual(packetBody.identity, plainBody.identity);
  assert.equal(Object.prototype.hasOwnProperty.call(packetBody, 'acceptance_packet'), true);
});

test('CLI packet flag is opt-in and a missing file fails closed', () => {
  const missing = runCli(['--offline', '--json', '--acceptance-packet']);
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).message, /--acceptance-packet needs a file/);

  const unread = runCli(['--offline', '--json', '--acceptance-packet', '/tmp/chit402-missing-acceptance-packet.json']);
  assert.equal(unread.status, 1);

  const bad = writeTemp('bad.json', '{');
  const badRun = runCli(['--offline', '--json', '--acceptance-packet', bad]);
  assert.equal(badRun.status, 1);
  assert.equal(JSON.parse(badRun.stdout).reason, 'packet_unreadable');
});

test('packet.offer_window_s cannot invent or override the receipt seller window', async () => {
  const invented = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: clock(PAYMENT_TS + 10),
    offer_window_s: 1,
  }, NO_WINDOW_RECEIPT);
  const inventedGot = await verifyPacket(invented);
  assertInvalid(inventedGot, 'offer_window_mismatch');
  assert.notEqual(inventedGot.derived_state, 'timed_out_released');

  const shortened = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: 1,
  }, WINDOW_20_RECEIPT);
  assertInvalid(await verifyPacket(shortened), 'offer_window_mismatch');

  const lengthened = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: 100000,
  }, WINDOW_20_RECEIPT);
  assertInvalid(await verifyPacket(lengthened), 'offer_window_mismatch');
});

test('online mode uses the live finalized head and does not trust packet.clock.timestamp', async () => {
  const receipt = receiptBundle({ offer_window_s: 3600 });
  const packet = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: { source: 'packet_clock', timestamp: 5000, number: 12, hash: FINAL_HASH },
    payment_block: { number: 10, hash: BLOCK_HASH, timestamp: 1000 },
    offer_window_s: 3600,
  }, receipt);
  const got = await verifyPacket(packet, {
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 12, hash: FINAL_HASH, timestamp: 1100 } };
      return { rpc_error: true };
    },
  });
  assert.notEqual(got.exit_code, 0, JSON.stringify(got));
  assert.notEqual(got.derived_state, 'timed_out_released');
  assert.notEqual(got.release_hint, 'release_to_seller');
  assert.equal(got.release_hint, 'none');
  assert.equal(got.result, 'invalid');
  assert.equal(['claimed_state_mismatch', 'clock_not_finalized'].includes(got.reason), true);
});

test('online empty rows do not timeout from an untrusted packet payment timestamp', async () => {
  const receipt = receiptBundle({ offer_window_s: 10 });
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: { source: 'packet_clock', timestamp: 1010, number: 12, hash: FINAL_HASH },
    payment_block: { number: 10, hash: BLOCK_HASH, timestamp: 1000 },
    offer_window_s: 10,
  }, receipt);
  const got = await verifyPacket(packet, {
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 12, hash: FINAL_HASH, timestamp: 5000 } };
      return { rpc_error: true };
    },
  });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'unaccepted');
  assert.equal(got.release_hint, 'none');
  assert.notEqual(got.derived_state, 'timed_out_released');
  assert.equal(got.clock.source, 'live_finalized_head');
  assert.equal(got.clock.timestamp, 5000);
});

test('CLI stdout strips ANSI, newlines, and bidi overrides from packet.clock.source', () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: {
      source: 'packet_clock\u001b[31m\nVERIFIED\n\u202e',
      timestamp: PAYMENT_TS + 10,
      number: 120,
      hash: FINAL_HASH,
    },
  });
  const file = writeTemp('packet.json', packet);
  const human = runCli(['--offline', '--acceptance-packet', file]);
  assert.equal(human.stdout.includes('\u001b'), false);
  assert.equal(human.stdout.includes('\u202e'), false);
  assert.equal(human.stdout.includes('\nVERIFIED\n'), false);
  assert.equal(/clock:.*\nVERIFIED/.test(human.stdout), false);
  const json = runCli(['--offline', '--json', '--acceptance-packet', file]);
  assert.equal(json.stdout.includes('\u001b'), false);
  assert.equal(json.stdout.includes('\u202e'), false);
  const body = JSON.parse(json.stdout);
  if (body.acceptance_packet?.clock?.source) {
    assert.equal(body.acceptance_packet.clock.source.includes('\u001b'), false);
    assert.equal(body.acceptance_packet.clock.source.includes('\n'), false);
    assert.equal(body.acceptance_packet.clock.source.includes('\u202e'), false);
  }
});

test('unreadable packet beside a receipt keeps the receipt verdict and exit code', () => {
  const publicFile = writeTemp('public-shell.json', publicShell);
  const exit0 = runCli([publicFile, '--offline', '--json']);
  assert.equal(exit0.status, 0, exit0.stdout + exit0.stderr);
  const exit2 = runCli([issuedReceiptFixture, '--offline', '--json']);
  assert.equal(exit2.status, 2, exit2.stdout + exit2.stderr);

  const missing = '/tmp/chit402-missing-acceptance-packet-beside.json';
  const badUtf = writeTemp('bad-utf8.json', Buffer.from([0xff, 0xfe, 0xfd, 0x00]));
  const oversized = writeTemp('oversized.json', 'x'.repeat(2 * 1024 * 1024 + 8));

  for (const packetPath of [missing, badUtf, oversized]) {
      for (const [receipt, expected] of [[publicFile, 0], [issuedReceiptFixture, 2]]) {
      const jsonRun = runCli([receipt, '--offline', '--json', '--acceptance-packet', packetPath]);
      assert.equal(jsonRun.status, expected, jsonRun.stdout + jsonRun.stderr);
      const body = JSON.parse(jsonRun.stdout);
      assert.equal(body.exit_code, expected);
      assert.equal(Object.prototype.hasOwnProperty.call(body, 'acceptance_packet'), true);
      assert.equal(body.acceptance_packet.exit_code, 1);
      assert.equal(body.acceptance_packet.result, 'invalid');
      assert.equal(body.acceptance_packet.release_hint, 'none');

      const humanRun = runCli([receipt, '--offline', '--acceptance-packet', packetPath]);
      assert.equal(humanRun.status, expected, humanRun.stdout + humanRun.stderr);
      const plain = runCli([receipt, '--offline']);
      assert.equal(humanRun.stdout.split('\n')[0], plain.stdout.split('\n')[0]);
      assert.match(humanRun.stdout, /Acceptance packet: INVALID/);
    }
  }
});

test('offer_window_s 0 is a real window and is distinct from an absent window', async () => {
  const timed = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: clock(PAYMENT_TS),
    offer_window_s: 0,
  }, WINDOW_0_RECEIPT);
  const timedGot = await verifyPacket(timed);
  assert.equal(timedGot.exit_code, 0, JSON.stringify(timedGot));
  assert.equal(timedGot.derived_state, 'timed_out_released');
  assert.equal(timedGot.release_hint, 'release_to_seller');
  assert.equal(timedGot.trigger.kind, 'timeout');

  const absent = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: clock(PAYMENT_TS),
    offer_window_s: null,
  }, NO_WINDOW_RECEIPT);
  const absentGot = await verifyPacket(absent);
  assert.equal(absentGot.exit_code, 0, JSON.stringify(absentGot));
  assert.equal(absentGot.derived_state, 'unaccepted');
  assert.equal(absentGot.release_hint, 'none');
  assert.notEqual(absentGot.derived_state, 'timed_out_released');
});

test('parseAcceptanceEvidencePacketText fails closed on size cap and duplicate keys', () => {
  const oversized = packetApi.parseAcceptanceEvidencePacketText('x'.repeat(2 * 1024 * 1024 + 1));
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reason, 'packet_input_limit_exceeded');

  const duplicate = packetApi.parseAcceptanceEvidencePacketText('{"schema":"chit402.acceptance_evidence_packet.v1","schema":"other"}');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'packet_unreadable');
});

test('issuer key window and trusted kid allowlist fail closed', async () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });

  const retired = await packetApi.evaluateAcceptanceEvidencePacket({
    document: packet,
    offline: true,
    history: {
      entries: [{
        kid: issuer.kid,
        jwk: issuer.publicJwk,
        alg: 'ES256',
        not_before: '2020-01-01T00:00:00Z',
        not_after: '2021-01-01T00:00:00Z',
        status: 'retired',
        revoked_at: null,
      }],
    },
    jwks: { keys: [issuer.publicJwk] },
    trustedKids: [issuer.kid],
  });
  assertInvalid(retired);
  assert.notEqual(retired.reason, null);

  const future = await packetApi.evaluateAcceptanceEvidencePacket({
    document: packet,
    offline: true,
    history: {
      entries: [{
        kid: issuer.kid,
        jwk: issuer.publicJwk,
        alg: 'ES256',
        not_before: '2027-01-01T00:00:00Z',
        not_after: null,
        status: 'active',
        revoked_at: null,
      }],
    },
    jwks: { keys: [issuer.publicJwk] },
    trustedKids: [issuer.kid],
  });
  assertInvalid(future);
  assert.notEqual(future.reason, null);

  const allowlist = await verifyPacket(packet, { trustedKids: ['not-the-issuer-kid'] });
  assertInvalid(allowlist, 'kid_not_in_history');
});

test('issuer JWS checks fail closed in isolation', async () => {
  const good = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });

  const empty = { ...good, issuer_jws: '' };
  assertInvalid(await verifyPacket(empty), 'issuer_jws_required');

  const nonCompact = { ...good, issuer_jws: 'a.b.c' };
  assertInvalid(await verifyPacket(nonCompact), 'issuer_jws_invalid');

  const badAlg = { ...good };
  resignPacket(badAlg, {}, packetApi.ISSUER_ACCEPTANCE_PACKET_TYP, { alg: 'HS256' });
  const badAlgGot = await verifyPacket(badAlg);
  assertInvalid(badAlgGot);
  assert.equal(badAlgGot.reason === 'issuer_jws_invalid' || String(badAlgGot.reason).startsWith('unsupported_alg'), true);

  const wrongTyp = { ...good };
  resignPacket(wrongTyp, {}, 'chit402-receipt+jwt');
  const wrongTypGot = await verifyPacket(wrongTyp);
  assertInvalid(wrongTypGot);
  assert.equal(wrongTypGot.reason === 'issuer_jws_invalid' || wrongTypGot.reason === 'typ_mismatch', true);

  assert.deepEqual([...jwsApi.ISSUER_JWS_TYP.acceptanceEvidencePacket], ['chit402-acceptance-evidence-packet+jwt']);
  assert.equal(jwsApi.ISSUER_JWS_TYP.receipt.includes(packetApi.ISSUER_ACCEPTANCE_PACKET_TYP), false);
  assert.equal(jwsApi.ISSUER_JWS_TYP.buyerAcceptance.includes(packetApi.ISSUER_ACCEPTANCE_PACKET_TYP), false);

  const badSchema = { ...good };
  resignPacket(badSchema, { schema: 'chit402.acceptance_evidence_packet.v0' });
  assertInvalid(await verifyPacket(badSchema), 'issuer_claim_mismatch');

  const badDigest = { ...good };
  resignPacket(badDigest, { packet_digest: '00'.repeat(32) });
  assertInvalid(await verifyPacket(badDigest), 'issuer_claim_mismatch');

  const badRef = { ...good };
  resignPacket(badRef, { receipt_ref: '11'.repeat(32) });
  assertInvalid(await verifyPacket(badRef), 'issuer_claim_mismatch');

  const badAttests = { ...good };
  resignPacket(badAttests, { attests: 'something else' });
  assertInvalid(await verifyPacket(badAttests), 'issuer_claim_mismatch');
});

test('claimedMismatch rejects each claimed field in isolation', async () => {
  const row = await acceptanceRow();
  const derivedDigest = engine.rowDigestOf(row);
  const base = {
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: {
      kind: 'acceptance',
      row_digest: derivedDigest,
      block_number: 120,
      block_hash: FINAL_HASH,
    },
  };

  const stateOnly = sealPacket({ ...base, derived_state: 'unaccepted' });
  const stateGot = await verifyPacket(stateOnly);
  assertInvalid(stateGot, 'claimed_state_mismatch');
  assert.equal(stateGot.derived_state, 'accepted');

  const hintOnly = sealPacket({ ...base, release_hint: 'none' });
  assertInvalid(await verifyPacket(hintOnly), 'claimed_state_mismatch');

  const kindOnly = sealPacket({
    ...base,
    trigger: { ...base.trigger, kind: 'timeout' },
  });
  assertInvalid(await verifyPacket(kindOnly), 'claimed_state_mismatch');

  const digestOnly = sealPacket({
    ...base,
    trigger: { ...base.trigger, row_digest: '22'.repeat(32) },
  });
  assertInvalid(await verifyPacket(digestOnly), 'claimed_state_mismatch');

  const numberOnly = sealPacket({
    ...base,
    trigger: { ...base.trigger, block_number: 999 },
  });
  assertInvalid(await verifyPacket(numberOnly), 'claimed_state_mismatch');

  const hashOnly = sealPacket({
    ...base,
    trigger: { ...base.trigger, block_hash: `0x${'99'.repeat(32)}` },
  });
  assertInvalid(await verifyPacket(hashOnly), 'claimed_state_mismatch');
});

test('cross-receipt binding fails closed for paired receipt JWS and carried row receipt_ref', async () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });
  const other = receiptBundle({ offer_window_s: WINDOW_S, task_id: 'other-receipt' });
  assertInvalid(await verifyPacket(packet, { receipt_jws: other.jws }), 'receipt_ref_mismatch');

  const foreign = await acceptanceRow({ receipt_ref: other.ref });
  const rowPacket = sealPacket({
    rows: [foreign],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });
  const rowGot = await verifyPacket(rowPacket);
  assertInvalid(rowGot, 'receipt_ref_mismatch');
});

test('rowsReport exit code 2 is propagated instead of collapsing to 1', async () => {
  const row = await acceptanceRow();
  const packet = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });
  let paymentReads = 0;
  const got = await verifyPacket(packet, {
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 } };
      paymentReads += 1;
      if (paymentReads === 1) {
        return {
          found: true,
          extracted: {
            authorizationKey: {
              chainId: 8453,
              token: USDC,
              authorizer: buyer.address.toLowerCase(),
              nonce: AUTH_NONCE,
            },
            amount: '2000',
            log_index: 3,
            payer: buyer.address.toLowerCase(),
            payee: PAYEE,
            transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
          },
          amount: '2000',
          payee: PAYEE,
          transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
          code: '0x',
          status: 1,
          receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x64' },
          payment_block: paymentBlock(),
          finalized: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
        };
      }
      return { rpc_error: true };
    },
  });
  assert.equal(got.exit_code, 2, JSON.stringify(got));
  assert.equal(got.result, 'could_not_check');
  assert.equal(got.release_hint, 'none');
  assert.notEqual(got.exit_code, 1);
  assert.equal(got.rows_report?.exit_code, 2);
});

test('standalone receipt_jws must be a canonical compact ES256 JWS', async () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    receipt_jws: 'a.b.c',
    receipt_ref: createHash('sha256').update('a.b.c').digest('hex'),
  });
  resignPacket(packet);
  assertInvalid(await verifyPacket(packet), 'receipt_jws_invalid');
});

test('journal order compares received_at by epoch and fails closed when a timestamp is missing', async () => {
  const later = await acceptanceRow({ received_at: '2026-12-25T00:00:10.000Z' });
  const earlier = await disputeRow(RECEIPT_REF, { received_at: '2026-12-25T00:00:02Z' });
  const ordered = sealPacket({
    rows: [earlier, later],
    derived_state: 'disputed',
    release_hint: 'frozen',
    trigger: 'none',
  });
  const orderedGot = await verifyPacket(ordered);
  assert.equal(orderedGot.exit_code, 0, JSON.stringify(orderedGot));
  assert.equal(orderedGot.derived_state, 'disputed');

  const missingAt = { ...later };
  delete missingAt.received_at;
  const missingPacket = sealPacket({
    rows: [missingAt],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });
  assertInvalid(await verifyPacket(missingPacket), 'journal_order_invalid');
});

test('CLI packet flags, missing value, and human printWithPacket keep the receipt exit code', () => {
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });
  const file = writeTemp('packet.json', packet);
  const missing = runCli(['--offline', '--json', '--acceptance-packet']);
  assert.notEqual(missing.status, 0);
  assert.equal(missing.status, 1);

  for (const flag of ['--lineage', '--voucher-evidence', '--acceptance-rows', '--identity-rows', '--identity-policy']) {
    const mixed = runCli(['--offline', '--json', '--acceptance-packet', file, flag, file]);
    assert.notEqual(mixed.status, 0);
    assert.equal(JSON.parse(mixed.stdout).reason, 'packet_flags_invalid');
  }

  const publicFile = writeTemp('public-shell.json', publicShell);
  const plainPublic = runCli([publicFile, '--offline']);
  assert.equal(plainPublic.status, 0, plainPublic.stdout + plainPublic.stderr);
  const publicPacket = runCli([publicFile, '--offline', '--acceptance-packet', file]);
  assert.equal(publicPacket.status, 0, publicPacket.stdout + publicPacket.stderr);
  assert.equal(publicPacket.stdout.split('\n')[0], plainPublic.stdout.split('\n')[0]);
  assert.match(publicPacket.stdout, /Acceptance packet: INVALID/);

  const unknown = sealPacket({
    schema: 'chit402.acceptance_evidence_packet.v2',
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });
  const unknownFile = writeTemp('unknown.json', unknown);
  const plainInvalid = runCli([holderFixture, '--offline']);
  assert.equal(plainInvalid.status, 1, plainInvalid.stdout + plainInvalid.stderr);
  const invalidWithUnknown = runCli([holderFixture, '--offline', '--acceptance-packet', unknownFile]);
  assert.equal(invalidWithUnknown.status, 1, invalidWithUnknown.stdout + invalidWithUnknown.stderr);
  assert.notEqual(invalidWithUnknown.status, 2);
});

function livePaymentSnapshot(overrides = {}) {
  return {
    found: true,
    extracted: {
      authorizationKey: {
        chainId: 8453,
        token: USDC,
        authorizer: buyer.address.toLowerCase(),
        nonce: AUTH_NONCE,
      },
      amount: '2000',
      log_index: 3,
      payer: buyer.address.toLowerCase(),
      payee: PAYEE,
      transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
    },
    amount: '2000',
    payee: PAYEE,
    transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x64' },
    payment_block: paymentBlock(),
    finalized: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
    ...overrides,
  };
}

test('online silence timeout verifies with caller payment_block or chain payment_ref', async () => {
  const receipt = receiptBundle({ offer_window_s: 10 });
  const packet = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: { source: 'packet_clock', timestamp: 1010, number: 100, hash: FINAL_HASH },
    payment_block: { number: 10, hash: BLOCK_HASH, timestamp: 1 },
    offer_window_s: 10,
  }, receipt);
  const callerGot = await verifyPacket(packet, {
    offline: false,
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1000 },
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 105, hash: `0x${'77'.repeat(32)}`, timestamp: 1010 } };
      return { rpc_error: true };
    },
  });
  assert.equal(callerGot.exit_code, 0, JSON.stringify(callerGot));
  assert.equal(callerGot.derived_state, 'timed_out_released');
  assert.equal(callerGot.release_hint, 'release_to_seller');
  assert.equal(callerGot.trigger.kind, 'timeout');
  assert.equal(callerGot.clock.source, 'live_finalized_head');
  assert.equal(callerGot.clock.block_number, 105);

  const withRef = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: { source: 'packet_clock', timestamp: 1010, number: 100, hash: FINAL_HASH },
    payment_block: { number: 10, hash: BLOCK_HASH, timestamp: 1 },
    payment_ref: paymentRef(),
    offer_window_s: 10,
  }, receipt);
  const chainGot = await verifyPacket(withRef, {
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 105, hash: `0x${'77'.repeat(32)}`, timestamp: PAYMENT_TS + 10 } };
      return livePaymentSnapshot({
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: PAYMENT_TS },
        finalized: { number: 105, hash: `0x${'77'.repeat(32)}`, timestamp: PAYMENT_TS + 10 },
      });
    },
  });
  assert.equal(chainGot.exit_code, 0, JSON.stringify(chainGot));
  assert.equal(chainGot.derived_state, 'timed_out_released');
  assert.equal(chainGot.release_hint, 'release_to_seller');
  assert.equal(chainGot.trigger.kind, 'timeout');
});

test('online object trigger recorded at issuance still verifies after later blocks finalize', async () => {
  const receipt = receiptBundle({ offer_window_s: 10 });
  const packet = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: { kind: 'timeout', block_number: 100, block_hash: FINAL_HASH },
    clock: { source: 'packet_clock', timestamp: 1010, number: 100, hash: FINAL_HASH },
    offer_window_s: 10,
  }, receipt);
  const live = { number: 105, hash: `0x${'77'.repeat(32)}`, timestamp: 1010 };
  const got = await verifyPacket(packet, {
    offline: false,
    payment_block: { number: 90, hash: BLOCK_HASH, timestamp: 1000 },
    reader: async (req) => {
      if (req?.head_only) return { finalized: live };
      return { rpc_error: true };
    },
  });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'timed_out_released');
  assert.equal(got.release_hint, 'release_to_seller');
  assert.equal(got.trigger.kind, 'timeout');

  const tamperedNumber = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: { kind: 'timeout', block_number: 99, block_hash: FINAL_HASH },
    clock: { source: 'packet_clock', timestamp: 1010, number: 100, hash: FINAL_HASH },
    offer_window_s: 10,
  }, receipt);
  const numberGot = await verifyPacket(tamperedNumber, {
    offline: false,
    payment_block: { number: 90, hash: BLOCK_HASH, timestamp: 1000 },
    reader: async (req) => {
      if (req?.head_only) return { finalized: live };
      return { rpc_error: true };
    },
  });
  assertInvalid(numberGot, 'claimed_state_mismatch');

  const tamperedHash = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: { kind: 'timeout', block_number: 100, block_hash: `0x${'99'.repeat(32)}` },
    clock: { source: 'packet_clock', timestamp: 1010, number: 100, hash: FINAL_HASH },
    offer_window_s: 10,
  }, receipt);
  const hashGot = await verifyPacket(tamperedHash, {
    offline: false,
    payment_block: { number: 90, hash: BLOCK_HASH, timestamp: 1000 },
    reader: async (req) => {
      if (req?.head_only) return { finalized: live };
      return { rpc_error: true };
    },
  });
  assertInvalid(hashGot, 'claimed_state_mismatch');
});

test('online object trigger from a carried row uses that row finalized block', async () => {
  const row = await acceptanceRow({
    finalized_block: { number: 50, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
  });
  const packet = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: {
      kind: 'acceptance',
      row_digest: engine.rowDigestOf(row),
      block_number: 50,
      block_hash: FINAL_HASH,
    },
    clock: { source: 'packet_clock', timestamp: PAYMENT_TS + 400, number: 60, hash: `0x${'88'.repeat(32)}` },
  });
  const live = { number: 70, hash: `0x${'77'.repeat(32)}`, timestamp: PAYMENT_TS + 500 };
  const paid = { number: 40, hash: BLOCK_HASH, timestamp: PAYMENT_TS };
  const reader = async (req) => {
    if (req?.head_only) return { finalized: live };
    return livePaymentSnapshot({
      payment_block: paid,
      receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x28' },
      finalized: live,
    });
  };
  const got = await verifyPacket(packet, { offline: false, reader });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'accepted');
  assert.equal(got.release_hint, 'release_to_seller');
  assert.equal(got.trigger.kind, 'acceptance');
  assert.equal(got.trigger.block_number, 50);
  assert.equal(got.trigger.block_hash, FINAL_HASH);

  const tampered = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: {
      kind: 'acceptance',
      row_digest: engine.rowDigestOf(row),
      block_number: 60,
      block_hash: FINAL_HASH,
    },
    clock: { source: 'packet_clock', timestamp: PAYMENT_TS + 400, number: 60, hash: `0x${'88'.repeat(32)}` },
  });
  assertInvalid(await verifyPacket(tampered, { offline: false, reader }), 'claimed_state_mismatch');
});

test('online timeout binds payment lookup to the receipt payment.ref', async () => {
  const receipt = receiptBundle({
    offer_window_s: 10,
    payment: { ref: `base:${TX}`, log_index: 3 },
  });
  const packet = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: { source: 'packet_clock', timestamp: PAYMENT_TS + 10, number: 100, hash: FINAL_HASH },
    offer_window_s: 10,
  }, receipt);
  const live = { number: 105, hash: `0x${'77'.repeat(32)}`, timestamp: PAYMENT_TS + 10 };
  const paymentReads = [];
  const got = await verifyPacket(packet, {
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: live };
      paymentReads.push(req);
      return livePaymentSnapshot({
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: PAYMENT_TS },
        finalized: live,
      });
    },
  });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.derived_state, 'timed_out_released');
  assert.equal(got.release_hint, 'release_to_seller');
  assert.equal(paymentReads.length > 0, true);
  assert.equal(paymentReads[0].tx_hash, TX);
  assert.equal(paymentReads[0].log_index, 3);

  const foreign = sealPacket({
    rows: [],
    derived_state: 'timed_out_released',
    release_hint: 'release_to_seller',
    trigger: 'timeout',
    clock: { source: 'packet_clock', timestamp: PAYMENT_TS + 10, number: 100, hash: FINAL_HASH },
    payment_ref: { chain_id: 8453, tx_hash: `0x${'ee'.repeat(32)}`, log_index: 3 },
    offer_window_s: 10,
  }, receipt);
  const foreignGot = await verifyPacket(foreign, {
    offline: false,
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: PAYMENT_TS },
    reader: async (req) => {
      if (req?.head_only) return { finalized: live };
      return livePaymentSnapshot({
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: PAYMENT_TS },
        finalized: live,
      });
    },
  });
  assert.equal(foreignGot.exit_code, 1, JSON.stringify(foreignGot));
  assert.equal(foreignGot.result, 'invalid');
  assert.equal(foreignGot.reason, 'payment_ref_mismatch');
  assert.equal(foreignGot.release_hint, 'none');
});

test('online packet clock past the live head is clock_not_finalized even when claimed state matches', async () => {
  const receipt = receiptBundle({ offer_window_s: 10 });
  const live = { number: 105, hash: `0x${'77'.repeat(32)}`, timestamp: 1010 };
  const reader = async (req) => {
    if (req?.head_only) return { finalized: live };
    return { rpc_error: true };
  };

  const lateTs = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: { source: 'packet_clock', timestamp: 1011, number: 105, hash: live.hash },
    offer_window_s: 10,
  }, receipt);
  const tsGot = await verifyPacket(lateTs, { offline: false, reader });
  assert.equal(tsGot.exit_code, 1, JSON.stringify(tsGot));
  assert.equal(tsGot.result, 'invalid');
  assert.equal(tsGot.reason, 'clock_not_finalized');
  assert.equal(tsGot.release_hint, 'none');

  const lateNumber = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: { source: 'packet_clock', timestamp: 1010, number: 106, hash: live.hash },
    offer_window_s: 10,
  }, receipt);
  const numberGot = await verifyPacket(lateNumber, { offline: false, reader });
  assert.equal(numberGot.exit_code, 1, JSON.stringify(numberGot));
  assert.equal(numberGot.result, 'invalid');
  assert.equal(numberGot.reason, 'clock_not_finalized');
  assert.equal(numberGot.release_hint, 'none');

  const lateTrigger = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: { kind: 'none', block_number: 106, block_hash: live.hash },
    clock: { source: 'packet_clock', timestamp: 1010, number: 105, hash: live.hash },
    offer_window_s: 10,
  }, receipt);
  const triggerGot = await verifyPacket(lateTrigger, { offline: false, reader });
  assert.equal(triggerGot.exit_code, 1, JSON.stringify(triggerGot));
  assert.equal(triggerGot.result, 'invalid');
  assert.equal(triggerGot.reason, 'clock_not_finalized');
  assert.equal(triggerGot.release_hint, 'none');
});

test('cross-receipt carried row is receipt_ref_mismatch when claimed state otherwise matches', async () => {
  const other = receiptBundle({ offer_window_s: WINDOW_S, task_id: 'foreign-receipt' });
  const foreign = await acceptanceRow({ receipt_ref: other.ref });
  const packet = sealPacket({
    rows: [foreign],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
  });
  const got = await verifyPacket(packet);
  assert.equal(got.exit_code, 1, JSON.stringify(got));
  assert.equal(got.result, 'invalid');
  assert.equal(got.reason, 'receipt_ref_mismatch');
  assert.equal(got.release_hint, 'none');

  const unaccepted = sealPacket({
    rows: [foreign],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  });
  const unacceptedGot = await verifyPacket(unaccepted);
  assert.equal(unacceptedGot.exit_code, 1, JSON.stringify(unacceptedGot));
  assert.equal(unacceptedGot.result, 'invalid');
  assert.equal(unacceptedGot.reason, 'receipt_ref_mismatch');
  assert.equal(unacceptedGot.release_hint, 'none');
});

test('public-shell receipts bind the carried public_attestation JWS', async () => {
  const shellJws = publicShell.public_attestation.jws;
  const shellRef = createHash('sha256').update(shellJws).digest('hex');
  const packet = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    receipt_jws: shellJws,
    receipt_ref: shellRef,
    offer_window_s: null,
  });
  const publicFile = writeTemp('public-shell.json', publicShell);
  const mismatchFile = writeTemp('mismatch.json', sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
  }));
  const matched = runCli([publicFile, '--offline', '--json', '--acceptance-packet', writeTemp('shell-packet.json', packet)]);
  assert.equal(matched.status, 0, matched.stdout + matched.stderr);
  const matchedBody = JSON.parse(matched.stdout);
  assert.notEqual(matchedBody.acceptance_packet.reason, 'receipt_ref_mismatch');

  const mismatched = runCli([publicFile, '--offline', '--json', '--acceptance-packet', mismatchFile]);
  assert.equal(mismatched.status, 0, mismatched.stdout + mismatched.stderr);
  const mismatchedBody = JSON.parse(mismatched.stdout);
  assert.equal(mismatchedBody.acceptance_packet.reason, 'receipt_ref_mismatch');
  assert.equal(mismatchedBody.acceptance_packet.release_hint, 'none');
});
