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
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holderFixture = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
const issuedReceiptFixture = fileURLToPath(new URL('./fixtures/chit-4d6e8331.json', import.meta.url));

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
const RECEIPT_JWS = 'carried-receipt-jws-bytes-for-packet-v1';
const RECEIPT_REF = createHash('sha256').update(RECEIPT_JWS).digest('hex');
const PAYMENT_TS = 1_700_000_000;
const WINDOW_S = 90;

function signIssuer(payload, typ) {
  const header = { alg: 'ES256', typ, kid: issuer.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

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
    finalized_block: { number: 120, hash: FINAL_HASH, timestamp: PAYMENT_TS + 400 },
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
    receipt_ref: RECEIPT_REF,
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

function sealPacket(body) {
  const packet = {
    schema: packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    receipt_ref: RECEIPT_REF,
    receipt_jws: RECEIPT_JWS,
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    clock: clock(PAYMENT_TS + 10),
    payment_block: paymentBlock(),
    offer_window_s: WINDOW_S,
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
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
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
  });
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
  });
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
  });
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
  });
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

test('missing issued_at uses a packet-bound row time, and no bound time fails closed', async () => {
  const row = await acceptanceRow();
  const withRow = sealPacket({
    rows: [row],
    derived_state: 'accepted',
    release_hint: 'release_to_seller',
    trigger: 'acceptance',
    issued_at: null,
  });
  delete withRow.issued_at;
  const digest = packetApi.canonicalAcceptancePacketDigest(withRow);
  withRow.issuer_jws = signIssuer({
    schema: packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    packet_digest: digest,
    receipt_ref: withRow.receipt_ref,
    attests: packetApi.PACKET_ISSUER_ATTESTS,
  }, packetApi.ISSUER_ACCEPTANCE_PACKET_TYP);
  const rowGot = await verifyPacket(withRow);
  assert.equal(rowGot.exit_code, 0, JSON.stringify(rowGot));
  assert.equal(rowGot.derived_state, 'accepted');

  const empty = sealPacket({
    rows: [],
    derived_state: 'unaccepted',
    release_hint: 'none',
    trigger: 'none',
    offer_window_s: null,
    issued_at: null,
  });
  delete empty.issued_at;
  const emptyDigest = packetApi.canonicalAcceptancePacketDigest(empty);
  empty.issuer_jws = signIssuer({
    schema: packetApi.ACCEPTANCE_EVIDENCE_PACKET_SCHEMA,
    packet_digest: emptyDigest,
    receipt_ref: empty.receipt_ref,
    attests: packetApi.PACKET_ISSUER_ATTESTS,
  }, packetApi.ISSUER_ACCEPTANCE_PACKET_TYP);
  const emptyGot = await verifyPacket(empty);
  assert.equal(emptyGot.exit_code, 1);
  assert.equal(emptyGot.reason, 'issued_at_required');
  assert.equal(emptyGot.release_hint, 'none');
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
  });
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
